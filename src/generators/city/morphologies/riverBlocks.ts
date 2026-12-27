/**
 * World Map Studio — `river_metropolis` Block & Courtyard Morphology Hook
 * (`src/generators/city/morphologies/riverBlocks.ts`)
 *
 * Brings Parisian Seine-side breathing tension (Tuileries / Champ de Mars)
 * to `river_metropolis` urban blocks:
 *   1. Promotes 1–2 adjacent large waterfront blocks near the palace/civic
 *      core into a ceremonial French green axis (`kind: 'park'`,
 *      `voidSemantic: 'bosquets'`, `intentionalMacroVoid: true`).
 *   2. Applies restrained `pan coupé` chamfers (`3.5–5m / mpu`) on convex
 *      acute corners (`< 68°`) of general buildable blocks to eliminate
 *      sharp sliver houses.
 *   3. Eliminates bare beige interior courtyards by assigning `lightwell`
 *      to inner civic/commercial blocks and `kitchen_garden` to outer
 *      noble/garden blocks.
 */

import {
  clamp,
  closeRing,
  dist,
  distanceToPolyline,
  pointInPolygon,
  pointToSegmentDistance,
  polygonArea,
  polygonCentroid,
  signedPolygonArea,
  stripClosingDuplicate,
} from '../../../engine/geometry';
import type {
  StreetBlockZone,
  StreetWaterFeature,
} from '../../../schema/engine-contract';
import type { Vec2 } from '../../../schema/types';
import type { MorphologyHookContext } from './types';

const ACUTE_CORNER_MAX_DEG = 68;
const CHAMFER_MIN_M = 3.5;
const CHAMFER_SPAN_M = 1.5; // 3.5m .. 5.0m
const MAX_EDGE_CUT_RATIO = 0.28;
const MIN_CHAMFER_EDGE_U = 0.8;
const MIN_CHAMFER_AREA_RATIO = 0.8;
const DEDUPE_EPS = 1e-4;
const SEG_EPS = 1e-7;

interface BosquetCandidate {
  blk: StreetBlockZone;
  open: Vec2[];
  centroid: Vec2;
  area: number;
  riverDist: number;
  coreDist: number;
  isExistingOpen: boolean;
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
    const a = open[i];
    const b = open[(i + 1) % n];
    if (dist(a, b) < DEDUPE_EPS) return false;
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

function polygonsOverlapOrTouch(a: readonly Vec2[], b: readonly Vec2[]): boolean {
  if (a.length < 3 || b.length < 3) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (pointInPolygon(a[i], b)) return true;
  }
  for (let j = 0; j < b.length; j += 1) {
    if (pointInPolygon(b[j], a)) return true;
  }
  for (let i = 0; i < a.length; i += 1) {
    const a0 = a[i];
    const a1 = a[(i + 1) % a.length];
    for (let j = 0; j < b.length; j += 1) {
      const b0 = b[j];
      const b1 = b[(j + 1) % b.length];
      if (segmentsIntersectInclusive(a0, a1, b0, b1)) return true;
    }
  }
  return false;
}

function blockOverlapsAnyLandmark(
  open: readonly Vec2[],
  landmarks: MorphologyHookContext['landmarks'],
): boolean {
  for (let i = 0; i < landmarks.length; i += 1) {
    const lm = landmarks[i];
    if (pointInPolygon(lm.position, open)) return true;
    if (lm.footprint && lm.footprint.length >= 3) {
      const fp = stripAndDedupeOpenRing(lm.footprint);
      if (polygonsOverlapOrTouch(open, fp)) return true;
    }
    if (lm.wings && lm.wings.length > 0) {
      for (let w = 0; w < lm.wings.length; w += 1) {
        const wing = lm.wings[w];
        if (!wing || wing.length < 3) continue;
        const wp = stripAndDedupeOpenRing(wing);
        if (polygonsOverlapOrTouch(open, wp)) return true;
      }
    }
  }
  return false;
}

function isProtectedStonePlaza(blk: StreetBlockZone): boolean {
  if (blk.id === 'plaza-ceremonial-forecourt' || blk.id.startsWith('plaza-bridgehead-')) {
    return true;
  }
  return blk.kind === 'plaza' && !blk.hasCourtyardGarden;
}

function getMainWaterFeature(
  waterFeatures: readonly StreetWaterFeature[],
): StreetWaterFeature | null {
  let bestRiver: StreetWaterFeature | null = null;
  let bestRiverScore = -1;
  let bestCanal: StreetWaterFeature | null = null;
  let bestCanalScore = -1;

  for (let i = 0; i < waterFeatures.length; i += 1) {
    const wf = waterFeatures[i];
    if (wf.kind !== 'river' && wf.kind !== 'canal') continue;
    const area = wf.polygon.length >= 3 ? polygonArea(stripClosingDuplicate(wf.polygon)) : 0;
    const clLen = wf.centerline ? wf.centerline.length : 0;
    const score = area > 0 ? area : clLen * 100;
    if (wf.kind === 'river' && score > bestRiverScore) {
      bestRiver = wf;
      bestRiverScore = score;
    } else if (wf.kind === 'canal' && score > bestCanalScore) {
      bestCanal = wf;
      bestCanalScore = score;
    }
  }

  return bestRiver ?? bestCanal;
}

function buildWaterRefPolyline(wf: StreetWaterFeature): Vec2[] {
  if (wf.polygon.length >= 3) {
    return closeRing(wf.polygon);
  }
  if (wf.centerline && wf.centerline.length >= 2) {
    return wf.centerline.map((p) => [p[0], p[1]]);
  }
  return [];
}

function distanceBlockToWaterRef(
  open: readonly Vec2[],
  centroid: Vec2,
  refLine: readonly Vec2[],
): number {
  if (refLine.length < 2) return 0;
  let best = distanceToPolyline(centroid, refLine);
  for (let i = 0; i < open.length; i += 1) {
    const d = distanceToPolyline(open[i], refLine);
    if (d < best) best = d;
  }
  return best;
}

function minGapBetweenPolygons(a: readonly Vec2[], b: readonly Vec2[]): number {
  let best = Infinity;
  const na = a.length;
  const nb = b.length;
  for (let i = 0; i < na; i += 1) {
    const p = a[i];
    for (let j = 0; j < nb; j += 1) {
      const d = pointToSegmentDistance(p, b[j], b[(j + 1) % nb]);
      if (d < best) best = d;
    }
  }
  for (let j = 0; j < nb; j += 1) {
    const p = b[j];
    for (let i = 0; i < na; i += 1) {
      const d = pointToSegmentDistance(p, a[i], a[(i + 1) % na]);
      if (d < best) best = d;
    }
  }
  return best;
}

function resolveCivicCorePoint(ctx: MorphologyHookContext): Vec2 {
  const palace = ctx.landmarks.find((lm) => lm.category === 'palace');
  if (palace) return [palace.position[0], palace.position[1]];

  const monumental = ctx.landmarks.find((lm) => lm.size === 'monumental');
  if (monumental) return [monumental.position[0], monumental.position[1]];

  const civicLm = ctx.landmarks.find(
    (lm) =>
      lm.category === 'cathedral' ||
      lm.category === 'academy' ||
      lm.category === 'library',
  );
  if (civicLm) return [civicLm.position[0], civicLm.position[1]];

  let sx = 0;
  let sy = 0;
  let count = 0;
  for (let i = 0; i < ctx.blocks.length; i += 1) {
    const blk = ctx.blocks[i];
    if (blk.zoneArchetype !== 'royal_civic' && blk.kind !== 'core') continue;
    const open = stripClosingDuplicate(blk.polygon);
    if (open.length < 3) continue;
    const c = polygonCentroid(open);
    sx += c[0];
    sy += c[1];
    count += 1;
  }
  if (count > 0) return [sx / count, sy / count];

  return [ctx.center[0], ctx.center[1]];
}

function promoteToBosquets(blk: StreetBlockZone): void {
  blk.kind = 'park';
  blk.voidSemantic = 'bosquets';
  blk.intentionalMacroVoid = true;
  blk.hasCourtyardGarden = true;
  blk.buildings = [];
  delete blk.courtyard;
}

function assignWaterfrontBosquetsAxis(
  ctx: MorphologyHookContext,
  mpu: number,
): void {
  if (ctx.blocks.some((b) => b.voidSemantic === 'bosquets')) {
    return;
  }

  const mainWater = getMainWaterFeature(ctx.waterFeatures);
  const waterRef = mainWater ? buildWaterRefPolyline(mainWater) : [];
  const waterPolyOpen =
    mainWater && mainWater.polygon.length >= 3
      ? stripClosingDuplicate(mainWater.polygon)
      : null;
  const civicCore = resolveCivicCorePoint(ctx);
  const cityRadius = Math.max(40, Math.hypot(ctx.rx || 120, ctx.ry || 120) * 0.707);

  let totalUrbanArea = 0;
  const candidates: BosquetCandidate[] = [];

  for (let i = 0; i < ctx.blocks.length; i += 1) {
    const blk = ctx.blocks[i];
    if (!blk.polygon || blk.polygon.length < 3) continue;
    const open = stripClosingDuplicate(blk.polygon);
    if (open.length < 3) continue;
    const area = polygonArea(open);
    if (area <= 1) continue;
    if (blk.kind !== 'farm') {
      totalUrbanArea += area;
    }
    if (blk.kind === 'farm' || blk.kind === 'dock') continue;
    if (isProtectedStonePlaza(blk)) continue;
    if (blockOverlapsAnyLandmark(open, ctx.landmarks)) continue;

    const centroid = polygonCentroid(open);
    const riverDist =
      waterRef.length >= 2 ? distanceBlockToWaterRef(open, centroid, waterRef) : 0;
    const coreDist = dist(centroid, civicCore);
    const isExistingOpen = blk.kind === 'park';

    candidates.push({
      blk,
      open,
      centroid,
      area,
      riverDist,
      coreDist,
      isExistingOpen,
    });
  }

  if (candidates.length === 0) return;

  const waterfrontLimit = Math.max(42 / mpu, cityRadius * 0.42);
  let pool =
    waterRef.length >= 2
      ? candidates.filter((c) => c.riverDist <= waterfrontLimit)
      : candidates;

  if (pool.length === 0) {
    const sortedByRiver = [...candidates].sort((a, b) => a.riverDist - b.riverDist);
    pool = sortedByRiver.slice(0, Math.max(2, Math.ceil(sortedByRiver.length * 0.3)));
  }

  let maxRiver = 1;
  let maxCore = 1;
  let maxArea = 1;
  for (let i = 0; i < pool.length; i += 1) {
    const c = pool[i];
    if (c.riverDist > maxRiver) maxRiver = c.riverDist;
    if (c.coreDist > maxCore) maxCore = c.coreDist;
    if (c.area > maxArea) maxArea = c.area;
  }

  let anchor: BosquetCandidate | null = null;
  let bestScore = -Infinity;
  for (let i = 0; i < pool.length; i += 1) {
    const c = pool[i];
    const normRiver = waterRef.length >= 2 ? 1 - clamp(c.riverDist / maxRiver, 0, 1) : 0.5;
    const normCore = 1 - clamp(c.coreDist / maxCore, 0, 1);
    const normArea = clamp(Math.sqrt(c.area / maxArea), 0, 1);
    const openBonus = c.isExistingOpen ? 0.24 : 0;
    const score = normRiver * 0.38 + normCore * 0.28 + normArea * 0.26 + openBonus;
    if (score > bestScore) {
      bestScore = score;
      anchor = c;
    }
  }

  if (!anchor) return;
  promoteToBosquets(anchor.blk);

  // Pair with 1 adjacent waterfront block to form a 2-block ceremonial green axis
  // without over-hollowing small towns.
  if (candidates.length < 4) return;

  const adjGapLimit = clamp(18 / mpu, 18, 65);
  const secondRiverLimit = Math.max(anchor.riverDist * 1.9 + 18 / mpu, waterfrontLimit);
  let second: BosquetCandidate | null = null;
  let bestSecondScore = -Infinity;

  for (let i = 0; i < candidates.length; i += 1) {
    const cand = candidates[i];
    if (cand.blk === anchor.blk) continue;
    if (waterRef.length >= 2 && cand.riverDist > secondRiverLimit) continue;
    if (
      !cand.isExistingOpen &&
      totalUrbanArea > 0 &&
      anchor.area + cand.area > totalUrbanArea * 0.3
    ) {
      continue;
    }

    const gap = minGapBetweenPolygons(anchor.open, cand.open);
    if (gap > adjGapLimit) continue;

    // Ensure both blocks sit on the same bank rather than across the river.
    if (waterPolyOpen && waterPolyOpen.length >= 3) {
      const mid: Vec2 = [
        (anchor.centroid[0] + cand.centroid[0]) * 0.5,
        (anchor.centroid[1] + cand.centroid[1]) * 0.5,
      ];
      if (pointInPolygon(mid, waterPolyOpen)) continue;
    }

    const normGap = 1 - clamp(gap / adjGapLimit, 0, 1);
    const normRiver =
      waterRef.length >= 2 ? 1 - clamp(cand.riverDist / secondRiverLimit, 0, 1) : 0.5;
    const sizeFit = clamp(cand.area / Math.max(1, anchor.area), 0, 1);
    const openBonus = cand.isExistingOpen ? 0.25 : 0;
    const score = normGap * 0.36 + normRiver * 0.3 + sizeFit * 0.2 + openBonus;
    if (score > bestSecondScore) {
      bestSecondScore = score;
      second = cand;
    }
  }

  if (second) {
    promoteToBosquets(second.blk);
  }
}

/**
 * Chamfers true convex acute corners (`< 68°`) on a single block polygon with a
 * restrained `3.5–5m / mpu` `pan coupé`. Returns null when no corner is chamfered
 * or when chamfering would excessively shrink the block.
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

  const origSignedArea = signedPolygonArea(open);
  const origArea = Math.abs(origSignedArea);
  if (origArea < 2) return null;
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
    // Symmetric cut guarantees both new interior angles are 90° + θ/2 > 90°
    // (never spawning a fresh < 68° corner and preserving strict idempotency).
    const c = Math.min(chamferU, l1 * MAX_EDGE_CUT_RATIO, l2 * MAX_EDGE_CUT_RATIO);

    if (c <= 0.15) {
      out.push([cur[0], cur[1]]);
      continue;
    }

    const aPt = roundPt2(cur[0] + (ux / l1) * c, cur[1] + (uy / l1) * c);
    const bPt = roundPt2(cur[0] + (vx / l2) * c, cur[1] + (vy / l2) * c);
    out.push(aPt, bPt);
    changed = true;
  }

  if (!changed || out.length < 3) return null;

  const newArea = polygonArea(out);
  if (newArea < origArea * MIN_CHAMFER_AREA_RATIO) return null;
  if (!isSimpleOpenPolygon(out)) return null;

  if (courtyard && courtyard.length >= 3) {
    const cyOpen = stripAndDedupeOpenRing(courtyard);
    for (let i = 0; i < cyOpen.length; i += 1) {
      if (!pointInPolygon(cyOpen[i], out)) return null;
    }
  }

  return wasClosed ? closeRing(out) : out;
}

function assignCourtyardVoidSemantics(ctx: MorphologyHookContext): void {
  const cx = ctx.cx;
  const cy = ctx.cy;
  const rx = Math.max(1, ctx.rx || 1);
  const ry = Math.max(1, ctx.ry || 1);

  for (let i = 0; i < ctx.blocks.length; i += 1) {
    const blk = ctx.blocks[i];
    if (blk.kind === 'farm' || blk.kind === 'dock') continue;
    if (blk.voidSemantic === 'bosquets') continue;
    if (blk.intentionalMacroVoid && blk.voidSemantic) continue;

    // Preserve open paved plazas (e.g. ceremonial forecourt, bridgehead plazas)
    // before zoneArchetype rules can paint them as lightwell/kitchen_garden.
    if (
      blk.kind === 'plaza' &&
      !blk.hasCourtyardGarden &&
      !(blk.courtyard && blk.courtyard.length >= 3)
    ) {
      continue;
    }

    if (
      blk.zoneArchetype === 'noble_wealthy' ||
      blk.hasCourtyardGarden === true ||
      blk.kind === 'park'
    ) {
      blk.voidSemantic = 'kitchen_garden';
      continue;
    }

    if (
      blk.zoneArchetype === 'royal_civic' ||
      blk.zoneArchetype === 'commercial_bustling' ||
      blk.kind === 'core' ||
      blk.kind === 'commercial'
    ) {
      blk.voidSemantic = 'lightwell';
      continue;
    }

    if (!blk.voidSemantic) {
      const open = stripClosingDuplicate(blk.polygon);
      if (open.length >= 3) {
        const [bx, by] = polygonCentroid(open);
        const normDist = Math.hypot((bx - cx) / rx, (by - cy) / ry);
        blk.voidSemantic = normDist >= 0.55 ? 'kitchen_garden' : 'lightwell';
      } else {
        blk.voidSemantic = 'lightwell';
      }
    }
  }
}

export function applyRiverBlocks(ctx: MorphologyHookContext): void {
  if (!ctx.blocks || ctx.blocks.length === 0) return;
  const mpu = Math.max(0.1, ctx.metersPerUnit || 1);

  // 1. Waterfront ceremonial French green axis (`bosquets`).
  assignWaterfrontBosquetsAxis(ctx, mpu);

  // 2. Restrained `< 68°` acute-corner `pan coupé` chamfer on general blocks.
  for (let i = 0; i < ctx.blocks.length; i += 1) {
    const blk = ctx.blocks[i];
    if (
      blk.kind === 'farm' ||
      blk.kind === 'park' ||
      blk.kind === 'dock' ||
      blk.kind === 'plaza' ||
      blk.intentionalMacroVoid
    ) {
      continue;
    }
    const chamfered = chamferAcuteCorners(blk.polygon, blk.courtyard, blk.id, mpu);
    if (chamfered) {
      blk.polygon = chamfered;
    }
  }

  // 3. Eliminate bare beige interior courtyards (`lightwell` vs `kitchen_garden`).
  assignCourtyardVoidSemantics(ctx);
}
