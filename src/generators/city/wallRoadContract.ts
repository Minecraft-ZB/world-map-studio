/**
 * World Map Studio — Organic City Engine: Step 5e — Canal/River Bridge Approach Seating & Wall-Road Gate/Trim Contract
 * (`src/generators/city/wallRoadContract.ts`)
 *
 * Pure TypeScript — ZERO React, ZERO DOM, ZERO browser globals.
 */

import type {
  StreetLayoutScene,
  StreetSegment,
  StreetWallGate,
  StreetWallRing,
} from '../../schema/engine-contract';
import { DEFAULT_COORDINATE_HEIGHT, DEFAULT_COORDINATE_WIDTH, type Vec2 } from '../../schema/types';
import { clamp, dist, polygonCentroid } from '../../engine/geometry';
import {
  closeRing,
  EMPTY_POLY,
  mToUClamped,
  r2,
  roundPt,
  stripClosingDuplicate,
} from './shared';
import {
  type BBox4,
  bboxOfPts,
  buildPolyCache,
  FlatSpatialGrid,
  minDistToOpenRing,
  minDistToPolylineXY,
  pointInOpenPolyXY,
  pointInPolyCache,
  pointToPolyDistance,
  pointToSegDistSq,
  polylineWithinDist,
  polyPolylineCloserThan,
  segSegDistSqXY,
} from './geometry';
import {
  closestPointOnSeg,
  cutStreetsAroundPolygon,
  densifyLineAroundPointsMulti,
  polylineLength,
  properCrossPoint,
  segIntersectParams,
  segSegClosestPair,
  splitPolylineByPredicate,
} from './polylineOps';
import { computeOutwardNormalAngle } from './wallBuilder';
import {
  clearStreetsAroundMonumentalBalconies,
  computeMonumentalOverlookDisks,
} from './landmarksAndPlazas';
import { ensureZeroBareWaterCrossings, finalizeWallRoadAndLabels } from './namedStreetsAndBridges';
import {
  pruneOrphanRoadFragments,
  sanitizeStreetHairpins,
  seatUnseatedArterialTermini,
} from './roadConnectivity';

/**
 * Phase 17 Micro-Fix B: Calibrates EVERY canal bridge (`wf.kind === 'canal'`) and `st-bridge-*`
 * deck segment so both abutments sit strictly DRY outside canal water AND seat flush (`<= 0.15u`)
 * directly on connecting vehicular riverbank roads (`arterial | street | alley`).
 */
function seatCanalBridgeAbutments(layout: StreetLayoutScene): BBox4[] {
  const canals = layout.waterFeatures.filter((wf) => wf.kind === 'canal' && wf.bridges && wf.bridges.length > 0);
  if (canals.length === 0) return [];
  const modBoxes: BBox4[] = [];

  const mpu = layout.metersPerUnit ?? 3;
  const allWaterCaches = layout.waterFeatures.map((wf) => buildPolyCache(wf.polygon)).filter((c) => c.open.length >= 3);
  let dryCtxInit = false;
  let wallLines: Array<{ line: Vec2[]; half: number; box: BBox4 }> = [];
  let lmPolys: Array<{ poly: Vec2[]; box: BBox4 }> = [];
  const ensureDryCtx = (): void => {
    if (dryCtxInit) return;
    dryCtxInit = true;
    const walls = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
    wallLines = walls.flatMap((w) =>
      (w.segments && w.segments.length > 0 ? w.segments : [closeRing(stripClosingDuplicate(w.outerRing))]).map((line) => ({
        line,
        half: w.thickness * 0.5,
        box: bboxOfPts(line),
      })),
    );
    lmPolys = (layout.landmarks ?? [])
      .flatMap((lm) => [lm.footprint, ...(lm.wings ?? [])])
      .map((p) => stripClosingDuplicate(p))
      .filter((p) => p.length >= 3)
      .map((poly) => ({ poly, box: bboxOfPts(poly) }));
  };

  const bankRoads: Array<{ st: StreetSegment; box: BBox4 }> = [];
  for (let si = 0; si < layout.streets.length; si += 1) {
    const s = layout.streets[si];
    if (
      !s.elevated &&
      !s.id.startsWith('st-bridge-') &&
      (s.kind === 'arterial' || s.kind === 'street' || s.kind === 'alley') &&
      s.points.length >= 2
    ) {
      bankRoads.push({ st: s, box: bboxOfPts(s.points) });
    }
  }

  const pointInOtherWater = (pt: Vec2): boolean => {
    for (let wi = 0; wi < allWaterCaches.length; wi += 1) {
      if (pointInPolyCache(pt[0], pt[1], allWaterCaches[wi])) return true;
    }
    return false;
  };

  const drySegClear = (a: Vec2, b: Vec2, halfW: number): boolean => {
    ensureDryCtx();
    const steps = Math.max(3, Math.ceil(dist(a, b) / 1.8));
    for (let s = 1; s < steps; s += 1) {
      const t = s / steps;
      const px = a[0] + (b[0] - a[0]) * t;
      const py = a[1] + (b[1] - a[1]) * t;
      if (pointInOtherWater([px, py])) return false;
      for (let wi = 0; wi < wallLines.length; wi += 1) {
        const wl = wallLines[wi];
        const need = wl.half + halfW + 3.1;
        if (px < wl.box.minX - need || px > wl.box.maxX + need || py < wl.box.minY - need || py > wl.box.maxY + need) continue;
        if (minDistToPolylineXY(px, py, wl.line) < need) return false;
      }
      for (let li = 0; li < lmPolys.length; li += 1) {
        const lp = lmPolys[li];
        const need = halfW + 3.2;
        if (px < lp.box.minX - need || px > lp.box.maxX + need || py < lp.box.minY - need || py > lp.box.maxY + need) continue;
        if (pointToPolyDistance(px, py, lp.poly) < need) return false;
      }
    }
    return true;
  };

  let approachSeq = 0;
  for (const wf of canals) {
    const wfCache = buildPolyCache(wf.polygon);
    if (wfCache.open.length < 3 || !wf.bridges) continue;

    for (const br of wf.bridges) {
      const ca = Math.cos(br.angle);
      const sa = Math.sin(br.angle);
      const halfSpan0 = (br.length ?? Math.max(18, br.width * 2.5)) * 0.5;

      const findDryBankLanding = (sign: 1 | -1): Vec2 | null => {
        const dx = ca * sign;
        const dy = sa * sign;
        const maxT = Math.max(44, halfSpan0 + 26);
        const rx0 = br.position[0];
        const ry0 = br.position[1];
        const rx1 = rx0 + dx * maxT;
        const ry1 = ry0 + dy * maxT;
        const rMinX = rx0 < rx1 ? rx0 : rx1;
        const rMaxX = rx0 > rx1 ? rx0 : rx1;
        const rMinY = ry0 < ry1 ? ry0 : ry1;
        const rMaxY = ry0 > ry1 ? ry0 : ry1;
        let bestT = Infinity;
        let bestPt: Vec2 | null = null;
        for (let bi = 0; bi < bankRoads.length; bi += 1) {
          const { st, box: sb } = bankRoads[bi];
          if (rMaxX < sb.minX || rMinX > sb.maxX || rMaxY < sb.minY || rMinY > sb.maxY) continue;
          for (let k = 1; k < st.points.length; k += 1) {
            const oa = st.points[k - 1];
            const ob = st.points[k];
            const hit = segIntersectParams(rx0, ry0, rx1, ry1, oa[0], oa[1], ob[0], ob[1]);
            if (hit && hit[0] > 0.04 && hit[0] <= 1.0) {
              const tDist = hit[0] * maxT;
              const cand: Vec2 = [rx0 + dx * tDist, ry0 + dy * tDist];
              if (!pointInPolyCache(cand[0], cand[1], wfCache) && tDist < bestT) {
                bestT = tDist;
                bestPt = cand;
              }
            }
          }
        }
        if (bestPt) return bestPt;

        let dryT = Math.max(6, halfSpan0);
        while (dryT < maxT && pointInPolyCache(rx0 + dx * dryT, ry0 + dy * dryT, wfCache)) {
          dryT += 1.0;
        }
        const expectedBank: Vec2 = [rx0 + dx * (dryT + 1.5), ry0 + dy * (dryT + 1.5)];
        const ex = expectedBank[0];
        const ey = expectedBank[1];
        let nearestD = 28;
        let nearestPt: Vec2 | null = null;
        for (let bi = 0; bi < bankRoads.length; bi += 1) {
          const { st, box: sb } = bankRoads[bi];
          if (ex < sb.minX - nearestD || ex > sb.maxX + nearestD || ey < sb.minY - nearestD || ey > sb.maxY + nearestD) continue;
          for (let k = 1; k < st.points.length; k += 1) {
            const q = closestPointOnSeg(expectedBank, st.points[k - 1], st.points[k]);
            if (pointInPolyCache(q[0], q[1], wfCache)) continue;
            const proj = (q[0] - rx0) * dx + (q[1] - ry0) * dy;
            if (proj <= 2.5) continue;
            const d = dist(expectedBank, q);
            if (d < nearestD) {
              nearestD = d;
              nearestPt = q;
            }
          }
        }
        if (nearestPt && nearestD <= 14) return nearestPt;

        if (nearestPt && !pointInOtherWater(expectedBank)) {
          const apW = r2(mToUClamped(11.0, mpu, 2.0, 3.8));
          if (drySegClear(expectedBank, nearestPt, apW * 0.5)) {
            const pts: Vec2[] = [roundPt(expectedBank), roundPt(nearestPt)];
            const approach: StreetSegment = {
              id: `st-canal-apch-${approachSeq}`,
              kind: 'street',
              points: pts,
              width: apW,
            };
            approachSeq += 1;
            const apBox = bboxOfPts(pts);
            layout.streets.push(approach);
            bankRoads.push({ st: approach, box: apBox });
            modBoxes.push(apBox);
            return expectedBank;
          }
        }
        return nearestPt;
      };

      const pNeg = findDryBankLanding(-1);
      const pPos = findDryBankLanding(1);
      if (pNeg && pPos) {
        const span = dist(pNeg, pPos);
        if (span >= 8 && span <= 96) {
          const oldPos = br.position;
          const mid: Vec2 = roundPt([(pNeg[0] + pPos[0]) * 0.5, (pNeg[1] + pPos[1]) * 0.5]);
          const newAng = r2(Math.atan2(pPos[1] - pNeg[1], pPos[0] - pNeg[0]));
          br.position = mid;
          br.angle = newAng;
          br.length = r2(span);

          let matchedDeck: StreetSegment | null = null;
          let matchedD = 20;
          for (let si = 0; si < layout.streets.length; si += 1) {
            const st = layout.streets[si];
            if (!st.id.startsWith('st-bridge-') || st.points.length < 2) continue;
            const mPt = st.points[Math.floor(st.points.length * 0.5)];
            const d = dist(mPt, oldPos);
            if (d < matchedD) {
              matchedD = d;
              matchedDeck = st;
            }
          }
          if (matchedDeck) {
            modBoxes.push(bboxOfPts(matchedDeck.points));
            matchedDeck.points = [roundPt(pNeg), mid, roundPt(pPos)];
            modBoxes.push(bboxOfPts(matchedDeck.points));
          }
        }
      }
    }
  }

  for (let si = 0; si < layout.streets.length; si += 1) {
    const st = layout.streets[si];
    if (!st.id.startsWith('st-bridge-') || st.points.length < 2) continue;
    for (let endIdx = 0; endIdx < 2; endIdx += 1) {
      const atStart = endIdx === 0;
      const ep = atStart ? st.points[0] : st.points[st.points.length - 1];
      const epx = ep[0];
      const epy = ep[1];
      let bestD = 18.01;
      let bestPt: Vec2 | null = null;
      for (let bi = 0; bi < bankRoads.length; bi += 1) {
        const { st: bk, box: sb } = bankRoads[bi];
        if (epx < sb.minX - bestD || epx > sb.maxX + bestD || epy < sb.minY - bestD || epy > sb.maxY + bestD) continue;
        for (let k = 1; k < bk.points.length; k += 1) {
          const q = closestPointOnSeg(ep, bk.points[k - 1], bk.points[k]);
          const d = dist(ep, q);
          if (d < bestD && !pointInOtherWater(q)) {
            bestD = d;
            bestPt = q;
          }
        }
      }
      if (bestPt && bestD > 0.25 && bestD <= 18) {
        modBoxes.push(bboxOfPts(st.points));
        if (atStart) st.points[0] = roundPt(bestPt);
        else st.points[st.points.length - 1] = roundPt(bestPt);
        modBoxes.push(bboxOfPts(st.points));
      }
    }
  }
  return modBoxes;
}

/**
 * Wave 2 `[CITY-P1-1]`: Guarantees BOTH dry bank landings of every river/canal bridge
 * (`waterFeatures[].bridges[]`) connect flush (`<= 1.5u`) to an inland non-quay `L1`/`L2`
 * arterial or street segment without clipping any wall, landmark, or water polygon.
 */
export function seatRiverBridgeInlandApproaches(layout: StreetLayoutScene): BBox4[] {
  const bridgedWaters = layout.waterFeatures.filter(
    (wf) => (wf.kind === 'river' || wf.kind === 'canal') && wf.bridges && wf.bridges.length > 0,
  );
  if (bridgedWaters.length === 0) return [];

  const modBoxes: BBox4[] = [];
  const mpu = layout.metersPerUnit ?? 3;
  const waterCaches = layout.waterFeatures
    .map((wf) => buildPolyCache(wf.polygon))
    .filter((c) => c.open.length >= 3);
  const walls = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  const wallLines = walls.flatMap((w) =>
    (w.segments && w.segments.length > 0 ? w.segments : [closeRing(stripClosingDuplicate(w.outerRing))]).map(
      (line) => ({ line, half: w.thickness * 0.5, box: bboxOfPts(line) }),
    ),
  );
  const lmPolys = (layout.landmarks ?? [])
    .flatMap((lm) => [lm.footprint, ...(lm.wings ?? [])])
    .map((p) => stripClosingDuplicate(p))
    .filter((p) => p.length >= 3)
    .map((poly) => ({ poly, box: bboxOfPts(poly) }));
  const plinthBlk = layout.blocks.find((b) => b.id === 'plaza-citadel-2f-plinth' && b.polygon.length >= 4);
  const plinthCache = plinthBlk ? buildPolyCache(plinthBlk.polygon) : null;
  const balconyDisks: Array<{ center: Vec2; radius: number }> = [];
  for (const st of layout.streets) {
    const isElev = Boolean(st.elevated) || st.style === 'monumental_bridge' || st.style === 'viaduct';
    if (!isElev || st.points.length < 2) continue;
    balconyDisks.push(...computeMonumentalOverlookDisks(st.points, st.width, mpu));
  }

  const isDryClear = (a: Vec2, b: Vec2, halfW: number): boolean => {
    for (let bi = 0; bi < balconyDisks.length; bi += 1) {
      const dk = balconyDisks[bi];
      const need = dk.radius + halfW + 1.35;
      if (pointToSegDistSq(dk.center[0], dk.center[1], a[0], a[1], b[0], b[1]) < need * need) {
        return false;
      }
    }
    const segL = dist(a, b);
    const steps = Math.max(4, Math.ceil(segL / 2.0));
    for (let s = 1; s < steps; s += 1) {
      const t = s / steps;
      const px = a[0] + (b[0] - a[0]) * t;
      const py = a[1] + (b[1] - a[1]) * t;
      if (plinthCache && pointInPolyCache(px, py, plinthCache)) return false;
      for (let wi = 0; wi < waterCaches.length; wi += 1) {
        if (pointInPolyCache(px, py, waterCaches[wi])) return false;
      }
      for (let wi = 0; wi < wallLines.length; wi += 1) {
        const wl = wallLines[wi];
        const need = wl.half + halfW + 3.1;
        if (px < wl.box.minX - need || px > wl.box.maxX + need || py < wl.box.minY - need || py > wl.box.maxY + need) {
          continue;
        }
        if (minDistToPolylineXY(px, py, wl.line) < need) return false;
      }
      for (let li = 0; li < lmPolys.length; li += 1) {
        const lp = lmPolys[li];
        const need = halfW + 3.6;
        if (px < lp.box.minX - need || px > lp.box.maxX + need || py < lp.box.minY - need || py > lp.box.maxY + need) {
          continue;
        }
        if (pointToPolyDistance(px, py, lp.poly) < need) return false;
      }
    }
    return true;
  };

  let tieSeq = 0;
  const apW = r2(mToUClamped(11.0, mpu, 2.2, 3.8));
  // Precompute street AABBs & flags ONCE (avoids repeated O(N) polyline scans per bridgehead!)
  const stCountInit = layout.streets.length;
  const stMinX: number[] = new Array(stCountInit);
  const stMinY: number[] = new Array(stCountInit);
  const stMaxX: number[] = new Array(stCountInit);
  const stMaxY: number[] = new Array(stCountInit);
  // Bitmask: 1 = vehicular non-elevated non-bridge, 2 = non-quay inland, 4 = L1/L2 inland
  const stMask: number[] = new Array(stCountInit);
  const indexStreet = (si: number, st: StreetSegment): void => {
    const pts = st.points;
    if (st.elevated || st.id.startsWith('st-bridge-') || pts.length < 2) {
      stMask[si] = 0;
      stMinX[si] = stMinY[si] = Infinity;
      stMaxX[si] = stMaxY[si] = -Infinity;
      return;
    }
    const isVeh = st.kind === 'arterial' || st.kind === 'street' || st.kind === 'alley' || st.kind === 'passage';
    if (!isVeh) {
      stMask[si] = 0;
      stMinX[si] = stMinY[si] = Infinity;
      stMaxX[si] = stMaxY[si] = -Infinity;
      return;
    }
    const nonQuay = !st.id.startsWith('st-quay-bank-') && !st.id.startsWith('st-canal-quay-');
    const isL1L2 = nonQuay && (st.kind === 'arterial' || st.kind === 'street');
    stMask[si] = 1 | (nonQuay ? 2 : 0) | (isL1L2 ? 4 : 0);
    let x0 = pts[0][0];
    let x1 = x0;
    let y0 = pts[0][1];
    let y1 = y0;
    for (let k = 1; k < pts.length; k += 1) {
      const px = pts[k][0];
      const py = pts[k][1];
      if (px < x0) x0 = px;
      else if (px > x1) x1 = px;
      if (py < y0) y0 = py;
      else if (py > y1) y1 = py;
    }
    stMinX[si] = x0;
    stMaxX[si] = x1;
    stMinY[si] = y0;
    stMaxY[si] = y1;
  };
  for (let si = 0; si < stCountInit; si += 1) {
    indexStreet(si, layout.streets[si]);
  }
  const pushBridgeTie = (pts: Vec2[]): void => {
    const seg: StreetSegment = {
      id: `st-br-tie-${tieSeq}`,
      kind: 'street',
      points: pts,
      width: apW,
    };
    const idx = layout.streets.length;
    layout.streets.push(seg);
    indexStreet(idx, seg);
    tieSeq += 1;
    modBoxes.push(bboxOfPts(pts));
  };

  for (const wf of bridgedWaters) {
    for (const br of wf.bridges!) {
      const halfL = (br.length ?? Math.max(18, br.width * 2.5)) * 0.5;
      const ca = Math.cos(br.angle);
      const sa = Math.sin(br.angle);
      const ends: Array<{ pt: Vec2; dir: Vec2 }> = [
        {
          pt: [br.position[0] + ca * halfL, br.position[1] + sa * halfL],
          dir: [ca, sa],
        },
        {
          pt: [br.position[0] - ca * halfL, br.position[1] - sa * halfL],
          dir: [-ca, -sa],
        },
      ];

      for (const { pt: endPt, dir } of ends) {
        const ex = endPt[0];
        const ey = endPt[1];
        const totalSt = layout.streets.length;
        // Check if already <= 1.2u from an inland L1/L2 street (O(1) AABB reject!)
        let bestInlandD = Infinity;
        for (let si = 0; si < totalSt; si += 1) {
          if ((stMask[si] & 4) === 0) continue;
          if (ex < stMinX[si] - 1.25 || ex > stMaxX[si] + 1.25 || ey < stMinY[si] - 1.25 || ey > stMaxY[si] + 1.25) {
            continue;
          }
          const d = minDistToPolylineXY(ex, ey, layout.streets[si].points);
          if (d < bestInlandD) bestInlandD = d;
          if (bestInlandD <= 1.2) break;
        }
        if (bestInlandD <= 1.2) continue;

        const brUx = dir[0];
        const brUy = dir[1];
        const isGoodAngle = (target: Vec2): boolean => {
          const dx = target[0] - ex;
          const dy = target[1] - ey;
          const dl = Math.hypot(dx, dy);
          if (dl < 1e-4) return false;
          const ux = dx / dl;
          const uy = dy / dl;
          const dotBr = Math.abs(ux * brUx + uy * brUy);
          if (dotBr < 0.62) return false;
          if (dotBr < 0.9975 && dotBr > 0.788) return false;
          return true;
        };

        // 0a. First cast a strictly perpendicular ray straight inland from endPt along bridge axis (0° to bridge, 90° to quay -> ZERO acute junctions!)
        let rayHitPt: Vec2 | null = null;
        let rayHitT = 95;
        let rayHitSt: StreetSegment | null = null;
        const rxEnd = ex + brUx * rayHitT;
        const ryEnd = ey + brUy * rayHitT;
        const rMinX = ex < rxEnd ? ex : rxEnd;
        const rMaxX = ex > rxEnd ? ex : rxEnd;
        const rMinY = ey < ryEnd ? ey : ryEnd;
        const rMaxY = ey > ryEnd ? ey : ryEnd;
        for (let si = 0; si < totalSt; si += 1) {
          if ((stMask[si] & 2) === 0) continue;
          if (stMaxX[si] < rMinX || stMinX[si] > rMaxX || stMaxY[si] < rMinY || stMinY[si] > rMaxY) continue;
          const st = layout.streets[si];
          const pts = st.points;
          for (let k = 1; k < pts.length; k += 1) {
            const a = pts[k - 1];
            const b = pts[k];
            const hit = segIntersectParams(ex, ey, rxEnd, ryEnd, a[0], a[1], b[0], b[1]);
            if (hit && hit[0] > 0.015 && hit[0] <= 1.0) {
              const tDist = hit[0] * 95;
              if (tDist >= rayHitT) continue;
              const sdx = b[0] - a[0];
              const sdy = b[1] - a[1];
              const sl = Math.hypot(sdx, sdy);
              const dotHit = sl > 1e-4 ? Math.abs((sdx * brUx + sdy * brUy) / sl) : 0;
              if (dotHit > 0.788 && dotHit < 0.997) continue;
              const cand: Vec2 = [ex + brUx * tDist, ey + brUy * tDist];
              if (isDryClear(endPt, cand, apW * 0.5)) {
                rayHitT = tDist;
                rayHitPt = cand;
                rayHitSt = st;
              }
            }
          }
        }
        if (rayHitPt && rayHitSt) {
          pushBridgeTie([roundPt(endPt), roundPt(rayHitPt)]);
          continue;
        }

        let promotedExisting = false;
        let bestNearSub: { st: StreetSegment; si: number; endIdx: 0 | 1; pt: Vec2; d: number } | null = null;
        for (let si = 0; si < totalSt; si += 1) {
          if ((stMask[si] & 2) === 0) continue;
          if (ex < stMinX[si] - 14.5 || ex > stMaxX[si] + 14.5 || ey < stMinY[si] - 14.5 || ey > stMaxY[si] + 14.5) {
            continue;
          }
          const st = layout.streets[si];
          if (st.kind !== 'alley' && st.kind !== 'passage' && st.kind !== 'street') continue;
          const p0 = st.points[0];
          const p1 = st.points[st.points.length - 1];
          for (const [eIdx, ep] of [
            [0, p0],
            [1, p1],
          ] as const) {
            const d = dist(endPt, ep);
            if (d > 14 || (bestNearSub && d >= bestNearSub.d)) continue;
            const other = eIdx === 0 ? st.points[1] : st.points[st.points.length - 2];
            const sdx = other[0] - ep[0];
            const sdy = other[1] - ep[1];
            const sl = Math.hypot(sdx, sdy);
            if (sl > 4 && (sdx * brUx + sdy * brUy) / sl >= 0.45 && (d <= 1.2 || isDryClear(endPt, ep, apW * 0.5))) {
              bestNearSub = { st, si, endIdx: eIdx, pt: ep, d };
            }
          }
        }
        if (bestNearSub) {
          const st = bestNearSub.st;
          st.kind = 'street';
          stMask[bestNearSub.si] |= 4;
          if (st.width < apW) st.width = apW;
          if (bestNearSub.d > 1.0) {
            const other = bestNearSub.endIdx === 0 ? st.points[1] : st.points[st.points.length - 2];
            const segDx = other[0] - bestNearSub.pt[0];
            const segDy = other[1] - bestNearSub.pt[1];
            const segLen = Math.hypot(segDx, segDy);
            let targetJoin: Vec2 = bestNearSub.pt;
            if (segLen > 8) {
              const stepIn = Math.min(segLen * 0.65, Math.max(10, bestNearSub.d * 1.6));
              const candIn: Vec2 = [
                bestNearSub.pt[0] + (segDx / segLen) * stepIn,
                bestNearSub.pt[1] + (segDy / segLen) * stepIn,
              ];
              if (isDryClear(endPt, candIn, apW * 0.5)) {
                targetJoin = candIn;
              }
            }
            pushBridgeTie([roundPt(endPt), roundPt(targetJoin)]);
          } else {
            modBoxes.push(bboxOfPts(st.points));
          }
          promotedExisting = true;
        }
        if (promotedExisting) continue;

        // 1. Otherwise connect directly to the nearest dry inland L1/L2 street point (score BEFORE isDryClear!)
        let bestTarget: Vec2 | null = null;
        let bestScore = Infinity;
        for (let si = 0; si < totalSt; si += 1) {
          if ((stMask[si] & 4) === 0) continue;
          const lim = Math.min(130, bestScore);
          if (ex < stMinX[si] - lim || ex > stMaxX[si] + lim || ey < stMinY[si] - lim || ey > stMaxY[si] + lim) {
            continue;
          }
          const pts = layout.streets[si].points;
          for (let k = 1; k < pts.length; k += 1) {
            const q = closestPointOnSeg(endPt, pts[k - 1], pts[k]);
            const d = dist(endPt, q);
            if (d < 0.8 || d >= 130) continue;
            const sc = d + (isGoodAngle(q) ? 0 : 95);
            if (sc < bestScore && isDryClear(endPt, q, apW * 0.5)) {
              bestScore = sc;
              bestTarget = q;
            }
          }
        }
        if (bestTarget) {
          pushBridgeTie([roundPt(endPt), roundPt(bestTarget)]);
          continue;
        }

        // 2. Otherwise connect to the nearest dry vehicular alley/passage inland (BOTH ends connected, zero free stubs!)
        let bestAnyTarget: Vec2 | null = null;
        let bestAnyScore = Infinity;
        for (let si = 0; si < totalSt; si += 1) {
          if ((stMask[si] & 2) === 0) continue;
          const lim = Math.min(140, bestAnyScore);
          if (ex < stMinX[si] - lim || ex > stMaxX[si] + lim || ey < stMinY[si] - lim || ey > stMaxY[si] + lim) {
            continue;
          }
          const pts = layout.streets[si].points;
          for (let k = 1; k < pts.length; k += 1) {
            const q = closestPointOnSeg(endPt, pts[k - 1], pts[k]);
            const d = dist(endPt, q);
            if (d < 3.5 || d >= 140) continue;
            const sc = d + (isGoodAngle(q) ? 0 : 85);
            if (sc < bestAnyScore && isDryClear(endPt, q, apW * 0.5)) {
              bestAnyScore = sc;
              bestAnyTarget = q;
            }
          }
        }
        if (bestAnyTarget) {
          pushBridgeTie([roundPt(endPt), roundPt(bestAnyTarget)]);
          continue;
        }

        // 3. Last-resort connected spur (connect to closest quay/road junction rather than leaving a free dead-end tip!)
        let bestQuayJct: Vec2 | null = null;
        let bestQuayD = 60;
        for (let si = 0; si < totalSt; si += 1) {
          if ((stMask[si] & 1) === 0) continue;
          if (
            ex < stMinX[si] - bestQuayD ||
            ex > stMaxX[si] + bestQuayD ||
            ey < stMinY[si] - bestQuayD ||
            ey > stMaxY[si] + bestQuayD
          ) {
            continue;
          }
          const pts = layout.streets[si].points;
          for (let k = 1; k < pts.length; k += 1) {
            const q = closestPointOnSeg(endPt, pts[k - 1], pts[k]);
            const d = dist(endPt, q);
            if (d >= 1.5 && d < bestQuayD && isDryClear(endPt, q, apW * 0.5)) {
              bestQuayD = d;
              bestQuayJct = q;
            }
          }
        }
        if (bestQuayJct) {
          pushBridgeTie([roundPt(endPt), roundPt(bestQuayJct)]);
        }
      }
    }
  }
  return modBoxes;
}

/**
 * Final exact wall ↔ road contract:
 *  - ensures zero bare non-elevated water crossings first,
 *  - opens true outward-normal gates at every wall crossing with >= 28u gate/watergate spacing
 *    (snapping twin nearby crossings into one gate instead of splintering walls into stubs),
 *  - prunes every orphan ghost gate with zero traversing road/rail,
 *  - restricts parallel-run gate exemptions STRICTLY to the street actually traversing that gate,
 *  - removes tiny disconnected orphan road pills.
 */
interface EnforceWallBand {
  w: StreetWallRing;
  ri: number;
  wBox: BBox4;
  cx: number;
  cy: number;
  wh: number;
  inSafeRadSq: number;
  safeTrimR: number;
  wTowers: readonly Vec2[];
}

function enforceWallGatePass(
  layout: StreetLayoutScene,
  walls: readonly StreetWallRing[],
  wallBands: readonly EnforceWallBand[],
  streetBoxes: Array<BBox4 | null>,
  maxX: number,
  maxY: number,
  isOrth: boolean,
  minGateGap: number,
): { traversingByStreet: Map<string, Vec2[]>; allGatePts: Vec2[] } {
  const traversingByStreet = new Map<string, Vec2[]>();
  const recordTraversal = (stId: string, pos: Vec2): void => {
    const arr = traversingByStreet.get(stId);
    if (arr) arr.push(pos);
    else traversingByStreet.set(stId, [pos]);
  };

  let added = 0;
  let totalSegCount = 0;
  for (let ri = 0; ri < walls.length; ri += 1) {
    const lines = walls[ri].segments ?? [];
    for (let li = 0; li < lines.length; li += 1) {
      if (lines[li].length >= 2) totalSegCount += lines[li].length - 1;
    }
  }
  const segA: Vec2[] = [];
  const segB: Vec2[] = [];
  const segMinX = new Float64Array(totalSegCount);
  const segMinY = new Float64Array(totalSegCount);
  const segMaxX = new Float64Array(totalSegCount);
  const segMaxY = new Float64Array(totalSegCount);
  const segRi = new Uint8Array(totalSegCount);
  const sGrid = new FlatSpatialGrid<number>(maxX + 64, maxY + 64, 28);
  for (let ri = 0; ri < walls.length; ri += 1) {
    const w = walls[ri];
    for (const line of w.segments ?? []) {
      for (let k = 1; k < line.length; k += 1) {
        const a = line[k - 1];
        const b = line[k];
        const idx = segA.length;
        const mnX = a[0] < b[0] ? a[0] : b[0];
        const mxX = a[0] > b[0] ? a[0] : b[0];
        const mnY = a[1] < b[1] ? a[1] : b[1];
        const mxY = a[1] > b[1] ? a[1] : b[1];
        segA.push(a);
        segB.push(b);
        segMinX[idx] = mnX;
        segMinY[idx] = mnY;
        segMaxX[idx] = mxX;
        segMaxY[idx] = mxY;
        segRi[idx] = ri;
        sGrid.insert(mnX, mnY, mxX, mxY, idx);
      }
    }
  }
  const visit = new Int32Array(Math.max(1, segA.length));
  let stp = 0;
  const sInv = sGrid.invCell;
  const sCols = sGrid.cols;
  const sMaxC = sCols - 1;
  const sMaxR = sGrid.rows - 1;
  const sCells = sGrid.cells;
  const nWalls = wallBands.length;
  for (let si = 0; si < layout.streets.length; si += 1) {
    const st = layout.streets[si];
    const stb = streetBoxes[si];
    if (!stb || st.points.length < 2) continue;
    let wallMask = 0;
    for (let ri = 0; ri < nWalls; ri += 1) {
      const wb = wallBands[ri];
      const wBox = wb.wBox;
      if (stb.maxX + 8 < wBox.minX || stb.minX - 8 > wBox.maxX || stb.maxY + 8 < wBox.minY || stb.minY - 8 > wBox.maxY) {
        continue;
      }
      if (wb.inSafeRadSq > 0) {
        const dx0 = stb.minX - wb.cx;
        const dx1 = stb.maxX - wb.cx;
        const dy0 = stb.minY - wb.cy;
        const dy1 = stb.maxY - wb.cy;
        const maxDx = Math.abs(dx0) > Math.abs(dx1) ? dx0 : dx1;
        const maxDy = Math.abs(dy0) > Math.abs(dy1) ? dy0 : dy1;
        if (maxDx * maxDx + maxDy * maxDy < wb.inSafeRadSq) continue;
      }
      wallMask |= 1 << ri;
      const wGates = wb.w.gates;
      for (let gi = 0; gi < wGates.length; gi += 1) {
        const g = wGates[gi];
        const gx = g.position[0];
        const gy = g.position[1];
        if (gx < stb.minX - 6.5 || gx > stb.maxX + 6.5 || gy < stb.minY - 6.5 || gy > stb.maxY + 6.5) continue;
        if (polylineWithinDist(gx, gy, st.points, 6.5)) recordTraversal(st.id, g.position);
      }
    }
    if (wallMask === 0) continue;
    let redirectsOnStreet = 0;
    for (let j = 1; j < st.points.length; j += 1) {
      const p0 = st.points[j - 1];
      const p1 = st.points[j];
      const rMinX = p0[0] < p1[0] ? p0[0] : p1[0];
      const rMaxX = p0[0] > p1[0] ? p0[0] : p1[0];
      const rMinY = p0[1] < p1[1] ? p0[1] : p1[1];
      const rMaxY = p0[1] > p1[1] ? p0[1] : p1[1];
      const fx0 = rMinX * sInv;
      const fx1 = rMaxX * sInv;
      const fy0 = rMinY * sInv;
      const fy1 = rMaxY * sInv;
      const c0 = fx0 <= 0 ? 0 : fx0 >= sMaxC ? sMaxC : fx0 | 0;
      const c1 = fx1 <= 0 ? 0 : fx1 >= sMaxC ? sMaxC : fx1 | 0;
      const r0 = fy0 <= 0 ? 0 : fy0 >= sMaxR ? sMaxR : fy0 | 0;
      const r1 = fy1 <= 0 ? 0 : fy1 >= sMaxR ? sMaxR : fy1 | 0;
      stp += 1;
      const curStp = stp;
      let redirected = false;
      for (let gr = r0; gr <= r1 && !redirected; gr += 1) {
        const off = gr * sCols;
        for (let gc = c0; gc <= c1 && !redirected; gc += 1) {
          const bucket = sCells[off + gc];
          if (!bucket) continue;
          for (let bk = 0; bk < bucket.length; bk += 1) {
            const idx = bucket[bk];
            if (visit[idx] === curStp) continue;
            visit[idx] = curStp;
            const wsRi = segRi[idx];
            if ((wallMask & (1 << wsRi)) === 0) continue;
            if (rMaxX < segMinX[idx] || rMinX > segMaxX[idx] || rMaxY < segMinY[idx] || rMinY > segMaxY[idx]) {
              continue;
            }
            const wsA = segA[idx];
            const wsB = segB[idx];
            const x = properCrossPoint(wsA, wsB, p0, p1);
            if (!x) continue;

            const wb = wallBands[wsRi];
            const w = wb.w;
            const wTowers = wb.wTowers;
            const hitExisting = w.gates.find((g) => dist(g.position, x) <= 6.5);
            if (hitExisting) {
              recordTraversal(st.id, hitExisting.position);
              continue;
            }
            const hitTower = wTowers.find((t) => dist(t, x) <= 6.5);
            if (hitTower) {
              recordTraversal(st.id, hitTower);
              continue;
            }
            const nearExisting = w.gates.find((g) => dist(g.position, x) < minGateGap);
            if (nearExisting) {
              if (
                !isOrth &&
                redirectsOnStreet < 4 &&
                dist(p0, nearExisting.position) > 2.0 &&
                dist(p1, nearExisting.position) > 2.0
              ) {
                st.points.splice(j, 0, roundPt(nearExisting.position));
                streetBoxes[si] = bboxOfPts(st.points);
                recordTraversal(st.id, nearExisting.position);
                redirectsOnStreet += 1;
                j += 1;
                redirected = true;
                break;
              }
              continue;
            }
            if (wTowers.some((t) => dist(t, x) < minGateGap)) continue;
            if (w.gateLimit && w.gates.length >= w.gateLimit) continue;
            const gp = roundPt(x);
            w.gates.push({
              id: `gate-x-${wsRi}-${added}`,
              name: wsRi === 0 ? '外郭便门' : w.ringRole === 'palace' ? '宫城侧门' : '内城便门',
              position: gp,
              angle: computeOutwardNormalAngle(gp, wsA, wsB, [wb.cx, wb.cy], isOrth),
              kind: st.kind === 'rail' ? 'rail_gate' : 'gate',
            });
            recordTraversal(st.id, gp);
            added += 1;
          }
        }
      }
    }
  }

  const checkPreGates: StreetWallGate[] = [];
  let pgMinX = Infinity;
  let pgMinY = Infinity;
  let pgMaxX = -Infinity;
  let pgMaxY = -Infinity;
  for (let ri = 0; ri < walls.length; ri += 1) {
    const wg = walls[ri].gates;
    for (let gi = 0; gi < wg.length; gi += 1) {
      const g = wg[gi];
      if (g.anchorId) continue;
      checkPreGates.push(g);
      const gx = g.position[0];
      const gy = g.position[1];
      if (gx < pgMinX) pgMinX = gx;
      if (gx > pgMaxX) pgMaxX = gx;
      if (gy < pgMinY) pgMinY = gy;
      if (gy > pgMaxY) pgMaxY = gy;
    }
  }
  const preGateOk = new Set<StreetWallGate>();
  let remPre = checkPreGates.length;
  if (remPre > 0) {
    const preHit = new Uint8Array(remPre);
    const puMinX = pgMinX - 7.5;
    const puMaxX = pgMaxX + 7.5;
    const puMinY = pgMinY - 7.5;
    const puMaxY = pgMaxY + 7.5;
    for (let si = 0; si < layout.streets.length && remPre > 0; si += 1) {
      const sb = streetBoxes[si];
      if (!sb || sb.maxX < puMinX || sb.minX > puMaxX || sb.maxY < puMinY || sb.minY > puMaxY) continue;
      const pts = layout.streets[si].points;
      for (let gi = 0; gi < checkPreGates.length; gi += 1) {
        if (preHit[gi]) continue;
        const pos = checkPreGates[gi].position;
        if (pos[0] < sb.minX - 7.5 || pos[0] > sb.maxX + 7.5 || pos[1] < sb.minY - 7.5 || pos[1] > sb.maxY + 7.5) continue;
        if (polylineWithinDist(pos[0], pos[1], pts, 7.5)) {
          preHit[gi] = 1;
          preGateOk.add(checkPreGates[gi]);
          remPre -= 1;
        }
      }
    }
  }
  for (const w of walls) {
    const kept: StreetWallGate[] = [];
    for (const g of w.gates) {
      if (!g.anchorId && !preGateOk.has(g)) continue;
      if (kept.some((prev) => dist(prev.position, g.position) < minGateGap) && !g.anchorId) continue;
      if ((w.watergateTowers ?? []).some((t) => dist(t, g.position) < minGateGap) && !g.anchorId) continue;
      kept.push(g);
    }
    w.gates = kept;
  }

  const allGatePts: Vec2[] = [];
  for (const w of walls) {
    for (const g of w.gates) allGatePts.push(g.position);
    for (const t of w.watergateTowers ?? []) allGatePts.push(t);
  }
  for (let ri = 0; ri < walls.length; ri += 1) {
    const w = walls[ri];
    const wb = wallBands[ri].wBox;
    const localGates: Vec2[] = [];
    for (let gi = 0; gi < allGatePts.length; gi += 1) {
      const gp = allGatePts[gi];
      if (gp[0] >= wb.minX - 2 && gp[0] <= wb.maxX + 2 && gp[1] >= wb.minY - 2 && gp[1] <= wb.maxY + 2) {
        localGates.push(gp);
      }
    }
    if (localGates.length > 0) {
      w.segments = (w.segments ?? []).map((line) => densifyLineAroundPointsMulti(line, localGates, 6.0, 7.5));
    }
  }
  return { traversingByStreet, allGatePts };
}

function enforceWallRoadTrimPass(
  layout: StreetLayoutScene,
  walls: readonly StreetWallRing[],
  wallBands: readonly EnforceWallBand[],
  streetBoxes: ReadonlyArray<BBox4 | null>,
  traversingByStreet: Map<string, Vec2[]>,
  allGatePts: readonly Vec2[],
  maxX: number,
  maxY: number,
): Array<BBox4 | null> {
  const nWalls = wallBands.length;
  let wallSegCount = 0;
  for (let ri = 0; ri < walls.length; ri += 1) {
    const lines = walls[ri].segments ?? [];
    for (let li = 0; li < lines.length; li += 1) {
      if (lines[li].length >= 2) wallSegCount += lines[li].length - 1;
    }
  }
  const wsA: Vec2[] = [];
  const wsB: Vec2[] = [];
  const wsHalf = new Float64Array(wallSegCount);
  const wsMinX = new Float64Array(wallSegCount);
  const wsMinY = new Float64Array(wallSegCount);
  const wsMaxX = new Float64Array(wallSegCount);
  const wsMaxY = new Float64Array(wallSegCount);
  const wallGrid = new FlatSpatialGrid<number>(maxX + 64, maxY + 64, 28);
  for (const w of walls) {
    const wh = w.thickness * 0.5;
    const pad = wh + 4.0;
    for (const line of w.segments ?? []) {
      for (let k = 1; k < line.length; k += 1) {
        const a = line[k - 1];
        const b = line[k];
        const idx = wsA.length;
        const mnX = a[0] < b[0] ? a[0] : b[0];
        const mxX = a[0] > b[0] ? a[0] : b[0];
        const mnY = a[1] < b[1] ? a[1] : b[1];
        const mxY = a[1] > b[1] ? a[1] : b[1];
        wsA.push(a);
        wsB.push(b);
        wsHalf[idx] = wh;
        wsMinX[idx] = mnX;
        wsMinY[idx] = mnY;
        wsMaxX[idx] = mxX;
        wsMaxY[idx] = mxY;
        wallGrid.insert(mnX - pad, mnY - pad, mxX + pad, mxY + pad, idx);
      }
    }
  }
  const wVisit = new Int32Array(Math.max(1, wsA.length));
  let wStamp = 0;
  const nearGateXY = (pts: readonly Vec2[], x: number, y: number, rSq: number): boolean => {
    for (let gi = 0; gi < pts.length; gi += 1) {
      const dx = pts[gi][0] - x;
      const dy = pts[gi][1] - y;
      if (dx * dx + dy * dy <= rSq) return true;
    }
    return false;
  };
  const wInv = wallGrid.invCell;
  const wCols = wallGrid.cols;
  const wMaxC = wCols - 1;
  const wMaxR = wallGrid.rows - 1;
  const wCells = wallGrid.cells;
  const out: StreetSegment[] = [];
  const outBoxes: Array<BBox4 | null> = [];
  for (let si = 0; si < layout.streets.length; si += 1) {
    const st = layout.streets[si];
    if (st.elevated) {
      out.push(st);
      outBoxes.push(null);
      continue;
    }
    const half = st.width * 0.5;
    const stb = streetBoxes[si];
    if (stb) {
      let mayHitWall = false;
      for (let ri = 0; ri < nWalls; ri += 1) {
        const wb = wallBands[ri];
        const padW = wb.wh + half + 4.2;
        if (
          stb.maxX + padW < wb.wBox.minX ||
          stb.minX - padW > wb.wBox.maxX ||
          stb.maxY + padW < wb.wBox.minY ||
          stb.minY - padW > wb.wBox.maxY
        ) {
          continue;
        }
        const limR = wb.safeTrimR - half;
        if (limR > 0) {
          const dx0 = stb.minX - wb.cx;
          const dx1 = stb.maxX - wb.cx;
          const dy0 = stb.minY - wb.cy;
          const dy1 = stb.maxY - wb.cy;
          const maxDx = Math.abs(dx0) > Math.abs(dx1) ? dx0 : dx1;
          const maxDy = Math.abs(dy0) > Math.abs(dy1) ? dy0 : dy1;
          if (maxDx * maxDx + maxDy * maxDy < limR * limR) continue;
        }
        mayHitWall = true;
        break;
      }
      if (!mayHitWall) {
        out.push(st);
        outBoxes.push(stb);
        continue;
      }
    }
    const ownGates = traversingByStreet.get(st.id) ?? EMPTY_POLY;
    const hasOwnGates = ownGates.length > 0;

    let bad = false;
    const qPadW = half + 4;
    for (let j = 1; j < st.points.length && !bad; j += 1) {
      const c = st.points[j - 1];
      const d = st.points[j];
      const rbMinX = c[0] < d[0] ? c[0] : d[0];
      const rbMaxX = c[0] > d[0] ? c[0] : d[0];
      const rbMinY = c[1] < d[1] ? c[1] : d[1];
      const rbMaxY = c[1] > d[1] ? c[1] : d[1];
      const fx0 = (rbMinX - qPadW) * wInv;
      const fx1 = (rbMaxX + qPadW) * wInv;
      const fy0 = (rbMinY - qPadW) * wInv;
      const fy1 = (rbMaxY + qPadW) * wInv;
      const gc0 = fx0 <= 0 ? 0 : fx0 >= wMaxC ? wMaxC : fx0 | 0;
      const gc1 = fx1 <= 0 ? 0 : fx1 >= wMaxC ? wMaxC : fx1 | 0;
      const gr0 = fy0 <= 0 ? 0 : fy0 >= wMaxR ? wMaxR : fy0 | 0;
      const gr1 = fy1 <= 0 ? 0 : fy1 >= wMaxR ? wMaxR : fy1 | 0;
      wStamp += 1;
      const curStp = wStamp;
      for (let gr = gr0; gr <= gr1 && !bad; gr += 1) {
        const rowOff = gr * wCols;
        for (let gc = gc0; gc <= gc1 && !bad; gc += 1) {
          const bucket = wCells[rowOff + gc];
          if (!bucket) continue;
          for (let bi2 = 0; bi2 < bucket.length; bi2 += 1) {
            const idx = bucket[bi2];
            if (wVisit[idx] === curStp) continue;
            wVisit[idx] = curStp;
            const need = wsHalf[idx] + half + 3.0;
            if (
              rbMaxX + need < wsMinX[idx] ||
              rbMinX - need > wsMaxX[idx] ||
              rbMaxY + need < wsMinY[idx] ||
              rbMinY - need > wsMaxY[idx]
            ) {
              continue;
            }
            const wa = wsA[idx];
            const wb2 = wsB[idx];
            const x = properCrossPoint(wa, wb2, c, d);
            if (x) {
              if (!nearGateXY(allGatePts, x[0], x[1], 7.8 * 7.8)) {
                bad = true;
                break;
              }
              continue;
            }
            const needPad = need + 0.02;
            if (segSegDistSqXY(wa[0], wa[1], wb2[0], wb2[1], c[0], c[1], d[0], d[1]) >= needPad * needPad) {
              continue;
            }
            if (!hasOwnGates) {
              bad = true;
              break;
            }
            const cl = segSegClosestPair(wa, wb2, c, d);
            if (
              cl.d < needPad &&
              !nearGateXY(ownGates, cl.p[0], cl.p[1], 7.9 * 7.9) &&
              !nearGateXY(ownGates, cl.q[0], cl.q[1], 7.9 * 7.9)
            ) {
              bad = true;
              break;
            }
          }
        }
      }
    }
    if (!bad) {
      out.push(st);
      outBoxes.push(streetBoxes[si]);
      continue;
    }
    const runs = splitPolylineByPredicate(
      st.points,
      (x, y) => {
        if (hasOwnGates && nearGateXY(ownGates, x, y, 7.4 * 7.4)) return true;
        wStamp += 1;
        const curStp = wStamp;
        const wqPad = half + 4;
        const wfx0 = (x - wqPad) * wInv;
        const wfx1 = (x + wqPad) * wInv;
        const wfy0 = (y - wqPad) * wInv;
        const wfy1 = (y + wqPad) * wInv;
        const wc0 = wfx0 <= 0 ? 0 : wfx0 >= wMaxC ? wMaxC : wfx0 | 0;
        const wc1 = wfx1 <= 0 ? 0 : wfx1 >= wMaxC ? wMaxC : wfx1 | 0;
        const wr0 = wfy0 <= 0 ? 0 : wfy0 >= wMaxR ? wMaxR : wfy0 | 0;
        const wr1 = wfy1 <= 0 ? 0 : wfy1 >= wMaxR ? wMaxR : wfy1 | 0;
        for (let gr = wr0; gr <= wr1; gr += 1) {
          const off = gr * wCols;
          for (let gc = wc0; gc <= wc1; gc += 1) {
            const bucket = wCells[off + gc];
            if (!bucket) continue;
            for (let bk = 0; bk < bucket.length; bk += 1) {
              const idx = bucket[bk];
              if (wVisit[idx] === curStp) continue;
              wVisit[idx] = curStp;
              const need = wsHalf[idx] + half + 3.6;
              if (x < wsMinX[idx] - need || x > wsMaxX[idx] + need || y < wsMinY[idx] - need || y > wsMaxY[idx] + need) continue;
              const wa = wsA[idx];
              const wb2 = wsB[idx];
              const dx = wb2[0] - wa[0];
              const dy = wb2[1] - wa[1];
              const l2 = dx * dx + dy * dy;
              const u = l2 > 1e-12 ? clamp(((x - wa[0]) * dx + (y - wa[1]) * dy) / l2, 0, 1) : 0;
              const wx = wa[0] + dx * u;
              const wy = wa[1] + dy * u;
              const dSq = (x - wx) * (x - wx) + (y - wy) * (y - wy);
              if (dSq >= need * need) continue;
              if (hasOwnGates && nearGateXY(ownGates, wx, wy, 7.6 * 7.6)) continue;
              return false;
            }
          }
        }
        return true;
      },
      1.0,
    );
    let k = 0;
    for (const run of runs) {
      if (polylineLength(run) < 6) continue;
      out.push({ ...st, id: k === 0 ? st.id : `${st.id}-w${k}`, points: run });
      outBoxes.push(bboxOfPts(run));
      k += 1;
    }
  }
  layout.streets = out;
  return outBoxes;
}

function enforceWallPostPass(
  layout: StreetLayoutScene,
  walls: readonly StreetWallRing[],
  outBoxes: Array<BBox4 | null>,
): void {
  const lmCutPolys: Array<{ poly: Vec2[]; box: BBox4 }> = [];
  let lmMinX = Infinity;
  let lmMinY = Infinity;
  let lmMaxX = -Infinity;
  let lmMaxY = -Infinity;
  for (const lm of layout.landmarks ?? []) {
    const fpOpen = stripClosingDuplicate(lm.footprint);
    if (fpOpen.length >= 3) {
      const box = bboxOfPts(fpOpen);
      lmCutPolys.push({ poly: fpOpen, box });
      if (box.minX < lmMinX) lmMinX = box.minX;
      if (box.minY < lmMinY) lmMinY = box.minY;
      if (box.maxX > lmMaxX) lmMaxX = box.maxX;
      if (box.maxY > lmMaxY) lmMaxY = box.maxY;
    }
  }
  if (lmCutPolys.length > 0) {
    let curStreets = layout.streets;
    let curBoxes = outBoxes;
    const buildLmCands = (): number[] => {
      const cands: number[] = [];
      for (let si = 0; si < curStreets.length; si += 1) {
        const sb = curBoxes[si];
        if (!sb) continue;
        const pad = curStreets[si].width * 0.5 + 4.5;
        if (sb.maxX + pad < lmMinX || sb.minX - pad > lmMaxX || sb.maxY + pad < lmMinY || sb.minY - pad > lmMaxY) {
          continue;
        }
        cands.push(si);
      }
      return cands;
    };
    let lmCands = buildLmCands();
    for (let li = 0; li < lmCutPolys.length; li += 1) {
      const { poly, box: pb } = lmCutPolys[li];
      let anyHit = false;
      for (let ci = 0; ci < lmCands.length; ci += 1) {
        const si = lmCands[ci];
        const sb = curBoxes[si];
        if (!sb) continue;
        const st = curStreets[si];
        const need = st.width * 0.5 + 3.5;
        if (sb.maxX + need + 1 < pb.minX || sb.minX - need - 1 > pb.maxX || sb.maxY + need + 1 < pb.minY || sb.minY - need - 1 > pb.maxY) {
          continue;
        }
        if (polyPolylineCloserThan(poly, st.points, need)) {
          anyHit = true;
          break;
        }
      }
      if (anyHit) {
        cutStreetsAroundPolygon(layout, poly, 3.5);
        curStreets = layout.streets;
        curBoxes = curStreets.map((st) => (!st.elevated && st.points.length >= 2 ? bboxOfPts(st.points) : null));
        lmCands = buildLmCands();
      }
    }
  }
  clearStreetsAroundMonumentalBalconies(layout);

  finalizeWallRoadAndLabels(layout);
  sanitizeStreetHairpins(layout.streets);
  pruneOrphanRoadFragments(layout);
  let needsFinalBridgeSeat = false;
  for (let seatRound = 0; seatRound < 2; seatRound += 1) {
    const artBoxes = seatUnseatedArterialTermini(layout);
    const canalBoxes = seatCanalBridgeAbutments(layout);
    const riverBoxes = seatRiverBridgeInlandApproaches(layout);
    if (artBoxes.length === 0 && canalBoxes.length === 0 && riverBoxes.length === 0) {
      needsFinalBridgeSeat = false;
      break;
    }
    sanitizeStreetHairpins(layout.streets);
    const dirty: BBox4[] = [...artBoxes, ...canalBoxes, ...riverBoxes];
    pruneOrphanRoadFragments(layout, dirty);
    needsFinalBridgeSeat = true;
  }
  if (needsFinalBridgeSeat) {
    const finalBoxes = seatRiverBridgeInlandApproaches(layout);
    if (finalBoxes.length > 0) sanitizeStreetHairpins(layout.streets);
  }
  const checkGates: StreetWallGate[] = [];
  let gMinX = Infinity;
  let gMinY = Infinity;
  let gMaxX = -Infinity;
  let gMaxY = -Infinity;
  for (const w of walls) {
    for (const g of w.gates) {
      if (g.anchorId) continue;
      checkGates.push(g);
      const gx = g.position[0];
      const gy = g.position[1];
      if (gx < gMinX) gMinX = gx;
      if (gx > gMaxX) gMaxX = gx;
      if (gy < gMinY) gMinY = gy;
      if (gy > gMaxY) gMaxY = gy;
    }
  }
  const gateHasRoad = new Uint8Array(checkGates.length);
  let remainingGates = checkGates.length;
  if (remainingGates > 0) {
    const uMinX = gMinX - 7.5;
    const uMaxX = gMaxX + 7.5;
    const uMinY = gMinY - 7.5;
    const uMaxY = gMaxY + 7.5;
    for (let si = 0; si < layout.streets.length && remainingGates > 0; si += 1) {
      const pts = layout.streets[si].points;
      if (pts.length < 2) continue;
      let sMinX = pts[0][0];
      let sMaxX = sMinX;
      let sMinY = pts[0][1];
      let sMaxY = sMinY;
      for (let pi = 1; pi < pts.length; pi += 1) {
        const px = pts[pi][0];
        const py = pts[pi][1];
        if (px < sMinX) sMinX = px;
        else if (px > sMaxX) sMaxX = px;
        if (py < sMinY) sMinY = py;
        else if (py > sMaxY) sMaxY = py;
      }
      if (sMaxX < uMinX || sMinX > uMaxX || sMaxY < uMinY || sMinY > uMaxY) continue;
      for (let gi = 0; gi < checkGates.length; gi += 1) {
        if (gateHasRoad[gi]) continue;
        const gx = checkGates[gi].position[0];
        const gy = checkGates[gi].position[1];
        if (gx < sMinX - 7.5 || gx > sMaxX + 7.5 || gy < sMinY - 7.5 || gy > sMaxY + 7.5) continue;
        if (polylineWithinDist(gx, gy, pts, 7.5)) {
          gateHasRoad[gi] = 1;
          remainingGates -= 1;
          if (remainingGates === 0) break;
        }
      }
    }
  }
  let gateCursor = 0;
  for (const w of walls) {
    const kept: StreetWallGate[] = [];
    for (let gi = 0; gi < w.gates.length; gi += 1) {
      const g = w.gates[gi];
      if (g.anchorId) {
        kept.push(g);
      } else {
        if (gateHasRoad[gateCursor]) kept.push(g);
        gateCursor += 1;
      }
    }
    w.gates = kept;
    // Ensure EVERY unjoined open wall segment endpoint (outer, inner, or palace) has an explicit Watergate Bastion
    if (w.segments && w.segments.length > 0) {
      const openEnds: Vec2[] = [];
      for (const seg of w.segments) {
        if (seg.length < 2) continue;
        openEnds.push(seg[0], seg[seg.length - 1]);
      }
      const existingTowers = w.watergateTowers ? w.watergateTowers.slice() : [];
      let addedTower = false;
      for (let ei = 0; ei < openEnds.length; ei += 1) {
        const ep = openEnds[ei];
        const joined = openEnds.some((other, ej) => ej !== ei && dist(ep, other) <= 3.5);
        if (joined) continue;
        if (w.gates.some((g) => dist(ep, g.position) <= 10)) continue;
        if (existingTowers.some((t) => dist(ep, t) <= 4.5)) continue;
        existingTowers.push(roundPt(ep));
        addedTower = true;
      }
      if (addedTower) w.watergateTowers = existingTowers;
    }
    if (w.bastions && w.bastions.length > 0) {
      w.bastions = w.bastions.filter(
        (b) =>
          !w.gates.some((g) => dist(b, g.position) < 20) &&
          !(w.watergateTowers ?? []).some((t) => dist(b, t) < 18),
      );
    }
  }
}

/**
 * Shift-Left cleanup: prunes any orphaned river bridge stranded outside the city wall without
 * real connecting approach roads on both banks, AND removes isolated river/canal timber piers
 * sitting outside the walled city or on a roadless farmland bank!
 */
function pruneOrphanBridgesAndIsolatedPiers(layout: StreetLayoutScene): void {
  const walls = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  const boundary = layout.urbanBoundary ?? walls[0]?.outerRing;
  const outerWallCache = boundary && boundary.length>=3 ? buildPolyCache(boundary) : null;

  const groundRoads: Array<{ st: StreetSegment; box: BBox4; isNonQuay: boolean; isUrban: boolean }> = [];
  for (let si = 0; si < layout.streets.length; si += 1) {
    const st = layout.streets[si];
    if (st.elevated || st.id.startsWith('st-bridge-') || st.points.length < 2) continue;
    if (st.kind !== 'arterial' && st.kind !== 'street' && st.kind !== 'alley' && st.kind !== 'dirt_path') continue;
    const isNonQuay = !st.id.startsWith('st-quay-bank-') && !st.id.startsWith('st-canal-quay-');
    const isUrban = !st.id.startsWith('st-ext-') && st.kind !== 'dirt_path';
    groundRoads.push({ st, box: bboxOfPts(st.points), isNonQuay, isUrban });
  }

  const nearRoad = (pt: Vec2, maxD: number, requireNonQuay: boolean, requireUrban: boolean): boolean => {
    const px = pt[0];
    const py = pt[1];
    for (let i = 0; i < groundRoads.length; i += 1) {
      const gr = groundRoads[i];
      if (requireNonQuay && !gr.isNonQuay) continue;
      if (requireUrban && !gr.isUrban) continue;
      if (px < gr.box.minX - maxD || px > gr.box.maxX + maxD || py < gr.box.minY - maxD || py > gr.box.maxY + maxD) continue;
      if (polylineWithinDist(px, py, gr.st.points, maxD)) return true;
    }
    return false;
  };

  const removedBridgeCenters: Vec2[] = [];

  for (const wf of layout.waterFeatures) {
    // 1. Prune orphan farmland bridges on rivers (never drop below 2 bridges on a main urban river!)
    if (wf.kind === 'river' && wf.bridges && wf.bridges.length > 0) {
      const keptBridges: NonNullable<typeof wf.bridges> = [];
      for (const br of wf.bridges) {
        const halfL = (br.length ?? Math.max(18, br.width * 2.5)) * 0.5;
        const ca = Math.cos(br.angle);
        const sa = Math.sin(br.angle);
        const endA: Vec2 = [br.position[0] + ca * halfL, br.position[1] + sa * halfL];
        const endB: Vec2 = [br.position[0] - ca * halfL, br.position[1] - sa * halfL];
        const insideCity = !outerWallCache || pointInPolyCache(br.position[0], br.position[1], outerWallCache);
        if (insideCity) {
          const hasA = nearRoad(endA, 16, false, false);
          const hasB = nearRoad(endB, 16, false, false);
          if (hasA || hasB) {
            keptBridges.push(br);
            continue;
          }
        } else {
          // Outside outer city wall: keep ONLY if a real non-quay approach/external road connects BOTH banks!
          const hasNonQuayA = nearRoad(endA, 14, true, false);
          const hasNonQuayB = nearRoad(endB, 14, true, false);
          const hasCrossing = nearRoad(br.position, 14, true, false);
          if ((hasNonQuayA && hasNonQuayB) || hasCrossing) {
            keptBridges.push(br);
            continue;
          }
        }
        removedBridgeCenters.push(br.position);
      }
      if (keptBridges.length > 0 || wf.bridges.length === 0) {
        wf.bridges = keptBridges;
      }
    }

    // 2. Prune isolated river/canal piers sitting outside the city wall or on a roadless farmland bank!
    if ((wf.kind === 'river' || wf.kind === 'canal') && wf.piers && wf.piers.length > 0) {
      const keptPiers: Vec2[][] = [];
      for (const pier of wf.piers) {
        const openP = stripClosingDuplicate(pier);
        if (openP.length < 3) continue;
        const pc = polygonCentroid(openP);
        if (outerWallCache) {
          const inWall = pointInPolyCache(pc[0], pc[1], outerWallCache);
          if (!inWall && minDistToOpenRing(pc[0], pc[1], outerWallCache.open) > 6) continue;
        }
        // Must connect flush to an urban quay or street on the bank!
        let connectedToRoad = nearRoad(pc, 20, false, true);
        if (!connectedToRoad) {
          for (let vi = 0; vi < openP.length; vi += 1) {
            if (nearRoad(openP[vi], 14, false, true)) {
              connectedToRoad = true;
              break;
            }
          }
        }
        if (!connectedToRoad) continue;
        if ((wf.bridges ?? []).some((br) => dist(pc, br.position) < 12)) continue;
        keptPiers.push(pier);
      }
      wf.piers = keptPiers;
    }
  }

  // Remove orphaned st-bridge-* road decks belonging to pruned farmland bridges
  if (removedBridgeCenters.length > 0) {
    layout.streets = layout.streets.filter((st) => {
      if (!st.id.startsWith('st-bridge-') || st.points.length < 2) return true;
      const mid = st.points[Math.floor(st.points.length * 0.5)];
      return !removedBridgeCenters.some((rc) => dist(mid, rc) < 22);
    });
  }
}

export function enforceWallRoadContract(layout: StreetLayoutScene): void {
  const isUnderworld = layout.tierMeta?.role === 'underworld' || (layout.tierMeta?.zIndex ?? 0) < 0;
  if (layout.style === 'rural_village' || isUnderworld) {
    sanitizeStreetHairpins(layout.streets);
    return;
  }
  ensureZeroBareWaterCrossings(layout);
  const walls = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  if (walls.length === 0) {
    sanitizeStreetHairpins(layout.streets);
    pruneOrphanRoadFragments(layout);
    seatRiverBridgeInlandApproaches(layout);
    pruneOrphanBridgesAndIsolatedPiers(layout);
    sanitizeStreetHairpins(layout.streets);
    return;
  }
  const isOrth = layout.morphology === 'imperial_grid';
  const MIN_GATE_GAP = 28.5;

  for (const w of walls) {
    if (!w.segments || w.segments.length === 0) {
      const open = stripClosingDuplicate(w.outerRing);
      let bestI = 0;
      let bestD = -1;
      for (let i = 0; i < open.length; i += 1) {
        let d = Infinity;
        for (const g of w.gates) d = Math.min(d, dist(open[i], g.position));
        if (d > bestD) {
          bestD = d;
          bestI = i;
        }
      }
      const rot: Vec2[] = [...open.slice(bestI), ...open.slice(0, bestI), open[bestI]];
      w.segments = [rot.map(roundPt)];
    }
  }

  let maxX: number = DEFAULT_COORDINATE_WIDTH;
  let maxY: number = DEFAULT_COORDINATE_HEIGHT;
  for (const w of walls) {
    for (const line of w.segments ?? []) {
      for (const p of line) {
        if (p[0] > maxX) maxX = p[0];
        if (p[1] > maxY) maxY = p[1];
      }
    }
  }

  const streetBoxes: Array<BBox4 | null> = [];
  for (let si = 0; si < layout.streets.length; si += 1) {
    const pts = layout.streets[si].points;
    streetBoxes.push(pts.length >= 2 ? bboxOfPts(pts) : null);
  }
  const wallBands: EnforceWallBand[] = [];
  for (let ri = 0; ri < walls.length; ri += 1) {
    const w = walls[ri];
    const wOpen = stripClosingDuplicate(w.outerRing);
    const ringCenter = polygonCentroid(wOpen);
    const wBox = bboxOfPts(wOpen);
    const wh = w.thickness * 0.5;
    let inSafeRadSq = -1;
    let safeTrimR = -1;
    if (wOpen.length >= 16 && pointInOpenPolyXY(ringCenter[0], ringCenter[1], wOpen)) {
      const minR = minDistToOpenRing(ringCenter[0], ringCenter[1], wOpen);
      const inR = minR - 10;
      if (inR > 0) inSafeRadSq = inR * inR;
      const trimR = minR - wh - 3.6;
      if (trimR > 20) safeTrimR = trimR;
    }
    wallBands.push({ w, ri, wBox, cx: ringCenter[0], cy: ringCenter[1], wh, inSafeRadSq, safeTrimR, wTowers: w.watergateTowers ?? [] });
  }

  const { traversingByStreet, allGatePts } = enforceWallGatePass(layout, walls, wallBands, streetBoxes, maxX, maxY, isOrth, MIN_GATE_GAP);
  const outBoxes = enforceWallRoadTrimPass(layout, walls, wallBands, streetBoxes, traversingByStreet, allGatePts, maxX, maxY);
  enforceWallPostPass(layout, walls, outBoxes);
  pruneOrphanBridgesAndIsolatedPiers(layout);
}
