/**
 * World Map Studio — Imperial Grid Macro Skeleton (`src/generators/city/morphologies/imperialMacro.ts`)
 *
 * Enriches imperial grid cities (1750 Qianlong Beijing & 1696 Genroku Kyoto) with:
 * 1. Three Seas / Shichahai S-shaped connected lake chain (`wf-imp-three-seas`, 「太液三海」)
 *    nestled safely west of the palace / central axis (or east / scaled pond if blocked),
 *    occupying ~5%–8% of inner non-farmland area with zero overlap against landmarks,
 *    city walls, palace enclosures, or pre-existing water bodies. Non-bridge ground roads
 *    crossing the newly carved basin are cleanly truncated before the embankment.
 * 2. Imperial avenue tree-allee tagging (`treeAllee: true`) on the core N–S central axis
 *    and 2–4 E–W Chang'an arterials, strictly excluding bridges, viaducts, elevated spans,
 *    external highways, and any road with densely sampled interior points inside water.
 *    Establishes a clear `L1:L3 >= 4.5:1` width hierarchy with WeakSet re-entry guards.
 *
 * Zero circular dependencies: imports only `./types`, `../../../schema/*`,
 * `../../../engine/geometry`, and `../cityGeometry`.
 */

import { clamp, dist } from '../../../engine/geometry';
import type {
  RenderedCityLandmark,
  StreetSegment,
  StreetWallRing,
  StreetWaterFeature,
} from '../../../schema/engine-contract';
import type { BBox, Vec2 } from '../../../schema/types';
import { segIntersectParams } from '../cityGeometry';
import type { MorphologyHookContext } from './types';

export const IMPERIAL_THREE_SEAS_ID = 'wf-imp-three-seas';
export const IMPERIAL_THREE_SEAS_LABEL = '太液三海';

const TWO_PI = Math.PI * 2;
const EPS = 1e-6;

/** Re-entry guards so repeated calls never cumulatively widen arterials. */
const widenedImperialStreetArrays = new WeakSet<StreetSegment[]>();
const widenedImperialStreetObjects = new WeakSet<StreetSegment>();

const PALACE_SIZE_PRIORITY: Readonly<Record<string, number>> = {
  monumental: 4,
  large: 3,
  medium: 2,
  small: 1,
};

interface RingBBox {
  readonly open: Vec2[];
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

interface WaterRingCache extends RingBBox {
  readonly feature: StreetWaterFeature;
}

function r2(v: number): number {
  return Math.round(v * 100) / 100;
}

function roundPt(p: Vec2): Vec2 {
  return [r2(p[0]), r2(p[1])];
}

function stripClosingDuplicate(ring: readonly Vec2[]): Vec2[] {
  const n = ring.length;
  if (n < 2) return ring.slice();
  const a = ring[0];
  const b = ring[n - 1];
  if (Math.hypot(a[0] - b[0], a[1] - b[1]) <= 1e-6) {
    return ring.slice(0, n - 1);
  }
  return ring.slice();
}

function signedArea(open: readonly Vec2[]): number {
  const n = open.length;
  if (n < 3) return 0;
  let sum = 0;
  let ax = open[n - 1][0];
  let ay = open[n - 1][1];
  for (let i = 0; i < n; i += 1) {
    const bx = open[i][0];
    const by = open[i][1];
    sum += ax * by - bx * ay;
    ax = bx;
    ay = by;
  }
  return sum * 0.5;
}

function buildRingBBox(ring: readonly Vec2[]): RingBBox {
  const open = stripClosingDuplicate(ring);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < open.length; i += 1) {
    const p = open[i];
    if (p[0] < minX) minX = p[0];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[1] > maxY) maxY = p[1];
  }
  return { open, minX, minY, maxX, maxY };
}

function bboxesOverlap(a: RingBBox, b: RingBBox, pad: number): boolean {
  return !(
    a.maxX + pad < b.minX ||
    a.minX - pad > b.maxX ||
    a.maxY + pad < b.minY ||
    a.minY - pad > b.maxY
  );
}

function pointInRing(x: number, y: number, ring: RingBBox): boolean {
  if (ring.open.length < 3) return false;
  if (x < ring.minX || x > ring.maxX || y < ring.minY || y > ring.maxY) {
    return false;
  }
  const open = ring.open;
  const n = open.length;
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i, i += 1) {
    const xi = open[i][0];
    const yi = open[i][1];
    const xj = open[j][0];
    const yj = open[j][1];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-15) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function pointToSegDistSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  if (l2 <= 1e-12) {
    const ex = px - ax;
    const ey = py - ay;
    return ex * ex + ey * ey;
  }
  const t = clamp(((px - ax) * dx + (py - ay) * dy) / l2, 0, 1);
  const ex = px - (ax + dx * t);
  const ey = py - (ay + dy * t);
  return ex * ex + ey * ey;
}

function minDistToRingEdges(px: number, py: number, open: readonly Vec2[]): number {
  const n = open.length;
  if (n === 0) return Infinity;
  let bestSq = Infinity;
  for (let i = 0; i < n; i += 1) {
    const a = open[i];
    const b = open[i + 1 < n ? i + 1 : 0];
    const dSq = pointToSegDistSq(px, py, a[0], a[1], b[0], b[1]);
    if (dSq < bestSq) bestSq = dSq;
  }
  return Math.sqrt(bestSq);
}

function segSegMinDistSq(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): number {
  if (segIntersectParams(ax, ay, bx, by, cx, cy, dx, dy)) return 0;
  return Math.min(
    pointToSegDistSq(ax, ay, cx, cy, dx, dy),
    pointToSegDistSq(bx, by, cx, cy, dx, dy),
    pointToSegDistSq(cx, cy, ax, ay, bx, by),
    pointToSegDistSq(dx, dy, ax, ay, bx, by),
  );
}

function ringsOverlapOrCloserThan(a: RingBBox, b: RingBBox, minGap: number): boolean {
  if (a.open.length < 3 || b.open.length < 3) return false;
  if (!bboxesOverlap(a, b, minGap)) return false;

  // Vertex containment checks in both directions.
  for (let i = 0; i < a.open.length; i += 1) {
    if (pointInRing(a.open[i][0], a.open[i][1], b)) return true;
  }
  for (let i = 0; i < b.open.length; i += 1) {
    if (pointInRing(b.open[i][0], b.open[i][1], a)) return true;
  }

  // Edge intersection / clearance check.
  const gapSq = minGap * minGap;
  const an = a.open.length;
  const bn = b.open.length;
  for (let i = 0; i < an; i += 1) {
    const a0 = a.open[i];
    const a1 = a.open[i + 1 < an ? i + 1 : 0];
    const aMinX = Math.min(a0[0], a1[0]) - minGap;
    const aMaxX = Math.max(a0[0], a1[0]) + minGap;
    const aMinY = Math.min(a0[1], a1[1]) - minGap;
    const aMaxY = Math.max(a0[1], a1[1]) + minGap;
    for (let j = 0; j < bn; j += 1) {
      const b0 = b.open[j];
      const b1 = b.open[j + 1 < bn ? j + 1 : 0];
      if (
        Math.max(b0[0], b1[0]) < aMinX ||
        Math.min(b0[0], b1[0]) > aMaxX ||
        Math.max(b0[1], b1[1]) < aMinY ||
        Math.min(b0[1], b1[1]) > aMaxY
      ) {
        continue;
      }
      if (segSegMinDistSq(a0[0], a0[1], a1[0], a1[1], b0[0], b0[1], b1[0], b1[1]) < gapSq) {
        return true;
      }
    }
  }
  return false;
}

function isSimplePolygon(open: readonly Vec2[]): boolean {
  const n = open.length;
  if (n < 4) return n === 3;
  for (let i = 0; i < n; i += 1) {
    const a0 = open[i];
    const a1 = open[i + 1 < n ? i + 1 : 0];
    for (let j = i + 2; j < n; j += 1) {
      if (i === 0 && j === n - 1) continue;
      const b0 = open[j];
      const b1 = open[j + 1 < n ? j + 1 : 0];
      if (
        segIntersectParams(a0[0], a0[1], a1[0], a1[1], b0[0], b0[1], b1[0], b1[1]) ||
        segSegMinDistSq(a0[0], a0[1], a1[0], a1[1], b0[0], b0[1], b1[0], b1[1]) <= 1e-6
      ) {
        return false;
      }
    }
  }
  return true;
}

function dedupOpenPoly(pts: readonly Vec2[], minGap = 0.05): Vec2[] {
  const out: Vec2[] = [];
  for (let i = 0; i < pts.length; i += 1) {
    const p = pts[i];
    if (out.length === 0 || dist(out[out.length - 1], p) > minGap) {
      out.push(p);
    }
  }
  while (out.length > 1 && dist(out[0], out[out.length - 1]) <= minGap) {
    out.pop();
  }
  return out;
}

function ringTooCloseToPolyline(
  ring: RingBBox,
  pts: readonly Vec2[],
  minGap: number,
  closed: boolean,
): boolean {
  const pn = pts.length;
  if (pn < 2 || ring.open.length < 3) return false;
  let lMinX = Infinity;
  let lMinY = Infinity;
  let lMaxX = -Infinity;
  let lMaxY = -Infinity;
  for (let i = 0; i < pn; i += 1) {
    const p = pts[i];
    if (p[0] < lMinX) lMinX = p[0];
    if (p[0] > lMaxX) lMaxX = p[0];
    if (p[1] < lMinY) lMinY = p[1];
    if (p[1] > lMaxY) lMaxY = p[1];
  }
  if (
    lMaxX + minGap < ring.minX ||
    lMinX - minGap > ring.maxX ||
    lMaxY + minGap < ring.minY ||
    lMinY - minGap > ring.maxY
  ) {
    return false;
  }
  for (let i = 0; i < pn; i += 1) {
    if (pointInRing(pts[i][0], pts[i][1], ring)) return true;
  }
  const gapSq = minGap * minGap;
  const rn = ring.open.length;
  const segCount = closed ? pn : pn - 1;
  for (let i = 0; i < segCount; i += 1) {
    const p0 = pts[i];
    const p1 = pts[i + 1 < pn ? i + 1 : 0];
    const pMinX = Math.min(p0[0], p1[0]) - minGap;
    const pMaxX = Math.max(p0[0], p1[0]) + minGap;
    const pMinY = Math.min(p0[1], p1[1]) - minGap;
    const pMaxY = Math.max(p0[1], p1[1]) + minGap;
    for (let j = 0; j < rn; j += 1) {
      const r0 = ring.open[j];
      const r1 = ring.open[j + 1 < rn ? j + 1 : 0];
      if (
        Math.max(r0[0], r1[0]) < pMinX ||
        Math.min(r0[0], r1[0]) > pMaxX ||
        Math.max(r0[1], r1[1]) < pMinY ||
        Math.min(r0[1], r1[1]) > pMaxY
      ) {
        continue;
      }
      if (segSegMinDistSq(p0[0], p0[1], p1[0], p1[1], r0[0], r0[1], r1[0], r1[1]) < gapSq) {
        return true;
      }
    }
  }
  return false;
}

interface PolylineSampleWithNormal {
  readonly x: number;
  readonly y: number;
  readonly nx: number;
  readonly ny: number;
}

function samplePolylineWithNormals(
  pts: readonly Vec2[],
  maxStep = 1.0,
  maxSamples = 2500,
): PolylineSampleWithNormal[] {
  const n = pts.length;
  if (n <= 1) return [];
  const cum = new Float64Array(n);
  for (let i = 1; i < n; i += 1) {
    cum[i] = cum[i - 1] + dist(pts[i - 1], pts[i]);
  }
  const total = cum[n - 1];
  if (total <= 1e-9) return [];

  const count = Math.min(maxSamples, Math.max(11, Math.ceil(total / maxStep) + 1));
  const out: PolylineSampleWithNormal[] = [];
  let seg = 0;
  let lastNx = 0;
  let lastNy = 1;

  for (let k = 0; k < count; k += 1) {
    const target = (k / (count - 1)) * total;
    while (seg < n - 2 && cum[seg + 1] < target) seg += 1;
    const s0 = cum[seg];
    const span = cum[seg + 1] - s0;
    const a = pts[seg];
    const b = pts[seg + 1];
    const t = span > 1e-9 ? clamp((target - s0) / span, 0, 1) : 0;
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const segLen = Math.hypot(dx, dy);
    if (segLen > 1e-9) {
      lastNx = -dy / segLen;
      lastNy = dx / segLen;
    }
    out.push({
      x: a[0] + dx * t,
      y: a[1] + dy * t,
      nx: lastNx,
      ny: lastNy,
    });
  }
  return out;
}

function isQuayStreet(st: StreetSegment): boolean {
  const id = st.id;
  return (
    id.startsWith('st-quay-') ||
    id.startsWith('st-river-quay') ||
    id.startsWith('st-canal-quay') ||
    id === 'st-harbor-quay'
  );
}

/** Liang–Barsky 2D segment vs oriented bridge deck OBB intersection test. */
function segIntersectsBridgeDeck(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  waterCache: readonly WaterRingCache[],
  endInset: number,
  extraWidth = 0.25,
): boolean {
  for (let wi = 0; wi < waterCache.length; wi += 1) {
    const bridges = waterCache[wi].feature.bridges;
    if (!bridges || bridges.length === 0) continue;
    for (let bi = 0; bi < bridges.length; bi += 1) {
      const br = bridges[bi];
      const rawHalfLen = (br.length ?? Math.max(24, br.width * 4)) * 0.5;
      const halfLen = Math.max(1.5, rawHalfLen - endInset);
      const halfW = br.width * 0.5 + extraWidth;
      const cs = Math.cos(br.angle);
      const sn = Math.sin(br.angle);
      const dax = ax - br.position[0];
      const day = ay - br.position[1];
      const dbx = bx - br.position[0];
      const dby = by - br.position[1];
      const x0 = dax * cs + day * sn;
      const y0 = -dax * sn + day * cs;
      const x1 = dbx * cs + dby * sn;
      const y1 = -dbx * sn + dby * cs;
      const dx = x1 - x0;
      const dy = y1 - y0;

      let t0 = 0;
      let t1 = 1;
      let ok = true;

      if (Math.abs(dx) < 1e-12) {
        if (x0 < -halfLen || x0 > halfLen) ok = false;
      } else {
        const inv = 1 / dx;
        let tNear = (-halfLen - x0) * inv;
        let tFar = (halfLen - x0) * inv;
        if (tNear > tFar) {
          const tmp = tNear;
          tNear = tFar;
          tFar = tmp;
        }
        if (tNear > t0) t0 = tNear;
        if (tFar < t1) t1 = tFar;
        if (t0 > t1) ok = false;
      }

      if (ok) {
        if (Math.abs(dy) < 1e-12) {
          if (y0 < -halfW || y0 > halfW) ok = false;
        } else {
          const inv = 1 / dy;
          let tNear = (-halfW - y0) * inv;
          let tFar = (halfW - y0) * inv;
          if (tNear > tFar) {
            const tmp = tNear;
            tNear = tFar;
            tFar = tmp;
          }
          if (tNear > t0) t0 = tNear;
          if (tFar < t1) t1 = tFar;
          if (t0 > t1) ok = false;
        }
      }

      if (ok) return true;
    }
  }
  return false;
}

function pointInAnyWaterOrBridge(
  px: number,
  py: number,
  waterCache: readonly WaterRingCache[],
  endInset: number,
  extraWidth = 0.25,
): boolean {
  for (let wi = 0; wi < waterCache.length; wi += 1) {
    const wc = waterCache[wi];
    if (pointInRing(px, py, wc)) return true;
    const bridges = wc.feature.bridges;
    if (!bridges || bridges.length === 0) continue;
    for (let bi = 0; bi < bridges.length; bi += 1) {
      const br = bridges[bi];
      const rawHalfLen = (br.length ?? Math.max(24, br.width * 4)) * 0.5;
      const halfLen = Math.max(1.5, rawHalfLen - endInset);
      const halfW = br.width * 0.5 + extraWidth;
      const dx = px - br.position[0];
      const dy = py - br.position[1];
      const cs = Math.cos(br.angle);
      const sn = Math.sin(br.angle);
      const along = dx * cs + dy * sn;
      const across = -dx * sn + dy * cs;
      if (Math.abs(along) <= halfLen && Math.abs(across) <= halfW) {
        return true;
      }
    }
  }
  return false;
}

function polylineLength(pts: readonly Vec2[]): number {
  let sum = 0;
  for (let i = 1; i < pts.length; i += 1) {
    sum += dist(pts[i - 1], pts[i]);
  }
  return sum;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) * 0.5;
}

function buildWaterCache(waterFeatures: readonly StreetWaterFeature[]): WaterRingCache[] {
  const out: WaterRingCache[] = [];
  for (let i = 0; i < waterFeatures.length; i += 1) {
    const wf = waterFeatures[i];
    if (wf.polygon.length < 3) continue;
    const bb = buildRingBBox(wf.polygon);
    if (bb.open.length >= 3) {
      out.push({ ...bb, feature: wf });
    }
  }
  return out;
}

function findImperialAnchor(ctx: MorphologyHookContext): Vec2 {
  const palaces = ctx.landmarks
    .filter((lm) => lm.category === 'palace')
    .sort((a, b) => {
      const sa = PALACE_SIZE_PRIORITY[a.size] ?? 0;
      const sb = PALACE_SIZE_PRIORITY[b.size] ?? 0;
      if (sa !== sb) return sb - sa;
      return dist(a.position, ctx.center) - dist(b.position, ctx.center);
    });
  if (palaces.length > 0) {
    return palaces[0].position;
  }
  return [ctx.cx, ctx.cy];
}

function findWallContext(
  walls: readonly StreetWallRing[],
  anchor: Vec2,
): {
  outer: { wall: StreetWallRing; ring: RingBBox; area: number } | null;
  palaceWalls: Array<{ wall: StreetWallRing; ring: RingBBox }>;
  allWalls: Array<{ wall: StreetWallRing; ring: RingBBox }>;
} {
  let outer: { wall: StreetWallRing; ring: RingBBox; area: number } | null = null;
  const palaceWalls: Array<{ wall: StreetWallRing; ring: RingBBox }> = [];
  const allWalls: Array<{ wall: StreetWallRing; ring: RingBBox }> = [];

  for (let i = 0; i < walls.length; i += 1) {
    const w = walls[i];
    if (w.outerRing.length < 3) continue;
    const ring = buildRingBBox(w.outerRing);
    if (ring.open.length < 3) continue;
    const area = Math.abs(signedArea(ring.open));
    allWalls.push({ wall: w, ring });
    if (w.ringRole === 'palace') {
      palaceWalls.push({ wall: w, ring });
    }
    if (pointInRing(anchor[0], anchor[1], ring)) {
      if (!outer || area > outer.area) {
        outer = { wall: w, ring, area };
      }
    }
  }
  return { outer, palaceWalls, allWalls };
}

function computeReferenceNonFarmArea(
  ctx: MorphologyHookContext,
  outerWallArea: number | null,
): number {
  let blockArea = 0;
  for (let i = 0; i < ctx.blocks.length; i += 1) {
    const b = ctx.blocks[i];
    if (b.kind === 'farm' || b.polygon.length < 3) continue;
    blockArea += Math.abs(signedArea(stripClosingDuplicate(b.polygon)));
  }
  if (blockArea > 200) {
    return blockArea;
  }
  if (outerWallArea !== null && outerWallArea > 200) {
    return outerWallArea;
  }
  return Math.max(400, Math.PI * ctx.rx * ctx.ry * 0.85);
}

function collectLandmarkExclusionRings(landmarks: readonly RenderedCityLandmark[]): RingBBox[] {
  const out: RingBBox[] = [];
  for (let i = 0; i < landmarks.length; i += 1) {
    const lm = landmarks[i];
    if (lm.footprint.length >= 3) {
      const bb = buildRingBBox(lm.footprint);
      if (bb.open.length >= 3) out.push(bb);
    }
    if (lm.wings) {
      for (let wi = 0; wi < lm.wings.length; wi += 1) {
        const wing = lm.wings[wi];
        if (wing.length >= 3) {
          const bb = buildRingBBox(wing);
          if (bb.open.length >= 3) out.push(bb);
        }
      }
    }
  }
  return out;
}

/**
 * Generates a smooth S-shaped Three Seas chain polygon (`Beihai – Zhonghai – Nanhai`)
 * along a north–south spine, with 3 bulbous basins separated by 2 scenic waists.
 */
function buildThreeSeasPolygon(
  cx: number,
  cy: number,
  halfLen: number,
  halfWidthScale: number,
  sAmp: number,
  sideSign: -1 | 1,
  phase: number,
  ripplePhase: number,
): { closedPoly: Vec2[]; openPoly: Vec2[]; centerline: Vec2[] } | null {
  const stations = 28;
  const spine: Vec2[] = [];
  const halfWidths: number[] = [];

  for (let i = 0; i < stations; i += 1) {
    const u = -1 + (2 * i) / (stations - 1);
    const y = cy + u * halfLen;
    // Graceful S-curve shifting west/east across Beihai, Zhonghai, and Nanhai.
    const xOff =
      sideSign * Math.sin(u * Math.PI) * sAmp +
      Math.sin(u * Math.PI * 2 + phase) * (sAmp * 0.2);
    const x = cx + xOff;
    spine.push([x, y]);

    // 3 linked lobes (cos peaks at u = -0.8, 0, +0.8) with 2 narrower connecting waists.
    const lobeFactor = 0.72 + 0.34 * Math.cos(u * Math.PI * 2.5);
    const endTaper = Math.pow(Math.max(0, 1 - u * u), 0.42);
    const bankRipple = 1 + 0.06 * Math.sin(u * Math.PI * 5 + ripplePhase);
    const hw = Math.max(0.35, halfWidthScale * lobeFactor * endTaper * bankRipple);
    halfWidths.push(hw);
  }

  // Offset left and right banks along smoothed spine normals to avoid self-crossings.
  const leftBank: Vec2[] = [];
  const rightBank: Vec2[] = [];
  for (let i = 0; i < stations; i += 1) {
    const prev = spine[Math.max(0, i - 1)];
    const next = spine[Math.min(stations - 1, i + 1)];
    const tx = next[0] - prev[0];
    const ty = next[1] - prev[1];
    const tLen = Math.hypot(tx, ty) || 1;
    const nx = -ty / tLen;
    const ny = tx / tLen;
    const hw = i === 0 || i === stations - 1 ? 0 : halfWidths[i];
    if (i === 0 || i === stations - 1) {
      // Slightly rounded northern / southern tips.
      const cap = i === 0 ? -halfWidthScale * 0.16 : halfWidthScale * 0.16;
      const tip: Vec2 = roundPt([spine[i][0], spine[i][1] + cap]);
      leftBank.push(tip);
    } else {
      leftBank.push(roundPt([spine[i][0] + nx * hw, spine[i][1] + ny * hw]));
      rightBank.push(roundPt([spine[i][0] - nx * hw, spine[i][1] - ny * hw]));
    }
  }

  // Assemble continuous perimeter loop: north tip -> left bank -> south tip -> reversed right bank.
  const rawOpenPoly: Vec2[] = [
    leftBank[0],
    ...leftBank.slice(1, leftBank.length - 1),
    leftBank[leftBank.length - 1],
    ...rightBank.slice().reverse(),
  ];
  const openPoly = dedupOpenPoly(rawOpenPoly, 0.05);
  if (openPoly.length < 3) {
    return null;
  }

  // Ensure positive (CCW) orientation for clean downstream rendering / analysis.
  if (signedArea(openPoly) < 0) {
    openPoly.reverse();
  }
  if (!isSimplePolygon(openPoly)) {
    return null;
  }

  const closedPoly: Vec2[] = [...openPoly, [openPoly[0][0], openPoly[0][1]]];
  const centerline: Vec2[] = spine.map(roundPt);
  return { closedPoly, openPoly, centerline };
}

function isWithinBounds(ring: RingBBox, bounds: BBox, pad: number): boolean {
  return (
    ring.minX >= bounds[0] + pad &&
    ring.maxX <= bounds[2] - pad &&
    ring.minY >= bounds[1] + pad &&
    ring.maxY <= bounds[3] - pad
  );
}

function findCentralAxisStreets(
  streets: readonly StreetSegment[],
  anchorX: number,
  rx: number,
): StreetSegment[] {
  const scored: Array<{ st: StreetSegment; score: number; absDx: number }> = [];
  for (let i = 0; i < streets.length; i += 1) {
    const st = streets[i];
    if (st.kind !== 'arterial' || st.elevated || st.points.length < 2) continue;
    const p0 = st.points[0];
    const p1 = st.points[st.points.length - 1];
    const dx = Math.abs(p1[0] - p0[0]);
    const dy = Math.abs(p1[1] - p0[1]);
    if (dy < dx * 1.2) continue;
    const midX = (p0[0] + p1[0]) * 0.5;
    const dAxis = Math.abs(midX - anchorX);
    if (dAxis > rx * 0.25) continue;
    const score = polylineLength(st.points) - dAxis * 2.5 + (st.isLandmarkStreet ? 30 : 0);
    scored.push({ st, score, absDx: dAxis });
  }
  if (scored.length === 0) return [];
  scored.sort((a, b) => b.score - a.score);
  const locked: StreetSegment[] = [scored[0].st];
  const primaryPts = scored[0].st.points;
  const primaryMidX = (primaryPts[0][0] + primaryPts[primaryPts.length - 1][0]) * 0.5;
  const alignTol = Math.max(8, rx * 0.08);
  for (let i = 1; i < scored.length; i += 1) {
    const cand = scored[i];
    const cp = cand.st.points;
    const cMidX = (cp[0][0] + cp[cp.length - 1][0]) * 0.5;
    if (cand.absDx <= alignTol || Math.abs(cMidX - primaryMidX) <= alignTol) {
      locked.push(cand.st);
    }
  }
  return locked;
}

interface PlacementCandidate {
  readonly cx: number;
  readonly cy: number;
  readonly side: -1 | 1;
  readonly priority: number;
  readonly corridorWidth?: number;
  readonly corridorHeight?: number;
}

function buildPlacementCandidates(
  ctx: MorphologyHookContext,
  anchor: Vec2,
  wallsCtx: ReturnType<typeof findWallContext>,
  unitScale: number,
): PlacementCandidate[] {
  const candidates: PlacementCandidate[] = [];

  // 1. Corridor-aware candidates between outer city wall and palace wall enclosure.
  //    On historical imperial layouts (e.g. 1750 Qianlong Beijing), the palace sits
  //    centrally so rx * 0.28..0.38 lands directly on the palace wall rather than the
  //    open western park corridor.
  if (wallsCtx.outer && wallsCtx.palaceWalls.length > 0) {
    const o = wallsCtx.outer.ring;
    let pMinX = Infinity;
    let pMaxX = -Infinity;
    let pMinY = Infinity;
    let pMaxY = -Infinity;
    for (let i = 0; i < wallsCtx.palaceWalls.length; i += 1) {
      const pr = wallsCtx.palaceWalls[i].ring;
      if (pr.minX < pMinX) pMinX = pr.minX;
      if (pr.maxX > pMaxX) pMaxX = pr.maxX;
      if (pr.minY < pMinY) pMinY = pr.minY;
      if (pr.maxY > pMaxY) pMaxY = pr.maxY;
    }

    const minCorridorW = Math.max(18, 26 * unitScale);
    const outerH = Math.max(1, o.maxY - o.minY);
    const palaceCenterY = (pMinY + pMaxY) * 0.5;
    const westW = pMinX - o.minX;
    if (westW > minCorridorW) {
      const westMidX = (o.minX + pMinX) * 0.5;
      const westYOptions = [
        { y: o.minY + outerH * 0.24, bonus: 22 },
        { y: o.minY + outerH * 0.28, bonus: 18 },
        { y: o.minY + outerH * 0.32, bonus: 14 },
        { y: palaceCenterY - outerH * 0.22, bonus: 12 },
        { y: o.minY + outerH * 0.44, bonus: 4 },
      ];
      for (let i = 0; i < westYOptions.length; i += 1) {
        candidates.push({
          cx: westMidX,
          cy: westYOptions[i].y,
          side: -1,
          priority: 100 + westYOptions[i].bonus,
          corridorWidth: westW,
          corridorHeight: outerH,
        });
      }
      // Gentle horizontal shifts inside the western corridor in case a landmark occupies the midline.
      candidates.push(
        {
          cx: o.minX + westW * 0.38,
          cy: o.minY + outerH * 0.26,
          side: -1,
          priority: 114,
          corridorWidth: westW,
          corridorHeight: outerH,
        },
        {
          cx: o.minX + westW * 0.62,
          cy: o.minY + outerH * 0.26,
          side: -1,
          priority: 112,
          corridorWidth: westW,
          corridorHeight: outerH,
        },
      );
    }

    const eastW = o.maxX - pMaxX;
    if (eastW > minCorridorW) {
      const eastMidX = (pMaxX + o.maxX) * 0.5;
      const eastYOptions = [
        { y: o.minY + outerH * 0.44, bonus: 6 },
        { y: palaceCenterY - outerH * 0.08, bonus: 4 },
        { y: o.minY + outerH * 0.36, bonus: 2 },
        { y: palaceCenterY, bonus: 0 },
      ];
      for (let i = 0; i < eastYOptions.length; i += 1) {
        candidates.push({
          cx: eastMidX,
          cy: eastYOptions[i].y,
          side: 1,
          priority: 68 + eastYOptions[i].bonus,
          corridorWidth: eastW,
          corridorHeight: outerH,
        });
      }
    }
  }

  // 2. Relative offset candidates (for cities without a palaceWall or wider layouts).
  const offsets: Array<{ dxFrac: number; dyFrac: number; side: -1 | 1; priority: number }> = [
    { dxFrac: -0.33, dyFrac: -0.02, side: -1, priority: 98 },
    { dxFrac: -0.29, dyFrac: -0.05, side: -1, priority: 95 },
    { dxFrac: -0.37, dyFrac: 0.02, side: -1, priority: 93 },
    { dxFrac: -0.34, dyFrac: -0.1, side: -1, priority: 90 },
    { dxFrac: -0.34, dyFrac: 0.08, side: -1, priority: 88 },
    { dxFrac: -0.45, dyFrac: -0.04, side: -1, priority: 84 },
    { dxFrac: -0.58, dyFrac: -0.04, side: -1, priority: 80 },
    { dxFrac: -0.66, dyFrac: -0.06, side: -1, priority: 76 },
    { dxFrac: -0.26, dyFrac: -0.08, side: -1, priority: 74 },
    // East-side fallbacks.
    { dxFrac: 0.33, dyFrac: -0.02, side: 1, priority: 64 },
    { dxFrac: 0.29, dyFrac: -0.06, side: 1, priority: 60 },
    { dxFrac: 0.37, dyFrac: 0.03, side: 1, priority: 58 },
    { dxFrac: 0.48, dyFrac: -0.04, side: 1, priority: 54 },
    { dxFrac: 0.6, dyFrac: -0.04, side: 1, priority: 50 },
  ];
  for (let i = 0; i < offsets.length; i += 1) {
    const off = offsets[i];
    candidates.push({
      cx: anchor[0] + ctx.rx * off.dxFrac,
      cy: anchor[1] + ctx.ry * off.dyFrac,
      side: off.side,
      priority: off.priority,
    });
  }

  return candidates;
}

function findThreeSeasPlacement(
  ctx: MorphologyHookContext,
  rng: MorphologyHookContext['rng'],
  anchor: Vec2,
  unitScale: number,
  waterCache: readonly WaterRingCache[],
  wallsCtx: ReturnType<typeof findWallContext>,
  landmarkRings: readonly RingBBox[],
): { closedPoly: Vec2[]; openPoly: Vec2[]; centerline: Vec2[] } | null {
  const refArea = computeReferenceNonFarmArea(
    ctx,
    wallsCtx.outer ? wallsCtx.outer.area : null,
  );
  // Target 5%–8% of inner non-farmland area, centered softly around ~6.4%.
  const targetFrac = clamp(0.056 + rng.next() * 0.018, 0.05, 0.078);
  const targetArea = refArea * targetFrac;
  const phase = (rng.next() - 0.5) * 0.55;
  const ripplePhase = rng.next() * TWO_PI;

  const boundsPad = Math.max(4, 6 * unitScale);
  const waterGap = Math.max(2.2, 3.0 * unitScale);
  const landmarkGap = Math.max(1.8, 2.5 * unitScale);
  const wallGap = wallsCtx.outer
    ? Math.max(wallsCtx.outer.wall.thickness * 0.9 + 2.2 * unitScale, 3.5 * unitScale)
    : 0;
  const centralAxisStreets = findCentralAxisStreets(ctx.streets, anchor[0], ctx.rx);
  const candidates = buildPlacementCandidates(ctx, anchor, wallsCtx, unitScale);

  // Try full target scale first, shrinking gracefully only when tight terrain requires it.
  const areaScales = [1.0, 0.88, 0.76, 0.62, 0.48, 0.35, 0.24];
  const minHalfLen = Math.max(8, 12 * unitScale);
  const maxHalfLen = Math.max(minHalfLen, ctx.ry * 0.68);
  const minHalfW = Math.max(2.6, 3.2 * unitScale);

  let best: {
    poly: { closedPoly: Vec2[]; openPoly: Vec2[]; centerline: Vec2[] };
    score: number;
  } | null = null;

  for (let si = 0; si < areaScales.length; si += 1) {
    const scale = areaScales[si];
    const scaledTargetArea = targetArea * scale;

    for (let oi = 0; oi < candidates.length; oi += 1) {
      const off = candidates[oi];
      const cx = off.cx;
      const cy = off.cy;

      // Aspect ratio ~3.4:1 normally, elongating smoothly to stay inside wall corridors.
      let baseHalfLen = clamp(Math.sqrt(scaledTargetArea * 1.12), minHalfLen, maxHalfLen);
      const estAvgWidth = Math.max(minHalfW * 2, scaledTargetArea / Math.max(1, baseHalfLen * 2));
      let baseHalfW = clamp(estAvgWidth * 0.56, minHalfW, baseHalfLen * 0.36);

      if (off.corridorWidth !== undefined && off.corridorHeight !== undefined) {
        const usableW = Math.max(minHalfW * 2.2, off.corridorWidth - wallGap * 2.4);
        const maxCorridorHalfW = clamp(usableW * 0.36, minHalfW, baseHalfLen * 0.42);
        if (baseHalfW > maxCorridorHalfW) {
          baseHalfW = maxCorridorHalfW;
        }
        const nwCapLen = Math.min(maxHalfLen, off.corridorHeight * 0.165);
        if (baseHalfLen > nwCapLen) {
          baseHalfLen = Math.max(minHalfLen, nwCapLen);
        }
      }

      const sAmpCap =
        off.corridorWidth !== undefined
          ? Math.max(1.2, (off.corridorWidth - wallGap * 2.4 - baseHalfW * 2) * 0.28)
          : baseHalfLen * 0.22;
      const sAmp = clamp(baseHalfW * 0.72, 1.2, Math.min(baseHalfLen * 0.22, sAmpCap));

      // Compute exact unit-scaled polygon area first to match target area faithfully.
      const probe = buildThreeSeasPolygon(
        cx,
        cy,
        baseHalfLen,
        baseHalfW,
        sAmp,
        off.side,
        phase,
        ripplePhase,
      );
      if (!probe) continue;
      const probeArea = Math.abs(signedArea(probe.openPoly));
      const areaRatio = probeArea > 1 ? clamp(scaledTargetArea / probeArea, 0.55, 1.45) : 1.0;
      const maxFinalHalfW =
        off.corridorWidth !== undefined
          ? clamp((off.corridorWidth - wallGap * 2.4) * 0.36, minHalfW, baseHalfLen * 0.42)
          : baseHalfLen * 0.42;
      const finalHalfW = clamp(baseHalfW * areaRatio, minHalfW, maxFinalHalfW);
      const finalSAmp = clamp(sAmp * Math.min(1.0, areaRatio), 1.2, Math.min(baseHalfLen * 0.22, sAmpCap));

      const candidate = buildThreeSeasPolygon(
        cx,
        cy,
        baseHalfLen,
        finalHalfW,
        finalSAmp,
        off.side,
        phase,
        ripplePhase,
      );
      if (!candidate) continue;

      const candRing = buildRingBBox(candidate.openPoly);
      if (!isWithinBounds(candRing, ctx.bounds, boundsPad)) continue;

      // Hard constraint 1: zero overlap with any existing water body (plus bank gap).
      let hitsWater = false;
      for (let wi = 0; wi < waterCache.length; wi += 1) {
        if (ringsOverlapOrCloserThan(candRing, waterCache[wi], waterGap)) {
          hitsWater = true;
          break;
        }
      }
      if (hitsWater) continue;

      // Hard constraint 2: stay strictly inside outer city wall (with clearance).
      if (wallsCtx.outer) {
        const outerRing = wallsCtx.outer.ring;
        let insideOuter = true;
        for (let vi = 0; vi < candRing.open.length; vi += 1) {
          const v = candRing.open[vi];
          if (!pointInRing(v[0], v[1], outerRing)) {
            insideOuter = false;
            break;
          }
          if (minDistToRingEdges(v[0], v[1], outerRing.open) < wallGap) {
            insideOuter = false;
            break;
          }
        }
        if (!insideOuter) continue;
      }

      // Hard constraint 3: stay strictly outside every palace wall enclosure AND never cross
      // or graze any city wall segment (inner / secondary / outer rings).
      let hitsAnyWall = false;
      for (let wi = 0; wi < wallsCtx.allWalls.length; wi += 1) {
        const w = wallsCtx.allWalls[wi];
        const wGap = Math.max(w.wall.thickness * 0.8 + 2.0 * unitScale, 3.0 * unitScale);
        if (w.wall.ringRole === 'palace') {
          if (ringsOverlapOrCloserThan(candRing, w.ring, wGap)) {
            hitsAnyWall = true;
            break;
          }
          continue;
        }
        const hasSegments = Boolean(w.wall.segments && w.wall.segments.length > 0);
        const wallLines = hasSegments ? w.wall.segments! : [w.wall.outerRing];
        for (let si2 = 0; si2 < wallLines.length; si2 += 1) {
          if (ringTooCloseToPolyline(candRing, wallLines[si2], wGap, !hasSegments)) {
            hitsAnyWall = true;
            break;
          }
        }
        if (hitsAnyWall) break;
      }
      if (hitsAnyWall) continue;

      // Hard constraint 4: never cut across the locked N–S imperial central axis road(s).
      let hitsCentralAxis = false;
      for (let ai = 0; ai < centralAxisStreets.length; ai += 1) {
        const axSt = centralAxisStreets[ai];
        const axisGap = axSt.width * 0.5 + 2.5 * unitScale;
        if (ringTooCloseToPolyline(candRing, axSt.points, axisGap, false)) {
          hitsCentralAxis = true;
          break;
        }
      }
      if (hitsCentralAxis) continue;

      // Hard constraint 5: keep clear of all landmark footprints, wings, and centers.
      let hitsLandmark = false;
      for (let li = 0; li < landmarkRings.length; li += 1) {
        if (ringsOverlapOrCloserThan(candRing, landmarkRings[li], landmarkGap)) {
          hitsLandmark = true;
          break;
        }
      }
      if (hitsLandmark) continue;
      for (let li = 0; li < ctx.landmarks.length; li += 1) {
        const lmPos = ctx.landmarks[li].position;
        if (
          pointInRing(lmPos[0], lmPos[1], candRing) ||
          minDistToRingEdges(lmPos[0], lmPos[1], candRing.open) < landmarkGap
        ) {
          hitsLandmark = true;
          break;
        }
      }
      if (hitsLandmark) continue;

      // Soft scoring: prioritize northwest placement north of the palace's E–W cardinal axis
      // (historically keeping West Chang'an Avenue unobstructed like Beihai/Shichahai) and larger scale.
      const clearsCardinalAxisBonus = candRing.maxY <= anchor[1] - 26 ? 60 : candRing.maxY <= anchor[1] - 8 ? 20 : 0;
      const score = off.priority + clearsCardinalAxisBonus + scale * 120;

      if (!best || score > best.score) {
        best = { poly: candidate, score };
      }
    }

    // Stop early once we find a clean northwest placement clearing the E–W axis.
    if (best && best.score >= 150 + scale * 120) {
      break;
    }
  }

  return best ? best.poly : null;
}

/**
 * Returns sorted split parameters `t` in `(0, 1)` where segment `A -> B` crosses `open` polygon.
 * Includes exact vertex hits (inclusive `u`) so tangent/corner crossings are captured cleanly.
 */
function segmentPolygonCrossingParams(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  open: readonly Vec2[],
): number[] {
  const n = open.length;
  const rdx = bx - ax;
  const rdy = by - ay;
  const ts: number[] = [];

  for (let i = 0; i < n; i += 1) {
    const c = open[i];
    const d = open[i + 1 < n ? i + 1 : 0];
    const sdx = d[0] - c[0];
    const sdy = d[1] - c[1];
    const den = rdx * sdy - rdy * sdx;
    if (Math.abs(den) < 1e-12) continue;
    const ox = c[0] - ax;
    const oy = c[1] - ay;
    const t = (ox * sdy - oy * sdx) / den;
    const u = (ox * rdy - oy * rdx) / den;
    if (t > EPS && t < 1 - EPS && u >= -1e-6 && u <= 1 + 1e-6) {
      ts.push(t);
    }
  }

  if (ts.length <= 1) return ts;
  ts.sort((p, q) => p - q);
  const dedup: number[] = [ts[0]];
  for (let i = 1; i < ts.length; i += 1) {
    if (ts[i] - dedup[dedup.length - 1] > 1e-5) {
      dedup.push(ts[i]);
    }
  }
  return dedup;
}

function trimRunEnd(run: Vec2[], amount: number, fromStart: boolean): Vec2[] {
  if (amount <= 0 || run.length < 2) return run;
  const pts = fromStart ? run.slice() : run.slice().reverse();
  let remaining = amount;
  while (pts.length >= 2 && remaining > 0) {
    const segLen = dist(pts[0], pts[1]);
    if (segLen <= remaining + 1e-6) {
      remaining -= segLen;
      pts.shift();
    } else {
      const t = remaining / segLen;
      pts[0] = roundPt([
        pts[0][0] + (pts[1][0] - pts[0][0]) * t,
        pts[0][1] + (pts[1][1] - pts[0][1]) * t,
      ]);
      remaining = 0;
    }
  }
  if (pts.length < 2) return [];
  return fromStart ? pts : pts.reverse();
}

function clipPolylineOutsideLake(
  pts: readonly Vec2[],
  lake: RingBBox,
  shorePad: number,
  minKeepLen: number,
): Vec2[][] | null {
  if (pts.length < 2) return null;

  // Quick reject when polyline bbox does not touch lake bbox.
  let sMinX = Infinity;
  let sMinY = Infinity;
  let sMaxX = -Infinity;
  let sMaxY = -Infinity;
  for (let i = 0; i < pts.length; i += 1) {
    const p = pts[i];
    if (p[0] < sMinX) sMinX = p[0];
    if (p[0] > sMaxX) sMaxX = p[0];
    if (p[1] < sMinY) sMinY = p[1];
    if (p[1] > sMaxY) sMaxY = p[1];
  }
  if (
    sMaxX < lake.minX ||
    sMinX > lake.maxX ||
    sMaxY < lake.minY ||
    sMinY > lake.maxY
  ) {
    return null;
  }

  let enteredLake = false;
  const runs: Array<{ pts: Vec2[]; cutStart: boolean; cutEnd: boolean }> = [];
  let cur: Vec2[] = [];
  let curCutStart = false;

  const pushPt = (p: Vec2): void => {
    const rp = roundPt(p);
    const prev = cur[cur.length - 1];
    if (!prev || dist(prev, rp) > 0.05) {
      cur.push(rp);
    }
  };

  const flush = (cutEnd: boolean): void => {
    if (cur.length >= 2) {
      runs.push({ pts: cur, cutStart: curCutStart, cutEnd });
    }
    cur = [];
    curCutStart = false;
  };

  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1];
    const b = pts[i];
    const ts = segmentPolygonCrossingParams(a[0], a[1], b[0], b[1], lake.open);
    const knots = [0, ...ts, 1];
    for (let k = 1; k < knots.length; k += 1) {
      const t0 = knots[k - 1];
      const t1 = knots[k];
      const tm = (t0 + t1) * 0.5;
      const mx = a[0] + (b[0] - a[0]) * tm;
      const my = a[1] + (b[1] - a[1]) * tm;
      const inside = pointInRing(mx, my, lake);
      if (inside) {
        enteredLake = true;
        if (cur.length > 0) flush(true);
      } else {
        if (cur.length === 0 && (i > 1 || k > 1) && enteredLake) {
          curCutStart = true;
        }
        const p0: Vec2 = [a[0] + (b[0] - a[0]) * t0, a[1] + (b[1] - a[1]) * t0];
        const p1: Vec2 = [a[0] + (b[0] - a[0]) * t1, a[1] + (b[1] - a[1]) * t1];
        pushPt(p0);
        pushPt(p1);
      }
    }
  }
  flush(false);

  if (!enteredLake) return null;

  const trimmed: Vec2[][] = [];
  for (let i = 0; i < runs.length; i += 1) {
    const r = runs[i];
    let rp = r.pts;
    if (r.cutStart) rp = trimRunEnd(rp, shorePad, true);
    if (r.cutEnd) rp = trimRunEnd(rp, shorePad, false);
    if (rp.length >= 2 && polylineLength(rp) >= minKeepLen) {
      trimmed.push(rp);
    }
  }
  return trimmed;
}

function findEndpointSnapOnOther(
  px: number,
  py: number,
  self: StreetSegment,
  streets: readonly StreetSegment[],
  tol: number,
): boolean {
  const tolSq = tol * tol;
  for (let i = 0; i < streets.length; i += 1) {
    const other = streets[i];
    if (other === self || other.id === self.id || other.elevated === true) continue;
    const pts = other.points;
    if (pts.length < 2) continue;
    const thresh = Math.max(tol, (self.width + other.width) * 0.5 + 1.0);
    const thSq = thresh * thresh;
    for (let k = 1; k < pts.length; k += 1) {
      const a = pts[k - 1];
      const b = pts[k];
      if (pointToSegDistSq(px, py, a[0], a[1], b[0], b[1]) <= Math.max(tolSq, thSq)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Trims a dangling lakeside end back to the last interior intersection with another
 * ground street so clipped arterials/lanes never leave dead-end stubs pointing into water.
 */
function trimDanglingEndToLastIntersection(
  pts: readonly Vec2[],
  self: StreetSegment,
  streets: readonly StreetSegment[],
  fromEnd: boolean,
): Vec2[] | null {
  const ordered = fromEnd ? pts.slice().reverse() : pts.slice();
  if (ordered.length < 2) return null;
  let bestTGlobal: { segIdx: number; pt: Vec2 } | null = null;
  for (let k = 0; k < ordered.length - 1; k += 1) {
    const a = ordered[k];
    const b = ordered[k + 1];
    let bestTOnSeg = Infinity;
    let bestPt: Vec2 | null = null;
    for (let i = 0; i < streets.length; i += 1) {
      const other = streets[i];
      if (other === self || other.id === self.id || other.elevated === true) continue;
      const op = other.points;
      if (op.length < 2) continue;
      for (let j = 1; j < op.length; j += 1) {
        const hit = segIntersectParams(a[0], a[1], b[0], b[1], op[j - 1][0], op[j - 1][1], op[j][0], op[j][1]);
        if (hit && hit[0] > 1e-4 && hit[0] < bestTOnSeg) {
          bestTOnSeg = hit[0];
          bestPt = roundPt([a[0] + (b[0] - a[0]) * hit[0], a[1] + (b[1] - a[1]) * hit[0]]);
        }
      }
    }
    if (bestPt) {
      bestTGlobal = { segIdx: k, pt: bestPt };
      break;
    }
  }
  if (!bestTGlobal) return null;
  const trimmed = [bestTGlobal.pt, ...ordered.slice(bestTGlobal.segIdx + 1)];
  if (trimmed.length < 2 || polylineLength(trimmed) < 1.5) return null;
  return fromEnd ? trimmed.reverse() : trimmed;
}

function truncateStreetsCrossingLake(
  streets: StreetSegment[],
  lake: RingBBox,
  unitScale: number,
): void {
  const minKeepLen = Math.max(2.0, 3.2 * unitScale);
  const additions: StreetSegment[] = [];
  const clippedIds = new Set<string>();

  for (let i = streets.length - 1; i >= 0; i -= 1) {
    const st = streets[i];
    if (st.points.length <= 1) continue;
    if (st.elevated === true) continue;
    if (st.kind === 'rail') continue;
    if (st.style === 'monumental_bridge' || st.style === 'viaduct') continue;
    if (st.id.startsWith('st-bridge-') || st.id.startsWith('st-ext-')) continue;

    const shorePad = Math.max(st.width * 0.52 + 0.6 * unitScale, 1.2 * unitScale);
    const clipped = clipPolylineOutsideLake(st.points, lake, shorePad, minKeepLen);
    if (clipped === null) continue;

    clippedIds.add(st.id);
    if (clipped.length === 0) {
      streets.splice(i, 1);
      continue;
    }

    let bestIdx = 0;
    let bestLen = polylineLength(clipped[0]);
    for (let k = 1; k < clipped.length; k += 1) {
      const len = polylineLength(clipped[k]);
      if (len > bestLen) {
        bestLen = len;
        bestIdx = k;
      }
    }
    st.points = clipped[bestIdx];
    for (let k = 0; k < clipped.length; k += 1) {
      if (k === bestIdx) continue;
      const splitId = `${st.id}-imp-c${k}`;
      clippedIds.add(splitId);
      additions.push({
        ...st,
        id: splitId,
        points: clipped[k],
      });
    }
  }

  for (let i = 0; i < additions.length; i += 1) {
    streets.push(additions[i]);
  }

  if (clippedIds.size === 0) return;

  // Track ONLY clipped streets plus neighbors whose endpoints actually touched a
  // removed/trimmed segment so healthy untouched passages are never truncated.
  const snapTol = Math.max(2.6, 2.2 * unitScale);
  const affectedIds = new Set<string>(clippedIds);
  const markTouchingNeighbors = (pts: readonly Vec2[]): void => {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < pts.length; i += 1) {
      if (pts[i][0] < minX) minX = pts[i][0];
      if (pts[i][0] > maxX) maxX = pts[i][0];
      if (pts[i][1] < minY) minY = pts[i][1];
      if (pts[i][1] > maxY) maxY = pts[i][1];
    }
    const pad = snapTol + 4;
    for (let i = 0; i < streets.length; i += 1) {
      const s = streets[i];
      if (affectedIds.has(s.id)) continue;
      if (s.kind === 'arterial' || s.elevated === true) continue;
      if (!s.id.startsWith('st-sub-') && !s.id.startsWith('st-hutong-')) continue;
      const p0 = s.points[0];
      const p1 = s.points[s.points.length - 1];
      if (!p0 || !p1) continue;
      const near0 = p0[0] >= minX - pad && p0[0] <= maxX + pad && p0[1] >= minY - pad && p0[1] <= maxY + pad;
      const near1 = p1[0] >= minX - pad && p1[0] <= maxX + pad && p1[1] >= minY - pad && p1[1] <= maxY + pad;
      if (!near0 && !near1) continue;
      for (let k = 1; k < pts.length; k += 1) {
        const a = pts[k - 1];
        const b = pts[k];
        const thSq = (snapTol + s.width * 0.5 + 1.0) ** 2;
        if (
          (near0 && pointToSegDistSq(p0[0], p0[1], a[0], a[1], b[0], b[1]) <= thSq) ||
          (near1 && pointToSegDistSq(p1[0], p1[1], a[0], a[1], b[0], b[1]) <= thSq)
        ) {
          affectedIds.add(s.id);
          break;
        }
      }
    }
  };
  for (let i = 0; i < streets.length; i += 1) {
    if (clippedIds.has(streets[i].id)) markTouchingNeighbors(streets[i].points);
  }
  for (let pass = 0; pass < 12; pass += 1) {
    let changed = false;
    for (let i = streets.length - 1; i >= 0; i -= 1) {
      const st = streets[i];
      if (!affectedIds.has(st.id)) continue;
      if (st.points.length < 2) {
        markTouchingNeighbors(st.points);
        streets.splice(i, 1);
        changed = true;
        continue;
      }
      let c0 = findEndpointSnapOnOther(st.points[0][0], st.points[0][1], st, streets, snapTol);
      let last = st.points[st.points.length - 1];
      let c1 = findEndpointSnapOnOther(last[0], last[1], st, streets, snapTol);
      if (c0 && c1) continue;

      if (!c0 && clippedIds.has(st.id)) {
        const trimmed = trimDanglingEndToLastIntersection(st.points, st, streets, false);
        if (trimmed) {
          markTouchingNeighbors(st.points);
          st.points = trimmed;
          changed = true;
        }
      }
      if (!c1 && st.points.length >= 2 && clippedIds.has(st.id)) {
        const trimmed = trimDanglingEndToLastIntersection(st.points, st, streets, true);
        if (trimmed) {
          markTouchingNeighbors(st.points);
          st.points = trimmed;
          changed = true;
        }
      }
      last = st.points[st.points.length - 1];
      c0 = findEndpointSnapOnOther(st.points[0][0], st.points[0][1], st, streets, snapTol);
      c1 = findEndpointSnapOnOther(last[0], last[1], st, streets, snapTol);
      const len = polylineLength(st.points);
      if (
        (!c0 && !c1) ||
        ((!c0 || !c1) && (st.kind === 'passage' || len < 36))
      ) {
        markTouchingNeighbors(st.points);
        streets.splice(i, 1);
        changed = true;
      }
    }
    if (!changed) break;
  }

  // Final pass: remove any orphaned L3/L4 fragment no longer connected to the L1/L2 backbone.
  const backboneIds = new Set<string>();
  const adj = new Map<string, string[]>();
  const link = (a: string, b: string) => {
    let la = adj.get(a);
    if (!la) {
      la = [];
      adj.set(a, la);
    }
    la.push(b);
  };
  const ground = streets.filter((s) => s.elevated !== true && s.points.length >= 2);
  for (let i = 0; i < ground.length; i += 1) {
    const s = ground[i];
    if (s.kind === 'arterial' || s.kind === 'street') backboneIds.add(s.id);
    const p0 = s.points[0];
    const p1 = s.points[s.points.length - 1];
    for (let j = 0; j < ground.length; j += 1) {
      if (i === j) continue;
      const o = ground[j];
      const thSq = Math.pow(Math.max(snapTol, (s.width + o.width) * 0.5 + 1.0), 2);
      const op = o.points;
      let touch = false;
      for (let k = 1; k < op.length; k += 1) {
        const a = op[k - 1];
        const b = op[k];
        if (
          pointToSegDistSq(p0[0], p0[1], a[0], a[1], b[0], b[1]) <= thSq ||
          pointToSegDistSq(p1[0], p1[1], a[0], a[1], b[0], b[1]) <= thSq
        ) {
          touch = true;
          break;
        }
      }
      if (touch) {
        link(s.id, o.id);
        link(o.id, s.id);
      }
    }
  }
  const reached = new Set<string>(backboneIds);
  const queue = Array.from(backboneIds);
  for (let h = 0; h < queue.length; h += 1) {
    const nbs = adj.get(queue[h]);
    if (!nbs) continue;
    for (let k = 0; k < nbs.length; k += 1) {
      if (!reached.has(nbs[k])) {
        reached.add(nbs[k]);
        queue.push(nbs[k]);
      }
    }
  }
  for (let i = streets.length - 1; i >= 0; i -= 1) {
    const s = streets[i];
    if ((s.kind === 'alley' || s.kind === 'passage') && !reached.has(s.id)) {
      streets.splice(i, 1);
    }
  }
}

/**
 * Checks whether a street polyline crosses any water polygon, touches any bridge deck OBB,
 * or would place either bilateral avenue tree row (`±alleeOffset`) inside water/bridge decks.
 * Only skips degenerate polylines (`pts.length <= 1`).
 */
function isStreetUnsafeForAllee(
  st: StreetSegment,
  waterCache: readonly WaterRingCache[],
  alleeOffset: number,
): boolean {
  const pts = st.points;
  if (!pts || pts.length <= 1) return true;
  if (waterCache.length === 0) return false;

  const endInset = isQuayStreet(st) ? 1.8 : 0.45;

  // 1. Exact segment-vs-water-edge and segment-vs-bridge-OBB checks (catches arbitrary-length 2-pt roads).
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1];
    const b = pts[i];
    const sMinX = Math.min(a[0], b[0]);
    const sMaxX = Math.max(a[0], b[0]);
    const sMinY = Math.min(a[1], b[1]);
    const sMaxY = Math.max(a[1], b[1]);
    for (let wi = 0; wi < waterCache.length; wi += 1) {
      const wc = waterCache[wi];
      if (sMaxX >= wc.minX && sMinX <= wc.maxX && sMaxY >= wc.minY && sMinY <= wc.maxY) {
        if (segmentPolygonCrossingParams(a[0], a[1], b[0], b[1], wc.open).length > 0) {
          return true;
        }
      }
    }
    if (segIntersectsBridgeDeck(a[0], a[1], b[0], b[1], waterCache, endInset, 0.25)) {
      return true;
    }
  }

  // 2. Dense <= 1.0u interior sampling of centerline AND bilateral avenue tree row offsets.
  const samples = samplePolylineWithNormals(pts, 1.0, 2500);
  if (samples.length === 0) return true;
  const start = samples.length >= 3 ? 1 : 0;
  const end = samples.length >= 3 ? samples.length - 1 : samples.length;
  for (let i = start; i < end; i += 1) {
    const s = samples[i];
    if (pointInAnyWaterOrBridge(s.x, s.y, waterCache, endInset, 0.25)) {
      return true;
    }
    if (alleeOffset > 0) {
      const lx = s.x + s.nx * alleeOffset;
      const ly = s.y + s.ny * alleeOffset;
      const rx = s.x - s.nx * alleeOffset;
      const ry = s.y - s.ny * alleeOffset;
      if (
        pointInAnyWaterOrBridge(lx, ly, waterCache, endInset, 0.25) ||
        pointInAnyWaterOrBridge(rx, ry, waterCache, endInset, 0.25)
      ) {
        return true;
      }
    }
  }
  return false;
}

function isHardExcludedAlleeStreet(st: StreetSegment): boolean {
  if (!st.points || st.points.length <= 1) return true;
  if (st.elevated === true) return true;
  if (st.kind === 'rail') return true;
  if (st.style === 'monumental_bridge' || st.style === 'viaduct') return true;
  if (st.id.startsWith('st-bridge-') || st.id.startsWith('st-ext-')) return true;
  return false;
}

function tagImperialTreeAllees(
  ctx: MorphologyHookContext,
  anchor: Vec2,
  unitScale: number,
  waterCache: readonly WaterRingCache[],
): void {
  const alreadyWidenedArray = widenedImperialStreetArrays.has(ctx.streets);
  const mpu =
    Number.isFinite(ctx.metersPerUnit) && ctx.metersPerUnit > 0 ? ctx.metersPerUnit : 2.0;
  const rScale = clamp(1.4 / Math.max(0.01, mpu), 0.35, 1.15);
  const alleeOffsetFor = (w: number): number => w * 0.5 + Math.max(1.4, 2.3 * rScale);

  // Clean up any pre-existing or unsafe `treeAllee` tags across ALL streets.
  for (let i = 0; i < ctx.streets.length; i += 1) {
    const st = ctx.streets[i];
    if (st.treeAllee !== true) continue;
    if (
      isHardExcludedAlleeStreet(st) ||
      isStreetUnsafeForAllee(st, waterCache, alleeOffsetFor(st.width))
    ) {
      delete st.treeAllee;
    }
  }

  // Measure L3 reference width (alley/passage median, fallback street median).
  const l3Widths: number[] = [];
  for (let i = 0; i < ctx.streets.length; i += 1) {
    const s = ctx.streets[i];
    if (s.kind === 'alley' || s.kind === 'passage') {
      l3Widths.push(s.width);
    }
  }
  if (l3Widths.length === 0) {
    for (let i = 0; i < ctx.streets.length; i += 1) {
      const s = ctx.streets[i];
      if (s.kind === 'street') l3Widths.push(s.width);
    }
  }
  const refL3 = l3Widths.length > 0 ? Math.max(0.7, median(l3Widths)) : clamp(1.5 * unitScale, 0.85, 2.2);
  // Guarantee L1:L3 >= 4.5:1 while keeping promoted imperial avenues strictly within [16, 23.2]m.
  const hardWidthCapU = 23.2 / Math.max(0.01, mpu);
  const maxImperialWidth = Math.min(Math.max(13.5, refL3 * 5.0), hardWidthCapU);
  const targetWidth = r2(
    clamp(
      Math.max(refL3 * 4.65, 4.6 * unitScale),
      Math.min(3.5 * unitScale, maxImperialWidth),
      maxImperialWidth,
    ),
  );

  const nsCandidates: Array<{ st: StreetSegment; score: number; absDx: number }> = [];
  const ewCandidates: Array<{ st: StreetSegment; score: number }> = [];
  const otherCandidates: Array<{ st: StreetSegment; score: number }> = [];

  for (let i = 0; i < ctx.streets.length; i += 1) {
    const st = ctx.streets[i];
    if (st.kind !== 'arterial') continue;
    if (isHardExcludedAlleeStreet(st)) continue;

    const alreadyTagged =
      alreadyWidenedArray ||
      widenedImperialStreetObjects.has(st) ||
      st.treeAllee === true;
    const candidateWidth = alreadyTagged
      ? st.width
      : r2(clamp(Math.max(st.width * 1.15, targetWidth), st.width, maxImperialWidth));

    if (isStreetUnsafeForAllee(st, waterCache, alleeOffsetFor(candidateWidth))) {
      continue;
    }

    const p0 = st.points[0];
    const p1 = st.points[st.points.length - 1];
    const dx = Math.abs(p1[0] - p0[0]);
    const dy = Math.abs(p1[1] - p0[1]);
    const len = polylineLength(st.points);
    const mid = st.points[st.points.length >> 1];
    const dAxisX = Math.abs(mid[0] - anchor[0]);
    const dAxisY = Math.abs(mid[1] - anchor[1]);
    const landmarkBonus = st.isLandmarkStreet ? 28 : st.name ? 12 : 0;

    if (dy >= dx * 1.15) {
      const centrality = clamp(1 - dAxisX / Math.max(1, ctx.rx), 0, 1) * 55;
      nsCandidates.push({
        st,
        score: len + centrality + landmarkBonus,
        absDx: dAxisX,
      });
    } else if (dx >= dy * 1.15) {
      // Favor Chang'an-style east–west boulevards running near or south of the palace core.
      const changanBias =
        mid[1] >= anchor[1] - ctx.ry * 0.25 && mid[1] <= anchor[1] + ctx.ry * 0.45 ? 24 : 0;
      const centrality = clamp(1 - dAxisY / Math.max(1, ctx.ry), 0, 1) * 40;
      ewCandidates.push({
        st,
        score: len + centrality + changanBias + landmarkBonus,
      });
    } else {
      const dCenter = Math.hypot(mid[0] - anchor[0], mid[1] - anchor[1]);
      const centrality = clamp(1 - dCenter / Math.max(1, Math.hypot(ctx.rx, ctx.ry)), 0, 1) * 35;
      otherCandidates.push({ st, score: len + centrality + landmarkBonus });
    }
  }

  nsCandidates.sort((a, b) => b.score - a.score);
  ewCandidates.sort((a, b) => b.score - a.score);
  otherCandidates.sort((a, b) => b.score - a.score);

  const selected: StreetSegment[] = [];
  if (nsCandidates.length > 0) {
    selected.push(nsCandidates[0].st);
    // Include the paired northern/southern segment if the central axis is split by the palace.
    for (let i = 1; i < nsCandidates.length; i += 1) {
      if (nsCandidates[i].absDx <= Math.max(8, ctx.rx * 0.08)) {
        selected.push(nsCandidates[i].st);
        break;
      }
    }
  }

  const ewTargetCount = Math.min(4, ewCandidates.length);
  for (let i = 0; i < ewTargetCount; i += 1) {
    selected.push(ewCandidates[i].st);
  }

  if (selected.length === 0 && otherCandidates.length > 0) {
    const fallbackCount = Math.min(3, otherCandidates.length);
    for (let i = 0; i < fallbackCount; i += 1) {
      selected.push(otherCandidates[i].st);
    }
  }

  for (let i = 0; i < selected.length; i += 1) {
    const st = selected[i];
    const wasAlreadyTagged =
      alreadyWidenedArray ||
      widenedImperialStreetObjects.has(st) ||
      st.treeAllee === true;
    st.treeAllee = true;
    if (!st.style || st.style === 'normal') {
      st.style = 'grand_avenue';
    }
    if (!wasAlreadyTagged) {
      st.width = r2(
        clamp(Math.max(st.width * 1.15, targetWidth), st.width, maxImperialWidth),
      );
      widenedImperialStreetObjects.add(st);
    }
  }

  widenedImperialStreetArrays.add(ctx.streets);
}

/**
 * Applies macro imperial-grid morphology enrichments:
 * 1. Carves the S-shaped connected Three Seas lake chain (`wf-imp-three-seas`, 「太液三海」)
 *    safely west of the palace / center (or east / scaled pond if blocked), truncating
 *    crossing non-bridge ground streets before the embankment.
 * 2. Promotes the core N–S imperial axis and 2–4 E–W Chang'an arterials to tree-lined
 *    grand avenues (`treeAllee: true`, `L1:L3 >= 4.5:1`), strictly excluding water/bridge spans.
 */
export function applyImperialMacro(ctx: MorphologyHookContext): void {
  const rng = ctx.rng.fork('imperial-macro');
  const mpu =
    Number.isFinite(ctx.metersPerUnit) && ctx.metersPerUnit > 0 ? ctx.metersPerUnit : 2.0;
  const unitScale = clamp(2.0 / mpu, 0.34, 1.35);

  const anchor = findImperialAnchor(ctx);
  const existingWaterCache = buildWaterCache(ctx.waterFeatures);

  // 1. Idempotent Three Seas / Shichahai lake chain generation.
  const hasThreeSeas = ctx.waterFeatures.some((wf) => wf.id === IMPERIAL_THREE_SEAS_ID);
  if (!hasThreeSeas) {
    const wallsCtx = findWallContext(ctx.walls, anchor);
    const landmarkRings = collectLandmarkExclusionRings(ctx.landmarks);
    const lake = findThreeSeasPlacement(
      ctx,
      rng,
      anchor,
      unitScale,
      existingWaterCache,
      wallsCtx,
      landmarkRings,
    );
    if (lake) {
      const lakeRing = buildRingBBox(lake.openPoly);
      truncateStreetsCrossingLake(ctx.streets, lakeRing, unitScale);
      // Note: StreetWaterFeature in schema/engine-contract.ts omits `name`,
      // so the display label IMPERIAL_THREE_SEAS_LABEL ('太液三海') is kept as a constant.
      const threeSeas: StreetWaterFeature = {
        id: IMPERIAL_THREE_SEAS_ID,
        kind: 'pond',
        polygon: lake.closedPoly,
        centerline: lake.centerline,
      };
      ctx.waterFeatures.push(threeSeas);
    }
  }

  // 2. Rebuild water cache (including the newly carved Three Seas) and tag imperial tree allees.
  const updatedWaterCache = buildWaterCache(ctx.waterFeatures);
  tagImperialTreeAllees(ctx, anchor, unitScale, updatedWaterCache);
}
