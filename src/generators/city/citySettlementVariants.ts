import { alignRoads } from '../../engine/atlas/citySurvey';
/**
 * World Map Studio — City Settlement Variants (Village/Town/Airport/Ruin/Fortress), Multi-Tier & Finalizer
 * (`src/generators/city/citySettlementVariants.ts`)
 */

import type { BoundaryAnchor, VerticalPortal, VerticalPortalKind } from '../../schema/atlas';
import type {
  CityLandmarkRingHint,
  CityStackMode,
  CityTierSpec,
  StreetBlockZone,
  StreetBuildingFootprint,
  StreetDistrictLabel,
  StreetLayoutScene,
  StreetSegment,
  StreetTreeDot,
  StreetVerticalLinkKind,
  StreetWallRing,
  StreetWaterFeature,
} from '../../schema/engine-contract';
import {
  DEFAULT_COORDINATE_HEIGHT,
  DEFAULT_COORDINATE_WIDTH,
  type AnnotationEntity,
  type RouteEntity,
  type SettlementEntity,
  type SettlementKind,
  type Vec2,
} from '../../schema/types';
import { clamp, dist, ensurePositiveWinding, polygonCentroid } from '../../engine/geometry';
import type { Prng } from '../../engine/prng';
import { deepClone } from '../../engine/utils';
import { computeDefaultTierRadiusRatio } from '../cityBlueprintParser';
import {
  FastXoshiroPrng,
  ROOF_PALETTES_BY_ZONE,
  bboxOfPts,
  buildPolyCache,
  buildWallSegCaches,
  buildingCtxCache,
  closeRing,
  finalizeUrbanBlocksCold,
  fineUrbanBuildingCache,
  mToU,
  mToUClamped,
  makeRectPoly,
  minDistToOpenRing,
  minDistToPolylineXY,
  pointInOpenPolyXY,
  pointInPolyCache,
  polySegDistance,
  polylineWithinDist,
  r2,
  roundPt,
  roundRing,
  scaleRingAround,
  signedArea,
  stripClosingDuplicate,
  type BBox4,
  type WallSegCache,
} from '../buildingSynthesizer';
import type { ResolvedCityConfig } from './cityConfigAndPalettes';
import {
  buildAnchoredHarborPiers,
  buildCurvedArterial,
  buildWallsStep,
  buildWaterStep,
  computeOutwardNormalAngle,
  type WaterBuildResult,
} from './cityHydrologyAndWalls';
import type { UrbanTensorField } from './cityRoadGraph';
import {
  buildHydrologyAwareMicroContours,
  type CityElevationField,
} from './cityTerrainContours';
import {
  buildBlocksAndAlleys,
  buildCityZonePlan,
  buildDistrictLabels,
  buildMicroContours,
  type CityZonePlan,
} from './cityZoneAndBspPlanner';
import {
  buildArterialsAndExternalRoads,
  buildClusteredTrees,
  buildMarketStalls,
} from './cityLandmarksAndStreets';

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

export function buildRuralVillage(
  settlementKind: SettlementKind,
  placeBaseTitle: string,
  width: number,
  height: number,
  anchors: readonly BoundaryAnchor[],
  config: ResolvedCityConfig,
  rng: Prng,
): BuiltCityBundle {
  const mpu = Math.max(0.5, config.metersPerUnit);
  let cx = width * 0.5 + rng.range(-width * 0.025, width * 0.025);
  let cy = height * 0.5 + rng.range(-height * 0.02, height * 0.02);
  const streets: StreetSegment[] = [];
  const blocks: StreetBlockZone[] = [];
  const trees: StreetTreeDot[] = [];
  const waterFeatures: StreetWaterFeature[] = [];
  const districtLabels: StreetDistrictLabel[] = [];

  const anchorTarget = (a: BoundaryAnchor): Vec2 =>
    Array.isArray(a.position) && a.position.length === 2
      ? [clamp(a.position[0], 0, width), clamp(a.position[1], 0, height)]
      : [
          a.edge === 'west' ? 0 : a.edge === 'east' ? width : clamp(a.edgeOffset * width, 0, width),
          a.edge === 'north' ? 0 : a.edge === 'south' ? height : clamp(a.edgeOffset * height, 0, height),
        ];

  const isPlacedClearOfRoads = (bx: number, by: number, hw: number, hh: number, pad = 2.0): boolean => {
    const rad = Math.hypot(hw, hh) + pad;
    for (const st of streets) {
      if (polylineWithinDist(bx, by, st.points, rad + st.width * 0.5)) return false;
    }
    return true;
  };
  const isPlacedClearOfBlocks = (bx: number, by: number, hw: number, hh: number, pad = 1.6): boolean => {
    for (const b of blocks) {
      if (b.kind === 'farm' || b.kind === 'plaza') continue;
      for (const bd of b.buildings) {
        const bb = bboxOfPts(bd.polygon);
        if (
          bx + hw + pad > bb.minX &&
          bx - hw - pad < bb.maxX &&
          by + hh + pad > bb.minY &&
          by - hh - pad < bb.maxY
        ) {
          return false;
        }
      }
    }
    return true;
  };

  // Coastal awareness for village / town / ruin / landmark (fixes 阳壁庄 claiming coastal anchors with 0 water!)
  const seaAnchor = anchors.find((a) => a.kind === 'sea_lane' || a.kind === 'coastline');
  if (seaAnchor && settlementKind !== 'airport') {
    const seaEdge = seaAnchor.edge;
    const coastPts: Vec2[] = [];
    const samples = 24;
    let waterPoly: Vec2[];
    const pierStart: Vec2[] = [];
    if (seaEdge === 'north' || seaEdge === 'south') {
      const isN = seaEdge === 'north';
      const baseLineY = isN ? height * 0.24 : height * 0.76;
      const amp = height * 0.045;
      for (let i = 0; i <= samples; i += 1) {
        const t = i / samples;
        const x = t * width;
        const wave = Math.sin(t * Math.PI * 2.5 + rng.range(0, 0.2)) * amp * 0.45;
        const curve = Math.pow((t - 0.5) * 2, 2) * (isN ? -amp : amp);
        coastPts.push([r2(x), r2(clamp(baseLineY + curve + wave, isN ? height * 0.14 : height * 0.68, isN ? height * 0.32 : height * 0.86))]);
      }
      waterPoly = closeRing(
        ensurePositiveWinding(isN ? [...coastPts, [width, 0], [0, 0]] : [...coastPts, [width, height], [0, height]]),
      );
      const midIdx = Math.floor(samples * 0.5);
      pierStart.push(coastPts[midIdx]);
    } else {
      const isE = seaEdge === 'east';
      const baseLineX = isE ? width * 0.76 : width * 0.24;
      const amp = width * 0.045;
      for (let i = 0; i <= samples; i += 1) {
        const t = i / samples;
        const y = t * height;
        const wave = Math.sin(t * Math.PI * 2.5 + rng.range(0, 0.2)) * amp * 0.45;
        const curve = Math.pow((t - 0.5) * 2, 2) * (isE ? amp : -amp);
        coastPts.push([r2(clamp(baseLineX + curve + wave, isE ? width * 0.68 : width * 0.14, isE ? width * 0.86 : width * 0.32)), r2(y)]);
      }
      waterPoly = closeRing(
        ensurePositiveWinding(isE ? [...coastPts, [width, height], [width, 0]] : [...coastPts, [0, height], [0, 0]]),
      );
      const midIdx = Math.floor(samples * 0.5);
      pierStart.push(coastPts[midIdx]);
    }
    const piers: Vec2[][] = [];
    if (pierStart.length > 0 && settlementKind !== 'ruin') {
      const [px, py] = pierStart[0];
      const ox = seaEdge === 'east' ? 1 : seaEdge === 'west' ? -1 : 0;
      const oy = seaEdge === 'south' ? 1 : seaEdge === 'north' ? -1 : 0;
      const tx = -oy;
      const ty = ox;
      const pLen = 28;
      const pHW = 3.2;
      piers.push(
        closeRing(
          roundRing([
            [px - ox * 3 - tx * pHW, py - oy * 3 - ty * pHW],
            [px - ox * 3 + tx * pHW, py - oy * 3 + ty * pHW],
            [px + ox * pLen + tx * pHW, py + oy * pLen + ty * pHW],
            [px + ox * pLen - tx * pHW, py + oy * pLen - ty * pHW],
          ]),
        ),
      );
    }
    waterFeatures.push({
      id: 'wf-village-coast',
      kind: 'harbor',
      polygon: waterPoly,
      ...(piers.length > 0 ? { piers } : {}),
    });
    // Shift settlement center gently inland away from coastal sea polygon
    if (seaEdge === 'north' && cy < height * 0.50) cy = height * 0.54;
    else if (seaEdge === 'south' && cy > height * 0.50) cy = height * 0.46;
    else if (seaEdge === 'east' && cx > width * 0.50) cx = width * 0.46;
    else if (seaEdge === 'west' && cx < width * 0.50) cx = width * 0.54;
  }

  const makeOrganicBlobPoly = (
    bcx: number,
    bcy: number,
    rx: number,
    ry: number,
    sides = 14,
    jitterAmp = 0.14,
    phase = 0,
  ): Vec2[] => {
    const pts: Vec2[] = [];
    for (let i = 0; i < sides; i += 1) {
      const a = (i / sides) * Math.PI * 2;
      const w =
        1 +
        Math.sin(a * 2 + phase) * jitterAmp * 0.55 +
        Math.sin(a * 3 - phase * 0.7) * jitterAmp * 0.45 +
        rng.range(-jitterAmp * 0.25, jitterAmp * 0.25);
      pts.push(
        roundPt([
          clamp(bcx + Math.cos(a) * rx * w, 12, width - 12),
          clamp(bcy + Math.sin(a) * ry * w, 12, height - 12),
        ]),
      );
    }
    return closeRing(ensurePositiveWinding(pts));
  };

  const makeBuildingClusterHull = (
    blds: readonly StreetBuildingFootprint[],
    pad = 8,
    phase = 0,
  ): Vec2[] => {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const bd of blds) {
      for (const p of bd.polygon) {
        if (p[0] < minX) minX = p[0];
        if (p[0] > maxX) maxX = p[0];
        if (p[1] < minY) minY = p[1];
        if (p[1] > maxY) maxY = p[1];
      }
    }
    const hcx = (minX + maxX) * 0.5;
    const hcy = (minY + maxY) * 0.5;
    const hrx = Math.max(18, (maxX - minX) * 0.5 + pad);
    const hry = Math.max(14, (maxY - minY) * 0.5 + pad);
    return makeOrganicBlobPoly(hcx, hcy, hrx, hry, 14, 0.12, phase);
  };

  const waterCachesForRural = waterFeatures.map((wf) => buildPolyCache(wf.polygon));
  const addOrganicPatchworkFarms = (
    prefix: string,
    innerRx: number,
    innerRy: number,
    rings: number,
    sectors: number,
  ): void => {
    const outerRx = Math.min(width * 0.48, innerRx + Math.max(95, (width * 0.5 - innerRx) * 0.85));
    const outerRy = Math.min(height * 0.48, innerRy + Math.max(70, (height * 0.5 - innerRy) * 0.85));
    let fIdx = 0;
    for (let r = 0; r < rings; r += 1) {
      const f0 = r / rings;
      const f1 = (r + 1) / rings;
      const rx0 = innerRx + (outerRx - innerRx) * f0;
      const ry0 = innerRy + (outerRy - innerRy) * f0;
      const rx1 = innerRx + (outerRx - innerRx) * f1;
      const ry1 = innerRy + (outerRy - innerRy) * f1;
      const baseOff = r * 0.24;
      for (let s = 0; s < sectors; s += 1) {
        if (rng.chance(0.18)) continue;
        const a0 = (s / sectors) * Math.PI * 2 + baseOff + rng.range(-0.04, 0.04);
        const a1 = ((s + 1) / sectors) * Math.PI * 2 + baseOff - rng.range(0.02, 0.06);
        const am = (a0 + a1) * 0.5;
        const pts: Vec2[] = [
          [cx + Math.cos(a0) * rx0, cy + Math.sin(a0) * ry0],
          [cx + Math.cos(am) * (rx0 + rng.range(-4, 6)), cy + Math.sin(am) * (ry0 + rng.range(-4, 6))],
          [cx + Math.cos(a1) * rx0, cy + Math.sin(a1) * ry0],
          [cx + Math.cos(a1) * rx1, cy + Math.sin(a1) * ry1],
          [cx + Math.cos(am) * (rx1 + rng.range(-8, 10)), cy + Math.sin(am) * (ry1 + rng.range(-6, 8))],
          [cx + Math.cos(a0) * rx1, cy + Math.sin(a0) * ry1],
        ].map(([px, py]) => roundPt([clamp(px, 14, width - 14), clamp(py, 14, height - 14)]));
        const midPt = polygonCentroid(pts);
        if (waterCachesForRural.some((wc) => pointInPolyCache(midPt[0], midPt[1], wc))) continue;
        if (!isPlacedClearOfRoads(midPt[0], midPt[1], 10, 10, 2.0)) continue;
        blocks.push({
          id: `${prefix}-farm-${fIdx++}`,
          kind: 'farm',
          polygon: closeRing(ensurePositiveWinding(pts)),
          buildings: [],
        });
      }
    }
  };

  // Emit anchor-aligned approach lanes first so EVERY non-capital settlement connects to parent map roads
  const usedEdges = new Set<string>();
  const roadKind: StreetSegment['kind'] =
    settlementKind === 'airport' || settlementKind === 'town' ? 'arterial' : 'dirt_path';
  const mainRoadW = r2(mToUClamped(settlementKind === 'airport' ? 14 : settlementKind === 'town' ? 10 : 7.5, mpu, 2.2, 6.0));
  for (const a of anchors) {
    if (a.kind === 'air_lane' || a.kind === 'sea_lane') continue;
    usedEdges.add(a.edge);
    const target = anchorTarget(a);
    streets.push({
      id: `st-approach-${a.id}`,
      kind: a.kind === 'railway' ? 'rail' : roadKind,
      points: buildCurvedArterial([cx, cy], target, settlementKind === 'airport', rng.range(10, 26), rng),
      width: a.kind === 'railway' ? 4.2 : mainRoadW,
    });
  }
  const fallbackEdges: Array<{ edge: BoundaryAnchor['edge']; pt: Vec2 }> = [
    { edge: 'west', pt: [0, cy + rng.range(-height * 0.08, height * 0.08)] },
    { edge: 'east', pt: [width, cy + rng.range(-height * 0.08, height * 0.08)] },
    { edge: 'south', pt: [cx + rng.range(-width * 0.08, width * 0.08), height] },
    { edge: 'north', pt: [cx + rng.range(-width * 0.08, width * 0.08), 0] },
  ];
  const minRoads = settlementKind === 'town' ? 4 : settlementKind === 'airport' ? 2 : 3;
  for (const fe of fallbackEdges) {
    if (streets.length >= minRoads) break;
    if (usedEdges.has(fe.edge)) continue;
    streets.push({
      id: `st-road-${fe.edge}`,
      kind: roadKind,
      points: buildCurvedArterial([cx, cy], fe.pt, settlementKind === 'airport', rng.range(12, 30), rng),
      width: mainRoadW,
    });
  }

  let population = 320;
  let importance = 2;
  let boundaryHalfW = Math.min(width * 0.34, 240);
  let boundaryHalfH = Math.min(height * 0.34, 180);

  if (settlementKind === 'airport') {
    // Dedicated modern airport: paved main runway + parallel taxiway + apron + terminal + hangars + access road
    const rwLen = clamp(width * 0.72, 260, width - 80);
    const rwHalfW = clamp(mToU(22.5, mpu), 6.5, 16);
    const rwY = clamp(cy - height * 0.06, 80, height - 160);
    const rwX0 = clamp(cx - rwLen * 0.5, 40, width - rwLen - 40);
    const rwX1 = rwX0 + rwLen;
    streets.push({
      id: 'st-runway-main',
      kind: 'arterial',
      points: [roundPt([rwX0, rwY]), roundPt([rwX1, rwY])],
      width: r2(rwHalfW * 2),
      name: '主跑道',
    });
    const twY = rwY + rwHalfW * 3.1;
    streets.push({
      id: 'st-taxiway-main',
      kind: 'street',
      points: [roundPt([rwX0 + 24, twY]), roundPt([rwX1 - 24, twY])],
      width: r2(rwHalfW * 0.9),
      name: '滑行道',
    });
    for (const frac of [0.12, 0.38, 0.62, 0.88]) {
      const tx = rwX0 + rwLen * frac;
      streets.push({
        id: `st-taxi-link-${Math.round(frac * 100)}`,
        kind: 'street',
        points: [roundPt([tx, rwY]), roundPt([tx, twY])],
        width: r2(rwHalfW * 0.7),
      });
    }
    const apronY = twY + rwHalfW * 2.2;
    blocks.push({
      id: 'ap-apron',
      kind: 'plaza',
      zoneArchetype: 'workshop_harbor',
      polygon: closeRing(ensurePositiveWinding(makeRectPoly(cx, apronY, rwLen * 0.24, 34, 0).map(roundPt))),
      buildings: [],
    });
    const termW = clamp(mToU(110, mpu), 28, 70);
    const termH = clamp(mToU(34, mpu), 10, 24);
    const termY = apronY + 48;
    const termPoly = closeRing(ensurePositiveWinding(makeRectPoly(cx, termY, termW, termH, 0).map(roundPt)));
    blocks.push({
      id: 'ap-terminal',
      kind: 'core',
      zoneArchetype: 'royal_civic',
      polygon: closeRing(ensurePositiveWinding(makeRectPoly(cx, termY, termW + 10, termH + 8, 0).map(roundPt))),
      buildings: [
        {
          id: 'ap-b-terminal',
          polygon: termPoly,
          kind: 'core',
          roofColor: '#98a6ad',
          heightTier: 3,
          ridgeAngle: 0,
          zoneArchetype: 'royal_civic',
        },
      ],
    });
    // Maintenance hangars + control tower + cargo depot
    const hangarOffsets: Array<[number, number, number, number, string]> = [
      [-termW * 1.65, termY, 22, 16, '#8b959a'],
      [-termW * 2.35, termY, 22, 16, '#8b959a'],
      [termW * 1.65, termY, 20, 14, '#929b9f'],
      [termW * 2.30, termY, 18, 12, '#8b959a'],
      [termW * 1.15, apronY + 18, 9, 9, '#b5c0c4'], // control tower
    ];
    hangarOffsets.forEach(([ox, oy, hw, hh, color], i) => {
      const hx = clamp(cx + ox, hw + 20, width - hw - 20);
      const hy = clamp(oy, hh + 20, height - hh - 20);
      blocks.push({
        id: `ap-hangar-${i}`,
        kind: 'workshop',
        zoneArchetype: 'workshop_harbor',
        polygon: closeRing(ensurePositiveWinding(makeRectPoly(hx, hy, hw + 5, hh + 5, 0).map(roundPt))),
        buildings: [
          {
            id: `ap-b-hangar-${i}`,
            polygon: closeRing(ensurePositiveWinding(makeRectPoly(hx, hy, hw, hh, 0).map(roundPt))),
            kind: 'workshop',
            roofColor: color,
            heightTier: i === 4 ? 3 : 2,
            ridgeAngle: 0,
            zoneArchetype: 'workshop_harbor',
          },
        ],
      });
    });
    districtLabels.push(
      { name: '主跑道与停机坪', position: roundPt([cx, twY + 16]), kind: 'workshop', zoneArchetype: 'workshop_harbor' },
      { name: '航站楼与塔台区', position: roundPt([cx, termY + 28]), kind: 'core', zoneArchetype: 'royal_civic' },
    );
    population = 4800;
    importance = 4;
    boundaryHalfW = rwLen * 0.52;
    boundaryHalfH = Math.min(height * 0.42, 260);
  } else if (settlementKind === 'town') {
    // Authentic market town: dense cross-grid lanes, central paved plaza, 180–360 scaled buildings + outer farms
    const townRx = Math.min(width * 0.34, clamp(mToU(560, mpu), 180, 420));
    const townRy = Math.min(height * 0.34, clamp(mToU(420, mpu), 140, 310));
    boundaryHalfW = townRx;
    boundaryHalfH = townRy;
    // Market square at center (organic rounded plaza instead of sharp rectangle)
    blocks.push({
      id: 'tw-plaza-core',
      kind: 'plaza',
      zoneArchetype: 'commercial_bustling',
      polygon: makeOrganicBlobPoly(cx, cy, 26, 20, 14, 0.12, 0.4),
      buildings: [],
    });
    // Cross-streets & ring lane
    const ringPts: Vec2[] = [];
    for (let k = 0; k < 16; k += 1) {
      const a = (k / 16) * Math.PI * 2;
      ringPts.push(roundPt([cx + Math.cos(a) * townRx * 0.62, cy + Math.sin(a) * townRy * 0.62]));
    }
    ringPts.push(ringPts[0]);
    streets.push({ id: 'st-town-ring', kind: 'street', points: ringPts, width: r2(mToUClamped(11, mpu, 2.2, 4.0)) });
    for (let li = -2; li <= 2; li += 1) {
      if (li === 0) continue;
      const ly = cy + li * townRy * 0.30;
      const lx = cx + li * townRx * 0.30;
      streets.push({
        id: `st-town-h-${li}`,
        kind: 'alley',
        points: [roundPt([cx - townRx * 0.86, ly]), roundPt([cx + townRx * 0.86, ly])],
        width: r2(mToUClamped(7.0, mpu, 1.4, 2.8)),
      });
      streets.push({
        id: `st-town-v-${li}`,
        kind: 'alley',
        points: [roundPt([lx, cy - townRy * 0.86]), roundPt([lx, cy + townRy * 0.86])],
        width: r2(mToUClamped(7.0, mpu, 1.4, 2.8)),
      });
    }
    // Pack ~180-320 physically scaled buildings aligned along streets & organic ribbon clusters (not rigid grid!)
    const palette = ROOF_PALETTES_BY_ZONE.residential_middle;
    const commPal = ROOF_PALETTES_BY_ZONE.commercial_bustling;
    const townBuildings: StreetBuildingFootprint[] = [];
    const tryAddTownBldg = (
      bx: number,
      by: number,
      hw: number,
      hh: number,
      ang: number,
      isComm: boolean,
    ): boolean => {
      if (bx < hw + 10 || bx > width - hw - 10 || by < hh + 10 || by > height - hh - 10) return false;
      if (waterCachesForRural.some((wc) => pointInPolyCache(bx, by, wc))) return false;
      if (Math.abs(bx - cx) < 28 && Math.abs(by - cy) < 22) return false;
      if (!isPlacedClearOfRoads(bx, by, hw, hh, 1.0)) return false;
      for (const prev of townBuildings) {
        const pc = prev.polygon[0];
        if (Math.hypot(pc[0] - bx, pc[1] - by) < Math.max(hw, hh) * 1.95) return false;
      }
      townBuildings.push({
        id: `tw-b-${townBuildings.length}`,
        polygon: closeRing(ensurePositiveWinding(makeRectPoly(bx, by, hw, hh, ang).map(roundPt))),
        kind: isComm ? 'commercial' : 'residential',
        roofColor: isComm ? commPal[rng.nextInt(0, commPal.length - 1)] : palette[rng.nextInt(0, palette.length - 1)],
        heightTier: isComm ? 2 : rng.chance(0.25) ? 2 : 1,
        ridgeAngle: r2(ang),
        zoneArchetype: isComm ? 'commercial_bustling' : 'residential_middle',
      });
      return true;
    };
    // Ribbon frontage buildings hugging every town street segment
    for (const st of streets) {
      if (st.points.length < 2) continue;
      if (st.kind === 'dirt_path') continue;
      for (let si = 1; si < st.points.length; si += 1) {
        const p0 = st.points[si - 1];
        const p1 = st.points[si];
        const segLen = dist(p0, p1);
        if (segLen < 8) continue;
        const ux = (p1[0] - p0[0]) / segLen;
        const uy = (p1[1] - p0[1]) / segLen;
        const nx = -uy;
        const ny = ux;
        const ang = Math.atan2(uy, ux);
        const stepS = clamp(mToU(18, mpu), 8.5, 16);
        for (let d = stepS * 0.4; d < segLen - 2; d += stepS) {
          const sx = p0[0] + ux * d;
          const sy = p0[1] + uy * d;
          const dn = Math.hypot((sx - cx) / townRx, (sy - cy) / townRy);
          if (dn > 1.04) continue;
          const isComm = dn < 0.48;
          for (const side of [-1, 1] as const) {
            if (dn > 0.78 && rng.chance(0.28)) continue;
            const hw = clamp(mToU(rng.range(5.8, 10.2), mpu), 2.8, 6.8);
            const hh = clamp(mToU(rng.range(4.8, 8.2), mpu), 2.4, 5.4);
            const off = st.width * 0.5 + hh + 1.4;
            tryAddTownBldg(sx + nx * side * off, sy + ny * side * off, hw, hh, ang + rng.range(-0.06, 0.06), isComm);
          }
        }
      }
    }
    // Organic infill clusters inside town blocks (breaks hollow ring!)
    const stepU = clamp(mToU(28, mpu), 11, 24);
    for (let gy = cy - townRy * 0.84; gy <= cy + townRy * 0.84; gy += stepU) {
      for (let gx = cx - townRx * 0.84; gx <= cx + townRx * 0.84; gx += stepU) {
        const dn = Math.hypot((gx - cx) / townRx, (gy - cy) / townRy);
        if (dn > 0.90) continue;
        if (dn > 0.68 && rng.chance(0.42)) continue;
        const jx = gx + rng.range(-4.5, 4.5);
        const jy = gy + rng.range(-4.5, 4.5);
        const hw = clamp(mToU(rng.range(6.2, 10.8), mpu), 2.8, 6.8);
        const hh = clamp(mToU(rng.range(4.8, 8.4), mpu), 2.4, 5.6);
        tryAddTownBldg(jx, jy, hw, hh, rng.range(-0.35, 0.35), dn < 0.42);
      }
    }
    // Partition town buildings into 4 quadrant residential blocks for spatial locality & multi-block layout parity
    const quadDefs: Array<[number, number, number, number]> = [
      [cx - townRx, cy - townRy, cx, cy],
      [cx, cy - townRy, cx + townRx, cy],
      [cx - townRx, cy, cx, cy + townRy],
      [cx, cy, cx + townRx, cy + townRy],
    ];
    quadDefs.forEach(([, , , ], qi) => {
      const qb = townBuildings.filter((b) => {
        const p = b.polygon[0];
        return (
          (qi % 2 === 0 ? p[0] <= cx : p[0] > cx) &&
          (qi < 2 ? p[1] <= cy : p[1] > cy)
        );
      });
      if (qb.length > 0) {
        blocks.push({
          id: `tw-fabric-${qi}`,
          kind: 'residential',
          zoneArchetype: 'residential_middle',
          polygon: makeBuildingClusterHull(qb, 9, qi * 1.15),
          buildings: qb,
        });
      }
    });
    addOrganicPatchworkFarms('tw', townRx * 1.02, townRy * 1.02, 2, 10);
    // Radiating curved country dirt tracks linking the town ring out into surrounding patchwork farms
    for (let ti = 0; ti < 4; ti += 1) {
      const ta = (ti / 4) * Math.PI * 2 + 0.42;
      const startPt: Vec2 = [cx + Math.cos(ta) * townRx * 0.62, cy + Math.sin(ta) * townRy * 0.62];
      // Extend dirt tracks to the canvas border so they connect into surrounding countryside cleanly
      const cosT = Math.cos(ta);
      const sinT = Math.sin(ta);
      let rayT = Infinity;
      if (cosT > 1e-4) rayT = Math.min(rayT, (width - startPt[0]) / cosT);
      else if (cosT < -1e-4) rayT = Math.min(rayT, -startPt[0] / cosT);
      if (sinT > 1e-4) rayT = Math.min(rayT, (height - startPt[1]) / sinT);
      else if (sinT < -1e-4) rayT = Math.min(rayT, -startPt[1] / sinT);
      const endPt: Vec2 = [
        clamp(startPt[0] + cosT * rayT, 0, width),
        clamp(startPt[1] + sinT * rayT, 0, height),
      ];
      streets.push({
        id: `st-town-dirt-${ti}`,
        kind: 'dirt_path',
        points: buildCurvedArterial(startPt, endPt, false, 36, rng),
        width: r2(mToUClamped(5.5, mpu, 2.0, 4.0)),
      });
    }
    districtLabels.push(
      { name: '集市广场', position: roundPt([cx, cy]), kind: 'commercial', zoneArchetype: 'commercial_bustling' },
      { name: '外围民居坊', position: roundPt([cx - townRx * 0.52, cy - townRy * 0.45]), kind: 'residential', zoneArchetype: 'residential_middle' },
    );
    population = Math.max(1200, townBuildings.length * 16);
    importance = 3;
  } else if (settlementKind === 'ruin') {
    // Ancient ruin: weathered stone plaza, sparse broken rubble footprints, zero active wheat farms, low population
    boundaryHalfW = Math.min(width * 0.28, 220);
    boundaryHalfH = Math.min(height * 0.28, 165);
    blocks.push({
      id: 'ruin-plaza',
      kind: 'plaza',
      zoneArchetype: 'royal_civic',
      polygon: makeOrganicBlobPoly(cx, cy, 42, 32, 14, 0.16, 1.1),
      buildings: [],
    });
    const ruinColors = ['#7c776e', '#6f6a61', '#888278', '#68635b'];
    const ruinBuildings: StreetBuildingFootprint[] = [];
    for (let i = 0; i < 24; i += 1) {
      const a = (i / 24) * Math.PI * 2 + rng.range(-0.2, 0.2);
      const r = rng.range(48, Math.min(boundaryHalfW, boundaryHalfH) * 0.92);
      const bx = cx + Math.cos(a) * r;
      const by = cy + Math.sin(a) * r * 0.78;
      const hw = clamp(mToU(rng.range(5.5, 11), mpu), 3.0, 9.5);
      const hh = clamp(mToU(rng.range(4.0, 8.5), mpu), 2.5, 7.5);
      if (!isPlacedClearOfRoads(bx, by, hw, hh, 1.5)) continue;
      if (!isPlacedClearOfBlocks(bx, by, hw, hh, 2.0)) continue;
      const ang = rng.range(-0.6, 0.6);
      ruinBuildings.push({
        id: `ruin-b-${i}`,
        polygon: closeRing(ensurePositiveWinding(makeRectPoly(bx, by, hw, hh, ang).map(roundPt))),
        kind: 'core',
        roofColor: ruinColors[i % ruinColors.length],
        heightTier: 1,
        ridgeAngle: r2(ang),
        zoneArchetype: 'slum_tenement',
      });
    }
    blocks.push({
      id: 'ruin-remnants',
      kind: 'core',
      zoneArchetype: 'slum_tenement',
      polygon: makeOrganicBlobPoly(cx, cy, boundaryHalfW, boundaryHalfH, 16, 0.15, 2.3),
      buildings: ruinBuildings,
    });
    districtLabels.push({ name: '残垣核心遗迹', position: roundPt([cx, cy]), kind: 'core', zoneArchetype: 'royal_civic' });
    population = 0;
    importance = 2;
  } else {
    // Organic clustered village / landmark hamlet (28–55 properly scaled collision-checked cottages + farm patchwork)
    const isLandmark = settlementKind === 'landmark';
    const vilRx = Math.min(width * 0.28, clamp(mToU(isLandmark ? 240 : 280, mpu), 150, 260));
    const vilRy = Math.min(height * 0.28, clamp(mToU(isLandmark ? 185 : 220, mpu), 120, 210));
    boundaryHalfW = vilRx;
    boundaryHalfH = vilRy;
    blocks.push({
      id: 'v-green',
      kind: isLandmark ? 'plaza' : 'park',
      zoneArchetype: isLandmark ? 'royal_civic' : 'residential_middle',
      polygon: makeOrganicBlobPoly(cx, cy, 22, 17, 14, 0.15, 0.8),
      buildings: [],
    });
    const palette = ROOF_PALETTES_BY_ZONE.residential_middle;
    const cottages: StreetBuildingFootprint[] = [];
    const targetCottages = isLandmark ? 18 : 38;
    for (let attempt = 0; attempt < 220 && cottages.length < targetCottages; attempt += 1) {
      const a = rng.range(0, Math.PI * 2);
      const r = rng.range(30, Math.min(vilRx, vilRy) * 0.92);
      const bx = cx + Math.cos(a) * r;
      const by = cy + Math.sin(a) * r * 0.80;
      const hw = clamp(mToU(rng.range(4.8, 7.8), mpu), 2.8, 5.8);
      const hh = clamp(mToU(rng.range(3.6, 5.8), mpu), 2.2, 4.4);
      if (!isPlacedClearOfRoads(bx, by, hw, hh, 1.8)) continue;
      let hit = false;
      for (const prev of cottages) {
        const pc = prev.polygon[0];
        if (Math.hypot(pc[0] - bx, pc[1] - by) < Math.max(hw, hh) * 2.5) {
          hit = true;
          break;
        }
      }
      if (hit) continue;
      const ang = rng.range(-0.4, 0.4);
      cottages.push({
        id: `v-b-${cottages.length}`,
        polygon: closeRing(ensurePositiveWinding(makeRectPoly(bx, by, hw, hh, ang).map(roundPt))),
        kind: isLandmark && cottages.length === 0 ? 'core' : 'residential',
        roofColor: palette[rng.nextInt(0, palette.length - 1)],
        heightTier: isLandmark && cottages.length === 0 ? 2 : 1,
        ridgeAngle: r2(ang),
        zoneArchetype: isLandmark && cottages.length === 0 ? 'royal_civic' : 'residential_middle',
      });
    }
    // Partition village cottages into 4 quadrant residential blocks for spatial locality & multi-block layout parity
    const vQuadDefs: Array<[number, number, number, number]> = [
      [cx - vilRx, cy - vilRy, cx, cy],
      [cx, cy - vilRy, cx + vilRx, cy],
      [cx - vilRx, cy, cx, cy + vilRy],
      [cx, cy, cx + vilRx, cy + vilRy],
    ];
    vQuadDefs.forEach(([, , , ], qi) => {
      const qb = cottages.filter((b) => {
        const p = b.polygon[0];
        return (
          (qi % 2 === 0 ? p[0] <= cx : p[0] > cx) &&
          (qi < 2 ? p[1] <= cy : p[1] > cy)
        );
      });
      if (qb.length > 0) {
        blocks.push({
          id: `v-cluster-${qi}`,
          kind: 'residential',
          zoneArchetype: 'residential_middle',
          polygon: makeBuildingClusterHull(qb, 7, qi * 1.3 + 0.5),
          buildings: qb,
        });
      }
    });
    addOrganicPatchworkFarms('v', vilRx * 1.02, vilRy * 1.02, 2, 9);
    population = isLandmark ? 180 : Math.max(240, cottages.length * 10);
  }

  const boundaryRing = makeOrganicBlobPoly(
    clamp(cx, boundaryHalfW + 10, width - boundaryHalfW - 10),
    clamp(cy, boundaryHalfH + 10, height - boundaryHalfH - 10),
    boundaryHalfW,
    boundaryHalfH,
    16,
    0.11,
    0.2,
  );
  for (let c = 0; c < 10; c += 1) {
    const ca = (c / 10) * Math.PI * 2 + rng.range(-0.25, 0.25);
    const cr = rng.range(Math.max(boundaryHalfW, boundaryHalfH) * 0.72, Math.max(width, height) * 0.42);
    const gcx = cx + Math.cos(ca) * cr;
    const gcy = cy + Math.sin(ca) * cr * 0.65;
    if (settlementKind === 'airport' && Math.abs(gcy - cy) < 120) continue;
    const n = rng.nextInt(4, 6);
    const cid = `cl-village-${c}`;
    for (let k = 0; k < n; k += 1) {
      const a = rng.range(0, Math.PI * 2);
      const r = rng.range(2, 16);
      trees.push({
        position: roundPt([clamp(gcx + Math.cos(a) * r, 8, width - 8), clamp(gcy + Math.sin(a) * r, 8, height - 8)]),
        radius: r2(rng.range(3.5, 6.2)),
        kind: 'grove',
        clusterId: cid,
      });
    }
  }

  const streetLayout: StreetLayoutScene = {
    settlementKind,
    style: 'rural_village',
    morphology: config.morphology,
    metersPerUnit: config.metersPerUnit,
    waterFeatures,
    streets,
    blocks,
    trees,
    districtLabels,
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
        population,
        importance,
        status: settlementKind === 'ruin' ? 'ruined' : 'thriving',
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

export function buildCityByMorphology(
  settlementKind: SettlementKind,
  placeBaseTitle: string,
  width: number,
  height: number,
  anchors: readonly BoundaryAnchor[],
  config: ResolvedCityConfig,
  seed: string,
  rng: Prng,
  terrainHooks?: {
    elevationField?: CityElevationField;
    tensorField?: UrbanTensorField;
  },
): BuiltCityBundle {
  if (config.isRuralVillage && !config.survey) {
    return buildRuralVillage(settlementKind, placeBaseTitle, width, height, anchors, config, rng);
  }

  const isHarbor = config.morphology === 'crescent_harbor';
  const seaEdge: 'north' | 'south' | 'east' | 'west' =
    anchors.find((a) => a.kind === 'sea_lane' || a.kind === 'coastline')?.edge ?? 'south';
  const jitterX = config.cityScale === 'megacity' ? 0.022 : 0.055;
  const jitterY = config.cityScale === 'megacity' ? 0.020 : 0.04;
  const baseCoreX = isHarbor
    ? seaEdge === 'east'
      ? width * 0.40
      : seaEdge === 'west'
        ? width * 0.60
        : width * 0.5
    : width * 0.5;
  const baseCoreY = isHarbor
    ? seaEdge === 'north'
      ? height * 0.58
      : seaEdge === 'south'
        ? height * 0.42
        : height * 0.5
    : height * 0.48;
  const coreCenter: Vec2 = [
    baseCoreX + rng.range(-width * jitterX, width * jitterX),
    baseCoreY + rng.range(-height * jitterY, height * jitterY),
  ];

  // STEP 1 — Water, Winding Variable-Width Rivers, Sandbars & Continuous Stone Quay
  const water = buildWaterStep(width, height, coreCenter, config, anchors, rng);

  // STEP 2 — Organic Curved Walls (opened around quays / bridges) + Patrol Buffer
  const wallRes = buildWallsStep(width, height, coreCenter, config, water, anchors, rng);

  // STEP 2a — Clamp walled crescent_harbor piers strictly inside the ACTUAL coastal wall terminal endpoints (NOT northern outerRing bulge!)
  if (isHarbor && wallRes.walls.length > 0 && water.harborCoastline && water.waterFeatures[0]) {
    const w0 = wallRes.walls[0];
    const coastTerms: Vec2[] = [];
    for (const t of w0.watergateTowers ?? []) {
      if (minDistToPolylineXY(t[0], t[1], water.harborCoastline) <= 44) {
        coastTerms.push(t);
      }
    }
    if (coastTerms.length < 2 && w0.segments && w0.segments.length > 0) {
      for (const seg of w0.segments) {
        if (seg.length < 2) continue;
        for (const ep of [seg[0], seg[seg.length - 1]]) {
          if (minDistToPolylineXY(ep[0], ep[1], water.harborCoastline) <= 52) {
            coastTerms.push(ep);
          }
        }
      }
    }
    let coastMinX: number;
    let coastMaxX: number;
    if (coastTerms.length >= 2) {
      coastMinX = Math.min(...coastTerms.map((p) => p[0]));
      coastMaxX = Math.max(...coastTerms.map((p) => p[0]));
    } else {
      const outerOpen = stripClosingDuplicate(w0.outerRing);
      const nearCoast = outerOpen.filter((p) => minDistToPolylineXY(p[0], p[1], water.harborCoastline!) <= 64);
      const refPts = nearCoast.length >= 2 ? nearCoast : outerOpen;
      const wBox = bboxOfPts(refPts);
      coastMinX = wBox.minX;
      coastMaxX = wBox.maxX;
    }
    const seaAnchor = anchors.find((a) => a.kind === 'sea_lane' || a.kind === 'coastline');
    water.waterFeatures[0].piers = buildAnchoredHarborPiers(
      water.harborCoastline,
      width,
      rng.fork('harbor-piers-clamped'),
      seaAnchor,
      coastMinX + 28,
      coastMaxX - 28,
    );
  }
  // STEP 2b — On canal cities, prune any canal bridge or pier sitting outside the outer wall (0 dead-end farmland bridges!)
  if (
    (config.morphology === 'canal_venice' || config.waterFeatureMode === 'canal_network') &&
    wallRes.walls.length > 0
  ) {
    const outerCache = buildPolyCache(wallRes.walls[0].outerRing);
    const isInsideSafe = (pt: Vec2, margin: number): boolean =>
      pointInPolyCache(pt[0], pt[1], outerCache) && minDistToOpenRing(pt[0], pt[1], outerCache.open) >= margin;
    water.bridgeSpecs = water.bridgeSpecs.filter((bs) =>
      isInsideSafe(bs.spec.position, 14) && isInsideSafe(bs.a, 8) && isInsideSafe(bs.b, 8),
    );
    for (const wf of water.waterFeatures) {
      if (wf.kind !== 'canal') continue;
      if (wf.bridges) {
        wf.bridges = wf.bridges.filter((br) => {
          const halfL = (br.length ?? 20) * 0.5;
          const e1: Vec2 = [br.position[0] + Math.cos(br.angle) * halfL, br.position[1] + Math.sin(br.angle) * halfL];
          const e2: Vec2 = [br.position[0] - Math.cos(br.angle) * halfL, br.position[1] - Math.sin(br.angle) * halfL];
          return isInsideSafe(br.position, 14) && isInsideSafe(e1, 6) && isInsideSafe(e2, 6);
        });
      }
      if (wf.piers) {
        wf.piers = wf.piers.filter((pier) => pier.every((p) => isInsideSafe(p, 16)));
      }
    }
  }

  // STEP 2.5 — 6-Archetype Contiguous Urban Zone Planner (syncs districts, landmarks, streets & blocks!)
  const zonePlan = buildCityZonePlan(
    coreCenter,
    config,
    water,
    wallRes.walls,
    wallRes.urbanBoundaryRing,
    seed,
  );

  // STEP 3 — Gate-to-Core Staggered T/Y Arterials + Non-Uniform Bridges + External Gate Roads
  const l1Streets = buildArterialsAndExternalRoads(
    width,
    height,
    coreCenter,
    config,
    water,
    wallRes.walls,
    anchors,
    rng,
    terrainHooks?.tensorField,
  );

  if (config.survey) alignRoads(l1Streets, config.survey, anchors);

  // STEP 4 — Dry-ground ward cuts + zone-aware megacity BSP blocks + connected farmland
  const sub = buildBlocksAndAlleys(
    width,
    height,
    coreCenter,
    config,
    water,
    wallRes.walls,
    wallRes.urbanBoundaryRing,
    l1Streets,
    rng,
    { farmland: true, zonePlan, elevationField: terrainHooks?.elevationField },
  );

  const districtLabels = buildDistrictLabels(
    config,
    coreCenter,
    wallRes.urbanBoundaryRing,
    water.waterCaches,
    wallRes.wallSegCaches,
    zonePlan,
    sub.blocks,
  );
  const microContours = buildHydrologyAwareMicroContours(
    {
      width,
      height,
      seed,
      coreCenter,
      waterFeatures: water.waterFeatures,
      moatRings: wallRes.walls
        .filter((w) => w.hasMoat)
        .map((w) => ({ outer: w.outerRing })),
      coastEdge: anchors.find((a) => a.kind === 'coastline' || a.kind === 'sea_lane')?.edge,
      settlementKind,
    },
    terrainHooks?.elevationField,
  );

  const style: StreetLayoutScene['style'] = config.morphology === 'crescent_harbor' ? 'port_city' : 'walled_city';

  const streetLayout: StreetLayoutScene = {
    settlementKind,
    style,
    morphology: config.morphology,
    metersPerUnit: config.metersPerUnit,
    cityScale: config.cityScale,
    prosperity: config.prosperity,
    ...(wallRes.walls.length > 0 ? { wall: wallRes.walls[0], walls: wallRes.walls } : { walls: [] }),
    waterFeatures: water.waterFeatures,
    streets: [...l1Streets, ...sub.blockStreets],
    blocks: sub.blocks,
    suburbZones: sub.suburbZones,
    districtLabels,
    marketStalls: [],
    trees: [],
    microContours,
    coreCenter: roundPt(coreCenter),
  };

  const routes: RouteEntity[] = [];
  const harborWf = water.waterFeatures.find((wf) => wf.kind === 'harbor');
  if (harborWf && harborWf.piers && harborWf.piers.length > 0) {
    for (const anchor of anchors) {
      if (anchor.kind !== 'sea_lane') continue;
      const startPt: Vec2 = anchor.position;
      let bestTip: Vec2 = harborWf.piers[0][2] ?? harborWf.piers[0][0];
      let bestD = Infinity;
      for (const pier of harborWf.piers) {
        const tip = pier[2] ?? pier[0];
        const d = dist(startPt, tip);
        if (d < bestD) {
          bestD = d;
          bestTip = tip;
        }
      }
      const midPt: Vec2 =
        anchor.edge === 'north'
          ? [(startPt[0] + bestTip[0]) * 0.5, Math.min(startPt[1], bestTip[1]) - 28]
          : anchor.edge === 'east'
            ? [Math.max(startPt[0], bestTip[0]) + 28, (startPt[1] + bestTip[1]) * 0.5]
            : anchor.edge === 'west'
              ? [Math.min(startPt[0], bestTip[0]) - 28, (startPt[1] + bestTip[1]) * 0.5]
              : [(startPt[0] + bestTip[0]) * 0.5, Math.max(startPt[1], bestTip[1]) + 28];
      routes.push({
        id: `route-sea-${anchor.id}`,
        name: anchor.label?.trim() || '港湾航线',
        kind: 'sea_lane',
        waypoints: [
          roundPt(startPt),
          roundPt([clamp(midPt[0], 0, width), clamp(midPt[1], 0, height)]),
          roundPt(bestTip),
        ],
        status: 'active',
        source: 'generated',
      });
    }
  }

  return {
    streetLayout,
    settlements: [
      {
        id: 'center-settlement',
        name: placeBaseTitle,
        kind: settlementKind,
        position: roundPt(coreCenter),
        population:
          config.cityScale === 'megacity'
            ? 1200000
            : config.cityScale === 'grand_city'
              ? 120000
              : settlementKind === 'fortress'
                ? 8500
                : 12000,
        importance: config.cityScale === 'megacity' ? 5 : 4,
        status: 'thriving',
        source: 'generated',
      },
    ],
    routes,
    annotations: [],
    urbanBoundaryRing: wallRes.urbanBoundaryRing,
    ringRolesByBlockId: sub.ringRolesByBlockId,
    wallSegCaches: wallRes.wallSegCaches,
    zonePlan,
  };
}

/* -------------------------------------------------------------------------- */
/* 11. Multi-Tier Vertical Builders (`tiered_citadel`, `stacked_decks`, `B1`) */
/* -------------------------------------------------------------------------- */

export interface BuiltTierBundle {
  tier: CityTierSpec;
  streetLayout: StreetLayoutScene;
  settlements: SettlementEntity[];
  routes: RouteEntity[];
  annotations: AnnotationEntity[];
  terraceRing: Vec2[];
  ringRolesByBlockId: Map<string, CityLandmarkRingHint>;
  wallSegCaches: WallSegCache[];
  zonePlan?: CityZonePlan | null;
}

export function buildUpperTierBundle(
  tier: CityTierSpec,
  stackMode: CityStackMode,
  settlementKind: SettlementKind,
  placeBaseTitle: string,
  width: number,
  height: number,
  prevRing: readonly Vec2[],
  config: ResolvedCityConfig,
  seed: string,
  rng: Prng,
): BuiltTierBundle {
  const prevCache = buildPolyCache(prevRing);
  const ratio = clamp(
    tier.radiusRatio ?? computeDefaultTierRadiusRatio(stackMode, tier.zIndex, 3),
    0.42,
    stackMode === 'stacked_decks' ? 0.98 : 0.88,
  );
  // Scale directly relative to baseOuterRing (non-compounding!) so 4-tier stacks preserve declared area ratios
  const scaleFactor = clamp(ratio, 0.42, stackMode === 'stacked_decks' ? 0.98 : 0.88);
  const terraceRing = closeRing(
    ensurePositiveWinding(
      scaleRingAround(prevCache.open, prevCache.cx, prevCache.cy, scaleFactor, scaleFactor).map(roundPt),
    ),
  );
  const tOpen = stripClosingDuplicate(terraceRing);
  const tCenter = polygonCentroid(tOpen);
  const findExtremeIdx = (dirY: 1 | -1): number => {
    let bestI = 0;
    let bestScore = -Infinity;
    for (let i = 0; i < tOpen.length; i += 1) {
      const score = (tOpen[i][1] - tCenter[1]) * dirY - Math.abs(tOpen[i][0] - tCenter[0]) * 0.35;
      if (score > bestScore) {
        bestScore = score;
        bestI = i;
      }
    }
    return bestI;
  };
  const sIdx = findExtremeIdx(1);
  const nIdx = findExtremeIdx(-1);
  const sPt = roundPt(tOpen[sIdx]);
  const nPt = roundPt(tOpen[nIdx]);
  const isOrthTier = config.morphology === 'imperial_grid';
  const sAng = computeOutwardNormalAngle(
    sPt,
    tOpen[(sIdx - 1 + tOpen.length) % tOpen.length],
    tOpen[(sIdx + 1) % tOpen.length],
    tCenter,
    isOrthTier,
  );
  const nAng = computeOutwardNormalAngle(
    nPt,
    tOpen[(nIdx - 1 + tOpen.length) % tOpen.length],
    tOpen[(nIdx + 1) % tOpen.length],
    tCenter,
    isOrthTier,
  );
  const wall: StreetWallRing = {
    outerRing: terraceRing,
    gates: [
      { id: `gate-${tier.id}-s`, name: `${tier.shortCode} 南门`, position: sPt, angle: sAng, kind: stackMode === 'stacked_decks' ? 'rail_gate' : 'gate' },
      { id: `gate-${tier.id}-n`, name: `${tier.shortCode} 北门`, position: nPt, angle: nAng, kind: 'gate' },
    ],
    thickness: 6.2,
    ringRole: 'outer',
  };
  const tierSpine: StreetSegment = {
    id: `st-tier-axis-${tier.id}`,
    kind: 'arterial',
    points: [nPt, roundPt(tCenter), sPt],
    width: r2(mToUClamped(20.0, config.metersPerUnit, 3.8, 6.8)),
  };
  const wallSegCaches = buildWallSegCaches([wall], 5.5);
  const emptyWater: WaterBuildResult = {
    waterFeatures: [],
    waterCaches: [],
    quayStreets: [],
    riverCenterlines: [],
    bridgeSpecs: [],
  };
  const tierZonePlan = buildCityZonePlan(
    [prevCache.cx, prevCache.cy],
    { ...config, waterFeatureMode: 'none' },
    emptyWater,
    [wall],
    terraceRing,
    `${seed}:${tier.id}`,
  );
  const sub = buildBlocksAndAlleys(
    width,
    height,
    [prevCache.cx, prevCache.cy],
    { ...config, waterFeatureMode: 'none' },
    emptyWater,
    [wall],
    terraceRing,
    [tierSpine],
    rng,
    { farmland: false, zonePlan: tierZonePlan },
  );

  const streetLayout: StreetLayoutScene = {
    settlementKind,
    style: 'walled_city',
    morphology: config.morphology,
    metersPerUnit: config.metersPerUnit,
    cityScale: config.cityScale,
    prosperity: config.prosperity,
    ...(stackMode === 'stacked_decks' ? { groundTint: '#D8D5CE' } : {}),
    wall,
    walls: [wall],
    waterFeatures: [],
    streets: [tierSpine, ...sub.blockStreets],
    blocks: sub.blocks,
    coreCenter: roundPt([prevCache.cx, prevCache.cy]),
    tierMeta: {
      layerId: tier.id,
      zIndex: tier.zIndex,
      label: tier.label,
      shortCode: tier.shortCode,
      stackMode,
      radiusRatio: ratio,
      terraceOuterRing: deepClone(terraceRing),
      lowerTierShadowRing: deepClone(prevRing.slice()),
      ...(tier.role ? { role: tier.role } : {}),
    },
  };

  return {
    tier,
    streetLayout,
    settlements: [
      {
        id: `center-${tier.id}`,
        name: `${placeBaseTitle} · ${tier.shortCode}`,
        kind: settlementKind,
        position: roundPt([prevCache.cx, prevCache.cy]),
        population: 12000,
        importance: 4,
        status: 'thriving',
        source: 'generated',
      },
    ],
    routes: [],
    annotations: [],
    terraceRing,
    ringRolesByBlockId: sub.ringRolesByBlockId,
    wallSegCaches,
    zonePlan: tierZonePlan,
  };
}

export function buildUnderworldTierBundle(
  tier: CityTierSpec,
  stackMode: CityStackMode,
  settlementKind: SettlementKind,
  placeBaseTitle: string,
  width: number,
  height: number,
  baseRing: readonly Vec2[],
  mpu: number,
  rng: Prng,
): BuiltTierBundle {
  const bc = buildPolyCache(baseRing);
  const uwScale = clamp(tier.radiusRatio ?? 0.72, 0.45, 0.95);
  const blocks: StreetBlockZone[] = [];
  const streets: StreetSegment[] = [];
  const placedCenters: Array<{ x: number; y: number; r: number }> = [];
  for (let i = 0; i < 12; i += 1) {
    const a = (i / 12) * Math.PI * 2 + rng.range(-0.10, 0.10);
    const maxR = Math.max(100, Math.min(bc.maxX - bc.minX, bc.maxY - bc.minY) * 0.42 * uwScale);
    let px = bc.cx;
    let py = bc.cy;
    let placedOk = false;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const r = rng.range(72, Math.max(96, maxR));
      const candX = clamp(bc.cx + Math.cos(a + attempt * 0.08) * r, 80, width - 80);
      const candY = clamp(bc.cy + Math.sin(a + attempt * 0.08) * r * 0.72, 80, height - 80);
      if (placedCenters.every((pc) => Math.hypot(pc.x - candX, pc.y - candY) >= pc.r + 36)) {
        px = candX;
        py = candY;
        placedOk = true;
        break;
      }
    }
    if (!placedOk) continue;
    placedCenters.push({ x: px, y: py, r: 36 });
    const poly = closeRing(ensurePositiveWinding(makeRectPoly(px, py, 30, 22, rng.range(-0.35, 0.35)).map(roundPt)));
    blocks.push({
      id: `uw-${i}`,
      kind: i % 3 === 0 ? 'commercial' : 'residential',
      zoneArchetype: i % 3 === 0 ? 'commercial_bustling' : 'slum_tenement',
      polygon: poly,
      buildings: [],
    });
    // Tunnel alleys stop at the cavern-block frontage (never cutting through houses)
    const open = stripClosingDuplicate(poly);
    let endPt: Vec2 = [px, py];
    for (let s = 0; s < 40; s += 1) {
      if (polySegDistance(open, bc.cx, bc.cy, endPt[0], endPt[1]) >= 3.4) break;
      endPt = [bc.cx + (endPt[0] - bc.cx) * 0.94, bc.cy + (endPt[1] - bc.cy) * 0.94];
    }
    if (dist([bc.cx, bc.cy], endPt) > 12) {
      streets.push({
        id: `uw-st-${i}`,
        kind: 'alley',
        points: [roundPt([bc.cx, bc.cy]), roundPt(endPt)],
        width: 5.2,
      });
    }
  }
  const streetLayout: StreetLayoutScene = {
    settlementKind,
    style: 'walled_city',
    groundTint: '#232028',
    metersPerUnit: mpu,
    walls: [],
    waterFeatures: [],
    streets,
    blocks,
    coreCenter: roundPt([bc.cx, bc.cy]),
    tierMeta: {
      layerId: tier.id,
      zIndex: tier.zIndex,
      label: tier.label,
      shortCode: tier.shortCode,
      stackMode,
      radiusRatio: 0.72,
      role: 'underworld',
    },
  };
  return {
    tier,
    streetLayout,
    settlements: [
      {
        id: `center-${tier.id}`,
        name: `${placeBaseTitle} · ${tier.shortCode}`,
        kind: 'landmark',
        position: roundPt([bc.cx, bc.cy]),
        population: 2000,
        importance: 3,
        status: 'thriving',
        source: 'generated',
      },
    ],
    routes: [],
    annotations: [],
    terraceRing: baseRing.slice(),
    ringRolesByBlockId: new Map(),
    wallSegCaches: [],
    zonePlan: null,
  };
}

export function computeAlignedVerticalLinks(
  orderedBundlesAsc: readonly BuiltTierBundle[],
  width: number,
  height: number,
): VerticalPortal[] {
  const portals: VerticalPortal[] = [];
  for (let i = 0; i < orderedBundlesAsc.length; i += 1) {
    orderedBundlesAsc[i].streetLayout.verticalLinks = [];
  }
  for (let i = 0; i < orderedBundlesAsc.length - 1; i += 1) {
    const lower = orderedBundlesAsc[i];
    const upper = orderedBundlesAsc[i + 1];
    const center: Vec2 = upper.streetLayout.coreCenter ?? [width * 0.5, height * 0.5];
    // Stagger portal coordinates per tier transition so middle tiers (2F) never overlap up/down portals at 0.00u!
    const xStagger = (i % 2 === 0 ? -1 : 1) * (24 + i * 14);
    const offsets: Array<[number, number, string]> = [
      [xStagger, 56 + i * 10, '南'],
      [-xStagger, -(56 + i * 10), '北'],
    ];
    const useElevator =
      upper.streetLayout.tierMeta?.stackMode === 'stacked_decks' && upper.tier.zIndex >= 1;
    const upperCache = buildPolyCache(upper.terraceRing);
    for (let k = 0; k < offsets.length; k += 1) {
      const [ox, oy, dir] = offsets[k];
      let px = clamp(center[0] + ox, 80, width - 80);
      let py = clamp(center[1] + oy, 80, height - 80);
      if (!pointInPolyCache(px, py, upperCache)) {
        px = center[0] + ox * 0.45;
        py = center[1] + oy * 0.45;
      }
      const pos: Vec2 = [clamp(px, 80, width - 80), clamp(py, 80, height - 80)];
      const kind: VerticalPortalKind = useElevator ? 'elevator' : 'stairs';
      const linkKind: StreetVerticalLinkKind = useElevator ? 'elevator' : 'stairway';
      const pid = `vportal-${lower.tier.id}-${upper.tier.id}-${k}`;
      portals.push({
        id: pid,
        kind,
        label: `${lower.tier.shortCode} ↔ ${upper.tier.shortCode} (${dir})`,
        fromZLayerId: lower.tier.id,
        toZLayerId: upper.tier.id,
        position: roundPt(pos),
      });
      lower.streetLayout.verticalLinks!.push({
        id: `${pid}-up`,
        kind: linkKind,
        label: `通往 ${upper.tier.shortCode} (${dir})`,
        position: roundPt(pos),
        fromLayerId: lower.tier.id,
        toLayerId: upper.tier.id,
        direction: 'up',
      });
      upper.streetLayout.verticalLinks!.push({
        id: `${pid}-down`,
        kind: linkKind,
        label: `通往 ${lower.tier.shortCode} (${dir})`,
        position: roundPt(pos),
        fromLayerId: upper.tier.id,
        toLayerId: lower.tier.id,
        direction: 'down',
      });
    }
  }
  return portals;
}

/* -------------------------------------------------------------------------- */
/* 12. Plugin Entry Point (`generateSettlementStreetMap`)                     */
/* -------------------------------------------------------------------------- */

export function finalizeStreetLayoutBuildings(
  layout: StreetLayoutScene,
  width: number = DEFAULT_COORDINATE_WIDTH,
  height: number = DEFAULT_COORDINATE_HEIGHT,
  boundaryRing?: readonly Vec2[],
  wallSegCaches?: readonly WallSegCache[],
): void {
  if (layout.style === 'rural_village') return;
  const seed = layout.fineBuildingSeed;
  fineUrbanBuildingCache.delete(layout);
  buildingCtxCache.delete(layout);
  const { result: synth, ctx: synthCtx } = finalizeUrbanBlocksCold(layout, seed);

  // Build organic Poisson-clustered trees & market stalls AFTER final landmarks & buildings for zero clipping!
  const wallsList = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  const effectiveBoundary =
    boundaryRing && boundaryRing.length >= 3
      ? boundaryRing
      : wallsList[0]?.outerRing ?? makeRectPoly(width * 0.5, height * 0.5, width * 0.4, height * 0.4, 0);
  const effectiveWallCaches = wallSegCaches ?? buildWallSegCaches(wallsList, 5.5);
  const waterCaches = synthCtx
    ? synthCtx.waterCaches.filter((c) => c.open.length >= 3)
    : layout.waterFeatures.map((wf) => buildPolyCache(wf.polygon)).filter((c) => c.open.length >= 3);
  const ecoRng = FastXoshiroPrng.fromSeed(`${seed ?? 'eco-v15'}::poisson-ecology`);

  const isUnderworld = layout.tierMeta?.role === 'underworld' || (layout.tierMeta?.zIndex ?? 0) < 0;
  const isMultiTierLayout = Boolean(layout.tierMeta && layout.tierMeta.stackMode !== 'single');
  const maxTreesForTier = isMultiTierLayout
    ? (layout.tierMeta?.zIndex ?? 0) > 0
      ? 90
      : 280
    : 520;
  if (!isUnderworld) {
    // Emit market stalls BEFORE trees so any large empty non-slum plaza with < 2 stalls & low landmark coverage
    // converts cleanly into a landscaped garden park (eliminating empty blank urban voids!).
    layout.marketStalls = buildMarketStalls(
      layout.blocks,
      layout.metersPerUnit ?? 3.0,
      ecoRng.fork('stalls'),
      layout.landmarks ?? [],
      synth.buildings,
      waterCaches,
    );
    const lmOpenPolys: Array<{ open: Vec2[]; box: BBox4 }> = [];
    for (const lm of layout.landmarks ?? []) {
      const parts = lm.wings ? [lm.footprint, ...lm.wings] : [lm.footprint];
      for (const p of parts) {
        const open = stripClosingDuplicate(p);
        if (open.length >= 3) lmOpenPolys.push({ open, box: bboxOfPts(open) });
      }
    }
    const stallsList = layout.marketStalls ?? [];
    for (const blk of layout.blocks) {
      if (
        blk.kind !== 'plaza' ||
        blk.zoneArchetype === 'slum_tenement' ||
        blk.id === 'plaza-ceremonial-forecourt' ||
        blk.id.startsWith('plaza-bridgehead-')
      ) {
        continue;
      }
      const open = stripClosingDuplicate(blk.polygon);
      if (open.length < 3 || Math.abs(signedArea(open)) < 260) continue;
      let stallHits = 0;
      for (let si = 0; si < stallsList.length; si += 1) {
        const sc = stallsList[si].center;
        if (pointInOpenPolyXY(sc[0], sc[1], open)) {
          stallHits += 1;
          if (stallHits >= 2) break;
        }
      }
      if (stallHits >= 2) continue;
      // Estimate landmark coverage inside this plaza
      const bb = bboxOfPts(open);
      const nearLm: Vec2[][] = [];
      for (let li = 0; li < lmOpenPolys.length; li += 1) {
        const lp = lmOpenPolys[li];
        if (bb.maxX >= lp.box.minX && bb.minX <= lp.box.maxX && bb.maxY >= lp.box.minY && bb.minY <= lp.box.maxY) {
          nearLm.push(lp.open);
        }
      }
      if (nearLm.length === 0) {
        blk.kind = 'park';
        continue;
      }
      let insideN = 0;
      let lmHitN = 0;
      for (let iy = 0; iy < 5; iy += 1) {
        const sy = bb.minY + ((iy + 0.5) / 5) * (bb.maxY - bb.minY);
        for (let ix = 0; ix < 5; ix += 1) {
          const sx = bb.minX + ((ix + 0.5) / 5) * (bb.maxX - bb.minX);
          if (!pointInOpenPolyXY(sx, sy, open)) continue;
          insideN += 1;
          for (let li = 0; li < nearLm.length; li += 1) {
            if (pointInOpenPolyXY(sx, sy, nearLm[li])) {
              lmHitN += 1;
              break;
            }
          }
        }
      }
      if (insideN > 0 && lmHitN / insideN < 0.28) {
        blk.kind = 'park';
      }
    }
    layout.trees = buildClusteredTrees(
      width,
      height,
      effectiveBoundary,
      waterCaches,
      effectiveWallCaches,
      layout.suburbZones ?? [],
      layout.blocks,
      ecoRng,
      synth.buildings,
      layout.landmarks ?? [],
      layout.streets,
      maxTreesForTier,
      synthCtx
        ? {
            roads: synthCtx.roads,
            roadGrid: synthCtx.roadGrid,
            visitR: synthCtx.visitR,
            stamp: synthCtx.stamp,
          }
        : undefined,
    );
  }
}
