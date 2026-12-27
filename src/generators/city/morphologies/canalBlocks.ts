/**
 * World Map Studio — `canal_venice` Block & Courtyard Morphology Hook
 * (`src/generators/city/morphologies/canalBlocks.ts`)
 *
 * Dual-mode canal urban-block semantics faithful to:
 *   - 1662 Amsterdam Golden Age (`amsterdam_ring` / `default`):
 *     red-tile party-wall perimeter shells enclosing vibrant partitioned
 *     `binnentuinen` private garden cores (38%–50% open interior).
 *   - Jiangnan Watertown (`jiangnan_watertown`):
 *     compact waterside alley blocks with backyard `kitchen_garden` tree
 *     enclosures and dense commercial `lightwell` cores.
 *
 * Strictly protects farms, docks, open stone plazas, and landmark lots,
 * and is fully deterministic & re-entry idempotent (zero external RNG mutation).
 */

import {
  closeRing,
  dist,
  distanceToPolyline,
  pointInPolygon,
  polygonArea,
  polygonCentroid,
  stripClosingDuplicate,
} from '../../../engine/geometry';
import type {
  BlockVoidSemantic,
  RenderedCityLandmark,
  StreetBlockZone,
  StreetWaterFeature,
} from '../../../schema/engine-contract';
import type { Vec2 } from '../../../schema/types';
import {
  bboxOfPts,
  clipPolyByHalfPlane,
  minDistToOpenRing,
  pointInOpenPolyXY,
  roundPt,
  signedArea,
} from '../../buildingSynthesizer';
import type { MorphologyHookContext } from './types';

const AMSTERDAM_RING_ID = 'wf-can-amsterdam-ring';

const MAX_POCKET_PARKS = 2;
const FALLBACK_MAX_AREA_SHARE = 0.1;
const DEDUPE_EPS = 1e-4;
const SEG_EPS = 1e-7;

interface PocketParkCandidate {
  readonly block: StreetBlockZone;
  readonly open: Vec2[];
  readonly centroid: Vec2;
  readonly area: number;
  readonly waterDist: number;
  readonly radialRatio: number;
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
  landmarks: readonly RenderedCityLandmark[],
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

function hasUsableCourtyard(blk: StreetBlockZone): boolean {
  return Boolean(blk.courtyard && blk.courtyard.length >= 3);
}

function isProtectedStonePlaza(blk: StreetBlockZone): boolean {
  if (blk.id === 'plaza-ceremonial-forecourt' || blk.id.startsWith('plaza-bridgehead-')) {
    return true;
  }
  return blk.kind === 'plaza' && !blk.hasCourtyardGarden && !hasUsableCourtyard(blk);
}

function collectWaterRefLines(waterFeatures: readonly StreetWaterFeature[]): Vec2[][] {
  const refs: Vec2[][] = [];
  for (let i = 0; i < waterFeatures.length; i += 1) {
    const wf = waterFeatures[i];
    if (wf.kind !== 'canal' && wf.kind !== 'river') continue;
    if (wf.polygon && wf.polygon.length >= 3) {
      refs.push(closeRing(wf.polygon));
    } else if (wf.centerline && wf.centerline.length >= 2) {
      refs.push(wf.centerline.map((p) => [p[0], p[1]]));
    }
  }
  return refs;
}

function minDistanceToWaterRefs(
  open: readonly Vec2[],
  centroid: Vec2,
  waterRefs: readonly Vec2[][],
): number {
  if (waterRefs.length === 0) return Infinity;
  let best = Infinity;
  for (let r = 0; r < waterRefs.length; r += 1) {
    const refLine = waterRefs[r];
    if (refLine.length < 2) continue;
    const dCenter = distanceToPolyline(centroid, refLine);
    if (dCenter < best) best = dCenter;
    for (let i = 0; i < open.length; i += 1) {
      const dVert = distanceToPolyline(open[i], refLine);
      if (dVert < best) best = dVert;
    }
  }
  return best;
}

function computeMedian(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length * 0.5);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) * 0.5;
}

function scorePocketParkCandidate(
  c: PocketParkCandidate,
  effRadius: number,
  medianArea: number,
): number {
  const waterScore = Number.isFinite(c.waterDist)
    ? Math.min(2.0, c.waterDist / Math.max(12, effRadius * 0.25))
    : 1.0;
  const ringPenalty = Math.abs(c.radialRatio - 0.52) * 0.6;
  const sizeRatio = medianArea > 0 ? c.area / medianArea : 1;
  const sizePenalty =
    sizeRatio < 0.2 ? 0.75 : sizeRatio > 3.5 ? 0.55 : Math.abs(Math.log(Math.max(0.2, sizeRatio))) * 0.2;
  return waterScore * 1.35 + ringPenalty + sizePenalty;
}

function selectWaterfrontPocketParkIds(
  blocks: readonly StreetBlockZone[],
  ctx: MorphologyHookContext,
): Set<string> {
  const selected = new Set<string>();

  // Idempotency guard: if an intentional macro void already exists, keep selection unchanged.
  if (blocks.some((b) => b.intentionalMacroVoid === true)) {
    return selected;
  }

  const effRadius = Math.max(1, (Math.max(1, ctx.rx) + Math.max(1, ctx.ry)) * 0.5);
  const waterRefs = collectWaterRefLines(ctx.waterFeatures);

  const candidates: PocketParkCandidate[] = [];
  const nonFarmAreas: number[] = [];

  for (let i = 0; i < blocks.length; i += 1) {
    const blk = blocks[i];
    if (blk.kind === 'farm' || blk.kind === 'dock') continue;
    if (isProtectedStonePlaza(blk)) continue;
    if (!blk.polygon || blk.polygon.length < 3) continue;

    const open = stripAndDedupeOpenRing(blk.polygon);
    if (open.length < 3) continue;
    const area = polygonArea(open);
    if (area <= 0) continue;
    nonFarmAreas.push(area);

    if (blockOverlapsAnyLandmark(open, ctx.landmarks)) continue;

    const centroid = polygonCentroid(open);
    const waterDist = minDistanceToWaterRefs(open, centroid, waterRefs);
    const radialRatio = dist(centroid, ctx.center) / effRadius;

    candidates.push({
      block: blk,
      open,
      centroid,
      area,
      waterDist,
      radialRatio,
    });
  }

  if (candidates.length === 0) return selected;

  const totalUrbanArea = nonFarmAreas.reduce((acc, v) => acc + v, 0);
  const medianArea = computeMedian(nonFarmAreas);

  // Priority 1: Promote 1–2 existing park blocks closest to the canals.
  const parkCandidates = candidates
    .filter((c) => c.block.kind === 'park')
    .sort((a, b) => {
      const diff =
        scorePocketParkCandidate(a, effRadius, medianArea) -
        scorePocketParkCandidate(b, effRadius, medianArea);
      if (Math.abs(diff) > 1e-6) return diff;
      return a.block.id.localeCompare(b.block.id);
    });

  for (let i = 0; i < parkCandidates.length && selected.size < MAX_POCKET_PARKS; i += 1) {
    selected.add(parkCandidates[i].block.id);
  }
  if (selected.size > 0) return selected;

  // Priority 2: When no eligible existing park exists, promote at most 1 modest waterfront block.
  const fallbackCandidates = candidates
    .filter((c) => {
      const b = c.block;
      if (b.zoneArchetype === 'slum_tenement' || b.zoneArchetype === 'royal_civic') return false;
      if (totalUrbanArea > 0 && c.area > totalUrbanArea * FALLBACK_MAX_AREA_SHARE) return false;
      if (medianArea > 0 && (c.area < medianArea * 0.25 || c.area > medianArea * 2.2)) return false;
      return true;
    })
    .sort((a, b) => {
      const aPrefer = a.block.kind === 'plaza' ? 0 : a.block.hasCourtyardGarden ? 1 : 2;
      const bPrefer = b.block.kind === 'plaza' ? 0 : b.block.hasCourtyardGarden ? 1 : 2;
      if (aPrefer !== bPrefer) return aPrefer - bPrefer;
      const diff =
        scorePocketParkCandidate(a, effRadius, medianArea) -
        scorePocketParkCandidate(b, effRadius, medianArea);
      if (Math.abs(diff) > 1e-6) return diff;
      return a.block.id.localeCompare(b.block.id);
    });

  if (fallbackCandidates.length > 0) {
    selected.add(fallbackCandidates[0].block.id);
  }
  return selected;
}

export function applyCanalBlocks(ctx: MorphologyHookContext): void {
  const blocks = ctx.blocks;
  if (!blocks || blocks.length === 0) return;

  const isJiangnan = ctx.subtype === 'jiangnan_watertown';
  const isAmsterdamRing = ctx.subtype === 'amsterdam_ring';

  // [W7-R2-P1-01] Clear / clip blocks overlapping `wf-can-amsterdam-ring` (+1.0u bank margin)
  // so `binnentuinen` green fills & buildings never paint over the Dutch polygonal canal ring.
  if (isAmsterdamRing) {
    const ringWf = ctx.waterFeatures.find((wf) => wf.id === AMSTERDAM_RING_ID);
    if (ringWf && ringWf.polygon.length >= 4 && ringWf.centerline && ringWf.centerline.length >= 2) {
      const ringOpen = stripAndDedupeOpenRing(ringWf.polygon);
      const ringBox = bboxOfPts(ringOpen);
      const cl = ringWf.centerline;
      const bankPad = 1.0;

      // Estimate half-width of the ribbon from ring vertices to centerline
      let halfSum = 0;
      let halfCnt = 0;
      for (let k = 0; k < Math.min(ringOpen.length, 6); k += 1) {
        const d = distanceToPolyline(ringOpen[k], cl);
        if (d > 0.5) {
          halfSum += d;
          halfCnt += 1;
        }
      }
      const halfW = halfCnt > 0 ? halfSum / halfCnt : 5.0;
      const detectR = halfW + bankPad - 0.2;
      const clipR = halfW + bankPad + 0.35;

      let bw = 0;
      for (let i = 0; i < blocks.length; i += 1) {
        const blk = blocks[i];
        if (blk.kind === 'farm' || blk.kind === 'dock' || !blk.polygon || blk.polygon.length < 3) {
          blocks[bw] = blk;
          bw += 1;
          continue;
        }
        const open = stripAndDedupeOpenRing(blk.polygon);
        if (open.length < 3) continue;
        if (blockOverlapsAnyLandmark(open, ctx.landmarks)) {
          blocks[bw] = blk;
          bw += 1;
          continue;
        }
        const bb = bboxOfPts(open);
        if (
          bb.maxX + bankPad < ringBox.minX ||
          bb.minX - bankPad > ringBox.maxX ||
          bb.maxY + bankPad < ringBox.minY ||
          bb.minY - bankPad > ringBox.maxY
        ) {
          blocks[bw] = blk;
          bw += 1;
          continue;
        }

        const c = polygonCentroid(open);
        const cDistToCl = distanceToPolyline(c, cl);
        // Check if block overlaps or comes within bankPad (minus rounding eps) of the canal ribbon
        const hitsRibbon =
          cDistToCl < detectR ||
          polygonsOverlapOrTouch(open, ringOpen) ||
          open.some((p) => minDistToOpenRing(p[0], p[1], ringOpen) < bankPad - 0.2);

        if (!hitsRibbon) {
          blocks[bw] = blk;
          bw += 1;
          continue;
        }

        // Drop blocks whose centroid lies inside the canal ribbon
        if (cDistToCl < detectR || pointInOpenPolyXY(c[0], c[1], ringOpen)) {
          continue;
        }

        // Clip encroaching dry-side block cleanly along the nearest canal centerline segment normal.
        let bestD2 = Infinity;
        let nearX = c[0];
        let nearY = c[1];
        for (let ci = 0; ci < cl.length - 1; ci += 1) {
          const a = cl[ci];
          const b = cl[ci + 1];
          const dx = b[0] - a[0];
          const dy = b[1] - a[1];
          const l2 = dx * dx + dy * dy;
          if (l2 < 1e-8) continue;
          const t = Math.max(0, Math.min(1, ((c[0] - a[0]) * dx + (c[1] - a[1]) * dy) / l2));
          const px = a[0] + dx * t;
          const py = a[1] + dy * t;
          const d2 = (c[0] - px) ** 2 + (c[1] - py) ** 2;
          if (d2 < bestD2) {
            bestD2 = d2;
            nearX = px;
            nearY = py;
          }
        }
        let nx = c[0] - nearX;
        let ny = c[1] - nearY;
        const nLen = Math.hypot(nx, ny);
        if (nLen < 1e-4) continue;
        nx /= nLen;
        ny /= nLen;

        const origSArea = signedArea(open);
        const clipped = clipPolyByHalfPlane(open, nearX + nx * clipR, nearY + ny * clipR, nx, ny).map(roundPt);
        if (clipped.length < 3) continue;
        const nextSArea = signedArea(clipped);
        if (nextSArea * origSArea <= 0 || Math.abs(nextSArea) < 35) continue;
        // Skip blocks whose clipped geometry didn't stay outside detectR (avoids reentry drift)
        if (clipped.some((p) => distanceToPolyline(p, cl) < detectR)) continue;

        blk.polygon = closeRing(clipped);
        blk.courtyard = undefined;
        blocks[bw] = blk;
        bw += 1;
      }
      blocks.length = bw;
    }
  }

  const primaryVoidSemantic: BlockVoidSemantic = isJiangnan ? 'kitchen_garden' : 'binnentuinen';
  const pocketParkIds = selectWaterfrontPocketParkIds(blocks, ctx);

  for (let i = 0; i < blocks.length; i += 1) {
    const blk = blocks[i];

    // 1. Strictly preserve farms, docks, open stone-paved plazas, and landmark parcels.
    if (blk.kind === 'farm' || blk.kind === 'dock') continue;
    if (isProtectedStonePlaza(blk)) continue;
    if (blk.polygon && blk.polygon.length >= 3) {
      const open = stripAndDedupeOpenRing(blk.polygon);
      if (open.length >= 3 && blockOverlapsAnyLandmark(open, ctx.landmarks)) continue;
    }

    // 2. Promote 1–2 waterfront pocket green gardens (`intentionalMacroVoid`).
    if (pocketParkIds.has(blk.id)) {
      blk.kind = 'park';
      blk.voidSemantic = primaryVoidSemantic;
      blk.intentionalMacroVoid = true;
      blk.hasCourtyardGarden = true;
      blk.courtyard = undefined;
      blk.buildings = [];
      continue;
    }

    // Preserve any existing intentional macro void untouched for idempotency.
    if (blk.intentionalMacroVoid === true) continue;

    // 3. Dual-mode interior void semantics.
    if (isJiangnan) {
      const isDenseCommercial =
        blk.kind === 'commercial' ||
        blk.zoneArchetype === 'commercial_bustling' ||
        blk.zoneArchetype === 'workshop_harbor';
      if (blk.kind === 'park') {
        blk.voidSemantic = 'kitchen_garden';
        blk.hasCourtyardGarden = true;
      } else if (isDenseCommercial) {
        blk.voidSemantic = 'lightwell';
        blk.hasCourtyardGarden = false;
      } else {
        blk.voidSemantic = 'kitchen_garden';
        blk.hasCourtyardGarden = true;
      }
    } else if (blk.zoneArchetype === 'slum_tenement' && blk.kind !== 'park') {
      // Historically accurate: dense slum tenement blocks use dark lightwells, never private binnentuinen gardens.
      blk.voidSemantic = 'lightwell';
      blk.hasCourtyardGarden = false;
    } else {
      // `amsterdam_ring` / `default`: green partitioned `binnentuinen` inside red-tile perimeter shells.
      blk.voidSemantic = 'binnentuinen';
      blk.hasCourtyardGarden = true;
    }
  }
}
