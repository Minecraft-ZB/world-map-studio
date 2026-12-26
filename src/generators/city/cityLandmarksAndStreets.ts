/**
 * World Map Studio — City Arterials, Landmarks, Named Streets, Wall Contract & Ecology
 * (`src/generators/city/cityLandmarksAndStreets.ts`)
 */

import type { BoundaryAnchor } from '../../schema/atlas';
import type {
  CityLandmarkCategory,
  CityLandmarkRingHint,
  CityLandmarkSize,
  CityLandmarkSpec,
  CityNamedStreetSpec,
  CityTierSpec,
  CityUrbanZoneArchetype,
  RenderedCityLandmark,
  StreetBlockZone,
  StreetBuildingFootprint,
  StreetLayoutScene,
  StreetMarketStall,
  StreetSegment,
  StreetTreeDot,
  StreetWallGate,
  StreetWallRing,
} from '../../schema/engine-contract';
import { DEFAULT_COORDINATE_HEIGHT, DEFAULT_COORDINATE_WIDTH, type SettlementEntity, type Vec2 } from '../../schema/types';
import {
  chaikinSmoothOpen,
  clamp,
  computeBBox,
  dist,
  ensurePositiveWinding,
  polygonCentroid,
} from '../../engine/geometry';
import type { Prng } from '../../engine/prng';
import { CITY_LANDMARK_CATEGORY_META } from '../cityBlueprintParser';
import {
  EMPTY_POLY,
  FlatSpatialGrid,
  bboxGap4,
  bboxOfPts,
  bboxOfSeg,
  bboxOutsidePolyBands,
  buildPolyCache,
  closeRing,
  computeMonumentalOverlookDisks,
  insetConvexPolyFast,
  insetPolygonByHalfPlanes,
  longestEdgeAngle,
  mToUClamped,
  makeFlatPolyCache,
  makeRectPoly,
  minDistToOpenRing,
  minDistToPolylineXY,
  openRingWithinDist,
  pointInAnyWater,
  pointInAnyWaterMargin,
  pointInOpenPolyXY,
  pointInPolyCache,
  pointNearWallBuffer,
  pointToPolyDistance,
  pointToSegDistSq,
  polyCacheMinDist,
  polyCacheSegCloserThan,
  polyCacheWithinDist,
  polyPolyCloserThan,
  polyPolylineCloserThan,
  polySegCloserThan,
  polylineLength,
  polylineWithinDist,
  properCrossPoint,
  r2,
  roundPt,
  samplePolylineAtT,
  segSegDistSqXY,
  signedArea,
  stripClosingDuplicate,
  type BBox4,
  type BuildingCtx,
  type PolyCache,
  type WallSegCache,
} from '../buildingSynthesizer';
import { LANDMARK_COLOR_BY_CATEGORY, MARKET_AWNING_COLORS, type ResolvedCityConfig } from './cityConfigAndPalettes';
import {
  closestPointOnSeg,
  densifyLineAroundPointsMulti,
  estimateRibbonHalfWidths,
  segIntersectParams,
  segSegClosestPair,
  splitPolylineByPredicate,
} from './cityGeometry';
import {
  buildCurvedArterial,
  computeImperialEwAxisY,
  computeOutwardNormalAngle,
  ensureZeroBareWaterCrossings,
  gateNormals,
  truncatePolylineAtQuayOrWater,
  type WaterBuildResult,
} from './cityHydrologyAndWalls';
import type { UrbanTensorField } from './cityRoadGraph';
import type { CityZonePlan } from './cityZoneAndBspPlanner';

export function buildArterialsAndExternalRoads(
  width: number,
  height: number,
  coreCenter: Vec2,
  config: ResolvedCityConfig,
  water: WaterBuildResult,
  walls: readonly StreetWallRing[],
  anchors: readonly BoundaryAnchor[],
  rng: Prng,
  tensorField?: UrbanTensorField,
): StreetSegment[] {
  const streets: StreetSegment[] = [];
  const mpu = config.metersPerUnit;
  const orthogonal = config.morphology === 'imperial_grid';
  const STUB = 16;

  // 1. Continuous waterfront / riverbank quay streets (trim branch-canal quays strictly inside outerWall so 0 stub pokes into farmland!)
  const outerForQuay = walls[0] ? buildPolyCache(stripClosingDuplicate(walls[0].outerRing)) : null;
  for (const qs of water.quayStreets) {
    if (outerForQuay && (qs.id.startsWith('st-canal-quay-b') || qs.id.startsWith('st-canal-quay-side-'))) {
      const insideRuns = splitPolylineByPredicate(
        qs.points,
        (x, y) => pointInPolyCache(x, y, outerForQuay) && minDistToOpenRing(x, y, outerForQuay.open) >= 6.5,
        2.0,
      );
      insideRuns.forEach((run, ri) => {
        if (polylineLength(run) < 14) return;
        streets.push({ ...qs, id: ri === 0 ? qs.id : `${qs.id}-in${ri}`, points: run });
      });
    } else {
      streets.push(qs);
    }
  }

  // 2. Crisp bridge approach arterials (flush on quay centerlines, 0 stub overshoot!)
  for (let i = 0; i < water.bridgeSpecs.length; i += 1) {
    const bs = water.bridgeSpecs[i];
    streets.push({
      id: `st-bridge-${bs.waterId}-${i}`,
      kind: 'arterial',
      points: [bs.a, bs.spec.position, bs.b],
      width: bs.spec.width,
    });
  }

  // Pre-build staggered hillside/terrace T/Y spine for crescent_harbor (ZERO circular roundabout, ZERO 5+ ray star hub!)
  let harborHubW: Vec2 | null = null;
  let harborHubE: Vec2 | null = null;
  let harborMidW: Vec2 | null = null;
  let harborMidE: Vec2 | null = null;
  if (water.harborPoly && water.harborCoastline) {
    const spineY = clamp(coreCenter[1] - 12, height * 0.24, height * 0.50);
    harborHubW = roundPt([coreCenter[0] - 88, spineY + 6]);
    harborHubE = roundPt([coreCenter[0] + 88, spineY - 4]);
    harborMidW = roundPt([coreCenter[0] - 24, spineY - 2]);
    harborMidE = roundPt([coreCenter[0] + 24, spineY - 3]);
    const spinePts = chaikinSmoothOpen([harborHubW, harborMidW, harborMidE, harborHubE], 1).map(roundPt);
    if (!spinePts.some((p) => pointInAnyWater(p[0], p[1], water.waterCaches, 12))) {
      streets.push({
        id: 'st-harbor-terrace-spine',
        kind: 'arterial',
        points: spinePts,
        width: r2(mToUClamped(21.0, mpu, 4.0, 7.2)),
      });
    }
  }

  const outerWall = walls[0];
  if (outerWall) {
    const ringCenter = polygonCentroid(stripClosingDuplicate(outerWall.outerRing));
    const innerHub = walls.length >= 2 ? polygonCentroid(stripClosingDuplicate(walls[walls.length - 1].outerRing)) : coreCenter;

    // Staggered polygonal forecourt junction targets around innerHub (breaks 5+ ray CAD star hubs WITHOUT any circle!)
    const forecourtNodes: Vec2[] = [
      roundPt([innerHub[0] - 54, innerHub[1] + 28]), // SW corner of forecourt
      roundPt([innerHub[0] + 54, innerHub[1] + 28]), // SE corner of forecourt
      roundPt([innerHub[0] - 46, innerHub[1] - 42]), // NW approach
      roundPt([innerHub[0] + 46, innerHub[1] - 42]), // NE approach
    ];
    const nodeHits = new Array<number>(forecourtNodes.length).fill(0);

    let impEwAxisY = r2(coreCenter[1]);
    if (orthogonal) {
      const openOuter = stripClosingDuplicate(outerWall.outerRing);
      const bb = computeBBox(openOuter);
      impEwAxisY = computeImperialEwAxisY(coreCenter[1], (bb[3] - bb[1]) * 0.5);
      // Terminate flush AT the outer wall gates (zero protruding round cap stub past the east moat bridge!)
      const ext = 0;
      streets.push(
        {
          id: 'st-imp-axis-ns',
          kind: 'arterial',
          points: [
            [r2(coreCenter[0]), r2(bb[1] - ext)],
            [r2(coreCenter[0]), r2(bb[3] + ext)],
          ],
          width: r2(mToUClamped(23.0, mpu, 4.4, 8.0)),
        },
        {
          id: 'st-imp-axis-ew',
          kind: 'arterial',
          points: [
            [r2(bb[0] - ext), impEwAxisY],
            [r2(bb[2] + ext), impEwAxisY],
          ],
          width: r2(mToUClamped(21.5, mpu, 4.1, 7.5)),
        },
      );
    }

    for (const gate of outerWall.gates) {
      const { out, inn } = gateNormals(gate, ringCenter, orthogonal);
      const gPt = roundPt(gate.position);
      const matchedAnchor = gate.anchorId ? anchors.find((a) => a.id === gate.anchorId) : undefined;

      // External road / rail: straight perpendicular stub out of the gate, then toward the edge
      const stubOut: Vec2 = roundPt([gPt[0] + out[0] * STUB, gPt[1] + out[1] * STUB]);
      let extTarget: Vec2;
      const anchorTarget = (a: BoundaryAnchor): Vec2 =>
        Array.isArray(a.position) && a.position.length === 2
          ? [clamp(a.position[0], 0, width), clamp(a.position[1], 0, height)]
          : [
              a.edge === 'west' ? 0 : a.edge === 'east' ? width : clamp(a.edgeOffset * width, 0, width),
              a.edge === 'north' ? 0 : a.edge === 'south' ? height : clamp(a.edgeOffset * height, 0, height),
            ];
      if (matchedAnchor) {
        extTarget = anchorTarget(matchedAnchor);
      } else if (orthogonal) {
        extTarget = out[0] !== 0 ? [out[0] < 0 ? 0 : width, gPt[1]] : [gPt[0], out[1] < 0 ? 0 : height];
      } else {
        // Project non-anchor country road smoothly all the way to the map border
        let rayT = Infinity;
        if (out[0] > 1e-4) rayT = Math.min(rayT, (width - gPt[0]) / out[0]);
        else if (out[0] < -1e-4) rayT = Math.min(rayT, -gPt[0] / out[0]);
        if (out[1] > 1e-4) rayT = Math.min(rayT, (height - gPt[1]) / out[1]);
        else if (out[1] < -1e-4) rayT = Math.min(rayT, -gPt[1] / out[1]);
        const span = Number.isFinite(rayT) ? Math.max(220, rayT) : 220;
        extTarget = [
          clamp(gPt[0] + out[0] * span, 0, width),
          clamp(gPt[1] + out[1] * span, 0, height),
        ];
      }
      if (gate.kind === 'rail_gate') {
        // Ensure external railway exits cleanly outward from the wall without ever slicing across a wall lobe or corner bastion!
        let railWaypoints: Vec2[] = [gPt, stubOut, extTarget];
        if (outerForQuay) {
          const hitsWallBack = (a: Vec2, b: Vec2): boolean => {
            const steps = Math.max(6, Math.ceil(dist(a, b) / 6));
            for (let s = 1; s < steps; s += 1) {
              const t = s / steps;
              const px = a[0] + (b[0] - a[0]) * t;
              const py = a[1] + (b[1] - a[1]) * t;
              if (pointInPolyCache(px, py, outerForQuay) || minDistToOpenRing(px, py, outerForQuay.open) < 9.5) {
                return true;
              }
            }
            return false;
          };
          if (hitsWallBack(stubOut, extTarget)) {
            const farOut: Vec2 = roundPt([
              clamp(gPt[0] + out[0] * 78, 4, width - 4),
              clamp(gPt[1] + out[1] * 78, 4, height - 4),
            ]);
            railWaypoints = [gPt, stubOut, farOut, extTarget];
          }
        }
        const smoothRailWaypoints = (pts: readonly Vec2[], minFilletR = 26): Vec2[] => {
          if (pts.length <= 2) return pts.map(roundPt);
          const outPts: Vec2[] = [roundPt(pts[0])];
          for (let i = 1; i < pts.length - 1; i += 1) {
            const pPrev = pts[i - 1];
            const pCur = pts[i];
            const pNext = pts[i + 1];
            const l1 = dist(pPrev, pCur);
            const l2 = dist(pCur, pNext);
            const trim = Math.min(minFilletR, l1 * 0.38, l2 * 0.38);
            if (trim < 4) {
              outPts.push(roundPt(pCur));
              continue;
            }
            const a: Vec2 = [
              pCur[0] + ((pPrev[0] - pCur[0]) / l1) * trim,
              pCur[1] + ((pPrev[1] - pCur[1]) / l1) * trim,
            ];
            const b: Vec2 = [
              pCur[0] + ((pNext[0] - pCur[0]) / l2) * trim,
              pCur[1] + ((pNext[1] - pCur[1]) / l2) * trim,
            ];
            // Quadratic Bezier arc between a and b using corner pCur as control point (smooth minimum turn radius)
            const steps = 6;
            for (let s = 0; s <= steps; s += 1) {
              const t = s / steps;
              const u = 1 - t;
              outPts.push(
                roundPt([
                  u * u * a[0] + 2 * u * t * pCur[0] + t * t * b[0],
                  u * u * a[1] + 2 * u * t * pCur[1] + t * t * b[1],
                ]),
              );
            }
          }
          outPts.push(roundPt(pts[pts.length - 1]));
          return outPts;
        };
        const railPts = smoothRailWaypoints(railWaypoints, 28);
        streets.push({ id: `st-rail-ext-${gate.id}`, kind: 'rail', points: railPts, width: 4.5 });
        if (water.waterCaches.length > 0) {
          for (let segIdx = 1; segIdx < railPts.length; segIdx += 1) {
            const r0 = railPts[segIdx - 1];
            const r1 = railPts[segIdx];
            const rdx = r1[0] - r0[0];
            const rdy = r1[1] - r0[1];
            const segDist = Math.hypot(rdx, rdy);
            if (segDist < 1) continue;
            const steps = Math.max(8, Math.ceil(segDist / 3));
            const rAngle = Math.atan2(rdy, rdx);
            for (let wi = 0; wi < water.waterFeatures.length; wi += 1) {
              const wf = water.waterFeatures[wi];
              if (wf.kind === 'harbor') continue;
              const wc = water.waterCaches[wi];
              let firstWet: Vec2 | null = null;
              let lastWet: Vec2 | null = null;
              const flushBridge = (): void => {
                if (!firstWet || !lastWet) return;
                wf.bridges = wf.bridges ?? [];
                wf.bridges.push({
                  position: [r2((firstWet[0] + lastWet[0]) * 0.5), r2((firstWet[1] + lastWet[1]) * 0.5)],
                  angle: r2(rAngle),
                  width: 7.4,
                  length: r2(Math.max(28, dist(firstWet, lastWet) + 20)),
                });
                firstWet = null;
                lastWet = null;
              };
              for (let s = 0; s <= steps; s += 1) {
                const t = s / steps;
                const px = r0[0] + rdx * t;
                const py = r0[1] + rdy * t;
                if (pointInPolyCache(px, py, wc)) {
                  if (!firstWet) firstWet = [px, py];
                  lastWet = [px, py];
                } else {
                  flushBridge();
                }
              }
              flushBridge();
            }
          }
        }
      } else {
        const rawExt: Vec2[] = [
          gPt,
          ...buildCurvedArterial(stubOut, extTarget, orthogonal, orthogonal ? 0 : rng.range(10, 24), rng, tensorField),
        ];
        const extW = matchedAnchor
          ? r2(mToUClamped(20.0, mpu, 3.8, 6.8))
          : r2(mToUClamped(12.0, mpu, 2.4, 4.2));
        // Auto-bridge ordinary external roads crossing rivers cleanly inland (skip canals/harbors, excessive spans > 110u, or border-clipped abutments)
        let autoBridged = false;
        if (water.waterCaches.length > 0 && water.waterFeatures.some((wf) => wf.kind === 'river')) {
          const hitNonRiverWater = (() => {
            for (let wi = 0; wi < water.waterFeatures.length; wi += 1) {
              if (water.waterFeatures[wi].kind === 'river') continue;
              const wc = water.waterCaches[wi];
              for (let si = 1; si < rawExt.length; si += 1) {
                if (polyCacheSegCloserThan(wc, rawExt[si - 1][0], rawExt[si - 1][1], rawExt[si][0], rawExt[si][1], 1)) {
                  return true;
                }
              }
            }
            return false;
          })();
          if (!hitNonRiverWater) {
            const addedBridges: Array<{ wi: number; pos: Vec2; ang: number; len: number }> = [];
            let spanOk = true;
            const abutMargin = 12;
            const checkBridgeAbutments = (
              mid: Vec2,
              ang: number,
              len: number,
              wc: ReturnType<typeof buildPolyCache>,
            ): boolean => {
              const half = len * 0.5;
              const ux = Math.cos(ang);
              const uy = Math.sin(ang);
              const ax1 = mid[0] - ux * half;
              const ay1 = mid[1] - uy * half;
              const ax2 = mid[0] + ux * half;
              const ay2 = mid[1] + uy * half;
              return (
                ax1 >= abutMargin &&
                ax1 <= width - abutMargin &&
                ay1 >= abutMargin &&
                ay1 <= height - abutMargin &&
                ax2 >= abutMargin &&
                ax2 <= width - abutMargin &&
                ay2 >= abutMargin &&
                ay2 <= height - abutMargin &&
                !pointInPolyCache(ax1, ay1, wc) &&
                !pointInPolyCache(ax2, ay2, wc)
              );
            };
            for (let wi = 0; wi < water.waterFeatures.length && spanOk; wi += 1) {
              const wf = water.waterFeatures[wi];
              if (wf.kind !== 'river') continue;
              const wc = water.waterCaches[wi];
              let firstWet: Vec2 | null = null;
              let lastWet: Vec2 | null = null;
              for (let si = 1; si < rawExt.length && spanOk; si += 1) {
                const r0 = rawExt[si - 1];
                const r1 = rawExt[si];
                const rdx = r1[0] - r0[0];
                const rdy = r1[1] - r0[1];
                const segDist = Math.hypot(rdx, rdy);
                if (segDist < 1) continue;
                const steps = Math.max(8, Math.ceil(segDist / 3));
                const rAngle = Math.atan2(rdy, rdx);
                for (let s = 0; s <= steps; s += 1) {
                  const t = s / steps;
                  const px = r0[0] + rdx * t;
                  const py = r0[1] + rdy * t;
                  if (pointInPolyCache(px, py, wc)) {
                    if (!firstWet) firstWet = [px, py];
                    lastWet = [px, py];
                  } else if (firstWet && lastWet) {
                    const wetLen = dist(firstWet, lastWet);
                    const bLen = r2(Math.max(20, wetLen + 14));
                    const mid: Vec2 = [r2((firstWet[0] + lastWet[0]) * 0.5), r2((firstWet[1] + lastWet[1]) * 0.5)];
                    if (wetLen > 110 || !checkBridgeAbutments(mid, rAngle, bLen, wc)) {
                      spanOk = false;
                      break;
                    }
                    addedBridges.push({ wi, pos: mid, ang: r2(rAngle), len: bLen });
                    firstWet = null;
                    lastWet = null;
                  }
                }
              }
              if (spanOk && firstWet && lastWet) {
                const wetLen = dist(firstWet, lastWet);
                const lastP = rawExt[rawExt.length - 1];
                const prevP = rawExt[rawExt.length - 2];
                const rAngle = Math.atan2(lastP[1] - prevP[1], lastP[0] - prevP[0]);
                const bLen = r2(Math.max(20, wetLen + 14));
                const mid: Vec2 = [r2((firstWet[0] + lastWet[0]) * 0.5), r2((firstWet[1] + lastWet[1]) * 0.5)];
                if (wetLen > 110 || !checkBridgeAbutments(mid, rAngle, bLen, wc)) {
                  spanOk = false;
                } else {
                  addedBridges.push({ wi, pos: mid, ang: r2(rAngle), len: bLen });
                }
              }
            }
            if (spanOk && addedBridges.length > 0) {
              for (const ab of addedBridges) {
                const wf = water.waterFeatures[ab.wi];
                wf.bridges = wf.bridges ?? [];
                if (!wf.bridges.some((br) => dist(br.position, ab.pos) < 32)) {
                  wf.bridges.push({
                    position: ab.pos,
                    angle: ab.ang,
                    width: r2(extW + 1.4),
                    length: ab.len,
                  });
                }
              }
              streets.push({
                id: `st-ext-${gate.id}`,
                kind: matchedAnchor ? 'arterial' : 'dirt_path',
                points: rawExt.map(roundPt),
                width: extW,
              });
              autoBridged = true;
            }
          }
        }
        if (!autoBridged) {
          const truncExt =
            water.waterCaches.length > 0
              ? truncatePolylineAtQuayOrWater(rawExt, water.quayStreets, water.waterCaches, extW * 0.5 + 3.0)
              : { points: rawExt, hitQuay: false, hitWater: false };
          if (truncExt.points.length >= 2 && polylineLength(truncExt.points) >= 8) {
            streets.push({
              id: `st-ext-${gate.id}`,
              kind: matchedAnchor ? 'arterial' : 'dirt_path',
              points: truncExt.points,
              width: extW,
            });
          }
        }
      }

      // Inward arterial: perpendicular stub into the city, then curving toward the hub
      const stubIn: Vec2 = roundPt([gPt[0] + inn[0] * STUB, gPt[1] + inn[1] * STUB]);
      if (orthogonal) {
        // Strictly orthogonal: route off-axis anchor/rail gates straight to the perpendicular ceremonial axis (0 wall-elbow stubs!)
        const orthArtW = r2(mToUClamped(18.5, mpu, 3.6, 6.4));
        const isHoriz = inn[0] !== 0;
        if (isHoriz) {
          if (Math.abs(gPt[1] - impEwAxisY) < 34) continue; // served directly by st-imp-axis-ew (0 half-grid jog!)
          const endPt: Vec2 = [r2(coreCenter[0]), gPt[1]];
          if (dist(gPt, endPt) >= 20) {
            streets.push({
              id: `st-art-in-${gate.id}`,
              kind: 'arterial',
              points: [gPt, endPt],
              width: orthArtW,
            });
          }
        } else {
          if (Math.abs(gPt[0] - coreCenter[0]) < 34) continue; // served directly by st-imp-axis-ns
          const endPt: Vec2 = [gPt[0], impEwAxisY];
          if (dist(gPt, endPt) >= 20) {
            streets.push({
              id: `st-art-in-${gate.id}`,
              kind: 'arterial',
              points: [gPt, endPt],
              width: orthArtW,
            });
          }
        }
        continue;
      }

      // Route each inward arterial cleanly to a staggered T/Y junction or polygonal forecourt corner (0 circular roundabouts, 0 5+ ray star hubs!)
      let targetPt: Vec2;
      if (water.harborPoly && harborHubW && harborHubE && harborMidW && harborMidE) {
        if (gPt[0] < coreCenter[0] - 90) targetPt = harborHubW;
        else if (gPt[0] > coreCenter[0] + 90) targetPt = harborHubE;
        else targetPt = gPt[0] <= coreCenter[0] ? harborMidW : harborMidE;
      } else {
        let bestIdx = 0;
        let bestCost = Infinity;
        for (let ni = 0; ni < forecourtNodes.length; ni += 1) {
          const cost = dist(gPt, forecourtNodes[ni]) + nodeHits[ni] * 140;
          if (cost < bestCost) {
            bestCost = cost;
            bestIdx = ni;
          }
        }
        nodeHits[bestIdx] += 1;
        targetPt = forecourtNodes[bestIdx];
      }
      const artW = r2(mToUClamped(water.harborPoly ? 19.5 : 20.0, mpu, 3.8, 7.0));
      let rawInward: Vec2[] = [gPt, ...buildCurvedArterial(stubIn, targetPt, false, rng.range(10, 22), rng, tensorField)];
      if (water.waterCaches.length > 0) {
        // Strictly truncate AT first quay centerline or dry bank (>= halfW + 3u clear of water — ZERO overhanging stubs or bare water crossings!)
        const trunc = truncatePolylineAtQuayOrWater(
          rawInward,
          water.quayStreets,
          water.waterCaches,
          water.harborPoly ? 12 : artW * 0.5 + 3.0,
        );
        rawInward = trunc.points;
      }
      // On multi-ring walled cities, deflect DRY inward arterials cleanly away from inner/middle wall watergate towers
      // (>= 38u) AND extreme oblique crossings (< 30°) so enforceWallRoadContract opens crisp twin-tower gates
      // instead of chopping the avenue into disconnected flat-cut stubs!
      if (walls.length >= 2 && rawInward.length >= 2 && polylineLength(rawInward) >= 12) {
        let deflectPt: Vec2 | null = null;
        let deflectNormal: Vec2 | null = null;
        for (let wi = 1; wi < walls.length && !deflectPt; wi += 1) {
          const iw = walls[wi];
          const towers = iw.watergateTowers ?? [];
          const wLines =
            iw.segments && iw.segments.length > 0 ? iw.segments : [closeRing(stripClosingDuplicate(iw.outerRing))];
          const iwCenter = polygonCentroid(stripClosingDuplicate(iw.outerRing));
          for (let k = 1; k < rawInward.length && !deflectPt; k += 1) {
            const a = rawInward[k - 1];
            const b = rawInward[k];
            const rLen = Math.max(1e-4, dist(a, b));
            const rux = (b[0] - a[0]) / rLen;
            const ruy = (b[1] - a[1]) / rLen;
            for (const line of wLines) {
              for (let m = 1; m < line.length && !deflectPt; m += 1) {
                const wa = line[m - 1];
                const wb = line[m];
                const hit = properCrossPoint(a, b, wa, wb);
                if (!hit) continue;
                const nearTower = towers.some((t) => dist(t, hit) < 34);
                const wLen = Math.max(1e-4, dist(wa, wb));
                let wnx = -(wb[1] - wa[1]) / wLen;
                let wny = (wb[0] - wa[0]) / wLen;
                if ((hit[0] - iwCenter[0]) * wnx + (hit[1] - iwCenter[1]) * wny < 0) {
                  wnx = -wnx;
                  wny = -wny;
                }
                const oblique = Math.abs(rux * wnx + ruy * wny) < 0.52;
                if (!nearTower && !oblique) continue;
                if (!nearTower) {
                  deflectPt = roundPt(hit);
                  deflectNormal = [wnx, wny];
                  break;
                }
                let bestP: Vec2 | null = null;
                let bestN: Vec2 | null = null;
                let bestD = 220;
                for (const sl of wLines) {
                  for (let si = 1; si < sl.length; si += 1) {
                    const sa = sl[si - 1];
                    const sb = sl[si];
                    const segL = Math.max(1e-4, dist(sa, sb));
                    let snx = -(sb[1] - sa[1]) / segL;
                    let sny = (sb[0] - sa[0]) / segL;
                    const steps = Math.max(1, Math.ceil(segL / 6));
                    for (let st = 0; st <= steps; st += 1) {
                      const u = st / steps;
                      const cand: Vec2 = [sa[0] + (sb[0] - sa[0]) * u, sa[1] + (sb[1] - sa[1]) * u];
                      if (towers.some((t) => dist(t, cand) < 38)) continue;
                      if (iw.gates.some((g) => dist(g.position, cand) < 36)) continue;
                      if (pointInAnyWater(cand[0], cand[1], water.waterCaches, 12)) continue;
                      const d = dist(cand, hit);
                      if (d < bestD) {
                        if ((cand[0] - iwCenter[0]) * snx + (cand[1] - iwCenter[1]) * sny < 0) {
                          snx = -snx;
                          sny = -sny;
                        }
                        bestD = d;
                        bestP = roundPt(cand);
                        bestN = [snx, sny];
                      }
                    }
                  }
                }
                if (bestP && bestN) {
                  deflectPt = bestP;
                  deflectNormal = bestN;
                }
              }
            }
          }
        }
        if (deflectPt && deflectNormal) {
          const outStub: Vec2 = roundPt([deflectPt[0] + deflectNormal[0] * 14, deflectPt[1] + deflectNormal[1] * 14]);
          const inStub: Vec2 = roundPt([deflectPt[0] - deflectNormal[0] * 14, deflectPt[1] - deflectNormal[1] * 14]);
          if (
            !pointInAnyWater(outStub[0], outStub[1], water.waterCaches, 8) &&
            !pointInAnyWater(inStub[0], inStub[1], water.waterCaches, 8)
          ) {
            const endPt = rawInward[rawInward.length - 1];
            const leg1 = chaikinSmoothOpen([stubIn, outStub], 1).map(roundPt);
            const leg2 = chaikinSmoothOpen([inStub, endPt], 1).map(roundPt);
            const candidate: Vec2[] = [gPt, ...leg1, deflectPt, ...leg2];
            const reTrunc =
              water.waterCaches.length > 0
                ? truncatePolylineAtQuayOrWater(
                    candidate,
                    water.quayStreets,
                    water.waterCaches,
                    water.harborPoly ? 12 : artW * 0.5 + 3.0,
                  ).points
                : candidate;
            if (reTrunc.length >= 2 && polylineLength(reTrunc) >= 12) {
              rawInward = reTrunc;
            }
          }
        }
      }
      if (rawInward.length >= 2 && polylineLength(rawInward) >= 12) {
        streets.push({ id: `st-art-in-${gate.id}`, kind: 'arterial', points: rawInward, width: artW });
      }
    }
  } else {
    // Wall-less open cities & default harbors (wallRings === 0):
    // Build an outer ring distributor arc (`st-art-in-open-ring`) and route external boundary anchors
    // cleanly onto the ring (avoiding central 5-ray starbursts & < 40° scissor cuts!), using the
    // `st-art-in-open-*` prefix so BSP splits blocks along them & buildings front squarely onto them!
    const artW = r2(mToUClamped(19.0, mpu, 3.6, 6.6));
    const extW = r2(mToUClamped(14.0, mpu, 2.8, 4.8));
    const seaEdgeOpen: 'north' | 'south' | 'east' | 'west' | undefined = anchors.find(
      (a) => a.kind === 'sea_lane' || a.kind === 'coastline',
    )?.edge;
    const distRx = Math.min(width * 0.24, 210);
    const distRy = Math.min(height * 0.22, 165);
    const ringPts: Vec2[] = [];
    const ringSteps = 18;
    const startAng =
      seaEdgeOpen === 'north'
        ? Math.PI * 0.12
        : seaEdgeOpen === 'south'
          ? -Math.PI * 0.88
          : seaEdgeOpen === 'east'
            ? Math.PI * 0.62
            : seaEdgeOpen === 'west'
              ? -Math.PI * 0.38
              : 0;
    const spanAng = water.harborPoly ? Math.PI * 0.76 : Math.PI * 2;
    for (let i = 0; i <= ringSteps; i += 1) {
      if (!water.harborPoly && i === ringSteps) {
        ringPts.push(ringPts[0]);
        break;
      }
      const ang = startAng + (i / ringSteps) * spanAng;
      const px = clamp(coreCenter[0] + Math.cos(ang) * distRx, 20, width - 20);
      const py = clamp(coreCenter[1] + Math.sin(ang) * distRy, 20, height - 20);
      if (water.waterCaches.length > 0 && pointInAnyWater(px, py, water.waterCaches, 8)) continue;
      ringPts.push(roundPt([px, py]));
    }
    if (ringPts.length >= 3) {
      streets.push({
        id: 'st-art-in-open-ring',
        kind: 'arterial',
        points: ringPts,
        width: artW,
      });
    }
    const nearestOnRing = (pt: Vec2): Vec2 => {
      if (ringPts.length === 0) return coreCenter;
      let best = ringPts[0];
      let bestD = Infinity;
      for (const rp of ringPts) {
        const d = dist(rp, pt);
        if (d < bestD) {
          bestD = d;
          best = rp;
        }
      }
      return best;
    };
    const seenEdges = new Set<string>();
    for (const anchor of anchors) {
      if (anchor.kind === 'air_lane') continue;
      if (water.harborPoly && (anchor.kind === 'sea_lane' || anchor.kind === 'coastline')) continue;
      seenEdges.add(anchor.edge);
      const target: Vec2 =
        Array.isArray(anchor.position) && anchor.position.length === 2
          ? [clamp(anchor.position[0], 0, width), clamp(anchor.position[1], 0, height)]
          : [
              anchor.edge === 'west' ? 0 : anchor.edge === 'east' ? width : clamp(anchor.edgeOffset * width, 0, width),
              anchor.edge === 'north' ? 0 : anchor.edge === 'south' ? height : clamp(anchor.edgeOffset * height, 0, height),
            ];
      const hubPt = nearestOnRing(target);
      const raw = buildCurvedArterial(hubPt, target, false, rng.range(8, 18), rng, tensorField);
      const trunc =
        water.waterCaches.length > 0
          ? truncatePolylineAtQuayOrWater(raw, water.quayStreets, water.waterCaches, water.harborPoly ? 8 : extW * 0.5 + 3)
          : { points: raw, hitQuay: false, hitWater: false };
      if (trunc.points.length >= 2 && polylineLength(trunc.points) >= 12) {
        streets.push({
          id: `st-art-in-open-${anchor.id}`,
          kind: anchor.kind === 'railway' ? 'rail' : 'arterial',
          points: trunc.points,
          width: anchor.kind === 'railway' ? 4.5 : artW,
        });
      }
    }
    for (const edge of ['north', 'east', 'south', 'west'] as const) {
      if (seenEdges.has(edge)) continue;
      if (water.harborPoly && (seaEdgeOpen ? edge === seaEdgeOpen : edge === 'south')) continue;
      const edgePt: Vec2 =
        edge === 'north'
          ? [coreCenter[0], 0]
          : edge === 'south'
            ? [coreCenter[0], height]
            : edge === 'east'
              ? [width, coreCenter[1]]
              : [0, coreCenter[1]];
      const hubPt = nearestOnRing(edgePt);
      const raw = buildCurvedArterial(hubPt, edgePt, false, rng.range(6, 14), rng, tensorField);
      const trunc =
        water.waterCaches.length > 0
          ? truncatePolylineAtQuayOrWater(raw, water.quayStreets, water.waterCaches, 8)
          : { points: raw, hitQuay: false, hitWater: false };
      if (trunc.points.length >= 2 && polylineLength(trunc.points) >= 12) {
        streets.push({
          id: `st-art-in-open-${edge}`,
          kind: 'arterial',
          points: trunc.points,
          width: extW,
        });
      }
    }
    // Single clean interior cross-axis connecting distributor ring through coreCenter (no 5-way star!)
    if (ringPts.length >= 3) {
      const a0: Vec2 = roundPt([coreCenter[0] - distRx * 0.96, coreCenter[1]]);
      const a1: Vec2 = roundPt([coreCenter[0] + distRx * 0.96, coreCenter[1]]);
      const crossPts = water.waterCaches.length > 0
        ? truncatePolylineAtQuayOrWater([a0, coreCenter, a1], water.quayStreets, water.waterCaches, 6).points
        : [a0, coreCenter, a1];
      if (crossPts.length >= 2 && polylineLength(crossPts) >= 24) {
        streets.push({
          id: 'st-art-in-open-axis',
          kind: 'arterial',
          points: crossPts,
          width: artW,
        });
      }
    }
  }

  // Waterfront boulevards: staggered T/Y avenues connecting the harbor terrace spine smoothly down to the bay quay
  if (water.harborPoly && water.harborCoastline) {
    const seaEdgeHarbor: 'north' | 'south' | 'east' | 'west' =
      anchors.find((a) => a.kind === 'sea_lane' || a.kind === 'coastline')?.edge ?? 'south';
    const coast = water.harborCoastline;
    const hull = outerWall ? stripClosingDuplicate(outerWall.outerRing) : null;
    const hb = hull ? computeBBox(hull) : [0, 0, width, height];
    const fracs = outerWall ? [0.24, 0.52, 0.78] : [0.24, 0.42, 0.58, 0.76];
    const starts: Vec2[] =
      outerWall && harborHubW && harborMidE && harborHubE
        ? [harborHubW, harborMidE, harborHubE]
        : [];
    for (let fi = 0; fi < fracs.length; fi += 1) {
      const frac = fracs[fi];
      const isVertCoast = seaEdgeHarbor === 'east' || seaEdgeHarbor === 'west';
      const targetAxis = isVertCoast
        ? outerWall
          ? hb[1] + (hb[3] - hb[1]) * frac
          : height * frac
        : outerWall
          ? hb[0] + (hb[2] - hb[0]) * frac
          : width * frac;
      let idx = 0;
      let bestD = Infinity;
      for (let k = 0; k < coast.length; k += 1) {
        const ddx = Math.abs((isVertCoast ? coast[k][1] : coast[k][0]) - targetAxis);
        if (ddx < bestD) {
          bestD = ddx;
          idx = k;
        }
      }
      idx = clamp(idx, 2, coast.length - 3);
      const quayTarget: Vec2 =
        seaEdgeHarbor === 'north'
          ? [coast[idx][0], coast[idx][1] + 4.2]
          : seaEdgeHarbor === 'east'
            ? [coast[idx][0] - 4.2, coast[idx][1]]
            : seaEdgeHarbor === 'west'
              ? [coast[idx][0] + 4.2, coast[idx][1]]
              : [coast[idx][0], coast[idx][1] - 4.2];
      const fallbackStart: Vec2 =
        seaEdgeHarbor === 'north'
          ? [coreCenter[0] + (quayTarget[0] - coreCenter[0]) * 1.15, height]
          : seaEdgeHarbor === 'east'
            ? [0, coreCenter[1] + (quayTarget[1] - coreCenter[1]) * 1.15]
            : seaEdgeHarbor === 'west'
              ? [width, coreCenter[1] + (quayTarget[1] - coreCenter[1]) * 1.15]
              : [coreCenter[0] + (quayTarget[0] - coreCenter[0]) * 1.15, 0];
      const ringDistStreet = !outerWall ? streets.find((s) => s.id === 'st-art-in-open-ring') : undefined;
      let start: Vec2 = starts[fi] ?? fallbackStart;
      if (!outerWall && ringDistStreet && ringDistStreet.points.length >= 2) {
        let bestRp = ringDistStreet.points[0];
        let bestRd = Infinity;
        for (const rp of ringDistStreet.points) {
          const d = dist(rp, quayTarget);
          if (d < bestRd) {
            bestRd = d;
            bestRp = rp;
          }
        }
        start = bestRp;
      }
      const raw = buildCurvedArterial(start, quayTarget, false, rng.range(10, 22), rng, tensorField);
      const trunc = truncatePolylineAtQuayOrWater(raw, water.quayStreets, water.waterCaches, 4.0);
      if (trunc.points.length >= 2 && polylineLength(trunc.points) >= 12) {
        streets.push({
          id: `st-port-fan-${Math.round(frac * 100)}`,
          kind: 'arterial',
          points: trunc.points,
          width: r2(mToUClamped(19.0, mpu, 3.6, 6.6)),
        });
      }
    }
  }

  return streets;
}

/* -------------------------------------------------------------------------- */
/* 7. Step 4 — Dry-Ground Polygon + L1 Ward Cuts + Recursive Half-Plane BSP    */
/*             (100% ZERO Voronoi / ZERO floating grid tiles)                 */
/* -------------------------------------------------------------------------- */

export function cutStreetsAroundPolygon(layout: StreetLayoutScene, poly: readonly Vec2[], clearance: number): void {
  cutStreetsAroundPolygons(layout, [poly], clearance);
}

export function cutOneStreetAroundPolys(
  st: StreetSegment,
  pts: readonly Vec2[],
  sMinX: number,
  sMinY: number,
  sMaxX: number,
  sMaxY: number,
  need: number,
  need1: number,
  polys: ReadonlyArray<readonly Vec2[]>,
  pMinX: Float64Array,
  pMinY: Float64Array,
  pMaxX: Float64Array,
  pMaxY: Float64Array,
  out: StreetSegment[],
): void {
  let hitPolys: Array<readonly Vec2[]> | null = null;
  const pn = polys.length;
  for (let pi = 0; pi < pn; pi += 1) {
    if (sMaxX + need1 < pMinX[pi] || sMinX - need1 > pMaxX[pi] || sMaxY + need1 < pMinY[pi] || sMinY - need1 > pMaxY[pi]) continue;
    if (polyPolylineCloserThan(polys[pi], pts, need)) {
      if (!hitPolys) hitPolys = [polys[pi]];
      else hitPolys.push(polys[pi]);
    }
  }
  if (!hitPolys) {
    out.push(st);
    return;
  }
  const hits = hitPolys;
  const req = need + 0.35;
  const runs = splitPolylineByPredicate(
    pts,
    (x, y) => {
      for (let hi = 0; hi < hits.length; hi += 1) {
        const h = hits[hi];
        if (pointInOpenPolyXY(x, y, h) || openRingWithinDist(x, y, h, req)) return false;
      }
      return true;
    },
    1.0,
  );
  let k = 0;
  for (let ri = 0; ri < runs.length; ri += 1) {
    const run = runs[ri];
    if (polylineLength(run) < 6) continue;
    out.push({ ...st, id: k === 0 ? st.id : `${st.id}-c${k}`, points: run });
    k += 1;
  }
}

export function cutStreetsAroundPolygons(
  layout: StreetLayoutScene,
  polys: ReadonlyArray<readonly Vec2[]>,
  clearance: number,
): void {
  const pn = polys.length;
  if (pn === 0) return;
  const pMinX = new Float64Array(pn);
  const pMinY = new Float64Array(pn);
  const pMaxX = new Float64Array(pn);
  const pMaxY = new Float64Array(pn);
  let uMinX = Infinity;
  let uMinY = Infinity;
  let uMaxX = -Infinity;
  let uMaxY = -Infinity;
  for (let pi = 0; pi < pn; pi += 1) {
    const pb = bboxOfPts(polys[pi]);
    pMinX[pi] = pb.minX;
    pMinY[pi] = pb.minY;
    pMaxX[pi] = pb.maxX;
    pMaxY[pi] = pb.maxY;
    if (pb.minX < uMinX) uMinX = pb.minX;
    if (pb.minY < uMinY) uMinY = pb.minY;
    if (pb.maxX > uMaxX) uMaxX = pb.maxX;
    if (pb.maxY > uMaxY) uMaxY = pb.maxY;
  }
  const streets = layout.streets;
  const nSt = streets.length;
  const out: StreetSegment[] = [];
  for (let si = 0; si < nSt; si += 1) {
    const st = streets[si];
    const pts = st.points;
    const len = pts.length;
    if (st.elevated || len < 2) {
      out.push(st);
      continue;
    }
    const need = st.width * 0.5 + clearance;
    const need1 = need + 1;
    let sMinX: number;
    let sMaxX: number;
    let sMinY: number;
    let sMaxY: number;
    if (len === 2) {
      const a0 = pts[0][0];
      const a1 = pts[0][1];
      const b0 = pts[1][0];
      const b1 = pts[1][1];
      sMinX = a0 < b0 ? a0 : b0;
      sMaxX = a0 > b0 ? a0 : b0;
      sMinY = a1 < b1 ? a1 : b1;
      sMaxY = a1 > b1 ? a1 : b1;
    } else {
      sMinX = pts[0][0];
      sMaxX = sMinX;
      sMinY = pts[0][1];
      sMaxY = sMinY;
      for (let k = 1; k < len; k += 1) {
        const px = pts[k][0];
        const py = pts[k][1];
        if (px < sMinX) sMinX = px;
        else if (px > sMaxX) sMaxX = px;
        if (py < sMinY) sMinY = py;
        else if (py > sMaxY) sMaxY = py;
      }
    }
    if (sMaxX + need1 < uMinX || sMinX - need1 > uMaxX || sMaxY + need1 < uMinY || sMinY - need1 > uMaxY) {
      out.push(st);
      continue;
    }
    let mayHit = false;
    for (let pi = 0; pi < pn; pi += 1) {
      if (sMaxX + need1 >= pMinX[pi] && sMinX - need1 <= pMaxX[pi] && sMaxY + need1 >= pMinY[pi] && sMinY - need1 <= pMaxY[pi]) {
        mayHit = true;
        break;
      }
    }
    if (!mayHit) {
      out.push(st);
      continue;
    }
    cutOneStreetAroundPolys(st, pts, sMinX, sMinY, sMaxX, sMaxY, need, need1, polys, pMinX, pMinY, pMaxX, pMaxY, out);
  }
  layout.streets = out;
}

export function getLandmarkHalfSizes(size: CityLandmarkSize, mpu = 3.0): [number, number] {
  const isMega = mpu >= 4.5;
  switch (size) {
    case 'monumental':
      return isMega ? [33, 24] : [36, 26];
    case 'large':
      return isMega ? [20, 15] : [23, 17];
    case 'medium':
      return isMega ? [13.5, 10] : [16, 12];
    case 'small':
      return isMega ? [10, 7.5] : [11.5, 8.5];
  }
}

export function preferredZoneForLandmarkCategory(category: CityLandmarkCategory): CityUrbanZoneArchetype {
  switch (category) {
    case 'palace':
    case 'cathedral':
    case 'academy':
    case 'library':
      return 'royal_civic';
    case 'market':
    case 'inn':
    case 'tavern':
    case 'adventurer_guild':
      return 'commercial_bustling';
    case 'smith':
    case 'alchemy_guild':
    case 'harbor':
    case 'station':
      return 'workshop_harbor';
    case 'black_market':
      return 'slum_tenement';
    case 'custom':
      return 'noble_wealthy';
    case 'guardhouse':
    case 'hospital':
    default:
      return 'residential_middle';
  }
}

export function buildLandmarkFootprint(
  cx: number,
  cy: number,
  size: CityLandmarkSize,
  category: CityLandmarkCategory,
  angle: number,
  mpu = 3.0,
): { footprint: Vec2[]; courtyard?: Vec2[]; wings?: Vec2[][] } {
  const [hw, hh] = getLandmarkHalfSizes(size, mpu);
  const footprint = closeRing(ensurePositiveWinding(makeRectPoly(cx, cy, hw, hh, angle).map(roundPt)));
  const ca = Math.cos(angle);
  const sa = Math.sin(angle);
  const wingAt = (ox: number, oy: number, whw: number, whh: number): Vec2[] => {
    const wx = cx + ox * ca - oy * sa;
    const wy = cy + ox * sa + oy * ca;
    return closeRing(ensurePositiveWinding(makeRectPoly(wx, wy, whw, whh, angle).map(roundPt)));
  };

  if (category === 'palace') {
    const courtyard = closeRing(ensurePositiveWinding(makeRectPoly(cx, cy, hw * 0.44, hh * 0.46, angle).map(roundPt)));
    // H / Imperial flanking gallery wings
    const wings: Vec2[][] = [
      wingAt(-hw * 0.78, 0, hw * 0.28, hh * 0.96),
      wingAt(hw * 0.78, 0, hw * 0.28, hh * 0.96),
      wingAt(0, -hh * 0.62, hw * 0.72, hh * 0.26),
    ];
    return { footprint, courtyard, wings };
  }
  if (category === 'cathedral') {
    const courtyard = closeRing(ensurePositiveWinding(makeRectPoly(cx, cy, hw * 0.34, hh * 0.34, angle).map(roundPt)));
    // Latin cross transept + apse wing
    const wings: Vec2[][] = [
      wingAt(0, -hh * 0.14, hw * 1.18, hh * 0.30),
      wingAt(0, hh * 0.68, hw * 0.38, hh * 0.24),
    ];
    return { footprint, courtyard, wings };
  }
  if (category === 'academy' || category === 'library') {
    const courtyard = closeRing(ensurePositiveWinding(makeRectPoly(cx, cy, hw * 0.42, hh * 0.38, angle).map(roundPt)));
    // U-shaped cloister flanking a paved academic court
    const wings: Vec2[][] = [
      wingAt(-hw * 0.76, -hh * 0.06, hw * 0.26, hh * 0.92),
      wingAt(hw * 0.76, -hh * 0.06, hw * 0.26, hh * 0.92),
      wingAt(0, -hh * 0.72, hw * 0.88, hh * 0.26),
    ];
    return { footprint, courtyard, wings };
  }
  if (category === 'market') {
    // Pillared market hall + twin colonnade arcades
    const wings: Vec2[][] = [
      wingAt(-hw * 0.72, 0, hw * 0.22, hh * 0.88),
      wingAt(hw * 0.72, 0, hw * 0.22, hh * 0.88),
    ];
    return { footprint, wings };
  }
  if (
    category === 'tavern' ||
    category === 'inn' ||
    category === 'adventurer_guild' ||
    category === 'alchemy_guild'
  ) {
    // L-shaped corner main hall + rear stable / annex wing
    const wings: Vec2[][] = [
      wingAt(hw * 0.56, hh * 0.54, hw * 0.40, hh * 0.42),
    ];
    return { footprint, wings };
  }
  if (
    category === 'harbor' ||
    category === 'guardhouse' ||
    category === 'smith' ||
    category === 'hospital' ||
    category === 'station'
  ) {
    const wings: Vec2[][] = [
      wingAt(-hw * 0.62, 0, hw * 0.28, hh * 0.76),
    ];
    return { footprint, wings };
  }
  return { footprint };
}

export function lmZoneToCode(z: CityUrbanZoneArchetype): number {
  return z === 'royal_civic'
    ? 0
    : z === 'noble_wealthy'
      ? 1
      : z === 'commercial_bustling'
        ? 2
        : z === 'workshop_harbor'
          ? 3
          : z === 'slum_tenement'
            ? 4
            : 5;
}

export function lmParseDir(name: string): { north: boolean; south: boolean; east: boolean; west: boolean } {
  const hasN = /北|玄武/.test(name);
  const hasS = /南|朱雀/.test(name);
  const hasE = /东|青龙/.test(name);
  const hasW = /西|白虎/.test(name);
  return { north: hasN && !hasS, south: hasS && !hasN, east: hasE && !hasW, west: hasW && !hasE };
}

export function lmRingOf(
  x: number,
  y: number,
  wallCount: number,
  ringCaches: readonly PolyCache[],
  cityCx: number,
  cityCy: number,
  outerRad: number,
): CityLandmarkRingHint {
  if (wallCount === 3) {
    if (pointInPolyCache(x, y, ringCaches[2])) return 'palace';
    if (pointInPolyCache(x, y, ringCaches[1])) return 'inner';
    return 'outer';
  }
  if (wallCount === 2) return pointInPolyCache(x, y, ringCaches[1]) ? 'palace' : 'outer';
  const d = Math.hypot(x - cityCx, y - cityCy);
  return d < outerRad * 0.36 ? 'inner' : d < outerRad * 0.68 ? 'middle' : 'outer';
}

export interface LandmarkValidCtx {
  width: number;
  height: number;
  wallCount: number;
  clear: number;
  outerCache: PolyCache;
  candRole: readonly CityLandmarkRingHint[];
  placed: readonly RenderedCityLandmark[];
  placedPolys: ReadonlyArray<{ poly: Vec2[]; box: BBox4 }>;
  wallLines: ReadonlyArray<{ line: Vec2[]; half: number; box: BBox4 }>;
  waters: ReadonlyArray<{ open: Vec2[]; box: BBox4; cache: PolyCache }>;
  moats: ReadonlyArray<{
    outer: Vec2[];
    outerClosed: Vec2[];
    inner: Vec2[] | null;
    innerClosed: Vec2[] | null;
    box: BBox4;
    innerCx: number;
    innerCy: number;
    innerSafeRadSq: number;
  }>;
  roadSegs: ReadonlyArray<{ a: Vec2; b: Vec2; half: number; cuttable: boolean; box: BBox4 }>;
  roadSegGrid: FlatSpatialGrid<number>;
  roadSegVisit: Int32Array;
  roadSegStamp: number;
  fp4: [Vec2, Vec2, Vec2, Vec2];
  fpBox: BBox4;
  curDesiredRing: CityLandmarkRingHint | undefined;
  curIsPalace: boolean;
  curWx: number;
  curWy: number;
  curHx: number;
  curHy: number;
  curExtX: number;
  curExtY: number;
}

export function lmValidAt(
  v: LandmarkValidCtx,
  ci: number,
  x: number,
  y: number,
  strictRing: boolean,
  cutLevel: 0 | 1 | 2,
): boolean {
  const CLEAR = v.clear;
  if (strictRing && v.curDesiredRing && v.wallCount >= 2) {
    const r = v.candRole[ci];
    if (v.wallCount === 3) {
      if (r !== v.curDesiredRing && !(v.curDesiredRing === 'middle' && r !== 'palace')) return false;
    } else if (v.curDesiredRing === 'palace') {
      if (r !== 'palace') return false;
    } else if (v.curDesiredRing === 'outer') {
      if (r !== 'outer') return false;
    }
  }
  const minX = x - v.curExtX;
  const maxX = x + v.curExtX;
  const minY = y - v.curExtY;
  const maxY = y + v.curExtY;
  if (minX < 6 || minY < 6 || maxX > v.width - 6 || maxY > v.height - 6) return false;
  const p0x = x - v.curWx - v.curHx;
  const p0y = y - v.curWy - v.curHy;
  const p1x = x + v.curWx - v.curHx;
  const p1y = y + v.curWy - v.curHy;
  const p2x = x + v.curWx + v.curHx;
  const p2y = y + v.curWy + v.curHy;
  const p3x = x - v.curWx + v.curHx;
  const p3y = y - v.curWy + v.curHy;
  const outerCache = v.outerCache;
  if (
    !pointInPolyCache(p0x, p0y, outerCache) ||
    !pointInPolyCache(p1x, p1y, outerCache) ||
    !pointInPolyCache(p2x, p2y, outerCache) ||
    !pointInPolyCache(p3x, p3y, outerCache)
  ) {
    return false;
  }
  const fp4 = v.fp4;
  fp4[0][0] = p0x;
  fp4[0][1] = p0y;
  fp4[1][0] = p1x;
  fp4[1][1] = p1y;
  fp4[2][0] = p2x;
  fp4[2][1] = p2y;
  fp4[3][0] = p3x;
  fp4[3][1] = p3y;
  const fpBox = v.fpBox;
  fpBox.minX = minX;
  fpBox.maxX = maxX;
  fpBox.minY = minY;
  fpBox.maxY = maxY;
  const placedPolys = v.placedPolys;
  const firstIsPalace = v.placed.length > 0 && v.placed[0].category === 'palace' && !v.curIsPalace;
  for (let ppIdx = 0; ppIdx < placedPolys.length; ppIdx += 1) {
    const pp = placedPolys[ppIdx];
    const minGap = ppIdx === 0 && firstIsPalace ? 26 : 10;
    if (bboxGap4(fpBox, pp.box) >= minGap) continue;
    if (polyPolyCloserThan(fp4, pp.poly, minGap)) return false;
  }
  const wallLines = v.wallLines;
  for (let wi = 0; wi < wallLines.length; wi += 1) {
    const wl = wallLines[wi];
    const lim = wl.half + CLEAR;
    if (maxX + lim + 0.5 < wl.box.minX || minX - lim - 0.5 > wl.box.maxX || maxY + lim + 0.5 < wl.box.minY || minY - lim - 0.5 > wl.box.maxY) {
      continue;
    }
    if (polyPolylineCloserThan(fp4, wl.line, lim)) return false;
  }
  const waters = v.waters;
  for (let wi = 0; wi < waters.length; wi += 1) {
    const w = waters[wi];
    if (bboxOutsidePolyBands(minX, minY, maxX, maxY, CLEAR + 0.5, w.cache)) continue;
    if (pointInPolyCache(p0x, p0y, w.cache)) return false;
    if (
      polyCacheSegCloserThan(w.cache, p0x, p0y, p1x, p1y, CLEAR) ||
      polyCacheSegCloserThan(w.cache, p1x, p1y, p2x, p2y, CLEAR) ||
      polyCacheSegCloserThan(w.cache, p2x, p2y, p3x, p3y, CLEAR) ||
      polyCacheSegCloserThan(w.cache, p3x, p3y, p0x, p0y, CLEAR)
    ) {
      return false;
    }
    if (pointInOpenPolyXY(w.open[0][0], w.open[0][1], fp4)) return false;
  }
  const moats = v.moats;
  for (let mi = 0; mi < moats.length; mi += 1) {
    const m = moats[mi];
    if (maxX + CLEAR + 0.5 < m.box.minX || minX - CLEAR - 0.5 > m.box.maxX || maxY + CLEAR + 0.5 < m.box.minY || minY - CLEAR - 0.5 > m.box.maxY) {
      continue;
    }
    if (m.innerSafeRadSq > 0) {
      const dx0 = minX - m.innerCx;
      const dx1 = maxX - m.innerCx;
      const dy0 = minY - m.innerCy;
      const dy1 = maxY - m.innerCy;
      const maxDx = Math.abs(dx0) > Math.abs(dx1) ? dx0 : dx1;
      const maxDy = Math.abs(dy0) > Math.abs(dy1) ? dy0 : dy1;
      if (maxDx * maxDx + maxDy * maxDy < m.innerSafeRadSq) continue;
    }
    if (polyPolylineCloserThan(fp4, m.outerClosed, CLEAR)) return false;
    if (m.innerClosed && polyPolylineCloserThan(fp4, m.innerClosed, CLEAR)) return false;
    for (let k = 0; k < 4; k += 1) {
      const p = fp4[k];
      if (pointInOpenPolyXY(p[0], p[1], m.outer) && !(m.inner && pointInOpenPolyXY(p[0], p[1], m.inner))) return false;
    }
  }
  const roadSegs = v.roadSegs;
  if (roadSegs.length > 0) {
    v.roadSegStamp += 1;
    const curRS = v.roadSegStamp;
    const grid = v.roadSegGrid;
    const rgInv = grid.invCell;
    const rgCols = grid.cols;
    const rgMaxC = rgCols - 1;
    const rgMaxR = grid.rows - 1;
    const rgCells = grid.cells;
    const visit = v.roadSegVisit;
    const fx0 = minX * rgInv;
    const fx1 = maxX * rgInv;
    const fy0 = minY * rgInv;
    const fy1 = maxY * rgInv;
    const c0 = fx0 <= 0 ? 0 : fx0 >= rgMaxC ? rgMaxC : fx0 | 0;
    const c1 = fx1 <= 0 ? 0 : fx1 >= rgMaxC ? rgMaxC : fx1 | 0;
    const r0 = fy0 <= 0 ? 0 : fy0 >= rgMaxR ? rgMaxR : fy0 | 0;
    const r1 = fy1 <= 0 ? 0 : fy1 >= rgMaxR ? rgMaxR : fy1 | 0;
    for (let gr = r0; gr <= r1; gr += 1) {
      const off = gr * rgCols;
      for (let gc = c0; gc <= c1; gc += 1) {
        const bucket = rgCells[off + gc];
        if (!bucket) continue;
        for (let k = 0; k < bucket.length; k += 1) {
          const rIdx = bucket[k];
          if (visit[rIdx] === curRS) continue;
          visit[rIdx] = curRS;
          const rs = roadSegs[rIdx];
          if (rs.cuttable && (cutLevel >= 2 || (cutLevel >= 1 && v.curIsPalace))) continue;
          const lim = rs.half + CLEAR;
          if (maxX + lim + 0.5 < rs.box.minX || minX - lim - 0.5 > rs.box.maxX || maxY + lim + 0.5 < rs.box.minY || minY - lim - 0.5 > rs.box.maxY) {
            continue;
          }
          if (polySegCloserThan(fp4, rs.a[0], rs.a[1], rs.b[0], rs.b[1], lim)) return false;
        }
      }
    }
  }
  return true;
}

export const LM_RING_BONUS_LUT: readonly Int16Array[] = [
  new Int16Array([400, 120, -200, -200]),
  new Int16Array([150, 350, -120, -120]),
  new Int16Array([-100, 140, 300, 90]),
  new Int16Array([-220, -220, 140, 340]),
  new Int16Array([0, 0, 0, 0]),
];

export function lmScoreAllCandidates(
  nCand: number,
  candX: Float64Array,
  candY: Float64Array,
  candRoleCode: Uint8Array,
  candZoneCode: Uint8Array | null,
  candNearWall65: Uint8Array | null,
  candNearWall48: Uint8Array | null,
  candWaterD: Float64Array | null,
  scores: Float64Array,
  topKIdx: Int32Array,
  topKScore: Float64Array,
  ringBonus: Int16Array,
  prefZoneCode: number,
  royalPenalty: number,
  isPalace: boolean,
  isImpPalace: boolean,
  impEwThresh: number,
  palHubMul: number,
  hubX: number,
  hubY: number,
  hasDir: boolean,
  dirE: boolean,
  dirW: boolean,
  dirN: boolean,
  dirS: boolean,
  cxPlus: number,
  cxMinus: number,
  cyMinus: number,
  cyPlus: number,
  useWater: boolean,
  multiWater: boolean,
  rng: Prng,
): { topN: number; maxScore: number; bestScoreIdx: number } {
  const TOP_K = topKIdx.length;
  let topN = 0;
  let maxScore = -1e18;
  let bestScoreIdx = 0;
  const rb0 = ringBonus[0];
  const rb1 = ringBonus[1];
  const rb2 = ringBonus[2];
  const rb3 = ringBonus[3];
  for (let ci = 0; ci < nCand; ci += 1) {
    const x = candX[ci];
    const y = candY[ci];
    const rc = candRoleCode[ci];
    let score = rc === 0 ? rb0 : rc === 1 ? rb1 : rc === 2 ? rb2 : rb3;
    if (isPalace) {
      const dxH = x - hubX;
      const dyH = y - hubY;
      score += 420 - Math.sqrt(dxH * dxH + dyH * dyH) * palHubMul;
      if (isImpPalace) score += y <= impEwThresh ? 520 : -900;
      if (candNearWall65 && candNearWall65[ci]) score -= 500;
    }
    if (hasDir) {
      if (dirE) score += x > cxPlus ? 900 : -900;
      if (dirW) score += x < cxMinus ? 900 : -900;
      if (dirN) score += y < cyMinus ? 900 : -900;
      if (dirS) score += y > cyPlus ? 900 : -900;
    }
    if (candZoneCode) {
      const zc = candZoneCode[ci];
      if (zc === prefZoneCode) score += 260;
      else if (zc === 1) score += royalPenalty;
    }
    if (useWater) {
      const minWD = candWaterD![ci];
      score += minWD <= 50 ? 940 - Math.abs(minWD - 20) * 10 : -420 - minWD * 3;
      if (multiWater && candNearWall48 && candNearWall48[ci]) score -= 420;
    }
    if (topN === TOP_K && score + 24 <= topKScore[TOP_K - 1] && score < maxScore - 204) {
      scores[ci] = score;
      continue;
    }
    const s = score + (rng.next() * 48 - 24);
    scores[ci] = s;
    if (s > maxScore) {
      maxScore = s;
      bestScoreIdx = ci;
    }
    if (topN < TOP_K || s > topKScore[TOP_K - 1]) {
      let pos = topN < TOP_K ? topN : TOP_K - 1;
      if (topN < TOP_K) topN += 1;
      while (pos > 0 && topKScore[pos - 1] < s) {
        topKScore[pos] = topKScore[pos - 1];
        topKIdx[pos] = topKIdx[pos - 1];
        pos -= 1;
      }
      topKScore[pos] = s;
      topKIdx[pos] = ci;
    }
  }
  return { topN, maxScore, bestScoreIdx };
}

export function placeTierLandmarksAndClaimParcels(
  tier: CityTierSpec,
  landmarkSpecs: readonly CityLandmarkSpec[],
  layout: StreetLayoutScene,
  settlements: SettlementEntity[],
  width: number,
  height: number,
  rng: Prng,
  terraceRing: readonly Vec2[],
  ringRolesByBlockId: Map<string, CityLandmarkRingHint>,
  zonePlan: CityZonePlan | null = null,
): RenderedCityLandmark[] {
  if (landmarkSpecs.length === 0) return [];
  const CLEAR = 3.5;
  const mpu = layout.metersPerUnit ?? 3.0;
  const walls = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  const wallLines = walls.flatMap((w) =>
    (w.segments && w.segments.length > 0 ? w.segments : [closeRing(stripClosingDuplicate(w.outerRing))]).map((line) => ({
      line,
      half: w.thickness * 0.5,
      box: bboxOfPts(line),
    })),
  );
  const waters = layout.waterFeatures.map((wf) => {
    const cache = buildPolyCache(wf.polygon);
    return {
      open: cache.open,
      box: { minX: cache.minX, minY: cache.minY, maxX: cache.maxX, maxY: cache.maxY },
      cache,
    };
  });
  const moats = walls
    .filter((w) => w.hasMoat && w.moatOuterRing)
    .map((w) => {
      const outer = stripClosingDuplicate(w.moatOuterRing!);
      const inner = w.moatInnerRing ? stripClosingDuplicate(w.moatInnerRing) : null;
      let innerCx = 0;
      let innerCy = 0;
      let innerSafeRadSq = -1;
      if (inner && inner.length >= 3) {
        const ic = polygonCentroid(inner);
        innerCx = ic[0];
        innerCy = ic[1];
        if (pointInOpenPolyXY(innerCx, innerCy, inner)) {
          const minR = minDistToOpenRing(innerCx, innerCy, inner) - (CLEAR + 1.0);
          if (minR > 0) innerSafeRadSq = minR * minR;
        }
      }
      return {
        outer,
        outerClosed: [...outer, outer[0]],
        inner,
        innerClosed: inner ? [...inner, inner[0]] : null,
        box: bboxOfPts(outer),
        innerCx,
        innerCy,
        innerSafeRadSq,
      };
    });
  const roadSegs: Array<{ a: Vec2; b: Vec2; half: number; cuttable: boolean; box: BBox4 }> = [];
  const roadSegGrid = new FlatSpatialGrid<number>(width + 64, height + 64, 48);
  for (const st of layout.streets) {
    if (st.elevated || st.points.length < 2 || st.id.startsWith('st-sub-')) continue;
    const cuttable = st.id.startsWith('st-port-fan-');
    const half = st.width * 0.5;
    const pad = half + CLEAR + 1;
    for (let i = 1; i < st.points.length; i += 1) {
      const a = st.points[i - 1];
      const b = st.points[i];
      const box = bboxOfSeg(a, b);
      const rIdx = roadSegs.length;
      roadSegs.push({ a, b, half, cuttable, box });
      roadSegGrid.insert(box.minX - pad, box.minY - pad, box.maxX + pad, box.maxY + pad, rIdx);
    }
  }
  const outerOpen = stripClosingDuplicate(terraceRing);
  const outerCache = buildPolyCache(outerOpen);
  const ringCaches = walls.map((w) => buildPolyCache(w.outerRing));
  const hub: Vec2 =
    walls.length >= 2
      ? [ringCaches[ringCaches.length - 1].cx, ringCaches[ringCaches.length - 1].cy]
      : layout.coreCenter ?? [width * 0.5, height * 0.5];

  const sizeWeight: Record<CityLandmarkSize, number> = { monumental: 4, large: 3, medium: 2, small: 1 };
  const ordered = [...landmarkSpecs].sort((a, b) => {
    const pa = a.category === 'palace' ? 20 : a.category === 'harbor' ? 12 : 0;
    const pb = b.category === 'palace' ? 20 : b.category === 'harbor' ? 12 : 0;
    if (pa !== pb) return pb - pa;
    return sizeWeight[b.size ?? 'medium'] - sizeWeight[a.size ?? 'medium'];
  });

  // Candidate anchor points: block centroids (+ lattice on smaller cities), spatially deduplicated on megacities!
  const candPts: Vec2[] = [];
  const candBlkZone: Array<CityUrbanZoneArchetype | undefined> = [];
  const blkClaimCache: Array<{ blk: StreetBlockZone; open: Vec2[]; bb: BBox4; area: number; c: Vec2 }> = [];
  const thinCands = layout.blocks.length >= 1250;
  const thinInv = 1 / 24;
  const thinCols = thinCands ? Math.max(1, Math.ceil((outerCache.maxX - outerCache.minX) * thinInv) + 2) : 1;
  const thinRows = thinCands ? Math.max(1, Math.ceil((outerCache.maxY - outerCache.minY) * thinInv) + 2) : 1;
  const thinOcc = thinCands ? new Uint8Array(thinCols * thinRows) : null;
  const outerMinX = outerCache.minX;
  const outerMinY = outerCache.minY;
  for (let bi = 0; bi < layout.blocks.length; bi += 1) {
    const blk = layout.blocks[bi];
    if (blk.kind === 'farm') continue;
    const open = stripClosingDuplicate(blk.polygon);
    const on = open.length;
    if (on < 3) continue;
    let bMinX = open[0][0];
    let bMaxX = bMinX;
    let bMinY = open[0][1];
    let bMaxY = bMinY;
    let area2 = 0;
    let cxAcc = 0;
    let cyAcc = 0;
    let ax = open[on - 1][0];
    let ay = open[on - 1][1];
    for (let k = 0; k < on; k += 1) {
      const bx = open[k][0];
      const by = open[k][1];
      if (bx < bMinX) bMinX = bx;
      else if (bx > bMaxX) bMaxX = bx;
      if (by < bMinY) bMinY = by;
      else if (by > bMaxY) bMaxY = by;
      const cr = ax * by - bx * ay;
      area2 += cr;
      cxAcc += (ax + bx) * cr;
      cyAcc += (ay + by) * cr;
      ax = bx;
      ay = by;
    }
    const area = area2 < 0 ? -area2 * 0.5 : area2 * 0.5;
    const c: Vec2 =
      area2 > -1e-8 && area2 < 1e-8
        ? polygonCentroid(open)
        : [cxAcc / (3 * area2), cyAcc / (3 * area2)];
    blkClaimCache.push({ blk, open, bb: { minX: bMinX, minY: bMinY, maxX: bMaxX, maxY: bMaxY }, area, c });
    if (pointInPolyCache(c[0], c[1], outerCache)) {
      if (thinOcc) {
        const za = blk.zoneArchetype;
        const keepAlways = za === 'royal_civic' || za === 'noble_wealthy' || za === 'workshop_harbor';
        const tc = clamp(((c[0] - outerMinX) * thinInv) | 0, 0, thinCols - 1);
        const tr = clamp(((c[1] - outerMinY) * thinInv) | 0, 0, thinRows - 1);
        const slot = tr * thinCols + tc;
        if (!keepAlways && thinOcc[slot] === 1) continue;
        thinOcc[slot] = 1;
      }
      candPts.push(c);
      candBlkZone.push(blk.zoneArchetype);
    }
  }
  if (!thinCands || candPts.length < 650) {
    const latStep = candPts.length >= 600 ? 36 : 22;
    const latHalf = latStep * 0.5;
    for (let y = outerCache.minY + latHalf; y < outerCache.maxY; y += latStep) {
      for (let x = outerCache.minX + latHalf; x < outerCache.maxX; x += latStep) {
        if (pointInPolyCache(x, y, outerCache)) {
          candPts.push([x, y]);
          candBlkZone.push(undefined);
        }
      }
    }
  }
  const outerRad = Math.max(outerCache.maxX - outerCache.minX, outerCache.maxY - outerCache.minY) * 0.5;
  const cityCenterRef = layout.coreCenter ?? hub;
  const cityCx = cityCenterRef[0];
  const cityCy = cityCenterRef[1];
  const needsWaterDist = ordered.some((s) => s.category === 'harbor' || (s.category !== 'palace' && s.districtHint === 'waterfront'));
  const needsWall65 = ringCaches.length > 0 && ordered.some((s) => s.category === 'palace');
  const needsWall48 = ringCaches.length > 0 && waters.length >= 2 && needsWaterDist;
  const nCand = candPts.length;
  const candX = new Float64Array(nCand);
  const candY = new Float64Array(nCand);
  const candRole = new Array<CityLandmarkRingHint>(nCand);
  const candRoleCode = new Uint8Array(nCand);
  const candZoneCode = zonePlan ? new Uint8Array(nCand) : null;
  const candNearWall65 = needsWall65 ? new Uint8Array(nCand) : null;
  const candNearWall48 = needsWall48 ? new Uint8Array(nCand) : null;
  const candWaterD = needsWaterDist && waters.length > 0 ? new Float64Array(nCand) : null;
  const outerWallOpen = ringCaches.length > 0 ? ringCaches[0].open : null;
  const outerWallCx = ringCaches.length > 0 ? ringCaches[0].cx : 0;
  const outerWallCy = ringCaches.length > 0 ? ringCaches[0].cy : 0;
  const outerMinRad = outerWallOpen ? minDistToOpenRing(outerWallCx, outerWallCy, outerWallOpen) : 0;
  const safeWall65Sq = outerMinRad > 66 ? (outerMinRad - 66) * (outerMinRad - 66) : -1;
  const safeWall48Sq = outerMinRad > 49 ? (outerMinRad - 49) * (outerMinRad - 49) : -1;
  const wallCount = walls.length;
  for (let ci = 0; ci < nCand; ci += 1) {
    const px = candPts[ci][0];
    const py = candPts[ci][1];
    candX[ci] = px;
    candY[ci] = py;
    const r = lmRingOf(px, py, wallCount, ringCaches, cityCx, cityCy, outerRad);
    candRole[ci] = r;
    candRoleCode[ci] = r === 'palace' ? 0 : r === 'inner' ? 1 : r === 'middle' ? 2 : 3;
    if (candZoneCode && zonePlan) {
      candZoneCode[ci] = lmZoneToCode(candBlkZone[ci] ?? zonePlan.resolveZoneAt(px, py).archetype);
    }
    if (outerWallOpen && (candNearWall65 || candNearWall48)) {
      const dxC = px - outerWallCx;
      const dyC = py - outerWallCy;
      const dCSq = dxC * dxC + dyC * dyC;
      if (candNearWall65 && dCSq >= safeWall65Sq && polyCacheWithinDist(px, py, ringCaches[0], 65)) {
        candNearWall65[ci] = 1;
      }
      if (candNearWall48 && dCSq >= safeWall48Sq && polyCacheWithinDist(px, py, ringCaches[0], 48)) {
        candNearWall48[ci] = 1;
      }
    }
    if (candWaterD) {
      let minWD = Infinity;
      for (let wi = 0; wi < waters.length; wi += 1) {
        const w = waters[wi];
        const capD = minWD < 65 ? minWD : 65;
        if (bboxOutsidePolyBands(px, py, px, py, capD, w.cache)) {
          if (minWD > 65) {
            const dxB = px < w.box.minX ? w.box.minX - px : px > w.box.maxX ? px - w.box.maxX : 0;
            const dyB = py < w.box.minY ? w.box.minY - py : py > w.box.maxY ? py - w.box.maxY : 0;
            const est = Math.max(66, Math.sqrt(dxB * dxB + dyB * dyB));
            if (est < minWD) minWD = est;
          }
          continue;
        }
        const d = pointInPolyCache(px, py, w.cache) ? 0 : polyCacheMinDist(px, py, w.cache, capD);
        if (d < minWD) minWD = d;
      }
      candWaterD[ci] = minWD;
    }
  }

  const placed: RenderedCityLandmark[] = [];
  const placedPolys: Array<{ poly: Vec2[]; box: BBox4 }> = [];
  const placedFpOpens: Vec2[][] = [];
  const claimedBlockIds = new Set<string>();
  const scores = new Float64Array(candPts.length);
  const topKIdx = new Int32Array(32);
  const topKScore = new Float64Array(32);
  const validCtx: LandmarkValidCtx = {
    width,
    height,
    wallCount,
    clear: CLEAR,
    outerCache,
    candRole,
    placed,
    placedPolys,
    wallLines,
    waters,
    moats,
    roadSegs,
    roadSegGrid,
    roadSegVisit: new Int32Array(Math.max(1, roadSegs.length)),
    roadSegStamp: 0,
    fp4: [
      [0, 0],
      [0, 0],
      [0, 0],
      [0, 0],
    ],
    fpBox: { minX: 0, minY: 0, maxX: 0, maxY: 0 },
    curDesiredRing: undefined,
    curIsPalace: false,
    curWx: 0,
    curWy: 0,
    curHx: 0,
    curHy: 0,
    curExtX: 0,
    curExtY: 0,
  };

  for (let i = 0; i < ordered.length; i += 1) {
    const spec = ordered[i];
    const meta = CITY_LANDMARK_CATEGORY_META[spec.category];
    const size: CityLandmarkSize = spec.size ?? meta.defaultSize;
    const colors = LANDMARK_COLOR_BY_CATEGORY[spec.category] ?? LANDMARK_COLOR_BY_CATEGORY.custom;
    const [hw, hh] = getLandmarkHalfSizes(size, mpu);
    const desiredRing = spec.ringHint;
    const preferredZone = preferredZoneForLandmarkCategory(spec.category);
    const isPalace = spec.category === 'palace';
    const isWaterfront = !isPalace && (spec.category === 'harbor' || spec.districtHint === 'waterfront');
    const angle = layout.morphology === 'imperial_grid' ? 0 : rng.range(-0.12, 0.12);
    validCtx.curDesiredRing = desiredRing;
    validCtx.curIsPalace = isPalace;
    const csA = Math.cos(angle);
    const snA = Math.sin(angle);
    validCtx.curWx = csA * hw;
    validCtx.curWy = snA * hw;
    validCtx.curHx = -snA * hh;
    validCtx.curHy = csA * hh;
    validCtx.curExtX = Math.abs(validCtx.curWx) + Math.abs(validCtx.curHx);
    validCtx.curExtY = Math.abs(validCtx.curWy) + Math.abs(validCtx.curHy);
    const lmDir = lmParseDir(spec.name);

    const palHubMul = wallCount <= 1 ? 3.2 : 1.4;
    const isImpPalace = isPalace && layout.morphology === 'imperial_grid';
    const impEwThresh = isImpPalace
      ? computeImperialEwAxisY(cityCy, (outerCache.maxY - outerCache.minY) * 0.5) - hh - 10
      : 0;
    const ringBonusLut =
      LM_RING_BONUS_LUT[
        desiredRing === 'palace' ? 0 : desiredRing === 'inner' ? 1 : desiredRing === 'middle' ? 2 : desiredRing === 'outer' ? 3 : 4
      ];
    const royalPenalty = spec.category === 'black_market' ? -220 : spec.category === 'smith' ? -180 : 0;
    const { topN, maxScore, bestScoreIdx } = lmScoreAllCandidates(
      nCand,
      candX,
      candY,
      candRoleCode,
      candZoneCode,
      candNearWall65,
      candNearWall48,
      candWaterD,
      scores,
      topKIdx,
      topKScore,
      ringBonusLut,
      lmZoneToCode(preferredZone),
      royalPenalty,
      isPalace,
      isImpPalace,
      impEwThresh,
      palHubMul,
      hub[0],
      hub[1],
      lmDir.east || lmDir.west || lmDir.north || lmDir.south,
      lmDir.east,
      lmDir.west,
      lmDir.north,
      lmDir.south,
      cityCx + 18,
      cityCx - 18,
      cityCy - 18,
      cityCy + 18,
      isWaterfront && candWaterD !== null,
      waters.length >= 2,
      rng,
    );
    let bestPt: Vec2 | null = null;
    for (let k = 0; k < topN; k += 1) {
      const ci = topKIdx[k];
      if (lmValidAt(validCtx, ci, candX[ci], candY[ci], true, 1)) {
        bestPt = candPts[ci];
        break;
      }
    }
    if (!bestPt) {
      const topThreshold = maxScore - 180;
      const topIdx: number[] = [];
      for (let ci = 0; ci < nCand; ci += 1) {
        if (scores[ci] >= topThreshold) topIdx.push(ci);
      }
      topIdx.sort((a, b) => scores[b] - scores[a]);
      for (let k = topN; k < topIdx.length; k += 1) {
        const ci = topIdx[k];
        if (lmValidAt(validCtx, ci, candX[ci], candY[ci], true, 1)) {
          bestPt = candPts[ci];
          break;
        }
      }
      if (!bestPt) {
        const restIdx: number[] = [];
        for (let ci = 0; ci < nCand; ci += 1) {
          if (scores[ci] < topThreshold) restIdx.push(ci);
        }
        restIdx.sort((a, b) => scores[b] - scores[a]);
        const orderedIdx = topIdx.concat(restIdx);
        const passes: Array<[boolean, 0 | 1 | 2]> = [
          [true, 1],
          [false, 1],
          [true, 2],
          [false, 2],
        ];
        for (let pi = 0; pi < passes.length; pi += 1) {
          const [strict, cut] = passes[pi];
          const startK = pi === 0 ? topIdx.length : 0;
          for (let k = startK; k < orderedIdx.length && k < 6000; k += 1) {
            const ci = orderedIdx[k];
            if (lmValidAt(validCtx, ci, candX[ci], candY[ci], strict, cut)) {
              bestPt = candPts[ci];
              break;
            }
          }
          if (bestPt) break;
        }
      }
    }
    if (!bestPt) {
      // Try relaxed non-water/non-wall check across top candidates before falling back
      let safePt: Vec2 | null = null;
      for (let k = 0; k < Math.min(nCand, 500); k += 1) {
        const ci = k < topN ? topKIdx[k] : k;
        if (lmValidAt(validCtx, ci, candX[ci], candY[ci], false, 2)) {
          safePt = candPts[ci];
          break;
        }
      }
      bestPt = safePt ?? (nCand > 0 ? candPts[bestScoreIdx] : [outerCache.cx, outerCache.cy]);
    }

    const baseFpRes = buildLandmarkFootprint(bestPt[0], bestPt[1], size, spec.category, angle, mpu);
    const { footprint, courtyard } = baseFpRes;
    const wings: Vec2[][] = baseFpRes.wings ? baseFpRes.wings.slice() : [];
    // Upgrade eastern imperial_grid palace into a multi-hall Forbidden-City axial compound
    // (South Meridian Gate + Three Outer Halls + Inner Rear Palace + East/West Six Palaces & Corridors)
    if (layout.morphology === 'imperial_grid' && spec.category === 'palace') {
      const fBb = bboxOfPts(stripClosingDuplicate(footprint));
      const pCx = (fBb.minX + fBb.maxX) * 0.5;
      const pCy = (fBb.minY + fBb.maxY) * 0.5;
      const hw = (fBb.maxX - fBb.minX) * 0.5;
      const hh = (fBb.maxY - fBb.minY) * 0.5;
      const addHall = (ox: number, oy: number, rhw: number, rhh: number): void => {
        const ring = closeRing(ensurePositiveWinding(makeRectPoly(pCx + ox, pCy + oy, rhw, rhh, 0).map(roundPt)));
        const openH = stripClosingDuplicate(ring);
        if (
          !walls.some((w) => w.outerRing && minDistToOpenRing(pCx + ox, pCy + oy, stripClosingDuplicate(w.outerRing)) < Math.max(rhw, rhh) + 3) &&
          !waters.some((w) => pointInPolyCache(pCx + ox, pCy + oy, w.cache))
        ) {
          wings.push(ring);
          placedPolys.push({ poly: openH, box: bboxOfPts(openH) });
        }
      };
      // Central axis: Front ceremonial hall, Middle hall, Rear empress hall, South gatehouse
      addHall(0, -hh * 0.40, hw * 0.54, hh * 0.16);
      addHall(0, 0, hw * 0.46, hh * 0.14);
      addHall(0, hh * 0.38, hw * 0.50, hh * 0.15);
      addHall(0, hh * 0.86, hw * 0.62, hh * 0.12);
      // Symmetric East & West Six Palaces flanking pavilions
      addHall(-hw * 0.66, -hh * 0.36, hw * 0.18, hh * 0.22);
      addHall(hw * 0.66, -hh * 0.36, hw * 0.18, hh * 0.22);
      addHall(-hw * 0.66, hh * 0.36, hw * 0.18, hh * 0.22);
      addHall(hw * 0.66, hh * 0.36, hw * 0.18, hh * 0.22);
    }
    const fpOpen = stripClosingDuplicate(footprint);
    const fpBb = bboxOfPts(fpOpen);
    placedPolys.push({ poly: fpOpen, box: fpBb });

    // Claim ONLY parcels genuinely dominated by the landmark (>= 38% footprint coverage or tiny < 240u² core)
    // so neighboring 300-600u² trapezoid blocks keep their fillable urban fabric right up to the +3.5u clearance halo!
    const fpMinX4 = fpBb.minX - 4;
    const fpMaxX4 = fpBb.maxX + 4;
    const fpMinY4 = fpBb.minY - 4;
    const fpMaxY4 = fpBb.maxY + 4;
    for (let bci = 0; bci < blkClaimCache.length; bci += 1) {
      const bc = blkClaimCache[bci];
      const blkBb = bc.bb;
      if (blkBb.maxX < fpMinX4 || blkBb.minX > fpMaxX4 || blkBb.maxY < fpMinY4 || blkBb.minY > fpMaxY4) continue;
      const blk = bc.blk;
      if (claimedBlockIds.has(blk.id)) continue;
      const blkOpen = bc.open;
      const blkArea = bc.area;
      let insideSamples = 0;
      let hitSamples = 0;
      const gridN = 5;
      for (let iy = 0; iy < gridN; iy += 1) {
        const sy = blkBb.minY + ((iy + 0.5) / gridN) * (blkBb.maxY - blkBb.minY);
        for (let ix = 0; ix < gridN; ix += 1) {
          const sx = blkBb.minX + ((ix + 0.5) / gridN) * (blkBb.maxX - blkBb.minX);
          if (!pointInOpenPolyXY(sx, sy, blkOpen)) continue;
          insideSamples += 1;
          if (pointInOpenPolyXY(sx, sy, fpOpen)) hitSamples += 1;
        }
      }
      const coverFrac = insideSamples > 0 ? hitSamples / insideSamples : 0;
      const c = bc.c;
      const claimThreshold = blk.zoneArchetype === 'slum_tenement' ? 0.30 : 0.38;
      const dominated =
        coverFrac >= claimThreshold || (blkArea < 240 && pointInOpenPolyXY(c[0], c[1], fpOpen));
      if (dominated) {
        claimedBlockIds.add(blk.id);
        blk.buildings = [];
        blk.courtyard = undefined;
        blk.hasCourtyardGarden = false;
        blk.kind = 'plaza';
        ringRolesByBlockId.set(blk.id, ringRolesByBlockId.get(blk.id) ?? 'outer');
      }
    }
    // Batch-cut all landmark forecourts (main footprint + articulated wings) in a single street pass
    placedFpOpens.push(fpOpen);
    if (wings) {
      for (const w of wings) {
        const wOpen = stripClosingDuplicate(w);
        placedFpOpens.push(wOpen);
        placedPolys.push({ poly: wOpen, box: bboxOfPts(wOpen) });
      }
    }

    const entityId = `lm-ent-${tier.id}-${spec.id}`;
    placed.push({
      id: spec.id,
      entityId,
      name: spec.name,
      category: spec.category,
      size,
      position: roundPt(bestPt),
      footprint,
      ...(courtyard ? { courtyard } : {}),
      ...(wings && wings.length > 0 ? { wings } : {}),
      accentColor: colors.accent,
      roofColor: colors.roof,
      ...(spec.summary ? { summary: spec.summary } : {}),
    });

    settlements.push({
      id: entityId,
      name: spec.name,
      kind: 'landmark',
      position: roundPt(bestPt),
      population: size === 'monumental' ? 1200 : size === 'large' ? 400 : 120,
      importance: size === 'monumental' ? 4 : size === 'large' ? 3 : 2,
      status: 'thriving',
      source: 'generated',
      extensions: {
        'wms.landmark': {
          landmarkId: spec.id,
          category: spec.category,
          size,
          tierId: tier.id,
          ...(spec.summary ? { summary: spec.summary } : {}),
        },
      },
    });
  }

  cutStreetsAroundPolygons(layout, placedFpOpens, CLEAR);
  return placed;
}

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
            const wallPen = lineWallPenalty(cand);
            if (waterCaches.length === 0 && wallPen >= 5000) continue;
            // Reward stately majestic megacity span (~105-145u) while avoiding walls & extreme hairpin bows
            const statureBonus = Math.min(130, spanLen) * 1.4;
            const pen = wallPen + Math.abs(bow) * 1.4 - statureBonus;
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
        // Anti-Dry-Bridge contract: in a dry city (waterCaches.length === 0), downgrade monumental_bridge
        // to a ground-level grand_avenue (elevated: false). NOTE: river-city same-bank elevated viaducts are
        // explicitly contracted by phase12/phase15:same_bank/phase16:mon-cap-1/phase17:⑤C.
        const isDryMonumentalBridge = spec.style === 'monumental_bridge' && waterCaches.length === 0;
        const effectiveStyle = isDryMonumentalBridge ? 'grand_avenue' : spec.style;
        const effectiveElevated = isDryMonumentalBridge ? false : true;
        layout.streets.push({
          id: `st-mon-${spec.id}`,
          kind: 'arterial',
          style: effectiveStyle,
          elevated: effectiveElevated,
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
    const cityCx = layout.coreCenter?.[0] ?? (outerCacheShared ? outerCacheShared.cx : 0);
    const cityCy = layout.coreCenter?.[1] ?? (outerCacheShared ? outerCacheShared.cy : 0);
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


export function buildForecourtPlazasAndBridgeheads(layout: StreetLayoutScene): void {
  const walls = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  const waterCaches = layout.waterFeatures.map((wf) => buildPolyCache(wf.polygon)).filter((w) => w.open.length >= 3);
  const landmarks = layout.landmarks ?? [];
  const isOrth = layout.morphology === 'imperial_grid';

    const kept: StreetBlockZone[] = [];
    for (const blk of layout.blocks) {
      if (blk.id.startsWith('plaza-bridgehead-')) continue;
      kept.push(blk);
    }
    if (kept.length !== layout.blocks.length) layout.blocks = kept;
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
        const bhPoly = closeRing(ensurePositiveWinding(pts.map(roundPt)));
        const bhOpen = stripClosingDuplicate(bhPoly);
        const overlapsExistingBlock = layout.blocks.some((blk) => {
          if (blk.kind === 'plaza' || blk.kind === 'farm' || blk.polygon.length < 3) return false;
          const blkOpen = stripClosingDuplicate(blk.polygon);
          if (pointInOpenPolyXY(cx, cy, blkOpen)) return true;
          return bhOpen.some((pt) => pointInOpenPolyXY(pt[0], pt[1], blkOpen));
        });
        if (overlapsExistingBlock) continue;
        layout.blocks.push({
          id: `plaza-bridgehead-${bhIdx}`,
          kind: 'plaza',
          zoneArchetype: 'commercial_bustling',
          polygon: bhPoly,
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
      // Check if already connected to another NON-passage street (a tiny 0.78u pedestrian passage must NOT suppress forecourt arterial seating!)
      const alreadyConn = layout.streets.some(
        (o) =>
          o.id !== st.id &&
          !o.elevated &&
          o.kind !== 'passage' &&
          o.points.length >= 2 &&
          minDistToPolylineXY(last[0], last[1], o.points) <= Math.max(8, o.width),
      );
      if (alreadyConn) continue;
      const ux0 = last[0] - prev[0];
      const uy0 = last[1] - prev[1];
      const ul0 = Math.hypot(ux0, uy0) || 1;
      const ux = ux0 / ul0;
      const uy = uy0 / ul0;
      // Snap cleanly to closest forward (<= 95 deg) point on forecourt avenue or nearest palace-interior non-passage street
      const targets =
        addedForecourtEdges.length > 0
          ? addedForecourtEdges
          : layout.streets.filter((o) => o.id !== st.id && !o.elevated && o.kind !== 'passage');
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


export function clearStreetsAroundMonumentalBalconies(layout: StreetLayoutScene): void {
  const mpu = layout.metersPerUnit ?? 5;
  const disks: Array<{ center: Vec2; radius: number }> = [];
  for (const st of layout.streets) {
    const isElev = Boolean(st.elevated) || st.style === 'monumental_bridge' || st.style === 'viaduct';
    if (!isElev || st.points.length < 2) continue;
    disks.push(...computeMonumentalOverlookDisks(st.points, st.width, mpu));
  }
  if (disks.length === 0) return;

  const out: StreetSegment[] = [];
  for (const st of layout.streets) {
    const isElev = Boolean(st.elevated) || st.style === 'monumental_bridge' || st.style === 'viaduct';
    if (isElev || st.points.length < 2) {
      out.push(st);
      continue;
    }
    const halfW = st.width * 0.5;
    let hitsAny = false;
    for (let di = 0; di < disks.length && !hitsAny; di += 1) {
      const dk = disks[di];
      const need = dk.radius + halfW + 1.45;
      for (let k = 1; k < st.points.length; k += 1) {
        const a = st.points[k - 1];
        const b = st.points[k];
        if (pointToSegDistSq(dk.center[0], dk.center[1], a[0], a[1], b[0], b[1]) < need * need) {
          hitsAny = true;
          break;
        }
      }
    }
    if (!hitsAny) {
      out.push(st);
      continue;
    }
    const runs = splitPolylineByPredicate(
      st.points,
      (x, y) => {
        for (let di = 0; di < disks.length; di += 1) {
          const dk = disks[di];
          const need = dk.radius + halfW + 2.05;
          const dx = x - dk.center[0];
          const dy = y - dk.center[1];
          if (dx * dx + dy * dy < need * need) return false;
        }
        return true;
      },
      0.75,
    );
    let k = 0;
    for (const run of runs) {
      if (polylineLength(run) < 6) continue;
      // Guard against any RDP chord still clipping across a circular balcony boundary
      let chordSafe = true;
      for (let di = 0; di < disks.length && chordSafe; di += 1) {
        const dk = disks[di];
        const need = dk.radius + halfW + 1.2;
        for (let si = 1; si < run.length; si += 1) {
          if (pointToSegDistSq(dk.center[0], dk.center[1], run[si - 1][0], run[si - 1][1], run[si][0], run[si][1]) < need * need) {
            chordSafe = false;
            break;
          }
        }
      }
      if (!chordSafe) continue;
      out.push({ ...st, id: k === 0 ? st.id : `${st.id}-mb${k}`, points: run });
      k += 1;
    }
  }
  layout.streets = out;
}

export interface PruneRoadState {
  layout: StreetLayoutScene;
  walls: readonly StreetWallRing[];
  gates: Vec2[];
  wallRingsOpen: Vec2[][];
  snapCtxInit: boolean;
  wallLines: Array<{ line: Vec2[]; half: number; box: BBox4 }>;
  waterCaches: PolyCache[];
  lmPolys: Array<{ poly: Vec2[]; box: BBox4 }>;
  balconyDisks: Array<{ center: Vec2; radius: number }>;
  hasSeedDirty: boolean;
  workStreets: StreetSegment[];
  nTotal: number;
  boxes: BBox4[];
  boxMinX: Float64Array;
  boxMinY: Float64Array;
  boxMaxX: Float64Array;
  boxMaxY: Float64Array;
  wMinX: number;
  wMaxX: number;
  wMinY: number;
  wMaxY: number;
  inWin: Uint8Array | null;
  allInserted: boolean;
  winIdx: number[];
  extraHalos: BBox4[];
  stGrid: FlatSpatialGrid<number>;
  dead: Uint8Array;
  clean: Uint8Array;
  isFineArr: Uint8Array;
  isPassageArr: Uint8Array;
  isElevatedArr: Uint8Array;
  isBackboneArr: Uint8Array;
  isMultiSegArr: Uint8Array;
  segAx: Float64Array;
  segAy: Float64Array;
  segBx: Float64Array;
  segBy: Float64Array;
  ptsArr: Vec2[][];
  halfWArr: Float64Array;
  maxHalfW: number;
  isQuayArr: Uint8Array;
  isProtArr: Uint8Array;
  isSubArr: Uint8Array;
  idxList: Int32Array;
  idxLen: number;
  arterialIdx: number[];
  stVisit: Int32Array;
  stStamp: number;
  dirtyCellInv: number;
  dirtyCols: number;
  dirtyMaxC: number;
  dirtyMaxR: number;
  dirtyGrid: Uint8Array;
  anyChangedOverall: boolean;
  allChgMinX: number;
  allChgMinY: number;
  allChgMaxX: number;
  allChgMaxY: number;
}

export function pruneNearBorder(p: Vec2): boolean {
  return p[0] < 24 || p[0] > 1576 || p[1] < 24 || p[1] > 976;
}

export function pruneNearAnyGate(gates: readonly Vec2[], p: Vec2): boolean {
  const px = p[0];
  const py = p[1];
  for (let gi = 0; gi < gates.length; gi += 1) {
    const dx = gates[gi][0] - px;
    const dy = gates[gi][1] - py;
    if (dx * dx + dy * dy <= 132.25) return true;
  }
  return false;
}

export function pruneNearWallAwayFromGate(gates: readonly Vec2[], wallRingsOpen: readonly Vec2[][], p: Vec2): boolean {
  if (pruneNearAnyGate(gates, p)) return false;
  const px = p[0];
  const py = p[1];
  for (let ri = 0; ri < wallRingsOpen.length; ri += 1) {
    if (openRingWithinDist(px, py, wallRingsOpen[ri], 19.0)) return true;
  }
  return false;
}

export function pruneIsProtectedStreet(st: StreetSegment): boolean {
  if (st.elevated) return true;
  const id = st.id;
  if (id.charCodeAt(3) === 115 && id.startsWith('st-sub-')) return false;
  return (
    id.startsWith('st-bridge-') ||
    id.startsWith('st-ext-') ||
    id.startsWith('st-rail-ext-') ||
    id.startsWith('st-approach-') ||
    id.startsWith('st-road-') ||
    id.startsWith('st-town-dirt-') ||
    id.startsWith('st-runway-') ||
    id.startsWith('st-taxiway-') ||
    id.startsWith('st-taxi-link-') ||
    id.startsWith('st-imp-axis-') ||
    id.startsWith('st-tier-axis-') ||
    id.startsWith('st-dirt-') ||
    id === 'st-harbor-quay' ||
    id === 'st-quay-bank-a' ||
    id === 'st-quay-bank-b' ||
    id === 'st-canal-quay-n' ||
    id === 'st-canal-quay-s'
  );
}

export function pruneEnsureSnapCtx(s: PruneRoadState): void {
  if (s.snapCtxInit) return;
  s.snapCtxInit = true;
  const CHUNK = 8;
  for (let wi = 0; wi < s.walls.length; wi += 1) {
    const w = s.walls[wi];
    const openR = stripClosingDuplicate(w.outerRing);
    const segs = w.segments ?? [closeRing(openR)];
    const half = w.thickness * 0.5;
    for (let si = 0; si < segs.length; si += 1) {
      const line = segs[si];
      if (line.length < 2) continue;
      const step = line.length > CHUNK + 2 ? CHUNK : line.length - 1;
      for (let start = 0; start < line.length - 1; start += step) {
        const end = Math.min(line.length - 1, start + step);
        const sub = line.slice(start, end + 1);
        s.wallLines.push({ line: sub, half, box: bboxOfPts(sub) });
      }
    }
  }
  s.waterCaches = s.layout.waterFeatures.map((wf) => buildPolyCache(wf.polygon)).filter((c) => c.open.length >= 3);
  s.lmPolys = (s.layout.landmarks ?? [])
    .flatMap((lm) => [lm.footprint, ...(lm.wings ?? [])])
    .map((p) => stripClosingDuplicate(p))
    .filter((p) => p.length >= 3)
    .map((poly) => ({ poly, box: bboxOfPts(poly) }));
  const mpu = s.layout.metersPerUnit ?? 5;
  s.balconyDisks = [];
  for (let si = 0; si < s.layout.streets.length; si += 1) {
    const st = s.layout.streets[si];
    const isElev = Boolean(st.elevated) || st.style === 'monumental_bridge' || st.style === 'viaduct';
    if (isElev && st.points.length >= 2) {
      s.balconyDisks.push(...computeMonumentalOverlookDisks(st.points, st.width, mpu));
    }
  }
}

export function pruneSegClearForSnap(s: PruneRoadState, a: Vec2, b: Vec2, roadHalf: number): boolean {
  pruneEnsureSnapCtx(s);
  const steps = Math.max(3, Math.ceil(dist(a, b) / 2.2));
  const waterCaches = s.waterCaches;
  const wallLines = s.wallLines;
  const lmPolys = s.lmPolys;
  const balconyDisks = s.balconyDisks;
  const ax = a[0];
  const ay = a[1];
  const dx = b[0] - ax;
  const dy = b[1] - ay;
  // Test endpoint b first (most blocked snaps land directly inside wall/water/landmark!)
  for (let si = 0; si < steps; si += 1) {
    const step = si === 0 ? steps : si;
    const t = step / steps;
    const px = ax + dx * t;
    const py = ay + dy * t;
    if (waterCaches.length > 0 && pointInAnyWaterMargin(px, py, waterCaches, roadHalf + 2.5)) return false;
    for (let wi = 0; wi < wallLines.length; wi += 1) {
      const wl = wallLines[wi];
      const need = wl.half + roadHalf + 3.4;
      if (px < wl.box.minX - need || px > wl.box.maxX + need || py < wl.box.minY - need || py > wl.box.maxY + need) continue;
      if (polylineWithinDist(px, py, wl.line, need)) return false;
    }
    for (let li = 0; li < lmPolys.length; li += 1) {
      const lp = lmPolys[li];
      const need = roadHalf + 3.6;
      if (px < lp.box.minX - need || px > lp.box.maxX + need || py < lp.box.minY - need || py > lp.box.maxY + need) continue;
      if (pointInOpenPolyXY(px, py, lp.poly) || openRingWithinDist(px, py, lp.poly, need)) return false;
    }
    for (let di = 0; di < balconyDisks.length; di += 1) {
      const dk = balconyDisks[di];
      const need = dk.radius + roadHalf + 1.85;
      const ddx = px - dk.center[0];
      const ddy = py - dk.center[1];
      if (ddx * ddx + ddy * ddy < need * need) return false;
    }
  }
  return true;
}

export function pruneSampleArc(pts: readonly Vec2[], cum: readonly number[], s: number): Vec2 {
  if (s <= 0) return pts[0];
  const total = cum[cum.length - 1];
  if (s >= total) return pts[pts.length - 1];
  for (let i = 1; i < cum.length; i += 1) {
    if (s <= cum[i]) {
      const seg = Math.max(1e-9, cum[i] - cum[i - 1]);
      const u = clamp((s - cum[i - 1]) / seg, 0, 1);
      return roundPt([
        pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * u,
        pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * u,
      ]);
    }
  }
  return pts[pts.length - 1];
}

export function pruneSliceByArc(pts: readonly Vec2[], cum: readonly number[], s0: number, s1: number): Vec2[] {
  if (s1 <= s0 + 0.5) return [];
  const res: Vec2[] = [pruneSampleArc(pts, cum, s0)];
  for (let i = 1; i < pts.length - 1; i += 1) {
    if (cum[i] > s0 + 0.4 && cum[i] < s1 - 0.4) {
      res.push(pts[i]);
    }
  }
  const endP = pruneSampleArc(pts, cum, s1);
  if (dist(res[res.length - 1], endP) > 0.4) res.push(endP);
  return res;
}

export function pruneInsertStreetToGrid(s: PruneRoadState, idx: number, st: StreetSegment, pad: number): void {
  const pts = st.points;
  if (pts.length < 2 || st.elevated) return;
  const grid = s.stGrid;
  if (pts.length === 2) {
    const a = pts[0];
    const b = pts[1];
    const dx = Math.abs(b[0] - a[0]);
    const dy = Math.abs(b[1] - a[1]);
    if (dx > 36 && dy > 36) {
      const steps = Math.min(8, Math.ceil((dx > dy ? dx : dy) / 32));
      const invS = 1 / steps;
      const vx = b[0] - a[0];
      const vy = b[1] - a[1];
      let px = a[0];
      let py = a[1];
      for (let k = 1; k <= steps; k += 1) {
        const nx = a[0] + vx * (k * invS);
        const ny = a[1] + vy * (k * invS);
        grid.insert(
          (px < nx ? px : nx) - pad,
          (py < ny ? py : ny) - pad,
          (px > nx ? px : nx) + pad,
          (py > ny ? py : ny) + pad,
          idx,
        );
        px = nx;
        py = ny;
      }
    } else {
      const box = s.boxes[idx];
      grid.insert(box.minX - pad, box.minY - pad, box.maxX + pad, box.maxY + pad, idx);
    }
  } else {
    for (let k = 1; k < pts.length; k += 1) {
      const a = pts[k - 1];
      const b = pts[k];
      const x0 = a[0] < b[0] ? a[0] : b[0];
      const x1 = a[0] > b[0] ? a[0] : b[0];
      const y0 = a[1] < b[1] ? a[1] : b[1];
      const y1 = a[1] > b[1] ? a[1] : b[1];
      grid.insert(x0 - pad, y0 - pad, x1 + pad, y1 + pad, idx);
    }
  }
}

export function pruneInitStreetMeta(s: PruneRoadState, i: number): void {
  const st = s.workStreets[i];
  const hw = st.width * 0.5;
  s.halfWArr[i] = hw;
  if (hw > s.maxHalfW) s.maxHalfW = hw;
  const pts = st.points;
  s.ptsArr[i] = pts;
  const kind = st.kind;
  if (kind === 'passage') {
    s.isFineArr[i] = 1;
    s.isPassageArr[i] = 1;
  } else if (kind === 'alley') {
    s.isFineArr[i] = 1;
  } else if (kind === 'arterial' || kind === 'street') {
    s.isBackboneArr[i] = 1;
  }
  if (st.elevated) s.isElevatedArr[i] = 1;
  const id = st.id;
  if (id.charCodeAt(3) === 115 && id.startsWith('st-sub-')) {
    s.isSubArr[i] = 1;
  } else {
    if (pruneIsProtectedStreet(st)) s.isProtArr[i] = 1;
    if (id.startsWith('st-quay-') || id.startsWith('st-canal-quay-') || id === 'st-harbor-quay') {
      s.isQuayArr[i] = 1;
    }
  }
  if (pts.length < 2) {
    s.dead[i] = 1;
    return;
  }
  if (pts.length > 2) {
    s.isMultiSegArr[i] = 1;
  } else {
    s.segAx[i] = pts[0][0];
    s.segAy[i] = pts[0][1];
    s.segBx[i] = pts[1][0];
    s.segBy[i] = pts[1][1];
  }
  if (kind === 'arterial' && !st.elevated) s.arterialIdx.push(i);
  pruneInsertStreetToGrid(s, i, st, hw + 0.5);
}

export function pruneEnsureAllInGrid(s: PruneRoadState): void {
  if (s.allInserted || !s.inWin) return;
  s.allInserted = true;
  const inWin = s.inWin;
  for (let i = 0; i < s.nTotal; i += 1) {
    if (!inWin[i]) {
      inWin[i] = 1;
      s.winIdx.push(i);
      pruneInitStreetMeta(s, i);
    }
  }
  const list = s.idxList;
  for (let i = 0; i < s.nTotal; i += 1) list[i] = i;
  s.idxLen = s.nTotal;
}

export function pruneStampDirtyGrid(s: PruneRoadState, b: BBox4, val: number): void {
  const inv = s.dirtyCellInv;
  const maxC = s.dirtyMaxC;
  const maxR = s.dirtyMaxR;
  const cols = s.dirtyCols;
  const grid = s.dirtyGrid;
  const fx0 = (b.minX - 10) * inv;
  const fx1 = (b.maxX + 10) * inv;
  const fy0 = (b.minY - 10) * inv;
  const fy1 = (b.maxY + 10) * inv;
  const c0 = fx0 <= 0 ? 0 : fx0 >= maxC ? maxC : fx0 | 0;
  const c1 = fx1 <= 0 ? 0 : fx1 >= maxC ? maxC : fx1 | 0;
  const r0 = fy0 <= 0 ? 0 : fy0 >= maxR ? maxR : fy0 | 0;
  const r1 = fy1 <= 0 ? 0 : fy1 >= maxR ? maxR : fy1 | 0;
  for (let r = r0; r <= r1; r += 1) {
    const off = r * cols;
    for (let c = c0; c <= c1; c += 1) grid[off + c] = val;
  }
}

export function pruneIsNearDirtyVal(s: PruneRoadState, b: BBox4, minVal: number): boolean {
  const inv = s.dirtyCellInv;
  const maxC = s.dirtyMaxC;
  const maxR = s.dirtyMaxR;
  const cols = s.dirtyCols;
  const grid = s.dirtyGrid;
  const fx0 = b.minX * inv;
  const fx1 = b.maxX * inv;
  const fy0 = b.minY * inv;
  const fy1 = b.maxY * inv;
  const c0 = fx0 <= 0 ? 0 : fx0 >= maxC ? maxC : fx0 | 0;
  const c1 = fx1 <= 0 ? 0 : fx1 >= maxC ? maxC : fx1 | 0;
  const r0 = fy0 <= 0 ? 0 : fy0 >= maxR ? maxR : fy0 | 0;
  const r1 = fy1 <= 0 ? 0 : fy1 >= maxR ? maxR : fy1 | 0;
  for (let r = r0; r <= r1; r += 1) {
    const off = r * cols;
    for (let c = c0; c <= c1; c += 1) {
      if (grid[off + c] >= minVal) return true;
    }
  }
  return false;
}

export function pruneMarkChangedBox(s: PruneRoadState, b: BBox4, curDirtyVal: number): void {
  if (b.minX < s.allChgMinX) s.allChgMinX = b.minX;
  if (b.minY < s.allChgMinY) s.allChgMinY = b.minY;
  if (b.maxX > s.allChgMaxX) s.allChgMaxX = b.maxX;
  if (b.maxY > s.allChgMaxY) s.allChgMaxY = b.maxY;
  if (!s.allInserted && (b.minX < s.wMinX + 150 || b.maxX > s.wMaxX - 150 || b.minY < s.wMinY + 150 || b.maxY > s.wMaxY - 150)) {
    pruneEnsureAllInGrid(s);
  }
  pruneStampDirtyGrid(s, b, curDirtyVal);
}

export function pruneEnsureEndpointInGrid(s: PruneRoadState, ep0: number, ep1: number): void {
  if (s.allInserted) return;
  let covered = ep0 >= s.wMinX + 20 && ep0 <= s.wMaxX - 20 && ep1 >= s.wMinY + 20 && ep1 <= s.wMaxY - 20;
  if (!covered) {
    const extraHalos = s.extraHalos;
    for (let hi = 0; hi < extraHalos.length; hi += 1) {
      const h = extraHalos[hi];
      if (ep0 >= h.minX + 20 && ep0 <= h.maxX - 20 && ep1 >= h.minY + 20 && ep1 <= h.maxY - 20) {
        covered = true;
        break;
      }
    }
  }
  if (!covered) pruneEnsureAllInGrid(s);
}

export function pruneFineEndConnected(s: PruneRoadState, i: number, ep0: number, ep1: number): boolean {
  const stHalf = s.halfWArr[i];
  const qPad = stHalf + 1.5;
  const stFineHalf = stHalf > 0.35 ? stHalf : 0.35;
  const grid = s.stGrid;
  const gInv = grid.invCell;
  const gCols = grid.cols;
  const gMaxC = gCols - 1;
  const gMaxR = grid.rows - 1;
  const gCells = grid.cells;
  const fx0 = (ep0 - qPad) * gInv;
  const fx1 = (ep0 + qPad) * gInv;
  const fy0 = (ep1 - qPad) * gInv;
  const fy1 = (ep1 + qPad) * gInv;
  const c0 = fx0 <= 0 ? 0 : fx0 >= gMaxC ? gMaxC : fx0 | 0;
  const c1 = fx1 <= 0 ? 0 : fx1 >= gMaxC ? gMaxC : fx1 | 0;
  const r0 = fy0 <= 0 ? 0 : fy0 >= gMaxR ? gMaxR : fy0 | 0;
  const r1 = fy1 <= 0 ? 0 : fy1 >= gMaxR ? gMaxR : fy1 | 0;
  const multiCell = c0 !== c1 || r0 !== r1;
  const dead = s.dead;
  const stVisit = s.stVisit;
  const halfWArr = s.halfWArr;
  const boxMinX = s.boxMinX;
  const boxMinY = s.boxMinY;
  const boxMaxX = s.boxMaxX;
  const boxMaxY = s.boxMaxY;
  const ptsArr = s.ptsArr;
  const isMultiSegArr = s.isMultiSegArr;
  const segAx = s.segAx;
  const segAy = s.segAy;
  const segBx = s.segBx;
  const segBy = s.segBy;
  let cur = 0;
  if (multiCell) {
    s.stStamp += 1;
    cur = s.stStamp;
  }
  for (let gr = r0; gr <= r1; gr += 1) {
    const rowOff = gr * gCols;
    for (let gc = c0; gc <= c1; gc += 1) {
      const bucket = gCells[rowOff + gc];
      if (!bucket) continue;
      for (let bi2 = 0; bi2 < bucket.length; bi2 += 1) {
        const j = bucket[bi2];
        if (j === i || dead[j]) continue;
        if (multiCell) {
          if (stVisit[j] === cur) continue;
          stVisit[j] = cur;
        }
        const directTol = halfWArr[j] + stFineHalf + 0.45;
        if (
          ep0 < boxMinX[j] - directTol ||
          ep0 > boxMaxX[j] + directTol ||
          ep1 < boxMinY[j] - directTol ||
          ep1 > boxMaxY[j] + directTol
        ) {
          continue;
        }
        if (isMultiSegArr[j] === 0) {
          const ax = segAx[j];
          const ay = segAy[j];
          const dx = segBx[j] - ax;
          const dy = segBy[j] - ay;
          const l2 = dx * dx + dy * dy;
          let u = l2 > 1e-12 ? ((ep0 - ax) * dx + (ep1 - ay) * dy) / l2 : 0;
          if (u < 0) u = 0;
          else if (u > 1) u = 1;
          const qx = ep0 - (ax + dx * u);
          const qy = ep1 - (ay + dy * u);
          if (qx * qx + qy * qy <= directTol * directTol) return true;
        } else if (polylineWithinDist(ep0, ep1, ptsArr[j], directTol)) {
          return true;
        }
      }
    }
  }
  return false;
}

export function pruneCoarseEndConnected(
  s: PruneRoadState,
  i: number,
  pts: readonly Vec2[],
  ep0: number,
  ep1: number,
  atStart: boolean,
): boolean {
  let ux = 0;
  let uy = 0;
  let hasUnit = false;
  const stHalf = s.halfWArr[i];
  const qPad = stHalf + 3.8;
  const stFineHalf = stHalf > 0.35 ? stHalf : 0.35;
  const perpTol = stHalf + 1.8;
  const grid = s.stGrid;
  const gInv = grid.invCell;
  const gCols = grid.cols;
  const gMaxC = gCols - 1;
  const gMaxR = grid.rows - 1;
  const gCells = grid.cells;
  const fx0 = (ep0 - qPad) * gInv;
  const fx1 = (ep0 + qPad) * gInv;
  const fy0 = (ep1 - qPad) * gInv;
  const fy1 = (ep1 + qPad) * gInv;
  const c0 = fx0 <= 0 ? 0 : fx0 >= gMaxC ? gMaxC : fx0 | 0;
  const c1 = fx1 <= 0 ? 0 : fx1 >= gMaxC ? gMaxC : fx1 | 0;
  const r0 = fy0 <= 0 ? 0 : fy0 >= gMaxR ? gMaxR : fy0 | 0;
  const r1 = fy1 <= 0 ? 0 : fy1 >= gMaxR ? gMaxR : fy1 | 0;
  const multiCell = c0 !== c1 || r0 !== r1;
  const dead = s.dead;
  const stVisit = s.stVisit;
  const halfWArr = s.halfWArr;
  const boxMinX = s.boxMinX;
  const boxMinY = s.boxMinY;
  const boxMaxX = s.boxMaxX;
  const boxMaxY = s.boxMaxY;
  const ptsArr = s.ptsArr;
  const isFineArr = s.isFineArr;
  const isQuayArr = s.isQuayArr;
  let cur = 0;
  if (multiCell) {
    s.stStamp += 1;
    cur = s.stStamp;
  }
  for (let gr = r0; gr <= r1; gr += 1) {
    const rowOff = gr * gCols;
    for (let gc = c0; gc <= c1; gc += 1) {
      const bucket = gCells[rowOff + gc];
      if (!bucket) continue;
      for (let bi2 = 0; bi2 < bucket.length; bi2 += 1) {
        const j = bucket[bi2];
        if (j === i || dead[j]) continue;
        if (multiCell) {
          if (stVisit[j] === cur) continue;
          stVisit[j] = cur;
        }
        const oHalf = halfWArr[j];
        const isFinePair = isFineArr[j] === 1;
        const directTol = isFinePair
          ? oHalf + stFineHalf + 0.45
          : isQuayArr[j] === 1
            ? (stHalf > oHalf ? stHalf : oHalf) + 1.8
            : oHalf + 1.5;
        const alongTol = oHalf + 0.8;
        const maxCheck = isFinePair ? directTol : directTol > perpTol + alongTol ? directTol : perpTol + alongTol;
        if (
          ep0 < boxMinX[j] - maxCheck ||
          ep0 > boxMaxX[j] + maxCheck ||
          ep1 < boxMinY[j] - maxCheck ||
          ep1 > boxMaxY[j] + maxCheck
        ) {
          continue;
        }
        const opts2 = ptsArr[j];
        let bestD2: number;
        let bestQx: number;
        let bestQy: number;
        if (opts2.length === 2) {
          const a = opts2[0];
          const b = opts2[1];
          const sdx = b[0] - a[0];
          const sdy = b[1] - a[1];
          const l2 = sdx * sdx + sdy * sdy;
          let u = l2 > 1e-9 ? ((ep0 - a[0]) * sdx + (ep1 - a[1]) * sdy) / l2 : 0;
          if (u < 0) u = 0;
          else if (u > 1) u = 1;
          bestQx = a[0] + sdx * u;
          bestQy = a[1] + sdy * u;
          const qdx = ep0 - bestQx;
          const qdy = ep1 - bestQy;
          bestD2 = qdx * qdx + qdy * qdy;
        } else {
          bestD2 = Infinity;
          bestQx = 0;
          bestQy = 0;
          for (let k = 1; k < opts2.length; k += 1) {
            const a = opts2[k - 1];
            const b = opts2[k];
            const sdx = b[0] - a[0];
            const sdy = b[1] - a[1];
            const l2 = sdx * sdx + sdy * sdy;
            let u = l2 > 1e-9 ? ((ep0 - a[0]) * sdx + (ep1 - a[1]) * sdy) / l2 : 0;
            if (u < 0) u = 0;
            else if (u > 1) u = 1;
            const qx = a[0] + sdx * u;
            const qy = a[1] + sdy * u;
            const d2 = (ep0 - qx) * (ep0 - qx) + (ep1 - qy) * (ep1 - qy);
            if (d2 < bestD2) {
              bestD2 = d2;
              bestQx = qx;
              bestQy = qy;
            }
          }
        }
        if (bestD2 <= directTol * directTol) return true;
        if (isFinePair) continue;
        if (bestD2 > (perpTol + alongTol) * (perpTol + alongTol)) continue;
        if (!hasUnit) {
          const adj = atStart ? pts[1] : pts[pts.length - 2];
          const tdx = ep0 - adj[0];
          const tdy = ep1 - adj[1];
          const tLen = Math.sqrt(tdx * tdx + tdy * tdy);
          ux = tLen > 1e-6 ? tdx / tLen : 1;
          uy = tLen > 1e-6 ? tdy / tLen : 0;
          hasUnit = true;
        }
        const vx = bestQx - ep0;
        const vy = bestQy - ep1;
        const along = Math.abs(vx * ux + vy * uy);
        const perp = Math.abs(-vx * uy + vy * ux);
        if (along <= alongTol && perp <= perpTol) return true;
      }
    }
  }
  return false;
}

export function pruneCheckAcuteWedge(s: PruneRoadState, i: number, st: StreetSegment, p0: Vec2, p1: Vec2): boolean {
  const artIdx = s.arterialIdx;
  if (artIdx.length < 2) return false;
  const hitArts: number[] = [];
  const dead = s.dead;
  const boxes = s.boxes;
  const workStreets = s.workStreets;
  const stW = st.width;
  const p0x = p0[0];
  const p0y = p0[1];
  const p1x = p1[0];
  const p1y = p1[1];
  for (let ai = 0; ai < artIdx.length; ai += 1) {
    const j = artIdx[ai];
    if (j === i || dead[j]) continue;
    const o = workStreets[j];
    const tol = (stW > o.width ? stW : o.width) * 0.5 + 1.8;
    const ob = boxes[j];
    const near0 =
      p0x >= ob.minX - tol &&
      p0x <= ob.maxX + tol &&
      p0y >= ob.minY - tol &&
      p0y <= ob.maxY + tol &&
      polylineWithinDist(p0x, p0y, o.points, tol);
    if (near0) {
      hitArts.push(j);
      continue;
    }
    const near1 =
      p1x >= ob.minX - tol &&
      p1x <= ob.maxX + tol &&
      p1y >= ob.minY - tol &&
      p1y <= ob.maxY + tol &&
      polylineWithinDist(p1x, p1y, o.points, tol);
    if (near1) hitArts.push(j);
  }
  if (hitArts.length < 2) return false;
  for (let a = 0; a < hitArts.length; a += 1) {
    const sA = workStreets[hitArts[a]].points;
    const dAx = sA[sA.length - 1][0] - sA[0][0];
    const dAy = sA[sA.length - 1][1] - sA[0][1];
    const lA = Math.hypot(dAx, dAy);
    if (lA < 1e-4) continue;
    for (let b = a + 1; b < hitArts.length; b += 1) {
      const sB = workStreets[hitArts[b]].points;
      const dBx = sB[sB.length - 1][0] - sB[0][0];
      const dBy = sB[sB.length - 1][1] - sB[0][1];
      const lB = Math.hypot(dBx, dBy);
      if (lB < 1e-4) continue;
      if (Math.abs((dAx * dBx + dAy * dBy) / (lA * lB)) > 0.866) return true;
    }
  }
  return false;
}

export function pruneTrySnapEnd(
  s: PruneRoadState,
  i: number,
  pts: Vec2[],
  isSub: boolean,
  atStart: boolean,
): Vec2 | null {
  const ep = atStart ? pts[0] : pts[pts.length - 1];
  const prev = atStart ? pts[1] : pts[pts.length - 2];
  const ep0 = ep[0];
  const ep1 = ep[1];
  const dx = ep0 - prev[0];
  const dy = ep1 - prev[1];
  const dLen = Math.hypot(dx, dy);
  if (dLen < 1e-4) return null;
  const ux = dx / dLen;
  const uy = dy / dLen;
  const maxSnap = s.isPassageArr[i] === 1 ? 10.0 : isSub ? 14.0 : 28.0;
  const rdx = ux * maxSnap;
  const rdy = uy * maxSnap;
  const rayEndX = ep0 + rdx;
  const rayEndY = ep1 + rdy;
  let bestD = maxSnap;
  let bestPt: Vec2 | null = null;
  let bestProjD = maxSnap < 4.8 ? maxSnap : 4.8;
  let bestProjPt: Vec2 | null = null;
  s.stStamp += 1;
  const sCur = s.stStamp;
  const grid = s.stGrid;
  const gInv = grid.invCell;
  const gCols = grid.cols;
  const gMaxC = gCols - 1;
  const gMaxR = grid.rows - 1;
  const gCells = grid.cells;
  const rMinX = ep0 < rayEndX ? ep0 : rayEndX;
  const rMaxX = ep0 > rayEndX ? ep0 : rayEndX;
  const rMinY = ep1 < rayEndY ? ep1 : rayEndY;
  const rMaxY = ep1 > rayEndY ? ep1 : rayEndY;
  const sfx0 = (rMinX - 6) * gInv;
  const sfx1 = (rMaxX + 6) * gInv;
  const sfy0 = (rMinY - 6) * gInv;
  const sfy1 = (rMaxY + 6) * gInv;
  const sc0 = sfx0 <= 0 ? 0 : sfx0 >= gMaxC ? gMaxC : sfx0 | 0;
  const sc1 = sfx1 <= 0 ? 0 : sfx1 >= gMaxC ? gMaxC : sfx1 | 0;
  const sr0 = sfy0 <= 0 ? 0 : sfy0 >= gMaxR ? gMaxR : sfy0 | 0;
  const sr1 = sfy1 <= 0 ? 0 : sfy1 >= gMaxR ? gMaxR : sfy1 | 0;
  const dead = s.dead;
  const stVisit = s.stVisit;
  const boxes = s.boxes;
  const ptsArr = s.ptsArr;
  const roadHalf = s.halfWArr[i];
  const rMinX5 = rMinX - 5;
  const rMaxX5 = rMaxX + 5;
  const rMinY5 = rMinY - 5;
  const rMaxY5 = rMaxY + 5;
  for (let gr = sr0; gr <= sr1; gr += 1) {
    const rowOff = gr * gCols;
    for (let gc = sc0; gc <= sc1; gc += 1) {
      const bucket = gCells[rowOff + gc];
      if (!bucket) continue;
      for (let bk = 0; bk < bucket.length; bk += 1) {
        const j = bucket[bk];
        if (j === i || dead[j] || stVisit[j] === sCur) continue;
        stVisit[j] = sCur;
        const ob2 = boxes[j];
        if (rMaxX5 < ob2.minX || rMinX5 > ob2.maxX || rMaxY5 < ob2.minY || rMinY5 > ob2.maxY) {
          continue;
        }
        const opts2 = ptsArr[j];
        for (let k = 1; k < opts2.length; k += 1) {
          const oa = opts2[k - 1];
          const ob = opts2[k];
          const oax = oa[0];
          const obx = ob[0];
          const oMinX = oax < obx ? oax : obx;
          const oMaxX = oax > obx ? oax : obx;
          if (oMaxX < rMinX5 || oMinX > rMaxX5) continue;
          const oay = oa[1];
          const oby = ob[1];
          const oMinY = oay < oby ? oay : oby;
          const oMaxY = oay > oby ? oay : oby;
          if (oMaxY < rMinY5 || oMinY > rMaxY5) continue;
          const sdx = obx - oax;
          const sdy = oby - oay;
          const den = rdx * sdy - rdy * sdx;
          if (den < -1e-12 || den > 1e-12) {
            const ox = oax - ep0;
            const oy = oay - ep1;
            const t = (ox * sdy - oy * sdx) / den;
            if (t > 0.005 && t < 1 - 1e-7) {
              const u = (ox * rdy - oy * rdx) / den;
              if (u > 1e-7 && u < 1 - 1e-7) {
                const hitD = t * maxSnap;
                if (hitD < bestD) {
                  const cand: Vec2 = roundPt([ep0 + ux * hitD, ep1 + uy * hitD]);
                  if (pruneSegClearForSnap(s, ep, cand, roadHalf)) {
                    bestD = hitD;
                    bestPt = cand;
                  }
                }
              }
            }
          }
          if (!bestPt && ep0 + bestProjD >= oMinX && ep0 - bestProjD <= oMaxX && ep1 + bestProjD >= oMinY && ep1 - bestProjD <= oMaxY) {
            const qd2 = pointToSegDistSq(ep0, ep1, oax, oay, obx, oby);
            if (qd2 > 0.0025 && qd2 < bestProjD * bestProjD) {
              const q = closestPointOnSeg(ep, oa, ob);
              const qd = Math.sqrt(qd2);
              const cand = roundPt(q);
              if (pruneSegClearForSnap(s, ep, cand, roadHalf)) {
                bestProjD = qd;
                bestProjPt = cand;
              }
            }
          }
        }
      }
    }
  }
  const chosen = bestPt ?? bestProjPt;
  if (chosen) {
    const cLen = Math.hypot(chosen[0] - ep0, chosen[1] - ep1);
    const cCos = cLen > 1e-6 ? ((chosen[0] - ep0) * ux + (chosen[1] - ep1) * uy) / cLen : 1;
    const prev2 = pts.length >= 3 ? (atStart ? pts[2] : pts[pts.length - 3]) : null;
    let prevTurnOk = dist(prev, chosen) >= 1.2;
    if (prevTurnOk && prev2) {
      const p1x = prev[0] - prev2[0];
      const p1y = prev[1] - prev2[1];
      const p2x = chosen[0] - prev[0];
      const p2y = chosen[1] - prev[1];
      const l1 = Math.hypot(p1x, p1y);
      const l2p = Math.hypot(p2x, p2y);
      if (l1 > 1e-6 && l2p > 1e-6 && (p1x * p2x + p1y * p2y) / (l1 * l2p) < -0.1) {
        prevTurnOk = false;
      }
    }
    const wantReplace = bestPt !== null || cCos < -0.1 || (cCos >= 0.96 && cLen <= 14);
    if (wantReplace && prevTurnOk && (bestPt !== null || pruneSegClearForSnap(s, prev, chosen, roadHalf))) {
      if (atStart) pts[0] = chosen;
      else pts[pts.length - 1] = chosen;
    } else if (cCos >= -0.1) {
      if (atStart) pts.unshift(chosen);
      else pts.push(chosen);
    } else {
      return null;
    }
    while (pts.length > 2 && dist(pts[0], pts[1]) < 0.15) pts.splice(1, 1);
    while (pts.length > 2 && dist(pts[pts.length - 1], pts[pts.length - 2]) < 0.15) pts.splice(pts.length - 2, 1);
    return chosen;
  }
  return null;
}

/** Zero-alloc exact parameter t in [0, 1] on segment A of the closest/crossing point with segment B. */
export function segSegClosestArcT(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): number {
  const rx = bx - ax;
  const ry = by - ay;
  const sx = dx - cx;
  const sy = dy - cy;
  const den = rx * sy - ry * sx;
  if (den < -1e-12 || den > 1e-12) {
    const qx = cx - ax;
    const qy = cy - ay;
    const t = (qx * sy - qy * sx) / den;
    if (t > 1e-7 && t < 1 - 1e-7) {
      const u = (qx * ry - qy * rx) / den;
      if (u > 1e-7 && u < 1 - 1e-7) return t;
    }
  }
  const rLen2 = rx * rx + ry * ry;
  const sLen2 = sx * sx + sy * sy;
  // Candidate 1: a0 -> B
  let bestD2 = pointToSegDistSq(ax, ay, cx, cy, dx, dy);
  let bestT = 0;
  // Candidate 2: a1 -> B
  const d1 = pointToSegDistSq(bx, by, cx, cy, dx, dy);
  if (d1 < bestD2) {
    bestD2 = d1;
    bestT = 1;
  }
  // Candidate 3: c -> A
  if (rLen2 > 1e-12) {
    let tc = ((cx - ax) * rx + (cy - ay) * ry) / rLen2;
    if (tc < 0) tc = 0;
    else if (tc > 1) tc = 1;
    const ex = cx - (ax + rx * tc);
    const ey = cy - (ay + ry * tc);
    const dc = ex * ex + ey * ey;
    if (dc < bestD2) {
      bestD2 = dc;
      bestT = tc;
    }
    // Candidate 4: d -> A
    let td = ((dx - ax) * rx + (dy - ay) * ry) / rLen2;
    if (td < 0) td = 0;
    else if (td > 1) td = 1;
    const fx = dx - (ax + rx * td);
    const fy = dy - (ay + ry * td);
    const dd = fx * fx + fy * fy;
    if (dd < bestD2) {
      bestT = td;
    }
  } else if (sLen2 < 0) {
    return 0;
  }
  return bestT;
}

export function pruneTrimOrKillDisconnected(
  s: PruneRoadState,
  i: number,
  pts: Vec2[],
  bi: BBox4,
  isSub: boolean,
  totalLen: number,
  c0: boolean,
  c1: boolean,
  curDirtyVal: number,
): boolean {
  const p0 = pts[0];
  const p1 = pts[pts.length - 1];
  const boxes = s.boxes;
  const stHalf = s.halfWArr[i];
  const isPassage = s.isPassageArr[i] === 1;
  const cum: number[] = [0];
  for (let k = 1; k < pts.length; k += 1) cum.push(cum[k - 1] + dist(pts[k - 1], pts[k]));

  const junctions: number[] = [];
  if (c0) junctions.push(0);
  if (c1) junctions.push(totalLen);
  s.stStamp += 1;
  const jCur = s.stStamp;
  const jPad = (stHalf > s.maxHalfW ? stHalf : s.maxHalfW) + 1.8;
  const grid = s.stGrid;
  const gInv = grid.invCell;
  const gCols = grid.cols;
  const gMaxC = gCols - 1;
  const gMaxR = grid.rows - 1;
  const gCells = grid.cells;
  const jfx0 = (bi.minX - jPad) * gInv;
  const jfx1 = (bi.maxX + jPad) * gInv;
  const jfy0 = (bi.minY - jPad) * gInv;
  const jfy1 = (bi.maxY + jPad) * gInv;
  const jc0 = jfx0 <= 0 ? 0 : jfx0 >= gMaxC ? gMaxC : jfx0 | 0;
  const jc1 = jfx1 <= 0 ? 0 : jfx1 >= gMaxC ? gMaxC : jfx1 | 0;
  const jr0 = jfy0 <= 0 ? 0 : jfy0 >= gMaxR ? gMaxR : jfy0 | 0;
  const jr1 = jfy1 <= 0 ? 0 : jfy1 >= gMaxR ? gMaxR : jfy1 | 0;
  const dead = s.dead;
  const stVisit = s.stVisit;
  const ptsArr = s.ptsArr;
  const halfWArr = s.halfWArr;
  for (let gr = jr0; gr <= jr1; gr += 1) {
    const rowOff = gr * gCols;
    for (let gc = jc0; gc <= jc1; gc += 1) {
      const bucket = gCells[rowOff + gc];
      if (!bucket) continue;
      for (let bk = 0; bk < bucket.length; bk += 1) {
        const j = bucket[bk];
        if (j === i || dead[j] || stVisit[j] === jCur) continue;
        stVisit[j] = jCur;
        const oHalf = halfWArr[j];
        const tol = (stHalf > oHalf ? stHalf : oHalf) + 1.5;
        const ob = boxes[j];
        if (bi.maxX + tol < ob.minX || bi.minX - tol > ob.maxX || bi.maxY + tol < ob.minY || bi.minY - tol > ob.maxY) continue;
        const opts2 = ptsArr[j];
        const tolSq = tol * tol;
        for (let aIdx = 1; aIdx < pts.length; aIdx += 1) {
          const a0 = pts[aIdx - 1];
          const a1 = pts[aIdx];
          const a0x = a0[0];
          const a0y = a0[1];
          const a1x = a1[0];
          const a1y = a1[1];
          const aMinX = (a0x < a1x ? a0x : a1x) - tol;
          const aMaxX = (a0x > a1x ? a0x : a1x) + tol;
          const aMinY = (a0y < a1y ? a0y : a1y) - tol;
          const aMaxY = (a0y > a1y ? a0y : a1y) + tol;
          if (aMaxX < ob.minX || aMinX > ob.maxX || aMaxY < ob.minY || aMinY > ob.maxY) continue;
          const segL = Math.max(1e-6, cum[aIdx] - cum[aIdx - 1]);
          for (let bIdx = 1; bIdx < opts2.length; bIdx += 1) {
            const b0 = opts2[bIdx - 1];
            const b1 = opts2[bIdx];
            const b0x = b0[0];
            const b1x = b1[0];
            if ((b0x > b1x ? b0x : b1x) < aMinX || (b0x < b1x ? b0x : b1x) > aMaxX) continue;
            const b0y = b0[1];
            const b1y = b1[1];
            if ((b0y > b1y ? b0y : b1y) < aMinY || (b0y < b1y ? b0y : b1y) > aMaxY) continue;
            const dSq = segSegDistSqXY(a0x, a0y, a1x, a1y, b0x, b0y, b1x, b1y);
            if (dSq > tolSq) continue;
            const arcT = segSegClosestArcT(a0x, a0y, a1x, a1y, b0x, b0y, b1x, b1y);
            junctions.push(cum[aIdx - 1] + arcT * segL);
          }
        }
      }
    }
  }

  if (junctions.length === 0) {
    dead[i] = 1;
    pruneMarkChangedBox(s, bi, curDirtyVal);
    return true;
  }

  if (!c0 && !c1) {
    const oldP0 = pts[0];
    const oldP1 = pts[pts.length - 1];
    const ch0 = pruneTrySnapEnd(s, i, pts, isSub, true);
    const ch1 = pruneTrySnapEnd(s, i, pts, isSub, false);
    if (ch0 || ch1) {
      const nb = bboxOfPts(pts);
      boxes[i] = nb;
      s.boxMinX[i] = nb.minX;
      s.boxMinY[i] = nb.minY;
      s.boxMaxX[i] = nb.maxX;
      s.boxMaxY[i] = nb.maxY;
      if (ch0) {
        pruneMarkChangedBox(s, {
          minX: Math.min(oldP0[0], ch0[0]) - 2,
          minY: Math.min(oldP0[1], ch0[1]) - 2,
          maxX: Math.max(oldP0[0], ch0[0]) + 2,
          maxY: Math.max(oldP0[1], ch0[1]) + 2,
        }, curDirtyVal);
      }
      if (ch1) {
        pruneMarkChangedBox(s, {
          minX: Math.min(oldP1[0], ch1[0]) - 2,
          minY: Math.min(oldP1[1], ch1[1]) - 2,
          maxX: Math.max(oldP1[0], ch1[0]) + 2,
          maxY: Math.max(oldP1[1], ch1[1]) + 2,
        }, curDirtyVal);
      }
      if (pts.length > 2) {
        s.isMultiSegArr[i] = 1;
      } else {
        s.isMultiSegArr[i] = 0;
        s.segAx[i] = pts[0][0];
        s.segAy[i] = pts[0][1];
        s.segBx[i] = pts[1][0];
        s.segBy[i] = pts[1][1];
      }
      pruneInsertStreetToGrid(s, i, s.workStreets[i], stHalf + 0.5);
      return true;
    }
  }

  junctions.sort((a, b) => a - b);
  const sMin = c0 ? 0 : junctions[0];
  const sMax = c1 ? totalLen : junctions[junctions.length - 1];
  if (sMax - sMin < (isPassage ? 5.5 : isSub ? 8.5 : 12.0)) {
    dead[i] = 1;
    pruneMarkChangedBox(s, bi, curDirtyVal);
    return true;
  }
  if (sMin > 0.5 || sMax < totalLen - 0.5) {
    const trimmed = pruneSliceByArc(pts, cum, sMin, sMax);
    if (trimmed.length >= 2 && polylineLength(trimmed) >= (isPassage ? 5.0 : 8.5)) {
      s.workStreets[i] = { ...s.workStreets[i], points: trimmed };
      s.ptsArr[i] = trimmed;
      const nb = bboxOfPts(trimmed);
      boxes[i] = nb;
      s.boxMinX[i] = nb.minX;
      s.boxMinY[i] = nb.minY;
      s.boxMaxX[i] = nb.maxX;
      s.boxMaxY[i] = nb.maxY;
      if (trimmed.length > 2) {
        s.isMultiSegArr[i] = 1;
      } else {
        s.isMultiSegArr[i] = 0;
        s.segAx[i] = trimmed[0][0];
        s.segAy[i] = trimmed[0][1];
        s.segBx[i] = trimmed[1][0];
        s.segBy[i] = trimmed[1][1];
      }
    } else {
      dead[i] = 1;
    }
    pruneMarkChangedBox(s, bi, curDirtyVal);
    return true;
  }
  if (
    (!c0 && !c1) ||
    isPassage ||
    isSub ||
    totalLen < 36 ||
    (!c0 && pruneNearWallAwayFromGate(s.gates, s.wallRingsOpen, p0)) ||
    (!c1 && pruneNearWallAwayFromGate(s.gates, s.wallRingsOpen, p1))
  ) {
    dead[i] = 1;
    pruneMarkChangedBox(s, bi, curDirtyVal);
    return true;
  }
  return false;
}

export function pruneHandleDisconnected(
  s: PruneRoadState,
  i: number,
  pts: Vec2[],
  bi: BBox4,
  isSub: boolean,
  totalLen: number,
  c0: boolean,
  c1: boolean,
  curDirtyVal: number,
): boolean {
  if (c0 !== c1) {
    const oldEp = !c0 ? pts[0] : pts[pts.length - 1];
    const chosen = pruneTrySnapEnd(s, i, pts, isSub, !c0);
    if (chosen) {
      const nb = bboxOfPts(pts);
      s.boxes[i] = nb;
      s.boxMinX[i] = nb.minX;
      s.boxMinY[i] = nb.minY;
      s.boxMaxX[i] = nb.maxX;
      s.boxMaxY[i] = nb.maxY;
      pruneMarkChangedBox(
        s,
        {
          minX: Math.min(oldEp[0], chosen[0]) - 2,
          minY: Math.min(oldEp[1], chosen[1]) - 2,
          maxX: Math.max(oldEp[0], chosen[0]) + 2,
          maxY: Math.max(oldEp[1], chosen[1]) + 2,
        },
        curDirtyVal,
      );
      if (pts.length > 2) {
        s.isMultiSegArr[i] = 1;
      } else {
        s.isMultiSegArr[i] = 0;
        s.segAx[i] = pts[0][0];
        s.segAy[i] = pts[0][1];
        s.segBx[i] = pts[1][0];
        s.segBy[i] = pts[1][1];
      }
      pruneInsertStreetToGrid(s, i, s.workStreets[i], s.halfWArr[i] + 0.5);
      return true;
    }
  }
  return pruneTrimOrKillDisconnected(s, i, pts, bi, isSub, totalLen, c0, c1, curDirtyVal);
}

export function pruneFixpointPass(s: PruneRoadState, pass: number): boolean {
  let changed = false;
  const prevDirtyVal = pass + 1;
  const curDirtyVal = pass + 2;
  const dead = s.dead;
  const clean = s.clean;
  const isProtArr = s.isProtArr;
  const isSubArr = s.isSubArr;
  const boxes = s.boxes;
  const ptsArr = s.ptsArr;
  const workStreets = s.workStreets;
  const idxList = s.idxList;
  const checkDirty0 = pass === 0 && s.hasSeedDirty;
  for (let li = 0; li < s.idxLen; li += 1) {
    const i = idxList[li];
    if (dead[i] || isProtArr[i] === 1) continue;
    const pts = ptsArr[i];
    const bi = boxes[i];
    if (pass > 0 && clean[i] === 1) {
      const ep0 = pts[0];
      const ep1 = pts[pts.length - 1];
      const dInv = s.dirtyCellInv;
      const dMaxC = s.dirtyMaxC;
      const dMaxR = s.dirtyMaxR;
      const dCols = s.dirtyCols;
      const dGrid = s.dirtyGrid;
      const f0x = ep0[0] * dInv;
      const f0y = ep0[1] * dInv;
      const c0d = f0x <= 0 ? 0 : f0x >= dMaxC ? dMaxC : f0x | 0;
      const r0d = f0y <= 0 ? 0 : f0y >= dMaxR ? dMaxR : f0y | 0;
      if (dGrid[r0d * dCols + c0d] < prevDirtyVal) {
        const f1x = ep1[0] * dInv;
        const f1y = ep1[1] * dInv;
        const c1d = f1x <= 0 ? 0 : f1x >= dMaxC ? dMaxC : f1x | 0;
        const r1d = f1y <= 0 ? 0 : f1y >= dMaxR ? dMaxR : f1y | 0;
        if (dGrid[r1d * dCols + c1d] < prevDirtyVal) continue;
      }
    } else if (checkDirty0 && !pruneIsNearDirtyVal(s, bi, prevDirtyVal)) {
      clean[i] = 1;
      continue;
    }
    clean[i] = 0;

    const isSub = isSubArr[i] === 1;
    let totalLen = 0;
    if (pts.length === 2) {
      const ddx = pts[1][0] - pts[0][0];
      const ddy = pts[1][1] - pts[0][1];
      totalLen = Math.sqrt(ddx * ddx + ddy * ddy);
    } else {
      for (let k = 1; k < pts.length; k += 1) totalLen += dist(pts[k - 1], pts[k]);
    }
    if (totalLen < 6) {
      dead[i] = 1;
      changed = true;
      pruneMarkChangedBox(s, bi, curDirtyVal);
      continue;
    }

    const p0 = pts[0];
    const p1 = pts[pts.length - 1];
    const p0x = p0[0];
    const p0y = p0[1];
    const p1x = p1[0];
    const p1y = p1[1];
    const isFineI = s.isFineArr[i] === 1;
    let c0: boolean;
    if (p0x < 24 || p0x > 1576 || p0y < 24 || p0y > 976) {
      c0 = true;
    } else {
      if (!s.allInserted) pruneEnsureEndpointInGrid(s, p0x, p0y);
      c0 = isFineI ? pruneFineEndConnected(s, i, p0x, p0y) : pruneCoarseEndConnected(s, i, pts, p0x, p0y, true);
    }
    let c1: boolean;
    if (p1x < 24 || p1x > 1576 || p1y < 24 || p1y > 976) {
      c1 = true;
    } else {
      if (!s.allInserted) pruneEnsureEndpointInGrid(s, p1x, p1y);
      c1 = isFineI ? pruneFineEndConnected(s, i, p1x, p1y) : pruneCoarseEndConnected(s, i, pts, p1x, p1y, false);
    }
    if (c0 && c1) {
      if (isSub && totalLen < 20 && pruneCheckAcuteWedge(s, i, workStreets[i], p0, p1)) {
        dead[i] = 1;
        changed = true;
        pruneMarkChangedBox(s, bi, curDirtyVal);
        continue;
      }
      clean[i] = 1;
      continue;
    }

    if (pruneHandleDisconnected(s, i, pts, bi, isSub, totalLen, c0, c1, curDirtyVal)) {
      changed = true;
    } else {
      clean[i] = 1;
    }
  }
  return changed;
}

export interface PruneBfsGraph {
  adjHead: Int32Array;
  adjTo: Int32Array;
  adjNext: Int32Array;
  adjLen: number;
  e0Head: Int32Array;
  e1Head: Int32Array;
  eTo: Int32Array;
  eNext: Int32Array;
  eLen: number;
  end0Border: Uint8Array;
  end1Border: Uint8Array;
}

export function pruneGraphAddAdj(g: PruneBfsGraph, u: number, v: number): void {
  let len = g.adjLen;
  if (len + 2 > g.adjTo.length) {
    const nextCap = g.adjTo.length * 2;
    const nt = new Int32Array(nextCap);
    const nn = new Int32Array(nextCap);
    nt.set(g.adjTo);
    nn.set(g.adjNext);
    g.adjTo = nt;
    g.adjNext = nn;
  }
  g.adjTo[len] = v;
  g.adjNext[len] = g.adjHead[u];
  g.adjHead[u] = len;
  len += 1;
  g.adjTo[len] = u;
  g.adjNext[len] = g.adjHead[v];
  g.adjHead[v] = len;
  g.adjLen = len + 1;
}

export function pruneGraphAddEnd(g: PruneBfsGraph, isEnd0: boolean, u: number, v: number): void {
  const len = g.eLen;
  if (len >= g.eTo.length) {
    const nextCap = g.eTo.length * 2;
    const nt = new Int32Array(nextCap);
    const nn = new Int32Array(nextCap);
    nt.set(g.eTo);
    nn.set(g.eNext);
    g.eTo = nt;
    g.eNext = nn;
  }
  const head = isEnd0 ? g.e0Head : g.e1Head;
  g.eTo[len] = v;
  g.eNext[len] = head[u];
  head[u] = len;
  g.eLen = len + 1;
}

export function pruneScanEnd(
  s: PruneRoadState,
  i: number,
  ep: Vec2,
  isEnd0: boolean,
  g: PruneBfsGraph,
): void {
  const isFineSelf = s.isFineArr[i] === 1;
  const hwSelf = s.halfWArr[i];
  if (pruneNearBorder(ep)) {
    if (isEnd0) g.end0Border[i] = 1;
    else g.end1Border[i] = 1;
  }
  const qPad = isFineSelf ? hwSelf + 1.5 : hwSelf + 3.5;
  const ep0 = ep[0];
  const ep1 = ep[1];
  const stFineHalf = hwSelf > 0.35 ? hwSelf : 0.35;
  const grid = s.stGrid;
  const gInvB = grid.invCell;
  const gColsB = grid.cols;
  const gMaxCB = gColsB - 1;
  const gMaxRB = grid.rows - 1;
  const gCellsB = grid.cells;
  const fx0 = (ep0 - qPad) * gInvB;
  const fx1 = (ep0 + qPad) * gInvB;
  const fy0 = (ep1 - qPad) * gInvB;
  const fy1 = (ep1 + qPad) * gInvB;
  const c0 = fx0 <= 0 ? 0 : fx0 >= gMaxCB ? gMaxCB : fx0 | 0;
  const c1 = fx1 <= 0 ? 0 : fx1 >= gMaxCB ? gMaxCB : fx1 | 0;
  const r0 = fy0 <= 0 ? 0 : fy0 >= gMaxRB ? gMaxRB : fy0 | 0;
  const r1 = fy1 <= 0 ? 0 : fy1 >= gMaxRB ? gMaxRB : fy1 | 0;
  const multiCell = c0 !== c1 || r0 !== r1;
  let cur = 0;
  if (multiCell) {
    s.stStamp += 1;
    cur = s.stStamp;
  }
  const isPassageSelf = s.isPassageArr[i] === 1;
  const dead = s.dead;
  const stVisit = s.stVisit;
  const isFineArr = s.isFineArr;
  const isMultiSegArr = s.isMultiSegArr;
  const segAx = s.segAx;
  const segAy = s.segAy;
  const segBx = s.segBx;
  const segBy = s.segBy;
  const halfWArr = s.halfWArr;
  const boxMinX = s.boxMinX;
  const boxMinY = s.boxMinY;
  const boxMaxX = s.boxMaxX;
  const boxMaxY = s.boxMaxY;
  const ptsArr = s.ptsArr;
  for (let gr = r0; gr <= r1; gr += 1) {
    const rowOff = gr * gColsB;
    for (let gc = c0; gc <= c1; gc += 1) {
      const bucket = gCellsB[rowOff + gc];
      if (!bucket) continue;
      for (let bi2 = 0; bi2 < bucket.length; bi2 += 1) {
        const j = bucket[bi2];
        if (j === i || dead[j]) continue;
        if (multiCell) {
          if (stVisit[j] === cur) continue;
          stVisit[j] = cur;
        }
        if (!isFineSelf && isFineArr[j] === 0) continue;
        const tol = halfWArr[j] + stFineHalf + 0.50;
        if (ep0 < boxMinX[j] - tol || ep0 > boxMaxX[j] + tol || ep1 < boxMinY[j] - tol || ep1 > boxMaxY[j] + tol) {
          continue;
        }
        let within: boolean;
        if (isMultiSegArr[j] === 0) {
          const ax = segAx[j];
          const ay = segAy[j];
          const dx = segBx[j] - ax;
          const dy = segBy[j] - ay;
          const l2 = dx * dx + dy * dy;
          let u = l2 > 1e-12 ? ((ep0 - ax) * dx + (ep1 - ay) * dy) / l2 : 0;
          if (u < 0) u = 0;
          else if (u > 1) u = 1;
          const qx = ep0 - (ax + dx * u);
          const qy = ep1 - (ay + dy * u);
          within = qx * qx + qy * qy <= tol * tol;
        } else {
          within = polylineWithinDist(ep0, ep1, ptsArr[j], tol);
        }
        if (within) {
          if (isPassageSelf) pruneGraphAddEnd(g, isEnd0, i, j);
          pruneGraphAddAdj(g, i, j);
        }
      }
    }
  }
}

export function pruneEndHeadAlive(dead: Uint8Array, head: Int32Array, eTo: Int32Array, eNext: Int32Array, i: number): boolean {
  let e = head[i];
  while (e !== -1) {
    if (!dead[eTo[e]]) return true;
    e = eNext[e];
  }
  return false;
}

export function pruneRunBfs(s: PruneRoadState): void {
  const nTotal = s.nTotal;
  const dead = s.dead;
  const boxes = s.boxes;
  const ptsArr = s.ptsArr;
  const isProtArr = s.isProtArr;
  const isFineArr = s.isFineArr;
  const isPassageArr = s.isPassageArr;
  const isElevatedArr = s.isElevatedArr;
  const isBackboneArr = s.isBackboneArr;
  const adjHead = new Int32Array(nTotal).fill(-1);
  const e0Head = new Int32Array(nTotal).fill(-1);
  const e1Head = new Int32Array(nTotal).fill(-1);
  const initAdjCap = Math.max(256, nTotal * 8);
  const initECap = Math.max(128, nTotal * 2);
  const g: PruneBfsGraph = {
    adjHead,
    adjTo: new Int32Array(initAdjCap),
    adjNext: new Int32Array(initAdjCap),
    adjLen: 0,
    e0Head,
    e1Head,
    eTo: new Int32Array(initECap),
    eNext: new Int32Array(initECap),
    eLen: 0,
    end0Border: new Uint8Array(nTotal),
    end1Border: new Uint8Array(nTotal),
  };

  const bfsEvalIdx: number[] = [];
  const bfsInScope = new Uint8Array(nTotal);
  if (s.hasSeedDirty) {
    const bMinX = s.allChgMinX - 140;
    const bMinY = s.allChgMinY - 140;
    const bMaxX = s.allChgMaxX + 140;
    const bMaxY = s.allChgMaxY + 140;
    for (let i = 0; i < nTotal; i += 1) {
      if (dead[i]) continue;
      const b = boxes[i];
      if (b.minX >= bMinX && b.maxX <= bMaxX && b.minY >= bMinY && b.maxY <= bMaxY) {
        bfsEvalIdx.push(i);
        bfsInScope[i] = 1;
      }
    }
  } else {
    for (let i = 0; i < nTotal; i += 1) {
      if (!dead[i]) {
        bfsEvalIdx.push(i);
        bfsInScope[i] = 1;
      }
    }
  }
  for (let ei = 0; ei < bfsEvalIdx.length; ei += 1) {
    const i = bfsEvalIdx[ei];
    if (dead[i] || isProtArr[i] === 1 || isElevatedArr[i] === 1) continue;
    const pts = ptsArr[i];
    if (!pts || pts.length < 2) continue;
    pruneScanEnd(s, i, pts[0], true, g);
    pruneScanEnd(s, i, pts[pts.length - 1], false, g);
  }

  const reached = new Uint8Array(nTotal);
  const q = new Int32Array(nTotal);
  const hasSeedDirty = s.hasSeedDirty;
  const end0Border = g.end0Border;
  const end1Border = g.end1Border;
  const adjTo = g.adjTo;
  const adjNext = g.adjNext;
  const eTo = g.eTo;
  const eNext = g.eNext;
  for (let bfsPass = 0; bfsPass < 4; bfsPass += 1) {
    let dropped = 0;
    for (let ei = 0; ei < bfsEvalIdx.length; ei += 1) {
      const i = bfsEvalIdx[ei];
      if (dead[i] || isProtArr[i] === 1 || isPassageArr[i] === 0 || isElevatedArr[i] === 1) continue;
      const c0 = end0Border[i] === 1 || pruneEndHeadAlive(dead, e0Head, eTo, eNext, i);
      const c1 = end1Border[i] === 1 || pruneEndHeadAlive(dead, e1Head, eTo, eNext, i);
      if (!c0 || !c1) {
        dead[i] = 1;
        dropped += 1;
      }
    }
    reached.fill(0);
    let qTail = 0;
    for (let i = 0; i < nTotal; i += 1) {
      if (dead[i] || isElevatedArr[i] === 1) continue;
      const pts = ptsArr[i];
      if (!pts || pts.length < 2) continue;
      if (isBackboneArr[i] === 1 || (hasSeedDirty && !bfsInScope[i])) {
        reached[i] = 1;
        if (!hasSeedDirty || adjHead[i] !== -1) {
          q[qTail] = i;
          qTail += 1;
        }
      }
    }
    for (let head = 0; head < qTail; head += 1) {
      const u = q[head];
      let e = adjHead[u];
      while (e !== -1) {
        const v = adjTo[e];
        if (!reached[v] && !dead[v]) {
          reached[v] = 1;
          q[qTail] = v;
          qTail += 1;
        }
        e = adjNext[e];
      }
    }
    for (let ei = 0; ei < bfsEvalIdx.length; ei += 1) {
      const i = bfsEvalIdx[ei];
      if (dead[i] || isProtArr[i] === 1 || isElevatedArr[i] === 1) continue;
      if (isFineArr[i] === 1 && !reached[i]) {
        dead[i] = 1;
        dropped += 1;
      }
    }
    if (dropped === 0) break;
  }
}

export function pruneOrphanRoadFragments(
  layout: StreetLayoutScene,
  seedDirtyBoxes?: readonly BBox4[],
): void {
  const walls = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  const gates: Vec2[] = [];
  const wallRingsOpen: Vec2[][] = [];
  for (let wi = 0; wi < walls.length; wi += 1) {
    const w = walls[wi];
    for (let gi = 0; gi < w.gates.length; gi += 1) gates.push(w.gates[gi].position);
    const wTowers = w.watergateTowers;
    if (wTowers) {
      for (let ti = 0; ti < wTowers.length; ti += 1) gates.push(wTowers[ti]);
    }
    const openR = stripClosingDuplicate(w.outerRing);
    if (openR.length >= 3) wallRingsOpen.push(openR);
  }

  const hasSeedDirty = Boolean(seedDirtyBoxes && seedDirtyBoxes.length > 0);
  const workStreets = layout.streets.slice();
  const nTotal = workStreets.length;
  const boxes: BBox4[] = [];
  const boxMinX = new Float64Array(nTotal);
  const boxMinY = new Float64Array(nTotal);
  const boxMaxX = new Float64Array(nTotal);
  const boxMaxY = new Float64Array(nTotal);
  const ptsArr: Vec2[][] = [];
  let maxGX: number = DEFAULT_COORDINATE_WIDTH;
  let maxGY: number = DEFAULT_COORDINATE_HEIGHT;
  let sdMinX = Infinity;
  let sdMinY = Infinity;
  let sdMaxX = -Infinity;
  let sdMaxY = -Infinity;
  if (hasSeedDirty) {
    for (let si = 0; si < seedDirtyBoxes!.length; si += 1) {
      const sb = seedDirtyBoxes![si];
      if (sb.minX < sdMinX) sdMinX = sb.minX;
      if (sb.minY < sdMinY) sdMinY = sb.minY;
      if (sb.maxX > sdMaxX) sdMaxX = sb.maxX;
      if (sb.maxY > sdMaxY) sdMaxY = sb.maxY;
    }
  }
  const winPad = 280;
  const wMinX = sdMinX - winPad;
  const wMaxX = sdMaxX + winPad;
  const wMinY = sdMinY - winPad;
  const wMaxY = sdMaxY + winPad;
  const inWin = hasSeedDirty ? new Uint8Array(nTotal) : null;
  const winIdx: number[] = [];
  const extraHalos: BBox4[] = [];
  for (let i = 0; i < nTotal; i += 1) {
    const pts = workStreets[i].points;
    ptsArr.push(pts);
    if (pts.length === 0) {
      boxMinX[i] = Infinity;
      boxMinY[i] = Infinity;
      boxMaxX[i] = -Infinity;
      boxMaxY[i] = -Infinity;
      boxes.push({ minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity });
      continue;
    }
    let bMinX = pts[0][0];
    let bMaxX = bMinX;
    let bMinY = pts[0][1];
    let bMaxY = bMinY;
    for (let k = 1; k < pts.length; k += 1) {
      const px = pts[k][0];
      const py = pts[k][1];
      if (px < bMinX) bMinX = px;
      else if (px > bMaxX) bMaxX = px;
      if (py < bMinY) bMinY = py;
      else if (py > bMaxY) bMaxY = py;
    }
    if (bMaxX > maxGX) maxGX = bMaxX;
    if (bMaxY > maxGY) maxGY = bMaxY;
    boxMinX[i] = bMinX;
    boxMinY[i] = bMinY;
    boxMaxX[i] = bMaxX;
    boxMaxY[i] = bMaxY;
    boxes.push({ minX: bMinX, minY: bMinY, maxX: bMaxX, maxY: bMaxY });
    if (inWin) {
      if (bMaxX >= wMinX && bMinX <= wMaxX && bMaxY >= wMinY && bMinY <= wMaxY) {
        inWin[i] = 1;
        winIdx.push(i);
        if (bMaxX >= sdMinX - 12 && bMinX <= sdMaxX + 12 && bMaxY >= sdMinY - 12 && bMinY <= sdMaxY + 12) {
          const ep0 = pts[0];
          const ep1 = pts[pts.length - 1];
          if (ep0[0] < wMinX + 40 || ep0[0] > wMaxX - 40 || ep0[1] < wMinY + 40 || ep0[1] > wMaxY - 40) {
            extraHalos.push({ minX: ep0[0] - 44, minY: ep0[1] - 44, maxX: ep0[0] + 44, maxY: ep0[1] + 44 });
          }
          if (ep1[0] < wMinX + 40 || ep1[0] > wMaxX - 40 || ep1[1] < wMinY + 40 || ep1[1] > wMaxY - 40) {
            extraHalos.push({ minX: ep1[0] - 44, minY: ep1[1] - 44, maxX: ep1[0] + 44, maxY: ep1[1] + 44 });
          }
        }
      }
    }
  }
  if (inWin && extraHalos.length > 0) {
    for (let i = 0; i < nTotal; i += 1) {
      if (inWin[i]) continue;
      const b = boxes[i];
      for (let hi = 0; hi < extraHalos.length; hi += 1) {
        const h = extraHalos[hi];
        if (b.maxX >= h.minX && b.minX <= h.maxX && b.maxY >= h.minY && b.minY <= h.maxY) {
          inWin[i] = 1;
          winIdx.push(i);
          break;
        }
      }
    }
  }
  const dirtyCellInv = 1 / 16;
  const dirtyCols = Math.max(1, Math.ceil((maxGX + 64) * dirtyCellInv) + 2);
  const dirtyRows = Math.max(1, Math.ceil((maxGY + 64) * dirtyCellInv) + 2);
  const idxList = new Int32Array(nTotal);
  let idxLen = 0;
  if (inWin) {
    idxLen = winIdx.length;
    for (let wi = 0; wi < idxLen; wi += 1) idxList[wi] = winIdx[wi];
  } else {
    idxLen = nTotal;
    for (let i = 0; i < nTotal; i += 1) idxList[i] = i;
  }
  const state: PruneRoadState = {
    layout,
    walls,
    gates,
    wallRingsOpen,
    snapCtxInit: false,
    wallLines: [],
    waterCaches: [],
    lmPolys: [],
    balconyDisks: [],
    hasSeedDirty,
    workStreets,
    nTotal,
    boxes,
    boxMinX,
    boxMinY,
    boxMaxX,
    boxMaxY,
    wMinX,
    wMaxX,
    wMinY,
    wMaxY,
    inWin,
    allInserted: !hasSeedDirty,
    winIdx,
    extraHalos,
    stGrid: new FlatSpatialGrid<number>(Math.ceil(maxGX + 64), Math.ceil(maxGY + 64), 14),
    dead: new Uint8Array(nTotal),
    clean: new Uint8Array(nTotal),
    isFineArr: new Uint8Array(nTotal),
    isPassageArr: new Uint8Array(nTotal),
    isElevatedArr: new Uint8Array(nTotal),
    isBackboneArr: new Uint8Array(nTotal),
    isMultiSegArr: new Uint8Array(nTotal),
    segAx: new Float64Array(nTotal),
    segAy: new Float64Array(nTotal),
    segBx: new Float64Array(nTotal),
    segBy: new Float64Array(nTotal),
    ptsArr,
    halfWArr: new Float64Array(nTotal),
    maxHalfW: 0,
    isQuayArr: new Uint8Array(nTotal),
    isProtArr: new Uint8Array(nTotal),
    isSubArr: new Uint8Array(nTotal),
    idxList,
    idxLen,
    arterialIdx: [],
    stVisit: new Int32Array(Math.max(1, nTotal)),
    stStamp: 0,
    dirtyCellInv,
    dirtyCols,
    dirtyMaxC: dirtyCols - 1,
    dirtyMaxR: dirtyRows - 1,
    dirtyGrid: new Uint8Array(dirtyCols * dirtyRows),
    anyChangedOverall: false,
    allChgMinX: Infinity,
    allChgMinY: Infinity,
    allChgMaxX: -Infinity,
    allChgMaxY: -Infinity,
  };
  if (inWin) {
    for (let wi = 0; wi < winIdx.length; wi += 1) pruneInitStreetMeta(state, winIdx[wi]);
  } else {
    for (let i = 0; i < nTotal; i += 1) pruneInitStreetMeta(state, i);
  }
  if (hasSeedDirty) {
    for (let si = 0; si < seedDirtyBoxes!.length; si += 1) {
      pruneStampDirtyGrid(state, seedDirtyBoxes![si], 1);
    }
  }
  for (let pass = 0; pass < 16; pass += 1) {
    const changed = pruneFixpointPass(state, pass);
    if (changed) state.anyChangedOverall = true;
    else break;
  }
  if (hasSeedDirty && !state.anyChangedOverall) return;

  pruneRunBfs(state);

  const finalStreets: StreetSegment[] = [];
  for (let i = 0; i < nTotal; i += 1) {
    if (!state.dead[i]) finalStreets.push(workStreets[i]);
  }
  layout.streets = finalStreets;
}

/**
 * Phase 17 Micro-Fix A: Seats every ground arterial endpoint terminating inside the palace ring
 * strictly flush onto a non-passage connecting street (`gap <= 0.12u`, 0 crossing overshoot) or
 * flush on a plaza boundary edge (`<= 0.65u`, never poking deep inside a plaza).
 */
export interface PalaceClearCtx {
  layout: StreetLayoutScene;
  walls: readonly StreetWallRing[];
  init: boolean;
  wallLines: Array<{ line: Vec2[]; half: number; box: BBox4 }>;
  waterCaches: PolyCache[];
  lmPolys: Array<{ poly: Vec2[]; box: BBox4 }>;
  balconyDisks: Array<{ center: Vec2; radius: number }>;
}

export function palaceSegClear(ctx: PalaceClearCtx, a: Vec2, b: Vec2, halfW: number): boolean {
  if (!ctx.init) {
    ctx.init = true;
    for (let wi = 0; wi < ctx.walls.length; wi += 1) {
      const w = ctx.walls[wi];
      const segs = w.segments && w.segments.length > 0 ? w.segments : [closeRing(stripClosingDuplicate(w.outerRing))];
      for (let si = 0; si < segs.length; si += 1) {
        ctx.wallLines.push({ line: segs[si], half: w.thickness * 0.5, box: bboxOfPts(segs[si]) });
      }
    }
    ctx.waterCaches = ctx.layout.waterFeatures.map((wf) => buildPolyCache(wf.polygon)).filter((c) => c.open.length >= 3);
    ctx.lmPolys = (ctx.layout.landmarks ?? [])
      .flatMap((lm) => [lm.footprint, ...(lm.wings ?? [])])
      .map((p) => stripClosingDuplicate(p))
      .filter((p) => p.length >= 3)
      .map((poly) => ({ poly, box: bboxOfPts(poly) }));
    const mpu = ctx.layout.metersPerUnit ?? 5;
    for (let si = 0; si < ctx.layout.streets.length; si += 1) {
      const st = ctx.layout.streets[si];
      const isElev = Boolean(st.elevated) || st.style === 'monumental_bridge' || st.style === 'viaduct';
      if (isElev && st.points.length >= 2) {
        ctx.balconyDisks.push(...computeMonumentalOverlookDisks(st.points, st.width, mpu));
      }
    }
  }
  const steps = Math.max(3, Math.ceil(dist(a, b) / 1.8));
  const waterCaches = ctx.waterCaches;
  const wallLines = ctx.wallLines;
  const lmPolys = ctx.lmPolys;
  const balconyDisks = ctx.balconyDisks;
  for (let s = 1; s <= steps; s += 1) {
    const t = s / steps;
    const px = a[0] + (b[0] - a[0]) * t;
    const py = a[1] + (b[1] - a[1]) * t;
    const waterPad = s >= steps - 1 ? 0.45 : halfW + 0.25;
    if (pointInAnyWater(px, py, waterCaches, waterPad)) return false;
    for (let wi = 0; wi < wallLines.length; wi += 1) {
      const wl = wallLines[wi];
      const need = wl.half + halfW + 3.2;
      if (px < wl.box.minX - need || px > wl.box.maxX + need || py < wl.box.minY - need || py > wl.box.maxY + need) continue;
      if (minDistToPolylineXY(px, py, wl.line) < need) return false;
    }
    for (let li = 0; li < lmPolys.length; li += 1) {
      const lp = lmPolys[li];
      const need = halfW + 3.15;
      if (px < lp.box.minX - need || px > lp.box.maxX + need || py < lp.box.minY - need || py > lp.box.maxY + need) continue;
      if (pointToPolyDistance(px, py, lp.poly) < need) return false;
    }
    for (let di = 0; di < balconyDisks.length; di += 1) {
      const dk = balconyDisks[di];
      const need = dk.radius + halfW + 1.4;
      const dx = px - dk.center[0];
      const dy = py - dk.center[1];
      if (dx * dx + dy * dy < need * need) return false;
    }
  }
  return true;
}

export function checkArterialEndSeating(
  st: StreetSegment,
  ep: Vec2,
  prev: Vec2,
  nonPassageTargets: ReadonlyArray<{ st: StreetSegment; box: BBox4 }>,
  npGrid: FlatSpatialGrid<number>,
  npVisit: Int32Array,
  stampRef: { v: number },
  plazas: ReadonlyArray<{ open: Vec2[]; box: BBox4 }>,
): { seated: boolean; vPartnerId: string | null } {
  for (let pi = 0; pi < plazas.length; pi += 1) {
    const pr = plazas[pi];
    if (ep[0] < pr.box.minX - 0.8 || ep[0] > pr.box.maxX + 0.8 || ep[1] < pr.box.minY - 0.8 || ep[1] > pr.box.maxY + 0.8) continue;
    if (minDistToOpenRing(ep[0], ep[1], pr.open) <= 0.65) return { seated: true, vPartnerId: null };
  }
  const segMinX = ep[0] < prev[0] ? ep[0] : prev[0];
  const segMaxX = ep[0] > prev[0] ? ep[0] : prev[0];
  const segMinY = ep[1] < prev[1] ? ep[1] : prev[1];
  const segMaxY = ep[1] > prev[1] ? ep[1] : prev[1];
  const ux0 = ep[0] - prev[0];
  const uy0 = ep[1] - prev[1];
  const ul0 = Math.hypot(ux0, uy0) || 1;
  const ux = ux0 / ul0;
  const uy = uy0 / ul0;
  let vPartnerId: string | null = null;
  stampRef.v += 1;
  const curStp = stampRef.v;
  const gInv = npGrid.invCell;
  const gCols = npGrid.cols;
  const gMaxC = gCols - 1;
  const gMaxR = npGrid.rows - 1;
  const gCells = npGrid.cells;
  const qPad = 5.0;
  const fx0 = (ep[0] - qPad) * gInv;
  const fx1 = (ep[0] + qPad) * gInv;
  const fy0 = (ep[1] - qPad) * gInv;
  const fy1 = (ep[1] + qPad) * gInv;
  const c0 = fx0 <= 0 ? 0 : fx0 >= gMaxC ? gMaxC : fx0 | 0;
  const c1 = fx1 <= 0 ? 0 : fx1 >= gMaxC ? gMaxC : fx1 | 0;
  const r0 = fy0 <= 0 ? 0 : fy0 >= gMaxR ? gMaxR : fy0 | 0;
  const r1 = fy1 <= 0 ? 0 : fy1 >= gMaxR ? gMaxR : fy1 | 0;
  for (let gr = r0; gr <= r1; gr += 1) {
    const rowOff = gr * gCols;
    for (let gc = c0; gc <= c1; gc += 1) {
      const bucket = gCells[rowOff + gc];
      if (!bucket) continue;
      for (let bi = 0; bi < bucket.length; bi += 1) {
        const ti = bucket[bi];
        if (npVisit[ti] === curStp) continue;
        npVisit[ti] = curStp;
        const { st: o, box: ob } = nonPassageTargets[ti];
        if (o.id === st.id) continue;
        const oHalf = o.width * 0.5;
        const pad = oHalf + 0.5;
        if (segMaxX + pad < ob.minX || segMinX - pad > ob.maxX || segMaxY + pad < ob.minY || segMinY - pad > ob.maxY) continue;
        let minGap = Infinity;
        let overshoots = false;
        for (let k = 1; k < o.points.length; k += 1) {
          const oa = o.points[k - 1];
          const obPt = o.points[k];
          const d = Math.sqrt(pointToSegDistSq(ep[0], ep[1], oa[0], oa[1], obPt[0], obPt[1]));
          if (d - oHalf < minGap) minGap = d - oHalf;
          const hit = properCrossPoint(prev, ep, oa, obPt);
          if (hit && dist(ep, hit) > oHalf + 0.10) {
            overshoots = true;
          }
        }
        if (minGap <= 0.15 && !overshoots) {
          const op0 = o.points[0];
          const op1 = o.points[o.points.length - 1];
          const d0 = dist(ep, op0);
          const d1 = dist(ep, op1);
          const endTol = Math.max(st.width, o.width) * 0.5 + 3.5;
          if (d0 <= endTol || d1 <= endTol) {
            const oEp = d0 <= d1 ? op0 : op1;
            const oPrev = d0 <= d1 ? o.points[1] : o.points[o.points.length - 2];
            const vx0 = oEp[0] - oPrev[0];
            const vy0 = oEp[1] - oPrev[1];
            const vl0 = Math.hypot(vx0, vy0) || 1;
            const dot = ux * (vx0 / vl0) + uy * (vy0 / vl0);
            if (dot > 0.45) {
              vPartnerId = o.id;
              continue;
            }
          }
          return { seated: true, vPartnerId: null };
        }
      }
    }
  }
  return { seated: false, vPartnerId };
}

export function seatUnseatedArterialTermini(layout: StreetLayoutScene): BBox4[] {
  if (layout.morphology === 'imperial_grid') return [];
  const walls = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  if (walls.length === 0) return [];
  const outerRing = stripClosingDuplicate(walls[0].outerRing);
  if (outerRing.length < 3) return [];
  const outerCache = buildPolyCache(outerRing);
  const allGates: Vec2[] = [];
  for (let wi = 0; wi < walls.length; wi += 1) {
    for (let gi = 0; gi < walls[wi].gates.length; gi += 1) allGates.push(walls[wi].gates[gi].position);
  }
  const lmCenters: Vec2[] = [];
  for (const lm of layout.landmarks ?? []) {
    if (lm.position) lmCenters.push(lm.position);
  }
  const nearMajorLandmark = (p: Vec2): boolean => {
    for (let li = 0; li < lmCenters.length; li += 1) {
      const dx = lmCenters[li][0] - p[0];
      const dy = lmCenters[li][1] - p[1];
      if (dx * dx + dy * dy <= 70 * 70) return true;
    }
    return false;
  };
  const candArterials: StreetSegment[] = [];
  for (let si = 0; si < layout.streets.length; si += 1) {
    const st = layout.streets[si];
    if (
      st.elevated ||
      st.points.length < 2 ||
      st.id.startsWith('st-ext-') ||
      st.id.startsWith('st-rail-ext-') ||
      st.id.startsWith('st-bridge-')
    ) {
      continue;
    }
    const isArt = st.kind === 'arterial';
    const isWideLmStreet = st.kind === 'street' && st.width >= 4.05;
    if (!isArt && !isWideLmStreet) continue;
    const p0 = st.points[0];
    const p1 = st.points[st.points.length - 1];
    if (!pointInPolyCache(p0[0], p0[1], outerCache) && !pointInPolyCache(p1[0], p1[1], outerCache)) continue;
    if (isArt || nearMajorLandmark(p0) || nearMajorLandmark(p1)) {
      candArterials.push(st);
    }
  }
  if (candArterials.length === 0) return [];

  const plazas: Array<{ open: Vec2[]; box: BBox4 }> = [];
  for (let bi = 0; bi < layout.blocks.length; bi += 1) {
    const b = layout.blocks[bi];
    if (b.kind !== 'plaza') continue;
    const open = stripClosingDuplicate(b.polygon);
    if (open.length >= 3) plazas.push({ open, box: bboxOfPts(open) });
  }
  const nonPassageTargets: Array<{ st: StreetSegment; box: BBox4 }> = [];
  const targetIdxById = new Map<string, number>();
  const npGrid = new FlatSpatialGrid<number>(Math.max(1664, outerCache.maxX + 128), Math.max(1064, outerCache.maxY + 128), 48);
  for (let si = 0; si < layout.streets.length; si += 1) {
    const s = layout.streets[si];
    if (s.elevated || s.kind === 'passage' || s.points.length < 2) continue;
    const box = bboxOfPts(s.points);
    const idx = nonPassageTargets.length;
    nonPassageTargets.push({ st: s, box });
    targetIdxById.set(s.id, idx);
    npGrid.insert(box.minX, box.minY, box.maxX, box.maxY, idx);
  }
  const npVisit = new Int32Array(Math.max(1, nonPassageTargets.length));
  const npStamp = { v: 0 };

  const clearCtx: PalaceClearCtx = {
    layout,
    walls,
    init: false,
    wallLines: [],
    waterCaches: [],
    lmPolys: [],
    balconyDisks: [],
  };
  const modBoxes: BBox4[] = [];
  const recordMod = (st: StreetSegment, a: Vec2, b: Vec2): void => {
    const tidx = targetIdxById.get(st.id);
    if (tidx !== undefined) {
      const nb = bboxOfPts(st.points);
      nonPassageTargets[tidx].box = nb;
      npGrid.insert(nb.minX, nb.minY, nb.maxX, nb.maxY, tidx);
    }
    modBoxes.push({
      minX: Math.min(a[0], b[0]) - 14,
      minY: Math.min(a[1], b[1]) - 14,
      maxX: Math.max(a[0], b[0]) + 14,
      maxY: Math.max(a[1], b[1]) + 14,
    });
  };
  const collapseShortEnds = (pts: Vec2[]): void => {
    while (pts.length > 2 && dist(pts[0], pts[1]) < 0.25) pts.splice(1, 1);
    while (pts.length > 2 && dist(pts[pts.length - 1], pts[pts.length - 2]) < 0.25) pts.splice(pts.length - 2, 1);
  };

  for (let ai = 0; ai < candArterials.length; ai += 1) {
    const st = candArterials[ai];
    for (let endIdx = 0; endIdx < 2; endIdx += 1) {
      const atStart = endIdx === 0;
      if (st.points.length < 2) break;
      const ep = atStart ? st.points[0] : st.points[st.points.length - 1];
      const prev = atStart ? st.points[1] : st.points[st.points.length - 2];
      if (pruneNearBorder(ep) || !pointInPolyCache(ep[0], ep[1], outerCache)) continue;
      if (st.kind !== 'arterial' && !nearMajorLandmark(ep)) continue;
      let nearGate = false;
      for (let gi = 0; gi < allGates.length; gi += 1) {
        if (dist(allGates[gi], ep) <= 12) {
          nearGate = true;
          break;
        }
      }
      if (nearGate) continue;
      const seatCheck = checkArterialEndSeating(st, ep, prev, nonPassageTargets, npGrid, npVisit, npStamp, plazas);
      if (seatCheck.seated) continue;
      const vPartnerId = seatCheck.vPartnerId;

      let fixed = false;
      const segCount = st.points.length - 1;
      if (!vPartnerId) {
        let walked = 0;
        for (let step = 0; step < segCount && walked < 48; step += 1) {
          const segIdx = atStart ? step : segCount - 1 - step;
          const a = st.points[segIdx];
          const b = st.points[segIdx + 1];
          walked += dist(a, b);
          if (!pointInPolyCache(a[0], a[1], outerCache) && !pointInPolyCache(b[0], b[1], outerCache)) break;
          let bestHit: Vec2 | null = null;
          let bestDistToEp = Infinity;
          const aMinX = a[0] < b[0] ? a[0] : b[0];
          const aMaxX = a[0] > b[0] ? a[0] : b[0];
          const aMinY = a[1] < b[1] ? a[1] : b[1];
          const aMaxY = a[1] > b[1] ? a[1] : b[1];
          for (let ti = 0; ti < nonPassageTargets.length; ti += 1) {
            const { st: o, box: ob } = nonPassageTargets[ti];
            if (o.id === st.id) continue;
            if (aMaxX < ob.minX || aMinX > ob.maxX || aMaxY < ob.minY || aMinY > ob.maxY) continue;
            for (let k = 1; k < o.points.length; k += 1) {
              const hit = properCrossPoint(a, b, o.points[k - 1], o.points[k]);
              if (!hit) continue;
              const dEp = dist(hit, ep);
              if (dEp < bestDistToEp) {
                bestDistToEp = dEp;
                bestHit = roundPt(hit);
              }
            }
          }
          if (bestHit) {
            st.points = atStart ? [bestHit, ...st.points.slice(segIdx + 1)] : [...st.points.slice(0, segIdx + 1), bestHit];
            collapseShortEnds(st.points);
            recordMod(st, ep, bestHit);
            fixed = true;
            break;
          }
        }
      }
      if (fixed) continue;

      const ux0 = ep[0] - prev[0];
      const uy0 = ep[1] - prev[1];
      const ul0 = Math.hypot(ux0, uy0) || 1;
      const ux = ux0 / ul0;
      const uy = uy0 / ul0;
      const halfW = st.width * 0.5;
      const prev2 = st.points.length >= 3 ? (atStart ? st.points[2] : st.points[st.points.length - 3]) : null;
      const canReplaceEnd = (q: Vec2): boolean => {
        if (dist(prev, q) < 2.0) return false;
        if (prev2) {
          const p1x = prev[0] - prev2[0];
          const p1y = prev[1] - prev2[1];
          const p2x = q[0] - prev[0];
          const p2y = q[1] - prev[1];
          const l1 = Math.hypot(p1x, p1y);
          const l2p = Math.hypot(p2x, p2y);
          if (l1 > 1e-6 && l2p > 1e-6 && (p1x * p2x + p1y * p2y) / (l1 * l2p) < -0.1) return false;
        }
        return palaceSegClear(clearCtx, prev, q, halfW);
      };
      const candTargets: Array<{ pt: Vec2; d: number; score: number; isPlaza: boolean }> = [];
      let bestRoadSnap: Vec2 | null = null;
      let bestRoadD = Infinity;
      let bestRoadScore = 88;
      let bestRoadCos = 1;
      let bestRoadReplaceOnly = false;
      let bestPlazaSnap: Vec2 | null = null;
      let bestPlazaD = Infinity;
      let bestPlazaScore = 88;
      let bestPlazaCos = 1;
      const considerCandidate = (qRaw: Vec2, targetKind: 'major' | 'alley' | 'plaza'): void => {
        const d = dist(ep, qRaw);
        if (d < 0.15 || d >= 72) return;
        const fwdCos = ((qRaw[0] - ep[0]) * ux + (qRaw[1] - ep[1]) * uy) / d;
        const isPlaza = targetKind === 'plaza';
        // Strictly forbid sharp > 95 deg backward snaps (and > 70 deg plaza-corner hooks!)
        if (isPlaza && fwdCos < 0.34) return;
        const q = roundPt(qRaw);
        let replaceOnly = false;
        if (fwdCos < -0.1) {
          if (d > 3.2 || !canReplaceEnd(q)) return;
          replaceOnly = true;
        }
        const score =
          d +
          (fwdCos < 0.34 ? 22 : fwdCos < 0.7 ? 6 : 0) +
          (isPlaza ? 36 : targetKind === 'alley' ? 18 : 0);
        if (!replaceOnly && d >= 2.5 && pointInPolyCache(q[0], q[1], outerCache)) {
          candTargets.push({ pt: q, d, score, isPlaza });
        }
        if (d < 68) {
          if (!isPlaza) {
            if (score < bestRoadScore && (replaceOnly || palaceSegClear(clearCtx, ep, q, halfW))) {
              bestRoadScore = score;
              bestRoadD = d;
              bestRoadSnap = q;
              bestRoadCos = fwdCos;
              bestRoadReplaceOnly = replaceOnly;
            }
          } else if (!bestRoadSnap && score < bestPlazaScore && palaceSegClear(clearCtx, ep, q, halfW)) {
            bestPlazaScore = score;
            bestPlazaD = d;
            bestPlazaSnap = q;
            bestPlazaCos = fwdCos;
          }
        }
      };

      npStamp.v += 1;
      const candStp = npStamp.v;
      const cgInv = npGrid.invCell;
      const cgCols = npGrid.cols;
      const cgMaxC = cgCols - 1;
      const cgMaxR = npGrid.rows - 1;
      const cgCells = npGrid.cells;
      const cfx0 = (ep[0] - 72) * cgInv;
      const cfx1 = (ep[0] + 72) * cgInv;
      const cfy0 = (ep[1] - 72) * cgInv;
      const cfy1 = (ep[1] + 72) * cgInv;
      const cc0 = cfx0 <= 0 ? 0 : cfx0 >= cgMaxC ? cgMaxC : cfx0 | 0;
      const cc1 = cfx1 <= 0 ? 0 : cfx1 >= cgMaxC ? cgMaxC : cfx1 | 0;
      const cr0 = cfy0 <= 0 ? 0 : cfy0 >= cgMaxR ? cgMaxR : cfy0 | 0;
      const cr1 = cfy1 <= 0 ? 0 : cfy1 >= cgMaxR ? cgMaxR : cfy1 | 0;
      for (let gr = cr0; gr <= cr1; gr += 1) {
        const rowOff = gr * cgCols;
        for (let gc = cc0; gc <= cc1; gc += 1) {
          const bucket = cgCells[rowOff + gc];
          if (!bucket) continue;
          for (let bi = 0; bi < bucket.length; bi += 1) {
            const ti = bucket[bi];
            if (npVisit[ti] === candStp) continue;
            npVisit[ti] = candStp;
            const { st: o, box: ob } = nonPassageTargets[ti];
            if (o.id === st.id || o.id === vPartnerId) continue;
            if (ep[0] < ob.minX - 72 || ep[0] > ob.maxX + 72 || ep[1] < ob.minY - 72 || ep[1] > ob.maxY + 72) continue;
            const oKind: 'major' | 'alley' = o.kind === 'alley' ? 'alley' : 'major';
            for (let k = 1; k < o.points.length; k += 1) {
              considerCandidate(closestPointOnSeg(ep, o.points[k - 1], o.points[k]), oKind);
            }
          }
        }
      }
      if (!bestRoadSnap) {
        for (let pi = 0; pi < plazas.length; pi += 1) {
          const pr = plazas[pi];
          if (ep[0] < pr.box.minX - 72 || ep[0] > pr.box.maxX + 72 || ep[1] < pr.box.minY - 72 || ep[1] > pr.box.maxY + 72) continue;
          const pl = pr.open;
          for (let k = 0; k < pl.length; k += 1) {
            considerCandidate(closestPointOnSeg(ep, pl[k], pl[(k + 1) % pl.length]), 'plaza');
          }
        }
      }
      const bestSnap = bestRoadSnap ?? bestPlazaSnap;
      const bestSnapD = bestRoadSnap ? bestRoadD : bestPlazaD;
      const bestSnapCos = bestRoadSnap ? bestRoadCos : bestPlazaCos;
      const bestReplaceOnly = bestRoadSnap ? bestRoadReplaceOnly : false;
      if (bestSnap) {
        const wantReplace = bestReplaceOnly || bestSnapD <= 3.2 || (bestSnapCos >= 0.96 && bestSnapD <= 18);
        if (wantReplace && (bestReplaceOnly || canReplaceEnd(bestSnap))) {
          if (atStart) st.points[0] = bestSnap;
          else st.points[st.points.length - 1] = bestSnap;
          collapseShortEnds(st.points);
          recordMod(st, ep, bestSnap);
          continue;
        }
        if (!bestReplaceOnly && bestSnapCos >= -0.1) {
          if (atStart) st.points.unshift(bestSnap);
          else st.points.push(bestSnap);
          collapseShortEnds(st.points);
          recordMod(st, ep, bestSnap);
          continue;
        }
      }

      candTargets.sort((a, b) => a.score - b.score);
      let bestDoglegElb: Vec2 | null = null;
      let bestDoglegQ: Vec2 | null = null;
      let bestDoglegScore = Infinity;
      const maxCand = Math.min(12, candTargets.length);
      for (let ci = 0; ci < maxCand; ci += 1) {
        const cand = candTargets[ci];
        if (cand.score >= bestDoglegScore) break;
        const q = cand.pt;
        const fwd = (q[0] - ep[0]) * ux + (q[1] - ep[1]) * uy;
        const lat = (q[0] - ep[0]) * -uy + (q[1] - ep[1]) * ux;
        const fHalf = Math.max(8, fwd * 0.45);
        const fMid = Math.max(10, fwd * 0.5);
        const latSide = lat >= 0 ? Math.max(lat, 20) : Math.min(lat, -20);
        const elbows: Vec2[] = [
          roundPt([ep[0] + ux * fHalf - uy * (lat * 0.85), ep[1] + uy * fHalf + ux * (lat * 0.85)]),
          roundPt([ep[0] + ux * fMid - uy * latSide, ep[1] + uy * fMid + ux * latSide]),
          roundPt([ep[0] + ux * 16 - uy * 20, ep[1] + uy * 16 + ux * 20]),
          roundPt([ep[0] + ux * 16 + uy * 20, ep[1] + uy * 16 - ux * 20]),
          roundPt([q[0], ep[1]]),
          roundPt([ep[0], q[1]]),
          roundPt([(ep[0] + q[0]) * 0.5, ep[1] - 16]),
          roundPt([(ep[0] + q[0]) * 0.5, ep[1] + 16]),
          roundPt([ep[0] - 16, (ep[1] + q[1]) * 0.5]),
          roundPt([ep[0] + 16, (ep[1] + q[1]) * 0.5]),
        ];
        for (let ei = 0; ei < elbows.length; ei += 1) {
          const elb = elbows[ei];
          const ed = dist(ep, elb);
          if (ed < 2.5) continue;
          const qd = dist(elb, q);
          if (qd < 2.5) continue;
          const e2x = (elb[0] - ep[0]) / ed;
          const e2y = (elb[1] - ep[1]) / ed;
          // Strictly forbid > 95 deg at BOTH turns (ep -> elb AND elb -> q) AND forbid U-turn reversals vs heading u!
          const eCos = e2x * ux + e2y * uy;
          if (eCos < -0.1) continue;
          const q2x = (q[0] - elb[0]) / qd;
          const q2y = (q[1] - elb[1]) / qd;
          const qCos = q2x * e2x + q2y * e2y;
          if (qCos < -0.1) continue;
          const qHeadingCos = q2x * ux + q2y * uy;
          if (qHeadingCos < -0.1) continue;
          if (cand.isPlaza && (eCos < 0.34 || qCos < 0.34)) continue;
          const dScore =
            cand.score +
            (ed + qd - cand.d) * 0.8 +
            (eCos < 0.34 ? 18 : 0) +
            (qCos < 0.34 ? 18 : 0);
          if (dScore >= bestDoglegScore) continue;
          if (
            pointInPolyCache(elb[0], elb[1], outerCache) &&
            palaceSegClear(clearCtx, ep, elb, halfW) &&
            palaceSegClear(clearCtx, elb, q, halfW)
          ) {
            bestDoglegScore = dScore;
            bestDoglegElb = elb;
            bestDoglegQ = q;
          }
        }
      }
      if (bestDoglegElb && bestDoglegQ) {
        if (atStart) st.points.unshift(bestDoglegQ, bestDoglegElb);
        else st.points.push(bestDoglegElb, bestDoglegQ);
        collapseShortEnds(st.points);
        recordMod(st, ep, bestDoglegQ);
        continue;
      }

      // Final fallback: trim cleanly back to the nearest real non-passage junction or wall gate along `st`.
      let trimmedPt: Vec2 | null = null;
      let trimmedSegIdx = -1;
      for (let step = 0; step < segCount; step += 1) {
        const segIdx = atStart ? step : segCount - 1 - step;
        const a = st.points[segIdx];
        const b = st.points[segIdx + 1];
        const aMinX = Math.min(a[0], b[0]);
        const aMaxX = Math.max(a[0], b[0]);
        const aMinY = Math.min(a[1], b[1]);
        const aMaxY = Math.max(a[1], b[1]);
        let bestDToEp = Infinity;
        let candHit: Vec2 | null = null;
        for (let ti = 0; ti < nonPassageTargets.length; ti += 1) {
          const { st: o, box: ob } = nonPassageTargets[ti];
          if (o.id === st.id || o.id === vPartnerId) continue;
          const tol = Math.max(halfW, o.width * 0.5) + 1.5;
          if (aMaxX + tol < ob.minX || aMinX - tol > ob.maxX || aMaxY + tol < ob.minY || aMinY - tol > ob.maxY) continue;
          for (let k = 1; k < o.points.length; k += 1) {
            const oa = o.points[k - 1];
            const obPt = o.points[k];
            const dSq = segSegDistSqXY(a[0], a[1], b[0], b[1], oa[0], oa[1], obPt[0], obPt[1]);
            if (dSq > tol * tol) continue;
            const arcT = segSegClosestArcT(a[0], a[1], b[0], b[1], oa[0], oa[1], obPt[0], obPt[1]);
            const hit: Vec2 = roundPt([a[0] + (b[0] - a[0]) * arcT, a[1] + (b[1] - a[1]) * arcT]);
            const dEp = dist(hit, ep);
            if (dEp > 1.0 && dEp < bestDToEp) {
              bestDToEp = dEp;
              candHit = hit;
            }
          }
        }
        for (let gi = 0; gi < allGates.length; gi += 1) {
          const g = allGates[gi];
          if (Math.sqrt(pointToSegDistSq(g[0], g[1], a[0], a[1], b[0], b[1])) <= 10) {
            const hit = roundPt(closestPointOnSeg(g, a, b));
            const dEp = dist(hit, ep);
            if (dEp > 1.0 && dEp < bestDToEp) {
              bestDToEp = dEp;
              candHit = hit;
            }
          }
        }
        if (candHit) {
          trimmedPt = candHit;
          trimmedSegIdx = segIdx;
          break;
        }
      }
      if (trimmedPt && trimmedSegIdx >= 0) {
        const nextPts = atStart
          ? [trimmedPt, ...st.points.slice(trimmedSegIdx + 1)]
          : [...st.points.slice(0, trimmedSegIdx + 1), trimmedPt];
        collapseShortEnds(nextPts);
        if (nextPts.length >= 2 && polylineLength(nextPts) >= 12) {
          st.points = nextPts;
          recordMod(st, ep, trimmedPt);
        }
      }
    }
  }
  return modBoxes;
}

/**
 * Removes degenerate hairpin fold-backs (`cos < -0.5` / `> 120°` at endpoints, `cos < -0.85`
 * anywhere), zero-length duplicate vertices, redundant short collinear stubs, and extreme
 * adjacent-segment length jumps (`> 3.2×`) that would cause uniform Catmull-Rom smoothing
 * (`smoothRoutePolyline`) to overshoot past a butt-capped terminus and draw a semicircular
 * `U`-blister with `lineJoin = 'round'`.
 */
export function sanitizeStreetHairpins(streets: StreetSegment[]): void {
  for (let si = 0; si < streets.length; si += 1) {
    const st = streets[si];
    if (st.elevated || st.points.length < 3) continue;
    const pts = st.points;
    let changed = true;
    while (changed && pts.length >= 3) {
      changed = false;
      for (let k = pts.length - 1; k >= 1; k -= 1) {
        const dx = pts[k][0] - pts[k - 1][0];
        const dy = pts[k][1] - pts[k - 1][1];
        if (dx * dx + dy * dy < 0.04 && pts.length > 2) {
          pts.splice(k, 1);
          changed = true;
        }
      }
      for (let k = 1; k < pts.length - 1; k += 1) {
        const v1x = pts[k][0] - pts[k - 1][0];
        const v1y = pts[k][1] - pts[k - 1][1];
        const v2x = pts[k + 1][0] - pts[k][0];
        const v2y = pts[k + 1][1] - pts[k][1];
        const l1Sq = v1x * v1x + v1y * v1y;
        const l2Sq = v2x * v2x + v2y * v2y;
        if (l1Sq > 1e-8 && l2Sq > 1e-8) {
          const dot = v1x * v2x + v1y * v2y;
          const isEndAdj = k === 1 || k === pts.length - 2;
          const cosSqThresh = isEndAdj ? 0.25 : 0.7225;
          if (dot < 0 && dot * dot > cosSqThresh * l1Sq * l2Sq) {
            if (k === 1 && l1Sq < l2Sq) pts.shift();
            else if (k === pts.length - 2 && l2Sq < l1Sq) pts.pop();
            else pts.splice(k, 1);
            changed = true;
            break;
          }
          // Collapse redundant collinear short stub vertices (e.g. straight 3u snap after 120u span)
          const minSq = l1Sq < l2Sq ? l1Sq : l2Sq;
          const maxSq = l1Sq > l2Sq ? l1Sq : l2Sq;
          if (maxSq > 9.0 * minSq && dot > 0 && dot * dot >= 0.9604 * l1Sq * l2Sq) {
            const cx = pts[k + 1][0] - pts[k - 1][0];
            const cy = pts[k + 1][1] - pts[k - 1][1];
            const cSq = cx * cx + cy * cy;
            if (cSq > 1e-8) {
              const cross = v1x * cy - v1y * cx;
              if (cross * cross <= 0.1225 * cSq) {
                pts.splice(k, 1);
                changed = true;
                break;
              }
            }
          }
        }
      }
    }
    // Guard uniform Catmull-Rom monotonicity: ensure no remaining bend has adjacent segment ratio > 3.2x
    // by inserting exact collinear guard points along the longer segment (0.000u path deviation!).
    let guardInserts = 0;
    while (pts.length >= 3 && guardInserts < 10) {
      let inserted = false;
      for (let k = 1; k < pts.length - 1; k += 1) {
        const v1x = pts[k][0] - pts[k - 1][0];
        const v1y = pts[k][1] - pts[k - 1][1];
        const v2x = pts[k + 1][0] - pts[k][0];
        const v2y = pts[k + 1][1] - pts[k][1];
        const l1Sq = v1x * v1x + v1y * v1y;
        const l2Sq = v2x * v2x + v2y * v2y;
        if (l1Sq <= 1e-8 || l2Sq <= 1e-8) continue;
        if (l1Sq > 10.24 * l2Sq) {
          const l1 = Math.sqrt(l1Sq);
          const l2 = Math.sqrt(l2Sq);
          const step = Math.min(l1 * 0.5, l2 * 2.5);
          const t = step / l1;
          pts.splice(k, 0, roundPt([pts[k][0] - v1x * t, pts[k][1] - v1y * t]));
          inserted = true;
          guardInserts += 1;
          break;
        }
        if (l2Sq > 10.24 * l1Sq) {
          const l1 = Math.sqrt(l1Sq);
          const l2 = Math.sqrt(l2Sq);
          const step = Math.min(l2 * 0.5, l1 * 2.5);
          const t = step / l2;
          pts.splice(k + 1, 0, roundPt([pts[k][0] + v2x * t, pts[k][1] + v2y * t]));
          inserted = true;
          guardInserts += 1;
          break;
        }
      }
      if (!inserted) break;
    }
  }
}

/**
 * Phase 17 Micro-Fix B: Calibrates EVERY canal bridge (`wf.kind === 'canal'`) and `st-bridge-*`
 * deck segment so both abutments sit strictly DRY outside canal water AND seat flush (`<= 0.15u`)
 * directly on connecting vehicular riverbank roads (`arterial | street | alley`).
 */
export function seatCanalBridgeAbutments(layout: StreetLayoutScene): BBox4[] {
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
 * Final exact wall ↔ road contract:
 *  - ensures zero bare non-elevated water crossings first,
 *  - opens true outward-normal gates at every wall crossing with >= 28u gate/watergate spacing
 *    (snapping twin nearby crossings into one gate instead of splintering walls into stubs),
 *  - prunes every orphan ghost gate with zero traversing road/rail,
 *  - restricts parallel-run gate exemptions STRICTLY to the street actually traversing that gate,
 *  - removes tiny disconnected orphan road pills.
 */
export interface EnforceWallBand {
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

export function enforceWallGatePass(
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
              if (!isOrth) {
                st.points.splice(j, 0, roundPt(nearExisting.position));
                streetBoxes[si] = bboxOfPts(st.points);
                recordTraversal(st.id, nearExisting.position);
                redirected = true;
                break;
              }
              continue;
            }
            if (wTowers.some((t) => dist(t, x) < minGateGap)) continue;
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

export function enforceWallRoadTrimPass(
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

export function enforceWallPostPass(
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
  for (let seatRound = 0; seatRound < 2; seatRound += 1) {
    const artBoxes = seatUnseatedArterialTermini(layout);
    const canalBoxes = seatCanalBridgeAbutments(layout);
    if (artBoxes.length === 0 && canalBoxes.length === 0) break;
    sanitizeStreetHairpins(layout.streets);
    const dirty: BBox4[] = [...artBoxes, ...canalBoxes];
    pruneOrphanRoadFragments(layout, dirty);
  }
  sanitizeStreetHairpins(layout.streets);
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
    if (w.bastions && w.bastions.length > 0) {
      w.bastions = w.bastions.filter(
        (b) =>
          !w.gates.some((g) => dist(b, g.position) < 20) &&
          !(w.watergateTowers ?? []).some((t) => dist(b, t) < 18),
      );
    }
  }
}

export function enforceWallRoadContract(layout: StreetLayoutScene): void {
  ensureZeroBareWaterCrossings(layout);
  const walls = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  if (walls.length === 0) {
    sanitizeStreetHairpins(layout.streets);
    pruneOrphanRoadFragments(layout);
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
}

/* -------------------------------------------------------------------------- */
/* 9. Step 6 — 6-Archetype Megacity Architecture + Poisson Clustered Ecology  */
/* -------------------------------------------------------------------------- */


/**
 * 100% Poisson-disk / polar organic clustered trees (ZERO military-parade Cartesian grid rows!):
 * - Emits `clusterId` on every organic cluster of 3–9 varied-radius touching/overlapping trees.
 * - Lush private estate clusters inside `noble_wealthy` blocks & parks/gardens.
 * - STRICTLY 0 trees inside or touching ANY `slum_tenement` block!
 * - Exact keep-out against water, walls, roads, buildings, and landmarks.
 */

export interface TreeStructObs {
  open: Vec2[];
  box: BBox4;
  margin: number;
}

export interface TreeRoadObs {
  a: Vec2;
  b: Vec2;
  half: number;
  rawHalf?: number;
  box: BBox4;
}

export interface TreePlaceState {
  width: number;
  height: number;
  maxTrees: number;
  trees: StreetTreeDot[];
  rng: Prng;
  waterCaches: readonly PolyCache[];
  wtrMinX: number;
  wtrMinY: number;
  wtrMaxX: number;
  wtrMaxY: number;
  wallSegCaches: readonly WallSegCache[];
  wallMinX: number;
  wallMinY: number;
  wallMaxX: number;
  wallMaxY: number;
  slumCaches: Array<{ open: Vec2[]; minX: number; minY: number; maxX: number; maxY: number }>;
  slumGrid: FlatSpatialGrid<number>;
  slumVisit: Int32Array;
  slMinX: number;
  slMinY: number;
  slMaxX: number;
  slMaxY: number;
  structObs: TreeStructObs[];
  structGrid: FlatSpatialGrid<number>;
  structVisit: Int32Array;
  stMinX: number;
  stMinY: number;
  stMaxX: number;
  stMaxY: number;
  roadObs: ReadonlyArray<TreeRoadObs>;
  roadGrid: FlatSpatialGrid<number>;
  roadVisit: Int32Array;
  sharedStamp: { v: number } | null;
  treeGrid: FlatSpatialGrid<number>;
  stamp: number;
  clusterSeq: number;
}

export function treeIsPosClean(
  s: TreePlaceState,
  px: number,
  py: number,
  rad: number,
  waterMargin: number,
  insideCache: PolyCache | null,
  checkSlums: boolean,
  checkWater = true,
  checkWalls = true,
  localStructs?: ReadonlyArray<TreeStructObs> | null,
  localRoads?: ReadonlyArray<TreeRoadObs> | null,
): boolean {
  if (px < 6 || px > s.width - 6 || py < 6 || py > s.height - 6) return false;
  if (insideCache && !pointInPolyCache(px, py, insideCache)) return false;

  const tGrid = s.treeGrid;
  const trInv = tGrid.invCell;
  const trCols = tGrid.cols;
  const trMaxC = trCols - 1;
  const trMaxR = tGrid.rows - 1;
  const trCells = tGrid.cells;
  const trees = s.trees;
  const tPad = rad * 2;
  const tfx0 = (px - tPad) * trInv;
  const tfx1 = (px + tPad) * trInv;
  const tfy0 = (py - tPad) * trInv;
  const tfy1 = (py + tPad) * trInv;
  const tgc0 = tfx0 <= 0 ? 0 : tfx0 >= trMaxC ? trMaxC : tfx0 | 0;
  const tgc1 = tfx1 <= 0 ? 0 : tfx1 >= trMaxC ? trMaxC : tfx1 | 0;
  const tgr0 = tfy0 <= 0 ? 0 : tfy0 >= trMaxR ? trMaxR : tfy0 | 0;
  const tgr1 = tfy1 <= 0 ? 0 : tfy1 >= trMaxR ? trMaxR : tfy1 | 0;
  for (let gr = tgr0; gr <= tgr1; gr += 1) {
    const rowOff = gr * trCols;
    for (let gc = tgc0; gc <= tgc1; gc += 1) {
      const bucket = trCells[rowOff + gc];
      if (!bucket) continue;
      for (let bi = 0; bi < bucket.length; bi += 1) {
        const other = trees[bucket[bi]];
        const minD = (rad + other.radius) * 0.58;
        const dx = px - other.position[0];
        const dy = py - other.position[1];
        if (dx * dx + dy * dy < minD * minD) return false;
      }
    }
  }

  if (
    checkSlums &&
    s.slumCaches.length > 0 &&
    px >= s.slMinX - 2 &&
    px <= s.slMaxX + 2 &&
    py >= s.slMinY - 2 &&
    py <= s.slMaxY + 2
  ) {
    const slGrid = s.slumGrid;
    const slInv = slGrid.invCell;
    const slCols = slGrid.cols;
    const slMaxC = slCols - 1;
    const slMaxR = slGrid.rows - 1;
    const slCells = slGrid.cells;
    const slumVisit = s.slumVisit;
    const slumCaches = s.slumCaches;
    const fx0 = (px - 2) * slInv;
    const fx1 = (px + 2) * slInv;
    const fy0 = (py - 2) * slInv;
    const fy1 = (py + 2) * slInv;
    const gc0 = fx0 <= 0 ? 0 : fx0 >= slMaxC ? slMaxC : fx0 | 0;
    const gc1 = fx1 <= 0 ? 0 : fx1 >= slMaxC ? slMaxC : fx1 | 0;
    const gr0 = fy0 <= 0 ? 0 : fy0 >= slMaxR ? slMaxR : fy0 | 0;
    const gr1 = fy1 <= 0 ? 0 : fy1 >= slMaxR ? slMaxR : fy1 | 0;
    const multiS = gc0 !== gc1 || gr0 !== gr1;
    let sCur = 0;
    if (multiS) {
      s.stamp += 1;
      sCur = s.stamp;
    }
    for (let gr = gr0; gr <= gr1; gr += 1) {
      const rowOff = gr * slCols;
      for (let gc = gc0; gc <= gc1; gc += 1) {
        const bucket = slCells[rowOff + gc];
        if (!bucket) continue;
        for (let bi = 0; bi < bucket.length; bi += 1) {
          const sIdx = bucket[bi];
          if (multiS) {
            if (slumVisit[sIdx] === sCur) continue;
            slumVisit[sIdx] = sCur;
          }
          const sc = slumCaches[sIdx];
          if (px < sc.minX - 2 || px > sc.maxX + 2 || py < sc.minY - 2 || py > sc.maxY + 2) continue;
          if (pointInOpenPolyXY(px, py, sc.open) || openRingWithinDist(px, py, sc.open, 1.2)) return false;
        }
      }
    }
  }
  if (
    checkWater &&
    s.waterCaches.length > 0 &&
    px + waterMargin >= s.wtrMinX &&
    px - waterMargin <= s.wtrMaxX &&
    py + waterMargin >= s.wtrMinY &&
    py - waterMargin <= s.wtrMaxY &&
    pointInAnyWater(px, py, s.waterCaches, waterMargin)
  ) {
    return false;
  }
  if (
    checkWalls &&
    s.wallSegCaches.length > 0 &&
    px + 3.6 >= s.wallMinX &&
    px - 3.6 <= s.wallMaxX &&
    py + 3.6 >= s.wallMinY &&
    py - 3.6 <= s.wallMaxY &&
    pointNearWallBuffer(px, py, s.wallSegCaches, 3.6)
  ) {
    return false;
  }

  const rNeed = rad * 0.65;
  if (localStructs !== undefined) {
    if (localStructs) {
      for (let i = 0; i < localStructs.length; i += 1) {
        const ob = localStructs[i];
        const m = ob.margin + rNeed;
        if (px < ob.box.minX - m || px > ob.box.maxX + m || py < ob.box.minY - m || py > ob.box.maxY + m) continue;
        if (pointInOpenPolyXY(px, py, ob.open) || openRingWithinDist(px, py, ob.open, m)) return false;
      }
    }
  } else if (
    s.structObs.length > 0 &&
    px >= s.stMinX - rNeed - 3 &&
    px <= s.stMaxX + rNeed + 3 &&
    py >= s.stMinY - rNeed - 3 &&
    py <= s.stMaxY + rNeed + 3
  ) {
    const stGrid = s.structGrid;
    const stInv = stGrid.invCell;
    const stCols = stGrid.cols;
    const stMaxC = stCols - 1;
    const stMaxR = stGrid.rows - 1;
    const stCells = stGrid.cells;
    const structVisit = s.structVisit;
    const structObs = s.structObs;
    const sPad = rNeed + 3;
    const fx0 = (px - sPad) * stInv;
    const fx1 = (px + sPad) * stInv;
    const fy0 = (py - sPad) * stInv;
    const fy1 = (py + sPad) * stInv;
    const gc0 = fx0 <= 0 ? 0 : fx0 >= stMaxC ? stMaxC : fx0 | 0;
    const gc1 = fx1 <= 0 ? 0 : fx1 >= stMaxC ? stMaxC : fx1 | 0;
    const gr0 = fy0 <= 0 ? 0 : fy0 >= stMaxR ? stMaxR : fy0 | 0;
    const gr1 = fy1 <= 0 ? 0 : fy1 >= stMaxR ? stMaxR : fy1 | 0;
    const multiSt = gc0 !== gc1 || gr0 !== gr1;
    let cur = 0;
    if (multiSt) {
      s.stamp += 1;
      cur = s.stamp;
    }
    for (let gr = gr0; gr <= gr1; gr += 1) {
      const rowOff = gr * stCols;
      for (let gc = gc0; gc <= gc1; gc += 1) {
        const bucket = stCells[rowOff + gc];
        if (!bucket) continue;
        for (let bi = 0; bi < bucket.length; bi += 1) {
          const idx = bucket[bi];
          if (multiSt) {
            if (structVisit[idx] === cur) continue;
            structVisit[idx] = cur;
          }
          const ob = structObs[idx];
          const m = ob.margin + rNeed;
          if (px < ob.box.minX - m || px > ob.box.maxX + m || py < ob.box.minY - m || py > ob.box.maxY + m) continue;
          if (pointInOpenPolyXY(px, py, ob.open) || openRingWithinDist(px, py, ob.open, m)) return false;
        }
      }
    }
  }
  if (localRoads !== undefined) {
    if (localRoads) {
      for (let i = 0; i < localRoads.length; i += 1) {
        const r = localRoads[i];
        const roadHalf = r.rawHalf !== undefined ? r.rawHalf + 0.9 : r.half;
        const m = roadHalf + rad * 0.45;
        if (px < r.box.minX - m || px > r.box.maxX + m || py < r.box.minY - m || py > r.box.maxY + m) continue;
        if (pointToSegDistSq(px, py, r.a[0], r.a[1], r.b[0], r.b[1]) < m * m) return false;
      }
    }
  } else if (s.roadObs.length > 0) {
    const rdGrid = s.roadGrid;
    const rdInv = rdGrid.invCell;
    const rdCols = rdGrid.cols;
    const rdMaxC = rdCols - 1;
    const rdMaxR = rdGrid.rows - 1;
    const rdCells = rdGrid.cells;
    const roadVisit = s.roadVisit;
    const roadObs = s.roadObs;
    const rPad = rad + 4;
    const fx0 = (px - rPad) * rdInv;
    const fx1 = (px + rPad) * rdInv;
    const fy0 = (py - rPad) * rdInv;
    const fy1 = (py + rPad) * rdInv;
    const gc0 = fx0 <= 0 ? 0 : fx0 >= rdMaxC ? rdMaxC : fx0 | 0;
    const gc1 = fx1 <= 0 ? 0 : fx1 >= rdMaxC ? rdMaxC : fx1 | 0;
    const gr0 = fy0 <= 0 ? 0 : fy0 >= rdMaxR ? rdMaxR : fy0 | 0;
    const gr1 = fy1 <= 0 ? 0 : fy1 >= rdMaxR ? rdMaxR : fy1 | 0;
    const multiRd = gc0 !== gc1 || gr0 !== gr1;
    let rCur = 0;
    if (multiRd) {
      rCur = s.sharedStamp ? (s.sharedStamp.v += 1) : (s.stamp += 1);
    }
    for (let gr = gr0; gr <= gr1; gr += 1) {
      const rowOff = gr * rdCols;
      for (let gc = gc0; gc <= gc1; gc += 1) {
        const bucket = rdCells[rowOff + gc];
        if (!bucket) continue;
        for (let bi = 0; bi < bucket.length; bi += 1) {
          const idx = bucket[bi];
          if (multiRd) {
            if (roadVisit[idx] === rCur) continue;
            roadVisit[idx] = rCur;
          }
          const r = roadObs[idx];
          const roadHalf = r.rawHalf !== undefined ? r.rawHalf + 0.9 : r.half;
          const m = roadHalf + rad * 0.45;
          if (px < r.box.minX - m || px > r.box.maxX + m || py < r.box.minY - m || py > r.box.maxY + m) continue;
          if (pointToSegDistSq(px, py, r.a[0], r.a[1], r.b[0], r.b[1]) < m * m) return false;
        }
      }
    }
  }
  return true;
}

export function treePreCullBoxFlags(
  s: TreePlaceState,
  ic: PolyCache,
  waterMargin: number,
): {
  sl: boolean;
  wt: boolean;
  wl: boolean;
  structs: TreeStructObs[] | null;
  roads: TreeRoadObs[] | null;
} {
  let sl = false;
  if (s.slumCaches.length > 0 && !(ic.maxX + 4 < s.slMinX || ic.minX - 4 > s.slMaxX || ic.maxY + 4 < s.slMinY || ic.minY - 4 > s.slMaxY)) {
    const slGrid = s.slumGrid;
    const slInv = slGrid.invCell;
    const slCols = slGrid.cols;
    const slMaxC = slCols - 1;
    const slMaxR = slGrid.rows - 1;
    const slCells = slGrid.cells;
    const sfx0 = (ic.minX - 4) * slInv;
    const sfx1 = (ic.maxX + 4) * slInv;
    const sfy0 = (ic.minY - 4) * slInv;
    const sfy1 = (ic.maxY + 4) * slInv;
    const sgc0 = sfx0 <= 0 ? 0 : sfx0 >= slMaxC ? slMaxC : sfx0 | 0;
    const sgc1 = sfx1 <= 0 ? 0 : sfx1 >= slMaxC ? slMaxC : sfx1 | 0;
    const sgr0 = sfy0 <= 0 ? 0 : sfy0 >= slMaxR ? slMaxR : sfy0 | 0;
    const sgr1 = sfy1 <= 0 ? 0 : sfy1 >= slMaxR ? slMaxR : sfy1 | 0;
    for (let gr = sgr0; gr <= sgr1 && !sl; gr += 1) {
      const off = gr * slCols;
      for (let gc = sgc0; gc <= sgc1 && !sl; gc += 1) {
        const bucket = slCells[off + gc];
        if (!bucket) continue;
        for (let bk = 0; bk < bucket.length; bk += 1) {
          const sc = s.slumCaches[bucket[bk]];
          if (!(ic.maxX + 3 < sc.minX || ic.minX - 3 > sc.maxX || ic.maxY + 3 < sc.minY || ic.minY - 3 > sc.maxY)) {
            sl = true;
            break;
          }
        }
      }
    }
  }
  let wt = false;
  for (let wi = 0; wi < s.waterCaches.length; wi += 1) {
    if (!bboxOutsidePolyBands(ic.minX, ic.minY, ic.maxX, ic.maxY, waterMargin + 1, s.waterCaches[wi])) {
      wt = true;
      break;
    }
  }
  let wl = false;
  if (
    s.wallSegCaches.length > 0 &&
    !(ic.maxX + 4.0 < s.wallMinX || ic.minX - 4.0 > s.wallMaxX || ic.maxY + 4.0 < s.wallMinY || ic.minY - 4.0 > s.wallMaxY)
  ) {
    for (let wi = 0; wi < s.wallSegCaches.length; wi += 1) {
      const ws = s.wallSegCaches[wi];
      const pad = ws.halfBuffer + 4.0;
      if (!(ic.maxX + pad < ws.minX || ic.minX - pad > ws.maxX || ic.maxY + pad < ws.minY || ic.minY - pad > ws.maxY)) {
        wl = true;
        break;
      }
    }
  }
  let structs: TreeStructObs[] | null = null;
  if (s.structObs.length > 0 && !(ic.maxX + 6 < s.stMinX || ic.minX - 6 > s.stMaxX || ic.maxY + 6 < s.stMinY || ic.minY - 6 > s.stMaxY)) {
    s.stamp += 1;
    const stp = s.stamp;
    const stGrid = s.structGrid;
    const stInv = stGrid.invCell;
    const stCols = stGrid.cols;
    const stMaxC = stCols - 1;
    const stMaxR = stGrid.rows - 1;
    const stCells = stGrid.cells;
    const structVisit = s.structVisit;
    const structObs = s.structObs;
    const tfx0 = (ic.minX - 6) * stInv;
    const tfx1 = (ic.maxX + 6) * stInv;
    const tfy0 = (ic.minY - 6) * stInv;
    const tfy1 = (ic.maxY + 6) * stInv;
    const tgc0 = tfx0 <= 0 ? 0 : tfx0 >= stMaxC ? stMaxC : tfx0 | 0;
    const tgc1 = tfx1 <= 0 ? 0 : tfx1 >= stMaxC ? stMaxC : tfx1 | 0;
    const tgr0 = tfy0 <= 0 ? 0 : tfy0 >= stMaxR ? stMaxR : tfy0 | 0;
    const tgr1 = tfy1 <= 0 ? 0 : tfy1 >= stMaxR ? stMaxR : tfy1 | 0;
    for (let gr = tgr0; gr <= tgr1; gr += 1) {
      const off = gr * stCols;
      for (let gc = tgc0; gc <= tgc1; gc += 1) {
        const bucket = stCells[off + gc];
        if (!bucket) continue;
        for (let bk = 0; bk < bucket.length; bk += 1) {
          const idx = bucket[bk];
          if (structVisit[idx] === stp) continue;
          structVisit[idx] = stp;
          const ob = structObs[idx];
          const m = ob.margin + 3.0;
          if (ic.maxX + m < ob.box.minX || ic.minX - m > ob.box.maxX || ic.maxY + m < ob.box.minY || ic.minY - m > ob.box.maxY) {
            continue;
          }
          if (!structs) structs = [ob];
          else structs.push(ob);
        }
      }
    }
  }
  let roads: TreeRoadObs[] | null = null;
  if (s.roadObs.length > 0) {
    const rCur = s.sharedStamp ? (s.sharedStamp.v += 1) : (s.stamp += 1);
    const rdGrid = s.roadGrid;
    const rdInv = rdGrid.invCell;
    const rdCols = rdGrid.cols;
    const rdMaxC = rdCols - 1;
    const rdMaxR = rdGrid.rows - 1;
    const rdCells = rdGrid.cells;
    const roadVisit = s.roadVisit;
    const roadObs = s.roadObs;
    const fx0 = (ic.minX - 8) * rdInv;
    const fx1 = (ic.maxX + 8) * rdInv;
    const fy0 = (ic.minY - 8) * rdInv;
    const fy1 = (ic.maxY + 8) * rdInv;
    const gc0 = fx0 <= 0 ? 0 : fx0 >= rdMaxC ? rdMaxC : fx0 | 0;
    const gc1 = fx1 <= 0 ? 0 : fx1 >= rdMaxC ? rdMaxC : fx1 | 0;
    const gr0 = fy0 <= 0 ? 0 : fy0 >= rdMaxR ? rdMaxR : fy0 | 0;
    const gr1 = fy1 <= 0 ? 0 : fy1 >= rdMaxR ? rdMaxR : fy1 | 0;
    for (let gr = gr0; gr <= gr1; gr += 1) {
      const rowOff = gr * rdCols;
      for (let gc = gc0; gc <= gc1; gc += 1) {
        const bucket = rdCells[rowOff + gc];
        if (!bucket) continue;
        for (let bi = 0; bi < bucket.length; bi += 1) {
          const idx = bucket[bi];
          if (roadVisit[idx] === rCur) continue;
          roadVisit[idx] = rCur;
          const r = roadObs[idx];
          const roadHalf = r.rawHalf !== undefined ? r.rawHalf + 0.9 : r.half;
          const m = roadHalf + 2.6;
          if (ic.maxX + m < r.box.minX || ic.minX - m > r.box.maxX || ic.maxY + m < r.box.minY || ic.minY - m > r.box.maxY) {
            continue;
          }
          if (!roads) roads = [r];
          else roads.push(r);
        }
      }
    }
  }
  return { sl, wt, wl, structs, roads };
}

export function treeEmitOrganicCluster(
  s: TreePlaceState,
  seedX: number,
  seedY: number,
  minCount: number,
  maxCount: number,
  rMin: number,
  rMax: number,
  kind: StreetTreeDot['kind'],
  waterMargin: number,
  insideCache: PolyCache | null,
  checkSlums: boolean,
  checkWater = true,
  checkWalls = true,
  localStructs?: ReadonlyArray<TreeStructObs> | null,
  localRoads?: ReadonlyArray<TreeRoadObs> | null,
): number {
  const trees = s.trees;
  const maxTrees = s.maxTrees;
  if (trees.length >= maxTrees) return 0;
  const rng = s.rng;
  const target = rng.nextInt(minCount, maxCount);
  const cid = `cl-${kind}-${s.clusterSeq++}`;
  const local: Array<{ x: number; y: number; r: number }> = [];

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const ang = rng.range(0, Math.PI * 2);
    const off = attempt === 0 ? rng.range(0.3, 2.2) : rng.range(1.2, 6.5);
    const ax = seedX + Math.cos(ang) * off;
    const ay = seedY + Math.sin(ang) * off;
    const ar = r2(rng.range(rMin, rMax));
    if (treeIsPosClean(s, ax, ay, ar, waterMargin, insideCache, checkSlums, checkWater, checkWalls, localStructs, localRoads)) {
      const idx = trees.length;
      trees.push({ position: roundPt([ax, ay]), radius: ar, kind, clusterId: cid });
      s.treeGrid.insert(ax - ar, ay - ar, ax + ar, ay + ar, idx);
      local.push({ x: ax, y: ay, r: ar });
      break;
    }
  }
  if (local.length === 0) return 0;

  let fails = 0;
  while (local.length < target && trees.length < maxTrees && fails < target * 2) {
    const parent = local[rng.nextInt(0, local.length - 1)];
    const candR = r2(rng.range(rMin, rMax));
    const ang = rng.range(0, Math.PI * 2);
    const step = rng.range((parent.r + candR) * 0.64, (parent.r + candR) * 1.18);
    const px = parent.x + Math.cos(ang) * step;
    const py = parent.y + Math.sin(ang) * step;
    if (treeIsPosClean(s, px, py, candR, waterMargin, insideCache, checkSlums, checkWater, checkWalls, localStructs, localRoads)) {
      const idx = trees.length;
      trees.push({ position: roundPt([px, py]), radius: candR, kind, clusterId: cid });
      s.treeGrid.insert(px - candR, py - candR, px + candR, py + candR, idx);
      local.push({ x: px, y: py, r: candR });
    } else {
      fails += 1;
    }
  }
  return local.length;
}

export function buildClusteredTrees(
  width: number,
  height: number,
  boundaryRing: readonly Vec2[],
  waterCaches: readonly PolyCache[],
  wallSegCaches: readonly WallSegCache[],
  suburbZones: readonly StreetBlockZone[],
  blocks: readonly StreetBlockZone[],
  rng: Prng,
  buildings: readonly StreetBuildingFootprint[] = [],
  landmarks: readonly RenderedCityLandmark[] = [],
  streets: readonly StreetSegment[] = [],
  maxTrees = 720,
  sharedRoads?: {
    roads: BuildingCtx['roads'];
    roadGrid: FlatSpatialGrid<number>;
    visitR: Int32Array;
    stamp: { v: number };
  },
): StreetTreeDot[] {
  const trees: StreetTreeDot[] = [];
  const boundaryOpen = stripClosingDuplicate(boundaryRing);
  const boundaryBox = bboxOfPts(boundaryOpen);
  const boundaryCx = (boundaryBox.minX + boundaryBox.maxX) * 0.5;
  const boundaryCy = (boundaryBox.minY + boundaryBox.maxY) * 0.5;
  const MAX_TREES = maxTrees;

  const gw = Math.ceil(width + 64);
  const gh = Math.ceil(height + 64);

  const slumCaches: Array<{ open: Vec2[]; minX: number; minY: number; maxX: number; maxY: number }> = [];
  const slumGrid = new FlatSpatialGrid<number>(gw, gh, 48);
  for (let i = 0; i < blocks.length; i += 1) {
    const blk = blocks[i];
    if (blk.zoneArchetype === 'slum_tenement') {
      const open = stripClosingDuplicate(blk.polygon);
      if (open.length >= 3) {
        const bb = bboxOfPts(open);
        const sIdx = slumCaches.length;
        slumCaches.push({ open, minX: bb.minX, minY: bb.minY, maxX: bb.maxX, maxY: bb.maxY });
        slumGrid.insert(bb.minX - 2, bb.minY - 2, bb.maxX + 2, bb.maxY + 2, sIdx);
      }
    }
  }

  const gardenBlockIds = new Set<string>();
  for (let i = 0; i < blocks.length; i += 1) {
    const blk = blocks[i];
    if (blk.zoneArchetype === 'noble_wealthy' || blk.hasCourtyardGarden || blk.kind === 'park') {
      gardenBlockIds.add(blk.id);
    }
  }
  const structObs: TreeStructObs[] = [];
  const structGrid = new FlatSpatialGrid<number>(gw, gh, 36);
  const hasGardenBlocks = gardenBlockIds.size > 0;
  for (let bi = 0; bi < buildings.length; bi += 1) {
    const b = buildings[bi];
    let isGardenBld = b.zoneArchetype === 'noble_wealthy' || b.id.startsWith('fs-');
    if (!isGardenBld && hasGardenBlocks) {
      const dash = b.id.lastIndexOf('-');
      if (dash > 3 && gardenBlockIds.has(b.id.slice(3, dash))) isGardenBld = true;
    }
    if (!isGardenBld) continue;
    const open = stripClosingDuplicate(b.polygon);
    if (open.length < 3) continue;
    const box = bboxOfPts(open);
    const idx = structObs.length;
    structObs.push({ open, box, margin: 1.0 });
    structGrid.insert(box.minX - 2, box.minY - 2, box.maxX + 2, box.maxY + 2, idx);
  }
  for (let li = 0; li < landmarks.length; li += 1) {
    const lm = landmarks[li];
    const parts = lm.wings ? [lm.footprint, ...lm.wings] : [lm.footprint];
    for (let pi = 0; pi < parts.length; pi += 1) {
      const open = stripClosingDuplicate(parts[pi]);
      if (open.length < 3) continue;
      const box = bboxOfPts(open);
      const idx = structObs.length;
      structObs.push({ open, box, margin: 2.6 });
      structGrid.insert(box.minX - 4, box.minY - 4, box.maxX + 4, box.maxY + 4, idx);
    }
  }

  let roadObs: ReadonlyArray<TreeRoadObs>;
  let roadGrid: FlatSpatialGrid<number>;
  let roadVisit: Int32Array;
  let sharedStamp: { v: number } | null = null;
  if (sharedRoads) {
    roadObs = sharedRoads.roads;
    roadGrid = sharedRoads.roadGrid;
    roadVisit = sharedRoads.visitR;
    sharedStamp = sharedRoads.stamp;
  } else {
    const localRoadObs: TreeRoadObs[] = [];
    const localRoadGrid = new FlatSpatialGrid<number>(gw, gh, 44);
    for (let si = 0; si < streets.length; si += 1) {
      const st = streets[si];
      if (st.points.length < 2) continue;
      const half = st.width * 0.5 + 0.9;
      for (let k = 1; k < st.points.length; k += 1) {
        const a = st.points[k - 1];
        const b = st.points[k];
        const box = bboxOfSeg(a, b);
        const idx = localRoadObs.length;
        localRoadObs.push({ a, b, half, rawHalf: half - 0.9, box });
        localRoadGrid.insert(box.minX - half - 1, box.minY - half - 1, box.maxX + half + 1, box.maxY + half + 1, idx);
      }
    }
    roadObs = localRoadObs;
    roadGrid = localRoadGrid;
    roadVisit = new Int32Array(Math.max(1, localRoadObs.length));
  }

  let slMinX = Infinity;
  let slMinY = Infinity;
  let slMaxX = -Infinity;
  let slMaxY = -Infinity;
  for (let i = 0; i < slumCaches.length; i += 1) {
    const sc = slumCaches[i];
    if (sc.minX < slMinX) slMinX = sc.minX;
    if (sc.maxX > slMaxX) slMaxX = sc.maxX;
    if (sc.minY < slMinY) slMinY = sc.minY;
    if (sc.maxY > slMaxY) slMaxY = sc.maxY;
  }

  let stMinX = Infinity;
  let stMinY = Infinity;
  let stMaxX = -Infinity;
  let stMaxY = -Infinity;
  for (let i = 0; i < structObs.length; i += 1) {
    const ob = structObs[i].box;
    if (ob.minX < stMinX) stMinX = ob.minX;
    if (ob.maxX > stMaxX) stMaxX = ob.maxX;
    if (ob.minY < stMinY) stMinY = ob.minY;
    if (ob.maxY > stMaxY) stMaxY = ob.maxY;
  }

  let wtrMinX = Infinity;
  let wtrMinY = Infinity;
  let wtrMaxX = -Infinity;
  let wtrMaxY = -Infinity;
  for (let i = 0; i < waterCaches.length; i += 1) {
    const wc = waterCaches[i];
    if (wc.minX < wtrMinX) wtrMinX = wc.minX;
    if (wc.maxX > wtrMaxX) wtrMaxX = wc.maxX;
    if (wc.minY < wtrMinY) wtrMinY = wc.minY;
    if (wc.maxY > wtrMaxY) wtrMaxY = wc.maxY;
  }
  let wallMinX = Infinity;
  let wallMinY = Infinity;
  let wallMaxX = -Infinity;
  let wallMaxY = -Infinity;
  for (let i = 0; i < wallSegCaches.length; i += 1) {
    const ws = wallSegCaches[i];
    const hb = ws.halfBuffer;
    if (ws.minX - hb < wallMinX) wallMinX = ws.minX - hb;
    if (ws.maxX + hb > wallMaxX) wallMaxX = ws.maxX + hb;
    if (ws.minY - hb < wallMinY) wallMinY = ws.minY - hb;
    if (ws.maxY + hb > wallMaxY) wallMaxY = ws.maxY + hb;
  }

  const state: TreePlaceState = {
    width,
    height,
    maxTrees: MAX_TREES,
    trees,
    rng,
    waterCaches,
    wtrMinX,
    wtrMinY,
    wtrMaxX,
    wtrMaxY,
    wallSegCaches,
    wallMinX,
    wallMinY,
    wallMaxX,
    wallMaxY,
    slumCaches,
    slumGrid,
    slumVisit: new Int32Array(Math.max(1, slumCaches.length)),
    slMinX,
    slMinY,
    slMaxX,
    slMaxY,
    structObs,
    structGrid,
    structVisit: new Int32Array(Math.max(1, structObs.length)),
    stMinX,
    stMinY,
    stMaxX,
    stMaxY,
    roadObs,
    roadGrid,
    roadVisit,
    sharedStamp,
    treeGrid: new FlatSpatialGrid<number>(gw, gh, 16),
    stamp: 0,
    clusterSeq: 0,
  };

  const makeQuickInnerCache = (inner: Vec2[]): PolyCache => {
    if (inner.length >= 20) return buildPolyCache(inner);
    let minX = inner[0][0];
    let maxX = minX;
    let minY = inner[0][1];
    let maxY = minY;
    for (let k = 1; k < inner.length; k += 1) {
      const px = inner[k][0];
      const py = inner[k][1];
      if (px < minX) minX = px;
      else if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      else if (py > maxY) maxY = py;
    }
    return makeFlatPolyCache(inner, minX, minY, maxX, maxY, (minX + maxX) * 0.5, (minY + maxY) * 0.5, 0);
  };

  for (let bi = 0; bi < blocks.length; bi += 1) {
    if (trees.length >= MAX_TREES * 0.44) break;
    const blk = blocks[bi];
    if (blk.zoneArchetype === 'slum_tenement' || blk.kind !== 'park') continue;
    const pOpen = stripClosingDuplicate(blk.polygon);
    const inner = insetConvexPolyFast(pOpen, 1.4) ?? insetPolygonByHalfPlanes(pOpen, 1.4);
    if (inner.length < 3) continue;
    const ic = makeQuickInnerCache(inner);
    const fl = treePreCullBoxFlags(state, ic, 1.4);
    const clusters = clamp(Math.round(Math.abs(signedArea(inner)) / 180), 2, 4);
    let placedHere = 0;
    for (let c = 0; c < clusters && trees.length < MAX_TREES * 0.44; c += 1) {
      for (let t = 0; t < 5; t += 1) {
        const sx = rng.range(ic.minX + 1.2, ic.maxX - 1.2);
        const sy = rng.range(ic.minY + 1.2, ic.maxY - 1.2);
        if (!pointInPolyCache(sx, sy, ic)) continue;
        const added = treeEmitOrganicCluster(state, sx, sy, 3, 7, 1.8, 3.6, 'park', 1.4, ic, false, fl.wt, fl.wl, fl.structs, fl.roads);
        if (added > 0) {
          placedHere += added;
          break;
        }
      }
    }
    if (placedHere < 2 && trees.length < MAX_TREES * 0.44) {
      for (let t = 0; t < 6 && placedHere < 3; t += 1) {
        const sx = rng.range(ic.minX + 0.8, ic.maxX - 0.8);
        const sy = rng.range(ic.minY + 0.8, ic.maxY - 0.8);
        if (!pointInPolyCache(sx, sy, ic)) continue;
        placedHere += treeEmitOrganicCluster(state, sx, sy, 2, 4, 1.2, 2.1, 'park', 1.2, ic, false, fl.wt, fl.wl, fl.structs, fl.roads);
      }
    }
  }

  for (let bi = 0; bi < blocks.length; bi += 1) {
    if (trees.length >= MAX_TREES * 0.80) break;
    const blk = blocks[bi];
    if (blk.zoneArchetype !== 'noble_wealthy') continue;
    if (blk.kind === 'farm' || blk.kind === 'plaza' || blk.kind === 'park') continue;
    const nOpen = stripClosingDuplicate(blk.polygon);
    const inner = insetConvexPolyFast(nOpen, 0.9) ?? insetPolygonByHalfPlanes(nOpen, 0.9);
    if (inner.length < 3) continue;
    const ic = makeQuickInnerCache(inner);
    const fl = treePreCullBoxFlags(state, ic, 1.4);
    const numClusters = rng.nextInt(2, 3);
    for (let c = 0; c < numClusters && trees.length < MAX_TREES * 0.80; c += 1) {
      for (let t = 0; t < 4; t += 1) {
        const sx = rng.range(ic.minX + 1.2, ic.maxX - 1.2);
        const sy = rng.range(ic.minY + 1.2, ic.maxY - 1.2);
        if (!pointInPolyCache(sx, sy, ic)) continue;
        const added = treeEmitOrganicCluster(state, sx, sy, 2, 5, 1.5, 3.0, 'park', 1.4, ic, false, fl.wt, fl.wl, fl.structs, fl.roads);
        if (added > 0) break;
      }
    }
  }

  for (let bi = 0; bi < blocks.length; bi += 1) {
    if (trees.length >= MAX_TREES) break;
    const blk = blocks[bi];
    if (blk.zoneArchetype === 'slum_tenement') continue;
    if (blk.courtyard && blk.hasCourtyardGarden && blk.zoneArchetype !== 'noble_wealthy' && blk.kind !== 'park') {
      const cRaw = stripClosingDuplicate(blk.courtyard);
      const cInset = insetConvexPolyFast(cRaw, 1.2) ?? insetPolygonByHalfPlanes(cRaw, 1.2);
      const cc = buildPolyCache(cInset.length >= 3 ? cInset : cRaw);
      if (cc.open.length >= 3) {
        const fl = treePreCullBoxFlags(state, cc, 1.5);
        treeEmitOrganicCluster(state, cc.cx, cc.cy, 3, 5, 1.7, 3.1, 'park', 1.5, cc, false, fl.wt, fl.wl, fl.structs, fl.roads);
      }
    }
  }

  for (let pass = 0; pass < 2; pass += 1) {
    const src = pass === 0 ? blocks : suburbZones;
    for (let si = 0; si < src.length; si += 1) {
      const sub = src[si];
      if (sub.kind !== 'farm' || trees.length >= MAX_TREES) continue;
      const open = stripClosingDuplicate(sub.polygon);
      if (open.length < 3 || !rng.chance(0.46)) continue;
      const k = rng.nextInt(0, open.length - 1);
      const a = open[k];
      const b = open[(k + 1) % open.length];
      const t = rng.range(0.18, 0.82);
      const sx = a[0] + (b[0] - a[0]) * t;
      const sy = a[1] + (b[1] - a[1]) * t;
      treeEmitOrganicCluster(state, sx, sy, 3, 6, 2.6, 4.8, 'grove', 4.5, null, true);
    }
  }

  const groveCenters = 10;
  for (let g = 0; g < groveCenters && trees.length < MAX_TREES; g += 1) {
    const ang = (g / groveCenters) * Math.PI * 2 + rng.range(-0.26, 0.26);
    const gx = boundaryCx + Math.cos(ang) * ((boundaryBox.maxX - boundaryBox.minX) * 0.56 + rng.range(24, 78));
    const gy = boundaryCy + Math.sin(ang) * ((boundaryBox.maxY - boundaryBox.minY) * 0.56 + rng.range(24, 78));
    if (gx < 24 || gx > width - 24 || gy < 24 || gy > height - 24) continue;
    if (
      gx >= boundaryBox.minX &&
      gx <= boundaryBox.maxX &&
      gy >= boundaryBox.minY &&
      gy <= boundaryBox.maxY &&
      pointInOpenPolyXY(gx, gy, boundaryOpen)
    ) {
      continue;
    }
    if (pointInAnyWater(gx, gy, waterCaches, 12)) continue;
    treeEmitOrganicCluster(state, gx, gy, 5, 9, 3.2, 5.8, 'grove', 5.0, null, false);
  }

  return trees;
}

export function buildMarketStalls(
  blocks: readonly StreetBlockZone[],
  mpu: number,
  rng: Prng,
  landmarks: readonly RenderedCityLandmark[] = [],
  buildings: readonly StreetBuildingFootprint[] = [],
  waterCaches: readonly PolyCache[] = [],
): StreetMarketStall[] {
  const stalls: StreetMarketStall[] = [];
  let count = 0;
  const MAX_STALLS = 96;
  // Crisp readable restrained copperplate market awning tents (4.8m–7.5m × 3.4m–4.8m, strictly in [3m, 8m]!)
  const stallWMin = mToUClamped(4.8, mpu, 0.96, 2.8);
  const stallWMax = mToUClamped(7.5, mpu, 1.48, 3.6);
  const stallHMin = mToUClamped(3.4, mpu, 0.72, 2.0);
  const stallHMax = mToUClamped(4.8, mpu, 1.02, 2.5);

  // Prioritize open stone-paved commercial market plazas, then other open squares, then commercial courtyards (1 pass!)
  const b0: StreetBlockZone[] = [];
  const b1: StreetBlockZone[] = [];
  const b2: StreetBlockZone[] = [];
  const b3: StreetBlockZone[] = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const b = blocks[i];
    if (b.kind === 'plaza') {
      const isSpecial = b.id.startsWith('plaza-bridgehead-') || b.id.startsWith('plaza-ceremonial-');
      if (b.zoneArchetype === 'commercial_bustling') {
        if (!isSpecial) b0.push(b);
        else b1.push(b);
      } else if (!isSpecial) {
        b2.push(b);
      }
    } else if (b.zoneArchetype === 'commercial_bustling' && b.courtyard) {
      b3.push(b);
    }
  }
  const candidates: StreetBlockZone[] = [];
  for (const list of [b0, b1, b2, b3]) {
    for (let i = 0; i < list.length && candidates.length < 18; i += 1) {
      candidates.push(list[i]);
    }
    if (candidates.length >= 18) break;
  }

  const lmPolys: Array<{ open: Vec2[]; box: BBox4 }> = [];
  for (let i = 0; i < landmarks.length; i += 1) {
    const open = stripClosingDuplicate(landmarks[i].footprint);
    if (open.length >= 3) lmPolys.push({ open, box: bboxOfPts(open) });
  }
  const candBoxes = candidates.slice(0, 14).map((c) => bboxOfPts(c.courtyard ?? c.polygon));
  const bBoxes: Array<{ open: Vec2[]; box: BBox4 }> = [];
  if (candBoxes.length > 0) {
    let uMinX = Infinity;
    let uMinY = Infinity;
    let uMaxX = -Infinity;
    let uMaxY = -Infinity;
    for (const cb of candBoxes) {
      if (cb.minX < uMinX) uMinX = cb.minX;
      if (cb.minY < uMinY) uMinY = cb.minY;
      if (cb.maxX > uMaxX) uMaxX = cb.maxX;
      if (cb.maxY > uMaxY) uMaxY = cb.maxY;
    }
    const padX0 = uMinX - 24;
    const padX1 = uMaxX + 24;
    const padY0 = uMinY - 24;
    const padY1 = uMaxY + 24;
    for (let bi = 0; bi < buildings.length; bi += 1) {
      const b = buildings[bi];
      const p0 = b.polygon[0];
      if (!p0 || p0[0] < padX0 || p0[0] > padX1 || p0[1] < padY0 || p0[1] > padY1) continue;
      const open = stripClosingDuplicate(b.polygon);
      if (open.length < 3) continue;
      const box = bboxOfPts(open);
      for (let ci = 0; ci < candBoxes.length; ci += 1) {
        if (bboxGap4(box, candBoxes[ci]) < 4) {
          bBoxes.push({ open, box });
          break;
        }
      }
    }
  }

  const isStallClear = (px: number, py: number, rad: number, innerOpen: readonly Vec2[]): boolean => {
    if (!pointInOpenPolyXY(px, py, innerOpen)) return false;
    if (pointInAnyWater(px, py, waterCaches, rad + 1)) return false;
    const lmPad = rad + 2.5;
    for (let li = 0; li < lmPolys.length; li += 1) {
      const lp = lmPolys[li];
      if (px < lp.box.minX - lmPad || px > lp.box.maxX + lmPad || py < lp.box.minY - lmPad || py > lp.box.maxY + lmPad) continue;
      if (pointInOpenPolyXY(px, py, lp.open) || openRingWithinDist(px, py, lp.open, lmPad)) return false;
    }
    const bPad = rad + 0.8;
    for (let bi = 0; bi < bBoxes.length; bi += 1) {
      const bb = bBoxes[bi];
      if (px < bb.box.minX - bPad - 0.2 || px > bb.box.maxX + bPad + 0.2 || py < bb.box.minY - bPad - 0.2 || py > bb.box.maxY + bPad + 0.2) continue;
      if (pointInOpenPolyXY(px, py, bb.open) || openRingWithinDist(px, py, bb.open, bPad)) return false;
    }
    const minSepSq = rad * 1.85 * (rad * 1.85);
    for (let si = 0; si < stalls.length; si += 1) {
      const dx = stalls[si].center[0] - px;
      const dy = stalls[si].center[1] - py;
      if (dx * dx + dy * dy < minSepSq) return false;
    }
    return true;
  };

  for (const blk of candidates) {
    if (count >= MAX_STALLS) break;
    const rawPoly = stripClosingDuplicate(blk.courtyard ?? blk.polygon);
    const inner = insetConvexPolyFast(rawPoly, 1.6) ?? insetPolygonByHalfPlanes(rawPoly, 1.6);
    if (inner.length < 3) continue;
    const icPt = polygonCentroid(inner);
    const icx = icPt[0];
    const icy = icPt[1];
    const ang = longestEdgeAngle(inner);
    const cs = Math.cos(ang);
    const sn = Math.sin(ang);
    let uMin = Infinity;
    let uMax = -Infinity;
    let vMin = Infinity;
    let vMax = -Infinity;
    for (const p of inner) {
      const du = (p[0] - icx) * cs + (p[1] - icy) * sn;
      const dv = -(p[0] - icx) * sn + (p[1] - icy) * cs;
      if (du < uMin) uMin = du;
      if (du > uMax) uMax = du;
      if (dv < vMin) vMin = dv;
      if (dv > vMax) vMax = dv;
    }
    const uSpan = uMax - uMin;
    const vSpan = vMax - vMin;
    const isDedicatedCommercialSquare =
      blk.kind === 'plaza' &&
      blk.zoneArchetype === 'commercial_bustling' &&
      !blk.id.startsWith('plaza-bridgehead-') &&
      !blk.id.startsWith('plaza-ceremonial-');
    const plazaCap = isDedicatedCommercialSquare ? 26 : 12;
    const pitchU = stallWMax + 0.75;
    const pitchV = stallHMax + 0.95;
    const cols = clamp(Math.floor(uSpan / pitchU), 2, 7);
    const rows = clamp(Math.floor(vSpan / pitchV), 2, 6);
    const centralAisleV = rows >= 4 ? pitchV * 0.55 : pitchV * 0.35;
    const centralAisleU = cols >= 5 ? pitchU * 0.52 : 0;

    let placedHere = 0;
    for (let r = 0; r < rows && placedHere < plazaCap && count < MAX_STALLS; r += 1) {
      const vRel = (r - (rows - 1) * 0.5) * pitchV;
      // Preserve a crisp central pedestrian market aisle dividing the twin double-aisle stall banks!
      if (rows >= 3 && Math.abs(vRel) < centralAisleV * 0.45) continue;
      const vOff = vRel + (vRel >= 0 ? centralAisleV * 0.32 : -centralAisleV * 0.32);
      for (let c = 0; c < cols && placedHere < plazaCap && count < MAX_STALLS; c += 1) {
        const uRel = (c - (cols - 1) * 0.5) * pitchU;
        if (centralAisleU > 0 && Math.abs(uRel) < centralAisleU * 0.55) continue;
        const u = uRel + rng.range(-0.18, 0.18);
        const v = vOff + rng.range(-0.16, 0.16);
        const px = icx + u * cs - v * sn;
        const py = icy + u * sn + v * cs;
        const w = r2(rng.range(stallWMin, stallWMax));
        const h = r2(rng.range(stallHMin, stallHMax));
        if (!isStallClear(px, py, Math.max(w, h) * 0.52, inner)) continue;
        stalls.push({
          center: roundPt([px, py]),
          angle: r2(ang + rng.range(-0.05, 0.05)),
          width: w,
          height: h,
          awningColor: MARKET_AWNING_COLORS[count % MARKET_AWNING_COLORS.length],
        });
        count += 1;
        placedHere += 1;
      }
    }
  }
  return stalls;
}
