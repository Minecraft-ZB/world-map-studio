/**
 * World Map Studio — Haussmann Baroque Macro Skeleton (`src/generators/city/morphologies/haussmannMacro.ts`)
 *
 * Constructs the signature Parisian Place de l'Étoile macro armature:
 * 1. One 24-segment circular arterial distribution ring (`st-hau-etoile-ring`).
 * 2. 6–8 ruler-straight tree-lined radiating boulevards (`st-hau-spoke-*`)
 *    terminating strictly at the outer perimeter of the ring (adjacent angle >= 45°,
 *    never crossing the center to form acute scissor intersections).
 * 3. Smooth clipping of pre-existing streets intruding inside `R * 0.88` onto the ring edge,
 *    plus promotion of 4–6 core existing arterials to tree-lined boulevards (L1:L3 >= 3.8:1).
 * 4. Central triumphal arch monument (if vacant) and `terre-pleins` wedge tree clusters
 *    planted along the outer ring edge between every adjacent spoke pair.
 *
 * Zero circular dependencies: imports only `types.ts`, `schema/*`, `engine/geometry`,
 * and `../cityGeometry`.
 */

import { clamp, dist, polygonCentroid } from '../../../engine/geometry';
import type {
  RenderedCityLandmark,
  StreetSegment,
  StreetTreeDot,
  StreetWaterFeature,
} from '../../../schema/engine-contract';
import type { BBox, Vec2 } from '../../../schema/types';
import { segIntersectParams } from '../cityGeometry';
import type { MorphologyHookContext } from './types';

export const HAUSSMANN_ETOILE_RING_ID = 'st-hau-etoile-ring';
export const HAUSSMANN_SPOKE_PREFIX = 'st-hau-spoke-';
export const HAUSSMANN_MONUMENT_ID = 'lm-hau-etoile-arch';
export const HAUSSMANN_TERRE_PLEIN_CLUSTER_ID = 'hau-etoile-terre-plein';

const ETOILE_RING_SEGMENTS = 24;
const TWO_PI = Math.PI * 2;
const MIN_SPOKE_GAP_RAD = (45 * Math.PI) / 180;
const EPS = 1e-6;

const HAUSMANN_SPOKE_NAMES: readonly string[] = [
  'Avenue de la Grande-Armée',
  'Avenue des Champs-Élysées',
  'Avenue Foch',
  'Avenue Victor-Hugo',
  'Avenue Kléber',
  'Avenue Marceau',
  "Avenue d'Iéna",
  'Avenue Friedland',
];

const LANDMARK_HUB_PRIORITY: Readonly<Record<string, number>> = {
  palace: 5,
  cathedral: 4,
  market: 3,
  academy: 2,
  library: 2,
  guardhouse: 1,
};

const LANDMARK_SIZE_PRIORITY: Readonly<Record<string, number>> = {
  monumental: 4,
  large: 3,
  medium: 2,
  small: 1,
};

function r2(v: number): number {
  return Math.round(v * 100) / 100;
}

function roundPt(p: Vec2): Vec2 {
  return [r2(p[0]), r2(p[1])];
}

function normalizeAngle(rad: number): number {
  let a = rad % TWO_PI;
  if (a < 0) a += TWO_PI;
  return a;
}

function polylineLength(pts: readonly Vec2[]): number {
  let sum = 0;
  for (let i = 1; i < pts.length; i += 1) {
    sum += dist(pts[i - 1], pts[i]);
  }
  return sum;
}

function pointToSegDist(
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
  if (l2 <= 1e-12) return Math.hypot(px - ax, py - ay);
  const t = clamp(((px - ax) * dx + (py - ay) * dy) / l2, 0, 1);
  return Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
}

function pointInPoly(x: number, y: number, ring: readonly Vec2[]): boolean {
  const n = ring.length;
  if (n < 3) return false;
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i, i += 1) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-15) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function pointInAnyWater(
  x: number,
  y: number,
  waterFeatures: readonly StreetWaterFeature[],
  includeRivers: boolean,
): boolean {
  for (let i = 0; i < waterFeatures.length; i += 1) {
    const wf = waterFeatures[i];
    if (!includeRivers && (wf.kind === 'river' || wf.kind === 'canal')) continue;
    if (wf.polygon.length >= 3 && pointInPoly(x, y, wf.polygon)) {
      return true;
    }
  }
  return false;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) * 0.5;
}

function resolveOuterWallRing(
  ctx: MorphologyHookContext,
  hx: number,
  hy: number,
): { ring: Vec2[]; thickness: number } | null {
  let best: { ring: Vec2[]; thickness: number; areaSpan: number } | null = null;
  for (let i = 0; i < ctx.walls.length; i += 1) {
    const w = ctx.walls[i];
    if (w.outerRing.length < 3) continue;
    if (!pointInPoly(hx, hy, w.outerRing)) continue;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let j = 0; j < w.outerRing.length; j += 1) {
      const p = w.outerRing[j];
      if (p[0] < minX) minX = p[0];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] < minY) minY = p[1];
      if (p[1] > maxY) maxY = p[1];
    }
    const areaSpan = (maxX - minX) * (maxY - minY);
    if (!best || areaSpan > best.areaSpan) {
      best = { ring: w.outerRing, thickness: w.thickness, areaSpan };
    }
  }
  return best ? { ring: best.ring, thickness: best.thickness } : null;
}

function estimateLandmarkRadius(lm: RenderedCityLandmark): number {
  let maxR = lm.size === 'monumental' ? 28 : lm.size === 'large' ? 18 : 10;
  const px = lm.position[0];
  const py = lm.position[1];
  const checkRing = (ring?: readonly Vec2[]): void => {
    if (!ring) return;
    for (let i = 0; i < ring.length; i += 1) {
      const d = Math.hypot(ring[i][0] - px, ring[i][1] - py);
      if (d > maxR) maxR = d;
    }
  };
  checkRing(lm.footprint);
  if (lm.wings) {
    for (let wi = 0; wi < lm.wings.length; wi += 1) checkRing(lm.wings[wi]);
  }
  return maxR;
}

function selectHubCenter(
  ctx: MorphologyHookContext,
  ringR: number,
  rng: MorphologyHookContext['rng'],
): Vec2 {
  const [minX, minY, maxX, maxY] = ctx.bounds;
  const margin = Math.max(ringR * 1.4, 8);
  const candidates: Vec2[] = [];

  // Identify major monumental/large landmarks (palace / cathedral) that the Étoile ring
  // must sit CLEAR of — mirroring real Place de l'Étoile placed NW of the Louvre.
  const majorLandmarks = ctx.landmarks
    .filter((lm) => lm.size === 'monumental' || lm.size === 'large' || lm.category === 'palace' || lm.category === 'cathedral')
    .map((lm) => ({ lm, radius: estimateLandmarkRadius(lm) }));

  const rankedLandmarks = ctx.landmarks
    .slice()
    .sort((a, b) => {
      const sa = (LANDMARK_HUB_PRIORITY[a.category] ?? 0) * 10 + (LANDMARK_SIZE_PRIORITY[a.size] ?? 0);
      const sb = (LANDMARK_HUB_PRIORITY[b.category] ?? 0) * 10 + (LANDMARK_SIZE_PRIORITY[b.size] ?? 0);
      if (sa !== sb) return sb - sa;
      return dist(a.position, ctx.center) - dist(b.position, ctx.center);
    });

  if (rankedLandmarks.length > 0) {
    const primary = rankedLandmarks[0];
    const primaryR = estimateLandmarkRadius(primary);
    // Explicitly test open NW / W / N-W / SW plaza sites clear of the palace compound.
    const clearDist = primaryR + ringR + 34;
    const preferredAngles = [
      -Math.PI * 0.78, // NW (classic Parisian Champs-Élysées / Étoile axis)
      Math.PI,          // W
      -Math.PI * 0.62,  // NNW
      Math.PI * 0.78,   // SW
      -Math.PI * 0.25,  // NE
      0,                // E
    ];
    for (let ai = 0; ai < preferredAngles.length; ai += 1) {
      const ang = preferredAngles[ai];
      candidates.push([
        primary.position[0] + Math.cos(ang) * clearDist,
        primary.position[1] + Math.sin(ang) * clearDist,
      ]);
    }
    const baseDir = rng.next() * TWO_PI;
    candidates.push([
      primary.position[0] + Math.cos(baseDir) * clearDist,
      primary.position[1] + Math.sin(baseDir) * clearDist,
    ]);
  }

  // Fallback center candidate (heavily penalized if occupied by a monumental palace).
  candidates.push([ctx.cx, ctx.cy]);

  // Spiral dry-land fallback candidates around coreCenter (handles through-rivers like the Seine).
  const maxSpiralR = Math.max(ringR * 3.5, Math.min(ctx.rx, ctx.ry) * 0.72);
  for (let r = ringR * 1.1; r <= maxSpiralR; r += Math.max(ringR * 0.65, 10)) {
    for (let k = 0; k < 12; k += 1) {
      const ang = (k / 12) * TWO_PI;
      candidates.push([ctx.cx + Math.cos(ang) * r, ctx.cy + Math.sin(ang) * r]);
    }
  }

  let bestPt: Vec2 = [ctx.cx, ctx.cy];
  let bestScore = -Infinity;

  for (let i = 0; i < candidates.length; i += 1) {
    const [px, py] = candidates[i];
    if (
      px < minX + margin ||
      px > maxX - margin ||
      py < minY + margin ||
      py > maxY - margin
    ) {
      continue;
    }

    let score = 0;
    const dCore = Math.hypot(px - ctx.cx, py - ctx.cy);
    score -= (dCore / Math.max(1, Math.min(ctx.rx, ctx.ry))) * 22;

    // Gentle NW/W quadrant preference (Place de l'Étoile sits NW of Louvre).
    if (px < ctx.cx && py <= ctx.cy) score += 10;
    else if (px < ctx.cx) score += 5;

    // Strong penalty if hub, inner ring, or outer spoke zone samples lie in water.
    if (pointInAnyWater(px, py, ctx.waterFeatures, true)) {
      score -= 140;
    }
    let waterSamples = 0;
    for (let k = 0; k < 8; k += 1) {
      const ang = (k / 8) * TWO_PI;
      const sx = px + Math.cos(ang) * ringR * 0.92;
      const sy = py + Math.sin(ang) * ringR * 0.92;
      if (pointInAnyWater(sx, sy, ctx.waterFeatures, true)) {
        waterSamples += 1;
      }
    }
    score -= waterSamples * 14;

    let outerWaterSamples = 0;
    for (let k = 0; k < 12; k += 1) {
      const ang = (k / 12) * TWO_PI;
      const sx = px + Math.cos(ang) * ringR * 1.55;
      const sy = py + Math.sin(ang) * ringR * 1.55;
      if (pointInAnyWater(sx, sy, ctx.waterFeatures, true)) {
        outerWaterSamples += 1;
      }
    }
    score -= outerWaterSamples * 8;

    // Prefer sitting inside city walls when walls exist.
    if (ctx.walls.length > 0) {
      let insideAnyWall = false;
      for (let wi = 0; wi < ctx.walls.length; wi += 1) {
        if (pointInPoly(px, py, ctx.walls[wi].outerRing)) {
          insideAnyWall = true;
          break;
        }
      }
      score += insideAnyWall ? 35 : -50;
    }

    // HARD clearance from existing monumental/large palace or cathedral footprints so the
    // palace never swallows the Étoile ring or spoke intersections!
    for (let li = 0; li < majorLandmarks.length; li += 1) {
      const { lm, radius } = majorLandmarks[li];
      const dl = dist([px, py], lm.position);
      const minClear = radius + ringR + 30;
      if (dl < minClear) {
        const deficit = minClear - dl;
        score -= 220 + deficit * 2.5;
      }
    }

    // Mild preference against minor landmarks directly inside the ring.
    for (let li = 0; li < ctx.landmarks.length; li += 1) {
      const lm = ctx.landmarks[li];
      if (lm.size === 'monumental' || lm.size === 'large' || lm.category === 'palace' || lm.category === 'cathedral') {
        continue;
      }
      const dl = dist([px, py], lm.position);
      if (dl < ringR * 0.9) {
        score -= 18;
      }
    }

    if (score > bestScore) {
      bestScore = score;
      bestPt = [px, py];
    }
  }

  return roundPt(bestPt);
}

function crossingAngleDeg(ux1: number, uy1: number, ux2: number, uy2: number): number {
  const cos = clamp(Math.abs(ux1 * ux2 + uy1 * uy2), 0, 1);
  return (Math.acos(cos) * 180) / Math.PI;
}

interface ExistingArterialSeg {
  ax: number;
  ay: number;
  bx: number;
  by: number;
  ux: number;
  uy: number;
}

function collectExistingArterialSegs(streets: readonly StreetSegment[]): ExistingArterialSeg[] {
  const out: ExistingArterialSeg[] = [];
  for (let i = 0; i < streets.length; i += 1) {
    const st = streets[i];
    if (st.kind !== 'arterial') continue;
    if (st.id === HAUSSMANN_ETOILE_RING_ID || st.id.startsWith(HAUSSMANN_SPOKE_PREFIX)) continue;
    const pts = st.points;
    for (let j = 1; j < pts.length; j += 1) {
      const a = pts[j - 1];
      const b = pts[j];
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const len = Math.hypot(dx, dy);
      if (len < 1e-4) continue;
      out.push({ ax: a[0], ay: a[1], bx: b[0], by: b[1], ux: dx / len, uy: dy / len });
    }
  }
  return out;
}

/**
 * Evaluates a spoke ray against existing arterial segments beyond `ringR * 1.01`.
 * Returns crossing stats and the nearest acute (< minAngleDeg) intersection distance.
 */
function inspectSpokeArterialCrossings(
  hx: number,
  hy: number,
  ux: number,
  uy: number,
  ringR: number,
  endDist: number,
  segs: readonly ExistingArterialSeg[],
  minAngleDeg: number,
): { acuteCount: number; minAngleDeg: number; firstAcuteDist: number | null } {
  const sx = hx + ux * ringR;
  const sy = hy + uy * ringR;
  const ex = hx + ux * endDist;
  const ey = hy + uy * endDist;
  const span = endDist - ringR;
  if (span <= 0.5) {
    return { acuteCount: 0, minAngleDeg: 90, firstAcuteDist: null };
  }
  let acuteCount = 0;
  let minDeg = 90;
  let firstAcuteDist: number | null = null;

  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i];
    const hit = segIntersectParams(sx, sy, ex, ey, seg.ax, seg.ay, seg.bx, seg.by);
    if (!hit) continue;
    const distFromHub = ringR + hit[0] * span;
    if (distFromHub <= ringR * 1.01) continue;
    const deg = crossingAngleDeg(ux, uy, seg.ux, seg.uy);
    if (deg < minDeg) minDeg = deg;
    if (deg < minAngleDeg) {
      acuteCount += 1;
      if (firstAcuteDist === null || distFromHub < firstAcuteDist) {
        firstAcuteDist = distFromHub;
      }
    }
  }

  return { acuteCount, minAngleDeg: minDeg, firstAcuteDist };
}

/**
 * Searches star rotations (and 6- vs 7-spoke counts) to avoid acute scissor crossings
 * (`< 36°`) between radiating boulevards and pre-existing arterials / quays.
 */
function chooseOptimalStarOrientation(
  ctx: MorphologyHookContext,
  hx: number,
  hy: number,
  ringR: number,
  outerWall: { ring: Vec2[]; thickness: number } | null,
  preferredBase: number,
  arterialSegs: readonly ExistingArterialSeg[],
): { count: number; baseAngle: number } {
  const counts = ctx.config.cityScale === 'town' ? [6, 7] : [7, 6];
  const minSafeDeg = 36.5;
  const stepRad = (2 * Math.PI) / 180; // 2° rotation scan
  let best = { count: counts[0], baseAngle: preferredBase, score: -Infinity };

  for (let ci = 0; ci < counts.length; ci += 1) {
    const count = counts[ci];
    const sector = TWO_PI / count;
    for (let off = 0; off < sector - 1e-6; off += stepRad) {
      const candidateBase = normalizeAngle(preferredBase + off);
      const angles = buildSpokeAngles(candidateBase, count);
      let acuteTotal = 0;
      let globalMinDeg = 90;
      let shortPenalty = 0;
      let lenSum = 0;

      for (let i = 0; i < angles.length; i += 1) {
        const ux = Math.cos(angles[i]);
        const uy = Math.sin(angles[i]);
        const endDist = computeSpokeEndDist(ctx, hx, hy, ux, uy, ringR, outerWall);
        const spokeLen = endDist - ringR;
        lenSum += spokeLen;
        if (spokeLen < 6) shortPenalty += 250;

        const stats = inspectSpokeArterialCrossings(
          hx,
          hy,
          ux,
          uy,
          ringR,
          endDist,
          arterialSegs,
          minSafeDeg,
        );
        acuteTotal += stats.acuteCount;
        if (stats.minAngleDeg < globalMinDeg) globalMinDeg = stats.minAngleDeg;
      }

      // Strongly prefer zero acute (< 36.5°) crossings, then higher min angle, preferred count, and length.
      const countBonus = ci === 0 ? 12 : 0;
      const score =
        -acuteTotal * 1200 +
        globalMinDeg * 14 +
        (globalMinDeg >= 40 ? 40 : 0) +
        countBonus +
        Math.min(lenSum * 0.04, 30) -
        shortPenalty;

      if (score > best.score) {
        best = { count, baseAngle: candidateBase, score };
      }
    }
  }

  return { count: best.count, baseAngle: best.baseAngle };
}

/**
 * Finds the dominant outward axis angle from existing major arterials (in `[0, 2π)`),
 * used to seed the Étoile star orientation search harmoniously with the city fabric.
 */
function pickBaseStarAngle(
  streets: readonly StreetSegment[],
  hx: number,
  hy: number,
  fallbackAngle: number,
): number {
  let bestLen = 0;
  let bestAng = fallbackAngle;

  for (let i = 0; i < streets.length; i += 1) {
    const st = streets[i];
    if (st.kind !== 'arterial' || st.elevated || st.points.length < 2) continue;
    const len = polylineLength(st.points);
    if (len < bestLen) continue;
    const p0 = st.points[0];
    const p1 = st.points[st.points.length - 1];
    const d0 = Math.hypot(p0[0] - hx, p0[1] - hy);
    const d1 = Math.hypot(p1[0] - hx, p1[1] - hy);
    const dx = d1 >= d0 ? p1[0] - p0[0] : p0[0] - p1[0];
    const dy = d1 >= d0 ? p1[1] - p0[1] : p0[1] - p1[1];
    if (Math.hypot(dx, dy) < 1e-3) continue;
    bestLen = len;
    bestAng = normalizeAngle(Math.atan2(dy, dx));
  }

  return bestAng;
}

/**
 * Intersects segment `A -> B` with circle `(cx, cy, r)`.
 * Returns sorted parameters `t` strictly within `(0, 1)`.
 */
function segmentCircleParams(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  r: number,
): number[] {
  const dx = bx - ax;
  const dy = by - ay;
  const fx = ax - cx;
  const fy = ay - cy;
  const a = dx * dx + dy * dy;
  if (a < 1e-12) return [];
  const b = 2 * (fx * dx + fy * dy);
  const c = fx * fx + fy * fy - r * r;
  const disc = b * b - 4 * a * c;
  if (disc <= 1e-12) return [];
  const sq = Math.sqrt(disc);
  const t1 = (-b - sq) / (2 * a);
  const t2 = (-b + sq) / (2 * a);
  const out: number[] = [];
  if (t1 > EPS && t1 < 1 - EPS) out.push(t1);
  if (t2 > EPS && t2 < 1 - EPS && Math.abs(t2 - t1) > EPS) out.push(t2);
  out.sort((u, v) => u - v);
  return out;
}

/**
 * Clips a polyline to the exterior of circle `(hx, hy, outerR)`, snapping cut endpoints
 * precisely onto `outerR`. Returns maximal surviving runs.
 */
function clipPolylineOutsideCircle(
  pts: readonly Vec2[],
  hx: number,
  hy: number,
  outerR: number,
  minRunLen: number,
): Vec2[][] {
  if (pts.length < 2) return [];
  const outerRSq = outerR * outerR;
  const runs: Vec2[][] = [];
  let cur: Vec2[] = [];

  const pushPt = (p: Vec2): void => {
    const prev = cur[cur.length - 1];
    if (!prev || Math.hypot(p[0] - prev[0], p[1] - prev[1]) > 0.05) {
      cur.push(roundPt(p));
    }
  };

  const flushRun = (): void => {
    if (cur.length >= 2 && polylineLength(cur) >= minRunLen) {
      runs.push(cur);
    }
    cur = [];
  };

  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1];
    const b = pts[i];
    const ts = segmentCircleParams(a[0], a[1], b[0], b[1], hx, hy, outerR);
    const knots: number[] = [0, ...ts, 1];
    for (let k = 1; k < knots.length; k += 1) {
      const t0 = knots[k - 1];
      const t1 = knots[k];
      const tm = (t0 + t1) * 0.5;
      const mx = a[0] + (b[0] - a[0]) * tm;
      const my = a[1] + (b[1] - a[1]) * tm;
      const midDistSq = (mx - hx) * (mx - hx) + (my - hy) * (my - hy);
      if (midDistSq >= outerRSq - 1e-4) {
        const p0: Vec2 = [a[0] + (b[0] - a[0]) * t0, a[1] + (b[1] - a[1]) * t0];
        const p1: Vec2 = [a[0] + (b[0] - a[0]) * t1, a[1] + (b[1] - a[1]) * t1];
        pushPt(p0);
        pushPt(p1);
      } else {
        flushRun();
      }
    }
  }
  flushRun();
  return runs;
}

function streetEntersInnerCircle(
  pts: readonly Vec2[],
  hx: number,
  hy: number,
  cutR: number,
): boolean {
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1];
    const b = pts[i];
    if (pointToSegDist(hx, hy, a[0], a[1], b[0], b[1]) < cutR) {
      return true;
    }
  }
  return false;
}

function rayBBoxMaxDist(
  ox: number,
  oy: number,
  ux: number,
  uy: number,
  bounds: BBox,
  pad: number,
): number {
  const minX = bounds[0] + pad;
  const minY = bounds[1] + pad;
  const maxX = bounds[2] - pad;
  const maxY = bounds[3] - pad;
  let tMax = Infinity;
  if (Math.abs(ux) > 1e-9) {
    const tx = ux > 0 ? (maxX - ox) / ux : (minX - ox) / ux;
    if (tx > 0 && tx < tMax) tMax = tx;
  }
  if (Math.abs(uy) > 1e-9) {
    const ty = uy > 0 ? (maxY - oy) / uy : (minY - oy) / uy;
    if (ty > 0 && ty < tMax) tMax = ty;
  }
  return Number.isFinite(tMax) ? Math.max(0, tMax) : 0;
}

function rayPolygonFirstHit(
  ox: number,
  oy: number,
  ux: number,
  uy: number,
  maxDist: number,
  ring: readonly Vec2[],
  minDist: number,
): number | null {
  const n = ring.length;
  if (n < 3) return null;
  const ex = ox + ux * maxDist;
  const ey = oy + uy * maxDist;
  let bestT = Infinity;

  for (let i = 0; i < n; i += 1) {
    const a = ring[i];
    const b = ring[(i + 1) % n];
    const hit = segIntersectParams(ox, oy, ex, ey, a[0], a[1], b[0], b[1]);
    if (!hit) continue;
    const distHit = hit[0] * maxDist;
    if (distHit > minDist && distHit < bestT) {
      bestT = distHit;
    }
  }

  return bestT < Infinity ? bestT : null;
}

function rayEllipseDist(
  ox: number,
  oy: number,
  ux: number,
  uy: number,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
): number | null {
  if (rx <= 1 || ry <= 1) return null;
  const fx = (ox - cx) / rx;
  const fy = (oy - cy) / ry;
  const dx = ux / rx;
  const dy = uy / ry;
  const a = dx * dx + dy * dy;
  const b = 2 * (fx * dx + fy * dy);
  const c = fx * fx + fy * fy - 1;
  const disc = b * b - 4 * a * c;
  if (disc <= 0 || a <= 1e-12) return null;
  const t = (-b + Math.sqrt(disc)) / (2 * a);
  return t > 0 ? t : null;
}

function computeSpokeEndDist(
  ctx: MorphologyHookContext,
  hx: number,
  hy: number,
  ux: number,
  uy: number,
  ringR: number,
  outerWall: { ring: Vec2[]; thickness: number } | null,
): number {
  const mpu = Math.max(0.5, ctx.metersPerUnit);
  const pad = Math.max(6, Math.min(18, 14 / mpu));
  const bboxCap = rayBBoxMaxDist(hx, hy, ux, uy, ctx.bounds, pad);
  if (bboxCap <= ringR + 4) return bboxCap;

  let limit = bboxCap;
  const minSpokeOuter = ringR + clamp(24 / mpu, 6, 18);

  if (outerWall) {
    const wallHit = rayPolygonFirstHit(hx, hy, ux, uy, limit, outerWall.ring, ringR + 1);
    if (wallHit !== null) {
      limit = Math.min(limit, Math.max(minSpokeOuter, wallHit - outerWall.thickness * 0.45));
    }
  } else {
    const eHit = rayEllipseDist(hx, hy, ux, uy, ctx.cx, ctx.cy, ctx.rx * 0.96, ctx.ry * 0.96);
    if (eHit !== null && eHit > ringR + 6) {
      limit = Math.min(limit, eHit);
    }
  }

  // Guarantee spokes remain visibly monumental where bounds permit (before water clamping).
  const floorLen = Math.min(bboxCap, ringR + clamp(70 / mpu, 22, 56));
  if (!outerWall && limit < floorLen) {
    limit = floorLen;
  }

  // Stop before ALL waterFeature polygons (rivers, canals, harbors, ponds) so unbridged
  // tree-lined radiating boulevards terminate cleanly at quays / banks without wading into water.
  const bankSetback = Math.max(2.0, 4.5 / mpu);
  for (let i = 0; i < ctx.waterFeatures.length; i += 1) {
    const wf = ctx.waterFeatures[i];
    if (wf.polygon.length < 3) continue;
    const hit = rayPolygonFirstHit(hx, hy, ux, uy, limit, wf.polygon, ringR - 1e-4);
    if (hit !== null) {
      limit = Math.min(limit, hit - bankSetback);
    }
  }

  return Math.min(bboxCap, limit);
}

function pointInsideBridgeDeck(
  x: number,
  y: number,
  waterFeatures: readonly StreetWaterFeature[],
  endInset: number,
): boolean {
  for (let wi = 0; wi < waterFeatures.length; wi += 1) {
    const bridges = waterFeatures[wi].bridges;
    if (!bridges || bridges.length === 0) continue;
    for (let bi = 0; bi < bridges.length; bi += 1) {
      const br = bridges[bi];
      const hw = Math.max(0.5, br.width * 0.5 - endInset);
      const hl = Math.max(0.5, (br.length ?? br.width * 2.2) * 0.5 - endInset);
      const dx = x - br.position[0];
      const dy = y - br.position[1];
      const ca = Math.cos(br.angle);
      const sa = Math.sin(br.angle);
      const lx = dx * ca + dy * sa;
      const ly = -dx * sa + dy * ca;
      if (Math.abs(lx) <= hl && Math.abs(ly) <= hw) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Dense interior sampling along a polyline (works on 2-point straight segments too).
 * Returns true if any interior sample falls inside a water polygon or bridge deck OBB.
 */
function streetCrossesWaterOrBridge(
  st: StreetSegment,
  waterFeatures: readonly StreetWaterFeature[],
): boolean {
  const pts = st.points;
  if (pts.length <= 1) return false;
  const totalLen = polylineLength(pts);
  if (totalLen <= 1e-4) return false;
  const count = clamp(Math.ceil(totalLen / 6), 9, 120);

  let segIdx = 0;
  let segStartDist = 0;
  let segLen = Math.hypot(pts[1][0] - pts[0][0], pts[1][1] - pts[0][1]);

  for (let s = 1; s < count; s += 1) {
    const target = (s / count) * totalLen;
    while (segIdx + 1 < pts.length - 1 && segStartDist + segLen < target) {
      segStartDist += segLen;
      segIdx += 1;
      segLen = Math.hypot(
        pts[segIdx + 1][0] - pts[segIdx][0],
        pts[segIdx + 1][1] - pts[segIdx][1],
      );
    }
    const t = segLen > 1e-9 ? clamp((target - segStartDist) / segLen, 0, 1) : 0;
    const ax = pts[segIdx][0];
    const ay = pts[segIdx][1];
    const bx = pts[segIdx + 1][0];
    const by = pts[segIdx + 1][1];
    const sx = ax + (bx - ax) * t;
    const sy = ay + (by - ay) * t;
    if (pointInAnyWater(sx, sy, waterFeatures, true)) return true;
    if (pointInsideBridgeDeck(sx, sy, waterFeatures, 0.5)) return true;
  }

  return false;
}

function buildSpokeAngles(baseAngle: number, count: number): number[] {
  const step = TWO_PI / count;
  const angles: number[] = [];
  for (let i = 0; i < count; i += 1) {
    angles.push(normalizeAngle(baseAngle + i * step));
  }
  angles.sort((a, b) => a - b);
  return angles;
}

function ensureMinSpokeGap(angles: number[], minGap: number): number[] {
  const sorted = angles.map(normalizeAngle).sort((a, b) => a - b);
  for (let i = 0; i < sorted.length; i += 1) {
    const a = sorted[i];
    const b = i + 1 < sorted.length ? sorted[i + 1] : sorted[0] + TWO_PI;
    if (b - a < minGap - 1e-6) {
      // Fall back to exact uniform spacing retaining the first angle anchor.
      const n = sorted.length;
      return buildSpokeAngles(sorted[0], n);
    }
  }
  return sorted;
}

function buildArcDeTriompheLandmark(
  hx: number,
  hy: number,
  ringR: number,
  axisAngle: number,
): RenderedCityLandmark {
  // Orient the triumphal arch perpendicular to the primary grand axis.
  const archAngle = axisAngle + Math.PI * 0.5;
  // Compact Arc de Triomphe footprint strictly <= ringR * 0.34 so the white ring & spoke junctions stay crisp.
  const hw = clamp(ringR * 0.24, 2.8, 4.8);
  const hh = clamp(ringR * 0.14, 1.8, 2.9);
  const ca = Math.cos(archAngle);
  const sa = Math.sin(archAngle);
  const corners: readonly [number, number][] = [
    [-hw, -hh],
    [hw, -hh],
    [hw, hh],
    [-hw, hh],
  ];
  const openPoly: Vec2[] = corners.map(([lx, ly]) =>
    roundPt([hx + lx * ca - ly * sa, hy + lx * sa + ly * ca]),
  );
  const footprint: Vec2[] = [...openPoly, [openPoly[0][0], openPoly[0][1]]];
  const center = polygonCentroid(openPoly);

  return {
    id: HAUSSMANN_MONUMENT_ID,
    entityId: HAUSSMANN_MONUMENT_ID,
    name: '凱旋紀念門',
    category: 'custom',
    size: 'small',
    position: roundPt(center),
    footprint,
    accentColor: '#c9a66b',
    roofColor: '#9e9588',
    summary: '星形廣場圓心之紀念凱旋門，統攝全城林蔭放射軸線。',
  };
}

function plantTerrePleinTrees(
  ctx: MorphologyHookContext,
  hx: number,
  hy: number,
  ringR: number,
  ringWidth: number,
  spokeAngles: readonly number[],
  unitScale: number,
): void {
  const n = spokeAngles.length;
  if (n < 2) return;
  const sorted = spokeAngles.slice().sort((a, b) => a - b);
  const vergeGap = Math.max(1.8, 2.4 * unitScale);
  const innerR = ringR + ringWidth * 0.52 + vergeGap;
  const rowStep = Math.max(2.6, 3.6 * unitScale);
  const baseTreeR = r2(clamp(2.2 * Math.max(0.55, unitScale), 1.25, 3.1));

  const addTree = (ang: number, rad: number, radiusScale: number): void => {
    const x = r2(hx + Math.cos(ang) * rad);
    const y = r2(hy + Math.sin(ang) * rad);
    const treeR = r2(baseTreeR * radiusScale);
    if (pointInAnyWater(x, y, ctx.waterFeatures, true)) return;

    // Keep clear of all carriageways (ring, spokes, and existing clipped streets).
    for (let si = 0; si < ctx.streets.length; si += 1) {
      const st = ctx.streets[si];
      const need = st.width * 0.5 + treeR + 0.8;
      const pts = st.points;
      for (let pi = 1; pi < pts.length; pi += 1) {
        const a = pts[pi - 1];
        const b = pts[pi];
        if (pointToSegDist(x, y, a[0], a[1], b[0], b[1]) < need) {
          return;
        }
      }
    }

    // Keep clear of all landmark footprints.
    for (let li = 0; li < ctx.landmarks.length; li += 1) {
      const lm = ctx.landmarks[li];
      const fp = lm.footprint;
      if (fp.length >= 3) {
        if (pointInPoly(x, y, fp)) return;
        for (let pi = 0; pi < fp.length; pi += 1) {
          const a = fp[pi];
          const b = fp[(pi + 1) % fp.length];
          if (pointToSegDist(x, y, a[0], a[1], b[0], b[1]) < treeR + 0.8) {
            return;
          }
        }
      } else if (dist([x, y], lm.position) < treeR + 2.5) {
        return;
      }
    }

    const dot: StreetTreeDot = {
      position: [x, y],
      radius: treeR,
      kind: 'avenue',
      clusterId: HAUSSMANN_TERRE_PLEIN_CLUSTER_ID,
    };
    ctx.trees.push(dot);
  };

  for (let i = 0; i < n; i += 1) {
    const a0 = sorted[i];
    const a1 = i + 1 < n ? sorted[i + 1] : sorted[0] + TWO_PI;
    const span = a1 - a0;
    const mid = (a0 + a1) * 0.5;
    const halfUsable = Math.max(0.06, span * 0.24);

    // Front apex tree facing the roundabout carriageway.
    addTree(mid, innerR, 1.05);
    // Mid wedge row flanking the apex.
    addTree(mid - halfUsable * 0.52, innerR + rowStep, 0.94);
    addTree(mid + halfUsable * 0.52, innerR + rowStep, 0.94);
    // Rear wedge arc on wider sectors for authentic Parisian `terre-pleins` triangles.
    if (span >= (48 * Math.PI) / 180) {
      addTree(mid - halfUsable * 0.96, innerR + rowStep * 1.95, 0.86);
      addTree(mid, innerR + rowStep * 2.05, 0.9);
      addTree(mid + halfUsable * 0.96, innerR + rowStep * 1.95, 0.86);
    }
  }
}

export function applyHaussmannMacro(ctx: MorphologyHookContext): void {
  // Coordinate-exact re-entry idempotency: skip if the Étoile ring is already built
  // (avoids re-sampling post-clip street lengths or drifting star phase on repeat calls).
  if (ctx.streets.some((s) => s.id === HAUSSMANN_ETOILE_RING_ID)) {
    return;
  }

  const rng = ctx.rng.fork('haussmann-macro');
  const mpu = Number.isFinite(ctx.metersPerUnit) && ctx.metersPerUnit > 0
    ? ctx.metersPerUnit
    : 2.0;
  const unitScale = clamp(2.0 / mpu, 0.34, 1.35);
  const ringR = clamp(42 / mpu, 11, 24);

  // Idempotency guard: strip previously injected Haussmann macro elements if re-invoked.
  for (let i = ctx.streets.length - 1; i >= 0; i -= 1) {
    const id = ctx.streets[i].id;
    if (id === HAUSSMANN_ETOILE_RING_ID || id.startsWith(HAUSSMANN_SPOKE_PREFIX)) {
      ctx.streets.splice(i, 1);
    }
  }
  for (let i = ctx.trees.length - 1; i >= 0; i -= 1) {
    if (ctx.trees[i].clusterId === HAUSSMANN_TERRE_PLEIN_CLUSTER_ID) {
      ctx.trees.splice(i, 1);
    }
  }
  for (let i = ctx.landmarks.length - 1; i >= 0; i -= 1) {
    if (ctx.landmarks[i].id === HAUSSMANN_MONUMENT_ID) {
      ctx.landmarks.splice(i, 1);
    }
  }

  // Measure L3 reference width so L1:L3 reaches >= 3.8:1 cleanly.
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
  const refL3Width = l3Widths.length > 0 ? Math.max(0.75, median(l3Widths)) : clamp(1.6 * unitScale, 0.85, 2.2);
  const targetBoulevardWidth = r2(
    clamp(
      Math.max(3.6 * unitScale, 4.4, Math.min(8.6, 20 / mpu), refL3Width * 3.9),
      3.4 * unitScale,
      Math.max(10.5, refL3Width * 4.0),
    ),
  );
  const ringWidth = targetBoulevardWidth;
  const spokeWidth = r2(
    clamp(
      Math.max(targetBoulevardWidth * 1.04, 3.8 * unitScale, refL3Width * 4.05),
      3.4 * unitScale,
      Math.max(11.2, refL3Width * 4.2),
    ),
  );

  // 1. Choose dry-land Étoile hub near urban core / primary landmark forecourt.
  const [hx, hy] = selectHubCenter(ctx, ringR, rng);
  const preferredBaseAngle = pickBaseStarAngle(ctx.streets, hx, hy, rng.next() * Math.PI);
  const outerWall = resolveOuterWallRing(ctx, hx, hy);

  // 2. Smoothly clip pre-existing ground streets that intrude inside R * 0.99 onto the outer ring.
  const cutR = ringR * 0.99;
  const minClippedLen = Math.max(2.0, 4.0 / mpu);
  const clippedAdditions: StreetSegment[] = [];
  for (let i = ctx.streets.length - 1; i >= 0; i -= 1) {
    const st = ctx.streets[i];
    if (st.elevated || st.kind === 'rail' || st.points.length < 2) continue;
    if (!streetEntersInnerCircle(st.points, hx, hy, cutR)) continue;

    const runs = clipPolylineOutsideCircle(st.points, hx, hy, ringR, minClippedLen);
    if (runs.length === 0) {
      ctx.streets.splice(i, 1);
      continue;
    }
    // Keep the longest surviving run under the original segment ID.
    let bestIdx = 0;
    let bestLen = polylineLength(runs[0]);
    for (let r = 1; r < runs.length; r += 1) {
      const rl = polylineLength(runs[r]);
      if (rl > bestLen) {
        bestLen = rl;
        bestIdx = r;
      }
    }
    st.points = runs[bestIdx];
    for (let r = 0; r < runs.length; r += 1) {
      if (r === bestIdx) continue;
      clippedAdditions.push({
        ...st,
        id: `${st.id}-hau-b${r}`,
        points: runs[r],
      });
    }
  }
  for (let i = 0; i < clippedAdditions.length; i += 1) {
    ctx.streets.push(clippedAdditions[i]);
  }

  // 3. Promote the longest / most central 4–6 existing urban arterials to tree-lined boulevards
  // (excluding bridges, viaducts, elevated roads, and external highways).
  const arterialCandidates: Array<{ st: StreetSegment; score: number }> = [];
  for (let i = 0; i < ctx.streets.length; i += 1) {
    const st = ctx.streets[i];
    if (st.kind !== 'arterial' || st.elevated || st.points.length < 2) continue;
    if (
      st.id.startsWith('st-bridge-') ||
      st.id.startsWith('st-ext-') ||
      st.style === 'monumental_bridge' ||
      st.style === 'viaduct'
    ) {
      continue;
    }
    if (streetCrossesWaterOrBridge(st, ctx.waterFeatures)) {
      continue;
    }
    const len = polylineLength(st.points);
    const mid = st.points[st.points.length >> 1];
    const dHub = Math.hypot(mid[0] - hx, mid[1] - hy);
    const centralityBonus = clamp(1.0 - dHub / Math.max(1, Math.hypot(ctx.rx, ctx.ry)), 0, 1) * 40;
    const landmarkBonus = st.isLandmarkStreet ? 25 : st.name ? 10 : 0;
    arterialCandidates.push({ st, score: len + centralityBonus + landmarkBonus });
  }
  arterialCandidates.sort((a, b) => b.score - a.score);
  const promoteCount = Math.min(
    arterialCandidates.length,
    Math.min(6, Math.max(4, Math.round(arterialCandidates.length * 0.65))),
  );
  for (let i = 0; i < promoteCount; i += 1) {
    const st = arterialCandidates[i].st;
    const wasAllee = st.treeAllee === true;
    st.treeAllee = true;
    if (!wasAllee) {
      st.width = r2(Math.max(st.width * 1.12, targetBoulevardWidth));
    }
    if (!st.style || st.style === 'normal') {
      st.style = 'grand_avenue';
    }
  }

  // 4. Pick optimal star orientation (6–7 spokes, >= 45° spacing) that eliminates acute
  // (< 36.5°) scissor crossings against pre-existing arterials / quays outside the ring.
  const arterialSegs = collectExistingArterialSegs(ctx.streets);
  const { count: desiredCount, baseAngle } = chooseOptimalStarOrientation(
    ctx,
    hx,
    hy,
    ringR,
    outerWall,
    preferredBaseAngle,
    arterialSegs,
  );

  // 5. Construct the 24-segment closed circular Étoile distribution ring (`st-hau-etoile-ring`).
  const ringPoints: Vec2[] = [];
  for (let i = 0; i < ETOILE_RING_SEGMENTS; i += 1) {
    const ang = baseAngle + (i / ETOILE_RING_SEGMENTS) * TWO_PI;
    ringPoints.push(roundPt([hx + Math.cos(ang) * ringR, hy + Math.sin(ang) * ringR]));
  }
  ringPoints.push([ringPoints[0][0], ringPoints[0][1]]);
  ctx.streets.push({
    id: HAUSSMANN_ETOILE_RING_ID,
    kind: 'arterial',
    points: ringPoints,
    width: ringWidth,
    name: "Place de l'Étoile",
    isLandmarkStreet: true,
    style: 'grand_avenue',
    treeAllee: true,
  });

  // 6. Construct 6–7 ruler-straight radiating boulevards (`st-hau-spoke-*`) starting exactly on ring R.
  // If any ray still meets a winding arterial/quay at < 36° further out, terminate it cleanly
  // at that carrefour junction instead of slicing across as an acute scissor crossing.
  const spokeAngles = ensureMinSpokeGap(
    buildSpokeAngles(baseAngle, desiredCount),
    MIN_SPOKE_GAP_RAD,
  );

  const builtSpokeAngles: number[] = [];
  for (let i = 0; i < spokeAngles.length; i += 1) {
    const ang = spokeAngles[i];
    const ux = Math.cos(ang);
    const uy = Math.sin(ang);
    let endDist = computeSpokeEndDist(ctx, hx, hy, ux, uy, ringR, outerWall);
    const crossing = inspectSpokeArterialCrossings(
      hx,
      hy,
      ux,
      uy,
      ringR,
      endDist,
      arterialSegs,
      36.0,
    );
    if (crossing.firstAcuteDist !== null) {
      const clampedEnd = crossing.firstAcuteDist - 0.3;
      if (clampedEnd < ringR + 2.5) continue;
      endDist = Math.min(endDist, clampedEnd);
    }
    if (endDist < ringR + 1.5) continue;
    const startPt = roundPt([hx + ux * ringR, hy + uy * ringR]);
    const endPt = roundPt([hx + ux * endDist, hy + uy * endDist]);
    if (dist(startPt, endPt) < 1.5) continue;
    const midPtX = (startPt[0] + endPt[0]) * 0.5;
    const midPtY = (startPt[1] + endPt[1]) * 0.5;
    if (
      pointInAnyWater(startPt[0], startPt[1], ctx.waterFeatures, true) ||
      pointInAnyWater(midPtX, midPtY, ctx.waterFeatures, true) ||
      pointInAnyWater(endPt[0], endPt[1], ctx.waterFeatures, true)
    ) {
      continue;
    }

    ctx.streets.push({
      id: `${HAUSSMANN_SPOKE_PREFIX}${i}`,
      kind: 'arterial',
      points: [startPt, endPt],
      width: spokeWidth,
      name: HAUSMANN_SPOKE_NAMES[i % HAUSMANN_SPOKE_NAMES.length],
      isLandmarkStreet: true,
      style: 'grand_avenue',
      treeAllee: true,
    });
    builtSpokeAngles.push(normalizeAngle(Math.atan2(endPt[1] - startPt[1], endPt[0] - startPt[0])));
  }

  // Fallback check: if shore clamping or acute termination dropped count below 6, try phase-shifted
  // 6-spoke stars and pick the cleanest configuration keeping 6 spokes with zero acute crossings.
  if (builtSpokeAngles.length < 6) {
    for (let i = ctx.streets.length - 1; i >= 0; i -= 1) {
      if (ctx.streets[i].id.startsWith(HAUSSMANN_SPOKE_PREFIX)) {
        ctx.streets.splice(i, 1);
      }
    }
    let bestFallback: Array<{ ang: number; startPt: Vec2; endPt: Vec2 }> = [];
    for (let offDeg = 0; offDeg < 60; offDeg += 2) {
      const candBase = normalizeAngle(baseAngle + (offDeg * Math.PI) / 180);
      const candAngles = buildSpokeAngles(candBase, 6);
      const placed: Array<{ ang: number; startPt: Vec2; endPt: Vec2 }> = [];
      for (let i = 0; i < candAngles.length; i += 1) {
        const ang = candAngles[i];
        const ux = Math.cos(ang);
        const uy = Math.sin(ang);
        let endDist = computeSpokeEndDist(ctx, hx, hy, ux, uy, ringR, outerWall);
        const crossing = inspectSpokeArterialCrossings(
          hx,
          hy,
          ux,
          uy,
          ringR,
          endDist,
          arterialSegs,
          36.0,
        );
        if (crossing.firstAcuteDist !== null) {
          const clampedEnd = crossing.firstAcuteDist - 0.3;
          if (clampedEnd < ringR + 2.5) continue;
          endDist = Math.min(endDist, clampedEnd);
        }
        if (endDist < ringR + 1.5) continue;
        const startPt = roundPt([hx + ux * ringR, hy + uy * ringR]);
        const endPt = roundPt([hx + ux * endDist, hy + uy * endDist]);
        if (dist(startPt, endPt) < 1.5) continue;
        const midPtX = (startPt[0] + endPt[0]) * 0.5;
        const midPtY = (startPt[1] + endPt[1]) * 0.5;
        if (
          pointInAnyWater(startPt[0], startPt[1], ctx.waterFeatures, true) ||
          pointInAnyWater(midPtX, midPtY, ctx.waterFeatures, true) ||
          pointInAnyWater(endPt[0], endPt[1], ctx.waterFeatures, true)
        ) {
          continue;
        }
        placed.push({ ang, startPt, endPt });
      }
      if (placed.length > bestFallback.length) {
        bestFallback = placed;
        if (bestFallback.length === 6) break;
      }
    }
    builtSpokeAngles.length = 0;
    for (let i = 0; i < bestFallback.length; i += 1) {
      const sp = bestFallback[i];
      ctx.streets.push({
        id: `${HAUSSMANN_SPOKE_PREFIX}${i}`,
        kind: 'arterial',
        points: [sp.startPt, sp.endPt],
        width: spokeWidth,
        name: HAUSMANN_SPOKE_NAMES[i % HAUSMANN_SPOKE_NAMES.length],
        isLandmarkStreet: true,
        style: 'grand_avenue',
        treeAllee: true,
      });
      builtSpokeAngles.push(sp.ang);
    }
  }

  const finalAngles = builtSpokeAngles.slice().sort((a, b) => a - b);

  // 7. Place central Arc de Triomphe monument if no existing landmark sits inside the plaza.
  let hasCentralLandmark = false;
  for (let i = 0; i < ctx.landmarks.length; i += 1) {
    if (dist(ctx.landmarks[i].position, [hx, hy]) < ringR * 0.85) {
      hasCentralLandmark = true;
      break;
    }
  }
  if (!hasCentralLandmark) {
    ctx.landmarks.push(buildArcDeTriompheLandmark(hx, hy, ringR, baseAngle));
  }

  // 8. Plant wedge `terre-pleins` avenue tree clusters outside the ring between adjacent spokes.
  plantTerrePleinTrees(ctx, hx, hy, ringR, ringWidth, finalAngles, unitScale);
}
