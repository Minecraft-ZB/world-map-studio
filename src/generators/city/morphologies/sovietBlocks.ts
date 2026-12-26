/**
 * World Map Studio — Soviet Mikrorayon Block Hook
 * (`src/generators/city/morphologies/sovietBlocks.ts`)
 *
 * Implements Wave 7 1970s Väike-Õismäe / inverted-city Mikrorayon block refinement:
 * 1. Reserves a car-free pedestrian central green lung anchored on `ctx.center`
 *    (`ringR = clamp(min(rx, ry) * 0.64, 110, 250)`, `coreParkR = ringR * 0.44`):
 *    - 1–2 mid-inner south/east medium-to-large blocks become `athletic_field`
 *      (terracotta oval running track + green pitch, `intentionalMacroVoid: true`).
 *    - 1–2 outer-core edge blocks (`0.65..0.95 * coreParkR`, off the pond) become
 *      low-rise school/kindergarten civic blocks (`kind: 'core'`,
 *      `zoneArchetype: 'royal_civic'`, `voidSemantic: 'mikrorayon_park'`,
 *      `intentionalMacroVoid: false`) so `packSovietMikrorayonBlock` spawns 2–3F schools.
 *    - Remaining core or pond-overlapping blocks become `mikrorayon_park`
 *      (`intentionalMacroVoid: true`, `courtyard: undefined`, `buildings: []`),
 *      clipping cross-boundary pond/core edges outward via `clipPolyByHalfPlane`
 *      and filtering residual `marketStalls` out of the pedestrian core.
 *    - Synthesizes `blk-sov-central-park` and `blk-sov-athletic-field` when
 *      existing block coverage in the core is insufficient.
 * 2. Tags all remaining non-farm, non-dock, non-landmark (including `wings`),
 *    non-open-stone-plaza outer-ring blocks with `voidSemantic: 'mikrorayon_park'`
 *    and `hasCourtyardGarden: true` so 5–9F `panelki` slabs and 14–16F point towers
 *    float inside sunlit green park lawns.
 * 3. `applySovietPostBuildings` backfills `voidSemantic: 'mikrorayon_park'` onto
 *    bare `park` blocks flipped by `finalizeStreetLayoutBuildings` while strictly
 *    protecting landmarks (`position`/`footprint`/`wings`) and open stone plazas.
 *
 * Strictly deterministic, zero external RNG usage, and coordinate-idempotent
 * across both same-array and deep-cloned (`structuredClone`) re-entry.
 */

import { clamp, dist } from '../../../engine/geometry';
import type { StreetBlockZone, StreetSegment } from '../../../schema/engine-contract';
import type { Vec2 } from '../../../schema/types';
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
import { fastPolyCentroid, splitPolylineByPredicate } from '../cityGeometry';
import type { MorphologyHookContext } from './types';

const CENTRAL_PARK_ID = 'blk-sov-central-park';
const ATHLETIC_FIELD_ID = 'blk-sov-athletic-field';
const CENTRAL_POND_ID = 'wf-sov-central-pond';

const MIN_RING_R = 110;
const MAX_RING_R = 250;
const RING_R_FACTOR = 0.64;
const CORE_PARK_R_FACTOR = 0.44;
const MIN_BLOCK_AREA_M2 = 160;
const MIN_SCHOOL_SPAN_U = 7.0;
const POND_STREET_CLEAR_U = 0.85;
const POND_STREET_SAMPLE_STEP_U = 0.5;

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
  readonly minSpan: number;
}

interface CentralPondInfo {
  readonly open: Vec2[];
  readonly box: BBox4;
  readonly cx: number;
  readonly cy: number;
  readonly maxR: number;
}

interface CoreHub {
  readonly x: number;
  readonly y: number;
  readonly ringR: number;
  readonly coreParkR: number;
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
  const bbox = bboxOfPts(open);
  return {
    index,
    block,
    open,
    isClosed: isClosedRing(block.polygon),
    signedArea: sArea,
    area,
    centroid: fastPolyCentroid(open),
    bbox,
    minSpan: Math.min(bbox.maxX - bbox.minX, bbox.maxY - bbox.minY),
  };
}

function resolveCoreHub(ctx: MorphologyHookContext): CoreHub {
  const ringR = clamp(Math.min(ctx.rx, ctx.ry) * RING_R_FACTOR, MIN_RING_R, MAX_RING_R);
  return {
    x: ctx.center[0],
    y: ctx.center[1],
    ringR,
    coreParkR: ringR * CORE_PARK_R_FACTOR,
  };
}

function resolveCentralPond(ctx: MorphologyHookContext): CentralPondInfo | null {
  const wf = ctx.waterFeatures.find(
    (w) => w.id === CENTRAL_POND_ID || w.id.startsWith(`${CENTRAL_POND_ID}-`),
  );
  if (!wf || !wf.polygon || wf.polygon.length < 3) return null;
  const open = dedupeCloseVertices(stripClosingDuplicate(wf.polygon));
  if (open.length < 3) return null;
  const box = bboxOfPts(open);
  const [cx, cy] = fastPolyCentroid(open);
  let maxRSq = 0;
  for (let i = 0; i < open.length; i += 1) {
    const dx = open[i][0] - cx;
    const dy = open[i][1] - cy;
    const dSq = dx * dx + dy * dy;
    if (dSq > maxRSq) maxRSq = dSq;
  }
  return {
    open,
    box,
    cx,
    cy,
    maxR: Math.sqrt(maxRSq),
  };
}

function bboxOverlaps(a: BBox4, b: BBox4): boolean {
  return !(a.maxX < b.minX || a.minX > b.maxX || a.maxY < b.minY || a.minY > b.maxY);
}

function polygonsOverlap(
  a: readonly Vec2[],
  boxA: BBox4,
  b: readonly Vec2[],
  boxB: BBox4,
): boolean {
  if (!bboxOverlaps(boxA, boxB)) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (pointInOpenPolyXY(a[i][0], a[i][1], b)) return true;
  }
  for (let i = 0; i < b.length; i += 1) {
    if (pointInOpenPolyXY(b[i][0], b[i][1], a)) return true;
  }
  for (let i = 0; i < a.length; i += 1) {
    const p1 = a[i];
    const p2 = a[(i + 1) % a.length];
    for (let j = 0; j < b.length; j += 1) {
      const q1 = b[j];
      const q2 = b[(j + 1) % b.length];
      if (segCrossesSeg(p1[0], p1[1], p2[0], p2[1], q1[0], q1[1], q2[0], q2[1])) {
        return true;
      }
    }
  }
  return false;
}

function polyOverlapsOpen(
  open: readonly Vec2[],
  box: BBox4,
  rawRing: readonly Vec2[] | undefined,
): boolean {
  if (!rawRing || rawRing.length < 3) return false;
  const fp = stripClosingDuplicate(rawRing);
  if (fp.length < 3) return false;
  return polygonsOverlap(open, box, fp, bboxOfPts(fp));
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

function resolveOutwardUnit(m: BlockMetrics, cx: number, cy: number): Vec2 {
  const dx = m.centroid[0] - cx;
  const dy = m.centroid[1] - cy;
  const d = Math.hypot(dx, dy);
  if (d >= 1e-3) return [dx / d, dy / d];
  let bestD = -1;
  let ux = 1;
  let uy = 0;
  for (let i = 0; i < m.open.length; i += 1) {
    const vx = m.open[i][0] - cx;
    const vy = m.open[i][1] - cy;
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
  cx: number,
  cy: number,
  radius: number,
  minAreaU: number,
): BlockMetrics | null {
  const [ux, uy] = resolveOutwardUnit(m, cx, cy);
  const ox = cx + ux * radius;
  const oy = cy + uy * radius;
  const clipped = clipPolyByHalfPlane(m.open, ox, oy, ux, uy);
  if (clipped.length < 3) return null;
  const rounded = dedupeCloseVertices(clipped.map(roundPt));
  if (rounded.length < 3) return null;
  const nextSArea = signedArea(rounded);
  if (Math.abs(nextSArea) < minAreaU) return null;
  const oriented = nextSArea * m.signedArea < 0 ? rounded.slice().reverse() : rounded;
  if (!isSimpleOpenPolygon(oriented)) return null;

  const candidateOpen = oriented;
  const candidateBox = bboxOfPts(candidateOpen);
  const candidateBlock: StreetBlockZone = m.block;
  candidateBlock.polygon = m.isClosed ? closeRing(candidateOpen) : candidateOpen;
  candidateBlock.buildings = [];
  candidateBlock.courtyard = undefined;
  return {
    index: m.index,
    block: candidateBlock,
    open: candidateOpen,
    isClosed: m.isClosed,
    signedArea: signedArea(candidateOpen),
    area: Math.abs(signedArea(candidateOpen)),
    centroid: fastPolyCentroid(candidateOpen),
    bbox: candidateBox,
    minSpan: Math.min(candidateBox.maxX - candidateBox.minX, candidateBox.maxY - candidateBox.minY),
  };
}

function markAsMikrorayonPark(block: StreetBlockZone, isMacroVoid: boolean): void {
  block.kind = 'park';
  block.voidSemantic = 'mikrorayon_park';
  block.intentionalMacroVoid = isMacroVoid;
  block.hasCourtyardGarden = true;
  block.courtyard = undefined;
  block.buildings = [];
}

function markAsAthleticField(block: StreetBlockZone): void {
  block.kind = 'park';
  block.voidSemantic = 'athletic_field';
  block.intentionalMacroVoid = true;
  block.hasCourtyardGarden = true;
  block.courtyard = undefined;
  block.buildings = [];
}

function markAsLowRiseSchool(block: StreetBlockZone): void {
  block.kind = 'core';
  block.zoneArchetype = 'royal_civic';
  block.voidSemantic = 'mikrorayon_park';
  block.intentionalMacroVoid = false;
  block.hasCourtyardGarden = true;
}

function buildRegularPolyRing(cx: number, cy: number, radius: number, sides: number): Vec2[] {
  const open: Vec2[] = [];
  for (let i = 0; i < sides; i += 1) {
    const ang = (i / sides) * Math.PI * 2;
    open.push(roundPt([cx + Math.cos(ang) * radius, cy + Math.sin(ang) * radius]));
  }
  return closeRing(open);
}

function buildRoundedRectPolyRing(
  cx: number,
  cy: number,
  halfW: number,
  halfH: number,
  angle: number,
): Vec2[] {
  const cs = Math.cos(angle);
  const sn = Math.sin(angle);
  const chamfer = Math.min(halfW, halfH) * 0.35;
  const local: Vec2[] = [
    [-halfW + chamfer, -halfH],
    [halfW - chamfer, -halfH],
    [halfW, -halfH + chamfer],
    [halfW, halfH - chamfer],
    [halfW - chamfer, halfH],
    [-halfW + chamfer, halfH],
    [-halfW, halfH - chamfer],
    [-halfW, -halfH + chamfer],
  ];
  const open = local.map(([lx, ly]) =>
    roundPt([cx + lx * cs - ly * sn, cy + lx * sn + ly * cs]),
  );
  return closeRing(open);
}

function isCandidateClearOfLandmarks(
  ring: readonly Vec2[],
  landmarks: MorphologyHookContext['landmarks'],
): boolean {
  const open = stripClosingDuplicate(ring);
  if (open.length < 3 || !isSimpleOpenPolygon(open)) return false;
  return !blockOverlapsAnyLandmark(open, bboxOfPts(open), landmarks);
}

function hasAnyCoreOverlap(
  open: readonly Vec2[],
  box: BBox4,
  others: readonly BlockMetrics[],
): boolean {
  for (let i = 0; i < others.length; i += 1) {
    if (polygonsOverlap(open, box, others[i].open, others[i].bbox)) return true;
  }
  return false;
}

function isGroundNonBridgeStreet(st: StreetSegment): boolean {
  return (
    !st.elevated &&
    !st.id.startsWith('st-bridge-') &&
    st.style !== 'monumental_bridge' &&
    st.style !== 'viaduct' &&
    st.points.length >= 2
  );
}

function segmentCrossesOrEntersPoly(a: Vec2, b: Vec2, openPoly: readonly Vec2[]): boolean {
  if (pointInOpenPolyXY(a[0], a[1], openPoly) || pointInOpenPolyXY(b[0], b[1], openPoly)) {
    return true;
  }
  const n = openPoly.length;
  for (let i = 0; i < n; i += 1) {
    const c = openPoly[i];
    const d = openPoly[(i + 1) % n];
    if (segCrossesSeg(a[0], a[1], b[0], b[1], c[0], c[1], d[0], d[1])) return true;
  }
  return false;
}

function polylineLength(pts: readonly Vec2[]): number {
  let len = 0;
  for (let i = 1; i < pts.length; i += 1) {
    len += dist(pts[i - 1], pts[i]);
  }
  return len;
}

/**
 * Clips ground non-bridge streets (notably post-macro `st-sub-*` streets created
 * after `postProcessMacro`) cleanly outside `wf-sov-central-pond`, keeping only
 * dry exterior stubs with `treeAllee` cleared on clipped segments.
 */
function clipGroundStreetsOutsidePond(
  ctx: MorphologyHookContext,
  pond: CentralPondInfo,
  mpu: number,
): void {
  const minStubLen = Math.max(2.5, 4.0 / mpu);
  const usedIds = new Set<string>(ctx.streets.map((s) => s.id));
  const pondBox = pond.box;
  const keepDry = (x: number, y: number): boolean =>
    !pointInOpenPolyXY(x, y, pond.open) &&
    minDistToOpenRing(x, y, pond.open) > POND_STREET_CLEAR_U;

  const nextStreets: StreetSegment[] = [];
  let changed = false;

  for (let i = 0; i < ctx.streets.length; i += 1) {
    const st = ctx.streets[i];
    if (!isGroundNonBridgeStreet(st)) {
      nextStreets.push(st);
      continue;
    }

    const stBox = bboxOfPts(st.points);
    if (!bboxOverlaps(stBox, pondBox)) {
      nextStreets.push(st);
      continue;
    }

    let hitsPond = false;
    for (let k = 1; k < st.points.length; k += 1) {
      if (segmentCrossesOrEntersPoly(st.points[k - 1], st.points[k], pond.open)) {
        hitsPond = true;
        break;
      }
    }
    if (!hitsPond) {
      nextStreets.push(st);
      continue;
    }

    changed = true;
    const rawRuns = splitPolylineByPredicate(st.points, keepDry, POND_STREET_SAMPLE_STEP_U);
    const dryRuns: Vec2[][] = [];
    for (let r = 0; r < rawRuns.length; r += 1) {
      const run = rawRuns[r];
      if (run.length < 2 || polylineLength(run) < minStubLen) continue;
      let clean = true;
      for (let k = 1; k < run.length; k += 1) {
        if (segmentCrossesOrEntersPoly(run[k - 1], run[k], pond.open)) {
          clean = false;
          break;
        }
      }
      if (clean) dryRuns.push(run);
    }

    for (let r = 0; r < dryRuns.length; r += 1) {
      if (r === 0) {
        const first: StreetSegment = {
          ...st,
          points: dryRuns[r],
        };
        delete first.treeAllee;
        nextStreets.push(first);
      } else {
        let suffix = r + 1;
        let subId = `${st.id}-dry-${suffix}`;
        while (usedIds.has(subId)) {
          suffix += 1;
          subId = `${st.id}-dry-${suffix}`;
        }
        usedIds.add(subId);
        const extra: StreetSegment = {
          ...st,
          id: subId,
          points: dryRuns[r],
        };
        delete extra.treeAllee;
        nextStreets.push(extra);
      }
    }
  }

  if (changed) {
    ctx.streets.length = 0;
    for (let i = 0; i < nextStreets.length; i += 1) {
      ctx.streets.push(nextStreets[i]);
    }
  }
}

/**
 * Ensures any bare `park` block (such as parks flipped during
 * `finalizeStreetLayoutBuildings`) receives `voidSemantic: 'mikrorayon_park'`,
 * and strips any stale Soviet void paint from blocks that later converted into
 * open stone plazas or overlap landmarks (including `wings`).
 * Strictly zero geometry mutation and zero external RNG usage.
 */
export function applySovietPostBuildings(ctx: MorphologyHookContext): void {
  const pond = resolveCentralPond(ctx);

  for (let i = 0; i < ctx.blocks.length; i += 1) {
    const blk = ctx.blocks[i];
    if (isOpenStonePlaza(blk)) {
      if (blk.voidSemantic !== undefined) {
        delete blk.voidSemantic;
      }
      if (blk.intentionalMacroVoid) {
        delete blk.intentionalMacroVoid;
      }
      continue;
    }

    const open = dedupeCloseVertices(stripClosingDuplicate(blk.polygon));
    if (open.length < 3) continue;
    const box = bboxOfPts(open);
    if (blockOverlapsAnyLandmark(open, box, ctx.landmarks)) {
      if (blk.voidSemantic !== undefined) {
        delete blk.voidSemantic;
      }
      if (blk.intentionalMacroVoid) {
        delete blk.intentionalMacroVoid;
      }
      continue;
    }

    if (blk.kind !== 'park') continue;

    if (
      pond &&
      blk.intentionalMacroVoid !== true &&
      polygonsOverlap(open, box, pond.open, pond.box)
    ) {
      markAsMikrorayonPark(blk, true);
      continue;
    }

    if (!blk.voidSemantic) {
      blk.voidSemantic = 'mikrorayon_park';
      blk.hasCourtyardGarden = true;
    }
  }
}

/**
 * Applies Soviet Mikrorayon block-level layout:
 * car-free pedestrian central park (`mikrorayon_park`), red-track
 * `athletic_field`, outer-core low-rise school blocks, pond/core clipping,
 * market-stall clearing, and outer-ring panelki sunlit lawn semantics.
 */
export function applySovietBlocks(ctx: MorphologyHookContext): void {
  if (
    processedBlockArrays.has(ctx.blocks) ||
    ctx.blocks.some(
      (b) =>
        b.id === CENTRAL_PARK_ID ||
        b.id === ATHLETIC_FIELD_ID ||
        b.voidSemantic === 'athletic_field' ||
        (b.intentionalMacroVoid === true && b.voidSemantic === 'mikrorayon_park'),
    )
  ) {
    return;
  }

  const mpu = Math.max(0.25, ctx.metersPerUnit);
  const minAreaU = MIN_BLOCK_AREA_M2 / (mpu * mpu);
  const hub = resolveCoreHub(ctx);
  const pond = resolveCentralPond(ctx);
  const coreRSq = hub.coreParkR * hub.coreParkR;
  const coreVertLimitSq = (hub.coreParkR * 1.18) ** 2;

  const coreCandidates: BlockMetrics[] = [];
  const outerRingMetrics: BlockMetrics[] = [];
  const protectedIndices = new Set<number>();

  // Phase 0: Clip ALL ground non-bridge streets (incl. post-macro `st-sub-*` & arterials)
  // cleanly outside `coreParkR` so zero white street lines slice across the seamless circular park.
  if (pond) {
    clipGroundStreetsOutsidePond(ctx, pond, mpu);
  }
  {
    const minStubLen = Math.max(2.5, 4.0 / mpu);
    const keepOutsideCore = (x: number, y: number): boolean =>
      Math.hypot(x - hub.x, y - hub.y) >= hub.coreParkR - 0.1;
    const usedIds = new Set<string>(ctx.streets.map((s) => s.id));
    const coreClipped: StreetSegment[] = [];
    let coreChanged = false;
    for (let i = 0; i < ctx.streets.length; i += 1) {
      const st = ctx.streets[i];
      if (
        st.id.startsWith('st-ring-') ||
        st.id.startsWith('st-wall-') ||
        st.id.startsWith('st-art-in-open-ring')
      ) {
        coreChanged = true;
        continue;
      }
      if (
        st.kind === 'rail' ||
        st.id.startsWith('st-rail-') ||
        st.id.startsWith('st-runway-') ||
        st.id.startsWith('st-taxi') ||
        st.id.startsWith('st-sov-outer-ring') ||
        st.points.length < 2
      ) {
        coreClipped.push(st);
        continue;
      }
      let entersCore = false;
      for (let k = 0; k < st.points.length; k += 1) {
        if (Math.hypot(st.points[k][0] - hub.x, st.points[k][1] - hub.y) < hub.coreParkR * 0.98) {
          entersCore = true;
          break;
        }
      }
      if (!entersCore) {
        for (let k = 1; k < st.points.length; k += 1) {
          const a = st.points[k - 1];
          const b = st.points[k];
          if (pointToSegDistSq(hub.x, hub.y, a[0], a[1], b[0], b[1]) < (hub.coreParkR * 0.98) ** 2) {
            entersCore = true;
            break;
          }
        }
      }
      if (!entersCore) {
        coreClipped.push(st);
        continue;
      }
      coreChanged = true;
      const runs = splitPolylineByPredicate(st.points, keepOutsideCore, 2.5);
      let kept = 0;
      for (let r = 0; r < runs.length; r += 1) {
        const run = runs[r];
        if (run.length < 2 || polylineLength(run) < minStubLen) continue;
        let nextId = st.id;
        if (kept > 0) {
          let suffix = kept;
          nextId = `${st.id}-sov-c${suffix}`;
          while (usedIds.has(nextId)) {
            suffix += 1;
            nextId = `${st.id}-sov-c${suffix}`;
          }
          usedIds.add(nextId);
        }
        coreClipped.push({ ...st, id: nextId, points: run });
        kept += 1;
      }
    }
    if (coreChanged) {
      ctx.streets.splice(0, ctx.streets.length, ...coreClipped);
    }
  }

  // Phase 1: Classify blocks, protect landmarks & open stone plazas, and clip cross-boundary intrusions.
  for (let i = 0; i < ctx.blocks.length; i += 1) {
    const blk = ctx.blocks[i];
    if (blk.kind === 'farm') {
      protectedIndices.add(i);
      continue;
    }
    const rawOpen = stripClosingDuplicate(blk.polygon);
    const cleanOpen = dedupeCloseVertices(rawOpen, 1.5e-3);
    if (cleanOpen.length >= 3 && cleanOpen.length < rawOpen.length) {
      blk.polygon = isClosedRing(blk.polygon) ? closeRing(cleanOpen) : cleanOpen;
    }
    if (blk.kind === 'dock') {
      protectedIndices.add(i);
      continue;
    }
    if (isOpenStonePlaza(blk)) {
      protectedIndices.add(i);
      continue;
    }
    const m = buildBlockMetrics(blk, i);
    if (!m) {
      protectedIndices.add(i);
      continue;
    }
    if (blockOverlapsAnyLandmark(m.open, m.bbox, ctx.landmarks)) {
      protectedIndices.add(i);
      continue;
    }

    const cDist = Math.hypot(m.centroid[0] - hub.x, m.centroid[1] - hub.y);
    const touchesPond = pond ? polygonsOverlap(m.open, m.bbox, pond.open, pond.box) : false;
    const intrudesCore = blockIntrudesCircle(m.open, hub.x, hub.y, hub.coreParkR);

    if (!touchesPond && !intrudesCore && cDist >= hub.coreParkR) {
      outerRingMetrics.push(m);
      continue;
    }

    let maxVertDistSq = 0;
    let insideVertCount = 0;
    for (let vi = 0; vi < m.open.length; vi += 1) {
      const dx = m.open[vi][0] - hub.x;
      const dy = m.open[vi][1] - hub.y;
      const dSq = dx * dx + dy * dy;
      if (dSq > maxVertDistSq) maxVertDistSq = dSq;
      if (dSq <= coreRSq) insideVertCount += 1;
    }

    const strictlyCore =
      cDist < hub.coreParkR &&
      (maxVertDistSq <= coreVertLimitSq || insideVertCount >= m.open.length * 0.6);

    if (strictlyCore) {
      coreCandidates.push(m);
      continue;
    }

    // Cross-boundary block overlapping pond shore or core edge: clip outward cleanly.
    const savedPoly = m.block.polygon.map((p): Vec2 => [p[0], p[1]]);
    const savedBuildings = m.block.buildings;
    const savedCourtyard = m.block.courtyard;

    let current: BlockMetrics | null = m;
    if (touchesPond && pond) {
      current = clipBlockOutsideCircle(current, pond.cx, pond.cy, pond.maxR + 0.5, minAreaU);
      if (current && polygonsOverlap(current.open, current.bbox, pond.open, pond.box)) {
        current = null;
      }
    }
    if (current && blockIntrudesCircle(current.open, hub.x, hub.y, hub.coreParkR)) {
      current = clipBlockOutsideCircle(current, hub.x, hub.y, hub.coreParkR + 0.05, minAreaU);
      if (current && pond && polygonsOverlap(current.open, current.bbox, pond.open, pond.box)) {
        current = null;
      }
    }

    if (current) {
      outerRingMetrics.push(current);
    } else {
      // Restore polygon if clipping failed so no degenerate sliver remains, and convert to core park void.
      m.block.polygon = savedPoly;
      m.block.buildings = savedBuildings;
      m.block.courtyard = savedCourtyard;
      coreCandidates.push(m);
    }
  }

  // Phase 2: Assign `athletic_field` (1–2 blocks) and low-rise school/kindergarten (1–2 blocks) inside core.
  const pondClearCore = coreCandidates.filter(
    (m) => !(pond && polygonsOverlap(m.open, m.bbox, pond.open, pond.box)),
  );
  const coreAreas = pondClearCore.map((m) => m.area).sort((a, b) => a - b);
  const medianCoreArea =
    coreAreas.length > 0 ? coreAreas[Math.floor(coreAreas.length * 0.5)] : 0;

  const chosenAthleticIndices = new Set<number>();
  const athleticPool = pondClearCore
    .filter((m) => m.area >= Math.max(minAreaU, medianCoreArea * 0.55) && m.minSpan >= 6.0)
    .map((m) => {
      const dx = m.centroid[0] - hub.x;
      const dy = m.centroid[1] - hub.y;
      const d = Math.hypot(dx, dy);
      const inSouthEast = dx >= -hub.coreParkR * 0.2 && dy >= -hub.coreParkR * 0.2;
      const inMidInner = d >= hub.coreParkR * 0.22 && d <= hub.coreParkR * 0.92;
      const seBonus = inSouthEast ? 2 : dx > 0 || dy > 0 ? 1 : 0;
      const midBonus = inMidInner ? 1 : 0;
      const score = seBonus * 1000 + midBonus * 500 + m.area;
      return { m, score };
    })
    .sort((a, b) => {
      if (Math.abs(b.score - a.score) > 1e-4) return b.score - a.score;
      return a.m.block.id.localeCompare(b.m.block.id);
    });

  const targetAthleticCount =
    athleticPool.length >= 4 ? 2 : athleticPool.length >= 1 ? 1 : 0;
  for (let i = 0; i < athleticPool.length && chosenAthleticIndices.size < targetAthleticCount; i += 1) {
    const cand = athleticPool[i].m;
    chosenAthleticIndices.add(cand.index);
    markAsAthleticField(cand.block);
  }

  // Pick 1–2 low-rise school / kindergarten blocks strictly along the outer park rim (outside
  // the seamless `blk-sov-central-park` disc so `macroVoidBuildings === 0`!).
  const chosenSchoolIndices = new Set<number>();
  const rimSchoolPool = outerRingMetrics
    .filter((m) => {
      if (m.minSpan < MIN_SCHOOL_SPAN_U) return false;
      if (pond && polygonsOverlap(m.open, m.bbox, pond.open, pond.box)) return false;
      if (m.block.kind === 'park' || m.block.kind === 'plaza' || m.block.intentionalMacroVoid === true) {
        return false;
      }
      return !blockIntrudesCircle(m.open, hub.x, hub.y, hub.coreParkR * 0.96);
    })
    .map((m) => ({
      m,
      d: Math.hypot(m.centroid[0] - hub.x, m.centroid[1] - hub.y),
    }))
    .sort((a, b) => {
      if (Math.abs(a.d - b.d) > 1e-4) return a.d - b.d;
      return a.m.block.id.localeCompare(b.m.block.id);
    });
  const targetSchools = rimSchoolPool.length >= 2 ? 2 : rimSchoolPool.length >= 1 ? 1 : 0;
  for (let i = 0; i < targetSchools; i += 1) {
    const chosen = rimSchoolPool[i].m;
    chosenSchoolIndices.add(chosen.index);
    markAsLowRiseSchool(chosen.block);
  }

  // Remaining core candidates are absorbed into ONE seamless circular `blk-sov-central-park` disc
  // (eliminating white grid seams slicing across the mikrorayon green park!).
  const absorbedParkBlocks = new Set<StreetBlockZone>();
  const activeVoidMetrics: BlockMetrics[] = [];
  const activeNonVoidCoreMetrics: BlockMetrics[] = [];

  for (let i = 0; i < coreCandidates.length; i += 1) {
    const m = coreCandidates[i];
    if (chosenAthleticIndices.has(m.index)) {
      activeVoidMetrics.push(m);
      continue;
    }
    if (chosenSchoolIndices.has(m.index)) {
      activeNonVoidCoreMetrics.push(m);
      continue;
    }
    markAsMikrorayonPark(m.block, true);
    absorbedParkBlocks.add(m.block);
  }

  // Phase 3: Unconditionally emit a single seamless circular `blk-sov-central-park` disc
  // underneath landmarks, athletic fields, and the central fountain pond (no fragmented grid tiles!).
  let pendingCentralPark: StreetBlockZone | null = null;
  if (!ctx.blocks.some((b) => b.id === CENTRAL_PARK_ID)) {
    const ring = buildRegularPolyRing(hub.x, hub.y, Math.max(14, hub.coreParkR * 0.96), 28);
    const parkBlock: StreetBlockZone = {
      id: CENTRAL_PARK_ID,
      name: 'Central Mikrorayon Park',
      kind: 'park',
      polygon: ring,
      buildings: [],
      hasCourtyardGarden: true,
      courtyard: undefined,
      voidSemantic: 'mikrorayon_park',
      intentionalMacroVoid: true,
    };
    pendingCentralPark = parkBlock;
    const pm = buildBlockMetrics(parkBlock, -1);
    if (pm) activeVoidMetrics.push(pm);
  }

  if (
    chosenAthleticIndices.size === 0 &&
    !ctx.blocks.some((b) => b.id === ATHLETIC_FIELD_ID)
  ) {
    const halfW = clamp(hub.coreParkR * 0.28, 12, 28);
    const halfH = clamp(hub.coreParkR * 0.18, 8, 18);
    const minDistFromPond = pond ? pond.maxR + halfH + 3 : hub.coreParkR * 0.28;
    const placeR = clamp(Math.max(hub.coreParkR * 0.58, minDistFromPond), 14, hub.coreParkR * 0.78);
    const candidateAngles = [
      (42 * Math.PI) / 180,
      (125 * Math.PI) / 180,
      (-42 * Math.PI) / 180,
      (-125 * Math.PI) / 180,
      (85 * Math.PI) / 180,
      0,
      Math.PI,
      (-90 * Math.PI) / 180,
    ];
    for (let ai = 0; ai < candidateAngles.length; ai += 1) {
      const ang = candidateAngles[ai];
      const cx = hub.x + Math.cos(ang) * placeR;
      const cy = hub.y + Math.sin(ang) * placeR;
      const ring = buildRoundedRectPolyRing(cx, cy, halfW, halfH, ang + Math.PI * 0.5);
      if (!isCandidateClearOfLandmarks(ring, ctx.landmarks)) continue;
      const open = stripClosingDuplicate(ring);
      const box = bboxOfPts(open);
      if (pond && polygonsOverlap(open, box, pond.open, pond.box)) continue;
      if (hasAnyCoreOverlap(open, box, activeNonVoidCoreMetrics)) continue;
      if (
        activeVoidMetrics.some(
          (vm) =>
            vm.block.voidSemantic === 'athletic_field' &&
            polygonsOverlap(open, box, vm.open, vm.bbox),
        )
      ) {
        continue;
      }
      const fieldBlock: StreetBlockZone = {
        id: ATHLETIC_FIELD_ID,
        name: 'Mikrorayon Athletic Field',
        kind: 'park',
        polygon: ring,
        buildings: [],
        hasCourtyardGarden: true,
        courtyard: undefined,
        voidSemantic: 'athletic_field',
        intentionalMacroVoid: true,
      };
      ctx.blocks.push(fieldBlock);
      const fm = buildBlockMetrics(fieldBlock, ctx.blocks.length - 1);
      if (fm) {
        chosenAthleticIndices.add(fm.index);
        activeVoidMetrics.push(fm);
      }
      break;
    }
  }

  // Phase 4: Remove residual market stalls from inside the pedestrian central park core & pond.
  const voidOpenPolys: Vec2[][] = [];
  for (let i = 0; i < activeVoidMetrics.length; i += 1) {
    voidOpenPolys.push(activeVoidMetrics[i].open);
  }
  const stallClearRSq = (hub.coreParkR * 1.02) ** 2;
  let stallWrite = 0;
  for (let i = 0; i < ctx.marketStalls.length; i += 1) {
    const stall = ctx.marketStalls[i];
    const sx = stall.center[0];
    const sy = stall.center[1];
    const dx = sx - hub.x;
    const dy = sy - hub.y;
    let insideVoid = dx * dx + dy * dy <= stallClearRSq;
    if (!insideVoid && pond && pointInOpenPolyXY(sx, sy, pond.open)) {
      insideVoid = true;
    }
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

  // Phase 5: Outer-ring sunlit panelki lawn semantics (`mikrorayon_park` + `hasCourtyardGarden`).
  for (let i = 0; i < outerRingMetrics.length; i += 1) {
    const m = outerRingMetrics[i];
    if (protectedIndices.has(m.index)) continue;
    const blk = m.block;
    if (blk.kind === 'farm' || blk.kind === 'dock') continue;
    if (isOpenStonePlaza(blk)) continue;
    if (chosenAthleticIndices.has(m.index) || chosenSchoolIndices.has(m.index)) continue;
    if (blk.intentionalMacroVoid === true) continue;
    blk.voidSemantic = 'mikrorayon_park';
    blk.hasCourtyardGarden = true;
  }

  if (absorbedParkBlocks.size > 0) {
    let write = 0;
    for (let i = 0; i < ctx.blocks.length; i += 1) {
      if (!absorbedParkBlocks.has(ctx.blocks[i])) {
        ctx.blocks[write] = ctx.blocks[i];
        write += 1;
      }
    }
    ctx.blocks.length = write;
  }

  if (pendingCentralPark) {
    ctx.blocks.unshift(pendingCentralPark);
  }

  processedBlockArrays.add(ctx.blocks);
}
