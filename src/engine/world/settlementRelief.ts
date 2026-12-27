import type { MeshData } from '../../schema/engine-contract';
import type { SettlementEntity } from '../../schema/types';
import type { SculptElevationAnchor } from './documentBuilder';
import { clamp, dist } from '../geometry';
import { MinHeap } from '../heap';
import { metersToNormalizedElevation, normalizedElevationToMeters } from '../elevationScale';

/** Reserve the actual settlement cells, then connect bays to boundary-connected
 * water through the least excavation. Never use a landlocked lake as a coast. */
export function formBasinsAndBays(
  mesh: MeshData,
  height: Float64Array,
  sea: number,
  sites: readonly Pick<SettlementEntity, 'position' | 'kind'>[],
  anchors: readonly SculptElevationAnchor[],
  scale: number,
  fill: boolean,
): void {
  const { cellCount: n, cellCenters: points, cellNeighbors: neighbors } = mesh;
  const reserved = new Uint8Array(n);
  const occupied = new Uint8Array(n);
  const cityDistance = new Float64Array(n).fill(Infinity);
  for (const site of sites) {
    const id = mesh.findCell(...site.position);
    if (id < 0) continue;
    const major = site.kind === 'capital' || site.kind === 'city' || site.kind === 'port';
    occupied[id] = reserved[id] = 1;
    if (major) cityDistance[id] = 0;
    else if (fill) {
      // Smaller settlements occupy a pass or terrace, never the summit.
      height[id] = Math.min(height[id], metersToNormalizedElevation(site.kind === 'fortress' ? 1320 : 860, sea));
    }
    for (let i = 0; i < n; i++) {
      const d = dist(points[i], site.position) / scale;
      if (d < (site.kind === 'port' ? 13 : major ? 28 : 14)) reserved[i] = 1;
      if (major && d < cityDistance[i]) cityDistance[i] = d;
    }
  }

  for (let i = 0; i < n; i++) {
    if (reserved[i] && fill) height[i] = Math.max(height[i], metersToNormalizedElevation(125, sea));
    if (height[i] < sea || cityDistance[i] > 52) continue;
    const h = normalizedElevationToMeters(height[i], sea);
    const plain = 130 + 438 * Math.tanh(h / 845) + Math.min(30, cityDistance[i]) * 1.65;
    const t = clamp((cityDistance[i] - 30) / 22, 0, 1);
    height[i] = metersToNormalizedElevation(plain + (h - plain) * t * t * (3 - 2 * t), sea);
  }

  const inlets = anchors.filter(a => a.kind === 'sea');
  if (!inlets.length) return;
  const ocean = new Uint8Array(n);
  const wet: number[] = [];
  for (let i = 0; i < n; i++) {
    if (mesh.cellIsBoundary[i] && height[i] < sea) {
      ocean[i] = 1;
      wet.push(i);
    }
  }
  for (let j = 0; j < wet.length; j++) {
    for (const v of neighbors[wet[j]]) {
      if (ocean[v] || height[v] >= sea) continue;
      ocean[v] = 1;
      wet.push(v);
    }
  }
  for (const a of inlets) {
    const start = mesh.findCell(...a.position);
    if (start < 0 || ocean[start]) continue;
    // An inlet can touch the outskirts of a settlement. Only the actual
    // settlement cell is non-negotiable at the head of the bay.
    if (!occupied[start]) reserved[start] = 0;
    const reach = 300 * scale;
    if (fill && !wet.some(i => dist(a.position, points[i]) <= reach) &&
      Math.min(a.position[0], mesh.width - a.position[0], a.position[1], mesh.height - a.position[1]) > reach) continue;
    const cost = new Float64Array(n).fill(Infinity);
    const prev = new Int32Array(n).fill(-1);
    const heap = new MinHeap();
    const seen = new Uint8Array(n);
    cost[start] = 0;
    heap.push(start, 0);
    let mouth = -1;
    while (heap.size) {
      const u = heap.pop();
      if (seen[u]) continue;
      seen[u] = 1;
      if (ocean[u] || mesh.cellIsBoundary[u]) { mouth = u; break; }
      for (const v of neighbors[u]) {
        if (seen[v] || occupied[v]) continue;
        const cut = Math.max(0, height[v] - sea);
        const next = cost[u] + dist(points[u], points[v]) * (1 + 4 * cut + 14 * cut * cut + 20 * reserved[v]);
        if (next >= cost[v]) continue;
        cost[v] = next;
        prev[v] = u;
        heap.push(v, next);
      }
    }
    const sink = (i: number, depth: number) => {
      if (reserved[i]) return;
      height[i] = Math.min(height[i], Math.max(0, sea - depth));
      if (!ocean[i]) { ocean[i] = 1; wet.push(i); }
    };
    for (let i = mouth; i >= 0; i = prev[i]) {
      if (!occupied[i]) reserved[i] = 0;
      sink(i, 0.1);
      // An irregular, flared tidal mouth, one or two cells across inland.
      for (const v of neighbors[i]) {
        const spread = clamp(a.radius / scale, 18, 42) * scale;
        if (dist(points[v], a.position) < spread * 0.72 ||
          dist(points[i], points[v]) < spread * (0.36 + 0.28 * cost[i] / Math.max(1, cost[mouth]))) {
          sink(v, 0.04);
        }
      }
    }
  }
}
