/**
 * World Map Studio — Delaunay Marching-Triangles Elevation Contours, Downhill Hachures, Bathymetry & Terrain Sampling
 *
 * Pure TypeScript, zero DOM / React dependencies, 100% deterministic.
 */

import Delaunator from 'delaunator';
import type {
  BathymetryContourLevel,
  BathymetryZone,
  ElevationContourLevel,
  MeshData,
  RenderScene,
  RenderedBathymetry,
  TerrainPointSample,
} from '../../schema/engine-contract';
import type { BiomeId, Vec2 } from '../../schema/types';
import {
  chaikinSmoothClosed,
  chaikinSmoothOpen,
  clamp,
  clamp01,
  dist,
  distSq,
  pointInPolygon,
} from '../geometry';

export const BATHYMETRY_ZONE_THRESHOLDS: readonly number[] = [
  0.14,
  0.34,
  0.58,
  0.82,
];

const BATHYMETRY_CONTOUR_DEPTHS: readonly number[] = [180, 600, 2800, 5500];

export const ELEVATION_CONTOUR_LEVELS_METERS: readonly number[] = [
  50,
  120,
  200,
  300,
  420,
  560,
  720,
  900,
  1150,
  1450,
  1800,
  2200,
  2650,
  3150,
  3700,
];

const ELEVATION_CONTOUR_INDEX_METERS = new Set<number>([300, 900, 1800, 2650, 3700]);

const ELEVATION_MAX_METERS = 4200;

const ELEVATION_CURVE_EXPONENT = 1.28;

/**
 * Maps normalized land elevation `[seaLevel .. 1]` to realistic meters `[0 .. 4,200 m]`
 * with rich plain/foothill vertical resolution (`rel^1.28 * 4200`) while preserving
 * `>= 3200m` alpine cordillera peaks.
 */
export function normalizedElevationToMeters(
  elevation: number,
  seaLevel: number,
): number {
  if (seaLevel >= 0.99 || elevation <= seaLevel) return 0;
  const rel = clamp01((elevation - seaLevel) / (1 - seaLevel));
  return Math.round(Math.pow(rel, ELEVATION_CURVE_EXPONENT) * ELEVATION_MAX_METERS);
}

export function metersToNormalizedElevation(meters: number, seaLevel: number): number {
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

function computeLocalElevationGradientVector(
  mesh: MeshData,
  elevation: Float64Array,
  pos: Vec2,
): [number, number] | null {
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
        return [gx, gy];
      }
    }
  }
  return null;
}

function computeLocalDownhillAngle(
  mesh: MeshData,
  elevation: Float64Array,
  pos: Vec2,
  tangentAngle: number,
): number | null {
  const grad = computeLocalElevationGradientVector(mesh, elevation, pos);
  if (grad) {
    return Math.atan2(-grad[1], -grad[0]);
  }

  const centerCell = mesh.findCell(pos[0], pos[1]);
  if (centerCell < 0 || centerCell >= mesh.cellCount) return null;

  // Fallback ONLY when local plane fit is flat/degenerate: probe contour normals against Voronoi elevations
  const avgCellSpacing = Math.sqrt((mesh.width * mesh.height) / Math.max(100, mesh.cellCount));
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

function stitchDirectedContourSegments(
  rawSegs: ReadonlyArray<{ from: Vec2; to: Vec2; fromKey: string; toKey: string }>,
  width: number,
  height: number,
  smoothPasses = 1,
  minArcLen = 24,
): Array<{ pts: Vec2[]; closed: boolean }> {
  if (!rawSegs || rawSegs.length === 0) return [];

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

  const out: Array<{ pts: Vec2[]; closed: boolean }> = [];

  const pushChain = (pts: Vec2[], closed: boolean): void => {
    if (closed && pts.length >= 4) {
      if (polylineArcLength(pts) >= minArcLen) {
        const smoothed =
          smoothPasses > 0 ? chaikinSmoothClosed(pts, smoothPasses, width, height) : pts;
        if (smoothed.length >= 4) {
          out.push({ pts: smoothed, closed: true });
        }
      }
    } else if (!closed && pts.length >= 3) {
      if (polylineArcLength(pts) >= minArcLen) {
        const smoothed =
          smoothPasses > 0 ? chaikinSmoothOpen(pts, smoothPasses, width, height) : pts;
        if (smoothed.length >= 3) {
          out.push({ pts: smoothed, closed: false });
        }
      }
    }
  };

  // Pass 1: Trace open boundary-to-boundary chains first (vertices with inDegree === 0)
  for (let i = 0; i < allEdges.length; i += 1) {
    const edge = allEdges[i];
    if (edge.used) continue;
    if ((inDegree.get(edge.fromKey) ?? 0) !== 0) continue;
    const { pts, closed } = traceChain(edge);
    pushChain(pts, closed);
  }

  // Pass 2: Trace remaining closed loops (and any residual branches)
  for (let i = 0; i < allEdges.length; i += 1) {
    const edge = allEdges[i];
    if (edge.used) continue;
    const { pts, closed } = traceChain(edge);
    pushChain(pts, closed);
  }

  return out;
}

function stitchAndSmoothElevationContours(
  buckets: ReadonlyArray<ReadonlyArray<{ from: Vec2; to: Vec2; fromKey: string; toKey: string }>>,
  thresholds: readonly number[],
  width: number,
  height: number,
  mesh?: MeshData,
  elevation?: Float64Array,
  isLand?: Uint8Array,
  seaLevel?: number,
): ElevationContourLevel[] {
  const levels: ElevationContourLevel[] = [];

  const sampleTerrainMeters = (px: number, py: number): number => {
    if (!mesh || !elevation) return 0;
    const cx = clamp(px, 1, width - 1);
    const cy = clamp(py, 1, height - 1);
    const cid = mesh.findCell(cx, cy);
    if (cid < 0 || cid >= mesh.cellCount) return 0;
    if (isLand && isLand[cid] === 0) return 0;
    const sl = seaLevel ?? 0;
    return normalizedElevationToMeters(elevation[cid], sl);
  };

  const isStrictlyDownhillAngle = (pos: Vec2, angle: number): boolean => {
    if (!Number.isFinite(angle)) return false;
    const dx = Math.cos(angle);
    const dy = Math.sin(angle);
    for (const step of [10, 16]) {
      const ePlus = sampleTerrainMeters(pos[0] + dx * step, pos[1] + dy * step);
      const eMinus = sampleTerrainMeters(pos[0] - dx * step, pos[1] - dy * step);
      if (ePlus > eMinus) return false;
      if (ePlus < eMinus) return true;
    }
    return false;
  };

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

    // 1-pass Chaikin smoothing on Delaunay-interpolated contours yields crisp, smooth curves
    // without corner-cutting drift between steep neighboring contour levels.
    const stitched = stitchDirectedContourSegments(rawSegs, width, height, 1, 28);
    const polylines: Vec2[][] = stitched.map((c) => c.pts);
    const polylineIsClosed: boolean[] = stitched.map((c) => c.closed);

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

    // Compute downhill hachure ticks (`示坡线`) on every index contour >= 300m using oriented
    // Delaunay contour normal + closed-loop inside/outside peak check ([RG-P1-4]) +
    // smooth gradient dot-product + strict discrete terrain probe verification (100% strictly downhill)
    const downhillHachures: Array<{ position: Vec2; downhillAngle: number }> = [];
    if (isIndex && elevationMeters >= 300 && polylines.length > 0 && mesh && elevation) {
      const minTickGapSq = 28 * 28;
      const minLabelClearanceSq = 20 * 20;
      const maxLevelTicks = 220;
      const placedTicks: Vec2[] = [];

      const classifyClosedLoopAsPeak = (ring: readonly Vec2[]): boolean => {
        // 1. Sample signed area in screen Y-down coordinates: Delaunay CW contours have signedArea > 0 around peaks
        let signedArea2 = 0;
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        const len = ring.length;
        for (let k = 0; k < len - 1; k += 1) {
          const a = ring[k];
          const b = ring[k + 1];
          signedArea2 += a[0] * b[1] - b[0] * a[1];
          if (a[0] < minX) minX = a[0];
          if (a[0] > maxX) maxX = a[0];
          if (a[1] < minY) minY = a[1];
          if (a[1] > maxY) maxY = a[1];
        }
        // 2. Verify directly against interior Voronoi cells (handles any Chaikin winding edge case)
        let insideHigher = 0;
        let insideLower = 0;
        for (let i = 0; i < mesh.cellCount; i += 1) {
          const cx = mesh.points[i * 2];
          const cy = mesh.points[i * 2 + 1];
          if (cx < minX || cx > maxX || cy < minY || cy > maxY) continue;
          if (!pointInPolygon([cx, cy], ring)) continue;
          if (elevation[i] >= normalizedElevation) insideHigher += 1;
          else insideLower += 1;
        }
        if (insideHigher !== insideLower) {
          return insideHigher > insideLower;
        }
        return signedArea2 >= 0;
      };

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
        const isClosedPeak = isClosed ? classifyClosedLoopAsPeak(line) : false;
        const tickCount = clamp(Math.floor(totalLen / 62), isClosed ? 3 : 2, 18);
        const edgeMargin = isClosed ? 0 : Math.min(24, totalLen * 0.14);
        const span = Math.max(10, totalLen - edgeMargin * 2);

        for (let t = 0; t < tickCount && downhillHachures.length < maxLevelTicks; t += 1) {
          const frac = (t + 0.5) / tickCount;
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

          // Analytical downhill normal of CW-oriented Delaunay contour is tangentAngle - PI/2.
          // Verify strictly against closed-polygon inside/outside normal ([RG-P1-4]),
          // smooth local elevation gradient dot product, AND discrete step=10/16 terrain probes.
          const analyticalNormal = tangentAngle - Math.PI * 0.5;
          const oppNormal = tangentAngle + Math.PI * 0.5;
          const localGradVec = computeLocalElevationGradientVector(mesh, elevation, pos);
          const localGrad = localGradVec
            ? Math.atan2(-localGradVec[1], -localGradVec[0])
            : computeLocalDownhillAngle(mesh, elevation, pos, tangentAngle);

          const passesAllDownhillGuards = (ang: number): boolean => {
            if (!Number.isFinite(ang)) return false;
            const hx = Math.cos(ang);
            const hy = Math.sin(ang);
            // 1. Closed-loop inside/outside guard ([RG-P1-4]): peak ticks MUST point outward, depression ticks inward
            if (isClosed) {
              const probeIn: Vec2 = [pos[0] + hx * 3.5, pos[1] + hy * 3.5];
              const pointsInside = pointInPolygon(probeIn, line);
              if (isClosedPeak && pointsInside) return false;
              if (!isClosedPeak && !pointsInside) return false;
            }
            // 2. Smooth weighted plane gradient guard (dot(grad, hachureVec) < 0)
            if (localGradVec) {
              const dot = localGradVec[0] * hx + localGradVec[1] * hy;
              if (dot >= -1e-9) return false;
            }
            // 3. Discrete terrain-field step probe guard (matches contract verifier)
            return isStrictlyDownhillAngle(pos, ang);
          };

          let downhillAngle: number | null = null;
          const candidates: number[] = [analyticalNormal];
          if (localGrad !== null && Number.isFinite(localGrad)) {
            candidates.push(localGrad);
          }
          candidates.push(oppNormal);

          for (let c = 0; c < candidates.length; c += 1) {
            if (passesAllDownhillGuards(candidates[c])) {
              downhillAngle = candidates[c];
              break;
            }
          }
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
      ...(isIndex && elevationMeters >= 300 ? { downhillHachures } : {}),
    });
  }

  return levels;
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

export interface BathymetryAndContoursResult {
  waterDepthNormalized: Float64Array;
  waterDepthMeters: Int32Array;
  bathymetryZones: Array<BathymetryZone | undefined>;
  bathymetry: RenderedBathymetry;
  elevationContours: ElevationContourLevel[];
}

export function buildBathymetryAndContours(
  mesh: MeshData,
  width: number,
  height: number,
  elevation: Float64Array,
  isLand: Uint8Array,
  isOcean: Uint8Array,
  seaLevel: number,
  landCellCount: number,
  skipHydrology: boolean,
): BathymetryAndContoursResult {
  const n = mesh.cellCount;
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

  // True Delaunay Marching Triangles linear interpolation extracts BOTH smooth ocean bathymetry
  // isobaths AND 7-level non-stacking land elevation contours (0 coincident overlapping segments!)
  const contourBuckets: Array<Array<[Vec2, Vec2]>> = BATHYMETRY_ZONE_THRESHOLDS.map(
    () => [],
  );
  const bathyDirectedBuckets: Array<
    Array<{ from: Vec2; to: Vec2; fromKey: string; toKey: string }>
  > = BATHYMETRY_ZONE_THRESHOLDS.map(() => []);
  const elevContourThresholds = ELEVATION_CONTOUR_LEVELS_METERS.map((m) =>
    metersToNormalizedElevation(m, seaLevel),
  );
  const elevContourBuckets: Array<
    Array<{ from: Vec2; to: Vec2; fromKey: string; toKey: string }>
  > = ELEVATION_CONTOUR_LEVELS_METERS.map(() => []);

  if (!skipHydrology && n >= 3) {
    const canExtractLandContours = landCellCount > 0 && seaLevel < 0.99;
    const landScalar = new Float64Array(n);
    const bathyScalar = new Float64Array(n);
    const coastalWaterFloor = Math.max(0, seaLevel - 0.008);
    for (let i = 0; i < n; i += 1) {
      // Clamp water cells just below seaLevel so coastal low-tier contours (50m..300m) spread
      // cleanly across coastal triangles instead of compressing/stacking against deep ocean cliffs.
      landScalar[i] =
        isLand[i] === 1 ? elevation[i] : coastalWaterFloor;
      bathyScalar[i] = isOcean[i] === 1 && waterDepthNormalized[i] >= 0 ? waterDepthNormalized[i] : 0;
    }

    const delaunay = new Delaunator(mesh.points);
    const tris = delaunay.triangles;
    const triCount = tris.length / 3;
    const avgCellSpacing = Math.sqrt((width * height) / Math.max(100, n));
    const maxTriEdgeSq = Math.pow(avgCellSpacing * 4.5, 2);

    const crossDelaunayEdge = (
      u: number,
      v: number,
      zU: number,
      zV: number,
      thr: number,
    ): { pt: Vec2; key: string } => {
      const lo = u < v ? u : v;
      const hi = u < v ? v : u;
      const zLo = u < v ? zU : zV;
      const zHi = u < v ? zV : zU;
      const denom = zHi - zLo;
      const rawT = Math.abs(denom) > 1e-12 ? (thr - zLo) / denom : 0.5;
      const t = clamp(rawT, 1e-4, 1 - 1e-4);
      const x = mesh.points[lo * 2] + (mesh.points[hi * 2] - mesh.points[lo * 2]) * t;
      const y = mesh.points[lo * 2 + 1] + (mesh.points[hi * 2 + 1] - mesh.points[lo * 2 + 1]) * t;
      return { pt: [x, y], key: `${lo}_${hi}` };
    };

    const emitTriangleIsoSegment = (
      a: number,
      b: number,
      c: number,
      zA: number,
      zB: number,
      zC: number,
      thr: number,
      bucket: Array<{ from: Vec2; to: Vec2; fromKey: string; toKey: string }>,
    ): void => {
      const ha = zA >= thr;
      const hb = zB >= thr;
      const hc = zC >= thr;
      const highCount = (ha ? 1 : 0) + (hb ? 1 : 0) + (hc ? 1 : 0);
      if (highCount === 0 || highCount === 3) return;

      if (highCount === 1) {
        // Rotate cyclically so v0 is the single HIGH vertex while preserving CW orientation
        let v0: number;
        let v1: number;
        let v2: number;
        let zv0: number;
        let zv1: number;
        let zv2: number;
        if (ha) {
          v0 = a; v1 = b; v2 = c; zv0 = zA; zv1 = zB; zv2 = zC;
        } else if (hb) {
          v0 = b; v1 = c; v2 = a; zv0 = zB; zv1 = zC; zv2 = zA;
        } else {
          v0 = c; v1 = a; v2 = b; zv0 = zC; zv1 = zA; zv2 = zB;
        }
        const from = crossDelaunayEdge(v0, v1, zv0, zv1, thr);
        const to = crossDelaunayEdge(v2, v0, zv2, zv0, thr);
        bucket.push({ from: from.pt, to: to.pt, fromKey: from.key, toKey: to.key });
      } else {
        // Rotate cyclically so v0 is the single LOW vertex while preserving CW orientation
        let v0: number;
        let v1: number;
        let v2: number;
        let zv0: number;
        let zv1: number;
        let zv2: number;
        if (!ha) {
          v0 = a; v1 = b; v2 = c; zv0 = zA; zv1 = zB; zv2 = zC;
        } else if (!hb) {
          v0 = b; v1 = c; v2 = a; zv0 = zB; zv1 = zC; zv2 = zA;
        } else {
          v0 = c; v1 = a; v2 = b; zv0 = zC; zv1 = zA; zv2 = zB;
        }
        const from = crossDelaunayEdge(v2, v0, zv2, zv0, thr);
        const to = crossDelaunayEdge(v0, v1, zv0, zv1, thr);
        bucket.push({ from: from.pt, to: to.pt, fromKey: from.key, toKey: to.key });
      }
    };

    for (let t = 0; t < triCount; t += 1) {
      const a = tris[3 * t];
      let b = tris[3 * t + 1];
      let c = tris[3 * t + 2];

      const ax = mesh.points[a * 2];
      const ay = mesh.points[a * 2 + 1];
      const bx = mesh.points[b * 2];
      const by = mesh.points[b * 2 + 1];
      const cx = mesh.points[c * 2];
      const cy = mesh.points[c * 2 + 1];

      // Skip ultra-long collinear boundary hull chords
      const e1 = (bx - ax) * (bx - ax) + (by - ay) * (by - ay);
      const e2 = (cx - bx) * (cx - bx) + (cy - by) * (cy - by);
      const e3 = (ax - cx) * (ax - cx) + (ay - cy) * (ay - cy);
      if (e1 > maxTriEdgeSq || e2 > maxTriEdgeSq || e3 > maxTriEdgeSq) continue;

      // Enforce consistent CW orientation in Y-down screen coordinates (`area2 > 0`)
      const area2 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
      if (Math.abs(area2) <= 1e-6) continue;
      if (area2 < 0) {
        const tmp = b;
        b = c;
        c = tmp;
      }

      // 1. Ocean bathymetry contours (only on triangles touching at least 1 ocean cell)
      if (isOcean[a] === 1 || isOcean[b] === 1 || isOcean[c] === 1) {
        const dA = bathyScalar[a];
        const dB = bathyScalar[b];
        const dC = bathyScalar[c];
        const dMin = Math.min(dA, dB, dC);
        const dMax = Math.max(dA, dB, dC);
        for (let tIdx = 0; tIdx < BATHYMETRY_ZONE_THRESHOLDS.length; tIdx += 1) {
          const thr = BATHYMETRY_ZONE_THRESHOLDS[tIdx];
          if (thr <= dMin || thr > dMax) continue;
          emitTriangleIsoSegment(a, b, c, dA, dB, dC, thr, bathyDirectedBuckets[tIdx]);
        }
      }

      // 2. 7-level land elevation contours (only on triangles touching at least 1 land cell)
      if (canExtractLandContours && (isLand[a] === 1 || isLand[b] === 1 || isLand[c] === 1)) {
        const zA = landScalar[a];
        const zB = landScalar[b];
        const zC = landScalar[c];
        const zMin = Math.min(zA, zB, zC);
        const zMax = Math.max(zA, zB, zC);
        for (let lvl = 0; lvl < elevContourThresholds.length; lvl += 1) {
          const thr = elevContourThresholds[lvl];
          if (thr <= zMin || thr > zMax) continue;
          emitTriangleIsoSegment(a, b, c, zA, zB, zC, thr, elevContourBuckets[lvl]);
        }
      }
    }

    // Stitch & smoothly curve marine bathymetry isobaths into crisp segments
    for (let tIdx = 0; tIdx < BATHYMETRY_ZONE_THRESHOLDS.length; tIdx += 1) {
      const chains = stitchDirectedContourSegments(
        bathyDirectedBuckets[tIdx],
        width,
        height,
        1,
        14,
      );
      const outSegs = contourBuckets[tIdx];
      for (let c = 0; c < chains.length; c += 1) {
        const pts = chains[c].pts;
        for (let k = 0; k < pts.length - 1; k += 1) {
          outSegs.push([
            [pts[k][0], pts[k][1]],
            [pts[k + 1][0], pts[k + 1][1]],
          ]);
        }
      }
    }
  }

  const contourSegments: BathymetryContourLevel[] = BATHYMETRY_ZONE_THRESHOLDS.map(
    (level, idx) => ({
      level,
      depthMeters: BATHYMETRY_CONTOUR_DEPTHS[idx],
      segments: contourBuckets[idx],
    }),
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
        isLand,
        seaLevel,
      );

  return {
    waterDepthNormalized,
    waterDepthMeters,
    bathymetryZones,
    bathymetry,
    elevationContours,
  };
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
