/**
 * World Map Studio — City Street Layout — Street Label Solver, Boundary Anchors & Canvas Pass 9–11 Typography
 *
 * Pure TypeScript, zero React dependencies.
 */

import type {
  BBox,
  BoundaryAnchor,
  StreetLayoutScene,
  StreetSegment,
  ThemeTokens,
  Vec2,
} from '../../schema';
import { smoothRoutePolyline } from '../drawRoutes';
import { estimateTextWidth } from '../labels';
import { preparedLabelWeakCache, type StreetCanvasPassContext } from './caches';
import { isElevatedMonumentalStreet } from './geometry/featureGeometry';
import {
  EMPTY_LABEL_OBSTACLE_FIELD,
  orientedLabelHitsBridge,
  orientedLabelHitsWall,
  orientedLabelHitsWater,
  orientedLabelRoofHits,
  type LabelObstacleField,
  type OrientedLabelBox,
} from './geometry/labelObstacles';
import {
  resolveDistrictLabelTracking,
  solveMegacityLabels,
  solveStreetLayoutBoundaryAnchorPlaques,
  type PlacedDistrictLabelItem,
} from './geometry/labelPlacement';
import { CLASSICAL_SERIF_FONT } from './geometry/lod';
import { drawVerticalLinkCanvas } from './landmarksCanvas';
import { isUnderworldStreetLayout, type StreetLayoutPalette } from './palette';
import {
  boxesOverlap,
  boxOverlapArea,
  normalizeUprightAngleRad,
  type StreetLabelPlacement,
} from './sharedGeometry';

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

function drawDistrictLabelsCanvas(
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
 * Renders a lower/adjacent city floor (`StreetLayoutScene`) in crisp ghosted
 * blueprint wireframe style so users editing `2F` / `3F` / `B1` with Onion Skin
 * enabled immediately see exact alignment of lower city walls, arterial avenues,
 * landmarks, and vertical stairways/elevators.
 */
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

  // Clear floating top toolbar + atlas breadcrumb strip at default fit zoom (~85–95%)
  // without mutating underlying doc anchor geometry or invading the central city fabric.
  const minVisualTopY0 = Math.min(
    sceneHeight * 0.22,
    Math.max(118, 118 / Math.min(1, safeScale)),
  );
  const adjustedPlaques = plaques.map((p) => {
    if (p.y0 < minVisualTopY0) {
      const dy = minVisualTopY0 - p.y0;
      return { ...p, y0: minVisualTopY0, cy: p.cy + dy };
    }
    return p;
  });
  const plaqueGap = 4 * inv;
  for (let i = 0; i < adjustedPlaques.length; i += 1) {
    let cur = adjustedPlaques[i];
    for (let j = 0; j < i; j += 1) {
      const prev = adjustedPlaques[j];
      const overlapX = cur.x0 < prev.x0 + prev.pillW + plaqueGap && cur.x0 + cur.pillW + plaqueGap > prev.x0;
      const overlapY = cur.y0 < prev.y0 + prev.pillH + plaqueGap && cur.y0 + cur.pillH + plaqueGap > prev.y0;
      if (overlapX && overlapY) {
        const nextY0 = Math.min(sceneHeight - cur.pillH - 8 * inv, prev.y0 + prev.pillH + plaqueGap);
        const dy = nextY0 - cur.y0;
        cur = { ...cur, y0: nextY0, cy: cur.cy + dy };
        adjustedPlaques[i] = cur;
      }
    }
  }

  for (let i = 0; i < adjustedPlaques.length; i += 1) {
    const p = adjustedPlaques[i];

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

/** Pass 9–11: Global zero-overlap typography solver, vertical connectivity links & curved street names. */
export function renderCityLabelsAndLinksPass(pass: StreetCanvasPassContext): void {
  const {
    ctx,
    layout,
    theme,
    options,
    palette,
    labelScaleComp,
    w,
    h,
    landmarks,
  } = pass;
  // 9. Global Zero-Overlap Typography Solver (Landmarks + Vertical Links + District Labels + Streets)
  //    Cached per layout & rounded scaleComp so panning and LOD 1 zooming skip greedy solving in O(1)!
  let overrideKey = '';
  if (options.landmarkNameOverrides && options.landmarkNameOverrides.size > 0) {
    const partsKey: string[] = [];
    options.landmarkNameOverrides.forEach((val, key) => {
      partsKey.push(`${key}=${val}`);
    });
    partsKey.sort();
    overrideKey = partsKey.join(';');
  }
  const labelCacheKey =
    `${Math.round(w)}|${Math.round(h)}|${Math.round(labelScaleComp * 200)}|` +
    `${layout.streets.length}|${layout.blocks.length}|${landmarks.length}|` +
    `${layout.districtLabels?.length ?? 0}|${layout.verticalLinks?.length ?? 0}|${overrideKey}`;
  let cachedLabels = preparedLabelWeakCache.get(layout);
  if (!cachedLabels || cachedLabels.key !== labelCacheKey) {
    const solved = solveMegacityLabels(layout, {
      sceneWidth: w,
      sceneHeight: h,
      scaleComp: labelScaleComp,
      nameOverrides: options.landmarkNameOverrides,
    });
    const solvedStreets =
      layout.streets.length > 0
        ? computeStreetLabelPlacements(
            layout.streets,
            solved.obstacleBoxes,
            solved.landmarkCenters,
            labelScaleComp,
            solved.obstacleField,
          )
        : [];
    cachedLabels = {
      key: labelCacheKey,
      labelSolution: solved,
      streetLabels: solvedStreets,
    };
    preparedLabelWeakCache.set(layout, cachedLabels);
  }
  const { labelSolution, streetLabels } = cachedLabels;

  // 9a. Subtle low-saturation Chinese district labels (below landmark badges & titles, guaranteed non-overlapping)
  if (labelSolution.districts.length > 0) {
    drawDistrictLabelsCanvas(ctx, labelSolution.districts, palette, theme, labelScaleComp);
  }

  // 9b. Classical serif landmark titles with wide ultra-soft parchment halo
  //     (ZERO engineering leader lines, ZERO clunky rectangular callout boxes!)
  if (landmarks.length > 0) {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const labelFontFamily =
      theme.id === 'modern-atlas'
        ? theme.typography.sansFamily
        : CLASSICAL_SERIF_FONT;

    for (let i = 0; i < labelSolution.landmarks.length; i += 1) {
      const item = labelSolution.landmarks[i];
      ctx.font = `${item.fontWeight} ${item.fontSize}px ${labelFontFamily}`;
      // Soft outer wide parchment aura + inner halo so ink typography floats effortlessly over dense city fabric
      ctx.strokeStyle = palette.landmarkLabelHalo;
      ctx.globalAlpha = 0.62;
      ctx.lineWidth = Math.max(1.1, 5.6 * labelScaleComp);
      ctx.strokeText(item.displayName, item.anchor[0], item.anchor[1]);
      ctx.globalAlpha = 0.96;
      ctx.lineWidth = Math.max(0.7, 3.6 * labelScaleComp);
      ctx.strokeText(item.displayName, item.anchor[0], item.anchor[1]);
      ctx.globalAlpha = 1;
      ctx.fillStyle = palette.landmarkLabelFill;
      ctx.fillText(item.displayName, item.anchor[0], item.anchor[1]);
    }

    ctx.restore();
  }

  // 10. Vertical Connectivity Facilities (`stairway` / `elevator` / `ramp` / `portal`)
  if (labelSolution.verticalLinks.length > 0) {
    for (let i = 0; i < labelSolution.verticalLinks.length; i += 1) {
      drawVerticalLinkCanvas(
        ctx,
        labelSolution.verticalLinks[i],
        palette,
        theme,
        labelScaleComp,
      );
    }
  }

  // 11. Upright Tangent-Aligned Curved Street Names (`street.name`, `isLandmarkStreet`)
  if (streetLabels.length > 0) {
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    const streetFamily =
      theme.id === 'modern-atlas'
        ? theme.typography.sansFamily
        : CLASSICAL_SERIF_FONT;

    for (let i = 0; i < streetLabels.length; i += 1) {
      const sl = streetLabels[i];
      ctx.save();
      ctx.translate(sl.position[0], sl.position[1]);
      ctx.rotate(sl.angleRad);
      ctx.font = `${sl.isLandmarkStreet ? 'italic 600' : 'italic 500'} ${sl.fontSize}px ${streetFamily}`;
      const baseAlpha = sl.isLandmarkStreet ? 0.96 : 0.86;
      ctx.strokeStyle = palette.streetLabelHalo;
      ctx.globalAlpha = 0.58;
      ctx.lineWidth = Math.max(0.85, 4.6 * labelScaleComp);
      ctx.strokeText(sl.name, 0, 0);
      ctx.globalAlpha = baseAlpha;
      ctx.lineWidth = Math.max(0.5, 3.0 * labelScaleComp);
      ctx.strokeText(sl.name, 0, 0);
      ctx.fillStyle = palette.streetLabelFill;
      ctx.fillText(sl.name, 0, 0);
      ctx.restore();
    }

    ctx.restore();
  }
}
