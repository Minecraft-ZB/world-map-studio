/**
 * World Map Studio — Cartographic Route Geometry & Canvas 2D Drawing
 *
 * Pure TypeScript, zero React dependencies.
 * Geometry helpers (spline smoothing, arc-length sleeper sampling, parallel rail offsets)
 * are 100% headless and shared with the true-vector SVG exporter.
 */

import type { RouteEntity, SettlementEntity, ThemeTokens, Vec2 } from '../schema';
import { getZoomLodTier, type ZoomLodTier } from './viewport';

export interface RouteArcSample {
  point: Vec2;
  angle: number;
  normal: Vec2;
  distance: number;
}

export interface AirLaneGeometry {
  /** Elevated parabolic flight corridor polyline. */
  airArc: Vec2[];
  /** Ground-level shadow projection polyline beneath the flight arc. */
  groundShadow: Vec2[];
  /** Arc-length midpoint sample (position + heading angle) for airplane silhouette. */
  midpoint: RouteArcSample | null;
  /** Total arc length of the elevated flight path in world units. */
  totalLength: number;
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
  /** Optional settlements list for identifying major hubs (capital / airport / city) during world-tier air_lane LOD. */
  settlements?: readonly SettlementEntity[];
  /** Optional precomputed major-hub settlement IDs for world-tier air_lane LOD filtering. */
  hubSettlementIds?: ReadonlySet<string>;
}

const ROUTE_SCALE_COMP_AT_2 = Math.pow(2, -0.32);

/**
 * Computes stroke scale compensation across overview, regional, and deep-detail zooms.
 * Uses a continuous, monotonically non-increasing curve across 2x so high-zoom vector lines
 * gently thin without any sudden visual step jump or obscuring terrain.
 */
export function computeRouteScaleComp(viewportScale: number): number {
  const zoom = Math.max(0.25, Number.isFinite(viewportScale) ? viewportScale : 1);
  if (zoom > 2.0) {
    return Math.max(0.38, ROUTE_SCALE_COMP_AT_2 * Math.pow(zoom / 2.0, -0.44));
  }
  return Math.max(0.55, Math.min(1.35, Math.pow(zoom, -0.32)));
}

/**
 * Smooths a polyline via true centripetal Catmull-Rom (`alpha = 0.5`) Barry-Goldman
 * subdivision with reflected natural endpoints, eliminating uniform-spline overshoot
 * into bays/lakes and preventing cusps or self-intersections while preserving exact
 * control vertices and endpoints.
 */
export function smoothRoutePolyline(
  points: readonly Vec2[],
  subdivisions = 4,
): Vec2[] {
  if (points.length <= 2) {
    return points.map((p) => [p[0], p[1]] as Vec2);
  }

  // Deduplicate consecutive coincident points while preserving exact first & last vertex
  const clean: Vec2[] = [[points[0][0], points[0][1]]];
  for (let i = 1; i < points.length; i += 1) {
    const prev = clean[clean.length - 1];
    const cur = points[i];
    if (Math.hypot(cur[0] - prev[0], cur[1] - prev[1]) > 1e-6) {
      clean.push([cur[0], cur[1]]);
    }
  }
  const origLast = points[points.length - 1];
  if (clean.length === 1) {
    return [
      [points[0][0], points[0][1]],
      [origLast[0], origLast[1]],
    ];
  }
  clean[clean.length - 1] = [origLast[0], origLast[1]];
  if (clean.length <= 2) {
    return clean;
  }

  const out: Vec2[] = [[clean[0][0], clean[0][1]]];
  const n = clean.length;
  const steps = Math.max(2, Math.min(8, subdivisions));
  const EPS_DT = 1e-4;

  const knotStep = (a: Vec2, b: Vec2): number => {
    const d = Math.hypot(b[0] - a[0], b[1] - a[1]);
    // alpha = 0.5 => |b - a|^0.5 = sqrt(d)
    return Math.max(EPS_DT, Math.sqrt(d));
  };

  for (let i = 0; i < n - 1; i += 1) {
    const p1 = clean[i];
    const p2 = clean[i + 1];
    // Natural reflected phantom endpoints avoid zero-length end intervals & overshoot
    const p0: Vec2 =
      i > 0
        ? clean[i - 1]
        : [2 * p1[0] - p2[0], 2 * p1[1] - p2[1]];
    const p3: Vec2 =
      i + 2 < n
        ? clean[i + 2]
        : [2 * p2[0] - p1[0], 2 * p2[1] - p1[1]];

    const t0 = 0;
    const t1 = t0 + knotStep(p0, p1);
    const t2 = t1 + knotStep(p1, p2);
    const t3 = t2 + knotStep(p2, p3);

    const inv10 = 1 / (t1 - t0);
    const inv21 = 1 / (t2 - t1);
    const inv32 = 1 / (t3 - t2);
    const inv20 = 1 / (t2 - t0);
    const inv31 = 1 / (t3 - t1);

    for (let s = 1; s <= steps; s += 1) {
      if (s === steps) {
        out.push([p2[0], p2[1]]);
        continue;
      }
      const t = t1 + (t2 - t1) * (s / steps);

      const a1x = ((t1 - t) * p0[0] + (t - t0) * p1[0]) * inv10;
      const a1y = ((t1 - t) * p0[1] + (t - t0) * p1[1]) * inv10;

      const a2x = ((t2 - t) * p1[0] + (t - t1) * p2[0]) * inv21;
      const a2y = ((t2 - t) * p1[1] + (t - t1) * p2[1]) * inv21;

      const a3x = ((t3 - t) * p2[0] + (t - t2) * p3[0]) * inv32;
      const a3y = ((t3 - t) * p2[1] + (t - t2) * p3[1]) * inv32;

      const b1x = ((t2 - t) * a1x + (t - t0) * a2x) * inv20;
      const b1y = ((t2 - t) * a1y + (t - t0) * a2y) * inv20;

      const b2x = ((t3 - t) * a2x + (t - t1) * a3x) * inv31;
      const b2y = ((t3 - t) * a2y + (t - t1) * a3y) * inv31;

      const cx = ((t2 - t) * b1x + (t - t1) * b2x) * inv21;
      const cy = ((t2 - t) * b1y + (t - t1) * b2y) * inv21;

      if (Number.isFinite(cx) && Number.isFinite(cy)) {
        out.push([cx, cy]);
      }
    }
  }

  // Ensure exact terminal vertex
  out[out.length - 1] = [origLast[0], origLast[1]];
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

function polylineArcLength(points: readonly Vec2[]): number {
  let len = 0;
  for (let i = 1; i < points.length; i += 1) {
    len += Math.hypot(
      points[i][0] - points[i - 1][0],
      points[i][1] - points[i - 1][1],
    );
  }
  return len;
}

function sampleRouteMidpoint(points: readonly Vec2[]): { sample: RouteArcSample | null; totalLength: number } {
  if (points.length < 2) return { sample: null, totalLength: 0 };
  const totalLength = polylineArcLength(points);
  if (totalLength < 1e-4) return { sample: null, totalLength: 0 };

  const target = totalLength * 0.5;
  let acc = 0;
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i];
    const b = points[i + 1];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const segLen = Math.hypot(dx, dy);
    if (segLen < 1e-6) continue;
    if (acc + segLen >= target || i === points.length - 2) {
      const t = Math.max(0, Math.min(1, (target - acc) / segLen));
      const ux = dx / segLen;
      const uy = dy / segLen;
      return {
        totalLength,
        sample: {
          point: [a[0] + dx * t, a[1] + dy * t],
          angle: Math.atan2(dy, dx),
          normal: [-uy, ux],
          distance: target,
        },
      };
    }
    acc += segLen;
  }
  return { sample: null, totalLength };
}

/**
 * Computes unified high-altitude parabolic air-lane arc + soft ground-shadow polyline
 * + arc midpoint sample. Shared identically across Studio Canvas 2D, 10-layer SVG export,
 * and WorldLoom Runtime.
 *
 * Handles both 2-point endpoints (lifts into a smooth parabolic arch) and pre-curved
 * multi-waypoint great-circle routes (preserves the smooth airborne curve and projects
 * a subtle ground-chord shadow underneath).
 */
export function buildAirLaneGeometry(waypoints: readonly Vec2[]): AirLaneGeometry {
  if (waypoints.length < 2) {
    const copy = waypoints.map((p) => [p[0], p[1]] as Vec2);
    return { airArc: copy, groundShadow: copy, midpoint: null, totalLength: 0 };
  }

  const start = waypoints[0];
  const end = waypoints[waypoints.length - 1];
  const chordDx = end[0] - start[0];
  const chordDy = end[1] - start[1];
  const chordLen = Math.hypot(chordDx, chordDy);

  // Measure whether caller already supplied a curved arc (e.g. engine pathfinding)
  let maxDeviation = 0;
  if (waypoints.length > 2 && chordLen > 1e-4) {
    for (let i = 1; i < waypoints.length - 1; i += 1) {
      const px = waypoints[i][0] - start[0];
      const py = waypoints[i][1] - start[1];
      const cross = Math.abs(px * chordDy - py * chordDx) / chordLen;
      if (cross > maxDeviation) maxDeviation = cross;
    }
  }

  let airArc: Vec2[];
  let groundShadow: Vec2[];

  if (waypoints.length === 2 || maxDeviation < Math.max(4, chordLen * 0.025)) {
    // Lift straight segment(s) into a graceful parabolic flight arch
    airArc = [];
    for (let i = 0; i < waypoints.length - 1; i += 1) {
      const a = waypoints[i];
      const b = waypoints[i + 1];
      const segLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const lift = Math.min(72, Math.max(16, segLen * 0.17));
      const mx = (a[0] + b[0]) * 0.5;
      const my = (a[1] + b[1]) * 0.5 - lift;
      const steps = 14;
      for (let s = 0; s < steps; s += 1) {
        const t = s / steps;
        const omt = 1 - t;
        airArc.push([
          omt * omt * a[0] + 2 * omt * t * mx + t * t * b[0],
          omt * omt * a[1] + 2 * omt * t * my + t * t * b[1],
        ]);
      }
    }
    airArc.push([end[0], end[1]]);
    groundShadow = waypoints.map((p) => [p[0], p[1]] as Vec2);
  } else {
    // Already curved waypoints: smooth airborne path and project ground chord shadow below
    airArc = smoothRoutePolyline(waypoints, 4);
    const shadowSteps = 12;
    const shadowLift = Math.min(18, Math.max(4, chordLen * 0.025));
    groundShadow = [];
    for (let s = 0; s <= shadowSteps; s += 1) {
      const t = s / shadowSteps;
      const sag = Math.sin(t * Math.PI) * shadowLift;
      groundShadow.push([
        start[0] + chordDx * t,
        start[1] + chordDy * t + sag,
      ]);
    }
  }

  const { sample, totalLength } = sampleRouteMidpoint(airArc);
  return { airArc, groundShadow, midpoint: sample, totalLength };
}

/**
 * Draws a crisp stylized mid-flight aircraft silhouette oriented along `angleRad`.
 */
export function drawAirplaneGlyph(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  angleRad: number,
  size: number,
  fillColor: string,
  haloColor: string,
): void {
  const s = Math.max(3.6, size);
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(angleRad);
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  const tracePlane = (): void => {
    ctx.beginPath();
    // Nose tip -> starboard fuselage -> swept main wing -> tailplane -> port mirror
    ctx.moveTo(s * 1.05, 0);
    ctx.lineTo(s * 0.34, s * 0.16);
    ctx.lineTo(-s * 0.24, s * 0.92);
    ctx.lineTo(-s * 0.44, s * 0.86);
    ctx.lineTo(-s * 0.14, s * 0.16);
    ctx.lineTo(-s * 0.66, s * 0.12);
    ctx.lineTo(-s * 0.94, s * 0.42);
    ctx.lineTo(-s * 1.06, s * 0.36);
    ctx.lineTo(-s * 0.88, 0);
    ctx.lineTo(-s * 1.06, -s * 0.36);
    ctx.lineTo(-s * 0.94, -s * 0.42);
    ctx.lineTo(-s * 0.66, -s * 0.12);
    ctx.lineTo(-s * 0.14, -s * 0.16);
    ctx.lineTo(-s * 0.44, -s * 0.86);
    ctx.lineTo(-s * 0.24, -s * 0.92);
    ctx.lineTo(s * 0.34, -s * 0.16);
    ctx.closePath();
  };

  tracePlane();
  ctx.strokeStyle = haloColor;
  ctx.lineWidth = Math.max(1.8, s * 0.42);
  ctx.stroke();

  ctx.fillStyle = fillColor;
  ctx.fill();
  ctx.restore();
}

export interface SlicedPolylineResult {
  built: Vec2[];
  planned: Vec2[];
  totalLength: number;
  builtLength: number;
}

/**
 * Slices any 2D polyline (including an already-arched parabolic `air_lane` curve)
 * strictly by cumulative Euclidean arc-length proportion `progress` in `[0, 1]`.
 * Shared cleanly across Studio Canvas 2D and WorldLoom Runtime.
 */
export function sliceRoutePolylineByArcLength(
  points: readonly Vec2[],
  progress: number,
): SlicedPolylineResult {
  const p = Number.isFinite(progress) ? Math.max(0, Math.min(1, progress)) : 1;
  if (points.length === 0) {
    return { built: [], planned: [], totalLength: 0, builtLength: 0 };
  }
  if (points.length === 1) {
    const pt: Vec2 = [points[0][0], points[0][1]];
    if (p <= 0) return { built: [], planned: [pt], totalLength: 0, builtLength: 0 };
    if (p >= 1) return { built: [pt], planned: [], totalLength: 0, builtLength: 0 };
    return { built: [pt], planned: [[pt[0], pt[1]]], totalLength: 0, builtLength: 0 };
  }

  const segLengths: number[] = new Array(points.length - 1);
  let totalLength = 0;
  for (let i = 0; i < points.length - 1; i += 1) {
    const len = Math.hypot(
      points[i + 1][0] - points[i][0],
      points[i + 1][1] - points[i][1],
    );
    segLengths[i] = len;
    totalLength += len;
  }

  if (p <= 0 || totalLength <= 1e-9) {
    if (p >= 1) {
      return {
        built: points.map((pt) => [pt[0], pt[1]] as Vec2),
        planned: [],
        totalLength,
        builtLength: totalLength,
      };
    }
    return {
      built: [],
      planned: points.map((pt) => [pt[0], pt[1]] as Vec2),
      totalLength,
      builtLength: 0,
    };
  }
  if (p >= 1) {
    return {
      built: points.map((pt) => [pt[0], pt[1]] as Vec2),
      planned: [],
      totalLength,
      builtLength: totalLength,
    };
  }

  const targetDist = totalLength * p;
  const built: Vec2[] = [[points[0][0], points[0][1]]];
  const planned: Vec2[] = [];
  let acc = 0;
  let splitDone = false;

  const isClose = (a: Vec2, b: Vec2): boolean =>
    Math.hypot(a[0] - b[0], a[1] - b[1]) <= 1e-7;

  for (let i = 0; i < segLengths.length; i += 1) {
    const segLen = segLengths[i];
    const a = points[i];
    const b = points[i + 1];
    if (!splitDone) {
      if (acc + segLen < targetDist - 1e-9) {
        built.push([b[0], b[1]]);
        acc += segLen;
      } else {
        const remaining = Math.max(0, targetDist - acc);
        const t = segLen > 1e-9 ? Math.max(0, Math.min(1, remaining / segLen)) : 0;
        const splitPt: Vec2 = [
          a[0] + (b[0] - a[0]) * t,
          a[1] + (b[1] - a[1]) * t,
        ];
        if (!isClose(built[built.length - 1], splitPt)) {
          built.push(splitPt);
        }
        planned.push([splitPt[0], splitPt[1]]);
        if (!isClose(splitPt, b)) {
          planned.push([b[0], b[1]]);
        }
        splitDone = true;
      }
    } else if (planned.length === 0 || !isClose(planned[planned.length - 1], b)) {
      planned.push([b[0], b[1]]);
    }
  }

  if (!splitDone) {
    return {
      built: points.map((pt) => [pt[0], pt[1]] as Vec2),
      planned: [],
      totalLength,
      builtLength: totalLength,
    };
  }
  return { built, planned, totalLength, builtLength: targetDist };
}

export interface SlicedAirLaneGeometry extends AirLaneGeometry {
  /** Built elevated arc portion `[0 .. progress]` along the true full parabolic flight curve. */
  builtArc: Vec2[];
  /** Remaining planned elevated arc portion `[progress .. 1]` along the same flight curve. */
  plannedArc: Vec2[];
  /** Midpoint of the built arc (for aircraft placement when partially built). */
  builtMidpoint: RouteArcSample | null;
}

/**
 * Arches the FULL air_lane route curve FIRST, then slices the already-arched parabolic curve
 * by exact arc-length proportion `progress` in `[0, 1]`, guaranteeing the built endpoint stays
 * aloft on the true flight parabola with zero mid-flight ground plunge.
 */
export function buildSlicedAirLaneGeometry(
  waypoints: readonly Vec2[],
  progress: number,
): SlicedAirLaneGeometry {
  const full = buildAirLaneGeometry(waypoints);
  const sliced = sliceRoutePolylineByArcLength(full.airArc, progress);
  const builtMid = sampleRouteMidpoint(sliced.built).sample;
  return {
    ...full,
    builtArc: sliced.built,
    plannedArc: sliced.planned,
    builtMidpoint: builtMid,
  };
}

function drawAirLane(
  ctx: CanvasRenderingContext2D,
  rawWaypoints: readonly Vec2[],
  route: RouteEntity,
  theme: ThemeTokens,
  scaleComp: number,
  options: { drawDisruptedMarks?: boolean; preArched?: boolean; skipGroundShadow?: boolean } = {},
): void {
  const isPreArched = options.preArched === true;
  const geom: AirLaneGeometry = isPreArched
    ? (() => {
        const arc = rawWaypoints.map((p) => [p[0], p[1]] as Vec2);
        const { sample, totalLength } = sampleRouteMidpoint(arc);
        return { airArc: arc, groundShadow: [], midpoint: sample, totalLength };
      })()
    : buildAirLaneGeometry(rawWaypoints);
  if (geom.airArc.length < 2) return;

  const isBuilding = route.status === 'building';
  const isDisrupted = route.status === 'disrupted';
  const hasPartialProgress =
    !isPreArched &&
    isBuilding &&
    typeof route.progress === 'number' &&
    Number.isFinite(route.progress) &&
    route.progress > 0 &&
    route.progress < 1;

  const activeSkyColor = theme.isDark
    ? '#38bdf8'
    : theme.id === 'parchment-fantasy'
      ? '#0e7490'
      : '#0284c7';
  const primaryColor = isDisrupted
    ? theme.routes.disruptedColor
    : isBuilding && !hasPartialProgress
      ? theme.routes.buildingColor
      : activeSkyColor;

  const shadowColor = theme.isDark
    ? 'rgba(56, 189, 248, 0.22)'
    : 'rgba(15, 23, 42, 0.18)';

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // 1. Subtle ground-level shadow projection arc (always full chord; never sliced into mid-flight plunge)
  if (!options.skipGroundShadow && geom.groundShadow.length >= 2) {
    ctx.save();
    ctx.strokeStyle = shadowColor;
    ctx.globalAlpha = isBuilding ? 0.45 : 0.82;
    ctx.lineWidth = Math.max(1.0, 1.35 * scaleComp);
    ctx.setLineDash([4 * scaleComp, 6 * scaleComp]);
    tracePolyline(ctx, geom.groundShadow);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();
  }

  if (hasPartialProgress) {
    // Arch FULL curve FIRST, then slice along the elevated parabola by exact arc length
    const sliced = sliceRoutePolylineByArcLength(geom.airArc, route.progress!);

    // 2a. Remaining planned tail aloft (dashed preview)
    if (sliced.planned.length >= 2) {
      ctx.save();
      ctx.strokeStyle = theme.typography.haloColor;
      ctx.globalAlpha = 0.28;
      ctx.lineWidth = Math.max(2.2, 3.2 * scaleComp);
      tracePolyline(ctx, sliced.planned);
      ctx.stroke();

      ctx.globalAlpha = 0.65;
      ctx.strokeStyle = theme.routes.buildingColor;
      ctx.lineWidth = Math.max(1.2, 1.65 * scaleComp);
      ctx.setLineDash([5 * scaleComp, 6 * scaleComp]);
      tracePolyline(ctx, sliced.planned);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();
    }

    // 2b. Built elevated arc portion aloft (solid/crisp sky corridor ending at true parabolic point)
    if (sliced.built.length >= 2) {
      ctx.save();
      ctx.strokeStyle = theme.typography.haloColor;
      ctx.globalAlpha = theme.id === 'tracing-overlay' ? 0.72 : 0.5;
      ctx.lineWidth = Math.max(2.6, 3.8 * scaleComp);
      tracePolyline(ctx, sliced.built);
      ctx.stroke();
      ctx.restore();

      ctx.globalAlpha = 0.94;
      ctx.strokeStyle = activeSkyColor;
      ctx.lineWidth = Math.max(1.45, 2.05 * scaleComp);
      ctx.setLineDash([]);
      tracePolyline(ctx, sliced.built);
      ctx.stroke();

      // Aloft construction head beacon at exact arc-length cut point
      const tip = sliced.built[sliced.built.length - 1];
      const builtMid = sampleRouteMidpoint(sliced.built);
      if (builtMid.sample && builtMid.totalLength >= 36) {
        drawAirplaneGlyph(
          ctx,
          tip[0],
          tip[1],
          builtMid.sample.angle,
          5.8 * scaleComp,
          activeSkyColor,
          theme.typography.haloColor,
        );
      }
    }

    ctx.restore();
    return;
  }

  // 2. Soft halo casing under the elevated flight arc for contrast over artwork/terrain
  ctx.save();
  ctx.strokeStyle = theme.typography.haloColor;
  ctx.globalAlpha = isBuilding ? 0.34 : theme.id === 'tracing-overlay' ? 0.72 : 0.5;
  ctx.lineWidth = Math.max(2.6, 3.8 * scaleComp);
  tracePolyline(ctx, geom.airArc);
  ctx.stroke();
  ctx.restore();

  // 3. Elevated parabolic flight corridor
  ctx.globalAlpha = isBuilding ? 0.74 : 0.94;
  ctx.strokeStyle = primaryColor;
  ctx.lineWidth = Math.max(1.35, 1.95 * scaleComp);
  ctx.setLineDash(
    isDisrupted
      ? [6 * scaleComp, 8 * scaleComp]
      : isBuilding
        ? [5 * scaleComp, 6 * scaleComp]
        : [10 * scaleComp, 4.8 * scaleComp],
  );
  tracePolyline(ctx, geom.airArc);
  ctx.stroke();
  ctx.setLineDash([]);

  // 4. Crisp mid-flight airplane silhouette at arc midpoint
  if (geom.midpoint && geom.totalLength >= 36) {
    drawAirplaneGlyph(
      ctx,
      geom.midpoint.point[0],
      geom.midpoint.point[1],
      geom.midpoint.angle,
      6.4 * scaleComp,
      primaryColor,
      theme.typography.haloColor,
    );
  }

  // 5. Subtle directional flight chevrons on long corridors (skipping center occupied by aircraft)
  if (route.status === 'active' && geom.totalLength >= 220) {
    const chevrons = sampleRouteAlongArc(geom.airArc, 96 * scaleComp, 52 * scaleComp);
    const midDist = geom.totalLength * 0.5;
    ctx.strokeStyle = primaryColor;
    ctx.lineWidth = Math.max(1.1, 1.45 * scaleComp);
    ctx.globalAlpha = 0.78;
    for (const c of chevrons) {
      if (Math.abs(c.distance - midDist) < 28 * scaleComp) continue;
      const sz = 4.0 * scaleComp;
      const backX = c.point[0] - Math.cos(c.angle) * sz;
      const backY = c.point[1] - Math.sin(c.angle) * sz;
      ctx.beginPath();
      ctx.moveTo(backX + c.normal[0] * sz * 0.65, backY + c.normal[1] * sz * 0.65);
      ctx.lineTo(c.point[0], c.point[1]);
      ctx.lineTo(backX - c.normal[0] * sz * 0.65, backY - c.normal[1] * sz * 0.65);
      ctx.stroke();
    }
  } else if (isDisrupted && options.drawDisruptedMarks !== false) {
    const crosses = sampleRouteAlongArc(geom.airArc, 54 * scaleComp, 27 * scaleComp);
    drawDisruptedCrosses(
      ctx,
      crosses,
      theme.routes.disruptedColor,
      3.4 * scaleComp,
      theme.typography.haloColor,
    );
  }

  ctx.restore();
}

/**
 * Shared high-altitude air-lane stroke primitive (reused by Studio and WorldLoom Runtime).
 */
export function drawAirLaneStroke(
  ctx: CanvasRenderingContext2D,
  rawWaypoints: readonly Vec2[],
  status: RouteEntity['status'],
  theme: ThemeTokens,
  scaleComp: number,
  options: {
    drawDisruptedMarks?: boolean;
    preArched?: boolean;
    skipGroundShadow?: boolean;
    progress?: number;
  } = {},
): void {
  const pseudoRoute: RouteEntity = {
    id: '',
    name: '',
    kind: 'air_lane',
    status,
    progress: options.progress,
    waypoints: [],
    source: 'generated',
  };
  drawAirLane(ctx, rawWaypoints, pseudoRoute, theme, scaleComp, options);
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
 * Painter's order: sea lanes -> roads -> railways -> air lanes (sky corridors topmost).
 * Respects 3-tier Zoom LOD:
 *   - `'world'` (`scale < 0.8`): shows trunk railways, sea lanes, and major-hub air lanes
 *     (connecting capital / airport / city hubs); hides secondary roads and local feeder flights.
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

  // Build major-hub ID set for world-tier air_lane LOD anti-spiderweb filtering
  let hubSet: ReadonlySet<string> | null = options.hubSettlementIds ?? null;
  if (!hubSet && options.settlements && options.settlements.length > 0) {
    const derived = new Set<string>();
    for (let i = 0; i < options.settlements.length; i += 1) {
      const s = options.settlements[i];
      if (s.kind === 'capital' || s.kind === 'airport' || s.kind === 'city') {
        derived.add(s.id);
      }
    }
    hubSet = derived;
  }

  const orderWeight = (kind: RouteEntity['kind']): number => {
    if (kind === 'sea_lane') return 0;
    if (kind === 'road') return 1;
    if (kind === 'railway') return 2;
    return 3; // air_lane highest in the sky
  };

  const sorted = [...routes].sort(
    (a, b) => orderWeight(a.kind) - orderWeight(b.kind),
  );

  for (const route of sorted) {
    if (!route.waypoints || route.waypoints.length < 2) continue;

    const isSelected = options.selectedEntityId === route.id;
    const isHighlighted = Boolean(options.highlightedEntityIds?.has(route.id));

    // World tier (`scale < 0.8`): spotlight trunk railways, sea lanes & major-hub air corridors
    if (!options.disableLodFiltering && lodTier === 'world' && !isSelected && !isHighlighted) {
      if (route.kind === 'road') {
        continue;
      }
      if (route.kind === 'air_lane' && hubSet && hubSet.size > 0) {
        const hasEndpointRef = Boolean(route.fromId || route.toId);
        if (hasEndpointRef) {
          const fromIsHub = !route.fromId || hubSet.has(route.fromId);
          const toIsHub = !route.toId || hubSet.has(route.toId);
          if (!fromIsHub || !toIsHub) {
            continue;
          }
        }
      }
    }

    const smoothed =
      route.kind === 'air_lane'
        ? buildAirLaneGeometry(route.waypoints).airArc
        : smoothRoutePolyline(route.waypoints, 4);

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

    const hasSurfaceProgress =
      route.kind !== 'air_lane' &&
      route.status === 'building' &&
      typeof route.progress === 'number' &&
      Number.isFinite(route.progress) &&
      route.progress > 0 &&
      route.progress < 1;

    if (route.kind === 'air_lane') {
      drawAirLane(ctx, route.waypoints, route, theme, scaleComp);
    } else if (hasSurfaceProgress) {
      const sliced = sliceRoutePolylineByArcLength(smoothed, route.progress!);
      if (sliced.planned.length >= 2) {
        if (route.kind === 'railway') {
          drawRailway(ctx, sliced.planned, route, theme, scaleComp);
        } else if (route.kind === 'sea_lane') {
          drawSeaLane(ctx, sliced.planned, route, theme, scaleComp);
        } else {
          drawRoad(ctx, sliced.planned, route, theme, scaleComp);
        }
      }
      if (sliced.built.length >= 2) {
        const builtRoute: RouteEntity = { ...route, status: 'active' };
        if (route.kind === 'railway') {
          drawRailway(ctx, sliced.built, builtRoute, theme, scaleComp);
        } else if (route.kind === 'sea_lane') {
          drawSeaLane(ctx, sliced.built, builtRoute, theme, scaleComp);
        } else {
          drawRoad(ctx, sliced.built, builtRoute, theme, scaleComp);
        }
      }
    } else if (route.kind === 'railway') {
      drawRailway(ctx, smoothed, route, theme, scaleComp);
    } else if (route.kind === 'sea_lane') {
      drawSeaLane(ctx, smoothed, route, theme, scaleComp);
    } else {
      drawRoad(ctx, smoothed, route, theme, scaleComp);
    }
  }
}
