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

  // Template-specific random anchor blobs for organic asymmetry
  const centerJitterX = shapeRng.range(-0.07, 0.07);
  const centerJitterY = shapeRng.range(-0.06, 0.06);

  // Island/continent lobes
  interface Lobe {
    x: number;
    y: number;
    rx: number;
    ry: number;
    weight: number;
  }

  const lobes: Lobe[] = [];
  if (safeTemplate === 'single-continent') {
    lobes.push(
      {
        x: 0.5 + centerJitterX,
        y: 0.5 + centerJitterY,
        rx: 0.34,
        ry: 0.36,
        weight: 0.85,
      },
      {
        x: 0.34 + shapeRng.range(-0.06, 0.06),
        y: 0.44 + shapeRng.range(-0.08, 0.08),
        rx: 0.22,
        ry: 0.24,
        weight: 0.68,
      },
      {
        x: 0.66 + shapeRng.range(-0.06, 0.06),
        y: 0.55 + shapeRng.range(-0.08, 0.08),
        rx: 0.23,
        ry: 0.24,
        weight: 0.68,
      },
      {
        x: 0.52 + shapeRng.range(-0.14, 0.14),
        y: 0.28 + shapeRng.range(-0.04, 0.06),
        rx: 0.16,
        ry: 0.15,
        weight: 0.52,
      },
    );
  } else if (safeTemplate === 'archipelago') {
    const islandCount = 9;
    for (let i = 0; i < islandCount; i++) {
      const t = i / (islandCount - 1);
      const arcX = 0.16 + t * 0.68 + shapeRng.range(-0.08, 0.08);
      const arcY =
        0.5 + Math.sin(t * Math.PI * 2.2 + centerJitterX * 8) * 0.24 + shapeRng.range(-0.1, 0.1);
      lobes.push({
        x: clamp01(arcX),
        y: clamp01(arcY),
        rx: shapeRng.range(0.08, 0.15),
        ry: shapeRng.range(0.08, 0.15),
        weight: shapeRng.range(0.62, 0.88),
      });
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
      lobes.push({
        x: ax + shapeRng.range(-0.06, 0.06),
        y: ay + shapeRng.range(-0.06, 0.06),
        rx: shapeRng.range(0.15, 0.22),
        ry: shapeRng.range(0.15, 0.22),
        weight: shapeRng.range(0.7, 0.88),
      });
    }
  }

  // Inland sea strait angle
  const straitAngle = shapeRng.range(0, Math.PI * 2);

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

    // Domain warp for natural peninsulas and fjords
    const warpAmt = 0.065 + r * 0.045;
    const wx = nx + fbm2D(warpNoise, nx * 2.4, ny * 2.4, { octaves: 3 }) * warpAmt;
    const wy =
      ny + fbm2D(warpNoise, nx * 2.4 + 13.7, ny * 2.4 + 7.3, { octaves: 3 }) * warpAmt;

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
    const edgeFade = smoothstep(0.015, 0.14, edgeDist);

    let shapeMask = 0;

    if (safeTemplate === 'inland-sea') {
      const dx = (wx - (0.5 + centerJitterX * 0.5)) * 1.15;
      const dy = (wy - (0.5 + centerJitterY * 0.5)) * 1.25;
      const dist = Math.hypot(dx, dy);
      // Ring peaking around dist = 0.33, deep sea inside dist < 0.17, outer sea beyond 0.55
      const ringProfile = Math.exp(-Math.pow((dist - 0.33) / 0.165, 2));
      // Carve a navigable strait connecting inland sea to outer ocean
      const angle = Math.atan2(dy, dx);
      let angleDiff = Math.abs(angle - straitAngle);
      if (angleDiff > Math.PI) angleDiff = Math.PI * 2 - angleDiff;
      const straitCarve = smoothstep(0.08, 0.38, angleDiff);
      const innerSeaDepression = smoothstep(0.11, 0.24, dist);
      shapeMask = ringProfile * (0.28 + 0.72 * straitCarve) * (0.15 + 0.85 * innerSeaDepression);
    } else {
      for (const lobe of lobes) {
        const dx = (wx - lobe.x) / lobe.rx;
        const dy = (wy - lobe.y) / lobe.ry;
        const d2 = dx * dx + dy * dy;
        const contrib = lobe.weight * Math.exp(-d2 * 1.35);
        if (contrib > shapeMask) {
          shapeMask = contrib;
        } else {
          // Smooth union blend
          shapeMask = Math.min(1, shapeMask + contrib * 0.22);
        }
      }
    }

    const detail = normalizedFbm * (1 - ridgeWeight) + ridgeVal * ridgeWeight;

    let combined: number;
    if (safeTemplate === 'archipelago') {
      combined = shapeMask * 0.56 + detail * 0.52 - 0.08;
    } else if (safeTemplate === 'shattered') {
      combined = shapeMask * 0.58 + detail * 0.48 - 0.06;
    } else if (safeTemplate === 'inland-sea') {
      combined = shapeMask * 0.64 + detail * 0.44 - 0.05;
    } else {
      // single-continent
      combined = shapeMask * 0.62 + detail * 0.46 - 0.06;
    }

    // Apply soft ocean framing near map boundaries
    const framed = combined * (0.22 + 0.78 * edgeFade);
    return clamp01(framed);
  };

  return { sample };
}
