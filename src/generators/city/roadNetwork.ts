/**
 * World Map Studio — Organic City Engine: Step 3 — Gate-to-Core Arterials, Bridges & External Gate Roads
 * (`src/generators/city/roadNetwork.ts`)
 *
 * Pure TypeScript — ZERO React, ZERO DOM, ZERO browser globals.
 */

import type { BoundaryAnchor } from '../../schema/atlas';
import type {
  StreetSegment,
  StreetWallGate,
  StreetWallRing,
} from '../../schema/engine-contract';
import type { Vec2 } from '../../schema/types';
import {
  chaikinSmoothOpen,
  clamp,
  computeBBox,
  dist,
  polygonCentroid,
} from '../../engine/geometry';
import type { Prng } from '../../engine/prng';
import {
  closeRing,
  mToUClamped,
  r2,
  type ResolvedCityConfig,
  roundPt,
  stripClosingDuplicate,
} from './shared';
import {
  buildPolyCache,
  minDistToOpenRing,
  minDistToPolylineXY,
  openRingWithinDist,
  pointInPolyCache,
  type PolyCache,
} from './geometry';
import {
  closestPointOnSeg,
  pointInAnyWater,
  polylineLength,
  properCrossPoint,
  segIntersectParams,
  splitPolylineByPredicate,
} from './polylineOps';
import type { WaterBuildResult } from './hydrology';
import { computeImperialEwAxisY } from './wallBuilder';

/* -------------------------------------------------------------------------- */
/* 6. Step 3 — Gate-to-Core Staggered T/Y Arterials + Bridges + External Roads*/
/* -------------------------------------------------------------------------- */
export function buildCurvedArterial(
  a: Vec2,
  b: Vec2,
  orthogonal: boolean,
  bendAmt: number,
  rng: Prng,
): Vec2[] {
  if (orthogonal) {
    return [roundPt(a), roundPt(b)];
  }
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len = Math.max(1e-6, Math.hypot(dx, dy));
  const nx = -dy / len;
  const ny = dx / len;
  const sign = rng.chance(0.5) ? 1 : -1;
  const mid1: Vec2 = [
    a[0] + dx * 0.34 + nx * bendAmt * sign,
    a[1] + dy * 0.34 + ny * bendAmt * sign,
  ];
  const mid2: Vec2 = [
    a[0] + dx * 0.68 + nx * bendAmt * 0.55 * sign,
    a[1] + dy * 0.68 + ny * bendAmt * 0.55 * sign,
  ];
  return chaikinSmoothOpen([a, mid1, mid2, b], 1).map(roundPt);
}

function gateNormals(
  gate: StreetWallGate,
  ringCenter: Vec2,
  orthogonal: boolean,
): { out: Vec2; inn: Vec2 } {
  let nx = Math.cos(gate.angle);
  let ny = Math.sin(gate.angle);
  if ((gate.position[0] - ringCenter[0]) * nx + (gate.position[1] - ringCenter[1]) * ny < 0) {
    nx = -nx;
    ny = -ny;
  }
  if (orthogonal) {
    if (Math.abs(nx) >= Math.abs(ny)) {
      nx = Math.sign(nx) || 1;
      ny = 0;
    } else {
      nx = 0;
      ny = Math.sign(ny) || 1;
    }
  }
  return { out: [nx, ny], inn: [-nx, -ny] };
}

/**
 * Walks `pts` segment-by-segment at <= 1.5u resolution:
 * - First checks exact intersection with any quay street centerline; if hit BEFORE water,
 *   truncates STRICTLY AT that quay centerline point (zero overhang past the quay into water!).
 * - Otherwise, if any dense sample enters water (+ margin), truncates strictly BEFORE the water edge.
 */
export function truncatePolylineAtQuayOrWater(
  pts: readonly Vec2[],
  quayStreets: readonly StreetSegment[],
  waterCaches: readonly PolyCache[],
  waterMargin: number,
): { points: Vec2[]; hitQuay: boolean; hitWater: boolean } {
  if (pts.length < 2) return { points: pts.slice(), hitQuay: false, hitWater: false };
  const out: Vec2[] = [roundPt(pts[0])];
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1];
    const b = pts[i];
    const segLen = dist(a, b);
    if (segLen < 1e-6) continue;

    // 1. Earliest exact intersection with any quay street centerline
    let bestQuayT = Infinity;
    let bestQuayPt: Vec2 | null = null;
    for (const qs of quayStreets) {
      const qp = qs.points;
      for (let k = 1; k < qp.length; k += 1) {
        const hit = segIntersectParams(a[0], a[1], b[0], b[1], qp[k - 1][0], qp[k - 1][1], qp[k][0], qp[k][1]);
        if (hit && hit[0] < bestQuayT && hit[0] > 1e-4) {
          bestQuayT = hit[0];
          bestQuayPt = [a[0] + (b[0] - a[0]) * hit[0], a[1] + (b[1] - a[1]) * hit[0]];
        }
      }
    }

    // 2. Earliest dense water hit along [a, b]
    let bestWaterT = Infinity;
    let lastDryPt: Vec2 = a;
    if (waterCaches.length > 0) {
      const steps = Math.max(2, Math.ceil(segLen / 1.5));
      for (let s = 1; s <= steps; s += 1) {
        const t = s / steps;
        const px = a[0] + (b[0] - a[0]) * t;
        const py = a[1] + (b[1] - a[1]) * t;
        if (pointInAnyWater(px, py, waterCaches, waterMargin)) {
          bestWaterT = t;
          break;
        }
        lastDryPt = [px, py];
      }
    }

    if (bestQuayPt && bestQuayT <= bestWaterT + 0.02) {
      const qp = roundPt(bestQuayPt);
      if (dist(out[out.length - 1], qp) > 0.4) out.push(qp);
      return { points: out, hitQuay: true, hitWater: false };
    }
    if (bestWaterT < Infinity) {
      const dp = roundPt(lastDryPt);
      if (dist(out[out.length - 1], dp) > 0.4) out.push(dp);
      return { points: out, hitQuay: false, hitWater: true };
    }
    out.push(roundPt(b));
  }
  return { points: out, hitQuay: false, hitWater: false };
}

/** Grow from a gate or a pier up to a transverse street that is already there.
 * Measure along the actual shore, including coasts running diagonally across the map. */
export function joinHarborStreet(from:Vec2, network:StreetSegment[], fallback:Vec2): Vec2 {
  let best=fallback, cost=Infinity;
  for (const st of network) {
    if (st.kind!=='arterial' || !/^st-(harbor-terrace|art-in-|port-fan-)/.test(st.id) || st.id.includes('railway')) continue;
    for(let i=1;i<st.points.length;i++) {
      const a=st.points[i-1],b=st.points[i],dx=b[0]-a[0],dy=b[1]-a[1],length=dist(a,b);
      if(length<1) continue;
      const t=clamp(((from[0]-a[0])*dx+(from[1]-a[1])*dy)/(length*length),0,1);
      const q=roundPt([a[0]+dx*t,a[1]+dy*t]);
      const d=dist(q,from);
      if(d<40 || (!st.id.includes('terrace') && dist(q,st.points[0])<55)) continue;
      const sine=Math.abs((from[0]-q[0])*dy-(from[1]-q[1])*dx)/(d*length);
      if(sine<0.45 && !st.id.includes('terrace')) continue;
      const merit=d*(1+1.3*(1-sine)) + (st.id.startsWith('st-port-') ? 35:0);
      if(merit<cost) { cost=merit; best=q; }
    }
  }
  return best;
}

export function buildArterialsAndExternalRoads(
  width: number,
  height: number,
  coreCenter: Vec2,
  config: ResolvedCityConfig,
  water: WaterBuildResult,
  walls: readonly StreetWallRing[],
  anchors: readonly BoundaryAnchor[],
  rng: Prng,
): StreetSegment[] {
  const streets: StreetSegment[] = [];
  const mpu = config.metersPerUnit;
  const orthogonal = config.morphology === 'imperial_grid';
  const STUB = 16;
  // Keep the fixed avenues of authored layouts. Procedural and surveyed
  // harbours instead follow their coastline and existing junctions.
  const coastalGrowth = !config.blueprint || Boolean(config.blueprint.spatialPlan);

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

  // Pre-build staggered hillside/terrace T/Y spine for coastal harbors (ZERO circular roundabout, oriented parallel to sea edge!)
  const seaEdge = water.harborSeaEdge ?? 'south';
  const seaDir = water.harborSeaDir ?? [0, 1];
  const isObliqueCoast = Boolean(water.harborIsOblique);
  const isVertCoast = !isObliqueCoast && (seaEdge === 'east' || seaEdge === 'west');
  let harborHubW: Vec2 | null = null;
  let harborHubE: Vec2 | null = null;
  let harborMidW: Vec2 | null = null;
  let harborMidE: Vec2 | null = null;
  if (water.harborPoly && water.harborCoastline) {
    if (isObliqueCoast) {
      const tx = -seaDir[1];
      const ty = seaDir[0];
      const spX = clamp(coreCenter[0] - seaDir[0] * 14, width * 0.20, width * 0.80);
      const spY = clamp(coreCenter[1] - seaDir[1] * 14, height * 0.20, height * 0.80);
      harborHubW = roundPt([clamp(spX - tx * 84, 70, width - 70), clamp(spY - ty * 84, 70, height - 70)]);
      harborHubE = roundPt([clamp(spX + tx * 84, 70, width - 70), clamp(spY + ty * 84, 70, height - 70)]);
      harborMidW = roundPt([clamp(spX - tx * 24, 70, width - 70), clamp(spY - ty * 24, 70, height - 70)]);
      harborMidE = roundPt([clamp(spX + tx * 24, 70, width - 70), clamp(spY + ty * 24, 70, height - 70)]);
    } else if (isVertCoast) {
      const spineX =
        seaEdge === 'east'
          ? clamp(coreCenter[0] - 12, width * 0.24, width * 0.54)
          : clamp(coreCenter[0] + 12, width * 0.46, width * 0.76);
      harborHubW = roundPt([spineX + 6, coreCenter[1] - 88]);
      harborHubE = roundPt([spineX - 4, coreCenter[1] + 88]);
      harborMidW = roundPt([spineX - 2, coreCenter[1] - 24]);
      harborMidE = roundPt([spineX - 3, coreCenter[1] + 24]);
    } else {
      const spineY =
        seaEdge === 'north'
          ? clamp(coreCenter[1] + 12, height * 0.50, height * 0.76)
          : clamp(coreCenter[1] - 12, height * 0.24, height * 0.50);
      harborHubW = roundPt([coreCenter[0] - 88, spineY + 6]);
      harborHubE = roundPt([coreCenter[0] + 88, spineY - 4]);
      harborMidW = roundPt([coreCenter[0] - 24, spineY - 2]);
      harborMidE = roundPt([coreCenter[0] + 24, spineY - 3]);
    }
    // Leave room to distribute arrivals and avoid a star of long, thin wedges.
    if (coastalGrowth && outerForQuay) {
      const move=(p:Vec2,q:Vec2) => {
        const d=dist(p,q);
        for(let step=Math.min(width,height)*0.2;step>5;step-=16) {
          const v=roundPt([p[0]+(p[0]-q[0])*step/d,p[1]+(p[1]-q[1])*step/d]);
          if(pointInPolyCache(...v,outerForQuay) && minDistToOpenRing(...v,outerForQuay.open)>38 &&
            !pointInAnyWater(...v,water.waterCaches,22)) return v;
        }
        return p;
      };
      harborHubW=move(harborHubW,harborMidW);
      harborHubE=move(harborHubE,harborMidE);
    }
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

    const incoming = outerWall.gates;
    const limit = config.blueprint?.spatialPlan?.publicGates;
    if (limit && !orthogonal && incoming.length > limit) {
      // Merge approaches at the authorised entrances. Railheads stay on the outer apron.
      const choices=incoming.filter(g=>g.kind==='gate');
      const chosen: typeof choices=[];
      for(let k=0;k<limit && choices.length;k++){
        const angle=-Math.PI/2+k*2*Math.PI/limit;
        const merit=(p:Vec2)=>(p[0]-ringCenter[0])*Math.cos(angle)+(p[1]-ringCenter[1])*Math.sin(angle);
        choices.sort((a,b)=>merit(b.position)-merit(a.position));
        chosen.push(choices.shift()!);
      }
      if (chosen.length) {
        outerWall.gates=chosen;
        outerWall.gateLimit=limit;
      }
    }
    for (const gate of incoming) {
      const { out, inn } = gateNormals(gate, ringCenter, orthogonal);
      const terminus = !outerWall.gates.includes(gate);
      if (terminus && !gate.anchorId) continue;
      const gPt = terminus ? roundPt([gate.position[0]+out[0]*17,gate.position[1]+out[1]*17]) : roundPt(gate.position);
      const matchedAnchor = gate.anchorId ? anchors.find((a) => a.id === gate.anchorId) : undefined;

      // External road / rail: straight perpendicular stub out of the gate, then toward the edge
      const stubOut: Vec2 = roundPt([gPt[0] + out[0] * STUB, gPt[1] + out[1] * STUB]);
      let extTarget: Vec2;
      if (orthogonal) {
        extTarget = out[0] !== 0 ? [out[0] < 0 ? 0 : width, gPt[1]] : [gPt[0], out[1] < 0 ? 0 : height];
      } else if (matchedAnchor) {
        extTarget =
          Array.isArray(matchedAnchor.position) && matchedAnchor.position.length === 2
            ? [clamp(matchedAnchor.position[0], 0, width), clamp(matchedAnchor.position[1], 0, height)]
            : [
                matchedAnchor.edge === 'west' ? 0 : matchedAnchor.edge === 'east' ? width : clamp(matchedAnchor.edgeOffset * width, 0, width),
                matchedAnchor.edge === 'north' ? 0 : matchedAnchor.edge === 'south' ? height : clamp(matchedAnchor.edgeOffset * height, 0, height),
              ];
      } else {
        extTarget = [
          clamp(gPt[0] + out[0] * 220, 0, width),
          clamp(gPt[1] + out[1] * 220, 0, height),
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
        const railPts = railWaypoints.map(roundPt);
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
                  railId:'st-rail-ext-'+gate.id,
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
          ...buildCurvedArterial(stubOut, extTarget, orthogonal, orthogonal ? 0 : rng.range(10, 24), rng),
        ];
        const extW = matchedAnchor
          ? r2(mToUClamped(20.0, mpu, 3.8, 6.8))
          : r2(mToUClamped(12.0, mpu, 2.4, 4.2));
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

      if (terminus) continue;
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
        targetPt=gPt[0]<coreCenter[0]-90 ? harborHubW : gPt[0]>coreCenter[0]+90 ? harborHubE :
          gPt[0]<=coreCenter[0] ? harborMidW : harborMidE;
        if(coastalGrowth) targetPt=joinHarborStreet(stubIn,streets,targetPt);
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
      let rawInward: Vec2[] = [gPt, ...buildCurvedArterial(stubIn, targetPt, false, rng.range(10, 22), rng)];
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
    // Unwalled open cities (wallRings === 0) & coastal ports: ALWAYS build L1 arterials & connect every overland anchor to canvas edge (<= 2u)!
    const overlandAnchors = anchors.filter((a) => a.kind === 'road' || a.kind === 'railway');
    const openHubNodes: Vec2[] =
      water.harborPoly && harborHubW && harborHubE && harborMidW && harborMidE
        ? [harborHubW, harborMidW, harborMidE, harborHubE]
        : [
            roundPt([coreCenter[0] - 46, coreCenter[1] - 32]),
            roundPt([coreCenter[0] + 46, coreCenter[1] - 32]),
            roundPt([coreCenter[0] - 46, coreCenter[1] + 32]),
            roundPt([coreCenter[0] + 46, coreCenter[1] + 32]),
          ];
    const openHubHits = new Array<number>(openHubNodes.length).fill(0);
    const artW = r2(mToUClamped(19.5, mpu, 3.8, 6.8));

    let openArtCount = 0;
    for (const anchor of overlandAnchors) {
      let anchorPt: Vec2 = roundPt(
        Array.isArray(anchor.position) && anchor.position.length === 2
          ? [clamp(anchor.position[0], 0, width), clamp(anchor.position[1], 0, height)]
          : [
              anchor.edge === 'west' ? 0 : anchor.edge === 'east' ? width : clamp(anchor.edgeOffset * width, 0, width),
              anchor.edge === 'north' ? 0 : anchor.edge === 'south' ? height : clamp(anchor.edgeOffset * height, 0, height),
            ],
      );
      // If a coastal port overland anchor lands in bay water, step it onto dry coastal ground/quay rather than dropping it!
      if (water.harborPoly && pointInPolyCache(anchorPt[0], anchorPt[1], water.harborPoly)) {
        let stepped: Vec2 | null = null;
        // 1. Try sliding along the same canvas border edge onto dry land first (preserves <= 2u border connection!)
        const onVerticalEdge = anchorPt[0] <= 2 || anchorPt[0] >= width - 2;
        const onHorizontalEdge = anchorPt[1] <= 2 || anchorPt[1] >= height - 2;
        for (let step = 12; step <= Math.max(width, height) * 0.65 && !stepped; step += 12) {
          const cands: Vec2[] = [];
          if (onVerticalEdge) {
            cands.push([anchorPt[0], clamp(anchorPt[1] - seaDir[1] * step, 4, height - 4)]);
            cands.push([anchorPt[0], clamp(anchorPt[1] - step, 4, height - 4)]);
            cands.push([anchorPt[0], clamp(anchorPt[1] + step, 4, height - 4)]);
          }
          if (onHorizontalEdge) {
            cands.push([clamp(anchorPt[0] - seaDir[0] * step, 4, width - 4), anchorPt[1]]);
            cands.push([clamp(anchorPt[0] - step, 4, width - 4), anchorPt[1]]);
            cands.push([clamp(anchorPt[0] + step, 4, width - 4), anchorPt[1]]);
          }
          cands.push([
            clamp(anchorPt[0] - seaDir[0] * step, 4, width - 4),
            clamp(anchorPt[1] - seaDir[1] * step, 4, height - 4),
          ]);
          for (const cp of cands) {
            if (!pointInPolyCache(cp[0], cp[1], water.harborPoly) && !pointInAnyWater(cp[0], cp[1], water.waterCaches, 3.0)) {
              stepped = roundPt(cp);
              break;
            }
          }
        }
        if (!stepped) continue;
        anchorPt = stepped;
      }
      let bestIdx = 0;
      let bestCost = Infinity;
      for (let ni = 0; ni < openHubNodes.length; ni += 1) {
        const cost = dist(anchorPt, openHubNodes[ni]) + openHubHits[ni] * 120;
        if (cost < bestCost) {
          bestCost = cost;
          bestIdx = ni;
        }
      }
      openHubHits[bestIdx] += 1;
      const targetPt = openHubNodes[bestIdx];
      const rawLine = buildCurvedArterial(anchorPt, targetPt, orthogonal, orthogonal ? 0 : rng.range(10, 22), rng);
      rawLine[0] = anchorPt;
      const trunc =
        water.waterCaches.length > 0
          ? truncatePolylineAtQuayOrWater(rawLine, water.quayStreets, water.waterCaches, artW * 0.5 + 3.0)
          : { points: rawLine, hitQuay: false, hitWater: false };
      let finalPts: Vec2[] | null =
        trunc.points.length >= 2 && polylineLength(trunc.points) >= 12 ? trunc.points : null;
      if (!finalPts && water.harborPoly) {
        // Anchor sits right along the coastal edge near the bay: step inland opposite seaDir then join hub/quay!
        const inlandKnee: Vec2 = roundPt([
          clamp(anchorPt[0] - seaDir[0] * 56, 20, width - 20),
          clamp(anchorPt[1] - seaDir[1] * 56, 20, height - 20),
        ]);
        const legToHub = truncatePolylineAtQuayOrWater(
          buildCurvedArterial(inlandKnee, targetPt, orthogonal, 0, rng),
          water.quayStreets,
          water.waterCaches,
          artW * 0.5 + 2.5,
        ).points;
        if (legToHub.length >= 2 && polylineLength(legToHub) >= 8) {
          finalPts = [anchorPt, ...legToHub];
        } else if (water.quayStreets[0] && water.quayStreets[0].points.length >= 2) {
          const qPts = water.quayStreets[0].points;
          let bestQ = qPts[0];
          let bestQD = Infinity;
          for (let qi = 0; qi < qPts.length; qi += 1) {
            const d = dist(anchorPt, qPts[qi]);
            if (d < bestQD) {
              bestQD = d;
              bestQ = qPts[qi];
            }
          }
          finalPts = [anchorPt, bestQ];
        }
      }
      if (finalPts && finalPts.length >= 2) {
        finalPts[0] = anchorPt;
        streets.push({
          id: `st-art-open-${anchor.id}`,
          kind: anchor.kind === 'railway' ? 'rail' : 'arterial',
          points: finalPts,
          width: anchor.kind === 'railway' ? 4.5 : artW,
        });
        if (anchor.kind !== 'railway') openArtCount += 1;
      }
    }

    // Ensure every unwalled city has >= 2 full cross-town L1 arterial avenues even with 0-1 anchors
    if (openArtCount < 2 && !water.harborPoly) {
      const defaults: Array<[Vec2, Vec2]> = [
        [
          [0, r2(clamp(coreCenter[1] + rng.range(-40, 40), 80, height - 80))],
          [width, r2(clamp(coreCenter[1] + rng.range(-40, 40), 80, height - 80))],
        ],
        [
          [r2(clamp(coreCenter[0] + rng.range(-50, 50), 120, width - 120)), 0],
          [r2(clamp(coreCenter[0] + rng.range(-50, 50), 120, width - 120)), height],
        ],
      ];
      for (let di = 0; di < defaults.length; di += 1) {
        const [p0, p1] = defaults[di];
        const seg1 = buildCurvedArterial(p0, coreCenter, orthogonal, orthogonal ? 0 : rng.range(10, 18), rng);
        const seg2 = buildCurvedArterial(coreCenter, p1, orthogonal, orthogonal ? 0 : rng.range(10, 18), rng);
        const full = [...seg1, ...seg2.slice(1)];
        streets.push({
          id: `st-art-open-card-${di}`,
          kind: 'arterial',
          points: full,
          width: artW,
        });
      }
    }
    // Cross-tie hub nodes in open cities so all open arterials join cleanly at the central square
    if (!water.harborPoly && openHubNodes.length >= 4) {
      streets.push(
        {
          id: 'st-art-open-hub-0',
          kind: 'arterial',
          points: [openHubNodes[0], openHubNodes[1]],
          width: artW,
        },
        {
          id: 'st-art-open-hub-1',
          kind: 'arterial',
          points: [openHubNodes[2], openHubNodes[3]],
          width: artW,
        },
        {
          id: 'st-art-open-hub-2',
          kind: 'arterial',
          points: [openHubNodes[0], openHubNodes[2]],
          width: artW,
        },
        {
          id: 'st-art-open-hub-3',
          kind: 'arterial',
          points: [openHubNodes[1], openHubNodes[3]],
          width: artW,
        },
      );
    }
  }

  // Waterfront boulevards: staggered T/Y avenues connecting the harbor terrace spine smoothly to the bay quay (all 4 cardinal sea orientations!)
  if (water.harborPoly && water.harborCoastline) {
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
      let idx: number;
      if (isObliqueCoast) {
        idx = clamp(Math.round(frac * (coast.length - 1)), 2, coast.length - 3);
      } else {
        const targetCoord = isVertCoast
          ? outerWall
            ? hb[1] + (hb[3] - hb[1]) * frac
            : height * frac
          : outerWall
            ? hb[0] + (hb[2] - hb[0]) * frac
            : width * frac;
        idx = 0;
        let bestDCoord = Infinity;
        for (let k = 0; k < coast.length; k += 1) {
          const ddc = Math.abs((isVertCoast ? coast[k][1] : coast[k][0]) - targetCoord);
          if (ddc < bestDCoord) {
            bestDCoord = ddc;
            idx = k;
          }
        }
        idx = clamp(idx, 2, coast.length - 3);
      }
      const quayTarget: Vec2 = [
        coast[idx][0] - seaDir[0] * 4.2,
        coast[idx][1] - seaDir[1] * 4.2,
      ];
      let start: Vec2;
      if (starts[fi]) {
        start = coastalGrowth ? joinHarborStreet(quayTarget,streets,starts[fi]) : starts[fi];
      } else if (isObliqueCoast) {
        start = [
          clamp(quayTarget[0] - seaDir[0] * 320, 40, width - 40),
          clamp(quayTarget[1] - seaDir[1] * 260, 40, height - 40),
        ];
      } else if (seaEdge === 'north') {
        start = [clamp(coreCenter[0] + (quayTarget[0] - coreCenter[0]) * 1.15, 0, width), clamp(height * 0.92, 0, height)];
      } else if (seaEdge === 'east') {
        start = [clamp(width * 0.08, 0, width), clamp(coreCenter[1] + (quayTarget[1] - coreCenter[1]) * 1.15, 0, height)];
      } else if (seaEdge === 'west') {
        start = [clamp(width * 0.92, 0, width), clamp(coreCenter[1] + (quayTarget[1] - coreCenter[1]) * 1.15, 0, height)];
      } else {
        start = [clamp(coreCenter[0] + (quayTarget[0] - coreCenter[0]) * 1.15, 0, width), clamp(height * 0.08, 0, height)];
      }
      const raw = buildCurvedArterial(start, quayTarget, false, rng.range(10, 22), rng);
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

  // 3. Flush inland L2 street approaches from EVERY cross-river bridgehead into the urban street network (<= 1.5u coupling!)
  if (water.bridgeSpecs.length > 0 && !orthogonal) {
    const wallOpenRings = walls.map((w) => stripClosingDuplicate(w.outerRing));
    const wallCaches = walls.map((w) => buildPolyCache(w.outerRing));
    const islandSpine = water.quayStreets.find((q) => q.id === 'st-island-spine');
    const apchW = r2(mToUClamped(12.2, mpu, 2.5, 4.2));
    for (let bi = 0; bi < water.bridgeSpecs.length; bi += 1) {
      const bs = water.bridgeSpecs[bi];
      const sides: Array<{ tag: 'a' | 'b'; bank: Vec2 }> = [
        { tag: 'a', bank: bs.a },
        { tag: 'b', bank: bs.b },
      ];
      for (const { tag, bank } of sides) {
        // If this bank lands on a river island, tie directly to st-island-spine!
        if (islandSpine && water.islandPolys.some((ip) => pointInPolyCache(bank[0], bank[1], ip))) {
          let bestSpinePt: Vec2 = islandSpine.points[0];
          let bestSpineD = Infinity;
          for (let k = 1; k < islandSpine.points.length; k += 1) {
            const q = closestPointOnSeg(bank, islandSpine.points[k - 1], islandSpine.points[k]);
            const d = dist(bank, q);
            if (d < bestSpineD) {
              bestSpineD = d;
              bestSpinePt = q;
            }
          }
          if (bestSpineD >= 2.0 && bestSpineD <= 90) {
            streets.push({
              id: `st-br-apch-${bs.waterId}-${bi}-${tag}`,
              kind: 'street',
              points: [roundPt(bank), roundPt(bestSpinePt)],
              width: apchW,
            });
            continue;
          }
        }
        const dx = bank[0] - bs.spec.position[0];
        const dy = bank[1] - bs.spec.position[1];
        const len = Math.max(1e-4, Math.hypot(dx, dy));
        const ux = dx / len;
        const uy = dy / len;
        // Trace outward inland up to 96u, stopping cleanly at first existing inland arterial/street or before any wall/water!
        let maxRun = 96;
        let snapTarget: Vec2 | null = null;
        for (let step = 4; step <= 96; step += 2) {
          const px = bank[0] + ux * step;
          const py = bank[1] + uy * step;
          if (px < 16 || px > width - 16 || py < 16 || py > height - 16) {
            maxRun = Math.max(0, step - 4);
            break;
          }
          if (pointInAnyWater(px, py, water.waterCaches, apchW * 0.5 + 2.6)) {
            maxRun = Math.max(0, step - 4);
            break;
          }
          let nearWall = false;
          for (let wi = 0; wi < wallOpenRings.length; wi += 1) {
            const wHalf = walls[wi].thickness * 0.5;
            if (openRingWithinDist(px, py, wallOpenRings[wi], wHalf + apchW * 0.5 + 3.8)) {
              nearWall = true;
              break;
            }
          }
          if (nearWall) {
            maxRun = Math.max(0, step - 4);
            break;
          }
          // Check if we reached an existing inland L1 arterial (not quay, not bridge)
          let hitArt: Vec2 | null = null;
          for (const st of streets) {
            if (
              st.elevated ||
              st.id.startsWith('st-bridge-') ||
              st.id.startsWith('st-quay-bank-') ||
              st.id.startsWith('st-canal-quay-') ||
              st.points.length < 2
            ) {
              continue;
            }
            if (minDistToPolylineXY(px, py, st.points) <= 3.5) {
              for (let k = 1; k < st.points.length; k += 1) {
                const q = closestPointOnSeg([px, py], st.points[k - 1], st.points[k]);
                if (dist([px, py], q) <= 4.0) {
                  hitArt = q;
                  break;
                }
              }
              if (hitArt) break;
            }
          }
          if (hitArt) {
            snapTarget = hitArt;
            maxRun = step;
            break;
          }
        }
        if (snapTarget && maxRun >= 10) {
          const endPt: Vec2 = roundPt(snapTarget);
          // Only emit pre-BSP bridge approach when BOTH ends are anchored (zero dangling dead-end stubs!)
          if (
            wallCaches.length === 0 ||
            !pointInPolyCache(bank[0], bank[1], wallCaches[0]) ||
            pointInPolyCache(endPt[0], endPt[1], wallCaches[0])
          ) {
            streets.push({
              id: `st-br-apch-${bs.waterId}-${bi}-${tag}`,
              kind: 'street',
              points: [roundPt(bank), endPt],
              width: apchW,
            });
          }
        }
      }
    }
  }

  return streets;
}
