/**
 * World Map Studio — Street Layout Roads, Rails, Monumental Spans, District Labels & Anchors
 */

import type {
  BBox,
  BoundaryAnchor,
  StreetLayoutScene,
  StreetSegment,
  ThemeTokens,
  Vec2,
} from '../../schema';
import {
  offsetPolyline,
  sampleRouteAlongArc,
  smoothRoutePolyline,
} from '../drawRoutes';
import { estimateTextWidth } from '../labels';
import {
  CLASSICAL_SERIF_FONT,
  computeMonumentalBridgeGeometry,
  EMPTY_LABEL_OBSTACLE_FIELD,
  isElevatedMonumentalStreet,
  orientedLabelHitsBridge,
  orientedLabelHitsWall,
  orientedLabelHitsWater,
  orientedLabelRoofHits,
  resolveDistrictLabelTracking,
  solveStreetLayoutBoundaryAnchorPlaques,
  type LabelObstacleField,
  type OrientedLabelBox,
  type PlacedDistrictLabelItem,
} from '../streetLayoutGeometry';
import {
  boxOverlapArea,
  boxesOverlap,
  isUnderworldStreetLayout,
  normalizeUprightAngleRad,
  traceLine,
  type StreetLabelPlacement,
  type StreetLayoutPalette,
  type WallCourtyardThemeColors,
} from './streetCacheAndLod';


function samplePolylineAtDistance(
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

function computeRotatedBox(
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
 * Computes upright tangent-aligned placements for named street segments (`street.name`),
 * prioritizing `isLandmarkStreet === true` while avoiding overlap with landmark titles
 * and badges. Shared between Canvas 2D and SVG export.
 */
function streetLabelKindRank(kind: StreetSegment['kind']): number {
  if (kind === 'arterial') return 3;
  if (kind === 'street') return 2;
  if (kind === 'alley') return 1;
  return 0;
}

export function computeStreetLabelPlacements(
  streets: readonly StreetSegment[],
  obstacleBoxes: readonly BBox[] = [],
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

  // Priority: landmark avenues -> major arterials -> streets -> alleys (wider first, id tiebreak)
  const sorted = [...named].sort((a, b) => {
    const la = a.isLandmarkStreet ? 1 : 0;
    const lb = b.isLandmarkStreet ? 1 : 0;
    if (lb !== la) return lb - la;
    const ka = streetLabelKindRank(a.kind);
    const kb = streetLabelKindRank(b.kind);
    if (kb !== ka) return kb - ka;
    if (b.width !== a.width) return b.width - a.width;
    return a.id.localeCompare(b.id);
  });

  const usedBoxes: BBox[] = [...obstacleBoxes];
  const seenNames = new Set<string>();
  const placements: StreetLabelPlacement[] = [];

  for (let i = 0; i < sorted.length; i += 1) {
    const seg = sorted[i];
    const cleanName = seg.name!.trim();
    const isLandmark = Boolean(seg.isLandmarkStreet);

    // Avoid repeating the same street name twice on split sub-segments unless unique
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

    const fontSize = Math.max(
      1.4,
      (isLandmark ? 10.6 : 9.4) * scaleComp,
    );
    const estW = estimateTextWidth(cleanName, fontSize, false, 0.35 * scaleComp);
    const estH = fontSize * 1.22;
    // Minor lanes too short to carry their own name are dropped rather than overhanging into soup
    if (!isLandmark && estW > totalLen * 1.1) continue;
    const tangentHalfWindow = Math.min(18, Math.max(6, totalLen * 0.14));

    const ratios = [0.5, 0.38, 0.62, 0.28, 0.72, 0.44, 0.56, 0.2, 0.8, 0.33, 0.67];
    let chosen: StreetLabelPlacement | null = null;
    let fallback: { placement: StreetLabelPlacement; score: number } | null = null;

    for (let r = 0; r < ratios.length; r += 1) {
      const s = totalLen * ratios[r];
      const pos = samplePolylineAtDistance(smoothed, cumLen, s);
      const p0 = samplePolylineAtDistance(smoothed, cumLen, Math.max(0, s - tangentHalfWindow));
      const p1 = samplePolylineAtDistance(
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

      // Small probes along the street normal (on-road first, then clear verge bands)
      const offsets = [0, -nudgeDist, nudgeDist, -nudgeDist * 1.8, nudgeDist * 1.8];
      for (let oi = 0; oi < offsets.length; oi += 1) {
        const off = offsets[oi];
        const candPos: Vec2 = [pos[0] + nx * off, pos[1] + ny * off];
        const box = computeRotatedBox(candPos, estW, estH, angleRad, scaleComp);
        const oriented: OrientedLabelBox = {
          center: candPos,
          halfW: estW * 0.5 + 2.5 * scaleComp,
          halfH: estH * 0.5 + 1.8 * scaleComp,
          angle: angleRad,
        };

        let penalty = Math.abs(off) * 0.4;
        // Hard collisions: other labels / badges, wall strokes, monumental roofs
        let hardCollided = false;
        for (let b = 0; b < usedBoxes.length; b += 1) {
          if (boxesOverlap(box, usedBoxes[b])) {
            hardCollided = true;
            penalty += boxOverlapArea(box, usedBoxes[b]) + 80;
          }
        }
        if (orientedLabelHitsWall(obstacleField, oriented, 2.4 * scaleComp)) {
          hardCollided = true;
          penalty += 160;
        }
        if (orientedLabelHitsBridge(obstacleField, oriented, 2.8 * scaleComp)) {
          hardCollided = true;
          penalty += 180;
        }
        if (orientedLabelHitsWater(obstacleField, oriented, 2.0 * scaleComp)) {
          hardCollided = true;
          penalty += 160;
        }
        const roofHits = orientedLabelRoofHits(obstacleField, oriented, 1.4 * scaleComp);
        if (roofHits > 0) {
          hardCollided = true;
          penalty += 120 * roofHits;
        }
        // Soft collision: too close to a landmark badge center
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

        if (!hardCollided && !softCollided) {
          chosen = candidate;
          break;
        }
        if (!fallback || penalty < fallback.score) {
          fallback = { placement: candidate, score: penalty };
        }
      }
      if (chosen) break;
    }

    const finalPlacement = chosen ?? (isLandmark && fallback ? fallback.placement : null);
    if (finalPlacement) {
      usedBoxes.push(inflateLabelBox(finalPlacement.box, 1.2 * scaleComp));
      seenNames.add(nameKey);
      placements.push(finalPlacement);
    }
  }

  return placements;
}

function inflateLabelBox(box: BBox, pad: number): BBox {
  return [box[0] - pad, box[1] - pad, box[2] + pad, box[3] + pad];
}
/* -------------------------------------------------------------------------- */
/* Vertical Link Helpers (Shared Canvas 2D + Headless SVG)                    */
/* -------------------------------------------------------------------------- */


export function drawStreetRailCanvas(
  ctx: CanvasRenderingContext2D,
  seg: StreetSegment,
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
  scaleComp: number,
  unitScale = 1,
): void {
  if (seg.points.length < 2) return;
  const smoothed = smoothRoutePolyline(seg.points, 4);
  const gauge = Math.max(1.4, Math.min(7.5, seg.width * 0.72));
  const railW = Math.max(0.32, Math.min(1.15, 1.05 * unitScale) * scaleComp);

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // Ballast bed
  ctx.strokeStyle = palette.railBallast;
  ctx.globalAlpha = 0.85;
  ctx.lineWidth = gauge + Math.max(1.2, 4.0 * unitScale);
  ctx.beginPath();
  traceLine(ctx, smoothed);
  ctx.stroke();

  // Ties / sleepers
  ctx.globalAlpha = 0.92;
  if (theme.id === 'modern-atlas' && !palette.isUnderworld) {
    ctx.strokeStyle = palette.railColor;
    ctx.lineWidth = Math.max(1.1, gauge * 0.65);
    ctx.beginPath();
    traceLine(ctx, smoothed);
    ctx.stroke();

    ctx.strokeStyle = palette.railTieColor;
    ctx.lineWidth = Math.max(0.55, gauge * 0.36);
    ctx.setLineDash([Math.max(2.2, 6 * unitScale), Math.max(2.2, 6 * unitScale)]);
    ctx.lineCap = 'butt';
    ctx.beginPath();
    traceLine(ctx, smoothed);
    ctx.stroke();
    ctx.setLineDash([]);
  } else {
    const tieSpacing = Math.max(2.4, gauge * 2.0);
    const tieHalf = gauge * 0.9;
    const ties = sampleRouteAlongArc(smoothed, tieSpacing, tieSpacing * 0.5);
    ctx.strokeStyle = palette.railTieColor;
    ctx.lineWidth = Math.max(0.28, railW * 0.92);
    ctx.beginPath();
    for (let i = 0; i < ties.length; i += 1) {
      const t = ties[i];
      ctx.moveTo(
        t.point[0] - t.normal[0] * tieHalf,
        t.point[1] - t.normal[1] * tieHalf,
      );
      ctx.lineTo(
        t.point[0] + t.normal[0] * tieHalf,
        t.point[1] + t.normal[1] * tieHalf,
      );
    }
    ctx.stroke();

    const leftRail = offsetPolyline(smoothed, gauge * 0.46);
    const rightRail = offsetPolyline(smoothed, -gauge * 0.46);
    ctx.strokeStyle = palette.railColor;
    ctx.lineWidth = railW;
    ctx.beginPath();
    traceLine(ctx, leftRail);
    ctx.stroke();
    ctx.beginPath();
    traceLine(ctx, rightRail);
    ctx.stroke();
  }

  ctx.restore();
}

/**
 * Renders subtle paved curb-fillet junction aprons (`layout.junctions`) and circular
 * dead-end turning heads (`layout.culDeSacs`) produced by `RoadGraph`.
 */
export function drawJunctionFilletsAndCulDeSacsCanvas(
  ctx: CanvasRenderingContext2D,
  layout: StreetLayoutScene,
  palette: StreetLayoutPalette,
  unitScale = 1,
  clipBounds?: BBox,
): void {
  const junctions = layout.junctions;
  const culDeSacs = layout.culDeSacs;
  const hasJ = Array.isArray(junctions) && junctions.length > 0;
  const hasC = Array.isArray(culDeSacs) && culDeSacs.length > 0;
  if (!hasJ && !hasC) return;

  const casingDelta = Math.max(0.45, 1.55 * unitScale);
  const minX = clipBounds ? clipBounds[0] - 32 : -Infinity;
  const minY = clipBounds ? clipBounds[1] - 32 : -Infinity;
  const maxX = clipBounds ? clipBounds[2] + 32 : Infinity;
  const maxY = clipBounds ? clipBounds[3] + 32 : Infinity;

  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  // 1. Splayed curb-fillet junction aprons sized strictly proportional to actual road width
  //    (zero oversized 1.8u circular bubbles stamping over narrow alley corners!)
  if (hasJ) {
    const visibleJ = junctions.filter((j) => {
      if (j.kind === 'cul_de_sac' || j.degree < 2) return false;
      const [x, y] = j.position;
      return x >= minX && x <= maxX && y >= minY && y <= maxY;
    });
    if (visibleJ.length > 0) {
      // Casing disc underneath road fills (caller invokes this BEFORE `drawPreparedCasedTier` fills!)
      ctx.fillStyle = palette.streetCasing;
      ctx.beginPath();
      for (let i = 0; i < visibleJ.length; i += 1) {
        const j = visibleJ[i];
        const baseR = j.maxHalfWidth + Math.min(j.maxHalfWidth * 0.25, 0.30);
        const r = Math.max(0.2, baseR + Math.min(casingDelta * 0.4, j.maxHalfWidth * 0.32));
        ctx.moveTo(j.position[0] + r, j.position[1]);
        ctx.arc(j.position[0], j.position[1], r, 0, Math.PI * 2);
      }
      ctx.fill('nonzero');

      // Paved interior apron merging incident branches cleanly
      ctx.fillStyle = palette.streetFill;
      ctx.beginPath();
      for (let i = 0; i < visibleJ.length; i += 1) {
        const j = visibleJ[i];
        const r = Math.max(0.18, j.maxHalfWidth + Math.min(j.maxHalfWidth * 0.25, 0.30));
        ctx.moveTo(j.position[0] + r, j.position[1]);
        ctx.arc(j.position[0], j.position[1], r, 0, Math.PI * 2);
      }
      ctx.fill('nonzero');
    }
  }

  // 2. Circular cul-de-sac turning heads (from both `culDeSacs` and `junctions`)
  const heads: Array<{ position: Vec2; radius: number }> = [];
  if (hasC) {
    for (let i = 0; i < culDeSacs.length; i += 1) {
      const c = culDeSacs[i];
      if (c.position[0] >= minX && c.position[0] <= maxX && c.position[1] >= minY && c.position[1] <= maxY) {
        heads.push({ position: c.position, radius: Math.max(2.6, c.radius) });
      }
    }
  } else if (hasJ) {
    for (let i = 0; i < junctions.length; i += 1) {
      const j = junctions[i];
      if (j.kind !== 'cul_de_sac') continue;
      if (j.position[0] >= minX && j.position[0] <= maxX && j.position[1] >= minY && j.position[1] <= maxY) {
        heads.push({ position: j.position, radius: Math.max(2.6, j.turnaroundRadius ?? j.maxHalfWidth * 2.1) });
      }
    }
  }

  if (heads.length > 0) {
    ctx.fillStyle = palette.alleyCasing;
    ctx.beginPath();
    for (let i = 0; i < heads.length; i += 1) {
      const h = heads[i];
      const r = h.radius + casingDelta * 0.55;
      ctx.moveTo(h.position[0] + r, h.position[1]);
      ctx.arc(h.position[0], h.position[1], r, 0, Math.PI * 2);
    }
    ctx.fill('nonzero');

    ctx.fillStyle = palette.alleyFill;
    ctx.beginPath();
    for (let i = 0; i < heads.length; i += 1) {
      const h = heads[i];
      ctx.moveTo(h.position[0] + h.radius, h.position[1]);
      ctx.arc(h.position[0], h.position[1], h.radius, 0, Math.PI * 2);
    }
    ctx.fill('nonzero');

    // Subtle central landscaped turning island on generous cul-de-sacs
    ctx.fillStyle = palette.treeCanopyLight;
    ctx.globalAlpha = 0.72;
    ctx.beginPath();
    let hasIsland = false;
    for (let i = 0; i < heads.length; i += 1) {
      const h = heads[i];
      if (h.radius < 4.8 * Math.max(0.6, unitScale)) continue;
      const ir = h.radius * 0.34;
      ctx.moveTo(h.position[0] + ir, h.position[1]);
      ctx.arc(h.position[0], h.position[1], ir, 0, Math.PI * 2);
      hasIsland = true;
    }
    if (hasIsland) ctx.fill('nonzero');
    ctx.globalAlpha = 1;
  }

  ctx.restore();
}


export function drawDistrictLabelsCanvas(
  ctx: CanvasRenderingContext2D,
  districts: readonly PlacedDistrictLabelItem[],
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
  scaleComp: number,
): void {
  if (districts.length === 0) return;
  const family =
    theme.id === 'modern-atlas'
      ? theme.typography.sansFamily
      : CLASSICAL_SERIF_FONT;

  ctx.save();
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  for (let i = 0; i < districts.length; i += 1) {
    const item = districts[i];
    const text = item.label.name.trim();
    if (!text) continue;
    const spacing = resolveDistrictLabelTracking(text, scaleComp);
    ctx.font = `700 ${item.fontSize}px ${family}`;

    const chars = Array.from(text);
    const widths = chars.map((ch) => ctx.measureText(ch).width);
    const totalW =
      widths.reduce((acc, cw) => acc + cw, 0) + spacing * Math.max(0, chars.length - 1);
    const startX = item.position[0] - totalW * 0.5;
    const y = item.position[1];

    ctx.textAlign = 'left';
    // Wide, ultra-soft parchment halo so district typography floats effortlessly over dense city fabric
    ctx.strokeStyle = palette.districtLabelHalo;
    ctx.lineWidth = Math.max(1.2, 5.4 * scaleComp);
    ctx.globalAlpha = 0.62;
    let cursor = startX;
    for (let k = 0; k < chars.length; k += 1) {
      ctx.strokeText(chars[k], cursor, y);
      cursor += widths[k] + spacing;
    }
    ctx.globalAlpha = 0.96;
    ctx.lineWidth = Math.max(0.85, 3.6 * scaleComp);
    cursor = startX;
    for (let k = 0; k < chars.length; k += 1) {
      ctx.strokeText(chars[k], cursor, y);
      cursor += widths[k] + spacing;
    }
    ctx.globalAlpha = 1;

    ctx.fillStyle = palette.districtLabelFill;
    cursor = startX;
    for (let k = 0; k < chars.length; k += 1) {
      ctx.fillText(chars[k], cursor, y);
      cursor += widths[k] + spacing;
    }
  }

  ctx.restore();
}

/**
 * Renders elevated monumental bridges, viaducts, and grand avenues in a dedicated
 * top-of-geometry pass on Canvas 2D: soft drop shadow onto river/roofs, wide pale
 * marble/platinum stone deck, stone balustrades + rhythmic piers, symmetric
 * semicircular mid-span overlook balconies, and bold tangent-aligned deck title.
 */
export function drawMonumentalStreetsCanvas(
  ctx: CanvasRenderingContext2D,
  streets: readonly StreetSegment[],
  p11: WallCourtyardThemeColors,
  theme: ThemeTokens,
  scaleComp: number,
  unitScale = 1,
): void {
  const monumental = streets.filter(
    (s) => isElevatedMonumentalStreet(s) && s.points.length >= 2,
  );
  if (monumental.length === 0) return;

  const streetFamily =
    theme.id === 'modern-atlas'
      ? theme.typography.sansFamily
      : CLASSICAL_SERIF_FONT;

  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'butt';

  for (let i = 0; i < monumental.length; i += 1) {
    const seg = monumental[i];
    const smoothed = smoothRoutePolyline(seg.points, 5);
    if (smoothed.length < 2) continue;

    const isElevated =
      Boolean(seg.elevated) || seg.style === 'monumental_bridge' || seg.style === 'viaduct';
    const deckW = Math.max(isElevated ? 6.5 : 5.5, seg.width);
    const geom = computeMonumentalBridgeGeometry(smoothed, deckW, unitScale);
    const parapetOff = geom.halfWidth + Math.max(0.55, 0.95 * unitScale);
    const shX = isElevated ? Math.max(2.6, 5.2 * unitScale) : Math.max(1.2, 2.2 * unitScale);
    const shY = isElevated ? Math.max(3.2, 6.4 * unitScale) : Math.max(1.5, 2.8 * unitScale);
    const leftEdge = offsetPolyline(smoothed, parapetOff);
    const rightEdge = offsetPolyline(smoothed, -parapetOff);

    // 1. Soft elevated drop shadow cast onto underlying river / streets (suppressed for ground-level grand avenues)
    if (isElevated) {
      ctx.save();
      ctx.strokeStyle = p11.monumentalShadow;
      ctx.fillStyle = p11.monumentalShadow;
      ctx.globalAlpha = 0.56;
      ctx.lineWidth = deckW + Math.max(1.6, 3.2 * unitScale);
      ctx.beginPath();
      traceLine(
        ctx,
        smoothed.map((p) => [p[0] + shX, p[1] + shY] as Vec2),
      );
      ctx.stroke();
      if (geom.totalLength >= deckW * 2.2) {
        for (const side of [-1, 1] as const) {
          const ocx = geom.midpoint[0] + geom.normal[0] * geom.halfWidth * side + shX;
          const ocy = geom.midpoint[1] + geom.normal[1] * geom.halfWidth * side + shY;
          ctx.beginPath();
          ctx.arc(ocx, ocy, geom.overlookRadius, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.restore();
    }

    // 2. Outer parapet stone casing
    ctx.strokeStyle = p11.monumentalParapet;
    ctx.lineWidth = deckW + Math.max(1.4, 2.8 * unitScale);
    ctx.beginPath();
    traceLine(ctx, smoothed);
    ctx.stroke();

    // 3. Symmetric semicircular mid-span overlook balconies (filled beneath inner deck blend)
    if (isElevated && geom.totalLength >= deckW * 2.2) {
      for (const side of [-1, 1] as const) {
        const ocx = geom.midpoint[0] + geom.normal[0] * geom.halfWidth * side;
        const ocy = geom.midpoint[1] + geom.normal[1] * geom.halfWidth * side;
        ctx.fillStyle = p11.monumentalDeck;
        ctx.strokeStyle = p11.monumentalParapet;
        ctx.lineWidth = Math.max(0.75, 1.55 * unitScale);
        ctx.beginPath();
        ctx.arc(ocx, ocy, geom.overlookRadius, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();

        // Delicate stone balustrade inner trim ring on overlook balcony
        ctx.strokeStyle = p11.monumentalDeckSeam;
        ctx.lineWidth = Math.max(0.35, 0.72 * unitScale);
        ctx.beginPath();
        ctx.arc(ocx, ocy, Math.max(1.2, geom.overlookRadius * 0.72), 0, Math.PI * 2);
        ctx.stroke();
      }
    }

    // 4. Wide pale platinum / warm marble stone deck
    ctx.strokeStyle = p11.monumentalDeck;
    ctx.lineWidth = deckW;
    ctx.beginPath();
    traceLine(ctx, smoothed);
    ctx.stroke();

    // 5. Subtle center ceremonial stone seam / paving bands
    ctx.strokeStyle = p11.monumentalDeckSeam;
    ctx.lineWidth = Math.max(0.35, 0.8 * unitScale);
    ctx.setLineDash([Math.max(2.4, 6.2 * unitScale), Math.max(1.8, 4.4 * unitScale)]);
    ctx.beginPath();
    traceLine(ctx, smoothed);
    ctx.stroke();
    ctx.setLineDash([]);

    // 6. Crisp stone balustrades / parapets along both edges
    ctx.strokeStyle = p11.monumentalParapet;
    ctx.lineWidth = Math.max(0.55, 1.15 * unitScale);
    ctx.beginPath();
    traceLine(ctx, leftEdge);
    traceLine(ctx, rightEdge);
    ctx.stroke();

    // 7. Rhythmic bridge piers / stone balusters spaced cleanly along deck
    if (geom.piers.length > 0) {
      const pierR = Math.max(0.75, Math.min(2.8, deckW * 0.16));
      for (let pi = 0; pi < geom.piers.length; pi += 1) {
        const pier = geom.piers[pi];
        if (pier.isMidOverlook && isElevated) continue;
        for (const side of [-1, 1] as const) {
          const px = pier.point[0] + pier.normal[0] * parapetOff * side;
          const py = pier.point[1] + pier.normal[1] * parapetOff * side;
          ctx.fillStyle = p11.monumentalPier;
          ctx.strokeStyle = p11.monumentalParapet;
          ctx.lineWidth = Math.max(0.32, 0.72 * unitScale);
          ctx.beginPath();
          ctx.arc(px, py, pierR, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
      }
    }

    // 8. End abutment stone plazas / pylons framing bridge approaches
    if (isElevated) {
      for (const endIdx of [0, smoothed.length - 1] as const) {
        const endPt = smoothed[endIdx];
        const nextPt = endIdx === 0 ? smoothed[1] : smoothed[smoothed.length - 2];
        const dx = endPt[0] - nextPt[0];
        const dy = endPt[1] - nextPt[1];
        const len = Math.max(1e-6, Math.hypot(dx, dy));
        const nx = -dy / len;
        const ny = dx / len;
        const pylonR = Math.max(1.1, Math.min(3.2, deckW * 0.2));
        for (const side of [-1, 1] as const) {
          const px = endPt[0] + nx * parapetOff * side;
          const py = endPt[1] + ny * parapetOff * side;
          ctx.fillStyle = p11.monumentalPier;
          ctx.strokeStyle = p11.monumentalParapet;
          ctx.lineWidth = Math.max(0.36, 0.85 * unitScale);
          ctx.fillRect(px - pylonR, py - pylonR, pylonR * 2, pylonR * 2);
          ctx.strokeRect(px - pylonR, py - pylonR, pylonR * 2, pylonR * 2);
        }
      }
    }

    // 9. Smooth tangent-aligned monumental street / bridge name along deck centerline
    const cleanName = (seg.name ?? '').trim();
    if (cleanName && geom.totalLength >= 24) {
      const angleRad = normalizeUprightAngleRad(geom.angleRad);
      const fontSize = Math.max(2.0, Math.min(13.5 * scaleComp, Math.max(9.8 * scaleComp, deckW * 0.72)));
      ctx.save();
      ctx.translate(geom.midpoint[0], geom.midpoint[1]);
      ctx.rotate(angleRad);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = `700 ${fontSize}px ${streetFamily}`;
      ctx.strokeStyle = p11.monumentalLabelHalo;
      ctx.lineWidth = Math.max(0.9, 3.8 * scaleComp);
      ctx.strokeText(cleanName, 0, 0);
      ctx.fillStyle = p11.monumentalLabelFill;
      ctx.fillText(cleanName, 0, 0);
      ctx.restore();
    }
  }

  ctx.restore();
}


export function drawStreetLayoutBoundaryAnchors(
  ctx: CanvasRenderingContext2D,
  anchors: readonly BoundaryAnchor[],
  layout: StreetLayoutScene,
  sceneWidth: number,
  sceneHeight: number,
  theme: ThemeTokens,
  viewportScale = 1,
): void {
  if (!anchors.length) return;
  const safeScale = Math.max(0.35, Number.isFinite(viewportScale) ? viewportScale : 1);
  const inv = 1 / Math.pow(safeScale, 0.55);
  const fontSize = Math.max(9.2, Math.min(12.2, 10.6 * inv));

  const isDark = theme.isDark || isUnderworldStreetLayout(layout);
  const pillBg = isDark ? 'rgba(20, 26, 38, 0.9)' : 'rgba(244, 234, 210, 0.93)';
  const pillBorder = isDark ? '#c8a566' : '#6c5035';
  const textFill = isDark ? '#f2e5c6' : '#2f1e10';
  const family = theme.id === 'modern-atlas' ? theme.typography.sansFamily : CLASSICAL_SERIF_FONT;

  ctx.save();
  ctx.font = `600 ${fontSize}px ${family}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  const plaques = solveStreetLayoutBoundaryAnchorPlaques(
    anchors,
    layout,
    sceneWidth,
    sceneHeight,
    {
      invScale: inv,
      measureTextWidth: (label) => ctx.measureText(label).width,
    },
  );

  for (let i = 0; i < plaques.length; i += 1) {
    const p = plaques[i];

    // Delicate parchment plaque with sepia border (never modern plastic pill!)
    ctx.fillStyle = pillBg;
    ctx.strokeStyle = pillBorder;
    ctx.lineWidth = Math.max(0.75, 1.15 * inv);
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(p.x0, p.y0, p.pillW, p.pillH, 4 * inv);
    } else {
      ctx.rect(p.x0, p.y0, p.pillW, p.pillH);
    }
    ctx.fill();
    ctx.stroke();

    // Inner hairline copperplate rule
    ctx.strokeStyle = pillBorder;
    ctx.globalAlpha = 0.32;
    ctx.lineWidth = Math.max(0.35, 0.55 * inv);
    ctx.strokeRect(
      p.x0 + 2.2 * inv,
      p.y0 + 2.2 * inv,
      p.pillW - 4.4 * inv,
      p.pillH - 4.4 * inv,
    );
    ctx.globalAlpha = 1;

    ctx.fillStyle = textFill;
    ctx.fillText(p.text, p.cx, p.cy + 0.3 * inv);
  }

  ctx.restore();
}

/**
 * Draws rhythmic double-row boulevard street trees (`treeAllee: true` or wide boulevards
 * in Haussmann/Baroque/Modern cities) flanking both verges with soft SE shadows.
 */
export function drawTreeAlleesCanvas(
  ctx: CanvasRenderingContext2D,
  layout: StreetLayoutScene,
  palette: StreetLayoutPalette,
  unitScale = 1,
  clipBounds?: BBox,
): void {
  const streets = layout.streets;
  if (!streets || streets.length === 0) return;
  const isAlleeMorph =
    layout.morphology === 'haussmann_baroque' ||
    layout.morphology === 'modern_metropolis';
  const minX = clipBounds ? clipBounds[0] - 24 : -Infinity;
  const minY = clipBounds ? clipBounds[1] - 24 : -Infinity;
  const maxX = clipBounds ? clipBounds[2] + 24 : Infinity;
  const maxY = clipBounds ? clipBounds[3] + 24 : Infinity;

  const treePositions: Array<{ x: number; y: number; r: number }> = [];
  for (let i = 0; i < streets.length; i += 1) {
    const st = streets[i];
    if (!st.points || st.points.length < 2) continue;
    const drawAllee =
      st.treeAllee === true ||
      (isAlleeMorph && st.kind === 'arterial' && st.width >= 4.2 && !st.elevated);
    if (!drawAllee) continue;

    const smoothed = smoothRoutePolyline(st.points, 2);
    const spacing = Math.max(9.5, Math.min(20, st.width * 2.15 + 6 * unitScale));
    const offset = st.width * 0.5 + Math.max(1.4, 2.3 * unitScale);
    const r = Math.max(1.25, Math.min(3.4, 2.8 * Math.max(0.45, unitScale) + st.width * 0.14));
    const samples = sampleRouteAlongArc(smoothed, spacing, spacing * 0.5);
    for (let s = 0; s < samples.length; s += 1) {
      const sp = samples[s];
      for (const side of [-1, 1] as const) {
        const tx = sp.point[0] + sp.normal[0] * offset * side;
        const ty = sp.point[1] + sp.normal[1] * offset * side;
        if (tx < minX || tx > maxX || ty < minY || ty > maxY) continue;
        treePositions.push({ x: tx, y: ty, r });
      }
    }
  }
  if (treePositions.length === 0) return;

  ctx.save();
  ctx.fillStyle = palette.treeShadow;
  ctx.beginPath();
  const shOff = Math.max(0.55, 1.4 * unitScale);
  for (let i = 0; i < treePositions.length; i += 1) {
    const t = treePositions[i];
    ctx.moveTo(t.x + shOff + t.r, t.y + shOff);
    ctx.arc(t.x + shOff, t.y + shOff, t.r, 0, Math.PI * 2);
  }
  ctx.fill('nonzero');

  ctx.fillStyle = palette.treeAvenueFill;
  ctx.beginPath();
  for (let i = 0; i < treePositions.length; i += 1) {
    const t = treePositions[i];
    ctx.moveTo(t.x + t.r, t.y);
    ctx.arc(t.x, t.y, t.r, 0, Math.PI * 2);
  }
  ctx.fill('nonzero');

  ctx.fillStyle = palette.treeCanopyLight;
  ctx.globalAlpha = 0.52;
  ctx.beginPath();
  for (let i = 0; i < treePositions.length; i += 1) {
    const t = treePositions[i];
    const hr = t.r * 0.58;
    const hx = t.x - t.r * 0.2;
    const hy = t.y - t.r * 0.2;
    ctx.moveTo(hx + hr, hy);
    ctx.arc(hx, hy, hr, 0, Math.PI * 2);
  }
  ctx.fill('nonzero');
  ctx.restore();
}

