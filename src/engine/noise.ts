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
  sample(nx: number, ny: number): number;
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
 * Creates a deterministic terrain elevation evaluator returning values in [0, 1]
 * for normalized coordinates nx in [0, 1], ny in [0, 1].
 */
export function createElevationField(
  rng: Prng,
  template: ContinentTemplate,
  roughness: number,
): ElevationFieldEvaluator {
  const safeTemplate = normalizeContinentTemplate(template);
  const baseNoise = createSimplex2D(rng.fork('base'));
  const ridgeNoise = createSimplex2D(rng.fork('ridge'));
  const warpNoise = createSimplex2D(rng.fork('warp'));
  const shapeRng = rng.fork('shape');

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
  if (safeTemplate === 'single-continent') {
    // Break the centered ellipse mold with seed-driven center shift, tectonic spine angle,
    // aspect-ratio elongation (tall N-S, wide E-W, tilted diagonal, crescent/L-shaped), and asymmetric lobes
    const mainCx = 0.5 + shapeRng.range(-0.145, 0.145);
    const mainCy = 0.5 + shapeRng.range(-0.115, 0.115);
    const spineAngle = shapeRng.range(0, Math.PI);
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

  const sample = (nx: number, ny: number): number => {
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
    const ax = wx * 1.6;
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
    const framed = combined * (0.22 + 0.78 * edgeFade);
    return clamp01(framed);
  };

  return { sample };
}
