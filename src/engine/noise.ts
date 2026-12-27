/**
 * World Map Studio — Deterministic 2D Simplex Noise, fBm & Continent Templates
 *
 * Pure TypeScript, seeded exclusively via Prng.
 * Supports all ContinentTemplate values in `ALL_CONTINENT_TEMPLATES`:
 * - 'single-continent'
 * - 'archipelago'
 * - 'shattered'
 * - 'inland-sea'
 * - 'blank-ocean'
 */

import {
  ALL_CONTINENT_TEMPLATES,
  type ContinentTemplate,
} from '../schema/types';
import { metersToNormalizedElevation } from './elevationScale';
import type { Prng } from './prng';

/**
 * Safely normalizes any runtime template string to a valid `ContinentTemplate`,
 * silently falling back to `'single-continent'` so unrecognized values can never
 * produce empty landmass lobes (100% ocean submergence).
 */
export function normalizeContinentTemplate(template: unknown): ContinentTemplate {
  if (
    typeof template === 'string' &&
    (ALL_CONTINENT_TEMPLATES as readonly string[]).includes(template)
  ) {
    return template as ContinentTemplate;
  }
  return 'single-continent';
}

const F2 = 0.5 * (Math.sqrt(3) - 1);
const G2 = (3 - Math.sqrt(3)) / 6;

const GRAD2: ReadonlyArray<readonly [number, number]> = [
  [1, 1],
  [-1, 1],
  [1, -1],
  [-1, -1],
  [1, 0],
  [-1, 0],
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [0, 1],
  [0, -1],
];

export interface SimplexNoise2D {
  /** Returns deterministic continuous noise in approximately [-1, 1]. */
  noise2D(x: number, y: number): number;
}

/**
 * Builds a seeded 2D Simplex Noise evaluator (Gustavson's formulation).
 */
export function createSimplex2D(rng: Prng): SimplexNoise2D {
  const p = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    p[i] = i;
  }
  for (let i = 255; i > 0; i--) {
    const j = Math.floor(rng.next() * (i + 1));
    const tmp = p[i];
    p[i] = p[j];
    p[j] = tmp;
  }

  const perm = new Uint8Array(512);
  const permMod12 = new Uint8Array(512);
  for (let i = 0; i < 512; i++) {
    perm[i] = p[i & 255];
    permMod12[i] = perm[i] % 12;
  }

  const noise2D = (xin: number, yin: number): number => {
    const s = (xin + yin) * F2;
    const i = Math.floor(xin + s);
    const j = Math.floor(yin + s);
    const t = (i + j) * G2;
    const x0 = xin - (i - t);
    const y0 = yin - (j - t);

    let i1: number;
    let j1: number;
    if (x0 > y0) {
      i1 = 1;
      j1 = 0;
    } else {
      i1 = 0;
      j1 = 1;
    }

    const x1 = x0 - i1 + G2;
    const y1 = y0 - j1 + G2;
    const x2 = x0 - 1 + 2 * G2;
    const y2 = y0 - 1 + 2 * G2;

    const ii = i & 255;
    const jj = j & 255;
    const gi0 = permMod12[ii + perm[jj]];
    const gi1 = permMod12[ii + i1 + perm[jj + j1]];
    const gi2 = permMod12[ii + 1 + perm[jj + 1]];

    let n0 = 0;
    let t0 = 0.5 - x0 * x0 - y0 * y0;
    if (t0 >= 0) {
      t0 *= t0;
      const g = GRAD2[gi0];
      n0 = t0 * t0 * (g[0] * x0 + g[1] * y0);
    }

    let n1 = 0;
    let t1 = 0.5 - x1 * x1 - y1 * y1;
    if (t1 >= 0) {
      t1 *= t1;
      const g = GRAD2[gi1];
      n1 = t1 * t1 * (g[0] * x1 + g[1] * y1);
    }

    let n2 = 0;
    let t2 = 0.5 - x2 * x2 - y2 * y2;
    if (t2 >= 0) {
      t2 *= t2;
      const g = GRAD2[gi2];
      n2 = t2 * t2 * (g[0] * x2 + g[1] * y2);
    }

    return 70 * (n0 + n1 + n2);
  };

  return { noise2D };
}

export interface FbmOptions {
  octaves?: number;
  lacunarity?: number;
  gain?: number;
  scale?: number;
}

/**
 * Multi-octave Fractional Brownian Motion returning values normalized to [-1, 1].
 */
export function fbm2D(
  noise: SimplexNoise2D,
  x: number,
  y: number,
  options?: FbmOptions,
): number {
  const octaves = options?.octaves ?? 5;
  const lacunarity = options?.lacunarity ?? 2.02;
  const gain = options?.gain ?? 0.5;
  const scale = options?.scale ?? 1;

  let freq = scale;
  let amp = 1;
  let sum = 0;
  let norm = 0;

  for (let o = 0; o < octaves; o++) {
    sum += noise.noise2D(x * freq, y * freq) * amp;
    norm += amp;
    freq *= lacunarity;
    amp *= gain;
  }

  return norm > 0 ? sum / norm : 0;
}

/**
 * Ridged multi-octave noise in [0, 1], ideal for dramatic mountain chains.
 */
export function ridgedFbm2D(
  noise: SimplexNoise2D,
  x: number,
  y: number,
  options?: FbmOptions,
): number {
  const octaves = options?.octaves ?? 4;
  const lacunarity = options?.lacunarity ?? 2.1;
  const gain = options?.gain ?? 0.5;
  const scale = options?.scale ?? 1;

  let freq = scale;
  let amp = 1;
  let sum = 0;
  let norm = 0;

  for (let o = 0; o < octaves; o++) {
    const raw = 1 - Math.abs(noise.noise2D(x * freq, y * freq));
    sum += raw * raw * amp;
    norm += amp;
    freq *= lacunarity;
    amp *= gain;
  }

  return norm > 0 ? sum / norm : 0;
}

export interface ElevationFieldEvaluator {
  sample(nx: number, ny: number, footprint?: number): number;
}

export interface TectonicLateralSpur {
  /** Sampled world/normalized polyline points of this spur ridge. */
  readonly samples: ReadonlyArray<readonly [number, number]>;
  /** Perpendicular steep-flank half-width. */
  readonly steepWidth: number;
  /** Perpendicular gentle-flank half-width. */
  readonly gentleWidth: number;
  /** Peak uplift contribution of this spur. */
  readonly peakHeight: number;
  /** Which side of the spur is steep (+1 or -1). */
  readonly steepSide: 1 | -1;
}

export interface TectonicCordilleraSpine {
  /** Densely sampled polyline along the curved spline spine (in coord space). */
  readonly samples: ReadonlyArray<readonly [number, number]>;
  /** Normalized cumulative arc-length u in [0, 1] at each sample vertex. */
  readonly uValues: Float64Array;
  /** Total Euclidean length along the spine. */
  readonly totalLength: number;
  /** Axis-aligned bounding box [minX, minY, maxX, maxY] padded by max influence radius. */
  readonly paddedBBox: readonly [number, number, number, number];
  /** Steep (windward/subduction) flank half-width. */
  readonly steepWidth: number;
  /** Gentle (leeward/foreland) flank half-width. */
  readonly gentleWidth: number;
  /** Which side of the spine tangent is the steep flank (+1 or -1). */
  readonly steepSide: 1 | -1;
  /** Base peak uplift height along the main spine. */
  readonly peakHeight: number;
  /** Optional per-control-point relative height targets along u in [0, 1]. */
  readonly anchorProfile?: ReadonlyArray<{ u: number; weight: number }>;
  /** Saddle pass locations along u in (0.15, 0.85) with dip factor in [0.55, 0.78]. */
  readonly saddles: ReadonlyArray<{ u: number; width: number; altitude: number }>;
  /** Harmonic summit phase & frequency for natural jagged skyline undulation. */
  readonly summitPhase: number;
  readonly summitFreq: number;
  /** Compact oblique lateral spurs branching off the main spine. */
  readonly spurs: readonly TectonicLateralSpur[];
  /** Seeded folding noise offset so parallel spines have independent thrust ridges. */
  readonly noiseSeedOffset: number;
}

export interface BuildTectonicSpineOptions {
  /** Control points along the curved cordillera centerline (minimum 2 points). */
  controlPoints: ReadonlyArray<readonly [number, number]>;
  /** Nominal average half-width of the ridge (will be split asymmetrically steep/gentle). */
  halfWidth: number;
  /** Peak uplift height in normalized elevation units [0..1]. */
  peakHeight: number;
  /** Steep side sign (+1 or -1). */
  steepSide: 1 | -1;
  /** Optional per-control-point relative weight in [0.4..1.2]. */
  controlWeights?: readonly number[];
  /** Number of saddle passes. */
  saddleCount?: number;
  /** Number of compact lateral spurs (0..4). */
  spurCount?: number;
  /** Deterministic PRNG for organic saddle placement, spur angles, and summit harmonics. */
  rng: Prng;
}

function clamp01(v: number): number {
  if (v <= 0) return 0;
  if (v >= 1) return 1;
  return v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

/**
 * Evaluates a Catmull-Rom spline through `pts` into `subdivisions` samples per segment,
 * returning smooth polyline vertices and normalized cumulative arc-length `uValues`.
 */
function sampleCatmullRomSpine(
  pts: ReadonlyArray<readonly [number, number]>,
  subdivisionsPerSeg = 5,
): { samples: Array<readonly [number, number]>; uValues: Float64Array; totalLength: number } {
  if (pts.length <= 1) {
    const p = pts[0] ?? ([0, 0] as const);
    return { samples: [p], uValues: new Float64Array([0]), totalLength: 0 };
  }
  const samples: Array<readonly [number, number]> = [];
  const n = pts.length;
  for (let i = 0; i < n - 1; i += 1) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(n - 1, i + 2)];
    const steps = i === n - 2 ? subdivisionsPerSeg : subdivisionsPerSeg;
    for (let s = 0; s < steps; s += 1) {
      const t = s / subdivisionsPerSeg;
      const t2 = t * t;
      const t3 = t2 * t;
      const x =
        0.5 *
        (2 * p1[0] +
          (-p0[0] + p2[0]) * t +
          (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 +
          (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3);
      const y =
        0.5 *
        (2 * p1[1] +
          (-p0[1] + p2[1]) * t +
          (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 +
          (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3);
      samples.push([x, y]);
    }
  }
  samples.push(pts[n - 1]);

  const cum = new Float64Array(samples.length);
  let total = 0;
  for (let i = 1; i < samples.length; i += 1) {
    total += Math.hypot(
      samples[i][0] - samples[i - 1][0],
      samples[i][1] - samples[i - 1][1],
    );
    cum[i] = total;
  }
  const uValues = new Float64Array(samples.length);
  if (total > 1e-9) {
    for (let i = 0; i < samples.length; i += 1) {
      uValues[i] = cum[i] / total;
    }
  }
  return { samples, uValues, totalLength: total };
}

/**
 * Builds a complete curved tectonic cordillera spine with asymmetric windward/leeward flanks,
 * undulating summit profile, saddle passes, and compact oblique lateral spurs.
 * Shared identically by procedural continent generation and worldbook terrain sculpting.
 */
export function buildCurvedCordilleraSpine(
  options: BuildTectonicSpineOptions,
): TectonicCordilleraSpine {
  const { controlPoints, halfWidth, peakHeight, steepSide, rng } = options;
  const { samples, uValues, totalLength } = sampleCatmullRomSpine(controlPoints, 5);

  const steepWidth = Math.max(1e-4, halfWidth * 0.87);
  const gentleWidth = Math.max(1e-4, halfWidth * 1.12);

  // Build optional anchor-weight profile aligned to control points
  let anchorProfile: Array<{ u: number; weight: number }> | undefined;
  if (options.controlWeights && options.controlWeights.length === controlPoints.length) {
    anchorProfile = [];
    const segs = Math.max(1, controlPoints.length - 1);
    for (let i = 0; i < controlPoints.length; i += 1) {
      const sampleIdx = Math.min(samples.length - 1, Math.round((i / segs) * (samples.length - 1)));
      anchorProfile.push({
        u: uValues[sampleIdx],
        weight: options.controlWeights[i],
      });
    }
  }

  // Place multiple mountain saddle passes cleanly along the spine interior
  const saddleCount = options.saddleCount ?? (totalLength > 0.45 ? 2 : 1);
  const saddles: Array<{ u: number; width: number; altitude: number }> = [];
  for (let s = 0; s < saddleCount; s += 1) {
    const baseU = (s + 1 + rng.range(-0.18, 0.18)) / (saddleCount + 1);
    saddles.push({
      u: baseU,
      width: rng.range(0.04, 0.065),
      altitude: rng.range(850, 1500),
    });
  }

  const spurCount = options.spurCount ?? 2;
  const spurs: TectonicLateralSpur[] = [];
  for (let sp = 0; sp < spurCount && samples.length >= 4 && totalLength > 1e-4; sp += 1) {
    const frac = (sp + 1) / (spurCount + 1);
    const uAnchor = clamp01(frac + rng.range(-0.035, 0.035));
    let idx = 1;
    while (idx < samples.length - 2 && uValues[idx] < uAnchor) idx += 1;
    const pPrev = samples[Math.max(0, idx - 1)];
    const pCurr = samples[idx];
    const pNext = samples[Math.min(samples.length - 1, idx + 1)];
    const tanAng = Math.atan2(pNext[1] - pPrev[1], pNext[0] - pPrev[0]);
    const side: 1 | -1 = sp % 2 === 0 ? steepSide : (steepSide === 1 ? -1 : 1);
    const branchAngle = tanAng + side * rng.range(0.62, 1.05);
    // Keep spurs compact (14%-21% of main spine length) relative to the main ridge
    const spurLen = Math.min(totalLength * rng.range(0.14, 0.21), halfWidth * rng.range(5.5, 10.5));
    const midBend = side * rng.range(-0.18, 0.24);
    const pMid: readonly [number, number] = [
      pCurr[0] + Math.cos(branchAngle + midBend) * spurLen * 0.52,
      pCurr[1] + Math.sin(branchAngle + midBend) * spurLen * 0.52,
    ];
    const pTip: readonly [number, number] = [
      pCurr[0] + Math.cos(branchAngle) * spurLen,
      pCurr[1] + Math.sin(branchAngle) * spurLen,
    ];
    const spurCurve = sampleCatmullRomSpine([pCurr, pMid, pTip], 3);
    spurs.push({
      samples: spurCurve.samples,
      steepWidth: halfWidth * 0.51,
      gentleWidth: halfWidth * 0.68,
      peakHeight: peakHeight * rng.range(0.38, 0.57),
      steepSide: side,
    });
  }

  // Compute padded bounding box across main spine + all spurs for fast O(1) rejection
  const pad = gentleWidth * 2.85;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < samples.length; i += 1) {
    const [sx, sy] = samples[i];
    if (sx < minX) minX = sx;
    if (sx > maxX) maxX = sx;
    if (sy < minY) minY = sy;
    if (sy > maxY) maxY = sy;
  }
  for (let s = 0; s < spurs.length; s += 1) {
    const spSamples = spurs[s].samples;
    for (let i = 0; i < spSamples.length; i += 1) {
      const [sx, sy] = spSamples[i];
      if (sx < minX) minX = sx;
      if (sx > maxX) maxX = sx;
      if (sy < minY) minY = sy;
      if (sy > maxY) maxY = sy;
    }
  }

  return {
    samples,
    uValues,
    totalLength,
    paddedBBox: [minX - pad, minY - pad, maxX + pad, maxY + pad],
    steepWidth,
    gentleWidth,
    steepSide,
    peakHeight,
    ...(anchorProfile ? { anchorProfile } : {}),
    saddles,
    summitPhase: rng.range(0, Math.PI * 2),
    summitFreq: rng.range(2.2, 3.6),
    spurs,
    noiseSeedOffset: rng.range(0, 40),
  };
}

function projectOntoPolyline(
  px: number,
  py: number,
  samples: ReadonlyArray<readonly [number, number]>,
  uValues?: Float64Array,
): { distSq: number; signedCross: number; u: number; segLen: number } {
  let bestD2 = Infinity;
  let bestCross = 0;
  let bestU = 0;
  let bestSegLen = 1;

  const last = samples.length - 1;
  for (let i = 0; i < last; i += 1) {
    const ax = samples[i][0];
    const ay = samples[i][1];
    const bx = samples[i + 1][0];
    const by = samples[i + 1][1];
    const abx = bx - ax;
    const aby = by - ay;
    const ab2 = abx * abx + aby * aby;
    let t = 0;
    if (ab2 > 1e-12) {
      t = clamp01(((px - ax) * abx + (py - ay) * aby) / ab2);
    }
    const cx = ax + abx * t;
    const cy = ay + aby * t;
    const dx = px - cx;
    const dy = py - cy;
    const d2 = dx * dx + dy * dy;
    if (d2 < bestD2) {
      bestD2 = d2;
      // Signed cross product (tangent x offset) determines which side of the ridge (windward vs leeward)
      bestCross = abx * dy - aby * dx;
      bestSegLen = Math.sqrt(ab2);
      if (uValues) {
        bestU = uValues[i] + (uValues[i + 1] - uValues[i]) * t;
      } else {
        bestU = (i + t) / Math.max(1, last);
      }
    }
  }
  return { distSq: bestD2, signedCross: bestCross, u: bestU, segLen: bestSegLen };
}

/**
 * Evaluates the smooth tectonic uplift contribution of a curved cordillera spine at `(px, py)`
 * with asymmetric steep/gentle flanks, undulating summits, saddle passes, lateral spurs,
 * and `ridgedFbm2D` tectonic folding modulation.
 */
export function sampleTectonicSpineUplift(
  spine: TectonicCordilleraSpine,
  px: number,
  py: number,
  ridgeNoise: SimplexNoise2D,
  foldingFreq: number,
  footprint = 0,
  liftToPass?: (altitude: number) => number,
): number {
  const [b0, b1, b2, b3] = spine.paddedBBox;
  if (px < b0 || px > b2 || py < b1 || py > b3) return 0;

  const proj = projectOntoPolyline(px, py, spine.samples, spine.uValues);
  const d = Math.sqrt(proj.distSq);
  const isSteepFlank = proj.signedCross * spine.steepSide >= 0;
  const activeHalfW = isSteepFlank ? spine.steepWidth : spine.gentleWidth;
  // A coarse mesh samples the part of the cell closest to the crest.
  // Continuous point samples keep the physical profile (footprint = 0).
  const profile = (distance: number, width: number, fold: number): number => {
    const offset = Math.min(footprint, width * 0.76, distance * 0.91);
    const normD = (distance - offset) / width * (1.18 - 0.32 * fold);
    return Math.pow(Math.max(0, 1 - normD), 1.85) * Math.exp(-normD * 1.4);
  };

  let mainUplift = 0;
  if (d < activeHalfW * 2) {
    const fold = ridgedFbm2D(
      ridgeNoise,
      proj.u * spine.totalLength * foldingFreq * 5 + spine.noiseSeedOffset,
      d * foldingFreq * 1.6 - spine.noiseSeedOffset * 0.73,
      { octaves: 4, lacunarity: 2.1, gain: 0.52 },
    );
    const crossProfile = profile(d, activeHalfW, fold);
    const endTaper =
      smoothstep(0.0, 0.11, proj.u) * smoothstep(0.0, 0.11, 1 - proj.u);

    // Undulating summit profile (optional explicit anchor weights + harmonic alpine skyline)
    let profileWeight = 0.88 + 0.12 * Math.sin(proj.u * Math.PI * spine.summitFreq + spine.summitPhase);
    if (spine.anchorProfile && spine.anchorProfile.length >= 2) {
      const ap = spine.anchorProfile;
      let interpW = ap[0].weight;
      if (proj.u >= ap[ap.length - 1].u) {
        interpW = ap[ap.length - 1].weight;
      } else {
        for (let k = 0; k < ap.length - 1; k += 1) {
          if (proj.u >= ap[k].u && proj.u <= ap[k + 1].u) {
            const span = Math.max(1e-6, ap[k + 1].u - ap[k].u);
            const lt = (proj.u - ap[k].u) / span;
            const st = lt * lt * (3 - 2 * lt);
            interpW = ap[k].weight + (ap[k + 1].weight - ap[k].weight) * st;
            break;
          }
        }
      }
      profileWeight = interpW * (0.9 + 0.1 * Math.sin(proj.u * Math.PI * spine.summitFreq + spine.summitPhase));
    }

    // A fixed percentage cut leaves a pass too high on an elevated plateau.
    // Interpolate the actual crest to an absolute saddle altitude, retaining
    // the narrow cross-section. A low hill must never rise to meet a pass.
    let crest = spine.peakHeight * (0.32 + 0.68 * endTaper) * profileWeight * (0.80 + 0.32 * fold);
    for (const saddle of spine.saddles) {
      const du = (proj.u - saddle.u) / saddle.width;
      if (Math.abs(du) > 3) continue;
      const target = liftToPass ? Math.max(0, liftToPass(saddle.altitude)) : crest * 0.35;
      crest -= Math.max(0, crest - target) * Math.exp(-du * du);
    }
    mainUplift = crest * crossProfile;
  }

  // Evaluate compact oblique lateral spurs and blend smoothly with main ridge
  let spurUplift = 0;
  for (let s = 0; s < spine.spurs.length; s += 1) {
    const sp = spine.spurs[s];
    const spProj = projectOntoPolyline(px, py, sp.samples);
    const sd = Math.sqrt(spProj.distSq);
    const spHalfW = spProj.signedCross * sp.steepSide >= 0 ? sp.steepWidth : sp.gentleWidth;
    if (sd >= spHalfW * 2) continue;
    const tipTaper = 1 - smoothstep(0.12, 1.0, spProj.u) * 0.82;
    const spFold = ridgedFbm2D(
      ridgeNoise,
      px * foldingFreq * 1.25 + spine.noiseSeedOffset + s * 5.1,
      py * foldingFreq * 1.25 - s * 3.7,
      { octaves: 3, lacunarity: 2.05, gain: 0.5 },
    );
    const contrib =
      sp.peakHeight *
      profile(sd, spHalfW, spFold) *
      tipTaper *
      (0.82 + 0.28 * spFold);
    if (contrib > spurUplift) spurUplift = contrib;
  }

  if (spurUplift <= 0) return mainUplift;
  if (mainUplift <= 0) return spurUplift;
  return Math.max(mainUplift, spurUplift) + Math.min(mainUplift, spurUplift) * 0.14;
}

/**
 * Helper computing minimum Euclidean distance between two polylines (for separating
 * continent-spanning tectonic belts so they never collapse into an isotropic X-blob).
 */
export function minPolylineDistance(
  ptsA: ReadonlyArray<readonly [number, number]>,
  ptsB: ReadonlyArray<readonly [number, number]>,
): number {
  let bestD2 = Infinity;
  for (let i = 0; i < ptsA.length; i += 1) {
    const proj = projectOntoPolyline(ptsA[i][0], ptsA[i][1], ptsB);
    if (proj.distSq < bestD2) bestD2 = proj.distSq;
  }
  for (let j = 0; j < ptsB.length; j += 1) {
    const proj = projectOntoPolyline(ptsB[j][0], ptsB[j][1], ptsA);
    if (proj.distSq < bestD2) bestD2 = proj.distSq;
  }
  return Math.sqrt(bestD2);
}

/**
 * Creates a deterministic terrain elevation evaluator returning values in [0, 1]
 * for normalized coordinates nx in [0, 1], ny in [0, 1].
 */
export function createElevationField(
  rng: Prng,
  template: ContinentTemplate,
  roughness: number,
  seaLevel = 0.45,
): ElevationFieldEvaluator {
  const safeTemplate = normalizeContinentTemplate(template);
  const baseNoise = createSimplex2D(rng.fork('base'));
  const ridgeNoise = createSimplex2D(rng.fork('ridge'));
  const warpNoise = createSimplex2D(rng.fork('warp'));
  const tectonicNoise = createSimplex2D(rng.fork('tectonic-fold'));
  const shapeRng = rng.fork('shape');
  const tectonicRng = rng.fork('tectonic-belts');

  const r = clamp01(roughness);
  const gain = 0.38 + r * 0.28; // [0.38, 0.66]
  const ridgeWeight = 0.14 + r * 0.24;

  // Template-specific random anchor blobs & tectonic orientation for genuine organic diversity
  const centerJitterX = shapeRng.range(-0.07, 0.07);
  void shapeRng.range(-0.06, 0.06);

  // Seed-driven anisotropic warp axes & continent framing parameters
  const warpAngle = shapeRng.range(0, Math.PI * 2);
  const warpCos = Math.cos(warpAngle);
  const warpSin = Math.sin(warpAngle);
  const warpAnisoX = shapeRng.range(0.76, 1.38);
  const warpAnisoY = shapeRng.range(0.76, 1.38);

  // Island/continent lobes (supports rotated anisotropic ellipses for non-mold silhouettes)
  interface Lobe {
    x: number;
    y: number;
    rx: number;
    ry: number;
    weight: number;
    cosA: number;
    sinA: number;
  }

  const pushLobe = (
    x: number,
    y: number,
    rx: number,
    ry: number,
    weight: number,
    angle = 0,
  ): void => {
    lobes.push({
      x: clamp01(x),
      y: clamp01(y),
      rx: Math.max(0.05, rx),
      ry: Math.max(0.05, ry),
      weight,
      cosA: Math.cos(angle),
      sinA: Math.sin(angle),
    });
  };

  const lobes: Lobe[] = [];
  let singleSpineAngle = 0;

  if (safeTemplate === 'single-continent') {
    // Break the centered ellipse mold with seed-driven center shift, tectonic spine angle,
    // aspect-ratio elongation (tall N-S, wide E-W, tilted diagonal, crescent/L-shaped), and asymmetric lobes
    const mainCx = 0.5 + shapeRng.range(-0.145, 0.145);
    const mainCy = 0.5 + shapeRng.range(-0.115, 0.115);
    const spineAngle = shapeRng.range(0, Math.PI);
    singleSpineAngle = spineAngle;
    const sCos = Math.cos(spineAngle);
    const sSin = Math.sin(spineAngle);
    const pCos = -sSin;
    const pSin = sCos;

    // Pick diverse tectonic archetypes deterministically per seed so aspects & silhouettes span widely
    const archetype = Math.floor(shapeRng.next() * 4);
    let majorRx: number;
    let majorRy: number;
    if (archetype === 0) {
      // Wide sprawling landmass
      majorRx = shapeRng.range(0.31, 0.39);
      majorRy = shapeRng.range(0.18, 0.25);
    } else if (archetype === 1) {
      // Tall / elongated continental spine
      majorRx = shapeRng.range(0.18, 0.25);
      majorRy = shapeRng.range(0.32, 0.40);
    } else if (archetype === 2) {
      // Curved crescent / C-shaped massif with deep bay
      majorRx = shapeRng.range(0.24, 0.31);
      majorRy = shapeRng.range(0.23, 0.31);
    } else {
      // Asymmetric triangular / peninsula-heavy landmass
      majorRx = shapeRng.range(0.26, 0.35);
      majorRy = shapeRng.range(0.21, 0.31);
    }

    // Core craton lobe (keeps main landmass unified & guarantees rich inland elevation)
    pushLobe(mainCx, mainCy, majorRx, majorRy, shapeRng.range(0.84, 0.94), spineAngle);

    // Connected tectonic arms & peninsulas projecting asymmetrically from the core
    const armCount = 3 + Math.floor(shapeRng.next() * 3); // 3..5 attached lobes
    const curveDir = shapeRng.next() < 0.5 ? 1 : -1;
    for (let i = 0; i < armCount; i += 1) {
      const side = i === 0 ? 1 : i === 1 ? -1 : shapeRng.range(-1, 1);
      const along = side * shapeRng.range(0.12, 0.24);
      const across =
        archetype === 2
          ? curveDir * Math.abs(along) * shapeRng.range(0.55, 1.05) + shapeRng.range(-0.04, 0.04)
          : shapeRng.range(-0.15, 0.15);
      const lx = Math.max(0.16, Math.min(0.84, mainCx + sCos * along + pCos * across));
      const ly = Math.max(0.17, Math.min(0.83, mainCy + sSin * along + pSin * across));
      const lRx = shapeRng.range(0.12, 0.23);
      const lRy = shapeRng.range(0.11, 0.21);
      const lAng = spineAngle + shapeRng.range(-0.7, 0.7);
      const lWeight = i < 2 ? shapeRng.range(0.68, 0.84) : shapeRng.range(0.52, 0.74);
      pushLobe(lx, ly, lRx, lRy, lWeight, lAng);
    }
  } else if (safeTemplate === 'archipelago') {
    const islandCount = 9;
    for (let i = 0; i < islandCount; i++) {
      const t = i / (islandCount - 1);
      const arcX = 0.16 + t * 0.68 + shapeRng.range(-0.08, 0.08);
      const arcY =
        0.5 + Math.sin(t * Math.PI * 2.2 + centerJitterX * 8) * 0.24 + shapeRng.range(-0.1, 0.1);
      pushLobe(
        arcX,
        arcY,
        shapeRng.range(0.08, 0.15),
        shapeRng.range(0.08, 0.15),
        shapeRng.range(0.62, 0.88),
      );
    }
  } else if (safeTemplate === 'shattered') {
    const shardCount = 5;
    const anchors: Array<[number, number]> = [
      [0.27, 0.34],
      [0.72, 0.32],
      [0.48, 0.54],
      [0.26, 0.72],
      [0.74, 0.7],
    ];
    for (let i = 0; i < shardCount; i++) {
      const [ax, ay] = anchors[i];
      pushLobe(
        ax + shapeRng.range(-0.06, 0.06),
        ay + shapeRng.range(-0.06, 0.06),
        shapeRng.range(0.15, 0.22),
        shapeRng.range(0.15, 0.22),
        shapeRng.range(0.7, 0.88),
      );
    }
  }

  // Inland sea organic basin parameters (asymmetric center, rotated ellipse, harmonic rim & strait)
  const straitAngle = shapeRng.range(0, Math.PI * 2);
  const inlandSeaCx = 0.5 + shapeRng.range(-0.11, 0.11);
  const inlandSeaCy = 0.5 + shapeRng.range(-0.09, 0.09);
  const inlandSeaAngle = shapeRng.range(0, Math.PI);
  const inlandCos = Math.cos(inlandSeaAngle);
  const inlandSin = Math.sin(inlandSeaAngle);
  const inlandScaleX = shapeRng.range(0.95, 1.38);
  const inlandScaleY = shapeRng.range(0.98, 1.44);
  const inlandRingRadius = shapeRng.range(0.29, 0.36);
  const inlandHarmonicPhi1 = shapeRng.range(0, Math.PI * 2);
  const inlandHarmonicPhi2 = shapeRng.range(0, Math.PI * 2);
  const inlandHarmonicAmp1 = shapeRng.range(0.06, 0.16);
  const inlandHarmonicAmp2 = shapeRng.range(0.04, 0.12);

  // Subtle continental bay-carve depression for single-continent coastal diversity
  const bayAngle = shapeRng.range(0, Math.PI * 2);
  const bayDist = shapeRng.range(0.24, 0.34);
  const bayCx = clamp01(0.5 + Math.cos(bayAngle) * bayDist);
  const bayCy = clamp01(0.5 + Math.sin(bayAngle) * bayDist * 0.85);
  const bayRx = shapeRng.range(0.11, 0.19);
  const bayRy = shapeRng.range(0.1, 0.17);
  const bayDepth = shapeRng.range(0.14, 0.28);

  // Build several sweeping continent-spanning Tectonic Orogenic Belts in aspect-corrected [0..1.6]x[0..1.0] space
  // (NEVER for 'blank-ocean'). Each spine has aspect ratio ~6:1-10:1, gentle curvature, asymmetric flanks,
  // saddle passes, and compact lateral spurs so mountain ranges divide continental basins cleanly!
  const ASPECT = 1.6;
  const tectonicSpines: TectonicCordilleraSpine[] = [];

  const evalRoughShapeMask = (nx: number, ny: number): number => {
    if (safeTemplate === 'inland-sea') {
      const rdx = nx - inlandSeaCx;
      const rdy = ny - inlandSeaCy;
      const dx = (rdx * inlandCos - rdy * inlandSin) * inlandScaleX;
      const dy = (rdx * inlandSin + rdy * inlandCos) * inlandScaleY;
      const dist = Math.hypot(dx, dy);
      const angle = Math.atan2(dy, dx);
      const harmonic =
        1 +
        inlandHarmonicAmp1 * Math.cos(angle - inlandHarmonicPhi1) +
        inlandHarmonicAmp2 * Math.cos(2 * angle - inlandHarmonicPhi2);
      const localRingR = inlandRingRadius * harmonic;
      const localBandW = 0.155 * (0.85 + 0.3 * Math.cos(angle - inlandHarmonicPhi2));
      const ringProfile = Math.exp(-Math.pow((dist - localRingR) / localBandW, 2));
      let angleDiff = Math.abs(angle - straitAngle);
      if (angleDiff > Math.PI) angleDiff = Math.PI * 2 - angleDiff;
      const straitCarve = smoothstep(0.08, 0.38, angleDiff);
      const innerSeaDepression = smoothstep(localRingR * 0.34, localRingR * 0.72, dist);
      return ringProfile * (0.28 + 0.72 * straitCarve) * (0.14 + 0.86 * innerSeaDepression);
    }
    let m = 0;
    for (let i = 0; i < lobes.length; i += 1) {
      const lobe = lobes[i];
      const ldx = nx - lobe.x;
      const ldy = ny - lobe.y;
      const rxCoord = (ldx * lobe.cosA + ldy * lobe.sinA) / lobe.rx;
      const ryCoord = (-ldx * lobe.sinA + ldy * lobe.cosA) / lobe.ry;
      const contrib = lobe.weight * Math.exp(-(rxCoord * rxCoord + ryCoord * ryCoord) * 1.35);
      if (contrib > m) m = contrib;
      else m = Math.min(1, m + contrib * 0.24);
    }
    if (safeTemplate === 'single-continent') {
      const bdx = (nx - bayCx) / bayRx;
      const bdy = (ny - bayCy) / bayRy;
      m = Math.max(0, m - bayDepth * Math.exp(-(bdx * bdx + bdy * bdy) * 1.5));
    }
    return m;
  };

  const makeArcControlPoints = (
    cx: number,
    cy: number,
    angle: number,
    length: number,
    sagitta: number,
    sWave: number,
    count = 6,
  ): Array<readonly [number, number]> => {
    const dirX = Math.cos(angle);
    const dirY = Math.sin(angle);
    const perpX = -dirY;
    const perpY = dirX;
    const pts: Array<readonly [number, number]> = [];
    for (let k = 0; k < count; k += 1) {
      const t = k / (count - 1);
      const centered = t - 0.5;
      const along = centered * length;
      const bow = (1 - 4 * centered * centered) * sagitta;
      const wave = Math.sin(centered * Math.PI * 2) * sWave;
      const px = Math.max(0.08 * ASPECT, Math.min(0.92 * ASPECT, cx + dirX * along + perpX * (bow + wave)));
      const py = Math.max(0.09, Math.min(0.91, cy + dirY * along + perpY * (bow + wave)));
      pts.push([px, py]);
    }
    return pts;
  };

  // Distribute the long belts over the continent, then fit shorter folds
  // along the local coast tangent or the flanks of the collision belts.
  if (safeTemplate !== 'blank-ocean') {
    const primaryCount = tectonicRng.nextInt(3, 4);
    const secondaryCount = tectonicRng.nextInt(8, 14);
    const strike = Math.atan2(Math.sin(singleSpineAngle), Math.cos(singleSpineAngle) * ASPECT);
    for (let i = 0; i < primaryCount + secondaryCount + 10; i++) {
      const main = i < primaryCount;
      const hill = i >= primaryCount + secondaryCount;
      const length = main ? tectonicRng.range(0.34, 0.59)
        : hill ? tectonicRng.range(0.10, 0.21) : tectonicRng.range(0.16, 0.33);
      let bestScore = -Infinity;
      let best: Array<readonly [number, number]> = [];
      for (let k = 0; k < 32; k++) {
        const cx = tectonicRng.range(0.1, 0.9) * ASPECT;
        const cy = tectonicRng.range(0.12, 0.88);
        const mask = evalRoughShapeMask(cx / ASPECT, cy);
        if (mask < 0.26 && k < 31) continue;
        const coast = Math.atan2(
          evalRoughShapeMask(cx / ASPECT + 0.03, cy) - evalRoughShapeMask(cx / ASPECT - 0.03, cy),
          evalRoughShapeMask(cx / ASPECT, cy - 0.03) - evalRoughShapeMask(cx / ASPECT, cy + 0.03),
        );
        const angle = (main && safeTemplate === 'single-continent' ? strike : coast)
          + tectonicRng.range(-0.65, 0.65);
        const arc = makeArcControlPoints(cx, cy, angle, length,
          length * tectonicRng.range(-0.14, 0.14), length * tectonicRng.range(-0.06, 0.06), 7);
        let score = 0;
        for (const p of arc) {
          let gap = main ? 0.18 : 0.095;
          for (const other of tectonicSpines) {
            gap = Math.min(gap, Math.sqrt(projectOntoPolyline(p[0], p[1], other.samples).distSq));
          }
          score += Math.min(0.6, evalRoughShapeMask(p[0] / ASPECT, p[1])) + gap * (main ? 3 : 5);
        }
        if (score > bestScore) { bestScore = score; best = arc; }
      }
      tectonicSpines.push(buildCurvedCordilleraSpine({
        controlPoints: best,
        halfWidth: main ? tectonicRng.range(0.008, 0.013) :
          hill ? tectonicRng.range(0.004, 0.007) : tectonicRng.range(0.005, 0.0085),
        peakHeight: main ? 0.47 + r * 0.10 :
          hill ? tectonicRng.range(0.055, 0.11) : tectonicRng.range(0.17, 0.27),
        steepSide: tectonicRng.next() < 0.5 ? 1 : -1,
        saddleCount: main ? tectonicRng.nextInt(2, 4) : length > 0.24 ? 2 : 0,
        spurCount: main ? tectonicRng.nextInt(5, 10) : hill ? 0 : 2,
        rng: tectonicRng,
      }));
    }
  }

  const sample = (nx: number, ny: number, footprint = 0): number => {
    if (safeTemplate === 'blank-ocean') {
      const seaFbm = fbm2D(baseNoise, nx * 1.6 * 1.9, ny * 1.9, {
        octaves: 4,
        lacunarity: 2.0,
        gain: 0.48,
      });
      const trenchNoise = ridgedFbm2D(ridgeNoise, nx * 2.2 + 3.1, ny * 2.2 + 1.7, {
        octaves: 3,
        lacunarity: 2.0,
        gain: 0.5,
      });
      const seabed = 0.21 + seaFbm * 0.095 - trenchNoise * 0.085;
      return clamp01(Math.min(0.34, Math.max(0.03, seabed)));
    }

    // Anisotropic two-scale domain warp for natural peninsulas, gulfs, and fjords
    const isOrganicSingleOrInland =
      safeTemplate === 'single-continent' || safeTemplate === 'inland-sea';
    const warpAmt = isOrganicSingleOrInland ? 0.085 + r * 0.055 : 0.065 + r * 0.045;
    const uwx = (nx - 0.5) * warpCos - (ny - 0.5) * warpSin;
    const uwy = (nx - 0.5) * warpSin + (ny - 0.5) * warpCos;
    const wnX = isOrganicSingleOrInland ? uwx * warpAnisoX * 2.2 + 0.5 : nx * 2.4;
    const wnY = isOrganicSingleOrInland ? uwy * warpAnisoY * 2.2 + 0.5 : ny * 2.4;
    const wx = nx + fbm2D(warpNoise, wnX, wnY, { octaves: 3 }) * warpAmt;
    const wy =
      ny + fbm2D(warpNoise, wnX + 13.7, wnY + 7.3, { octaves: 3 }) * warpAmt;

    // Aspect-balanced noise coordinates (16:10 canvas)
    const ax = wx * ASPECT;
    const ay = wy * 1.0;

    const baseFreq = safeTemplate === 'archipelago' ? 2.6 : safeTemplate === 'shattered' ? 2.1 : 1.7;
    const fbmVal = fbm2D(baseNoise, ax, ay, {
      octaves: 5,
      lacunarity: 2.05,
      gain,
      scale: baseFreq,
    });
    const normalizedFbm = fbmVal * 0.5 + 0.5; // [0, 1]

    const ridgeVal = ridgedFbm2D(ridgeNoise, ax + 5.2, ay + 2.9, {
      octaves: 4,
      lacunarity: 2.1,
      gain: 0.52,
      scale: baseFreq * 1.15,
    });

    // Edge ocean falloff so continents stay naturally framed inside the map
    const edgeDist = Math.min(nx, 1 - nx, ny, 1 - ny);
    const edgeFade = smoothstep(0.015, 0.135, edgeDist);

    let shapeMask = 0;

    if (safeTemplate === 'inland-sea') {
      const rdx = wx - inlandSeaCx;
      const rdy = wy - inlandSeaCy;
      const dx = (rdx * inlandCos - rdy * inlandSin) * inlandScaleX;
      const dy = (rdx * inlandSin + rdy * inlandCos) * inlandScaleY;
      const dist = Math.hypot(dx, dy);
      const angle = Math.atan2(dy, dx);
      // Asymmetric harmonic modulation of ring radius & rim thickness
      const harmonic =
        1 +
        inlandHarmonicAmp1 * Math.cos(angle - inlandHarmonicPhi1) +
        inlandHarmonicAmp2 * Math.cos(2 * angle - inlandHarmonicPhi2);
      const localRingR = inlandRingRadius * harmonic;
      const localBandW = 0.155 * (0.85 + 0.3 * Math.cos(angle - inlandHarmonicPhi2));
      const ringProfile = Math.exp(-Math.pow((dist - localRingR) / localBandW, 2));
      // Carve a navigable strait connecting inland sea to outer ocean
      let angleDiff = Math.abs(angle - straitAngle);
      if (angleDiff > Math.PI) angleDiff = Math.PI * 2 - angleDiff;
      const straitCarve = smoothstep(0.08, 0.38, angleDiff);
      const innerSeaDepression = smoothstep(localRingR * 0.34, localRingR * 0.72, dist);
      shapeMask =
        ringProfile * (0.28 + 0.72 * straitCarve) * (0.14 + 0.86 * innerSeaDepression);
    } else {
      for (const lobe of lobes) {
        const ldx = wx - lobe.x;
        const ldy = wy - lobe.y;
        const rxCoord = (ldx * lobe.cosA + ldy * lobe.sinA) / lobe.rx;
        const ryCoord = (-ldx * lobe.sinA + ldy * lobe.cosA) / lobe.ry;
        const d2 = rxCoord * rxCoord + ryCoord * ryCoord;
        const contrib = lobe.weight * Math.exp(-d2 * 1.35);
        if (contrib > shapeMask) {
          shapeMask = contrib;
        } else {
          // Smooth union blend
          shapeMask = Math.min(1, shapeMask + contrib * 0.24);
        }
      }

      // Organic gulf / bay embayment on single-continent so coastlines aren't convex ovals
      if (safeTemplate === 'single-continent') {
        const bdx = (wx - bayCx) / bayRx;
        const bdy = (wy - bayCy) / bayRy;
        const bayCarve = bayDepth * Math.exp(-(bdx * bdx + bdy * bdy) * 1.5);
        shapeMask = Math.max(0, shapeMask - bayCarve);
      }
    }

    const detail = normalizedFbm * (1 - ridgeWeight) + ridgeVal * ridgeWeight;

    let combined: number;
    if (safeTemplate === 'archipelago') {
      combined = shapeMask * 0.56 + detail * 0.52 - 0.08;
    } else if (safeTemplate === 'shattered') {
      combined = shapeMask * 0.58 + detail * 0.48 - 0.06;
    } else if (safeTemplate === 'inland-sea') {
      combined = shapeMask * 0.65 + detail * 0.44 - 0.05;
    } else {
      // single-continent
      combined = shapeMask * 0.63 + detail * 0.46 - 0.06;
    }

    // Apply soft ocean framing near map boundaries
    const rawFramed = combined * (0.22 + 0.78 * edgeFade);

    // Compress broad central craton domes strictly above coastline (~0.475) into rich rolling
    // continental basins/plains/foothills (50..1080m, strictly below 1200m alpine cordilleras)
    // so circular bullseye mountain mounds NEVER form while natural rolling hills & terraces thrive!
    let baseElev = rawFramed;
    if (rawFramed > 0.475) {
      const excess = rawFramed - 0.475;
      // Add rolling plain/foothill fBm undulation so 50..1050m lowlands & rolling hills have crisp relief
      const terraceWave = fbm2D(baseNoise, ax * 3.1 + 9.4, ay * 3.1 - 4.7, {
        octaves: 3,
        lacunarity: 2.0,
        gain: 0.5,
      });
      baseElev =
        0.475 +
        0.098 * Math.tanh(excess / 0.14) +
        terraceWave * 0.025 * smoothstep(0.475, 0.535, rawFramed);
    }

    // Evaluate Tectonic Orogenic Belts (gated smoothly by continental support so belts rise on land/margins)
    let tectonicUplift = 0;
    if (tectonicSpines.length > 0 && rawFramed > 0.24) {
      const landGate =
        safeTemplate === 'archipelago'
          ? smoothstep(0.28, 0.44, rawFramed)
          : smoothstep(0.32, 0.46, rawFramed);
      if (landGate > 1e-4) {
        // Mildly warp spine sampling coordinates so ridges weave organically with tectonic flow
        const spX = (nx + fbm2D(warpNoise, nx * 2.6 + 4.1, ny * 2.6 - 2.3, { octaves: 2 }) * 0.009) * ASPECT;
        const spY = ny + fbm2D(warpNoise, nx * 2.6 - 6.7, ny * 2.6 + 5.2, { octaves: 2 }) * 0.009;
        const liftToPass = (m: number) => metersToNormalizedElevation(m, seaLevel) - baseElev;
        for (let i = 0; i < tectonicSpines.length; i += 1) {
          const u = sampleTectonicSpineUplift(tectonicSpines[i], spX, spY, tectonicNoise, 5.6, footprint, liftToPass);
          if (u > tectonicUplift) {
            tectonicUplift = u + tectonicUplift * 0.08;
          } else if (u > 0) {
            tectonicUplift += u * 0.08;
          }
        }
        tectonicUplift *= landGate * (0.28 + 0.72 * edgeFade);
      }
    }

    return clamp01(baseElev + tectonicUplift);
  };

  return { sample };
}
