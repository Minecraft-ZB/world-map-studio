import { clamp01 } from './geometry';

const ELEVATION_MAX_METERS = 4200;

const ELEVATION_CURVE_EXPONENT = 1.28;

/**
 * Maps normalized land elevation `[seaLevel .. 1]` to realistic meters `[0 .. 4,200 m]`
 * with rich plain/foothill vertical resolution (`rel^1.28 * 4200`) while preserving
 * `>= 3200m` alpine cordillera peaks.
 */
export function normalizedElevationToMeters(
  elevation: number,
  seaLevel: number,
): number {
  if (seaLevel >= 0.99 || elevation <= seaLevel) return 0;
  const rel = clamp01((elevation - seaLevel) / (1 - seaLevel));
  return Math.round(Math.pow(rel, ELEVATION_CURVE_EXPONENT) * ELEVATION_MAX_METERS);
}

export function metersToNormalizedElevation(meters: number, seaLevel: number): number {
  if (seaLevel >= 0.99 || meters <= 0) return seaLevel;
  const rel = Math.pow(
    clamp01(meters / ELEVATION_MAX_METERS),
    1 / ELEVATION_CURVE_EXPONENT,
  );
  return clamp01(seaLevel + rel * (1 - seaLevel));
}
