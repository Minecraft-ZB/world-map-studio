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
import { preparedLabelWeakCache, type StreetCanvasPassContext } from './caches';
import {
  CityLabelOccupancyGrid,
  EMPTY_LABEL_OBSTACLE_FIELD,
  type LabelObstacleField,
} from './geometry/labelObstacles';
import {
  resolveDistrictLabelTracking,
  solveMegacityLabels,
  solveStreetLayoutBoundaryAnchorPlaques,
  solveStreetLabelsOnGrid,
  stripDistrictLabelBrackets,
  type PlacedDistrictLabelItem,
} from './geometry/labelPlacement';
import { CLASSICAL_SERIF_FONT } from './geometry/lod';
import { drawVerticalLinkCanvas } from './landmarksCanvas';
import { isUnderworldStreetLayout, type StreetLayoutPalette } from './palette';
import { type StreetLabelPlacement } from './sharedGeometry';

/**
 * Computes upright tangent-aligned placements for named street segments (`street.name`),
 * prioritizing `isLandmarkStreet` / `arterial` -> `street` -> `alley` -> waterfront/quay
 * while enforcing strict zero overlap (`overlap === 0`) against the unified occupancy grid.
 * Shared 1:1 between Canvas 2D and SVG export.
 */
export function computeStreetLabelPlacements(
  streets: readonly StreetSegment[],
  obstacleBoxes: readonly BBox[] = [],
  landmarkCenters: readonly Vec2[] = [],
  scaleComp = 1,
  obstacleField: LabelObstacleField = EMPTY_LABEL_OBSTACLE_FIELD,
): StreetLabelPlacement[] {
  if (streets.length === 0) return [];
  const grid = new CityLabelOccupancyGrid(64);
  grid.registerAll(obstacleBoxes);
  return solveStreetLabelsOnGrid(streets, grid, landmarkCenters, scaleComp, obstacleField);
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
    const text = stripDistrictLabelBrackets(item.label.name);
    if (!text) continue;
    const spacing = resolveDistrictLabelTracking(text, scaleComp);
    ctx.font = `600 ${item.fontSize}px ${family}`;

    const chars = Array.from(text);
    const widths = chars.map((ch) => ctx.measureText(ch).width);
    const totalW =
      widths.reduce((acc, cw) => acc + cw, 0) + spacing * Math.max(0, chars.length - 1);
    const startX = item.position[0] - totalW * 0.5;
    const y = item.position[1];

    ctx.textAlign = 'left';
    // Wide, ultra-soft parchment halo so spacious classical serif district titles float effortlessly over city fabric
    ctx.strokeStyle = palette.districtLabelHalo;
    ctx.lineWidth = Math.max(1.25, 5.8 * scaleComp);
    ctx.globalAlpha = 0.68;
    let cursor = startX;
    for (let k = 0; k < chars.length; k += 1) {
      ctx.strokeText(chars[k], cursor, y);
      cursor += widths[k] + spacing;
    }
    ctx.globalAlpha = 0.96;
    ctx.lineWidth = Math.max(0.85, 3.8 * scaleComp);
    cursor = startX;
    for (let k = 0; k < chars.length; k += 1) {
      ctx.strokeText(chars[k], cursor, y);
      cursor += widths[k] + spacing;
    }
    ctx.globalAlpha = 0.92;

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
      solved.streets ??
      (layout.streets.length > 0
        ? computeStreetLabelPlacements(
            layout.streets,
            solved.obstacleBoxes,
            solved.landmarkCenters,
            labelScaleComp,
            solved.obstacleField,
          )
        : []);
    cachedLabels = {
      key: labelCacheKey,
      labelSolution: solved,
      streetLabels: solvedStreets,
    };
    preparedLabelWeakCache.set(layout, cachedLabels);
  }
  const { labelSolution, streetLabels } = cachedLabels;

  for (const {name,at,angle,size,water} of labelSolution.linear) {
    ctx.save();
    ctx.translate(...at);
    ctx.rotate(angle);
    ctx.textAlign='center';
    ctx.textBaseline='middle';
    ctx.font='600 '+size+'px '+CLASSICAL_SERIF_FONT;
    ctx.strokeStyle = water && !theme.isDark ? '#c2d8db' : palette.districtLabelHalo;
    ctx.lineWidth = size * 0.31;
    ctx.lineJoin = 'round';
    ctx.strokeText(name,0,0);
    ctx.fillStyle = water && !theme.isDark ? '#36546a' : palette.districtLabelFill;
    ctx.fillText(name,0,0);
    ctx.restore();
  }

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
