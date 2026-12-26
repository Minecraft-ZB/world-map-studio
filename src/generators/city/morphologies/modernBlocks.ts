/**
 * World Map Studio — Modern Metropolis Block Hook (`src/generators/city/morphologies/modernBlocks.ts`)
 *
 * Implements Wave 7 modern metropolis (`modern_metropolis`) block refinement across
 * all three subtypes:
 * 1. `manhattan_cliff` / `default`: Carves a razor-edged rectangular Central Park
 *    macro void (`voidSemantic: 'central_park'`, `intentionalMacroVoid: true`)
 *    aligned to `computeModernCentralParkBox(ctx)`, cleanly clips crossing blocks
 *    outside the park perimeter with `clipPolyByHalfPlane`, strips intruding market
 *    stalls, synthesizes `blk-mod-central-park` when block coverage is insufficient,
 *    and marks remaining buildable skyscraper blocks as `'lightwell'`.
 * 2. `riverbend_cbd`: Promotes 2–6 adjacent large waterfront/core non-landmark blocks
 *    into a central green spine (`'central_park'`, `intentionalMacroVoid: true`) and
 *    tags remaining superblocks as `'mikrorayon_park'` tower-in-park setbacks.
 * 3. `cellular_squares`: Uses greedy minimum-distance selection
 *    (`>= clamp(160 / mpu, 28, 70)`) to place 6–12 rhythmic Savannah-style
 *    `'cellular_square'` plazas (`intentionalMacroVoid: true`), tagging remaining
 *    buildable blocks as `'kitchen_garden'` or `'lightwell'`.
 *
 * Strictly protects farms, docks, open stone plazas, and landmarks (including `wings`),
 * consumes zero external RNG, and stays coordinate-level idempotent across both
 * same-array and deep-clone re-entry (including `applyModernPostBuildings`).
 */

import { clamp, dist } from '../../../engine/geometry';
import type {
  StreetBlockZone,
  StreetSegment,
  StreetWaterFeature,
} from '../../../schema/engine-contract';
import type { BBox, Vec2 } from '../../../schema/types';
import {
  bboxOfPts,
  clipPolyByHalfPlane,
  closeRing,
  minDistToOpenRing,
  pointInOpenPolyXY,
  pointToSegDistSq,
  roundPt,
  segCrossesSeg,
  signedArea,
  stripClosingDuplicate,
  type BBox4,
} from '../../buildingSynthesizer';
import { fastPolyCentroid } from '../cityGeometry';
import { computeModernCentralParkBox } from './modernMacro';
import type { MorphologyHookContext } from './types';

const CENTRAL_PARK_BLOCK_ID = 'blk-mod-central-park';
const PARK_CLIP_EPS = 0.05;
const PARK_SAMPLE_GRID = 6;
const PARK_SAMPLE_OVERLAP_THRESHOLD = 0.35;
const PARK_VERTEX_OVERLAP_THRESHOLD = 0.50;
const MIN_CLIPPED_AREA_M2 = 120;
const MIN_CLIPPED_AREA_RATIO = 0.20;
const LANDMARK_CLIP_MARGIN = 0.5;
const SYNTH_MIN_AREA_RATIO = 0.20;
const BLOCK_DEDUPE_EPS = 1.5e-3;

const CBD_MIN_GREEN_BLOCKS = 2;
const CBD_MAX_GREEN_BLOCKS = 6;
const CBD_MAX_GREEN_AREA_SHARE = 0.28;

const CELLULAR_MIN_SQUARES = 6;
const CELLULAR_MAX_SQUARES = 12;
const CELLULAR_SPACING_MIN = 28;
const CELLULAR_SPACING_MAX = 70;
const CELLULAR_SPACING_METERS = 160;
const CELLULAR_MIN_AREA_M2 = 160;

interface BlockMetrics {
  readonly index: number;
  readonly block: StreetBlockZone;
  readonly open: Vec2[];
  readonly isClosed: boolean;
  readonly signedArea: number;
  readonly area: number;
  readonly centroid: Vec2;
  readonly bbox: BBox4;
  readonly rNorm: number;
  readonly overlapsLandmark: boolean;
}

interface RectOverlapInfo {
  readonly centroidInRect: boolean;
  readonly vertexRatio: number;
  readonly sampleRatio: number;
  readonly intersectsRect: boolean;
}

interface HalfPlaneDef {
  readonly ox: number;
  readonly oy: number;
  readonly nx: number;
  readonly ny: number;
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

function bboxOverlaps(a: BBox4, b: BBox4): boolean {
  return !(a.maxX < b.minX || a.minX > b.maxX || a.maxY < b.minY || a.minY > b.maxY);
}

function bboxGap(a: BBox4, b: BBox4): number {
  const dx = a.maxX < b.minX ? b.minX - a.maxX : b.maxX < a.minX ? a.minX - b.maxX : 0;
  const dy = a.maxY < b.minY ? b.minY - a.maxY : b.maxY < a.minY ? a.minY - b.maxY : 0;
  return Math.hypot(dx, dy);
}

function rectToBBox4(rect: BBox): BBox4 {
  return { minX: rect[0], minY: rect[1], maxX: rect[2], maxY: rect[3] };
}

function isValidRect(rect: BBox | null | undefined): rect is BBox {
  return Boolean(
    rect &&
      Number.isFinite(rect[0]) &&
      Number.isFinite(rect[1]) &&
      Number.isFinite(rect[2]) &&
      Number.isFinite(rect[3]) &&
      rect[2] > rect[0] + 1 &&
      rect[3] > rect[1] + 1,
  );
}

function pointInRect(px: number, py: number, rect: BBox, margin = 0): boolean {
  return (
    px >= rect[0] - margin &&
    px <= rect[2] + margin &&
    py >= rect[1] - margin &&
    py <= rect[3] + margin
  );
}

function rectToOpenPoly(rect: BBox): Vec2[] {
  return [
    roundPt([rect[0], rect[1]]),
    roundPt([rect[2], rect[1]]),
    roundPt([rect[2], rect[3]]),
    roundPt([rect[0], rect[3]]),
  ];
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

function estimateBlockRectOverlap(
  open: readonly Vec2[],
  box: BBox4,
  rect: BBox,
  centroidOverride?: Vec2,
): RectOverlapInfo {
  const rBox = rectToBBox4(rect);
  if (!bboxOverlaps(box, rBox)) {
    return {
      centroidInRect: false,
      vertexRatio: 0,
      sampleRatio: 0,
      intersectsRect: false,
    };
  }
  const centroid = centroidOverride ?? fastPolyCentroid(open);
  const centroidInRect = pointInRect(centroid[0], centroid[1], rect);

  let vertsIn = 0;
  for (let i = 0; i < open.length; i += 1) {
    if (pointInRect(open[i][0], open[i][1], rect)) vertsIn += 1;
  }
  const vertexRatio = open.length > 0 ? vertsIn / open.length : 0;

  let blockSamples = 0;
  let sharedSamples = 0;
  const spanX = box.maxX - box.minX;
  const spanY = box.maxY - box.minY;
  if (spanX > 1e-4 && spanY > 1e-4) {
    for (let gy = 0; gy < PARK_SAMPLE_GRID; gy += 1) {
      const py = box.minY + ((gy + 0.5) / PARK_SAMPLE_GRID) * spanY;
      for (let gx = 0; gx < PARK_SAMPLE_GRID; gx += 1) {
        const px = box.minX + ((gx + 0.5) / PARK_SAMPLE_GRID) * spanX;
        if (!pointInOpenPolyXY(px, py, open)) continue;
        blockSamples += 1;
        if (pointInRect(px, py, rect)) sharedSamples += 1;
      }
    }
  }
  const sampleRatio = blockSamples > 0 ? sharedSamples / blockSamples : 0;

  let intersectsRect = centroidInRect || vertsIn > 0 || sharedSamples > 0;
  if (!intersectsRect) {
    const rectOpen = rectToOpenPoly(rect);
    intersectsRect = polyOverlapsOpen(open, box, rectOpen, rBox);
  }

  return { centroidInRect, vertexRatio, sampleRatio, intersectsRect };
}

function buildHalfPlanesOutsideRect(rect: BBox, margin: number): HalfPlaneDef[] {
  return [
    { ox: rect[0] - margin, oy: 0, nx: -1, ny: 0 }, // West
    { ox: rect[2] + margin, oy: 0, nx: 1, ny: 0 },  // East
    { ox: 0, oy: rect[1] - margin, nx: 0, ny: -1 }, // North
    { ox: 0, oy: rect[3] + margin, nx: 0, ny: 1 },  // South
  ];
}

function clipPolyOutsideRect(
  open: readonly Vec2[],
  sAreaSign: number,
  rect: BBox,
  margin: number,
  minAreaU: number,
): Vec2[] | null {
  const planes = buildHalfPlanesOutsideRect(rect, margin);
  let bestPoly: Vec2[] | null = null;
  let bestArea = 0;

  for (let i = 0; i < planes.length; i += 1) {
    const p = planes[i];
    const clipped = clipPolyByHalfPlane(open, p.ox, p.oy, p.nx, p.ny);
    if (clipped.length < 3) continue;
    const rounded = dedupeCloseVertices(clipped.map(roundPt));
    if (rounded.length < 3) continue;
    const nextSArea = signedArea(rounded);
    const nextArea = Math.abs(nextSArea);
    if (nextArea < minAreaU) continue;
    const oriented = nextSArea * sAreaSign < 0 ? rounded.slice().reverse() : rounded;
    if (!isSimpleOpenPolygon(oriented)) continue;
    if (nextArea > bestArea) {
      bestArea = nextArea;
      bestPoly = oriented;
    }
  }
  return bestPoly;
}

function markAsCentralPark(block: StreetBlockZone): void {
  block.kind = 'park';
  block.voidSemantic = 'central_park';
  block.intentionalMacroVoid = true;
  block.hasCourtyardGarden = true;
  block.courtyard = undefined;
  block.buildings = [];
}

function markAsCellularSquare(block: StreetBlockZone): void {
  block.kind = 'plaza';
  block.voidSemantic = 'cellular_square';
  block.intentionalMacroVoid = true;
  block.hasCourtyardGarden = true;
  block.courtyard = undefined;
  block.buildings = [];
}

function buildBlockMetrics(
  block: StreetBlockZone,
  index: number,
  ctx: MorphologyHookContext,
): BlockMetrics | null {
  const open = dedupeCloseVertices(stripClosingDuplicate(block.polygon));
  if (open.length < 3) return null;
  const sArea = signedArea(open);
  const area = Math.abs(sArea);
  if (area <= 1e-4) return null;
  const centroid = fastPolyCentroid(open);
  const bbox = bboxOfPts(open);
  const safeRx = Math.max(1, ctx.rx);
  const safeRy = Math.max(1, ctx.ry);
  const rNorm = Math.hypot((centroid[0] - ctx.cx) / safeRx, (centroid[1] - ctx.cy) / safeRy);
  return {
    index,
    block,
    open,
    isClosed: isClosedRing(block.polygon),
    signedArea: sArea,
    area,
    centroid,
    bbox,
    rNorm,
    overlapsLandmark: blockOverlapsAnyLandmark(open, bbox, ctx.landmarks),
  };
}

function buildAllMetrics(ctx: MorphologyHookContext): BlockMetrics[] {
  const metrics: BlockMetrics[] = [];
  for (let i = 0; i < ctx.blocks.length; i += 1) {
    const m = buildBlockMetrics(ctx.blocks[i], i, ctx);
    if (m) metrics.push(m);
  }
  return metrics;
}

function buildSafeSyntheticCentralParkPoly(
  parkBox: BBox,
  landmarks: MorphologyHookContext['landmarks'],
): Vec2[] | null {
  const parkOpen = rectToOpenPoly(parkBox);
  const parkArea = Math.abs(signedArea(parkOpen));
  if (parkArea <= 1) return null;
  const minArea = parkArea * SYNTH_MIN_AREA_RATIO;
  let poly: Vec2[] = parkOpen;

  for (let li = 0; li < landmarks.length; li += 1) {
    const lm = landmarks[li];
    const polyBox = bboxOfPts(poly);
    if (!blockOverlapsAnyLandmark(poly, polyBox, [lm])) continue;

    // Derive a conservative exclusion rect around the landmark's footprint, wings, and center.
    let minX = lm.position[0];
    let maxX = lm.position[0];
    let minY = lm.position[1];
    let maxY = lm.position[1];
    const includeRing = (ring: readonly Vec2[] | undefined): void => {
      if (!ring) return;
      for (let i = 0; i < ring.length; i += 1) {
        const p = ring[i];
        if (p[0] < minX) minX = p[0];
        if (p[0] > maxX) maxX = p[0];
        if (p[1] < minY) minY = p[1];
        if (p[1] > maxY) maxY = p[1];
      }
    };
    includeRing(lm.footprint);
    if (lm.wings) {
      for (let wi = 0; wi < lm.wings.length; wi += 1) {
        includeRing(lm.wings[wi]);
      }
    }
    const lmRect: BBox = [minX, minY, maxX, maxY];
    const sSign = signedArea(poly) >= 0 ? 1 : -1;
    const clipped = clipPolyOutsideRect(poly, sSign, lmRect, LANDMARK_CLIP_MARGIN, minArea);
    if (!clipped) return null;
    poly = clipped;
  }

  const finalBox = bboxOfPts(poly);
  if (blockOverlapsAnyLandmark(poly, finalBox, landmarks)) return null;
  return closeRing(poly);
}

function applyManhattanCliffBlocks(ctx: MorphologyHookContext, mpu: number): void {
  const parkBox: BBox | null = computeModernCentralParkBox(ctx);
  const metrics = buildAllMetrics(ctx);
  const absorbedBlocks = new Set<StreetBlockZone>();

  if (isValidRect(parkBox)) {
    // Phase 0: Truncate any post-macro `st-sub-*` / ground streets intruding inside `parkBox`
    // so Central Park renders as one seamless green forest canopy with zero white grid lines.
    {
      const minKeepLen = Math.max(2.5, 4.0 / mpu);
      const nextStreets: StreetSegment[] = [];
      let streetsChanged = false;
      for (let si = 0; si < ctx.streets.length; si += 1) {
        const st = ctx.streets[si];
        if (
          st.elevated === true ||
          st.kind === 'rail' ||
          st.style === 'monumental_bridge' ||
          st.style === 'viaduct' ||
          st.id.startsWith('st-mod-park-edge-') ||
          st.id.startsWith('st-bridge-') ||
          st.id.startsWith('st-rail-') ||
          st.points.length < 2
        ) {
          nextStreets.push(st);
          continue;
        }
        let enters = false;
        for (let k = 0; k < st.points.length; k += 1) {
          if (pointInRect(st.points[k][0], st.points[k][1], parkBox, -0.5)) {
            enters = true;
            break;
          }
        }
        if (!enters) {
          for (let k = 1; k < st.points.length; k += 1) {
            const a = st.points[k - 1];
            const b = st.points[k];
            const samples = Math.max(2, Math.ceil(dist(a, b) / 4.0));
            for (let tIdx = 1; tIdx < samples; tIdx += 1) {
              const t = tIdx / samples;
              if (pointInRect(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, parkBox, -0.5)) {
                enters = true;
                break;
              }
            }
            if (enters) break;
          }
        }
        if (!enters) {
          nextStreets.push(st);
          continue;
        }
        streetsChanged = true;
        const runs: Vec2[][] = [];
        let cur: Vec2[] = [];
        for (let k = 1; k < st.points.length; k += 1) {
          const a = st.points[k - 1];
          const b = st.points[k];
          const samples = Math.max(2, Math.ceil(dist(a, b) / 3.0));
          for (let tIdx = 0; tIdx <= samples; tIdx += 1) {
            if (k > 1 && tIdx === 0) continue;
            const t = tIdx / samples;
            const px = a[0] + (b[0] - a[0]) * t;
            const py = a[1] + (b[1] - a[1]) * t;
            if (!pointInRect(px, py, parkBox, 0.2)) {
              const rp = roundPt([px, py]);
              if (cur.length === 0 || dist(cur[cur.length - 1], rp) > 0.05) cur.push(rp);
            } else if (cur.length > 0) {
              if (cur.length >= 2) runs.push(cur);
              cur = [];
            }
          }
        }
        if (cur.length >= 2) runs.push(cur);
        let kept = 0;
        for (let r = 0; r < runs.length; r += 1) {
          const pts = runs[r];
          let len = 0;
          for (let pi = 1; pi < pts.length; pi += 1) len += dist(pts[pi - 1], pts[pi]);
          if (len < minKeepLen) continue;
          nextStreets.push({
            ...st,
            id: kept === 0 ? st.id : `${st.id}-mod-c${kept}`,
            points: pts,
          });
          kept += 1;
        }
      }
      if (streetsChanged) {
        ctx.streets.splice(0, ctx.streets.length, ...nextStreets);
      }
    }

    const minAreaFloor = MIN_CLIPPED_AREA_M2 / (mpu * mpu);
    const existingSynth = ctx.blocks.find((b) => b.id === CENTRAL_PARK_BLOCK_ID);
    const synthPoly = existingSynth
      ? existingSynth.polygon
      : buildSafeSyntheticCentralParkPoly(parkBox, ctx.landmarks);

    for (let i = 0; i < metrics.length; i += 1) {
      const m = metrics[i];
      const blk = m.block;
      if (blk.id === CENTRAL_PARK_BLOCK_ID) {
        markAsCentralPark(blk);
        continue;
      }
      if (blk.kind === 'farm' || blk.kind === 'dock' || m.overlapsLandmark || isOpenStonePlaza(blk)) {
        continue;
      }

      const overlap = estimateBlockRectOverlap(m.open, m.bbox, parkBox, m.centroid);
      if (!overlap.intersectsRect) continue;

      if (synthPoly) {
        // Unified park mode: clip straddling blocks flush outside parkBox,
        // and absorb interior shards into the single `blk-mod-central-park` polygon.
        const minClippedArea = Math.max(minAreaFloor, m.area * MIN_CLIPPED_AREA_RATIO);
        const sSign = m.signedArea >= 0 ? 1 : -1;
        const clipped = clipPolyOutsideRect(m.open, sSign, parkBox, PARK_CLIP_EPS, minClippedArea);
        if (clipped) {
          blk.polygon = m.isClosed ? closeRing(clipped) : clipped;
          blk.courtyard = undefined;
          if (blk.buildings.length > 0) {
            const kept = blk.buildings.filter((bld) => {
              const bOpen = stripClosingDuplicate(bld.polygon);
              if (bOpen.length < 3) return false;
              const bBox = bboxOfPts(bOpen);
              return !estimateBlockRectOverlap(bOpen, bBox, parkBox).intersectsRect;
            });
            if (kept.length !== blk.buildings.length) {
              blk.buildings = kept;
            }
          }
          const updated = buildBlockMetrics(blk, m.index, ctx);
          if (updated) metrics[i] = updated;
        } else {
          absorbedBlocks.add(blk);
        }
        continue;
      }

      // Fallback when a landmark inside parkBox prevents creating a single unified rectangle.
      if (
        overlap.centroidInRect ||
        overlap.sampleRatio >= PARK_SAMPLE_OVERLAP_THRESHOLD ||
        overlap.vertexRatio >= PARK_VERTEX_OVERLAP_THRESHOLD
      ) {
        markAsCentralPark(blk);
        continue;
      }

      const minClippedArea = Math.max(minAreaFloor, m.area * MIN_CLIPPED_AREA_RATIO);
      const sSign = m.signedArea >= 0 ? 1 : -1;
      const clipped = clipPolyOutsideRect(m.open, sSign, parkBox, PARK_CLIP_EPS, minClippedArea);
      if (clipped) {
        blk.polygon = m.isClosed ? closeRing(clipped) : clipped;
        blk.courtyard = undefined;
        if (blk.buildings.length > 0) {
          const kept = blk.buildings.filter((bld) => {
            const bOpen = stripClosingDuplicate(bld.polygon);
            if (bOpen.length < 3) return false;
            const bBox = bboxOfPts(bOpen);
            return !estimateBlockRectOverlap(bOpen, bBox, parkBox).intersectsRect;
          });
          if (kept.length !== blk.buildings.length) {
            blk.buildings = kept;
          }
        }
        const updated = buildBlockMetrics(blk, m.index, ctx);
        if (updated) metrics[i] = updated;
      } else {
        markAsCentralPark(blk);
      }
    }

    if (absorbedBlocks.size > 0) {
      let write = 0;
      for (let i = 0; i < ctx.blocks.length; i += 1) {
        const blk = ctx.blocks[i];
        if (!absorbedBlocks.has(blk)) {
          ctx.blocks[write] = blk;
          write += 1;
        }
      }
      ctx.blocks.length = write;
    }

    // Filter market stalls strictly outside parkBox.
    let stallWrite = 0;
    for (let i = 0; i < ctx.marketStalls.length; i += 1) {
      const st = ctx.marketStalls[i];
      if (!pointInRect(st.center[0], st.center[1], parkBox, PARK_CLIP_EPS)) {
        ctx.marketStalls[stallWrite] = st;
        stallWrite += 1;
      }
    }
    ctx.marketStalls.length = stallWrite;

    if (synthPoly) {
      if (existingSynth) {
        markAsCentralPark(existingSynth);
      } else {
        const synthBlock: StreetBlockZone = {
          id: CENTRAL_PARK_BLOCK_ID,
          kind: 'park',
          polygon: synthPoly,
          buildings: [],
          hasCourtyardGarden: true,
          voidSemantic: 'central_park',
          intentionalMacroVoid: true,
        };
        ctx.blocks.unshift(synthBlock);
      }
    }
  }

  // Tag all remaining buildable skyscraper blocks (`lightwell` with `hasCourtyardGarden: false`).
  for (let i = 0; i < metrics.length; i += 1) {
    const m = metrics[i];
    const blk = m.block;
    if (
      absorbedBlocks.has(blk) ||
      blk.id === CENTRAL_PARK_BLOCK_ID ||
      blk.kind === 'farm' ||
      blk.kind === 'dock' ||
      blk.intentionalMacroVoid === true ||
      m.overlapsLandmark ||
      isOpenStonePlaza(blk)
    ) {
      continue;
    }

    if (blk.voidSemantic) {
      if (blk.voidSemantic === 'lightwell') {
        blk.hasCourtyardGarden = false;
      }
      continue;
    }

    if (blk.kind === 'park') {
      blk.voidSemantic = 'mikrorayon_park';
      blk.hasCourtyardGarden = true;
    } else if (blk.kind === 'plaza') {
      blk.voidSemantic = 'gravel_forecourt';
    } else {
      blk.voidSemantic = 'lightwell';
      blk.hasCourtyardGarden = false;
    }
  }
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
    const open = wf.polygon.length >= 3 ? stripClosingDuplicate(wf.polygon) : [];
    const area = open.length >= 3 ? Math.abs(signedArea(open)) : 0;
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

function computeMedian(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length * 0.5);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) * 0.5;
}

function applyRiverbendCbdBlocks(ctx: MorphologyHookContext, mpu: number): void {
  const metrics = buildAllMetrics(ctx);
  if (metrics.length === 0) return;

  const hasGreenSpine = ctx.blocks.some(
    (b) =>
      b.intentionalMacroVoid === true &&
      (b.voidSemantic === 'central_park' || b.voidSemantic === 'bosquets'),
  );

  if (!hasGreenSpine) {
    const eligible: BlockMetrics[] = [];
    let totalUrbanArea = 0;

    for (let i = 0; i < metrics.length; i += 1) {
      const m = metrics[i];
      const blk = m.block;
      if (blk.kind === 'farm' || blk.kind === 'dock') continue;
      totalUrbanArea += m.area;
      if (blk.intentionalMacroVoid === true || m.overlapsLandmark || isOpenStonePlaza(blk)) {
        continue;
      }
      eligible.push(m);
    }

    if (eligible.length > 0) {
      const medianArea = computeMedian(eligible.map((m) => m.area));
      const sizeFiltered = eligible.filter((m) => m.area >= medianArea * 0.35);
      const pool = sizeFiltered.length >= CBD_MIN_GREEN_BLOCKS ? sizeFiltered : eligible;

      const mainWater = getMainWaterFeature(ctx.waterFeatures);
      const waterOpen =
        mainWater && mainWater.polygon.length >= 3
          ? stripClosingDuplicate(mainWater.polygon)
          : null;
      const waterRef =
        waterOpen && waterOpen.length >= 3
          ? waterOpen
          : mainWater?.centerline && mainWater.centerline.length >= 2
            ? mainWater.centerline
            : null;
      const maxDim = Math.max(40, Math.hypot(ctx.rx, ctx.ry));

      const waterDistByIdx = new Map<number, number>();
      const coreDistByIdx = new Map<number, number>();
      let maxArea = 1;
      for (let i = 0; i < pool.length; i += 1) {
        const m = pool[i];
        if (m.area > maxArea) maxArea = m.area;
        coreDistByIdx.set(m.index, dist(m.centroid, ctx.center));
        if (waterRef && waterRef.length >= 2) {
          let wDist = minDistToOpenRing(m.centroid[0], m.centroid[1], waterRef);
          for (let vi = 0; vi < m.open.length; vi += 1) {
            const d = minDistToOpenRing(m.open[vi][0], m.open[vi][1], waterRef);
            if (d < wDist) wDist = d;
          }
          waterDistByIdx.set(m.index, wDist);
        } else {
          waterDistByIdx.set(m.index, 0);
        }
      }

      const seedScore = (m: BlockMetrics): number => {
        const wNorm = waterRef ? 1 - clamp((waterDistByIdx.get(m.index) ?? 0) / (maxDim * 0.55), 0, 1) : 0.5;
        const cNorm = 1 - clamp((coreDistByIdx.get(m.index) ?? 0) / (maxDim * 0.65), 0, 1);
        const aNorm = clamp(Math.sqrt(m.area / maxArea), 0, 1);
        const parkBonus = m.block.kind === 'park' ? 0.28 : 0;
        return wNorm * 0.36 + cNorm * 0.30 + aNorm * 0.26 + parkBonus;
      };

      const sortedPool = pool.slice().sort((a, b) => {
        const diff = seedScore(b) - seedScore(a);
        if (Math.abs(diff) > 1e-6) return diff;
        return a.block.id.localeCompare(b.block.id);
      });

      const anchor = sortedPool[0];
      const targetCount = clamp(
        Math.round(pool.length * 0.08),
        CBD_MIN_GREEN_BLOCKS,
        CBD_MAX_GREEN_BLOCKS,
      );
      const maxArterialW = ctx.streets.reduce(
        (mx, s) => (s.kind === 'arterial' ? Math.max(mx, s.width) : mx),
        0,
      );
      const maxAdjGap = clamp(Math.max(maxArterialW * 2.8, 48 / mpu), 18, 95);

      const selected: BlockMetrics[] = [anchor];
      const used = new Set<number>([anchor.index]);
      let greenArea = anchor.area;

      const grow = (gapLimit: number): void => {
        while (selected.length < targetCount) {
          let bestNext: BlockMetrics | null = null;
          let bestScore = -Infinity;

          for (let i = 0; i < sortedPool.length; i += 1) {
            const cand = sortedPool[i];
            if (used.has(cand.index)) continue;
            if (
              selected.length >= CBD_MIN_GREEN_BLOCKS &&
              totalUrbanArea > 0 &&
              greenArea + cand.area > totalUrbanArea * CBD_MAX_GREEN_AREA_SHARE
            ) {
              continue;
            }

            let minG = Infinity;
            for (let k = 0; k < selected.length; k += 1) {
              const s = selected[k];
              if (bboxGap(s.bbox, cand.bbox) > gapLimit) continue;
              const g = minDistanceBetweenPolys(s.open, s.bbox, cand.open, cand.bbox);
              if (g < minG) minG = g;
            }
            if (minG > gapLimit) continue;

            // Keep green spine on the same riverbank.
            if (waterOpen && waterOpen.length >= 3) {
              const midX = (anchor.centroid[0] + cand.centroid[0]) * 0.5;
              const midY = (anchor.centroid[1] + cand.centroid[1]) * 0.5;
              if (pointInOpenPolyXY(midX, midY, waterOpen)) continue;
            }

            const gapNorm = 1 - clamp(minG / gapLimit, 0, 1);
            const score = seedScore(cand) * 0.65 + gapNorm * 0.35;
            if (
              score > bestScore ||
              (Math.abs(score - bestScore) <= 1e-6 &&
                bestNext &&
                cand.block.id.localeCompare(bestNext.block.id) < 0)
            ) {
              bestScore = score;
              bestNext = cand;
            }
          }

          if (!bestNext) break;
          selected.push(bestNext);
          used.add(bestNext.index);
          greenArea += bestNext.area;
        }
      };

      grow(maxAdjGap);
      if (selected.length < CBD_MIN_GREEN_BLOCKS) {
        grow(maxAdjGap * 1.6);
      }

      for (let i = 0; i < selected.length; i += 1) {
        markAsCentralPark(selected[i].block);
      }
    }
  }

  // Remaining superblocks get `mikrorayon_park` tower-in-park landscaped setbacks.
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
    if (blk.voidSemantic) continue;

    if (blk.kind === 'plaza') {
      blk.voidSemantic = 'gravel_forecourt';
    } else {
      blk.voidSemantic = 'mikrorayon_park';
      blk.hasCourtyardGarden = true;
    }
  }
}

function runGreedyCellularSelection(
  pool: readonly BlockMetrics[],
  seed: BlockMetrics,
  targetCount: number,
  minSpacing: number,
  medianArea: number,
): BlockMetrics[] {
  const selected: BlockMetrics[] = [seed];
  const used = new Set<number>([seed.index]);
  const idealMin = minSpacing * 1.1;
  const idealMax = minSpacing * 1.85;

  while (selected.length < targetCount) {
    let bestCand: BlockMetrics | null = null;
    let bestCost = Infinity;

    for (let i = 0; i < pool.length; i += 1) {
      const cand = pool[i];
      if (used.has(cand.index)) continue;

      let minD = Infinity;
      for (let k = 0; k < selected.length; k += 1) {
        const d = dist(cand.centroid, selected[k].centroid);
        if (d < minD) minD = d;
      }
      if (minD < minSpacing) continue;

      // Prefer rhythmic spacing just above minSpacing while balancing size and centrality.
      const bandCost =
        minD < idealMin
          ? (idealMin - minD) / minSpacing
          : minD > idealMax
            ? (minD - idealMax) / (minSpacing * 1.4)
            : 0;
      const areaRatio = medianArea > 0 ? cand.area / medianArea : 1;
      const sizeCost = Math.abs(Math.log(clamp(areaRatio, 0.25, 4.0))) * 0.28;
      const parkBonus = cand.block.kind === 'park' ? -0.35 : 0;
      const ringCost = cand.rNorm * 0.22;
      const cost = bandCost + sizeCost + ringCost + parkBonus;

      if (
        cost < bestCost ||
        (Math.abs(cost - bestCost) <= 1e-6 &&
          bestCand &&
          cand.block.id.localeCompare(bestCand.block.id) < 0)
      ) {
        bestCost = cost;
        bestCand = cand;
      }
    }

    if (!bestCand) break;
    selected.push(bestCand);
    used.add(bestCand.index);
  }

  return selected;
}

function collectCellularSeeds(pool: readonly BlockMetrics[], ctx: MorphologyHookContext): BlockMetrics[] {
  const byCenter = pool.slice().sort((a, b) => {
    const da = dist(a.centroid, ctx.center) - (a.block.kind === 'park' ? 12 : 0);
    const db = dist(b.centroid, ctx.center) - (b.block.kind === 'park' ? 12 : 0);
    if (Math.abs(da - db) > 1e-4) return da - db;
    return a.block.id.localeCompare(b.block.id);
  });

  const seeds: BlockMetrics[] = [byCenter[0]];
  const seen = new Set<number>([byCenter[0].index]);

  // Add 8 directional anchors as fallback seeds when center seed cannot pack >= 6 squares.
  const dirs: Vec2[] = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
    [0.707, 0.707],
    [-0.707, 0.707],
    [0.707, -0.707],
    [-0.707, -0.707],
  ];
  for (let di = 0; di < dirs.length; di += 1) {
    const [dx, dy] = dirs[di];
    let best: BlockMetrics | null = null;
    let bestProj = -Infinity;
    for (let i = 0; i < pool.length; i += 1) {
      const m = pool[i];
      const proj = (m.centroid[0] - ctx.cx) * dx + (m.centroid[1] - ctx.cy) * dy;
      if (proj > bestProj) {
        bestProj = proj;
        best = m;
      }
    }
    if (best && !seen.has(best.index)) {
      seeds.push(best);
      seen.add(best.index);
    }
  }
  return seeds;
}

function applyCellularSquaresBlocks(ctx: MorphologyHookContext, mpu: number): void {
  const metrics = buildAllMetrics(ctx);
  if (metrics.length === 0) return;

  const hasCellularSquares = ctx.blocks.some(
    (b) => b.intentionalMacroVoid === true && b.voidSemantic === 'cellular_square',
  );

  if (!hasCellularSquares) {
    const minSpacing = clamp(
      CELLULAR_SPACING_METERS / mpu,
      CELLULAR_SPACING_MIN,
      CELLULAR_SPACING_MAX,
    );
    const minSquareAreaU = CELLULAR_MIN_AREA_M2 / (mpu * mpu);

    const eligible = metrics.filter(
      (m) =>
        m.block.kind !== 'farm' &&
        m.block.kind !== 'dock' &&
        m.block.intentionalMacroVoid !== true &&
        !m.overlapsLandmark &&
        !isOpenStonePlaza(m.block) &&
        m.area >= minSquareAreaU,
    );
    const innerEligible = eligible.filter((m) => m.rNorm <= 0.94);
    const pool = innerEligible.length >= CELLULAR_MIN_SQUARES ? innerEligible : eligible;

    if (pool.length > 0) {
      const medianArea = computeMedian(pool.map((m) => m.area));
      const targetCount = Math.min(
        pool.length,
        clamp(Math.round(pool.length * 0.14), CELLULAR_MIN_SQUARES, CELLULAR_MAX_SQUARES),
      );
      const seeds = collectCellularSeeds(pool, ctx);

      let bestRun = runGreedyCellularSelection(pool, seeds[0], targetCount, minSpacing, medianArea);
      if (bestRun.length < Math.min(CELLULAR_MIN_SQUARES, pool.length)) {
        for (let si = 1; si < seeds.length; si += 1) {
          const run = runGreedyCellularSelection(pool, seeds[si], targetCount, minSpacing, medianArea);
          if (run.length > bestRun.length) {
            bestRun = run;
          } else if (run.length === bestRun.length) {
            const sumR = run.reduce((acc, m) => acc + m.rNorm, 0);
            const bestR = bestRun.reduce((acc, m) => acc + m.rNorm, 0);
            if (sumR < bestR - 1e-4) bestRun = run;
          }
          if (bestRun.length >= targetCount) break;
        }
      }

      for (let i = 0; i < bestRun.length; i += 1) {
        markAsCellularSquare(bestRun[i].block);
      }
    }
  }

  // Assign remaining non-macro blocks `kitchen_garden` or `lightwell` (never inflating `cellular_square` count).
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

    if (blk.voidSemantic) {
      if (blk.voidSemantic === 'lightwell') {
        blk.hasCourtyardGarden = false;
      }
      continue;
    }

    if (blk.kind === 'park' || blk.kind === 'plaza') {
      blk.voidSemantic = 'kitchen_garden';
      blk.hasCourtyardGarden = true;
    } else {
      // Keep non-square Savannah blocks crisp masonry (`lightwell`) so the 12 green squares pop vividly.
      blk.voidSemantic = 'lightwell';
      blk.hasCourtyardGarden = false;
    }
  }
}

/**
 * Applies modern metropolis block-level morphology rules for `manhattan_cliff`/`default`,
 * `riverbend_cbd`, and `cellular_squares`.
 * Strictly idempotent across same-array and deep-clone re-entry, zero external RNG usage.
 */
export function applyModernBlocks(ctx: MorphologyHookContext): void {
  if (ctx.blocks.length === 0) return;

  // Sanitize duplicate/micro-vertices on non-farm blocks so polygons stay simple.
  for (let i = 0; i < ctx.blocks.length; i += 1) {
    const blk = ctx.blocks[i];
    if (blk.kind === 'farm') continue;
    const rawOpen = stripClosingDuplicate(blk.polygon);
    const cleanOpen = dedupeCloseVertices(rawOpen, BLOCK_DEDUPE_EPS);
    if (cleanOpen.length >= 3 && cleanOpen.length < rawOpen.length) {
      blk.polygon = isClosedRing(blk.polygon) ? closeRing(cleanOpen) : cleanOpen;
    }
  }

  const mpu = Math.max(1e-4, ctx.metersPerUnit || 1);

  if (ctx.subtype === 'riverbend_cbd') {
    applyRiverbendCbdBlocks(ctx, mpu);
    return;
  }
  if (ctx.subtype === 'cellular_squares') {
    applyCellularSquaresBlocks(ctx, mpu);
    return;
  }
  applyManhattanCliffBlocks(ctx, mpu);
}

/**
 * Pure idempotent post-buildings hook: reconciles bare `park` blocks promoted by
 * `finalizeStreetLayoutBuildings` after `applyModernBlocks` (clearing stale
 * semantics on blocks flipped to open stone plazas or overlapping landmarks
 * including `wings`, restoring `cellular_square` plazas, and running Manhattan
 * `parkBox` promotion only when `blk-mod-central-park` is absent).
 */
export function applyModernPostBuildings(ctx: MorphologyHookContext): void {
  const isManhattan =
    ctx.subtype !== 'riverbend_cbd' && ctx.subtype !== 'cellular_squares';
  const hasUnifiedPark =
    isManhattan && ctx.blocks.some((b) => b.id === CENTRAL_PARK_BLOCK_ID);
  const rawParkBox: BBox | null =
    isManhattan && !hasUnifiedPark ? computeModernCentralParkBox(ctx) : null;
  const parkBox = isValidRect(rawParkBox) ? rawParkBox : null;

  for (let i = 0; i < ctx.blocks.length; i += 1) {
    const blk = ctx.blocks[i];
    const open = stripClosingDuplicate(blk.polygon);
    const hasPoly = open.length >= 3;
    const box = hasPoly ? bboxOfPts(open) : null;
    const overlapsLm =
      hasPoly && box ? blockOverlapsAnyLandmark(open, box, ctx.landmarks) : false;

    if (isOpenStonePlaza(blk) || overlapsLm) {
      if (blk.voidSemantic !== undefined) delete blk.voidSemantic;
      if (blk.intentionalMacroVoid !== undefined) delete blk.intentionalMacroVoid;
      continue;
    }

    if (blk.kind !== 'park' || !hasPoly || !box) continue;

    if (
      blk.voidSemantic === 'cellular_square' &&
      blk.intentionalMacroVoid === true
    ) {
      blk.kind = 'plaza';
      continue;
    }

    if (parkBox && blk.intentionalMacroVoid !== true) {
      const overlap = estimateBlockRectOverlap(open, box, parkBox);
      if (
        overlap.centroidInRect ||
        overlap.sampleRatio >= PARK_SAMPLE_OVERLAP_THRESHOLD ||
        overlap.vertexRatio >= PARK_VERTEX_OVERLAP_THRESHOLD
      ) {
        markAsCentralPark(blk);
        continue;
      }
    }

    if (
      !blk.voidSemantic ||
      (blk.voidSemantic === 'lightwell' &&
        blk.buildings.length === 0 &&
        (!blk.courtyard || blk.courtyard.length < 3))
    ) {
      blk.voidSemantic =
        ctx.subtype === 'riverbend_cbd' ? 'mikrorayon_park' : 'kitchen_garden';
      blk.hasCourtyardGarden = true;
    }
  }
}
