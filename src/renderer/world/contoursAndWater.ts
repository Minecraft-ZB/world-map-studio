/**
 * World Map Studio — World Canvas Renderer — Elevation/Bathymetry Contours, Rivers, Lakes & Coastlines
 *
 * Pure TypeScript, zero React dependencies.
 */

import type {
  LayerVisibility,
  RenderedCoastline,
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

    // Fine auxiliary contour tiers (助曲线: subtle plain/terrace relief) fade in smoothly with zoom LOD
    // so macro continental views stay uncluttered while mid/high zoom reveals all 15 finely graduated tiers.
    const AUXILIARY_CONTOUR_METERS = new Set<number>([50, 200, 420, 720]);
    const macroScaleFactor = clamp((safeScale - 0.35) / 0.65, 0, 1);
    const auxLodT = clamp((safeScale - 0.62) / (1.45 - 0.62), 0, 1);

    // Pass A: Intermediate (首曲线) & Auxiliary (助曲线) contour lines with smooth zoom-LOD fade-in
    const baseMinorPx = hasBackdrop || isTracing ? 1.02 : 0.92;
    for (let i = 0; i < landContours.length; i += 1) {
      const level = landContours[i];
      if (level.isIndex || level.polylines.length === 0) continue;

      const isAuxiliary = AUXILIARY_CONTOUR_METERS.has(level.elevationMeters);
      // Hide ultra-fine auxiliary terrace lines at low macro zoom (< 0.62x) to prevent clutter
      if (isAuxiliary && safeScale < 0.62) continue;

      const lodAlpha = isAuxiliary
        ? (hasBackdrop ? 0.72 : 0.66) * (0.28 + 0.72 * auxLodT)
        : (hasBackdrop ? 0.86 : 0.8) * (0.52 + 0.48 * macroScaleFactor);
      const minorPx = isAuxiliary
        ? baseMinorPx * (0.7 + 0.16 * auxLodT)
        : baseMinorPx * (0.86 + 0.16 * macroScaleFactor);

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
      if ((hasBackdrop || isTracing || isAlpine) && (!isAuxiliary || auxLodT > 0.35)) {
        ctx.globalAlpha = isAuxiliary ? lodAlpha * 0.75 : 1;
        ctx.strokeStyle = softHalo;
        ctx.lineWidth = (minorPx + 1.15) * invScale;
        ctx.stroke();
      }

      ctx.globalAlpha = lodAlpha * (hasBackdrop || isTracing ? 1 : 0.65);
      ctx.strokeStyle = resolveElevationContourColor(level.elevationMeters, theme.isDark);
      ctx.lineWidth = minorPx * invScale;
      ctx.stroke();
    }

    // Pass B: Bold index contour lines (计曲线: 300, 900, 1800, 2650, 3700m) colored by elevation band
    const indexWidthLod = 0.9 + 0.12 * macroScaleFactor;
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
      const baseIndexPx = isAlpine
        ? 2.05
        : level.elevationMeters >= 1500
          ? 1.9
          : level.elevationMeters >= 900
            ? 1.72
            : hasBackdrop || isTracing
              ? 1.68
              : 1.56;
      const indexPx = baseIndexPx * indexWidthLod * (hasBackdrop || isTracing ? 1 : 0.78);
      const needsHalo = hasBackdrop || isTracing || theme.isDark || isAlpine;
      if (needsHalo) {
        ctx.globalAlpha = 1;
        ctx.strokeStyle = contrastHalo;
        ctx.lineWidth = (indexPx + (isAlpine ? 2.1 : 1.6)) * invScale;
        ctx.stroke();
      }

      ctx.globalAlpha = hasBackdrop || isTracing ? 0.97 : 0.72;
      ctx.strokeStyle = resolveElevationContourColor(level.elevationMeters, theme.isDark);
      ctx.lineWidth = indexPx * invScale;
      ctx.stroke();
    }

    // Pass C: Downhill Hachure Ticks (`示坡线`) pointing strictly along `downhillAngle`
    const tickLodScale = safeScale < 0.72 ? 0.82 : 1.0;
    for (let i = 0; i < landContours.length; i += 1) {
      const level = landContours[i];
      const hachures = level.downhillHachures;
      if (!hachures || hachures.length === 0) continue;
      // Hide lowland 300m hachures when zoomed far out (< 0.75x) so macro silhouettes stay crisp
      if (level.elevationMeters < 600 && safeScale < 0.75) continue;

      const isAlpine = level.elevationMeters > 2700;
      const tickLenWorld = (isAlpine ? 5.8 : level.isIndex ? 5.1 : 4.3) * tickLodScale * invScale;
      const tickPx = (level.isIndex ? 1.32 : 1.02) * tickLodScale;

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

function isMouthNearCoastline(
  mouth: Vec2,
  landmasses: readonly RenderedCoastline[],
  lakes: readonly RenderedCoastline[],
): boolean {
  if (landmasses.length === 0) return false;
  // If mouth sits right next to a lake shoreline, it's a lake inflow rather than a sea estuary
  for (let i = 0; i < lakes.length; i += 1) {
    const bb = lakes[i].bbox;
    if (
      mouth[0] >= bb[0] - 4 &&
      mouth[0] <= bb[2] + 4 &&
      mouth[1] >= bb[1] - 4 &&
      mouth[1] <= bb[3] + 4
    ) {
      const ring = lakes[i].points;
      for (let k = 0; k < ring.length; k += 1) {
        if (Math.hypot(mouth[0] - ring[k][0], mouth[1] - ring[k][1]) <= 4.5) {
          return false;
        }
      }
    }
  }
  for (let i = 0; i < landmasses.length; i += 1) {
    const bb = landmasses[i].bbox;
    if (
      mouth[0] < bb[0] - 5 ||
      mouth[0] > bb[2] + 5 ||
      mouth[1] < bb[1] - 5 ||
      mouth[1] > bb[3] + 5
    ) {
      continue;
    }
    const ring = landmasses[i].points;
    for (let k = 0; k < ring.length - 1; k += 1) {
      const a = ring[k];
      const b = ring[k + 1];
      const vx = b[0] - a[0];
      const vy = b[1] - a[1];
      const lenSq = vx * vx + vy * vy;
      const t =
        lenSq <= 1e-10
          ? 0
          : clamp(((mouth[0] - a[0]) * vx + (mouth[1] - a[1]) * vy) / lenSq, 0, 1);
      const px = a[0] + vx * t;
      const py = a[1] + vy * t;
      if (Math.hypot(mouth[0] - px, mouth[1] - py) <= 4.0) {
        return true;
      }
    }
  }
  return false;
}

function drawRivers(
  ctx: CanvasRenderingContext2D,
  rivers: readonly RenderedRiver[],
  theme: ThemeTokens,
  scaleComp = 1,
  landmasses: readonly RenderedCoastline[] = [],
  lakes: readonly RenderedCoastline[] = [],
): void {
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  for (let rIdx = 0; rIdx < rivers.length; rIdx += 1) {
    const river = rivers[rIdx];
    const pts = river.points;
    const m = pts.length;
    if (m < 2) continue;

    // Deduplicate near-identical consecutive points so offset normals remain crisp & stable
    const cleanPts: Vec2[] = [pts[0]];
    const cleanW: number[] = [clamp((river.widths[0] ?? 1.0) * scaleComp, 0.55, 7.2)];
    for (let i = 1; i < m; i += 1) {
      const prev = cleanPts[cleanPts.length - 1];
      const cur = pts[i];
      if (Math.hypot(cur[0] - prev[0], cur[1] - prev[1]) > 0.12 || i === m - 1) {
        cleanPts.push(cur);
        cleanW.push(clamp((river.widths[i] ?? cleanW[cleanW.length - 1] / Math.max(0.1, scaleComp)) * scaleComp, 0.55, 7.2));
      }
    }
    const len = cleanPts.length;
    if (len < 2) continue;

    const mouthW = cleanW[len - 1];
    const isEstuary =
      mouthW >= 2.2 * scaleComp &&
      isMouthNearCoastline(cleanPts[len - 1], landmasses, lakes);

    // Build smooth continuous tapered left/right banks (zero stepped sausage joints, zero 'evenodd')
    const leftBank: Vec2[] = new Array(len);
    const rightBank: Vec2[] = new Array(len);

    for (let i = 0; i < len; i += 1) {
      let tx = 0;
      let ty = 0;
      if (i === 0) {
        tx = cleanPts[1][0] - cleanPts[0][0];
        ty = cleanPts[1][1] - cleanPts[0][1];
      } else if (i === len - 1) {
        tx = cleanPts[len - 1][0] - cleanPts[len - 2][0];
        ty = cleanPts[len - 1][1] - cleanPts[len - 2][1];
      } else {
        const dx0 = cleanPts[i][0] - cleanPts[i - 1][0];
        const dy0 = cleanPts[i][1] - cleanPts[i - 1][1];
        const l0 = Math.hypot(dx0, dy0);
        const dx1 = cleanPts[i + 1][0] - cleanPts[i][0];
        const dy1 = cleanPts[i + 1][1] - cleanPts[i][1];
        const l1 = Math.hypot(dx1, dy1);
        if (l0 > 1e-5) {
          tx += dx0 / l0;
          ty += dy0 / l0;
        }
        if (l1 > 1e-5) {
          tx += dx1 / l1;
          ty += dy1 / l1;
        }
      }
      const tLen = Math.hypot(tx, ty);
      const nx = tLen > 1e-5 ? -ty / tLen : 0;
      const ny = tLen > 1e-5 ? tx / tLen : 1;

      let halfW = cleanW[i] * 0.5;
      // Subtle flared estuary widening right at the coastal river mouth
      if (isEstuary && len >= 3 && i >= len - 2) {
        const flareMult = i === len - 1 ? 1.24 : 1.09;
        halfW = Math.min(4.2 * scaleComp, halfW * flareMult);
      }

      leftBank[i] = [cleanPts[i][0] + nx * halfW, cleanPts[i][1] + ny * halfW];
      rightBank[i] = [cleanPts[i][0] - nx * halfW, cleanPts[i][1] - ny * halfW];
    }

    // Fill continuous variable-width river ribbon (default nonzero winding)
    ctx.fillStyle = theme.water.riverStroke;
    ctx.beginPath();
    ctx.moveTo(leftBank[0][0], leftBank[0][1]);
    for (let i = 1; i < len; i += 1) {
      ctx.lineTo(leftBank[i][0], leftBank[i][1]);
    }
    for (let i = len - 1; i >= 0; i -= 1) {
      ctx.lineTo(rightBank[i][0], rightBank[i][1]);
    }
    ctx.closePath();
    ctx.fill();

    // Crisp slender centerline stroke so alpine creeks remain razor-sharp at any zoom
    ctx.strokeStyle = theme.water.riverStroke;
    ctx.lineWidth = Math.max(0.55, cleanW[0] * 0.78);
    ctx.beginPath();
    ctx.moveTo(cleanPts[0][0], cleanPts[0][1]);
    for (let i = 1; i < len; i += 1) {
      ctx.lineTo(cleanPts[i][0], cleanPts[i][1]);
    }
    ctx.stroke();

    // Subtle luminous mid-channel sheen on wide lower trunks & flared estuaries
    if (mouthW >= 2.6 * scaleComp && len >= 4) {
      ctx.save();
      ctx.globalAlpha = theme.isDark ? 0.24 : 0.28;
      ctx.strokeStyle = theme.water.lakeFill;
      for (let i = 0; i < len - 1; i += 1) {
        const segW = (cleanW[i] + cleanW[i + 1]) * 0.5;
        if (segW < 2.2 * scaleComp) continue;
        ctx.lineWidth = Math.max(0.45, segW * 0.32);
        ctx.beginPath();
        ctx.moveTo(cleanPts[i][0], cleanPts[i][1]);
        ctx.lineTo(cleanPts[i + 1][0], cleanPts[i + 1][1]);
        ctx.stroke();
      }
      ctx.restore();
    }
  }

  ctx.restore();
}

/**
 * Renders flow-tapered rivers, boolean-merged smooth lakes (drawn AFTER rivers so 0 river
 * pixels can ever bleed into any lake interior!), and crisp coastlines (with soft luminous
 * coastal micro-glow in `dark-tactical`). Positioned ABOVE realms so semi-transparent
 * territories never dull rivers, lakes, or shore outlines.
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
    // 1. Flow-tapered Strahler rivers & flared coastal estuaries FIRST
    if (scene.rivers.length > 0) {
      drawRivers(ctx, scene.rivers, theme, scaleComp, scene.landmasses, scene.lakes);
    }

    // 2. Smooth organic inland lakes AFTER rivers (renderer double-guarantee: 0 river interior bleed!)
    if (scene.lakes.length > 0) {
      ctx.save();
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.beginPath();
      for (const lake of scene.lakes) {
        tracePolygonRing(ctx, lake.points);
      }
      ctx.fillStyle = theme.water.lakeFill;
      ctx.fill();
      ctx.strokeStyle = theme.water.lakeStroke;
      ctx.lineWidth = Math.max(0.9, 1.3 * scaleComp);
      ctx.stroke();
      ctx.restore();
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
