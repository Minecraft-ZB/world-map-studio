/**
 * World Map Studio — Stage 4: Procedural Realms, Exclave Cleanup, Secondary Provinces & Watertight Borders
 *
 * Pure TypeScript, zero DOM / React dependencies, 100% deterministic.
 */

import type {
  MeshData,
  RenderScene,
  RenderedProvince,
  RenderedRealm,
} from '../../schema/engine-contract';
import type {
  MapDocumentV1,
  ProvinceEntity,
  RealmEntity,
  RealmGeometry,
  SettlementEntity,
  Vec2,
} from '../../schema/types';
import {
  assembleMultiPolygon,
  chaikinSmoothClosed,
  computeBBox,
  dist,
  distSq,
  extractBoundaryRings,
  pointInPolygonWithHoles,
  pointToSegmentDistance,
  polygonArea,
  polygonCentroid,
  stripClosingDuplicate,
  vertexKey,
} from '../geometry';
import { normalizedElevationToMeters } from './contoursAndBathymetry';
import { MinHeap } from '../heap';
import { normalizeMultiPolygonWinding } from '../polygonBoolean';
import { createPrng, cyrb128 } from '../prng';
import { darkenHexColor, deriveProvinceColors } from '../utils';
import {
  cellHashUnit,
  type HydrologyStageData,
  type ProceduralRealmStageData,
  proceduralRealmCache,
  CUSTOM_GEOMETRY_EXTENSION_KEY,
  FREE_CANVAS_EXTENSION_KEY,
} from './meshAndElevation';

export function hasCustomRealmGeometry(realm: RealmEntity): boolean {
  const ext = realm.extensions?.[CUSTOM_GEOMETRY_EXTENSION_KEY];
  return Boolean(ext && ext.enabled === true);
}

export function hasFreeCanvasRealm(realm: RealmEntity): boolean {
  const ext = realm.extensions?.[FREE_CANVAS_EXTENSION_KEY];
  return Boolean(ext && ext.enabled === true);
}

/**
 * Converts a `RealmGeometry` (Polygon or MultiPolygon) into winding-normalized closed rings
 * `[polygonIdx][ringIdx][vertexIdx]` (outer CW, holes CCW), filtering degenerate rings.
 */
export function realmGeometryToPolygons(
  geometry: RealmGeometry | undefined,
): Vec2[][][] {
  if (!geometry) return [];
  const rawPolys =
    geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
  return normalizeMultiPolygonWinding(rawPolys);
}

export function polygonWithHolesNetArea(poly: readonly Vec2[][]): number {
  if (poly.length === 0) return 0;
  let net = polygonArea(poly[0]);
  for (let i = 1; i < poly.length; i += 1) {
    net -= polygonArea(poly[i]);
  }
  return Math.max(0, net);
}

function minDistanceToPolygonRings(point: Vec2, poly: readonly Vec2[][]): number {
  let minD = Infinity;
  for (let r = 0; r < poly.length; r += 1) {
    const ring = poly[r];
    const len = ring.length;
    if (len < 2) continue;
    for (let i = 0; i < len; i += 1) {
      const a = ring[i];
      const b = ring[(i + 1) % len];
      if (Math.abs(a[0] - b[0]) < 1e-9 && Math.abs(a[1] - b[1]) < 1e-9) continue;
      const d = pointToSegmentDistance(point, a, b);
      if (d < minD) minD = d;
    }
  }
  return minD;
}

/**
 * Finds a deterministic deep interior visual anchor point inside a polygon with optional holes
 * (approximate pole of inaccessibility via 2-stage grid search + scanline fallback for slivers).
 */
export function findPolygonInteriorPoint(
  poly: readonly Vec2[][],
  fallback: Vec2,
): Vec2 {
  const outer = poly[0];
  if (!outer || outer.length < 3) {
    return [fallback[0], fallback[1]];
  }

  const [minX, minY, maxX, maxY] = computeBBox(outer);
  const w = maxX - minX;
  const h = maxY - minY;
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 1e-6 || h <= 1e-6) {
    return [fallback[0], fallback[1]];
  }

  const best: { pt: Vec2 | null; dist: number } = { pt: null, dist: -1 };

  const consider = (pt: Vec2): void => {
    if (!Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) return;
    if (!pointInPolygonWithHoles(pt, poly)) return;
    const d = minDistanceToPolygonRings(pt, poly);
    if (d > best.dist) {
      best.dist = d;
      best.pt = [pt[0], pt[1]];
    }
  };

  const openOuter = stripClosingDuplicate(outer);
  const centroid = polygonCentroid(openOuter);
  consider(centroid);
  consider([(minX + maxX) * 0.5, (minY + maxY) * 0.5]);

  const coarseSteps = 9;
  const cellW = w / coarseSteps;
  const cellH = h / coarseSteps;
  for (let gy = 0; gy < coarseSteps; gy += 1) {
    const py = minY + (gy + 0.5) * cellH;
    for (let gx = 0; gx < coarseSteps; gx += 1) {
      consider([minX + (gx + 0.5) * cellW, py]);
    }
  }

  // Horizontal scanline fallback for very thin/sliver polygons
  if (!best.pt) {
    const scanCount = 7;
    for (let s = 1; s <= scanCount; s += 1) {
      const scanY = minY + (h * s) / (scanCount + 1);
      const xs: number[] = [];
      for (let i = 0; i < openOuter.length; i += 1) {
        const a = openOuter[i];
        const b = openOuter[(i + 1) % openOuter.length];
        if ((a[1] > scanY) !== (b[1] > scanY)) {
          const x = a[0] + ((scanY - a[1]) * (b[0] - a[0])) / (b[1] - a[1]);
          if (Number.isFinite(x)) xs.push(x);
        }
      }
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        consider([(xs[k] + xs[k + 1]) * 0.5, scanY]);
      }
    }
  }

  if (best.pt) {
    const [bx, by] = best.pt;
    const fineSteps = 5;
    const halfW = cellW * 0.6;
    const halfH = cellH * 0.6;
    for (let fy = 0; fy < fineSteps; fy += 1) {
      const ty = (fy / (fineSteps - 1)) * 2 - 1;
      for (let fx = 0; fx < fineSteps; fx += 1) {
        const tx = (fx / (fineSteps - 1)) * 2 - 1;
        consider([bx + tx * halfW, by + ty * halfH]);
      }
    }
    return best.pt;
  }

  if (Number.isFinite(centroid[0]) && Number.isFinite(centroid[1])) {
    return centroid;
  }
  return [fallback[0], fallback[1]];
}

/**
 * Picks the largest-area polygon block in a MultiPolygon and computes a guaranteed interior anchor.
 */
export function findMultiPolygonInteriorAnchor(
  polygons: readonly Vec2[][][],
  fallback: Vec2,
): Vec2 {
  if (polygons.length === 0) {
    return [fallback[0], fallback[1]];
  }
  let largestPoly = polygons[0];
  let largestArea = polygonWithHolesNetArea(largestPoly);
  for (let i = 1; i < polygons.length; i += 1) {
    const a = polygonWithHolesNetArea(polygons[i]);
    if (a > largestArea) {
      largestArea = a;
      largestPoly = polygons[i];
    }
  }
  return findPolygonInteriorPoint(largestPoly, fallback);
}

export function fingerprintRealmState(
  realmCells: Record<string, string | null>,
  realms: readonly RealmEntity[],
): string {
  const rcKeys = Object.keys(realmCells);
  rcKeys.sort();
  let acc = `rc=${rcKeys.length}:`;
  for (let i = 0; i < rcKeys.length; i++) {
    const k = rcKeys[i];
    acc += `${k}=${realmCells[k] ?? ''};`;
  }
  acc += `|r=${realms.length}:`;
  for (let i = 0; i < realms.length; i++) {
    const r = realms[i];
    const isCustomGeom = hasCustomRealmGeometry(r);
    const isFreeCanvas = hasFreeCanvasRealm(r);
    const geomSig =
      (isCustomGeom || r.source === 'manual') && r.geometry
        ? JSON.stringify(r.geometry)
        : '';
    acc += `${r.id},${r.name},${r.type},${r.color},${r.borderColor ?? ''},${r.capitalId ?? ''},${r.locked ? '1' : '0'},${r.labelAnchor[0].toFixed(1)},${r.labelAnchor[1].toFixed(1)},${r.source},cg=${isCustomGeom ? '1' : '0'},fc=${isFreeCanvas ? '1' : '0'},${geomSig};`;
  }
  return acc;
}

export function fingerprintProvinceState(
  provinces: readonly ProvinceEntity[] | undefined,
): string {
  if (!provinces || provinces.length === 0) return 'p=0';
  let acc = `p=${provinces.length}:`;
  for (let i = 0; i < provinces.length; i += 1) {
    const p = provinces[i];
    acc += `${p.id},${p.name},${p.realmId ?? ''},${p.color ?? ''},${p.capitalId ?? ''},${p.locked ? '1' : '0'},${p.labelAnchor[0].toFixed(1)},${p.labelAnchor[1].toFixed(1)},${JSON.stringify(p.polygons)};`;
  }
  return acc;
}

/* -------------------------------------------------------------------------- */
/* Stage 4: Multi-Source Dijkstra Realms & Watertight Border Stitching        */
/* -------------------------------------------------------------------------- */

export function getOrBuildProceduralRealms(
  hydro: HydrologyStageData,
  seed: string,
  realmCount: number,
  cachePrefix: string,
): ProceduralRealmStageData {
  const safeCount = Math.max(0, Math.min(32, Math.round(realmCount)));
  const key = `${cachePrefix}|realms=${safeCount}`;
  const cached = proceduralRealmCache.get(key);
  if (cached) return cached;

  const { mesh, isLand, isShallow, elevation, biomes, flux, seaLevel } = hydro;
  const n = mesh.cellCount;
  const cellRealmIdx = new Int32Array(n).fill(-1);

  if (safeCount === 0 || hydro.landCellCount === 0) {
    const empty: ProceduralRealmStageData = {
      cellRealmIdx,
      capitalCells: new Int32Array(0),
      actualCount: 0,
    };
    proceduralRealmCache.set(key, empty);
    return empty;
  }

  const stateSeedHashes = cyrb128(`${seed}::states`);

  // Precompute connected land component sizes so capitals never spawn on tiny 1–5 cell offshore skerries
  const landCompId = new Int32Array(n).fill(-1);
  const landCompSize: number[] = [];
  const bfsQueue = new Int32Array(n);
  for (let i = 0; i < n; i += 1) {
    if (isLand[i] === 0 || landCompId[i] >= 0) continue;
    const cid = landCompSize.length;
    let qH = 0;
    let qT = 0;
    landCompId[i] = cid;
    bfsQueue[qT++] = i;
    while (qH < qT) {
      const u = bfsQueue[qH++];
      const nbs = mesh.cellNeighbors[u];
      for (let j = 0; j < nbs.length; j += 1) {
        const nb = nbs[j];
        if (isLand[nb] === 1 && landCompId[nb] < 0) {
          landCompId[nb] = cid;
          bfsQueue[qT++] = nb;
        }
      }
    }
    landCompSize.push(qT);
  }

  // Score candidate capital cells on habitable land (per-cell hash prevents stream shifts)
  const candidateScores: Array<{ cellId: number; score: number }> = [];
  for (let i = 0; i < n; i++) {
    if (isLand[i] === 0) continue;
    const b = biomes[i];
    const aboveSea =
      seaLevel < 0.99 ? Math.max(0, (elevation[i] - seaLevel) / (1 - seaLevel)) : 0;

    const meters = normalizedElevationToMeters(elevation[i], seaLevel);
    if (meters > 1100) continue;
    let score = 2.0;
    if (meters >= 120 && meters <= 650) score += 2;
    if (mesh.cellNeighbors[i].some(j => normalizedElevationToMeters(elevation[j], seaLevel) > 1100)) score -= 6;
    if (b === 'grassland' || b === 'temperate_forest' || b === 'farmland') score += 3.2;
    else if (b === 'savanna' || b === 'taiga') score += 1.8;
    else if (b === 'tropical_forest') score += 1.2;
    else if (b === 'desert' || b === 'tundra') score -= 1.2;
    else if (b === 'mountain' || b === 'snow' || b === 'wetland') score -= 2.5;

    if (aboveSea < 0.35) score += 1.5;
    if (flux[i] > 10) score += 1.8;

    // Heavily penalize tiny 1–6 cell offshore islets as sovereign capital sites
    const islandCells = landCompId[i] >= 0 ? landCompSize[landCompId[i]] : 0;
    if (islandCells <= 6) {
      score -= 12.0;
    } else if (islandCells <= 14) {
      score -= 3.0;
    }

    // Coastal access bonus
    const nbs = mesh.cellNeighbors[i];
    for (let j = 0; j < nbs.length; j++) {
      if (isLand[nbs[j]] === 0) {
        score += 1.2;
        break;
      }
    }

    score += cellHashUnit(stateSeedHashes, i, 1) * 1.4;
    candidateScores.push({ cellId: i, score });
  }

  candidateScores.sort((a, b) => b.score - a.score);

  // Furthest-point spaced capital selection
  const targetCount = Math.min(safeCount, candidateScores.length);
  const capitals: number[] = [];
  let minSep = Math.sqrt((mesh.width * mesh.height) / Math.max(1, targetCount)) * 0.42;

  for (let pass = 0; pass < 3 && capitals.length < targetCount; pass++) {
    const minSepSq = minSep * minSep;
    const poolLimit = Math.min(candidateScores.length, Math.max(200, targetCount * 45));
    for (let k = 0; k < poolLimit && capitals.length < targetCount; k++) {
      const cid = candidateScores[k].cellId;
      if (capitals.includes(cid)) continue;
      const pt: Vec2 = [mesh.points[cid * 2], mesh.points[cid * 2 + 1]];
      let farEnough = true;
      for (const cap of capitals) {
        const capPt: Vec2 = [mesh.points[cap * 2], mesh.points[cap * 2 + 1]];
        if (distSq(pt, capPt) < minSepSq) {
          farEnough = false;
          break;
        }
      }
      if (farEnough) {
        capitals.push(cid);
      }
    }
    minSep *= 0.55;
  }

  // Fallback fill if map land is tiny
  for (let k = 0; k < candidateScores.length && capitals.length < targetCount; k++) {
    const cid = candidateScores[k].cellId;
    if (!capitals.includes(cid)) {
      capitals.push(cid);
    }
  }

  const actualCount = capitals.length;
  const capitalCells = Int32Array.from(capitals);

  // Multi-source terrain-weighted Dijkstra expansion
  const bestCost = new Float64Array(n).fill(Infinity);
  const owner = new Int32Array(n).fill(-1);
  const expansionPower = new Float64Array(actualCount);
  const heap = new MinHeap(n);

  for (let r = 0; r < actualCount; r++) {
    const cap = capitals[r];
    expansionPower[r] = 0.84 + cellHashUnit(stateSeedHashes, r, 2) * (1.18 - 0.84);
    bestCost[cap] = 0;
    owner[cap] = r;
    heap.push(cap, 0);
  }

  while (heap.size > 0) {
    const u = heap.pop();
    const r = owner[u];
    const uCost = bestCost[u];
    const ux = mesh.points[u * 2];
    const uy = mesh.points[u * 2 + 1];
    const nbs = mesh.cellNeighbors[u];

    for (let j = 0; j < nbs.length; j++) {
      const nb = nbs[j];
      const stepDist = Math.hypot(mesh.points[nb * 2] - ux, mesh.points[nb * 2 + 1] - uy);
      let mult = 1.0;

      if (isLand[nb] === 0) {
        // Sea crossing is heavily penalized so realms prefer contiguous landmasses
        // but can still jump narrow straits in archipelago/shattered templates
        mult = isShallow[nb] === 1 ? 8.5 : 18.0;
      } else {
        const b = biomes[nb];
        const slope = Math.abs(elevation[nb] - elevation[u]);
        mult = 1.0 + slope * 7.5;
        if (b === 'mountain' || b === 'snow') mult += 3.6;
        else if (b === 'desert' || b === 'wetland' || b === 'tundra') mult += 1.4;
      }

      const nextCost = uCost + (stepDist * mult) / expansionPower[r];
      if (nextCost < bestCost[nb]) {
        bestCost[nb] = nextCost;
        owner[nb] = r;
        heap.push(nb, nextCost);
      }
    }
  }

  // Assign only land cells
  for (let i = 0; i < n; i++) {
    if (isLand[i] === 1) {
      cellRealmIdx[i] = owner[i];
    }
  }

  // Iterative 1–5 cell exclave cleanup (eliminates BOTH landlocked enclaves & detached cross-sea micro-exclaves!)
  const visitedComp = new Uint8Array(n);
  const compStack = new Int32Array(n);
  for (let pass = 0; pass < 6; pass += 1) {
    let changed = false;
    const realmCellsMap: number[][] = Array.from({ length: actualCount }, () => []);
    for (let i = 0; i < n; i += 1) {
      const r = cellRealmIdx[i];
      if (isLand[i] === 1 && r >= 0 && r < actualCount) {
        realmCellsMap[r].push(i);
      }
    }

    for (let r = 0; r < actualCount; r += 1) {
      const cellsOfR = realmCellsMap[r];
      if (cellsOfR.length === 0) continue;
      for (let i = 0; i < cellsOfR.length; i += 1) {
        visitedComp[cellsOfR[i]] = 0;
      }

      const comps: number[][] = [];
      for (let i = 0; i < cellsOfR.length; i += 1) {
        const start = cellsOfR[i];
        if (visitedComp[start] === 1) continue;
        visitedComp[start] = 1;
        let sp = 0;
        compStack[sp++] = start;
        const comp: number[] = [];
        while (sp > 0) {
          const u = compStack[--sp];
          comp.push(u);
          const nbs = mesh.cellNeighbors[u];
          for (let j = 0; j < nbs.length; j += 1) {
            const nb = nbs[j];
            if (isLand[nb] === 1 && cellRealmIdx[nb] === r && visitedComp[nb] === 0) {
              visitedComp[nb] = 1;
              compStack[sp++] = nb;
            }
          }
        }
        comps.push(comp);
      }

      if (comps.length <= 1) continue;
      comps.sort((a, b) => b.length - a.length);

      // Ensure capital sits in primary mainland component comps[0]
      if (!comps[0].includes(capitalCells[r])) {
        capitalCells[r] = comps[0][0];
      }

      for (let k = 1; k < comps.length; k += 1) {
        const comp = comps[k];
        if (comp.length > 5) continue;

        // Count land neighbors belonging to other realms
        const borderCounts = new Map<number, number>();
        for (let ci = 0; ci < comp.length; ci += 1) {
          const nbs = mesh.cellNeighbors[comp[ci]];
          for (let j = 0; j < nbs.length; j += 1) {
            const nb = nbs[j];
            if (isLand[nb] === 0) continue;
            const nbR = cellRealmIdx[nb];
            if (nbR >= 0 && nbR !== r) {
              borderCounts.set(nbR, (borderCounts.get(nbR) ?? 0) + 1);
            }
          }
        }

        let bestOther = -1;
        let bestCount = 0;
        for (const [otherR, cnt] of borderCounts.entries()) {
          if (cnt > bestCount) {
            bestCount = cnt;
            bestOther = otherR;
          }
        }

        if (bestOther >= 0) {
          // Absorb land-adjacent exclave into dominant bordering realm
          for (let ci = 0; ci < comp.length; ci += 1) {
            cellRealmIdx[comp[ci]] = bestOther;
          }
          changed = true;
        } else {
          // Detached 1–5 cell cross-sea skerry/micro-exclave: leave unclaimed rather than cross-sea speckling
          for (let ci = 0; ci < comp.length; ci += 1) {
            cellRealmIdx[comp[ci]] = -1;
          }
          changed = true;
        }
      }
    }

    if (!changed) break;
  }

  const stage: ProceduralRealmStageData = {
    cellRealmIdx,
    capitalCells,
    actualCount,
  };
  proceduralRealmCache.set(key, stage);
  return stage;
}

/**
 * Finds the deepest interior cell of a realm (visual pole of inaccessibility)
 * via inward BFS from boundary cells so realm labels sit squarely inside core territory.
 */
export function findInteriorAnchor(
  cellIds: readonly number[],
  cellSet: ReadonlySet<number>,
  mesh: MeshData,
  fallback: Vec2,
): Vec2 {
  if (cellIds.length === 0) return [fallback[0], fallback[1]];
  if (cellIds.length === 1) {
    const c = cellIds[0];
    return [mesh.points[c * 2], mesh.points[c * 2 + 1]];
  }

  // Find largest connected component so label sits in the mainland rather than a tiny exclave
  const visited = new Set<number>();
  let largestComp: number[] = [];

  for (const start of cellIds) {
    if (visited.has(start)) continue;
    const comp: number[] = [];
    const stack: number[] = [start];
    visited.add(start);
    while (stack.length > 0) {
      const u = stack.pop()!;
      comp.push(u);
      const nbs = mesh.cellNeighbors[u];
      for (let j = 0; j < nbs.length; j++) {
        const nb = nbs[j];
        if (cellSet.has(nb) && !visited.has(nb)) {
          visited.add(nb);
          stack.push(nb);
        }
      }
    }
    if (comp.length > largestComp.length) {
      largestComp = comp;
    }
  }

  if (largestComp.length === 0) return [fallback[0], fallback[1]];

  // Multi-source BFS inward from component boundary cells
  const compSet = new Set<number>(largestComp);
  const depth = new Map<number, number>();
  const bfs: number[] = [];

  for (const c of largestComp) {
    const nbs = mesh.cellNeighbors[c];
    let isEdge = mesh.cellIsBoundary[c] === 1;
    if (!isEdge) {
      for (let j = 0; j < nbs.length; j++) {
        if (!compSet.has(nbs[j])) {
          isEdge = true;
          break;
        }
      }
    }
    if (isEdge) {
      depth.set(c, 0);
      bfs.push(c);
    }
  }

  let head = 0;
  let deepestCell = largestComp[0];
  let maxDepth = -1;

  while (head < bfs.length) {
    const u = bfs[head++];
    const d = depth.get(u) ?? 0;
    if (d > maxDepth) {
      maxDepth = d;
      deepestCell = u;
    }
    const nbs = mesh.cellNeighbors[u];
    for (let j = 0; j < nbs.length; j++) {
      const nb = nbs[j];
      if (compSet.has(nb) && !depth.has(nb)) {
        depth.set(nb, d + 1);
        bfs.push(nb);
      }
    }
  }

  // Average the top deepest cells slightly for balanced centering
  let sx = 0;
  let sy = 0;
  let cnt = 0;
  for (const c of largestComp) {
    if ((depth.get(c) ?? 0) === maxDepth) {
      sx += mesh.points[c * 2];
      sy += mesh.points[c * 2 + 1];
      cnt++;
    }
  }

  if (cnt > 0) {
    const avg: Vec2 = [sx / cnt, sy / cnt];
    const nearest = mesh.findCell(avg[0], avg[1], deepestCell);
    if (nearest >= 0 && compSet.has(nearest)) {
      return avg;
    }
  }

  return [mesh.points[deepestCell * 2], mesh.points[deepestCell * 2 + 1]];
}

/**
 * Resolves per-cell owning realmId and stitches watertight smoothed realm polygons
 * and border segments, pinning all triple-junction vertices so neighboring borders
 * align with zero gaps or overlaps.
 */
export function resolveRenderedRealms(
  doc: MapDocumentV1,
  hydro: HydrologyStageData,
  procRealms: ProceduralRealmStageData,
): {
  cellRealmIds: Array<string | null>;
  renderedRealms: RenderedRealm[];
} {
  const { mesh, isLand } = hydro;
  const { width, height } = mesh;
  const n = mesh.cellCount;

  const realmById = new Map<string, RealmEntity>();
  for (const realm of doc.layers.realms) {
    realmById.set(realm.id, realm);
  }

  const cellRealmIds: Array<string | null> = new Array(n).fill(null);

  if (doc.layers.realms.length === 0) {
    return { cellRealmIds, renderedRealms: [] };
  }

  // 1. Seed from procedural realm assignment (only if that realm still exists in doc.layers.realms)
  for (let i = 0; i < n; i++) {
    if (isLand[i] === 0) continue;
    const pIdx = procRealms.cellRealmIdx[i];
    if (pIdx >= 0) {
      const candidateId = `realm_${pIdx}`;
      if (realmById.has(candidateId)) {
        cellRealmIds[i] = candidateId;
      }
    }
  }

  // 2. Apply sparse realmCells overrides (explicit territory transfers / creations / removals)
  // In backdrop mode, landless maps, or realms flagged with `wms.freeCanvas`, allow painting across the full canvas.
  const allowAnyCanvasGlobal =
    Boolean(doc.view.backdrop) || hydro.landmasses.length === 0;
  const realmOverrides = doc.overrides.realmCells;
  for (const key of Object.keys(realmOverrides)) {
    const cid = Number(key);
    if (!Number.isInteger(cid) || cid < 0 || cid >= n) continue;
    const target = realmOverrides[key];
    if (target === null) {
      cellRealmIds[cid] = null;
      continue;
    }
    const targetRealm = realmById.get(target);
    if (!targetRealm) continue;
    const allowWaterForTarget =
      allowAnyCanvasGlobal || hasFreeCanvasRealm(targetRealm);
    if (isLand[cid] === 0 && !allowWaterForTarget) {
      cellRealmIds[cid] = null;
      continue;
    }
    cellRealmIds[cid] = target;
  }

  // Group cells by realmId
  const cellsByRealm = new Map<string, number[]>();
  for (const realm of doc.layers.realms) {
    cellsByRealm.set(realm.id, []);
  }
  for (let i = 0; i < n; i++) {
    const rid = cellRealmIds[i];
    if (rid !== null) {
      cellsByRealm.get(rid)?.push(i);
    }
  }

  // 3. Fallback for imported handcrafted realms that carry explicit geometry but 0 assigned cells
  // (skipped for exact custom-geometry realms and backdrop/landless canvases to preserve vector crispness)
  for (const realm of doc.layers.realms) {
    const list = cellsByRealm.get(realm.id);
    if (
      list &&
      list.length === 0 &&
      realm.geometry &&
      realm.source === 'manual' &&
      !hasCustomRealmGeometry(realm) &&
      !allowAnyCanvasGlobal
    ) {
      const polys =
        realm.geometry.type === 'Polygon'
          ? [realm.geometry.coordinates]
          : realm.geometry.coordinates;
      for (let i = 0; i < n; i++) {
        if (isLand[i] === 0 || cellRealmIds[i] !== null) continue;
        const pt: Vec2 = [mesh.points[i * 2], mesh.points[i * 2 + 1]];
        for (const poly of polys) {
          if (pointInPolygonWithHoles(pt, poly)) {
            cellRealmIds[i] = realm.id;
            list.push(i);
            break;
          }
        }
      }
    }
  }

  // 4. Identify triple-junction vertices across all realm/water/unclaimed labels
  // so pinned Chaikin smoothing makes shared realm borders fit identically.
  const vertexOwners = new Map<string, Set<string>>();
  for (let i = 0; i < n; i++) {
    const ownerTag =
      cellRealmIds[i] !== null
        ? cellRealmIds[i]!
        : isLand[i] === 0
          ? '__WATER__'
          : '__UNCLAIMED__';
    const poly = mesh.cellPolygons[i];
    for (let k = 0; k < poly.length; k++) {
      const vk = vertexKey(poly[k]);
      let set = vertexOwners.get(vk);
      if (!set) {
        set = new Set<string>();
        vertexOwners.set(vk, set);
      }
      set.add(ownerTag);
    }
  }

  const pinnedKeys = new Set<string>();
  for (const [vk, owners] of vertexOwners.entries()) {
    if (owners.size >= 3) {
      pinnedKeys.add(vk);
    }
  }

  // 5. Stitch smoothed MultiPolygons & borderSegments for each realm
  // Merges authoritative custom vector polygons (`wms.customGeometry` or cell-less `realm.geometry`)
  // with Voronoi brush-painted `overrides.realmCells` seamlessly.
  const renderedRealms: RenderedRealm[] = [];

  for (const realm of doc.layers.realms) {
    const cellIds = cellsByRealm.get(realm.id) ?? [];
    const borderColor = realm.borderColor ?? darkenHexColor(realm.color, 0.65);
    const useCustomGeometry =
      hasCustomRealmGeometry(realm) ||
      (cellIds.length === 0 &&
        realm.geometry !== undefined &&
        realm.source !== 'generated');

    const customPolygons = useCustomGeometry
      ? realmGeometryToPolygons(realm.geometry)
      : [];
    const customBorders: Vec2[][] = [];
    let customArea = 0;
    for (const poly of customPolygons) {
      customArea += polygonWithHolesNetArea(poly);
      for (const ring of poly) {
        customBorders.push(ring);
      }
    }

    let cellPolygons: Vec2[][][] = [];
    const cellBorders: Vec2[][] = [];
    let cellArea = 0;

    if (cellIds.length > 0) {
      const raw = extractBoundaryRings(cellIds, mesh.cellPolygons);
      const smoothedOuters = raw.outerRings
        .map((ring) => chaikinSmoothClosed(ring, 1, width, height, pinnedKeys))
        .filter((ring) => ring.length >= 4 && polygonArea(ring) > 4);

      const smoothedHoles = raw.holeRings
        .map((ring) => chaikinSmoothClosed(ring, 1, width, height, pinnedKeys))
        .filter((ring) => ring.length >= 4 && polygonArea(ring) > 4);

      cellPolygons = normalizeMultiPolygonWinding(
        assembleMultiPolygon(smoothedOuters, smoothedHoles),
      );
      for (const poly of cellPolygons) {
        for (let rIdx = 0; rIdx < poly.length; rIdx++) {
          const ring = poly[rIdx];
          const a = polygonArea(ring);
          cellArea += rIdx === 0 ? a : -a;
          cellBorders.push(ring);
        }
      }
      cellArea = Math.max(0, cellArea);
    }

    const polygons: Vec2[][][] = normalizeMultiPolygonWinding([
      ...customPolygons,
      ...cellPolygons,
    ]);
    const borderSegments: Vec2[][] = [...customBorders, ...cellBorders];
    const totalArea = Math.max(0, customArea + cellArea);

    let labelAnchor: Vec2;
    if (realm.locked) {
      labelAnchor = [realm.labelAnchor[0], realm.labelAnchor[1]];
    } else if (customPolygons.length > 0 && customArea >= cellArea) {
      labelAnchor = findMultiPolygonInteriorAnchor(customPolygons, realm.labelAnchor);
    } else if (cellIds.length > 0) {
      const cellSet = new Set<number>(cellIds);
      labelAnchor = findInteriorAnchor(cellIds, cellSet, mesh, realm.labelAnchor);
    } else {
      labelAnchor = [realm.labelAnchor[0], realm.labelAnchor[1]];
    }

    renderedRealms.push({
      id: realm.id,
      name: realm.name,
      type: realm.type,
      color: realm.color,
      borderColor,
      capitalId: realm.capitalId ?? null,
      labelAnchor,
      polygons,
      borderSegments,
      area: totalArea,
      cellIds,
      source: realm.source,
    });
  }

  return { cellRealmIds, renderedRealms };
}

/**
 * Converts `RenderedRealm.polygons` into a valid, winding-normalized Zod/GeoJSON `RealmGeometry`.
 */
export function polygonsToRealmGeometry(
  polygons: Vec2[][][],
): RealmGeometry | undefined {
  const validPolys = normalizeMultiPolygonWinding(polygons);

  if (validPolys.length === 0) {
    return undefined;
  }
  if (validPolys.length === 1) {
    return {
      type: 'Polygon',
      coordinates: validPolys[0],
    };
  }
  return {
    type: 'MultiPolygon',
    coordinates: validPolys,
  };
}

/**
 * Synchronizes materialized realm geometry & labelAnchor from a built `RenderScene`
 * onto a mutable clone of `doc.layers.realms` so external consumers get up-to-date polygons.
 */
export function syncMaterializedRealmsToDocument(
  doc: MapDocumentV1,
  scene: RenderScene,
): void {
  const renderedMap = new Map<string, RenderedRealm>();
  for (const rr of scene.realms) {
    renderedMap.set(rr.id, rr);
  }

  doc.layers.realms = doc.layers.realms.map((realm) => {
    const rr = renderedMap.get(realm.id);
    if (!rr) return realm;
    const next: RealmEntity = {
      ...realm,
      borderColor: realm.borderColor ?? rr.borderColor,
      labelAnchor: realm.locked ? realm.labelAnchor : [rr.labelAnchor[0], rr.labelAnchor[1]],
    };
    // Keep authoritative custom vector geometry intact so brush cell merges never duplicate it
    if (hasCustomRealmGeometry(realm)) {
      return next;
    }
    const geometry = polygonsToRealmGeometry(rr.polygons);
    if (geometry) {
      next.geometry = geometry;
    } else {
      delete next.geometry;
    }
    return next;
  });
}

/* -------------------------------------------------------------------------- */
/* Stage 6: Labels & Immutable RenderScene Assembly                           */
/* -------------------------------------------------------------------------- */

export function resolveRenderedProvinces(
  doc: MapDocumentV1,
  renderedRealms: readonly RenderedRealm[],
): RenderedProvince[] {
  const rawProvinces = doc.layers.provinces;
  if (!rawProvinces || rawProvinces.length === 0) {
    return [];
  }

  const realmColorById = new Map<string, string>();
  for (const r of renderedRealms) {
    realmColorById.set(r.id, r.color);
  }
  for (const r of doc.layers.realms) {
    if (!realmColorById.has(r.id)) {
      realmColorById.set(r.id, r.color);
    }
  }

  const out: RenderedProvince[] = [];
  for (let i = 0; i < rawProvinces.length; i += 1) {
    const prov = rawProvinces[i];
    const polygons = normalizeMultiPolygonWinding(prov.polygons ?? []);
    let area = 0;
    for (let p = 0; p < polygons.length; p += 1) {
      area += polygonWithHolesNetArea(polygons[p]);
    }

    const parentColor = prov.realmId ? realmColorById.get(prov.realmId) : undefined;
    const { color, borderColor } = deriveProvinceColors(
      prov.color,
      parentColor,
      prov.id,
    );

    let labelAnchor: Vec2 = [prov.labelAnchor[0], prov.labelAnchor[1]];
    if (!prov.locked && polygons.length > 0) {
      const anchorInside = polygons.some((poly) =>
        pointInPolygonWithHoles(labelAnchor, poly),
      );
      if (!anchorInside) {
        labelAnchor = findMultiPolygonInteriorAnchor(polygons, labelAnchor);
      }
    }

    const rendered: RenderedProvince = {
      id: prov.id,
      name: prov.name,
      realmId: prov.realmId ?? null,
      color,
      borderColor,
      polygons,
      labelAnchor,
      area: Math.max(0, area),
      capitalId: prov.capitalId ?? null,
    };
    if (prov.notes !== undefined) rendered.notes = prov.notes;
    if (prov.locked !== undefined) rendered.locked = prov.locked;
    out.push(rendered);
  }

  return out;
}

const PROVINCE_PREFIX_POOL: readonly string[] = [
  '苍', '白', '青', '银', '赤', '翠', '霜', '晨', '星', '岚',
  '北', '南', '东', '西', '云', '风', '石', '金', '曜', '碧',
  '松', '鹿', '铁', '明', '清', '寒', '幽', '玉', '玄', '澜',
];

const PROVINCE_CORE_POOL: readonly string[] = [
  '河', '原', '岭', '湾', '谷', '川', '林', '泽', '关', '野',
  '岳', '汀', '溪', '沙', '丘', '陵', '渡', '坪', '泉', '崖',
];

const PROVINCE_SUFFIX_POOL: readonly string[] = ['行省', '州', '郡', '领'];

/**
 * Automatically partitions large procedural realms into contiguous, watertight secondary
 * provinces (`ProvinceEntity[]`) using realm-confined multi-source Voronoi Dijkstra,
 * triple-junction-pinned Chaikin smoothing, and winding-normalized MultiPolygons.
 */
export function generateProceduralProvinces(
  doc: MapDocumentV1,
  hydro: HydrologyStageData,
  renderedRealms: readonly RenderedRealm[],
  settlements: readonly SettlementEntity[],
): ProvinceEntity[] {
  const { mesh, elevation, biomes } = hydro;
  const { width, height } = mesh;
  const n = mesh.cellCount;
  const provRng = createPrng(doc.generator.seed).fork('provinces');
  const usedNames = new Set<string>();
  const provinces: ProvinceEntity[] = [];

  const pickProvinceName = (capitalName: string | undefined, idx: number): string => {
    const suffix = PROVINCE_SUFFIX_POOL[idx % PROVINCE_SUFFIX_POOL.length];
    if (capitalName && capitalName.length >= 2) {
      const stem = capitalName.slice(0, 2);
      const cand = `${stem}${suffix}`;
      if (!usedNames.has(cand)) {
        usedNames.add(cand);
        return cand;
      }
    }
    for (let attempt = 0; attempt < 24; attempt += 1) {
      const a = provRng.pick(PROVINCE_PREFIX_POOL);
      const b = provRng.pick(PROVINCE_CORE_POOL);
      if (a === b) continue;
      const cand = `${a}${b}${suffix}`;
      if (!usedNames.has(cand)) {
        usedNames.add(cand);
        return cand;
      }
    }
    const fallback = `第${provinces.length + 1}${suffix}`;
    usedNames.add(fallback);
    return fallback;
  };

  // Identify realms large enough to subdivide (fallback to largest realm >= 20 cells if none >= 48)
  const qualifyingRealms = renderedRealms.filter((rr) => rr.cellIds.length >= 48);
  const targetRealms =
    qualifyingRealms.length > 0
      ? qualifyingRealms
      : [...renderedRealms]
          .filter((rr) => rr.cellIds.length >= 20)
          .sort((a, b) => b.cellIds.length - a.cellIds.length)
          .slice(0, 1);

  if (targetRealms.length === 0) return [];

  // Assign province labels per cell across target realms so triple junctions stay pinned
  const cellProvinceTag = new Int32Array(n).fill(-1);
  interface PendingProvince {
    tag: number;
    realm: RenderedRealm;
    seedCell: number;
    capitalId: string | null;
    capitalName?: string;
    cells: number[];
  }
  const pending: PendingProvince[] = [];
  let nextTag = 0;

  for (let rIdx = 0; rIdx < targetRealms.length; rIdx += 1) {
    const rr = targetRealms[rIdx];
    const realmCells = rr.cellIds;
    const realmCellSet = new Set<number>(realmCells);
    const provCount =
      realmCells.length >= 280
        ? Math.min(5, Math.floor(realmCells.length / 65))
        : realmCells.length >= 140
          ? 3
          : 2;

    // Select provincial seed cells (prefer settlements inside this realm, spaced apart)
    const realmSettles = settlements
      .filter((s) => s.realmId === rr.id && s.status !== 'ruined')
      .sort((a, b) => b.importance - a.importance || a.id.localeCompare(b.id));

    const seeds: Array<{ cellId: number; capitalId: string | null; capitalName?: string }> = [];
    const usedSeedCells = new Set<number>();

    for (let s = 0; s < realmSettles.length && seeds.length < provCount; s += 1) {
      const st = realmSettles[s];
      const cid = mesh.findCell(st.position[0], st.position[1]);
      if (cid < 0 || !realmCellSet.has(cid) || usedSeedCells.has(cid)) continue;
      if (seeds.length > 0) {
        const minSeedDist = Math.sqrt(rr.area / Math.max(2, provCount)) * 0.42;
        const farEnough = seeds.every(
          (ex) => dist(mesh.cellCenters[ex.cellId], mesh.cellCenters[cid]) >= minSeedDist,
        );
        if (!farEnough) continue;
      }
      usedSeedCells.add(cid);
      seeds.push({ cellId: cid, capitalId: st.id, capitalName: st.name });
    }

    // Furthest-point fill for any remaining provincial seats
    while (seeds.length < provCount) {
      let bestCell = -1;
      let bestMinDistSq = -1;
      for (let i = 0; i < realmCells.length; i += 1) {
        const cid = realmCells[i];
        if (usedSeedCells.has(cid)) continue;
        let minD2 = Infinity;
        if (seeds.length === 0) {
          minD2 = 1;
        } else {
          for (let s = 0; s < seeds.length; s += 1) {
            const d2 = distSq(mesh.cellCenters[cid], mesh.cellCenters[seeds[s].cellId]);
            if (d2 < minD2) minD2 = d2;
          }
        }
        if (minD2 > bestMinDistSq) {
          bestMinDistSq = minD2;
          bestCell = cid;
        }
      }
      if (bestCell < 0) break;
      usedSeedCells.add(bestCell);
      seeds.push({ cellId: bestCell, capitalId: null });
    }

    if (seeds.length < 2) continue;

    // Multi-source terrain-weighted Dijkstra strictly confined inside `realmCellSet`
    const bestCost = new Map<number, number>();
    const ownerLocal = new Map<number, number>();
    const heap = new MinHeap(realmCells.length + 4);

    for (let p = 0; p < seeds.length; p += 1) {
      const sc = seeds[p].cellId;
      bestCost.set(sc, 0);
      ownerLocal.set(sc, p);
      heap.push(sc, 0);
    }

    while (heap.size > 0) {
      const u = heap.pop();
      const pOwner = ownerLocal.get(u)!;
      const uCost = bestCost.get(u)!;
      const ux = mesh.points[u * 2];
      const uy = mesh.points[u * 2 + 1];
      const nbs = mesh.cellNeighbors[u];
      for (let j = 0; j < nbs.length; j += 1) {
        const nb = nbs[j];
        if (!realmCellSet.has(nb)) continue;
        const stepDist = Math.hypot(mesh.points[nb * 2] - ux, mesh.points[nb * 2 + 1] - uy);
        const slope = Math.abs(elevation[nb] - elevation[u]);
        const b = biomes[nb];
        let mult = 1.0 + slope * 6.0;
        if (b === 'mountain' || b === 'snow') mult += 2.2;
        const nextCost = uCost + stepDist * mult;
        const prev = bestCost.get(nb);
        if (prev === undefined || nextCost < prev) {
          bestCost.set(nb, nextCost);
          ownerLocal.set(nb, pOwner);
          heap.push(nb, nextCost);
        }
      }
    }

    // Collect assigned cells per local province
    const grouped: number[][] = Array.from({ length: seeds.length }, () => []);
    for (let i = 0; i < realmCells.length; i += 1) {
      const cid = realmCells[i];
      const localP = ownerLocal.get(cid);
      if (localP !== undefined) {
        grouped[localP].push(cid);
      }
    }

    for (let p = 0; p < seeds.length; p += 1) {
      const pCells = grouped[p];
      if (pCells.length < 6) continue;
      const tag = nextTag++;
      for (let k = 0; k < pCells.length; k += 1) {
        cellProvinceTag[pCells[k]] = tag;
      }
      pending.push({
        tag,
        realm: rr,
        seedCell: seeds[p].cellId,
        capitalId: seeds[p].capitalId,
        capitalName: seeds[p].capitalName,
        cells: pCells,
      });
    }
  }

  if (pending.length === 0) return [];

  // Pin vertices shared by >= 3 distinct tags (provinces / non-province cells) for watertight fit
  const vertTags = new Map<string, Set<number>>();
  for (let i = 0; i < n; i += 1) {
    const tag = cellProvinceTag[i];
    const poly = mesh.cellPolygons[i];
    for (let k = 0; k < poly.length; k += 1) {
      const vk = vertexKey(poly[k]);
      let set = vertTags.get(vk);
      if (!set) {
        set = new Set<number>();
        vertTags.set(vk, set);
      }
      set.add(tag);
    }
  }
  const pinnedKeys = new Set<string>();
  for (const [vk, set] of vertTags.entries()) {
    if (set.size >= 3) pinnedKeys.add(vk);
  }

  for (let i = 0; i < pending.length; i += 1) {
    const item = pending[i];
    const raw = extractBoundaryRings(item.cells, mesh.cellPolygons);
    const smoothedOuters = raw.outerRings
      .map((ring) => chaikinSmoothClosed(ring, 1, width, height, pinnedKeys))
      .filter((ring) => ring.length >= 4 && polygonArea(ring) > 12);
    const smoothedHoles = raw.holeRings
      .map((ring) => chaikinSmoothClosed(ring, 1, width, height, pinnedKeys))
      .filter((ring) => ring.length >= 4 && polygonArea(ring) > 12);

    const polygons = normalizeMultiPolygonWinding(
      assembleMultiPolygon(smoothedOuters, smoothedHoles),
    );
    if (polygons.length === 0) continue;

    const id = `prov_${provinces.length}`;
    const name = pickProvinceName(item.capitalName, provinces.length);
    const seedPt = mesh.cellCenters[item.seedCell];
    const labelAnchor = findMultiPolygonInteriorAnchor(polygons, seedPt);
    const { color } = deriveProvinceColors(undefined, item.realm.color, id);

    provinces.push({
      id,
      name,
      realmId: item.realm.id,
      color,
      polygons,
      labelAnchor,
      capitalId: item.capitalId,
      source: 'generated',
    });
  }

  return provinces;
}
