/**
 * World Map Studio — Organic City Engine: Step 2 — Organic Curved Walls, Hazard Clipping & Patrol Buffers
 * (`src/generators/city/wallBuilder.ts`)
 *
 * Pure TypeScript — ZERO React, ZERO DOM, ZERO browser globals.
 */

import type { BoundaryAnchor } from '../../schema/atlas';
import type {
  CityLandmarkRingHint,
  CityMorphology,
  StreetWallGate,
  StreetWallRing,
} from '../../schema/engine-contract';
import type { Vec2 } from '../../schema/types';
import {
  clamp,
  dist,
  ensurePositiveWinding,
  polygonCentroid,
} from '../../engine/geometry';
import type { Prng } from '../../engine/prng';
import {
  angularDiffDegLocal,
  closeRing,
  mToUClamped,
  r2,
  type ResolvedCityConfig,
  roundPt,
  stripClosingDuplicate,
} from './shared';
import {
  type BBox4,
  bboxOfPts,
  bboxOutsidePolyBands,
  buildPolyCache,
  minDistToPolylineXY,
  pointInPolyCache,
  pointToPolyDistance,
  type PolyCache,
  polyCacheWithinDist,
  polylineWithinDist,
} from './geometry';
import {
  buildWallSegCaches,
  closestPointOnSeg,
  offsetRadialRing,
  pointInAnyWater,
  polylineLength,
  properCrossPoint,
  segSegClosestPair,
  simplifyRdp,
  type WallSegCache,
} from './polylineOps';
import type { WaterBuildResult } from './hydrology';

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
  harborSeaEdge: 'north' | 'east' | 'south' | 'west' = 'south',
  harborPoly?: PolyCache,
  harborSeaDir?: Vec2,
  harborIsOblique = false,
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
    // On coastal harbors, smoothly clamp sea-facing arc onto dry side of bay across all 360° bearings!
    if (hasHarbor && harborCoastline && harborCoastline.length >= 2) {
      if (harborIsOblique && harborPoly && harborSeaDir) {
        let safety = 0;
        while (
          safety < 48 &&
          (pointInPolyCache(px, py, harborPoly) || minDistToPolylineXY(px, py, harborCoastline) < 9.5)
        ) {
          px -= harborSeaDir[0] * 10;
          py -= harborSeaDir[1] * 10;
          if (bounds) {
            px = clamp(px, pad, maxW);
            py = clamp(py, pad, maxH);
          }
          safety += 1;
        }
      } else if (harborSeaEdge === 'east' || harborSeaEdge === 'west') {
        for (let k = 1; k < harborCoastline.length; k += 1) {
          const ca = harborCoastline[k - 1];
          const cb = harborCoastline[k];
          if (py >= Math.min(ca[1], cb[1]) - 2 && py <= Math.max(ca[1], cb[1]) + 2) {
            const t = Math.abs(cb[1] - ca[1]) > 1e-4 ? clamp((py - ca[1]) / (cb[1] - ca[1]), 0, 1) : 0.5;
            const cxShore = ca[0] + (cb[0] - ca[0]) * t;
            px = harborSeaEdge === 'east' ? Math.min(px, cxShore - 8) : Math.max(px, cxShore + 8);
            break;
          }
        }
      } else {
        for (let k = 1; k < harborCoastline.length; k += 1) {
          const ca = harborCoastline[k - 1];
          const cb = harborCoastline[k];
          if (px >= Math.min(ca[0], cb[0]) - 2 && px <= Math.max(ca[0], cb[0]) + 2) {
            const t = Math.abs(cb[0] - ca[0]) > 1e-4 ? clamp((px - ca[0]) / (cb[0] - ca[0]), 0, 1) : 0.5;
            const cyShore = ca[1] + (cb[1] - ca[1]) * t;
            py = harborSeaEdge === 'north' ? Math.max(py, cyShore + 8) : Math.min(py, cyShore - 8);
            break;
          }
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
function clipWallRingAgainstHazards(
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
  // Flush riverbank seating: whenever a wall endpoint stopped > 3u back from an unquayed riverbank
  // (or obliquely far behind a quay), advance it cleanly perpendicular toward the riverbank
  // WITHOUT ever crossing or entering keepOut clearance of any riverside/harbor quay arterial!
  const snapEndpointFlushToRiverbank = (ep: Vec2): Vec2 => {
    if (waters.length === 0) return ep;
    let bestD = Infinity;
    let bestBankPt: Vec2 | null = null;
    for (let wi = 0; wi < waters.length; wi += 1) {
      const openW = waters[wi].open;
      if (openW.length < 3) continue;
      if (bboxOutsidePolyBands(ep[0], ep[1], ep[0], ep[1], 24, waters[wi])) continue;
      for (let k = 0; k < openW.length; k += 1) {
        const qa = openW[k];
        const qb = openW[(k + 1) % openW.length];
        const q = closestPointOnSeg(ep, qa, qb);
        const d = dist(ep, q);
        if (d < bestD) {
          bestD = d;
          bestBankPt = q;
        }
      }
    }
    if (!bestBankPt || bestD <= bankSetback + 0.6 || bestD > 22) return ep;
    const dx = ep[0] - bestBankPt[0];
    const dy = ep[1] - bestBankPt[1];
    const dl = Math.max(1e-6, Math.hypot(dx, dy));
    const ux = dx / dl;
    const uy = dy / dl;
    const targetClear = Math.max(1.8, bankSetback * 0.85);
    // March toward riverbank in 1.2u steps, stopping cleanly before any water or quay arterial keepOut!
    let bestCand: Vec2 = ep;
    const maxAdv = bestD - targetClear;
    for (let adv = 1.2; adv <= maxAdv + 0.01; adv += 1.2) {
      const stepAdv = Math.min(adv, maxAdv);
      const cand: Vec2 = roundPt([ep[0] - ux * stepAdv, ep[1] - uy * stepAdv]);
      if (pointInAnyWater(cand[0], cand[1], waters, targetClear - 0.1)) break;
      let hitsQuay = false;
      const sMinX = Math.min(ep[0], cand[0]);
      const sMaxX = Math.max(ep[0], cand[0]);
      const sMinY = Math.min(ep[1], cand[1]);
      const sMaxY = Math.max(ep[1], cand[1]);
      for (let ki = 0; ki < keepOut.length && !hitsQuay; ki += 1) {
        const ko = keepOut[ki];
        const clr = ko.clearance;
        if (sMaxX + clr < ko.box.minX || sMinX - clr > ko.box.maxX || sMaxY + clr < ko.box.minY || sMinY - clr > ko.box.maxY) {
          continue;
        }
        for (let j = 1; j < ko.line.length; j += 1) {
          const ka = ko.line[j - 1];
          const kb = ko.line[j];
          if (properCrossPoint(ep, cand, ka, kb)) {
            hitsQuay = true;
            break;
          }
          const cl = segSegClosestPair(ep, cand, ka, kb);
          if (cl.d < clr) {
            hitsQuay = true;
            break;
          }
        }
      }
      if (hitsQuay) break;
      bestCand = cand;
    }
    return bestCand;
  };

  const segments: Vec2[][] = [];
  const towers: Vec2[] = [];
  let current: Vec2[] = [];
  const pushClippedRun = (run: Vec2[]): void => {
    if (run.length < 3 || polylineLength(run) < minSegLen) return;
    const simp = simplifyRdp(run, 0.2).map(roundPt);
    const pStart = snapEndpointFlushToRiverbank(simp[0]);
    if (dist(pStart, simp[0]) >= 1.2) simp.unshift(pStart);
    const pEnd = snapEndpointFlushToRiverbank(simp[simp.length - 1]);
    if (dist(pEnd, simp[simp.length - 1]) >= 1.2) simp.push(pEnd);
    segments.push(simp);
    towers.push(simp[0], simp[simp.length - 1]);
  };
  for (let k = 0; k < m; k += 1) {
    const idx = (startWet + k) % m;
    if (denseDry[idx] === 1) {
      current.push(roundPt(dense[idx]));
    } else if (current.length > 0) {
      pushClippedRun(current);
      current = [];
    }
  }
  if (current.length > 0) pushClippedRun(current);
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
  const harborSeaEdge = water.harborSeaEdge ?? 'south';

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
    false,
    harborSeaEdge,
    water.harborPoly,
    water.harborSeaDir,
    Boolean(water.harborIsOblique),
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
    2:
      config.citadelPlinthRatio && config.citadelPlinthRatio > 0.3
        ? [1.0, clamp(config.citadelPlinthRatio + 0.08, 0.76, 0.83)]
        : [1.0, config.blueprint?.spatialPlan?.extramural ? 0.36 : 0.5],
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
  const isCitadelGround2Ring = Boolean(config.citadelPlinthRatio && config.citadelPlinthRatio > 0.3 && ringCount === 2);
  const palaceCenter: Vec2 =
    config.morphology === 'imperial_grid'
      ? [coreCenter[0], coreCenter[1] - ry * 0.03]
      : isCitadelGround2Ring
        ? [roughPalaceX, coreCenter[1] + ry * 0.06]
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
    const ringRy = ry * ratio * (r === ringCount - 1 && !isCitadelGround2Ring ? 0.90 : 0.96);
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
      // Guarantee every inner vertex stays comfortably inside the outer wall ring (>= 22u margin)
      const outerCache = outerCacheShared ?? buildPolyCache(outerOpen);
      ringPts = closeRing(
        ensurePositiveWinding(
          stripClosingDuplicate(rawInner).map(([x, y]) => {
            if (pointInPolyCache(x, y, outerCache) && !polyCacheWithinDist(x, y, outerCache, 24)) {
              return [r2(x), r2(y)] as Vec2;
            }
            let tx = x;
            let ty = y;
            for (let k = 1; k <= 10; k += 1) {
              const s = 1 - k * 0.06;
              tx = targetCx + (x - targetCx) * s;
              ty = targetCy + (y - targetCy) * s;
              if (pointInPolyCache(tx, ty, outerCache) && !polyCacheWithinDist(tx, ty, outerCache, 24)) break;
            }
            return [r2(tx), r2(ty)] as Vec2;
          }),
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
    // Keep legitimate riverbank wall arcs intact while dropping tiny disconnected splinters!
    const isCanalCity = config.waterFeatureMode === 'canal_network' || config.morphology === 'canal_venice';
    const minSegLen = r === 0 ? (isCanalCity ? 82 : 145) : 260;
    const clipped = clipWallRingAgainstHazards(
      ringPts,
      water.waterCaches,
      isHarborCity ? 3.5 : 2.8,
      keepOut,
      minSegLen,
    );
    const openRing = stripClosingDuplicate(ringPts);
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

    const isCoastalFortressMoat = r === 0 && config.includeMoat && isHarborCity && config.isFortress;
    const hasInlandMoat =
      r === 0 &&
      config.includeMoat &&
      !isHarborCity &&
      (water.riverCenterlines.length === 0 || config.isFortress);
    const hasMoat = hasInlandMoat || isCoastalFortressMoat;
    const moatUnitScale = clamp(2.0 / Math.max(0.5, config.metersPerUnit), 0.36, 1.35);
    const moatInnerOff = thickness * 0.5 + Math.max(1.5, 3.2 * moatUnitScale);
    const moatOuterOff = thickness * 0.5 + Math.max(8.2, 14.5 * moatUnitScale);
    let moatInnerRing: Vec2[] | undefined;
    let moatOuterRing: Vec2[] | undefined;
    if (hasInlandMoat) {
      moatInnerRing = closeRing(offsetRadialRing(openRing, coreCenter[0], coreCenter[1], moatInnerOff).map(roundPt));
      moatOuterRing = closeRing(offsetRadialRing(openRing, coreCenter[0], coreCenter[1], moatOuterOff).map(roundPt));
    } else if (isCoastalFortressMoat) {
      // Closed C-shaped sea-fed landward moat polygon hugging the landward bastion wall (moatInnerRing: undefined, 0 chord across bay!)
      let landSeg: Vec2[] = solidLines[0] ?? openRing;
      let bestSegL = -1;
      for (const sl of solidLines) {
        const l = polylineLength(sl);
        if (l > bestSegL) {
          bestSegL = l;
          landSeg = sl;
        }
      }
      if (landSeg.length >= 3) {
        const innerArc: Vec2[] = [];
        const outerArc: Vec2[] = [];
        const segN = landSeg.length;
        for (let i = 0; i < segN; i += 1) {
          const prev = landSeg[Math.max(0, i - 1)];
          const next = landSeg[Math.min(segN - 1, i + 1)];
          const tx = next[0] - prev[0];
          const ty = next[1] - prev[1];
          const tl = Math.max(1e-6, Math.hypot(tx, ty));
          let nx = -ty / tl;
          let ny = tx / tl;
          // Outward away from city coreCenter
          if ((landSeg[i][0] - coreCenter[0]) * nx + (landSeg[i][1] - coreCenter[1]) * ny < 0) {
            nx = -nx;
            ny = -ny;
          }
          // Extend start/end points gently seaward (+12u) so sea-fed moat joins the bay cleanly
          let ex = landSeg[i][0];
          let ey = landSeg[i][1];
          if (i === 0) {
            ex -= (tx / tl) * 12;
            ey -= (ty / tl) * 12;
          } else if (i === segN - 1) {
            ex += (tx / tl) * 12;
            ey += (ty / tl) * 12;
          }
          innerArc.push(roundPt([clamp(ex + nx * moatInnerOff, 4, width - 4), clamp(ey + ny * moatInnerOff, 4, height - 4)]));
          outerArc.push(roundPt([clamp(ex + nx * moatOuterOff, 4, width - 4), clamp(ey + ny * moatOuterOff, 4, height - 4)]));
        }
        moatOuterRing = closeRing(ensurePositiveWinding([...outerArc, ...innerArc.slice().reverse()]));
        moatInnerRing = undefined;
      }
    }

    const gates: StreetWallGate[] = [];
    const ringCenterPt = polygonCentroid(openRing);
    const isOrth = config.morphology === 'imperial_grid';
    const impEwAxisY = isOrth ? computeImperialEwAxisY(coreCenter[1], (outerMaxY - outerMinY) * 0.5) : coreCenter[1];
    const effectiveSeaAngle =
      water.harborSeaAngleRad ??
      config.seaAngleRad ??
      (water.harborSeaDir ? Math.atan2(water.harborSeaDir[1], water.harborSeaDir[0]) : undefined);
    if (r === 0) {
      for (const anchor of anchors) {
        if (anchor.kind === 'air_lane') continue;
        // Coastline edge boundary is NOT a city gate; sea_lane on a walled coastal city gets a waterfront harbor_gate directly on the coastal hull!
        if (isHarborCity && anchor.kind === 'coastline') continue;
        if (!isHarborCity && (anchor.kind === 'sea_lane' || anchor.kind === 'coastline')) continue;
        // River anchors are only harbor_gate when actually flush on a riverbank; sea_lane only when adjacent to harborPoly!
        let gateKind: StreetWallGate['kind'] =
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
        // Strict coastal harbor_gate guard: NEVER place a harbor_gate on an inland wall far from harborPoly!
        if (isHarborCity && gateKind === 'harbor_gate' && water.harborPoly && effectiveSeaAngle !== undefined) {
          const dHarbor = pointToPolyDistance(gp[0], gp[1], water.harborPoly.open);
          const gBear = Math.atan2(gp[1] - mapCy, gp[0] - mapCx);
          const angErr = angularDiffDegLocal(gBear, effectiveSeaAngle);
          if (dHarbor > 35 || angErr > 65) {
            let snapIdx = -1;
            let bestSc = Infinity;
            for (let i = 0; i < openRing.length; i += 1) {
              const p = openRing[i];
              const dp = pointToPolyDistance(p[0], p[1], water.harborPoly.open);
              if (dp > 28) continue;
              const pAng = angularDiffDegLocal(Math.atan2(p[1] - mapCy, p[0] - mapCx), effectiveSeaAngle);
              if (pAng > 55) continue;
              if (gates.some((g) => dist(g.position, p) < 22)) continue;
              const sc = dist(p, anchorPt) * 0.5 + dp * 2 + pAng;
              if (sc < bestSc) {
                bestSc = sc;
                snapIdx = i;
              }
            }
            if (snapIdx < 0) continue;
            gp = openRing[snapIdx];
            edgePrev = openRing[(snapIdx - 1 + openRing.length) % openRing.length];
            edgeNext = openRing[(snapIdx + 1) % openRing.length];
          }
        }
        // Allow river & coastal sea_lane anchors to sit flush on riverbanks / coastal quays instead of snapping 40–140u onto dry inland wall!
        if (anchor.kind === 'river') {
          let nearWaterD = Infinity;
          for (let wi = 0; wi < water.waterCaches.length; wi += 1) {
            const d = pointToPolyDistance(gp[0], gp[1], water.waterCaches[wi].open);
            if (d < nearWaterD) nearWaterD = d;
          }
          // River crossing already handled by twin riverbank watergate bastions; skip emitting a duplicate dry-land harbor_gate
          if (nearWaterD > 26 || towers.some((tw) => dist(tw, gp!) < 28)) continue;
        } else if (!(isHarborCity && anchor.kind === 'sea_lane') && !isSolidSpot(gp, 18)) {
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
        // Hard Shift-Left invariant: NEVER emit a harbor_gate on a dry / non-water edge!
        if (gateKind === 'harbor_gate') {
          let minWaterEdgeD = Infinity;
          if (water.harborPoly) {
            minWaterEdgeD = pointToPolyDistance(gp[0], gp[1], water.harborPoly.open);
          } else {
            for (let wi = 0; wi < water.waterCaches.length; wi += 1) {
              const d = pointToPolyDistance(gp[0], gp[1], water.waterCaches[wi].open);
              if (d < minWaterEdgeD) minWaterEdgeD = d;
            }
          }
          if (minWaterEdgeD > 28) {
            if (anchor.kind === 'sea_lane' || anchor.kind === 'coastline' || anchor.kind === 'river') continue;
            gateKind = 'gate';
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

      const allCardinals: ReadonlyArray<{ name: string; angle: number; edge: 'north' | 'east' | 'south' | 'west' }> = [
        { name: '北门', angle: -Math.PI * 0.5, edge: 'north' },
        { name: '东门', angle: 0, edge: 'east' },
        { name: '南门', angle: Math.PI * 0.5, edge: 'south' },
        { name: '西门', angle: Math.PI, edge: 'west' },
      ];
      const cardinalSpecs = allCardinals.filter(
        (cs) =>
          !(
            isHarborCity &&
            (cs.edge === harborSeaEdge ||
              (effectiveSeaAngle !== undefined && angularDiffDegLocal(cs.angle, effectiveSeaAngle) <= 55))
          ),
      );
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
        if (!isSolidSpot(pos, 24)) continue;
        gates.push({
          id: `gate-r${r}-${gi}`,
          name,
          position: pos,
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
      label: config.blueprint?.spatialPlan?.walls[r] || labelMap[role],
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
