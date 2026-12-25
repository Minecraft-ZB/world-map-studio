/**
 * World Map Studio — City Street Layout — Articulated 16-Category RPG Composite Landmark Plans (Canvas + SVG Shared)
 *
 * Pure TypeScript, zero React dependencies.
 */

import type { RenderedCityLandmark, ThemeTokens, Vec2 } from '../../../schema';
import { safeColor, type LandmarkVisualStyle, type StreetLayoutPalette } from '../palette';
import { computePolygonCentroid, findLongestEdgeAngle } from '../sharedGeometry';
import {
  clampPointInsideRing,
  clampSegmentEndpointsInsideRing,
  cleanOpenRing,
  pointInRing,
} from './ringMath';

export interface LandmarkPrecinctDetails {
  /** Compact paved stone terrace apron wrapping footprint + courtyard (rendered in Pass 2 beneath streets/walls/roofs!). */
  terracePoly: Vec2[];
  /** Ashlar/flagstone grid or radial stone paving lines clipped inside `terracePoly`. */
  terracePavingLines: Array<[Vec2, Vec2]>;
  /** Low stone terrace perimeter walls (leaving an open front gateway). */
  terraceWallSegments: Vec2[][];
  /** Twin square stone gate piers flanking the terrace front gateway. */
  terraceGatePiers: Vec2[][];
  /** Flagstone grid or radial courtyard stone paving lines clipped inside `lm.courtyard` (or `terracePoly` fallback). */
  pavingLines: Array<[Vec2, Vec2]>;
  /** Low stone precinct enclosure wall segments (leaving an open front entrance gateway). */
  wallSegments: Vec2[][];
  /** Square stone gate piers flanking the precinct front gateway. */
  gatePiers: Vec2[][];
  /** Crisp front entrance stair treads ascending from the forecourt toward the main landmark. */
  stairLines: Array<[Vec2, Vec2]>;
  /** Forecourt focal fountain basin / monument plinth circle (if space permits). */
  fountain: { pos: Vec2; r: number; isWater: boolean } | null;
  /** Miniature forecourt market stalls (for market / harbor / inn / tavern precincts). */
  stalls: Array<{ poly: Vec2[]; colorIdx: number }>;
  /** Small sculpted courtyard trees tucked cleanly in terrace corners outside the footprint. */
  trees: Array<{ pos: Vec2; r: number }>;
}

/**
 * Computes rich cartographic detailing for EVERY landmark's stone precinct:
 * 1. Compact ground stone terrace apron (`terracePoly`) wrapping `lm.footprint` + `lm.courtyard` + `lm.wings`
 *    to eliminate bare beige paper halos (rendered beneath streets/walls/neighboring roofs in Pass 2).
 * 2. Inner courtyard ashlar/radial paving, low stone perimeter walls with open front gateway & twin gate piers,
 *    ceremonial front entrance stairs, fountain/statue/market-stall accents, and corner courtyard trees.
 * Shared 1:1 between Canvas 2D and True-Vector SVG!
 */
export function buildLandmarkPrecinctDetails(
  lm: RenderedCityLandmark,
  unitScale = 1,
): LandmarkPrecinctDetails | null {
  if (lm.footprint.length < 3) return null;
  const fp = cleanOpenRing(lm.footprint);
  if (fp.length < 3) return null;
  const hasExplicitCourt = Boolean(lm.courtyard && lm.courtyard.length >= 3);
  const explicitCourt = hasExplicitCourt ? cleanOpenRing(lm.courtyard!) : [];
  const safeScale = Math.max(0.36, Math.min(1.25, unitScale));
  const [fcx, fcy] = computePolygonCentroid(fp);
  const angle = findLongestEdgeAngle(explicitCourt.length >= 3 ? explicitCourt : fp);
  const cosA = Math.cos(angle);
  const sinA = Math.sin(angle);

  // Compute unified local extents across footprint, wings & optional courtyard
  const toLocal = (pt: Vec2): [number, number] => {
    const dx = pt[0] - fcx;
    const dy = pt[1] - fcy;
    return [dx * cosA + dy * sinA, -dx * sinA + dy * cosA];
  };
  const toWorld = (u: number, v: number): Vec2 => [
    fcx + u * cosA - v * sinA,
    fcy + u * sinA + v * cosA,
  ];

  let fMinU = Infinity;
  let fMaxU = -Infinity;
  let fMinV = Infinity;
  let fMaxV = -Infinity;
  for (let i = 0; i < fp.length; i += 1) {
    const [u, v] = toLocal(fp[i]);
    if (u < fMinU) fMinU = u;
    if (u > fMaxU) fMaxU = u;
    if (v < fMinV) fMinV = v;
    if (v > fMaxV) fMaxV = v;
  }

  let envMinU = fMinU;
  let envMaxU = fMaxU;
  let envMinV = fMinV;
  let envMaxV = fMaxV;
  if (lm.wings && lm.wings.length > 0) {
    for (let wi = 0; wi < lm.wings.length; wi += 1) {
      const wRing = cleanOpenRing(lm.wings[wi]);
      for (let k = 0; k < wRing.length; k += 1) {
        const [u, v] = toLocal(wRing[k]);
        if (u < envMinU) envMinU = u;
        if (u > envMaxU) envMaxU = u;
        if (v < envMinV) envMinV = v;
        if (v > envMaxV) envMaxV = v;
      }
    }
  }
  if (explicitCourt.length >= 3) {
    for (let i = 0; i < explicitCourt.length; i += 1) {
      const [u, v] = toLocal(explicitCourt[i]);
      if (u < envMinU) envMinU = u;
      if (u > envMaxU) envMaxU = u;
      if (v < envMinV) envMinV = v;
      if (v > envMaxV) envMaxV = v;
    }
  }

  // Always expand a compact stone terrace apron (~2.8–4.4u) around the landmark footprint so
  // the 3.5u building setback reads as warm paved limestone precinct — ZERO bare beige paper halo!
  const apronSide = Math.max(2.8, Math.min(4.8, (lm.size === 'monumental' ? 4.4 : lm.size === 'large' ? 3.8 : 3.2) * Math.max(0.85, safeScale)));
  const apronFront = Math.max(3.6, apronSide * 1.28);
  const tMinU = Math.min(envMinU - 0.5, fMinU - apronSide);
  const tMaxU = Math.max(envMaxU + 0.5, fMaxU + apronSide);
  const tMinV = Math.min(envMinV - 0.5, fMinV - apronSide);
  const tMaxV = Math.max(envMaxV + 0.5, fMaxV + apronFront);
  const terracePoly: Vec2[] = [
    toWorld(tMinU, tMinV),
    toWorld(tMaxU, tMinV),
    toWorld(tMaxU, tMaxV),
    toWorld(tMinU, tMaxV),
  ];

  // Primary courtyard ring used for inner courtyard detailing (or terracePoly when no explicit courtyard)
  const court = explicitCourt.length >= 3 ? explicitCourt : terracePoly;
  const [ccx, ccy] = computePolygonCentroid(court);
  const toW = (u: number, v: number): Vec2 => [
    ccx + u * cosA - v * sinA,
    ccy + u * sinA + v * cosA,
  ];

  let cMinU = Infinity;
  let cMaxU = -Infinity;
  let cMinV = Infinity;
  let cMaxV = -Infinity;
  for (let i = 0; i < court.length; i += 1) {
    const dx = court[i][0] - ccx;
    const dy = court[i][1] - ccy;
    const u = dx * cosA + dy * sinA;
    const v = -dx * sinA + dy * cosA;
    if (u < cMinU) cMinU = u;
    if (u > cMaxU) cMaxU = u;
    if (v < cMinV) cMinV = v;
    if (v > cMaxV) cMaxV = v;
  }

  let fpCMinU = Infinity;
  let fpCMaxU = -Infinity;
  let fpCMinV = Infinity;
  let fpCMaxV = -Infinity;
  for (let i = 0; i < fp.length; i += 1) {
    const dx = fp[i][0] - ccx;
    const dy = fp[i][1] - ccy;
    const u = dx * cosA + dy * sinA;
    const v = -dx * sinA + dy * cosA;
    if (u < fpCMinU) fpCMinU = u;
    if (u > fpCMaxU) fpCMaxU = u;
    if (v < fpCMinV) fpCMinV = v;
    if (v > fpCMaxV) fpCMaxV = v;
  }

  const cW = cMaxU - cMinU;
  const cH = cMaxV - cMinV;
  if (cW < 2.0 || cH < 2.0) return null;

  // Determine which edge of `court` has the deepest forecourt plaza (street-facing side!)
  const gapPosV = cMaxV - fpCMaxV;
  const gapNegV = fpCMinV - cMinV;
  const gapPosU = cMaxU - fpCMaxU;
  const gapNegU = fpCMinU - cMinU;
  type SideKey = 'posV' | 'negV' | 'posU' | 'negU';
  let frontSide: SideKey = 'posV';
  let frontGap = gapPosV;
  if (gapNegV > frontGap) {
    frontGap = gapNegV;
    frontSide = 'negV';
  }
  if (gapPosU > frontGap) {
    frontGap = gapPosU;
    frontSide = 'posU';
  }
  if (gapNegU > frontGap) {
    frontGap = gapNegU;
    frontSide = 'negU';
  }

  const isRadial =
    lm.category === 'cathedral' ||
    lm.category === 'palace' ||
    lm.category === 'alchemy_guild' ||
    lm.category === 'academy' ||
    /圆形|圆顶|拍卖|剧场|钟楼|圣殿|rotunda|dome/i.test(lm.name);

  const buildPavingAndWallForRing = (
    ring: Vec2[],
    rMinU: number,
    rMaxU: number,
    rMinV: number,
    rMaxV: number,
    ringToW: (u: number, v: number) => Vec2,
    ringCx: number,
    ringCy: number,
  ): {
    paving: Array<[Vec2, Vec2]>;
    walls: Vec2[][];
    piers: Vec2[][];
  } => {
    const paving: Array<[Vec2, Vec2]> = [];
    const walls: Vec2[][] = [];
    const piers: Vec2[][] = [];
    const rW = rMaxU - rMinU;
    const rH = rMaxV - rMinV;
    const step = Math.max(1.4, Math.min(4.4, Math.min(rW, rH) / 4.8));

    if (isRadial) {
      const fCenter: Vec2 = [fcx, fcy];
      const maxR = Math.hypot(rW, rH) * 0.56;
      for (let k = 0; k < 8; k += 1) {
        const th = angle + (k * Math.PI) / 4;
        const pEnd: Vec2 = [fCenter[0] + Math.cos(th) * maxR, fCenter[1] + Math.sin(th) * maxR];
        const clamped = clampSegmentEndpointsInsideRing(fCenter, pEnd, ring, 0.2);
        if (clamped) paving.push(clamped);
      }
      for (const frac of [0.46, 0.76]) {
        const segs = 12;
        const rx = rW * 0.44 * frac;
        const ry = rH * 0.44 * frac;
        for (let k = 0; k < segs; k += 1) {
          const a0 = (k / segs) * Math.PI * 2;
          const a1 = ((k + 1) / segs) * Math.PI * 2;
          const pa = ringToW(Math.cos(a0) * rx, Math.sin(a0) * ry);
          const pb = ringToW(Math.cos(a1) * rx, Math.sin(a1) * ry);
          if (pointInRing(pa, ring) && pointInRing(pb, ring)) {
            paving.push([pa, pb]);
          }
        }
      }
    } else {
      for (let u = rMinU + step; u < rMaxU - step * 0.3; u += step) {
        const cl = clampSegmentEndpointsInsideRing(ringToW(u, rMinV + 0.18), ringToW(u, rMaxV - 0.18), ring, 0.18);
        if (cl) paving.push(cl);
      }
      for (let v = rMinV + step; v < rMaxV - step * 0.3; v += step) {
        const cl = clampSegmentEndpointsInsideRing(ringToW(rMinU + 0.18, v), ringToW(rMaxU - 0.18, v), ring, 0.18);
        if (cl) paving.push(cl);
      }
    }
    if (paving.length === 0) {
      const mU = (rMinU + rMaxU) * 0.5;
      const mV = (rMinV + rMaxV) * 0.5;
      const hCl = clampSegmentEndpointsInsideRing(ringToW(rMinU + 0.18, mV), ringToW(rMaxU - 0.18, mV), ring, 0.14);
      const vCl = clampSegmentEndpointsInsideRing(ringToW(mU, rMinV + 0.18), ringToW(mU, rMaxV - 0.18), ring, 0.14);
      if (hCl) paving.push(hCl);
      if (vCl) paving.push(vCl);
      if (paving.length === 0 && ring.length >= 3) {
        paving.push([ring[0], ring[Math.floor(ring.length / 2)]]);
      }
    }

    const pierR = Math.max(0.68, Math.min(1.5, 1.35 * safeScale));
    const addPier = (px: number, py: number): void => {
      const ux = cosA * pierR;
      const uy = sinA * pierR;
      const vx = -sinA * pierR;
      const vy = cosA * pierR;
      piers.push([
        [px - ux - vx, py - uy - vy],
        [px + ux - vx, py + uy - vy],
        [px + ux + vx, py + uy + vy],
        [px - ux + vx, py - uy + vy],
      ]);
    };
    const frontDirW: Vec2 =
      frontSide === 'posV'
        ? [-sinA, cosA]
        : frontSide === 'negV'
          ? [sinA, -cosA]
          : frontSide === 'posU'
            ? [cosA, sinA]
            : [-cosA, -sinA];

    let bestGateEdge = 0;
    let bestGateDot = -Infinity;
    for (let i = 0; i < ring.length; i += 1) {
      const a = ring[i];
      const b = ring[(i + 1) % ring.length];
      const mx = (a[0] + b[0]) * 0.5;
      const my = (a[1] + b[1]) * 0.5;
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const len = Math.max(1e-6, Math.hypot(dx, dy));
      let nx = -dy / len;
      let ny = dx / len;
      if ((ringCx - mx) * nx + (ringCy - my) * ny < 0) {
        nx = -nx;
        ny = -ny;
      }
      const dot = -nx * frontDirW[0] - ny * frontDirW[1];
      if (dot > bestGateDot) {
        bestGateDot = dot;
        bestGateEdge = i;
      }
    }

    for (let i = 0; i < ring.length; i += 1) {
      const a = ring[i];
      const b = ring[(i + 1) % ring.length];
      if (i === bestGateEdge) {
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        const gapHalf = Math.min(len * 0.25, Math.max(2.6, 5.2 * safeScale));
        if (len > gapHalf * 2.4) {
          const t0 = 0.5 - gapHalf / len;
          const t1 = 0.5 + gapHalf / len;
          const g0: Vec2 = [a[0] + (b[0] - a[0]) * t0, a[1] + (b[1] - a[1]) * t0];
          const g1: Vec2 = [a[0] + (b[0] - a[0]) * t1, a[1] + (b[1] - a[1]) * t1];
          walls.push([a, g0], [g1, b]);
          addPier(g0[0], g0[1]);
          addPier(g1[0], g1[1]);
        } else {
          addPier(a[0], a[1]);
          addPier(b[0], b[1]);
        }
      } else {
        walls.push([a, b]);
      }
    }
    return { paving, walls, piers };
  };

  const tMidU = (tMinU + tMaxU) * 0.5;
  const tMidV = (tMinV + tMaxV) * 0.5;
  const [tcx, tcy] = toWorld(tMidU, tMidV);
  const terraceBuilt = buildPavingAndWallForRing(
    terracePoly,
    tMinU - tMidU,
    tMaxU - tMidU,
    tMinV - tMidV,
    tMaxV - tMidV,
    (u, v) => toWorld(tMidU + u, tMidV + v),
    tcx,
    tcy,
  );
  const courtBuilt = hasExplicitCourt
    ? buildPavingAndWallForRing(court, cMinU, cMaxU, cMinV, cMaxV, toW, ccx, ccy)
    : terraceBuilt;

  const pavingLines = courtBuilt.paving;
  const wallSegments = courtBuilt.walls;
  const gatePiers = courtBuilt.piers;
  const stairLines: Array<[Vec2, Vec2]> = [];
  const stalls: Array<{ poly: Vec2[]; colorIdx: number }> = [];
  const trees: Array<{ pos: Vec2; r: number }> = [];
  let fountain: { pos: Vec2; r: number; isWater: boolean } | null = null;

  // 3. Forecourt entrance steps + fountain / monument / market stalls inside the street-facing forecourt
  const effFrontGap = Math.max(frontGap, apronFront * 0.85);
  const foreRing = frontGap >= 2.0 ? court : terracePoly;
  if (effFrontGap >= 2.0) {
    const midU = (fpCMinU + fpCMaxU) * 0.5;
    const midV = (fpCMinV + fpCMaxV) * 0.5;
    const isHorizontalFront = frontSide === 'posV' || frontSide === 'negV';
    const stepSign = frontSide === 'posV' || frontSide === 'posU' ? 1 : -1;
    const stairHalfW = Math.min(isHorizontalFront ? (fpCMaxU - fpCMinU) * 0.28 : (fpCMaxV - fpCMinV) * 0.28, 4.6 * safeScale);

    // 3 crisp stone stair treads directly outside the footprint entrance edge
    for (let st = 0; st < 3; st += 1) {
      const off = (0.45 + st * 0.56) * Math.min(1.0, effFrontGap / 3.0);
      const pa = isHorizontalFront
        ? toW(midU - stairHalfW, (stepSign > 0 ? fpCMaxV : fpCMinV) + stepSign * off)
        : toW((stepSign > 0 ? fpCMaxU : fpCMinU) + stepSign * off, midV - stairHalfW);
      const pb = isHorizontalFront
        ? toW(midU + stairHalfW, (stepSign > 0 ? fpCMaxV : fpCMinV) + stepSign * off)
        : toW((stepSign > 0 ? fpCMaxU : fpCMinU) + stepSign * off, midV + stairHalfW);
      if (pointInRing(pa, foreRing) && pointInRing(pb, foreRing)) {
        stairLines.push([pa, pb]);
      }
    }

    // Center of open forecourt plaza (between landmark edge and front gateway)
    const foreDepth = Math.max(1.8, (frontGap >= 2.0 ? frontGap : apronFront) * 0.56);
    const fcPt = isHorizontalFront
      ? toW(midU, (stepSign > 0 ? fpCMaxV : fpCMinV) + stepSign * foreDepth)
      : toW((stepSign > 0 ? fpCMaxU : fpCMinU) + stepSign * foreDepth, midV);

    const isMarketPrecinct =
      lm.category === 'market' ||
      lm.category === 'harbor' ||
      lm.category === 'inn' ||
      lm.category === 'tavern' ||
      lm.category === 'black_market';
    if (isMarketPrecinct && effFrontGap >= 2.4) {
      const stallW = Math.min(2.6 * safeScale, effFrontGap * 0.42);
      const stallH = Math.min(1.6 * safeScale, effFrontGap * 0.34);
      const lateralSpan = isHorizontalFront ? fpCMaxU - fpCMinU : fpCMaxV - fpCMinV;
      const offsets = lateralSpan >= 12 ? [-0.34, -0.14, 0.14, 0.34] : [-0.24, 0.24];
      for (let si = 0; si < offsets.length; si += 1) {
        const lat = offsets[si] * lateralSpan;
        const sc = isHorizontalFront
          ? toW(midU + lat, (stepSign > 0 ? fpCMaxV : fpCMinV) + stepSign * foreDepth)
          : toW((stepSign > 0 ? fpCMaxU : fpCMinU) + stepSign * foreDepth, midV + lat);
        if (!pointInRing(sc, foreRing) || pointInRing(sc, fp)) continue;
        const ux = cosA * (stallW * 0.5);
        const uy = sinA * (stallW * 0.5);
        const vx = -sinA * (stallH * 0.5);
        const vy = cosA * (stallH * 0.5);
        const sp: Vec2[] = [
          [sc[0] - ux - vx, sc[1] - uy - vy],
          [sc[0] + ux - vx, sc[1] + uy - vy],
          [sc[0] + ux + vx, sc[1] + uy + vy],
          [sc[0] - ux + vx, sc[1] - uy + vy],
        ];
        if (sp.every((p) => pointInRing(p, foreRing) && !pointInRing(p, fp))) {
          stalls.push({ poly: sp, colorIdx: si });
        }
      }
    } else if (pointInRing(fcPt, foreRing) && !pointInRing(fcPt, fp)) {
      const r = Math.max(0.95, Math.min(2.4 * safeScale, effFrontGap * 0.25));
      const isWaterFountain =
        lm.category === 'palace' ||
        lm.category === 'cathedral' ||
        lm.category === 'academy' ||
        lm.category === 'hospital' ||
        lm.category === 'library' ||
        /法院|政务|枢密|皇家|拍卖|银行|广场/i.test(lm.name);
      fountain = { pos: fcPt, r, isWater: isWaterFountain };
    }
  }

  // 4. Sculpted corner courtyard trees flanking the precinct terrace (outside footprint & wings!)
  if (lm.category !== 'black_market' && lm.category !== 'smith' && lm.category !== 'harbor') {
    const wingRings = (lm.wings ?? []).map(cleanOpenRing).filter((w) => w.length >= 3);
    const treeR = Math.max(1.05, Math.min(2.1, 1.85 * Math.max(0.7, safeScale)));
    const cornerCands: Array<[number, number]> = [
      [tMinU + treeR * 1.15, tMinV + treeR * 1.15],
      [tMaxU - treeR * 1.15, tMinV + treeR * 1.15],
      [tMinU + treeR * 1.15, tMaxV - treeR * 1.15],
      [tMaxU - treeR * 1.15, tMaxV - treeR * 1.15],
    ];
    for (let ci = 0; ci < cornerCands.length; ci += 1) {
      const pt = toWorld(cornerCands[ci][0], cornerCands[ci][1]);
      if (!pointInRing(pt, terracePoly)) continue;
      if (pointInRing(pt, fp)) continue;
      if (wingRings.some((wr) => pointInRing(pt, wr))) continue;
      if (fountain && Math.hypot(pt[0] - fountain.pos[0], pt[1] - fountain.pos[1]) < fountain.r + treeR + 1.0) continue;
      trees.push({ pos: pt, r: treeR });
    }
  }

  return {
    terracePoly,
    terracePavingLines: terraceBuilt.paving,
    terraceWallSegments: terraceBuilt.walls,
    terraceGatePiers: terraceBuilt.piers,
    pavingLines,
    wallSegments,
    gatePiers,
    stairLines,
    fountain,
    stalls,
    trees,
  };
}

interface ArticulatedLandmarkVolume {
  poly: Vec2[];
  tone: 'main' | 'wing' | 'dome';
  isPrimary?: boolean;
  isOctagon?: boolean;
  planTag?: string;
  ridgeAngle?: number;
  ribs?: Array<[Vec2, Vec2]>;
}

interface ArticulatedLandmarkGarden {
  poly: Vec2[];
  kind: 'stone' | 'garden' | 'water';
  dashed?: boolean;
  planTag?: string;
  crossPaths?: Array<[Vec2, Vec2]>;
}

interface ArticulatedLandmarkAwning {
  poly: Vec2[];
  stripePoly: Vec2[];
  fill: string;
}

interface ArticulatedLandmarkLine {
  a: Vec2;
  b: Vec2;
  weight: number;
  color: string;
  opacity?: number;
}

interface ArticulatedLandmarkCircle {
  pos: Vec2;
  r: number;
  fill: string;
  stroke: string;
  strokeWeight: number;
  ribs?: number;
  cross?: boolean;
  innerRingFill?: string;
}

interface ArticulatedLandmarkPlan {
  plinthPoly: Vec2[] | null;
  gardens: ArticulatedLandmarkGarden[];
  volumes: ArticulatedLandmarkVolume[];
  awnings: ArticulatedLandmarkAwning[];
  lines: ArticulatedLandmarkLine[];
  circles: ArticulatedLandmarkCircle[];
}

/**
 * Decomposes any landmark bounding footprint (`lm.footprint`) into an articulated,
 * multi-wing, 2.5D pitched-roof copperplate architectural plan (Latin-cross cathedral,
 * H-plan palace with parterre forecourt, 4-wing hollow cloister quadrangle for academy &
 * library, colonnaded market halls, octagonal alchemy rotunda, U-wing guildhall, fortified
 * keep, twin harbor warehouses, Greek-cross hospital, L-wing inn/smith, etc.) — ZERO
 * monolithic solid-bordered rectangular sticker boxes! Shared 1:1 between Canvas 2D & SVG.
 */
export function buildArticulatedLandmarkPlan(
  lm: RenderedCityLandmark,
  colors: LandmarkVisualStyle,
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
): ArticulatedLandmarkPlan {
  const empty: ArticulatedLandmarkPlan = {
    plinthPoly: null,
    gardens: [],
    volumes: [],
    awnings: [],
    lines: [],
    circles: [],
  };
  if (lm.footprint.length < 3) return empty;

  const [rawCx, rawCy] = computePolygonCentroid(lm.footprint);
  const angle = findLongestEdgeAngle(lm.footprint);
  const cosA = Math.cos(angle);
  const sinA = Math.sin(angle);

  // Measure true rotated local extents and align center to the rotated envelope midpoint
  // so composite L/U/H/T/cross footprints align cleanly without centroid drift
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  for (let i = 0; i < lm.footprint.length; i += 1) {
    const dx = lm.footprint[i][0] - rawCx;
    const dy = lm.footprint[i][1] - rawCy;
    const u = dx * cosA + dy * sinA;
    const v = -dx * sinA + dy * cosA;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  const midU = (minU + maxU) * 0.5;
  const midV = (minV + maxV) * 0.5;
  const cx = rawCx + midU * cosA - midV * sinA;
  const cy = rawCy + midU * sinA + midV * cosA;
  const halfL = Math.max(3.2, (maxU - minU) * 0.5);
  const halfS = Math.max(2.6, (maxV - minV) * 0.5);
  const minSpan = Math.min(halfL, halfS);
  const isDark = palette.isUnderworld || theme.isDark;
  const bStroke = safeColor(isDark ? colors.accent : palette.buildingStroke, '#5c4530');
  const yStroke = safeColor(palette.landmarkCourtyardStroke, '#7a6247');
  const domeStone = isDark ? '#5a5364' : '#ddd0b4';
  const lanternStone = isDark ? '#70687a' : '#ebe1ca';
  const crossAngle = angle + Math.PI * 0.5;

  const toW = (u: number, v: number): Vec2 => [
    cx + u * cosA - v * sinA,
    cy + u * sinA + v * cosA,
  ];
  const rect = (u0: number, v0: number, u1: number, v1: number): Vec2[] => [
    toW(u0 * halfL, v0 * halfS),
    toW(u1 * halfL, v0 * halfS),
    toW(u1 * halfL, v1 * halfS),
    toW(u0 * halfL, v1 * halfS),
  ];
  const regularPoly = (cu: number, cv: number, rx: number, ry: number, sides: number): Vec2[] => {
    const out: Vec2[] = [];
    for (let k = 0; k < sides; k += 1) {
      const th = (k / sides) * Math.PI * 2 + Math.PI / sides;
      out.push(toW(cu * halfL + Math.cos(th) * rx, cv * halfS + Math.sin(th) * ry));
    }
    return out;
  };
  const radialRibs = (cu: number, cv: number, rx: number, ry: number, count: number): Array<[Vec2, Vec2]> => {
    const out: Array<[Vec2, Vec2]> = [];
    for (let k = 0; k < count; k += 1) {
      const th = (k / count) * Math.PI;
      out.push([
        toW(cu * halfL + Math.cos(th) * rx, cv * halfS + Math.sin(th) * ry),
        toW(cu * halfL - Math.cos(th) * rx, cv * halfS - Math.sin(th) * ry),
      ]);
    }
    return out;
  };

  const gardens: ArticulatedLandmarkGarden[] = [];
  const volumes: ArticulatedLandmarkVolume[] = [];
  const awnings: ArticulatedLandmarkAwning[] = [];
  const lines: ArticulatedLandmarkLine[] = [];
  const circles: ArticulatedLandmarkCircle[] = [];
  let plinthPoly: Vec2[] | null = lm.footprint;

  // Detect specialized generic architectural silhouettes from name & category (strictly inside [-halfL..halfL, -halfS..halfS]!)
  const nm = lm.name || '';
  const isBellTower =
    lm.category !== 'palace' &&
    lm.category !== 'cathedral' &&
    /钟楼|高塔|灯塔|哨塔|望楼|箭塔|塔楼|clock\s*tower|bell\s*tower|belfry|watchtower|spire/i.test(nm);
  const isRotunda =
    lm.category !== 'cathedral' &&
    /圆形|圆顶|拍卖|剧场|歌剧|斗兽|竞技|穹顶大厅|rotunda|amphithe|arena|colosseum|theater|theatre|auction/i.test(nm);
  const isCivicCourt =
    (lm.category === 'custom' || lm.category === 'guardhouse' || lm.category === 'adventurer_guild') &&
    /法院|政务|枢密|议会|市政|公署|总署|内阁|元老院|courthouse|senate|council|ministry|chancery|magistrate/i.test(nm);
  const isBankGuild =
    (lm.category === 'custom' || lm.category === 'market' || lm.category === 'adventurer_guild') &&
    /银行|商会|金库|交易所|钱庄|商行|行会|总行|bank|exchange|treasury|vault|chamber|merchant\s*guild/i.test(nm);
  const isForgeCluster =
    lm.category === 'smith' ||
    ((lm.category === 'custom' || lm.category === 'market') && /锻造|工坊|铁匠|铸造|兵工|冶炼|smith|forge|foundry|workshop/i.test(nm));

  if (isBellTower) {
    // Stepped square belfry/clocktower spire set inside a cobbled square terrace with 4 corner buttresses & diagonal X-hips!
    plinthPoly = null;
    gardens.push({ poly: rect(-0.96, -0.96, 0.96, 0.96), kind: 'stone', planTag: 'belltower-plaza' });
    const sqR = Math.max(2.6, minSpan * 0.62);
    const towerPoly: Vec2[] = [
      toW(-sqR, -sqR),
      toW(sqR, -sqR),
      toW(sqR, sqR),
      toW(-sqR, sqR),
    ];
    const crownR = sqR * 0.56;
    const crownPoly: Vec2[] = [
      toW(-crownR, -crownR),
      toW(crownR, -crownR),
      toW(crownR, crownR),
      toW(-crownR, crownR),
    ];
    volumes.push(
      { poly: towerPoly, tone: 'wing', isPrimary: true, isOctagon: true },
      {
        poly: crownPoly,
        tone: 'main',
        isOctagon: true,
        ribs: [
          [toW(-sqR, -sqR), toW(sqR, sqR)],
          [toW(sqR, -sqR), toW(-sqR, sqR)],
        ],
      },
    );
    // 4 projecting corner stone buttress piers + gilded central spire lantern
    for (const sx of [-1, 1] as const) {
      for (const sy of [-1, 1] as const) {
        lines.push({
          a: toW(sx * sqR, sy * sqR),
          b: toW(sx * Math.min(halfL * 0.92, sqR * 1.32), sy * Math.min(halfS * 0.92, sqR * 1.32)),
          weight: 0.95,
          color: bStroke,
        });
      }
    }
    circles.push({
      pos: toW(0, 0),
      r: Math.max(1.0, crownR * 0.44),
      fill: domeStone,
      stroke: bStroke,
      strokeWeight: 0.85,
      innerRingFill: lanternStone,
    });
    return { plinthPoly, gardens, volumes, awnings, lines, circles };
  }

  if (isRotunda) {
    // Monumental 12-sided colonnaded Rotunda / Circular Auction Hall with grand 8-ribbed cupola & projecting front portico!
    plinthPoly = null;
    const rotR = Math.max(2.8, minSpan * 0.82);
    gardens.push({ poly: regularPoly(0, 0, Math.min(halfL * 0.96, rotR * 1.15), Math.min(halfS * 0.96, rotR * 1.15), 12), kind: 'stone', planTag: 'rotunda-parvis' });
    // Projecting front entrance portico wing
    volumes.push(
      { poly: rect(-0.34, 0.36, 0.34, 0.94), tone: 'wing', ridgeAngle: crossAngle },
      {
        poly: regularPoly(0, -0.06, rotR, rotR, 12),
        tone: 'main',
        isPrimary: true,
        isOctagon: true,
        ribs: radialRibs(0, -0.06, rotR, rotR, 6),
      },
    );
    // Ring of perimeter colonnade capitals + grand ribbed central cupola dome
    const colRingR = rotR * 0.88;
    for (let k = 0; k < 10; k += 1) {
      const th = (k / 10) * Math.PI * 2;
      circles.push({
        pos: toW(Math.cos(th) * colRingR, -0.06 * halfS + Math.sin(th) * colRingR),
        r: Math.max(0.32, minSpan * 0.048),
        fill: lanternStone,
        stroke: bStroke,
        strokeWeight: 0.42,
      });
    }
    circles.push({
      pos: toW(0, -0.06 * halfS),
      r: Math.max(1.8, rotR * 0.58),
      fill: domeStone,
      stroke: bStroke,
      strokeWeight: 0.9,
      ribs: 4,
      innerRingFill: lanternStone,
    });
    for (let st = 0; st < 3; st += 1) {
      const sv = 0.78 + st * 0.07;
      lines.push({ a: toW(-0.26 * halfL, sv * halfS), b: toW(0.26 * halfL, sv * halfS), weight: 0.5, color: bStroke });
    }
    return { plinthPoly, gardens, volumes, awnings, lines, circles };
  }

  if (isCivicCourt) {
    // Symmetrical Neoclassical U-wing / E-wing Civic Courthouse / Ministry with pedimented colonnade, rear apse dome & formal parterre!
    gardens.push(
      { poly: rect(-0.92, -0.92, 0.92, 0.92), kind: 'stone', planTag: 'civic-forecourt' },
      {
        poly: rect(-0.46, 0.14, 0.46, 0.84),
        kind: 'garden',
        crossPaths: [
          [toW(0, 0.14 * halfS), toW(0, 0.84 * halfS)],
          [toW(-0.46 * halfL, 0.49 * halfS), toW(0.46 * halfL, 0.49 * halfS)],
        ],
      },
    );
    volumes.push(
      { poly: rect(-0.96, -0.84, 0.96, -0.14), tone: 'main', isPrimary: true, ridgeAngle: angle },
      { poly: rect(-0.96, -0.16, -0.54, 0.90), tone: 'wing', ridgeAngle: crossAngle },
      { poly: rect(0.54, -0.16, 0.96, 0.90), tone: 'wing', ridgeAngle: crossAngle },
      // Projecting front ceremonial portico pediment
      { poly: rect(-0.34, -0.20, 0.34, 0.14), tone: 'dome', ridgeAngle: crossAngle },
    );
    circles.push(
      {
        pos: toW(0, -0.50 * halfS),
        r: Math.max(1.6, minSpan * 0.30),
        fill: domeStone,
        stroke: bStroke,
        strokeWeight: 0.85,
        ribs: 4,
        innerRingFill: lanternStone,
      },
      {
        pos: toW(0, 0.49 * halfS),
        r: Math.max(0.95, minSpan * 0.13),
        fill: safeColor(palette.waterFill, '#8ea8b5'),
        stroke: yStroke,
        strokeWeight: 0.6,
      },
    );
    for (let col = -2; col <= 2; col += 1) {
      circles.push({
        pos: toW(col * 0.13 * halfL, 0.14 * halfS),
        r: Math.max(0.32, minSpan * 0.045),
        fill: lanternStone,
        stroke: bStroke,
        strokeWeight: 0.4,
      });
    }
    return { plinthPoly, gardens, volumes, awnings, lines, circles };
  }

  if (isBankGuild) {
    // Grand Cross-Gabled Vaulted Exchange / Bank / Merchant Guildhall with 4 corner stone pavilions & arcaded gallery!
    gardens.push({ poly: rect(-0.94, -0.94, 0.94, 0.94), kind: 'stone', planTag: 'exchange-court' });
    volumes.push(
      // Cross-gabled vaulted exchange nave + transept pavilion
      { poly: rect(-0.88, -0.44, 0.88, 0.44), tone: 'main', isPrimary: true, ridgeAngle: angle },
      { poly: rect(-0.42, -0.88, 0.42, 0.88), tone: 'wing', ridgeAngle: crossAngle },
      // 4 fortified corner treasury pavilions
      { poly: rect(-0.96, -0.94, -0.60, -0.54), tone: 'wing', ridgeAngle: angle },
      { poly: rect(0.60, -0.94, 0.96, -0.54), tone: 'wing', ridgeAngle: angle },
      { poly: rect(-0.96, 0.54, -0.60, 0.94), tone: 'wing', ridgeAngle: angle },
      { poly: rect(0.60, 0.54, 0.96, 0.94), tone: 'wing', ridgeAngle: angle },
    );
    circles.push({
      pos: toW(0, 0),
      r: Math.max(1.5, minSpan * 0.28),
      fill: domeStone,
      stroke: bStroke,
      strokeWeight: 0.85,
      ribs: 4,
      innerRingFill: lanternStone,
    });
    return { plinthPoly, gardens, volumes, awnings, lines, circles };
  }

  if (isForgeCluster) {
    // Twin-nave industrial gabled Forge / Royal Workshop complex + cobbled coal/anvil yard + twin smelter chimney stacks!
    gardens.push({ poly: rect(-0.22, -0.16, 0.94, 0.92), kind: 'stone', planTag: 'forge-yard' });
    volumes.push(
      // Twin parallel sawtooth/gabled forge naves
      { poly: rect(-0.96, -0.94, 0.94, -0.48), tone: 'main', isPrimary: true, ridgeAngle: angle },
      { poly: rect(-0.96, -0.44, 0.78, -0.06), tone: 'main', ridgeAngle: angle },
      // West foundry annex + furnace house
      { poly: rect(-0.96, -0.04, -0.22, 0.92), tone: 'wing', ridgeAngle: crossAngle },
      { poly: rect(0.32, 0.34, 0.86, 0.86), tone: 'dome', ridgeAngle: angle },
    );
    // Twin brick smelter chimney stacks with warm ember core
    const chR = Math.max(0.95, minSpan * 0.16);
    circles.push(
      { pos: toW(0.56 * halfL, -0.70 * halfS), r: chR, fill: '#b97b5a', stroke: bStroke, strokeWeight: 0.8, innerRingFill: '#5c3c2c' },
      { pos: toW(0.26 * halfL, -0.70 * halfS), r: chR * 0.88, fill: '#b97b5a', stroke: bStroke, strokeWeight: 0.75, innerRingFill: '#5c3c2c' },
    );
    return { plinthPoly, gardens, volumes, awnings, lines, circles };
  }

  switch (lm.category) {
    case 'palace': {
      // H-plan grand palace: recessed north parterre forecourt, central hipped audience hall
      // with ribbed cupola, twin projecting east/west pavilions, front colonnade & ceremonial stairs!
      gardens.push({
        poly: rect(-0.92, -0.96, 0.92, -0.24),
        kind: 'stone',
        planTag: 'palace-forecourt',
      });
      gardens.push({
        poly: rect(-0.54, -0.88, -0.14, -0.36),
        kind: 'garden',
        crossPaths: [
          [toW(-0.34 * halfL, -0.88 * halfS), toW(-0.34 * halfL, -0.36 * halfS)],
          [toW(-0.54 * halfL, -0.62 * halfS), toW(-0.14 * halfL, -0.62 * halfS)],
        ],
      });
      gardens.push({
        poly: rect(0.14, -0.88, 0.54, -0.36),
        kind: 'garden',
        crossPaths: [
          [toW(0.34 * halfL, -0.88 * halfS), toW(0.34 * halfL, -0.36 * halfS)],
          [toW(0.14 * halfL, -0.62 * halfS), toW(0.54 * halfL, -0.62 * halfS)],
        ],
      });
      // Twin projecting east & west wing pavilions
      volumes.push(
        { poly: rect(-0.98, -0.84, -0.62, 0.78), tone: 'wing', ridgeAngle: crossAngle },
        { poly: rect(0.62, -0.84, 0.98, 0.78), tone: 'wing', ridgeAngle: crossAngle },
        // Grand central royal audience hall
        { poly: rect(-0.64, -0.22, 0.64, 0.66), tone: 'main', isPrimary: true, ridgeAngle: angle },
      );
      // Central forecourt fountain basin + ribbed imperial cupola lantern
      circles.push({
        pos: toW(0, -0.62 * halfS),
        r: Math.max(1.1, minSpan * 0.14),
        fill: safeColor(palette.waterFill, '#8ea8b5'),
        stroke: yStroke,
        strokeWeight: 0.65,
      });
      circles.push({
        pos: toW(0, 0.22 * halfS),
        r: Math.max(2.0, minSpan * 0.34),
        fill: domeStone,
        stroke: bStroke,
        strokeWeight: 0.85,
        ribs: 4,
        innerRingFill: lanternStone,
      });
      // Ceremonial south entrance stair steps & colonnade column capitals
      for (let st = 0; st < 3; st += 1) {
        const sv = 0.74 + st * 0.085;
        lines.push({
          a: toW(-0.38 * halfL, sv * halfS),
          b: toW(0.38 * halfL, sv * halfS),
          weight: 0.52,
          color: bStroke,
        });
      }
      for (let col = -3; col <= 3; col += 1) {
        circles.push({
          pos: toW(col * 0.14 * halfL, 0.68 * halfS),
          r: Math.max(0.34, minSpan * 0.05),
          fill: colors.wingRoof,
          stroke: bStroke,
          strokeWeight: 0.45,
        });
      }
      break;
    }

    case 'cathedral': {
      // Genuine sculpted Latin-cross cathedral: NO bounding rectangle box!
      plinthPoly = null;
      // Western paved parvis forecourt
      gardens.push({ poly: rect(-1.08, -0.66, -0.76, 0.66), kind: 'stone' });
      // Semicircular vaulted eastern apse
      const apseR = Math.max(1.6, halfS * 0.38);
      const apsePoly: Vec2[] = [];
      for (let k = 0; k <= 8; k += 1) {
        const th = -Math.PI * 0.5 + (k / 8) * Math.PI;
        apsePoly.push(toW(0.72 * halfL + Math.cos(th) * apseR, Math.sin(th) * apseR));
      }
      volumes.push(
        // Eastern choir apse
        { poly: apsePoly, tone: 'wing', ridgeAngle: angle },
        // Protruding N-S transept arms
        {
          poly: rect(-0.22, -0.98, 0.24, 0.98),
          tone: 'wing',
          planTag: 'cathedral-transept',
          ridgeAngle: crossAngle,
        },
        // Primary long E-W nave hall
        { poly: rect(-0.78, -0.38, 0.74, 0.38), tone: 'main', isPrimary: true, ridgeAngle: angle },
        // Twin western square bell towers
        { poly: rect(-0.92, -0.64, -0.62, -0.26), tone: 'wing', ridgeAngle: angle },
        { poly: rect(-0.92, 0.26, -0.62, 0.64), tone: 'wing', ridgeAngle: angle },
      );
      // Flying buttress piers flanking the nave
      for (const bx of [-0.54, -0.36, 0.38, 0.56]) {
        lines.push(
          { a: toW(bx * halfL, -0.38 * halfS), b: toW(bx * halfL, -0.58 * halfS), weight: 0.75, color: bStroke },
          { a: toW(bx * halfL, 0.38 * halfS), b: toW(bx * halfL, 0.58 * halfS), weight: 0.75, color: bStroke },
        );
      }
      // Octagonal ribbed crossing lantern dome + engraved cross
      circles.push({
        pos: toW(0.01 * halfL, 0),
        r: Math.max(1.8, minSpan * 0.3),
        fill: isDark ? '#665f70' : '#d8c9a4',
        stroke: bStroke,
        strokeWeight: 0.95,
        cross: true,
      });
      break;
    }

    case 'academy':
    case 'library': {
      // True 4-wing hollow cloistered quadrangle wrapping an open central courtyard!
      const isAcademy = lm.category === 'academy';
      const wThickU = 0.28;
      const wThickV = 0.30;
      gardens.push({
        poly: rect(-1 + wThickU, -1 + wThickV, 1 - wThickU, 1 - wThickV),
        kind: isAcademy ? 'garden' : 'stone',
        planTag: 'quadrangle',
        crossPaths: [
          [toW((-1 + wThickU) * halfL, 0), toW((1 - wThickU) * halfL, 0)],
          [toW(0, (-1 + wThickV) * halfS), toW(0, (1 - wThickV) * halfS)],
        ],
      });
      // 4 distinct articulated pitched-roof cloister wings (N, S, W, E)
      volumes.push(
        { poly: rect(-0.98, -0.98, 0.98, -0.98 + wThickV), tone: 'main', isPrimary: true, ridgeAngle: angle },
        { poly: rect(-0.98, 0.98 - wThickV, 0.98, 0.98), tone: 'main', ridgeAngle: angle },
        { poly: rect(-0.98, -0.98 + wThickV * 0.85, -0.98 + wThickU, 0.98 - wThickV * 0.85), tone: 'wing', ridgeAngle: crossAngle },
        { poly: rect(0.98 - wThickU, -0.98 + wThickV * 0.85, 0.98, 0.98 - wThickV * 0.85), tone: 'wing', ridgeAngle: crossAngle },
      );
      if (isAcademy) {
        // Stepped octagonal astronomical observatory tower on NE wing corner
        const obsR = Math.max(1.7, minSpan * 0.27);
        volumes.push({
          poly: regularPoly(0.76, -0.72, obsR, obsR, 8),
          tone: 'dome',
          isOctagon: true,
          ribs: radialRibs(0.76, -0.72, obsR, obsR, 4),
        });
      } else {
        // Grand domed central reading rotunda set atop the north wing + entrance steps
        const rotR = Math.max(1.8, minSpan * 0.28);
        circles.push({
          pos: toW(0, (-0.98 + wThickV * 0.5) * halfS),
          r: rotR,
          fill: domeStone,
          stroke: bStroke,
          strokeWeight: 0.85,
          ribs: 4,
          innerRingFill: lanternStone,
        });
        // Small central courtyard fountain/sundial
        circles.push({
          pos: toW(0, 0),
          r: Math.max(0.9, minSpan * 0.11),
          fill: safeColor(palette.waterFill, '#8ea8b5'),
          stroke: yStroke,
          strokeWeight: 0.55,
        });
      }
      break;
    }

    case 'market': {
      // Open stone market plaza framed by L-shaped colonnaded market hall arcades + structured striped awnings!
      gardens.push({
        poly: rect(-0.96, -0.94, 0.96, 0.94),
        kind: 'stone',
        planTag: 'market-plaza',
      });
      // L-shaped covered colonnaded market hall wings along North & West edges
      volumes.push(
        { poly: rect(-0.96, -0.94, 0.96, -0.62), tone: 'main', isPrimary: true, ridgeAngle: angle },
        { poly: rect(-0.96, -0.64, -0.66, 0.92), tone: 'wing', ridgeAngle: crossAngle },
      );
      // Structured rows of restrained copperplate striped awning stalls
      const stripeColors = ['#c79a7c', '#cbb086', '#a8b39e', '#c29e82'];
      const cols = 3;
      const uStart = -0.50;
      const uSpan = 1.36 / cols;
      for (let row = 0; row < 2; row += 1) {
        const v0 = row === 0 ? -0.44 : 0.34;
        const v1 = row === 0 ? -0.10 : 0.68;
        for (let c = 0; c < cols; c += 1) {
          const su0 = uStart + c * uSpan;
          const su1 = su0 + uSpan * 0.80;
          const sc = stripeColors[(c + row) % stripeColors.length];
          awnings.push({
            poly: rect(su0, v0, su1, v1),
            stripePoly: rect(su0 + (su1 - su0) * 0.34, v0, su0 + (su1 - su0) * 0.66, v1),
            fill: sc,
          });
        }
      }
      // Central stone fountain basin
      circles.push({
        pos: toW(0.18 * halfL, 0.12 * halfS),
        r: Math.max(1.2, minSpan * 0.16),
        fill: safeColor(palette.waterFill, '#8ea8b5'),
        stroke: yStroke,
        strokeWeight: 0.7,
      });
      break;
    }

    case 'alchemy_guild': {
      // Central octagonal observatory rotunda + twin pitched flanking laboratory wings wrapping open herb court!
      plinthPoly = null;
      gardens.push({ poly: rect(-0.88, -0.78, 0.88, 0.78), kind: 'garden' });
      const hexR = Math.max(2.2, minSpan * 0.46);
      volumes.push(
        { poly: rect(-0.96, -0.62, -0.42, 0.62), tone: 'wing', ridgeAngle: crossAngle },
        { poly: rect(0.42, -0.62, 0.96, 0.62), tone: 'wing', ridgeAngle: crossAngle },
        {
          poly: regularPoly(0, 0, hexR, hexR, 8),
          tone: 'main',
          isPrimary: true,
          planTag: 'alchemy-hex',
          isOctagon: true,
          ribs: radialRibs(0, 0, hexR, hexR, 4),
        },
      );
      circles.push({
        pos: toW(0, 0),
        r: Math.max(0.95, hexR * 0.36),
        fill: lanternStone,
        stroke: bStroke,
        strokeWeight: 0.65,
      });
      break;
    }

    case 'adventurer_guild': {
      // 3-wing U-shaped pitched timber-and-stone guildhall framing an open cobbled muster yard!
      gardens.push({
        poly: rect(-0.52, -0.22, 0.52, 0.94),
        kind: 'stone',
        planTag: 'guild-yard',
      });
      volumes.push(
        { poly: rect(-0.96, -0.94, 0.96, -0.24), tone: 'main', isPrimary: true, ridgeAngle: angle },
        { poly: rect(-0.96, -0.26, -0.52, 0.90), tone: 'wing', ridgeAngle: crossAngle },
        { poly: rect(0.52, -0.26, 0.96, 0.90), tone: 'wing', ridgeAngle: crossAngle },
      );
      break;
    }

    case 'guardhouse': {
      // 4-wing fortified courtyard keep wrapping an open parade square + 4 round stone corner turrets!
      const wallT = 0.30;
      gardens.push({ poly: rect(-1 + wallT, -1 + wallT, 1 - wallT, 1 - wallT), kind: 'stone' });
      volumes.push(
        { poly: rect(-0.94, -0.94, 0.94, -0.94 + wallT), tone: 'main', isPrimary: true, ridgeAngle: angle },
        { poly: rect(-0.94, 0.94 - wallT, 0.94, 0.94), tone: 'main', ridgeAngle: angle },
        { poly: rect(-0.94, -0.68, -0.94 + wallT, 0.68), tone: 'wing', ridgeAngle: crossAngle },
        { poly: rect(0.94 - wallT, -0.68, 0.94, 0.68), tone: 'wing', ridgeAngle: crossAngle },
      );
      const tr = Math.max(1.3, minSpan * 0.24);
      for (const sx of [-0.88, 0.88] as const) {
        for (const sy of [-0.88, 0.88] as const) {
          circles.push({
            pos: toW(sx * halfL, sy * halfS),
            r: tr,
            fill: colors.wingRoof,
            stroke: safeColor(palette.towerStroke, bStroke),
            strokeWeight: 0.9,
            innerRingFill: domeStone,
          });
        }
      }
      break;
    }

    case 'smith': {
      // L-shaped pitched forge hall + recessed open anvil/coal yard + square chimney furnace tower!
      gardens.push({ poly: rect(-0.18, 0.04, 0.92, 0.92), kind: 'stone' });
      volumes.push(
        { poly: rect(-0.96, -0.92, 0.94, 0.06), tone: 'main', isPrimary: true, ridgeAngle: angle },
        { poly: rect(-0.96, 0.04, -0.18, 0.92), tone: 'wing', ridgeAngle: crossAngle },
        { poly: rect(0.42, -0.78, 0.84, -0.22), tone: 'dome', ridgeAngle: angle },
      );
      circles.push({
        pos: toW(0.63 * halfL, -0.50 * halfS),
        r: Math.max(1.0, minSpan * 0.16),
        fill: '#c8a07e',
        stroke: bStroke,
        strokeWeight: 0.75,
      });
      break;
    }

    case 'harbor': {
      // Twin parallel gabled stone waterfront warehouses separated by a cobbled cart alley + grounded quay crane!
      gardens.push({ poly: rect(-0.96, -0.18, 0.96, 0.18), kind: 'stone' });
      volumes.push(
        { poly: rect(-0.96, -0.92, 0.94, -0.18), tone: 'main', isPrimary: true, ridgeAngle: angle },
        { poly: rect(-0.96, 0.18, 0.72, 0.90), tone: 'wing', ridgeAngle: angle },
      );
      const plinthRadius = Math.max(0.85, Math.min(2.2, minSpan * 0.13));
      const baseInset = Math.max(0.35, plinthRadius * 0.85);
      const rawCraneBase = toW(0.76 * halfL, 0.54 * halfS);
      const craneBase = clampPointInsideRing(rawCraneBase, [cx, cy], lm.footprint, baseInset);
      const rawCraneTip = toW(0.94 * halfL, 0.86 * halfS);
      const clampedBoom = clampSegmentEndpointsInsideRing(
        craneBase,
        rawCraneTip,
        lm.footprint,
        baseInset,
        Math.max(0.18, minSpan * 0.04),
        0.35,
      );
      circles.push({
        pos: clampedBoom ? clampedBoom[0] : craneBase,
        r: plinthRadius,
        fill: domeStone,
        stroke: bStroke,
        strokeWeight: 0.72,
        innerRingFill: lanternStone,
      });
      if (clampedBoom) {
        lines.push({
          a: clampedBoom[0],
          b: clampedBoom[1],
          weight: 1.05,
          color: safeColor(palette.pierStroke, bStroke),
        });
      }
      break;
    }

    case 'hospital': {
      // Sculpted Greek-cross sanctuary pavilion set inside a serene muted-sage cloister garden!
      gardens.push({ poly: rect(-0.94, -0.94, 0.94, 0.94), kind: 'garden' });
      volumes.push(
        { poly: rect(-0.34, -0.92, 0.34, 0.92), tone: 'wing', ridgeAngle: crossAngle },
        { poly: rect(-0.92, -0.34, 0.92, 0.34), tone: 'main', isPrimary: true, ridgeAngle: angle },
      );
      circles.push({
        pos: toW(0, 0),
        r: Math.max(1.3, minSpan * 0.22),
        fill: domeStone,
        stroke: bStroke,
        strokeWeight: 0.75,
        cross: true,
      });
      break;
    }

    case 'station': {
      // Grand hipped front concourse headhouse + twin parallel vaulted train sheds with truss ribs!
      volumes.push(
        { poly: rect(-0.96, -0.90, -0.50, 0.90), tone: 'main', isPrimary: true, ridgeAngle: crossAngle },
        { poly: rect(-0.50, -0.82, 0.96, -0.06), tone: 'wing', ridgeAngle: angle },
        { poly: rect(-0.50, 0.06, 0.96, 0.82), tone: 'wing', ridgeAngle: angle },
      );
      for (let t = -0.34; t <= 0.86; t += 0.24) {
        lines.push(
          { a: toW(t * halfL, -0.80 * halfS), b: toW(t * halfL, -0.08 * halfS), weight: 0.62, color: bStroke, opacity: 0.55 },
          { a: toW(t * halfL, 0.08 * halfS), b: toW(t * halfL, 0.80 * halfS), weight: 0.62, color: bStroke, opacity: 0.55 },
        );
      }
      break;
    }

    case 'black_market': {
      // Crooked staggered 3-wing warren surrounding a dashed-rim sunken covert court!
      gardens.push({
        poly: rect(-0.46, -0.36, 0.52, 0.44),
        kind: 'stone',
        dashed: true,
      });
      volumes.push(
        { poly: rect(-0.96, -0.92, 0.84, -0.36), tone: 'main', isPrimary: true, ridgeAngle: angle },
        { poly: rect(-0.96, -0.38, -0.46, 0.90), tone: 'wing', ridgeAngle: crossAngle },
        { poly: rect(-0.42, 0.44, 0.96, 0.92), tone: 'wing', ridgeAngle: angle },
      );
      break;
    }

    default: {
      // Diversify custom / inn / tavern landmarks across 3 distinct European medieval footprints by hash(id)!
      let h = 2166136261;
      for (let k = 0; k < lm.id.length; k += 1) {
        h ^= lm.id.charCodeAt(k);
        h = Math.imul(h, 16777619);
      }
      const variant = (h >>> 0) % 3;
      if (variant === 0) {
        // U-wing courtyard manor with parterre lawn & central fountain
        gardens.push({
          poly: rect(-0.48, -0.10, 0.48, 0.92),
          kind: 'garden',
          crossPaths: [[toW(0, -0.10 * halfS), toW(0, 0.92 * halfS)]],
        });
        volumes.push(
          { poly: rect(-0.96, -0.92, 0.96, -0.12), tone: 'main', isPrimary: true, ridgeAngle: angle },
          { poly: rect(-0.96, -0.14, -0.48, 0.90), tone: 'wing', ridgeAngle: crossAngle },
          { poly: rect(0.48, -0.14, 0.96, 0.90), tone: 'wing', ridgeAngle: crossAngle },
        );
        circles.push({
          pos: toW(0, 0.42 * halfS),
          r: Math.max(0.9, minSpan * 0.14),
          fill: safeColor(palette.waterFill, '#8ea8b5'),
          stroke: yStroke,
          strokeWeight: 0.6,
        });
      } else if (variant === 1) {
        // T-plan timber-and-stone manor hall with octagonal corner turret & twin gardens
        gardens.push(
          { poly: rect(-0.92, 0.06, -0.34, 0.90), kind: 'garden' },
          { poly: rect(0.34, 0.06, 0.92, 0.90), kind: 'stone' },
        );
        const turR = Math.max(1.3, minSpan * 0.24);
        volumes.push(
          { poly: rect(-0.96, -0.90, 0.96, 0.06), tone: 'main', isPrimary: true, ridgeAngle: angle },
          { poly: rect(-0.34, 0.04, 0.34, 0.92), tone: 'wing', ridgeAngle: crossAngle },
          { poly: regularPoly(0.72, -0.66, turR, turR, 8), tone: 'dome', isOctagon: true, ribs: radialRibs(0.72, -0.66, turR, turR, 4) },
        );
      } else {
        // L-wing carriage inn & cobbled yard with central wellhead
        gardens.push({ poly: rect(-0.14, 0.04, 0.94, 0.92), kind: 'stone' });
        volumes.push(
          { poly: rect(-0.96, -0.92, 0.94, 0.08), tone: 'main', isPrimary: true, ridgeAngle: angle },
          { poly: rect(-0.96, 0.06, -0.14, 0.92), tone: 'wing', ridgeAngle: crossAngle },
        );
        circles.push({
          pos: toW(0.42 * halfL, 0.48 * halfS),
          r: Math.max(0.95, minSpan * 0.14),
          fill: '#cab07a',
          stroke: bStroke,
          strokeWeight: 0.65,
        });
      }
      break;
    }
  }

  return { plinthPoly, gardens, volumes, awnings, lines, circles };
}
