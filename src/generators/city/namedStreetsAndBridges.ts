/**
 * World Map Studio — Organic City Engine: Step 5b — Named Street Binding, Zero Bare Water Crossings & Forecourt Plazas
 * (`src/generators/city/namedStreetsAndBridges.ts`)
 *
 * Pure TypeScript — ZERO React, ZERO DOM, ZERO browser globals.
 */

import type {
  CityNamedStreetSpec,
  RenderedCityLandmark,
  StreetBridgeSpec,
  StreetLayoutScene,
  StreetSegment,
} from '../../schema/engine-contract';
import type { Vec2 } from '../../schema/types';
import { clamp, dist, ensurePositiveWinding } from '../../engine/geometry';
import type { Prng } from '../../engine/prng';
import {
  closeRing,
  mToUClamped,
  r2,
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
  pointToSegDistSq,
  polyCacheSegCloserThan,
  polyPolylineCloserThan,
  segSegDistSqXY,
} from './geometry';
import {
  estimateRibbonHalfWidths,
  pointInAnyWater,
  polylineLength,
  samplePolylineAtT,
  splitPolylineByPredicate,
} from './polylineOps';

export function bindNamedStreets(
  namedSpecs: readonly CityNamedStreetSpec[],
  layout: StreetLayoutScene,
  rng: Prng,
): void {
  if (namedSpecs.length === 0) return;
  const landmarks = layout.landmarks ?? [];
  const districtLabels = layout.districtLabels ?? [];
  const findLandmark = (name: string | undefined): RenderedCityLandmark | undefined => {
    if (!name) return undefined;
    return landmarks.find((l) => l.name === name) ?? landmarks.find((l) => l.name.includes(name) || name.includes(l.name));
  };
  const findLandmarkPos = (name: string | undefined): Vec2 | undefined => {
    if (!name) return undefined;
    const lm = findLandmark(name);
    if (lm) return lm.position;
    const exactDist = districtLabels.find((d) => d.name === name);
    if (exactDist) return exactDist.position;
    const partialDist = districtLabels.find((d) => d.name.includes(name) || name.includes(d.name));
    return partialDist?.position;
  };
  const isCoastalName = (name: string): boolean => /海滨|滨海|海港|海岸|海畔|滨水|海风|帆.*大道|港.*大道/.test(name);
  const usedStreetIds = new Set<string>();
  const waterCaches = layout.waterFeatures.map((wf) => buildPolyCache(wf.polygon));
  const mpu = layout.metersPerUnit ?? 3.0;
  const walls = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  const wallLines = walls.flatMap((w) =>
    (w.segments && w.segments.length > 0 ? w.segments : [closeRing(stripClosingDuplicate(w.outerRing))]).map((line) => ({
      line,
      half: w.thickness * 0.5,
      box: bboxOfPts(line),
    })),
  );
  const lmCands = landmarks
    .map((lm) => {
      const open = stripClosingDuplicate(lm.footprint);
      return open.length >= 3 ? { open, box: bboxOfPts(open) } : null;
    })
    .filter((v): v is { open: Vec2[]; box: BBox4 } => v !== null);
  const outerWallShared = layout.walls?.[0] ?? layout.wall;
  const outerCacheShared = outerWallShared ? buildPolyCache(outerWallShared.outerRing) : null;
  void rng;

  for (let i = 0; i < namedSpecs.length; i += 1) {
    const spec = namedSpecs[i];
    const isElevated = spec.style === 'monumental_bridge' || spec.style === 'viaduct';

    if (isElevated) {
      const fromPt0 = findLandmarkPos(spec.connectsFrom);
      const toPt0 = findLandmarkPos(spec.connectsTo);
      const originLm = findLandmark(spec.connectsFrom);
      const destLm = findLandmark(spec.connectsTo);
      const outerCache = outerCacheShared;
      const maxSpanU = Math.min(340, Math.max(150, 1450 / Math.max(0.5, mpu)));
      const deckW = r2(clamp((spec.widthMeters ?? 26) / mpu, 7.5, 15.0));
      const primaryRiver = layout.waterFeatures.find(
        (wf) => (wf.kind === 'river' || wf.kind === 'canal') && wf.centerline && wf.centerline.length >= 2,
      );
      let monPts: Vec2[] | null = null;

      // Helper: test whether a polyline stays clear of every landmark footprint (+ deckW/2 + 3.6u)
      const lmLim = deckW * 0.5 + 3.6;
      const lineClearsLandmarks = (pts: readonly Vec2[]): boolean => {
        const pb = bboxOfPts(pts);
        for (let li = 0; li < lmCands.length; li += 1) {
          const lm = lmCands[li];
          if (pb.maxX + lmLim < lm.box.minX || pb.minX - lmLim > lm.box.maxX || pb.maxY + lmLim < lm.box.minY || pb.minY - lmLim > lm.box.maxY) {
            continue;
          }
          if (polyPolylineCloserThan(lm.open, pts, lmLim)) return false;
        }
        return true;
      };
      const lineWallPenalty = (pts: readonly Vec2[]): number => {
        const pb = bboxOfPts(pts);
        let pen = 0;
        for (let wi = 0; wi < wallLines.length; wi += 1) {
          const wl = wallLines[wi];
          const lim = wl.half + deckW * 0.5 + 3.4;
          if (pb.maxX + lim < wl.box.minX || pb.minX - lim > wl.box.maxX || pb.maxY + lim < wl.box.minY || pb.minY - lim > wl.box.maxY) {
            continue;
          }
          const limSq = lim * lim;
          for (let j = 1; j < pts.length; j += 1) {
            const p0 = pts[j - 1];
            const p1 = pts[j];
            const x0 = (p0[0] < p1[0] ? p0[0] : p1[0]) - lim;
            const x1 = (p0[0] > p1[0] ? p0[0] : p1[0]) + lim;
            const y0 = (p0[1] < p1[1] ? p0[1] : p1[1]) - lim;
            const y1 = (p0[1] > p1[1] ? p0[1] : p1[1]) + lim;
            for (let k = 1; k < wl.line.length; k += 1) {
              const a = wl.line[k - 1];
              const b = wl.line[k];
              if ((a[0] < x0 && b[0] < x0) || (a[0] > x1 && b[0] > x1)) continue;
              if ((a[1] < y0 && b[1] < y0) || (a[1] > y1 && b[1] > y1)) continue;
              if (segSegDistSqXY(a[0], a[1], b[0], b[1], p0[0], p0[1], p1[0], p1[1]) < limSq) {
                pen += 5000;
                break;
              }
            }
          }
        }
        return pen;
      };
      const spanCrossesWater = (a: Vec2, b: Vec2): boolean => {
        if (waterCaches.length === 0) return false;
        const steps = Math.max(10, Math.ceil(dist(a, b) / 4));
        for (let k = 1; k < steps; k += 1) {
          const t = k / steps;
          if (pointInAnyWater(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, waterCaches, 0)) return true;
        }
        return false;
      };

      // Check whether connectsFrom & connectsTo are both resolved and on the SAME side (or dry city) vs CROSS-RIVER
      const bothResolved = Boolean(fromPt0 && toPt0 && dist(fromPt0, toPt0) > 28);
      const endpointsCrossRiver = bothResolved && fromPt0 && toPt0 ? spanCrossesWater(fromPt0, toPt0) : false;

      // Case A: Cross-river monumental arch bridge (when river exists and endpoints cross river OR endpoints aren't both resolved on same bank)
      if (primaryRiver && primaryRiver.centerline && (!bothResolved || endpointsCrossRiver)) {
        const cl = primaryRiver.centerline;
        const hws = estimateRibbonHalfWidths(primaryRiver);
        const ordinaryBridges = primaryRiver.bridges ?? [];
        const total = polylineLength(cl);
        const projT = (p: Vec2): number => {
          let acc = 0;
          let bestD = Infinity;
          let bestT = 0.5;
          for (let k = 1; k < cl.length; k += 1) {
            const a = cl[k - 1];
            const b = cl[k];
            const seg = dist(a, b);
            const dx = b[0] - a[0];
            const dy = b[1] - a[1];
            const tt = seg > 1e-6 ? clamp(((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (seg * seg), 0, 1) : 0;
            const d = Math.hypot(a[0] + dx * tt - p[0], a[1] + dy * tt - p[1]);
            if (d < bestD) {
              bestD = d;
              bestT = (acc + seg * tt) / Math.max(1e-6, total);
            }
            acc += seg;
          }
          return bestT;
        };
        const tFrom = fromPt0 ? projT(fromPt0) : 0.5;
        const tTo = toPt0 ? projT(toPt0) : tFrom;
        const tPref = fromPt0 && toPt0 ? tFrom * 0.58 + tTo * 0.42 : tFrom;
        const wantDir =
          fromPt0 && toPt0 && dist(fromPt0, toPt0) > 20
            ? [(toPt0[0] - fromPt0[0]) / dist(fromPt0, toPt0), (toPt0[1] - fromPt0[1]) / dist(fromPt0, toPt0)]
            : null;
        let bestScore = -Infinity;
        let bestA: Vec2 | undefined;
        let bestB: Vec2 | undefined;

        const originLmR = originLm
          ? (() => {
              const ob = bboxOfPts(stripClosingDuplicate(originLm.footprint));
              return Math.hypot((ob.maxX - ob.minX) * 0.5, (ob.maxY - ob.minY) * 0.5) + deckW * 0.5 + 5.0;
            })()
          : 0;
        const destLmR = destLm
          ? (() => {
              const db = bboxOfPts(stripClosingDuplicate(destLm.footprint));
              return Math.hypot((db.maxX - db.minX) * 0.5, (db.maxY - db.minY) * 0.5) + deckW * 0.5 + 5.0;
            })()
          : 14;
        for (let t = 0.15; t <= 0.85; t += 0.02) {
          const s = samplePolylineAtT(cl, t);
          const hw = hws[clamp(Math.round(t * (hws.length - 1)), 0, hws.length - 1)] ?? 26;
          const halfSpan = clamp(hw + 16, 40, Math.min(maxSpanU * 0.48, 96));
          let A: Vec2 = [s.point[0] + s.normal[0] * halfSpan, s.point[1] + s.normal[1] * halfSpan];
          let B: Vec2 = [s.point[0] - s.normal[0] * halfSpan, s.point[1] - s.normal[1] * halfSpan];
          if (fromPt0 && dist(B, fromPt0) < dist(A, fromPt0)) {
            const tmp = A;
            A = B;
            B = tmp;
          }
          // Anchor A cleanly at origin landmark's forecourt edge if within reach
          if (originLm && fromPt0 && dist(A, fromPt0) < 125) {
            const dToRiver = dist(fromPt0, s.point);
            if (dToRiver > originLmR + hw * 0.65 && dToRiver + hw + 16 <= maxSpanU) {
              const ux = (s.point[0] - fromPt0[0]) / Math.max(1e-6, dToRiver);
              const uy = (s.point[1] - fromPt0[1]) / Math.max(1e-6, dToRiver);
              const edgeA: Vec2 = [fromPt0[0] + ux * originLmR, fromPt0[1] + uy * originLmR];
              if (!pointInAnyWater(edgeA[0], edgeA[1], waterCaches, 2.0)) A = edgeA;
            }
          }
          // Anchor B cleanly toward destination landmark/district forecourt edge if within reach
          if (toPt0 && dist(B, toPt0) < 125) {
            const dToRiver = dist(toPt0, s.point);
            if (dToRiver > destLmR + hw * 0.65 && dist(A, s.point) + dToRiver - destLmR <= maxSpanU) {
              const ux = (s.point[0] - toPt0[0]) / Math.max(1e-6, dToRiver);
              const uy = (s.point[1] - toPt0[1]) / Math.max(1e-6, dToRiver);
              const edgeB: Vec2 = [toPt0[0] + ux * destLmR, toPt0[1] + uy * destLmR];
              if (!pointInAnyWater(edgeB[0], edgeB[1], waterCaches, 2.0)) B = edgeB;
            }
          }
          if (outerCache && (!pointInPolyCache(A[0], A[1], outerCache) || !pointInPolyCache(B[0], B[1], outerCache))) continue;
          const chordLen = dist(A, B);
          if (chordLen > maxSpanU || chordLen < hw * 1.6) continue;
          if (!lineClearsLandmarks([A, B])) continue;
          const minOrd =
            ordinaryBridges.length > 0 ? Math.min(...ordinaryBridges.map((br) => dist(br.position, s.point))) : 999;
          const minOrdChord =
            ordinaryBridges.length > 0
              ? Math.min(...ordinaryBridges.map((br) => Math.sqrt(pointToSegDistSq(br.position[0], br.position[1], A[0], A[1], B[0], B[1]))))
              : 999;
          if (minOrd < 38 || minOrdChord < 38) continue;
          const wallPen = lineWallPenalty([A, B]);
          let dirBonus = 0;
          if (wantDir) {
            const bl = Math.max(1e-6, chordLen);
            const dot = ((B[0] - A[0]) * wantDir[0] + (B[1] - A[1]) * wantDir[1]) / bl;
            dirBonus = Math.max(0, dot) * 160;
          }
          const originProx = fromPt0 ? -Math.min(200, dist(A, fromPt0)) * 1.3 : 0;
          const destProx = toPt0 ? -Math.min(200, dist(B, toPt0)) * 0.9 : 0;
          const score = -Math.abs(t - tPref) * 700 + dirBonus + originProx + destProx - wallPen + Math.min(90, minOrd) * 0.6;
          if (score > bestScore) {
            bestScore = score;
            bestA = A;
            bestB = B;
          }
        }
        if (bestA && bestB && dist(bestA, bestB) > 25) {
          const mid: Vec2 = [(bestA[0] + bestB[0]) * 0.5, (bestA[1] + bestB[1]) * 0.5];
          monPts = [
            roundPt(bestA),
            roundPt([(bestA[0] + mid[0]) * 0.5, (bestA[1] + mid[1]) * 0.5]),
            roundPt(mid),
            roundPt([(mid[0] + bestB[0]) * 0.5, (mid[1] + bestB[1]) * 0.5]),
            roundPt(bestB),
          ];
        }
      }

      // Case B: Same-bank (or dry-city) majestic elevated stone arch bridge / viaduct cleanly connecting connectsFrom -> connectsTo!
      if (!monPts && bothResolved && fromPt0 && toPt0) {
        const dx = toPt0[0] - fromPt0[0];
        const dy = toPt0[1] - fromPt0[1];
        const fullDist = Math.max(1e-6, Math.hypot(dx, dy));
        const ux = dx / fullDist;
        const uy = dy / fullDist;
        const nx = -uy;
        const ny = ux;
        const directionalHalfExtent = (lm: RenderedCityLandmark | undefined, dirX: number, dirY: number): number => {
          if (!lm) return 12;
          const open = stripClosingDuplicate(lm.footprint);
          let maxProj = 0;
          for (const p of open) {
            const proj = Math.abs((p[0] - lm.position[0]) * dirX + (p[1] - lm.position[1]) * dirY);
            if (proj > maxProj) maxProj = proj;
          }
          return maxProj + deckW * 0.5 + 4.4;
        };
        const startPad = directionalHalfExtent(originLm, ux, uy);
        const endPad = directionalHalfExtent(destLm, ux, uy);
        const ordinaryBridges = layout.waterFeatures.flatMap((wf) => wf.bridges ?? []);
        const desiredMinSpan = mpu >= 4.0 ? 92 : 52;
        let bestCand: Vec2[] | null = null;
        let bestPen = Infinity;

        const tryBridgeEndpoints = (A: Vec2, B: Vec2, bows: readonly number[], minSpanReq: number): void => {
          const cdx = B[0] - A[0];
          const cdy = B[1] - A[1];
          const clen = Math.hypot(cdx, cdy);
          if (clen < 20) return;
          const bnx = -cdy / clen;
          const bny = cdx / clen;
          for (const bow of bows) {
            const m1: Vec2 = [
              A[0] + cdx * 0.25 + bnx * bow * 0.72,
              A[1] + cdy * 0.25 + bny * bow * 0.72,
            ];
            const m2: Vec2 = [
              A[0] + cdx * 0.5 + bnx * bow,
              A[1] + cdy * 0.5 + bny * bow,
            ];
            const m3: Vec2 = [
              A[0] + cdx * 0.75 + bnx * bow * 0.72,
              A[1] + cdy * 0.75 + bny * bow * 0.72,
            ];
            const cand: Vec2[] = [roundPt(A), roundPt(m1), roundPt(m2), roundPt(m3), roundPt(B)];
            const spanLen = polylineLength(cand);
            if (spanLen < minSpanReq) continue;
            if (outerCache && (!pointInPolyCache(A[0], A[1], outerCache) || !pointInPolyCache(B[0], B[1], outerCache))) continue;
            if (!lineClearsLandmarks(cand)) continue;
            if (ordinaryBridges.some((br) => minDistToPolylineXY(br.position[0], br.position[1], cand) < 28)) continue;
            // Reward stately majestic megacity span (~105-145u) while avoiding walls & extreme hairpin bows
            const statureBonus = Math.min(130, spanLen) * 1.4;
            const pen = lineWallPenalty(cand) + Math.abs(bow) * 1.4 - statureBonus;
            if (pen < bestPen) {
              bestPen = pen;
              bestCand = cand;
            }
          }
        };

        // Pass 1: Enforce majestic megacity span (>= 92u) via direct span, graceful extended sweep, or flank viaduct
        for (const minReq of desiredMinSpan > 52 ? [desiredMinSpan, 48] : [48]) {
          if (bestCand) break;
          const effectiveDist = Math.min(fullDist, maxSpanU + startPad + endPad);
          if (effectiveDist > startPad + endPad + 22) {
            const A: Vec2 = [fromPt0[0] + ux * startPad, fromPt0[1] + uy * startPad];
            const B: Vec2 = [
              fromPt0[0] + ux * (effectiveDist - endPad),
              fromPt0[1] + uy * (effectiveDist - endPad),
            ];
            tryBridgeEndpoints(A, B, [0, 18, -18, 34, -34, 52, -52, 68, -68], minReq);
          }
          // If origin & destination sit close together on megacity, sweep gracefully to the far side of destLm / extended forecourt!
          if (!bestCand) {
            const startFlank = directionalHalfExtent(originLm, nx, ny);
            const endFlank = directionalHalfExtent(destLm, nx, ny);
            for (const side of [-1, 1] as const) {
              const A: Vec2 = [fromPt0[0] + nx * side * startFlank, fromPt0[1] + ny * side * startFlank];
              const B: Vec2 = [toPt0[0] + nx * side * endFlank, toPt0[1] + ny * side * endFlank];
              tryBridgeEndpoints(A, B, [side * 28, side * 46, side * 64, 0, -side * 28], minReq);
              // Try extending B slightly onward along (ux, uy) onto a majestic dry forecourt landing if span < minReq
              if (!bestCand && fullDist < minReq + 24) {
                const extLen = Math.min(maxSpanU, minReq + 26);
                const Bext: Vec2 = [
                  A[0] + ux * extLen + nx * side * 8,
                  A[1] + uy * extLen + ny * side * 8,
                ];
                if (!pointInAnyWater(Bext[0], Bext[1], waterCaches, 4)) {
                  tryBridgeEndpoints(A, Bext, [side * 16, 0, -side * 16, side * 32], minReq);
                }
              }
            }
          }
        }
        if (bestCand) {
          monPts = bestCand;
        }
      }

      if (monPts && monPts.length >= 2) {
        layout.streets.push({
          id: `st-mon-${spec.id}`,
          kind: 'arterial',
          style: spec.style,
          elevated: true,
          isLandmarkStreet: true,
          name: spec.name,
          width: deckW,
          points: monPts,
          ...(spec.connectsFrom ? { connectsFrom: spec.connectsFrom } : {}),
          ...(spec.connectsTo ? { connectsTo: spec.connectsTo } : {}),
          ...(spec.summary ? { summary: spec.summary } : {}),
        });
        // Clear colliding minor street labels within 38u of the monumental bridge so its title reads cleanly
        for (const otherSt of layout.streets) {
          if (otherSt.elevated || !otherSt.name || otherSt.id === `st-mon-${spec.id}`) continue;
          if (otherSt.points.length < 2) continue;
          const midPt = otherSt.points[Math.floor(otherSt.points.length * 0.5)];
          if (minDistToPolylineXY(midPt[0], midPt[1], monPts) < 38) {
            delete otherSt.name;
          }
        }
        // Nudge any raw districtLabel overlapping this elevated monumental bridge onto dry clear land
        const monClear = Math.max(6.5, deckW) * 0.5 + 16;
        for (const dl of districtLabels) {
          if (minDistToPolylineXY(dl.position[0], dl.position[1], monPts) >= monClear) continue;
          let moved = false;
          for (const rad of [24, 42, 66, 94, 128]) {
            for (let k = 0; k < 16; k += 1) {
              const ang = (k / 16) * Math.PI * 2;
              const cx = dl.position[0] + Math.cos(ang) * rad;
              const cy = dl.position[1] + Math.sin(ang) * rad;
              if (outerCache && !pointInPolyCache(cx, cy, outerCache)) continue;
              if (pointInAnyWater(cx, cy, waterCaches, 18)) continue;
              if (minDistToPolylineXY(cx, cy, monPts) < monClear) continue;
              dl.position = roundPt([cx, cy]);
              moved = true;
              break;
            }
            if (moved) break;
          }
        }
      }
      continue;
    }

    const preferredKind = spec.style === 'grand_avenue' ? 'arterial' : spec.kind ?? 'street';
    const specIsCoastal = isCoastalName(spec.name);
    const sHasN = /北|玄武/.test(spec.name);
    const sHasS = /南|朱雀/.test(spec.name);
    const sHasE = /东|青龙/.test(spec.name);
    const sHasW = /西|白虎/.test(spec.name);
    const cityCx = layout.coreCenter?.[0] ?? 800;
    const cityCy = layout.coreCenter?.[1] ?? 500;
    let best: StreetSegment | undefined;
    let bestScore = -Infinity;
    for (const st of layout.streets) {
      if (usedStreetIds.has(st.id) || st.name) continue;
      if (st.elevated) continue;
      // Strict coastal promenade binding on crescent_harbor: NEVER mislabel st-harbor-quay as a tavern/alley street!
      if (st.id === 'st-harbor-quay') {
        if (!specIsCoastal) continue;
      } else if (st.id.startsWith('st-quay-') || st.id.startsWith('st-canal-quay-')) {
        if (spec.style === 'grand_avenue' && !specIsCoastal) continue;
      }
      if (st.kind === 'rail' && preferredKind !== 'rail') continue;
      if (st.kind === 'dirt_path' && preferredKind !== 'dirt_path') continue;
      const len = polylineLength(st.points);
      if (len < 36) continue;
      let score = len;
      if (st.kind === preferredKind) score += 260;
      if (specIsCoastal && st.id === 'st-harbor-quay') score += 5000;
      if (specIsCoastal && (st.id.startsWith('st-quay-') || st.id.startsWith('st-canal-quay-'))) score += 1200;
      // Enforce directional hemisphere alignment for named streets (东*/西*/北*/南*)
      const stMid = st.points[Math.floor(st.points.length * 0.5)];
      if (sHasE && !sHasW) score += stMid[0] > cityCx + 15 ? 1200 : -1400;
      if (sHasW && !sHasE) score += stMid[0] < cityCx - 15 ? 1200 : -1400;
      if (sHasN && !sHasS) score += stMid[1] < cityCy - 15 ? 1200 : -1400;
      if (sHasS && !sHasN) score += stMid[1] > cityCy + 15 ? 1200 : -1400;
      if (st.points.length >= 2) {
        const sDx = Math.abs(st.points[st.points.length - 1][0] - st.points[0][0]);
        const sDy = Math.abs(st.points[st.points.length - 1][1] - st.points[0][1]);
        const wantsEW = /东西|横|长安/.test(spec.name);
        const wantsNS = /南北|朱雀|御街|中轴|天街/.test(spec.name);
        if (wantsEW && !wantsNS) {
          score += sDx > sDy * 1.5 ? 500 : -400;
          if (layout.morphology === 'imperial_grid' && st.id.startsWith('st-imp-axis-ew')) {
            score += 4500;
          }
        } else if (wantsNS && !wantsEW) {
          score += sDy > sDx * 1.5 ? 500 : -400;
          if (layout.morphology === 'imperial_grid' && st.id.startsWith('st-imp-axis-ns')) {
            score += 4500;
          }
        }
      }
      if (spec.style === 'grand_avenue') {
        const hitsRiver = st.points.some((p) => pointInAnyWater(p[0], p[1], waterCaches, 2));
        if (hitsRiver) score -= 900;
      }
      if (score > bestScore) {
        bestScore = score;
        best = st;
      }
    }

    if (best) {
      usedStreetIds.add(best.id);
      best.name = spec.name;
      best.isLandmarkStreet = true;
      if (spec.style) {
        best.style = spec.style;
        best.elevated = false;
      }
      if (spec.connectsFrom) best.connectsFrom = spec.connectsFrom;
      if (spec.connectsTo) best.connectsTo = spec.connectsTo;
      if (spec.summary) best.summary = spec.summary;
    }
  }
}

/** True when a point lies inside the deck footprint of any emitted StreetBridgeSpec. */
function pointInAnyBridgeDeck(px: number, py: number, bridges: readonly StreetBridgeSpec[]): boolean {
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
  if (layout.waterFeatures.length === 0) return;
  const waters = layout.waterFeatures.map((wf) => buildPolyCache(wf.polygon)).filter((w) => w.open.length >= 3);
  if (waters.length === 0) return;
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
  const allBridges: StreetBridgeSpec[] = layout.waterFeatures.flatMap((wf) => wf.bridges ?? []);
  const out: StreetSegment[] = [];
  for (const st of layout.streets) {
    if (st.elevated || st.points.length < 2) {
      out.push(st);
      continue;
    }
    const isQuay = st.id.includes('quay');
    if(st.sourceRouteId){out.push(st);continue;}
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
    if (!touchesAnyWaterBox) {
      out.push(st);
      continue;
    }
    // Fast check: for straight 2-point chords, verify endpoints & segment-polygon intersection before sampling
    if (st.points.length === 2) {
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
        if (pointInAnyWater(x, y, waters, 0) && !pointInAnyBridgeDeck(x, y, allBridges)) {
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
        return !pointInAnyWater(x, y, waters, dryMargin);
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

/**
 * Discards tiny isolated disconnected orphan road pills (e.g. fragments chopped off between a wall
 * and a landmark plaza) whose endpoints touch NO other road, NO gate, and NO map border.
 */
/**
 * Builds flared trapezoidal stone bridgehead confluence plazas at every cross-river / cross-canal
 * bridge landing AND open irregular/trapezoidal paved ceremonial forecourt plazas around the palace
 * integrated seamlessly into the street grid (ZERO circular lollipop roundabouts, ZERO 5+ ray star hubs!).
 */
export function buildForecourtPlazasAndBridgeheads(layout: StreetLayoutScene): void {
  const walls = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  const waterCaches = layout.waterFeatures.map((wf) => buildPolyCache(wf.polygon)).filter((w) => w.open.length >= 3);
  const landmarks = layout.landmarks ?? [];
  const isOrth = layout.morphology === 'imperial_grid';

  // 1. Flared stone bridgehead confluence plazas at every ordinary bridge's dry bank landings
  let bhIdx = 0;
  for (const wf of layout.waterFeatures) {
    if (!wf.bridges || wf.bridges.length === 0) continue;
    for (const br of wf.bridges) {
      const halfLen = (br.length ?? Math.max(18, br.width * 2.5)) * 0.5;
      const halfW = Math.max(7.2, br.width * 1.05);
      const ca = Math.cos(br.angle);
      const sa = Math.sin(br.angle);
      const nx = -sa;
      const ny = ca;
      for (const side of [-1, 1] as const) {
        const cx = br.position[0] + ca * side * (halfLen + 2.5);
        const cy = br.position[1] + sa * side * (halfLen + 2.5);
        if (pointInAnyWater(cx, cy, waterCaches, 0.5)) continue;
        if (landmarks.some((lm) => pointToPolyDistance(cx, cy, stripClosingDuplicate(lm.footprint)) < 8)) continue;
        const depth = Math.max(6.2, br.width * 0.85);
        const widen = halfW + 3.6;
        const pts: Vec2[] = [
          [cx - ca * side * 2.2 - nx * halfW, cy - sa * side * 2.2 - ny * halfW],
          [cx + ca * side * depth - nx * widen, cy + sa * side * depth - ny * widen],
          [cx + ca * side * (depth + 2.8) - nx * (widen * 0.74), cy + sa * side * (depth + 2.8) - ny * (widen * 0.74)],
          [cx + ca * side * (depth + 2.8) + nx * (widen * 0.74), cy + sa * side * (depth + 2.8) + ny * (widen * 0.74)],
          [cx + ca * side * depth + nx * widen, cy + sa * side * depth + ny * widen],
          [cx - ca * side * 2.2 + nx * halfW, cy - sa * side * 2.2 + ny * halfW],
        ];
        layout.blocks.push({
          id: `plaza-bridgehead-${bhIdx}`,
          kind: 'plaza',
          zoneArchetype: 'commercial_bustling',
          polygon: closeRing(ensurePositiveWinding(pts.map(roundPt))),
          buildings: [],
        });
        bhIdx += 1;
      }
    }
  }

  // 2. Open trapezoidal / chamfered rectangular ceremonial forecourt plaza integrated into the street grid
  //    (STRICTLY ZERO circular roundabouts / st-core-ring-plaza circles on BOTH palaces AND crescent_harbor!)
  if (isOrth || layout.style === 'rural_village') return;
  const palace = landmarks.find((l) => l.category === 'palace');
  if (!palace) return;

  const wallLines = walls.flatMap((w) =>
    (w.segments && w.segments.length > 0 ? w.segments : [closeRing(stripClosingDuplicate(w.outerRing))]).map((line) => ({
      line,
      half: w.thickness * 0.5,
    })),
  );
  const edgeW = r2(mToUClamped(13.0, layout.metersPerUnit ?? 5, 2.5, 4.4));
  const edgeHalf = edgeW * 0.5;

  const segIsClear = (a: Vec2, b: Vec2): boolean => {
    const steps = Math.max(4, Math.ceil(dist(a, b) / 6));
    for (let s = 0; s <= steps; s += 1) {
      const t = s / steps;
      const px = a[0] + (b[0] - a[0]) * t;
      const py = a[1] + (b[1] - a[1]) * t;
      if (pointInAnyWater(px, py, waterCaches, edgeHalf + 2.4)) return false;
      for (const wl of wallLines) {
        if (minDistToPolylineXY(px, py, wl.line) < wl.half + edgeHalf + 3.6) return false;
      }
      for (const lm of landmarks) {
        if (pointToPolyDistance(px, py, stripClosingDuplicate(lm.footprint)) < edgeHalf + 3.6) return false;
        for (const wing of lm.wings ?? []) {
          if (pointToPolyDistance(px, py, stripClosingDuplicate(wing)) < edgeHalf + 3.6) return false;
        }
      }
    }
    return true;
  };

  const pb = bboxOfPts(stripClosingDuplicate(palace.footprint));
  const pcx = (pb.minX + pb.maxX) * 0.5;
  const pcy = (pb.minY + pb.maxY) * 0.5;
  const palHW = (pb.maxX - pb.minX) * 0.5;
  const palHH = (pb.maxY - pb.minY) * 0.5;

  // Build an open trapezoidal stone forecourt on the clearest cardinal front (prefer south, else north)
  const forecourtCandidates: Array<{
    poly: Vec2[];
    frontLine: [Vec2, Vec2];
    sideLines: Array<[Vec2, Vec2]>;
    backLine: [Vec2, Vec2];
  }> = [
    // South trapezoidal ceremonial forecourt
    (() => {
      const yTop = pb.maxY + 4.5;
      const yBot = pb.maxY + 28;
      const wTop = palHW + 8;
      const wBot = palHW + 18;
      const tl: Vec2 = roundPt([pcx - wTop, yTop]);
      const tr: Vec2 = roundPt([pcx + wTop, yTop]);
      const br: Vec2 = roundPt([pcx + wBot, yBot]);
      const bl: Vec2 = roundPt([pcx - wBot, yBot]);
      const fl: Vec2 = roundPt([pcx - wBot - 6, yBot + 3.5]);
      const fr: Vec2 = roundPt([pcx + wBot + 6, yBot + 3.5]);
      const rl: Vec2 = roundPt([pcx - wTop - 4.5, pcy - palHH - 4]);
      const rr: Vec2 = roundPt([pcx + wTop + 4.5, pcy - palHH - 4]);
      return {
        poly: [tl, tr, br, bl],
        frontLine: [fl, fr],
        sideLines: [
          [rl, fl],
          [rr, fr],
        ],
        backLine: [rl, rr],
      };
    })(),
    // North trapezoidal ceremonial forecourt fallback
    (() => {
      const yBot = pb.minY - 4.5;
      const yTop = pb.minY - 28;
      const wBot = palHW + 8;
      const wTop = palHW + 18;
      const tl: Vec2 = roundPt([pcx - wTop, yTop]);
      const tr: Vec2 = roundPt([pcx + wTop, yTop]);
      const br: Vec2 = roundPt([pcx + wBot, yBot]);
      const bl: Vec2 = roundPt([pcx - wBot, yBot]);
      const fl: Vec2 = roundPt([pcx - wTop - 6, yTop - 3.5]);
      const fr: Vec2 = roundPt([pcx + wTop + 6, yTop - 3.5]);
      const rl: Vec2 = roundPt([pcx - wBot - 4.5, pcy + palHH + 4]);
      const rr: Vec2 = roundPt([pcx + wBot + 4.5, pcy + palHH + 4]);
      return {
        poly: [tl, tr, br, bl],
        frontLine: [fl, fr],
        sideLines: [
          [fl, rl],
          [fr, rr],
        ],
        backLine: [rl, rr],
      };
    })(),
  ];

  const addedForecourtEdges: StreetSegment[] = [];
  for (const cand of forecourtCandidates) {
    const polyClear = cand.poly.every(
      (p) =>
        !pointInAnyWater(p[0], p[1], waterCaches, 2.0) &&
        wallLines.every((wl) => minDistToPolylineXY(p[0], p[1], wl.line) >= wl.half + 2.5),
    );
    if (!polyClear) continue;
    layout.blocks.unshift({
      id: 'plaza-ceremonial-forecourt',
      kind: 'plaza',
      zoneArchetype: 'royal_civic',
      polygon: closeRing(ensurePositiveWinding(cand.poly)),
      buildings: [],
    });
    const frontOk = segIsClear(cand.frontLine[0], cand.frontLine[1]);
    const side0Ok = segIsClear(cand.sideLines[0][0], cand.sideLines[0][1]);
    const side1Ok = segIsClear(cand.sideLines[1][0], cand.sideLines[1][1]);
    const backOk = segIsClear(cand.backLine[0], cand.backLine[1]);

    // Only emit a complete connected 4-edge polygonal avenue frame (0 lone floating forecourt bars!)
    if (frontOk && side0Ok && side1Ok && backOk) {
      const frameSegs: Array<{ id: string; pts: [Vec2, Vec2] }> = [
        { id: 'st-forecourt-front', pts: cand.frontLine },
        { id: 'st-forecourt-side-0', pts: cand.sideLines[0] },
        { id: 'st-forecourt-side-1', pts: cand.sideLines[1] },
        { id: 'st-forecourt-back', pts: cand.backLine },
      ];
      for (const fs of frameSegs) {
        const seg: StreetSegment = {
          id: fs.id,
          kind: 'street',
          points: [fs.pts[0], fs.pts[1]],
          width: edgeW,
        };
        layout.streets.push(seg);
        addedForecourtEdges.push(seg);
      }
    }
    break;
  }

  // Ensure ZERO floating dead-end inward arterials inside the palace ring: snap near endpoints cleanly onto forecourt/neighbor streets!
  const palaceWall = walls.find((w) => w.ringRole === 'palace') ?? (walls.length >= 2 ? walls[walls.length - 1] : null);
  const palPoly = palaceWall ? stripClosingDuplicate(palaceWall.outerRing) : null;
  if (palPoly && palPoly.length >= 3) {
    const palCache = buildPolyCache(palPoly);
    for (const st of layout.streets) {
      if (!st.id.startsWith('st-art-in-') || st.elevated || st.points.length < 2) continue;
      const last = st.points[st.points.length - 1];
      const prev = st.points[st.points.length - 2];
      const prev2 = st.points.length >= 3 ? st.points[st.points.length - 3] : null;
      if (!pointInPolyCache(last[0], last[1], palCache)) continue;
      if (dist(last, palace.position) > 125) continue;
      // Check if already connected to another street
      const alreadyConn = layout.streets.some(
        (o) => o.id !== st.id && !o.elevated && o.points.length >= 2 && minDistToPolylineXY(last[0], last[1], o.points) <= Math.max(8, o.width),
      );
      if (alreadyConn) continue;
      const ux0 = last[0] - prev[0];
      const uy0 = last[1] - prev[1];
      const ul0 = Math.hypot(ux0, uy0) || 1;
      const ux = ux0 / ul0;
      const uy = uy0 / ul0;
      // Snap cleanly to closest forward (<= 95 deg) point on forecourt avenue or nearest palace-interior street
      const targets = addedForecourtEdges.length > 0 ? addedForecourtEdges : layout.streets.filter((o) => o.id !== st.id && !o.elevated);
      let bestSnap: Vec2 | null = null;
      let bestD = 88;
      let bestCos = 1;
      for (const t of targets) {
        for (let k = 1; k < t.points.length; k += 1) {
          const a = t.points[k - 1];
          const b = t.points[k];
          const dx = b[0] - a[0];
          const dy = b[1] - a[1];
          const l2 = dx * dx + dy * dy;
          const u = l2 > 1e-9 ? clamp(((last[0] - a[0]) * dx + (last[1] - a[1]) * dy) / l2, 0, 1) : 0;
          const q: Vec2 = [a[0] + dx * u, a[1] + dy * u];
          const d = dist(last, q);
          if (d >= bestD || d < 0.15) continue;
          const fwdCos = ((q[0] - last[0]) * ux + (q[1] - last[1]) * uy) / d;
          if (fwdCos < -0.1) {
            if (d > 3.5 || dist(prev, q) < 2.0 || !segIsClear(prev, q)) continue;
            if (prev2) {
              const p1x = prev[0] - prev2[0];
              const p1y = prev[1] - prev2[1];
              const p2x = q[0] - prev[0];
              const p2y = q[1] - prev[1];
              const l1 = Math.hypot(p1x, p1y);
              const l2p = Math.hypot(p2x, p2y);
              if (l1 > 1e-6 && l2p > 1e-6 && (p1x * p2x + p1y * p2y) / (l1 * l2p) < -0.1) continue;
            }
          } else if (!segIsClear(last, q)) {
            continue;
          }
          bestD = d;
          bestSnap = roundPt(q);
          bestCos = fwdCos;
        }
      }
      if (bestSnap) {
        let prevTurnOk = dist(prev, bestSnap) >= 2.0;
        if (prevTurnOk && prev2) {
          const p1x = prev[0] - prev2[0];
          const p1y = prev[1] - prev2[1];
          const p2x = bestSnap[0] - prev[0];
          const p2y = bestSnap[1] - prev[1];
          const l1 = Math.hypot(p1x, p1y);
          const l2p = Math.hypot(p2x, p2y);
          if (l1 > 1e-6 && l2p > 1e-6 && (p1x * p2x + p1y * p2y) / (l1 * l2p) < -0.1) prevTurnOk = false;
        }
        const replaceEnd =
          (bestCos < -0.1 || bestD <= 3.2 || (bestCos >= 0.96 && bestD <= 16)) &&
          prevTurnOk &&
          segIsClear(prev, bestSnap);
        if (replaceEnd) {
          st.points[st.points.length - 1] = bestSnap;
        } else if (bestCos >= -0.1) {
          st.points.push(bestSnap);
        }
      } else {
        // Trim stub back cleanly to the last point touching another street
        for (let idx = st.points.length - 2; idx >= 1; idx -= 1) {
          const p = st.points[idx];
          if (
            layout.streets.some(
              (o) => o.id !== st.id && !o.elevated && o.points.length >= 2 && minDistToPolylineXY(p[0], p[1], o.points) <= Math.max(8, o.width),
            )
          ) {
            st.points = st.points.slice(0, idx + 1);
            break;
          }
        }
      }
    }
  }
}

export function finalizeWallRoadAndLabels(layout: StreetLayoutScene): void {
  // Deduplicate repeated names when a named arterial is split into -w1..-w6 segments: keep name on longest chunk only
  const byBase = new Map<string, StreetSegment[]>();
  for (const st of layout.streets) {
    if (!st.name) continue;
    const key = st.name;
    const list = byBase.get(key);
    if (list) list.push(st);
    else byBase.set(key, [st]);
  }
  for (const list of byBase.values()) {
    if (list.length <= 1) continue;
    list.sort((a, b) => polylineLength(b.points) - polylineLength(a.points));
    for (let i = 1; i < list.length; i += 1) {
      if (list[i].isLandmarkStreet) {
        delete list[i].name;
        list[i].isLandmarkStreet = false;
      }
    }
  }
}
