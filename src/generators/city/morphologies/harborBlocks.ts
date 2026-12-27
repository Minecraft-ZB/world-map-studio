/**
 * World Map Studio — Crescent Harbor Block & Courtyard Hook
 * (`src/generators/city/morphologies/harborBlocks.ts`)
 *
 * Brings 1767 Bath Royal Crescent character to `crescent_harbor` blocks while
 * strictly preserving Wave 6 `PORT north/east/south/west` building-count and
 * geometry guards:
 *   1. Reserves 1–2 waterfront Bath Crescent sea-view lawns (`kind: 'park'`,
 *      `voidSemantic: 'central_park'`, `intentionalMacroVoid: true`) capped at
 *      `<= 3.5%` of total non-farm urban block area.
 *   2. Applies restrained deterministic symmetric chamfers (`2–4m / mpu`) on
 *      true convex acute corners (`< 65°`) of general buildable blocks only,
 *      with full simplicity, area-floor, courtyard-containment, and idempotency
 *      guards (zero RNG drift).
 *   3. Eliminates bare beige interior courtyards across all non-farm, non-dock,
 *      non-landmark, non-open-plaza blocks (`kitchen_garden` vs `lightwell`),
 *      plus `applyHarborPostBuildings` to reconcile bare `park` blocks promoted
 *      by `finalizeStreetLayoutBuildings`.
 */

import { clamp, dist } from '../../../engine/geometry';
import type {
  StreetBlockZone,
  StreetWaterFeature,
} from '../../../schema/engine-contract';
import type { Vec2 } from '../../../schema/types';
import {
  bboxOfPts,
  minDistToOpenRing,
  pointInOpenPolyXY,
  pointToSegDistSq,
  signedArea,
  stripClosingDuplicate,
  type BBox4,
} from '../../buildingSynthesizer';
import { fastPolyCentroid } from '../cityGeometry';
import type { MorphologyHookContext } from './types';

const MAX_CRESCENT_LAWN_COUNT = 2;
const MAX_CRESCENT_LAWN_AREA_RATIO = 0.035;
const TARGET_CRESCENT_LAWN_AREA_RATIO = 0.014;
const WATERFRONT_SEARCH_RATIO = 0.38;
const LAWN_MIN_SPACING_RATIO = 0.1;
const LAWN_MAX_SPACING_RATIO = 0.85;

const ACUTE_CORNER_MAX_DEG = 65;
const CHAMFER_MIN_M = 2.0;
const CHAMFER_SPAN_M = 2.0; // Matches MORPHOLOGY_BREATHING_PROFILES.crescent_harbor.cornerChamferM [2, 4]
const MAX_EDGE_CUT_RATIO = 0.28;
const MIN_CHAMFER_EDGE_U = 1.0;
const MIN_CHAMFER_CUT_U = 0.2;
const MIN_CHAMFER_AREA_RATIO = 0.82;
const MIN_CHAMFER_BLOCK_AREA_U = 18;

const DEDUPE_EPS = 1e-4;
const SANITIZE_EPS = 1.5e-3;
const SANITIZE_EPS_SQ = SANITIZE_EPS * SANITIZE_EPS;
const SEG_EPS = 1e-7;

const chamferedBlockArrays = new WeakSet<StreetBlockZone[]>();

interface HarborBlockMetrics {
  readonly block: StreetBlockZone;
  readonly open: Vec2[];
  readonly area: number;
  readonly centroid: Vec2;
  readonly bbox: BBox4;
  readonly overlapsLandmark: boolean;
}

interface WaterRef {
  readonly open: Vec2[];
  readonly bbox: BBox4;
}

function hashId(value: string): number {
  let h = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function roundPt2(x: number, y: number): Vec2 {
  return [Math.round(x * 100) / 100, Math.round(y * 100) / 100];
}

function isClosedRing(poly: readonly Vec2[]): boolean {
  if (poly.length < 4) return false;
  const first = poly[0];
  const last = poly[poly.length - 1];
  return Math.abs(first[0] - last[0]) < 1e-6 && Math.abs(first[1] - last[1]) < 1e-6;
}

function closeRing(open: readonly Vec2[]): Vec2[] {
  if (open.length === 0) return [];
  const out = open.map((p): Vec2 => [p[0], p[1]]);
  out.push([open[0][0], open[0][1]]);
  return out;
}

function stripAndDedupeOpenRing(poly: readonly Vec2[]): Vec2[] {
  const raw = stripClosingDuplicate(poly);
  const out: Vec2[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const p = raw[i];
    if (out.length === 0 || dist(out[out.length - 1], p) >= DEDUPE_EPS) {
      out.push([p[0], p[1]]);
    }
  }
  while (out.length > 1 && dist(out[out.length - 1], out[0]) < DEDUPE_EPS) {
    out.pop();
  }
  return out;
}

/**
 * Strips near-duplicate vertices (`dist < 1.5e-3`) and micro-collinear
 * interior vertices (`pointToSegDist < 1.5e-3`) so untouched non-farm
 * blocks satisfy `isSimpleOpenPolygon` without changing geometry or drifting
 * on re-entry.
 */
function sanitizeNonFarmBlockPolygons(blocks: StreetBlockZone[]): void {
  for (let bi = 0; bi < blocks.length; bi += 1) {
    const blk = blocks[bi];
    if (blk.kind === 'farm' || !blk.polygon || blk.polygon.length < 3) continue;
    const wasClosed = isClosedRing(blk.polygon);
    const rawOpen = stripClosingDuplicate(blk.polygon);
    if (rawOpen.length < 3) continue;

    // 1. Remove consecutive near-duplicate vertices (including wrap-around).
    const deduped: Vec2[] = [];
    for (let i = 0; i < rawOpen.length; i += 1) {
      const p = rawOpen[i];
      if (deduped.length === 0 || dist(deduped[deduped.length - 1], p) >= SANITIZE_EPS) {
        deduped.push([p[0], p[1]]);
      }
    }
    while (deduped.length > 1 && dist(deduped[deduped.length - 1], deduped[0]) < SANITIZE_EPS) {
      deduped.pop();
    }
    if (deduped.length < 3) continue;

    // 2. Remove micro-collinear vertices strictly on the chord between neighbors.
    const cleanOpen: Vec2[] = [];
    const dn = deduped.length;
    for (let i = 0; i < dn; i += 1) {
      const prev = cleanOpen.length > 0 ? cleanOpen[cleanOpen.length - 1] : deduped[dn - 1];
      const cur = deduped[i];
      const next = i === dn - 1 ? (cleanOpen[0] ?? deduped[0]) : deduped[i + 1];
      if (
        dn - (i + 1) + cleanOpen.length >= 3 &&
        pointToSegDistSq(cur[0], cur[1], prev[0], prev[1], next[0], next[1]) < SANITIZE_EPS_SQ
      ) {
        continue;
      }
      cleanOpen.push(cur);
    }

    if (
      cleanOpen.length >= 3 &&
      cleanOpen.length < rawOpen.length &&
      Math.abs(signedArea(cleanOpen)) > 1e-4 &&
      isSimpleOpenPolygon(cleanOpen)
    ) {
      blk.polygon = wasClosed ? closeRing(cleanOpen) : cleanOpen;
    }
  }
}

function bboxOverlaps(a: BBox4, b: BBox4): boolean {
  return !(a.maxX < b.minX || a.minX > b.maxX || a.maxY < b.minY || a.minY > b.maxY);
}

function bboxGap(a: BBox4, b: BBox4): number {
  const dx = a.maxX < b.minX ? b.minX - a.maxX : b.maxX < a.minX ? a.minX - b.maxX : 0;
  const dy = a.maxY < b.minY ? b.minY - a.maxY : b.maxY < a.minY ? a.minY - b.maxY : 0;
  return Math.hypot(dx, dy);
}

function orient2D(a: Vec2, b: Vec2, c: Vec2): number {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function onSegmentInclusive(a: Vec2, b: Vec2, p: Vec2): boolean {
  return (
    p[0] >= Math.min(a[0], b[0]) - SEG_EPS &&
    p[0] <= Math.max(a[0], b[0]) + SEG_EPS &&
    p[1] >= Math.min(a[1], b[1]) - SEG_EPS &&
    p[1] <= Math.max(a[1], b[1]) + SEG_EPS
  );
}

function segmentsIntersectInclusive(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const o1 = orient2D(a, b, c);
  const o2 = orient2D(a, b, d);
  const o3 = orient2D(c, d, a);
  const o4 = orient2D(c, d, b);

  if (
    ((o1 > SEG_EPS && o2 < -SEG_EPS) || (o1 < -SEG_EPS && o2 > SEG_EPS)) &&
    ((o3 > SEG_EPS && o4 < -SEG_EPS) || (o3 < -SEG_EPS && o4 > SEG_EPS))
  ) {
    return true;
  }

  if (Math.abs(o1) <= SEG_EPS && onSegmentInclusive(a, b, c)) return true;
  if (Math.abs(o2) <= SEG_EPS && onSegmentInclusive(a, b, d)) return true;
  if (Math.abs(o3) <= SEG_EPS && onSegmentInclusive(c, d, a)) return true;
  if (Math.abs(o4) <= SEG_EPS && onSegmentInclusive(c, d, b)) return true;
  return false;
}

function isSimpleOpenPolygon(open: readonly Vec2[]): boolean {
  const n = open.length;
  if (n < 3) return false;
  for (let i = 0; i < n; i += 1) {
    if (dist(open[i], open[(i + 1) % n]) < DEDUPE_EPS) return false;
  }
  for (let i = 0; i < n; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % n];
    for (let j = i + 2; j < n; j += 1) {
      if (i === 0 && j === n - 1) continue;
      const c = open[j];
      const d = open[(j + 1) % n];
      if (segmentsIntersectInclusive(a, b, c, d)) return false;
    }
  }
  return true;
}

function polyOverlapsOpen(
  open: readonly Vec2[],
  box: BBox4,
  otherRing: readonly Vec2[],
): boolean {
  const other = stripAndDedupeOpenRing(otherRing);
  if (other.length < 3) return false;
  const otherBox = bboxOfPts(other);
  if (!bboxOverlaps(box, otherBox)) return false;

  for (let i = 0; i < other.length; i += 1) {
    if (pointInOpenPolyXY(other[i][0], other[i][1], open)) return true;
  }
  for (let i = 0; i < open.length; i += 1) {
    if (pointInOpenPolyXY(open[i][0], open[i][1], other)) return true;
  }
  for (let i = 0; i < open.length; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % open.length];
    for (let j = 0; j < other.length; j += 1) {
      const c = other[j];
      const d = other[(j + 1) % other.length];
      if (segmentsIntersectInclusive(a, b, c, d)) return true;
    }
  }
  return false;
}

function polyContainsOpenRing(outer: readonly Vec2[], inner: readonly Vec2[]): boolean {
  if (outer.length < 3 || inner.length < 3) return false;
  for (let i = 0; i < inner.length; i += 1) {
    if (!pointInOpenPolyXY(inner[i][0], inner[i][1], outer)) return false;
  }
  for (let i = 0; i < inner.length; i += 1) {
    const a = inner[i];
    const b = inner[(i + 1) % inner.length];
    for (let j = 0; j < outer.length; j += 1) {
      const c = outer[j];
      const d = outer[(j + 1) % outer.length];
      if (segmentsIntersectInclusive(a, b, c, d)) return false;
    }
  }
  return true;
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
    if (lm.footprint && lm.footprint.length >= 3 && polyOverlapsOpen(open, box, lm.footprint)) {
      return true;
    }
    if (lm.wings && lm.wings.length > 0) {
      for (let wi = 0; wi < lm.wings.length; wi += 1) {
        const wing = lm.wings[wi];
        if (wing && wing.length >= 3 && polyOverlapsOpen(open, box, wing)) {
          return true;
        }
      }
    }
  }
  return false;
}

function isOpenStonePlaza(blk: StreetBlockZone): boolean {
  if (
    blk.id === 'plaza-ceremonial-forecourt' ||
    blk.id.startsWith('plaza-bridgehead-')
  ) {
    return true;
  }
  return (
    blk.kind === 'plaza' &&
    !blk.hasCourtyardGarden &&
    (!blk.courtyard || blk.courtyard.length < 3) &&
    blk.intentionalMacroVoid !== true
  );
}

function buildWaterRefs(waterFeatures: readonly StreetWaterFeature[]): WaterRef[] {
  const harborRefs: WaterRef[] = [];
  const otherRefs: WaterRef[] = [];
  for (let i = 0; i < waterFeatures.length; i += 1) {
    const wf = waterFeatures[i];
    if (!wf.polygon || wf.polygon.length < 3) continue;
    const open = stripAndDedupeOpenRing(wf.polygon);
    if (open.length < 3) continue;
    const ref: WaterRef = { open, bbox: bboxOfPts(open) };
    if (wf.kind === 'harbor') {
      harborRefs.push(ref);
    } else {
      otherRefs.push(ref);
    }
  }
  return harborRefs.length > 0 ? harborRefs : otherRefs;
}

function minDistanceToWaterRefs(
  open: readonly Vec2[],
  box: BBox4,
  centroid: Vec2,
  waterRefs: readonly WaterRef[],
  fallbackCenter: Vec2,
): number {
  if (waterRefs.length === 0) {
    return dist(centroid, fallbackCenter);
  }
  let best = Infinity;
  for (let w = 0; w < waterRefs.length; w += 1) {
    const ref = waterRefs[w];
    const rough = bboxGap(box, ref.bbox);
    if (rough > best) continue;

    const dc = minDistToOpenRing(centroid[0], centroid[1], ref.open);
    if (dc < best) best = dc;
    for (let i = 0; i < open.length; i += 1) {
      const d = minDistToOpenRing(open[i][0], open[i][1], ref.open);
      if (d < best) best = d;
    }
  }
  return best;
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) * 0.5;
}

function markAsCrescentLawn(block: StreetBlockZone): void {
  block.kind = 'park';
  block.voidSemantic = 'central_park';
  block.intentionalMacroVoid = true;
  block.hasCourtyardGarden = true;
  delete block.courtyard;
  block.buildings = [];
}

function buildMetrics(ctx: MorphologyHookContext): HarborBlockMetrics[] {
  const metrics: HarborBlockMetrics[] = [];
  for (let i = 0; i < ctx.blocks.length; i += 1) {
    const block = ctx.blocks[i];
    if (!block.polygon || block.polygon.length < 3) continue;
    const open = stripAndDedupeOpenRing(block.polygon);
    if (open.length < 3) continue;
    const area = Math.abs(signedArea(open));
    if (area <= 1e-4) continue;
    const centroid = fastPolyCentroid(open);
    const bbox = bboxOfPts(open);
    metrics.push({
      block,
      open,
      area,
      centroid,
      bbox,
      overlapsLandmark: blockOverlapsAnyLandmark(open, bbox, ctx.landmarks),
    });
  }
  return metrics;
}

/**
 * Selects 1–2 waterfront Bath Royal Crescent lawns (`central_park`) strictly
 * capped at `<= 3.5%` of total non-farm urban block area so Wave 6 solid
 * building counts remain intact.
 */
function assignBathCrescentLawns(
  ctx: MorphologyHookContext,
  metrics: readonly HarborBlockMetrics[],
  mpu: number,
): void {
  // Idempotency guard: skip selection if a central_park macro-void already exists.
  if (
    ctx.blocks.some(
      (b) => b.intentionalMacroVoid === true && b.voidSemantic === 'central_park',
    )
  ) {
    return;
  }

  let totalUrbanArea = 0;
  for (let i = 0; i < metrics.length; i += 1) {
    if (metrics[i].block.kind !== 'farm') {
      totalUrbanArea += metrics[i].area;
    }
  }
  if (totalUrbanArea <= 0) return;

  const areaBudget = totalUrbanArea * MAX_CRESCENT_LAWN_AREA_RATIO;
  const waterRefs = buildWaterRefs(ctx.waterFeatures);
  const cityRadius = Math.max(40, Math.min(ctx.rx || 120, ctx.ry || 120));
  const waterfrontLimit = Math.max(36 / mpu, cityRadius * WATERFRONT_SEARCH_RATIO);

  interface LawnCandidate {
    readonly metric: HarborBlockMetrics;
    readonly waterDist: number;
    readonly isExistingPark: boolean;
  }

  const eligible: LawnCandidate[] = [];
  const eligibleParksAnySize: LawnCandidate[] = [];

  for (let i = 0; i < metrics.length; i += 1) {
    const m = metrics[i];
    const blk = m.block;
    if (
      blk.kind === 'farm' ||
      blk.kind === 'dock' ||
      blk.kind === 'core' ||
      blk.intentionalMacroVoid === true ||
      isOpenStonePlaza(blk) ||
      m.overlapsLandmark
    ) {
      continue;
    }
    const isExistingPark = blk.kind === 'park';
    const waterDist = minDistanceToWaterRefs(m.open, m.bbox, m.centroid, waterRefs, ctx.center);
    const cand: LawnCandidate = { metric: m, waterDist, isExistingPark };
    if (m.area <= areaBudget) {
      eligible.push(cand);
    } else if (isExistingPark) {
      eligibleParksAnySize.push(cand);
    }
  }

  // Only fall back to an existing park if zero candidates fit inside the 3.5% budget
  // (promoting an existing park never removes solid buildings).
  if (eligible.length === 0) {
    if (eligibleParksAnySize.length === 0) return;
    eligibleParksAnySize.sort((a, b) => {
      const wd = a.waterDist - b.waterDist;
      if (Math.abs(wd) > 1e-4) return wd;
      const ad = a.metric.area - b.metric.area;
      if (Math.abs(ad) > 1e-4) return ad;
      return a.metric.block.id.localeCompare(b.metric.block.id);
    });
    markAsCrescentLawn(eligibleParksAnySize[0].metric.block);
    return;
  }

  const frontRow = eligible.filter((c) => c.waterDist <= waterfrontLimit);
  const pool = frontRow.length > 0 ? frontRow : eligible;
  const medArea = Math.max(1, median(pool.map((c) => c.metric.area)));
  const targetArea = clamp(totalUrbanArea * TARGET_CRESCENT_LAWN_AREA_RATIO, medArea * 0.65, areaBudget);

  let maxWaterDist = 1;
  for (let i = 0; i < pool.length; i += 1) {
    if (pool[i].waterDist > maxWaterDist) maxWaterDist = pool[i].waterDist;
  }

  const scoreCandidate = (c: LawnCandidate): number => {
    const normProximity = 1 - clamp(c.waterDist / maxWaterDist, 0, 1);
    const areaFit = 1 - clamp(Math.abs(c.metric.area - targetArea) / Math.max(1, areaBudget), 0, 1);
    const parkBonus = c.isExistingPark ? 0.35 : 0;
    return normProximity * 0.52 + areaFit * 0.18 + parkBonus;
  };

  pool.sort((a, b) => {
    const sd = scoreCandidate(b) - scoreCandidate(a);
    if (Math.abs(sd) > 1e-6) return sd;
    const wd = a.waterDist - b.waterDist;
    if (Math.abs(wd) > 1e-4) return wd;
    return a.metric.block.id.localeCompare(b.metric.block.id);
  });

  const selected: LawnCandidate[] = [pool[0]];
  let usedArea = pool[0].metric.area;

  if (MAX_CRESCENT_LAWN_COUNT >= 2 && usedArea < areaBudget) {
    const remainingBudget = areaBudget - usedArea;
    const minSpacing = Math.max(10 / mpu, cityRadius * LAWN_MIN_SPACING_RATIO);
    const maxSpacing = Math.max(minSpacing + 24 / mpu, cityRadius * LAWN_MAX_SPACING_RATIO);
    const secondWaterLimit = Math.max(pool[0].waterDist * 2.2 + 24 / mpu, waterfrontLimit);

    let bestSecond: LawnCandidate | null = null;
    let bestSecondScore = -Infinity;

    for (let i = 0; i < eligible.length; i += 1) {
      const cand = eligible[i];
      if (cand.metric.block === selected[0].metric.block) continue;
      if (cand.metric.area > remainingBudget) continue;
      if (waterRefs.length > 0 && cand.waterDist > secondWaterLimit) continue;

      const gap = dist(cand.metric.centroid, selected[0].metric.centroid);
      if (gap > maxSpacing) continue;

      const spacingBonus = gap >= minSpacing ? 0.14 : 0;
      const base = scoreCandidate(cand) + spacingBonus;
      if (
        base > bestSecondScore + 1e-6 ||
        (Math.abs(base - bestSecondScore) <= 1e-6 &&
          bestSecond &&
          cand.metric.block.id.localeCompare(bestSecond.metric.block.id) < 0)
      ) {
        bestSecondScore = base;
        bestSecond = cand;
      }
    }

    if (bestSecond) {
      selected.push(bestSecond);
      usedArea += bestSecond.metric.area;
    }
  }

  for (let i = 0; i < selected.length; i += 1) {
    markAsCrescentLawn(selected[i].metric.block);
  }
}

/**
 * Deterministically chamfers convex acute corners (`< 65°`) symmetrically with
 * a restrained `2–4m / mpu` cut. Returns null when no cut applies or when any
 * simplicity, area-floor, or courtyard-containment check fails.
 */
function chamferAcuteCorners(
  poly: readonly Vec2[],
  courtyard: readonly Vec2[] | undefined,
  blockId: string,
  mpu: number,
): Vec2[] | null {
  if (poly.length < 3) return null;
  const wasClosed = isClosedRing(poly);
  const open = stripAndDedupeOpenRing(poly);
  const n = open.length;
  if (n < 3) return null;

  const origSignedArea = signedArea(open);
  const origArea = Math.abs(origSignedArea);
  if (origArea < MIN_CHAMFER_BLOCK_AREA_U) return null;
  const areaSign = origSignedArea >= 0 ? 1 : -1;
  const baseHash = hashId(blockId);

  let changed = false;
  const out: Vec2[] = [];

  for (let i = 0; i < n; i += 1) {
    const prev = open[(i - 1 + n) % n];
    const cur = open[i];
    const next = open[(i + 1) % n];

    const ux = prev[0] - cur[0];
    const uy = prev[1] - cur[1];
    const vx = next[0] - cur[0];
    const vy = next[1] - cur[1];
    const l1 = Math.hypot(ux, uy);
    const l2 = Math.hypot(vx, vy);

    if (l1 < MIN_CHAMFER_EDGE_U || l2 < MIN_CHAMFER_EDGE_U) {
      out.push([cur[0], cur[1]]);
      continue;
    }

    // Only chamfer convex outward corners (skip concave reflex notches).
    const cross = ux * vy - uy * vx;
    if (cross * areaSign >= -1e-6) {
      out.push([cur[0], cur[1]]);
      continue;
    }

    const cosAngle = clamp((ux * vx + uy * vy) / (l1 * l2), -1, 1);
    const angleDeg = (Math.acos(cosAngle) * 180) / Math.PI;
    if (angleDeg >= ACUTE_CORNER_MAX_DEG) {
      out.push([cur[0], cur[1]]);
      continue;
    }

    const t = ((baseHash + i * 37) % 100) / 100;
    const chamferU = (CHAMFER_MIN_M + t * CHAMFER_SPAN_M) / mpu;
    // Isosceles symmetric cut guarantees both new interior angles are 90° + θ/2 > 90°,
    // never spawning fresh < 65° corners and preserving strict re-entry idempotency.
    const c = Math.min(chamferU, l1 * MAX_EDGE_CUT_RATIO, l2 * MAX_EDGE_CUT_RATIO);
    if (c < MIN_CHAMFER_CUT_U) {
      out.push([cur[0], cur[1]]);
      continue;
    }

    out.push(
      roundPt2(cur[0] + (ux / l1) * c, cur[1] + (uy / l1) * c),
      roundPt2(cur[0] + (vx / l2) * c, cur[1] + (vy / l2) * c),
    );
    changed = true;
  }

  if (!changed || out.length < 3) return null;

  const newArea = Math.abs(signedArea(out));
  if (newArea < Math.max(MIN_CHAMFER_BLOCK_AREA_U, origArea * MIN_CHAMFER_AREA_RATIO)) {
    return null;
  }
  if (!isSimpleOpenPolygon(out)) return null;

  if (courtyard && courtyard.length >= 3) {
    const cyOpen = stripAndDedupeOpenRing(courtyard);
    if (cyOpen.length >= 3 && !polyContainsOpenRing(out, cyOpen)) {
      return null;
    }
  }

  return wasClosed ? closeRing(out) : out;
}

function assignVoidSemantics(metrics: readonly HarborBlockMetrics[]): void {
  for (let i = 0; i < metrics.length; i += 1) {
    const m = metrics[i];
    const blk = m.block;
    if (
      blk.kind === 'farm' ||
      blk.kind === 'dock' ||
      blk.intentionalMacroVoid === true ||
      m.overlapsLandmark ||
      isOpenStonePlaza(blk)
    ) {
      continue;
    }

    // Preserve already-assigned semantic on re-entry for strict idempotency.
    if (blk.voidSemantic) {
      if (blk.voidSemantic === 'lightwell' && blk.zoneArchetype !== 'noble_wealthy') {
        blk.hasCourtyardGarden = false;
      }
      continue;
    }

    if (
      blk.zoneArchetype === 'noble_wealthy' ||
      blk.kind === 'park' ||
      blk.hasCourtyardGarden === true
    ) {
      blk.voidSemantic = 'kitchen_garden';
    } else {
      blk.voidSemantic = 'lightwell';
      blk.hasCourtyardGarden = false;
    }
  }
}

/**
 * Pure idempotent post-buildings hook: reconciles bare `park` blocks promoted
 * by `finalizeStreetLayoutBuildings` after `applyHarborBlocks` while strictly
 * protecting landmark parcels (including `wings`) and open stone plazas.
 */
export function applyHarborPostBuildings(ctx: MorphologyHookContext): void {
  for (let i = 0; i < ctx.blocks.length; i += 1) {
    const blk = ctx.blocks[i];
    const open = stripAndDedupeOpenRing(blk.polygon);
    const box = open.length >= 3 ? bboxOfPts(open) : null;
    if (
      isOpenStonePlaza(blk) ||
      (box !== null && blockOverlapsAnyLandmark(open, box, ctx.landmarks))
    ) {
      delete blk.voidSemantic;
      delete blk.intentionalMacroVoid;
      continue;
    }
    if (blk.kind !== 'park') continue;
    if (!blk.voidSemantic) {
      blk.voidSemantic = 'kitchen_garden';
    } else if (
      blk.voidSemantic === 'lightwell' &&
      blk.buildings.length === 0 &&
      (!blk.courtyard || blk.courtyard.length < 3)
    ) {
      blk.voidSemantic = 'kitchen_garden';
      blk.hasCourtyardGarden = true;
    }
  }
}

/**
 * Applies Bath Royal Crescent waterfront lawn reservation, restrained symmetric
 * `< 65°` acute-corner chamfers on buildable blocks, and zero-bare-courtyard
 * void semantics for `crescent_harbor`. Strictly idempotent and zero-RNG-drift.
 */
export function applyHarborBlocks(ctx: MorphologyHookContext): void {
  if (!ctx.blocks || ctx.blocks.length === 0) return;
  sanitizeNonFarmBlockPolygons(ctx.blocks);
  const metrics = buildMetrics(ctx);
  if (metrics.length === 0) return;
  const mpu = Math.max(0.1, ctx.metersPerUnit || 1);

  // 1. Reserve 1–2 waterfront Bath Crescent sea-view lawns (<= 3.5% urban area).
  assignBathCrescentLawns(ctx, metrics, mpu);

  // 2. Deterministic symmetric `< 65°` acute-corner chamfer (protected & idempotent).
  if (!chamferedBlockArrays.has(ctx.blocks)) {
    for (let i = 0; i < metrics.length; i += 1) {
      const m = metrics[i];
      const blk = m.block;
      if (
        blk.kind === 'dock' ||
        blk.kind === 'farm' ||
        blk.kind === 'park' ||
        blk.kind === 'plaza' ||
        blk.intentionalMacroVoid === true ||
        blk.voidSemantic !== undefined ||
        blk.buildings.length > 0 ||
        m.overlapsLandmark
      ) {
        continue;
      }
      const chamfered = chamferAcuteCorners(blk.polygon, blk.courtyard, blk.id, mpu);
      if (chamfered) {
        blk.polygon = chamfered;
      }
    }
    chamferedBlockArrays.add(ctx.blocks);
  }

  // 3. Assign zero-bare-courtyard void semantics across non-farm/non-dock blocks.
  assignVoidSemantics(metrics);
}
