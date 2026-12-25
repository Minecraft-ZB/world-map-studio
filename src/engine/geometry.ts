/**
 * World Map Studio — 2D Computational Geometry, Polygon Clipping,
 * Boundary Loop Stitching & Pinned Chaikin Smoothing.
 *
 * Pure TypeScript, zero DOM / browser globals.
 */

import type { BBox, MapScaleConfig, MapScaleUnit, Vec2 } from '../schema/types';

export function distSq(a: Vec2, b: Vec2): number {
  const dx = a[0] - b[0];
  const dy = a[1] - b[1];
  return dx * dx + dy * dy;
}

export function dist(a: Vec2, b: Vec2): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}

export function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

export function clamp01(value: number): number {
  return clamp(value, 0, 1);
}

/* -------------------------------------------------------------------------- */
/* World Scale & Real-Distance Calibration Utilities                          */
/* -------------------------------------------------------------------------- */

export interface TotalMapMetrics {
  units: MapScaleUnit;
  unitsPerLogicalUnit: number;
  totalWidth: number;
  totalHeight: number;
  totalArea: number;
  metersPerUnit: number;
  totalWidthMeters: number;
  totalHeightMeters: number;
  totalAreaKm2: number;
}

export function scaleUnitToMeters(units: MapScaleUnit): number {
  switch (units) {
    case 'm':
      return 1;
    case 'km':
      return 1000;
    case 'mi':
      return 1609.344;
    case 'leagues':
      return 4828.032;
  }
}

/**
 * Computes `unitsPerLogicalUnit` from the desired real-world `totalWidth` and logical map width.
 * Returns `0` when inputs are non-finite or non-positive.
 */
export function computeScaleFromTotalWidth(
  totalWidth: number,
  logicalWidth: number,
): number {
  if (
    !Number.isFinite(totalWidth) ||
    totalWidth <= 0 ||
    !Number.isFinite(logicalWidth) ||
    logicalWidth <= 0
  ) {
    return 0;
  }
  return totalWidth / logicalWidth;
}

/**
 * Computes `unitsPerLogicalUnit` from two logical map points and their known real-world distance.
 * Returns `0` when the two points coincide or inputs are non-finite / non-positive.
 */
export function computeScaleFromTwoPoints(
  pointA: Vec2,
  pointB: Vec2,
  realDistance: number,
): number {
  if (!Number.isFinite(realDistance) || realDistance <= 0) {
    return 0;
  }
  const logicalDist = Math.hypot(pointB[0] - pointA[0], pointB[1] - pointA[1]);
  if (!Number.isFinite(logicalDist) || logicalDist <= 1e-6) {
    return 0;
  }
  return realDistance / logicalDist;
}

/**
 * Computes physical total width, height, area, and meter/km2 conversions for a map canvas.
 */
export function computeTotalMapMetrics(
  width: number,
  height: number,
  scale: MapScaleConfig,
): TotalMapMetrics {
  const safeW = Number.isFinite(width) && width > 0 ? width : 0;
  const safeH = Number.isFinite(height) && height > 0 ? height : 0;
  const safeUpl =
    Number.isFinite(scale.unitsPerLogicalUnit) && scale.unitsPerLogicalUnit > 0
      ? scale.unitsPerLogicalUnit
      : 0;
  const totalWidth = safeW * safeUpl;
  const totalHeight = safeH * safeUpl;
  const totalArea = totalWidth * totalHeight;
  const metersPerUnit = safeUpl * scaleUnitToMeters(scale.units);
  const totalWidthMeters = safeW * metersPerUnit;
  const totalHeightMeters = safeH * metersPerUnit;
  const totalAreaKm2 = (totalWidthMeters * totalHeightMeters) / 1_000_000;

  return {
    units: scale.units,
    unitsPerLogicalUnit: safeUpl,
    totalWidth,
    totalHeight,
    totalArea,
    metersPerUnit,
    totalWidthMeters,
    totalHeightMeters,
    totalAreaKm2,
  };
}

/**
 * Computes signed area of a ring (open or closed).
 * Positive for positive shoelace orientation.
 */
export function signedPolygonArea(ring: readonly Vec2[]): number {
  const n = ring.length;
  if (n < 3) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % n];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum * 0.5;
}

export function polygonArea(ring: readonly Vec2[]): number {
  return Math.abs(signedPolygonArea(ring));
}

export function polygonCentroid(ring: readonly Vec2[]): Vec2 {
  const n = ring.length;
  if (n === 0) return [0, 0];

  const finite: Vec2[] = [];
  for (let i = 0; i < n; i++) {
    const p = ring[i];
    if (p && Number.isFinite(p[0]) && Number.isFinite(p[1])) {
      finite.push(p);
    }
  }
  if (finite.length === 0) return [0, 0];

  // Strip duplicate closing vertex so fallback vertex average is unbiased
  let openLen = finite.length;
  if (openLen > 1) {
    const first = finite[0];
    const last = finite[openLen - 1];
    if (Math.abs(first[0] - last[0]) < 1e-9 && Math.abs(first[1] - last[1]) < 1e-9) {
      openLen -= 1;
    }
  }

  let sx = 0;
  let sy = 0;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < openLen; i++) {
    const x = finite[i][0];
    const y = finite[i][1];
    sx += x;
    sy += y;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  const fallback: Vec2 = [sx / openLen, sy / openLen];

  if (openLen < 3) {
    return fallback;
  }

  let area2 = 0;
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < openLen; i++) {
    const a = finite[i];
    const b = finite[(i + 1) % openLen];
    const cross = a[0] * b[1] - b[0] * a[1];
    area2 += cross;
    cx += (a[0] + b[0]) * cross;
    cy += (a[1] + b[1]) * cross;
  }

  // Guard against near-zero area cancellation (e.g. symmetric or asymmetric self-intersecting
  // figure-8 bowties whose shoelace centroid explodes wildly outside the ring bounding box).
  if (Math.abs(area2) < 1e-5) {
    return fallback;
  }

  const inv = 1 / (3 * area2);
  const rx = cx * inv;
  const ry = cy * inv;
  const epsX = Math.max(1e-6, (maxX - minX) * 1e-6);
  const epsY = Math.max(1e-6, (maxY - minY) * 1e-6);

  if (
    !Number.isFinite(rx) ||
    !Number.isFinite(ry) ||
    rx < minX - epsX ||
    rx > maxX + epsX ||
    ry < minY - epsY ||
    ry > maxY + epsY
  ) {
    return fallback;
  }

  return [rx, ry];
}

export function computeBBox(points: readonly Vec2[]): BBox {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of points) {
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

export function mergeBBoxes(boxes: readonly BBox[]): BBox {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x0, y0, x1, y1] of boxes) {
    if (x0 < minX) minX = x0;
    if (y0 < minY) minY = y0;
    if (x1 > maxX) maxX = x1;
    if (y1 > maxY) maxY = y1;
  }
  if (!Number.isFinite(minX)) {
    return [0, 0, 0, 0];
  }
  return [minX, minY, maxX, maxY];
}

/**
 * Ensures a ring has consistent positive signed area (open ring without duplicate closing point).
 */
export function ensurePositiveWinding(ring: Vec2[]): Vec2[] {
  const open = stripClosingDuplicate(ring);
  if (open.length < 3) return open;
  if (signedPolygonArea(open) < 0) {
    open.reverse();
  }
  return open;
}

export function stripClosingDuplicate(ring: readonly Vec2[]): Vec2[] {
  const out: Vec2[] = ring.map((p) => [p[0], p[1]]);
  if (out.length > 1) {
    const first = out[0];
    const last = out[out.length - 1];
    if (Math.abs(first[0] - last[0]) < 1e-6 && Math.abs(first[1] - last[1]) < 1e-6) {
      out.pop();
    }
  }
  return out;
}

/**
 * Returns a closed ring (first vertex === last vertex) with at least 4 entries if valid.
 */
export function closeRing(ring: readonly Vec2[]): Vec2[] {
  const open = stripClosingDuplicate(ring);
  if (open.length < 3) {
    return open;
  }
  open.push([open[0][0], open[0][1]]);
  return open;
}

/**
 * Clips a polygon against the axis-aligned rectangle [0, width] x [0, height]
 * using the Sutherland-Hodgman algorithm.
 */
export function clipPolygonToRect(
  polygon: readonly Vec2[],
  width: number,
  height: number,
): Vec2[] {
  if (polygon.length < 3) return [];

  let output: Vec2[] = polygon.map((p) => [p[0], p[1]]);

  const clipEdge = (
    pts: Vec2[],
    inside: (p: Vec2) => boolean,
    intersect: (a: Vec2, b: Vec2) => Vec2,
  ): Vec2[] => {
    if (pts.length === 0) return [];
    const result: Vec2[] = [];
    let prev = pts[pts.length - 1];
    let prevIn = inside(prev);

    for (let i = 0; i < pts.length; i++) {
      const curr = pts[i];
      const currIn = inside(curr);
      if (currIn) {
        if (!prevIn) {
          result.push(intersect(prev, curr));
        }
        result.push(curr);
      } else if (prevIn) {
        result.push(intersect(prev, curr));
      }
      prev = curr;
      prevIn = currIn;
    }
    return result;
  };

  // Left: x >= 0
  output = clipEdge(
    output,
    (p) => p[0] >= 0,
    (a, b) => {
      const dx = b[0] - a[0];
      const t = Math.abs(dx) < 1e-12 ? 0 : (0 - a[0]) / dx;
      return [0, a[1] + t * (b[1] - a[1])];
    },
  );
  // Right: x <= width
  output = clipEdge(
    output,
    (p) => p[0] <= width,
    (a, b) => {
      const dx = b[0] - a[0];
      const t = Math.abs(dx) < 1e-12 ? 0 : (width - a[0]) / dx;
      return [width, a[1] + t * (b[1] - a[1])];
    },
  );
  // Top: y >= 0
  output = clipEdge(
    output,
    (p) => p[1] >= 0,
    (a, b) => {
      const dy = b[1] - a[1];
      const t = Math.abs(dy) < 1e-12 ? 0 : (0 - a[1]) / dy;
      return [a[0] + t * (b[0] - a[0]), 0];
    },
  );
  // Bottom: y <= height
  output = clipEdge(
    output,
    (p) => p[1] <= height,
    (a, b) => {
      const dy = b[1] - a[1];
      const t = Math.abs(dy) < 1e-12 ? 0 : (height - a[1]) / dy;
      return [a[0] + t * (b[0] - a[0]), height];
    },
  );

  // Deduplicate adjacent near-identical vertices
  const deduped: Vec2[] = [];
  for (const pt of output) {
    const cx = clamp(pt[0], 0, width);
    const cy = clamp(pt[1], 0, height);
    const prev = deduped[deduped.length - 1];
    if (!prev || Math.hypot(cx - prev[0], cy - prev[1]) > 1e-5) {
      deduped.push([cx, cy]);
    }
  }
  if (deduped.length > 1) {
    const first = deduped[0];
    const last = deduped[deduped.length - 1];
    if (Math.hypot(first[0] - last[0], first[1] - last[1]) <= 1e-5) {
      deduped.pop();
    }
  }

  return deduped;
}

/**
 * Ray-casting point-in-polygon check (works for open or closed rings).
 */
export function pointInPolygon(point: Vec2, ring: readonly Vec2[]): boolean {
  const n = ring.length;
  if (n < 3) return false;
  const [px, py] = point;
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    const intersect =
      yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersect) {
      inside = !inside;
    }
  }
  return inside;
}

export function pointInPolygonWithHoles(point: Vec2, rings: readonly Vec2[][]): boolean {
  if (rings.length === 0) return false;
  if (!pointInPolygon(point, rings[0])) return false;
  for (let i = 1; i < rings.length; i++) {
    if (pointInPolygon(point, rings[i])) return false;
  }
  return true;
}

export function pointToSegmentDistance(point: Vec2, a: Vec2, b: Vec2): number {
  const vx = b[0] - a[0];
  const vy = b[1] - a[1];
  const wx = point[0] - a[0];
  const wy = point[1] - a[1];
  const lenSq = vx * vx + vy * vy;
  if (lenSq < 1e-12) {
    return Math.hypot(wx, wy);
  }
  const t = clamp((wx * vx + wy * vy) / lenSq, 0, 1);
  const px = a[0] + t * vx;
  const py = a[1] + t * vy;
  return Math.hypot(point[0] - px, point[1] - py);
}

export function distanceToPolyline(point: Vec2, polyline: readonly Vec2[]): number {
  if (polyline.length === 0) return Infinity;
  if (polyline.length === 1) return dist(point, polyline[0]);
  let minD = Infinity;
  for (let i = 0; i < polyline.length - 1; i++) {
    const d = pointToSegmentDistance(point, polyline[i], polyline[i + 1]);
    if (d < minD) minD = d;
  }
  return minD;
}

/* -------------------------------------------------------------------------- */
/* Chaikin Corner-Cutting Smoothing                                           */
/* -------------------------------------------------------------------------- */

function isOnMapEdge(pt: Vec2, width: number, height: number, eps = 0.5): boolean {
  return (
    pt[0] <= eps ||
    pt[0] >= width - eps ||
    pt[1] <= eps ||
    pt[1] >= height - eps
  );
}

/**
 * Chaikin smoothing for an open polyline with fixed endpoints.
 */
export function chaikinSmoothOpen(
  points: readonly Vec2[],
  iterations: number,
  width?: number,
  height?: number,
): Vec2[] {
  if (points.length < 3 || iterations <= 0) {
    return points.map((p) => [p[0], p[1]]);
  }
  let curr: Vec2[] = points.map((p) => [p[0], p[1]]);
  for (let iter = 0; iter < iterations; iter++) {
    const next: Vec2[] = [[curr[0][0], curr[0][1]]];
    for (let i = 0; i < curr.length - 1; i++) {
      const a = curr[i];
      const b = curr[i + 1];
      let qx = 0.75 * a[0] + 0.25 * b[0];
      let qy = 0.75 * a[1] + 0.25 * b[1];
      let rx = 0.25 * a[0] + 0.75 * b[0];
      let ry = 0.25 * a[1] + 0.75 * b[1];
      if (width !== undefined && height !== undefined) {
        qx = clamp(qx, 0, width);
        qy = clamp(qy, 0, height);
        rx = clamp(rx, 0, width);
        ry = clamp(ry, 0, height);
      }
      if (i > 0) {
        next.push([qx, qy]);
      }
      if (i < curr.length - 2) {
        next.push([rx, ry]);
      }
    }
    const last = curr[curr.length - 1];
    next.push([last[0], last[1]]);
    curr = next;
  }
  return curr;
}

/**
 * Chaikin smoothing for a closed ring, preserving pinned vertices (such as map edges
 * or realm triple-junctions) so neighboring borders fit watertight with zero gaps.
 */
export function chaikinSmoothClosed(
  ring: readonly Vec2[],
  iterations: number,
  width: number,
  height: number,
  pinnedKeys?: ReadonlySet<string>,
): Vec2[] {
  const open = stripClosingDuplicate(ring);
  if (open.length < 3 || iterations <= 0) {
    return closeRing(open);
  }

  // Locate pinned vertices (map boundary or explicit triple-junctions)
  const pinnedIndices: number[] = [];
  for (let i = 0; i < open.length; i++) {
    const pt = open[i];
    if (
      isOnMapEdge(pt, width, height) ||
      (pinnedKeys !== undefined && pinnedKeys.has(vertexKey(pt)))
    ) {
      pinnedIndices.push(i);
    }
  }

  // If there are pinned vertices, split into open chains between pinned anchors
  // and smooth each chain independently so shared borders match identically.
  if (pinnedIndices.length >= 1) {
    const stitched: Vec2[] = [];
    for (let s = 0; s < pinnedIndices.length; s++) {
      const startIdx = pinnedIndices[s];
      const endIdx = pinnedIndices[(s + 1) % pinnedIndices.length];
      const chain: Vec2[] = [];
      let idx = startIdx;
      while (true) {
        chain.push(open[idx]);
        if (idx === endIdx && chain.length > 1) break;
        idx = (idx + 1) % open.length;
        if (chain.length > open.length + 1) break;
      }

      const bothOnSameEdge =
        chain.length === 2 ||
        chain.every((pt) => isOnMapEdge(pt, width, height));
      const smoothedChain = bothOnSameEdge
        ? chain
        : chaikinSmoothOpen(chain, iterations, width, height);

      // Append without duplicating the junction vertex
      for (let k = 0; k < smoothedChain.length - 1; k++) {
        stitched.push(smoothedChain[k]);
      }
    }
    return closeRing(stitched);
  }

  // Fully free interior closed loop (e.g., island or lake)
  let curr = open;
  for (let iter = 0; iter < iterations; iter++) {
    const next: Vec2[] = [];
    const n = curr.length;
    for (let i = 0; i < n; i++) {
      const a = curr[i];
      const b = curr[(i + 1) % n];
      const q: Vec2 = [
        clamp(0.75 * a[0] + 0.25 * b[0], 0, width),
        clamp(0.75 * a[1] + 0.25 * b[1], 0, height),
      ];
      const r: Vec2 = [
        clamp(0.25 * a[0] + 0.75 * b[0], 0, width),
        clamp(0.25 * a[1] + 0.75 * b[1], 0, height),
      ];
      next.push(q, r);
    }
    curr = next;
  }

  return closeRing(curr);
}

/* -------------------------------------------------------------------------- */
/* Boundary Loop Extraction from Voronoi Cell Subsets                         */
/* -------------------------------------------------------------------------- */

const KEY_SCALE = 100; // 0.01 logical unit precision for exact vertex stitching

export function vertexKey(pt: Vec2): string {
  return `${Math.round(pt[0] * KEY_SCALE)},${Math.round(pt[1] * KEY_SCALE)}`;
}

interface DirectedEdge {
  fromKey: string;
  toKey: string;
  from: Vec2;
  to: Vec2;
  used: boolean;
}

export interface ExtractedBoundary {
  /** Outer boundary rings (positive signed area, open rings). */
  outerRings: Vec2[][];
  /** Interior hole rings (negative signed area, open rings). */
  holeRings: Vec2[][];
}

/**
 * Extracts exact closed outer and hole rings for a set of Voronoi cell polygons.
 * Shared interior edges cancel out automatically; pinch vertices are resolved
 * cleanly using angular ordering so loops never self-cross.
 */
export function extractBoundaryRings(
  cellIds: Iterable<number>,
  cellPolygons: readonly Vec2[][],
): ExtractedBoundary {
  // Count directed edges; opposing edges cancel out
  const edgeMap = new Map<string, { from: Vec2; to: Vec2; fromKey: string; toKey: string; count: number }>();

  for (const cid of cellIds) {
    const poly = cellPolygons[cid];
    if (!poly || poly.length < 3) continue;
    const n = poly.length;
    for (let i = 0; i < n; i++) {
      const a = poly[i];
      const b = poly[(i + 1) % n];
      const ka = vertexKey(a);
      const kb = vertexKey(b);
      if (ka === kb) continue;

      const revId = `${kb}->${ka}`;
      const rev = edgeMap.get(revId);
      if (rev && rev.count > 0) {
        rev.count--;
        if (rev.count === 0) {
          edgeMap.delete(revId);
        }
      } else {
        const fwdId = `${ka}->${kb}`;
        const existing = edgeMap.get(fwdId);
        if (existing) {
          existing.count++;
        } else {
          edgeMap.set(fwdId, { from: a, to: b, fromKey: ka, toKey: kb, count: 1 });
        }
      }
    }
  }

  // Build adjacency list of remaining boundary edges
  const outgoing = new Map<string, DirectedEdge[]>();
  const allEdges: DirectedEdge[] = [];
  for (const rec of edgeMap.values()) {
    for (let c = 0; c < rec.count; c++) {
      const edge: DirectedEdge = {
        fromKey: rec.fromKey,
        toKey: rec.toKey,
        from: rec.from,
        to: rec.to,
        used: false,
      };
      allEdges.push(edge);
      let list = outgoing.get(edge.fromKey);
      if (!list) {
        list = [];
        outgoing.set(edge.fromKey, list);
      }
      list.push(edge);
    }
  }

  const outerRings: Vec2[][] = [];
  const holeRings: Vec2[][] = [];

  for (const startEdge of allEdges) {
    if (startEdge.used) continue;

    const ring: Vec2[] = [];
    let current: DirectedEdge | undefined = startEdge;
    let safety = allEdges.length + 4;

    while (current && !current.used && safety-- > 0) {
      current.used = true;
      ring.push([current.from[0], current.from[1]]);

      const nextCandidates = outgoing.get(current.toKey);
      if (!nextCandidates || nextCandidates.length === 0) {
        break;
      }

      // Filter unused candidates
      let chosen: DirectedEdge | undefined;
      if (nextCandidates.length === 1) {
        chosen = nextCandidates[0].used ? undefined : nextCandidates[0];
      } else {
        // Pinch vertex: pick sharpest interior turn to keep loops simple
        const inAngle = Math.atan2(
          current.from[1] - current.to[1],
          current.from[0] - current.to[0],
        );
        let bestDelta = Infinity;
        for (const cand of nextCandidates) {
          if (cand.used) continue;
          const outAngle = Math.atan2(
            cand.to[1] - cand.from[1],
            cand.to[0] - cand.from[0],
          );
          let delta = outAngle - inAngle;
          while (delta <= 0) delta += Math.PI * 2;
          while (delta > Math.PI * 2) delta -= Math.PI * 2;
          if (delta < bestDelta) {
            bestDelta = delta;
            chosen = cand;
          }
        }
      }

      if (!chosen) break;
      current = chosen;
      if (current === startEdge) break;
    }

    if (ring.length >= 3) {
      const area = signedPolygonArea(ring);
      if (Math.abs(area) > 1e-3) {
        if (area > 0) {
          outerRings.push(ring);
        } else {
          holeRings.push(ring);
        }
      }
    }
  }

  return { outerRings, holeRings };
}

/**
 * Groups outer rings and interior hole rings into MultiPolygon structure:
 * [polygonIndex][ringIndex][vertexIndex], sorted largest outer area first.
 */
export function assembleMultiPolygon(
  outerRings: Vec2[][],
  holeRings: Vec2[][],
): Vec2[][][] {
  if (outerRings.length === 0) return [];

  const sortedOuters = outerRings
    .map((ring) => ({ ring, area: polygonArea(ring) }))
    .sort((a, b) => b.area - a.area);

  const polygons: Vec2[][][] = sortedOuters.map((o) => [o.ring]);

  for (const hole of holeRings) {
    if (hole.length < 3) continue;
    const probe = hole[0];
    // Assign hole to the smallest outer ring that contains it
    let targetIdx = -1;
    let smallestArea = Infinity;
    for (let i = 0; i < sortedOuters.length; i++) {
      if (
        sortedOuters[i].area < smallestArea &&
        pointInPolygon(probe, sortedOuters[i].ring)
      ) {
        smallestArea = sortedOuters[i].area;
        targetIdx = i;
      }
    }
    if (targetIdx >= 0) {
      polygons[targetIdx].push(hole);
    }
  }

  return polygons;
}
