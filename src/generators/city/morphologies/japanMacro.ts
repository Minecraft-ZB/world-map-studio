/**
 * World Map Studio — `japanese_castletown` Macro Morphology Hook
 * (`src/generators/city/morphologies/japanMacro.ts`)
 *
 * Synthesizes Edo's polygonal `の`-spiral moat system (`wf-jpn-moat-inner` +
 * `wf-jpn-moat-spiral`), clips radial/through ground streets cleanly outside
 * the empty-center clearance ring (preserving a single orthogonal East Otemon
 * stone-gate approach to the gravel forecourt), adds the tree-lined
 * `st-jpn-uchibori-ring` boulevard around the moat's outer bank, and scatters
 * dark evergreen chinju-no-mori pines inside the forest core (plus sparse
 * north/east/west foothill temple groves for `kyoto_basin`).
 *
 * Strictly deterministic (`ctx.rng.fork('japan-macro')`) and idempotent.
 */

import type {
  StreetBridgeSpec,
  StreetSegment,
  StreetTreeDot,
  StreetWaterFeature,
} from '../../../schema/engine-contract';
import type { Vec2 } from '../../../schema/types';
import { clamp, dist } from '../../../engine/geometry';
import {
  bboxOfPts,
  minDistToOpenRing,
  pointInOpenPolyXY,
  pointToSegDistSq,
  r2,
  roundPt,
  segSegDistSqXY,
  stripClosingDuplicate,
} from '../../buildingSynthesizer';
import { splitPolylineByPredicate } from '../cityGeometry';
import type { MorphologyHookContext } from './types';

const INNER_MOAT_ID = 'wf-jpn-moat-inner';
const SPIRAL_MOAT_ID = 'wf-jpn-moat-spiral';
const RING_STREET_ID = 'st-jpn-uchibori-ring';
const OTEMON_EAST_STREET_ID = 'st-jpn-otemon-east';

const CORE_CLEARANCE_RATIO = 0.96;
const EAST_GAP_HALF_RAD = 0.11;
const EAST_FORECOURT_HALF_RAD = 0.62; // ~±35.5 deg
const MAX_CORE_PINES = 35;
const MAX_TOTAL_ADDED_TREES = 55;
const MIN_CLIPPED_STREET_LEN = 5.0;

interface PolyCache {
  readonly open: Vec2[];
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

interface SegCache {
  readonly ax: number;
  readonly ay: number;
  readonly bx: number;
  readonly by: number;
  readonly halfW: number;
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

interface BridgeOBB {
  readonly cx: number;
  readonly cy: number;
  readonly cs: number;
  readonly sn: number;
  readonly halfLen: number;
  readonly halfW: number;
  readonly poly: PolyCache;
}

interface MoatProfile {
  readonly coreR: number;
  readonly moatW: number;
  readonly bankClearance: number;
  readonly ringWidth: number;
  readonly angles: number[];
  readonly innerRadii: number[];
  readonly outerRadii: number[];
  readonly ringRadii: number[];
}

function makePolyCache(raw: readonly Vec2[] | undefined): PolyCache | null {
  if (!raw || raw.length < 3) return null;
  const open = stripClosingDuplicate(raw);
  if (open.length < 3) return null;
  const bb = bboxOfPts(open);
  return {
    open,
    minX: bb.minX,
    minY: bb.minY,
    maxX: bb.maxX,
    maxY: bb.maxY,
  };
}

function normalizeAngle2Pi(angle: number): number {
  let a = angle % (Math.PI * 2);
  if (a < 0) a += Math.PI * 2;
  return a;
}

function shortestSignedAngle(a: number, b: number): number {
  let d = a - b;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return d;
}

function polylineLength(pts: readonly Vec2[]): number {
  let total = 0;
  for (let i = 1; i < pts.length; i += 1) {
    total += dist(pts[i - 1], pts[i]);
  }
  return total;
}

/** Smoothly interpolates a closed radial table indexed by monotonically increasing [0, 2π) angles. */
function sampleRadialTable(angles: readonly number[], radii: readonly number[], ang: number): number {
  const n = angles.length;
  if (n === 0) return 0;
  const a = normalizeAngle2Pi(ang);
  if (n === 1) return radii[0];

  for (let i = 0; i < n; i += 1) {
    const a0 = angles[i];
    const r0 = radii[i];
    const nextIdx = (i + 1) % n;
    const a1 = nextIdx === 0 ? angles[0] + Math.PI * 2 : angles[nextIdx];
    const r1 = radii[nextIdx];
    const aq = nextIdx === 0 && a < a0 ? a + Math.PI * 2 : a;
    if (aq >= a0 && aq <= a1) {
      const span = Math.max(1e-6, a1 - a0);
      const t = (aq - a0) / span;
      return r0 + (r1 - r0) * t;
    }
  }
  return radii[0];
}

function distanceToBoundsAlongRay(
  cx: number,
  cy: number,
  angle: number,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
): number {
  const cs = Math.cos(angle);
  const sn = Math.sin(angle);
  let tMin = Infinity;
  if (cs > 1e-6) tMin = Math.min(tMin, (maxX - cx) / cs);
  else if (cs < -1e-6) tMin = Math.min(tMin, (minX - cx) / cs);
  if (sn > 1e-6) tMin = Math.min(tMin, (maxY - cy) / sn);
  else if (sn < -1e-6) tMin = Math.min(tMin, (minY - cy) / sn);
  return Number.isFinite(tMin) ? Math.max(0, tMin) : 0;
}

/**
 * Builds an irregular polygonal castle-moat radial profile (12 bastion corners
 * linearly chamfered to 24 samples) guaranteed strictly outside `coreR * 0.98`.
 */
function buildMoatProfile(
  coreR: number,
  moatW: number,
  ringWidth: number,
  bankClearance: number,
  isKyoto: boolean,
  phase: number,
  jitter: readonly number[],
): MoatProfile {
  const cornerCount = 12;
  const cornerAngles: number[] = [];
  const cornerInner: number[] = [];
  const cornerOuter: number[] = [];

  for (let i = 0; i < cornerCount; i += 1) {
    const theta = (i / cornerCount) * Math.PI * 2;
    // Slight polygonal octagon/bastion modulation; avoid stiff circles while staying star-convex.
    const lobe = isKyoto
      ? 0.025 * Math.cos(theta * 4 + phase) + 0.02 * Math.sin(theta * 2 - phase)
      : 0.042 * Math.cos(theta * 4 + phase) + 0.028 * Math.sin(theta * 3 + phase * 0.7);
    const j = jitter[i % jitter.length];
    const rIn = coreR * clamp(1.015 + lobe + j * 0.045, 0.98, 1.09);
    const widthMod = 1.0 + 0.14 * Math.sin(theta * 3 - phase * 0.5) + j * 0.08;
    const rOut = rIn + moatW * clamp(widthMod, 0.86, 1.18);
    cornerAngles.push(theta);
    cornerInner.push(rIn);
    cornerOuter.push(rOut);
  }

  const samples = cornerCount * 2;
  const angles: number[] = [];
  const innerRadii: number[] = [];
  const outerRadii: number[] = [];
  const ringRadii: number[] = [];

  for (let i = 0; i < samples; i += 1) {
    const theta = (i / samples) * Math.PI * 2;
    const rIn = sampleRadialTable(cornerAngles, cornerInner, theta);
    const rOut = sampleRadialTable(cornerAngles, cornerOuter, theta);
    const rRing = rOut + bankClearance + ringWidth * 0.5;
    angles.push(theta);
    innerRadii.push(rIn);
    outerRadii.push(rOut);
    ringRadii.push(rRing);
  }

  return {
    coreR,
    moatW,
    bankClearance,
    ringWidth,
    angles,
    innerRadii,
    outerRadii,
    ringRadii,
  };
}

function buildBridgeOBBs(waters: readonly StreetWaterFeature[]): BridgeOBB[] {
  const out: BridgeOBB[] = [];
  for (let wi = 0; wi < waters.length; wi += 1) {
    const bridges: readonly StreetBridgeSpec[] = waters[wi].bridges ?? [];
    for (let bi = 0; bi < bridges.length; bi += 1) {
      const br = bridges[bi];
      const halfLen = (br.length ?? Math.max(24, br.width * 4)) * 0.5;
      const halfW = br.width * 0.5;
      const cs = Math.cos(br.angle);
      const sn = Math.sin(br.angle);
      const px = -sn * halfW;
      const py = cs * halfW;
      const lx = cs * halfLen;
      const ly = sn * halfLen;
      const [bx, by] = br.position;
      const corners: Vec2[] = [
        [bx - lx - px, by - ly - py],
        [bx + lx - px, by + ly - py],
        [bx + lx + px, by + ly + py],
        [bx - lx + px, by - ly + py],
      ];
      const poly = makePolyCache(corners);
      if (!poly) continue;
      out.push({ cx: bx, cy: by, cs, sn, halfLen, halfW, poly });
    }
  }
  return out;
}

function buildLandmarkCaches(landmarks: MorphologyHookContext['landmarks']): PolyCache[] {
  const out: PolyCache[] = [];
  for (let i = 0; i < landmarks.length; i += 1) {
    const lm = landmarks[i];
    let addedForLm = false;
    const fc = makePolyCache(lm.footprint);
    if (fc) {
      out.push(fc);
      addedForLm = true;
    }
    if (lm.wings) {
      for (let wi = 0; wi < lm.wings.length; wi += 1) {
        const wc = makePolyCache(lm.wings[wi]);
        if (wc) {
          out.push(wc);
          addedForLm = true;
        }
      }
    }
    // Fallback keep-out box around landmark anchor if no valid footprint polygon was provided.
    if (!addedForLm) {
      const [lx, ly] = lm.position;
      const r = 8;
      const fb = makePolyCache([
        [lx - r, ly - r],
        [lx + r, ly - r],
        [lx + r, ly + r],
        [lx - r, ly + r],
      ]);
      if (fb) out.push(fb);
    }
  }
  return out;
}

function buildWaterCaches(waters: readonly StreetWaterFeature[]): PolyCache[] {
  const out: PolyCache[] = [];
  for (let i = 0; i < waters.length; i += 1) {
    const wc = makePolyCache(waters[i].polygon);
    if (wc) out.push(wc);
  }
  return out;
}

function buildBridgeStreetCaches(streets: readonly StreetSegment[]): SegCache[] {
  const out: SegCache[] = [];
  for (let i = 0; i < streets.length; i += 1) {
    const st = streets[i];
    if (
      st.points.length < 2 ||
      !(
        st.id.startsWith('st-bridge-') ||
        st.style === 'monumental_bridge' ||
        st.style === 'viaduct'
      )
    ) {
      continue;
    }
    const halfW = Math.max(1.2, st.width * 0.5);
    for (let j = 1; j < st.points.length; j += 1) {
      const a = st.points[j - 1];
      const b = st.points[j];
      out.push({
        ax: a[0],
        ay: a[1],
        bx: b[0],
        by: b[1],
        halfW,
        minX: Math.min(a[0], b[0]) - halfW,
        minY: Math.min(a[1], b[1]) - halfW,
        maxX: Math.max(a[0], b[0]) + halfW,
        maxY: Math.max(a[1], b[1]) + halfW,
      });
    }
  }
  return out;
}

function polyWithinDist(polyA: readonly Vec2[], polyB: PolyCache, pad: number): boolean {
  const bbA = bboxOfPts(polyA);
  if (
    bbA.maxX + pad < polyB.minX ||
    bbA.minX - pad > polyB.maxX ||
    bbA.maxY + pad < polyB.minY ||
    bbA.minY - pad > polyB.maxY
  ) {
    return false;
  }
  for (let i = 0; i < polyA.length; i += 1) {
    if (pointInOpenPolyXY(polyA[i][0], polyA[i][1], polyB.open)) return true;
  }
  for (let i = 0; i < polyB.open.length; i += 1) {
    if (pointInOpenPolyXY(polyB.open[i][0], polyB.open[i][1], polyA)) return true;
  }
  const padSq = pad <= 0 ? 1e-9 : pad * pad;
  const na = polyA.length;
  const nb = polyB.open.length;
  for (let i = 0; i < na; i += 1) {
    const a0 = polyA[i];
    const a1 = polyA[(i + 1) % na];
    for (let j = 0; j < nb; j += 1) {
      const b0 = polyB.open[j];
      const b1 = polyB.open[(j + 1) % nb];
      if (segSegDistSqXY(a0[0], a0[1], a1[0], a1[1], b0[0], b0[1], b1[0], b1[1]) < padSq) {
        return true;
      }
    }
  }
  return false;
}

function hitsBridge(
  x: number,
  y: number,
  pad: number,
  bridgeOBBs: readonly BridgeOBB[],
  bridgeSegs: readonly SegCache[],
): boolean {
  for (let i = 0; i < bridgeOBBs.length; i += 1) {
    const obb = bridgeOBBs[i];
    const dx = x - obb.cx;
    const dy = y - obb.cy;
    const along = dx * obb.cs + dy * obb.sn;
    const across = -dx * obb.sn + dy * obb.cs;
    if (Math.abs(along) <= obb.halfLen + pad && Math.abs(across) <= obb.halfW + pad) {
      return true;
    }
  }
  return hitsStreet(x, y, pad, bridgeSegs);
}

function moatStepBlocked(
  prevOut: Vec2 | null,
  prevIn: Vec2 | null,
  curOut: Vec2,
  curIn: Vec2,
  landmarks: readonly PolyCache[],
  preWaters: readonly PolyCache[],
  bridgePolys: readonly PolyCache[],
  extraWaters: readonly PolyCache[],
): boolean {
  const probe: Vec2[] =
    prevOut && prevIn ? [prevOut, curOut, curIn, prevIn] : [curIn, curOut];
  for (let i = 0; i < landmarks.length; i += 1) {
    if (polyWithinDist(probe, landmarks[i], 2.5)) return true;
  }
  for (let i = 0; i < preWaters.length; i += 1) {
    if (polyWithinDist(probe, preWaters[i], 1.8)) return true;
  }
  for (let i = 0; i < bridgePolys.length; i += 1) {
    if (polyWithinDist(probe, bridgePolys[i], 1.5)) return true;
  }
  for (let i = 0; i < extraWaters.length; i += 1) {
    if (polyWithinDist(probe, extraWaters[i], 3.0)) return true;
  }
  return false;
}

function makeRibbonWaterFeature(
  id: string,
  outerPts: readonly Vec2[],
  innerPts: readonly Vec2[],
  centerline: readonly Vec2[],
  riverWidths: readonly number[],
): StreetWaterFeature {
  const polygon: Vec2[] = [...outerPts];
  for (let i = innerPts.length - 1; i >= 0; i -= 1) {
    polygon.push(innerPts[i]);
  }
  polygon.push([outerPts[0][0], outerPts[0][1]]);
  return {
    id,
    kind: 'canal',
    polygon,
    centerline: centerline.slice(),
    riverWidths: riverWidths.slice(),
  };
}

/**
 * Builds the inner moat (`wf-jpn-moat-inner`, plus `-2`, `-3`, ... if split by
 * landmarks, pre-existing rivers, or bridges). Each arc run increases angle
 * monotonically with rOuter > rInner so every emitted polygon is strictly simple.
 */
function buildInnerMoatFeatures(
  cx: number,
  cy: number,
  profile: MoatProfile,
  bounds: MorphologyHookContext['bounds'],
  landmarks: readonly PolyCache[],
  preWaters: readonly PolyCache[],
  bridgePolys: readonly PolyCache[],
): StreetWaterFeature[] {
  const [bMinX, bMinY, bMaxX, bMaxY] = bounds;
  const startAng = EAST_GAP_HALF_RAD;
  const endAng = Math.PI * 2 - EAST_GAP_HALF_RAD;
  const steps = 36;
  const results: StreetWaterFeature[] = [];

  let outerPts: Vec2[] = [];
  let innerPts: Vec2[] = [];
  let centerline: Vec2[] = [];
  let riverWidths: number[] = [];

  const flushRun = (): void => {
    if (outerPts.length >= 4) {
      const id = results.length === 0 ? INNER_MOAT_ID : `${INNER_MOAT_ID}-${results.length + 1}`;
      results.push(makeRibbonWaterFeature(id, outerPts, innerPts, centerline, riverWidths));
    }
    outerPts = [];
    innerPts = [];
    centerline = [];
    riverWidths = [];
  };

  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const ang = startAng + (endAng - startAng) * t;
    const maxR = Math.max(
      profile.coreR * 1.02,
      distanceToBoundsAlongRay(cx, cy, ang, bMinX, bMinY, bMaxX, bMaxY) - 6,
    );
    const rIn = Math.min(sampleRadialTable(profile.angles, profile.innerRadii, ang), maxR - 3);
    const rOut = Math.min(sampleRadialTable(profile.angles, profile.outerRadii, ang), maxR);
    const safeOut = Math.max(rIn + 2.5, rOut);
    const cs = Math.cos(ang);
    const sn = Math.sin(ang);

    const curOut = roundPt([cx + cs * safeOut, cy + sn * safeOut]);
    const curIn = roundPt([cx + cs * rIn, cy + sn * rIn]);
    const prevOut = outerPts.length > 0 ? outerPts[outerPts.length - 1] : null;
    const prevIn = innerPts.length > 0 ? innerPts[innerPts.length - 1] : null;

    if (
      moatStepBlocked(prevOut, prevIn, curOut, curIn, landmarks, preWaters, bridgePolys, [])
    ) {
      flushRun();
      // Only start a new run at curOut/curIn if the strip itself is clear of obstacles.
      if (
        prevOut !== null &&
        !moatStepBlocked(null, null, curOut, curIn, landmarks, preWaters, bridgePolys, [])
      ) {
        outerPts.push(curOut);
        innerPts.push(curIn);
        centerline.push(roundPt([cx + cs * ((rIn + safeOut) * 0.5), cy + sn * ((rIn + safeOut) * 0.5)]));
        riverWidths.push(r2(safeOut - rIn));
      }
      continue;
    }

    outerPts.push(curOut);
    innerPts.push(curIn);
    centerline.push(roundPt([cx + cs * ((rIn + safeOut) * 0.5), cy + sn * ((rIn + safeOut) * 0.5)]));
    riverWidths.push(r2(safeOut - rIn));
  }

  flushRun();
  return results;
}

/**
 * Builds the `の`-shaped spiral outer moat arm (`wf-jpn-moat-spiral`) outside
 * `st-jpn-uchibori-ring`, trying 6 starting phase offsets and keeping the
 * longest obstacle-free contiguous arc run avoiding landmarks, pre-existing
 * water, bridges, and the inner moat.
 */
function buildSpiralMoatFeature(
  cx: number,
  cy: number,
  profile: MoatProfile,
  bounds: MorphologyHookContext['bounds'],
  isKyoto: boolean,
  landmarks: readonly PolyCache[],
  preWaters: readonly PolyCache[],
  bridgePolys: readonly PolyCache[],
  innerMoatCaches: readonly PolyCache[],
): StreetWaterFeature | null {
  const baseStartAng = isKyoto ? -0.22 * Math.PI : -0.36 * Math.PI;
  const baseEndAng = isKyoto ? 0.58 * Math.PI : 0.86 * Math.PI;
  const steps = isKyoto ? 20 : 28;
  const outerGapBase = clamp(profile.moatW * 0.72, 6.2, 16);
  const expandBase = clamp(profile.coreR * (isKyoto ? 0.22 : 0.36), 12, 52);
  const spiralWBase = clamp(profile.moatW * (isKyoto ? 0.62 : 0.78), 4.0, 16);
  const phaseOffsets = [
    0,
    Math.PI / 3,
    -Math.PI / 3,
    (2 * Math.PI) / 3,
    -(2 * Math.PI) / 3,
    Math.PI,
  ];
  const [bMinX, bMinY, bMaxX, bMaxY] = bounds;

  let bestCount = 0;
  let bestRun: {
    outerPts: Vec2[];
    innerPts: Vec2[];
    centerline: Vec2[];
    riverWidths: number[];
  } | null = null;

  for (let pi = 0; pi < phaseOffsets.length; pi += 1) {
    const startAng = baseStartAng + phaseOffsets[pi];
    const endAng = baseEndAng + phaseOffsets[pi];
    let outerPts: Vec2[] = [];
    let innerPts: Vec2[] = [];
    let centerline: Vec2[] = [];
    let riverWidths: number[] = [];

    const considerRun = (): void => {
      if (outerPts.length >= 4 && outerPts.length > bestCount) {
        bestCount = outerPts.length;
        bestRun = {
          outerPts: outerPts.slice(),
          innerPts: innerPts.slice(),
          centerline: centerline.slice(),
          riverWidths: riverWidths.slice(),
        };
      }
      outerPts = [];
      innerPts = [];
      centerline = [];
      riverWidths = [];
    };

    for (let i = 0; i <= steps; i += 1) {
      const t = i / steps;
      const ang = startAng + (endAng - startAng) * t;
      const rRing = sampleRadialTable(profile.angles, profile.ringRadii, ang);
      const minInnerR = rRing + profile.ringWidth * 0.5 + 5.5;
      const boundR =
        distanceToBoundsAlongRay(cx, cy, ang, bMinX, bMinY, bMaxX, bMaxY) - 8;

      if (boundR < minInnerR + 3.0) {
        considerRun();
        continue;
      }

      const wantedInner = rRing + profile.ringWidth * 0.5 + outerGapBase + t * expandBase;
      const maxAllowedInner = boundR - Math.max(3.2, spiralWBase * 0.65);
      const rIn = clamp(wantedInner, minInnerR, Math.max(minInnerR, maxAllowedInner));
      const taper = 1.0 - 0.18 * Math.pow(t, 2);
      const rOut = Math.min(boundR, rIn + spiralWBase * taper);
      if (rOut - rIn < 2.6) {
        considerRun();
        continue;
      }

      const cs = Math.cos(ang);
      const sn = Math.sin(ang);
      const curOut = roundPt([cx + cs * rOut, cy + sn * rOut]);
      const curIn = roundPt([cx + cs * rIn, cy + sn * rIn]);
      const prevOut = outerPts.length > 0 ? outerPts[outerPts.length - 1] : null;
      const prevIn = innerPts.length > 0 ? innerPts[innerPts.length - 1] : null;

      if (
        moatStepBlocked(
          prevOut,
          prevIn,
          curOut,
          curIn,
          landmarks,
          preWaters,
          bridgePolys,
          innerMoatCaches,
        )
      ) {
        considerRun();
        if (
          prevOut !== null &&
          !moatStepBlocked(
            null,
            null,
            curOut,
            curIn,
            landmarks,
            preWaters,
            bridgePolys,
            innerMoatCaches,
          )
        ) {
          outerPts.push(curOut);
          innerPts.push(curIn);
          centerline.push(roundPt([cx + cs * ((rIn + rOut) * 0.5), cy + sn * ((rIn + rOut) * 0.5)]));
          riverWidths.push(r2(rOut - rIn));
        }
        continue;
      }

      outerPts.push(curOut);
      innerPts.push(curIn);
      centerline.push(roundPt([cx + cs * ((rIn + rOut) * 0.5), cy + sn * ((rIn + rOut) * 0.5)]));
      riverWidths.push(r2(rOut - rIn));
    }

    considerRun();
    // If canonical phase 0 achieved a strong unobstructed run, prefer it immediately.
    if (pi === 0 && bestCount >= Math.floor(steps * 0.8)) {
      break;
    }
  }

  if (!bestRun) return null;
  const chosen: {
    outerPts: Vec2[];
    innerPts: Vec2[];
    centerline: Vec2[];
    riverWidths: number[];
  } = bestRun;
  return makeRibbonWaterFeature(
    SPIRAL_MOAT_ID,
    chosen.outerPts,
    chosen.innerPts,
    chosen.centerline,
    chosen.riverWidths,
  );
}

function isProtectedGroundExempt(st: StreetSegment): boolean {
  if (!st.points || st.points.length < 2) return true;
  if (st.kind === 'rail') return true;
  const id = st.id;
  return (
    id.startsWith('st-jpn-') ||
    id.startsWith('st-rail-') ||
    id.startsWith('st-runway-') ||
    id.startsWith('st-taxiway-')
  );
}

function streetPenetratesCoreOrMoat(
  pts: readonly Vec2[],
  cx: number,
  cy: number,
  profile: MoatProfile,
  step: number,
): boolean {
  const clearR = profile.coreR * CORE_CLEARANCE_RATIO;
  const clearRSq = clearR * clearR;

  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1];
    const b = pts[i];
    const segLen = dist(a, b);
    const subs = Math.max(1, Math.ceil(segLen / step));
    for (let s = 0; s <= subs; s += 1) {
      const t = s / subs;
      const x = a[0] + (b[0] - a[0]) * t;
      const y = a[1] + (b[1] - a[1]) * t;
      const dx = x - cx;
      const dy = y - cy;
      const dSq = dx * dx + dy * dy;
      if (dSq < clearRSq) return true;
      const ang = Math.atan2(dy, dx);
      if (Math.abs(shortestSignedAngle(ang, 0)) > EAST_GAP_HALF_RAD * 0.9) {
        const rIn = sampleRadialTable(profile.angles, profile.innerRadii, ang) - 0.8;
        const rOut = sampleRadialTable(profile.angles, profile.outerRadii, ang) + 0.8;
        const d = Math.sqrt(dSq);
        if (d >= rIn && d <= rOut) return true;
      }
    }
  }
  return false;
}

/**
 * Clips ground streets penetrating the empty-center clearance ring or inner moat
 * cleanly at the outer bank of `wf-jpn-moat-inner`, preventing Baroque starbursts
 * from piercing the imperial pine forest core.
 */
function clipCorePenetratingStreets(
  ctx: MorphologyHookContext,
  profile: MoatProfile,
): void {
  const { cx, cy } = ctx;
  const step = clamp(profile.coreR * 0.04, 1.5, 4.0);
  const clipMargin = Math.max(1.2, profile.bankClearance * 0.35);
  const nextStreets: StreetSegment[] = [];

  for (let i = 0; i < ctx.streets.length; i += 1) {
    const st = ctx.streets[i];
    if (isProtectedGroundExempt(st)) {
      nextStreets.push(st);
      continue;
    }

    if (!streetPenetratesCoreOrMoat(st.points, cx, cy, profile, step)) {
      nextStreets.push(st);
      continue;
    }

    const runs = splitPolylineByPredicate(
      st.points,
      (x, y) => {
        const dx = x - cx;
        const dy = y - cy;
        const ang = Math.atan2(dy, dx);
        const rOuter = sampleRadialTable(profile.angles, profile.outerRadii, ang);
        const minKeepR = Math.max(profile.coreR * CORE_CLEARANCE_RATIO, rOuter + clipMargin);
        return Math.hypot(dx, dy) >= minKeepR;
      },
      step,
    );

    let kept = 0;
    for (let r = 0; r < runs.length; r += 1) {
      const pts = runs[r];
      if (pts.length < 2 || polylineLength(pts) < MIN_CLIPPED_STREET_LEN) continue;
      const clippedSeg: StreetSegment = {
        ...st,
        id: kept === 0 ? st.id : `${st.id}-jpn-cut-${kept}`,
        points: pts,
      };
      delete clippedSeg.treeAllee;
      nextStreets.push(clippedSeg);
      kept += 1;
    }
  }

  ctx.streets.splice(0, ctx.streets.length, ...nextStreets);
}

function buildRingArterials(
  cx: number,
  cy: number,
  profile: MoatProfile,
  bounds: MorphologyHookContext['bounds'],
  allWaterCaches: readonly PolyCache[],
  bridgeOBBs: readonly BridgeOBB[],
  bridgeSegs: readonly SegCache[],
): StreetSegment[] {
  const [bMinX, bMinY, bMaxX, bMaxY] = bounds;
  const pts: Vec2[] = [];
  for (let i = 0; i < profile.angles.length; i += 1) {
    const ang = profile.angles[i];
    const maxR = Math.max(
      profile.coreR + profile.moatW + 2,
      distanceToBoundsAlongRay(cx, cy, ang, bMinX, bMinY, bMaxX, bMaxY) -
        profile.ringWidth * 0.5 -
        2,
    );
    const r = Math.min(profile.ringRadii[i], maxR);
    pts.push(roundPt([cx + Math.cos(ang) * r, cy + Math.sin(ang) * r]));
  }
  if (pts.length > 0) {
    pts.push([pts[0][0], pts[0][1]]);
  }

  const waterMargin = profile.ringWidth * 0.5 + 3.2;
  const bridgeMargin = profile.ringWidth * 0.5 + 2.5;
  const isDry = (x: number, y: number): boolean =>
    !hitsWater(x, y, waterMargin, allWaterCaches) &&
    !hitsBridge(x, y, bridgeMargin, bridgeOBBs, bridgeSegs);

  let allDry = pts.length >= 3;
  for (let i = 1; i < pts.length && allDry; i += 1) {
    const a = pts[i - 1];
    const b = pts[i];
    const subs = Math.max(1, Math.ceil(dist(a, b) / 3.0));
    for (let s = 0; s <= subs; s += 1) {
      const t = s / subs;
      if (!isDry(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)) {
        allDry = false;
        break;
      }
    }
  }

  if (allDry) {
    return [
      {
        id: RING_STREET_ID,
        kind: 'arterial',
        points: pts,
        width: r2(profile.ringWidth),
        name: 'Uchibori-dori',
        isLandmarkStreet: true,
        style: 'grand_avenue',
        treeAllee: true,
      },
    ];
  }

  const runs = splitPolylineByPredicate(pts, isDry, 2.5);
  const out: StreetSegment[] = [];
  for (let i = 0; i < runs.length; i += 1) {
    const run = runs[i];
    if (run.length < 2 || polylineLength(run) < 12) continue;
    const id = out.length === 0 ? RING_STREET_ID : `${RING_STREET_ID}-${out.length + 1}`;
    out.push({
      id,
      kind: 'arterial',
      points: run,
      width: r2(profile.ringWidth),
      name: 'Uchibori-dori',
      isLandmarkStreet: true,
      style: 'grand_avenue',
      treeAllee: true,
    });
  }
  return out;
}

/**
 * Single orthogonal East stone-gate approach (`st-jpn-otemon-east`) crossing
 * through the dry East gap of `wf-jpn-moat-inner` to the Kokyo Gaien forecourt edge.
 * Skipped if any sample intersects water or a bridge deck.
 */
function buildEastOtemonApproach(
  cx: number,
  cy: number,
  profile: MoatProfile,
  bounds: MorphologyHookContext['bounds'],
  allWaterCaches: readonly PolyCache[],
  bridgeOBBs: readonly BridgeOBB[],
  bridgeSegs: readonly SegCache[],
): StreetSegment | null {
  const [bMinX, bMinY, bMaxX, bMaxY] = bounds;
  const rInnerEast = sampleRadialTable(profile.angles, profile.innerRadii, 0);
  const rRingEast = sampleRadialTable(profile.angles, profile.ringRadii, 0);
  const maxEastR = Math.max(
    rInnerEast,
    distanceToBoundsAlongRay(cx, cy, 0, bMinX, bMinY, bMaxX, bMaxY) - 2,
  );
  const startX = Math.max(cx + profile.coreR * 0.965, cx + rInnerEast * 0.985);
  const endX = cx + Math.min(rRingEast, maxEastR);
  if (endX - startX < 3) return null;

  const subs = Math.max(2, Math.ceil((endX - startX) / 2.0));
  for (let s = 0; s <= subs; s += 1) {
    const x = startX + ((endX - startX) * s) / subs;
    if (
      hitsWater(x, cy, 0.8, allWaterCaches) ||
      hitsBridge(x, cy, 0.8, bridgeOBBs, bridgeSegs)
    ) {
      return null;
    }
  }

  return {
    id: OTEMON_EAST_STREET_ID,
    kind: 'arterial',
    points: [roundPt([startX, cy]), roundPt([endX, cy])],
    width: r2(clamp(profile.ringWidth * 0.85, 3.8, 8.5)),
    name: 'Otemon Approach',
    isLandmarkStreet: true,
    style: 'grand_avenue',
    treeAllee: false,
  };
}

/**
 * Clears `treeAllee` on any street that is elevated/bridge/rail or whose dense
 * centerline or bilateral avenue-tree offset (`width * 0.5 + 2.3`) touches any
 * water polygon or bridge deck.
 */
function sanitizeTreeAllees(
  streets: StreetSegment[],
  allWaterCaches: readonly PolyCache[],
  bridgeOBBs: readonly BridgeOBB[],
  bridgeSegs: readonly SegCache[],
): void {
  const step = 3.5;
  for (let i = 0; i < streets.length; i += 1) {
    const st = streets[i];
    if (!st.treeAllee) continue;
    if (
      st.elevated === true ||
      st.id.startsWith('st-bridge-') ||
      st.style === 'monumental_bridge' ||
      st.style === 'viaduct' ||
      st.kind === 'rail' ||
      st.points.length < 2
    ) {
      st.treeAllee = false;
      continue;
    }

    const offset = st.width * 0.5 + 2.3;
    let wet = false;
    for (let j = 1; j < st.points.length && !wet; j += 1) {
      const a = st.points[j - 1];
      const b = st.points[j];
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const segLen = Math.hypot(dx, dy);
      if (segLen < 1e-6) continue;
      const nx = -dy / segLen;
      const ny = dx / segLen;
      const subs = Math.max(2, Math.ceil(segLen / step));
      for (let s = 0; s <= subs; s += 1) {
        const t = s / subs;
        const x = a[0] + dx * t;
        const y = a[1] + dy * t;
        if (
          hitsWater(x, y, 0.2, allWaterCaches) ||
          hitsBridge(x, y, 0.2, bridgeOBBs, bridgeSegs) ||
          hitsWater(x + nx * offset, y + ny * offset, 0.05, allWaterCaches) ||
          hitsWater(x - nx * offset, y - ny * offset, 0.05, allWaterCaches) ||
          hitsBridge(x + nx * offset, y + ny * offset, 0.05, bridgeOBBs, bridgeSegs) ||
          hitsBridge(x - nx * offset, y - ny * offset, 0.05, bridgeOBBs, bridgeSegs)
        ) {
          wet = true;
          break;
        }
      }
    }
    if (wet) {
      st.treeAllee = false;
    }
  }
}

function buildStreetSegCaches(streets: readonly StreetSegment[]): SegCache[] {
  const out: SegCache[] = [];
  for (let i = 0; i < streets.length; i += 1) {
    const st = streets[i];
    if (st.elevated || st.points.length < 2) continue;
    const halfW = Math.max(1.2, st.width * 0.5);
    for (let j = 1; j < st.points.length; j += 1) {
      const a = st.points[j - 1];
      const b = st.points[j];
      out.push({
        ax: a[0],
        ay: a[1],
        bx: b[0],
        by: b[1],
        halfW,
        minX: Math.min(a[0], b[0]) - halfW,
        minY: Math.min(a[1], b[1]) - halfW,
        maxX: Math.max(a[0], b[0]) + halfW,
        maxY: Math.max(a[1], b[1]) + halfW,
      });
    }
  }
  return out;
}

function hitsWater(x: number, y: number, pad: number, waters: readonly PolyCache[]): boolean {
  for (let i = 0; i < waters.length; i += 1) {
    const w = waters[i];
    if (x < w.minX - pad || x > w.maxX + pad || y < w.minY - pad || y > w.maxY + pad) continue;
    if (pointInOpenPolyXY(x, y, w.open)) return true;
    if (pad > 0 && minDistToOpenRing(x, y, w.open) < pad) return true;
  }
  return false;
}

function hitsLandmark(x: number, y: number, pad: number, landmarks: readonly PolyCache[]): boolean {
  for (let i = 0; i < landmarks.length; i += 1) {
    const lm = landmarks[i];
    if (x < lm.minX - pad || x > lm.maxX + pad || y < lm.minY - pad || y > lm.maxY + pad) continue;
    if (pointInOpenPolyXY(x, y, lm.open)) return true;
    if (pad > 0 && minDistToOpenRing(x, y, lm.open) < pad) return true;
  }
  return false;
}

function hitsStreet(x: number, y: number, pad: number, segs: readonly SegCache[]): boolean {
  for (let i = 0; i < segs.length; i += 1) {
    const s = segs[i];
    const m = s.halfW + pad;
    if (x < s.minX - pad || x > s.maxX + pad || y < s.minY - pad || y > s.maxY + pad) continue;
    if (pointToSegDistSq(x, y, s.ax, s.ay, s.bx, s.by) < m * m) return true;
  }
  return false;
}

function hitsExistingTree(
  x: number,
  y: number,
  r: number,
  trees: readonly StreetTreeDot[],
  minGap: number,
): boolean {
  for (let i = 0; i < trees.length; i += 1) {
    const t = trees[i];
    const lim = t.radius + r + minGap;
    const dx = x - t.position[0];
    const dy = y - t.position[1];
    if (dx * dx + dy * dy < lim * lim) return true;
  }
  return false;
}

function scatterChinjuAndFoothillTrees(
  ctx: MorphologyHookContext,
  profile: MoatProfile,
  rng: ReturnType<MorphologyHookContext['rng']['fork']>,
  isKyoto: boolean,
): void {
  const { cx, cy, rx, ry, bounds } = ctx;
  const [bMinX, bMinY, bMaxX, bMaxY] = bounds;
  const waterCaches: PolyCache[] = [];
  for (let i = 0; i < ctx.waterFeatures.length; i += 1) {
    const wc = makePolyCache(ctx.waterFeatures[i].polygon);
    if (wc) waterCaches.push(wc);
  }
  const landmarkCaches: PolyCache[] = [];
  for (let i = 0; i < ctx.landmarks.length; i += 1) {
    const lm = ctx.landmarks[i];
    const lc = makePolyCache(lm.footprint);
    if (lc) landmarkCaches.push(lc);
    if (lm.wings) {
      for (let wi = 0; wi < lm.wings.length; wi += 1) {
        const wc = makePolyCache(lm.wings[wi]);
        if (wc) landmarkCaches.push(wc);
      }
    }
  }
  const streetSegs = buildStreetSegCaches(ctx.streets);

  let added = 0;
  let coreAdded = 0;
  const coreAttempts = 420;
  for (let attempt = 0; attempt < coreAttempts && coreAdded < MAX_CORE_PINES && added < MAX_TOTAL_ADDED_TREES; attempt += 1) {
    const ang = rng.range(0, Math.PI * 2);
    const rMax = sampleRadialTable(profile.angles, profile.innerRadii, ang) - 5.5;
    if (rMax <= 10) continue;
    const rad = Math.sqrt(rng.next()) * rMax;

    // Leave the eastern Kokyo Gaien gravel forecourt crisp and treeless.
    if (Math.abs(shortestSignedAngle(ang, 0)) <= EAST_FORECOURT_HALF_RAD && rad > profile.coreR * 0.48) {
      continue;
    }

    const x = cx + Math.cos(ang) * rad;
    const y = cy + Math.sin(ang) * rad;
    const r = r2(rng.range(2.2, 4.0));

    if (
      x < bMinX + r + 2 ||
      x > bMaxX - r - 2 ||
      y < bMinY + r + 2 ||
      y > bMaxY - r - 2
    ) {
      continue;
    }
    if (hitsWater(x, y, r + 1.8, waterCaches)) continue;
    if (hitsLandmark(x, y, r + 3.0, landmarkCaches)) continue;
    if (hitsStreet(x, y, r + 1.6, streetSegs)) continue;
    if (hitsExistingTree(x, y, r, ctx.trees, 1.4)) continue;

    const clusterIdx = coreAdded % 4;
    ctx.trees.push({
      position: roundPt([x, y]),
      radius: r,
      kind: 'park',
      clusterId: `jpn-chinju-pine-${clusterIdx}`,
    });
    coreAdded += 1;
    added += 1;
  }

  if (!isKyoto) return;

  // Kyoto basin foothills: North, East, and West outer rims (keep South plain open).
  const remaining = MAX_TOTAL_ADDED_TREES - added;
  const maxFoothill = Math.min(20, remaining);
  let foothillAdded = 0;
  const baseOuter = Math.max(rx, ry);
  const sectors: Array<{ minA: number; maxA: number; clusterId: string }> = [
    { minA: -Math.PI * 0.85, maxA: -Math.PI * 0.15, clusterId: 'jpn-kyoto-foothill-n' },
    { minA: -Math.PI * 0.18, maxA: Math.PI * 0.18, clusterId: 'jpn-kyoto-foothill-e' },
    { minA: Math.PI * 0.82, maxA: Math.PI * 1.18, clusterId: 'jpn-kyoto-foothill-w' },
  ];

  for (let attempt = 0; attempt < 260 && foothillAdded < maxFoothill; attempt += 1) {
    const sector = sectors[attempt % sectors.length];
    const ang = rng.range(sector.minA, sector.maxA);
    const minBandR = Math.max(
      sampleRadialTable(profile.angles, profile.ringRadii, ang) + profile.ringWidth + 10,
      baseOuter * 0.72,
    );
    const boundR = distanceToBoundsAlongRay(cx, cy, ang, bMinX, bMinY, bMaxX, bMaxY) - 6;
    const maxBandR = Math.min(boundR, baseOuter * 1.06);
    if (maxBandR <= minBandR + 3) continue;

    const rad = rng.range(minBandR, maxBandR);
    const x = cx + Math.cos(ang) * rad;
    const y = cy + Math.sin(ang) * rad;
    const r = r2(rng.range(2.6, 4.6));

    if (
      x < bMinX + r + 2 ||
      x > bMaxX - r - 2 ||
      y < bMinY + r + 2 ||
      y > bMaxY - r - 2
    ) {
      continue;
    }
    if (hitsWater(x, y, r + 2.2, waterCaches)) continue;
    if (hitsLandmark(x, y, r + 3.5, landmarkCaches)) continue;
    if (hitsStreet(x, y, r + 2.0, streetSegs)) continue;
    if (hitsExistingTree(x, y, r, ctx.trees, 2.0)) continue;

    ctx.trees.push({
      position: roundPt([x, y]),
      radius: r,
      kind: 'grove',
      clusterId: sector.clusterId,
    });
    foothillAdded += 1;
    added += 1;
  }
}

export function applyJapanMacro(ctx: MorphologyHookContext): void {
  // Strict idempotency guard: if inner moat already exists, leave all state untouched.
  if (ctx.waterFeatures.some((wf) => wf.id === INNER_MOAT_ID)) {
    return;
  }

  const rng = ctx.rng.fork('japan-macro');
  const isKyoto = ctx.subtype === 'kyoto_basin';
  const mpu = Math.max(0.2, ctx.metersPerUnit || 1);
  const coreR = clamp(Math.min(ctx.rx, ctx.ry) * 0.46, 65, 200);
  const moatW = clamp(rng.range(14, 22) / mpu, 4.5, Math.max(6, coreR * 0.24));
  const ringWidth = clamp(11 / mpu, 4.2, 10.5);
  // Keep inner avenue-tree crowns (~width*0.5 + 2.3 + canopy r) fully dry on the embankment.
  const bankClearance = clamp(moatW * 0.6, 6.8, 11.5);

  const phase = rng.range(0, Math.PI * 2);
  const jitter: number[] = [];
  for (let i = 0; i < 12; i += 1) {
    jitter.push(rng.range(-1, 1));
  }

  const profile = buildMoatProfile(coreR, moatW, ringWidth, bankClearance, isKyoto, phase, jitter);

  // Snapshot pre-existing obstacles BEFORE inserting moats or clipping streets.
  const landmarkCaches = buildLandmarkCaches(ctx.landmarks);
  const preWaterCaches = buildWaterCaches(ctx.waterFeatures);
  const bridgeOBBs = buildBridgeOBBs(ctx.waterFeatures);
  const bridgePolys = bridgeOBBs.map((b) => b.poly);
  const bridgeSegs = buildBridgeStreetCaches(ctx.streets);

  // 1. Clip existing ground streets entering empty-center clearance / inner moat.
  clipCorePenetratingStreets(ctx, profile);

  // 2. Add inner polygonal moat (`wf-jpn-moat-inner*`) and outer `の`-spiral arm (`wf-jpn-moat-spiral`).
  const innerMoats = buildInnerMoatFeatures(
    ctx.cx,
    ctx.cy,
    profile,
    ctx.bounds,
    landmarkCaches,
    preWaterCaches,
    bridgePolys,
  );
  for (let i = 0; i < innerMoats.length; i += 1) {
    ctx.waterFeatures.push(innerMoats[i]);
  }
  const innerMoatCaches = buildWaterCaches(innerMoats);

  const spiralMoat = buildSpiralMoatFeature(
    ctx.cx,
    ctx.cy,
    profile,
    ctx.bounds,
    isKyoto,
    landmarkCaches,
    preWaterCaches,
    bridgePolys,
    innerMoatCaches,
  );
  if (spiralMoat) {
    ctx.waterFeatures.push(spiralMoat);
  }

  const allWaterCaches = buildWaterCaches(ctx.waterFeatures);

  // 3. Add Uchibori-dori tree-lined boulevard (split to dry-land arcs) and dry East Otemon approach.
  if (!ctx.streets.some((st) => st.id === RING_STREET_ID)) {
    const ringSegs = buildRingArterials(
      ctx.cx,
      ctx.cy,
      profile,
      ctx.bounds,
      allWaterCaches,
      bridgeOBBs,
      bridgeSegs,
    );
    for (let i = 0; i < ringSegs.length; i += 1) {
      ctx.streets.push(ringSegs[i]);
    }
  }
  if (!ctx.streets.some((st) => st.id === OTEMON_EAST_STREET_ID)) {
    const otemon = buildEastOtemonApproach(
      ctx.cx,
      ctx.cy,
      profile,
      ctx.bounds,
      allWaterCaches,
      bridgeOBBs,
      bridgeSegs,
    );
    if (otemon) {
      ctx.streets.push(otemon);
    }
  }

  // Ensure no street (pre-existing or generated) keeps treeAllee across water or bridges.
  sanitizeTreeAllees(ctx.streets, allWaterCaches, bridgeOBBs, bridgeSegs);

  // 4. Populate chinju-no-mori pines inside empty-center core (and Kyoto foothill groves).
  scatterChinjuAndFoothillTrees(ctx, profile, rng, isKyoto);
}
