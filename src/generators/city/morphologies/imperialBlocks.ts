/**
 * World Map Studio — Imperial Grid Block Hook (`src/generators/city/morphologies/imperialBlocks.ts`)
 *
 * Implements Wave 7 imperial capital (`imperial_grid`) block refinement:
 * 1. Protects the Three Seas (`wf-imp-three-seas`) lake interior from stray buildings
 *    by turning overlapping non-landmark blocks into `bosquets` macro-void parks, and
 *    reserves 1 adjacent shoreline Jingshan / Taiye garden block.
 * 2. Upgrades 1–2 outer-ring `park` or large non-core ward blocks into Kyoto/Beijing-style
 *    temple / prince garden compounds (`intentionalMacroVoid: true`, `voidSemantic: 'kitchen_garden'`).
 * 3. Assigns deterministic void semantics (`kitchen_garden` vs `lightwell`) to all remaining
 *    non-farm, non-dock, non-plaza, non-macro-void blocks without altering residential block
 *    sizes or hutong alleys (preserving Wave 6 `imperial_grid` contracts).
 */

import { dist } from '../../../engine/geometry';
import type { StreetBlockZone } from '../../../schema/engine-contract';
import type { Vec2 } from '../../../schema/types';
import {
  bboxOfPts,
  clipPolyByHalfPlane,
  closeRing,
  minDistToOpenRing,
  pointInOpenPolyXY,
  roundPt,
  segCrossesSeg,
  signedArea,
  stripClosingDuplicate,
  type BBox4,
} from '../../buildingSynthesizer';
import { fastPolyCentroid } from '../cityGeometry';
import type { MorphologyHookContext } from './types';

const THREE_SEAS_WATER_ID = 'wf-imp-three-seas';
const LAKE_OVERLAP_RATIO_THRESHOLD = 0.08;
const LAKE_OVERLAP_VERTEX_RATIO_THRESHOLD = 0.15;
const LAKE_SAMPLE_GRID = 6;
const SHORE_GARDEN_SEARCH_RATIO = 0.22;
const OUTER_RING_MIN_RNORM = 0.45;
const TEMPLE_GARDEN_TARGET_COUNT = 2;
const TEMPLE_GARDEN_MIN_SPACING_RATIO = 0.35;

interface BlockMetrics {
  readonly block: StreetBlockZone;
  readonly open: Vec2[];
  readonly area: number;
  readonly centroid: Vec2;
  readonly bbox: BBox4;
  readonly rNorm: number;
  readonly overlapsLandmark: boolean;
}

function bboxOverlaps(a: BBox4, b: BBox4): boolean {
  return !(a.maxX < b.minX || a.minX > b.maxX || a.maxY < b.minY || a.minY > b.maxY);
}

function bboxGap(a: BBox4, b: BBox4): number {
  const dx = a.maxX < b.minX ? b.minX - a.maxX : b.maxX < a.minX ? a.minX - b.maxX : 0;
  const dy = a.maxY < b.minY ? b.minY - a.maxY : b.maxY < a.minY ? a.minY - b.maxY : 0;
  return Math.hypot(dx, dy);
}

function polyOverlapsOpen(
  open: readonly Vec2[],
  box: BBox4,
  otherRing: readonly Vec2[],
  otherBoxOverride?: BBox4,
): boolean {
  const other = stripClosingDuplicate(otherRing);
  if (other.length < 3) return false;
  const otherBox = otherBoxOverride ?? bboxOfPts(other);
  if (!bboxOverlaps(otherBox, box)) return false;
  const n = open.length;
  for (let i = 0; i < other.length; i += 1) {
    if (pointInOpenPolyXY(other[i][0], other[i][1], open)) return true;
  }
  for (let i = 0; i < n; i += 1) {
    if (pointInOpenPolyXY(open[i][0], open[i][1], other)) return true;
  }
  for (let i = 0; i < n; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % n];
    for (let j = 0; j < other.length; j += 1) {
      const c = other[j];
      const d = other[(j + 1) % other.length];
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
  return (
    blk.id === 'plaza-ceremonial-forecourt' ||
    blk.id.startsWith('plaza-bridgehead-') ||
    (blk.kind === 'plaza' &&
      !blk.hasCourtyardGarden &&
      (!blk.courtyard || blk.courtyard.length < 3) &&
      blk.intentionalMacroVoid !== true)
  );
}

function estimateBlockWaterOverlapRatio(
  blockOpen: readonly Vec2[],
  blockBox: BBox4,
  lakeOpen: readonly Vec2[],
  lakeBox: BBox4,
): { centroidInLake: boolean; vertexRatio: number; sampleRatio: number } {
  if (!bboxOverlaps(blockBox, lakeBox)) {
    return { centroidInLake: false, vertexRatio: 0, sampleRatio: 0 };
  }
  const centroid = fastPolyCentroid(blockOpen);
  const centroidInLake = pointInOpenPolyXY(centroid[0], centroid[1], lakeOpen);

  let vertsIn = 0;
  for (let i = 0; i < blockOpen.length; i += 1) {
    const p = blockOpen[i];
    if (
      p[0] >= lakeBox.minX &&
      p[0] <= lakeBox.maxX &&
      p[1] >= lakeBox.minY &&
      p[1] <= lakeBox.maxY &&
      pointInOpenPolyXY(p[0], p[1], lakeOpen)
    ) {
      vertsIn += 1;
    }
  }
  const vertexRatio = blockOpen.length > 0 ? vertsIn / blockOpen.length : 0;

  // Sample a deterministic grid across the block bbox to estimate true area overlap.
  let blockSamples = 0;
  let sharedSamples = 0;
  const spanX = blockBox.maxX - blockBox.minX;
  const spanY = blockBox.maxY - blockBox.minY;
  if (spanX > 1e-4 && spanY > 1e-4) {
    for (let gy = 0; gy < LAKE_SAMPLE_GRID; gy += 1) {
      const py = blockBox.minY + ((gy + 0.5) / LAKE_SAMPLE_GRID) * spanY;
      for (let gx = 0; gx < LAKE_SAMPLE_GRID; gx += 1) {
        const px = blockBox.minX + ((gx + 0.5) / LAKE_SAMPLE_GRID) * spanX;
        if (!pointInOpenPolyXY(px, py, blockOpen)) continue;
        blockSamples += 1;
        if (
          px >= lakeBox.minX &&
          px <= lakeBox.maxX &&
          py >= lakeBox.minY &&
          py <= lakeBox.maxY &&
          pointInOpenPolyXY(px, py, lakeOpen)
        ) {
          sharedSamples += 1;
        }
      }
    }
  }
  const sampleRatio = blockSamples > 0 ? sharedSamples / blockSamples : 0;
  return { centroidInLake, vertexRatio, sampleRatio };
}

function minDistanceBetweenPolys(
  a: readonly Vec2[],
  aBox: BBox4,
  b: readonly Vec2[],
  bBox: BBox4,
): number {
  const lower = bboxGap(aBox, bBox);
  let best = Infinity;
  for (let i = 0; i < a.length; i += 1) {
    const d = minDistToOpenRing(a[i][0], a[i][1], b);
    if (d < best) {
      best = d;
      if (best <= lower + 1e-4) return best;
    }
  }
  for (let i = 0; i < b.length; i += 1) {
    const d = minDistToOpenRing(b[i][0], b[i][1], a);
    if (d < best) {
      best = d;
      if (best <= lower + 1e-4) return best;
    }
  }
  return best;
}

function markAsBosquetsPark(block: StreetBlockZone): void {
  block.kind = 'park';
  block.voidSemantic = 'bosquets';
  block.intentionalMacroVoid = true;
  block.hasCourtyardGarden = true;
  block.courtyard = undefined;
  block.buildings = [];
  if (block.zoneArchetype === 'slum_tenement') delete block.zoneArchetype;
}

function markAsTempleGarden(block: StreetBlockZone): void {
  block.kind = 'park';
  block.voidSemantic = 'kitchen_garden';
  block.intentionalMacroVoid = true;
  block.hasCourtyardGarden = true;
  block.courtyard = undefined;
  block.buildings = [];
  if (block.zoneArchetype === 'slum_tenement') delete block.zoneArchetype;
}

function buildMetrics(ctx: MorphologyHookContext): BlockMetrics[] {
  const safeRx = Math.max(1, ctx.rx);
  const safeRy = Math.max(1, ctx.ry);
  const metrics: BlockMetrics[] = [];
  for (let i = 0; i < ctx.blocks.length; i += 1) {
    const block = ctx.blocks[i];
    const open = stripClosingDuplicate(block.polygon);
    if (open.length < 3) continue;
    const area = Math.abs(signedArea(open));
    if (area <= 1e-4) continue;
    const centroid = fastPolyCentroid(open);
    const bbox = bboxOfPts(open);
    const rNorm = Math.hypot((centroid[0] - ctx.cx) / safeRx, (centroid[1] - ctx.cy) / safeRy);
    metrics.push({
      block,
      open,
      area,
      centroid,
      bbox,
      rNorm,
      overlapsLandmark: blockOverlapsAnyLandmark(open, bbox, ctx.landmarks),
    });
  }
  return metrics;
}

function isProtectedNonParkKind(kind: StreetBlockZone['kind']): boolean {
  return kind === 'farm' || kind === 'dock' || kind === 'plaza';
}

function applyThreeSeasLakeAndShore(ctx: MorphologyHookContext, metrics: readonly BlockMetrics[]): void {
  const threeSeas = ctx.waterFeatures.find((wf) => wf.id === THREE_SEAS_WATER_ID);
  if (!threeSeas || threeSeas.polygon.length < 3) return;
  const lakeOpen = stripClosingDuplicate(threeSeas.polygon);
  if (lakeOpen.length < 3) return;
  const lakeBox = bboxOfPts(lakeOpen);
  const lakeCentroid = fastPolyCentroid(lakeOpen);
  const maxShoreGap = Math.max(24, Math.min(ctx.rx, ctx.ry) * SHORE_GARDEN_SEARCH_RATIO);

  const lakeInteriorBlocks = new Set<StreetBlockZone>();
  const shoreExistingGardens: BlockMetrics[] = [];

  for (let i = 0; i < metrics.length; i += 1) {
    const m = metrics[i];
    const blk = m.block;
    if (isProtectedNonParkKind(blk.kind) || m.overlapsLandmark) continue;

    const overlap = estimateBlockWaterOverlapRatio(m.open, m.bbox, lakeOpen, lakeBox);
    const heavilyOverlapsLake =
      overlap.centroidInLake ||
      overlap.sampleRatio >= LAKE_OVERLAP_RATIO_THRESHOLD ||
      overlap.vertexRatio >= LAKE_OVERLAP_VERTEX_RATIO_THRESHOLD;

    if (blk.kind !== 'core' && heavilyOverlapsLake) {
      markAsBosquetsPark(blk);
      lakeInteriorBlocks.add(blk);
      continue;
    }

    // [P2-01] Clip minor protruding block corners flush outside the Three Seas shoreline.
    if (
      blk.kind !== 'core' &&
      !heavilyOverlapsLake &&
      bboxOverlaps(m.bbox, lakeBox) &&
      overlap.vertexRatio > 0
    ) {
      let curOpen = m.open;
      const origSArea = signedArea(m.open);
      const minKeepArea = Math.abs(origSArea) * 0.65;
      const isClosed =
        blk.polygon.length >= 2 &&
        blk.polygon[0][0] === blk.polygon[blk.polygon.length - 1][0] &&
        blk.polygon[0][1] === blk.polygon[blk.polygon.length - 1][1];

      for (let pass = 0; pass < 2; pass += 1) {
        const intruding = curOpen.find(
          (p) =>
            p[0] >= lakeBox.minX &&
            p[0] <= lakeBox.maxX &&
            p[1] >= lakeBox.minY &&
            p[1] <= lakeBox.maxY &&
            pointInOpenPolyXY(p[0], p[1], lakeOpen),
        );
        if (!intruding) break;
        // Find closest edge on lakeOpen to `intruding` and orient normal outward toward block centroid.
        let bestD2 = Infinity;
        let shoreX = intruding[0];
        let shoreY = intruding[1];
        let nx = m.centroid[0] - lakeCentroid[0];
        let ny = m.centroid[1] - lakeCentroid[1];
        for (let ei = 0; ei < lakeOpen.length; ei += 1) {
          const a = lakeOpen[ei];
          const b = lakeOpen[(ei + 1) % lakeOpen.length];
          const ex = b[0] - a[0];
          const ey = b[1] - a[1];
          const l2 = ex * ex + ey * ey;
          if (l2 < 1e-8) continue;
          const t = Math.max(0, Math.min(1, ((intruding[0] - a[0]) * ex + (intruding[1] - a[1]) * ey) / l2));
          const px = a[0] + ex * t;
          const py = a[1] + ey * t;
          const d2 = (intruding[0] - px) ** 2 + (intruding[1] - py) ** 2;
          if (d2 < bestD2) {
            bestD2 = d2;
            shoreX = px;
            shoreY = py;
            const len = Math.sqrt(l2);
            let tx = -ey / len;
            let ty = ex / len;
            if ((m.centroid[0] - px) * tx + (m.centroid[1] - py) * ty < 0) {
              tx = -tx;
              ty = -ty;
            }
            nx = tx;
            ny = ty;
          }
        }
        const nLen = Math.hypot(nx, ny);
        if (nLen < 1e-6) break;
        nx /= nLen;
        ny /= nLen;
        const nextRaw = clipPolyByHalfPlane(curOpen, shoreX + nx * 0.5, shoreY + ny * 0.5, nx, ny);
        const nextPts = nextRaw.map(roundPt);
        if (nextPts.length < 3) break;
        const nextSArea = signedArea(nextPts);
        if (nextSArea * origSArea <= 0 || Math.abs(nextSArea) < minKeepArea) break;
        curOpen = nextPts;
      }

      if (curOpen !== m.open) {
        blk.polygon = isClosed ? closeRing(curOpen) : curOpen;
        blk.courtyard = undefined;
      }
    }

    // Strip any pre-populated stray building intersecting the lake footprint (including edge crossings).
    if (blk.buildings.length > 0 && bboxOverlaps(m.bbox, lakeBox)) {
      const kept = blk.buildings.filter((bld) => {
        const bOpen = stripClosingDuplicate(bld.polygon);
        if (bOpen.length < 3) return true;
        const bBox = bboxOfPts(bOpen);
        return !polyOverlapsOpen(bOpen, bBox, lakeOpen, lakeBox);
      });
      if (kept.length !== blk.buildings.length) {
        blk.buildings = kept;
      }
    }

    if (
      blk.kind === 'park' &&
      blk.intentionalMacroVoid === true &&
      blk.voidSemantic === 'bosquets' &&
      bboxGap(m.bbox, lakeBox) <= maxShoreGap
    ) {
      shoreExistingGardens.push(m);
    }
  }

  // Idempotency guard: if a shoreline bosquets garden block already exists outside the lake, stop.
  if (shoreExistingGardens.length > 0) return;

  // Pick 1 shoreline Jingshan / Taiye garden block overlooking the lake (preferring north/east flank).
  let bestShore: BlockMetrics | null = null;
  let bestScore = Infinity;
  for (let i = 0; i < metrics.length; i += 1) {
    const m = metrics[i];
    const blk = m.block;
    if (
      lakeInteriorBlocks.has(blk) ||
      isProtectedNonParkKind(blk.kind) ||
      blk.kind === 'core' ||
      m.overlapsLandmark ||
      blk.intentionalMacroVoid === true
    ) {
      continue;
    }
    const roughGap = bboxGap(m.bbox, lakeBox);
    if (roughGap > maxShoreGap) continue;
    const edgeGap = minDistanceBetweenPolys(m.open, m.bbox, lakeOpen, lakeBox);
    if (edgeGap > maxShoreGap) continue;

    // Slight preference for existing parks and the north-east Jingshan side overlooking Taiye Pool.
    const isParkBonus = blk.kind === 'park' ? -18 : 0;
    const eastBonus = m.centroid[0] >= lakeCentroid[0] ? -4 : 0;
    const northBonus = m.centroid[1] <= lakeCentroid[1] ? -3 : 0;
    const score = edgeGap + isParkBonus + eastBonus + northBonus;
    if (
      score < bestScore ||
      (score === bestScore && bestShore && blk.id.localeCompare(bestShore.block.id) < 0)
    ) {
      bestScore = score;
      bestShore = m;
    }
  }

  if (bestShore) {
    markAsBosquetsPark(bestShore.block);
  }
}

function applyOuterTempleGardens(ctx: MorphologyHookContext, metrics: readonly BlockMetrics[]): void {
  // Idempotency guard: skip if any intentionalMacroVoid kitchen_garden compound already exists.
  const hasTempleGarden = ctx.blocks.some(
    (b) => b.intentionalMacroVoid === true && b.voidSemantic === 'kitchen_garden',
  );
  if (hasTempleGarden) return;

  const isEligible = (m: BlockMetrics, requireOuter: boolean): boolean => {
    const blk = m.block;
    if (
      isProtectedNonParkKind(blk.kind) ||
      blk.kind === 'core' ||
      blk.zoneArchetype === 'slum_tenement' ||
      blk.intentionalMacroVoid === true ||
      m.overlapsLandmark
    ) {
      return false;
    }
    if (requireOuter && m.rNorm < OUTER_RING_MIN_RNORM) return false;
    return true;
  };

  let candidates = metrics.filter((m) => isEligible(m, true));
  if (candidates.length === 0) {
    candidates = metrics.filter((m) => isEligible(m, false));
  }
  if (candidates.length === 0) return;

  candidates.sort((a, b) => {
    const parkDiff = Number(b.block.kind === 'park') - Number(a.block.kind === 'park');
    if (parkDiff !== 0) return parkDiff;
    const areaDiff = b.area - a.area;
    if (Math.abs(areaDiff) > 1e-4) return areaDiff;
    return a.block.id.localeCompare(b.block.id);
  });

  const selected: BlockMetrics[] = [candidates[0]];
  if (candidates.length >= TEMPLE_GARDEN_TARGET_COUNT) {
    const minSpacing = Math.max(20, Math.min(ctx.rx, ctx.ry) * TEMPLE_GARDEN_MIN_SPACING_RATIO);
    let second: BlockMetrics | null = null;
    for (let i = 1; i < candidates.length; i += 1) {
      const cand = candidates[i];
      if (dist(cand.centroid, selected[0].centroid) >= minSpacing) {
        second = cand;
        break;
      }
    }
    if (!second) {
      second = candidates[1];
    }
    selected.push(second);
  }

  for (let i = 0; i < selected.length; i += 1) {
    markAsTempleGarden(selected[i].block);
  }
}

function assignVoidSemantics(metrics: readonly BlockMetrics[]): void {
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

    // Preserve already-assigned semantic on re-entry to keep repeated calls strictly idempotent.
    if (blk.voidSemantic) {
      if (blk.voidSemantic === 'lightwell' && blk.zoneArchetype !== 'noble_wealthy') {
        blk.hasCourtyardGarden = false;
      }
      continue;
    }

    // Non-landmark, non-open plazas with explicit courtyard / garden flags receive semantic ground.
    if (blk.kind === 'plaza') {
      blk.voidSemantic = blk.hasCourtyardGarden ? 'kitchen_garden' : 'gravel_forecourt';
      continue;
    }

    if (
      blk.zoneArchetype === 'noble_wealthy' ||
      blk.hasCourtyardGarden === true ||
      blk.kind === 'park'
    ) {
      blk.voidSemantic = 'kitchen_garden';
    } else {
      blk.voidSemantic = 'lightwell';
      blk.hasCourtyardGarden = false;
    }
  }
}

/**
 * Pure idempotent post-buildings hook: reconciles `park` blocks promoted by
 * `finalizeStreetLayoutBuildings` after `applyImperialBlocks` (turning any
 * Three Seas-overlapping non-landmark parks into `bosquets` macro-voids so
 * re-entry stays 100% idempotent, and tagging remaining bare parks with
 * `'kitchen_garden'`). Zero geometry mutations and zero external RNG usage.
 */
export function applyImperialPostBuildings(ctx: MorphologyHookContext): void {
  const threeSeas = ctx.waterFeatures.find((wf) => wf.id === THREE_SEAS_WATER_ID);
  const rawLakeOpen =
    threeSeas && threeSeas.polygon.length >= 3 ? stripClosingDuplicate(threeSeas.polygon) : null;
  const lakeOpen = rawLakeOpen && rawLakeOpen.length >= 3 ? rawLakeOpen : null;
  const lakeBox = lakeOpen ? bboxOfPts(lakeOpen) : null;

  for (let i = 0; i < ctx.blocks.length; i += 1) {
    const blk = ctx.blocks[i];
    if (blk.kind !== 'park' || isOpenStonePlaza(blk)) continue;
    const open = stripClosingDuplicate(blk.polygon);
    if (open.length < 3) continue;
    const box = bboxOfPts(open);
    if (blockOverlapsAnyLandmark(open, box, ctx.landmarks)) continue;

    if (lakeOpen && lakeBox && blk.intentionalMacroVoid !== true) {
      const overlap = estimateBlockWaterOverlapRatio(open, box, lakeOpen, lakeBox);
      if (
        overlap.centroidInLake ||
        overlap.sampleRatio >= LAKE_OVERLAP_RATIO_THRESHOLD ||
        overlap.vertexRatio >= LAKE_OVERLAP_VERTEX_RATIO_THRESHOLD
      ) {
        markAsBosquetsPark(blk);
        continue;
      }
    }

    if (!blk.voidSemantic) {
      blk.voidSemantic = 'kitchen_garden';
    }
  }
}

function relocateDistrictLabelsOutOfLake(ctx: MorphologyHookContext, metrics: readonly BlockMetrics[]): void {
  const labels = ctx.districtLabels;
  if (labels.length === 0) return;
  const threeSeas = ctx.waterFeatures.find((wf) => wf.id === THREE_SEAS_WATER_ID);
  if (!threeSeas || threeSeas.polygon.length < 3) return;
  const lakeOpen = stripClosingDuplicate(threeSeas.polygon);
  if (lakeOpen.length < 3) return;
  const lakeBox = bboxOfPts(lakeOpen);
  const otherWaters = ctx.waterFeatures
    .filter((wf) => wf.id !== THREE_SEAS_WATER_ID && wf.polygon.length >= 3)
    .map((wf) => {
      const open = stripClosingDuplicate(wf.polygon);
      return { open, box: bboxOfPts(open) };
    });
  const outerWallOpen = ctx.walls
    .map((w) => stripClosingDuplicate(w.outerRing))
    .filter((o) => o.length >= 3)
    .sort((a, b) => Math.abs(signedArea(b)) - Math.abs(signedArea(a)))[0];

  const isDrySafe = (px: number, py: number, minLakeGap: number): boolean => {
    if (px < ctx.bounds[0] + 12 || px > ctx.bounds[2] - 12 || py < ctx.bounds[1] + 12 || py > ctx.bounds[3] - 12) {
      return false;
    }
    if (outerWallOpen && !pointInOpenPolyXY(px, py, outerWallOpen)) return false;
    if (pointInOpenPolyXY(px, py, lakeOpen) || minDistToOpenRing(px, py, lakeOpen) < minLakeGap) {
      return false;
    }
    for (let wi = 0; wi < otherWaters.length; wi += 1) {
      const ow = otherWaters[wi];
      if (
        px >= ow.box.minX - 6 &&
        px <= ow.box.maxX + 6 &&
        py >= ow.box.minY - 6 &&
        py <= ow.box.maxY + 6 &&
        (pointInOpenPolyXY(px, py, ow.open) || minDistToOpenRing(px, py, ow.open) < 6)
      ) {
        return false;
      }
    }
    return true;
  };

  for (let i = 0; i < labels.length; i += 1) {
    const dl = labels[i];
    const lx = dl.position[0];
    const ly = dl.position[1];
    if (
      lx < lakeBox.minX - 6 ||
      lx > lakeBox.maxX + 6 ||
      ly < lakeBox.minY - 6 ||
      ly > lakeBox.maxY + 6
    ) {
      continue;
    }
    if (!pointInOpenPolyXY(lx, ly, lakeOpen) && minDistToOpenRing(lx, ly, lakeOpen) >= 6) {
      continue;
    }

    let relocated: Vec2 | null = null;
    // 1. Prefer the nearest dry non-park urban block centroid matching the label's archetype/kind.
    let bestD = Infinity;
    for (let bi = 0; bi < metrics.length; bi += 1) {
      const m = metrics[bi];
      if (m.block.kind === 'park' || m.block.kind === 'farm' || m.block.intentionalMacroVoid === true) continue;
      if (dl.zoneArchetype && m.block.zoneArchetype !== dl.zoneArchetype) continue;
      const cx = m.centroid[0];
      const cy = m.centroid[1];
      if (!isDrySafe(cx, cy, 8)) continue;
      const d = Math.hypot(cx - lx, cy - ly);
      if (d < bestD) {
        bestD = d;
        relocated = [Math.round(cx * 100) / 100, Math.round(cy * 100) / 100];
      }
    }

    // 2. Fallback: radial dry search around the original position.
    if (!relocated) {
      for (let rad = 12; rad <= 140 && !relocated; rad += 8) {
        for (let ai = 0; ai < 16; ai += 1) {
          const ang = (ai / 16) * Math.PI * 2;
          const px = lx + Math.cos(ang) * rad;
          const py = ly + Math.sin(ang) * rad;
          if (isDrySafe(px, py, 8)) {
            relocated = [Math.round(px * 100) / 100, Math.round(py * 100) / 100];
            break;
          }
        }
      }
    }

    if (relocated) {
      dl.position = relocated;
    }
  }
}

function pointToSegDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  if (l2 <= 1e-12) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2));
  return Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
}

/**
 * Cleans up dangling `passage` stubs within the vicinity of `wf-imp-three-seas`
 * that can remain after `pruneRoadGraphDeadEnds` runs between `postProcessMacro`
 * and `postProcessBlocks`. Strictly idempotent and leaves non-lake districts intact.
 */
function pruneImperialDanglingPassagesNearLake(ctx: MorphologyHookContext): void {
  const threeSeas = ctx.waterFeatures.find((wf) => wf.id === THREE_SEAS_WATER_ID);
  if (!threeSeas || threeSeas.polygon.length < 3) return;
  const lakeOpen = stripClosingDuplicate(threeSeas.polygon);
  if (lakeOpen.length < 3) return;
  const lakeBox = bboxOfPts(lakeOpen);
  const pad = 136;
  const streets = ctx.streets;

  const isEndpointConnected = (
    px: number,
    py: number,
    selfIdx: number,
    selfKind: string,
    selfW: number,
  ): boolean => {
    const isFineSelf = selfKind === 'alley' || selfKind === 'passage';
    for (let j = 0; j < streets.length; j += 1) {
      if (j === selfIdx) continue;
      const other = streets[j];
      if (other.elevated === true || other.points.length < 2) continue;
      const isFineOther = other.kind === 'alley' || other.kind === 'passage';
      const tol =
        isFineSelf || isFineOther
          ? other.width * 0.5 + Math.max(selfW * 0.5, 0.35) + 0.6
          : Math.max(selfW, other.width) * 0.5 + 2.5;
      const pts = other.points;
      for (let k = 1; k < pts.length; k += 1) {
        if (pointToSegDist(px, py, pts[k - 1][0], pts[k - 1][1], pts[k][0], pts[k][1]) <= tol) {
          return true;
        }
      }
    }
    return false;
  };

  for (let pass = 0; pass < 8; pass += 1) {
    let removed = false;
    for (let i = streets.length - 1; i >= 0; i -= 1) {
      const st = streets[i];
      if (st.elevated === true || st.points.length < 2) continue;
      if (!st.id.startsWith('st-sub-') && !st.id.startsWith('st-hutong-')) continue;
      if (st.kind !== 'passage' && st.kind !== 'alley' && st.kind !== 'street') continue;
      const p0 = st.points[0];
      const p1 = st.points[st.points.length - 1];
      const nearLake =
        (p0[0] >= lakeBox.minX - pad && p0[0] <= lakeBox.maxX + pad && p0[1] >= lakeBox.minY - pad && p0[1] <= lakeBox.maxY + pad) ||
        (p1[0] >= lakeBox.minX - pad && p1[0] <= lakeBox.maxX + pad && p1[1] >= lakeBox.minY - pad && p1[1] <= lakeBox.maxY + pad);
      if (!nearLake) continue;
      const c0 = isEndpointConnected(p0[0], p0[1], i, st.kind, st.width);
      const c1 = isEndpointConnected(p1[0], p1[1], i, st.kind, st.width);
      if (c0 && c1) continue;
      const segLen = st.points.reduce(
        (sum, pt, idx) => (idx === 0 ? 0 : sum + Math.hypot(pt[0] - st.points[idx - 1][0], pt[1] - st.points[idx - 1][1])),
        0,
      );
      if (st.kind === 'passage' || (!c0 && !c1) || segLen < 36) {
        streets.splice(i, 1);
        removed = true;
      }
    }
    if (!removed) break;
  }
}

/**
 * Applies imperial grid block-level protections, Three Seas lake / Jingshan garden
 * reservations, outer-ring temple/prince garden upgrades, and zero-bare-void semantics.
 * Strictly idempotent across repeated invocations and zero-touch on external RNG.
 */
export function applyImperialBlocks(ctx: MorphologyHookContext): void {
  if (ctx.blocks.length === 0) return;
  const metrics = buildMetrics(ctx);
  if (metrics.length === 0) return;

  applyThreeSeasLakeAndShore(ctx, metrics);
  applyOuterTempleGardens(ctx, metrics);
  assignVoidSemantics(metrics);
  relocateDistrictLabelsOutOfLake(ctx, metrics);
  pruneImperialDanglingPassagesNearLake(ctx);
}
