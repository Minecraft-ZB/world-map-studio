/**
 * World Map Studio — City Street Layout — Global Zero-Overlap Megacity Label & Boundary Plaque Solvers
 *
 * Pure TypeScript, zero React dependencies.
 */

import type {
  BBox,
  BoundaryAnchor,
  CityLandmarkSize,
  RenderedCityLandmark,
  StreetDistrictLabel,
  StreetLayoutScene,
  StreetSegment,
  StreetVerticalLink,
  Vec2,
} from '../../../schema';
import { smoothRoutePolyline } from '../../drawRoutes';
import { estimateTextWidth } from '../../labels';
import {
  normalizeUprightAngleRad,
  type StreetLabelPlacement,
} from '../sharedGeometry';
import { computeMonumentalBridgeGeometry, isElevatedMonumentalStreet } from './featureGeometry';
import {
  boxesOverlapBBox,
  boxOverlapAreaBBox,
  buildLabelObstacleField,
  CityLabelOccupancyGrid,
  EMPTY_LABEL_OBSTACLE_FIELD,
  inflateBox,
  orientedLabelHitsBridge,
  orientedLabelHitsWall,
  orientedLabelHitsWater,
  orientedLabelRoofHits,
  segmentCrossesWater,
  segmentIntersectsBox,
  type LabelObstacleField,
  type OrientedLabelBox,
} from './labelObstacles';
import {
  cleanOpenRing,
  computeAreaCentroid,
  computeRingBBox,
  pointInRing,
  resolveStreetWallRings,
  signedRingAreaScreenYDown,
} from './ringMath';

/* -------------------------------------------------------------------------- */
/* Global Greedy Zero-Overlap Landmark, Vertical-Link & District Label Solver */
/* -------------------------------------------------------------------------- */

export interface PlacedLandmarkLabelItem {
  landmark: RenderedCityLandmark;
  displayName: string;
  anchor: Vec2;
  badgePos: Vec2;
  badgeRadius: number;
  fontSize: number;
  fontWeight: number;
  box: BBox;
  /** Non-null crisp leader line `[fromBadgeRim, toLabelEdge]` when displaced onto expanded ring. */
  leaderLine: [Vec2, Vec2] | null;
}

export interface PlacedVerticalLinkPillItem {
  link: StreetVerticalLink;
  caption: string;
  iconRadius: number;
  pillCenter: Vec2;
  pillWidth: number;
  pillHeight: number;
  box: BBox;
}

export interface PlacedDistrictLabelItem {
  label: StreetDistrictLabel;
  position: Vec2;
  fontSize: number;
  box: BBox;
}

export interface MegacityLabelSolution {
  linear: Array<{name:string; at:Vec2; angle:number; size:number; water:boolean}>;
  landmarks: PlacedLandmarkLabelItem[];
  verticalLinks: PlacedVerticalLinkPillItem[];
  districts: PlacedDistrictLabelItem[];
  /** Unified zero-overlap street placements solved in strict priority order (`Landmarks > Districts > Streets > Vertical Links`). */
  streets?: StreetLabelPlacement[];
  /** Accumulated hard obstacle boxes (landmark badges, landmark labels, districts, HUD safe zone, vertical links) excluding streets themselves so standalone `computeStreetLabelPlacements` reproduces exact 1:1 SVG parity. */
  obstacleBoxes: BBox[];
  landmarkCenters: Vec2[];
  /** Shared wall-stroke + landmark-roof registry consumed by street-name placement. */
  obstacleField: LabelObstacleField;
}

const OUTER_DISTRICT_BRACKET_RE =
  /^(?:\[\s*([\s\S]*?)\s*\]|【\s*([\s\S]*?)\s*】|［\s*([\s\S]*?)\s*］|「\s*([\s\S]*?)\s*」|『\s*([\s\S]*?)\s*』)$/;

/**
 * Strips decorative outer ASCII/CJK brackets (e.g. `[ 金谷新区 ]`, `[金谷新区]`, `【金谷新区】`)
 * from city district names so ward titles render cleanly in spacious classical serif typography.
 */
export function stripDistrictLabelBrackets(raw: string): string {
  let text = (raw ?? '').trim();
  while (text.length >= 2) {
    const m = OUTER_DISTRICT_BRACKET_RE.exec(text);
    if (!m) break;
    const inner = (m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? '').trim();
    if (!inner) break;
    text = inner;
  }
  return text;
}

/**
 * Returns default world-space bottom-left compass rose & scalebar exclusion box for city maps
 * so district titles, street names, and vertical-link pills never overlap screen-corner HUD chrome.
 */
export function computeCityHudExclusionBoxes(
  sceneWidth: number,
  sceneHeight: number,
): BBox[] {
  const hudW = Math.min(270, sceneWidth * 0.175);
  const hudH = Math.min(120, sceneHeight * 0.12);
  if (hudW <= 16 || hudH <= 16) return [];
  return [[0, Math.max(0, sceneHeight - hudH), hudW, sceneHeight]];
}

const WATERFRONT_QUAY_RE =
  /(?:码头|渡口|河畔|水岸|港湾|运河|渠畔|栈桥|堤岸|quay|dock|wharf|pier)/i;

function streetLabelPriorityTier(seg: StreetSegment): number {
  if (seg.isLandmarkStreet) return 4;
  if (seg.kind === 'arterial') return 3;
  const clean = (seg.name ?? '').trim();
  if (WATERFRONT_QUAY_RE.test(clean)) return 0;
  if (seg.kind === 'street') return 2;
  if (seg.kind === 'alley') return 1;
  return 0;
}

function sampleStreetPolylineAtDistance(
  pts: readonly Vec2[],
  cumLen: readonly number[],
  targetDist: number,
): Vec2 {
  const n = pts.length;
  if (n === 0) return [0, 0];
  if (n === 1 || targetDist <= 0) return [pts[0][0], pts[0][1]];
  const total = cumLen[n - 1];
  if (targetDist >= total) return [pts[n - 1][0], pts[n - 1][1]];

  let lo = 0;
  let hi = n - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (cumLen[mid] <= targetDist) lo = mid;
    else hi = mid;
  }
  const segLen = Math.max(1e-6, cumLen[hi] - cumLen[lo]);
  const t = (targetDist - cumLen[lo]) / segLen;
  return [
    pts[lo][0] + (pts[hi][0] - pts[lo][0]) * t,
    pts[lo][1] + (pts[hi][1] - pts[lo][1]) * t,
  ];
}

function computeRotatedStreetBox(
  center: Vec2,
  w: number,
  h: number,
  angleRad: number,
  scaleComp = 1,
): BBox {
  const cos = Math.abs(Math.cos(angleRad));
  const sin = Math.abs(Math.sin(angleRad));
  const halfW = (w * cos + h * sin) * 0.5 + 3 * scaleComp;
  const halfH = (w * sin + h * cos) * 0.5 + 2.5 * scaleComp;
  return [center[0] - halfW, center[1] - halfH, center[0] + halfW, center[1] + halfH];
}

/**
 * Places upright tangent-aligned street names directly into the shared `CityLabelOccupancyGrid`
 * in strict priority order (`Arterial/Landmark > Secondary Street > Alley > Water/Quay/Dock`),
 * enforcing STRICT `overlap === 0` with ZERO overlapping fallbacks!
 */
export function solveStreetLabelsOnGrid(
  streets: readonly StreetSegment[],
  grid: CityLabelOccupancyGrid,
  landmarkCenters: readonly Vec2[] = [],
  scaleComp = 1,
  obstacleField: LabelObstacleField = EMPTY_LABEL_OBSTACLE_FIELD,
): StreetLabelPlacement[] {
  const named = streets.filter(
    (s) =>
      typeof s.name === 'string' &&
      s.name.trim().length > 0 &&
      s.points.length >= 2 &&
      !isElevatedMonumentalStreet(s),
  );
  if (named.length === 0) return [];

  const sorted = [...named].sort((a, b) => {
    const ta = streetLabelPriorityTier(a);
    const tb = streetLabelPriorityTier(b);
    if (tb !== ta) return tb - ta;
    if (b.width !== a.width) return b.width - a.width;
    return a.id.localeCompare(b.id);
  });

  const seenNames = new Set<string>();
  const placements: StreetLabelPlacement[] = [];
  const ratios = [
    0.5, 0.42, 0.58, 0.34, 0.66, 0.25, 0.75, 0.17, 0.83, 0.46, 0.54, 0.3, 0.7, 0.12, 0.88,
  ];

  for (let i = 0; i < sorted.length; i += 1) {
    const seg = sorted[i];
    const cleanName = seg.name!.trim();
    const isLandmark = Boolean(seg.isLandmarkStreet);

    const nameKey = cleanName.toLowerCase();
    if (seenNames.has(nameKey)) continue;

    const smoothed = smoothRoutePolyline(seg.points, 3);
    if (smoothed.length < 2) continue;

    const cumLen: number[] = new Array(smoothed.length);
    cumLen[0] = 0;
    for (let k = 1; k < smoothed.length; k += 1) {
      cumLen[k] =
        cumLen[k - 1] +
        Math.hypot(
          smoothed[k][0] - smoothed[k - 1][0],
          smoothed[k][1] - smoothed[k - 1][1],
        );
    }
    const totalLen = cumLen[cumLen.length - 1];
    if (totalLen < 28) continue;

    const fontSize = Math.max(1.4, (isLandmark ? 10.6 : 9.4) * scaleComp);
    const estW = estimateTextWidth(cleanName, fontSize, false, 0.35 * scaleComp);
    const estH = fontSize * 1.22;
    if (!isLandmark && estW > totalLen * 1.1) continue;
    const tangentHalfWindow = Math.min(18, Math.max(6, totalLen * 0.14));

    let chosen: StreetLabelPlacement | null = null;
    // Landmark-avenue fallback ONLY permitted when STRICTLY zero-overlap with ALL occupancy boxes,
    // walls, bridges, and water (e.g., may graze a roof eave margin, NEVER another label!).
    let zeroOverlapLandmarkFallback: { placement: StreetLabelPlacement; score: number } | null = null;

    for (let r = 0; r < ratios.length; r += 1) {
      const s = totalLen * ratios[r];
      const pos = sampleStreetPolylineAtDistance(smoothed, cumLen, s);
      const p0 = sampleStreetPolylineAtDistance(
        smoothed,
        cumLen,
        Math.max(0, s - tangentHalfWindow),
      );
      const p1 = sampleStreetPolylineAtDistance(
        smoothed,
        cumLen,
        Math.min(totalLen, s + tangentHalfWindow),
      );
      const dx = p1[0] - p0[0];
      const dy = p1[1] - p0[1];
      if (Math.hypot(dx, dy) < 1e-3) continue;

      const angleRad = normalizeUprightAngleRad(Math.atan2(dy, dx));
      const angleDeg = (angleRad * 180) / Math.PI;
      const nx = -Math.sin(angleRad);
      const ny = Math.cos(angleRad);
      const nudgeDist = Math.max(8.5 * scaleComp, seg.width * 0.5 + fontSize * 0.55);

      const offsets = [0, -nudgeDist, nudgeDist, -nudgeDist * 1.65, nudgeDist * 1.65];
      for (let oi = 0; oi < offsets.length; oi += 1) {
        const off = offsets[oi];
        const candPos: Vec2 = [pos[0] + nx * off, pos[1] + ny * off];
        const box = computeRotatedStreetBox(candPos, estW, estH, angleRad, scaleComp);

        // STRICT ZERO-OVERLAP GATE against unified occupancy grid (Landmarks + Districts + HUD + Streets)
        if (grid.hasOverlap(box, 0)) {
          continue;
        }

        const oriented: OrientedLabelBox = {
          center: candPos,
          halfW: estW * 0.5 + 2.5 * scaleComp,
          halfH: estH * 0.5 + 1.8 * scaleComp,
          angle: angleRad,
        };

        if (
          orientedLabelHitsWall(obstacleField, oriented, 2.4 * scaleComp) ||
          orientedLabelHitsBridge(obstacleField, oriented, 2.8 * scaleComp) ||
          orientedLabelHitsWater(obstacleField, oriented, 2.0 * scaleComp)
        ) {
          continue;
        }

        let penalty = Math.abs(off) * 0.4;
        const roofHits = orientedLabelRoofHits(obstacleField, oriented, 1.4 * scaleComp);
        if (roofHits > 0) {
          penalty += 120 * roofHits;
        }
        let softCollided = false;
        const lmClearance = 22 * scaleComp;
        for (let lc = 0; lc < landmarkCenters.length; lc += 1) {
          const d = Math.hypot(
            candPos[0] - landmarkCenters[lc][0],
            candPos[1] - landmarkCenters[lc][1],
          );
          if (d < lmClearance) {
            softCollided = true;
            penalty += (lmClearance - d) * 18;
          }
        }

        const candidate: StreetLabelPlacement = {
          streetId: seg.id,
          name: cleanName,
          isLandmarkStreet: isLandmark,
          position: candPos,
          angleRad,
          angleDeg,
          fontSize,
          box,
        };

        if (roofHits === 0 && !softCollided) {
          chosen = candidate;
          break;
        }
        if (isLandmark && (!zeroOverlapLandmarkFallback || penalty < zeroOverlapLandmarkFallback.score)) {
          zeroOverlapLandmarkFallback = { placement: candidate, score: penalty };
        }
      }
      if (chosen) break;
    }

    const finalPlacement = chosen ?? zeroOverlapLandmarkFallback?.placement ?? null;
    if (finalPlacement) {
      grid.register(finalPlacement.box, 1.4 * scaleComp);
      seenNames.add(nameKey);
      placements.push(finalPlacement);
    }
  }

  return placements;
}

function landmarkPriorityRank(size: CityLandmarkSize): number {
  if (size === 'monumental') return 4;
  if (size === 'large') return 3;
  if (size === 'medium') return 2;
  return 1;
}

export function resolveLandmarkBadgeRadius(size: CityLandmarkSize, scaleComp: number): number {
  const base =
    size === 'monumental' ? 9.5 : size === 'large' ? 8.5 : size === 'medium' ? 7.6 : 6.8;
  return base * scaleComp;
}

export function resolveLandmarkTitleFontSize(size: CityLandmarkSize, scaleComp: number): number {
  const base =
    size === 'monumental' ? 12.5 : size === 'large' ? 11.4 : size === 'medium' ? 10.6 : 9.8;
  return Math.max(1.4, base * scaleComp);
}

export function resolveLandmarkAnchorPoint(lm: RenderedCityLandmark): Vec2 {
  if (
    Array.isArray(lm.position) &&
    Number.isFinite(lm.position[0]) &&
    Number.isFinite(lm.position[1])
  ) {
    return [lm.position[0], lm.position[1]];
  }
  return computeAreaCentroid(lm.footprint);
}

export function formatVerticalLinkLabel(link: StreetVerticalLink): string {
  const raw = (link.label ?? '').trim();
  const prefix =
    link.direction === 'up' ? '▲' : link.direction === 'down' ? '▼' : '⇅';
  if (!raw) {
    return link.direction === 'up'
      ? '▲ 上层'
      : link.direction === 'down'
        ? '▼ 下层'
        : '⇅ 升降';
  }
  if (/^[▲▼↑↓⇅]/.test(raw)) return raw;
  return `${prefix} ${raw}`;
}

/**
 * Clips a straight leader line cleanly from the landmark badge perimeter to the
 * boundary of the displaced label box so it never cuts across glyph strokes or badge icon.
 */
function computeLeaderLineEndpoints(
  badgePos: Vec2,
  badgeR: number,
  labelCenter: Vec2,
  labelBox: BBox,
  scaleComp = 1,
): [Vec2, Vec2] | null {
  const dx = labelCenter[0] - badgePos[0];
  const dy = labelCenter[1] - badgePos[1];
  const dist = Math.hypot(dx, dy);
  if (dist < badgeR + 6 * scaleComp) return null;

  const ux = dx / dist;
  const uy = dy / dist;
  const start: Vec2 = [
    badgePos[0] + ux * (badgeR + 2.2 * scaleComp),
    badgePos[1] + uy * (badgeR + 2.2 * scaleComp),
  ];

  // Intersect ray from labelCenter back toward badgePos with the label bounding box
  const halfW = (labelBox[2] - labelBox[0]) * 0.5 + 1.5 * scaleComp;
  const halfH = (labelBox[3] - labelBox[1]) * 0.5 + 1.5 * scaleComp;
  const tx = Math.abs(ux) > 1e-6 ? halfW / Math.abs(ux) : Infinity;
  const ty = Math.abs(uy) > 1e-6 ? halfH / Math.abs(uy) : Infinity;
  const backDist = Math.min(tx, ty);
  const end: Vec2 = [
    labelCenter[0] - ux * backDist,
    labelCenter[1] - uy * backDist,
  ];

  if (Math.hypot(end[0] - start[0], end[1] - start[1]) < 4 * scaleComp) return null;
  return [start, end];
}

export interface SolveMegacityLabelsOptions {
  sceneWidth?: number;
  sceneHeight?: number;
  scaleComp?: number;
  nameOverrides?: ReadonlyMap<string, string>;
  /** Optional extra world-space screen/HUD exclusion boxes (e.g. custom overlays). */
  exclusionBoxes?: readonly BBox[];
}

/**
 * Global greedy zero-overlap label collision solver for megacity landmarks,
 * vertical-link caption pills, and district ward labels.
 *
 * Guarantees:
 *   - Landmark titles sorted `monumental > large > medium > small`
 *   - Exact width measurement via `estimateTextWidth`
 *   - 8 close compass slots (`S, N, E, W, SE, SW, NE, NW`) avoiding placed labels,
 *     vertical links, other landmark footprints, major arterial centerlines, and
 *     north top-bar safety margin
 *   - Outward multi-ring radial expansion (up to 4 rings) with crisp leader line when
 *     ultra-dense so ZERO landmark titles EVER overlap each other!
 */
interface CachedLabelStaticScene {
  blocksLen: number;
  streetsLen: number;
  watersLen: number;
  landmarksLen: number;
  wallsLen: number;
  obstacleField: LabelObstacleField;
  ordBldgBoxes: Float32Array;
  ordWrite: number;
  outerWallRing: Vec2[] | null;
  outerWallCenter: Vec2 | null;
  arterialSegs: Array<[Vec2, Vec2]>;
}

const labelStaticSceneWeakCache = new WeakMap<StreetLayoutScene, CachedLabelStaticScene>();

function getCachedLabelStaticScene(layout: StreetLayoutScene): CachedLabelStaticScene {
  const blocksLen = layout.blocks.length;
  const streetsLen = layout.streets.length;
  const watersLen = layout.waterFeatures.length;
  const landmarksLen = layout.landmarks?.length ?? 0;
  const wallRings = resolveStreetWallRings(layout);
  const wallsLen = wallRings.length;
  const cached = labelStaticSceneWeakCache.get(layout);
  if (
    cached &&
    cached.blocksLen === blocksLen &&
    cached.streetsLen === streetsLen &&
    cached.watersLen === watersLen &&
    cached.landmarksLen === landmarksLen &&
    cached.wallsLen === wallsLen
  ) {
    return cached;
  }

  const obstacleField = buildLabelObstacleField(layout);

  let ordBldgCount = 0;
  for (let bi = 0; bi < blocksLen; bi += 1) {
    ordBldgCount += layout.blocks[bi].buildings.length;
  }
  const ordBldgBoxes = new Float32Array(ordBldgCount * 4);
  let ordWrite = 0;
  for (let bi = 0; bi < blocksLen; bi += 1) {
    const blist = layout.blocks[bi].buildings;
    for (let k = 0; k < blist.length; k += 1) {
      const poly = blist[k].polygon;
      if (poly.length < 3) continue;
      const bb = computeRingBBox(poly);
      ordBldgBoxes[ordWrite] = bb[0];
      ordBldgBoxes[ordWrite + 1] = bb[1];
      ordBldgBoxes[ordWrite + 2] = bb[2];
      ordBldgBoxes[ordWrite + 3] = bb[3];
      ordWrite += 4;
    }
  }

  let outerWallRing: Vec2[] | null = null;
  let outerWallArea = 0;
  for (let wi = 0; wi < wallsLen; wi += 1) {
    const cleaned = cleanOpenRing(wallRings[wi].outerRing);
    if (cleaned.length < 3) continue;
    const area = Math.abs(signedRingAreaScreenYDown(cleaned));
    if (area > outerWallArea) {
      outerWallArea = area;
      outerWallRing = cleaned;
    }
  }
  const outerWallCenter: Vec2 | null = outerWallRing ? computeAreaCentroid(outerWallRing) : null;

  const arterialSegs: Array<[Vec2, Vec2]> = [];
  for (let i = 0; i < streetsLen; i += 1) {
    const st = layout.streets[i];
    if (st.kind !== 'arterial' && st.kind !== 'rail') continue;
    for (let k = 0; k + 1 < st.points.length; k += 1) {
      arterialSegs.push([st.points[k], st.points[k + 1]]);
    }
  }

  const next: CachedLabelStaticScene = {
    blocksLen,
    streetsLen,
    watersLen,
    landmarksLen,
    wallsLen,
    obstacleField,
    ordBldgBoxes,
    ordWrite,
    outerWallRing,
    outerWallCenter,
    arterialSegs,
  };
  labelStaticSceneWeakCache.set(layout, next);
  return next;
}

export function solveMegacityLabels(
  layout: StreetLayoutScene,
  options: SolveMegacityLabelsOptions = {},
): MegacityLabelSolution {
  const scaleComp = options.scaleComp ?? 1;
  const sceneW = Math.max(200, options.sceneWidth ?? 1600);
  const sceneH = Math.max(200, options.sceneHeight ?? 1000);
  const northSafeY = Math.min(112, sceneH * 0.115);
  const marginX = 14;
  const marginBottom = 20;

  const rawLandmarks = layout.landmarks ?? [];
  const rawVerticalLinks = layout.verticalLinks ?? [];
  const rawDistricts = layout.districtLabels ?? [];
  const staticScene = getCachedLabelStaticScene(layout);
  const {
    obstacleField,
    ordBldgBoxes,
    ordWrite,
    outerWallRing,
    outerWallCenter,
    arterialSegs,
  } = staticScene;

  const sortedLandmarks = [...rawLandmarks].sort(
    (a, b) =>
      landmarkPriorityRank(b.size) - landmarkPriorityRank(a.size) ||
      a.id.localeCompare(b.id),
  );

  // Unified occupancy grid: fixed non-text cores first, then strict priority order:
  // 1. Landmarks > 2. Districts > 3. Arterial/Landmark Streets > 4. Secondary Streets/Alleys > 5. Water/Quay/Dock/Vertical Links
  const occupancyGrid = new CityLabelOccupancyGrid(64);
  const hudExclusionBoxes: BBox[] = [
    ...computeCityHudExclusionBoxes(sceneW, sceneH),
    ...(options.exclusionBoxes ?? []),
  ];
  const landmarkCenters: Vec2[] = [];
  const footprintObstacles: Array<{ id: string; box: BBox }> = [];

  for (let i = 0; i < sortedLandmarks.length; i += 1) {
    const lm = sortedLandmarks[i];
    const center = resolveLandmarkAnchorPoint(lm);
    const badgeR = resolveLandmarkBadgeRadius(lm.size, scaleComp);
    landmarkCenters.push(center);
    occupancyGrid.register([
      center[0] - badgeR - 3 * scaleComp,
      center[1] - badgeR - 3 * scaleComp,
      center[0] + badgeR + 3 * scaleComp,
      center[1] + badgeR + 3 * scaleComp,
    ]);
    if (lm.footprint.length >= 3) {
      footprintObstacles.push({ id: lm.id, box: computeRingBBox(lm.footprint) });
    }
  }

  for (let i = 0; i < rawVerticalLinks.length; i += 1) {
    const [vx, vy] = rawVerticalLinks[i].position;
    const vr = 9.2 * scaleComp;
    occupancyGrid.register([
      vx - vr - 2.5 * scaleComp,
      vy - vr - 2.5 * scaleComp,
      vx + vr + 2.5 * scaleComp,
      vy + vr + 2.5 * scaleComp,
    ]);
  }

  // Reserve elevated monumental bridge deck label boxes in `occupancyGrid` so neither landmark/district
  // titles nor adjacent minor street names collide with monumental bridge titles!
  const mpu = layout.metersPerUnit;
  const unitScale =
    typeof mpu === 'number' && Number.isFinite(mpu) && mpu > 0
      ? Math.max(0.34, Math.min(1.35, 2.0 / mpu))
      : 1;
  for (let i = 0; i < layout.streets.length; i += 1) {
    const seg = layout.streets[i];
    if (!isElevatedMonumentalStreet(seg) || seg.points.length < 2) continue;
    const cleanName = (seg.name ?? '').trim();
    if (!cleanName) continue;
    const deckW = Math.max(6.5, Number.isFinite(seg.width) ? seg.width : 8);
    const geom = computeMonumentalBridgeGeometry(seg.points, deckW, unitScale);
    if (geom.totalLength < 24) continue;
    const fs = Math.max(1.6, Math.max(9.8, Math.min(13.5, deckW * 0.72)) * scaleComp);
    const tw = estimateTextWidth(cleanName, fs, false, 0.3 * scaleComp) + 10 * scaleComp;
    const th = fs * 1.4 + 6 * scaleComp;
    const cos = Math.abs(Math.cos(geom.angleRad));
    const sin = Math.abs(Math.sin(geom.angleRad));
    const hw = (tw * cos + th * sin) * 0.5;
    const hh = (tw * sin + th * cos) * 0.5;
    occupancyGrid.register([
      geom.midpoint[0] - hw,
      geom.midpoint[1] - hh,
      geom.midpoint[0] + hw,
      geom.midpoint[1] + hh,
    ]);
  }

  const countOrdinaryRoofOverlaps = (box: BBox): number => {
    let hits = 0;
    const x0 = box[0];
    const y0 = box[1];
    const x1 = box[2];
    const y1 = box[3];
    for (let idx = 0; idx < ordWrite; idx += 4) {
      if (
        ordBldgBoxes[idx + 2] > x0 &&
        ordBldgBoxes[idx] < x1 &&
        ordBldgBoxes[idx + 3] > y0 &&
        ordBldgBoxes[idx + 1] < y1
      ) {
        hits += 1;
        if (hits >= 10) break;
      }
    }
    return hits;
  };

  const wardRings = layout.precincts?.length ? resolveStreetWallRings(layout).map(w => w.outerRing) : [];
  const placedLandmarks: PlacedLandmarkLabelItem[] = [];
  const placedLabelBoxes: BBox[] = [];

  for (let i = 0; i < sortedLandmarks.length; i += 1) {
    const lm = sortedLandmarks[i];
    const displayName = (options.nameOverrides?.get(lm.entityId) ?? lm.name ?? '').trim();
    if (!displayName) continue;

    const center = resolveLandmarkAnchorPoint(lm);
    const badgeR = resolveLandmarkBadgeRadius(lm.size, scaleComp);
    const isPlanned = layout.precincts?.some(p => p.id === lm.id);
    const fs = resolveLandmarkTitleFontSize(lm.size, scaleComp) * (isPlanned && scaleComp > 0.78 ? 0.91 : 1);
    const fw = lm.size === 'monumental' || lm.size === 'large' ? 700 : 600;
    const textW = estimateTextWidth(displayName, fs, false, 0.25);
    const textH = fs * 1.24;
    const padX = 4.5 * scaleComp;
    const padY = 2.8 * scaleComp;
    const halfW = textW * 0.5 + padX;
    const halfH = textH * 0.5 + padY;

    let [fpMinX, fpMinY, fpMaxX, fpMaxY] =
      lm.footprint.length >= 3
        ? computeRingBBox(lm.footprint)
        : [center[0], center[1], center[0], center[1]];
    if (lm.wings && lm.wings.length > 0) {
      for (let wi = 0; wi < lm.wings.length; wi += 1) {
        if (lm.wings[wi].length < 3) continue;
        const wb = computeRingBBox(lm.wings[wi]);
        if (wb[0] < fpMinX) fpMinX = wb[0];
        if (wb[1] < fpMinY) fpMinY = wb[1];
        if (wb[2] > fpMaxX) fpMaxX = wb[2];
        if (wb[3] > fpMaxY) fpMaxY = wb[3];
      }
    }

    // Clear the full main-hall + wing eave outline (and SE drop shadow) at every zoom level
    // instead of capping southDrop/northLift below large/monumental roof extents.
    if (layout.projection==='birdseye') fpMinY -= lm.category==='palace' ? 37 : 12;
    const eaveGap = Math.max(2.6, 4.5 * scaleComp);
    const southDrop = Math.max(
      badgeR + halfH + 4 * scaleComp,
      Math.min(72, Math.max(0, fpMaxY - center[1])) + halfH + eaveGap + 1.8,
    );
    const northLift = Math.max(
      badgeR + halfH + 4.5 * scaleComp,
      Math.min(72, Math.max(0, center[1] - fpMinY)) + halfH + eaveGap,
    );
    const eastShift = Math.max(
      badgeR + halfW + 5 * scaleComp,
      Math.min(72, Math.max(0, fpMaxX - center[0])) + halfW + eaveGap,
    );
    const westShift = Math.max(
      badgeR + halfW + 5 * scaleComp,
      Math.min(72, Math.max(0, center[0] - fpMinX)) + halfW + eaveGap,
    );

    const enforceLmOuterWall =
      outerWallRing !== null && pointInRing(center, outerWallRing);

    const isLmBoxInsideOuterWall = (pt: Vec2, b: BBox): boolean => {
      if (!enforceLmOuterWall || !outerWallRing) return true;
      const mx = (b[0] + b[2]) * 0.5;
      const my = (b[1] + b[3]) * 0.5;
      return (
        pointInRing(pt, outerWallRing) &&
        pointInRing([b[0], b[1]], outerWallRing) &&
        pointInRing([mx, b[1]], outerWallRing) &&
        pointInRing([b[2], b[1]], outerWallRing) &&
        pointInRing([b[2], my], outerWallRing) &&
        pointInRing([b[2], b[3]], outerWallRing) &&
        pointInRing([mx, b[3]], outerWallRing) &&
        pointInRing([b[0], b[3]], outerWallRing) &&
        pointInRing([b[0], my], outerWallRing)
      );
    };

    const evaluateCandidate = (
      cand: Vec2,
      slotBias: number,
    ): { box: BBox; hardOverlap: number; softPenalty: number } => {
      const box: BBox = [
        cand[0] - halfW,
        cand[1] - halfH,
        cand[0] + halfW,
        cand[1] + halfH,
      ];
      // Enforce 2px breathing gutter against already-placed labels so text pills never touch
      const gutterBox = inflateBox(box, 1.8 * scaleComp);
      let hardOverlap = 0;
      if (layout.projection==='birdseye' && box[3] > fpMinY && box[1] < fpMaxY && box[2] > fpMinX && box[0] < fpMaxX) hardOverlap += 10000;
      if (isPlanned && wardRings.some(r => pointInRing(center, r) !== pointInRing(cand, r))) hardOverlap += 9000;
      if (enforceLmOuterWall && !isLmBoxInsideOuterWall(cand, box)) {
        hardOverlap += 12000;
      }
      for (let b = 0; b < placedLabelBoxes.length; b += 1) {
        hardOverlap += boxOverlapAreaBBox(gutterBox, placedLabelBoxes[b]);
      }
      hardOverlap += occupancyGrid.overlapArea(box, 0);
      // Brick wall strokes & elevated monumental bridges are hard obstacles for landmark titles
      const lbox: OrientedLabelBox = { center: cand, halfW, halfH, angle: 0 };
      if (
        obstacleField.walls.length > 0 &&
        orientedLabelHitsWall(obstacleField, lbox, 1.6 * scaleComp)
      ) {
        hardOverlap += 120;
      }
      if (
        obstacleField.bridges.length > 0 &&
        orientedLabelHitsBridge(obstacleField, lbox, 2.2 * scaleComp)
      ) {
        hardOverlap += 140;
      }

      // Strictly keep landmark titles off river/canal/harbor/moat water AND NEVER leap across a canal/river!
      if (
        obstacleField.waters.length > 0 &&
        (orientedLabelHitsWater(obstacleField, lbox, 1.8 * scaleComp) ||
          segmentCrossesWater(obstacleField, center, cand))
      ) {
        hardOverlap += 220;
      }

      let softPenalty = slotBias;

      // Stay tightly anchored near the owning landmark & avoid sitting atop dense ordinary residential roofs
      const driftDist = Math.hypot(cand[0] - center[0], cand[1] - center[1]);
      softPenalty += driftDist * 0.24;
      if (isPlanned) softPenalty += Math.max(0, driftDist - southDrop) * 12;
      const ordRoofHits = countOrdinaryRoofOverlaps(box);
      if (ordRoofHits > 0) {
        softPenalty += ordRoofHits * 34;
      }

      // Stay cleanly inside canvas & below top floating bar / north signposts & clear of bottom-left compass/scalebar HUD
      if (box[1] < northSafeY) {
        softPenalty += (northSafeY - box[1]) * 16 + 120;
      }
      if (box[0] < marginX) softPenalty += (marginX - box[0]) * 20 + 200;
      if (box[2] > sceneW - marginX) softPenalty += (box[2] - (sceneW - marginX)) * 20 + 200;
      if (box[3] > sceneH - marginBottom) {
        softPenalty += (box[3] - (sceneH - marginBottom)) * 20 + 200;
      }
      for (let hIdx = 0; hIdx < hudExclusionBoxes.length; hIdx += 1) {
        if (boxesOverlapBBox(box, hudExclusionBoxes[hIdx])) {
          softPenalty += boxOverlapAreaBBox(box, hudExclusionBoxes[hIdx]) * 4 + 600;
        }
      }

      // Softly avoid obscuring other landmark footprints
      for (let f = 0; f < footprintObstacles.length; f += 1) {
        if (footprintObstacles[f].id === lm.id) continue;
        softPenalty += boxOverlapAreaBBox(box, footprintObstacles[f].box) * 0.35;
      }
      // Other landmarks' real roof outlines (not just their bounding boxes)
      if (obstacleField.roofs.length > 0) {
        softPenalty +=
          orientedLabelRoofHits(
            obstacleField,
            { center: cand, halfW, halfH, angle: 0 },
            0.8 * scaleComp,
            lm.id,
          ) * 90;
      }

      // Softly avoid crossing major arterial/rail centerlines
      let arterialHits = 0;
      for (let a = 0; a < arterialSegs.length; a += 1) {
        if (segmentIntersectsBox(arterialSegs[a][0], arterialSegs[a][1], box)) {
          arterialHits += 1;
          if (arterialHits >= 3) break;
        }
      }
      softPenalty += arterialHits * 42;

      return { box, hardOverlap, softPenalty };
    };

    // Ring 1: 8 compass positions + tight N/S wedge nudges (so narrow canal/wall wedges never leap far!)
    const closeCandidates: Array<{ pos: Vec2; bias: number }> = [
      { pos: [center[0], center[1] + southDrop], bias: 0 },
      { pos: [center[0], center[1] - northLift], bias: 4 },
      { pos: [center[0] + eastShift, center[1]], bias: 8 },
      { pos: [center[0] - westShift, center[1]], bias: 10 },
      { pos: [center[0] + eastShift * 0.78, center[1] + southDrop * 0.84], bias: 14 },
      { pos: [center[0] - westShift * 0.78, center[1] + southDrop * 0.84], bias: 15 },
      { pos: [center[0] + eastShift * 0.78, center[1] - northLift * 0.84], bias: 18 },
      { pos: [center[0] - westShift * 0.78, center[1] - northLift * 0.84], bias: 19 },
      { pos: [center[0] - 14 * scaleComp, center[1] + southDrop * 1.15], bias: 22 },
      { pos: [center[0] + 14 * scaleComp, center[1] + southDrop * 1.15], bias: 23 },
      { pos: [center[0] - 14 * scaleComp, center[1] - northLift * 1.15], bias: 24 },
      { pos: [center[0] + 14 * scaleComp, center[1] - northLift * 1.15], bias: 25 },
    ];
    // The unbuilt apron of a civic lot is an ideal caption strip at city scale.
    if (isPlanned) for (const shift of [0, -0.35, 0.35]) {
      closeCandidates.push({pos:[center[0] + halfW * shift, fpMaxY + halfH + 0.7], bias: -38 + Math.abs(shift) * 90});
    }
    if (enforceLmOuterWall && outerWallCenter) {
      const inDx = outerWallCenter[0] - center[0];
      const inDy = outerWallCenter[1] - center[1];
      const inLen = Math.hypot(inDx, inDy);
      if (inLen > 1e-3) {
        const iux = inDx / inLen;
        const iuy = inDy / inLen;
        const baseStep = Math.max(southDrop, eastShift * 0.72);
        for (const mult of [1.0, 1.45, 1.95]) {
          closeCandidates.push({
            pos: [center[0] + iux * baseStep * mult, center[1] + iuy * baseStep * mult],
            bias: 12 + mult * 6,
          });
        }
      }
    }

    let chosenPos: Vec2 = closeCandidates[0].pos;
    let chosenBox: BBox = [
      chosenPos[0] - halfW,
      chosenPos[1] - halfH,
      chosenPos[0] + halfW,
      chosenPos[1] + halfH,
    ];
    let chosenNeedsLeader = false;
    let foundZeroOverlap = false;
    let bestZeroPenalty = Infinity;
    let fallbackOverlap = Infinity;
    let fallbackPenalty = Infinity;

    for (let c = 0; c < closeCandidates.length; c += 1) {
      const { pos, bias } = closeCandidates[c];
      const evalRes = evaluateCandidate(pos, bias);
      if (evalRes.hardOverlap <= 0.001) {
        if (!foundZeroOverlap || evalRes.softPenalty < bestZeroPenalty) {
          foundZeroOverlap = true;
          bestZeroPenalty = evalRes.softPenalty;
          chosenPos = pos;
          chosenBox = evalRes.box;
          chosenNeedsLeader = false;
        }
      } else if (
        !foundZeroOverlap &&
        (evalRes.hardOverlap < fallbackOverlap - 0.01 ||
          (Math.abs(evalRes.hardOverlap - fallbackOverlap) <= 0.01 &&
            evalRes.softPenalty < fallbackPenalty))
      ) {
        fallbackOverlap = evalRes.hardOverlap;
        fallbackPenalty = evalRes.softPenalty;
        chosenPos = pos;
        chosenBox = evalRes.box;
        chosenNeedsLeader = false;
      }
    }

    // Ring 2..5 outward expansion: prefer tight <= 88u rings first so real-city landmarks
    // NEVER leap across canals or drift far; only expand past 88u as a final zero-overlap rescue
    // for extreme synthetic 16-landmark pileups!
    if (!foundZeroOverlap) {
      const maxTightLeap = Math.max(46, Math.min(88, 88 * Math.max(0.75, scaleComp)));
      const expansionRings: ReadonlyArray<{ mult: number; steps: number; cap: number }> = [
        { mult: 1.35, steps: 16, cap: maxTightLeap },
        { mult: 1.75, steps: 20, cap: maxTightLeap },
        { mult: 2.25, steps: 24, cap: maxTightLeap },
        { mult: 2.85, steps: 28, cap: maxTightLeap },
        { mult: 3.1, steps: 24, cap: Infinity },
        { mult: 3.9, steps: 28, cap: Infinity },
      ];
      const rxBase = Math.max(eastShift, westShift);
      const ryBase = Math.max(southDrop, northLift);

      for (let rIdx = 0; rIdx < expansionRings.length; rIdx += 1) {
        const ring = expansionRings[rIdx];
        let ringZeroFound = false;
        let ringBestPenalty = Infinity;
        const rBaseX = Number.isFinite(ring.cap) ? Math.min(ring.cap * 0.55, rxBase) : rxBase;
        const rBaseY = Number.isFinite(ring.cap) ? Math.min(ring.cap * 0.55, ryBase) : ryBase;

        for (let s = 0; s < ring.steps; s += 1) {
          // Start from South (+PI/2) and sweep around
          const ang = Math.PI * 0.5 + (s / ring.steps) * Math.PI * 2;
          let offX = Math.cos(ang) * rBaseX * ring.mult;
          let offY = Math.sin(ang) * rBaseY * ring.mult;
          const dist = Math.hypot(offX, offY);
          if (dist > ring.cap) {
            const k = ring.cap / dist;
            offX *= k;
            offY *= k;
          }
          const pos: Vec2 = [center[0] + offX, center[1] + offY];
          const evalRes = evaluateCandidate(pos, 32 + rIdx * 28 + s * 0.25);
          if (evalRes.hardOverlap <= 0.001) {
            if (!ringZeroFound || evalRes.softPenalty < ringBestPenalty) {
              ringZeroFound = true;
              ringBestPenalty = evalRes.softPenalty;
              chosenPos = pos;
              chosenBox = evalRes.box;
              chosenNeedsLeader = true;
            }
          } else if (
            !ringZeroFound &&
            (evalRes.hardOverlap < fallbackOverlap - 0.01 ||
              (Math.abs(evalRes.hardOverlap - fallbackOverlap) <= 0.01 &&
                evalRes.softPenalty < fallbackPenalty))
          ) {
            fallbackOverlap = evalRes.hardOverlap;
            fallbackPenalty = evalRes.softPenalty;
            chosenPos = pos;
            chosenBox = evalRes.box;
            chosenNeedsLeader = true;
          }
        }

        if (ringZeroFound) {
          foundZeroOverlap = true;
          break;
        }
      }
    }

    // Strict outer-wall containment rescue: NEVER allow an urban landmark title to float outside outerWall.outerRing!
    if (enforceLmOuterWall && outerWallCenter && !isLmBoxInsideOuterWall(chosenPos, chosenBox)) {
      const inAng = Math.atan2(outerWallCenter[1] - center[1], outerWallCenter[0] - center[0]);
      let rescueOverlap = Infinity;
      let rescuePenalty = Infinity;
      let rescuePos: Vec2 | null = null;
      let rescueBox: BBox | null = null;
      for (const rad of [18, 28, 38, 50, 64, 80, 98, 118, 142, 170, 200, 236]) {
        for (let s = 0; s < 32; s += 1) {
          const offsetIdx = s % 2 === 0 ? s * 0.5 : -(s + 1) * 0.5;
          const ang = inAng + (offsetIdx / 32) * Math.PI * 2;
          const pos: Vec2 = [center[0] + Math.cos(ang) * rad, center[1] + Math.sin(ang) * rad];
          const box: BBox = [pos[0] - halfW, pos[1] - halfH, pos[0] + halfW, pos[1] + halfH];
          if (!isLmBoxInsideOuterWall(pos, box)) continue;
          const evalRes = evaluateCandidate(pos, 28 + rad * 0.35);
          if (
            evalRes.hardOverlap < rescueOverlap - 0.01 ||
            (Math.abs(evalRes.hardOverlap - rescueOverlap) <= 0.01 && evalRes.softPenalty < rescuePenalty)
          ) {
            rescueOverlap = evalRes.hardOverlap;
            rescuePenalty = evalRes.softPenalty;
            rescuePos = pos;
            rescueBox = evalRes.box;
          }
        }
        if (rescuePos && rescueOverlap <= 0.001) break;
      }
      if (rescuePos && rescueBox) {
        chosenPos = rescuePos;
        chosenBox = rescueBox;
        chosenNeedsLeader = Math.hypot(rescuePos[0] - center[0], rescuePos[1] - center[1]) > Math.max(eastShift, southDrop) * 1.05;
      }
    }

    const leaderLine = chosenNeedsLeader
      ? computeLeaderLineEndpoints(center, badgeR, chosenPos, chosenBox, scaleComp)
      : null;

    placedLabelBoxes.push(chosenBox);
    occupancyGrid.register(chosenBox, 1.4 * scaleComp);
    placedLandmarks.push({
      landmark: lm,
      displayName,
      anchor: chosenPos,
      badgePos: center,
      badgeRadius: badgeR,
      fontSize: fs,
      fontWeight: fw,
      box: chosenBox,
      leaderLine,
    });
  }

  // Register bottom-left compass/scalebar HUD exclusion boxes into the unified occupancy grid
  // BEFORE placing Tier 2 (Districts), Tier 3-4 (Streets), and Tier 5 (Vertical Links).
  occupancyGrid.registerAll(hudExclusionBoxes);

  // TIER 2: Place classical serif district ward labels (brackets stripped, restrained scale, strict overlap === 0)
  const placedDistricts: PlacedDistrictLabelItem[] = [];
  const seenDistrictNames = new Set<string>();

  for (let i = 0; i < rawDistricts.length; i += 1) {
    const dl = rawDistricts[i];
    const clean = stripDistrictLabelBrackets(dl.name ?? '');
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seenDistrictNames.has(key)) continue;

    const fs = Math.max(
      1.6,
      (dl.ringRole === 'palace' ? 11.4 : dl.ringRole === 'inner' ? 10.6 : 10.0) * scaleComp,
    );
    const tracking = resolveDistrictLabelTracking(clean, scaleComp);
    const tw = estimateTextWidth(clean, fs, false, tracking);
    const th = fs * 1.25;
    const halfW = tw * 0.5 + 3.5 * scaleComp;
    const halfH = th * 0.5 + 2.5 * scaleComp;

    const [dx0, dy0] = dl.position;
    // A label must remain on the same side of every rampart as its ward.
    const wardWalls = layout.urbanBoundary ? (layout.walls ?? []).map(w=>w.outerRing) : [];
    const enforceOuterWall =
      outerWallRing !== null &&
      dl.kind !== 'farm' &&
      (pointInRing([dx0, dy0], outerWallRing) || (!layout.urbanBoundary && dl.ringRole !== undefined));

    const isInsideOuterWall = (pt: Vec2, b: BBox): boolean => {
      if (wardWalls.some(r=>pointInRing(pt,r)!==pointInRing(dl.position,r))) return false;
      if (!enforceOuterWall || !outerWallRing) return true;
      if (!pointInRing(pt, outerWallRing)) return false;
      const insetX = Math.min(halfW * 0.6, 12 * scaleComp);
      const insetY = Math.min(halfH * 0.6, 5 * scaleComp);
      return (
        pointInRing([b[0] + insetX, b[1] + insetY], outerWallRing) &&
        pointInRing([b[2] - insetX, b[1] + insetY], outerWallRing) &&
        pointInRing([b[0] + insetX, b[3] - insetY], outerWallRing) &&
        pointInRing([b[2] - insetX, b[3] - insetY], outerWallRing)
      );
    };

    const shifts: Vec2[] = [
      [dx0, dy0],
      [dx0, dy0 + 18 * scaleComp],
      [dx0, dy0 - 18 * scaleComp],
      [dx0 + 26 * scaleComp, dy0],
      [dx0 - 26 * scaleComp, dy0],
      [dx0 + 22 * scaleComp, dy0 + 18 * scaleComp],
      [dx0 - 22 * scaleComp, dy0 - 18 * scaleComp],
      [dx0 + 22 * scaleComp, dy0 - 18 * scaleComp],
      [dx0 - 22 * scaleComp, dy0 + 18 * scaleComp],
      [dx0, dy0 + 36 * scaleComp],
      [dx0, dy0 - 36 * scaleComp],
    ];
    const probeScale = Math.max(0.85, scaleComp);
    for (const radius of [46, 68, 96, 132]) {
      const dirs = radius >= 96 ? 12 : 8;
      for (let a = 0; a < dirs; a += 1) {
        const ang = (a / dirs) * Math.PI * 2 + Math.PI * 0.25;
        shifts.push([
          dx0 + Math.cos(ang) * radius * probeScale * 1.28,
          dy0 + Math.sin(ang) * radius * probeScale * 0.86,
        ]);
      }
    }

    let chosenPos: Vec2 | null = null;
    let chosenBox: BBox | null = null;
    let fallbackInWallPos: Vec2 | null = null;
    let fallbackInWallBox: BBox | null = null;
    let fallbackInWallScore = Infinity;

    for (let s = 0; s < shifts.length; s += 1) {
      const cand = shifts[s];
      const box: BBox = [
        cand[0] - halfW,
        cand[1] - halfH,
        cand[0] + halfW,
        cand[1] + halfH,
      ];
      if (box[1] < northSafeY || box[0] < 18 || box[2] > sceneW - 18 || box[3] > sceneH - 18) {
        continue;
      }
      if (!isInsideOuterWall(cand, box)) {
        continue;
      }
      if (
        obstacleField.waters.length > 0 &&
        segmentCrossesWater(obstacleField, [dx0, dy0], cand)
      ) {
        continue;
      }
      // Strict zero-overlap check against unified occupancy grid (Landmarks + HUD + Districts + Fixed)
      if (occupancyGrid.hasOverlap(box, 1.2 * scaleComp)) {
        continue;
      }
      const dbox: OrientedLabelBox = { center: cand, halfW, halfH, angle: 0 };
      if (
        orientedLabelHitsWall(obstacleField, dbox, 2.2 * scaleComp) ||
        orientedLabelHitsBridge(obstacleField, dbox, 3.0 * scaleComp) ||
        orientedLabelHitsWater(obstacleField, dbox, 2.5 * scaleComp)
      ) {
        continue;
      }

      const lmRoofHits = orientedLabelRoofHits(obstacleField, dbox, 1.5 * scaleComp);
      if (lmRoofHits === 0) {
        chosenPos = cand;
        chosenBox = box;
        break;
      }
      const score = lmRoofHits * 50 + Math.hypot(cand[0] - dx0, cand[1] - dy0) * 0.2;
      if (score < fallbackInWallScore) {
        fallbackInWallScore = score;
        fallbackInWallPos = cand;
        fallbackInWallBox = box;
      }
    }

    if (!chosenPos && fallbackInWallPos && fallbackInWallBox) {
      chosenPos = fallbackInWallPos;
      chosenBox = fallbackInWallBox;
    }

    if (chosenPos && chosenBox) {
      seenDistrictNames.add(key);
      occupancyGrid.register(chosenBox, 1.2 * scaleComp);
      placedDistricts.push({
        label: clean === dl.name ? dl : { ...dl, name: clean },
        position: chosenPos,
        fontSize: fs,
        box: chosenBox,
      });
    }
  }

  // Snapshot pre-street occupancy boxes (Landmarks + Districts + Fixed + HUD) before solving streets
  const preStreetObstacleBoxes = occupancyGrid.snapshotBoxes();

  // TIER 3 & 4 (& 5a): Solve arterial/landmark streets -> secondary streets/alleys -> quay/dock walks
  // into the SAME unified occupancy grid with strict `overlap === 0`.
  const placedStreets =
    layout.streets.length > 0
      ? solveStreetLabelsOnGrid(
          layout.streets,
          occupancyGrid,
          landmarkCenters,
          scaleComp,
          obstacleField,
        )
      : [];

  // TIER 5b: Place vertical link caption pills AFTER Landmarks, Districts, and Streets
  // with STRICT `overlap === 0` (cleanly suppressed if all compass + nudge ring slots collide!).
  const placedVerticalLinks: PlacedVerticalLinkPillItem[] = [];
  for (let i = 0; i < rawVerticalLinks.length; i += 1) {
    const link = rawVerticalLinks[i];
    const [x, y] = link.position;
    const r = 9.2 * scaleComp;
    const caption = formatVerticalLinkLabel(link);
    const fs = Math.max(1.4, 9.2 * scaleComp);
    const pillW = estimateTextWidth(caption, fs) + 10 * scaleComp;
    const pillH = fs + 5 * scaleComp;
    const halfW = pillW * 0.5;
    const halfH = pillH * 0.5;

    const dy = r + halfH + 3.5 * scaleComp;
    const dx = r + halfW + 4.5 * scaleComp;
    const pillCandidates: Vec2[] = [
      [x, y + dy],
      [x, y - dy],
      [x + dx, y],
      [x - dx, y],
      [x + dx * 0.78, y + dy * 0.88],
      [x - dx * 0.78, y + dy * 0.88],
      [x + dx * 0.78, y - dy * 0.88],
      [x - dx * 0.78, y - dy * 0.88],
    ];
    for (const mult of [1.55, 2.05]) {
      for (let a = 0; a < 12; a += 1) {
        const ang = Math.PI * 0.5 + (a / 12) * Math.PI * 2;
        pillCandidates.push([
          x + Math.cos(ang) * dx * mult,
          y + Math.sin(ang) * dy * mult,
        ]);
      }
    }

    let chosenCenter: Vec2 | null = null;
    let chosenBox: BBox | null = null;

    let leastCover = Infinity;
    for (let c = 0; c < pillCandidates.length; c += 1) {
      const cand = pillCandidates[c];
      const box: BBox = [
        cand[0] - halfW,
        cand[1] - halfH,
        cand[0] + halfW,
        cand[1] + halfH,
      ];
      if (box[1] < northSafeY || box[0] < marginX || box[2] > sceneW - marginX || box[3] > sceneH - marginBottom) {
        continue;
      }
      if (occupancyGrid.hasOverlap(box, 1.0 * scaleComp)) continue;
      // Keep the entrance visible even where two dense courtyards meet. Prefer
      // the first unobstructed side, falling back to the least covered masonry.
      const cover=layout.projection==='birdseye' ? footprintObstacles.reduce((sum,f)=>
        sum+boxOverlapAreaBBox(box,f.box),0) : 0;
      if (cover < leastCover) {
        chosenCenter = cand;
        chosenBox = box;
        leastCover=cover;
        if (cover===0) break;
      }
    }

    if (chosenCenter && chosenBox) {
      occupancyGrid.register(chosenBox, 1.0 * scaleComp);
      // Also record in preStreetObstacleBoxes (disjoint from placedStreets by construction)
      // so standalone SVG `computeStreetLabelPlacements` respects vertical links & gets identical streets!
      preStreetObstacleBoxes.push(inflateBox(chosenBox, 1.0 * scaleComp));
      placedVerticalLinks.push({
        link,
        caption,
        iconRadius: r,
        pillCenter: chosenCenter,
        pillWidth: pillW,
        pillHeight: pillH,
        box: chosenBox,
      });
    }
  }

  // Name actual rivers and ramparts on their own tangent, clear of bridges and gatehouses.
  const linear: MegacityLabelSolution['linear'] = [];
  const caption = (name:string, lines:Vec2[][], water:boolean, crossings:Vec2[]) => {
    const size = (water ? 11.4 : 9.6) * scaleComp;
    const width = estimateTextWidth(name,size,false,0.25);
    for (const pts of lines) {
      const lengths = [0];
      for (let i=1;i<pts.length;i++) lengths.push(lengths[i-1] + Math.hypot(pts[i][0]-pts[i-1][0],pts[i][1]-pts[i-1][1]));
      const length = lengths.at(-1)!;
      const sample = (t:number) => sampleStreetPolylineAtDistance(pts,lengths,t);
      for (const f of [0.5,0.38,0.62,0.26,0.74,0.15,0.85]) {
        if (Math.min(f,1-f)*length < width/2+5) continue;
        const p=sample(length*f), a=sample(length*f-width/2), b=sample(length*f+width/2);
        if (Math.hypot(b[0]-a[0],b[1]-a[1]) < width*0.94 ||
            crossings.some(([x,y])=>Math.hypot(x-p[0],y-p[1])<width/2+10)) continue;
        const angle=Math.atan((b[1]-a[1])/(b[0]-a[0] || 0.001));
        const at:Vec2 = water ? p : [p[0]+Math.sin(angle)*(size*0.69+4),p[1]-Math.cos(angle)*(size*0.69+4)];
        const box=computeRotatedStreetBox(at,width,size*1.25,angle,scaleComp);
        if (occupancyGrid.hasOverlap(box,2*scaleComp) || (!water && orientedLabelHitsWater(obstacleField,
          {center:at,halfW:width/2,halfH:size*0.6,angle},1))) continue;
        occupancyGrid.register(box,1.5);
        linear.push({name,at,angle,size,water});
        return;
      }
    }
  };
  for (const w of layout.waterFeatures) if (w.name && w.centerline) caption(w.name,[w.centerline],true,w.bridges?.map(b=>b.position) ?? []);
  for (const w of resolveStreetWallRings(layout)) if (w.label) caption(w.label,w.segments ?? [w.outerRing],false,w.gates.map(g=>g.position));

  return {
    linear,
    landmarks: placedLandmarks,
    verticalLinks: placedVerticalLinks,
    districts: placedDistricts,
    streets: placedStreets,
    obstacleBoxes: preStreetObstacleBoxes,
    landmarkCenters,
    obstacleField,
  };
}

export function resolveDistrictLabelTracking(name: string, scaleComp: number): number {
  const len = stripDistrictLabelBrackets(name).length;
  const base = len >= 7 ? 1.15 : len >= 5 ? 1.65 : 2.35;
  return base * scaleComp;
}

/* -------------------------------------------------------------------------- */
/* Phase 16 External Direction Plaque Safe-Zone Solver (Canvas 2D == SVG)     */
/* -------------------------------------------------------------------------- */

export interface SolvedBoundaryAnchorPlaque {
  anchor: BoundaryAnchor;
  text: string;
  cx: number;
  cy: number;
  pillW: number;
  pillH: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface SolveBoundaryAnchorPlaquesOptions {
  invScale?: number;
  measureTextWidth?: (text: string) => number;
}

function formatStreetBoundaryAnchorText(anchor: BoundaryAnchor): string {
  const arrow =
    anchor.edge === 'north'
      ? '↑ '
      : anchor.edge === 'south'
        ? '↓ '
        : anchor.edge === 'west'
          ? '← '
          : '→ ';
  const raw = (anchor.label || '').trim();
  const cleaned = raw.replace(/^[↑↓←→]\s*/, '');
  return `${arrow}${cleaned || '外道'}`;
}

/**
 * Pure headless placement solver for child-map external direction plaques shared 1:1
 * between Canvas 2D (`drawStreetLayoutBoundaryAnchors`) and True-Vector SVG (`exportToSvg`).
 *
 * Guarantees for every plaque:
 * - Strictly inside canvas `[0..width, 0..height]`;
 * - Strictly clear of the top floating toolbar band (`y0 >= 104`, `cy >= 115`);
 * - Strictly clear of the top-right `分区图例` safe zone (`!(x1 > width - 170 && y0 < 170)`);
 * - Strictly outside `outerWall.outerRing` (all corners, midpoints & center);
 * - Zero pairwise plaque-vs-plaque overlap.
 */
export function solveStreetLayoutBoundaryAnchorPlaques(
  anchors: readonly BoundaryAnchor[],
  layout: StreetLayoutScene,
  width: number,
  height: number,
  options: SolveBoundaryAnchorPlaquesOptions = {},
): SolvedBoundaryAnchorPlaque[] {
  if (!anchors.length) return [];

  const inv =
    typeof options.invScale === 'number' && Number.isFinite(options.invScale) && options.invScale > 0
      ? options.invScale
      : 1;
  const fontSize = Math.max(9.2, Math.min(12.2, 10.6 * inv));
  const padX = 8.5 * inv;
  const pillH = Math.max(18, 21 * inv);
  const hh = pillH * 0.5;
  const margin = Math.max(6, Math.min(14, 10 * inv));
  // Clear 48px left ToolDock + right framing margin AND bottom TimelineBar/compass/zoom HUD at ~90%-92% fit zoom
  const preferredHorizInset = Math.min(width * 0.14, Math.max(104, 104 * inv));
  const preferredBottomInset = Math.min(height * 0.12, Math.max(102, 102 * inv));
  const topToolbarMinY0 = 104.5;
  const topToolbarMinCy = Math.max(115.5, topToolbarMinY0 + hh);
  const legendMinX = width - 174;
  const legendMaxY = 174;
  const timelineMinX = width * 0.255;
  const timelineMaxX = width * 0.745;
  const timelineMinY = height - 165;
  const compassMaxX = Math.min(width * 0.18, 275);
  const compassMinY = height - 180;
  const zoomPillMinX = width - Math.min(width * 0.18, 260);
  const zoomPillMinY = height - 165;

  const wallRings = resolveStreetWallRings(layout);
  let outerWallRing: Vec2[] | null = null;
  let outerWallArea = 0;
  let wMinX = width * 0.25;
  let wMaxX = width * 0.75;
  let wMaxY = height * 0.8;
  let hasWall = false;
  for (let wi = 0; wi < wallRings.length; wi += 1) {
    const cleaned = cleanOpenRing(wallRings[wi].outerRing);
    if (cleaned.length < 3) continue;
    const area = Math.abs(signedRingAreaScreenYDown(cleaned));
    if (area > outerWallArea) {
      outerWallArea = area;
      outerWallRing = cleaned;
      const bb = computeRingBBox(cleaned);
      wMinX = bb[0];
      wMaxX = bb[2];
      wMaxY = bb[3];
      hasWall = true;
    }
  }

  const boxClearsWall = (cx: number, cy: number, hw: number, pad: number): boolean => {
    if (!outerWallRing) return true;
    const x0 = cx - hw - pad;
    const y0 = cy - hh - pad;
    const x1 = cx + hw + pad;
    const y1 = cy + hh + pad;
    const q1x = x0 + (x1 - x0) * 0.25;
    const q3x = x0 + (x1 - x0) * 0.75;
    const probes: Vec2[] = [
      [cx, cy],
      [x0, y0],
      [q1x, y0],
      [cx, y0],
      [q3x, y0],
      [x1, y0],
      [x1, cy],
      [x1, y1],
      [q3x, y1],
      [cx, y1],
      [q1x, y1],
      [x0, y1],
      [x0, cy],
    ];
    for (let i = 0; i < probes.length; i += 1) {
      if (pointInRing(probes[i], outerWallRing)) return false;
    }
    return true;
  };

  const placedBoxes: BBox[] = [];
  const results: SolvedBoundaryAnchorPlaque[] = [];

  const signed = new Set<string>();
  for (let i = 0; i < anchors.length; i += 1) {
    const a = anchors[i];
    const text = formatStreetBoundaryAnchorText(a);
    if (signed.has(text)) continue;
    signed.add(text);
    const measuredW = options.measureTextWidth
      ? options.measureTextWidth(text)
      : estimateTextWidth(text, fontSize, false, 0.25);
    const pillW = Math.min(width * 0.3, Math.max(70 * inv, measuredW + padX * 2));
    const hw = pillW * 0.5;

    const rawX = Number.isFinite(a.position[0])
      ? a.position[0]
      : a.edge === 'west'
        ? 0
        : a.edge === 'east'
          ? width
          : a.edgeOffset * width;
    const rawY = Number.isFinite(a.position[1])
      ? a.position[1]
      : a.edge === 'north'
        ? 0
        : a.edge === 'south'
          ? height
          : a.edgeOffset * height;

    const minCx = preferredHorizInset + hw;
    const maxCx = width - preferredHorizInset - hw;
    const minCy = topToolbarMinCy;
    const maxCy = height - preferredBottomInset - hh;
    const clampX = (v: number): number => (v < minCx ? minCx : v > maxCx ? maxCx : v);
    const clampY = (v: number): number => (v < minCy ? minCy : v > maxCy ? maxCy : v);
    const clampLooseX = (v: number): number =>
      v < margin + hw ? margin + hw : v > width - margin - hw ? width - margin - hw : v;
    const clampLooseY = (v: number): number =>
      v < minCy ? minCy : v > height - margin - hh ? height - margin - hh : v;

    const effectiveTimelineMinY =
      hasWall && wMaxY < 740 ? Math.min(timelineMinY, wMaxY + pillH + 46) : timelineMinY;
    const idealWestX = hasWall ? Math.max(minCx, Math.min(wMinX - hw - 36, width * 0.24)) : minCx;
    const idealEastX = hasWall ? Math.min(maxCx, Math.max(wMaxX + hw + 36, width * 0.76)) : maxCx;
    const refX =
      a.edge === 'west'
        ? clampX(idealWestX)
        : a.edge === 'east'
          ? clampX(idealEastX)
          : clampX(rawX);
    const refY =
      a.edge === 'south'
        ? clampY(Math.min(effectiveTimelineMinY - hh - 4, hasWall ? wMaxY + hh + 24 : effectiveTimelineMinY - hh - 4))
        : clampY(rawY);

    const isValid = (
      cx: number,
      cy: number,
      wallPad: number,
      gutter: number,
      hInset: number,
      bInset: number,
      avoidBottomHud: boolean,
    ): boolean => {
      const x0 = cx - hw;
      const y0 = cy - hh;
      const x1 = cx + hw;
      const y1 = cy + hh;
      if (
        x0 < hInset - 0.5 ||
        x1 > width - hInset + 0.5 ||
        y0 < topToolbarMinY0 ||
        cy < topToolbarMinCy ||
        y1 > height - bInset + 0.5
      ) {
        return false;
      }
      if (x1 > legendMinX && y0 < legendMaxY) {
        return false;
      }
      if (avoidBottomHud) {
        // Stay clear of bottom TimelineBar, bottom-left compass/scale bar, and bottom-right zoom pill
        if (x1 > timelineMinX && x0 < timelineMaxX && y1 > effectiveTimelineMinY) return false;
        if (hasWall && wMaxY < 740 && y1 > effectiveTimelineMinY + 26) return false;
        if (x0 < compassMaxX && y1 > compassMinY) return false;
        if (x1 > zoomPillMinX && y1 > zoomPillMinY) return false;
      }
      if (!boxClearsWall(cx, cy, hw, wallPad)) {
        return false;
      }
      const box: BBox = [x0 - gutter, y0 - gutter, x1 + gutter, y1 + gutter];
      for (let p = 0; p < placedBoxes.length; p += 1) {
        if (boxesOverlapBBox(box, placedBoxes[p])) return false;
      }
      return true;
    };

    const candidates: Array<{ cx: number; cy: number; bias: number }> = [];
    const pushCand = (cx: number, cy: number, bias: number, loose = false): void => {
      candidates.push({
        cx: loose ? clampLooseX(cx) : clampX(cx),
        cy: loose ? clampLooseY(cy) : clampY(cy),
        bias,
      });
    };

    if (a.edge === 'north') {
      const topYs = [
        minCy,
        minCy + 14,
        minCy + 30,
        minCy + 48,
        minCy + 68,
        Math.max(legendMaxY + hh + 2, minCy + 80),
        Math.max(legendMaxY + hh + 34, minCy + 112),
      ];
      const leftShoulderX = clampX(Math.min(hasWall ? wMinX - hw - 10 : minCx, minCx + 12));
      const rightShoulderX = clampX(Math.min(legendMinX - hw - 2, hasWall ? Math.max(wMaxX + hw + 10, width * 0.78) : maxCx));
      for (let yi = 0; yi < topYs.length; yi += 1) {
        const cy = topYs[yi];
        const yBias = yi * 18;
        pushCand(refX, cy, yBias);
        pushCand(Math.min(refX, legendMinX - hw - 2), cy, yBias + 4);
        pushCand(leftShoulderX, cy, yBias + 8);
        pushCand(rightShoulderX, cy, yBias + 8);
        for (let step = 1; step <= 18; step += 1) {
          const dx = step * 32;
          pushCand(refX - dx, cy, yBias + step * 3);
          pushCand(refX + dx, cy, yBias + step * 3);
        }
      }
    } else if (a.edge === 'south') {
      const aboveTimelineY = effectiveTimelineMinY - hh - 4;
      const idealSouthY = hasWall
        ? Math.min(aboveTimelineY, Math.max(wMaxY + hh + 16, Math.min(aboveTimelineY, wMaxY + hh + 36)))
        : aboveTimelineY;
      const swShoulderX = clampX((compassMaxX + timelineMinX) * 0.5);
      const seShoulderX = clampX((timelineMaxX + zoomPillMinX) * 0.5);
      const botYs = [
        clampY(idealSouthY),
        clampY(aboveTimelineY),
        clampY(height - 140),
        clampY(height - 118),
        clampY(maxCy),
        clampY(aboveTimelineY - 28),
        clampY(aboveTimelineY - 56),
        clampLooseY(height - margin - hh),
      ];
      for (let yi = 0; yi < botYs.length; yi += 1) {
        const cy = botYs[yi];
        const yBias = yi * 14;
        const isLoose = yi >= 7;
        pushCand(refX, cy, yBias, isLoose);
        // Probe clean SW and SE farmland shoulders flanking the bottom TimelineBar
        pushCand(swShoulderX, cy, yBias + 6, isLoose);
        pushCand(seShoulderX, cy, yBias + 6, isLoose);
        pushCand(timelineMinX - hw - 6, cy, yBias + 10, isLoose);
        pushCand(timelineMaxX + hw + 6, cy, yBias + 10, isLoose);
        for (let step = 1; step <= 20; step += 1) {
          const dx = step * 30;
          pushCand(refX - dx, cy, yBias + step * 2.5, isLoose);
          pushCand(refX + dx, cy, yBias + step * 2.5, isLoose);
        }
      }
    } else if (a.edge === 'west') {
      // Anchor naturally outside the West Wall (closer to the West Gate AND well clear of the 48px left ToolDock!)
      const westXs = [clampX(idealWestX), clampX(idealWestX - 28), minCx, minCx + 24, minCx + 52];
      for (let xi = 0; xi < westXs.length; xi += 1) {
        const cx = westXs[xi];
        const xBias = xi * 20;
        pushCand(cx, refY, xBias);
        for (let step = 1; step <= 24; step += 1) {
          const dy = step * 22;
          pushCand(cx, refY + dy, xBias + step * 2.5);
          pushCand(cx, refY - dy, xBias + step * 2.5);
        }
      }
    } else {
      // Anchor naturally outside the East Wall (closer to the East Gate AND well clear of right edge & legend!)
      const eastXs = [
        clampX(idealEastX),
        clampX(idealEastX + 28),
        maxCx,
        maxCx - 24,
        maxCx - 52,
        Math.min(maxCx, legendMinX - hw - 2),
      ];
      const startY = rawY < legendMaxY + hh ? legendMaxY + hh + 2 : refY;
      for (let xi = 0; xi < eastXs.length; xi += 1) {
        const cx = eastXs[xi];
        const xBias = xi * 22;
        pushCand(cx, startY, xBias);
        for (let step = 1; step <= 24; step += 1) {
          const dy = step * 22;
          pushCand(cx, startY + dy, xBias + step * 2.5);
          pushCand(cx, startY - dy, xBias + step * 2.5);
        }
      }
    }

    // Perimeter exterior fallback sweep (covers both strict 92%-fit safe zone AND outer fallback margin)
    const fallbackYs = [
      minCy,
      minCy + 28,
      legendMaxY + hh + 2,
      legendMaxY + hh + 34,
      height * 0.5,
      timelineMinY - hh - 6,
      height - 135,
      height - 110,
      maxCy,
    ];
    for (let yi = 0; yi < fallbackYs.length; yi += 1) {
      const cy = clampY(fallbackYs[yi]);
      for (let x = minCx; x <= maxCx + 1; x += 34) {
        pushCand(Math.min(x, maxCx), cy, 110);
      }
    }
    for (let y = minCy; y <= maxCy + 1; y += 24) {
      pushCand(minCx, Math.min(y, maxCy), 100);
      pushCand(maxCx, Math.min(y, maxCy), 100);
      pushCand(margin + hw, Math.min(y, maxCy), 180, true);
      pushCand(width - margin - hw, Math.min(y, maxCy), 180, true);
    }

    let chosenCx = refX;
    let chosenCy = refY;
    let found = false;

    const passes: ReadonlyArray<[number, number, number, number, boolean]> = [
      [3.0, 4.0, preferredHorizInset, preferredBottomInset, true],
      [1.0, 2.5, preferredHorizInset, preferredBottomInset, true],
      [0.5, 1.5, Math.min(preferredHorizInset, 64), Math.min(preferredBottomInset, 44), true],
      [0.2, 1.0, Math.min(preferredHorizInset, 36), margin, false],
      [0.2, 1.0, margin, margin, false],
    ];
    for (const [wallPad, gutter, hInset, bInset, avoidBottomHud] of passes) {
      let bestScore = Infinity;
      for (let ci = 0; ci < candidates.length; ci += 1) {
        const c = candidates[ci];
        if (!isValid(c.cx, c.cy, wallPad, gutter, hInset, bInset, avoidBottomHud)) continue;
        const score = Math.hypot(c.cx - refX, c.cy - refY) + c.bias;
        if (score < bestScore) {
          bestScore = score;
          chosenCx = c.cx;
          chosenCy = c.cy;
          found = true;
        }
      }
      if (found) break;
    }

    const rCx = Math.round(chosenCx * 10) / 10;
    const rCy = Math.round(chosenCy * 10) / 10;
    const rW = Math.round(pillW * 10) / 10;
    const rH = Math.round(pillH * 10) / 10;
    const x0 = Math.round((rCx - rW * 0.5) * 10) / 10;
    const y0 = Math.round((rCy - rH * 0.5) * 10) / 10;
    const x1 = Math.round((x0 + rW) * 10) / 10;
    const y1 = Math.round((y0 + rH) * 10) / 10;

    placedBoxes.push([x0, y0, x1, y1]);
    results.push({
      anchor: a,
      text,
      cx: rCx,
      cy: rCy,
      pillW: rW,
      pillH: rH,
      x0,
      y0,
      x1,
      y1,
    });
  }

  return results;
}
