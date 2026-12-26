/**
 * World Map Studio — Deterministic PRNG (cyrb128 + xoshiro128**)
 *
 * Pure TypeScript, zero Math.random(), zero Date.now(), zero browser globals.
 * Supports domain-separated `.fork(domain)` streams so changing downstream
 * parameters (e.g. realmCount, settlementDensity) never alters upstream stages
 * (mesh, coastlines, rivers).
 */

export interface Prng {
  readonly seed: string;
  /** Uniform float in [0, 1). */
  next(): number;
  /** Uniform float in [min, max). */
  range(min: number, max: number): number;
  /** Uniform integer in [min, max] (inclusive). */
  nextInt(min: number, max: number): number;
  /** Returns true with probability p in [0, 1]. */
  chance(probability: number): boolean;
  /** Picks one deterministic element from a non-empty array. */
  pick<T>(items: readonly T[]): T;
  /** Returns a deterministically shuffled shallow copy of items. */
  shuffle<T>(items: readonly T[]): T[];
  /** Derives an independent child PRNG scoped to `domain`. */
  fork(domain: string): Prng;
}

/**
 * cyrb128 string hash producing four 32-bit unsigned integers suitable for
 * seeding xoshiro128**. Guarantees non-all-zero output.
 */
export function cyrb128(input: string): [number, number, number, number] {
  let h1 = 1779033703;
  let h2 = 3144134277;
  let h3 = 1013904242;
  let h4 = 2773480762;

  for (let i = 0; i < input.length; i++) {
    const k = input.charCodeAt(i);
    h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
    h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
    h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
    h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
  }

  h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
  h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
  h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
  h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);

  const s0 = (h1 ^ h2 ^ h3 ^ h4) >>> 0;
  const s1 = (h2 ^ h1) >>> 0;
  const s2 = (h3 ^ h1) >>> 0;
  const s3 = (h4 ^ h1) >>> 0;

  if ((s0 | s1 | s2 | s3) === 0) {
    return [0x9e3779b9, 0x243f6a88, 0xb7e15162, 0x6a09e667];
  }

  return [s0, s1, s2, s3];
}

function rotl32(x: number, k: number): number {
  return ((x << k) | (x >>> (32 - k))) >>> 0;
}

/**
 * Creates a deterministic xoshiro128** pseudo-random number generator from a string seed.
 */
export function createPrng(seed: string): Prng {
  const normalizedSeed = seed.length > 0 ? seed : 'default-world-seed';
  let [s0, s1, s2, s3] = cyrb128(normalizedSeed);

  const nextUint32 = (): number => {
    const result = Math.imul(rotl32(Math.imul(s1, 5) >>> 0, 7), 9) >>> 0;
    const t = (s1 << 9) >>> 0;

    s2 = (s2 ^ s0) >>> 0;
    s3 = (s3 ^ s1) >>> 0;
    s1 = (s1 ^ s2) >>> 0;
    s0 = (s0 ^ s3) >>> 0;

    s2 = (s2 ^ t) >>> 0;
    s3 = rotl32(s3, 11);

    return result;
  };

  const next = (): number => nextUint32() / 4294967296;

  const range = (min: number, max: number): number => min + next() * (max - min);

  const nextInt = (min: number, max: number): number => {
    const lo = Math.ceil(Math.min(min, max));
    const hi = Math.floor(Math.max(min, max));
    if (lo >= hi) {
      return lo;
    }
    return lo + Math.floor(next() * (hi - lo + 1));
  };

  const chance = (probability: number): boolean => {
    if (probability <= 0) return false;
    if (probability >= 1) return true;
    return next() < probability;
  };

  const pick = <T>(items: readonly T[]): T => {
    if (items.length === 0) {
      throw new Error('Cannot pick from an empty array.');
    }
    return items[Math.floor(next() * items.length)];
  };

  const shuffle = <T>(items: readonly T[]): T[] => {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(next() * (i + 1));
      const tmp = copy[i];
      copy[i] = copy[j];
      copy[j] = tmp;
    }
    return copy;
  };

  const fork = (domain: string): Prng =>
    createPrng(`${normalizedSeed.length}:${normalizedSeed}::${domain}`);

  return {
    seed: normalizedSeed,
    next,
    range,
    nextInt,
    chance,
    pick,
    shuffle,
    fork,
  };
}
