/**
 * World Map Studio — Cartographic Route Geometry & Canvas 2D Drawing
 *
 * Pure TypeScript, zero React dependencies.
 * Geometry helpers (spline smoothing, arc-length sleeper sampling, parallel rail offsets)
 * are 100% headless and shared with the true-vector SVG exporter.
 */

import type { RouteEntity, ThemeTokens, Vec2 } from '../schema';
import { getZoomLodTier, type ZoomLodTier } from './viewport';

export interface RouteArcSample {
  point: Vec2;
  angle: number;
  normal: Vec2;
  distance: number;
}

export interface DrawRoutesOptions {
  selectedEntityId?: string | null;
  highlightedEntityIds?: ReadonlySet<string>;
  highlightColors?: ReadonlyMap<string, string>;
  /** Current viewport scale, used to keep fine strokes legible without blowing up. */
  viewportScale?: number;
  /** Optional explicit LOD tier (defaults to `getZoomLodTier(viewportScale ?? 1)`). */
  lodTier?: ZoomLodTier;
  /** When true, renders all routes regardless of LOD tier (used for full-map exports). */
  disableLodFiltering?: boolean;
}

/**
 * Computes stroke scale compensation across overview, regional, and deep-detail zooms.
 * Gently thins strokes above 2x so high-zoom vector lines never bloat or obscure terrain.
 */
export function computeRouteScaleComp(viewportScale: number): number {
  const zoom = Math.max(0.25, Number.isFinite(viewportScale) ? viewportScale : 1);
  if (zoom > 2.0) {
    return Math.max(0.38, Math.min(0.84, 1 / Math.pow(zoom, 0.44)));
  }
  return Math.max(0.55, Math.min(1.35, 1 / Math.pow(zoom, 0.32)));
}

/**
 * Smooths a polyline via gentle centripetal-like Catmull-Rom subdivision while
 * preserving exact endpoints. Returns original points when fewer than 3 vertices exist.
 */
export function smoothRoutePolyline(
  points: readonly Vec2[],
  subdivisions = 4,
): Vec2[] {
  if (points.length <= 2) {
    return points.map((p) => [p[0], p[1]] as Vec2);
  }

  const out: Vec2[] = [[points[0][0], points[0][1]]];
  const n = points.length;
  const steps = Math.max(2, Math.min(8, subdivisions));

  for (let i = 0; i < n - 1; i += 1) {
    const p0 = points[Math.max(0, i - 1)];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = points[Math.min(n - 1, i + 2)];

    for (let s = 1; s <= steps; s += 1) {
      const t = s / steps;
      const t2 = t * t;
      const t3 = t2 * t;

      const x =
        0.5 *
        (2 * p1[0] +
          (-p0[0] + p2[0]) * t +
          (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 +
          (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3);
      const y =
        0.5 *
        (2 * p1[1] +
          (-p0[1] + p2[1]) * t +
          (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 +
          (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3);

      if (Number.isFinite(x) && Number.isFinite(y)) {
        out.push([x, y]);
      }
    }
  }

  // Ensure exact terminal vertex
  const last = points[n - 1];
  out[out.length - 1] = [last[0], last[1]];
  return out;
}

/**
 * Samples evenly spaced points + tangent angle + unit normal along a polyline.
 * Used for perpendicular railway sleepers (ties) and disrupted warning markers.
 */
export function sampleRouteAlongArc(
  points: readonly Vec2[],
  spacing: number,
  startOffset = spacing * 0.5,
): RouteArcSample[] {
  if (points.length < 2 || !Number.isFinite(spacing) || spacing <= 0.1) {
    return [];
  }

  const samples: RouteArcSample[] = [];
  let accumulated = 0;
  let nextTarget = Math.max(0, startOffset);

  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i];
    const b = points[i + 1];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const segLen = Math.hypot(dx, dy);
    if (segLen < 1e-6) continue;

    const ux = dx / segLen;
    const uy = dy / segLen;
    const nx = -uy;
    const ny = ux;
    const angle = Math.atan2(dy, dx);

    while (nextTarget <= accumulated + segLen) {
      const localDist = nextTarget - accumulated;
      const px = a[0] + ux * localDist;
      const py = a[1] + uy * localDist;
      samples.push({
        point: [px, py],
        angle,
        normal: [nx, ny],
        distance: nextTarget,
      });
      nextTarget += spacing;
    }

    accumulated += segLen;
  }

  return samples;
}

/**
 * Computes a parallel offset polyline (used for left/right rails of double-track railways).
 */
export function offsetPolyline(points: readonly Vec2[], offset: number): Vec2[] {
  if (points.length < 2 || Math.abs(offset) < 1e-6) {
    return points.map((p) => [p[0], p[1]] as Vec2);
  }

  const result: Vec2[] = [];
  const n = points.length;

  for (let i = 0; i < n; i += 1) {
    let nx = 0;
    let ny = 0;

    if (i > 0) {
      const dx = points[i][0] - points[i - 1][0];
      const dy = points[i][1] - points[i - 1][1];
      const len = Math.hypot(dx, dy);
      if (len > 1e-6) {
        nx += -dy / len;
        ny += dx / len;
      }
    }

    if (i < n - 1) {
      const dx = points[i + 1][0] - points[i][0];
      const dy = points[i + 1][1] - points[i][1];
      const len = Math.hypot(dx, dy);
      if (len > 1e-6) {
        nx += -dy / len;
        ny += dx / len;
      }
    }

    const nLen = Math.hypot(nx, ny);
    if (nLen > 1e-6) {
      result.push([
        points[i][0] + (nx / nLen) * offset,
        points[i][1] + (ny / nLen) * offset,
      ]);
    } else {
      result.push([points[i][0], points[i][1]]);
    }
  }

  return result;
}

function tracePolyline(ctx: CanvasRenderingContext2D, points: readonly Vec2[]): void {
  if (points.length < 2) return;
  ctx.beginPath();
  ctx.moveTo(points[0][0], points[0][1]);
  for (let i = 1; i < points.length; i += 1) {
    ctx.lineTo(points[i][0], points[i][1]);
  }
}

function drawDisruptedCrosses(
  ctx: CanvasRenderingContext2D,
  samples: readonly RouteArcSample[],
  color: string,
  size: number,
  haloColor: string,
): void {
  if (!samples.length) return;
  ctx.save();
  ctx.lineCap = 'round';

  for (const s of samples) {
    const [cx, cy] = s.point;
    // Soft halo behind cross for instant contrast
    ctx.strokeStyle = haloColor;
    ctx.lineWidth = Math.max(2.6, size * 0.72);
    ctx.beginPath();
    ctx.moveTo(cx - size, cy - size);
    ctx.lineTo(cx + size, cy + size);
    ctx.moveTo(cx + size, cy - size);
    ctx.lineTo(cx - size, cy + size);
    ctx.stroke();

    // Crisp warning X
    ctx.strokeStyle = color;
    ctx.lineWidth = Math.max(1.4, size * 0.38);
    ctx.beginPath();
    ctx.moveTo(cx - size, cy - size);
    ctx.lineTo(cx + size, cy + size);
    ctx.moveTo(cx + size, cy - size);
    ctx.lineTo(cx - size, cy + size);
    ctx.stroke();
  }

  ctx.restore();
}

function drawRailway(
  ctx: CanvasRenderingContext2D,
  smoothed: readonly Vec2[],
  route: RouteEntity,
  theme: ThemeTokens,
  scaleComp: number,
): void {
  const baseW = theme.routes.railwayWidth * scaleComp;
  const gauge = Math.max(2.6, baseW * 1.18);
  const railW = Math.max(0.85, baseW * 0.34);
  const tieSpacing = Math.max(5.5, gauge * 2.15);
  const tieHalf = gauge * 0.92;

  const isBuilding = route.status === 'building';
  const isDisrupted = route.status === 'disrupted';

  const primaryColor = isDisrupted
    ? theme.routes.disruptedColor
    : isBuilding
      ? theme.routes.buildingColor
      : theme.routes.railwayColor;
  const tieColor = isDisrupted
    ? theme.routes.disruptedColor
    : isBuilding
      ? theme.routes.buildingColor
      : theme.routes.railwayTieColor;

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  if (isBuilding) {
    ctx.globalAlpha = 0.72;
  }

  // Dark tactical corridor glow
  if (theme.id === 'dark-tactical' && !isBuilding) {
    ctx.save();
    ctx.strokeStyle = primaryColor;
    ctx.globalAlpha = isDisrupted ? 0.24 : 0.2;
    ctx.lineWidth = gauge * 2.5;
    tracePolyline(ctx, smoothed);
    ctx.stroke();
    ctx.restore();
  }

  if (theme.id === 'modern-atlas' && route.status === 'active') {
    // Classic alternating black-and-white modern cartographic rail track
    ctx.strokeStyle = theme.typography.haloColor;
    ctx.globalAlpha = 0.75;
    ctx.lineWidth = baseW + 1.8 * scaleComp;
    tracePolyline(ctx, smoothed);
    ctx.stroke();

    ctx.globalAlpha = 1;
    ctx.strokeStyle = primaryColor;
    ctx.lineWidth = baseW;
    tracePolyline(ctx, smoothed);
    ctx.stroke();

    ctx.strokeStyle = tieColor;
    ctx.lineWidth = Math.max(1.1, baseW - 1.1 * scaleComp);
    ctx.setLineDash([6.5 * scaleComp, 6.5 * scaleComp]);
    ctx.lineCap = 'butt';
    tracePolyline(ctx, smoothed);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();
    return;
  }

  // Subtle ballast bed halo
  ctx.save();
  ctx.strokeStyle = theme.typography.haloColor;
  ctx.globalAlpha = isBuilding ? 0.35 : 0.55;
  ctx.lineWidth = gauge + 2.2 * scaleComp;
  tracePolyline(ctx, smoothed);
  ctx.stroke();
  ctx.restore();

  // Perpendicular railway sleepers / ties
  const ties = sampleRouteAlongArc(smoothed, tieSpacing, tieSpacing * 0.5);
  ctx.strokeStyle = tieColor;
  ctx.lineWidth = Math.max(0.9, railW * 0.95);
  ctx.beginPath();
  for (let i = 0; i < ties.length; i += 1) {
    if (isDisrupted && i % 3 === 1) continue;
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

  // Parallel double rails
  const leftRail = offsetPolyline(smoothed, gauge * 0.48);
  const rightRail = offsetPolyline(smoothed, -gauge * 0.48);

  ctx.strokeStyle = primaryColor;
  ctx.lineWidth = railW;
  if (isBuilding) {
    ctx.setLineDash([6 * scaleComp, 5 * scaleComp]);
  } else if (isDisrupted) {
    ctx.setLineDash([9 * scaleComp, 8 * scaleComp]);
  }

  tracePolyline(ctx, leftRail);
  ctx.stroke();
  tracePolyline(ctx, rightRail);
  ctx.stroke();
  ctx.setLineDash([]);

  if (isDisrupted) {
    const crossSpacing = Math.max(36, 46 * scaleComp);
    const crosses = sampleRouteAlongArc(smoothed, crossSpacing, crossSpacing * 0.5);
    drawDisruptedCrosses(
      ctx,
      crosses,
      theme.routes.disruptedColor,
      3.8 * scaleComp,
      theme.typography.haloColor,
    );
  }

  ctx.restore();
}

function drawRoad(
  ctx: CanvasRenderingContext2D,
  smoothed: readonly Vec2[],
  route: RouteEntity,
  theme: ThemeTokens,
  scaleComp: number,
): void {
  const width = theme.routes.roadWidth * scaleComp;
  const isBuilding = route.status === 'building';
  const isDisrupted = route.status === 'disrupted';

  const color = isDisrupted
    ? theme.routes.disruptedColor
    : isBuilding
      ? theme.routes.buildingColor
      : theme.routes.roadColor;

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  if (isBuilding) {
    ctx.globalAlpha = 0.72;
  }

  // Soft casing for legibility over biomes and realms
  ctx.strokeStyle = theme.typography.haloColor;
  ctx.globalAlpha = isBuilding ? 0.3 : 0.48;
  ctx.lineWidth = width + 1.8 * scaleComp;
  tracePolyline(ctx, smoothed);
  ctx.stroke();

  ctx.globalAlpha = isBuilding ? 0.78 : 0.92;
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  if (isBuilding) {
    ctx.setLineDash([4.5 * scaleComp, 5.5 * scaleComp]);
  } else if (isDisrupted) {
    ctx.setLineDash([6 * scaleComp, 7.5 * scaleComp]);
  } else {
    ctx.setLineDash([7 * scaleComp, 4.2 * scaleComp]);
  }

  tracePolyline(ctx, smoothed);
  ctx.stroke();
  ctx.setLineDash([]);

  if (isDisrupted) {
    const crossSpacing = Math.max(40, 50 * scaleComp);
    const crosses = sampleRouteAlongArc(smoothed, crossSpacing, crossSpacing * 0.5);
    drawDisruptedCrosses(
      ctx,
      crosses,
      theme.routes.disruptedColor,
      3.3 * scaleComp,
      theme.typography.haloColor,
    );
  }

  ctx.restore();
}

function drawSeaLane(
  ctx: CanvasRenderingContext2D,
  smoothed: readonly Vec2[],
  route: RouteEntity,
  theme: ThemeTokens,
  scaleComp: number,
): void {
  const width = theme.routes.seaLaneWidth * scaleComp;
  const isBuilding = route.status === 'building';
  const isDisrupted = route.status === 'disrupted';

  const color = isDisrupted
    ? theme.routes.disruptedColor
    : isBuilding
      ? theme.routes.buildingColor
      : theme.routes.seaLaneColor;

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.globalAlpha = isBuilding ? 0.62 : 0.82;
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.setLineDash(
    isDisrupted
      ? [3 * scaleComp, 8 * scaleComp]
      : [2.2 * scaleComp, 6 * scaleComp],
  );
  tracePolyline(ctx, smoothed);
  ctx.stroke();
  ctx.setLineDash([]);

  // Subtle nautical waypoint beads on active sea lanes
  if (route.status === 'active') {
    const beads = sampleRouteAlongArc(smoothed, 44 * scaleComp, 22 * scaleComp);
    ctx.fillStyle = color;
    for (const b of beads) {
      ctx.beginPath();
      ctx.arc(b.point[0], b.point[1], Math.max(1.2, width * 0.9), 0, Math.PI * 2);
      ctx.fill();
    }
  } else if (isDisrupted) {
    const crosses = sampleRouteAlongArc(smoothed, 52 * scaleComp, 26 * scaleComp);
    drawDisruptedCrosses(
      ctx,
      crosses,
      theme.routes.disruptedColor,
      3.2 * scaleComp,
      theme.ocean.mid,
    );
  }

  ctx.restore();
}

/**
 * Shared cartographic railway stroke primitive (reused by Studio and WorldLoom Runtime).
 * Supports parchment double-track sleepers, dark-tactical luminous corridors,
 * modern-atlas alternating black/white tracks, and building/disrupted visual states.
 */
export function drawRailwayStroke(
  ctx: CanvasRenderingContext2D,
  smoothed: readonly Vec2[],
  status: RouteEntity['status'],
  theme: ThemeTokens,
  scaleComp: number,
  options: { drawDisruptedMarks?: boolean; alpha?: number } = {},
): void {
  const pseudoRoute: RouteEntity = {
    id: '',
    name: '',
    kind: 'railway',
    status,
    waypoints: [],
    source: 'generated',
  };
  ctx.save();
  if (options.alpha !== undefined && options.alpha < 1) {
    ctx.globalAlpha *= options.alpha;
  }
  if (options.drawDisruptedMarks === false && status === 'disrupted') {
    // Draw track geometry without cross marks when caller paints custom status markers
    const baseW = theme.routes.railwayWidth * scaleComp;
    const gauge = Math.max(2.6, baseW * 1.18);
    const railW = Math.max(0.85, baseW * 0.34);
    const tieSpacing = Math.max(5.5, gauge * 2.15);
    const tieHalf = gauge * 0.92;
    const primaryColor = theme.routes.disruptedColor;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = theme.typography.haloColor;
    ctx.globalAlpha *= 0.55;
    ctx.lineWidth = gauge + 2.2 * scaleComp;
    tracePolyline(ctx, smoothed);
    ctx.stroke();

    ctx.globalAlpha = options.alpha ?? 1;
    const ties = sampleRouteAlongArc(smoothed, tieSpacing, tieSpacing * 0.5);
    ctx.strokeStyle = primaryColor;
    ctx.lineWidth = Math.max(0.9, railW * 0.95);
    ctx.beginPath();
    for (let i = 0; i < ties.length; i += 1) {
      if (i % 3 === 1) continue;
      const t = ties[i];
      ctx.moveTo(t.point[0] - t.normal[0] * tieHalf, t.point[1] - t.normal[1] * tieHalf);
      ctx.lineTo(t.point[0] + t.normal[0] * tieHalf, t.point[1] + t.normal[1] * tieHalf);
    }
    ctx.stroke();

    const leftRail = offsetPolyline(smoothed, gauge * 0.48);
    const rightRail = offsetPolyline(smoothed, -gauge * 0.48);
    ctx.lineWidth = railW;
    ctx.setLineDash([9 * scaleComp, 8 * scaleComp]);
    tracePolyline(ctx, leftRail);
    ctx.stroke();
    tracePolyline(ctx, rightRail);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();
    return;
  }
  drawRailway(ctx, smoothed, pseudoRoute, theme, scaleComp);
  ctx.restore();
}

/**
 * Shared cartographic road stroke primitive (reused by Studio and WorldLoom Runtime).
 */
export function drawRoadStroke(
  ctx: CanvasRenderingContext2D,
  smoothed: readonly Vec2[],
  status: RouteEntity['status'],
  theme: ThemeTokens,
  scaleComp: number,
  options: { drawDisruptedMarks?: boolean } = {},
): void {
  const pseudoRoute: RouteEntity = {
    id: '',
    name: '',
    kind: 'road',
    status: options.drawDisruptedMarks === false && status === 'disrupted' ? 'active' : status,
    waypoints: [],
    source: 'generated',
  };
  if (options.drawDisruptedMarks === false && status === 'disrupted') {
    const width = theme.routes.roadWidth * scaleComp;
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = theme.typography.haloColor;
    ctx.globalAlpha = 0.48;
    ctx.lineWidth = width + 1.8 * scaleComp;
    tracePolyline(ctx, smoothed);
    ctx.stroke();
    ctx.globalAlpha = 0.92;
    ctx.strokeStyle = theme.routes.disruptedColor;
    ctx.lineWidth = width;
    ctx.setLineDash([6 * scaleComp, 7.5 * scaleComp]);
    tracePolyline(ctx, smoothed);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();
    return;
  }
  drawRoad(ctx, smoothed, pseudoRoute, theme, scaleComp);
}

/**
 * Shared cartographic sea-lane stroke primitive (reused by Studio and WorldLoom Runtime).
 */
export function drawSeaLaneStroke(
  ctx: CanvasRenderingContext2D,
  smoothed: readonly Vec2[],
  status: RouteEntity['status'],
  theme: ThemeTokens,
  scaleComp: number,
): void {
  const pseudoRoute: RouteEntity = {
    id: '',
    name: '',
    kind: 'sea_lane',
    status,
    waypoints: [],
    source: 'generated',
  };
  drawSeaLane(ctx, smoothed, pseudoRoute, theme, scaleComp);
}

/**
 * Renders all routes onto a Canvas 2D context in world coordinates.
 * Painter's order: sea lanes -> roads -> railways (so major rail lines stay prominent).
 * Respects 3-tier Zoom LOD (`world` shows major railways & sea lanes; hides secondary roads).
 */
export function drawRoutes(
  ctx: CanvasRenderingContext2D,
  routes: readonly RouteEntity[],
  theme: ThemeTokens,
  options: DrawRoutesOptions = {},
): void {
  if (!routes.length) return;

  const zoom = Math.max(0.25, options.viewportScale ?? 1);
  const lodTier = options.lodTier ?? getZoomLodTier(zoom);
  const scaleComp = computeRouteScaleComp(zoom);

  const orderWeight = (kind: RouteEntity['kind']): number => {
    if (kind === 'sea_lane') return 0;
    if (kind === 'road') return 1;
    return 2; // railway topmost
  };

  const sorted = [...routes].sort(
    (a, b) => orderWeight(a.kind) - orderWeight(b.kind),
  );

  for (const route of sorted) {
    if (!route.waypoints || route.waypoints.length < 2) continue;

    const isSelected = options.selectedEntityId === route.id;
    const isHighlighted = Boolean(options.highlightedEntityIds?.has(route.id));

    // World tier (`scale < 0.8`): spotlight trunk railways & sea lanes; hide secondary roads
    if (
      !options.disableLodFiltering &&
      lodTier === 'world' &&
      route.kind === 'road' &&
      !isSelected &&
      !isHighlighted
    ) {
      continue;
    }

    const smoothed = smoothRoutePolyline(route.waypoints, 4);

    if (isSelected || isHighlighted) {
      const glowColor =
        options.highlightColors?.get(route.id) ??
        (isSelected ? theme.overlays.selectionRing : theme.overlays.hoverRing);
      ctx.save();
      ctx.strokeStyle = glowColor;
      ctx.globalAlpha = isSelected ? 0.42 : 0.34;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.lineWidth = (route.kind === 'railway' ? 9.5 : 7.5) * scaleComp;
      tracePolyline(ctx, smoothed);
      ctx.stroke();
      ctx.restore();
    }

    if (route.kind === 'railway') {
      drawRailway(ctx, smoothed, route, theme, scaleComp);
    } else if (route.kind === 'sea_lane') {
      drawSeaLane(ctx, smoothed, route, theme, scaleComp);
    } else {
      drawRoad(ctx, smoothed, route, theme, scaleComp);
    }
  }
}
