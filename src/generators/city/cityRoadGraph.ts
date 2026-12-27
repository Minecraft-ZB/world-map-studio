/**
 * World Map Studio — Explicit Planar RoadGraph & Symmetric Tensor Field
 * (`src/generators/city/cityRoadGraph.ts`)
 *
 * Pure TypeScript, zero React / DOM / Zod / upward `engine/generator` dependencies.
 * Implements Chen et al. (2008)-inspired road foundation:
 * - Explicit topological graph `RoadGraph { nodes, edges }` with spatial-hash node snapping
 *   and segment intersection splitting for ground-plane streets.
 * - Symmetric 2D tensor field blending grid, radial-core, riverbank tangent, and
 *   terrain elevation contour tangent fields so arterials naturally respect slope.
 * - Degree-based dead-end pruning (`deg(v) === 1`) and junction / cul-de-sac hint extraction
 *   for rounded curb fillets & turning heads in Canvas/SVG renderers.
 * - 100% backwards-compatible export to `StreetSegment[]`.
 */

import type {
  MonumentalStreetStyle,
  StreetCulDeSacHint,
  StreetJunctionHint,
  StreetSegment,
  StreetWaterFeature,
} from '../../schema/engine-contract';
import type { Vec2 } from '../../schema/types';
import { chaikinSmoothOpen, clamp } from '../../engine/geometry';
import {
  sampleCityElevation,
  type CityElevationField,
} from './cityTerrainContours';

export type RoadNodeKind =
  | 'junction'
  | 'gate'
  | 'bridge'
  | 'dead_end'
  | 'border'
  | 'hub';

export interface RoadGraphNode {
  id: number;
  x: number;
  y: number;
  elevation: number;
  kind: RoadNodeKind;
}

export interface RoadGraphEdge {
  id: number;
  streetId: string;
  from: number;
  to: number;
  kind: StreetSegment['kind'];
  width: number;
  points: Vec2[];
  name?: string;
  isLandmarkStreet?: boolean;
  style?: MonumentalStreetStyle;
  connectsFrom?: string;
  connectsTo?: string;
  elevated?: boolean;
  summary?: string;
  treeAllee?: boolean;
  protected?: boolean;
}

export interface RoadGraph {
  nodes: RoadGraphNode[];
  edges: RoadGraphEdge[];
  snapRadius: number;
}

export type RoadJunctionHint = StreetJunctionHint;
export type RoadCulDeSacHint = StreetCulDeSacHint;

export interface UrbanTensorField {
  readonly coreCenter: Vec2;
  readonly gridAngle: number;
  readonly gridWeight: number;
  readonly radialWeight: number;
  readonly terrainWeight: number;
  readonly waterWeight: number;
  readonly elevationField?: CityElevationField;
  readonly riverCenterlines: readonly (readonly Vec2[])[];
}

export interface GuideRoadOptions {
  /** Number of interior integration steps (default auto from distance). */
  steps?: number;
  /** Weight of terrain/tensor steering relative to direct goal direction `[0, 0.7]`. */
  tensorInfluence?: number;
  /** Optional symmetric curvature deflection in logical units (0 for orthogonal). */
  bendBias?: number;
  /** Maximum slope magnitude before strongly favoring contour-following deflection. */
  maxSlope?: number;
  /** Clamp results cleanly inside bounds. */
  bounds?: { width: number; height: number; pad?: number };
}

function r2(v: number): number {
  return Math.round(v * 100) / 100;
}

function polyLen(pts: readonly Vec2[]): number {
  let sum = 0;
  for (let i = 1; i < pts.length; i += 1) {
    sum += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  }
  return sum;
}

/**
 * Computes a symmetric 2nd-order cross-field direction `(cos 2θ, sin 2θ)` blended from:
 * 1. Base urban grid alignment
 * 2. Radial ring field centered at `coreCenter`
 * 3. Terrain elevation contour tangent (steep slopes steer roads smoothly along contours!)
 * 4. Nearest river/canal tangent alignment
 */
export function createUrbanTensorField(params: {
  coreCenter: Vec2;
  gridAngle?: number;
  gridWeight?: number;
  radialWeight?: number;
  terrainWeight?: number;
  waterWeight?: number;
  elevationField?: CityElevationField;
  waterFeatures?: readonly StreetWaterFeature[];
}): UrbanTensorField {
  const riverCenterlines: Vec2[][] = [];
  if (params.waterFeatures) {
    for (const wf of params.waterFeatures) {
      if ((wf.kind === 'river' || wf.kind === 'canal') && wf.centerline && wf.centerline.length >= 2) {
        riverCenterlines.push(wf.centerline.map((p) => [p[0], p[1]] as Vec2));
      }
    }
  }
  return {
    coreCenter: params.coreCenter,
    gridAngle: params.gridAngle ?? 0,
    gridWeight: params.gridWeight ?? 0.35,
    radialWeight: params.radialWeight ?? 0.25,
    terrainWeight: params.terrainWeight ?? 0.65,
    waterWeight: params.waterWeight ?? 0.4,
    elevationField: params.elevationField,
    riverCenterlines,
  };
}

/**
 * Samples the blended symmetric tensor field and returns the dominant unit eigenvector `(tx, ty)`.
 */
export function sampleUrbanTensorDirection(
  field: UrbanTensorField,
  x: number,
  y: number,
  preferredDx = 1,
  preferredDy = 0,
): Vec2 {
  let accC = Math.cos(field.gridAngle * 2) * field.gridWeight;
  let accS = Math.sin(field.gridAngle * 2) * field.gridWeight;

  // Radial ring field around citadel core (orthogonal to radius -> ring roads)
  const rdx = x - field.coreCenter[0];
  const rdy = y - field.coreCenter[1];
  const rLen = Math.hypot(rdx, rdy);
  if (rLen > 12 && field.radialWeight > 0) {
    const rAng = Math.atan2(rdy, rdx) + Math.PI * 0.5;
    accC += Math.cos(rAng * 2) * field.radialWeight;
    accS += Math.sin(rAng * 2) * field.radialWeight;
  }

  // Terrain slope-weighted contour tangent field
  if (field.elevationField && field.terrainWeight > 0) {
    const sample = sampleCityElevation(field.elevationField, x, y);
    const slopeGain = clamp(sample.slope * 220, 0, 1.5);
    if (slopeGain > 0.08) {
      const cAng = Math.atan2(sample.contourTangentY, sample.contourTangentX);
      const w = field.terrainWeight * slopeGain;
      accC += Math.cos(cAng * 2) * w;
      accS += Math.sin(cAng * 2) * w;
    }
  }

  // Riverbank tangent influence within 180u of rivers/canals
  if (field.riverCenterlines.length > 0 && field.waterWeight > 0) {
    let bestDSq = 180 * 180;
    let bestTanX = 1;
    let bestTanY = 0;
    for (let ri = 0; ri < field.riverCenterlines.length; ri += 1) {
      const line = field.riverCenterlines[ri];
      for (let i = 1; i < line.length; i += 1) {
        const ax = line[i - 1][0];
        const ay = line[i - 1][1];
        const bx = line[i][0];
        const by = line[i][1];
        const dx = bx - ax;
        const dy = by - ay;
        const l2 = dx * dx + dy * dy;
        if (l2 <= 1e-6) continue;
        const t = clamp(((x - ax) * dx + (y - ay) * dy) / l2, 0, 1);
        const cx = ax + dx * t;
        const cy = ay + dy * t;
        const dSq = (x - cx) * (x - cx) + (y - cy) * (y - cy);
        if (dSq < bestDSq) {
          bestDSq = dSq;
          const l = Math.sqrt(l2);
          bestTanX = dx / l;
          bestTanY = dy / l;
        }
      }
    }
    if (bestDSq < 180 * 180) {
      const falloff = 1 - Math.sqrt(bestDSq) / 180;
      const wAng = Math.atan2(bestTanY, bestTanX);
      accC += Math.cos(wAng * 2) * field.waterWeight * falloff;
      accS += Math.sin(wAng * 2) * field.waterWeight * falloff;
    }
  }

  const domAngle = Math.atan2(accS, accC) * 0.5;
  const e1x = Math.cos(domAngle);
  const e1y = Math.sin(domAngle);
  const e2x = -e1y;
  const e2y = e1x;

  // Choose whichever of the 4 cross-field directions best aligns with preferred heading
  const candidates: Vec2[] = [
    [e1x, e1y],
    [-e1x, -e1y],
    [e2x, e2y],
    [-e2x, -e2y],
  ];
  let best = candidates[0];
  let bestDot = -Infinity;
  for (let i = 0; i < 4; i += 1) {
    const dot = candidates[i][0] * preferredDx + candidates[i][1] * preferredDy;
    if (dot > bestDot) {
      bestDot = dot;
      best = candidates[i];
    }
  }
  return best;
}

/**
 * Generates an organic terrain- and tensor-field-guided polyline from `from` to `to`.
 * Respects slope gradients (deflecting gently along contour tangents when steep)
 * while guaranteeing exact endpoints (`pts[0] == from`, `pts[last] == to`).
 */
export function guidePolylineByTerrainAndTensor(
  from: Vec2,
  to: Vec2,
  tensorField?: UrbanTensorField,
  opts?: GuideRoadOptions,
): Vec2[] {
  const totalDx = to[0] - from[0];
  const totalDy = to[1] - from[1];
  const totalLen = Math.hypot(totalDx, totalDy);
  if (totalLen < 8) {
    return [
      [r2(from[0]), r2(from[1])],
      [r2(to[0]), r2(to[1])],
    ];
  }

  const influence = clamp(opts?.tensorInfluence ?? 0.32, 0, 0.7);
  const bendBias = opts?.bendBias ?? 0;
  const maxSlope = opts?.maxSlope ?? 0.0028;
  const steps = Math.max(
    4,
    Math.min(18, opts?.steps ?? Math.round(totalLen / 34)),
  );
  const rawPts: Vec2[] = [[from[0], from[1]]];
  const baseNx = -totalDy / totalLen;
  const baseNy = totalDx / totalLen;
  const pad = opts?.bounds?.pad ?? 2;

  let cx = from[0];
  let cy = from[1];
  for (let s = 1; s < steps; s += 1) {
    const t = s / steps;
    const remDx = to[0] - cx;
    const remDy = to[1] - cy;
    const remLen = Math.max(1e-4, Math.hypot(remDx, remDy));
    const goalX = remDx / remLen;
    const goalY = remDy / remLen;
    const stepLen = remLen / (steps - s + 1);

    let dirX = goalX;
    let dirY = goalY;

    if (tensorField && influence > 0) {
      const tens = sampleUrbanTensorDirection(tensorField, cx, cy, goalX, goalY);
      let steerW = influence * Math.sin(Math.PI * t);
      if (tensorField.elevationField) {
        const es = sampleCityElevation(tensorField.elevationField, cx, cy);
        if (es.slope > maxSlope) {
          // Stronger contour hugging on steep slopes (prevents unnatural straight cliff climbs)
          steerW = clamp(steerW + (es.slope - maxSlope) * 140, 0, 0.65);
        }
      }
      dirX = goalX * (1 - steerW) + tens[0] * steerW;
      dirY = goalY * (1 - steerW) + tens[1] * steerW;
    }

    if (bendBias !== 0) {
      const bowWeight = Math.cos(Math.PI * (t - 0.5)) * (bendBias / totalLen);
      dirX += baseNx * bowWeight;
      dirY += baseNy * bowWeight;
    }

    const dLen = Math.max(1e-6, Math.hypot(dirX, dirY));
    let nx = cx + (dirX / dLen) * stepLen;
    let ny = cy + (dirY / dLen) * stepLen;
    if (opts?.bounds) {
      nx = clamp(nx, pad, opts.bounds.width - pad);
      ny = clamp(ny, pad, opts.bounds.height - pad);
    }
    rawPts.push([nx, ny]);
    cx = nx;
    cy = ny;
  }
  rawPts.push([to[0], to[1]]);

  const smoothed = chaikinSmoothOpen(rawPts, 1);
  // Pin exact start/end anchors
  smoothed[0] = [from[0], from[1]];
  smoothed[smoothed.length - 1] = [to[0], to[1]];
  return smoothed.map((p) => [r2(p[0]), r2(p[1])] as Vec2);
}

function isProtectedStreetId(st: StreetSegment): boolean {
  if (st.elevated || st.isLandmarkStreet) return true;
  const id = st.id;
  if (id.startsWith('st-sub-')) return false;
  return (
    st.kind === 'arterial' ||
    st.kind === 'rail' ||
    id.startsWith('st-bridge-') ||
    id.startsWith('st-ext-') ||
    id.startsWith('st-rail-') ||
    id.startsWith('st-approach-') ||
    id.startsWith('st-road-') ||
    id.startsWith('st-quay') ||
    id.startsWith('st-river-quay') ||
    id.startsWith('st-harbor-quay') ||
    id.startsWith('st-canal-quay') ||
    id.startsWith('st-imp-axis-') ||
    id.startsWith('st-runway-') ||
    id.startsWith('st-taxiway-') ||
    id.startsWith('st-mon-')
  );
}

/**
 * Builds an explicit planar `RoadGraph { nodes, edges }` from `StreetSegment[]`
 * using spatial-hash vertex snapping and elevation sampling.
 * Ground-level streets are snapped to shared junction nodes; elevated monumental
 * spans stay on their own nodes so viaducts never falsely merge with streets below.
 */
export function buildRoadGraphFromSegments(
  segments: readonly StreetSegment[],
  opts?: {
    width?: number;
    height?: number;
    snapRadius?: number;
    elevationField?: CityElevationField;
    gatePositions?: readonly Vec2[];
  },
): RoadGraph {
  const snapRadius = Math.max(1.0, opts?.snapRadius ?? 4.5);
  const cellSize = snapRadius * 2;
  const width = opts?.width ?? 1600;
  const height = opts?.height ?? 1000;
  const elevField = opts?.elevationField;
  const gatePositions = opts?.gatePositions ?? [];

  const nodes: RoadGraphNode[] = [];
  const edges: RoadGraphEdge[] = [];
  const groundBuckets = new Map<string, number[]>();

  const bucketKey = (gx: number, gy: number) => `${gx}:${gy}`;

  const getOrCreateNode = (
    x: number,
    y: number,
    isolated: boolean,
  ): number => {
    const gx = Math.floor(x / cellSize);
    const gy = Math.floor(y / cellSize);
    if (!isolated) {
      let bestId = -1;
      let bestDSq = snapRadius * snapRadius;
      for (let ox = -1; ox <= 1; ox += 1) {
        for (let oy = -1; oy <= 1; oy += 1) {
          const list = groundBuckets.get(bucketKey(gx + ox, gy + oy));
          if (!list) continue;
          for (let i = 0; i < list.length; i += 1) {
            const nid = list[i];
            const n = nodes[nid];
            const dx = n.x - x;
            const dy = n.y - y;
            const dSq = dx * dx + dy * dy;
            if (dSq <= bestDSq) {
              bestDSq = dSq;
              bestId = nid;
            }
          }
        }
      }
      if (bestId >= 0) return bestId;
    }

    const isBorder =
      x <= 6 || y <= 6 || x >= width - 6 || y >= height - 6;
    let isGate = false;
    for (let i = 0; i < gatePositions.length; i += 1) {
      if (Math.hypot(gatePositions[i][0] - x, gatePositions[i][1] - y) <= 10) {
        isGate = true;
        break;
      }
    }
    const elev = elevField ? sampleCityElevation(elevField, x, y).elevation : 0;
    const id = nodes.length;
    nodes.push({
      id,
      x: r2(x),
      y: r2(y),
      elevation: elev,
      kind: isGate ? 'gate' : isBorder ? 'border' : 'junction',
    });

    if (!isolated) {
      const k = bucketKey(gx, gy);
      let list = groundBuckets.get(k);
      if (!list) {
        list = [];
        groundBuckets.set(k, list);
      }
      list.push(id);
    }
    return id;
  };

  for (let i = 0; i < segments.length; i += 1) {
    const st = segments[i];
    if (st.points.length < 2) continue;
    const isolated = Boolean(st.elevated);
    const pStart = st.points[0];
    const pEnd = st.points[st.points.length - 1];
    const from = getOrCreateNode(pStart[0], pStart[1], isolated);
    const to = getOrCreateNode(pEnd[0], pEnd[1], isolated);
    const isBridge = st.id.startsWith('st-bridge-');
    if (isBridge) {
      nodes[from].kind = 'bridge';
      nodes[to].kind = 'bridge';
    }

    edges.push({
      id: edges.length,
      streetId: st.id,
      from,
      to,
      kind: st.kind,
      width: st.width,
      points: st.points.map((p) => [p[0], p[1]] as Vec2),
      ...(st.name !== undefined ? { name: st.name } : {}),
      ...(st.isLandmarkStreet !== undefined ? { isLandmarkStreet: st.isLandmarkStreet } : {}),
      ...(st.style !== undefined ? { style: st.style } : {}),
      ...(st.connectsFrom !== undefined ? { connectsFrom: st.connectsFrom } : {}),
      ...(st.connectsTo !== undefined ? { connectsTo: st.connectsTo } : {}),
      ...(st.elevated !== undefined ? { elevated: st.elevated } : {}),
      ...(st.summary !== undefined ? { summary: st.summary } : {}),
      ...(st.treeAllee !== undefined ? { treeAllee: st.treeAllee } : {}),
      protected: isProtectedStreetId(st),
    });
  }

  return { nodes, edges, snapRadius };
}

/**
 * Computes effective topological degree for every node, counting T-junction attachments
 * where a node sits within `snapRadius` of another edge's interior segment (prevents
 * mistaking valid T-junction endpoints for dead-ends or cul-de-sacs!).
 */
function computeEffectiveDegrees(graph: RoadGraph): {
  deg: Int32Array;
  tAttachedNode: Uint8Array;
} {
  const n = graph.nodes.length;
  const deg = new Int32Array(n);
  const tAttachedNode = new Uint8Array(n);
  const incEdges: number[][] = Array.from({ length: n }, () => []);

  for (let i = 0; i < graph.edges.length; i += 1) {
    const e = graph.edges[i];
    if (e.elevated) continue;
    deg[e.from] += 1;
    deg[e.to] += 1;
    incEdges[e.from].push(i);
    if (e.to !== e.from) incEdges[e.to].push(i);
  }

  // Only inspect nodes with endpoint-degree === 1 (fast spatial grid over edge segments)
  const candidates: number[] = [];
  for (let nid = 0; nid < n; nid += 1) {
    if (deg[nid] === 1 && graph.nodes[nid].kind === 'junction') {
      candidates.push(nid);
    }
  }
  if (candidates.length === 0) return { deg, tAttachedNode };

  const tol = Math.max(graph.snapRadius, 3.5);
  const tolSq = tol * tol;
  const segCell = Math.max(24, tol * 5);
  const segGrid = new Map<string, number[]>();

  for (let ei = 0; ei < graph.edges.length; ei += 1) {
    const e = graph.edges[ei];
    if (e.elevated || e.points.length < 2) continue;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let k = 0; k < e.points.length; k += 1) {
      const px = e.points[k][0];
      const py = e.points[k][1];
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
    }
    const gx0 = Math.floor((minX - tol) / segCell);
    const gx1 = Math.floor((maxX + tol) / segCell);
    const gy0 = Math.floor((minY - tol) / segCell);
    const gy1 = Math.floor((maxY + tol) / segCell);
    for (let gx = gx0; gx <= gx1; gx += 1) {
      for (let gy = gy0; gy <= gy1; gy += 1) {
        const key = `${gx}:${gy}`;
        let list = segGrid.get(key);
        if (!list) {
          list = [];
          segGrid.set(key, list);
        }
        list.push(ei);
      }
    }
  }

  for (let ci = 0; ci < candidates.length; ci += 1) {
    const nid = candidates[ci];
    const node = graph.nodes[nid];
    const ownEdge = incEdges[nid][0];
    const key = `${Math.floor(node.x / segCell)}:${Math.floor(node.y / segCell)}`;
    const nearby = segGrid.get(key);
    if (!nearby) continue;
    let touched = false;
    for (let j = 0; j < nearby.length && !touched; j += 1) {
      const ei = nearby[j];
      if (ei === ownEdge) continue;
      const e = graph.edges[ei];
      const hitTolSq = Math.max(tolSq, (e.width * 0.5 + 1.2) ** 2);
      const pts = e.points;
      for (let k = 1; k < pts.length; k += 1) {
        const ax = pts[k - 1][0];
        const ay = pts[k - 1][1];
        const bx = pts[k][0];
        const by = pts[k][1];
        const dx = bx - ax;
        const dy = by - ay;
        const l2 = dx * dx + dy * dy;
        const t = l2 > 1e-8 ? clamp(((node.x - ax) * dx + (node.y - ay) * dy) / l2, 0, 1) : 0;
        const dSq = (node.x - (ax + dx * t)) ** 2 + (node.y - (ay + dy * t)) ** 2;
        if (dSq <= hitTolSq) {
          touched = true;
          break;
        }
      }
    }
    if (touched) {
      tAttachedNode[nid] = 1;
      deg[nid] = 3; // T-junction!
    }
  }

  return { deg, tAttachedNode };
}

/**
 * Clean topological degree-1 dead-end pruning on `RoadGraph`.
 * Removes unprotected dangling stubs shorter than `maxStubLength` iteratively,
 * respecting interior T-junction attachments and never deleting border, gate,
 * bridge, hub, or arterial edges.
 */
export function pruneRoadGraphDeadEnds(
  graph: RoadGraph,
  opts?: { maxStubLength?: number },
): number {
  const maxStubLength = opts?.maxStubLength ?? 18;
  const n = graph.nodes.length;
  const alive = new Uint8Array(graph.edges.length).fill(1);
  const inc: number[][] = Array.from({ length: n }, () => []);
  const { deg, tAttachedNode } = computeEffectiveDegrees(graph);

  for (let i = 0; i < graph.edges.length; i += 1) {
    const e = graph.edges[i];
    if (e.elevated) continue;
    inc[e.from].push(i);
    if (e.to !== e.from) inc[e.to].push(i);
  }

  const queue: number[] = [];
  for (let nid = 0; nid < n; nid += 1) {
    if (deg[nid] === 1 && tAttachedNode[nid] === 0 && graph.nodes[nid].kind === 'junction') {
      queue.push(nid);
    }
  }

  let removed = 0;
  let head = 0;
  while (head < queue.length) {
    const nid = queue[head++];
    if (deg[nid] !== 1 || tAttachedNode[nid] === 1 || graph.nodes[nid].kind !== 'junction') continue;
    const list = inc[nid];
    let edgeIdx = -1;
    for (let i = 0; i < list.length; i += 1) {
      if (alive[list[i]] === 1) {
        edgeIdx = list[i];
        break;
      }
    }
    if (edgeIdx < 0) continue;
    const e = graph.edges[edgeIdx];
    if (e.protected || e.elevated || polyLen(e.points) > maxStubLength) continue;
    // Never delete an edge whose OTHER endpoint serves as a T-junction anchor
    const other = e.from === nid ? e.to : e.from;
    if (tAttachedNode[other] === 1) continue;
    alive[edgeIdx] = 0;
    deg[e.from] -= 1;
    deg[e.to] -= 1;
    removed += 1;
    if (deg[other] === 1 && tAttachedNode[other] === 0 && graph.nodes[other].kind === 'junction') {
      queue.push(other);
    }
  }

  if (removed > 0) {
    graph.edges = graph.edges.filter((_, idx) => alive[idx] === 1);
  }
  return removed;
}

/**
 * Extracts crisp canonical `StreetJunctionHint[]` (`tee` / `cross` / `multi`) and
 * interior `StreetCulDeSacHint[]` turning-circle hints directly from `RoadGraph` node degrees
 * (excluding T-junction-attached endpoints so real intersections are never misclassified).
 */
export function extractJunctionHints(
  graph: RoadGraph,
): { junctions: StreetJunctionHint[]; culDeSacs: StreetCulDeSacHint[] } {
  const n = graph.nodes.length;
  const incident: RoadGraphEdge[][] = Array.from({ length: n }, () => []);
  for (let i = 0; i < graph.edges.length; i += 1) {
    const e = graph.edges[i];
    if (e.elevated) continue;
    incident[e.from].push(e);
    if (e.to !== e.from) incident[e.to].push(e);
  }
  const { tAttachedNode } = computeEffectiveDegrees(graph);

  const junctions: StreetJunctionHint[] = [];
  const culDeSacs: StreetCulDeSacHint[] = [];

  for (let nid = 0; nid < n; nid += 1) {
    const node = graph.nodes[nid];
    const incEdges = incident[nid];
    const deg = incEdges.length;
    if (deg === 0) continue;

    if (deg === 1 && node.kind === 'junction' && tAttachedNode[nid] === 0) {
      const e = incEdges[0];
      const pts = e.points;
      if (pts.length >= 2) {
        const atStart = e.from === nid;
        const p0 = atStart ? pts[0] : pts[pts.length - 1];
        const p1 = atStart ? pts[1] : pts[pts.length - 2];
        const ang = r2(Math.atan2(p1[1] - p0[1], p1[0] - p0[0]));
        if (e.kind !== 'rail' && polyLen(pts) >= 16) {
          culDeSacs.push({
            id: `cds_${nid}`,
            position: [node.x, node.y],
            radius: r2(clamp(e.width * 1.15, 3.0, 6.2)),
            approachAngle: ang,
          });
        }
      }
      continue;
    }

    if (deg >= 3) {
      let maxWidth = 0;
      const branchAngles: number[] = [];
      for (let i = 0; i < deg; i += 1) {
        const e = incEdges[i];
        if (e.width > maxWidth) maxWidth = e.width;
        const pts = e.points;
        if (pts.length >= 2) {
          const atStart = e.from === nid;
          const p0 = atStart ? pts[0] : pts[pts.length - 1];
          const p1 = atStart ? pts[1] : pts[pts.length - 2];
          branchAngles.push(r2(Math.atan2(p1[1] - p0[1], p1[0] - p0[0])));
        }
      }
      branchAngles.sort((a, b) => a - b);
      const kind: StreetJunctionHint['kind'] =
        deg === 3 ? 'tee' : deg === 4 ? 'cross' : 'multi';
      junctions.push({
        id: `junc_${nid}`,
        position: [node.x, node.y],
        degree: deg,
        kind,
        filletRadius: r2(clamp(maxWidth * 0.72, 2.2, 6.8)),
        maxHalfWidth: r2(maxWidth * 0.5),
        branchAngles,
      });
    }
  }

  return { junctions, culDeSacs };
}

/**
 * Converts `RoadGraph` edges cleanly back to 100% backwards-compatible `StreetSegment[]`.
 */
export function exportRoadGraphToSegments(graph: RoadGraph): StreetSegment[] {
  return graph.edges.map((e) => {
    const seg: StreetSegment = {
      id: e.streetId,
      kind: e.kind,
      points: e.points,
      width: e.width,
    };
    if (e.name !== undefined) seg.name = e.name;
    if (e.isLandmarkStreet !== undefined) seg.isLandmarkStreet = e.isLandmarkStreet;
    if (e.style !== undefined) seg.style = e.style;
    if (e.connectsFrom !== undefined) seg.connectsFrom = e.connectsFrom;
    if (e.connectsTo !== undefined) seg.connectsTo = e.connectsTo;
    if (e.elevated !== undefined) seg.elevated = e.elevated;
    if (e.summary !== undefined) seg.summary = e.summary;
    if (e.treeAllee !== undefined) seg.treeAllee = e.treeAllee;
    return seg;
  });
}
