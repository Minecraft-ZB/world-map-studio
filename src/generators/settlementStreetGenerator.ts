/**
 * World Map Studio — On-Demand Settlement & Rural Village Street Generator
 * (`src/generators/settlementStreetGenerator.ts`)
 *
 * 100% pure TypeScript — ZERO React, ZERO DOM, ZERO browser globals.
 * Deterministically synthesizes high-craft cartographic street, block, building,
 * wall/gate, harbor/pier, river/bridge, and patchwork-farmland layouts stored in
 * `doc.extensions['wms.streetLayout']` alongside standard editable routes,
 * settlements, and annotations.
 */

import {
  createDefaultBuildingZLayers,
  createDefaultWorldZLayers,
  type BoundaryAnchor,
  type BoundaryAnchorEdge,
  type MapScaleKind,
  type VerticalPortal,
  type VerticalPortalKind,
  type ZLayer,
} from '../schema/atlas';
import type {
  CityBlueprintSpec,
  CityLandmarkCategory,
  CityLandmarkDistrictHint,
  CityLandmarkSize,
  CityLandmarkSpec,
  CityNamedStreetSpec,
  CityStackMode,
  CityTierSpec,
  RenderedCityLandmark,
  StreetBlockKind,
  StreetBlockZone,
  StreetBuildingFootprint,
  StreetLayoutScene,
  StreetSegment,
  StreetTierMeta,
  StreetVerticalLink,
  StreetVerticalLinkKind,
  StreetWallGate,
  StreetWallRing,
  StreetWaterFeature,
} from '../schema/engine-contract';
import {
  DEFAULT_COORDINATE_HEIGHT,
  DEFAULT_COORDINATE_WIDTH,
  type AnnotationEntity,
  type MapDocumentV1,
  type RouteEntity,
  type SettlementEntity,
  type SettlementKind,
  type Vec2,
} from '../schema/types';
import {
  CITY_BLUEPRINT_EXTENSION_KEY,
  STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY,
  STREET_LAYOUT_EXTENSION_KEY,
  generateDocument,
} from '../engine/generator';
import {
  chaikinSmoothOpen,
  clamp,
  closeRing,
  computeBBox,
  dist,
  distanceToPolyline,
  ensurePositiveWinding,
  pointInPolygon,
  pointToSegmentDistance,
  polygonArea,
  polygonCentroid,
  stripClosingDuplicate,
} from '../engine/geometry';
import { buildAirLaneArc } from '../engine/pathfinding';
import { createPrng, type Prng } from '../engine/prng';
import type { MapGeneratorContext, MapGeneratorPlugin } from '../engine/registry';
import { deepClone } from '../engine/utils';
import {
  CITY_LANDMARK_CATEGORY_META,
  computeDefaultTierRadiusRatio,
  normalizeCityBlueprintSpec,
} from './cityBlueprintParser';

export const SETTLEMENT_STREET_GENERATOR_ID = 'settlement-street' as const;

/* -------------------------------------------------------------------------- */
/* 1. Scale & Style Resolution Helpers                                        */
/* -------------------------------------------------------------------------- */

export function resolveStreetStyle(
  settlementKind: SettlementKind,
): StreetLayoutScene['style'] {
  if (
    settlementKind === 'capital' ||
    settlementKind === 'city' ||
    settlementKind === 'fortress'
  ) {
    return 'walled_city';
  }
  if (settlementKind === 'port') {
    return 'port_city';
  }
  return 'rural_village';
}

export function getSettlementMetersPerUnit(
  settlementKind: SettlementKind,
  scaleKind: MapScaleKind,
): number {
  if (scaleKind === 'interior') return 0.05;
  if (scaleKind === 'manor') return 0.1;
  if (scaleKind === 'district') return 0.5;
  switch (settlementKind) {
    case 'capital':
      return 15;
    case 'city':
      return 10;
    case 'port':
    case 'airport':
      return 8;
    case 'fortress':
      return 4;
    case 'town':
      return 3;
    case 'village':
    case 'ruin':
    case 'landmark':
      return 2;
  }
}

/* -------------------------------------------------------------------------- */
/* 2. Pure 2D Computational Geometry Primitives                               */
/* -------------------------------------------------------------------------- */

function roundPt(x: number, y: number): Vec2 {
  return [Math.round(x * 100) / 100, Math.round(y * 100) / 100];
}

function makeClosedCwPolygon(points: readonly Vec2[]): Vec2[] {
  const positive = ensurePositiveWinding(points.map((p): Vec2 => [p[0], p[1]]));
  return closeRing(positive).map((p) => roundPt(p[0], p[1]));
}

function shrinkPolygon(ring: readonly Vec2[], factor: number): Vec2[] {
  const open = stripClosingDuplicate(ring);
  if (open.length < 3) return [];
  const [cx, cy] = polygonCentroid(open);
  const out = open.map(
    ([x, y]): Vec2 => [cx + (x - cx) * factor, cy + (y - cy) * factor],
  );
  return makeClosedCwPolygon(out);
}

function buildCurvedPath(
  from: Vec2,
  to: Vec2,
  bendOffset: number,
  width: number,
  height: number,
  smoothPasses = 2,
): Vec2[] {
  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  const len = Math.hypot(dx, dy);
  if (len < 6) {
    return [roundPt(from[0], from[1]), roundPt(to[0], to[1])];
  }
  const nx = -dy / len;
  const ny = dx / len;
  const p1: Vec2 = [
    clamp(from[0] + dx * 0.33 + nx * bendOffset, 4, width - 4),
    clamp(from[1] + dy * 0.33 + ny * bendOffset, 4, height - 4),
  ];
  const p2: Vec2 = [
    clamp(from[0] + dx * 0.67 - nx * bendOffset * 0.45, 4, width - 4),
    clamp(from[1] + dy * 0.67 - ny * bendOffset * 0.45, 4, height - 4),
  ];
  const smoothed = chaikinSmoothOpen([from, p1, p2, to], smoothPasses, width, height);
  return smoothed.map((p) => roundPt(p[0], p[1]));
}

function segmentIntersection(
  a1: Vec2,
  a2: Vec2,
  b1: Vec2,
  b2: Vec2,
): { point: Vec2; t: number; u: number } | null {
  const rX = a2[0] - a1[0];
  const rY = a2[1] - a1[1];
  const sX = b2[0] - b1[0];
  const sY = b2[1] - b1[1];
  const denom = rX * sY - rY * sX;
  if (Math.abs(denom) < 1e-9) return null;
  const qpx = b1[0] - a1[0];
  const qpy = b1[1] - a1[1];
  const t = (qpx * sY - qpy * sX) / denom;
  const u = (qpx * rY - qpy * rX) / denom;
  if (t >= 0 && t <= 1 && u >= 0 && u <= 1) {
    return {
      point: roundPt(a1[0] + t * rX, a1[1] + t * rY),
      t,
      u,
    };
  }
  return null;
}

function intersectRayWithClosedPolygon(
  origin: Vec2,
  target: Vec2,
  closedRing: readonly Vec2[],
): { point: Vec2; edgeAngle: number; outwardAngle: number } | null {
  const open = stripClosingDuplicate(closedRing);
  if (open.length < 3) return null;
  const dx = target[0] - origin[0];
  const dy = target[1] - origin[1];
  const len = Math.hypot(dx, dy);
  if (len < 1e-4) return null;
  // Extend ray generously so it always crosses the wall ring
  const far: Vec2 = [origin[0] + (dx / len) * 5000, origin[1] + (dy / len) * 5000];

  let bestT = Infinity;
  let bestHit: { point: Vec2; edgeAngle: number; outwardAngle: number } | null = null;

  for (let i = 0; i < open.length; i += 1) {
    const e0 = open[i];
    const e1 = open[(i + 1) % open.length];
    const hit = segmentIntersection(origin, far, e0, e1);
    if (hit && hit.t < bestT) {
      bestT = hit.t;
      const edgeAngle = Math.atan2(e1[1] - e0[1], e1[0] - e0[0]);
      const outwardAngle = Math.atan2(hit.point[1] - origin[1], hit.point[0] - origin[0]);
      bestHit = { point: hit.point, edgeAngle, outwardAngle };
    }
  }
  return bestHit;
}

function buildRibbonPolygon(
  centerline: readonly Vec2[],
  halfWidth: number,
  width: number,
  height: number,
): Vec2[] {
  if (centerline.length < 2) return [];
  const leftSide: Vec2[] = [];
  const rightSide: Vec2[] = [];

  for (let i = 0; i < centerline.length; i += 1) {
    const prev = centerline[Math.max(0, i - 1)];
    const next = centerline[Math.min(centerline.length - 1, i + 1)];
    const dx = next[0] - prev[0];
    const dy = next[1] - prev[1];
    const len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len;
    const ny = dx / len;
    const pt = centerline[i];
    leftSide.push([
      clamp(pt[0] + nx * halfWidth, 0, width),
      clamp(pt[1] + ny * halfWidth, 0, height),
    ]);
    rightSide.push([
      clamp(pt[0] - nx * halfWidth, 0, width),
      clamp(pt[1] - ny * halfWidth, 0, height),
    ]);
  }

  rightSide.reverse();
  return makeClosedCwPolygon([...leftSide, ...rightSide]);
}

function findBridgesForWater(
  centerline: readonly Vec2[],
  streets: readonly StreetSegment[],
  riverWidth: number,
): Array<{ position: Vec2; angle: number; width: number }> {
  const bridges: Array<{ position: Vec2; angle: number; width: number }> = [];
  if (centerline.length < 2) return bridges;

  for (const street of streets) {
    const pts = street.points;
    for (let i = 0; i < pts.length - 1; i += 1) {
      for (let j = 0; j < centerline.length - 1; j += 1) {
        const hit = segmentIntersection(pts[i], pts[i + 1], centerline[j], centerline[j + 1]);
        if (!hit) continue;
        // Deduplicate bridges closer than 26 units
        if (bridges.some((b) => dist(b.position, hit.point) < 26)) continue;
        const angle = Math.atan2(pts[i + 1][1] - pts[i][1], pts[i + 1][0] - pts[i][0]);
        bridges.push({
          position: hit.point,
          angle: Math.round(angle * 1000) / 1000,
          width: Math.max(street.width + 4, Math.min(26, riverWidth * 0.45)),
        });
      }
    }
  }
  return bridges;
}

function minDistanceToClosedRing(point: Vec2, closedRing: readonly Vec2[]): number {
  const open = stripClosingDuplicate(closedRing);
  let minD = Infinity;
  for (let i = 0; i < open.length; i += 1) {
    const d = pointToSegmentDistance(point, open[i], open[(i + 1) % open.length]);
    if (d < minD) minD = d;
  }
  return minD;
}

/* -------------------------------------------------------------------------- */
/* 3. Non-Overlapping Building Footprint Packing                              */
/* -------------------------------------------------------------------------- */

interface PlacedFootprintRecord {
  cx: number;
  cy: number;
  radius: number;
  openPoly: Vec2[];
}

const ROOF_PALETTES: Record<StreetBlockKind, readonly string[]> = {
  core: ['#8C3F31', '#7A3529', '#994A38', '#5E4E6E'],
  commercial: ['#BA603D', '#C67048', '#AA573A', '#BE7B47'],
  residential: ['#B76B4C', '#A3654B', '#8E604C', '#9E7458', '#7C685A'],
  workshop: ['#6F6863', '#7E7266', '#5F5B58', '#877662'],
  dock: ['#667886', '#596A78', '#7A6C5E', '#74828E'],
  farm: ['#A88253', '#9B754B', '#B48E5B'],
  plaza: ['#8A7C6A', '#7E7262'],
  park: ['#6F875A'],
};

function createRotatedRectOpen(
  cx: number,
  cy: number,
  w: number,
  h: number,
  angle: number,
): Vec2[] {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const hw = w * 0.5;
  const hh = h * 0.5;
  const corners: Array<[number, number]> = [
    [-hw, -hh],
    [hw, -hh],
    [hw, hh],
    [-hw, hh],
  ];
  return corners.map(([lx, ly]) =>
    roundPt(cx + lx * cos - ly * sin, cy + lx * sin + ly * cos),
  );
}

function createLShapeOpen(
  cx: number,
  cy: number,
  w: number,
  h: number,
  angle: number,
  flipX: boolean,
): Vec2[] {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const hw = w * 0.5;
  const hh = h * 0.5;
  const cutX = flipX ? -hw * 0.08 : hw * 0.08;
  const cutY = -hh * 0.05;
  const local: Array<[number, number]> = flipX
    ? [
        [-hw, -hh],
        [cutX, -hh],
        [cutX, cutY],
        [hw, cutY],
        [hw, hh],
        [-hw, hh],
      ]
    : [
        [-hw, -hh],
        [hw, -hh],
        [hw, hh],
        [cutX, hh],
        [cutX, cutY],
        [-hw, cutY],
      ];
  return local.map(([lx, ly]) =>
    roundPt(cx + lx * cos - ly * sin, cy + lx * sin + ly * cos),
  );
}

function polygonsOverlapStrict(polyA: readonly Vec2[], polyB: readonly Vec2[]): boolean {
  for (let i = 0; i < polyA.length; i += 1) {
    if (pointInPolygon(polyA[i], polyB)) return true;
  }
  for (let i = 0; i < polyB.length; i += 1) {
    if (pointInPolygon(polyB[i], polyA)) return true;
  }
  for (let i = 0; i < polyA.length; i += 1) {
    const a1 = polyA[i];
    const a2 = polyA[(i + 1) % polyA.length];
    for (let j = 0; j < polyB.length; j += 1) {
      const b1 = polyB[j];
      const b2 = polyB[(j + 1) % polyB.length];
      if (segmentIntersection(a1, a2, b1, b2) !== null) {
        return true;
      }
    }
  }
  return false;
}

interface BuildingPackingConstraints {
  streets: readonly StreetSegment[];
  waterPolygons: readonly Vec2[][];
  wallOuterRing?: readonly Vec2[];
  mustStayInsideWall?: boolean;
  mustStayOutsideWall?: boolean;
  wallClearance?: number;
  placed: PlacedFootprintRecord[];
  maxBuildingsTotal: number;
  nextBuildingSeq: () => number;
}

function populateZoneBuildings(
  zonePoly: readonly Vec2[],
  kind: StreetBlockKind,
  orientAngle: number,
  rng: Prng,
  constraints: BuildingPackingConstraints,
  maxForZone: number,
): StreetBuildingFootprint[] {
  if (kind === 'park' || maxForZone <= 0) return [];
  const openZone = stripClosingDuplicate(zonePoly);
  if (openZone.length < 3 || polygonArea(openZone) < 350) return [];

  const [zcx, zcy] = polygonCentroid(openZone);
  const cos = Math.cos(orientAngle);
  const sin = Math.sin(orientAngle);

  // Transform zone vertices into local (u, v) frame aligned with orientAngle
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  for (const [x, y] of openZone) {
    const dx = x - zcx;
    const dy = y - zcy;
    const u = dx * cos + dy * sin;
    const v = -dx * sin + dy * cos;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }

  let wMin = 18;
  let wMax = 28;
  let hMin = 13;
  let hMax = 20;
  let gap = 5.5;
  let lShapeChance = 0.2;
  let densitySkip = 0.08;

  if (kind === 'core') {
    wMin = 32;
    wMax = 52;
    hMin = 22;
    hMax = 34;
    gap = 9;
    lShapeChance = 0.35;
    densitySkip = 0.1;
  } else if (kind === 'commercial') {
    wMin = 20;
    wMax = 34;
    hMin = 15;
    hMax = 24;
    gap = 5;
    lShapeChance = 0.28;
    densitySkip = 0.06;
  } else if (kind === 'workshop') {
    wMin = 24;
    wMax = 40;
    hMin = 15;
    hMax = 23;
    gap = 6.5;
    lShapeChance = 0.15;
    densitySkip = 0.14;
  } else if (kind === 'dock') {
    wMin = 34;
    wMax = 56;
    hMin = 16;
    hMax = 24;
    gap = 7.5;
    lShapeChance = 0.08;
    densitySkip = 0.12;
  } else if (kind === 'farm') {
    wMin = 16;
    wMax = 24;
    hMin = 11;
    hMax = 16;
    gap = 18;
    lShapeChance = 0;
    densitySkip = 0.4;
  } else if (kind === 'plaza') {
    wMin = 20;
    wMax = 28;
    hMin = 20;
    hMax = 26;
    gap = 12;
    lShapeChance = 0;
    densitySkip = 0;
  }

  const buildings: StreetBuildingFootprint[] = [];
  const palette = ROOF_PALETTES[kind];
  const wallClearance = constraints.wallClearance ?? 14;
  const pad = Math.min(10, gap * 1.2);

  const tryPlaceAt = (u: number, v: number, bw: number, bh: number): boolean => {
    if (
      buildings.length >= maxForZone ||
      constraints.placed.length >= constraints.maxBuildingsTotal
    ) {
      return false;
    }

    const bx = zcx + u * cos - v * sin;
    const by = zcy + u * sin + v * cos;
    const center: Vec2 = [bx, by];
    if (!pointInPolygon(center, openZone)) return false;

    const useLShape = lShapeChance > 0 && bw >= 22 && bh >= 16 && rng.chance(lShapeChance);
    const openPoly = useLShape
      ? createLShapeOpen(bx, by, bw, bh, orientAngle, rng.chance(0.5))
      : createRotatedRectOpen(bx, by, bw, bh, orientAngle);

    // Ensure every vertex (slightly expanded for breathing room) sits inside zonePoly
    const marginScale = 1.08;
    for (let k = 0; k < openPoly.length; k += 1) {
      const vx = bx + (openPoly[k][0] - bx) * marginScale;
      const vy = by + (openPoly[k][1] - by) * marginScale;
      if (!pointInPolygon([vx, vy], openZone)) {
        return false;
      }
    }

    const radius = Math.hypot(bw * 0.5, bh * 0.5);

    // Wall containment / exclusion checks
    if (constraints.wallOuterRing) {
      if (constraints.mustStayInsideWall) {
        if (!pointInPolygon(center, constraints.wallOuterRing)) return false;
        if (minDistanceToClosedRing(center, constraints.wallOuterRing) < wallClearance + radius * 0.72) {
          return false;
        }
      }
      if (constraints.mustStayOutsideWall) {
        if (pointInPolygon(center, constraints.wallOuterRing)) return false;
        if (minDistanceToClosedRing(center, constraints.wallOuterRing) < wallClearance + radius * 0.85) {
          return false;
        }
      }
    }

    // Water clearance checks
    for (let wIdx = 0; wIdx < constraints.waterPolygons.length; wIdx += 1) {
      const wp = constraints.waterPolygons[wIdx];
      if (pointInPolygon(center, wp)) return false;
      for (let k = 0; k < openPoly.length; k += 1) {
        if (pointInPolygon(openPoly[k], wp)) return false;
      }
      if (minDistanceToClosedRing(center, wp) < radius * 0.65 + 5) {
        return false;
      }
    }

    // Street clearance checks
    for (let sIdx = 0; sIdx < constraints.streets.length; sIdx += 1) {
      const st = constraints.streets[sIdx];
      const d = distanceToPolyline(center, st.points);
      if (d < st.width * 0.5 + radius * 0.76 + 3.5) {
        return false;
      }
    }

    // Non-overlap check against previously placed footprints
    const minSepPad = 2.6;
    for (let pIdx = 0; pIdx < constraints.placed.length; pIdx += 1) {
      const other = constraints.placed[pIdx];
      const maxD = radius + other.radius + minSepPad;
      const dx = bx - other.cx;
      const dy = by - other.cy;
      if (dx * dx + dy * dy > maxD * maxD) continue;
      // Fast radius overlap rejected only when shapes truly intersect or touch tightly
      if (dx * dx + dy * dy < Math.pow(Math.min(bw, bh) * 0.48 + other.radius * 0.55, 2)) {
        return false;
      }
      if (polygonsOverlapStrict(openPoly, other.openPoly)) {
        return false;
      }
    }

    const closedPoly = makeClosedCwPolygon(openPoly);
    const tier: 1 | 2 | 3 =
      kind === 'core'
        ? 3
        : kind === 'commercial' || kind === 'dock'
          ? 2
          : kind === 'residential' && rng.chance(0.28)
            ? 2
            : 1;

    buildings.push({
      id: `bldg_${constraints.nextBuildingSeq()}`,
      polygon: closedPoly,
      kind,
      roofColor: palette[rng.nextInt(0, palette.length - 1)],
      heightTier: tier,
    });
    constraints.placed.push({ cx: bx, cy: by, radius, openPoly });
    return true;
  };

  if (kind === 'plaza') {
    // Optional single monumental fountain / keep pavilion at plaza center
    tryPlaceAt(0, 0, rng.range(wMin, wMax), rng.range(hMin, hMax));
    return buildings;
  }

  let vCursor = minV + pad + hMin * 0.5;
  while (
    vCursor <= maxV - pad &&
    buildings.length < maxForZone &&
    constraints.placed.length < constraints.maxBuildingsTotal
  ) {
    const rowDepth = rng.range(hMin, hMax);
    let uCursor = minU + pad + wMin * 0.5;
    while (
      uCursor <= maxU - pad &&
      buildings.length < maxForZone &&
      constraints.placed.length < constraints.maxBuildingsTotal
    ) {
      const bw = rng.range(wMin, wMax);
      const bh = clamp(rowDepth * rng.range(0.86, 1.08), hMin, hMax);
      if (!rng.chance(densitySkip)) {
        tryPlaceAt(
          uCursor + rng.range(-1.8, 1.8),
          vCursor + rng.range(-1.4, 1.4),
          bw,
          bh,
        );
      }
      uCursor += bw + gap;
    }
    vCursor += rowDepth + gap;
  }

  return buildings;
}

/* -------------------------------------------------------------------------- */
/* 4. Cardinal / Anchor Helpers                                               */
/* -------------------------------------------------------------------------- */

interface ApproachSpec {
  position: Vec2;
  kind: 'road' | 'railway' | 'sea_lane';
  anchorId?: string;
  edge: BoundaryAnchorEdge;
  label: string;
  targetName?: string;
}

const EDGE_NAME_ZH: Record<BoundaryAnchorEdge, string> = {
  north: '北',
  south: '南',
  east: '东',
  west: '西',
};

function defaultEdgePosition(
  edge: BoundaryAnchorEdge,
  offset: number,
  width: number,
  height: number,
): Vec2 {
  const t = clamp(offset, 0.14, 0.86);
  switch (edge) {
    case 'north':
      return roundPt(width * t, 0);
    case 'south':
      return roundPt(width * t, height);
    case 'west':
      return roundPt(0, height * t);
    case 'east':
      return roundPt(width, height * t);
  }
}

function collectOverlandApproaches(
  anchors: readonly BoundaryAnchor[],
  minApproaches: number,
  width: number,
  height: number,
  rng: Prng,
  excludedEdge?: BoundaryAnchorEdge,
): ApproachSpec[] {
  const list: ApproachSpec[] = [];
  const usedEdges = new Set<BoundaryAnchorEdge>();

  for (const a of anchors) {
    if (a.kind === 'road' || a.kind === 'railway') {
      if (excludedEdge && a.edge === excludedEdge) continue;
      list.push({
        position: [a.position[0], a.position[1]],
        kind: a.kind,
        anchorId: a.id,
        edge: a.edge,
        label: a.label,
        targetName: a.targetName,
      });
      usedEdges.add(a.edge);
    }
  }

  const candidateEdges: BoundaryAnchorEdge[] = ['west', 'east', 'north', 'south'].filter(
    (e): e is BoundaryAnchorEdge => e !== excludedEdge,
  );
  for (const edge of candidateEdges) {
    if (list.length >= minApproaches) break;
    if (usedEdges.has(edge)) continue;
    const offset = rng.range(0.36, 0.64);
    const dirZh = EDGE_NAME_ZH[edge];
    list.push({
      position: defaultEdgePosition(edge, offset, width, height),
      kind: 'road',
      edge,
      label: `${dirZh}关大道`,
    });
    usedEdges.add(edge);
  }

  return list;
}

/* -------------------------------------------------------------------------- */
/* 5. Style A: Walled City (`capital` / `city` / `fortress`)                  */
/* -------------------------------------------------------------------------- */

function buildWalledCityLayout(
  settlementKind: SettlementKind,
  title: string,
  width: number,
  height: number,
  anchors: readonly BoundaryAnchor[],
  rng: Prng,
): {
  streetLayout: StreetLayoutScene;
  settlements: SettlementEntity[];
  routes: RouteEntity[];
  annotations: AnnotationEntity[];
} {
  const cx = width * 0.5;
  const cy = height * 0.5;
  const center: Vec2 = [cx, cy];

  const isCapital = settlementKind === 'capital';
  const isFortress = settlementKind === 'fortress';
  const wallSides = isCapital ? 12 : isFortress ? 8 : 10;
  const wallRx = width * (isCapital ? 0.34 : isFortress ? 0.25 : 0.3);
  const wallRy = height * (isCapital ? 0.37 : isFortress ? 0.29 : 0.33);
  const wallThickness = isFortress ? 16 : isCapital ? 14 : 11;

  // Build organic polygonal city wall ring
  const wallOpen: Vec2[] = [];
  const startPhase = rng.range(0, Math.PI * 2 / wallSides);
  for (let i = 0; i < wallSides; i += 1) {
    const theta = startPhase + (i / wallSides) * Math.PI * 2;
    const radialJitter = isFortress ? rng.range(0.95, 1.03) : rng.range(0.9, 1.06);
    wallOpen.push(
      roundPt(
        cx + Math.cos(theta) * wallRx * radialJitter,
        cy + Math.sin(theta) * wallRy * radialJitter,
      ),
    );
  }
  const wallOuterRing = makeClosedCwPolygon(wallOpen);

  // Determine external overland approaches & wall gates
  const approaches = collectOverlandApproaches(
    anchors,
    isFortress ? 2 : 4,
    width,
    height,
    rng,
  );
  // Also include sea_lane anchor as harbor gate if a walled city sits on coast
  for (const a of anchors) {
    if (a.kind === 'sea_lane') {
      approaches.push({
        position: [a.position[0], a.position[1]],
        kind: 'sea_lane',
        anchorId: a.id,
        edge: a.edge,
        label: a.label,
        targetName: a.targetName,
      });
    }
  }

  // Sort approaches counter-clockwise by angle from center so radial sectors are well-ordered
  const sortedApproaches = approaches
    .map((app) => ({
      ...app,
      angle: Math.atan2(app.position[1] - cy, app.position[0] - cx),
    }))
    .sort((a, b) => a.angle - b.angle);

  const gates: StreetWallGate[] = [];
  const gateEntries: Array<{ approach: (typeof sortedApproaches)[number]; gate: StreetWallGate }> = [];

  for (let i = 0; i < sortedApproaches.length; i += 1) {
    const app = sortedApproaches[i];
    const hit = intersectRayWithClosedPolygon(center, app.position, wallOuterRing);
    if (!hit) continue;

    // Avoid overlapping gates on the wall by nudging or reusing
    const dirZh = EDGE_NAME_ZH[app.edge];
    const gateKind: StreetWallGate['kind'] =
      app.kind === 'railway'
        ? 'rail_gate'
        : app.kind === 'sea_lane'
          ? 'harbor_gate'
          : 'gate';
    const gateName =
      gateKind === 'rail_gate'
        ? `${dirZh}铁道门`
        : gateKind === 'harbor_gate'
          ? `${dirZh}水门`
          : app.targetName
            ? `${dirZh}门·往${app.targetName}`
            : `${dirZh}城门`;

    const gate: StreetWallGate = {
      id: `gate_${i}`,
      name: gateName,
      position: hit.point,
      angle: Math.round(hit.outwardAngle * 1000) / 1000,
      ...(app.anchorId ? { anchorId: app.anchorId } : {}),
      kind: gateKind,
    };
    gates.push(gate);
    gateEntries.push({ approach: app, gate });
  }

  const wall: StreetWallRing = {
    outerRing: wallOuterRing,
    gates,
    thickness: wallThickness,
  };

  // Optional through-city river
  const riverAnchors = anchors.filter((a) => a.kind === 'river');
  const includeRiver =
    riverAnchors.length > 0 || (!isFortress && rng.chance(isCapital ? 0.65 : 0.5));
  const waterFeatures: StreetWaterFeature[] = [];

  if (includeRiver) {
    let startPt: Vec2;
    let endPt: Vec2;
    if (riverAnchors.length >= 2) {
      startPt = [riverAnchors[0].position[0], riverAnchors[0].position[1]];
      endPt = [riverAnchors[1].position[0], riverAnchors[1].position[1]];
    } else if (riverAnchors.length === 1) {
      startPt = [riverAnchors[0].position[0], riverAnchors[0].position[1]];
      const oppAngle = riverAnchors[0].angleRad + Math.PI + rng.range(-0.35, 0.35);
      const rayHit = intersectRayWithClosedPolygon(
        center,
        [cx + Math.cos(oppAngle) * 2000, cy + Math.sin(oppAngle) * 2000],
        [
          [0, 0],
          [width, 0],
          [width, height],
          [0, height],
          [0, 0],
        ],
      );
      endPt = rayHit ? rayHit.point : [width, height * 0.72];
    } else {
      const fromNorthWest = rng.chance(0.5);
      startPt = fromNorthWest
        ? [0, height * rng.range(0.62, 0.76)]
        : [width * rng.range(0.18, 0.32), 0];
      endPt = fromNorthWest
        ? [width, height * rng.range(0.58, 0.78)]
        : [width * rng.range(0.68, 0.84), height];
    }

    // Offset river midpoint cleanly away from central plaza so citadel stays dry
    const midX = (startPt[0] + endPt[0]) * 0.5;
    const midY = (startPt[1] + endPt[1]) * 0.5;
    let ctrlX = midX;
    let ctrlY = midY;
    const dMid = dist([midX, midY], center);
    if (dMid < wallRy * 0.45) {
      const pushAngle = Math.atan2(midY - cy + 12, midX - cx + 8);
      ctrlX = clamp(cx + Math.cos(pushAngle) * wallRx * 0.56, 60, width - 60);
      ctrlY = clamp(cy + Math.sin(pushAngle) * wallRy * 0.56, 60, height - 60);
    }

    const rawCenterline: Vec2[] = [
      startPt,
      roundPt((startPt[0] + ctrlX) * 0.5, (startPt[1] + ctrlY) * 0.5 + rng.range(-24, 24)),
      roundPt(ctrlX, ctrlY),
      roundPt((ctrlX + endPt[0]) * 0.5, (ctrlY + endPt[1]) * 0.5 + rng.range(-24, 24)),
      endPt,
    ];
    const riverCenterline = chaikinSmoothOpen(rawCenterline, 2, width, height).map((p) =>
      roundPt(p[0], p[1]),
    );
    const riverHalfWidth = isCapital ? 21 : 17;
    const riverPoly = buildRibbonPolygon(riverCenterline, riverHalfWidth, width, height);
    if (riverPoly.length >= 4) {
      waterFeatures.push({
        id: 'water_city_river',
        kind: 'river',
        polygon: riverPoly,
        centerline: riverCenterline,
        bridges: [],
      });
    }
  }

  // Central Plaza polygon & Ring Road
  const plazaRadius = isCapital ? 82 : isFortress ? 62 : 70;
  const plazaSides = isFortress ? 6 : 8;
  const plazaRingOpen: Vec2[] = [];
  for (let i = 0; i < plazaSides; i += 1) {
    const theta = (i / plazaSides) * Math.PI * 2 + Math.PI / plazaSides;
    plazaRingOpen.push(
      roundPt(cx + Math.cos(theta) * plazaRadius, cy + Math.sin(theta) * plazaRadius * 0.88),
    );
  }
  const plazaPoly = makeClosedCwPolygon(plazaRingOpen);

  const ringFactor = isFortress ? 0.58 : 0.55;
  const innerRingRoadPoints = shrinkPolygon(wallOuterRing, ringFactor);

  // Build street hierarchy
  const streets: StreetSegment[] = [];
  const routes: RouteEntity[] = [];
  const settlements: SettlementEntity[] = [];
  const annotations: AnnotationEntity[] = [];
  let streetSeq = 1;

  const hubId = 'street_hub_center';
  const hubName = isFortress
    ? `${title}主堡`
    : isCapital
      ? `${title}王城广场`
      : `${title}中心广场`;
  settlements.push({
    id: hubId,
    name: hubName,
    kind: settlementKind,
    status: 'thriving',
    position: roundPt(cx, cy),
    realmId: null,
    importance: isCapital ? 5 : 4,
    source: 'generated',
  });

  // Plaza perimeter loop & inner boulevard ring
  streets.push({
    id: `st_${streetSeq++}`,
    kind: 'street',
    points: plazaPoly,
    width: 10,
  });
  streets.push({
    id: `st_${streetSeq++}`,
    kind: 'street',
    points: innerRingRoadPoints,
    width: 10.5,
  });

  // Radial arterials from each external approach -> gate -> plaza -> hub
  for (let i = 0; i < gateEntries.length; i += 1) {
    const { approach, gate } = gateEntries[i];
    const bendOuter = rng.range(-18, 18);
    const bendInner = rng.range(-14, 14);
    const outerSeg = buildCurvedPath(
      approach.position,
      gate.position,
      bendOuter,
      width,
      height,
      2,
    );
    const plazaHit = intersectRayWithClosedPolygon(center, gate.position, plazaPoly);
    const innerTarget = plazaHit ? plazaHit.point : center;
    const innerSeg = buildCurvedPath(
      gate.position,
      innerTarget,
      bendInner,
      width,
      height,
      2,
    );

    const fullPoints: Vec2[] = [
      ...outerSeg,
      ...innerSeg.slice(1),
      roundPt(cx, cy),
    ];

    const segKind: StreetSegment['kind'] =
      approach.kind === 'railway' ? 'rail' : 'arterial';
    streets.push({
      id: `st_${streetSeq++}`,
      kind: segKind,
      points: [...outerSeg, ...innerSeg.slice(1)],
      width: segKind === 'rail' ? 9 : isCapital ? 15 : 13,
    });

    // Write editable standard route into doc.layers.routes
    const routeKind: RouteEntity['kind'] =
      approach.kind === 'railway'
        ? 'railway'
        : approach.kind === 'sea_lane'
          ? 'sea_lane'
          : 'road';
    routes.push({
      id: `street_route_${i}`,
      name: approach.label,
      kind: routeKind,
      status: 'active',
      fromId: null,
      toId: hubId,
      waypoints: fullPoints,
      source: 'generated',
    });

    // Gate clickable annotation
    annotations.push({
      id: `gate_pin_${i}`,
      kind: 'pin',
      text: gate.name,
      position: [gate.position[0], gate.position[1]],
      source: 'generated',
    });
  }

  // Secondary cross-streets splitting wide sectors between arterial angles
  const spokeAngles = gateEntries.map((g) => g.approach.angle).sort((a, b) => a - b);
  const sectorAngles: number[] = [...spokeAngles];
  if (sectorAngles.length < 4) {
    for (let k = 0; k < 4; k += 1) {
      sectorAngles.push(-Math.PI + (k * Math.PI) / 2);
    }
    sectorAngles.sort((a, b) => a - b);
  }

  const allRayAngles: number[] = [];
  for (let i = 0; i < sectorAngles.length; i += 1) {
    const a0 = sectorAngles[i];
    const a1 =
      i + 1 < sectorAngles.length
        ? sectorAngles[i + 1]
        : sectorAngles[0] + Math.PI * 2;
    allRayAngles.push(a0);
    const span = a1 - a0;
    const subdivisions = span > 1.35 ? 2 : span > 0.72 ? 1 : 0;
    for (let s = 1; s <= subdivisions; s += 1) {
      const midA = a0 + (span * s) / (subdivisions + 1);
      allRayAngles.push(midA);
      const farPt: Vec2 = [cx + Math.cos(midA) * 2000, cy + Math.sin(midA) * 2000];
      const hitPlaza = intersectRayWithClosedPolygon(center, farPt, plazaPoly);
      const hitWall = intersectRayWithClosedPolygon(center, farPt, wallOuterRing);
      if (hitPlaza && hitWall) {
        const innerWallPt = roundPt(
          cx + (hitWall.point[0] - cx) * 0.94,
          cy + (hitWall.point[1] - cy) * 0.94,
        );
        streets.push({
          id: `st_${streetSeq++}`,
          kind: s % 2 === 1 ? 'street' : 'alley',
          points: buildCurvedPath(hitPlaza.point, innerWallPt, rng.range(-8, 8), width, height, 1),
          width: s % 2 === 1 ? 7.5 : 5,
        });
      }
    }
  }

  // Add bridges wherever streets cross through-city river
  for (const wf of waterFeatures) {
    if (wf.centerline) {
      wf.bridges = findBridgesForWater(wf.centerline, streets, isCapital ? 42 : 34);
    }
  }

  // Build functional district polygons & pack dense non-overlapping buildings
  const blocks: StreetBlockZone[] = [];
  let buildingSeq = 1;
  const placed: PlacedFootprintRecord[] = [];
  const waterPolys = waterFeatures.map((w) => w.polygon);
  const maxBuildingsTotal = isCapital ? 260 : isFortress ? 120 : 185;

  const packConstraintsInside: BuildingPackingConstraints = {
    streets,
    waterPolygons: waterPolys,
    wallOuterRing,
    mustStayInsideWall: true,
    wallClearance: wallThickness * 0.9 + 8,
    placed,
    maxBuildingsTotal,
    nextBuildingSeq: () => buildingSeq++,
  };

  // 1) Central Plaza block
  const plazaBuildings = populateZoneBuildings(
    plazaPoly,
    'plaza',
    0,
    rng,
    packConstraintsInside,
    1,
  );
  blocks.push({
    id: 'blk_plaza_center',
    name: hubName,
    kind: 'plaza',
    polygon: plazaPoly,
    buildings: plazaBuildings,
  });

  // 2) Radial sector blocks (inner band: core/commercial/park; outer band: residential/workshop)
  const sortedRays = [...allRayAngles].sort((a, b) => a - b);
  const sampleWallRay = (angle: number, scale: number): Vec2 => {
    const farPt: Vec2 = [cx + Math.cos(angle) * 2000, cy + Math.sin(angle) * 2000];
    const hit = intersectRayWithClosedPolygon(center, farPt, wallOuterRing);
    if (!hit) return roundPt(cx + Math.cos(angle) * wallRx * scale, cy + Math.sin(angle) * wallRy * scale);
    return roundPt(cx + (hit.point[0] - cx) * scale, cy + (hit.point[1] - cy) * scale);
  };
  const samplePlazaRay = (angle: number, scale: number): Vec2 => {
    const farPt: Vec2 = [cx + Math.cos(angle) * 2000, cy + Math.sin(angle) * 2000];
    const hit = intersectRayWithClosedPolygon(center, farPt, plazaPoly);
    if (!hit) return roundPt(cx + Math.cos(angle) * plazaRadius * scale, cy + Math.sin(angle) * plazaRadius * scale);
    return roundPt(cx + (hit.point[0] - cx) * scale, cy + (hit.point[1] - cy) * scale);
  };

  const innerNames: Record<StreetBlockKind, string> = {
    core: isFortress ? '指挥内堡区' : '王政核心区',
    commercial: '商贸市集区',
    residential: '内城宅邸区',
    workshop: '工匠作坊区',
    park: '御苑绿地',
    farm: '城郊农田',
    dock: '河埠码头',
    plaza: '广场',
  };

  for (let i = 0; i < sortedRays.length; i += 1) {
    const a0 = sortedRays[i];
    const a1 =
      i + 1 < sortedRays.length ? sortedRays[i + 1] : sortedRays[0] + Math.PI * 2;
    const span = a1 - a0;
    if (span < 0.22) continue;
    const midA = (a0 + a1) * 0.5;
    const insetAngle = Math.min(0.06, span * 0.12);
    const r0 = a0 + insetAngle;
    const r1 = a1 - insetAngle;

    // Inner ring wedge (between plaza and inner boulevard)
    const innerZonePoly = makeClosedCwPolygon([
      samplePlazaRay(r0, 1.12),
      sampleWallRay(r0, ringFactor - 0.04),
      sampleWallRay(midA, ringFactor - 0.03),
      sampleWallRay(r1, ringFactor - 0.04),
      samplePlazaRay(r1, 1.12),
      samplePlazaRay(midA, 1.12),
    ]);
    const innerKind: StreetBlockKind =
      i === 0 || (isCapital && i === 1)
        ? 'core'
        : isCapital && i === sortedRays.length - 1
          ? 'park'
          : 'commercial';
    const innerBuildings = populateZoneBuildings(
      innerZonePoly,
      innerKind,
      midA + Math.PI * 0.5,
      rng,
      packConstraintsInside,
      innerKind === 'core' ? 12 : 24,
    );
    blocks.push({
      id: `blk_inner_${i}`,
      name: innerNames[innerKind],
      kind: innerKind,
      polygon: innerZonePoly,
      buildings: innerBuildings,
    });

    // Outer ring wedge (between inner boulevard and city wall)
    const outerZonePoly = makeClosedCwPolygon([
      sampleWallRay(r0, ringFactor + 0.04),
      sampleWallRay(r0, 0.93),
      sampleWallRay(midA, 0.94),
      sampleWallRay(r1, 0.93),
      sampleWallRay(r1, ringFactor + 0.04),
      sampleWallRay(midA, ringFactor + 0.04),
    ]);
    const outerKind: StreetBlockKind =
      i % 4 === 2 ? 'workshop' : 'residential';
    const outerBuildings = populateZoneBuildings(
      outerZonePoly,
      outerKind,
      midA + Math.PI * 0.5,
      rng,
      packConstraintsInside,
      outerKind === 'workshop' ? 18 : 30,
    );
    blocks.push({
      id: `blk_outer_${i}`,
      name: innerNames[outerKind],
      kind: outerKind,
      polygon: outerZonePoly,
      buildings: outerBuildings,
    });
  }

  // 3) Extramural suburban farm patches in outer canvas corners
  const packConstraintsOutside: BuildingPackingConstraints = {
    streets,
    waterPolygons: waterPolys,
    wallOuterRing,
    mustStayOutsideWall: true,
    wallClearance: wallThickness + 24,
    placed,
    maxBuildingsTotal: maxBuildingsTotal + 16,
    nextBuildingSeq: () => buildingSeq++,
  };
  const cornerCenters: Vec2[] = [
    [width * 0.11, height * 0.15],
    [width * 0.89, height * 0.15],
    [width * 0.11, height * 0.85],
    [width * 0.89, height * 0.85],
  ];
  for (let c = 0; c < cornerCenters.length; c += 1) {
    const [fx, fy] = cornerCenters[c];
    const fw = width * 0.13;
    const fh = height * 0.18;
    const farmPoly = makeClosedCwPolygon([
      [fx - fw * 0.5, fy - fh * 0.45],
      [fx + fw * 0.46, fy - fh * 0.5],
      [fx + fw * 0.5, fy + fh * 0.44],
      [fx - fw * 0.44, fy + fh * 0.5],
    ]);
    // Skip if corner farm falls inside wall or overlaps river center heavily
    if (pointInPolygon([fx, fy], wallOuterRing)) continue;
    const cottages = populateZoneBuildings(
      farmPoly,
      'farm',
      rng.range(-0.2, 0.2),
      rng,
      packConstraintsOutside,
      2,
    );
    blocks.push({
      id: `blk_suburb_farm_${c}`,
      name: '城郊农田',
      kind: 'farm',
      polygon: farmPoly,
      buildings: cottages,
    });
  }

  // Handle air_lane anchors if any
  for (let i = 0; i < anchors.length; i += 1) {
    const a = anchors[i];
    if (a.kind !== 'air_lane') continue;
    routes.push({
      id: `street_air_${i}`,
      name: a.label,
      kind: 'air_lane',
      status: 'active',
      fromId: null,
      toId: hubId,
      waypoints: buildAirLaneArc(a.position, center, { width, height }),
      source: 'generated',
    });
  }

  return {
    streetLayout: {
      settlementKind,
      style: 'walled_city',
      groundTint: '#E9E0CA',
      wall,
      waterFeatures,
      streets,
      blocks,
    },
    settlements,
    routes,
    annotations,
  };
}

/* -------------------------------------------------------------------------- */
/* 6. Style B: Port City (`port`)                                             */
/* -------------------------------------------------------------------------- */

function buildPortCityLayout(
  settlementKind: SettlementKind,
  title: string,
  width: number,
  height: number,
  anchors: readonly BoundaryAnchor[],
  rng: Prng,
): {
  streetLayout: StreetLayoutScene;
  settlements: SettlementEntity[];
  routes: RouteEntity[];
  annotations: AnnotationEntity[];
} {
  const seaAnchors = anchors.filter(
    (a) => a.kind === 'sea_lane' || a.kind === 'coastline',
  );
  const seaEdge: BoundaryAnchorEdge = seaAnchors[0]?.edge ?? 'south';

  // Transform normalized (u along shore [0..1], v sea->inland [0..1]) into world coords
  const uvToWorld = (u: number, v: number): Vec2 => {
    const cu = clamp(u, 0, 1);
    const cv = clamp(v, 0, 1);
    switch (seaEdge) {
      case 'south':
        return roundPt(cu * width, (1 - cv) * height);
      case 'north':
        return roundPt((1 - cu) * width, cv * height);
      case 'east':
        return roundPt((1 - cv) * width, (1 - cu) * height);
      case 'west':
        return roundPt(cv * width, cu * height);
    }
  };

  const shoreAngle =
    seaEdge === 'south'
      ? 0
      : seaEdge === 'north'
        ? Math.PI
        : seaEdge === 'east'
          ? -Math.PI * 0.5
          : Math.PI * 0.5;

  // Sweeping harbor shoreline curve at v ~ 0.34..0.38
  const shoreProfile = (u: number): number => {
    const bayIndent = Math.sin(Math.PI * u) * 0.055;
    const ripple = Math.sin(u * Math.PI * 3 + 0.4) * 0.012;
    return 0.31 + bayIndent + ripple;
  };

  const harborRing: Vec2[] = [uvToWorld(0, 0), uvToWorld(1, 0)];
  const shoreSamples = 18;
  for (let i = shoreSamples; i >= 0; i -= 1) {
    const u = i / shoreSamples;
    harborRing.push(uvToWorld(u, shoreProfile(u)));
  }
  const harborPoly = makeClosedCwPolygon(harborRing);

  // 3-5 projecting piers jutting into harbor bay
  const pierCount = rng.nextInt(3, 5);
  const piers: Vec2[][] = [];
  const pierTips: Vec2[] = [];
  for (let i = 0; i < pierCount; i += 1) {
    const u = 0.18 + ((i + 0.5) / pierCount) * 0.64;
    const vBase = shoreProfile(u) + 0.008;
    const vTip = Math.max(0.12, vBase - rng.range(0.14, 0.19));
    const halfU = 0.011;
    const pierPoly = makeClosedCwPolygon([
      uvToWorld(u - halfU, vBase),
      uvToWorld(u + halfU, vBase),
      uvToWorld(u + halfU * 0.85, vTip),
      uvToWorld(u - halfU * 0.85, vTip),
    ]);
    piers.push(pierPoly);
    pierTips.push(uvToWorld(u, vTip));
  }

  const waterFeatures: StreetWaterFeature[] = [
    {
      id: 'water_port_harbor',
      kind: 'harbor',
      polygon: harborPoly,
      piers,
    },
  ];

  // Waterfront Quay Boulevard + Harbor Square + Inland arterials
  const streets: StreetSegment[] = [];
  const routes: RouteEntity[] = [];
  const settlements: SettlementEntity[] = [];
  const annotations: AnnotationEntity[] = [];
  let streetSeq = 1;

  const plazaCenter = uvToWorld(0.5, 0.48);
  const hubId = 'street_hub_harbor';
  settlements.push({
    id: hubId,
    name: `${title}海港广场`,
    kind: 'port',
    status: 'thriving',
    position: plazaCenter,
    realmId: null,
    importance: 4,
    source: 'generated',
  });

  // Quay promenade running along shore
  const quayPts: Vec2[] = [];
  for (let i = 0; i <= 14; i += 1) {
    const u = 0.04 + (i / 14) * 0.92;
    quayPts.push(uvToWorld(u, shoreProfile(u) + 0.055));
  }
  streets.push({
    id: `st_${streetSeq++}`,
    kind: 'arterial',
    points: quayPts,
    width: 13.5,
  });

  // Secondary parallel inland boulevard & cross avenues
  const midBlvd: Vec2[] = [];
  for (let i = 0; i <= 10; i += 1) {
    const u = 0.08 + (i / 10) * 0.84;
    midBlvd.push(uvToWorld(u, 0.67 + Math.sin(u * Math.PI) * 0.03));
  }
  streets.push({
    id: `st_${streetSeq++}`,
    kind: 'street',
    points: midBlvd,
    width: 9.5,
  });

  const crossUs = [0.22, 0.38, 0.5, 0.62, 0.78];
  for (let i = 0; i < crossUs.length; i += 1) {
    const u = crossUs[i];
    const pStart = uvToWorld(u, shoreProfile(u) + 0.055);
    const pEnd = uvToWorld(u + rng.range(-0.03, 0.03), 0.94);
    streets.push({
      id: `st_${streetSeq++}`,
      kind: u === 0.5 ? 'arterial' : 'street',
      points: buildCurvedPath(pStart, pEnd, rng.range(-10, 10), width, height, 1),
      width: u === 0.5 ? 12.5 : 7.5,
    });
  }

  // Connect landward boundary anchors into Harbor Square
  const landApproaches = collectOverlandApproaches(
    anchors,
    3,
    width,
    height,
    rng,
    seaEdge,
  );
  for (let i = 0; i < landApproaches.length; i += 1) {
    const app = landApproaches[i];
    const pts = buildCurvedPath(
      app.position,
      plazaCenter,
      rng.range(-22, 22),
      width,
      height,
      2,
    );
    streets.push({
      id: `st_${streetSeq++}`,
      kind: app.kind === 'railway' ? 'rail' : 'arterial',
      points: pts,
      width: app.kind === 'railway' ? 9 : 13,
    });
    routes.push({
      id: `port_route_${i}`,
      name: app.label,
      kind: app.kind === 'railway' ? 'railway' : 'road',
      status: 'active',
      fromId: null,
      toId: hubId,
      waypoints: pts,
      source: 'generated',
    });
  }

  // Connect sea_lane anchors to nearest pier tips
  const seaLaneAnchors = anchors.filter((a) => a.kind === 'sea_lane');
  for (let i = 0; i < seaLaneAnchors.length; i += 1) {
    const sa = seaLaneAnchors[i];
    let nearestTip = pierTips[0];
    let bestD = Infinity;
    for (const tip of pierTips) {
      const d = dist(sa.position, tip);
      if (d < bestD) {
        bestD = d;
        nearestTip = tip;
      }
    }
    const dockId = `port_pier_${i}`;
    settlements.push({
      id: dockId,
      name: sa.targetName ? `${sa.targetName}泊位码头` : `外港${i + 1}号码头`,
      kind: 'landmark',
      status: 'thriving',
      position: nearestTip,
      realmId: null,
      importance: 3,
      source: 'generated',
    });
    routes.push({
      id: `port_sea_${i}`,
      name: sa.label,
      kind: 'sea_lane',
      status: 'active',
      fromId: null,
      toId: dockId,
      waypoints: buildCurvedPath(sa.position, nearestTip, rng.range(-16, 16), width, height, 1),
      source: 'generated',
    });
  }

  // Harbor Pier annotations
  for (let i = 0; i < pierTips.length; i += 1) {
    annotations.push({
      id: `pier_ann_${i}`,
      kind: 'pin',
      text: `${i + 1}号栈桥码头`,
      position: pierTips[i],
      source: 'generated',
    });
  }

  // Build waterfront dock, commercial, workshop & inland residential blocks
  const blocks: StreetBlockZone[] = [];
  const placed: PlacedFootprintRecord[] = [];
  let buildingSeq = 1;
  const packConstraints: BuildingPackingConstraints = {
    streets,
    waterPolygons: [harborPoly],
    placed,
    maxBuildingsTotal: 155,
    nextBuildingSeq: () => buildingSeq++,
  };

  // Harbor Plaza
  const plazaPoly = makeClosedCwPolygon([
    uvToWorld(0.43, 0.44),
    uvToWorld(0.57, 0.44),
    uvToWorld(0.57, 0.55),
    uvToWorld(0.43, 0.55),
  ]);
  blocks.push({
    id: 'blk_port_plaza',
    name: `${title}海港广场`,
    kind: 'plaza',
    polygon: plazaPoly,
    buildings: populateZoneBuildings(plazaPoly, 'plaza', shoreAngle, rng, packConstraints, 1),
  });

  // Band 1: Dockside warehouse strips (left & right of Harbor Plaza)
  const dockBands: Array<[number, number, StreetBlockKind, string]> = [
    [0.06, 0.21, 'workshop', '造船工坊区'],
    [0.23, 0.41, 'dock', '西港仓储区'],
    [0.59, 0.77, 'dock', '东港仓储区'],
    [0.79, 0.94, 'commercial', '渔市海贸区'],
  ];
  for (let i = 0; i < dockBands.length; i += 1) {
    const [u0, u1, kind, name] = dockBands[i];
    const vBot = Math.max(shoreProfile(u0), shoreProfile(u1)) + 0.085;
    const vTop = 0.63;
    const poly = makeClosedCwPolygon([
      uvToWorld(u0, vBot),
      uvToWorld(u1, vBot),
      uvToWorld(u1, vTop),
      uvToWorld(u0, vTop),
    ]);
    blocks.push({
      id: `blk_port_dock_${i}`,
      name,
      kind,
      polygon: poly,
      buildings: populateZoneBuildings(poly, kind, shoreAngle, rng, packConstraints, 22),
    });
  }

  // Band 2: Inland merchant & residential quarters
  const inlandBands: Array<[number, number, StreetBlockKind, string]> = [
    [0.08, 0.28, 'residential', '西丘民居区'],
    [0.3, 0.48, 'commercial', '港务商街'],
    [0.52, 0.7, 'commercial', '货栈街区'],
    [0.72, 0.92, 'residential', '东岸民居区'],
  ];
  for (let i = 0; i < inlandBands.length; i += 1) {
    const [u0, u1, kind, name] = inlandBands[i];
    const poly = makeClosedCwPolygon([
      uvToWorld(u0, 0.71),
      uvToWorld(u1, 0.71),
      uvToWorld(u1, 0.93),
      uvToWorld(u0, 0.93),
    ]);
    blocks.push({
      id: `blk_port_inland_${i}`,
      name,
      kind,
      polygon: poly,
      buildings: populateZoneBuildings(poly, kind, shoreAngle, rng, packConstraints, 26),
    });
  }

  return {
    streetLayout: {
      settlementKind,
      style: 'port_city',
      groundTint: '#E5DEC9',
      waterFeatures,
      streets,
      blocks,
    },
    settlements,
    routes,
    annotations,
  };
}

/* -------------------------------------------------------------------------- */
/* 7. Style C: Rural Village / Town (`village` / `town`, STRICTLY NO WALL!)   */
/* -------------------------------------------------------------------------- */

function buildRuralVillageLayout(
  settlementKind: SettlementKind,
  title: string,
  width: number,
  height: number,
  anchors: readonly BoundaryAnchor[],
  rng: Prng,
): {
  streetLayout: StreetLayoutScene;
  settlements: SettlementEntity[];
  routes: RouteEntity[];
  annotations: AnnotationEntity[];
} {
  const isTown = settlementKind === 'town';
  const cx = width * rng.range(0.46, 0.54);
  const cy = height * rng.range(0.46, 0.54);
  const center: Vec2 = roundPt(cx, cy);

  const waterFeatures: StreetWaterFeature[] = [];
  const riverAnchors = anchors.filter((a) => a.kind === 'river');
  const includeStream = riverAnchors.length > 0 || rng.chance(0.62);

  if (includeStream) {
    const startPt: Vec2 = riverAnchors[0]
      ? [riverAnchors[0].position[0], riverAnchors[0].position[1]]
      : [width * rng.range(0.08, 0.24), 0];
    const endPt: Vec2 = riverAnchors[1]
      ? [riverAnchors[1].position[0], riverAnchors[1].position[1]]
      : [width * rng.range(0.74, 0.9), height];
    const ctrlPt: Vec2 = roundPt(
      cx + (rng.chance(0.5) ? 1 : -1) * width * rng.range(0.14, 0.22),
      cy + rng.range(-height * 0.14, height * 0.14),
    );
    const brookCenterline = chaikinSmoothOpen(
      [
        startPt,
        roundPt((startPt[0] + ctrlPt[0]) * 0.5, (startPt[1] + ctrlPt[1]) * 0.5),
        ctrlPt,
        roundPt((ctrlPt[0] + endPt[0]) * 0.5, (ctrlPt[1] + endPt[1]) * 0.5),
        endPt,
      ],
      2,
      width,
      height,
    ).map((p) => roundPt(p[0], p[1]));
    const brookPoly = buildRibbonPolygon(brookCenterline, 12.5, width, height);
    if (brookPoly.length >= 4) {
      waterFeatures.push({
        id: 'water_village_brook',
        kind: 'river',
        polygon: brookPoly,
        centerline: brookCenterline,
        bridges: [],
      });
    }
  } else {
    // Cozy village millpond near one side of the green
    const pondCx = cx + (rng.chance(0.5) ? 1 : -1) * 145;
    const pondCy = cy + rng.range(-75, 75);
    const pondOpen: Vec2[] = [];
    for (let i = 0; i < 10; i += 1) {
      const th = (i / 10) * Math.PI * 2;
      pondOpen.push(
        roundPt(
          pondCx + Math.cos(th) * rng.range(38, 52),
          pondCy + Math.sin(th) * rng.range(26, 38),
        ),
      );
    }
    waterFeatures.push({
      id: 'water_village_pond',
      kind: 'pond',
      polygon: makeClosedCwPolygon(pondOpen),
    });
  }

  // Country roads connecting all external anchors through village crossroads
  const approaches = collectOverlandApproaches(
    anchors,
    isTown ? 3 : 2,
    width,
    height,
    rng,
  );

  const streets: StreetSegment[] = [];
  const routes: RouteEntity[] = [];
  const settlements: SettlementEntity[] = [];
  const annotations: AnnotationEntity[] = [];
  let streetSeq = 1;

  const hubId = 'street_hub_village';
  const hubLabel = isTown ? `${title}集市广场` : `${title}村心磨坊广场`;
  settlements.push({
    id: hubId,
    name: hubLabel,
    kind: settlementKind,
    status: 'thriving',
    position: center,
    realmId: null,
    importance: isTown ? 3 : 2,
    source: 'generated',
  });

  const mainRoadKind: StreetSegment['kind'] = isTown ? 'street' : 'dirt_path';
  for (let i = 0; i < approaches.length; i += 1) {
    const app = approaches[i];
    const pts = buildCurvedPath(
      app.position,
      center,
      rng.range(-48, 48),
      width,
      height,
      2,
    );
    streets.push({
      id: `st_${streetSeq++}`,
      kind: app.kind === 'railway' ? 'rail' : mainRoadKind,
      points: pts,
      width: app.kind === 'railway' ? 8.5 : isTown ? 10 : 8.5,
    });
    routes.push({
      id: `village_route_${i}`,
      name: app.label,
      kind: app.kind === 'railway' ? 'railway' : 'road',
      status: 'active',
      fromId: null,
      toId: hubId,
      waypoints: pts,
      source: 'generated',
    });
  }

  // Branching village dirt lanes
  const laneCount = isTown ? 4 : 3;
  for (let i = 0; i < laneCount; i += 1) {
    const theta = (i / laneCount) * Math.PI * 2 + rng.range(0.25, 0.75);
    const len = rng.range(160, 260);
    const target: Vec2 = [
      clamp(cx + Math.cos(theta) * len, 70, width - 70),
      clamp(cy + Math.sin(theta) * len, 70, height - 70),
    ];
    streets.push({
      id: `st_${streetSeq++}`,
      kind: 'dirt_path',
      points: buildCurvedPath(center, target, rng.range(-24, 24), width, height, 1),
      width: 5.5,
    });
  }

  // Footbridges over village brook
  for (const wf of waterFeatures) {
    if (wf.centerline) {
      wf.bridges = findBridgesForWater(wf.centerline, streets, 24);
    }
  }

  // Central village green / mill square
  const plazaR = isTown ? 58 : 44;
  const plazaOpen: Vec2[] = [];
  for (let i = 0; i < 7; i += 1) {
    const th = (i / 7) * Math.PI * 2 + 0.2;
    plazaOpen.push(
      roundPt(
        cx + Math.cos(th) * plazaR * rng.range(0.88, 1.08),
        cy + Math.sin(th) * plazaR * rng.range(0.84, 1.06),
      ),
    );
  }
  const plazaPoly = makeClosedCwPolygon(plazaOpen);

  const blocks: StreetBlockZone[] = [];
  const placed: PlacedFootprintRecord[] = [];
  let buildingSeq = 1;
  const packConstraints: BuildingPackingConstraints = {
    streets,
    waterPolygons: waterFeatures.map((w) => w.polygon),
    placed,
    maxBuildingsTotal: isTown ? 80 : 42,
    nextBuildingSeq: () => buildingSeq++,
  };

  blocks.push({
    id: 'blk_village_plaza',
    name: hubLabel,
    kind: 'plaza',
    polygon: plazaPoly,
    buildings: populateZoneBuildings(plazaPoly, 'plaza', 0, rng, packConstraints, 1),
  });

  // Watermill / Village landmark pin
  const millPos: Vec2 = waterFeatures[0]?.centerline
    ? waterFeatures[0].centerline[Math.floor(waterFeatures[0].centerline.length * 0.5)]
    : roundPt(cx + 68, cy - 42);
  annotations.push({
    id: 'ann_village_mill',
    kind: 'pin',
    text: waterFeatures[0]?.kind === 'river' ? '河畔水车磨坊' : '乡间风车磨坊',
    position: millPos,
    source: 'generated',
  });

  // Inner organic cottage clusters around the village crossroads
  const clusterCount = isTown ? 6 : 4;
  const innerR = plazaR + 18;
  const outerR = isTown ? 245 : 195;
  for (let i = 0; i < clusterCount; i += 1) {
    const a0 = (i / clusterCount) * Math.PI * 2 + 0.14;
    const a1 = ((i + 1) / clusterCount) * Math.PI * 2 - 0.14;
    const midA = (a0 + a1) * 0.5;
    const clusterPoly = makeClosedCwPolygon([
      roundPt(cx + Math.cos(a0) * innerR, cy + Math.sin(a0) * innerR * 0.85),
      roundPt(cx + Math.cos(a0) * outerR, cy + Math.sin(a0) * outerR * 0.85),
      roundPt(cx + Math.cos(midA) * (outerR + 18), cy + Math.sin(midA) * (outerR + 18) * 0.85),
      roundPt(cx + Math.cos(a1) * outerR, cy + Math.sin(a1) * outerR * 0.85),
      roundPt(cx + Math.cos(a1) * innerR, cy + Math.sin(a1) * innerR * 0.85),
    ]);
    const clusterKind: StreetBlockKind =
      isTown && i < 2 ? 'commercial' : 'residential';
    const cottages = populateZoneBuildings(
      clusterPoly,
      clusterKind,
      midA + Math.PI * 0.5,
      rng,
      packConstraints,
      isTown ? 12 : 7,
    );
    blocks.push({
      id: `blk_village_cluster_${i}`,
      name: clusterKind === 'commercial' ? '镇中商铺' : '村舍民居',
      kind: clusterKind,
      polygon: clusterPoly,
      buildings: cottages,
    });
  }

  // Outer patchwork agricultural farmland (regular + slightly irregular fields!)
  const cols = 5;
  const rows = 4;
  const marginX = 48;
  const marginY = 44;
  const cellW = (width - marginX * 2) / cols;
  const cellH = (height - marginY * 2) / rows;
  const villageExclusionR = outerR + 34;

  // Perturbed grid vertices for natural organic patchwork field borders
  const gridPts: Vec2[][] = [];
  for (let r = 0; r <= rows; r += 1) {
    const rowPts: Vec2[] = [];
    for (let c = 0; c <= cols; c += 1) {
      const isEdge = r === 0 || r === rows || c === 0 || c === cols;
      const jx = isEdge ? 0 : rng.range(-cellW * 0.16, cellW * 0.16);
      const jy = isEdge ? 0 : rng.range(-cellH * 0.16, cellH * 0.16);
      rowPts.push(roundPt(marginX + c * cellW + jx, marginY + r * cellH + jy));
    }
    gridPts.push(rowPts);
  }

  let farmIdx = 0;
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const rawQuad: Vec2[] = [
        gridPts[r][c],
        gridPts[r][c + 1],
        gridPts[r + 1][c + 1],
        gridPts[r + 1][c],
      ];
      const fieldPoly = shrinkPolygon(rawQuad, 0.91);
      if (fieldPoly.length < 4) continue;
      const [fx, fy] = polygonCentroid(stripClosingDuplicate(fieldPoly));

      // Keep village center free of farm fields
      if (dist([fx, fy], center) < villageExclusionR) continue;

      // Skip fields centered right on top of the brook
      if (
        waterFeatures.some((wf) => pointInPolygon([fx, fy], wf.polygon))
      ) {
        continue;
      }

      const [minX, minY, maxX, maxY] = computeBBox(fieldPoly);
      const fieldAngle =
        maxX - minX >= maxY - minY
          ? rng.range(-0.18, 0.18)
          : Math.PI * 0.5 + rng.range(-0.18, 0.18);
      const farmBuildings = populateZoneBuildings(
        fieldPoly,
        'farm',
        fieldAngle,
        rng,
        packConstraints,
        rng.chance(0.45) ? 1 : 0,
      );
      blocks.push({
        id: `blk_farm_${farmIdx++}`,
        name: `农田地块 ${farmIdx}`,
        kind: 'farm',
        polygon: fieldPoly,
        buildings: farmBuildings,
      });
    }
  }

  return {
    streetLayout: {
      settlementKind,
      style: 'rural_village',
      groundTint: '#DFDFC3',
      // STRICTLY NO WALL for rural_village!
      waterFeatures,
      streets,
      blocks,
    },
    settlements,
    routes,
    annotations,
  };
}

/* -------------------------------------------------------------------------- */
/* 8. Multi-Tier Vertical City, Composite Landmarks & Named Street Engine     */
/* -------------------------------------------------------------------------- */

interface BuiltTierBundle {
  tier: CityTierSpec;
  streetLayout: StreetLayoutScene;
  settlements: SettlementEntity[];
  routes: RouteEntity[];
  annotations: AnnotationEntity[];
  terraceRing: Vec2[];
  plazaRadius: number;
}

const LANDMARK_VISUAL_PALETTE: Record<
  CityLandmarkCategory,
  { accentColor: string; roofColor: string }
> = {
  palace: { accentColor: '#D4A017', roofColor: '#9A2E2A' },
  alchemy_guild: { accentColor: '#2EA89C', roofColor: '#4E3B78' },
  adventurer_guild: { accentColor: '#C97B2A', roofColor: '#8B4A2B' },
  inn: { accentColor: '#E08A3C', roofColor: '#B85C38' },
  tavern: { accentColor: '#D16A2E', roofColor: '#9E472A' },
  cathedral: { accentColor: '#C9B368', roofColor: '#5B6C8F' },
  academy: { accentColor: '#4A7BC7', roofColor: '#3D4F7A' },
  market: { accentColor: '#D99B26', roofColor: '#B5693A' },
  smith: { accentColor: '#C4452C', roofColor: '#5B504B' },
  library: { accentColor: '#7B68A6', roofColor: '#5C5470' },
  harbor: { accentColor: '#2E7D9B', roofColor: '#4A6878' },
  black_market: { accentColor: '#8B4CA8', roofColor: '#3A3147' },
  guardhouse: { accentColor: '#7C8794', roofColor: '#5A5E66' },
  hospital: { accentColor: '#4CA376', roofColor: '#758E7F' },
  station: { accentColor: '#B87333', roofColor: '#4D5C66' },
  custom: { accentColor: '#5B8F6B', roofColor: '#6E7F5C' },
};

const LANDMARK_SIZE_ORDER: Record<CityLandmarkSize, number> = {
  monumental: 4,
  large: 3,
  medium: 2,
  small: 1,
};

function createRegularPolygonOpen(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  sides: number,
  angle: number,
): Vec2[] {
  const pts: Vec2[] = [];
  for (let i = 0; i < sides; i += 1) {
    const th = angle + (i / sides) * Math.PI * 2;
    pts.push(roundPt(cx + Math.cos(th) * rx, cy + Math.sin(th) * ry));
  }
  return pts;
}

function createOffsetRotatedRectOpen(
  cx: number,
  cy: number,
  localDx: number,
  localDy: number,
  w: number,
  h: number,
  angle: number,
): Vec2[] {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const wx = cx + localDx * cos - localDy * sin;
  const wy = cy + localDx * sin + localDy * cos;
  return createRotatedRectOpen(wx, wy, w, h, angle);
}

interface CompositeLandmarkGeom {
  footprint: Vec2[];
  courtyard?: Vec2[];
  wings?: Vec2[][];
  outerOpenPoly: Vec2[];
  allOpenPolys: Vec2[][];
  boundRadius: number;
}

function buildCompositeLandmarkGeometry(
  cx: number,
  cy: number,
  angle: number,
  category: CityLandmarkCategory,
  size: CityLandmarkSize,
  radiusRatio: number,
  scaleMult = 1.0,
): CompositeLandmarkGeom {
  const tierFactor = clamp(0.66 + radiusRatio * 0.34, 0.72, 1.0) * scaleMult;
  let baseW = 40;
  let baseH = 28;
  if (size === 'monumental') {
    baseW = 74;
    baseH = 52;
  } else if (size === 'large') {
    baseW = 54;
    baseH = 38;
  } else if (size === 'small') {
    baseW = 30;
    baseH = 22;
  }

  const w = baseW * tierFactor;
  const h = baseH * tierFactor;

  let mainOpen: Vec2[];
  let courtyardOpen: Vec2[] | undefined;
  const wingsOpen: Vec2[][] = [];

  switch (category) {
    case 'palace': {
      mainOpen = createRotatedRectOpen(cx, cy, w, h * 0.82, angle);
      courtyardOpen = createRotatedRectOpen(cx, cy, w * 1.42, h * 1.42, angle);
      wingsOpen.push(
        createOffsetRotatedRectOpen(cx, cy, -w * 0.56, 0, w * 0.28, h * 1.12, angle),
        createOffsetRotatedRectOpen(cx, cy, w * 0.56, 0, w * 0.28, h * 1.12, angle),
        createOffsetRotatedRectOpen(cx, cy, 0, h * 0.56, w * 0.5, h * 0.24, angle),
      );
      break;
    }
    case 'cathedral': {
      mainOpen = createRotatedRectOpen(cx, cy, w * 0.54, h * 1.12, angle);
      courtyardOpen = createRotatedRectOpen(cx, cy, w * 1.32, h * 1.36, angle);
      wingsOpen.push(
        createOffsetRotatedRectOpen(cx, cy, 0, -h * 0.08, w * 1.08, h * 0.42, angle),
        createOffsetRotatedRectOpen(cx, cy, -w * 0.32, h * 0.46, w * 0.24, h * 0.24, angle),
        createOffsetRotatedRectOpen(cx, cy, w * 0.32, h * 0.46, w * 0.24, h * 0.24, angle),
      );
      break;
    }
    case 'academy': {
      mainOpen = createRegularPolygonOpen(cx, cy, w * 0.44, w * 0.44, 8, angle + Math.PI / 8);
      courtyardOpen = createRotatedRectOpen(cx, cy, w * 1.36, h * 1.32, angle);
      wingsOpen.push(
        createOffsetRotatedRectOpen(cx, cy, -w * 0.52, 0, w * 0.32, h * 0.72, angle),
        createOffsetRotatedRectOpen(cx, cy, w * 0.52, 0, w * 0.32, h * 0.72, angle),
      );
      break;
    }
    case 'alchemy_guild': {
      mainOpen = createRegularPolygonOpen(cx, cy, w * 0.46, h * 0.54, 6, angle);
      courtyardOpen = createRotatedRectOpen(cx, cy, w * 1.32, h * 1.3, angle);
      wingsOpen.push(
        createRegularPolygonOpen(
          cx + Math.cos(angle) * w * 0.46,
          cy + Math.sin(angle) * w * 0.46,
          w * 0.22,
          w * 0.22,
          8,
          angle,
        ),
        createOffsetRotatedRectOpen(cx, cy, -w * 0.44, h * 0.14, w * 0.3, h * 0.58, angle),
      );
      break;
    }
    case 'adventurer_guild': {
      mainOpen = createRotatedRectOpen(cx, cy, w, h * 0.86, angle);
      courtyardOpen = createRotatedRectOpen(cx, cy, w * 1.34, h * 1.28, angle);
      wingsOpen.push(
        createOffsetRotatedRectOpen(cx, cy, -w * 0.48, h * 0.18, w * 0.32, h * 0.56, angle),
        createOffsetRotatedRectOpen(cx, cy, w * 0.46, -h * 0.16, w * 0.28, h * 0.52, angle),
      );
      break;
    }
    case 'market': {
      mainOpen = createRotatedRectOpen(cx, cy, w * 1.05, h * 0.72, angle);
      courtyardOpen = createRotatedRectOpen(cx, cy, w * 1.38, h * 1.32, angle);
      wingsOpen.push(
        createOffsetRotatedRectOpen(cx, cy, 0, -h * 0.48, w * 0.92, h * 0.22, angle),
        createOffsetRotatedRectOpen(cx, cy, 0, h * 0.48, w * 0.92, h * 0.22, angle),
      );
      break;
    }
    case 'library': {
      mainOpen = createRegularPolygonOpen(cx, cy, w * 0.44, h * 0.52, 8, angle);
      courtyardOpen = createRotatedRectOpen(cx, cy, w * 1.32, h * 1.24, angle);
      wingsOpen.push(
        createOffsetRotatedRectOpen(cx, cy, -w * 0.48, 0, w * 0.3, h * 0.74, angle),
        createOffsetRotatedRectOpen(cx, cy, w * 0.48, 0, w * 0.3, h * 0.74, angle),
      );
      break;
    }
    case 'harbor': {
      mainOpen = createRotatedRectOpen(cx, cy, w * 1.18, h * 0.66, angle);
      courtyardOpen = createRotatedRectOpen(cx, cy, w * 1.36, h * 1.18, angle);
      wingsOpen.push(
        createOffsetRotatedRectOpen(cx, cy, -w * 0.44, h * 0.42, w * 0.32, h * 0.3, angle),
      );
      break;
    }
    case 'station': {
      mainOpen = createRotatedRectOpen(cx, cy, w * 1.24, h * 0.62, angle);
      courtyardOpen = createRotatedRectOpen(cx, cy, w * 1.4, h * 1.22, angle);
      wingsOpen.push(
        createOffsetRotatedRectOpen(cx, cy, 0, -h * 0.42, w * 1.12, h * 0.18, angle),
        createOffsetRotatedRectOpen(cx, cy, 0, h * 0.42, w * 1.12, h * 0.18, angle),
      );
      break;
    }
    case 'guardhouse': {
      mainOpen = createRotatedRectOpen(cx, cy, w * 0.96, h * 0.86, angle);
      courtyardOpen = createRotatedRectOpen(cx, cy, w * 1.3, h * 1.28, angle);
      wingsOpen.push(
        createOffsetRotatedRectOpen(cx, cy, -w * 0.48, -h * 0.38, w * 0.24, h * 0.28, angle),
        createOffsetRotatedRectOpen(cx, cy, w * 0.48, -h * 0.38, w * 0.24, h * 0.28, angle),
      );
      break;
    }
    case 'black_market': {
      mainOpen = createLShapeOpen(cx, cy, w * 1.02, h * 0.96, angle, false);
      courtyardOpen = createRotatedRectOpen(cx, cy, w * 1.26, h * 1.22, angle);
      wingsOpen.push(
        createOffsetRotatedRectOpen(cx, cy, w * 0.38, -h * 0.34, w * 0.34, h * 0.36, angle),
      );
      break;
    }
    case 'smith': {
      mainOpen = createRotatedRectOpen(cx, cy, w, h * 0.8, angle);
      wingsOpen.push(
        createOffsetRotatedRectOpen(cx, cy, -w * 0.46, 0, w * 0.28, h * 0.56, angle),
      );
      break;
    }
    case 'hospital': {
      mainOpen = createRotatedRectOpen(cx, cy, w * 0.96, h * 0.72, angle);
      courtyardOpen = createRotatedRectOpen(cx, cy, w * 1.26, h * 1.26, angle);
      wingsOpen.push(
        createOffsetRotatedRectOpen(cx, cy, 0, 0, w * 0.46, h * 1.06, angle),
      );
      break;
    }
    case 'inn':
    case 'tavern': {
      mainOpen = createLShapeOpen(cx, cy, w, h * 0.92, angle, category === 'tavern');
      if (size !== 'small') {
        wingsOpen.push(
          createOffsetRotatedRectOpen(cx, cy, w * 0.36, -h * 0.28, w * 0.32, h * 0.36, angle),
        );
      }
      break;
    }
    case 'custom': {
      mainOpen = createRegularPolygonOpen(cx, cy, w * 0.42, h * 0.46, 8, angle);
      courtyardOpen = createRotatedRectOpen(cx, cy, w * 1.38, h * 1.34, angle);
      wingsOpen.push(
        createOffsetRotatedRectOpen(cx, cy, -w * 0.44, 0, w * 0.24, h * 0.54, angle),
        createOffsetRotatedRectOpen(cx, cy, w * 0.44, 0, w * 0.24, h * 0.54, angle),
      );
      break;
    }
  }

  const outerOpenPoly = courtyardOpen ?? mainOpen;
  const allOpenPolys: Vec2[][] = [mainOpen, ...wingsOpen];
  if (courtyardOpen) allOpenPolys.push(courtyardOpen);

  let boundRadius = Math.hypot(w * 0.5, h * 0.5);
  for (const poly of allOpenPolys) {
    for (const pt of poly) {
      const d = Math.hypot(pt[0] - cx, pt[1] - cy);
      if (d > boundRadius) boundRadius = d;
    }
  }

  return {
    footprint: makeClosedCwPolygon(mainOpen),
    ...(courtyardOpen ? { courtyard: makeClosedCwPolygon(courtyardOpen) } : {}),
    ...(wingsOpen.length > 0
      ? { wings: wingsOpen.map((wp) => makeClosedCwPolygon(wp)) }
      : {}),
    outerOpenPoly,
    allOpenPolys,
    boundRadius,
  };
}

function polylineLength(points: readonly Vec2[]): number {
  let total = 0;
  for (let i = 0; i < points.length - 1; i += 1) {
    total += dist(points[i], points[i + 1]);
  }
  return total;
}

function samplePolylineMidpointAndTangent(
  points: readonly Vec2[],
  fraction = 0.5,
): { point: Vec2; angle: number } | null {
  if (points.length < 2) return null;
  const totalLen = polylineLength(points);
  if (totalLen < 1e-4) {
    return { point: [points[0][0], points[0][1]], angle: 0 };
  }
  const target = clamp(fraction, 0.1, 0.9) * totalLen;
  let acc = 0;
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i];
    const b = points[i + 1];
    const segLen = dist(a, b);
    if (acc + segLen >= target || i === points.length - 2) {
      const localT = segLen > 1e-6 ? clamp((target - acc) / segLen, 0, 1) : 0;
      return {
        point: roundPt(a[0] + (b[0] - a[0]) * localT, a[1] + (b[1] - a[1]) * localT),
        angle: Math.atan2(b[1] - a[1], b[0] - a[0]),
      };
    }
    acc += segLen;
  }
  return null;
}

interface LandmarkCandidateSpot {
  x: number;
  y: number;
  angle: number;
  allowCenterPlaza?: boolean;
}

function collectLandmarkCandidates(
  spec: CityLandmarkSpec,
  layout: StreetLayoutScene,
  tier: CityTierSpec,
  width: number,
  height: number,
  terraceRing: readonly Vec2[] | undefined,
  verticalLinks: readonly StreetVerticalLink[],
  rng: Prng,
): LandmarkCandidateSpot[] {
  const cx = width * 0.5;
  const cy = height * 0.5;
  const hint: CityLandmarkDistrictHint =
    spec.districtHint ?? CITY_LANDMARK_CATEGORY_META[spec.category].defaultDistrict;
  const candidates: LandmarkCandidateSpot[] = [];

  const pushBlockSamples = (kinds: readonly StreetBlockKind[]) => {
    for (const blk of layout.blocks) {
      if (!kinds.includes(blk.kind)) continue;
      const open = stripClosingDuplicate(blk.polygon);
      if (open.length < 3) continue;
      const [bx, by] = polygonCentroid(open);
      const ang = Math.atan2(by - cy, bx - cx) + Math.PI * 0.5;
      candidates.push({ x: bx, y: by, angle: ang });
      // Also push 2 interior samples shifted slightly toward vertices for spacious blocks
      for (let v = 0; v < Math.min(open.length, 4); v += 2) {
        const sx = bx + (open[v][0] - bx) * 0.42;
        const sy = by + (open[v][1] - by) * 0.42;
        if (pointInPolygon([sx, sy], open)) {
          candidates.push({ x: sx, y: sy, angle: ang });
        }
      }
    }
  };

  const pushRoadsideSamples = (
    kinds: readonly StreetSegment['kind'][],
    offsetDist: number,
  ) => {
    for (const st of layout.streets) {
      if (!kinds.includes(st.kind)) continue;
      if (polylineLength(st.points) < 70) continue;
      for (const frac of [0.35, 0.55, 0.72]) {
        const sample = samplePolylineMidpointAndTangent(st.points, frac);
        if (!sample) continue;
        const nx = -Math.sin(sample.angle);
        const ny = Math.cos(sample.angle);
        const d = st.width * 0.5 + offsetDist;
        candidates.push({
          x: sample.point[0] + nx * d,
          y: sample.point[1] + ny * d,
          angle: sample.angle,
        });
        candidates.push({
          x: sample.point[0] - nx * d,
          y: sample.point[1] - ny * d,
          angle: sample.angle,
        });
      }
    }
  };

  // 1) Semantic district candidates ordered by preference
  if (hint === 'core' || spec.category === 'palace' || spec.category === 'cathedral') {
    if (
      spec.category === 'palace' ||
      (spec.size === 'monumental' && (tier.zIndex > 0 || tier.role === 'citadel'))
    ) {
      candidates.push({ x: cx, y: cy, angle: 0, allowCenterPlaza: true });
    }
    pushBlockSamples(['core', 'plaza', 'park']);
    pushBlockSamples(['commercial']);
  } else if (hint === 'waterfront' || spec.category === 'harbor') {
    // Search landward side of harbors and rivers
    for (const wf of layout.waterFeatures) {
      if (wf.kind === 'harbor' && wf.piers && wf.piers.length > 0) {
        for (const pier of wf.piers) {
          const [px, py] = polygonCentroid(stripClosingDuplicate(pier));
          const toCenterAng = Math.atan2(cy - py, cx - px);
          for (const push of [65, 95, 130]) {
            candidates.push({
              x: px + Math.cos(toCenterAng) * push,
              y: py + Math.sin(toCenterAng) * push,
              angle: toCenterAng + Math.PI * 0.5,
            });
          }
        }
      } else if (wf.centerline && wf.centerline.length >= 2) {
        for (const frac of [0.3, 0.5, 0.7]) {
          const sample = samplePolylineMidpointAndTangent(wf.centerline, frac);
          if (!sample) continue;
          const nx = -Math.sin(sample.angle);
          const ny = Math.cos(sample.angle);
          for (const side of [1, -1]) {
            candidates.push({
              x: sample.point[0] + nx * side * 52,
              y: sample.point[1] + ny * side * 52,
              angle: sample.angle,
            });
          }
        }
      }
    }
    pushBlockSamples(['dock', 'commercial', 'workshop']);
  } else if (hint === 'commercial') {
    pushRoadsideSamples(['arterial', 'street'], 28);
    pushBlockSamples(['commercial', 'core', 'residential']);
  } else if (hint === 'workshop') {
    pushBlockSamples(['workshop', 'dock', 'commercial']);
    pushRoadsideSamples(['street', 'arterial'], 26);
  } else if (hint === 'gate') {
    if (layout.wall && layout.wall.gates.length > 0) {
      for (const g of layout.wall.gates) {
        const inwardAngle = Math.atan2(cy - g.position[1], cx - g.position[0]);
        for (const inwardDist of [58, 86]) {
          candidates.push({
            x: g.position[0] + Math.cos(inwardAngle) * inwardDist,
            y: g.position[1] + Math.sin(inwardAngle) * inwardDist,
            angle: inwardAngle + Math.PI * 0.5,
          });
        }
      }
    }
    for (const vl of verticalLinks) {
      const ang = Math.atan2(cy - vl.position[1], cx - vl.position[0]);
      candidates.push({
        x: vl.position[0] + Math.cos(ang) * 62,
        y: vl.position[1] + Math.sin(ang) * 62,
        angle: ang + Math.PI * 0.5,
      });
    }
    pushRoadsideSamples(['arterial', 'rail'], 30);
    pushBlockSamples(['commercial', 'workshop', 'residential']);
  } else if (hint === 'underworld') {
    pushRoadsideSamples(['alley', 'street'], 24);
    pushBlockSamples(['workshop', 'residential', 'dock', 'commercial']);
  } else {
    pushBlockSamples(['residential', 'commercial', 'park', 'core']);
    pushRoadsideSamples(['street', 'arterial'], 26);
  }

  // 2) Guaranteed golden-angle spiral sweep inside the safe terrace interior
  let maxRx = width * 0.32;
  let maxRy = height * 0.34;
  if (terraceRing && terraceRing.length >= 4) {
    const [minX, minY, maxX, maxY] = computeBBox(terraceRing);
    maxRx = Math.max(80, (maxX - minX) * 0.44);
    maxRy = Math.max(60, (maxY - minY) * 0.44);
  }
  const goldenAngle = 2.399963229728653;
  const startPhase = rng.range(0, Math.PI * 2);
  for (let i = 0; i < 84; i += 1) {
    const t = Math.sqrt((i + 1) / 84);
    const th = startPhase + i * goldenAngle;
    const x = cx + Math.cos(th) * maxRx * (0.14 + t * 0.72);
    const y = cy + Math.sin(th) * maxRy * (0.14 + t * 0.72);
    candidates.push({ x, y, angle: th + Math.PI * 0.5 });
  }

  return candidates;
}

function pruneOverlappingBlockBuildings(
  blocks: StreetBlockZone[],
  placedLandmarkPolys: readonly Vec2[][],
  verticalLinks: readonly StreetVerticalLink[],
): void {
  for (const blk of blocks) {
    if (blk.buildings.length === 0) continue;
    blk.buildings = blk.buildings.filter((bldg) => {
      const bOpen = stripClosingDuplicate(bldg.polygon);
      if (bOpen.length < 3) return false;
      const [bx, by] = polygonCentroid(bOpen);

      for (const vl of verticalLinks) {
        if (dist([bx, by], vl.position) < 24) {
          return false;
        }
      }

      for (const lmPoly of placedLandmarkPolys) {
        if (polygonsOverlapStrict(bOpen, lmPoly)) {
          return false;
        }
        // Check tight clearance margin around landmark footprint / courtyard
        const [lx, ly] = polygonCentroid(lmPoly);
        if (dist([bx, by], [lx, ly]) < 16) {
          return false;
        }
        for (const v of bOpen) {
          if (pointInPolygon(v, lmPoly)) return false;
          if (minDistanceToClosedRing(v, lmPoly) < 4.5) return false;
        }
      }
      return true;
    });
  }
}

function placeTierLandmarksAndPruneBlocks(
  tier: CityTierSpec,
  tierLandmarks: readonly CityLandmarkSpec[],
  layout: StreetLayoutScene,
  settlements: SettlementEntity[],
  routes: RouteEntity[],
  width: number,
  height: number,
  rng: Prng,
  terraceRing: readonly Vec2[] | undefined,
  verticalLinks: readonly StreetVerticalLink[],
  radiusRatio: number,
): RenderedCityLandmark[] {
  if (tierLandmarks.length === 0) {
    if (verticalLinks.length > 0) {
      pruneOverlappingBlockBuildings(layout.blocks, [], verticalLinks);
    }
    return [];
  }

  const sortedSpecs = [...tierLandmarks].sort((a, b) => {
    const sa =
      LANDMARK_SIZE_ORDER[
        a.size ?? CITY_LANDMARK_CATEGORY_META[a.category].defaultSize
      ];
    const sb =
      LANDMARK_SIZE_ORDER[
        b.size ?? CITY_LANDMARK_CATEGORY_META[b.category].defaultSize
      ];
    if (sb !== sa) return sb - sa;
    // Palace & cathedral claim central spots first
    const pa = a.category === 'palace' ? 2 : a.category === 'cathedral' ? 1 : 0;
    const pb = b.category === 'palace' ? 2 : b.category === 'cathedral' ? 1 : 0;
    if (pb !== pa) return pb - pa;
    return a.id.localeCompare(b.id);
  });

  const waterPolys = layout.waterFeatures.map((wf) => wf.polygon);
  const rendered: RenderedCityLandmark[] = [];
  const placedRecords: Array<{
    cx: number;
    cy: number;
    radius: number;
    outerOpen: Vec2[];
    allOpen: Vec2[][];
  }> = [];

  const isValidPlacement = (
    geom: CompositeLandmarkGeom,
    px: number,
    py: number,
    allowCenterPlaza: boolean,
    wallPad: number,
    checkRoads: boolean,
    landmarkSepPad: number,
  ): boolean => {
    const pt: Vec2 = [px, py];
    // Canvas bounds
    for (const poly of geom.allOpenPolys) {
      for (const v of poly) {
        if (v[0] < 34 || v[0] > width - 34 || v[1] < 34 || v[1] > height - 34) {
          return false;
        }
      }
    }

    // Terrace containment when walled / terraced
    if (terraceRing && terraceRing.length >= 4 && layout.wall) {
      if (!pointInPolygon(pt, terraceRing)) return false;
      for (const v of geom.outerOpenPoly) {
        if (!pointInPolygon(v, terraceRing)) return false;
      }
      if (minDistanceToClosedRing(pt, terraceRing) < wallPad) {
        return false;
      }
    }

    // Keep dry (never overlap water features)
    for (const wp of waterPolys) {
      if (pointInPolygon(pt, wp)) return false;
      if (polygonsOverlapStrict(geom.outerOpenPoly, stripClosingDuplicate(wp))) {
        return false;
      }
    }

    // Keep clear of vertical links (stairs/elevators/ramps/portals)
    for (const vl of verticalLinks) {
      if (dist(pt, vl.position) < geom.boundRadius * 0.72 + 22) {
        return false;
      }
    }

    // Keep clear of already placed landmarks (ZERO overlap guarantee!)
    for (const other of placedRecords) {
      const minCenterDist = geom.boundRadius * 0.78 + other.radius * 0.78 + landmarkSepPad;
      if (dist(pt, [other.cx, other.cy]) < minCenterDist) {
        return false;
      }
      if (polygonsOverlapStrict(geom.outerOpenPoly, other.outerOpen)) {
        return false;
      }
      for (const pA of geom.allOpenPolys) {
        for (const pB of other.allOpen) {
          if (polygonsOverlapStrict(pA, pB)) return false;
        }
      }
    }

    // Keep clear of major arterial roads unless crowning central plaza
    if (checkRoads && !allowCenterPlaza) {
      for (const st of layout.streets) {
        if (st.kind !== 'arterial' && st.kind !== 'rail') continue;
        const d = distanceToPolyline(pt, st.points);
        if (d < st.width * 0.5 + geom.boundRadius * 0.58 + 3) {
          return false;
        }
      }
    }

    return true;
  };

  const wallThickness = layout.wall?.thickness ?? 10;

  for (const spec of sortedSpecs) {
    const size: CityLandmarkSize =
      spec.size ?? CITY_LANDMARK_CATEGORY_META[spec.category].defaultSize;
    const colors = LANDMARK_VISUAL_PALETTE[spec.category];
    const candidates = collectLandmarkCandidates(
      spec,
      layout,
      tier,
      width,
      height,
      terraceRing,
      verticalLinks,
      rng,
    );

    let chosen: {
      pos: Vec2;
      geom: CompositeLandmarkGeom;
    } | null = null;

    const passes: Array<{
      scaleMult: number;
      wallPad: number;
      checkRoads: boolean;
      sepPad: number;
    }> = [
      { scaleMult: 1.0, wallPad: wallThickness + 20, checkRoads: true, sepPad: 12 },
      { scaleMult: 0.94, wallPad: wallThickness + 12, checkRoads: false, sepPad: 8 },
      { scaleMult: 0.8, wallPad: wallThickness + 6, checkRoads: false, sepPad: 4 },
    ];

    for (const pass of passes) {
      if (chosen) break;
      for (const cand of candidates) {
        const geom = buildCompositeLandmarkGeometry(
          cand.x,
          cand.y,
          cand.angle,
          spec.category,
          size,
          radiusRatio,
          pass.scaleMult,
        );
        if (
          isValidPlacement(
            geom,
            cand.x,
            cand.y,
            cand.allowCenterPlaza === true,
            pass.wallPad,
            pass.checkRoads,
            pass.sepPad,
          )
        ) {
          chosen = { pos: roundPt(cand.x, cand.y), geom };
          break;
        }
      }
    }

    // Ultimate deterministic safety fallback: place at maximum-clearance spiral point
    if (!chosen) {
      let bestSpot = candidates[0] ?? { x: width * 0.5, y: height * 0.5, angle: 0 };
      let bestClearance = -Infinity;
      for (const cand of candidates) {
        if (terraceRing && layout.wall && !pointInPolygon([cand.x, cand.y], terraceRing)) {
          continue;
        }
        if (waterPolys.some((wp) => pointInPolygon([cand.x, cand.y], wp))) {
          continue;
        }
        let minD = Infinity;
        for (const other of placedRecords) {
          minD = Math.min(minD, dist([cand.x, cand.y], [other.cx, other.cy]));
        }
        for (const vl of verticalLinks) {
          minD = Math.min(minD, dist([cand.x, cand.y], vl.position));
        }
        if (minD > bestClearance) {
          bestClearance = minD;
          bestSpot = cand;
        }
      }
      const geom = buildCompositeLandmarkGeometry(
        bestSpot.x,
        bestSpot.y,
        bestSpot.angle,
        spec.category,
        size,
        radiusRatio,
        0.72,
      );
      chosen = { pos: roundPt(bestSpot.x, bestSpot.y), geom };
    }

    const entityId = `lm_ent_${tier.id}_${spec.id}`;
    const summary =
      spec.summary?.trim() || CITY_LANDMARK_CATEGORY_META[spec.category].defaultSummary;

    const renderedLandmark: RenderedCityLandmark = {
      id: spec.id,
      entityId,
      name: spec.name,
      category: spec.category,
      size,
      position: chosen.pos,
      footprint: chosen.geom.footprint,
      ...(chosen.geom.courtyard ? { courtyard: chosen.geom.courtyard } : {}),
      ...(chosen.geom.wings ? { wings: chosen.geom.wings } : {}),
      accentColor: colors.accentColor,
      roofColor: colors.roofColor,
      summary,
    };

    rendered.push(renderedLandmark);
    placedRecords.push({
      cx: chosen.pos[0],
      cy: chosen.pos[1],
      radius: chosen.geom.boundRadius,
      outerOpen: chosen.geom.outerOpenPoly,
      allOpen: chosen.geom.allOpenPolys,
    });

    // Replace overlapping generic hub placeholder if a centerpiece landmark sits directly on it
    for (let sIdx = settlements.length - 1; sIdx >= 0; sIdx -= 1) {
      const existing = settlements[sIdx];
      if (
        existing.id.startsWith('street_hub_') &&
        dist(existing.position, chosen.pos) < 48
      ) {
        const replacedId = existing.id;
        settlements.splice(sIdx, 1);
        for (const rt of routes) {
          if (rt.toId === replacedId) rt.toId = entityId;
          if (rt.fromId === replacedId) rt.fromId = entityId;
        }
      }
    }

    // Register clickable / draggable / drillable SettlementEntity 1:1 with landmark
    const importance =
      size === 'monumental' ? 5 : size === 'large' ? 4 : size === 'medium' ? 3 : 2;
    settlements.push({
      id: entityId,
      name: spec.name,
      kind: 'landmark',
      status: 'thriving',
      position: [chosen.pos[0], chosen.pos[1]],
      realmId: null,
      importance,
      summary,
      source: 'generated',
      extensions: {
        'wms.landmark': {
          category: spec.category,
          size,
          tierId: tier.id,
          landmarkId: spec.id,
        },
      },
    });
  }

  // Prune ALL ordinary buildings colliding with landmark footprints / courtyards / wings / vertical links
  const allLandmarkPolys: Vec2[][] = [];
  for (const rec of placedRecords) {
    allLandmarkPolys.push(rec.outerOpen);
    for (const p of rec.allOpen) {
      allLandmarkPolys.push(p);
    }
  }
  pruneOverlappingBlockBuildings(layout.blocks, allLandmarkPolys, verticalLinks);

  return rendered;
}

function bindNamedStreetsToLayout(
  namedStreets: readonly CityNamedStreetSpec[],
  layout: StreetLayoutScene,
  terraceRing: readonly Vec2[] | undefined,
  width: number,
  height: number,
  rng: Prng,
): void {
  if (namedStreets.length === 0) return;

  const isCompatibleKind = (
    target: NonNullable<CityNamedStreetSpec['kind']>,
    candidate: StreetSegment['kind'],
  ): number => {
    if (target === candidate) return 3;
    if (target === 'arterial' && candidate === 'street') return 2;
    if (target === 'street' && (candidate === 'arterial' || candidate === 'alley')) return 2;
    if (target === 'alley' && candidate === 'street') return 2;
    if (target === 'rail' && candidate === 'arterial') return 2;
    if (target === 'dirt_path' && (candidate === 'street' || candidate === 'alley')) return 2;
    return 1;
  };

  let synthSeq = 1;
  const cx = width * 0.5;
  const cy = height * 0.5;

  for (const ns of namedStreets) {
    const desiredKind = ns.kind ?? 'street';
    let bestSeg: StreetSegment | null = null;
    let bestScore = -Infinity;

    for (const seg of layout.streets) {
      if (seg.name) continue;
      const len = polylineLength(seg.points);
      if (len < 30) continue;
      const compat = isCompatibleKind(desiredKind, seg.kind);
      // Prefer open segments over closed plaza loops for clean沿街曲线排字
      const first = seg.points[0];
      const last = seg.points[seg.points.length - 1];
      const isClosedLoop = seg.points.length >= 4 && dist(first, last) < 4;
      const loopPenalty = isClosedLoop ? -60 : 40;
      const score = compat * 1000 + Math.min(len, 520) + loopPenalty;
      if (score > bestScore) {
        bestScore = score;
        bestSeg = seg;
      }
    }

    if (bestSeg) {
      bestSeg.name = ns.name;
      bestSeg.isLandmarkStreet = true;
      if (ns.summary) bestSeg.summary = ns.summary;
    } else {
      // Synthesize a clean new street segment inside the terrace so 100% of named streets land on real roads
      const theta = rng.range(0, Math.PI * 2);
      const ring = terraceRing && terraceRing.length >= 4 ? terraceRing : undefined;
      const farPt: Vec2 = [cx + Math.cos(theta) * 2000, cy + Math.sin(theta) * 2000];
      const hit = ring ? intersectRayWithClosedPolygon([cx, cy], farPt, ring) : null;
      const endPt: Vec2 = hit
        ? roundPt(
            cx + (hit.point[0] - cx) * 0.84,
            cy + (hit.point[1] - cy) * 0.84,
          )
        : roundPt(
            clamp(cx + Math.cos(theta) * width * 0.28, 70, width - 70),
            clamp(cy + Math.sin(theta) * height * 0.28, 70, height - 70),
          );
      const startPt: Vec2 = roundPt(
        cx + Math.cos(theta) * 65,
        cy + Math.sin(theta) * 55,
      );
      layout.streets.push({
        id: `st_named_${synthSeq++}`,
        kind: desiredKind,
        points: buildCurvedPath(startPt, endPt, rng.range(-14, 14), width, height, 1),
        width: desiredKind === 'arterial' ? 12 : desiredKind === 'alley' ? 5.5 : 8,
        name: ns.name,
        isLandmarkStreet: true,
        ...(ns.summary ? { summary: ns.summary } : {}),
      });
    }
  }
}

/* -------------------------------------------------------------------------- */
/* 9. Elevated Terrace, Stacked Deck & Underworld Tier Layout Builders        */
/* -------------------------------------------------------------------------- */

function buildElevatedTerraceLayout(
  tier: CityTierSpec,
  settlementKind: SettlementKind,
  title: string,
  width: number,
  height: number,
  baseOuterRing: readonly Vec2[],
  lowerShadowRing: readonly Vec2[],
  rng: Prng,
): BuiltTierBundle {
  const cx = width * 0.5;
  const cy = height * 0.5;
  const center: Vec2 = [cx, cy];
  const radiusRatio = clamp(tier.radiusRatio ?? 0.65, 0.36, 0.96);

  const terraceOuterRing = shrinkPolygon(baseOuterRing, radiusRatio);
  const wallThickness = Math.max(8, Math.round(13 * radiusRatio));
  const [minX, minY, maxX, maxY] = computeBBox(terraceOuterRing);
  const rx = (maxX - minX) * 0.5;
  const ry = (maxY - minY) * 0.5;

  // Terrace gates at south main grand stair approach + east/west/north cardinal approaches
  const gateAngles =
    radiusRatio >= 0.62
      ? [Math.PI * 0.5, 0, Math.PI, -Math.PI * 0.5]
      : [Math.PI * 0.5, -Math.PI * 0.15, -Math.PI * 0.85];
  const gateLabels = ['南阶梯门', '东台门', '西台门', '北观景门'];
  const gates: StreetWallGate[] = [];

  for (let i = 0; i < gateAngles.length; i += 1) {
    const a = gateAngles[i];
    const farPt: Vec2 = [cx + Math.cos(a) * 2000, cy + Math.sin(a) * 2000];
    const hit = intersectRayWithClosedPolygon(center, farPt, terraceOuterRing);
    if (!hit) continue;
    gates.push({
      id: `gate_${tier.id}_${i}`,
      name: `${tier.shortCode} ${gateLabels[i % gateLabels.length]}`,
      position: hit.point,
      angle: Math.round(hit.outwardAngle * 1000) / 1000,
      kind: 'gate',
    });
  }

  const wall: StreetWallRing = {
    outerRing: terraceOuterRing,
    gates,
    thickness: wallThickness,
  };

  // Proportional central plaza
  const plazaRadius = clamp(72 * radiusRatio, 38, 78);
  const plazaSides = 8;
  const plazaOpen: Vec2[] = [];
  for (let i = 0; i < plazaSides; i += 1) {
    const th = (i / plazaSides) * Math.PI * 2 + Math.PI / plazaSides;
    plazaOpen.push(
      roundPt(
        cx + Math.cos(th) * plazaRadius,
        cy + Math.sin(th) * plazaRadius * 0.88,
      ),
    );
  }
  const plazaPoly = makeClosedCwPolygon(plazaOpen);

  const streets: StreetSegment[] = [];
  const routes: RouteEntity[] = [];
  const settlements: SettlementEntity[] = [];
  const annotations: AnnotationEntity[] = [];
  let streetSeq = 1;

  const hubId = `street_hub_${tier.id}`;
  const hubName = `${title} · ${tier.label}`;
  settlements.push({
    id: hubId,
    name: hubName,
    kind: 'landmark',
    status: 'thriving',
    position: roundPt(cx, cy),
    realmId: null,
    importance: 4,
    summary: tier.description ?? `${tier.label}核心广场。`,
    source: 'generated',
  });

  // Plaza loop + terrace boulevard ring
  streets.push({
    id: `st_${tier.id}_${streetSeq++}`,
    kind: 'street',
    points: plazaPoly,
    width: Math.max(7.5, 10 * radiusRatio),
  });

  const ringFactor = radiusRatio >= 0.62 ? 0.6 : 0.72;
  const innerRingPts = shrinkPolygon(terraceOuterRing, ringFactor);
  streets.push({
    id: `st_${tier.id}_${streetSeq++}`,
    kind: 'street',
    points: innerRingPts,
    width: Math.max(7.5, 10 * radiusRatio),
  });

  // Radial arterials connecting terrace gates to central plaza
  const spokeAngles: number[] = [];
  for (let i = 0; i < gates.length; i += 1) {
    const g = gates[i];
    const ang = Math.atan2(g.position[1] - cy, g.position[0] - cx);
    spokeAngles.push(ang);
    const plazaHit = intersectRayWithClosedPolygon(center, g.position, plazaPoly);
    const startPt = roundPt(
      cx + (g.position[0] - cx) * 0.94,
      cy + (g.position[1] - cy) * 0.94,
    );
    const endPt = plazaHit ? plazaHit.point : center;
    const pts = buildCurvedPath(startPt, endPt, rng.range(-10, 10), width, height, 1);
    streets.push({
      id: `st_${tier.id}_${streetSeq++}`,
      kind: 'arterial',
      points: pts,
      width: Math.max(9.5, 13.5 * radiusRatio),
    });
    annotations.push({
      id: `gate_pin_${tier.id}_${i}`,
      kind: 'pin',
      text: g.name,
      position: [g.position[0], g.position[1]],
      source: 'generated',
    });
  }

  // Secondary cross-streets for spacious middle tiers
  spokeAngles.sort((a, b) => a - b);
  const allRays: number[] = [];
  for (let i = 0; i < spokeAngles.length; i += 1) {
    const a0 = spokeAngles[i];
    const a1 =
      i + 1 < spokeAngles.length ? spokeAngles[i + 1] : spokeAngles[0] + Math.PI * 2;
    allRays.push(a0);
    if (a1 - a0 > 1.0) {
      const midA = (a0 + a1) * 0.5;
      allRays.push(midA);
      const farPt: Vec2 = [cx + Math.cos(midA) * 2000, cy + Math.sin(midA) * 2000];
      const hitPlaza = intersectRayWithClosedPolygon(center, farPt, plazaPoly);
      const hitWall = intersectRayWithClosedPolygon(center, farPt, terraceOuterRing);
      if (hitPlaza && hitWall) {
        const outerPt = roundPt(
          cx + (hitWall.point[0] - cx) * 0.9,
          cy + (hitWall.point[1] - cy) * 0.9,
        );
        streets.push({
          id: `st_${tier.id}_${streetSeq++}`,
          kind: 'street',
          points: buildCurvedPath(hitPlaza.point, outerPt, rng.range(-6, 6), width, height, 1),
          width: Math.max(6, 7.5 * radiusRatio),
        });
      }
    }
  }

  // Pack terraced district blocks strictly inside terraceOuterRing
  const blocks: StreetBlockZone[] = [];
  const placed: PlacedFootprintRecord[] = [];
  let buildingSeq = 1;
  const maxBuildingsTotal = Math.max(32, Math.round(160 * radiusRatio * radiusRatio));

  const packConstraints: BuildingPackingConstraints = {
    streets,
    waterPolygons: [],
    wallOuterRing: terraceOuterRing,
    mustStayInsideWall: true,
    wallClearance: wallThickness + 8,
    placed,
    maxBuildingsTotal,
    nextBuildingSeq: () => buildingSeq++,
  };

  blocks.push({
    id: `blk_${tier.id}_plaza`,
    name: hubName,
    kind: 'plaza',
    polygon: plazaPoly,
    buildings: populateZoneBuildings(plazaPoly, 'plaza', 0, rng, packConstraints, 1),
  });

  const sortedRays = [...allRays].sort((a, b) => a - b);
  const sampleRingRay = (ring: readonly Vec2[], angle: number, scale: number): Vec2 => {
    const farPt: Vec2 = [cx + Math.cos(angle) * 2000, cy + Math.sin(angle) * 2000];
    const hit = intersectRayWithClosedPolygon(center, farPt, ring);
    if (!hit) {
      return roundPt(cx + Math.cos(angle) * rx * scale, cy + Math.sin(angle) * ry * scale);
    }
    return roundPt(cx + (hit.point[0] - cx) * scale, cy + (hit.point[1] - cy) * scale);
  };

  const isCitadel = tier.role === 'citadel' || radiusRatio < 0.58;
  for (let i = 0; i < sortedRays.length; i += 1) {
    const a0 = sortedRays[i];
    const a1 =
      i + 1 < sortedRays.length ? sortedRays[i + 1] : sortedRays[0] + Math.PI * 2;
    const span = a1 - a0;
    if (span < 0.25) continue;
    const midA = (a0 + a1) * 0.5;
    const padA = Math.min(0.06, span * 0.12);
    const r0 = a0 + padA;
    const r1 = a1 - padA;

    if (isCitadel) {
      const zonePoly = makeClosedCwPolygon([
        sampleRingRay(plazaPoly, r0, 1.12),
        sampleRingRay(terraceOuterRing, r0, 0.9),
        sampleRingRay(terraceOuterRing, midA, 0.91),
        sampleRingRay(terraceOuterRing, r1, 0.9),
        sampleRingRay(plazaPoly, r1, 1.12),
        sampleRingRay(plazaPoly, midA, 1.12),
      ]);
      const kind: StreetBlockKind = i === sortedRays.length - 1 ? 'park' : 'core';
      blocks.push({
        id: `blk_${tier.id}_sec_${i}`,
        name: kind === 'park' ? '王室御苑' : '圣台核心区',
        kind,
        polygon: zonePoly,
        buildings: populateZoneBuildings(
          zonePoly,
          kind,
          midA + Math.PI * 0.5,
          rng,
          packConstraints,
          10,
        ),
      });
    } else {
      const innerPoly = makeClosedCwPolygon([
        sampleRingRay(plazaPoly, r0, 1.12),
        sampleRingRay(terraceOuterRing, r0, ringFactor - 0.04),
        sampleRingRay(terraceOuterRing, midA, ringFactor - 0.03),
        sampleRingRay(terraceOuterRing, r1, ringFactor - 0.04),
        sampleRingRay(plazaPoly, r1, 1.12),
        sampleRingRay(plazaPoly, midA, 1.12),
      ]);
      const innerKind: StreetBlockKind = i % 3 === 0 ? 'core' : 'commercial';
      blocks.push({
        id: `blk_${tier.id}_inner_${i}`,
        name: innerKind === 'core' ? '行会大厅区' : '繁华商贸区',
        kind: innerKind,
        polygon: innerPoly,
        buildings: populateZoneBuildings(
          innerPoly,
          innerKind,
          midA + Math.PI * 0.5,
          rng,
          packConstraints,
          16,
        ),
      });

      const outerPoly = makeClosedCwPolygon([
        sampleRingRay(terraceOuterRing, r0, ringFactor + 0.04),
        sampleRingRay(terraceOuterRing, r0, 0.91),
        sampleRingRay(terraceOuterRing, midA, 0.92),
        sampleRingRay(terraceOuterRing, r1, 0.91),
        sampleRingRay(terraceOuterRing, r1, ringFactor + 0.04),
        sampleRingRay(terraceOuterRing, midA, ringFactor + 0.04),
      ]);
      const outerKind: StreetBlockKind = i % 2 === 0 ? 'workshop' : 'residential';
      blocks.push({
        id: `blk_${tier.id}_outer_${i}`,
        name: outerKind === 'workshop' ? '工坊与炼金区' : '中层宅邸区',
        kind: outerKind,
        polygon: outerPoly,
        buildings: populateZoneBuildings(
          outerPoly,
          outerKind,
          midA + Math.PI * 0.5,
          rng,
          packConstraints,
          20,
        ),
      });
    }
  }

  const groundTint =
    tier.zIndex >= 2 ? '#F1EDE2' : tier.zIndex === 1 ? '#ECE6D6' : '#E9E0CA';

  const tierMeta: StreetTierMeta = {
    layerId: tier.id,
    zIndex: tier.zIndex,
    label: tier.label,
    shortCode: tier.shortCode,
    stackMode: 'tiered_citadel',
    radiusRatio,
    terraceOuterRing: terraceOuterRing.map((p): Vec2 => [p[0], p[1]]),
    lowerTierShadowRing: lowerShadowRing.map((p): Vec2 => [p[0], p[1]]),
    ...(tier.role ? { role: tier.role } : {}),
  };

  return {
    tier,
    streetLayout: {
      settlementKind,
      style: 'walled_city',
      groundTint,
      wall,
      waterFeatures: [],
      streets,
      blocks,
      tierMeta,
      landmarks: [],
      verticalLinks: [],
    },
    settlements,
    routes,
    annotations,
    terraceRing: terraceOuterRing,
    plazaRadius,
  };
}

function buildStackedDeckUpperLayout(
  tier: CityTierSpec,
  settlementKind: SettlementKind,
  title: string,
  width: number,
  height: number,
  baseOuterRing: readonly Vec2[],
  lowerShadowRing: readonly Vec2[],
  rng: Prng,
): BuiltTierBundle {
  const cx = width * 0.5;
  const cy = height * 0.5;
  const center: Vec2 = [cx, cy];
  const radiusRatio = clamp(tier.radiusRatio ?? 0.96, 0.78, 1.0);
  const deckRing = shrinkPolygon(baseOuterRing, radiusRatio);
  const wallThickness = 12;

  const [minX, minY, maxX, maxY] = computeBBox(deckRing);
  const deckW = maxX - minX;
  const deckH = maxY - minY;

  // Cardinal sky-deck transit gates
  const gates: StreetWallGate[] = [];
  const cardinals: Array<[number, string, StreetWallGate['kind']]> = [
    [-Math.PI * 0.5, `${tier.shortCode} 北空港口`, 'gate'],
    [0, `${tier.shortCode} 东高架轨口`, 'rail_gate'],
    [Math.PI * 0.5, `${tier.shortCode} 南主悬桥`, 'gate'],
    [Math.PI, `${tier.shortCode} 西高架轨口`, 'rail_gate'],
  ];
  for (let i = 0; i < cardinals.length; i += 1) {
    const [ang, name, kind] = cardinals[i];
    const farPt: Vec2 = [cx + Math.cos(ang) * 2000, cy + Math.sin(ang) * 2000];
    const hit = intersectRayWithClosedPolygon(center, farPt, deckRing);
    if (!hit) continue;
    gates.push({
      id: `gate_${tier.id}_${i}`,
      name,
      position: hit.point,
      angle: Math.round(hit.outwardAngle * 1000) / 1000,
      kind,
    });
  }

  const wall: StreetWallRing = {
    outerRing: deckRing,
    gates,
    thickness: wallThickness,
  };

  const streets: StreetSegment[] = [];
  const routes: RouteEntity[] = [];
  const settlements: SettlementEntity[] = [];
  const annotations: AnnotationEntity[] = [];
  let streetSeq = 1;

  const hubId = `street_hub_${tier.id}`;
  const hubName = `${title} · ${tier.label}`;
  settlements.push({
    id: hubId,
    name: hubName,
    kind: 'landmark',
    status: 'thriving',
    position: roundPt(cx, cy),
    realmId: null,
    importance: 4,
    summary: tier.description ?? `${tier.label}中央甲板广场。`,
    source: 'generated',
  });

  // Crisp orthogonal megastructure boulevard axes + deck perimeter loop
  const plazaW = 148;
  const plazaH = 112;
  const plazaPoly = makeClosedCwPolygon([
    [cx - plazaW * 0.5, cy - plazaH * 0.5],
    [cx + plazaW * 0.5, cy - plazaH * 0.5],
    [cx + plazaW * 0.5, cy + plazaH * 0.5],
    [cx - plazaW * 0.5, cy + plazaH * 0.5],
  ]);

  streets.push({
    id: `st_${tier.id}_${streetSeq++}`,
    kind: 'street',
    points: plazaPoly,
    width: 10,
  });
  streets.push({
    id: `st_${tier.id}_${streetSeq++}`,
    kind: 'street',
    points: shrinkPolygon(deckRing, 0.78),
    width: 9.5,
  });

  // Main E-W & N-S grand deck boulevards
  const ewLeft = intersectRayWithClosedPolygon(center, [0, cy], deckRing);
  const ewRight = intersectRayWithClosedPolygon(center, [width, cy], deckRing);
  if (ewLeft && ewRight) {
    streets.push({
      id: `st_${tier.id}_${streetSeq++}`,
      kind: 'arterial',
      points: [
        roundPt(cx + (ewLeft.point[0] - cx) * 0.94, cy),
        roundPt(cx, cy),
        roundPt(cx + (ewRight.point[0] - cx) * 0.94, cy),
      ],
      width: 15,
    });
  }
  const nsTop = intersectRayWithClosedPolygon(center, [cx, 0], deckRing);
  const nsBot = intersectRayWithClosedPolygon(center, [cx, height], deckRing);
  if (nsTop && nsBot) {
    streets.push({
      id: `st_${tier.id}_${streetSeq++}`,
      kind: 'arterial',
      points: [
        roundPt(cx, cy + (nsTop.point[1] - cy) * 0.94),
        roundPt(cx, cy),
        roundPt(cx, cy + (nsBot.point[1] - cy) * 0.94),
      ],
      width: 14,
    });
  }

  // Secondary orthogonal deck avenues
  for (const xOff of [-deckW * 0.24, deckW * 0.24]) {
    const x = cx + xOff;
    streets.push({
      id: `st_${tier.id}_${streetSeq++}`,
      kind: 'street',
      points: [roundPt(x, cy - deckH * 0.34), roundPt(x, cy + deckH * 0.34)],
      width: 8.5,
    });
  }
  for (const yOff of [-deckH * 0.24, deckH * 0.24]) {
    const y = cy + yOff;
    streets.push({
      id: `st_${tier.id}_${streetSeq++}`,
      kind: 'street',
      points: [roundPt(cx - deckW * 0.34, y), roundPt(cx + deckW * 0.34, y)],
      width: 8.5,
    });
  }

  // Orthogonal megastructure district blocks inside deckRing
  const blocks: StreetBlockZone[] = [];
  const placed: PlacedFootprintRecord[] = [];
  let buildingSeq = 1;
  const packConstraints: BuildingPackingConstraints = {
    streets,
    waterPolygons: [],
    wallOuterRing: deckRing,
    mustStayInsideWall: true,
    wallClearance: wallThickness + 10,
    placed,
    maxBuildingsTotal: 170,
    nextBuildingSeq: () => buildingSeq++,
  };

  blocks.push({
    id: `blk_${tier.id}_plaza`,
    name: hubName,
    kind: 'plaza',
    polygon: plazaPoly,
    buildings: populateZoneBuildings(plazaPoly, 'plaza', 0, rng, packConstraints, 1),
  });

  const quadSpecs: Array<{
    id: string;
    x0: number;
    y0: number;
    x1: number;
    y1: number;
    kind: StreetBlockKind;
    name: string;
  }> = [
    {
      id: 'nw_in',
      x0: cx - deckW * 0.22,
      y0: cy - deckH * 0.22,
      x1: cx - 82,
      y1: cy - 64,
      kind: 'core',
      name: '议会行政区',
    },
    {
      id: 'ne_in',
      x0: cx + 82,
      y0: cy - deckH * 0.22,
      x1: cx + deckW * 0.22,
      y1: cy - 64,
      kind: 'commercial',
      name: '上城商贸区',
    },
    {
      id: 'sw_in',
      x0: cx - deckW * 0.22,
      y0: cy + 64,
      x1: cx - 82,
      y1: cy + deckH * 0.22,
      kind: 'commercial',
      name: '云端广场街区',
    },
    {
      id: 'se_in',
      x0: cx + 82,
      y0: cy + 64,
      x1: cx + deckW * 0.22,
      y1: cy + deckH * 0.22,
      kind: 'core',
      name: '学院与公署区',
    },
    {
      id: 'w_out',
      x0: cx - deckW * 0.41,
      y0: cy - deckH * 0.22,
      x1: cx - deckW * 0.26,
      y1: cy + deckH * 0.22,
      kind: 'workshop',
      name: '西翼机枢区',
    },
    {
      id: 'e_out',
      x0: cx + deckW * 0.26,
      y0: cy - deckH * 0.22,
      x1: cx + deckW * 0.41,
      y1: cy + deckH * 0.22,
      kind: 'residential',
      name: '东翼公馆区',
    },
    {
      id: 'n_out',
      x0: cx - deckW * 0.22,
      y0: cy - deckH * 0.41,
      x1: cx + deckW * 0.22,
      y1: cy - deckH * 0.26,
      kind: 'residential',
      name: '北台宅邸区',
    },
    {
      id: 's_out',
      x0: cx - deckW * 0.22,
      y0: cy + deckH * 0.26,
      x1: cx + deckW * 0.22,
      y1: cy + deckH * 0.41,
      kind: 'commercial',
      name: '南翼空港商区',
    },
  ];

  for (const qs of quadSpecs) {
    const poly = makeClosedCwPolygon([
      [qs.x0, qs.y0],
      [qs.x1, qs.y0],
      [qs.x1, qs.y1],
      [qs.x0, qs.y1],
    ]);
    blocks.push({
      id: `blk_${tier.id}_${qs.id}`,
      name: qs.name,
      kind: qs.kind,
      polygon: poly,
      buildings: populateZoneBuildings(poly, qs.kind, 0, rng, packConstraints, 22),
    });
  }

  for (let i = 0; i < gates.length; i += 1) {
    annotations.push({
      id: `gate_pin_${tier.id}_${i}`,
      kind: 'pin',
      text: gates[i].name,
      position: [gates[i].position[0], gates[i].position[1]],
      source: 'generated',
    });
  }

  const tierMeta: StreetTierMeta = {
    layerId: tier.id,
    zIndex: tier.zIndex,
    label: tier.label,
    shortCode: tier.shortCode,
    stackMode: 'stacked_decks',
    radiusRatio,
    terraceOuterRing: deckRing.map((p): Vec2 => [p[0], p[1]]),
    lowerTierShadowRing: lowerShadowRing.map((p): Vec2 => [p[0], p[1]]),
    ...(tier.role ? { role: tier.role } : {}),
  };

  return {
    tier,
    streetLayout: {
      settlementKind,
      style: 'walled_city',
      groundTint: '#ECEAE3',
      wall,
      waterFeatures: [],
      streets,
      blocks,
      tierMeta,
      landmarks: [],
      verticalLinks: [],
    },
    settlements,
    routes,
    annotations,
    terraceRing: deckRing,
    plazaRadius: 78,
  };
}

function buildUnderworldTierLayout(
  tier: CityTierSpec,
  stackMode: CityStackMode,
  settlementKind: SettlementKind,
  title: string,
  width: number,
  height: number,
  baseOuterRing: readonly Vec2[],
  rng: Prng,
): BuiltTierBundle {
  const cx = width * 0.5;
  const cy = height * 0.5;
  const radiusRatio = clamp(tier.radiusRatio ?? 0.86, 0.55, 0.94);
  const cavernRing = shrinkPolygon(baseOuterRing, radiusRatio);

  // Dark underground sewer canal winding across the undercity
  const canalRaw: Vec2[] = [
    roundPt(width * 0.14, height * 0.72),
    roundPt(width * 0.34, height * 0.62 + rng.range(-25, 25)),
    roundPt(width * 0.52, height * 0.66 + rng.range(-20, 20)),
    roundPt(width * 0.72, height * 0.56 + rng.range(-25, 25)),
    roundPt(width * 0.88, height * 0.64),
  ];
  const canalCenterline = chaikinSmoothOpen(canalRaw, 2, width, height).map((p) =>
    roundPt(p[0], p[1]),
  );
  const canalPoly = buildRibbonPolygon(canalCenterline, 18, width, height);
  const waterFeatures: StreetWaterFeature[] =
    canalPoly.length >= 4
      ? [
          {
            id: `water_${tier.id}_canal`,
            kind: 'canal',
            polygon: canalPoly,
            centerline: canalCenterline,
            bridges: [],
          },
        ]
      : [];

  const streets: StreetSegment[] = [];
  const routes: RouteEntity[] = [];
  const settlements: SettlementEntity[] = [];
  const annotations: AnnotationEntity[] = [];
  let streetSeq = 1;

  const hubId = `street_hub_${tier.id}`;
  const hubName = `${title} · ${tier.label}`;
  settlements.push({
    id: hubId,
    name: hubName,
    kind: 'landmark',
    status: 'thriving',
    position: roundPt(cx, cy),
    realmId: null,
    importance: 3,
    summary: tier.description ?? '幽暗潮湿的地下暗渠枢纽与秘道交汇厅。',
    source: 'generated',
  });

  // Central vaulted cavern ring + subterranean tunnels
  const vaultPoly = makeClosedCwPolygon(
    createRegularPolygonOpen(cx, cy, 66, 56, 8, Math.PI / 8),
  );
  const innerTunnelLoop = shrinkPolygon(cavernRing, 0.56);

  streets.push({
    id: `st_${tier.id}_${streetSeq++}`,
    kind: 'street',
    points: vaultPoly,
    width: 9,
  });
  streets.push({
    id: `st_${tier.id}_${streetSeq++}`,
    kind: 'alley',
    points: innerTunnelLoop,
    width: 7.5,
  });

  const tunnelCount = 6;
  for (let i = 0; i < tunnelCount; i += 1) {
    const th = (i / tunnelCount) * Math.PI * 2 + 0.22;
    const farPt: Vec2 = [cx + Math.cos(th) * 2000, cy + Math.sin(th) * 2000];
    const hit = intersectRayWithClosedPolygon([cx, cy], farPt, cavernRing);
    if (!hit) continue;
    const endPt = roundPt(
      cx + (hit.point[0] - cx) * 0.88,
      cy + (hit.point[1] - cy) * 0.88,
    );
    const pts = buildCurvedPath([cx, cy], endPt, rng.range(-18, 18), width, height, 1);
    streets.push({
      id: `st_${tier.id}_${streetSeq++}`,
      kind: i % 2 === 0 ? 'street' : 'alley',
      points: pts,
      width: i % 2 === 0 ? 9 : 6,
    });
  }

  for (const wf of waterFeatures) {
    if (wf.centerline) {
      wf.bridges = findBridgesForWater(wf.centerline, streets, 30);
    }
  }

  const blocks: StreetBlockZone[] = [];
  const placed: PlacedFootprintRecord[] = [];
  let buildingSeq = 1;
  const packConstraints: BuildingPackingConstraints = {
    streets,
    waterPolygons: waterFeatures.map((w) => w.polygon),
    wallOuterRing: cavernRing,
    mustStayInsideWall: true,
    wallClearance: 18,
    placed,
    maxBuildingsTotal: 75,
    nextBuildingSeq: () => buildingSeq++,
  };

  blocks.push({
    id: `blk_${tier.id}_vault`,
    name: '地下暗厅中枢',
    kind: 'plaza',
    polygon: vaultPoly,
    buildings: [],
  });

  for (let i = 0; i < tunnelCount; i += 1) {
    const a0 = (i / tunnelCount) * Math.PI * 2 + 0.3;
    const a1 = ((i + 1) / tunnelCount) * Math.PI * 2 + 0.14;
    const midA = (a0 + a1) * 0.5;
    const far0: Vec2 = [cx + Math.cos(a0) * 2000, cy + Math.sin(a0) * 2000];
    const far1: Vec2 = [cx + Math.cos(a1) * 2000, cy + Math.sin(a1) * 2000];
    const farM: Vec2 = [cx + Math.cos(midA) * 2000, cy + Math.sin(midA) * 2000];
    const h0 = intersectRayWithClosedPolygon([cx, cy], far0, cavernRing);
    const h1 = intersectRayWithClosedPolygon([cx, cy], far1, cavernRing);
    const hM = intersectRayWithClosedPolygon([cx, cy], farM, cavernRing);
    if (!h0 || !h1 || !hM) continue;

    const poly = makeClosedCwPolygon([
      roundPt(cx + (h0.point[0] - cx) * 0.28, cy + (h0.point[1] - cy) * 0.28),
      roundPt(cx + (h0.point[0] - cx) * 0.84, cy + (h0.point[1] - cy) * 0.84),
      roundPt(cx + (hM.point[0] - cx) * 0.86, cy + (hM.point[1] - cy) * 0.86),
      roundPt(cx + (h1.point[0] - cx) * 0.84, cy + (h1.point[1] - cy) * 0.84),
      roundPt(cx + (h1.point[0] - cx) * 0.28, cy + (h1.point[1] - cy) * 0.28),
    ]);
    const bldgs = populateZoneBuildings(
      poly,
      'workshop',
      midA + Math.PI * 0.5,
      rng,
      packConstraints,
      11,
    ).map((b) => ({ ...b, roofColor: '#434652' }));
    blocks.push({
      id: `blk_${tier.id}_chamber_${i}`,
      name: i % 2 === 0 ? '暗渠货窖' : '地下石窟区',
      kind: 'workshop',
      polygon: poly,
      buildings: bldgs,
    });
  }

  const tierMeta: StreetTierMeta = {
    layerId: tier.id,
    zIndex: tier.zIndex,
    label: tier.label,
    shortCode: tier.shortCode,
    stackMode,
    radiusRatio,
    terraceOuterRing: cavernRing.map((p): Vec2 => [p[0], p[1]]),
    lowerTierShadowRing: baseOuterRing.map((p): Vec2 => [p[0], p[1]]),
    role: 'underworld',
  };

  return {
    tier,
    streetLayout: {
      settlementKind,
      style: 'rural_village',
      groundTint: '#2A2D36',
      // STRICTLY NO WALL for subterranean undercity!
      waterFeatures,
      streets,
      blocks,
      tierMeta,
      landmarks: [],
      verticalLinks: [],
    },
    settlements,
    routes,
    annotations,
    terraceRing: cavernRing,
    plazaRadius: 64,
  };
}

/* -------------------------------------------------------------------------- */
/* 10. Adjacent-Tier Aligned Vertical Links & VerticalPortals                 */
/* -------------------------------------------------------------------------- */

function mapLinkKindToPortalKind(kind: StreetVerticalLinkKind): VerticalPortalKind {
  switch (kind) {
    case 'elevator':
      return 'elevator';
    case 'portal':
      return 'portal';
    case 'stairway':
    case 'ramp':
      return 'stairs';
  }
}

function linkKindLabelZh(kind: StreetVerticalLinkKind): string {
  switch (kind) {
    case 'stairway':
      return '宏伟石阶';
    case 'elevator':
      return '机械升降梯';
    case 'ramp':
      return '车马坡道';
    case 'portal':
      return '传送法阵';
  }
}

function computeAlignedVerticalLinks(
  orderedBundles: readonly BuiltTierBundle[],
  stackMode: CityStackMode,
  blueprint: CityBlueprintSpec,
  width: number,
  height: number,
): VerticalPortal[] {
  const portals: VerticalPortal[] = [];
  const cx = width * 0.5;
  const cy = height * 0.5;
  const center: Vec2 = [cx, cy];

  const hasMagicFacility = blueprint.landmarks.some(
    (l) =>
      l.category === 'academy' ||
      l.category === 'alchemy_guild' ||
      l.category === 'cathedral',
  );

  for (let p = 0; p < orderedBundles.length - 1; p += 1) {
    const lower = orderedBundles[p];
    const upper = orderedBundles[p + 1];

    // Pick smaller ring so every vertical link sits strictly inside BOTH layers!
    const lowerArea = polygonArea(stripClosingDuplicate(lower.terraceRing));
    const upperArea = polygonArea(stripClosingDuplicate(upper.terraceRing));
    const safeRing = upperArea <= lowerArea ? upper.terraceRing : lower.terraceRing;

    const isUnderworldLink = lower.tier.zIndex < 0;
    const isTopCitadel =
      stackMode === 'tiered_citadel' &&
      upper.tier.zIndex === orderedBundles[orderedBundles.length - 1].tier.zIndex &&
      (upper.tier.radiusRatio ?? 1) < 0.6;

    // 2-4 aligned links per adjacent pair
    const linkCount =
      stackMode === 'stacked_decks'
        ? 3
        : isUnderworldLink
          ? 2
          : isTopCitadel
            ? 2
            : 3;

    // Stagger angle phase per pair so intermediate floors (e.g. 2F) show distinct up/down links
    const baseAngles =
      linkCount === 3
        ? p % 2 === 0
          ? [Math.PI * 0.5, -Math.PI * 0.14, -Math.PI * 0.86]
          : [Math.PI * 0.28, Math.PI * 0.72, -Math.PI * 0.5]
        : p % 2 === 0
          ? [Math.PI * 0.5, -Math.PI * 0.35]
          : [Math.PI * 0.65, -Math.PI * 0.2];

    const lowerWater = lower.streetLayout.waterFeatures.map((w) => w.polygon);
    const upperWater = upper.streetLayout.waterFeatures.map((w) => w.polygon);
    const existingPositions: Vec2[] = [
      ...(lower.streetLayout.verticalLinks ?? []).map((v) => v.position),
      ...(upper.streetLayout.verticalLinks ?? []).map((v) => v.position),
    ];

    for (let k = 0; k < linkCount; k += 1) {
      const baseAngle = baseAngles[k % baseAngles.length];
      let chosenPos: Vec2 | null = null;

      // Try rays near baseAngle at safe inward fraction inside safeRing
      const angleOffsets = [0, 0.14, -0.14, 0.28, -0.28, 0.45, -0.45, Math.PI * 0.5];
      for (const dAng of angleOffsets) {
        if (chosenPos) break;
        const ang = baseAngle + dAng;
        const farPt: Vec2 = [cx + Math.cos(ang) * 2000, cy + Math.sin(ang) * 2000];
        const hit = intersectRayWithClosedPolygon(center, farPt, safeRing);
        if (!hit) continue;

        for (const frac of [0.74, 0.66, 0.8, 0.56]) {
          const cand = roundPt(
            cx + (hit.point[0] - cx) * frac,
            cy + (hit.point[1] - cy) * frac,
          );
          if (!pointInPolygon(cand, lower.terraceRing)) continue;
          if (!pointInPolygon(cand, upper.terraceRing)) continue;
          if (minDistanceToClosedRing(cand, safeRing) < 22) continue;
          if (dist(cand, center) < Math.max(lower.plazaRadius, upper.plazaRadius) + 22) {
            continue;
          }
          if (lowerWater.some((wp) => pointInPolygon(cand, wp))) continue;
          if (upperWater.some((wp) => pointInPolygon(cand, wp))) continue;
          if (existingPositions.some((ep) => dist(cand, ep) < 52)) continue;
          chosenPos = cand;
          break;
        }
      }

      if (!chosenPos) {
        const farPt: Vec2 = [cx + Math.cos(baseAngle) * 2000, cy + Math.sin(baseAngle) * 2000];
        const hit = intersectRayWithClosedPolygon(center, farPt, safeRing);
        chosenPos = hit
          ? roundPt(cx + (hit.point[0] - cx) * 0.68, cy + (hit.point[1] - cy) * 0.68)
          : roundPt(cx + Math.cos(baseAngle) * 140, cy + Math.sin(baseAngle) * 110);
      }

      existingPositions.push(chosenPos);

      let linkKind: StreetVerticalLinkKind;
      if (stackMode === 'stacked_decks') {
        linkKind = k === linkCount - 1 ? 'ramp' : 'elevator';
      } else if (isUnderworldLink) {
        linkKind = k === 0 ? 'stairway' : 'elevator';
      } else if (isTopCitadel && k === linkCount - 1 && hasMagicFacility) {
        linkKind = 'portal';
      } else {
        linkKind = k === 1 ? 'ramp' : 'stairway';
      }

      const kindZh = linkKindLabelZh(linkKind);

      if (!lower.streetLayout.verticalLinks) lower.streetLayout.verticalLinks = [];
      if (!upper.streetLayout.verticalLinks) upper.streetLayout.verticalLinks = [];

      lower.streetLayout.verticalLinks.push({
        id: `vl_${p}_${k}_up`,
        kind: linkKind,
        label: `▲ 往${upper.tier.shortCode} ${kindZh}`,
        position: [chosenPos[0], chosenPos[1]],
        fromLayerId: lower.tier.id,
        toLayerId: upper.tier.id,
        direction: 'up',
      });
      upper.streetLayout.verticalLinks.push({
        id: `vl_${p}_${k}_down`,
        kind: linkKind,
        label: `▼ 往${lower.tier.shortCode} ${kindZh}`,
        position: [chosenPos[0], chosenPos[1]],
        fromLayerId: upper.tier.id,
        toLayerId: lower.tier.id,
        direction: 'down',
      });

      portals.push({
        id: `vp_${p}_${k}`,
        label: `${lower.tier.shortCode} ⇄ ${upper.tier.shortCode} · ${kindZh}`,
        fromZLayerId: lower.tier.id,
        toZLayerId: upper.tier.id,
        position: [chosenPos[0], chosenPos[1]],
        kind: mapLinkKindToPortalKind(linkKind),
      });

      // Ensure a clean short access street touches the landing if far from roads
      for (const bundle of [lower, upper]) {
        let minRoadD = Infinity;
        for (const st of bundle.streetLayout.streets) {
          minRoadD = Math.min(minRoadD, distanceToPolyline(chosenPos, st.points));
        }
        if (minRoadD > 30) {
          const towardCenter = roundPt(
            chosenPos[0] + (cx - chosenPos[0]) * 0.28,
            chosenPos[1] + (cy - chosenPos[1]) * 0.28,
          );
          bundle.streetLayout.streets.push({
            id: `st_vl_${bundle.tier.id}_${p}_${k}`,
            kind: 'street',
            points: [chosenPos, towardCenter],
            width: 7,
          });
        }
      }
    }
  }

  return portals;
}

/* -------------------------------------------------------------------------- */
/* 11. Plugin Entry Point                                                     */
/* -------------------------------------------------------------------------- */

export function generateSettlementStreetMap(
  ctx: MapGeneratorContext,
): MapDocumentV1 {
  const hasBlueprint = ctx.cityBlueprint !== undefined;
  const rawTitle = ctx.title?.trim() || ctx.cityBlueprint?.title?.trim() || '城镇街道详图';
  const normalizedBlueprint: CityBlueprintSpec | undefined = hasBlueprint
    ? normalizeCityBlueprintSpec(ctx.cityBlueprint, {
        title: rawTitle,
        settlementKind: ctx.settlementKind,
      })
    : undefined;

  const settlementKind: SettlementKind =
    ctx.settlementKind ?? normalizedBlueprint?.settlementKind ?? 'city';
  const scaleKind: MapScaleKind = ctx.scaleKind ?? 'settlement';
  const width = Math.max(
    400,
    Math.round(ctx.childBounds?.width ?? DEFAULT_COORDINATE_WIDTH),
  );
  const height = Math.max(
    300,
    Math.round(ctx.childBounds?.height ?? DEFAULT_COORDINATE_HEIGHT),
  );
  const title = rawTitle;

  // Clean flat land base (0 realms, 0 world settlements, 0 world oceans/mountains)
  const doc = generateDocument(
    ctx.seed,
    {
      template: 'single-continent',
      cellCount: 240,
      seaLevel: 0,
      roughness: 0.04,
      moisture: 0.42,
      realmCount: 0,
      settlementDensity: 0,
      ...ctx.params,
    },
    {
      title,
      themeId: ctx.themeId ?? (ctx.backdrop ? 'tracing-overlay' : 'parchment-fantasy'),
    },
  );

  // Apply meter-level physical scale (`units: 'm'`)
  const metersPerUnit = Math.max(
    0.01,
    ctx.metersPerUnit ?? getSettlementMetersPerUnit(settlementKind, scaleKind),
  );
  doc.scaleKind = scaleKind;
  doc.coordinateSystem.width = width;
  doc.coordinateSystem.height = height;
  doc.coordinateSystem.scale = {
    units: 'm',
    unitsPerLogicalUnit: metersPerUnit,
  };
  doc.view.viewport = {
    center: [width * 0.5, height * 0.5],
    zoom: 1,
  };

  if (ctx.backdrop !== undefined) {
    doc.view.backdrop = ctx.backdrop ? deepClone(ctx.backdrop) : null;
  }

  const anchors = ctx.boundaryAnchors ?? [];
  const rng = createPrng(ctx.seed).fork('street-layout').fork(settlementKind);
  const style = resolveStreetStyle(settlementKind);

  const placeBaseTitle =
    title.replace(/(?:街道详图|街道图|内部详图|详图)$/, '').trim() || title;

  const extUsed = new Set<string>(doc.extensionsUsed);
  const isMultiTier =
    normalizedBlueprint !== undefined &&
    normalizedBlueprint.stackMode !== 'single' &&
    normalizedBlueprint.tiers.length >= 2;

  if (!isMultiTier) {
    // Single-tier mode (100% compatible with Phase 5 + optional blueprint landmarks & named streets)
    const isBuildingScale = scaleKind === 'manor' || scaleKind === 'interior';
    doc.zLayers = isBuildingScale
      ? createDefaultBuildingZLayers()
      : createDefaultWorldZLayers();
    doc.view.activeZLayerId = isBuildingScale ? 'floor-1f' : 'surface';

    const built =
      style === 'walled_city'
        ? buildWalledCityLayout(settlementKind, placeBaseTitle, width, height, anchors, rng)
        : style === 'port_city'
          ? buildPortCityLayout(settlementKind, placeBaseTitle, width, height, anchors, rng)
          : buildRuralVillageLayout(settlementKind, placeBaseTitle, width, height, anchors, rng);

    if (normalizedBlueprint) {
      const singleTier = normalizedBlueprint.tiers[0];
      built.streetLayout.tierMeta = {
        layerId: singleTier.id,
        zIndex: singleTier.zIndex,
        label: singleTier.label,
        shortCode: singleTier.shortCode,
        stackMode: 'single',
        radiusRatio: 1.0,
        ...(built.streetLayout.wall?.outerRing
          ? { terraceOuterRing: deepClone(built.streetLayout.wall.outerRing) }
          : {}),
        ...(singleTier.role ? { role: singleTier.role } : {}),
      };

      const lmRng = createPrng(ctx.seed).fork('city-landmarks').fork(singleTier.id);
      built.streetLayout.landmarks = placeTierLandmarksAndPruneBlocks(
        singleTier,
        normalizedBlueprint.landmarks,
        built.streetLayout,
        built.settlements,
        built.routes,
        width,
        height,
        lmRng,
        built.streetLayout.wall?.outerRing,
        [],
        1.0,
      );
      bindNamedStreetsToLayout(
        normalizedBlueprint.namedStreets,
        built.streetLayout,
        built.streetLayout.wall?.outerRing,
        width,
        height,
        lmRng,
      );

      doc.extensions[CITY_BLUEPRINT_EXTENSION_KEY] =
        deepClone(normalizedBlueprint) as unknown as Record<string, unknown>;
      extUsed.add(CITY_BLUEPRINT_EXTENSION_KEY);

      const layoutsByLayer: Record<string, StreetLayoutScene> = {
        [doc.view.activeZLayerId]: deepClone(built.streetLayout),
      };
      doc.extensions[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY] =
        layoutsByLayer as unknown as Record<string, unknown>;
      extUsed.add(STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY);
    }

    doc.layers = {
      regions: [],
      realms: [],
      settlements: built.settlements,
      routes: built.routes,
      annotations: built.annotations,
    };

    doc.extensions[STREET_LAYOUT_EXTENSION_KEY] =
      deepClone(built.streetLayout) as unknown as Record<string, unknown>;
    extUsed.add(STREET_LAYOUT_EXTENSION_KEY);
  } else {
    // Multi-tier vertical city mode (`tiered_citadel` or `stacked_decks`)
    const blueprint = normalizedBlueprint;
    const sortedTiers = [...blueprint.tiers].sort((a, b) => a.zIndex - b.zIndex);
    const surfaceTiers = sortedTiers.filter((t) => t.zIndex >= 0);
    const mainTier = surfaceTiers[0] ?? sortedTiers[0];
    const groundSettlementKind: SettlementKind =
      settlementKind === 'village' || settlementKind === 'town'
        ? 'city'
        : settlementKind;

    // 1. Build ground tier (`mainTier`) with full external boundaryAnchors
    const groundBuilt = buildWalledCityLayout(
      groundSettlementKind === 'port' ? 'city' : groundSettlementKind,
      placeBaseTitle,
      width,
      height,
      anchors,
      rng,
    );
    const baseOuterRing: Vec2[] =
      groundBuilt.streetLayout.wall?.outerRing ??
      makeClosedCwPolygon(
        createRegularPolygonOpen(
          width * 0.5,
          height * 0.5,
          width * 0.34,
          height * 0.37,
          12,
          0,
        ),
      );

    const groundRadiusRatio =
      blueprint.stackMode === 'stacked_decks'
        ? clamp(mainTier.radiusRatio ?? 0.96, 0.85, 1.0)
        : 1.0;
    if (blueprint.stackMode === 'stacked_decks') {
      groundBuilt.streetLayout.groundTint = '#D8D5CE';
    }
    groundBuilt.streetLayout.tierMeta = {
      layerId: mainTier.id,
      zIndex: mainTier.zIndex,
      label: mainTier.label,
      shortCode: mainTier.shortCode,
      stackMode: blueprint.stackMode,
      radiusRatio: groundRadiusRatio,
      terraceOuterRing: deepClone(baseOuterRing),
      ...(mainTier.role ? { role: mainTier.role } : {}),
    };
    groundBuilt.streetLayout.landmarks = [];
    groundBuilt.streetLayout.verticalLinks = [];

    const bundleByTierId = new Map<string, BuiltTierBundle>();
    bundleByTierId.set(mainTier.id, {
      tier: mainTier,
      streetLayout: groundBuilt.streetLayout,
      settlements: groundBuilt.settlements,
      routes: groundBuilt.routes,
      annotations: groundBuilt.annotations,
      terraceRing: baseOuterRing,
      plazaRadius: groundSettlementKind === 'capital' ? 82 : 70,
    });

    // 2. Build upper tiers ascending (zIndex > mainTier.zIndex)
    let prevRing: Vec2[] = baseOuterRing;
    const upperTiers = sortedTiers.filter((t) => t.zIndex > mainTier.zIndex);
    for (let u = 0; u < upperTiers.length; u += 1) {
      const tier = upperTiers[u];
      const tierWithRatio: CityTierSpec = {
        ...tier,
        radiusRatio:
          tier.radiusRatio ??
          computeDefaultTierRadiusRatio(
            blueprint.stackMode,
            tier.zIndex,
            surfaceTiers.length,
          ),
      };
      const tierRng = createPrng(ctx.seed).fork('tier').fork(tier.id);
      const upperBundle =
        blueprint.stackMode === 'stacked_decks'
          ? buildStackedDeckUpperLayout(
              tierWithRatio,
              groundSettlementKind,
              placeBaseTitle,
              width,
              height,
              baseOuterRing,
              prevRing,
              tierRng,
            )
          : buildElevatedTerraceLayout(
              tierWithRatio,
              groundSettlementKind,
              placeBaseTitle,
              width,
              height,
              baseOuterRing,
              prevRing,
              tierRng,
            );
      bundleByTierId.set(tier.id, upperBundle);
      prevRing = upperBundle.terraceRing;
    }

    // 3. Build underground tiers (zIndex < mainTier.zIndex, e.g. B1)
    const underTiers = sortedTiers.filter((t) => t.zIndex < mainTier.zIndex);
    for (const tier of underTiers) {
      const tierRng = createPrng(ctx.seed).fork('underworld').fork(tier.id);
      const underBundle = buildUnderworldTierLayout(
        tier,
        blueprint.stackMode,
        groundSettlementKind,
        placeBaseTitle,
        width,
        height,
        baseOuterRing,
        tierRng,
      );
      bundleByTierId.set(tier.id, underBundle);
    }

    const orderedBundlesAsc = sortedTiers
      .map((t) => bundleByTierId.get(t.id))
      .filter((b): b is BuiltTierBundle => b !== undefined);

    // 4. Generate precisely aligned verticalLinks across every adjacent tier pair
    const verticalPortals = computeAlignedVerticalLinks(
      orderedBundlesAsc,
      blueprint.stackMode,
      blueprint,
      width,
      height,
    );

    // 5. Place composite RPG landmarks (pruning overlapping houses) & bind named streets per tier
    for (const bundle of orderedBundlesAsc) {
      const tierLandmarks = blueprint.landmarks.filter(
        (lm) => lm.tierId === bundle.tier.id,
      );
      const tierNamedStreets = blueprint.namedStreets.filter(
        (ns) => ns.tierId === bundle.tier.id,
      );
      const lmRng = createPrng(ctx.seed).fork('city-landmarks').fork(bundle.tier.id);

      bundle.streetLayout.landmarks = placeTierLandmarksAndPruneBlocks(
        bundle.tier,
        tierLandmarks,
        bundle.streetLayout,
        bundle.settlements,
        bundle.routes,
        width,
        height,
        lmRng,
        bundle.terraceRing,
        bundle.streetLayout.verticalLinks ?? [],
        bundle.streetLayout.tierMeta?.radiusRatio ?? 1.0,
      );

      bindNamedStreetsToLayout(
        tierNamedStreets,
        bundle.streetLayout,
        bundle.terraceRing,
        width,
        height,
        lmRng,
      );
    }

    // 6. Populate doc.zLayers (highest zIndex -> lowest zIndex), doc.verticalPortals,
    //    mirror mainTier into doc.layers & wms.streetLayout, and store wms.streetLayoutsByLayer
    const zLayersDesc: ZLayer[] = [...orderedBundlesAsc]
      .sort((a, b) => b.tier.zIndex - a.tier.zIndex)
      .map((bundle) => ({
        id: bundle.tier.id,
        kind: 'floor',
        zIndex: bundle.tier.zIndex,
        label: bundle.tier.label,
        enabled: true,
        settlements: deepClone(bundle.settlements),
        routes: deepClone(bundle.routes),
        annotations: deepClone(bundle.annotations),
        extensions: {
          'wms.tierMeta': {
            shortCode: bundle.tier.shortCode,
            stackMode: blueprint.stackMode,
            radiusRatio: bundle.streetLayout.tierMeta?.radiusRatio ?? 1.0,
            ...(bundle.tier.role ? { role: bundle.tier.role } : {}),
          },
        },
      }));

    doc.zLayers = zLayersDesc;
    doc.verticalPortals = verticalPortals;
    doc.view.activeZLayerId = mainTier.id;

    const mainBundle = bundleByTierId.get(mainTier.id) ?? orderedBundlesAsc[0];
    doc.layers = {
      regions: [],
      realms: [],
      settlements: deepClone(mainBundle.settlements),
      routes: deepClone(mainBundle.routes),
      annotations: deepClone(mainBundle.annotations),
    };

    const layoutsByLayer: Record<string, StreetLayoutScene> = {};
    for (const bundle of orderedBundlesAsc) {
      layoutsByLayer[bundle.tier.id] = deepClone(bundle.streetLayout);
    }

    doc.extensions[STREET_LAYOUT_EXTENSION_KEY] =
      deepClone(mainBundle.streetLayout) as unknown as Record<string, unknown>;
    doc.extensions[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY] =
      layoutsByLayer as unknown as Record<string, unknown>;
    doc.extensions[CITY_BLUEPRINT_EXTENSION_KEY] =
      deepClone(blueprint) as unknown as Record<string, unknown>;

    extUsed.add(STREET_LAYOUT_EXTENSION_KEY);
    extUsed.add(STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY);
    extUsed.add(CITY_BLUEPRINT_EXTENSION_KEY);
  }

  // Attach atlas metadata if invoked inside Atlas Tree
  const hasAtlasMeta =
    ctx.atlasId !== undefined ||
    ctx.nodeId !== undefined ||
    ctx.worldKey !== undefined ||
    ctx.parentNodeId !== undefined ||
    ctx.parentAnchorRef !== undefined ||
    anchors.length > 0;
  if (hasAtlasMeta) {
    const atlasExt: Record<string, unknown> = {
      ...(doc.extensions['wms.atlas'] ?? {}),
    };
    if (ctx.atlasId !== undefined) atlasExt.atlasId = ctx.atlasId;
    if (ctx.nodeId !== undefined) atlasExt.nodeId = ctx.nodeId;
    if (ctx.worldKey !== undefined) atlasExt.worldKey = ctx.worldKey;
    if (ctx.parentNodeId !== undefined) atlasExt.parentNodeId = ctx.parentNodeId;
    if (ctx.parentAnchorRef !== undefined) {
      atlasExt.parentAnchorRef = deepClone(ctx.parentAnchorRef);
    }
    if (anchors.length > 0) {
      atlasExt.boundaryAnchors = deepClone(anchors);
    }
    doc.extensions['wms.atlas'] = atlasExt;
    extUsed.add('wms.atlas');
  }

  doc.extensionsUsed = Array.from(extUsed).sort((a, b) => a.localeCompare(b));

  // Sync timeline base snapshot
  doc.timeline.base.state = {
    overrides: deepClone(doc.overrides),
    layers: deepClone(doc.layers),
  };

  return doc;
}

export const SETTLEMENT_STREET_PLUGIN: MapGeneratorPlugin = {
  id: SETTLEMENT_STREET_GENERATOR_ID,
  label: '城镇与乡村街道布局',
  supportedScales: ['settlement', 'district', 'manor', 'interior'],
  supportedZKinds: ['surface', 'floor', 'subterranean', 'sky'],
  defaultParams: {
    template: 'single-continent',
    cellCount: 240,
    seaLevel: 0,
    roughness: 0.04,
    moisture: 0.42,
    realmCount: 0,
    settlementDensity: 0,
  },
  generate: generateSettlementStreetMap,
};
