import type { BiomeId, MapDocumentV1, MeshData } from '../../schema';
import { ALL_SETTLEMENT_KINDS, type SettlementKind } from '../../schema';
import { metersToNormalizedElevation, normalizedElevationToMeters } from '../elevationScale';
import { getOrBuildBaseElevation, computePhysicalSnowlineMeters } from '../world/meshAndElevation';
import { createSimplex2D, fbm2D } from '../noise';
import { formBasinsAndBays } from '../world/settlementRelief';
import { createPrng } from '../prng';
import { restoreLandCorridors } from './landCorridors';
import type { GeographySite, ReconstructionPlan, TerrainRaster } from './types';

export interface TerrainConstraints {
  sites: GeographySite[];
  preferredPairs?: ReconstructionPlan['preferredPairs'];
  raster?: TerrainRaster;
}
export const isSettlement = (kind: string): kind is SettlementKind =>
  (ALL_SETTLEMENT_KINDS as readonly string[]).includes(kind);

const zones: Partial<Record<GeographySite['kind'], BiomeId>> = {
  tundra: 'tundra', taiga: 'taiga', forest: 'temperate_forest', tropical_forest: 'tropical_forest',
  desert: 'desert', wetland: 'wetland', farmland: 'farmland', plains: 'grassland', snow: 'snow',
};

/** Fit the relief to the source before drainage, realm expansion and pathfinding.
 * Cartographic positions are constraints: the land can move, the points never do. */
export function fitTerrain(doc: MapDocumentV1, mesh: MeshData, elevation: Float64Array,
  { sites, raster, preferredPairs }: TerrainConstraints) {
  const { width, height, cellCount: n, cellCenters: centers, cellNeighbors } = mesh;
  const { seed, params } = doc.generator;
  const sea = params.seaLevel;
  const terrain = raster ? null : getOrBuildBaseElevation(mesh, seed, 'single-continent', params.roughness, sea);
  const noise = createSimplex2D(createPrng(seed).fork('shore'));
  const step = Math.sqrt(width * height / n);
  const side = Math.min(width, height);
  const land = new Uint8Array(n), white = new Uint8Array(n);
  const group = new Int32Array(n);
  const climate = new Map<number, BiomeId>();
  const strength = new Float32Array(n);
  const rough = new Float32Array(n);
  const forceLand = new Set<number>(), forceWater = new Set<number>();
  const mapped = sites.map(s => ({...s, x: s.nx * width, y: s.ny * height,
    id: mesh.findCell(s.nx * width, s.ny * height) }));
  for (let i = 0; i < n; i++) {
    const [x, y] = centers[i];
    rough[i] = fbm2D(noise, x / side * 14, y / side * 14, { octaves: 4 });
    if (raster) {
      const px = Math.min(raster.width - 1, Math.floor(x / width * raster.width));
      const py = Math.min(raster.height - 1, Math.floor(y / height * raster.height));
      land[i] = raster.land[py * raster.width + px];
      white[i] = raster.ice[py * raster.width + px];
      group[i] = raster.groups?.[py * raster.width + px] ?? 0;
    } else {
      land[i] = Number(terrain![i] >= sea);
    }
  }

  for (const site of mapped) {
    const { kind, id, x, y } = site;
    const biome = zones[kind];
    const settlement = isSettlement(kind);
    if (id < 0) throw new Error('位置超出画布 · ' + site.name);
    if (settlement || kind === 'snow' || kind === 'mountain' || kind === 'island' ||
        (!raster && (biome || ['polity', 'province', 'continent', 'hill', 'plateau', 'basin', 'peninsula'].includes(kind)))) forceLand.add(id);
    if (kind === 'lake' || (!raster && kind === 'sea')) forceWater.add(id);
    // A point near a Voronoi corner can be clipped off by coastline smoothing.
    // Keep only the immediate supporting bank, without translating the point.
    if (settlement && raster) {
      const limit = Math.hypot(centers[id][0] - x, centers[id][1] - y) + step * 0.24;
      for (const nb of cellNeighbors[id]) {
        if (Math.hypot(centers[nb][0] - x, centers[nb][1] - y) < limit) forceLand.add(nb);
      }
    }
    const radius = side * (kind === 'continent' ? 0.24 : kind === 'polity' ? 0.13 :
      kind === 'port' ? 0.022 : settlement ? 0.042 : 0.075);
    const extent = Math.max(step * 1.8, radius);
    if (!biome && (raster || !forceLand.has(id))) continue;
    for (let i = 0; i < n; i++) {
      const dx = centers[i][0] - x, dy = centers[i][1] - y;
      if (Math.abs(dx) > extent * 1.65 || Math.abs(dy) > extent * 1.65) continue;
      const d = Math.hypot(dx, dy) / (1 + 0.32 * rough[i]);
      if (!raster && forceLand.has(id) && kind !== 'island' && d < extent) land[i] = 1;
      if (!biome) continue;
      const reach = kind === 'snow' && raster && white[id] ? step * 1.6 :
        extent * (kind === 'snow' ? 0.65 : kind === 'tropical_forest' ? 2 : 1.54);
      const influence = i === id ? 2 : 1 - d / reach;
      if (influence > strength[i]) {
        climate.set(i, biome);
        strength[i] = influence;
      }
    }
  }

  if (!raster) {
    // Carve sea corridors first, then disconnected island cores. Preserve straits
    // where neighbouring islands would otherwise coalesce into a land bridge.
    const waters = mapped.filter(s => ['island', 'lake', 'sea'].includes(s.kind));
    const islands = waters.filter(s => s.kind === 'island');
    const inland = mapped.filter(s => forceLand.has(s.id));
    for (const site of waters) {
      const radius = site.kind === 'lake' ? step * 1.35 : site.kind === 'island' ?
        Math.max(3.3 * step, side * 0.058) : Math.max(step * 1.5, Math.min(side * 0.10,
          ...inland.map(s => Math.hypot(s.x - site.x, s.y - site.y) * 0.7)));
      for (let i = 0; i < n; i++) {
        if (Math.hypot(centers[i][0] - site.x, centers[i][1] - site.y) < radius * (1 + 0.14 * rough[i])) land[i] = 0;
      }
    }
    const cores = new Set<number>();
    for (const a of islands) {
      cores.add(a.id);
      const radius = Math.min(side * 0.033, ...islands.filter(b => b !== a)
        .map(b => Math.hypot(a.x - b.x, a.y - b.y) * 0.33));
      for (let i = 0; i < n; i++) {
        if (Math.hypot(centers[i][0] - a.x, centers[i][1] - a.y) < radius * (1 + 0.22 * rough[i])) cores.add(i);
      }
    }
    // A Euclidean water ring may be bridged by a long Delaunay edge.
    // Keep an actual gap in the same adjacency graph used by the road planner.
    for (const i of cores) {
      land[i] = 1;
      for (const nb of cellNeighbors[i]) if (!cores.has(nb)) land[nb] = 0;
    }
  }
  for (const id of forceWater) {
    if (forceLand.has(id)) throw new Error('陆地和水域坐标在同一格，请分开坐标或提高精度');
    land[id] = 0;
  }
  for (const id of forceLand) land[id] = 1;
  if (raster?.groups) {
    // Ensure two different source components still have water between them on
    // the coarser mesh. Keep shore cells pinned by supplied settlements.
    const sizes = new Map<number, number>();
    for (const g of group) sizes.set(g, (sizes.get(g) ?? 0) + 1);
    const peninsulas = new Set(mapped.filter(s => s.kind === 'peninsula').map(s => group[s.id]));
    for (let i = 0; i < n; i++) {
      if (!land[i] || !group[i]) continue;
      for (const j of cellNeighbors[i]) {
        if (!land[j] || !group[j] || group[i] === group[j]) continue;
        if (peninsulas.has(group[i]) || peninsulas.has(group[j])) continue;
        const cut = sizes.get(group[i])! >= sizes.get(group[j])! ? i : j;
        if (!forceLand.has(cut)) land[cut] = 0;
        else if (!forceLand.has(cut === i ? j : i)) land[cut === i ? j : i] = 0;
      }
    }
  }
  if (raster && preferredPairs?.length) restoreLandCorridors(mesh,raster,{sites,preferredPairs},land,forceWater);
  // Text, hatching and heraldry within a landmass can resemble the ocean.
  // Repair small enclosed gaps, conserving declared lakes and actual open sea.
  if (raster) {
    const seen = new Uint8Array(n);
    const lakes = new Set(mapped.filter(a => a.kind === 'lake').map(a => a.id));
    for (let i = 0; i < n; i++) {
      if (seen[i] || land[i]) continue;
      const gap = [i];
      seen[i] = 1;
      let enclosed = true;
      let aroundTown = false;
      for (let j = 0; j < gap.length; j++) {
        const u = gap[j];
        if (mesh.cellIsBoundary[u] || lakes.has(u)) enclosed = false;
        for (const v of cellNeighbors[u]) {
          if (forceLand.has(v)) aroundTown = true;
          if (seen[v] || land[v]) continue;
          seen[v] = 1;
          gap.push(v);
        }
      }
      if (enclosed && (gap.length <= 4 || (aroundTown && gap.length < n * 0.004))) {
        for (const id of gap) land[id] = 1;
      }
    }
  }

  for (let i = 0; i < n; i++) {
    if (!land[i]) {
      elevation[i] = Math.max(0, sea - (cellNeighbors[i].some(j => land[j]) ? 0.026 : 0.14) + rough[i] * 0.018);
      climate.delete(i);
      continue;
    }
    const local = normalizedElevationToMeters(elevation[i], sea);
    const meters = Math.max(local, 245 + 140 * rough[i]);
    const coast = cellNeighbors[i].some(j => !land[j]);
    elevation[i] = metersToNormalizedElevation(coast && meters < 800 ? meters * 0.48 : meters, sea);
    const mappedSnow = white[i] || cellNeighbors[i].filter(j => white[j]).length >= 4;
    if (mappedSnow || meters >= computePhysicalSnowlineMeters(centers[i][1] / height)) climate.set(i, 'snow');
  }
  if (!raster) {
    const targets = mapped.filter(a => a.kind === 'sea' || a.kind === 'island' || a.kind === 'port');
    const inlets = targets.flatMap(a => {
      let start: number | undefined = a.id;
      if (a.kind === 'island') {
        let best = Infinity;
        start = undefined;
        for (let i = 0; i < n; i++) {
          if (land[i]) continue;
          const d = Math.hypot(centers[i][0] - a.x, centers[i][1] - a.y);
          if (d < best) { start = i; best = d; }
        }
      } else if (a.kind === 'port') {
        start = cellNeighbors[a.id].filter(j => !forceLand.has(j))
          .sort((l,r) => elevation[l] - elevation[r])[0];
      }
      if (start === undefined) return [];
      return [{ kind: 'sea' as const, position: centers[start], radius: step * 1.45 }];
    });
    formBasinsAndBays(mesh, elevation, sea, Array.from(forceLand, id => ({
      kind: 'landmark', position: centers[id],
    })), inlets, side / 1000, false);
    for (const id of forceWater) elevation[id] = sea - 0.05;
    for (const id of climate.keys()) if (elevation[id] < sea) climate.delete(id);
  }
  return climate;
}
