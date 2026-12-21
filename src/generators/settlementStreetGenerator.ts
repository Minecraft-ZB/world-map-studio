/**
 * World Map Studio — Phase 7 High-Density Megacity, Multi-Morphology, Multi-Ring &
 * Multi-Tier Settlement Street Generator (`src/generators/settlementStreetGenerator.ts`)
 *
 * 100% pure TypeScript — ZERO React, ZERO DOM, ZERO browser globals.
 * Deterministically synthesizes 5 distinct cartographic urban morphologies:
 *   1. `organic_medieval`  — undulating terrain/road-warped medieval walls, curved arterials, staggered ring streets & recursive alleys
 *   2. `imperial_grid`     — monumental Chang'an/Roman rectilinear walls, wide central ceremonial avenue with avenue trees, chessboard wards, East/West market plazas & northern palace compound
 *   3. `river_metropolis`  — wide sinuous river cutting through urban core (splitting around a central Royal Island when `river_island`), twin embankments & 3–6 stone arch bridges
 *   4. `crescent_harbor`   — 35%–45% curved bay harbor polygon, breakwater horns, projecting wooden piers, dockside warehouses & inland amphitheater districts
 *   5. `canal_venice`      — sweeping Grand Canal (with optional river island) + intersecting branch canals carving distinct canal-ringed urban islands with dense stone arch bridges
 *
 * Supports composable horizontal multi-ring walls (`wallRings: 0 | 1 | 2 | 3`) with moats,
 * bastions & ring-semantic building palettes + vertical multi-tier cities (`single` /
 * `tiered_citadel` / `stacked_decks` + `B1` underworld), O(1) Spatial Grid Hash perimeter
 * rowhouse packing (900–1,800+ non-overlapping buildings in < 150ms), gate suburbs,
 * organic patchwork farmlands, natural trees, market stalls, district labels, and strict
 * Anti-Dry-Dock harbor shoreline snapping.
 */

import Delaunator from 'delaunator';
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
  CityLandmarkRingHint,
  CityLandmarkSize,
  CityLandmarkSpec,
  CityMorphology,
  CityNamedStreetSpec,
  CityProsperityTier,
  CityScaleTier,
  CityStackMode,
  CityTierSpec,
  CityWallRingCount,
  CityWaterFeatureMode,
  FineUrbanBuildingSynthesisResult,
  MonumentalStreetStyle,
  RenderedCityLandmark,
  StreetBlockKind,
  StreetBlockZone,
  StreetBridgeSpec,
  StreetBuildingFootprint,
  StreetDistrictLabel,
  StreetLayoutScene,
  StreetMarketStall,
  StreetMicroContourLevel,
  StreetSegment,
  StreetTierMeta,
  StreetTreeDot,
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
  type BBox,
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
import { MinHeap } from '../engine/heap';
import { createSimplex2D, fbm2D } from '../engine/noise';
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
/* 1. Scale, Style & Resolved City Configuration                              */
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
  cityScale?: CityScaleTier,
): number {
  if (scaleKind === 'interior') return 0.05;
  if (scaleKind === 'manor') return 0.1;
  if (scaleKind === 'district') return 0.5;
  const isRuralKind =
    settlementKind === 'village' ||
    settlementKind === 'ruin' ||
    settlementKind === 'landmark';
  if (cityScale !== undefined) {
    if (cityScale === 'megacity') return 5.0;
    if (cityScale === 'grand_city') return 3.0;
    if (cityScale === 'town') return isRuralKind ? 1.4 : 2.0;
  }
  switch (settlementKind) {
    case 'capital':
      return 5.0;
    case 'city':
    case 'port':
    case 'airport':
      return 3.0;
    case 'fortress':
    case 'town':
      return 2.0;
    case 'village':
    case 'ruin':
    case 'landmark':
      return 1.4;
  }
}

function mToU(meters: number, metersPerUnit: number): number {
  return meters / Math.max(0.01, metersPerUnit);
}

function mToUClamped(
  meters: number,
  metersPerUnit: number,
  minU: number,
  maxU: number,
): number {
  return clamp(mToU(meters, metersPerUnit), minU, maxU);
}

interface ResolvedCityConfig {
  morphology: CityMorphology;
  wallRings: CityWallRingCount;
  waterFeatureMode: CityWaterFeatureMode;
  includeMoat: boolean;
  cityScale: CityScaleTier;
  prosperity: CityProsperityTier;
  metersPerUnit: number;
  hasHarborLandmark: boolean;
  isRuralVillage: boolean;
  rxRatio: number;
  ryRatio: number;
  maxBuildingsTotal: number;
  rawPrompt: string;
  districts: readonly string[];
  seedKey: string;
}

function resolveCityConfig(
  settlementKind: SettlementKind,
  blueprint: CityBlueprintSpec | undefined,
  anchors: readonly BoundaryAnchor[],
  metersPerUnit: number,
  rng: Prng,
  seedKey = 'default',
): ResolvedCityConfig {
  const baseStyle = resolveStreetStyle(settlementKind);
  const rawPrompt = blueprint?.rawPrompt ?? '';
  const hasHarborLandmark =
    blueprint?.landmarks.some((l) => l.category === 'harbor') ?? false;
  const promptMentionsWater =
    /港|码头|河|运河|海湾|水城|江心|河心岛|harbor|dock|river|canal|bay/i.test(rawPrompt);

  const explicitUrbanOverride =
    blueprint !== undefined &&
    (blueprint.morphology !== undefined ||
      (blueprint.wallRings !== undefined && blueprint.wallRings > 0) ||
      blueprint.cityScale === 'megacity' ||
      blueprint.cityScale === 'grand_city' ||
      blueprint.stackMode !== 'single');

  const isRuralVillage = baseStyle === 'rural_village' && !explicitUrbanOverride;

  // 1) Morphology
  let morphology: CityMorphology = blueprint?.morphology ??
    (settlementKind === 'port' ? 'crescent_harbor' : 'organic_medieval');

  // 2) Wall Rings (respect explicit blueprint choice; preserve Phase 5 port=0, village=0)
  let wallRings: CityWallRingCount;
  if (blueprint?.wallRings !== undefined) {
    wallRings = blueprint.wallRings;
  } else if (isRuralVillage) {
    wallRings = 0;
  } else if (settlementKind === 'port' || morphology === 'crescent_harbor') {
    wallRings = 0;
  } else if (settlementKind === 'capital') {
    wallRings = 2;
  } else {
    wallRings = 1;
  }

  // 3) Scale Tier
  const cityScale: CityScaleTier =
    blueprint?.cityScale ??
    (wallRings === 3
      ? 'megacity'
      : settlementKind === 'capital' || settlementKind === 'city' || settlementKind === 'port'
        ? 'grand_city'
        : 'town');

  // 4) Prosperity Tier
  const prosperity: CityProsperityTier =
    blueprint?.prosperity ??
    (cityScale === 'megacity'
      ? 'metropolis'
      : isRuralVillage || settlementKind === 'fortress'
        ? 'quiet'
        : 'bustling');

  // 5) Water Feature Mode + HARD ANTI-DRY-DOCK RULE
  let waterFeatureMode: CityWaterFeatureMode = blueprint?.waterFeatureMode ?? 'auto';
  let includeMoat = waterFeatureMode === 'moat_ring';

  if (morphology === 'crescent_harbor') {
    waterFeatureMode = 'coastal_harbor';
  } else if (morphology === 'canal_venice') {
    if (waterFeatureMode !== 'river_island') {
      waterFeatureMode = 'canal_network';
    }
  } else if (morphology === 'river_metropolis') {
    if (waterFeatureMode !== 'river_island') {
      waterFeatureMode = 'through_river';
    }
  } else if (waterFeatureMode === 'auto') {
    if (anchors.some((a) => a.kind === 'river')) {
      waterFeatureMode = 'through_river';
    } else if (hasHarborLandmark || promptMentionsWater) {
      if (/弯月|海湾|海港|港都|临海|harbor|bay/i.test(rawPrompt) || settlementKind === 'port') {
        waterFeatureMode = 'coastal_harbor';
        morphology = 'crescent_harbor';
      } else if (/运河|水城|威尼斯|canal/i.test(rawPrompt)) {
        waterFeatureMode = 'canal_network';
      } else if (/河心岛|江心洲|island/i.test(rawPrompt)) {
        waterFeatureMode = 'river_island';
      } else {
        waterFeatureMode = 'through_river';
      }
    } else if (settlementKind !== 'fortress' && !isRuralVillage) {
      if (wallRings >= 2 && rng.chance(0.55)) {
        waterFeatureMode = 'through_river';
      } else if (wallRings >= 1 && rng.chance(0.45)) {
        waterFeatureMode = 'moat_ring';
        includeMoat = true;
      } else {
        waterFeatureMode = 'none';
      }
    }
  }

  // HARD ANTI-DRY-DOCK RULE: never let a harbor landmark or explicit water wish end up dry!
  if (hasHarborLandmark && (waterFeatureMode === 'none' || waterFeatureMode === 'moat_ring')) {
    if (waterFeatureMode === 'moat_ring') {
      includeMoat = true;
    }
    waterFeatureMode = settlementKind === 'port' ? 'coastal_harbor' : 'through_river';
  }
  if (
    !hasHarborLandmark &&
    promptMentionsWater &&
    waterFeatureMode === 'none' &&
    !/无水|干旱|旱城|无河|no\s*water/i.test(rawPrompt)
  ) {
    waterFeatureMode = 'through_river';
  }

  if (
    !includeMoat &&
    wallRings >= 2 &&
    cityScale === 'megacity' &&
    waterFeatureMode !== 'none' &&
    morphology !== 'crescent_harbor' &&
    morphology !== 'canal_venice'
  ) {
    includeMoat = true;
  }

  // Span ratios calibrated to realistic true-scale historical city footprints with
  // lush surrounding Voronoi farmlands & woodlands + >= 50% dense OBB block coverage:
  // megacity -> ~58%–64% width, grand_city -> ~52%–58%, town -> ~44%–50%
  let rxRatio = 0.268;
  let ryRatio = 0.292;
  if (cityScale === 'megacity') {
    rxRatio = 0.264;
    ryRatio = 0.286;
  } else if (cityScale === 'town') {
    rxRatio = settlementKind === 'fortress' ? 0.228 : 0.238;
    ryRatio = settlementKind === 'fortress' ? 0.246 : 0.256;
  } else {
    rxRatio = 0.268;
    ryRatio = 0.292;
  }
  if (morphology === 'crescent_harbor' || morphology === 'canal_venice') {
    // Water-heavy morphologies (bay / dense canals) carve away ~35%–45% of the frame
    rxRatio += 0.072;
    ryRatio += 0.058;
  }

  // Compact true-scale skeleton counts stored in serialized JSON (< 800 KB!),
  // while `synthesizeFineUrbanBuildings(layout)` deterministically expands full 4,000–10,000+ roofs on demand.
  const maxBuildingsTotal =
    prosperity === 'metropolis'
      ? 1020
      : prosperity === 'bustling'
        ? 580
        : isRuralVillage
          ? settlementKind === 'town'
            ? 140
            : 75
          : 320;

  return {
    morphology,
    wallRings,
    waterFeatureMode,
    includeMoat,
    cityScale,
    prosperity,
    metersPerUnit,
    hasHarborLandmark,
    isRuralVillage,
    rxRatio,
    ryRatio,
    maxBuildingsTotal,
    rawPrompt,
    districts: (blueprint?.districts ?? []).map((d) => d.trim()).filter(Boolean),
    seedKey,
  };
}

/* -------------------------------------------------------------------------- */
/* 2. Pure 2D Computational Geometry & O(1) Spatial Grid Hash                 */
/* -------------------------------------------------------------------------- */

function roundPt(x: number, y: number): Vec2 {
  return [Math.round(x * 100) / 100, Math.round(y * 100) / 100];
}

function makeClosedCwPolygon(points: readonly Vec2[]): Vec2[] {
  const positive = ensurePositiveWinding(points.map((p): Vec2 => [p[0], p[1]]));
  if (positive.length < 3) return [];
  return closeRing(positive).map((p) => roundPt(p[0], p[1]));
}

function normalizeRidgeAngle(angleRad: number): number {
  let a = angleRad;
  while (a > Math.PI * 0.5) a -= Math.PI;
  while (a <= -Math.PI * 0.5) a += Math.PI;
  return Math.round(a * 1000) / 1000;
}

function shrinkPolygon(ring: readonly Vec2[], factor: number, pivot?: Vec2): Vec2[] {
  const open = stripClosingDuplicate(ring);
  if (open.length < 3) return [];
  const [cx, cy] = pivot ?? polygonCentroid(open);
  const out = open.map(
    ([x, y]): Vec2 => [cx + (x - cx) * factor, cy + (y - cy) * factor],
  );
  return makeClosedCwPolygon(out);
}

/**
 * Offsets a positive-winding closed polygon ring outward (positive offset) or inward
 * (negative offset) using miter-clamped edge normals. Produces a clean closed ring.
 */
function offsetClosedPolygon(
  closedRing: readonly Vec2[],
  offset: number,
  width: number,
  height: number,
): Vec2[] {
  const open = stripClosingDuplicate(closedRing);
  const n = open.length;
  if (n < 3) return [];
  const out: Vec2[] = [];

  for (let i = 0; i < n; i += 1) {
    const prev = open[(i - 1 + n) % n];
    const curr = open[i];
    const next = open[(i + 1) % n];

    const e1x = curr[0] - prev[0];
    const e1y = curr[1] - prev[1];
    const l1 = Math.hypot(e1x, e1y) || 1;
    // Outward normal for positive-winding ring in Y-down space: (+dy, -dx)
    const n1x = e1y / l1;
    const n1y = -e1x / l1;

    const e2x = next[0] - curr[0];
    const e2y = next[1] - curr[1];
    const l2 = Math.hypot(e2x, e2y) || 1;
    const n2x = e2y / l2;
    const n2y = -e2x / l2;

    let bx = n1x + n2x;
    let by = n1y + n2y;
    const blen = Math.hypot(bx, by);
    if (blen < 1e-4) {
      bx = n1x;
      by = n1y;
    } else {
      bx /= blen;
      by /= blen;
    }
    const dot = Math.max(0.45, bx * n1x + by * n1y);
    const miter = Math.min(1.8, 1 / dot) * offset;

    out.push([
      clamp(curr[0] + bx * miter, 4, width - 4),
      clamp(curr[1] + by * miter, 4, height - 4),
    ]);
  }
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

/**
 * Sutherland–Hodgman half-plane clipper: retains all vertices where
 * `(x - px) * nx + (y - py) * ny >= 0`.
 */
function clipPolygonHalfPlane(
  openPoly: readonly Vec2[],
  px: number,
  py: number,
  nx: number,
  ny: number,
): Vec2[] {
  const n = openPoly.length;
  if (n < 3) return [];
  const out: Vec2[] = [];

  for (let i = 0; i < n; i += 1) {
    const a = openPoly[i];
    const b = openPoly[(i + 1) % n];
    const da = (a[0] - px) * nx + (a[1] - py) * ny;
    const db = (b[0] - px) * nx + (b[1] - py) * ny;
    const aIn = da >= 0;
    const bIn = db >= 0;

    if (aIn && bIn) {
      out.push(b);
    } else if (aIn && !bIn) {
      const denom = da - db;
      if (Math.abs(denom) > 1e-9) {
        const t = da / denom;
        out.push(roundPt(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t));
      }
    } else if (!aIn && bIn) {
      const denom = da - db;
      if (Math.abs(denom) > 1e-9) {
        const t = da / denom;
        out.push(roundPt(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t));
      }
      out.push(b);
    }
  }
  return out;
}

/**
 * Clips a polygon against a convex-ish clip ring (or approximates by sampling points)
 * to keep urban blocks cleanly inside a ring boundary.
 */
function clipOpenPolyByLineSegmentEndpoints(
  openPoly: readonly Vec2[],
  px: number,
  py: number,
  dx: number,
  dy: number,
): [Vec2, Vec2] | null {
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return null;
  const ux = dx / len;
  const uy = dy / len;
  const a1: Vec2 = [px - ux * 3000, py - uy * 3000];
  const a2: Vec2 = [px + ux * 3000, py + uy * 3000];
  const hits: Array<{ pt: Vec2; proj: number }> = [];

  for (let i = 0; i < openPoly.length; i += 1) {
    const b1 = openPoly[i];
    const b2 = openPoly[(i + 1) % openPoly.length];
    const hit = segmentIntersection(a1, a2, b1, b2);
    if (!hit) continue;
    const proj = (hit.point[0] - px) * ux + (hit.point[1] - py) * uy;
    if (!hits.some((h) => Math.abs(h.proj - proj) < 1.5)) {
      hits.push({ pt: hit.point, proj });
    }
  }
  if (hits.length < 2) return null;
  hits.sort((x, y) => x.proj - y.proj);
  return [hits[0].pt, hits[hits.length - 1].pt];
}

function buildRibbonPolygon(
  centerline: readonly Vec2[],
  halfWidth: number,
  width: number,
  height: number,
  widthAtIndex?: (i: number, total: number) => number,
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
    const hw = widthAtIndex ? widthAtIndex(i, centerline.length) : halfWidth;
    const pt = centerline[i];
    leftSide.push([
      clamp(pt[0] + nx * hw, 0, width),
      clamp(pt[1] + ny * hw, 0, height),
    ]);
    rightSide.push([
      clamp(pt[0] - nx * hw, 0, width),
      clamp(pt[1] - ny * hw, 0, height),
    ]);
  }

  rightSide.reverse();
  return makeClosedCwPolygon([...leftSide, ...rightSide]);
}

/**
 * Checks whether a point lies inside any water polygon (or within `bankPad` of its bank).
 */
function isPointInWaterWithPad(
  pt: Vec2,
  waterCaches: readonly PolygonCache[],
  bankPad = 0,
): boolean {
  const padSq = bankPad > 0 ? bankPad * bankPad : 0;
  for (let i = 0; i < waterCaches.length; i += 1) {
    const wc = waterCaches[i];
    if (
      pt[0] < wc.bbox[0] - bankPad ||
      pt[0] > wc.bbox[2] + bankPad ||
      pt[1] < wc.bbox[1] - bankPad ||
      pt[1] > wc.bbox[3] + bankPad
    ) {
      continue;
    }
    if (pointInOpenPolyXY(pt[0], pt[1], wc.open)) return true;
    if (padSq > 0 && minDistSqToOpenRingXY(pt[0], pt[1], wc.open) <= padSq) return true;
  }
  return false;
}

/**
 * Clips a single line segment `(a -> b)` outside all given water polygons using exact
 * edge-intersection parametric splitting. Returns 0..N dry sub-segments.
 */
function clipSegmentOutsideWater(
  a: Vec2,
  b: Vec2,
  waterCaches: readonly PolygonCache[],
  bankPad = 0,
): Array<[Vec2, Vec2, boolean, boolean]> {
  if (waterCaches.length === 0) return [[a, b, false, false]];
  const minX = Math.min(a[0], b[0]) - bankPad;
  const maxX = Math.max(a[0], b[0]) + bankPad;
  const minY = Math.min(a[1], b[1]) - bankPad;
  const maxY = Math.max(a[1], b[1]) + bankPad;

  const hits: number[] = [0, 1];
  for (let w = 0; w < waterCaches.length; w += 1) {
    const wc = waterCaches[w];
    if (
      wc.bbox[2] < minX ||
      wc.bbox[0] > maxX ||
      wc.bbox[3] < minY ||
      wc.bbox[1] > maxY
    ) {
      continue;
    }
    const ring = wc.open;
    for (let i = 0; i < ring.length; i += 1) {
      const hit = segmentIntersection(a, b, ring[i], ring[(i + 1) % ring.length]);
      if (hit && hit.t > 1e-4 && hit.t < 1 - 1e-4) {
        hits.push(hit.t);
      }
    }
  }
  hits.sort((x, y) => x - y);

  // Deduplicate close parametric splits
  const ts: number[] = [hits[0]];
  for (let i = 1; i < hits.length; i += 1) {
    if (hits[i] - ts[ts.length - 1] > 1e-4) ts.push(hits[i]);
  }

  const dryPieces: Array<[Vec2, Vec2, boolean, boolean]> = [];
  const segLen = dist(a, b);
  for (let i = 0; i < ts.length - 1; i += 1) {
    const t0 = ts[i];
    const t1 = ts[i + 1];
    const tm = (t0 + t1) * 0.5;
    const mid: Vec2 = [a[0] + (b[0] - a[0]) * tm, a[1] + (b[1] - a[1]) * tm];
    // For tiny sub-spans near bank edges, use strict polygon containment to avoid over-trimming
    if (isPointInWaterWithPad(mid, waterCaches, 0)) continue;
    let p0: Vec2 = [a[0] + (b[0] - a[0]) * t0, a[1] + (b[1] - a[1]) * t0];
    let p1: Vec2 = [a[0] + (b[0] - a[0]) * t1, a[1] + (b[1] - a[1]) * t1];
    const touchedStart = t0 > 0;
    const touchedEnd = t1 < 1;
    // Slight pullback away from exact waterline so wall ends & watergate towers sit cleanly on dry bank
    if (bankPad > 0 && segLen > 1e-3 && (touchedStart || touchedEnd)) {
      const pieceLen = (t1 - t0) * segLen;
      const pull = Math.min(bankPad, pieceLen * 0.25);
      const ux = (b[0] - a[0]) / segLen;
      const uy = (b[1] - a[1]) / segLen;
      if (touchedStart) p0 = [p0[0] + ux * pull, p0[1] + uy * pull];
      if (touchedEnd) p1 = [p1[0] - ux * pull, p1[1] - uy * pull];
      if (dist(p0, p1) < 0.8) continue;
    }
    dryPieces.push([roundPt(p0[0], p0[1]), roundPt(p1[0], p1[1]), touchedStart, touchedEnd]);
  }
  return dryPieces;
}

/**
 * Clips a closed wall ring against every river/canal polygon so zero wall corners poke into water.
 * Returns contiguous dry wall polylines (`segments`) and bank-termination `watergateTowers`.
 */
function clipWallRingAtWater(
  outerRing: readonly Vec2[],
  waterPolys: readonly Vec2[][],
  bankPullbackU = 1.6,
): { segments: Vec2[][]; watergateTowers: Vec2[] } {
  const open = stripClosingDuplicate(outerRing);
  if (open.length < 3) return { segments: [], watergateTowers: [] };
  if (waterPolys.length === 0) {
    return {
      segments: [makeClosedCwPolygon(open)],
      watergateTowers: [],
    };
  }

  const waterCaches = waterPolys
    .filter((wp) => wp.length >= 3)
    .map((wp) => buildPolygonCache(wp));
  if (waterCaches.length === 0) {
    return {
      segments: [makeClosedCwPolygon(open)],
      watergateTowers: [],
    };
  }

  const rawSegments: Vec2[][] = [];
  const rawTowers: Vec2[] = [];
  let current: Vec2[] | null = null;
  let lastEndTouchedWater = false;

  const pushTower = (pt: Vec2) => {
    const rpt = roundPt(pt[0], pt[1]);
    if (!rawTowers.some((t) => dist(t, rpt) < Math.max(4, bankPullbackU * 2.2))) {
      rawTowers.push(rpt);
    }
  };

  for (let i = 0; i < open.length; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % open.length];
    const pieces = clipSegmentOutsideWater(a, b, waterCaches, bankPullbackU);
    if (pieces.length === 0) {
      if (current && current.length >= 2) {
        if (lastEndTouchedWater) pushTower(current[current.length - 1]);
        rawSegments.push(current);
      }
      current = null;
      lastEndTouchedWater = false;
      continue;
    }

    for (let k = 0; k < pieces.length; k += 1) {
      const [p0, p1, hitStart, hitEnd] = pieces[k];
      if (!current) {
        current = [p0, p1];
        if (hitStart) pushTower(p0);
      } else if (!hitStart && dist(current[current.length - 1], p0) < 2.2) {
        current.push(p1);
      } else {
        if (lastEndTouchedWater) pushTower(current[current.length - 1]);
        if (current.length >= 2) rawSegments.push(current);
        current = [p0, p1];
        if (hitStart) pushTower(p0);
      }
      lastEndTouchedWater = hitEnd;
      if (hitEnd) {
        pushTower(p1);
        if (current.length >= 2) rawSegments.push(current);
        current = null;
      }
    }
  }

  if (current && current.length >= 2) {
    rawSegments.push(current);
  }

  // Merge wrap-around seam if first & last segments meet on dry land
  if (rawSegments.length >= 2) {
    const first = rawSegments[0];
    const last = rawSegments[rawSegments.length - 1];
    if (dist(last[last.length - 1], first[0]) < 2.5) {
      const merged = [...last, ...first.slice(1)];
      rawSegments[0] = merged;
      rawSegments.pop();
    }
  }

  // Discard degenerate tiny wall slivers (< 4u)
  const segments = rawSegments.filter((seg) => seg.length >= 2 && polylineLength(seg) >= 4.0);
  // Keep watergate towers strictly near surviving segment endpoints on dry land
  const watergateTowers: Vec2[] = [];
  for (const t of rawTowers) {
    if (isPointInWaterWithPad(t, waterCaches, 0)) continue;
    const nearEnd = segments.some(
      (s) => dist(s[0], t) < 6 || dist(s[s.length - 1], t) < 6,
    );
    if (nearEnd && !watergateTowers.some((e) => dist(e, t) < 5)) {
      watergateTowers.push(t);
    }
  }

  return { segments, watergateTowers };
}

/**
 * Clips an open street polyline outside every water polygon, returning 0..N dry bank-stopped stubs.
 */
function clipStreetPolylineOutsideWater(
  points: readonly Vec2[],
  waterCaches: readonly PolygonCache[],
  bankPad = 0.6,
): Vec2[][] {
  if (points.length < 2) return [];
  if (waterCaches.length === 0) return [points.map((p) => roundPt(p[0], p[1]))];
  const out: Vec2[][] = [];
  let current: Vec2[] | null = null;
  for (let i = 0; i < points.length - 1; i += 1) {
    const pieces = clipSegmentOutsideWater(points[i], points[i + 1], waterCaches, bankPad);
    if (pieces.length === 0) {
      if (current && current.length >= 2) out.push(current);
      current = null;
      continue;
    }
    for (let k = 0; k < pieces.length; k += 1) {
      const [p0, p1, hitStart, hitEnd] = pieces[k];
      if (!current) {
        current = [p0, p1];
      } else if (!hitStart && dist(current[current.length - 1], p0) < 2.0) {
        current.push(p1);
      } else {
        if (current.length >= 2) out.push(current);
        current = [p0, p1];
      }
      if (hitEnd) {
        if (current.length >= 2) out.push(current);
        current = null;
      }
    }
  }
  if (current && current.length >= 2) out.push(current);
  return out.filter((s) => s.length >= 2 && polylineLength(s) >= 6);
}

/**
 * Selects 2–4 crisp, short, strictly perpendicular river bridges (`angle` within ~1°–3°
 * of the river normal, spacing >= 120m) and returns their bridge specs + bank-to-bank road decks.
 */
function selectDisciplinedPerpendicularBridges(
  wf: StreetWaterFeature,
  coreCenter: Vec2,
  rx: number,
  ry: number,
  bridgeWidthU: number,
  mpu: number,
  minBridges: number,
  maxBridges: number,
  width: number,
  height: number,
): Array<{ spec: StreetBridgeSpec; bankStart: Vec2; bankEnd: Vec2 }> {
  if (!wf.centerline || wf.centerline.length < 2) return [];
  const openPoly = stripClosingDuplicate(wf.polygon);
  const minSpacingU = Math.max(mToU(120, mpu), 28);
  const avgW = wf.kind === 'canal' ? mToUClamped(64, mpu, 14, 26) : mToUClamped(110, mpu, 24, 42);
  const bankOverrunU = mToUClamped(16, mpu, 5, 14);
  const targetCount = clamp(minBridges, 2, maxBridges);

  // Sample candidate stations across the urban stretch of the river
  const candidates: Array<{
    frac: number;
    point: Vec2;
    normalAngle: number;
    localW: number;
    score: number;
  }> = [];
  const urbanSpan = Math.hypot(rx, ry) * 1.15;
  for (let i = 0; i <= 18; i += 1) {
    const f = 0.14 + (i / 18) * 0.72;
    const sample = samplePolylineMidpointAndTangent(wf.centerline, f);
    if (!sample) continue;
    const dCore = dist(sample.point, coreCenter);
    if (dCore > urbanSpan) continue;
    const normalAngle = sample.angle + Math.PI * 0.5;
    const localW = measureWaterCrossingLength(
      sample.point,
      Math.cos(normalAngle),
      Math.sin(normalAngle),
      openPoly,
      avgW,
    );
    // Favor narrower crossings closer to urban core (plus balanced distribution)
    const score = (1 - dCore / Math.max(1, urbanSpan)) * 40 - localW * 0.35;
    candidates.push({ frac: f, point: sample.point, normalAngle, localW, score });
  }
  candidates.sort((a, b) => b.score - a.score);

  const chosen: Array<{
    point: Vec2;
    normalAngle: number;
    localW: number;
  }> = [];

  for (const cand of candidates) {
    if (chosen.length >= maxBridges) break;
    if (chosen.some((c) => dist(c.point, cand.point) < minSpacingU)) continue;
    chosen.push(cand);
    // Keep spacing evenly distributed by checking next best once we reach targetCount
    if (chosen.length >= targetCount) break;
  }

  // Fallback evenly-spaced fractions if urban span clipped too tightly
  if (chosen.length < targetCount) {
    const fallbackFracs = [0.5, 0.3, 0.7, 0.4, 0.62, 0.22, 0.78];
    for (const f of fallbackFracs) {
      if (chosen.length >= targetCount) break;
      const sample = samplePolylineMidpointAndTangent(wf.centerline, f);
      if (!sample) continue;
      if (chosen.some((c) => dist(c.point, sample.point) < minSpacingU)) continue;
      const normalAngle = sample.angle + Math.PI * 0.5;
      const localW = measureWaterCrossingLength(
        sample.point,
        Math.cos(normalAngle),
        Math.sin(normalAngle),
        openPoly,
        avgW,
      );
      chosen.push({ point: sample.point, normalAngle, localW });
    }
  }

  return chosen.map((c) => {
    const nx = Math.cos(c.normalAngle);
    const ny = Math.sin(c.normalAngle);
    const halfSpan = c.localW * 0.5 + bankOverrunU;
    const bankStart = roundPt(
      clamp(c.point[0] - nx * halfSpan, 18, width - 18),
      clamp(c.point[1] - ny * halfSpan, 18, height - 18),
    );
    const bankEnd = roundPt(
      clamp(c.point[0] + nx * halfSpan, 18, width - 18),
      clamp(c.point[1] + ny * halfSpan, 18, height - 18),
    );
    return {
      spec: {
        position: roundPt(c.point[0], c.point[1]),
        angle: Math.round(c.normalAngle * 1000) / 1000,
        width: Math.round(bridgeWidthU * 100) / 100,
        length: Math.round((c.localW + mToU(6, mpu)) * 100) / 100,
      },
      bankStart,
      bankEnd,
    };
  });
}

/**
 * Computes a clean inward-offset interior courtyard polygon for a block polygon.
 * Returns `undefined` if the block is too narrow or small to hold a realistic open courtyard.
 */
function computeBlockCourtyardPolygon(
  closedOrOpenPoly: readonly Vec2[],
  insetDepthU: number,
  minCourtyardSpanU: number,
): Vec2[] | undefined {
  const open = stripClosingDuplicate(closedOrOpenPoly);
  const n = open.length;
  if (n < 3) return undefined;
  const origArea = polygonArea(open);
  if (origArea < minCourtyardSpanU * minCourtyardSpanU * 2.2) return undefined;

  const [cx, cy] = polygonCentroid(open);
  const out: Vec2[] = [];
  for (let i = 0; i < n; i += 1) {
    const prev = open[(i - 1 + n) % n];
    const curr = open[i];
    const next = open[(i + 1) % n];

    const e1x = curr[0] - prev[0];
    const e1y = curr[1] - prev[1];
    const l1 = Math.hypot(e1x, e1y) || 1;
    // Inward normal for positive-winding ring in Y-down space: (-dy, +dx)
    const n1x = -e1y / l1;
    const n1y = e1x / l1;

    const e2x = next[0] - curr[0];
    const e2y = next[1] - curr[1];
    const l2 = Math.hypot(e2x, e2y) || 1;
    const n2x = -e2y / l2;
    const n2y = e2x / l2;

    let bx = n1x + n2x;
    let by = n1y + n2y;
    const blen = Math.hypot(bx, by);
    if (blen < 1e-4) {
      bx = n1x;
      by = n1y;
    } else {
      bx /= blen;
      by /= blen;
    }
    const dot = Math.max(0.5, bx * n1x + by * n1y);
    const miter = Math.min(1.65, 1 / dot) * insetDepthU;
    out.push([curr[0] + bx * miter, curr[1] + by * miter]);
  }

  // Ensure every inset vertex remains inside original polygon and no inversion occurred
  for (let i = 0; i < out.length; i += 1) {
    if (!pointInOpenPolyXY(out[i][0], out[i][1], open)) {
      // Fall back to gentle centroid shrink for concave slivers
      const shrunk = shrinkPolygon(open, 0.48, [cx, cy]);
      const so = stripClosingDuplicate(shrunk);
      if (so.length < 3) return undefined;
      const sa = polygonArea(so);
      if (sa < minCourtyardSpanU * minCourtyardSpanU * 0.7 || sa > origArea * 0.55) {
        return undefined;
      }
      return shrunk.map((p) => roundPt(p[0], p[1]));
    }
  }

  const cArea = polygonArea(out);
  if (cArea < minCourtyardSpanU * minCourtyardSpanU * 0.45 || cArea > origArea * 0.76) {
    return undefined;
  }
  const [minX, minY, maxX, maxY] = computeBBox(out);
  if (Math.min(maxX - minX, maxY - minY) < minCourtyardSpanU * 0.72) {
    return undefined;
  }

  // Verify centroid stays cleanly inside inset ring
  const [ccx, ccy] = polygonCentroid(out);
  if (!pointInOpenPolyXY(ccx, ccy, out)) return undefined;

  return makeClosedCwPolygon(out.map((p) => roundPt(p[0], p[1])));
}

/**
 * Adds a lush, irregular green tree belt hugging the exterior side of the outer city wall
 * (skipping gates, water polygons, and moat channels).
 */
function addOuterWallGreenBeltTrees(
  outerWall: StreetWallRing | undefined,
  treesOut: StreetTreeDot[],
  waterCaches: readonly PolygonCache[],
  width: number,
  height: number,
  mpu: number,
  rng: Prng,
): void {
  if (!outerWall) return;
  const segs =
    outerWall.segments && outerWall.segments.length > 0
      ? outerWall.segments
      : [outerWall.outerRing];
  const outerOpen = stripClosingDuplicate(outerWall.outerRing);
  const moatOuterOpen =
    outerWall.hasMoat && outerWall.moatOuterRing
      ? stripClosingDuplicate(outerWall.moatOuterRing)
      : null;
  const beltOffset =
    outerWall.thickness * 0.55 +
    (outerWall.hasMoat ? mToUClamped(54, mpu, 12, 32) : mToUClamped(14, mpu, 4, 14));
  const spacing = mToUClamped(44, mpu, 12, 26);
  const gateClear = mToUClamped(34, mpu, 8, 22);

  for (const seg of segs) {
    for (let i = 0; i < seg.length - 1; i += 1) {
      const a = seg[i];
      const b = seg[i + 1];
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const len = Math.hypot(dx, dy);
      if (len < spacing * 0.4) continue;
      const ux = dx / len;
      const uy = dy / len;
      // Pick the outward normal pointing outside outerRing
      let nx = uy;
      let ny = -ux;
      const midX = (a[0] + b[0]) * 0.5;
      const midY = (a[1] + b[1]) * 0.5;
      if (pointInOpenPolyXY(midX + nx * 8, midY + ny * 8, outerOpen)) {
        nx = -nx;
        ny = -ny;
      }

      const steps = Math.max(1, Math.floor(len / spacing));
      for (let s = 0; s < steps; s += 1) {
        if (!rng.chance(0.84)) continue;
        const t = (s + rng.range(0.18, 0.82)) / steps;
        const jitterOff = beltOffset + rng.range(-2, mToUClamped(16, mpu, 3, 12));
        const px = a[0] + dx * t + nx * jitterOff;
        const py = a[1] + dy * t + ny * jitterOff;
        if (px < 12 || px > width - 12 || py < 12 || py > height - 12) continue;
        if (pointInOpenPolyXY(px, py, outerOpen)) continue;
        if (moatOuterOpen && pointInOpenPolyXY(px, py, moatOuterOpen)) continue;
        if (outerWall.gates.some((g) => dist(g.position, [px, py]) < gateClear)) continue;
        if (isPointInWaterWithPad([px, py], waterCaches, mToUClamped(4, mpu, 1, 3))) continue;
        if (treesOut.some((tr) => dist(tr.position, [px, py]) < 4.5)) continue;
        treesOut.push({
          position: roundPt(px, py),
          radius: mToUClamped(rng.range(4.8, 8.6), mpu, 1.2, 7.2),
          kind: rng.chance(0.6) ? 'grove' : 'park',
        });
      }
    }
  }
}

/**
 * Measures the local bank-to-bank crossing span of a water polygon along a road's
 * tangent direction passing through `hitPt`.
 */
function measureWaterCrossingLength(
  hitPt: Vec2,
  dirX: number,
  dirY: number,
  waterOpen: readonly Vec2[],
  fallbackWidth: number,
): number {
  if (waterOpen.length < 3) return fallbackWidth;
  let minT = 0;
  let maxT = 0;
  let foundNeg = false;
  let foundPos = false;
  const maxProbe = Math.max(fallbackWidth * 3.5, 90);
  const rayStart: Vec2 = [hitPt[0] - dirX * maxProbe, hitPt[1] - dirY * maxProbe];
  const rayEnd: Vec2 = [hitPt[0] + dirX * maxProbe, hitPt[1] + dirY * maxProbe];

  for (let i = 0; i < waterOpen.length; i += 1) {
    const a = waterOpen[i];
    const b = waterOpen[(i + 1) % waterOpen.length];
    const hit = segmentIntersection(rayStart, rayEnd, a, b);
    if (!hit) continue;
    const t = (hit.point[0] - hitPt[0]) * dirX + (hit.point[1] - hitPt[1]) * dirY;
    if (t <= 0 && (!foundNeg || t > minT)) {
      minT = t;
      foundNeg = true;
    }
    if (t >= 0 && (!foundPos || t < maxT)) {
      maxT = t;
      foundPos = true;
    }
  }
  if (foundNeg && foundPos) {
    const span = maxT - minT;
    if (span >= 4 && span <= maxProbe * 1.9) {
      return span;
    }
  }
  return fallbackWidth;
}

/**
 * STRICT BRIDGE DISCIPLINE (Phase 10 Contract ②):
 * - Only `arterial` and `street` crossings generate bridges (NEVER `alley` or `dirt_path`!).
 * - Minimum spacing along the same water feature: `>= mToU(120, mpu)`.
 * - Tight road-proportional width: `width = street.width * 1.18`.
 * - Tight bank-to-bank length: `length = localRiverWidth + mToU(6, mpu)`.
 * - Aligned strictly along the road's local tangent angle.
 */
function findBridgesForWater(
  centerline: readonly Vec2[],
  streets: readonly StreetSegment[],
  riverWidth: number,
  minSpacing = 26,
  waterPolygon?: readonly Vec2[],
  metersPerUnit = 3.0,
  maxBridges = 4,
): StreetBridgeSpec[] {
  const bridges: StreetBridgeSpec[] = [];
  if (centerline.length < 2) return bridges;

  const enforcedMinSpacing = Math.max(minSpacing, mToU(120, metersPerUnit));
  const waterOpen = waterPolygon ? stripClosingDuplicate(waterPolygon) : [];
  const bankMarginU = mToU(6, metersPerUnit);

  // Prioritize arterials over secondary streets so primary roads win the narrow crossings
  const orderedStreets = streets
    .filter((s) => s.kind === 'arterial' || s.kind === 'street')
    .sort((a, b) => {
      if (a.kind === b.kind) return b.width - a.width;
      return a.kind === 'arterial' ? -1 : 1;
    });

  for (const street of orderedStreets) {
    if (bridges.length >= maxBridges) break;
    const pts = street.points;
    for (let i = 0; i < pts.length - 1; i += 1) {
      if (bridges.length >= maxBridges) break;
      const segDx = pts[i + 1][0] - pts[i][0];
      const segDy = pts[i + 1][1] - pts[i][1];
      const segLen = Math.hypot(segDx, segDy);
      if (segLen < 1e-4) continue;
      const dirX = segDx / segLen;
      const dirY = segDy / segLen;
      const angle = Math.atan2(segDy, segDx);

      for (let j = 0; j < centerline.length - 1; j += 1) {
        const hit = segmentIntersection(pts[i], pts[i + 1], centerline[j], centerline[j + 1]);
        if (!hit) continue;
        if (bridges.some((b) => dist(b.position, hit.point) < enforcedMinSpacing)) continue;
        const localWidth = measureWaterCrossingLength(
          hit.point,
          dirX,
          dirY,
          waterOpen,
          riverWidth,
        );
        bridges.push({
          position: roundPt(hit.point[0], hit.point[1]),
          angle: Math.round(angle * 1000) / 1000,
          width: Math.round(street.width * 1.18 * 100) / 100,
          length: Math.round((localWidth + bankMarginU) * 100) / 100,
        });
        break;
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

function minDistanceToOpenRing(point: Vec2, openRing: readonly Vec2[]): number {
  let minD = Infinity;
  const n = openRing.length;
  for (let i = 0; i < n; i += 1) {
    const d = pointToSegmentDistance(point, openRing[i], openRing[(i + 1) % n]);
    if (d < minD) minD = d;
  }
  return minD;
}

interface PolygonCache {
  closed: Vec2[];
  open: Vec2[];
  bbox: BBox;
}

function buildPolygonCache(closedRing: readonly Vec2[]): PolygonCache {
  const open = stripClosingDuplicate(closedRing);
  const closed = closeRing(open);
  return {
    closed,
    open,
    bbox: computeBBox(open),
  };
}

function bboxOverlapsExpanded(
  box: BBox,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
  pad: number,
): boolean {
  return !(
    maxX < box[0] - pad ||
    minX > box[2] + pad ||
    maxY < box[1] - pad ||
    minY > box[3] + pad
  );
}

/* -------------------------------------------------------------------------- */
/* 3. Fast Fixed-Cell Spatial Grid Hash & OBB SAT Building Packing            */
/* -------------------------------------------------------------------------- */

interface PlacedFootprintRecord {
  cx: number;
  cy: number;
  hw: number;
  hh: number;
  cos: number;
  sin: number;
  radius: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  isRect: boolean;
  openPoly: Vec2[];
  stamp: number;
}

interface IndexedStreetSegment {
  ax: number;
  ay: number;
  bx: number;
  by: number;
  halfWidth: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  stamp: number;
}

class FlatSpatialGrid<T extends { stamp: number }> {
  private readonly cellSize: number;
  private readonly invCellSize: number;
  private readonly cols: number;
  private readonly rows: number;
  private readonly buckets: Array<T[] | undefined>;
  private queryStamp = 0;

  constructor(width: number, height: number, cellSize: number) {
    this.cellSize = cellSize;
    this.invCellSize = 1 / cellSize;
    this.cols = Math.max(1, Math.ceil(width / cellSize) + 2);
    this.rows = Math.max(1, Math.ceil(height / cellSize) + 2);
    this.buckets = new Array<T[] | undefined>(this.cols * this.rows);
  }

  insert(minX: number, minY: number, maxX: number, maxY: number, item: T): void {
    const x0 = clamp(Math.floor(minX * this.invCellSize), 0, this.cols - 1);
    const x1 = clamp(Math.floor(maxX * this.invCellSize), 0, this.cols - 1);
    const y0 = clamp(Math.floor(minY * this.invCellSize), 0, this.rows - 1);
    const y1 = clamp(Math.floor(maxY * this.invCellSize), 0, this.rows - 1);

    for (let gy = y0; gy <= y1; gy += 1) {
      const rowOff = gy * this.cols;
      for (let gx = x0; gx <= x1; gx += 1) {
        const idx = rowOff + gx;
        let bucket = this.buckets[idx];
        if (!bucket) {
          bucket = [];
          this.buckets[idx] = bucket;
        }
        bucket.push(item);
      }
    }
  }

  /**
   * Visits every unique item intersecting the query AABB.
   * Stops immediately and returns true if `predicate(item)` returns true.
   */
  anyInBBox(
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
    predicate: (item: T) => boolean,
  ): boolean {
    const x0 = clamp(Math.floor(minX * this.invCellSize), 0, this.cols - 1);
    const x1 = clamp(Math.floor(maxX * this.invCellSize), 0, this.cols - 1);
    const y0 = clamp(Math.floor(minY * this.invCellSize), 0, this.rows - 1);
    const y1 = clamp(Math.floor(maxY * this.invCellSize), 0, this.rows - 1);
    const stamp = ++this.queryStamp;

    for (let gy = y0; gy <= y1; gy += 1) {
      const rowOff = gy * this.cols;
      for (let gx = x0; gx <= x1; gx += 1) {
        const bucket = this.buckets[rowOff + gx];
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i += 1) {
          const item = bucket[i];
          if (item.stamp === stamp) continue;
          item.stamp = stamp;
          if (predicate(item)) return true;
        }
      }
    }
    return false;
  }

  getCellSize(): number {
    return this.cellSize;
  }
}

function indexStreetsIntoGrid(
  streets: readonly StreetSegment[],
  width: number,
  height: number,
  cellSize = 36,
): FlatSpatialGrid<IndexedStreetSegment> {
  const grid = new FlatSpatialGrid<IndexedStreetSegment>(width, height, Math.max(8, cellSize));
  for (let s = 0; s < streets.length; s += 1) {
    const st = streets[s];
    const pts = st.points;
    const hw = st.width * 0.5;
    for (let i = 0; i < pts.length - 1; i += 1) {
      const a = pts[i];
      const b = pts[i + 1];
      const pad = hw + 2;
      const rec: IndexedStreetSegment = {
        ax: a[0],
        ay: a[1],
        bx: b[0],
        by: b[1],
        halfWidth: hw,
        minX: Math.min(a[0], b[0]) - pad,
        minY: Math.min(a[1], b[1]) - pad,
        maxX: Math.max(a[0], b[0]) + pad,
        maxY: Math.max(a[1], b[1]) + pad,
        stamp: 0,
      };
      grid.insert(rec.minX, rec.minY, rec.maxX, rec.maxY, rec);
    }
  }
  return grid;
}

function pointToSegDistSq(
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
  if (lenSq < 1e-8) {
    const ex = px - ax;
    const ey = py - ay;
    return ex * ex + ey * ey;
  }
  const t = clamp(((px - ax) * dx + (py - ay) * dy) / lenSq, 0, 1);
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  const ex = px - cx;
  const ey = py - cy;
  return ex * ex + ey * ey;
}

/**
 * Exact 4-axis Separating Axis Theorem (SAT) overlap test between two oriented
 * bounding boxes expanded by `pad` on all sides. Ultra-fast (~20 flops).
 */
function obbOverlapSAT(
  a: { cx: number; cy: number; hw: number; hh: number; cos: number; sin: number },
  b: { cx: number; cy: number; hw: number; hh: number; cos: number; sin: number },
  pad: number,
): boolean {
  const dx = b.cx - a.cx;
  const dy = b.cy - a.cy;

  const ahw = a.hw + pad * 0.5;
  const ahh = a.hh + pad * 0.5;
  const bhw = b.hw + pad * 0.5;
  const bhh = b.hh + pad * 0.5;

  // Axes of A: (a.cos, a.sin) and (-a.sin, a.cos)
  const a0x = a.cos;
  const a0y = a.sin;
  const a1x = -a.sin;
  const a1y = a.cos;
  const b0x = b.cos;
  const b0y = b.sin;
  const b1x = -b.sin;
  const b1y = b.cos;

  const c00 = Math.abs(a0x * b0x + a0y * b0y);
  const c01 = Math.abs(a0x * b1x + a0y * b1y);
  const c10 = Math.abs(a1x * b0x + a1y * b0y);
  const c11 = Math.abs(a1x * b1x + a1y * b1y);

  // Test A0
  if (Math.abs(dx * a0x + dy * a0y) > ahw + bhw * c00 + bhh * c01) return false;
  // Test A1
  if (Math.abs(dx * a1x + dy * a1y) > ahh + bhw * c10 + bhh * c11) return false;
  // Test B0
  if (Math.abs(dx * b0x + dy * b0y) > bhw + ahw * c00 + ahh * c10) return false;
  // Test B1
  if (Math.abs(dx * b1x + dy * b1y) > bhh + ahw * c01 + ahh * c11) return false;

  return true;
}

const ROOF_PALETTES_BY_KIND: Record<StreetBlockKind, readonly string[]> = {
  core: ['#8C3F31', '#7A3529', '#994A38', '#5E4E6E'],
  commercial: ['#BA603D', '#C67048', '#AA573A', '#BE7B47'],
  residential: ['#B76B4C', '#A3654B', '#8E604C', '#9E7458', '#7C685A'],
  workshop: ['#6F6863', '#7E7266', '#5F5B58', '#877662'],
  dock: ['#667886', '#596A78', '#7A6C5E', '#74828E'],
  farm: ['#A88253', '#9B754B', '#B48E5B'],
  plaza: ['#8A7C6A', '#7E7262'],
  park: ['#6F875A'],
};

const ROOF_PALETTES_BY_RING: Record<CityLandmarkRingHint, readonly string[]> = {
  outer: ['#B57153', '#BF7F5B', '#A3684E', '#9C765C', '#AE7B56', '#8F6B57'],
  middle: ['#6D6E7B', '#5F6C7A', '#7A6D64', '#66717E', '#766A61'],
  inner: ['#566577', '#4B5B6E', '#626F80', '#5A5F72', '#4F616C', '#6A6373'],
  palace: ['#8E6857', '#7F5D4F', '#9B7860', '#6E6E74', '#8B6F56', '#7A6058'],
};

function pickRoofColorForBuilding(
  kind: StreetBlockKind,
  ringRole: CityLandmarkRingHint | undefined,
  rng: Prng,
): string {
  if (kind === 'workshop' || kind === 'dock' || kind === 'farm' || kind === 'plaza') {
    const pal = ROOF_PALETTES_BY_KIND[kind];
    return pal[rng.nextInt(0, pal.length - 1)];
  }
  if (ringRole) {
    const pal = ROOF_PALETTES_BY_RING[ringRole];
    return pal[rng.nextInt(0, pal.length - 1)];
  }
  const pal = ROOF_PALETTES_BY_KIND[kind];
  return pal[rng.nextInt(0, pal.length - 1)];
}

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

interface BuildingMeterSpec {
  wMinM: number;
  wMaxM: number;
  hMinM: number;
  hMaxM: number;
  gapMinM: number;
  gapMaxM: number;
  minSepM: number;
  lShapeChance: number;
  skipChance: number;
}

/**
 * Calibrated real-world physical building dimensions in meters (Contract ②):
 *   - Ordinary residential / suburb house: 10m ~ 18m W × 8m ~ 14m D
 *   - Commercial shop / workshop / dock warehouse: 18m ~ 34m W × 12m ~ 22m D
 *   - Noble manor / palace core courtyard: 32m ~ 65m W × 20m ~ 42m D
 */
function getBuildingMeterSpec(
  kind: StreetBlockKind,
  ringRole: CityLandmarkRingHint | undefined,
  prosperity: CityProsperityTier,
  isSuburb = false,
): BuildingMeterSpec {
  const isMetropolis = prosperity === 'metropolis';
  const isBustling = prosperity === 'bustling';

  if (isSuburb) {
    return {
      wMinM: isMetropolis ? 10.5 : 11.2,
      wMaxM: isMetropolis ? 16.5 : 17.5,
      hMinM: isMetropolis ? 8.2 : 8.6,
      hMaxM: isMetropolis ? 12.6 : 13.4,
      gapMinM: isMetropolis ? 1.8 : 2.6,
      gapMaxM: isMetropolis ? 4.2 : 5.6,
      minSepM: 1.5,
      lShapeChance: 0.08,
      skipChance: isMetropolis ? 0.03 : 0.06,
    };
  }

  if (kind === 'plaza') {
    return {
      wMinM: 16,
      wMaxM: 26,
      hMinM: 14,
      hMaxM: 22,
      gapMinM: 4,
      gapMaxM: 8,
      minSepM: 3,
      lShapeChance: 0,
      skipChance: 0,
    };
  }

  if (kind === 'farm') {
    return {
      wMinM: 12,
      wMaxM: 17.5,
      hMinM: 8.5,
      hMaxM: 13,
      gapMinM: 6,
      gapMaxM: 12,
      minSepM: 4,
      lShapeChance: 0,
      skipChance: 0,
    };
  }

  if (kind === 'core') {
    const isPalace = ringRole === 'palace';
    return {
      wMinM: isPalace ? 38 : 33,
      wMaxM: isPalace ? 62 : 56,
      hMinM: isPalace ? 24 : 21,
      hMaxM: isPalace ? 40 : 35,
      gapMinM: isPalace ? 8 : 5.5,
      gapMaxM: isPalace ? 16 : 11,
      minSepM: 3.5,
      lShapeChance: 0.24,
      skipChance: isPalace ? 0.08 : 0.05,
    };
  }

  if (kind === 'dock') {
    return {
      wMinM: 21,
      wMaxM: 33,
      hMinM: 12.5,
      hMaxM: 20,
      gapMinM: 3.2,
      gapMaxM: 6.5,
      minSepM: 2.4,
      lShapeChance: 0.06,
      skipChance: 0.04,
    };
  }

  if (kind === 'workshop') {
    return {
      wMinM: 19,
      wMaxM: 31,
      hMinM: 12.5,
      hMaxM: 19.5,
      gapMinM: isMetropolis ? 2.2 : 3.2,
      gapMaxM: isMetropolis ? 4.8 : 6.4,
      minSepM: 2.0,
      lShapeChance: 0.14,
      skipChance: isMetropolis ? 0.02 : 0.05,
    };
  }

  if (kind === 'commercial') {
    return {
      wMinM: 18,
      wMaxM: isMetropolis ? 26.5 : 28.5,
      hMinM: 12,
      hMaxM: isMetropolis ? 17.5 : 18.5,
      gapMinM: isMetropolis ? 1.5 : 2.2,
      gapMaxM: isMetropolis ? 3.2 : 4.6,
      minSepM: 1.6,
      lShapeChance: 0.2,
      skipChance: isMetropolis ? 0.015 : 0.035,
    };
  }

  // Ordinary residential rowhouses / townhouses: strictly 10m ~ 18m W × 8m ~ 14m D
  const innerBonus = ringRole === 'inner' ? 1.2 : 0;
  return {
    wMinM: (isMetropolis ? 10.5 : isBustling ? 11.0 : 11.5) + innerBonus * 0.5,
    wMaxM: Math.min(17.8, (isMetropolis ? 16.0 : isBustling ? 16.6 : 17.5) + innerBonus),
    hMinM: (isMetropolis ? 8.2 : isBustling ? 8.5 : 8.8) + innerBonus * 0.4,
    hMaxM: Math.min(13.8, (isMetropolis ? 12.2 : isBustling ? 12.8 : 13.5) + innerBonus * 0.6),
    gapMinM: isMetropolis ? 1.1 : isBustling ? 1.5 : 3.0,
    gapMaxM: isMetropolis ? 2.4 : isBustling ? 3.2 : 5.8,
    minSepM: isMetropolis ? 1.1 : isBustling ? 1.4 : 2.2,
    lShapeChance: 0.12,
    skipChance: isMetropolis ? 0.015 : isBustling ? 0.035 : 0.1,
  };
}

interface WallConstraintEntry {
  ring: PolygonCache;
  thickness: number;
  segments: Float64Array[];
  towers: Vec2[];
  moatOuter?: PolygonCache;
  moatInner?: PolygonCache;
}

function buildWallSegmentArrays(wall: StreetWallRing): Float64Array[] {
  const polys =
    wall.segments && wall.segments.length > 0
      ? wall.segments
      : [wall.outerRing];
  const out: Float64Array[] = [];
  for (let p = 0; p < polys.length; p += 1) {
    const poly = polys[p];
    if (poly.length < 2) continue;
    const isClosedRing = wall.segments === undefined || wall.segments.length === 0;
    const pts = isClosedRing ? stripClosingDuplicate(poly) : poly;
    const edgeCount = isClosedRing ? pts.length : pts.length - 1;
    if (edgeCount <= 0) continue;
    const arr = new Float64Array(edgeCount * 4);
    for (let i = 0; i < edgeCount; i += 1) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      arr[i * 4] = a[0];
      arr[i * 4 + 1] = a[1];
      arr[i * 4 + 2] = b[0];
      arr[i * 4 + 3] = b[1];
    }
    out.push(arr);
  }
  return out;
}

function buildWallTowerPoints(wall: StreetWallRing): Vec2[] {
  const towers: Vec2[] = [];
  if (wall.watergateTowers) {
    for (const t of wall.watergateTowers) towers.push(t);
  }
  if (wall.bastions) {
    for (const b of wall.bastions) towers.push(b);
  }
  return towers;
}

interface BuildingPackingConstraints {
  width: number;
  height: number;
  prosperity: CityProsperityTier;
  metersPerUnit: number;
  streetGrid: FlatSpatialGrid<IndexedStreetSegment>;
  waterCaches: readonly PolygonCache[];
  wallEntries: readonly WallConstraintEntry[];
  outerWallCache?: PolygonCache;
  mustStayInsideOuterWall?: boolean;
  mustStayOutsideOuterWall?: boolean;
  footprintGrid: FlatSpatialGrid<PlacedFootprintRecord>;
  placedCount: number;
  maxBuildingsTotal: number;
  nextBuildingSeq: () => number;
}

function createPackingConstraints(
  width: number,
  height: number,
  prosperity: CityProsperityTier,
  metersPerUnit: number,
  streets: readonly StreetSegment[],
  waterFeatures: readonly StreetWaterFeature[],
  walls: readonly StreetWallRing[],
  maxBuildingsTotal: number,
): BuildingPackingConstraints {
  const streetCell = mToUClamped(110, metersPerUnit, 14, 48);
  const bldgCell = mToUClamped(32, metersPerUnit, 5, 24);
  const streetGrid = indexStreetsIntoGrid(streets, width, height, streetCell);
  const waterCaches = waterFeatures.map((wf) => buildPolygonCache(wf.polygon));
  const wallEntries: WallConstraintEntry[] = walls.map((w) => ({
    ring: buildPolygonCache(w.outerRing),
    thickness: w.thickness,
    segments: buildWallSegmentArrays(w),
    towers: buildWallTowerPoints(w),
    ...(w.hasMoat && w.moatOuterRing && w.moatInnerRing
      ? {
          moatOuter: buildPolygonCache(w.moatOuterRing),
          moatInner: buildPolygonCache(w.moatInnerRing),
        }
      : {}),
  }));
  let buildingSeq = 1;
  return {
    width,
    height,
    prosperity,
    metersPerUnit,
    streetGrid,
    waterCaches,
    wallEntries,
    outerWallCache: wallEntries[0]?.ring,
    mustStayInsideOuterWall: wallEntries.length > 0,
    mustStayOutsideOuterWall: false,
    footprintGrid: new FlatSpatialGrid<PlacedFootprintRecord>(width, height, bldgCell),
    placedCount: 0,
    maxBuildingsTotal,
    nextBuildingSeq: () => buildingSeq++,
  };
}

function tryPlaceSingleBuilding(
  bx: number,
  by: number,
  bw: number,
  bh: number,
  angle: number,
  kind: StreetBlockKind,
  ringRole: CityLandmarkRingHint | undefined,
  openZone: readonly Vec2[],
  lShapeChance: number,
  minSepPad: number,
  rng: Prng,
  constraints: BuildingPackingConstraints,
  outBuildings: StreetBuildingFootprint[],
): boolean {
  if (constraints.placedCount >= constraints.maxBuildingsTotal) return false;
  if (bx < 12 || bx > constraints.width - 12 || by < 12 || by > constraints.height - 12) {
    return false;
  }

  const center: Vec2 = [bx, by];
  if (!pointInPolygon(center, openZone)) return false;

  const mpu = constraints.metersPerUnit;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const hw = bw * 0.5;
  const hh = bh * 0.5;
  const radius = Math.hypot(hw, hh);

  // Quick AABB of rotated footprint
  const extX = Math.abs(hw * cos) + Math.abs(hh * sin);
  const extY = Math.abs(hw * sin) + Math.abs(hh * cos);
  const minX = bx - extX;
  const maxX = bx + extX;
  const minY = by - extY;
  const maxY = by + extY;
  if (minX < 8 || maxX > constraints.width - 8 || minY < 8 || maxY > constraints.height - 8) {
    return false;
  }

  const useLShape =
    lShapeChance > 0 &&
    bw >= mToU(18, mpu) &&
    bh >= mToU(12, mpu) &&
    rng.chance(lShapeChance);
  const openPoly = useLShape
    ? createLShapeOpen(bx, by, bw, bh, angle, rng.chance(0.5))
    : createRotatedRectOpen(bx, by, bw, bh, angle);

  // Verify every corner sits cleanly inside zone polygon
  for (let k = 0; k < openPoly.length; k += 1) {
    if (!pointInPolygon(openPoly[k], openZone)) return false;
  }

  // Outer wall containment / exclusion
  if (constraints.outerWallCache) {
    if (constraints.mustStayInsideOuterWall) {
      if (!pointInPolygon(center, constraints.outerWallCache.open)) return false;
    }
    if (constraints.mustStayOutsideOuterWall) {
      if (pointInPolygon(center, constraints.outerWallCache.open)) return false;
    }
  }

  // Clearance from ALL wall ring segments, towers & moats (strict patrol road buffer — ZERO wall-sliced buildings!)
  const minorHalf = Math.min(hw, hh);
  const wallPatrolPad = mToUClamped(5.0, mpu, 1.0, 4.0);
  const moatExtraPad = mToUClamped(3.5, mpu, 0.6, 2.8);
  const towerClearPad = mToUClamped(7.5, mpu, 1.8, 5.5);
  for (let wIdx = 0; wIdx < constraints.wallEntries.length; wIdx += 1) {
    const we = constraints.wallEntries[wIdx];
    const halfWallBuf = we.thickness * 0.56 + wallPatrolPad;
    const wallPad = halfWallBuf + radius;
    if (bboxOverlapsExpanded(we.ring.bbox, minX, minY, maxX, maxY, wallPad)) {
      const bufSq = halfWallBuf * halfWallBuf;
      for (let s = 0; s < we.segments.length; s += 1) {
        const segs = we.segments[s];
        for (let k = 0; k < segs.length; k += 4) {
          const ax = segs[k];
          const ay = segs[k + 1];
          const bx2 = segs[k + 2];
          const by2 = segs[k + 3];
          if (pointToSegDistSq(bx, by, ax, ay, bx2, by2) < bufSq) return false;
          for (let c = 0; c < openPoly.length; c += 1) {
            if (pointToSegDistSq(openPoly[c][0], openPoly[c][1], ax, ay, bx2, by2) < bufSq) {
              return false;
            }
          }
        }
      }
      const towerRadSq = (towerClearPad + radius * 0.85) * (towerClearPad + radius * 0.85);
      for (let t = 0; t < we.towers.length; t += 1) {
        const tw = we.towers[t];
        const dx = bx - tw[0];
        const dy = by - tw[1];
        if (dx * dx + dy * dy < towerRadSq) return false;
      }
    }
    if (we.moatOuter && we.moatInner) {
      if (bboxOverlapsExpanded(we.moatOuter.bbox, minX, minY, maxX, maxY, moatExtraPad)) {
        if (
          pointInPolygon(center, we.moatOuter.open) &&
          !pointInPolygon(center, we.moatInner.open)
        ) {
          return false;
        }
        for (let k = 0; k < openPoly.length; k += 1) {
          if (
            pointInPolygon(openPoly[k], we.moatOuter.open) &&
            !pointInPolygon(openPoly[k], we.moatInner.open)
          ) {
            return false;
          }
        }
      }
    }
  }

  // Water clearance (with fast AABB filter!)
  const waterBankPad = mToUClamped(4.0, mpu, 0.7, 3.0);
  for (let wIdx = 0; wIdx < constraints.waterCaches.length; wIdx += 1) {
    const wc = constraints.waterCaches[wIdx];
    const wPad = minorHalf + waterBankPad + 1.0;
    if (!bboxOverlapsExpanded(wc.bbox, minX, minY, maxX, maxY, wPad)) continue;
    if (pointInPolygon(center, wc.open)) return false;
    for (let k = 0; k < openPoly.length; k += 1) {
      if (pointInPolygon(openPoly[k], wc.open)) return false;
    }
    if (minDistanceToOpenRing(center, wc.open) < minorHalf * 0.9 + waterBankPad) {
      return false;
    }
  }

  // O(1) Street clearance via spatial grid
  const streetEdgeMargin = mToUClamped(2.0, mpu, 0.35, 1.5);
  const streetQueryPad = radius * 0.8 + mToUClamped(22, mpu, 4, 14);
  const hitStreet = constraints.streetGrid.anyInBBox(
    minX - streetQueryPad,
    minY - streetQueryPad,
    maxX + streetQueryPad,
    maxY + streetQueryPad,
    (seg) => {
      const minClear = seg.halfWidth + minorHalf * 0.9 + streetEdgeMargin;
      return pointToSegDistSq(bx, by, seg.ax, seg.ay, seg.bx, seg.by) < minClear * minClear;
    },
  );
  if (hitStreet) return false;

  // O(1) Building overlap via spatial grid + fast 4-axis SAT
  const effectiveSep = Math.max(0.25, minSepPad);
  const candObb = { cx: bx, cy: by, hw, hh, cos, sin };
  const qPad = effectiveSep + 1.0;
  const hitOther = constraints.footprintGrid.anyInBBox(
    minX - qPad,
    minY - qPad,
    maxX + qPad,
    maxY + qPad,
    (other) => {
      if (
        maxX + effectiveSep < other.minX ||
        minX - effectiveSep > other.maxX ||
        maxY + effectiveSep < other.minY ||
        minY - effectiveSep > other.maxY
      ) {
        return false;
      }
      if (!obbOverlapSAT(candObb, other, effectiveSep)) {
        return false;
      }
      if (!useLShape && other.isRect) {
        return true;
      }
      return polygonsOverlapStrict(openPoly, other.openPoly);
    },
  );
  if (hitOther) return false;

  const closedPoly = makeClosedCwPolygon(openPoly);
  const heightTier: 1 | 2 | 3 =
    ringRole === 'palace' || kind === 'core'
      ? 3
      : ringRole === 'inner'
        ? rng.chance(0.28)
          ? 3
          : 2
        : kind === 'commercial' || kind === 'dock'
          ? 2
          : kind === 'residential' && rng.chance(0.24)
            ? 2
            : 1;

  outBuildings.push({
    id: `bldg_${constraints.nextBuildingSeq()}`,
    polygon: closedPoly,
    kind,
    roofColor: pickRoofColorForBuilding(kind, ringRole, rng),
    heightTier,
    ...(ringRole ? { ringRole } : {}),
    ridgeAngle: normalizeRidgeAngle(angle),
  });

  const rec: PlacedFootprintRecord = {
    cx: bx,
    cy: by,
    hw,
    hh,
    cos,
    sin,
    radius,
    minX,
    minY,
    maxX,
    maxY,
    isRect: !useLShape,
    openPoly,
    stamp: 0,
  };
  constraints.footprintGrid.insert(minX, minY, maxX, maxY, rec);
  constraints.placedCount += 1;
  return true;
}

/**
 * Packs shoulder-to-shoulder tangent-aligned true-scale rowhouses along EVERY street-facing
 * edge of a block, derived strictly from `realMeters / metersPerUnit`.
 */
function packPerimeterRowhouses(
  zonePoly: readonly Vec2[],
  kind: StreetBlockKind,
  ringRole: CityLandmarkRingHint | undefined,
  rng: Prng,
  constraints: BuildingPackingConstraints,
  maxForZone: number,
  treesOut?: StreetTreeDot[],
  options?: { isSuburb?: boolean; spreadStrideMultiplier?: number },
): StreetBuildingFootprint[] {
  if (kind === 'park' || maxForZone <= 0) return [];
  const openZone = stripClosingDuplicate(zonePoly);
  const mpu = constraints.metersPerUnit;
  const minZoneArea = Math.max(24, mToU(22, mpu) * mToU(22, mpu));
  const area = polygonArea(openZone);
  if (openZone.length < 3 || area < minZoneArea) return [];

  const buildings: StreetBuildingFootprint[] = [];
  const spec = getBuildingMeterSpec(kind, ringRole, constraints.prosperity, options?.isSuburb === true);

  if (kind === 'plaza') {
    const [zcx, zcy] = polygonCentroid(openZone);
    tryPlaceSingleBuilding(
      zcx,
      zcy,
      mToUClamped(rng.range(spec.wMinM, spec.wMaxM), mpu, 2.5, 42),
      mToUClamped(rng.range(spec.hMinM, spec.hMaxM), mpu, 2.2, 36),
      0,
      'plaza',
      ringRole,
      openZone,
      0,
      Math.max(0.4, mToU(spec.minSepM, mpu)),
      rng,
      constraints,
      buildings,
    );
    return buildings;
  }

  // Farm parcels: place 0-2 rustic farmhouses near edge instead of full perimeter packing
  if (kind === 'farm') {
    const [zcx, zcy] = polygonCentroid(openZone);
    const n = openZone.length;
    for (let attempt = 0; attempt < Math.min(n, 3) && buildings.length < maxForZone; attempt += 1) {
      const a = openZone[attempt];
      const b = openZone[(attempt + 1) % n];
      const angle = Math.atan2(b[1] - a[1], b[0] - a[0]);
      const t = rng.range(0.28, 0.72);
      const px = a[0] + (b[0] - a[0]) * t;
      const py = a[1] + (b[1] - a[1]) * t;
      const bx = px + (zcx - px) * 0.34;
      const by = py + (zcy - py) * 0.34;
      tryPlaceSingleBuilding(
        bx,
        by,
        mToUClamped(rng.range(spec.wMinM, spec.wMaxM), mpu, 2.2, 26),
        mToUClamped(rng.range(spec.hMinM, spec.hMaxM), mpu, 1.7, 18),
        angle,
        'farm',
        ringRole,
        openZone,
        0,
        Math.max(0.6, mToU(spec.minSepM, mpu)),
        rng,
        constraints,
        buildings,
      );
    }
    return buildings;
  }

  const isMetropolis = constraints.prosperity === 'metropolis';
  const isBustling = constraints.prosperity === 'bustling';

  const wMin = mToUClamped(spec.wMinM, mpu, 1.8, 70);
  const wMax = mToUClamped(spec.wMaxM, mpu, wMin + 0.3, 95);
  const hMin = mToUClamped(spec.hMinM, mpu, 1.4, 48);
  const hMax = mToUClamped(spec.hMaxM, mpu, hMin + 0.25, 65);
  const strideMul = Math.max(1, options?.spreadStrideMultiplier ?? 1);
  const gapMin = mToU(spec.gapMinM, mpu) * strideMul;
  const gapMax = mToU(spec.gapMaxM, mpu) * strideMul;
  const minSepPad = Math.max(0.25, mToU(spec.minSepM, mpu));
  const lShapeChance = spec.lShapeChance;
  const skipChance = spec.skipChance;
  const edgePad = mToUClamped(2.5, mpu, 0.4, 2.5);
  const baseSetback = mToUClamped(1.8, mpu, 0.3, 1.8);

  const packAlongRing = (
    ringOpen: readonly Vec2[],
    scaleW: number,
    scaleH: number,
    setback: number,
    allowCornerL: boolean,
  ) => {
    const n = ringOpen.length;
    for (let e = 0; e < n; e += 1) {
      if (
        buildings.length >= maxForZone ||
        constraints.placedCount >= constraints.maxBuildingsTotal
      ) {
        break;
      }
      const p0 = ringOpen[e];
      const p1 = ringOpen[(e + 1) % n];
      const dx = p1[0] - p0[0];
      const dy = p1[1] - p0[1];
      const edgeLen = Math.hypot(dx, dy);
      if (edgeLen < wMin * scaleW + edgePad * 1.5) continue;

      const tx = dx / edgeLen;
      const ty = dy / edgeLen;
      // Positive-winding ring in Y-down space -> inward normal is (-ty, +tx)
      const inX = -ty;
      const inY = tx;
      const edgeAngle = Math.atan2(ty, tx);

      let cursor = edgePad;
      while (
        cursor + wMin * scaleW * 0.85 <= edgeLen - edgePad &&
        buildings.length < maxForZone &&
        constraints.placedCount < constraints.maxBuildingsTotal
      ) {
        const bw = rng.range(wMin * scaleW, wMax * scaleW);
        const bh = rng.range(hMin * scaleH, hMax * scaleH);
        const remaining = edgeLen - edgePad - cursor;
        const actualW = Math.min(bw, remaining);
        if (actualW < wMin * scaleW * 0.82) break;

        if (!rng.chance(skipChance)) {
          const cornerDist = mToUClamped(14, mpu, 2.5, 12);
          const isCorner = cursor < cornerDist || remaining - actualW < cornerDist;
          const cornerL = allowCornerL && isCorner ? Math.max(lShapeChance, 0.32) : lShapeChance;
          const midS = cursor + actualW * 0.5;
          const depthOffset = setback + bh * 0.5;
          const bx = p0[0] + tx * midS + inX * depthOffset;
          const by = p0[1] + ty * midS + inY * depthOffset;

          const placed = tryPlaceSingleBuilding(
            bx,
            by,
            actualW,
            bh,
            edgeAngle,
            kind,
            ringRole,
            openZone,
            cornerL,
            minSepPad,
            rng,
            constraints,
            buildings,
          );
          if (!placed && actualW > wMin * 1.15) {
            const trimW = Math.max(wMin * 0.94, actualW * 0.84);
            const trimH = Math.max(hMin * 0.94, bh * 0.88);
            const tDepth = setback + trimH * 0.5 + mToUClamped(1.2, mpu, 0.2, 1.0);
            tryPlaceSingleBuilding(
              p0[0] + tx * (cursor + trimW * 0.5) + inX * tDepth,
              p0[1] + ty * (cursor + trimW * 0.5) + inY * tDepth,
              trimW,
              trimH,
              edgeAngle,
              kind,
              ringRole,
              openZone,
              0,
              minSepPad,
              rng,
              constraints,
              buildings,
            );
          }
        }
        cursor += actualW + rng.range(gapMin, gapMax);
      }
    }
  };

  // Pass 1: Continuous perimeter rowhouses along every street-facing edge
  packAlongRing(openZone, 1.0, 1.0, baseSetback, true);

  // Pass 2: Inner courtyard row + courtyard garden trees
  const innerAreaGate = Math.max(400, mToU(55, mpu) * mToU(55, mpu));
  if (area > innerAreaGate && buildings.length < maxForZone) {
    const innerFactors = isMetropolis ? [0.64, 0.38] : isBustling ? [0.6] : [];
    for (const inf of innerFactors) {
      if (buildings.length >= maxForZone || constraints.placedCount >= constraints.maxBuildingsTotal) {
        break;
      }
      const innerRingClosed = shrinkPolygon(openZone, inf);
      const innerOpen = stripClosingDuplicate(innerRingClosed);
      if (innerOpen.length >= 3 && polygonArea(innerOpen) > minZoneArea * 2.2) {
        packAlongRing(innerOpen, 0.94, 0.92, baseSetback * 0.85, false);
      }
    }
    const [zcx, zcy] = polygonCentroid(openZone);
    if (pointInPolygon([zcx, zcy], openZone)) {
      if (treesOut && rng.chance(ringRole === 'palace' ? 0.72 : 0.3)) {
        const treeClear = mToUClamped(14, mpu, 2.5, 10);
        const hitBldg = constraints.footprintGrid.anyInBBox(
          zcx - treeClear,
          zcy - treeClear,
          zcx + treeClear,
          zcy + treeClear,
          (other) => dist([zcx, zcy], [other.cx, other.cy]) < other.radius + mToUClamped(9, mpu, 1.5, 7),
        );
        if (!hitBldg) {
          treesOut.push({
            position: roundPt(zcx, zcy),
            radius: mToUClamped(rng.range(4.5, 7.5), mpu, 1.0, 6.8),
            kind: 'park',
          });
        }
      }
    }
  }

  return buildings;
}

/**
 * Evenly distributes stored true-scale anchor buildings across ALL urban sub-blocks so every
 * neighborhood has balanced stored skeletons while serialized JSON stays strictly `< 800 KB`.
 */
function packSkeletonBuildingsAcrossDrafts(
  draftZones: readonly SubdividedZoneDraft[],
  constraints: BuildingPackingConstraints,
  hasSuburbReserve: boolean,
  rng: Prng,
  treesOut?: StreetTreeDot[],
): StreetBlockZone[] {
  const isMetropolis = constraints.prosperity === 'metropolis';
  const isBustling = constraints.prosperity === 'bustling';
  const suburbReserve = hasSuburbReserve
    ? isMetropolis
      ? 110
      : isBustling
        ? 64
        : 28
    : 0;
  const urbanBudget = Math.max(40, constraints.maxBuildingsTotal - suburbReserve);

  const buildableInfos = draftZones.map((d) => {
    const open = stripClosingDuplicate(d.polygon);
    const area = d.kind === 'park' || d.kind === 'plaza' || d.kind === 'farm' ? 0 : polygonArea(open);
    const weight = area > 0 ? Math.sqrt(area) : 0;
    let perimeter = 0;
    if (area > 0) {
      for (let i = 0; i < open.length; i += 1) {
        perimeter += dist(open[i], open[(i + 1) % open.length]);
      }
    }
    return { draft: d, area, weight, perimeter };
  });

  let totalWeight = 0;
  let buildableCount = 0;
  for (const info of buildableInfos) {
    if (info.weight > 0) {
      totalWeight += info.weight;
      buildableCount += 1;
    }
  }

  const blocks: StreetBlockZone[] = new Array<StreetBlockZone>(draftZones.length);
  const prevMax = constraints.maxBuildingsTotal;
  constraints.maxBuildingsTotal = Math.min(prevMax, urbanBudget);

  // First pass: plazas & parks
  for (let i = 0; i < buildableInfos.length; i += 1) {
    const { draft } = buildableInfos[i];
    if (draft.kind === 'plaza' || draft.kind === 'park') {
      const bldgs = packPerimeterRowhouses(
        draft.polygon,
        draft.kind,
        draft.ringRole,
        rng,
        constraints,
        draft.kind === 'plaza' ? 1 : 0,
        treesOut,
      );
      blocks[i] = {
        id: draft.id,
        name: draft.name,
        kind: draft.kind,
        polygon: draft.polygon,
        buildings: bldgs,
      };
    }
  }

  // Second pass: evenly distributed true-scale anchor buildings across ALL urban sub-blocks
  const avgPerBlock = buildableCount > 0 ? urbanBudget / buildableCount : 4;
  for (let i = 0; i < buildableInfos.length; i += 1) {
    const info = buildableInfos[i];
    const { draft } = info;
    if (blocks[i]) continue;

    const remainingBlocks = Math.max(1, buildableCount - i);
    const remainingBudget = Math.max(0, constraints.maxBuildingsTotal - constraints.placedCount);
    const fairShare =
      totalWeight > 0
        ? Math.round(((urbanBudget * info.weight) / totalWeight) * 1.15)
        : Math.ceil(avgPerBlock);
    const quota =
      remainingBudget <= 0
        ? 0
        : clamp(fairShare, 2, Math.max(3, Math.min(28, Math.ceil(remainingBudget / Math.max(1, remainingBlocks * 0.25)))));

    // Spread anchor buildings gently around all edges of the block when quota is compact
    const spec = getBuildingMeterSpec(draft.kind, draft.ringRole, constraints.prosperity, false);
    const approxStepU = mToU((spec.wMinM + spec.wMaxM) * 0.5 + spec.gapMinM, constraints.metersPerUnit);
    const desiredSpacing = quota > 0 ? info.perimeter / Math.max(1, quota) : approxStepU;
    const spreadMul =
      quota <= 10 && approxStepU > 0.5
        ? clamp(desiredSpacing / Math.max(approxStepU, 1) * 0.65, 1.0, 4.5)
        : 1.0;

    const bldgs = packPerimeterRowhouses(
      draft.polygon,
      draft.kind,
      draft.ringRole,
      rng,
      constraints,
      quota,
      treesOut,
      { spreadStrideMultiplier: spreadMul },
    );
    blocks[i] = {
      id: draft.id,
      name: draft.name,
      kind: draft.kind,
      polygon: draft.polygon,
      buildings: bldgs,
    };
  }

  // Restore full budget so gate suburbs & farmhouses can use the reserved quota
  constraints.maxBuildingsTotal = prevMax;
  return blocks;
}

/* -------------------------------------------------------------------------- */
/* 4. Recursive Alley Subdivision (180–420+ Realistic Fine Urban Sub-Blocks)  */
/* -------------------------------------------------------------------------- */

interface SubdividedZoneDraft {
  id: string;
  name: string;
  kind: StreetBlockKind;
  ringRole?: CityLandmarkRingHint;
  polygon: Vec2[];
}

function subdivideBlockRecursively(
  polygon: Vec2[],
  idPrefix: string,
  name: string,
  kind: StreetBlockKind,
  ringRole: CityLandmarkRingHint | undefined,
  prosperity: CityProsperityTier,
  cityScale: CityScaleTier,
  metersPerUnit: number,
  orthogonalBias: boolean,
  alleysOut: StreetSegment[],
  alleySeq: { value: number },
  rng: Prng,
  depth = 0,
): SubdividedZoneDraft[] {
  if (kind === 'plaza' || kind === 'park' || kind === 'farm') {
    return [{ id: idPrefix, name, kind, ...(ringRole ? { ringRole } : {}), polygon }];
  }

  const isMegacity = cityScale === 'megacity';
  const isGrand = cityScale === 'grand_city';
  const maxDepth = isMegacity ? 5 : isGrand ? 5 : 3;
  const splitAreaThreshold = isMegacity
    ? prosperity === 'quiet'
      ? 3600
      : 2700
    : isGrand
      ? prosperity === 'quiet'
        ? 3000
        : 2200
      : prosperity === 'quiet'
        ? 6200
        : 4400;
  const minChildArea = isMegacity ? 780 : isGrand ? 640 : 1350;
  const minSpan = isMegacity ? 20 : isGrand ? 19 : 28;
  const minThickness = isMegacity ? 22 : isGrand ? 21 : 30;

  const open = stripClosingDuplicate(polygon);
  const area = polygonArea(open);
  if (depth >= maxDepth || open.length < 3 || area < splitAreaThreshold) {
    return [{ id: idPrefix, name, kind, ...(ringRole ? { ringRole } : {}), polygon }];
  }

  // Find longest bounding axis via longest edge (or axis-aligned for imperial_grid)
  let cutAxisAngle = 0;
  const [minX, minY, maxX, maxY] = computeBBox(open);
  const spanX = maxX - minX;
  const spanY = maxY - minY;
  if (Math.min(spanX, spanY) < minSpan) {
    return [{ id: idPrefix, name, kind, ...(ringRole ? { ringRole } : {}), polygon }];
  }

  if (orthogonalBias) {
    // Cut perpendicular to longer side cleanly along N-S or E-W
    cutAxisAngle = spanX >= spanY ? Math.PI * 0.5 : 0;
  } else {
    let bestEdgeLen = 0;
    let bestEdgeAngle = 0;
    for (let i = 0; i < open.length; i += 1) {
      const a = open[i];
      const b = open[(i + 1) % open.length];
      const l = dist(a, b);
      if (l > bestEdgeLen) {
        bestEdgeLen = l;
        bestEdgeAngle = Math.atan2(b[1] - a[1], b[0] - a[0]);
      }
    }
    // Cut across the longest edge with gentle medieval organic skew
    cutAxisAngle = bestEdgeAngle + Math.PI * 0.5 + rng.range(-0.14, 0.14);
  }

  const [cx, cy] = polygonCentroid(open);
  const dirX = Math.cos(cutAxisAngle);
  const dirY = Math.sin(cutAxisAngle);
  const normX = -dirY;
  const normY = dirX;

  // Offset cut point slightly off centroid along normal
  let minProj = Infinity;
  let maxProj = -Infinity;
  for (const pt of open) {
    const p = (pt[0] - cx) * normX + (pt[1] - cy) * normY;
    if (p < minProj) minProj = p;
    if (p > maxProj) maxProj = p;
  }
  const thickness = maxProj - minProj;
  if (thickness < minThickness) {
    return [{ id: idPrefix, name, kind, ...(ringRole ? { ringRole } : {}), polygon }];
  }

  const t = orthogonalBias ? rng.range(0.46, 0.54) : rng.range(0.4, 0.6);
  const cutProj = minProj + thickness * t;
  const cutPx = cx + normX * cutProj;
  const cutPy = cy + normY * cutProj;
  // True-scale alley width: 5m ~ 9m (`realMeters / metersPerUnit`)
  const alleyWidthM = prosperity === 'metropolis' ? 6.5 : prosperity === 'bustling' ? 7.2 : 8.0;
  const alleyWidthU = Math.round(mToUClamped(alleyWidthM, metersPerUnit, 0.9, 6.5) * 100) / 100;
  const halfAlley = alleyWidthU * 0.5 + mToUClamped(1.5, metersPerUnit, 0.25, 1.5);

  const leftOpen = clipPolygonHalfPlane(
    open,
    cutPx + normX * halfAlley,
    cutPy + normY * halfAlley,
    normX,
    normY,
  );
  const rightOpen = clipPolygonHalfPlane(
    open,
    cutPx - normX * halfAlley,
    cutPy - normY * halfAlley,
    -normX,
    -normY,
  );

  if (
    leftOpen.length < 3 ||
    rightOpen.length < 3 ||
    polygonArea(leftOpen) < minChildArea ||
    polygonArea(rightOpen) < minChildArea
  ) {
    return [{ id: idPrefix, name, kind, ...(ringRole ? { ringRole } : {}), polygon }];
  }

  const alleyEnds = clipOpenPolyByLineSegmentEndpoints(open, cutPx, cutPy, dirX, dirY);
  const minAlleyLenU = mToUClamped(40, metersPerUnit, 8, 22);
  if (alleyEnds && dist(alleyEnds[0], alleyEnds[1]) >= minAlleyLenU) {
    alleysOut.push({
      id: `st_alley_${alleySeq.value++}`,
      kind: 'alley',
      points: [alleyEnds[0], alleyEnds[1]],
      width: alleyWidthU,
    });
  }

  const leftClosed = makeClosedCwPolygon(leftOpen);
  const rightClosed = makeClosedCwPolygon(rightOpen);
  return [
    ...subdivideBlockRecursively(
      leftClosed,
      `${idPrefix}_a`,
      name,
      kind,
      ringRole,
      prosperity,
      cityScale,
      metersPerUnit,
      orthogonalBias,
      alleysOut,
      alleySeq,
      rng,
      depth + 1,
    ),
    ...subdivideBlockRecursively(
      rightClosed,
      `${idPrefix}_b`,
      name,
      kind,
      ringRole,
      prosperity,
      cityScale,
      metersPerUnit,
      orthogonalBias,
      alleysOut,
      alleySeq,
      rng,
      depth + 1,
    ),
  ];
}

/* -------------------------------------------------------------------------- */
/* 5. Cardinal / Anchor Helpers & Multi-Ring Wall Builder                     */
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

  const candidateEdges: BoundaryAnchorEdge[] = ['south', 'north', 'west', 'east'].filter(
    (e): e is BoundaryAnchorEdge => e !== excludedEdge,
  );
  for (const edge of candidateEdges) {
    if (list.length >= minApproaches) break;
    if (usedEdges.has(edge)) continue;
    const offset = rng.range(0.42, 0.58);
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

function computeWallBastions(
  outerRing: readonly Vec2[],
  gates: readonly StreetWallGate[],
  spacing: number,
  waterPolys: readonly Vec2[][] = [],
  gateClearance = 22,
): Vec2[] {
  const open = stripClosingDuplicate(outerRing);
  const n = open.length;
  if (n < 3) return [];
  const bastions: Vec2[] = [];

  const canAdd = (pt: Vec2): boolean => {
    if (gates.some((g) => dist(g.position, pt) < gateClearance)) return false;
    if (bastions.some((b) => dist(b, pt) < spacing * 0.65)) return false;
    if (waterPolys.some((wp) => pointInPolygon(pt, wp))) return false;
    return true;
  };

  for (let i = 0; i < n; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % n];
    if (canAdd(a)) bastions.push(roundPt(a[0], a[1]));
    const segLen = dist(a, b);
    if (segLen >= spacing * 1.45) {
      const steps = Math.floor(segLen / spacing);
      for (let s = 1; s < steps; s += 1) {
        const t = s / steps;
        const mid = roundPt(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t);
        if (canAdd(mid)) bastions.push(mid);
      }
    }
  }
  return bastions;
}

/**
 * Generates a monumental Chang'an / Roman rectilinear (subtle-trapezoid) wall ring
 * with intermediate bastion vertices along each side (length >= 16).
 */
function buildImperialRectPerimeter(
  cx: number,
  cy: number,
  halfW: number,
  halfH: number,
  width: number,
  height: number,
  trapezoidTaper = 0.025,
  cornerBevel = 14,
): Vec2[] {
  const topHW = halfW * (1 - trapezoidTaper);
  const botHW = halfW * (1 + trapezoidTaper * 0.6);
  const xTopL = clamp(cx - topHW, 36, width - 36);
  const xTopR = clamp(cx + topHW, 36, width - 36);
  const xBotR = clamp(cx + botHW, 36, width - 36);
  const xBotL = clamp(cx - botHW, 36, width - 36);
  const yTop = clamp(cy - halfH, 36, height - 36);
  const yBot = clamp(cy + halfH, 36, height - 36);
  const bev = Math.min(cornerBevel, halfW * 0.14, halfH * 0.14);

  const corners: Vec2[] = [
    [xTopL + bev, yTop],
    [xTopR - bev, yTop],
    [xTopR, yTop + bev],
    [xBotR, yBot - bev],
    [xBotR - bev, yBot],
    [xBotL + bev, yBot],
    [xBotL, yBot - bev],
    [xTopL, yTop + bev],
  ];

  // Subdivide the 4 long sides so outerRing has >= 16 vertices for crisp bastions & moats
  const subdivided: Vec2[] = [];
  for (let i = 0; i < corners.length; i += 1) {
    const a = corners[i];
    const b = corners[(i + 1) % corners.length];
    subdivided.push(a);
    const len = dist(a, b);
    if (len > 140) {
      const divs = Math.min(4, Math.max(2, Math.round(len / 180)));
      for (let k = 1; k < divs; k += 1) {
        const t = k / divs;
        subdivided.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
      }
    }
  }
  return makeClosedCwPolygon(subdivided);
}

interface BuiltMultiRingResult {
  walls: StreetWallRing[];
  outerGateEntries: Array<{ approach: ApproachSpec; gate: StreetWallGate }>;
  innerRingPoly?: Vec2[];
  palaceRingPoly?: Vec2[];
}

function buildMultiRingWalls(
  outerPerimeter: Vec2[],
  center: Vec2,
  innerCenter: Vec2,
  approaches: readonly ApproachSpec[],
  config: ResolvedCityConfig,
  width: number,
  height: number,
  waterPolys: readonly Vec2[][],
  customInnerRing?: Vec2[],
  customPalaceRing?: Vec2[],
): BuiltMultiRingResult {
  const [cx, cy] = center;

  const sortedApproaches = approaches
    .map((app) => ({
      ...app,
      angle: Math.atan2(app.position[1] - cy, app.position[0] - cx),
    }))
    .sort((a, b) => a.angle - b.angle);

  if (config.wallRings === 0) {
    return { walls: [], outerGateEntries: [] };
  }

  const mpu = config.metersPerUnit;
  // Ring 0: Outer Wall (always matches ALL external boundaryAnchors precisely!)
  // True physical thickness: 16m ~ 18m (strictly inside 12m ~ 22m, <= 28m!)
  const outerThicknessM = config.wallRings === 3 ? 16 : config.wallRings === 2 ? 17 : 18;
  const outerThickness = Math.round(mToUClamped(outerThicknessM, mpu, 2.4, 20) * 100) / 100;
  const outerGates: StreetWallGate[] = [];
  const outerGateEntries: Array<{ approach: ApproachSpec; gate: StreetWallGate }> = [];

  for (let i = 0; i < sortedApproaches.length; i += 1) {
    const app = sortedApproaches[i];
    const hit = intersectRayWithClosedPolygon(center, app.position, outerPerimeter);
    if (!hit) continue;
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
      id: `gate_outer_${i}`,
      name: gateName,
      position: hit.point,
      angle: Math.round(hit.outwardAngle * 1000) / 1000,
      ...(app.anchorId ? { anchorId: app.anchorId } : {}),
      kind: gateKind,
    };
    outerGates.push(gate);
    outerGateEntries.push({ approach: app, gate });
  }

  const outerHasMoat =
    config.includeMoat &&
    config.morphology !== 'crescent_harbor' &&
    config.morphology !== 'canal_venice';
  // True physical moat width: 40m (strictly inside 28m ~ 50m!)
  const outerBermU = mToUClamped(6, mpu, 1.0, 5);
  const outerMoatWidthU = mToUClamped(40, mpu, 6.0, 24);
  const outerMoatInner = outerHasMoat
    ? offsetClosedPolygon(outerPerimeter, outerThickness * 0.55 + outerBermU, width, height)
    : undefined;
  const outerMoatOuter = outerHasMoat
    ? offsetClosedPolygon(
        outerPerimeter,
        outerThickness * 0.55 + outerBermU + outerMoatWidthU,
        width,
        height,
      )
    : undefined;

  const outerBastionSpacing = mToUClamped(260, mpu, 48, 92);
  const gateClearU = mToUClamped(48, mpu, 12, 26);

  const snapGatesToDrySegments = (
    gates: StreetWallGate[],
    segments: readonly Vec2[][],
    towers: readonly Vec2[],
    keepAnchorBound: boolean,
  ): StreetWallGate[] => {
    const dryCandidates: Vec2[] = [];
    for (const tw of towers) dryCandidates.push(tw);
    for (const seg of segments) {
      for (const pt of seg) dryCandidates.push(pt);
    }
    const out: StreetWallGate[] = [];
    for (const g of gates) {
      const inWater = waterPolys.some((wp) => wp.length >= 3 && pointInPolygon(g.position, wp));
      if (!inWater) {
        out.push(g);
        continue;
      }
      if (!keepAnchorBound && !g.anchorId) continue;
      if (g.anchorId && g.kind !== 'harbor_gate') {
        // Preserve exact external anchor bearing on wall gate metadata; wall.segments stays strictly dry
        out.push(g);
        continue;
      }
      // Snap non-anchor wet gate to nearest dry wall bank / watergate point
      let bestPt: Vec2 | null = null;
      let bestD = Infinity;
      for (const cand of dryCandidates) {
        if (waterPolys.some((wp) => wp.length >= 3 && pointInPolygon(cand, wp))) continue;
        const d = dist(g.position, cand);
        if (d < bestD) {
          bestD = d;
          bestPt = cand;
        }
      }
      if (bestPt) {
        out.push({
          ...g,
          position: roundPt(bestPt[0], bestPt[1]),
          angle: Math.round(Math.atan2(bestPt[1] - cy, bestPt[0] - cx) * 1000) / 1000,
        });
      } else if (g.anchorId) {
        out.push(g);
      }
    }
    return out;
  };

  const outerClip = clipWallRingAtWater(outerPerimeter, waterPolys, Math.max(1.2, outerThickness * 0.45));
  const outerDryGates = snapGatesToDrySegments(
    outerGates,
    outerClip.segments,
    outerClip.watergateTowers,
    true,
  );
  const walls: StreetWallRing[] = [
    {
      outerRing: outerPerimeter,
      gates: outerDryGates,
      thickness: outerThickness,
      ringRole: 'outer',
      label: config.wallRings === 3 ? '外郭城墙' : config.wallRings === 2 ? '外城墙' : '城墙',
      ...(outerHasMoat && outerMoatInner && outerMoatOuter
        ? { hasMoat: true, moatInnerRing: outerMoatInner, moatOuterRing: outerMoatOuter }
        : {}),
      bastions: computeWallBastions(
        outerPerimeter,
        outerDryGates,
        outerBastionSpacing,
        waterPolys,
        gateClearU,
      ),
      segments: outerClip.segments,
      watergateTowers: outerClip.watergateTowers,
    },
  ];

  let innerRingPoly: Vec2[] | undefined;
  let palaceRingPoly: Vec2[] | undefined;

  // Ring 1: Inner Wall (`wallRings === 2` ~52% radius, `wallRings === 3` ~64% radius)
  if (config.wallRings >= 2) {
    const innerScale = config.wallRings === 3 ? 0.64 : 0.53;
    innerRingPoly =
      customInnerRing ??
      shrinkPolygon(outerPerimeter, innerScale, innerCenter);

    // True physical inner wall thickness: 20m (strictly inside 12m ~ 22m!)
    const innerThickness = Math.round(mToUClamped(20, mpu, 3.0, 20) * 100) / 100;
    const innerGates: StreetWallGate[] = [];
    const cardinalDirs: Array<[number, string]> = [
      [Math.PI * 0.5, '内南门'],
      [-Math.PI * 0.5, '内北门'],
      [0, '内东门'],
      [Math.PI, '内西门'],
    ];
    // Align inner gates to incoming arterial bearings when available
    const innerRayTargets: Array<{ target: Vec2; label: string }> =
      sortedApproaches.length >= 3
        ? sortedApproaches.slice(0, 6).map((ap, idx) => ({
            target: ap.position,
            label: `内${EDGE_NAME_ZH[ap.edge]}门${idx >= 4 ? idx - 3 : ''}`,
          }))
        : cardinalDirs.map(([ang, lbl]) => ({
            target: [
              innerCenter[0] + Math.cos(ang) * 1200,
              innerCenter[1] + Math.sin(ang) * 1200,
            ],
            label: lbl,
          }));

    for (let i = 0; i < innerRayTargets.length; i += 1) {
      const hit = intersectRayWithClosedPolygon(
        innerCenter,
        innerRayTargets[i].target,
        innerRingPoly,
      );
      if (!hit) continue;
      if (innerGates.some((g) => dist(g.position, hit.point) < 30)) continue;
      innerGates.push({
        id: `gate_inner_${i}`,
        name: innerRayTargets[i].label,
        position: hit.point,
        angle: Math.round(hit.outwardAngle * 1000) / 1000,
        kind: 'gate',
      });
    }

    const innerHasMoat =
      config.wallRings === 2 &&
      config.includeMoat &&
      config.waterFeatureMode === 'moat_ring';
    const innerBermU = mToUClamped(5, mpu, 0.9, 4);
    const innerMoatWidthU = mToUClamped(32, mpu, 5.2, 20);
    const innerMoatInner = innerHasMoat
      ? offsetClosedPolygon(innerRingPoly, innerThickness * 0.55 + innerBermU, width, height)
      : undefined;
    const innerMoatOuter = innerHasMoat
      ? offsetClosedPolygon(
          innerRingPoly,
          innerThickness * 0.55 + innerBermU + innerMoatWidthU,
          width,
          height,
        )
      : undefined;

    const innerClip = clipWallRingAtWater(innerRingPoly, waterPolys, Math.max(1.2, innerThickness * 0.45));
    const innerDryGates = snapGatesToDrySegments(
      innerGates,
      innerClip.segments,
      innerClip.watergateTowers,
      false,
    );
    walls.push({
      outerRing: innerRingPoly,
      gates: innerDryGates,
      thickness: innerThickness,
      ringRole: 'inner',
      label: '内城墙',
      ...(innerHasMoat && innerMoatInner && innerMoatOuter
        ? { hasMoat: true, moatInnerRing: innerMoatInner, moatOuterRing: innerMoatOuter }
        : {}),
      bastions: computeWallBastions(
        innerRingPoly,
        innerDryGates,
        mToUClamped(200, mpu, 40, 76),
        waterPolys,
        gateClearU,
      ),
      segments: innerClip.segments,
      watergateTowers: innerClip.watergateTowers,
    });
  }

  // Ring 2: Innermost Palace Wall (`wallRings === 3`, ~34% radius)
  if (config.wallRings === 3) {
    palaceRingPoly =
      customPalaceRing ??
      shrinkPolygon(outerPerimeter, 0.34, innerCenter);

    // True physical palace wall thickness: 14m (strictly inside 12m ~ 22m!)
    const palaceThickness = Math.round(mToUClamped(14, mpu, 2.2, 16) * 100) / 100;
    const palaceGates: StreetWallGate[] = [];
    const palaceDirs: Array<[number, string]> = [
      [Math.PI * 0.5, '宫城正南门'],
      [-Math.PI * 0.5, '宫城玄武门'],
      [0, '东华宫门'],
      [Math.PI, '西华宫门'],
    ];
    for (let i = 0; i < palaceDirs.length; i += 1) {
      const [ang, lbl] = palaceDirs[i];
      const hit = intersectRayWithClosedPolygon(
        innerCenter,
        [innerCenter[0] + Math.cos(ang) * 1200, innerCenter[1] + Math.sin(ang) * 1200],
        palaceRingPoly,
      );
      if (!hit) continue;
      palaceGates.push({
        id: `gate_palace_${i}`,
        name: lbl,
        position: hit.point,
        angle: Math.round(hit.outwardAngle * 1000) / 1000,
        kind: 'gate',
      });
    }

    const palaceHasMoat = config.waterFeatureMode !== 'none';
    const palaceBermU = mToUClamped(4.5, mpu, 0.8, 3.5);
    const palaceMoatWidthU = mToUClamped(30, mpu, 4.8, 18);
    const palaceMoatInner = palaceHasMoat
      ? offsetClosedPolygon(palaceRingPoly, palaceThickness * 0.55 + palaceBermU, width, height)
      : undefined;
    const palaceMoatOuter = palaceHasMoat
      ? offsetClosedPolygon(
          palaceRingPoly,
          palaceThickness * 0.55 + palaceBermU + palaceMoatWidthU,
          width,
          height,
        )
      : undefined;

    const palaceClip = clipWallRingAtWater(palaceRingPoly, waterPolys, Math.max(1.0, palaceThickness * 0.45));
    const palaceDryGates = snapGatesToDrySegments(
      palaceGates,
      palaceClip.segments,
      palaceClip.watergateTowers,
      false,
    );
    walls.push({
      outerRing: palaceRingPoly,
      gates: palaceDryGates,
      thickness: palaceThickness,
      ringRole: 'palace',
      label: '宫城墙',
      ...(palaceHasMoat && palaceMoatInner && palaceMoatOuter
        ? { hasMoat: true, moatInnerRing: palaceMoatInner, moatOuterRing: palaceMoatOuter }
        : {}),
      bastions: computeWallBastions(
        palaceRingPoly,
        palaceDryGates,
        mToUClamped(150, mpu, 34, 62),
        waterPolys,
        gateClearU * 0.85,
      ),
      segments: palaceClip.segments,
      watergateTowers: palaceClip.watergateTowers,
    });
  }

  return {
    walls,
    outerGateEntries,
    innerRingPoly,
    palaceRingPoly,
  };
}

/* -------------------------------------------------------------------------- */
/* 6. Water System Generators (River, River-Island, Canal Network, Harbor)    */
/* -------------------------------------------------------------------------- */

function buildThroughRiverFeatures(
  width: number,
  height: number,
  center: Vec2,
  anchors: readonly BoundaryAnchor[],
  config: ResolvedCityConfig,
  rng: Prng,
  passThroughCore: boolean,
): { waterFeatures: StreetWaterFeature[]; riverAngle: number; islandPoly?: Vec2[] } {
  const [cx, cy] = center;
  const riverAnchors = anchors.filter((a) => a.kind === 'river');

  let startPt: Vec2;
  let endPt: Vec2;
  if (riverAnchors.length >= 2) {
    startPt = [riverAnchors[0].position[0], riverAnchors[0].position[1]];
    endPt = [riverAnchors[1].position[0], riverAnchors[1].position[1]];
  } else if (riverAnchors.length === 1) {
    startPt = [riverAnchors[0].position[0], riverAnchors[0].position[1]];
    const oppAngle = riverAnchors[0].angleRad + Math.PI + rng.range(-0.28, 0.28);
    const hit = intersectRayWithClosedPolygon(
      center,
      [cx + Math.cos(oppAngle) * 3000, cy + Math.sin(oppAngle) * 3000],
      [
        [0, 0],
        [width, 0],
        [width, height],
        [0, height],
        [0, 0],
      ],
    );
    endPt = hit ? hit.point : [width, height * 0.65];
  } else if (passThroughCore || config.waterFeatureMode === 'river_island') {
    // Sweeping wide diagonal or WSW -> ENE grand river straight through the urban core
    const horizontalBias = rng.chance(0.75);
    startPt = horizontalBias
      ? [0, height * rng.range(0.46, 0.62)]
      : [width * rng.range(0.24, 0.36), 0];
    endPt = horizontalBias
      ? [width, height * rng.range(0.38, 0.54)]
      : [width * rng.range(0.64, 0.78), height];
  } else {
    // For walled cities with through_river: graceful sinuous river curving across southern/lower flank
    startPt = [0, height * rng.range(0.58, 0.72)];
    endPt = [width, height * rng.range(0.56, 0.72)];
  }

  const riverAngle = Math.atan2(endPt[1] - startPt[1], endPt[0] - startPt[0]);
  const tx = Math.cos(riverAngle);
  const ty = Math.sin(riverAngle);
  const nx = -ty;
  const ny = tx;

  if (config.waterFeatureMode === 'river_island') {
    // Split grand river cleanly around a central almond/elliptical Royal River Island!
    const islandRx = width * (config.cityScale === 'megacity' ? 0.135 : 0.12);
    const islandRy = height * (config.cityScale === 'megacity' ? 0.095 : 0.085);
    const branchOffset = islandRy + 26;
    const branchHalfW = passThroughCore ? 21 : 17;

    const upStart = startPt;
    const upEnd = endPt;
    const splitIn: Vec2 = roundPt(cx - tx * (islandRx * 1.65), cy - ty * (islandRx * 1.65));
    const splitOut: Vec2 = roundPt(cx + tx * (islandRx * 1.65), cy + ty * (islandRx * 1.65));

    const northBranchRaw: Vec2[] = [
      upStart,
      roundPt((upStart[0] + splitIn[0]) * 0.5 + nx * 16, (upStart[1] + splitIn[1]) * 0.5 + ny * 16),
      splitIn,
      roundPt(cx - tx * (islandRx * 0.7) - nx * branchOffset, cy - ty * (islandRx * 0.7) - ny * branchOffset),
      roundPt(cx - nx * (branchOffset * 1.08), cy - ny * (branchOffset * 1.08)),
      roundPt(cx + tx * (islandRx * 0.7) - nx * branchOffset, cy + ty * (islandRx * 0.7) - ny * branchOffset),
      splitOut,
      roundPt((splitOut[0] + upEnd[0]) * 0.5 - nx * 14, (splitOut[1] + upEnd[1]) * 0.5 - ny * 14),
      upEnd,
    ];
    const southBranchRaw: Vec2[] = [
      splitIn,
      roundPt(cx - tx * (islandRx * 0.7) + nx * branchOffset, cy - ty * (islandRx * 0.7) + ny * branchOffset),
      roundPt(cx + nx * (branchOffset * 1.08), cy + ny * (branchOffset * 1.08)),
      roundPt(cx + tx * (islandRx * 0.7) + nx * branchOffset, cy + ty * (islandRx * 0.7) + ny * branchOffset),
      splitOut,
    ];

    const northCenterline = chaikinSmoothOpen(northBranchRaw, 2, width, height).map((p) =>
      roundPt(p[0], p[1]),
    );
    const southCenterline = chaikinSmoothOpen(southBranchRaw, 2, width, height).map((p) =>
      roundPt(p[0], p[1]),
    );

    const northPoly = buildRibbonPolygon(northCenterline, branchHalfW, width, height, (i, n) => {
      const f = i / Math.max(1, n - 1);
      return f < 0.25 || f > 0.75 ? branchHalfW * 1.35 : branchHalfW;
    });
    const southPoly = buildRibbonPolygon(southCenterline, branchHalfW, width, height);

    // Central River Island polygon
    const islandPts: Vec2[] = [];
    for (let i = 0; i < 16; i += 1) {
      const th = (i / 16) * Math.PI * 2;
      const lx = Math.cos(th) * islandRx;
      const ly = Math.sin(th) * islandRy;
      islandPts.push(roundPt(cx + lx * tx + ly * nx, cy + lx * ty + ly * ny));
    }
    const islandPoly = makeClosedCwPolygon(islandPts);

    const features: StreetWaterFeature[] = [];
    if (northPoly.length >= 4) {
      features.push({
        id: 'water_river_north_branch',
        kind: 'river',
        polygon: northPoly,
        centerline: northCenterline,
        bridges: [],
      });
    }
    if (southPoly.length >= 4) {
      features.push({
        id: 'water_river_south_branch',
        kind: 'river',
        polygon: southPoly,
        centerline: southCenterline,
        bridges: [],
      });
    }
    return { waterFeatures: features, riverAngle, islandPoly };
  }

  // Standard sweeping sinuous through-river
  let ctrlX = (startPt[0] + endPt[0]) * 0.5;
  let ctrlY = (startPt[1] + endPt[1]) * 0.5;
  if (!passThroughCore) {
    // Keep palace core dry when river isn't explicitly cutting dead center
    const dMid = dist([ctrlX, ctrlY], center);
    const minCoreClear = config.wallRings >= 3 ? height * 0.21 : height * 0.16;
    if (dMid < minCoreClear) {
      const pushSide = ctrlY >= cy ? 1 : -1;
      ctrlX = clamp(cx + nx * pushSide * minCoreClear * 0.85, 90, width - 90);
      ctrlY = clamp(cy + ny * pushSide * minCoreClear * 1.15, 90, height - 90);
    }
  }

  const sWave = passThroughCore ? rng.range(38, 62) : rng.range(24, 42);
  const rawCenterline: Vec2[] = [
    startPt,
    roundPt(
      startPt[0] * 0.65 + ctrlX * 0.35 + nx * sWave,
      startPt[1] * 0.65 + ctrlY * 0.35 + ny * sWave,
    ),
    roundPt(ctrlX, ctrlY),
    roundPt(
      ctrlX * 0.35 + endPt[0] * 0.65 - nx * sWave * 0.85,
      ctrlY * 0.35 + endPt[1] * 0.65 - ny * sWave * 0.85,
    ),
    endPt,
  ];
  const riverCenterline = chaikinSmoothOpen(rawCenterline, 2, width, height).map((p) =>
    roundPt(p[0], p[1]),
  );
  const riverHalfWidth = passThroughCore
    ? config.cityScale === 'megacity'
      ? 36
      : 30
    : config.cityScale === 'megacity'
      ? 24
      : 20;
  const riverPoly = buildRibbonPolygon(riverCenterline, riverHalfWidth, width, height);

  const waterFeatures: StreetWaterFeature[] =
    riverPoly.length >= 4
      ? [
          {
            id: 'water_city_river',
            kind: 'river',
            polygon: riverPoly,
            centerline: riverCenterline,
            bridges: [],
          },
        ]
      : [];

  return { waterFeatures, riverAngle };
}

function addRiversidePiersToWater(
  wf: StreetWaterFeature,
  shorePoint: Vec2,
  towardWaterAngle: number,
  pierCount = 2,
): void {
  if (!wf.piers) wf.piers = [];
  const perpX = -Math.sin(towardWaterAngle);
  const perpY = Math.cos(towardWaterAngle);
  const dirX = Math.cos(towardWaterAngle);
  const dirY = Math.sin(towardWaterAngle);

  for (let i = 0; i < pierCount; i += 1) {
    const shift = (i - (pierCount - 1) * 0.5) * 20;
    const bx = shorePoint[0] + perpX * shift;
    const by = shorePoint[1] + perpY * shift;
    const len = 18 + (i % 2) * 5;
    const hw = 4.2;
    const pier = makeClosedCwPolygon([
      [bx - perpX * hw, by - perpY * hw],
      [bx + perpX * hw, by + perpY * hw],
      [bx + dirX * len + perpX * hw * 0.85, by + dirY * len + perpY * hw * 0.85],
      [bx + dirX * len - perpX * hw * 0.85, by + dirY * len - perpY * hw * 0.85],
    ]);
    if (pier.length >= 4) {
      wf.piers.push(pier);
    }
  }
}

/* -------------------------------------------------------------------------- */
/* 7. Gate Suburbs, Organic Patchwork Farmlands, Trees, Stalls & Labels       */
/* -------------------------------------------------------------------------- */

function buildGateSuburbs(
  outerWall: StreetWallRing | undefined,
  center: Vec2,
  width: number,
  height: number,
  constraints: BuildingPackingConstraints,
  rng: Prng,
  treesOut?: StreetTreeDot[],
  exitRoads?: readonly Vec2[][],
): StreetBlockZone[] {
  if (!outerWall || outerWall.gates.length === 0) return [];
  const suburbs: StreetBlockZone[] = [];
  const [cx, cy] = center;

  const savedInside = constraints.mustStayInsideOuterWall;
  const savedOutside = constraints.mustStayOutsideOuterWall;
  constraints.mustStayInsideOuterWall = false;
  constraints.mustStayOutsideOuterWall = true;

  const mpu = constraints.metersPerUnit;
  const baseStart =
    outerWall.thickness * 0.8 +
    (outerWall.hasMoat ? mToUClamped(58, mpu, 14, 34) : mToUClamped(18, mpu, 5, 16));
  const roadHalfGap = mToUClamped(13, mpu, 3.2, 10);
  const outerOpen = stripClosingDuplicate(outerWall.outerRing);
  const moatOuterOpen =
    outerWall.hasMoat && outerWall.moatOuterRing
      ? stripClosingDuplicate(outerWall.moatOuterRing)
      : null;

  for (let i = 0; i < outerWall.gates.length; i += 1) {
    const g = outerWall.gates[i];
    if (g.kind === 'harbor_gate') continue;

    // Follow actual gate exit road direction if available, else outward vector from core
    let ux = g.position[0] - cx;
    let uy = g.position[1] - cy;
    const ul = Math.hypot(ux, uy) || 1;
    ux /= ul;
    uy /= ul;

    if (exitRoads && exitRoads.length > 0) {
      let bestDist = Infinity;
      let bestUx = ux;
      let bestUy = uy;
      for (const road of exitRoads) {
        if (road.length < 2) continue;
        // Sample the end closest to the gate
        for (let k = 0; k < road.length - 1; k += 1) {
          const mid: Vec2 = [(road[k][0] + road[k + 1][0]) * 0.5, (road[k][1] + road[k + 1][1]) * 0.5];
          const d = dist(mid, g.position);
          if (d < bestDist && d < 65) {
            const dx = road[k + 1][0] - road[k][0];
            const dy = road[k + 1][1] - road[k][1];
            const dl = Math.hypot(dx, dy) || 1;
            const dotOut = (dx / dl) * ux + (dy / dl) * uy;
            if (Math.abs(dotOut) > 0.35) {
              bestDist = d;
              bestUx = dotOut >= 0 ? dx / dl : -dx / dl;
              bestUy = dotOut >= 0 ? dy / dl : -dy / dl;
            }
          }
        }
      }
      ux = bestUx;
      uy = bestUy;
    }

    const px = -uy;
    const py = ux;
    const baseAngle = Math.atan2(uy, ux);
    const dirZh =
      Math.abs(ux) >= Math.abs(uy)
        ? ux >= 0
          ? '东'
          : '西'
        : uy >= 0
          ? '南'
          : '北';

    const ribbonLen = mToUClamped(rng.range(260, 440), mpu, 82, 165);
    const bendFreq = rng.range(1.6, 2.8);
    const bendAmp = rng.range(6, 18) * (rng.chance(0.5) ? 1 : -1);

    const cottages: StreetBuildingFootprint[] = [];
    const hullLeft: Vec2[] = [];
    const hullRight: Vec2[] = [];
    const targetCottages =
      constraints.prosperity === 'metropolis'
        ? rng.nextInt(14, 22)
        : constraints.prosperity === 'bustling'
          ? rng.nextInt(10, 16)
          : rng.nextInt(5, 9);

    const validOutside = (pt: Vec2): boolean => {
      if (pt[0] < 16 || pt[0] > width - 16 || pt[1] < 16 || pt[1] > height - 16) return false;
      if (pointInOpenPolyXY(pt[0], pt[1], outerOpen)) return false;
      if (moatOuterOpen && pointInOpenPolyXY(pt[0], pt[1], moatOuterOpen)) return false;
      if (isPointInWaterWithPad(pt, constraints.waterCaches, mToUClamped(4, mpu, 1, 3))) return false;
      return true;
    };

    const ribbonSampleAt = (t: number): { cx: number; cy: number; nx: number; ny: number; ang: number } => {
      const s = baseStart + t * ribbonLen;
      const sway = Math.sin(t * Math.PI * bendFreq) * bendAmp * t;
      const rx0 = g.position[0] + ux * s + px * sway;
      const ry0 = g.position[1] + uy * s + py * sway;
      const dSway = Math.cos(t * Math.PI * bendFreq) * bendAmp * Math.PI * bendFreq * (t / Math.max(1, ribbonLen));
      const tx = ux + px * dSway;
      const ty = uy + py * dSway;
      const tl = Math.hypot(tx, ty) || 1;
      return {
        cx: rx0,
        cy: ry0,
        nx: -ty / tl,
        ny: tx / tl,
        ang: Math.atan2(ty, tx),
      };
    };

    // Build soft undulating organic ribbon envelope
    for (let s = 0; s <= 6; s += 1) {
      const t = s / 6;
      const sm = ribbonSampleAt(t);
      const envW = roadHalfGap + mToUClamped(34 - t * 18, mpu, 10, 28) + rng.range(-3, 4);
      hullLeft.push([
        clamp(sm.cx + sm.nx * envW, 14, width - 14),
        clamp(sm.cy + sm.ny * envW, 14, height - 14),
      ]);
      hullRight.push([
        clamp(sm.cx - sm.nx * envW, 14, width - 14),
        clamp(sm.cy - sm.ny * envW, 14, height - 14),
      ]);
    }
    hullRight.reverse();
    const ribbonPoly = makeClosedCwPolygon([...hullLeft, ...hullRight]);
    if (ribbonPoly.length < 4) continue;
    const ribbonOpen = stripClosingDuplicate(ribbonPoly);

    // Scatter loose organic cottages along both sides of the exit road, tapering sparser with distance
    for (let attempt = 0; attempt < targetCottages * 5 && cottages.length < targetCottages; attempt += 1) {
      // Bias placement closer to the gate (`t^1.35`) so density naturally thins outward
      const t = Math.pow(rng.next(), 1.35);
      if (rng.chance(t * 0.52)) continue;
      const sm = ribbonSampleAt(t);
      const side = rng.chance(0.5) ? 1 : -1;
      const bw = mToUClamped(rng.range(10.5, 16.5), mpu, 2.2, 16);
      const bh = mToUClamped(rng.range(7.8, 12.2), mpu, 1.8, 12);
      const setback =
        roadHalfGap +
        bh * 0.5 +
        mToUClamped(rng.range(2.5, 14 + t * 14), mpu, 0.8, 14);
      const bx = sm.cx + sm.nx * side * setback + rng.range(-2.5, 2.5);
      const by = sm.cy + sm.ny * side * setback + rng.range(-2.5, 2.5);
      if (!validOutside([bx, by])) continue;
      if (!pointInOpenPolyXY(bx, by, ribbonOpen)) continue;

      const angle = sm.ang + rng.range(-0.24, 0.24);
      const kind: StreetBlockKind = t < 0.35 && rng.chance(0.42) ? 'commercial' : 'residential';
      const placed = tryPlaceSingleBuilding(
        bx,
        by,
        bw,
        bh,
        angle,
        kind,
        'outer',
        ribbonOpen,
        0,
        Math.max(0.5, mToU(2.2, mpu)),
        rng,
        constraints,
        cottages,
      );

      // Pair loose ribbon cottages with garden trees
      if (placed && treesOut && rng.chance(0.58)) {
        const treeOff = side * (setback + bh * 0.5 + mToUClamped(rng.range(4, 9), mpu, 1.5, 7));
        const tx = sm.cx + sm.nx * treeOff + rng.range(-4, 4);
        const ty = sm.cy + sm.ny * treeOff + rng.range(-4, 4);
        if (validOutside([tx, ty])) {
          treesOut.push({
            position: roundPt(tx, ty),
            radius: mToUClamped(rng.range(3.8, 6.8), mpu, 1.0, 5.8),
            kind: rng.chance(0.5) ? 'park' : 'grove',
          });
        }
      }
    }

    // Fallback extra loose cottages directly referencing the gate bearing when exit curve clipped tight
    if (cottages.length === 0) {
      for (let k = 0; k < 4; k += 1) {
        const t = 0.08 + k * 0.2;
        const s = baseStart + t * ribbonLen;
        const side = k % 2 === 0 ? 1 : -1;
        const off = side * (roadHalfGap + mToUClamped(9, mpu, 2.5, 8));
        const bx = g.position[0] + ux * s + px * off;
        const by = g.position[1] + uy * s + py * off;
        if (!validOutside([bx, by])) continue;
        tryPlaceSingleBuilding(
          bx,
          by,
          mToUClamped(13, mpu, 2.4, 14),
          mToUClamped(9.5, mpu, 1.9, 10),
          baseAngle + rng.range(-0.18, 0.18),
          'residential',
          'outer',
          ribbonOpen,
          0,
          Math.max(0.4, mToU(2.0, mpu)),
          rng,
          constraints,
          cottages,
        );
      }
    }

    if (cottages.length > 0) {
      suburbs.push({
        id: `suburb_ribbon_${i}`,
        name: `${dirZh}门关厢`,
        kind: 'residential',
        polygon: ribbonPoly,
        buildings: cottages,
      });
    }
  }

  constraints.mustStayInsideOuterWall = savedInside;
  constraints.mustStayOutsideOuterWall = savedOutside;
  return suburbs;
}

/**
 * Generates rich, organic multi-polygon agricultural patchwork fields wrapping roads &
 * riverbanks outside the urban boundary + gate suburbs — completely eliminating the old
 * 4 square corner stickers!
 */
/**
 * Places a natural overlapping cluster of 3–7 varied-radius canopy trees around `(cx, cy)`.
 */
function pushTreeGroveCluster(
  treesOut: StreetTreeDot[],
  cx: number,
  cy: number,
  kind: StreetTreeDot['kind'],
  metersPerUnit: number,
  rng: Prng,
  boundsCheck?: (pt: Vec2) => boolean,
  countMin = 3,
  countMax = 6,
): void {
  const count = rng.nextInt(countMin, countMax);
  const spread = mToUClamped(12, metersPerUnit, 2.2, 10.5);
  for (let i = 0; i < count; i += 1) {
    const th = i === 0 ? 0 : (i / Math.max(1, count - 1)) * Math.PI * 2 + rng.range(-0.45, 0.45);
    const rr = i === 0 ? rng.range(0, spread * 0.28) : rng.range(spread * 0.42, spread * 1.12);
    const pt: Vec2 = [cx + Math.cos(th) * rr, cy + Math.sin(th) * rr];
    if (boundsCheck && !boundsCheck(pt)) continue;
    const baseRM =
      kind === 'grove'
        ? rng.range(5.8, 10.8)
        : kind === 'park'
          ? rng.range(4.8, 8.8)
          : rng.range(4.2, 6.8);
    treesOut.push({
      position: roundPt(pt[0], pt[1]),
      radius: mToUClamped(baseRM, metersPerUnit, 1.0, 8.6),
      kind,
    });
  }
}

/**
 * Generates irregular Lloyd-relaxed Voronoi patchwork farmlands partitioned naturally
 * outside the urban hull, gate suburbs, water corridors, and outgoing roads.
 */
function buildOrganicPatchworkFarmlands(
  urbanBoundary: readonly Vec2[],
  suburbZones: readonly StreetBlockZone[],
  waterCaches: readonly PolygonCache[],
  width: number,
  height: number,
  constraints: BuildingPackingConstraints,
  treesOut: StreetTreeDot[],
  rng: Prng,
): StreetBlockZone[] {
  const farms: StreetBlockZone[] = [];
  const boundaryOpen = stripClosingDuplicate(urbanBoundary);
  const suburbOpenPolys = suburbZones.map((s) => stripClosingDuplicate(s.polygon));

  const savedInside = constraints.mustStayInsideOuterWall;
  const savedOutside = constraints.mustStayOutsideOuterWall;
  constraints.mustStayInsideOuterWall = false;
  constraints.mustStayOutsideOuterWall = constraints.outerWallCache !== undefined;

  // Build jittered countryside Voronoi sites across the full canvas with 1 Lloyd relaxation pass
  const cols = 12;
  const rows = 8;
  const padX = 14;
  const padY = 14;
  const cellW = (width - padX * 2) / cols;
  const cellH = (height - padY * 2) / rows;
  const sites: Vec2[] = [];
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const px = clamp(padX + (c + rng.range(0.18, 0.82)) * cellW, 14, width - 14);
      const py = clamp(padY + (r + rng.range(0.18, 0.82)) * cellH, 14, height - 14);
      sites.push([px, py]);
    }
  }

  const voronoiPolys = computeClippedVoronoiPolygons(sites, width, height, 1);
  const mpu = constraints.metersPerUnit;

  let farmIdx = 1;
  for (const rawCell of voronoiPolys) {
    if (rawCell.length < 3) continue;
    const shrunk = shrinkPolygon(rawCell, rng.range(0.84, 0.91));
    const open = stripClosingDuplicate(shrunk);
    if (open.length < 3 || polygonArea(open) < 1200) continue;

    const [fx, fy] = polygonCentroid(open);
    if (pointInPolygon([fx, fy], boundaryOpen)) continue;
    if (minDistanceToOpenRing([fx, fy], boundaryOpen) < 26) continue;

    let blockedVerts = 0;
    for (const v of open) {
      if (pointInPolygon(v, boundaryOpen)) blockedVerts += 1;
      else if (waterCaches.some((wc) => pointInPolygon(v, wc.open))) blockedVerts += 1;
    }
    if (blockedVerts >= 2) continue;
    if (waterCaches.some((wc) => pointInPolygon([fx, fy], wc.open))) continue;
    if (suburbOpenPolys.some((sp) => pointInPolygon([fx, fy], sp))) continue;

    const onRoad = constraints.streetGrid.anyInBBox(
      fx - 14,
      fy - 14,
      fx + 14,
      fy + 14,
      (seg) => pointToSegDistSq(fx, fy, seg.ax, seg.ay, seg.bx, seg.by) < (seg.halfWidth + 8) ** 2,
    );
    if (onRoad) continue;

    const validTreePt = (pt: Vec2): boolean =>
      pt[0] >= 12 &&
      pt[0] <= width - 12 &&
      pt[1] >= 12 &&
      pt[1] <= height - 12 &&
      !pointInPolygon(pt, boundaryOpen) &&
      !waterCaches.some((wc) => pointInPolygon(pt, wc.open));

    // ~28% of countryside Voronoi cells become natural clustered woodlands / groves
    if (rng.chance(0.28)) {
      const clusterCount = rng.nextInt(1, 2);
      for (let k = 0; k < clusterCount; k += 1) {
        const v = open[rng.nextInt(0, open.length - 1)];
        const gx = fx + (v[0] - fx) * rng.range(0.1, 0.55);
        const gy = fy + (v[1] - fy) * rng.range(0.1, 0.55);
        pushTreeGroveCluster(treesOut, gx, gy, 'grove', mpu, rng, validTreePt, 4, 8);
      }
      continue;
    }

    const cottages = packPerimeterRowhouses(
      shrunk,
      'farm',
      undefined,
      rng,
      constraints,
      rng.chance(0.38) ? 1 : 0,
    );
    farms.push({
      id: `blk_farm_${farmIdx++}`,
      name: `城郊农田 ${farmIdx - 1}`,
      kind: 'farm',
      polygon: shrunk,
      buildings: cottages,
    });

    // Scatter natural multi-tree hedgerow clusters near parcel borders
    if (rng.chance(0.62)) {
      const hv = open[rng.nextInt(0, open.length - 1)];
      if (minDistanceToOpenRing(hv, boundaryOpen) > 20 && validTreePt(hv)) {
        pushTreeGroveCluster(treesOut, hv[0], hv[1], 'grove', mpu, rng, validTreePt, 3, 5);
      }
    }
  }

  constraints.mustStayInsideOuterWall = savedInside;
  constraints.mustStayOutsideOuterWall = savedOutside;
  return farms;
}

function populateParkTrees(
  blocks: readonly StreetBlockZone[],
  treesOut: StreetTreeDot[],
  waterCaches: readonly PolygonCache[],
  metersPerUnit: number,
  rng: Prng,
): void {
  for (const blk of blocks) {
    if (blk.kind !== 'park') continue;
    const open = stripClosingDuplicate(blk.polygon);
    if (open.length < 3) continue;
    const area = polygonArea(open);
    const [pcx, pcy] = polygonCentroid(open);
    const clusterCount = clamp(Math.round(area / 2200), 2, 5);
    const validPt = (pt: Vec2) =>
      pointInPolygon(pt, open) && !waterCaches.some((wc) => pointInPolygon(pt, wc.open));
    for (let i = 0; i < clusterCount; i += 1) {
      const v = open[i % open.length];
      const frac = i === 0 ? rng.range(0.05, 0.25) : rng.range(0.28, 0.72);
      const tx = pcx + (v[0] - pcx) * frac + rng.range(-6, 6);
      const ty = pcy + (v[1] - pcy) * frac + rng.range(-6, 6);
      pushTreeGroveCluster(treesOut, tx, ty, 'park', metersPerUnit, rng, validPt, 3, 6);
    }
  }
}

function addAvenueTreesAlongPolyline(
  points: readonly Vec2[],
  offsetFromCenter: number,
  spacing: number,
  treesOut: StreetTreeDot[],
  waterCaches: readonly PolygonCache[],
  walls: readonly StreetWallRing[],
  width: number,
  height: number,
  metersPerUnit: number,
): void {
  const totalLen = polylineLength(points);
  const safeSpacing = Math.max(14, spacing);
  if (totalLen < safeSpacing * 1.5) return;
  const steps = Math.min(28, Math.floor(totalLen / safeSpacing));
  const treeRadius = mToUClamped(4.8, metersPerUnit, 1.0, 4.4);
  for (let s = 1; s < steps; s += 1) {
    const sample = samplePolylineMidpointAndTangent(points, s / steps);
    if (!sample) continue;
    const nx = -Math.sin(sample.angle);
    const ny = Math.cos(sample.angle);
    const txDir = Math.cos(sample.angle);
    const tyDir = Math.sin(sample.angle);
    for (const side of [-1, 1] as const) {
      const bx = sample.point[0] + nx * side * offsetFromCenter;
      const by = sample.point[1] + ny * side * offsetFromCenter;
      if (bx < 24 || bx > width - 24 || by < 24 || by > height - 24) continue;
      if (waterCaches.some((wc) => pointInPolygon([bx, by], wc.open))) continue;
      if (
        walls.some(
          (w) =>
            minDistanceToClosedRing([bx, by], w.outerRing) <
            w.thickness + mToUClamped(14, metersPerUnit, 3, 9),
        )
      ) {
        continue;
      }
      // Subtle 2-tree paired crown belt instead of rigid single dots
      treesOut.push({
        position: roundPt(bx, by),
        radius: treeRadius,
        kind: 'avenue',
      });
      if (s % 2 === 0) {
        const jx = bx + txDir * treeRadius * 1.15;
        const jy = by + tyDir * treeRadius * 1.15;
        if (!waterCaches.some((wc) => pointInPolygon([jx, jy], wc.open))) {
          treesOut.push({
            position: roundPt(jx, jy),
            radius: Math.round(treeRadius * 0.82 * 100) / 100,
            kind: 'avenue',
          });
        }
      }
    }
  }
}

const MARKET_AWNING_COLORS = [
  '#C84B31',
  '#D99B26',
  '#2E7D9B',
  '#4F8A5B',
  '#B85D3B',
  '#8B4CA8',
  '#C97B2A',
] as const;

/**
 * Generates delicate miniature market stalls inside plazas with true physical
 * awning dimensions (`4m ~ 6m` wide × `3m ~ 5m` deep, STRICTLY `<= 8m`!).
 */
function buildMarketStallsForPlazas(
  blocks: readonly StreetBlockZone[],
  waterCaches: readonly PolygonCache[],
  metersPerUnit: number,
  rng: Prng,
): StreetMarketStall[] {
  const stalls: StreetMarketStall[] = [];
  const stallWMin = mToUClamped(4.3, metersPerUnit, 0.72, 6.0);
  const stallWMax = mToUClamped(5.7, metersPerUnit, stallWMin + 0.12, 7.6);
  const stallHMin = mToUClamped(3.2, metersPerUnit, 0.54, 4.5);
  const stallHMax = mToUClamped(4.6, metersPerUnit, stallHMin + 0.1, 5.8);

  for (const blk of blocks) {
    if (blk.kind !== 'plaza') continue;
    const open = stripClosingDuplicate(blk.polygon);
    if (open.length < 3 || polygonArea(open) < 420) continue;
    const [pcx, pcy] = polygonCentroid(open);
    const [minX, minY, maxX, maxY] = computeBBox(open);
    const rx = (maxX - minX) * 0.5;
    const ry = (maxY - minY) * 0.5;
    const isLargeMarket = (blk.name ?? '').includes('市') || rx > 42;
    const centerClear = mToUClamped(18, metersPerUnit, 3.5, 14);

    if (isLargeMarket) {
      // Orderly bazaar awning rows inside East/West & Outer market plazas
      const rowFracs = [-0.52, -0.26, 0.26, 0.52];
      const stepX = Math.max(stallWMax * 1.9, (rx * 1.24) / 9);
      let plazaStalls = 0;
      for (const rf of rowFracs) {
        const dy = ry * rf;
        for (let dx = -rx * 0.62; dx <= rx * 0.62 && plazaStalls < 44; dx += stepX) {
          if (Math.abs(dx) < centerClear && Math.abs(dy) < centerClear) continue;
          const pt: Vec2 = [pcx + dx, pcy + dy];
          if (!pointInPolygon(pt, open)) continue;
          if (waterCaches.some((wc) => pointInPolygon(pt, wc.open))) continue;
          if (blk.buildings.some((b) => pointInPolygon(pt, b.polygon))) continue;
          stalls.push({
            center: roundPt(pt[0], pt[1]),
            angle: 0,
            width: Math.round(rng.range(stallWMin, stallWMax) * 100) / 100,
            height: Math.round(rng.range(stallHMin, stallHMax) * 100) / 100,
            awningColor: MARKET_AWNING_COLORS[rng.nextInt(0, MARKET_AWNING_COLORS.length - 1)],
          });
          plazaStalls += 1;
        }
      }
    } else {
      // Lively ring of miniature market awnings around central town square
      const stallCount = clamp(Math.round(Math.min(rx, ry) * 0.34), 8, 18);
      const ringR = Math.min(rx, ry) * 0.62;
      for (let i = 0; i < stallCount; i += 1) {
        const th = (i / stallCount) * Math.PI * 2 + 0.18;
        const pt: Vec2 = [pcx + Math.cos(th) * ringR, pcy + Math.sin(th) * ringR * 0.88];
        if (!pointInPolygon(pt, open)) continue;
        if (waterCaches.some((wc) => pointInPolygon(pt, wc.open))) continue;
        if (blk.buildings.some((b) => pointInPolygon(pt, b.polygon))) continue;
        stalls.push({
          center: roundPt(pt[0], pt[1]),
          angle: Math.round((th + Math.PI * 0.5) * 1000) / 1000,
          width: Math.round(rng.range(stallWMin, stallWMax) * 100) / 100,
          height: Math.round(rng.range(stallHMin, stallHMax) * 100) / 100,
          awningColor: MARKET_AWNING_COLORS[rng.nextInt(0, MARKET_AWNING_COLORS.length - 1)],
        });
      }
    }
  }
  return stalls;
}

function buildDistrictLabels(
  blocks: readonly StreetBlockZone[],
  suburbZones: readonly StreetBlockZone[],
  walls: readonly StreetWallRing[],
  center: Vec2,
  preferredDistricts?: readonly string[],
): StreetDistrictLabel[] {
  const labels: StreetDistrictLabel[] = [];
  const usedNames = new Set<string>();
  const minSpacing = preferredDistricts && preferredDistricts.length > 6 ? 110 : 148;

  const tryPush = (
    name: string,
    pos: Vec2,
    kind: StreetBlockKind,
    ringRole?: string,
  ) => {
    const clean = name.trim();
    if (!clean || usedNames.has(clean)) return;
    if (labels.some((l) => dist(l.position, pos) < minSpacing)) return;
    usedNames.add(clean);
    labels.push({
      name: clean,
      position: roundPt(pos[0], pos[1]),
      kind,
      ...(ringRole ? { ringRole } : {}),
    });
  };

  // If worldbook supplied real district names, cluster urban blocks & place those names at cluster centroids
  if (preferredDistricts && preferredDistricts.length > 0) {
    const urban = blocks
      .filter((b) => b.kind !== 'farm' && b.kind !== 'plaza' && b.kind !== 'park')
      .map((b) => ({
        blk: b,
        c: polygonCentroid(stripClosingDuplicate(b.polygon)),
      }));
    if (urban.length > 0) {
      const k = Math.min(preferredDistricts.length, urban.length);
      // Deterministic farthest-point seeding from `center`
      const seeds: Vec2[] = [];
      let bestFirst = urban[0].c;
      let bestFirstD = Infinity;
      for (const u of urban) {
        const d = dist(u.c, center);
        if (d < bestFirstD) {
          bestFirstD = d;
          bestFirst = u.c;
        }
      }
      seeds.push(bestFirst);
      while (seeds.length < k) {
        let farPt = urban[0].c;
        let farD = -1;
        for (const u of urban) {
          let nearest = Infinity;
          for (const s of seeds) {
            const d = dist(u.c, s);
            if (d < nearest) nearest = d;
          }
          if (nearest > farD) {
            farD = nearest;
            farPt = u.c;
          }
        }
        seeds.push(farPt);
      }

      const buckets: Array<typeof urban> = Array.from({ length: k }, () => []);
      for (const u of urban) {
        let bestIdx = 0;
        let bestD = Infinity;
        for (let i = 0; i < k; i += 1) {
          const d = dist(u.c, seeds[i]);
          if (d < bestD) {
            bestD = d;
            bestIdx = i;
          }
        }
        buckets[bestIdx].push(u);
      }

      for (let i = 0; i < k; i += 1) {
        const bucket = buckets[i];
        const pos: Vec2 =
          bucket.length > 0
            ? [
                bucket.reduce((s, item) => s + item.c[0], 0) / bucket.length,
                bucket.reduce((s, item) => s + item.c[1], 0) / bucket.length,
              ]
            : seeds[i];
        const kind = bucket[0]?.blk.kind ?? 'residential';
        const role = resolveRingRoleForPoint(pos, walls);
        tryPush(preferredDistricts[i], pos, kind, role);
      }
      if (labels.length > 0) return labels;
    }
  }

  // Prioritize named distinct urban districts by descending area
  const urbanBlocks = blocks
    .filter((b) => b.kind !== 'farm' && b.kind !== 'plaza' && b.name)
    .map((b) => ({
      blk: b,
      area: polygonArea(stripClosingDuplicate(b.polygon)),
      centroid: polygonCentroid(stripClosingDuplicate(b.polygon)),
    }))
    .sort((a, b) => b.area - a.area);

  for (const item of urbanBlocks) {
    if (labels.length >= 10) break;
    const role = resolveRingRoleForPoint(item.centroid, walls);
    tryPush(item.blk.name!, item.centroid, item.blk.kind, role);
  }

  // Add up to 3 gate suburb labels
  for (const sub of suburbZones) {
    if (labels.length >= 13) break;
    if (!sub.name) continue;
    const centroid = polygonCentroid(stripClosingDuplicate(sub.polygon));
    tryPush(sub.name, centroid, sub.kind, 'outer');
  }

  // Fallback central label if sparse
  if (labels.length === 0) {
    tryPush('中心城区', center, 'core', walls.length >= 3 ? 'palace' : 'inner');
  }

  return labels;
}

function resolveRingRoleForPoint(
  pt: Vec2,
  walls: readonly StreetWallRing[],
): CityLandmarkRingHint | undefined {
  if (walls.length === 0) return undefined;
  // Check innermost -> outermost
  for (let i = walls.length - 1; i >= 0; i -= 1) {
    if (pointInPolygon(pt, walls[i].outerRing)) {
      return walls[i].ringRole ?? (i === 0 ? 'outer' : i === 2 ? 'palace' : 'inner');
    }
  }
  return 'outer';
}

/* -------------------------------------------------------------------------- */
/* 8. Five Truly Distinct Morphology Builders                                 */
/* -------------------------------------------------------------------------- */

interface BuiltCityLayoutResult {
  streetLayout: StreetLayoutScene;
  settlements: SettlementEntity[];
  routes: RouteEntity[];
  annotations: AnnotationEntity[];
  urbanBoundaryRing: Vec2[];
  plazaRadius: number;
}

function finalizeAirLaneRoutes(
  anchors: readonly BoundaryAnchor[],
  center: Vec2,
  hubId: string,
  width: number,
  height: number,
  routes: RouteEntity[],
): void {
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
}

/**
 * MORPHOLOGY 2: `imperial_grid`
 * Monumental rectangular / subtle-trapezoid fortification walls (0–3 rings, northern-shifted
 * imperial/palace enclave + moat), dead-straight wide central Imperial Ceremonial Avenue flanked
 * by avenue `trees`, orderly Tang Chang'an / Roman chessboard wards (`坊`) with internal alleys,
 * symmetric bustling East & West Market Plazas (`东市` / `西市`) with `marketStalls`, and stately
 * northern/central Palace Compound.
 */
function buildImperialGridLayout(
  settlementKind: SettlementKind,
  title: string,
  width: number,
  height: number,
  anchors: readonly BoundaryAnchor[],
  config: ResolvedCityConfig,
  rng: Prng,
): BuiltCityLayoutResult {
  const cx = width * 0.5;
  const cy = height * 0.5;
  const center: Vec2 = [cx, cy];
  const halfW = width * config.rxRatio;
  const halfH = height * config.ryRatio;

  const approaches = collectOverlandApproaches(anchors, 4, width, height, rng);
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

  // Optional water feature (if user specifically picked through_river / river_island / canal_network)
  const waterFeatures: StreetWaterFeature[] = [];
  if (
    config.waterFeatureMode === 'through_river' ||
    config.waterFeatureMode === 'river_island' ||
    config.waterFeatureMode === 'canal_network'
  ) {
    const riverRes = buildThroughRiverFeatures(width, height, center, anchors, config, rng, false);
    waterFeatures.push(...riverRes.waterFeatures);
  }
  const waterPolys = waterFeatures.map((wf) => wf.polygon);

  // Monumental rectilinear / subtle-trapezoid walls
  const outerPerimeter = buildImperialRectPerimeter(cx, cy, halfW, halfH, width, height, 0.022, 16);
  const palaceCenter: Vec2 = [cx, cy - halfH * 0.14];
  const innerRect =
    config.wallRings >= 2
      ? buildImperialRectPerimeter(
          palaceCenter[0],
          palaceCenter[1],
          halfW * (config.wallRings === 3 ? 0.62 : 0.5),
          halfH * (config.wallRings === 3 ? 0.58 : 0.46),
          width,
          height,
          0.01,
          10,
        )
      : undefined;
  const palaceRect =
    config.wallRings === 3
      ? buildImperialRectPerimeter(
          palaceCenter[0],
          palaceCenter[1] - halfH * 0.06,
          halfW * 0.34,
          halfH * 0.3,
          width,
          height,
          0,
          8,
        )
      : undefined;

  const wallResult = buildMultiRingWalls(
    outerPerimeter,
    center,
    palaceCenter,
    approaches,
    config,
    width,
    height,
    waterPolys,
    innerRect,
    palaceRect,
  );
  const { walls, outerGateEntries } = wallResult;

  const streets: StreetSegment[] = [];
  const routes: RouteEntity[] = [];
  const settlements: SettlementEntity[] = [];
  const annotations: AnnotationEntity[] = [];
  const trees: StreetTreeDot[] = [];
  let streetSeq = 1;

  const hubId = 'street_hub_center';
  const hubName = `${title}御街广场`;
  settlements.push({
    id: hubId,
    name: hubName,
    kind: settlementKind,
    status: 'thriving',
    position: roundPt(cx, cy),
    realmId: null,
    importance: 5,
    source: 'generated',
  });

  const mpu = config.metersPerUnit;
  const wImperial = Math.round(mToUClamped(config.cityScale === 'megacity' ? 36 : 32, mpu, 5.5, 22) * 100) / 100;
  const wEwGrand = Math.round(mToUClamped(config.cityScale === 'megacity' ? 32 : 28, mpu, 5.0, 18) * 100) / 100;
  const wArterial = Math.round(mToUClamped(26, mpu, 4.4, 14) * 100) / 100;
  const wStreet = Math.round(mToUClamped(14.5, mpu, 2.5, 9) * 100) / 100;
  const wRail = Math.round(mToUClamped(16, mpu, 2.8, 10) * 100) / 100;

  // 1) Wide Monumental North–South Imperial Ceremonial Avenue (朱雀大街 / 御街)
  const northY = cy - halfH * 0.96;
  const southY = cy + halfH * 0.96;
  const imperialAxisPts: Vec2[] = [
    roundPt(cx, southY),
    roundPt(cx, cy + halfH * 0.3),
    roundPt(cx, cy),
    roundPt(cx, palaceCenter[1]),
    roundPt(cx, northY),
  ];
  streets.push({
    id: `st_${streetSeq++}`,
    kind: 'arterial',
    points: imperialAxisPts,
    width: wImperial,
  });

  // 2) Wide Straight East–West Grand Boulevard (东西长安大道)
  const westX = cx - halfW * 0.96;
  const eastX = cx + halfW * 0.96;
  const ewAxisY = cy + halfH * 0.14;
  const ewGrandPts: Vec2[] = [
    roundPt(westX, ewAxisY),
    roundPt(cx, ewAxisY),
    roundPt(eastX, ewAxisY),
  ];
  streets.push({
    id: `st_${streetSeq++}`,
    kind: 'arterial',
    points: ewGrandPts,
    width: wEwGrand,
  });

  // 3) Connect ALL external boundary anchors cleanly to outer gates & grid avenues
  for (let i = 0; i < outerGateEntries.length; i += 1) {
    const { approach, gate } = outerGateEntries[i];
    const outerSeg = buildCurvedPath(
      approach.position,
      gate.position,
      rng.range(-8, 8),
      width,
      height,
      1,
    );
    // Crisp orthogonal elbow inside wall into main grid axes
    const elbowPt: Vec2 =
      approach.edge === 'north' || approach.edge === 'south'
        ? roundPt(gate.position[0], ewAxisY)
        : roundPt(cx, gate.position[1]);
    const innerPts: Vec2[] = [gate.position, elbowPt, roundPt(cx, ewAxisY)];
    const segKind: StreetSegment['kind'] = approach.kind === 'railway' ? 'rail' : 'arterial';
    streets.push({
      id: `st_${streetSeq++}`,
      kind: segKind,
      points: [...outerSeg, ...innerPts.slice(1)],
      width: segKind === 'rail' ? wRail : wArterial,
    });
    routes.push({
      id: `street_route_${i}`,
      name: approach.label,
      kind:
        approach.kind === 'railway'
          ? 'railway'
          : approach.kind === 'sea_lane'
            ? 'sea_lane'
            : 'road',
      status: 'active',
      fromId: null,
      toId: hubId,
      waypoints: [...outerSeg, ...innerPts.slice(1)],
      source: 'generated',
    });
    annotations.push({
      id: `gate_pin_${i}`,
      kind: 'pin',
      text: gate.name,
      position: [gate.position[0], gate.position[1]],
      source: 'generated',
    });
  }

  // 4) Deep Orderly Chessboard Street Grid (12×9 megacity, 10×8 grand_city, 6×5 town)
  const gridCols = config.cityScale === 'megacity' ? 12 : config.cityScale === 'grand_city' ? 10 : 6;
  const gridRows = config.cityScale === 'megacity' ? 9 : config.cityScale === 'grand_city' ? 8 : 5;
  const padInX = Math.max(12, walls[0] ? walls[0].thickness + mToUClamped(16, mpu, 3, 12) : 14);
  const padInY = Math.max(12, walls[0] ? walls[0].thickness + mToUClamped(16, mpu, 3, 12) : 14);
  const innerLeft = cx - halfW + padInX;
  const innerRight = cx + halfW - padInX;
  const innerTop = cy - halfH + padInY;
  const innerBottom = cy + halfH - padInY;

  const colXs: number[] = [];
  for (let c = 0; c <= gridCols; c += 1) {
    colXs.push(innerLeft + ((innerRight - innerLeft) * c) / gridCols);
  }
  const rowYs: number[] = [];
  for (let r = 0; r <= gridRows; r += 1) {
    rowYs.push(innerTop + ((innerBottom - innerTop) * r) / gridRows);
  }

  // Vertical chessboard avenues
  for (let c = 1; c < gridCols; c += 1) {
    const x = colXs[c];
    if (Math.abs(x - cx) < mToUClamped(26, mpu, 5, 16)) continue;
    const isMajor = c === 3 || c === gridCols - 3;
    streets.push({
      id: `st_${streetSeq++}`,
      kind: isMajor ? 'arterial' : 'street',
      points: [roundPt(x, innerTop), roundPt(x, innerBottom)],
      width: isMajor ? wArterial : wStreet,
    });
  }
  // Horizontal chessboard streets
  for (let r = 1; r < gridRows; r += 1) {
    const y = rowYs[r];
    if (Math.abs(y - ewAxisY) < mToUClamped(26, mpu, 5, 16)) continue;
    const isMajor = r === 3 || r === gridRows - 3;
    streets.push({
      id: `st_${streetSeq++}`,
      kind: isMajor ? 'arterial' : 'street',
      points: [roundPt(innerLeft, y), roundPt(innerRight, y)],
      width: isMajor ? wArterial : wStreet,
    });
  }

  // 5) Build Chessboard Wards (`坊`), East & West Markets (`东市` / `西市`), and Palace Compound!
  const wardNamesEast = ['崇仁坊', '平康坊', '宣阳坊', '永兴坊', '胜业坊', '长兴坊', '靖安坊', '道政坊'];
  const wardNamesWest = ['怀德坊', '延寿坊', '光德坊', '布政坊', '丰邑坊', '崇贤坊', '延康坊', '安定坊'];
  const draftZones: SubdividedZoneDraft[] = [];
  const alleySeq = { value: 1 };

  const eastMarketCol = Math.min(gridCols - 2, Math.floor(gridCols * 0.72));
  const westMarketCol = Math.max(1, Math.floor(gridCols * 0.22));
  const marketRow = Math.min(gridRows - 2, Math.floor(gridRows * 0.56));
  const palaceRowMax = Math.max(1, Math.floor(gridRows * 0.36));
  const wardGap = mToUClamped(10, mpu, 1.8, 6.5);

  let eastIdx = 0;
  let westIdx = 0;

  for (let r = 0; r < gridRows; r += 1) {
    for (let c = 0; c < gridCols; c += 1) {
      const x0 = colXs[c] + wardGap;
      const x1 = colXs[c + 1] - wardGap;
      const y0 = rowYs[r] + wardGap;
      const y1 = rowYs[r + 1] - wardGap;
      if (x1 - x0 < 20 || y1 - y0 < 18) continue;

      const wcx = (x0 + x1) * 0.5;
      const wcy = (y0 + y1) * 0.5;
      const ringRole = resolveRingRoleForPoint([wcx, wcy], walls) ?? 'outer';

      // Determine ward identity
      const isEastMarket = c === eastMarketCol && r === marketRow;
      const isWestMarket = c === westMarketCol && r === marketRow;
      const isCentralSquare =
        Math.abs(wcx - cx) < (innerRight - innerLeft) / gridCols &&
        r === Math.floor(gridRows * 0.5);
      const isPalaceGarden =
        r === 0 && (c === Math.floor(gridCols / 2) - 1 || c === Math.floor(gridCols / 2));
      const isPalaceCore =
        ringRole === 'palace' ||
        (ringRole === 'inner' && r <= palaceRowMax && Math.abs(wcx - cx) < halfW * 0.42);

      let kind: StreetBlockKind;
      let name: string;
      if (isEastMarket) {
        kind = 'plaza';
        name = '东市大广场';
      } else if (isWestMarket) {
        kind = 'plaza';
        name = '西市大广场';
      } else if (isPalaceGarden) {
        kind = 'park';
        name = '皇家御苑';
      } else if (isCentralSquare && config.wallRings < 3) {
        kind = 'plaza';
        name = hubName;
      } else if (isPalaceCore) {
        kind = 'core';
        name = r === 0 ? '宫城大殿区' : '内廷官署坊';
      } else if (r === marketRow || Math.abs(wcx - cx) < halfW * 0.25) {
        kind = 'commercial';
        name = wcx >= cx ? wardNamesEast[eastIdx++ % wardNamesEast.length] : wardNamesWest[westIdx++ % wardNamesWest.length];
      } else if (c === 0 || c === gridCols - 1) {
        kind = r % 2 === 1 ? 'workshop' : 'residential';
        name = kind === 'workshop' ? (c === 0 ? '西郭百工坊' : '东郭织造坊') : (c === 0 ? wardNamesWest[westIdx++ % wardNamesWest.length] : wardNamesEast[eastIdx++ % wardNamesEast.length]);
      } else {
        kind = 'residential';
        name = wcx >= cx ? wardNamesEast[eastIdx++ % wardNamesEast.length] : wardNamesWest[westIdx++ % wardNamesWest.length];
      }

      const wardPoly = makeClosedCwPolygon([
        [x0, y0],
        [x1, y0],
        [x1, y1],
        [x0, y1],
      ]);

      // Cruciform / orthogonal internal Tang Chang'an alleys inside each ward!
      const splitSubs = subdivideBlockRecursively(
        wardPoly,
        `blk_grid_r${r}_c${c}`,
        name,
        kind,
        ringRole,
        config.prosperity,
        config.cityScale,
        mpu,
        true,
        streets,
        alleySeq,
        rng,
      );
      draftZones.push(...splitSubs);
    }
  }

  // Disciplined perpendicular bridges & dry river clipping if imperial grid has a river
  const impWaterCaches = waterFeatures.map((wf) => buildPolygonCache(wf.polygon));
  if (impWaterCaches.length > 0) {
    const bridgeW = Math.round(mToUClamped(13.5, mpu, 2.4, 8.8) * 100) / 100;
    for (const wf of waterFeatures) {
      if ((wf.kind !== 'river' && wf.kind !== 'canal') || !wf.centerline) continue;
      const selected = selectDisciplinedPerpendicularBridges(
        wf,
        center,
        halfW,
        halfH,
        bridgeW,
        mpu,
        2,
        4,
        width,
        height,
      );
      wf.bridges = selected.map((s) => s.spec);
      // Clip existing grid streets at riverbanks so no diagonal/extra unbridged slashes cross water
      const clippedStreets: StreetSegment[] = [];
      for (const st of streets) {
        const dryStubs = clipStreetPolylineOutsideWater(st.points, impWaterCaches, 0.8);
        for (let k = 0; k < dryStubs.length; k += 1) {
          clippedStreets.push({
            ...st,
            id: k === 0 ? st.id : `${st.id}_c${k}`,
            points: dryStubs[k],
          });
        }
      }
      streets.length = 0;
      streets.push(...clippedStreets);
      for (const s of selected) {
        streets.push({
          id: `st_imp_br_${streetSeq++}`,
          kind: 'street',
          points: [s.bankStart, s.bankEnd],
          width: bridgeW,
        });
      }
    }
  }

  const constraints = createPackingConstraints(
    width,
    height,
    config.prosperity,
    mpu,
    streets,
    waterFeatures,
    walls,
    config.maxBuildingsTotal,
  );
  const blocks = packSkeletonBuildingsAcrossDrafts(
    draftZones,
    constraints,
    walls.length > 0,
    rng,
    trees,
  );

  // Avenue trees flanking the Grand Imperial Ceremonial Avenue & E-W Grand Boulevard!
  addAvenueTreesAlongPolyline(
    imperialAxisPts,
    wImperial * 0.5 + mToUClamped(6, mpu, 1.4, 5),
    mToUClamped(90, mpu, 20, 42),
    trees,
    constraints.waterCaches,
    walls,
    width,
    height,
    mpu,
  );
  addAvenueTreesAlongPolyline(
    ewGrandPts,
    wEwGrand * 0.5 + mToUClamped(6, mpu, 1.4, 5),
    mToUClamped(110, mpu, 24, 48),
    trees,
    constraints.waterCaches,
    walls,
    width,
    height,
    mpu,
  );

  // Populate siheyuan interior courtyard metadata & garden trees for imperial_grid wards
  const impCourtyardInset = mToUClamped(11.0, mpu, 2.2, 12.5);
  const impMinSpan = mToUClamped(7.5, mpu, 1.5, 10);
  for (let i = 0; i < blocks.length; i += 1) {
    const blk = blocks[i];
    if (blk.kind !== 'residential' && blk.kind !== 'core' && blk.kind !== 'commercial') continue;
    const [bMinX, bMinY, bMaxX, bMaxY] = computeBBox(blk.polygon);
    const adaptiveInset = Math.max(impCourtyardInset, Math.min(bMaxX - bMinX, bMaxY - bMinY) * 0.22);
    const cPoly = computeBlockCourtyardPolygon(blk.polygon, adaptiveInset, impMinSpan);
    if (!cPoly) continue;
    blk.courtyard = cPoly.map((p) => [Math.round(p[0] * 10) / 10, Math.round(p[1] * 10) / 10]);
    if (blk.kind === 'core' || blk.kind === 'residential') {
      blk.hasCourtyardGarden = true;
      const cOpen = stripClosingDuplicate(cPoly);
      const [gcx, gcy] = polygonCentroid(cOpen);
      if (pointInOpenPolyXY(gcx, gcy, cOpen) && rng.chance(0.68)) {
        trees.push({
          position: roundPt(gcx, gcy),
          radius: mToUClamped(rng.range(3.4, 5.4), mpu, 0.8, 4.6),
          kind: 'park',
        });
      }
    }
  }

  const suburbZones = buildGateSuburbs(walls[0], center, width, height, constraints, rng, trees);
  addOuterWallGreenBeltTrees(walls[0], trees, constraints.waterCaches, width, height, mpu, rng);
  const farms = buildOrganicPatchworkFarmlands(
    outerPerimeter,
    suburbZones,
    constraints.waterCaches,
    width,
    height,
    constraints,
    trees,
    rng,
  );
  blocks.push(...farms);

  populateParkTrees(blocks, trees, constraints.waterCaches, mpu, rng);
  const marketStalls = buildMarketStallsForPlazas(blocks, constraints.waterCaches, mpu, rng);
  const districtLabels = buildDistrictLabels(
    blocks,
    suburbZones,
    walls,
    center,
    config.districts,
  );
  finalizeAirLaneRoutes(anchors, center, hubId, width, height, routes);

  // Layer 1 micro-terrain field even for ceremonial imperial grids
  const gridTerrain = buildCityMicroTerrainField(
    width,
    height,
    config,
    rng.fork('imperial-micro-terrain'),
  );

  return {
    streetLayout: {
      settlementKind,
      style: 'walled_city',
      groundTint: '#ECE4CE',
      morphology: 'imperial_grid',
      metersPerUnit: mpu,
      cityScale: config.cityScale,
      prosperity: config.prosperity,
      ...(walls.length > 0 ? { wall: walls[0] } : {}),
      walls,
      waterFeatures,
      streets,
      blocks,
      suburbZones,
      districtLabels,
      marketStalls,
      trees,
      microContours: gridTerrain.microContours,
      coreCenter: roundPt(palaceCenter[0], palaceCenter[1]),
    },
    settlements,
    routes,
    annotations,
    urbanBoundaryRing: outerPerimeter,
    plazaRadius: 72,
  };
}

/**
 * Rural Village / Small Market Town (`village` / `town` with NO urban override)
 * STRICTLY NO WALL (`wall: undefined`, `walls: []`), curved dirt paths, organic village
 * cottage clusters, babbling brook/millpond, organic patchwork farmlands, groves & labels.
 */
function buildRuralVillageLayout(
  settlementKind: SettlementKind,
  title: string,
  width: number,
  height: number,
  anchors: readonly BoundaryAnchor[],
  config: ResolvedCityConfig,
  rng: Prng,
): BuiltCityLayoutResult {
  const isTown = settlementKind === 'town';
  const cx = width * rng.range(0.46, 0.54);
  const cy = height * rng.range(0.46, 0.54);
  const center: Vec2 = roundPt(cx, cy);

  const waterFeatures: StreetWaterFeature[] = [];
  const riverAnchors = anchors.filter((a) => a.kind === 'river');
  const includeStream =
    config.hasHarborLandmark ||
    config.waterFeatureMode === 'through_river' ||
    riverAnchors.length > 0 ||
    rng.chance(0.65);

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
    const brookPoly = buildRibbonPolygon(brookCenterline, 13, width, height);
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

  const approaches = collectOverlandApproaches(anchors, isTown ? 3 : 2, width, height, rng);
  const streets: StreetSegment[] = [];
  const routes: RouteEntity[] = [];
  const settlements: SettlementEntity[] = [];
  const annotations: AnnotationEntity[] = [];
  const trees: StreetTreeDot[] = [];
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

  const mpu = config.metersPerUnit;
  const wMainRoad = Math.round(mToUClamped(isTown ? 13 : 8.5, mpu, 3.5, 11) * 100) / 100;
  const wDirtMinor = Math.round(mToUClamped(6.8, mpu, 2.5, 7.5) * 100) / 100;
  const wRail = Math.round(mToUClamped(16, mpu, 4.0, 12) * 100) / 100;

  const mainRoadKind: StreetSegment['kind'] = isTown ? 'street' : 'dirt_path';
  for (let i = 0; i < approaches.length; i += 1) {
    const app = approaches[i];
    const pts = buildCurvedPath(app.position, center, rng.range(-48, 48), width, height, 2);
    streets.push({
      id: `st_${streetSeq++}`,
      kind: app.kind === 'railway' ? 'rail' : mainRoadKind,
      points: pts,
      width: app.kind === 'railway' ? wRail : wMainRoad,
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

  const laneCount = isTown ? 4 : 3;
  for (let i = 0; i < laneCount; i += 1) {
    const theta = (i / laneCount) * Math.PI * 2 + rng.range(0.25, 0.75);
    const len = rng.range(165, 265);
    const target: Vec2 = [
      clamp(cx + Math.cos(theta) * len, 70, width - 70),
      clamp(cy + Math.sin(theta) * len, 70, height - 70),
    ];
    streets.push({
      id: `st_${streetSeq++}`,
      kind: 'dirt_path',
      points: buildCurvedPath(center, target, rng.range(-24, 24), width, height, 2),
      width: wDirtMinor,
    });
  }

  for (const wf of waterFeatures) {
    if (wf.centerline) {
      wf.bridges = findBridgesForWater(wf.centerline, streets, 24);
    }
  }

  const plazaR = isTown ? 56 : 44;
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

  const constraints = createPackingConstraints(
    width,
    height,
    config.prosperity,
    mpu,
    streets,
    waterFeatures,
    [],
    config.maxBuildingsTotal,
  );
  const blocks: StreetBlockZone[] = [];

  blocks.push({
    id: 'blk_village_plaza',
    name: hubLabel,
    kind: 'plaza',
    polygon: plazaPoly,
    buildings: packPerimeterRowhouses(plazaPoly, 'plaza', undefined, rng, constraints, 1, trees),
  });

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

  const clusterCount = isTown ? 6 : 5;
  const innerR = plazaR + 16;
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
    const clusterKind: StreetBlockKind = isTown && i < 2 ? 'commercial' : 'residential';
    const cottages = packPerimeterRowhouses(
      clusterPoly,
      clusterKind,
      'outer',
      rng,
      constraints,
      isTown ? 16 : 9,
      trees,
    );
    blocks.push({
      id: `blk_village_cluster_${i}`,
      name: clusterKind === 'commercial' ? '镇中商铺' : '村舍民居',
      kind: clusterKind,
      polygon: clusterPoly,
      buildings: cottages,
    });
  }

  // Build virtual village core ring for surrounding organic patchwork farmlands
  const villageRingPts: Vec2[] = [];
  for (let i = 0; i < 16; i += 1) {
    const th = (i / 16) * Math.PI * 2;
    villageRingPts.push(
      roundPt(cx + Math.cos(th) * (outerR + 18), cy + Math.sin(th) * (outerR + 18) * 0.86),
    );
  }
  const villageBoundary = makeClosedCwPolygon(villageRingPts);
  const farms = buildOrganicPatchworkFarmlands(
    villageBoundary,
    [],
    constraints.waterCaches,
    width,
    height,
    constraints,
    trees,
    rng,
  );
  blocks.push(...farms);

  const marketStalls = buildMarketStallsForPlazas(blocks, constraints.waterCaches, mpu, rng);
  const districtLabels = buildDistrictLabels(blocks, [], [], center);

  return {
    streetLayout: {
      settlementKind,
      style: 'rural_village',
      groundTint: '#DFDFC3',
      morphology: 'organic_medieval',
      metersPerUnit: mpu,
      cityScale: config.cityScale,
      prosperity: config.prosperity,
      // STRICTLY NO WALL for rural_village!
      walls: [],
      waterFeatures,
      streets,
      blocks,
      districtLabels,
      marketStalls,
      trees,
    },
    settlements,
    routes,
    annotations,
    urbanBoundaryRing: villageBoundary,
    plazaRadius: plazaR,
  };
}

/* -------------------------------------------------------------------------- */
/* 8B. Phase 10 True 6-Layer Organic Noise-Driven City Engine                 */
/* -------------------------------------------------------------------------- */

function nextVoronoiHalfedge(e: number): number {
  return e % 3 === 2 ? e - 2 : e + 1;
}

function voronoiCircumcenter(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
): [number, number] {
  const ad = ax * ax + ay * ay;
  const bd = bx * bx + by * by;
  const cd = cx * cx + cy * cy;
  const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
  if (Math.abs(d) < 1e-10) {
    return [(ax + bx + cx) / 3, (ay + by + cy) / 3];
  }
  return [
    (ad * (by - cy) + bd * (cy - ay) + cd * (ay - by)) / d,
    (ad * (cx - bx) + bd * (ax - cx) + cd * (bx - ax)) / d,
  ];
}

function clipOpenPolygonToRect(open: readonly Vec2[], width: number, height: number): Vec2[] {
  let poly: Vec2[] = open.map((p): Vec2 => [p[0], p[1]]);
  if (poly.length < 3) return [];
  poly = clipPolygonHalfPlane(poly, 0, 0, 1, 0);
  if (poly.length < 3) return [];
  poly = clipPolygonHalfPlane(poly, width, 0, -1, 0);
  if (poly.length < 3) return [];
  poly = clipPolygonHalfPlane(poly, 0, 0, 0, 1);
  if (poly.length < 3) return [];
  poly = clipPolygonHalfPlane(poly, 0, height, 0, -1);
  return poly.length >= 3 ? poly : [];
}

/**
 * Pure-TS clipped Voronoi generator using `Delaunator` + far ghost ring + optional
 * Lloyd relaxation passes. Returns open positive-winding polygons aligned 1:1 with `sites`.
 */
function computeClippedVoronoiPolygons(
  initialSites: readonly Vec2[],
  width: number,
  height: number,
  lloydPasses = 1,
): Vec2[][] {
  return computeClippedVoronoiWithSharedEdges(
    initialSites,
    initialSites.length,
    width,
    height,
    lloydPasses,
  ).polygons;
}

/**
 * Pure-TS clipped Voronoi generator returning BOTH relaxed polygons AND the exact
 * deduplicated shared Voronoi edges between neighboring urban sites (`< urbanSiteCount`).
 */
function computeClippedVoronoiWithSharedEdges(
  initialSites: readonly Vec2[],
  urbanSiteCount: number,
  width: number,
  height: number,
  lloydPasses = 1,
): { polygons: Vec2[][]; sharedEdges: Array<[Vec2, Vec2]> } {
  const realCount = initialSites.length;
  if (realCount < 3) return { polygons: [], sharedEdges: [] };

  const ghostCount = 16;
  const cx = width * 0.5;
  const cy = height * 0.5;
  const ghostR = Math.max(width, height) * 5;
  let pts = new Float64Array((realCount + ghostCount) * 2);
  for (let i = 0; i < realCount; i += 1) {
    pts[i * 2] = clamp(initialSites[i][0], 2, width - 2);
    pts[i * 2 + 1] = clamp(initialSites[i][1], 2, height - 2);
  }
  for (let g = 0; g < ghostCount; g += 1) {
    const a = (g / ghostCount) * Math.PI * 2;
    pts[(realCount + g) * 2] = cx + Math.cos(a) * ghostR;
    pts[(realCount + g) * 2 + 1] = cy + Math.sin(a) * ghostR;
  }

  let polys: Vec2[][] = [];
  let sharedEdges: Array<[Vec2, Vec2]> = [];
  for (let pass = 0; pass <= lloydPasses; pass += 1) {
    const delaunay = new Delaunator(pts);
    const { triangles, halfedges } = delaunay;
    const triCount = triangles.length / 3;
    const ccx = new Float64Array(triCount);
    const ccy = new Float64Array(triCount);
    for (let t = 0; t < triCount; t += 1) {
      const p0 = triangles[3 * t];
      const p1 = triangles[3 * t + 1];
      const p2 = triangles[3 * t + 2];
      const [ux, uy] = voronoiCircumcenter(
        pts[p0 * 2],
        pts[p0 * 2 + 1],
        pts[p1 * 2],
        pts[p1 * 2 + 1],
        pts[p2 * 2],
        pts[p2 * 2 + 1],
      );
      ccx[t] = ux;
      ccy[t] = uy;
    }

    const incoming = new Int32Array(realCount).fill(-1);
    for (let e = 0; e < triangles.length; e += 1) {
      const endpoint = triangles[nextVoronoiHalfedge(e)];
      if (endpoint < realCount && incoming[endpoint] === -1) {
        incoming[endpoint] = e;
      }
    }

    polys = new Array<Vec2[]>(realCount);
    for (let i = 0; i < realCount; i += 1) {
      const start = incoming[i];
      if (start === -1) {
        polys[i] = [];
        continue;
      }
      const raw: Vec2[] = [];
      let e = start;
      let guard = 0;
      do {
        const t = Math.floor(e / 3);
        raw.push([ccx[t], ccy[t]]);
        const opp = halfedges[nextVoronoiHalfedge(e)];
        if (opp === -1) break;
        e = opp;
        guard += 1;
      } while (e !== start && guard < 64);

      if (raw.length < 3) {
        polys[i] = [];
        continue;
      }
      const clipped = clipOpenPolygonToRect(raw, width, height);
      polys[i] = clipped.length >= 3 ? ensurePositiveWinding(clipped) : [];
    }

    if (pass === lloydPasses) {
      // Extract unique shared Voronoi edges strictly between neighboring urban sites
      const seenEdgeKeys = new Set<number>();
      sharedEdges = [];
      for (let e = 0; e < triangles.length; e += 1) {
        const opp = halfedges[e];
        if (opp === -1 || opp < e) continue;
        const siteA = triangles[e];
        const siteB = triangles[nextVoronoiHalfedge(e)];
        if (siteA >= urbanSiteCount || siteB >= urbanSiteCount) continue;
        const t1 = Math.floor(e / 3);
        const t2 = Math.floor(opp / 3);
        const key = t1 < t2 ? t1 * triCount + t2 : t2 * triCount + t1;
        if (seenEdgeKeys.has(key)) continue;
        seenEdgeKeys.add(key);
        const ax = ccx[t1];
        const ay = ccy[t1];
        const bx = ccx[t2];
        const by = ccy[t2];
        if (
          ax < 8 ||
          ax > width - 8 ||
          ay < 8 ||
          ay > height - 8 ||
          bx < 8 ||
          bx > width - 8 ||
          by < 8 ||
          by > height - 8
        ) {
          continue;
        }
        const edgeLen = Math.hypot(bx - ax, by - ay);
        if (edgeLen < 6 || edgeLen > Math.max(width, height) * 0.25) continue;
        sharedEdges.push([roundPt(ax, ay), roundPt(bx, by)]);
      }
    } else {
      const next = new Float64Array(pts.length);
      next.set(pts);
      for (let i = 0; i < realCount; i += 1) {
        const p = polys[i];
        if (p.length >= 3) {
          const [mx, my] = polygonCentroid(p);
          next[i * 2] = clamp(pts[i * 2] * 0.35 + mx * 0.65, 2, width - 2);
          next[i * 2 + 1] = clamp(pts[i * 2 + 1] * 0.35 + my * 0.65, 2, height - 2);
        }
      }
      pts = next;
    }
  }
  return { polygons: polys, sharedEdges };
}

interface MicroTerrainField {
  nx: number;
  ny: number;
  dx: number;
  dy: number;
  width: number;
  height: number;
  elev: Float32Array;
  minMeters: number;
  maxMeters: number;
  microContours: StreetMicroContourLevel[];
  coreCenter: Vec2;
  harborSide?: 'south' | 'east' | 'west';
}

function stitchContourSegments(
  segments: Array<[Vec2, Vec2]>,
  maxChain = 6,
): Vec2[][] {
  if (segments.length === 0) return [];
  const quant = (p: Vec2): string => `${Math.round(p[0] * 2)},${Math.round(p[1] * 2)}`;
  const adj = new Map<string, number[]>();
  for (let i = 0; i < segments.length; i += 1) {
    const k0 = quant(segments[i][0]);
    const k1 = quant(segments[i][1]);
    let a0 = adj.get(k0);
    if (!a0) {
      a0 = [];
      adj.set(k0, a0);
    }
    a0.push(i);
    let a1 = adj.get(k1);
    if (!a1) {
      a1 = [];
      adj.set(k1, a1);
    }
    a1.push(i);
  }

  const used = new Uint8Array(segments.length);
  const chains: Vec2[][] = [];
  for (let i = 0; i < segments.length; i += 1) {
    if (used[i]) continue;
    used[i] = 1;
    const chain: Vec2[] = [segments[i][0], segments[i][1]];

    const extend = (fromEnd: boolean) => {
      let guard = 0;
      while (guard < 400) {
        guard += 1;
        const tip = fromEnd ? chain[chain.length - 1] : chain[0];
        const bucket = adj.get(quant(tip));
        if (!bucket) break;
        let nextIdx = -1;
        for (let k = 0; k < bucket.length; k += 1) {
          if (!used[bucket[k]]) {
            nextIdx = bucket[k];
            break;
          }
        }
        if (nextIdx === -1) break;
        used[nextIdx] = 1;
        const seg = segments[nextIdx];
        const other = dist(seg[0], tip) < dist(seg[1], tip) ? seg[1] : seg[0];
        if (fromEnd) chain.push(other);
        else chain.unshift(other);
      }
    };
    extend(true);
    extend(false);

    if (chain.length >= 6) {
      // Decimate gently then 1 light Chaikin pass to stay razor-smooth & compact JSON
      const decimated: Vec2[] = [chain[0]];
      for (let p = 2; p < chain.length - 1; p += 2) {
        decimated.push(chain[p]);
      }
      decimated.push(chain[chain.length - 1]);
      const smoothed = chaikinSmoothOpen(decimated, 1).map(
        (pt): Vec2 => [Math.round(pt[0] * 10) / 10, Math.round(pt[1] * 10) / 10],
      );
      chains.push(smoothed);
    }
  }
  chains.sort((a, b) => b.length - a.length);
  return chains.slice(0, maxChain);
}

function extractMicroContoursMarchingSquares(
  elev: Float32Array,
  nx: number,
  ny: number,
  dx: number,
  dy: number,
  minMeters: number,
  maxMeters: number,
): StreetMicroContourLevel[] {
  const span = Math.max(8, maxMeters - minMeters);
  const rawStep = span / 6;
  const step = rawStep >= 10 ? 10 : rawStep >= 6 ? 8 : rawStep >= 4 ? 5 : 4;
  const levels: StreetMicroContourLevel[] = [];
  const startM = Math.ceil((minMeters + step * 0.45) / step) * step;

  for (let m = startM, idx = 0; m <= maxMeters - step * 0.3 && levels.length < 6; m += step, idx += 1) {
    const segs: Array<[Vec2, Vec2]> = [];
    for (let y = 0; y < ny - 1; y += 1) {
      const y0 = y * dy;
      const y1 = (y + 1) * dy;
      for (let x = 0; x < nx - 1; x += 1) {
        const i00 = y * nx + x;
        const v0 = elev[i00] - m;
        const v1 = elev[i00 + 1] - m;
        const v2 = elev[i00 + nx + 1] - m;
        const v3 = elev[i00 + nx] - m;
        const mask = (v0 >= 0 ? 1 : 0) | (v1 >= 0 ? 2 : 0) | (v2 >= 0 ? 4 : 0) | (v3 >= 0 ? 8 : 0);
        if (mask === 0 || mask === 15) continue;
        const x0 = x * dx;
        const x1 = (x + 1) * dx;
        const interp = (a: number, b: number, va: number, vb: number): number => {
          const d = vb - va;
          return Math.abs(d) < 1e-6 ? (a + b) * 0.5 : a + (b - a) * (-va / d);
        };
        const top: Vec2 = [interp(x0, x1, v0, v1), y0];
        const right: Vec2 = [x1, interp(y0, y1, v1, v2)];
        const bottom: Vec2 = [interp(x0, x1, v3, v2), y1];
        const left: Vec2 = [x0, interp(y0, y1, v0, v3)];
        switch (mask) {
          case 1:
          case 14:
            segs.push([left, top]);
            break;
          case 2:
          case 13:
            segs.push([top, right]);
            break;
          case 3:
          case 12:
            segs.push([left, right]);
            break;
          case 4:
          case 11:
            segs.push([right, bottom]);
            break;
          case 5:
            segs.push([left, bottom], [top, right]);
            break;
          case 6:
          case 9:
            segs.push([top, bottom]);
            break;
          case 7:
          case 8:
            segs.push([left, bottom]);
            break;
          case 10:
            segs.push([left, top], [right, bottom]);
            break;
        }
      }
    }
    const polylines = stitchContourSegments(segs, 5);
    if (polylines.length > 0) {
      levels.push({
        elevationMeters: m,
        isIndex: idx % 2 === 1,
        polylines,
      });
    }
  }
  return levels;
}

/**
 * LAYER 1 · Deterministic 2D Multi-Octave Noise Micro-Terrain Field (~96 × 60 grid).
 * Picks a natural off-center elevated ridge / headland site for `coreCenter`.
 */
function buildCityMicroTerrainField(
  width: number,
  height: number,
  config: ResolvedCityConfig,
  rng: Prng,
  anchors?: readonly BoundaryAnchor[],
): MicroTerrainField {
  const nx = 96;
  const ny = 60;
  const dx = width / (nx - 1);
  const dy = height / (ny - 1);
  const simplex = createSimplex2D(rng.fork('simplex'));
  const elev = new Float32Array(nx * ny);

  const isTerrace = /台地|高地|阶梯|山城|悬崖|丘陵|高台|terrace|ridge|bluff|citadel/i.test(
    config.rawPrompt,
  );
  const ridgeAngle = rng.range(0, Math.PI);
  const cosR = Math.cos(ridgeAngle);
  const sinR = Math.sin(ridgeAngle);
  const offX = rng.range(-17, 17);
  const offY = rng.range(-17, 17);

  // Off-center natural knoll bias so two distinct seeds always yield visibly distinct silhouettes
  const seaAnchor = anchors?.find((a) => a.kind === 'sea_lane');
  const harborSide: 'south' | 'east' | 'west' | undefined =
    config.morphology === 'crescent_harbor'
      ? seaAnchor?.edge === 'east'
        ? 'east'
        : seaAnchor?.edge === 'west'
          ? 'west'
          : seaAnchor?.edge === 'south'
            ? 'south'
            : rng.chance(0.55)
              ? 'south'
              : rng.chance(0.5)
                ? 'east'
                : 'west'
      : undefined;

  const hillBiasX =
    harborSide === 'east'
      ? rng.range(0.32, 0.46)
      : harborSide === 'west'
        ? rng.range(0.54, 0.68)
        : rng.range(0.34, 0.66);
  const hillBiasY =
    harborSide === 'south' ? rng.range(0.30, 0.46) : rng.range(0.32, 0.66);

  const reliefMeters = isTerrace ? 64 : 44;
  let minMeters = Infinity;
  let maxMeters = -Infinity;

  for (let y = 0; y < ny; y += 1) {
    const uY = y / (ny - 1);
    for (let x = 0; x < nx; x += 1) {
      const uX = x / (nx - 1);
      const n1 = fbm2D(simplex, uX * 2.8 + offX, uY * 2.0 + offY, { octaves: 4, gain: 0.52 });
      const n2 = fbm2D(simplex, uX * 5.6 - offY, uY * 4.4 + offX, { octaves: 2, gain: 0.45 });
      const rx = (uX - hillBiasX) * cosR + (uY - hillBiasY) * sinR;
      const ry = -(uX - hillBiasX) * sinR + (uY - hillBiasY) * cosR;
      const ridge = Math.exp(-(rx * rx * 5.8 + ry * ry * 14.0));
      let slope = 0;
      if (harborSide === 'south') slope = (0.58 - uY) * 0.9;
      else if (harborSide === 'east') slope = (0.58 - uX) * 0.9;
      else if (harborSide === 'west') slope = (uX - 0.42) * 0.9;

      let h = 0.42 + n1 * 0.36 + n2 * 0.1 + ridge * 0.44 + slope * 0.32;
      if (isTerrace) {
        // Gentle stepped terrace contour banding
        h = h * 0.72 + Math.round(h * 5.5) / 5.5 * 0.28;
      }
      const meters = Math.max(0, h * reliefMeters);
      elev[y * nx + x] = meters;
      if (meters < minMeters) minMeters = meters;
      if (meters > maxMeters) maxMeters = meters;
    }
  }

  // Pick off-center highest/best headland inside [0.32..0.68] × [0.30..0.70]
  const xLo = Math.floor(nx * (harborSide === 'west' ? 0.48 : 0.32));
  const xHi = Math.floor(nx * (harborSide === 'east' ? 0.52 : 0.68));
  const yLo = Math.floor(ny * 0.3);
  const yHi = Math.floor(ny * (harborSide === 'south' ? 0.52 : 0.7));

  let bestScore = -Infinity;
  let coreX = width * hillBiasX;
  let coreY = height * hillBiasY;
  for (let y = yLo; y <= yHi; y += 1) {
    const uY = y / (ny - 1);
    for (let x = xLo; x <= xHi; x += 1) {
      const uX = x / (nx - 1);
      const m = elev[y * nx + x];
      const dMid = Math.hypot(uX - 0.5, uY - 0.5);
      // Slight gentle pull keeps core off-center yet nicely framed
      const offCenterBonus = dMid >= 0.05 ? 3.2 : 0;
      const score = m + offCenterBonus - Math.max(0, dMid - 0.18) * 18;
      if (score > bestScore) {
        bestScore = score;
        coreX = x * dx;
        coreY = y * dy;
      }
    }
  }

  // Guarantee non-centered position for non-imperial cities
  if (Math.hypot(coreX - width * 0.5, coreY - height * 0.5) < Math.min(width, height) * 0.045) {
    const pushAng = rng.range(0, Math.PI * 2);
    coreX = clamp(coreX + Math.cos(pushAng) * width * 0.085, width * 0.32, width * 0.68);
    coreY = clamp(coreY + Math.sin(pushAng) * height * 0.075, height * 0.3, height * 0.7);
  }

  const microContours = extractMicroContoursMarchingSquares(
    elev,
    nx,
    ny,
    dx,
    dy,
    minMeters,
    maxMeters,
  );

  return {
    nx,
    ny,
    dx,
    dy,
    width,
    height,
    elev,
    minMeters,
    maxMeters,
    microContours,
    coreCenter: roundPt(coreX, coreY),
    ...(harborSide ? { harborSide } : {}),
  };
}

interface BuiltOrganicWaterways {
  waterFeatures: StreetWaterFeature[];
  centerlines: Vec2[][];
  narrows: Vec2[];
}

function buildSinuousCurve(
  p0: Vec2,
  p1: Vec2,
  amp: number,
  phase: number,
  freq: number,
  steps: number,
  simplex: ReturnType<typeof createSimplex2D>,
  width: number,
  height: number,
  clampInside = false,
): Vec2[] {
  const dx = p1[0] - p0[0];
  const dy = p1[1] - p0[1];
  const len = Math.hypot(dx, dy) || 1;
  const nx = -dy / len;
  const ny = dx / len;
  const raw: Vec2[] = [];
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const envelope = Math.sin(t * Math.PI);
    const wave =
      Math.sin(t * Math.PI * freq + phase) * 0.65 +
      fbm2D(simplex, t * 2.8 + phase, phase * 0.37, { octaves: 3 }) * 0.55;
    const off = wave * amp * (0.35 + 0.65 * envelope);
    const px = p0[0] + dx * t + nx * off;
    const py = p0[1] + dy * t + ny * off;
    raw.push(
      clampInside
        ? roundPt(clamp(px, 0, width), clamp(py, 0, height))
        : roundPt(px, py),
    );
  }
  return chaikinSmoothOpen(raw, 1).map((p) => roundPt(p[0], p[1]));
}

function buildOrganicWaterways(
  terrain: MicroTerrainField,
  config: ResolvedCityConfig,
  rng: Prng,
): BuiltOrganicWaterways {
  const { width, height, coreCenter } = terrain;
  const simplex = createSimplex2D(rng.fork('water-curve'));
  const mpu = config.metersPerUnit;
  const waterFeatures: StreetWaterFeature[] = [];
  const centerlines: Vec2[][] = [];
  const narrows: Vec2[] = [];

  if (config.waterFeatureMode === 'none' || config.waterFeatureMode === 'moat_ring') {
    return { waterFeatures, centerlines, narrows };
  }

  if (config.waterFeatureMode === 'coastal_harbor' || config.morphology === 'crescent_harbor') {
    // Noise-perturbed crescent bay occupying ~32%–46% of canvas (Phase 7 invariant: 0.25..0.55)
    const side = terrain.harborSide ?? 'south';
    const bayPts: Vec2[] = [];
    const segs = 36;
    if (side === 'south') {
      const bayTopBase = height * 0.56;
      bayPts.push([0, height], [0, bayTopBase + height * 0.08]);
      for (let i = 0; i <= segs; i += 1) {
        const t = i / segs;
        const x = t * width;
        const arch = -Math.sin(t * Math.PI) * height * 0.14;
        const horn = Math.pow(Math.abs(t - 0.5) * 2, 3) * height * 0.16;
        const n = fbm2D(simplex, t * 3.4, 1.3, { octaves: 3 }) * height * 0.055;
        bayPts.push([x, clamp(bayTopBase + arch + horn + n, height * 0.42, height * 0.88)]);
      }
      bayPts.push([width, height]);
    } else if (side === 'east') {
      const bayLeftBase = width * 0.69;
      bayPts.push([width, 0], [bayLeftBase + width * 0.08, 0]);
      for (let i = 0; i <= segs; i += 1) {
        const t = i / segs;
        const y = t * height;
        const arch = -Math.sin(t * Math.PI) * width * 0.09;
        const horn = Math.pow(Math.abs(t - 0.5) * 2, 3) * width * 0.11;
        const n = fbm2D(simplex, 2.7, t * 3.4, { octaves: 3 }) * width * 0.032;
        bayPts.push([clamp(bayLeftBase + arch + horn + n, width * 0.58, width * 0.88), y]);
      }
      bayPts.push([width, height]);
    } else {
      const bayRightBase = width * 0.31;
      bayPts.push([0, 0], [bayRightBase - width * 0.08, 0]);
      for (let i = 0; i <= segs; i += 1) {
        const t = i / segs;
        const y = t * height;
        const arch = Math.sin(t * Math.PI) * width * 0.09;
        const horn = -Math.pow(Math.abs(t - 0.5) * 2, 3) * width * 0.11;
        const n = fbm2D(simplex, 4.1, t * 3.4, { octaves: 3 }) * width * 0.032;
        bayPts.push([clamp(bayRightBase + arch + horn + n, width * 0.12, width * 0.42), y]);
      }
      bayPts.push([0, height]);
    }

    const bayPoly = makeClosedCwPolygon(bayPts);
    // Projecting wooden piers along the inner crescent curve
    const piers: Vec2[][] = [];
    const pierLen = mToUClamped(68, mpu, 18, 42);
    const pierHalfW = mToUClamped(7, mpu, 2.0, 4.5);
    const pierFracs = [0.28, 0.41, 0.54, 0.67, 0.78];
    for (const f of pierFracs) {
      const idx = clamp(Math.floor(2 + f * segs), 2, bayPts.length - 3);
      const p = bayPts[idx];
      const q = bayPts[idx + 1];
      const tx = q[0] - p[0];
      const ty = q[1] - p[1];
      const tl = Math.hypot(tx, ty) || 1;
      const ux = tx / tl;
      const uy = ty / tl;
      // Inward normal pointing into the bay water
      let nx = -uy;
      let ny = ux;
      const probe: Vec2 = [p[0] + nx * 16, p[1] + ny * 16];
      if (!pointInPolygon(probe, bayPoly)) {
        nx = -nx;
        ny = -ny;
      }
      piers.push(
        makeClosedCwPolygon([
          [p[0] - ux * pierHalfW, p[1] - uy * pierHalfW],
          [p[0] + ux * pierHalfW, p[1] + uy * pierHalfW],
          [p[0] + nx * pierLen + ux * pierHalfW * 0.8, p[1] + ny * pierLen + uy * pierHalfW * 0.8],
          [p[0] + nx * pierLen - ux * pierHalfW * 0.8, p[1] + ny * pierLen - uy * pierHalfW * 0.8],
        ]),
      );
    }

    waterFeatures.push({
      id: 'wf_harbor_bay',
      kind: 'harbor',
      polygon: bayPoly,
      piers,
    });
    return { waterFeatures, centerlines, narrows };
  }

  if (config.waterFeatureMode === 'canal_network' || config.morphology === 'canal_venice') {
    const grandW = mToUClamped(115, mpu, 24, 42);
    const branchW = mToUClamped(58, mpu, 12, 22);
    const horiz = rng.chance(0.55);
    const grandLine = horiz
      ? buildSinuousCurve(
          [-20, coreCenter[1] + rng.range(-120, 120)],
          [width + 20, coreCenter[1] + rng.range(-120, 120)],
          115,
          rng.range(0, Math.PI * 2),
          2.0,
          18,
          simplex,
          width,
          height,
        )
      : buildSinuousCurve(
          [coreCenter[0] + rng.range(-140, 140), -20],
          [coreCenter[0] + rng.range(-140, 140), height + 20],
          115,
          rng.range(0, Math.PI * 2),
          2.0,
          18,
          simplex,
          width,
          height,
        );
    const grandPoly = buildRibbonPolygon(grandLine, grandW, width, height);
    waterFeatures.push({
      id: 'wf_grand_canal',
      kind: 'canal',
      polygon: grandPoly,
      centerline: grandLine,
      bridges: [],
      piers: [],
    });
    centerlines.push(grandLine);

    // 3 branch canals carving distinct canal-ringed islands
    const branchFracs = [0.28, 0.5, 0.72];
    for (let i = 0; i < branchFracs.length; i += 1) {
      const f = branchFracs[i];
      const bLine = horiz
        ? buildSinuousCurve(
            [width * f + rng.range(-65, 65), -15],
            [width * f + rng.range(-65, 65), height + 15],
            52,
            rng.range(0, Math.PI * 2),
            1.4,
            14,
            simplex,
            width,
            height,
          )
        : buildSinuousCurve(
            [-15, height * f + rng.range(-55, 55)],
            [width + 15, height * f + rng.range(-55, 55)],
            52,
            rng.range(0, Math.PI * 2),
            1.4,
            14,
            simplex,
            width,
            height,
          );
      const bPoly = buildRibbonPolygon(bLine, branchW, width, height);
      waterFeatures.push({
        id: `wf_branch_canal_${i + 1}`,
        kind: 'canal',
        polygon: bPoly,
        centerline: bLine,
        bridges: [],
      });
      centerlines.push(bLine);
      const mid = samplePolylineMidpointAndTangent(bLine, 0.5);
      if (mid) narrows.push(mid.point);
    }

    // Add projecting canal piers along the Grand Canal
    const grandWf = waterFeatures[0];
    const pLen = mToUClamped(32, mpu, 8, 16);
    const pHW = mToUClamped(5, mpu, 1.5, 3.2);
    for (const f of [0.28, 0.52, 0.74]) {
      const s = samplePolylineMidpointAndTangent(grandLine, f);
      if (!s) continue;
      const nx = -Math.sin(s.angle);
      const ny = Math.cos(s.angle);
      const side = f === 0.52 ? -1 : 1;
      const base: Vec2 = [s.point[0] + nx * side * grandW * 0.48, s.point[1] + ny * side * grandW * 0.48];
      grandWf.piers!.push(
        makeClosedCwPolygon([
          [base[0] - Math.cos(s.angle) * pHW, base[1] - Math.sin(s.angle) * pHW],
          [base[0] + Math.cos(s.angle) * pHW, base[1] + Math.sin(s.angle) * pHW],
          [
            base[0] - nx * side * pLen + Math.cos(s.angle) * pHW,
            base[1] - ny * side * pLen + Math.sin(s.angle) * pHW,
          ],
          [
            base[0] - nx * side * pLen - Math.cos(s.angle) * pHW,
            base[1] - ny * side * pLen - Math.sin(s.angle) * pHW,
          ],
        ]),
      );
    }
    for (const f of [0.25, 0.5, 0.75]) {
      const s = samplePolylineMidpointAndTangent(grandLine, f);
      if (s) narrows.push(s.point);
    }
    return { waterFeatures, centerlines, narrows };
  }

  // `through_river` or `river_island`
  const isIsland = config.waterFeatureMode === 'river_island';
  const isMetropolisRiver = config.morphology === 'river_metropolis';
  const riverW = isMetropolisRiver
    ? mToUClamped(135, mpu, 28, 48)
    : mToUClamped(98, mpu, 22, 38);
  const horizontal = rng.chance(0.62);
  const bendOffset = isMetropolisRiver
    ? rng.range(-48, 48)
    : rng.range(115, 210) * (rng.chance(0.5) ? 1 : -1);

  const pStart: Vec2 = horizontal
    ? [-24, clamp(coreCenter[1] + bendOffset + rng.range(-120, 120), height * 0.16, height * 0.84)]
    : [clamp(coreCenter[0] + bendOffset + rng.range(-180, 180), width * 0.16, width * 0.84), -24];
  const pEnd: Vec2 = horizontal
    ? [width + 24, clamp(coreCenter[1] + bendOffset + rng.range(-120, 120), height * 0.16, height * 0.84)]
    : [clamp(coreCenter[0] + bendOffset + rng.range(-180, 180), width * 0.16, width * 0.84), height + 24];

  if (isIsland) {
    // Two diverging curved channels framing a natural central river island around `coreCenter`
    const perpX = horizontal ? 0 : 1;
    const perpY = horizontal ? 1 : 0;
    const islandHalfW = mToUClamped(150, mpu, 42, 76);
    const branchW = riverW * 0.62;
    for (const side of [-1, 1] as const) {
      const midPt: Vec2 = [
        coreCenter[0] + perpX * side * islandHalfW,
        coreCenter[1] + perpY * side * islandHalfW,
      ];
      const legA = buildSinuousCurve(pStart, midPt, 28, side * 1.1, 1.0, 9, simplex, width, height);
      const legB = buildSinuousCurve(midPt, pEnd, 28, -side * 0.9, 1.0, 9, simplex, width, height);
      const line = [...legA, ...legB.slice(1)];
      waterFeatures.push({
        id: side < 0 ? 'wf_river_north' : 'wf_river_south',
        kind: 'river',
        polygon: buildRibbonPolygon(line, branchW, width, height),
        centerline: line,
        bridges: [],
        piers: [],
      });
      centerlines.push(line);
      const s1 = samplePolylineMidpointAndTangent(line, 0.34);
      const s2 = samplePolylineMidpointAndTangent(line, 0.52);
      const s3 = samplePolylineMidpointAndTangent(line, 0.7);
      if (s1) narrows.push(s1.point);
      if (s2) narrows.push(s2.point);
      if (s3) narrows.push(s3.point);
    }
  } else {
    const line = buildSinuousCurve(
      pStart,
      pEnd,
      rng.range(72, 130),
      rng.range(0, Math.PI * 2),
      rng.range(1.6, 2.3),
      20,
      simplex,
      width,
      height,
    );
    const poly = buildRibbonPolygon(line, riverW, width, height);
    const piers: Vec2[][] = [];
    if (isMetropolisRiver) {
      const pLen = mToUClamped(34, mpu, 9, 18);
      const pHW = mToUClamped(5.5, mpu, 1.8, 3.6);
      for (const f of [0.34, 0.56, 0.72]) {
        const s = samplePolylineMidpointAndTangent(line, f);
        if (!s) continue;
        const nx = -Math.sin(s.angle);
        const ny = Math.cos(s.angle);
        const side = f === 0.56 ? -1 : 1;
        const base: Vec2 = [s.point[0] + nx * side * riverW * 0.48, s.point[1] + ny * side * riverW * 0.48];
        piers.push(
          makeClosedCwPolygon([
            [base[0] - Math.cos(s.angle) * pHW, base[1] - Math.sin(s.angle) * pHW],
            [base[0] + Math.cos(s.angle) * pHW, base[1] + Math.sin(s.angle) * pHW],
            [
              base[0] - nx * side * pLen + Math.cos(s.angle) * pHW,
              base[1] - ny * side * pLen + Math.sin(s.angle) * pHW,
            ],
            [
              base[0] - nx * side * pLen - Math.cos(s.angle) * pHW,
              base[1] - ny * side * pLen - Math.sin(s.angle) * pHW,
            ],
          ]),
        );
      }
    }
    waterFeatures.push({
      id: 'wf_main_river',
      kind: 'river',
      polygon: poly,
      centerline: line,
      bridges: [],
      ...(piers.length > 0 ? { piers } : {}),
    });
    centerlines.push(line);
    // Natural fording narrows spaced >= 120m apart so A* routes converge onto only 2–4 bridges
    for (const f of [0.28, 0.5, 0.72]) {
      const s = samplePolylineMidpointAndTangent(line, f);
      if (s) narrows.push(s.point);
    }
  }

  return { waterFeatures, centerlines, narrows };
}

/**
 * LAYER 2 · Terrain-slope & river-crossing penalized grid A* pathfinder.
 * Roads bend naturally along elevation contours and converge on narrow river crossings.
 */
function routeTerrainAStar(
  terrain: MicroTerrainField,
  waterMask: Uint8Array,
  narrowMask: Uint8Array,
  startPt: Vec2,
  endPt: Vec2,
  slopeWeight = 1.6,
  waterCost = 24,
): Vec2[] {
  const { nx, ny, dx, dy, elev } = terrain;
  const total = nx * ny;
  const sx = clamp(Math.round(startPt[0] / dx), 0, nx - 1);
  const sy = clamp(Math.round(startPt[1] / dy), 0, ny - 1);
  const gx = clamp(Math.round(endPt[0] / dx), 0, nx - 1);
  const gy = clamp(Math.round(endPt[1] / dy), 0, ny - 1);
  const startId = sy * nx + sx;
  const goalId = gy * nx + gx;

  if (startId === goalId) {
    return [roundPt(startPt[0], startPt[1]), roundPt(endPt[0], endPt[1])];
  }

  const gScore = new Float64Array(total);
  gScore.fill(Infinity);
  const cameFrom = new Int32Array(total).fill(-1);
  const closed = new Uint8Array(total);
  const heap = new MinHeap(512);

  gScore[startId] = 0;
  heap.push(startId, Math.hypot((gx - sx) * dx, (gy - sy) * dy));

  const dxs = [-1, 1, 0, 0, -1, 1, -1, 1];
  const dys = [0, 0, -1, 1, -1, -1, 1, 1];
  const stepDist = [dx, dx, dy, dy, Math.hypot(dx, dy), Math.hypot(dx, dy), Math.hypot(dx, dy), Math.hypot(dx, dy)];

  while (heap.size > 0) {
    const curr = heap.pop();
    if (curr === goalId) break;
    if (closed[curr]) continue;
    closed[curr] = 1;
    const cx = curr % nx;
    const cy = Math.floor(curr / nx);
    const ce = elev[curr];

    for (let k = 0; k < 8; k += 1) {
      const nxIdx = cx + dxs[k];
      const nyIdx = cy + dys[k];
      if (nxIdx < 0 || nxIdx >= nx || nyIdx < 0 || nyIdx >= ny) continue;
      const nb = nyIdx * nx + nxIdx;
      if (closed[nb]) continue;

      const dE = Math.abs(elev[nb] - ce);
      let mult = 1 + slopeWeight * (dE / 10);
      if (waterMask[nb]) {
        mult *= narrowMask[nb] ? 3.2 : waterCost;
      }
      const tentative = gScore[curr] + stepDist[k] * mult;
      if (tentative < gScore[nb]) {
        gScore[nb] = tentative;
        cameFrom[nb] = curr;
        const h = Math.hypot((gx - nxIdx) * dx, (gy - nyIdx) * dy);
        heap.push(nb, tentative + h * 0.96);
      }
    }
  }

  const raw: Vec2[] = [];
  let trace = goalId;
  if (cameFrom[trace] === -1) {
    return buildCurvedPath(startPt, endPt, 18, terrain.width, terrain.height, 2);
  }
  while (trace !== -1 && trace !== startId) {
    const tx = trace % nx;
    const ty = Math.floor(trace / nx);
    raw.push([tx * dx, ty * dy]);
    trace = cameFrom[trace];
  }
  raw.push([startPt[0], startPt[1]]);
  raw.reverse();
  raw[raw.length - 1] = [endPt[0], endPt[1]];

  // Gentle decimation + 1 Chaikin pass -> silky-smooth curved arterial with ~4× fewer segments!
  const dec: Vec2[] = [raw[0]];
  for (let i = 3; i < raw.length - 1; i += 3) {
    dec.push(raw[i]);
  }
  dec.push(raw[raw.length - 1]);
  return chaikinSmoothOpen(dec, 1).map((p) =>
    roundPt(clamp(p[0], 0, terrain.width), clamp(p[1], 0, terrain.height)),
  );
}

/**
 * Computes terrain-weighted Dijkstra travel distance from `origin` across the Layer 1 grid,
 * so wall rings wrap organic topographic clusters rather than Euclidean ellipses.
 */
function computeTerrainDistanceField(
  terrain: MicroTerrainField,
  waterMask: Uint8Array,
  origin: Vec2,
): Float64Array {
  const { nx, ny, dx, dy, elev } = terrain;
  const total = nx * ny;
  const distField = new Float64Array(total);
  distField.fill(Infinity);
  const visited = new Uint8Array(total);
  const heap = new MinHeap(512);

  const ox = clamp(Math.round(origin[0] / dx), 0, nx - 1);
  const oy = clamp(Math.round(origin[1] / dy), 0, ny - 1);
  const oId = oy * nx + ox;
  distField[oId] = 0;
  heap.push(oId, 0);

  const dxs = [-1, 1, 0, 0, -1, 1, -1, 1];
  const dys = [0, 0, -1, 1, -1, -1, 1, 1];
  const stepDist = [dx, dx, dy, dy, Math.hypot(dx, dy), Math.hypot(dx, dy), Math.hypot(dx, dy), Math.hypot(dx, dy)];

  while (heap.size > 0) {
    const curr = heap.pop();
    if (visited[curr]) continue;
    visited[curr] = 1;
    const cx = curr % nx;
    const cy = Math.floor(curr / nx);
    const ce = elev[curr];
    for (let k = 0; k < 8; k += 1) {
      const ix = cx + dxs[k];
      const iy = cy + dys[k];
      if (ix < 0 || ix >= nx || iy < 0 || iy >= ny) continue;
      const nb = iy * nx + ix;
      if (visited[nb]) continue;
      const mult = 1 + Math.abs(elev[nb] - ce) * 0.08 + (waterMask[nb] ? 0.85 : 0);
      const nextD = distField[curr] + stepDist[k] * mult;
      if (nextD < distField[nb]) {
        distField[nb] = nextD;
        heap.push(nb, nextD);
      }
    }
  }
  return distField;
}

/**
 * LAYER 4 · Extracts a non-symmetric organic outer boundary hull directly from the
 * actual outer vertices of a cluster of Voronoi urban blocks.
 */
function extractOrganicHullFromBlocks(
  blockPolys: readonly Vec2[][],
  fallbackCenter: Vec2,
  expandPad: number,
  width: number,
  height: number,
  sectorCount = 36,
  clampInsideRing?: readonly Vec2[],
  clampMargin = 16,
): Vec2[] {
  let sx = 0;
  let sy = 0;
  let ptCount = 0;
  for (const poly of blockPolys) {
    const open = stripClosingDuplicate(poly);
    for (const v of open) {
      sx += v[0];
      sy += v[1];
      ptCount += 1;
    }
  }
  const cx = ptCount > 0 ? sx / ptCount : fallbackCenter[0];
  const cy = ptCount > 0 ? sy / ptCount : fallbackCenter[1];

  const radii = new Float64Array(sectorCount);
  for (const poly of blockPolys) {
    const open = stripClosingDuplicate(poly);
    for (const v of open) {
      const dx = v[0] - cx;
      const dy = v[1] - cy;
      const r = Math.hypot(dx, dy);
      let ang = Math.atan2(dy, dx);
      if (ang < 0) ang += Math.PI * 2;
      const sec = Math.floor((ang / (Math.PI * 2)) * sectorCount) % sectorCount;
      if (r > radii[sec]) radii[sec] = r;
    }
  }

  // Fill empty sectors by circular interpolation from neighbors
  let avgR = 0;
  let filled = 0;
  for (let i = 0; i < sectorCount; i += 1) {
    if (radii[i] > 0) {
      avgR += radii[i];
      filled += 1;
    }
  }
  avgR = filled > 0 ? avgR / filled : 140;
  for (let i = 0; i < sectorCount; i += 1) {
    if (radii[i] <= 0) {
      const prev = radii[(i - 1 + sectorCount) % sectorCount] || avgR;
      const next = radii[(i + 1) % sectorCount] || avgR;
      radii[i] = (prev + next) * 0.5;
    }
  }

  // Light 1-pass circular smoothing (preserves organic asymmetric shape, kills single-vertex spikes)
  const smoothR = new Float64Array(sectorCount);
  for (let i = 0; i < sectorCount; i += 1) {
    const p = radii[(i - 1 + sectorCount) % sectorCount];
    const c = radii[i];
    const n = radii[(i + 1) % sectorCount];
    smoothR[i] = p * 0.22 + c * 0.56 + n * 0.22 + expandPad;
  }

  // Enforce strict containment inside outer hull when building inner/palace rings
  const clampOpen = clampInsideRing ? stripClosingDuplicate(clampInsideRing) : null;
  const pts: Vec2[] = [];
  for (let i = 0; i < sectorCount; i += 1) {
    const ang = ((i + 0.5) / sectorCount) * Math.PI * 2;
    let r = smoothR[i];
    if (clampOpen && clampOpen.length >= 3) {
      const hit = intersectRayWithClosedPolygon(
        [cx, cy],
        [cx + Math.cos(ang) * 4000, cy + Math.sin(ang) * 4000],
        clampOpen,
      );
      if (hit) {
        const maxR = Math.max(24, dist([cx, cy], hit.point) - clampMargin);
        if (r > maxR) r = maxR;
      }
    }
    pts.push(
      roundPt(
        clamp(cx + Math.cos(ang) * r, 24, width - 24),
        clamp(cy + Math.sin(ang) * r, 24, height - 24),
      ),
    );
  }
  return makeClosedCwPolygon(pts);
}

/**
 * PHASE 10 TRUE 6-LAYER ORGANIC NOISE-DRIVEN CITY ENGINE
 * Replaces concentric-ellipse + radial-spoke spiderwebs for:
 * `organic_medieval`, `river_metropolis`, `crescent_harbor`, `canal_venice`.
 */
function buildOrganicCityLayout6Layer(
  settlementKind: SettlementKind,
  title: string,
  width: number,
  height: number,
  anchors: readonly BoundaryAnchor[],
  config: ResolvedCityConfig,
  rng: Prng,
): BuiltCityLayoutResult {
  const mpu = config.metersPerUnit;

  // ── LAYER 1: Deterministic 2D Multi-Octave Noise Micro-Terrain Field ──
  const terrain = buildCityMicroTerrainField(
    width,
    height,
    config,
    rng.fork('layer1-terrain'),
    anchors,
  );
  const coreCenter = terrain.coreCenter;
  const [cx, cy] = coreCenter;
  const simplex = createSimplex2D(rng.fork('city-blob'));

  // ── LAYER 2: Sinuous Waterways + Terrain-Following A* Arterials ──
  const waterways = buildOrganicWaterways(terrain, config, rng.fork('layer2-water'));
  const waterFeatures = waterways.waterFeatures;
  const waterCaches = waterFeatures.map((wf) => buildPolygonCache(wf.polygon));

  // Rasterize water & natural crossing narrows onto the Layer 1 grid
  const totalNodes = terrain.nx * terrain.ny;
  const waterMask = new Uint8Array(totalNodes);
  const narrowMask = new Uint8Array(totalNodes);
  for (let y = 0; y < terrain.ny; y += 1) {
    const py = y * terrain.dy;
    for (let x = 0; x < terrain.nx; x += 1) {
      const px = x * terrain.dx;
      const idx = y * terrain.nx + x;
      for (let w = 0; w < waterCaches.length; w += 1) {
        const wc = waterCaches[w];
        if (
          px >= wc.bbox[0] &&
          px <= wc.bbox[2] &&
          py >= wc.bbox[1] &&
          py <= wc.bbox[3] &&
          pointInOpenPolyXY(px, py, wc.open)
        ) {
          waterMask[idx] = 1;
          break;
        }
      }
      if (waterMask[idx]) {
        for (const nr of waterways.narrows) {
          if (Math.hypot(px - nr[0], py - nr[1]) < 42) {
            narrowMask[idx] = 1;
            break;
          }
        }
      }
    }
  }

  // Incoming overland approaches (guaranteed >= 4 well-distributed entry points)
  const approaches = collectOverlandApproaches(anchors, 4, width, height, rng);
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

  // District hub nodes offset naturally on high ground / opposite riverbanks around coreCenter
  const rx = width * config.rxRatio;
  const ry = height * config.ryRatio;
  const hubOffsets: Array<[number, number]> = [
    [-0.44, -0.22],
    [0.44, -0.18],
    [-0.36, 0.36],
    [0.4, 0.34],
  ];
  const districtHubs: Vec2[] = [];
  for (const [ox, oy] of hubOffsets) {
    const cand: Vec2 = [
      clamp(cx + ox * rx + rng.range(-36, 36), 80, width - 80),
      clamp(cy + oy * ry + rng.range(-28, 28), 70, height - 70),
    ];
    if (!waterCaches.some((wc) => pointInPolygon(cand, wc.open))) {
      districtHubs.push(roundPt(cand[0], cand[1]));
    }
  }

  const streets: StreetSegment[] = [];
  const routes: RouteEntity[] = [];
  const settlements: SettlementEntity[] = [];
  const annotations: AnnotationEntity[] = [];
  const trees: StreetTreeDot[] = [];
  let streetSeq = 1;

  const hubId = 'street_hub_center';
  const hubName = `${title}中心广场`;
  settlements.push({
    id: hubId,
    name: hubName,
    kind: settlementKind,
    status: 'thriving',
    position: roundPt(cx, cy),
    realmId: null,
    importance: 5,
    source: 'generated',
  });

  const arterialW = Math.round(mToUClamped(16, mpu, 2.8, 10) * 100) / 100;
  const streetW = Math.round(mToUClamped(8.8, mpu, 1.5, 6.2) * 100) / 100;
  const hubStreetW = Math.round(mToUClamped(11.0, mpu, 1.9, 7.2) * 100) / 100;
  const bridgeDeckW = Math.round(mToUClamped(12.2, mpu, 2.2, 8.2) * 100) / 100;

  // Step A: Select 2–4 crisp, short, strictly perpendicular bridges per river/canal FIRST
  const approvedBridgeHeads: Vec2[] = [];
  for (const wf of waterFeatures) {
    if ((wf.kind !== 'river' && wf.kind !== 'canal') || !wf.centerline) continue;
    const isCanal = wf.kind === 'canal';
    const minB = isCanal ? 2 : config.morphology === 'river_metropolis' ? 3 : 2;
    const maxB = isCanal ? 4 : config.waterFeatureMode === 'river_island' ? 4 : 4;
    const selected = selectDisciplinedPerpendicularBridges(
      wf,
      coreCenter,
      rx,
      ry,
      Math.min(arterialW * 1.18, bridgeDeckW * 1.12),
      mpu,
      minB,
      maxB,
      width,
      height,
    );
    wf.bridges = selected.map((s) => s.spec);
    for (const s of selected) {
      approvedBridgeHeads.push(s.bankStart, s.bankEnd);
      streets.push({
        id: `st_br_${streetSeq++}`,
        kind: 'street',
        points: [s.bankStart, s.bankEnd],
        width: bridgeDeckW,
      });
    }
  }

  // Step B: Route L1 arterials (14m–20m), clipped strictly at riverbanks (ZERO diagonal water slashes!)
  const overlandApproaches = approaches.filter((a) => a.kind !== 'sea_lane');
  const arterialPaths: Vec2[][] = [];
  for (const app of overlandApproaches) {
    const rawPts = routeTerrainAStar(
      terrain,
      waterMask,
      narrowMask,
      app.position,
      coreCenter,
      1.65,
      config.morphology === 'canal_venice' ? 7.5 : 22,
    );
    const dryStubs = clipStreetPolylineOutsideWater(rawPts, waterCaches, 0.8);
    const segKind: StreetSegment['kind'] = app.kind === 'railway' ? 'rail' : 'arterial';
    const segW = app.kind === 'railway' ? Math.max(2.6, arterialW * 0.72) : arterialW;
    for (let sIdx = 0; sIdx < dryStubs.length; sIdx += 1) {
      const stub = dryStubs[sIdx];
      arterialPaths.push(stub);
      streets.push({
        id: `st_art_${streetSeq++}`,
        kind: segKind,
        points: stub,
        width: segW,
        ...(sIdx === 0 && app.targetName
          ? { name: `${app.targetName}${app.kind === 'railway' ? '铁路' : '大道'}` }
          : {}),
      });
      // Connect riverbank-terminated arterial ends gently along the dry bank to nearest approved bridgehead
      if (approvedBridgeHeads.length > 0 && waterCaches.length > 0) {
        const endPt = stub[stub.length - 1];
        if (isPointInWaterWithPad(endPt, waterCaches, mToUClamped(16, mpu, 4, 12))) {
          let nearest: Vec2 | null = null;
          let bestD = Infinity;
          for (const bh of approvedBridgeHeads) {
            const d = dist(endPt, bh);
            if (d < bestD && d > 10 && d < mToUClamped(260, mpu, 55, 160)) {
              // Ensure connector stays dry
              if (clipSegmentOutsideWater(endPt, bh, waterCaches, 0).length === 1) {
                bestD = d;
                nearest = bh;
              }
            }
          }
          if (nearest) {
            streets.push({
              id: `st_bconn_${streetSeq++}`,
              kind: 'street',
              points: [endPt, nearest],
              width: hubStreetW,
            });
          }
        }
      }
    }
  }

  // Secondary terrain-following cross-hub connector streets, clipped strictly dry outside rivers!
  for (let i = 0; i < districtHubs.length; i += 1) {
    const a = districtHubs[i];
    const b = districtHubs[(i + 1) % districtHubs.length];
    if (dist(a, b) < 120) continue;
    const rawPts = routeTerrainAStar(
      terrain,
      waterMask,
      narrowMask,
      a,
      b,
      1.4,
      config.morphology === 'canal_venice' ? 5.5 : 16,
    );
    const dryStubs = clipStreetPolylineOutsideWater(rawPts, waterCaches, 0.8);
    for (const stub of dryStubs) {
      streets.push({
        id: `st_hub_${streetSeq++}`,
        kind: 'street',
        points: stub,
        width: hubStreetW,
      });
    }
  }

  // ── LAYER 3: Lloyd-Relaxed Voronoi Irregular Organic Urban Blocks (180–340) ──
  const insideOrganicCityFootprint = (x: number, y: number): boolean => {
    const dx = (x - cx) / rx;
    const dy = (y - cy) / ry;
    const baseR = Math.hypot(dx, dy);
    const theta = Math.atan2(dy, dx);
    const wobble =
      fbm2D(simplex, Math.cos(theta) * 1.8 + 3.1, Math.sin(theta) * 1.8 + 1.7, {
        octaves: 3,
      }) * 0.24;
    if (baseR > 0.94 + wobble) return false;
    if (x < 34 || x > width - 34 || y < 34 || y > height - 34) return false;
    return true;
  };

  const targetUrbanSites =
    config.morphology === 'canal_venice'
      ? 330
      : config.cityScale === 'megacity'
        ? 275
        : config.cityScale === 'grand_city'
          ? 235
          : 195;
  const voronoiSites: Vec2[] = [coreCenter];
  // Seed district hubs first
  for (const h of districtHubs) voronoiSites.push(h);

  // Jittered fill biased slightly denser near coreCenter & riverbanks
  let attempts = 0;
  while (voronoiSites.length < targetUrbanSites && attempts < targetUrbanSites * 16) {
    attempts += 1;
    const u = Math.pow(rng.next(), 0.72);
    const th = rng.range(0, Math.PI * 2);
    const px = cx + Math.cos(th) * rx * u * 1.08;
    const py = cy + Math.sin(th) * ry * u * 1.08;
    if (!insideOrganicCityFootprint(px, py)) continue;
    if (waterCaches.some((wc) => pointInPolygon([px, py], wc.open))) continue;
    if (voronoiSites.some((s) => Math.hypot(s[0] - px, s[1] - py) < 15)) continue;
    voronoiSites.push([px, py]);
  }
  const urbanSiteCount = voronoiSites.length;

  // Add sparse countryside ring sites so outer urban Voronoi cells terminate cleanly
  for (let r = 0; r < 6; r += 1) {
    for (let c = 0; c < 10; c += 1) {
      const gx = ((c + rng.range(0.2, 0.8)) / 10) * width;
      const gy = ((r + rng.range(0.2, 0.8)) / 6) * height;
      if (insideOrganicCityFootprint(gx, gy)) continue;
      voronoiSites.push([gx, gy]);
    }
  }

  const voronoiRes = computeClippedVoronoiWithSharedEdges(
    voronoiSites,
    urbanSiteCount,
    width,
    height,
    1,
  );
  const allVoronoiCells = voronoiRes.polygons;

  // ── LAYER 3B: Connected Shared-Edge L2 Street Graph (kills roadless sand islands!) ──
  let vorEdgeSeq = 1;
  for (let i = 0; i < voronoiRes.sharedEdges.length; i += 1) {
    const [ea, eb] = voronoiRes.sharedEdges[i];
    const mid: Vec2 = [(ea[0] + eb[0]) * 0.5, (ea[1] + eb[1]) * 0.5];
    if (!insideOrganicCityFootprint(mid[0], mid[1])) continue;
    const dryPieces = clipSegmentOutsideWater(ea, eb, waterCaches, 0.5);
    for (let k = 0; k < dryPieces.length; k += 1) {
      const [p0, p1] = dryPieces[k];
      if (dist(p0, p1) < 8) continue;
      streets.push({
        id: `sv_${vorEdgeSeq++}`,
        kind: 'street',
        points: [p0, p1],
        width: streetW,
      });
    }
  }

  // ── LAYER 4 PRE-PASS: Terrain-Weighted Travel Distance for Ring Classification ──
  const travelDistField = computeTerrainDistanceField(terrain, waterMask, coreCenter);
  const sampleTravelDist = (pt: Vec2): number => {
    const ix = clamp(Math.round(pt[0] / terrain.dx), 0, terrain.nx - 1);
    const iy = clamp(Math.round(pt[1] / terrain.dy), 0, terrain.ny - 1);
    return travelDistField[iy * terrain.nx + ix];
  };

  interface RawUrbanCell {
    polygon: Vec2[];
    centroid: Vec2;
    travelDist: number;
    nearWater: boolean;
    nearArterial: boolean;
  }

  const rawUrbanCells: RawUrbanCell[] = [];
  for (let i = 0; i < urbanSiteCount; i += 1) {
    const cell = allVoronoiCells[i];
    if (!cell || cell.length < 3) continue;
    const c = polygonCentroid(cell);
    if (!insideOrganicCityFootprint(c[0], c[1])) continue;
    if (waterCaches.some((wc) => pointInPolygon(c, wc.open))) continue;
    // Keep blocks flush against L2 shared-edge street setbacks (kills floating sand islands!)
    const insetFactor = rng.range(0.91, 0.95);
    const shrunk = shrinkPolygon(cell, insetFactor, c);
    const open = stripClosingDuplicate(shrunk);
    if (open.length < 3 || polygonArea(open) < 420) continue;

    const nearWater = waterCaches.some((wc) => minDistanceToOpenRing(c, wc.open) < 58);
    const nearArterial = arterialPaths.some((p) => distanceToPolyline(c, p) < 44);
    rawUrbanCells.push({
      polygon: shrunk,
      centroid: c,
      travelDist: sampleTravelDist(c),
      nearWater,
      nearArterial,
    });
  }

  // Sort by terrain-weighted travel distance from `coreCenter`
  rawUrbanCells.sort((a, b) => a.travelDist - b.travelDist);

  // Classify urban blocks into functional rings by travel distance quantiles
  const palaceCutoffIdx =
    config.wallRings === 3 ? Math.max(8, Math.floor(rawUrbanCells.length * 0.14)) : 0;
  const innerCutoffIdx =
    config.wallRings >= 2 ? Math.max(palaceCutoffIdx + 16, Math.floor(rawUrbanCells.length * 0.44)) : 0;

  // Build TRUE non-symmetric outer boundary hulls wrapping each ring's Voronoi block clusters
  const allUrbanPolys = rawUrbanCells.map((u) => u.polygon);
  const outerHull =
    config.wallRings >= 1
      ? extractOrganicHullFromBlocks(allUrbanPolys, coreCenter, 12, width, height, 38)
      : undefined;
  const innerHull =
    config.wallRings >= 2 && innerCutoffIdx > 0
      ? extractOrganicHullFromBlocks(
          rawUrbanCells.slice(0, innerCutoffIdx).map((u) => u.polygon),
          coreCenter,
          8,
          width,
          height,
          32,
          outerHull,
          mToUClamped(65, mpu, 24, 48),
        )
      : undefined;
  const palaceHull =
    config.wallRings === 3 && palaceCutoffIdx > 0
      ? extractOrganicHullFromBlocks(
          rawUrbanCells.slice(0, palaceCutoffIdx).map((u) => u.polygon),
          coreCenter,
          6,
          width,
          height,
          24,
          innerHull,
          mToUClamped(55, mpu, 20, 42),
        )
      : undefined;

  const urbanBoundaryRing =
    outerHull ?? extractOrganicHullFromBlocks(allUrbanPolys, coreCenter, 10, width, height, 36);

  const wallResult = buildMultiRingWalls(
    urbanBoundaryRing,
    [width * 0.5, height * 0.5],
    coreCenter,
    approaches,
    config,
    width,
    height,
    waterFeatures.map((wf) => wf.polygon),
    innerHull,
    palaceHull,
  );
  const { walls } = wallResult;

  // Keep only blocks strictly inside the outer wall (for walled cities) & split rare oversized ones
  const drafts: SubdividedZoneDraft[] = [];
  const alleySeq = { value: 1 };
  const outerCheck = walls[0]?.outerRing;

  for (let i = 0; i < rawUrbanCells.length; i += 1) {
    const cell = rawUrbanCells[i];
    if (outerCheck && !pointInPolygon(cell.centroid, outerCheck)) continue;

    let ringRole: CityLandmarkRingHint = 'outer';
    if (config.wallRings === 3 && i < palaceCutoffIdx) ringRole = 'palace';
    else if (config.wallRings >= 2 && i < innerCutoffIdx) ringRole = 'inner';
    else if (i < Math.floor(rawUrbanCells.length * 0.68)) ringRole = 'middle';

    let kind: StreetBlockKind = 'residential';
    let label = '居民街坊';
    if (i === 0) {
      kind = 'plaza';
      label = '中央广场';
    } else if (
      (i === Math.floor(rawUrbanCells.length * 0.56) ||
        i === Math.floor(rawUrbanCells.length * 0.74)) &&
      config.prosperity !== 'quiet'
    ) {
      kind = 'plaza';
      label = i < rawUrbanCells.length * 0.65 ? '大集市广场' : '外城集市';
    } else if (i >= 1 && i <= 3) {
      kind = 'core';
      label = ringRole === 'palace' ? '王城核心区' : '中心政务区';
    } else if (ringRole === 'palace' && i === 4) {
      kind = 'park';
      label = '御苑园林';
    } else if (i === Math.floor(rawUrbanCells.length * 0.52) || i === Math.floor(rawUrbanCells.length * 0.78)) {
      kind = 'park';
      label = '城中林苑';
    } else if (cell.nearWater && (config.morphology === 'crescent_harbor' || config.morphology === 'river_metropolis' || config.morphology === 'canal_venice')) {
      kind = 'dock';
      label = '水岸码头区';
    } else if (ringRole === 'palace') {
      kind = 'core';
      label = '宫廷贵胄区';
    } else if (cell.nearArterial && rng.chance(0.58)) {
      kind = 'commercial';
      label = '商贸大街';
    } else if (ringRole === 'outer' && cell.centroid[0] < cx - rx * 0.2 && rng.chance(0.32)) {
      kind = 'workshop';
      label = '工匠作坊区';
    }

    const open = stripClosingDuplicate(cell.polygon);
    if (kind !== 'plaza' && kind !== 'park' && polygonArea(open) > 6200) {
      drafts.push(
        ...subdivideBlockRecursively(
          cell.polygon,
          `blk_org_${i + 1}`,
          label,
          kind,
          ringRole,
          config.prosperity,
          config.cityScale,
          mpu,
          false,
          streets,
          alleySeq,
          rng,
        ),
      );
    } else {
      drafts.push({
        id: `blk_org_${i + 1}`,
        name: label,
        kind,
        ringRole,
        polygon: cell.polygon,
      });
    }
  }

  // Ensure >= 180 urban blocks even on tighter canal/river seeds (Phase 9 invariant)
  let urbanBlockCount = drafts.filter((d) => d.kind !== 'plaza' && d.kind !== 'park').length;
  if (urbanBlockCount < 185) {
    const extraDrafts: SubdividedZoneDraft[] = [];
    for (const d of drafts) {
      if (urbanBlockCount < 198 && d.kind !== 'plaza' && d.kind !== 'park' && polygonArea(stripClosingDuplicate(d.polygon)) > 1250) {
        const sub = subdivideBlockRecursively(
          d.polygon,
          d.id,
          d.name,
          d.kind,
          d.ringRole,
          config.prosperity,
          'megacity',
          mpu,
          false,
          streets,
          alleySeq,
          rng,
          2,
        );
        extraDrafts.push(...sub);
        urbanBlockCount += Math.max(0, sub.length - 1);
      } else {
        extraDrafts.push(d);
      }
    }
    drafts.length = 0;
    drafts.push(...extraDrafts);
  }

  const constraints = createPackingConstraints(
    width,
    height,
    config.prosperity,
    mpu,
    streets,
    waterFeatures,
    walls,
    config.maxBuildingsTotal,
  );

  // Pack compact round-robin skeleton anchor buildings across ALL blocks (outer/middle/inner!)
  const blocks = packSkeletonBuildingsAcrossDrafts(
    drafts,
    constraints,
    true,
    rng,
    trees,
  );

  // Populate crisp interior courtyard metadata & courtyard garden trees (Defect 1)
  const courtyardDepthM = config.prosperity === 'metropolis' ? 14.5 : 13.0;
  const courtyardInsetU = mToUClamped(courtyardDepthM, mpu, 2.5, 16);
  const minCourtyardSpanU = mToUClamped(9.5, mpu, 2.0, 12.5);
  for (let i = 0; i < blocks.length; i += 1) {
    const blk = blocks[i];
    if (blk.kind !== 'residential' && blk.kind !== 'core' && blk.kind !== 'commercial') continue;
    const [bMinX, bMinY, bMaxX, bMaxY] = computeBBox(blk.polygon);
    const adaptiveInset = Math.min(courtyardInsetU, Math.min(bMaxX - bMinX, bMaxY - bMinY) * 0.25);
    const cPoly = computeBlockCourtyardPolygon(blk.polygon, adaptiveInset, minCourtyardSpanU);
    if (!cPoly) continue;
    blk.courtyard = cPoly.map((p) => [Math.round(p[0] * 10) / 10, Math.round(p[1] * 10) / 10]);
    const isGarden =
      blk.kind === 'core' ||
      (blk.kind === 'residential' && rng.chance(0.72)) ||
      (blk.kind === 'commercial' && rng.chance(0.22));
    if (isGarden) {
      blk.hasCourtyardGarden = true;
      const cOpen = stripClosingDuplicate(cPoly);
      const [gcx, gcy] = polygonCentroid(cOpen);
      if (
        pointInOpenPolyXY(gcx, gcy, cOpen) &&
        !isPointInWaterWithPad([gcx, gcy], constraints.waterCaches, 2)
      ) {
        const treeCount = polygonArea(cOpen) > minCourtyardSpanU * minCourtyardSpanU * 2.5 ? 2 : 1;
        for (let t = 0; t < treeCount; t += 1) {
          const jx = treeCount === 1 ? 0 : rng.range(-3.2, 3.2);
          const jy = treeCount === 1 ? 0 : rng.range(-3.2, 3.2);
          const pt: Vec2 = [gcx + jx, gcy + jy];
          if (pointInOpenPolyXY(pt[0], pt[1], cOpen)) {
            trees.push({
              position: roundPt(pt[0], pt[1]),
              radius: mToUClamped(rng.range(3.6, 6.2), mpu, 0.9, 5.2),
              kind: 'park',
            });
          }
        }
      }
    }
  }

  // ── LAYER 6: Organic Ribbon Gate Suburbs, Outer Wall Green Belt, Farmlands & Canopies ──
  const suburbZones = buildGateSuburbs(
    walls[0],
    coreCenter,
    width,
    height,
    constraints,
    rng,
    trees,
    arterialPaths,
  );
  addOuterWallGreenBeltTrees(walls[0], trees, constraints.waterCaches, width, height, mpu, rng);
  const farms = buildOrganicPatchworkFarmlands(
    urbanBoundaryRing,
    suburbZones,
    constraints.waterCaches,
    width,
    height,
    constraints,
    trees,
    rng,
  );
  blocks.push(...farms);

  populateParkTrees(blocks, trees, constraints.waterCaches, mpu, rng);
  for (let i = 0; i < Math.min(2, arterialPaths.length); i += 1) {
    addAvenueTreesAlongPolyline(
      arterialPaths[i],
      arterialW * 0.5 + mToUClamped(6, mpu, 1.4, 5),
      mToUClamped(115, mpu, 24, 50),
      trees,
      constraints.waterCaches,
      walls,
      width,
      height,
      mpu,
    );
  }

  const marketStalls = buildMarketStallsForPlazas(blocks, constraints.waterCaches, mpu, rng);
  // Guarantee lively miniature bazaar awnings in the central market square if Voronoi core plaza was tight/wet
  if (marketStalls.length === 0 && config.prosperity !== 'quiet') {
    const fallbackPlaza = blocks.find((b) => b.kind === 'plaza' && b.polygon.length >= 4);
    const plazaC = fallbackPlaza
      ? polygonCentroid(stripClosingDuplicate(fallbackPlaza.polygon))
      : coreCenter;
    const stallW = Math.round(mToUClamped(5.0, mpu, 0.85, 6.2) * 100) / 100;
    const stallH = Math.round(mToUClamped(3.8, mpu, 0.65, 4.8) * 100) / 100;
    const ringR = mToUClamped(28, mpu, 5.5, 22);
    for (let i = 0; i < 12; i += 1) {
      const th = (i / 12) * Math.PI * 2;
      const pt: Vec2 = [plazaC[0] + Math.cos(th) * ringR, plazaC[1] + Math.sin(th) * ringR];
      if (constraints.waterCaches.some((wc) => pointInPolygon(pt, wc.open))) continue;
      marketStalls.push({
        center: roundPt(pt[0], pt[1]),
        angle: Math.round((th + Math.PI * 0.5) * 1000) / 1000,
        width: stallW,
        height: stallH,
        awningColor: MARKET_AWNING_COLORS[i % MARKET_AWNING_COLORS.length],
      });
    }
  }
  const districtLabels = buildDistrictLabels(
    blocks,
    suburbZones,
    walls,
    coreCenter,
    config.districts,
  );

  // Connect maritime `sea_lane` boundary anchors directly to the nearest harbor pier tip
  const harborWf = waterFeatures.find((wf) => wf.kind === 'harbor');
  const seaAnchors = anchors.filter((a) => a.kind === 'sea_lane');
  if (harborWf && harborWf.piers && harborWf.piers.length > 0 && seaAnchors.length > 0) {
    let seaSeq = 1;
    for (const sa of seaAnchors) {
      let bestPierTip: Vec2 = polygonCentroid(stripClosingDuplicate(harborWf.piers[0]));
      let bestD = Infinity;
      for (const pier of harborWf.piers) {
        const pc = polygonCentroid(stripClosingDuplicate(pier));
        const d = dist(pc, sa.position);
        if (d < bestD) {
          bestD = d;
          bestPierTip = pc;
        }
      }
      routes.push({
        id: `rt_sea_${seaSeq++}`,
        name: sa.targetName ? `往${sa.targetName}航线` : '港口航线',
        kind: 'sea_lane',
        status: 'active',
        fromId: hubId,
        toId: null,
        waypoints: [roundPt(sa.position[0], sa.position[1]), roundPt(bestPierTip[0], bestPierTip[1])],
        source: 'generated',
      });
    }
  }

  finalizeAirLaneRoutes(anchors, coreCenter, hubId, width, height, routes);

  return {
    streetLayout: {
      settlementKind,
      style: config.morphology === 'crescent_harbor' ? 'port_city' : 'walled_city',
      groundTint: config.morphology === 'crescent_harbor' ? '#EFE8D4' : '#EEE7D4',
      morphology: config.morphology,
      metersPerUnit: mpu,
      cityScale: config.cityScale,
      prosperity: config.prosperity,
      ...(walls.length > 0 ? { wall: walls[0] } : {}),
      walls,
      waterFeatures,
      streets,
      blocks,
      suburbZones,
      districtLabels,
      marketStalls,
      trees,
      microContours: terrain.microContours,
      coreCenter,
    },
    settlements,
    routes,
    annotations,
    urbanBoundaryRing,
    plazaRadius: 68,
  };
}

function buildCityByMorphology(
  settlementKind: SettlementKind,
  title: string,
  width: number,
  height: number,
  anchors: readonly BoundaryAnchor[],
  config: ResolvedCityConfig,
  rng: Prng,
): BuiltCityLayoutResult {
  if (config.isRuralVillage) {
    return buildRuralVillageLayout(settlementKind, title, width, height, anchors, config, rng);
  }
  if (config.morphology === 'imperial_grid') {
    return buildImperialGridLayout(settlementKind, title, width, height, anchors, config, rng);
  }
  // Phase 10: ALL non-imperial morphologies use the True 6-Layer Organic Noise-Driven Engine!
  return buildOrganicCityLayout6Layer(settlementKind, title, width, height, anchors, config, rng);
}

/* -------------------------------------------------------------------------- */
/* 9. Composite RPG Landmarks (Ring-Strict + Anti-Dry-Dock) & Named Streets   */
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
  palace: { accentColor: '#B8965A', roofColor: '#7C574B' },
  alchemy_guild: { accentColor: '#3C8E85', roofColor: '#56496E' },
  adventurer_guild: { accentColor: '#B8783E', roofColor: '#845038' },
  inn: { accentColor: '#C9854B', roofColor: '#A65F43' },
  tavern: { accentColor: '#BD6E3E', roofColor: '#914F38' },
  cathedral: { accentColor: '#B5A37A', roofColor: '#566478' },
  academy: { accentColor: '#5A769B', roofColor: '#48566E' },
  market: { accentColor: '#C29442', roofColor: '#A46A46' },
  smith: { accentColor: '#A8523A', roofColor: '#5B534E' },
  library: { accentColor: '#7A6B99', roofColor: '#5C566B' },
  harbor: { accentColor: '#427A94', roofColor: '#516977' },
  black_market: { accentColor: '#7D548E', roofColor: '#42394D' },
  guardhouse: { accentColor: '#7A838E', roofColor: '#5A5E66' },
  hospital: { accentColor: '#589472', roofColor: '#6D8276' },
  station: { accentColor: '#A87444', roofColor: '#4F5C66' },
  custom: { accentColor: '#648B6E', roofColor: '#6B7A5E' },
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
  metersPerUnit: number,
  scaleMult = 1.0,
): CompositeLandmarkGeom {
  const tierFactor = clamp(0.76 + radiusRatio * 0.24, 0.8, 1.0) * scaleMult;
  // True physical dimensions in meters (Contract ②):
  //   small: 26m~42m | medium: 48m~80m | large: 85m~145m | monumental: 170m~300m
  let baseWM = 66;
  let baseHM = 48;
  if (size === 'monumental') {
    baseWM = category === 'palace' ? 236 : 204;
    baseHM = category === 'palace' ? 168 : 146;
  } else if (size === 'large') {
    if (category === 'cathedral') {
      baseWM = 138;
      baseHM = 98;
    } else if (category === 'palace') {
      baseWM = 140;
      baseHM = 100;
    } else {
      baseWM = 114;
      baseHM = 82;
    }
  } else if (size === 'small') {
    baseWM = 36;
    baseHM = 26;
  }

  const w = mToUClamped(baseWM * tierFactor, metersPerUnit, 5.5, 220);
  const h = mToUClamped(baseHM * tierFactor, metersPerUnit, 4.0, 160);

  let mainOpen: Vec2[];
  let courtyardOpen: Vec2[] | undefined;
  const wingsOpen: Vec2[][] = [];

  switch (category) {
    case 'palace': {
      mainOpen = createRotatedRectOpen(cx, cy, w, h * 0.82, angle);
      courtyardOpen = createRotatedRectOpen(cx, cy, w * 1.38, h * 1.38, angle);
      wingsOpen.push(
        createOffsetRotatedRectOpen(cx, cy, -w * 0.56, 0, w * 0.28, h * 1.1, angle),
        createOffsetRotatedRectOpen(cx, cy, w * 0.56, 0, w * 0.28, h * 1.1, angle),
        createOffsetRotatedRectOpen(cx, cy, 0, h * 0.54, w * 0.5, h * 0.24, angle),
      );
      break;
    }
    case 'cathedral': {
      mainOpen = createRotatedRectOpen(cx, cy, w * 0.64, h * 1.12, angle);
      courtyardOpen = createRotatedRectOpen(cx, cy, w * 1.3, h * 1.34, angle);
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
  const target = clamp(fraction, 0.05, 0.95) * totalLen;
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

function resolveEffectiveLandmarkRing(
  spec: CityLandmarkSpec,
  walls: readonly StreetWallRing[],
): CityLandmarkRingHint | undefined {
  if (walls.length < 2) return undefined;
  if (spec.ringHint) {
    if (walls.length === 2 && spec.ringHint === 'palace') return 'inner';
    if (walls.length === 2 && spec.ringHint === 'middle') return 'outer';
    return spec.ringHint;
  }
  switch (spec.category) {
    case 'palace':
      return walls.length >= 3 ? 'palace' : 'inner';
    case 'alchemy_guild':
    case 'academy':
    case 'cathedral':
    case 'library':
    case 'hospital':
      return 'inner';
    case 'inn':
    case 'tavern':
    case 'adventurer_guild':
    case 'market':
    case 'smith':
    case 'black_market':
    case 'guardhouse':
    case 'harbor':
    case 'station':
      return 'outer';
    case 'custom':
      if (/皇家|御|皇|王宫|帝/.test(spec.name)) {
        return walls.length >= 3 ? 'palace' : 'inner';
      }
      return spec.districtHint === 'core' ? 'inner' : 'outer';
  }
}

function pointMatchesRingBand(
  pt: Vec2,
  targetRing: CityLandmarkRingHint | undefined,
  walls: readonly StreetWallRing[],
): boolean {
  if (!targetRing || walls.length < 2) return true;
  const outerPoly = walls[0].outerRing;
  const innerPoly = walls[1].outerRing;
  const palacePoly = walls[2]?.outerRing;

  if (walls.length >= 3 && palacePoly) {
    if (targetRing === 'palace') {
      return pointInPolygon(pt, palacePoly);
    }
    if (targetRing === 'inner' || targetRing === 'middle') {
      return pointInPolygon(pt, innerPoly) && !pointInPolygon(pt, palacePoly);
    }
    // outer
    return pointInPolygon(pt, outerPoly) && !pointInPolygon(pt, innerPoly);
  }

  // 2 wall rings (walls[0] outer, walls[1] inner)
  if (targetRing === 'inner' || targetRing === 'palace') {
    return pointInPolygon(pt, innerPoly);
  }
  return pointInPolygon(pt, outerPoly) && !pointInPolygon(pt, innerPoly);
}

interface LandmarkCandidateSpot {
  x: number;
  y: number;
  angle: number;
  allowCenterPlaza?: boolean;
  isShoreSnapped?: boolean;
  waterIndex?: number;
  towardWaterAngle?: number;
}

/**
 * Generates strict shoreline-snapped candidates right along actual water feature edges
 * for `category === 'harbor'` landmarks (HARD ANTI-DRY-DOCK RULE!).
 */
function collectHarborShorelineCandidates(
  layout: StreetLayoutScene,
  width: number,
  height: number,
  targetRing: CityLandmarkRingHint | undefined,
  walls: readonly StreetWallRing[],
): LandmarkCandidateSpot[] {
  const spots: LandmarkCandidateSpot[] = [];
  const waterPolys = layout.waterFeatures.map((wf) => stripClosingDuplicate(wf.polygon));

  const tryPushShorePoint = (
    x: number,
    y: number,
    tangentAngle: number,
    waterIndex: number,
    towardWaterAngle: number,
  ) => {
    if (x < 36 || x > width - 36 || y < 36 || y > height - 36) return;
    const pt: Vec2 = [x, y];
    if (waterPolys.some((wp) => pointInPolygon(pt, wp))) return;
    spots.push({
      x,
      y,
      angle: tangentAngle,
      isShoreSnapped: true,
      waterIndex,
      towardWaterAngle,
    });
  };

  const mpu = layout.metersPerUnit ?? 3.0;
  const harborOffsets = [
    mToUClamped(65, mpu, 14, 26),
    mToUClamped(90, mpu, 20, 34),
    mToUClamped(115, mpu, 26, 44),
  ];
  const riverBankOffsets = [
    mToUClamped(55, mpu, 12, 22),
    mToUClamped(78, mpu, 16, 28),
    mToUClamped(100, mpu, 22, 36),
  ];

  for (let wIdx = 0; wIdx < layout.waterFeatures.length; wIdx += 1) {
    const wf = layout.waterFeatures[wIdx];
    const open = waterPolys[wIdx];
    if (open.length < 3) continue;

    if (wf.kind === 'harbor') {
      // Sample right along the landward edge of the crescent harbor shoreline!
      for (let i = 0; i < open.length; i += 1) {
        const a = open[i];
        const b = open[(i + 1) % open.length];
        // Skip outer canvas boundary edges of the water polygon
        const onBorder =
          (a[0] <= 2 && b[0] <= 2) ||
          (a[0] >= width - 2 && b[0] >= width - 2) ||
          (a[1] <= 2 && b[1] <= 2) ||
          (a[1] >= height - 2 && b[1] >= height - 2);
        if (onBorder) continue;
        const len = dist(a, b);
        if (len < 12) continue;
        const mx = (a[0] + b[0]) * 0.5;
        const my = (a[1] + b[1]) * 0.5;
        const ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
        // Outward normal of positive-winding water polygon points onto dry land: (+dy/len, -dx/len)
        const outX = (b[1] - a[1]) / len;
        const outY = -(b[0] - a[0]) / len;
        for (const offset of harborOffsets) {
          const sx = mx + outX * offset;
          const sy = my + outY * offset;
          tryPushShorePoint(sx, sy, ang, wIdx, Math.atan2(-outY, -outX));
        }
      }
    } else if (wf.centerline && wf.centerline.length >= 2) {
      // Sample right along river/canal embankments
      const fracs = [0.22, 0.3, 0.38, 0.46, 0.54, 0.62, 0.7, 0.78];
      for (const frac of fracs) {
        const sample = samplePolylineMidpointAndTangent(wf.centerline, frac);
        if (!sample) continue;
        const nx = -Math.sin(sample.angle);
        const ny = Math.cos(sample.angle);
        for (const side of [1, -1] as const) {
          // Walk outward from centerline until clearing water polygon edge + half building depth
          for (let step = 14; step <= 72; step += 5) {
            const px = sample.point[0] + nx * side * step;
            const py = sample.point[1] + ny * side * step;
            if (!pointInPolygon([px, py], open)) {
              for (const bankPad of riverBankOffsets) {
                tryPushShorePoint(
                  sample.point[0] + nx * side * (step + bankPad),
                  sample.point[1] + ny * side * (step + bankPad),
                  sample.angle,
                  wIdx,
                  Math.atan2(-ny * side, -nx * side),
                );
              }
              break;
            }
          }
        }
      }
    }
  }

  // Prefer shore spots that ALSO satisfy the landmark's ring band (if multi-ring)
  if (targetRing && walls.length >= 2) {
    spots.sort((a, b) => {
      const aIn = pointMatchesRingBand([a.x, a.y], targetRing, walls) ? 0 : 1;
      const bIn = pointMatchesRingBand([b.x, b.y], targetRing, walls) ? 0 : 1;
      return aIn - bIn;
    });
  }
  return spots;
}

function collectLandmarkCandidates(
  spec: CityLandmarkSpec,
  layout: StreetLayoutScene,
  tier: CityTierSpec,
  width: number,
  height: number,
  terraceRing: readonly Vec2[] | undefined,
  verticalLinks: readonly StreetVerticalLink[],
  targetRing: CityLandmarkRingHint | undefined,
  walls: readonly StreetWallRing[],
  rng: Prng,
): LandmarkCandidateSpot[] {
  const cx = width * 0.5;
  const cy = height * 0.5;
  const hint: CityLandmarkDistrictHint =
    spec.districtHint ?? CITY_LANDMARK_CATEGORY_META[spec.category].defaultDistrict;
  const candidates: LandmarkCandidateSpot[] = [];

  // HARD ANTI-DRY-DOCK PRIORITY: Harbor landmarks ALWAYS try actual shoreline-snapped spots FIRST!
  if (spec.category === 'harbor' && layout.waterFeatures.length > 0) {
    candidates.push(
      ...collectHarborShorelineCandidates(layout, width, height, targetRing, walls),
    );
  }

  const pushBlockSamples = (kinds: readonly StreetBlockKind[]) => {
    for (const blk of layout.blocks) {
      if (!kinds.includes(blk.kind)) continue;
      const open = stripClosingDuplicate(blk.polygon);
      if (open.length < 3) continue;
      const [bx, by] = polygonCentroid(open);
      if (targetRing && walls.length >= 2 && !pointMatchesRingBand([bx, by], targetRing, walls)) {
        continue;
      }
      const ang =
        layout.morphology === 'imperial_grid'
          ? 0
          : Math.atan2(by - cy, bx - cx) + Math.PI * 0.5;
      candidates.push({ x: bx, y: by, angle: ang });
      for (let v = 0; v < Math.min(open.length, 4); v += 2) {
        const sx = bx + (open[v][0] - bx) * 0.4;
        const sy = by + (open[v][1] - by) * 0.4;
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
      if (polylineLength(st.points) < 65) continue;
      for (const frac of [0.32, 0.52, 0.72]) {
        const sample = samplePolylineMidpointAndTangent(st.points, frac);
        if (!sample) continue;
        const nx = -Math.sin(sample.angle);
        const ny = Math.cos(sample.angle);
        const d = st.width * 0.5 + offsetDist;
        for (const side of [1, -1] as const) {
          const sx = sample.point[0] + nx * side * d;
          const sy = sample.point[1] + ny * side * d;
          if (targetRing && walls.length >= 2 && !pointMatchesRingBand([sx, sy], targetRing, walls)) {
            continue;
          }
          candidates.push({ x: sx, y: sy, angle: sample.angle });
        }
      }
    }
  };

  // Semantic district candidates
  if (hint === 'core' || spec.category === 'palace' || spec.category === 'cathedral') {
    const coreRing = walls[2]?.outerRing ?? walls[1]?.outerRing;
    const corePivot: Vec2 = coreRing
      ? polygonCentroid(stripClosingDuplicate(coreRing))
      : [cx, cy];
    if (
      spec.category === 'palace' ||
      (spec.size === 'monumental' && (tier.zIndex > 0 || tier.role === 'citadel'))
    ) {
      candidates.push({
        x: corePivot[0],
        y: corePivot[1],
        angle: 0,
        allowCenterPlaza: true,
      });
    }
    pushBlockSamples(['core', 'plaza', 'park']);
    pushBlockSamples(['commercial']);
  } else if (hint === 'waterfront' || spec.category === 'harbor') {
    if (spec.category !== 'harbor' && layout.waterFeatures.length > 0) {
      candidates.push(
        ...collectHarborShorelineCandidates(layout, width, height, targetRing, walls),
      );
    }
    pushBlockSamples(['dock', 'commercial', 'workshop']);
  } else if (hint === 'commercial') {
    pushBlockSamples(['commercial', 'core', 'residential']);
    pushRoadsideSamples(['arterial', 'street'], 28);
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

  // Targeted ring-band golden-angle sweep so every ring-bound landmark ALWAYS finds ample spots!
  const targetRingPoly =
    targetRing === 'palace' && walls[2]
      ? walls[2].outerRing
      : (targetRing === 'inner' || targetRing === 'middle') && walls[1]
        ? walls[1].outerRing
        : terraceRing ?? walls[0]?.outerRing;

  let sweepCx = cx;
  let sweepCy = cy;
  let maxRx = width * 0.36;
  let maxRy = height * 0.36;
  if (targetRingPoly && targetRingPoly.length >= 4) {
    const openT = stripClosingDuplicate(targetRingPoly);
    [sweepCx, sweepCy] = polygonCentroid(openT);
    const [minX, minY, maxX, maxY] = computeBBox(openT);
    maxRx = Math.max(70, (maxX - minX) * 0.46);
    maxRy = Math.max(55, (maxY - minY) * 0.46);
  }

  const goldenAngle = 2.399963229728653;
  const startPhase = rng.range(0, Math.PI * 2);
  for (let i = 0; i < 120; i += 1) {
    const t = Math.sqrt((i + 1) / 120);
    const th = startPhase + i * goldenAngle;
    const x = sweepCx + Math.cos(th) * maxRx * (0.1 + t * 0.84);
    const y = sweepCy + Math.sin(th) * maxRy * (0.1 + t * 0.84);
    if (targetRing && walls.length >= 2 && !pointMatchesRingBand([x, y], targetRing, walls)) {
      continue;
    }
    candidates.push({
      x,
      y,
      angle: layout.morphology === 'imperial_grid' ? 0 : th + Math.PI * 0.5,
    });
  }

  // Global backup spiral across the full terrace if ring was super tight
  for (let i = 0; i < 64; i += 1) {
    const t = Math.sqrt((i + 1) / 64);
    const th = startPhase + i * goldenAngle;
    candidates.push({
      x: cx + Math.cos(th) * width * 0.34 * (0.12 + t * 0.78),
      y: cy + Math.sin(th) * height * 0.34 * (0.12 + t * 0.78),
      angle: layout.morphology === 'imperial_grid' ? 0 : th + Math.PI * 0.5,
    });
  }

  return candidates;
}

function pruneOverlappingBlockBuildings(
  blocks: StreetBlockZone[],
  suburbZones: StreetBlockZone[] | undefined,
  placedLandmarkPolys: readonly Vec2[][],
  verticalLinks: readonly StreetVerticalLink[],
  marketStalls?: StreetMarketStall[],
): void {
  const landmarkCaches = placedLandmarkPolys.map((p) => ({
    open: p,
    bbox: computeBBox(p),
    centroid: polygonCentroid(p),
  }));

  const pruneList = (zones: StreetBlockZone[]) => {
    for (const blk of zones) {
      if (blk.buildings.length === 0) continue;
      blk.buildings = blk.buildings.filter((bldg) => {
        const bOpen = stripClosingDuplicate(bldg.polygon);
        if (bOpen.length < 3) return false;
        const [bx, by] = polygonCentroid(bOpen);

        for (const vl of verticalLinks) {
          if (dist([bx, by], vl.position) < 24) return false;
        }

        const [bMinX, bMinY, bMaxX, bMaxY] = computeBBox(bOpen);
        for (const lm of landmarkCaches) {
          if (!bboxOverlapsExpanded(lm.bbox, bMinX, bMinY, bMaxX, bMaxY, 8)) continue;
          if (dist([bx, by], lm.centroid) < 16) return false;
          if (polygonsOverlapStrict(bOpen, lm.open)) return false;
          for (const v of bOpen) {
            if (pointInPolygon(v, lm.open)) return false;
            if (minDistanceToOpenRing(v, lm.open) < 4.5) return false;
          }
        }
        return true;
      });
    }
  };

  pruneList(blocks);
  if (suburbZones) pruneList(suburbZones);

  // Also clear any market stalls directly under placed landmarks
  if (marketStalls && marketStalls.length > 0 && landmarkCaches.length > 0) {
    for (let i = marketStalls.length - 1; i >= 0; i -= 1) {
      const st = marketStalls[i];
      if (
        landmarkCaches.some(
          (lm) =>
            pointInPolygon(st.center, lm.open) ||
            minDistanceToOpenRing(st.center, lm.open) < 8,
        )
      ) {
        marketStalls.splice(i, 1);
      }
    }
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
      pruneOverlappingBlockBuildings(layout.blocks, layout.suburbZones, [], verticalLinks);
    }
    return [];
  }

  const walls = layout.walls && layout.walls.length > 0
    ? layout.walls
    : layout.wall
      ? [layout.wall]
      : [];

  const sortedSpecs = [...tierLandmarks].sort((a, b) => {
    // Harbor landmarks claim prime shoreline spots first, palace/cathedral claim core first
    const ha = a.category === 'harbor' ? 3 : a.category === 'palace' ? 2 : a.category === 'cathedral' ? 1 : 0;
    const hb = b.category === 'harbor' ? 3 : b.category === 'palace' ? 2 : b.category === 'cathedral' ? 1 : 0;
    if (hb !== ha) return hb - ha;
    const sa = LANDMARK_SIZE_ORDER[a.size ?? CITY_LANDMARK_CATEGORY_META[a.category].defaultSize];
    const sb = LANDMARK_SIZE_ORDER[b.size ?? CITY_LANDMARK_CATEGORY_META[b.category].defaultSize];
    if (sb !== sa) return sb - sa;
    return a.id.localeCompare(b.id);
  });

  const waterCaches = layout.waterFeatures.map((wf) => buildPolygonCache(wf.polygon));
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
    enforceRing: CityLandmarkRingHint | undefined,
    requireShoreline: boolean,
  ): boolean => {
    const pt: Vec2 = [px, py];
    for (const poly of geom.allOpenPolys) {
      for (const v of poly) {
        if (v[0] < 32 || v[0] > width - 32 || v[1] < 32 || v[1] > height - 32) {
          return false;
        }
      }
    }

    // Terrace / outer wall containment
    if (terraceRing && terraceRing.length >= 4 && walls.length > 0 && !requireShoreline) {
      if (!pointInPolygon(pt, terraceRing)) return false;
      for (const v of geom.outerOpenPoly) {
        if (!pointInPolygon(v, terraceRing)) return false;
      }
    }

    // Strict horizontal multi-ring containment & masonry clearance
    if (enforceRing && walls.length >= 2) {
      if (!pointMatchesRingBand(pt, enforceRing, walls)) return false;
    }
    for (const w of walls) {
      if (minDistanceToClosedRing(pt, w.outerRing) < wallPad) {
        return false;
      }
    }

    // Keep dry (never overlap inside water!) + Anti-Dry-Dock shoreline check for harbor landmarks
    let minWaterDist = Infinity;
    for (const wc of waterCaches) {
      if (pointInPolygon(pt, wc.open)) return false;
      if (polygonsOverlapStrict(geom.outerOpenPoly, wc.open)) return false;
      const d = minDistanceToOpenRing(pt, wc.open);
      if (d < minWaterDist) minWaterDist = d;
    }
    if (requireShoreline && waterCaches.length > 0) {
      if (minWaterDist > geom.boundRadius + 36) return false;
    }

    // Keep clear of vertical links
    for (const vl of verticalLinks) {
      if (dist(pt, vl.position) < geom.boundRadius * 0.72 + 22) return false;
    }

    // ZERO overlap against already placed landmarks!
    for (const other of placedRecords) {
      const minCenterDist = geom.boundRadius * 0.78 + other.radius * 0.78 + landmarkSepPad;
      if (dist(pt, [other.cx, other.cy]) < minCenterDist) return false;
      if (polygonsOverlapStrict(geom.outerOpenPoly, other.outerOpen)) return false;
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
        if (d < st.width * 0.5 + geom.boundRadius * 0.56 + 2.5) return false;
      }
    }

    return true;
  };

  const mpu = layout.metersPerUnit ?? 3.0;
  const baseWallThickness = walls[0]?.thickness ?? mToUClamped(16, mpu, 2.8, 12);

  for (const spec of sortedSpecs) {
    const size: CityLandmarkSize =
      spec.size ?? CITY_LANDMARK_CATEGORY_META[spec.category].defaultSize;
    const colors = LANDMARK_VISUAL_PALETTE[spec.category];
    const isHarbor = spec.category === 'harbor' && layout.waterFeatures.length > 0;
    const targetRing = resolveEffectiveLandmarkRing(spec, walls);

    const candidates = collectLandmarkCandidates(
      spec,
      layout,
      tier,
      width,
      height,
      terraceRing,
      verticalLinks,
      targetRing,
      walls,
      rng,
    );

    let chosen: {
      pos: Vec2;
      geom: CompositeLandmarkGeom;
      cand: LandmarkCandidateSpot;
    } | null = null;

    const passes: Array<{
      scaleMult: number;
      wallPad: number;
      checkRoads: boolean;
      sepPad: number;
      enforceRing: CityLandmarkRingHint | undefined;
      requireShore: boolean;
    }> = [
      {
        scaleMult: 1.0,
        wallPad: baseWallThickness + mToUClamped(24, mpu, 4.5, 16),
        checkRoads: true,
        sepPad: mToUClamped(22, mpu, 4, 12),
        enforceRing: targetRing,
        requireShore: isHarbor,
      },
      {
        scaleMult: 0.94,
        wallPad: baseWallThickness + mToUClamped(14, mpu, 3, 10),
        checkRoads: false,
        sepPad: mToUClamped(14, mpu, 2.8, 8),
        enforceRing: targetRing,
        requireShore: isHarbor,
      },
      {
        scaleMult: 0.88,
        wallPad: baseWallThickness + mToUClamped(6, mpu, 1.5, 5),
        checkRoads: false,
        sepPad: mToUClamped(8, mpu, 1.8, 4.5),
        enforceRing: isHarbor ? undefined : targetRing,
        requireShore: isHarbor,
      },
      {
        scaleMult: 0.82,
        wallPad: mToUClamped(6, mpu, 1.5, 4.5),
        checkRoads: false,
        sepPad: mToUClamped(5, mpu, 1.2, 3.5),
        enforceRing: undefined,
        requireShore: isHarbor,
      },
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
          mpu,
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
            pass.enforceRing,
            pass.requireShore,
          )
        ) {
          chosen = { pos: roundPt(cand.x, cand.y), geom, cand };
          break;
        }
      }
    }

    if (!chosen) {
      let bestSpot = candidates[0] ?? { x: width * 0.5, y: height * 0.5, angle: 0 };
      let bestClearance = -Infinity;
      for (const cand of candidates) {
        if (waterCaches.some((wc) => pointInPolygon([cand.x, cand.y], wc.open))) continue;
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
        mpu,
        0.8,
      );
      chosen = { pos: roundPt(bestSpot.x, bestSpot.y), geom, cand: bestSpot };
    }

    // If a harbor landmark snapped onto a river/canal that lacks piers nearby, add wooden piers!
    if (
      isHarbor &&
      chosen.cand.waterIndex !== undefined &&
      chosen.cand.towardWaterAngle !== undefined
    ) {
      const hostWf = layout.waterFeatures[chosen.cand.waterIndex];
      if (hostWf && hostWf.kind !== 'harbor') {
        const hasNearbyPier = (hostWf.piers ?? []).some((p) => {
          const pc = polygonCentroid(stripClosingDuplicate(p));
          return dist(pc, chosen!.pos) < 55;
        });
        if (!hasNearbyPier) {
          const shoreEdgePt = roundPt(
            chosen.pos[0] + Math.cos(chosen.cand.towardWaterAngle) * 16,
            chosen.pos[1] + Math.sin(chosen.cand.towardWaterAngle) * 16,
          );
          addRiversidePiersToWater(hostWf, shoreEdgePt, chosen.cand.towardWaterAngle, 2);
        }
      }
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

    for (let sIdx = settlements.length - 1; sIdx >= 0; sIdx -= 1) {
      const existing = settlements[sIdx];
      if (existing.id.startsWith('street_hub_') && dist(existing.position, chosen.pos) < 48) {
        const replacedId = existing.id;
        settlements.splice(sIdx, 1);
        for (const rt of routes) {
          if (rt.toId === replacedId) rt.toId = entityId;
          if (rt.fromId === replacedId) rt.fromId = entityId;
        }
      }
    }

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
          ...(targetRing ? { ringHint: targetRing } : {}),
        },
      },
    });
  }

  const allLandmarkPolys: Vec2[][] = [];
  for (const rec of placedRecords) {
    allLandmarkPolys.push(rec.outerOpen);
    for (const p of rec.allOpen) {
      allLandmarkPolys.push(p);
    }
  }
  pruneOverlappingBlockBuildings(
    layout.blocks,
    layout.suburbZones,
    allLandmarkPolys,
    verticalLinks,
    layout.marketStalls,
  );

  return rendered;
}

function resolveNamedStreetAnchor(
  query: string | undefined,
  layout: StreetLayoutScene,
): Vec2 | null {
  if (!query) return null;
  const q = query.trim().toLowerCase();
  if (!q) return null;

  // 1. Exact or substring match against placed landmarks (name or category)
  if (layout.landmarks) {
    for (const lm of layout.landmarks) {
      if (lm.name.toLowerCase() === q) return lm.position;
    }
    for (const lm of layout.landmarks) {
      if (lm.name.toLowerCase().includes(q) || q.includes(lm.name.toLowerCase())) {
        return lm.position;
      }
    }
    for (const lm of layout.landmarks) {
      if (lm.category.toLowerCase() === q || lm.category.toLowerCase().includes(q)) {
        return lm.position;
      }
    }
  }

  // 2. Match against districtLabels
  if (layout.districtLabels) {
    for (const dl of layout.districtLabels) {
      const dn = dl.name.toLowerCase();
      if (dn === q || dn.includes(q) || q.includes(dn)) {
        return dl.position;
      }
    }
  }

  // 3. Match against wall gates
  const walls = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  for (const w of walls) {
    for (const g of w.gates) {
      const gn = g.name.toLowerCase();
      if (gn === q || gn.includes(q) || q.includes(gn)) {
        return g.position;
      }
    }
  }

  // 4. Match against urban block names
  for (const blk of layout.blocks) {
    if (!blk.name) continue;
    const bn = blk.name.toLowerCase();
    if (bn === q || bn.includes(q) || q.includes(bn)) {
      const open = stripClosingDuplicate(blk.polygon);
      if (open.length >= 3) return polygonCentroid(open);
    }
  }

  return null;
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

  const mpu =
    typeof layout.metersPerUnit === 'number' && layout.metersPerUnit > 0
      ? layout.metersPerUnit
      : 3.0;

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
  const cx = layout.coreCenter?.[0] ?? width * 0.5;
  const cy = layout.coreCenter?.[1] ?? height * 0.5;

  for (const ns of namedStreets) {
    const style: MonumentalStreetStyle = ns.style ?? 'normal';
    const isElevatedStyle = style === 'monumental_bridge' || style === 'viaduct';
    const isGrandAvenue = style === 'grand_avenue';

    if (isElevatedStyle || isGrandAvenue) {
      let pFrom = resolveNamedStreetAnchor(ns.connectsFrom, layout);
      let pTo = resolveNamedStreetAnchor(ns.connectsTo, layout);
      const hasResolvedPair = pFrom !== null && pTo !== null && dist(pFrom, pTo) >= 42;

      // Ground-level `grand_avenue` without explicit resolved endpoints MUST reuse a distinct
      // existing ground arterial/street instead of stacking diagonal lines over roofs/rivers!
      if (isElevatedStyle || hasResolvedPair) {
        if (!hasResolvedPair) {
          const riverWf = layout.waterFeatures.find(
            (w) => (w.kind === 'river' || w.kind === 'canal') && w.centerline && w.centerline.length >= 2,
          );
          if (riverWf && riverWf.centerline) {
            const midSample = samplePolylineMidpointAndTangent(riverWf.centerline, 0.5);
            if (midSample) {
              const crossAng = midSample.angle + Math.PI * 0.5;
              const span = mToUClamped(260, mpu, 100, 260);
              pFrom = roundPt(
                clamp(midSample.point[0] - Math.cos(crossAng) * span, 48, width - 48),
                clamp(midSample.point[1] - Math.sin(crossAng) * span, 48, height - 48),
              );
              pTo = roundPt(
                clamp(midSample.point[0] + Math.cos(crossAng) * span, 48, width - 48),
                clamp(midSample.point[1] + Math.sin(crossAng) * span, 48, height - 48),
              );
            }
          }
          if (!pFrom || !pTo || dist(pFrom, pTo) < 42) {
            const farLm = layout.landmarks
              ? [...layout.landmarks].sort(
                  (a, b) => dist(b.position, [cx, cy]) - dist(a.position, [cx, cy]),
                )[0]
              : undefined;
            pFrom = roundPt(cx, cy);
            pTo = farLm
              ? roundPt(farLm.position[0], farLm.position[1])
              : roundPt(clamp(cx + width * 0.22, 60, width - 60), clamp(cy - height * 0.14, 60, height - 60));
          }
        }

        const defaultWidthM = isGrandAvenue ? 24 : 22;
        const monWidth = Math.round(
          clamp((ns.widthMeters ?? defaultWidthM) / mpu, 5.5, 24) * 100,
        ) / 100;
        const bend = isElevatedStyle
          ? (rng.chance(0.5) ? 1 : -1) * Math.min(24, dist(pFrom!, pTo!) * 0.08)
          : (rng.chance(0.5) ? 1 : -1) * Math.min(10, dist(pFrom!, pTo!) * 0.03);
        const curvePts = buildCurvedPath(pFrom!, pTo!, bend, width, height, 2);

        // Clear ordinary alleys that intersect the monumental elevated bridge/viaduct deck
        if (isElevatedStyle) {
          const clearHalf = monWidth * 0.72;
          const clearSq = clearHalf * clearHalf;
          layout.streets = layout.streets.filter((st) => {
            if (st.elevated || st.isLandmarkStreet || st.kind !== 'alley') return true;
            const midPt = st.points[Math.floor(st.points.length * 0.5)];
            if (!midPt) return true;
            for (let i = 0; i < curvePts.length - 1; i += 1) {
              if (
                pointToSegDistSq(
                  midPt[0],
                  midPt[1],
                  curvePts[i][0],
                  curvePts[i][1],
                  curvePts[i + 1][0],
                  curvePts[i + 1][1],
                ) < clearSq
              ) {
                return false;
              }
            }
            return true;
          });
        }

        layout.streets.push({
          id: `st_mon_${synthSeq++}`,
          kind: 'arterial',
          points: curvePts,
          width: monWidth,
          name: ns.name,
          isLandmarkStreet: true,
          style,
          elevated: isElevatedStyle,
          ...(ns.connectsFrom ? { connectsFrom: ns.connectsFrom } : {}),
          ...(ns.connectsTo ? { connectsTo: ns.connectsTo } : {}),
          ...(ns.summary ? { summary: ns.summary } : {}),
        });
        continue;
      }
    }

    const desiredKind = ns.kind ?? (isGrandAvenue ? 'arterial' : 'street');
    let bestSeg: StreetSegment | null = null;
    let bestScore = -Infinity;

    for (const seg of layout.streets) {
      if (seg.name || seg.elevated) continue;
      if (isGrandAvenue && seg.id.startsWith('st_br_')) continue;
      const len = polylineLength(seg.points);
      if (len < 30) continue;
      const compat = isCompatibleKind(desiredKind, seg.kind);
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
      if (style !== 'normal') bestSeg.style = style;
      if (isGrandAvenue) {
        bestSeg.elevated = false;
        bestSeg.width = Math.max(bestSeg.width, Math.min(mToUClamped(ns.widthMeters ?? 20, mpu, 2.8, 7.5), bestSeg.width * 1.25));
      }
      if (ns.summary) bestSeg.summary = ns.summary;
    } else {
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
      const startPt: Vec2 = roundPt(cx + Math.cos(theta) * 65, cy + Math.sin(theta) * 55);
      layout.streets.push({
        id: `st_named_${synthSeq++}`,
        kind: desiredKind,
        points: buildCurvedPath(startPt, endPt, rng.range(-14, 14), width, height, 1),
        width: desiredKind === 'arterial' ? 12 : desiredKind === 'alley' ? 5.5 : 8,
        name: ns.name,
        isLandmarkStreet: true,
        ...(style !== 'normal' ? { style } : {}),
        ...(ns.summary ? { summary: ns.summary } : {}),
      });
    }
  }
}

/* -------------------------------------------------------------------------- */
/* 10. Multi-Tier Vertical City Builders (Elevated Terraces / Decks / B1)     */
/* -------------------------------------------------------------------------- */

function buildElevatedTerraceLayout(
  tier: CityTierSpec,
  settlementKind: SettlementKind,
  title: string,
  width: number,
  height: number,
  baseOuterRing: readonly Vec2[],
  lowerShadowRing: readonly Vec2[],
  config: ResolvedCityConfig,
  rng: Prng,
): BuiltTierBundle {
  const cx = width * 0.5;
  const cy = height * 0.5;
  const center: Vec2 = [cx, cy];
  const radiusRatio = clamp(tier.radiusRatio ?? 0.65, 0.36, 0.96);

  const mpu = config.metersPerUnit;
  const terraceOuterRing = shrinkPolygon(baseOuterRing, radiusRatio, center);
  const isCitadel = tier.role === 'citadel' || radiusRatio < 0.58;
  const wallThickness = Math.round(mToUClamped(isCitadel ? 14 : 16, mpu, 2.4, 14) * 100) / 100;
  const [minX, minY, maxX, maxY] = computeBBox(terraceOuterRing);
  const rx = (maxX - minX) * 0.5;
  const ry = (maxY - minY) * 0.5;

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
    ringRole: isCitadel ? 'palace' : 'inner',
    label: `${tier.shortCode} 露台城墙`,
    bastions: computeWallBastions(
      terraceOuterRing,
      gates,
      mToUClamped(180, mpu, 36, 72),
      [],
      mToUClamped(44, mpu, 12, 24),
    ),
  };

  const plazaRadius = clamp(70 * radiusRatio, 36, 76);
  const plazaOpen: Vec2[] = [];
  for (let i = 0; i < 8; i += 1) {
    const th = (i / 8) * Math.PI * 2 + Math.PI / 8;
    plazaOpen.push(
      roundPt(cx + Math.cos(th) * plazaRadius, cy + Math.sin(th) * plazaRadius * 0.88),
    );
  }
  const plazaPoly = makeClosedCwPolygon(plazaOpen);

  const streets: StreetSegment[] = [];
  const routes: RouteEntity[] = [];
  const settlements: SettlementEntity[] = [];
  const annotations: AnnotationEntity[] = [];
  const trees: StreetTreeDot[] = [];
  let streetSeq = 1;

  const wArterial = Math.round(mToUClamped(26, mpu, 4.4, 13) * 100) / 100;
  const wStreet = Math.round(mToUClamped(14.5, mpu, 2.5, 8.5) * 100) / 100;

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

  streets.push({
    id: `st_${tier.id}_${streetSeq++}`,
    kind: 'street',
    points: plazaPoly,
    width: wStreet,
  });

  const ringFactor = radiusRatio >= 0.62 ? 0.6 : 0.72;
  streets.push({
    id: `st_${tier.id}_${streetSeq++}`,
    kind: 'street',
    points: shrinkPolygon(terraceOuterRing, ringFactor, center),
    width: wStreet,
  });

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
    streets.push({
      id: `st_${tier.id}_${streetSeq++}`,
      kind: 'arterial',
      points: buildCurvedPath(startPt, plazaHit ? plazaHit.point : center, rng.range(-9, 9), width, height, 1),
      width: wArterial,
    });
    annotations.push({
      id: `gate_pin_${tier.id}_${i}`,
      kind: 'pin',
      text: g.name,
      position: [g.position[0], g.position[1]],
      source: 'generated',
    });
  }

  spokeAngles.sort((a, b) => a - b);
  const allRays: number[] = [];
  for (let i = 0; i < spokeAngles.length; i += 1) {
    const a0 = spokeAngles[i];
    const a1 = i + 1 < spokeAngles.length ? spokeAngles[i + 1] : spokeAngles[0] + Math.PI * 2;
    allRays.push(a0);
    if (a1 - a0 > 0.95) {
      const midA = (a0 + a1) * 0.5;
      allRays.push(midA);
      const farPt: Vec2 = [cx + Math.cos(midA) * 2000, cy + Math.sin(midA) * 2000];
      const hitPlaza = intersectRayWithClosedPolygon(center, farPt, plazaPoly);
      const hitWall = intersectRayWithClosedPolygon(center, farPt, terraceOuterRing);
      if (hitPlaza && hitWall) {
        streets.push({
          id: `st_${tier.id}_${streetSeq++}`,
          kind: 'street',
          points: buildCurvedPath(
            hitPlaza.point,
            roundPt(cx + (hitWall.point[0] - cx) * 0.9, cy + (hitWall.point[1] - cy) * 0.9),
            rng.range(-6, 6),
            width,
            height,
            1,
          ),
          width: wStreet,
        });
      }
    }
  }

  const draftZones: SubdividedZoneDraft[] = [
    {
      id: `blk_${tier.id}_plaza`,
      name: hubName,
      kind: 'plaza',
      ringRole: isCitadel ? 'palace' : 'inner',
      polygon: plazaPoly,
    },
  ];
  const alleySeq = { value: 1 };
  const sortedRays = [...allRays].sort((a, b) => a - b);
  const sampleRingRay = (ring: readonly Vec2[], angle: number, scale: number): Vec2 => {
    const farPt: Vec2 = [cx + Math.cos(angle) * 2000, cy + Math.sin(angle) * 2000];
    const hit = intersectRayWithClosedPolygon(center, farPt, ring);
    if (!hit) return roundPt(cx + Math.cos(angle) * rx * scale, cy + Math.sin(angle) * ry * scale);
    return roundPt(cx + (hit.point[0] - cx) * scale, cy + (hit.point[1] - cy) * scale);
  };

  for (let i = 0; i < sortedRays.length; i += 1) {
    const a0 = sortedRays[i];
    const a1 = i + 1 < sortedRays.length ? sortedRays[i + 1] : sortedRays[0] + Math.PI * 2;
    const span = a1 - a0;
    if (span < 0.22) continue;
    const midA = (a0 + a1) * 0.5;
    const padA = Math.min(0.05, span * 0.1);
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
      draftZones.push({
        id: `blk_${tier.id}_sec_${i}`,
        name: kind === 'park' ? '王室御苑' : '圣台核心区',
        kind,
        ringRole: 'palace',
        polygon: zonePoly,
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
      draftZones.push(
        ...subdivideBlockRecursively(
          innerPoly,
          `blk_${tier.id}_inner_${i}`,
          innerKind === 'core' ? '行会大厅区' : '繁华商贸区',
          innerKind,
          'inner',
          config.prosperity,
          config.cityScale,
          mpu,
          false,
          streets,
          alleySeq,
          rng,
        ),
      );

      const outerPoly = makeClosedCwPolygon([
        sampleRingRay(terraceOuterRing, r0, ringFactor + 0.04),
        sampleRingRay(terraceOuterRing, r0, 0.91),
        sampleRingRay(terraceOuterRing, midA, 0.92),
        sampleRingRay(terraceOuterRing, r1, 0.91),
        sampleRingRay(terraceOuterRing, r1, ringFactor + 0.04),
        sampleRingRay(terraceOuterRing, midA, ringFactor + 0.04),
      ]);
      const outerKind: StreetBlockKind = i % 2 === 0 ? 'workshop' : 'residential';
      draftZones.push(
        ...subdivideBlockRecursively(
          outerPoly,
          `blk_${tier.id}_outer_${i}`,
          outerKind === 'workshop' ? '工坊与炼金区' : '中层宅邸区',
          outerKind,
          'inner',
          config.prosperity,
          config.cityScale,
          mpu,
          false,
          streets,
          alleySeq,
          rng,
        ),
      );
    }
  }

  const maxBldgs = Math.max(48, Math.round(config.maxBuildingsTotal * radiusRatio * radiusRatio * 0.55));
  const constraints = createPackingConstraints(
    width,
    height,
    config.prosperity,
    mpu,
    streets,
    [],
    [wall],
    maxBldgs,
  );
  const blocks = packSkeletonBuildingsAcrossDrafts(draftZones, constraints, false, rng, trees);

  populateParkTrees(blocks, trees, [], mpu, rng);
  const marketStalls = buildMarketStallsForPlazas(blocks, [], mpu, rng);
  const districtLabels = buildDistrictLabels(blocks, [], [wall], center);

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
      morphology: config.morphology,
      metersPerUnit: mpu,
      cityScale: config.cityScale,
      prosperity: config.prosperity,
      wall,
      walls: [wall],
      waterFeatures: [],
      streets,
      blocks,
      districtLabels,
      marketStalls,
      trees,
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
  config: ResolvedCityConfig,
  rng: Prng,
): BuiltTierBundle {
  const cx = width * 0.5;
  const cy = height * 0.5;
  const center: Vec2 = [cx, cy];
  const mpu = config.metersPerUnit;
  const radiusRatio = clamp(tier.radiusRatio ?? 0.96, 0.78, 1.0);
  const deckRing = shrinkPolygon(baseOuterRing, radiusRatio, center);
  const wallThickness = Math.round(mToUClamped(16, mpu, 2.4, 14) * 100) / 100;
  const wArterial = Math.round(mToUClamped(28, mpu, 4.8, 15) * 100) / 100;
  const wStreet = Math.round(mToUClamped(15, mpu, 2.5, 9.5) * 100) / 100;

  const [minX, minY, maxX, maxY] = computeBBox(deckRing);
  const deckW = maxX - minX;
  const deckH = maxY - minY;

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
    ringRole: 'inner',
    label: `${tier.shortCode} 甲板护墙`,
    bastions: computeWallBastions(
      deckRing,
      gates,
      mToUClamped(220, mpu, 42, 82),
      [],
      mToUClamped(44, mpu, 12, 24),
    ),
  };

  const streets: StreetSegment[] = [];
  const routes: RouteEntity[] = [];
  const settlements: SettlementEntity[] = [];
  const annotations: AnnotationEntity[] = [];
  const trees: StreetTreeDot[] = [];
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
    width: wStreet,
  });
  streets.push({
    id: `st_${tier.id}_${streetSeq++}`,
    kind: 'street',
    points: shrinkPolygon(deckRing, 0.78, center),
    width: wStreet,
  });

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
      width: wArterial,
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
      width: wArterial,
    });
  }

  for (const xOff of [-deckW * 0.24, deckW * 0.24]) {
    const x = cx + xOff;
    streets.push({
      id: `st_${tier.id}_${streetSeq++}`,
      kind: 'street',
      points: [roundPt(x, cy - deckH * 0.34), roundPt(x, cy + deckH * 0.34)],
      width: wStreet,
    });
  }
  for (const yOff of [-deckH * 0.24, deckH * 0.24]) {
    const y = cy + yOff;
    streets.push({
      id: `st_${tier.id}_${streetSeq++}`,
      kind: 'street',
      points: [roundPt(cx - deckW * 0.34, y), roundPt(cx + deckW * 0.34, y)],
      width: wStreet,
    });
  }

  const quadSpecs: Array<{
    id: string;
    x0: number;
    y0: number;
    x1: number;
    y1: number;
    kind: StreetBlockKind;
    name: string;
  }> = [
    { id: 'nw_in', x0: cx - deckW * 0.22, y0: cy - deckH * 0.22, x1: cx - 82, y1: cy - 64, kind: 'core', name: '议会行政区' },
    { id: 'ne_in', x0: cx + 82, y0: cy - deckH * 0.22, x1: cx + deckW * 0.22, y1: cy - 64, kind: 'commercial', name: '上城商贸区' },
    { id: 'sw_in', x0: cx - deckW * 0.22, y0: cy + 64, x1: cx - 82, y1: cy + deckH * 0.22, kind: 'commercial', name: '云端广场街区' },
    { id: 'se_in', x0: cx + 82, y0: cy + 64, x1: cx + deckW * 0.22, y1: cy + deckH * 0.22, kind: 'core', name: '学院与公署区' },
    { id: 'w_out', x0: cx - deckW * 0.41, y0: cy - deckH * 0.22, x1: cx - deckW * 0.26, y1: cy + deckH * 0.22, kind: 'workshop', name: '西翼机枢区' },
    { id: 'e_out', x0: cx + deckW * 0.26, y0: cy - deckH * 0.22, x1: cx + deckW * 0.41, y1: cy + deckH * 0.22, kind: 'residential', name: '东翼公馆区' },
    { id: 'n_out', x0: cx - deckW * 0.22, y0: cy - deckH * 0.41, x1: cx + deckW * 0.22, y1: cy - deckH * 0.26, kind: 'residential', name: '北台宅邸区' },
    { id: 's_out', x0: cx - deckW * 0.22, y0: cy + deckH * 0.26, x1: cx + deckW * 0.22, y1: cy + deckH * 0.41, kind: 'commercial', name: '南翼空港商区' },
  ];

  const draftZones: SubdividedZoneDraft[] = [
    { id: `blk_${tier.id}_plaza`, name: hubName, kind: 'plaza', ringRole: 'inner', polygon: plazaPoly },
  ];
  const alleySeq = { value: 1 };
  for (const qs of quadSpecs) {
    const poly = makeClosedCwPolygon([
      [qs.x0, qs.y0],
      [qs.x1, qs.y0],
      [qs.x1, qs.y1],
      [qs.x0, qs.y1],
    ]);
    draftZones.push(
      ...subdivideBlockRecursively(
        poly,
        `blk_${tier.id}_${qs.id}`,
        qs.name,
        qs.kind,
        'inner',
        config.prosperity,
        config.cityScale,
        mpu,
        true,
        streets,
        alleySeq,
        rng,
      ),
    );
  }

  const constraints = createPackingConstraints(
    width,
    height,
    config.prosperity,
    mpu,
    streets,
    [],
    [wall],
    Math.min(config.maxBuildingsTotal, 460),
  );
  const blocks = packSkeletonBuildingsAcrossDrafts(draftZones, constraints, false, rng, trees);

  for (let i = 0; i < gates.length; i += 1) {
    annotations.push({
      id: `gate_pin_${tier.id}_${i}`,
      kind: 'pin',
      text: gates[i].name,
      position: [gates[i].position[0], gates[i].position[1]],
      source: 'generated',
    });
  }

  const marketStalls = buildMarketStallsForPlazas(blocks, [], mpu, rng);
  const districtLabels = buildDistrictLabels(blocks, [], [wall], center);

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
      morphology: 'imperial_grid',
      metersPerUnit: mpu,
      cityScale: config.cityScale,
      prosperity: config.prosperity,
      wall,
      walls: [wall],
      waterFeatures: [],
      streets,
      blocks,
      districtLabels,
      marketStalls,
      trees,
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
  metersPerUnit: number,
  rng: Prng,
): BuiltTierBundle {
  const cx = width * 0.5;
  const cy = height * 0.5;
  const radiusRatio = clamp(tier.radiusRatio ?? 0.86, 0.55, 0.94);
  const cavernRing = shrinkPolygon(baseOuterRing, radiusRatio, [cx, cy]);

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

  const vaultPoly = makeClosedCwPolygon(createRegularPolygonOpen(cx, cy, 66, 56, 8, Math.PI / 8));
  const innerTunnelLoop = shrinkPolygon(cavernRing, 0.56, [cx, cy]);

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
    streets.push({
      id: `st_${tier.id}_${streetSeq++}`,
      kind: i % 2 === 0 ? 'street' : 'alley',
      points: buildCurvedPath([cx, cy], endPt, rng.range(-18, 18), width, height, 1),
      width: i % 2 === 0 ? 9 : 6,
    });
  }

  for (const wf of waterFeatures) {
    if (wf.centerline) {
      wf.bridges = findBridgesForWater(wf.centerline, streets, 30);
    }
  }

  const constraints = createPackingConstraints(
    width,
    height,
    'quiet',
    metersPerUnit,
    streets,
    waterFeatures,
    [],
    110,
  );
  const cavernCache = buildPolygonCache(cavernRing);
  constraints.outerWallCache = cavernCache;
  constraints.mustStayInsideOuterWall = true;

  const blocks: StreetBlockZone[] = [
    {
      id: `blk_${tier.id}_vault`,
      name: '地下暗厅中枢',
      kind: 'plaza',
      polygon: vaultPoly,
      buildings: [],
    },
  ];

  for (let i = 0; i < tunnelCount; i += 1) {
    const a0 = (i / tunnelCount) * Math.PI * 2 + 0.3;
    const a1 = ((i + 1) / tunnelCount) * Math.PI * 2 + 0.14;
    const midA = (a0 + a1) * 0.5;
    const h0 = intersectRayWithClosedPolygon([cx, cy], [cx + Math.cos(a0) * 2000, cy + Math.sin(a0) * 2000], cavernRing);
    const h1 = intersectRayWithClosedPolygon([cx, cy], [cx + Math.cos(a1) * 2000, cy + Math.sin(a1) * 2000], cavernRing);
    const hM = intersectRayWithClosedPolygon([cx, cy], [cx + Math.cos(midA) * 2000, cy + Math.sin(midA) * 2000], cavernRing);
    if (!h0 || !h1 || !hM) continue;

    const poly = makeClosedCwPolygon([
      roundPt(cx + (h0.point[0] - cx) * 0.28, cy + (h0.point[1] - cy) * 0.28),
      roundPt(cx + (h0.point[0] - cx) * 0.84, cy + (h0.point[1] - cy) * 0.84),
      roundPt(cx + (hM.point[0] - cx) * 0.86, cy + (hM.point[1] - cy) * 0.86),
      roundPt(cx + (h1.point[0] - cx) * 0.84, cy + (h1.point[1] - cy) * 0.84),
      roundPt(cx + (h1.point[0] - cx) * 0.28, cy + (h1.point[1] - cy) * 0.28),
    ]);
    const bldgs = packPerimeterRowhouses(poly, 'workshop', undefined, rng, constraints, 14).map(
      (b) => ({ ...b, roofColor: '#434652' }),
    );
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
      metersPerUnit,
      prosperity: 'quiet',
      // STRICTLY NO WALL for subterranean undercity!
      walls: [],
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
/* 11. Adjacent-Tier Aligned Vertical Links & VerticalPortals                 */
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

    const lowerArea = polygonArea(stripClosingDuplicate(lower.terraceRing));
    const upperArea = polygonArea(stripClosingDuplicate(upper.terraceRing));
    const safeRing = upperArea <= lowerArea ? upper.terraceRing : lower.terraceRing;

    const isUnderworldLink = lower.tier.zIndex < 0;
    const isTopCitadel =
      stackMode === 'tiered_citadel' &&
      upper.tier.zIndex === orderedBundles[orderedBundles.length - 1].tier.zIndex &&
      (upper.tier.radiusRatio ?? 1) < 0.6;

    const linkCount =
      stackMode === 'stacked_decks'
        ? 3
        : isUnderworldLink
          ? 2
          : isTopCitadel
            ? 2
            : 3;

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
          if (dist(cand, center) < Math.max(lower.plazaRadius, upper.plazaRadius) + 22) continue;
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
/* 12. Plugin Entry Point                                                     */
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

  const metersPerUnit = Math.max(
    0.01,
    ctx.metersPerUnit ??
      getSettlementMetersPerUnit(
        settlementKind,
        scaleKind,
        normalizedBlueprint?.cityScale,
      ),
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
  const config = resolveCityConfig(
    settlementKind,
    normalizedBlueprint,
    anchors,
    metersPerUnit,
    rng,
    ctx.seed,
  );

  const placeBaseTitle =
    title.replace(/(?:街道详图|街道图|内部详图|详图)$/, '').trim() || title;

  const extUsed = new Set<string>(doc.extensionsUsed);
  const isMultiTier =
    normalizedBlueprint !== undefined &&
    normalizedBlueprint.stackMode !== 'single' &&
    normalizedBlueprint.tiers.length >= 2;

  if (!isMultiTier) {
    const isBuildingScale = scaleKind === 'manor' || scaleKind === 'interior';
    doc.zLayers = isBuildingScale
      ? createDefaultBuildingZLayers()
      : createDefaultWorldZLayers();
    doc.view.activeZLayerId = isBuildingScale ? 'floor-1f' : 'surface';

    const built = buildCityByMorphology(
      settlementKind,
      placeBaseTitle,
      width,
      height,
      anchors,
      config,
      rng,
    );
    built.streetLayout.metersPerUnit = metersPerUnit;
    built.streetLayout.fineBuildingSeed = ctx.seed;
    built.streetLayout.cityScale = config.cityScale;
    built.streetLayout.prosperity = config.prosperity;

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
        built.streetLayout.wall?.outerRing ?? built.urbanBoundaryRing,
        [],
        1.0,
      );
      bindNamedStreetsToLayout(
        normalizedBlueprint.namedStreets,
        built.streetLayout,
        built.streetLayout.wall?.outerRing ?? built.urbanBoundaryRing,
        width,
        height,
        lmRng,
      );

      doc.extensions[CITY_BLUEPRINT_EXTENSION_KEY] =
        deepClone(normalizedBlueprint) as unknown as Record<string, unknown>;
      extUsed.add(CITY_BLUEPRINT_EXTENSION_KEY);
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
    // Multi-tier vertical city mode (`tiered_citadel` or `stacked_decks`), composable with horizontal walls & morphology!
    const blueprint = normalizedBlueprint;
    const sortedTiers = [...blueprint.tiers].sort((a, b) => a.zIndex - b.zIndex);
    const surfaceTiers = sortedTiers.filter((t) => t.zIndex >= 0);
    const mainTier = surfaceTiers[0] ?? sortedTiers[0];
    const groundSettlementKind: SettlementKind =
      settlementKind === 'village' || settlementKind === 'town'
        ? 'city'
        : settlementKind;

    const groundConfig: ResolvedCityConfig = {
      ...config,
      isRuralVillage: false,
      morphology:
        config.morphology === 'crescent_harbor' ? 'organic_medieval' : config.morphology,
    };
    const groundBuilt = buildCityByMorphology(
      groundSettlementKind === 'port' ? 'city' : groundSettlementKind,
      placeBaseTitle,
      width,
      height,
      anchors,
      groundConfig,
      rng,
    );
    const baseOuterRing: Vec2[] =
      groundBuilt.streetLayout.wall?.outerRing ?? groundBuilt.urbanBoundaryRing;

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
      plazaRadius: groundBuilt.plazaRadius,
    });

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
              groundConfig,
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
              groundConfig,
              tierRng,
            );
      bundleByTierId.set(tier.id, upperBundle);
      prevRing = upperBundle.terraceRing;
    }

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
        metersPerUnit,
        tierRng,
      );
      bundleByTierId.set(tier.id, underBundle);
    }

    const orderedBundlesAsc = sortedTiers
      .map((t) => bundleByTierId.get(t.id))
      .filter((b): b is BuiltTierBundle => b !== undefined);

    for (const bundle of orderedBundlesAsc) {
      bundle.streetLayout.metersPerUnit = metersPerUnit;
      bundle.streetLayout.fineBuildingSeed = `${ctx.seed}:${bundle.tier.id}`;
      bundle.streetLayout.cityScale = config.cityScale;
      if (!bundle.streetLayout.prosperity) {
        bundle.streetLayout.prosperity = config.prosperity;
      }
    }

    const verticalPortals = computeAlignedVerticalLinks(
      orderedBundlesAsc,
      blueprint.stackMode,
      blueprint,
      width,
      height,
    );

    for (const bundle of orderedBundlesAsc) {
      const tierLandmarks = blueprint.landmarks.filter((lm) => lm.tierId === bundle.tier.id);
      const tierNamedStreets = blueprint.namedStreets.filter((ns) => ns.tierId === bundle.tier.id);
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

/* -------------------------------------------------------------------------- */
/* 13. Deterministic WeakMap-Cached Fine Urban Building Synthesizer (4k–10k+) */
/* -------------------------------------------------------------------------- */

const fineUrbanBuildingCache = new WeakMap<
  StreetLayoutScene,
  Map<string, FineUrbanBuildingSynthesisResult>
>();

function nowHighResMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function pointInOpenPolyXY(px: number, py: number, open: readonly Vec2[]): boolean {
  const n = open.length;
  if (n < 3) return false;
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i, i += 1) {
    const xi = open[i][0];
    const yi = open[i][1];
    const xj = open[j][0];
    const yj = open[j][1];
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function minDistSqToOpenRingXY(px: number, py: number, open: readonly Vec2[]): number {
  const n = open.length;
  let minSq = Infinity;
  for (let i = 0; i < n; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % n];
    const dSq = pointToSegDistSq(px, py, a[0], a[1], b[0], b[1]);
    if (dSq < minSq) minSq = dSq;
  }
  return minSq;
}

function inferLayoutCanvasBounds(layout: StreetLayoutScene): { width: number; height: number } {
  let maxX: number = DEFAULT_COORDINATE_WIDTH;
  let maxY: number = DEFAULT_COORDINATE_HEIGHT;
  const scanRing = (ring: readonly Vec2[] | undefined) => {
    if (!ring) return;
    for (let i = 0; i < ring.length; i += 1) {
      const p = ring[i];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] > maxY) maxY = p[1];
    }
  };
  const walls = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  for (const w of walls) scanRing(w.outerRing);
  for (const blk of layout.blocks) scanRing(blk.polygon);
  if (layout.suburbZones) {
    for (const sub of layout.suburbZones) scanRing(sub.polygon);
  }
  return {
    width: Math.ceil(maxX + 16),
    height: Math.ceil(maxY + 16),
  };
}

function registerExistingFootprintIntoGrid(
  bldg: StreetBuildingFootprint,
  grid: FlatSpatialGrid<PlacedFootprintRecord>,
): void {
  const open = stripClosingDuplicate(bldg.polygon);
  if (open.length < 3) return;
  const [minX, minY, maxX, maxY] = computeBBox(open);
  const [cx, cy] = polygonCentroid(open);
  const angle = bldg.ridgeAngle ?? 0;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  let maxU = 0;
  let maxV = 0;
  let maxR = 0;
  for (let i = 0; i < open.length; i += 1) {
    const dx = open[i][0] - cx;
    const dy = open[i][1] - cy;
    const u = Math.abs(dx * cos + dy * sin);
    const v = Math.abs(-dx * sin + dy * cos);
    const r = Math.hypot(dx, dy);
    if (u > maxU) maxU = u;
    if (v > maxV) maxV = v;
    if (r > maxR) maxR = r;
  }
  const rec: PlacedFootprintRecord = {
    cx,
    cy,
    hw: Math.max(0.5, maxU),
    hh: Math.max(0.5, maxV),
    cos,
    sin,
    radius: Math.max(0.5, maxR),
    minX,
    minY,
    maxX,
    maxY,
    isRect: open.length === 4,
    openPoly: open,
    stamp: 0,
  };
  grid.insert(minX, minY, maxX, maxY, rec);
}

/**
 * Deterministically synthesizes dense, true-scale (`10m–18m` residential, `18m–34m`
 * commercial/workshop/dock, `32m–65m` noble/core) non-overlapping pitched-roof buildings
 * across EVERY urban block and suburb zone on demand, cached in a `WeakMap` keyed on `layout`.
 *
 * Keeps persisted `MapDocumentV1` JSON lightweight (`< 800 KB`) while delivering
 * `4,000 ~ 10,000+` razor-sharp roofs in `< 90ms` for Canvas 2D & SVG rendering.
 */
export function synthesizeFineUrbanBuildings(
  layout: StreetLayoutScene,
  seed?: string,
): FineUrbanBuildingSynthesisResult {
  const cacheKey = seed ?? layout.fineBuildingSeed ?? '__default__';
  let bySeed = fineUrbanBuildingCache.get(layout);
  if (bySeed) {
    const hit = bySeed.get(cacheKey);
    if (hit) return hit;
  }

  const t0 = nowHighResMs();
  const blocks = layout.blocks ?? [];
  const suburbZones = layout.suburbZones ?? [];
  if (blocks.length === 0 && suburbZones.length === 0) {
    const empty: FineUrbanBuildingSynthesisResult = {
      buildings: [],
      urbanCount: 0,
      suburbCount: 0,
      synthesisMs: 0,
    };
    if (!bySeed) {
      bySeed = new Map();
      fineUrbanBuildingCache.set(layout, bySeed);
    }
    bySeed.set(cacheKey, empty);
    return empty;
  }

  const mpu =
    typeof layout.metersPerUnit === 'number' && layout.metersPerUnit > 0
      ? layout.metersPerUnit
      : getSettlementMetersPerUnit(layout.settlementKind, 'settlement', layout.cityScale);
  const cityScale: CityScaleTier =
    layout.cityScale ??
    (layout.settlementKind === 'capital'
      ? 'megacity'
      : layout.settlementKind === 'city' || layout.settlementKind === 'port'
        ? 'grand_city'
        : 'town');
  const isRuralOrUnderworld =
    layout.style === 'rural_village' ||
    layout.tierMeta?.role === 'underworld' ||
    (layout.tierMeta?.zIndex ?? 0) < 0;
  const prosperity: CityProsperityTier =
    layout.prosperity ??
    (isRuralOrUnderworld
      ? 'quiet'
      : cityScale === 'megacity'
        ? 'metropolis'
        : cityScale === 'grand_city'
          ? 'bustling'
          : 'quiet');
  const isMetropolis = prosperity === 'metropolis';
  const isBustling = prosperity === 'bustling';

  const { width, height } = inferLayoutCanvasBounds(layout);
  const radiusRatio = clamp(layout.tierMeta?.radiusRatio ?? 1.0, 0.35, 1.0);
  const areaScale = radiusRatio * radiusRatio;

  const maxTotal = isRuralOrUnderworld
    ? layout.settlementKind === 'town'
      ? 480
      : 200
    : isMetropolis || cityScale === 'megacity'
      ? Math.max(1600, Math.round(16000 * areaScale))
      : isBustling || cityScale === 'grand_city'
        ? Math.max(1200, Math.round(12500 * areaScale))
        : Math.max(400, Math.round(4800 * areaScale));
  const suburbReserve =
    suburbZones.length > 0 && !isRuralOrUnderworld
      ? isMetropolis || cityScale === 'megacity'
        ? 1100
        : isBustling || cityScale === 'grand_city'
          ? 700
          : 180
      : 0;
  const urbanCap = Math.max(200, maxTotal - suburbReserve);

  const effectiveSeed =
    seed ??
    layout.fineBuildingSeed ??
    `${layout.settlementKind}:${layout.morphology ?? 'organic_medieval'}:${blocks.length}`;
  const rng = createPrng(effectiveSeed).fork('fine-urban-buildings');

  const walls =
    layout.walls && layout.walls.length > 0
      ? layout.walls
      : layout.wall
        ? [layout.wall]
        : [];
  const wallEntries: WallConstraintEntry[] = walls.map((w) => ({
    ring: buildPolygonCache(w.outerRing),
    thickness: w.thickness,
    segments: buildWallSegmentArrays(w),
    towers: buildWallTowerPoints(w),
    ...(w.hasMoat && w.moatOuterRing && w.moatInnerRing
      ? {
          moatOuter: buildPolygonCache(w.moatOuterRing),
          moatInner: buildPolygonCache(w.moatInnerRing),
        }
      : {}),
  }));
  const outerWallCache = wallEntries[0]?.ring;
  const waterCaches = layout.waterFeatures.map((wf) => buildPolygonCache(wf.polygon));

  const landmarkObstacles: PolygonCache[] = [];
  if (layout.landmarks) {
    for (let i = 0; i < layout.landmarks.length; i += 1) {
      const lm = layout.landmarks[i];
      if (lm.courtyard && lm.courtyard.length >= 3) {
        landmarkObstacles.push(buildPolygonCache(lm.courtyard));
      }
      if (lm.footprint && lm.footprint.length >= 3) {
        landmarkObstacles.push(buildPolygonCache(lm.footprint));
      }
      if (lm.wings) {
        for (let w = 0; w < lm.wings.length; w += 1) {
          if (lm.wings[w].length >= 3) {
            landmarkObstacles.push(buildPolygonCache(lm.wings[w]));
          }
        }
      }
    }
  }
  const verticalLinks = layout.verticalLinks ?? [];

  // Keep elevated monumental bridge / viaduct decks clear of synthesized buildings
  const elevatedDeckSegs: Float64Array[] = [];
  for (let i = 0; i < layout.streets.length; i += 1) {
    const st = layout.streets[i];
    if (!st.elevated || st.points.length < 2) continue;
    const arr = new Float64Array((st.points.length - 1) * 4 + 1);
    let idx = 0;
    for (let k = 0; k < st.points.length - 1; k += 1) {
      arr[idx++] = st.points[k][0];
      arr[idx++] = st.points[k][1];
      arr[idx++] = st.points[k + 1][0];
      arr[idx++] = st.points[k + 1][1];
    }
    arr[idx] = st.width * 0.62;
    elevatedDeckSegs.push(arr);
  }

  // Keep plazas and parks cleanly free of neighboring block overflow
  const plazaParkCaches: PolygonCache[] = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const blk = blocks[i];
    if ((blk.kind === 'plaza' || blk.kind === 'park') && blk.polygon.length >= 3) {
      plazaParkCaches.push(buildPolygonCache(blk.polygon));
    }
  }

  const streetCell = mToUClamped(120, mpu, 16, 54);
  const bldgCell = mToUClamped(36, mpu, 6, 22);
  const streetGrid = indexStreetsIntoGrid(layout.streets, width, height, streetCell);
  const footprintGrid = new FlatSpatialGrid<PlacedFootprintRecord>(width, height, bldgCell);

  const buildings: StreetBuildingFootprint[] = [];
  let urbanCount = 0;
  let suburbCount = 0;
  let seq = 1;

  // Preserve centerpiece plaza monuments & rustic farmhouses verbatim
  for (let i = 0; i < blocks.length; i += 1) {
    const blk = blocks[i];
    if (blk.kind !== 'plaza' && blk.kind !== 'farm') continue;
    for (let j = 0; j < blk.buildings.length; j += 1) {
      const b = blk.buildings[j];
      if (b.polygon.length >= 4) {
        buildings.push(b);
        registerExistingFootprintIntoGrid(b, footprintGrid);
        urbanCount += 1;
      }
    }
  }

  const wallExtraPad = mToUClamped(2.6, mpu, 0.45, 1.8);
  const moatExtraPad = mToUClamped(2.0, mpu, 0.35, 1.8);
  const waterBankPad = mToUClamped(2.8, mpu, 0.5, 2.2);
  const streetEdgeMargin = mToUClamped(0.25, mpu, 0.05, 0.28);
  const landmarkClearPad = mToUClamped(4.5, mpu, 0.9, 3.6);
  const linkClearRadius = mToUClamped(18, mpu, 3.8, 16);
  const linkClearSq = linkClearRadius * linkClearRadius;
  const baseSetback = mToUClamped(0.55, mpu, 0.12, 0.6);
  const minZoneArea = Math.max(18, mToU(16, mpu) * mToU(16, mpu));

  const packZoneDense = (
    zone: StreetBlockZone,
    isSuburb: boolean,
    zoneCap: number,
  ) => {
    if (zone.kind === 'park' || zone.kind === 'plaza' || zone.kind === 'farm') return;
    if (buildings.length >= zoneCap) return;
    const openZone = stripClosingDuplicate(zone.polygon);
    if (openZone.length < 3) return;
    const zArea = polygonArea(openZone);
    if (zArea < minZoneArea) return;

    const [zMinX, zMinY, zMaxX, zMaxY] = computeBBox(openZone);
    const [zcx, zcy] = polygonCentroid(openZone);
    const blockRadius = Math.hypot((zMaxX - zMinX) * 0.5, (zMaxY - zMinY) * 0.5);
    const ringRole: CityLandmarkRingHint | undefined = isSuburb
      ? 'outer'
      : zone.buildings[0]?.ringRole ?? resolveRingRoleForPoint([zcx, zcy], walls);

    const spec = getBuildingMeterSpec(zone.kind, ringRole, prosperity, isSuburb);
    const wMin = mToUClamped(spec.wMinM, mpu, 1.8, 70);
    const wMax = mToUClamped(spec.wMaxM, mpu, wMin + 0.3, 95);
    const hMin = mToUClamped(spec.hMinM, mpu, 1.4, 48);
    const hMax = mToUClamped(spec.hMaxM, mpu, hMin + 0.25, 65);
    const minSepPad = Math.max(0.05, mToU(0.26, mpu));
    const maxBldgHalf = Math.hypot(wMax * 0.5, hMax * 0.5);

    // Block-level broadphase obstacle pre-filtering (skips 80–95% of wall/water/landmark checks!)
    const broadPad = maxBldgHalf + mToUClamped(32, mpu, 8, 22);
    const activeWaterSegs: Array<{ wc: PolygonCache; segs: Float64Array }> = [];
    for (let i = 0; i < waterCaches.length; i += 1) {
      const wc = waterCaches[i];
      if (!bboxOverlapsExpanded(wc.bbox, zMinX, zMinY, zMaxX, zMaxY, broadPad)) continue;
      const waterReach = blockRadius + broadPad;
      if (
        pointInOpenPolyXY(zcx, zcy, wc.open) ||
        minDistSqToOpenRingXY(zcx, zcy, wc.open) <= waterReach * waterReach
      ) {
        const tmp: number[] = [];
        const wo = wc.open;
        for (let k = 0; k < wo.length; k += 1) {
          const a = wo[k];
          const b = wo[(k + 1) % wo.length];
          if (
            Math.max(a[0], b[0]) >= zMinX - broadPad &&
            Math.min(a[0], b[0]) <= zMaxX + broadPad &&
            Math.max(a[1], b[1]) >= zMinY - broadPad &&
            Math.min(a[1], b[1]) <= zMaxY + broadPad
          ) {
            tmp.push(a[0], a[1], b[0], b[1]);
          }
        }
        activeWaterSegs.push({ wc, segs: new Float64Array(tmp) });
      }
    }
    const activeWallSegs: Array<{ we: WallConstraintEntry; segs: Float64Array; towers: Vec2[]; nearMoat: boolean }> = [];
    let outerWallNearBlock = false;
    for (let i = 0; i < wallEntries.length; i += 1) {
      const we = wallEntries[i];
      const tightWp = we.thickness * 0.65 + maxBldgHalf + wallExtraPad + (we.moatOuter ? mToUClamped(44, mpu, 10, 22) : 0);
      if (!bboxOverlapsExpanded(we.ring.bbox, zMinX, zMinY, zMaxX, zMaxY, tightWp)) continue;
      const wallReach = blockRadius + tightWp;
      const nearWall = minDistSqToOpenRingXY(zcx, zcy, we.ring.open) <= wallReach * wallReach;
      const nearMoat =
        we.moatOuter !== undefined &&
        minDistSqToOpenRingXY(zcx, zcy, we.moatOuter.open) <= wallReach * wallReach;
      if (nearWall || nearMoat) {
        const tmp: number[] = [];
        for (let s = 0; s < we.segments.length; s += 1) {
          const arr = we.segments[s];
          for (let k = 0; k < arr.length; k += 4) {
            const ax = arr[k];
            const ay = arr[k + 1];
            const bx2 = arr[k + 2];
            const by2 = arr[k + 3];
            if (
              Math.max(ax, bx2) >= zMinX - tightWp &&
              Math.min(ax, bx2) <= zMaxX + tightWp &&
              Math.max(ay, by2) >= zMinY - tightWp &&
              Math.min(ay, by2) <= zMaxY + tightWp
            ) {
              tmp.push(ax, ay, bx2, by2);
            }
          }
        }
        const nearTowers: Vec2[] = [];
        for (let t = 0; t < we.towers.length; t += 1) {
          const tw = we.towers[t];
          if (
            tw[0] >= zMinX - tightWp &&
            tw[0] <= zMaxX + tightWp &&
            tw[1] >= zMinY - tightWp &&
            tw[1] <= zMaxY + tightWp
          ) {
            nearTowers.push(tw);
          }
        }
        activeWallSegs.push({ we, segs: new Float64Array(tmp), towers: nearTowers, nearMoat });
        if (i === 0 && nearWall) outerWallNearBlock = true;
      }
    }
    const activeLandmarks: PolygonCache[] = [];
    for (let i = 0; i < landmarkObstacles.length; i += 1) {
      if (bboxOverlapsExpanded(landmarkObstacles[i].bbox, zMinX, zMinY, zMaxX, zMaxY, broadPad)) {
        activeLandmarks.push(landmarkObstacles[i]);
      }
    }
    const activeElevatedDecks: Float64Array[] = [];
    for (let i = 0; i < elevatedDeckSegs.length; i += 1) {
      const deck = elevatedDeckSegs[i];
      const hwDeck = deck[deck.length - 1] + maxBldgHalf + 2;
      for (let k = 0; k < deck.length - 1; k += 4) {
        if (
          Math.max(deck[k], deck[k + 2]) >= zMinX - hwDeck &&
          Math.min(deck[k], deck[k + 2]) <= zMaxX + hwDeck &&
          Math.max(deck[k + 1], deck[k + 3]) >= zMinY - hwDeck &&
          Math.min(deck[k + 1], deck[k + 3]) <= zMaxY + hwDeck
        ) {
          activeElevatedDecks.push(deck);
          break;
        }
      }
    }
    const activePlazas: PolygonCache[] = [];
    for (let i = 0; i < plazaParkCaches.length; i += 1) {
      if (bboxOverlapsExpanded(plazaParkCaches[i].bbox, zMinX, zMinY, zMaxX, zMaxY, maxBldgHalf + 2)) {
        activePlazas.push(plazaParkCaches[i]);
      }
    }
    const activeLinks: Vec2[] = [];
    for (let i = 0; i < verticalLinks.length; i += 1) {
      const vp = verticalLinks[i].position;
      if (
        vp[0] >= zMinX - linkClearRadius - maxBldgHalf &&
        vp[0] <= zMaxX + linkClearRadius + maxBldgHalf &&
        vp[1] >= zMinY - linkClearRadius - maxBldgHalf &&
        vp[1] <= zMaxY + linkClearRadius + maxBldgHalf
      ) {
        activeLinks.push(vp);
      }
    }

    // If block is far from outer wall, verify containment once for the entire block!
    let checkOuterWallPerBldg = false;
    const mustStayInside = !isSuburb && outerWallCache !== undefined;
    const mustStayOutside = isSuburb && outerWallCache !== undefined;
    if (outerWallCache && (mustStayInside || mustStayOutside)) {
      if (outerWallNearBlock) {
        checkOuterWallPerBldg = true;
      } else {
        const centroidInside = pointInOpenPolyXY(zcx, zcy, outerWallCache.open);
        if (mustStayInside && !centroidInside) return;
        if (mustStayOutside && centroidInside) return;
      }
    }
    const streetQueryPad = Math.min(maxBldgHalf, mToUClamped(12, mpu, 2.5, 6)) + mToUClamped(10, mpu, 2.5, 6);
    const sPad = streetQueryPad + 2;
    const rawStreetBuf: number[] = [];
    streetGrid.anyInBBox(
      zMinX - sPad,
      zMinY - sPad,
      zMaxX + sPad,
      zMaxY + sPad,
      (seg) => {
        if (
          Math.max(seg.ax, seg.bx) >= zMinX - sPad &&
          Math.min(seg.ax, seg.bx) <= zMaxX + sPad &&
          Math.max(seg.ay, seg.by) >= zMinY - sPad &&
          Math.min(seg.ay, seg.by) <= zMaxY + sPad
        ) {
          rawStreetBuf.push(seg.ax, seg.ay, seg.bx, seg.by, seg.halfWidth);
        }
        return false;
      },
    );
    const blockStreetSegs = new Float64Array(rawStreetBuf);

    const tryPlaceFast = (
      bx: number,
      by: number,
      bw: number,
      bh: number,
      cos: number,
      sin: number,
      angle: number,
    ): boolean => {
      if (buildings.length >= zoneCap) return false;
      const hw = bw * 0.5;
      const hh = bh * 0.5;
      const extX = Math.abs(hw * cos) + Math.abs(hh * sin);
      const extY = Math.abs(hw * sin) + Math.abs(hh * cos);
      const minX = bx - extX;
      const maxX = bx + extX;
      const minY = by - extY;
      const maxY = by + extY;
      if (minX < 8 || maxX > width - 8 || minY < 8 || maxY > height - 8) return false;
      if (!pointInOpenPolyXY(bx, by, openZone)) return false;

      // Compute 4 rotated corners in scalar locals (ZERO heap allocations until accepted!)
      const ux = hw * cos;
      const uy = hw * sin;
      const vx = -hh * sin;
      const vy = hh * cos;
      const x0 = bx - ux - vx;
      const y0 = by - uy - vy;
      const x1 = bx + ux - vx;
      const y1 = by + uy - vy;
      const x2 = bx + ux + vx;
      const y2 = by + uy + vy;
      const x3 = bx - ux + vx;
      const y3 = by - uy + vy;

      if (
        !pointInOpenPolyXY(x0, y0, openZone) ||
        !pointInOpenPolyXY(x1, y1, openZone) ||
        !pointInOpenPolyXY(x2, y2, openZone) ||
        !pointInOpenPolyXY(x3, y3, openZone)
      ) {
        return false;
      }

      if (checkOuterWallPerBldg && outerWallCache) {
        if (mustStayInside && !pointInOpenPolyXY(bx, by, outerWallCache.open)) return false;
        if (mustStayOutside && pointInOpenPolyXY(bx, by, outerWallCache.open)) return false;
      }

      const minorHalf = hw < hh ? hw : hh;

      // Landmarks exclusion (ZERO buildings inside monumental landmarks!)
      for (let i = 0; i < activeLandmarks.length; i += 1) {
        const lm = activeLandmarks[i];
        const lmPad = minorHalf + landmarkClearPad;
        if (!bboxOverlapsExpanded(lm.bbox, minX, minY, maxX, maxY, lmPad)) continue;
        if (
          pointInOpenPolyXY(bx, by, lm.open) ||
          pointInOpenPolyXY(x0, y0, lm.open) ||
          pointInOpenPolyXY(x1, y1, lm.open) ||
          pointInOpenPolyXY(x2, y2, lm.open) ||
          pointInOpenPolyXY(x3, y3, lm.open) ||
          minDistSqToOpenRingXY(bx, by, lm.open) < lmPad * lmPad
        ) {
          return false;
        }
      }

      // Elevated monumental bridge / viaduct deck clearance
      if (activeElevatedDecks.length > 0) {
        for (let i = 0; i < activeElevatedDecks.length; i += 1) {
          const deck = activeElevatedDecks[i];
          const clearR = deck[deck.length - 1] + minorHalf * 0.85;
          const clearRSq = clearR * clearR;
          for (let k = 0; k < deck.length - 1; k += 4) {
            if (pointToSegDistSq(bx, by, deck[k], deck[k + 1], deck[k + 2], deck[k + 3]) < clearRSq) {
              return false;
            }
          }
        }
      }

      // Vertical links exclusion
      for (let i = 0; i < activeLinks.length; i += 1) {
        const dx = bx - activeLinks[i][0];
        const dy = by - activeLinks[i][1];
        if (dx * dx + dy * dy < linkClearSq) return false;
      }

      // Plazas & parks exclusion
      for (let i = 0; i < activePlazas.length; i += 1) {
        const pl = activePlazas[i];
        if (!bboxOverlapsExpanded(pl.bbox, minX, minY, maxX, maxY, 1)) continue;
        if (
          pointInOpenPolyXY(bx, by, pl.open) ||
          pointInOpenPolyXY(x0, y0, pl.open) ||
          pointInOpenPolyXY(x1, y1, pl.open) ||
          pointInOpenPolyXY(x2, y2, pl.open) ||
          pointInOpenPolyXY(x3, y3, pl.open)
        ) {
          return false;
        }
      }

      // Water exclusion (segment-filtered O(1) — ZERO buildings floating in water!)
      for (let i = 0; i < activeWaterSegs.length; i += 1) {
        const entry = activeWaterSegs[i];
        const wc = entry.wc;
        const wPad = minorHalf * 0.92 + waterBankPad;
        if (!bboxOverlapsExpanded(wc.bbox, minX, minY, maxX, maxY, wPad + 1)) continue;
        const wPadSq = wPad * wPad;
        const segs = entry.segs;
        let tooClose = false;
        for (let k = 0; k < segs.length; k += 4) {
          if (pointToSegDistSq(bx, by, segs[k], segs[k + 1], segs[k + 2], segs[k + 3]) < wPadSq) {
            tooClose = true;
            break;
          }
        }
        if (
          tooClose ||
          pointInOpenPolyXY(bx, by, wc.open) ||
          pointInOpenPolyXY(x0, y0, wc.open) ||
          pointInOpenPolyXY(x1, y1, wc.open) ||
          pointInOpenPolyXY(x2, y2, wc.open) ||
          pointInOpenPolyXY(x3, y3, wc.open)
        ) {
          return false;
        }
      }

      // Walls, watergate towers & moats exclusion (ALL 4 corners + center — ZERO wall-sliced buildings!)
      for (let i = 0; i < activeWallSegs.length; i += 1) {
        const entry = activeWallSegs[i];
        const we = entry.we;
        const patrolBuf = we.thickness * 0.56 + wallExtraPad;
        const patrolBufSq = patrolBuf * patrolBuf;
        const segs = entry.segs;
        for (let k = 0; k < segs.length; k += 4) {
          const ax = segs[k];
          const ay = segs[k + 1];
          const bx2 = segs[k + 2];
          const by2 = segs[k + 3];
          if (
            pointToSegDistSq(bx, by, ax, ay, bx2, by2) < patrolBufSq ||
            pointToSegDistSq(x0, y0, ax, ay, bx2, by2) < patrolBufSq ||
            pointToSegDistSq(x1, y1, ax, ay, bx2, by2) < patrolBufSq ||
            pointToSegDistSq(x2, y2, ax, ay, bx2, by2) < patrolBufSq ||
            pointToSegDistSq(x3, y3, ax, ay, bx2, by2) < patrolBufSq
          ) {
            return false;
          }
        }
        const towers = entry.towers;
        if (towers.length > 0) {
          const towerR = we.thickness * 0.8 + wallExtraPad;
          const towerRSq = towerR * towerR;
          for (let t = 0; t < towers.length; t += 1) {
            const tx0 = towers[t][0];
            const ty0 = towers[t][1];
            const dx = bx - tx0;
            const dy = by - ty0;
            if (dx * dx + dy * dy < towerRSq) return false;
          }
        }
        if (entry.nearMoat && we.moatOuter && we.moatInner) {
          if (bboxOverlapsExpanded(we.moatOuter.bbox, minX, minY, maxX, maxY, moatExtraPad)) {
            if (
              (pointInOpenPolyXY(bx, by, we.moatOuter.open) &&
                !pointInOpenPolyXY(bx, by, we.moatInner.open)) ||
              (pointInOpenPolyXY(x0, y0, we.moatOuter.open) &&
                !pointInOpenPolyXY(x0, y0, we.moatInner.open)) ||
              (pointInOpenPolyXY(x1, y1, we.moatOuter.open) &&
                !pointInOpenPolyXY(x1, y1, we.moatInner.open)) ||
              (pointInOpenPolyXY(x2, y2, we.moatOuter.open) &&
                !pointInOpenPolyXY(x2, y2, we.moatInner.open)) ||
              (pointInOpenPolyXY(x3, y3, we.moatOuter.open) &&
                !pointInOpenPolyXY(x3, y3, we.moatInner.open))
            ) {
              return false;
            }
          }
        }
      }

      // Block-pre-filtered O(1) Street clearance (ZERO closures per building!)
      if (blockStreetSegs.length > 0) {
        const basePad = minorHalf * 0.9 + streetEdgeMargin;
        for (let k = 0; k < blockStreetSegs.length; k += 5) {
          const minClear = blockStreetSegs[k + 4] + basePad;
          if (
            pointToSegDistSq(
              bx,
              by,
              blockStreetSegs[k],
              blockStreetSegs[k + 1],
              blockStreetSegs[k + 2],
              blockStreetSegs[k + 3],
            ) < minClear * minClear
          ) {
            return false;
          }
        }
      }

      // O(1) Exact 4-axis SAT overlap test against spatial grid
      const candObb = { cx: bx, cy: by, hw, hh, cos, sin };
      const qPad = minSepPad + 0.5;
      const hitOther = footprintGrid.anyInBBox(
        minX - qPad,
        minY - qPad,
        maxX + qPad,
        maxY + qPad,
        (other) => {
          if (
            maxX + minSepPad < other.minX ||
            minX - minSepPad > other.maxX ||
            maxY + minSepPad < other.minY ||
            minY - minSepPad > other.maxY
          ) {
            return false;
          }
          return obbOverlapSAT(candObb, other, minSepPad);
        },
      );
      if (hitOther) return false;

      // Accepted! Construct CW 4-corner closed rectangle directly (zero extra intermediate arrays)
      const p0: Vec2 = [Math.round(x0 * 100) / 100, Math.round(y0 * 100) / 100];
      const p1: Vec2 = [Math.round(x1 * 100) / 100, Math.round(y1 * 100) / 100];
      const p2: Vec2 = [Math.round(x2 * 100) / 100, Math.round(y2 * 100) / 100];
      const p3: Vec2 = [Math.round(x3 * 100) / 100, Math.round(y3 * 100) / 100];
      const openPoly: Vec2[] = [p0, p1, p2, p3];
      const closedPoly: Vec2[] = [p0, p1, p2, p3, [p0[0], p0[1]]];

      const heightTier: 1 | 2 | 3 =
        ringRole === 'palace' || zone.kind === 'core'
          ? 3
          : ringRole === 'inner'
            ? rng.chance(0.28)
              ? 3
              : 2
            : zone.kind === 'commercial' || zone.kind === 'dock'
              ? 2
              : zone.kind === 'residential' && rng.chance(0.24)
                ? 2
                : 1;

      buildings.push({
        id: `fb_${seq++}`,
        polygon: closedPoly,
        kind: zone.kind,
        roofColor: pickRoofColorForBuilding(zone.kind, ringRole, rng),
        heightTier,
        ...(ringRole ? { ringRole } : {}),
        ridgeAngle: normalizeRidgeAngle(angle),
      });

      const rec: PlacedFootprintRecord = {
        cx: bx,
        cy: by,
        hw,
        hh,
        cos,
        sin,
        radius: Math.hypot(hw, hh),
        minX,
        minY,
        maxX,
        maxY,
        isRect: true,
        openPoly,
        stamp: 0,
      };
      footprintGrid.insert(minX, minY, maxX, maxY, rec);
      if (isSuburb) {
        suburbCount += 1;
      } else {
        urbanCount += 1;
      }
      return true;
    };

    const packRingFast = (
      ringOpen: readonly Vec2[],
      scaleW: number,
      scaleH: number,
      setback: number,
      fishboneWaterfront = false,
      depthOverrideM?: number,
    ) => {
      const n = ringOpen.length;
      const tightGapMin = Math.max(0.06, mToU(0.35, mpu));
      const tightGapMax = Math.max(0.14, mToU(0.95, mpu));
      const localMinW = zone.kind === 'residential' ? mToU(8.6, mpu) : wMin * scaleW * 0.78;
      const localMinH = zone.kind === 'residential' ? mToU(7.8, mpu) : hMin * scaleH * 0.78;
      const dOvU = depthOverrideM !== undefined ? mToUClamped(depthOverrideM, mpu, 1.5, 22) : undefined;
      for (let e = 0; e < n; e += 1) {
        if (buildings.length >= zoneCap) break;
        const p0 = ringOpen[e];
        const p1 = ringOpen[(e + 1) % n];
        const dx = p1[0] - p0[0];
        const dy = p1[1] - p0[1];
        const edgeLen = Math.hypot(dx, dy);
        if (edgeLen < localMinW * 0.92) continue;

        const tx = dx / edgeLen;
        const ty = dy / edgeLen;
        const inX = -ty;
        const inY = tx;
        const edgeAngle = Math.atan2(ty, tx);

        // Waterfront fishbone: detect dock blocks facing nearby water and align gable perpendicular to shore
        let isWaterEdge = false;
        if (fishboneWaterfront && activeWaterSegs.length > 0) {
          const midX = (p0[0] + p1[0]) * 0.5;
          const midY = (p0[1] + p1[1]) * 0.5;
          const fishDistSq = mToUClamped(48, mpu, 12, 34) ** 2;
          for (let wi = 0; wi < activeWaterSegs.length; wi += 1) {
            const segs = activeWaterSegs[wi].segs;
            for (let k = 0; k < segs.length; k += 4) {
              if (pointToSegDistSq(midX, midY, segs[k], segs[k + 1], segs[k + 2], segs[k + 3]) < fishDistSq) {
                isWaterEdge = true;
                break;
              }
            }
            if (isWaterEdge) break;
          }
        }

        // Walk tightly along the full fronting edge so street walls are continuous & shoulder-to-shoulder
        let cursor = Math.min(mToU(0.4, mpu), edgeLen * 0.01);
        const endStop = edgeLen - cursor;
        while (cursor + localMinW * 0.85 <= endStop && buildings.length < zoneCap) {
          const bwRaw = rng.range(Math.max(localMinW, wMin * scaleW), wMax * scaleW);
          const bhRaw = dOvU !== undefined ? rng.range(dOvU * 0.88, dOvU * 1.08) : rng.range(hMin * scaleH, hMax * scaleH);
          // For waterfront fishbone warehouses, swap width & depth so long ridges face the river/canal!
          const slotAlong = isWaterEdge ? Math.max(localMinH, bhRaw * 0.94) : bwRaw;
          const depthInto = isWaterEdge ? Math.max(localMinW, bwRaw * 0.9) : Math.max(localMinH, bhRaw);
          const remaining = endStop - cursor;
          const actualAlong = slotAlong < remaining ? slotAlong : remaining;
          if (actualAlong < localMinW * 0.82) break;

          const midS = cursor + actualAlong * 0.5;
          const depthOff = setback + depthInto * 0.5;
          const bx = p0[0] + tx * midS + inX * depthOff;
          const by = p0[1] + ty * midS + inY * depthOff;
          // Align ridge STRICTLY to this fronting edge (or perpendicular if fishbone waterfront)
          const ridgeAng = isWaterEdge ? edgeAngle + Math.PI * 0.5 : edgeAngle;
          const placedW = isWaterEdge ? depthInto : actualAlong;
          const placedH = isWaterEdge ? actualAlong : depthInto;
          const pCos = isWaterEdge ? inX : tx;
          const pSin = isWaterEdge ? inY : ty;

          let placed = tryPlaceFast(bx, by, placedW, placedH, pCos, pSin, ridgeAng);
          if (!placed) {
            // Try nudging inward slightly (clears angled Voronoi corner bevels cleanly!)
            const nudgeD = setback + depthInto * 0.5 + mToUClamped(2.0, mpu, 0.4, 1.6);
            placed = tryPlaceFast(
              p0[0] + tx * midS + inX * nudgeD,
              p0[1] + ty * midS + inY * nudgeD,
              placedW * 0.95,
              placedH * 0.95,
              pCos,
              pSin,
              ridgeAng,
            );
          }
          if (!placed && actualAlong > localMinW * 0.98) {
            const trimAlong = Math.max(localMinW, actualAlong * 0.78);
            const trimDepth = Math.max(localMinH, depthInto * 0.85);
            const tDepth = setback + trimDepth * 0.5 + mToUClamped(1.2, mpu, 0.25, 1.0);
            const tW = isWaterEdge ? trimDepth : trimAlong;
            const tH = isWaterEdge ? trimAlong : trimDepth;
            placed = tryPlaceFast(
              p0[0] + tx * (cursor + trimAlong * 0.5) + inX * tDepth,
              p0[1] + ty * (cursor + trimAlong * 0.5) + inY * tDepth,
              tW,
              tH,
              pCos,
              pSin,
              ridgeAng,
            );
          }
          const stepGap = rng.range(tightGapMin, tightGapMax);
          cursor += (placed ? actualAlong : Math.max(localMinW * 0.55, actualAlong * 0.48)) + stepGap;
        }
      }
    };

    // ── LAYER 5 · TRUE PERIMETER BLOCK + INTERIOR COURTYARD / SIHEYUAN ──
    // Eliminates shipping-container parallel brickyard rows across ALL 5 morphologies!
    const beforeCount = buildings.length;
    const isImperial = layout.morphology === 'imperial_grid';
    const courtyardOpen =
      zone.courtyard && zone.courtyard.length >= 3
        ? stripClosingDuplicate(zone.courtyard)
        : null;

    if (isImperial) {
      // Unmistakable 四合院 (siheyuan) courtyard compounds: north/south/east/west wings framing open courtyards
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (let i = 0; i < openZone.length; i += 1) {
        if (openZone[i][0] < minX) minX = openZone[i][0];
        if (openZone[i][0] > maxX) maxX = openZone[i][0];
        if (openZone[i][1] < minY) minY = openZone[i][1];
        if (openZone[i][1] > maxY) maxY = openZone[i][1];
      }
      const spanX = maxX - minX;
      const spanY = maxY - minY;
      const wingLenMax = zone.kind === 'residential' ? mToU(17.4, mpu) : mToU(zone.kind === 'core' ? 40 : 28, mpu);
      const wingLenMin = zone.kind === 'residential' ? mToU(10.0, mpu) : mToU(zone.kind === 'core' ? 18 : 14, mpu);
      const wingDepth =
        zone.kind === 'residential'
          ? mToUClamped(11.4, mpu, 2.1, 12.8)
          : mToUClamped(zone.kind === 'core' ? 15 : 12.5, mpu, 2.4, 18);
      const compTargetSpan = clamp(wingLenMax * 2.05, mToU(28, mpu), mToU(54, mpu));
      const cols = Math.max(1, Math.round(spanX / Math.max(compTargetSpan, 8)));
      const rows = Math.max(1, Math.round(spanY / Math.max(compTargetSpan, 8)));
      const cellW = spanX / cols;
      const cellH = spanY / rows;
      const innerGap = Math.max(0.22, mToU(1.1, mpu));

      for (let r = 0; r < rows && buildings.length < zoneCap; r += 1) {
        for (let c = 0; c < cols && buildings.length < zoneCap; c += 1) {
          const cx0 = minX + c * cellW + innerGap;
          const cx1 = minX + (c + 1) * cellW - innerGap;
          const cy0 = minY + r * cellH + innerGap;
          const cy1 = minY + (r + 1) * cellH - innerGap;
          const cw = cx1 - cx0;
          const ch = cy1 - cy0;
          if (cw < wingDepth * 1.65 || ch < wingDepth * 1.65) continue;

          const midX = (cx0 + cx1) * 0.5;
          const midY = (cy0 + cy1) * 0.5;
          const nsW = clamp(cw * 0.9, wingLenMin, wingLenMax);
          const nsH = Math.max(mToU(8.4, mpu), Math.min(wingDepth, ch * 0.35));
          const ewLen = clamp(ch - nsH * 2.05 - innerGap * 1.2, wingLenMin, wingLenMax);
          const ewThick = Math.max(mToU(8.2, mpu), Math.min(wingDepth * 0.94, cw * 0.34));

          // North main hall (正房)
          tryPlaceFast(midX, cy0 + nsH * 0.5, nsW, nsH, 1, 0, 0);
          // South gate wing (倒座房)
          tryPlaceFast(midX, cy1 - nsH * 0.5, Math.max(wingLenMin, nsW * 0.94), nsH * 0.94, 1, 0, 0);
          // West wing (西厢房) & East wing (东厢房) strictly >= 9.0m longest edge
          if (ewLen >= mToU(9.2, mpu) && ewLen + nsH * 1.9 <= ch + innerGap) {
            tryPlaceFast(cx0 + ewThick * 0.5, midY, ewLen, ewThick, 0, 1, Math.PI * 0.5);
            tryPlaceFast(cx1 - ewThick * 0.5, midY, ewLen, ewThick, 0, 1, Math.PI * 0.5);
          }
        }
      }

      // If compound grid left outer ward borders loose, hug perimeter cleanly
      if (buildings.length - beforeCount < 4) {
        packRingFast(openZone, 1.0, 1.0, mToUClamped(0.5, mpu, 0.1, 0.5), false);
      }
    } else {
      // Pass 1: Continuous perimeter townhouses hugging EVERY fronting edge strictly edge-aligned!
      const isDock = zone.kind === 'dock';
      const p1Setback = Math.min(baseSetback * 0.25, mToUClamped(0.14, mpu, 0.03, 0.16));
      packRingFast(openZone, 1.0, 1.18, p1Setback, isDock, zone.kind === 'residential' ? 16.8 : undefined);

      // Pass 2: On deeper blocks, add a crisp edge-aligned inner street-wall row
      // while keeping the block center OPEN as an authentic interior courtyard / garden!
      const innerDepthOff = mToUClamped(zone.kind === 'core' ? 13.5 : 12.0, mpu, 2.0, 14);
      const minInnerEdge = mToUClamped(11.0, mpu, 2.1, 13.5);
      const innerRing = computeBlockCourtyardPolygon(openZone, innerDepthOff, minInnerEdge);
      if (innerRing && buildings.length < zoneCap && !isRuralOrUnderworld) {
        const innerOpen = stripClosingDuplicate(innerRing);
        packRingFast(
          innerOpen,
          0.96,
          1.08,
          mToUClamped(0.12, mpu, 0.03, 0.16),
          false,
          zone.kind === 'residential' ? 15.2 : undefined,
        );
      }

      // Pass 3: Tight inner-mews ring on very large blocks (preserving open central courtyard!)
      if (
        buildings.length < zoneCap &&
        !isRuralOrUnderworld &&
        zArea > mToU(36, mpu) * mToU(36, mpu)
      ) {
        const deepRing = computeBlockCourtyardPolygon(
          openZone,
          mToUClamped(20.5, mpu, 3.6, 22),
          mToUClamped(9.5, mpu, 1.8, 12),
        );
        if (deepRing) {
          packRingFast(
            stripClosingDuplicate(deepRing),
            0.94,
            1.02,
            mToUClamped(0.1, mpu, 0.03, 0.15),
            false,
            zone.kind === 'residential' ? 13.8 : undefined,
          );
        }
        // Subtle garden pavilion inside very large noble/core courtyards only
        if (
          courtyardOpen &&
          zone.kind === 'core' &&
          polygonArea(courtyardOpen) > mToU(32, mpu) * mToU(32, mpu) &&
          rng.chance(0.35)
        ) {
          const [ccx, ccy] = polygonCentroid(courtyardOpen);
          tryPlaceFast(
            ccx,
            ccy,
            mToUClamped(14, mpu, 2.4, 15),
            mToUClamped(10, mpu, 2.0, 12),
            1,
            0,
            0,
          );
        }
      }
    }

    if (buildings.length === beforeCount && buildings.length < zoneCap) {
      // Snug fallback cottage oriented along longest edge so tight sliver blocks have hollowCount === 0
      let bestLenSq = 0;
      let domAngle = 0;
      for (let e = 0; e < openZone.length; e += 1) {
        const a = openZone[e];
        const b = openZone[(e + 1) % openZone.length];
        const lSq = (b[0] - a[0]) * (b[0] - a[0]) + (b[1] - a[1]) * (b[1] - a[1]);
        if (lSq > bestLenSq) {
          bestLenSq = lSq;
          domAngle = Math.atan2(b[1] - a[1], b[0] - a[0]);
        }
      }
      tryPlaceFast(
        zcx,
        zcy,
        Math.max(mToU(10.6, mpu), wMin * 0.85),
        Math.max(mToU(8.6, mpu), hMin * 0.85),
        Math.cos(domAngle),
        Math.sin(domAngle),
        domAngle,
      );
    }
  };

  // Pass 1: Fair per-block Recursive OBB fill so EVERY urban block (outer/middle/inner!)
  // reaches >= 50%–65% density with ZERO hollow starved blocks and < 75ms runtime!
  const buildableBlocks = blocks.filter(
    (b) => b.kind !== 'park' && b.kind !== 'plaza' && b.kind !== 'farm',
  );
  const blockCount = buildableBlocks.length;
  const hitCapFlags = new Uint8Array(blockCount);
  for (let i = blockCount - 1; i >= 0; i -= 1) {
    const remainingBlocks = i + 1;
    const remainingCap = Math.max(0, urbanCap - buildings.length);
    const fairBudget = Math.max(12, Math.ceil(remainingCap / remainingBlocks));
    const perBlockCap = Math.min(urbanCap, buildings.length + Math.max(fairBudget, Math.round(fairBudget * 1.45)));
    packZoneDense(buildableBlocks[i], false, perBlockCap);
    if (buildings.length >= perBlockCap && buildings.length < urbanCap) {
      hitCapFlags[i] = 1;
    }
  }
  // Pass 2: Top up ONLY blocks that actually hit their per-block cap and are still under-filled
  if (buildings.length < urbanCap) {
    for (let i = blockCount - 1; i >= 0 && buildings.length < urbanCap; i -= 1) {
      if (!hitCapFlags[i]) continue;
      packZoneDense(buildableBlocks[i], false, urbanCap);
    }
  }
  // Pass 3: Organic ribbon gate suburbs — preserve their loose scattered cottages verbatim (NO container box packing!)
  for (let i = 0; i < suburbZones.length; i += 1) {
    const sz = suburbZones[i];
    if (sz.id.startsWith('suburb_ribbon_')) {
      for (let j = 0; j < sz.buildings.length; j += 1) {
        const b = sz.buildings[j];
        if (b.polygon.length >= 4 && buildings.length < maxTotal) {
          buildings.push(b);
          registerExistingFootprintIntoGrid(b, footprintGrid);
          suburbCount += 1;
        }
      }
      continue;
    }
    packZoneDense(sz, true, maxTotal);
  }

  const synthesisMs = Math.round((nowHighResMs() - t0) * 100) / 100;
  const result: FineUrbanBuildingSynthesisResult = {
    buildings,
    urbanCount,
    suburbCount,
    synthesisMs,
  };

  if (!bySeed) {
    bySeed = new Map();
    fineUrbanBuildingCache.set(layout, bySeed);
  }
  bySeed.set(cacheKey, result);
  return result;
}
