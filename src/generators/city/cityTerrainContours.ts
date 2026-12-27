/**
 * World Map Studio — Step-0 Continuous City Elevation Field & Hydrology-Aware Micro-Contours
 * (`src/generators/city/cityTerrainContours.ts`)
 *
 * Pure TypeScript, zero React / DOM / Zod dependencies.
 * Provides:
 * - `CityElevationField`: single source of truth continuous heightfield queried by
 *   road generation (tensor field / slope avoidance), block/parcel splitting,
 *   building placement, AND micro-contour extraction.
 * - `sampleCityElevation(field, x, y)`: zero-allocation bilinear sampler returning
 *   height, meters, gradient (`gradX`, `gradY`), slope magnitude, and unit contour tangent.
 * - `buildHydrologyAwareMicroContours(params, prebuiltField?)`: stitched, Chaikin-smoothed
 *   elevation contour polylines guaranteed consistent with rivers, harbors, canals, moats,
 *   citadel plateau, and parent world coast slope.
 */

import type {
  StreetMicroContourLevel,
  StreetWaterFeature,
} from '../../schema/engine-contract';
import type { SettlementKind, Vec2 } from '../../schema/types';
import {
  chaikinSmoothClosed,
  chaikinSmoothOpen,
  clamp,
  clamp01,
} from '../../engine/geometry';
import { createSimplex2D, fbm2D } from '../../engine/noise';
import { FastXoshiroPrng } from '../buildingSynthesizer';

export type CardinalEdge = 'north' | 'east' | 'south' | 'west';

export interface CityTerrainContourParams {
  width: number;
  height: number;
  seed: string;
  coreCenter?: Vec2;
  coreRadiusX?: number;
  coreRadiusY?: number;
  waterFeatures?: readonly StreetWaterFeature[];
  moatRings?: ReadonlyArray<{ inner?: readonly Vec2[]; outer?: readonly Vec2[] }>;
  coastEdge?: CardinalEdge;
  /** Parent world terrain elevation in [0, 1]. */
  baseElevationNormalized?: number;
  /** Parent world terrain roughness in [0, 1]. */
  roughness?: number;
  settlementKind?: SettlementKind;
}

export interface CityElevationField {
  readonly width: number;
  readonly height: number;
  readonly cols: number;
  readonly rows: number;
  readonly dx: number;
  readonly dy: number;
  readonly baseMeters: number;
  /** Normalized height grid of length `(cols + 1) * (rows + 1)`. */
  readonly grid: Float64Array;
}

export interface CityElevationSample {
  elevation: number;
  elevationMeters: number;
  gradX: number;
  gradY: number;
  slope: number;
  contourTangentX: number;
  contourTangentY: number;
}

interface DirectedContourSeg {
  from: Vec2;
  to: Vec2;
  fromKey: string;
  toKey: string;
  used: boolean;
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function keyPt(x: number, y: number): string {
  return `${Math.round(x * 10)}:${Math.round(y * 10)}`;
}

function distToSegmentSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-8) {
    return (px - ax) * (px - ax) + (py - ay) * (py - ay);
  }
  const t = clamp01(((px - ax) * dx + (py - ay) * dy) / lenSq);
  const cx = ax + dx * t;
  const cy = ay + dy * t;
  return (px - cx) * (px - cx) + (py - cy) * (py - cy);
}

function minDistToPolyline(px: number, py: number, pts: readonly Vec2[]): number {
  let best = Infinity;
  for (let i = 1; i < pts.length; i += 1) {
    const dSq = distToSegmentSq(
      px,
      py,
      pts[i - 1][0],
      pts[i - 1][1],
      pts[i][0],
      pts[i][1],
    );
    if (dSq < best) best = dSq;
  }
  return Math.sqrt(best);
}

function pointInRing(px: number, py: number, ring: readonly Vec2[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

/**
 * Bilinearly samples elevation from the raw grid (internal zero-alloc helper).
 */
function sampleGridHeight(field: CityElevationField, x: number, y: number): number {
  const gx = clamp(x / field.dx, 0, field.cols - 1e-6);
  const gy = clamp(y / field.dy, 0, field.rows - 1e-6);
  const c0 = Math.floor(gx);
  const r0 = Math.floor(gy);
  const c1 = Math.min(field.cols, c0 + 1);
  const r1 = Math.min(field.rows, r0 + 1);
  const fx = gx - c0;
  const fy = gy - r0;
  const stride = field.cols + 1;
  const v00 = field.grid[r0 * stride + c0];
  const v10 = field.grid[r0 * stride + c1];
  const v01 = field.grid[r1 * stride + c0];
  const v11 = field.grid[r1 * stride + c1];
  const top = v00 + (v10 - v00) * fx;
  const bot = v01 + (v11 - v01) * fx;
  return top + (bot - top) * fy;
}

/**
 * Samples the continuous Step-0 `CityElevationField` at logical coordinate `(x, y)`.
 * Returns normalized elevation, estimated meters, finite-difference gradient, slope magnitude,
 * and unit contour tangent vector (`(-gradY, gradX) / slope`).
 */
export function sampleCityElevation(
  field: CityElevationField,
  x: number,
  y: number,
): CityElevationSample {
  const elevation = sampleGridHeight(field, x, y);
  const epsX = field.dx * 0.5;
  const epsY = field.dy * 0.5;
  const hL = sampleGridHeight(field, x - epsX, y);
  const hR = sampleGridHeight(field, x + epsX, y);
  const hU = sampleGridHeight(field, x, y - epsY);
  const hD = sampleGridHeight(field, x, y + epsY);
  const gradX = (hR - hL) / (2 * epsX);
  const gradY = (hD - hU) / (2 * epsY);
  const slope = Math.hypot(gradX, gradY);
  // Contour tangent runs perpendicular to gradient (level curve direction)
  const contourTangentX = slope > 1e-7 ? -gradY / slope : 1;
  const contourTangentY = slope > 1e-7 ? gradX / slope : 0;
  const elevationMeters = field.baseMeters + (elevation + 0.26) * 98;
  return {
    elevation,
    elevationMeters,
    gradX,
    gradY,
    slope,
    contourTangentX,
    contourTangentY,
  };
}

/**
 * Builds the canonical Step-0 continuous `CityElevationField`:
 * - Rivers, canals, harbors, ponds, and moats carve smooth valley depressions.
 * - Citadel/palace/fortress `coreCenter` rises into a gentle defensible plateau.
 * - Coastal edge (`coastEdge`) slopes gently down toward the sea.
 * - Low-frequency Simplex fBm supplies subtle organic hills/terraces scaled by terrain roughness.
 */
export function createCityElevationField(
  params: CityTerrainContourParams,
): CityElevationField {
  const {
    width,
    height,
    seed,
    waterFeatures = [],
    moatRings = [],
    coastEdge,
    baseElevationNormalized = 0.56,
    roughness = 0.25,
    settlementKind,
  } = params;

  const coreCenter: Vec2 = params.coreCenter ?? [width * 0.5, height * 0.44];
  const coreRx = Math.max(90, params.coreRadiusX ?? width * 0.26);
  const coreRy = Math.max(70, params.coreRadiusY ?? height * 0.24);
  const isFlatAirport = settlementKind === 'airport';

  const noise = createSimplex2D(
    FastXoshiroPrng.fromSeed(`${seed}:hydro-micro-contours-v2`),
  );

  // Precompute lightweight bboxes for water polygons so grid sampling stays sub-millisecond
  const waterMeta = waterFeatures
    .filter((wf) => wf.polygon.length >= 3)
    .map((wf) => {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const p of wf.polygon) {
        if (p[0] < minX) minX = p[0];
        if (p[1] < minY) minY = p[1];
        if (p[0] > maxX) maxX = p[0];
        if (p[1] > maxY) maxY = p[1];
      }
      const isDeep = wf.kind === 'harbor' || wf.kind === 'river';
      return {
        kind: wf.kind,
        poly: wf.polygon,
        centerline: wf.centerline,
        minX,
        minY,
        maxX,
        maxY,
        carveDepth: isDeep ? 0.46 : 0.32,
        bankRadius: wf.kind === 'harbor' ? 175 : wf.kind === 'river' ? 135 : 75,
      };
    });

  const cols = 28;
  const rows = 18;
  const dx = width / cols;
  const dy = height / rows;
  const grid = new Float64Array((cols + 1) * (rows + 1));

  // Scale relief amplitude gently with world roughness (airports stay graded flat)
  const noiseAmp = isFlatAirport
    ? 0.08
    : clamp(0.18 + roughness * 0.26, 0.16, 0.42);
  const plateauAmp = isFlatAirport
    ? 0.04
    : settlementKind === 'fortress' || settlementKind === 'capital'
      ? 0.34
      : settlementKind === 'city'
        ? 0.24
        : 0.14;
  const baseMeters = Math.max(
    10,
    Math.round(clamp(baseElevationNormalized - 0.35, 0, 0.6) * 260),
  );

  for (let r = 0; r <= rows; r += 1) {
    const py = r * dy;
    const ny = py / height;
    for (let c = 0; c <= cols; c += 1) {
      const px = c * dx;
      const nx = px / width;

      // 1. Subtle natural rolling hills
      let h =
        fbm2D(noise, nx * 1.4, ny * 1.0, {
          octaves: 3,
          lacunarity: 2.0,
          gain: 0.48,
          scale: 2.2,
        }) * noiseAmp;

      // 2. Gentle defensible plateau at the citadel / town core
      const pdx = (px - coreCenter[0]) / coreRx;
      const pdy = (py - coreCenter[1]) / coreRy;
      const pd2 = pdx * pdx + pdy * pdy;
      h += plateauAmp * Math.exp(-pd2 * 1.15);

      // 3. Coastal gentle slope descending toward parent sea direction
      if (coastEdge === 'north') {
        h -= 0.42 * Math.exp(-ny * 4.2);
      } else if (coastEdge === 'south') {
        h -= 0.42 * Math.exp(-(1 - ny) * 4.2);
      } else if (coastEdge === 'west') {
        h -= 0.42 * Math.exp(-nx * 4.2);
      } else if (coastEdge === 'east') {
        h -= 0.42 * Math.exp(-(1 - nx) * 4.2);
      }

      // 4. Carve smooth valley depressions along rivers, canals, harbors, ponds
      let waterDepression = 0;
      for (let wi = 0; wi < waterMeta.length; wi += 1) {
        const wm = waterMeta[wi];
        const pad = wm.bankRadius;
        if (
          px < wm.minX - pad ||
          px > wm.maxX + pad ||
          py < wm.minY - pad ||
          py > wm.maxY + pad
        ) {
          continue;
        }
        if (
          px >= wm.minX &&
          px <= wm.maxX &&
          py >= wm.minY &&
          py <= wm.maxY &&
          pointInRing(px, py, wm.poly)
        ) {
          waterDepression = Math.max(waterDepression, wm.carveDepth);
          continue;
        }
        const d =
          wm.centerline && wm.centerline.length >= 2
            ? minDistToPolyline(px, py, wm.centerline)
            : minDistToPolyline(px, py, wm.poly);
        const falloff = Math.exp(-(d * d) / (2 * wm.bankRadius * wm.bankRadius * 0.36));
        const dep = wm.carveDepth * falloff;
        if (dep > waterDepression) waterDepression = dep;
      }
      h -= waterDepression;

      // 5. Shallow ditch depression around exterior moat rings
      for (let mi = 0; mi < moatRings.length; mi += 1) {
        const m = moatRings[mi];
        const ring = m.outer ?? m.inner;
        if (!ring || ring.length < 3) continue;
        const dMoat = minDistToPolyline(px, py, ring);
        if (dMoat < 64) {
          h -= 0.14 * Math.exp(-(dMoat * dMoat) / (2 * 26 * 26));
        }
      }

      grid[r * (cols + 1) + c] = h;
    }
  }

  return { width, height, cols, rows, dx, dy, baseMeters, grid };
}

/**
 * Stitches marching-squares directed edge segments into continuous polylines
 * (preserving closed loops and open boundary curves) and smooths with Chaikin.
 */
function stitchAndSmoothContourSegments(
  segments: readonly DirectedContourSeg[],
  width: number,
  height: number,
): Vec2[][] {
  if (segments.length === 0) return [];

  const adj = new Map<string, DirectedContourSeg[]>();
  const addAdj = (k: string, seg: DirectedContourSeg) => {
    let list = adj.get(k);
    if (!list) {
      list = [];
      adj.set(k, list);
    }
    list.push(seg);
  };

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    addAdj(seg.fromKey, seg);
    addAdj(seg.toKey, seg);
  }

  const out: Vec2[][] = [];

  for (let i = 0; i < segments.length; i += 1) {
    const start = segments[i];
    if (start.used) continue;
    start.used = true;

    const chain: Vec2[] = [start.from, start.to];
    let headKey = start.fromKey;
    let tailKey = start.toKey;
    let closed = headKey === tailKey;

    // Extend forward from tail
    let safety = segments.length + 4;
    while (!closed && safety-- > 0) {
      const list = adj.get(tailKey);
      if (!list) break;
      let nextSeg: DirectedContourSeg | undefined;
      for (let j = 0; j < list.length; j += 1) {
        if (!list[j].used) {
          nextSeg = list[j];
          break;
        }
      }
      if (!nextSeg) break;
      nextSeg.used = true;
      const forward = nextSeg.fromKey === tailKey;
      const nextPt = forward ? nextSeg.to : nextSeg.from;
      const nextKey = forward ? nextSeg.toKey : nextSeg.fromKey;
      if (nextKey === headKey) {
        closed = true;
        break;
      }
      chain.push(nextPt);
      tailKey = nextKey;
    }

    // Extend backward from head if open
    safety = segments.length + 4;
    while (!closed && safety-- > 0) {
      const list = adj.get(headKey);
      if (!list) break;
      let prevSeg: DirectedContourSeg | undefined;
      for (let j = 0; j < list.length; j += 1) {
        if (!list[j].used) {
          prevSeg = list[j];
          break;
        }
      }
      if (!prevSeg) break;
      prevSeg.used = true;
      const prevPt = prevSeg.toKey === headKey ? prevSeg.from : prevSeg.to;
      const prevKey = prevSeg.toKey === headKey ? prevSeg.fromKey : prevSeg.toKey;
      if (prevKey === tailKey) {
        closed = true;
        break;
      }
      chain.unshift(prevPt);
      headKey = prevKey;
    }

    if (chain.length < 3) continue;
    const smoothed = closed
      ? chaikinSmoothClosed(chain, 1, width, height)
      : chaikinSmoothOpen(chain, 1, width, height);
    if (smoothed.length >= 3) {
      out.push(smoothed.map((p) => [round2(p[0]), round2(p[1])] as Vec2));
    }
  }

  return out;
}

/**
 * Generates physically consistent, continuous, smoothed micro-contours directly
 * from a `CityElevationField` (building one if `prebuiltField` is omitted).
 */
export function buildHydrologyAwareMicroContours(
  params: CityTerrainContourParams,
  prebuiltField?: CityElevationField,
): StreetMicroContourLevel[] {
  const fieldObj = prebuiltField ?? createCityElevationField(params);
  const { width, height, cols, rows, dx, dy, baseMeters, grid } = fieldObj;

  // Extract 5 clean contour bands spanning valleys -> hills -> citadel plateau
  const thresholds = [-0.26, -0.08, 0.08, 0.22, 0.35];
  const levels: StreetMicroContourLevel[] = [];

  for (let li = 0; li < thresholds.length; li += 1) {
    const iso = thresholds[li];
    const segs: DirectedContourSeg[] = [];

    for (let r = 0; r < rows; r += 1) {
      const r0Off = r * (cols + 1);
      const r1Off = (r + 1) * (cols + 1);
      const y0 = r * dy;
      const y1 = y0 + dy;
      for (let c = 0; c < cols; c += 1) {
        const v0 = grid[r0Off + c];
        const v1 = grid[r0Off + c + 1];
        const v2 = grid[r1Off + c + 1];
        const v3 = grid[r1Off + c];
        const b0 = v0 >= iso;
        const b1 = v1 >= iso;
        const b2 = v2 >= iso;
        const b3 = v3 >= iso;
        if (b0 === b1 && b1 === b2 && b2 === b3) continue;

        const x0 = c * dx;
        const x1 = x0 + dx;
        const pts: Vec2[] = [];

        if (b0 !== b1) {
          const t = clamp01((iso - v0) / (v1 - v0 + 1e-12));
          pts.push([x0 + dx * t, y0]);
        }
        if (b1 !== b2) {
          const t = clamp01((iso - v1) / (v2 - v1 + 1e-12));
          pts.push([x1, y0 + dy * t]);
        }
        if (b2 !== b3) {
          const t = clamp01((iso - v2) / (v3 - v2 + 1e-12));
          pts.push([x1 - dx * t, y1]);
        }
        if (b3 !== b0) {
          const t = clamp01((iso - v3) / (v0 - v3 + 1e-12));
          pts.push([x0, y1 - dy * t]);
        }

        // Emit paired edges (handles both normal 2-intersection and saddle 4-intersection cells)
        for (let k = 0; k + 1 < pts.length; k += 2) {
          const a = pts[k];
          const b = pts[k + 1];
          const ka = keyPt(a[0], a[1]);
          const kb = keyPt(b[0], b[1]);
          if (ka === kb) continue;
          segs.push({
            from: a,
            to: b,
            fromKey: ka,
            toKey: kb,
            used: false,
          });
        }
      }
    }

    const polylines = stitchAndSmoothContourSegments(segs, width, height);
    if (polylines.length === 0) continue;

    levels.push({
      elevationMeters: baseMeters + li * 15,
      isIndex: li === 1 || li === 3,
      polylines,
    });
  }

  return levels;
}
