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
import { clamp01 } from './geometry';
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
    const mainShiftX = shapeRng.range(-0.12, 0.12);
    const mainShiftY = shapeRng.range(-0.09, 0.09);
    const aspectStretch = shapeRng.range(0.84, 1.18);
    lobes.push(
      {
        x: 0.5 + mainShiftX,
        y: 0.5 + mainShiftY,
        rx: 0.34 * aspectStretch,
        ry: 0.36 / aspectStretch,
        weight: 0.85,
      },
      {
        x: 0.33 + mainShiftX * 0.5 + shapeRng.range(-0.09, 0.08),
        y: 0.44 + mainShiftY * 0.5 + shapeRng.range(-0.11, 0.11),
        rx: shapeRng.range(0.2, 0.26),
        ry: shapeRng.range(0.21, 0.27),
        weight: 0.68,
      },
      {
        x: 0.67 + mainShiftX * 0.5 + shapeRng.range(-0.08, 0.09),
        y: 0.55 + mainShiftY * 0.5 + shapeRng.range(-0.11, 0.11),
        rx: shapeRng.range(0.2, 0.26),
        ry: shapeRng.range(0.21, 0.27),
        weight: 0.68,
      },
      {
        x: 0.5 + shapeRng.range(-0.18, 0.18),
        y: 0.29 + shapeRng.range(-0.06, 0.1),
        rx: shapeRng.range(0.15, 0.21),
        ry: shapeRng.range(0.14, 0.2),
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

  // Inland sea basin jitter, ellipticity & strait angle (`ENG-25`)
  const straitAngle = shapeRng.range(0, Math.PI * 2);
  const inlandSeaShiftX = shapeRng.range(-0.09, 0.09);
  const inlandSeaShiftY = shapeRng.range(-0.07, 0.07);
  const inlandSeaScaleX = shapeRng.range(1.04, 1.28);
  const inlandSeaScaleY = shapeRng.range(1.12, 1.38);

  // Tectonic ridge splines: sweeping curved primary range + branching spur with saddles/passes
  interface RidgeSeg {
    ax: number;
    ay: number;
    bx: number;
    by: number;
    lenSq: number;
    height: number;
    halfWidth: number;
    phase: number;
  }
  const ridgeSegs: RidgeSeg[] = [];
  const pushQuadRidge = (
    p0: [number, number],
    p1: [number, number],
    p2: [number, number],
    peakH: number,
    halfWidth: number,
    steps: number,
    phase: number,
  ) => {
    let prev = p0;
    for (let s = 1; s <= steps; s += 1) {
      const t = s / steps;
      const inv = 1 - t;
      const next: [number, number] = [
        inv * inv * p0[0] + 2 * inv * t * p1[0] + t * t * p2[0],
        inv * inv * p0[1] + 2 * inv * t * p1[1] + t * t * p2[1],
      ];
      // Taper ridge height gently at termini with subtle saddle variation
      const env = Math.sin(Math.PI * (0.12 + t * 0.76));
      const saddle = 0.78 + 0.22 * Math.cos(t * Math.PI * 3.0 + phase);
      const dx = next[0] - prev[0];
      const dy = next[1] - prev[1];
      ridgeSegs.push({
        ax: prev[0],
        ay: prev[1],
        bx: next[0],
        by: next[1],
        lenSq: Math.max(1e-6, dx * dx + dy * dy),
        height: peakH * env * saddle,
        halfWidth,
        phase: phase + t * Math.PI * 2,
      });
      prev = next;
    }
  };

  if (safeTemplate === 'single-continent' || safeTemplate === 'shattered') {
    const cxR = lobes[0]?.x ?? 0.5;
    const cyR = lobes[0]?.y ?? 0.5;
    // Skew primary range diagonally across the continent (never a flat central mound)
    const ang = shapeRng.range(-0.62, 0.62) + (shapeRng.next() < 0.5 ? 0 : Math.PI * 0.5);
    const span = shapeRng.range(0.24, 0.34);
    const dxR = Math.cos(ang) * span;
    const dyR = Math.sin(ang) * span;
    const nxR = -Math.sin(ang);
    const nyR = Math.cos(ang);
    const bow = shapeRng.range(0.06, 0.13) * (shapeRng.next() < 0.5 ? 1 : -1);
    const rP0: [number, number] = [clamp01(cxR - dxR), clamp01(cyR - dyR)];
    const rP2: [number, number] = [clamp01(cxR + dxR), clamp01(cyR + dyR)];
    const rP1: [number, number] = [clamp01(cxR + nxR * bow), clamp01(cyR + nyR * bow)];
    const ridgePhase = shapeRng.range(0, Math.PI * 2);
    pushQuadRidge(rP0, rP1, rP2, safeTemplate === 'single-continent' ? 0.31 : 0.24, 0.088, 10, ridgePhase);

    // Secondary spur ridge branching cleanly off the primary chain
    const spurSign = bow >= 0 ? -1 : 1;
    const sStart: [number, number] = [
      cxR + dxR * shapeRng.range(-0.22, 0.22) + nxR * bow * 0.35,
      cyR + dyR * shapeRng.range(-0.22, 0.22) + nyR * bow * 0.35,
    ];
    const spurLen = shapeRng.range(0.14, 0.21);
    const sAng = ang + spurSign * shapeRng.range(0.75, 1.18);
    const sEnd: [number, number] = [
      clamp01(sStart[0] + Math.cos(sAng) * spurLen),
      clamp01(sStart[1] + Math.sin(sAng) * spurLen),
    ];
    const sMid: [number, number] = [
      clamp01((sStart[0] + sEnd[0]) * 0.5 - Math.sin(sAng) * spurLen * 0.18),
      clamp01((sStart[1] + sEnd[1]) * 0.5 + Math.cos(sAng) * spurLen * 0.18),
    ];
    pushQuadRidge(sStart, sMid, sEnd, 0.21, 0.072, 6, ridgePhase + 1.9);
  }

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
      const dx = (wx - (0.5 + inlandSeaShiftX)) * inlandSeaScaleX;
      const dy = (wy - (0.5 + inlandSeaShiftY)) * inlandSeaScaleY;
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

    // Evaluate sweeping tectonic ridge spine uplift & foothill apron
    let tectonicUplift = 0;
    if (ridgeSegs.length > 0) {
      for (let ri = 0; ri < ridgeSegs.length; ri += 1) {
        const rs = ridgeSegs[ri];
        const dx = rs.bx - rs.ax;
        const dy = rs.by - rs.ay;
        const t = clamp01(((wx - rs.ax) * dx + (wy - rs.ay) * dy) / rs.lenSq);
        const cx = rs.ax + dx * t;
        const cy = rs.ay + dy * t;
        const d = Math.hypot(wx - cx, wy - cy);
        const u = d / rs.halfWidth;
        if (u > 2.6) continue;
        // Sharp alpine spine riding atop a broad rolling foothill skirt
        const spine = Math.exp(-u * u * 1.45);
        const skirt = Math.exp(-u * u * 0.42) * 0.34;
        const contrib = rs.height * (spine * (0.68 + 0.52 * ridgeVal) + skirt);
        if (contrib > tectonicUplift) {
          tectonicUplift = contrib;
        }
      }
    }

    let combined: number;
    if (safeTemplate === 'archipelago') {
      combined = shapeMask * 0.56 + detail * 0.52 - 0.08;
    } else if (safeTemplate === 'shattered') {
      combined = shapeMask * 0.54 + detail * 0.42 + tectonicUplift * 0.85 - 0.07;
    } else if (safeTemplate === 'inland-sea') {
      combined = shapeMask * 0.64 + detail * 0.44 - 0.05;
    } else {
      // single-continent: broad undulating lowland platform + dramatic curved tectonic ridge chains
      combined = shapeMask * 0.54 + detail * 0.36 + tectonicUplift * 0.96 - 0.06;
    }

    // Apply soft ocean framing near map boundaries
    const framed = combined * (0.22 + 0.78 * edgeFade);
    return clamp01(framed);
  };

  return { sample };
}
