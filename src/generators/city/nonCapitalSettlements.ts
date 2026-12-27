import {ruralBanks} from './surveyQuays';
/**
 * World Map Studio — Organic City Engine: Step 8 — Patchwork Farmland, Rural Villages, Market Towns, Airports & Ruins
 * (`src/generators/city/nonCapitalSettlements.ts`)
 *
 * Pure TypeScript — ZERO React, ZERO DOM, ZERO browser globals.
 */

import type { BoundaryAnchor } from '../../schema/atlas';
import type {
  CityLandmarkRingHint,
  CityUrbanZoneArchetype,
  RenderedCityLandmark,
  StreetBlockKind,
  StreetBlockZone,
  StreetBridgeSpec,
  StreetBuildingFootprint,
  StreetDistrictLabel,
  StreetLayoutScene,
  StreetSegment,
  StreetTreeDot,
  StreetWallRing,
  StreetWaterFeature,
} from '../../schema/engine-contract';
import type {
  AnnotationEntity,
  RouteEntity,
  SettlementEntity,
  SettlementKind,
  Vec2,
} from '../../schema/types';
import {
  clamp,
  dist,
  ensurePositiveWinding,
  polygonCentroid,
} from '../../engine/geometry';
import type { Prng } from '../../engine/prng';
import {
  classifySeaCardinalEdge,
  closeRing,
  mToU,
  mToUClamped,
  r2,
  resolveCoastalBearing,
  type ResolvedCityConfig,
  roundPt,
  stripClosingDuplicate,
} from './shared';
import {
  type BBox4,
  bboxGap4,
  bboxOfPts,
  bboxOutsidePolyBands,
  buildPolyCache,
  insetConvexPolyFast,
  minDistToPolylineXY,
  pointInOpenPolyXY,
  pointInPolyCache,
  type PolyCache,
  polyCacheSegCloserThan,
  polyCacheWithinDist,
  polyPolyCloserThan,
  polySegCloserThan,
  signedArea,
  convexHull2D,
} from './geometry';
import {
  buildWallSegCaches,
  closestPointOnSeg,
  insetPolygonByHalfPlanes,
  makeRectPoly,
  pointInAnyWater,
  polylineLength,
  samplePolylineAtT,
  segIntersectParams,
  type WallSegCache,
} from './polylineOps';
import { buildHarborWater, buildThroughRiverWater, type WaterBuildResult } from './hydrology';
import { buildOrganicClosedHull } from './wallBuilder';
import { buildMicroContours, type CityZonePlan } from './zoningAndDistricts';
import { buildCurvedArterial, truncatePolylineAtQuayOrWater } from './roadNetwork';
import {
  createBspCityEval,
  type ObstacleSeg,
  pushObstaclePolyline,
  runObstacleBsp,
} from './obstacleBsp';
import { applyRadialWardLines } from './planarBlocksAndLots';
import { seatRiverBridgeInlandApproaches } from './wallRoadContract';
import { buildMarketStalls } from './urbanEcology';

/* -------------------------------------------------------------------------- */
/* 10. Rural Village & Full Morphology City Builders                          */
/* -------------------------------------------------------------------------- */
export interface BuiltCityBundle {
  streetLayout: StreetLayoutScene;
  settlements: SettlementEntity[];
  routes: RouteEntity[];
  annotations: AnnotationEntity[];
  urbanBoundaryRing: Vec2[];
  ringRolesByBlockId: Map<string, CityLandmarkRingHint>;
  wallSegCaches: WallSegCache[];
  zonePlan?: CityZonePlan | null;
}

/** Checks whether a closed building polygon is strictly clear of all street ribbons, water caches, and existing buildings. */
function isRuralBuildingClear(
  openPoly: readonly Vec2[],
  streets: readonly StreetSegment[],
  waterCaches: readonly PolyCache[],
  placedPolys: ReadonlyArray<{ open: Vec2[]; box: BBox4 }>,
  streetClearExtra = 0.85,
  bldgGap = 1.4,
): boolean {
  const bb = bboxOfPts(openPoly);
  for (let wi = 0; wi < waterCaches.length; wi += 1) {
    const wc = waterCaches[wi];
    if (bboxOutsidePolyBands(bb.minX, bb.minY, bb.maxX, bb.maxY, 3.0, wc)) continue;
    for (let k = 0; k < openPoly.length; k += 1) {
      if (pointInPolyCache(openPoly[k][0], openPoly[k][1], wc)) return false;
      const nxt = openPoly[(k + 1) % openPoly.length];
      if (polyCacheSegCloserThan(wc, openPoly[k][0], openPoly[k][1], nxt[0], nxt[1], 2.5)) return false;
    }
  }
  for (let si = 0; si < streets.length; si += 1) {
    const st = streets[si];
    if (st.elevated || st.points.length < 2) continue;
    const halfW = st.width * 0.5 + streetClearExtra;
    for (let k = 1; k < st.points.length; k += 1) {
      const a = st.points[k - 1];
      const b = st.points[k];
      if (
        Math.max(a[0], b[0]) + halfW < bb.minX ||
        Math.min(a[0], b[0]) - halfW > bb.maxX ||
        Math.max(a[1], b[1]) + halfW < bb.minY ||
        Math.min(a[1], b[1]) - halfW > bb.maxY
      ) {
        continue;
      }
      if (polySegCloserThan(openPoly, a[0], a[1], b[0], b[1], halfW)) return false;
    }
  }
  for (let pi = 0; pi < placedPolys.length; pi += 1) {
    const pp = placedPolys[pi];
    if (bboxGap4(bb, pp.box) >= bldgGap) continue;
    if (polyPolyCloserThan(openPoly, pp.open, bldgGap)) return false;
  }
  return true;
}

/** Builds varied, non-uniform irregular organic farmland patchwork polygons around a rural/town perimeter. */
function buildOrganicPatchworkFarms(
  width: number,
  height: number,
  cx: number,
  cy: number,
  innerRx: number,
  innerRy: number,
  streets: readonly StreetSegment[],
  waterCaches: readonly PolyCache[],
  rng: Prng,
): StreetBlockZone[] {
  const farms: StreetBlockZone[] = [];
  const xMin = 10;
  const yMin = 10;
  const xMax = width - 10;
  const yMax = height - 10;
  const cW = xMax - xMin;
  const cH = yMax - yMin;
  const cPerim = 2 * (cW + cH);
  const rayToBorder = (orig: Vec2, tgt: Vec2): { pt: Vec2; perim: number } => {
    const dx = tgt[0] - orig[0];
    const dy = tgt[1] - orig[1];
    let bestT = Infinity;
    let hitEdge = 0;
    if (dy < -1e-9) {
      const t = (yMin - orig[1]) / dy;
      if (t > 0 && t < bestT) { bestT = t; hitEdge = 0; }
    }
    if (dx > 1e-9) {
      const t = (xMax - orig[0]) / dx;
      if (t > 0 && t < bestT) { bestT = t; hitEdge = 1; }
    }
    if (dy > 1e-9) {
      const t = (yMax - orig[1]) / dy;
      if (t > 0 && t < bestT) { bestT = t; hitEdge = 2; }
    }
    if (dx < -1e-9) {
      const t = (xMin - orig[0]) / dx;
      if (t > 0 && t < bestT) { bestT = t; hitEdge = 3; }
    }
    const px = clamp(orig[0] + dx * bestT, xMin, xMax);
    const py = clamp(orig[1] + dy * bestT, yMin, yMax);
    const perim =
      hitEdge === 0
        ? px - xMin
        : hitEdge === 1
          ? cW + (py - yMin)
          : hitEdge === 2
            ? cW + cH + (xMax - px)
            : 2 * cW + cH + (yMax - py);
    return { pt: [px, py], perim };
  };
  const borderCorners: Array<{ pt: Vec2; perim: number }> = [
    { pt: [xMax, yMin], perim: cW },
    { pt: [xMax, yMax], perim: cW + cH },
    { pt: [xMin, yMax], perim: 2 * cW + cH },
    { pt: [xMin, yMin], perim: cPerim },
  ];

  // Organic irregular inner boundary ring
  const ringPts: Vec2[] = [];
  const N = 13;
  const ph1 = rng.range(0, Math.PI * 2);
  const ph2 = rng.range(0, Math.PI * 2);
  for (let i = 0; i < N; i += 1) {
    const a = (i / N) * Math.PI * 2 + rng.range(-0.08, 0.08);
    const mod = 1 + 0.14 * Math.sin(2 * a + ph1) + 0.10 * Math.cos(3 * a + ph2);
    ringPts.push([
      clamp(cx + Math.cos(a) * innerRx * mod, xMin + 30, xMax - 30),
      clamp(cy + Math.sin(a) * innerRy * mod, yMin + 30, yMax - 30),
    ]);
  }
  const innerRing = ensurePositiveWinding(ringPts);
  const innerCache = buildPolyCache(innerRing);

  let wedges: Vec2[][] = [];
  const orig: Vec2 = [cx, cy];
  for (let i = 0; i < innerRing.length; i += 1) {
    const a = innerRing[i];
    const b = innerRing[(i + 1) % innerRing.length];
    const rA = rayToBorder(orig, a);
    const rB = rayToBorder(orig, b);
    const span = (rB.perim - rA.perim + cPerim) % cPerim;
    const corners: Array<{ pt: Vec2; off: number }> = [];
    for (const bc of borderCorners) {
      const off = (bc.perim - rA.perim + cPerim) % cPerim;
      if (off > 1e-4 && off < span - 1e-4) corners.push({ pt: bc.pt, off });
    }
    corners.sort((u, v) => u.off - v.off);
    const wedge = ensurePositiveWinding([a, rA.pt, ...corners.map((c) => c.pt), rB.pt, b]);
    if (wedge.length >= 3 && Math.abs(signedArea(wedge)) >= 2200) wedges.push(wedge);
  }

  const farmObs: ObstacleSeg[] = [];
  for (const st of streets) {
    if (st.points.length < 2) continue;
    pushObstaclePolyline(farmObs, st.points, st.width * 0.5 + 3.2, st.width);
  }
  const roadLines = streets.filter((s) => s.points.length >= 2).map((s) => s.points);
  wedges = applyRadialWardLines(wedges, roadLines, orig, 30, 0.5);

  const farmEval = createBspCityEval(null, false, false, false, false, false, 1.4, cx, cy, 1 / 400, 185);
  const fb = runObstacleBsp(
    wedges,
    farmObs,
    width,
    height,
    {
      orthogonal: false,
      cityEval: farmEval,
      minLeafArea: 2600,
      minLeafWidth: 26,
      gridOrigin: orig,
      pitch: 0,
      maxNodes: 8000,
    },
    rng,
  );

  for (const leaf of fb.leaves) {
    const poly = ensurePositiveWinding(leaf.map(roundPt));
    const area = Math.abs(signedArea(poly));
    if (poly.length < 3 || area < 2400) continue;
    const c = polygonCentroid(poly);
    if (pointInPolyCache(c[0], c[1], innerCache)) continue;
    if (waterCaches.length > 0 && pointInAnyWater(c[0], c[1], waterCaches, 4)) continue;
    farms.push({
      id: `v-farm-${farms.length}`,
      kind: 'farm',
      polygon: closeRing(poly),
      buildings: [],
    });
  }
  return farms;
}

export function buildRuralVillage(
  settlementKind: SettlementKind,
  placeBaseTitle: string,
  width: number,
  height: number,
  anchors: readonly BoundaryAnchor[],
  config: ResolvedCityConfig,
  rng: Prng,
): BuiltCityBundle {
  const cx = width * 0.5 + rng.range(-24, 24);
  const cy = height * 0.5 + rng.range(-18, 18);
  const mpu = config.metersPerUnit;
  const streets: StreetSegment[] = [];
  const blocks: StreetBlockZone[] = [];
  const waterFeatures: StreetWaterFeature[] = [];
  const waterCaches: PolyCache[] = [];

  if(config.survey){
    waterFeatures.push(...config.survey.water);
    ruralBanks(width,height,waterFeatures,streets);
    waterCaches.push(...waterFeatures.map(w=>buildPolyCache(w.polygon)));
    streets.push(...config.survey.roads.map(r=>r.kind==='arterial'?{...r,kind:'dirt_path' as const}:r));
  }
  // 1. Curved organic winding country roads connecting directly (<= 4u!) to EVERY incoming overland road anchor
  const roadAnchors = config.survey ? [] : anchors.filter((a) => a.kind === 'road' || a.kind === 'railway');
  const usedAngles: number[] = [];
  const pushCountryRoad = (target: Vec2, idx: number, kind: 'dirt_path' | 'rail' = 'dirt_path'): void => {
    const endPt: Vec2 = roundPt([clamp(target[0], 0, width), clamp(target[1], 0, height)]);
    const pts = buildCurvedArterial(roundPt([cx, cy]), endPt, false, rng.range(26, 52), rng);
    pts[pts.length - 1] = endPt;
    streets.push({
      id: `st-dirt-${idx}`,
      kind,
      points: pts,
      width: kind === 'rail' ? 4.4 : 4.8,
    });
    usedAngles.push(Math.atan2(endPt[1] - cy, endPt[0] - cx));
  };

  let roadIdx = 0;
  for (const anchor of roadAnchors) {
    const target: Vec2 =
      Array.isArray(anchor.position) && anchor.position.length === 2
        ? anchor.position
        : [
            anchor.edge === 'west' ? 0 : anchor.edge === 'east' ? width : clamp(anchor.edgeOffset * width, 0, width),
            anchor.edge === 'north' ? 0 : anchor.edge === 'south' ? height : clamp(anchor.edgeOffset * height, 0, height),
          ];
    pushCountryRoad(target, roadIdx, anchor.kind === 'railway' ? 'rail' : 'dirt_path');
    roadIdx += 1;
  }

  // Ensure >= 3 curved dirt_path country roads radiating cleanly across complementary sectors
  const defaultCardAngles = [-Math.PI * 0.5, 0.12, Math.PI * 0.54, Math.PI - 0.1];
  for (const baseAng of defaultCardAngles) {
    if (streets.filter((s) => s.kind === 'dirt_path').length >= 4) break;
    const a = baseAng + rng.range(-0.18, 0.18);
    if (
      usedAngles.some((ua) => {
        let d = Math.abs(ua - a) % (Math.PI * 2);
        if (d > Math.PI) d = Math.PI * 2 - d;
        return d < 0.72;
      })
    ) {
      continue;
    }
    const dx = Math.cos(a);
    const dy = Math.sin(a);
    let bestT = Infinity;
    if (dx > 1e-6) bestT = Math.min(bestT, (width - cx) / dx);
    if (dx < -1e-6) bestT = Math.min(bestT, -cx / dx);
    if (dy > 1e-6) bestT = Math.min(bestT, (height - cy) / dy);
    if (dy < -1e-6) bestT = Math.min(bestT, -cy / dy);
    if(config.survey)bestT=Math.min(bestT,rng.range(110,270));
    pushCountryRoad([cx + dx * bestT, cy + dy * bestT], roadIdx, 'dirt_path');
    roadIdx += 1;
  }

  // Add 2 organic curved hamlet side-lanes branching from main roads for farmhouse clusters
  const mainRoads = streets.filter(s=>s.kind!=='rail');
  for (let li = 0; li < Math.min(2, mainRoads.length); li += 1) {
    const baseRoad = mainRoads[li];
    const s = samplePolylineAtT(baseRoad.points, rng.range(0.18, 0.28));
    const side = li % 2 === 0 ? 1 : -1;
    const endPt: Vec2 = [
      clamp(s.point[0] + s.normal[0] * side * rng.range(115, 165), 40, width - 40),
      clamp(s.point[1] + s.normal[1] * side * rng.range(115, 165), 40, height - 40),
    ];
    const lanePts = buildCurvedArterial(roundPt(s.point), roundPt(endPt), false, rng.range(16, 30), rng);
    streets.push({
      id: `st-village-lane-${li}`,
      kind: 'dirt_path',
      points: lanePts,
      width: 3.4,
    });
  }

  // 2. Optional village pond tucked away from roads and hamlet crossroads
  for (let attempt = 0; !config.survey && config.waterFeatureMode!=='none' && attempt < 16; attempt += 1) {
    const ang = rng.range(0, Math.PI * 2);
    const rad = rng.range(130, 210);
    const px = clamp(cx + Math.cos(ang) * rad, 110, width - 110);
    const py = clamp(cy + Math.sin(ang) * rad * 0.78, 90, height - 90);
    if (streets.some((st) => minDistToPolylineXY(px, py, st.points) < 42)) continue;
    const pondPts: Vec2[] = [];
    const rxP = rng.range(24, 34);
    const ryP = rng.range(16, 24);
    const pAng = rng.range(0, Math.PI);
    for (let k = 0; k < 14; k += 1) {
      const a = (k / 14) * Math.PI * 2;
      const mod = 1 + 0.16 * Math.sin(2 * a + 0.7) + 0.1 * Math.cos(3 * a);
      const lx = Math.cos(a) * rxP * mod;
      const ly = Math.sin(a) * ryP * mod;
      pondPts.push(
        roundPt([
          px + lx * Math.cos(pAng) - ly * Math.sin(pAng),
          py + lx * Math.sin(pAng) + ly * Math.cos(pAng),
        ]),
      );
    }
    const pondPoly = closeRing(ensurePositiveWinding(pondPts));
    waterFeatures.push({ id: 'wf-village-pond', kind: 'pond', polygon: pondPoly });
    waterCaches.push(buildPolyCache(pondPoly));
    break;
  }

  // 3. Central threshing square / village green plaza
  const plazaPts: Vec2[] = [];
  for (let k = 0; k < 7; k += 1) {
    const a = (k / 7) * Math.PI * 2 + rng.range(-0.1, 0.1);
    const pr = rng.range(18, 25);
    plazaPts.push(roundPt([cx + Math.cos(a) * pr, cy + Math.sin(a) * pr * 0.85]));
  }
  blocks.push({
    id: 'v-threshing-plaza',
    kind: 'plaza',
    zoneArchetype: 'commercial_bustling',
    polygon: closeRing(ensurePositiveWinding(plazaPts)),
    buildings: [],
  });

  // 4. Organic rural hamlet clusters: 55–80 road-fronting farmhouses, barns, mill & sheds (0 road collisions!)
  const placedPolys: Array<{ open: Vec2[]; box: BBox4 }> = [];
  const allBuildings: StreetBuildingFootprint[] = [];
  const targetBldgs = rng.nextInt(58, 76);
  const roofPalette = ['#a67f62', '#9e785e', '#b28a6c', '#917763', '#876e5c', '#ab8365'];

  // Sample candidate frontage positions along both sides of village roads (near hamlet core, t in [0.06..0.52])
  const candidateAnchors: Array<{ pos: Vec2; angle: number; isWorkshop: boolean }> = [];
  for (const st of streets) {
    const stLen = polylineLength(st.points);
    const maxDistFromHub = st.id.startsWith('st-village-lane-') ? stLen : Math.min(stLen * 0.62, 290);
    const stepU = 13.5;
    for (let dU = 22; dU < maxDistFromHub; dU += stepU) {
      const t = clamp(dU / Math.max(1, stLen), 0.04, 0.94);
      const s = samplePolylineAtT(st.points, t);
      const roadAng = Math.atan2(s.tangent[1], s.tangent[0]);
      for (const side of [-1, 1] as const) {
        for (const rowOff of [0, 1]) {
          const offset = st.width * 0.5 + 7.5 + rowOff * 14.5 + rng.range(0.5, 3.8);
          const bx = s.point[0] + s.normal[0] * side * offset;
          const by = s.point[1] + s.normal[1] * side * offset;
          if (bx < 45 || bx > width - 45 || by < 45 || by > height - 45) continue;
          if (dist([bx, by], [cx, cy]) > 310) continue;
          candidateAnchors.push({
            pos: [bx, by],
            angle: roadAng + rng.range(-0.1, 0.1),
            isWorkshop: rowOff === 1 && rng.chance(0.28),
          });
        }
      }
    }
  }
  // Shuffle deterministically & place strictly clear cottages/barns
  for (let i = candidateAnchors.length - 1; i > 0; i -= 1) {
    const j = rng.nextInt(0, i);
    const tmp = candidateAnchors[i];
    candidateAnchors[i] = candidateAnchors[j];
    candidateAnchors[j] = tmp;
  }

  for (let ci = 0; ci < candidateAnchors.length && allBuildings.length < targetBldgs; ci += 1) {
    const cand = candidateAnchors[ci];
    const wU = mToU(rng.range(7.2, 12.2), mpu);
    const dU = mToU(rng.range(5.8, 9.6), mpu);
    const rectOpen = makeRectPoly(cand.pos[0], cand.pos[1], wU * 0.5, dU * 0.5, cand.angle).map(roundPt);
    if (!isRuralBuildingClear(rectOpen, streets, waterCaches, placedPolys, 1.0, 1.8)) continue;
    placedPolys.push({ open: rectOpen, box: bboxOfPts(rectOpen) });
    allBuildings.push({
      id: `v-b-${allBuildings.length}`,
      polygon: closeRing(ensurePositiveWinding(rectOpen)),
      kind: cand.isWorkshop ? 'workshop' : 'residential',
      roofColor: roofPalette[allBuildings.length % roofPalette.length],
      heightTier: rng.chance(0.18) ? 2 : 1,
      ridgeAngle: r2(cand.angle),
      zoneArchetype: cand.isWorkshop ? 'workshop_harbor' : 'residential_middle',
    });
  }

  // Group placed village buildings into tight organic convex-hull hamlet yards (ZERO harsh 90° beige AABB rectangles!)
  // BFS spatial clustering (<= 46u, never merging across a road centerline!) so each yard wraps one tight hamlet cluster
  const bCents = allBuildings.map((b) => polygonCentroid(stripClosingDuplicate(b.polygon)));
  const bVisited = new Uint8Array(allBuildings.length);
  let resClusterIdx = 0;
  for (let i = 0; i < allBuildings.length; i += 1) {
    if (bVisited[i]) continue;
    const comp: number[] = [i];
    bVisited[i] = 1;
    let head = 0;
    while (head < comp.length && comp.length < 14) {
      const u = comp[head++];
      const cu = bCents[u];
      for (let v = 0; v < allBuildings.length; v += 1) {
        if (bVisited[v]) continue;
        const cv = bCents[v];
        if (dist(cu, cv) > 46) continue;
        // Do not bridge two cottages separated by a village road centerline
        let roadBetween = false;
        for (let si = 0; si < streets.length; si += 1) {
          const pts = streets[si].points;
          for (let k = 1; k < pts.length; k += 1) {
            if (segIntersectParams(cu[0], cu[1], cv[0], cv[1], pts[k - 1][0], pts[k - 1][1], pts[k][0], pts[k][1]) !== null) {
              roadBetween = true;
              break;
            }
          }
          if (roadBetween) break;
        }
        if (roadBetween) continue;
        bVisited[v] = 1;
        comp.push(v);
        if (comp.length >= 14) break;
      }
    }
    const list = comp.map((idx) => allBuildings[idx]);
    const cornerPts: Vec2[] = [];
    for (const b of list) {
      const open = stripClosingDuplicate(b.polygon);
      for (const p of open) cornerPts.push(p);
    }
    const rawHull = convexHull2D(cornerPts);
    if (rawHull.length < 3) continue;
    const hCent = polygonCentroid(rawHull);
    const paddedHull = rawHull.map((p): Vec2 => {
      const dx = p[0] - hCent[0];
      const dy = p[1] - hCent[1];
      const d = Math.max(1e-4, Math.hypot(dx, dy));
      let ex = p[0] + (dx / d) * 2.4;
      let ey = p[1] + (dy / d) * 2.4;
      // Keep yard polygon outside road carriageways
      for (let si = 0; si < streets.length; si += 1) {
        if (minDistToPolylineXY(ex, ey, streets[si].points) < streets[si].width * 0.5 + 0.8) {
          ex = p[0] + (dx / d) * 0.6;
          ey = p[1] + (dy / d) * 0.6;
          break;
        }
      }
      return roundPt([clamp(ex, 8, width - 8), clamp(ey, 8, height - 8)]);
    });
    blocks.push({
      id: `v-res-${resClusterIdx}`,
      kind: 'residential',
      zoneArchetype: 'residential_middle',
      polygon: closeRing(ensurePositiveWinding(paddedHull)),
      buildings: list,
    });
    resClusterIdx += 1;
  }

  // 5. Irregular organic farmland patchwork (varied vertex counts & area ratios >= 2.0x — NO uniform radial pentagons!)
  const farms = buildOrganicPatchworkFarms(width, height, cx, cy, 240, 175, streets, waterCaches, rng);
  for (const f of farms) blocks.push(f);

  // 6. Clustered orchard & woodland trees strictly clear of streets, water, and cottages
  const trees: StreetTreeDot[] = [];
  for (let c = 0; c < 14; c += 1) {
    const ca = (c / 14) * Math.PI * 2 + rng.range(-0.22, 0.22);
    const cr = rng.range(140, 380);
    const gcx = cx + Math.cos(ca) * cr;
    const gcy = cy + Math.sin(ca) * cr * 0.72;
    const n = rng.nextInt(4, 6);
    const cid = `cl-village-${c}`;
    for (let k = 0; k < n; k += 1) {
      const a = rng.range(0, Math.PI * 2);
      const r = rng.range(3, 18);
      const tx = clamp(gcx + Math.cos(a) * r, 10, width - 10);
      const ty = clamp(gcy + Math.sin(a) * r, 10, height - 10);
      if (streets.some((st) => minDistToPolylineXY(tx, ty, st.points) < st.width * 0.5 + 5)) continue;
      if (waterCaches.some((wc) => pointInPolyCache(tx, ty, wc))) continue;
      if (placedPolys.some((pp) => tx >= pp.box.minX - 4 && tx <= pp.box.maxX + 4 && ty >= pp.box.minY - 4 && ty <= pp.box.maxY + 4)) {
        continue;
      }
      trees.push({
        position: roundPt([tx, ty]),
        radius: r2(rng.range(3.5, 6.2)),
        kind: 'grove',
        clusterId: cid,
      });
    }
  }

  const boundaryRing = closeRing(ensurePositiveWinding(makeRectPoly(cx, cy, 250, 185, 0).map(roundPt)));
  const streetLayout: StreetLayoutScene = {
    settlementKind,
    style: 'rural_village',
    morphology: config.morphology,
    metersPerUnit: mpu,
    waterFeatures,
    streets,
    blocks,
    trees,
    coreCenter: roundPt([cx, cy]),
    microContours: buildMicroContours(width, height, placeBaseTitle),
  };

  return {
    streetLayout,
    settlements: [
      {
        id: 'center-settlement',
        name: placeBaseTitle,
        kind: settlementKind,
        position: roundPt([cx, cy]),
        population: rng.nextInt(180, 480),
        importance: 2,
        status: 'thriving',
        source: 'generated',
      },
    ],
    routes: [],
    annotations: [],
    urbanBoundaryRing: boundaryRing,
    ringRolesByBlockId: new Map(),
    wallSegCaches: [],
    zonePlan: null,
  };
}

/**
 * Wave 2 `[CITY-P0-1a]`: Real organic market town (`settlementKind === 'town'`), keeping
 * `style: 'rural_village'` & `wall: undefined` for Phase 5 compatibility while delivering
 * 240–420 realistic buildings (median 60–240 m², 0 street overlaps), central market plaza,
 * paved high-street + lanes + >= 3 curved dirt_path country roads to anchors, and varied farmland.
 */
export function buildMarketTownLayout(
  placeBaseTitle: string,
  width: number,
  height: number,
  anchors: readonly BoundaryAnchor[],
  config: ResolvedCityConfig,
  seed: string,
  rng: Prng,
): BuiltCityBundle {
  const mpu = config.metersPerUnit; // 2.0 m/u
  const townSeaAngle = resolveCoastalBearing(anchors, width, height);
  const townRiverAnchors = anchors.filter((a) => a.kind === 'river');
  const isCoastalTown = townSeaAngle !== undefined;
  const isRiverTown = !isCoastalTown && config.waterFeatureMode!=='none' && (townRiverAnchors.length > 0 || config.waterFeatureMode==='through_river');

  const seaShiftX = isCoastalTown ? -Math.cos(townSeaAngle) * 115 : 0;
  const seaShiftY = isCoastalTown ? -Math.sin(townSeaAngle) * 85 : 0;
  const cx = clamp(width * 0.5 + seaShiftX + rng.range(-18, 18), width * 0.28, width * 0.72);
  const cy = clamp(height * 0.5 + seaShiftY + rng.range(-14, 14), height * 0.28, height * 0.72);
  const rxTown = 238;
  const ryTown = 180;

  const waterFeatures: StreetWaterFeature[] = [];
  const waterCaches: PolyCache[] = [];
  const streets: StreetSegment[] = [];
  const blocks: StreetBlockZone[] = [];

  let harborRes: WaterBuildResult | null = null;
  let riverRes: WaterBuildResult | null = null;
  if(config.survey){
    waterFeatures.push(...config.survey.water);
    ruralBanks(width,height,waterFeatures,streets);
    waterCaches.push(...waterFeatures.map(w=>buildPolyCache(w.polygon)));
    streets.push(...config.survey.roads);
  }else if (isCoastalTown) {
    harborRes = buildHarborWater(
      width,
      height,
      [cx, cy],
      mpu,
      rng.fork('town-harbor'),
      anchors,
      classifySeaCardinalEdge(townSeaAngle),
      townSeaAngle,
    );
    waterFeatures.push(...harborRes.waterFeatures);
    waterCaches.push(...harborRes.waterCaches);
    for (const q of harborRes.quayStreets) {
      streets.push({ ...q, width: r2(clamp(q.width, 3.6, 5.2)) });
    }
  } else if (isRiverTown) {
    riverRes = buildThroughRiverWater(
      width,
      height,
      [cx, cy],
      'through_river',
      { ...config, waterFeatureMode: 'through_river' },
      rng.fork('town-river'),
      anchors,
    );
    waterFeatures.push(...riverRes.waterFeatures);
    waterCaches.push(...riverRes.waterCaches);
  }

  const townHull = buildOrganicClosedHull(
    cx,
    cy,
    rxTown,
    ryTown,
    'organic_medieval',
    Boolean(harborRes),
    harborRes?.harborCoastline,
    rng,
    { width, height, pad: 80 },
    false,
    harborRes?.harborSeaEdge ?? 'south',
    harborRes?.harborPoly,
    harborRes?.harborSeaDir,
    Boolean(harborRes?.harborIsOblique),
  );
  const hullOpen = stripClosingDuplicate(townHull);
  const hullCache = buildPolyCache(hullOpen);

  // Filter river bridges strictly to those inside `townHull` (never stranded in outer farmland!), ensuring >= 1 central town bridge
  if (isRiverTown && riverRes) {
    const insideBridges = riverRes.bridgeSpecs.filter(
      (bs) =>
        pointInPolyCache(bs.spec.position[0], bs.spec.position[1], hullCache) &&
        !polyCacheWithinDist(bs.spec.position[0], bs.spec.position[1], hullCache, 14),
    );
    const keepSpecs = [...insideBridges];
    if (keepSpecs.length === 0) {
      // Synthesize a central town bridge right at the river point closest to [cx, cy]
      const mainWf = riverRes.waterFeatures.find((wf) => wf.kind === 'river' && wf.centerline && wf.centerline.length >= 2);
      if (mainWf && mainWf.centerline) {
        let bestT = 0.5;
        let bestD = Infinity;
        for (let k = 0; k <= 40; k += 1) {
          const t = k / 40;
          const sp = samplePolylineAtT(mainWf.centerline, t);
          const d = dist(sp.point, [cx, cy]);
          if (d < bestD) {
            bestD = d;
            bestT = t;
          }
        }
        if (bestD < Math.max(rxTown, ryTown) * 1.05) {
          const sp = samplePolylineAtT(mainWf.centerline, bestT);
          const hw = 24;
          const bLen = hw * 2 + 12;
          const nx = sp.normal[0];
          const ny = sp.normal[1];
          const ang = r2(Math.atan2(ny, nx));
          const pos = roundPt(sp.point);
          const spec: StreetBridgeSpec = {
            position: pos,
            angle: ang,
            width: r2(mToUClamped(11.5, mpu, 4.2, 6.0)),
            length: r2(bLen),
          };
          keepSpecs.push({
            waterId: mainWf.id,
            spec,
            a: roundPt([pos[0] - nx * bLen * 0.5, pos[1] - ny * bLen * 0.5]),
            b: roundPt([pos[0] + nx * bLen * 0.5, pos[1] + ny * bLen * 0.5]),
          });
        }
      }
    }
    // Sync filtered bridges onto every river waterFeature & emit only kept `st-bridge-*` streets
    const keptByWater = new Map<string, StreetBridgeSpec[]>();
    for (const bs of keepSpecs) {
      const list = keptByWater.get(bs.waterId) ?? [];
      list.push(bs.spec);
      keptByWater.set(bs.waterId, list);
    }
    for (const wf of riverRes.waterFeatures) {
      if (wf.kind === 'river') {
        wf.bridges = keptByWater.get(wf.id) ?? [];
      }
    }
    for (let bi = 0; bi < keepSpecs.length; bi += 1) {
      const bs = keepSpecs[bi];
      streets.push({
        id: `st-bridge-${bs.waterId}-${bi}`,
        kind: 'arterial',
        points: [bs.a, bs.spec.position, bs.b],
        width: r2(clamp(bs.spec.width, 4.2, 6.2)),
      });
    }
  }

  // 1. Curved dirt_path country roads radiating from town edge to ALL parent road anchors + >= 4 directions
  const roadAnchors = config.survey ? [] : anchors.filter((a) => a.kind === 'road' || a.kind === 'railway');
  const rayAngles: number[] = [];
  const addApproach = (edgeTarget: Vec2, idx: number, kind: 'dirt_path' | 'rail'): void => {
    const endPt: Vec2 = roundPt([clamp(edgeTarget[0], 0, width), clamp(edgeTarget[1], 0, height)]);
    if (harborRes?.harborPoly && pointInPolyCache(endPt[0], endPt[1], harborRes.harborPoly)) return;
    const ang = Math.atan2(endPt[1] - cy, endPt[0] - cx);
    rayAngles.push(ang);
    // Find hull boundary exit along ray
    let rimPt: Vec2 = [cx + Math.cos(ang) * rxTown * 0.92, cy + Math.sin(ang) * ryTown * 0.92];
    const farEnd: Vec2 = [cx + Math.cos(ang) * (width + height), cy + Math.sin(ang) * (width + height)];
    for (let i = 0; i < hullOpen.length; i += 1) {
      const hit = segIntersectParams(
        cx,
        cy,
        farEnd[0],
        farEnd[1],
        hullOpen[i][0],
        hullOpen[i][1],
        hullOpen[(i + 1) % hullOpen.length][0],
        hullOpen[(i + 1) % hullOpen.length][1],
      );
      if (hit && hit[0] > 0) {
        rimPt = roundPt([cx + (farEnd[0] - cx) * hit[0], cy + (farEnd[1] - cy) * hit[0]]);
        break;
      }
    }
    // Outer curved country dirt_path (or rail) from rim to exact canvas edge anchor
    const outerPts = buildCurvedArterial(rimPt, endPt, false, rng.range(18, 38), rng);
    outerPts[outerPts.length - 1] = endPt;
    streets.push({
      id: `st-dirt-town-${idx}`,
      kind,
      points: outerPts,
      width: kind === 'rail' ? 4.4 : 4.6,
    });
    // Paved urban high-street continuing from rim into central market square (clipped outside bay if coastal)
    const rawInner = buildCurvedArterial(roundPt([cx, cy]), rimPt, false, rng.range(8, 16), rng);
    const innerPts =
      harborRes && harborRes.waterCaches.length > 0
        ? truncatePolylineAtQuayOrWater(rawInner, harborRes.quayStreets, harborRes.waterCaches, 5.0).points
        : rawInner;
    if (innerPts.length >= 2 && polylineLength(innerPts) >= 10) {
      streets.push({
        id: `st-town-high-${idx}`,
        kind: idx < 2 ? 'arterial' : 'street',
        points: innerPts,
        width: idx < 2 ? 6.2 : 4.6,
      });
    }
  };

  let appIdx = 0;
  for (const anchor of roadAnchors) {
    const target: Vec2 =
      Array.isArray(anchor.position) && anchor.position.length === 2
        ? anchor.position
        : [
            anchor.edge === 'west' ? 0 : anchor.edge === 'east' ? width : clamp(anchor.edgeOffset * width, 0, width),
            anchor.edge === 'north' ? 0 : anchor.edge === 'south' ? height : clamp(anchor.edgeOffset * height, 0, height),
          ];
    addApproach(target, appIdx, anchor.kind === 'railway' ? 'rail' : 'dirt_path');
    appIdx += 1;
  }
  const defaults = [-Math.PI * 0.5, 0.06, Math.PI * 0.52, Math.PI - 0.08, -Math.PI * 0.78, Math.PI * 0.25];
  for (const baseA of defaults) {
    if(config.survey)break;
    if (streets.filter((s) => s.kind === 'dirt_path').length >= 4) break;
    const a = baseA + rng.range(-0.15, 0.15);
    if (isCoastalTown && Math.cos(a) * Math.cos(townSeaAngle) + Math.sin(a) * Math.sin(townSeaAngle) > 0.30) {
      continue;
    }
    if (
      rayAngles.some((ra) => {
        let d = Math.abs(ra - a) % (Math.PI * 2);
        if (d > Math.PI) d = Math.PI * 2 - d;
        return d < 0.65;
      })
    ) {
      continue;
    }
    const dx = Math.cos(a);
    const dy = Math.sin(a);
    let bestT = Infinity;
    if (dx > 1e-6) bestT = Math.min(bestT, (width - cx) / dx);
    if (dx < -1e-6) bestT = Math.min(bestT, -cx / dx);
    if (dy > 1e-6) bestT = Math.min(bestT, (height - cy) / dy);
    if (dy < -1e-6) bestT = Math.min(bestT, -cy / dy);
    addApproach([cx + dx * bestT, cy + dy * bestT], appIdx, 'dirt_path');
    appIdx += 1;
  }

  // 2. Subdivide town hull cleanly into 28–45 compact urban blocks with side lanes via obstacle BSP
  const obs: ObstacleSeg[] = [];
  for (const st of streets) {
    if (st.id.startsWith('st-dirt-') || st.id.startsWith('st-bridge-')) continue;
    pushObstaclePolyline(obs, st.points, st.width * 0.5 + 0.9, st.width);
  }
  for (const wf of waterFeatures) {
    const wOpen = stripClosingDuplicate(wf.polygon);
    if (wOpen.length >= 3) {
      pushObstaclePolyline(obs, [...wOpen, wOpen[0]], 3.5, 0);
    }
  }
  let wards: Vec2[][] = [hullOpen.slice()];
  const radials = streets.filter((s) => s.id.startsWith('st-town-high-')).map((s) => s.points);
  wards = applyRadialWardLines(wards, radials, [cx, cy], 10, 40);

  const townEval = createBspCityEval(null, false, false, false, false, false, mpu, cx, cy, 1 / rxTown, 0);
  const bsp = runObstacleBsp(
    wards,
    obs,
    width,
    height,
    {
      orthogonal: false,
      cityEval: townEval,
      minLeafArea: 300,
      minLeafWidth: 15,
      gridOrigin: [cx, cy],
      pitch: 0,
      maxNodes: 24000,
    },
    rng,
  );
  for (const ch of bsp.chords) {
    if (dist(ch.a, ch.b) < 6) continue;
    const mid: Vec2 = [(ch.a[0] + ch.b[0]) * 0.5, (ch.a[1] + ch.b[1]) * 0.5];
    if (waterCaches.length > 0 && pointInAnyWater(mid[0], mid[1], waterCaches, 2.5)) continue;
    if (waterCaches.length > 0 && waterCaches.some((wc) => polyCacheSegCloserThan(wc, ch.a[0], ch.a[1], ch.b[0], ch.b[1], 1.5))) {
      continue;
    }
    streets.push({
      id: `st-town-lane-${streets.length}`,
      kind: ch.kind === 'passage' ? 'alley' : ch.kind,
      points: [roundPt(ch.a), roundPt(ch.b)],
      width: r2(clamp(ch.width, 2.2, 3.8)),
    });
  }

  // Seat river bridge inland approaches BEFORE packing `t-b-*` buildings so ZERO buildings overlap `st-br-tie-*` AND every bridge bank sits <= 1.5u from L1/L2!
  if (isRiverTown) {
    const preSeatLayout: StreetLayoutScene = {
      settlementKind: 'town',
      style: 'rural_village',
      morphology: 'organic_medieval',
      metersPerUnit: mpu,
      cityScale: 'town',
      prosperity: 'bustling',
      waterFeatures,
      streets,
      blocks: [],
      coreCenter: roundPt([cx, cy]),
    };
    seatRiverBridgeInlandApproaches(preSeatLayout);
    // Guarantee every river bridge abutment connects <= 1.2u to an inland L1/L2 street (even on narrow/oblique banks)
    const tieW = r2(mToUClamped(10.5, mpu, 2.4, 3.8));
    let extraTie = 0;
    for (const wf of waterFeatures) {
      for (const br of wf.bridges ?? []) {
        const halfL = (br.length ?? Math.max(18, br.width * 2.5)) * 0.5;
        const ca = Math.cos(br.angle);
        const sa = Math.sin(br.angle);
        for (const sign of [-1, 1] as const) {
          const endPt: Vec2 = [br.position[0] + ca * halfL * sign, br.position[1] + sa * halfL * sign];
          let minL1L2 = Infinity;
          for (const st of streets) {
            if (st.elevated || st.id.startsWith('st-bridge-') || st.points.length < 2) continue;
            if (st.kind !== 'arterial' && st.kind !== 'street') continue;
            const d = minDistToPolylineXY(endPt[0], endPt[1], st.points);
            if (d < minL1L2) minL1L2 = d;
            if (minL1L2 <= 1.2) break;
          }
          if (minL1L2 <= 1.2) continue;
          let bestPt: Vec2 | null = null;
          let bestD = Infinity;
          for (const st of streets) {
            if (st.elevated || st.id.startsWith('st-bridge-') || st.points.length < 2) continue;
            for (let k = 1; k < st.points.length; k += 1) {
              const q = closestPointOnSeg(endPt, st.points[k - 1], st.points[k]);
              const d = dist(endPt, q);
              if (d < bestD && d < 220) {
                const mid: Vec2 = [(endPt[0] + q[0]) * 0.5, (endPt[1] + q[1]) * 0.5];
                if (!pointInAnyWater(mid[0], mid[1], waterCaches, 1.0)) {
                  bestD = d;
                  bestPt = q;
                }
              }
            }
          }
          if (bestPt) {
            streets.push({
              id: `st-br-tie-town-${extraTie++}`,
              kind: 'street',
              points: [roundPt(endPt), roundPt(bestPt)],
              width: tieW,
            });
          } else {
            const spurEnd = roundPt([endPt[0] + ca * sign * 24, endPt[1] + sa * sign * 24]);
            streets.push({
              id: `st-br-tie-town-${extraTie++}`,
              kind: 'street',
              points: [roundPt(endPt), spurEnd],
              width: tieW,
            });
          }
        }
      }
    }
  }

  // 3. Identify central market plaza block + pack realistic 60–240 m² buildings into every dry urban block (target 240–440 buildings, 0 road/water overlaps!)
  const placedPolys: Array<{ open: Vec2[]; box: BBox4 }> = [];
  const leafRecs = bsp.leaves
    .map((leaf) => {
      const poly = ensurePositiveWinding(leaf.map(roundPt));
      const area = Math.abs(signedArea(poly));
      const c = polygonCentroid(poly);
      return { poly, area, c, dCore: dist(c, [cx, cy]) };
    })
    .filter(
      (r) =>
        r.poly.length >= 3 &&
        r.area >= 240 &&
        pointInPolyCache(r.c[0], r.c[1], hullCache) &&
        (waterCaches.length === 0 || !pointInAnyWater(r.c[0], r.c[1], waterCaches, 2.5)),
    )
    .sort((a, b) => a.dCore - b.dCore);

  let plazaCreated = false;
  let totalBldgs = 0;
  const maxTownBldgs = 440;
  const commRoofs = ['#b87d5e', '#c38867', '#ac7356', '#be8363'];
  const resRoofs = ['#b28a6c', '#a67f62', '#bc9475', '#9e785e'];
  const workRoofs = ['#917763', '#876e5c', '#9b816c'];

  for (let li = 0; li < leafRecs.length; li += 1) {
    const rec = leafRecs[li];
    if (!plazaCreated && rec.area >= 400) {
      plazaCreated = true;
      blocks.push({
        id: 'town-market-plaza',
        kind: 'plaza',
        zoneArchetype: 'commercial_bustling',
        polygon: closeRing(rec.poly),
        buildings: [],
      });
      continue;
    }
    const isComm = rec.dCore < rxTown * 0.45;
    const isWork = !isComm && li % 5 === 0;
    const blkKind: StreetBlockKind = isComm ? 'commercial' : isWork ? 'workshop' : 'residential';
    const zoneArch: CityUrbanZoneArchetype = isComm
      ? 'commercial_bustling'
      : isWork
        ? 'workshop_harbor'
        : 'residential_middle';
    const palette = isComm ? commRoofs : isWork ? workRoofs : resRoofs;

    // Pack perimeter + light interior buildings strictly inside block & strictly clear of all streets & water (median ~115-155 m²!)
    const blkBldgs: StreetBuildingFootprint[] = [];
    const inner = insetConvexPolyFast(rec.poly, 1.2, 1) ?? insetPolygonByHalfPlanes(rec.poly, 1.2);
    const workPoly = inner.length >= 3 ? inner : rec.poly;
    const n = workPoly.length;
    for (let ei = 0; ei < n && totalBldgs < maxTownBldgs; ei += 1) {
      const a = workPoly[ei];
      const b = workPoly[(ei + 1) % n];
      const edx = b[0] - a[0];
      const edy = b[1] - a[1];
      const eLen = Math.hypot(edx, edy);
      if (eLen < 5.5) continue;
      const tx = edx / eLen;
      const ty = edy / eLen;
      let inX = -ty;
      let inY = tx;
      const midX = (a[0] + b[0]) * 0.5;
      const midY = (a[1] + b[1]) * 0.5;
      if ((rec.c[0] - midX) * inX + (rec.c[1] - midY) * inY < 0) {
        inX = -inX;
        inY = -inY;
      }
      const ang = Math.atan2(ty, tx);
      let cursor = 0.8;
      let clusterLeft = rng.nextInt(3, 6);
      let prevTier = -1;
      const minTownBayU = mToU(5.6, mpu);
      while (cursor + minTownBayU < eLen - 0.6 && totalBldgs < maxTownBldgs) {
        const roll = rng.next();
        let tier = roll < 0.42 ? 0 : roll < 0.74 ? 1 : 2;
        if (tier === 2 && prevTier === 2 && rng.chance(0.65)) tier = 0;
        const remain = eLen - 0.6 - cursor;
        // 3-tier medieval market-town bay rhythm: narrow shopfronts (5.6–8.2m), townhouses (10.2–14.2m), wide inns/halls (16.8–23.5m)
        const bwM = tier === 0 ? rng.range(5.6, 8.2) : tier === 1 ? rng.range(10.2, 14.2) : rng.range(16.8, 23.5);
        let bdM = tier === 0 ? rng.range(9.0, 12.2) : tier === 1 ? rng.range(10.6, 14.4) : rng.range(12.2, 16.0);
        let bw = mToU(bwM, mpu);
        if (bw > remain) {
          if (remain >= minTownBayU) {
            bw = remain;
            tier = 0;
            bdM = rng.range(9.0, 12.0);
          } else {
            break;
          }
        }
        const bd = mToU(bdM, mpu);
        const bx = a[0] + tx * (cursor + bw * 0.5) + inX * (bd * 0.5 + 0.35);
        const by = a[1] + ty * (cursor + bw * 0.5) + inY * (bd * 0.5 + 0.35);
        const fpOpen = makeRectPoly(bx, by, bw * 0.5, bd * 0.5, ang).map(roundPt);
        const allInside = fpOpen.every((p) => pointInOpenPolyXY(p[0], p[1], rec.poly));
        if (allInside && isRuralBuildingClear(fpOpen, streets, waterCaches, placedPolys, 0.75, 0.08)) {
          placedPolys.push({ open: fpOpen, box: bboxOfPts(fpOpen) });
          blkBldgs.push({
            id: `t-b-${totalBldgs}`,
            polygon: closeRing(ensurePositiveWinding(fpOpen)),
            kind: blkKind,
            roofColor: palette[totalBldgs % palette.length],
            heightTier: tier === 2 || (isComm && rng.chance(0.45)) ? 2 : rng.chance(0.16) ? 2 : 1,
            ridgeAngle: r2(ang),
            zoneArchetype: zoneArch,
          });
          totalBldgs += 1;
          prevTier = tier;
          clusterLeft -= 1;
          if (clusterLeft > 0) {
            // Hairline party-wall seam inside row cluster
            cursor += bw + rng.range(0.10, 0.20);
          } else {
            // Courtyard passage alley between clusters
            cursor += bw + rng.range(1.4, 2.3);
            clusterLeft = rng.nextInt(3, 6);
          }
        } else {
          cursor += Math.max(minTownBayU * 0.55, 1.2);
        }
      }
    }

    if (blkBldgs.length > 0) {
      blocks.push({
        id: `town-blk-${blocks.length}`,
        kind: blkKind,
        zoneArchetype: zoneArch,
        polygon: closeRing(rec.poly),
        buildings: blkBldgs,
      });
    } else if (!plazaCreated) {
      plazaCreated = true;
      blocks.push({
        id: 'town-market-plaza',
        kind: 'plaza',
        zoneArchetype: 'commercial_bustling',
        polygon: closeRing(rec.poly),
        buildings: [],
      });
    }
  }

  // Fallback market plaza if none yet
  if (!plazaCreated) {
    const pPoly = closeRing(ensurePositiveWinding(makeRectPoly(cx, cy, 24, 18, 0).map(roundPt)));
    blocks.unshift({
      id: 'town-market-plaza',
      kind: 'plaza',
      zoneArchetype: 'commercial_bustling',
      polygon: pPoly,
      buildings: [],
    });
  }

  // 4. Organic surrounding farmland patchwork strictly outside water (area > 2400, varied irregular shapes)
  const farms = buildOrganicPatchworkFarms(width, height, cx, cy, rxTown + 18, ryTown + 16, streets, waterCaches, rng);
  for (const f of farms) blocks.push(f);

  // Market stalls inside the market plaza & clustered trees strictly clear of water/buildings/roads
  const marketStalls = buildMarketStalls(blocks, mpu, rng.fork('town-stalls'), [], [], waterCaches);
  const trees: StreetTreeDot[] = [];
  for (let c = 0; c < 14; c += 1) {
    const ca = (c / 14) * Math.PI * 2 + rng.range(-0.2, 0.2);
    const cr = rng.range(rxTown + 35, rxTown + 190);
    const gcx = cx + Math.cos(ca) * cr;
    const gcy = cy + Math.sin(ca) * cr * 0.72;
    const cid = `cl-town-${c}`;
    for (let k = 0; k < 5; k += 1) {
      const a = rng.range(0, Math.PI * 2);
      const r = rng.range(3, 18);
      const tx = clamp(gcx + Math.cos(a) * r, 10, width - 10);
      const ty = clamp(gcy + Math.sin(a) * r, 10, height - 10);
      if (streets.some((st) => minDistToPolylineXY(tx, ty, st.points) < st.width * 0.5 + 5)) continue;
      if (waterCaches.some((wc) => pointInPolyCache(tx, ty, wc) || polyCacheWithinDist(tx, ty, wc, 6))) continue;
      if (pointInPolyCache(tx, ty, hullCache)) continue;
      trees.push({ position: roundPt([tx, ty]), radius: r2(rng.range(3.6, 6.0)), kind: 'grove', clusterId: cid });
    }
  }

  const rawTownLabels: StreetDistrictLabel[] = [
    { name: '中央集市广场', position: roundPt([cx, cy]), kind: 'commercial', zoneArchetype: 'commercial_bustling' },
    { name: isCoastalTown ? '海滨渔商码头' : '东街商坊', position: roundPt([cx + 105, cy - 18]), kind: 'commercial', zoneArchetype: 'commercial_bustling' },
    { name: isRiverTown ? '河畔水磨工坊' : '西厢工坊', position: roundPt([cx - 105, cy + 22]), kind: 'workshop', zoneArchetype: 'workshop_harbor' },
    { name: '北关民居', position: roundPt([cx - 12, cy - 92]), kind: 'residential', zoneArchetype: 'residential_middle' },
  ];
  const townLabels = rawTownLabels.filter(
    (dl) => !waterCaches.some((wc) => pointInPolyCache(dl.position[0], dl.position[1], wc)),
  );

  const streetLayout: StreetLayoutScene = {
    settlementKind: 'town',
    style: 'rural_village',
    morphology: 'organic_medieval',
    metersPerUnit: mpu,
    cityScale: 'town',
    prosperity: 'bustling',
    waterFeatures,
    streets,
    blocks,
    marketStalls,
    trees,
    districtLabels: townLabels,
    coreCenter: roundPt([cx, cy]),
    microContours: buildMicroContours(width, height, seed),
  };

  return {
    streetLayout,
    settlements: [
      {
        id: 'center-settlement',
        name: placeBaseTitle,
        kind: 'town',
        position: roundPt([cx, cy]),
        population: rng.nextInt(3200, 9500),
        importance: 3,
        status: 'thriving',
        source: 'generated',
      },
    ],
    routes: [],
    annotations: [],
    urbanBoundaryRing: townHull,
    ringRolesByBlockId: new Map(),
    wallSegCaches: [],
    zonePlan: null,
  };
}

/**
 * Wave 2 `[CITY-P0-1b]`: Modern airfield layout (`settlementKind === 'airport'`) with
 * dead-straight hardened main runway (>= 450m x >= 28m), parallel taxiway + cross connectors,
 * concrete apron plaza, terminal (`category === 'station'`) & control tower landmarks,
 * modern hangar/cargo blocks, access highway to parent anchors, and ZERO medieval farmland.
 */
export function buildAirportLayout(
  placeBaseTitle: string,
  width: number,
  height: number,
  anchors: readonly BoundaryAnchor[],
  config: ResolvedCityConfig,
  seed: string,
  rng: Prng,
): BuiltCityBundle {
  const mpu = config.metersPerUnit; // 3.0 m/u
  const cx = width * 0.5;
  const cy = height * 0.5;

  const runwayY = r2(cy + 115);
  const runwayHalfLen = 420; // 840u = 2,520m (>= 450m)
  const runwayW = r2(Math.max(14.0, mToU(42, mpu))); // 42m (>= 28m)
  const taxiY = r2(runwayY - 58);
  const taxiW = r2(Math.max(7.2, mToU(22, mpu)));

  const streets: StreetSegment[] = [
    {
      id: 'st-runway-main',
      kind: 'arterial',
      name: '主跑道 09/27',
      isLandmarkStreet: true,
      points: [
        [r2(cx - runwayHalfLen), runwayY],
        [r2(cx + runwayHalfLen), runwayY],
      ],
      width: runwayW,
    },
    {
      id: 'st-taxiway-parallel',
      kind: 'street',
      name: '平行滑行道',
      points: [
        [r2(cx - runwayHalfLen + 40), taxiY],
        [r2(cx + runwayHalfLen - 40), taxiY],
      ],
      width: taxiW,
    },
  ];

  // 4 crisp perpendicular taxiway connectors linking main runway and parallel taxiway
  for (const [ci, xOff] of [-310, -115, 115, 310].entries()) {
    streets.push({
      id: `st-taxi-conn-${ci}`,
      kind: 'street',
      points: [
        [r2(cx + xOff), runwayY],
        [r2(cx + xOff), taxiY],
      ],
      width: r2(taxiW * 0.88),
    });
  }

  // Concrete apron plaza north of parallel taxiway
  const apronPoly = closeRing(
    ensurePositiveWinding([
      [r2(cx - 230), r2(taxiY - 96)],
      [r2(cx + 230), r2(taxiY - 96)],
      [r2(cx + 230), r2(taxiY - 12)],
      [r2(cx - 230), r2(taxiY - 12)],
    ]),
  );
  const blocks: StreetBlockZone[] = [
    {
      id: 'blk-airport-apron',
      kind: 'plaza',
      zoneArchetype: 'commercial_bustling',
      polygon: apronPoly,
      buildings: [],
    },
  ];

  // Terminal & Control Tower landmarks
  const terminalCenter: Vec2 = [r2(cx), r2(taxiY - 134)];
  const terminalFp = closeRing(ensurePositiveWinding(makeRectPoly(terminalCenter[0], terminalCenter[1], 112, 24, 0).map(roundPt)));
  const towerCenter: Vec2 = [r2(cx + 168), r2(taxiY - 132)];
  const towerFp = closeRing(ensurePositiveWinding(makeRectPoly(towerCenter[0], towerCenter[1], 16, 16, 0).map(roundPt)));

  const landmarks: RenderedCityLandmark[] = [
    {
      id: 'lm-airport-terminal',
      entityId: 'lm-ent-airport-terminal',
      name: `${placeBaseTitle}航站楼`,
      category: 'station',
      size: 'monumental',
      position: terminalCenter,
      footprint: terminalFp,
      accentColor: '#9fb0ba',
      roofColor: '#9aaab4',
      summary: '现代化钢构玻璃航站楼，设有多座廊桥登机口与候机大厅。',
    },
    {
      id: 'lm-airport-tower',
      entityId: 'lm-ent-airport-tower',
      name: '航空管制塔台',
      category: 'guardhouse',
      size: 'medium',
      position: towerCenter,
      footprint: towerFp,
      accentColor: '#b0a698',
      roofColor: '#a79e90',
      summary: '全景雷达空管指挥塔台，统筹跑道起降与空域调度。',
    },
  ];

  // Modern access highway connecting terminal forecourt north to parent road anchors (or north edge)
  const forecourtHub: Vec2 = [r2(cx), r2(terminalCenter[1] - 48)];
  streets.push({
    id: 'st-airport-loop',
    kind: 'arterial',
    name: '航站楼高架联络道',
    points: [
      [r2(cx - 170), forecourtHub[1]],
      forecourtHub,
      [r2(cx + 170), forecourtHub[1]],
    ],
    width: r2(mToUClamped(16, mpu, 4.5, 6.2)),
  });

  const roadAnchors = config.survey ? [] : anchors.filter((a) => a.kind === 'road' || a.kind === 'railway');
  if(config.survey)streets.push(...config.survey.roads);
  else if (roadAnchors.length > 0) {
    roadAnchors.forEach((anchor, ai) => {
      const target: Vec2 = roundPt(
        Array.isArray(anchor.position) && anchor.position.length === 2
          ? [clamp(anchor.position[0], 0, width), clamp(anchor.position[1], 0, height)]
          : [
              anchor.edge === 'west' ? 0 : anchor.edge === 'east' ? width : clamp(anchor.edgeOffset * width, 0, width),
              anchor.edge === 'north' ? 0 : anchor.edge === 'south' ? height : clamp(anchor.edgeOffset * height, 0, height),
            ],
      );
      const pts = buildCurvedArterial(forecourtHub, target, false, rng.range(12, 26), rng);
      pts[pts.length - 1] = target;
      streets.push({
        id: `st-airport-access-${ai}`,
        kind: anchor.kind === 'railway' ? 'rail' : 'arterial',
        points: pts,
        width: anchor.kind === 'railway' ? 4.5 : 5.8,
      });
    });
  } else {
    streets.push({
      id: 'st-airport-access-0',
      kind: 'arterial',
      name: '空港快速干道',
      points: [forecourtHub, [r2(cx), 0]],
      width: 6.2,
    });
  }

  // Hangars & cargo maintenance buildings flanking the west/east apron (0 farms, 0 road collisions!)
  const hangarSpecs: Array<{ x: number; y: number; hw: number; hh: number; kind: StreetBlockKind }> = [
    { x: cx - 320, y: taxiY - 56, hw: 44, hh: 24, kind: 'workshop' },
    { x: cx - 320, y: taxiY - 118, hw: 40, hh: 20, kind: 'workshop' },
    { x: cx + 310, y: taxiY - 56, hw: 46, hh: 24, kind: 'workshop' },
    { x: cx + 310, y: taxiY - 118, hw: 38, hh: 20, kind: 'commercial' },
    { x: cx - 180, y: terminalCenter[1] - 96, hw: 34, hh: 18, kind: 'commercial' },
    { x: cx + 180, y: terminalCenter[1] - 96, hw: 34, hh: 18, kind: 'commercial' },
  ];
  hangarSpecs.forEach((hs, hi) => {
    const poly = closeRing(ensurePositiveWinding(makeRectPoly(hs.x, hs.y, hs.hw, hs.hh, 0).map(roundPt)));
    const bPoly = closeRing(ensurePositiveWinding(makeRectPoly(hs.x, hs.y, hs.hw - 3, hs.hh - 3, 0).map(roundPt)));
    blocks.push({
      id: `blk-hangar-${hi}`,
      kind: hs.kind,
      zoneArchetype: hs.kind === 'workshop' ? 'workshop_harbor' : 'commercial_bustling',
      polygon: poly,
      buildings: [
        {
          id: `air-b-${hi}`,
          polygon: bPoly,
          kind: hs.kind,
          roofColor: hs.kind === 'workshop' ? '#8c949a' : '#9aa4aa',
          heightTier: 2,
          ridgeAngle: 0,
          zoneArchetype: hs.kind === 'workshop' ? 'workshop_harbor' : 'commercial_bustling',
        },
      ],
    });
  });

  const boundaryRing = closeRing(ensurePositiveWinding(makeRectPoly(cx, cy, 520, 320, 0).map(roundPt)));
  const streetLayout: StreetLayoutScene = {
    settlementKind: 'airport',
    style: 'rural_village',
    groundTint: '#d8dcd4',
    morphology: 'imperial_grid',
    metersPerUnit: mpu,
    cityScale: 'grand_city',
    prosperity: 'bustling',
    walls: [],
    waterFeatures: config.survey?.water??[],
    streets,
    blocks,
    landmarks,
    districtLabels: [
      { name: '航站楼枢纽区', position: roundPt([cx, terminalCenter[1] - 24]), kind: 'core', zoneArchetype: 'royal_civic' },
      { name: '停机坪与机库区', position: roundPt([cx - 280, taxiY - 60]), kind: 'workshop', zoneArchetype: 'workshop_harbor' },
      { name: '主跑道起降区', position: roundPt([cx, runwayY + 34]), kind: 'commercial', zoneArchetype: 'commercial_bustling' },
    ],
    trees: [],
    coreCenter: roundPt([cx, cy]),
    microContours: buildMicroContours(width, height, seed),
  };

  return {
    streetLayout,
    settlements: [
      {
        id: 'center-settlement',
        name: placeBaseTitle,
        kind: 'airport',
        position: roundPt([cx, cy]),
        population: 4500,
        importance: 4,
        status: 'thriving',
        source: 'generated',
      },
      ...landmarks.map((lm) => ({
        id: lm.entityId,
        name: lm.name,
        kind: 'landmark' as const,
        position: lm.position,
        population: 500,
        importance: 3,
        status: 'thriving' as const,
        source: 'generated' as const,
      })),
    ],
    routes: [],
    annotations: [],
    urbanBoundaryRing: boundaryRing,
    ringRolesByBlockId: new Map(),
    wallSegCaches: [],
    zonePlan: null,
  };
}

/**
 * Wave 2 `[CITY-P0-1b]`: Ancient ruined settlement (`settlementKind === 'ruin'`) with
 * broken/breached segmented walls (`wall.segments.length >= 2`), collapsed rubble footprints,
 * overgrown park/plaza ruins, ZERO active cultivated farms, and default population 0.
 */
export function buildRuinLayout(
  placeBaseTitle: string,
  width: number,
  height: number,
  anchors: readonly BoundaryAnchor[],
  config: ResolvedCityConfig,
  seed: string,
  rng: Prng,
): BuiltCityBundle {
  const mpu = config.metersPerUnit; // 1.4 m/u
  const cx = width * 0.5 + rng.range(-20, 20);
  const cy = height * 0.5 + rng.range(-16, 16);
  const rx = 250;
  const ry = 195;

  const fullHull = buildOrganicClosedHull(cx, cy, rx, ry, 'organic_medieval', false, undefined, rng, {
    width,
    height,
    pad: 80,
  });
  const openHull = stripClosingDuplicate(fullHull);
  const nH = openHull.length;

  // Break ancient wall into 5 weathered, breached stone wall segments with genuine rubble gaps!
  const segments: Vec2[][] = [];
  const bastions: Vec2[] = [];
  const segCount = 5;
  const stride = Math.floor(nH / segCount);
  for (let s = 0; s < segCount; s += 1) {
    const startI = s * stride + rng.nextInt(1, 3);
    const segLenIdx = Math.max(5, Math.floor(stride * rng.range(0.46, 0.64)));
    const seg: Vec2[] = [];
    for (let k = 0; k < segLenIdx; k += 1) {
      seg.push(roundPt(openHull[(startI + k) % nH]));
    }
    if (seg.length >= 3) {
      segments.push(seg);
      bastions.push(seg[0], seg[seg.length - 1]);
    }
  }
  const brokenWall: StreetWallRing = {
    outerRing: fullHull,
    segments,
    gates: [],
    bastions,
    thickness: 5.4,
    ringRole: 'outer',
    label: '残破古城垣',
    hasMoat: false,
  };

  // Cracked overgrown trails passing through breached wall gaps toward parent road anchors
  const streets: StreetSegment[] = [];
  const roadAnchors = config.survey ? [] : anchors.filter((a) => a.kind === 'road' || a.kind === 'railway');
  if(config.survey)streets.push(...config.survey.roads);
  else if (roadAnchors.length > 0) {
    roadAnchors.forEach((a, ai) => {
      const target: Vec2 = roundPt(
        Array.isArray(a.position) && a.position.length === 2 ? a.position : [cx, 0],
      );
      const pts = buildCurvedArterial(roundPt([cx, cy]), target, false, rng.range(20, 44), rng);
      pts[pts.length - 1] = target;
      streets.push({ id: `st-ruin-trail-${ai}`, kind: 'dirt_path', points: pts, width: 3.8 });
    });
  } else {
    for (const [ti, ang] of [-Math.PI * 0.65, 0.25, Math.PI * 0.72].entries()) {
      const endPt: Vec2 = [
        clamp(cx + Math.cos(ang) * 440, 20, width - 20),
        clamp(cy + Math.sin(ang) * 340, 20, height - 20),
      ];
      streets.push({
        id: `st-ruin-trail-${ti}`,
        kind: 'dirt_path',
        points: buildCurvedArterial(roundPt([cx, cy]), roundPt(endPt), false, rng.range(24, 48), rng),
        width: 3.6,
      });
    }
  }

  // Overgrown central ruined plaza + reclaimed park clearings + collapsed rubble foundations (0 farms!)
  const blocks: StreetBlockZone[] = [];
  const forumPts: Vec2[] = [];
  for (let k = 0; k < 8; k += 1) {
    const a = (k / 8) * Math.PI * 2;
    const rad = rng.range(36, 48);
    forumPts.push(roundPt([cx + Math.cos(a) * rad, cy + Math.sin(a) * rad * 0.8]));
  }
  blocks.push({
    id: 'ruin-ancient-forum',
    kind: 'plaza',
    zoneArchetype: 'royal_civic',
    polygon: closeRing(ensurePositiveWinding(forumPts)),
    buildings: [],
  });

  const placedPolys: Array<{ open: Vec2[]; box: BBox4 }> = [];
  const rubblePalette = ['#8f8a80', '#837e75', '#999488', '#7d7870'];
  for (let ri = 0; ri < 10; ri += 1) {
    const ang = (ri / 10) * Math.PI * 2 + rng.range(-0.18, 0.18);
    const rad = rng.range(82, 165);
    const bx = cx + Math.cos(ang) * rad;
    const by = cy + Math.sin(ang) * rad * 0.78;
    const bPoly = closeRing(
      ensurePositiveWinding(makeRectPoly(bx, by, rng.range(22, 36), rng.range(16, 26), rng.range(-0.5, 0.5)).map(roundPt)),
    );
    const bldgs: StreetBuildingFootprint[] = [];
    for (let k = 0; k < 2; k += 1) {
      const rx0 = bx + rng.range(-12, 12);
      const ry0 = by + rng.range(-9, 9);
      const fpOpen = makeRectPoly(rx0, ry0, rng.range(4.2, 7.5), rng.range(3.5, 6.0), rng.range(-0.5, 0.5)).map(roundPt);
      if (isRuralBuildingClear(fpOpen, streets, [], placedPolys, 1.0, 1.6)) {
        placedPolys.push({ open: fpOpen, box: bboxOfPts(fpOpen) });
        bldgs.push({
          id: `ruin-b-${ri}-${k}`,
          polygon: closeRing(ensurePositiveWinding(fpOpen)),
          kind: 'workshop',
          roofColor: rubblePalette[(ri + k) % rubblePalette.length],
          heightTier: 1,
          ridgeAngle: r2(rng.range(-0.5, 0.5)),
          zoneArchetype: 'workshop_harbor',
        });
      }
    }
    blocks.push({
      id: `ruin-sector-${ri}`,
      kind: ri % 3 === 0 ? 'park' : 'workshop',
      zoneArchetype: 'workshop_harbor',
      polygon: bPoly,
      buildings: ri % 3 === 0 ? [] : bldgs,
    });
  }

  // Dense reclaiming groves & wild woodland around and inside the ancient ruins
  const trees: StreetTreeDot[] = [];
  for (let c = 0; c < 18; c += 1) {
    const ca = (c / 18) * Math.PI * 2 + rng.range(-0.22, 0.22);
    const cr = rng.range(65, 360);
    const gcx = cx + Math.cos(ca) * cr;
    const gcy = cy + Math.sin(ca) * cr * 0.74;
    const cid = `cl-ruin-${c}`;
    for (let k = 0; k < 5; k += 1) {
      const a = rng.range(0, Math.PI * 2);
      const r = rng.range(3, 18);
      const tx = clamp(gcx + Math.cos(a) * r, 10, width - 10);
      const ty = clamp(gcy + Math.sin(a) * r, 10, height - 10);
      if (streets.some((st) => minDistToPolylineXY(tx, ty, st.points) < 6)) continue;
      trees.push({ position: roundPt([tx, ty]), radius: r2(rng.range(3.8, 6.8)), kind: 'grove', clusterId: cid });
    }
  }

  const streetLayout: StreetLayoutScene = {
    settlementKind: 'ruin',
    style: 'rural_village',
    groundTint: '#cfcbb8',
    morphology: 'organic_medieval',
    metersPerUnit: mpu,
    wall: brokenWall,
    walls: [brokenWall],
    waterFeatures: config.survey?.water??[],
    streets,
    blocks,
    trees,
    districtLabels: [
      { name: '崩塌神殿广场', position: roundPt([cx, cy]), kind: 'core', zoneArchetype: 'royal_civic' },
      { name: '荒草石垣区', position: roundPt([cx + 125, cy - 65]), kind: 'park', zoneArchetype: 'workshop_harbor' },
    ],
    coreCenter: roundPt([cx, cy]),
    microContours: buildMicroContours(width, height, seed),
  };

  return {
    streetLayout,
    settlements: [
      {
        id: 'center-settlement',
        name: placeBaseTitle,
        kind: 'ruin',
        position: roundPt([cx, cy]),
        population: 0,
        importance: 2,
        status: 'ruined',
        source: 'generated',
      },
    ],
    routes: [],
    annotations: [],
    urbanBoundaryRing: fullHull,
    ringRolesByBlockId: new Map(),
    wallSegCaches: buildWallSegCaches([brokenWall], 5.0),
    zonePlan: null,
  };
}
