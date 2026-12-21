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
  RenderedCityLandmark,
  StreetBlockKind,
  StreetBlockZone,
  StreetBuildingFootprint,
  StreetDistrictLabel,
  StreetLayoutScene,
  StreetMarketStall,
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

interface ResolvedCityConfig {
  morphology: CityMorphology;
  wallRings: CityWallRingCount;
  waterFeatureMode: CityWaterFeatureMode;
  includeMoat: boolean;
  cityScale: CityScaleTier;
  prosperity: CityProsperityTier;
  hasHarborLandmark: boolean;
  isRuralVillage: boolean;
  rxRatio: number;
  ryRatio: number;
  maxBuildingsTotal: number;
}

function resolveCityConfig(
  settlementKind: SettlementKind,
  blueprint: CityBlueprintSpec | undefined,
  anchors: readonly BoundaryAnchor[],
  rng: Prng,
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

  // Span ratios calibrated to exact target bands:
  // megacity -> 75%–86%, grand_city -> 66%–76%, town -> 50%–60%
  let rxRatio = 0.348;
  let ryRatio = 0.352;
  if (cityScale === 'megacity') {
    rxRatio = 0.398;
    ryRatio = 0.398;
  } else if (cityScale === 'town') {
    rxRatio = settlementKind === 'fortress' ? 0.262 : 0.274;
    ryRatio = settlementKind === 'fortress' ? 0.272 : 0.278;
  } else {
    rxRatio = 0.346;
    ryRatio = 0.352;
  }

  const maxBuildingsTotal =
    prosperity === 'metropolis'
      ? 1850
      : prosperity === 'bustling'
        ? 900
        : isRuralVillage
          ? settlementKind === 'town'
            ? 140
            : 75
          : 380;

  return {
    morphology,
    wallRings,
    waterFeatureMode,
    includeMoat,
    cityScale,
    prosperity,
    hasHarborLandmark,
    isRuralVillage,
    rxRatio,
    ryRatio,
    maxBuildingsTotal,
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

function findBridgesForWater(
  centerline: readonly Vec2[],
  streets: readonly StreetSegment[],
  riverWidth: number,
  minSpacing = 26,
): Array<{ position: Vec2; angle: number; width: number }> {
  const bridges: Array<{ position: Vec2; angle: number; width: number }> = [];
  if (centerline.length < 2) return bridges;

  for (const street of streets) {
    const pts = street.points;
    for (let i = 0; i < pts.length - 1; i += 1) {
      for (let j = 0; j < centerline.length - 1; j += 1) {
        const hit = segmentIntersection(pts[i], pts[i + 1], centerline[j], centerline[j + 1]);
        if (!hit) continue;
        if (bridges.some((b) => dist(b.position, hit.point) < minSpacing)) continue;
        const angle = Math.atan2(pts[i + 1][1] - pts[i][1], pts[i + 1][0] - pts[i][0]);
        bridges.push({
          position: hit.point,
          angle: Math.round(angle * 1000) / 1000,
          width: Math.max(street.width + 4, Math.min(28, riverWidth * 0.45)),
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
): FlatSpatialGrid<IndexedStreetSegment> {
  const grid = new FlatSpatialGrid<IndexedStreetSegment>(width, height, 48);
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
  outer: ['#BA6442', '#C6764E', '#A85E42', '#9E6E52', '#B87A4A', '#8D644E'],
  middle: ['#6E6C7A', '#5D6B7C', '#7C6C62', '#647280', '#79685E'],
  inner: ['#52657A', '#475A70', '#637184', '#5A5E76', '#4A616E', '#6D6278'],
  palace: ['#9B312B', '#B23D32', '#C28B2A', '#3D7A6E', '#8B2D2A', '#A86E2D'],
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

interface WallConstraintEntry {
  ring: PolygonCache;
  thickness: number;
  moatOuter?: PolygonCache;
  moatInner?: PolygonCache;
}

interface BuildingPackingConstraints {
  width: number;
  height: number;
  prosperity: CityProsperityTier;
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
  streets: readonly StreetSegment[],
  waterFeatures: readonly StreetWaterFeature[],
  walls: readonly StreetWallRing[],
  maxBuildingsTotal: number,
): BuildingPackingConstraints {
  const streetGrid = indexStreetsIntoGrid(streets, width, height);
  const waterCaches = waterFeatures.map((wf) => buildPolygonCache(wf.polygon));
  const wallEntries: WallConstraintEntry[] = walls.map((w) => ({
    ring: buildPolygonCache(w.outerRing),
    thickness: w.thickness,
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
    streetGrid,
    waterCaches,
    wallEntries,
    outerWallCache: wallEntries[0]?.ring,
    mustStayInsideOuterWall: wallEntries.length > 0,
    mustStayOutsideOuterWall: false,
    footprintGrid: new FlatSpatialGrid<PlacedFootprintRecord>(width, height, 32),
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

  const useLShape = lShapeChance > 0 && bw >= 16 && bh >= 12 && rng.chance(lShapeChance);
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

  // Clearance from ALL wall rings & moats (never straddle outer, inner, or palace wall!)
  const minorHalf = Math.min(hw, hh);
  for (let wIdx = 0; wIdx < constraints.wallEntries.length; wIdx += 1) {
    const we = constraints.wallEntries[wIdx];
    const wallPad = we.thickness * 0.58 + minorHalf * 0.85 + 2.5;
    if (bboxOverlapsExpanded(we.ring.bbox, minX, minY, maxX, maxY, wallPad)) {
      if (minDistanceToOpenRing(center, we.ring.open) < wallPad) {
        return false;
      }
    }
    if (we.moatOuter && we.moatInner) {
      if (bboxOverlapsExpanded(we.moatOuter.bbox, minX, minY, maxX, maxY, 3)) {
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
  for (let wIdx = 0; wIdx < constraints.waterCaches.length; wIdx += 1) {
    const wc = constraints.waterCaches[wIdx];
    const wPad = minorHalf + 4;
    if (!bboxOverlapsExpanded(wc.bbox, minX, minY, maxX, maxY, wPad)) continue;
    if (pointInPolygon(center, wc.open)) return false;
    for (let k = 0; k < openPoly.length; k += 1) {
      if (pointInPolygon(openPoly[k], wc.open)) return false;
    }
    if (minDistanceToOpenRing(center, wc.open) < minorHalf * 0.8 + 2.2) {
      return false;
    }
  }

  // O(1) Street clearance via spatial grid
  const streetQueryPad = radius * 0.72 + 12;
  const hitStreet = constraints.streetGrid.anyInBBox(
    minX - streetQueryPad,
    minY - streetQueryPad,
    maxX + streetQueryPad,
    maxY + streetQueryPad,
    (seg) => {
      const minClear = seg.halfWidth + minorHalf * 0.78 + 1.2;
      return pointToSegDistSq(bx, by, seg.ax, seg.ay, seg.bx, seg.by) < minClear * minClear;
    },
  );
  if (hitStreet) return false;

  // O(1) Building overlap via spatial grid + fast 4-axis SAT
  const candObb = { cx: bx, cy: by, hw, hh, cos, sin };
  const qPad = minSepPad + 2;
  const hitOther = constraints.footprintGrid.anyInBBox(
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
      if (!obbOverlapSAT(candObb, other, minSepPad)) {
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
 * Packs shoulder-to-shoulder tangent-aligned rowhouses along EVERY street-facing edge
 * of a block, with corner L-shape buildings, varied eaves depths, ridgeAngle aligned to
 * the street edge, and optional interior courtyard infill or courtyard garden trees.
 */
function packPerimeterRowhouses(
  zonePoly: readonly Vec2[],
  kind: StreetBlockKind,
  ringRole: CityLandmarkRingHint | undefined,
  rng: Prng,
  constraints: BuildingPackingConstraints,
  maxForZone: number,
  treesOut?: StreetTreeDot[],
): StreetBuildingFootprint[] {
  if (kind === 'park' || maxForZone <= 0) return [];
  const openZone = stripClosingDuplicate(zonePoly);
  const area = polygonArea(openZone);
  if (openZone.length < 3 || area < 240) return [];

  const buildings: StreetBuildingFootprint[] = [];

  if (kind === 'plaza') {
    const [zcx, zcy] = polygonCentroid(openZone);
    tryPlaceSingleBuilding(
      zcx,
      zcy,
      rng.range(18, 26),
      rng.range(18, 24),
      0,
      'plaza',
      ringRole,
      openZone,
      0,
      3,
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
        rng.range(14, 21),
        rng.range(10, 14),
        angle,
        'farm',
        ringRole,
        openZone,
        0,
        4.5,
        rng,
        constraints,
        buildings,
      );
    }
    return buildings;
  }

  const isMetropolis = constraints.prosperity === 'metropolis';
  const isBustling = constraints.prosperity === 'bustling';

  // Ring- & kind-calibrated rowhouse dimensions
  let wMin = isMetropolis ? 9.5 : isBustling ? 11.2 : 14.5;
  let wMax = isMetropolis ? 16.5 : isBustling ? 19.5 : 24;
  let hMin = isMetropolis ? 7.8 : isBustling ? 9.2 : 11.5;
  let hMax = isMetropolis ? 13 : isBustling ? 15 : 18;
  let gapMin = isMetropolis ? 1.0 : isBustling ? 1.6 : 3.4;
  let gapMax = isMetropolis ? 2.0 : isBustling ? 3.0 : 5.2;
  let minSepPad = isMetropolis ? 0.9 : isBustling ? 1.3 : 2.4;
  let lShapeChance = 0.18;
  let skipChance = isMetropolis ? 0.02 : isBustling ? 0.05 : 0.14;

  if (ringRole === 'palace' || kind === 'core') {
    wMin = isMetropolis ? 16 : 19;
    wMax = isMetropolis ? 28 : 34;
    hMin = isMetropolis ? 12 : 14;
    hMax = isMetropolis ? 20 : 23;
    gapMin = 2.6;
    gapMax = 5.2;
    minSepPad = 2.0;
    lShapeChance = 0.28;
    skipChance = 0.06;
  } else if (ringRole === 'inner') {
    wMin = isMetropolis ? 12.5 : 15;
    wMax = isMetropolis ? 22 : 25;
    hMin = isMetropolis ? 10 : 11.5;
    hMax = isMetropolis ? 16 : 18.5;
    gapMin = isMetropolis ? 1.5 : 2.4;
    gapMax = isMetropolis ? 2.8 : 4.0;
    minSepPad = 1.4;
    lShapeChance = 0.26;
    skipChance = isMetropolis ? 0.03 : 0.07;
  } else if (kind === 'dock') {
    wMin = 17;
    wMax = 32;
    hMin = 10;
    hMax = 15.5;
    gapMin = 2.2;
    gapMax = 4.2;
    minSepPad = 1.6;
    lShapeChance = 0.08;
    skipChance = 0.04;
  } else if (kind === 'workshop') {
    wMin = isMetropolis ? 12.5 : 15;
    wMax = isMetropolis ? 22 : 26;
    hMin = isMetropolis ? 9.2 : 11;
    hMax = isMetropolis ? 14.5 : 17.5;
    gapMin = isMetropolis ? 1.4 : 2.4;
    gapMax = isMetropolis ? 2.8 : 4.2;
    lShapeChance = 0.15;
  } else if (kind === 'commercial') {
    wMin = isMetropolis ? 10 : 12;
    wMax = isMetropolis ? 18 : 21;
    hMin = isMetropolis ? 8.5 : 10;
    hMax = isMetropolis ? 14 : 16.5;
    lShapeChance = 0.24;
    skipChance = isMetropolis ? 0.015 : 0.04;
  }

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
      if (edgeLen < wMin * scaleW + 4) continue;

      const tx = dx / edgeLen;
      const ty = dy / edgeLen;
      // Positive-winding ring in Y-down space -> inward normal is (-ty, +tx)
      const inX = -ty;
      const inY = tx;
      const edgeAngle = Math.atan2(ty, tx);

      let cursor = 2.5;
      while (
        cursor + wMin * scaleW * 0.72 <= edgeLen - 2.5 &&
        buildings.length < maxForZone &&
        constraints.placedCount < constraints.maxBuildingsTotal
      ) {
        const bw = rng.range(wMin * scaleW, wMax * scaleW);
        const bh = rng.range(hMin * scaleH, hMax * scaleH);
        const remaining = edgeLen - 2.5 - cursor;
        const actualW = Math.min(bw, remaining);
        if (actualW < wMin * scaleW * 0.68) break;

        if (!rng.chance(skipChance)) {
          const isCorner = cursor < 10 || remaining - actualW < 10;
          const cornerL = allowCornerL && isCorner ? Math.max(lShapeChance, 0.36) : lShapeChance;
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
          if (!placed && actualW > 12) {
            // Try a slightly trimmer rowhouse unit to hug tight street bends
            const trimW = actualW * 0.78;
            const trimH = bh * 0.84;
            const tDepth = setback + trimH * 0.5 + 0.6;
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
  packAlongRing(openZone, 1.0, 1.0, 1.5, true);

  // Pass 2: Inner courtyard row (in bustling/metropolis blocks) + courtyard garden infill
  if (area > 2600 && buildings.length < maxForZone) {
    const innerFactors = isMetropolis ? [0.64, 0.36] : isBustling ? [0.58] : [];
    for (const inf of innerFactors) {
      if (buildings.length >= maxForZone || constraints.placedCount >= constraints.maxBuildingsTotal) {
        break;
      }
      const innerRingClosed = shrinkPolygon(openZone, inf);
      const innerOpen = stripClosingDuplicate(innerRingClosed);
      if (innerOpen.length >= 3 && polygonArea(innerOpen) > 650) {
        packAlongRing(innerOpen, 0.86, 0.84, 1.2, false);
      }
    }
    const [zcx, zcy] = polygonCentroid(openZone);
    if (pointInPolygon([zcx, zcy], openZone)) {
      if (isMetropolis && area > 5000 && kind !== 'core' && ringRole !== 'palace') {
        const e0 = openZone[0];
        const e1 = openZone[1];
        const ang = Math.atan2(e1[1] - e0[1], e1[0] - e0[0]);
        tryPlaceSingleBuilding(
          zcx,
          zcy,
          rng.range(wMin * 0.85, wMax * 0.9),
          rng.range(hMin * 0.85, hMax * 0.9),
          ang,
          kind,
          ringRole,
          openZone,
          0.15,
          minSepPad,
          rng,
          constraints,
          buildings,
        );
      } else if (treesOut && rng.chance(ringRole === 'palace' ? 0.85 : 0.45)) {
        const hitBldg = constraints.footprintGrid.anyInBBox(
          zcx - 10,
          zcy - 10,
          zcx + 10,
          zcy + 10,
          (other) => dist([zcx, zcy], [other.cx, other.cy]) < other.radius + 7,
        );
        if (!hitBldg) {
          treesOut.push({
            position: roundPt(zcx, zcy),
            radius: rng.range(4.2, 6.8),
            kind: 'park',
          });
        }
      }
    }
  }

  return buildings;
}

/* -------------------------------------------------------------------------- */
/* 4. Recursive Alley Subdivision (35–100+ Realistic Sub-Blocks)              */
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
  orthogonalBias: boolean,
  alleysOut: StreetSegment[],
  alleySeq: { value: number },
  rng: Prng,
  depth = 0,
): SubdividedZoneDraft[] {
  if (kind === 'plaza' || kind === 'park' || kind === 'farm') {
    return [{ id: idPrefix, name, kind, ...(ringRole ? { ringRole } : {}), polygon }];
  }

  const maxDepth = prosperity === 'metropolis' ? 3 : prosperity === 'bustling' ? 2 : 1;
  const splitAreaThreshold =
    prosperity === 'metropolis' ? 6800 : prosperity === 'bustling' ? 9800 : 16500;
  const minChildArea =
    prosperity === 'metropolis' ? 2100 : prosperity === 'bustling' ? 2800 : 4200;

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
  if (Math.min(spanX, spanY) < 42) {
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
  if (thickness < 46) {
    return [{ id: idPrefix, name, kind, ...(ringRole ? { ringRole } : {}), polygon }];
  }

  const t = orthogonalBias ? rng.range(0.46, 0.54) : rng.range(0.4, 0.6);
  const cutProj = minProj + thickness * t;
  const cutPx = cx + normX * cutProj;
  const cutPy = cy + normY * cutProj;
  const halfAlley = prosperity === 'metropolis' ? 2.5 : 3.0;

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
  if (alleyEnds && dist(alleyEnds[0], alleyEnds[1]) >= 20) {
    alleysOut.push({
      id: `st_alley_${alleySeq.value++}`,
      kind: 'alley',
      points: [alleyEnds[0], alleyEnds[1]],
      width: prosperity === 'metropolis' ? 4.2 : 4.8,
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
): Vec2[] {
  const open = stripClosingDuplicate(outerRing);
  const n = open.length;
  if (n < 3) return [];
  const bastions: Vec2[] = [];

  const canAdd = (pt: Vec2): boolean => {
    if (gates.some((g) => dist(g.position, pt) < 26)) return false;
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
 * Generates an organic medieval undulating multi-segment perimeter (28–34 vertices)
 * deformed naturally by harmonic lobes, arterial road attraction, and river deflection.
 * NEVER a regular octagon or circle!
 */
function buildOrganicMedievalPerimeter(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  approaches: readonly ApproachSpec[],
  riverAngle: number | null,
  width: number,
  height: number,
  rng: Prng,
): Vec2[] {
  const sides = rng.nextInt(26, 34);
  const p2 = rng.range(0, Math.PI * 2);
  const p3 = rng.range(0, Math.PI * 2);
  const p5 = rng.range(0, Math.PI * 2);
  const a2 = rng.range(0.055, 0.105);
  const a3 = rng.range(0.04, 0.08);
  const a5 = rng.range(0.018, 0.036);
  const approachAngles = approaches.map((ap) =>
    Math.atan2(ap.position[1] - cy, ap.position[0] - cx),
  );

  const rawPts: Vec2[] = [];
  for (let i = 0; i < sides; i += 1) {
    const th = (i / sides) * Math.PI * 2;
    let rScale =
      1.0 +
      Math.sin(th * 2 + p2) * a2 +
      Math.cos(th * 3 + p3) * a3 +
      Math.sin(th * 5 + p5) * a5 +
      rng.range(-0.018, 0.018);

    // Pull perimeter outward organically along outgoing arterial trade highways
    for (const appAng of approachAngles) {
      const dAng = Math.atan2(Math.sin(th - appAng), Math.cos(th - appAng));
      if (Math.abs(dAng) < 0.42) {
        rScale += Math.cos((dAng / 0.42) * Math.PI * 0.5) * 0.055;
      }
    }

    // Gently deflect/flatten where a river axis cuts the perimeter
    if (riverAngle !== null) {
      const dRiver = Math.atan2(Math.sin(th - riverAngle), Math.cos(th - riverAngle));
      const dRiverOpp = Math.atan2(
        Math.sin(th - (riverAngle + Math.PI)),
        Math.cos(th - (riverAngle + Math.PI)),
      );
      const minDR = Math.min(Math.abs(dRiver), Math.abs(dRiverOpp));
      if (minDR < 0.35) {
        rScale -= Math.cos((minDR / 0.35) * Math.PI * 0.5) * 0.05;
      }
    }

    rScale = clamp(rScale, 0.85, 1.07);
    rawPts.push(
      roundPt(
        clamp(cx + Math.cos(th) * rx * rScale, 36, width - 36),
        clamp(cy + Math.sin(th) * ry * rScale, 36, height - 36),
      ),
    );
  }

  return makeClosedCwPolygon(rawPts);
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

  // Ring 0: Outer Wall (always matches ALL external boundaryAnchors precisely!)
  const outerThickness = config.wallRings === 3 ? 12 : config.wallRings === 2 ? 13 : 14;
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
  const outerMoatInner = outerHasMoat
    ? offsetClosedPolygon(outerPerimeter, outerThickness * 0.55 + 3, width, height)
    : undefined;
  const outerMoatOuter = outerHasMoat
    ? offsetClosedPolygon(outerPerimeter, outerThickness * 0.55 + 17, width, height)
    : undefined;

  const walls: StreetWallRing[] = [
    {
      outerRing: outerPerimeter,
      gates: outerGates,
      thickness: outerThickness,
      ringRole: 'outer',
      label: config.wallRings === 3 ? '外郭城墙' : config.wallRings === 2 ? '外城墙' : '城墙',
      ...(outerHasMoat && outerMoatInner && outerMoatOuter
        ? { hasMoat: true, moatInnerRing: outerMoatInner, moatOuterRing: outerMoatOuter }
        : {}),
      bastions: computeWallBastions(outerPerimeter, outerGates, 86, waterPolys),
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

    const innerThickness = config.wallRings === 3 ? 14 : 15;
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
      if (innerGates.some((g) => dist(g.position, hit.point) < 34)) continue;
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
    const innerMoatInner = innerHasMoat
      ? offsetClosedPolygon(innerRingPoly, innerThickness * 0.55 + 2.5, width, height)
      : undefined;
    const innerMoatOuter = innerHasMoat
      ? offsetClosedPolygon(innerRingPoly, innerThickness * 0.55 + 11, width, height)
      : undefined;

    walls.push({
      outerRing: innerRingPoly,
      gates: innerGates,
      thickness: innerThickness,
      ringRole: 'inner',
      label: '内城墙',
      ...(innerHasMoat && innerMoatInner && innerMoatOuter
        ? { hasMoat: true, moatInnerRing: innerMoatInner, moatOuterRing: innerMoatOuter }
        : {}),
      bastions: computeWallBastions(innerRingPoly, innerGates, 68, waterPolys),
    });
  }

  // Ring 2: Innermost Palace Wall (`wallRings === 3`, ~34% radius)
  if (config.wallRings === 3) {
    palaceRingPoly =
      customPalaceRing ??
      shrinkPolygon(outerPerimeter, 0.34, innerCenter);

    const palaceThickness = 16;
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
    const palaceMoatInner = palaceHasMoat
      ? offsetClosedPolygon(palaceRingPoly, palaceThickness * 0.55 + 2, width, height)
      : undefined;
    const palaceMoatOuter = palaceHasMoat
      ? offsetClosedPolygon(palaceRingPoly, palaceThickness * 0.55 + 10, width, height)
      : undefined;

    walls.push({
      outerRing: palaceRingPoly,
      gates: palaceGates,
      thickness: palaceThickness,
      ringRole: 'palace',
      label: '宫城墙',
      ...(palaceHasMoat && palaceMoatInner && palaceMoatOuter
        ? { hasMoat: true, moatInnerRing: palaceMoatInner, moatOuterRing: palaceMoatOuter }
        : {}),
      bastions: computeWallBastions(palaceRingPoly, palaceGates, 52, waterPolys),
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
): StreetBlockZone[] {
  if (!outerWall || outerWall.gates.length === 0) return [];
  const suburbs: StreetBlockZone[] = [];
  const [cx, cy] = center;

  const savedInside = constraints.mustStayInsideOuterWall;
  const savedOutside = constraints.mustStayOutsideOuterWall;
  constraints.mustStayInsideOuterWall = false;
  constraints.mustStayOutsideOuterWall = true;

  const baseStart = outerWall.thickness + (outerWall.hasMoat ? 26 : 12);

  for (let i = 0; i < outerWall.gates.length; i += 1) {
    const g = outerWall.gates[i];
    if (g.kind === 'harbor_gate') continue;

    const dx = g.position[0] - cx;
    const dy = g.position[1] - cy;
    const len = Math.hypot(dx, dy) || 1;
    const ux = dx / len;
    const uy = dy / len;
    const px = -uy;
    const py = ux;

    // Determine direction name
    const dirZh =
      Math.abs(ux) >= Math.abs(uy)
        ? ux >= 0
          ? '东'
          : '西'
        : uy >= 0
          ? '南'
          : '北';

    const suburbLen = rng.range(88, 138);
    const roadHalfGap = 11;
    const stripW = rng.range(34, 48);

    for (const side of [-1, 1] as const) {
      const s0 = baseStart;
      const s1 = baseStart + suburbLen;
      const nearOff = side * roadHalfGap;
      const farOff = side * (roadHalfGap + stripW);
      const farEndOff = side * (roadHalfGap + stripW * 0.68);

      const rawPoly: Vec2[] = [
        [
          clamp(g.position[0] + ux * s0 + px * nearOff, 18, width - 18),
          clamp(g.position[1] + uy * s0 + py * nearOff, 18, height - 18),
        ],
        [
          clamp(g.position[0] + ux * s1 + px * nearOff, 18, width - 18),
          clamp(g.position[1] + uy * s1 + py * nearOff, 18, height - 18),
        ],
        [
          clamp(g.position[0] + ux * s1 + px * farEndOff, 18, width - 18),
          clamp(g.position[1] + uy * s1 + py * farEndOff, 18, height - 18),
        ],
        [
          clamp(g.position[0] + ux * s0 + px * farOff, 18, width - 18),
          clamp(g.position[1] + uy * s0 + py * farOff, 18, height - 18),
        ],
      ];
      const zonePoly = makeClosedCwPolygon(rawPoly);
      if (zonePoly.length < 4 || polygonArea(zonePoly) < 1200) continue;

      const [scx, scy] = polygonCentroid(stripClosingDuplicate(zonePoly));
      if (pointInPolygon([scx, scy], outerWall.outerRing)) continue;
      if (constraints.waterCaches.some((wc) => pointInPolygon([scx, scy], wc.open))) continue;

      const kind: StreetBlockKind = side === 1 ? 'commercial' : 'residential';
      const buildings = packPerimeterRowhouses(
        zonePoly,
        kind,
        'outer',
        rng,
        constraints,
        constraints.prosperity === 'metropolis' ? 14 : 9,
      );
      if (buildings.length > 0) {
        suburbs.push({
          id: `suburb_gate_${i}_${side > 0 ? 'r' : 'l'}`,
          name: side === 1 ? `${dirZh}门关厢` : `${dirZh}关外坊`,
          kind,
          polygon: zonePoly,
          buildings,
        });
      }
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

  const cols = 8;
  const rows = 5;
  const padX = 16;
  const padY = 16;
  const cellW = (width - padX * 2) / cols;
  const cellH = (height - padY * 2) / rows;

  const grid: Vec2[][] = [];
  for (let r = 0; r <= rows; r += 1) {
    const rowPts: Vec2[] = [];
    for (let c = 0; c <= cols; c += 1) {
      const isEdgeX = c === 0 || c === cols;
      const isEdgeY = r === 0 || r === rows;
      const jx = isEdgeX ? 0 : rng.range(-cellW * 0.24, cellW * 0.24);
      const jy = isEdgeY ? 0 : rng.range(-cellH * 0.24, cellH * 0.24);
      rowPts.push(
        roundPt(
          clamp(padX + c * cellW + jx, 12, width - 12),
          clamp(padY + r * cellH + jy, 12, height - 12),
        ),
      );
    }
    grid.push(rowPts);
  }

  const candidatePolys: Vec2[][] = [];
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const quad: Vec2[] = [
        grid[r][c],
        grid[r][c + 1],
        grid[r + 1][c + 1],
        grid[r + 1][c],
      ];
      // Randomly split some quads diagonally or asymmetrically into organic strip parcels
      if (rng.chance(0.45)) {
        const splitVert = rng.chance(0.5);
        if (splitVert) {
          const tTop = rng.range(0.42, 0.58);
          const tBot = rng.range(0.42, 0.58);
          const mTop: Vec2 = [
            quad[0][0] + (quad[1][0] - quad[0][0]) * tTop,
            quad[0][1] + (quad[1][1] - quad[0][1]) * tTop,
          ];
          const mBot: Vec2 = [
            quad[3][0] + (quad[2][0] - quad[3][0]) * tBot,
            quad[3][1] + (quad[2][1] - quad[3][1]) * tBot,
          ];
          candidatePolys.push([quad[0], mTop, mBot, quad[3]]);
          candidatePolys.push([mTop, quad[1], quad[2], mBot]);
        } else {
          const tL = rng.range(0.42, 0.58);
          const tR = rng.range(0.42, 0.58);
          const mL: Vec2 = [
            quad[0][0] + (quad[3][0] - quad[0][0]) * tL,
            quad[0][1] + (quad[3][1] - quad[0][1]) * tL,
          ];
          const mR: Vec2 = [
            quad[1][0] + (quad[2][0] - quad[1][0]) * tR,
            quad[1][1] + (quad[2][1] - quad[1][1]) * tR,
          ];
          candidatePolys.push([quad[0], quad[1], mR, mL]);
          candidatePolys.push([mL, mR, quad[2], quad[3]]);
        }
      } else {
        candidatePolys.push(quad);
      }
    }
  }

  let farmIdx = 1;
  for (const rawPoly of candidatePolys) {
    const shrunk = shrinkPolygon(rawPoly, 0.9);
    const open = stripClosingDuplicate(shrunk);
    if (open.length < 3 || polygonArea(open) < 2200) continue;

    const [fx, fy] = polygonCentroid(open);
    // Reject parcels inside urban boundary or too close to wall/moat
    if (pointInPolygon([fx, fy], boundaryOpen)) continue;
    if (minDistanceToOpenRing([fx, fy], boundaryOpen) < 30) continue;

    // Reject if majority of vertices fall inside urban wall, moat, suburbs, or water
    let blockedVerts = 0;
    for (const v of open) {
      if (pointInPolygon(v, boundaryOpen)) blockedVerts += 1;
      else if (waterCaches.some((wc) => pointInPolygon(v, wc.open))) blockedVerts += 1;
    }
    if (blockedVerts >= 2) continue;
    if (waterCaches.some((wc) => pointInPolygon([fx, fy], wc.open))) continue;
    if (suburbOpenPolys.some((sp) => pointInPolygon([fx, fy], sp))) continue;

    // Skip parcels whose centroid lands squarely on a major outgoing road
    const onRoad = constraints.streetGrid.anyInBBox(
      fx - 14,
      fy - 14,
      fx + 14,
      fy + 14,
      (seg) => pointToSegDistSq(fx, fy, seg.ax, seg.ay, seg.bx, seg.by) < (seg.halfWidth + 8) ** 2,
    );
    if (onRoad) continue;

    // 22% of countryside parcels become natural wooded groves instead of plowed farms
    if (rng.chance(0.22)) {
      const groveCount = rng.nextInt(4, 8);
      for (let g = 0; g < groveCount; g += 1) {
        const v = open[g % open.length];
        const gx = fx + (v[0] - fx) * rng.range(0.15, 0.72) + rng.range(-10, 10);
        const gy = fy + (v[1] - fy) * rng.range(0.15, 0.72) + rng.range(-10, 10);
        if (
          pointInPolygon([gx, gy], open) &&
          !pointInPolygon([gx, gy], boundaryOpen) &&
          !waterCaches.some((wc) => pointInPolygon([gx, gy], wc.open))
        ) {
          treesOut.push({
            position: roundPt(gx, gy),
            radius: rng.range(5.5, 10.5),
            kind: 'grove',
          });
        }
      }
      continue;
    }

    const cottages = packPerimeterRowhouses(
      shrunk,
      'farm',
      undefined,
      rng,
      constraints,
      rng.chance(0.42) ? 1 : 0,
    );
    farms.push({
      id: `blk_farm_${farmIdx++}`,
      name: `城郊农田 ${farmIdx - 1}`,
      kind: 'farm',
      polygon: shrunk,
      buildings: cottages,
    });

    // Scatter 1–2 hedgerow trees near parcel vertices
    if (rng.chance(0.55)) {
      const hv = open[rng.nextInt(0, open.length - 1)];
      if (
        !pointInPolygon(hv, boundaryOpen) &&
        minDistanceToOpenRing(hv, boundaryOpen) > 22 &&
        !waterCaches.some((wc) => pointInPolygon(hv, wc.open))
      ) {
        treesOut.push({
          position: roundPt(hv[0], hv[1]),
          radius: rng.range(4.5, 7.5),
          kind: 'grove',
        });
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
  rng: Prng,
): void {
  for (const blk of blocks) {
    if (blk.kind !== 'park') continue;
    const open = stripClosingDuplicate(blk.polygon);
    if (open.length < 3) continue;
    const area = polygonArea(open);
    const [pcx, pcy] = polygonCentroid(open);
    const count = clamp(Math.round(area / 620), 4, 22);
    for (let i = 0; i < count; i += 1) {
      const v = open[i % open.length];
      const frac = rng.range(0.12, 0.78);
      const tx = pcx + (v[0] - pcx) * frac + rng.range(-12, 12);
      const ty = pcy + (v[1] - pcy) * frac + rng.range(-12, 12);
      if (
        pointInPolygon([tx, ty], open) &&
        !waterCaches.some((wc) => pointInPolygon([tx, ty], wc.open))
      ) {
        treesOut.push({
          position: roundPt(tx, ty),
          radius: rng.range(4.5, 8.2),
          kind: 'park',
        });
      }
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
): void {
  const totalLen = polylineLength(points);
  if (totalLen < spacing * 1.5) return;
  const steps = Math.floor(totalLen / spacing);
  for (let s = 1; s < steps; s += 1) {
    const sample = samplePolylineMidpointAndTangent(points, s / steps);
    if (!sample) continue;
    const nx = -Math.sin(sample.angle);
    const ny = Math.cos(sample.angle);
    for (const side of [-1, 1] as const) {
      const tx = sample.point[0] + nx * side * offsetFromCenter;
      const ty = sample.point[1] + ny * side * offsetFromCenter;
      if (tx < 24 || tx > width - 24 || ty < 24 || ty > height - 24) continue;
      if (waterCaches.some((wc) => pointInPolygon([tx, ty], wc.open))) continue;
      if (walls.some((w) => minDistanceToClosedRing([tx, ty], w.outerRing) < w.thickness + 8)) {
        continue;
      }
      treesOut.push({
        position: roundPt(tx, ty),
        radius: 4.4,
        kind: 'avenue',
      });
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

function buildMarketStallsForPlazas(
  blocks: readonly StreetBlockZone[],
  waterCaches: readonly PolygonCache[],
  rng: Prng,
): StreetMarketStall[] {
  const stalls: StreetMarketStall[] = [];
  for (const blk of blocks) {
    if (blk.kind !== 'plaza') continue;
    const open = stripClosingDuplicate(blk.polygon);
    if (open.length < 3 || polygonArea(open) < 1800) continue;
    const [pcx, pcy] = polygonCentroid(open);
    const [minX, minY, maxX, maxY] = computeBBox(open);
    const rx = (maxX - minX) * 0.5;
    const ry = (maxY - minY) * 0.5;
    const isLargeMarket = (blk.name ?? '').includes('市') || rx > 62;

    if (isLargeMarket) {
      // Orderly market rows inside East/West market plazas
      const rowYs = [-ry * 0.42, -ry * 0.14, ry * 0.14, ry * 0.42];
      for (const dy of rowYs) {
        for (let dx = -rx * 0.55; dx <= rx * 0.55; dx += 15) {
          if (Math.abs(dx) < 12 && Math.abs(dy) < 12) continue;
          const pt: Vec2 = [pcx + dx, pcy + dy];
          if (!pointInPolygon(pt, open)) continue;
          if (waterCaches.some((wc) => pointInPolygon(pt, wc.open))) continue;
          if (blk.buildings.some((b) => pointInPolygon(pt, b.polygon))) continue;
          stalls.push({
            center: roundPt(pt[0], pt[1]),
            angle: 0,
            width: rng.range(7.5, 10.5),
            height: rng.range(4.5, 6.2),
            awningColor: MARKET_AWNING_COLORS[rng.nextInt(0, MARKET_AWNING_COLORS.length - 1)],
          });
        }
      }
    } else {
      // Lively ring of market stalls around central town square
      const stallCount = clamp(Math.round(Math.min(rx, ry) * 0.24), 6, 14);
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
          width: rng.range(7, 9.5),
          height: rng.range(4.2, 5.8),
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
): StreetDistrictLabel[] {
  const labels: StreetDistrictLabel[] = [];
  const usedNames = new Set<string>();
  const minSpacing = 148;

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
 * MORPHOLOGY 1: `organic_medieval`
 * Natural undulating multi-segment perimeter (26–34 vertices shaped by road & river bearings),
 * 0–3 concentric walls with moats & bastions, curved radial arterials, multiple staggered
 * concentric ring boulevards, recursive alley subdivision (35–100+ blocks), dense perimeter
 * rowhouses, gate suburbs & organic patchwork farmlands.
 */
function buildOrganicMedievalLayout(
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
  const isFortress = settlementKind === 'fortress';
  const rx = width * config.rxRatio;
  const ry = height * config.ryRatio;

  const approaches = collectOverlandApproaches(
    anchors,
    isFortress ? 2 : 4,
    width,
    height,
    rng,
  );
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

  // Water features (through_river / river_island / canal_network)
  const waterFeatures: StreetWaterFeature[] = [];
  let riverAngle: number | null = null;
  if (
    config.waterFeatureMode === 'through_river' ||
    config.waterFeatureMode === 'river_island' ||
    config.waterFeatureMode === 'canal_network'
  ) {
    const riverRes = buildThroughRiverFeatures(width, height, center, anchors, config, rng, false);
    waterFeatures.push(...riverRes.waterFeatures);
    riverAngle = riverRes.riverAngle;
  }
  const waterPolys = waterFeatures.map((wf) => wf.polygon);

  // Undulating natural medieval perimeter (NEVER regular octagon/circle)
  const outerPerimeter = buildOrganicMedievalPerimeter(
    cx,
    cy,
    rx,
    ry,
    approaches,
    riverAngle,
    width,
    height,
    rng,
  );

  // Build 0, 1, 2, or 3 horizontal wall rings
  const wallResult = buildMultiRingWalls(
    outerPerimeter,
    center,
    center,
    approaches,
    config,
    width,
    height,
    waterPolys,
  );
  const { walls, outerGateEntries } = wallResult;

  // Central plaza
  const plazaRadius = config.wallRings === 3 ? 58 : config.cityScale === 'megacity' ? 76 : 66;
  const plazaOpen: Vec2[] = [];
  for (let i = 0; i < 8; i += 1) {
    const th = (i / 8) * Math.PI * 2 + Math.PI / 8;
    plazaOpen.push(
      roundPt(
        cx + Math.cos(th) * plazaRadius * rng.range(0.94, 1.06),
        cy + Math.sin(th) * plazaRadius * 0.9 * rng.range(0.94, 1.06),
      ),
    );
  }
  const plazaPoly = makeClosedCwPolygon(plazaOpen);

  const streets: StreetSegment[] = [];
  const routes: RouteEntity[] = [];
  const settlements: SettlementEntity[] = [];
  const annotations: AnnotationEntity[] = [];
  let streetSeq = 1;

  const hubId = 'street_hub_center';
  const hubName = isFortress
    ? `${title}主堡`
    : settlementKind === 'capital'
      ? `${title}王城广场`
      : `${title}中心广场`;
  settlements.push({
    id: hubId,
    name: hubName,
    kind: settlementKind,
    status: 'thriving',
    position: roundPt(cx, cy),
    realmId: null,
    importance: settlementKind === 'capital' ? 5 : 4,
    source: 'generated',
  });

  // Concentric ring streets staggered cleanly with horizontal wall rings!
  streets.push({
    id: `st_${streetSeq++}`,
    kind: 'street',
    points: plazaPoly,
    width: 9.5,
  });

  const ringFactors =
    config.wallRings === 3
      ? [0.48, 0.8] // Inner ward ring road + Outer ward ring road
      : config.wallRings === 2
        ? [0.36, 0.75]
        : [0.46, 0.76];

  for (const rf of ringFactors) {
    streets.push({
      id: `st_${streetSeq++}`,
      kind: 'street',
      points: shrinkPolygon(outerPerimeter, rf, center),
      width: rf > 0.65 ? 9.5 : 10.5,
    });
  }

  // Curved radial arterials from external boundary anchors -> outer gate -> central plaza
  const arterialSourceEntries =
    outerGateEntries.length > 0
      ? outerGateEntries
      : approaches.map((ap, i) => {
          const hit = intersectRayWithClosedPolygon(center, ap.position, outerPerimeter);
          const pos = hit ? hit.point : ap.position;
          return {
            approach: ap,
            gate: {
              id: `open_entry_${i}`,
              name: ap.label,
              position: pos,
              angle: Math.atan2(pos[1] - cy, pos[0] - cx),
              kind: 'gate' as const,
            },
          };
        });

  const spokeAngles: number[] = [];
  for (let i = 0; i < arterialSourceEntries.length; i += 1) {
    const { approach, gate } = arterialSourceEntries[i];
    spokeAngles.push(Math.atan2(gate.position[1] - cy, gate.position[0] - cx));
    const outerSeg = buildCurvedPath(
      approach.position,
      gate.position,
      rng.range(-16, 16),
      width,
      height,
      2,
    );
    const plazaHit = intersectRayWithClosedPolygon(center, gate.position, plazaPoly);
    const innerSeg = buildCurvedPath(
      gate.position,
      plazaHit ? plazaHit.point : center,
      rng.range(-12, 12),
      width,
      height,
      2,
    );
    const segKind: StreetSegment['kind'] = approach.kind === 'railway' ? 'rail' : 'arterial';
    streets.push({
      id: `st_${streetSeq++}`,
      kind: segKind,
      points: [...outerSeg, ...innerSeg.slice(1)],
      width: segKind === 'rail' ? 9 : config.cityScale === 'megacity' ? 14.5 : 13,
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
      waypoints: [...outerSeg, ...innerSeg.slice(1), roundPt(cx, cy)],
      source: 'generated',
    });
    if (walls.length > 0) {
      annotations.push({
        id: `gate_pin_${i}`,
        kind: 'pin',
        text: gate.name,
        position: [gate.position[0], gate.position[1]],
        source: 'generated',
      });
    }
  }

  // Secondary staggered radial cross-streets splitting wide sectors
  spokeAngles.sort((a, b) => a - b);
  const sectorAngles = [...spokeAngles];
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
      i + 1 < sectorAngles.length ? sectorAngles[i + 1] : sectorAngles[0] + Math.PI * 2;
    allRayAngles.push(a0);
    const span = a1 - a0;
    const subs = span > 1.3 ? 3 : span > 0.78 ? 2 : span > 0.45 ? 1 : 0;
    for (let s = 1; s <= subs; s += 1) {
      const midA = a0 + (span * s) / (subs + 1);
      allRayAngles.push(midA);
      const farPt: Vec2 = [cx + Math.cos(midA) * 2400, cy + Math.sin(midA) * 2400];
      const hitPlaza = intersectRayWithClosedPolygon(center, farPt, plazaPoly);
      const hitWall = intersectRayWithClosedPolygon(center, farPt, outerPerimeter);
      if (hitPlaza && hitWall) {
        const innerWallPt = roundPt(
          cx + (hitWall.point[0] - cx) * 0.94,
          cy + (hitWall.point[1] - cy) * 0.94,
        );
        streets.push({
          id: `st_${streetSeq++}`,
          kind: s % 2 === 1 ? 'street' : 'alley',
          points: buildCurvedPath(hitPlaza.point, innerWallPt, rng.range(-7, 7), width, height, 1),
          width: s % 2 === 1 ? 7.5 : 5,
        });
      }
    }
  }

  // Build initial concentric band sector drafts, then recursively subdivide into 35–100+ sub-blocks!
  const sortedRays = [...allRayAngles].sort((a, b) => a - b);
  const sampleRingRay = (ring: readonly Vec2[], angle: number, scale: number): Vec2 => {
    const farPt: Vec2 = [cx + Math.cos(angle) * 2400, cy + Math.sin(angle) * 2400];
    const hit = intersectRayWithClosedPolygon(center, farPt, ring);
    if (!hit) return roundPt(cx + Math.cos(angle) * rx * scale, cy + Math.sin(angle) * ry * scale);
    return roundPt(cx + (hit.point[0] - cx) * scale, cy + (hit.point[1] - cy) * scale);
  };

  interface BandSpec {
    innerScale: number;
    outerScale: number;
    usePlazaInner?: boolean;
    ringRole: CityLandmarkRingHint;
    kinds: readonly StreetBlockKind[];
    names: readonly string[];
  }

  const bandSpecs: BandSpec[] =
    config.wallRings === 3
      ? [
          {
            innerScale: 1.08,
            outerScale: 0.31,
            usePlazaInner: true,
            ringRole: 'palace',
            kinds: ['core', 'core', 'park', 'core'],
            names: ['宫城正殿区', '皇室御苑', '内廷仪阁', '禁卫殿署'],
          },
          {
            innerScale: 0.37,
            outerScale: 0.465,
            ringRole: 'inner',
            kinds: ['core', 'commercial', 'residential', 'park'],
            names: ['内城贵族坊', '学宫礼坊', '内城银市', '公卿府邸区'],
          },
          {
            innerScale: 0.495,
            outerScale: 0.615,
            ringRole: 'inner',
            kinds: ['commercial', 'residential', 'core', 'residential'],
            names: ['内环行会坊', '翰林宅邸区', '内城商街', '骑士府邸坊'],
          },
          {
            innerScale: 0.665,
            outerScale: 0.785,
            ringRole: 'outer',
            kinds: ['commercial', 'residential', 'workshop', 'residential'],
            names: ['外郭集市坊', '百工匠作坊', '城南民坊', '酒肆商旅区'],
          },
          {
            innerScale: 0.815,
            outerScale: 0.96,
            ringRole: 'outer',
            kinds: ['residential', 'workshop', 'commercial', 'residential'],
            names: ['西郭坊市', '北郭民居', '东郭车马坊', '南郭烟火巷'],
          },
        ]
      : config.wallRings === 2
        ? [
            {
              innerScale: 1.08,
              outerScale: 0.345,
              usePlazaInner: true,
              ringRole: 'inner',
              kinds: ['core', 'commercial', 'park', 'core'],
              names: ['内城王政区', '御苑花园', '行会核心区', '贵族议事坊'],
            },
            {
              innerScale: 0.375,
              outerScale: 0.495,
              ringRole: 'inner',
              kinds: ['commercial', 'residential', 'core', 'residential'],
              names: ['贵族宅邸坊', '内城商贸区', '学士书院坊', '银钟住宅区'],
            },
            {
              innerScale: 0.56,
              outerScale: 0.735,
              ringRole: 'outer',
              kinds: ['commercial', 'residential', 'workshop', 'residential'],
              names: ['外城商贸坊', '工匠作坊区', '东城民坊', '西城旅商区'],
            },
            {
              innerScale: 0.765,
              outerScale: 0.96,
              ringRole: 'outer',
              kinds: ['residential', 'workshop', 'residential', 'commercial'],
              names: ['南市坊', '北城民居', '外垣匠坊', '西关民居坊'],
            },
          ]
        : [
            {
              innerScale: 1.08,
              outerScale: 0.44,
              usePlazaInner: true,
              ringRole: 'inner',
              kinds: ['core', 'commercial', 'park', 'commercial'],
              names: ['王政核心区', '中央商贸区', '城心绿苑', '行会街区'],
            },
            {
              innerScale: 0.475,
              outerScale: 0.74,
              ringRole: 'outer',
              kinds: ['commercial', 'residential', 'workshop', 'residential'],
              names: ['中环民居坊', '商旅市集区', '匠人街坊', '东市住宅区'],
            },
            {
              innerScale: 0.775,
              outerScale: 0.96,
              ringRole: 'outer',
              kinds: ['residential', 'workshop', 'residential', 'commercial'],
              names: ['外城民坊', '城垣工坊区', '西郭民居', '北城坊市'],
            },
          ];

  const draftZones: SubdividedZoneDraft[] = [
    {
      id: 'blk_plaza_center',
      name: hubName,
      kind: 'plaza',
      ringRole: config.wallRings === 3 ? 'palace' : 'inner',
      polygon: plazaPoly,
    },
  ];
  const alleySeq = { value: 1 };

  for (let bIdx = 0; bIdx < bandSpecs.length; bIdx += 1) {
    const band = bandSpecs[bIdx];
    for (let i = 0; i < sortedRays.length; i += 1) {
      const a0 = sortedRays[i];
      const a1 =
        i + 1 < sortedRays.length ? sortedRays[i + 1] : sortedRays[0] + Math.PI * 2;
      const span = a1 - a0;
      if (span < 0.16) continue;
      const midA = (a0 + a1) * 0.5;
      const padA = Math.min(0.04, span * 0.08);
      const r0 = a0 + padA;
      const r1 = a1 - padA;

      const pInner0 = band.usePlazaInner
        ? sampleRingRay(plazaPoly, r0, band.innerScale)
        : sampleRingRay(outerPerimeter, r0, band.innerScale);
      const pInnerM = band.usePlazaInner
        ? sampleRingRay(plazaPoly, midA, band.innerScale)
        : sampleRingRay(outerPerimeter, midA, band.innerScale);
      const pInner1 = band.usePlazaInner
        ? sampleRingRay(plazaPoly, r1, band.innerScale)
        : sampleRingRay(outerPerimeter, r1, band.innerScale);

      const zonePoly = makeClosedCwPolygon([
        pInner0,
        sampleRingRay(outerPerimeter, r0, band.outerScale),
        sampleRingRay(outerPerimeter, midA, band.outerScale),
        sampleRingRay(outerPerimeter, r1, band.outerScale),
        pInner1,
        pInnerM,
      ]);
      if (zonePoly.length < 4 || polygonArea(zonePoly) < 900) continue;

      const isOuterMarketSquare =
        bIdx === bandSpecs.length - 1 && (i === 1 || i === Math.floor(sortedRays.length * 0.6));
      const kind: StreetBlockKind = isOuterMarketSquare
        ? 'plaza'
        : band.kinds[(i + bIdx) % band.kinds.length];
      const name = isOuterMarketSquare
        ? i === 1
          ? '外城大市集广场'
          : '西市商贸广场'
        : band.names[(i + bIdx) % band.names.length];
      const splitSubs = subdivideBlockRecursively(
        zonePoly,
        `blk_b${bIdx}_s${i}`,
        name,
        kind,
        band.ringRole,
        config.prosperity,
        false,
        streets,
        alleySeq,
        rng,
      );
      draftZones.push(...splitSubs);
    }
  }

  // Bridges over rivers after all alleys & streets are finalized
  for (const wf of waterFeatures) {
    if (wf.centerline) {
      wf.bridges = findBridgesForWater(wf.centerline, streets, config.cityScale === 'megacity' ? 48 : 38);
    }
  }

  // O(1) Spatial Grid packing across all urban sub-blocks
  const constraints = createPackingConstraints(
    width,
    height,
    config.prosperity,
    streets,
    waterFeatures,
    walls,
    config.maxBuildingsTotal,
  );
  const trees: StreetTreeDot[] = [];
  const blocks: StreetBlockZone[] = [];

  for (const draft of draftZones) {
    const bldgs = packPerimeterRowhouses(
      draft.polygon,
      draft.kind,
      draft.ringRole,
      rng,
      constraints,
      draft.kind === 'plaza' ? 1 : 64,
      trees,
    );
    blocks.push({
      id: draft.id,
      name: draft.name,
      kind: draft.kind,
      polygon: draft.polygon,
      buildings: bldgs,
    });
  }

  // Gate Suburbs outside outer gates + Organic Patchwork Farmlands
  const suburbZones = buildGateSuburbs(walls[0], center, width, height, constraints, rng);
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

  populateParkTrees(blocks, trees, constraints.waterCaches, rng);
  const marketStalls = buildMarketStallsForPlazas(blocks, constraints.waterCaches, rng);
  const districtLabels = buildDistrictLabels(blocks, suburbZones, walls, center);
  finalizeAirLaneRoutes(anchors, center, hubId, width, height, routes);

  return {
    streetLayout: {
      settlementKind,
      style: 'walled_city',
      groundTint: '#E9E0CA',
      morphology: 'organic_medieval',
      ...(walls.length > 0 ? { wall: walls[0] } : {}),
      walls,
      waterFeatures,
      streets,
      blocks,
      suburbZones,
      districtLabels,
      marketStalls,
      trees,
    },
    settlements,
    routes,
    annotations,
    urbanBoundaryRing: outerPerimeter,
    plazaRadius,
  };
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
    width: config.cityScale === 'megacity' ? 22 : 18,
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
    width: config.cityScale === 'megacity' ? 17 : 15,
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
      width: segKind === 'rail' ? 9 : 13.5,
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

  // 4) Orderly Chessboard Street Grid (6–8 cols × 5–6 rows)
  const gridCols = config.cityScale === 'megacity' ? 8 : 6;
  const gridRows = config.cityScale === 'megacity' ? 6 : 5;
  const padInX = 20;
  const padInY = 20;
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
    if (Math.abs(x - cx) < 16) continue;
    streets.push({
      id: `st_${streetSeq++}`,
      kind: c === 2 || c === gridCols - 2 ? 'arterial' : 'street',
      points: [roundPt(x, innerTop), roundPt(x, innerBottom)],
      width: c === 2 || c === gridCols - 2 ? 11 : 8,
    });
  }
  // Horizontal chessboard streets
  for (let r = 1; r < gridRows; r += 1) {
    const y = rowYs[r];
    if (Math.abs(y - ewAxisY) < 16) continue;
    streets.push({
      id: `st_${streetSeq++}`,
      kind: r === 2 || r === gridRows - 2 ? 'arterial' : 'street',
      points: [roundPt(innerLeft, y), roundPt(innerRight, y)],
      width: r === 2 || r === gridRows - 2 ? 11 : 8,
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

  let eastIdx = 0;
  let westIdx = 0;

  for (let r = 0; r < gridRows; r += 1) {
    for (let c = 0; c < gridCols; c += 1) {
      const gap = 6.5;
      const x0 = colXs[c] + gap;
      const x1 = colXs[c + 1] - gap;
      const y0 = rowYs[r] + gap;
      const y1 = rowYs[r + 1] - gap;
      if (x1 - x0 < 28 || y1 - y0 < 24) continue;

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
        true,
        streets,
        alleySeq,
        rng,
      );
      draftZones.push(...splitSubs);
    }
  }

  for (const wf of waterFeatures) {
    if (wf.centerline) {
      wf.bridges = findBridgesForWater(wf.centerline, streets, 42);
    }
  }

  const constraints = createPackingConstraints(
    width,
    height,
    config.prosperity,
    streets,
    waterFeatures,
    walls,
    config.maxBuildingsTotal,
  );
  const blocks: StreetBlockZone[] = [];

  for (const draft of draftZones) {
    const bldgs = packPerimeterRowhouses(
      draft.polygon,
      draft.kind,
      draft.ringRole,
      rng,
      constraints,
      draft.kind === 'plaza' ? 1 : 46,
      trees,
    );
    blocks.push({
      id: draft.id,
      name: draft.name,
      kind: draft.kind,
      polygon: draft.polygon,
      buildings: bldgs,
    });
  }

  // Avenue trees flanking the Grand Imperial Ceremonial Avenue & E-W Grand Boulevard!
  addAvenueTreesAlongPolyline(
    imperialAxisPts,
    15,
    30,
    trees,
    constraints.waterCaches,
    walls,
    width,
    height,
  );
  addAvenueTreesAlongPolyline(
    ewGrandPts,
    13,
    38,
    trees,
    constraints.waterCaches,
    walls,
    width,
    height,
  );

  const suburbZones = buildGateSuburbs(walls[0], center, width, height, constraints, rng);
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

  populateParkTrees(blocks, trees, constraints.waterCaches, rng);
  const marketStalls = buildMarketStallsForPlazas(blocks, constraints.waterCaches, rng);
  const districtLabels = buildDistrictLabels(blocks, suburbZones, walls, center);
  finalizeAirLaneRoutes(anchors, center, hubId, width, height, routes);

  return {
    streetLayout: {
      settlementKind,
      style: 'walled_city',
      groundTint: '#ECE4CE',
      morphology: 'imperial_grid',
      ...(walls.length > 0 ? { wall: walls[0] } : {}),
      walls,
      waterFeatures,
      streets,
      blocks,
      suburbZones,
      districtLabels,
      marketStalls,
      trees,
    },
    settlements,
    routes,
    annotations,
    urbanBoundaryRing: outerPerimeter,
    plazaRadius: 72,
  };
}

/**
 * MORPHOLOGY 3: `river_metropolis`
 * Wide sinuous river cutting directly through the urban core (splitting cleanly around a
 * central Royal River Island when `waterFeatureMode === 'river_island'`), twin stone
 * embankment riverside boulevards lined with trees, 3–6 wide stone arch bridges, riverside
 * quays/piers, multi-ring walls, and dense North/South bank wards.
 */
function buildRiverMetropolisLayout(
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
  const rx = width * config.rxRatio;
  const ry = height * config.ryRatio;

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

  // Wide river straight through the urban core (or river_island!)
  const riverConfig: ResolvedCityConfig = {
    ...config,
    waterFeatureMode:
      config.waterFeatureMode === 'river_island' ? 'river_island' : 'through_river',
  };
  const riverRes = buildThroughRiverFeatures(width, height, center, anchors, riverConfig, rng, true);
  const waterFeatures = riverRes.waterFeatures;
  const riverAngle = riverRes.riverAngle;
  const islandPoly = riverRes.islandPoly;
  const waterPolys = waterFeatures.map((wf) => wf.polygon);

  // Add 3–4 riverside wooden cargo piers along the main riverbanks
  if (waterFeatures[0]?.centerline && waterFeatures[0].centerline.length >= 4) {
    const cl = waterFeatures[0].centerline;
    const hw = riverConfig.waterFeatureMode === 'river_island' ? 21 : 34;
    for (const frac of [0.34, 0.64]) {
      const sample = samplePolylineMidpointAndTangent(cl, frac);
      if (!sample) continue;
      const nx = -Math.sin(sample.angle);
      const ny = Math.cos(sample.angle);
      const bankPt = roundPt(sample.point[0] + nx * (hw + 2), sample.point[1] + ny * (hw + 2));
      addRiversidePiersToWater(
        waterFeatures[0],
        bankPt,
        Math.atan2(-ny, -nx),
        2,
      );
    }
  }

  // River-elongated organic perimeter (kept strictly within megacity 75%–86% span)
  const outerPerimeter = buildOrganicMedievalPerimeter(
    cx,
    cy,
    rx,
    ry * 0.96,
    approaches,
    riverAngle,
    width,
    height,
    rng,
  );
  const wallResult = buildMultiRingWalls(
    outerPerimeter,
    center,
    center,
    approaches,
    config,
    width,
    height,
    waterPolys,
  );
  const { walls, outerGateEntries } = wallResult;

  const streets: StreetSegment[] = [];
  const routes: RouteEntity[] = [];
  const settlements: SettlementEntity[] = [];
  const annotations: AnnotationEntity[] = [];
  const trees: StreetTreeDot[] = [];
  let streetSeq = 1;

  const hubId = 'street_hub_center';
  const hubPos: Vec2 = islandPoly
    ? roundPt(cx, cy)
    : roundPt(cx - Math.sin(riverAngle) * 78, cy + Math.cos(riverAngle) * 78);
  const hubName = islandPoly ? `${title}河心圣岛` : `${title}大河商都广场`;
  settlements.push({
    id: hubId,
    name: hubName,
    kind: settlementKind,
    status: 'thriving',
    position: hubPos,
    realmId: null,
    importance: 5,
    source: 'generated',
  });

  // 1) Twin Stone Embankment Riverside Boulevards along BOTH banks of the river!
  const embOffset = riverConfig.waterFeatureMode === 'river_island' ? 32 : 48;
  for (const wf of waterFeatures) {
    if (!wf.centerline || wf.centerline.length < 3) continue;
    for (const side of [-1, 1] as const) {
      const embPts: Vec2[] = [];
      for (let i = 1; i < wf.centerline.length - 1; i += 1) {
        const prev = wf.centerline[i - 1];
        const next = wf.centerline[i + 1];
        const dx = next[0] - prev[0];
        const dy = next[1] - prev[1];
        const len = Math.hypot(dx, dy) || 1;
        const nx = -dy / len;
        const ny = dx / len;
        const pt = roundPt(
          wf.centerline[i][0] + nx * side * embOffset,
          wf.centerline[i][1] + ny * side * embOffset,
        );
        if (
          pointInPolygon(pt, outerPerimeter) &&
          !waterPolys.some((wp) => pointInPolygon(pt, wp))
        ) {
          embPts.push(pt);
        }
      }
      if (embPts.length >= 2) {
        streets.push({
          id: `st_${streetSeq++}`,
          kind: 'arterial',
          points: embPts,
          width: 11.5,
        });
        addAvenueTreesAlongPolyline(
          embPts,
          9,
          44,
          trees,
          waterFeatures.map((w) => buildPolygonCache(w.polygon)),
          walls,
          width,
          height,
        );
      }
    }
  }

  // 2) 4–6 Prominent Cross-River Bridge Arterials spanning cleanly across the river!
  const tx = Math.cos(riverAngle);
  const ty = Math.sin(riverAngle);
  const nx = -ty;
  const ny = tx;
  const bridgeFracs = config.cityScale === 'megacity' ? [-0.62, -0.32, 0, 0.32, 0.62] : [-0.52, -0.18, 0.18, 0.52];
  for (let b = 0; b < bridgeFracs.length; b += 1) {
    const along = bridgeFracs[b] * rx * 0.85;
    const basePt: Vec2 = [cx + tx * along, cy + ty * along];
    const hitN = intersectRayWithClosedPolygon(
      basePt,
      [basePt[0] - nx * 2000, basePt[1] - ny * 2000],
      outerPerimeter,
    );
    const hitS = intersectRayWithClosedPolygon(
      basePt,
      [basePt[0] + nx * 2000, basePt[1] + ny * 2000],
      outerPerimeter,
    );
    if (hitN && hitS) {
      const pA = roundPt(
        basePt[0] + (hitN.point[0] - basePt[0]) * 0.93,
        basePt[1] + (hitN.point[1] - basePt[1]) * 0.93,
      );
      const pB = roundPt(
        basePt[0] + (hitS.point[0] - basePt[0]) * 0.93,
        basePt[1] + (hitS.point[1] - basePt[1]) * 0.93,
      );
      streets.push({
        id: `st_${streetSeq++}`,
        kind: b === Math.floor(bridgeFracs.length / 2) ? 'arterial' : 'street',
        points: buildCurvedPath(pA, pB, rng.range(-10, 10), width, height, 1),
        width: b === Math.floor(bridgeFracs.length / 2) ? 14 : 10,
      });
    }
  }

  // 3) Connect external approaches -> gates -> urban ring
  const ringRoad = shrinkPolygon(outerPerimeter, 0.72, center);
  streets.push({
    id: `st_${streetSeq++}`,
    kind: 'street',
    points: ringRoad,
    width: 10,
  });

  const gateList =
    outerGateEntries.length > 0
      ? outerGateEntries
      : approaches.map((ap, i) => {
          const hit = intersectRayWithClosedPolygon(center, ap.position, outerPerimeter);
          return {
            approach: ap,
            gate: {
              id: `open_river_${i}`,
              name: ap.label,
              position: hit ? hit.point : ap.position,
              angle: 0,
              kind: 'gate' as const,
            },
          };
        });

  for (let i = 0; i < gateList.length; i += 1) {
    const { approach, gate } = gateList[i];
    const outerSeg = buildCurvedPath(approach.position, gate.position, rng.range(-14, 14), width, height, 2);
    const innerSeg = buildCurvedPath(gate.position, hubPos, rng.range(-14, 14), width, height, 2);
    const segKind: StreetSegment['kind'] = approach.kind === 'railway' ? 'rail' : 'arterial';
    streets.push({
      id: `st_${streetSeq++}`,
      kind: segKind,
      points: [...outerSeg, ...innerSeg.slice(1)],
      width: segKind === 'rail' ? 9 : 13.5,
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
      waypoints: [...outerSeg, ...innerSeg.slice(1)],
      source: 'generated',
    });
    if (walls.length > 0) {
      annotations.push({
        id: `gate_pin_${i}`,
        kind: 'pin',
        text: gate.name,
        position: [gate.position[0], gate.position[1]],
        source: 'generated',
      });
    }
  }

  // 4) Build River-Bank Urban Blocks + Optional Royal River Island Blocks
  const draftZones: SubdividedZoneDraft[] = [];
  const alleySeq = { value: 1 };

  if (islandPoly && islandPoly.length >= 4) {
    draftZones.push({
      id: 'blk_royal_island_plaza',
      name: '河心圣岛广场',
      kind: 'plaza',
      ringRole: 'palace',
      polygon: shrinkPolygon(islandPoly, 0.42, center),
    });
    draftZones.push({
      id: 'blk_royal_island_core',
      name: '河心王岛区',
      kind: 'core',
      ringRole: config.wallRings === 3 ? 'palace' : 'inner',
      polygon: shrinkPolygon(islandPoly, 0.9, center),
    });
  } else {
    const plazaPoly = makeClosedCwPolygon([
      [hubPos[0] - 58, hubPos[1] - 44],
      [hubPos[0] + 58, hubPos[1] - 44],
      [hubPos[0] + 58, hubPos[1] + 44],
      [hubPos[0] - 58, hubPos[1] + 44],
    ]);
    draftZones.push({
      id: 'blk_river_plaza',
      name: hubName,
      kind: 'plaza',
      ringRole: 'inner',
      polygon: plazaPoly,
    });
  }

  // Partition North Bank & South Bank along bridge cross-sections
  const bankOffsets =
    riverConfig.waterFeatureMode === 'river_island'
      ? [
          { side: -1, near: 122, far: ry * 0.93, names: ['北岸贵族坊', '北岸学院区', '北桥商街', '北岸御苑'] },
          { side: 1, near: 122, far: ry * 0.93, names: ['南岸大商市', '南岸货栈区', '南岸工坊坊', '南岸民居坊'] },
        ]
      : [
          { side: -1, near: 54, far: ry * 0.93, names: ['北岸王政区', '北岸贵族坊', '北岸书院区', '北岸河景苑'] },
          { side: 1, near: 54, far: ry * 0.93, names: ['南岸商埠区', '南岸货栈坊', '南岸工匠区', '南岸民居坊'] },
        ];

  const stripEdges = [-0.88, -0.58, -0.28, 0.02, 0.32, 0.62, 0.88];
  for (const bank of bankOffsets) {
    for (let s = 0; s < stripEdges.length - 1; s += 1) {
      const a0 = stripEdges[s] * rx * 0.9;
      const a1 = stripEdges[s + 1] * rx * 0.9;
      const midAlong = (a0 + a1) * 0.5;
      const midDist = (bank.near + bank.far) * 0.5;
      const sampleCenter: Vec2 = [
        cx + tx * midAlong + nx * bank.side * midDist,
        cy + ty * midAlong + ny * bank.side * midDist,
      ];
      if (!pointInPolygon(sampleCenter, outerPerimeter)) continue;

      // Clip outer corner distance cleanly to outerPerimeter
      const clampAlongNormal = (alongPos: number, targetDist: number): Vec2 => {
        const originPt: Vec2 = [cx + tx * alongPos, cy + ty * alongPos];
        const hit = intersectRayWithClosedPolygon(
          originPt,
          [originPt[0] + nx * bank.side * 2000, originPt[1] + ny * bank.side * 2000],
          outerPerimeter,
        );
        const maxD = hit ? dist(originPt, hit.point) * 0.93 : targetDist;
        const d = Math.min(targetDist, maxD);
        return roundPt(originPt[0] + nx * bank.side * d, originPt[1] + ny * bank.side * d);
      };

      // Split into 3 street-aligned depth bands (waterfront / mid-ward / outer-ward)
      const spanD = bank.far - bank.near;
      const dMid1 = bank.near + spanD * 0.34;
      const dMid2 = bank.near + spanD * 0.68;
      const bandRanges: Array<[number, number, StreetBlockKind]> = [
        [
          bank.near,
          dMid1 - 3,
          bank.side === 1 && s === 2
            ? 'plaza'
            : bank.side === 1
              ? s % 3 === 1
                ? 'dock'
                : 'commercial'
              : s === 2 || s === 3
                ? 'core'
                : 'commercial',
        ],
        [
          dMid1 + 3,
          dMid2 - 3,
          bank.side === 1 ? 'commercial' : 'residential',
        ],
        [
          dMid2 + 3,
          bank.far,
          bank.side === 1 ? (s % 3 === 0 ? 'workshop' : 'residential') : s === 0 ? 'park' : 'residential',
        ],
      ];

      for (let br = 0; br < bandRanges.length; br += 1) {
        const [d0, d1, kind] = bandRanges[br];
        if (d1 - d0 < 24) continue;
        const poly = makeClosedCwPolygon([
          clampAlongNormal(a0 + 3.5, d0),
          clampAlongNormal(a1 - 3.5, d0),
          clampAlongNormal(a1 - 3.5, d1),
          clampAlongNormal(a0 + 3.5, d1),
        ]);
        if (poly.length < 4 || polygonArea(poly) < 1100) continue;
        const pCent = polygonCentroid(stripClosingDuplicate(poly));
        const ringRole = resolveRingRoleForPoint(pCent, walls) ?? 'outer';
        const name = kind === 'plaza' ? '南岸大市集广场' : bank.names[(s + br) % bank.names.length];
        draftZones.push(
          ...subdivideBlockRecursively(
            poly,
            `blk_riv_${bank.side > 0 ? 's' : 'n'}_${s}_${br}`,
            name,
            kind,
            ringRole,
            config.prosperity,
            false,
            streets,
            alleySeq,
            rng,
          ),
        );
      }
    }
  }

  // Prominent stone arch bridges over ALL river branches
  for (const wf of waterFeatures) {
    if (wf.centerline) {
      wf.bridges = findBridgesForWater(wf.centerline, streets, 56, 36);
    }
  }

  const constraints = createPackingConstraints(
    width,
    height,
    config.prosperity,
    streets,
    waterFeatures,
    walls,
    config.maxBuildingsTotal,
  );
  const blocks: StreetBlockZone[] = [];
  for (const draft of draftZones) {
    const bldgs = packPerimeterRowhouses(
      draft.polygon,
      draft.kind,
      draft.ringRole,
      rng,
      constraints,
      draft.kind === 'plaza' ? 1 : 44,
      trees,
    );
    blocks.push({
      id: draft.id,
      name: draft.name,
      kind: draft.kind,
      polygon: draft.polygon,
      buildings: bldgs,
    });
  }

  const suburbZones = buildGateSuburbs(walls[0], center, width, height, constraints, rng);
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

  populateParkTrees(blocks, trees, constraints.waterCaches, rng);
  const marketStalls = buildMarketStallsForPlazas(blocks, constraints.waterCaches, rng);
  const districtLabels = buildDistrictLabels(blocks, suburbZones, walls, center);
  finalizeAirLaneRoutes(anchors, center, hubId, width, height, routes);

  return {
    streetLayout: {
      settlementKind,
      style: 'walled_city',
      groundTint: '#E6DFCA',
      morphology: 'river_metropolis',
      ...(walls.length > 0 ? { wall: walls[0] } : {}),
      walls,
      waterFeatures,
      streets,
      blocks,
      suburbZones,
      districtLabels,
      marketStalls,
      trees,
    },
    settlements,
    routes,
    annotations,
    urbanBoundaryRing: outerPerimeter,
    plazaRadius: 68,
  };
}

/**
 * MORPHOLOGY 4: `crescent_harbor`
 * 35%–45% of canvas is a sweeping curved crescent bay harbor water polygon, stone seawall /
 * breakwater horns, 4–7 projecting wooden piers, dockside warehouses hugging the crescent quay,
 * amphitheater fan of commercial/residential districts inland, and optional landward walls.
 * Preserves 100% Phase 5 `port` compatibility (`wall === undefined` when `wallRings === 0`,
 * seaEdge orientation matching `sea_lane` anchors!).
 */
function buildCrescentHarborLayout(
  settlementKind: SettlementKind,
  title: string,
  width: number,
  height: number,
  anchors: readonly BoundaryAnchor[],
  config: ResolvedCityConfig,
  rng: Prng,
): BuiltCityLayoutResult {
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

  // Dramatic concave crescent bay occupying ~38%–43% of canvas!
  // Deepest concave water bay in the middle (u ~ 0.5 -> v ~ 0.45), embracing headlands at u=0 / u=1 (v ~ 0.25)
  const shoreProfile = (u: number): number => {
    const crescent = Math.sin(Math.PI * u);
    const bayIndent = Math.pow(crescent, 1.35) * 0.2;
    const ripple = Math.sin(u * Math.PI * 4 + 0.5) * 0.01;
    return 0.24 + bayIndent + ripple;
  };

  const harborRing: Vec2[] = [uvToWorld(0, 0), uvToWorld(1, 0)];
  const shoreSamples = 28;
  for (let i = shoreSamples; i >= 0; i -= 1) {
    const u = i / shoreSamples;
    harborRing.push(uvToWorld(u, shoreProfile(u)));
  }
  const harborPoly = makeClosedCwPolygon(harborRing);

  // 5–7 projecting wooden piers + sheltering breakwater jetty horns
  const pierCount = config.prosperity === 'metropolis' ? 7 : 5;
  const piers: Vec2[][] = [];
  const pierTips: Vec2[] = [];

  // Two sheltering stone breakwater arms curving from left & right headlands into bay mouth
  const leftBreakwater = makeClosedCwPolygon([
    uvToWorld(0.06, shoreProfile(0.06) + 0.01),
    uvToWorld(0.1, shoreProfile(0.1) + 0.01),
    uvToWorld(0.24, 0.19),
    uvToWorld(0.22, 0.165),
  ]);
  const rightBreakwater = makeClosedCwPolygon([
    uvToWorld(0.9, shoreProfile(0.9) + 0.01),
    uvToWorld(0.94, shoreProfile(0.94) + 0.01),
    uvToWorld(0.78, 0.165),
    uvToWorld(0.76, 0.19),
  ]);
  piers.push(leftBreakwater, rightBreakwater);

  for (let i = 0; i < pierCount; i += 1) {
    const u = 0.16 + ((i + 0.5) / pierCount) * 0.68;
    const vBase = shoreProfile(u) + 0.008;
    const pierLen = rng.range(0.13, 0.18);
    const vTip = Math.max(0.1, vBase - pierLen);
    const halfU = 0.0095;
    const pierPoly = makeClosedCwPolygon([
      uvToWorld(u - halfU, vBase),
      uvToWorld(u + halfU, vBase),
      uvToWorld(u + halfU * 0.82, vTip),
      uvToWorld(u - halfU * 0.82, vTip),
    ]);
    piers.push(pierPoly);
    pierTips.push(uvToWorld(u, vTip));
  }

  const waterFeatures: StreetWaterFeature[] = [
    {
      id: 'water_crescent_harbor',
      kind: 'harbor',
      polygon: harborPoly,
      piers,
    },
  ];

  // Build crescent urban boundary ring hugging the bay shoreline & fanning inland
  const landSpanU = config.cityScale === 'megacity' ? 0.46 : 0.42;
  const landMaxV = config.cityScale === 'megacity' ? 0.94 : 0.89;
  const crescentBoundaryPts: Vec2[] = [];
  // Waterfront arc (left -> right)
  for (let i = 0; i <= 14; i += 1) {
    const u = 0.5 - landSpanU + (i / 14) * (landSpanU * 2);
    crescentBoundaryPts.push(uvToWorld(u, shoreProfile(u) + 0.018));
  }
  // Inland sweeping amphitheater arc (right -> left)
  for (let i = 0; i <= 16; i += 1) {
    const t = i / 16;
    const u = 0.5 + landSpanU * Math.cos(t * Math.PI);
    const vBase = shoreProfile(u) + 0.03;
    const vArch = vBase + Math.sin(t * Math.PI) * (landMaxV - vBase) + (1 - Math.sin(t * Math.PI)) * 0.16;
    crescentBoundaryPts.push(uvToWorld(u, clamp(vArch, vBase + 0.08, 0.95)));
  }
  const urbanBoundaryRing = makeClosedCwPolygon(crescentBoundaryPts);
  const cityCenter = polygonCentroid(stripClosingDuplicate(urbanBoundaryRing));

  // Optional landward harbor fortifications when `wallRings >= 1` (0 for Phase 5 default port!)
  const landApproaches = collectOverlandApproaches(anchors, 3, width, height, rng, seaEdge);
  const walls: StreetWallRing[] = [];
  const outerGateEntries: Array<{ approach: ApproachSpec; gate: StreetWallGate }> = [];

  if (config.wallRings >= 1) {
    const wallRes = buildMultiRingWalls(
      urbanBoundaryRing,
      cityCenter,
      uvToWorld(0.5, 0.68),
      landApproaches,
      config,
      width,
      height,
      [harborPoly],
    );
    walls.push(...wallRes.walls);
    outerGateEntries.push(...wallRes.outerGateEntries);
    // Add 2 harbor water gates opening onto the crescent quay
    if (walls[0]) {
      for (const [idx, uGate] of [
        [0, 0.34],
        [1, 0.66],
      ] as const) {
        const gPos = uvToWorld(uGate, shoreProfile(uGate) + 0.02);
        walls[0].gates.push({
          id: `gate_harbor_${idx}`,
          name: idx === 0 ? '西港水门' : '东港水门',
          position: gPos,
          angle: Math.atan2(uvToWorld(uGate, 0.1)[1] - gPos[1], uvToWorld(uGate, 0.1)[0] - gPos[0]),
          kind: 'harbor_gate',
        });
      }
    }
  }

  const streets: StreetSegment[] = [];
  const routes: RouteEntity[] = [];
  const settlements: SettlementEntity[] = [];
  const annotations: AnnotationEntity[] = [];
  const trees: StreetTreeDot[] = [];
  let streetSeq = 1;

  const plazaCenter = uvToWorld(0.5, shoreProfile(0.5) + 0.1);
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

  // 1) Crescent Waterfront Quay Promenade + 2 concentric inland amphitheater boulevards!
  const quayPts: Vec2[] = [];
  for (let i = 0; i <= 20; i += 1) {
    const u = 0.06 + (i / 20) * 0.88;
    quayPts.push(uvToWorld(u, shoreProfile(u) + 0.052));
  }
  streets.push({
    id: `st_${streetSeq++}`,
    kind: 'arterial',
    points: quayPts,
    width: 14,
  });

  const inlandArc1: Vec2[] = [];
  const inlandArc2: Vec2[] = [];
  for (let i = 0; i <= 18; i += 1) {
    const u = 0.1 + (i / 18) * 0.8;
    const baseV = shoreProfile(u);
    const arch = Math.sin(Math.PI * u);
    inlandArc1.push(uvToWorld(u, clamp(baseV + 0.17 + arch * 0.05, 0.42, 0.78)));
    inlandArc2.push(uvToWorld(u, clamp(baseV + 0.31 + arch * 0.09, 0.56, 0.9)));
  }
  streets.push({
    id: `st_${streetSeq++}`,
    kind: 'street',
    points: inlandArc1,
    width: 10,
  });
  streets.push({
    id: `st_${streetSeq++}`,
    kind: 'street',
    points: inlandArc2,
    width: 8.5,
  });

  // 2) Fanning radial avenues radiating inland from crescent waterfront
  const radialUs = [0.16, 0.28, 0.39, 0.5, 0.61, 0.72, 0.84];
  for (const u of radialUs) {
    const pStart = uvToWorld(u, shoreProfile(u) + 0.052);
    const fanOutU = clamp(0.5 + (u - 0.5) * 1.18, 0.06, 0.94);
    const pEnd = uvToWorld(fanOutU, clamp(shoreProfile(u) + 0.44 + Math.sin(Math.PI * u) * 0.08, 0.7, 0.94));
    streets.push({
      id: `st_${streetSeq++}`,
      kind: u === 0.5 ? 'arterial' : 'street',
      points: buildCurvedPath(pStart, pEnd, rng.range(-8, 8), width, height, 1),
      width: u === 0.5 ? 13 : 8,
    });
  }

  // 3) Connect landward approaches into Harbor Square
  for (let i = 0; i < landApproaches.length; i += 1) {
    const app = landApproaches[i];
    const pts = buildCurvedPath(app.position, plazaCenter, rng.range(-18, 18), width, height, 2);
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

  // 4) Connect sea_lane anchors directly to nearest projecting pier tips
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
      waypoints: buildCurvedPath(sa.position, nearestTip, rng.range(-14, 14), width, height, 1),
      source: 'generated',
    });
  }

  for (let i = 0; i < pierTips.length; i += 1) {
    annotations.push({
      id: `pier_ann_${i}`,
      kind: 'pin',
      text: `${i + 1}号栈桥码头`,
      position: pierTips[i],
      source: 'generated',
    });
  }

  // 5) Build Curved Amphitheater Districts: Dockside Warehouses -> Commercial -> Inland Residential/Citadel!
  const draftZones: SubdividedZoneDraft[] = [];
  const alleySeq = { value: 1 };

  const plazaPoly = makeClosedCwPolygon([
    uvToWorld(0.43, shoreProfile(0.43) + 0.065),
    uvToWorld(0.57, shoreProfile(0.57) + 0.065),
    uvToWorld(0.57, shoreProfile(0.57) + 0.165),
    uvToWorld(0.43, shoreProfile(0.43) + 0.165),
  ]);
  draftZones.push({
    id: 'blk_port_plaza',
    name: `${title}海港广场`,
    kind: 'plaza',
    ringRole: 'outer',
    polygon: plazaPoly,
  });

  const uBands: Array<[number, number]> = [
    [0.06, 0.155],
    [0.165, 0.275],
    [0.285, 0.385],
    [0.395, 0.435],
    [0.565, 0.605],
    [0.615, 0.715],
    [0.725, 0.835],
    [0.845, 0.94],
  ];
  const waterfrontNames = ['造船工坊区', '西港货栈区', '西岸海贸坊', '西港税关区', '东港税关区', '东岸海贸坊', '东港仓储区', '渔市码头区'];
  const midNames = ['西坡民居坊', '港务商街', '老酒馆街区', '帆影市集坊', '海商行会坊', '海风旅商区', '丝绸商馆区', '东坡工坊区'];
  const highNames = ['西丘住宅区', '西塔民居坊', '灯塔高台区', '总督府西苑', '观海御苑', '东丘宅邸区', '海风民坊', '北坡民居坊'];

  for (let i = 0; i < uBands.length; i += 1) {
    const [u0, u1] = uBands[i];
    const vShore0 = shoreProfile(u0) + 0.065;
    const vShore1 = shoreProfile(u1) + 0.065;
    const vMid0 = clamp(vShore0 + 0.135, 0.44, 0.72);
    const vMid1 = clamp(vShore1 + 0.135, 0.44, 0.72);
    const vHigh0 = clamp(vMid0 + 0.14, 0.59, 0.84);
    const vHigh1 = clamp(vMid1 + 0.14, 0.59, 0.84);
    const vTop0 = clamp(vHigh0 + 0.135, 0.74, 0.94);
    const vTop1 = clamp(vHigh1 + 0.135, 0.74, 0.94);

    // Band 1: Dockside warehouses hugging the crescent waterfront
    const dockKind: StreetBlockKind = i === 0 ? 'workshop' : i === uBands.length - 1 ? 'commercial' : 'dock';
    const dockPoly = makeClosedCwPolygon([
      uvToWorld(u0, vShore0),
      uvToWorld(u1, vShore1),
      uvToWorld(u1, vMid1 - 0.012),
      uvToWorld(u0, vMid0 - 0.012),
    ]);
    draftZones.push(
      ...subdivideBlockRecursively(
        dockPoly,
        `blk_port_dock_${i}`,
        waterfrontNames[i % waterfrontNames.length],
        dockKind,
        'outer',
        config.prosperity,
        false,
        streets,
        alleySeq,
        rng,
      ),
    );

    // Band 2: Inland merchant & tavern quarters
    const midKind: StreetBlockKind = i === 0 || i === uBands.length - 1 ? 'residential' : 'commercial';
    const midPoly = makeClosedCwPolygon([
      uvToWorld(u0, vMid0 + 0.012),
      uvToWorld(u1, vMid1 + 0.012),
      uvToWorld(u1, vHigh1 - 0.012),
      uvToWorld(u0, vHigh0 - 0.012),
    ]);
    draftZones.push(
      ...subdivideBlockRecursively(
        midPoly,
        `blk_port_mid_${i}`,
        midNames[i % midNames.length],
        midKind,
        'outer',
        config.prosperity,
        false,
        streets,
        alleySeq,
        rng,
      ),
    );

    // Band 3: Hillside residential & acropolis core
    const highKind: StreetBlockKind =
      i === 3 ? 'core' : i === 4 ? 'park' : 'residential';
    const highPoly = makeClosedCwPolygon([
      uvToWorld(u0, vHigh0 + 0.012),
      uvToWorld(u1, vHigh1 + 0.012),
      uvToWorld(u1, vTop1),
      uvToWorld(u0, vTop0),
    ]);
    draftZones.push(
      ...subdivideBlockRecursively(
        highPoly,
        `blk_port_high_${i}`,
        highNames[i % highNames.length],
        highKind,
        highKind === 'core' ? 'inner' : 'outer',
        config.prosperity,
        false,
        streets,
        alleySeq,
        rng,
      ),
    );
  }

  // Also add central hillside acropolis block directly behind Harbor Plaza
  const centerHillPoly = makeClosedCwPolygon([
    uvToWorld(0.43, shoreProfile(0.5) + 0.185),
    uvToWorld(0.57, shoreProfile(0.5) + 0.185),
    uvToWorld(0.57, 0.88),
    uvToWorld(0.43, 0.88),
  ]);
  draftZones.push(
    ...subdivideBlockRecursively(
      centerHillPoly,
      'blk_port_citadel',
      '观海高台核心区',
      'core',
      'inner',
      config.prosperity,
      false,
      streets,
      alleySeq,
      rng,
    ),
  );

  const constraints = createPackingConstraints(
    width,
    height,
    config.prosperity,
    streets,
    waterFeatures,
    walls,
    config.maxBuildingsTotal,
  );
  // Allow port districts to pack cleanly even when wallRings === 0
  constraints.mustStayInsideOuterWall = walls.length > 0;

  const blocks: StreetBlockZone[] = [];
  for (const draft of draftZones) {
    const bldgs = packPerimeterRowhouses(
      draft.polygon,
      draft.kind,
      draft.ringRole,
      rng,
      constraints,
      draft.kind === 'plaza' ? 1 : 64,
      trees,
    );
    blocks.push({
      id: draft.id,
      name: draft.name,
      kind: draft.kind,
      polygon: draft.polygon,
      buildings: bldgs,
    });
  }

  addAvenueTreesAlongPolyline(
    quayPts,
    11,
    54,
    trees,
    constraints.waterCaches,
    walls,
    width,
    height,
  );
  const suburbZones = buildGateSuburbs(walls[0], cityCenter, width, height, constraints, rng);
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

  populateParkTrees(blocks, trees, constraints.waterCaches, rng);
  const marketStalls = buildMarketStallsForPlazas(blocks, constraints.waterCaches, rng);
  const districtLabels = buildDistrictLabels(blocks, suburbZones, walls, cityCenter);
  finalizeAirLaneRoutes(anchors, plazaCenter, hubId, width, height, routes);

  return {
    streetLayout: {
      settlementKind,
      style: 'port_city',
      groundTint: '#E5DEC9',
      morphology: 'crescent_harbor',
      ...(walls.length > 0 ? { wall: walls[0] } : {}),
      walls,
      waterFeatures,
      streets,
      blocks,
      suburbZones,
      districtLabels,
      marketStalls,
      trees,
    },
    settlements,
    routes,
    annotations,
    urbanBoundaryRing,
    plazaRadius: 62,
  };
}

/**
 * MORPHOLOGY 5: `canal_venice`
 * Sweeping S-curved Grand Canal (splitting cleanly around a central River Island when
 * `waterFeatureMode === 'river_island'`) + 5–6 intersecting branch canals carving the city
 * into 10–18 distinct canal-ringed urban islands, dense stone arch bridges (12–28+),
 * waterside merchant streets, canal quays, lively `campo` squares & dense island rowhouses.
 */
function buildCanalVeniceLayout(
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
  const rx = width * config.rxRatio;
  const ry = height * config.ryRatio;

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

  // 1) Grand Canal (with central River Island when waterFeatureMode === 'river_island')
  const waterFeatures: StreetWaterFeature[] = [];
  let islandPoly: Vec2[] | undefined;

  if (config.waterFeatureMode === 'river_island') {
    const res = buildThroughRiverFeatures(width, height, center, anchors, config, rng, true);
    for (const wf of res.waterFeatures) {
      waterFeatures.push({ ...wf, kind: 'canal' });
    }
    islandPoly = res.islandPoly;
  } else {
    // Classic S-curved Grand Canal sweeping West -> Center -> East
    const grandRaw: Vec2[] = [
      [0, height * 0.64],
      [width * 0.24, height * 0.44],
      [cx, cy + height * 0.04],
      [width * 0.76, height * 0.62],
      [width, height * 0.42],
    ];
    const grandCl = chaikinSmoothOpen(grandRaw, 2, width, height).map((p) => roundPt(p[0], p[1]));
    const grandPoly = buildRibbonPolygon(grandCl, 23, width, height);
    waterFeatures.push({
      id: 'water_grand_canal',
      kind: 'canal',
      polygon: grandPoly,
      centerline: grandCl,
      bridges: [],
    });
  }

  // 2) Intersecting Branch Canals carving distinct Venetian urban islands!
  const vCanalXs = [cx - rx * 0.54, cx - rx * 0.16, cx + rx * 0.2, cx + rx * 0.56];
  const hCanalYs = [cy - ry * 0.48, cy + ry * 0.46];

  for (let i = 0; i < vCanalXs.length; i += 1) {
    const x = vCanalXs[i];
    // Avoid slicing straight through central river island when present
    if (islandPoly && Math.abs(x - cx) < width * 0.1) continue;
    const cl = chaikinSmoothOpen(
      [
        [x + rng.range(-18, 18), 0],
        [x + rng.range(-14, 14), height * 0.35],
        [x + rng.range(-14, 14), height * 0.68],
        [x + rng.range(-18, 18), height],
      ],
      2,
      width,
      height,
    ).map((p) => roundPt(p[0], p[1]));
    const poly = buildRibbonPolygon(cl, 11.5, width, height);
    if (poly.length >= 4) {
      waterFeatures.push({
        id: `water_branch_canal_v_${i}`,
        kind: 'canal',
        polygon: poly,
        centerline: cl,
        bridges: [],
      });
    }
  }

  for (let i = 0; i < hCanalYs.length; i += 1) {
    const y = hCanalYs[i];
    const cl = chaikinSmoothOpen(
      [
        [0, y + rng.range(-16, 16)],
        [width * 0.34, y + rng.range(-12, 12)],
        [width * 0.68, y + rng.range(-12, 12)],
        [width, y + rng.range(-16, 16)],
      ],
      2,
      width,
      height,
    ).map((p) => roundPt(p[0], p[1]));
    const poly = buildRibbonPolygon(cl, 10.5, width, height);
    if (poly.length >= 4) {
      waterFeatures.push({
        id: `water_branch_canal_h_${i}`,
        kind: 'canal',
        polygon: poly,
        centerline: cl,
        bridges: [],
      });
    }
  }

  // Add wooden gondola/merchant quays along the Grand Canal
  if (waterFeatures[0]?.centerline && waterFeatures[0].centerline.length >= 4) {
    for (const frac of [0.32, 0.56, 0.72]) {
      const sample = samplePolylineMidpointAndTangent(waterFeatures[0].centerline, frac);
      if (!sample) continue;
      const nx = -Math.sin(sample.angle);
      const ny = Math.cos(sample.angle);
      addRiversidePiersToWater(
        waterFeatures[0],
        roundPt(sample.point[0] + nx * 24, sample.point[1] + ny * 24),
        Math.atan2(-ny, -nx),
        2,
      );
    }
  }

  const waterPolys = waterFeatures.map((wf) => wf.polygon);
  const outerPerimeter = buildOrganicMedievalPerimeter(
    cx,
    cy,
    rx,
    ry,
    approaches,
    0,
    width,
    height,
    rng,
  );
  const wallResult = buildMultiRingWalls(
    outerPerimeter,
    center,
    center,
    approaches,
    config,
    width,
    height,
    waterPolys,
  );
  const { walls, outerGateEntries } = wallResult;

  const streets: StreetSegment[] = [];
  const routes: RouteEntity[] = [];
  const settlements: SettlementEntity[] = [];
  const annotations: AnnotationEntity[] = [];
  const trees: StreetTreeDot[] = [];
  let streetSeq = 1;

  const hubId = 'street_hub_center';
  const hubName = islandPoly ? `${title}圣岛总督广场` : `${title}大运河广场`;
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

  // 3) Waterside Merchant Streets crossing every canal island to generate dense stone arch bridges!
  const streetXs = [
    cx - rx * 0.74,
    cx - rx * 0.36,
    cx,
    cx + rx * 0.38,
    cx + rx * 0.74,
  ];
  const streetYs = [
    cy - ry * 0.72,
    cy - ry * 0.24,
    cy + ry * 0.22,
    cy + ry * 0.7,
  ];

  for (let i = 0; i < streetXs.length; i += 1) {
    const x = streetXs[i];
    const hitN = intersectRayWithClosedPolygon([x, cy], [x, 0], outerPerimeter);
    const hitS = intersectRayWithClosedPolygon([x, cy], [x, height], outerPerimeter);
    if (hitN && hitS) {
      streets.push({
        id: `st_${streetSeq++}`,
        kind: i === 2 ? 'arterial' : 'street',
        points: buildCurvedPath(
          roundPt(x, cy + (hitN.point[1] - cy) * 0.94),
          roundPt(x, cy + (hitS.point[1] - cy) * 0.94),
          rng.range(-10, 10),
          width,
          height,
          1,
        ),
        width: i === 2 ? 12 : 8.5,
      });
    }
  }
  for (let i = 0; i < streetYs.length; i += 1) {
    const y = streetYs[i];
    const hitW = intersectRayWithClosedPolygon([cx, y], [0, y], outerPerimeter);
    const hitE = intersectRayWithClosedPolygon([cx, y], [width, y], outerPerimeter);
    if (hitW && hitE) {
      streets.push({
        id: `st_${streetSeq++}`,
        kind: i === 1 || i === 2 ? 'arterial' : 'street',
        points: buildCurvedPath(
          roundPt(cx + (hitW.point[0] - cx) * 0.94, y),
          roundPt(cx + (hitE.point[0] - cx) * 0.94, y),
          rng.range(-10, 10),
          width,
          height,
          1,
        ),
        width: i === 1 || i === 2 ? 11.5 : 8,
      });
    }
  }

  // Connect external approaches -> gates -> central island
  const gateList =
    outerGateEntries.length > 0
      ? outerGateEntries
      : approaches.map((ap, i) => {
          const hit = intersectRayWithClosedPolygon(center, ap.position, outerPerimeter);
          return {
            approach: ap,
            gate: {
              id: `open_canal_${i}`,
              name: ap.label,
              position: hit ? hit.point : ap.position,
              angle: 0,
              kind: 'gate' as const,
            },
          };
        });

  for (let i = 0; i < gateList.length; i += 1) {
    const { approach, gate } = gateList[i];
    const outerSeg = buildCurvedPath(approach.position, gate.position, rng.range(-12, 12), width, height, 2);
    const innerSeg = buildCurvedPath(gate.position, center, rng.range(-12, 12), width, height, 2);
    const segKind: StreetSegment['kind'] = approach.kind === 'railway' ? 'rail' : 'arterial';
    streets.push({
      id: `st_${streetSeq++}`,
      kind: segKind,
      points: [...outerSeg, ...innerSeg.slice(1)],
      width: segKind === 'rail' ? 9 : 12.5,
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
      waypoints: [...outerSeg, ...innerSeg.slice(1)],
      source: 'generated',
    });
    if (walls.length > 0) {
      annotations.push({
        id: `gate_pin_${i}`,
        kind: 'pin',
        text: gate.name,
        position: [gate.position[0], gate.position[1]],
        source: 'generated',
      });
    }
  }

  // 4) Build Canal-Ringed Urban Islands (`sestieri` / 浮岛街区)
  const draftZones: SubdividedZoneDraft[] = [];
  const alleySeq = { value: 1 };

  if (islandPoly && islandPoly.length >= 4) {
    draftZones.push({
      id: 'blk_canal_island_plaza',
      name: '圣岛总督广场',
      kind: 'plaza',
      ringRole: 'inner',
      polygon: shrinkPolygon(islandPoly, 0.44, center),
    });
    draftZones.push({
      id: 'blk_canal_island_core',
      name: '河心圣岛区',
      kind: 'core',
      ringRole: 'inner',
      polygon: shrinkPolygon(islandPoly, 0.9, center),
    });
  }

  const islandNames = [
    '圣马可浮岛',
    '玻璃工坊岛',
    '拱桥商市岛',
    '钟楼水巷岛',
    '银锚货栈岛',
    '面具剧场岛',
    '船坞匠作岛',
    '水镜宅邸岛',
    '玫瑰运河岛',
    '帆影港务岛',
    '绿荫花园岛',
    '金秤商会岛',
  ];
  // Merge canal dividers AND major merchant streets into exact Venetian sub-island boundaries!
  const rawXs = [cx - rx * 0.94, ...vCanalXs, ...streetXs, cx + rx * 0.94].sort((a, b) => a - b);
  const rawYs = [cy - ry * 0.92, ...hCanalYs, ...streetYs, cy + ry * 0.92].sort((a, b) => a - b);
  const dedupAxis = (vals: number[], minGap: number): number[] => {
    const out: number[] = [];
    for (const v of vals) {
      if (out.length === 0 || v - out[out.length - 1] >= minGap) out.push(v);
    }
    return out;
  };
  const cellXs = dedupAxis(rawXs, 34);
  const cellYs = dedupAxis(rawYs, 32);

  let islandIdx = 0;
  for (let r = 0; r < cellYs.length - 1; r += 1) {
    for (let c = 0; c < cellXs.length - 1; c += 1) {
      const pad = 6;
      const x0 = cellXs[c] + pad;
      const x1 = cellXs[c + 1] - pad;
      const y0 = cellYs[r] + pad;
      const y1 = cellYs[r + 1] - pad;
      if (x1 - x0 < 24 || y1 - y0 < 22) continue;

      const icx = (x0 + x1) * 0.5;
      const icy = (y0 + y1) * 0.5;
      if (!pointInPolygon([icx, icy], outerPerimeter)) continue;
      if (waterPolys.some((wp) => pointInPolygon([icx, icy], wp))) continue;
      if (islandPoly && pointInPolygon([icx, icy], islandPoly)) continue;

      // Shrink corners inside outerPerimeter
      const clampIn = (px: number, py: number): Vec2 => {
        if (pointInPolygon([px, py], outerPerimeter)) return roundPt(px, py);
        const hit = intersectRayWithClosedPolygon(center, [px, py], outerPerimeter);
        return hit
          ? roundPt(cx + (hit.point[0] - cx) * 0.94, cy + (hit.point[1] - cy) * 0.94)
          : roundPt(px, py);
      };

      const poly = makeClosedCwPolygon([
        clampIn(x0, y0),
        clampIn(x1, y0),
        clampIn(x1, y1),
        clampIn(x0, y1),
      ]);
      if (poly.length < 4 || polygonArea(poly) < 1100) continue;

      const isCampoPlaza =
        (r === 1 && c === 2) || (r === cellYs.length - 3 && c === cellXs.length - 3);
      const isCore = !islandPoly && Math.abs(icx - cx) < 140 && Math.abs(icy - cy) < 120;
      const kind: StreetBlockKind = isCampoPlaza
        ? 'plaza'
        : isCore
          ? 'core'
          : (r + c) % 5 === 0
            ? 'workshop'
            : (r + c) % 4 === 1
              ? 'commercial'
              : (r + c) % 9 === 8
                ? 'park'
                : 'residential';

      const name = isCampoPlaza
        ? `${islandNames[islandIdx % islandNames.length]}广场`
        : islandNames[islandIdx % islandNames.length];
      islandIdx += 1;

      const ringRole = resolveRingRoleForPoint([icx, icy], walls) ?? 'outer';
      draftZones.push(
        ...subdivideBlockRecursively(
          poly,
          `blk_ven_r${r}_c${c}`,
          name,
          kind,
          ringRole,
          config.prosperity,
          false,
          streets,
          alleySeq,
          rng,
        ),
      );
    }
  }

  // Dense stone arch bridges spanning every canal crossing!
  for (const wf of waterFeatures) {
    if (wf.centerline) {
      wf.bridges = findBridgesForWater(wf.centerline, streets, 28, 22);
    }
  }

  const constraints = createPackingConstraints(
    width,
    height,
    config.prosperity,
    streets,
    waterFeatures,
    walls,
    config.maxBuildingsTotal,
  );
  const blocks: StreetBlockZone[] = [];
  for (const draft of draftZones) {
    const bldgs = packPerimeterRowhouses(
      draft.polygon,
      draft.kind,
      draft.ringRole,
      rng,
      constraints,
      draft.kind === 'plaza' ? 1 : 64,
      trees,
    );
    blocks.push({
      id: draft.id,
      name: draft.name,
      kind: draft.kind,
      polygon: draft.polygon,
      buildings: bldgs,
    });
  }

  const suburbZones = buildGateSuburbs(walls[0], center, width, height, constraints, rng);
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

  populateParkTrees(blocks, trees, constraints.waterCaches, rng);
  const marketStalls = buildMarketStallsForPlazas(blocks, constraints.waterCaches, rng);
  const districtLabels = buildDistrictLabels(blocks, suburbZones, walls, center);
  finalizeAirLaneRoutes(anchors, center, hubId, width, height, routes);

  return {
    streetLayout: {
      settlementKind,
      style: 'walled_city',
      groundTint: '#E8DFC8',
      morphology: 'canal_venice',
      ...(walls.length > 0 ? { wall: walls[0] } : {}),
      walls,
      waterFeatures,
      streets,
      blocks,
      suburbZones,
      districtLabels,
      marketStalls,
      trees,
    },
    settlements,
    routes,
    annotations,
    urbanBoundaryRing: outerPerimeter,
    plazaRadius: 64,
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

  const mainRoadKind: StreetSegment['kind'] = isTown ? 'street' : 'dirt_path';
  for (let i = 0; i < approaches.length; i += 1) {
    const app = approaches[i];
    const pts = buildCurvedPath(app.position, center, rng.range(-48, 48), width, height, 2);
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
      width: 5.5,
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

  const marketStalls = buildMarketStallsForPlazas(blocks, constraints.waterCaches, rng);
  const districtLabels = buildDistrictLabels(blocks, [], [], center);

  return {
    streetLayout: {
      settlementKind,
      style: 'rural_village',
      groundTint: '#DFDFC3',
      morphology: 'organic_medieval',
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
  switch (config.morphology) {
    case 'imperial_grid':
      return buildImperialGridLayout(settlementKind, title, width, height, anchors, config, rng);
    case 'river_metropolis':
      return buildRiverMetropolisLayout(settlementKind, title, width, height, anchors, config, rng);
    case 'crescent_harbor':
      return buildCrescentHarborLayout(settlementKind, title, width, height, anchors, config, rng);
    case 'canal_venice':
      return buildCanalVeniceLayout(settlementKind, title, width, height, anchors, config, rng);
    case 'organic_medieval':
      return buildOrganicMedievalLayout(settlementKind, title, width, height, anchors, config, rng);
  }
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
        for (const offset of [24, 32, 42]) {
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
          for (let step = 18; step <= 72; step += 6) {
            const px = sample.point[0] + nx * side * step;
            const py = sample.point[1] + ny * side * step;
            if (!pointInPolygon([px, py], open)) {
              // Just stepped onto dry riverbank! Place hugging the shoreline at +18..+28
              for (const bankPad of [18, 25, 32]) {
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

  const baseWallThickness = walls[0]?.thickness ?? 10;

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
        wallPad: baseWallThickness + 16,
        checkRoads: true,
        sepPad: 12,
        enforceRing: targetRing,
        requireShore: isHarbor,
      },
      {
        scaleMult: 0.92,
        wallPad: baseWallThickness + 10,
        checkRoads: false,
        sepPad: 8,
        enforceRing: targetRing,
        requireShore: isHarbor,
      },
      {
        scaleMult: 0.8,
        wallPad: baseWallThickness + 4,
        checkRoads: false,
        sepPad: 4,
        enforceRing: isHarbor ? undefined : targetRing,
        requireShore: isHarbor,
      },
      {
        scaleMult: 0.76,
        wallPad: 4,
        checkRoads: false,
        sepPad: 3,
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
        0.72,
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

  const terraceOuterRing = shrinkPolygon(baseOuterRing, radiusRatio, center);
  const wallThickness = Math.max(8, Math.round(13 * radiusRatio));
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

  const isCitadel = tier.role === 'citadel' || radiusRatio < 0.58;
  const wall: StreetWallRing = {
    outerRing: terraceOuterRing,
    gates,
    thickness: wallThickness,
    ringRole: isCitadel ? 'palace' : 'inner',
    label: `${tier.shortCode} 露台城墙`,
    bastions: computeWallBastions(terraceOuterRing, gates, 68),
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
    width: Math.max(7.5, 10 * radiusRatio),
  });

  const ringFactor = radiusRatio >= 0.62 ? 0.6 : 0.72;
  streets.push({
    id: `st_${tier.id}_${streetSeq++}`,
    kind: 'street',
    points: shrinkPolygon(terraceOuterRing, ringFactor, center),
    width: Math.max(7.5, 10 * radiusRatio),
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
          width: Math.max(6, 7.5 * radiusRatio),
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
    streets,
    [],
    [wall],
    maxBldgs,
  );
  const blocks: StreetBlockZone[] = [];
  for (const draft of draftZones) {
    blocks.push({
      id: draft.id,
      name: draft.name,
      kind: draft.kind,
      polygon: draft.polygon,
      buildings: packPerimeterRowhouses(
        draft.polygon,
        draft.kind,
        draft.ringRole,
        rng,
        constraints,
        draft.kind === 'plaza' ? 1 : 28,
        trees,
      ),
    });
  }

  populateParkTrees(blocks, trees, [], rng);
  const marketStalls = buildMarketStallsForPlazas(blocks, [], rng);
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
  const radiusRatio = clamp(tier.radiusRatio ?? 0.96, 0.78, 1.0);
  const deckRing = shrinkPolygon(baseOuterRing, radiusRatio, center);
  const wallThickness = 12;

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
    bastions: computeWallBastions(deckRing, gates, 80),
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
    width: 10,
  });
  streets.push({
    id: `st_${tier.id}_${streetSeq++}`,
    kind: 'street',
    points: shrinkPolygon(deckRing, 0.78, center),
    width: 9.5,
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
    streets,
    [],
    [wall],
    Math.min(config.maxBuildingsTotal, 520),
  );
  const blocks: StreetBlockZone[] = [];
  for (const draft of draftZones) {
    blocks.push({
      id: draft.id,
      name: draft.name,
      kind: draft.kind,
      polygon: draft.polygon,
      buildings: packPerimeterRowhouses(
        draft.polygon,
        draft.kind,
        draft.ringRole,
        rng,
        constraints,
        draft.kind === 'plaza' ? 1 : 30,
        trees,
      ),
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

  const marketStalls = buildMarketStallsForPlazas(blocks, [], rng);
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
  const config = resolveCityConfig(settlementKind, normalizedBlueprint, anchors, rng);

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
        tierRng,
      );
      bundleByTierId.set(tier.id, underBundle);
    }

    const orderedBundlesAsc = sortedTiers
      .map((t) => bundleByTierId.get(t.id))
      .filter((b): b is BuiltTierBundle => b !== undefined);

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
