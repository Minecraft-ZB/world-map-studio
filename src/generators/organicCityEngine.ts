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
  return {
    open,
    minX,
    minY,
    maxX,
    maxY,
    cx: c[0],
    cy: c[1],
    area: open.length >= 3 ? polygonArea(open) : 0,
  };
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
  if (px < poly.minX || px > poly.maxX || py < poly.minY || py > poly.maxY) return false;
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
  const cross = (px: number, py: number, qx: number, qy: number, rx: number, ry: number): number =>
    (qx - px) * (ry - py) - (qy - py) * (rx - px);
  const d1 = cross(ax, ay, bx, by, cx, cy);
  const d2 = cross(ax, ay, bx, by, dx, dy);
  const d3 = cross(cx, cy, dx, dy, ax, ay);
  const d4 = cross(cx, cy, dx, dy, bx, by);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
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
    if (maxX + margin < wp.minX || minX - margin > wp.maxX || maxY + margin < wp.minY || minY - margin > wp.maxY) {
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
    if (px + margin < wp.minX || px - margin > wp.maxX || py + margin < wp.minY || py - margin > wp.maxY) {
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
  if (segCrossesSeg(ax, ay, bx, by, cx, cy, dx, dy)) return 0;
  return Math.sqrt(
    Math.min(
      pointToSegDistSq(ax, ay, cx, cy, dx, dy),
      pointToSegDistSq(bx, by, cx, cy, dx, dy),
      pointToSegDistSq(cx, cy, ax, ay, bx, by),
      pointToSegDistSq(dx, dy, ax, ay, bx, by),
    ),
  );
}

/** Exact polygon ↔ segment distance (0 when touching / crossing / inside). */
function polySegDistance(open: readonly Vec2[], ax: number, ay: number, bx: number, by: number): number {
  const n = open.length;
  if (n < 3) return Infinity;
  if (pointInOpenPolyXY(ax, ay, open) || pointInOpenPolyXY(bx, by, open)) return 0;
  let best = Infinity;
  for (let i = 0; i < n; i += 1) {
    const p = open[i];
    const q = open[(i + 1) % n];
    const d = segSegDistXY(p[0], p[1], q[0], q[1], ax, ay, bx, by);
    if (d < best) {
      best = d;
      if (best <= 0) return 0;
    }
  }
  return best;
}

/** Exact polygon ↔ polygon distance (0 for overlap / containment / touching). */
function polyPolyDistance(a: readonly Vec2[], b: readonly Vec2[]): number {
  if (a.length < 3 || b.length < 3) return Infinity;
  if (pointInOpenPolyXY(a[0][0], a[0][1], b) || pointInOpenPolyXY(b[0][0], b[0][1], a)) return 0;
  let best = Infinity;
  for (let i = 0; i < a.length; i += 1) {
    const p = a[i];
    const q = a[(i + 1) % a.length];
    for (let j = 0; j < b.length; j += 1) {
      const r = b[j];
      const s = b[(j + 1) % b.length];
      const d = segSegDistXY(p[0], p[1], q[0], q[1], r[0], r[1], s[0], s[1]);
      if (d < best) {
        best = d;
        if (best <= 0) return 0;
      }
    }
  }
  return best;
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
  streetFor: (depth: number) => { width: number; kind: 'street' | 'alley' } | null;
  skew: number;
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
    const sk = params.orthogonal ? 0 : rng.range(-params.skew, params.skew);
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
    const street = params.streetFor(depth);
    const gh = street ? street.width * 0.5 + 0.45 : 0;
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
        const ex = (ddx / l) * 2.0;
        const ey = (ddy / l) * 2.0;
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
      ? 0.34
      : cityScale === 'megacity'
        ? 0.39
        : cityScale === 'grand_city'
          ? 0.35
          : 0.29;
  const ryRatio =
    isImp && cityScale === 'megacity'
      ? 0.35
      : cityScale === 'megacity'
        ? 0.40
        : cityScale === 'grand_city'
          ? 0.36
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
    rawPrompt,
  };
}

/* -------------------------------------------------------------------------- */
/* 3. Color Palettes (Harmonious Cartographic Parchment / Slate / Terracotta) */
/* -------------------------------------------------------------------------- */

const ROOF_PALETTES_BY_RING: Record<CityLandmarkRingHint, readonly string[]> = {
  palace: ['#a4654d', '#8e6253', '#6b7280', '#965e4b', '#7b6d62'],
  inner: ['#b56e4f', '#9c6650', '#6d7887', '#a8674c', '#856d5c'],
  middle: ['#b8734d', '#a96244', '#8e5d48', '#b07855', '#7e6656', '#9d6a4c'],
  outer: ['#b27c5a', '#9c6b4d', '#8b6a52', '#a87250', '#7f6956', '#956a4e'],
};

const LANDMARK_COLOR_BY_CATEGORY: Record<
  CityLandmarkCategory,
  { accent: string; roof: string }
> = {
  palace: { accent: '#a88754', roof: '#9c5f48' },
  alchemy_guild: { accent: '#7e6ba6', roof: '#64587e' },
  adventurer_guild: { accent: '#b87a46', roof: '#8f5f3c' },
  inn: { accent: '#b58458', roof: '#9a6544' },
  tavern: { accent: '#a86344', roof: '#8c533b' },
  cathedral: { accent: '#9e8c68', roof: '#627385' },
  academy: { accent: '#5a7ea8', roof: '#466180' },
  market: { accent: '#b86852', roof: '#a25c49' },
  smith: { accent: '#73655c', roof: '#5e534c' },
  library: { accent: '#687f96', roof: '#506478' },
  harbor: { accent: '#54829c', roof: '#4d6f82' },
  black_market: { accent: '#6d5e7a', roof: '#544a5e' },
  guardhouse: { accent: '#7a756c', roof: '#5f5b54' },
  hospital: { accent: '#6d947c', roof: '#547561' },
  station: { accent: '#7d7870', roof: '#5c5853' },
  custom: { accent: '#9e805c', roof: '#876748' },
};

const MARKET_AWNING_COLORS = [
  '#b85c48',
  '#4e7496',
  '#c49a56',
  '#5d8264',
  '#a66b52',
  '#7e6a8c',
] as const;

const DEFAULT_DISTRICTS_BY_MORPH: Record<CityMorphology, readonly string[]> = {
  organic_medieval: [
    '中心老城区',
    '匠作坊区',
    '商贸集市区',
    '南关居民坊',
    '北门卫戍区',
    '西郊苑邸区',
    '河岸货栈区',
  ],
  imperial_grid: [
    '中枢皇廷区',
    '太学典籍坊',
    '东市繁华坊',
    '西市百工坊',
    '朱雀居民坊',
    '玄武卫戍坊',
    '青龙苑邸坊',
  ],
  river_metropolis: [
    '北岸高台区',
    '石桥商市区',
    '南岸民居坊',
    '河畔货栈区',
    '工坊锻造区',
    '学者书院区',
    '东关苑邸区',
  ],
  crescent_harbor: [
    '白帆港务区',
    '海贸商栈区',
    '船坞工坊区',
    '观海高台区',
    '北关居民坊',
    '酒馆街区',
    '东角望塔区',
  ],
  canal_venice: [
    '中央大岛区',
    '水岸商栈区',
    '拱桥集市区',
    '圣殿水院区',
    '东渠工坊区',
    '西渠民居坊',
    '南港码头区',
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

  // Continuous dry harbor quay street hugging the curved coastline inland by 12u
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
    quayPts.push([r2(coast[i][0] + nx * 13), r2(coast[i][1] + ny * 13)]);
  }

  // Bias piers toward maritime anchor side when specified (e.g. east/west sea_lane)
  const seaAnchor = anchors.find((a) => a.kind === 'sea_lane' || a.kind === 'coastline');
  const pierStartFrac = seaAnchor?.edge === 'east' ? 0.58 : seaAnchor?.edge === 'west' ? 0.14 : 0.22;
  const pierEndFrac = seaAnchor?.edge === 'east' ? 0.88 : seaAnchor?.edge === 'west' ? 0.44 : 0.78;
  const pierCount = 5 + rng.nextInt(0, 2);
  const piers: Vec2[][] = [];
  for (let p = 0; p < pierCount; p += 1) {
    const frac =
      pierStartFrac + (p / Math.max(1, pierCount - 1)) * (pierEndFrac - pierStartFrac) + rng.range(-0.015, 0.015);
    const idx = clamp(Math.round(frac * (coast.length - 1)), 3, coast.length - 4);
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
    const pLen = rng.range(38, 62);
    const pHW = rng.range(3.6, 5.2);
    const rootX = base[0] - ox * 3;
    const rootY = base[1] - oy * 3;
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
    width: 8.5,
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

function buildThroughRiverWater(
  width: number,
  height: number,
  coreCenter: Vec2,
  mode: CityWaterFeatureMode,
  mpu: number,
  rng: Prng,
): WaterBuildResult {
  // Smooth meandering river passing near southern/central city (like Paris 1572)
  const vertical = rng.chance(0.28);
  const riverYBias = coreCenter[1] + height * rng.range(0.08, 0.14);
  const amp1 = rng.range(24, 52);
  const amp2 = rng.range(10, 22);
  const phase1 = rng.range(0, Math.PI * 2);
  const phase2 = rng.range(0, Math.PI * 2);
  const baseHalfW = clamp(mToU(85, mpu) * 0.5 + 16, 22, 38);

  const samples = 54;
  const centerline: Vec2[] = [];
  const halfWidths: number[] = [];

  for (let i = 0; i <= samples; i += 1) {
    const t = i / samples;
    const widthVar = 1 + Math.sin(t * Math.PI * 2.5 + phase2) * 0.12;
    if (vertical) {
      const y = -20 + t * (height + 40);
      const x =
        coreCenter[0] +
        width * rng.range(-0.02, 0.02) * 0 +
        Math.sin(t * Math.PI * 2 + phase1) * amp1 +
        Math.cos(t * Math.PI * 3.8 + phase2) * amp2;
      centerline.push([r2(x), r2(y)]);
    } else {
      const x = -20 + t * (width + 40);
      const y =
        riverYBias +
        Math.sin(t * Math.PI * 1.85 + phase1) * amp1 +
        Math.cos(t * Math.PI * 3.4 + phase2) * amp2;
      centerline.push([r2(x), r2(y)]);
    }
    halfWidths.push(r2(baseHalfW * widthVar));
  }

  const riverPoly = buildRibbonPolygon(centerline, halfWidths);
  const riverCache = buildPolyCache(riverPoly);

  // Continuous riverbank quay promenade streets along BOTH dry banks
  const bankOffset = baseHalfW + 10.5;
  const leftQuayPts = offsetPolyline(centerline, bankOffset).filter(
    (_, i) => i % 2 === 0 || i === centerline.length - 1,
  );
  const rightQuayPts = offsetPolyline(centerline, -bankOffset).filter(
    (_, i) => i % 2 === 0 || i === centerline.length - 1,
  );

  // Crisp piers anchored onto riverbank quay edge extending modestly into river
  const piers: Vec2[][] = [];
  for (const frac of [0.24, 0.72]) {
    const s = samplePolylineAtT(centerline, frac);
    const hw = halfWidths[Math.round(frac * (halfWidths.length - 1))] ?? baseHalfW;
    const bankX = s.point[0] + s.normal[0] * (hw + 2.5);
    const bankY = s.point[1] + s.normal[1] * (hw + 2.5);
    const inX = -s.normal[0];
    const inY = -s.normal[1];
    const tx = s.tangent[0];
    const ty = s.tangent[1];
    const pLen = 14;
    const pHW = 3.2;
    piers.push(
      roundRing([
        [bankX - tx * pHW, bankY - ty * pHW],
        [bankX + tx * pHW, bankY + ty * pHW],
        [bankX + inX * pLen + tx * pHW, bankY + inY * pLen + ty * pHW],
        [bankX + inX * pLen - tx * pHW, bankY + inY * pLen - ty * pHW],
      ]),
    );
  }

  // Strictly 3 or 4 crisp perpendicular river bridges (>= 120m apart in real meters!)
  const bridgeCount = rng.chance(0.55) ? 4 : 3;
  const bridgeTs =
    bridgeCount === 4 ? [0.29, 0.43, 0.57, 0.71] : [0.32, 0.5, 0.68];
  const minSpacingU = Math.max(125 / Math.max(0.5, mpu), 95);
  const bridges: StreetBridgeSpec[] = [];
  const bridgeSpecs: WaterBuildResult['bridgeSpecs'] = [];
  for (let b = 0; b < bridgeTs.length; b += 1) {
    const s = samplePolylineAtT(centerline, bridgeTs[b]);
    if (
      bridges.some((prev) => dist(prev.position, s.point) < minSpacingU)
    ) {
      continue;
    }
    const idx = clamp(Math.round(bridgeTs[b] * (halfWidths.length - 1)), 0, halfWidths.length - 1);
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
    // Terminate bridge approach strictly flush AT the riverbank quay centerlines (0 stub overshoot!)
    const quayReach = Math.max(bankOffset, localHW + 10.5);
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

  const wf: StreetWaterFeature = {
    id: 'wf-main-river',
    kind: 'river',
    polygon: riverPoly,
    centerline,
    bridges,
    piers,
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
      { id: 'st-quay-bank-a', kind: 'arterial', points: leftQuayPts.map(roundPt), width: 7.4 },
      { id: 'st-quay-bank-b', kind: 'arterial', points: rightQuayPts.map(roundPt), width: 7.4 },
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

  // Sweeping S-curve Grand Canal across the city
  const grandLine: Vec2[] = [];
  const grandHW: number[] = [];
  const samples = 48;
  const gAmp = rng.range(52, 85);
  const gPhase = rng.range(-0.3, 0.3);
  const gBaseHW = 16;
  for (let i = 0; i <= samples; i += 1) {
    const t = i / samples;
    const x = -15 + t * (width + 30);
    const y = coreCenter[1] + Math.sin((t - 0.5) * Math.PI * 1.9 + gPhase) * gAmp;
    grandLine.push([r2(x), r2(y)]);
    grandHW.push(r2(gBaseHW * (1 + Math.sin(t * Math.PI * 3) * 0.1)));
  }
  const grandPoly = buildRibbonPolygon(grandLine, grandHW);
  const grandQuayOff = gBaseHW + 7.5;
  const grandBridges: StreetBridgeSpec[] = [];
  for (const t of [0.28, 0.42, 0.57, 0.72]) {
    const s = samplePolylineAtT(grandLine, t);
    const fullLen = gBaseHW * 2 + 12;
    const spec: StreetBridgeSpec = {
      position: roundPt(s.point),
      angle: r2(Math.atan2(s.normal[1], s.normal[0])),
      width: r2(clamp(mToU(18, mpu) + 2, 5.8, 8.2)),
      length: r2(fullLen),
    };
    grandBridges.push(spec);
    // Terminate flush AT st-canal-quay-n / st-canal-quay-s centerlines (zero dead-end bridge stubs!)
    bridgeSpecs.push({
      waterId: 'wf-grand-canal',
      spec,
      a: roundPt([s.point[0] + s.normal[0] * grandQuayOff, s.point[1] + s.normal[1] * grandQuayOff]),
      b: roundPt([s.point[0] - s.normal[0] * grandQuayOff, s.point[1] - s.normal[1] * grandQuayOff]),
      isGrandCanal: true,
    });
  }
  // Anchored wooden piers along the Grand Canal banks
  const grandPiers: Vec2[][] = [];
  for (const frac of [0.22, 0.50, 0.78]) {
    const s = samplePolylineAtT(grandLine, frac);
    const bankX = s.point[0] + s.normal[0] * (gBaseHW + 2);
    const bankY = s.point[1] + s.normal[1] * (gBaseHW + 2);
    const inX = -s.normal[0];
    const inY = -s.normal[1];
    const tx = s.tangent[0];
    const ty = s.tangent[1];
    const pLen = 11;
    const pHW = 2.8;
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
  waterFeatures.push({
    id: 'wf-grand-canal',
    kind: 'canal',
    polygon: grandPoly,
    centerline: grandLine,
    bridges: grandBridges,
    piers: grandPiers,
  });
  waterCaches.push(grandCache);
  riverCenterlines.push(grandLine);
  const grandQuayN: StreetSegment = {
    id: 'st-canal-quay-n',
    kind: 'street',
    points: offsetPolyline(grandLine, -grandQuayOff).filter((_, i) => i % 2 === 0 || i === grandLine.length - 1).map(roundPt),
    width: 5.5,
  };
  const grandQuayS: StreetSegment = {
    id: 'st-canal-quay-s',
    kind: 'street',
    points: offsetPolyline(grandLine, grandQuayOff).filter((_, i) => i % 2 === 0 || i === grandLine.length - 1).map(roundPt),
    width: 5.5,
  };
  quayStreets.push(grandQuayN, grandQuayS);

  // Two organically curving Venetian branch canals bowing outward around the central island (breaks stiff 井 pipes!)
  const branchConfigs = [
    { xFrac: 0.31, bowAmp: -rng.range(48, 72), sAmp: rng.range(18, 28), phase: rng.range(-0.4, 0.4), bridgeTs: [0.24, 0.76] },
    { xFrac: 0.69, bowAmp: rng.range(48, 72), sAmp: -rng.range(18, 28), phase: rng.range(-0.4, 0.4), bridgeTs: [0.24, 0.76] },
  ];
  for (let c = 0; c < branchConfigs.length; c += 1) {
    const bc = branchConfigs[c];
    const line: Vec2[] = [];
    const hws: number[] = [];
    const bHW = 9.5;
    const bQuayOff = bHW + 5.5;
    for (let i = 0; i <= 36; i += 1) {
      const t = i / 36;
      const y = height * 0.10 + t * height * 0.80;
      // Bow outward near the middle (sin(t*pi)) to embrace the central island, plus asymmetric S-meander
      const bow = Math.sin(t * Math.PI) * bc.bowAmp;
      const meander = Math.sin(t * Math.PI * 2.2 + bc.phase) * bc.sAmp;
      const lean = (t - 0.5) * (c === 0 ? 46 : -46);
      const x = width * bc.xFrac + bow + meander + lean;
      line.push([r2(x), r2(y)]);
      hws.push(r2(bHW * (1 + Math.sin(t * Math.PI * 2.6 + c * 1.4) * 0.15)));
    }
    const poly = buildRibbonPolygon(line, hws);
    const bCache = buildPolyCache(poly);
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
        (x, y) => !pointInAnyWater(x, y, [grandCache], 7.0),
        2.0,
      );
      dryRuns.forEach((run, ri) => {
        if (polylineLength(run) < 18) return;
        quayStreets.push({
          id: `st-canal-quay-b${c}-${side > 0 ? 'e' : 'w'}-${ri}`,
          kind: 'street',
          points: run,
          width: 4.8,
        });
      });
    }
    waterFeatures.push({
      id: `wf-branch-canal-${c}`,
      kind: 'canal',
      polygon: poly,
      centerline: line,
      bridges: brs,
    });
    waterCaches.push(bCache);
    riverCenterlines.push(line);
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
      config.metersPerUnit,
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

  // Smooth asymmetric terrain-aware Fourier curve (NO compass-drawn ellipse, NO nested ovals, NO jagged gear!)
  const p1 = rng.range(0, Math.PI * 2);
  const p2 = rng.range(0, Math.PI * 2);
  const p3 = rng.range(0, Math.PI * 2);
  const p4 = rng.range(0, Math.PI * 2);
  const p5 = rng.range(0, Math.PI * 2);
  const a1 = rng.range(0.05, 0.092);
  const a2 = rng.range(0.078, 0.132);
  const a3 = rng.range(0.058, 0.108);
  const a4 = rng.range(0.028, 0.062);
  const a5 = rng.range(0.014, 0.032);
  const skewX = rng.range(-0.10, 0.10);
  const skewY = rng.range(-0.08, 0.08);

  const pad = bounds?.pad ?? 48;
  const maxW = bounds ? bounds.width - pad : Infinity;
  const maxH = bounds ? bounds.height - pad : Infinity;

  const pts: Vec2[] = [];
  for (let i = 0; i < N; i += 1) {
    const theta = (i / N) * Math.PI * 2;
    const mod =
      1 +
      a1 * Math.cos(theta + p1) +
      a2 * Math.cos(2 * theta + p2) +
      a3 * Math.cos(3 * theta + p3) +
      a4 * Math.cos(4 * theta + p4) +
      a5 * Math.cos(5 * theta + p5);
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
          maxAllowedY = Math.min(maxAllowedY, cyShore - 14);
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
    const steps = Math.max(1, Math.ceil(dist(a, b) / 4));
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
  const bankSetback = 3.5;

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
    3: [1.0, 0.65, 0.36],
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
  // On river cities, seat the inner/palace citadel cleanly on the dominant dry bank so it closes 360°!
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
        for (const p of wf.polygon) {
          if (Math.abs(p[0] - coreCenter[0]) < rx * 0.48 && p[1] > coreCenter[1] - ry * 0.35) {
            if (p[1] < riverNorthSafeY) riverNorthSafeY = p[1];
          }
        }
      }
    }
  }
  const shiftSignX = rng.chance(0.5) ? 1 : -1;
  const palaceCenter: Vec2 =
    config.morphology === 'imperial_grid'
      ? [coreCenter[0], coreCenter[1] - ry * 0.14]
      : water.riverCenterlines.length > 0 && !isHarborCity
        ? [
            coreCenter[0] + shiftSignX * rx * rng.range(0.08, 0.15),
            riverIsHorizontal && Number.isFinite(riverNorthSafeY)
              ? Math.min(coreCenter[1] - ry * 0.22, riverNorthSafeY - ry * ratios[ringCount - 1] - 42)
              : coreCenter[1] - ry * 0.18,
          ]
        : [
            coreCenter[0] + shiftSignX * rx * rng.range(0.09, 0.16),
            coreCenter[1] + (rng.chance(0.5) ? -1 : 1) * ry * rng.range(0.06, 0.12),
          ];

  // Keep-out corridors fixed BEFORE walls: quays + bridge approaches (walls open around them)
  const keepOutBase: Array<{ line: Vec2[]; halfWidth: number }> = [];
  for (const q of water.quayStreets) keepOutBase.push({ line: q.points, halfWidth: q.width * 0.5 });
  for (const bs of water.bridgeSpecs) {
    keepOutBase.push({ line: [bs.a, bs.spec.position, bs.b], halfWidth: bs.spec.width * 0.5 });
  }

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
      // On the palace ring of a horizontal-river city, bias upward onto the dry north bank to eliminate tiny stubs
      if (role === 'palace' && riverIsHorizontal && Number.isFinite(riverNorthSafeY)) {
        const dryMaxCy = riverNorthSafeY - ringRy - 26;
        if (dryMaxCy >= outerMinY + ringRy + 32) {
          targetCy = Math.min(targetCy, dryMaxCy);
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
      // Independent undulating Fourier hull (NOT a scaled concentric clone of outerOpen!)
      const rawInner = buildOrganicClosedHull(
        targetCx,
        targetCy,
        ringRx,
        ringRy,
        config.morphology,
        false,
        undefined,
        rng,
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

    // Harbor: wall wraps ONLY the dry inland sides (>= quay + wall + 3.2u clear of the waterfront)
    const keepOut = keepOutBase.map((k) => ({
      line: k.line,
      clearance: wallHalf + k.halfWidth + 3.25,
      box: bboxOfPts(k.line),
    }));
    // On inner/middle rings, drop tiny disconnected cross-river wall remnants (< 260u) so zero stubs float in open blocks
    const minSegLen = r === 0 ? 48 : 260;
    const clipped = clipWallRingAgainstHazards(
      ringPts,
      water.waterCaches,
      isHarborCity ? bankSetback + 6 : bankSetback,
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
    const moatInnerRing = hasMoat
      ? closeRing(offsetRadialRing(openRing, coreCenter[0], coreCenter[1], thickness * 0.5 + 3.5).map(roundPt))
      : undefined;
    const moatOuterRing = hasMoat
      ? closeRing(offsetRadialRing(openRing, coreCenter[0], coreCenter[1], thickness * 0.5 + 16.5).map(roundPt))
      : undefined;

    const gates: StreetWallGate[] = [];
    const ringCenterPt = polygonCentroid(openRing);
    const isOrth = config.morphology === 'imperial_grid';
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
        let bestIdx = -1;
        let bestAngDiff = Infinity;
        for (let i = 0; i < openRing.length; i += 1) {
          const p = openRing[i];
          if (!isSolidSpot(p, 28)) continue;
          const b = Math.atan2(p[1] - mapCy, p[0] - mapCx);
          let diff = Math.abs(b - targetBearing);
          if (diff > Math.PI) diff = Math.PI * 2 - diff;
          if (diff < bestAngDiff) {
            bestAngDiff = diff;
            bestIdx = i;
          }
        }
        if (bestIdx < 0) continue;
        let gp: Vec2 = openRing[bestIdx];
        const nbrNext = openRing[(bestIdx + 1) % openRing.length];
        const nbrPrev = openRing[(bestIdx - 1 + openRing.length) % openRing.length];
        for (const [e0, e1] of [[gp, nbrNext], [nbrPrev, gp]] as Array<[Vec2, Vec2]>) {
          const rayLen = Math.max(width, height);
          const rxRay = Math.cos(targetBearing) * rayLen;
          const ryRay = Math.sin(targetBearing) * rayLen;
          const sx = e1[0] - e0[0];
          const sy = e1[1] - e0[1];
          const denom = rxRay * sy - ryRay * sx;
          if (Math.abs(denom) > 1e-8) {
            const qpx = e0[0] - mapCx;
            const qpy = e0[1] - mapCy;
            const t = (qpx * sy - qpy * sx) / denom;
            const u = (qpx * ryRay - qpy * rxRay) / denom;
            if (t > 0 && u >= 0 && u <= 1) {
              const cand: Vec2 = [e0[0] + sx * u, e0[1] + sy * u];
              if (isSolidSpot(cand, 28)) {
                gp = cand;
                break;
              }
            }
          }
        }
        if (gates.some((g) => dist(g.position, gp) < 34)) continue;
        const edgeLabel =
          anchor.edge === 'north' ? '北' : anchor.edge === 'south' ? '南' : anchor.edge === 'east' ? '东' : '西';
        gates.push({
          id: `gate-anchor-${anchor.id}`,
          name: anchor.label?.trim() || `${edgeLabel}${gateKind === 'rail_gate' ? '站口' : gateKind === 'harbor_gate' ? '水门' : '城门'}`,
          position: roundPt(gp),
          angle: computeOutwardNormalAngle(gp, nbrPrev, nbrNext, ringCenterPt, isOrth),
          anchorId: anchor.id,
          kind: gateKind,
        });
      }

      const cardinalSpecs: Array<{ name: string; angle: number }> = [
        { name: '北门', angle: -Math.PI * 0.5 },
        { name: '东门', angle: 0 },
        ...(!isHarborCity ? [{ name: '南门', angle: Math.PI * 0.5 }] : []),
        { name: '西门', angle: Math.PI },
      ];
      for (const cs of cardinalSpecs) {
        const probeX = coreCenter[0] + Math.cos(cs.angle) * rx;
        const probeY = coreCenter[1] + Math.sin(cs.angle) * ry;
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
        const gp = openRing[bestIdx];
        if (gates.some((g) => dist(g.position, gp) < 92)) continue;
        const prev = openRing[(bestIdx - 1 + openRing.length) % openRing.length];
        const next = openRing[(bestIdx + 1) % openRing.length];
        const normAng = computeOutwardNormalAngle(gp, prev, next, ringCenterPt, isOrth);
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
      // Imperial grid inner/palace ring: pre-place strictly aligned N/S/E/W ceremonial gates on the axes
      const specs: Array<{ name: string; probe: Vec2 }> = [
        { name: r === ringCount - 1 ? '宫北门' : '内北门', probe: [coreCenter[0], targetCy - ry * ratio] },
        { name: r === ringCount - 1 ? '宫东门' : '内东门', probe: [targetCx + rx * ratio, coreCenter[1]] },
        { name: r === ringCount - 1 ? '宫南门' : '内南门', probe: [coreCenter[0], targetCy + ry * ratio] },
        { name: r === ringCount - 1 ? '宫西门' : '内西门', probe: [targetCx - rx * ratio, coreCenter[1]] },
      ];
      for (let gi = 0; gi < specs.length; gi += 1) {
        const { name, probe } = specs[gi];
        let bestIdx = -1;
        let bestD = Infinity;
        for (let i = 0; i < openRing.length; i += 1) {
          const p = openRing[i];
          if (!isSolidSpot(p, 28)) continue;
          const d = dist(p, probe);
          if (d < bestD) {
            bestD = d;
            bestIdx = i;
          }
        }
        if (bestIdx < 0) continue;
        const gp = openRing[bestIdx];
        const prev = openRing[(bestIdx - 1 + openRing.length) % openRing.length];
        const next = openRing[(bestIdx + 1) % openRing.length];
        gates.push({
          id: `gate-r${r}-${gi}`,
          name,
          position: roundPt(gp),
          angle: computeOutwardNormalAngle(gp, prev, next, ringCenterPt, true),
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
/* 6. Step 3 — Gate-to-Core Curved L1 Arterials + Bridges + External Roads    */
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

  const outerWall = walls[0];
  if (outerWall) {
    const ringCenter = polygonCentroid(stripClosingDuplicate(outerWall.outerRing));
    const innerHub = walls.length >= 2 ? polygonCentroid(stripClosingDuplicate(walls[walls.length - 1].outerRing)) : coreCenter;

    if (orthogonal) {
      const openOuter = stripClosingDuplicate(outerWall.outerRing);
      const bb = computeBBox(openOuter);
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
            [r2(bb[0] - ext), r2(coreCenter[1])],
            [r2(bb[2] + ext), r2(coreCenter[1])],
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
        const railPts = [gPt, ...buildCurvedArterial(stubOut, extTarget, true, 0, rng)];
        streets.push({ id: `st-rail-ext-${gate.id}`, kind: 'rail', points: railPts, width: 4.5 });
        if (water.waterCaches.length > 0) {
          const r0 = railPts[0];
          const r1 = railPts[railPts.length - 1];
          const rdx = r1[0] - r0[0];
          const rdy = r1[1] - r0[1];
          const steps = Math.max(8, Math.ceil(Math.hypot(rdx, rdy) / 3));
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
          if (Math.abs(gPt[1] - coreCenter[1]) < 4) continue; // served directly by st-imp-axis-ew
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
          if (Math.abs(gPt[0] - coreCenter[0]) < 4) continue; // served directly by st-imp-axis-ns
          const endPt: Vec2 = [gPt[0], r2(coreCenter[1])];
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

      // Aim each inward arterial at a distinct perimeter point on a generous distributor ring (prevents 6–8 ray star hubs!)
      const ringR = water.harborPoly ? 68 : 42;
      const gAng = Math.atan2(gPt[1] - innerHub[1], gPt[0] - innerHub[0]);
      const targetPt: Vec2 = roundPt([
        innerHub[0] + Math.cos(gAng) * ringR,
        innerHub[1] + Math.sin(gAng) * ringR,
      ]);
      const rawInward: Vec2[] = [gPt, ...buildCurvedArterial(stubIn, targetPt, false, rng.range(8, 20), rng)];
      const artW = water.harborPoly ? 7.4 : 7.6;
      if (water.waterCaches.length > 0) {
        // Strictly truncate AT first quay centerline or dry bank (>= halfW + 3u clear of water — ZERO overhanging stubs or bare water crossings!)
        const trunc = truncatePolylineAtQuayOrWater(
          rawInward,
          water.quayStreets,
          water.waterCaches,
          water.harborPoly ? 12 : artW * 0.5 + 3.0,
        );
        if (trunc.points.length >= 2 && polylineLength(trunc.points) >= 12) {
          streets.push({ id: `st-art-in-${gate.id}`, kind: 'arterial', points: trunc.points, width: artW });
        }
      } else {
        streets.push({ id: `st-art-in-${gate.id}`, kind: 'arterial', points: rawInward, width: artW });
      }
    }
  }

  // Waterfront boulevards: radial arterials fanning cleanly from the exact shared hub down to the harbor quay
  if (water.harborPoly && water.harborCoastline) {
    const coast = water.harborCoastline;
    const hull = outerWall ? stripClosingDuplicate(outerWall.outerRing) : null;
    const hb = hull ? computeBBox(hull) : [0, 0, width, height];
    const hubPt: Vec2 = outerWall
      ? walls.length >= 2
        ? roundPt(polygonCentroid(stripClosingDuplicate(walls[walls.length - 1].outerRing)))
        : roundPt(coreCenter)
      : roundPt(coreCenter);
    const fracs = outerWall ? [0.24, 0.5, 0.76] : [0.24, 0.42, 0.58, 0.76];
    const portRingR = outerWall ? 68 : 0;
    const portAngles = [-Math.PI * 0.78, Math.PI * 0.5, -Math.PI * 0.22]; // unused fallback
    void portAngles;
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
      const quayTarget: Vec2 = [coast[idx][0], coast[idx][1] - 10];
      // Stagger southern fan departure angles cleanly around the wide R=68 distributor ring (>= 48u spacing between rays!)
      const fanAng = Math.atan2(quayTarget[1] - hubPt[1], quayTarget[0] - hubPt[0]) + (fi - 1) * 0.14;
      const start: Vec2 = outerWall
        ? roundPt([hubPt[0] + Math.cos(fanAng) * portRingR, hubPt[1] + Math.sin(fanAng) * portRingR])
        : [coreCenter[0] + (quayTarget[0] - coreCenter[0]) * 1.15, clamp(height * 0.08, 0, height)];
      const raw = buildCurvedArterial(start, quayTarget, false, rng.range(10, 22), rng);
      const trunc = truncatePolylineAtQuayOrWater(raw, water.quayStreets, water.waterCaches, 12);
      if (trunc.points.length >= 2 && polylineLength(trunc.points) >= 12) {
        streets.push({
          id: `st-port-fan-${Math.round(frac * 100)}`,
          kind: 'arterial',
          points: trunc.points,
          width: 7.2,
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
  rng: Prng,
): { kind: StreetBlockKind; ringRole: CityLandmarkRingHint } {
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

  for (const wc of water.waterCaches) {
    if (
      cx + 60 >= wc.minX &&
      cx - 60 <= wc.maxX &&
      cy + 60 >= wc.minY &&
      cy - 60 <= wc.maxY &&
      minDistToOpenRing(cx, cy, wc.open) < (water.harborPoly ? 54 : 34)
    ) {
      return { kind: rng.chance(water.harborPoly ? 0.6 : 0.5) ? 'dock' : 'commercial', ringRole };
    }
  }

  if (ringRole === 'palace') return { kind: rng.chance(0.75) ? 'core' : 'commercial', ringRole };
  if (ringRole === 'inner') {
    const r = rng.next();
    return { kind: r < 0.35 ? 'core' : r < 0.7 ? 'commercial' : 'residential', ringRole };
  }
  const r = rng.next();
  if (dCore < maxRadius * 0.45) {
    return { kind: r < 0.44 ? 'commercial' : r < 0.86 ? 'residential' : 'core', ringRole };
  }
  return { kind: r < 0.68 ? 'residential' : r < 0.86 ? 'commercial' : 'workshop', ringRole };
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
  opts: { farmland: boolean },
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
        decimatePolyline(line, 10),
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
    pushObstaclePolyline(obstacles, st.points, st.width * 0.5 + 0.55, st.width);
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

  // ---- Recursive organic / orthogonal half-plane BSP inside every ward
  const targetAt = (x: number, y: number): number => {
    const dn = clamp(dist([x, y], coreCenter) / Math.max(1, maxRadius), 0, 1);
    let m = isMega ? 168 + 48 * dn : mpu >= 2.5 ? 116 + 34 * dn : 86 + 26 * dn;
    if (isImperial) m *= 1.06;
    if (!opts.farmland) m *= 1.28;
    return m / mpu;
  };
  const streetW = isImperial ? 6.6 : isMega ? 5.6 : 4.6;
  const alleyW = isImperial ? 4.4 : isMega ? 3.8 : 3.0;
  const houseMinW = 17.5 / mpu;
  const houseMinD = 13.5 / mpu;
  const bsp = runObstacleBsp(
    wards,
    obstacles,
    width,
    height,
    {
      orthogonal: isImperial,
      targetAt,
      minLeafArea: (houseMinW + 1.8) * (houseMinD + 1.8) * 1.2,
      minLeafWidth: houseMinD + 1.8,
      gridOrigin: coreCenter,
      pitch: isImperial ? targetAt(coreCenter[0], coreCenter[1]) + streetW + 0.9 : 0,
      streetFor: (depth) =>
        depth <= 1 ? { width: streetW, kind: 'street' } : { width: alleyW, kind: 'alley' },
      skew: 0.12,
      maxNodes: 60000,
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
        ? 13.0
        : water.quayStreets.some((q) => q.id === 'st-quay-bank-a')
          ? 10.5
          : water.quayStreets.length > 0
            ? 5.5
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
      if (polylineLength(run) < 9) continue;
      blockStreets.push({
        id: `st-sub-${blockStreets.length}`,
        kind: ch.kind,
        points: run,
        width: ch.width,
      });
    }
  }

  // ---- Leaves → street-bounded blocks (flush to walls, riverbanks & arterials)
  const ordinaryKinds = new Set<StreetBlockKind>(['core', 'commercial', 'residential', 'workshop']);
  for (const leaf of bsp.leaves) {
    const poly = ensurePositiveWinding(leaf.map(roundPt));
    if (poly.length < 3) continue;
    const area = Math.abs(signedArea(poly));
    if (area < (houseMinW + 1.8) * (houseMinD + 1.8)) continue;
    const c = polygonCentroid(poly);
    if (!pointInPolyCache(c[0], c[1], boundaryCache)) continue;
    if (pointInAnyWater(c[0], c[1], water.waterCaches, 0)) continue;
    const cls = classifyBlockKind(c[0], c[1], coreCenter, maxRadius, walls, water, rng);
    let kind = cls.kind;
    if (kind !== 'dock' && kind !== 'core' && cls.ringRole !== 'palace') {
      const dOuter = walls.length > 0 ? minDistToOpenRing(c[0], c[1], boundaryOpen) : Infinity;
      const nearWall = dOuter < (isMega ? 85 : 55) && (walls.length <= 1 || cls.ringRole === 'outer');
      const pPark = nearWall ? 0.08 : 0.03;
      if (rng.chance(pPark)) kind = 'park';
    }
    const id = `blk-${blocks.length}`;
    const blk: StreetBlockZone = { id, kind, polygon: closeRing(poly), buildings: [] };
    if (ordinaryKinds.has(kind)) {
      const dn = clamp(dist(c, coreCenter) / Math.max(1, maxRadius), 0, 1);
      // Density gradient: core/inner tight lightwells, middle/outer spacious green private rear gardens
      // Keep courtyard polygons emitted on imperial_grid so >= 65% of siheyuan wards frame shaded inner yards
      const pCourt = isImperial
        ? 0.72
        : dn < 0.38
          ? (isMega ? 0.14 : 0.20)
          : dn < 0.72
            ? (isMega ? 0.32 : 0.40)
            : (isMega ? 0.42 : 0.52);
      if (kind !== 'workshop' && rng.chance(pCourt)) {
        const depthFactor = isImperial ? 16.5 : dn < 0.38 ? 19.5 : dn < 0.72 ? 15.0 : 12.5;
        const inner = insetPolygonByHalfPlanes(poly, depthFactor / mpu + 0.4 + (dn < 0.38 ? 0.8 : 1.6));
        if (inner.length >= 3 && Math.abs(signedArea(inner)) >= Math.max(24, area * (isImperial ? 0.12 : dn < 0.38 ? 0.14 : 0.20))) {
          blk.courtyard = closeRing(ensurePositiveWinding(inner.map(roundPt)));
          const pGarden = isImperial ? 0.26 : dn < 0.38 ? 0.22 : dn < 0.72 ? 0.65 : 0.82;
          if (rng.chance(pGarden)) {
            blk.hasCourtyardGarden = true;
          }
        }
      }
    }
    blocks.push(blk);
    ringRolesByBlockId.set(id, cls.ringRole);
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
    if (polyPolylineDistance(poly, st.points) >= need) {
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

function getLandmarkHalfSizes(size: CityLandmarkSize): [number, number] {
  switch (size) {
    case 'monumental':
      return [38, 28];
    case 'large':
      return [24, 18];
    case 'medium':
      return [17, 13];
    case 'small':
      return [12, 9];
  }
}

function buildLandmarkFootprint(
  cx: number,
  cy: number,
  size: CityLandmarkSize,
  category: CityLandmarkCategory,
  angle: number,
): { footprint: Vec2[]; courtyard?: Vec2[] } {
  const [hw, hh] = getLandmarkHalfSizes(size);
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
): RenderedCityLandmark[] {
  if (landmarkSpecs.length === 0) return [];
  const CLEAR = 3.5;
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
    .map((w) => ({
      outer: stripClosingDuplicate(w.moatOuterRing!),
      inner: w.moatInnerRing ? stripClosingDuplicate(w.moatInnerRing) : null,
    }));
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
  const placedPolys: Vec2[][] = [];
  const claimedBlockIds = new Set<string>();

  for (let i = 0; i < ordered.length; i += 1) {
    const spec = ordered[i];
    const meta = CITY_LANDMARK_CATEGORY_META[spec.category];
    const size: CityLandmarkSize = spec.size ?? meta.defaultSize;
    const colors = LANDMARK_COLOR_BY_CATEGORY[spec.category] ?? LANDMARK_COLOR_BY_CATEGORY.custom;
    const [hw, hh] = getLandmarkHalfSizes(size);
    const desiredRing = spec.ringHint;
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
        if (walls.length > 0) {
          const dWall = minDistToOpenRing(x, y, stripClosingDuplicate(walls[0].outerRing));
          if (dWall < 65) score -= 500;
        }
      }
      // Enforce directional hemisphere alignment for named landmarks (东*/西*/北*/南*)
      if (lmDir.east) score += x > cityCx + 18 ? 900 : -900;
      if (lmDir.west) score += x < cityCx - 18 ? 900 : -900;
      if (lmDir.north) score += y < cityCy - 18 ? 900 : -900;
      if (lmDir.south) score += y > cityCy + 18 ? 900 : -900;
      if (isWaterfront && waters.length > 0) {
        let minWD = Infinity;
        for (const w of waters) {
          const d = pointToPolyDistance(x, y, w.open);
          if (d < minWD) minWD = d;
        }
        score += minWD <= 80 ? 900 - minWD * 6 : -300 - minWD * 2;
      }
      return score + rng.range(-24, 24);
    };
    const validAt = (x: number, y: number, strictRing: boolean, cutLevel: 0 | 1 | 2): Vec2[] | null => {
      if (strictRing && !ringOk(x, y)) return null;
      const fp = makeRectPoly(x, y, hw, hh, angle);
      const fb = bboxOfPts(fp);
      if (fb.minX < 6 || fb.minY < 6 || fb.maxX > width - 6 || fb.maxY > height - 6) return null;
      for (const p of fp) if (!pointInPolyCache(p[0], p[1], outerCache)) return null;
      for (const wl of wallLines) {
        if (bboxGap4(fb, wl.box) > wl.half + CLEAR + 0.5) continue;
        if (polyPolylineDistance(fp, wl.line) < wl.half + CLEAR) return null;
      }
      for (const w of waters) {
        if (bboxGap4(fb, w.box) > CLEAR + 0.5) continue;
        if (polyPolyDistance(fp, w.open) < CLEAR) return null;
      }
      for (const m of moats) {
        if (polyPolylineDistance(fp, [...m.outer, m.outer[0]]) < CLEAR) return null;
        if (m.inner && polyPolylineDistance(fp, [...m.inner, m.inner[0]]) < CLEAR) return null;
        for (const p of fp) {
          if (pointInOpenPolyXY(p[0], p[1], m.outer) && !(m.inner && pointInOpenPolyXY(p[0], p[1], m.inner))) return null;
        }
      }
      for (const rs of roadSegs) {
        if (rs.cuttable && (cutLevel >= 2 || (cutLevel >= 1 && isPalace))) continue;
        if (bboxGap4(fb, rs.box) > rs.half + CLEAR + 0.5) continue;
        if (polySegDistance(fp, rs.a[0], rs.a[1], rs.b[0], rs.b[1]) < rs.half + CLEAR) return null;
      }
      for (let ppIdx = 0; ppIdx < placedPolys.length; ppIdx += 1) {
        const pp = placedPolys[ppIdx];
        // Leave a breathing plaza halo around the central palace so encircling ring roads never get choked!
        const minGap = ppIdx === 0 && placed[0]?.category === 'palace' && !isPalace ? 26 : 10;
        if (polyPolyDistance(fp, pp) < minGap) return null;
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

    const { footprint, courtyard } = buildLandmarkFootprint(bestPt[0], bestPt[1], size, spec.category, angle);
    const fpOpen = stripClosingDuplicate(footprint);
    placedPolys.push(fpOpen);

    // Claim the whole parcel(s) under the precinct as a paved forecourt plaza
    const infl = makeRectPoly(bestPt[0], bestPt[1], hw + 6, hh + 6, angle);
    for (const blk of layout.blocks) {
      if (blk.kind === 'farm' || claimedBlockIds.has(blk.id)) continue;
      const c = polygonCentroid(stripClosingDuplicate(blk.polygon));
      if (pointInOpenPolyXY(c[0], c[1], infl)) {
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
      const outerWall = layout.walls?.[0] ?? layout.wall;
      const outerCache = outerWall ? buildPolyCache(outerWall.outerRing) : null;
      const maxSpanU = Math.min(240, Math.max(120, 1150 / Math.max(0.5, mpu)));
      const deckW = r2(clamp((spec.widthMeters ?? 22) / mpu, 8, 16));
      const primaryRiver = layout.waterFeatures.find(
        (wf) => (wf.kind === 'river' || wf.kind === 'canal') && wf.centerline && wf.centerline.length >= 2,
      );
      let fromPt: Vec2 | undefined;
      let toPt: Vec2 | undefined;

      if (primaryRiver && primaryRiver.centerline) {
        const cl = primaryRiver.centerline;
        const hws = estimateRibbonHalfWidths(primaryRiver);
        const ordinaryBridges = primaryRiver.bridges ?? [];
        const originLm = findLandmark(spec.connectsFrom);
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
        const tPref = fromPt0 && toPt0 ? tFrom * 0.62 + tTo * 0.38 : tFrom;
        const wantDir = fromPt0 && toPt0 && dist(fromPt0, toPt0) > 20
          ? [(toPt0[0] - fromPt0[0]) / dist(fromPt0, toPt0), (toPt0[1] - fromPt0[1]) / dist(fromPt0, toPt0)]
          : null;
        let bestScore = -Infinity;
        for (let t = 0.16; t <= 0.84; t += 0.01) {
          const s = samplePolylineAtT(cl, t);
          const hw = hws[clamp(Math.round(t * (hws.length - 1)), 0, hws.length - 1)] ?? 30;
          const halfSpan = clamp(hw + 14, 38, Math.min(maxSpanU * 0.48, 86));
          let A: Vec2 = [s.point[0] + s.normal[0] * halfSpan, s.point[1] + s.normal[1] * halfSpan];
          let B: Vec2 = [s.point[0] - s.normal[0] * halfSpan, s.point[1] - s.normal[1] * halfSpan];
          // Orient A on origin side, B on destination side
          if (fromPt0 && dist(B, fromPt0) < dist(A, fromPt0)) {
            const tmp = A;
            A = B;
            B = tmp;
          }
          // Anchor A gracefully near origin landmark's plaza edge if within reach (zero clipping!)
          if (originLm && fromPt0 && dist(A, fromPt0) < 95) {
            const ob = bboxOfPts(stripClosingDuplicate(originLm.footprint));
            const lmR = Math.hypot((ob.maxX - ob.minX) * 0.5, (ob.maxY - ob.minY) * 0.5) + deckW * 0.5 + 5.0;
            const dToRiver = dist(fromPt0, s.point);
            if (dToRiver > lmR + hw * 0.7 && dToRiver + hw + 14 <= maxSpanU) {
              const ux = (s.point[0] - fromPt0[0]) / Math.max(1e-6, dToRiver);
              const uy = (s.point[1] - fromPt0[1]) / Math.max(1e-6, dToRiver);
              const edgeA: Vec2 = [fromPt0[0] + ux * lmR, fromPt0[1] + uy * lmR];
              if (!pointInAnyWater(edgeA[0], edgeA[1], waterCaches, 2.0)) {
                A = edgeA;
              }
            }
          }
          if (outerCache && (!pointInPolyCache(A[0], A[1], outerCache) || !pointInPolyCache(B[0], B[1], outerCache))) continue;
          if (dist(A, B) > maxSpanU || dist(A, B) < hw * 1.6) continue;
          let lmHit = false;
          for (const lm of landmarks) {
            if (polySegDistance(stripClosingDuplicate(lm.footprint), A[0], A[1], B[0], B[1]) < deckW * 0.5 + 3.5) {
              lmHit = true;
              break;
            }
          }
          if (lmHit) continue;
          const minOrd =
            ordinaryBridges.length > 0 ? Math.min(...ordinaryBridges.map((br) => dist(br.position, s.point))) : 999;
          // Check BOTH mid-river point and shifted A/B chord against ordinary bridges (>= 36u spacing!)
          const minOrdChord =
            ordinaryBridges.length > 0
              ? Math.min(...ordinaryBridges.map((br) => Math.sqrt(pointToSegDistSq(br.position[0], br.position[1], A[0], A[1], B[0], B[1]))))
              : 999;
          if (minOrd < 36 || minOrdChord < 36) continue;
          let wallPenalty = 0;
          for (const wl of wallLines) {
            for (let k = 1; k < wl.line.length; k += 1) {
              const a = wl.line[k - 1];
              const b = wl.line[k];
              if (segSegDistXY(a[0], a[1], b[0], b[1], A[0], A[1], B[0], B[1]) < wl.half + deckW * 0.5 + 3.4) {
                wallPenalty += 5000;
                break;
              }
            }
          }
          let dirBonus = 0;
          if (wantDir) {
            const bl = Math.max(1e-6, dist(A, B));
            const dot = ((B[0] - A[0]) * wantDir[0] + (B[1] - A[1]) * wantDir[1]) / bl;
            dirBonus = Math.max(0, dot) * 140;
          }
          const originProx = fromPt0 ? -Math.min(180, dist(A, fromPt0)) * 1.4 : 0;
          const score = -Math.abs(t - tPref) * 720 + dirBonus + originProx - wallPenalty + Math.min(90, minOrd) * 0.6;
          if (score > bestScore) {
            bestScore = score;
            fromPt = A;
            toPt = B;
          }
        }
      }

      // Helper: verify an elevated span genuinely crosses actual water (NEVER draw dry-land floating white decks!)
      const spanCrossesWater = (a: Vec2, b: Vec2): boolean => {
        if (waterCaches.length === 0) return false;
        const steps = Math.max(8, Math.ceil(dist(a, b) / 4));
        for (let k = 1; k < steps; k += 1) {
          const t = k / steps;
          if (pointInAnyWater(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, waterCaches, 0)) return true;
        }
        return false;
      };

      if (fromPt && toPt && dist(fromPt, toPt) > 25 && spanCrossesWater(fromPt, toPt)) {
        const mid: Vec2 = [(fromPt[0] + toPt[0]) * 0.5, (fromPt[1] + toPt[1]) * 0.5];
        const monPts: Vec2[] = [roundPt(fromPt), roundPt(mid), roundPt(toPt)];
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
        continue;
      }
      // No valid water-crossing span found: skip floating elevated deck (never run over dry land!).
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
        } else if (wantsNS && !wantsEW) {
          score += sDy > sDx * 1.5 ? 500 : -400;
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
  const cr = (o: Vec2, p: Vec2, q: Vec2): number => (p[0] - o[0]) * (q[1] - o[1]) - (p[1] - o[1]) * (q[0] - o[0]);
  const d1 = cr(a, b, c);
  const d2 = cr(a, b, d);
  const d3 = cr(c, d, a);
  const d4 = cr(c, d, b);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) {
    const t = d3 / (d3 - d4);
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  }
  return null;
}

function segSegClosestPair(a: Vec2, b: Vec2, c: Vec2, d: Vec2): { d: number; p: Vec2; q: Vec2 } {
  const x = properCrossPoint(a, b, c, d);
  if (x) return { d: 0, p: x, q: x };
  const closest = (p: Vec2, s0: Vec2, s1: Vec2): Vec2 => {
    const dx = s1[0] - s0[0];
    const dy = s1[1] - s0[1];
    const l2 = dx * dx + dy * dy;
    if (l2 <= 1e-12) return s0;
    const t = clamp(((p[0] - s0[0]) * dx + (p[1] - s0[1]) * dy) / l2, 0, 1);
    return [s0[0] + dx * t, s0[1] + dy * t];
  };
  let best = { d: Infinity, p: a, q: c };
  const q1 = closest(a, c, d);
  const d1 = dist(a, q1);
  if (d1 < best.d) best = { d: d1, p: a, q: q1 };
  const q2 = closest(b, c, d);
  const d2 = dist(b, q2);
  if (d2 < best.d) best = { d: d2, p: b, q: q2 };
  const p3 = closest(c, a, b);
  const d3 = dist(c, p3);
  if (d3 < best.d) best = { d: d3, p: p3, q: c };
  const p4 = closest(d, a, b);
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
 * Builds a true stone-paved encircling palace/core ring plaza road + compact paved bridgehead
 * confluence aprons at every cross-river / cross-canal bridge landing, trimming approaching
 * arterials flush onto the ring centerline (zero floating round-capped sausage stubs, zero 6-8 ray star hubs!).
 */
function buildCoreRingPlazaAndBridgeheads(layout: StreetLayoutScene): void {
  const walls = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  const waterCaches = layout.waterFeatures.map((wf) => buildPolyCache(wf.polygon)).filter((w) => w.open.length >= 3);
  const landmarks = layout.landmarks ?? [];
  const isOrth = layout.morphology === 'imperial_grid';

  // 1. Stone bridgehead confluence aprons at every ordinary bridge's dry bank landings
  let bhIdx = 0;
  for (const wf of layout.waterFeatures) {
    if (!wf.bridges || wf.bridges.length === 0) continue;
    for (const br of wf.bridges) {
      const halfLen = (br.length ?? Math.max(18, br.width * 2.5)) * 0.5;
      const halfW = Math.max(6.8, br.width * 0.95);
      const ca = Math.cos(br.angle);
      const sa = Math.sin(br.angle);
      const nx = -sa;
      const ny = ca;
      for (const side of [-1, 1] as const) {
        const cx = br.position[0] + ca * side * (halfLen + 2.5);
        const cy = br.position[1] + sa * side * (halfLen + 2.5);
        if (pointInAnyWater(cx, cy, waterCaches, 0.5)) continue;
        // Skip if colliding with any landmark
        if (landmarks.some((lm) => pointToPolyDistance(cx, cy, stripClosingDuplicate(lm.footprint)) < 8)) continue;
        const depth = Math.max(5.5, br.width * 0.72);
        const widen = halfW + 2.8;
        const pts: Vec2[] = [
          [cx - ca * side * 2.2 - nx * halfW, cy - sa * side * 2.2 - ny * halfW],
          [cx + ca * side * depth - nx * widen, cy + sa * side * depth - ny * widen],
          [cx + ca * side * (depth + 2.4) - nx * (widen * 0.72), cy + sa * side * (depth + 2.4) - ny * (widen * 0.72)],
          [cx + ca * side * (depth + 2.4) + nx * (widen * 0.72), cy + sa * side * (depth + 2.4) + ny * (widen * 0.72)],
          [cx + ca * side * depth + nx * widen, cy + sa * side * depth + ny * widen],
          [cx - ca * side * 2.2 + nx * halfW, cy - sa * side * 2.2 + ny * halfW],
        ];
        layout.blocks.push({
          id: `plaza-bridgehead-${bhIdx}`,
          kind: 'plaza',
          polygon: closeRing(ensurePositiveWinding(pts.map(roundPt))),
          buildings: [],
        });
        bhIdx += 1;
      }
    }
  }

  // 2. Encircling ring palace / distributor plaza + seamless closed ring road (ALL 4 non-imperial presets!)
  if (isOrth || layout.style === 'rural_village') return;
  const isHarbor = layout.morphology === 'crescent_harbor';
  const palace = landmarks.find((l) => l.category === 'palace');
  const innerWall = walls.length >= 2 ? walls[walls.length - 1] : walls[0];
  const innerCache = innerWall ? buildPolyCache(innerWall.outerRing) : null;
  const hubCenter: Vec2 = walls.length >= 2 ? [innerCache!.cx, innerCache!.cy] : layout.coreCenter ?? [800, 500];
  const baseCenter: Vec2 = layout.coreCenter ?? [800, 500];
  // On crescent_harbor, center the wide distributor ring at the arterial hub (breaks 6-8 ray star hubs!)
  const centerCandidates: Vec2[] = isHarbor
    ? (palace && dist(palace.position, hubCenter) < 95 ? [palace.position, hubCenter] : [hubCenter, ...(palace ? [palace.position] : [])])
    : (palace ? [palace.position, hubCenter, baseCenter] : [hubCenter, baseCenter]);
  // Add offset dry-bank fallback candidates (e.g. tight canal islands where palace sits right by Grand Canal)
  for (const [ox, oy] of [[0, -44], [0, -70], [0, 44], [-44, 0], [44, 0]] as const) {
    centerCandidates.push([baseCenter[0] + ox, baseCenter[1] + oy]);
  }

  const ringRoadW = isHarbor ? 7.0 : 6.6;
  const ringHalf = ringRoadW * 0.5;
  const N = 32;

  const wallLines = walls.flatMap((w) =>
    (w.segments && w.segments.length > 0 ? w.segments : [closeRing(stripClosingDuplicate(w.outerRing))]).map((line) => ({
      line,
      half: w.thickness * 0.5,
    })),
  );
  const ptIsClear = (px: number, py: number): boolean => {
    if (pointInAnyWater(px, py, waterCaches, ringHalf + 2.2)) return false;
    for (const wl of wallLines) {
      if (minDistToPolylineXY(px, py, wl.line) < wl.half + ringHalf + 3.4) return false;
    }
    for (const lm of landmarks) {
      if (pointToPolyDistance(px, py, stripClosingDuplicate(lm.footprint)) < ringHalf + 3.4) return false;
      for (const wing of lm.wings ?? []) {
        if (pointToPolyDistance(px, py, stripClosingDuplicate(wing)) < ringHalf + 3.4) return false;
      }
    }
    return true;
  };
  const ringIsClear = (pts: readonly Vec2[]): boolean => {
    const open = stripClosingDuplicate(pts);
    for (const p of open) {
      if (!ptIsClear(p[0], p[1])) return false;
    }
    // Check segment midpoints too so no chord slices through a landmark corner or wall
    for (let i = 0; i < open.length; i += 1) {
      const a = open[i];
      const b = open[(i + 1) % open.length];
      if (!ptIsClear((a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5)) return false;
    }
    return true;
  };

  let chosenCenter: Vec2 = centerCandidates[0];
  let chosenRing: Vec2[] | null = null;

  for (const candCenter of centerCandidates) {
    let baseRx = isHarbor ? 68 : 42;
    let baseRy = isHarbor ? 56 : 36;
    if (!isHarbor && palace && dist(candCenter, palace.position) < 2) {
      const pb = bboxOfPts(stripClosingDuplicate(palace.footprint));
      baseRx = Math.max(32, (pb.maxX - pb.minX) * 0.5 + ringHalf + 9.0);
      baseRy = Math.max(28, (pb.maxY - pb.minY) * 0.5 + ringHalf + 9.0);
    }
    const buildRing = (rx: number, ry: number): Vec2[] => {
      const pts: Vec2[] = [];
      for (let i = 0; i < N; i += 1) {
        const a = (i / N) * Math.PI * 2;
        pts.push([r2(candCenter[0] + Math.cos(a) * rx), r2(candCenter[1] + Math.sin(a) * ry)]);
      }
      return closeRing(pts);
    };
    for (const sc of isHarbor ? [1.0, 0.90, 0.80, 1.08, 0.72, 0.62] : [1.0, 1.08, 0.94, 1.18, 0.88, 1.28, 0.80, 0.70]) {
      const cand = buildRing(baseRx * sc, baseRy * sc);
      if (ringIsClear(cand)) {
        chosenRing = cand;
        chosenCenter = candCenter;
        break;
      }
    }
    if (chosenRing) break;

    // Fallback: organically deflect individual ring vertices radially outward/inward to clear tight obstacles
    const adaptive: Vec2[] = [];
    let okAdaptive = true;
    for (let i = 0; i < N; i += 1) {
      const a = (i / N) * Math.PI * 2;
      let found: Vec2 | null = null;
      for (const rs of [1.0, 1.12, 1.24, 1.36, 0.90, 0.80, 1.48, 0.70]) {
        const px = r2(candCenter[0] + Math.cos(a) * baseRx * rs);
        const py = r2(candCenter[1] + Math.sin(a) * baseRy * rs);
        if (ptIsClear(px, py)) {
          found = [px, py];
          break;
        }
      }
      if (!found) { okAdaptive = false; break; }
      adaptive.push(found);
    }
    if (okAdaptive && adaptive.length >= N) {
      const smoothed = closeRing(chaikinSmoothOpen([...adaptive, adaptive[0]], 1).slice(0, N).map(roundPt));
      if (ringIsClear(smoothed)) {
        chosenRing = smoothed;
        chosenCenter = candCenter;
        break;
      }
    }
  }
  if (!chosenRing) return;

  // Paved plaza apron slightly outside the ring road center
  const apronPts: Vec2[] = stripClosingDuplicate(chosenRing).map((p) => {
    const dx = p[0] - chosenCenter[0];
    const dy = p[1] - chosenCenter[1];
    const l = Math.max(1e-6, Math.hypot(dx, dy));
    return roundPt([p[0] + (dx / l) * (ringHalf + 1.5), p[1] + (dy / l) * (ringHalf + 1.5)]);
  });
  layout.blocks.unshift({
    id: 'plaza-palace-ring',
    kind: 'plaza',
    polygon: closeRing(ensurePositiveWinding(apronPts)),
    buildings: [],
  });
  layout.streets.push({
    id: 'st-core-ring-plaza',
    kind: 'arterial',
    points: chosenRing,
    width: ringRoadW,
  });

  // Trim approaching inward arterials & port fan boulevards cleanly onto the ring road centerline
  const ringCache = buildPolyCache(chosenRing);
  for (const st of layout.streets) {
    if (!st.id.startsWith('st-art-in-') && !st.id.startsWith('st-port-fan-')) continue;
    if (st.elevated || st.points.length < 2) continue;
    const trimmed: Vec2[] = [];
    for (let i = 0; i < st.points.length; i += 1) {
      const p = st.points[i];
      const inside = pointInPolyCache(p[0], p[1], ringCache);
      if (i > 0) {
        const prev = st.points[i - 1];
        const prevIn = pointInPolyCache(prev[0], prev[1], ringCache);
        if (prevIn !== inside) {
          let hitPt: Vec2 | null = null;
          let bestT = Infinity;
          for (let k = 1; k < chosenRing.length; k += 1) {
            const hit = segIntersectParams(
              prev[0], prev[1], p[0], p[1],
              chosenRing[k - 1][0], chosenRing[k - 1][1], chosenRing[k][0], chosenRing[k][1],
            );
            if (hit && hit[0] < bestT) {
              bestT = hit[0];
              hitPt = roundPt([prev[0] + (p[0] - prev[0]) * hit[0], prev[1] + (p[1] - prev[1]) * hit[0]]);
            }
          }
          if (hitPt) {
            if (!prevIn) {
              trimmed.push(hitPt);
              break;
            }
            trimmed.length = 0;
            trimmed.push(hitPt);
            continue;
          }
        }
      }
      if (!inside) trimmed.push(p);
    }
    if (trimmed.length >= 2 && polylineLength(trimmed) >= 14) {
      // Snap last point (if facing ring) cleanly onto the ring road so zero floating gap or overlapping slab occurs!
      const p0 = trimmed[0];
      const pLast = trimmed[trimmed.length - 1];
      if (pointInPolyCache(p0[0], p0[1], ringCache)) continue;
      if (st.id.startsWith('st-port-fan-') && minDistToOpenRing(pLast[0], pLast[1], ringCache.open) < 28) {
        continue;
      }
      st.points = trimmed;
    } else if (trimmed.length < 2 && polylineLength(st.points) < 40) {
      st.points = [];
    }
  }
  layout.streets = layout.streets.filter((s) => s.points.length >= 2);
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
      }
    }
  }
}

function pruneOrphanRoadFragments(layout: StreetLayoutScene): void {
  const walls = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  const gates: Vec2[] = [];
  for (const w of walls) {
    for (const g of w.gates) gates.push(g.position);
    for (const t of w.watergateTowers ?? []) gates.push(t);
  }
  const boxes = layout.streets.map((s) => bboxOfPts(s.points));
  const keep: StreetSegment[] = [];
  for (let i = 0; i < layout.streets.length; i += 1) {
    const st = layout.streets[i];
    if (
      st.elevated ||
      st.isLandmarkStreet ||
      st.id.startsWith('st-bridge-') ||
      st.id.includes('quay') ||
      st.points.length < 2
    ) {
      keep.push(st);
      continue;
    }
    const len = polylineLength(st.points);
    if (len >= 52) {
      keep.push(st);
      continue;
    }
    const p0 = st.points[0];
    const p1 = st.points[st.points.length - 1];
    const nearBorder = (p: Vec2): boolean => p[0] < 24 || p[0] > 1576 || p[1] < 24 || p[1] > 976;
    const nearAnyGate = (p: Vec2): boolean => gates.some((g) => dist(g, p) <= 9.5);
    let connected = nearBorder(p0) || nearBorder(p1) || nearAnyGate(p0) || nearAnyGate(p1);
    if (!connected) {
      const bi = boxes[i];
      for (let j = 0; j < layout.streets.length; j += 1) {
        if (i === j || layout.streets[j].points.length < 2) continue;
        const o = layout.streets[j];
        const tol = Math.max(st.width, o.width) * 0.5 + 4.5;
        if (bboxGap4(bi, boxes[j]) > tol) continue;
        if (
          minDistToPolylineXY(p0[0], p0[1], o.points) <= tol ||
          minDistToPolylineXY(p1[0], p1[1], o.points) <= tol
        ) {
          connected = true;
          break;
        }
      }
    }
    if (connected) keep.push(st);
  }
  layout.streets = keep;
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
    w.segments = (w.segments ?? []).map((line) => densifyLineAroundPoints(line, allGatePts, 6.0));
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
  const out: StreetSegment[] = [];
  for (const st of layout.streets) {
    if (st.elevated) {
      out.push(st);
      continue;
    }
    const half = st.width * 0.5;
    const ownGates = traversingByStreet.get(st.id) ?? [];
    const nearOwnGate = (p: Vec2, r: number): boolean => ownGates.some((g) => dist(g, p) <= r);
    const nearAnyGate = (p: Vec2, r: number): boolean => allGatePts.some((g) => dist(g, p) <= r);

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
        if (x) return !nearAnyGate(x, 7.8);
        const cl = segSegClosestPair(ws.a, ws.b, c, d);
        return cl.d < need + 0.02 && !nearOwnGate(cl.p, 7.9) && !nearOwnGate(cl.q, 7.9);
      });
    }
    if (!bad) {
      out.push(st);
      continue;
    }
    const runs = splitPolylineByPredicate(
      st.points,
      (x, y) => {
        if (nearOwnGate([x, y], 6.8)) return true;
        wStamp += 1;
        const curStp = wStamp;
        return !wallGrid.query(x - half - 4, y - half - 4, x + half + 4, y + half + 4, (idx) => {
          if (wVisit[idx] === curStp) return false;
          wVisit[idx] = curStp;
          const ws = wallSegs[idx];
          const need = ws.half + half + 3.6;
          if (x < ws.box.minX - need || x > ws.box.maxX + need || y < ws.box.minY - need || y > ws.box.maxY + need) return false;
          return Math.sqrt(pointToSegDistSq(x, y, ws.a[0], ws.a[1], ws.b[0], ws.b[1])) < need;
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

  // Drop tiny disconnected orphan road pills and re-prune any gate left roadless
  pruneOrphanRoadFragments(layout);
  finalizeWallRoadAndLabels(layout);
  for (const w of walls) {
    w.gates = w.gates.filter(
      (g) =>
        Boolean(g.anchorId) ||
        layout.streets.some(
          (st) => st.points.length >= 2 && minDistToPolylineXY(g.position[0], g.position[1], st.points) <= 7.5,
        ),
    );
  }
}

/* -------------------------------------------------------------------------- */
/* 9. Step 6 — Crisp Readable Perimeter-Block Architecture + Outer Ecology    */
/* -------------------------------------------------------------------------- */

interface BuildingTypeSpec {
  kind: StreetBlockKind;
  wMin: number;
  wMax: number;
  dMin: number;
  dMax: number;
}

/** Real-meter architectural catalogue (residential rowhouses strictly 12m–28m × 11m–22m; substantial guildhalls/manors/warehouses on megacities). */
const HOUSE_SPEC: BuildingTypeSpec = { kind: 'residential', wMin: 12.5, wMax: 27.5, dMin: 12.5, dMax: 20.5 };
const MEGA_HOUSE_SPEC: BuildingTypeSpec = { kind: 'residential', wMin: 18.0, wMax: 28.0, dMin: 17.5, dMax: 22.0 };
const COTTAGE_SPEC: BuildingTypeSpec = { kind: 'residential', wMin: 12.0, wMax: 22.0, dMin: 11.0, dMax: 16.5 };
const HALL_SPEC: BuildingTypeSpec = { kind: 'commercial', wMin: 18, wMax: 28, dMin: 14, dMax: 22 };
const MEGA_HALL_SPEC: BuildingTypeSpec = { kind: 'commercial', wMin: 36, wMax: 58, dMin: 24, dMax: 36 };
const WORKSHOP_SPEC: BuildingTypeSpec = { kind: 'workshop', wMin: 16, wMax: 28, dMin: 13, dMax: 20 };
const MEGA_WORKSHOP_SPEC: BuildingTypeSpec = { kind: 'workshop', wMin: 32, wMax: 52, dMin: 22, dMax: 32 };
const MANOR_SPEC: BuildingTypeSpec = { kind: 'core', wMin: 20, wMax: 28, dMin: 15, dMax: 22 };
const MEGA_MANOR_SPEC: BuildingTypeSpec = { kind: 'core', wMin: 36, wMax: 58, dMin: 26, dMax: 38 };
const WAREHOUSE_SPEC: BuildingTypeSpec = { kind: 'dock', wMin: 22, wMax: 38, dMin: 14, dMax: 21 };
const MEGA_WAREHOUSE_SPEC: BuildingTypeSpec = { kind: 'dock', wMin: 38, wMax: 60, dMin: 22, dMax: 32 };

function pickBuildingSpec(blockKind: StreetBlockKind, isMega: boolean, rng: Prng): BuildingTypeSpec {
  const r = rng.next();
  const house = isMega ? MEGA_HOUSE_SPEC : HOUSE_SPEC;
  const hall = isMega ? MEGA_HALL_SPEC : HALL_SPEC;
  const shop = isMega ? MEGA_WORKSHOP_SPEC : WORKSHOP_SPEC;
  const manor = isMega ? MEGA_MANOR_SPEC : MANOR_SPEC;
  const dock = isMega ? MEGA_WAREHOUSE_SPEC : WAREHOUSE_SPEC;
  switch (blockKind) {
    case 'commercial':
      return r < (isMega ? 0.22 : 0.3) ? house : r < 0.78 ? hall : r < 0.9 ? shop : manor;
    case 'core':
      return r < (isMega ? 0.2 : 0.25) ? house : r < 0.76 ? manor : hall;
    case 'workshop':
      return r < (isMega ? 0.22 : 0.28) ? house : r < 0.86 ? shop : hall;
    case 'dock':
      return r < 0.18 ? house : r < 0.45 ? hall : dock;
    default:
      if (isMega) return r < 0.38 ? house : r < 0.62 ? shop : r < 0.82 ? manor : hall;
      return r < 0.76 ? house : r < 0.89 ? shop : r < 0.96 ? manor : hall;
  }
}

interface BuildingCtx {
  waterCaches: PolyCache[];
  walls: Array<{ a: Vec2; b: Vec2; buf: number; box: BBox4 }>;
  wallGrid: FlatSpatialGrid<number>;
  landmarks: Array<{ open: Vec2[]; box: BBox4 }>;
  roads: Array<{ a: Vec2; b: Vec2; half: number; box: BBox4 }>;
  roadGrid: FlatSpatialGrid<number>;
  moats: Array<{ outer: Vec2[]; inner: Vec2[] | null; box: BBox4 }>;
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
    // Include elevated monumental bridges/viaducts (+3u abutment clearance) so 0 roofs sit beneath arches!
    const isElevatedMon = Boolean(st.elevated) || st.style === 'monumental_bridge' || st.style === 'viaduct';
    const half = isElevatedMon ? Math.max(6.5, st.width) * 0.5 + 3.0 : st.width * 0.5;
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
  const moats: BuildingCtx['moats'] = [];
  for (const w of wallsList) {
    if (!w.hasMoat || !w.moatOuterRing) continue;
    const outer = stripClosingDuplicate(w.moatOuterRing);
    moats.push({ outer, inner: w.moatInnerRing ? stripClosingDuplicate(w.moatInnerRing) : null, box: bboxOfPts(outer) });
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
function buildingIsClear(poly: readonly Vec2[], ctx: BuildingCtx, scope: BlockClearScope): boolean {
  const bb = bboxOfPts(poly);
  if (!scope.skipWater && ctx.waterCaches.length > 0 && polyHitsWater(poly, ctx.waterCaches, 1.0)) return false;
  if (!scope.skipWalls) {
    ctx.stamp.v += 1;
    const st = ctx.stamp.v;
    const hit = ctx.wallGrid.query(bb.minX, bb.minY, bb.maxX, bb.maxY, (idx) => {
      if (ctx.visitW[idx] === st) return false;
      ctx.visitW[idx] = st;
      const w = ctx.walls[idx];
      if (bboxGap4(bb, w.box) >= w.buf) return false;
      return polySegDistance(poly, w.a[0], w.a[1], w.b[0], w.b[1]) < w.buf;
    });
    if (hit) return false;
  }
  for (let i = 0; i < scope.landmarks.length; i += 1) {
    const lm = scope.landmarks[i];
    if (bboxGap4(bb, lm.box) >= 3.6) continue;
    if (polyPolyDistance(poly, lm.open) < 3.5) return false;
  }
  if (!scope.skipMoat) {
    for (const m of ctx.moats) {
      if (bboxGap4(bb, m.box) > 2) continue;
      for (const p of poly) {
        if (pointInOpenPolyXY(p[0], p[1], m.outer) && !(m.inner && pointInOpenPolyXY(p[0], p[1], m.inner))) return false;
      }
      if (polyPolylineDistance(poly, [...m.outer, m.outer[0]]) < 1.5) return false;
      if (m.inner && polyPolylineDistance(poly, [...m.inner, m.inner[0]]) < 1.5) return false;
    }
  }
  for (let i = 0; i < scope.roads.length; i += 1) {
    const r = scope.roads[i];
    if (bboxGap4(bb, r.box) >= r.half + 0.45) continue;
    if (polySegDistance(poly, r.a[0], r.a[1], r.b[0], r.b[1]) < r.half + 0.45) return false;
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
 * Packs true enclosed 4-sided siheyuan courtyard compounds inside orthogonal `imperial_grid` wards:
 * North main hall (tier 2–3), East & West side wings (tier 1–2), South gatehouse wing (tier 1),
 * framing crisp rectangular inner courtyards with abutting seams (0.12–0.28u, zero overlap!).
 */
function packSiheyuanBlock(
  blk: StreetBlockZone,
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
  const bb = bboxOfPts(F);
  const bW = bb.maxX - bb.minX;
  const bH = bb.maxY - bb.minY;
  const palette = ROOF_PALETTES_BY_RING[role];
  const out: StreetBuildingFootprint[] = [];
  const placed: Array<{ poly: Vec2[]; bb: BBox4 }> = [];
  const SEAM = 0.16;

  // Choose compound grid (1×1, 2×1, 1×2, or 2×2) sized cleanly to the ward and budget
  const minCellW = Math.max(12.5, (38 / mpu));
  const minCellH = Math.max(12.5, (38 / mpu));
  const maxCols = dn < 0.45 ? 2 : bW >= minCellW * 2.15 ? 2 : 1;
  const maxRows = dn < 0.45 ? 2 : bH >= minCellH * 2.15 ? 2 : 1;
  const nCols = Math.max(1, Math.min(maxCols, Math.floor(bW / minCellW)));
  const nRows = Math.max(1, Math.min(maxRows, Math.floor(bH / minCellH)));
  const lane = dn < 0.45 ? 1.4 : dn < 0.78 ? 2.4 : 3.2;
  const cellW = (bW - lane * (nCols - 1)) / nCols;
  const cellH = (bH - lane * (nRows - 1)) / nRows;
  if (cellW < 9.5 || cellH < 9.5) return [];

  const commit = (poly: Vec2[], kind: StreetBlockKind, ridge: number, heightTier: 1 | 2 | 3): boolean => {
    if (!isSimplePoly(poly)) return false;
    for (const p of poly) if (!pointInPolyCache(p[0], p[1], Fc)) return false;
    const pbb = bboxOfPts(poly);
    for (const q of placed) {
      if (bboxGap4(pbb, q.bb) >= 0.08) continue;
      if (polyPolyDistance(poly, q.poly) < 0.08) return false;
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
    });
    return true;
  };

  for (let r = 0; r < nRows && out.length < cap; r += 1) {
    for (let c = 0; c < nCols && out.length < cap; c += 1) {
      const x0 = bb.minX + c * (cellW + lane);
      const y0 = bb.minY + r * (cellH + lane);
      const x1 = x0 + cellW;
      const y1 = y0 + cellH;

      // Outer density fade: occasionally skip a corner compound for a garden yard
      if (dn > 0.76 && nCols * nRows >= 2 && rng.chance(0.28)) continue;

      const dMax = dn < 0.42 ? 22 / mpu : dn < 0.72 ? 18.5 / mpu : 16 / mpu;
      const dN = clamp(rng.range(dMax * 0.88, dMax * 1.15), 2.9, Math.min(cellH * 0.36, 5.8));
      const dS = clamp(rng.range(dMax * 0.72, dMax * 0.96), 2.5, Math.min(cellH * 0.32, 4.8));
      const dE = clamp(rng.range(dMax * 0.76, dMax * 1.00), 2.6, Math.min(cellW * 0.32, 4.8));
      const dW = clamp(rng.range(dMax * 0.76, dMax * 1.00), 2.6, Math.min(cellW * 0.32, 4.8));

      const kind = blk.kind;
      const mainTier: 1 | 2 | 3 = dn < 0.38 || kind === 'core' ? 3 : 2;
      const sideTier: 1 | 2 | 3 = dn < 0.42 ? 2 : 1;
      const southTier: 1 | 2 | 3 = kind === 'core' && dn < 0.3 ? 2 : 1;

      const wy0 = y0 + dN + SEAM;
      const wy1 = y1 - dS - SEAM;
      // On ~30% of siheyuan compounds, wrap the North main hall + West wing into a continuous 6-vertex L-shaped corner wing!
      const useLCorner = wy1 - wy0 >= 2.2 && rng.chance(0.30);
      if (useLCorner) {
        const lPoly: Vec2[] = [
          [x0, y0],
          [x1, y0],
          [x1, y0 + dN],
          [x0 + dW, y0 + dN],
          [x0 + dW, wy1],
          [x0, wy1],
        ];
        if (commit(lPoly, kind, 0, mainTier)) {
          if (out.length < cap) {
            commit([[x0, y1 - dS], [x1, y1 - dS], [x1, y1], [x0, y1]], kind, 0, southTier);
          }
          if (out.length < cap) {
            commit([[x1 - dE, wy0], [x1, wy0], [x1, wy1], [x1 - dE, wy1]], kind, Math.PI * 0.5, sideTier);
          }
          continue;
        }
      }

      // North main hall (full width along north side)
      const nPoly: Vec2[] = [[x0, y0], [x1, y0], [x1, y0 + dN], [x0, y0 + dN]];
      commit(nPoly, kind, 0, mainTier);
      // South gatehouse wing (full width along south side)
      if (out.length < cap) {
        const sPoly: Vec2[] = [[x0, y1 - dS], [x1, y1 - dS], [x1, y1], [x0, y1]];
        commit(sPoly, kind, 0, southTier);
      }
      // West & East side wings (sandwiched tightly between N and S with tiny 0.16u seam)
      if (wy1 - wy0 >= 2.2) {
        if (out.length < cap) {
          commit([[x0, wy0], [x0 + dW, wy0], [x0 + dW, wy1], [x0, wy1]], kind, Math.PI * 0.5, sideTier);
        }
        if (out.length < cap) {
          commit([[x1 - dE, wy0], [x1, wy0], [x1, wy1], [x1 - dE, wy1]], kind, Math.PI * 0.5, sideTier);
        }
      }
    }
  }
  return out;
}

/**
 * Packs street-fronting abutting rowhouse chains with sharp radial density gradient:
 *  - Core & inner (`dn < 0.40`): tight abutting rows (`0.08–0.32u` seam), deep back-to-back footprints,
 *    corner-wrapped L-shaped compounds, rear-wall setback stagger, taller height tiers (2/3).
 *  - Middle (`0.40–0.72`): semi-abutting rows (`0.18–0.52u`), shallower depth, private green rear yards.
 *  - Outer (`0.72–1.0`): looser abutting pairs + detached houses (`0.45–1.15u`), generous gardens.
 *  - Suburbs: sparse cottages transitioning into farmland.
 *  - `imperial_grid`: true enclosed 4-sided siheyuan courtyard compounds!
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
  if (open.length < 3 || Math.abs(signedArea(open)) < 20) return [];
  const isMega = mpu >= 4.5;
  const dn = isSuburb ? 1.0 : clamp(densityNorm, 0, 1);
  const inset = isSuburb ? 2.4 : isMega ? 0.35 : 0.55;
  const F = insetPolygonByHalfPlanes(open, inset);
  if (F.length < 3) return [];
  const Fhull = insetPolygonByHalfPlanes(open, Math.max(0.05, inset - 0.08));
  const Fc = buildPolyCache(Fhull.length >= 3 ? Fhull : F);
  const court = blk.courtyard && blk.courtyard.length >= 3 ? stripClosingDuplicate(blk.courtyard) : null;
  const toU = (m: number): number => m / mpu;
  const houseSpec = isMega ? MEGA_HOUSE_SPEC : HOUSE_SPEC;
  const palette = ROOF_PALETTES_BY_RING[role];
  const placed: Array<{ poly: Vec2[]; bb: BBox4 }> = [];
  const out: StreetBuildingFootprint[] = [];

  // Tight abutting seam in core/inner (0.08–0.32u), relaxing smoothly in mid/outer & suburbs
  const isCoreInner = !isSuburb && (dn < 0.40 || role === 'palace' || role === 'inner' || blk.kind === 'core');
  const isMid = !isSuburb && !isCoreInner && dn < 0.72;
  const MIN_GAP = isSuburb ? 2.2 : isCoreInner ? 0.08 : isMid ? 0.16 : 0.35;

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
    if (bboxGap4(blkBox, r.box) < r.half + 0.6) localRoads.push(r);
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

  // True enclosed 4-sided siheyuan courtyard compounds for imperial_grid!
  if (isImperial && !isSuburb && blk.kind !== 'dock') {
    const siheyuan = packSiheyuanBlock(blk, role, dn, mpu, rng, ctx, clearScope, Fc, F, cap, idPrefix);
    if (siheyuan.length > 0) return siheyuan;
  }

  const orient = signedArea(F) >= 0 ? 1 : -1;
  const edges: Array<{ a: Vec2; b: Vec2; len: number; tx: number; ty: number; nx: number; ny: number }> = [];
  let perim = 0;
  for (let i = 0; i < F.length; i += 1) {
    const a = F[i];
    const b = F[(i + 1) % F.length];
    const len = dist(a, b);
    if (len < 1e-6) continue;
    const tx = (b[0] - a[0]) / len;
    const ty = (b[1] - a[1]) / len;
    edges.push({ a, b, len, tx, ty, nx: -ty * orient, ny: tx * orient });
    perim += len;
  }
  if (edges.length < 3) return [];

  // Tight abutting rowhouse seam in core/inner (0.08–0.32u), progressively looser toward outer & suburb
  const gapLo = isSuburb ? 2.4 : isCoreInner ? 0.08 : isMid ? 0.16 : 0.35;
  const gapHi = isSuburb ? 5.6 : isCoreInner ? 0.34 : isMid ? 0.54 : 0.92;
  // Depth scale makes core/inner houses deep & substantial, outer houses shallower & airier
  const depthScale = isSuburb ? 0.84 : isCoreInner ? 1.18 : isMid ? 1.02 : 0.90;

  const commit = (poly: Vec2[], kind: StreetBlockKind, ridge: number): boolean => {
    if (!isSimplePoly(poly)) return false;
    // Reject ultra-thin matchstick/sliver rectangles (AR > 3.8 or tiny < 1.8u edge) on non-imperial blocks!
    if (poly.length === 4) {
      const ew = dist(poly[0], poly[1]);
      const eh = dist(poly[1], poly[2]);
      const minE = Math.min(ew, eh);
      const maxE = Math.max(ew, eh);
      if (minE < Math.max(1.5, Math.min(3.0, toU(8.5))) || maxE / Math.max(1e-4, minE) > 3.8) return false;
    }
    for (const p of poly) if (!pointInPolyCache(p[0], p[1], Fc)) return false;
    if (court) {
      for (const p of poly) if (pointInOpenPolyXY(p[0], p[1], court)) return false;
      const c = polygonCentroid(poly);
      if (pointInOpenPolyXY(c[0], c[1], court)) return false;
    }
    const bb = bboxOfPts(poly);
    for (const q of placed) {
      if (bboxGap4(bb, q.bb) >= MIN_GAP) continue;
      if (polyPolyDistance(poly, q.poly) < MIN_GAP) return false;
    }
    if (!buildingIsClear(poly, ctx, clearScope)) return false;
    placed.push({ poly, bb });
    const heightTier: 1 | 2 | 3 = isCoreInner
      ? kind === 'core' || rng.chance(0.32) ? 3 : rng.chance(0.76) ? 2 : 1
      : isMid
        ? kind === 'core' ? 2 : rng.chance(0.38) ? 2 : 1
        : kind === 'core' && rng.chance(0.3) ? 2 : 1;
    out.push({
      id: `${idPrefix}-${blk.id}-${out.length}`,
      polygon: closeRing(poly.map(roundPt)),
      kind,
      roofColor: palette[rng.nextInt(0, palette.length - 1)],
      heightTier,
      ringRole: role,
      ridgeAngle: r2(normalizeAngle(ridge)),
    });
    return true;
  };

  const order = edges.slice().sort((x, y) => y.len - x.len);

  // Corner-wrapped L-shaped merchant / manor compounds interlocking street corners!
  const wantsL =
    !isSuburb &&
    cap >= 4 &&
    rng.chance(isCoreInner ? 0.85 : isMid ? 0.50 : 0.22);
  if (wantsL) {
    const cornerTrials = isCoreInner && order.length >= 3 ? [0, 1] : [0];
    for (const ci of cornerTrials) {
      if (out.length >= cap) break;
      const e1 = order[ci];
      const idx1 = edges.indexOf(e1);
      const e2 = edges[(idx1 + 1) % edges.length];
      const dot = e1.tx * e2.tx + e1.ty * e2.ty;
      if (Math.abs(dot) >= 0.42) continue;
      const C = e1.b;
      const L1 = Math.min(toU(rng.range(isMega ? 38 : 26, isMega ? 58 : 40)), e1.len * 0.58);
      const L2 = Math.min(toU(rng.range(isMega ? 34 : 24, isMega ? 52 : 36)), e2.len * 0.58);
      const d = toU(clamp(rng.range(14, 21) * depthScale, 11, 22));
      if (L1 <= d + 1.2 || L2 <= d + 1.2) continue;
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
        // Guard inner corner Q strictly inside both arm lengths so L-compound never twists into a bowtie
        const qAlong1 = (C[0] - Q[0]) * e1.tx + (C[1] - Q[1]) * e1.ty;
        const qAlong2 = (Q[0] - C[0]) * e2.tx + (Q[1] - C[1]) * e2.ty;
        if (qAlong1 <= 0.4 || qAlong1 >= L1 - 0.6 || qAlong2 <= 0.4 || qAlong2 >= L2 - 0.6) continue;
        commit([P0, C, P2, P3, Q, P5], blk.kind === 'core' ? 'core' : 'commercial', Math.atan2(e1.ty, e1.tx));
      }
    }
  }

  // Street-fronting abutting rowhouse chains with varied frontage (12–28m), depth (11–22m), and rear setback stagger!
  for (const e of order) {
    if (out.length >= cap) break;
    let s = rng.range(0.06, isSuburb ? 1.8 : 0.45);
    let guard = 0;
    while (s < e.len - 0.8 && out.length < cap && guard < 90) {
      guard += 1;
      let spec = isSuburb ? COTTAGE_SPEC : pickBuildingSpec(blk.kind, isMega, rng);
      const remain = e.len - s;
      if (remain < toU(spec.wMin)) {
        if (!isSuburb && spec !== houseSpec && remain >= toU(houseSpec.wMin)) spec = houseSpec;
        else break;
      }
      const w = Math.min(toU(rng.range(spec.wMin, spec.wMax)), remain);
      // Slight street-edge alignment + organic rear-wall setback stagger (kills waffle uniformity!)
      const frontOff = isCoreInner ? rng.range(0, 0.25) : isMid ? rng.range(0.08, 0.55) : rng.range(0.2, 0.9);
      const maxD = spec.kind === 'residential' || !isMega ? 22 : spec.dMax;
      const rawD = clamp(rng.range(spec.dMin, spec.dMax) * depthScale + rng.range(-1.4, 1.4), Math.min(11, spec.dMin), maxD);
      const dFull = toU(rawD);
      const ang = Math.atan2(e.ty, e.tx);
      let ok = false;
      for (const dd of [dFull, (dFull + toU(Math.min(11, spec.dMin))) * 0.5, toU(Math.min(11, spec.dMin))]) {
        const p0: Vec2 = [e.a[0] + e.tx * s + e.nx * frontOff, e.a[1] + e.ty * s + e.ny * frontOff];
        const p1: Vec2 = [p0[0] + e.tx * w, p0[1] + e.ty * w];
        const p2: Vec2 = [p1[0] + e.nx * dd, p1[1] + e.ny * dd];
        const p3: Vec2 = [p0[0] + e.nx * dd, p0[1] + e.ny * dd];
        if (commit([p0, p1, p2, p3], spec.kind, w >= dd * 0.92 ? ang : ang + Math.PI * 0.5)) {
          ok = true;
          break;
        }
      }
      // In middle/outer rings, occasionally insert a narrow side alley gap for semi-detached rhythm
      const extraBreak = isSuburb ? 0 : isMid && rng.chance(0.18) ? toU(rng.range(4, 9)) : isCoreInner ? 0 : rng.chance(0.28) ? toU(rng.range(5, 10)) : 0;
      s += ok ? w + rng.range(gapLo, gapHi) + extraBreak : 0.9;
    }
  }

  // Dense back-to-back interior rowhouses in core/inner & lighter infill in middle/outer when no courtyard garden is reserved
  if (!court && !isSuburb && out.length < cap) {
    const innerInset = toU(isCoreInner ? 13 : isMid ? 16 : 17) + 0.35;
    const inner = insetPolygonByHalfPlanes(F, innerInset);
    if (inner.length >= 3) {
      const ang = longestEdgeAngle(F);
      const cs = Math.cos(ang);
      const sn = Math.sin(ang);
      let uMin = Infinity;
      let uMax = -Infinity;
      let vMin = Infinity;
      let vMax = -Infinity;
      for (const p of inner) {
        const u = p[0] * cs + p[1] * sn;
        const v = -p[0] * sn + p[1] * cs;
        if (u < uMin) uMin = u;
        if (u > uMax) uMax = u;
        if (v < vMin) vMin = v;
        if (v > vMax) vMax = v;
      }
      const rowStep = toU(isCoreInner ? 17 : isMid ? 22 : 26) + (isCoreInner ? 0.38 : 0.9);
      const colStep = toU(isCoreInner ? 21 : isMid ? 27 : 31) + (isCoreInner ? 0.22 : 0.8);
      const nRows = Math.max(1, Math.min(5, Math.floor((vMax - vMin) / rowStep) + 1));
      const nCols = Math.max(1, Math.min(5, Math.floor((uMax - uMin) / colStep) + 1));
      for (let ri = 0; ri < nRows && out.length < cap; ri += 1) {
        const v = vMin + ((ri + 0.5) / nRows) * (vMax - vMin);
        for (let ci = 0; ci < nCols && out.length < cap; ci += 1) {
          if (!isCoreInner && isMid && rng.chance(0.32)) continue;
          if (!isCoreInner && !isMid && rng.chance(0.55)) continue;
          const u = uMin + ((ci + 0.5) / nCols) * (uMax - uMin);
          const cx = u * cs - v * sn;
          const cy = u * sn + v * cs;
          if (!pointInOpenPolyXY(cx, cy, inner)) continue;
          const spec = pickBuildingSpec(blk.kind, isMega, rng);
          for (const sc of [0.85, 0.55, 0.25, 0]) {
            const w = toU(spec.wMin + (spec.wMax - spec.wMin) * sc);
            const dCap = spec.kind === 'residential' || !isMega ? 22 : spec.dMax;
            const d = toU(clamp((spec.dMin + (spec.dMax - spec.dMin) * sc) * depthScale, Math.min(11, spec.dMin), dCap));
            if (commit(makeRectPoly(cx, cy, w * 0.5, d * 0.5, ang), spec.kind, ang)) break;
          }
        }
      }
    }
  }

  // Never leave an ordinary parcel hollow: one centred house in the largest free orientation
  if (out.length === 0 && !isSuburb) {
    const cx = Fc.cx;
    const cy = Fc.cy;
    outer: for (const e of order) {
      const ang = Math.atan2(e.ty, e.tx);
      for (const sc of [0.6, 0.35, 0.12, 0]) {
        const w = toU(houseSpec.wMin + (houseSpec.wMax - houseSpec.wMin) * sc);
        const d = toU(houseSpec.dMin + (houseSpec.dMax - houseSpec.dMin) * sc);
        if (commit(makeRectPoly(cx, cy, w * 0.5, d * 0.5, ang), 'residential', ang)) break outer;
      }
    }
  }
  void perim;
  return out;
}

function isFillableKind(kind: StreetBlockKind): boolean {
  return kind === 'core' || kind === 'commercial' || kind === 'residential' || kind === 'workshop' || kind === 'dock';
}

/** Area- & ring-density-proportional per-block caps (2–20) driving sharp core→outer density gradient. */
function computeBlockCaps(
  blocks: readonly StreetBlockZone[],
  mpu: number,
  budget: number,
  coreCenter: Vec2,
  maxRadius: number,
): Map<string, number> {
  const isMega = mpu >= 4.5;
  const effA = (isMega ? 24 * 17 : 20 * 14) / (mpu * mpu);
  const kindF: Record<string, number> = { core: 1.25, commercial: 1.15, residential: 1.0, workshop: 0.92, dock: 0.85 };
  let sum = 0;
  const raws: Array<[StreetBlockZone, number, number]> = [];
  for (const b of blocks) {
    if (!isFillableKind(b.kind)) continue;
    const open = stripClosingDuplicate(b.polygon);
    const c = polygonCentroid(open);
    const dn = clamp(dist(c, coreCenter) / Math.max(1, maxRadius), 0, 1);
      const densityMult = dn < 0.40 ? 1.55 : dn < 0.72 ? 1.05 : 0.78;
    const raw = (Math.abs(signedArea(open)) / effA) * 0.56 * densityMult * (kindF[b.kind] ?? 1);
    sum += raw;
    raws.push([b, raw, dn]);
  }
  const scale = sum > 0 ? Math.min(1.25, budget / sum) : 1;
  const caps = new Map<string, number>();
  for (const [b, raw, dn] of raws) {
    const hi = dn < 0.40 ? 26 : dn < 0.72 ? 16 : 12;
    caps.set(b.id, clamp(Math.round(raw * scale), 2, hi));
  }
  return caps;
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
): StreetTreeDot[] {
  const trees: StreetTreeDot[] = [];
  const boundaryCache = buildPolyCache(boundaryRing);
  const MAX_TREES = 1500;

  // 1. Hedgerow tree lines along the shared edges of the connected watercolor farmland patchwork
  for (const sub of [...blocks, ...suburbZones]) {
    if (sub.kind !== 'farm' || trees.length > MAX_TREES) continue;
    const open = stripClosingDuplicate(sub.polygon);
    if (open.length < 3) continue;
    if (rng.chance(0.62)) {
      const k = rng.nextInt(0, open.length - 1);
      const a = open[k];
      const b = open[(k + 1) % open.length];
      const steps = rng.nextInt(3, 6);
      for (let s = 0; s <= steps; s += 1) {
        const t = s / Math.max(1, steps);
        const px = a[0] + (b[0] - a[0]) * t + rng.range(-1.5, 1.5);
        const py = a[1] + (b[1] - a[1]) * t + rng.range(-1.5, 1.5);
        if (pointInAnyWater(px, py, waterCaches, 5)) continue;
        if (pointNearWallBuffer(px, py, wallSegCaches, 4)) continue;
        trees.push({
          position: roundPt([clamp(px, 4, width - 4), clamp(py, 4, height - 4)]),
          radius: r2(rng.range(3.0, 5.0)),
          kind: 'grove',
        });
      }
    }
    // Orchard rows inside a minority of fields
    if (rng.chance(0.14)) {
      const inner = insetPolygonByHalfPlanes(open, 5);
      if (inner.length >= 3) {
        const ic = buildPolyCache(inner);
        let n = 0;
        for (let y = ic.minY + 4; y < ic.maxY && n < 22; y += 11) {
          for (let x = ic.minX + 4; x < ic.maxX && n < 22; x += 11) {
            if (!pointInPolyCache(x, y, ic)) continue;
            trees.push({ position: roundPt([x, y]), radius: r2(rng.range(2.6, 3.6)), kind: 'grove' });
            n += 1;
          }
        }
      }
    }
  }

  // 2. Woodland groves outside the outer wall ring
  const groveCenters = 10;
  for (let g = 0; g < groveCenters; g += 1) {
    const ang = (g / groveCenters) * Math.PI * 2 + rng.range(-0.22, 0.22);
    const gx = boundaryCache.cx + Math.cos(ang) * ((boundaryCache.maxX - boundaryCache.minX) * 0.56 + rng.range(24, 72));
    const gy = boundaryCache.cy + Math.sin(ang) * ((boundaryCache.maxY - boundaryCache.minY) * 0.56 + rng.range(24, 72));
    if (gx < 24 || gx > width - 24 || gy < 24 || gy > height - 24) continue;
    if (pointInPolyCache(gx, gy, boundaryCache)) continue;
    if (pointInAnyWater(gx, gy, waterCaches, 14)) continue;
    const count = rng.nextInt(6, 10);
    for (let k = 0; k < count; k += 1) {
      const px = gx + rng.range(-18, 18);
      const py = gy + rng.range(-16, 16);
      if (pointInAnyWater(px, py, waterCaches, 6)) continue;
      if (pointNearWallBuffer(px, py, wallSegCaches, 4)) continue;
      trees.push({
        position: roundPt([clamp(px, 4, width - 4), clamp(py, 4, height - 4)]),
        radius: r2(rng.range(3.6, 6.2)),
        kind: 'grove',
      });
    }
  }

  // 3. Courtyard gardens & intramural garden parks
  for (const blk of blocks) {
    if (trees.length > MAX_TREES) break;
    if (blk.courtyard && blk.hasCourtyardGarden) {
      const cc = buildPolyCache(blk.courtyard);
      const count = rng.nextInt(2, 4);
      for (let k = 0; k < count; k += 1) {
        const px = cc.cx + rng.range(-8, 8);
        const py = cc.cy + rng.range(-8, 8);
        if (pointInPolyCache(px, py, cc)) {
          trees.push({ position: roundPt([px, py]), radius: r2(rng.range(2.6, 4.2)), kind: 'park' });
        }
      }
    }
    if (blk.kind === 'park') {
      const inner = insetPolygonByHalfPlanes(stripClosingDuplicate(blk.polygon), 2.5);
      if (inner.length < 3) continue;
      const ic = buildPolyCache(inner);
      let n = 0;
      for (let y = ic.minY + 3; y < ic.maxY && n < 12; y += 9) {
        for (let x = ic.minX + 3; x < ic.maxX && n < 12; x += 9) {
          const px = x + rng.range(-2.5, 2.5);
          const py = y + rng.range(-2.5, 2.5);
          if (!pointInPolyCache(px, py, ic) || !rng.chance(0.7)) continue;
          trees.push({ position: roundPt([px, py]), radius: r2(rng.range(2.4, 4.0)), kind: 'park' });
          n += 1;
        }
      }
    }
  }

  return trees;
}

function buildMarketStalls(
  blocks: readonly StreetBlockZone[],
  mpu: number,
  rng: Prng,
): StreetMarketStall[] {
  const stalls: StreetMarketStall[] = [];
  let count = 0;
  // True-scale market stalls: 4m–6.8m wide x 2.8m–4.5m deep across all city scales!
  const stallWMin = mToUClamped(4.2, mpu, 0.75, 2.8);
  const stallWMax = mToUClamped(6.6, mpu, 1.15, 3.8);
  const stallHMin = mToUClamped(2.8, mpu, 0.55, 1.9);
  const stallHMax = mToUClamped(4.2, mpu, 0.85, 2.6);
  const candidates = [
    ...blocks.filter((b) => (b.kind === 'commercial' || b.kind === 'plaza') && b.courtyard),
    ...blocks.filter((b) => b.kind === 'commercial' || b.kind === 'plaza'),
  ];
  for (const blk of candidates) {
    if (count >= 24) break;
    const cc = buildPolyCache(blk.courtyard ?? blk.polygon);
    for (let k = 0; k < 4 && count < 24; k += 1) {
      stalls.push({
        center: roundPt([cc.cx + rng.range(-10, 10), cc.cy + rng.range(-8, 8)]),
        angle: r2(rng.range(-0.3, 0.3)),
        width: r2(rng.range(stallWMin, stallWMax)),
        height: r2(rng.range(stallHMin, stallHMax)),
        awningColor: MARKET_AWNING_COLORS[count % MARKET_AWNING_COLORS.length],
      });
      count += 1;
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

function buildDistrictLabels(
  config: ResolvedCityConfig,
  coreCenter: Vec2,
  boundaryRing: readonly Vec2[],
  waterCaches: readonly PolyCache[],
  wallSegCaches: readonly WallSegCache[] = [],
): StreetDistrictLabel[] {
  const names =
    config.districts.length >= 4
      ? config.districts
      : DEFAULT_DISTRICTS_BY_MORPH[config.morphology];
  const bc = buildPolyCache(boundaryRing);
  const cx0 = coreCenter[0];
  const cy0 = coreCenter[1];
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
    if (dir.north && y >= cy0 - 12) return false;
    if (dir.south && y <= cy0 + 12) return false;
    if (dir.east && x <= cx0 + 12) return false;
    if (dir.west && x >= cx0 - 12) return false;
    return true;
  };
  const targetForDir = (dir: DirRule, idx: number, total: number): Vec2 => {
    if (dir.center) return [cx0, cy0];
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

  const findDryLand = (startX: number, startY: number, dir: DirRule): Vec2 => {
    const hasDir = Boolean(dir.north || dir.south || dir.east || dir.west);
    const isClean = (x: number, y: number, wMargin: number, wallMargin: number, minPeer: number, enforceDir: boolean): boolean => {
      if (!pointInPolyCache(x, y, bc)) return false;
      if (enforceDir && !matchesDir(x, y, dir)) return false;
      if (pointInAnyWater(x, y, waterCaches, wMargin)) return false;
      if (wallMargin > 0 && pointNearWallBuffer(x, y, wallSegCaches, wallMargin)) return false;
      if (minPeer > 0 && placed.some((p) => Math.hypot(p[0] - x, p[1] - y) < minPeer)) return false;
      return true;
    };
    if (isClean(startX, startY, 22, 6, 56, hasDir)) return [startX, startY];
    // Search strictly honoring directional half first, only relaxing non-dir constraints if tight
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
    const dir = parseDir(names[i], i);
    const [px, py] = targetForDir(dir, i, count);
    const dryPt = findDryLand(px, py, dir);
    placed.push(dryPt);
    labels.push({
      name: names[i],
      position: roundPt(dryPt),
      kind: i === 0 ? 'core' : i % 3 === 1 ? 'commercial' : i % 3 === 2 ? 'workshop' : 'residential',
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
      polygon: poly,
      buildings: [
        {
          id: `v-b-${i}`,
          polygon: cottage,
          kind: 'residential',
          roofColor: '#9e6b4d',
          heightTier: 1,
          ridgeAngle: r2(rng.range(-0.3, 0.3)),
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
  for (let t = 0; t < 48; t += 1) {
    const a = rng.range(0, Math.PI * 2);
    const r = rng.range(60, 360);
    trees.push({
      position: roundPt([clamp(cx + Math.cos(a) * r, 8, width - 8), clamp(cy + Math.sin(a) * r * 0.72, 8, height - 8)]),
      radius: r2(rng.range(3.5, 6.2)),
      kind: 'grove',
    });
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
  const coreCenter: Vec2 = [
    width * 0.5 + rng.range(-width * 0.055, width * 0.055),
    (isHarbor ? height * 0.42 : height * 0.48) + rng.range(-height * 0.04, height * 0.04),
  ];

  // STEP 1 — Water, Islands & Continuous Stone Quay
  const water = buildWaterStep(width, height, coreCenter, config, anchors, rng);

  // STEP 2 — Organic Curved Walls (opened around quays / bridges) + Patrol Buffer
  const wallRes = buildWallsStep(width, height, coreCenter, config, water, anchors, rng);

  // STEP 3 — Gate-to-Core Curved L1 Arterials + Perpendicular Bridges + External Gate Roads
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

  // STEP 4 — Dry-ground ward cuts + recursive half-plane BSP blocks + connected farmland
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
    { farmland: true },
  );

  const trees = buildClusteredTrees(
    width,
    height,
    wallRes.urbanBoundaryRing,
    water.waterCaches,
    wallRes.wallSegCaches,
    sub.suburbZones,
    sub.blocks,
    rng,
  );
  const marketStalls = buildMarketStalls(sub.blocks, config.metersPerUnit, rng);
  const districtLabels = buildDistrictLabels(
    config,
    coreCenter,
    wallRes.urbanBoundaryRing,
    water.waterCaches,
    wallRes.wallSegCaches,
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
    marketStalls,
    trees,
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
        population: config.cityScale === 'megacity' ? 280000 : 85000,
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
  const sub = buildBlocksAndAlleys(
    width,
    height,
    [prevCache.cx, prevCache.cy],
    { ...config, waterFeatureMode: 'none' },
    { waterFeatures: [], waterCaches: [], quayStreets: [], riverCenterlines: [], islandPolys: [], bridgeSpecs: [] },
    [wall],
    terraceRing,
    [tierSpine],
    rng,
    { farmland: false },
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
    microContours: buildMicroContours(width, height, `${seed}:${tier.id}`),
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
    blocks.push({ id: `uw-${i}`, kind: i % 3 === 0 ? 'commercial' : 'residential', polygon: poly, buildings: [] });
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
      );
      bindNamedStreets(normalizedBlueprint.namedStreets, built.streetLayout, lmRng);
      buildCoreRingPlazaAndBridgeheads(built.streetLayout);

      doc.extensions[CITY_BLUEPRINT_EXTENSION_KEY] =
        deepClone(normalizedBlueprint) as unknown as Record<string, unknown>;
      extUsed.add(CITY_BLUEPRINT_EXTENSION_KEY);
    } else {
      buildCoreRingPlazaAndBridgeheads(built.streetLayout);
    }
    enforceWallRoadContract(built.streetLayout);
    finalizeStreetLayoutBuildings(built.streetLayout);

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
      );
      bindNamedStreets(
        blueprint.namedStreets.filter((ns) => ns.tierId === b.tier.id),
        b.streetLayout,
        lmRng,
      );
      buildCoreRingPlazaAndBridgeheads(b.streetLayout);
      enforceWallRoadContract(b.streetLayout);
      finalizeStreetLayoutBuildings(b.streetLayout);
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
/* 13. WeakMap-Cached Crisp Readable Building Synthesizer (1,400–3,800 roofs) */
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
  const rawCapBudget = isRuralOrUnderworld
    ? 360
    : layout.cityScale === 'megacity' || layout.prosperity === 'metropolis'
      ? 4050
      : layout.cityScale === 'grand_city' || layout.prosperity === 'bustling'
        ? 3400
        : 2600;
  const budget = rawCapBudget;
  const HARD_MAX = 4150;

  const isImperial = layout.morphology === 'imperial_grid';
  const wallsList = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  const outerWall = wallsList[0];
  const outerPts = outerWall ? stripClosingDuplicate(outerWall.outerRing) : [];
  const coreCenter: Vec2 = layout.coreCenter ?? (outerPts.length >= 3 ? polygonCentroid(outerPts) : [800, 500]);
  const maxRadius = outerPts.length >= 3
    ? Math.max(180, ...outerPts.map((p) => dist(p, coreCenter)))
    : 480;

  const ctx = buildBuildingCtx(layout, mpu);
  const caps = computeBlockCaps(blocks, mpu, budget, coreCenter, maxRadius);
  const seedStr = seed ?? layout.fineBuildingSeed ?? `${layout.settlementKind}:${blocks.length}`;
  const buildings: StreetBuildingFootprint[] = [];
  const byBlock = new Map<string, StreetBuildingFootprint[]>();

  // Process core/inner blocks first so density gradient never starves against HARD_MAX!
  const fillableBlocks = blocks
    .filter((b) => isFillableKind(b.kind))
    .map((b) => {
      const c = polygonCentroid(stripClosingDuplicate(b.polygon));
      const dn = clamp(dist(c, coreCenter) / Math.max(1, maxRadius), 0, 1);
      return { blk: b, dn };
    })
    .sort((a, b) => a.dn - b.dn);

  let urbanCount = 0;
  for (const { blk, dn } of fillableBlocks) {
    if (buildings.length >= HARD_MAX) continue;
    const role: CityLandmarkRingHint = dn < 0.30 || blk.kind === 'core' ? 'inner' : dn < 0.65 || blk.kind === 'commercial' ? 'middle' : 'outer';
    const rng = createPrng(`${seedStr}|${blk.id}`).fork('fine-urban-buildings-v14');
    let list = packBlockBuildings(blk, role, false, mpu, rng, ctx, caps.get(blk.id) ?? 4, 'fb', dn, isImperial);
    if (buildings.length + list.length > HARD_MAX) list = list.slice(0, HARD_MAX - buildings.length);
    for (const b of list) buildings.push(b);
    byBlock.set(blk.id, list);
    urbanCount += list.length;
  }

  let suburbCount = 0;
  for (const sz of suburbZones) {
    if (sz.kind !== 'residential' || buildings.length >= HARD_MAX) continue;
    const rng = createPrng(`${seedStr}|${sz.id}`).fork('fine-suburb-buildings-v14');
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
 * Converts any ordinary parcel left hollow into a garden park, then stores a compact
 * representative subset of the deterministic synthesized buildings (identical ids & polygons,
 * so stored + synthesized sets never double-count or overlap).
 */
function finalizeStreetLayoutBuildings(layout: StreetLayoutScene): void {
  if (layout.style === 'rural_village') return;
  const seed = layout.fineBuildingSeed;
  fineUrbanBuildingCache.delete(layout);
  const synth = synthesizeFineUrbanBuildings(layout, seed);
  const byBlock = fineBuildingsByBlock.get(synth) ?? new Map<string, StreetBuildingFootprint[]>();
  for (const blk of layout.blocks) {
    if (!isFillableKind(blk.kind)) continue;
    if ((byBlock.get(blk.id)?.length ?? 0) === 0) {
      blk.kind = 'park';
      blk.courtyard = undefined;
      blk.hasCourtyardGarden = false;
    }
  }
  const sampleCap = layout.tierMeta && layout.tierMeta.stackMode !== 'single' ? 1 : 4;
  const sample = (id: string): StreetBuildingFootprint[] =>
    (byBlock.get(id) ?? []).slice(0, sampleCap).map((b) => ({ ...b, polygon: b.polygon.map((p) => [p[0], p[1]] as Vec2) }));
  for (const blk of layout.blocks) blk.buildings = isFillableKind(blk.kind) ? sample(blk.id) : [];
  for (const sz of layout.suburbZones ?? []) sz.buildings = sample(sz.id);
}
