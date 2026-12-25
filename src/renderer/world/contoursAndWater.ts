/**
 * World Map Studio — World Canvas Renderer — Elevation/Bathymetry Contours, Rivers, Lakes & Coastlines
 *
 * Pure TypeScript, zero React dependencies.
 */

import type {
  LayerVisibility,
  RenderedRiver,
  RenderScene,
  ThemeTokens,
  Vec2,
} from '../../schema';
import { selectContourElevationLabels } from '../drawSymbols';
import {
  clamp,
  isPointInPaddedBounds,
  traceLandmassPaths,
  tracePolygonRing,
  traceRoundedPillPath,
  type DrawContoursOptions,
} from './shared';
import {
  extractContourSegments,
  resolveBathymetryContourColor,
  resolveElevationContourColor,
} from './terrainPalettes';

/**
 * Renders color-coded multi-level smoothed topographic land elevation contours
 * (`scene.elevationContours`: emerald lowland -> amber foothill -> burnt ochre ->
 * deep terracotta -> alpine plum-brown with outer halo, downhill hachure ticks `示坡线`,
 * and high-contrast pill-backed upright elevation numbers) alongside graduated marine-blue
 * ocean isobath contours (`scene.bathymetry.contourSegments`).
 * Works seamlessly both as a standalone vector contour map AND over any 70MB backdrop artwork.
 */
export function renderElevationAndBathymetryContoursToContext(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  viewportScale = 1,
  options: DrawContoursOptions = {},
): void {
  const safeScale =
    Number.isFinite(viewportScale) && viewportScale > 0 ? viewportScale : 1;
  const invScale = 1 / clamp(safeScale, 0.35, 16);
  const clipBounds = options.visibleWorldBounds;
  const hasBackdrop = options.hasBackdrop === true;
  const drawLabels = options.drawLabels !== false;
  const pad = clipBounds ? 64 / Math.max(0.5, safeScale) : 0;
  const isTracing = theme.id === 'tracing-overlay';
  const contrastHalo = theme.isDark
    ? 'rgba(6, 11, 22, 0.88)'
    : 'rgba(255, 253, 248, 0.88)';
  const softHalo = theme.isDark
    ? 'rgba(6, 11, 22, 0.56)'
    : 'rgba(255, 253, 248, 0.62)';

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // 1. Graduated Marine-Blue Ocean Bathymetry Isobaths (`scene.bathymetry.contourSegments`)
  const bathyContours = scene.bathymetry?.contourSegments;
  if (bathyContours && bathyContours.length > 0) {
    for (let c = 0; c < bathyContours.length; c += 1) {
      const level = bathyContours[c];
      if (!level.segments.length) continue;
      const isMajor = c % 2 === 0 || level.depthMeters >= 2000;
      const bandColor = resolveBathymetryContourColor(level.depthMeters, theme.isDark);
      const linePx = isMajor ? (hasBackdrop || isTracing ? 1.65 : 1.55) : (hasBackdrop || isTracing ? 1.0 : 0.92);

      ctx.beginPath();
      let segCount = 0;
      for (let s = 0; s < level.segments.length; s += 1) {
        const [a, b] = level.segments[s];
        if (
          clipBounds &&
          !isPointInPaddedBounds(a, clipBounds, pad) &&
          !isPointInPaddedBounds(b, clipBounds, pad)
        ) {
          continue;
        }
        ctx.moveTo(a[0], a[1]);
        ctx.lineTo(b[0], b[1]);
        segCount += 1;
      }
      if (segCount === 0) continue;

      if (isMajor && (hasBackdrop || isTracing || theme.isDark)) {
        ctx.globalAlpha = 1;
        ctx.strokeStyle = softHalo;
        ctx.lineWidth = (linePx + 1.4) * invScale;
        ctx.stroke();
      }

      ctx.globalAlpha = isMajor ? (hasBackdrop ? 0.95 : 0.9) : (hasBackdrop ? 0.8 : 0.74);
      ctx.strokeStyle = bandColor;
      ctx.lineWidth = linePx * invScale;
      ctx.stroke();
    }
  }

  // 2. Color-Coded Multi-Level Smoothed Land Elevation Contours (`scene.elevationContours`)
  const landContours = scene.elevationContours;
  if (landContours && landContours.length > 0) {
    const polylineIntersectsClip = (poly: readonly Vec2[]): boolean => {
      if (!clipBounds) return true;
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (let k = 0; k < poly.length; k += 1) {
        const px = poly[k][0];
        const py = poly[k][1];
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
      }
      return !(
        maxX < clipBounds[0] - pad ||
        minX > clipBounds[2] + pad ||
        maxY < clipBounds[1] - pad ||
        minY > clipBounds[3] + pad
      );
    };

    // Pass A: Minor contour lines colored by elevation band (`~0.95–1.08px` screen)
    const minorPx = hasBackdrop || isTracing ? 1.08 : 0.98;
    for (let i = 0; i < landContours.length; i += 1) {
      const level = landContours[i];
      if (level.isIndex || level.polylines.length === 0) continue;

      ctx.beginPath();
      let drawn = 0;
      for (let p = 0; p < level.polylines.length; p += 1) {
        const poly = level.polylines[p];
        if (poly.length < 2 || !polylineIntersectsClip(poly)) continue;
        ctx.moveTo(poly[0][0], poly[0][1]);
        for (let k = 1; k < poly.length; k += 1) {
          ctx.lineTo(poly[k][0], poly[k][1]);
        }
        drawn += 1;
      }
      if (drawn === 0) continue;

      const isAlpine = level.elevationMeters > 2700;
      if (hasBackdrop || isTracing || isAlpine) {
        ctx.globalAlpha = 1;
        ctx.strokeStyle = softHalo;
        ctx.lineWidth = (minorPx + 1.25) * invScale;
        ctx.stroke();
      }

      ctx.globalAlpha = hasBackdrop ? 0.88 : 0.84;
      ctx.strokeStyle = resolveElevationContourColor(level.elevationMeters, theme.isDark);
      ctx.lineWidth = minorPx * invScale;
      ctx.stroke();
    }

    // Pass B: Bold index contour lines colored by elevation band (`1.7–2.1px` screen + contrasting halo)
    for (let i = 0; i < landContours.length; i += 1) {
      const level = landContours[i];
      if (!level.isIndex || level.polylines.length === 0) continue;

      ctx.beginPath();
      let drawn = 0;
      for (let p = 0; p < level.polylines.length; p += 1) {
        const poly = level.polylines[p];
        if (poly.length < 2 || !polylineIntersectsClip(poly)) continue;
        ctx.moveTo(poly[0][0], poly[0][1]);
        for (let k = 1; k < poly.length; k += 1) {
          ctx.lineTo(poly[k][0], poly[k][1]);
        }
        drawn += 1;
      }
      if (drawn === 0) continue;

      const isAlpine = level.elevationMeters > 2700;
      const indexPx = isAlpine
        ? 2.1
        : level.elevationMeters >= 1500
          ? 1.95
          : hasBackdrop || isTracing
            ? 1.85
            : 1.7;
      const needsHalo = hasBackdrop || isTracing || theme.isDark || isAlpine;
      if (needsHalo) {
        ctx.globalAlpha = 1;
        ctx.strokeStyle = contrastHalo;
        ctx.lineWidth = (indexPx + (isAlpine ? 2.2 : 1.7)) * invScale;
        ctx.stroke();
      }

      ctx.globalAlpha = 0.98;
      ctx.strokeStyle = resolveElevationContourColor(level.elevationMeters, theme.isDark);
      ctx.lineWidth = indexPx * invScale;
      ctx.stroke();
    }

    // Pass C: Downhill Hachure Ticks (`示坡线`) pointing strictly along `downhillAngle`
    for (let i = 0; i < landContours.length; i += 1) {
      const level = landContours[i];
      const hachures = level.downhillHachures;
      if (!hachures || hachures.length === 0) continue;

      const isAlpine = level.elevationMeters > 2700;
      const tickLenWorld = (isAlpine ? 5.8 : level.isIndex ? 5.2 : 4.4) * invScale;
      const tickPx = level.isIndex ? 1.35 : 1.05;

      ctx.beginPath();
      let tickCount = 0;
      for (let h = 0; h < hachures.length; h += 1) {
        const tick = hachures[h];
        if (clipBounds && !isPointInPaddedBounds(tick.position, clipBounds, pad)) {
          continue;
        }
        const x0 = tick.position[0];
        const y0 = tick.position[1];
        const x1 = x0 + Math.cos(tick.downhillAngle) * tickLenWorld;
        const y1 = y0 + Math.sin(tick.downhillAngle) * tickLenWorld;
        ctx.moveTo(x0, y0);
        ctx.lineTo(x1, y1);
        tickCount += 1;
      }
      if (tickCount === 0) continue;

      if (hasBackdrop || isTracing || theme.isDark || isAlpine) {
        ctx.globalAlpha = 1;
        ctx.strokeStyle = contrastHalo;
        ctx.lineWidth = (tickPx + 1.4) * invScale;
        ctx.stroke();
      }

      ctx.globalAlpha = 0.96;
      ctx.strokeStyle = resolveElevationContourColor(level.elevationMeters, theme.isDark);
      ctx.lineWidth = tickPx * invScale;
      ctx.stroke();
    }
  } else {
    // Graceful fallback for legacy/synthetic scenes without pre-smoothed `elevationContours`
    const fallbackSegs = extractContourSegments(scene);
    if (fallbackSegs.length > 0) {
      ctx.globalAlpha = hasBackdrop ? 0.9 : 0.92;
      ctx.strokeStyle = resolveElevationContourColor(1200, theme.isDark);
      ctx.lineWidth = 1.25 * invScale;
      ctx.beginPath();
      for (let i = 0; i < fallbackSegs.length; i += 1) {
        const [a, b] = fallbackSegs[i];
        if (
          clipBounds &&
          !isPointInPaddedBounds(a, clipBounds, pad) &&
          !isPointInPaddedBounds(b, clipBounds, pad)
        ) {
          continue;
        }
        ctx.moveTo(a[0], a[1]);
        ctx.lineTo(b[0], b[1]);
      }
      ctx.stroke();
    }
  }

  // 3. High-contrast upright elevation numbers with band-colored pill backing (avoiding settlement labels)
  if (drawLabels) {
    const rawPlacedLabels = selectContourElevationLabels(landContours, bathyContours, {
      viewportScale: safeScale,
      visibleWorldBounds: clipBounds,
      maxLabels: 44,
    });
    const settleScaleDiv = Math.pow(safeScale, 0.55);
    const settleClearX = 46 / settleScaleDiv;
    const settleClearY = 24 / settleScaleDiv;
    const placedLabels =
      scene.settlements.length > 0
        ? rawPlacedLabels.filter((lbl) => {
            const [lx, ly] = lbl.position;
            for (let s = 0; s < scene.settlements.length; s += 1) {
              const [sx, sy] = scene.settlements[s].position;
              // Guard both settlement icon center and settlement text anchor directly below/above it
              if (
                Math.abs(lx - sx) < settleClearX &&
                ly > sy - settleClearY * 0.7 &&
                ly < sy + settleClearY * 1.35
              ) {
                return false;
              }
            }
            return true;
          })
        : rawPlacedLabels;
    if (placedLabels.length > 0) {
      const screenFontPx = clamp(10.0 * Math.pow(safeScale, 0.12), 9.2, 12.2);
      const worldFontPx = screenFontPx * invScale;
      const padX = 3.6 * invScale;
      const padY = 1.8 * invScale;
      const pillBorderW = 1.05 * invScale;
      const pillFill = theme.isDark
        ? 'rgba(9, 15, 28, 0.91)'
        : 'rgba(255, 253, 248, 0.94)';

      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = `700 ${worldFontPx}px ${theme.typography.monoFamily}`;

      for (let i = 0; i < placedLabels.length; i += 1) {
        const lbl = placedLabels[i];
        const bandColor = lbl.isBathymetry
          ? resolveBathymetryContourColor(lbl.elevationMeters, theme.isDark)
          : resolveElevationContourColor(lbl.elevationMeters, theme.isDark);
        const measuredW = ctx.measureText(lbl.text).width;
        const textW = Math.max(
          Number.isFinite(measuredW) ? measuredW : 0,
          lbl.text.length * worldFontPx * 0.58,
        );
        const pillW = textW + padX * 2;
        const pillH = worldFontPx + padY * 2;

        ctx.save();
        ctx.translate(lbl.position[0], lbl.position[1]);
        ctx.rotate(lbl.angleRad);

        traceRoundedPillPath(
          ctx,
          -pillW * 0.5,
          -pillH * 0.5,
          pillW,
          pillH,
          pillH * 0.42,
        );
        ctx.globalAlpha = 1;
        ctx.fillStyle = pillFill;
        ctx.fill();
        ctx.strokeStyle = bandColor;
        ctx.globalAlpha = 0.86;
        ctx.lineWidth = pillBorderW;
        ctx.stroke();

        ctx.globalAlpha = 1;
        ctx.fillStyle = bandColor;
        ctx.fillText(lbl.text, 0, 0);
        ctx.restore();
      }
    }
  }

  ctx.restore();
}

function drawRivers(
  ctx: CanvasRenderingContext2D,
  rivers: readonly RenderedRiver[],
  theme: ThemeTokens,
  scaleComp = 1,
): void {
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = theme.water.riverStroke;

  for (const river of rivers) {
    const pts = river.points;
    if (pts.length < 2) continue;

    for (let i = 0; i < pts.length - 1; i += 1) {
      const w0 = river.widths[i] ?? 1.2;
      const w1 = river.widths[i + 1] ?? w0;
      ctx.lineWidth = Math.max(0.65, Math.min(7, (w0 + w1) * 0.5 * scaleComp));
      ctx.beginPath();
      ctx.moveTo(pts[i][0], pts[i][1]);
      ctx.lineTo(pts[i + 1][0], pts[i + 1][1]);
      ctx.stroke();
    }
  }

  ctx.restore();
}

/**
 * Renders lakes, flow-tapered rivers, and crisp coastlines (with soft luminous coastal
 * micro-glow in `dark-tactical`). Positioned ABOVE realms so semi-transparent territories
 * never dull rivers, lakes, or shore outlines.
 */
export function renderWaterAndCoastlinesToContext(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  visibility: LayerVisibility,
  scaleComp = 1,
  options: { drawCoastlines?: boolean } = {},
): void {
  const drawCoastlines = options.drawCoastlines !== false;
  if (visibility.water) {
    // Inland lakes
    if (scene.lakes.length > 0) {
      ctx.save();
      ctx.beginPath();
      for (const lake of scene.lakes) {
        tracePolygonRing(ctx, lake.points);
      }
      ctx.fillStyle = theme.water.lakeFill;
      ctx.fill();
      ctx.strokeStyle = theme.water.lakeStroke;
      ctx.lineWidth = Math.max(0.85, 1.25 * scaleComp);
      ctx.stroke();
      ctx.restore();
    }

    // Flow-tapered rivers
    if (scene.rivers.length > 0) {
      drawRivers(ctx, scene.rivers, theme, scaleComp);
    }
  }

  // Smooth coastline outline + dark-tactical luminous coastal micro-glow
  if (
    drawCoastlines &&
    (visibility.terrain || visibility.biomes || visibility.water) &&
    scene.landmasses.length > 0
  ) {
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    traceLandmassPaths(ctx, scene.landmasses);

    if (theme.id === 'dark-tactical' || theme.land.coastGlow) {
      const glow = theme.land.coastGlow ?? theme.land.coastlineStroke;
      ctx.strokeStyle = glow;
      ctx.globalAlpha = theme.isDark ? 0.24 : 0.14;
      ctx.lineWidth = Math.max(2.6, theme.land.coastlineWidth * 3.4 * scaleComp);
      ctx.stroke();

      ctx.globalAlpha = theme.isDark ? 0.46 : 0.24;
      ctx.lineWidth = Math.max(1.8, theme.land.coastlineWidth * 1.8 * scaleComp);
      ctx.stroke();
    }

    ctx.globalAlpha = 1;
    ctx.strokeStyle = theme.land.coastlineStroke;
    ctx.lineWidth = Math.max(0.95, theme.land.coastlineWidth * scaleComp);
    ctx.stroke();
    ctx.restore();
  }
}
