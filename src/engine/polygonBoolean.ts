/**
 * World Map Studio — Pure-Memory Polygon Boolean & Winding Engine (`src/engine/polygonBoolean.ts`)
 *
 * 100% pure TypeScript, zero React / DOM / Canvas / browser globals (ES2022 only).
 *
 * Coordinate & Winding Convention (screen space: +X right, +Y down):
 *   - `signedRingArea(ring) = 0.5 * sum(x_i * y_{i+1} - x_{i+1} * y_i)`
 *   - Outer rings: strictly clockwise (CW, `signedRingArea > 0`)
 *   - Hole rings:  strictly counter-clockwise (CCW, `signedRingArea < 0`)
 *   - All rings are explicitly closed (`ring[0]` equals `ring[ring.length - 1]`).
 *
 * Boolean Operations (`mergeRealmPolygons` / `subtractRealmOverlap`):
 *   - Bounding-box-disjoint exclaves are preserved losslessly (winding-normalized only).
 *   - Intersecting / touching polygons are processed primarily by an exact planar-graph
 *     vector 2D polygon boolean engine (segment intersection + snap-rounding subdivision +
 *     zero-division symbolic-perturbation side classification + rightmost-turn simple-cycle
 *     extraction + hole nesting), yielding:
 *       * 100% zero drift and exact vertex preservation outside the edit region;
 *       * Watertight shared borders (0 sq.u gap and 0 sq.u overlap);
 *       * Canonical CW outer + CCW hole output with zero proper self-intersections.
 *   - Self-intersecting raw inputs (figure-8 bowties, keyhole rings) decompose cleanly via
 *     parity scanline fill, and the local rasterizer serves only as a safety fallback if
 *     exact vector boolean encounters degenerate numerical pathology.
 */

import type { BBox, Vec2 } from '../schema/types';

export type PolygonRings = Vec2[][];

export interface PolygonBooleanOptions {
  /** Maximum grid dimension (longest side in pixels) for local raster mask (default 512). */
  maxGridDim?: number;
  /** Douglas-Peucker simplification tolerance in grid pixels (default 1.1). */
  simplifyEpsilon?: number;
  /** Minimum surviving polygon / hole area in world squared units (default 1.0). */
  minArea?: number;
  /** Bounding-box padding in world units when detecting intersecting/adjacent polygons (default 0.5). */
  bboxPad?: number;
}

const DEFAULT_MAX_GRID_DIM = 512;
const DEFAULT_SIMPLIFY_EPSILON = 1.1;
const DEFAULT_MIN_AREA = 1.0;
const DEFAULT_BBOX_PAD = 0.5;
const GRID_PAD_PX = 2;
const MIN_RING_AREA_EPS = 1e-4;
const VERTEX_DEDUPE_EPS = 1e-6;

// Screen-space pixel-grid directions (+X right, +Y down):
// 0 = East (+1, 0), 1 = South (0, +1), 2 = West (-1, 0), 3 = North (0, -1)
const DIR_DX = [1, 0, -1, 0] as const;
const DIR_DY = [0, 1, 0, -1] as const;

/* -------------------------------------------------------------------------- */
/* 1. Signed Area, Self-Intersection Detection & Winding Normalization        */
/* -------------------------------------------------------------------------- */

/**
 * Computes signed area of a ring (open or closed) in screen coordinates (+X right, +Y down).
 * Positive (> 0) for clockwise (CW) outer rings; negative (< 0) for counter-clockwise (CCW) holes.
 */
export function signedRingArea(ring: readonly Vec2[]): number {
  const n = ring.length;
  if (n < 3) return 0;
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    const a = ring[i];
    const b = ring[(i + 1) % n];
    if (
      !a ||
      !b ||
      !Number.isFinite(a[0]) ||
      !Number.isFinite(a[1]) ||
      !Number.isFinite(b[0]) ||
      !Number.isFinite(b[1])
    ) {
      return 0;
    }
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum * 0.5;
}

function orient2D(a: Vec2, b: Vec2, c: Vec2): number {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function segmentsProperlyCross(a1: Vec2, a2: Vec2, b1: Vec2, b2: Vec2): boolean {
  const eps = 1e-6;
  if (
    (Math.abs(a1[0] - b1[0]) <= eps && Math.abs(a1[1] - b1[1]) <= eps) ||
    (Math.abs(a1[0] - b2[0]) <= eps && Math.abs(a1[1] - b2[1]) <= eps) ||
    (Math.abs(a2[0] - b1[0]) <= eps && Math.abs(a2[1] - b1[1]) <= eps) ||
    (Math.abs(a2[0] - b2[0]) <= eps && Math.abs(a2[1] - b2[1]) <= eps)
  ) {
    return false;
  }

  const minAx = a1[0] < a2[0] ? a1[0] : a2[0];
  const maxAx = a1[0] > a2[0] ? a1[0] : a2[0];
  const minBx = b1[0] < b2[0] ? b1[0] : b2[0];
  const maxBx = b1[0] > b2[0] ? b1[0] : b2[0];
  if (maxAx < minBx - eps || maxBx < minAx - eps) return false;

  const minAy = a1[1] < a2[1] ? a1[1] : a2[1];
  const maxAy = a1[1] > a2[1] ? a1[1] : a2[1];
  const minBy = b1[1] < b2[1] ? b1[1] : b2[1];
  const maxBy = b1[1] > b2[1] ? b1[1] : b2[1];
  if (maxAy < minBy - eps || maxBy < minAy - eps) return false;

  const d1 = orient2D(a1, a2, b1);
  const d2 = orient2D(a1, a2, b2);
  const d3 = orient2D(b1, b2, a1);
  const d4 = orient2D(b1, b2, a2);
  return (
    ((d1 > eps && d2 < -eps) || (d1 < -eps && d2 > eps)) &&
    ((d3 > eps && d4 < -eps) || (d3 < -eps && d4 > eps))
  );
}

/**
 * Checks whether an open ring has any proper edge-to-edge self-crossing.
 * Uses an O(n log n) min-X sweep for larger rings and direct loop for small rings.
 */
function ringHasProperSelfIntersection(open: readonly Vec2[]): boolean {
  const n = open.length;
  if (n < 4) return false;

  if (n <= 48) {
    for (let i = 0; i < n; i += 1) {
      const a1 = open[i];
      const a2 = open[(i + 1) % n];
      for (let j = i + 2; j < n; j += 1) {
        if (i === 0 && j === n - 1) continue;
        const b1 = open[j];
        const b2 = open[(j + 1) % n];
        if (segmentsProperlyCross(a1, a2, b1, b2)) {
          return true;
        }
      }
    }
    return false;
  }

  const eps = 1e-6;
  const edges = new Array<{ idx: number; minX: number; maxX: number; minY: number; maxY: number }>(
    n,
  );
  for (let i = 0; i < n; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % n];
    edges[i] = {
      idx: i,
      minX: a[0] < b[0] ? a[0] : b[0],
      maxX: a[0] > b[0] ? a[0] : b[0],
      minY: a[1] < b[1] ? a[1] : b[1],
      maxY: a[1] > b[1] ? a[1] : b[1],
    };
  }
  edges.sort((u, v) => u.minX - v.minX);

  for (let i = 0; i < n; i += 1) {
    const ea = edges[i];
    const a1 = open[ea.idx];
    const a2 = open[(ea.idx + 1) % n];
    for (let j = i + 1; j < n; j += 1) {
      const eb = edges[j];
      if (eb.minX > ea.maxX + eps) break;
      if (eb.maxY < ea.minY - eps || eb.minY > ea.maxY + eps) continue;
      const diff = Math.abs(ea.idx - eb.idx);
      if (diff <= 1 || diff === n - 1) continue;
      const b1 = open[eb.idx];
      const b2 = open[(eb.idx + 1) % n];
      if (segmentsProperlyCross(a1, a2, b1, b2)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Checks whether an open ring revisits a non-adjacent vertex (e.g. a keyhole bridge or pinch loop).
 */
function ringHasDuplicateNonAdjacentVertex(open: readonly Vec2[]): boolean {
  const n = open.length;
  if (n < 4) return false;

  const eps = 1e-5;
  const order = new Array<number>(n);
  for (let i = 0; i < n; i += 1) order[i] = i;
  order.sort((a, b) => open[a][0] - open[b][0]);

  for (let i = 0; i < n; i += 1) {
    const ia = order[i];
    const pa = open[ia];
    for (let j = i + 1; j < n; j += 1) {
      const ib = order[j];
      const pb = open[ib];
      if (pb[0] - pa[0] > eps) break;
      if (Math.abs(pb[1] - pa[1]) <= eps) {
        const diff = Math.abs(ia - ib);
        if (diff >= 2 && diff <= n - 2) {
          return true;
        }
      }
    }
  }
  return false;
}

function extractCleanOpenRing(rawRing: readonly Vec2[]): Vec2[] {
  if (!Array.isArray(rawRing) || rawRing.length < 3) {
    return [];
  }

  const open: Vec2[] = [];
  for (let i = 0; i < rawRing.length; i += 1) {
    const pt = rawRing[i];
    if (!pt || !Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) {
      continue;
    }
    const prev = open[open.length - 1];
    if (
      !prev ||
      Math.abs(pt[0] - prev[0]) > VERTEX_DEDUPE_EPS ||
      Math.abs(pt[1] - prev[1]) > VERTEX_DEDUPE_EPS
    ) {
      open.push([pt[0], pt[1]]);
    }
  }

  while (open.length > 1) {
    const first = open[0];
    const last = open[open.length - 1];
    if (
      Math.abs(first[0] - last[0]) <= VERTEX_DEDUPE_EPS &&
      Math.abs(first[1] - last[1]) <= VERTEX_DEDUPE_EPS
    ) {
      open.pop();
    } else {
      break;
    }
  }

  return open.length >= 3 ? open : [];
}

function cleanAndOrientRing(
  rawRing: readonly Vec2[],
  expectClockwise: boolean,
): Vec2[] | null {
  const open = extractCleanOpenRing(rawRing);
  if (open.length < 3) {
    return null;
  }

  const area = signedRingArea(open);
  if (!Number.isFinite(area) || Math.abs(area) <= MIN_RING_AREA_EPS) {
    return null;
  }

  if ((expectClockwise && area < 0) || (!expectClockwise && area > 0)) {
    open.reverse();
  }

  open.push([open[0][0], open[0][1]]);
  return open;
}

function ringNeedsDecomposition(open: readonly Vec2[]): boolean {
  if (open.length < 4) return false;
  const area = signedRingArea(open);
  if (!Number.isFinite(area) || Math.abs(area) <= MIN_RING_AREA_EPS) {
    return true;
  }
  if (ringHasProperSelfIntersection(open)) {
    return true;
  }
  if (ringHasDuplicateNonAdjacentVertex(open)) {
    return true;
  }
  return false;
}

/**
 * Decomposes a single polygon (`[outer, ...holes]`) into one or more strictly simple,
 * non-self-intersecting, canonically wound polygons (CW outer > 0, CCW holes < 0).
 * - Simple valid rings take a 100% lossless zero-rasterization fast path.
 * - Self-intersecting rings (symmetric/asymmetric figure-8 bowties, zero-area cancellations,
 *   same-winding keyhole rings) are rasterized via parity scanline fill and vectorized into
 *   clean simple CW outer + CCW hole rings so nonzero Canvas/SVG fills render accurately.
 */
function normalizePolygonToSimplePolygons(
  polygon: readonly (readonly Vec2[])[],
  options?: PolygonBooleanOptions,
): Vec2[][][] {
  if (!Array.isArray(polygon) || polygon.length === 0) {
    return [];
  }

  const openOuter = extractCleanOpenRing(polygon[0]);
  if (openOuter.length < 3) {
    return [];
  }

  const outerBBox = ringBBox(openOuter);
  const outerBBoxArea = (outerBBox[2] - outerBBox[0]) * (outerBBox[3] - outerBBox[1]);
  if (!Number.isFinite(outerBBoxArea) || outerBBoxArea <= MIN_RING_AREA_EPS) {
    return [];
  }

  if (ringNeedsDecomposition(openOuter)) {
    const rawHoles: Vec2[][] = [];
    for (let h = 1; h < polygon.length; h += 1) {
      const oh = extractCleanOpenRing(polygon[h]);
      if (oh.length >= 3) rawHoles.push(oh);
    }
    return decomposePolygonWithParity(openOuter, rawHoles, outerBBox, options);
  }

  const outer = cleanAndOrientRing(openOuter, true);
  if (!outer) {
    return [];
  }

  const result: Vec2[][] = [outer];
  for (let h = 1; h < polygon.length; h += 1) {
    const openHole = extractCleanOpenRing(polygon[h]);
    if (openHole.length < 3) continue;
    if (ringNeedsDecomposition(openHole)) {
      const holeBBox = ringBBox(openHole);
      const holeBBoxArea = (holeBBox[2] - holeBBox[0]) * (holeBBox[3] - holeBBox[1]);
      if (!Number.isFinite(holeBBoxArea) || holeBBoxArea <= MIN_RING_AREA_EPS) continue;
      const holeLobes = decomposePolygonWithParity(openHole, [], holeBBox, options);
      for (let k = 0; k < holeLobes.length; k += 1) {
        const ccwHole = cleanAndOrientRing(holeLobes[k][0], false);
        if (ccwHole) result.push(ccwHole);
      }
    } else {
      const hole = cleanAndOrientRing(openHole, false);
      if (hole) {
        result.push(hole);
      }
    }
  }
  return [result];
}

/**
 * Normalizes a single polygon (`[outerRing, ...holeRings]`):
 * - Outer ring is strictly CW (`signedRingArea > 0`) and closed;
 * - Hole rings are strictly CCW (`signedRingArea < 0`) and closed;
 * - Self-intersecting inputs decompose safely (returning the largest simple lobe);
 * - Degenerate rings are stripped (returns `[]` if the outer ring is degenerate).
 */
export function normalizePolygonWinding(
  polygon: readonly (readonly Vec2[])[],
): Vec2[][] {
  const simplePolys = normalizePolygonToSimplePolygons(polygon);
  if (simplePolys.length === 0) {
    return [];
  }
  if (simplePolys.length === 1) {
    return simplePolys[0];
  }
  let best = simplePolys[0];
  let bestArea = Math.abs(signedRingArea(best[0]));
  for (let i = 1; i < simplePolys.length; i += 1) {
    const a = Math.abs(signedRingArea(simplePolys[i][0]));
    if (a > bestArea) {
      bestArea = a;
      best = simplePolys[i];
    }
  }
  return best;
}

/**
 * Normalizes every polygon in a MultiPolygon array, decomposing self-intersecting rings
 * into simple CW/CCW polygons and dropping any degenerate entries.
 */
export function normalizeMultiPolygonWinding(
  polygons: readonly (readonly (readonly Vec2[])[])[],
): Vec2[][][] {
  if (!Array.isArray(polygons) || polygons.length === 0) {
    return [];
  }
  const result: Vec2[][][] = [];
  for (let i = 0; i < polygons.length; i += 1) {
    const norms = normalizePolygonToSimplePolygons(polygons[i]);
    for (let k = 0; k < norms.length; k += 1) {
      result.push(norms[k]);
    }
  }
  return result;
}

/* -------------------------------------------------------------------------- */
/* 2. Bounding Boxes, Point-in-Ring & Grid Mapping                            */
/* -------------------------------------------------------------------------- */

function ringBBox(ring: readonly Vec2[]): BBox {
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
  if (!Number.isFinite(minX)) {
    return [0, 0, 0, 0];
  }
  return [minX, minY, maxX, maxY];
}

function bboxesOverlap(a: BBox, b: BBox, pad: number): boolean {
  return (
    a[0] - pad <= b[2] &&
    a[2] + pad >= b[0] &&
    a[1] - pad <= b[3] &&
    a[3] + pad >= b[1]
  );
}

function unionBBoxes(boxes: readonly BBox[]): BBox {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < boxes.length; i += 1) {
    const b = boxes[i];
    if (b[0] < minX) minX = b[0];
    if (b[1] < minY) minY = b[1];
    if (b[2] > maxX) maxX = b[2];
    if (b[3] > maxY) maxY = b[3];
  }
  if (!Number.isFinite(minX)) {
    return [0, 0, 0, 0];
  }
  return [minX, minY, maxX, maxY];
}

function pointInRing(px: number, py: number, ring: readonly Vec2[]): boolean {
  const n = ring.length;
  if (n < 3) return false;
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    const intersect =
      yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersect) {
      inside = !inside;
    }
  }
  return inside;
}

interface LocalRasterGrid {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  scaleX: number;
  scaleY: number;
  gridW: number;
  gridH: number;
  padPx: number;
}

function createLocalRasterGrid(bbox: BBox, maxGridDim: number): LocalRasterGrid | null {
  const [minX, minY, maxX, maxY] = bbox;
  const worldW = maxX - minX;
  const worldH = maxY - minY;
  if (
    !Number.isFinite(worldW) ||
    !Number.isFinite(worldH) ||
    worldW <= 1e-6 ||
    worldH <= 1e-6
  ) {
    return null;
  }

  const safeMaxDim = Math.max(16, Math.min(2048, Math.round(maxGridDim)));
  const padPx = GRID_PAD_PX;
  const innerMax = Math.max(8, safeMaxDim - padPx * 2);
  const maxSpan = Math.max(worldW, worldH);
  const baseScale = innerMax / maxSpan;

  const innerW = Math.max(4, Math.min(innerMax, Math.round(worldW * baseScale)));
  const innerH = Math.max(4, Math.min(innerMax, Math.round(worldH * baseScale)));

  return {
    minX,
    minY,
    maxX,
    maxY,
    scaleX: innerW / worldW,
    scaleY: innerH / worldH,
    gridW: innerW + padPx * 2,
    gridH: innerH + padPx * 2,
    padPx,
  };
}

/* -------------------------------------------------------------------------- */
/* 3. Pure-Memory Exact Half-Open Nonzero Scanline Rasterizer                 */
/* -------------------------------------------------------------------------- */

interface ScanEdge {
  x0: number;
  y0: number;
  minY: number;
  maxY: number;
  dir: number;
  invSlope: number;
}

interface BuiltRingEdges {
  edges: ScanEdge[];
  minPy: number;
  maxPy: number;
}

function buildRingScanEdges(
  ring: readonly Vec2[],
  grid: LocalRasterGrid,
): BuiltRingEdges | null {
  const n = ring.length;
  if (n < 3) return null;

  const { minX, minY, scaleX, scaleY, padPx, gridH } = grid;
  const edges: ScanEdge[] = [];
  let minYVal = Infinity;
  let maxYVal = -Infinity;

  for (let i = 0; i < n; i += 1) {
    const a = ring[i];
    const b = ring[(i + 1) % n];
    const x0 = padPx + (a[0] - minX) * scaleX;
    const y0 = padPx + (a[1] - minY) * scaleY;
    const x1 = padPx + (b[0] - minX) * scaleX;
    const y1 = padPx + (b[1] - minY) * scaleY;

    const dy = y1 - y0;
    if (Math.abs(dy) <= 1e-12) continue;

    const eMinY = y0 < y1 ? y0 : y1;
    const eMaxY = y0 < y1 ? y1 : y0;
    if (eMinY < minYVal) minYVal = eMinY;
    if (eMaxY > maxYVal) maxYVal = eMaxY;

    edges.push({
      x0,
      y0,
      minY: eMinY,
      maxY: eMaxY,
      dir: dy > 0 ? 1 : -1,
      invSlope: (x1 - x0) / dy,
    });
  }

  if (edges.length < 2) return null;

  const minPy = Math.max(0, Math.floor(minYVal - 0.5));
  const maxPy = Math.min(gridH - 1, Math.ceil(maxYVal - 0.5));
  if (minPy > maxPy) return null;

  return { edges, minPy, maxPy };
}

function scanlineFillRingRow(
  edges: readonly ScanEdge[],
  y: number,
  gridW: number,
  rowBuf: Uint8Array,
  fillValue: 0 | 1,
  crossX: Float64Array,
  crossDir: Int8Array,
): { minPx: number; maxPx: number } {
  let count = 0;
  for (let i = 0; i < edges.length; i += 1) {
    const e = edges[i];
    if (e.minY <= y && e.maxY > y) {
      crossX[count] = e.x0 + (y - e.y0) * e.invSlope;
      crossDir[count] = e.dir;
      count += 1;
    }
  }

  if (count < 2) {
    return { minPx: gridW, maxPx: 0 };
  }

  // In-place insertion sort (zero heap allocation; typically 2..8 crossings per scanline)
  for (let i = 1; i < count; i += 1) {
    const x = crossX[i];
    const d = crossDir[i];
    let j = i - 1;
    while (j >= 0 && crossX[j] > x) {
      crossX[j + 1] = crossX[j];
      crossDir[j + 1] = crossDir[j];
      j -= 1;
    }
    crossX[j + 1] = x;
    crossDir[j + 1] = d;
  }

  let winding = 0;
  let spanStart = 0;
  let minPx = gridW;
  let maxPx = 0;

  for (let k = 0; k < count; k += 1) {
    const prev = winding;
    winding += crossDir[k];
    if (prev === 0 && winding !== 0) {
      spanStart = crossX[k];
    } else if (prev !== 0 && winding === 0) {
      const spanEnd = crossX[k];
      let px0 = Math.ceil(spanStart - 0.5);
      let px1 = Math.ceil(spanEnd - 0.5);
      if (px0 < 0) px0 = 0;
      if (px1 > gridW) px1 = gridW;
      if (px0 < px1) {
        if (px0 < minPx) minPx = px0;
        if (px1 > maxPx) maxPx = px1;
        for (let px = px0; px < px1; px += 1) {
          rowBuf[px] = fillValue;
        }
      }
    }
  }

  return { minPx, maxPx };
}

function scanlineFillRingRowParity(
  edges: readonly ScanEdge[],
  y: number,
  gridW: number,
  rowBuf: Uint8Array,
  fillValue: 0 | 1,
  crossX: Float64Array,
): { minPx: number; maxPx: number } {
  let count = 0;
  for (let i = 0; i < edges.length; i += 1) {
    const e = edges[i];
    if (e.minY <= y && e.maxY > y) {
      crossX[count] = e.x0 + (y - e.y0) * e.invSlope;
      count += 1;
    }
  }

  if (count < 2) {
    return { minPx: gridW, maxPx: 0 };
  }

  for (let i = 1; i < count; i += 1) {
    const x = crossX[i];
    let j = i - 1;
    while (j >= 0 && crossX[j] > x) {
      crossX[j + 1] = crossX[j];
      j -= 1;
    }
    crossX[j + 1] = x;
  }

  let minPx = gridW;
  let maxPx = 0;

  for (let k = 0; k + 1 < count; k += 2) {
    let px0 = Math.ceil(crossX[k] - 0.5);
    let px1 = Math.ceil(crossX[k + 1] - 0.5);
    if (px0 < 0) px0 = 0;
    if (px1 > gridW) px1 = gridW;
    if (px0 < px1) {
      if (px0 < minPx) minPx = px0;
      if (px1 > maxPx) maxPx = px1;
      for (let px = px0; px < px1; px += 1) {
        rowBuf[px] = fillValue;
      }
    }
  }

  return { minPx, maxPx };
}

/**
 * Rasterizes a self-intersecting / zero-area-cancelled / keyhole polygon onto a tight
 * local raster grid using parity scanline fill and vectorizes clean simple CW outer rings
 * with CCW inner holes (never emitting raw self-intersections).
 */
function decomposePolygonWithParity(
  openOuter: readonly Vec2[],
  openHoles: readonly (readonly Vec2[])[],
  bbox: BBox,
  options?: PolygonBooleanOptions,
): Vec2[][][] {
  const maxGridDim = Number.isFinite(options?.maxGridDim)
    ? options!.maxGridDim!
    : DEFAULT_MAX_GRID_DIM;
  const simplifyEpsilon = Math.max(
    0,
    Number.isFinite(options?.simplifyEpsilon)
      ? options!.simplifyEpsilon!
      : DEFAULT_SIMPLIFY_EPSILON,
  );

  const grid = createLocalRasterGrid(bbox, maxGridDim);
  if (!grid) return [];

  const outerBuilt = buildRingScanEdges(openOuter, grid);
  if (!outerBuilt) return [];

  const holeBuiltList: BuiltRingEdges[] = [];
  let maxEdgeCount = outerBuilt.edges.length;
  for (let h = 0; h < openHoles.length; h += 1) {
    const hb = buildRingScanEdges(openHoles[h], grid);
    if (hb) {
      holeBuiltList.push(hb);
      if (hb.edges.length > maxEdgeCount) {
        maxEdgeCount = hb.edges.length;
      }
    }
  }

  const { gridW, gridH } = grid;
  const mask = new Uint8Array(gridW * gridH);
  const rowBuf = new Uint8Array(gridW);
  const crossX = new Float64Array(Math.max(8, maxEdgeCount));

  for (let py = outerBuilt.minPy; py <= outerBuilt.maxPy; py += 1) {
    const y = py + 0.5;
    const span = scanlineFillRingRowParity(
      outerBuilt.edges,
      y,
      gridW,
      rowBuf,
      1,
      crossX,
    );
    if (span.minPx >= span.maxPx) continue;

    for (let h = 0; h < holeBuiltList.length; h += 1) {
      const hb = holeBuiltList[h];
      if (py >= hb.minPy && py <= hb.maxPy) {
        scanlineFillRingRowParity(hb.edges, y, gridW, rowBuf, 0, crossX);
      }
    }

    const rowOff = py * gridW;
    for (let px = span.minPx; px < span.maxPx; px += 1) {
      if (rowBuf[px] !== 0) {
        mask[rowOff + px] = 1;
        rowBuf[px] = 0;
      }
    }
  }

  const bboxArea = (bbox[2] - bbox[0]) * (bbox[3] - bbox[1]);
  const explicitMinArea =
    options?.minArea !== undefined && Number.isFinite(options.minArea)
      ? Math.max(0, options.minArea)
      : undefined;
  const autoMinArea =
    explicitMinArea ??
    Math.max(MIN_RING_AREA_EPS, Math.min(DEFAULT_MIN_AREA, bboxArea * 1e-4));

  return extractPolygonsFromMask(
    mask,
    grid,
    simplifyEpsilon,
    autoMinArea,
    autoMinArea,
  );
}

/**
 * Rasterizes one polygon (`[outer, ...holes]`) into `targetMask` via bitwise OR.
 * Outer ring is filled via nonzero winding; every hole is cut out from the per-row scratch
 * buffer before OR-ing into `targetMask`. Returns `true` if any written pixel collided with
 * an already-set pixel in `targetMask`.
 */
function rasterizePolygonIntoMask(
  polygon: readonly (readonly Vec2[])[],
  grid: LocalRasterGrid,
  targetMask: Uint8Array,
  rowBuf: Uint8Array,
): boolean {
  if (polygon.length === 0) return false;

  const outerBuilt = buildRingScanEdges(polygon[0], grid);
  if (!outerBuilt) return false;

  const holeBuiltList: BuiltRingEdges[] = [];
  let maxEdgeCount = outerBuilt.edges.length;
  for (let h = 1; h < polygon.length; h += 1) {
    const hb = buildRingScanEdges(polygon[h], grid);
    if (hb) {
      holeBuiltList.push(hb);
      if (hb.edges.length > maxEdgeCount) {
        maxEdgeCount = hb.edges.length;
      }
    }
  }

  const crossX = new Float64Array(Math.max(8, maxEdgeCount));
  const crossDir = new Int8Array(Math.max(8, maxEdgeCount));
  const { gridW } = grid;
  let overlappedExisting = false;

  for (let py = outerBuilt.minPy; py <= outerBuilt.maxPy; py += 1) {
    const y = py + 0.5;
    const span = scanlineFillRingRow(
      outerBuilt.edges,
      y,
      gridW,
      rowBuf,
      1,
      crossX,
      crossDir,
    );

    if (span.minPx >= span.maxPx) continue;

    for (let h = 0; h < holeBuiltList.length; h += 1) {
      const hb = holeBuiltList[h];
      if (py >= hb.minPy && py <= hb.maxPy) {
        scanlineFillRingRow(hb.edges, y, gridW, rowBuf, 0, crossX, crossDir);
      }
    }

    const rowOff = py * gridW;
    for (let px = span.minPx; px < span.maxPx; px += 1) {
      const v = rowBuf[px];
      if (v !== 0) {
        const idx = rowOff + px;
        if (targetMask[idx] !== 0) {
          overlappedExisting = true;
        }
        targetMask[idx] = 1;
        rowBuf[px] = 0;
      }
    }
  }

  return overlappedExisting;
}

/* -------------------------------------------------------------------------- */
/* 4. Closed-Ring Iterative Douglas-Peucker Simplification                    */
/* -------------------------------------------------------------------------- */

function pointToSegmentDistSq(p: Vec2, a: Vec2, b: Vec2): number {
  const vx = b[0] - a[0];
  const vy = b[1] - a[1];
  const wx = p[0] - a[0];
  const wy = p[1] - a[1];
  const lenSq = vx * vx + vy * vy;
  if (lenSq <= 1e-12) {
    return wx * wx + wy * wy;
  }
  let t = (wx * vx + wy * vy) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const dx = p[0] - (a[0] + t * vx);
  const dy = p[1] - (a[1] + t * vy);
  return dx * dx + dy * dy;
}

function simplifyOpenDouglasPeucker(
  points: readonly Vec2[],
  epsilon: number,
): Vec2[] {
  const n = points.length;
  if (n <= 2 || epsilon <= 0) {
    return points.map((pt): Vec2 => [pt[0], pt[1]]);
  }

  const epsSq = epsilon * epsilon;
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;

  const stack: number[] = [0, n - 1];
  while (stack.length >= 2) {
    const end = stack.pop()!;
    const start = stack.pop()!;
    if (end - start <= 1) continue;

    const a = points[start];
    const b = points[end];
    let maxDistSq = -1;
    let splitIdx = -1;

    for (let i = start + 1; i < end; i += 1) {
      const d2 = pointToSegmentDistSq(points[i], a, b);
      if (d2 > maxDistSq) {
        maxDistSq = d2;
        splitIdx = i;
      }
    }

    if (splitIdx >= 0 && maxDistSq > epsSq) {
      keep[splitIdx] = 1;
      stack.push(start, splitIdx, splitIdx, end);
    }
  }

  const out: Vec2[] = [];
  for (let i = 0; i < n; i += 1) {
    if (keep[i] === 1) {
      out.push([points[i][0], points[i][1]]);
    }
  }
  return out;
}

function simplifyClosedRing(openRing: readonly Vec2[], epsilon: number): Vec2[] {
  const n = openRing.length;
  if (n <= 3 || epsilon <= 0) {
    return openRing.map((pt): Vec2 => [pt[0], pt[1]]);
  }

  const origArea = signedRingArea(openRing);
  const origSign = origArea >= 0 ? 1 : -1;

  // Deterministic antipodal anchor pair (min X / min Y, then farthest vertex from anchor A)
  let idxA = 0;
  for (let i = 1; i < n; i += 1) {
    const p = openRing[i];
    const best = openRing[idxA];
    if (p[0] < best[0] || (p[0] === best[0] && p[1] < best[1])) {
      idxA = i;
    }
  }

  let idxB = (idxA + 1) % n;
  let maxDistSq = -1;
  const ptA = openRing[idxA];
  for (let i = 0; i < n; i += 1) {
    if (i === idxA) continue;
    const dx = openRing[i][0] - ptA[0];
    const dy = openRing[i][1] - ptA[1];
    const d2 = dx * dx + dy * dy;
    if (d2 > maxDistSq) {
      maxDistSq = d2;
      idxB = i;
    }
  }

  const chain1: Vec2[] = [];
  for (let i = idxA; ; i = (i + 1) % n) {
    chain1.push(openRing[i]);
    if (i === idxB) break;
  }

  const chain2: Vec2[] = [];
  for (let i = idxB; ; i = (i + 1) % n) {
    chain2.push(openRing[i]);
    if (i === idxA) break;
  }

  const attempt = (eps: number): Vec2[] | null => {
    const simp1 = simplifyOpenDouglasPeucker(chain1, eps);
    const simp2 = simplifyOpenDouglasPeucker(chain2, eps);
    const merged: Vec2[] = [];
    for (let i = 0; i < simp1.length - 1; i += 1) {
      merged.push(simp1[i]);
    }
    for (let i = 0; i < simp2.length - 1; i += 1) {
      merged.push(simp2[i]);
    }
    if (merged.length < 3) return null;
    const simpArea = signedRingArea(merged);
    if (Math.abs(simpArea) <= 1e-6 || (simpArea >= 0 ? 1 : -1) !== origSign) {
      return null;
    }
    if (ringHasProperSelfIntersection(merged)) {
      return null;
    }
    return merged;
  };

  return (
    attempt(epsilon) ??
    attempt(epsilon * 0.5) ??
    attempt(epsilon * 0.25) ??
    openRing.map((pt): Vec2 => [pt[0], pt[1]])
  );
}

/* -------------------------------------------------------------------------- */
/* 5. Multi-Contour Extraction (Outer CW + Hole CCW + Nesting)                */
/* -------------------------------------------------------------------------- */

interface RawOuterLoop {
  ring: Vec2[];
  areaPx: number;
  bbox: BBox;
  holes: Vec2[][];
}

interface RawHoleLoop {
  ring: Vec2[];
  probe: Vec2;
}

function gridRingToWorld(ring: readonly Vec2[], grid: LocalRasterGrid): Vec2[] {
  const { minX, minY, maxX, maxY, scaleX, scaleY, padPx } = grid;
  const invScaleX = 1 / scaleX;
  const invScaleY = 1 / scaleY;
  const out: Vec2[] = new Array(ring.length);
  for (let i = 0; i < ring.length; i += 1) {
    let wx = minX + (ring[i][0] - padPx) * invScaleX;
    let wy = minY + (ring[i][1] - padPx) * invScaleY;
    if (wx < minX) wx = minX;
    else if (wx > maxX) wx = maxX;
    if (wy < minY) wy = minY;
    else if (wy > maxY) wy = maxY;
    out[i] = [wx, wy];
  }
  return out;
}

/**
 * Extracts all outer rings (CW) and interior hole rings (CCW) from a binary raster mask,
 * attaches every hole to its smallest enclosing outer ring using an exact half-integer
 * interior empty-pixel probe, simplifies each ring via Douglas-Peucker, converts back
 * to world coordinates, and filters polygons/holes below `minArea`.
 */
function extractPolygonsFromMask(
  mask: Uint8Array,
  grid: LocalRasterGrid,
  simplifyEpsilon: number,
  minOuterArea: number,
  minHoleArea: number,
): Vec2[][][] {
  const { gridW, gridH } = grid;

  let minPxX = gridW;
  let maxPxX = -1;
  let minPxY = gridH;
  let maxPxY = -1;
  let pixelCount = 0;

  for (let y = 0; y < gridH; y += 1) {
    const rowOff = y * gridW;
    for (let x = 0; x < gridW; x += 1) {
      if (mask[rowOff + x] !== 0) {
        pixelCount += 1;
        if (x < minPxX) minPxX = x;
        if (x > maxPxX) maxPxX = x;
        if (y < minPxY) minPxY = y;
        if (y > maxPxY) maxPxY = y;
      }
    }
  }

  if (pixelCount === 0 || maxPxX < minPxX || maxPxY < minPxY) {
    return [];
  }

  const boxW = maxPxX - minPxX + 1;
  const boxH = maxPxY - minPxY + 1;
  const stride = boxW + 1;
  const outMask = new Uint8Array(stride * (boxH + 1));

  // Emit directed boundary edges keeping filled interior strictly on the RIGHT
  // (CW positive area for outer contours, CCW negative area for interior holes).
  for (let y = minPxY; y <= maxPxY; y += 1) {
    const rowOff = y * gridW;
    const ly = y - minPxY;
    for (let x = minPxX; x <= maxPxX; x += 1) {
      if (mask[rowOff + x] === 0) continue;
      const lx = x - minPxX;

      if (y === 0 || mask[rowOff - gridW + x] === 0) {
        outMask[ly * stride + lx] |= 1 << 0; // Top edge -> East
      }
      if (x === gridW - 1 || mask[rowOff + x + 1] === 0) {
        outMask[ly * stride + (lx + 1)] |= 1 << 1; // Right edge -> South
      }
      if (y === gridH - 1 || mask[rowOff + gridW + x] === 0) {
        outMask[(ly + 1) * stride + (lx + 1)] |= 1 << 2; // Bottom edge -> West
      }
      if (x === 0 || mask[rowOff + x - 1] === 0) {
        outMask[(ly + 1) * stride + lx] |= 1 << 3; // Left edge -> North
      }
    }
  }

  const outers: RawOuterLoop[] = [];
  const holes: RawHoleLoop[] = [];
  const maxSteps = pixelCount * 4 + 16;

  for (let sy = 0; sy <= boxH; sy += 1) {
    const rowBase = sy * stride;
    for (let sx = 0; sx <= boxW; sx += 1) {
      const startVid = rowBase + sx;
      while (outMask[startVid] !== 0) {
        let firstDir = 0;
        const startBits = outMask[startVid];
        while (firstDir < 4 && (startBits & (1 << firstDir)) === 0) {
          firstDir += 1;
        }
        if (firstDir >= 4) break;

        outMask[startVid] &= ~(1 << firstDir);

        const startWorldX = sx + minPxX;
        const startWorldY = sy + minPxY;
        const ring: Vec2[] = [[startWorldX, startWorldY]];
        let cx = sx + DIR_DX[firstDir];
        let cy = sy + DIR_DY[firstDir];
        let prevDir = firstDir;
        let steps = 1;

        while (steps < maxSteps) {
          const vid = cy * stride + cx;
          let available = outMask[vid];
          const atStart = cx === sx && cy === sy;
          if (atStart) {
            available |= 1 << firstDir;
          }

          // Left-turn disambiguation: left -> straight -> right -> back
          const dLeft = (prevDir + 3) & 3;
          const dStraight = prevDir;
          const dRight = (prevDir + 1) & 3;
          const dBack = (prevDir + 2) & 3;

          let nextDir = -1;
          if ((available & (1 << dLeft)) !== 0) nextDir = dLeft;
          else if ((available & (1 << dStraight)) !== 0) nextDir = dStraight;
          else if ((available & (1 << dRight)) !== 0) nextDir = dRight;
          else if ((available & (1 << dBack)) !== 0) nextDir = dBack;

          if (nextDir < 0) break;

          if (atStart && nextDir === firstDir) {
            if (prevDir === firstDir && ring.length > 3) {
              ring.shift();
            }
            break;
          }

          outMask[vid] &= ~(1 << nextDir);
          if (nextDir !== prevDir) {
            ring.push([cx + minPxX, cy + minPxY]);
          }
          cx += DIR_DX[nextDir];
          cy += DIR_DY[nextDir];
          prevDir = nextDir;
          steps += 1;
        }

        if (ring.length < 3) continue;
        const areaPx = signedRingArea(ring);
        if (areaPx > 1e-6) {
          outers.push({
            ring,
            areaPx,
            bbox: ringBBox(ring),
            holes: [],
          });
        } else if (areaPx < -1e-6) {
          // Exact half-integer center of the empty pixel immediately to the LEFT of the first edge
          const dx = DIR_DX[firstDir];
          const dy = DIR_DY[firstDir];
          const probe: Vec2 = [
            startWorldX + 0.5 * dx + 0.5 * dy,
            startWorldY + 0.5 * dy - 0.5 * dx,
          ];
          holes.push({ ring, probe });
        }
      }
    }
  }

  if (outers.length === 0) {
    return [];
  }

  // Sort outers descending by area; assign each hole to the smallest enclosing outer ring
  outers.sort((a, b) => b.areaPx - a.areaPx);

  for (let h = 0; h < holes.length; h += 1) {
    const hole = holes[h];
    const [px, py] = hole.probe;
    let bestOuterIdx = -1;
    let bestOuterArea = Infinity;

    for (let o = 0; o < outers.length; o += 1) {
      const outer = outers[o];
      if (outer.areaPx >= bestOuterArea) continue;
      const ob = outer.bbox;
      if (px < ob[0] || px > ob[2] || py < ob[1] || py > ob[3]) continue;
      if (pointInRing(px, py, outer.ring)) {
        bestOuterArea = outer.areaPx;
        bestOuterIdx = o;
      }
    }

    if (bestOuterIdx >= 0) {
      outers[bestOuterIdx].holes.push(hole.ring);
    }
  }

  // Simplify, unproject to world coordinates, enforce CW/CCW winding, and filter by area
  const polygons: Vec2[][][] = [];
  for (let o = 0; o < outers.length; o += 1) {
    const item = outers[o];
    const simpOuterPx = simplifyClosedRing(item.ring, simplifyEpsilon);
    const worldOuter = gridRingToWorld(simpOuterPx, grid);
    const normOuter = cleanAndOrientRing(worldOuter, true);
    if (!normOuter) continue;

    const outerWorldArea = signedRingArea(normOuter);
    if (outerWorldArea < minOuterArea) continue;

    const rings: Vec2[][] = [normOuter];
    let holesAreaSum = 0;

    for (let h = 0; h < item.holes.length; h += 1) {
      const simpHolePx = simplifyClosedRing(item.holes[h], simplifyEpsilon);
      const worldHole = gridRingToWorld(simpHolePx, grid);
      const normHole = cleanAndOrientRing(worldHole, false);
      if (!normHole) continue;
      const holeWorldArea = Math.abs(signedRingArea(normHole));
      if (holeWorldArea < minHoleArea) continue;
      rings.push(normHole);
      holesAreaSum += holeWorldArea;
    }

    const netArea = outerWorldArea - holesAreaSum;
    if (netArea < minOuterArea) continue;

    polygons.push(rings);
  }

  return polygons;
}

/* -------------------------------------------------------------------------- */
/* 5.5 Exact Planar-Graph Vector 2D Polygon Boolean Engine                    */
/* -------------------------------------------------------------------------- */

const VEC_SNAP_EPS = 1e-6;
const VEC_SNAP_EPS_SQ = VEC_SNAP_EPS * VEC_SNAP_EPS;
const VEC_HASH_CELL = 1e-4;
const VEC_COVER_EPS_SQ = (VEC_SNAP_EPS * 2) * (VEC_SNAP_EPS * 2);
const TWO_PI = Math.PI * 2;

interface IndexedRing {
  open: Vec2[];
  bbox: BBox;
}

interface IndexedPoly {
  outer: IndexedRing;
  holes: IndexedRing[];
  bbox: BBox;
}

interface PlanSegment {
  ringId: number;
  polyIndex: number;
  setId: 0 | 1;
  v0: number;
  v1: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  splits: Array<{ t: number; vid: number }>;
}

class SnapVertexTable {
  public readonly coords: Vec2[] = [];
  private readonly buckets = new Map<string, number[]>();

  public getOrAdd(x: number, y: number): number {
    const gx = Math.floor(x / VEC_HASH_CELL);
    const gy = Math.floor(y / VEC_HASH_CELL);
    let bestVid = -1;
    let bestD2 = VEC_SNAP_EPS_SQ;

    for (let dy = -1; dy <= 1; dy += 1) {
      for (let dx = -1; dx <= 1; dx += 1) {
        const list = this.buckets.get(`${gx + dx},${gy + dy}`);
        if (!list) continue;
        for (let i = 0; i < list.length; i += 1) {
          const vid = list[i];
          const pt = this.coords[vid];
          const ddx = pt[0] - x;
          const ddy = pt[1] - y;
          const d2 = ddx * ddx + ddy * ddy;
          if (d2 <= bestD2) {
            bestD2 = d2;
            bestVid = vid;
          }
        }
      }
    }

    if (bestVid >= 0) {
      return bestVid;
    }

    const vid = this.coords.length;
    this.coords.push([x, y]);
    const key = `${gx},${gy}`;
    const bucket = this.buckets.get(key);
    if (bucket) {
      bucket.push(vid);
    } else {
      this.buckets.set(key, [vid]);
    }
    return vid;
  }
}

function pointInBBoxPadded(x: number, y: number, b: BBox, pad: number): boolean {
  return (
    x >= b[0] - pad &&
    x <= b[2] + pad &&
    y >= b[1] - pad &&
    y <= b[3] + pad
  );
}

/**
 * Exact zero-division symbolic-perturbation point-in-ring test for an infinitesimal
 * probe `M' = M + 0^+ * (nx, ny)` anchored at midpoint `M = (mx, my)` of atomic
 * segment `(P, Q)` (which has no interior intersections with any non-coincident edge).
 */
function pointInRingInfinitesimal(
  p: Vec2,
  q: Vec2,
  mx: number,
  my: number,
  nx: number,
  ny: number,
  ring: IndexedRing,
): boolean {
  const b = ring.bbox;
  if (
    mx < b[0] - VEC_SNAP_EPS * 2 ||
    mx > b[2] + VEC_SNAP_EPS * 2 ||
    my < b[1] - VEC_SNAP_EPS * 2 ||
    my > b[3] + VEC_SNAP_EPS * 2
  ) {
    return false;
  }

  const open = ring.open;
  const n = open.length;
  const useNonStrictY = ny < 0;
  let inside = false;

  for (let i = 0, j = n - 1; i < n; j = i++) {
    const a = open[j];
    const c = open[i];
    const ay = a[1];
    const cy = c[1];

    const straddles = useNonStrictY
      ? (ay >= my) !== (cy >= my)
      : (ay > my) !== (cy > my);
    if (!straddles) continue;

    const ax = a[0];
    const cx = c[0];
    const ex = cx - ax;
    const ey = cy - ay;
    const cross = ex * (my - ay) - ey * (mx - ax);

    const isCovered =
      pointToSegmentDistSq(p, a, c) <= VEC_COVER_EPS_SQ &&
      pointToSegmentDistSq(q, a, c) <= VEC_COVER_EPS_SQ;

    let crosses: boolean;
    if (isCovered || Math.abs(cross) <= 1e-12) {
      const deriv = ex * ny - ey * nx;
      crosses = ey > 0 ? deriv > 0 : deriv < 0;
    } else {
      crosses = ey > 0 ? cross > 0 : cross < 0;
    }

    if (crosses) {
      inside = !inside;
    }
  }

  return inside;
}

function pointInPolyInfinitesimal(
  p: Vec2,
  q: Vec2,
  mx: number,
  my: number,
  nx: number,
  ny: number,
  poly: IndexedPoly,
): boolean {
  if (!pointInRingInfinitesimal(p, q, mx, my, nx, ny, poly.outer)) {
    return false;
  }
  for (let h = 0; h < poly.holes.length; h += 1) {
    if (pointInRingInfinitesimal(p, q, mx, my, nx, ny, poly.holes[h])) {
      return false;
    }
  }
  return true;
}

function pointInPolySetInfinitesimal(
  p: Vec2,
  q: Vec2,
  mx: number,
  my: number,
  nx: number,
  ny: number,
  polys: readonly IndexedPoly[],
): boolean {
  for (let i = 0; i < polys.length; i += 1) {
    if (pointInPolyInfinitesimal(p, q, mx, my, nx, ny, polys[i])) {
      return true;
    }
  }
  return false;
}

function buildIndexedPolys(polys: readonly Vec2[][][]): IndexedPoly[] {
  const out: IndexedPoly[] = [];
  for (let p = 0; p < polys.length; p += 1) {
    const poly = polys[p];
    if (poly.length === 0) continue;
    const outerOpen = extractCleanOpenRing(poly[0]);
    if (outerOpen.length < 3) continue;
    const outerBBox = ringBBox(outerOpen);
    const holes: IndexedRing[] = [];
    for (let h = 1; h < poly.length; h += 1) {
      const hOpen = extractCleanOpenRing(poly[h]);
      if (hOpen.length >= 3) {
        holes.push({ open: hOpen, bbox: ringBBox(hOpen) });
      }
    }
    out.push({
      outer: { open: outerOpen, bbox: outerBBox },
      holes,
      bbox: outerBBox,
    });
  }
  return out;
}

function addSegmentSplit(seg: PlanSegment, vid: number, vx: number, vy: number): void {
  if (vid === seg.v0 || vid === seg.v1) return;
  const dx = seg.x1 - seg.x0;
  const dy = seg.y1 - seg.y0;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-18) return;
  const t = ((vx - seg.x0) * dx + (vy - seg.y0) * dy) / lenSq;
  if (t <= 1e-12 || t >= 1 - 1e-12) return;
  for (let i = 0; i < seg.splits.length; i += 1) {
    if (seg.splits[i].vid === vid) return;
  }
  seg.splits.push({ t, vid });
}

function removeCollinearInEditWindow(
  open: readonly Vec2[],
  editBBox: BBox,
): Vec2[] {
  const n = open.length;
  if (n <= 3) return open.map((p): Vec2 => [p[0], p[1]]);

  const pad = 1e-4;
  const pts: Vec2[] = open.map((p): Vec2 => [p[0], p[1]]);
  let changed = true;

  while (changed && pts.length > 3) {
    changed = false;
    const nextPts: Vec2[] = [];
    const len = pts.length;
    for (let i = 0; i < len; i += 1) {
      const prev = pts[(i - 1 + len) % len];
      const curr = pts[i];
      const next = pts[(i + 1) % len];

      // NEVER touch or remove any vertex strictly outside the active edit window!
      if (!pointInBBoxPadded(curr[0], curr[1], editBBox, pad)) {
        nextPts.push(curr);
        continue;
      }

      const d2 = pointToSegmentDistSq(curr, prev, next);
      if (d2 <= 1e-10) {
        const dot =
          (curr[0] - prev[0]) * (next[0] - curr[0]) +
          (curr[1] - prev[1]) * (next[1] - curr[1]);
        if (dot >= -1e-10) {
          changed = true;
          continue;
        }
      }
      nextPts.push(curr);
    }
    if (nextPts.length < 3) break;
    pts.length = 0;
    for (let i = 0; i < nextPts.length; i += 1) {
      pts.push(nextPts[i]);
    }
  }

  return pts;
}

/**
 * Exact planar-graph vector 2D boolean (`union`: `A ∪ B`, `difference`: `A \ B`)
 * operating directly on normalized simple MultiPolygons `[outerCW, ...holesCCW]`.
 *
 * Guarantees:
 * - Zero coordinate drift and 100% vertex preservation outside the active edit region;
 * - Exact shared-border vertices for watertight neighbor union + subtraction;
 * - Returns `null` ONLY if an unexpected topological/numerical validation fails,
 *   allowing the caller to fall back cleanly to the local rasterizer.
 */
export function exactVectorBooleanPolygons(
  subjectPolys: readonly Vec2[][][],
  clipPolys: readonly Vec2[][][],
  op: 'union' | 'difference',
  minOuterArea: number,
  minHoleArea: number,
): Vec2[][][] | null {
  const subjectEntries = buildIndexedPolys(subjectPolys);
  const clipEntries = buildIndexedPolys(clipPolys);

  if (subjectEntries.length === 0) {
    return op === 'union' ? clipPolys.map((p) => p.map((r) => r.map((pt): Vec2 => [pt[0], pt[1]]))) : [];
  }
  if (clipEntries.length === 0) {
    return subjectPolys.map((p) => p.map((r) => r.map((pt): Vec2 => [pt[0], pt[1]])));
  }

  const clipUnionBBox = unionBBoxes(clipEntries.map((p) => p.bbox));

  // Register all original vertices: subject FIRST so untouched subject coordinates are preserved bit-for-bit
  const vtable = new SnapVertexTable();
  const segments: PlanSegment[] = [];
  let nextRingId = 0;

  const registerPolySet = (entries: readonly IndexedPoly[], setId: 0 | 1): void => {
    for (let pi = 0; pi < entries.length; pi += 1) {
      const poly = entries[pi];
      const allRings: IndexedRing[] = [poly.outer, ...poly.holes];
      for (let ri = 0; ri < allRings.length; ri += 1) {
        const ring = allRings[ri];
        const ringId = nextRingId++;
        const open = ring.open;
        const n = open.length;
        const vids = new Array<number>(n);
        for (let k = 0; k < n; k += 1) {
          vids[k] = vtable.getOrAdd(open[k][0], open[k][1]);
        }
        for (let k = 0; k < n; k += 1) {
          const v0 = vids[k];
          const v1 = vids[(k + 1) % n];
          if (v0 === v1) continue;
          const p0 = vtable.coords[v0];
          const p1 = vtable.coords[v1];
          segments.push({
            ringId,
            polyIndex: pi,
            setId,
            v0,
            v1,
            x0: p0[0],
            y0: p0[1],
            x1: p1[0],
            y1: p1[1],
            minX: p0[0] < p1[0] ? p0[0] : p1[0],
            maxX: p0[0] > p1[0] ? p0[0] : p1[0],
            minY: p0[1] < p1[1] ? p0[1] : p1[1],
            maxY: p0[1] > p1[1] ? p0[1] : p1[1],
            splits: [],
          });
        }
      }
    }
  };

  registerPolySet(subjectEntries, 0);
  registerPolySet(clipEntries, 1);

  const segCount = segments.length;
  if (segCount === 0) return [];

  // Pass 1: X-sorted sweep segment-segment intersection & collinear endpoint splitting
  const order = new Array<number>(segCount);
  for (let i = 0; i < segCount; i += 1) order[i] = i;
  order.sort((a, b) => segments[a].minX - segments[b].minX);

  for (let i = 0; i < segCount; i += 1) {
    const ea = segments[order[i]];
    const rx = ea.x1 - ea.x0;
    const ry = ea.y1 - ea.y0;
    const lenRSq = rx * rx + ry * ry;
    if (lenRSq <= 1e-18) continue;
    const lenR = Math.sqrt(lenRSq);
    const tEps = VEC_SNAP_EPS / Math.max(lenR, 1e-9);

    for (let j = i + 1; j < segCount; j += 1) {
      const eb = segments[order[j]];
      if (eb.minX > ea.maxX + VEC_SNAP_EPS) break;
      if (eb.maxY < ea.minY - VEC_SNAP_EPS || eb.minY > ea.maxY + VEC_SNAP_EPS) continue;

      if (
        ea.ringId === eb.ringId &&
        (ea.v0 === eb.v0 || ea.v0 === eb.v1 || ea.v1 === eb.v0 || ea.v1 === eb.v1)
      ) {
        continue;
      }

      const sx = eb.x1 - eb.x0;
      const sy = eb.y1 - eb.y0;
      const lenSSq = sx * sx + sy * sy;
      if (lenSSq <= 1e-18) continue;
      const lenS = Math.sqrt(lenSSq);
      const uEps = VEC_SNAP_EPS / Math.max(lenS, 1e-9);

      const rxs = rx * sy - ry * sx;
      if (Math.abs(rxs) > 1e-10 * lenR * lenS) {
        const qpx = eb.x0 - ea.x0;
        const qpy = eb.y0 - ea.y0;
        const t = (qpx * sy - qpy * sx) / rxs;
        const u = (qpx * ry - qpy * rx) / rxs;
        if (t >= -tEps && t <= 1 + tEps && u >= -uEps && u <= 1 + uEps) {
          let vid: number;
          if (t <= tEps) {
            vid = ea.v0;
          } else if (t >= 1 - tEps) {
            vid = ea.v1;
          } else if (u <= uEps) {
            vid = eb.v0;
          } else if (u >= 1 - uEps) {
            vid = eb.v1;
          } else {
            vid = vtable.getOrAdd(ea.x0 + t * rx, ea.y0 + t * ry);
          }
          const pt = vtable.coords[vid];
          addSegmentSplit(ea, vid, pt[0], pt[1]);
          addSegmentSplit(eb, vid, pt[0], pt[1]);
        }
      } else {
        // Parallel / collinear: check endpoints of each segment lying on the other
        const a0: Vec2 = [ea.x0, ea.y0];
        const a1: Vec2 = [ea.x1, ea.y1];
        const b0: Vec2 = [eb.x0, eb.y0];
        const b1: Vec2 = [eb.x1, eb.y1];
        if (pointToSegmentDistSq(b0, a0, a1) <= VEC_SNAP_EPS_SQ) {
          addSegmentSplit(ea, eb.v0, eb.x0, eb.y0);
        }
        if (pointToSegmentDistSq(b1, a0, a1) <= VEC_SNAP_EPS_SQ) {
          addSegmentSplit(ea, eb.v1, eb.x1, eb.y1);
        }
        if (pointToSegmentDistSq(a0, b0, b1) <= VEC_SNAP_EPS_SQ) {
          addSegmentSplit(eb, ea.v0, ea.x0, ea.y0);
        }
        if (pointToSegmentDistSq(a1, b0, b1) <= VEC_SNAP_EPS_SQ) {
          addSegmentSplit(eb, ea.v1, ea.x1, ea.y1);
        }
      }
    }
  }

  // Pass 2: Snap-rounding vertex-on-segment consistency pass (only for segments overlapping
  // clipUnionBBox or another subject polygon's bbox — untouched far-coast segments are skipped!)
  const hasMultipleSubjects = subjectEntries.length > 1;
  const activeSegIndices: number[] = [];
  const activeBoxes: BBox[] = [clipUnionBBox];

  for (let i = 0; i < segCount; i += 1) {
    const seg = segments[i];
    const segBox: BBox = [seg.minX, seg.minY, seg.maxX, seg.maxY];
    let active = seg.setId === 1 || seg.splits.length > 0 || bboxesOverlap(segBox, clipUnionBBox, VEC_SNAP_EPS * 4);
    if (!active && hasMultipleSubjects) {
      for (let pi = 0; pi < subjectEntries.length; pi += 1) {
        if (pi === seg.polyIndex) continue;
        if (bboxesOverlap(segBox, subjectEntries[pi].bbox, VEC_SNAP_EPS * 4)) {
          active = true;
          activeBoxes.push(subjectEntries[pi].bbox);
          break;
        }
      }
    }
    if (active) {
      activeSegIndices.push(i);
    }
  }

  if (activeSegIndices.length > 0) {
    const activeRegionBBox = unionBBoxes(activeBoxes);
    const activeVids: number[] = [];
    for (let vid = 0; vid < vtable.coords.length; vid += 1) {
      const pt = vtable.coords[vid];
      if (pointInBBoxPadded(pt[0], pt[1], activeRegionBBox, VEC_SNAP_EPS * 4)) {
        activeVids.push(vid);
      }
    }
    activeVids.sort((a, b) => vtable.coords[a][0] - vtable.coords[b][0]);

    for (let ai = 0; ai < activeSegIndices.length; ai += 1) {
      const seg = segments[activeSegIndices[ai]];
      const sMinX = seg.minX - VEC_SNAP_EPS;
      const sMaxX = seg.maxX + VEC_SNAP_EPS;
      const sMinY = seg.minY - VEC_SNAP_EPS;
      const sMaxY = seg.maxY + VEC_SNAP_EPS;
      const a0: Vec2 = [seg.x0, seg.y0];
      const a1: Vec2 = [seg.x1, seg.y1];

      // Binary search first vertex with x >= sMinX
      let lo = 0;
      let hi = activeVids.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (vtable.coords[activeVids[mid]][0] < sMinX) lo = mid + 1;
        else hi = mid;
      }

      for (let k = lo; k < activeVids.length; k += 1) {
        const vid = activeVids[k];
        const pt = vtable.coords[vid];
        if (pt[0] > sMaxX) break;
        if (pt[1] < sMinY || pt[1] > sMaxY) continue;
        if (vid === seg.v0 || vid === seg.v1) continue;
        if (pointToSegmentDistSq(pt, a0, a1) <= VEC_SNAP_EPS_SQ) {
          addSegmentSplit(seg, vid, pt[0], pt[1]);
        }
      }
    }
  }

  // Subdivide into unique undirected atomic edges
  interface AtomicEdge {
    u: number;
    v: number;
    fastSubjectKeep: boolean;
  }
  const stride = vtable.coords.length + 1;
  const edgeMap = new Map<number, AtomicEdge>();

  for (let i = 0; i < segCount; i += 1) {
    const seg = segments[i];
    let chain: number[];
    if (seg.splits.length === 0) {
      chain = [seg.v0, seg.v1];
    } else {
      seg.splits.sort((a, b) => a.t - b.t);
      chain = [seg.v0];
      for (let s = 0; s < seg.splits.length; s += 1) {
        const sv = seg.splits[s].vid;
        if (sv !== chain[chain.length - 1]) {
          chain.push(sv);
        }
      }
      if (seg.v1 !== chain[chain.length - 1]) {
        chain.push(seg.v1);
      }
    }

    const canBeFastSubject = seg.setId === 0 && seg.splits.length === 0;

    for (let k = 0; k < chain.length - 1; k += 1) {
      const u = chain[k];
      const v = chain[k + 1];
      if (u === v) continue;
      const loV = u < v ? u : v;
      const hiV = u < v ? v : u;
      const key = loV * stride + hiV;
      const existing = edgeMap.get(key);
      if (existing) {
        // Shared edge between >=2 segments must go through exact side classification
        existing.fastSubjectKeep = false;
      } else {
        let fastKeep = false;
        if (canBeFastSubject) {
          const pu = vtable.coords[u];
          const pv = vtable.coords[v];
          const mx = (pu[0] + pv[0]) * 0.5;
          const my = (pu[1] + pv[1]) * 0.5;
          if (!pointInBBoxPadded(mx, my, clipUnionBBox, VEC_SNAP_EPS * 8)) {
            fastKeep = true;
            if (hasMultipleSubjects) {
              for (let pi = 0; pi < subjectEntries.length; pi += 1) {
                if (pi === seg.polyIndex) continue;
                if (pointInBBoxPadded(mx, my, subjectEntries[pi].bbox, VEC_SNAP_EPS * 8)) {
                  fastKeep = false;
                  break;
                }
              }
            }
          }
        }
        edgeMap.set(key, { u, v, fastSubjectKeep: fastKeep });
      }
    }
  }

  // Classify each atomic edge's left & right sides and emit directed boundary edges
  // (solid interior strictly on RIGHT side of every emitted directed edge u -> v)
  interface DirEdge {
    from: number;
    to: number;
    angle: number;
    used: boolean;
  }
  const outAdj = new Map<number, DirEdge[]>();
  const inDeg = new Map<number, number>();
  const outDeg = new Map<number, number>();
  let totalDirEdges = 0;

  const pushDirEdge = (from: number, to: number): void => {
    const pf = vtable.coords[from];
    const pt = vtable.coords[to];
    const edge: DirEdge = {
      from,
      to,
      angle: Math.atan2(pt[1] - pf[1], pt[0] - pf[0]),
      used: false,
    };
    const list = outAdj.get(from);
    if (list) list.push(edge);
    else outAdj.set(from, [edge]);
    outDeg.set(from, (outDeg.get(from) ?? 0) + 1);
    inDeg.set(to, (inDeg.get(to) ?? 0) + 1);
    totalDirEdges += 1;
  };

  for (const edge of edgeMap.values()) {
    if (edge.fastSubjectKeep) {
      pushDirEdge(edge.u, edge.v);
      continue;
    }

    const p = vtable.coords[edge.u];
    const q = vtable.coords[edge.v];
    const dx = q[0] - p[0];
    const dy = q[1] - p[1];
    const len = Math.hypot(dx, dy);
    if (len <= 1e-9) continue;

    const mx = (p[0] + q[0]) * 0.5;
    const my = (p[1] + q[1]) * 0.5;
    const invLen = 1 / len;
    const nRx = -dy * invLen;
    const nRy = dx * invLen;
    const nLx = dy * invLen;
    const nLy = -dx * invLen;

    const rInA = pointInPolySetInfinitesimal(p, q, mx, my, nRx, nRy, subjectEntries);
    const lInA = pointInPolySetInfinitesimal(p, q, mx, my, nLx, nLy, subjectEntries);
    const rInB = pointInPolySetInfinitesimal(p, q, mx, my, nRx, nRy, clipEntries);
    const lInB = pointInPolySetInfinitesimal(p, q, mx, my, nLx, nLy, clipEntries);

    const rIn = op === 'union' ? rInA || rInB : rInA && !rInB;
    const lIn = op === 'union' ? lInA || lInB : lInA && !lInB;

    if (rIn && !lIn) {
      pushDirEdge(edge.u, edge.v);
    } else if (lIn && !rIn) {
      pushDirEdge(edge.v, edge.u);
    }
  }

  if (totalDirEdges === 0) {
    return [];
  }

  // Verify strict Eulerian balance at every boundary vertex before tracing
  for (const [vid, od] of outDeg.entries()) {
    if ((inDeg.get(vid) ?? 0) !== od) {
      return null;
    }
  }
  for (const [vid, id] of inDeg.entries()) {
    if ((outDeg.get(vid) ?? 0) !== id) {
      return null;
    }
  }

  // Trace all directed boundary edges into strictly vertex-simple closed loops using
  // Rightmost-Turn (hug solid interior) + stack-based simple-cycle popping
  const simpleLoops: number[][] = [];
  const maxTotalSteps = totalDirEdges * 2 + 16;

  for (const [startVid, startEdges] of outAdj.entries()) {
    for (let ei = 0; ei < startEdges.length; ei += 1) {
      const firstEdge = startEdges[ei];
      if (firstEdge.used) continue;

      firstEdge.used = true;
      const pathVids: number[] = [startVid, firstEdge.to];
      const posInPath = new Map<number, number>();
      posInPath.set(startVid, 0);

      let prevVid = startVid;
      let currVid = firstEdge.to;
      let steps = 1;

      while (steps < maxTotalSteps) {
        // Check if currVid closes a simple sub-loop
        const existingIdx = posInPath.get(currVid);
        if (existingIdx !== undefined) {
          const loop = pathVids.slice(existingIdx, pathVids.length - 1);
          if (loop.length >= 3) {
            simpleLoops.push(loop);
          }
          for (let rm = existingIdx + 1; rm < pathVids.length - 1; rm += 1) {
            posInPath.delete(pathVids[rm]);
          }
          pathVids.length = existingIdx + 1;
          if (existingIdx === 0) {
            break;
          }
          prevVid = pathVids[existingIdx - 1];
        } else {
          posInPath.set(currVid, pathVids.length - 1);
        }

        const candidates = outAdj.get(currVid);
        if (!candidates || candidates.length === 0) {
          return null;
        }

        const pPrev = vtable.coords[prevVid];
        const pCurr = vtable.coords[currVid];
        const backAngle = Math.atan2(pPrev[1] - pCurr[1], pPrev[0] - pCurr[0]);

        let bestEdge: DirEdge | null = null;
        let bestCcwDelta = Infinity;

        for (let ci = 0; ci < candidates.length; ci += 1) {
          const cand = candidates[ci];
          if (cand.used) continue;
          let ccwDelta = (backAngle - cand.angle) % TWO_PI;
          if (ccwDelta <= 1e-12) ccwDelta += TWO_PI;
          if (ccwDelta < bestCcwDelta) {
            bestCcwDelta = ccwDelta;
            bestEdge = cand;
          }
        }

        if (!bestEdge) {
          return null;
        }

        bestEdge.used = true;
        prevVid = currVid;
        currVid = bestEdge.to;
        pathVids.push(currVid);
        steps += 1;
      }
    }
  }

  // Partition into CW outers (> 0) and CCW holes (< 0), cleaning collinear splits ONLY in clipUnionBBox
  interface VectorOuter {
    open: Vec2[];
    indexed: IndexedRing;
    area: number;
    holes: Vec2[][];
  }
  interface VectorHole {
    open: Vec2[];
    area: number;
    probeP: Vec2;
    probeQ: Vec2;
    probeMx: number;
    probeMy: number;
    probeNLx: number;
    probeNLy: number;
  }

  const outers: VectorOuter[] = [];
  const holes: VectorHole[] = [];

  for (let li = 0; li < simpleLoops.length; li += 1) {
    const vids = simpleLoops[li];
    const rawPts: Vec2[] = new Array(vids.length);
    for (let k = 0; k < vids.length; k += 1) {
      const c = vtable.coords[vids[k]];
      rawPts[k] = [c[0], c[1]];
    }
    const cleaned = removeCollinearInEditWindow(rawPts, clipUnionBBox);
    if (cleaned.length < 3) continue;

    if (ringHasProperSelfIntersection(cleaned)) {
      return null;
    }

    const area = signedRingArea(cleaned);
    if (area > MIN_RING_AREA_EPS) {
      outers.push({
        open: cleaned,
        indexed: { open: cleaned, bbox: ringBBox(cleaned) },
        area,
        holes: [],
      });
    } else if (area < -MIN_RING_AREA_EPS) {
      // Pick longest edge midpoint + left normal (points strictly into hole void)
      let bestEdgeIdx = 0;
      let bestLenSq = -1;
      for (let k = 0; k < cleaned.length; k += 1) {
        const a = cleaned[k];
        const b = cleaned[(k + 1) % cleaned.length];
        const d2 = (b[0] - a[0]) * (b[0] - a[0]) + (b[1] - a[1]) * (b[1] - a[1]);
        if (d2 > bestLenSq) {
          bestLenSq = d2;
          bestEdgeIdx = k;
        }
      }
      const pa = cleaned[bestEdgeIdx];
      const pb = cleaned[(bestEdgeIdx + 1) % cleaned.length];
      const len = Math.sqrt(Math.max(1e-18, bestLenSq));
      const dx = pb[0] - pa[0];
      const dy = pb[1] - pa[1];
      holes.push({
        open: cleaned,
        area: Math.abs(area),
        probeP: pa,
        probeQ: pb,
        probeMx: (pa[0] + pb[0]) * 0.5,
        probeMy: (pa[1] + pb[1]) * 0.5,
        probeNLx: dy / len,
        probeNLy: -dx / len,
      });
    }
  }

  if (outers.length === 0) {
    return [];
  }

  outers.sort((a, b) => b.area - a.area);

  // Assign each CCW hole to its smallest enclosing CW outer ring
  for (let hi = 0; hi < holes.length; hi += 1) {
    const hole = holes[hi];
    if (hole.area < minHoleArea) continue;

    let bestOuterIdx = -1;
    let bestOuterArea = Infinity;
    for (let oi = 0; oi < outers.length; oi += 1) {
      const outer = outers[oi];
      if (outer.area <= hole.area || outer.area >= bestOuterArea) continue;
      if (
        pointInRingInfinitesimal(
          hole.probeP,
          hole.probeQ,
          hole.probeMx,
          hole.probeMy,
          hole.probeNLx,
          hole.probeNLy,
          outer.indexed,
        )
      ) {
        bestOuterArea = outer.area;
        bestOuterIdx = oi;
      }
    }
    if (bestOuterIdx >= 0) {
      outers[bestOuterIdx].holes.push(hole.open);
    }
  }

  // Close all surviving rings and filter by net area
  const result: Vec2[][][] = [];
  for (let oi = 0; oi < outers.length; oi += 1) {
    const item = outers[oi];
    if (item.area < minOuterArea) continue;

    const closedOuter = item.open.map((pt): Vec2 => [pt[0], pt[1]]);
    closedOuter.push([closedOuter[0][0], closedOuter[0][1]]);

    const rings: Vec2[][] = [closedOuter];
    let holesAreaSum = 0;

    for (let hi = 0; hi < item.holes.length; hi += 1) {
      const hOpen = item.holes[hi];
      const hArea = Math.abs(signedRingArea(hOpen));
      if (hArea < minHoleArea) continue;
      const closedHole = hOpen.map((pt): Vec2 => [pt[0], pt[1]]);
      closedHole.push([closedHole[0][0], closedHole[0][1]]);
      rings.push(closedHole);
      holesAreaSum += hArea;
    }

    if (item.area - holesAreaSum < minOuterArea) continue;
    result.push(rings);
  }

  return result;
}

/* -------------------------------------------------------------------------- */
/* 6. Public Boolean Operations: Union (`mergeRealmPolygons`) & Difference    */
/* -------------------------------------------------------------------------- */

function masksTouchOrOverlap(
  maskA: Uint8Array,
  maskB: Uint8Array,
  gridW: number,
  gridH: number,
): boolean {
  for (let y = 0; y < gridH; y += 1) {
    const rowOff = y * gridW;
    for (let x = 0; x < gridW; x += 1) {
      const idx = rowOff + x;
      if (maskB[idx] === 0) continue;
      if (maskA[idx] !== 0) return true;
      if (x > 0 && maskA[idx - 1] !== 0) return true;
      if (x + 1 < gridW && maskA[idx + 1] !== 0) return true;
      if (y > 0 && maskA[idx - gridW] !== 0) return true;
      if (y + 1 < gridH && maskA[idx + gridW] !== 0) return true;
    }
  }
  return false;
}

/**
 * Merges `incomingPolygon` into `existingPolygons` for the same realm:
 * - Disjoint exclaves whose bounding boxes do not overlap/touch the merge cluster are
 *   preserved untouched (winding-normalized only, zero modification).
 * - Overlapping or touching polygons + `incomingPolygon` are fused via exact planar-graph
 *   vector union (100% zero drift outside the edit window, watertight shared borders),
 *   falling back to the local rasterizer only on extreme degenerate pathology.
 */
export function mergeRealmPolygons(
  existingPolygons: readonly PolygonRings[],
  incomingPolygon: PolygonRings,
  options?: PolygonBooleanOptions,
): Vec2[][][] {
  const normExisting = normalizeMultiPolygonWinding(existingPolygons);
  const normIncomingList = normalizePolygonToSimplePolygons(incomingPolygon, options);

  if (normIncomingList.length === 0) {
    return normExisting;
  }
  if (normExisting.length === 0) {
    return normIncomingList;
  }
  if (normIncomingList.length > 1) {
    let acc = normExisting;
    for (let i = 0; i < normIncomingList.length; i += 1) {
      acc = mergeRealmPolygons(acc, normIncomingList[i], options);
    }
    return acc;
  }

  const normIncoming = normIncomingList[0];

  const maxGridDim = Number.isFinite(options?.maxGridDim)
    ? options!.maxGridDim!
    : DEFAULT_MAX_GRID_DIM;
  const simplifyEpsilon = Math.max(
    0,
    Number.isFinite(options?.simplifyEpsilon)
      ? options!.simplifyEpsilon!
      : DEFAULT_SIMPLIFY_EPSILON,
  );
  const bboxPad = Math.max(
    0,
    Number.isFinite(options?.bboxPad) ? options!.bboxPad! : DEFAULT_BBOX_PAD,
  );

  const incomingBBox = ringBBox(normIncoming[0]);
  const existingBBoxes = normExisting.map((poly) => ringBBox(poly[0]));

  // Grow pairwise bbox-connected cluster starting from `incomingPolygon`
  const inCluster = new Uint8Array(normExisting.length);
  const queue: BBox[] = [incomingBBox];
  while (queue.length > 0) {
    const activeBox = queue.pop()!;
    for (let i = 0; i < normExisting.length; i += 1) {
      if (inCluster[i] !== 0) continue;
      if (bboxesOverlap(activeBox, existingBBoxes[i], bboxPad)) {
        inCluster[i] = 1;
        queue.push(existingBBoxes[i]);
      }
    }
  }

  const preserved: Vec2[][][] = [];
  const clusterPolys: Vec2[][][] = [];
  const clusterBBoxes: BBox[] = [incomingBBox];

  for (let i = 0; i < normExisting.length; i += 1) {
    if (inCluster[i] === 0) {
      preserved.push(normExisting[i]);
    } else {
      clusterPolys.push(normExisting[i]);
      clusterBBoxes.push(existingBBoxes[i]);
    }
  }

  // Fast path: no existing polygon's bbox intersects/touches incoming -> zero work
  if (clusterPolys.length === 0) {
    return [...preserved, normIncoming];
  }

  let minInputArea = Math.abs(signedRingArea(normIncoming[0]));
  for (let i = 0; i < clusterPolys.length; i += 1) {
    const a = Math.abs(signedRingArea(clusterPolys[i][0]));
    if (a < minInputArea) minInputArea = a;
  }

  const explicitMinArea =
    options?.minArea !== undefined && Number.isFinite(options.minArea)
      ? Math.max(0, options.minArea)
      : undefined;
  const minOuterArea =
    explicitMinArea ?? Math.max(MIN_RING_AREA_EPS, Math.min(DEFAULT_MIN_AREA, minInputArea * 0.1));
  const minHoleArea =
    explicitMinArea ?? Math.max(MIN_RING_AREA_EPS, Math.min(DEFAULT_MIN_AREA, minInputArea * 0.05));

  // Primary path: exact planar-graph vector union (zero drift outside edit window, watertight seams)
  const vectorMerged = exactVectorBooleanPolygons(
    clusterPolys,
    [normIncoming],
    'union',
    minOuterArea,
    minHoleArea,
  );
  if (vectorMerged !== null && vectorMerged.length > 0) {
    return [...preserved, ...vectorMerged];
  }

  // Safety fallback: local tight-bbox raster mask union
  const combinedBBox = unionBBoxes(clusterBBoxes);
  const grid = createLocalRasterGrid(combinedBBox, maxGridDim);
  if (!grid) {
    return [...preserved, ...clusterPolys, normIncoming];
  }

  const totalPixels = grid.gridW * grid.gridH;
  const existingMask = new Uint8Array(totalPixels);
  const incomingMask = new Uint8Array(totalPixels);
  const rowBuf = new Uint8Array(grid.gridW);

  let existingSelfOverlap = false;
  for (let i = 0; i < clusterPolys.length; i += 1) {
    if (rasterizePolygonIntoMask(clusterPolys[i], grid, existingMask, rowBuf)) {
      existingSelfOverlap = true;
    }
  }
  rasterizePolygonIntoMask(normIncoming, grid, incomingMask, rowBuf);

  if (
    !existingSelfOverlap &&
    !masksTouchOrOverlap(existingMask, incomingMask, grid.gridW, grid.gridH)
  ) {
    return [...preserved, ...clusterPolys, normIncoming];
  }

  for (let i = 0; i < totalPixels; i += 1) {
    existingMask[i] |= incomingMask[i];
  }

  const fused = extractPolygonsFromMask(
    existingMask,
    grid,
    simplifyEpsilon,
    minOuterArea,
    minHoleArea,
  );

  if (fused.length === 0) {
    return [...preserved, ...clusterPolys, normIncoming];
  }

  return [...preserved, ...fused];
}

/**
 * Subtracts `cutterPolygons` from `targetPolygons` (Difference: `target \ cutter`):
 * - Target polygons whose bounding boxes do not overlap any cutter are preserved losslessly.
 * - Intersecting targets are carved via exact planar-graph vector difference
 *   (100% zero drift outside the cutter window, watertight shared borders, dropping
 *   debris below `minArea`), with the local rasterizer as safety fallback only.
 * - Returns `[]` when `targetPolygons` are completely engulfed by `cutterPolygons`.
 */
export function subtractRealmOverlap(
  targetPolygons: readonly PolygonRings[],
  cutterPolygons: readonly PolygonRings[],
  options?: PolygonBooleanOptions,
): Vec2[][][] {
  const normTargets = normalizeMultiPolygonWinding(targetPolygons);
  if (normTargets.length === 0) {
    return [];
  }

  const normCutters = normalizeMultiPolygonWinding(cutterPolygons);
  if (normCutters.length === 0) {
    return normTargets;
  }

  const maxGridDim = Number.isFinite(options?.maxGridDim)
    ? options!.maxGridDim!
    : DEFAULT_MAX_GRID_DIM;
  const simplifyEpsilon = Math.max(
    0,
    Number.isFinite(options?.simplifyEpsilon)
      ? options!.simplifyEpsilon!
      : DEFAULT_SIMPLIFY_EPSILON,
  );
  const minArea = Math.max(
    0,
    Number.isFinite(options?.minArea) ? options!.minArea! : DEFAULT_MIN_AREA,
  );
  const bboxPad = Math.max(
    0,
    Number.isFinite(options?.bboxPad) ? options!.bboxPad! : DEFAULT_BBOX_PAD,
  );

  const cutterBBoxes = normCutters.map((poly) => ringBBox(poly[0]));
  const result: Vec2[][][] = [];

  for (let t = 0; t < normTargets.length; t += 1) {
    const target = normTargets[t];
    const targetBBox = ringBBox(target[0]);

    const overlappingCutters: Vec2[][][] = [];
    for (let c = 0; c < normCutters.length; c += 1) {
      if (bboxesOverlap(targetBBox, cutterBBoxes[c], bboxPad)) {
        overlappingCutters.push(normCutters[c]);
      }
    }

    // Fast path: completely disjoint from all cutters -> preserve losslessly
    if (overlappingCutters.length === 0) {
      result.push(target);
      continue;
    }

    // Primary path: exact planar-graph vector difference
    const vectorCarved = exactVectorBooleanPolygons(
      [target],
      overlappingCutters,
      'difference',
      minArea,
      minArea,
    );
    if (vectorCarved !== null) {
      for (let k = 0; k < vectorCarved.length; k += 1) {
        result.push(vectorCarved[k]);
      }
      continue;
    }

    // Safety fallback: local tight-bbox raster mask subtraction
    const grid = createLocalRasterGrid(targetBBox, maxGridDim);
    if (!grid) {
      continue;
    }

    const totalPixels = grid.gridW * grid.gridH;
    const targetMask = new Uint8Array(totalPixels);
    const cutterMask = new Uint8Array(totalPixels);
    const rowBuf = new Uint8Array(grid.gridW);

    rasterizePolygonIntoMask(target, grid, targetMask, rowBuf);
    for (let c = 0; c < overlappingCutters.length; c += 1) {
      rasterizePolygonIntoMask(overlappingCutters[c], grid, cutterMask, rowBuf);
    }

    let removedPixels = 0;
    let remainingPixels = 0;
    for (let i = 0; i < totalPixels; i += 1) {
      if (targetMask[i] !== 0) {
        if (cutterMask[i] !== 0) {
          targetMask[i] = 0;
          removedPixels += 1;
        } else {
          remainingPixels += 1;
        }
      }
    }

    if (removedPixels === 0) {
      result.push(target);
      continue;
    }

    if (remainingPixels === 0) {
      continue;
    }

    const carved = extractPolygonsFromMask(
      targetMask,
      grid,
      simplifyEpsilon,
      minArea,
      minArea,
    );
    for (let k = 0; k < carved.length; k += 1) {
      result.push(carved[k]);
    }
  }

  return result;
}
