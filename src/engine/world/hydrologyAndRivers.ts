/**
 * World Map Studio — Stage 3: Priority-Flood Hydrology, Downhill River Tracing, Coastline Clipping & Lake Classification
 *
 * Pure TypeScript, zero DOM / React dependencies, 100% deterministic.
 */

import type {
  MeshData,
  RenderedCoastline,
  RenderedRiver,
} from '../../schema/engine-contract';
import type {
  BiomeId,
  MapDocumentV1,
  Vec2,
} from '../../schema/types';
import {
  chaikinSmoothClosed,
  chaikinSmoothOpen,
  clamp,
  clamp01,
  computeBBox,
  dist,
  extractBoundaryRings,
  pointInPolygon,
  pointToSegmentDistance,
  polygonArea,
  stripClosingDuplicate,
} from '../geometry';
import { MinHeap } from '../heap';
import { generateRiverName } from '../names';
import {
  createSimplex2D,
  fbm2D,
  normalizeContinentTemplate,
} from '../noise';
import { createPrng } from '../prng';
import {
  type BuildRenderSceneOptions,
  type HydroCoreStageData,
  type HydrologyStageData,
  hydroCoreCache,
  hydroCache,
  fingerprintElevationOverrides,
  fingerprintCellOverrides,
  fingerprintCustomLakes,
  fingerprintCustomRivers,
  extractCustomGeographyFromDoc,
  mergeNaturalAndCustomLakeCoastlines,
  computeStrahlerRiverWidths,
  getOrBuildMesh,
  getOrBuildBaseElevation,
  classifyBiome,
  computePhysicalSnowlineMeters,
} from './meshAndElevation';
import { normalizedElevationToMeters, buildBathymetryAndContours } from './contoursAndBathymetry';
import { scatterFeatureSymbols } from './civilizationAndRoutes';

export { computePhysicalSnowlineMeters };

function segmentRingFirstCrossing(
  a: Vec2,
  b: Vec2,
  ring: readonly Vec2[],
): { t: number; pt: Vec2 } | null {
  const open = stripClosingDuplicate(ring);
  const len = open.length;
  if (len < 3) return null;

  const rx = b[0] - a[0];
  const ry = b[1] - a[1];
  let bestT = Infinity;
  let bestPt: Vec2 | null = null;

  for (let i = 0; i < len; i += 1) {
    const c = open[i];
    const d = open[(i + 1) % len];
    const sx = d[0] - c[0];
    const sy = d[1] - c[1];
    const denom = rx * sy - ry * sx;
    if (Math.abs(denom) <= 1e-10) continue;
    const qpx = c[0] - a[0];
    const qpy = c[1] - a[1];
    const t = (qpx * sy - qpy * sx) / denom;
    const u = (qpx * ry - qpy * rx) / denom;
    if (t >= -1e-6 && t <= 1 + 1e-6 && u >= -1e-6 && u <= 1 + 1e-6) {
      const clampedT = clamp(t, 0, 1);
      if (clampedT < bestT) {
        bestT = clampedT;
        bestPt = [a[0] + rx * clampedT, a[1] + ry * clampedT];
      }
    }
  }

  return bestPt ? { t: bestT, pt: bestPt } : null;
}

function findFirstCoastlineCrossing(
  a: Vec2,
  b: Vec2,
  rings: readonly RenderedCoastline[],
  ignoreId?: string,
): { t: number; pt: Vec2; id: string } | null {
  const minX = Math.min(a[0], b[0]) - 1;
  const maxX = Math.max(a[0], b[0]) + 1;
  const minY = Math.min(a[1], b[1]) - 1;
  const maxY = Math.max(a[1], b[1]) + 1;
  let best: { t: number; pt: Vec2; id: string } | null = null;

  for (let i = 0; i < rings.length; i += 1) {
    const r = rings[i];
    if (ignoreId && r.id === ignoreId) continue;
    const bb = r.bbox;
    if (maxX < bb[0] || minX > bb[2] || maxY < bb[1] || minY > bb[3]) continue;
    const hit = segmentRingFirstCrossing(a, b, r.points);
    if (hit && (!best || hit.t < best.t)) {
      best = { t: hit.t, pt: hit.pt, id: r.id };
    }
  }
  return best;
}

function minDistToClosedRingEdges(pt: Vec2, ring: readonly Vec2[]): number {
  const open = stripClosingDuplicate(ring);
  const len = open.length;
  if (len < 2) return Infinity;
  let best = Infinity;
  for (let i = 0; i < len; i += 1) {
    const d = pointToSegmentDistance(pt, open[i], open[(i + 1) % len]);
    if (d < best) best = d;
  }
  return best;
}

function nearestPointOnClosedRing(
  pt: Vec2,
  ring: readonly Vec2[],
): { pt: Vec2; dist: number } | null {
  const open = stripClosingDuplicate(ring);
  const len = open.length;
  if (len < 2) return null;
  let bestD2 = Infinity;
  let bestPt: Vec2 | null = null;
  for (let i = 0; i < len; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % len];
    const vx = b[0] - a[0];
    const vy = b[1] - a[1];
    const lenSq = vx * vx + vy * vy;
    const t =
      lenSq <= 1e-12
        ? 0
        : clamp(((pt[0] - a[0]) * vx + (pt[1] - a[1]) * vy) / lenSq, 0, 1);
    const px = a[0] + vx * t;
    const py = a[1] + vy * t;
    const dx = pt[0] - px;
    const dy = pt[1] - py;
    const d2 = dx * dx + dy * dy;
    if (d2 < bestD2) {
      bestD2 = d2;
      bestPt = [px, py];
    }
  }
  return bestPt ? { pt: bestPt, dist: Math.sqrt(bestD2) } : null;
}

function nearestPointOnCoastlines(
  pt: Vec2,
  rings: readonly RenderedCoastline[],
  ignoreId?: string,
): { pt: Vec2; dist: number; id: string } | null {
  let best: { pt: Vec2; dist: number; id: string } | null = null;
  for (let i = 0; i < rings.length; i += 1) {
    const r = rings[i];
    if (ignoreId && r.id === ignoreId) continue;
    const hit = nearestPointOnClosedRing(pt, r.points);
    if (hit && (!best || hit.dist < best.dist)) {
      best = { pt: hit.pt, dist: hit.dist, id: r.id };
    }
  }
  return best;
}

/** A smoothed shoreline may fall in an uphill cell. Follow the first
 * reachable shoreline without extending a river into the lake interior. */
function downhillLakeMouth(
  from: Vec2,
  lake: RenderedCoastline | null | undefined,
  lakes: readonly RenderedCoastline[],
  maxDistance: number,
  downhill: (p: Vec2) => boolean,
): Vec2 | null {
  if (!lake) return null;
  const nearest = nearestPointOnClosedRing(from, lake.points);
  if (!nearest || nearest.dist > maxDistance) return null;
  let best: Vec2 | null = null;
  for (const p of [nearest.pt, ...lake.points]) {
    if (dist(p, from) > maxDistance) continue;
    const hit = findFirstCoastlineCrossing(from, p, lakes);
    const q = hit?.pt ?? p;
    if (!downhill(q)) continue;
    best = q;
    maxDistance = dist(q, from);
    if (maxDistance <= nearest.dist + 1e-6) break;
  }
  return best;
}

function isPointInsideAnyCoastline(
  pt: Vec2,
  rings: readonly RenderedCoastline[],
  ignoreId?: string,
): RenderedCoastline | null {
  for (let i = 0; i < rings.length; i += 1) {
    const r = rings[i];
    if (ignoreId && r.id === ignoreId) continue;
    const bb = r.bbox;
    if (pt[0] < bb[0] || pt[0] > bb[2] || pt[1] < bb[1] || pt[1] > bb[3]) continue;
    if (pointInPolygon(pt, r.points)) return r;
  }
  return null;
}

function isPointDeepInsideAnyLake(
  pt: Vec2,
  lakes: readonly RenderedCoastline[],
  maxRimTol = 1.2,
): boolean {
  for (let i = 0; i < lakes.length; i += 1) {
    const lk = lakes[i];
    const bb = lk.bbox;
    if (pt[0] < bb[0] || pt[0] > bb[2] || pt[1] < bb[1] || pt[1] > bb[3]) continue;
    if (pointInPolygon(pt, lk.points) && minDistToClosedRingEdges(pt, lk.points) > maxRimTol) {
      return true;
    }
  }
  return false;
}

function segmentCrossesLakeInterior(
  a: Vec2,
  b: Vec2,
  lakes: readonly RenderedCoastline[],
  maxRimTol = 1.2,
): boolean {
  if (lakes.length === 0) return false;
  const mid: Vec2 = [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5];
  if (isPointDeepInsideAnyLake(mid, lakes, maxRimTol)) return true;
  const q1: Vec2 = [a[0] * 0.75 + b[0] * 0.25, a[1] * 0.75 + b[1] * 0.25];
  const q3: Vec2 = [a[0] * 0.25 + b[0] * 0.75, a[1] * 0.25 + b[1] * 0.75];
  return (
    isPointDeepInsideAnyLake(q1, lakes, maxRimTol) ||
    isPointDeepInsideAnyLake(q3, lakes, maxRimTol)
  );
}

function runPriorityFlood(
  mesh: MeshData,
  elevation: Float64Array,
  seedMask: Uint8Array,
  seedElevation: Float64Array,
  isLand: Uint8Array,
): { filled: Float64Array; downhill: Int32Array } {
  const n = mesh.cellCount;
  const filled = new Float64Array(n);
  const downhill = new Int32Array(n).fill(-1);
  const visited = new Uint8Array(n);
  const heap = new MinHeap(n);

  for (let i = 0; i < n; i += 1) {
    if (seedMask[i] === 1) {
      visited[i] = 1;
      filled[i] = seedElevation[i];
      heap.push(i, seedElevation[i]);
    }
  }

  // Fallback for 100% land maps (seaLevel === 0 and 0 lakes): map boundary cells act as outlets
  if (heap.size === 0) {
    for (let i = 0; i < n; i += 1) {
      if (mesh.cellIsBoundary[i] === 1) {
        visited[i] = 1;
        filled[i] = elevation[i];
        heap.push(i, elevation[i]);
      }
    }
  }

  const FILL_EPS = 1e-4;
  while (heap.size > 0) {
    const u = heap.pop();
    const uElev = filled[u];
    const nbs = mesh.cellNeighbors[u];
    for (let j = 0; j < nbs.length; j += 1) {
      const v = nbs[j];
      if (visited[v] === 0) {
        visited[v] = 1;
        const vElev = Math.max(elevation[v], uElev + FILL_EPS);
        filled[v] = vElev;
        downhill[v] = u;
        heap.push(v, vElev);
      }
    }
  }

  // Refine downhill pointer to steepest strictly-lower neighbor (preserves strict DAG monotonicity)
  for (let i = 0; i < n; i += 1) {
    if (isLand[i] === 0) continue;
    const myElev = filled[i];
    const nbs = mesh.cellNeighbors[i];
    let bestNb = downhill[i];
    let bestSlope = -1;
    const ix = mesh.points[i * 2];
    const iy = mesh.points[i * 2 + 1];
    for (let j = 0; j < nbs.length; j += 1) {
      const nb = nbs[j];
      const drop = myElev - filled[nb];
      if (drop > 0) {
        const d = Math.hypot(mesh.points[nb * 2] - ix, mesh.points[nb * 2 + 1] - iy);
        const slope = drop / Math.max(1e-3, d);
        if (slope > bestSlope) {
          bestSlope = slope;
          bestNb = nb;
        }
      }
    }
    downhill[i] = bestNb;
  }

  return { filled, downhill };
}

export function getOrBuildHydroCoreStage(
  doc: MapDocumentV1,
  mesh: MeshData,
  skipHydrology: boolean,
): HydroCoreStageData {
  const { width, height } = doc.coordinateSystem;
  const { seed, params } = doc.generator;
  const safeTemplate = normalizeContinentTemplate(params.template);
  const elevOvSig = fingerprintElevationOverrides(doc.overrides.cells);
  const customGeo = extractCustomGeographyFromDoc(doc);
  const customLakesSig = fingerprintCustomLakes(customGeo?.lakes);
  const customRiversSig = fingerprintCustomRivers(customGeo?.rivers);
  const coreKey = `${seed}|${width}|${height}|${mesh.cellCount}|${safeTemplate}|${params.roughness.toFixed(4)}|${params.seaLevel.toFixed(4)}|${params.moisture.toFixed(4)}|${params.hydrologyModel ?? "classic"}|${elevOvSig}|cl=${customLakesSig}|cr=${customRiversSig}${skipHydrology ? '|fast' : ''}`;

  if (!skipHydrology) {
    const cached = hydroCoreCache.get(coreKey);
    if (cached) return cached;
  }

  const baseElevation = getOrBuildBaseElevation(
    mesh,
    seed,
    safeTemplate,
    params.roughness,
    params.seaLevel,
  );
  const n = mesh.cellCount;
  const seaLevel = clamp01(params.seaLevel);

  // Apply template floor guard (blank-ocean starts strictly underwater before sparse user edits)
  const elevation = new Float64Array(baseElevation);
  if (safeTemplate === 'blank-ocean') {
    const maxOceanBase = Math.max(0, seaLevel - 0.04);
    for (let i = 0; i < n; i++) {
      if (elevation[i] > maxOceanBase) {
        elevation[i] = maxOceanBase;
      }
    }
  }

  // Apply sparse cell elevation overrides
  const cellOverrides = doc.overrides.cells;
  for (const key of Object.keys(cellOverrides)) {
    const cid = Number(key);
    if (!Number.isInteger(cid) || cid < 0 || cid >= n) continue;
    const ov = cellOverrides[key];
    if (!ov) continue;
    let e = elevation[cid];
    if (ov.elevation !== undefined) {
      e = ov.elevation;
    }
    if (ov.elevationDelta !== undefined) {
      e += ov.elevationDelta;
    }
    elevation[cid] = clamp01(e);
  }

  // Classify natural water vs land: BFS from boundary water cells marks true Ocean;
  // enclosed water pockets become natural inland Lakes.
  const isWater = new Uint8Array(n);
  const isOcean = new Uint8Array(n);
  const isLake = new Uint8Array(n);
  const isLand = new Uint8Array(n);
  const queue = new Int32Array(n);
  let qHead = 0;
  let qTail = 0;

  for (let i = 0; i < n; i++) {
    // At seaLevel === 0 treat all cells as land; at seaLevel === 1 treat all as water
    const water = seaLevel >= 1 ? true : seaLevel <= 0 ? false : elevation[i] < seaLevel;
    if (water) {
      isWater[i] = 1;
      if (mesh.cellIsBoundary[i] === 1) {
        isOcean[i] = 1;
        queue[qTail++] = i;
      }
    } else {
      isLand[i] = 1;
    }
  }

  while (qHead < qTail) {
    const u = queue[qHead++];
    const nbs = mesh.cellNeighbors[u];
    for (let j = 0; j < nbs.length; j++) {
      const nb = nbs[j];
      if (isWater[nb] === 1 && isOcean[nb] === 0) {
        isOcean[nb] = 1;
        queue[qTail++] = nb;
      }
    }
  }

  const naturalLakeIds: number[] = [];
  for (let i = 0; i < n; i++) {
    if (isWater[i] === 1 && isOcean[i] === 0) {
      isLake[i] = 1;
      naturalLakeIds.push(i);
    }
  }

  // Unify procedural natural lakes + boolean-merged smooth (>= 36-vertex) custom lakes BEFORE Priority-Flood!
  const smoothPasses = skipHydrology ? 1 : 2;
  const rawNaturalLakeBoundary = extractBoundaryRings(naturalLakeIds, mesh.cellPolygons);
  const lakes: RenderedCoastline[] = skipHydrology
    ? [
        ...rawNaturalLakeBoundary.outerRings
          .map((ring) => chaikinSmoothClosed(ring, smoothPasses, width, height))
          .filter((ring) => ring.length >= 4)
          .map((ring) => ({
            ring,
            area: polygonArea(ring),
            bbox: computeBBox(ring),
          }))
          .filter((item) => item.area > 8)
          .sort((a, b) => b.area - a.area)
          .map((item, idx) => ({
            id: `lake_${idx}`,
            points: item.ring,
            isLake: true,
            isIsland: false,
            area: item.area,
            bbox: item.bbox,
          })),
      ]
    : mergeNaturalAndCustomLakeCoastlines(
        rawNaturalLakeBoundary.outerRings,
        customGeo?.lakes,
        width,
        height,
        5,
      );

  // Inject ALL unified lakes (procedural + custom) as true hydrological sinks (`isLake = 1, isLand = 0`)
  const lakeIdOfCell = new Int32Array(n).fill(-1);
  const lakeCells: number[][] = lakes.map(() => []);

  for (let lkIdx = 0; lkIdx < lakes.length; lkIdx += 1) {
    const lake = lakes[lkIdx];
    const [x0, y0, x1, y1] = lake.bbox;
    for (let i = 0; i < n; i += 1) {
      if (isOcean[i] === 1) continue;
      const px = mesh.points[i * 2];
      const py = mesh.points[i * 2 + 1];
      if (px < x0 || px > x1 || py < y0 || py > y1) continue;
      if (pointInPolygon([px, py], lake.points)) {
        isLake[i] = 1;
        isLand[i] = 0;
        isWater[i] = 1;
        lakeIdOfCell[i] = lkIdx;
        lakeCells[lkIdx].push(i);
      }
    }

    // Ensure even compact custom lakes (< 1 Voronoi cell spacing) register at least 1 sink cell
    if (lakeCells[lkIdx].length === 0) {
      const cx = (x0 + x1) * 0.5;
      const cy = (y0 + y1) * 0.5;
      const nearest = mesh.findCell(cx, cy);
      if (nearest >= 0 && nearest < n && isOcean[nearest] === 0 && lakeIdOfCell[nearest] < 0) {
        isLake[nearest] = 1;
        isLand[nearest] = 0;
        isWater[nearest] = 1;
        lakeIdOfCell[nearest] = lkIdx;
        lakeCells[lkIdx].push(nearest);
      }
    }
  }

  // Re-attach any remaining natural lake cell whose center slipped outside a smoothed ring
  for (let i = 0; i < n; i += 1) {
    if (isLake[i] === 1 && lakeIdOfCell[i] < 0 && lakes.length > 0) {
      const pt: Vec2 = [mesh.points[i * 2], mesh.points[i * 2 + 1]];
      let bestLk = -1;
      let bestD = Infinity;
      for (let lkIdx = 0; lkIdx < lakes.length; lkIdx += 1) {
        const d = minDistToClosedRingEdges(pt, lakes[lkIdx].points);
        if (d < bestD) {
          bestD = d;
          bestLk = lkIdx;
        }
      }
      if (bestLk >= 0 && bestD <= 26) {
        lakeIdOfCell[i] = bestLk;
        lakeCells[bestLk].push(i);
      }
    }
  }

  let landCellCount = 0;
  for (let i = 0; i < n; i++) {
    if (isLand[i] === 1) {
      landCellCount++;
    }
  }

  // Keep historical worlds stable. Measure shelves in map units on new relief maps.
  const relief = params.hydrologyModel === 'relief';
  const isShallow = new Uint8Array(n);
  if (relief && !skipHydrology) {
    // A nine-bucket query around each ocean cell avoids a mesh-resolution hop cap.
    const radius = Math.max(46, Math.min(width, height) * 0.085);
    const stride = Math.ceil(width / radius) + 3;
    const key = (i: number) => Math.floor(mesh.points[i*2] / radius) + stride * Math.floor(mesh.points[i*2+1] / radius);
    const coasts = new Map<number, number[]>();
    for (let i=0; i<n; i++) {
      if (!isLand[i] || !mesh.cellNeighbors[i].some(id => isOcean[id] === 1)) continue;
      const k = key(i), bucket = coasts.get(k);
      if (bucket) bucket.push(i); else coasts.set(k, [i]);
    }
    for (let i=0; i<n; i++) {
      if (!isOcean[i]) continue;
      const k = key(i);
      for (let dy=-1; dy<=1 && !isShallow[i]; dy++) for (let dx=-1; dx<=1; dx++) {
        if (coasts.get(k + dy*stride + dx)?.some(j =>
          (mesh.points[2*i]-mesh.points[2*j])**2 + (mesh.points[2*i+1]-mesh.points[2*j+1])**2 <= radius*radius)) {
          isShallow[i] = 1;
          break;
        }
      }
    }
  } else {
    const waterDistFromLand = new Int32Array(n).fill(999);
    qHead = 0;
    qTail = 0;
    for (let i = 0; i < n; i++) {
      if (isLand[i] === 1) {
        waterDistFromLand[i] = 0;
        queue[qTail++] = i;
      }
    }
    while (qHead < qTail) {
      const u = queue[qHead++];
      const d = waterDistFromLand[u];
      if (d >= 2) continue;
      const nbs = mesh.cellNeighbors[u];
      for (let j = 0; j < nbs.length; j++) {
        const nb = nbs[j];
        if (isOcean[nb] === 1 && waterDistFromLand[nb] > d + 1) {
          waterDistFromLand[nb] = d + 1;
          isShallow[nb] = 1;
          queue[qTail++] = nb;
        }
      }
    }
  }
  for (let i = 0; i < n; i++) {
    if (isOcean[i] === 1 && seaLevel > 0.1 && elevation[i] >= seaLevel - 0.065) {
      isShallow[i] = 1;
    }
  }

  // Extract smooth closed coastlines: landmasses and coastal shallow shelf
  const landOrLakeIds: number[] = [];
  const shelfIds: number[] = [];
  for (let i = 0; i < n; i++) {
    if (isLand[i] === 1 || isLake[i] === 1) {
      landOrLakeIds.push(i);
      if (!skipHydrology) shelfIds.push(i);
    } else if (!skipHydrology && isShallow[i] === 1) {
      shelfIds.push(i);
    }
  }

  const rawLandBoundary = extractBoundaryRings(landOrLakeIds, mesh.cellPolygons);
  const smoothedLandRings = rawLandBoundary.outerRings
    .map((ring) => chaikinSmoothClosed(ring, smoothPasses, width, height))
    .filter((ring) => ring.length >= 4)
    .map((ring) => ({
      ring,
      area: polygonArea(ring),
      bbox: computeBBox(ring),
    }))
    .filter((item) => item.area > 12)
    .sort((a, b) => b.area - a.area);

  const largestLandArea = smoothedLandRings[0]?.area ?? 0;
  const landmasses: RenderedCoastline[] = smoothedLandRings.map((item, idx) => ({
    id: `landmass_${idx}`,
    points: item.ring,
    isLake: false,
    isIsland: idx > 0 && item.area < largestLandArea * 0.25,
    area: item.area,
    bbox: item.bbox,
  }));

  const shallowWaterPolygons: Vec2[][] = skipHydrology
    ? []
    : extractBoundaryRings(shelfIds, mesh.cellPolygons)
        .outerRings.map((ring) => chaikinSmoothClosed(ring, 2, width, height))
        .filter((ring) => ring.length >= 4 && polygonArea(ring) > 20);

  let filledElevation: Float64Array = new Float64Array(n);
  let downhill: Int32Array = new Int32Array(n).fill(-1);
  const flux = new Float64Array(n);
  const temperature = new Float64Array(n);
  const moisture = new Float64Array(n);
  const globalMoisture = clamp01(params.moisture);
  let rivers: RenderedRiver[] = [];

  if (skipHydrology) {
    // Lightweight drag-preview path: skip Priority-Flood, climate fBm, and river tracing
    filledElevation.set(elevation);
    for (let i = 0; i < n; i++) {
      const ny = clamp01(mesh.points[i * 2 + 1] / height);
      const aboveSea =
        isLand[i] === 1 && seaLevel < 0.99
          ? Math.max(0, (elevation[i] - seaLevel) / (1 - seaLevel))
          : 0;
      const elevMeters =
        isLand[i] === 1 ? normalizedElevationToMeters(elevation[i], seaLevel) : 0;
      // Northern-Hemisphere cold-north latitude gradient + physical altitude lapse rate
      const latTemp = 0.16 + ny * 0.76 + 0.06 * Math.sin(ny * Math.PI);
      const altLapse = clamp01(elevMeters / 4200) * 0.74;
      temperature[i] = clamp01(latTemp - altLapse);
      moisture[i] = clamp01(globalMoisture * 0.78 + 0.14 - aboveSea * 0.14);
    }
  } else {
    // Compute physical surface elevation for each lake (sub-sea-level natural lakes stay at basin floor;
    // elevated custom lakes sit just beneath their lowest rim saddle so surrounding slopes drain IN
    // while downhill lowlands beyond the rim remain lower for a clean single exorheic outflow!).
    const lakeSurfaceElev = new Float64Array(lakes.length);
    for (let lkIdx = 0; lkIdx < lakes.length; lkIdx += 1) {
      const cellsInLake = lakeCells[lkIdx];
      let minLakeE = Infinity;
      let minRimE = Infinity;
      for (let k = 0; k < cellsInLake.length; k += 1) {
        const lc = cellsInLake[k];
        if (elevation[lc] < minLakeE) minLakeE = elevation[lc];
        const nbs = mesh.cellNeighbors[lc];
        for (let j = 0; j < nbs.length; j += 1) {
          const nb = nbs[j];
          if (isLand[nb] === 1 && elevation[nb] < minRimE) {
            minRimE = elevation[nb];
          }
        }
      }
      if (!Number.isFinite(minLakeE)) minLakeE = Math.max(0, seaLevel - 0.01);
      if (!Number.isFinite(minRimE)) minRimE = seaLevel;
      if (minLakeE < seaLevel) {
        lakeSurfaceElev[lkIdx] = minLakeE;
      } else {
        lakeSurfaceElev[lkIdx] = Math.max(
          Math.max(0, seaLevel - 0.005),
          Math.min(minLakeE, minRimE - 0.003),
        );
      }
    }

    // Stage 3A-1: Unified Priority-Flood (Ocean + ALL Lakes as true sinks!)
    const hydroSinkMask = new Uint8Array(n);
    const hydroSinkElev = new Float64Array(n);
    for (let i = 0; i < n; i += 1) {
      if (isOcean[i] === 1) {
        hydroSinkMask[i] = 1;
        hydroSinkElev[i] = elevation[i];
      } else if (isLake[i] === 1) {
        hydroSinkMask[i] = 1;
        const lkIdx = lakeIdOfCell[i];
        hydroSinkElev[i] =
          lkIdx >= 0 ? Math.min(elevation[i], lakeSurfaceElev[lkIdx]) : elevation[i];
      }
    }
    const hydroPf = runPriorityFlood(mesh, elevation, hydroSinkMask, hydroSinkElev, isLand);
    filledElevation = hydroPf.filled;
    downhill = hydroPf.downhill;

    // Stage 3A-2: Ocean-Only Priority-Flood Spillway DAG (gives every exorheic lake a guaranteed
    // cycle-free downhill drainage escape route to sea without re-entering its own basin!)
    const oceanSinkElev = new Float64Array(n);
    for (let i = 0; i < n; i += 1) {
      oceanSinkElev[i] = elevation[i];
    }
    const oceanPf = runPriorityFlood(mesh, elevation, isOcean, oceanSinkElev, isLand);
    const oceanFilledElev = oceanPf.filled;
    const oceanDownhill = oceanPf.downhill;

    // Distance from water (ocean or lake) for climate moisture diffusion
    const distFromWater = new Int32Array(n).fill(999);
    qHead = 0;
    qTail = 0;
    for (let i = 0; i < n; i++) {
      if (isOcean[i] === 1 || isLake[i] === 1) {
        distFromWater[i] = 0;
        queue[qTail++] = i;
      }
    }
    while (qHead < qTail) {
      const u = queue[qHead++];
      const d = distFromWater[u];
      if (d >= 18) continue;
      const nbs = mesh.cellNeighbors[u];
      for (let j = 0; j < nbs.length; j++) {
        const nb = nbs[j];
        if (distFromWater[nb] > d + 1) {
          distFromWater[nb] = d + 1;
          queue[qTail++] = nb;
        }
      }
    }

    // Preliminary climate noise for precipitation & temperature (PRESERVE WAVE 1!)
    const riverRng = createPrng(seed).fork('rivers');
    const climateNoise = createSimplex2D(riverRng.fork('climate'));
    const landIndices: number[] = [];

    for (let i = 0; i < n; i++) {
      const nx = mesh.points[i * 2] / width;
      const ny = clamp01(mesh.points[i * 2 + 1] / height);
      const climNoise = clamp(
        fbm2D(climateNoise, nx * 2.4, ny * 1.8, { octaves: 3 }),
        -1,
        1,
      );

      // Northern-Hemisphere cold-north latitude gradient (ny=0 arctic north -> ny=1 warm south)
      // tightly coupled to physical altitude lapse rate with tiny climate noise (<= +-0.042)
      const aboveSea =
        isLand[i] === 1 && seaLevel < 0.99
          ? Math.max(0, (elevation[i] - seaLevel) / (1 - seaLevel))
          : 0;
      const elevMeters =
        isLand[i] === 1 ? normalizedElevationToMeters(elevation[i], seaLevel) : 0;
      const latTemp = 0.16 + ny * 0.76 + 0.06 * Math.sin(ny * Math.PI);
      const altLapse = clamp01(elevMeters / 4200) * 0.74;
      temperature[i] = clamp01(latTemp - altLapse + climNoise * 0.04);

      // Coastal moisture decay + climate variation
      const coastFactor = Math.exp(-distFromWater[i] * (relief ? 0.14 : 0.15));
      const windward = clamp01(0.55 + (0.5 - nx) * 0.65);
      moisture[i] = clamp01(
        relief ? globalMoisture * 0.62 + coastFactor * 0.26 + climNoise * 0.16 + aboveSea * (0.16 + windward * 0.22)
          : globalMoisture * 0.68 + coastFactor * 0.34 + climNoise * 0.16 - aboveSea * 0.14,
      );

      if (isLand[i] === 1) {
        landIndices.push(i);
      }
    }

    // Flow accumulation in descending filledElevation order (exact DAG flux conservation!)
    landIndices.sort((a, b) => filledElevation[b] - filledElevation[a]);
    for (let k = 0; k < landIndices.length; k++) {
      const cid = landIndices[k];
      const altitude = relief && seaLevel < 0.99 ? (elevation[cid] - seaLevel) / (1 - seaLevel) : 0;
      const recharge = altitude >= 0.42 ? 0.9 + altitude * 1.45 : 0;
      flux[cid] += 0.45 + moisture[cid] * 0.9 + recharge;
      const target = downhill[cid];
      if (target >= 0) {
        flux[target] += flux[cid];
      }
    }

    // Protect cells occupied by existing custom/sculpted rivers from downward valley carving
    // AND register valid downhill sculpted rivers so procedural rivers join them cleanly
    // instead of spawning parallel competing channels.
    const protectedCustomRiverCells = new Uint8Array(n);
    const validCustomRiverPolys: Vec2[][] = [];
    const customRiverIdxByCell = new Int32Array(n).fill(-1);

    if (customGeo?.rivers && customGeo.rivers.length > 0) {
      for (let rIdx = 0; rIdx < customGeo.rivers.length; rIdx += 1) {
        const cr = customGeo.rivers[rIdx];
        if (!cr.points || cr.points.length < 2) continue;
        const pts = cr.points;
        const riverCellIds: number[] = [];
        for (let k = 0; k < pts.length; k += 1) {
          const cid = mesh.findCell(pts[k][0], pts[k][1]);
          if (cid >= 0 && cid < n) {
            protectedCustomRiverCells[cid] = 1;
            riverCellIds.push(cid);
          }
        }
        // Check whether this custom river terminates at a valid hydrological sink (ocean or lake)
        const mouth = pts[pts.length - 1];
        const mouthInLake =
          lakes.length > 0 &&
          (isPointInsideAnyCoastline(mouth, lakes) !== null ||
            (nearestPointOnCoastlines(mouth, lakes)?.dist ?? Infinity) <= 4);
        const mouthAtCoast =
          landmasses.length > 0 &&
          (!isPointInsideAnyCoastline(mouth, landmasses) ||
            (nearestPointOnCoastlines(mouth, landmasses)?.dist ?? Infinity) <= 4);
        if (pts.length >= 4 && (mouthInLake || mouthAtCoast)) {
          const vIdx = validCustomRiverPolys.length;
          validCustomRiverPolys.push(pts);
          for (let k = 0; k < riverCellIds.length; k += 1) {
            if (isLand[riverCellIds[k]] === 1 && customRiverIdxByCell[riverCellIds[k]] < 0) {
              customRiverIdxByCell[riverCellIds[k]] = vIdx;
            }
          }
        }
      }
    }

    // Stage 3B: Lake Basin Flux Conservation & Single Exorheic Outflow Planning (descending lake elevation)
    const lakeBasinFlux = new Float64Array(lakes.length);
    for (let lkIdx = 0; lkIdx < lakes.length; lkIdx += 1) {
      let sum = 0;
      const cellsInLake = lakeCells[lkIdx];
      for (let k = 0; k < cellsInLake.length; k += 1) {
        sum += flux[cellsInLake[k]] + 1.2;
      }
      lakeBasinFlux[lkIdx] = Math.max(8, sum);
    }

    const MAX_VALLEY_CARVE = 0.16;
    const isUnsafePeakCarve = (cellElev: number, runningElev: number): boolean => {
      if (cellElev - runningElev > MAX_VALLEY_CARVE) return true;
      // Never slice a river valley across an elevated alpine mountain peak (> 3000m)
      const cellM = normalizedElevationToMeters(cellElev, seaLevel);
      const runM = normalizedElevationToMeters(runningElev, seaLevel);
      if (cellM >= 3000 && cellM - runM >= 260) return true;
      return false;
    };

    interface LakeOutflowPlan {
      lakeIdx: number;
      startCell: number;
      chain: number[];
      basinFlux: number;
      sinkKind: 'ocean' | 'lake' | 'boundary';
      sinkLakeIdx: number;
    }

    const lakeOutflowPlans = new Map<number, LakeOutflowPlan>();
    const lakeOrder = Array.from({ length: lakes.length }, (_, idx) => idx).sort(
      (a, b) => lakeSurfaceElev[b] - lakeSurfaceElev[a] || lakes[b].area - lakes[a].area,
    );

    const lakeRimCellToLake = new Int32Array(n).fill(-1);
    const lakeCellSets = lakeCells.map((arr) => new Set<number>(arr));

    for (const lkIdx of lakeOrder) {
      const lake = lakes[lkIdx];
      const lkCellSet = lakeCellSets[lkIdx];
      const rimCandidates = new Set<number>();

      for (const lc of lkCellSet) {
        const nbs = mesh.cellNeighbors[lc];
        for (let j = 0; j < nbs.length; j += 1) {
          const nb = nbs[j];
          if (isLand[nb] === 1 && !lkCellSet.has(nb)) {
            rimCandidates.add(nb);
            if (lakeRimCellToLake[nb] < 0) {
              lakeRimCellToLake[nb] = lkIdx;
            }
          }
        }
      }

      const sortedRim = Array.from(rimCandidates).sort((a, b) => {
        const barA = oceanFilledElev[a] - elevation[a];
        const barB = oceanFilledElev[b] - elevation[b];
        return barA - barB || elevation[a] - elevation[b] || oceanFilledElev[a] - oceanFilledElev[b];
      });

      const hasOcean = isOcean.some((v) => v === 1);
      for (let rTry = 0; rTry < Math.min(6, sortedRim.length); rTry += 1) {
        const startCell = sortedRim[rTry];
        const chain: number[] = [];
        const seen = new Set<number>();
        let curr = startCell;
        let runningElev = elevation[startCell];
        let sinkKind: 'ocean' | 'lake' | 'boundary' | null = null;
        let sinkLakeIdx = -1;
        let blocked = false;

        while (curr >= 0 && !seen.has(curr) && chain.length < n) {
          if (chain.length > 0 && isLand[curr] === 1) {
            if (isUnsafePeakCarve(elevation[curr], runningElev)) {
              blocked = true;
              break;
            }
            if (protectedCustomRiverCells[curr] === 1 && elevation[curr] > runningElev + 0.001) {
              blocked = true;
              break;
            }
            runningElev = Math.min(runningElev, elevation[curr]);
          }

          seen.add(curr);
          chain.push(curr);

          if (isOcean[curr] === 1) {
            sinkKind = 'ocean';
            break;
          }
          if (isLake[curr] === 1 && !lkCellSet.has(curr)) {
            sinkKind = 'lake';
            sinkLakeIdx = lakeIdOfCell[curr];
            break;
          }
          if (!hasOcean && lakes.length <= 1 && mesh.cellIsBoundary[curr] === 1 && chain.length >= 3) {
            sinkKind = 'boundary';
            break;
          }

          // Prefer unified downhill DAG if it doesn't loop back into source lake; otherwise use ocean spillway DAG
          let next = downhill[curr];
          if (
            next < 0 ||
            seen.has(next) ||
            lkCellSet.has(next) ||
            (isLand[next] === 1 && isUnsafePeakCarve(elevation[next], runningElev))
          ) {
            next = oceanDownhill[curr];
          }
          if (next < 0 || seen.has(next) || lkCellSet.has(next)) {
            blocked = true;
            break;
          }
          curr = next;
        }

        if (blocked || !sinkKind || chain.length < 3) continue;

        const plan: LakeOutflowPlan = {
          lakeIdx: lkIdx,
          startCell,
          chain,
          basinFlux: lakeBasinFlux[lkIdx],
          sinkKind,
          sinkLakeIdx,
        };
        lakeOutflowPlans.set(lkIdx, plan);

        // Conserve & propagate full lake basin flux downstream along the outflow chain!
        for (let k = 0; k < chain.length; k += 1) {
          const cid = chain[k];
          if (isLand[cid] === 1) {
            flux[cid] += plan.basinFlux;
          }
        }
        if (sinkKind === 'lake' && sinkLakeIdx >= 0 && sinkLakeIdx !== lkIdx) {
          lakeBasinFlux[sinkLakeIdx] += plan.basinFlux;
        }
        break;
      }

      if (!lakeOutflowPlans.has(lkIdx)) {
        lake.hydrologyType = 'endorheic_salt';
      }
    }

    // Boost moisture slightly near major rivers (using conserved watershed flux!)
    for (let i = 0; i < n; i++) {
      if (isLand[i] === 1 && flux[i] > 6) {
        moisture[i] = clamp01(moisture[i] + Math.min(0.28, Math.log10(flux[i]) * 0.14));
      }
    }

    // Stage 3C: Build Unified Cycle-Free Dendritic River Forest (ZERO Mid-Plain Dead-Ends!)
    const riverFluxThreshold = Math.max(
      7,
      Math.min(44, landCellCount * (0.015 - globalMoisture * 0.006)),
    );
    const isRiverCell = new Uint8Array(n);
    const upstreamRiverCount = new Int32Array(n);

    for (let i = 0; i < n; i++) {
      if (isLand[i] === 1 && flux[i] >= riverFluxThreshold && downhill[i] >= 0) {
        isRiverCell[i] = 1;
        upstreamRiverCount[downhill[i]]++;
      }
    }

    // Build reverse-downhill best strictly-uphill feeder pointer so headwaters start authentically
    // on upland ridges/hills with realistic slender creek flux
    const bestUphillFeeder = new Int32Array(n).fill(-1);
    const bestUphillScore = new Float64Array(n).fill(-1);
    for (let i = 0; i < n; i += 1) {
      if (isLand[i] === 0) continue;
      const target = downhill[i];
      if (target >= 0 && isLand[target] === 1 && elevation[i] > elevation[target] + 1e-5) {
        const sc = flux[i] * 2 + (elevation[i] - elevation[target]) * 40;
        if (sc > bestUphillScore[target]) {
          bestUphillScore[target] = sc;
          bestUphillFeeder[target] = i;
        }
      }
    }

    const riverHeadwaters: number[] = [];
    const secondaryStems: number[] = [];
    for (let i = 0; i < n; i++) {
      if (isRiverCell[i] === 1) {
        if (upstreamRiverCount[i] === 0) {
          riverHeadwaters.push(i);
        } else {
          secondaryStems.push(i);
        }
      }
    }

    const headwaterScore = new Float64Array(n);
    for (const hw of [...riverHeadwaters, ...secondaryStems]) {
      let curr = hw;
      let peak = flux[hw];
      let steps = 0;
      while (curr >= 0 && isLand[curr] === 1 && steps < n) {
        if (flux[curr] > peak) peak = flux[curr];
        curr = downhill[curr];
        steps++;
      }
      headwaterScore[hw] = peak * 10 + steps;
    }
    riverHeadwaters.sort((a, b) => headwaterScore[b] - headwaterScore[a]);
    secondaryStems.sort((a, b) => elevation[b] - elevation[a] || headwaterScore[b] - headwaterScore[a]);

    interface PlannedRiver {
      planIdx: number;
      chain: number[];
      sinkKind: 'ocean' | 'lake' | 'trunk' | 'custom_trunk' | 'boundary';
      sinkLakeIdx: number;
      sinkTrunkPlanIdx: number;
      sinkCustomRiverIdx: number;
      sourceLakeIdx: number;
      baseFlux: number;
      peakFlow: number;
    }

    const plannedRivers: PlannedRiver[] = [];
    const plannedRiverByCell = new Int32Array(n).fill(-1);
    const hasAnyOcean = isOcean.some((v) => v === 1);

    const planNormalRiverFromSeed = (seedCell: number): void => {
      if (plannedRivers.length >= 26) return;
      if (plannedRiverByCell[seedCell] >= 0) return;

      // Walk upstream along strictly higher-elevation unclaimed upland feeders (avoiding lake rims
      // so exorheic lakes emit strictly AT MOST ONE dedicated outflow river!)
      let startCell = seedCell;
      const upSeen = new Set<number>([startCell]);
      for (let upStep = 0; upStep < 14; upStep += 1) {
        const up = bestUphillFeeder[startCell];
        if (
          up < 0 ||
          upSeen.has(up) ||
          isLand[up] === 0 ||
          plannedRiverByCell[up] >= 0 ||
          lakeRimCellToLake[up] >= 0 ||
          elevation[up] <= elevation[startCell]
        ) {
          break;
        }
        upSeen.add(up);
        startCell = up;
      }

      // Never start a normal river right on a lake rim (lake outflows are handled exclusively below)
      if (lakeRimCellToLake[startCell] >= 0) return;

      const chain: number[] = [];
      const seen = new Set<number>();
      let curr = startCell;
      let runningElev = elevation[startCell];
      let sinkKind: PlannedRiver['sinkKind'] | null = null;
      let sinkLakeIdx = -1;
      let sinkTrunkPlanIdx = -1;
      let sinkCustomRiverIdx = -1;
      let blocked = false;
      let customOverlapCount = 0;

      while (curr >= 0 && !seen.has(curr) && chain.length < n) {
        if (chain.length > 0 && isLand[curr] === 1) {
          if (isUnsafePeakCarve(elevation[curr], runningElev)) {
            blocked = true;
            break;
          }
          if (protectedCustomRiverCells[curr] === 1 && elevation[curr] > runningElev + 0.001) {
            blocked = true;
            break;
          }
          runningElev = Math.min(runningElev, elevation[curr]);
        }

        seen.add(curr);
        chain.push(curr);
        if (protectedCustomRiverCells[curr] === 1) {
          customOverlapCount += 1;
        }

        if (isOcean[curr] === 1) {
          sinkKind = 'ocean';
          break;
        }
        if (isLake[curr] === 1) {
          sinkKind = 'lake';
          sinkLakeIdx = lakeIdOfCell[curr];
          break;
        }
        if (chain.length >= 2 && plannedRiverByCell[curr] >= 0) {
          sinkKind = 'trunk';
          sinkTrunkPlanIdx = plannedRiverByCell[curr];
          break;
        }
        if (chain.length >= 3 && customRiverIdxByCell[curr] >= 0) {
          sinkKind = 'custom_trunk';
          sinkCustomRiverIdx = customRiverIdxByCell[curr];
          break;
        }
        if (!hasAnyOcean && lakes.length === 0 && mesh.cellIsBoundary[curr] === 1 && chain.length >= 4) {
          sinkKind = 'boundary';
          break;
        }

        const next = downhill[curr];
        if (next < 0 || seen.has(next)) {
          blocked = true;
          break;
        }
        curr = next;
      }

      if (blocked || !sinkKind || chain.length < 4) return;
      // Avoid spawning a redundant procedural river overlapping an already-traced sculpted custom river
      if (customOverlapCount > 0 && customOverlapCount >= (chain.length - 1) * 0.55) return;

      const planIdx = plannedRivers.length;
      const peakFlow = flux[chain[Math.max(0, chain.length - 2)]];
      plannedRivers.push({
        planIdx,
        chain,
        sinkKind,
        sinkLakeIdx,
        sinkTrunkPlanIdx,
        sinkCustomRiverIdx,
        sourceLakeIdx: -1,
        baseFlux: flux[chain[0]],
        peakFlow,
      });

      const claimEnd =
        sinkKind === 'trunk' || sinkKind === 'custom_trunk' ? chain.length - 1 : chain.length;
      for (let k = 0; k < claimEnd; k += 1) {
        if (isLand[chain[k]] === 1 && plannedRiverByCell[chain[k]] < 0) {
          plannedRiverByCell[chain[k]] = planIdx;
        }
      }
    };

    for (const hw of riverHeadwaters) {
      planNormalRiverFromSeed(hw);
    }
    for (const stem of secondaryStems) {
      if (plannedRivers.length >= 26) break;
      planNormalRiverFromSeed(stem);
    }

    // Commit AT MOST ONE exorheic outflow river per exorheic lake (snapping cleanly into any
    // already-planned major trunk if the outflow intersects it along the way!)
    for (const lkIdx of lakeOrder) {
      const lp = lakeOutflowPlans.get(lkIdx);
      if (!lp) continue;

      const trimmedChain: number[] = [];
      let sinkKind: PlannedRiver['sinkKind'] = lp.sinkKind;
      let sinkLakeIdx = lp.sinkLakeIdx;
      let sinkTrunkPlanIdx = -1;
      let sinkCustomRiverIdx = -1;

      for (let k = 0; k < lp.chain.length; k += 1) {
        const cid = lp.chain[k];
        trimmedChain.push(cid);
        if (k >= 1 && isLand[cid] === 1 && plannedRiverByCell[cid] >= 0) {
          sinkKind = 'trunk';
          sinkTrunkPlanIdx = plannedRiverByCell[cid];
          sinkLakeIdx = -1;
          break;
        }
        if (k >= 2 && isLand[cid] === 1 && customRiverIdxByCell[cid] >= 0) {
          sinkKind = 'custom_trunk';
          sinkCustomRiverIdx = customRiverIdxByCell[cid];
          sinkLakeIdx = -1;
          break;
        }
      }

      if (trimmedChain.length < 2) continue;

      const planIdx = plannedRivers.length;
      const tailLandIdx = Math.max(0, trimmedChain.length - (isLand[trimmedChain[trimmedChain.length - 1]] === 1 ? 1 : 2));
      const peakFlow = Math.max(lp.basinFlux, flux[trimmedChain[tailLandIdx]]);
      plannedRivers.push({
        planIdx,
        chain: trimmedChain,
        sinkKind,
        sinkLakeIdx,
        sinkTrunkPlanIdx,
        sinkCustomRiverIdx,
        sourceLakeIdx: lkIdx,
        baseFlux: lp.basinFlux,
        peakFlow,
      });

      const claimEnd =
        sinkKind === 'trunk' || sinkKind === 'custom_trunk'
          ? trimmedChain.length - 1
          : trimmedChain.length;
      for (let k = 0; k < claimEnd; k += 1) {
        if (isLand[trimmedChain[k]] === 1 && plannedRiverByCell[trimmedChain[k]] < 0) {
          plannedRiverByCell[trimmedChain[k]] = planIdx;
        }
      }
    }

    // Stage 3D: Topological Monotone Valley Sill Carving on the Committed River Forest!
    // Guarantees EVERY committed river edge `u -> v` satisfies `elevation[u] >= elevation[v]`
    // cleanly without raising any cell or lowering protected custom-river cells!
    const treeParents = new Map<number, number[]>();
    const treeChildren = new Map<number, number[]>();
    const inDeg = new Map<number, number>();

    for (let pIdx = 0; pIdx < plannedRivers.length; pIdx += 1) {
      const ch = plannedRivers[pIdx].chain;
      for (let k = 0; k < ch.length - 1; k += 1) {
        const u = ch[k];
        const v = ch[k + 1];
        if (isLand[u] === 0 || isLand[v] === 0 || u === v) continue;
        if (!inDeg.has(u)) inDeg.set(u, 0);
        if (!inDeg.has(v)) inDeg.set(v, 0);
        let kids = treeChildren.get(u);
        if (!kids) {
          kids = [];
          treeChildren.set(u, kids);
        }
        if (!kids.includes(v)) {
          kids.push(v);
          let pars = treeParents.get(v);
          if (!pars) {
            pars = [];
            treeParents.set(v, pars);
          }
          pars.push(u);
          inDeg.set(v, (inDeg.get(v) ?? 0) + 1);
        }
      }
    }

    const topoQueue: number[] = [];
    for (const [cid, deg] of inDeg.entries()) {
      if (deg === 0) topoQueue.push(cid);
    }
    let tHead = 0;
    while (tHead < topoQueue.length) {
      const u = topoQueue[tHead++];
      const pars = treeParents.get(u);
      if (pars && pars.length > 0 && protectedCustomRiverCells[u] === 0) {
        let minParE = Infinity;
        for (let i = 0; i < pars.length; i += 1) {
          if (elevation[pars[i]] < minParE) minParE = elevation[pars[i]];
        }
        // Only shave genuine uphill micro-sills (`elevation[u] > minParE`) — never drift flat plateaus!
        if (Number.isFinite(minParE) && elevation[u] > minParE) {
          const carved = Math.max(seaLevel, minParE);
          if (carved < elevation[u]) {
            elevation[u] = carved;
          }
        }
      }
      const kids = treeChildren.get(u);
      if (kids) {
        for (let i = 0; i < kids.length; i += 1) {
          const v = kids[i];
          const nextDeg = (inDeg.get(v) ?? 1) - 1;
          inDeg.set(v, nextDeg);
          if (nextDeg === 0) topoQueue.push(v);
        }
      }
    }

    // Stage 3E: Finalize Smooth, Gently Meandering, Lake-Clipped, Coast-Clipped,
    // Strictly Monotonic, Strahler-Tapered Rivers in Trunk-Before-Tributary Order!
    const sampleRiverMeters = (pt: Vec2): number => {
      const cid = mesh.findCell(pt[0], pt[1]);
      if (cid < 0 || cid >= n) return 0;
      if (isLand[cid] === 0 || isLake[cid] === 1) return 0;
      if (lakes.length > 0 && isPointInsideAnyCoastline(pt, lakes)) return 0;
      return normalizedElevationToMeters(elevation[cid], seaLevel);
    };

    const roundPtKey = (pt: Vec2): string =>
      `${Math.round(pt[0] * 10)},${Math.round(pt[1] * 10)}`;

    interface FinalizedRiverRec {
      planIdx: number;
      points: Vec2[];
      widths: number[];
      flow: number;
      sourceLakeId?: string;
    }

    const finalizedByPlanIdx = new Map<number, FinalizedRiverRec>();
    const finalizedList: FinalizedRiverRec[] = [];

    // Order plans topologically: ocean/lake/custom_trunk/boundary sinks first, then tributaries after their target trunk
    const orderedPlans: PlannedRiver[] = [];
    const addedPlan = new Uint8Array(plannedRivers.length);
    const pushPlanRecursive = (pIdx: number, depth = 0): void => {
      if (pIdx < 0 || pIdx >= plannedRivers.length || addedPlan[pIdx] === 1 || depth > 40) return;
      const p = plannedRivers[pIdx];
      if (p.sinkKind === 'trunk' && p.sinkTrunkPlanIdx >= 0 && addedPlan[p.sinkTrunkPlanIdx] === 0) {
        pushPlanRecursive(p.sinkTrunkPlanIdx, depth + 1);
      }
      if (addedPlan[pIdx] === 0) {
        addedPlan[pIdx] = 1;
        orderedPlans.push(p);
      }
    };
    for (let i = 0; i < plannedRivers.length; i += 1) {
      pushPlanRecursive(i);
    }

    const finalizePlannedRiver = (plan: PlannedRiver): FinalizedRiverRec | null => {
      const { chain, sinkKind, sourceLakeIdx } = plan;
      if (chain.length < 2) return null;

      let targetTrunkPts: readonly Vec2[] | null = null;
      let targetTrunkWidths: readonly number[] | null = null;
      if (sinkKind === 'trunk') {
        const parentFinal = finalizedByPlanIdx.get(plan.sinkTrunkPlanIdx);
        if (!parentFinal) return null; // Never dangle if parent trunk failed validation
        targetTrunkPts = parentFinal.points;
        targetTrunkWidths = parentFinal.widths;
      } else if (sinkKind === 'custom_trunk' && plan.sinkCustomRiverIdx >= 0) {
        targetTrunkPts = validCustomRiverPolys[plan.sinkCustomRiverIdx] ?? null;
        if (!targetTrunkPts || targetTrunkPts.length < 2) return null;
      }

      const rawPts: Vec2[] = chain.map((cid) => [mesh.points[cid * 2], mesh.points[cid * 2 + 1]]);
      const sourceLake = sourceLakeIdx >= 0 ? lakes[sourceLakeIdx] : undefined;

      // 1. For exorheic lake outflows, anchor start vertex cleanly on the lake rim shoreline
      //    (0 vertices inside lake, <= 12u from lake shoreline, monotonically downhill into chain[0]!)
      if (sourceLake) {
        const cellsInSrc = lakeCells[sourceLakeIdx];
        const firstLandPt = rawPts[0];
        let nearestLakePt: Vec2 = [
          (sourceLake.bbox[0] + sourceLake.bbox[2]) * 0.5,
          (sourceLake.bbox[1] + sourceLake.bbox[3]) * 0.5,
        ];
        let bestLkD2 = Infinity;
        for (let k = 0; k < cellsInSrc.length; k += 1) {
          const lc = cellsInSrc[k];
          const lx = mesh.points[lc * 2];
          const ly = mesh.points[lc * 2 + 1];
          const d2 = (lx - firstLandPt[0]) ** 2 + (ly - firstLandPt[1]) ** 2;
          if (d2 < bestLkD2) {
            bestLkD2 = d2;
            nearestLakePt = [lx, ly];
          }
        }
        const rimHit = segmentRingFirstCrossing(nearestLakePt, firstLandPt, sourceLake.points);
        if (rimHit) {
          const dx = firstLandPt[0] - rimHit.pt[0];
          const dy = firstLandPt[1] - rimHit.pt[1];
          const dLen = Math.hypot(dx, dy);
          const firstLandMeters = sampleRiverMeters(firstLandPt);
          let chosenStart: Vec2 | null = null;
          if (dLen > 0.4) {
            for (const step of [0.2, 0.8, 2.0, 4.5, dLen * 0.5]) {
              const s = Math.min(step, dLen * 0.9);
              const cand: Vec2 = [
                rimHit.pt[0] + (dx / dLen) * s,
                rimHit.pt[1] + (dy / dLen) * s,
              ];
              if (
                !pointInPolygon(cand, sourceLake.points) &&
                sampleRiverMeters(cand) >= firstLandMeters
              ) {
                chosenStart = cand;
                break;
              }
            }
          }
          if (chosenStart && dist(chosenStart, firstLandPt) > 0.6) {
            rawPts.unshift(chosenStart);
          }
        }
      }

      // 2. For tributaries joining an already-finalized trunk, snap endpoint flush onto an exact trunk vertex!
      let snappedTrunkVertex: Vec2 | null = null;
      let trunkConfluenceWidth: number | undefined;
      if (targetTrunkPts && targetTrunkPts.length >= 2) {
        const joinRaw = rawPts[rawPts.length - 1];
        const prevLandPt = rawPts[Math.max(0, rawPts.length - 2)];
        const prevLandM = sampleRiverMeters(prevLandPt);
        let bestIdx = -1;
        let bestDist = Infinity;

        for (let k = 0; k < targetTrunkPts.length; k += 1) {
          const tp = targetTrunkPts[k];
          if (isPointDeepInsideAnyLake(tp, lakes, 1.0)) continue;
          const d = dist(joinRaw, tp);
          if (d < bestDist && sampleRiverMeters(tp) <= prevLandM) {
            bestDist = d;
            bestIdx = k;
          }
        }
        // Fallback: find closest vertex and walk downstream along trunk until elevation <= prevLandM
        if (bestIdx < 0) {
          let nearIdx = 0;
          let nearD = Infinity;
          for (let k = 0; k < targetTrunkPts.length; k += 1) {
            const d = dist(joinRaw, targetTrunkPts[k]);
            if (d < nearD) {
              nearD = d;
              nearIdx = k;
            }
          }
          for (let k = nearIdx; k < targetTrunkPts.length; k += 1) {
            if (sampleRiverMeters(targetTrunkPts[k]) <= prevLandM) {
              bestIdx = k;
              bestDist = dist(joinRaw, targetTrunkPts[k]);
              break;
            }
          }
        }

        if (bestIdx < 0 || bestDist > 90) return null;
        snappedTrunkVertex = [targetTrunkPts[bestIdx][0], targetTrunkPts[bestIdx][1]];
        if (targetTrunkWidths && targetTrunkWidths[bestIdx] !== undefined) {
          trunkConfluenceWidth = targetTrunkWidths[bestIdx];
        }
        rawPts[rawPts.length - 1] = snappedTrunkVertex;
      }

      // 3. Gentle organic meandering on low-gradient flat plains (strictly preserving monotonicity & 0 lake crossing)
      const meanderedPts: Vec2[] = rawPts.map((p): Vec2 => [p[0], p[1]]);
      if (meanderedPts.length >= 5) {
        const phase = (plan.planIdx * 1.618 + (chain[0] % 17) * 0.41) * Math.PI;
        for (let k = 1; k < meanderedPts.length - 1; k += 1) {
          const pPrev = meanderedPts[k - 1];
          const pCur = meanderedPts[k];
          const pNext = meanderedPts[k + 1];
          const span = dist(pPrev, pNext);
          if (span < 10) continue;
          const mPrev = sampleRiverMeters(pPrev);
          const mCur = sampleRiverMeters(pCur);
          const mNext = sampleRiverMeters(pNext);
          // Only meander on gentle low-gradient lowland reaches (< ~2.5m drop per logical unit)
          if (mPrev - mNext > span * 2.2) continue;

          const tx = (pNext[0] - pPrev[0]) / span;
          const ty = (pNext[1] - pPrev[1]) / span;
          const nx = -ty;
          const ny = tx;
          const baseAmp = clamp(span * 0.14, 1.8, 6.2) * Math.sin(k * 0.92 + phase);

          for (const mult of [1.0, 0.5]) {
            const cand: Vec2 = [
              clamp(pCur[0] + nx * baseAmp * mult, 1, width - 1),
              clamp(pCur[1] + ny * baseAmp * mult, 1, height - 1),
            ];
            if (landmasses.length > 0 && !isPointInsideAnyCoastline(cand, landmasses)) continue;
            if (lakes.length > 0) {
              const nearLk = nearestPointOnCoastlines(cand, lakes);
              if (
                isPointInsideAnyCoastline(cand, lakes) ||
                (nearLk && nearLk.dist < 3.5) ||
                findFirstCoastlineCrossing(pPrev, cand, lakes) ||
                findFirstCoastlineCrossing(cand, pNext, lakes)
              ) {
                continue;
              }
            }
            const cm = sampleRiverMeters(cand);
            if (cm <= mPrev && cm >= mNext && cm <= mCur + 1) {
              meanderedPts[k] = cand;
              break;
            }
          }
        }
      }

      const smoothedPts = chaikinSmoothOpen(meanderedPts, 1, width, height);
      if (smoothedPts.length < 2) return null;

      // 4. Strict monotonic downhill pullback against actual terrain elevation field
      const monoPts: Vec2[] = [];
      const seenKeys = new Set<string>();
      let prevMeters = sampleRiverMeters(meanderedPts[0]);
      let chainCursor = 0;

      for (let k = 0; k < smoothedPts.length; k += 1) {
        let pt: Vec2 = [smoothedPts[k][0], smoothedPts[k][1]];
        if (k === 0) {
          pt = [meanderedPts[0][0], meanderedPts[0][1]];
          prevMeters = sampleRiverMeters(pt);
          seenKeys.add(roundPtKey(pt));
          monoPts.push(pt);
          continue;
        }

        const isLast = k === smoothedPts.length - 1;
        const approxIdx = Math.max(
          chainCursor,
          clamp(
            Math.round((k / Math.max(1, smoothedPts.length - 1)) * (meanderedPts.length - 1)),
            0,
            meanderedPts.length - 1,
          ),
        );

        let m = sampleRiverMeters(pt);
        if (m > prevMeters) {
          const anchor = isLast ? meanderedPts[meanderedPts.length - 1] : meanderedPts[approxIdx];
          let fixed = false;
          for (const pull of [0.25, 0.5, 0.75, 0.9, 1.0]) {
            const cand: Vec2 = [
              pt[0] + (anchor[0] - pt[0]) * pull,
              pt[1] + (anchor[1] - pt[1]) * pull,
            ];
            const cm = sampleRiverMeters(cand);
            if (cm <= prevMeters) {
              pt = cand;
              m = cm;
              fixed = true;
              break;
            }
          }
          if (!fixed && !isLast) {
            for (let j = approxIdx + 1; j < meanderedPts.length; j += 1) {
              const jm = sampleRiverMeters(meanderedPts[j]);
              if (jm <= prevMeters) {
                pt = [meanderedPts[j][0], meanderedPts[j][1]];
                m = jm;
                chainCursor = j;
                fixed = true;
                break;
              }
            }
          }
          if (!fixed) continue;
        }

        const key = roundPtKey(pt);
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        monoPts.push(pt);
        prevMeters = Math.min(prevMeters, m);
        chainCursor = Math.max(chainCursor, approxIdx);
      }

      if (monoPts.length < 2) return null;

      // 5. Exact Lake Shoreline Clipping (0 vertices > 1.5u inside ANY lake!) &
      //    Exact Coastline Clipping (0 sea overhang > 0.5u!)
      let startIdx = 0;
      if (landmasses.length > 0) {
        while (startIdx < monoPts.length && !isPointInsideAnyCoastline(monoPts[startIdx], landmasses)) {
          startIdx += 1;
        }
        if (startIdx >= monoPts.length) return null;
      }

      // Guard vertex 0 against starting deep inside any lake
      while (startIdx < monoPts.length && isPointDeepInsideAnyLake(monoPts[startIdx], lakes, 1e-6)) {
        startIdx += 1;
      }
      if (startIdx >= monoPts.length) return null;

      const clipped: Vec2[] = [monoPts[startIdx]];
      const clippedKeys = new Set<string>([roundPtKey(monoPts[startIdx])]);
      let lastMeters = sampleRiverMeters(monoPts[startIdx]);
      let actualSink: 'ocean' | 'lake' | 'trunk' | 'boundary' | null = null;

      for (let i = startIdx + 1; i < monoPts.length; i += 1) {
        const prev = clipped[clipped.length - 1];
        const cur = monoPts[i];

        // Check entry into ANY lake (strictly clip flush at entry shoreline!)
        if (lakes.length > 0) {
          const ignoreLakeId = sourceLake && i === startIdx + 1 ? sourceLake.id : undefined;
          const hitLake = findFirstCoastlineCrossing(prev, cur, lakes, ignoreLakeId);
          const curInLake = isPointInsideAnyCoastline(cur, lakes, ignoreLakeId);
          if (hitLake || curInLake) {
            const lake = curInLake ?? lakes.find(l => l.id === hitLake?.id);
            const mouthPt = hitLake && sampleRiverMeters(hitLake.pt) <= lastMeters
              ? hitLake.pt
              : downhillLakeMouth(prev, lake, lakes, 38, p => sampleRiverMeters(p) <= lastMeters);
            if (mouthPt) {
              const mk = roundPtKey(mouthPt);
              if (!clippedKeys.has(mk)) {
                clippedKeys.add(mk);
                clipped.push(mouthPt);
              }
              actualSink = 'lake';
            } else if (
              nearestPointOnCoastlines(prev, lakes)?.dist !== undefined &&
              (nearestPointOnCoastlines(prev, lakes)?.dist ?? Infinity) <= 2.5
            ) {
              actualSink = 'lake';
            }
            break;
          }
        }

        // Check exit across smoothed landmass coastline into open ocean
        if (landmasses.length > 0 && !isPointInsideAnyCoastline(cur, landmasses)) {
          const hitCoast = findFirstCoastlineCrossing(prev, cur, landmasses);
          if (hitCoast) {
            let mouthPt: Vec2 = hitCoast.pt;
            if (sampleRiverMeters(mouthPt) > lastMeters) {
              const dx = cur[0] - prev[0];
              const dy = cur[1] - prev[1];
              const dLen = Math.hypot(dx, dy);
              if (dLen > 1e-4) {
                const candOut: Vec2 = [
                  mouthPt[0] + (dx / dLen) * 0.25,
                  mouthPt[1] + (dy / dLen) * 0.25,
                ];
                if (sampleRiverMeters(candOut) <= lastMeters) {
                  mouthPt = candOut;
                } else {
                  const candIn: Vec2 = [
                    mouthPt[0] - (dx / dLen) * 0.25,
                    mouthPt[1] - (dy / dLen) * 0.25,
                  ];
                  if (sampleRiverMeters(candIn) <= lastMeters) {
                    mouthPt = candIn;
                  }
                }
              }
            }
            if (sampleRiverMeters(mouthPt) <= lastMeters) {
              const mk = roundPtKey(mouthPt);
              if (!clippedKeys.has(mk)) {
                clippedKeys.add(mk);
                clipped.push(mouthPt);
              }
              actualSink = 'ocean';
            }
          }
          break;
        }

        const cm = sampleRiverMeters(cur);
        if (cm > lastMeters) continue;
        const ck = roundPtKey(cur);
        if (clippedKeys.has(ck)) continue;
        clippedKeys.add(ck);
        clipped.push(cur);
        lastMeters = Math.min(lastMeters, cm);
      }

      // 6. Ensure intended sink is genuinely reached (ZERO plain dead-ends!)
      const tailPt = clipped[clipped.length - 1];
      if (!actualSink) {
        if (sinkKind === 'ocean' && landmasses.length > 0) {
          // Ocean cell center occasionally sits barely inside concave Chaikin landmass ring -> snap flush to coast
          const nearCoast = nearestPointOnCoastlines(tailPt, landmasses);
          if (nearCoast && nearCoast.dist <= 38) {
            let coastPt = nearCoast.pt;
            if (sampleRiverMeters(coastPt) > lastMeters) {
              const dx = coastPt[0] - tailPt[0];
              const dy = coastPt[1] - tailPt[1];
              const dLen = Math.hypot(dx, dy);
              if (dLen > 1e-4) {
                coastPt = [coastPt[0] + (dx / dLen) * 0.25, coastPt[1] + (dy / dLen) * 0.25];
              }
            }
            if (
              sampleRiverMeters(coastPt) <= lastMeters &&
              !findFirstCoastlineCrossing(tailPt, coastPt, lakes)
            ) {
              const ck = roundPtKey(coastPt);
              if (!clippedKeys.has(ck)) {
                clippedKeys.add(ck);
                clipped.push(coastPt);
              }
              actualSink = 'ocean';
            }
          }
        } else if (sinkKind === 'lake' && plan.sinkLakeIdx >= 0) {
          const targetLk = lakes[plan.sinkLakeIdx];
          const rimPt = downhillLakeMouth(tailPt, targetLk, lakes, 38, p => sampleRiverMeters(p) <= lastMeters);
          if (rimPt) {
            const ck = roundPtKey(rimPt);
            if (!clippedKeys.has(ck)) {
              clippedKeys.add(ck);
              clipped.push(rimPt);
            }
            actualSink = 'lake';
          }
        } else if ((sinkKind === 'trunk' || sinkKind === 'custom_trunk') && snappedTrunkVertex) {
          if (dist(tailPt, snappedTrunkVertex) <= 0.5) {
            actualSink = 'trunk';
          } else if (
            dist(tailPt, snappedTrunkVertex) <= 42 &&
            sampleRiverMeters(snappedTrunkVertex) <= lastMeters &&
            !findFirstCoastlineCrossing(tailPt, snappedTrunkVertex, lakes) &&
            !segmentCrossesLakeInterior(tailPt, snappedTrunkVertex, lakes, 1.0)
          ) {
            clipped.push(snappedTrunkVertex);
            actualSink = 'trunk';
          }
        } else if (sinkKind === 'boundary') {
          actualSink = 'boundary';
        }
      }

      // Check if mouth naturally landed right on coastline or lake rim
      if (!actualSink && clipped.length >= 2) {
        const end = clipped[clipped.length - 1];
        const nearLk = lakes.length > 0 ? nearestPointOnCoastlines(end, lakes) : null;
        const nearCoast = landmasses.length > 0 ? nearestPointOnCoastlines(end, landmasses) : null;
        if (nearLk && nearLk.dist <= 2.5) {
          actualSink = 'lake';
        } else if (nearCoast && nearCoast.dist <= 2.5) {
          actualSink = 'ocean';
        }
      }

      // HARD ANTI-DEAD-END GATE: reject any river that failed to terminate at a valid sink!
      if (!actualSink) return null;

      // Subdivide longest monotonic segment cleanly if a valid short river has 2..3 points
      let subdivideGuard = 4;
      while (clipped.length >= 2 && clipped.length < 4 && subdivideGuard-- > 0) {
        let bestIdx = -1;
        let bestLen = 0;
        let bestMid: Vec2 | null = null;
        for (let k = 0; k < clipped.length - 1; k += 1) {
          const a = clipped[k];
          const b = clipped[k + 1];
          const segLen = dist(a, b);
          if (segLen <= bestLen || segLen < 2.0) continue;
          const mid: Vec2 = [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5];
          const mk = roundPtKey(mid);
          if (clippedKeys.has(mk)) continue;
          if (isPointDeepInsideAnyLake(mid, lakes, 1.0)) continue;
          const ma = sampleRiverMeters(a);
          const mb = sampleRiverMeters(b);
          const mm = sampleRiverMeters(mid);
          if (mm <= ma && mm >= mb) {
            bestLen = segLen;
            bestIdx = k;
            bestMid = mid;
          }
        }
        if (bestIdx < 0 || !bestMid) break;
        clipped.splice(bestIdx + 1, 0, bestMid);
        clippedKeys.add(roundPtKey(bestMid));
      }

      if (clipped.length < 4) return null;

      // 7. HARD FINAL VERIFICATION GATES (0 uphill, 0 lake-interior, 0 sea-overhang!)
      let prevFinalM = sampleRiverMeters(clipped[0]);
      if (isPointDeepInsideAnyLake(clipped[0], lakes, 1.2)) return null;
      for (let k = 1; k < clipped.length; k += 1) {
        const pt = clipped[k];
        if (isPointDeepInsideAnyLake(pt, lakes, 1.2)) return null;
        if (segmentCrossesLakeInterior(clipped[k - 1], pt, lakes, 1.2)) return null;
        const m = sampleRiverMeters(pt);
        if (m > prevFinalM) return null;
        prevFinalM = m;
      }

      const finalMouth = clipped[clipped.length - 1];
      const mouthInLand = landmasses.length === 0 || isPointInsideAnyCoastline(finalMouth, landmasses) !== null;
      const mouthInLake =
        lakes.length > 0 &&
        (isPointInsideAnyCoastline(finalMouth, lakes) !== null ||
          (nearestPointOnCoastlines(finalMouth, lakes)?.dist ?? Infinity) <= 2.0);
      if (!mouthInLand && !mouthInLake) {
        const coastDist = nearestPointOnCoastlines(finalMouth, landmasses)?.dist ?? Infinity;
        if (coastDist > 0.48) return null;
      }

      // Check exorheic lake outflow headwater sits cleanly at sourceLake rim (<= 24u)
      if (sourceLake && minDistToClosedRingEdges(clipped[0], sourceLake.points) > 24) {
        return null;
      }

      // 8. Compute Unified Watershed Flux Series & Monotonic Strahler Tapered Widths!
      const fluxSeries: number[] = new Array(clipped.length);
      let runningFlux = sourceLake ? plan.baseFlux : Math.max(0.5, flux[chain[0]]);
      for (let k = 0; k < clipped.length; k += 1) {
        const pt = clipped[k];
        const cid = mesh.findCell(pt[0], pt[1]);
        let cellF = runningFlux;
        if (cid >= 0 && cid < n && isLand[cid] === 1) {
          cellF = Math.max(cellF, flux[cid]);
        } else {
          // Sample proportionally from chain flux at water/coast endpoints
          const t = clipped.length > 1 ? k / (clipped.length - 1) : 1;
          const cIdx = clamp(Math.round(t * (chain.length - 1)), 0, chain.length - 1);
          const fallbackCid = chain[Math.max(0, cIdx - (isLand[chain[cIdx]] === 0 ? 1 : 0))];
          cellF = Math.max(cellF, flux[fallbackCid] ?? runningFlux);
        }
        if (sourceLake) {
          cellF = Math.max(cellF, plan.baseFlux);
        }
        runningFlux = Math.max(runningFlux, cellF);
        fluxSeries[k] = runningFlux;
      }

      const widths = computeStrahlerRiverWidths(fluxSeries, {
        isOceanMouth: actualSink === 'ocean',
        isLakeOutflow: Boolean(sourceLake),
        trunkConfluenceWidth,
      });

      return {
        planIdx: plan.planIdx,
        points: clipped,
        widths,
        flow: Math.max(plan.peakFlow, fluxSeries[fluxSeries.length - 1]),
        ...(sourceLake ? { sourceLakeId: sourceLake.id } : {}),
      };
    };

    for (let i = 0; i < orderedPlans.length; i += 1) {
      const finalized = finalizePlannedRiver(orderedPlans[i]);
      if (finalized) {
        finalizedByPlanIdx.set(finalized.planIdx, finalized);
        finalizedList.push(finalized);
      }
    }

    finalizedList.sort((a, b) => b.flow - a.flow);
    const riverNameRng = createPrng(seed).fork('names').fork('rivers');
    const usedRiverNames = new Set<string>();
    rivers = finalizedList.map((r, idx) => ({
      id: `river_${idx}`,
      name: generateRiverName(riverNameRng, usedRiverNames),
      points: r.points,
      widths: r.widths,
      flow: r.flow,
    }));

    // Link each exorheic lake strictly to its SINGLE finalized outlet river ID (or classify endorheic_salt!)
    const lakeHasAssignedOutlet = new Set<string>();
    for (let idx = 0; idx < finalizedList.length; idx += 1) {
      const srcLakeId = finalizedList[idx].sourceLakeId;
      if (!srcLakeId || lakeHasAssignedOutlet.has(srcLakeId)) continue;
      const lake = lakes.find((lk) => lk.id === srcLakeId);
      if (lake) {
        lake.hydrologyType = 'exorheic';
        lake.outletRiverId = rivers[idx].id;
        lakeHasAssignedOutlet.add(srcLakeId);
      }
    }
    for (let lkIdx = 0; lkIdx < lakes.length; lkIdx += 1) {
      const lake = lakes[lkIdx];
      if (!lakeHasAssignedOutlet.has(lake.id)) {
        lake.hydrologyType = 'endorheic_salt';
        delete lake.outletRiverId;
      }
    }
  }

  // Build bathymetry & 15-tier Delaunay elevation contours on the FINAL carved elevation field
  // so contours, hachures, cells, and rivers are 100% mutually consistent!
  const {
    waterDepthNormalized,
    waterDepthMeters,
    bathymetryZones,
    bathymetry,
    elevationContours,
  } = buildBathymetryAndContours(
    mesh,
    width,
    height,
    elevation,
    isLand,
    isOcean,
    seaLevel,
    landCellCount,
    skipHydrology,
  );

  const coreStage: HydroCoreStageData = {
    mesh,
    seaLevel,
    elevation,
    filledElevation,
    downhill,
    flux,
    isLand,
    isOcean,
    isLake,
    isShallow,
    temperature,
    moisture,
    waterDepthNormalized,
    waterDepthMeters,
    bathymetryZones,
    bathymetry,
    elevationContours,
    landmasses,
    lakes,
    shallowWaterPolygons,
    rivers,
    landCellCount,
  };

  if (!skipHydrology) {
    hydroCoreCache.set(coreKey, coreStage);
  }
  return coreStage;
}

export function getOrBuildHydrologyStage(
  doc: MapDocumentV1,
  options?: BuildRenderSceneOptions,
): HydrologyStageData {
  const skipHydrology = options?.skipHydrology === true;
  const { width, height } = doc.coordinateSystem;
  const { seed, params } = doc.generator;
  const safeTemplate = normalizeContinentTemplate(params.template);
  const mesh = getOrBuildMesh(width, height, params.cellCount, seed);
  const cellOvSig = fingerprintCellOverrides(doc.overrides.cells);
  const customGeo = extractCustomGeographyFromDoc(doc);
  const customLakesSig = fingerprintCustomLakes(customGeo?.lakes);
  const customRiversSig = fingerprintCustomRivers(customGeo?.rivers);
  const hydroKey = `${seed}|${width}|${height}|${mesh.cellCount}|${safeTemplate}|${params.roughness.toFixed(4)}|${params.seaLevel.toFixed(4)}|${params.moisture.toFixed(4)}|${params.hydrologyModel ?? "classic"}|${cellOvSig}|cl=${customLakesSig}|cr=${customRiversSig}${skipHydrology ? '|fast' : ''}`;

  if (!skipHydrology) {
    const cached = hydroCache.get(hydroKey);
    if (cached) return cached;
  }

  const core = getOrBuildHydroCoreStage(doc, mesh, skipHydrology);
  const {
    seaLevel,
    elevation,
    flux,
    isLand,
    isLake,
    isShallow,
    temperature,
    moisture,
  } = core;
  const n = mesh.cellCount;
  const cellOverrides = doc.overrides.cells;

  // Compute biomes (applying explicit biome overrides while guarding physical snowline invariants)
  const biomes: BiomeId[] = new Array(n);
  const invH = 1 / Math.max(1, height);
  for (let i = 0; i < n; i++) {
    const ny = clamp01(mesh.points[i * 2 + 1] * invH);
    const elevMeters =
      isLand[i] === 1 && isLake[i] === 0
        ? normalizedElevationToMeters(elevation[i], seaLevel)
        : 0;
    const ov = cellOverrides[String(i)];
    if (ov?.biome !== undefined) {
      // Guard warm/mid-latitude lowlands (< 600m, ny >= 0.22) from stale lowland 'snow' stamps
      if (
        ov.biome === 'snow' && !ov.regionalIce &&
        isLand[i] === 1 &&
        isLake[i] === 0 &&
        ny >= 0.22 &&
        elevMeters < 600
      ) {
        biomes[i] = classifyBiome(
          true,
          false,
          false,
          elevation[i],
          seaLevel,
          temperature[i],
          moisture[i],
          flux[i],
          ny,
          elevMeters,
        );
      } else {
        biomes[i] = ov.biome;
      }
    } else {
      biomes[i] = classifyBiome(
        isLand[i] === 1,
        isLake[i] === 1,
        isShallow[i] === 1,
        elevation[i],
        seaLevel,
        temperature[i],
        moisture[i],
        flux[i],
        ny,
        elevMeters,
      );
    }
  }

  const featureSymbols = scatterFeatureSymbols(
    mesh,
    width,
    height,
    seed,
    seaLevel,
    params.roughness,
    elevation,
    flux,
    isLand,
    isLake,
    biomes,
  );

  const stage: HydrologyStageData = {
    ...core,
    biomes,
    featureSymbols,
  };

  if (!skipHydrology) {
    hydroCache.set(hydroKey, stage);
  }
  return stage;
}

interface TracedDownhillRiverResult {
  rivers: Array<{ name?: string; points: Vec2[]; width: number }>;
  carvedCells: number[];
}

/**
 * Traces physically valid, strictly downhill rivers across a sculpted Voronoi elevation field
 * using Priority-Flood depression filling + steepest-descent neighbor hops.
 *
 * Guarantees:
 *  - Every hop follows the steepest strictly-lower neighbor in Priority-Flood `filledElev`.
 *  - Never climbs an uphill mountain wall (terminates cleanly at basin floor or sea/lake mouth).
 *  - Gently carves minor valley sills (<= 0.14) and snaps any Chaikin bend vertices that clip
 *    a higher valley-wall cell back onto the river channel so sampled elevation along EVERY point
 *    of the final polyline is strictly monotonically non-increasing!
 */
export function traceDownhillRiversFromElevation(
  mesh: MeshData,
  targetElev: Float64Array,
  seaLevel: number,
  riverSeedAnchors: ReadonlyArray<{ name?: string; position: Vec2 }>,
  lakePolygons: readonly Vec2[][],
): TracedDownhillRiverResult {
  const n = mesh.cellCount;
  const width = mesh.width;
  const height = mesh.height;
  const rivers: Array<{ name?: string; points: Vec2[]; width: number }> = [];
  const carvedCells: number[] = [];

  if (n === 0 || riverSeedAnchors.length === 0) {
    return { rivers, carvedCells };
  }

  // 1. Classify land vs ocean/lake sinks (including boolean-merged sculpted lake polygons)
  const lakeCoastlines: RenderedCoastline[] = [];
  for (let lk = 0; lk < lakePolygons.length; lk += 1) {
    const poly = lakePolygons[lk];
    if (!poly || poly.length < 3) continue;
    const area = polygonArea(poly);
    if (area <= 1) continue;
    lakeCoastlines.push({
      id: `sculpt_lake_${lk}`,
      points: poly,
      isLake: true,
      isIsland: false,
      area,
      bbox: computeBBox(poly),
    });
  }

  const isWater = new Uint8Array(n);
  const isOcean = new Uint8Array(n);
  const isLake = new Uint8Array(n);
  const isLand = new Uint8Array(n);
  const queue = new Int32Array(n);
  let qHead = 0;
  let qTail = 0;

  for (let i = 0; i < n; i += 1) {
    const px = mesh.points[i * 2];
    const py = mesh.points[i * 2 + 1];
    const inCustomLake = isPointInsideAnyCoastline([px, py], lakeCoastlines) !== null;
    const water =
      inCustomLake ||
      (seaLevel >= 1 ? true : seaLevel <= 0 ? false : targetElev[i] < seaLevel);
    if (water) {
      isWater[i] = 1;
      if (inCustomLake) {
        isLake[i] = 1;
      } else if (mesh.cellIsBoundary[i] === 1) {
        isOcean[i] = 1;
        queue[qTail++] = i;
      }
    } else {
      isLand[i] = 1;
    }
  }

  while (qHead < qTail) {
    const u = queue[qHead++];
    const nbs = mesh.cellNeighbors[u];
    for (let j = 0; j < nbs.length; j += 1) {
      const nb = nbs[j];
      if (isWater[nb] === 1 && isOcean[nb] === 0 && isLake[nb] === 0) {
        isOcean[nb] = 1;
        queue[qTail++] = nb;
      }
    }
  }
  const naturalLakeIds: number[] = [];
  for (let i = 0; i < n; i += 1) {
    if (isWater[i] === 1 && isOcean[i] === 0) {
      isLake[i] = 1;
      if (isPointInsideAnyCoastline([mesh.points[i * 2], mesh.points[i * 2 + 1]], lakeCoastlines) === null) {
        naturalLakeIds.push(i);
      }
    }
  }

  // Include any natural enclosed water pockets in lakeCoastlines so traced rivers clip flush against ALL lakes
  if (naturalLakeIds.length > 0) {
    const natRings = extractBoundaryRings(naturalLakeIds, mesh.cellPolygons).outerRings;
    for (let r = 0; r < natRings.length; r += 1) {
      const smooth = chaikinSmoothClosed(natRings[r], 2, width, height);
      const area = polygonArea(smooth);
      if (smooth.length >= 4 && area > 8) {
        lakeCoastlines.push({
          id: `sculpt_nat_lake_${r}`,
          points: smooth,
          isLake: true,
          isIsland: false,
          area,
          bbox: computeBBox(smooth),
        });
      }
    }
  }

  // Extract smoothed landmass rings matching getOrBuildHydroCoreStage 1:1 for exact coastline clipping
  const landOrLakeIds: number[] = [];
  for (let i = 0; i < n; i += 1) {
    if (isLand[i] === 1 || isLake[i] === 1) {
      landOrLakeIds.push(i);
    }
  }
  const landmasses: RenderedCoastline[] = extractBoundaryRings(landOrLakeIds, mesh.cellPolygons)
    .outerRings.map((ring) => chaikinSmoothClosed(ring, 2, width, height))
    .filter((ring) => ring.length >= 4)
    .map((ring) => ({
      ring,
      area: polygonArea(ring),
      bbox: computeBBox(ring),
    }))
    .filter((item) => item.area > 12)
    .sort((a, b) => b.area - a.area)
    .map((item, idx) => ({
      id: `sculpt_land_${idx}`,
      points: item.ring,
      isLake: false,
      isIsland: idx > 0,
      area: item.area,
      bbox: item.bbox,
    }));

  // Ensure every custom lake claims at least 1 non-ocean Voronoi cell as a sink
  for (let lk = 0; lk < lakeCoastlines.length; lk += 1) {
    const bb = lakeCoastlines[lk].bbox;
    let hasCell = false;
    for (let i = 0; i < n; i += 1) {
      if (isLake[i] === 1 && pointInPolygon([mesh.points[i * 2], mesh.points[i * 2 + 1]], lakeCoastlines[lk].points)) {
        hasCell = true;
        break;
      }
    }
    if (!hasCell) {
      const cid = mesh.findCell((bb[0] + bb[2]) * 0.5, (bb[1] + bb[3]) * 0.5);
      if (cid >= 0 && cid < n && isOcean[cid] === 0) {
        isLake[cid] = 1;
        isLand[cid] = 0;
        isWater[cid] = 1;
      }
    }
  }

  // 2. Priority-Flood depression filling (strictly cycle-free downhill DAG to ocean or lake sinks!)
  const sinkMask = new Uint8Array(n);
  const sinkElev = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    if (isOcean[i] === 1 || isLake[i] === 1) {
      sinkMask[i] = 1;
      sinkElev[i] = Math.min(targetElev[i], seaLevel - 0.005);
    }
  }
  const pf = runPriorityFlood(mesh, targetElev, sinkMask, sinkElev, isLand);
  const filledElev = pf.filled;
  const downhill = pf.downhill;

  const landCells: number[] = [];
  for (let i = 0; i < n; i += 1) {
    if (isLand[i] === 1) landCells.push(i);
  }
  if (landCells.length === 0) {
    return { rivers, carvedCells };
  }

  // 3. Precompute drainage accumulation & optimal uphill headwater chain in descending filledElev order
  landCells.sort((a, b) => filledElev[b] - filledElev[a]);
  const drainArea = new Float64Array(n);
  const bestUpScore = new Float64Array(n);
  const bestUpChild = new Int32Array(n).fill(-1);
  const bestUpSteps = new Int32Array(n);

  for (let i = 0; i < landCells.length; i += 1) {
    const cid = landCells[i];
    drainArea[cid] += 1;
    bestUpScore[cid] = Math.max(bestUpScore[cid], targetElev[cid] * 2.2);

    const target = downhill[cid];
    if (target >= 0) {
      drainArea[target] += drainArea[cid];
      if (isLand[target] === 1 && targetElev[target] <= targetElev[cid] + 0.08) {
        const candScore = bestUpScore[cid] + 0.045;
        if (candScore > bestUpScore[target]) {
          bestUpScore[target] = candScore;
          bestUpChild[target] = cid;
          bestUpSteps[target] = bestUpSteps[cid] + 1;
        }
      }
    }
  }

  const MAX_SILL_CARVE = 0.18;
  const claimedRiverIdx = new Int32Array(n).fill(-1);
  const carvedSet = new Set<number>();
  const floor4 = (v: number): number => Math.floor(clamp01(v) * 10000) / 10000;
  const hasAnyOcean = isOcean.some((v) => v === 1);

  interface TracedChainPlan {
    name?: string;
    chain: number[];
    sinkKind: 'ocean' | 'lake' | 'trunk' | 'boundary';
    sinkTrunkIdx: number;
  }

  const tracedPlans: TracedChainPlan[] = [];

  for (let aIdx = 0; aIdx < riverSeedAnchors.length; aIdx += 1) {
    const anchor = riverSeedAnchors[aIdx];
    if (
      !anchor ||
      !Array.isArray(anchor.position) ||
      !Number.isFinite(anchor.position[0]) ||
      !Number.isFinite(anchor.position[1])
    ) {
      continue;
    }

    let seedCell = mesh.findCell(anchor.position[0], anchor.position[1]);
    if (seedCell < 0 || seedCell >= n) continue;

    // If anchor sits offshore or in a lake, snap to highest-drainage nearby land cell (<= 3 hops)
    if (isLand[seedCell] === 0) {
      const seenBfs = new Set<number>([seedCell]);
      let frontier = [seedCell];
      let bestLand = -1;
      let bestDrain = -1;
      for (let hop = 0; hop < 3 && frontier.length > 0; hop += 1) {
        const nextFrontier: number[] = [];
        for (const u of frontier) {
          for (const nb of mesh.cellNeighbors[u]) {
            if (seenBfs.has(nb)) continue;
            seenBfs.add(nb);
            if (isLand[nb] === 1 && downhill[nb] >= 0) {
              const score = drainArea[nb] + bestUpSteps[nb] * 2;
              if (score > bestDrain) {
                bestDrain = score;
                bestLand = nb;
              }
            }
            nextFrontier.push(nb);
          }
        }
        frontier = nextFrontier;
        if (bestLand >= 0) break;
      }
      if (bestLand < 0) continue;
      seedCell = bestLand;
    }

    if (bestUpSteps[seedCell] < 2) {
      let betterSeed = seedCell;
      let betterMetric = bestUpSteps[seedCell] * 4 + drainArea[seedCell];
      const nbs = mesh.cellNeighbors[seedCell];
      for (let j = 0; j < nbs.length; j += 1) {
        const nb = nbs[j];
        if (isLand[nb] === 0 || downhill[nb] < 0) continue;
        const metric = bestUpSteps[nb] * 4 + drainArea[nb];
        if (bestUpSteps[nb] >= 2 && metric > betterMetric) {
          betterMetric = metric;
          betterSeed = nb;
        }
      }
      seedCell = betterSeed;
    }

    // 4. Walk upstream along true reverse-DAG headwater chain to upland source
    let headCell = seedCell;
    const upVisited = new Set<number>([headCell]);
    for (let step = 0; step < 32; step += 1) {
      const up = bestUpChild[headCell];
      if (up < 0 || upVisited.has(up) || isLand[up] === 0) break;
      upVisited.add(up);
      headCell = up;
    }

    // 5. Trace strictly downstream along Priority-Flood DAG ALL THE WAY to ocean / lake / trunk!
    const chain: number[] = [];
    const seen = new Set<number>();
    let curr = headCell;
    let runningRawElev = targetElev[curr];
    let sinkKind: TracedChainPlan['sinkKind'] | null = null;
    let sinkTrunkIdx = -1;
    let blocked = false;

    while (curr >= 0 && !seen.has(curr) && chain.length < n) {
      if (chain.length > 0 && isLand[curr] === 1) {
        const rawE = targetElev[curr];
        const cellM = normalizedElevationToMeters(rawE, seaLevel);
        const runM = normalizedElevationToMeters(runningRawElev, seaLevel);
        if (rawE - runningRawElev > MAX_SILL_CARVE || (cellM >= 3100 && cellM - runM >= 320)) {
          blocked = true;
          break;
        }
        runningRawElev = Math.min(runningRawElev, rawE);
      }

      seen.add(curr);
      chain.push(curr);

      if (isOcean[curr] === 1) {
        sinkKind = 'ocean';
        break;
      }
      if (isLake[curr] === 1) {
        sinkKind = 'lake';
        break;
      }
      if (claimedRiverIdx[curr] >= 0 && chain.length >= 3) {
        sinkKind = 'trunk';
        sinkTrunkIdx = claimedRiverIdx[curr];
        break;
      }
      if (!hasAnyOcean && lakeCoastlines.length === 0 && mesh.cellIsBoundary[curr] === 1 && chain.length >= 4) {
        sinkKind = 'boundary';
        break;
      }

      const next = downhill[curr];
      if (next < 0 || seen.has(next)) {
        blocked = true;
        break;
      }
      curr = next;
    }

    if (blocked || !sinkKind || chain.length < 3) continue;

    // Require genuine overall downhill drop from headwater to sink
    const headRawElev = targetElev[chain[0]];
    const tailCell = chain[chain.length - 1];
    const tailRawElev =
      isLand[tailCell] === 0
        ? Math.min(targetElev[tailCell], seaLevel - 0.005)
        : targetElev[tailCell];
    if (headRawElev <= tailRawElev + 1e-3) continue;

    const planIdx = tracedPlans.length;
    tracedPlans.push({
      ...(anchor.name && anchor.name.trim() ? { name: anchor.name.trim() } : {}),
      chain,
      sinkKind,
      sinkTrunkIdx,
    });

    const claimEnd = sinkKind === 'trunk' ? chain.length - 1 : chain.length;
    for (let k = 0; k < claimEnd; k += 1) {
      if (isLand[chain[k]] === 1 && claimedRiverIdx[chain[k]] < 0) {
        claimedRiverIdx[chain[k]] = planIdx;
      }
    }
  }

  // 5B. Topological Monotone Valley Sill Carving across all committed traced river chains
  //     (4-decimal floored elevations >= seaLevel + 0.0005 matching CellOverride values exactly!)
  const tParents = new Map<number, number[]>();
  const tChildren = new Map<number, number[]>();
  const tInDeg = new Map<number, number>();

  for (let pIdx = 0; pIdx < tracedPlans.length; pIdx += 1) {
    const ch = tracedPlans[pIdx].chain;
    for (let k = 0; k < ch.length - 1; k += 1) {
      const u = ch[k];
      const v = ch[k + 1];
      if (isLand[u] === 0 || isLand[v] === 0 || u === v) continue;
      if (!tInDeg.has(u)) tInDeg.set(u, 0);
      if (!tInDeg.has(v)) tInDeg.set(v, 0);
      let kids = tChildren.get(u);
      if (!kids) {
        kids = [];
        tChildren.set(u, kids);
      }
      if (!kids.includes(v)) {
        kids.push(v);
        let pars = tParents.get(v);
        if (!pars) {
          pars = [];
          tParents.set(v, pars);
        }
        pars.push(u);
        tInDeg.set(v, (tInDeg.get(v) ?? 0) + 1);
      }
    }
  }

  const topoQ: number[] = [];
  for (const [cid, deg] of tInDeg.entries()) {
    if (deg === 0) topoQ.push(cid);
  }
  let qPtr = 0;
  while (qPtr < topoQ.length) {
    const u = topoQ[qPtr++];
    const pars = tParents.get(u);
    if (pars && pars.length > 0) {
      let minParE = Infinity;
      for (let i = 0; i < pars.length; i += 1) {
        if (targetElev[pars[i]] < minParE) minParE = targetElev[pars[i]];
      }
      if (Number.isFinite(minParE) && targetElev[u] > minParE - 0.0004) {
        const carved = floor4(
          Math.max(seaLevel + 0.0005, Math.min(minParE, minParE - 0.0005)),
        );
        const safeCarved = Math.min(targetElev[u], Math.min(minParE, carved));
        if (safeCarved < targetElev[u]) {
          targetElev[u] = safeCarved;
          carvedSet.add(u);
        }
      }
    }
    const kids = tChildren.get(u);
    if (kids) {
      for (let i = 0; i < kids.length; i += 1) {
        const v = kids[i];
        const nextDeg = (tInDeg.get(v) ?? 1) - 1;
        tInDeg.set(v, nextDeg);
        if (nextDeg === 0) topoQ.push(v);
      }
    }
  }

  // 6. Phase B: after ALL valley carving has finalized `targetElev`, smooth, clip strictly
  //    at lake shorelines & landmass coastlines, snap tributaries flush to trunks, & verify 0 uphill!
  const finalizedTracedByIdx = new Map<number, Vec2[]>();

  for (let rIdx = 0; rIdx < tracedPlans.length; rIdx += 1) {
    const plan = tracedPlans[rIdx];
    const { name, chain, sinkKind, sinkTrunkIdx } = plan;
    const rawPts: Vec2[] = chain.map((cid) => [mesh.points[cid * 2], mesh.points[cid * 2 + 1]]);

    let snappedTrunkPt: Vec2 | null = null;
    if (sinkKind === 'trunk') {
      const parentPts = finalizedTracedByIdx.get(sinkTrunkIdx);
      if (!parentPts || parentPts.length < 2) continue;
      const joinRaw = rawPts[rawPts.length - 1];
      const prevLandCid = chain[Math.max(0, chain.length - 2)];
      const prevLandE = targetElev[prevLandCid];
      let bestIdx = -1;
      let bestD = Infinity;
      for (let k = 0; k < parentPts.length; k += 1) {
        const tp = parentPts[k];
        const tCid = mesh.findCell(tp[0], tp[1]);
        if (tCid < 0 || targetElev[tCid] > prevLandE) continue;
        const d = dist(joinRaw, tp);
        if (d < bestD) {
          bestD = d;
          bestIdx = k;
        }
      }
      if (bestIdx < 0 || bestD > 95) continue;
      snappedTrunkPt = [parentPts[bestIdx][0], parentPts[bestIdx][1]];
      rawPts[rawPts.length - 1] = snappedTrunkPt;
    }

    const smoothed = chaikinSmoothOpen(rawPts, 1, width, height);
    if (smoothed.length < 2) continue;

    const buildMonotonicClippedPolyline = (candidatePts: readonly Vec2[]): Vec2[] => {
      const validated: Vec2[] = [];
      let monoElev = targetElev[chain[0]];
      let chainCursor = 0;

      for (let k = 0; k < candidatePts.length; k += 1) {
        let pt: Vec2 = [
          Math.round(candidatePts[k][0] * 100) / 100,
          Math.round(candidatePts[k][1] * 100) / 100,
        ];

        if (k === 0) {
          const cid0 = mesh.findCell(pt[0], pt[1]);
          if (cid0 >= 0) monoElev = targetElev[cid0];
          if (isPointDeepInsideAnyLake(pt, lakeCoastlines, 1.0)) continue;
          validated.push(pt);
          continue;
        }

        const isLast = k === candidatePts.length - 1;
        const approxChainIdx = Math.max(
          chainCursor,
          clamp(
            Math.round((k / Math.max(1, candidatePts.length - 1)) * (chain.length - 1)),
            0,
            chain.length - 1,
          ),
        );

        const cid = mesh.findCell(pt[0], pt[1]);
        const ptElev = cid >= 0 ? targetElev[cid] : monoElev;

        if (cid >= 0 && ptElev > monoElev) {
          const anchorPt = isLast ? rawPts[rawPts.length - 1] : rawPts[approxChainIdx];
          let resolved = false;
          for (const pull of [0.5, 0.8, 1.0]) {
            const cand: Vec2 = [
              Math.round((pt[0] + (anchorPt[0] - pt[0]) * pull) * 100) / 100,
              Math.round((pt[1] + (anchorPt[1] - pt[1]) * pull) * 100) / 100,
            ];
            const cId = mesh.findCell(cand[0], cand[1]);
            if (cId >= 0 && targetElev[cId] <= monoElev) {
              pt = cand;
              resolved = true;
              break;
            }
          }
          if (!resolved && !isLast) {
            for (let j = approxChainIdx + 1; j < chain.length; j += 1) {
              if (targetElev[chain[j]] <= monoElev) {
                pt = [
                  Math.round(rawPts[j][0] * 100) / 100,
                  Math.round(rawPts[j][1] * 100) / 100,
                ];
                chainCursor = j;
                resolved = true;
                break;
              }
            }
          }
        }

        const prevPt = validated[validated.length - 1];
        if (!prevPt) {
          const cId = mesh.findCell(pt[0], pt[1]);
          if (cId >= 0 && !isPointDeepInsideAnyLake(pt, lakeCoastlines, 1.0)) {
            validated.push(pt);
            monoElev = targetElev[cId];
          }
          continue;
        }

        // Strict Lake Shoreline Clipping (0 vertices > 1.5u inside any lake!)
        if (lakeCoastlines.length > 0) {
          const hitLake = findFirstCoastlineCrossing(prevPt, pt, lakeCoastlines);
          const curInLake = isPointInsideAnyCoastline(pt, lakeCoastlines);
          if (hitLake || curInLake) {
            const mouthPt = hitLake?.pt ?? pt;
            const mCid = mesh.findCell(mouthPt[0], mouthPt[1]);
            if (
              mCid >= 0 &&
              targetElev[mCid] <= monoElev &&
              !isPointDeepInsideAnyLake(mouthPt, lakeCoastlines, 1.0) &&
              dist(prevPt, mouthPt) > 0.2
            ) {
              validated.push(mouthPt);
            }
            break;
          }
        }

        // Strict Landmass Coastline Clipping (0 sea overhang > 0.5u!)
        if (landmasses.length > 0 && !isPointInsideAnyCoastline(pt, landmasses)) {
          const hitCoast = findFirstCoastlineCrossing(prevPt, pt, landmasses);
          if (hitCoast) {
            let mouthPt: Vec2 = [
              Math.round(hitCoast.pt[0] * 100) / 100,
              Math.round(hitCoast.pt[1] * 100) / 100,
            ];
            let mCid = mesh.findCell(mouthPt[0], mouthPt[1]);
            if (mCid >= 0 && targetElev[mCid] > monoElev) {
              const dx = pt[0] - prevPt[0];
              const dy = pt[1] - prevPt[1];
              const dLen = Math.hypot(dx, dy);
              if (dLen > 1e-4) {
                const cand: Vec2 = [
                  Math.round((mouthPt[0] + (dx / dLen) * 0.25) * 100) / 100,
                  Math.round((mouthPt[1] + (dy / dLen) * 0.25) * 100) / 100,
                ];
                const cCid = mesh.findCell(cand[0], cand[1]);
                if (cCid >= 0 && targetElev[cCid] <= monoElev) {
                  mouthPt = cand;
                  mCid = cCid;
                }
              }
            }
            if (mCid >= 0 && targetElev[mCid] <= monoElev && dist(prevPt, mouthPt) > 0.2) {
              validated.push(mouthPt);
            }
          }
          break;
        }

        const finalCid = mesh.findCell(pt[0], pt[1]);
        if (finalCid < 0) continue;
        const finalElev = targetElev[finalCid];
        if (finalElev > monoElev) continue;

        if (Math.hypot(pt[0] - prevPt[0], pt[1] - prevPt[1]) > 0.5) {
          validated.push(pt);
          monoElev = finalElev;
          chainCursor = Math.max(chainCursor, approxChainIdx);
        }

        if (isLand[finalCid] === 0) break;
      }

      // Snap coastline/lake/trunk mouth cleanly if last vertex stopped slightly short
      if (validated.length >= 2) {
        const lastPt = validated[validated.length - 1];
        const lastCid = mesh.findCell(lastPt[0], lastPt[1]);
        const lastE = lastCid >= 0 ? targetElev[lastCid] : monoElev;
        if (sinkKind === 'trunk' && snappedTrunkPt && dist(lastPt, snappedTrunkPt) > 0.5 && dist(lastPt, snappedTrunkPt) <= 42) {
          const sCid = mesh.findCell(snappedTrunkPt[0], snappedTrunkPt[1]);
          if (sCid >= 0 && targetElev[sCid] <= lastE && !findFirstCoastlineCrossing(lastPt, snappedTrunkPt, lakeCoastlines)) {
            validated.push(snappedTrunkPt);
          }
        } else if (sinkKind === 'lake' && lakeCoastlines.length) {
          const sink = mesh.cellCenters[chain[chain.length - 1]];
          const lake = isPointInsideAnyCoastline(sink, lakeCoastlines);
          const mouth = downhillLakeMouth(lastPt, lake, lakeCoastlines, 2 * Math.sqrt(width * height / n),
            p => targetElev[mesh.findCell(...p)] <= lastE);
          if (mouth && dist(lastPt, mouth) > 1e-6) validated.push(mouth);
        } else if (sinkKind === 'ocean' && landmasses.length > 0 && isPointInsideAnyCoastline(lastPt, landmasses)) {
          const nearCoast = nearestPointOnCoastlines(lastPt, landmasses);
          if (nearCoast && nearCoast.dist > 0.5 && nearCoast.dist <= 38) {
            const cPt: Vec2 = [
              Math.round(nearCoast.pt[0] * 100) / 100,
              Math.round(nearCoast.pt[1] * 100) / 100,
            ];
            const cCid = mesh.findCell(cPt[0], cPt[1]);
            if (cCid >= 0 && targetElev[cCid] <= lastE && !findFirstCoastlineCrossing(lastPt, cPt, lakeCoastlines)) {
              validated.push(cPt);
            }
          }
        }
      }

      // Subdivide longest monotonic segment if clipping left 2..3 valid points
      let guard = 4;
      while (validated.length >= 2 && validated.length < 4 && guard-- > 0) {
        let bestIdx = -1;
        let bestLen = 0;
        let bestMid: Vec2 | null = null;
        for (let k = 0; k < validated.length - 1; k += 1) {
          const a = validated[k];
          const b = validated[k + 1];
          const segLen = dist(a, b);
          if (segLen <= bestLen || segLen < 2.0) continue;
          const mid: Vec2 = [
            Math.round(((a[0] + b[0]) * 0.5) * 100) / 100,
            Math.round(((a[1] + b[1]) * 0.5) * 100) / 100,
          ];
          if (isPointDeepInsideAnyLake(mid, lakeCoastlines, 1.0)) continue;
          const ca = mesh.findCell(a[0], a[1]);
          const cb = mesh.findCell(b[0], b[1]);
          const cm = mesh.findCell(mid[0], mid[1]);
          if (ca >= 0 && cb >= 0 && cm >= 0 && targetElev[cm] <= targetElev[ca] && targetElev[cm] >= targetElev[cb]) {
            bestLen = segLen;
            bestIdx = k;
            bestMid = mid;
          }
        }
        if (bestIdx < 0 || !bestMid) break;
        validated.splice(bestIdx + 1, 0, bestMid);
      }

      return validated;
    };

    let validatedPts = buildMonotonicClippedPolyline(smoothed);
    if (validatedPts.length < 4) {
      validatedPts = buildMonotonicClippedPolyline(rawPts);
    }
    if (validatedPts.length < 4) continue;

    // Require genuine net downhill drop across the emitted polyline
    const startCid = mesh.findCell(validatedPts[0][0], validatedPts[0][1]);
    const endPt = validatedPts[validatedPts.length - 1];
    const endCid = mesh.findCell(endPt[0], endPt[1]);
    if (startCid < 0 || endCid < 0) continue;
    if (targetElev[startCid] <= targetElev[endCid] + 1e-3) continue;

    // Final lake-interior check
    let lakeViolation = false;
    for (let k = 0; k < validatedPts.length; k += 1) {
      if (isPointDeepInsideAnyLake(validatedPts[k], lakeCoastlines, 1.2)) {
        lakeViolation = true;
        break;
      }
      if (k > 0 && segmentCrossesLakeInterior(validatedPts[k - 1], validatedPts[k], lakeCoastlines, 1.2)) {
        lakeViolation = true;
        break;
      }
    }
    if (lakeViolation) continue;

    finalizedTracedByIdx.set(rIdx, validatedPts);
    const riverWidth = Math.round(clamp(1.8 + Math.sqrt(chain.length) * 0.28, 2.0, 4.2) * 10) / 10;
    rivers.push({
      ...(name ? { name } : {}),
      points: validatedPts,
      width: riverWidth,
    });
  }

  for (const cid of carvedSet) {
    carvedCells.push(cid);
  }
  return { rivers, carvedCells };
}
