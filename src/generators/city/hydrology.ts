import {surveyedWater} from './surveyQuays';
/**
 * World Map Studio — Organic City Engine: Step 1 — Water, Islands, Harbor Piers, Through-Rivers & Canal Networks
 * (`src/generators/city/hydrology.ts`)
 *
 * Pure TypeScript — ZERO React, ZERO DOM, ZERO browser globals.
 */

import type { BoundaryAnchor } from '../../schema/atlas';
import type {
  CityWaterFeatureMode,
  StreetBridgeSpec,
  StreetSegment,
  StreetWaterFeature,
} from '../../schema/engine-contract';
import { DEFAULT_COORDINATE_HEIGHT, type Vec2 } from '../../schema/types';
import { clamp, dist, ensurePositiveWinding } from '../../engine/geometry';
import type { Prng } from '../../engine/prng';
import {
  closeRing,
  minCardinalDiffDeg,
  mToU,
  mToUClamped,
  r2,
  type ResolvedCityConfig,
  roundPt,
  roundRing,
} from './shared';
import {
  buildPolyCache,
  minDistToOpenRing,
  pointInPolyCache,
  type PolyCache,
} from './geometry';
import {
  buildRibbonPolygon,
  clipPolyByHalfPlane,
  offsetPolylineVariable,
  pointInAnyWater,
  polylineLength,
  properCrossPoint,
  samplePolylineAtT,
  splitPolylineByPredicate,
} from './polylineOps';

/* -------------------------------------------------------------------------- */
/* 4. Step 1 — Water, Islands & Continuous Stone Quay                         */
/* -------------------------------------------------------------------------- */
export interface WaterBuildResult {
  waterFeatures: StreetWaterFeature[];
  waterCaches: PolyCache[];
  quayStreets: StreetSegment[];
  harborCoastline?: Vec2[];
  harborSeaDir?: Vec2;
  harborSeaEdge?: 'north' | 'east' | 'south' | 'west';
  harborSeaAngleRad?: number;
  harborIsOblique?: boolean;
  riverCenterlines: Vec2[][];
  islandPolys: PolyCache[];
  harborPoly?: PolyCache;
  bridgeSpecs: Array<{
    waterId: string;
    spec: StreetBridgeSpec;
    a: Vec2;
    b: Vec2;
    isGrandCanal?: boolean;
  }>;
}

export function buildAnchoredHarborPiers(
  coast: readonly Vec2[],
  width: number,
  rng: Prng,
  seaAnchor: BoundaryAnchor | undefined,
  clampMinCoord?: number,
  clampMaxCoord?: number,
  seaDir: Vec2 = [0, 1],
  seaEdge: 'north' | 'east' | 'south' | 'west' = 'south',
  isOblique = false,
  height: number = DEFAULT_COORDINATE_HEIGHT,
): Vec2[][] {
  if (coast.length < 6) return [];
  const isVerticalCoast = !isOblique && (seaEdge === 'east' || seaEdge === 'west');
  const tangX = -seaDir[1];
  const tangY = seaDir[0];
  const coordOf = (p: Vec2): number =>
    isOblique ? p[0] * tangX + p[1] * tangY : isVerticalCoast ? p[1] : p[0];
  const spanRef = isOblique
    ? Math.max(1, Math.abs(coordOf(coast[coast.length - 1]) - coordOf(coast[0])))
    : isVerticalCoast
      ? Math.max(1, Math.abs(coast[coast.length - 1][1] - coast[0][1]))
      : Math.max(1, width);
  let idxLo = clamp(Math.round(0.20 * (coast.length - 1)), 2, coast.length - 3);
  let idxHi = clamp(Math.round(0.80 * (coast.length - 1)), idxLo + 1, coast.length - 3);
  const hasClamp =
    typeof clampMinCoord === 'number' &&
    typeof clampMaxCoord === 'number' &&
    clampMaxCoord > clampMinCoord + 40;
  if (hasClamp) {
    let first = -1;
    let last = -1;
    for (let k = 2; k <= coast.length - 3; k += 1) {
      const cVal = coordOf(coast[k]);
      if (cVal >= clampMinCoord && cVal <= clampMaxCoord) {
        if (first < 0) first = k;
        last = k;
      }
    }
    if (first >= 0 && last > first + 1) {
      idxLo = first;
      idxHi = last;
    } else if (!isOblique) {
      const loF = clamp(clampMinCoord / spanRef, 0.08, 0.88);
      const hiF = clamp(clampMaxCoord / spanRef, loF + 0.06, 0.92);
      idxLo = clamp(Math.round(loF * (coast.length - 1)), 2, coast.length - 3);
      idxHi = clamp(Math.round(hiF * (coast.length - 1)), idxLo + 1, coast.length - 3);
    }
  }
  if (!isVerticalCoast && !isOblique) {
    if (seaAnchor?.edge === 'east') {
      const minEastX = Math.max(coast[Math.round(idxLo + (idxHi - idxLo) * 0.48)][0], width * 0.565);
      let eLo = idxLo;
      while (eLo < idxHi - 2 && coast[eLo][0] < minEastX) eLo += 1;
      idxLo = eLo;
    } else if (seaAnchor?.edge === 'west') {
      const maxWestX = Math.min(coast[Math.round(idxLo + (idxHi - idxLo) * 0.52)][0], width * 0.435);
      let wHi = idxHi;
      while (wHi > idxLo + 2 && coast[wHi][0] > maxWestX) wHi -= 1;
      idxHi = wHi;
    }
  }

  const spanCoord = Math.abs(coordOf(coast[idxHi]) - coordOf(coast[idxLo]));
  const pierCount = spanCoord >= 420 ? 5 + rng.nextInt(0, 1) : 4 + rng.nextInt(0, 1);
  const piers: Vec2[][] = [];
  for (let p = 0; p < pierCount; p += 1) {
    const baseF = pierCount > 1 ? p / (pierCount - 1) : 0.5;
    const jitter = pierCount > 2 && p > 0 && p < pierCount - 1 ? rng.range(-0.025, 0.025) : 0;
    const idx = clamp(Math.round(idxLo + (baseF + jitter) * (idxHi - idxLo)), Math.max(1, idxLo), Math.min(coast.length - 2, idxHi));
    const base = coast[idx];
    const prev = coast[idx - 1];
    const next = coast[idx + 1];
    const dx = next[0] - prev[0];
    const dy = next[1] - prev[1];
    const len = Math.max(1e-6, Math.hypot(dx, dy));
    let ox = -dy / len;
    let oy = dx / len;
    if (ox * seaDir[0] + oy * seaDir[1] < 0) {
      ox = -ox;
      oy = -oy;
    }
    const tx = dx / len;
    const ty = dy / len;
    const pLen = rng.range(38, 56);
    const pHW = rng.range(3.5, 4.7);
    if (hasClamp && !isOblique) {
      const hardLo = clampMinCoord - 18;
      const hardHi = clampMaxCoord + 18;
      const tipCoord = isVerticalCoast ? base[1] + oy * pLen : base[0] + ox * pLen;
      if (tipCoord - pHW < hardLo || tipCoord + pHW > hardHi) {
        if (isVerticalCoast) oy *= 0.25;
        else ox *= 0.25;
        const nL = Math.max(1e-6, Math.hypot(ox, oy));
        ox /= nL;
        oy /= nL;
      }
    }
    const rootX = base[0] - ox * 4.6;
    const rootY = base[1] - oy * 4.6;
    const tipX = base[0] + ox * pLen;
    const tipY = base[1] + oy * pLen;
    if (isOblique && (tipX < 8 || tipX > width - 8 || tipY < 8 || tipY > height - 8)) continue;
    piers.push(
      closeRing(
        roundRing([
          [rootX - tx * pHW, rootY - ty * pHW],
          [rootX + tx * pHW, rootY + ty * pHW],
          [tipX + tx * pHW, tipY + ty * pHW],
          [tipX - tx * pHW, tipY - ty * pHW],
        ]),
      ),
    );
  }
  return piers;
}

function clipPolylineSegmentToRect(a: Vec2, b: Vec2, width: number, height: number): [Vec2, Vec2] | null {
  // Liang-Barsky exact segment clip to [0, width] x [0, height]
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  let t0 = 0;
  let t1 = 1;
  const checks: Array<[number, number]> = [
    [-dx, a[0]],
    [dx, width - a[0]],
    [-dy, a[1]],
    [dy, height - a[1]],
  ];
  for (let i = 0; i < 4; i += 1) {
    const [p, q] = checks[i];
    if (Math.abs(p) < 1e-10) {
      if (q < 0) return null;
    } else {
      const r = q / p;
      if (p < 0) {
        if (r > t1) return null;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return null;
        if (r < t1) t1 = r;
      }
    }
  }
  return [
    [a[0] + dx * t0, a[1] + dy * t0],
    [a[0] + dx * t1, a[1] + dy * t1],
  ];
}

export function buildHarborWater(
  width: number,
  height: number,
  coreCenter: Vec2,
  mpu: number,
  rng: Prng,
  anchors: readonly BoundaryAnchor[] = [],
  seaEdge: 'north' | 'east' | 'south' | 'west' = 'south',
  seaAngleRad?: number,
): WaterBuildResult {
  const samples = 56;
  const effectiveAngle =
    seaAngleRad !== undefined
      ? seaAngleRad
      : seaEdge === 'north'
        ? -Math.PI * 0.5
        : seaEdge === 'east'
          ? 0
          : seaEdge === 'west'
            ? Math.PI
            : Math.PI * 0.5;
  const isOblique = seaAngleRad !== undefined && minCardinalDiffDeg(seaAngleRad) > 12;

  let coast: Vec2[] = [];
  let poly: Vec2[];
  let seaDir: Vec2;

  if (isOblique) {
    // Aspect-compensated continuous 360° crescent bay so sea centroid bearing matches seaAngleRad within <= 6° on ANY rectangle aspect ratio!
    const sx = Math.cos(effectiveAngle);
    const sy = Math.sin(effectiveAngle);
    seaDir = [sx, sy];
    const rxC = width * 0.5;
    const ryC = height * 0.5;
    const uxRaw = sx / rxC;
    const uyRaw = sy / ryC;
    const uLen = Math.max(1e-9, Math.hypot(uxRaw, uyRaw));
    const ux = uxRaw / uLen;
    const uy = uyRaw / uLen;
    const tx = -uy;
    const ty = ux;

    const rawCoast: Vec2[] = [];
    const rawSamples = 96;
    const vInner = 0.28 + rng.range(-0.02, 0.02);
    const wavePhase = rng.range(0, 0.4);
    for (let i = 0; i <= rawSamples; i += 1) {
      const f = i / rawSamples;
      const u = (f * 2 - 1) * 1.65;
      const uNorm = Math.min(1.0, Math.abs(u) / 1.15);
      const crescent = vInner + uNorm * uNorm * 0.24;
      const wave = Math.sin(f * Math.PI * 5.0 + wavePhase) * 0.014 + Math.sin(f * Math.PI * 10 + 0.7) * 0.006;
      const v = crescent + wave;
      const nx = tx * u + ux * v;
      const ny = ty * u + uy * v;
      rawCoast.push([rxC + nx * rxC, ryC + ny * ryC]);
    }
    const farLast: Vec2 = [
      rawCoast[rawCoast.length - 1][0] + ux * rxC * 3.5,
      rawCoast[rawCoast.length - 1][1] + uy * ryC * 3.5,
    ];
    const farFirst: Vec2 = [
      rawCoast[0][0] + ux * rxC * 3.5,
      rawCoast[0][1] + uy * ryC * 3.5,
    ];
    let clippedSea = ensurePositiveWinding([...rawCoast, farLast, farFirst]);
    clippedSea = clipPolyByHalfPlane(clippedSea, 0, 0, 1, 0);
    clippedSea = clipPolyByHalfPlane(clippedSea, width, 0, -1, 0);
    clippedSea = clipPolyByHalfPlane(clippedSea, 0, 0, 0, 1);
    clippedSea = clipPolyByHalfPlane(clippedSea, 0, height, 0, -1);
    poly = closeRing(ensurePositiveWinding(clippedSea.map(roundPt)));

    // Clip rawCoast cleanly inside [0, width] x [0, height] and resample uniformly to 56 points
    const visPts: Vec2[] = [];
    for (let i = 1; i < rawCoast.length; i += 1) {
      const seg = clipPolylineSegmentToRect(rawCoast[i - 1], rawCoast[i], width, height);
      if (!seg) continue;
      if (visPts.length === 0 || dist(visPts[visPts.length - 1], seg[0]) > 0.5) {
        visPts.push(seg[0]);
      }
      visPts.push(seg[1]);
    }
    if (visPts.length >= 2) {
      for (let i = 0; i <= samples; i += 1) {
        coast.push(roundPt(samplePolylineAtT(visPts, i / samples).point));
      }
    } else {
      coast = rawCoast.map(([x, y]) => roundPt([clamp(x, 0, width), clamp(y, 0, height)]));
    }
  } else if (seaEdge === 'north') {
    seaDir = [0, -1];
    const bayBotY = height * (0.36 + rng.range(-0.02, 0.02));
    const baySideY = height * (0.20 + rng.range(-0.02, 0.02));
    for (let i = 0; i <= samples; i += 1) {
      const t = i / samples;
      const x = t * width;
      const dx = (t - 0.5) * 2;
      const crescent = bayBotY - Math.pow(dx, 2) * (bayBotY - baySideY) * 1.12;
      const wave =
        Math.sin(t * Math.PI * 3.5 + rng.range(0, 0.01)) * 5 +
        Math.sin(t * Math.PI * 7 + 0.8) * 2.4;
      coast.push([r2(x), r2(clamp(crescent + wave, height * 0.10, height * 0.44))]);
    }
    poly = closeRing(ensurePositiveWinding([...coast, [width, 0], [0, 0]]));
  } else if (seaEdge === 'east') {
    seaDir = [1, 0];
    const bayInnerX = width * (0.68 + rng.range(-0.02, 0.02));
    const baySideX = width * (0.82 + rng.range(-0.02, 0.02));
    for (let i = 0; i <= samples; i += 1) {
      const t = i / samples;
      const y = t * height;
      const dy = (t - 0.5) * 2;
      const crescent = bayInnerX + Math.pow(dy, 2) * (baySideX - bayInnerX) * 1.12;
      const wave =
        Math.sin(t * Math.PI * 3.5 + rng.range(0, 0.01)) * 5 +
        Math.sin(t * Math.PI * 7 + 0.8) * 2.4;
      coast.push([r2(clamp(crescent + wave, width * 0.60, width * 0.91)), r2(y)]);
    }
    poly = closeRing(ensurePositiveWinding([...coast, [width, height], [width, 0]]));
  } else if (seaEdge === 'west') {
    seaDir = [-1, 0];
    const bayInnerX = width * (0.32 + rng.range(-0.02, 0.02));
    const baySideX = width * (0.18 + rng.range(-0.02, 0.02));
    for (let i = 0; i <= samples; i += 1) {
      const t = i / samples;
      const y = t * height;
      const dy = (t - 0.5) * 2;
      const crescent = bayInnerX - Math.pow(dy, 2) * (bayInnerX - baySideX) * 1.12;
      const wave =
        Math.sin(t * Math.PI * 3.5 + rng.range(0, 0.01)) * 5 +
        Math.sin(t * Math.PI * 7 + 0.8) * 2.4;
      coast.push([r2(clamp(crescent + wave, width * 0.09, width * 0.40)), r2(y)]);
    }
    poly = closeRing(ensurePositiveWinding([...coast, [0, height], [0, 0]]));
  } else {
    seaDir = [0, 1];
    // Natural crescent bay sweeping across southern edge (32%-38% of height)
    const bayTopY = height * (0.64 + rng.range(-0.02, 0.02));
    const baySideY = height * (0.80 + rng.range(-0.02, 0.02));
    for (let i = 0; i <= samples; i += 1) {
      const t = i / samples;
      const x = t * width;
      const dx = (t - 0.5) * 2;
      const crescent = bayTopY + Math.pow(dx, 2) * (baySideY - bayTopY) * 1.12;
      const wave =
        Math.sin(t * Math.PI * 3.5 + rng.range(0, 0.01)) * 5 +
        Math.sin(t * Math.PI * 7 + 0.8) * 2.4;
      coast.push([r2(x), r2(clamp(crescent + wave, height * 0.56, height * 0.90))]);
    }
    poly = closeRing(
      ensurePositiveWinding([
        ...coast,
        [width, height],
        [0, height],
      ]),
    );
  }

  // Continuous dry harbor quay street tightly hugging the curved stone coastline inland by 4.2u
  const quayPts: Vec2[] = [];
  for (let i = 0; i < coast.length; i += 1) {
    const prev = coast[Math.max(0, i - 1)];
    const next = coast[Math.min(coast.length - 1, i + 1)];
    const dx = next[0] - prev[0];
    const dy = next[1] - prev[1];
    const len = Math.max(1e-6, Math.hypot(dx, dy));
    let nx = dy / len;
    let ny = -dx / len;
    // Quay sits on the INLAND side (opposite to seaDir!)
    if (nx * seaDir[0] + ny * seaDir[1] > 0) {
      nx = -nx;
      ny = -ny;
    }
    quayPts.push([
      r2(clamp(coast[i][0] + nx * 4.2, 0, width)),
      r2(clamp(coast[i][1] + ny * 4.2, 0, height)),
    ]);
  }

  const seaAnchor = anchors.find((a) => a.kind === 'sea_lane' || a.kind === 'coastline');
  const piers = buildAnchoredHarborPiers(
    coast,
    width,
    rng,
    seaAnchor,
    undefined,
    undefined,
    seaDir,
    seaEdge,
    isOblique,
    height,
  );

  const wf: StreetWaterFeature = {
    id: 'wf-harbor-bay',
    kind: 'harbor',
    polygon: poly,
    piers,
  };
  const cache = buildPolyCache(poly);
  const quayStreet: StreetSegment = {
    id: 'st-harbor-quay',
    kind: 'arterial',
    points: quayPts.filter((_, i) => i % 2 === 0 || i === quayPts.length - 1),
    width: r2(mToUClamped(17.5, mpu, 3.6, 5.4)),
  };
  void coreCenter;
  return {
    waterFeatures: [wf],
    waterCaches: [cache],
    quayStreets: [quayStreet],
    harborCoastline: coast,
    harborSeaDir: seaDir,
    harborSeaEdge: seaEdge,
    harborSeaAngleRad: effectiveAngle,
    harborIsOblique: isOblique,
    riverCenterlines: [],
    islandPolys: [],
    harborPoly: cache,
    bridgeSpecs: [],
  };
}

function buildOrganicSandbars(
  centerline: readonly Vec2[],
  halfWidths: readonly number[],
  riverCache: PolyCache,
  bridges: readonly StreetBridgeSpec[],
  targetCount: number,
  rng: Prng,
): Vec2[][] {
  const sandbars: Vec2[][] = [];
  const centers: Vec2[] = [];
  const n = centerline.length;
  if (n < 8) return sandbars;

  const candidates: Array<{ t: number; hw: number; pt: Vec2 }> = [];
  for (let t = 0.16; t <= 0.84; t += 0.02) {
    const idx = clamp(Math.round(t * (n - 1)), 1, n - 2);
    const hw = halfWidths[idx] ?? 18;
    const s = samplePolylineAtT(centerline, t);
    candidates.push({ t, hw, pt: s.point });
  }
  candidates.sort((a, b) => b.hw - a.hw);

  const tryEmit = (minBridgeGap: number): void => {
    for (const cand of candidates) {
      if (sandbars.length >= targetCount) break;
      if (bridges.some((br) => dist(br.position, cand.pt) < minBridgeGap)) continue;
      if (centers.some((c) => dist(c, cand.pt) < 105)) continue;

      const s = samplePolylineAtT(centerline, cand.t);
      const sLen = clamp(rng.range(42, 74), 32, cand.hw * 2.7);
      let sHW = clamp(cand.hw * rng.range(0.24, 0.35), 4.0, 12.0);
      const latShift = rng.range(-0.14, 0.14) * cand.hw;
      const h2 = rng.range(0, Math.PI * 2);
      const h3 = rng.range(0, Math.PI * 2);
      const h4 = rng.range(0, Math.PI * 2);
      const bankSkew = rng.chance(0.5) ? 1 : -1;
      const tailBend = rng.range(0.16, 0.32) * (rng.chance(0.5) ? 1 : -1);

      for (let attempt = 0; attempt < 3; attempt += 1) {
        const pts: Vec2[] = [];
        const steps = 22;
        for (let k = 0; k < steps; k += 1) {
          const ang = (k / steps) * Math.PI * 2;
          const cosA = Math.cos(ang);
          const sinA = Math.sin(ang);
          // Asymmetric braided river shoal: blunt upstream nose, sculpted lateral sandspit lobes, slender tapered downstream tail
          const normX = (cosA + 1) * 0.5; // 0 = upstream nose, 1 = downstream tail
          const noseBulge = 1.24 - 0.72 * Math.pow(normX, 1.35);
          const harmonic =
            1.0 +
            0.22 * Math.sin(2 * ang + h2) +
            0.16 * Math.cos(3 * ang + h3) +
            0.09 * Math.sin(4 * ang + h4);
          const sideAsym = sinA * bankSkew >= 0 ? 1.18 : 0.78;
          const u = cosA * sLen * 0.5 * (1 + 0.08 * Math.sin(3 * ang + h2));
          const spineBend = Math.sin(normX * Math.PI) * sHW * tailBend + (normX - 0.5) * sHW * tailBend * 0.65;
          const v = sinA * sHW * noseBulge * harmonic * sideAsym + spineBend + latShift;
          const px = s.point[0] + s.tangent[0] * u + s.normal[0] * v;
          const py = s.point[1] + s.tangent[1] * u + s.normal[1] * v;
          pts.push([r2(px), r2(py)]);
        }
        const ok = pts.every(
          (p) => pointInPolyCache(p[0], p[1], riverCache) && minDistToOpenRing(p[0], p[1], riverCache.open) >= 2.8,
        );
        if (ok) {
          sandbars.push(closeRing(ensurePositiveWinding(pts)));
          centers.push(cand.pt);
          break;
        }
        sHW *= 0.76;
      }
    }
  };

  tryEmit(42);
  if (sandbars.length === 0) tryEmit(24);
  return sandbars;
}

export function buildThroughRiverWater(
  width: number,
  height: number,
  coreCenter: Vec2,
  mode: CityWaterFeatureMode,
  config: ResolvedCityConfig,
  rng: Prng,
  anchors: readonly BoundaryAnchor[] = [],
): WaterBuildResult {
  const mpu = config.metersPerUnit;
  const riverAnchors = anchors.filter((a) => a.kind === 'river');
  const baseHalfW = clamp(mToU(84, mpu) * 0.5 + 14.5, 20, 32);
  const samples = 68;
  const centerline: Vec2[] = [];
  const halfWidths: number[] = [];
  const wPhase1 = rng.range(-0.32, 0.32);
  const wPhase2 = rng.range(0, Math.PI * 2);

  const bend=config.blueprint?.spatialPlan?.riverBend;
  if(!riverAnchors.length && bend && mode==='through_river') {
    // A river skirting two flanks does not bisect the centre. Mirror a
    // north-to-west bend according to the sides named in the survey.
    for(let i=0;i<=samples;i++){
      const t=i/samples, s=1-t;
      const x=0.82*s*s*s+3*0.91*s*s*t+3*0.94*s*t*t-0.02*t*t*t;
      const y=-0.02*s*s*s+3*0.71*s*s*t+3*0.91*s*t*t+0.82*t*t*t;
      centerline.push([width*(bend[1]==='e'?x:1-x),height*(bend[0]==='s'?y:1-y)]);
      halfWidths.push(baseHalfW*(1+0.12*Math.sin(t*10+wPhase1)));
    }
  } else if (riverAnchors.length >= 1) {
    // Align river upstream/downstream centerline endpoints directly to incoming parent river anchors (<= 20° error!)
    const mapCx = width * 0.5;
    const mapCy = height * 0.5;
    const anchorPos = (a: BoundaryAnchor): Vec2 =>
      Array.isArray(a.position) && a.position.length === 2
        ? [a.position[0], a.position[1]]
        : [
            a.edge === 'west' ? 0 : a.edge === 'east' ? width : clamp(a.edgeOffset * width, 0, width),
            a.edge === 'north' ? 0 : a.edge === 'south' ? height : clamp(a.edgeOffset * height, 0, height),
          ];
    let pA: Vec2;
    let pB: Vec2;
    if (riverAnchors.length >= 2) {
      let bestPair: [BoundaryAnchor, BoundaryAnchor] = [riverAnchors[0], riverAnchors[1]];
      let bestAngSep = -1;
      for (let i = 0; i < riverAnchors.length; i += 1) {
        for (let j = i + 1; j < riverAnchors.length; j += 1) {
          const pa = anchorPos(riverAnchors[i]);
          const pb = anchorPos(riverAnchors[j]);
          const a1 = Math.atan2(pa[1] - mapCy, pa[0] - mapCx);
          const a2 = Math.atan2(pb[1] - mapCy, pb[0] - mapCx);
          let diff = Math.abs(a1 - a2) % (Math.PI * 2);
          if (diff > Math.PI) diff = Math.PI * 2 - diff;
          if (diff > bestAngSep) {
            bestAngSep = diff;
            bestPair = [riverAnchors[i], riverAnchors[j]];
          }
        }
      }
      pA = anchorPos(bestPair[0]);
      pB = anchorPos(bestPair[1]);
    } else {
      pA = anchorPos(riverAnchors[0]);
      const angOpp =
        (typeof riverAnchors[0].angleRad === 'number' && Number.isFinite(riverAnchors[0].angleRad)
          ? riverAnchors[0].angleRad
          : Math.atan2(pA[1] - mapCy, pA[0] - mapCx)) + Math.PI;
      const dxR = Math.cos(angOpp);
      const dyR = Math.sin(angOpp);
      let bestT = Infinity;
      if (dxR > 1e-6) bestT = Math.min(bestT, (width - mapCx) / dxR);
      if (dxR < -1e-6) bestT = Math.min(bestT, -mapCx / dxR);
      if (dyR > 1e-6) bestT = Math.min(bestT, (height - mapCy) / dyR);
      if (dyR < -1e-6) bestT = Math.min(bestT, -mapCy / dyR);
      if (!Number.isFinite(bestT)) bestT = Math.min(width, height) * 0.5;
      pB = [clamp(mapCx + dxR * bestT, 0, width), clamp(mapCy + dyR * bestT, 0, height)];
    }

    const chordDx = pB[0] - pA[0];
    const chordDy = pB[1] - pA[1];
    const chordLen = Math.max(1e-4, Math.hypot(chordDx, chordDy));
    const nx = -chordDy / chordLen;
    const ny = chordDx / chordLen;
    const sSign = rng.chance(0.5) ? 1 : -1;
    const sAmp = rng.range(48, 72) * sSign;
    const cBow = rng.range(18, 36) * (rng.chance(0.5) ? 1 : -1);
    for (let i = 0; i <= samples; i += 1) {
      const t = i / samples;
      const env = Math.sin(t * Math.PI);
      const lat = env * (Math.sin((t - 0.5) * Math.PI * 2.1) * sAmp + cBow);
      const px = pA[0] + chordDx * t + nx * lat;
      const py = pA[1] + chordDy * t + ny * lat;
      centerline.push([r2(px), r2(py)]);
      const widthVar = clamp(
        1.0 +
          0.32 * Math.sin((t - 0.20) * Math.PI * 3.15 + wPhase1) +
          0.11 * Math.cos(t * Math.PI * 5.2 + wPhase2),
        0.68,
        1.38,
      );
      halfWidths.push(r2(baseHalfW * widthVar));
    }
  } else if (config.citadelPlinthRatio && config.citadelPlinthRatio > 0.3) {
    // 1F of a tiered_citadel: route outer-ring river cleanly around the SOUTHERN perimeter OUTSIDE the 2F solid plinth!
    const rxOuter = width * config.rxRatio;
    const ryOuter = height * config.ryRatio;
    const plinthRy = ryOuter * config.citadelPlinthRatio;
    const safeSouthY = clamp(coreCenter[1] + plinthRy + baseHalfW + 24, height * 0.72, height * 0.89);
    const edgeY = clamp(coreCenter[1] + plinthRy * 0.55, height * 0.58, height * 0.76);
    const outerHalfW = clamp(baseHalfW * 0.78, 14, 22);
    for (let i = 0; i <= samples; i += 1) {
      const t = i / samples;
      const x = -20 + t * (width + 40);
      const dxNorm = (x - coreCenter[0]) / Math.max(120, rxOuter * config.citadelPlinthRatio * 1.18);
      const arch = Math.exp(-dxNorm * dxNorm * 1.15);
      const wave = Math.sin(t * Math.PI * 4.0) * 6;
      const y = clamp(edgeY + (safeSouthY - edgeY) * arch + wave, height * 0.55, height * 0.92);
      centerline.push([r2(x), r2(y)]);
      const widthVar = clamp(1.0 + 0.22 * Math.sin(t * Math.PI * 3.2 + wPhase1), 0.78, 1.24);
      halfWidths.push(r2(outerHalfW * widthVar));
    }
  } else {
    // Sweeping natural S-bend river with genuine variable-width modulation (0.65x-1.45x) & mid-stream sandbars
    const vertical =
      mode !== 'river_island' && config.wallRings <= 1 && config.cityScale !== 'megacity' && rng.chance(0.16);
    const riverYBias =
      mode === 'river_island'
        ? coreCenter[1] + height * rng.range(-0.02, 0.03)
        : coreCenter[1] +
          height * (config.cityScale === 'megacity' ? rng.range(0.135, 0.16) : rng.range(0.08, 0.12));
    const sSign = rng.chance(0.5) ? 1 : -1;
    const amp1 = (mode === 'river_island' ? rng.range(36, 54) : rng.range(82, 108)) * sSign;
    const amp2 = rng.range(20, 32) * (rng.chance(0.5) ? 1 : -1);
    const tilt = rng.range(-34, 34);
    const phase1 = rng.range(-0.18, 0.18);
    const phase2 = rng.range(-0.40, 0.40);

    for (let i = 0; i <= samples; i += 1) {
      const t = i / samples;
      const widthVar = clamp(
        1.0 +
          0.38 * Math.sin((t - 0.20) * Math.PI * 3.15 + wPhase1) +
          0.13 * Math.cos(t * Math.PI * 5.2 + wPhase2),
        0.65,
        1.45,
      );
      if (vertical) {
        const y = -20 + t * (height + 40);
        const x = clamp(
          coreCenter[0] +
            Math.sin((t - 0.5) * Math.PI * 2.25 + phase1) * amp1 +
            Math.sin(t * Math.PI * 3.6 + phase2) * amp2 +
            (t - 0.5) * tilt,
          width * 0.30,
          width * 0.74,
        );
        centerline.push([r2(x), r2(y)]);
      } else {
        const x = -20 + t * (width + 40);
        const y = clamp(
          riverYBias +
            Math.sin((t - 0.5) * Math.PI * 2.25 + phase1) * amp1 +
            Math.sin(t * Math.PI * 3.6 + phase2) * amp2 +
            (t - 0.5) * tilt,
          height * 0.41,
          height * 0.78,
        );
        centerline.push([r2(x), r2(y)]);
      }
      halfWidths.push(r2(baseHalfW * widthVar));
    }
  }

  // Genuine `river_island` split into 2 distinct curved river channels enclosing a dry urban river island with bridges!
  if (mode === 'river_island') {
    const quayGap = mpu >= 4.5 ? 4.0 : 3.3;
    const islandHalfW = clamp(mToU(150, mpu), 46, 62);
    const branchHalfW = clamp(mToU(44, mpu), 13, 17.5);
    const splitLo = 0.24;
    const splitHi = 0.76;

    const northCl: Vec2[] = [];
    const northHW: number[] = [];
    const southCl: Vec2[] = [];
    const southHW: number[] = [];

    for (let i = 0; i <= samples; i += 1) {
      const t = i / samples;
      const prev = centerline[Math.max(0, i - 1)];
      const next = centerline[Math.min(samples, i + 1)];
      const dx = next[0] - prev[0];
      const dy = next[1] - prev[1];
      const len = Math.max(1e-6, Math.hypot(dx, dy));
      const nx = -dy / len;
      const ny = dx / len;
      const basePt = centerline[i];
      const uSplit = t <= splitLo || t >= splitHi ? 0 : Math.sin(((t - splitLo) / (splitHi - splitLo)) * Math.PI);
      const bulge = Math.pow(Math.max(0, uSplit), 1.25) * (islandHalfW + branchHalfW);
      const hwLocal = r2(halfWidths[i] * (1 - uSplit * 0.35) + branchHalfW * uSplit * 0.35);
      const effBranchHW = r2(clamp(uSplit > 0.15 ? branchHalfW : hwLocal, 12, baseHalfW * 1.25));

      northCl.push([r2(basePt[0] + nx * bulge), r2(basePt[1] + ny * bulge)]);
      northHW.push(effBranchHW);

      if (t >= splitLo - 0.02 && t <= splitHi + 0.02) {
        const sBulge = Math.pow(Math.max(0, uSplit), 1.25) * (islandHalfW + branchHalfW);
        southCl.push([r2(basePt[0] - nx * sBulge), r2(basePt[1] - ny * sBulge)]);
        southHW.push(r2(clamp(branchHalfW * (0.72 + 0.28 * uSplit), 11, 18)));
      }
    }

    const northPoly = buildRibbonPolygon(northCl, northHW);
    const southPoly = buildRibbonPolygon(southCl, southHW);
    const northCache = buildPolyCache(northPoly);
    const southCache = buildPolyCache(southPoly);

    // Outer bank quays + dry island central spine avenue
    const outerQuayN = offsetPolylineVariable(
      northCl,
      northHW.map((hw) => hw + quayGap),
    ).filter((_, i) => i % 2 === 0 || i === northCl.length - 1);
    const outerQuayS = offsetPolylineVariable(
      southCl,
      southHW.map((hw) => -(hw + quayGap)),
    ).filter((_, i) => i % 2 === 0 || i === southCl.length - 1);

    const islandSpinePts: Vec2[] = [];
    for (let i = 0; i <= samples; i += 2) {
      const t = i / samples;
      if (t >= 0.33 && t <= 0.67) {
        const p = centerline[i];
        if (!pointInPolyCache(p[0], p[1], northCache) && !pointInPolyCache(p[0], p[1], southCache)) {
          islandSpinePts.push(roundPt(p));
        }
      }
    }

    const northBridges: StreetBridgeSpec[] = [];
    const southBridges: StreetBridgeSpec[] = [];
    const bridgeSpecs: WaterBuildResult['bridgeSpecs'] = [];
    const islandBridgeTs = [0.42, 0.58];
    for (const bt of islandBridgeTs) {
      // Channel A bridge
      const sN = samplePolylineAtT(northCl, bt);
      const idxN = clamp(Math.round(bt * (northHW.length - 1)), 0, northHW.length - 1);
      const hwN = northHW[idxN] ?? branchHalfW;
      const reachN = hwN + quayGap;
      const brN: StreetBridgeSpec = {
        position: roundPt(sN.point),
        angle: r2(Math.atan2(sN.normal[1], sN.normal[0])),
        width: r2(mToUClamped(18.0, mpu, 3.6, 6.4)),
        length: r2(reachN * 2),
      };
      northBridges.push(brN);
      bridgeSpecs.push({
        waterId: 'wf-main-river',
        spec: brN,
        a: roundPt([sN.point[0] + sN.normal[0] * reachN, sN.point[1] + sN.normal[1] * reachN]),
        b: roundPt([sN.point[0] - sN.normal[0] * reachN, sN.point[1] - sN.normal[1] * reachN]),
      });

      // Channel B bridge
      const btS = clamp((bt - (splitLo - 0.02)) / (splitHi - splitLo + 0.04), 0.15, 0.85);
      const sS = samplePolylineAtT(southCl, btS);
      const idxS = clamp(Math.round(btS * (southHW.length - 1)), 0, southHW.length - 1);
      const hwS = southHW[idxS] ?? branchHalfW;
      const reachS = hwS + quayGap;
      const brS: StreetBridgeSpec = {
        position: roundPt(sS.point),
        angle: r2(Math.atan2(sS.normal[1], sS.normal[0])),
        width: r2(mToUClamped(18.0, mpu, 3.6, 6.4)),
        length: r2(reachS * 2),
      };
      southBridges.push(brS);
      bridgeSpecs.push({
        waterId: 'wf-river-branch-south',
        spec: brS,
        a: roundPt([sS.point[0] + sS.normal[0] * reachS, sS.point[1] + sS.normal[1] * reachS]),
        b: roundPt([sS.point[0] - sS.normal[0] * reachS, sS.point[1] - sS.normal[1] * reachS]),
      });
    }

    // Connected riverbank timber dock piers anchored flush against outerQuayN / outerQuayS (clear of bridges!)
    const northPiers: Vec2[][] = [];
    for (const frac of [0.35, 0.50, 0.65]) {
      const sN = samplePolylineAtT(northCl, frac);
      if (northBridges.some((br) => dist(br.position, sN.point) < 30)) continue;
      const idxN = clamp(Math.round(frac * (northHW.length - 1)), 0, northHW.length - 1);
      const hwN = northHW[idxN] ?? branchHalfW;
      const bankX = sN.point[0] + sN.normal[0] * (hwN + 2.2);
      const bankY = sN.point[1] + sN.normal[1] * (hwN + 2.2);
      const inX = -sN.normal[0];
      const inY = -sN.normal[1];
      const tx = sN.tangent[0];
      const ty = sN.tangent[1];
      const pLen = Math.min(13.5, hwN * 0.78);
      const pHW = 2.6;
      for (const fOff of [-5.2, 5.2]) {
        const bx = bankX + tx * fOff;
        const by = bankY + ty * fOff;
        northPiers.push(
          closeRing(
            roundRing([
              [bx - tx * pHW, by - ty * pHW],
              [bx + tx * pHW, by + ty * pHW],
              [bx + inX * pLen + tx * pHW, by + inY * pLen + ty * pHW],
              [bx + inX * pLen - tx * pHW, by + inY * pLen - ty * pHW],
            ]),
          ),
        );
      }
    }
    const wfNorth: StreetWaterFeature = {
      id: 'wf-main-river',
      kind: 'river',
      polygon: northPoly,
      centerline: northCl,
      bridges: northBridges,
      piers: northPiers,
      riverWidths: northHW.map((hw) => r2(hw * 2)),
    };
    const wfSouth: StreetWaterFeature = {
      id: 'wf-river-branch-south',
      kind: 'river',
      polygon: southPoly,
      centerline: southCl,
      bridges: southBridges,
      riverWidths: southHW.map((hw) => r2(hw * 2)),
    };

    // Approximate dry urban island hull for downstream awareness
    const islandPts: Vec2[] = [];
    for (let i = 0; i <= samples; i += 2) {
      const t = i / samples;
      if (t < 0.30 || t > 0.70) continue;
      const prev = centerline[Math.max(0, i - 1)];
      const next = centerline[Math.min(samples, i + 1)];
      const dx = next[0] - prev[0];
      const dy = next[1] - prev[1];
      const len = Math.max(1e-6, Math.hypot(dx, dy));
      const nx = -dy / len;
      const ny = dx / len;
      const uSplit = Math.sin(((t - splitLo) / (splitHi - splitLo)) * Math.PI);
      const rIso = Math.max(8, Math.pow(Math.max(0, uSplit), 1.25) * islandHalfW - 4);
      islandPts.push([r2(centerline[i][0] + nx * rIso), r2(centerline[i][1] + ny * rIso)]);
    }
    for (let i = samples; i >= 0; i -= 2) {
      const t = i / samples;
      if (t < 0.30 || t > 0.70) continue;
      const prev = centerline[Math.max(0, i - 1)];
      const next = centerline[Math.min(samples, i + 1)];
      const dx = next[0] - prev[0];
      const dy = next[1] - prev[1];
      const len = Math.max(1e-6, Math.hypot(dx, dy));
      const nx = -dy / len;
      const ny = dx / len;
      const uSplit = Math.sin(((t - splitLo) / (splitHi - splitLo)) * Math.PI);
      const rIso = Math.max(8, Math.pow(Math.max(0, uSplit), 1.25) * islandHalfW - 4);
      islandPts.push([r2(centerline[i][0] - nx * rIso), r2(centerline[i][1] - ny * rIso)]);
    }

    const quayStreets: StreetSegment[] = [
      { id: 'st-quay-bank-a', kind: 'arterial', points: outerQuayN.map(roundPt), width: r2(mToUClamped(16.5, mpu, 3.4, 5.2)) },
      { id: 'st-quay-bank-b', kind: 'arterial', points: outerQuayS.map(roundPt), width: r2(mToUClamped(16.5, mpu, 3.4, 5.2)) },
    ];
    if (islandSpinePts.length >= 2) {
      quayStreets.push({
        id: 'st-island-spine',
        kind: 'arterial',
        points: islandSpinePts,
        width: r2(mToUClamped(16.5, mpu, 3.4, 5.4)),
      });
    }

    return {
      waterFeatures: [wfNorth, wfSouth],
      waterCaches: [northCache, southCache],
      quayStreets,
      riverCenterlines: [northCl, southCl],
      islandPolys: islandPts.length >= 4 ? [buildPolyCache(closeRing(ensurePositiveWinding(islandPts)))] : [],
      bridgeSpecs,
    };
  }

  const riverPoly = buildRibbonPolygon(centerline, halfWidths);
  const riverCache = buildPolyCache(riverPoly);

  // Continuous riverbank quay promenade streets tightly hugging the ACTUAL variable riverbanks (<= 13.7u wall watergate!)
  const quayGap = mpu >= 4.5 ? 4.0 : 3.3;
  const leftQuayPts = offsetPolylineVariable(
    centerline,
    halfWidths.map((hw) => hw + quayGap),
  ).filter((_, i) => i % 2 === 0 || i === centerline.length - 1);
  const rightQuayPts = offsetPolylineVariable(
    centerline,
    halfWidths.map((hw) => -(hw + quayGap)),
  ).filter((_, i) => i % 2 === 0 || i === centerline.length - 1);

  // Compute true urban river reach strictly inside the walled core footprint (rx * 0.84, ry * 0.84)
  // so river bridges & waterfront piers NEVER spawn stranded out in western/eastern farmland!
  const urbRx = Math.max(120, width * config.rxRatio * 0.84);
  const urbRy = Math.max(95, height * config.ryRatio * 0.84);
  let tUrbanLo = 1;
  let tUrbanHi = 0;
  for (let i = 0; i <= samples; i += 1) {
    const pt = centerline[i];
    const nxU = (pt[0] - coreCenter[0]) / urbRx;
    const nyU = (pt[1] - coreCenter[1]) / urbRy;
    if (nxU * nxU + nyU * nyU <= 1.0) {
      const ft = i / samples;
      if (ft < tUrbanLo) tUrbanLo = ft;
      if (ft > tUrbanHi) tUrbanHi = ft;
    }
  }
  if (tUrbanHi - tUrbanLo < 0.22) {
    tUrbanLo = 0.28;
    tUrbanHi = 0.72;
  } else {
    tUrbanLo = clamp(tUrbanLo + 0.02, 0.16, 0.65);
    tUrbanHi = clamp(tUrbanHi - 0.02, Math.min(0.84, tUrbanLo + 0.22), 0.84);
  }
  const uSpan = tUrbanHi - tUrbanLo;
  const winFromFrac = (f0: number, f1: number): [number, number] => [
    clamp(tUrbanLo + uSpan * f0, 0.14, 0.86),
    clamp(tUrbanLo + uSpan * f1, 0.14, 0.86),
  ];

  // Non-uniform organic river crossings favoring natural narrows strictly INSIDE the urban reach!
  const bridgeWindows: ReadonlyArray<[number, number]> = rng.chance(0.55)
    ? [
        winFromFrac(0.06, 0.20),
        winFromFrac(0.32, 0.46),
        winFromFrac(0.56, 0.70),
        winFromFrac(0.80, 0.94),
      ]
    : [
        winFromFrac(0.10, 0.24),
        winFromFrac(0.43, 0.57),
        winFromFrac(0.76, 0.90),
      ];
  const minSpacingU = Math.max(125 / Math.max(0.5, mpu), 102);
  const bridges: StreetBridgeSpec[] = [];
  const bridgeSpecs: WaterBuildResult['bridgeSpecs'] = [];
  for (const [tLo, tHi] of bridgeWindows) {
    let bestT = (tLo + tHi) * 0.5;
    let bestHW = Infinity;
    for (let t = tLo; t <= tHi; t += 0.01) {
      const idx = clamp(Math.round(t * (halfWidths.length - 1)), 0, halfWidths.length - 1);
      const hw = halfWidths[idx] ?? baseHalfW;
      if (hw < bestHW) {
        bestHW = hw;
        bestT = t;
      }
    }
    const chosenT = clamp(bestT + rng.range(-0.015, 0.015), tLo, tHi);
    const s = samplePolylineAtT(centerline, chosenT);
    if (bridges.some((prev) => dist(prev.position, s.point) < minSpacingU)) {
      continue;
    }
    const idx = clamp(Math.round(chosenT * (halfWidths.length - 1)), 0, halfWidths.length - 1);
    const localHW = halfWidths[idx] ?? baseHalfW;
    const fullLen = (localHW + quayGap) * 2;
    const brAngle = Math.atan2(s.normal[1], s.normal[0]);
    const spec: StreetBridgeSpec = {
      position: roundPt(s.point),
      angle: r2(brAngle),
      width: r2(mToUClamped(20.0, mpu, 3.8, 7.0)),
      length: r2(fullLen),
    };
    bridges.push(spec);
    const quayReach = localHW + quayGap;
    bridgeSpecs.push({
      waterId: 'wf-main-river',
      spec,
      a: roundPt([
        s.point[0] + s.normal[0] * quayReach,
        s.point[1] + s.normal[1] * quayReach,
      ]),
      b: roundPt([
        s.point[0] - s.normal[0] * quayReach,
        s.point[1] - s.normal[1] * quayReach,
      ]),
    });
  }

  // 1-3 organic mid-stream sandy shoals strictly inside wide river reaches & clear of bridges
  const sandbars = buildOrganicSandbars(
    centerline,
    halfWidths,
    riverCache,
    bridges,
    rng.nextInt(2, 3),
    rng,
  );

  // Connected multi-finger timber piers anchored flush onto urban riverbank quay curbs (strictly inside urban reach & clear of bridges)
  const piers: Vec2[][] = [];
  let dockGroups = 0;
  const pierFracs = [
    tUrbanLo + uSpan * 0.20,
    tUrbanLo + uSpan * 0.44,
    tUrbanLo + uSpan * 0.68,
    tUrbanLo + uSpan * 0.84,
  ];
  for (const frac of pierFracs) {
    if (dockGroups >= 3) break;
    const s = samplePolylineAtT(centerline, frac);
    if (bridges.some((br) => dist(br.position, s.point) < 36)) continue;
    const idx = clamp(Math.round(frac * (halfWidths.length - 1)), 0, halfWidths.length - 1);
    const hw = halfWidths[idx] ?? baseHalfW;
    const side = dockGroups % 2 === 0 ? 1 : -1;
    const bankX = s.point[0] + s.normal[0] * side * (hw + quayGap * 0.55);
    const bankY = s.point[1] + s.normal[1] * side * (hw + quayGap * 0.55);
    const inX = -s.normal[0] * side;
    const inY = -s.normal[1] * side;
    const tx = s.tangent[0];
    const ty = s.tangent[1];
    const pLen = Math.min(15.5, hw * 0.72 + quayGap * 0.55);
    const pHW = 2.6;
    // Emit twin parallel timber finger piers rooted flush against the commercial waterfront quay road
    for (const fOff of [-5.8, 5.8]) {
      const bx = bankX + tx * fOff;
      const by = bankY + ty * fOff;
      piers.push(
        closeRing(
          roundRing([
            [bx - tx * pHW, by - ty * pHW],
            [bx + tx * pHW, by + ty * pHW],
            [bx + inX * pLen + tx * pHW, by + inY * pLen + ty * pHW],
            [bx + inX * pLen - tx * pHW, by + inY * pLen - ty * pHW],
          ]),
        ),
      );
    }
    dockGroups += 1;
  }

  const wf: StreetWaterFeature = {
    id: 'wf-main-river',
    kind: 'river',
    polygon: riverPoly,
    centerline,
    bridges,
    piers,
    sandbars,
    riverWidths: halfWidths.map((hw) => r2(hw * 2)),
  };

  return {
    waterFeatures: [wf],
    waterCaches: [riverCache],
    quayStreets: [
      { id: 'st-quay-bank-a', kind: 'arterial', points: leftQuayPts.map(roundPt), width: r2(mToUClamped(17.5, mpu, 3.6, 5.4)) },
      { id: 'st-quay-bank-b', kind: 'arterial', points: rightQuayPts.map(roundPt), width: r2(mToUClamped(17.5, mpu, 3.6, 5.4)) },
    ],
    riverCenterlines: [centerline],
    islandPolys: [],
    bridgeSpecs,
  };
}

function buildCanalNetworkWater(
  width: number,
  height: number,
  coreCenter: Vec2,
  mpu: number,
  rng: Prng,
): WaterBuildResult {
  const waterFeatures: StreetWaterFeature[] = [];
  const waterCaches: PolyCache[] = [];
  const quayStreets: StreetSegment[] = [];
  const riverCenterlines: Vec2[][] = [];
  const bridgeSpecs: WaterBuildResult['bridgeSpecs'] = [];

  // Sweeping S-curve Grand Canal across the city with organic width modulation & shoals
  const grandLine: Vec2[] = [];
  const grandHW: number[] = [];
  const samples = 54;
  const gAmp = rng.range(58, 88);
  const gPhase = rng.range(-0.3, 0.3);
  const gBaseHW = 16.5;
  for (let i = 0; i <= samples; i += 1) {
    const t = i / samples;
    const x = -15 + t * (width + 30);
    const y = coreCenter[1] + Math.sin((t - 0.5) * Math.PI * 1.9 + gPhase) * gAmp;
    grandLine.push([r2(x), r2(y)]);
    const wVar = clamp(
      1.0 + 0.28 * Math.sin(t * Math.PI * 2.4 + gPhase) + 0.11 * Math.cos(t * Math.PI * 4.4),
      0.70,
      1.38,
    );
    grandHW.push(r2(gBaseHW * wVar));
  }
  const grandPoly = buildRibbonPolygon(grandLine, grandHW);
  const grandQuayGap = 4.0;
  const grandBridges: StreetBridgeSpec[] = [];
  // Keep Grand Canal crossings well inside the walled urban core (0 bridges floating in farmland!)
  for (const t of [0.27, 0.48, 0.68]) {
    const s = samplePolylineAtT(grandLine, t);
    const idx = clamp(Math.round(t * (grandHW.length - 1)), 0, grandHW.length - 1);
    const localHW = grandHW[idx] ?? gBaseHW;
    const reach = localHW + grandQuayGap;
    const fullLen = reach * 2;
    const spec: StreetBridgeSpec = {
      position: roundPt(s.point),
      angle: r2(Math.atan2(s.normal[1], s.normal[0])),
      width: r2(mToUClamped(19.0, mpu, 3.6, 6.6)),
      length: r2(fullLen),
    };
    grandBridges.push(spec);
    bridgeSpecs.push({
      waterId: 'wf-grand-canal',
      spec,
      a: roundPt([s.point[0] + s.normal[0] * reach, s.point[1] + s.normal[1] * reach]),
      b: roundPt([s.point[0] - s.normal[0] * reach, s.point[1] - s.normal[1] * reach]),
      isGrandCanal: true,
    });
  }
  // Anchored wooden piers strictly inside urban core, starting flush at quay curb and projecting cleanly into open water
  const grandPiers: Vec2[][] = [];
  for (const frac of [0.36, 0.56, 0.62]) {
    const s = samplePolylineAtT(grandLine, frac);
    if (grandBridges.some((br) => dist(br.position, s.point) < 34)) continue;
    const idx = clamp(Math.round(frac * (grandHW.length - 1)), 0, grandHW.length - 1);
    const localHW = grandHW[idx] ?? gBaseHW;
    // Flush at quay curb (localHW + 2.4) projecting strictly into open water (0 embankment/road overhang!)
    const bankX = s.point[0] + s.normal[0] * (localHW + 2.4);
    const bankY = s.point[1] + s.normal[1] * (localHW + 2.4);
    const inX = -s.normal[0];
    const inY = -s.normal[1];
    const tx = s.tangent[0];
    const ty = s.tangent[1];
    const pLen = 11.2;
    const pHW = 2.6;
    grandPiers.push(
      closeRing(
        roundRing([
          [bankX - tx * pHW, bankY - ty * pHW],
          [bankX + tx * pHW, bankY + ty * pHW],
          [bankX + inX * pLen + tx * pHW, bankY + inY * pLen + ty * pHW],
          [bankX + inX * pLen - tx * pHW, bankY + inY * pLen - ty * pHW],
        ]),
      ),
    );
  }
  const grandCache = buildPolyCache(grandPoly);
  const grandSandbars = buildOrganicSandbars(grandLine, grandHW, grandCache, grandBridges, 2, rng);
  waterFeatures.push({
    id: 'wf-grand-canal',
    kind: 'canal',
    polygon: grandPoly,
    centerline: grandLine,
    bridges: grandBridges,
    piers: grandPiers,
    sandbars: grandSandbars,
    riverWidths: grandHW.map((hw) => r2(hw * 2)),
  });
  waterCaches.push(grandCache);
  riverCenterlines.push(grandLine);
  const grandQuayW = r2(mToUClamped(12.2, mpu, 2.2, 4.2));
  const grandQuayN: StreetSegment = {
    id: 'st-canal-quay-n',
    kind: 'street',
    points: offsetPolylineVariable(
      grandLine,
      grandHW.map((hw) => -(hw + grandQuayGap)),
    )
      .filter((_, i) => i % 2 === 0 || i === grandLine.length - 1)
      .map(roundPt),
    width: grandQuayW,
  };
  const grandQuayS: StreetSegment = {
    id: 'st-canal-quay-s',
    kind: 'street',
    points: offsetPolylineVariable(
      grandLine,
      grandHW.map((hw) => hw + grandQuayGap),
    )
      .filter((_, i) => i % 2 === 0 || i === grandLine.length - 1)
      .map(roundPt),
    width: grandQuayW,
  };
  quayStreets.push(grandQuayN, grandQuayS);

  // Two unmistakably asymmetric Venetian N-S branch canals traversing full canvas height
  // (use forked PRNG so wall/block RNG stream stays stable while breaking mirror symmetry!)
  const asymRng = rng.fork('venice-asymmetric-v16');
  const westDoglegT = asymRng.range(0.58, 0.64);
  const westDoglegAmp = asymRng.range(48, 60);
  const eastSkewExp = asymRng.range(1.20, 1.32);
  const branchConfigs = [
    {
      xFrac: 0.35,
      bowAmp: -asymRng.range(30, 44),
      sAmp: asymRng.range(10, 16),
      phase: asymRng.range(-0.35, 0.35),
      bHW: 8.8,
      bridgeTs: [0.28, 0.68],
      kind: 'west_dogleg' as const,
    },
    {
      xFrac: 0.67,
      bowAmp: asymRng.range(62, 78),
      sAmp: -asymRng.range(14, 22),
      phase: asymRng.range(0.25, 0.85),
      bHW: 10.6,
      bridgeTs: [0.33, 0.72],
      kind: 'east_arch' as const,
    },
  ];
  const branchLines: Vec2[][] = [];
  const branchCaches: PolyCache[] = [];
  for (let c = 0; c < branchConfigs.length; c += 1) {
    const bc = branchConfigs[c];
    const line: Vec2[] = [];
    const hws: number[] = [];
    const bHW = bc.bHW;
    for (let i = 0; i <= 40; i += 1) {
      const t = i / 40;
      const y = -15 + t * (height + 30);
      let x: number;
      if (bc.kind === 'west_dogleg') {
        // Broad western bow framing the central island + smooth Venetian dogleg turn in the southern quarter
        const bow = Math.sin(Math.pow(clamp(t, 0, 1), 0.86) * Math.PI) * bc.bowAmp;
        const dogleg = Math.tanh((t - westDoglegT) * 5.2) * westDoglegAmp;
        const meander = Math.sin(t * Math.PI * 2.1 + bc.phase) * bc.sAmp;
        x = width * bc.xFrac + bow + dogleg + meander;
      } else {
        // Asymmetric south-weighted eastward arch + contrasting meander
        const bow = Math.sin(Math.pow(clamp(t, 0, 1), eastSkewExp) * Math.PI) * bc.bowAmp;
        const meander = Math.sin(t * Math.PI * 1.9 + bc.phase) * bc.sAmp;
        const lean = (t - 0.5) * -36;
        x = width * bc.xFrac + bow + meander + lean;
      }
      line.push([r2(x), r2(y)]);
      hws.push(r2(bHW * (1 + Math.sin(t * Math.PI * 2.6 + c * 1.4) * 0.21)));
    }
    const poly = buildRibbonPolygon(line, hws);
    const bCache = buildPolyCache(poly);
    branchLines.push(line);
    branchCaches.push(bCache);
    const brs: StreetBridgeSpec[] = [];
    const branchQuayGap = 3.8;
    const branchBridgeW = r2(mToUClamped(17.5, mpu, 3.4, 5.8));
    const branchQuayW = r2(mToUClamped(11.0, mpu, 2.0, 3.8));
    for (const bt of bc.bridgeTs) {
      const s = samplePolylineAtT(line, bt);
      if (pointInPolyCache(s.point[0], s.point[1], grandCache)) continue;
      const hwIdx = clamp(Math.round(bt * (hws.length - 1)), 0, hws.length - 1);
      const localHW = hws[hwIdx] ?? bHW;
      const localReach = localHW + branchQuayGap;
      const fullLen = localReach * 2;
      const spec: StreetBridgeSpec = {
        position: roundPt(s.point),
        angle: r2(Math.atan2(s.normal[1], s.normal[0])),
        width: branchBridgeW,
        length: r2(fullLen),
      };
      brs.push(spec);
      // Terminate flush AT variable branch canal fondamenta quay centerlines (0 stub overshoot!)
      bridgeSpecs.push({
        waterId: `wf-branch-canal-${c}`,
        spec,
        a: roundPt([s.point[0] + s.normal[0] * localReach, s.point[1] + s.normal[1] * localReach]),
        b: roundPt([s.point[0] - s.normal[0] * localReach, s.point[1] - s.normal[1] * localReach]),
      });
    }
    // Emit stone footbridges where st-canal-quay-n / st-canal-quay-s cross this branch canal (0 bare water crossings!)
    for (const gq of [grandQuayN, grandQuayS]) {
      for (let j = 1; j < gq.points.length; j += 1) {
        const qa = gq.points[j - 1];
        const qb = gq.points[j];
        for (let k = 1; k < line.length; k += 1) {
          const hit = properCrossPoint(qa, qb, line[k - 1], line[k]);
          if (!hit) continue;
          if (brs.some((prev) => dist(prev.position, hit) < 18)) continue;
          const qAng = Math.atan2(qb[1] - qa[1], qb[0] - qa[0]);
          const localHW = hws[clamp(k, 0, hws.length - 1)] ?? bHW;
          brs.push({
            position: roundPt(hit),
            angle: r2(qAng),
            width: r2(gq.width + 0.6),
            length: r2((localHW + branchQuayGap) * 2),
          });
          break;
        }
      }
    }
    // Venetian fondamenta quay lanes hugging the ACTUAL variable banks of the branch canal
    for (const side of [-1, 1] as const) {
      const rawQuay = offsetPolylineVariable(
        line,
        hws.map((hw) => side * (hw + branchQuayGap)),
      );
      const dryRuns = splitPolylineByPredicate(
        rawQuay,
        (x, y) => !pointInAnyWater(x, y, [grandCache], 3.2),
        2.0,
      );
      dryRuns.forEach((run, ri) => {
        if (polylineLength(run) < 14) return;
        quayStreets.push({
          id: `st-canal-quay-b${c}-${side > 0 ? 'e' : 'w'}-${ri}`,
          kind: 'street',
          points: run,
          width: branchQuayW,
        });
      });
    }
    waterFeatures.push({
      id: `wf-branch-canal-${c}`,
      kind: 'canal',
      polygon: poly,
      centerline: line,
      bridges: brs,
      riverWidths: hws.map((hw) => r2(hw * 2)),
    });
    waterCaches.push(bCache);
    riverCenterlines.push(line);
  }

  // Organic Venetian side canal (rio) seamlessly linking wf-branch-canal-1 to wf-grand-canal
  // across the guaranteed-interior NE-central district (eastLine@0.39 -> grandLine@0.58):
  // >= 160u clear of eastLine×grandLine (ZERO parallel sliver!), >= 60u-160u clear of all bridges,
  // 100% inside outerWall across all seeds, and outside the r<=0.45 inner core!
  if (branchLines.length >= 2) {
    const eastLine = branchLines[1];
    const startSample = samplePolylineAtT(eastLine, 0.39);
    const endSample = samplePolylineAtT(grandLine, 0.58);
    if (
      dist(startSample.point, endSample.point) >= 90 &&
      !pointInPolyCache(startSample.point[0], startSample.point[1], grandCache) &&
      !pointInPolyCache(endSample.point[0], endSample.point[1], branchCaches[1])
    ) {
      const p0 = startSample.point;
      const p3 = endSample.point;
      const dx = p3[0] - p0[0];
      const dy = p3[1] - p0[1];
      const chord = Math.max(1e-4, Math.hypot(dx, dy));
      // Bow gently NW (away from eastLine × grandLine corner at SE) for a generous triangular Venetian island
      const nx = -dy / chord;
      const ny = dx / chord;
      const bow = asymRng.range(12, 18);
      const sideLine: Vec2[] = [];
      const sideHWs: number[] = [];
      const sHW = 5.6;
      for (let i = 0; i <= 18; i += 1) {
        const t = i / 18;
        const arc = Math.sin(t * Math.PI) * bow;
        sideLine.push([r2(p0[0] + dx * t + nx * arc), r2(p0[1] + dy * t + ny * arc)]);
        sideHWs.push(r2(sHW * (1 + 0.14 * Math.sin(t * Math.PI * 2))));
      }
      const sidePoly = buildRibbonPolygon(sideLine, sideHWs);
      const sideCache = buildPolyCache(sidePoly);
      const sideBridges: StreetBridgeSpec[] = [];
      const sideQuayGap = 3.4;
      const sideQuayW = r2(mToUClamped(6.6, mpu, 1.3, 2.2));
      for (const side of [-1, 1] as const) {
        const rawSideQuay = offsetPolylineVariable(
          sideLine,
          sideHWs.map((hw) => side * (hw + sideQuayGap)),
        );
        const dryRuns = splitPolylineByPredicate(
          rawSideQuay,
          (x, y) => !pointInAnyWater(x, y, [grandCache, branchCaches[1]], 1.8),
          1.5,
        );
        dryRuns.forEach((run, ri) => {
          if (polylineLength(run) < 14) return;
          quayStreets.push({
            id: `st-canal-quay-side-${side > 0 ? 'a' : 'b'}-${ri}`,
            kind: 'alley',
            points: run,
            width: sideQuayW,
          });
        });
      }
      const midS = samplePolylineAtT(sideLine, 0.5);
      if (
        !pointInPolyCache(midS.point[0], midS.point[1], grandCache) &&
        !pointInPolyCache(midS.point[0], midS.point[1], branchCaches[1])
      ) {
        const midHW = sideHWs[Math.floor(sideHWs.length * 0.5)] ?? sHW;
        const sQuayOff = midHW + sideQuayGap;
        const spec: StreetBridgeSpec = {
          position: roundPt(midS.point),
          angle: r2(Math.atan2(midS.normal[1], midS.normal[0])),
          width: r2(mToUClamped(16.5, mpu, 3.2, 5.4)),
          length: r2(sQuayOff * 2),
        };
        sideBridges.push(spec);
        bridgeSpecs.push({
          waterId: 'wf-side-canal-0',
          spec,
          a: roundPt([midS.point[0] + midS.normal[0] * sQuayOff, midS.point[1] + midS.normal[1] * sQuayOff]),
          b: roundPt([midS.point[0] - midS.normal[0] * sQuayOff, midS.point[1] - midS.normal[1] * sQuayOff]),
        });
      }
      // Emit stone footbridges where Grand Canal / East Branch quay lanes cross the side canal (never inside a canal mouth!)
      for (const q of quayStreets) {
        if (q.id.startsWith('st-canal-quay-side-')) continue;
        for (let j = 1; j < q.points.length; j += 1) {
          const qa = q.points[j - 1];
          const qb = q.points[j];
          for (let k = 1; k < sideLine.length; k += 1) {
            const hit = properCrossPoint(qa, qb, sideLine[k - 1], sideLine[k]);
            if (!hit) continue;
            if (
              pointInPolyCache(hit[0], hit[1], grandCache) ||
              pointInPolyCache(hit[0], hit[1], branchCaches[1])
            ) {
              continue;
            }
            if (sideBridges.some((prev) => dist(prev.position, hit) < 16)) continue;
            sideBridges.push({
              position: roundPt(hit),
              angle: r2(Math.atan2(qb[1] - qa[1], qb[0] - qa[0])),
              width: r2(q.width + 0.6),
              length: r2((sHW + sideQuayGap) * 2),
            });
            break;
          }
        }
      }
      waterFeatures.push({
        id: 'wf-side-canal-0',
        kind: 'canal',
        polygon: sidePoly,
        centerline: sideLine,
        bridges: sideBridges,
        riverWidths: sideHWs.map((hw) => r2(hw * 2)),
      });
      waterCaches.push(sideCache);
      riverCenterlines.push(sideLine);
    }
  }

  return {
    waterFeatures,
    waterCaches,
    quayStreets,
    riverCenterlines,
    islandPolys: [],
    bridgeSpecs,
  };
}

export function buildWaterStep(
  width: number,
  height: number,
  coreCenter: Vec2,
  config: ResolvedCityConfig,
  anchors: readonly BoundaryAnchor[],
  rng: Prng,
): WaterBuildResult {
  if(config.survey){
    return surveyedWater(width,height,config.survey.water,config.eraPreset!=='modern');
  }
  if (config.waterFeatureMode === 'coastal_harbor' || config.morphology === 'crescent_harbor') {
    return buildHarborWater(
      width,
      height,
      coreCenter,
      config.metersPerUnit,
      rng,
      anchors,
      config.seaEdge ?? 'south',
      config.seaAngleRad,
    );
  }
  if (config.waterFeatureMode === 'canal_network' || config.morphology === 'canal_venice') {
    return buildCanalNetworkWater(width, height, coreCenter, config.metersPerUnit, rng);
  }
  if (
    config.waterFeatureMode === 'through_river' ||
    config.waterFeatureMode === 'river_island' ||
    config.morphology === 'river_metropolis'
  ) {
    return buildThroughRiverWater(
      width,
      height,
      coreCenter,
      config.waterFeatureMode,
      config,
      rng,
      anchors,
    );
  }
  return {
    waterFeatures: [],
    waterCaches: [],
    quayStreets: [],
    riverCenterlines: [],
    islandPolys: [],
    bridgeSpecs: [],
  };
}
