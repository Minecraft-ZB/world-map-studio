/**
 * World Map Studio — World Canvas Renderer — Ocean, Bathymetry, Coordinate Grids, Biomes & Geography Base Pass
 *
 * Pure TypeScript, zero React dependencies.
 */

import type {
  BBox,
  LayerVisibility,
  RenderedBiomeCell,
  RenderScene,
  ThemeTokens,
  Vec2,
  ViewportTransform,
  ZLayerKind,
} from '../../schema';
import { renderStreetLayoutToContext } from '../drawStreetLayout';
import { collectFarmlandFurrows } from '../drawSymbols';
import { getVisibleWorldBounds } from '../viewport';
import {
  BATHYMETRY_ABYSSAL_BG,
  clamp,
  isPointInPaddedBounds,
  traceLandmassPaths,
  tracePolygonRing,
} from './shared';
import {
  blendHexColors,
  getBathymetryZonePalette,
  getDerivedTerrainCache,
  resolveCellBathymetryZone,
  resolveContinuousHypsometricColor,
  resolveHypsometricLandColor,
} from './terrainPalettes';

function drawOceanBackground(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  background: 'theme' | 'transparent' | string,
  clipBounds?: BBox,
): void {
  if (background === 'transparent') {
    return;
  }

  const rx0 = clipBounds ? Math.min(0, clipBounds[0]) : 0;
  const ry0 = clipBounds ? Math.min(0, clipBounds[1]) : 0;
  const rw = clipBounds ? Math.max(scene.width, clipBounds[2]) - rx0 : scene.width;
  const rh = clipBounds ? Math.max(scene.height, clipBounds[3]) - ry0 : scene.height;

  if (background !== 'theme') {
    ctx.fillStyle = background;
    ctx.fillRect(rx0, ry0, rw, rh);
    return;
  }

  // Elliptical bathymetric ocean gradient converging smoothly to exact `ocean.deep`
  ctx.fillStyle = theme.ocean.deep;
  ctx.fillRect(rx0, ry0, rw, rh);

  ctx.save();
  const cx = scene.width * 0.5;
  const cy = scene.height * 0.49;
  const rx = Math.max(1, scene.width * 0.52);
  const ry = Math.max(1, scene.height * 0.52);
  ctx.translate(cx, cy);
  ctx.scale(rx, ry);

  const grad = ctx.createRadialGradient(0, 0, 0.06, 0, 0, 0.96);
  grad.addColorStop(0, theme.ocean.shallow);
  grad.addColorStop(0.46, theme.ocean.mid);
  grad.addColorStop(0.92, theme.ocean.deep);
  grad.addColorStop(1, theme.ocean.deep);
  ctx.fillStyle = grad;
  ctx.fillRect(-1.1, -1.1, 2.2, 2.2);
  ctx.restore();
}

/**
 * Renders 5-tier Voronoi ocean bathymetry cells and isobath contour lines.
 * - `'surface'` mode: low-saturation marine depth steps that recede quietly behind land & realms.
 * - `'bathymetry'` mode: high-distinction seabed depth bands + luminous isobath contours + meter tags.
 */
function drawOceanBathymetry(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  mode: 'surface' | 'bathymetry' | 'hypsometric',
  clipBounds?: BBox,
  skipContours = false,
): void {
  const hasMarineCells = scene.cells.some((c) => !c.isLand && !c.isLake && c.polygon.length >= 3);
  if (!hasMarineCells && !scene.bathymetry?.contourSegments?.length) {
    return;
  }

  const palette = getBathymetryZonePalette(theme, mode);
  const cellPad = clipBounds
    ? Math.max(
        48,
        Math.sqrt((scene.width * scene.height) / Math.max(1, scene.cells.length)) * 2.5,
      )
    : 0;

  if (hasMarineCells) {
    ctx.save();
    ctx.globalAlpha =
      mode === 'bathymetry'
        ? 0.96
        : mode === 'hypsometric'
          ? theme.isDark
            ? 0.88
            : 0.9
          : theme.id === 'tracing-overlay'
            ? 0.56
            : theme.isDark
              ? 0.72
              : 0.76;

    for (let i = 0; i < scene.cells.length; i += 1) {
      const cell = scene.cells[i];
      if (cell.isLand || cell.isLake || cell.polygon.length < 3) continue;
      if (clipBounds && !isPointInPaddedBounds(cell.center, clipBounds, cellPad)) continue;

      const zone = resolveCellBathymetryZone(cell, scene.seaLevel);
      const color = palette[zone];
      ctx.beginPath();
      tracePolygonRing(ctx, cell.polygon);
      ctx.fillStyle = color;
      ctx.fill();
      // Seal subpixel Voronoi seams cleanly
      ctx.strokeStyle = color;
      ctx.lineWidth = 0.75;
      ctx.stroke();

      // Extra trench depth emphasis in dedicated bathymetry mode
      if (
        mode === 'bathymetry' &&
        zone === 'trench' &&
        cell.waterDepthNormalized !== undefined &&
        cell.waterDepthNormalized > 0.88
      ) {
        ctx.fillStyle = 'rgba(2, 6, 23, 0.34)';
        ctx.fill();
      }
    }
    ctx.restore();
  }

  // Draw bathymetric isobath contour lines (`scene.bathymetry.contourSegments`)
  const contours = skipContours ? undefined : scene.bathymetry?.contourSegments;
  if (contours && contours.length > 0) {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    const labelCandidates: Array<{ x: number; y: number; text: string }> = [];

    for (let c = 0; c < contours.length; c += 1) {
      const contour = contours[c];
      if (!contour.segments.length) continue;

      const isMajor = c % 2 === 0 || contour.depthMeters >= 2000;
      if (mode === 'bathymetry') {
        ctx.strokeStyle = isMajor
          ? 'rgba(186, 230, 253, 0.62)'
          : 'rgba(125, 211, 252, 0.36)';
        ctx.lineWidth = isMajor ? 1.25 : 0.85;
      } else {
        ctx.strokeStyle = theme.isDark
          ? 'rgba(56, 189, 248, 0.2)'
          : theme.id === 'tracing-overlay'
            ? 'rgba(100, 116, 139, 0.16)'
            : theme.id === 'modern-atlas'
              ? 'rgba(18, 52, 84, 0.22)'
              : 'rgba(72, 102, 114, 0.22)';
        ctx.lineWidth = 0.75;
      }

      ctx.beginPath();
      let longestSegLen = 0;
      let labelPt: Vec2 | null = null;
      for (let s = 0; s < contour.segments.length; s += 1) {
        const [a, b] = contour.segments[s];
        if (
          clipBounds &&
          !isPointInPaddedBounds(a, clipBounds, cellPad) &&
          !isPointInPaddedBounds(b, clipBounds, cellPad)
        ) {
          continue;
        }
        ctx.moveTo(a[0], a[1]);
        ctx.lineTo(b[0], b[1]);

        if (mode === 'bathymetry' && contour.depthMeters > 0) {
          const segLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
          if (segLen > longestSegLen) {
            longestSegLen = segLen;
            labelPt = [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5];
          }
        }
      }
      ctx.stroke();

      if (mode === 'bathymetry' && labelPt && contour.depthMeters > 0) {
        labelCandidates.push({
          x: labelPt[0],
          y: labelPt[1],
          text: `-${Math.round(contour.depthMeters)}m`,
        });
      }
    }

    // Crisp isobath depth labels in dedicated bathymetry mode (spaced to avoid overlaps)
    if (mode === 'bathymetry' && labelCandidates.length > 0) {
      const placed: Array<[number, number]> = [];
      ctx.font = `600 10px ${theme.typography.monoFamily}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.strokeStyle = 'rgba(4, 12, 30, 0.85)';
      ctx.lineWidth = 3;
      ctx.fillStyle = '#e0f2fe';

      for (let i = 0; i < labelCandidates.length; i += 1) {
        const cand = labelCandidates[i];
        const tooClose = placed.some(
          ([px, py]) => Math.hypot(cand.x - px, cand.y - py) < 88,
        );
        if (tooClose) continue;
        placed.push([cand.x, cand.y]);
        ctx.strokeText(cand.text, cand.x, cand.y);
        ctx.fillText(cand.text, cand.x, cand.y);
      }
    }

    ctx.restore();
  }
}

/**
 * Smoothly feathers all four borders and corners of the bathymetry ocean canvas into
 * exact `BATHYMETRY_ABYSSAL_BG` (`#071130`) so zooming out to 50%–75% displays a
 * seamless, borderless abyssal seabed with zero rectangular seam against the outer viewport.
 */
function drawBathymetrySeamlessEdgeFade(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
): void {
  const w = Math.max(1, scene.width);
  const h = Math.max(1, scene.height);
  const fadeX = Math.min(w * 0.14, 136);
  const fadeY = Math.min(h * 0.14, 112);

  ctx.save();

  // Gentle elliptical corner falloff so outer basins curve organically into the abyss
  ctx.save();
  ctx.translate(w * 0.5, h * 0.5);
  ctx.scale(Math.max(1, w * 0.52), Math.max(1, h * 0.52));
  const radial = ctx.createRadialGradient(0, 0, 0.68, 0, 0, 1.02);
  radial.addColorStop(0, 'rgba(7, 17, 48, 0)');
  radial.addColorStop(0.55, 'rgba(7, 17, 48, 0.24)');
  radial.addColorStop(1, 'rgba(7, 17, 48, 0.68)');
  ctx.fillStyle = radial;
  ctx.fillRect(-1.1, -1.1, 2.2, 2.2);
  ctx.restore();

  const applyEdgeBand = (
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    rx: number,
    ry: number,
    rw: number,
    rh: number,
  ): void => {
    const grad = ctx.createLinearGradient(x0, y0, x1, y1);
    grad.addColorStop(0, 'rgba(7, 17, 48, 1)');
    grad.addColorStop(0.04, 'rgba(7, 17, 48, 1)');
    grad.addColorStop(0.32, 'rgba(7, 17, 48, 0.72)');
    grad.addColorStop(0.68, 'rgba(7, 17, 48, 0.22)');
    grad.addColorStop(1, 'rgba(7, 17, 48, 0)');
    ctx.fillStyle = grad;
    ctx.fillRect(rx, ry, rw, rh);
  };

  // North, South, West, East feathered seams converging to exact outer abyssal color
  applyEdgeBand(0, 0, 0, fadeY, 0, 0, w, fadeY);
  applyEdgeBand(0, h, 0, h - fadeY, 0, h - fadeY, w, fadeY);
  applyEdgeBand(0, 0, fadeX, 0, 0, 0, fadeX, h);
  applyEdgeBand(w, 0, w - fadeX, 0, w - fadeX, 0, fadeX, h);

  ctx.restore();
}

/**
 * Renders muted low-contrast dark landmass silhouettes when in dedicated `'bathymetry'` perspective
 * so continents quietly recede and ocean trenches / shelves dominate visually.
 */
function drawBathymetryLandSilhouette(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
): void {
  if (!scene.landmasses.length) return;
  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  traceLandmassPaths(ctx, scene.landmasses);
  ctx.fillStyle = theme.isDark ? '#141c28' : '#252f3b';
  ctx.fill();

  ctx.strokeStyle = theme.isDark ? 'rgba(148, 163, 184, 0.42)' : 'rgba(148, 163, 184, 0.55)';
  ctx.lineWidth = 1.25;
  ctx.stroke();
  ctx.restore();
}

/**
 * Renders contextual architectural / geological / aerial backdrops for blank editable
 * vertical Z-layers (`subterranean` / `sky` / `floor`).
 */
export function drawNonSurfaceLayerBackdrop(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  zKind: Exclude<ZLayerKind, 'surface' | 'bathymetry'>,
  viewport: ViewportTransform,
  visibility: LayerVisibility,
): void {
  const [visMinX, visMinY, visMaxX, visMaxY] = getVisibleWorldBounds(viewport);
  const rx0 = Math.min(0, visMinX);
  const ry0 = Math.min(0, visMinY);
  const rw = Math.max(scene.width, visMaxX) - rx0;
  const rh = Math.max(scene.height, visMaxY) - ry0;

  ctx.save();
  if (zKind === 'subterranean') {
    // Deep carved-basalt cavern substrate
    ctx.fillStyle = '#141219';
    ctx.fillRect(rx0, ry0, rw, rh);

    ctx.fillStyle = '#1b1822';
    ctx.fillRect(0, 0, scene.width, scene.height);

    const step = 80;
    const subStep = 20;
    ctx.strokeStyle = 'rgba(180, 162, 140, 0.06)';
    ctx.lineWidth = 0.6;
    ctx.beginPath();
    for (let x = subStep; x < scene.width; x += subStep) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, scene.height);
    }
    for (let y = subStep; y < scene.height; y += subStep) {
      ctx.moveTo(0, y);
      ctx.lineTo(scene.width, y);
    }
    ctx.stroke();

    ctx.strokeStyle = 'rgba(196, 174, 146, 0.16)';
    ctx.lineWidth = 0.9;
    ctx.beginPath();
    for (let x = 0; x <= scene.width; x += step) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, scene.height);
    }
    for (let y = 0; y <= scene.height; y += step) {
      ctx.moveTo(0, y);
      ctx.lineTo(scene.width, y);
    }
    ctx.stroke();

    ctx.strokeStyle = 'rgba(217, 168, 108, 0.35)';
    ctx.lineWidth = 1.6;
    ctx.strokeRect(0, 0, scene.width, scene.height);
  } else if (zKind === 'sky') {
    // High-altitude airy sky gradient + soft cloud-latitude grid
    const grad = ctx.createLinearGradient(0, 0, 0, scene.height);
    if (theme.isDark) {
      grad.addColorStop(0, '#0a162e');
      grad.addColorStop(0.55, '#11254a');
      grad.addColorStop(1, '#1a3663');
    } else {
      grad.addColorStop(0, '#d8ecff');
      grad.addColorStop(0.55, '#eaf4ff');
      grad.addColorStop(1, '#f7fbff');
    }
    ctx.fillStyle = grad;
    ctx.fillRect(rx0, ry0, rw, rh);

    const step = 100;
    ctx.strokeStyle = theme.isDark
      ? 'rgba(125, 211, 252, 0.14)'
      : 'rgba(37, 99, 235, 0.12)';
    ctx.lineWidth = 0.85;
    ctx.setLineDash([4, 6]);
    ctx.beginPath();
    for (let x = step; x < scene.width; x += step) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, scene.height);
    }
    for (let y = step; y < scene.height; y += step) {
      ctx.moveTo(0, y);
      ctx.lineTo(scene.width, y);
    }
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.strokeStyle = theme.isDark
      ? 'rgba(125, 211, 252, 0.32)'
      : 'rgba(2, 132, 199, 0.28)';
    ctx.lineWidth = 1.4;
    ctx.strokeRect(0, 0, scene.width, scene.height);
  } else {
    // `'floor'` architectural blueprint / interior drafting grid
    ctx.fillStyle = theme.isDark ? '#0e1623' : '#efede6';
    ctx.fillRect(rx0, ry0, rw, rh);

    ctx.fillStyle = theme.isDark ? '#141f30' : '#faf8f2';
    ctx.fillRect(0, 0, scene.width, scene.height);

    const minor = 20;
    const major = 100;
    ctx.strokeStyle = theme.isDark
      ? 'rgba(148, 163, 184, 0.08)'
      : 'rgba(71, 85, 105, 0.09)';
    ctx.lineWidth = 0.6;
    ctx.beginPath();
    for (let x = minor; x < scene.width; x += minor) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, scene.height);
    }
    for (let y = minor; y < scene.height; y += minor) {
      ctx.moveTo(0, y);
      ctx.lineTo(scene.width, y);
    }
    ctx.stroke();

    ctx.strokeStyle = theme.isDark
      ? 'rgba(148, 163, 184, 0.22)'
      : 'rgba(51, 65, 85, 0.2)';
    ctx.lineWidth = visibility.grid ? 1.15 : 0.9;
    ctx.beginPath();
    for (let x = 0; x <= scene.width; x += major) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, scene.height);
    }
    for (let y = 0; y <= scene.height; y += major) {
      ctx.moveTo(0, y);
      ctx.lineTo(scene.width, y);
    }
    ctx.stroke();

    ctx.strokeStyle = theme.isDark
      ? 'rgba(56, 189, 248, 0.36)'
      : 'rgba(51, 65, 85, 0.42)';
    ctx.lineWidth = 1.6;
    ctx.strokeRect(0, 0, scene.width, scene.height);
  }
  ctx.restore();
}

function computeGridHalfPixelSnap(
  viewport: ViewportTransform | undefined,
  dpr = 1,
): {
  snapX: (wx: number) => number;
  snapY: (wy: number) => number;
  lineWidthWorld: number;
} {
  if (!viewport) {
    return {
      snapX: (wx: number) => Math.round(wx) + 0.5,
      snapY: (wy: number) => Math.round(wy) + 0.5,
      lineWidthWorld: 1,
    };
  }
  const safeScale =
    Number.isFinite(viewport.scale) && viewport.scale > 0 ? viewport.scale : 1;
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  // Snap strictly to screen half-pixels (`Math.round(screenPos) + 0.5`) on integer DPR (1x/2x),
  // or device half-pixels on fractional DPR (1.25x/1.5x) so 1px grid lines never shimmer when panning.
  const snapUnit = Math.abs(safeDpr - Math.round(safeDpr)) > 0.01 ? safeDpr : 1;
  return {
    snapX: (wx: number) =>
      ((Math.round((wx * safeScale + viewport.tx) * snapUnit) + 0.5) / snapUnit -
        viewport.tx) /
      safeScale,
    snapY: (wy: number) =>
      ((Math.round((wy * safeScale + viewport.ty) * snapUnit) + 0.5) / snapUnit -
        viewport.ty) /
      safeScale,
    lineWidthWorld: 1 / (safeScale * snapUnit),
  };
}

export function drawExtendedCoordinateGrid(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  viewport: ViewportTransform,
  subtle = false,
  dpr = 1,
): void {
  const step = Math.max(80, Math.round(scene.width / 16));
  const [minX, minY, maxX, maxY] = getVisibleWorldBounds(viewport);
  const startX = Math.floor(minX / step) * step;
  const endX = Math.ceil(maxX / step) * step;
  const startY = Math.floor(minY / step) * step;
  const endY = Math.ceil(maxY / step) * step;
  const snap = computeGridHalfPixelSnap(viewport, dpr);

  ctx.save();
  ctx.strokeStyle = theme.ocean.gridLine;
  ctx.globalAlpha = subtle ? 0.42 : 0.92;
  ctx.lineWidth = snap.lineWidthWorld;

  ctx.beginPath();
  for (let x = startX; x <= endX; x += step) {
    const sx = snap.snapX(x);
    ctx.moveTo(sx, startY);
    ctx.lineTo(sx, endY);
  }
  for (let y = startY; y <= endY; y += step) {
    const sy = snap.snapY(y);
    ctx.moveTo(startX, sy);
    ctx.lineTo(endX, sy);
  }
  ctx.stroke();

  // Tactical intersection crosshairs in dark-tactical theme (snapped to the same half-pixels)
  if (theme.id === 'dark-tactical' && !subtle) {
    const arm = 3 / Math.max(0.25, viewport.scale);
    ctx.strokeStyle = theme.decorations.compassPrimary;
    ctx.globalAlpha = 0.2;
    ctx.lineWidth = snap.lineWidthWorld;
    ctx.beginPath();
    for (let x = startX; x <= endX; x += step) {
      if (x < 0 || x > scene.width) continue;
      const sx = snap.snapX(x);
      for (let y = startY; y <= endY; y += step) {
        if (y < 0 || y > scene.height) continue;
        const sy = snap.snapY(y);
        ctx.moveTo(sx - arm, sy);
        ctx.lineTo(sx + arm, sy);
        ctx.moveTo(sx, sy - arm);
        ctx.lineTo(sx, sy + arm);
      }
    }
    ctx.stroke();
  }
  ctx.restore();
}

export function drawCoordinateGrid(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  subtle = false,
  viewport?: ViewportTransform,
  dpr = 1,
): void {
  const step = Math.max(80, Math.round(scene.width / 16));
  const snap = computeGridHalfPixelSnap(viewport, dpr);
  const safeScale =
    viewport && Number.isFinite(viewport.scale) && viewport.scale > 0
      ? viewport.scale
      : 1;

  ctx.save();
  ctx.strokeStyle = theme.ocean.gridLine;
  ctx.globalAlpha = subtle ? 0.42 : 0.92;
  ctx.lineWidth = snap.lineWidthWorld;

  ctx.beginPath();
  for (let x = step; x < scene.width; x += step) {
    const sx = snap.snapX(x);
    ctx.moveTo(sx, 0);
    ctx.lineTo(sx, scene.height);
  }
  for (let y = step; y < scene.height; y += step) {
    const sy = snap.snapY(y);
    ctx.moveTo(0, sy);
    ctx.lineTo(scene.width, sy);
  }
  ctx.stroke();

  // Tactical intersection crosshairs in dark-tactical theme
  if (theme.id === 'dark-tactical' && !subtle) {
    const arm = 3 / Math.max(0.25, safeScale);
    ctx.strokeStyle = theme.decorations.compassPrimary;
    ctx.globalAlpha = 0.2;
    ctx.lineWidth = snap.lineWidthWorld;
    ctx.beginPath();
    for (let x = step; x < scene.width; x += step) {
      const sx = snap.snapX(x);
      for (let y = step; y < scene.height; y += step) {
        const sy = snap.snapY(y);
        ctx.moveTo(sx - arm, sy);
        ctx.lineTo(sx + arm, sy);
        ctx.moveTo(sx, sy - arm);
        ctx.lineTo(sx, sy + arm);
      }
    }
    ctx.stroke();
  }

  ctx.restore();
}

function drawCoastalShelfAndRipples(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
): void {
  // Shallow coastal shelf glow
  if (scene.shallowWaterPolygons.length > 0) {
    ctx.save();
    ctx.fillStyle = theme.ocean.shallow;
    ctx.globalAlpha = theme.isDark ? 0.56 : 0.46;
    ctx.beginPath();
    for (const poly of scene.shallowWaterPolygons) {
      tracePolygonRing(ctx, poly);
    }
    ctx.fill();
    ctx.restore();
  }

  // Multi-ring engraved coastal water ripples painted outside landmass silhouettes
  // (Inner half of each stroke is cleanly overpainted by the landmass fill right after.)
  const rippleCount = Math.max(0, Math.min(5, theme.ocean.coastRippleCount));
  if (rippleCount > 0 && scene.landmasses.length > 0) {
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    traceLandmassPaths(ctx, scene.landmasses);

    // Soft coastal aqua aura
    ctx.strokeStyle = theme.ocean.shallow;
    ctx.globalAlpha = theme.isDark ? 0.28 : 0.5;
    ctx.lineWidth = rippleCount * 11 + 8;
    ctx.stroke();

    // Dark-tactical soft luminous shoreline outer glow
    if (theme.id === 'dark-tactical' || theme.land.coastGlow) {
      const glow = theme.land.coastGlow ?? theme.land.coastlineStroke;
      ctx.strokeStyle = glow;
      ctx.globalAlpha = theme.isDark ? 0.22 : 0.14;
      ctx.lineWidth = 14;
      ctx.stroke();
    }

    // Concentric fine ink water lines (extra crisp rings on parchment-fantasy)
    const ringStep = theme.id === 'parchment-fantasy' ? 8.8 : 9.5;
    for (let i = rippleCount; i >= 1; i -= 1) {
      const bandWidth = i * ringStep;
      ctx.strokeStyle = theme.ocean.coastRipple;
      ctx.globalAlpha = Math.max(
        0.09,
        (theme.id === 'parchment-fantasy' ? 0.36 : 0.32) - i * 0.06,
      );
      ctx.lineWidth = bandWidth;
      ctx.stroke();

      // Carve clean gap between rings using ocean shallow tint
      if (i > 1) {
        ctx.strokeStyle = theme.ocean.shallow;
        ctx.globalAlpha = theme.isDark ? 0.45 : 0.58;
        ctx.lineWidth = bandWidth - 2.1;
        ctx.stroke();
      }
    }
    ctx.restore();
  }
}

function drawFarmlandFurrowStripes(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  clipBounds?: BBox,
  cellPad = 48,
  alphaScale = 1,
): void {
  const furrows = collectFarmlandFurrows(scene.cells, clipBounds, cellPad);
  if (furrows.wheatLines.length === 0 && furrows.cropLines.length === 0) return;

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineWidth = theme.id === 'dark-tactical' ? 0.85 : 0.95;

  if (furrows.wheatLines.length > 0) {
    ctx.strokeStyle =
      theme.id === 'dark-tactical'
        ? 'rgba(202, 186, 108, 0.34)'
        : theme.id === 'modern-atlas'
          ? 'rgba(154, 130, 52, 0.42)'
          : theme.id === 'tracing-overlay'
            ? 'rgba(161, 135, 62, 0.34)'
            : 'rgba(156, 118, 52, 0.44)';
    ctx.globalAlpha = clamp(alphaScale, 0, 1);
    ctx.beginPath();
    for (let i = 0; i < furrows.wheatLines.length; i += 1) {
      const [a, b] = furrows.wheatLines[i];
      ctx.moveTo(a[0], a[1]);
      ctx.lineTo(b[0], b[1]);
    }
    ctx.stroke();
  }

  if (furrows.cropLines.length > 0) {
    ctx.strokeStyle =
      theme.id === 'dark-tactical'
        ? 'rgba(116, 168, 106, 0.32)'
        : theme.id === 'modern-atlas'
          ? 'rgba(94, 138, 68, 0.38)'
          : theme.id === 'tracing-overlay'
            ? 'rgba(104, 146, 86, 0.3)'
            : 'rgba(116, 138, 76, 0.38)';
    ctx.globalAlpha = clamp(alphaScale, 0, 1);
    ctx.beginPath();
    for (let i = 0; i < furrows.cropLines.length; i += 1) {
      const [a, b] = furrows.cropLines[i];
      ctx.moveTo(a[0], a[1]);
      ctx.lineTo(b[0], b[1]);
    }
    ctx.stroke();
  }

  ctx.restore();
}

function drawLandAndBiomes(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  visibility: LayerVisibility,
  paperTile: HTMLCanvasElement | null,
  clipBounds?: BBox,
): void {
  if (!scene.landmasses.length) return;
  const hypsometricOn = visibility.hypsometric === true;
  if (!visibility.terrain && !visibility.biomes && !hypsometricOn) return;

  const showFarmland = visibility.farmland !== false;
  const cellPad = clipBounds
    ? Math.max(
        48,
        Math.sqrt((scene.width * scene.height) / Math.max(1, scene.cells.length)) * 2.5,
      )
    : 0;

  ctx.save();
  traceLandmassPaths(ctx, scene.landmasses);
  ctx.fillStyle = theme.land.base;
  ctx.fill();

  // Clip all interior biome/hypsometric polygons, farmland furrows, NW hillshade, contours, and paper grain inside coastlines
  ctx.clip();

  const derived = getDerivedTerrainCache(scene);
  const sea = scene.seaLevel;
  const elevRange = Math.max(0.15, 1 - sea);

  // Subtle continuous hypsometric tint blend strength for standard land biomes
  // (keeps tracing-overlay ultra-clean while giving parchment/modern/dark immediate 3D elevation warmth)
  const standardHypsoBlend =
    theme.id === 'modern-atlas'
      ? 0.34
      : theme.id === 'dark-tactical'
        ? 0.28
        : theme.id === 'parchment-fantasy'
          ? 0.25
          : 0.08;

  const resolveCellLandFill = (cell: RenderedBiomeCell): string => {
    if (hypsometricOn) {
      return resolveContinuousHypsometricColor(cell.elevation, sea, theme);
    }
    const baseColor =
      cell.biome === 'farmland' && !showFarmland
        ? theme.biomes.grassland
        : (theme.biomes[cell.biome] ?? theme.land.base);
    if (standardHypsoBlend <= 0.01) return baseColor;
    const hypsoTint = resolveContinuousHypsometricColor(cell.elevation, sea, theme);
    // Keep snow peaks luminous and desert/farmland hues distinctive while gently warming/shading elevation
    const biomeBlendMult =
      cell.biome === 'snow'
        ? 0.14
        : cell.biome === 'desert' || cell.biome === 'farmland'
          ? 0.52
          : 1.0;
    const rel = clamp((cell.elevation - sea) / elevRange, 0, 1);
    const weight = standardHypsoBlend * biomeBlendMult * (0.72 + 0.42 * rel);
    return blendHexColors(baseColor, hypsoTint, clamp(weight, 0, 0.48));
  };

  if ((visibility.biomes || hypsometricOn) && scene.cells.length > 0) {
    const resolvedCellColors: string[] = new Array(scene.cells.length);
    for (let i = 0; i < scene.cells.length; i += 1) {
      const cell = scene.cells[i];
      if (!cell.isLand || cell.isLake || cell.polygon.length < 3) continue;
      if (clipBounds && !isPointInPaddedBounds(cell.center, clipBounds, cellPad)) continue;

      const color = resolveCellLandFill(cell);
      resolvedCellColors[i] = color;
      ctx.beginPath();
      tracePolygonRing(ctx, cell.polygon);
      ctx.fillStyle = color;
      ctx.fill();
      // 0.7px same-color stroke seals subpixel Voronoi seams completely
      ctx.strokeStyle = color;
      ctx.lineWidth = 0.7;
      ctx.stroke();
    }

    // Soft Feathered Biome Transition Pass: dissolves hard Voronoi hex borders between contrasting
    // biomes (especially snow caps, tundra, desert, and forests) into painterly atlas transitions
    if (!hypsometricOn && derived.biomeBoundaryEdges.length > 0) {
      const avgSp = clamp(derived.avgCellSpacing, 12, 48);
      ctx.save();
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';

      for (let e = 0; e < derived.biomeBoundaryEdges.length; e += 1) {
        const edge = derived.biomeBoundaryEdges[e];
        if (
          clipBounds &&
          !isPointInPaddedBounds(edge.a, clipBounds, cellPad) &&
          !isPointInPaddedBounds(edge.b, clipBounds, cellPad)
        ) {
          continue;
        }
        const cellA = scene.cells[edge.cellIdxA];
        const cellB = scene.cells[edge.cellIdxB];
        if (!cellA || !cellB) continue;
        const colA = resolvedCellColors[edge.cellIdxA] ?? resolveCellLandFill(cellA);
        const colB = resolvedCellColors[edge.cellIdxB] ?? resolveCellLandFill(cellB);
        const midColor = blendHexColors(colA, colB, 0.5);

        if (edge.isSnowEdge) {
          // Multi-layer contour-aligned snow-cap feathering: eliminates jarring jagged white hex blocks
          const nonSnowColor = cellA.biome === 'snow' ? colB : colA;
          const snowColor = cellA.biome === 'snow' ? colA : colB;
          const softSkirt = blendHexColors(nonSnowColor, snowColor, 0.42);
          const frostRim = blendHexColors(nonSnowColor, snowColor, 0.68);

          ctx.beginPath();
          ctx.moveTo(edge.a[0], edge.a[1]);
          ctx.lineTo(edge.b[0], edge.b[1]);
          ctx.strokeStyle = softSkirt;
          ctx.globalAlpha = theme.isDark ? 0.34 : 0.4;
          ctx.lineWidth = avgSp * 0.54;
          ctx.stroke();

          ctx.strokeStyle = frostRim;
          ctx.globalAlpha = theme.isDark ? 0.38 : 0.46;
          ctx.lineWidth = avgSp * 0.28;
          ctx.stroke();
        } else {
          // Painterly feathered edge blend between contrasting forests, deserts, tundra, grasslands, mountains
          ctx.beginPath();
          ctx.moveTo(edge.a[0], edge.a[1]);
          ctx.lineTo(edge.b[0], edge.b[1]);
          ctx.strokeStyle = midColor;
          ctx.globalAlpha = theme.isDark ? 0.28 : 0.34;
          ctx.lineWidth = avgSp * 0.38;
          ctx.stroke();

          ctx.globalAlpha = theme.isDark ? 0.32 : 0.38;
          ctx.lineWidth = avgSp * 0.19;
          ctx.stroke();
        }
      }
      ctx.restore();
    }

    // Warm wheat-gold / soft-green plowed field stripe textures on `'farmland'` biome cells
    if (showFarmland) {
      drawFarmlandFurrowStripes(
        ctx,
        scene,
        theme,
        clipBounds,
        cellPad,
        hypsometricOn ? 0.55 : 1,
      );
    }
  }

  // Northwest (315°) directional Voronoi hillshade + hypsometric relief
  const effectiveHillshadeOpacity = hypsometricOn
    ? Math.max(theme.land.hillshadeOpacity, 0.3)
    : theme.id === 'tracing-overlay'
      ? theme.land.hillshadeOpacity
      : Math.max(theme.land.hillshadeOpacity, 0.24);
  if (
    (visibility.terrain || hypsometricOn) &&
    effectiveHillshadeOpacity > 0 &&
    scene.cells.length > 0
  ) {
    const baseReliefMult =
      theme.id === 'modern-atlas'
        ? 1.52
        : theme.id === 'dark-tactical'
          ? 1.24
          : theme.id === 'parchment-fantasy'
            ? 1.28
            : 1.0;
    const reliefMult = hypsometricOn ? baseReliefMult * 1.26 : baseReliefMult;

    const litColor =
      theme.id === 'dark-tactical'
        ? 'rgba(148, 218, 255, 0.34)'
        : theme.id === 'modern-atlas'
          ? 'rgba(255, 253, 240, 0.62)'
          : 'rgba(255, 249, 226, 0.5)';
    const shadowColor =
      theme.id === 'dark-tactical'
        ? 'rgba(2, 6, 18, 0.66)'
        : theme.id === 'modern-atlas'
          ? 'rgba(34, 48, 64, 0.48)'
          : 'rgba(72, 48, 28, 0.4)';

    for (let i = 0; i < scene.cells.length; i += 1) {
      const cell = scene.cells[i];
      if (!cell.isLand || cell.isLake || cell.polygon.length < 3) continue;
      if (clipBounds && !isPointInPaddedBounds(cell.center, clipBounds, cellPad)) continue;

      const shade = derived.hillshade[i] ?? 0;
      const absShade = Math.abs(shade);
      if (absShade > 0.03) {
        ctx.beginPath();
        tracePolygonRing(ctx, cell.polygon);
        ctx.fillStyle = shade > 0 ? litColor : shadowColor;
        ctx.globalAlpha = clamp(
          effectiveHillshadeOpacity * absShade * reliefMult,
          0,
          hypsometricOn ? 0.68 : 0.6,
        );
        ctx.fill();
      } else {
        // Gentle hypsometric uplift for broad high plateaus with near-zero local slope
        const rel = clamp((cell.elevation - sea) / elevRange, 0, 1);
        if (rel > 0.65) {
          ctx.beginPath();
          tracePolygonRing(ctx, cell.polygon);
          ctx.fillStyle = theme.isDark
            ? 'rgba(148, 163, 184, 0.18)'
            : 'rgba(92, 68, 42, 0.12)';
          ctx.globalAlpha = effectiveHillshadeOpacity * (rel - 0.55);
          ctx.fill();
        }
      }
    }
    ctx.globalAlpha = 1;

    // Subtle legacy Voronoi band contours only when explicit smoothed multi-level `contours` toggle is off
    if (
      visibility.terrain &&
      visibility.contours !== true &&
      derived.contourSegments.length > 0 &&
      theme.land.contourLine
    ) {
      ctx.save();
      ctx.strokeStyle = theme.land.contourLine;
      ctx.lineWidth = theme.id === 'modern-atlas' ? 1.05 : 0.85;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.globalAlpha = theme.id === 'modern-atlas' ? 0.85 : 0.72;
      ctx.beginPath();
      for (let i = 0; i < derived.contourSegments.length; i += 1) {
        const [a, b] = derived.contourSegments[i];
        if (
          clipBounds &&
          !isPointInPaddedBounds(a, clipBounds, cellPad) &&
          !isPointInPaddedBounds(b, clipBounds, cellPad)
        ) {
          continue;
        }
        ctx.moveTo(a[0], a[1]);
        ctx.lineTo(b[0], b[1]);
      }
      ctx.stroke();
      ctx.restore();
    }
  }

  // Subtle inner shoreline depth vignette
  ctx.save();
  traceLandmassPaths(ctx, scene.landmasses);
  ctx.strokeStyle = theme.land.coastlineStroke;
  ctx.globalAlpha = theme.isDark ? 0.28 : 0.14;
  ctx.lineWidth = theme.id === 'dark-tactical' ? 10 : 8.5;
  ctx.stroke();
  ctx.restore();

  // Procedural parchment paper texture overlay
  if (paperTile && theme.land.paperTextureOpacity > 0) {
    const pattern = ctx.createPattern(paperTile, 'repeat');
    if (pattern) {
      ctx.save();
      ctx.globalAlpha = theme.land.paperTextureOpacity;
      ctx.fillStyle = pattern;
      ctx.fillRect(0, 0, scene.width, scene.height);
      ctx.restore();
    }
  }

  ctx.restore();
}

export function shouldDrawBackdropHypsometricWash(
  scene: RenderScene,
  visibility: LayerVisibility,
): boolean {
  if (visibility.hypsometric === true) return true;
  if (visibility.contours !== true) return false;
  if (scene.hasSculptedTerrain) return true;
  for (let i = 0; i < scene.cells.length; i += 1) {
    if (scene.cells[i].isLand) return true;
  }
  return false;
}

/**
 * Renders translucent hypsometric elevation bands + ocean bathymetry + 315° NW hillshade
 * cleanly ABOVE an active custom backdrop image so sculpted imported artwork gains
 * physical relief tinting without obscuring the underlying illustration.
 */
export function renderHypsometricBackdropOverlayToContext(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  visibility: LayerVisibility,
  clipBounds?: BBox,
  options?: { subtleContourWash?: boolean },
): void {
  if (scene.cells.length === 0) return;

  const subtleOnly = options?.subtleContourWash === true;
  const cellPad = clipBounds
    ? Math.max(
        48,
        Math.sqrt((scene.width * scene.height) / Math.max(1, scene.cells.length)) * 2.5,
      )
    : 0;
  const bathyPalette = getBathymetryZonePalette(theme, 'hypsometric');
  const bandAlpha = subtleOnly
    ? 0.24
    : theme.id === 'tracing-overlay'
      ? 0.36
      : 0.42;
  const oceanAlpha = subtleOnly
    ? 0.16
    : theme.id === 'tracing-overlay'
      ? 0.24
      : 0.3;
  const hillshadeScale = subtleOnly ? 0.22 : 0.34;
  const hillshadeMax = subtleOnly ? 0.24 : 0.36;

  ctx.save();
  // 1. Translucent ocean bathymetry + land hypsometric tint (batched per color to prevent alpha seams)
  const landBuckets = new Map<string, RenderedBiomeCell[]>();
  const oceanBuckets = new Map<string, RenderedBiomeCell[]>();
  for (let i = 0; i < scene.cells.length; i += 1) {
    const cell = scene.cells[i];
    if (cell.isLake || cell.polygon.length < 3) continue;
    if (clipBounds && !isPointInPaddedBounds(cell.center, clipBounds, cellPad)) continue;

    if (cell.isLand) {
      const color = resolveHypsometricLandColor(cell.elevation, scene.seaLevel, theme);
      const list = landBuckets.get(color);
      if (list) list.push(cell);
      else landBuckets.set(color, [cell]);
    } else {
      const zone = resolveCellBathymetryZone(cell, scene.seaLevel);
      const color = bathyPalette[zone];
      const list = oceanBuckets.get(color);
      if (list) list.push(cell);
      else oceanBuckets.set(color, [cell]);
    }
  }

  ctx.globalAlpha = oceanAlpha;
  for (const [color, cells] of oceanBuckets.entries()) {
    ctx.beginPath();
    for (let i = 0; i < cells.length; i += 1) {
      tracePolygonRing(ctx, cells[i].polygon);
    }
    ctx.fillStyle = color;
    ctx.fill();
  }

  ctx.globalAlpha = bandAlpha;
  for (const [color, cells] of landBuckets.entries()) {
    ctx.beginPath();
    for (let i = 0; i < cells.length; i += 1) {
      tracePolygonRing(ctx, cells[i].polygon);
    }
    ctx.fillStyle = color;
    ctx.fill();
  }

  // 2. Subtle plowed-field furrow texture over sculpted farmland cells (when full hypsometric is ON)
  if (!subtleOnly && visibility.farmland !== false) {
    drawFarmlandFurrowStripes(ctx, scene, theme, clipBounds, cellPad, 0.58);
  }

  // 3. 315° NW hillshade relief over sculpted land slopes
  const derived = getDerivedTerrainCache(scene);
  const litColor = theme.isDark
    ? 'rgba(125, 211, 252, 0.30)'
    : 'rgba(255, 252, 236, 0.52)';
  const shadowColor = theme.isDark
    ? 'rgba(2, 6, 18, 0.56)'
    : 'rgba(42, 48, 56, 0.40)';

  for (let i = 0; i < scene.cells.length; i += 1) {
    const cell = scene.cells[i];
    if (!cell.isLand || cell.isLake || cell.polygon.length < 3) continue;
    if (clipBounds && !isPointInPaddedBounds(cell.center, clipBounds, cellPad)) continue;
    const shade = derived.hillshade[i] ?? 0;
    const absShade = Math.abs(shade);
    if (absShade <= 0.04) continue;
    ctx.beginPath();
    tracePolygonRing(ctx, cell.polygon);
    ctx.fillStyle = shade > 0 ? litColor : shadowColor;
    ctx.globalAlpha = clamp(absShade * hillshadeScale, 0, hillshadeMax);
    ctx.fill();
  }

  ctx.restore();
}

/**
 * Renders Layer A (pure geography base: ocean, dual-state bathymetry, grid, coastal shelf & ripples,
 * landmass base, biomes, NW 315° hillshade, topographic contours, and paper texture).
 * Supports optional `clipBounds` culling for high-speed viewport detail tiling and
 * `'bathymetry'` seabed focus mode.
 */
export function renderGeographyBaseToContext(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  visibility: LayerVisibility,
  background: 'theme' | 'transparent' | string = 'theme',
  paperTile: HTMLCanvasElement | null = null,
  clipBounds?: BBox,
  zLayerMode: 'surface' | 'bathymetry' = 'surface',
  landmarkNameOverrides?: ReadonlyMap<string, string>,
  skipCoordinateGrid = false,
  viewportScale = 1,
  labelViewportScale?: number,
): void {
  if (zLayerMode === 'bathymetry') {
    // Dedicated seabed perspective: vivid 5-tier bathymetry ocean + luminous isobaths + seamless abyssal edge fade + muted dark land silhouette
    if (background !== 'transparent') {
      const rx0 = clipBounds ? Math.min(0, clipBounds[0]) : 0;
      const ry0 = clipBounds ? Math.min(0, clipBounds[1]) : 0;
      const rw = clipBounds ? Math.max(scene.width, clipBounds[2]) - rx0 : scene.width;
      const rh = clipBounds ? Math.max(scene.height, clipBounds[3]) - ry0 : scene.height;
      ctx.fillStyle = BATHYMETRY_ABYSSAL_BG;
      ctx.fillRect(rx0, ry0, rw, rh);
    }

    drawOceanBathymetry(ctx, scene, theme, 'bathymetry', clipBounds);

    if (background !== 'transparent') {
      drawBathymetrySeamlessEdgeFade(ctx, scene);
    }

    if (!skipCoordinateGrid && visibility.grid) {
      drawCoordinateGrid(ctx, scene, theme, true);
    }

    drawBathymetryLandSilhouette(ctx, scene, theme);
    return;
  }

  // Settlement / multi-tier citadel / underworld / rural village street-map mode:
  // replace rough world Voronoi ocean/biomes with crisp cartographic street layout.
  if (scene.streetLayout) {
    renderStreetLayoutToContext(ctx, scene.streetLayout, theme, {
      sceneWidth: scene.width,
      sceneHeight: scene.height,
      scaleComp: 1,
      viewportScale,
      labelViewportScale,
      paperTile,
      background,
      showGrid: visibility.grid,
      clipBounds,
      landmarkNameOverrides,
    });
    return;
  }

  drawOceanBackground(ctx, scene, theme, background, clipBounds);

  // 5-tier surface or rich hypsometric ocean bathymetry receding behind land and political realms
  const hypsometricOn = visibility.hypsometric === true;
  if (background !== 'transparent' && (visibility.water || visibility.terrain || hypsometricOn)) {
    drawOceanBathymetry(
      ctx,
      scene,
      theme,
      hypsometricOn ? 'hypsometric' : 'surface',
      clipBounds,
      visibility.contours === true,
    );
  }

  if (!skipCoordinateGrid) {
    if (visibility.grid) {
      drawCoordinateGrid(ctx, scene, theme, false);
    } else if (theme.id === 'dark-tactical' && background === 'theme') {
      // Subtle signature tactical bathymetric grid even when explicit grid layer is off
      drawCoordinateGrid(ctx, scene, theme, true);
    }
  }

  if (visibility.water || visibility.terrain || hypsometricOn) {
    drawCoastalShelfAndRipples(ctx, scene, theme);
  }

  drawLandAndBiomes(ctx, scene, theme, visibility, paperTile, clipBounds);
}
