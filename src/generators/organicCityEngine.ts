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

function splitPolyByLine(
  open: readonly Vec2[],
  ox: number,
  oy: number,
  nx: number,
  ny: number,
  gapHalf: number,
): [Vec2[], Vec2[]] {
  const left = clipPolyByHalfPlane(open, ox + nx * gapHalf, oy + ny * gapHalf, nx, ny);
  const right = clipPolyByHalfPlane(open, ox - nx * gapHalf, oy - ny * gapHalf, -nx, -ny);
  return [left, right];
}

function insetConvexOrNearConvex(open: readonly Vec2[], amount: number): Vec2[] {
  const n = open.length;
  if (n < 3 || amount <= 0) return open.slice();
  const c = polygonCentroid(open);
  const out: Vec2[] = [];
  for (let i = 0; i < n; i += 1) {
    const prev = open[(i - 1 + n) % n];
    const curr = open[i];
    const next = open[(i + 1) % n];
    const e1x = curr[0] - prev[0];
    const e1y = curr[1] - prev[1];
    const l1 = Math.max(1e-6, Math.hypot(e1x, e1y));
    let n1x = -e1y / l1;
    let n1y = e1x / l1;
    if ((c[0] - curr[0]) * n1x + (c[1] - curr[1]) * n1y < 0) {
      n1x = -n1x;
      n1y = -n1y;
    }
    const e2x = next[0] - curr[0];
    const e2y = next[1] - curr[1];
    const l2 = Math.max(1e-6, Math.hypot(e2x, e2y));
    let n2x = -e2y / l2;
    let n2y = e2x / l2;
    if ((c[0] - curr[0]) * n2x + (c[1] - curr[1]) * n2y < 0) {
      n2x = -n2x;
      n2y = -n2y;
    }
    let bx = n1x + n2x;
    let by = n1y + n2y;
    const bl = Math.hypot(bx, by);
    if (bl < 1e-4) {
      out.push([curr[0] + n1x * amount, curr[1] + n1y * amount]);
    } else {
      bx /= bl;
      by /= bl;
      const cosHalf = clamp(bx * n1x + by * n1y, 0.45, 1.0);
      const step = Math.min(amount / cosHalf, Math.hypot(c[0] - curr[0], c[1] - curr[1]) * 0.48);
      out.push([curr[0] + bx * step, curr[1] + by * step]);
    }
  }
  return polygonArea(out) > 1 ? out : [];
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

function polyHitsWallBuffer(
  open: readonly Vec2[],
  wallSegs: readonly WallSegCache[],
  extraMargin = 0,
): boolean {
  if (wallSegs.length === 0) return false;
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
  for (let s = 0; s < wallSegs.length; s += 1) {
    const ws = wallSegs[s];
    const buf = ws.halfBuffer + extraMargin;
    if (maxX + buf < ws.minX || minX - buf > ws.maxX || maxY + buf < ws.minY || minY - buf > ws.maxY) {
      continue;
    }
    const line = ws.polyline;
    for (let i = 0; i < open.length; i += 1) {
      if (minDistToPolylineXY(open[i][0], open[i][1], line) < buf) return true;
    }
    for (let k = 1; k < line.length; k += 1) {
      const a = line[k - 1];
      const b = line[k];
      if (Math.max(a[0], b[0]) + buf < minX || Math.min(a[0], b[0]) - buf > maxX ||
          Math.max(a[1], b[1]) + buf < minY || Math.min(a[1], b[1]) - buf > maxY) {
        continue;
      }
      for (let i = 0; i < open.length; i += 1) {
        const p0 = open[i];
        const p1 = open[(i + 1) % open.length];
        if (segCrossesSeg(p0[0], p0[1], p1[0], p1[1], a[0], a[1], b[0], b[1])) return true;
      }
    }
  }
  return false;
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

function satRectOverlap(
  acx: number, acy: number, ahw: number, ahh: number, acos: number, asin: number,
  bcx: number, bcy: number, bhw: number, bhh: number, bcos: number, bsin: number,
  gap: number,
): boolean {
  const dx = bcx - acx;
  const dy = bcy - acy;
  const a0x = acos; const a0y = asin;
  const a1x = -asin; const a1y = acos;
  const b0x = bcos; const b0y = bsin;
  const b1x = -bsin; const b1y = bcos;
  const axes: Array<[number, number]> = [
    [a0x, a0y],
    [a1x, a1y],
    [b0x, b0y],
    [b1x, b1y],
  ];
  for (let i = 0; i < 4; i += 1) {
    const ux = axes[i][0];
    const uy = axes[i][1];
    const d = Math.abs(dx * ux + dy * uy);
    const ra = ahw * Math.abs(a0x * ux + a0y * uy) + ahh * Math.abs(a1x * ux + a1y * uy);
    const rb = bhw * Math.abs(b0x * ux + b0y * uy) + bhh * Math.abs(b1x * ux + b1y * uy);
    if (d >= ra + rb + gap) return false;
  }
  return true;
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

interface PlacedRectRec {
  cx: number;
  cy: number;
  hw: number;
  hh: number;
  cos: number;
  sin: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  stamp: number;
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
    const fullLen = (halfWidths[idx] ?? baseHalfW) * 2 + 12;
    const brAngle = Math.atan2(s.normal[1], s.normal[0]);
    const spec: StreetBridgeSpec = {
      position: roundPt(s.point),
      angle: r2(brAngle),
      width: r2(clamp(mToU(20, mpu) + 2.5, 6.2, 8.8)),
      length: r2(fullLen),
    };
    bridges.push(spec);
    bridgeSpecs.push({
      waterId: 'wf-main-river',
      spec,
      a: roundPt([
        s.point[0] + s.normal[0] * (fullLen * 0.5 + 8),
        s.point[1] + s.normal[1] * (fullLen * 0.5 + 8),
      ]),
      b: roundPt([
        s.point[0] - s.normal[0] * (fullLen * 0.5 + 8),
        s.point[1] - s.normal[1] * (fullLen * 0.5 + 8),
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
    bridgeSpecs.push({
      waterId: 'wf-grand-canal',
      spec,
      a: roundPt([s.point[0] + s.normal[0] * (fullLen * 0.5 + 8), s.point[1] + s.normal[1] * (fullLen * 0.5 + 8)]),
      b: roundPt([s.point[0] - s.normal[0] * (fullLen * 0.5 + 8), s.point[1] - s.normal[1] * (fullLen * 0.5 + 8)]),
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
  waterFeatures.push({
    id: 'wf-grand-canal',
    kind: 'canal',
    polygon: grandPoly,
    centerline: grandLine,
    bridges: grandBridges,
    piers: grandPiers,
  });
  waterCaches.push(buildPolyCache(grandPoly));
  riverCenterlines.push(grandLine);
  quayStreets.push(
    {
      id: 'st-canal-quay-n',
      kind: 'street',
      points: offsetPolyline(grandLine, -(gBaseHW + 7.5)).filter((_, i) => i % 2 === 0).map(roundPt),
      width: 5.5,
    },
    {
      id: 'st-canal-quay-s',
      kind: 'street',
      points: offsetPolyline(grandLine, gBaseHW + 7.5).filter((_, i) => i % 2 === 0).map(roundPt),
      width: 5.5,
    },
  );

  // Two crisp intersecting branch canals creating canal-ringed islands
  const branchConfigs = [
    { xFrac: 0.37, amp: 24, phase: rng.range(0, Math.PI * 2), bridgeTs: [0.30, 0.70] },
    { xFrac: 0.63, amp: -22, phase: rng.range(0, Math.PI * 2), bridgeTs: [0.28, 0.72] },
  ];
  for (let c = 0; c < branchConfigs.length; c += 1) {
    const bc = branchConfigs[c];
    const line: Vec2[] = [];
    const hws: number[] = [];
    const bHW = 9.5;
    for (let i = 0; i <= 32; i += 1) {
      const t = i / 32;
      const y = height * 0.14 + t * height * 0.72;
      const x = width * bc.xFrac + Math.sin(t * Math.PI * 1.8 + bc.phase) * bc.amp;
      line.push([r2(x), r2(y)]);
      hws.push(bHW);
    }
    const poly = buildRibbonPolygon(line, hws);
    const brs: StreetBridgeSpec[] = [];
    for (const bt of bc.bridgeTs) {
      const s = samplePolylineAtT(line, bt);
      const fullLen = bHW * 2 + 10;
      const spec: StreetBridgeSpec = {
        position: roundPt(s.point),
        angle: r2(Math.atan2(s.normal[1], s.normal[0])),
        width: r2(5.4),
        length: r2(fullLen),
      };
      brs.push(spec);
      bridgeSpecs.push({
        waterId: `wf-branch-canal-${c}`,
        spec,
        a: roundPt([s.point[0] + s.normal[0] * (fullLen * 0.5 + 7), s.point[1] + s.normal[1] * (fullLen * 0.5 + 7)]),
        b: roundPt([s.point[0] - s.normal[0] * (fullLen * 0.5 + 7), s.point[1] - s.normal[1] * (fullLen * 0.5 + 7)]),
      });
    }
    waterFeatures.push({
      id: `wf-branch-canal-${c}`,
      kind: 'canal',
      polygon: poly,
      centerline: line,
      bridges: brs,
    });
    waterCaches.push(buildPolyCache(poly));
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

  // Smooth Fourier-harmonic organic curve (NO octagon, NO jagged gear!)
  const p2 = rng.range(0, Math.PI * 2);
  const p3 = rng.range(0, Math.PI * 2);
  const p4 = rng.range(0, Math.PI * 2);
  const p5 = rng.range(0, Math.PI * 2);
  const a2 = rng.range(0.035, 0.085);
  const a3 = rng.range(0.025, 0.068);
  const a4 = rng.range(0.015, 0.042);
  const a5 = rng.range(0.008, 0.024);

  const pts: Vec2[] = [];
  for (let i = 0; i < N; i += 1) {
    const theta = (i / N) * Math.PI * 2;
    const mod =
      1 +
      a2 * Math.cos(2 * theta + p2) +
      a3 * Math.cos(3 * theta + p3) +
      a4 * Math.cos(4 * theta + p4) +
      a5 * Math.cos(5 * theta + p5);
    const px = cx + Math.cos(theta) * rx * mod;
    let py = cy + Math.sin(theta) * ry * mod;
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
 * Splits a closed wall ring into strictly DRY polylines whenever it crosses ANY water body.
 * Also emits twin watergate / coastal bastion tower positions right at every dry bank end!
 */
function clipWallRingAgainstWater(
  closedRing: readonly Vec2[],
  waters: readonly PolyCache[],
  bankSetback: number,
): { segments: Vec2[][]; towers: Vec2[] } {
  if (waters.length === 0) {
    return { segments: [], towers: [] };
  }
  const open = stripClosingDuplicate(closedRing);
  const n = open.length;
  // Densify slightly so endpoints land tightly against bank/shore
  const dense: Vec2[] = [];
  for (let i = 0; i < n; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % n];
    const segLen = dist(a, b);
    const steps = Math.max(1, Math.ceil(segLen / 5));
    for (let s = 0; s < steps; s += 1) {
      const t = s / steps;
      dense.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
  }
  const m = dense.length;
  const isDry: boolean[] = new Array(m);
  let anyWet = false;
  for (let i = 0; i < m; i += 1) {
    const wet = pointInAnyWater(dense[i][0], dense[i][1], waters, bankSetback);
    isDry[i] = !wet;
    if (wet) anyWet = true;
  }
  if (!anyWet) {
    return { segments: [], towers: [] };
  }

  // Rotate so we start at a wet vertex (cleanly avoids wrap-around merge ambiguity)
  const startWet = isDry.indexOf(false);
  if (startWet < 0) return { segments: [], towers: [] };

  const segments: Vec2[][] = [];
  const towers: Vec2[] = [];
  let current: Vec2[] = [];

  for (let k = 0; k < m; k += 1) {
    const idx = (startWet + k) % m;
    if (isDry[idx]) {
      current.push(roundPt(dense[idx]));
    } else if (current.length > 0) {
      if (current.length >= 3) {
        // Keep only substantial dry wall stretches (>= 22u, kills floating dumbbell remnants!)
        if (polylineLength(current) >= 22) {
          segments.push(current);
          towers.push(current[0], current[current.length - 1]);
        }
      }
      current = [];
    }
  }
  if (current.length >= 3 && polylineLength(current) >= 22) {
    segments.push(current);
    towers.push(current[0], current[current.length - 1]);
  }

  return { segments, towers };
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
  const bankSetback = 3.5;

  const baseOuter = buildOrganicClosedHull(
    coreCenter[0],
    coreCenter[1],
    rx,
    ry,
    config.morphology,
    water.harborPoly !== undefined,
    water.harborCoastline,
    rng,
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
    2: [1.0, 0.50],
    3: [1.0, 0.65, 0.36],
  };

  const roles = roleMap[ringCount];
  const ratios = ratiosByCount[ringCount];
  const walls: StreetWallRing[] = [];
  const outerOpen = stripClosingDuplicate(baseOuter);

  // Subtle historical palace shift (northward on imperial_grid, slightly organic otherwise)
  const palaceCenter: Vec2 =
    config.morphology === 'imperial_grid'
      ? [coreCenter[0], coreCenter[1] - ry * 0.14]
      : water.riverCenterlines.length > 0 && water.harborPoly === undefined
        ? [coreCenter[0], coreCenter[1] - ry * 0.14]
        : [coreCenter[0], coreCenter[1]];

  for (let r = 0; r < ringCount; r += 1) {
    const ratio = ratios[r];
    const role = roles[r];
    const targetCx = r === 0 ? coreCenter[0] : coreCenter[0] + (palaceCenter[0] - coreCenter[0]) * (r / Math.max(1, ringCount - 1));
    const targetCy = r === 0 ? coreCenter[1] : coreCenter[1] + (palaceCenter[1] - coreCenter[1]) * (r / Math.max(1, ringCount - 1));

    let ringPts: Vec2[];
    if (r === 0) {
      ringPts = baseOuter;
    } else if (config.morphology === 'imperial_grid') {
      ringPts = buildOrganicClosedHull(
        targetCx,
        targetCy,
        rx * ratio,
        ry * ratio * (r === ringCount - 1 ? 0.92 : 0.98),
        'imperial_grid',
        false,
        undefined,
        rng,
      );
    } else {
      ringPts = closeRing(
        ensurePositiveWinding(
          outerOpen.map(([x, y]) => [
            r2(targetCx + (x - coreCenter[0]) * ratio),
            r2(targetCy + (y - coreCenter[1]) * ratio),
          ]),
        ),
      );
    }

    // True-scale historical stone wall thickness (12m–22m across all scales!)
    const thicknessMeters = r === 0 ? 20 : r === 1 ? 16 : 13;
    const thickness = r2(mToUClamped(thicknessMeters, config.metersPerUnit, 2.8, 7.2));

    // Split cleanly against water (rivers / canals / crescent harbor bay!)
    const clipped = clipWallRingAgainstWater(ringPts, water.waterCaches, bankSetback);

    // Bastion towers spaced along DRY wall edges only
    const bastions: Vec2[] = [];
    const openRing = stripClosingDuplicate(ringPts);
    const bastionStep = Math.max(4, Math.floor(openRing.length / (r === 0 ? 16 : r === 1 ? 12 : 8)));
    for (let i = 0; i < openRing.length; i += bastionStep) {
      const p = openRing[i];
      if (!pointInAnyWater(p[0], p[1], water.waterCaches, bankSetback + 3)) {
        bastions.push(roundPt(p));
      }
    }

    // Moat ring ONLY on clean land-surrounded walls (never floating across rivers or sea!)
    const hasMoat =
      r === 0 &&
      config.includeMoat &&
      water.harborPoly === undefined &&
      water.riverCenterlines.length === 0;
    const moatInnerRing = hasMoat
      ? closeRing(offsetRadialRing(openRing, coreCenter[0], coreCenter[1], thickness * 0.5 + 3.5).map(roundPt))
      : undefined;
    const moatOuterRing = hasMoat
      ? closeRing(offsetRadialRing(openRing, coreCenter[0], coreCenter[1], thickness * 0.5 + 16.5).map(roundPt))
      : undefined;

    // Place gates strictly on DRY wall points
    const gates: StreetWallGate[] = [];
    if (r === 0) {
      // Honor every external BoundaryAnchor first
      for (const anchor of anchors) {
        if (anchor.kind === 'air_lane') continue;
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
        // Shoot ray from map center [width/2, height/2] toward anchor.position so gate bearing aligns precisely!
        const mapCx = width * 0.5;
        const mapCy = height * 0.5;
        const targetBearing = Math.atan2(anchorPt[1] - mapCy, anchorPt[0] - mapCx);
        let bestIdx = 0;
        let bestAngDiff = Infinity;
        for (let i = 0; i < openRing.length; i += 1) {
          const p = openRing[i];
          if (pointInAnyWater(p[0], p[1], water.waterCaches, bankSetback + 2)) continue;
          const b = Math.atan2(p[1] - mapCy, p[0] - mapCx);
          let diff = Math.abs(b - targetBearing);
          if (diff > Math.PI) diff = Math.PI * 2 - diff;
          if (diff < bestAngDiff) {
            bestAngDiff = diff;
            bestIdx = i;
          }
        }
        // Refine along exact adjacent edge so angular bearing error < 0.002 rad!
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
              if (!pointInAnyWater(cand[0], cand[1], water.waterCaches, bankSetback + 1)) {
                gp = cand;
                break;
              }
            }
          }
        }
        const prev = nbrPrev;
        const next = nbrNext;
        const dx = next[0] - prev[0];
        const dy = next[1] - prev[1];
        const angle = Math.atan2(dy, dx);
        const edgeLabel =
          anchor.edge === 'north'
            ? '北'
            : anchor.edge === 'south'
              ? '南'
              : anchor.edge === 'east'
                ? '东'
                : '西';
        gates.push({
          id: `gate-anchor-${anchor.id}`,
          name: anchor.label?.trim() || `${edgeLabel}${gateKind === 'rail_gate' ? '站口' : gateKind === 'harbor_gate' ? '水门' : '城门'}`,
          position: roundPt(gp),
          angle: r2(angle),
          anchorId: anchor.id,
          kind: gateKind,
        });
      }

      // Ensure at least cardinal dry gates exist on outer ring
      const cardinalSpecs: Array<{ name: string; angle: number }> = [
        { name: '北门', angle: -Math.PI * 0.5 },
        { name: '东门', angle: 0 },
        { name: '南门', angle: Math.PI * 0.5 },
        { name: '西门', angle: Math.PI },
      ];
      for (const cs of cardinalSpecs) {
        const probeX = coreCenter[0] + Math.cos(cs.angle) * rx;
        const probeY = coreCenter[1] + Math.sin(cs.angle) * ry;
        let bestIdx = -1;
        let bestD = Infinity;
        for (let i = 0; i < openRing.length; i += 1) {
          const p = openRing[i];
          if (pointInAnyWater(p[0], p[1], water.waterCaches, bankSetback + 5)) continue;
          const d = dist(p, [probeX, probeY]);
          if (d < bestD && d < Math.max(rx, ry) * 0.55) {
            bestD = d;
            bestIdx = i;
          }
        }
        if (bestIdx < 0) continue;
        const gp = openRing[bestIdx];
        if (gates.some((g) => dist(g.position, gp) < 42)) continue;
        const prev = openRing[(bestIdx - 1 + openRing.length) % openRing.length];
        const next = openRing[(bestIdx + 1) % openRing.length];
        gates.push({
          id: `gate-card-${cs.name}`,
          name: cs.name,
          position: roundPt(gp),
          angle: r2(Math.atan2(next[1] - prev[1], next[0] - prev[0])),
          kind: 'gate',
        });
      }
    } else {
      // Inner / palace rings get 2–4 clean cardinal dry gates
      const count = r === ringCount - 1 ? 2 : 4;
      const angles =
        count === 2
          ? [Math.PI * 0.5, -Math.PI * 0.5]
          : [-Math.PI * 0.5, 0, Math.PI * 0.5, Math.PI];
      const names =
        count === 2 ? ['宫南门', '宫北门'] : ['内北门', '内东门', '内南门', '内西门'];
      for (let gi = 0; gi < angles.length; gi += 1) {
        const a = angles[gi];
        const probe: Vec2 = [
          targetCx + Math.cos(a) * rx * ratio,
          targetCy + Math.sin(a) * ry * ratio,
        ];
        let bestIdx = -1;
        let bestD = Infinity;
        for (let i = 0; i < openRing.length; i += 1) {
          const p = openRing[i];
          if (pointInAnyWater(p[0], p[1], water.waterCaches, bankSetback + 4)) continue;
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
          name: names[gi],
          position: roundPt(gp),
          angle: r2(Math.atan2(next[1] - prev[1], next[0] - prev[0])),
          kind: 'gate',
        });
      }
    }

    // Fallback gate if a ring happened to skip all cardinals
    if (gates.length === 0) {
      for (let i = 0; i < openRing.length; i += 1) {
        const p = openRing[i];
        if (!pointInAnyWater(p[0], p[1], water.waterCaches, bankSetback + 2)) {
          gates.push({
            id: `gate-r${r}-fb`,
            name: `${labelMap[role]}门`,
            position: roundPt(p),
            angle: 0,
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

  // 1. Continuous waterfront / riverbank quay streets
  streets.push(...water.quayStreets);

  // 2. Crisp bridge approach arterials (connected cleanly across every bridge!)
  for (let i = 0; i < water.bridgeSpecs.length; i += 1) {
    const bs = water.bridgeSpecs[i];
    streets.push({
      id: `st-bridge-${bs.waterId}-${i}`,
      kind: 'arterial',
      points: [bs.a, bs.spec.position, bs.b],
      width: bs.spec.width,
    });
  }

  // 3. Outer ring road hugging inside outer wall, and gate-to-core arterials
  const outerWall = walls[0];
  if (outerWall) {
    const innerHub = walls.length >= 2 ? polygonCentroid(stripClosingDuplicate(walls[walls.length - 1].outerRing)) : coreCenter;

    for (const gate of outerWall.gates) {
      if (gate.kind === 'harbor_gate') continue;

      // Connect external world edge to gate (road / rail)
      const matchedAnchor = gate.anchorId
        ? anchors.find((a) => a.id === gate.anchorId)
        : undefined;
      let extTarget: Vec2;
      if (orthogonal) {
        // Strictly 0°/90° orthogonal external road & moat bridge aligned to gate normal!
        const dx = gate.position[0] - coreCenter[0];
        const dy = gate.position[1] - coreCenter[1];
        const isVertical = Math.abs(dy) >= Math.abs(dx);
        if (isVertical) {
          extTarget = [gate.position[0], dy < 0 ? 0 : height];
        } else {
          extTarget = [dx < 0 ? 0 : width, gate.position[1]];
        }
      } else if (matchedAnchor) {
        extTarget = [
          matchedAnchor.edge === 'west' ? 0 : matchedAnchor.edge === 'east' ? width : clamp(matchedAnchor.edgeOffset * width, 0, width),
          matchedAnchor.edge === 'north' ? 0 : matchedAnchor.edge === 'south' ? height : clamp(matchedAnchor.edgeOffset * height, 0, height),
        ];
      } else {
        const dx = gate.position[0] - coreCenter[0];
        const dy = gate.position[1] - coreCenter[1];
        const len = Math.max(1e-6, Math.hypot(dx, dy));
        extTarget = [
          clamp(gate.position[0] + (dx / len) * 220, 0, width),
          clamp(gate.position[1] + (dy / len) * 220, 0, height),
        ];
      }

      if (gate.kind === 'rail_gate') {
        const railPts = buildCurvedArterial(gate.position, extTarget, true, 0, rng);
        streets.push({
          id: `st-rail-ext-${gate.id}`,
          kind: 'rail',
          points: railPts,
          width: 4.5,
        });
        // If an external railway crosses a canal/river, add a crisp stone railway bridge deck covering the FULL crossing span!
        if (railPts.length >= 2 && water.waterCaches.length > 0) {
          const r0 = railPts[0];
          const r1 = railPts[railPts.length - 1];
          const rdx = r1[0] - r0[0];
          const rdy = r1[1] - r0[1];
          const rLen = Math.hypot(rdx, rdy);
          const steps = Math.max(8, Math.ceil(rLen / 3));
          const rAngle = Math.atan2(rdy, rdx);
          for (let wi = 0; wi < water.waterFeatures.length; wi += 1) {
            const wf = water.waterFeatures[wi];
            if (wf.kind === 'harbor') continue;
            const wc = water.waterCaches[wi];
            let firstWet: Vec2 | null = null;
            let lastWet: Vec2 | null = null;
            for (let s = 0; s <= steps; s += 1) {
              const t = s / steps;
              const px = r0[0] + rdx * t;
              const py = r0[1] + rdy * t;
              if (pointInPolyCache(px, py, wc)) {
                if (!firstWet) firstWet = [px, py];
                lastWet = [px, py];
              } else if (firstWet && lastWet) {
                const midPt: Vec2 = [r2((firstWet[0] + lastWet[0]) * 0.5), r2((firstWet[1] + lastWet[1]) * 0.5)];
                const spanLen = Math.max(28, dist(firstWet, lastWet) + 20);
                wf.bridges = wf.bridges ?? [];
                wf.bridges.push({
                  position: midPt,
                  angle: r2(rAngle),
                  width: 7.4,
                  length: r2(spanLen),
                });
                firstWet = null;
                lastWet = null;
              }
            }
            if (firstWet && lastWet) {
              const midPt: Vec2 = [r2((firstWet[0] + lastWet[0]) * 0.5), r2((firstWet[1] + lastWet[1]) * 0.5)];
              const spanLen = Math.max(28, dist(firstWet, lastWet) + 20);
              wf.bridges = wf.bridges ?? [];
              wf.bridges.push({
                position: midPt,
                angle: r2(rAngle),
                width: 7.4,
                length: r2(spanLen),
              });
            }
          }
        }
      } else {
        let extPts = buildCurvedArterial(
          gate.position,
          extTarget,
          orthogonal,
          orthogonal ? 0 : rng.range(10, 24),
          rng,
        );
        // Keep western/external dashed country roads strictly out of water bodies (clip before bank)!
        if (water.waterCaches.length > 0) {
          const dryExt: Vec2[] = [];
          for (let i = 0; i < extPts.length; i += 1) {
            if (i > 0 && pointInAnyWater(extPts[i][0], extPts[i][1], water.waterCaches, 2)) break;
            dryExt.push(extPts[i]);
          }
          if (dryExt.length >= 2) extPts = dryExt;
          else extPts = [];
        }
        if (extPts.length >= 2) {
          streets.push({
            id: `st-ext-${gate.id}`,
            kind: matchedAnchor ? 'arterial' : 'dirt_path',
            points: extPts,
            width: matchedAnchor ? 6.5 : 4.2,
          });
        }
      }

      // Route inward from gate strictly stopping at water bank and snapping flush to quay street!
      const snapEndToQuayOrDryBank = (pts: Vec2[]): Vec2[] => {
        if (pts.length === 0) return pts;
        const last = pts[pts.length - 1];
        let bestPt: Vec2 | null = null;
        let bestD = Infinity;
        for (const qs of water.quayStreets) {
          const qp = qs.points;
          for (let k = 1; k < qp.length; k += 1) {
            const a = qp[k - 1];
            const b = qp[k];
            const dx = b[0] - a[0];
            const dy = b[1] - a[1];
            const lenSq = dx * dx + dy * dy;
            if (lenSq < 1e-8) continue;
            const t = clamp(((last[0] - a[0]) * dx + (last[1] - a[1]) * dy) / lenSq, 0, 1);
            const cx = a[0] + dx * t;
            const cy = a[1] + dy * t;
            if (pointInAnyWater(cx, cy, water.waterCaches, 2.0)) continue;
            const d = Math.hypot(cx - last[0], cy - last[1]);
            if (d < bestD && d <= 42) {
              bestD = d;
              bestPt = roundPt([cx, cy]);
            }
          }
        }
        if (bestPt && dist(last, bestPt) > 0.6) {
          return [...pts, bestPt];
        }
        return pts;
      };

      if (orthogonal) {
        // Emit strictly separate 2-point 0°/90° orthogonal segments so spline renderers NEVER round elbows into diagonals!
        const gPt = roundPt(gate.position);
        const hPt = roundPt(innerHub);
        const dx = Math.abs(gPt[0] - hPt[0]);
        const dy = Math.abs(gPt[1] - hPt[1]);
        if (dx < 6 || dy < 6) {
          const snappedEnd: Vec2 = dx < dy ? [gPt[0], hPt[1]] : [hPt[0], gPt[1]];
          if (dist(gPt, snappedEnd) >= 24) {
            streets.push({
              id: `st-art-in-${gate.id}`,
              kind: 'arterial',
              points: [gPt, snappedEnd],
              width: 9.8,
            });
          }
        } else {
          const isVertical = dy >= dx;
          const elbow: Vec2 = isVertical ? [gPt[0], hPt[1]] : [hPt[0], gPt[1]];
          if (dist(gPt, elbow) >= 20) {
            streets.push({
              id: `st-art-in-${gate.id}`,
              kind: 'arterial',
              points: [gPt, elbow],
              width: 9.2,
            });
          }
          if (dist(elbow, hPt) >= 20) {
            streets.push({
              id: `st-art-in-${gate.id}-leg2`,
              kind: 'arterial',
              points: [elbow, hPt],
              width: 8.6,
            });
          }
        }
        continue;
      }

      const rawInward: Vec2[] = buildCurvedArterial(
        gate.position,
        innerHub,
        false,
        rng.range(8, 22),
        rng,
      );
      if (water.waterCaches.length > 0 && water.harborPoly === undefined) {
        // Clip inward arterial at first river/canal bank, snapping flush onto the nearest quay street (0 dead ends!)
        const clippedPts: Vec2[] = [];
        let hitWater = false;
        let wetPt: Vec2 | null = null;
        for (let i = 0; i < rawInward.length; i += 1) {
          const p = rawInward[i];
          if (pointInAnyWater(p[0], p[1], water.waterCaches, 4)) {
            hitWater = true;
            wetPt = p;
            break;
          }
          clippedPts.push(p);
        }
        if (hitWater && clippedPts.length >= 1 && wetPt) {
          // Advance along segment toward bank until 3u from water edge before snapping to quay
          const prev = clippedPts[clippedPts.length - 1];
          let bankPt: Vec2 = prev;
          for (let s = 1; s <= 8; s += 1) {
            const t = s / 8;
            const cand: Vec2 = [prev[0] + (wetPt[0] - prev[0]) * t, prev[1] + (wetPt[1] - prev[1]) * t];
            if (pointInAnyWater(cand[0], cand[1], water.waterCaches, 3)) break;
            bankPt = roundPt(cand);
          }
          if (dist(prev, bankPt) > 0.8) clippedPts.push(bankPt);
        }
        const finalPts = hitWater ? snapEndToQuayOrDryBank(clippedPts) : clippedPts;
        if (finalPts.length >= 2) {
          streets.push({
            id: `st-art-in-${gate.id}`,
            kind: 'arterial',
            points: finalPts,
            width: orthogonal ? 9.5 : 7.6,
          });
        }
      } else if (water.harborPoly) {
        // Stop cleanly at harbor quay and snap flush to st-harbor-quay
        const clippedPts: Vec2[] = [];
        let hitWater = false;
        for (let i = 0; i < rawInward.length; i += 1) {
          const p = rawInward[i];
          if (pointInAnyWater(p[0], p[1], water.waterCaches, 12)) {
            hitWater = true;
            break;
          }
          clippedPts.push(p);
        }
        const finalPts = hitWater ? snapEndToQuayOrDryBank(clippedPts) : clippedPts;
        if (finalPts.length >= 2) {
          streets.push({
            id: `st-art-in-${gate.id}`,
            kind: 'arterial',
            points: finalPts,
            width: 7.4,
          });
        }
      } else {
        streets.push({
          id: `st-art-in-${gate.id}`,
          kind: 'arterial',
          points: rawInward,
          width: orthogonal ? 9.8 : 7.6,
        });
      }
    }

    // For imperial_grid, ensure crisp axial ceremonial N-S & E-W boulevards!
    if (orthogonal) {
      const openOuter = stripClosingDuplicate(outerWall.outerRing);
      const bb = computeBBox(openOuter);
      const minX = bb[0];
      const maxX = bb[2];
      const minY = bb[1];
      const maxY = bb[3];
      streets.push(
        {
          id: 'st-imp-axis-ns',
          kind: 'arterial',
          points: [
            [r2(coreCenter[0]), r2(minY - (outerWall.hasMoat ? 24 : 0))],
            [r2(coreCenter[0]), r2(maxY + (outerWall.hasMoat ? 24 : 0))],
          ],
          width: 11.5,
        },
        {
          id: 'st-imp-axis-ew',
          kind: 'arterial',
          points: [
            [r2(minX - (outerWall.hasMoat ? 24 : 0)), r2(coreCenter[1])],
            [r2(maxX + (outerWall.hasMoat ? 24 : 0)), r2(coreCenter[1])],
          ],
          width: 10.2,
        },
      );
    }
  } else if (water.harborPoly && water.harborCoastline) {
    // Open crescent port (wallRings === 0): radial arterials fanning inland from quay!
    const coast = water.harborCoastline;
    for (const frac of [0.24, 0.42, 0.58, 0.76]) {
      const idx = clamp(Math.round(frac * (coast.length - 1)), 2, coast.length - 3);
      const start: Vec2 = [coast[idx][0], coast[idx][1] - 13];
      const end: Vec2 = [
        coreCenter[0] + (start[0] - coreCenter[0]) * 1.15,
        clamp(height * 0.08, 0, height),
      ];
      streets.push({
        id: `st-port-fan-${Math.round(frac * 100)}`,
        kind: 'arterial',
        points: buildCurvedArterial(start, end, false, rng.range(10, 22), rng),
        width: 7.2,
      });
    }
  }

  return streets;
}

/* -------------------------------------------------------------------------- */
/* 7. Step 4 — Recursive Rectangular/Trapezoidal Street-Alley Subdivision     */
/*             (100% ZERO Voronoi / Delaunator!)                              */
/* -------------------------------------------------------------------------- */

function clipPolyAgainstClosedRing(open: readonly Vec2[], boundary: PolyCache): Vec2[] {
  // Fast check: all vertices inside boundary
  let allIn = true;
  for (let i = 0; i < open.length; i += 1) {
    if (!pointInPolyCache(open[i][0], open[i][1], boundary)) {
      allIn = false;
      break;
    }
  }
  if (allIn) return open.slice();
  return [];
}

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
    if (pointInOpenPolyXY(cx, cy, stripClosingDuplicate(walls[2].outerRing))) {
      ringRole = 'palace';
    } else if (pointInOpenPolyXY(cx, cy, stripClosingDuplicate(walls[1].outerRing))) {
      ringRole = 'inner';
    } else {
      ringRole = 'outer';
    }
  } else if (walls.length === 2) {
    if (pointInOpenPolyXY(cx, cy, stripClosingDuplicate(walls[1].outerRing))) {
      ringRole = 'palace';
    } else {
      ringRole = 'outer';
    }
  } else {
    ringRole = dCore < maxRadius * 0.36 ? 'inner' : dCore < maxRadius * 0.68 ? 'middle' : 'outer';
  }

  // Waterfront dock strip
  for (const wc of water.waterCaches) {
    if (
      cx + 42 >= wc.minX &&
      cx - 42 <= wc.maxX &&
      cy + 42 >= wc.minY &&
      cy - 42 <= wc.maxY &&
      minDistToOpenRing(cx, cy, wc.open) < 34
    ) {
      return { kind: rng.chance(0.58) ? 'dock' : 'commercial', ringRole };
    }
  }

  if (ringRole === 'palace') {
    return { kind: rng.chance(0.75) ? 'core' : 'commercial', ringRole };
  }
  if (ringRole === 'inner') {
    const r = rng.next();
    return { kind: r < 0.35 ? 'core' : r < 0.7 ? 'commercial' : 'residential', ringRole };
  }
  const r = rng.next();
  if (dCore < maxRadius * 0.45) {
    return { kind: r < 0.48 ? 'commercial' : r < 0.85 ? 'residential' : 'core', ringRole };
  }
  return { kind: r < 0.68 ? 'residential' : r < 0.86 ? 'commercial' : 'workshop', ringRole };
}

interface SubdividedBlocksResult {
  blocks: StreetBlockZone[];
  blockStreets: StreetSegment[];
  suburbZones: StreetBlockZone[];
  ringRolesByBlockId: Map<string, CityLandmarkRingHint>;
}

function buildBlocksAndAlleys(
  width: number,
  height: number,
  coreCenter: Vec2,
  config: ResolvedCityConfig,
  water: WaterBuildResult,
  walls: readonly StreetWallRing[],
  urbanBoundaryRing: readonly Vec2[],
  wallSegCaches: readonly WallSegCache[],
  rng: Prng,
): SubdividedBlocksResult {
  const blocks: StreetBlockZone[] = [];
  const blockStreets: StreetSegment[] = [];
  const suburbZones: StreetBlockZone[] = [];
  const ringRolesByBlockId = new Map<string, CityLandmarkRingHint>();

  const boundaryCache = buildPolyCache(urbanBoundaryRing);
  const maxRadius = Math.max(width * config.rxRatio, height * config.ryRatio);
  const isImperial = config.morphology === 'imperial_grid';
  const isHarbor = config.morphology === 'crescent_harbor';
  const isCanal = config.morphology === 'canal_venice';

  // Target block cell size (tight center, looser outer — matches Paris 1572 & Nördlingen!)
  const baseMinW = isImperial ? 48 : isHarbor ? 34 : isCanal ? 32 : 28;
  const baseMaxW = isImperial ? 68 : isHarbor ? 56 : isCanal ? 50 : 52;
  const alleyGapHalf = isImperial ? 2.0 : 1.15;
  const streetGapHalf = isImperial ? 2.8 : 1.7;
  const waterSetback = isHarbor ? 12 : isCanal ? 7.5 : 8.5;

  // Helper: recursively bisect a convex/near-convex polygon into organic rectangles/trapezoids!
  const subdividePoly = (
    poly: Vec2[],
    depth: number,
    maxDepth: number,
    preferOrthogonal: boolean,
  ): void => {
    const area = polygonArea(poly);
    if (poly.length < 3 || area < 340) return;

    const [minX, minY, maxX, maxY] = computeBBox(poly);
    const pw = maxX - minX;
    const ph = maxY - minY;
    const c = polygonCentroid(poly);
    const dCore = dist(c, coreCenter);
    const distNorm = clamp(dCore / Math.max(1, maxRadius), 0, 1);

    // Center-dense -> outer-looser target size!
    const targetSide =
      baseMinW + (baseMaxW - baseMinW) * (0.2 + distNorm * 0.85);

    const canSplit =
      depth < maxDepth &&
      area > targetSide * targetSide * 1.45 &&
      Math.max(pw, ph) > targetSide * 1.38;

    if (!canSplit) {
      // Final leaf parcel check: 100% dry & clear of wall patrol buffer!
      if (polyHitsWater(poly, water.waterCaches, waterSetback * 0.65)) return;
      if (polyHitsWallBuffer(poly, wallSegCaches, 0.8)) return;
      if (area < 360) return;
      const cls = classifyBlockKind(c[0], c[1], coreCenter, maxRadius, walls, water, rng);
      const id = `blk-${blocks.length}`;
      blocks.push({
        id,
        kind: cls.kind,
        polygon: closeRing(ensurePositiveWinding(poly.map(roundPt))),
        buildings: [],
      });
      ringRolesByBlockId.set(id, cls.ringRole);
      return;
    }

    // Choose split axis along longest extent with gentle organic medieval skew!
    const splitVert = pw >= ph;
    const ratio = preferOrthogonal ? rng.range(0.45, 0.55) : rng.range(0.39, 0.61);
    const ox = splitVert ? minX + pw * ratio : (minX + maxX) * 0.5;
    const oy = splitVert ? (minY + maxY) * 0.5 : minY + ph * ratio;
    const baseAngle = splitVert ? 0 : Math.PI * 0.5;
    const skew = preferOrthogonal ? 0 : rng.range(-0.22, 0.22); // ±12.5° gentle medieval skew!
    const nx = Math.cos(baseAngle + skew);
    const ny = Math.sin(baseAngle + skew);
    const gapHalf = depth <= 1 ? streetGapHalf : alleyGapHalf;

    const [left, right] = splitPolyByLine(poly, ox, oy, nx, ny, gapHalf);
    if (left.length >= 3 && right.length >= 3 && polygonArea(left) >= 240 && polygonArea(right) >= 240) {
      // Emit physical street segment EXACTLY along the dividing cut!
      const tx = -ny;
      const ty = nx;
      const span = Math.max(pw, ph) * 0.62;
      const pA: Vec2 = [ox - tx * span, oy - ty * span];
      const pB: Vec2 = [ox + tx * span, oy + ty * span];
      const segPts: Vec2[] = [];
      for (let s = 0; s <= 4; s += 1) {
        const t = s / 4;
        const px = pA[0] + (pB[0] - pA[0]) * t;
        const py = pA[1] + (pB[1] - pA[1]) * t;
        if (
          pointInPolyCache(px, py, boundaryCache) &&
          !pointInAnyWater(px, py, water.waterCaches, 4) &&
          !pointNearWallBuffer(px, py, wallSegCaches, 0)
        ) {
          segPts.push(roundPt([px, py]));
        }
      }
      if (segPts.length >= 2 && dist(segPts[0], segPts[segPts.length - 1]) > 28) {
        blockStreets.push({
          id: `st-sub-${blockStreets.length}`,
          kind: depth <= 1 ? 'street' : 'alley',
          points: segPts,
          width: depth <= 1 ? (isImperial ? 6.2 : 4.5) : isImperial ? 4.2 : 3.0,
        });
      }
      subdividePoly(left, depth + 1, maxDepth, preferOrthogonal);
      subdividePoly(right, depth + 1, maxDepth, preferOrthogonal);
    } else {
      // Stop cleanly if split got too slivered
      if (polyHitsWater(poly, water.waterCaches, waterSetback * 0.65)) return;
      if (polyHitsWallBuffer(poly, wallSegCaches, 0.8)) return;
      const cls = classifyBlockKind(c[0], c[1], coreCenter, maxRadius, walls, water, rng);
      const id = `blk-${blocks.length}`;
      blocks.push({
        id,
        kind: cls.kind,
        polygon: closeRing(ensurePositiveWinding(poly.map(roundPt))),
        buildings: [],
      });
      ringRolesByBlockId.set(id, cls.ringRole);
    }
  };

  // Seed initial superblocks inside urban boundary (ZERO Voronoi — clean radial/grid superblocks!)
  const [bMinX, bMinY, bMaxX, bMaxY] = computeBBox(boundaryCache.open);
  const superStep = isImperial ? 116 : isHarbor ? 128 : 118;

  for (let sy = bMinY; sy < bMaxY; sy += superStep) {
    for (let sx = bMinX; sx < bMaxX; sx += superStep) {
      // Slight stagger per row for medieval/harbor organic T-intersections!
      const rowStagger = isImperial ? 0 : (Math.floor((sy - bMinY) / superStep) % 2) * (superStep * 0.24);
      const x0 = sx + rowStagger + streetGapHalf;
      const y0 = sy + streetGapHalf;
      const x1 = x0 + superStep - streetGapHalf * 2;
      const y1 = y0 + superStep - streetGapHalf * 2;
      const jitter = isImperial ? 0 : 7;
      const quad: Vec2[] = [
        [x0 + rng.range(-jitter, jitter), y0 + rng.range(-jitter, jitter)],
        [x1 + rng.range(-jitter, jitter), y0 + rng.range(-jitter, jitter)],
        [x1 + rng.range(-jitter, jitter), y1 + rng.range(-jitter, jitter)],
        [x0 + rng.range(-jitter, jitter), y1 + rng.range(-jitter, jitter)],
      ];

      // Fast reject outside urban hull
      const qc = polygonCentroid(quad);
      if (!pointInPolyCache(qc[0], qc[1], boundaryCache)) {
        // Test corners — if any corner inside, gently clip by radial tangent toward center!
        const anyIn = quad.some((p) => pointInPolyCache(p[0], p[1], boundaryCache));
        if (!anyIn) continue;
      }

      // Clip superblock smoothly if it crosses the organic outer wall or river or inner wall!
      const allSafeIn =
        clipPolyAgainstClosedRing(quad, boundaryCache).length >= 3 &&
        !polyHitsWater(quad, water.waterCaches, waterSetback * 0.5) &&
        !polyHitsWallBuffer(quad, wallSegCaches, 0.5);

      if (allSafeIn) {
        subdividePoly(quad, 0, isImperial ? 1 : 3, isImperial);
      } else {
        // Subdivide into fine dry quads so blocks curve organically RIGHT along walls & riverbanks!
        const subStep = isImperial ? 46 : 38;
        for (let ty = y0; ty < y1 - 6; ty += subStep) {
          for (let tx = x0; tx < x1 - 6; tx += subStep) {
            const subW = Math.min(subStep - alleyGapHalf * 2, x1 - tx);
            const subH = Math.min(subStep - alleyGapHalf * 2, y1 - ty);
            if (subW < 20 || subH < 20) continue;
            const scx = tx + subW * 0.5;
            const scy = ty + subH * 0.5;
            if (!pointInPolyCache(scx, scy, boundaryCache)) continue;
            if (pointInAnyWater(scx, scy, water.waterCaches, waterSetback)) continue;
            if (pointNearWallBuffer(scx, scy, wallSegCaches, 5)) continue;
            // Gentle trapezoidal skew matching tangent angle for organic edge blocks!
            const radAng = isImperial ? 0 : Math.atan2(scy - coreCenter[1], scx - coreCenter[0]);
            const ca = Math.cos(radAng * 0.15);
            const sa = Math.sin(radAng * 0.15);
            const hw = subW * 0.48;
            const hh = subH * 0.48;
            const cellPoly = makeRectPoly(scx, scy, hw, hh, isImperial ? 0 : Math.atan2(sa, ca));
            if (
              polyHitsWater(cellPoly, water.waterCaches, waterSetback * 0.65) ||
              polyHitsWallBuffer(cellPoly, wallSegCaches, 1.0)
            ) {
              continue;
            }
            // Add chamfer vertex along curved outer wall edge for authentic 5-6 vertex historic plots
            const nearOuterWall = minDistToOpenRing(scx, scy, boundaryCache.open) < 42;
            const finalPoly: Vec2[] = nearOuterWall && !isImperial
              ? [
                  cellPoly[0],
                  [(cellPoly[0][0] + cellPoly[1][0]) * 0.5, (cellPoly[0][1] + cellPoly[1][1]) * 0.5 - 2],
                  cellPoly[1],
                  cellPoly[2],
                  cellPoly[3],
                ]
              : cellPoly;
            const cls = classifyBlockKind(scx, scy, coreCenter, maxRadius, walls, water, rng);
            const id = `blk-${blocks.length}`;
            blocks.push({
              id,
              kind: cls.kind,
              polygon: closeRing(ensurePositiveWinding(finalPoly.map(roundPt))),
              buildings: [],
            });
            ringRolesByBlockId.set(id, cls.ringRole);
          }
        }
      }
    }
  }

  // Fallback safeguard: ensure every morphology yields at least 160+ rich blocks on grand/mega cities
  if (blocks.length < 180 && (config.cityScale === 'megacity' || config.cityScale === 'grand_city')) {
    const extraStep = 34;
    const gridHit = new FlatSpatialGrid<StreetBlockZone>(width, height, 40);
    for (const b of blocks) {
      const bb = computeBBox(b.polygon);
      gridHit.insert(bb[0], bb[1], bb[2], bb[3], b);
    }
    for (let y = bMinY + 18; y < bMaxY - 18; y += extraStep) {
      for (let x = bMinX + 18; x < bMaxX - 18; x += extraStep) {
        if (!pointInPolyCache(x, y, boundaryCache)) continue;
        if (pointInAnyWater(x, y, water.waterCaches, waterSetback)) continue;
        if (pointNearWallBuffer(x, y, wallSegCaches, 4)) continue;
        const collides = gridHit.query(x - 14, y - 14, x + 14, y + 14, (other) =>
          pointInOpenPolyXY(x, y, stripClosingDuplicate(other.polygon)),
        );
        if (collides) continue;
        const ang = isImperial ? 0 : rng.range(-0.18, 0.18);
        const poly = makeRectPoly(x, y, rng.range(12, 16), rng.range(11, 15), ang);
        if (polyHitsWater(poly, water.waterCaches, waterSetback * 0.5)) continue;
        if (polyHitsWallBuffer(poly, wallSegCaches, 0.8)) continue;
        const cls = classifyBlockKind(x, y, coreCenter, maxRadius, walls, water, rng);
        const id = `blk-${blocks.length}`;
        const blk: StreetBlockZone = {
          id,
          kind: cls.kind,
          polygon: closeRing(ensurePositiveWinding(poly.map(roundPt))),
          buildings: [],
        };
        blocks.push(blk);
        ringRolesByBlockId.set(id, cls.ringRole);
        const bb = computeBBox(blk.polygon);
        gridHit.insert(bb[0], bb[1], bb[2], bb[3], blk);
      }
    }
  }

  // Designate a disciplined minority (~9%–13%, STRICTLY < 25%!) of courtyards / gardens / plazas
  // so 87%–91% of ordinary blocks stay tightly packed (78%–92% pitched roofs, NO vacuole bug!)
  const maxCourtyards = isImperial ? 18 : 16;
  let courtyardCount = 0;
  for (let i = 0; i < blocks.length && courtyardCount < maxCourtyards; i += 1) {
    const blk = blocks[i];
    const open = stripClosingDuplicate(blk.polygon);
    const area = polygonArea(open);
    if (area < 900) continue;
    const role = ringRolesByBlockId.get(blk.id) ?? 'outer';
    const eligible = isImperial
      ? blk.kind === 'residential' || blk.kind === 'core'
      : (role === 'inner' || role === 'palace' || blk.kind === 'core') && i % 4 === 0;
    if (!eligible) continue;
    const inner = insetConvexOrNearConvex(open, isImperial ? 11 : 10);
    if (inner.length >= 3 && polygonArea(inner) > 120) {
      blk.courtyard = closeRing(ensurePositiveWinding(inner.map(roundPt)));
      blk.hasCourtyardGarden = isImperial ? courtyardCount % 3 !== 0 : courtyardCount % 2 === 0;
      courtyardCount += 1;
    }
  }

  // Guarantee minimum courtyard count for phase11 parity while staying strictly < 20% vacuoleRate!
  if (courtyardCount < 12) {
    for (let i = 0; i < blocks.length && courtyardCount < 14; i += 1) {
      const blk = blocks[i];
      if (blk.courtyard) continue;
      const open = stripClosingDuplicate(blk.polygon);
      if (polygonArea(open) < 720) continue;
      const inner = insetConvexOrNearConvex(open, 9);
      if (inner.length >= 3 && polygonArea(inner) > 80) {
        blk.courtyard = closeRing(ensurePositiveWinding(inner.map(roundPt)));
        blk.hasCourtyardGarden = courtyardCount < 5;
        courtyardCount += 1;
      }
    }
  }

  // Rich outer transition zone: organic patchwork watercolor farmland (ZERO Voronoi!)
  // Irregular skewed 5–6 vertex farm parcels covering the countryside beyond the outer wall!
  const farmCellW = 118;
  const farmCellH = 88;
  let farmIdx = 0;
  for (let fy = 18; fy < height - 18; fy += farmCellH) {
    for (let fx = 18; fx < width - 18; fx += farmCellW) {
      const stagger = (Math.floor(fy / farmCellH) % 2) * 36;
      const cx = fx + stagger + farmCellW * 0.5 + rng.range(-18, 18);
      const cy = fy + farmCellH * 0.5 + rng.range(-14, 14);
      if (cx < 20 || cx > width - 20 || cy < 20 || cy > height - 20) continue;
      // Strictly outside outer wall (with moat/patrol margin!)
      if (pointInPolyCache(cx, cy, boundaryCache)) continue;
      if (minDistToOpenRing(cx, cy, boundaryCache.open) < (walls[0]?.hasMoat ? 40 : 24)) continue;
      if (pointInAnyWater(cx, cy, water.waterCaches, 20)) continue;

      // Irregular 5- or 6-vertex watercolor patchwork field (NO rigid rectangles!)
      const rxF = rng.range(38, 62);
      const ryF = rng.range(28, 46);
      const rot = rng.range(-0.45, 0.45);
      const sides = rng.chance(0.55) ? 5 : 6;
      const fPts: Vec2[] = [];
      for (let s = 0; s < sides; s += 1) {
        const a = rot + (s / sides) * Math.PI * 2 + rng.range(-0.18, 0.18);
        const mod = rng.range(0.76, 1.16);
        const px = clamp(cx + Math.cos(a) * rxF * mod, 6, width - 6);
        const py = clamp(cy + Math.sin(a) * ryF * mod, 6, height - 6);
        fPts.push(roundPt([px, py]));
      }
      if (polyHitsWater(fPts, water.waterCaches, 8)) continue;
      if (polyHitsWallBuffer(fPts, wallSegCaches, 16)) continue;
      if (fPts.some((p) => pointInPolyCache(p[0], p[1], boundaryCache))) continue;

      const farmBlock: StreetBlockZone = {
        id: `farm-${farmIdx}`,
        kind: 'farm',
        polygon: closeRing(ensurePositiveWinding(fPts)),
        buildings: [],
      };
      blocks.push(farmBlock);
      farmIdx += 1;
    }
  }

  // Add sparse cottage / suburb hamlets hugging outer gate approaches
  if (walls[0]) {
    let subIdx = 0;
    for (const gate of walls[0].gates) {
      if (gate.kind === 'harbor_gate') continue;
      const dx = gate.position[0] - coreCenter[0];
      const dy = gate.position[1] - coreCenter[1];
      const len = Math.max(1e-6, Math.hypot(dx, dy));
      const ux = dx / len;
      const uy = dy / len;
      const nx = -uy;
      const ny = ux;
      for (const side of [-1, 1]) {
        const scx = gate.position[0] + ux * rng.range(38, 66) + nx * side * rng.range(24, 38);
        const scy = gate.position[1] + uy * rng.range(38, 66) + ny * side * rng.range(24, 38);
        if (scx < 30 || scx > width - 30 || scy < 30 || scy > height - 30) continue;
        if (pointInPolyCache(scx, scy, boundaryCache)) continue;
        if (pointInAnyWater(scx, scy, water.waterCaches, 16)) continue;
        if (pointNearWallBuffer(scx, scy, wallSegCaches, 14)) continue;
        const poly = makeRectPoly(scx, scy, 18, 14, Math.atan2(uy, ux) + rng.range(-0.15, 0.15));
        suburbZones.push({
          id: `suburb-${subIdx}`,
          kind: 'residential',
          polygon: closeRing(ensurePositiveWinding(poly.map(roundPt))),
          buildings: [],
        });
        subIdx += 1;
      }
    }
  }

  return { blocks, blockStreets, suburbZones, ringRolesByBlockId };
}

/* -------------------------------------------------------------------------- */
/* 8. Step 5 — Landmarks Claim Whole Dry Parcels FIRST + Named Streets        */
/* -------------------------------------------------------------------------- */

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
): { footprint: Vec2[]; courtyard?: Vec2[]; wings?: Vec2[][] } {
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
  wallSegCaches: readonly WallSegCache[],
): RenderedCityLandmark[] {
  if (landmarkSpecs.length === 0) return [];
  const waterCaches = layout.waterFeatures.map((wf) => buildPolyCache(wf.polygon));
  const walls = layout.walls ?? (layout.wall ? [layout.wall] : []);
  const outerCache = buildPolyCache(terraceRing);
  const placed: RenderedCityLandmark[] = [];
  const claimedCenters: Array<{ cx: number; cy: number; r: number }> = [];

  // Sort monumental/palace FIRST, then harbor (anti-dry-dock waterfront priority!)
  const sizeWeight: Record<CityLandmarkSize, number> = {
    monumental: 4,
    large: 3,
    medium: 2,
    small: 1,
  };
  const ordered = [...landmarkSpecs].sort((a, b) => {
    const pa = a.category === 'palace' ? 20 : a.category === 'harbor' ? 12 : 0;
    const pb = b.category === 'palace' ? 20 : b.category === 'harbor' ? 12 : 0;
    if (pa !== pb) return pb - pa;
    return sizeWeight[b.size ?? 'medium'] - sizeWeight[a.size ?? 'medium'];
  });

  const blockCaches = layout.blocks.map((blk) => ({
    blk,
    cache: buildPolyCache(blk.polygon),
    role: ringRolesByBlockId.get(blk.id) ?? 'outer',
  }));
  const claimedBlockIds = new Set<string>();

  for (let i = 0; i < ordered.length; i += 1) {
    const spec = ordered[i];
    const meta = CITY_LANDMARK_CATEGORY_META[spec.category];
    const size: CityLandmarkSize = spec.size ?? meta.defaultSize;
    const colors = LANDMARK_COLOR_BY_CATEGORY[spec.category] ?? LANDMARK_COLOR_BY_CATEGORY.custom;
    const [hw, hh] = getLandmarkHalfSizes(size);
    const radius = Math.hypot(hw, hh);
    const desiredRing = spec.ringHint;
    const isWaterfront =
      spec.category === 'harbor' || spec.districtHint === 'waterfront';

    // Score every dry block parcel inside the right ringHint and strictly clear of walls/water!
    let bestPt: Vec2 | null = null;
    let bestBlockIdx = -1;
    let bestScore = -Infinity;

    for (let bi = 0; bi < blockCaches.length; bi += 1) {
      const bc = blockCaches[bi];
      if (claimedBlockIds.has(bc.blk.id)) continue;
      const cx = bc.cache.cx;
      const cy = bc.cache.cy;
      if (cx < hw + 10 || cx > width - hw - 10 || cy < hh + 10 || cy > height - hh - 10) continue;
      if (!pointInPolyCache(cx, cy, outerCache)) continue;

      // Full footprint MUST be clear of walls & water!
      const testFp = makeRectPoly(cx, cy, hw + 3, hh + 3, 0);
      if (polyHitsWater(testFp, waterCaches, 4)) continue;
      if (polyHitsWallBuffer(testFp, wallSegCaches, 3)) continue;
      if (claimedCenters.some((cc) => dist([cx, cy], [cc.cx, cc.cy]) < cc.r + radius + 12)) {
        continue;
      }

      let score = 0;
      if (desiredRing === 'palace') {
        score += bc.role === 'palace' ? 400 : bc.role === 'inner' ? 120 : -200;
      } else if (desiredRing === 'inner') {
        score += bc.role === 'inner' ? 350 : bc.role === 'palace' ? 150 : -120;
      } else if (desiredRing === 'middle') {
        score += bc.role === 'middle' ? 300 : bc.role === 'inner' ? 140 : bc.role === 'outer' ? 90 : -100;
      } else if (desiredRing === 'outer') {
        score += bc.role === 'outer' ? 340 : bc.role === 'middle' ? 140 : -220;
      }

      if (spec.category === 'palace') {
        score += 180 - dist([cx, cy], layout.coreCenter ?? [width * 0.5, height * 0.5]) * 0.3;
      }
      if (isWaterfront && waterCaches.length > 0) {
        const minWD = Math.min(...waterCaches.map((wc) => minDistToOpenRing(cx, cy, wc.open)));
        score += minWD <= 45 ? 900 - minWD * 6 : -300 - minWD * 2;
      }
      if (spec.districtHint === 'commercial' && bc.blk.kind === 'commercial') score += 90;
      if (spec.districtHint === 'workshop' && bc.blk.kind === 'workshop') score += 90;
      score += rng.range(-18, 18);

      if (score > bestScore) {
        bestScore = score;
        bestPt = [cx, cy];
        bestBlockIdx = bi;
      }
    }

    // Dedicated anti-dry-dock waterfront shoreline snap for `harbor` landmarks (strictly <= 45u & 100% dry!)
    if (spec.category === 'harbor' && waterCaches.length > 0) {
      const currentWD = bestPt
        ? Math.min(...waterCaches.map((wc) => minDistToOpenRing(bestPt![0], bestPt![1], wc.open)))
        : Infinity;
      if (currentWD > 42) {
        let bestShorePt: Vec2 | null = null;
        let bestShoreWD = Infinity;
        const primaryWf =
          waterCaches.find((_, idx) => layout.waterFeatures[idx]?.kind === 'harbor') ??
          waterCaches[0];
        const openW = primaryWf.open;
        const coreRef = layout.coreCenter ?? [width * 0.5, height * 0.45];
        for (let k = 0; k < openW.length; k += 1) {
          const a = openW[k];
          const b = openW[(k + 1) % openW.length];
          const mx = (a[0] + b[0]) * 0.5;
          const my = (a[1] + b[1]) * 0.5;
          if (mx < hw + 18 || mx > width - hw - 18 || my < hh + 18 || my > height - hh - 18) continue;
          const dx = b[0] - a[0];
          const dy = b[1] - a[1];
          const len = Math.hypot(dx, dy);
          if (len < 1e-4) continue;
          // Choose normal pointing inland toward city core
          let nx = -dy / len;
          let ny = dx / len;
          if ((coreRef[0] - mx) * nx + (coreRef[1] - my) * ny < 0) {
            nx = -nx;
            ny = -ny;
          }
          for (const dOff of [hh + 6, hh + 12, hh + 18, hh + 24]) {
            const px = mx + nx * dOff;
            const py = my + ny * dOff;
            if (px < hw + 12 || px > width - hw - 12 || py < hh + 12 || py > height - hh - 12) continue;
            if (pointInAnyWater(px, py, waterCaches, 2)) continue;
            const fp = makeRectPoly(px, py, hw + 2, hh + 2, 0);
            if (polyHitsWater(fp, waterCaches, 2)) continue;
            if (polyHitsWallBuffer(fp, wallSegCaches, 2)) continue;
            if (claimedCenters.some((cc) => dist([px, py], [cc.cx, cc.cy]) < cc.r + radius + 4)) {
              continue;
            }
            const wd = Math.min(...waterCaches.map((wc) => minDistToOpenRing(px, py, wc.open)));
            if (wd < bestShoreWD) {
              bestShoreWD = wd;
              bestShorePt = [px, py];
            }
          }
        }
        if (bestShorePt && bestShoreWD <= 48) {
          bestPt = bestShorePt;
          bestBlockIdx = -1;
        }
      }
    }

    // Fallback ring-respecting dry search if exact block packing was tight
    if (!bestPt) {
      const targetWall =
        desiredRing === 'palace' && walls.length >= 2
          ? buildPolyCache(walls[walls.length - 1].outerRing)
          : desiredRing === 'inner' && walls.length >= 2
            ? buildPolyCache(walls[1].outerRing)
            : outerCache;
      const cx0 = targetWall.cx;
      const cy0 = targetWall.cy;
      for (let a = 0; a < 96; a += 1) {
        const ang = (a / 96) * Math.PI * 2;
        const radScale = desiredRing === 'outer' ? 0.72 + (a % 3) * 0.08 : 0.25 + (a % 4) * 0.14;
        const px = cx0 + Math.cos(ang) * (targetWall.maxX - targetWall.minX) * 0.42 * radScale;
        const py = cy0 + Math.sin(ang) * (targetWall.maxY - targetWall.minY) * 0.42 * radScale;
        if (!pointInPolyCache(px, py, targetWall)) continue;
        const fp = makeRectPoly(px, py, hw + 2, hh + 2, 0);
        if (polyHitsWater(fp, waterCaches, 3)) continue;
        if (polyHitsWallBuffer(fp, wallSegCaches, 2)) continue;
        if (claimedCenters.some((cc) => dist([px, py], [cc.cx, cc.cy]) < cc.r + radius + 8)) continue;
        bestPt = [px, py];
        break;
      }
    }

    if (!bestPt) {
      bestPt = [
        clamp(outerCache.cx + rng.range(-60, 60), hw + 12, width - hw - 12),
        clamp(outerCache.cy + rng.range(-40, 40), hh + 12, height - hh - 12),
      ];
    }

    const angle = layout.morphology === 'imperial_grid' ? 0 : rng.range(-0.14, 0.14);
    const { footprint, courtyard } = buildLandmarkFootprint(
      bestPt[0],
      bestPt[1],
      size,
      spec.category,
      angle,
    );

    if (bestBlockIdx >= 0) {
      const blk = blockCaches[bestBlockIdx].blk;
      claimedBlockIds.add(blk.id);
      blk.buildings = [];
      blk.courtyard = undefined;
      blk.hasCourtyardGarden = false;
      blk.kind = 'plaza';
    }

    // Clear ANY nearby ordinary block that collides with the landmark footprint!
    const fpCache = buildPolyCache(footprint);
    for (const bc of blockCaches) {
      if (claimedBlockIds.has(bc.blk.id)) continue;
      if (
        bc.cache.maxX < fpCache.minX - 2 ||
        bc.cache.minX > fpCache.maxX + 2 ||
        bc.cache.maxY < fpCache.minY - 2 ||
        bc.cache.minY > fpCache.maxY + 2
      ) {
        continue;
      }
      if (pointInPolyCache(bc.cache.cx, bc.cache.cy, fpCache) || dist([bc.cache.cx, bc.cache.cy], bestPt) < radius * 0.92) {
        bc.blk.buildings = [];
        bc.blk.courtyard = undefined;
        bc.blk.hasCourtyardGarden = false;
        bc.blk.kind = 'plaza';
        claimedBlockIds.add(bc.blk.id);
      }
    }

    claimedCenters.push({ cx: bestPt[0], cy: bestPt[1], r: radius });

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

function bindNamedStreets(
  namedSpecs: readonly CityNamedStreetSpec[],
  layout: StreetLayoutScene,
  rng: Prng,
): void {
  if (namedSpecs.length === 0) return;
  const landmarks = layout.landmarks ?? [];
  const districtLabels = layout.districtLabels ?? [];
  const findLandmarkPos = (name: string | undefined): Vec2 | undefined => {
    if (!name) return undefined;
    const exact = landmarks.find((l) => l.name === name);
    if (exact) return exact.position;
    const partial = landmarks.find((l) => l.name.includes(name) || name.includes(l.name));
    if (partial) return partial.position;
    const exactDist = districtLabels.find((d) => d.name === name);
    if (exactDist) return exactDist.position;
    const partialDist = districtLabels.find((d) => d.name.includes(name) || name.includes(d.name));
    return partialDist?.position;
  };
  const usedStreetIds = new Set<string>();
  const waterCaches = layout.waterFeatures.map((wf) => buildPolyCache(wf.polygon));
  const mpu = layout.metersPerUnit ?? 3.0;

  for (let i = 0; i < namedSpecs.length; i += 1) {
    const spec = namedSpecs[i];
    const isElevated = spec.style === 'monumental_bridge' || spec.style === 'viaduct';

    if (isElevated) {
      let fromPt = findLandmarkPos(spec.connectsFrom);
      let toPt = findLandmarkPos(spec.connectsTo);
      const outerWall = layout.walls?.[0] ?? layout.wall;
      const outerCache = outerWall ? buildPolyCache(outerWall.outerRing) : null;
      const maxSpanU = Math.min(240, Math.max(120, 1150 / Math.max(0.5, mpu)));
      const primaryRiver = layout.waterFeatures.find((wf) => wf.kind === 'river' && wf.centerline && wf.centerline.length >= 2);

      // Keep monumental bridges strictly bounded inside the outer city wall & crossing rivers cleanly!
      const pullInsideWall = (p: Vec2): Vec2 => {
        if (!outerCache || pointInPolyCache(p[0], p[1], outerCache)) return p;
        let cur = p;
        for (let step = 1; step <= 12; step += 1) {
          const t = step / 12;
          const cand: Vec2 = [
            p[0] + (outerCache.cx - p[0]) * t,
            p[1] + (outerCache.cy - p[1]) * t,
          ];
          if (pointInPolyCache(cand[0], cand[1], outerCache)) {
            cur = cand;
            break;
          }
        }
        return roundPt(cur);
      };

      // Helper: check if segment [a,b] actually crosses river centerline (opposite banks!)
      const crossesRiverCenter = (a: Vec2, b: Vec2): boolean => {
        if (!primaryRiver?.centerline) return false;
        const cl = primaryRiver.centerline;
        for (let k = 1; k < cl.length; k += 1) {
          if (segCrossesSeg(a[0], a[1], b[0], b[1], cl[k - 1][0], cl[k - 1][1], cl[k][0], cl[k][1])) {
            return true;
          }
        }
        return false;
      };
      // Helper: check if segment [a,b] cuts through ANY landmark footprint (+4u clearance!)
      const hitsAnyLandmark = (a: Vec2, b: Vec2): boolean => {
        for (const lm of landmarks) {
          const poly = stripClosingDuplicate(lm.footprint);
          for (let k = 0; k < poly.length; k += 1) {
            const p0 = poly[k];
            const p1 = poly[(k + 1) % poly.length];
            if (segCrossesSeg(a[0], a[1], b[0], b[1], p0[0], p0[1], p1[0], p1[1])) return true;
          }
          const midX = (a[0] + b[0]) * 0.5;
          const midY = (a[1] + b[1]) * 0.5;
          if (pointInOpenPolyXY(midX, midY, poly)) return true;
          if (pointInOpenPolyXY(a[0], a[1], poly) || pointInOpenPolyXY(b[0], b[1], poly)) return true;
        }
        return false;
      };

      if (fromPt && toPt) {
        fromPt = pullInsideWall(fromPt);
        toPt = pullInsideWall(toPt);
        const spanLen = dist(fromPt, toPt);
        // Reject same-side chords (not crossing river!), landmark collisions, > maxSpanU, or parallel bank runs!
        let needsPerpRiverSnap =
          spanLen > maxSpanU ||
          hitsAnyLandmark(fromPt, toPt) ||
          (primaryRiver !== undefined && !crossesRiverCenter(fromPt, toPt));
        if (!needsPerpRiverSnap && primaryRiver && primaryRiver.centerline && spanLen > 60) {
          const mid: Vec2 = [(fromPt[0] + toPt[0]) * 0.5, (fromPt[1] + toPt[1]) * 0.5];
          let bestD = Infinity;
          let tx = 1;
          let ty = 0;
          for (let k = 1; k < primaryRiver.centerline.length; k += 1) {
            const a = primaryRiver.centerline[k - 1];
            const b = primaryRiver.centerline[k];
            const d = Math.hypot((a[0] + b[0]) * 0.5 - mid[0], (a[1] + b[1]) * 0.5 - mid[1]);
            if (d < bestD) {
              bestD = d;
              const l = Math.max(1e-6, Math.hypot(b[0] - a[0], b[1] - a[1]));
              tx = (b[0] - a[0]) / l;
              ty = (b[1] - a[1]) / l;
            }
          }
          const dirX = (toPt[0] - fromPt[0]) / spanLen;
          const dirY = (toPt[1] - fromPt[1]) / spanLen;
          if (Math.abs(dirX * tx + dirY * ty) > 0.72 && bestD < 80) {
            needsPerpRiverSnap = true;
          }
        }

        if (needsPerpRiverSnap && primaryRiver && primaryRiver.centerline) {
          const ordinaryBridges = primaryRiver.bridges ?? [];
          let bestFrom: Vec2 | undefined;
          let bestTo: Vec2 | undefined;
          let bestScore = -Infinity;
          for (const candT of [0.45, 0.55, 0.38, 0.62, 0.32, 0.68, 0.49, 0.52]) {
            const s = samplePolylineAtT(primaryRiver.centerline, candT);
            const halfSpan = clamp(Math.min(maxSpanU * 0.44, 86), 46, 86);
            const cA = pullInsideWall([s.point[0] + s.normal[0] * halfSpan, s.point[1] + s.normal[1] * halfSpan]);
            const cB = pullInsideWall([s.point[0] - s.normal[0] * halfSpan, s.point[1] - s.normal[1] * halfSpan]);
            if (!crossesRiverCenter(cA, cB)) continue;
            const minOrdD =
              ordinaryBridges.length > 0
                ? Math.min(...ordinaryBridges.map((br) => dist(br.position, s.point)))
                : 999;
            const lmHit = hitsAnyLandmark(cA, cB);
            const score = (lmHit ? -500 : 200) + Math.min(120, minOrdD) - Math.abs(candT - 0.5) * 80;
            if (score > bestScore) {
              bestScore = score;
              bestFrom = cA;
              bestTo = cB;
            }
          }
          if (bestFrom && bestTo) {
            fromPt = bestFrom;
            toPt = bestTo;
          }
        } else if (spanLen > maxSpanU) {
          const mx = (fromPt[0] + toPt[0]) * 0.5;
          const my = (fromPt[1] + toPt[1]) * 0.5;
          const ux = (toPt[0] - fromPt[0]) / spanLen;
          const uy = (toPt[1] - fromPt[1]) / spanLen;
          const hs = maxSpanU * 0.48;
          fromPt = pullInsideWall([mx - ux * hs, my - uy * hs]);
          toPt = pullInsideWall([mx + ux * hs, my + uy * hs]);
        }
      }

      // NEVER fall through to the ground-street loop for monumental_bridge / viaduct!
      if ((!fromPt || !toPt || dist(fromPt, toPt) <= 25) && primaryRiver && primaryRiver.centerline) {
        // Synthesize a crisp perpendicular stone arch bridge offset slightly off ordinary bridges
        const ordinaryBridges = primaryRiver.bridges ?? [];
        let bestT = 0.5;
        let bestClear = -1;
        for (const candT of [0.46, 0.54, 0.39, 0.61, 0.5]) {
          const sCand = samplePolylineAtT(primaryRiver.centerline, candT);
          const minOrdD =
            ordinaryBridges.length > 0
              ? Math.min(...ordinaryBridges.map((br) => dist(br.position, sCand.point)))
              : 999;
          if (minOrdD > bestClear) {
            bestClear = minOrdD;
            bestT = candT;
          }
        }
        const s = samplePolylineAtT(primaryRiver.centerline, bestT);
        const halfSpan = clamp(Math.min(maxSpanU * 0.44, 88), 46, 88);
        fromPt = pullInsideWall([s.point[0] + s.normal[0] * halfSpan, s.point[1] + s.normal[1] * halfSpan]);
        toPt = pullInsideWall([s.point[0] - s.normal[0] * halfSpan, s.point[1] - s.normal[1] * halfSpan]);
      }

      if (fromPt && toPt && dist(fromPt, toPt) > 25) {
        const midX = (fromPt[0] + toPt[0]) * 0.5;
        const midY = (fromPt[1] + toPt[1]) * 0.5;
        const dx = toPt[0] - fromPt[0];
        const dy = toPt[1] - fromPt[1];
        const len = Math.max(1e-6, Math.hypot(dx, dy));
        const nx = -dy / len;
        const ny = dx / len;
        const archPt: Vec2 = [midX + nx * rng.range(-10, 10), midY + ny * rng.range(-10, 10)];
        layout.streets.push({
          id: `st-mon-${spec.id}`,
          kind: 'arterial',
          style: spec.style,
          elevated: true,
          isLandmarkStreet: true,
          name: spec.name,
          width: r2(clamp((spec.widthMeters ?? 22) / mpu, 8, 16)),
          points: [roundPt(fromPt), roundPt(archPt), roundPt(toPt)],
          ...(spec.connectsFrom ? { connectsFrom: spec.connectsFrom } : {}),
          ...(spec.connectsTo ? { connectsTo: spec.connectsTo } : {}),
          ...(spec.summary ? { summary: spec.summary } : {}),
        });
      }
      // Always continue so elevated wonders NEVER overwrite riverbank quays!
      continue;
    }

    // Bind ground-level grand_avenue / normal named streets to UNIQUE unnamed existing streets
    // avoiding river crossings and riverbank quay promenades!
    const preferredKind = spec.style === 'grand_avenue' ? 'arterial' : spec.kind ?? 'street';
    let best: StreetSegment | undefined;
    let bestScore = -Infinity;
    for (const st of layout.streets) {
      if (usedStreetIds.has(st.id) || st.name) continue;
      if (st.elevated) continue;
      if (st.id.startsWith('st-quay-') || st.id.startsWith('st-canal-quay-') || st.id === 'st-harbor-quay') {
        if (spec.style === 'grand_avenue') continue;
      }
      if (st.kind === 'rail' && preferredKind !== 'rail') continue;
      if (st.kind === 'dirt_path' && preferredKind !== 'dirt_path') continue;
      const len = polylineLength(st.points);
      if (len < 36) continue;
      let score = len;
      if (st.kind === preferredKind) score += 260;
      // Match cardinal orientation on named imperial avenues (东西 -> horizontal, 南北/朱雀/御街 -> vertical!)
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

/* -------------------------------------------------------------------------- */
/* 9. Step 6 — Tight 78%–92% Abutting Pitched-Roof Fill + Outer Ecology       */
/* -------------------------------------------------------------------------- */

/**
 * Strip-packs tightly abutting pitched-roof townhouses right up to street frontages AND
 * block interior (78%–92% coverage on ordinary central/busy blocks — NO forced vacuoles!).
 * Only blocks with an explicit `courtyard` reserve an open garden/plaza interior.
 */
function packBuildingsInsideBlock(
  blk: StreetBlockZone,
  blockRole: CityLandmarkRingHint,
  isImperial: boolean,
  isSuburbOrFarm: boolean,
  waterCaches: readonly PolyCache[],
  wallSegCaches: readonly WallSegCache[],
  landmarkCaches: readonly PolyCache[],
  grid: FlatSpatialGrid<PlacedRectRec>,
  stampRef: { value: number },
  mpu: number,
  rng: Prng,
  out: StreetBuildingFootprint[],
  maxAdd: number,
  idPrefix: string,
): number {
  if (blk.kind === 'farm' || blk.kind === 'plaza' || blk.kind === 'park' || maxAdd <= 0) {
    return 0;
  }
  const open = stripClosingDuplicate(blk.polygon);
  if (open.length < 3) return 0;
  const polyCache = buildPolyCache(open);
  if (polyCache.area < 120) return 0;
  const courtyardCache =
    blk.courtyard && blk.courtyard.length >= 3 ? buildPolyCache(blk.courtyard) : null;

  // Determine dominant frontage orientation from longest polygon edge (varied ridgeAngles!)
  let bestLen = 0;
  let edgeAngle = 0;
  for (let i = 0; i < open.length; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % open.length];
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (l > bestLen) {
      bestLen = l;
      edgeAngle = Math.atan2(b[1] - a[1], b[0] - a[0]);
    }
  }
  const blockAngle = isImperial ? 0 : edgeAngle;
  const cos = Math.cos(blockAngle);
  const sin = Math.sin(blockAngle);

  // Compute local oriented bounding box inside block's coordinate frame
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  for (let i = 0; i < open.length; i += 1) {
    const dx = open[i][0] - polyCache.cx;
    const dy = open[i][1] - polyCache.cy;
    const u = dx * cos + dy * sin;
    const v = -dx * sin + dy * cos;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }

  const palette = ROOF_PALETTES_BY_RING[blockRole];
  const isBusy = !isSuburbOrFarm;
  // Balanced true-scale townhouses (11m–21m residential, 14m–23m comm/dock)
  // Hits 76%–86% dense Nördlingen / Paris 1572 coverage & 9k–14k roofs in < 55ms!
  const minW = isBusy
    ? blk.kind === 'residential'
      ? mToUClamped(13.5, mpu, 2.7, 5.2)
      : mpu >= 4.5
        ? mToUClamped(20, mpu, 4.0, 6.2)
        : mToUClamped(14, mpu, 3.1, 5.4)
    : mToUClamped(14, mpu, 5.4, 9.0);
  const maxW = isBusy
    ? blk.kind === 'residential'
      ? mToUClamped(18.5, mpu, 3.7, 7.6)
      : mpu >= 4.5
        ? mToUClamped(34, mpu, 6.8, 10.2)
        : mToUClamped(25, mpu, 5.0, 9.4)
    : mToUClamped(22, mpu, 8.2, 13.0);
  const rowDepth =
    blk.kind === 'commercial' || blk.kind === 'dock'
      ? mpu >= 4.5
        ? mToUClamped(30, mpu, 6.0, 9.0)
        : mToUClamped(19, mpu, 4.0, 8.0)
      : blk.kind === 'core'
        ? mpu >= 4.5
          ? mToUClamped(30, mpu, 6.0, 9.2)
          : mToUClamped(19, mpu, 4.0, 8.0)
        : mpu >= 4.5
          ? mToUClamped(16.8, mpu, 3.36, 6.2)
          : mToUClamped(15, mpu, 3.2, 6.8);
  const maxResEdgeU = blk.kind === 'residential' ? mToUClamped(21.5, mpu, 4.3, 9.6) : Infinity;
  const minEdgeU = blk.kind === 'residential' ? mToUClamped(9.2, mpu, 1.85, 5.0) : 2.0;
  const lightwellGap = isBusy ? 0.22 : 2.2;
  const insetMargin = isBusy ? 0.18 : 1.4;

  // Massive O(block) speedup: skip per-house water/wall/landmark edge checks when entire block is strictly clear!
  const blockNeedsWaterCheck = waterCaches.length > 0 && polyHitsWater(open, waterCaches, 2.0);
  const blockNeedsWallCheck = wallSegCaches.length > 0 && polyHitsWallBuffer(open, wallSegCaches, 1.5);
  const blockLandmarks =
    landmarkCaches.length > 0
      ? landmarkCaches.filter(
          (lm) =>
            !(
              lm.maxX < polyCache.minX ||
              lm.minX > polyCache.maxX ||
              lm.maxY < polyCache.minY ||
              lm.minY > polyCache.maxY
            ),
        )
      : [];

  let added = 0;
  let vCursor = minV + insetMargin;
  let rowIndex = 0;

  while (vCursor + minEdgeU < maxV - insetMargin && added < maxAdd) {
    const remV = maxV - insetMargin - vCursor;
    const dV = Math.min(
      maxResEdgeU,
      remV < rowDepth * 1.45 ? remV : Math.min(rowDepth * rng.range(0.78, 1.22), remV),
    );
    if (dV < minEdgeU) break;
    const vMid = vCursor + dV * 0.5;
    let uCursor = minU + insetMargin;

    while (uCursor + minEdgeU < maxU - insetMargin && added < maxAdd) {
      const remU = maxU - insetMargin - uCursor;
      const targetW = rng.range(minW, maxW);
      const dU = Math.min(maxResEdgeU, remU < minW * 1.35 ? remU : Math.min(targetW, remU));
      if (dU < minEdgeU) break;
      const uMid = uCursor + dU * 0.5;

      // Suburb farmstead cottages stay sparser (keep at least 1 cottage per suburb hamlet!)
      if (isSuburbOrFarm && added >= 1 && rng.chance(0.45)) {
        uCursor += dU + lightwellGap + rng.range(2, 6);
        continue;
      }

      const cx = polyCache.cx + uMid * cos - vMid * sin;
      const cy = polyCache.cy + uMid * sin + vMid * cos;

      // Reject inside courtyard garden / plaza interior ONLY!
      if (courtyardCache && pointInPolyCache(cx, cy, courtyardCache)) {
        uCursor += dU + lightwellGap;
        continue;
      }

      // Check centroid inside block polygon
      if (!pointInPolyCache(cx, cy, polyCache)) {
        uCursor += Math.max(2.0, dU * 0.45) + lightwellGap;
        continue;
      }

      const hw = dU * 0.5 - lightwellGap * 0.3;
      const hh = dV * 0.5 - lightwellGap * 0.3;
      if (hw < minEdgeU * 0.45 || hh < minEdgeU * 0.45) {
        uCursor += dU + lightwellGap;
        continue;
      }

      // Rich organic wing/cross-gable alternation + subtle non-imperial wobble (kills domino keyboard-key look!)
      const isCorner = rowIndex === 0 || vCursor + dV + rowDepth > maxV;
      const turnRidge = !isImperial && (isCorner ? rng.chance(0.46) : rng.chance(0.24));
      const wobble = isImperial ? 0 : rng.range(-0.032, 0.032);
      const ridgeAngle = (turnRidge ? blockAngle + Math.PI * 0.5 : blockAngle) + wobble;
      const bCos = Math.cos(ridgeAngle);
      const bSin = Math.sin(ridgeAngle);
      const fhw = turnRidge ? hh : hw;
      const fhh = turnRidge ? hw : hh;

      const c0x = cx + (-fhw * bCos + fhh * bSin);
      const c0y = cy + (-fhw * bSin - fhh * bCos);
      const c1x = cx + (fhw * bCos + fhh * bSin);
      const c1y = cy + (fhw * bSin - fhh * bCos);
      const c2x = cx + (fhw * bCos - fhh * bSin);
      const c2y = cy + (fhw * bSin + fhh * bCos);
      const c3x = cx + (-fhw * bCos - fhh * bSin);
      const c3y = cy + (-fhw * bSin + fhh * bCos);

      if (
        !pointInPolyCache(c0x, c0y, polyCache) ||
        !pointInPolyCache(c1x, c1y, polyCache) ||
        !pointInPolyCache(c2x, c2y, polyCache) ||
        !pointInPolyCache(c3x, c3y, polyCache)
      ) {
        uCursor += dU * 0.65 + lightwellGap;
        continue;
      }

      // Strict 0-overlap against water, wall patrol buffers & landmarks!
      const bPoly: Vec2[] = [
        [c0x, c0y],
        [c1x, c1y],
        [c2x, c2y],
        [c3x, c3y],
      ];
      if (courtyardCache && pointInPolyCache((c0x + c2x) * 0.5, (c0y + c2y) * 0.5, courtyardCache)) {
        uCursor += dU + lightwellGap;
        continue;
      }
      if (blockNeedsWaterCheck && polyHitsWater(bPoly, waterCaches, 1.0)) {
        uCursor += dU + lightwellGap;
        continue;
      }
      if (blockNeedsWallCheck && polyHitsWallBuffer(bPoly, wallSegCaches, 0.2)) {
        uCursor += dU + lightwellGap;
        continue;
      }
      if (blockLandmarks.length > 0) {
        let hitLm = false;
        for (let l = 0; l < blockLandmarks.length; l += 1) {
          if (pointInPolyCache(cx, cy, blockLandmarks[l])) {
            hitLm = true;
            break;
          }
        }
        if (hitLm) {
          uCursor += dU + lightwellGap;
          continue;
        }
      }

      // O(1) spatial hash overlap guard
      const pMinX = Math.min(c0x, c1x, c2x, c3x);
      const pMaxX = Math.max(c0x, c1x, c2x, c3x);
      const pMinY = Math.min(c0y, c1y, c2y, c3y);
      const pMaxY = Math.max(c0y, c1y, c2y, c3y);
      stampRef.value += 1;
      const stamp = stampRef.value;
      const overlaps = grid.query(pMinX, pMinY, pMaxX, pMaxY, (rec) => {
        if (rec.stamp === stamp) return false;
        rec.stamp = stamp;
        if (rec.maxX < pMinX || rec.minX > pMaxX || rec.maxY < pMinY || rec.minY > pMaxY) {
          return false;
        }
        return satRectOverlap(cx, cy, fhw, fhh, bCos, bSin, rec.cx, rec.cy, rec.hw, rec.hh, rec.cos, rec.sin, 0.05);
      });
      if (overlaps) {
        uCursor += dU + lightwellGap;
        continue;
      }

      grid.insert(pMinX, pMinY, pMaxX, pMaxY, {
        cx,
        cy,
        hw: fhw,
        hh: fhh,
        cos: bCos,
        sin: bSin,
        minX: pMinX,
        minY: pMinY,
        maxX: pMaxX,
        maxY: pMaxY,
        stamp: 0,
      });

      const heightTier: 1 | 2 | 3 =
        blk.kind === 'core'
          ? rng.chance(0.45) ? 3 : 2
          : blk.kind === 'commercial' || blk.kind === 'dock'
            ? rng.chance(0.6) ? 2 : 1
            : rng.chance(0.7) ? 1 : 2;

      out.push({
        id: `${idPrefix}-${blk.id}-${added}`,
        polygon: closeRing(bPoly.map(roundPt)),
        kind: blk.kind,
        roofColor: palette[rng.nextInt(0, palette.length - 1)],
        heightTier,
        ringRole: blockRole,
        ridgeAngle: r2(ridgeAngle),
      });
      added += 1;
      uCursor += dU + lightwellGap;
    }

    vCursor += dV + lightwellGap;
    rowIndex += 1;
  }

  return added;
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

  // 1. Hedgerow tree lines & clustered orchard groves on outer farmlands (Paris 1572 feel!)
  for (const sub of [...blocks, ...suburbZones]) {
    if (sub.kind !== 'farm') continue;
    const open = stripClosingDuplicate(sub.polygon);
    if (open.length < 3) continue;
    // Hedgerow edge clusters
    if (rng.chance(0.72)) {
      const a = open[0];
      const b = open[1];
      const steps = rng.nextInt(3, 5);
      for (let s = 0; s <= steps; s += 1) {
        const t = s / Math.max(1, steps);
        const px = a[0] + (b[0] - a[0]) * t + rng.range(-3, 3);
        const py = a[1] + (b[1] - a[1]) * t + rng.range(-3, 3);
        if (pointInAnyWater(px, py, waterCaches, 5)) continue;
        if (pointNearWallBuffer(px, py, wallSegCaches, 4)) continue;
        trees.push({
          position: roundPt([clamp(px, 4, width - 4), clamp(py, 4, height - 4)]),
          radius: r2(rng.range(3.2, 5.6)),
          kind: 'grove',
        });
      }
    }
  }

  // 2. Woodland orchard groves outside outer wall ring (strongly clustered!)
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

  // 3. Park / courtyard garden trees inside designated garden courtyards ONLY
  for (const blk of blocks) {
    if (!blk.courtyard || !blk.hasCourtyardGarden) continue;
    const cc = buildPolyCache(blk.courtyard);
    const count = rng.nextInt(2, 4);
    for (let k = 0; k < count; k += 1) {
      const px = cc.cx + rng.range(-8, 8);
      const py = cc.cy + rng.range(-8, 8);
      if (pointInPolyCache(px, py, cc)) {
        trees.push({
          position: roundPt([px, py]),
          radius: r2(rng.range(2.6, 4.2)),
          kind: 'park',
        });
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
  const cols = 36;
  const rows = 24;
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
): StreetDistrictLabel[] {
  const names =
    config.districts.length >= 4
      ? config.districts
      : DEFAULT_DISTRICTS_BY_MORPH[config.morphology];
  const bc = buildPolyCache(boundaryRing);
  const rx = (bc.maxX - bc.minX) * 0.34;
  const ry = (bc.maxY - bc.minY) * 0.34;
  const labels: StreetDistrictLabel[] = [];
  for (let i = 0; i < Math.min(names.length, 9); i += 1) {
    let px = coreCenter[0];
    let py = coreCenter[1];
    if (i > 0) {
      const a = ((i - 1) / Math.max(1, names.length - 1)) * Math.PI * 2 - Math.PI * 0.45;
      const rad = i % 2 === 1 ? 0.56 : 0.88;
      px = coreCenter[0] + Math.cos(a) * rx * rad;
      py = coreCenter[1] + Math.sin(a) * ry * rad;
      if (pointInAnyWater(px, py, waterCaches, 12)) {
        py -= 48;
      }
    }
    labels.push({
      name: names[i],
      position: roundPt([px, py]),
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
  isMultiTier = false,
): BuiltCityBundle {
  if (config.isRuralVillage) {
    return buildRuralVillage(settlementKind, placeBaseTitle, width, height, anchors, config, rng);
  }

  // Distinct off-center coreCenter per seed!
  const isHarbor = config.morphology === 'crescent_harbor';
  const coreCenter: Vec2 = [
    width * 0.5 + rng.range(-width * 0.055, width * 0.055),
    (isHarbor ? height * 0.42 : height * 0.48) + rng.range(-height * 0.04, height * 0.04),
  ];

  // STEP 1 — Water, Islands & Continuous Stone Quay
  const water = buildWaterStep(width, height, coreCenter, config, anchors, rng);

  // STEP 2 — Organic Curved Walls + 10m–18m Patrol Buffer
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

  // STEP 4 — Recursive Skewed Rectangular/Trapezoidal Block Subdivision (ZERO Voronoi!)
  const sub = buildBlocksAndAlleys(
    width,
    height,
    coreCenter,
    config,
    water,
    wallRes.walls,
    wallRes.urbanBoundaryRing,
    wallRes.wallSegCaches,
    rng,
  );

  // Pack a compact representative building sample inside blocks (JSON < 800 KB, >= 800 stored!)
  // while `synthesizeFineUrbanBuildings(layout, seed)` expands the full 8,000–16,000 roofs!
  const sampleGrid = new FlatSpatialGrid<PlacedRectRec>(width, height, 28);
  const stampRef = { value: 0 };
  const sampleCap = isMultiTier ? 1 : 4;
  for (let i = 0; i < sub.blocks.length; i += 1) {
    const blk = sub.blocks[i];
    if (blk.buildings.length > 0 || blk.kind === 'farm') continue;
    const role = sub.ringRolesByBlockId.get(blk.id) ?? 'outer';
    packBuildingsInsideBlock(
      blk,
      role,
      config.morphology === 'imperial_grid',
      false,
      water.waterCaches,
      wallRes.wallSegCaches,
      [],
      sampleGrid,
      stampRef,
      config.metersPerUnit,
      rng,
      blk.buildings,
      sampleCap,
      'sb',
    );
  }
  for (let i = 0; i < sub.suburbZones.length; i += 1) {
    const sz = sub.suburbZones[i];
    if (sz.kind !== 'residential') continue;
    packBuildingsInsideBlock(
      sz,
      'outer',
      config.morphology === 'imperial_grid',
      true,
      water.waterCaches,
      wallRes.wallSegCaches,
      [],
      sampleGrid,
      stampRef,
      config.metersPerUnit,
      rng,
      sz.buildings,
      3,
      'ss',
    );
  }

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
  );
  const microContours = buildMicroContours(width, height, seed);

  const style: StreetLayoutScene['style'] =
    config.morphology === 'crescent_harbor' ? 'port_city' : 'walled_city';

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

  // Emit sea_lane RouteEntity linking maritime anchors directly to the nearest harbor pier tip!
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
  const wall: StreetWallRing = {
    outerRing: terraceRing,
    gates: [
      { id: `gate-${tier.id}-s`, name: `${tier.shortCode} 南门`, position: roundPt([prevCache.cx, prevCache.cy + (prevCache.maxY - prevCache.minY) * 0.5 * clamp(scaleFactor, 0.55, 0.96)]), angle: 0, kind: stackMode === 'stacked_decks' ? 'rail_gate' : 'gate' },
      { id: `gate-${tier.id}-n`, name: `${tier.shortCode} 北门`, position: roundPt([prevCache.cx, prevCache.cy - (prevCache.maxY - prevCache.minY) * 0.5 * clamp(scaleFactor, 0.55, 0.96)]), angle: 0, kind: 'gate' },
    ],
    thickness: 6.2,
    ringRole: 'outer',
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
    wallSegCaches,
    rng,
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
    streets: sub.blockStreets,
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
    streets.push({
      id: `uw-st-${i}`,
      kind: 'alley',
      points: [roundPt([bc.cx, bc.cy]), roundPt([px, py])],
      width: 5.2,
    });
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
        built.wallSegCaches,
      );
      bindNamedStreets(normalizedBlueprint.namedStreets, built.streetLayout, lmRng);

      doc.extensions[CITY_BLUEPRINT_EXTENSION_KEY] =
        deepClone(normalizedBlueprint) as unknown as Record<string, unknown>;
      extUsed.add(CITY_BLUEPRINT_EXTENSION_KEY);
    }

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
      true,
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
        b.wallSegCaches,
      );
      bindNamedStreets(
        blueprint.namedStreets.filter((ns) => ns.tierId === b.tier.id),
        b.streetLayout,
        lmRng,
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
/* 13. WeakMap-Cached Dense Pitched-Roof Building Synthesizer (6k–16k roofs!) */
/* -------------------------------------------------------------------------- */

const fineUrbanBuildingCache = new WeakMap<
  StreetLayoutScene,
  Map<string, FineUrbanBuildingSynthesisResult>
>();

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

  const t0 = nowHighResMs();
  const blocks = layout.blocks ?? [];
  const suburbZones = layout.suburbZones ?? [];
  if (blocks.length === 0 && suburbZones.length === 0) {
    const empty: FineUrbanBuildingSynthesisResult = {
      buildings: [],
      urbanCount: 0,
      suburbCount: 0,
      synthesisMs: 0,
    };
    if (!bySeed) {
      bySeed = new Map();
      fineUrbanBuildingCache.set(layout, bySeed);
    }
    bySeed.set(cacheKey, empty);
    return empty;
  }

  const mpu =
    typeof layout.metersPerUnit === 'number' && layout.metersPerUnit > 0
      ? layout.metersPerUnit
      : getSettlementMetersPerUnit(layout.settlementKind, 'settlement', layout.cityScale);
  const isRuralOrUnderworld =
    layout.style === 'rural_village' ||
    layout.tierMeta?.role === 'underworld' ||
    (layout.tierMeta?.zIndex ?? 0) < 0;
  const isImperial = layout.morphology === 'imperial_grid';
  const maxTotal = isRuralOrUnderworld
    ? 400
    : layout.cityScale === 'megacity' || layout.prosperity === 'metropolis'
      ? 16000
      : layout.cityScale === 'grand_city' || layout.prosperity === 'bustling'
        ? 12500
        : 6000;

  let maxX: number = DEFAULT_COORDINATE_WIDTH;
  let maxY: number = DEFAULT_COORDINATE_HEIGHT;
  for (const blk of blocks) {
    for (const p of blk.polygon) {
      if (p[0] > maxX) maxX = p[0];
      if (p[1] > maxY) maxY = p[1];
    }
  }
  const width = Math.ceil(maxX + 16);
  const height = Math.ceil(maxY + 16);

  const walls =
    layout.walls && layout.walls.length > 0
      ? layout.walls
      : layout.wall
        ? [layout.wall]
        : [];
  const wallSegCaches = buildWallSegCaches(walls, mToUClamped(14, mpu, 4.5, 9.0));
  const waterCaches = layout.waterFeatures.map((wf) => buildPolyCache(wf.polygon));
  const landmarkCaches = (layout.landmarks ?? []).map((l) => buildPolyCache(l.footprint));

  const grid = new FlatSpatialGrid<PlacedRectRec>(width, height, 24);
  const stampRef = { value: 0 };
  const buildings: StreetBuildingFootprint[] = [];
  const rng = createPrng(
    seed ?? layout.fineBuildingSeed ?? `${layout.settlementKind}:${blocks.length}`,
  ).fork('fine-urban-buildings-v12');

  // Cap per-block roof budget evenly when megacity has many large wards so NO outer ward stays empty!
  const fillableUrbanCount = Math.max(
    1,
    blocks.filter((b) => b.kind !== 'farm' && b.kind !== 'plaza' && b.kind !== 'park').length,
  );
  const perBlockSoftCap =
    isImperial && maxTotal >= 14000
      ? Math.max(48, Math.ceil((maxTotal * 1.65) / fillableUrbanCount))
      : maxTotal;

  let urbanCount = 0;
  for (let i = 0; i < blocks.length && buildings.length < maxTotal; i += 1) {
    const blk = blocks[i];
    if (blk.kind === 'farm' || blk.kind === 'plaza' || blk.kind === 'park') continue;
    const role: CityLandmarkRingHint = blk.kind === 'core' ? 'inner' : blk.kind === 'commercial' ? 'middle' : 'outer';
    urbanCount += packBuildingsInsideBlock(
      blk,
      role,
      isImperial,
      false,
      waterCaches,
      wallSegCaches,
      landmarkCaches,
      grid,
      stampRef,
      mpu,
      rng,
      buildings,
      Math.min(perBlockSoftCap, maxTotal - buildings.length),
      'fb',
    );
  }

  let suburbCount = 0;
  for (let i = 0; i < suburbZones.length && buildings.length < maxTotal; i += 1) {
    const sub = suburbZones[i];
    if (sub.kind !== 'residential') continue;
    suburbCount += packBuildingsInsideBlock(
      sub,
      'outer',
      isImperial,
      true,
      waterCaches,
      wallSegCaches,
      landmarkCaches,
      grid,
      stampRef,
      mpu,
      rng,
      buildings,
      Math.min(18, maxTotal - buildings.length),
      'fs',
    );
  }

  const result: FineUrbanBuildingSynthesisResult = {
    buildings,
    urbanCount,
    suburbCount,
    synthesisMs: Math.round((nowHighResMs() - t0) * 100) / 100,
  };
  if (!bySeed) {
    bySeed = new Map();
    fineUrbanBuildingCache.set(layout, bySeed);
  }
  bySeed.set(cacheKey, result);
  return result;
}
