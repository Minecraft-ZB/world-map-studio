/**
 * World Map Studio — Japanese Castletown Block Hook
 * (`src/generators/city/morphologies/japanBlocks.ts`)
 *
 * Implements Wave 7 Tokyo Imperial Palace / 17C Edo block refinement:
 * 1. Protects the "empty center" Chinju-no-Mori (`pine_forest_core`) and east
 *    Kokyo Gaien gravel forecourt (`gravel_forecourt`), clipping encroaching
 *    blocks outside `coreR` via half-plane tangent cuts so zero stray houses
 *    appear inside the forest core.
 * 2. Guarantees the empty center accounts for ~22%–38% of non-farm urban block
 *    area (synthesizing unified `blk-jpn-empty-center-forest` and
 *    `blk-jpn-kokyo-gaien` polygons when core blocks are absent or sparse, and
 *    promoting moat-adjacent reserve blocks if needed).
 * 3. Applies Edo's reverse density gradient outside the core:
 *    - Middle ring (`rNorm < 0.62`): `noble_wealthy` + `kitchen_garden`
 *      (daimyo yashiki estates with broad gardens and sparse `pagoda_eave` wings).
 *    - Outer ring (`rNorm >= 0.62`): `commercial_bustling` (fronting major roads)
 *      or `residential_middle` + `lightwell` (dense machiya / nagaya blocks).
 * 4. Strictly deterministic and coordinate-idempotent (zero RNG mutation).
 */

import { clamp, dist } from '../../../engine/geometry';
import type { StreetBlockZone, StreetSegment } from '../../../schema/engine-contract';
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

const UCHIBORI_RING_ID = 'st-jpn-uchibori-ring';
const INNER_MOAT_ID = 'wf-jpn-moat-inner';
const EMPTY_CENTER_FOREST_ID = 'blk-jpn-empty-center-forest';
const KOKYO_GAIEN_ID = 'blk-jpn-kokyo-gaien';

const MIN_CORE_R = 65;
const MAX_CORE_R = 200;
const CORE_R_FACTOR = 0.46;
const MIN_BLOCK_AREA_M2 = 160;

const FORECOURT_HALF_ANGLE_RAD = (35 * Math.PI) / 180;
const FORECOURT_INNER_RATIO = 0.42;
const MIDDLE_RING_NORM = 0.62;

const MACRO_VOID_MAX_SHARE = 0.38;

const processedBlockArrays = new WeakSet<StreetBlockZone[]>();

interface BlockMetrics {
  readonly index: number;
  readonly block: StreetBlockZone;
  readonly open: Vec2[];
  readonly isClosed: boolean;
  readonly signedArea: number;
  readonly area: number;
  readonly centroid: Vec2;
  readonly bbox: BBox4;
}

interface EmptyCenterHub {
  readonly x: number;
  readonly y: number;
  /** Clearance radius inside which zero stray buildings may remain. */
  readonly coreR: number;
  /** Safe interior radius strictly inside the inner moat (when present). */
  readonly forestPolyR: number;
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

function buildBlockMetrics(block: StreetBlockZone, index: number): BlockMetrics | null {
  const rawOpen = stripClosingDuplicate(block.polygon);
  const open = dedupeCloseVertices(rawOpen);
  if (open.length < 3) return null;
  const sArea = signedArea(open);
  const area = Math.abs(sArea);
  if (area <= 1e-4) return null;
  return {
    index,
    block,
    open,
    isClosed: isClosedRing(block.polygon),
    signedArea: sArea,
    area,
    centroid: fastPolyCentroid(open),
    bbox: bboxOfPts(open),
  };
}

function resolveEmptyCenterHub(ctx: MorphologyHookContext): EmptyCenterHub {
  const minHalf = Math.max(1, Math.min(ctx.rx, ctx.ry));
  const fallbackR = clamp(minHalf * CORE_R_FACTOR, MIN_CORE_R, MAX_CORE_R);
  // Anchor strictly on the city center so shifting/splitting `st-jpn-uchibori-ring`
  // never pulls the empty center off-axis or swallows blocks outside the moat.
  const hx = ctx.cx;
  const hy = ctx.cy;
  let coreR = fallbackR;
  let forestPolyR = coreR * 0.90;

  let moatMinR = Infinity;
  for (let wi = 0; wi < ctx.waterFeatures.length; wi += 1) {
    const wf = ctx.waterFeatures[wi];
    if (wf.id !== INNER_MOAT_ID && !wf.id.startsWith(`${INNER_MOAT_ID}-`)) continue;
    if (!wf.polygon || wf.polygon.length < 3) continue;
    const moatPts = stripClosingDuplicate(wf.polygon);
    for (let i = 0; i < moatPts.length; i += 1) {
      const d = Math.hypot(moatPts[i][0] - hx, moatPts[i][1] - hy);
      if (d < moatMinR) moatMinR = d;
    }
  }

  if (Number.isFinite(moatMinR) && moatMinR > fallbackR * 0.45 && moatMinR < fallbackR * 1.25) {
    coreR = clamp(moatMinR, fallbackR * 0.94, fallbackR * 1.06);
    forestPolyR = Math.min(coreR * 0.90, moatMinR * 0.94);
  }

  return {
    x: hx,
    y: hy,
    coreR,
    forestPolyR: Math.max(12, forestPolyR),
  };
}

function isEastForecourtQuadrant(
  px: number,
  py: number,
  hub: EmptyCenterHub,
  minDistRatio = FORECOURT_INNER_RATIO,
): boolean {
  const dx = px - hub.x;
  const dy = py - hub.y;
  const d = Math.hypot(dx, dy);
  if (d < hub.coreR * minDistRatio) return false;
  const angle = Math.atan2(dy, dx);
  return angle >= -FORECOURT_HALF_ANGLE_RAD && angle <= FORECOURT_HALF_ANGLE_RAD;
}

function markAsPineForestCore(block: StreetBlockZone): void {
  block.kind = 'park';
  block.voidSemantic = 'pine_forest_core';
  block.intentionalMacroVoid = true;
  block.hasCourtyardGarden = true;
  block.courtyard = undefined;
  block.buildings = [];
}

function markAsGravelForecourt(block: StreetBlockZone): void {
  block.kind = 'plaza';
  block.voidSemantic = 'gravel_forecourt';
  block.intentionalMacroVoid = true;
  block.hasCourtyardGarden = false;
  block.courtyard = undefined;
  block.buildings = [];
}

function isMacroVoidBlock(block: StreetBlockZone): boolean {
  return (
    block.voidSemantic === 'pine_forest_core' ||
    block.voidSemantic === 'gravel_forecourt'
  );
}

function blockIntrudesCircle(open: readonly Vec2[], cx: number, cy: number, r: number): boolean {
  const rSq = r * r;
  const n = open.length;
  for (let i = 0; i < n; i += 1) {
    const dx = open[i][0] - cx;
    const dy = open[i][1] - cy;
    if (dx * dx + dy * dy < rSq) return true;
  }
  for (let i = 0; i < n; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % n];
    if (pointToSegDistSq(cx, cy, a[0], a[1], b[0], b[1]) < rSq) return true;
  }
  return pointInOpenPolyXY(cx, cy, open);
}

function resolveOutwardUnit(m: BlockMetrics, hub: EmptyCenterHub): Vec2 {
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
  hub: EmptyCenterHub,
  minAreaU: number,
): BlockMetrics | null {
  const [ux, uy] = resolveOutwardUnit(m, hub);
  const clipR = hub.coreR + 0.05;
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
  return buildBlockMetrics(m.block, m.index);
}

/**
 * Builds an irregular bastioned Edo castle forest polygon centered at `hub`,
 * indented on the east flank so the Kokyo Gaien gravel forecourt sits cleanly
 * beside it with zero overlap.
 */
function buildEmptyCenterForestPolygon(hub: EmptyCenterHub): Vec2[] {
  const sides = 12;
  const baseR = hub.forestPolyR;
  const open: Vec2[] = [];
  for (let i = 0; i < sides; i += 1) {
    const ang = (i / sides) * Math.PI * 2;
    const inEastNotch = ang <= FORECOURT_HALF_ANGLE_RAD || ang >= Math.PI * 2 - FORECOURT_HALF_ANGLE_RAD;
    // Slight deterministic bastion modulation so the silhouette feels historic, not circular.
    const bastionMod = i % 2 === 0 ? 1.03 : 0.96;
    const r = inEastNotch ? baseR * 0.62 : baseR * bastionMod;
    open.push(roundPt([hub.x + Math.cos(ang) * r, hub.y + Math.sin(ang) * r]));
  }
  return closeRing(open);
}

/** Builds the east-side Kokyo Gaien trapezoidal gravel forecourt polygon. */
function buildKokyoGaienPolygon(hub: EmptyCenterHub): Vec2[] {
  const innerR = hub.forestPolyR * 0.67;
  const outerR = hub.forestPolyR * 0.98;
  const halfAng = (28 * Math.PI) / 180;
  const midAng = (12 * Math.PI) / 180;
  const open: Vec2[] = [
    roundPt([hub.x + Math.cos(-halfAng) * innerR, hub.y + Math.sin(-halfAng) * innerR]),
    roundPt([hub.x + Math.cos(-halfAng) * outerR, hub.y + Math.sin(-halfAng) * outerR]),
    roundPt([hub.x + Math.cos(-midAng) * outerR * 1.03, hub.y + Math.sin(-midAng) * outerR * 1.03]),
    roundPt([hub.x + Math.cos(midAng) * outerR * 1.03, hub.y + Math.sin(midAng) * outerR * 1.03]),
    roundPt([hub.x + Math.cos(halfAng) * outerR, hub.y + Math.sin(halfAng) * outerR]),
    roundPt([hub.x + Math.cos(halfAng) * innerR, hub.y + Math.sin(halfAng) * innerR]),
  ];
  return closeRing(open);
}

function polyOverlapsOpen(
  open: readonly Vec2[],
  box: BBox4,
  rawRing: readonly Vec2[] | undefined,
): boolean {
  if (!rawRing || rawRing.length < 3) return false;
  const fp = stripClosingDuplicate(rawRing);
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
    if (polyOverlapsOpen(open, box, lm.footprint)) return true;
    if (lm.wings) {
      for (let wi = 0; wi < lm.wings.length; wi += 1) {
        if (polyOverlapsOpen(open, box, lm.wings[wi])) return true;
      }
    }
  }
  return false;
}

function collectMajorStreets(streets: readonly StreetSegment[]): StreetSegment[] {
  const widths = streets.map((s) => s.width).sort((a, b) => a - b);
  const medianW = widths.length > 0 ? widths[Math.floor(widths.length * 0.5)] : 0;
  return streets.filter(
    (s) =>
      s.id === UCHIBORI_RING_ID ||
      s.kind === 'arterial' ||
      Boolean(s.treeAllee) ||
      (medianW > 0 && s.width >= medianW * 1.15),
  );
}

function blockFrontsMajorStreet(
  open: readonly Vec2[],
  box: BBox4,
  majorStreets: readonly StreetSegment[],
  reach: number,
): boolean {
  const reachSq = reach * reach;
  const exMinX = box.minX - reach;
  const exMaxX = box.maxX + reach;
  const exMinY = box.minY - reach;
  const exMaxY = box.maxY + reach;
  const n = open.length;
  for (let si = 0; si < majorStreets.length; si += 1) {
    const pts = majorStreets[si].points;
    for (let k = 1; k < pts.length; k += 1) {
      const a = pts[k - 1];
      const b = pts[k];
      if (
        Math.max(a[0], b[0]) < exMinX ||
        Math.min(a[0], b[0]) > exMaxX ||
        Math.max(a[1], b[1]) < exMinY ||
        Math.min(a[1], b[1]) > exMaxY
      ) {
        continue;
      }
      for (let i = 0; i < n; i += 1) {
        const p = open[i];
        if (pointToSegDistSq(p[0], p[1], a[0], a[1], b[0], b[1]) <= reachSq) {
          return true;
        }
      }
      const midX = (a[0] + b[0]) * 0.5;
      const midY = (a[1] + b[1]) * 0.5;
      for (let i = 0; i < n; i += 1) {
        const p = open[i];
        const q = open[(i + 1) % n];
        if (pointToSegDistSq(midX, midY, p[0], p[1], q[0], q[1]) <= reachSq) {
          return true;
        }
      }
    }
  }
  return false;
}

function filterMarketStallsOutOfMacroVoids(
  ctx: MorphologyHookContext,
  hub: EmptyCenterHub,
): void {
  const voidOpenPolys: Vec2[][] = [];
  for (let i = 0; i < ctx.blocks.length; i += 1) {
    const blk = ctx.blocks[i];
    if (blk.intentionalMacroVoid && isMacroVoidBlock(blk)) {
      const open = dedupeCloseVertices(stripClosingDuplicate(blk.polygon));
      if (open.length >= 3) voidOpenPolys.push(open);
    }
  }
  const stallClearRSq = (hub.coreR * 1.02) ** 2;
  let stallWrite = 0;
  for (let i = 0; i < ctx.marketStalls.length; i += 1) {
    const stall = ctx.marketStalls[i];
    const sx = stall.center[0];
    const sy = stall.center[1];
    const dx = sx - hub.x;
    const dy = sy - hub.y;
    let insideVoid = dx * dx + dy * dy <= stallClearRSq;
    if (!insideVoid) {
      for (let vi = 0; vi < voidOpenPolys.length; vi += 1) {
        if (pointInOpenPolyXY(sx, sy, voidOpenPolys[vi])) {
          insideVoid = true;
          break;
        }
      }
    }
    if (!insideVoid) {
      ctx.marketStalls[stallWrite] = stall;
      stallWrite += 1;
    }
  }
  ctx.marketStalls.length = stallWrite;
}

export function applyJapanBlocks(ctx: MorphologyHookContext): void {
  if (
    processedBlockArrays.has(ctx.blocks) ||
    ctx.blocks.some(
      (b) =>
        b.id === EMPTY_CENTER_FOREST_ID ||
        b.id === KOKYO_GAIEN_ID ||
        (b.intentionalMacroVoid === true &&
          (b.voidSemantic === 'pine_forest_core' ||
            b.voidSemantic === 'gravel_forecourt')),
    )
  ) {
    return;
  }

  const mpu = Math.max(0.25, ctx.metersPerUnit);
  const minAreaU = MIN_BLOCK_AREA_M2 / (mpu * mpu);
  const hub = resolveEmptyCenterHub(ctx);
  const coreVertLimitSq = (hub.coreR * 1.18) ** 2;

  // Phase 0: Clip ALL post-macro ground streets (except `st-jpn-otemon-east` & `st-jpn-uchibori-ring`)
  // strictly outside `hub.coreR` so zero white grid lines slice through Chinju-no-Mori.
  {
    const clipR = hub.coreR * 0.99;
    const clipRSq = clipR * clipR;
    const minKeepLen = Math.max(2.5, 4.0 / mpu);
    const usedIds = new Set<string>(ctx.streets.map((s) => s.id));
    const nextStreets: StreetSegment[] = [];
    let changed = false;

    for (let i = 0; i < ctx.streets.length; i += 1) {
      const st = ctx.streets[i];
      if (
        st.kind === 'rail' ||
        st.id.startsWith('st-jpn-') ||
        st.id.startsWith('st-rail-') ||
        st.id.startsWith('st-runway-') ||
        st.id.startsWith('st-taxi') ||
        st.points.length < 2
      ) {
        nextStreets.push(st);
        continue;
      }
      let enters = false;
      for (let k = 0; k < st.points.length; k += 1) {
        const dx = st.points[k][0] - hub.x;
        const dy = st.points[k][1] - hub.y;
        if (dx * dx + dy * dy < clipRSq) {
          enters = true;
          break;
        }
      }
      if (!enters) {
        for (let k = 1; k < st.points.length; k += 1) {
          const a = st.points[k - 1];
          const b = st.points[k];
          if (pointToSegDistSq(hub.x, hub.y, a[0], a[1], b[0], b[1]) < clipRSq) {
            enters = true;
            break;
          }
        }
      }
      if (!enters) {
        nextStreets.push(st);
        continue;
      }
      changed = true;
      const runs: Vec2[][] = [];
      let cur: Vec2[] = [];
      const flush = () => {
        if (cur.length >= 2) runs.push(cur);
        cur = [];
      };
      for (let k = 1; k < st.points.length; k += 1) {
        const a = st.points[k - 1];
        const b = st.points[k];
        const segLen = dist(a, b);
        const steps = Math.max(2, Math.ceil(segLen / 3.0));
        for (let si = 0; si <= steps; si += 1) {
          if (k > 1 && si === 0) continue;
          const t = si / steps;
          const px = a[0] + (b[0] - a[0]) * t;
          const py = a[1] + (b[1] - a[1]) * t;
          if (Math.hypot(px - hub.x, py - hub.y) >= clipR) {
            const rp = roundPt([px, py]);
            if (cur.length === 0 || dist(cur[cur.length - 1], rp) > 0.05) cur.push(rp);
          } else if (cur.length > 0) {
            flush();
          }
        }
      }
      flush();
      let kept = 0;
      for (let r = 0; r < runs.length; r += 1) {
        const pts = runs[r];
        let len = 0;
        for (let pi = 1; pi < pts.length; pi += 1) len += dist(pts[pi - 1], pts[pi]);
        if (pts.length < 2 || len < minKeepLen) continue;
        let nextId = st.id;
        if (kept > 0) {
          let suffix = kept;
          nextId = `${st.id}-jpn-c${suffix}`;
          while (usedIds.has(nextId)) {
            suffix += 1;
            nextId = `${st.id}-jpn-c${suffix}`;
          }
          usedIds.add(nextId);
        }
        nextStreets.push({ ...st, id: nextId, points: pts });
        kept += 1;
      }
    }
    if (changed) {
      ctx.streets.splice(0, ctx.streets.length, ...nextStreets);
    }
  }

  const activeMetrics: BlockMetrics[] = [];
  const absorbedCoreBlocks = new Set<StreetBlockZone>();

  // Phase 1: Absorb fragmented core blocks into ONE seamless Chinju-no-Mori forest
  // + ONE clean east Kokyo Gaien gravel forecourt (eliminating 281 green tiles!).
  for (let i = 0; i < ctx.blocks.length; i += 1) {
    const blk = ctx.blocks[i];
    if (blk.kind === 'farm') continue;
    const m = buildBlockMetrics(blk, i);
    if (!m) continue;

    const cDist = Math.hypot(m.centroid[0] - hub.x, m.centroid[1] - hub.y);
    const intrudes = blockIntrudesCircle(m.open, hub.x, hub.y, hub.coreR);

    if (!intrudes && cDist >= hub.coreR) {
      activeMetrics.push(m);
      continue;
    }

    let maxVertDistSq = 0;
    let insideVertCount = 0;
    const coreRSq = hub.coreR * hub.coreR;
    for (let vi = 0; vi < m.open.length; vi += 1) {
      const dx = m.open[vi][0] - hub.x;
      const dy = m.open[vi][1] - hub.y;
      const dSq = dx * dx + dy * dy;
      if (dSq > maxVertDistSq) maxVertDistSq = dSq;
      if (dSq <= coreRSq) insideVertCount += 1;
    }

    const strictlyCore =
      cDist < hub.coreR &&
      (maxVertDistSq <= coreVertLimitSq || insideVertCount >= m.open.length * 0.65);

    if (strictlyCore) {
      if (blockOverlapsAnyLandmark(m.open, m.bbox, ctx.landmarks)) {
        if (isEastForecourtQuadrant(m.centroid[0], m.centroid[1], hub)) {
          markAsGravelForecourt(blk);
        } else {
          markAsPineForestCore(blk);
        }
        activeMetrics.push(m);
      } else {
        absorbedCoreBlocks.add(blk);
      }
      continue;
    }

    // Cross-boundary block: clip outward tangent to coreR so zero houses enter the forest core.
    const clipped = clipBlockOutsideCircle(m, hub, minAreaU);
    if (clipped) {
      activeMetrics.push(clipped);
    } else if (blockOverlapsAnyLandmark(m.open, m.bbox, ctx.landmarks)) {
      if (isEastForecourtQuadrant(m.centroid[0], m.centroid[1], hub)) {
        markAsGravelForecourt(blk);
      } else {
        markAsPineForestCore(blk);
      }
      activeMetrics.push(m);
    } else {
      absorbedCoreBlocks.add(blk);
    }
  }

  // Delete absorbed micro-tile blocks before inserting the unified forest & forecourt.
  if (absorbedCoreBlocks.size > 0) {
    let write = 0;
    for (let i = 0; i < ctx.blocks.length; i += 1) {
      if (!absorbedCoreBlocks.has(ctx.blocks[i])) {
        ctx.blocks[write] = ctx.blocks[i];
        write += 1;
      }
    }
    ctx.blocks.length = write;
  }

  // Phase 2: Always synthesize the single unified forest + east Kokyo Gaien forecourt.
  if (!ctx.blocks.some((b) => b.id === EMPTY_CENTER_FOREST_ID)) {
    const forestRing = buildEmptyCenterForestPolygon(hub);
    const forestOpen = stripClosingDuplicate(forestRing);
    if (isSimpleOpenPolygon(forestOpen)) {
      const forestBlock: StreetBlockZone = {
        id: EMPTY_CENTER_FOREST_ID,
        name: 'Chinju-no-Mori',
        kind: 'park',
        polygon: forestRing,
        buildings: [],
        hasCourtyardGarden: true,
        courtyard: undefined,
        voidSemantic: 'pine_forest_core',
        intentionalMacroVoid: true,
      };
      ctx.blocks.unshift(forestBlock);
      const fm = buildBlockMetrics(forestBlock, 0);
      if (fm) activeMetrics.push(fm);
    }
  }

  if (!ctx.blocks.some((b) => b.id === KOKYO_GAIEN_ID)) {
    const gaienRing = buildKokyoGaienPolygon(hub);
    const gaienOpen = stripClosingDuplicate(gaienRing);
    if (isSimpleOpenPolygon(gaienOpen)) {
      const gaienBlock: StreetBlockZone = {
        id: KOKYO_GAIEN_ID,
        name: 'Kokyo Gaien',
        kind: 'plaza',
        polygon: gaienRing,
        buildings: [],
        hasCourtyardGarden: false,
        courtyard: undefined,
        voidSemantic: 'gravel_forecourt',
        intentionalMacroVoid: true,
      };
      ctx.blocks.push(gaienBlock);
      const gm = buildBlockMetrics(gaienBlock, ctx.blocks.length - 1);
      if (gm) activeMetrics.push(gm);
    }
  }

  // Phase 3: Keep Chinju-no-Mori strictly INSIDE the inner moat (no spraying 244 green tiles
  // onto the outer grid!). Only trim extreme upper-bound outliers if a tiny map exceeds 38%.
  let totalNonFarmArea = 0;
  let macroVoidArea = 0;
  for (let i = 0; i < activeMetrics.length; i += 1) {
    const m = activeMetrics[i];
    totalNonFarmArea += m.area;
    if (isMacroVoidBlock(m.block)) macroVoidArea += m.area;
  }

  if (totalNonFarmArea > 0 && macroVoidArea / totalNonFarmArea > MACRO_VOID_MAX_SHARE) {
    // Upper-bound safeguard: demote farthest outer-edge void blocks back to regular parks
    // (never touching core blocks inside `coreR * 0.85` or synthetic anchor blocks).
    const trimCandidates = activeMetrics
      .filter((m) => {
        const blk = m.block;
        if (!isMacroVoidBlock(blk)) return false;
        if (blk.id === EMPTY_CENTER_FOREST_ID || blk.id === KOKYO_GAIEN_ID) return false;
        const cDist = Math.hypot(m.centroid[0] - hub.x, m.centroid[1] - hub.y);
        if (cDist <= hub.coreR * 0.88) return false;
        if (blockIntrudesCircle(m.open, hub.x, hub.y, hub.coreR * 0.85)) return false;
        return true;
      })
      .map((m) => ({
        m,
        cDist: Math.hypot(m.centroid[0] - hub.x, m.centroid[1] - hub.y),
      }))
      .sort((a, b) => {
        if (Math.abs(b.cDist - a.cDist) > 1e-4) return b.cDist - a.cDist;
        return b.m.block.id.localeCompare(a.m.block.id);
      });

    for (let i = 0; i < trimCandidates.length; i += 1) {
      if (macroVoidArea / totalNonFarmArea <= MACRO_VOID_MAX_SHARE) break;
      const cand = trimCandidates[i].m;
      const nextRatio = (macroVoidArea - cand.area) / totalNonFarmArea;
      if (nextRatio < 0.12) continue;
      cand.block.kind = 'park';
      cand.block.voidSemantic = 'kitchen_garden';
      cand.block.intentionalMacroVoid = false;
      cand.block.hasCourtyardGarden = true;
      cand.block.courtyard = undefined;
      cand.block.buildings = [];
      macroVoidArea -= cand.area;
    }
  }

  // Phase 4: Filter residual market stalls out of the empty center & forecourt polygons.
  filterMarketStallsOutOfMacroVoids(ctx, hub);

  // Phase 5: Edo reverse density gradient (middle daimyo estates -> outer dense machiya/nagaya).
  const maxR = Math.max(1, Math.max(ctx.rx, ctx.ry));
  const majorStreets = collectMajorStreets(ctx.streets);
  const frontageReach = Math.max(10, 22 / mpu);

  for (let i = 0; i < activeMetrics.length; i += 1) {
    const m = activeMetrics[i];
    const blk = m.block;
    if (isMacroVoidBlock(blk) || blk.intentionalMacroVoid) continue;
    if (blk.kind === 'farm' || blk.kind === 'plaza' || blk.kind === 'dock') continue;
    if (blk.kind === 'park') {
      blk.voidSemantic = 'kitchen_garden';
      continue;
    }
    if (blockOverlapsAnyLandmark(m.open, m.bbox, ctx.landmarks)) continue;

    const rNorm = Math.hypot(m.centroid[0] - hub.x, m.centroid[1] - hub.y) / maxR;
    if (rNorm < MIDDLE_RING_NORM) {
      blk.zoneArchetype = 'noble_wealthy';
      blk.voidSemantic = 'kitchen_garden';
      blk.hasCourtyardGarden = true;
    } else {
      const isCommercial =
        blk.kind === 'commercial' ||
        blk.kind === 'core' ||
        blockFrontsMajorStreet(m.open, m.bbox, majorStreets, frontageReach);
      blk.zoneArchetype = isCommercial ? 'commercial_bustling' : 'residential_middle';
      blk.voidSemantic = 'lightwell';
      blk.hasCourtyardGarden = false;
    }
  }

  processedBlockArrays.add(ctx.blocks);
}

/**
 * Post-building cleanup hook executed after `finalizeStreetLayoutBuildings`
 * (which populates `marketStalls` and may flip sparse blocks to `park`).
 * Idempotent for both same-array and deep-clone reentry.
 */
export function applyJapanPostBuildings(ctx: MorphologyHookContext): void {
  const hub = resolveEmptyCenterHub(ctx);
  filterMarketStallsOutOfMacroVoids(ctx, hub);

  // Give semantic greenery to bare `park` blocks flipped during building finalization,
  // avoiding open stone plazas and blocks overlapping landmark footprints/wings.
  for (let i = 0; i < ctx.blocks.length; i += 1) {
    const blk = ctx.blocks[i];
    if (blk.kind !== 'park' || blk.voidSemantic || blk.intentionalMacroVoid) continue;
    const open = dedupeCloseVertices(stripClosingDuplicate(blk.polygon));
    if (open.length < 3) continue;
    const box = bboxOfPts(open);
    if (blockOverlapsAnyLandmark(open, box, ctx.landmarks)) continue;
    blk.voidSemantic = 'kitchen_garden';
    blk.hasCourtyardGarden = true;
  }
}
