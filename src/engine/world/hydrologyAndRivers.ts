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
  getOrBuildMesh,
  getOrBuildBaseElevation,
  classifyBiome,
} from './meshAndElevation';
import { normalizedElevationToMeters, buildBathymetryAndContours } from './contoursAndBathymetry';
import { scatterFeatureSymbols } from './civilizationAndRoutes';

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

export function getOrBuildHydroCoreStage(
  doc: MapDocumentV1,
  mesh: MeshData,
  skipHydrology: boolean,
): HydroCoreStageData {
  const { width, height } = doc.coordinateSystem;
  const { seed, params } = doc.generator;
  const safeTemplate = normalizeContinentTemplate(params.template);
  const elevOvSig = fingerprintElevationOverrides(doc.overrides.cells);
  const coreKey = `${seed}|${width}|${height}|${mesh.cellCount}|${safeTemplate}|${params.roughness.toFixed(4)}|${params.seaLevel.toFixed(4)}|${params.moisture.toFixed(4)}|${elevOvSig}${skipHydrology ? '|fast' : ''}`;

  if (!skipHydrology) {
    const cached = hydroCoreCache.get(coreKey);
    if (cached) return cached;
  }

  const baseElevation = getOrBuildBaseElevation(
    mesh,
    seed,
    safeTemplate,
    params.roughness,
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

  // Classify water vs land: BFS from boundary water cells marks true Ocean;
  // enclosed water pockets become inland Lakes.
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

  let landCellCount = 0;
  for (let i = 0; i < n; i++) {
    if (isWater[i] === 1 && isOcean[i] === 0) {
      isLake[i] = 1;
    }
    if (isLand[i] === 1) {
      landCellCount++;
    }
  }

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

  // Shallow sea detection: ocean cells within 2 hops of land (or high seafloor)
  const isShallow = new Uint8Array(n);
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
  for (let i = 0; i < n; i++) {
    if (isOcean[i] === 1 && seaLevel > 0.1 && elevation[i] >= seaLevel - 0.065) {
      isShallow[i] = 1;
    }
  }

  // Extract smooth closed coastlines: landmasses, lakes, and coastal shallow shelf
  const smoothPasses = skipHydrology ? 1 : 2;
  const landOrLakeIds: number[] = [];
  const lakeIds: number[] = [];
  const shelfIds: number[] = [];
  for (let i = 0; i < n; i++) {
    if (isLand[i] === 1 || isLake[i] === 1) {
      landOrLakeIds.push(i);
      if (!skipHydrology) shelfIds.push(i);
    } else if (!skipHydrology && isShallow[i] === 1) {
      shelfIds.push(i);
    }
    if (isLake[i] === 1) {
      lakeIds.push(i);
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

  const rawLakeBoundary = extractBoundaryRings(lakeIds, mesh.cellPolygons);
  const lakes: RenderedCoastline[] = rawLakeBoundary.outerRings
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
    }));

  const shallowWaterPolygons: Vec2[][] = skipHydrology
    ? []
    : extractBoundaryRings(shelfIds, mesh.cellPolygons)
        .outerRings.map((ring) => chaikinSmoothClosed(ring, 2, width, height))
        .filter((ring) => ring.length >= 4 && polygonArea(ring) > 20);

  const filledElevation = new Float64Array(n);
  const downhill = new Int32Array(n).fill(-1);
  const flux = new Float64Array(n);
  const temperature = new Float64Array(n);
  const moisture = new Float64Array(n);
  const globalMoisture = clamp01(params.moisture);
  let rivers: RenderedRiver[] = [];

  if (skipHydrology) {
    // Lightweight drag-preview path: skip Priority-Flood, climate fBm, and river tracing
    filledElevation.set(elevation);
    for (let i = 0; i < n; i++) {
      const ny = mesh.points[i * 2 + 1] / height;
      const lat = 1 - Math.abs(ny * 2 - 1);
      const aboveSea =
        isLand[i] === 1 && seaLevel < 0.99
          ? Math.max(0, (elevation[i] - seaLevel) / (1 - seaLevel))
          : 0;
      temperature[i] = clamp01(lat * 0.85 + 0.1 - aboveSea * 0.62);
      moisture[i] = clamp01(globalMoisture * 0.78 + 0.14 - aboveSea * 0.14);
    }
  } else {
    // Stage 3A: Priority-Flood depression filling (guarantees strictly downhill, cycle-free drainage)
    const visited = new Uint8Array(n);
    const heap = new MinHeap(n);

    for (let i = 0; i < n; i++) {
      if (isOcean[i] === 1 || isLake[i] === 1) {
        visited[i] = 1;
        filledElevation[i] = elevation[i];
        heap.push(i, elevation[i]);
      }
    }

    // Fallback for 100% land maps (seaLevel === 0): map boundary cells act as outlets
    if (heap.size === 0) {
      for (let i = 0; i < n; i++) {
        if (mesh.cellIsBoundary[i] === 1) {
          visited[i] = 1;
          filledElevation[i] = elevation[i];
          heap.push(i, elevation[i]);
        }
      }
    }

    const FILL_EPS = 1e-4;
    while (heap.size > 0) {
      const u = heap.pop();
      const uElev = filledElevation[u];
      const nbs = mesh.cellNeighbors[u];
      for (let j = 0; j < nbs.length; j++) {
        const v = nbs[j];
        if (visited[v] === 0) {
          visited[v] = 1;
          const vElev = Math.max(elevation[v], uElev + FILL_EPS);
          filledElevation[v] = vElev;
          downhill[v] = u;
          heap.push(v, vElev);
        }
      }
    }

    // Refine downhill pointer to steepest strictly-lower neighbor (preserves strict DAG monotonicity)
    for (let i = 0; i < n; i++) {
      if (isLand[i] === 0) continue;
      const myElev = filledElevation[i];
      const nbs = mesh.cellNeighbors[i];
      let bestNb = downhill[i];
      let bestSlope = -1;
      const ix = mesh.points[i * 2];
      const iy = mesh.points[i * 2 + 1];
      for (let j = 0; j < nbs.length; j++) {
        const nb = nbs[j];
        const drop = myElev - filledElevation[nb];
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

    // Preliminary climate noise for precipitation & temperature
    const riverRng = createPrng(seed).fork('rivers');
    const climateNoise = createSimplex2D(riverRng.fork('climate'));
    const landIndices: number[] = [];

    for (let i = 0; i < n; i++) {
      const nx = mesh.points[i * 2] / width;
      const ny = mesh.points[i * 2 + 1] / height;
      const climNoise = fbm2D(climateNoise, nx * 2.4, ny * 1.8, { octaves: 3 });

      // Latitude gradient (poles cold, center warm) + altitude lapse rate
      const lat = 1 - Math.abs(ny * 2 - 1);
      const aboveSea =
        isLand[i] === 1 && seaLevel < 0.99
          ? Math.max(0, (elevation[i] - seaLevel) / (1 - seaLevel))
          : 0;
      temperature[i] = clamp01(lat * 0.85 + 0.1 + climNoise * 0.12 - aboveSea * 0.62);

      // Coastal moisture decay + climate variation
      const coastFactor = Math.exp(-distFromWater[i] * 0.15);
      moisture[i] = clamp01(
        globalMoisture * 0.68 + coastFactor * 0.34 + climNoise * 0.16 - aboveSea * 0.14,
      );

      if (isLand[i] === 1) {
        landIndices.push(i);
      }
    }

    // Flow accumulation in descending filledElevation order
    landIndices.sort((a, b) => filledElevation[b] - filledElevation[a]);
    for (let k = 0; k < landIndices.length; k++) {
      const cid = landIndices[k];
      flux[cid] += 0.45 + moisture[cid] * 0.9;
      const target = downhill[cid];
      if (target >= 0) {
        flux[target] += flux[cid];
      }
    }

    // Boost moisture slightly near major rivers
    for (let i = 0; i < n; i++) {
      if (isLand[i] === 1 && flux[i] > 6) {
        moisture[i] = clamp01(moisture[i] + Math.min(0.28, Math.log10(flux[i]) * 0.14));
      }
    }

    // Extract main river network (strictly monotonic, cycle-free)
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
    // on upland ridges/hills rather than partway down a valley floor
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

    // Order candidate river headwaters (river cells with 0 river-threshold tributaries)
    // plus secondary unclaimed high-flux stems downstream of closed pits/dams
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

    // Pre-evaluate downstream mouth discharge for each headwater so trunks sort first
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

    const claimedByRiver = new Uint8Array(n);
    const riverNameRng = createPrng(seed).fork('names').fork('rivers');
    const usedRiverNames = new Set<string>();
    const rawRivers: Array<{
      points: Vec2[];
      widths: number[];
      flow: number;
      sourceLakeId?: string;
    }> = [];

    const sampleRiverMeters = (pt: Vec2): number => {
      const cid = mesh.findCell(pt[0], pt[1]);
      if (cid < 0 || cid >= n) return 0;
      if (isLand[cid] === 0 || isLake[cid] === 1) return 0;
      if (lakes.length > 0 && isPointInsideAnyCoastline(pt, lakes)) return 0;
      return normalizedElevationToMeters(elevation[cid], seaLevel);
    };

    const roundPtKey = (pt: Vec2): string =>
      `${Math.round(pt[0] * 10)},${Math.round(pt[1] * 10)}`;

    const pickStrictRawDownhillNext = (
      curr: number,
      minRawElev: number,
      seen: ReadonlySet<number>,
      avoidLakeCells?: ReadonlySet<number>,
    ): number => {
      const pref = downhill[curr];
      if (
        pref >= 0 &&
        !seen.has(pref) &&
        !(avoidLakeCells && avoidLakeCells.has(pref)) &&
        (isLand[pref] === 0 || elevation[pref] <= minRawElev)
      ) {
        return pref;
      }
      const nbs = mesh.cellNeighbors[curr];
      // Immediate ocean/lake exit first (except source lake if outflow)
      let bestWater = -1;
      let bestWaterElev = Infinity;
      let bestLand = -1;
      let bestLandFilled = Infinity;
      let bestLandElev = Infinity;
      for (let j = 0; j < nbs.length; j += 1) {
        const nb = nbs[j];
        if (seen.has(nb)) continue;
        if (avoidLakeCells && avoidLakeCells.has(nb)) continue;
        if (isLand[nb] === 0) {
          if (elevation[nb] < bestWaterElev) {
            bestWaterElev = elevation[nb];
            bestWater = nb;
          }
        } else if (elevation[nb] <= minRawElev) {
          const fe = filledElevation[nb];
          if (fe < bestLandFilled - 1e-6 || (Math.abs(fe - bestLandFilled) <= 1e-6 && elevation[nb] < bestLandElev)) {
            bestLandFilled = fe;
            bestLandElev = elevation[nb];
            bestLand = nb;
          }
        }
      }
      if (bestWater >= 0) return bestWater;
      return bestLand;
    };

    const finalizeMonotonicClippedRiver = (
      chain: readonly number[],
      rawWidths: readonly number[],
      peakFlow: number,
      sourceLakeId?: string,
    ): { points: Vec2[]; widths: number[]; flow: number } | null => {
      if (chain.length < 3) return null;
      const rawPts: Vec2[] = chain.map((cid) => [mesh.points[cid * 2], mesh.points[cid * 2 + 1]]);
      const smoothedPts = chaikinSmoothOpen(rawPts, 1, width, height);
      if (smoothedPts.length < 3) return null;

      // 1. Strict monotonic downhill pullback against actual terrain elevation field
      const monoPts: Vec2[] = [];
      const seenKeys = new Set<string>();
      let prevMeters = sampleRiverMeters(rawPts[0]);
      let chainCursor = 0;

      for (let k = 0; k < smoothedPts.length; k += 1) {
        let pt: Vec2 = [smoothedPts[k][0], smoothedPts[k][1]];
        if (k === 0) {
          pt = [rawPts[0][0], rawPts[0][1]];
          prevMeters = sampleRiverMeters(pt);
          const key0 = roundPtKey(pt);
          seenKeys.add(key0);
          monoPts.push(pt);
          continue;
        }

        const approxIdx = Math.max(
          chainCursor,
          clamp(
            Math.round((k / Math.max(1, smoothedPts.length - 1)) * (chain.length - 1)),
            0,
            chain.length - 1,
          ),
        );

        let m = sampleRiverMeters(pt);
        if (m > prevMeters) {
          const anchor = rawPts[approxIdx];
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
          if (!fixed) {
            for (let j = approxIdx + 1; j < chain.length; j += 1) {
              const jm = sampleRiverMeters(rawPts[j]);
              if (jm <= prevMeters) {
                pt = [rawPts[j][0], rawPts[j][1]];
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

      // 2. Exact coastline & lake mouth clipping (0 sea overhang > 0.5u!)
      let startIdx = 0;
      if (landmasses.length > 0) {
        while (startIdx < monoPts.length && !isPointInsideAnyCoastline(monoPts[startIdx], landmasses)) {
          startIdx += 1;
        }
        if (startIdx >= monoPts.length) return null;
      }

      const clipped: Vec2[] = [monoPts[startIdx]];
      const clippedKeys = new Set<string>([roundPtKey(monoPts[startIdx])]);
      let lastMeters = sampleRiverMeters(monoPts[startIdx]);

      for (let i = startIdx + 1; i < monoPts.length; i += 1) {
        const prev = clipped[clipped.length - 1];
        const cur = monoPts[i];

        // Check entry into an inland lake (skip sourceLakeId for lake outflow rivers)
        if (lakes.length > 0) {
          const hitLake = findFirstCoastlineCrossing(prev, cur, lakes, sourceLakeId);
          const curInLake = isPointInsideAnyCoastline(cur, lakes, sourceLakeId);
          if (hitLake || curInLake) {
            let mouthPt: Vec2 = hitLake ? hitLake.pt : cur;
            if (sampleRiverMeters(mouthPt) > lastMeters) {
              // Nudge fractionally into lake so mouth sits on lake rim (<= 0.4u) with 0m elevation
              const dx = cur[0] - mouthPt[0];
              const dy = cur[1] - mouthPt[1];
              const dLen = Math.hypot(dx, dy);
              if (dLen > 1e-4) {
                const step = Math.min(0.4, dLen);
                mouthPt = [mouthPt[0] + (dx / dLen) * step, mouthPt[1] + (dy / dLen) * step];
              }
            }
            if (sampleRiverMeters(mouthPt) <= lastMeters) {
              const mk = roundPtKey(mouthPt);
              if (!clippedKeys.has(mk)) {
                clippedKeys.add(mk);
                clipped.push(mouthPt);
              }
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
                // Step 0.25u outward across the smoothed coastline (<= 0.25u << 0.5u limit)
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

      // If clipping trimmed a valid 3-point river just below 4 vertices, cleanly subdivide longest monotonic segment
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

      // Final strict monotonic verification pass
      let prevFinalM = sampleRiverMeters(clipped[0]);
      for (let k = 1; k < clipped.length; k += 1) {
        const m = sampleRiverMeters(clipped[k]);
        if (m > prevFinalM) return null;
        prevFinalM = m;
      }

      // Interpolate widths smoothly along finalized polyline
      const widths: number[] = new Array(clipped.length);
      for (let k = 0; k < clipped.length; k += 1) {
        const t = clipped.length > 1 ? k / (clipped.length - 1) : 0;
        const fIdx = t * (rawWidths.length - 1);
        const lo = Math.floor(fIdx);
        const hi = Math.min(rawWidths.length - 1, lo + 1);
        const frac = fIdx - lo;
        widths[k] = rawWidths[lo] * (1 - frac) + rawWidths[hi] * frac;
      }

      return { points: clipped, widths, flow: peakFlow };
    };

    const traceAndCommitRiverFromSeed = (seedCell: number): void => {
      if (rawRivers.length >= 26) return;
      if (claimedByRiver[seedCell] === 1) return;

      // Walk upstream along strictly higher-elevation unclaimed feeders so rivers start in upland hills/mountains
      let startCell = seedCell;
      const upSeen = new Set<number>([startCell]);
      for (let upStep = 0; upStep < 12; upStep += 1) {
        const up = bestUphillFeeder[startCell];
        if (
          up < 0 ||
          upSeen.has(up) ||
          isLand[up] === 0 ||
          claimedByRiver[up] === 1 ||
          elevation[up] <= elevation[startCell]
        ) {
          break;
        }
        upSeen.add(up);
        startCell = up;
      }

      const chain: number[] = [];
      const seen = new Set<number>();
      let curr = startCell;
      let minRawElev = elevation[startCell];

      while (curr >= 0 && !seen.has(curr)) {
        seen.add(curr);
        chain.push(curr);
        if (isLand[curr] === 0) {
          break; // Reached ocean or lake mouth!
        }
        if (chain.length > 1 && claimedByRiver[curr] === 1) {
          break;
        }
        const next = pickStrictRawDownhillNext(curr, minRawElev, seen);
        if (next < 0) break; // Reached true closed depression / uphill barrier — stop cleanly!
        minRawElev = isLand[next] === 0 ? 0 : Math.min(minRawElev, elevation[next]);
        curr = next;
      }

      if (chain.length < 4) {
        return;
      }

      const rawWidths: number[] = chain.map((cid, idx) => {
        const f = idx === chain.length - 1 && idx > 0 ? flux[chain[idx - 1]] : flux[cid];
        return Math.min(4.8, 0.9 + Math.sqrt(Math.max(1, f)) * 0.24);
      });
      const peakFlow = flux[chain[Math.max(0, chain.length - 2)]];
      const finalized = finalizeMonotonicClippedRiver(chain, rawWidths, peakFlow);
      if (!finalized) return;

      for (let k = 0; k < chain.length - 1; k += 1) {
        if (isLand[chain[k]] === 1) claimedByRiver[chain[k]] = 1;
      }
      rawRivers.push(finalized);
    };

    for (const hw of riverHeadwaters) {
      traceAndCommitRiverFromSeed(hw);
    }
    for (const stem of secondaryStems) {
      if (rawRivers.length >= 26) break;
      traceAndCommitRiverFromSeed(stem);
    }

    // Inland Lake Hydrology: attach strictly-downhill exorheic outflow rivers OR explicitly classify
    // closed-basin lakes as `endorheic_salt` so ZERO lakes are left hydrologically orphaned!
    for (let lkIdx = 0; lkIdx < lakes.length; lkIdx += 1) {
      const lake = lakes[lkIdx];
      let existingOutflowIdx = -1;
      let hasInflow = false;
      for (let rIdx = 0; rIdx < rawRivers.length; rIdx += 1) {
        const pts = rawRivers[rIdx].points;
        if (pts.length < 2) continue;
        const head = pts[0];
        const mouth = pts[pts.length - 1];
        if (pointInPolygon(head, lake.points) || minDistToClosedRingEdges(head, lake.points) <= 22) {
          existingOutflowIdx = rIdx;
          break;
        }
        if (pointInPolygon(mouth, lake.points) || minDistToClosedRingEdges(mouth, lake.points) <= 22) {
          hasInflow = true;
        }
      }
      if (existingOutflowIdx >= 0) {
        rawRivers[existingOutflowIdx].sourceLakeId = lake.id;
        continue;
      }

      // Gather lake cells inside this lake polygon and their bordering land rim cells
      const lakeCellSet = new Set<number>();
      for (let i = 0; i < n; i += 1) {
        if (isLake[i] === 0) continue;
        const pt: Vec2 = [mesh.points[i * 2], mesh.points[i * 2 + 1]];
        if (
          pt[0] >= lake.bbox[0] - 4 &&
          pt[0] <= lake.bbox[2] + 4 &&
          pt[1] >= lake.bbox[1] - 4 &&
          pt[1] <= lake.bbox[3] + 4 &&
          (pointInPolygon(pt, lake.points) || minDistToClosedRingEdges(pt, lake.points) <= 18)
        ) {
          lakeCellSet.add(i);
        }
      }

      const rimCandidates = new Set<number>();
      for (const lc of lakeCellSet) {
        const nbs = mesh.cellNeighbors[lc];
        for (let j = 0; j < nbs.length; j += 1) {
          const nb = nbs[j];
          if (isLand[nb] === 1 && !lakeCellSet.has(nb)) {
            const nbPt: Vec2 = [mesh.points[nb * 2], mesh.points[nb * 2 + 1]];
            if (minDistToClosedRingEdges(nbPt, lake.points) <= 24) {
              rimCandidates.add(nb);
            }
          }
        }
      }

      const sortedRim = Array.from(rimCandidates).sort(
        (a, b) => elevation[a] - elevation[b] || filledElevation[a] - filledElevation[b],
      );

      let attachedOutflow = false;
      for (let rTry = 0; rTry < Math.min(4, sortedRim.length) && !attachedOutflow; rTry += 1) {
        const startCell = sortedRim[rTry];
        const chain: number[] = [];
        const seen = new Set<number>();
        let curr = startCell;
        let minRawElev = elevation[startCell];

        while (curr >= 0 && !seen.has(curr) && chain.length < 96) {
          seen.add(curr);
          chain.push(curr);
          if (isLand[curr] === 0) break;
          if (chain.length >= 4 && claimedByRiver[curr] === 1) break;
          const next = pickStrictRawDownhillNext(curr, minRawElev, seen, lakeCellSet);
          if (next < 0) break;
          minRawElev = isLand[next] === 0 ? 0 : Math.min(minRawElev, elevation[next]);
          curr = next;
        }

        if (chain.length < 4) continue;
        // Require a real downhill outflow reaching sea, another lake, or an established river (or significant drop)
        const tailCell = chain[chain.length - 1];
        const reachesDrainage =
          isLand[tailCell] === 0 ||
          claimedByRiver[tailCell] === 1 ||
          elevation[startCell] - elevation[tailCell] >= 0.04;
        if (!reachesDrainage) continue;

        const baseFlow = Math.max(12, flux[startCell] + lakeCellSet.size * 3.5);
        const rawWidths = chain.map((cid, idx) => {
          const f = Math.max(baseFlow, flux[cid] + idx * 1.4);
          return Math.min(4.4, 1.0 + Math.sqrt(Math.max(1, f)) * 0.22);
        });
        const finalized = finalizeMonotonicClippedRiver(chain, rawWidths, baseFlow, lake.id);
        if (!finalized) continue;
        if (minDistToClosedRingEdges(finalized.points[0], lake.points) > 24) continue;

        rawRivers.push({ ...finalized, sourceLakeId: lake.id });
        attachedOutflow = true;
      }

      if (!attachedOutflow) {
        // Explicit closed-basin salt lake classification (with or without inflow streams)
        void hasInflow;
        lake.hydrologyType = 'endorheic_salt';
      }
    }

    rawRivers.sort((a, b) => b.flow - a.flow);
    rivers = rawRivers.map((r, idx) => ({
      id: `river_${idx}`,
      name: generateRiverName(riverNameRng, usedRiverNames),
      points: r.points,
      widths: r.widths,
      flow: r.flow,
    }));

    // Link each exorheic lake cleanly to its finalized outlet river ID
    for (let idx = 0; idx < rawRivers.length; idx += 1) {
      const srcLakeId = rawRivers[idx].sourceLakeId;
      if (!srcLakeId) continue;
      const lake = lakes.find((lk) => lk.id === srcLakeId);
      if (lake) {
        lake.hydrologyType = 'exorheic';
        lake.outletRiverId = rivers[idx].id;
      }
    }
    for (let lkIdx = 0; lkIdx < lakes.length; lkIdx += 1) {
      const lake = lakes[lkIdx];
      if (!lake.hydrologyType) {
        lake.hydrologyType = 'endorheic_salt';
      }
    }
  }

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
  const hydroKey = `${seed}|${width}|${height}|${mesh.cellCount}|${safeTemplate}|${params.roughness.toFixed(4)}|${params.seaLevel.toFixed(4)}|${params.moisture.toFixed(4)}|${cellOvSig}${skipHydrology ? '|fast' : ''}`;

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

  // Compute biomes (applying explicit biome overrides last)
  const biomes: BiomeId[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const ov = cellOverrides[String(i)];
    if (ov?.biome !== undefined) {
      biomes[i] = ov.biome;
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

  // 1. Classify land vs ocean/lake sinks (including sculpted lake polygons)
  const lakeBBoxes = lakePolygons.map((poly) => computeBBox(poly));
  const isWater = new Uint8Array(n);
  const isOcean = new Uint8Array(n);
  const isLake = new Uint8Array(n);
  const isLand = new Uint8Array(n);
  const queue = new Int32Array(n);
  let qHead = 0;
  let qTail = 0;

  for (let i = 0; i < n; i += 1) {
    let inCustomLake = false;
    if (lakePolygons.length > 0) {
      const px = mesh.points[i * 2];
      const py = mesh.points[i * 2 + 1];
      for (let lk = 0; lk < lakePolygons.length; lk += 1) {
        const bb = lakeBBoxes[lk];
        if (px < bb[0] || px > bb[2] || py < bb[1] || py > bb[3]) continue;
        if (pointInPolygon([px, py], lakePolygons[lk])) {
          inCustomLake = true;
          break;
        }
      }
    }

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
  for (let i = 0; i < n; i += 1) {
    if (isWater[i] === 1 && isOcean[i] === 0) {
      isLake[i] = 1;
    }
  }

  // 2. Priority-Flood depression filling (strictly cycle-free downhill DAG)
  const filledElev = new Float64Array(n);
  const downhill = new Int32Array(n).fill(-1);
  const visited = new Uint8Array(n);
  const heap = new MinHeap(n);

  for (let i = 0; i < n; i += 1) {
    if (isOcean[i] === 1 || isLake[i] === 1) {
      visited[i] = 1;
      filledElev[i] = Math.min(targetElev[i], seaLevel - 0.01);
      heap.push(i, filledElev[i]);
    }
  }
  if (heap.size === 0) {
    for (let i = 0; i < n; i += 1) {
      if (mesh.cellIsBoundary[i] === 1) {
        visited[i] = 1;
        filledElev[i] = targetElev[i];
        heap.push(i, targetElev[i]);
      }
    }
  }

  const FILL_EPS = 1e-4;
  while (heap.size > 0) {
    const u = heap.pop();
    const uElev = filledElev[u];
    const nbs = mesh.cellNeighbors[u];
    for (let j = 0; j < nbs.length; j += 1) {
      const v = nbs[j];
      if (visited[v] === 0) {
        visited[v] = 1;
        const vElev = Math.max(targetElev[v], uElev + FILL_EPS);
        filledElev[v] = vElev;
        downhill[v] = u;
        heap.push(v, vElev);
      }
    }
  }

  // Refine downhill pointer to steepest strictly-lower neighbor in filledElev
  const landCells: number[] = [];
  for (let i = 0; i < n; i += 1) {
    if (isLand[i] === 0) continue;
    landCells.push(i);
    const myElev = filledElev[i];
    const nbs = mesh.cellNeighbors[i];
    let bestNb = downhill[i];
    let bestSlope = -1;
    const ix = mesh.points[i * 2];
    const iy = mesh.points[i * 2 + 1];
    for (let j = 0; j < nbs.length; j += 1) {
      const nb = nbs[j];
      const drop = myElev - filledElev[nb];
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

  const MAX_SILL_CARVE = 0.14;
  const claimedRiverCells = new Uint8Array(n);
  const carvedSet = new Set<number>();
  const floor4 = (v: number): number => Math.floor(clamp01(v) * 10000) / 10000;
  const tracedChains: Array<{ name?: string; chain: number[] }> = [];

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

    // If anchor sits just offshore or in a lake, snap to the highest-drainage nearby land cell (<= 3 hops)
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

    // If seedCell sits on a tiny local ridge with < 2 upstream steps, prefer a nearby 1-ring valley cell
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

    // 4. Walk upstream along true reverse-DAG headwater chain to find upland source
    let headCell = seedCell;
    const upVisited = new Set<number>([headCell]);
    for (let step = 0; step < 32; step += 1) {
      const up = bestUpChild[headCell];
      if (up < 0 || upVisited.has(up) || isLand[up] === 0) break;
      upVisited.add(up);
      headCell = up;
    }

    // 5. Trace strictly downhill along Priority-Flood steepest-descent `downhill[]` hops
    const chain: number[] = [];
    const seen = new Set<number>();
    let curr = headCell;
    let runningRawElev = targetElev[curr];

    while (curr >= 0 && !seen.has(curr) && chain.length < 96) {
      if (chain.length > 0 && isLand[curr] === 1) {
        const rawE = targetElev[curr];
        // Never climb over a steep mountain barrier; terminate cleanly before any tall uphill ridge!
        if (rawE - runningRawElev > MAX_SILL_CARVE) {
          break;
        }
        // Never carve or step uphill onto an already-claimed trunk river cell
        if (claimedRiverCells[curr] === 1 && rawE > runningRawElev) {
          break;
        }
        runningRawElev = Math.min(runningRawElev, rawE);
      }

      seen.add(curr);
      chain.push(curr);

      if (isLand[curr] === 0) {
        break; // Reached ocean or lake mouth!
      }
      if (claimedRiverCells[curr] === 1 && chain.length >= 4) {
        break; // Cleanly joined existing trunk at confluence!
      }
      curr = downhill[curr];
    }

    if (chain.length < 3) continue;

    // Require genuine overall downhill drop from headwater to mouth
    const headRawElev = targetElev[chain[0]];
    const tailCell = chain[chain.length - 1];
    const tailRawElev =
      isLand[tailCell] === 0
        ? Math.min(targetElev[tailCell], seaLevel - 0.005)
        : targetElev[tailCell];
    if (headRawElev <= tailRawElev + 1e-3) continue;

    // Gently carve minor sills along unclaimed land cells using 4-decimal floored elevations
    // so every consecutive cell is strictly non-increasing and matches committed CellOverride values exactly.
    let prevElev = targetElev[chain[0]];
    for (let k = 1; k < chain.length; k += 1) {
      const cid = chain[k];
      if (isLand[cid] === 0) break;
      if (claimedRiverCells[cid] === 1) {
        if (targetElev[cid] > prevElev) {
          chain.length = k;
        }
        break;
      }
      const curElev = targetElev[cid];
      if (curElev > prevElev - 0.0004) {
        const carved = floor4(Math.min(prevElev, Math.max(seaLevel + 0.001, prevElev - 0.0006)));
        if (carved < curElev) {
          targetElev[cid] = carved;
          carvedSet.add(cid);
        }
      }
      prevElev = Math.min(prevElev, targetElev[cid]);
    }

    if (chain.length < 3) continue;

    for (let k = 0; k < chain.length; k += 1) {
      if (isLand[chain[k]] === 1) {
        claimedRiverCells[chain[k]] = 1;
      }
    }

    tracedChains.push({
      ...(anchor.name && anchor.name.trim() ? { name: anchor.name.trim() } : {}),
      chain,
    });
  }

  // 6. Phase B: after ALL valley carving has finalized `targetElev`, smooth and strictly validate every river
  for (let rIdx = 0; rIdx < tracedChains.length; rIdx += 1) {
    const { name, chain } = tracedChains[rIdx];
    const rawPts: Vec2[] = chain.map((cid) => [mesh.points[cid * 2], mesh.points[cid * 2 + 1]]);
    const smoothed = chaikinSmoothOpen(rawPts, 1, width, height);
    if (smoothed.length < 3) continue;

    const buildMonotonicPolyline = (candidatePts: readonly Vec2[]): Vec2[] => {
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
          if (cid0 >= 0) {
            monoElev = targetElev[cid0];
          }
          validated.push(pt);
          continue;
        }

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
          // Pull vertex cleanly back toward the Voronoi channel centerline
          const anchorPt = rawPts[approxChainIdx];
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

          // If the centerline cell is still higher than `monoElev` (e.g. previous vertex dipped into a low pocket),
          // advance downstream along `chain` to find the next cell with elevation <= `monoElev`.
          if (!resolved) {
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

        // HARD MONOTONIC INVARIANT GATE: never emit ANY vertex whose cell elevation exceeds `monoElev`
        const finalCid = mesh.findCell(pt[0], pt[1]);
        if (finalCid < 0) continue;
        const finalElev = targetElev[finalCid];
        if (finalElev > monoElev) {
          continue;
        }

        const prevPt = validated[validated.length - 1];
        if (!prevPt || Math.hypot(pt[0] - prevPt[0], pt[1] - prevPt[1]) > 0.5) {
          validated.push(pt);
          monoElev = finalElev;
          chainCursor = Math.max(chainCursor, approxChainIdx);
        }

        // Once the river enters an ocean or lake cell, terminate cleanly at the mouth
        if (isLand[finalCid] === 0) {
          break;
        }
      }

      return validated;
    };

    let validatedPts = buildMonotonicPolyline(smoothed);
    if (validatedPts.length < 3) {
      validatedPts = buildMonotonicPolyline(rawPts);
    }
    if (validatedPts.length < 3) continue;

    // Require genuine net downhill drop across the emitted polyline
    const startCid = mesh.findCell(validatedPts[0][0], validatedPts[0][1]);
    const endPt = validatedPts[validatedPts.length - 1];
    const endCid = mesh.findCell(endPt[0], endPt[1]);
    if (startCid < 0 || endCid < 0) continue;
    if (targetElev[startCid] <= targetElev[endCid] + 1e-3) continue;

    const riverWidth = Math.round(clamp(1.6 + Math.sqrt(chain.length) * 0.24, 1.8, 3.6) * 10) / 10;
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
