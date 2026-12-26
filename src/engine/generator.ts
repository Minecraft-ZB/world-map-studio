/**
 * World Map Studio — 6-Stage Pure Procedural Generation Pipeline & Dirty-Stage Cache
 *
 * Pure TypeScript, zero DOM / React dependencies, 100% deterministic.
 *
 * Pipeline stages (DAG with domain-separated PRNG forks & LRU stage caching):
 *   Stage 1 · Mesh        (depends on: seed, width, height, cellCount)
 *   Stage 2 · Topography  (depends on: Stage 1, template, seaLevel, roughness, cell elevation overrides)
 *   Stage 3 · Hydrology & Biomes (depends on: Stage 2, moisture, cell biome overrides)
 *   Stage 4 · Realms      (depends on: Stage 3, realmCount, realmCells overrides, doc.layers.realms)
 *   Stage 5 · Civilization (generateDocument only: settlements, terrain-weighted A* routes, regions)
 *   Stage 6 · Labels & RenderScene (immutable RenderScene with monotonically increasing revision)
 *
 * Domain Separation Guarantee:
 *   Changing `realmCount` or `settlementDensity` NEVER alters Stages 1-3 (mesh, coastlines, lakes, rivers, biomes).
 */

import type { BoundaryAnchor, EraPresetId } from '../schema/atlas';
import type {
  BathymetryContourLevel,
  BathymetryZone,
  ElevationContourLevel,
  FeatureSymbolKind,
  MeshData,
  RenderScene,
  RenderedBathymetry,
  RenderedBiomeCell,
  RenderedCoastline,
  RenderedFeatureSymbol,
  RenderedLabel,
  RenderedProvince,
  RenderedRealm,
  RenderedRiver,
  TerrainPointSample,
} from '../schema/engine-contract';
import {
  ALL_ROAD_DENSITY_TIERS,
  CURRENT_SCHEMA_VERSION,
  CUSTOM_GEOGRAPHY_EXTENSION_KEY,
  DOCUMENT_FORMAT,
  createDefaultCoordinateSystem,
  createDefaultGeneratorParams,
  createDefaultLayerVisibility,
  createEmptyOverrides,
  type BiomeId,
  type CellOverride,
  type CustomGeographyExtension,
  type CustomLakeEntity,
  type CustomRiverEntity,
  type GeneratorParams,
  type MapDocumentV1,
  type MapScaleUnit,
  type ProvinceEntity,
  type RealmEntity,
  type RealmGeometry,
  type RealmType,
  type RegionEntity,
  type RegionKind,
  type RoadDensityTier,
  type RouteEntity,
  type SettlementEntity,
  type SettlementKind,
  type ThemeId,
  type Vec2,
} from '../schema/types';
import {
  assembleMultiPolygon,
  chaikinSmoothClosed,
  chaikinSmoothOpen,
  clamp,
  clamp01,
  closeRing,
  computeBBox,
  dist,
  distSq,
  extractBoundaryRings,
  pointInPolygon,
  pointInPolygonWithHoles,
  pointToSegmentDistance,
  polygonArea,
  polygonCentroid,
  stripClosingDuplicate,
  vertexKey,
} from './geometry';
import { MinHeap } from './heap';
import { buildMesh } from './mesh';
import {
  generateRealmName,
  generateRegionName,
  generateRiverName,
  generateRouteName,
  generateSettlementName,
  generateWorldTitle,
} from './names';
import {
  createElevationField,
  createSimplex2D,
  fbm2D,
  normalizeContinentTemplate,
} from './noise';
import {
  LandRoutePlanarGuard,
  buildAirLaneArc,
  computePortSeaLanePlan,
  computeRoadLoopQuota,
  findTerrainPath,
  synthesizeNonCrossingLandPath,
  type PathfindingTerrain,
} from './pathfinding';
import { getObjectRevision, getStreetLayoutRevision } from '../schema/revision';
import { mergeRealmPolygons, normalizeMultiPolygonWinding } from './polygonBoolean';
import {
  resolveAllStreetLayoutsByLayer,
  resolveStreetLayoutForLayer,
} from './streetLayoutRef';
import { createPrng, cyrb128 } from './prng';
import {
  REALM_COLOR_PALETTE,
  darkenHexColor,
  deepClone,
  deriveProvinceColors,
} from './utils';

/* -------------------------------------------------------------------------- */
/* Internal Stage Data Structures & LRU Cache                                 */
/* -------------------------------------------------------------------------- */

const DEFAULT_TIMESTAMP = '2026-01-01T00:00:00Z';
const MAX_CACHE_ENTRIES = 6;

export const BATHYMETRY_ZONE_THRESHOLDS: readonly number[] = [
  0.14,
  0.34,
  0.58,
  0.82,
];
const BATHYMETRY_CONTOUR_DEPTHS: readonly number[] = [180, 600, 2800, 5500];

export const ELEVATION_CONTOUR_LEVELS_METERS: readonly number[] = [
  100,
  300,
  600,
  1000,
  1500,
  2500,
  3500,
];
const ELEVATION_CONTOUR_INDEX_METERS = new Set<number>([600, 1500, 2500, 3500]);
const ELEVATION_MAX_METERS = 4200;
const ELEVATION_CURVE_EXPONENT = 1.35;

/**
 * Maps normalized land elevation `[seaLevel .. 1]` to realistic meters `[0 .. 4,200 m]`
 * using a gentle lowland / dramatic alpine curve (`rel^1.35 * 4200`).
 */
export function normalizedElevationToMeters(
  elevation: number,
  seaLevel: number,
): number {
  if (seaLevel >= 0.99 || elevation <= seaLevel) return 0;
  const rel = clamp01((elevation - seaLevel) / (1 - seaLevel));
  return Math.round(Math.pow(rel, ELEVATION_CURVE_EXPONENT) * ELEVATION_MAX_METERS);
}

function metersToNormalizedElevation(meters: number, seaLevel: number): number {
  if (seaLevel >= 0.99 || meters <= 0) return seaLevel;
  const rel = Math.pow(
    clamp01(meters / ELEVATION_MAX_METERS),
    1 / ELEVATION_CURVE_EXPONENT,
  );
  return clamp01(seaLevel + rel * (1 - seaLevel));
}

interface ContourDirectedSegment {
  from: Vec2;
  to: Vec2;
  fromKey: string;
  toKey: string;
  used: boolean;
}

function polylineArcLength(pts: readonly Vec2[]): number {
  let total = 0;
  for (let i = 0; i < pts.length - 1; i += 1) {
    total += dist(pts[i], pts[i + 1]);
  }
  return total;
}

function samplePointAlongPolyline(
  pts: readonly Vec2[],
  cumLen: readonly number[],
  targetS: number,
): Vec2 {
  const total = cumLen[cumLen.length - 1];
  const s = clamp(targetS, 0, total);
  let lo = 0;
  let hi = cumLen.length - 2;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (cumLen[mid + 1] < s) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const segStart = cumLen[lo];
  const segSpan = cumLen[lo + 1] - segStart;
  const t = segSpan > 1e-6 ? clamp((s - segStart) / segSpan, 0, 1) : 0;
  const a = pts[lo];
  const b = pts[lo + 1];
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}

function computeLocalDownhillAngle(
  mesh: MeshData,
  elevation: Float64Array,
  pos: Vec2,
  tangentAngle: number,
): number | null {
  const centerCell = mesh.findCell(pos[0], pos[1]);
  if (centerCell < 0 || centerCell >= mesh.cellCount) return null;

  // Gather 1-ring + 2-ring Voronoi neighborhood for smooth local elevation-plane gradient fit
  const sampleCells = new Set<number>([centerCell]);
  const ring1 = mesh.cellNeighbors[centerCell];
  for (let i = 0; i < ring1.length; i += 1) {
    const nb = ring1[i];
    sampleCells.add(nb);
    const ring2 = mesh.cellNeighbors[nb];
    for (let j = 0; j < ring2.length; j += 1) {
      sampleCells.add(ring2[j]);
    }
  }

  const avgCellSpacing = Math.sqrt((mesh.width * mesh.height) / Math.max(100, mesh.cellCount));
  const sigma = Math.max(24, avgCellSpacing * 1.45);
  const invTwoSigmaSq = 1 / (2 * sigma * sigma);

  let wSum = 0;
  let mx = 0;
  let my = 0;
  let me = 0;
  const cellsArr = Array.from(sampleCells);
  const weights = new Float64Array(cellsArr.length);

  for (let i = 0; i < cellsArr.length; i += 1) {
    const cid = cellsArr[i];
    const cx = mesh.points[cid * 2];
    const cy = mesh.points[cid * 2 + 1];
    const dx = cx - pos[0];
    const dy = cy - pos[1];
    const w = Math.exp(-(dx * dx + dy * dy) * invTwoSigmaSq);
    weights[i] = w;
    wSum += w;
    mx += w * cx;
    my += w * cy;
    me += w * elevation[cid];
  }

  if (wSum > 1e-9) {
    mx /= wSum;
    my /= wSum;
    me /= wSum;

    let sxx = 0;
    let sxy = 0;
    let syy = 0;
    let sxe = 0;
    let sye = 0;
    for (let i = 0; i < cellsArr.length; i += 1) {
      const cid = cellsArr[i];
      const w = weights[i];
      const dx = mesh.points[cid * 2] - mx;
      const dy = mesh.points[cid * 2 + 1] - my;
      const de = elevation[cid] - me;
      sxx += w * dx * dx;
      sxy += w * dx * dy;
      syy += w * dy * dy;
      sxe += w * dx * de;
      sye += w * dy * de;
    }

    const det = sxx * syy - sxy * sxy;
    if (Math.abs(det) > 1e-10) {
      const gx = (syy * sxe - sxy * sye) / det;
      const gy = (sxx * sye - sxy * sxe) / det;
      if (Math.hypot(gx, gy) > 1e-8) {
        // Strictly downhill direction: negative of weighted local elevation-plane gradient (gx, gy).
        // Return directly so gentle slopes are never flipped uphill by noisy single-cell discrete probes.
        return Math.atan2(-gy, -gx);
      }
    }
  }

  // Fallback ONLY when local plane fit is flat/degenerate: probe contour normals against Voronoi elevations
  const probeStep = Math.max(16, avgCellSpacing * 0.95);
  const sampleElevAlong = (ang: number, step: number): number | null => {
    const px = clamp(pos[0] + Math.cos(ang) * step, 1, mesh.width - 1);
    const py = clamp(pos[1] + Math.sin(ang) * step, 1, mesh.height - 1);
    const cid = mesh.findCell(px, py, centerCell);
    return cid >= 0 && cid < mesh.cellCount ? elevation[cid] : null;
  };

  const n1 = tangentAngle + Math.PI * 0.5;
  const n2 = tangentAngle - Math.PI * 0.5;
  for (const mult of [1, 1.85]) {
    const e1 = sampleElevAlong(n1, probeStep * mult);
    const e2 = sampleElevAlong(n2, probeStep * mult);
    if (e1 !== null && e2 !== null && Math.abs(e1 - e2) > 1e-5) {
      return e1 < e2 ? n1 : n2;
    }
  }

  return n1;
}

function stitchAndSmoothElevationContours(
  buckets: ReadonlyArray<ReadonlyArray<{ from: Vec2; to: Vec2; fromKey: string; toKey: string }>>,
  thresholds: readonly number[],
  width: number,
  height: number,
  mesh?: MeshData,
  elevation?: Float64Array,
): ElevationContourLevel[] {
  const levels: ElevationContourLevel[] = [];

  for (let lvl = 0; lvl < ELEVATION_CONTOUR_LEVELS_METERS.length; lvl += 1) {
    const elevationMeters = ELEVATION_CONTOUR_LEVELS_METERS[lvl];
    const normalizedElevation = Math.round(thresholds[lvl] * 10000) / 10000;
    const isIndex = ELEVATION_CONTOUR_INDEX_METERS.has(elevationMeters);
    const rawSegs = buckets[lvl];

    if (!rawSegs || rawSegs.length === 0) {
      levels.push({
        elevationMeters,
        normalizedElevation,
        isIndex,
        polylines: [],
        labelAnchors: [],
      });
      continue;
    }

    const outgoing = new Map<string, ContourDirectedSegment[]>();
    const inDegree = new Map<string, number>();
    const allEdges: ContourDirectedSegment[] = new Array(rawSegs.length);

    for (let i = 0; i < rawSegs.length; i += 1) {
      const r = rawSegs[i];
      const edge: ContourDirectedSegment = {
        from: r.from,
        to: r.to,
        fromKey: r.fromKey,
        toKey: r.toKey,
        used: false,
      };
      allEdges[i] = edge;
      let list = outgoing.get(edge.fromKey);
      if (!list) {
        list = [];
        outgoing.set(edge.fromKey, list);
      }
      list.push(edge);
      inDegree.set(edge.toKey, (inDegree.get(edge.toKey) ?? 0) + 1);
    }

    const traceChain = (startEdge: ContourDirectedSegment): { pts: Vec2[]; closed: boolean } => {
      const pts: Vec2[] = [[startEdge.from[0], startEdge.from[1]]];
      let current: ContourDirectedSegment | undefined = startEdge;
      let closed = false;
      let safety = allEdges.length + 4;

      while (current && !current.used && safety-- > 0) {
        current.used = true;
        pts.push([current.to[0], current.to[1]]);

        if (current.toKey === startEdge.fromKey) {
          closed = true;
          break;
        }

        const nextCandidates = outgoing.get(current.toKey);
        if (!nextCandidates || nextCandidates.length === 0) break;

        let chosen: ContourDirectedSegment | undefined;
        if (nextCandidates.length === 1) {
          chosen = nextCandidates[0].used ? undefined : nextCandidates[0];
        } else {
          // Pinch vertex resolution: choose sharpest interior turn to prevent self-crossing
          const inAngle = Math.atan2(
            current.from[1] - current.to[1],
            current.from[0] - current.to[0],
          );
          let bestDelta = Infinity;
          for (let c = 0; c < nextCandidates.length; c += 1) {
            const cand = nextCandidates[c];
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
      }

      return { pts, closed };
    };

    const polylines: Vec2[][] = [];
    const polylineIsClosed: boolean[] = [];

    // Pass 1: Trace open boundary-to-boundary chains first (vertices with inDegree === 0)
    for (let i = 0; i < allEdges.length; i += 1) {
      const edge = allEdges[i];
      if (edge.used) continue;
      if ((inDegree.get(edge.fromKey) ?? 0) !== 0) continue;
      const { pts, closed } = traceChain(edge);
      if (closed && pts.length >= 4) {
        if (polylineArcLength(pts) >= 32) {
          const smoothed = chaikinSmoothClosed(pts, 2, width, height);
          if (smoothed.length >= 4) {
            polylines.push(smoothed);
            polylineIsClosed.push(true);
          }
        }
      } else if (!closed && pts.length >= 3) {
        if (polylineArcLength(pts) >= 32) {
          const smoothed = chaikinSmoothOpen(pts, 2, width, height);
          if (smoothed.length >= 3) {
            polylines.push(smoothed);
            polylineIsClosed.push(false);
          }
        }
      }
    }

    // Pass 2: Trace remaining closed loops (and any residual branches)
    for (let i = 0; i < allEdges.length; i += 1) {
      const edge = allEdges[i];
      if (edge.used) continue;
      const { pts, closed } = traceChain(edge);
      if (closed && pts.length >= 4) {
        if (polylineArcLength(pts) >= 32) {
          const smoothed = chaikinSmoothClosed(pts, 2, width, height);
          if (smoothed.length >= 4) {
            polylines.push(smoothed);
            polylineIsClosed.push(true);
          }
        }
      } else if (!closed && pts.length >= 3) {
        if (polylineArcLength(pts) >= 32) {
          const smoothed = chaikinSmoothOpen(pts, 2, width, height);
          if (smoothed.length >= 3) {
            polylines.push(smoothed);
            polylineIsClosed.push(false);
          }
        }
      }
    }

    // Compute clean, upright, non-piling label anchors along longer index polylines
    const labelAnchors: Array<{ position: Vec2; angle: number; text: string }> = [];
    if (isIndex && polylines.length > 0) {
      const labelText = `${elevationMeters}m`;
      const minAnchorGapSq = 175 * 175;
      const placedPositions: Vec2[] = [];

      for (let p = 0; p < polylines.length; p += 1) {
        const line = polylines[p];
        if (line.length < 4) continue;
        const cumLen: number[] = new Array(line.length);
        cumLen[0] = 0;
        let totalLen = 0;
        for (let k = 0; k < line.length - 1; k += 1) {
          totalLen += dist(line[k], line[k + 1]);
          cumLen[k + 1] = totalLen;
        }
        if (totalLen < 140) continue;

        const isClosed = polylineIsClosed[p];
        const count = clamp(Math.floor((totalLen - 60) / 340) + 1, 1, 4);
        const margin = isClosed ? 0 : Math.min(55, totalLen * 0.2);
        const usableSpan = Math.max(10, totalLen - margin * 2);

        for (let c = 0; c < count; c += 1) {
          const frac = isClosed ? (c + 0.35) / count : (c + 0.5) / count;
          const s = isClosed ? totalLen * frac : margin + usableSpan * frac;
          const pos = samplePointAlongPolyline(line, cumLen, s);

          // Keep away from map edges & avoid piling up labels
          if (
            pos[0] < 24 ||
            pos[0] > width - 24 ||
            pos[1] < 18 ||
            pos[1] > height - 18
          ) {
            continue;
          }
          let tooClose = false;
          for (let q = 0; q < placedPositions.length; q += 1) {
            if (distSq(pos, placedPositions[q]) < minAnchorGapSq) {
              tooClose = true;
              break;
            }
          }
          if (tooClose) continue;

          // Compute smoothed local tangent over +-12 units along polyline
          const tanDelta = Math.min(12, totalLen * 0.08);
          const sPrev = isClosed
            ? (s - tanDelta + totalLen) % totalLen
            : Math.max(0, s - tanDelta);
          const sNext = isClosed
            ? (s + tanDelta) % totalLen
            : Math.min(totalLen, s + tanDelta);
          const pPrev = samplePointAlongPolyline(line, cumLen, sPrev);
          const pNext = samplePointAlongPolyline(line, cumLen, sNext);
          let angle = Math.atan2(pNext[1] - pPrev[1], pNext[0] - pPrev[0]);
          // Normalize strictly to upright (-PI/2, +PI/2]
          if (angle > Math.PI * 0.5) angle -= Math.PI;
          else if (angle <= -Math.PI * 0.5) angle += Math.PI;

          placedPositions.push(pos);
          labelAnchors.push({
            position: [Math.round(pos[0] * 100) / 100, Math.round(pos[1] * 100) / 100],
            angle: Math.round(angle * 10000) / 10000,
            text: labelText,
          });
        }
      }
    }

    // Compute downhill hachure ticks (`示坡线`) on every index contour >= 600m using true Voronoi elevation gradient
    const downhillHachures: Array<{ position: Vec2; downhillAngle: number }> = [];
    if (isIndex && elevationMeters >= 600 && polylines.length > 0 && mesh && elevation) {
      const minTickGapSq = 28 * 28;
      const minLabelClearanceSq = 20 * 20;
      const maxLevelTicks = 220;
      const placedTicks: Vec2[] = [];

      for (let p = 0; p < polylines.length && downhillHachures.length < maxLevelTicks; p += 1) {
        const line = polylines[p];
        if (line.length < 4) continue;
        const cumLen: number[] = new Array(line.length);
        cumLen[0] = 0;
        let totalLen = 0;
        for (let k = 0; k < line.length - 1; k += 1) {
          totalLen += dist(line[k], line[k + 1]);
          cumLen[k + 1] = totalLen;
        }
        if (totalLen < 48) continue;

        const isClosed = polylineIsClosed[p];
        const tickCount = clamp(Math.floor(totalLen / 62), isClosed ? 3 : 2, 18);
        const edgeMargin = isClosed ? 0 : Math.min(24, totalLen * 0.14);
        const span = Math.max(10, totalLen - edgeMargin * 2);

        for (let t = 0; t < tickCount && downhillHachures.length < maxLevelTicks; t += 1) {
          const frac = isClosed ? (t + 0.5) / tickCount : (t + 0.5) / tickCount;
          const s = isClosed ? totalLen * frac : edgeMargin + span * frac;
          const pos = samplePointAlongPolyline(line, cumLen, s);

          if (pos[0] < 14 || pos[0] > width - 14 || pos[1] < 14 || pos[1] > height - 14) {
            continue;
          }

          let blockedByLabel = false;
          for (let q = 0; q < labelAnchors.length; q += 1) {
            if (distSq(pos, labelAnchors[q].position) < minLabelClearanceSq) {
              blockedByLabel = true;
              break;
            }
          }
          if (blockedByLabel) continue;

          let tooClose = false;
          for (let q = 0; q < placedTicks.length; q += 1) {
            if (distSq(pos, placedTicks[q]) < minTickGapSq) {
              tooClose = true;
              break;
            }
          }
          if (tooClose) continue;

          const tanDelta = Math.min(10, totalLen * 0.08);
          const sPrev = isClosed
            ? (s - tanDelta + totalLen) % totalLen
            : Math.max(0, s - tanDelta);
          const sNext = isClosed
            ? (s + tanDelta) % totalLen
            : Math.min(totalLen, s + tanDelta);
          const pPrev = samplePointAlongPolyline(line, cumLen, sPrev);
          const pNext = samplePointAlongPolyline(line, cumLen, sNext);
          const tangentAngle = Math.atan2(pNext[1] - pPrev[1], pNext[0] - pPrev[0]);

          const downhillAngle = computeLocalDownhillAngle(mesh, elevation, pos, tangentAngle);
          if (downhillAngle === null || !Number.isFinite(downhillAngle)) continue;

          placedTicks.push(pos);
          downhillHachures.push({
            position: [Math.round(pos[0] * 100) / 100, Math.round(pos[1] * 100) / 100],
            downhillAngle: Math.round(downhillAngle * 10000) / 10000,
          });
        }
      }
    }

    levels.push({
      elevationMeters,
      normalizedElevation,
      isIndex,
      polylines,
      labelAnchors,
      ...(isIndex && elevationMeters >= 600 ? { downhillHachures } : {}),
    });
  }

  return levels;
}

/**
 * Stitches raw 2-point Voronoi bathymetry contour segments into smooth continuous
 * polylines (reusing Chaikin smoothing) so marine contours render cleanly at high zoom.
 */
export function stitchBathymetryContourPolylines(
  segments: ReadonlyArray<[Vec2, Vec2]>,
  width: number,
  height: number,
): Vec2[][] {
  if (segments.length === 0) return [];
  interface SegEntry {
    from: Vec2;
    to: Vec2;
    fromKey: string;
    toKey: string;
    used: boolean;
  }
  const adj = new Map<string, SegEntry[]>();
  const entries: SegEntry[] = new Array(segments.length);
  const addAdj = (k: string, e: SegEntry) => {
    let list = adj.get(k);
    if (!list) {
      list = [];
      adj.set(k, list);
    }
    list.push(e);
  };
  for (let i = 0; i < segments.length; i += 1) {
    const [a, b] = segments[i];
    const entry: SegEntry = {
      from: a,
      to: b,
      fromKey: vertexKey(a),
      toKey: vertexKey(b),
      used: false,
    };
    entries[i] = entry;
    addAdj(entry.fromKey, entry);
    addAdj(entry.toKey, entry);
  }
  const out: Vec2[][] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const start = entries[i];
    if (start.used) continue;
    start.used = true;
    const chain: Vec2[] = [[start.from[0], start.from[1]], [start.to[0], start.to[1]]];
    let headKey = start.fromKey;
    let tailKey = start.toKey;
    let closed = headKey === tailKey;
    let safety = entries.length + 4;
    while (!closed && safety-- > 0) {
      const list = adj.get(tailKey);
      if (!list) break;
      const next = list.find((e) => !e.used);
      if (!next) break;
      next.used = true;
      const fwd = next.fromKey === tailKey;
      const nextPt = fwd ? next.to : next.from;
      const nextKey = fwd ? next.toKey : next.fromKey;
      if (nextKey === headKey) {
        closed = true;
        break;
      }
      chain.push([nextPt[0], nextPt[1]]);
      tailKey = nextKey;
    }
    safety = entries.length + 4;
    while (!closed && safety-- > 0) {
      const list = adj.get(headKey);
      if (!list) break;
      const prev = list.find((e) => !e.used);
      if (!prev) break;
      prev.used = true;
      const rev = prev.toKey === headKey;
      const prevPt = rev ? prev.from : prev.to;
      const prevKey = rev ? prev.fromKey : prev.toKey;
      if (prevKey === tailKey) {
        closed = true;
        break;
      }
      chain.unshift([prevPt[0], prevPt[1]]);
      headKey = prevKey;
    }
    if (chain.length >= 3) {
      const smoothed = closed
        ? chaikinSmoothClosed(chain, 1, width, height)
        : chaikinSmoothOpen(chain, 1, width, height);
      if (smoothed.length >= 2) out.push(smoothed);
    } else if (chain.length === 2) {
      out.push(chain);
    }
  }
  return out;
}

/**
 * Classifies a normalized marine depth in [0, 1] into one of five bathymetric zones
 * and maps it continuously to an estimated physical water depth in meters (10..9600m).
 */
export function classifyBathymetry(
  waterDepthNormalized: number,
): { zone: BathymetryZone; depthMeters: number } {
  const d = clamp01(waterDepthNormalized);
  if (d < 0.14) {
    const t = d / 0.14;
    return { zone: 'shoal', depthMeters: Math.round(10 + t * (180 - 10)) };
  }
  if (d < 0.34) {
    const t = (d - 0.14) / (0.34 - 0.14);
    return { zone: 'shelf', depthMeters: Math.round(180 + t * (600 - 180)) };
  }
  if (d < 0.58) {
    const t = (d - 0.34) / (0.58 - 0.34);
    return { zone: 'slope', depthMeters: Math.round(600 + t * (2800 - 600)) };
  }
  if (d < 0.82) {
    const t = (d - 0.58) / (0.82 - 0.58);
    return { zone: 'basin', depthMeters: Math.round(2800 + t * (5500 - 2800)) };
  }
  const t = (d - 0.82) / (1 - 0.82);
  return { zone: 'trench', depthMeters: Math.round(5500 + t * (9600 - 5500)) };
}

function mixUint32(h: number): number {
  let x = h >>> 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x85ebca6b) >>> 0;
  x ^= x >>> 13;
  x = Math.imul(x, 0xc2b2ae35) >>> 0;
  x ^= x >>> 16;
  return x >>> 0;
}

function cellHashUint32(
  seedHashes: readonly [number, number, number, number],
  cellId: number,
  salt: number,
): number {
  const a = (seedHashes[0] ^ Math.imul(cellId + 1, 0x9e3779b1)) >>> 0;
  const b = (seedHashes[1] ^ Math.imul(salt + 1, 0x85ebca6b)) >>> 0;
  const c = (seedHashes[2] ^ Math.imul(cellId ^ salt, 0xc2b2ae35)) >>> 0;
  return mixUint32(a ^ Math.imul(b, 0x27d4eb2d) ^ c ^ seedHashes[3]);
}

function cellHashUnit(
  seedHashes: readonly [number, number, number, number],
  cellId: number,
  salt: number,
): number {
  return cellHashUint32(seedHashes, cellId, salt) / 4294967296;
}

class LruCache<K, V> {
  private readonly map = new Map<K, V>();
  private readonly maxEntries: number;

  constructor(maxEntries = MAX_CACHE_ENTRIES) {
    this.maxEntries = maxEntries;
  }

  get(key: K): V | undefined {
    const val = this.map.get(key);
    if (val !== undefined) {
      this.map.delete(key);
      this.map.set(key, val);
    }
    return val;
  }

  set(key: K, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) {
        this.map.delete(oldest);
      }
    }
    this.map.set(key, value);
  }

  clear(): void {
    this.map.clear();
  }
}

export interface BuildRenderSceneOptions {
  /** Skip expensive Priority-Flood hydrology, river extraction, and contour passes for 60FPS drag preview. */
  skipHydrology?: boolean;
  /** Bypass the per-document WeakMap memo cache (used internally during in-flight COW mutations). */
  skipDocMemo?: boolean;
}

interface HydroCoreStageData {
  readonly mesh: MeshData;
  readonly seaLevel: number;
  readonly elevation: Float64Array;
  readonly filledElevation: Float64Array;
  readonly downhill: Int32Array;
  readonly flux: Float64Array;
  readonly isLand: Uint8Array;
  readonly isOcean: Uint8Array;
  readonly isLake: Uint8Array;
  readonly isShallow: Uint8Array;
  readonly temperature: Float64Array;
  readonly moisture: Float64Array;
  readonly waterDepthNormalized: Float64Array;
  readonly waterDepthMeters: Int32Array;
  readonly bathymetryZones: readonly (BathymetryZone | undefined)[];
  readonly bathymetry: RenderedBathymetry;
  readonly elevationContours: readonly ElevationContourLevel[];
  readonly landmasses: readonly RenderedCoastline[];
  readonly lakes: readonly RenderedCoastline[];
  readonly shallowWaterPolygons: readonly Vec2[][];
  readonly rivers: readonly RenderedRiver[];
  readonly landCellCount: number;
}

export interface HydrologyStageData extends HydroCoreStageData {
  readonly biomes: readonly BiomeId[];
  readonly featureSymbols: readonly RenderedFeatureSymbol[];
}

interface ProceduralRealmStageData {
  /** Procedural realm index (-1 for unclaimed/water, 0..actualCount-1 for realm_i). */
  readonly cellRealmIdx: Int32Array;
  readonly capitalCells: Int32Array;
  readonly actualCount: number;
}

interface ResolvedRealmsCacheEntry {
  readonly cellRealmIds: readonly (string | null)[];
  readonly renderedRealms: readonly RenderedRealm[];
}

const meshCache = new LruCache<string, MeshData>(6);
const baseElevationCache = new LruCache<string, Float64Array>(6);
const hydroCoreCache = new LruCache<string, HydroCoreStageData>(6);
const hydroCache = new LruCache<string, HydrologyStageData>(6);
const proceduralRealmCache = new LruCache<string, ProceduralRealmStageData>(6);
const resolvedRealmCache = new LruCache<string, ResolvedRealmsCacheEntry>(6);

interface SharedHydroScenePayload {
  readonly cellsBase: readonly RenderedBiomeCell[];
  readonly landmasses: readonly RenderedCoastline[];
  readonly lakes: readonly RenderedCoastline[];
  readonly shallowWaterPolygons: readonly Vec2[][];
  readonly rivers: readonly RenderedRiver[];
  readonly featureSymbols: readonly RenderedFeatureSymbol[];
  readonly bathymetry: RenderedBathymetry;
  readonly elevationContours: readonly ElevationContourLevel[];
}

interface SharedRealmScenePayload {
  readonly cells: readonly RenderedBiomeCell[];
  readonly realms: readonly RenderedRealm[];
}

const geoRevisionCache = new LruCache<string, number>(64);
const politicalRevisionCache = new LruCache<string, number>(64);
const entityRevisionCache = new LruCache<string, number>(64);
const hydroScenePayloadCache = new LruCache<string, SharedHydroScenePayload>(6);
const realmScenePayloadCache = new LruCache<string, SharedRealmScenePayload>(6);
const renderSceneDocCache = new WeakMap<MapDocumentV1, Map<string, RenderScene>>();

let sceneRevisionCounter = 0;
let geoRevisionCounter = 0;
let politicalRevisionCounter = 0;
let entityRevisionCounter = 0;

function digestFingerprint(input: string): string {
  const [h0, h1, h2, h3] = cyrb128(input);
  return `${input.length}:${h0.toString(16)}_${h1.toString(16)}_${h2.toString(16)}_${h3.toString(16)}`;
}

function resolveStageRevision(
  cache: LruCache<string, number>,
  digest: string,
  increment: () => number,
): number {
  const existing = cache.get(digest);
  if (existing !== undefined) {
    return existing;
  }
  const next = increment();
  cache.set(digest, next);
  return next;
}

/**
 * Clears all internal stage caches (useful for cold-start benchmarks or memory cleanup).
 */
export function invalidateRenderSceneCache(doc: MapDocumentV1): void {
  renderSceneDocCache.delete(doc);
}

export function clearEngineCaches(): void {
  meshCache.clear();
  baseElevationCache.clear();
  hydroCoreCache.clear();
  hydroCache.clear();
  proceduralRealmCache.clear();
  resolvedRealmCache.clear();
  hydroScenePayloadCache.clear();
  realmScenePayloadCache.clear();
  geoRevisionCache.clear();
  politicalRevisionCache.clear();
  entityRevisionCache.clear();
}

import {
  CITY_BLUEPRINT_EXTENSION_KEY,
  CUSTOM_GEOMETRY_EXTENSION_KEY,
  FREE_CANVAS_EXTENSION_KEY,
  STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY,
  STREET_LAYOUT_EXTENSION_KEY,
} from './extensionKeys';

export {
  CITY_BLUEPRINT_EXTENSION_KEY,
  CUSTOM_GEOMETRY_EXTENSION_KEY,
  FREE_CANVAS_EXTENSION_KEY,
  STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY,
  STREET_LAYOUT_EXTENSION_KEY,
};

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

function fingerprintRealmState(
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
    acc += `${r.id},${r.name},${r.type},${r.color},${r.borderColor ?? ''},${r.capitalId ?? ''},${r.locked ? '1' : '0'},${r.labelAnchor[0].toFixed(3)},${r.labelAnchor[1].toFixed(3)},${r.source},cg=${isCustomGeom ? '1' : '0'},fc=${isFreeCanvas ? '1' : '0'},${geomSig};`;
  }
  return acc;
}

function fingerprintProvinceState(
  provinces: readonly ProvinceEntity[] | undefined,
): string {
  if (!provinces || provinces.length === 0) return 'p=0';
  let acc = `p=${provinces.length}:`;
  for (let i = 0; i < provinces.length; i += 1) {
    const p = provinces[i];
    acc += `${p.id},${p.name},${p.realmId ?? ''},${p.color ?? ''},${p.capitalId ?? ''},${p.locked ? '1' : '0'},${p.labelAnchor[0].toFixed(3)},${p.labelAnchor[1].toFixed(3)},${JSON.stringify(p.polygons)};`;
  }
  return acc;
}

function fingerprintEntityLayers(doc: MapDocumentV1): string {
  const activeZId = doc.view.activeZLayerId ?? 'surface';
  const activeZ = doc.zLayers?.find((z) => z.id === activeZId) ?? null;
  const activeStreetLayout = resolveStreetLayoutForLayer(doc, activeZId);
  const allStreetLayouts = resolveAllStreetLayoutsByLayer(doc);
  let sblSig = '';
  if (allStreetLayouts) {
    const ids = Object.keys(allStreetLayouts).sort();
    for (let i = 0; i < ids.length; i += 1) {
      sblSig += `${ids[i]}:${getStreetLayoutRevision(allStreetLayouts[ids[i]])},`;
    }
  }
  const zSig = activeZ
    ? `${activeZ.id}:${getObjectRevision(activeZ.settlements)}:${getObjectRevision(activeZ.routes)}:${getObjectRevision(activeZ.annotations)}`
    : 'none';
  return `s=${getObjectRevision(doc.layers.settlements)}:${doc.layers.settlements.length}|r=${getObjectRevision(doc.layers.routes)}:${doc.layers.routes.length}|a=${getObjectRevision(doc.layers.annotations)}:${doc.layers.annotations.length}|g=${getObjectRevision(doc.layers.regions)}:${doc.layers.regions.length}|z=${zSig}|sl=${getStreetLayoutRevision(activeStreetLayout)}|sbl=${sblSig}`;
}

function fingerprintElevationOverrides(cells: Record<string, CellOverride>): string {
  const keys = Object.keys(cells);
  if (keys.length === 0) return 'none';
  keys.sort();
  let acc = '';
  let count = 0;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const ov = cells[k];
    if (ov && (ov.elevation !== undefined || ov.elevationDelta !== undefined)) {
      acc += `${k}=${ov.elevation ?? ''},${ov.elevationDelta ?? ''};`;
      count += 1;
    }
  }
  return count === 0 ? 'none' : `${count}:${acc}`;
}

function fingerprintCellOverrides(cells: Record<string, CellOverride>): string {
  const keys = Object.keys(cells);
  if (keys.length === 0) return 'none';
  keys.sort();
  let acc = `${keys.length}:`;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const ov = cells[k];
    acc += `${k}=${ov.elevation ?? ''},${ov.elevationDelta ?? ''},${ov.biome ?? ''};`;
  }
  return acc;
}

/* -------------------------------------------------------------------------- */
/* Stage 1: Mesh (Cached)                                                     */
/* -------------------------------------------------------------------------- */

export function getOrBuildMesh(
  width: number,
  height: number,
  cellCount: number,
  seed: string,
): MeshData {
  const key = `${seed}|${width}|${height}|${Math.round(cellCount)}`;
  const cached = meshCache.get(key);
  if (cached) return cached;
  const mesh = buildMesh(width, height, cellCount, seed);
  meshCache.set(key, mesh);
  return mesh;
}

/* -------------------------------------------------------------------------- */
/* Stage 2 & 3: Topography, Coastlines, Priority-Flood Rivers & Biomes        */
/* -------------------------------------------------------------------------- */

function getOrBuildBaseElevation(
  mesh: MeshData,
  seed: string,
  template: GeneratorParams['template'],
  roughness: number,
): Float64Array {
  const safeTemplate = normalizeContinentTemplate(template);
  const key = `${seed}|${mesh.width}|${mesh.height}|${mesh.cellCount}|${safeTemplate}|${roughness.toFixed(6)}`;
  const cached = baseElevationCache.get(key);
  if (cached) return cached;

  const rng = createPrng(seed).fork('elevation');
  const field = createElevationField(rng, safeTemplate, roughness);
  const base = new Float64Array(mesh.cellCount);
  const invW = 1 / mesh.width;
  const invH = 1 / mesh.height;

  for (let i = 0; i < mesh.cellCount; i++) {
    const nx = mesh.points[i * 2] * invW;
    const ny = mesh.points[i * 2 + 1] * invH;
    base[i] = field.sample(nx, ny);
  }

  baseElevationCache.set(key, base);
  return base;
}

function classifyBiome(
  isLand: boolean,
  isLake: boolean,
  isShallow: boolean,
  elevation: number,
  seaLevel: number,
  temperature: number,
  moisture: number,
  riverFlux = 0,
): BiomeId {
  if (isLake) return 'lake';
  if (!isLand) return isShallow ? 'shallow_sea' : 'ocean';

  const aboveSea =
    seaLevel < 0.99 ? (elevation - seaLevel) / (1 - seaLevel) : 0;

  if (aboveSea > 0.78 || (aboveSea > 0.64 && temperature < 0.25)) {
    return 'snow';
  }
  if (aboveSea > 0.56) {
    return 'mountain';
  }
  if (temperature < 0.19) {
    return moisture > 0.58 ? 'snow' : 'tundra';
  }
  if (temperature < 0.37) {
    return moisture > 0.36 ? 'taiga' : 'tundra';
  }
  if (temperature < 0.68) {
    if (moisture > 0.76 && aboveSea < 0.18) return 'wetland';
    if (moisture < 0.28) return 'desert';
    if (moisture < 0.5) {
      // Fertile river-valley lowlands naturally develop agricultural farmland belts
      if (riverFlux >= 5 && aboveSea < 0.24 && moisture >= 0.35) {
        return 'farmland';
      }
      return 'grassland';
    }
    return 'temperate_forest';
  }
  // Warm / tropical
  if (moisture < 0.3) return 'desert';
  if (moisture > 0.8 && aboveSea < 0.15) return 'wetland';
  if (moisture < 0.56) {
    if (riverFlux >= 7 && aboveSea < 0.22 && moisture >= 0.42 && temperature < 0.76) {
      return 'farmland';
    }
    return 'savanna';
  }
  return 'tropical_forest';
}

function getOrBuildHydroCoreStage(
  doc: MapDocumentV1,
  mesh: MeshData,
  skipHydrology: boolean,
): HydroCoreStageData {
  const { width, height } = doc.coordinateSystem;
  const { seed, params } = doc.generator;
  const safeTemplate = normalizeContinentTemplate(params.template);
  const elevOvSig = fingerprintElevationOverrides(doc.overrides.cells);
  const coreKey = `${seed}|${width}|${height}|${mesh.cellCount}|${safeTemplate}|${params.roughness.toFixed(6)}|${params.seaLevel.toFixed(6)}|${params.moisture.toFixed(6)}|${elevOvSig}${skipHydrology ? '|fast' : ''}`;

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
    if (!/^\d+$/.test(key)) continue;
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

  // Continuous seafloor bathymetry depth & zone classification for marine cells
  const waterDepthNormalized = new Float64Array(n).fill(-1);
  const waterDepthMeters = new Int32Array(n).fill(-1);
  const bathymetryZones: Array<BathymetryZone | undefined> = new Array(n);
  const depthDenom = Math.max(seaLevel, 0.05);
  let maxDepthMeters = 0;

  for (let i = 0; i < n; i++) {
    if (isOcean[i] === 1) {
      const norm = clamp01((seaLevel - elevation[i]) / depthDenom);
      waterDepthNormalized[i] = norm;
      const classified = classifyBathymetry(norm);
      waterDepthMeters[i] = classified.depthMeters;
      bathymetryZones[i] = classified.zone;
      if (classified.depthMeters > maxDepthMeters) {
        maxDepthMeters = classified.depthMeters;
      }
    }
  }

  // Single Voronoi shared-edge pass extracts BOTH marine bathymetry contours AND 7-level land elevation contours
  const contourBuckets: Array<Array<[Vec2, Vec2]>> = BATHYMETRY_ZONE_THRESHOLDS.map(
    () => [],
  );
  const elevContourThresholds = ELEVATION_CONTOUR_LEVELS_METERS.map((m) =>
    metersToNormalizedElevation(m, seaLevel),
  );
  const elevContourBuckets: Array<
    Array<{ from: Vec2; to: Vec2; fromKey: string; toKey: string }>
  > = ELEVATION_CONTOUR_LEVELS_METERS.map(() => []);

  if (!skipHydrology) {
    const canExtractLandContours = landCellCount > 0 && seaLevel < 0.99;
    const waterFloorElev = seaLevel - 1e-4;
    const halfEdges = new Map<string, { cellId: number; a: Vec2; b: Vec2 }>();

    for (let i = 0; i < n; i++) {
      const iOcean = isOcean[i] === 1;
      const iLand = isLand[i] === 1;
      if (!iOcean && !canExtractLandContours) continue;

      const poly = mesh.cellPolygons[i];
      const plen = poly.length;
      for (let k = 0; k < plen; k++) {
        const a = poly[k];
        const b = poly[(k + 1) % plen];
        const ka = vertexKey(a);
        const kb = vertexKey(b);
        if (ka === kb) continue;
        const revKey = `${kb}->${ka}`;
        const mate = halfEdges.get(revKey);
        if (mate !== undefined) {
          halfEdges.delete(revKey);
          const j = mate.cellId;

          if (iOcean && isOcean[j] === 1) {
            const dA = waterDepthNormalized[i];
            const dB = waterDepthNormalized[j];
            for (let tIdx = 0; tIdx < BATHYMETRY_ZONE_THRESHOLDS.length; tIdx++) {
              const thr = BATHYMETRY_ZONE_THRESHOLDS[tIdx];
              if ((dA < thr) !== (dB < thr)) {
                contourBuckets[tIdx].push([
                  [a[0], a[1]],
                  [b[0], b[1]],
                ]);
              }
            }
          }

          if (canExtractLandContours && (iLand || isLand[j] === 1)) {
            const eI = iLand ? elevation[i] : waterFloorElev;
            const eJ = isLand[j] === 1 ? elevation[j] : waterFloorElev;
            for (let lvl = 0; lvl < elevContourThresholds.length; lvl += 1) {
              const thr = elevContourThresholds[lvl];
              const iHigh = eI >= thr;
              const jHigh = eJ >= thr;
              if (iHigh !== jHigh) {
                if (iHigh) {
                  elevContourBuckets[lvl].push({
                    from: [a[0], a[1]],
                    to: [b[0], b[1]],
                    fromKey: ka,
                    toKey: kb,
                  });
                } else {
                  elevContourBuckets[lvl].push({
                    from: [b[0], b[1]],
                    to: [a[0], a[1]],
                    fromKey: kb,
                    toKey: ka,
                  });
                }
              }
            }
          }
        } else {
          halfEdges.set(`${ka}->${kb}`, { cellId: i, a, b });
        }
      }
    }
  }

  const contourSegments: BathymetryContourLevel[] = BATHYMETRY_ZONE_THRESHOLDS.map(
    (level, idx) => {
      const segs = contourBuckets[idx];
      const item: BathymetryContourLevel & { polylines?: Vec2[][] } = {
        level,
        depthMeters: BATHYMETRY_CONTOUR_DEPTHS[idx],
        segments: segs,
      };
      if (!skipHydrology && segs.length > 0) {
        item.polylines = stitchBathymetryContourPolylines(segs, width, height);
      }
      return item;
    },
  );
  const bathymetry: RenderedBathymetry = {
    maxDepthMeters,
    zoneThresholds: [...BATHYMETRY_ZONE_THRESHOLDS],
    contourSegments,
  };

  const elevationContours: ElevationContourLevel[] = skipHydrology
    ? []
    : stitchAndSmoothElevationContours(
        elevContourBuckets,
        elevContourThresholds,
        width,
        height,
        mesh,
        elevation,
      );

  // Shallow sea detection: resolution-independent Euclidean coastal distance shelf + seafloor depth blend
  const isShallow = new Uint8Array(n);
  const nearestLandCell = new Int32Array(n).fill(-1);
  const distToLandSq = new Float64Array(n).fill(Infinity);
  const shelfWidthPx = Math.max(46, Math.min(width, height) * 0.085);
  const shelfWidthSq = shelfWidthPx * shelfWidthPx;
  const maxHopBound = Math.max(2, Math.min(8, Math.ceil(shelfWidthPx / Math.max(12, Math.sqrt((width * height) / Math.max(100, n)) * 0.65))));
  const waterHop = new Int32Array(n).fill(999);
  const inShelfQueue = new Uint8Array(n);
  qHead = 0;
  qTail = 0;
  for (let i = 0; i < n; i++) {
    if (isLand[i] === 1) {
      nearestLandCell[i] = i;
      distToLandSq[i] = 0;
      waterHop[i] = 0;
      inShelfQueue[i] = 1;
      queue[qTail++] = i;
    }
  }
  while (qHead < qTail) {
    const u = queue[qHead++];
    inShelfQueue[u] = 0;
    const hop = waterHop[u];
    if (hop >= maxHopBound) continue;
    const srcLand = nearestLandCell[u];
    const lx = mesh.points[srcLand * 2];
    const ly = mesh.points[srcLand * 2 + 1];
    const nbs = mesh.cellNeighbors[u];
    for (let j = 0; j < nbs.length; j++) {
      const nb = nbs[j];
      if (isOcean[nb] !== 1) continue;
      const dx = mesh.points[nb * 2] - lx;
      const dy = mesh.points[nb * 2 + 1] - ly;
      const dSq = dx * dx + dy * dy;
      if (dSq < distToLandSq[nb]) {
        distToLandSq[nb] = dSq;
        nearestLandCell[nb] = srcLand;
        waterHop[nb] = hop + 1;
        if (dSq <= shelfWidthSq) {
          isShallow[nb] = 1;
        }
        if (inShelfQueue[nb] === 0 && qTail < n) {
          inShelfQueue[nb] = 1;
          queue[qTail++] = nb;
        }
      }
    }
  }
  for (let i = 0; i < n; i++) {
    if (isOcean[i] === 1 && seaLevel > 0.1 && elevation[i] >= seaLevel - 0.085) {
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

      // Coastal moisture decay + positive orographic lift / alpine snowmelt watershed recharge
      const coastFactor = Math.exp(-distFromWater[i] * 0.14);
      const windward = clamp01(0.55 + (0.5 - nx) * 0.65);
      const orographicBoost = aboveSea * (0.16 + windward * 0.22);
      moisture[i] = clamp01(
        globalMoisture * 0.62 + coastFactor * 0.26 + climNoise * 0.16 + orographicBoost,
      );

      if (isLand[i] === 1) {
        landIndices.push(i);
      }
    }

    // Flow accumulation in descending filledElevation order (mountain/snow peaks generate spring meltwater)
    landIndices.sort((a, b) => filledElevation[b] - filledElevation[a]);
    for (let k = 0; k < landIndices.length; k++) {
      const cid = landIndices[k];
      const aboveSea =
        seaLevel < 0.99
          ? Math.max(0, (elevation[cid] - seaLevel) / (1 - seaLevel))
          : 0;
      const alpineSpring = aboveSea >= 0.42 ? 0.9 + aboveSea * 1.45 : 0;
      flux[cid] += 0.45 + moisture[cid] * 0.9 + alpineSpring;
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

    // Extract dendritic mountain-born river network (primary trunks first, then converging tributaries)
    const trunkFluxThreshold = Math.max(
      7.5,
      Math.min(28, landCellCount * (0.011 - globalMoisture * 0.004)),
    );
    const riverHeadThreshold = Math.max(
      2.2,
      Math.min(6.5, landCellCount * 0.0042),
    );
    const isHighlandCell = (cid: number): boolean => {
      if (seaLevel >= 0.99 || isLand[cid] !== 1) return false;
      return (elevation[cid] - seaLevel) / (1 - seaLevel) >= 0.34;
    };

    const isSeedableCell = new Uint8Array(n);
    const upstreamSeedCount = new Int32Array(n);
    for (let i = 0; i < n; i++) {
      if (isLand[i] !== 1 || downhill[i] < 0) continue;
      if (flux[i] >= riverHeadThreshold && (isHighlandCell(i) || flux[i] >= trunkFluxThreshold * 0.55)) {
        isSeedableCell[i] = 1;
        upstreamSeedCount[downhill[i]]++;
      }
    }

    // Gather candidate headwaters: prioritize alpine/mountain peaks & high total mouth discharge
    const riverHeadwaters: number[] = [];
    for (let i = 0; i < n; i++) {
      if (isSeedableCell[i] === 1 && upstreamSeedCount[i] === 0) {
        riverHeadwaters.push(i);
      }
    }

    const headwaterScore = new Float64Array(n);
    const headwaterElev = new Float64Array(n);
    for (const hw of riverHeadwaters) {
      let curr = hw;
      let peak = flux[hw];
      let steps = 0;
      while (curr >= 0 && isLand[curr] === 1 && steps < n) {
        if (flux[curr] > peak) peak = flux[curr];
        curr = downhill[curr];
        steps++;
      }
      headwaterElev[hw] = elevation[hw];
      const mtnBonus = isHighlandCell(hw) ? 80 + ((elevation[hw] - seaLevel) / Math.max(0.05, 1 - seaLevel)) * 120 : 0;
      headwaterScore[hw] = mtnBonus + peak * 10 + steps * 2;
    }
    riverHeadwaters.sort((a, b) => headwaterScore[b] - headwaterScore[a]);

    const claimedByRiver = new Uint8Array(n);
    const claimedVertexPos = new Map<number, Vec2>();
    const riverNameRng = createPrng(seed).fork('names').fork('rivers');
    const usedRiverNames = new Set<string>();
    const rawRivers: Array<{
      points: Vec2[];
      widths: number[];
      flow: number;
    }> = [];

    const maxTotalRivers = Math.max(24, Math.min(36, Math.round(Math.sqrt(Math.max(100, landCellCount)) * 0.9)));
    const maxPass1Trunks = Math.max(10, Math.round(maxTotalRivers * 0.52));

    // Pass 1: Long main trunks reaching ocean/lake; Pass 2: Real converging tributaries joining claimed trunks
    for (let pass = 0; pass < 2; pass += 1) {
      const passLimit = pass === 0 ? maxPass1Trunks : maxTotalRivers;
      for (const hw of riverHeadwaters) {
        if (rawRivers.length >= passLimit) break;
        if (claimedByRiver[hw] === 1) continue;

        const chain: number[] = [];
        const seen = new Set<number>();
        let curr = hw;
        let joinedTrunk = false;

        while (curr >= 0 && !seen.has(curr)) {
          seen.add(curr);
          chain.push(curr);
          if (isLand[curr] === 0) {
            break; // Reached ocean or lake mouth!
          }
          if (claimedByRiver[curr] === 1) {
            joinedTrunk = true;
            break;
          }
          curr = downhill[curr];
        }

        if (pass === 0) {
          // Pass 1 accepts strong main trunks (preferring mountain-born rivers & rejecting coastal stubs)
          if (joinedTrunk || chain.length < 6) continue;
          const mouthPeak = flux[chain[Math.max(0, chain.length - 2)]];
          if (!isHighlandCell(hw) && mouthPeak < trunkFluxThreshold * 1.15 && chain.length < 8) {
            continue;
          }
        } else {
          // Pass 2 accepts genuine tributaries (>= 2 cells joining an existing trunk) + remaining medium streams
          if (joinedTrunk) {
            if (chain.length < 3) continue;
          } else {
            if (chain.length < 6) continue;
            const mouthPeak = flux[chain[Math.max(0, chain.length - 2)]];
            if (!isHighlandCell(hw) && mouthPeak < trunkFluxThreshold) continue;
          }
        }

        for (let k = 0; k < chain.length - 1; k++) {
          claimedByRiver[chain[k]] = 1;
        }
        if (!joinedTrunk && chain.length >= 2) {
          claimedByRiver[chain[chain.length - 1]] = 1;
        }

        const rawPts: Vec2[] = chain.map((cid, idx) => {
          if (idx === chain.length - 1 && joinedTrunk) {
            const snapped = claimedVertexPos.get(cid);
            if (snapped) return [snapped[0], snapped[1]];
          }
          return [mesh.points[cid * 2], mesh.points[cid * 2 + 1]];
        });
        const rawWidths: number[] = chain.map((cid, idx) => {
          const f = idx === chain.length - 1 && idx > 0 ? flux[chain[idx - 1]] : flux[cid];
          return Math.min(5.2, 0.65 + Math.sqrt(Math.max(0.8, f)) * 0.22);
        });

        const peakFlow = rawWidths.length > 0 ? flux[chain[Math.max(0, chain.length - 2)]] : 0;
        const chaikinPts = chaikinSmoothOpen(rawPts, 1, width, height);

        // Monotonic downhill pull-back & mouth truncation (`ENG-07`):
        const smoothedPts: Vec2[] = [];
        let prevMonoElev = filledElevation[chain[0]];
        for (let k = 0; k < chaikinPts.length; k += 1) {
          let pt: Vec2 = chaikinPts[k];
          const approxIdx = Math.min(
            chain.length - 1,
            Math.max(0, Math.round((k / Math.max(1, chaikinPts.length - 1)) * (chain.length - 1))),
          );
          let cid = mesh.findCell(pt[0], pt[1], chain[approxIdx]);
          if (k > 0 && cid >= 0 && filledElevation[cid] > prevMonoElev) {
            const anchor = rawPts[approxIdx];
            pt = [anchor[0], anchor[1]];
            cid = chain[approxIdx];
          }
          if (cid >= 0) {
            prevMonoElev = Math.min(prevMonoElev, filledElevation[cid]);
          }
          smoothedPts.push(pt);
          if (k > 0 && cid >= 0 && isLand[cid] === 0) {
            break;
          }
        }
        // Pin exact confluence point on joined tributaries so zero gap appears at junction
        if (joinedTrunk && smoothedPts.length >= 2) {
          const lastRaw = rawPts[rawPts.length - 1];
          smoothedPts[smoothedPts.length - 1] = [lastRaw[0], lastRaw[1]];
        }
        if (smoothedPts.length < 2) {
          continue;
        }

        // Record actual smoothed vertex anchors along trunk for seamless tributary snapping
        for (let k = 0; k < chain.length; k += 1) {
          const cid = chain[k];
          if (!claimedVertexPos.has(cid)) {
            const sIdx = Math.min(
              smoothedPts.length - 1,
              Math.round((k / Math.max(1, chain.length - 1)) * (smoothedPts.length - 1)),
            );
            claimedVertexPos.set(cid, [smoothedPts[sIdx][0], smoothedPts[sIdx][1]]);
          }
        }

        // Resample widths smoothly along the smoothed polyline
        const widths: number[] = new Array(smoothedPts.length);
        for (let k = 0; k < smoothedPts.length; k++) {
          const t = smoothedPts.length > 1 ? k / (smoothedPts.length - 1) : 0;
          const fIdx = t * (rawWidths.length - 1);
          const lo = Math.floor(fIdx);
          const hi = Math.min(rawWidths.length - 1, lo + 1);
          const frac = fIdx - lo;
          widths[k] = rawWidths[lo] * (1 - frac) + rawWidths[hi] * frac;
        }

        rawRivers.push({ points: smoothedPts, widths, flow: peakFlow });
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
  const hydroKey = `${seed}|${width}|${height}|${mesh.cellCount}|${safeTemplate}|${params.roughness.toFixed(6)}|${params.seaLevel.toFixed(6)}|${params.moisture.toFixed(6)}|${cellOvSig}${skipHydrology ? '|fast' : ''}`;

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

  // Scatter deterministic cartographic feature symbols via independent per-cell hashing.
  // Eliminates sequential PRNG butterfly effects: editing cell C never shifts any non-adjacent cell.
  interface FeatureCandidate {
    kind: FeatureSymbolKind;
    position: Vec2;
    scale: number;
    variant: number;
    priority: number;
  }

  const featureSeedHashes = cyrb128(`${seed}::rivers::features`);
  const candidates: Array<FeatureCandidate | undefined> = new Array(n);
  const spacingScale = Math.sqrt((width * height) / Math.max(100, n));
  const minSymbolSpacingSq = Math.pow(spacingScale * 0.85, 2);
  const jitter = spacingScale * 0.22;

  for (let i = 0; i < n; i++) {
    if (isLand[i] === 0) continue;
    const biome = biomes[i];
    const aboveSea =
      seaLevel < 0.99 ? Math.max(0, (elevation[i] - seaLevel) / (1 - seaLevel)) : 0;

    const uVolcano = cellHashUnit(featureSeedHashes, i, 1);
    const uScale = cellHashUnit(featureSeedHashes, i, 2);
    const uProb = cellHashUnit(featureSeedHashes, i, 3);
    const uJx = cellHashUnit(featureSeedHashes, i, 4);
    const uJy = cellHashUnit(featureSeedHashes, i, 5);
    const uVar = cellHashUint32(featureSeedHashes, i, 6) & 3;
    const uPriority = cellHashUint32(featureSeedHashes, i, 7);

    let kind: FeatureSymbolKind | null = null;
    let prob = 0;
    let baseScale = 1.0;

    if (biome === 'mountain' || (biome === 'snow' && aboveSea > 0.6)) {
      kind =
        aboveSea > 0.88 && params.roughness > 0.65 && uVolcano < 0.08
          ? 'volcano'
          : 'mountain';
      prob = 0.52;
      baseScale = 0.85 + aboveSea * 0.55;
    } else if (aboveSea > 0.42 && aboveSea <= 0.56) {
      kind = 'hill';
      prob = 0.34;
      baseScale = 0.85 + uScale * 0.25;
    } else if (biome === 'taiga') {
      kind = 'pine_tree';
      prob = 0.32;
      baseScale = 0.8 + uScale * 0.35;
    } else if (biome === 'temperate_forest') {
      kind = 'deciduous_tree';
      prob = 0.3;
      baseScale = 0.82 + uScale * 0.32;
    } else if (biome === 'tropical_forest') {
      kind = 'palm_tree';
      prob = 0.28;
      baseScale = 0.85 + uScale * 0.3;
    } else if (biome === 'desert') {
      kind = 'dune';
      prob = 0.22;
      baseScale = 0.85 + uScale * 0.3;
    } else if (biome === 'wetland') {
      kind = 'marsh';
      prob = 0.36;
      baseScale = 0.85 + uScale * 0.25;
    }

    if (!kind || uProb >= prob) continue;

    const px = clamp(mesh.points[i * 2] + (uJx * 2 - 1) * jitter, 8, width - 8);
    const py = clamp(mesh.points[i * 2 + 1] + (uJy * 2 - 1) * jitter, 8, height - 8);
    candidates[i] = {
      kind,
      position: [px, py],
      scale: Math.round(baseScale * 100) / 100,
      variant: uVar,
      priority: uPriority,
    };
  }

  const featureSymbols: RenderedFeatureSymbol[] = [];
  for (let i = 0; i < n; i++) {
    const cand = candidates[i];
    if (!cand) continue;
    let crowded = false;
    const nbs = mesh.cellNeighbors[i];
    for (let j = 0; j < nbs.length; j++) {
      const nb = nbs[j];
      const nbCand = candidates[nb];
      if (!nbCand) continue;
      if (distSq(cand.position, nbCand.position) < minSymbolSpacingSq) {
        if (
          nbCand.priority > cand.priority ||
          (nbCand.priority === cand.priority && nb < i)
        ) {
          crowded = true;
          break;
        }
      }
    }
    if (crowded) continue;
    featureSymbols.push({
      id: `feat_${i}`,
      kind: cand.kind,
      position: cand.position,
      scale: cand.scale,
      cellId: i,
      variant: cand.variant,
    });
  }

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

/* -------------------------------------------------------------------------- */
/* Stage 4: Multi-Source Dijkstra Realms & Watertight Border Stitching        */
/* -------------------------------------------------------------------------- */

function getOrBuildProceduralRealms(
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

  // Score candidate capital cells on habitable land (per-cell hash prevents stream shifts)
  const candidateScores: Array<{ cellId: number; score: number }> = [];
  for (let i = 0; i < n; i++) {
    if (isLand[i] === 0) continue;
    const b = biomes[i];
    const aboveSea =
      seaLevel < 0.99 ? Math.max(0, (elevation[i] - seaLevel) / (1 - seaLevel)) : 0;

    let score = 2.0;
    if (b === 'grassland' || b === 'temperate_forest' || b === 'farmland') score += 3.2;
    else if (b === 'savanna' || b === 'taiga') score += 1.8;
    else if (b === 'tropical_forest') score += 1.2;
    else if (b === 'desert' || b === 'tundra') score -= 1.2;
    else if (b === 'mountain' || b === 'snow' || b === 'wetland') score -= 2.5;

    if (aboveSea < 0.35) score += 1.5;
    if (flux[i] > 10) score += 1.8;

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

  // Clean 1–5 cell disconnected exclaves (non-capital shards) into dominant adjacent realm (`ENG-23`)
  const capitalCellSet = new Set<number>(capitals);
  for (let pass = 0; pass < 2; pass++) {
    const visitedComp = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      if (isLand[i] === 0 || visitedComp[i] === 1) continue;
      const myRealm = cellRealmIdx[i];
      if (myRealm < 0) continue;

      const comp: number[] = [];
      let hasCapital = false;
      const stack: number[] = [i];
      visitedComp[i] = 1;
      while (stack.length > 0) {
        const u = stack.pop()!;
        comp.push(u);
        if (capitalCellSet.has(u)) hasCapital = true;
        const nbs = mesh.cellNeighbors[u];
        for (let j = 0; j < nbs.length; j++) {
          const nb = nbs[j];
          if (isLand[nb] === 1 && visitedComp[nb] === 0 && cellRealmIdx[nb] === myRealm) {
            visitedComp[nb] = 1;
            stack.push(nb);
          }
        }
      }

      if (hasCapital || comp.length > 5) continue;

      const adjCounts = new Map<number, number>();
      let dominantOther = -1;
      let dominantCount = 0;
      for (let c = 0; c < comp.length; c++) {
        const nbs = mesh.cellNeighbors[comp[c]];
        for (let j = 0; j < nbs.length; j++) {
          const nb = nbs[j];
          if (isLand[nb] === 0) continue;
          const nbR = cellRealmIdx[nb];
          if (nbR >= 0 && nbR !== myRealm) {
            const cnt = (adjCounts.get(nbR) ?? 0) + 1;
            adjCounts.set(nbR, cnt);
            if (cnt > dominantCount) {
              dominantCount = cnt;
              dominantOther = nbR;
            }
          }
        }
      }
      if (dominantOther >= 0) {
        for (let c = 0; c < comp.length; c++) {
          cellRealmIdx[comp[c]] = dominantOther;
        }
      }
    }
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
function findInteriorAnchor(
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
function resolveRenderedRealms(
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
    if (!/^\d+$/.test(key)) continue;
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

    let polygons: Vec2[][][];
    if (customPolygons.length > 0 && cellPolygons.length > 0) {
      let unioned = normalizeMultiPolygonWinding(customPolygons);
      for (let cp = 0; cp < cellPolygons.length; cp += 1) {
        unioned = mergeRealmPolygons(unioned, cellPolygons[cp]);
      }
      polygons = unioned;
    } else {
      polygons = normalizeMultiPolygonWinding([
        ...customPolygons,
        ...cellPolygons,
      ]);
    }
    const borderSegments: Vec2[][] =
      customPolygons.length > 0 && cellPolygons.length > 0
        ? polygons.flatMap((poly) => poly)
        : [...customBorders, ...cellBorders];
    const totalArea =
      customPolygons.length > 0 && cellPolygons.length > 0
        ? Math.max(
            0,
            polygons.reduce((acc, poly) => acc + polygonWithHolesNetArea(poly), 0),
          )
        : Math.max(0, customArea + cellArea);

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
/* Stage 5: Procedural Regions, Settlements & Terrain-Weighted Routes         */
/* -------------------------------------------------------------------------- */

function extractProceduralRegions(
  hydro: HydrologyStageData,
  seed: string,
): RegionEntity[] {
  const { mesh, isLand, biomes } = hydro;
  const { width, height } = mesh;
  const n = mesh.cellCount;
  const nameRng = createPrng(seed).fork('names').fork('regions');
  const usedNames = new Set<string>();

  interface ClusterCandidate {
    kind: RegionKind;
    cells: number[];
  }

  const targetDefs: Array<{
    kind: RegionKind;
    match: (cid: number) => boolean;
    minCells: number;
    maxKeep: number;
  }> = [
    {
      kind: 'mountain_range',
      match: (c) => isLand[c] === 1 && (biomes[c] === 'mountain' || biomes[c] === 'snow'),
      minCells: Math.max(12, Math.round(n * 0.005)),
      maxKeep: 2,
    },
    {
      kind: 'forest',
      match: (c) =>
        isLand[c] === 1 &&
        (biomes[c] === 'temperate_forest' ||
          biomes[c] === 'taiga' ||
          biomes[c] === 'tropical_forest'),
      minCells: Math.max(22, Math.round(n * 0.01)),
      maxKeep: 2,
    },
    {
      kind: 'desert',
      match: (c) => isLand[c] === 1 && biomes[c] === 'desert',
      minCells: Math.max(16, Math.round(n * 0.008)),
      maxKeep: 1,
    },
    {
      kind: 'plains',
      match: (c) =>
        isLand[c] === 1 &&
        (biomes[c] === 'grassland' || biomes[c] === 'savanna' || biomes[c] === 'farmland'),
      minCells: Math.max(24, Math.round(n * 0.012)),
      maxKeep: 1,
    },
    {
      kind: 'swamp',
      match: (c) => isLand[c] === 1 && biomes[c] === 'wetland',
      minCells: Math.max(10, Math.round(n * 0.004)),
      maxKeep: 1,
    },
  ];

  const chosen: ClusterCandidate[] = [];

  for (const def of targetDefs) {
    const visited = new Uint8Array(n);
    const comps: number[][] = [];

    for (let i = 0; i < n; i++) {
      if (visited[i] === 1 || !def.match(i)) continue;
      const comp: number[] = [];
      const stack: number[] = [i];
      visited[i] = 1;
      while (stack.length > 0) {
        const u = stack.pop()!;
        comp.push(u);
        const nbs = mesh.cellNeighbors[u];
        for (let j = 0; j < nbs.length; j++) {
          const nb = nbs[j];
          if (visited[nb] === 0 && def.match(nb)) {
            visited[nb] = 1;
            stack.push(nb);
          }
        }
      }
      if (comp.length >= def.minCells) {
        comps.push(comp);
      }
    }

    comps.sort((a, b) => b.length - a.length);
    for (let k = 0; k < Math.min(def.maxKeep, comps.length); k++) {
      chosen.push({ kind: def.kind, cells: comps[k] });
    }
  }

  // Note: void rng kept removed; regions ordered deterministically by component size

  const regions: RegionEntity[] = [];
  for (let idx = 0; idx < chosen.length; idx++) {
    const { kind, cells } = chosen[idx];
    const boundary = extractBoundaryRings(cells, mesh.cellPolygons);
    if (boundary.outerRings.length === 0) continue;

    // Pick largest outer ring
    let bestRing = boundary.outerRings[0];
    let bestArea = polygonArea(bestRing);
    for (let r = 1; r < boundary.outerRings.length; r++) {
      const a = polygonArea(boundary.outerRings[r]);
      if (a > bestArea) {
        bestArea = a;
        bestRing = boundary.outerRings[r];
      }
    }

    const smoothed = chaikinSmoothClosed(bestRing, 1, width, height);
    if (smoothed.length < 4) continue;

    const cellSet = new Set<number>(cells);
    const anchor = findInteriorAnchor(cells, cellSet, mesh, smoothed[0]);

    regions.push({
      id: `region_${regions.length}`,
      name: generateRegionName(nameRng, kind, usedNames),
      kind,
      labelAnchor: anchor,
      geometry: {
        type: 'Polygon',
        coordinates: [smoothed],
      },
      source: 'generated',
    });
  }

  return regions;
}

function generateProceduralCivilization(
  doc: MapDocumentV1,
  hydro: HydrologyStageData,
  procRealms: ProceduralRealmStageData,
  cellRealmIds: readonly (string | null)[],
): {
  settlements: SettlementEntity[];
  routes: RouteEntity[];
  regions: RegionEntity[];
} {
  const { mesh, isLand, isOcean, elevation, biomes, flux, seaLevel } = hydro;
  const { seed, params } = doc.generator;
  const n = mesh.cellCount;

  const townRng = createPrng(seed).fork('towns');
  const nameRng = createPrng(seed).fork('names').fork('towns');
  const usedNames = new Set<string>();

  const realmCultureMap = new Map<string, number>();
  doc.layers.realms.forEach((realm, idx) => {
    realmCultureMap.set(realm.id, idx);
  });

  const settlements: SettlementEntity[] = [];
  const usedCells = new Set<number>();

  // Helper: check if cell touches ocean
  const isCoastalCell = (cid: number): boolean => {
    const nbs = mesh.cellNeighbors[cid];
    for (let j = 0; j < nbs.length; j++) {
      if (isOcean[nbs[j]] === 1) return true;
    }
    return false;
  };

  // Helper: check if cell lies on a realm border
  const isBorderCell = (cid: number): boolean => {
    const myRealm = cellRealmIds[cid];
    if (!myRealm) return false;
    const nbs = mesh.cellNeighbors[cid];
    for (let j = 0; j < nbs.length; j++) {
      const nb = nbs[j];
      if (isLand[nb] === 1 && cellRealmIds[nb] !== myRealm) return true;
    }
    return false;
  };

  // 1. Place one capital per procedural realm at its capital cell (guaranteed on land)
  for (let r = 0; r < procRealms.actualCount; r++) {
    const realmId = `realm_${r}`;
    const capCell = procRealms.capitalCells[r];
    if (capCell < 0 || capCell >= n || isLand[capCell] === 0) continue;

    usedCells.add(capCell);
    const id = `settle_${settlements.length}`;
    const pos: Vec2 = [mesh.points[capCell * 2], mesh.points[capCell * 2 + 1]];
    const name = generateSettlementName(
      nameRng,
      'capital',
      r,
      biomes[capCell],
      usedNames,
    );
    const population = townRng.nextInt(55_000, 185_000);

    settlements.push({
      id,
      name,
      kind: 'capital',
      status: 'thriving',
      position: pos,
      realmId,
      importance: 5,
      population,
      source: 'generated',
    });

    const realmEntity = doc.layers.realms.find((rl) => rl.id === realmId);
    if (realmEntity) {
      realmEntity.capitalId = id;
    }
  }

  // Density-aware scaling beyond rigid 42 cap (`ENG-24`)
  const density = clamp01(params.settlementDensity);
  const extraTarget =
    hydro.landCellCount === 0 || density <= 0
      ? 0
      : Math.min(
          84,
          Math.max(
            density > 0.05 ? 3 : 0,
            Math.round(Math.sqrt(hydro.landCellCount) * density * 1.15),
          ),
        );

  if (extraTarget > 0) {
    const scored: Array<{ cellId: number; score: number; coastal: boolean; border: boolean }> = [];
    for (let i = 0; i < n; i++) {
      if (isLand[i] === 0 || usedCells.has(i)) continue;
      const b = biomes[i];
      const aboveSea =
        seaLevel < 0.99 ? Math.max(0, (elevation[i] - seaLevel) / (1 - seaLevel)) : 0;
      const coastal = isCoastalCell(i);
      const border = isBorderCell(i);

      let score = 1.0;
      if (b === 'grassland' || b === 'temperate_forest' || b === 'farmland') score += 2.6;
      else if (b === 'savanna' || b === 'taiga') score += 1.6;
      else if (b === 'tropical_forest') score += 1.0;
      else if (b === 'desert' || b === 'tundra') score -= 0.8;
      else if (b === 'mountain' || b === 'snow' || b === 'wetland') score -= 2.2;

      if (aboveSea < 0.32) score += 1.2;
      if (flux[i] > 8) score += 2.1; // Rivers attract towns
      if (coastal) score += 2.0; // Natural harbors
      if (border) score += 0.6;
      score += townRng.range(0, 1.8);

      scored.push({ cellId: i, score, coastal, border });
    }

    scored.sort((a, b) => b.score - a.score);

    const totalExpected = settlements.length + extraTarget;
    let minSep = Math.sqrt((mesh.width * mesh.height) / Math.max(4, totalExpected * 2.2)) * 0.65;
    let placedExtra = 0;

    for (let pass = 0; pass < 3 && placedExtra < extraTarget; pass++) {
      const minSepSq = minSep * minSep;
      for (let k = 0; k < scored.length && placedExtra < extraTarget; k++) {
        const cand = scored[k];
        if (usedCells.has(cand.cellId)) continue;
        const pos: Vec2 = [mesh.points[cand.cellId * 2], mesh.points[cand.cellId * 2 + 1]];

        let tooClose = false;
        for (let s = 0; s < settlements.length; s++) {
          if (distSq(pos, settlements[s].position) < minSepSq) {
            tooClose = true;
            break;
          }
        }
        if (tooClose) continue;

        usedCells.add(cand.cellId);
        placedExtra++;

        const realmId = cellRealmIds[cand.cellId];
        const cultureIdx = realmId !== null ? (realmCultureMap.get(realmId) ?? 0) : townRng.nextInt(0, 5);
        const biome = biomes[cand.cellId];

        const eraPreset = doc.view.eraPreset;
        let kind: SettlementKind;
        let status: SettlementEntity['status'] = 'thriving';
        let importance = 3;
        let population = townRng.nextInt(3_500, 16_000);

        if (cand.coastal && townRng.chance(eraPreset === 'steam' ? 0.65 : 0.55)) {
          kind = 'port';
          importance = placedExtra <= Math.ceil(extraTarget * 0.35) ? 4 : 3;
          population = townRng.nextInt(12_000, 48_000);
        } else if (
          doc.view.eraPreset === 'modern' &&
          placedExtra <= Math.ceil(extraTarget * 0.36) &&
          biome !== 'mountain' &&
          biome !== 'snow' &&
          biome !== 'wetland' &&
          (settlements.filter((s) => s.kind === 'airport').length < 2 || townRng.chance(0.38))
        ) {
          kind = 'airport';
          importance = 4;
          population = townRng.nextInt(10_000, 32_000);
        } else if (placedExtra <= Math.ceil(extraTarget * 0.25)) {
          kind = 'city';
          importance = 4;
          population = townRng.nextInt(22_000, 75_000);
        } else if (
          eraPreset !== 'modern' &&
          (cand.border || biome === 'mountain' || biome === 'tundra') &&
          townRng.chance(eraPreset === 'fantasy' ? 0.44 : 0.35)
        ) {
          kind = 'fortress';
          importance = 3;
          population = townRng.nextInt(2_000, 11_000);
        } else if (
          eraPreset !== 'modern' &&
          townRng.chance(eraPreset === 'fantasy' ? 0.11 : 0.08)
        ) {
          kind = 'ruin';
          status = 'ruined';
          importance = 2;
          population = 0;
        } else if (
          placedExtra <=
          Math.ceil(extraTarget * (eraPreset === 'steam' ? 0.82 : eraPreset === 'modern' ? 0.86 : 0.72))
        ) {
          kind = 'town';
          importance = 3;
          population = townRng.nextInt(4_500, 19_000);
        } else {
          kind = 'village';
          importance = 2;
          population = townRng.nextInt(600, 3_800);
        }

        settlements.push({
          id: `settle_${settlements.length}`,
          name: generateSettlementName(nameRng, kind, cultureIdx, biome, usedNames),
          kind,
          status,
          position: pos,
          realmId,
          importance,
          population,
          source: 'generated',
        });
      }
      minSep *= 0.65;
    }
  }

  // 3. Connect FULL non-ruin settlement network via Terrain-Weighted A* with Planar Crossing Guard
  const routes: RouteEntity[] = [];
  const roadDensity: RoadDensityTier = params.roadDensity ?? 'standard';
  const terrainForPath: PathfindingTerrain = {
    mesh,
    elevation,
    isLand,
    isLake: hydro.isLake,
    isShallow: hydro.isShallow,
    biomes,
    seaLevel,
  };

  const routePairs = new Set<string>();
  const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

  // Label connected land components in O(V + E) so island settlements route via sea lanes cleanly
  const landComponentByCell = new Int32Array(n).fill(-1);
  const compQueue = new Int32Array(n);
  let compCounter = 0;
  for (let i = 0; i < n; i += 1) {
    if (isLand[i] === 0 || landComponentByCell[i] >= 0) continue;
    let qHead = 0;
    let qTail = 0;
    landComponentByCell[i] = compCounter;
    compQueue[qTail++] = i;
    while (qHead < qTail) {
      const u = compQueue[qHead++];
      const nbs = mesh.cellNeighbors[u];
      for (let j = 0; j < nbs.length; j += 1) {
        const nb = nbs[j];
        if (isLand[nb] === 1 && landComponentByCell[nb] < 0) {
          landComponentByCell[nb] = compCounter;
          compQueue[qTail++] = nb;
        }
      }
    }
    compCounter += 1;
  }

  // Include ALL non-ruin settlements (capitals, cities, towns, villages, fortresses, ports) — ZERO isolated towns!
  const activeNodes = settlements.filter((s) => s.status !== 'ruined');

  if (activeNodes.length >= 2) {
    const nodeLandComp: number[] = activeNodes.map((s) => {
      const cid = mesh.findCell(s.position[0], s.position[1]);
      return cid >= 0 ? landComponentByCell[cid] : -1;
    });

    interface WorldRoadCandidate {
      u: number;
      v: number;
      rawDist: number;
      weightedDist: number;
      sameLandmass: boolean;
    }

    const allPairs: WorldRoadCandidate[] = [];
    for (let i = 0; i < activeNodes.length; i += 1) {
      for (let j = i + 1; j < activeNodes.length; j += 1) {
        const rawDist = dist(activeNodes[i].position, activeNodes[j].position);
        const sameRealm =
          Boolean(activeNodes[i].realmId) &&
          activeNodes[i].realmId === activeNodes[j].realmId;
        const sameLandmass =
          nodeLandComp[i] >= 0 && nodeLandComp[i] === nodeLandComp[j];

        let weightMult = 1.0;
        if (sameRealm) weightMult *= 0.84;
        if (!sameLandmass) weightMult *= 1.52;

        allPairs.push({
          u: i,
          v: j,
          rawDist,
          weightedDist: rawDist * weightMult,
          sameLandmass,
        });
      }
    }

    allPairs.sort(
      (a, b) =>
        a.weightedDist - b.weightedDist ||
        a.rawDist - b.rawDist ||
        a.u - b.u ||
        a.v - b.v,
    );

    // Kruskal's MST across ALL non-ruin settlements
    const dsuParent = new Int32Array(activeNodes.length);
    const dsuRank = new Uint8Array(activeNodes.length);
    for (let i = 0; i < activeNodes.length; i += 1) dsuParent[i] = i;
    const dsuFind = (x: number): number => {
      let r = x;
      while (dsuParent[r] !== r) r = dsuParent[r];
      let c = x;
      while (c !== r) {
        const nxt = dsuParent[c];
        dsuParent[c] = r;
        c = nxt;
      }
      return r;
    };
    const dsuUnion = (a: number, b: number): boolean => {
      const ra = dsuFind(a);
      const rb = dsuFind(b);
      if (ra === rb) return false;
      if (dsuRank[ra] < dsuRank[rb]) dsuParent[ra] = rb;
      else if (dsuRank[ra] > dsuRank[rb]) dsuParent[rb] = ra;
      else {
        dsuParent[rb] = ra;
        dsuRank[ra] += 1;
      }
      return true;
    };

    const mstEdges: WorldRoadCandidate[] = [];
    const selectedPairKeys = new Set<string>();
    const plannedChordGuard = new LandRoutePlanarGuard();

    for (let i = 0; i < allPairs.length; i += 1) {
      const edge = allPairs[i];
      if (dsuUnion(edge.u, edge.v)) {
        const pk = pairKey(activeNodes[edge.u].id, activeNodes[edge.v].id);
        selectedPairKeys.add(pk);
        mstEdges.push(edge);
        if (edge.sameLandmass) {
          plannedChordGuard.addChord(
            activeNodes[edge.u].position,
            activeNodes[edge.v].position,
          );
        }
      }
    }

    const crossesAnySelectedLand = (u: number, v: number): boolean =>
      plannedChordGuard.chordCrossesAny(
        activeNodes[u].position,
        activeNodes[v].position,
      );

    const passesEmptyCircle = (
      edge: WorldRoadCandidate,
      radiusSqFactor: number,
    ): boolean => {
      const pu = activeNodes[edge.u].position;
      const pv = activeNodes[edge.v].position;
      const mx = (pu[0] + pv[0]) * 0.5;
      const my = (pu[1] + pv[1]) * 0.5;
      const rSq = edge.rawDist * 0.5 * (edge.rawDist * 0.5) * radiusSqFactor;
      for (let k = 0; k < activeNodes.length; k += 1) {
        if (k === edge.u || k === edge.v) continue;
        const pw = activeNodes[k].position;
        const dx = pw[0] - mx;
        const dy = pw[1] - my;
        if (dx * dx + dy * dy < rSq) {
          return false;
        }
      }
      return true;
    };

    // Promote flagship overland capital/city corridors to railways ONLY in industrial/modern/mixed eras (`ENG-05`)
    const allowRailways =
      doc.view.eraPreset === 'steam' ||
      doc.view.eraPreset === 'modern' ||
      doc.view.eraPreset === 'mixed';
    const targetRailways = !allowRailways
      ? 0
      : roadDensity === 'dense'
        ? 3
        : roadDensity === 'standard'
          ? 2
          : 1;
    const railCandidates: Array<{ idx: number; score: number }> = [];
    for (let eIdx = 0; eIdx < mstEdges.length; eIdx += 1) {
      const edge = mstEdges[eIdx];
      if (!edge.sameLandmass) continue;
      const su = activeNodes[edge.u];
      const sv = activeNodes[edge.v];
      if (
        (su.kind === 'capital' || su.kind === 'city') &&
        (sv.kind === 'capital' || sv.kind === 'city')
      ) {
        const score = (su.importance + sv.importance) * 100 - Math.abs(edge.rawDist - 320);
        railCandidates.push({ idx: eIdx, score });
      }
    }
    railCandidates.sort((a, b) => b.score - a.score || a.idx - b.idx);
    const railwayEdgeIndices = new Set<number>(
      railCandidates.slice(0, targetRailways).map((c) => c.idx),
    );

    // Planar-clean Gabriel regional loops scaled by roadDensity (ZERO strict X-crossings!)
    const loopQuota = computeRoadLoopQuota(activeNodes.length, roadDensity);
    const maxLoopDist =
      Math.min(mesh.width, mesh.height) *
      (roadDensity === 'dense' ? 0.6 : roadDensity === 'standard' ? 0.54 : 0.46);
    const loopEdges: WorldRoadCandidate[] = [];

    if (loopQuota > 0 && activeNodes.length >= 3) {
      for (let i = 0; i < allPairs.length && loopEdges.length < loopQuota; i += 1) {
        const edge = allPairs[i];
        if (!edge.sameLandmass || edge.rawDist > maxLoopDist) continue;
        const pk = pairKey(activeNodes[edge.u].id, activeNodes[edge.v].id);
        if (selectedPairKeys.has(pk)) continue;
        if (!passesEmptyCircle(edge, 0.999)) continue;
        if (crossesAnySelectedLand(edge.u, edge.v)) continue;

        selectedPairKeys.add(pk);
        plannedChordGuard.addChord(
          activeNodes[edge.u].position,
          activeNodes[edge.v].position,
        );
        loopEdges.push(edge);
      }

      // Secondary nearby trade/cross-border links in `'dense'` when strict Gabriel pool runs short
      if (roadDensity === 'dense' && loopEdges.length < loopQuota) {
        const secondaryMaxDist = Math.min(mesh.width, mesh.height) * 0.52;
        const secondaryCandidates: Array<{ edge: WorldRoadCandidate; score: number }> = [];
        for (let i = 0; i < allPairs.length; i += 1) {
          const edge = allPairs[i];
          if (!edge.sameLandmass || edge.rawDist > secondaryMaxDist) continue;
          const pk = pairKey(activeNodes[edge.u].id, activeNodes[edge.v].id);
          if (selectedPairKeys.has(pk)) continue;
          if (!passesEmptyCircle(edge, 0.52)) continue;
          const isCrossBorder =
            activeNodes[edge.u].realmId !== activeNodes[edge.v].realmId;
          secondaryCandidates.push({
            edge,
            score: edge.rawDist * (isCrossBorder ? 0.88 : 1.0),
          });
        }
        secondaryCandidates.sort(
          (a, b) =>
            a.score - b.score ||
            a.edge.rawDist - b.edge.rawDist ||
            a.edge.u - b.edge.u ||
            a.edge.v - b.edge.v,
        );
        for (
          let i = 0;
          i < secondaryCandidates.length && loopEdges.length < loopQuota;
          i += 1
        ) {
          const { edge } = secondaryCandidates[i];
          const pk = pairKey(activeNodes[edge.u].id, activeNodes[edge.v].id);
          if (selectedPairKeys.has(pk)) continue;
          if (crossesAnySelectedLand(edge.u, edge.v)) continue;

          selectedPairKeys.add(pk);
          plannedChordGuard.addChord(
            activeNodes[edge.u].position,
            activeNodes[edge.v].position,
          );
          loopEdges.push(edge);
        }
      }
    }

    // Full-polyline segment-by-segment anti-crossing guard for procedural road network
    const routeGuard = new LandRoutePlanarGuard();
    const activeNodePositions = activeNodes.map((nd) => nd.position);

    // Materialize MST edges (guaranteed connected — sea lane or non-crossing land A*)
    for (let eIdx = 0; eIdx < mstEdges.length; eIdx += 1) {
      const edge = mstEdges[eIdx];
      const from = activeNodes[edge.u];
      const to = activeNodes[edge.v];
      const key = pairKey(from.id, to.id);
      if (routePairs.has(key)) continue;

      if (!edge.sameLandmass) {
        // Strict water-only sea lanes (`ENG-11`): never route ships over inland mountains.
        const seaPath = findTerrainPath(
          terrainForPath,
          from.position,
          to.position,
          'sea_lane',
          { allowFallback: false },
        );
        if (seaPath && seaPath.length >= 2) {
          routePairs.add(key);
          routeGuard.addRoute({
            fromId: from.id,
            toId: to.id,
            startPos: from.position,
            endPos: to.position,
            waypoints: seaPath,
            kind: 'sea_lane',
          });
          routes.push({
            id: `route_${routes.length}`,
            name: generateRouteName('sea_lane', from.name, to.name, routes.length + 1),
            kind: 'sea_lane',
            status: 'active',
            fromId: from.id,
            toId: to.id,
            waypoints: seaPath,
            source: 'generated',
          });
        }
        continue;
      }

      const wantRail = railwayEdgeIndices.has(eIdx);
      let kind: RouteEntity['kind'] = wantRail ? 'railway' : 'road';
      const pairHash = (edge.u * 73856093) ^ (edge.v * 19349663);
      let waypoints = synthesizeNonCrossingLandPath(
        terrainForPath,
        true,
        routeGuard,
        from.id,
        to.id,
        from.position,
        to.position,
        kind,
        mesh.width,
        mesh.height,
        pairHash,
        { allowWaterFallback: false, settlementPositions: activeNodePositions },
      );

      if ((!waypoints || waypoints.length < 2) && wantRail) {
        kind = 'road';
        waypoints = synthesizeNonCrossingLandPath(
          terrainForPath,
          true,
          routeGuard,
          from.id,
          to.id,
          from.position,
          to.position,
          'road',
          mesh.width,
          mesh.height,
          pairHash,
          { allowWaterFallback: false, settlementPositions: activeNodePositions },
        );
      }

      if (!waypoints || waypoints.length < 2) {
        const seaPath = findTerrainPath(
          terrainForPath,
          from.position,
          to.position,
          'sea_lane',
          { allowFallback: false },
        );
        if (seaPath && seaPath.length >= 2) {
          kind = 'sea_lane';
          waypoints = seaPath;
        }
      }

      if (!waypoints || waypoints.length < 2) {
        kind = 'road';
        waypoints = synthesizeNonCrossingLandPath(
          terrainForPath,
          true,
          routeGuard,
          from.id,
          to.id,
          from.position,
          to.position,
          'road',
          mesh.width,
          mesh.height,
          pairHash,
          { allowWaterFallback: true, settlementPositions: activeNodePositions },
        );
      }

      if (waypoints && waypoints.length >= 2) {
        routePairs.add(key);
        routeGuard.addRoute({
          fromId: from.id,
          toId: to.id,
          startPos: from.position,
          endPos: to.position,
          waypoints,
          kind,
        });
        routes.push({
          id: `route_${routes.length}`,
          name: generateRouteName(kind, from.name, to.name, routes.length + 1),
          kind,
          status: 'active',
          fromId: from.id,
          toId: to.id,
          waypoints,
          source: 'generated',
        });
      }
    }

    // Materialize planar-clean regional loops (strictly zero open-terrain polyline crossings & parallel duplicates)
    for (let i = 0; i < loopEdges.length; i += 1) {
      const edge = loopEdges[i];
      const from = activeNodes[edge.u];
      const to = activeNodes[edge.v];
      const key = pairKey(from.id, to.id);
      if (routePairs.has(key)) continue;

      const pairHash = (edge.u * 73856093) ^ (edge.v * 19349663);
      const landPath = synthesizeNonCrossingLandPath(
        terrainForPath,
        true,
        routeGuard,
        from.id,
        to.id,
        from.position,
        to.position,
        'road',
        mesh.width,
        mesh.height,
        pairHash,
        { allowWaterFallback: false, settlementPositions: activeNodePositions },
      );
      if (
        landPath &&
        landPath.length >= 2 &&
        !routeGuard.isParallelDuplicate(landPath, 'road', from.position, to.position)
      ) {
        routePairs.add(key);
        routeGuard.addRoute({
          fromId: from.id,
          toId: to.id,
          startPos: from.position,
          endPos: to.position,
          waypoints: landPath,
          kind: 'road',
        });
        routes.push({
          id: `route_${routes.length}`,
          name: generateRouteName('road', from.name, to.name, routes.length + 1),
          kind: 'road',
          status: 'active',
          fromId: from.id,
          toId: to.id,
          waypoints: landPath,
          source: 'generated',
        });
      }
    }

    // In 'modern' / 'mixed' era, connect airports via nearest-neighbor great-circle air lanes (`ENG-24`)
    if (doc.view.eraPreset === 'modern' || doc.view.eraPreset === 'mixed') {
      const airports = activeNodes.filter((s) => s.kind === 'airport');
      const airPairs: Array<{ from: SettlementEntity; to: SettlementEntity; d: number }> = [];
      for (let a = 0; a < airports.length; a += 1) {
        for (let b = a + 1; b < airports.length; b += 1) {
          const d = dist(airports[a].position, airports[b].position);
          if (d >= 120) {
            airPairs.push({ from: airports[a], to: airports[b], d });
          }
        }
      }
      airPairs.sort((x, y) => x.d - y.d);
      const airDeg = new Map<string, number>();
      const maxAir = Math.min(8, airports.length * 2);
      let addedAir = 0;
      for (let i = 0; i < airPairs.length && addedAir < maxAir; i += 1) {
        const { from, to } = airPairs[i];
        const key = pairKey(from.id, to.id);
        if (routePairs.has(key)) continue;
        if ((airDeg.get(from.id) ?? 0) >= 2 || (airDeg.get(to.id) ?? 0) >= 2) continue;
        routePairs.add(key);
        airDeg.set(from.id, (airDeg.get(from.id) ?? 0) + 1);
        airDeg.set(to.id, (airDeg.get(to.id) ?? 0) + 1);
        routes.push({
          id: `route_${routes.length}`,
          name: generateRouteName('air_lane', from.name, to.name, routes.length + 1),
          kind: 'air_lane',
          status: 'active',
          fromId: from.id,
          toId: to.id,
          waypoints: buildAirLaneArc(from.position, to.position, {
            width: mesh.width,
            height: mesh.height,
          }),
          source: 'generated',
        });
        addedAir += 1;
      }
    }

    // Connect coastal ports with density-scaled maritime shipping lanes
    const portIndices: number[] = [];
    for (let i = 0; i < activeNodes.length; i += 1) {
      if (activeNodes[i].kind === 'port') {
        portIndices.push(i);
      }
    }
    if (portIndices.length >= 2) {
      const maxSpan = Math.max(mesh.width, mesh.height);
      const maxSeaDist =
        maxSpan * (roadDensity === 'dense' ? 0.78 : roadDensity === 'standard' ? 0.68 : 0.58);
      const portPairs: Array<{ u: number; v: number; d: number; crossSea: boolean }> = [];
      for (let a = 0; a < portIndices.length; a += 1) {
        for (let b = a + 1; b < portIndices.length; b += 1) {
          const u = portIndices[a];
          const v = portIndices[b];
          const d = dist(activeNodes[u].position, activeNodes[v].position);
          if (d <= maxSeaDist) {
            const crossSea =
              nodeLandComp[u] < 0 || nodeLandComp[u] !== nodeLandComp[v];
            portPairs.push({ u, v, d, crossSea });
          }
        }
      }
      portPairs.sort(
        (a, b) =>
          Number(b.crossSea) - Number(a.crossSea) ||
          a.d - b.d ||
          a.u - b.u ||
          a.v - b.v,
      );
      const { quota: seaQuota, maxDegree: maxPortDegree } = computePortSeaLanePlan(
        portIndices.length,
        roadDensity,
      );
      const portDegree = new Map<number, number>();
      let seaLinks = 0;
      for (let i = 0; i < portPairs.length && seaLinks < seaQuota; i += 1) {
        const pp = portPairs[i];
        const from = activeNodes[pp.u];
        const to = activeNodes[pp.v];
        const key = pairKey(from.id, to.id);
        if (routePairs.has(key)) continue;
        if (
          (portDegree.get(pp.u) ?? 0) >= maxPortDegree ||
          (portDegree.get(pp.v) ?? 0) >= maxPortDegree
        ) {
          continue;
        }
        const seaPath = findTerrainPath(
          terrainForPath,
          from.position,
          to.position,
          'sea_lane',
          { allowFallback: false },
        );
        if (seaPath && seaPath.length >= 2) {
          routePairs.add(key);
          routes.push({
            id: `route_${routes.length}`,
            name: generateRouteName('sea_lane', from.name, to.name, routes.length + 1),
            kind: 'sea_lane',
            status: 'active',
            fromId: from.id,
            toId: to.id,
            waypoints: seaPath,
            source: 'generated',
          });
          portDegree.set(pp.u, (portDegree.get(pp.u) ?? 0) + 1);
          portDegree.set(pp.v, (portDegree.get(pp.v) ?? 0) + 1);
          seaLinks += 1;
        }
      }
    }
  }

  // 4. Natural geographic regions
  const regions = extractProceduralRegions(hydro, seed);

  return { settlements, routes, regions };
}

/* -------------------------------------------------------------------------- */
/* Stage 6: Labels & Immutable RenderScene Assembly                           */
/* -------------------------------------------------------------------------- */

function resolveRenderedProvinces(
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

    // Note: streetLayout is intentionally NOT normalized via deepClone here so O(1) WeakMap revision stays intact.
    // Check Contract ① wall mirror invariant inside consumers.

function buildRenderedLabels(
  doc: MapDocumentV1,
  renderedRealms: readonly RenderedRealm[],
  renderedProvinces: readonly RenderedProvince[],
): RenderedLabel[] {
  const labels: RenderedLabel[] = [];

  // Realms (highest priority, scaled slightly by territory area)
  const maxArea = renderedRealms.reduce((m, r) => Math.max(m, r.area), 1);
  for (const realm of renderedRealms) {
    if (realm.polygons.length === 0 && realm.cellIds.length === 0) continue;
    const ratio = clamp01(realm.area / maxArea);
    labels.push({
      id: `label_realm_${realm.id}`,
      entityId: realm.id,
      layer: 'realms',
      text: realm.name,
      position: [realm.labelAnchor[0], realm.labelAnchor[1]],
      priority: Math.round(90 + ratio * 10),
      fontSize: Math.round(16 + ratio * 7),
      style: 'realm',
      color: realm.borderColor,
      uppercase: true,
    });
  }

  // Secondary provinces (emerge smoothly at regional / close zoom)
  const maxProvArea = renderedProvinces.reduce((m, p) => Math.max(m, p.area), 1);
  for (const prov of renderedProvinces) {
    if (prov.polygons.length === 0) continue;
    const ratio = clamp01(prov.area / maxProvArea);
    labels.push({
      id: `label_province_${prov.id}`,
      entityId: prov.id,
      layer: 'provinces',
      text: prov.name,
      position: [prov.labelAnchor[0], prov.labelAnchor[1]],
      priority: Math.round(62 + ratio * 8),
      fontSize: Math.round((12.5 + ratio * 2.5) * 2) / 2,
      style: 'province',
      color: prov.borderColor,
    });
  }

  // Settlements
  for (const s of doc.layers.settlements) {
    const isCapital = s.kind === 'capital';
    const isCity = s.kind === 'city' || s.kind === 'airport';
    const style: RenderedLabel['style'] = isCapital
      ? 'capital'
      : isCity
        ? 'city'
        : 'town';
    const priority = isCapital
      ? 86
      : isCity
        ? 68 + s.importance * 2
        : 36 + s.importance * 5;
    const fontSize = isCapital ? 14.5 : isCity ? 12.5 : 11;

    labels.push({
      id: `label_settle_${s.id}`,
      entityId: s.id,
      layer: 'settlements',
      text: s.name,
      position: [s.position[0], s.position[1]],
      priority,
      fontSize,
      style,
    });
  }

  // Geographic regions
  for (const region of doc.layers.regions) {
    labels.push({
      id: `label_region_${region.id}`,
      entityId: region.id,
      layer: 'regions',
      text: region.name,
      position: [region.labelAnchor[0], region.labelAnchor[1]],
      priority: 54,
      fontSize: 13.5,
      style: region.kind === 'sea' ? 'water' : 'region',
      italic: true,
    });
  }

  // Annotations with visible text
  for (const ann of doc.layers.annotations) {
    if (!ann.text || ann.text.trim().length === 0) continue;
    labels.push({
      id: `label_ann_${ann.id}`,
      entityId: ann.id,
      layer: 'annotations',
      text: ann.text,
      position: [ann.position[0], ann.position[1]],
      priority: 72,
      fontSize: ann.style?.fontSize ?? 12,
      style: 'annotation',
      color: ann.style?.color,
    });
  }

  labels.sort((a, b) => b.priority - a.priority);
  return labels;
}

/* -------------------------------------------------------------------------- */
/* Public Engine Core Functions: buildRenderScene & generateDocument          */
/* -------------------------------------------------------------------------- */

function extractBoundaryAnchorsFromDoc(
  doc: MapDocumentV1,
): BoundaryAnchor[] | undefined {
  const atlasExt = doc.extensions?.['wms.atlas'];
  if (!atlasExt || !Array.isArray(atlasExt.boundaryAnchors)) {
    return undefined;
  }
  const VALID_EDGES = new Set(['north', 'south', 'east', 'west']);
  const VALID_KINDS = new Set(['road', 'railway', 'sea_lane', 'air_lane', 'river', 'coastline']);
  const anchors: BoundaryAnchor[] = [];
  for (const item of atlasExt.boundaryAnchors) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Partial<BoundaryAnchor>;
    if (
      typeof rec.id !== 'string' ||
      typeof rec.edge !== 'string' ||
      !VALID_EDGES.has(rec.edge) ||
      typeof rec.edgeOffset !== 'number' ||
      !Number.isFinite(rec.edgeOffset) ||
      !Array.isArray(rec.position) ||
      rec.position.length !== 2 ||
      !Number.isFinite(rec.position[0]) ||
      !Number.isFinite(rec.position[1]) ||
      typeof rec.angleRad !== 'number' ||
      !Number.isFinite(rec.angleRad) ||
      typeof rec.kind !== 'string' ||
      !VALID_KINDS.has(rec.kind) ||
      typeof rec.label !== 'string'
    ) {
      continue;
    }
    const anchor: BoundaryAnchor = {
      id: rec.id,
      edge: rec.edge,
      edgeOffset: rec.edgeOffset,
      position: [rec.position[0], rec.position[1]],
      angleRad: rec.angleRad,
      kind: rec.kind,
      label: rec.label,
    };
    if (rec.targetName !== undefined) anchor.targetName = rec.targetName;
    if (rec.parentRouteId !== undefined) anchor.parentRouteId = rec.parentRouteId;
    if (rec.parentEntityId !== undefined) anchor.parentEntityId = rec.parentEntityId;
    anchors.push(anchor);
  }
  return anchors.length > 0 ? anchors : undefined;
}

function extractCustomGeographyFromDoc(
  doc: MapDocumentV1,
): CustomGeographyExtension | undefined {
  const raw = doc.extensions?.[CUSTOM_GEOGRAPHY_EXTENSION_KEY];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const rec = raw as Record<string, unknown>;
  const rivers: CustomRiverEntity[] = [];
  if (Array.isArray(rec.rivers)) {
    for (const item of rec.rivers) {
      if (!item || typeof item !== 'object') continue;
      const r = item as Partial<CustomRiverEntity>;
      if (typeof r.id !== 'string' || !Array.isArray(r.points) || r.points.length < 2) {
        continue;
      }
      const pts: Vec2[] = [];
      for (const pt of r.points) {
        if (
          Array.isArray(pt) &&
          pt.length >= 2 &&
          Number.isFinite(pt[0]) &&
          Number.isFinite(pt[1])
        ) {
          pts.push([pt[0], pt[1]]);
        }
      }
      if (pts.length < 2) continue;
      const entity: CustomRiverEntity = { id: r.id, points: pts };
      if (typeof r.name === 'string' && r.name.trim().length > 0) entity.name = r.name;
      if (typeof r.width === 'number' && Number.isFinite(r.width) && r.width > 0) {
        entity.width = r.width;
      }
      if (r.source === 'generated' || r.source === 'edited' || r.source === 'manual') {
        entity.source = r.source;
      }
      rivers.push(entity);
    }
  }

  const lakes: CustomLakeEntity[] = [];
  if (Array.isArray(rec.lakes)) {
    for (const item of rec.lakes) {
      if (!item || typeof item !== 'object') continue;
      const l = item as Partial<CustomLakeEntity>;
      if (typeof l.id !== 'string' || !Array.isArray(l.polygon) || l.polygon.length < 3) {
        continue;
      }
      const poly: Vec2[] = [];
      for (const pt of l.polygon) {
        if (
          Array.isArray(pt) &&
          pt.length >= 2 &&
          Number.isFinite(pt[0]) &&
          Number.isFinite(pt[1])
        ) {
          poly.push([pt[0], pt[1]]);
        }
      }
      if (poly.length < 3) continue;
      const entity: CustomLakeEntity = { id: l.id, polygon: poly };
      if (typeof l.name === 'string' && l.name.trim().length > 0) entity.name = l.name;
      if (l.source === 'generated' || l.source === 'edited' || l.source === 'manual') {
        entity.source = l.source;
      }
      lakes.push(entity);
    }
  }

  const hasSculptedTerrain = rec.hasSculptedTerrain === true;
  if (rivers.length === 0 && lakes.length === 0 && !hasSculptedTerrain) {
    return undefined;
  }

  return {
    ...(rivers.length > 0 ? { rivers } : {}),
    ...(lakes.length > 0 ? { lakes } : {}),
    ...(hasSculptedTerrain ? { hasSculptedTerrain: true } : {}),
  };
}

function fingerprintCustomGeography(
  geo: CustomGeographyExtension | undefined,
): string {
  if (!geo) return '';
  return JSON.stringify({
    s: geo.hasSculptedTerrain === true ? 1 : 0,
    r: geo.rivers ?? [],
    l: geo.lakes ?? [],
  });
}

function buildRenderedCustomRivers(
  customRivers: readonly CustomRiverEntity[],
  width: number,
  height: number,
  existingIds: ReadonlySet<string>,
): RenderedRiver[] {
  const out: RenderedRiver[] = [];
  for (let i = 0; i < customRivers.length; i += 1) {
    const cr = customRivers[i];
    if (existingIds.has(cr.id) || cr.points.length < 2) continue;
    const pts =
      cr.points.length >= 3
        ? chaikinSmoothOpen(cr.points, 1, width, height)
        : cr.points.map((p): Vec2 => [p[0], p[1]]);
    const baseW = clamp(cr.width ?? 2.4, 0.8, 12);
    const widths: number[] = new Array(pts.length);
    for (let k = 0; k < pts.length; k += 1) {
      const t = pts.length > 1 ? k / (pts.length - 1) : 0.5;
      widths[k] = Math.round(clamp(baseW * (0.68 + 0.52 * t), 0.8, 14) * 100) / 100;
    }
    const rendered: RenderedRiver = {
      id: cr.id,
      points: pts,
      widths,
      flow: Math.max(15, Math.round(baseW * 28)),
    };
    if (cr.name !== undefined) rendered.name = cr.name;
    out.push(rendered);
  }
  return out;
}

function buildRenderedCustomLakes(
  customLakes: readonly CustomLakeEntity[],
  width: number,
  height: number,
  existingIds: ReadonlySet<string>,
): RenderedCoastline[] {
  const out: RenderedCoastline[] = [];
  for (let i = 0; i < customLakes.length; i += 1) {
    const cl = customLakes[i];
    if (existingIds.has(cl.id) || cl.polygon.length < 3) continue;
    const open = stripClosingDuplicate(cl.polygon);
    if (open.length < 3) continue;
    const ring =
      open.length < 24
        ? chaikinSmoothClosed(open, 1, width, height)
        : closeRing(open);
    if (ring.length < 4) continue;
    const area = polygonArea(ring);
    if (area <= 1) continue;
    out.push({
      id: cl.id,
      points: ring,
      isLake: true,
      isIsland: false,
      area,
      bbox: computeBBox(ring),
    });
  }
  return out;
}

/**
 * Pure function building a complete headless `RenderScene` from any valid `MapDocumentV1`.
 * Does NOT mutate `doc`. Uses internal dirty-stage caches for fast incremental rebuilds.
 */
export function buildRenderScene(
  doc: MapDocumentV1,
  options?: BuildRenderSceneOptions,
): RenderScene {
  const skipHydrology = options?.skipHydrology === true;
  const skipDocMemo = skipHydrology || options?.skipDocMemo === true;
  const activeZLayerId = doc.view.activeZLayerId ?? 'surface';

  // O(1) WeakMap memoization for unchanged immutable docs (`ENG-14`, >=200x speedup!)
  if (!skipDocMemo) {
    const byLayer = renderSceneDocCache.get(doc);
    const memo = byLayer?.get(activeZLayerId);
    if (memo) {
      return memo;
    }
  }

  const hydro = getOrBuildHydrologyStage(doc, options);
  const { mesh } = hydro;
  const { seed, params } = doc.generator;
  const safeTemplate = normalizeContinentTemplate(params.template);

  const cellOvSig = fingerprintCellOverrides(doc.overrides.cells);
  const elevOvSig = fingerprintElevationOverrides(doc.overrides.cells);
  const baseHydroPrefix = `${seed}|${mesh.width}|${mesh.height}|${mesh.cellCount}|${safeTemplate}|${params.roughness.toFixed(6)}|${params.seaLevel.toFixed(6)}|${params.moisture.toFixed(6)}|none`;
  const hydroPrefix = `${seed}|${mesh.width}|${mesh.height}|${mesh.cellCount}|${safeTemplate}|${params.roughness.toFixed(6)}|${params.seaLevel.toFixed(6)}|${params.moisture.toFixed(6)}|${cellOvSig}${skipHydrology ? '|fast' : ''}`;
  const realmElevPrefix = `${seed}|${mesh.width}|${mesh.height}|${mesh.cellCount}|${safeTemplate}|${params.roughness.toFixed(6)}|${params.seaLevel.toFixed(6)}|${params.moisture.toFixed(6)}|${elevOvSig}${skipHydrology ? '|fast' : ''}`;

  // Anchor procedural realms to un-overridden base hydrology so local terrain brush edits
  // never trigger distant political border reshuffles across untouched regions of the map.
  let procRealms: ProceduralRealmStageData;
  if (doc.layers.realms.length === 0 || params.realmCount === 0) {
    procRealms = {
      cellRealmIdx: new Int32Array(mesh.cellCount).fill(-1),
      capitalCells: new Int32Array(0),
      actualCount: 0,
    };
  } else {
    const baseHydro =
      cellOvSig === 'none' && !skipHydrology
        ? hydro
        : getOrBuildHydrologyStage(
            {
              ...doc,
              overrides: {
                format: 'engine-delta/v1',
                cells: {},
                realmCells: {},
              },
            },
            { skipHydrology: false },
          );
    procRealms = getOrBuildProceduralRealms(
      baseHydro,
      seed,
      params.realmCount,
      baseHydroPrefix,
    );
  }

  const hasBackdropFlag = doc.view.backdrop ? 1 : 0;
  // Realm borders depend on elevation (land/sea mask), never on biome-only overrides like farmland
  const resolvedKey = `${realmElevPrefix}|bd=${hasBackdropFlag}|rc=${params.realmCount}|${fingerprintRealmState(doc.overrides.realmCells, doc.layers.realms)}`;
  let resolved = skipHydrology ? undefined : resolvedRealmCache.get(resolvedKey);
  if (!resolved) {
    resolved = resolveRenderedRealms(doc, hydro, procRealms);
    if (!skipHydrology) {
      resolvedRealmCache.set(resolvedKey, resolved);
    }
  }
  const { cellRealmIds, renderedRealms } = resolved;

  const n = mesh.cellCount;
  const renderedProvinces = resolveRenderedProvinces(doc, renderedRealms);
  const streetLayoutsByLayer = resolveAllStreetLayoutsByLayer(doc);
  const streetLayout = resolveStreetLayoutForLayer(doc, activeZLayerId);
  const labels = buildRenderedLabels(doc, renderedRealms, renderedProvinces);
  const boundaryAnchors = extractBoundaryAnchorsFromDoc(doc);
  const customGeo = extractCustomGeographyFromDoc(doc);
  const customGeoSig = fingerprintCustomGeography(customGeo);
  const isStreetMode = Boolean(streetLayout);

  // Share immutable heavy geometry/cell arrays across unchanged geography/political revisions
  // (cuts 50-step undo heap delta dramatically by eliminating 50x duplicate cell arrays!)
  const hydroPayloadKey = `${hydroPrefix}|sl=${isStreetMode ? 1 : 0}|cg=${customGeoSig}`;
  let hydroPayload = skipHydrology ? undefined : hydroScenePayloadCache.get(hydroPayloadKey);
  if (!hydroPayload) {
    const cellsBase: RenderedBiomeCell[] = new Array(n);
    for (let i = 0; i < n; i++) {
      const cell: RenderedBiomeCell = {
        cellId: i,
        polygon: mesh.cellPolygons[i],
        center: mesh.cellCenters[i],
        elevation: hydro.elevation[i],
        moisture: hydro.moisture[i],
        temperature: hydro.temperature[i],
        isLand: hydro.isLand[i] === 1,
        isLake: hydro.isLake[i] === 1,
        biome: hydro.biomes[i],
        realmId: null,
      };
      const depthNorm = hydro.waterDepthNormalized[i];
      if (depthNorm >= 0) {
        cell.waterDepthNormalized = depthNorm;
        cell.waterDepthMeters = hydro.waterDepthMeters[i];
        cell.bathymetryZone = hydro.bathymetryZones[i];
      }
      cellsBase[i] = cell;
    }

    // Rasterize custom/sculpted lakes onto `cellsBase` so A* pathfinding routes around them (`ENG-06`)
    if (!isStreetMode && customGeo?.lakes && customGeo.lakes.length > 0) {
      const customLakeBBoxes = customGeo.lakes.map((l) => computeBBox(l.polygon));
      for (let i = 0; i < n; i += 1) {
        if (cellsBase[i].isLake) continue;
        const cx = cellsBase[i].center[0];
        const cy = cellsBase[i].center[1];
        for (let lk = 0; lk < customGeo.lakes.length; lk += 1) {
          const bb = customLakeBBoxes[lk];
          if (cx < bb[0] || cx > bb[2] || cy < bb[1] || cy > bb[3]) continue;
          if (pointInPolygon([cx, cy], customGeo.lakes[lk].polygon)) {
            cellsBase[i] = {
              ...cellsBase[i],
              isLand: false,
              isLake: true,
              biome: 'lake',
            };
            break;
          }
        }
      }
    }

    const proceduralRivers: RenderedRiver[] = isStreetMode
      ? []
      : hydro.rivers.map((r) => ({
          ...r,
          points: r.points.map((p) => [p[0], p[1]] as Vec2),
          widths: [...r.widths],
        }));
    // Hide world-scale lakes behind city street layouts (`ENG-32`)
    const proceduralLakes: RenderedCoastline[] = isStreetMode
      ? []
      : hydro.lakes.map((c) => ({
          ...c,
          points: c.points.map((p) => [p[0], p[1]] as Vec2),
          bbox: [...c.bbox] as [number, number, number, number],
        }));

    const mergedRivers: RenderedRiver[] =
      !isStreetMode && customGeo?.rivers && customGeo.rivers.length > 0
        ? [
            ...proceduralRivers,
            ...buildRenderedCustomRivers(
              customGeo.rivers,
              mesh.width,
              mesh.height,
              new Set(proceduralRivers.map((r) => r.id)),
            ),
          ]
        : proceduralRivers;

    const mergedLakes: RenderedCoastline[] =
      !isStreetMode && customGeo?.lakes && customGeo.lakes.length > 0
        ? [
            ...proceduralLakes,
            ...buildRenderedCustomLakes(
              customGeo.lakes,
              mesh.width,
              mesh.height,
              new Set(proceduralLakes.map((l) => l.id)),
            ),
          ]
        : proceduralLakes;

    const elevationContours: ElevationContourLevel[] = isStreetMode
      ? []
      : hydro.elevationContours.map((lvl) => ({
          elevationMeters: lvl.elevationMeters,
          normalizedElevation: lvl.normalizedElevation,
          isIndex: lvl.isIndex,
          polylines: lvl.polylines.map((line) =>
            line.map((pt) => [pt[0], pt[1]] as Vec2),
          ),
          labelAnchors: lvl.labelAnchors.map((a) => ({
            position: [a.position[0], a.position[1]] as Vec2,
            angle: a.angle,
            text: a.text,
          })),
          ...(lvl.downhillHachures
            ? {
                downhillHachures: lvl.downhillHachures.map((h) => ({
                  position: [h.position[0], h.position[1]] as Vec2,
                  downhillAngle: h.downhillAngle,
                })),
              }
            : {}),
        }));

    hydroPayload = {
      cellsBase,
      landmasses: hydro.landmasses.map((c) => ({
        ...c,
        points: c.points.map((p) => [p[0], p[1]] as Vec2),
        bbox: [...c.bbox] as [number, number, number, number],
      })),
      lakes: mergedLakes,
      shallowWaterPolygons: hydro.shallowWaterPolygons.map((ring) =>
        ring.map((p) => [p[0], p[1]] as Vec2),
      ),
      rivers: mergedRivers,
      featureSymbols: isStreetMode
        ? []
        : hydro.featureSymbols.map((f) => ({
            ...f,
            position: [f.position[0], f.position[1]] as Vec2,
          })),
      bathymetry: isStreetMode
        ? {
            maxDepthMeters: 0,
            zoneThresholds: [],
            contourSegments: [],
          }
        : {
            maxDepthMeters: hydro.bathymetry.maxDepthMeters,
            zoneThresholds: [...hydro.bathymetry.zoneThresholds],
            contourSegments: hydro.bathymetry.contourSegments?.map((lvl) => {
              const polyLvl = lvl as BathymetryContourLevel & { polylines?: Vec2[][] };
              const copied: BathymetryContourLevel & { polylines?: Vec2[][] } = {
                level: lvl.level,
                depthMeters: lvl.depthMeters,
                segments: lvl.segments.map(
                  ([a, b]) =>
                    [
                      [a[0], a[1]],
                      [b[0], b[1]],
                    ] as [Vec2, Vec2],
                ),
              };
              if (polyLvl.polylines) {
                copied.polylines = polyLvl.polylines.map((line) =>
                  line.map((p) => [p[0], p[1]] as Vec2),
                );
              }
              return copied;
            }),
          },
      elevationContours,
    };
    if (!skipHydrology) {
      hydroScenePayloadCache.set(hydroPayloadKey, hydroPayload);
    }
  }

  const realmPayloadKey = `${hydroPayloadKey}|rk=${resolvedKey}`;
  let realmPayload = skipHydrology ? undefined : realmScenePayloadCache.get(realmPayloadKey);
  if (!realmPayload) {
    const cellsWithRealms: RenderedBiomeCell[] = new Array(n);
    const cellsBase = hydroPayload.cellsBase;
    for (let i = 0; i < n; i += 1) {
      const rid = cellRealmIds[i];
      cellsWithRealms[i] = rid === null ? cellsBase[i] : { ...cellsBase[i], realmId: rid };
    }
    const realmsShared: RenderedRealm[] = renderedRealms.map((r) => ({
      ...r,
      labelAnchor: [r.labelAnchor[0], r.labelAnchor[1]] as Vec2,
      polygons: r.polygons,
      borderSegments: r.borderSegments,
      cellIds: r.cellIds,
    }));
    realmPayload = {
      cells: cellsWithRealms,
      realms: realmsShared,
    };
    if (!skipHydrology) {
      realmScenePayloadCache.set(realmPayloadKey, realmPayload);
    }
  }

  sceneRevisionCounter += 1;

  const provinceSig = fingerprintProvinceState(doc.layers.provinces);
  const politicalKey = `${resolvedKey}|${provinceSig}`;

  // O(1) WeakMap revision key eliminates synchronous 2MB+ `JSON.stringify(streetLayout)` (`ENG-14`)
  const geoBaseKey = customGeoSig ? `${hydroPrefix}|cg=${customGeoSig}` : hydroPrefix;
  let streetRevKey = '';
  if (streetLayout || streetLayoutsByLayer) {
    const primaryRev = getStreetLayoutRevision(streetLayout);
    let layerRevSig = '';
    if (streetLayoutsByLayer) {
      const layerIds = Object.keys(streetLayoutsByLayer).sort();
      for (let i = 0; i < layerIds.length; i += 1) {
        const lid = layerIds[i];
        layerRevSig += `${lid}:${getStreetLayoutRevision(streetLayoutsByLayer[lid])},`;
      }
    }
    streetRevKey = `|z=${activeZLayerId}|sl=${primaryRev}|sbl=${layerRevSig}`;
  }
  const geographyRevision = resolveStageRevision(
    geoRevisionCache,
    digestFingerprint(`${geoBaseKey}${streetRevKey}`),
    () => {
      geoRevisionCounter += 1;
      return geoRevisionCounter;
    },
  );
  const politicalRevision = resolveStageRevision(
    politicalRevisionCache,
    digestFingerprint(politicalKey),
    () => {
      politicalRevisionCounter += 1;
      return politicalRevisionCounter;
    },
  );
  const entityRevision = resolveStageRevision(
    entityRevisionCache,
    digestFingerprint(
      `${politicalKey}|${fingerprintEntityLayers(doc)}|z=${activeZLayerId}|ba=${boundaryAnchors ? boundaryAnchors.length : 0}`,
    ),
    () => {
      entityRevisionCounter += 1;
      return entityRevisionCounter;
    },
  );

  const scene: RenderScene = {
    width: mesh.width,
    height: mesh.height,
    seed,
    seaLevel: hydro.seaLevel,
    revision: sceneRevisionCounter,
    geographyRevision,
    politicalRevision,
    entityRevision,
    mesh,
    cells: realmPayload.cells as RenderedBiomeCell[],
    landmasses: hydroPayload.landmasses as RenderedCoastline[],
    lakes: hydroPayload.lakes as RenderedCoastline[],
    shallowWaterPolygons: hydroPayload.shallowWaterPolygons as Vec2[][],
    rivers: hydroPayload.rivers as RenderedRiver[],
    featureSymbols: hydroPayload.featureSymbols as RenderedFeatureSymbol[],
    realms: realmPayload.realms as RenderedRealm[],
    provinces: renderedProvinces,
    regions: doc.layers.regions,
    settlements: doc.layers.settlements,
    routes: doc.layers.routes,
    annotations: doc.layers.annotations,
    labels,
    bathymetry: hydroPayload.bathymetry,
    elevationContours: hydroPayload.elevationContours as ElevationContourLevel[],
    hasSculptedTerrain: Boolean(customGeo?.hasSculptedTerrain),
    activeZLayerId,
  };

  if (boundaryAnchors !== undefined) {
    scene.boundaryAnchors = boundaryAnchors;
  }
  if (streetLayout !== undefined) {
    scene.streetLayout = streetLayout;
  }
  if (streetLayoutsByLayer !== undefined) {
    scene.streetLayoutsByLayer = streetLayoutsByLayer;
  }

  if (!skipDocMemo) {
    let byLayer = renderSceneDocCache.get(doc);
    if (!byLayer) {
      byLayer = new Map<string, RenderScene>();
      renderSceneDocCache.set(doc, byLayer);
    }
    byLayer.set(activeZLayerId, scene);
  }

  return scene;
}

/**
 * Classifies fertile lowland cells near major settlements (capitals, cities, towns) into
 * natural `'farmland'` patches during procedural generation, keeping elevation & realms intact.
 */
function applyProceduralSettlementFarmland(
  doc: MapDocumentV1,
  hydro: HydrologyStageData,
  settlements: readonly SettlementEntity[],
): void {
  if (hydro.landCellCount === 0 || settlements.length === 0) return;
  const { mesh, isLand, isLake, elevation, temperature, moisture, biomes, flux, seaLevel } = hydro;
  const scaleFactor = Math.sqrt((mesh.width * mesh.height) / (1600 * 1000));
  const farmSeedHashes = cyrb128(`${doc.generator.seed}::farmland::belts`);

  for (let sIdx = 0; sIdx < settlements.length; sIdx += 1) {
    const s = settlements[sIdx];
    if (s.status === 'ruined') continue;
    if (s.kind !== 'capital' && s.kind !== 'city' && s.kind !== 'town') continue;

    const maxHops = s.kind === 'capital' ? 4 : s.kind === 'city' ? 3 : 2;
    const radius =
      (s.kind === 'capital' ? 76 : s.kind === 'city' ? 56 : 40) * scaleFactor;
    const radiusSq = radius * radius;
    const originCell = mesh.findCell(s.position[0], s.position[1]);
    if (originCell < 0) continue;

    const visited = new Map<number, number>([[originCell, 0]]);
    const bfs: number[] = [originCell];
    let head = 0;

    while (head < bfs.length) {
      const u = bfs[head++];
      const hop = visited.get(u) ?? 0;

      if (isLand[u] === 1 && isLake[u] === 0) {
        const aboveSea =
          seaLevel < 0.99 ? Math.max(0, (elevation[u] - seaLevel) / (1 - seaLevel)) : 0;
        const baseBiome = biomes[u];
        if (
          aboveSea < 0.3 &&
          temperature[u] >= 0.3 &&
          temperature[u] <= 0.8 &&
          moisture[u] >= 0.3 &&
          moisture[u] <= 0.78 &&
          (baseBiome === 'grassland' ||
            baseBiome === 'temperate_forest' ||
            baseBiome === 'savanna')
        ) {
          const d2 = distSq(mesh.cellCenters[u], s.position);
          if (d2 <= radiusSq) {
            const distRatio = Math.sqrt(d2) / Math.max(1, radius);
            const riverBonus = flux[u] >= 5 ? 0.25 : 0;
            const threshold = clamp(0.84 - distRatio * 0.38 + riverBonus, 0.35, 0.95);
            if (cellHashUnit(farmSeedHashes, u, 1) < threshold) {
              const key = String(u);
              const existing = doc.overrides.cells[key];
              doc.overrides.cells[key] = existing
                ? { ...existing, biome: 'farmland' }
                : { biome: 'farmland' };
            }
          }
        }
      }

      if (hop >= maxHops) continue;
      const nbs = mesh.cellNeighbors[u];
      for (let j = 0; j < nbs.length; j += 1) {
        const nb = nbs[j];
        if (!visited.has(nb) && isLand[nb] === 1) {
          visited.set(nb, hop + 1);
          bfs.push(nb);
        }
      }
    }
  }
}

/**
 * Deterministically generates a full, validated `MapDocumentV1` from `seed` and optional `params`.
 * Same `(seed, params, options)` always produces 100% identical output.
 */
export function generateDocument(
  seed: string,
  params?: Partial<GeneratorParams>,
  options?: { title?: string; themeId?: ThemeId; eraPreset?: EraPresetId },
): MapDocumentV1 {
  const normalizedSeed = seed.trim().length > 0 ? seed.trim() : 'avalon-42';
  const defaultParams = createDefaultGeneratorParams();
  const normalizedTemplate = normalizeContinentTemplate(
    params?.template ?? defaultParams.template,
  );
  const isBlankOcean = normalizedTemplate === 'blank-ocean';
  const normalizedRoadDensity: RoadDensityTier =
    params?.roadDensity &&
    (ALL_ROAD_DENSITY_TIERS as readonly string[]).includes(params.roadDensity)
      ? params.roadDensity
      : (defaultParams.roadDensity ?? 'standard');
  const mergedParams: GeneratorParams = {
    template: normalizedTemplate,
    cellCount: clamp(
      Math.round(params?.cellCount ?? defaultParams.cellCount),
      16,
      50_000,
    ),
    seaLevel: clamp01(params?.seaLevel ?? defaultParams.seaLevel),
    roughness: clamp01(params?.roughness ?? defaultParams.roughness),
    moisture: clamp01(params?.moisture ?? defaultParams.moisture),
    realmCount: isBlankOcean
      ? 0
      : clamp(Math.round(params?.realmCount ?? defaultParams.realmCount), 0, 32),
    settlementDensity: isBlankOcean
      ? 0
      : clamp01(params?.settlementDensity ?? defaultParams.settlementDensity),
    roadDensity: normalizedRoadDensity,
  };

  const coordinateSystem = createDefaultCoordinateSystem();
  const titleRng = createPrng(normalizedSeed).fork('names').fork('world');
  const title =
    options?.title && options.title.trim().length > 0
      ? options.title.trim()
      : generateWorldTitle(titleRng);

  // Deterministic document ID derived from seed hash
  const idRng = createPrng(normalizedSeed).fork('meta');
  const idHash = Math.floor(idRng.next() * 0xffffffff)
    .toString(16)
    .padStart(8, '0');

  const doc: MapDocumentV1 = {
    format: DOCUMENT_FORMAT,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    meta: {
      id: `map_${idHash}`,
      title,
      description: '',
      author: '',
      tags: [mergedParams.template],
      license: 'CC-BY-4.0',
      createdAt: DEFAULT_TIMESTAMP,
      updatedAt: DEFAULT_TIMESTAMP,
      appVersion: '0.1.0',
    },
    coordinateSystem,
    generator: {
      engine: 'wms-core',
      engineVersion: '1.0.0',
      seed: normalizedSeed,
      params: mergedParams,
    },
    overrides: createEmptyOverrides(),
    view: {
      themeId: options?.themeId ?? 'parchment-fantasy',
      layerVisibility: createDefaultLayerVisibility(),
      viewport: {
        center: [coordinateSystem.width / 2, coordinateSystem.height / 2],
        zoom: 1,
      },
      ...(options?.eraPreset ? { eraPreset: options.eraPreset } : {}),
    },
    layers: {
      regions: [],
      realms: [],
      settlements: [],
      routes: [],
      annotations: [],
    },
    timeline: {
      base: {
        id: 'base',
        label: '初版世界',
        createdAt: DEFAULT_TIMESTAMP,
        parentSnapshotId: null,
        state: {
          overrides: createEmptyOverrides(),
          layers: {
            regions: [],
            realms: [],
            settlements: [],
            routes: [],
            annotations: [],
          },
        },
      },
      snapshots: [],
      activeSnapshotId: 'base',
      eventLog: [],
    },
    assets: {},
    extensionsUsed: [],
    extensions: {},
  };

  // Run Stages 1-3 (cached) & Stage 4 procedural realms
  const hydro = getOrBuildHydrologyStage(doc);
  const { mesh } = hydro;
  const hydroPrefix = `${normalizedSeed}|${mesh.width}|${mesh.height}|${mesh.cellCount}|${mergedParams.template}|${mergedParams.roughness.toFixed(6)}|${mergedParams.seaLevel.toFixed(6)}|${mergedParams.moisture.toFixed(6)}|none`;
  const procRealms = getOrBuildProceduralRealms(
    hydro,
    normalizedSeed,
    mergedParams.realmCount,
    hydroPrefix,
  );

  // Materialize procedural RealmEntity objects
  const realmTypes: readonly RealmType[] = [
    'empire',
    'kingdom',
    'republic',
    'federation',
    'kingdom',
    'city_state',
    'order',
    'guild',
  ];
  const realmRng = createPrng(normalizedSeed).fork('states').fork('meta');
  const realmNameRng = createPrng(normalizedSeed).fork('names').fork('realms');
  const usedRealmNames = new Set<string>();

  for (let r = 0; r < procRealms.actualCount; r++) {
    const capCell = procRealms.capitalCells[r];
    const type = realmTypes[r % realmTypes.length];
    const color = REALM_COLOR_PALETTE[r % REALM_COLOR_PALETTE.length];
    const borderColor = darkenHexColor(color, 0.65);
    const name = generateRealmName(realmNameRng, type, r, usedRealmNames);
    const anchor: Vec2 = [mesh.points[capCell * 2], mesh.points[capCell * 2 + 1]];
    void realmRng.next();

    doc.layers.realms.push({
      id: `realm_${r}`,
      name,
      type,
      color,
      borderColor,
      capitalId: null,
      labelAnchor: anchor,
      source: 'generated',
    });
  }

  // Resolve cell -> realmId mapping and stitched polygons
  const { cellRealmIds, renderedRealms } = resolveRenderedRealms(
    doc,
    hydro,
    procRealms,
  );

  // Materialize smoothed realm polygons & interior label anchors into doc.layers.realms
  const renderedMap = new Map<string, RenderedRealm>();
  for (const rr of renderedRealms) {
    renderedMap.set(rr.id, rr);
  }
  for (const realm of doc.layers.realms) {
    const rr = renderedMap.get(realm.id);
    if (rr) {
      realm.labelAnchor = [rr.labelAnchor[0], rr.labelAnchor[1]];
      const geom = polygonsToRealmGeometry(rr.polygons);
      if (geom) {
        realm.geometry = geom;
      }
    }
  }

  // Stage 5: Settlements, Routes, Regions & Agricultural Farmland Belts
  const civ = generateProceduralCivilization(doc, hydro, procRealms, cellRealmIds);
  doc.layers.settlements = civ.settlements;
  doc.layers.routes = civ.routes;
  doc.layers.regions = civ.regions;

  if (!isBlankOcean) {
    applyProceduralSettlementFarmland(doc, hydro, civ.settlements);
  }

  // Snapshot base state into timeline.base for one-click reset to chapter 0
  doc.timeline.base.state = {
    overrides: deepClone(doc.overrides),
    layers: deepClone(doc.layers),
  };

  return doc;
}

/* -------------------------------------------------------------------------- */
/* Phase 8: Hover Terrain Sampler & Distance-Field Natural Geography Sculptor */
/* -------------------------------------------------------------------------- */

const BIOME_LABELS_ZH: Record<BiomeId, string> = {
  ocean: '深海',
  shallow_sea: '浅海',
  lake: '内陆湖泊',
  tundra: '寒带冻原',
  snow: '雪峰冰原',
  taiga: '高山针叶林',
  temperate_forest: '温带森林',
  grassland: '温带草原',
  desert: '沙漠戈壁',
  savanna: '稀树草原',
  tropical_forest: '热带雨林',
  wetland: '沼泽湿地',
  mountain: '山地丘陵',
  farmland: '沃野农田',
};

const BATHYMETRY_ZONE_LABELS_ZH: Record<BathymetryZone, string> = {
  shoal: '滨海浅滩',
  shelf: '大陆架',
  slope: '大陆坡',
  basin: '深海盆地',
  trench: '海沟深渊',
};

function formatThousandsInt(value: number): string {
  return Math.round(Math.abs(value))
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/**
 * Samples terrain elevation/water depth, biome, bathymetry zone, and localized Chinese readout
 * at logical world coordinate `(x, y)` in O(1) amortized time via `scene.mesh.findCell`.
 */
export function sampleTerrainAtPoint(
  scene: RenderScene,
  x: number,
  y: number,
): TerrainPointSample | null {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const cellId = scene.mesh.findCell(x, y);
  if (cellId < 0 || cellId >= scene.cells.length) return null;
  const cell = scene.cells[cellId];

  // Check if pointer sits inside a custom hand-drawn or sculpted lake polygon
  let inLake = cell.isLake || cell.biome === 'lake';
  if (!inLake && scene.lakes.length > 0) {
    const pt: Vec2 = [x, y];
    for (let i = 0; i < scene.lakes.length; i += 1) {
      const lk = scene.lakes[i];
      const [x0, y0, x1, y1] = lk.bbox;
      if (x < x0 || x > x1 || y < y0 || y > y1) continue;
      if (pointInPolygon(pt, lk.points)) {
        inLake = true;
        break;
      }
    }
  }

  if (inLake) {
    return {
      isLand: false,
      isLake: true,
      elevationMeters: 0,
      waterDepthMeters: 0,
      biome: 'lake',
      biomeLabelZh: BIOME_LABELS_ZH.lake,
      summaryZh: '内陆湖泊',
    };
  }

  if (!cell.isLand) {
    const depthNorm =
      cell.waterDepthNormalized ??
      clamp01((scene.seaLevel - cell.elevation) / Math.max(scene.seaLevel, 0.05));
    const classified =
      cell.bathymetryZone !== undefined && cell.waterDepthMeters !== undefined
        ? { zone: cell.bathymetryZone, depthMeters: cell.waterDepthMeters }
        : classifyBathymetry(depthNorm);
    const biomeLabelZh = BIOME_LABELS_ZH[cell.biome] ?? '海洋';
    const zoneLabelZh = BATHYMETRY_ZONE_LABELS_ZH[classified.zone] ?? biomeLabelZh;
    return {
      isLand: false,
      isLake: false,
      elevationMeters: 0,
      waterDepthMeters: classified.depthMeters,
      biome: cell.biome,
      bathymetryZone: classified.zone,
      biomeLabelZh,
      summaryZh: `水深 -${formatThousandsInt(classified.depthMeters)} m · ${zoneLabelZh}`,
    };
  }

  const elevationMeters = normalizedElevationToMeters(cell.elevation, scene.seaLevel);
  const biomeLabelZh = BIOME_LABELS_ZH[cell.biome] ?? '陆地';
  return {
    isLand: true,
    isLake: false,
    elevationMeters,
    waterDepthMeters: 0,
    biome: cell.biome,
    biomeLabelZh,
    summaryZh: `海拔 +${formatThousandsInt(elevationMeters)} m · ${biomeLabelZh}`,
  };
}

export type SculptElevationAnchorKind =
  | 'mountain'
  | 'peak'
  | 'plateau'
  | 'hill'
  | 'basin'
  | 'valley'
  | 'sea'
  | 'continent';

export interface SculptElevationAnchor {
  name?: string;
  position: Vec2;
  radius: number;
  kind: SculptElevationAnchorKind;
  intensity?: number; // 0..1
}

export interface SculptBiomeZone {
  name?: string;
  position: Vec2;
  radius: number;
  biome: BiomeId;
  polygon?: Vec2[];
}

export interface GeographySculptMacroSlope {
  /** Positive = 西高东低 (west higher sloping down eastward); negative = 东高西低. */
  westToEast?: number; // -1..1
  /** Positive = 北高南低 (north higher sloping down southward); negative = 南高北低. */
  northToSouth?: number; // -1..1
  /** Positive = 中央隆起 (center higher sloping down outward). */
  centerUplift?: number; // -1..1
  /** When true, depresses the outer coastal perimeter smoothly below seaLevel (四周环海). */
  coastalRing?: boolean;
}

export interface GeographySculptInput {
  baseLandFill?: boolean;
  macroSlope?: GeographySculptMacroSlope;
  elevationAnchors?: SculptElevationAnchor[];
  biomeZones?: SculptBiomeZone[];
  rivers?: Array<{ name?: string; points: Vec2[]; width?: number }>;
  /**
   * Optional river midpoint/corridor seed anchors (e.g. from worldbook entries).
   * When `!skipSyntheticRivers`, traced strictly downhill via Priority-Flood steepest-descent
   * over the sculpted Voronoi elevation field (NEVER climbing uphill across mountains).
   */
  riverSeedAnchors?: Array<{ name?: string; position: Vec2 }>;
  /**
   * When true (e.g. sculpting over an imported artwork backdrop), skips synthetic river tracing
   * from `riverSeedAnchors` so user artwork is never painted over by generated river paths.
   */
  skipSyntheticRivers?: boolean;
  lakes?: Array<{ name?: string; polygon: Vec2[] }>;
  scaleOverride?: { units: MapScaleUnit; unitsPerLogicalUnit: number };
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
function traceDownhillRiversFromElevation(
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

export interface GeographySculptResult {
  document: MapDocumentV1;
  scene: RenderScene;
  modifiedCells: number;
  riversAdded: number;
  lakesAdded: number;
}

function nextCustomGeoId(prefix: string, used: Set<string>): string {
  let idx = 1;
  while (used.has(`${prefix}_${idx}`)) idx += 1;
  const id = `${prefix}_${idx}`;
  used.add(id);
  return id;
}

/**
 * Pure immutable natural geography sculptor using smooth distance-field Gaussian relief
 * over Voronoi cells (`doc.overrides.cells`) and custom rivers/lakes (`doc.extensions['wms.geography']`).
 *
 * CRITICAL GUARANTEE: NEVER overwrites or deletes existing `doc.layers.realms`, `provinces`,
 * `settlements`, `routes`, `regions`, or `annotations`!
 */
export function sculptGeographyFromFeatures(
  doc: MapDocumentV1,
  scene: RenderScene,
  input: GeographySculptInput,
): GeographySculptResult {
  const nextDoc = deepClone(doc);
  const mesh = scene.mesh;
  const n = mesh.cellCount;
  const width = mesh.width;
  const height = mesh.height;
  const seaLevel = clamp01(nextDoc.generator.params.seaLevel);

  const bounds = nextDoc.view.backdrop?.bounds ?? [0, 0, width, height];
  const bx0 = bounds[0];
  const by0 = bounds[1];
  const bw = Math.max(1, bounds[2] - bounds[0]);
  const bh = Math.max(1, bounds[3] - bounds[1]);

  const reliefNoise = createSimplex2D(
    createPrng(nextDoc.generator.seed).fork('sculpt-relief'),
  );

  const origElev = new Float64Array(n);
  const targetElev = new Float64Array(n);
  const touched = new Uint8Array(n);

  for (let i = 0; i < n; i += 1) {
    const e = scene.cells[i]?.elevation ?? Math.max(0.05, seaLevel - 0.14);
    origElev[i] = e;
    targetElev[i] = e;
  }

  // 1. Optional continental base land fill (lifts interior above seaLevel while tapering edges into sea)
  if (input.baseLandFill === true) {
    const coastalMargin = input.macroSlope?.coastalRing ? 0.14 : 0.08;
    for (let i = 0; i < n; i += 1) {
      const x = mesh.points[i * 2];
      const y = mesh.points[i * 2 + 1];
      const nx = (x - bx0) / bw;
      const ny = (y - by0) / bh;
      const nVal = fbm2D(reliefNoise, nx * 3.8 + 2.1, ny * 3.8 - 1.4, { octaves: 3 });

      if (nx < -0.02 || nx > 1.02 || ny < -0.02 || ny > 1.02) {
        targetElev[i] = clamp01(Math.min(targetElev[i], seaLevel - 0.14));
        touched[i] = 1;
        continue;
      }

      const edgeDist = Math.min(nx, 1 - nx, ny, 1 - ny);
      const edgeTaper = clamp01((edgeDist + nVal * 0.035) / Math.max(0.02, coastalMargin));
      const smoothEdge = edgeTaper * edgeTaper * (3 - 2 * edgeTaper);
      const landTarget = seaLevel + 0.095 + nVal * 0.055;
      const seaTarget = Math.max(0.06, seaLevel - 0.16 + nVal * 0.03);
      targetElev[i] = clamp01(seaTarget + (landTarget - seaTarget) * smoothEdge);
      touched[i] = 1;
    }
  }

  const anchors = input.elevationAnchors ?? [];

  // Helper applying a list of elevation anchors with smooth Gaussian / super-Gaussian falloff
  const applyAnchorGroup = (group: readonly SculptElevationAnchor[]): void => {
    for (let aIdx = 0; aIdx < group.length; aIdx += 1) {
      const anchor = group[aIdx];
      if (
        !anchor ||
        !Array.isArray(anchor.position) ||
        !Number.isFinite(anchor.position[0]) ||
        !Number.isFinite(anchor.position[1])
      ) {
        continue;
      }
      const [ax, ay] = anchor.position;
      const r = Math.max(18, Number.isFinite(anchor.radius) ? anchor.radius : 120);
      const intensity = clamp(anchor.intensity ?? 0.78, 0.05, 1.0);
      const sigma = r * 0.56;
      const invTwoSigmaSq = 1 / (2 * sigma * sigma);
      const cutoff = r * 2.35;
      const cutoffSq = cutoff * cutoff;

      for (let i = 0; i < n; i += 1) {
        const dx = mesh.points[i * 2] - ax;
        const dy = mesh.points[i * 2 + 1] - ay;
        const d2 = dx * dx + dy * dy;
        if (d2 > cutoffSq) continue;

        const d = Math.sqrt(d2);
        const nx = (mesh.points[i * 2] - bx0) / bw;
        const ny = (mesh.points[i * 2 + 1] - by0) / bh;
        const nVal = fbm2D(reliefNoise, nx * 5.2 + aIdx * 3.7, ny * 5.2 - aIdx * 2.3, {
          octaves: 3,
        });
        const organicD = Math.max(0, d * (1 + 0.16 * nVal));

        // Smooth cubic fade to zero at cutoff radius
        const fadeT = clamp01(1 - d / cutoff);
        const fade = fadeT * fadeT * (3 - 2 * fadeT);
        const gaussian = Math.exp(-(organicD * organicD) * invTwoSigmaSq) * fade;
        if (gaussian < 1e-4) continue;

        const cur = targetElev[i];
        let next = cur;

        switch (anchor.kind) {
          case 'continent': {
            const desired = seaLevel + (0.11 + 0.1 * intensity + nVal * 0.04) * Math.min(1, gaussian * 1.45);
            next = cur < desired ? cur + (desired - cur) * Math.min(1, gaussian * 1.35) : cur + 0.04 * intensity * gaussian;
            break;
          }
          case 'sea': {
            const seaFloor = Math.max(0.03, seaLevel - (0.28 + 0.14 * intensity));
            const pull = Math.min(1, gaussian * 1.45);
            const depressed = cur - (cur - seaFloor) * pull - 0.12 * intensity * gaussian;
            next = Math.min(cur, depressed);
            break;
          }
          case 'peak': {
            const lift = (0.48 * intensity + 0.04 * nVal) * gaussian;
            const floorPeak = seaLevel + 0.44 * intensity * gaussian;
            next = Math.max(cur + lift, floorPeak);
            break;
          }
          case 'mountain': {
            const lift = (0.38 * intensity + 0.035 * nVal) * gaussian;
            const floorMtn = seaLevel + 0.34 * intensity * gaussian;
            next = Math.max(cur + lift, floorMtn);
            break;
          }
          case 'plateau': {
            const u = organicD / Math.max(12, r * 0.78);
            const flatTop = Math.exp(-(u * u * u)) * fade;
            const desired = seaLevel + (0.24 + 0.14 * intensity + nVal * 0.025) * flatTop;
            next = Math.max(cur, cur + (desired - cur) * Math.min(1, flatTop * 1.35));
            break;
          }
          case 'hill': {
            const lift = (0.19 * intensity + 0.02 * nVal) * gaussian;
            const floorHill = seaLevel + 0.16 * intensity * gaussian;
            next = Math.max(cur + lift, floorHill);
            break;
          }
          case 'basin': {
            const drop = 0.18 * intensity * gaussian;
            next = cur >= seaLevel ? Math.max(seaLevel + 0.024, cur - drop) : cur - drop * 0.4;
            break;
          }
          case 'valley': {
            const drop = 0.14 * intensity * gaussian;
            next = cur >= seaLevel ? Math.max(seaLevel + 0.018, cur - drop) : cur - drop * 0.3;
            break;
          }
        }

        targetElev[i] = clamp01(next);
        touched[i] = 1;
      }
    }
  };

  // Compute smooth suppression mask for explicit basins, valleys, seas, and low-relief biomes
  // (desert / wetland / tundra / grassland / farmland / savanna) so `macroSlope.centerUplift`
  // and stacked continent anchors NEVER turn deserts/basins/swamps into 2,500m alpine volcanoes!
  const LOW_RELIEF_BIOMES = new Set<BiomeId>([
    'desert',
    'wetland',
    'tundra',
    'grassland',
    'farmland',
    'savanna',
  ]);
  const lowReliefSuppression = new Float32Array(n);
  const mountainDominance = new Float32Array(n);
  const inputBiomeZones = input.biomeZones ?? [];

  for (let aIdx = 0; aIdx < anchors.length; aIdx += 1) {
    const anchor = anchors[aIdx];
    if (!anchor || !Array.isArray(anchor.position)) continue;
    const isLowAnchor =
      anchor.kind === 'basin' || anchor.kind === 'valley' || anchor.kind === 'sea';
    const isHighAnchor = anchor.kind === 'mountain' || anchor.kind === 'peak';
    if (!isLowAnchor && !isHighAnchor) continue;
    const [ax, ay] = anchor.position;
    const r = Math.max(18, Number.isFinite(anchor.radius) ? anchor.radius : 120);
    const cutoff = r * 1.65;
    const cutoffSq = cutoff * cutoff;
    const sigma = r * 0.72;
    const invTwoSigmaSq = 1 / (2 * sigma * sigma);
    for (let i = 0; i < n; i += 1) {
      const dx = mesh.points[i * 2] - ax;
      const dy = mesh.points[i * 2 + 1] - ay;
      const d2 = dx * dx + dy * dy;
      if (d2 > cutoffSq) continue;
      const w = Math.exp(-d2 * invTwoSigmaSq);
      if (isLowAnchor && w > lowReliefSuppression[i]) {
        lowReliefSuppression[i] = w;
      }
      if (isHighAnchor && w > mountainDominance[i]) {
        mountainDominance[i] = w;
      }
    }
  }
  for (let zIdx = 0; zIdx < inputBiomeZones.length; zIdx += 1) {
    const zone = inputBiomeZones[zIdx];
    if (!zone || !LOW_RELIEF_BIOMES.has(zone.biome)) continue;
    const [zx, zy] = zone.position;
    const r = Math.max(18, Number.isFinite(zone.radius) ? zone.radius : 95);
    const cutoff = r * 1.55;
    const cutoffSq = cutoff * cutoff;
    const sigma = r * 0.8;
    const invTwoSigmaSq = 1 / (2 * sigma * sigma);
    for (let i = 0; i < n; i += 1) {
      const dx = mesh.points[i * 2] - zx;
      const dy = mesh.points[i * 2 + 1] - zy;
      const d2 = dx * dx + dy * dy;
      if (d2 > cutoffSq) continue;
      const w = Math.exp(-d2 * invTwoSigmaSq);
      if (w > lowReliefSuppression[i]) {
        lowReliefSuppression[i] = w;
      }
    }
  }

  // Order: 2. Continents -> 3. Macro slope -> 4. Seas -> 5. Highlands/Mountains -> 6. Basins/Valleys
  applyAnchorGroup(anchors.filter((a) => a.kind === 'continent'));

  if (input.macroSlope) {
    const w2e = clamp(input.macroSlope.westToEast ?? 0, -1, 1);
    const n2s = clamp(input.macroSlope.northToSouth ?? 0, -1, 1);
    const centerUp = clamp(input.macroSlope.centerUplift ?? 0, -1, 1);
    const coastalRing = input.macroSlope.coastalRing === true;
    const hasSlope =
      Math.abs(w2e) > 1e-4 ||
      Math.abs(n2s) > 1e-4 ||
      Math.abs(centerUp) > 1e-4 ||
      coastalRing;

    if (hasSlope) {
      for (let i = 0; i < n; i += 1) {
        const nx = clamp01((mesh.points[i * 2] - bx0) / bw);
        const ny = clamp01((mesh.points[i * 2 + 1] - by0) / bh);
        const rx = (nx - 0.5) * 2;
        const ry = (ny - 0.5) * 2;
        const radial = Math.min(1.42, Math.hypot(rx, ry));

        let delta = 0;
        // Sign convention: westToEast > 0 => 西高东低; northToSouth > 0 => 北高南低
        if (Math.abs(w2e) > 1e-4) {
          delta += (0.5 - nx) * w2e * 0.22;
        }
        if (Math.abs(n2s) > 1e-4) {
          delta += (0.5 - ny) * n2s * 0.22;
        }
        if (Math.abs(centerUp) > 1e-4) {
          const upliftRaw = (0.55 - radial * 0.65) * centerUp * 0.24;
          // Suppress positive centerUplift around explicit basin/valley/sea/desert/wetland/tundra/plains
          const upliftFactor =
            upliftRaw > 0 ? Math.max(0, 1 - lowReliefSuppression[i] * 1.15) : 1;
          delta += upliftRaw * upliftFactor;
        }
        if (coastalRing && radial > 0.78) {
          const rimT = clamp01((radial - 0.78) / 0.34);
          delta -= rimT * rimT * 0.34;
        }

        if (Math.abs(delta) > 1e-4) {
          // Gently keep existing ocean from accidentally rising above seaLevel solely from mild slope
          const cur = targetElev[i];
          let next = cur + delta;
          if (!input.baseLandFill && cur < seaLevel && delta > 0 && next >= seaLevel) {
            next = seaLevel - 0.015;
          }
          targetElev[i] = clamp01(next);
          touched[i] = 1;
        }
      }
    }
  }

  applyAnchorGroup(anchors.filter((a) => a.kind === 'sea'));
  applyAnchorGroup(
    anchors.filter(
      (a) =>
        a.kind === 'plateau' ||
        a.kind === 'hill' ||
        a.kind === 'mountain' ||
        a.kind === 'peak',
    ),
  );
  applyAnchorGroup(anchors.filter((a) => a.kind === 'basin' || a.kind === 'valley'));

  // Gently keep explicit desert/wetland/tundra/plains/farmland/basin zones at realistic lowland relief (~100–450m)
  // unless an explicit mountain/peak anchor strongly dominates right on top of the cell.
  const lowReliefCapMin = metersToNormalizedElevation(180, seaLevel);
  const lowReliefCapMax = metersToNormalizedElevation(430, seaLevel);
  for (let i = 0; i < n; i += 1) {
    const supp = lowReliefSuppression[i];
    if (supp < 0.25 || targetElev[i] < seaLevel) continue;
    if (mountainDominance[i] > 0.48) continue;
    const capElev = lowReliefCapMax - (lowReliefCapMax - lowReliefCapMin) * clamp01(supp * 0.55);
    if (targetElev[i] > capElev) {
      const blend = clamp01((supp - 0.2) * 1.25) * (1 - mountainDominance[i]);
      targetElev[i] = clamp01(targetElev[i] + (capElev - targetElev[i]) * blend);
      touched[i] = 1;
    }
  }

  // Commit sculpted elevation overrides and sync `targetElev` to exact 4-decimal committed values
  let modifiedCells = 0;
  for (let i = 0; i < n; i += 1) {
    if (touched[i] === 0 && Math.abs(targetElev[i] - origElev[i]) <= 1e-4) continue;
    const key = String(i);
    const rounded = Math.round(clamp01(targetElev[i]) * 10000) / 10000;
    targetElev[i] = rounded;
    const prev = nextDoc.overrides.cells[key];
    const nextOv: CellOverride = prev ? { ...prev, elevation: rounded } : { elevation: rounded };
    delete nextOv.elevationDelta;
    nextDoc.overrides.cells[key] = nextOv;
    modifiedCells += 1;
  }

  // 7. Apply biome zones STRICTLY onto land cells (never paint desert/forest/farmland over ocean!)
  const biomeZones = input.biomeZones ?? [];
  const biomeTouched = new Uint8Array(n);
  for (let zIdx = 0; zIdx < biomeZones.length; zIdx += 1) {
    const zone = biomeZones[zIdx];
    if (!zone || !zone.biome) continue;
    const isWaterBiome =
      zone.biome === 'ocean' || zone.biome === 'shallow_sea' || zone.biome === 'lake';
    if (isWaterBiome) continue;

    const hasPoly = Array.isArray(zone.polygon) && zone.polygon.length >= 3;
    const polyBBox = hasPoly ? computeBBox(zone.polygon!) : null;
    const r = Math.max(16, Number.isFinite(zone.radius) ? zone.radius : 95);
    const maxR = r * 1.22;
    const maxRSq = maxR * maxR;
    const [zx, zy] = zone.position;

    for (let i = 0; i < n; i += 1) {
      // Strictly land only!
      if (targetElev[i] < seaLevel) continue;
      const cx = mesh.points[i * 2];
      const cy = mesh.points[i * 2 + 1];

      let inside = false;
      if (hasPoly && polyBBox) {
        if (
          cx >= polyBBox[0] &&
          cx <= polyBBox[2] &&
          cy >= polyBBox[1] &&
          cy <= polyBBox[3] &&
          pointInPolygon([cx, cy], zone.polygon!)
        ) {
          inside = true;
        }
      } else {
        const dx = cx - zx;
        const dy = cy - zy;
        const d2 = dx * dx + dy * dy;
        if (d2 <= maxRSq) {
          const nVal = fbm2D(
            reliefNoise,
            ((cx - bx0) / bw) * 6.0 + zIdx * 2.9,
            ((cy - by0) / bh) * 6.0 - zIdx * 1.7,
            { octaves: 2 },
          );
          const effR = r * (1 + 0.16 * nVal);
          if (d2 <= effR * effR) {
            inside = true;
          }
        }
      }

      if (!inside) continue;
      const key = String(i);
      const prev = nextDoc.overrides.cells[key];
      nextDoc.overrides.cells[key] = prev
        ? { ...prev, biome: zone.biome }
        : { biome: zone.biome };
      if (touched[i] === 0 && biomeTouched[i] === 0) {
        biomeTouched[i] = 1;
        modifiedCells += 1;
      }
    }
  }

  // 8. Merge custom rivers & lakes into doc.extensions['wms.geography'] and mark hasSculptedTerrain
  const existingGeo = extractCustomGeographyFromDoc(nextDoc);
  const mergedRivers: CustomRiverEntity[] = existingGeo?.rivers
    ? deepClone(existingGeo.rivers)
    : [];
  const mergedLakes: CustomLakeEntity[] = existingGeo?.lakes
    ? deepClone(existingGeo.lakes)
    : [];
  const usedRiverIds = new Set(mergedRivers.map((r) => r.id));
  const usedLakeIds = new Set(mergedLakes.map((l) => l.id));

  let riversAdded = 0;
  if (input.rivers) {
    for (let i = 0; i < input.rivers.length; i += 1) {
      const rv = input.rivers[i];
      if (!rv || !Array.isArray(rv.points)) continue;
      const pts: Vec2[] = [];
      for (const pt of rv.points) {
        if (
          Array.isArray(pt) &&
          pt.length >= 2 &&
          Number.isFinite(pt[0]) &&
          Number.isFinite(pt[1])
        ) {
          const prev = pts[pts.length - 1];
          if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) > 1e-4) {
            pts.push([pt[0], pt[1]]);
          }
        }
      }
      if (pts.length < 2) continue;
      const entity: CustomRiverEntity = {
        id: nextCustomGeoId('custom_river', usedRiverIds),
        points: pts,
        source: 'manual',
      };
      if (rv.name && rv.name.trim().length > 0) entity.name = rv.name.trim();
      if (rv.width !== undefined && Number.isFinite(rv.width) && rv.width > 0) {
        entity.width = rv.width;
      }
      mergedRivers.push(entity);
      riversAdded += 1;
    }
  }

  let lakesAdded = 0;
  if (input.lakes) {
    for (let i = 0; i < input.lakes.length; i += 1) {
      const lk = input.lakes[i];
      if (!lk || !Array.isArray(lk.polygon)) continue;
      const pts: Vec2[] = [];
      for (const pt of lk.polygon) {
        if (
          Array.isArray(pt) &&
          pt.length >= 2 &&
          Number.isFinite(pt[0]) &&
          Number.isFinite(pt[1])
        ) {
          const prev = pts[pts.length - 1];
          if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) > 1e-4) {
            pts.push([pt[0], pt[1]]);
          }
        }
      }
      const closed = closeRing(pts);
      if (closed.length < 4 || polygonArea(closed) <= 1) continue;
      const entity: CustomLakeEntity = {
        id: nextCustomGeoId('custom_lake', usedLakeIds),
        polygon: closed,
        source: 'manual',
      };
      if (lk.name && lk.name.trim().length > 0) entity.name = lk.name.trim();
      mergedLakes.push(entity);
      lakesAdded += 1;
    }
  }

  // 8b. Trace true steepest-descent downhill rivers from `riverSeedAnchors` unless skipped (e.g. backdrop artwork)
  if (
    input.skipSyntheticRivers !== true &&
    input.riverSeedAnchors &&
    input.riverSeedAnchors.length > 0
  ) {
    const traced = traceDownhillRiversFromElevation(
      mesh,
      targetElev,
      seaLevel,
      input.riverSeedAnchors,
      mergedLakes.map((lk) => lk.polygon),
    );
    for (let i = 0; i < traced.carvedCells.length; i += 1) {
      const cid = traced.carvedCells[i];
      const key = String(cid);
      const rounded = Math.round(clamp01(targetElev[cid]) * 10000) / 10000;
      const prev = nextDoc.overrides.cells[key];
      const nextOv: CellOverride = prev ? { ...prev, elevation: rounded } : { elevation: rounded };
      delete nextOv.elevationDelta;
      nextDoc.overrides.cells[key] = nextOv;
      if (touched[cid] === 0) {
        touched[cid] = 1;
        modifiedCells += 1;
      }
    }
    for (let i = 0; i < traced.rivers.length; i += 1) {
      const rv = traced.rivers[i];
      const entity: CustomRiverEntity = {
        id: nextCustomGeoId('custom_river', usedRiverIds),
        points: rv.points,
        width: rv.width,
        source: 'manual',
      };
      if (rv.name) entity.name = rv.name;
      mergedRivers.push(entity);
      riversAdded += 1;
    }
  }

  const nextGeoExt: CustomGeographyExtension = {
    ...(mergedRivers.length > 0 ? { rivers: mergedRivers } : {}),
    ...(mergedLakes.length > 0 ? { lakes: mergedLakes } : {}),
    hasSculptedTerrain: true,
  };
  nextDoc.extensions = {
    ...nextDoc.extensions,
    [CUSTOM_GEOGRAPHY_EXTENSION_KEY]: nextGeoExt as Record<string, unknown>,
  };
  if (!nextDoc.extensionsUsed.includes(CUSTOM_GEOGRAPHY_EXTENSION_KEY)) {
    nextDoc.extensionsUsed = [...nextDoc.extensionsUsed, CUSTOM_GEOGRAPHY_EXTENSION_KEY].sort(
      (a, b) => a.localeCompare(b),
    );
  }

  // 9. Optional scale override
  if (
    input.scaleOverride &&
    Number.isFinite(input.scaleOverride.unitsPerLogicalUnit) &&
    input.scaleOverride.unitsPerLogicalUnit > 0
  ) {
    nextDoc.coordinateSystem.scale = {
      units: input.scaleOverride.units,
      unitsPerLogicalUnit: Math.max(1e-6, input.scaleOverride.unitsPerLogicalUnit),
    };
  }

  nextDoc.meta.updatedAt = new Date().toISOString();
  const nextScene = buildRenderScene(nextDoc);

  return {
    document: nextDoc,
    scene: nextScene,
    modifiedCells,
    riversAdded,
    lakesAdded,
  };
}

/**
 * Helper exported for mutations needing live terrain access (e.g. route autoPath).
 */
export function getPathfindingTerrainForDocument(
  doc: MapDocumentV1,
): PathfindingTerrain {
  const hydro = getOrBuildHydrologyStage(doc);
  return {
    mesh: hydro.mesh,
    elevation: hydro.elevation,
    isLand: hydro.isLand,
    isLake: hydro.isLake,
    isShallow: hydro.isShallow,
    biomes: hydro.biomes,
    seaLevel: hydro.seaLevel,
  };
}

/**
 * Helper exported for verifying ring cleanliness if needed.
 */
export function getCoastlineVertexCount(ring: readonly Vec2[]): number {
  return stripClosingDuplicate(ring).length;
}
