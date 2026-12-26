/**
 * World Map Studio — Voronoi / Delaunay Dual Topology Mesh
 *
 * Uses Delaunator with a far bounding ring of ghost sites so every real site
 * forms a strictly closed interior triangle fan, yielding watertight clipped
 * Voronoi polygons with exact shared vertices across [0, width] x [0, height].
 *
 * Includes:
 * - Jittered grid point seeding + 1 Lloyd relaxation pass
 * - Exact polygon clipping to map bounds + positive winding normalization
 * - Cell neighbor adjacency graph & boundary flags
 * - O(1) amortized `findCell(x, y, hintCellId?)` via coarse grid + Delaunay walk
 */

import Delaunator from 'delaunator';
import type { MeshData } from '../schema/engine-contract';
import type { Vec2 } from '../schema/types';
import {
  clamp,
  clipPolygonToRect,
  ensurePositiveWinding,
  polygonCentroid,
} from './geometry';
import { createPrng } from './prng';

const GHOST_RING_COUNT = 16;

interface TriangulationDual {
  cellPolygons: Vec2[][];
  cellNeighbors: number[][];
  cellIsBoundary: Uint8Array;
}

function nextHalfedge(e: number): number {
  return e % 3 === 2 ? e - 2 : e + 1;
}

function triangleCircumcenter(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
): [number, number] {
  const ad = ax * ax + ay * ay;
  const bd = bx * bx + by * by;
  const cd = cx * cx + cy * cy;
  const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
  if (Math.abs(d) < 1e-10) {
    return [(ax + bx + cx) / 3, (ay + by + cy) / 3];
  }
  const ux = (ad * (by - cy) + bd * (cy - ay) + cd * (ay - by)) / d;
  const uy = (ad * (cx - bx) + bd * (ax - cx) + cd * (bx - ax)) / d;
  return [ux, uy];
}

/**
 * Builds clipped Voronoi cells & Delaunay neighbor lists for `realCount` sites
 * using a surrounding far ghost ring so every real cell has a closed fan.
 */
function buildDualFromPoints(
  realPoints: Float64Array,
  realCount: number,
  width: number,
  height: number,
): TriangulationDual {
  const totalCount = realCount + GHOST_RING_COUNT;
  const allCoords = new Float64Array(totalCount * 2);
  allCoords.set(realPoints, 0);

  const cx = width * 0.5;
  const cy = height * 0.5;
  const ghostRadius = Math.max(width, height) * 5;
  for (let g = 0; g < GHOST_RING_COUNT; g++) {
    const angle = (g / GHOST_RING_COUNT) * Math.PI * 2;
    const idx = (realCount + g) * 2;
    allCoords[idx] = cx + Math.cos(angle) * ghostRadius;
    allCoords[idx + 1] = cy + Math.sin(angle) * ghostRadius;
  }

  const delaunay = new Delaunator(allCoords);
  const { triangles, halfedges } = delaunay;
  const triCount = triangles.length / 3;

  // Precompute circumcenters for all triangles
  const ccx = new Float64Array(triCount);
  const ccy = new Float64Array(triCount);
  for (let t = 0; t < triCount; t++) {
    const p0 = triangles[3 * t];
    const p1 = triangles[3 * t + 1];
    const p2 = triangles[3 * t + 2];
    const [ux, uy] = triangleCircumcenter(
      allCoords[p0 * 2],
      allCoords[p0 * 2 + 1],
      allCoords[p1 * 2],
      allCoords[p1 * 2 + 1],
      allCoords[p2 * 2],
      allCoords[p2 * 2 + 1],
    );
    ccx[t] = ux;
    ccy[t] = uy;
  }

  // Record one incoming halfedge for each real vertex
  const incomingEdge = new Int32Array(realCount).fill(-1);
  for (let e = 0; e < triangles.length; e++) {
    const endpoint = triangles[nextHalfedge(e)];
    if (endpoint < realCount && incomingEdge[endpoint] === -1) {
      incomingEdge[endpoint] = e;
    }
  }

  const cellPolygons: Vec2[][] = new Array(realCount);
  const cellNeighbors: number[][] = new Array(realCount);
  const cellIsBoundary = new Uint8Array(realCount);
  const edgeEps = 0.5;

  for (let i = 0; i < realCount; i++) {
    const startEdge = incomingEdge[i];
    if (startEdge === -1) {
      cellPolygons[i] = [];
      cellNeighbors[i] = [];
      cellIsBoundary[i] = 1;
      continue;
    }

    const rawPoly: Vec2[] = [];
    const neighbors: number[] = [];
    let touchesGhost = false;

    let e = startEdge;
    let guard = 0;
    do {
      const t = Math.floor(e / 3);
      rawPoly.push([ccx[t], ccy[t]]);

      // Origin of incoming halfedge `e` is a neighbor site of `i`
      const nb = triangles[e];
      if (nb < realCount) {
        neighbors.push(nb);
      } else {
        touchesGhost = true;
      }

      // Advance around vertex `i` via outgoing halfedge's twin
      const outgoing = nextHalfedge(e);
      const twin = halfedges[outgoing];
      if (twin === -1) {
        touchesGhost = true;
        break;
      }
      e = twin;
      guard++;
    } while (e !== startEdge && guard < 512);

    const clipped = ensurePositiveWinding(clipPolygonToRect(rawPoly, width, height));
    cellPolygons[i] = clipped;
    cellNeighbors[i] = neighbors;

    let onBoxEdge = touchesGhost;
    if (!onBoxEdge) {
      for (let k = 0; k < clipped.length; k++) {
        const [vx, vy] = clipped[k];
        if (
          vx <= edgeEps ||
          vx >= width - edgeEps ||
          vy <= edgeEps ||
          vy >= height - edgeEps
        ) {
          onBoxEdge = true;
          break;
        }
      }
    }
    cellIsBoundary[i] = onBoxEdge ? 1 : 0;
  }

  return {
    cellPolygons,
    cellNeighbors,
    cellIsBoundary,
  };
}

/**
 * Generates a deterministic Voronoi/Delaunay mesh for `(width, height, targetCellCount, seed)`.
 * Uses jittered grid + 1 Lloyd relaxation pass and builds an O(1) amortized `findCell` lookup.
 */
export function buildMesh(
  width: number,
  height: number,
  targetCellCount: number,
  seed: string,
): MeshData {
  const safeCount = Math.max(16, Math.min(50_000, Math.round(targetCellCount)));
  const rng = createPrng(seed).fork('mesh');

  const aspect = width / height;
  const cols = Math.max(8, Math.round(Math.sqrt(safeCount * aspect)));
  const rows = Math.max(8, Math.round(safeCount / cols));
  const cellCount = cols * rows;

  const stepX = width / cols;
  const stepY = height / rows;
  const jitterX = stepX * 0.36;
  const jitterY = stepY * 0.36;
  const padX = Math.min(2, stepX * 0.12);
  const padY = Math.min(2, stepY * 0.12);

  const points = new Float64Array(cellCount * 2);
  let idx = 0;
  for (let r = 0; r < rows; r++) {
    const baseY = (r + 0.5) * stepY;
    // Slight row stagger produces more isotropic hexagonal-like Voronoi cells
    const rowShift = (r & 1) === 1 ? stepX * 0.25 : -stepX * 0.25;
    for (let c = 0; c < cols; c++) {
      const baseX = (c + 0.5) * stepX + rowShift;
      const x = clamp(baseX + rng.range(-jitterX, jitterX), padX, width - padX);
      const y = clamp(baseY + rng.range(-jitterY, jitterY), padY, height - padY);
      points[idx * 2] = x;
      points[idx * 2 + 1] = y;
      idx++;
    }
  }

  // Pass 1: initial triangulation -> 1 Lloyd relaxation iteration
  const firstPass = buildDualFromPoints(points, cellCount, width, height);
  for (let i = 0; i < cellCount; i++) {
    const poly = firstPass.cellPolygons[i];
    if (poly.length >= 3) {
      const [mx, my] = polygonCentroid(poly);
      if (Number.isFinite(mx) && Number.isFinite(my)) {
        // Blend 0.85 toward centroid to retain organic irregularity while eliminating slivers
        const nx = points[i * 2] * 0.15 + mx * 0.85;
        const ny = points[i * 2 + 1] * 0.15 + my * 0.85;
        points[i * 2] = clamp(nx, padX, width - padX);
        points[i * 2 + 1] = clamp(ny, padY, height - padY);
      }
    }
  }

  // Pass 2: final dual topology after relaxation
  const finalDual = buildDualFromPoints(points, cellCount, width, height);

  const cellCenters: Vec2[] = new Array(cellCount);
  for (let i = 0; i < cellCount; i++) {
    cellCenters[i] = [points[i * 2], points[i * 2 + 1]];
  }

  // Coarse spatial lookup table (for O(1) hint-free findCell entry points)
  const gridCols = Math.max(16, Math.min(64, Math.round(cols * 0.5)));
  const gridRows = Math.max(10, Math.min(48, Math.round(rows * 0.5)));
  const gridSeeds = new Int32Array(gridCols * gridRows).fill(-1);

  for (let i = 0; i < cellCount; i++) {
    const gx = Math.min(gridCols - 1, Math.max(0, Math.floor((points[i * 2] / width) * gridCols)));
    const gy = Math.min(
      gridRows - 1,
      Math.max(0, Math.floor((points[i * 2 + 1] / height) * gridRows)),
    );
    const bucket = gy * gridCols + gx;
    if (gridSeeds[bucket] === -1) {
      gridSeeds[bucket] = i;
    }
  }

  // Fill any empty coarse bucket from nearest populated neighbor bucket
  let lastValid = 0;
  for (let b = 0; b < gridSeeds.length; b++) {
    if (gridSeeds[b] !== -1) {
      lastValid = gridSeeds[b];
    } else {
      gridSeeds[b] = lastValid;
    }
  }

  const { cellNeighbors, cellPolygons, cellIsBoundary } = finalDual;

  const findCell = (x: number, y: number, hintCellId?: number): number => {
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      x < 0 ||
      x > width ||
      y < 0 ||
      y > height
    ) {
      return -1;
    }

    let curr: number;
    if (
      hintCellId !== undefined &&
      hintCellId >= 0 &&
      hintCellId < cellCount
    ) {
      curr = hintCellId;
    } else {
      const gx = Math.min(gridCols - 1, Math.max(0, Math.floor((x / width) * gridCols)));
      const gy = Math.min(gridRows - 1, Math.max(0, Math.floor((y / height) * gridRows)));
      curr = gridSeeds[gy * gridCols + gx];
    }

    let dx = points[curr * 2] - x;
    let dy = points[curr * 2 + 1] - y;
    let bestDistSq = dx * dx + dy * dy;

    // Greedy walk along Delaunay adjacency (guaranteed to reach global nearest site)
    const maxSteps = Math.max(512, cellCount);
    for (let step = 0; step < maxSteps; step++) {
      const nbs = cellNeighbors[curr];
      let next = -1;
      for (let j = 0; j < nbs.length; j++) {
        const nb = nbs[j];
        dx = points[nb * 2] - x;
        dy = points[nb * 2 + 1] - y;
        const d2 = dx * dx + dy * dy;
        if (d2 < bestDistSq) {
          bestDistSq = d2;
          next = nb;
        }
      }
      if (next === -1) {
        break;
      }
      curr = next;
    }

    return curr;
  };

  return {
    width,
    height,
    cellCount,
    seed,
    points,
    cellCenters,
    cellPolygons,
    cellNeighbors,
    cellIsBoundary,
    findCell,
  };
}
