/**
 * World Map Studio — City Hydrology, 4-Direction Harbors, Walls, Gates & Moats
 * (`src/generators/city/cityHydrologyAndWalls.ts`)
 */

import type { BoundaryAnchor } from '../../schema/atlas';
import type {
  CityLandmarkRingHint,
  CityMorphology,
  CityWaterFeatureMode,
  StreetBridgeSpec,
  StreetLayoutScene,
  StreetSegment,
  StreetWallGate,
  StreetWallRing,
  StreetWaterFeature,
} from '../../schema/engine-contract';
import type { Vec2 } from '../../schema/types';
import {
  chaikinSmoothOpen,
  clamp,
  dist,
  ensurePositiveWinding,
  polygonCentroid,
} from '../../engine/geometry';
import type { Prng } from '../../engine/prng';
import {
  guidePolylineByTerrainAndTensor,
  type UrbanTensorField,
} from './cityRoadGraph';
import {
  bboxOfPts,
  bboxOutsidePolyBands,
  buildPolyCache,
  buildRibbonPolygon,
  buildWallSegCaches,
  closeRing,
  mToU,
  mToUClamped,
  minDistToOpenRing,
  offsetPolylineVariable,
  offsetRadialRing,
  pointInAnyWater,
  pointInPolyCache,
  polyCacheSegCloserThan,
  polyCacheWithinDist,
  polylineLength,
  polylineWithinDist,
  properCrossPoint,
  r2,
  roundPt,
  roundRing,
  samplePolylineAtT,
  stripClosingDuplicate,
  type BBox4,
  type PolyCache,
  type WallSegCache,
} from '../buildingSynthesizer';
import type { ResolvedCityConfig } from './cityConfigAndPalettes';
import { segIntersectParams, simplifyRdp, splitPolylineByPredicate } from './cityGeometry';

export interface WaterBuildResult {
  waterFeatures: StreetWaterFeature[];
  waterCaches: PolyCache[];
  quayStreets: StreetSegment[];
  harborCoastline?: Vec2[];
  riverCenterlines: Vec2[][];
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
  clampMinX?: number,
  clampMaxX?: number,
): Vec2[][] {
  let idxLo = clamp(Math.round(0.20 * (coast.length - 1)), 4, coast.length - 5);
  let idxHi = clamp(Math.round(0.80 * (coast.length - 1)), idxLo + 2, coast.length - 5);
  const hasClamp = typeof clampMinX === 'number' && typeof clampMaxX === 'number' && clampMaxX > clampMinX + 40;
  if (hasClamp) {
    // Map actual coastal wall-terminal X span directly onto coastline vertices (NEVER approximate with x/width!)
    let first = -1;
    let last = -1;
    for (let k = 4; k <= coast.length - 5; k += 1) {
      const cx = coast[k][0];
      if (cx >= clampMinX && cx <= clampMaxX) {
        if (first < 0) first = k;
        last = k;
      }
    }
    if (first >= 0 && last > first + 1) {
      idxLo = first;
      idxHi = last;
    } else {
      const loF = clamp(clampMinX / Math.max(1, width), 0.08, 0.88);
      const hiF = clamp(clampMaxX / Math.max(1, width), loF + 0.06, 0.92);
      idxLo = clamp(Math.round(loF * (coast.length - 1)), 4, coast.length - 5);
      idxHi = clamp(Math.round(hiF * (coast.length - 1)), idxLo + 2, coast.length - 5);
    }
  }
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

  const spanX = Math.abs(coast[idxHi][0] - coast[idxLo][0]);
  const pierCount = spanX >= 420 ? 5 + rng.nextInt(0, 1) : 4 + rng.nextInt(0, 1);
  const piers: Vec2[][] = [];
  for (let p = 0; p < pierCount; p += 1) {
    const baseF = pierCount > 1 ? p / (pierCount - 1) : 0.5;
    const jitter = pierCount > 2 && p > 0 && p < pierCount - 1 ? rng.range(-0.025, 0.025) : 0;
    const idx = clamp(Math.round(idxLo + (baseF + jitter) * (idxHi - idxLo)), idxLo, idxHi);
    const base = coast[idx];
    const prev = coast[idx - 1];
    const next = coast[idx + 1];
    const dx = next[0] - prev[0];
    const dy = next[1] - prev[1];
    const len = Math.max(1e-6, Math.hypot(dx, dy));
    let ox = -dy / len;
    let oy = dx / len;
    if (oy < 0) {
      ox = -ox;
      oy = -oy;
    }
    const tx = dx / len;
    const ty = dy / len;
    const pLen = rng.range(38, 56);
    const pHW = rng.range(3.5, 4.7);
    // Keep outer piers pointing cleanly seaward without tilting outside the coastal wall terminal X span
    if (hasClamp) {
      const hardLo = clampMinX - 18;
      const hardHi = clampMaxX + 18;
      const tipXRaw = base[0] + ox * pLen;
      if (tipXRaw - pHW < hardLo || tipXRaw + pHW > hardHi) {
        ox *= 0.25;
        const nL = Math.max(1e-6, Math.hypot(ox, oy));
        ox /= nL;
        oy /= nL;
      }
    }
    // Anchor root 4.6u inland flush into st-harbor-quay centerline (<= 1.0u gap, 0 floating beach gaps!)
    const rootX = base[0] - ox * 4.6;
    const rootY = base[1] - oy * 4.6;
    const tipX = base[0] + ox * pLen;
    const tipY = base[1] + oy * pLen;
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

export function buildHarborWater(
  width: number,
  height: number,
  coreCenter: Vec2,
  mpu: number,
  rng: Prng,
  anchors: readonly BoundaryAnchor[] = [],
): WaterBuildResult {
  const seaAnchor = anchors.find((a) => a.kind === 'sea_lane' || a.kind === 'coastline');
  const seaEdge: 'north' | 'south' | 'east' | 'west' = seaAnchor?.edge ?? 'south';
  const phaseJitter = rng.range(0, 0.01);
  const samples = 56;
  const coast: Vec2[] = [];
  let poly: Vec2[];
  const quayPts: Vec2[] = [];
  let piers: Vec2[][] = [];

  if (seaEdge === 'east' || seaEdge === 'west') {
    const isEast = seaEdge === 'east';
    const bayEdgeX = isEast
      ? width * (0.64 + rng.range(-0.02, 0.02))
      : width * (0.36 + rng.range(-0.02, 0.02));
    const baySideX = isEast
      ? width * (0.80 + rng.range(-0.02, 0.02))
      : width * (0.20 + rng.range(-0.02, 0.02));
    for (let i = 0; i <= samples; i += 1) {
      const t = i / samples; // 0 = north edge, 1 = south edge
      const y = t * height;
      const dy = (t - 0.5) * 2;
      const crescent = isEast
        ? bayEdgeX + dy * dy * (baySideX - bayEdgeX) * 1.12
        : bayEdgeX - dy * dy * (bayEdgeX - baySideX) * 1.12;
      const wave =
        Math.sin(t * Math.PI * 3.5 + phaseJitter) * 5 +
        Math.sin(t * Math.PI * 7 + 0.8) * 2.4;
      const x = isEast
        ? clamp(crescent + wave, width * 0.56, width * 0.90)
        : clamp(crescent - wave, width * 0.10, width * 0.44);
      coast.push([r2(x), r2(y)]);
    }
    poly = closeRing(
      ensurePositiveWinding(
        isEast
          ? [...coast, [width, height], [width, 0]]
          : [...coast, [0, height], [0, 0]],
      ),
    );
    const inlandSignX = isEast ? -1 : 1;
    const seaSignX = -inlandSignX;
    for (let i = 0; i < coast.length; i += 1) {
      const prev = coast[Math.max(0, i - 1)];
      const next = coast[Math.min(coast.length - 1, i + 1)];
      const dx = next[0] - prev[0];
      const dy = next[1] - prev[1];
      const len = Math.max(1e-6, Math.hypot(dx, dy));
      let nx = -dy / len;
      let ny = dx / len;
      if (nx * inlandSignX < 0) {
        nx = -nx;
        ny = -ny;
      }
      quayPts.push([r2(coast[i][0] + nx * 4.2), r2(coast[i][1] + ny * 4.2)]);
    }
    const idxLo = clamp(Math.round(0.20 * (coast.length - 1)), 4, coast.length - 5);
    const idxHi = clamp(Math.round(0.80 * (coast.length - 1)), idxLo + 2, coast.length - 5);
    const spanY = Math.abs(coast[idxHi][1] - coast[idxLo][1]);
    const pierCount = spanY >= 420 ? 5 + rng.nextInt(0, 1) : 4 + rng.nextInt(0, 1);
    for (let p = 0; p < pierCount; p += 1) {
      const baseF = pierCount > 1 ? p / (pierCount - 1) : 0.5;
      const jitter = pierCount > 2 && p > 0 && p < pierCount - 1 ? rng.range(-0.025, 0.025) : 0;
      const idx = clamp(Math.round(idxLo + (baseF + jitter) * (idxHi - idxLo)), idxLo, idxHi);
      const base = coast[idx];
      const prev = coast[idx - 1];
      const next = coast[idx + 1];
      const dx = next[0] - prev[0];
      const dy = next[1] - prev[1];
      const len = Math.max(1e-6, Math.hypot(dx, dy));
      let ox = -dy / len;
      let oy = dx / len;
      if (ox * seaSignX < 0) {
        ox = -ox;
        oy = -oy;
      }
      const tx = dx / len;
      const ty = dy / len;
      const pLen = rng.range(38, 56);
      const pHW = rng.range(3.5, 4.7);
      const rootX = base[0] - ox * 4.6;
      const rootY = base[1] - oy * 4.6;
      const tipX = base[0] + ox * pLen;
      const tipY = base[1] + oy * pLen;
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
  } else {
    const isNorth = seaEdge === 'north';
    const bayTopY = height * (0.64 + rng.range(-0.02, 0.02));
    const baySideY = height * (0.80 + rng.range(-0.02, 0.02));
    for (let i = 0; i <= samples; i += 1) {
      const t = i / samples; // 0 = west edge, 1 = east edge
      const x = t * width;
      const dx = (t - 0.5) * 2;
      const crescent = bayTopY + Math.pow(dx, 2) * (baySideY - bayTopY) * 1.12;
      const wave =
        Math.sin(t * Math.PI * 3.5 + phaseJitter) * 5 +
        Math.sin(t * Math.PI * 7 + 0.8) * 2.4;
      const southY = clamp(crescent + wave, height * 0.56, height * 0.90);
      coast.push([r2(x), r2(isNorth ? height - southY : southY)]);
    }
    poly = closeRing(
      ensurePositiveWinding(
        isNorth
          ? [...coast, [width, 0], [0, 0]]
          : [...coast, [width, height], [0, height]],
      ),
    );
    const inlandSignY = isNorth ? 1 : -1;
    const seaSignY = -inlandSignY;
    for (let i = 0; i < coast.length; i += 1) {
      const prev = coast[Math.max(0, i - 1)];
      const next = coast[Math.min(coast.length - 1, i + 1)];
      const dx = next[0] - prev[0];
      const dy = next[1] - prev[1];
      const len = Math.max(1e-6, Math.hypot(dx, dy));
      let nx = dy / len;
      let ny = -dx / len;
      if (ny * inlandSignY < 0) {
        nx = -nx;
        ny = -ny;
      }
      quayPts.push([r2(coast[i][0] + nx * 4.2), r2(coast[i][1] + ny * 4.2)]);
    }
    if (isNorth) {
      const idxLo = clamp(Math.round(0.20 * (coast.length - 1)), 4, coast.length - 5);
      const idxHi = clamp(Math.round(0.80 * (coast.length - 1)), idxLo + 2, coast.length - 5);
      const spanX = Math.abs(coast[idxHi][0] - coast[idxLo][0]);
      const pierCount = spanX >= 420 ? 5 + rng.nextInt(0, 1) : 4 + rng.nextInt(0, 1);
      for (let p = 0; p < pierCount; p += 1) {
        const baseF = pierCount > 1 ? p / (pierCount - 1) : 0.5;
        const jitter = pierCount > 2 && p > 0 && p < pierCount - 1 ? rng.range(-0.025, 0.025) : 0;
        const idx = clamp(Math.round(idxLo + (baseF + jitter) * (idxHi - idxLo)), idxLo, idxHi);
        const base = coast[idx];
        const prev = coast[idx - 1];
        const next = coast[idx + 1];
        const dx = next[0] - prev[0];
        const dy = next[1] - prev[1];
        const len = Math.max(1e-6, Math.hypot(dx, dy));
        let ox = -dy / len;
        let oy = dx / len;
        if (oy * seaSignY < 0) {
          ox = -ox;
          oy = -oy;
        }
        const tx = dx / len;
        const ty = dy / len;
        const pLen = rng.range(38, 56);
        const pHW = rng.range(3.5, 4.7);
        const rootX = base[0] - ox * 4.6;
        const rootY = base[1] - oy * 4.6;
        const tipX = base[0] + ox * pLen;
        const tipY = base[1] + oy * pLen;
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
    } else {
      piers = buildAnchoredHarborPiers(coast, width, rng, seaAnchor);
    }
  }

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
    riverCenterlines: [],
    harborPoly: cache,
    bridgeSpecs: [],
  };
}

export function buildOrganicSandbars(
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
): WaterBuildResult {
  void mode;
  const mpu = config.metersPerUnit;
  // Sweeping natural S-bend river with genuine variable-width modulation (0.65x-1.45x) & mid-stream sandbars
  const vertical = config.wallRings <= 1 && config.cityScale !== 'megacity' && rng.chance(0.16);
  const riverYBias =
    coreCenter[1] +
    height * (config.cityScale === 'megacity' ? rng.range(0.135, 0.16) : rng.range(0.08, 0.12));
  const sSign = rng.chance(0.5) ? 1 : -1;
  const amp1 = rng.range(82, 108) * sSign;
  const amp2 = rng.range(20, 32) * (rng.chance(0.5) ? 1 : -1);
  const tilt = rng.range(-34, 34);
  // Keep primary S-phase & width-modulation inflection squarely INSIDE the urban core (t ∈ [0.22..0.78])!
  const phase1 = rng.range(-0.18, 0.18);
  const phase2 = rng.range(-0.40, 0.40);
  const wPhase1 = rng.range(-0.32, 0.32);
  const wPhase2 = rng.range(0, Math.PI * 2);
  const baseHalfW = clamp(mToU(84, mpu) * 0.5 + 14.5, 20, 32);

  const samples = 68;
  const centerline: Vec2[] = [];
  const halfWidths: number[] = [];

  for (let i = 0; i <= samples; i += 1) {
    const t = i / samples;
    // Guarantees BOTH a wide basin and a natural narrow bridge-crossing reach inside the urban core [0.22..0.78]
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

  // Non-uniform organic river crossings favoring natural narrows (NOT evenly spaced band-aids!)
  const bridgeWindows: ReadonlyArray<[number, number]> = rng.chance(0.55)
    ? [
        [0.19, 0.26],
        [0.39, 0.46],
        [0.54, 0.61],
        [0.75, 0.83],
      ]
    : [
        [0.21, 0.29],
        [0.45, 0.54],
        [0.72, 0.81],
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
    // Terminate bridge approach strictly flush AT the variable riverbank quay centerlines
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

  // Crisp piers anchored flush onto riverbank quay curb extending into open river (clear of bridges)
  const piers: Vec2[][] = [];
  for (const frac of [0.27, 0.49, 0.67, 0.77]) {
    if (piers.length >= 3) break;
    const s = samplePolylineAtT(centerline, frac);
    if (bridges.some((br) => dist(br.position, s.point) < 34)) continue;
    const idx = clamp(Math.round(frac * (halfWidths.length - 1)), 0, halfWidths.length - 1);
    const hw = halfWidths[idx] ?? baseHalfW;
    const side = piers.length % 2 === 0 ? 1 : -1;
    // Start flush at quay water-side curb (hw + 2.4) so pier bridges the bank cleanly with 0 gap
    const bankX = s.point[0] + s.normal[0] * side * (hw + 2.4);
    const bankY = s.point[1] + s.normal[1] * side * (hw + 2.4);
    const inX = -s.normal[0] * side;
    const inY = -s.normal[1] * side;
    const tx = s.tangent[0];
    const ty = s.tangent[1];
    const pLen = 14.5;
    const pHW = 3.2;
    piers.push(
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
    bridgeSpecs,
  };
}

export function buildCanalNetworkWater(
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
    const waterFeatures=config.survey.water;
    const waterCaches=waterFeatures.map(f=>buildPolyCache(f.polygon));
    return {waterFeatures,waterCaches,quayStreets:[],bridgeSpecs:[],
      riverCenterlines:waterFeatures.flatMap(f=>f.centerline?[f.centerline]:[]),
      harborPoly:waterCaches[waterFeatures.findIndex(f=>f.kind==='harbor')]};
  }
  if (config.waterFeatureMode === 'coastal_harbor' || config.morphology === 'crescent_harbor') {
    return buildHarborWater(width, height, coreCenter, config.metersPerUnit, rng, anchors);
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
    );
  }
  return {
    waterFeatures: [],
    waterCaches: [],
    quayStreets: [],
    riverCenterlines: [],
    bridgeSpecs: [],
  };
}

/* -------------------------------------------------------------------------- */
/* 5. Step 2 — Organic Curved Walls + 10m–18m Patrol Buffer                   */
/* -------------------------------------------------------------------------- */

export function buildOrganicClosedHull(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  morphology: CityMorphology,
  hasHarbor: boolean,
  harborCoastline: readonly Vec2[] | undefined,
  rng: Prng,
  bounds?: { width: number; height: number; pad?: number },
  facetedInner = false,
): Vec2[] {
  const N = 84;
  if (morphology === 'imperial_grid') {
    // Crisp slightly chamfered rectilinear city wall (Chang'an / imperial capital)
    const pts: Vec2[] = [];
    const ch = Math.min(rx, ry) * 0.08;
    const corners: Vec2[] = [
      [cx - rx + ch, cy - ry],
      [cx + rx - ch, cy - ry],
      [cx + rx, cy - ry + ch],
      [cx + rx, cy + ry - ch],
      [cx + rx - ch, cy + ry],
      [cx - rx + ch, cy + ry],
      [cx - rx, cy + ry - ch],
      [cx - rx, cy - ry + ch],
    ];
    for (let i = 0; i < corners.length; i += 1) {
      const a = corners[i];
      const b = corners[(i + 1) % corners.length];
      const steps = i % 2 === 0 ? 18 : 3;
      for (let s = 0; s < steps; s += 1) {
        const t = s / steps;
        pts.push([r2(a[0] + (b[0] - a[0]) * t), r2(a[1] + (b[1] - a[1]) * t)]);
      }
    }
    return closeRing(ensurePositiveWinding(pts));
  }

  // Faceted irregular bastion-polygon inner/middle fortress trace (breaks smooth CAD egg ovals!)
  if (facetedInner) {
    const sides = 13 + rng.nextInt(0, 3);
    const p1 = rng.range(0, Math.PI * 2);
    const p2 = rng.range(0, Math.PI * 2);
    const p3 = rng.range(0, Math.PI * 2);
    const corners: Vec2[] = [];
    for (let i = 0; i < sides; i += 1) {
      const theta = (i / sides) * Math.PI * 2 + rng.range(-0.07, 0.07);
      const mod = clamp(
        1 +
          0.07 * Math.cos(theta + p1) +
          0.095 * Math.cos(2 * theta + p2) +
          0.075 * Math.cos(3 * theta + p3) +
          rng.range(-0.04, 0.04),
        0.84,
        1.22,
      );
      corners.push([r2(cx + Math.cos(theta) * rx * mod), r2(cy + Math.sin(theta) * ry * mod)]);
    }
    const pts: Vec2[] = [];
    const subPerSide = 6;
    for (let i = 0; i < corners.length; i += 1) {
      const a = corners[i];
      const b = corners[(i + 1) % corners.length];
      for (let s = 0; s < subPerSide; s += 1) {
        const t = s / subPerSide;
        pts.push([r2(a[0] + (b[0] - a[0]) * t), r2(a[1] + (b[1] - a[1]) * t)]);
      }
    }
    return closeRing(ensurePositiveWinding(pts));
  }

  // Smooth asymmetric terrain-aware Fourier curve (NO compass-drawn ellipse, NO nested ovals, NO jagged gear!)
  const p1 = rng.range(0, Math.PI * 2);
  const p2 = rng.range(0, Math.PI * 2);
  const p3 = rng.range(0, Math.PI * 2);
  const p4 = rng.range(0, Math.PI * 2);
  const p5 = rng.range(0, Math.PI * 2);
  const a1 = rng.range(0.05, 0.085);
  const a2 = rng.range(0.075, 0.118);
  const a3 = rng.range(0.055, 0.095);
  const a4 = rng.range(0.025, 0.052);
  const a5 = rng.range(0.012, 0.028);
  const skewX = rng.range(-0.08, 0.08);
  const skewY = rng.range(-0.06, 0.06);

  const pad = bounds?.pad ?? 48;
  const maxW = bounds ? bounds.width - pad : Infinity;
  const maxH = bounds ? bounds.height - pad : Infinity;

  // Determine actual coastal sea side (north/south/east/west) so ALL 4 harbor orientations
  // clamp strictly onto the INLAND side instead of crushing north ports into the sea!
  let harborSeaEdge: 'north' | 'south' | 'east' | 'west' | null = null;
  if (hasHarbor && harborCoastline && harborCoastline.length >= 2) {
    let minCX = Infinity;
    let maxCX = -Infinity;
    let minCY = Infinity;
    let maxCY = -Infinity;
    let sumCX = 0;
    let sumCY = 0;
    for (let k = 0; k < harborCoastline.length; k += 1) {
      const p = harborCoastline[k];
      if (p[0] < minCX) minCX = p[0];
      if (p[0] > maxCX) maxCX = p[0];
      if (p[1] < minCY) minCY = p[1];
      if (p[1] > maxCY) maxCY = p[1];
      sumCX += p[0];
      sumCY += p[1];
    }
    const spanX = maxCX - minCX;
    const spanY = maxCY - minCY;
    const avgCX = sumCX / harborCoastline.length;
    const avgCY = sumCY / harborCoastline.length;
    if (spanX >= spanY) {
      harborSeaEdge = avgCY < cy ? 'north' : 'south';
    } else {
      harborSeaEdge = avgCX < cx ? 'west' : 'east';
    }
  }

  const pts: Vec2[] = [];
  for (let i = 0; i < N; i += 1) {
    const theta = (i / N) * Math.PI * 2;
    const mod = Math.max(
      0.86,
      1 +
        a1 * Math.cos(theta + p1) +
        a2 * Math.cos(2 * theta + p2) +
        a3 * Math.cos(3 * theta + p3) +
        a4 * Math.cos(4 * theta + p4) +
        a5 * Math.cos(5 * theta + p5),
    );
    const localRx = rx * (1 + skewX * Math.sin(theta));
    const localRy = ry * (1 + skewY * Math.cos(theta));
    let px = cx + Math.cos(theta) * localRx * mod;
    let py = cy + Math.sin(theta) * localRy * mod;
    // Clamp outer walls strictly inside viewport bounds so North/East/South/West gates NEVER clip off-screen!
    if (bounds) {
      px = clamp(px, pad, maxW);
      py = clamp(py, pad, maxH);
    }
    // On crescent_harbor, smoothly clamp seaward arc onto dry INLAND side for all 4 cardinal sea edges!
    if (harborSeaEdge && harborCoastline && harborCoastline.length >= 2) {
      if (harborSeaEdge === 'south' || harborSeaEdge === 'north') {
        let shoreY: number | null = null;
        for (let k = 1; k < harborCoastline.length; k += 1) {
          const ca = harborCoastline[k - 1];
          const cb = harborCoastline[k];
          if (px >= Math.min(ca[0], cb[0]) - 2 && px <= Math.max(ca[0], cb[0]) + 2) {
            const t = Math.abs(cb[0] - ca[0]) > 1e-4 ? clamp((px - ca[0]) / (cb[0] - ca[0]), 0, 1) : 0.5;
            shoreY = ca[1] + (cb[1] - ca[1]) * t;
            break;
          }
        }
        if (shoreY !== null) {
          py = harborSeaEdge === 'south'
            ? Math.min(py, shoreY - 8)
            : Math.max(py, shoreY + 8);
        }
      } else {
        let shoreX: number | null = null;
        for (let k = 1; k < harborCoastline.length; k += 1) {
          const ca = harborCoastline[k - 1];
          const cb = harborCoastline[k];
          if (py >= Math.min(ca[1], cb[1]) - 2 && py <= Math.max(ca[1], cb[1]) + 2) {
            const t = Math.abs(cb[1] - ca[1]) > 1e-4 ? clamp((py - ca[1]) / (cb[1] - ca[1]), 0, 1) : 0.5;
            shoreX = ca[0] + (cb[0] - ca[0]) * t;
            break;
          }
        }
        if (shoreX !== null) {
          px = harborSeaEdge === 'east'
            ? Math.min(px, shoreX - 8)
            : Math.max(px, shoreX + 8);
        }
      }
    }
    pts.push([r2(px), r2(py)]);
  }
  return closeRing(ensurePositiveWinding(pts));
}

/**
 * Splits a closed wall ring into strictly DRY, ROAD-CLEAR polylines: every dense wall point inside
 * water (+ bank setback) or within the keep-out clearance of a quay / bridge corridor is removed,
 * so walls stop orthogonally at twin watergate / coastal bastion towers and never ride on a quay.
 */
export function clipWallRingAgainstHazards(
  closedRing: readonly Vec2[],
  waters: readonly PolyCache[],
  bankSetback: number,
  keepOut: ReadonlyArray<{ line: readonly Vec2[]; clearance: number; box: BBox4 }>,
  minSegLen = 26,
): { segments: Vec2[][]; towers: Vec2[] } {
  const open = stripClosingDuplicate(closedRing);
  const n = open.length;
  if (n < 3 || (waters.length === 0 && keepOut.length === 0)) return { segments: [], towers: [] };
  const edgeNearHazard = new Uint8Array(n);
  let anyNear = false;
  for (let i = 0; i < n; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % n];
    const eMinX = a[0] < b[0] ? a[0] : b[0];
    const eMaxX = a[0] > b[0] ? a[0] : b[0];
    const eMinY = a[1] < b[1] ? a[1] : b[1];
    const eMaxY = a[1] > b[1] ? a[1] : b[1];
    let near = false;
    for (let wi = 0; wi < waters.length; wi += 1) {
      if (!bboxOutsidePolyBands(eMinX, eMinY, eMaxX, eMaxY, bankSetback, waters[wi])) {
        near = true;
        break;
      }
    }
    if (!near) {
      for (let ki = 0; ki < keepOut.length; ki += 1) {
        const k = keepOut[ki];
        const c = k.clearance;
        if (eMaxX + c >= k.box.minX && eMinX - c <= k.box.maxX && eMaxY + c >= k.box.minY && eMinY - c <= k.box.maxY) {
          near = true;
          break;
        }
      }
    }
    if (near) {
      edgeNearHazard[i] = 1;
      anyNear = true;
    }
  }
  if (!anyNear) return { segments: [], towers: [] };
  const dense: Vec2[] = [];
  const denseDry: number[] = [];
  let anyWet = false;
  for (let i = 0; i < n; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % n];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    if (edgeNearHazard[i] === 0) {
      dense.push([a[0], a[1]]);
      denseDry.push(1);
      if (dx * dx + dy * dy > 1600) {
        dense.push([a[0] + dx * 0.5, a[1] + dy * 0.5]);
        denseDry.push(1);
      }
      continue;
    }
    const steps = Math.max(1, Math.ceil(Math.sqrt(dx * dx + dy * dy) / 1.5));
    for (let s = 0; s < steps; s += 1) {
      const t = s / steps;
      const px = a[0] + dx * t;
      const py = a[1] + dy * t;
      dense.push([px, py]);
      let wet = pointInAnyWater(px, py, waters, bankSetback);
      if (!wet) {
        for (let ki = 0; ki < keepOut.length; ki += 1) {
          const k = keepOut[ki];
          if (px < k.box.minX - k.clearance || px > k.box.maxX + k.clearance) continue;
          if (py < k.box.minY - k.clearance || py > k.box.maxY + k.clearance) continue;
          if (polylineWithinDist(px, py, k.line, k.clearance)) {
            wet = true;
            break;
          }
        }
      }
      denseDry.push(wet ? 0 : 1);
      if (wet) anyWet = true;
    }
  }
  if (!anyWet) return { segments: [], towers: [] };
  const m = dense.length;
  let startWet = 0;
  for (let i = 0; i < m; i += 1) {
    if (denseDry[i] === 0) {
      startWet = i;
      break;
    }
  }
  const segments: Vec2[][] = [];
  const towers: Vec2[] = [];
  let current: Vec2[] = [];
  for (let k = 0; k < m; k += 1) {
    const idx = (startWet + k) % m;
    if (denseDry[idx] === 1) {
      current.push(roundPt(dense[idx]));
    } else if (current.length > 0) {
      if (current.length >= 3 && polylineLength(current) >= minSegLen) {
        const simp = simplifyRdp(current, 0.2).map(roundPt);
        segments.push(simp);
        towers.push(simp[0], simp[simp.length - 1]);
      }
      current = [];
    }
  }
  if (current.length >= 3 && polylineLength(current) >= minSegLen) {
    const simp = simplifyRdp(current, 0.2).map(roundPt);
    segments.push(simp);
    towers.push(simp[0], simp[simp.length - 1]);
  }
  if (segments.length === 0) {
    return { segments: [], towers: [] };
  }
  return { segments, towers };
}

/**
 * Computes the OUTWARD wall normal angle (road crossing axis) expected by gatehouse & moat-bridge
 * renderers (towers flank along local Y = wall tangent; road & moat bridge run along local X).
 */
export function computeOutwardNormalAngle(
  p: Vec2,
  prev: Vec2,
  next: Vec2,
  ringCenter: Vec2,
  orthogonal: boolean,
): number {
  const dx = next[0] - prev[0];
  const dy = next[1] - prev[1];
  const len = Math.max(1e-6, Math.hypot(dx, dy));
  let nx = -dy / len;
  let ny = dx / len;
  if ((p[0] - ringCenter[0]) * nx + (p[1] - ringCenter[1]) * ny < 0) {
    nx = -nx;
    ny = -ny;
  }
  if (orthogonal) {
    if (Math.abs(nx) >= Math.abs(ny)) {
      return nx >= 0 ? 0 : Math.PI;
    }
    return ny >= 0 ? Math.PI * 0.5 : -Math.PI * 0.5;
  }
  return r2(Math.atan2(ny, nx));
}

export function computeImperialEwAxisY(coreY: number, outerRy: number): number {
  return r2(coreY + clamp(outerRy * 0.11, 34, 44));
}

export function buildWallsStep(
  width: number,
  height: number,
  coreCenter: Vec2,
  config: ResolvedCityConfig,
  water: WaterBuildResult,
  anchors: readonly BoundaryAnchor[],
  rng: Prng,
): {
  walls: StreetWallRing[];
  urbanBoundaryRing: Vec2[];
  wallSegCaches: WallSegCache[];
  patrolBufferU: number;
} {
  const rx = width * config.rxRatio;
  const ry = height * config.ryRatio;
  const patrolBufferU = mToUClamped(14, config.metersPerUnit, 4.5, 9.0);
  const isHarborCity = water.harborPoly !== undefined;

  const baseOuter = buildOrganicClosedHull(
    coreCenter[0],
    coreCenter[1],
    rx,
    ry,
    config.morphology,
    isHarborCity,
    water.harborCoastline,
    rng,
    { width, height, pad: 48 },
  );

  if (config.wallRings === 0) {
    return {
      walls: [],
      urbanBoundaryRing: baseOuter,
      wallSegCaches: [],
      patrolBufferU,
    };
  }

  const ringCount = config.wallRings;
  const roleMap: Record<number, CityLandmarkRingHint[]> = {
    1: ['outer'],
    2: ['outer', 'palace'],
    3: ['outer', 'inner', 'palace'],
  };
  const labelMap: Record<CityLandmarkRingHint, string> = {
    outer: '外郭城墙',
    middle: '中城墙',
    inner: '内城墙',
    palace: '宫城墙',
  };
  const ratiosByCount: Record<number, number[]> = {
    1: [1.0],
    2: [1.0, 0.5],
    3: [1.0, 0.64, 0.30],
  };

  const roles = roleMap[ringCount];
  const ratios = ratiosByCount[ringCount];
  const walls: StreetWallRing[] = [];
  const outerOpen = stripClosingDuplicate(baseOuter);

  const outerBBox = bboxOfPts(outerOpen);
  const outerMinX = outerBBox.minX;
  const outerMaxX = outerBBox.maxX;
  const outerMinY = outerBBox.minY;
  const outerMaxY = outerBBox.maxY;

  // Off-center historical expansion shift in BOTH X and Y for non-imperial morphologies
  // Keep megacity palace balanced enough that ALL 4 cardinal directions (N/S/E/W) span >= 10 urban block layers!
  const shiftSignX = rng.chance(0.5) ? 1 : -1;
  const roughPalaceX =
    config.morphology === 'imperial_grid'
      ? coreCenter[0]
      : config.cityScale === 'megacity'
        ? coreCenter[0] + shiftSignX * rx * rng.range(0.02, 0.045)
        : coreCenter[0] + shiftSignX * rx * rng.range(0.08, 0.14);
  let riverNorthSafeY = Infinity;
  let riverIsHorizontal = false;
  if (water.riverCenterlines.length > 0 && !isHarborCity) {
    const mainCl = water.riverCenterlines[0];
    const spanX = Math.max(...mainCl.map((p) => p[0])) - Math.min(...mainCl.map((p) => p[0]));
    const spanY = Math.max(...mainCl.map((p) => p[1])) - Math.min(...mainCl.map((p) => p[1]));
    riverIsHorizontal = spanX > spanY * 1.3;
    if (riverIsHorizontal) {
      const wf = water.waterFeatures[0];
      if (wf) {
        const palHalfSpan = rx * ratios[ringCount - 1] * 1.2;
        for (const p of wf.polygon) {
          if (Math.abs(p[0] - roughPalaceX) < palHalfSpan && p[1] > outerMinY + 60) {
            if (p[1] < riverNorthSafeY) riverNorthSafeY = p[1];
          }
        }
      }
    }
  }
  const palaceCenter: Vec2 =
    config.morphology === 'imperial_grid'
      ? [coreCenter[0], coreCenter[1] - ry * 0.03]
      : water.riverCenterlines.length > 0 && !isHarborCity
        ? [
            roughPalaceX,
            riverIsHorizontal && Number.isFinite(riverNorthSafeY)
              ? Math.max(
                  coreCenter[1] - ry * (config.cityScale === 'megacity' ? 0.14 : 0.24),
                  Math.min(coreCenter[1] - ry * 0.08, riverNorthSafeY - ry * ratios[ringCount - 1] - 24),
                )
              : coreCenter[1] - ry * 0.12,
          ]
        : [
            roughPalaceX,
            coreCenter[1] + (rng.chance(0.5) ? -1 : 1) * ry * (config.cityScale === 'megacity' ? 0.04 : rng.range(0.06, 0.12)),
          ];

  // Keep-out corridors fixed BEFORE walls: waterfront quays ONLY (never clip dry-land holes around bridges!)
  const keepOutBase: Array<{ line: Vec2[]; halfWidth: number }> = [];
  for (const q of water.quayStreets) keepOutBase.push({ line: q.points, halfWidth: q.width * 0.5 });
  const outerCacheShared = ringCount > 1 && config.morphology !== 'imperial_grid' ? buildPolyCache(outerOpen) : null;

  for (let r = 0; r < ringCount; r += 1) {
    const ratio = ratios[r];
    const role = roles[r];
    const frac = r / Math.max(1, ringCount - 1);
    const ringRx = rx * ratio;
    const ringRy = ry * ratio * (r === ringCount - 1 ? 0.90 : 0.96);
    let targetCx = r === 0 ? coreCenter[0] : coreCenter[0] + (palaceCenter[0] - coreCenter[0]) * frac;
    let targetCy = r === 0 ? coreCenter[1] : coreCenter[1] + (palaceCenter[1] - coreCenter[1]) * frac;
    if (r > 0) {
      // Keep inner/palace center safely inside the outer wall with >= 38u margin
      targetCx = clamp(targetCx, outerMinX + ringRx + 42, outerMaxX - ringRx - 42);
      targetCy = clamp(targetCy, outerMinY + ringRy + 42, outerMaxY - ringRy - 42);
      // On the palace ring of a horizontal-river city, bias upward onto the dry north bank while preserving >= 10 North tiers
      if (role === 'palace' && riverIsHorizontal && Number.isFinite(riverNorthSafeY)) {
        const dryMaxCy = riverNorthSafeY - ringRy - 20;
        const minBalancedCy = config.cityScale === 'megacity' ? coreCenter[1] - ry * 0.14 : outerMinY + ringRy + 32;
        if (dryMaxCy >= minBalancedCy) {
          targetCy = Math.min(targetCy, dryMaxCy);
        } else {
          targetCy = Math.max(minBalancedCy, Math.min(targetCy, dryMaxCy));
        }
      }
    }

    let ringPts: Vec2[];
    if (r === 0) {
      ringPts = baseOuter;
    } else if (config.morphology === 'imperial_grid') {
      ringPts = buildOrganicClosedHull(
        targetCx,
        targetCy,
        ringRx,
        ry * ratio * (r === ringCount - 1 ? 0.92 : 0.98),
        'imperial_grid',
        false,
        undefined,
        rng,
      );
    } else {
      // Faceted polygonal bastion fortress trace (NOT a smooth oval egg or concentric clone of outerOpen!)
      const rawInner = buildOrganicClosedHull(
        targetCx,
        targetCy,
        ringRx,
        ringRy,
        config.morphology,
        false,
        undefined,
        rng,
        undefined,
        true,
      );
      // Scale inner ring uniformly around target center if any vertex is outside outer wall
      const outerCache = outerCacheShared ?? buildPolyCache(outerOpen);
      const rawInnerOpen = stripClosingDuplicate(rawInner);
      const outerSafeR = outerCache.inSafeRadSq > 0 ? Math.sqrt(outerCache.inSafeRadSq) - 24 : -1;
      const outerSafeRSq = outerSafeR > 0 ? outerSafeR * outerSafeR : -1;
      const ocx = outerCache.cx;
      const ocy = outerCache.cy;
      let uniformS = 1.0;
      for (let k = 0; k <= 14; k += 1) {
        const s = 1 - k * 0.05;
        let allSafe = true;
        for (let vi = 0; vi < rawInnerOpen.length; vi += 1) {
          const x = rawInnerOpen[vi][0];
          const y = rawInnerOpen[vi][1];
          const tx = s === 1 ? x : targetCx + (x - targetCx) * s;
          const ty = s === 1 ? y : targetCy + (y - targetCy) * s;
          if (outerSafeRSq > 0) {
            const dx = tx - ocx;
            const dy = ty - ocy;
            if (dx * dx + dy * dy < outerSafeRSq) continue;
          }
          if (!pointInPolyCache(tx, ty, outerCache) || polyCacheWithinDist(tx, ty, outerCache, 24)) {
            allSafe = false;
            break;
          }
        }
        uniformS = s;
        if (allSafe) break;
      }
      ringPts = closeRing(
        ensurePositiveWinding(
          uniformS === 1
            ? rawInnerOpen.map(([x, y]) => [r2(x), r2(y)] as Vec2)
            : rawInnerOpen.map(([x, y]) => [
                r2(targetCx + (x - targetCx) * uniformS),
                r2(targetCy + (y - targetCy) * uniformS),
              ] as Vec2),
        ),
      );
    }

    const thicknessMeters = r === 0 ? 20 : r === 1 ? 16 : 13;
    const thickness = r2(mToUClamped(thicknessMeters, config.metersPerUnit, 2.8, 7.2));
    const wallHalf = thickness * 0.5;

    // Harbor & river walls terminate crisp right behind the tight waterfront quay (waterDist <= 13.5u & >= 3.06u wall<->quay clearance!)
    // Chunk long quay polylines into 10-pt sub-boxes so edgeNearHazard skips ~90% of dry wall arcs!
    const keepOut: Array<{ line: readonly Vec2[]; clearance: number; box: BBox4 }> = [];
    for (let ki = 0; ki < keepOutBase.length; ki += 1) {
      const k = keepOutBase[ki];
      const clearance = wallHalf + k.halfWidth + 3.06;
      const pts = k.line;
      if (pts.length <= 12) {
        keepOut.push({ line: pts, clearance, box: bboxOfPts(pts) });
      } else {
        for (let s0 = 0; s0 < pts.length - 1; s0 += 10) {
          const s1 = Math.min(pts.length, s0 + 11);
          const sub = pts.slice(s0, s1);
          keepOut.push({ line: sub, clearance, box: bboxOfPts(sub) });
        }
      }
    }
    // Drop tiny disconnected wall islands (< 155u outer, < 85u outer on multi-canal Venice so SE/corner arcs stay fortified!, < 290u inner)
    const isCanalCity = config.waterFeatureMode === 'canal_network' || config.morphology === 'canal_venice';
    const minSegLen = r === 0 ? (isCanalCity ? 85 : 155) : 290;
    const clipped = clipWallRingAgainstHazards(
      ringPts,
      water.waterCaches,
      isHarborCity ? 3.5 : 2.8,
      keepOut,
      minSegLen,
    );
    const openRing = stripClosingDuplicate(ringPts);
    if (
      clipped.segments.length === 0 &&
      water.waterCaches.length > 0 &&
      openRing.every((p) => pointInAnyWater(p[0], p[1], water.waterCaches, 0))
    ) {
      // Ring sits completely underwater — omit wall rather than drawing across water!
      continue;
    }
    const solidLines: Vec2[][] = clipped.segments.length > 0 ? clipped.segments : [closeRing(openRing)];
    const solidBoxes: BBox4[] = solidLines.map(bboxOfPts);
    const towers = clipped.towers;
    const isSolidSpot = (p: Vec2, towerClear: number): boolean => {
      const px = p[0];
      const py = p[1];
      let onSolid = false;
      for (let li = 0; li < solidLines.length; li += 1) {
        const sb = solidBoxes[li];
        if (px < sb.minX - 0.65 || px > sb.maxX + 0.65 || py < sb.minY - 0.65 || py > sb.maxY + 0.65) continue;
        if (polylineWithinDist(px, py, solidLines[li], 0.6)) {
          onSolid = true;
          break;
        }
      }
      if (!onSolid) return false;
      const tcSq = towerClear * towerClear;
      for (let ti = 0; ti < towers.length; ti += 1) {
        const dx = towers[ti][0] - px;
        const dy = towers[ti][1] - py;
        if (dx * dx + dy * dy < tcSq) return false;
      }
      return true;
    };

    const bastions: Vec2[] = [];
    const bastionStep = Math.max(4, Math.floor(openRing.length / (r === 0 ? 16 : r === 1 ? 12 : 8)));
    for (let i = 0; i < openRing.length; i += bastionStep) {
      const p = openRing[i];
      if (isSolidSpot(p, 10)) bastions.push(roundPt(p));
    }

    const hasMoat =
      r === 0 &&
      config.includeMoat &&
      !isHarborCity &&
      water.riverCenterlines.length === 0;
    const moatUnitScale = clamp(2.0 / Math.max(0.5, config.metersPerUnit), 0.36, 1.35);
    const moatInnerOff = thickness * 0.5 + Math.max(1.5, 3.2 * moatUnitScale);
    const moatOuterOff = thickness * 0.5 + Math.max(8.2, 14.5 * moatUnitScale);
    const moatInnerRing = hasMoat
      ? closeRing(offsetRadialRing(openRing, coreCenter[0], coreCenter[1], moatInnerOff).map(roundPt))
      : undefined;
    const moatOuterRing = hasMoat
      ? closeRing(offsetRadialRing(openRing, coreCenter[0], coreCenter[1], moatOuterOff).map(roundPt))
      : undefined;

    const gates: StreetWallGate[] = [];
    const ringCenterPt = polygonCentroid(openRing);
    const isOrth = config.morphology === 'imperial_grid';
    const impEwAxisY = isOrth ? computeImperialEwAxisY(coreCenter[1], (outerMaxY - outerMinY) * 0.5) : coreCenter[1];
    if (r === 0) {
      for (const anchor of anchors) {
        if (anchor.kind === 'air_lane') continue;
        // On open coastal harbors, sea lanes connect directly to the open bay piers (not the inland wall!)
        if (isHarborCity && (anchor.kind === 'sea_lane' || anchor.kind === 'coastline')) continue;
        const gateKind: StreetWallGate['kind'] =
          anchor.kind === 'railway'
            ? 'rail_gate'
            : anchor.kind === 'sea_lane' || anchor.kind === 'coastline' || anchor.kind === 'river'
              ? 'harbor_gate'
              : 'gate';
        const anchorPt: Vec2 =
          Array.isArray(anchor.position) && anchor.position.length === 2
            ? anchor.position
            : [
                anchor.edge === 'west' ? 0 : anchor.edge === 'east' ? width : clamp(anchor.edgeOffset * width, 0, width),
                anchor.edge === 'north' ? 0 : anchor.edge === 'south' ? height : clamp(anchor.edgeOffset * height, 0, height),
              ];
        const mapCx = width * 0.5;
        const mapCy = height * 0.5;
        const targetBearing = Math.atan2(anchorPt[1] - mapCy, anchorPt[0] - mapCx);
        const rayLen = Math.max(width, height) * 1.5;
        const rxRay = Math.cos(targetBearing) * rayLen;
        const ryRay = Math.sin(targetBearing) * rayLen;
        let gp: Vec2 | null = null;
        let edgePrev: Vec2 = openRing[0];
        let edgeNext: Vec2 = openRing[1 % openRing.length];
        let bestRayT = Infinity;
        for (let i = 0; i < openRing.length; i += 1) {
          const e0 = openRing[i];
          const e1 = openRing[(i + 1) % openRing.length];
          const sx = e1[0] - e0[0];
          const sy = e1[1] - e0[1];
          const denom = rxRay * sy - ryRay * sx;
          if (Math.abs(denom) <= 1e-8) continue;
          const qpx = e0[0] - mapCx;
          const qpy = e0[1] - mapCy;
          const t = (qpx * sy - qpy * sx) / denom;
          const u = (qpx * ryRay - qpy * rxRay) / denom;
          if (t > 0 && u >= -1e-6 && u <= 1 + 1e-6 && t < bestRayT) {
            bestRayT = t;
            const uc = clamp(u, 0, 1);
            gp = [e0[0] + sx * uc, e0[1] + sy * uc];
            edgePrev = e0;
            edgeNext = e1;
          }
        }
        if (!gp) continue;
        // If anchor ray landed in clipped water or on top of a watergate tower, snap to nearest solid wall vertex!
        if (!isSolidSpot(gp, 18)) {
          let snapIdx = -1;
          let snapD = 140;
          for (let i = 0; i < openRing.length; i += 1) {
            const p = openRing[i];
            if (!isSolidSpot(p, 26)) continue;
            const d = dist(p, gp);
            if (d < snapD) {
              snapD = d;
              snapIdx = i;
            }
          }
          if (snapIdx >= 0) {
            gp = openRing[snapIdx];
            edgePrev = openRing[(snapIdx - 1 + openRing.length) % openRing.length];
            edgeNext = openRing[(snapIdx + 1) % openRing.length];
          }
        }
        if (gates.some((g) => dist(g.position, gp!) < 20)) continue;
        const edgeLabel =
          anchor.edge === 'north' ? '北' : anchor.edge === 'south' ? '南' : anchor.edge === 'east' ? '东' : '西';
        gates.push({
          id: `gate-anchor-${anchor.id}`,
          name: anchor.label?.trim() || `${edgeLabel}${gateKind === 'rail_gate' ? '站口' : gateKind === 'harbor_gate' ? '水门' : '城门'}`,
          position: roundPt(gp),
          angle: computeOutwardNormalAngle(gp, edgePrev, edgeNext, ringCenterPt, isOrth),
          anchorId: anchor.id,
          kind: gateKind,
        });
      }

      // Imperial grid E-W symmetry invariant: align opposing West/East gates onto unified horizontal axes
      // so 东西长安大道 & every off-axis imperial avenue cross 朱雀御街 with 0.00u vertical jog!
      if (isOrth) {
        const flatChamfer = Math.min(outerMaxX - outerMinX, outerMaxY - outerMinY) * 0.055;
        const flatMinY = outerMinY + flatChamfer + 8;
        const flatMaxY = outerMaxY - flatChamfer - 8;
        const isWestWallGate = (g: StreetWallGate): boolean =>
          Math.abs(Math.cos(g.angle)) > 0.7 && Math.cos(g.angle) < 0 && g.position[0] < coreCenter[0];
        const isEastWallGate = (g: StreetWallGate): boolean =>
          Math.abs(Math.cos(g.angle)) > 0.7 && Math.cos(g.angle) > 0 && g.position[0] > coreCenter[0];
        const snapSideY = (g: StreetWallGate, newY: number): boolean => {
          const clampedY = r2(clamp(newY, flatMinY, flatMaxY));
          const wallX = isWestWallGate(g) ? r2(outerMinX) : r2(outerMaxX);
          const cand: Vec2 = [wallX, clampedY];
          if (!isSolidSpot(cand, 18)) return false;
          for (const other of gates) {
            if (other === g) continue;
            if (dist(other.position, cand) < 29.5) return false;
          }
          g.position = cand;
          g.angle = isWestWallGate(g) ? Math.PI : 0;
          return true;
        };

        const westGates = gates.filter(isWestWallGate);
        const eastGates = gates.filter(isEastWallGate);

        // 1. Snap any E/W gate within 36u of ceremonial 东西长安大道 axis directly onto impEwAxisY
        for (const g of [...westGates, ...eastGates]) {
          const dy = g.position[1] - impEwAxisY;
          if (Math.abs(dy) <= 36) {
            if (!snapSideY(g, impEwAxisY)) {
              // If another same-side gate already occupies impEwAxisY, step cleanly outside the 36u jog band
              snapSideY(g, impEwAxisY + (dy >= 0 ? 38 : -38));
            }
          }
        }

        // 2. Pair any opposing West & East gates whose |yW - yE| < 36u onto their exact shared Y axis
        for (const wg of westGates) {
          for (const eg of eastGates) {
            const dy = Math.abs(wg.position[1] - eg.position[1]);
            if (dy > 0.05 && dy < 36) {
              const sharedY = r2(clamp((wg.position[1] + eg.position[1]) * 0.5, flatMinY, flatMaxY));
              const targetY = Math.abs(sharedY - impEwAxisY) < 36 ? impEwAxisY : sharedY;
              const origW = wg.position;
              const origE = eg.position;
              const okW = snapSideY(wg, targetY);
              const okE = snapSideY(eg, targetY);
              if (!okW || !okE) {
                wg.position = origW;
                eg.position = origE;
                // Fallback: snap whichever side can move onto the other's exact Y
                if (!snapSideY(eg, wg.position[1])) {
                  snapSideY(wg, eg.position[1]);
                }
              }
            }
          }
        }
      }

      const cardinalSpecs: Array<{ name: string; angle: number }> = [
        { name: '北门', angle: -Math.PI * 0.5 },
        { name: '东门', angle: 0 },
        ...(!isHarborCity ? [{ name: '南门', angle: Math.PI * 0.5 }] : []),
        { name: '西门', angle: Math.PI },
      ];
      for (const cs of cardinalSpecs) {
        const probeX = isOrth
          ? cs.angle === 0
            ? outerMaxX
            : cs.angle === Math.PI
              ? outerMinX
              : coreCenter[0]
          : coreCenter[0] + Math.cos(cs.angle) * rx;
        const probeY = isOrth
          ? cs.angle === -Math.PI * 0.5
            ? outerMinY
            : cs.angle === Math.PI * 0.5
              ? outerMaxY
              : impEwAxisY
          : coreCenter[1] + Math.sin(cs.angle) * ry;
        let gp: Vec2 | null = null;
        let normAng = cs.angle;
        if (isOrth) {
          const exactPt: Vec2 = [r2(probeX), r2(probeY)];
          if (isSolidSpot(exactPt, 24)) {
            gp = exactPt;
            normAng = cs.angle;
          }
        }
        if (!gp) {
          let bestIdx = -1;
          let bestD = Infinity;
          for (let i = 0; i < openRing.length; i += 1) {
            const p = openRing[i];
            if (!isSolidSpot(p, 30)) continue;
            const d = dist(p, [probeX, probeY]);
            if (d < bestD && d < Math.max(rx, ry) * 0.55) {
              bestD = d;
              bestIdx = i;
            }
          }
          if (bestIdx < 0) continue;
          gp = openRing[bestIdx];
          const prev = openRing[(bestIdx - 1 + openRing.length) % openRing.length];
          const next = openRing[(bestIdx + 1) % openRing.length];
          normAng = computeOutwardNormalAngle(gp, prev, next, ringCenterPt, isOrth);
        }
        // On imperial_grid, ceremonial N/S/E/W axial gates MUST open unless an anchor gate is literally within MIN_GATE_GAP (29u)!
        const minCardSep = isOrth ? 29.5 : 92;
        if (gates.some((g) => dist(g.position, gp!) < minCardSep)) continue;
        // Never place a cardinal gate pointing straight into nearby water (prevents harbor/river ghost gates!)
        const outTest: Vec2 = [gp[0] + Math.cos(normAng) * 26, gp[1] + Math.sin(normAng) * 26];
        if (pointInAnyWater(outTest[0], outTest[1], water.waterCaches, 4)) continue;
        gates.push({
          id: `gate-card-${cs.name}`,
          name: cs.name,
          position: roundPt(gp),
          angle: normAng,
          kind: 'gate',
        });
      }
    } else if (isOrth) {
      // Imperial grid inner/palace ring: place strictly aligned N/S/E/W ceremonial gates AT exact axis coordinates
      // (0.00u offset from st-imp-axis-ns & st-imp-axis-ew so axial boulevards NEVER get chopped at inner gates!)
      const ob = bboxOfPts(openRing);
      const specs: Array<{ name: string; pos: Vec2; angle: number }> = [
        { name: r === ringCount - 1 ? '宫北门' : '内北门', pos: [r2(coreCenter[0]), r2(ob.minY)], angle: -Math.PI * 0.5 },
        { name: r === ringCount - 1 ? '宫东门' : '内东门', pos: [r2(ob.maxX), impEwAxisY], angle: 0 },
        { name: r === ringCount - 1 ? '宫南门' : '内南门', pos: [r2(coreCenter[0]), r2(ob.maxY)], angle: Math.PI * 0.5 },
        { name: r === ringCount - 1 ? '宫西门' : '内西门', pos: [r2(ob.minX), impEwAxisY], angle: Math.PI },
      ];
      for (let gi = 0; gi < specs.length; gi += 1) {
        const { name, pos, angle } = specs[gi];
        let gp: Vec2 | null = isSolidSpot(pos, 24) ? pos : null;
        if (!gp) {
          let bestD = Infinity;
          for (let i = 0; i < openRing.length; i += 1) {
            const p = openRing[i];
            if (!isSolidSpot(p, 24)) continue;
            const d = dist(p, pos);
            if (d < bestD) {
              bestD = d;
              gp = roundPt(p);
            }
          }
        }
        if (!gp || gates.some((g) => dist(g.position, gp!) < 28)) continue;
        gates.push({
          id: `gate-r${r}-${gi}`,
          name,
          position: gp,
          angle,
          kind: 'gate',
        });
      }
    }
    // Non-imperial inner/palace gates are opened strictly where real arterials traverse in enforceWallRoadContract!

    if (r === 0 && gates.length === 0) {
      for (let i = 0; i < openRing.length; i += 1) {
        const p = openRing[i];
        if (isSolidSpot(p, 28)) {
          const prev = openRing[(i - 1 + openRing.length) % openRing.length];
          const next = openRing[(i + 1) % openRing.length];
          gates.push({
            id: `gate-r${r}-fb`,
            name: `${labelMap[role]}门`,
            position: roundPt(p),
            angle: computeOutwardNormalAngle(p, prev, next, ringCenterPt, isOrth),
            kind: 'gate',
          });
          break;
        }
      }
    }

    walls.push({
      outerRing: ringPts,
      gates,
      thickness,
      ringRole: role,
      label: labelMap[role],
      ...(hasMoat ? { hasMoat: true, moatInnerRing, moatOuterRing } : {}),
      bastions,
      ...(clipped.segments.length > 0 ? { segments: clipped.segments } : {}),
      ...(clipped.towers.length > 0 ? { watergateTowers: clipped.towers } : {}),
    });
  }

  return {
    walls,
    urbanBoundaryRing: walls[0].outerRing,
    wallSegCaches: buildWallSegCaches(walls, patrolBufferU),
    patrolBufferU,
  };
}

/* -------------------------------------------------------------------------- */
/* 5b. Step 2b — Contiguous 6-Archetype Urban Zone Spatial Planner            */
/* -------------------------------------------------------------------------- */

export function buildCurvedArterial(
  a: Vec2,
  b: Vec2,
  orthogonal: boolean,
  bendAmt: number,
  rng: Prng,
  tensorField?: UrbanTensorField,
): Vec2[] {
  if (orthogonal) {
    return [roundPt(a), roundPt(b)];
  }
  if (tensorField) {
    const sign = rng.chance(0.5) ? 1 : -1;
    return guidePolylineByTerrainAndTensor(a, b, tensorField, {
      tensorInfluence: 0.34,
      bendBias: bendAmt * sign,
    });
  }
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len = Math.max(1e-6, Math.hypot(dx, dy));
  const nx = -dy / len;
  const ny = dx / len;
  const sign = rng.chance(0.5) ? 1 : -1;
  const mid1: Vec2 = [
    a[0] + dx * 0.34 + nx * bendAmt * sign,
    a[1] + dy * 0.34 + ny * bendAmt * sign,
  ];
  const mid2: Vec2 = [
    a[0] + dx * 0.68 + nx * bendAmt * 0.55 * sign,
    a[1] + dy * 0.68 + ny * bendAmt * 0.55 * sign,
  ];
  return chaikinSmoothOpen([a, mid1, mid2, b], 1).map(roundPt);
}

export function gateNormals(
  gate: StreetWallGate,
  ringCenter: Vec2,
  orthogonal: boolean,
): { out: Vec2; inn: Vec2 } {
  let nx = Math.cos(gate.angle);
  let ny = Math.sin(gate.angle);
  if ((gate.position[0] - ringCenter[0]) * nx + (gate.position[1] - ringCenter[1]) * ny < 0) {
    nx = -nx;
    ny = -ny;
  }
  if (orthogonal) {
    if (Math.abs(nx) >= Math.abs(ny)) {
      nx = Math.sign(nx) || 1;
      ny = 0;
    } else {
      nx = 0;
      ny = Math.sign(ny) || 1;
    }
  }
  return { out: [nx, ny], inn: [-nx, -ny] };
}

/**
 * Walks `pts` segment-by-segment at <= 1.5u resolution:
 * - First checks exact intersection with any quay street centerline; if hit BEFORE water,
 *   truncates STRICTLY AT that quay centerline point (zero overhang past the quay into water!).
 * - Otherwise, if any dense sample enters water (+ margin), truncates strictly BEFORE the water edge.
 */
export function truncatePolylineAtQuayOrWater(
  pts: readonly Vec2[],
  quayStreets: readonly StreetSegment[],
  waterCaches: readonly PolyCache[],
  waterMargin: number,
): { points: Vec2[]; hitQuay: boolean; hitWater: boolean } {
  if (pts.length < 2) return { points: pts.slice(), hitQuay: false, hitWater: false };
  const out: Vec2[] = [roundPt(pts[0])];
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1];
    const b = pts[i];
    const segLen = dist(a, b);
    if (segLen < 1e-6) continue;

    // 1. Earliest exact intersection with any quay street centerline
    let bestQuayT = Infinity;
    let bestQuayPt: Vec2 | null = null;
    for (const qs of quayStreets) {
      const qp = qs.points;
      for (let k = 1; k < qp.length; k += 1) {
        const hit = segIntersectParams(a[0], a[1], b[0], b[1], qp[k - 1][0], qp[k - 1][1], qp[k][0], qp[k][1]);
        if (hit && hit[0] < bestQuayT && hit[0] > 1e-4) {
          bestQuayT = hit[0];
          bestQuayPt = [a[0] + (b[0] - a[0]) * hit[0], a[1] + (b[1] - a[1]) * hit[0]];
        }
      }
    }

    // 2. Earliest dense water hit along [a, b]
    let bestWaterT = Infinity;
    let lastDryPt: Vec2 = a;
    if (waterCaches.length > 0) {
      const steps = Math.max(2, Math.ceil(segLen / 1.5));
      for (let s = 1; s <= steps; s += 1) {
        const t = s / steps;
        const px = a[0] + (b[0] - a[0]) * t;
        const py = a[1] + (b[1] - a[1]) * t;
        if (pointInAnyWater(px, py, waterCaches, waterMargin)) {
          bestWaterT = t;
          break;
        }
        lastDryPt = [px, py];
      }
    }

    if (bestQuayPt && bestQuayT <= bestWaterT + 0.02) {
      const qp = roundPt(bestQuayPt);
      if (dist(out[out.length - 1], qp) > 0.4) out.push(qp);
      return { points: out, hitQuay: true, hitWater: false };
    }
    if (bestWaterT < Infinity) {
      const dp = roundPt(lastDryPt);
      if (dist(out[out.length - 1], dp) > 0.4) out.push(dp);
      return { points: out, hitQuay: false, hitWater: true };
    }
    out.push(roundPt(b));
  }
  return { points: out, hitQuay: false, hitWater: false };
}

export function pointInAnyBridgeDeck(px: number, py: number, bridges: readonly StreetBridgeSpec[]): boolean {
  for (let i = 0; i < bridges.length; i += 1) {
    const br = bridges[i];
    const halfLen = (br.length ?? Math.max(18, br.width * 2.5)) * 0.5 + 3.5;
    const halfW = Math.max(2.4, br.width * 0.5) + 3.5;
    const dx = px - br.position[0];
    const dy = py - br.position[1];
    const c = Math.cos(br.angle);
    const s = Math.sin(br.angle);
    if (Math.abs(dx * c + dy * s) <= halfLen && Math.abs(-dx * s + dy * c) <= halfW) return true;
  }
  return false;
}

/**
 * Final water-crossing safety pass: ensures ZERO non-elevated street segments enter any water
 * polygon without a matching StreetBridgeSpec (sampling at <= 1.5u resolution).
 */
export function ensureZeroBareWaterCrossings(layout: StreetLayoutScene): void {
  const moatWalls = (layout.walls ?? [])
    .filter((w) => w.hasMoat && w.moatOuterRing && w.moatOuterRing.length >= 3 && w.moatInnerRing && w.moatInnerRing.length >= 3)
    .map((w) => ({
      outer: buildPolyCache(w.moatOuterRing!),
      inner: buildPolyCache(w.moatInnerRing!),
      gates: w.gates ?? [],
      gateClear: Math.max((w.thickness ?? 8) * 0.5 + 18, 26),
    }));
  if (layout.waterFeatures.length === 0 && moatWalls.length === 0) return;
  const waters = layout.waterFeatures.map((wf) => buildPolyCache(wf.polygon)).filter((w) => w.open.length >= 3);
  if (waters.length === 0 && moatWalls.length === 0) return;
  const pointInAnyMoat = (px: number, py: number): boolean => {
    for (let mi = 0; mi < moatWalls.length; mi += 1) {
      const mw = moatWalls[mi];
      if (!pointInPolyCache(px, py, mw.outer) || pointInPolyCache(px, py, mw.inner)) continue;
      let nearGateBridge = false;
      for (let gi = 0; gi < mw.gates.length; gi += 1) {
        const gp = mw.gates[gi].position;
        if (Math.hypot(px - gp[0], py - gp[1]) <= mw.gateClear) {
          nearGateBridge = true;
          break;
        }
      }
      if (!nearGateBridge) return true;
    }
    return false;
  };
  let wMinX = Infinity;
  let wMinY = Infinity;
  let wMaxX = -Infinity;
  let wMaxY = -Infinity;
  for (let wi = 0; wi < waters.length; wi += 1) {
    const wc = waters[wi];
    if (wc.minX < wMinX) wMinX = wc.minX;
    if (wc.maxX > wMaxX) wMaxX = wc.maxX;
    if (wc.minY < wMinY) wMinY = wc.minY;
    if (wc.maxY > wMaxY) wMaxY = wc.maxY;
  }
  for (let mi = 0; mi < moatWalls.length; mi += 1) {
    const oc = moatWalls[mi].outer;
    if (oc.minX < wMinX) wMinX = oc.minX;
    if (oc.maxX > wMaxX) wMaxX = oc.maxX;
    if (oc.minY < wMinY) wMinY = oc.minY;
    if (oc.maxY > wMaxY) wMaxY = oc.maxY;
  }
  const allBridges: StreetBridgeSpec[] = layout.waterFeatures.flatMap((wf) => wf.bridges ?? []);
  const out: StreetSegment[] = [];
  for (const st of layout.streets) {
    if (st.elevated || st.points.length < 2) {
      out.push(st);
      continue;
    }
    const isQuay = st.id.includes('quay');
    const sb = bboxOfPts(st.points);
    if (sb.maxX + 1.0 < wMinX || sb.minX - 1.0 > wMaxX || sb.maxY + 1.0 < wMinY || sb.minY - 1.0 > wMaxY) {
      out.push(st);
      continue;
    }
    let touchesAnyWaterBox = false;
    for (let wi = 0; wi < waters.length; wi += 1) {
      if (!bboxOutsidePolyBands(sb.minX, sb.minY, sb.maxX, sb.maxY, 1.0, waters[wi])) {
        touchesAnyWaterBox = true;
        break;
      }
    }
    if (!touchesAnyWaterBox && moatWalls.length > 0) {
      for (let mi = 0; mi < moatWalls.length; mi += 1) {
        if (!bboxOutsidePolyBands(sb.minX, sb.minY, sb.maxX, sb.maxY, 1.0, moatWalls[mi].outer)) {
          touchesAnyWaterBox = true;
          break;
        }
      }
    }
    if (!touchesAnyWaterBox) {
      out.push(st);
      continue;
    }
    // Fast check: for straight 2-point chords, verify endpoints & segment-polygon intersection before sampling
    if (st.points.length === 2 && moatWalls.length === 0) {
      const a = st.points[0];
      const b = st.points[1];
      let touchesWet = false;
      for (let wi = 0; wi < waters.length; wi += 1) {
        const wc = waters[wi];
        if (bboxOutsidePolyBands(sb.minX, sb.minY, sb.maxX, sb.maxY, 0.2, wc)) continue;
        if (
          pointInPolyCache(a[0], a[1], wc) ||
          pointInPolyCache(b[0], b[1], wc) ||
          polyCacheSegCloserThan(wc, a[0], a[1], b[0], b[1], 0.05)
        ) {
          touchesWet = true;
          break;
        }
      }
      if (!touchesWet) {
        out.push(st);
        continue;
      }
    }
    // Fast check: sample along every segment at <= 1.5u
    let hasBareWet = false;
    for (let i = 1; i < st.points.length && !hasBareWet; i += 1) {
      const a = st.points[i - 1];
      const b = st.points[i];
      const steps = Math.max(2, Math.ceil(dist(a, b) / 1.5));
      for (let s = 0; s <= steps; s += 1) {
        const t = s / steps;
        const x = a[0] + (b[0] - a[0]) * t;
        const y = a[1] + (b[1] - a[1]) * t;
        const inWet = pointInAnyWater(x, y, waters, 0) || pointInAnyMoat(x, y);
        if (inWet && !pointInAnyBridgeDeck(x, y, allBridges)) {
          hasBareWet = true;
          break;
        }
      }
    }
    if (!hasBareWet) {
      out.push(st);
      continue;
    }
    const dryMargin = isQuay ? 0.5 : 1.0;
    const runs = splitPolylineByPredicate(
      st.points,
      (x, y) => {
        if (pointInAnyBridgeDeck(x, y, allBridges)) return true;
        return !pointInAnyWater(x, y, waters, dryMargin) && !pointInAnyMoat(x, y);
      },
      1.2,
    );
    let k = 0;
    for (const run of runs) {
      if (polylineLength(run) < 6) continue;
      out.push({ ...st, id: k === 0 ? st.id : `${st.id}-d${k}`, points: run });
      k += 1;
    }
  }
  layout.streets = out;
}
