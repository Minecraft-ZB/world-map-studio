/**
 * World Map Studio — Haussmann Baroque Block Hook (`src/generators/city/morphologies/haussmannBlocks.ts`)
 *
 * Implements Wave 7 Parisian Haussmann block refinement:
 * 1. Protects the Étoile memorial ring plaza (`st-hau-etoile-ring`) from stray buildings.
 * 2. Carves a 2–4 contiguous axial `bosquets` green lung (~10%–16% of total block area).
 * 3. Converts tiny slivers / needle wedges into pocket plazas (`cellular_square`) and
 *    applies geometry-safe `< 65°` Parisian `pan coupé` chamfers (`5–7m / mpu`).
 * 4. Marks remaining urban building blocks with `voidSemantic: 'lightwell'`.
 */

import { clamp, dist } from '../../../engine/geometry';
import type { StreetBlockZone } from '../../../schema/engine-contract';
import type { Vec2 } from '../../../schema/types';
import {
  bboxOfPts,
  clipPolyByHalfPlane,
  closeRing,
  pointInOpenPolyXY,
  pointToSegDistSq,
  roundPt,
  segCrossesSeg,
  signedArea,
  stripClosingDuplicate,
  type BBox4,
} from '../../buildingSynthesizer';
import { fastPolyCentroid } from '../cityGeometry';
import type { MorphologyHookContext } from './types';

const ETOILE_RING_ID = 'st-hau-etoile-ring';
const ETOILE_PLAZA_ID = 'blk-hau-etoile-plaza';
const ETOILE_PLAZA_SIDES = 24;
const MIN_BLOCK_AREA_M2 = 180;
const PAN_COUPE_ANGLE_DEG = 65;
const PAN_COUPE_MIN_M = 5;
const PAN_COUPE_MAX_M = 7;
const BOSQUETS_MIN_RATIO = 0.10;
const BOSQUETS_MAX_RATIO = 0.16;
const BOSQUETS_TARGET_RATIO = 0.13;
const BOSQUETS_FINE_MIN_RATIO = 0.045;
const BOSQUETS_FINE_MAX_RATIO = 0.095;
const BOSQUETS_FINE_TARGET_RATIO = 0.065;
const BOSQUETS_FINE_THRESHOLD = 200;
const BOSQUETS_MIN_BLOCKS = 2;
const BOSQUETS_MAX_BLOCKS = 4;
const BOSQUETS_MAX_BLOCKS_CAP = 28;
const processedBlockArrays = new WeakSet<StreetBlockZone[]>();

interface BlockMetrics {
  readonly index: number;
  readonly block: StreetBlockZone;
  readonly open: Vec2[];
  readonly isClosed: boolean;
  readonly signedArea: number;
  readonly area: number;
  readonly perimeter: number;
  readonly centroid: Vec2;
  readonly radius: number;
  readonly bbox: BBox4;
  readonly aspectRatio: number;
  readonly minorSpan: number;
  readonly minInteriorAngleDeg: number;
  readonly compactness: number;
  readonly isSliver: boolean;
}

interface EtoileHub {
  readonly x: number;
  readonly y: number;
  readonly meanR: number;
  readonly ringWidth: number;
  readonly outerCutR: number;
  readonly innerPlazaR: number;
  readonly fromRing: boolean;
}

function isClosedRing(ring: readonly Vec2[]): boolean {
  if (ring.length < 2) return false;
  const first = ring[0];
  const last = ring[ring.length - 1];
  return first[0] === last[0] && first[1] === last[1];
}

function dedupeCloseVertices(open: readonly Vec2[], eps = 1e-4): Vec2[] {
  if (open.length <= 2) return open.slice();
  const out: Vec2[] = [];
  for (let i = 0; i < open.length; i += 1) {
    const p = open[i];
    if (out.length === 0 || dist(out[out.length - 1], p) > eps) {
      out.push([p[0], p[1]]);
    }
  }
  while (out.length > 2 && dist(out[0], out[out.length - 1]) <= eps) {
    out.pop();
  }
  return out;
}

function computePerimeter(open: readonly Vec2[]): number {
  const n = open.length;
  let perim = 0;
  for (let i = 0; i < n; i += 1) {
    perim += dist(open[i], open[(i + 1) % n]);
  }
  return perim;
}

function computeMinObbMetrics(open: readonly Vec2[]): { aspectRatio: number; minorSpan: number } {
  const n = open.length;
  if (n < 3) return { aspectRatio: 1, minorSpan: 0 };
  let bestArea = Infinity;
  let bestMajor = 0;
  let bestMinor = 0;
  for (let i = 0; i < n; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % n];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) continue;
    const tx = dx / len;
    const ty = dy / len;
    const nx = -ty;
    const ny = tx;
    let uMin = Infinity;
    let uMax = -Infinity;
    let vMin = Infinity;
    let vMax = -Infinity;
    for (let j = 0; j < n; j += 1) {
      const p = open[j];
      const u = p[0] * tx + p[1] * ty;
      const v = p[0] * nx + p[1] * ny;
      if (u < uMin) uMin = u;
      if (u > uMax) uMax = u;
      if (v < vMin) vMin = v;
      if (v > vMax) vMax = v;
    }
    const du = uMax - uMin;
    const dv = vMax - vMin;
    const obbArea = du * dv;
    if (obbArea < bestArea) {
      bestArea = obbArea;
      bestMajor = Math.max(du, dv);
      bestMinor = Math.min(du, dv);
    }
  }
  if (!Number.isFinite(bestArea) || bestMinor <= 1e-5) {
    return { aspectRatio: Infinity, minorSpan: 0 };
  }
  return { aspectRatio: bestMajor / bestMinor, minorSpan: bestMinor };
}

function computeMinInteriorAngleDeg(open: readonly Vec2[], windingSign: number): number {
  const n = open.length;
  if (n < 3) return 180;
  let minDeg = 180;
  for (let i = 0; i < n; i += 1) {
    const prev = open[(i - 1 + n) % n];
    const curr = open[i];
    const next = open[(i + 1) % n];
    const e1x = curr[0] - prev[0];
    const e1y = curr[1] - prev[1];
    const e2x = next[0] - curr[0];
    const e2y = next[1] - curr[1];
    const cross = (e1x * e2y - e1y * e2x) * windingSign;
    if (cross <= 1e-9) continue; // Reflex or collinear corner
    const v1x = -e1x;
    const v1y = -e1y;
    const l1 = Math.hypot(v1x, v1y);
    const l2 = Math.hypot(e2x, e2y);
    if (l1 < 1e-6 || l2 < 1e-6) continue;
    const dot = clamp((v1x * e2x + v1y * e2y) / (l1 * l2), -1, 1);
    const deg = (Math.acos(dot) * 180) / Math.PI;
    if (deg < minDeg) minDeg = deg;
  }
  return minDeg;
}

function buildBlockMetrics(
  block: StreetBlockZone,
  index: number,
  mpu: number,
): BlockMetrics | null {
  const rawOpen = stripClosingDuplicate(block.polygon);
  const open = dedupeCloseVertices(rawOpen);
  if (open.length < 3) return null;
  const sArea = signedArea(open);
  const area = Math.abs(sArea);
  if (area <= 1e-4) return null;
  const perimeter = computePerimeter(open);
  const centroid = fastPolyCentroid(open);
  const windingSign = sArea >= 0 ? 1 : -1;
  const { aspectRatio, minorSpan } = computeMinObbMetrics(open);
  const minInteriorAngleDeg = computeMinInteriorAngleDeg(open, windingSign);
  const compactness = perimeter > 1e-5 ? (4 * Math.PI * area) / (perimeter * perimeter) : 0;

  const minAreaU = MIN_BLOCK_AREA_M2 / (mpu * mpu);
  const narrowMinorU = 14 / mpu;
  const isSliver =
    area < minAreaU ||
    aspectRatio > 8.5 ||
    (aspectRatio > 6.5 && minorSpan < narrowMinorU) ||
    (compactness < 0.20 && minInteriorAngleDeg < 28);

  return {
    index,
    block,
    open,
    isClosed: isClosedRing(block.polygon),
    signedArea: sArea,
    area,
    perimeter,
    centroid,
    radius: Math.sqrt(area / Math.PI),
    bbox: bboxOfPts(open),
    aspectRatio,
    minorSpan,
    minInteriorAngleDeg,
    compactness,
    isSliver,
  };
}

function markAsMemorialPlaza(block: StreetBlockZone): void {
  block.kind = 'plaza';
  block.voidSemantic = 'cellular_square';
  block.intentionalMacroVoid = true;
  block.hasCourtyardGarden = false;
  block.buildings = [];
  block.courtyard = undefined;
}

function markAsBosquetsPark(block: StreetBlockZone): void {
  block.kind = 'park';
  block.voidSemantic = 'bosquets';
  block.intentionalMacroVoid = true;
  block.hasCourtyardGarden = true;
  block.buildings = [];
  block.courtyard = undefined;
}

function resolveEtoileHub(ctx: MorphologyHookContext): EtoileHub {
  const ring = ctx.streets.find((s) => s.id === ETOILE_RING_ID);
  if (ring && ring.points.length >= 3) {
    const pts = dedupeCloseVertices(stripClosingDuplicate(ring.points));
    if (pts.length >= 3) {
      let sx = 0;
      let sy = 0;
      for (let i = 0; i < pts.length; i += 1) {
        sx += pts[i][0];
        sy += pts[i][1];
      }
      const hx = sx / pts.length;
      const hy = sy / pts.length;
      let sumR = 0;
      for (let i = 0; i < pts.length; i += 1) {
        sumR += Math.hypot(pts[i][0] - hx, pts[i][1] - hy);
      }
      const meanR = sumR / pts.length;
      if (meanR > 1e-3) {
        const ringWidth = ring.width;
        return {
          x: hx,
          y: hy,
          meanR,
          ringWidth,
          outerCutR: meanR + ringWidth * 0.48,
          innerPlazaR: Math.max(3, meanR - ringWidth * 0.48),
          fromRing: true,
        };
      }
    }
  }
  const fallbackR = Math.max(8, Math.min(ctx.rx, ctx.ry) * 0.11);
  return {
    x: ctx.center[0],
    y: ctx.center[1],
    meanR: fallbackR,
    ringWidth: 0,
    outerCutR: fallbackR,
    innerPlazaR: fallbackR,
    fromRing: false,
  };
}

function blockIntrudesCircle(open: readonly Vec2[], cx: number, cy: number, r: number): boolean {
  const rSq = r * r;
  const n = open.length;
  for (let i = 0; i < n; i += 1) {
    const p = open[i];
    const dx = p[0] - cx;
    const dy = p[1] - cy;
    if (dx * dx + dy * dy < rSq) return true;
  }
  for (let i = 0; i < n; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % n];
    if (pointToSegDistSq(cx, cy, a[0], a[1], b[0], b[1]) < rSq) return true;
  }
  return pointInOpenPolyXY(cx, cy, open);
}

function allVerticesInsideCircle(open: readonly Vec2[], cx: number, cy: number, r: number): boolean {
  const rSq = r * r;
  for (let i = 0; i < open.length; i += 1) {
    const dx = open[i][0] - cx;
    const dy = open[i][1] - cy;
    if (dx * dx + dy * dy > rSq) return false;
  }
  return open.length >= 3;
}

function buildEtoilePlazaPolygon(cx: number, cy: number, radius: number): Vec2[] {
  const open: Vec2[] = [];
  for (let i = 0; i < ETOILE_PLAZA_SIDES; i += 1) {
    const ang = (i / ETOILE_PLAZA_SIDES) * Math.PI * 2;
    open.push(roundPt([cx + Math.cos(ang) * radius, cy + Math.sin(ang) * radius]));
  }
  return closeRing(open);
}

function resolveOutwardUnit(m: BlockMetrics, hub: EtoileHub): Vec2 {
  const dx = m.centroid[0] - hub.x;
  const dy = m.centroid[1] - hub.y;
  const d = Math.hypot(dx, dy);
  if (d >= 1e-3) return [dx / d, dy / d];
  let bestD = -1;
  let ux = 1;
  let uy = 0;
  for (let i = 0; i < m.open.length; i += 1) {
    const vx = m.open[i][0] - hub.x;
    const vy = m.open[i][1] - hub.y;
    const vd = Math.hypot(vx, vy);
    if (vd > bestD) {
      bestD = vd;
      if (vd > 1e-4) {
        ux = vx / vd;
        uy = vy / vd;
      }
    }
  }
  return [ux, uy];
}

function clipBlockOutsideCircle(
  m: BlockMetrics,
  hub: EtoileHub,
  minAreaU: number,
  mpu: number,
): BlockMetrics | null {
  const [ux, uy] = resolveOutwardUnit(m, hub);
  // Small epsilon prevents roundPt quantization from pulling tangent vertices inside outerCutR.
  const clipR = hub.outerCutR + 0.05;
  const ox = hub.x + ux * clipR;
  const oy = hub.y + uy * clipR;
  const clipped = clipPolyByHalfPlane(m.open, ox, oy, ux, uy);
  if (clipped.length < 3) return null;
  const rounded = dedupeCloseVertices(clipped.map(roundPt));
  if (rounded.length < 3) return null;
  const nextSArea = signedArea(rounded);
  if (Math.abs(nextSArea) < minAreaU) return null;
  const oriented = nextSArea * m.signedArea < 0 ? rounded.slice().reverse() : rounded;
  if (!isSimpleOpenPolygon(oriented)) return null;

  m.block.polygon = m.isClosed ? closeRing(oriented) : oriented;
  m.block.buildings = [];
  m.block.courtyard = undefined;
  return buildBlockMetrics(m.block, m.index, mpu);
}

function bboxGap(a: BBox4, b: BBox4): number {
  const dx = a.maxX < b.minX ? b.minX - a.maxX : b.maxX < a.minX ? a.minX - b.maxX : 0;
  const dy = a.maxY < b.minY ? b.minY - a.maxY : b.maxY < a.minY ? a.minY - b.maxY : 0;
  return Math.hypot(dx, dy);
}

function minOpenPolyGap(a: readonly Vec2[], b: readonly Vec2[], abBoxGap: number, limit: number): number {
  if (abBoxGap > limit) return abBoxGap;
  let bestSq = Infinity;
  const na = a.length;
  const nb = b.length;
  for (let i = 0; i < na; i += 1) {
    const px = a[i][0];
    const py = a[i][1];
    for (let j = 0; j < nb; j += 1) {
      const c = b[j];
      const d = b[(j + 1) % nb];
      const dSq = pointToSegDistSq(px, py, c[0], c[1], d[0], d[1]);
      if (dSq < bestSq) bestSq = dSq;
    }
  }
  for (let i = 0; i < nb; i += 1) {
    const px = b[i][0];
    const py = b[i][1];
    for (let j = 0; j < na; j += 1) {
      const c = a[j];
      const d = a[(j + 1) % na];
      const dSq = pointToSegDistSq(px, py, c[0], c[1], d[0], d[1]);
      if (dSq < bestSq) bestSq = dSq;
    }
  }
  return Math.sqrt(bestSq);
}

function collectCandidateAxes(ctx: MorphologyHookContext, hub: EtoileHub): Vec2[] {
  const dirs: Vec2[] = [];
  const pushDir = (dx: number, dy: number): void => {
    const len = Math.hypot(dx, dy);
    if (len < 1e-4) return;
    const ux = dx / len;
    const uy = dy / len;
    for (let i = 0; i < dirs.length; i += 1) {
      if (dirs[i][0] * ux + dirs[i][1] * uy > 0.95) return; // ~18 deg dedupe
    }
    dirs.push([ux, uy]);
  };

  // Prioritize radial boulevards and grand avenues leaving the Étoile / city core.
  const radials = ctx.streets
    .filter((s) => s.id !== ETOILE_RING_ID && (s.kind === 'arterial' || s.treeAllee || s.style === 'grand_avenue'))
    .slice()
    .sort((a, b) => Number(Boolean(b.treeAllee)) - Number(Boolean(a.treeAllee)) || b.width - a.width);

  for (let i = 0; i < radials.length; i += 1) {
    const pts = radials[i].points;
    if (pts.length < 2) continue;
    const p0 = pts[0];
    const p1 = pts[pts.length - 1];
    const d0 = Math.hypot(p0[0] - hub.x, p0[1] - hub.y);
    const d1 = Math.hypot(p1[0] - hub.x, p1[1] - hub.y);
    if (d0 <= d1) {
      pushDir(p1[0] - p0[0], p1[1] - p0[1]);
    } else {
      pushDir(p0[0] - p1[0], p0[1] - p1[1]);
    }
  }

  // Fallback cardinal and diagonal axes so minimal fixtures still resolve an axial spine.
  for (let k = 0; k < 8; k += 1) {
    const ang = (k * Math.PI) / 4;
    pushDir(Math.cos(ang), Math.sin(ang));
  }
  return dirs;
}

function polyOverlapsOpen(
  ring: readonly Vec2[] | undefined,
  open: readonly Vec2[],
  box: BBox4,
): boolean {
  if (!ring || ring.length < 3) return false;
  const fp = stripClosingDuplicate(ring);
  if (fp.length < 3) return false;
  const fpBox = bboxOfPts(fp);
  if (
    fpBox.maxX < box.minX ||
    fpBox.minX > box.maxX ||
    fpBox.maxY < box.minY ||
    fpBox.minY > box.maxY
  ) {
    return false;
  }
  const n = open.length;
  for (let i = 0; i < fp.length; i += 1) {
    if (pointInOpenPolyXY(fp[i][0], fp[i][1], open)) return true;
  }
  for (let i = 0; i < n; i += 1) {
    if (pointInOpenPolyXY(open[i][0], open[i][1], fp)) return true;
  }
  for (let i = 0; i < n; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % n];
    for (let j = 0; j < fp.length; j += 1) {
      const c = fp[j];
      const d = fp[(j + 1) % fp.length];
      if (segCrossesSeg(a[0], a[1], b[0], b[1], c[0], c[1], d[0], d[1])) return true;
    }
  }
  return false;
}

function blockOverlapsAnyLandmark(
  open: readonly Vec2[],
  box: BBox4,
  landmarks: MorphologyHookContext['landmarks'],
): boolean {
  for (let li = 0; li < landmarks.length; li += 1) {
    const lm = landmarks[li];
    const px = lm.position[0];
    const py = lm.position[1];
    if (
      px >= box.minX &&
      px <= box.maxX &&
      py >= box.minY &&
      py <= box.maxY &&
      pointInOpenPolyXY(px, py, open)
    ) {
      return true;
    }
    if (polyOverlapsOpen(lm.footprint, open, box)) return true;
    if (lm.wings) {
      for (let wi = 0; wi < lm.wings.length; wi += 1) {
        if (polyOverlapsOpen(lm.wings[wi], open, box)) return true;
      }
    }
  }
  return false;
}

function ratioPenalty(
  ratio: number,
  minRatio = BOSQUETS_MIN_RATIO,
  maxRatio = BOSQUETS_MAX_RATIO,
  targetRatio = BOSQUETS_TARGET_RATIO,
): number {
  if (ratio >= minRatio && ratio <= maxRatio) {
    return Math.abs(ratio - targetRatio) * 0.5;
  }
  if (ratio < minRatio) {
    return 1 + (minRatio - ratio) * 18;
  }
  return 1 + (ratio - maxRatio) * 18;
}

function selectBosquetsChain(
  ctx: MorphologyHookContext,
  hub: EtoileHub,
  metrics: readonly BlockMetrics[],
  protectedIndices: ReadonlySet<number>,
  totalBlockArea: number,
  mpu: number,
): BlockMetrics[] {
  const candidates = metrics.filter(
    (m) =>
      !protectedIndices.has(m.index) &&
      !m.isSliver &&
      m.block.kind !== 'plaza' &&
      m.block.kind !== 'farm' &&
      m.block.kind !== 'dock' &&
      !blockOverlapsAnyLandmark(m.open, m.bbox, ctx.landmarks),
  );
  if (candidates.length < BOSQUETS_MIN_BLOCKS) {
    return candidates.slice(0, 1);
  }

  const isFineGrained = candidates.length > BOSQUETS_FINE_THRESHOLD;
  const maxBlocks = Math.min(
    candidates.length,
    clamp(Math.round(candidates.length * 0.024), BOSQUETS_MAX_BLOCKS, BOSQUETS_MAX_BLOCKS_CAP),
  );
  const minRatio = isFineGrained ? BOSQUETS_FINE_MIN_RATIO : BOSQUETS_MIN_RATIO;
  const maxRatio = isFineGrained ? BOSQUETS_FINE_MAX_RATIO : BOSQUETS_MAX_RATIO;
  const targetRatio = isFineGrained ? BOSQUETS_FINE_TARGET_RATIO : BOSQUETS_TARGET_RATIO;
  const pen = (ratio: number): number => ratioPenalty(ratio, minRatio, maxRatio, targetRatio);

  const maxArterialW = ctx.streets.reduce(
    (mx, s) => (s.kind === 'arterial' ? Math.max(mx, s.width) : mx),
    0,
  );
  const maxAdjGap = Math.max(18, maxArterialW * 2.6, 48 / mpu);
  const minDim = Math.max(40, Math.min(ctx.rx, ctx.ry));
  const axes = collectCandidateAxes(ctx, hub);

  const pairGap = (a: BlockMetrics, b: BlockMetrics): number => {
    const bg = bboxGap(a.bbox, b.bbox);
    return minOpenPolyGap(a.open, b.open, bg, maxAdjGap);
  };

  let bestChain: BlockMetrics[] = [];
  let bestScore = Infinity;
  let bestRatio = 0;

  const evaluateChain = (
    chain: BlockMetrics[],
    areaSum: number,
    avgPerp: number,
    startAlong: number,
    gapSum: number,
  ): void => {
    if (chain.length < BOSQUETS_MIN_BLOCKS || chain.length > maxBlocks) return;
    const ratio = areaSum / totalBlockArea;
    const score =
      pen(ratio) * 1.6 +
      (avgPerp / minDim) * 0.45 +
      (Math.max(0, startAlong) / minDim) * 0.25 +
      (gapSum / (maxAdjGap * Math.max(1, chain.length - 1))) * 0.20 +
      (!isFineGrained && chain.length === 3 ? 0 : 0.02);
    if (score < bestScore) {
      bestScore = score;
      bestRatio = ratio;
      bestChain = chain.slice();
    }
  };

  for (let ai = 0; ai < axes.length; ai += 1) {
    const [ux, uy] = axes[ai];
    const aligned: Array<{ m: BlockMetrics; along: number; perp: number }> = [];
    for (let i = 0; i < candidates.length; i += 1) {
      const m = candidates[i];
      const dx = m.centroid[0] - hub.x;
      const dy = m.centroid[1] - hub.y;
      const along = dx * ux + dy * uy;
      if (along < hub.meanR * 0.35) continue;
      const perp = Math.abs(-dx * uy + dy * ux);
      // Tight single-axis corridor width keeps the green lung a cohesive Champs-Élysées / Champ de Mars mall.
      const latLimit = Math.max(m.radius * 1.6, minDim * 0.16);
      if (perp <= latLimit) {
        aligned.push({ m, along, perp });
      }
    }
    if (aligned.length < BOSQUETS_MIN_BLOCKS) continue;
    aligned.sort((a, b) => a.along - b.along);

    // Seed from the closest corridor blocks AND top-area axial blocks so the corridor captures grand parterres.
    const startSet = new Set<number>();
    const nearCount = Math.min(aligned.length, 3);
    for (let i = 0; i < nearCount; i += 1) startSet.add(i);
    const byAreaIdx = aligned
      .map((_, idx) => idx)
      .sort((a, b) => aligned[b].m.area - aligned[a].m.area);
    const bigCount = Math.min(byAreaIdx.length, isFineGrained ? 4 : 6);
    for (let i = 0; i < bigCount; i += 1) startSet.add(byAreaIdx[i]);

    for (const si of startSet) {
      const start = aligned[si];
      const chain: BlockMetrics[] = [start.m];
      const used = new Set<number>([start.m.index]);
      let areaSum = start.m.area;
      let perpSum = start.perp;
      let gapSum = 0;

      while (chain.length < maxBlocks) {
        let bestNext: { item: { m: BlockMetrics; along: number; perp: number }; gap: number; cost: number } | null = null;
        for (let ni = 0; ni < aligned.length; ni += 1) {
          const item = aligned[ni];
          if (used.has(item.m.index)) continue;
          if (item.along + start.m.radius * 0.8 < start.along) continue;
          // Frontier adjacency to any existing corridor block produces a compact contiguous axial mall.
          let minG = Infinity;
          for (let k = 0; k < chain.length; k += 1) {
            const g = pairGap(chain[k], item.m);
            if (g < minG) minG = g;
          }
          if (minG > maxAdjGap) continue;
          const nextRatio = (areaSum + item.m.area) / totalBlockArea;
          const cost =
            pen(nextRatio) * 2.0 +
            (minG / maxAdjGap) * 0.04 +
            (item.perp / minDim) * 0.20 -
            (nextRatio <= maxRatio ? (item.m.area / totalBlockArea) * 20 : 0);
          if (!bestNext || cost < bestNext.cost) {
            bestNext = { item, gap: minG, cost };
          }
        }
        if (!bestNext) break;
        const nextRatio = (areaSum + bestNext.item.m.area) / totalBlockArea;
        if (chain.length >= BOSQUETS_MIN_BLOCKS && nextRatio > maxRatio && areaSum / totalBlockArea >= minRatio) {
          break;
        }
        chain.push(bestNext.item.m);
        used.add(bestNext.item.m.index);
        areaSum += bestNext.item.m.area;
        perpSum += bestNext.item.perp;
        gapSum += bestNext.gap;
        evaluateChain(chain, areaSum, perpSum / chain.length, start.along, gapSum);
        if (isFineGrained && areaSum / totalBlockArea >= targetRatio) {
          break;
        }
      }
    }
  }

  // Area-aware contiguous fallback if no narrow axis hit the target green-lung ratio.
  if (bestChain.length < BOSQUETS_MIN_BLOCKS || bestRatio < minRatio) {
    const largestSeeds = candidates
      .slice()
      .sort((a, b) => b.area - a.area)
      .slice(0, Math.min(candidates.length, 10));
    let fallbackChain: BlockMetrics[] = bestChain;
    let fallbackPen = bestChain.length >= BOSQUETS_MIN_BLOCKS ? pen(bestRatio) : Infinity;

    for (let si = 0; si < largestSeeds.length; si += 1) {
      const seed = largestSeeds[si];
      const chain: BlockMetrics[] = [seed];
      const used = new Set<number>([seed.index]);
      let areaSum = seed.area;
      while (chain.length < maxBlocks) {
        let nextM: BlockMetrics | null = null;
        let nextCost = Infinity;
        for (let i = 0; i < candidates.length; i += 1) {
          const cand = candidates[i];
          if (used.has(cand.index)) continue;
          let minG = Infinity;
          for (let k = 0; k < chain.length; k += 1) {
            const g = pairGap(chain[k], cand);
            if (g < minG) minG = g;
          }
          if (minG > maxAdjGap * 1.4) continue;
          const nextRatio = (areaSum + cand.area) / totalBlockArea;
          const cost =
            pen(nextRatio) * 2.0 +
            (minG / maxAdjGap) * 0.04 -
            (nextRatio <= maxRatio ? (cand.area / totalBlockArea) * 20 : 0);
          if (cost < nextCost) {
            nextCost = cost;
            nextM = cand;
          }
        }
        if (!nextM) break;
        const nextRatio = (areaSum + nextM.area) / totalBlockArea;
        if (chain.length >= BOSQUETS_MIN_BLOCKS && nextRatio > maxRatio && areaSum / totalBlockArea >= minRatio) {
          break;
        }
        chain.push(nextM);
        used.add(nextM.index);
        areaSum += nextM.area;
        const p = pen(areaSum / totalBlockArea);
        if (chain.length >= BOSQUETS_MIN_BLOCKS && p < fallbackPen) {
          fallbackPen = p;
          fallbackChain = chain.slice();
        }
      }
    }
    bestChain = fallbackChain;
  }

  // Final single-block fallback so non-empty urban cities always retain a bosquets breathing lung.
  if (bestChain.length === 0 && candidates.length > 0) {
    let bestSingle = candidates[0];
    let bestSinglePen = Infinity;
    for (let i = 0; i < candidates.length; i += 1) {
      const c = candidates[i];
      const p =
        pen(c.area / totalBlockArea) +
        (Math.hypot(c.centroid[0] - hub.x, c.centroid[1] - hub.y) / minDim) * 0.15;
      if (p < bestSinglePen) {
        bestSinglePen = p;
        bestSingle = c;
      }
    }
    bestChain = [bestSingle];
  }

  return bestChain;
}

function isSimpleOpenPolygon(open: readonly Vec2[]): boolean {
  const n = open.length;
  if (n < 3) return false;
  for (let i = 0; i < n; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % n];
    if (dist(a, b) < 1e-4) return false;
    for (let j = i + 2; j < n; j += 1) {
      if (i === 0 && j === n - 1) continue;
      const c = open[j];
      const d = open[(j + 1) % n];
      if (segCrossesSeg(a[0], a[1], b[0], b[1], c[0], c[1], d[0], d[1])) {
        return false;
      }
    }
    // Reject degenerate vertex-on-non-adjacent-edge touching (T-junction / figure-8 after rounding).
    for (let k = 0; k < n; k += 1) {
      if (k === i || k === (i + 1) % n) continue;
      const p = open[k];
      if (pointToSegDistSq(p[0], p[1], a[0], a[1], b[0], b[1]) < 1e-6) {
        return false;
      }
    }
  }
  return true;
}

function cornerPanCoupeMeters(blockId: string, cornerIndex: number): number {
  let h = 2166136261;
  for (let i = 0; i < blockId.length; i += 1) {
    h ^= blockId.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  h ^= cornerIndex + 1;
  h = Math.imul(h, 16777619);
  const t = ((h >>> 0) % 1000) / 1000;
  return PAN_COUPE_MIN_M + t * (PAN_COUPE_MAX_M - PAN_COUPE_MIN_M);
}

function applyPanCoupeChamfer(
  metrics: BlockMetrics,
  mpu: number,
  minAreaU: number,
): void {
  const open = metrics.open;
  const n = open.length;
  if (n < 3) return;
  const windingSign = metrics.signedArea >= 0 ? 1 : -1;
  const out: Vec2[] = [];
  let changed = false;

  for (let i = 0; i < n; i += 1) {
    const prev = open[(i - 1 + n) % n];
    const curr = open[i];
    const next = open[(i + 1) % n];
    const e1x = curr[0] - prev[0];
    const e1y = curr[1] - prev[1];
    const e2x = next[0] - curr[0];
    const e2y = next[1] - curr[1];
    const cross = (e1x * e2y - e1y * e2x) * windingSign;

    if (cross > 1e-9) {
      const v1x = -e1x;
      const v1y = -e1y;
      const l1 = Math.hypot(v1x, v1y);
      const l2 = Math.hypot(e2x, e2y);
      if (l1 > 0.6 && l2 > 0.6) {
        const dot = clamp((v1x * e2x + v1y * e2y) / (l1 * l2), -1, 1);
        const angleDeg = (Math.acos(dot) * 180) / Math.PI;
        if (angleDeg < PAN_COUPE_ANGLE_DEG) {
          const targetCut = cornerPanCoupeMeters(metrics.block.id, i) / mpu;
          // Symmetric isosceles cut capped to <= 0.32 of BOTH incident edges ensures both
          // new interior angles are 90° + θ/2 > 90° (strictly obtuse and re-entry idempotent).
          const cut = Math.min(targetCut, l1 * 0.32, l2 * 0.32);
          if (cut >= 0.2) {
            const pA = roundPt([curr[0] + (v1x / l1) * cut, curr[1] + (v1y / l1) * cut]);
            const pB = roundPt([curr[0] + (e2x / l2) * cut, curr[1] + (e2y / l2) * cut]);
            if (dist(pA, pB) >= 0.1) {
              out.push(pA, pB);
              changed = true;
              continue;
            }
          }
        }
      }
    }
    out.push([curr[0], curr[1]]);
  }

  if (!changed) return;
  const rounded = dedupeCloseVertices(out.map(roundPt));
  if (rounded.length < 3) return;
  const nextSignedArea = signedArea(rounded);
  if (nextSignedArea * metrics.signedArea <= 0) return;
  const nextArea = Math.abs(nextSignedArea);
  if (nextArea < metrics.area * 0.62 || nextArea < minAreaU) return;
  if (!isSimpleOpenPolygon(rounded)) return;

  metrics.block.polygon = metrics.isClosed ? closeRing(rounded) : rounded;
  if (metrics.block.courtyard && metrics.block.courtyard.length >= 3) {
    const cyOpen = stripClosingDuplicate(metrics.block.courtyard);
    for (let i = 0; i < cyOpen.length; i += 1) {
      if (!pointInOpenPolyXY(cyOpen[i][0], cyOpen[i][1], rounded)) {
        metrics.block.courtyard = undefined;
        break;
      }
    }
  }
}

/**
 * Applies Parisian Haussmann / Baroque block semantics and corner geometry:
 * memorial ring plaza protection (including outer-ring tangent clipping and fallback plaza),
 * axial `bosquets` green lungs sized against non-farm urban block area,
 * sliver-to-plaza conversion, `< 65°` `pan coupé` chamfers, and `lightwell` courtyard tagging.
 */
export function applyHaussmannBlocks(ctx: MorphologyHookContext): void {
  if (ctx.blocks.length === 0 || processedBlockArrays.has(ctx.blocks)) return;
  const mpu = Math.max(1e-4, ctx.metersPerUnit);
  const minAreaU = MIN_BLOCK_AREA_M2 / (mpu * mpu);

  const metrics: BlockMetrics[] = [];
  for (let i = 0; i < ctx.blocks.length; i += 1) {
    const m = buildBlockMetrics(ctx.blocks[i], i, mpu);
    if (!m) continue;
    metrics.push(m);
  }
  if (metrics.length === 0) return;

  const protectedIndices = new Set<number>();

  // 1. Protect the central Étoile memorial plaza inside `st-hau-etoile-ring`.
  const hub = resolveEtoileHub(ctx);
  let hasRingPlaza = false;
  for (let i = 0; i < metrics.length; i += 1) {
    const m = metrics[i];
    const dHub = Math.hypot(m.centroid[0] - hub.x, m.centroid[1] - hub.y);
    if (dHub <= hub.meanR * 0.85 || allVerticesInsideCircle(m.open, hub.x, hub.y, hub.outerCutR)) {
      markAsMemorialPlaza(m.block);
      protectedIndices.add(m.index);
      hasRingPlaza = true;
      continue;
    }
    if (blockIntrudesCircle(m.open, hub.x, hub.y, hub.outerCutR)) {
      const clipped = clipBlockOutsideCircle(m, hub, minAreaU, mpu);
      if (clipped) {
        metrics[i] = clipped;
      } else {
        markAsMemorialPlaza(m.block);
        protectedIndices.add(m.index);
        if (dHub <= hub.meanR || pointInOpenPolyXY(hub.x, hub.y, m.open)) {
          hasRingPlaza = true;
        }
      }
    }
  }

  // Ensure a dedicated circular Étoile plaza exists when no existing block covers the ring center.
  if (!hasRingPlaza) {
    const existing = ctx.blocks.find((b) => b.id === ETOILE_PLAZA_ID);
    if (!existing) {
      const plazaBlock: StreetBlockZone = {
        id: ETOILE_PLAZA_ID,
        kind: 'plaza',
        polygon: buildEtoilePlazaPolygon(hub.x, hub.y, hub.innerPlazaR),
        buildings: [],
        hasCourtyardGarden: false,
        voidSemantic: 'cellular_square',
        intentionalMacroVoid: true,
      };
      ctx.blocks.push(plazaBlock);
    } else {
      markAsMemorialPlaza(existing);
    }
  }

  // Remove market stalls intruding into the Étoile memorial plaza / ring carriageway.
  const outerCutRSq = hub.outerCutR * hub.outerCutR;
  let stallWrite = 0;
  for (let i = 0; i < ctx.marketStalls.length; i += 1) {
    const st = ctx.marketStalls[i];
    const dx = st.center[0] - hub.x;
    const dy = st.center[1] - hub.y;
    if (dx * dx + dy * dy > outerCutRSq) {
      ctx.marketStalls[stallWrite] = st;
      stallWrite += 1;
    }
  }
  ctx.marketStalls.length = stallWrite;

  // Compute non-farm urban block area so outer farmland does not dilute the 10%–16% bosquets ratio.
  let totalAllArea = 0;
  let totalUrbanArea = 0;
  for (let i = 0; i < metrics.length; i += 1) {
    const m = metrics[i];
    totalAllArea += m.area;
    if (m.block.kind !== 'farm') {
      totalUrbanArea += m.area;
    }
  }
  const bosquetsBaseArea = totalUrbanArea > 0 ? totalUrbanArea : totalAllArea;
  if (bosquetsBaseArea <= 0) return;

  // 2. Carve scale-adaptive single-axis `bosquets` green corridor (idempotent on re-entry).
  let hasExistingBosquets = false;
  for (let i = 0; i < metrics.length; i += 1) {
    const m = metrics[i];
    if (m.block.voidSemantic === 'bosquets' && m.block.intentionalMacroVoid === true) {
      protectedIndices.add(m.index);
      hasExistingBosquets = true;
    }
  }
  if (!hasExistingBosquets) {
    const bosquetsChain = selectBosquetsChain(ctx, hub, metrics, protectedIndices, bosquetsBaseArea, mpu);
    for (let i = 0; i < bosquetsChain.length; i += 1) {
      const m = bosquetsChain[i];
      markAsBosquetsPark(m.block);
      protectedIndices.add(m.index);
    }
    // Strip redundant fine `st-sub-*` alleys crossing the interior of the unified `bosquets` mall
    // so the French ceremonial green axis reads as a cohesive garden corridor.
    if (bosquetsChain.length > 0) {
      const bosquetsPolys = bosquetsChain.map((m) => ({ open: m.open, box: m.bbox }));
      let sWrite = 0;
      for (let si = 0; si < ctx.streets.length; si += 1) {
        const st = ctx.streets[si];
        let dropSub = false;
        if (st.id.startsWith('st-sub-') && !st.treeAllee && st.points.length >= 2) {
          let insideCount = 0;
          const samples = st.points.length;
          for (let pi = 0; pi < samples; pi += 1) {
            const pt = st.points[pi];
            for (let bi = 0; bi < bosquetsPolys.length; bi += 1) {
              const bp = bosquetsPolys[bi];
              if (
                pt[0] >= bp.box.minX &&
                pt[0] <= bp.box.maxX &&
                pt[1] >= bp.box.minY &&
                pt[1] <= bp.box.maxY &&
                pointInOpenPolyXY(pt[0], pt[1], bp.open)
              ) {
                insideCount += 1;
                break;
              }
            }
          }
          if (insideCount >= Math.max(2, Math.ceil(samples * 0.6))) {
            dropSub = true;
          }
        }
        if (!dropSub) {
          ctx.streets[sWrite] = st;
          sWrite += 1;
        }
      }
      ctx.streets.length = sWrite;
    }
  }

  // 3. Convert tiny/needle slivers to pocket plazas; chamfer `< 65°` corners (`pan coupé`).
  // 4. Tag remaining architectural blocks with `voidSemantic: 'lightwell'`.
  for (let i = 0; i < metrics.length; i += 1) {
    const m = metrics[i];
    if (protectedIndices.has(m.index)) continue;

    const blk = m.block;
    if (blk.kind === 'farm') continue;
    if (blk.kind === 'park') {
      if (!blk.voidSemantic) blk.voidSemantic = 'bosquets';
      continue;
    }
    if (blk.kind === 'plaza') {
      if (!blk.voidSemantic) blk.voidSemantic = 'cellular_square';
      continue;
    }
    if (blk.intentionalMacroVoid || blk.voidSemantic === 'lightwell') continue;

    if (m.isSliver) {
      markAsMemorialPlaza(blk);
      protectedIndices.add(m.index);
      continue;
    }

    applyPanCoupeChamfer(m, mpu, minAreaU);
    blk.voidSemantic = 'lightwell';
    if (blk.zoneArchetype !== 'noble_wealthy') {
      blk.hasCourtyardGarden = false;
    }
  }
  processedBlockArrays.add(ctx.blocks);
}
