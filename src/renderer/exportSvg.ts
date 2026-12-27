import { airportSymbol } from './airportSymbol';
import { urbanAreasSvg } from './world/metro';
import { aerialSites } from './world/sky';
import { islandOutlines } from '../engine/world/skyIslands';
/**
 * World Map Studio — 100% Headless True-Vector 10-Layer SVG Exporter
 *
 * Pure TypeScript, ZERO DOM / Canvas / React dependencies (runs cleanly in Node).
 * Produces publication-ready, vector-editor-friendly (Figma / Illustrator / Inkscape)
 * SVG 1.1 with:
 *   - 10 canonical semantic <g id="layer-..."> groups
 *   - All map typography cleanly consolidated at top in <g id="layer-labels">
 *   - Crisp vector double-track railways, sleepers, roads, sea lanes & disrupted indicators
 *   - Strict XML escaping & attribute sanitization (zero <script>, on*, or <image>)
 *   - Offline system font stacks only
 *   - Configurable coordinate decimal precision (default 2)
 */

import {
  createDefaultLayerVisibility,
  type AnnotationEntity,
  type ExportSvgOptions,
  type LayerVisibility,
  type MapDocumentV1,
  type RenderScene,
  type RenderedRiver,
  type RouteEntity,
  type SettlementEntity,
  type ThemeTokens,
  type TransientOverlayPin,
  type Vec2,
} from '../schema';
import { getThemeTokens } from '../themes';
import { sourceBiomeColor } from './world/terrainPalettes';
import { resolveBackdropBounds } from './backdropRenderer';
import {
  extractContourSegments,
  getBathymetryZonePalette,
  getHypsometricLandPalette,
  resolveBathymetryContourColor,
  resolveCellBathymetryZone,
  resolveElevationContourColor,
  resolveHypsometricBandIndex,
  resolveLabelColor,
  resolveLabelFontFamily,
} from './canvasRenderer';
import {
  buildAirLaneGeometry,
  buildOverlandHubDegreeMap,
  collectRailwayStationHubs,
  uniqueTrunkSections,
  crossingMarks,
  resolveAirLaneVisualStyle,
  resolveRailwayVisualStyle,
  resolveRoadTierStyle,
  resolveRoadVisualTier,
  sampleRouteAlongArc,
  smoothRoutePolyline,
  type VisualRoadTier,
} from './drawRoutes';
import {
  buildStreetLayoutSvg,
  getStreetLayoutBackdropColor,
} from './drawStreetLayout';
import {
  filterStreetLayoutBoundaryAnchors,
  filterStreetLayoutRoutes,
} from './overlayModel';
import {
  CLASSICAL_SERIF_FONT,
  solveStreetLayoutBoundaryAnchorPlaques,
} from './streetLayoutGeometry';
import {
  buildReliefStampLayout,
  buildReliefStampsSvg,
  shouldRenderReliefStamps,
} from './reliefStamps';
import {
  buildStarPolygon,
  collectFarmlandFurrows,
  formatBoundaryAnchorText,
  getSettlementRadius,
  resolveAnnotationBadgeKind,
  resolveOverlayPinColor,
  resolveRealmBorderColor,
  resolveRealmPaletteColor,
  selectContourElevationLabels,
  selectMajorRiverLabels,
} from './drawSymbols';
import {
  estimateTextWidth,
  getLabelLetterSpacing,
  layoutVisibleLabels,
  type PositionedLabel,
} from './labels';
import { computeScaleBarMetrics, formatScaleNumber } from './viewport';

export const SVG_LAYER_IDS = [
  'layer-background',
  'layer-biomes',
  'layer-terrain',
  'layer-realms',
  'layer-provinces',
  'layer-water',
  'layer-routes',
  'layer-settlements',
  'layer-annotations',
  'layer-decorations',
  'layer-labels',
] as const;

export type SvgLayerId = (typeof SVG_LAYER_IDS)[number];

const SAFE_COLOR_REGEX =
  /^(?:#[0-9a-fA-F]{3,8}|rgba?\(\s*[\d.,\s%]+\)|hsla?\(\s*[\d.,\s%deg]+\)|[a-zA-Z]{3,20}|none|transparent)$/;

/**
 * Escapes all 5 XML special characters safely for text content and attribute values.
 */
export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function sanitizeColor(color: string | undefined, fallback: string): string {
  if (!color) return fallback;
  const trimmed = color.trim();
  if (SAFE_COLOR_REGEX.test(trimmed)) {
    return trimmed;
  }
  return fallback;
}

function sanitizeId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_');
  return /^[a-zA-Z_]/.test(cleaned) ? cleaned : `id_${cleaned}`;
}

function createFormatter(precision: number): (n: number) => string {
  const digits = Math.max(0, Math.min(6, Math.round(precision)));
  return (n: number): string => {
    if (!Number.isFinite(n)) return '0';
    const fixed = n.toFixed(digits);
    const trimmed =
      digits > 0 ? fixed.replace(/\.?0+$/, '') : fixed;
    return trimmed === '-0' || trimmed === '' ? '0' : trimmed;
  };
}

function signedRingAreaScreen(ring: readonly Vec2[]): number {
  const n = ring.length;
  if (n < 3) return 0;
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    const a = ring[i];
    const b = ring[(i + 1) % n];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum * 0.5;
}

function orientedPolygonRingToPath(
  ring: readonly Vec2[],
  expectClockwise: boolean,
  fmt: (n: number) => string,
): string {
  if (ring.length < 3) return '';
  const area = signedRingAreaScreen(ring);
  if (Math.abs(area) <= 1e-6) return '';
  const reverse = expectClockwise ? area < 0 : area > 0;
  if (!reverse) {
    let d = `M${fmt(ring[0][0])},${fmt(ring[0][1])}`;
    for (let i = 1; i < ring.length; i += 1) {
      d += `L${fmt(ring[i][0])},${fmt(ring[i][1])}`;
    }
    return `${d}Z`;
  }
  const last = ring.length - 1;
  let d = `M${fmt(ring[last][0])},${fmt(ring[last][1])}`;
  for (let i = last - 1; i >= 0; i -= 1) {
    d += `L${fmt(ring[i][0])},${fmt(ring[i][1])}`;
  }
  return `${d}Z`;
}

function polygonRingToPath(
  ring: readonly Vec2[],
  fmt: (n: number) => string,
): string {
  if (ring.length < 3) return '';
  let d = `M${fmt(ring[0][0])},${fmt(ring[0][1])}`;
  for (let i = 1; i < ring.length; i += 1) {
    d += `L${fmt(ring[i][0])},${fmt(ring[i][1])}`;
  }
  return `${d}Z`;
}

function polylineToPath(
  points: readonly Vec2[],
  fmt: (n: number) => string,
): string {
  if (points.length < 2) return '';
  let d = `M${fmt(points[0][0])},${fmt(points[0][1])}`;
  for (let i = 1; i < points.length; i += 1) {
    d += `L${fmt(points[i][0])},${fmt(points[i][1])}`;
  }
  return d;
}

/* -------------------------------------------------------------------------- */
/* Layer Builders                                                             */
/* -------------------------------------------------------------------------- */

function buildRiverSvg(
  river: RenderedRiver,
  theme: ThemeTokens,
  fmt: (n: number) => string,
): string {
  const pts = river.points;
  if (pts.length < 2) return '';
  const color = sanitizeColor(theme.water.riverStroke, '#598291');
  const segs: string[] = [];
  for (let i = 0; i < pts.length - 1; i += 1) {
    const w0 = river.widths[i] ?? 1.2;
    const w1 = river.widths[i + 1] ?? w0;
    const w = Math.max(0.75, Math.min(7, (w0 + w1) * 0.5));
    segs.push(
      `<line x1="${fmt(pts[i][0])}" y1="${fmt(pts[i][1])}" x2="${fmt(pts[i + 1][0])}" y2="${fmt(pts[i + 1][1])}" stroke="${color}" stroke-width="${fmt(w)}" stroke-linecap="round"/>`,
    );
  }
  return `<g id="river-${sanitizeId(river.id)}" data-river-id="${escapeXml(river.id)}">${segs.join('')}</g>`;
}

function buildAirplanePathSvg(
  cx: number,
  cy: number,
  angleDeg: number,
  size: number,
  fill: string,
  halo: string,
  fmt: (n: number) => string,
): string {
  const s = Math.max(3.6, size);
  const d =
    `M${fmt(s * 1.05)},0` +
    `L${fmt(s * 0.34)},${fmt(s * 0.16)}` +
    `L${fmt(-s * 0.24)},${fmt(s * 0.92)}` +
    `L${fmt(-s * 0.44)},${fmt(s * 0.86)}` +
    `L${fmt(-s * 0.14)},${fmt(s * 0.16)}` +
    `L${fmt(-s * 0.66)},${fmt(s * 0.12)}` +
    `L${fmt(-s * 0.94)},${fmt(s * 0.42)}` +
    `L${fmt(-s * 1.06)},${fmt(s * 0.36)}` +
    `L${fmt(-s * 0.88)},0` +
    `L${fmt(-s * 1.06)},${fmt(-s * 0.36)}` +
    `L${fmt(-s * 0.94)},${fmt(-s * 0.42)}` +
    `L${fmt(-s * 0.66)},${fmt(-s * 0.12)}` +
    `L${fmt(-s * 0.14)},${fmt(-s * 0.16)}` +
    `L${fmt(-s * 0.44)},${fmt(-s * 0.86)}` +
    `L${fmt(-s * 0.24)},${fmt(-s * 0.92)}` +
    `L${fmt(s * 0.34)},${fmt(-s * 0.16)}Z`;
  return `<path d="${d}" transform="translate(${fmt(cx)},${fmt(cy)}) rotate(${fmt(angleDeg)})" fill="${fill}" stroke="${halo}" stroke-width="${fmt(Math.max(1.5, s * 0.36))}" stroke-linejoin="round" paint-order="stroke"/>`;
}

function buildAirshipCompassPathSvg(
  cx: number,
  cy: number,
  angleDeg: number,
  size: number,
  fill: string,
  halo: string,
  fmt: (n: number) => string,
): string {
  const s = Math.max(3.6, size);
  const d =
    `M${fmt(s * 1.08)},0` +
    `Q${fmt(s * 0.62)},${fmt(s * 0.34)} ${fmt(s * 0.14)},${fmt(s * 0.34)}` +
    `L${fmt(-s * 0.02)},${fmt(s * 0.78)}` +
    `L${fmt(-s * 0.18)},${fmt(s * 0.32)}` +
    `Q${fmt(-s * 0.58)},${fmt(s * 0.28)} ${fmt(-s * 0.88)},${fmt(s * 0.12)}` +
    `L${fmt(-s * 1.06)},${fmt(s * 0.38)}` +
    `L${fmt(-s * 0.96)},0` +
    `L${fmt(-s * 1.06)},${fmt(-s * 0.38)}` +
    `L${fmt(-s * 0.88)},${fmt(-s * 0.12)}` +
    `Q${fmt(-s * 0.58)},${fmt(-s * 0.28)} ${fmt(-s * 0.18)},${fmt(-s * 0.32)}` +
    `L${fmt(-s * 0.02)},${fmt(-s * 0.78)}` +
    `L${fmt(s * 0.14)},${fmt(-s * 0.34)}` +
    `Q${fmt(s * 0.62)},${fmt(-s * 0.34)} ${fmt(s * 1.08)},0Z`;
  return (
    `<g transform="translate(${fmt(cx)},${fmt(cy)}) rotate(${fmt(angleDeg)})">` +
    `<path d="${d}" fill="${fill}" stroke="${halo}" stroke-width="${fmt(Math.max(1.4, s * 0.34))}" stroke-linejoin="round" paint-order="stroke"/>` +
    `<circle cx="${fmt(s * 0.06)}" cy="0" r="${fmt(Math.max(0.85, s * 0.16))}" fill="${halo}"/>` +
    `</g>`
  );
}

function buildRouteSvg(
  route: RouteEntity,
  theme: ThemeTokens,
  fmt: (n: number) => string,
  options?: { roadTier?: VisualRoadTier; eraPreset?: string; section?: number },
): string {
  if (!route.waypoints || route.waypoints.length < 2) return '';
  const airGeom =
    route.kind === 'air_lane' ? buildAirLaneGeometry(route.waypoints, route.extensions?.['wms.planRef']?.kind === 'air_lane') : null;
  const smoothed = airGeom ? airGeom.airArc : options?.section !== undefined ? route.waypoints : smoothRoutePolyline(route.waypoints, 4);
  const centerPath = polylineToPath(smoothed, fmt);
  const halo = sanitizeColor(theme.typography.haloColor, '#f6ecd7');

  const isBuilding = route.status === 'building';
  const isDisrupted = route.status === 'disrupted';
  const roadTierAttr =
    route.kind === 'road' ? ` data-road-tier="${options?.roadTier ?? 2}"` : '';

  const groupOpen = `<g id="route-${sanitizeId(route.id)}${options?.section ? '-part-' + options.section : ''}" data-route-id="${escapeXml(route.id)}" data-route-kind="${escapeXml(route.kind)}"${roadTierAttr} data-route-status="${escapeXml(route.status)}"${isBuilding ? ' opacity="0.74"' : ''}>`;
  const parts: string[] = [];

  if (route.kind === 'railway') {
    const railStyle = resolveRailwayVisualStyle(theme);
    const baseW = Math.max(0.96, theme.routes.railwayWidth * 0.46);
    const trackColor = sanitizeColor(
      isDisrupted
        ? theme.routes.disruptedColor
        : isBuilding
          ? theme.routes.buildingColor
          : railStyle.trackColor,
      '#21262e',
    );
    const sleeperColor = sanitizeColor(
      isDisrupted
        ? theme.routes.disruptedColor
        : isBuilding
          ? theme.routes.buildingColor
          : railStyle.sleeperColor,
      '#323944',
    );
    const ballastColor = sanitizeColor(railStyle.ballastColor, halo);


    if (railStyle.glowColor && !isBuilding) {
      parts.push(
        `<path d="${centerPath}" fill="none" stroke="${sanitizeColor(isDisrupted ? theme.routes.disruptedColor : railStyle.glowColor, '#94a3b8')}" stroke-opacity="${isDisrupted ? '0.24' : '0.18'}" stroke-width="${fmt(baseW * 2.4)}" stroke-linecap="round" stroke-linejoin="round"/>`,
      );
    }

    // Match the world overview.
    parts.push(
      `<path d="${centerPath}" fill="none" stroke="${ballastColor}" stroke-opacity="${isBuilding ? '0.26' : '0.48'}" stroke-width="${fmt(baseW + 1.1)}" stroke-linecap="round" stroke-linejoin="round"/>`,
    );

    // 2. Rhythmic perpendicular iron sleepers (ties)
    const tieSpacing = 10.5;
    const tieHalf = 1.55;
    const ties = sampleRouteAlongArc(smoothed, tieSpacing, tieSpacing * 0.5);
    let tiesD = '';
    for (let i = 0; i < ties.length; i += 1) {
      if (isDisrupted && i % 3 === 1) continue;
      const t = ties[i];
      tiesD += `M${fmt(t.point[0] - t.normal[0] * tieHalf)},${fmt(t.point[1] - t.normal[1] * tieHalf)}L${fmt(t.point[0] + t.normal[0] * tieHalf)},${fmt(t.point[1] + t.normal[1] * tieHalf)}`;
    }
    if (tiesD) {
      parts.push(
        `<path data-route-detail="rail-sleepers" d="${tiesD}" fill="none" stroke="${sleeperColor}" stroke-width="0.79" stroke-linecap="round"/>`,
      );
    }

    // 3. Continuous iron-charcoal main track
    const dashAttr = isBuilding
      ? ' stroke-dasharray="6.5 5"'
      : isDisrupted
        ? ' stroke-dasharray="9 8"'
        : '';
    parts.push(
      `<path d="${centerPath}" fill="none" stroke="${trackColor}" stroke-width="${fmt(baseW)}" stroke-linecap="round" stroke-linejoin="round"${dashAttr}/>`,
    );

  } else if (route.kind === 'sea_lane') {
    const color = sanitizeColor(
      isDisrupted
        ? theme.routes.disruptedColor
        : isBuilding
          ? theme.routes.buildingColor
          : theme.routes.seaLaneColor,
      '#486c7d',
    );
    const dash = isDisrupted ? '3 8' : '2.2 6';
    parts.push(
      `<path d="${centerPath}" fill="none" stroke="${color}" stroke-opacity="0.82" stroke-width="${fmt(theme.routes.seaLaneWidth)}" stroke-dasharray="${dash}" stroke-linecap="round" stroke-linejoin="round"/>`,
    );
    // Subtle nautical waypoint beads on active sea lanes (matches Canvas 2D drawSeaLane)
    if (route.status === 'active') {
      const beads = sampleRouteAlongArc(smoothed, 44, 22);
      if (beads.length > 0) {
        const beadR = fmt(Math.max(1.2, theme.routes.seaLaneWidth * 0.9));
        const circles = beads
          .map(
            (b) =>
              `<circle cx="${fmt(b.point[0])}" cy="${fmt(b.point[1])}" r="${beadR}"/>`,
          )
          .join('');
        parts.push(
          `<g data-route-detail="sea-beads" fill="${color}" fill-opacity="0.82">${circles}</g>`,
        );
      }
    }
  } else if (route.kind === 'air_lane' && airGeom) {
    const airStyle = resolveAirLaneVisualStyle(theme, options?.eraPreset);
    const color = sanitizeColor(
      isDisrupted
        ? theme.routes.disruptedColor
        : isBuilding
          ? theme.routes.buildingColor
          : airStyle.color,
      '#94692c',
    );
    const shadowColor = sanitizeColor(airStyle.shadowColor, 'rgba(92, 68, 42, 0.15)');
    const shadowD = polylineToPath(airGeom.groundShadow, fmt);
    if (shadowD) {
      parts.push(
        `<path d="${shadowD}" fill="none" stroke="${shadowColor}" stroke-width="${fmt(airStyle.useModernJetliner ? 1.25 : 1.0)}" stroke-dasharray="4 6" stroke-linecap="round" stroke-linejoin="round"/>`,
      );
    }
    const dash = isDisrupted
      ? '6 8'
      : isBuilding
        ? '5 6'
        : airStyle.dash.map(fmt).join(' ');
    parts.push(
      `<path d="${centerPath}" fill="none" stroke="${halo}" stroke-opacity="${theme.id === 'tracing-overlay' ? '0.7' : '0.45'}" stroke-width="${fmt(airStyle.lineWidth + 1.55)}" stroke-linecap="round" stroke-linejoin="round"/>`,
    );
    parts.push(
      `<path d="${centerPath}" fill="none" stroke="${color}" stroke-opacity="${airStyle.useModernJetliner ? '0.92' : '0.88'}" stroke-width="${fmt(airStyle.lineWidth)}" stroke-dasharray="${dash}" stroke-linecap="round" stroke-linejoin="round"/>`,
    );
    if (airGeom.midpoint && airGeom.totalLength >= 36) {
      const deg = (airGeom.midpoint.angle * 180) / Math.PI;
      parts.push(
        airStyle.useModernJetliner
          ? buildAirplanePathSvg(
              airGeom.midpoint.point[0],
              airGeom.midpoint.point[1],
              deg,
              6.2,
              color,
              halo,
              fmt,
            )
          : buildAirshipCompassPathSvg(
              airGeom.midpoint.point[0],
              airGeom.midpoint.point[1],
              deg,
              5.6,
              color,
              halo,
              fmt,
            ),
      );
    }
    // Subtle directional navigation chevrons on long active corridors (matches Canvas 2D drawAirLane)
    if (route.status === 'active' && airGeom.totalLength >= 220) {
      const chevrons = sampleRouteAlongArc(airGeom.airArc, 96, 52);
      const midDist = airGeom.totalLength * 0.5;
      const sz = airStyle.useModernJetliner ? 3.8 : 3.2;
      let chevD = '';
      for (const c of chevrons) {
        if (Math.abs(c.distance - midDist) < 28) continue;
        const backX = c.point[0] - Math.cos(c.angle) * sz;
        const backY = c.point[1] - Math.sin(c.angle) * sz;
        const lx = backX + c.normal[0] * sz * 0.65;
        const ly = backY + c.normal[1] * sz * 0.65;
        const rx = backX - c.normal[0] * sz * 0.65;
        const ry = backY - c.normal[1] * sz * 0.65;
        chevD += `M${fmt(lx)},${fmt(ly)}L${fmt(c.point[0])},${fmt(c.point[1])}L${fmt(rx)},${fmt(ry)}`;
      }
      if (chevD) {
        parts.push(
          `<path data-route-detail="air-chevrons" d="${chevD}" fill="none" stroke="${color}" stroke-opacity="0.74" stroke-width="${fmt(airStyle.useModernJetliner ? 1.35 : 1.1)}" stroke-linecap="round" stroke-linejoin="round"/>`,
        );
      }
    }
  } else {
    // 3-tier overland road hierarchy (Canvas == SVG parity)
    const tier: VisualRoadTier = options?.roadTier ?? 2;
    const tierStyle = resolveRoadTierStyle(tier, theme);
    const baseW = theme.routes.roadWidth;
    const w = baseW * tierStyle.casingWidthFactor;
    const color = sanitizeColor(
      isDisrupted
        ? theme.routes.disruptedColor
        : isBuilding
          ? theme.routes.buildingColor
          : tierStyle.casingColor,
      '#7c5636',
    );
    parts.push(
      `<path d="${centerPath}" fill="none" stroke="${halo}" stroke-opacity="${tier === 1 ? '0.55' : tier === 3 ? '0.32' : '0.44'}" stroke-width="${fmt(w + (tier === 1 ? 2.2 : tier === 3 ? 1.1 : 1.5))}" stroke-linecap="round" stroke-linejoin="round"/>`,
    );
    if (tierStyle.isCased && route.status === 'active') {
      // Tier 1 · Imperial Highway double-lined Cased Highway
      const coreColor = sanitizeColor(tierStyle.coreColor, '#f5e4bc');
      parts.push(
        `<path d="${centerPath}" fill="none" stroke="${color}" stroke-opacity="${fmt(tierStyle.alpha)}" stroke-width="${fmt(w)}" stroke-linecap="round" stroke-linejoin="round"/>`,
      );
      parts.push(
        `<path data-route-detail="highway-core" d="${centerPath}" fill="none" stroke="${coreColor}" stroke-opacity="0.95" stroke-width="${fmt(Math.max(0.85, baseW * tierStyle.coreWidthFactor))}" stroke-linecap="round" stroke-linejoin="round"/>`,
      );
    } else {
      const dashStr = isBuilding
        ? '4.5 5.5'
        : isDisrupted
          ? '6 7.5'
          : tierStyle.dash.length > 0
            ? tierStyle.dash.map(fmt).join(' ')
            : '';
      const dashAttr = dashStr ? ` stroke-dasharray="${dashStr}"` : '';
      parts.push(
        `<path d="${centerPath}" fill="none" stroke="${color}" stroke-opacity="${fmt(isBuilding ? 0.72 : tierStyle.alpha)}" stroke-width="${fmt(w)}"${dashAttr} stroke-linecap="round" stroke-linejoin="round"/>`,
      );
    }
  }

  // Disrupted warning cross marks
  if (isDisrupted) {
    const crosses = sampleRouteAlongArc(smoothed, 46, 23);
    const size = 3.6;
    let crossD = '';
    for (const c of crosses) {
      const [cx, cy] = c.point;
      crossD += `M${fmt(cx - size)},${fmt(cy - size)}L${fmt(cx + size)},${fmt(cy + size)}M${fmt(cx + size)},${fmt(cy - size)}L${fmt(cx - size)},${fmt(cy + size)}`;
    }
    if (crossD) {
      const warnColor = sanitizeColor(theme.routes.disruptedColor, '#b93829');
      parts.push(
        `<path d="${crossD}" fill="none" stroke="${halo}" stroke-width="2.6" stroke-linecap="round"/>`,
      );
      parts.push(
        `<path d="${crossD}" fill="none" stroke="${warnColor}" stroke-width="1.4" stroke-linecap="round"/>`,
      );
    }
  }

  return `${groupOpen}${parts.join('')}</g>`;
}

function buildSettlementSvg(
  settlement: SettlementEntity,
  theme: ThemeTokens,
  fmt: (n: number) => string,
): string {
  const [x, y] = settlement.position;
  const r = getSettlementRadius(settlement.kind);
  const halo = sanitizeColor(theme.typography.haloColor, '#f6ecd7');
  const isRuined = settlement.status === 'ruined';
  const fill = sanitizeColor(
    isRuined
      ? theme.settlements.ruinedColor
      : settlement.kind === 'capital'
        ? theme.settlements.capitalFill
        : settlement.kind === 'city' ||
            settlement.kind === 'fortress' ||
            settlement.kind === 'port' ||
            settlement.kind === 'airport'
          ? theme.settlements.cityFill
          : theme.settlements.townFill,
    '#efe3c8',
  );
  const stroke = sanitizeColor(
    isRuined
      ? theme.settlements.ruinedColor
      : settlement.kind === 'capital'
        ? theme.settlements.capitalStroke
        : settlement.kind === 'city' ||
            settlement.kind === 'fortress' ||
            settlement.kind === 'port' ||
            settlement.kind === 'airport'
          ? theme.settlements.cityStroke
          : theme.settlements.townStroke,
    '#3a2211',
  );

  const parts: string[] = [];
  parts.push(
    `<circle cx="${fmt(x)}" cy="${fmt(y)}" r="${fmt(r + (settlement.kind === 'village' ? 1.5 : 2.2))}" fill="${halo}" fill-opacity="${settlement.kind === 'village' ? '0.58' : '0.72'}"/>`,
  );

  if (settlement.kind === 'capital') {
    parts.push(
      `<circle cx="${fmt(x)}" cy="${fmt(y)}" r="${fmt(r * 1.12)}" fill="${halo}" stroke="${stroke}" stroke-width="1.6"/>`,
    );
    const star = buildStarPolygon(x, y, r * 0.92, r * 0.42, 5);
    const pts = star.map((p) => `${fmt(p[0])},${fmt(p[1])}`).join(' ');
    parts.push(
      `<polygon points="${pts}" fill="${fill}" stroke="${stroke}" stroke-width="1.1" stroke-linejoin="round"/>`,
    );
  } else if (settlement.kind === 'fortress') {
    const d = `M${fmt(x - r * 0.85)},${fmt(y - r * 0.85)}L${fmt(x + r * 0.85)},${fmt(y - r * 0.85)}L${fmt(x + r * 0.85)},${fmt(y + r * 0.15)}Q${fmt(x)},${fmt(y + r * 1.12)} ${fmt(x - r * 0.85)},${fmt(y + r * 0.15)}Z`;
    parts.push(
      `<path d="${d}" fill="${fill}" stroke="${stroke}" stroke-width="1.5" stroke-linejoin="round"/>`,
    );
  } else if (settlement.kind === 'port') {
    parts.push(
      `<circle cx="${fmt(x)}" cy="${fmt(y)}" r="${fmt(r)}" fill="${fill}" stroke="${stroke}" stroke-width="1.35"/>`,
    );
    const anchor = `M${fmt(x)},${fmt(y - r * 0.55)}L${fmt(x)},${fmt(y + r * 0.52)}M${fmt(x - r * 0.42)},${fmt(y - r * 0.18)}L${fmt(x + r * 0.42)},${fmt(y - r * 0.18)}M${fmt(x - r * 0.5)},${fmt(y + r * 0.18)}Q${fmt(x)},${fmt(y + r * 0.72)} ${fmt(x + r * 0.5)},${fmt(y + r * 0.18)}`;
    parts.push(
      `<path d="${anchor}" fill="none" stroke="${stroke}" stroke-width="1.25" stroke-linecap="round"/>`,
    );
  } else if (settlement.kind === 'airport') {
    const airStyle = resolveAirLaneVisualStyle(theme);
    const aviationAccent = isRuined
      ? sanitizeColor(theme.settlements.ruinedColor, '#64748b')
      : sanitizeColor(airStyle.color, '#0284c7');
    parts.push(
      `<circle cx="${fmt(x)}" cy="${fmt(y)}" r="${fmt(r * 1.06)}" fill="${fill}" stroke="${aviationAccent}" stroke-width="1.5"/>`,
    );
    parts.push(
      `<line x1="${fmt(x - r * 0.6)}" y1="${fmt(y + r * 0.6)}" x2="${fmt(x + r * 0.6)}" y2="${fmt(y - r * 0.6)}" stroke="${aviationAccent}" stroke-opacity="0.35" stroke-width="0.9" stroke-linecap="round"/>`,
    );
    parts.push(
      airStyle.useModernJetliner
        ? buildAirplanePathSvg(x, y, -45, r * 0.68, stroke, fill, fmt)
        : buildAirshipCompassPathSvg(x, y, -45, r * 0.66, stroke, fill, fmt),
    );
  } else if (settlement.kind === 'city') {
    parts.push(
      `<circle cx="${fmt(x)}" cy="${fmt(y)}" r="${fmt(r)}" fill="${fill}" stroke="${stroke}" stroke-width="1.55"/>`,
    );
    parts.push(
      `<circle cx="${fmt(x)}" cy="${fmt(y)}" r="${fmt(r * 0.42)}" fill="${stroke}"/>`,
    );
  } else if (settlement.kind === 'landmark') {
    const pts = `${fmt(x)},${fmt(y - r)} ${fmt(x + r * 0.8)},${fmt(y)} ${fmt(x)},${fmt(y + r)} ${fmt(x - r * 0.8)},${fmt(y)}`;
    parts.push(
      `<polygon points="${pts}" fill="${fill}" stroke="${stroke}" stroke-width="1.35" stroke-linejoin="round"/>`,
    );
  } else if (settlement.kind === 'village') {
    parts.push(
      `<circle cx="${fmt(x)}" cy="${fmt(y)}" r="${fmt(r)}" fill="${halo}" fill-opacity="0.92" stroke="${stroke}" stroke-opacity="0.86" stroke-width="1.05"/>`,
    );
  } else {
    // town / ruin fallback
    parts.push(
      `<circle cx="${fmt(x)}" cy="${fmt(y)}" r="${fmt(r)}" fill="${fill}" stroke="${stroke}" stroke-width="1.35"/>`,
    );
    if (settlement.kind === 'town') {
      parts.push(
        `<circle cx="${fmt(x)}" cy="${fmt(y)}" r="${fmt(r * 0.26)}" fill="${stroke}" fill-opacity="0.65"/>`,
      );
    }
  }

  // Living World status badges
  if (settlement.status === 'building') {
    parts.push(
      `<circle cx="${fmt(x)}" cy="${fmt(y)}" r="${fmt(r + 3.6)}" fill="none" stroke="${sanitizeColor(theme.settlements.buildingColor, '#c27b25')}" stroke-width="1.5" stroke-dasharray="3 2.5"/>`,
    );
  } else if (settlement.status === 'damaged') {
    const bx = x + r * 0.95;
    const by = y - r * 0.95;
    const br = 3.8;
    const pts = `${fmt(bx)},${fmt(by - br)} ${fmt(bx + br)},${fmt(by + br * 0.85)} ${fmt(bx - br)},${fmt(by + br * 0.85)}`;
    parts.push(
      `<polygon points="${pts}" fill="${sanitizeColor(theme.settlements.damagedColor, '#c84729')}" stroke="${halo}" stroke-width="1"/>`,
    );
  } else if (settlement.status === 'ruined') {
    const s = r * 0.72;
    const cross = `M${fmt(x - s)},${fmt(y - s)}L${fmt(x + s)},${fmt(y + s)}M${fmt(x + s)},${fmt(y - s)}L${fmt(x - s)},${fmt(y + s)}`;
    parts.push(
      `<path d="${cross}" fill="none" stroke="${sanitizeColor(theme.settlements.ruinedColor, '#766e64')}" stroke-width="1.6" stroke-linecap="round"/>`,
    );
  }

  return `<g id="settlement-${sanitizeId(settlement.id)}" data-settlement-id="${escapeXml(settlement.id)}" data-kind="${escapeXml(settlement.kind)}" data-status="${escapeXml(settlement.status)}"${isRuined ? ' opacity="0.74"' : ''}>${parts.join('')}</g>`;
}

function buildAnnotationSvg(
  ann: AnnotationEntity,
  theme: ThemeTokens,
  fmt: (n: number) => string,
): string {
  const badge = resolveAnnotationBadgeKind(ann);
  if (badge==='airport') {
    const shapes=airportSymbol(ann.position,ann.polygon,1,Number(ann.extensions?.['wms.planRef']?.runways)).map(({points,fill,outline})=>
      `<polygon points="${points.map(([u,v])=>fmt(u)+','+fmt(v)).join(' ')}" fill="${fill}" stroke="${outline??'none'}"/>`);
    return `<g id="annotation-${sanitizeId(ann.id)}" data-annotation-id="${escapeXml(ann.id)}">${shapes.join('')}</g>`;
  }
  const color = sanitizeColor(ann.style?.color, theme.overlays.questColor);
  const halo = sanitizeColor(theme.typography.haloColor, '#f6ecd7');
  const [x, y] = ann.position;
  const r = 5.5;

  if (badge === 'area' && ann.polygon && ann.polygon.length >= 3) {
    const d = polygonRingToPath(ann.polygon, fmt);
    return `<g id="annotation-${sanitizeId(ann.id)}" data-annotation-id="${escapeXml(ann.id)}"><path d="${d}" fill="${color}" fill-opacity="0.16" stroke="${color}" stroke-width="1.5" stroke-dasharray="5 4"/></g>`;
  }

  if (badge === 'label') {
    return '';
  }

  if (badge === 'warning') {
    const pts = `${fmt(x)},${fmt(y - r * 1.15)} ${fmt(x + r * 1.1)},${fmt(y + r * 0.9)} ${fmt(x - r * 1.1)},${fmt(y + r * 0.9)}`;
    return `<g id="annotation-${sanitizeId(ann.id)}" data-annotation-id="${escapeXml(ann.id)}"><polygon points="${pts}" fill="${sanitizeColor(theme.overlays.alertColor, '#dc2626')}" stroke="${halo}" stroke-width="1.2"/></g>`;
  }

  if (badge === 'battle') {
    const s = r * 0.72;
    const d = `M${fmt(x - s)},${fmt(y - s)}L${fmt(x + s)},${fmt(y + s)}M${fmt(x + s)},${fmt(y - s)}L${fmt(x - s)},${fmt(y + s)}`;
    return `<g id="annotation-${sanitizeId(ann.id)}" data-annotation-id="${escapeXml(ann.id)}"><circle cx="${fmt(x)}" cy="${fmt(y)}" r="${fmt(r * 1.1)}" fill="${halo}" fill-opacity="0.85"/><path d="${d}" stroke="${sanitizeColor(theme.overlays.armyColor, '#b91c1c')}" stroke-width="1.6" stroke-linecap="round"/></g>`;
  }

  const pinPath = `M${fmt(x)},${fmt(y + r * 0.55)}L${fmt(x - r * 0.68)},${fmt(y - r * 0.45)}A${fmt(r * 0.72)},${fmt(r * 0.72)} 0 1,1 ${fmt(x + r * 0.68)},${fmt(y - r * 0.45)}Z`;
  return `<g id="annotation-${sanitizeId(ann.id)}" data-annotation-id="${escapeXml(ann.id)}"><path d="${pinPath}" fill="${color}" stroke="${halo}" stroke-width="1.2" stroke-linejoin="round"/></g>`;
}

function buildOverlayPinVectorSvg(
  pin: TransientOverlayPin,
  theme: ThemeTokens,
  fmt: (n: number) => string,
): string {
  const color = sanitizeColor(resolveOverlayPinColor(pin, theme), '#2563eb');
  const halo = sanitizeColor(theme.typography.haloColor, '#f6ecd7');
  const [x, y] = pin.position;
  const r = 7;
  const parts: string[] = [];

  if (pin.path && pin.path.length >= 2) {
    parts.push(
      `<path d="${polylineToPath(pin.path, fmt)}" fill="none" stroke="${color}" stroke-opacity="0.72" stroke-width="2" stroke-dasharray="5 4" stroke-linecap="round"/>`,
    );
  }
  parts.push(
    `<circle cx="${fmt(x)}" cy="${fmt(y)}" r="${fmt(r * 1.45)}" fill="${color}" fill-opacity="0.22"/>`,
  );
  parts.push(
    `<circle cx="${fmt(x)}" cy="${fmt(y)}" r="${fmt(r)}" fill="${color}" stroke="${halo}" stroke-width="1.8"/>`,
  );
  return `<g id="overlay-${sanitizeId(pin.id)}" data-overlay-kind="${escapeXml(pin.kind)}">${parts.join('')}</g>`;
}

function buildCompassRoseSvg(
  cx: number,
  cy: number,
  r: number,
  theme: ThemeTokens,
  fmt: (n: number) => string,
): string {
  const primary = sanitizeColor(theme.decorations.compassPrimary, '#4a311d');
  const secondary = sanitizeColor(theme.decorations.compassSecondary, '#b9935a');
  const halo = sanitizeColor(theme.typography.haloColor, '#f6ecd7');
  const inner = r * 0.25;
  const sub = r * 0.68;

  const petals: string[] = [];
  petals.push(
    `<circle cx="${fmt(cx)}" cy="${fmt(cy)}" r="${fmt(r * 0.88)}" fill="${theme.isDark ? '#070e18' : '#fffaf0'}" fill-opacity="0.52" stroke="${secondary}" stroke-width="1.1"/>`,
  );

  // Intercardinal points
  for (let i = 0; i < 4; i += 1) {
    const a = Math.PI * 0.25 + (i * Math.PI) / 2;
    const tipX = cx + Math.sin(a) * sub;
    const tipY = cy - Math.cos(a) * sub;
    const leftX = cx + Math.sin(a - Math.PI * 0.5) * (inner * 0.55);
    const leftY = cy - Math.cos(a - Math.PI * 0.5) * (inner * 0.55);
    const rightX = cx + Math.sin(a + Math.PI * 0.5) * (inner * 0.55);
    const rightY = cy - Math.cos(a + Math.PI * 0.5) * (inner * 0.55);
    petals.push(
      `<polygon points="${fmt(tipX)},${fmt(tipY)} ${fmt(rightX)},${fmt(rightY)} ${fmt(cx)},${fmt(cy)}" fill="${secondary}"/>`,
    );
    petals.push(
      `<polygon points="${fmt(tipX)},${fmt(tipY)} ${fmt(leftX)},${fmt(leftY)} ${fmt(cx)},${fmt(cy)}" fill="${halo}" stroke="${secondary}" stroke-width="0.75"/>`,
    );
  }

  // Cardinal points
  for (let i = 0; i < 4; i += 1) {
    const a = (i * Math.PI) / 2;
    const tipX = cx + Math.sin(a) * r;
    const tipY = cy - Math.cos(a) * r;
    const leftX = cx + Math.sin(a - Math.PI * 0.5) * inner;
    const leftY = cy - Math.cos(a - Math.PI * 0.5) * inner;
    const rightX = cx + Math.sin(a + Math.PI * 0.5) * inner;
    const rightY = cy - Math.cos(a + Math.PI * 0.5) * inner;
    petals.push(
      `<polygon points="${fmt(tipX)},${fmt(tipY)} ${fmt(rightX)},${fmt(rightY)} ${fmt(cx)},${fmt(cy)}" fill="${primary}"/>`,
    );
    petals.push(
      `<polygon points="${fmt(tipX)},${fmt(tipY)} ${fmt(leftX)},${fmt(leftY)} ${fmt(cx)},${fmt(cy)}" fill="${halo}" stroke="${primary}" stroke-width="0.9"/>`,
    );
  }
  petals.push(
    `<circle cx="${fmt(cx)}" cy="${fmt(cy)}" r="${fmt(Math.max(2.2, r * 0.085))}" fill="${primary}"/>`,
  );

  return `<g id="decoration-compass">${petals.join('')}</g>`;
}

function buildScaleBarGeometrySvg(
  x: number,
  y: number,
  width: number,
  theme: ThemeTokens,
  fmt: (n: number) => string,
): string {
  const fill = sanitizeColor(theme.decorations.scaleBarFill, '#4a311d');
  const stroke = sanitizeColor(theme.decorations.scaleBarStroke, '#4a311d');
  const halo = sanitizeColor(theme.typography.haloColor, '#f6ecd7');
  const w = Math.max(44, width);
  const h = 6;
  const segW = w / 4;
  const parts: string[] = [];

  parts.push(
    `<rect x="${fmt(x - 10)}" y="${fmt(y - 20)}" width="${fmt(w + 26)}" height="34" fill="${theme.isDark ? '#070e18' : '#fffbf2'}" fill-opacity="0.72" stroke="${stroke}" stroke-opacity="0.32" stroke-width="0.85"/>`,
  );
  for (let i = 0; i < 4; i += 1) {
    parts.push(
      `<rect x="${fmt(x + i * segW)}" y="${fmt(y)}" width="${fmt(segW)}" height="${fmt(h)}" fill="${i % 2 === 0 ? fill : halo}"/>`,
    );
  }
  parts.push(
    `<rect x="${fmt(x)}" y="${fmt(y)}" width="${fmt(w)}" height="${fmt(h)}" fill="none" stroke="${stroke}" stroke-width="1.1"/>`,
  );
  return `<g id="decoration-scalebar">${parts.join('')}</g>`;
}

function buildLabelTextSvg(
  label: PositionedLabel,
  theme: ThemeTokens,
  fmt: (n: number) => string,
): string {
  const [x, y] = label.anchorPosition;
  const fill = sanitizeColor(resolveLabelColor(label, theme), '#2a1b0f');
  const halo = sanitizeColor(theme.typography.haloColor, '#f6ecd7');
  const family = resolveLabelFontFamily(label, theme);
  const weight =
    label.style === 'realm' || label.style === 'capital'
      ? '700'
      : label.style === 'province' || label.style === 'city'
        ? '600'
        : '500';
  const italic =
    label.italic || label.style === 'water' ? ' font-style="italic"' : '';
  const spacing = getLabelLetterSpacing(label, theme.id);
  const spacingAttr =
    spacing > 0.2 ? ` letter-spacing="${fmt(spacing)}"` : '';
  const text = label.uppercase ? label.text.toUpperCase() : label.text;
  const fillOpacity =
    label.style === 'realm'
      ? theme.isDark
        ? '0.96'
        : '0.88'
      : label.style === 'province'
        ? theme.isDark
          ? '0.9'
          : '0.84'
        : '0.96';

  return `<text id="label-${sanitizeId(label.id)}" data-entity-id="${escapeXml(label.entityId)}" data-label-style="${escapeXml(label.style)}" x="${fmt(x)}" y="${fmt(y)}" text-anchor="middle" dominant-baseline="central" font-family="${escapeXml(family)}" font-size="${fmt(label.computedFontSize)}" font-weight="${weight}"${italic}${spacingAttr} fill="${fill}" fill-opacity="${fillOpacity}" stroke="${halo}" stroke-width="${fmt(theme.typography.haloWidth)}" stroke-linejoin="round" paint-order="stroke">${escapeXml(text)}</text>`;
}

/**
 * Exports the RenderScene + MapDocumentV1 to a standalone, 100% headless,
 * 10-layer semantic vector SVG XML string.
 */
export function exportToSvg(
  scene: RenderScene,
  doc: MapDocumentV1,
  theme: ThemeTokens,
  options: ExportSvgOptions = {},
  overlays: readonly TransientOverlayPin[] = [],
): string {
  const activeTheme =
    options.themeId && options.themeId !== theme.id
      ? getThemeTokens(options.themeId)
      : theme;

  const visibility: LayerVisibility = {
    ...createDefaultLayerVisibility(),
    ...doc.view.layerVisibility,
    ...(options.layers ?? {}),
  };

  const fmt = createFormatter(options.precision ?? 2);
  const width = Math.max(1, scene.width);
  const height = Math.max(1, scene.height);
  const background = options.background ?? 'theme';
  const dec = options.decorations ?? {};
  const showDecorations = visibility.decorations;
  const showFrame = dec.frame ?? showDecorations;
  const showCompass = dec.compass ?? showDecorations;
  const showScaleBar = dec.scaleBar ?? showDecorations;
  const showTitle = dec.title ?? false;
  const showLegend = dec.legend ?? false;

  // Shared landmass path string for <clipPath> & coastal ripples
  const landmassCombinedD = scene.landmasses
    .map((lm) => polygonRingToPath(lm.points, fmt))
    .filter(Boolean)
    .join('');

  // <defs>: Ocean gradient + landmass clipPath (zero raster <image> elements!)
  const defsParts: string[] = [];
  defsParts.push(
    `<radialGradient id="wms-ocean-grad" cx="50%" cy="48%" r="65%"><stop offset="0%" stop-color="${sanitizeColor(activeTheme.ocean.shallow, '#cfe0df')}"/><stop offset="45%" stop-color="${sanitizeColor(activeTheme.ocean.mid, '#b4c9cd')}"/><stop offset="100%" stop-color="${sanitizeColor(activeTheme.ocean.deep, '#9ab2b9')}"/></radialGradient>`,
  );
  if (landmassCombinedD) {
    defsParts.push(
      `<clipPath id="wms-landmass-clip"><path d="${landmassCombinedD}"/></clipPath>`,
    );
  }

  const hasBackdropMeta = Boolean(doc.view.backdrop && doc.view.backdrop.assetId);
  const isBackdropTracingSvg = activeTheme.id === 'tracing-overlay' && hasBackdropMeta;
  if (hasBackdropMeta && doc.view.backdrop) {
    const bdBounds = resolveBackdropBounds(doc.view.backdrop, width, height);
    defsParts.push(
      `<clipPath id="wms-backdrop-clip"><rect x="${fmt(bdBounds[0])}" y="${fmt(bdBounds[1])}" width="${fmt(Math.max(0, bdBounds[2] - bdBounds[0]))}" height="${fmt(Math.max(0, bdBounds[3] - bdBounds[1]))}"/></clipPath>`,
    );
  }
  const activeZLayerId =
    scene.activeZLayerId && scene.activeZLayerId !== 'surface'
      ? scene.activeZLayerId
      : doc.view.activeZLayerId ?? scene.activeZLayerId ?? 'surface';
  const activeZLayer =
    activeZLayerId !== 'surface'
      ? doc.zLayers?.find((l) => l.id === activeZLayerId) ?? null
      : null;
  const activeZKind =
    activeZLayer?.kind ??
    (activeZLayerId.toLowerCase() === 'bathymetry'
      ? 'bathymetry'
      : activeZLayerId.toLowerCase() === 'subterranean'
        ? 'subterranean'
        : activeZLayerId.toLowerCase() === 'sky'
          ? 'sky'
          : activeZLayerId.toLowerCase().startsWith('floor')
            ? 'floor'
            : 'surface');
  const isNonSurfaceZLayer = activeZKind !== 'surface';
  const isBathymetryZLayer = activeZKind === 'bathymetry';
  const isSubterraneanOrSkyZLayer =
    activeZKind === 'subterranean' || activeZKind === 'sky';
  const activeStreetLayout =
    scene.streetLayoutsByLayer?.[activeZLayerId] ??
    (isSubterraneanOrSkyZLayer && scene.streetLayout?.tierMeta?.layerId !== activeZLayerId
      ? undefined
      : scene.streetLayout);
  const hasStreetLayout = Boolean(activeStreetLayout);
  const isBlankFloorZLayer = activeZKind === 'floor' && !hasStreetLayout;
  const skipSurfaceGeography =
    (isSubterraneanOrSkyZLayer && !hasStreetLayout) || isBlankFloorZLayer;
  const effectiveRoutes = isNonSurfaceZLayer
    ? activeZLayer?.routes ?? []
    : scene.routes;
  const effectiveSettlements = isNonSurfaceZLayer
    ? activeZLayer?.settlements ?? []
    : scene.settlements;
  const effectiveAnnotations = isNonSurfaceZLayer
    ? activeZLayer?.annotations ?? []
    : scene.annotations;
  const streetLandmarkEntityIds = new Set<string>(
    (activeStreetLayout?.landmarks ?? []).map((lm) => lm.entityId),
  );
  const landmarkNameOverrides = new Map<string, string>();
  for (const s of effectiveSettlements) {
    if (s.name.trim()) landmarkNameOverrides.set(s.id, s.name.trim());
  }

  /* ---------------------------------------------------------------------- */
  /* 1. layer-background                                                    */
  /* ---------------------------------------------------------------------- */
  const bgParts: string[] = [];
  if (skipSurfaceGeography) {
    // Non-surface blank substrate (subterranean cavern / sky deck / architectural floorplan):
    // emit clean Z-layer backdrop and strictly omit surface ocean, biomes, landmasses & relief.
    if (activeZKind === 'subterranean') {
      if (background === 'theme') {
        bgParts.push(
          `<rect x="0" y="0" width="${fmt(width)}" height="${fmt(height)}" fill="#141219"/>`,
          `<rect x="0" y="0" width="${fmt(width)}" height="${fmt(height)}" fill="#1b1822" stroke="rgba(217, 168, 108, 0.35)" stroke-width="1.6"/>`,
        );
      } else if (background !== 'transparent') {
        bgParts.push(
          `<rect x="0" y="0" width="${fmt(width)}" height="${fmt(height)}" fill="${sanitizeColor(background, '#141219')}"/>`,
        );
      }
    } else if (activeZKind === 'sky') {
      const skyBg = activeTheme.isDark ? '#0a162e' : '#dcebf7';
      if (background === 'theme') {
        bgParts.push(
          `<rect x="0" y="0" width="${fmt(width)}" height="${fmt(height)}" fill="${skyBg}"/>`,
        );
      } else if (background !== 'transparent') {
        bgParts.push(
          `<rect x="0" y="0" width="${fmt(width)}" height="${fmt(height)}" fill="${sanitizeColor(background, skyBg)}"/>`,
        );
      }
    } else {
      const floorBg = activeTheme.isDark ? '#141f30' : '#faf8f2';
      if (background === 'theme') {
        bgParts.push(
          `<rect x="0" y="0" width="${fmt(width)}" height="${fmt(height)}" fill="${floorBg}"/>`,
        );
      } else if (background !== 'transparent') {
        bgParts.push(
          `<rect x="0" y="0" width="${fmt(width)}" height="${fmt(height)}" fill="${sanitizeColor(background, floorBg)}"/>`,
        );
      }
    }
  } else if (isBathymetryZLayer) {
    // Dedicated seabed bathymetry Z-layer: vivid 5-tier ocean depth bands + muted land silhouettes
    if (background === 'theme') {
      bgParts.push(
        `<rect x="0" y="0" width="${fmt(width)}" height="${fmt(height)}" fill="#071130"/>`,
      );
    } else if (background !== 'transparent') {
      bgParts.push(
        `<rect x="0" y="0" width="${fmt(width)}" height="${fmt(height)}" fill="${sanitizeColor(background, '#071130')}"/>`,
      );
    }

    const bathyPalette = getBathymetryZonePalette(activeTheme, 'bathymetry');
    const byZone = new Map<string, string[]>();
    for (const cell of scene.cells) {
      if (cell.isLand || cell.isLake || cell.polygon.length < 3) continue;
      const d = polygonRingToPath(cell.polygon, fmt);
      if (!d) continue;
      const zone = resolveCellBathymetryZone(cell, scene.seaLevel);
      const list = byZone.get(zone);
      if (list) list.push(d);
      else byZone.set(zone, [d]);
    }
    if (byZone.size > 0) {
      const zoneOrder = ['trench', 'basin', 'slope', 'shelf', 'shoal'] as const;
      for (const z of zoneOrder) {
        const paths = byZone.get(z);
        if (!paths || paths.length === 0) continue;
        const zFill = sanitizeColor(bathyPalette[z], '#142d6b');
        bgParts.push(
          `<path data-bathymetry-zone="${z}" d="${paths.join('')}" fill="${zFill}" fill-opacity="0.96" stroke="${zFill}" stroke-opacity="0.96" stroke-width="0.65"/>`,
        );
      }
    }

    if (
      visibility.contours !== true &&
      scene.bathymetry?.contourSegments &&
      scene.bathymetry.contourSegments.length > 0
    ) {
      let isoD = '';
      for (const level of scene.bathymetry.contourSegments) {
        for (const [a, b] of level.segments) {
          isoD += `M${fmt(a[0])},${fmt(a[1])}L${fmt(b[0])},${fmt(b[1])}`;
        }
      }
      if (isoD) {
        bgParts.push(
          `<path id="ocean-bathymetry-contours" d="${isoD}" fill="none" stroke="rgba(186, 230, 253, 0.52)" stroke-width="0.95" stroke-linecap="round"/>`,
        );
      }
    }

    if (landmassCombinedD) {
      bgParts.push(
        `<path id="bathymetry-land-silhouettes" d="${landmassCombinedD}" fill="${activeTheme.isDark ? '#141c28' : '#252f3b'}" stroke="rgba(148, 163, 184, 0.5)" stroke-width="1.25" stroke-linejoin="round"/>`,
      );
    }
  } else if (isBackdropTracingSvg) {
    // Tracing-overlay with external artwork backdrop: emit clean vector paper/transparent
    // canvas + safe metadata attributes (zero <image> elements!)
    if (background === 'theme') {
      bgParts.push(
        `<rect x="0" y="0" width="${fmt(width)}" height="${fmt(height)}" fill="${sanitizeColor(activeTheme.ui.surface, '#f8f7f4')}" fill-opacity="0.35"/>`,
      );
    } else if (background !== 'transparent') {
      bgParts.push(
        `<rect x="0" y="0" width="${fmt(width)}" height="${fmt(height)}" fill="${sanitizeColor(background, activeTheme.ui.surface)}"/>`,
      );
    }
  } else if (hasStreetLayout && activeStreetLayout) {
    // Structured city / tiered citadel / underworld / rural village street map substrate
    const streetGround = sanitizeColor(
      getStreetLayoutBackdropColor(activeTheme, activeStreetLayout),
      activeTheme.land.base,
    );
    if (background === 'theme') {
      bgParts.push(
        `<rect x="0" y="0" width="${fmt(width)}" height="${fmt(height)}" fill="${streetGround}"/>`,
      );
    } else if (background !== 'transparent') {
      bgParts.push(
        `<rect x="0" y="0" width="${fmt(width)}" height="${fmt(height)}" fill="${sanitizeColor(background, streetGround)}"/>`,
      );
    }
  } else {
    if (background === 'theme') {
      bgParts.push(
        `<rect x="0" y="0" width="${fmt(width)}" height="${fmt(height)}" fill="url(#wms-ocean-grad)"/>`,
      );
    } else if (background !== 'transparent') {
      bgParts.push(
        `<rect x="0" y="0" width="${fmt(width)}" height="${fmt(height)}" fill="${sanitizeColor(background, activeTheme.ocean.mid)}"/>`,
      );
    }

    // 5-tier ocean bathymetry bands (rich deep-to-shallow marine blues in hypsometric mode)
    const hypsometricOn = visibility.hypsometric === true;
    if (background !== 'transparent' && (visibility.water || visibility.terrain || hypsometricOn)) {
      const bathyPalette = getBathymetryZonePalette(
        activeTheme,
        hypsometricOn ? 'hypsometric' : 'surface',
      );
      const byZone = new Map<string, string[]>();
      for (const cell of scene.cells) {
        if (cell.isLand || cell.isLake || cell.polygon.length < 3) continue;
        const d = polygonRingToPath(cell.polygon, fmt);
        if (!d) continue;
        const zone = resolveCellBathymetryZone(cell, scene.seaLevel);
        const list = byZone.get(zone);
        if (list) list.push(d);
        else byZone.set(zone, [d]);
      }
      if (byZone.size > 0) {
        const bathyOpacity = hypsometricOn
          ? activeTheme.isDark
            ? '0.88'
            : '0.9'
          : activeTheme.id === 'tracing-overlay'
            ? '0.55'
            : '0.74';
        const zoneOrder = ['trench', 'basin', 'slope', 'shelf', 'shoal'] as const;
        for (const z of zoneOrder) {
          const paths = byZone.get(z);
          if (!paths || paths.length === 0) continue;
          const zFill = sanitizeColor(bathyPalette[z], activeTheme.ocean.mid);
          bgParts.push(
            `<path data-bathymetry-zone="${z}" d="${paths.join('')}" fill="${zFill}" fill-opacity="${bathyOpacity}" stroke="${zFill}" stroke-opacity="${bathyOpacity}" stroke-width="0.65"/>`,
          );
        }
      }

      if (
        visibility.contours !== true &&
        scene.bathymetry?.contourSegments &&
        scene.bathymetry.contourSegments.length > 0
      ) {
        let isoD = '';
        for (const level of scene.bathymetry.contourSegments) {
          for (const [a, b] of level.segments) {
            isoD += `M${fmt(a[0])},${fmt(a[1])}L${fmt(b[0])},${fmt(b[1])}`;
          }
        }
        if (isoD) {
          const isoStroke = activeTheme.isDark
            ? 'rgba(56, 189, 248, 0.22)'
            : activeTheme.id === 'tracing-overlay'
              ? 'rgba(100, 116, 139, 0.16)'
              : 'rgba(52, 86, 108, 0.22)';
          bgParts.push(
            `<path id="ocean-bathymetry-contours" d="${isoD}" fill="none" stroke="${isoStroke}" stroke-width="0.75" stroke-linecap="round"/>`,
          );
        }
      }
    }
  }

  if (
    visibility.grid ||
    (!isBackdropTracingSvg &&
      !hasStreetLayout &&
      !skipSurfaceGeography &&
      !isBathymetryZLayer &&
      activeTheme.id === 'dark-tactical' &&
      background === 'theme')
  ) {
    const subtle = !visibility.grid;
    const step = Math.max(80, Math.round(width / 16));
    let gridD = '';
    for (let x = step; x < width; x += step) {
      gridD += `M${fmt(x)},0L${fmt(x)},${fmt(height)}`;
    }
    for (let y = step; y < height; y += step) {
      gridD += `M0,${fmt(y)}L${fmt(width)},${fmt(y)}`;
    }
    if (gridD) {
      const gridStroke =
        activeZKind === 'subterranean'
          ? 'rgba(196, 174, 146, 0.16)'
          : isBathymetryZLayer
            ? 'rgba(125, 211, 252, 0.18)'
            : sanitizeColor(activeTheme.ocean.gridLine, 'rgba(92,70,46,0.14)');
      bgParts.push(
        `<path d="${gridD}" fill="none" stroke="${gridStroke}" stroke-opacity="${subtle ? '0.45' : '1'}" stroke-width="${subtle ? '0.7' : '0.85'}"/>`,
      );
    }
  }

  if (
    !isBackdropTracingSvg &&
    !hasStreetLayout &&
    !skipSurfaceGeography &&
    !isBathymetryZLayer &&
    (visibility.water || visibility.terrain) &&
    scene.shallowWaterPolygons.length > 0
  ) {
    const shelfD = scene.shallowWaterPolygons
      .map((poly) => polygonRingToPath(poly, fmt))
      .filter(Boolean)
      .join('');
    if (shelfD) {
      bgParts.push(
        `<path d="${shelfD}" fill="${sanitizeColor(activeTheme.ocean.shallow, '#cfe0df')}" fill-opacity="${activeTheme.isDark ? '0.52' : '0.42'}"/>`,
      );
    }
  }

  // Multi-ring coastal ripples outside landmasses
  const rippleCount = Math.max(0, Math.min(5, activeTheme.ocean.coastRippleCount));
  if (
    !isBackdropTracingSvg &&
    !hasStreetLayout &&
    !skipSurfaceGeography &&
    !isBathymetryZLayer &&
    (visibility.water || visibility.terrain) &&
    rippleCount > 0 &&
    landmassCombinedD
  ) {
    const rippleColor = sanitizeColor(activeTheme.ocean.coastRipple, '#6b858f');
    const shallowColor = sanitizeColor(activeTheme.ocean.shallow, '#cfe0df');
    for (let i = rippleCount; i >= 1; i -= 1) {
      const bandWidth = i * 9.5;
      const alpha = Math.max(0.08, 0.3 - i * 0.06);
      bgParts.push(
        `<path d="${landmassCombinedD}" fill="none" stroke="${rippleColor}" stroke-opacity="${fmt(alpha)}" stroke-width="${fmt(bandWidth)}" stroke-linejoin="round"/>`,
      );
      if (i > 1) {
        bgParts.push(
          `<path d="${landmassCombinedD}" fill="none" stroke="${shallowColor}" stroke-opacity="${activeTheme.isDark ? '0.45' : '0.55'}" stroke-width="${fmt(bandWidth - 2.2)}" stroke-linejoin="round"/>`,
        );
      }
    }
  }

  // Landmass base silhouette (visible when terrain, biomes, or hypsometric relief are enabled)
  const hypsometricActive = visibility.hypsometric === true;
  if (
    !isBackdropTracingSvg &&
    !hasStreetLayout &&
    !skipSurfaceGeography &&
    !isBathymetryZLayer &&
    (visibility.terrain || visibility.biomes || hypsometricActive) &&
    landmassCombinedD
  ) {
    bgParts.push(
      `<path d="${landmassCombinedD}" fill="${sanitizeColor(activeTheme.land.base, '#efe3c8')}"/>`,
    );
  }

  /* ---------------------------------------------------------------------- */
  /* 2. layer-biomes (biomes OR hypsometric relief + farmland furrows)      */
  /* ---------------------------------------------------------------------- */
  const biomeParts: string[] = [];
  const showFarmland = visibility.farmland !== false;
  const contoursActive = visibility.contours === true;
  const hasLandCellsForWash =
    scene.hasSculptedTerrain || scene.cells.some((cell) => cell.isLand);
  const subtleBackdropContourWash =
    !hypsometricActive && isBackdropTracingSvg && contoursActive && hasLandCellsForWash;

  if (
    !hasStreetLayout &&
    !skipSurfaceGeography &&
    !isBathymetryZLayer &&
    scene.cells.length > 0 &&
    (hypsometricActive || subtleBackdropContourWash || (!isBackdropTracingSvg && visibility.biomes))
  ) {
    if (hypsometricActive || subtleBackdropContourWash) {
      const hypsoPalette = getHypsometricLandPalette(activeTheme);
      const hypsoOpacity = subtleBackdropContourWash
        ? '0.24'
        : isBackdropTracingSvg
          ? '0.36'
          : '1';
      if (isBackdropTracingSvg) {
        const bathyPalette = getBathymetryZonePalette(activeTheme, 'hypsometric');
        const oceanOpacity = subtleBackdropContourWash ? '0.16' : '0.24';
        const byZone = new Map<string, string[]>();
        for (const cell of scene.cells) {
          if (cell.isLand || cell.isLake || cell.polygon.length < 3) continue;
          const d = polygonRingToPath(cell.polygon, fmt);
          if (!d) continue;
          const zone = resolveCellBathymetryZone(cell, scene.seaLevel);
          const list = byZone.get(zone);
          if (list) list.push(d);
          else byZone.set(zone, [d]);
        }
        const zoneOrder = ['trench', 'basin', 'slope', 'shelf', 'shoal'] as const;
        for (const z of zoneOrder) {
          const paths = byZone.get(z);
          if (!paths || paths.length === 0) continue;
          const zFill = sanitizeColor(bathyPalette[z], activeTheme.ocean.mid);
          biomeParts.push(
            `<path data-bathymetry-wash="${z}" d="${paths.join('')}" fill="${zFill}" fill-opacity="${oceanOpacity}"/>`,
          );
        }
      }
      const byBand = new Map<number, string[]>();
      for (const cell of scene.cells) {
        if (!cell.isLand || cell.isLake || cell.polygon.length < 3) continue;
        const d = polygonRingToPath(cell.polygon, fmt);
        if (!d) continue;
        const band = resolveHypsometricBandIndex(cell.elevation, scene.seaLevel);
        const list = byBand.get(band);
        if (list) list.push(d);
        else byBand.set(band, [d]);
      }
      const bandKeys = Array.from(byBand.keys()).sort((a, b) => a - b);
      for (const band of bandKeys) {
        const paths = byBand.get(band);
        if (!paths || paths.length === 0) continue;
        const fill = sanitizeColor(hypsoPalette[band], activeTheme.land.base);
        const seamAttr = isBackdropTracingSvg
          ? ''
          : ` stroke="${fill}" stroke-opacity="${hypsoOpacity}" stroke-width="0.65"`;
        biomeParts.push(
          `<path data-hypsometric-band="${band}" d="${paths.join('')}" fill="${fill}" fill-opacity="${hypsoOpacity}"${seamAttr}/>`,
        );
      }
    } else if (!isBackdropTracingSvg && visibility.biomes) {
      // Group cells by biome color to keep SVG clean, compact, and editor-friendly
      const byBiome = new Map<string, string[]>();
      for (const cell of scene.cells) {
        if (!cell.isLand || cell.isLake || cell.polygon.length < 3) continue;
        const d = polygonRingToPath(cell.polygon, fmt);
        if (!d) continue;
        const effectiveBiome =
          cell.biome === 'farmland' && !showFarmland ? 'grassland' : cell.biome;
        const list = byBiome.get(effectiveBiome);
        if (list) list.push(d);
        else byBiome.set(effectiveBiome, [d]);
      }
      for (const [biomeId, paths] of byBiome.entries()) {
        const fill = sanitizeColor(
          sourceBiomeColor(scene, activeTheme, biomeId as keyof typeof activeTheme.biomes),
          activeTheme.land.base,
        );
        biomeParts.push(
          `<path data-biome="${escapeXml(biomeId)}" d="${paths.join('')}" fill="${fill}" stroke="${fill}" stroke-width="0.65"/>`,
        );
      }
    }

    // Plowed-field furrow stripe textures for `'farmland'` biome cells
    if (showFarmland && !subtleBackdropContourWash) {
      const furrows = collectFarmlandFurrows(scene.cells);
      const furrowOpacity = hypsometricActive ? '0.06' : '0.11';
      if (furrows.wheatLines.length > 0) {
        let wheatD = '';
        for (let i = 0; i < furrows.wheatLines.length; i += 1) {
          const [a, b] = furrows.wheatLines[i];
          wheatD += `M${fmt(a[0])},${fmt(a[1])}L${fmt(b[0])},${fmt(b[1])}`;
        }
        const wheatStroke = activeTheme.isDark
          ? 'rgba(202, 186, 108, 0.36)'
          : activeTheme.id === 'modern-atlas'
            ? 'rgba(154, 130, 52, 0.44)'
            : 'rgba(156, 118, 52, 0.44)';
        biomeParts.push(
          `<path id="biomes-farmland-wheat" data-farmland-furrows="wheat" d="${wheatD}" fill="none" stroke="${wheatStroke}" stroke-opacity="${furrowOpacity}" stroke-width="0.48" stroke-linecap="round"/>`,
        );
      }
      if (furrows.cropLines.length > 0) {
        let cropD = '';
        for (let i = 0; i < furrows.cropLines.length; i += 1) {
          const [a, b] = furrows.cropLines[i];
          cropD += `M${fmt(a[0])},${fmt(a[1])}L${fmt(b[0])},${fmt(b[1])}`;
        }
        const cropStroke = activeTheme.isDark
          ? 'rgba(116, 168, 106, 0.34)'
          : activeTheme.id === 'modern-atlas'
            ? 'rgba(94, 138, 68, 0.4)'
            : 'rgba(116, 138, 76, 0.4)';
        biomeParts.push(
          `<path id="biomes-farmland-crop" data-farmland-furrows="crop" d="${cropD}" fill="none" stroke="${cropStroke}" stroke-opacity="${furrowOpacity}" stroke-width="0.48" stroke-linecap="round"/>`,
        );
      }
    }
  }

  /* ---------------------------------------------------------------------- */
  /* 3. layer-terrain (multi-level contours + hand-drawn vegetation symbols)*/
  /* ---------------------------------------------------------------------- */
  const terrainParts: string[] = [];
  if (!hasStreetLayout && !skipSurfaceGeography) {
    if (contoursActive) {
      const isTracingTheme = activeTheme.id === 'tracing-overlay' || isBackdropTracingSvg;
      const contrastHalo = activeTheme.isDark || isBathymetryZLayer ? '#060b16' : '#fffdf8';

      // Graduated marine-blue ocean bathymetry isobaths alongside land contours
      if (scene.bathymetry?.contourSegments && scene.bathymetry.contourSegments.length > 0) {
        const bathyParts: string[] = [];
        for (let c = 0; c < scene.bathymetry.contourSegments.length; c += 1) {
          const lvl = scene.bathymetry.contourSegments[c];
          if (!lvl.segments.length) continue;
          const isMajor = c % 2 === 0 || lvl.depthMeters >= 2000;
          const bandColor = sanitizeColor(
            resolveBathymetryContourColor(lvl.depthMeters, activeTheme.isDark || isBathymetryZLayer),
            '#0284c7',
          );
          let segD = '';
          for (const [a, b] of lvl.segments) {
            segD += `M${fmt(a[0])},${fmt(a[1])}L${fmt(b[0])},${fmt(b[1])}`;
          }
          if (!segD) continue;
          const sw = isMajor ? (isTracingTheme ? 1.65 : 1.55) : (isTracingTheme ? 1.0 : 0.92);
          if (isMajor && (isTracingTheme || activeTheme.isDark || isBathymetryZLayer)) {
            bathyParts.push(
              `<path data-contour-tier="bathymetry-halo" d="${segD}" fill="none" stroke="${contrastHalo}" stroke-opacity="0.62" stroke-width="${fmt(sw + 1.4)}" stroke-linecap="round"/>`,
            );
          }
          bathyParts.push(
            `<path data-contour-tier="${isMajor ? 'bathymetry-major' : 'bathymetry-minor'}" data-depth-meters="${Math.round(Math.abs(lvl.depthMeters))}" d="${segD}" fill="none" stroke="${bandColor}" stroke-opacity="${isMajor ? '0.94' : '0.78'}" stroke-width="${fmt(sw)}" stroke-linecap="round"/>`,
          );
        }
        if (bathyParts.length > 0) {
          terrainParts.push(
            `<g id="terrain-bathymetry-contours">${bathyParts.join('')}</g>`,
          );
        }
      }

      // Color-coded smoothed multi-level land elevation contours + downhill hachure ticks (`示坡线`)
      const landContours = isBathymetryZLayer ? undefined : scene.elevationContours;
      if (landContours && landContours.length > 0) {
        const elevParts: string[] = [];

        // Pass A: Minor elevation contours per band
        const minorSw = isTracingTheme ? 1.08 : 0.98;
        for (const lvl of landContours) {
          if (lvl.isIndex || lvl.polylines.length === 0) continue;
          let levelD = '';
          for (const poly of lvl.polylines) {
            const pD = polylineToPath(poly, fmt);
            if (pD) levelD += pD;
          }
          if (!levelD) continue;
          const bandColor = sanitizeColor(
            resolveElevationContourColor(lvl.elevationMeters, activeTheme.isDark),
            '#c9581a',
          );
          const isAlpine = lvl.elevationMeters > 2700;
          if (isTracingTheme || isAlpine) {
            elevParts.push(
              `<path data-contour-tier="minor-halo" d="${levelD}" fill="none" stroke="${contrastHalo}" stroke-opacity="0.6" stroke-width="${fmt(minorSw + 1.25)}" stroke-linecap="round" stroke-linejoin="round"/>`,
            );
          }
          elevParts.push(
            `<path data-contour-tier="minor" data-elevation-meters="${Math.round(lvl.elevationMeters)}" d="${levelD}" fill="none" stroke="${bandColor}" stroke-opacity="${isTracingTheme ? '0.88' : '0.84'}" stroke-width="${fmt(minorSw)}" stroke-linecap="round" stroke-linejoin="round"/>`,
          );
        }

        // Pass B: Bold index elevation contours per band (with crisp halo on tracing/dark/alpine)
        for (const lvl of landContours) {
          if (!lvl.isIndex || lvl.polylines.length === 0) continue;
          let levelD = '';
          for (const poly of lvl.polylines) {
            const pD = polylineToPath(poly, fmt);
            if (pD) levelD += pD;
          }
          if (!levelD) continue;
          const bandColor = sanitizeColor(
            resolveElevationContourColor(lvl.elevationMeters, activeTheme.isDark),
            '#8e2a1b',
          );
          const isAlpine = lvl.elevationMeters > 2700;
          const indexSw = isAlpine
            ? 2.1
            : lvl.elevationMeters >= 1500
              ? 1.95
              : isTracingTheme
                ? 1.85
                : 1.7;
          if (isTracingTheme || activeTheme.isDark || isAlpine) {
            elevParts.push(
              `<path data-contour-tier="index-halo" d="${levelD}" fill="none" stroke="${contrastHalo}" stroke-opacity="0.88" stroke-width="${fmt(indexSw + (isAlpine ? 2.2 : 1.7))}" stroke-linecap="round" stroke-linejoin="round"/>`,
            );
          }
          elevParts.push(
            `<path data-contour-tier="index" data-elevation-meters="${Math.round(lvl.elevationMeters)}" d="${levelD}" fill="none" stroke="${bandColor}" stroke-opacity="0.98" stroke-width="${fmt(indexSw)}" stroke-linecap="round" stroke-linejoin="round"/>`,
          );
        }

        // Pass C: Downhill hachure ticks (`示坡线`) pointing strictly along `downhillAngle`
        for (const lvl of landContours) {
          const hachures = lvl.downhillHachures;
          if (!hachures || hachures.length === 0) continue;
          const isAlpine = lvl.elevationMeters > 2700;
          const tickLen = isAlpine ? 5.8 : lvl.isIndex ? 5.2 : 4.4;
          const tickSw = lvl.isIndex ? 1.35 : 1.05;
          let hachureD = '';
          for (let h = 0; h < hachures.length; h += 1) {
            const tick = hachures[h];
            const x0 = tick.position[0];
            const y0 = tick.position[1];
            const x1 = x0 + Math.cos(tick.downhillAngle) * tickLen;
            const y1 = y0 + Math.sin(tick.downhillAngle) * tickLen;
            hachureD += `M${fmt(x0)},${fmt(y0)}L${fmt(x1)},${fmt(y1)}`;
          }
          if (!hachureD) continue;
          const bandColor = sanitizeColor(
            resolveElevationContourColor(lvl.elevationMeters, activeTheme.isDark),
            '#8e2a1b',
          );
          if (isTracingTheme || activeTheme.isDark || isAlpine) {
            elevParts.push(
              `<path data-contour-tier="hachures-halo" d="${hachureD}" fill="none" stroke="${contrastHalo}" stroke-opacity="0.86" stroke-width="${fmt(tickSw + 1.4)}" stroke-linecap="round"/>`,
            );
          }
          elevParts.push(
            `<path data-contour-tier="hachures" data-elevation-meters="${Math.round(lvl.elevationMeters)}" d="${hachureD}" fill="none" stroke="${bandColor}" stroke-opacity="0.96" stroke-width="${fmt(tickSw)}" stroke-linecap="round"/>`,
          );
        }

        if (elevParts.length > 0) {
          terrainParts.push(
            `<g id="terrain-elevation-contours">${elevParts.join('')}</g>`,
          );
        }
      } else if (!isBathymetryZLayer) {
        const fallbackSegs = extractContourSegments(scene);
        if (fallbackSegs.length > 0) {
          let fallbackD = '';
          for (let i = 0; i < fallbackSegs.length; i += 1) {
            const [a, b] = fallbackSegs[i];
            fallbackD += `M${fmt(a[0])},${fmt(a[1])}L${fmt(b[0])},${fmt(b[1])}`;
          }
          if (fallbackD) {
            const fallbackStroke = sanitizeColor(
              resolveElevationContourColor(1200, activeTheme.isDark),
              '#c9581a',
            );
            terrainParts.push(
              `<g id="terrain-elevation-contours"><path data-contour-tier="index" d="${fallbackD}" fill="none" stroke="${fallbackStroke}" stroke-width="1.25" stroke-linecap="round"/></g>`,
            );
          }
        }
      }
    } else if (!isBackdropTracingSvg && !isBathymetryZLayer && visibility.terrain) {
      const contourSegs = extractContourSegments(scene);
      if (contourSegs.length > 0 && activeTheme.land.contourLine) {
        let contourD = '';
        for (let i = 0; i < contourSegs.length; i += 1) {
          const [a, b] = contourSegs[i];
          contourD += `M${fmt(a[0])},${fmt(a[1])}L${fmt(b[0])},${fmt(b[1])}`;
        }
        if (contourD) {
          const contourStroke = sanitizeColor(
            activeTheme.land.contourLine,
            'rgba(116,86,54,0.24)',
          );
          terrainParts.push(
            `<path id="terrain-contours" d="${contourD}" fill="none" stroke="${contourStroke}" stroke-width="${activeTheme.id === 'modern-atlas' ? '1' : '0.85'}" stroke-linecap="round"${landmassCombinedD ? ' clip-path="url(#wms-landmass-clip)"' : ''}/>`,
          );
        }
      }
    }
  }

  // Hand-drawn Azgaar/copperplate relief stamps are emitted cleanly as `<g id="layer-relief-stamps">`
  // right after water & coastlines and strictly before routes, settlements, and labels.
  const reliefStampsActive =
    !skipSurfaceGeography &&
    !isBathymetryZLayer &&
    shouldRenderReliefStamps(visibility, {
      hasBackdrop: hasBackdropMeta,
      themeId: activeTheme.id,
      hasStreetLayout,
      ...(hasBackdropMeta ? { hasSculptedTerrain: Boolean(scene.hasSculptedTerrain) } : {}),
    });
  const reliefStampsSvg = reliefStampsActive
    ? buildReliefStampsSvg(buildReliefStampLayout(scene), activeTheme, {
        precision: options.precision ?? 2,
        includeVegetation: visibility.vegetation !== false,
        clipPathAttr: hasBackdropMeta ? 'clip-path="url(#wms-backdrop-clip)"' : undefined,
      })
    : '';

  /* ---------------------------------------------------------------------- */
  /* 4. layer-realms (territory watercolor fills + border segments)         */
  /*    Positioned ABOVE biomes/terrain and BELOW water so rivers & lakes   */
  /*    stay crisp and unobstructed, matching the live Canvas renderer.     */
  /* ---------------------------------------------------------------------- */
  const realmParts: string[] = [];
  if (!skipSurfaceGeography && !isBathymetryZLayer && visibility.realms && scene.realms.length > 0) {
    const dashAttr =
      activeTheme.realms.borderDash.length > 0
        ? ` stroke-dasharray="${activeTheme.realms.borderDash.map(fmt).join(' ')}"`
        : '';

    scene.realms.forEach((realm, idx) => {
      const fill = sanitizeColor(
        resolveRealmPaletteColor(realm, idx, activeTheme),
        activeTheme.realms.palette[0] ?? '#a84b3e',
      );
      const stroke = sanitizeColor(
        resolveRealmBorderColor(realm, idx, activeTheme),
        fill,
      );
      const rPieces: string[] = [];

      const polyD = realm.polygons
        .map((poly) =>
          poly
            .map((ring, rIdx) => orientedPolygonRingToPath(ring, rIdx === 0, fmt))
            .filter(Boolean)
            .join(''),
        )
        .filter(Boolean)
        .join('');

      if (polyD) {
        rPieces.push(
          `<path d="${polyD}" fill="${fill}" fill-opacity="${fmt(activeTheme.realms.fillOpacity)}" fill-rule="nonzero"${!isBackdropTracingSvg && landmassCombinedD ? ' clip-path="url(#wms-landmass-clip)"' : ''}/>`,
        );
      }

      const borderD =
        realm.borderSegments.length > 0
          ? realm.borderSegments
              .map((seg) => polylineToPath(seg, fmt))
              .filter(Boolean)
              .join('')
          : polyD;

      if (borderD) {
        if (activeTheme.id === 'modern-atlas' || activeTheme.id === 'tracing-overlay') {
          rPieces.push(
            `<path d="${borderD}" fill="none" stroke="${fill}" stroke-opacity="${fmt(activeTheme.realms.innerGlowOpacity ?? 0.36)}" stroke-width="${fmt(activeTheme.realms.innerBorderWidth ?? 6)}" stroke-linecap="round" stroke-linejoin="round"/>`,
          );
        }
        rPieces.push(
          `<path d="${borderD}" fill="none" stroke="${stroke}" stroke-width="${fmt(activeTheme.realms.borderWidth)}" stroke-linecap="round" stroke-linejoin="round"${dashAttr}/>`,
        );
      }

      if (rPieces.length > 0) {
        realmParts.push(
          `<g id="realm-${sanitizeId(realm.id)}" data-realm-id="${escapeXml(realm.id)}" data-realm-name="${escapeXml(realm.name)}">${rPieces.join('')}</g>`,
        );
      }
    });
  }

  /* ---------------------------------------------------------------------- */
  /* 4b. layer-provinces (subtle secondary wash + fine dashed borders)      */
  /* ---------------------------------------------------------------------- */
  const provinceParts: string[] = [];
  if (
    !skipSurfaceGeography &&
    !isBathymetryZLayer &&
    visibility.provinces !== false &&
    scene.provinces &&
    scene.provinces.length > 0
  ) {
    const provFillOpacity =
      activeTheme.id === 'tracing-overlay' ? '0.08' : activeTheme.isDark ? '0.11' : '0.095';
    const provStrokeWidth = fmt(Math.max(0.85, activeTheme.realms.borderWidth * 0.56));
    const provClipAttr =
      !isBackdropTracingSvg && !hasStreetLayout && landmassCombinedD
        ? ' clip-path="url(#wms-landmass-clip)"'
        : '';

    scene.provinces.forEach((prov, idx) => {
      const fill = sanitizeColor(
        prov.color,
        activeTheme.realms.palette[idx % Math.max(1, activeTheme.realms.palette.length)] ??
          '#64748b',
      );
      const stroke = sanitizeColor(
        prov.borderColor,
        sanitizeColor(prov.color, activeTheme.typography.regionColor),
      );
      const polyD = prov.polygons
        .map((poly) =>
          poly
            .map((ring, rIdx) => orientedPolygonRingToPath(ring, rIdx === 0, fmt))
            .filter(Boolean)
            .join(''),
        )
        .filter(Boolean)
        .join('');

      if (polyD) {
        const realmAttr = prov.realmId
          ? ` data-realm-id="${escapeXml(prov.realmId)}"`
          : '';
        provinceParts.push(
          `<g id="province-${sanitizeId(prov.id)}" data-province-id="${escapeXml(prov.id)}" data-province-name="${escapeXml(prov.name)}"${realmAttr}>` +
            `<path d="${polyD}" fill="${fill}" fill-opacity="${provFillOpacity}" fill-rule="nonzero"${provClipAttr}/>` +
            `<path d="${polyD}" fill="none" stroke="${stroke}" stroke-opacity="0.72" stroke-width="${provStrokeWidth}" stroke-dasharray="6 4" stroke-linecap="round" stroke-linejoin="round"/>` +
            `</g>`,
        );
      }
    });
  }

  /* ---------------------------------------------------------------------- */
  /* 4c. layer-street-layout (settlement / rural village cartographic plan) */
  /* ---------------------------------------------------------------------- */
  const effectiveCityLodZoom =
    typeof options.lodZoom === 'number' &&
    Number.isFinite(options.lodZoom) &&
    options.lodZoom > 0
      ? options.lodZoom
      : 4.0;
  const streetLayoutSvg =
    hasStreetLayout && activeStreetLayout
      ? buildStreetLayoutSvg(activeStreetLayout, activeTheme, fmt, {
          landmarkNameOverrides,
          sceneWidth: width,
          sceneHeight: height,
          lodZoom: effectiveCityLodZoom,
        })
      : '';

  /* ---------------------------------------------------------------------- */
  /* 5. layer-water (lakes, flow-tapered rivers, crisp coastline ink)       */
  /* ---------------------------------------------------------------------- */
  const waterParts: string[] = [];
  if (visibility.water && !skipSurfaceGeography && !isBathymetryZLayer) {
    if (scene.lakes.length > 0) {
      const lakesD = scene.lakes
        .map((lk) => polygonRingToPath(lk.points, fmt))
        .filter(Boolean)
        .join('');
      if (lakesD) {
        waterParts.push(
          `<path id="water-lakes" d="${lakesD}" fill="${sanitizeColor(activeTheme.water.lakeFill, '#b8d0d5')}" stroke="${sanitizeColor(activeTheme.water.lakeStroke, '#577582')}" stroke-width="1.25" stroke-linejoin="round"/>`,
        );
      }
    }
    for (const river of scene.rivers) {
      const rSvg = buildRiverSvg(river, activeTheme, fmt);
      if (rSvg) waterParts.push(rSvg);
    }
  }
  if (
    !isBackdropTracingSvg &&
    !hasStreetLayout &&
    !skipSurfaceGeography &&
    !isBathymetryZLayer &&
    (visibility.terrain || visibility.biomes || visibility.water) &&
    landmassCombinedD
  ) {
    if (activeTheme.id === 'dark-tactical' || activeTheme.land.coastGlow) {
      const glow = sanitizeColor(
        activeTheme.land.coastGlow ?? activeTheme.land.coastlineStroke,
        '#4d8bc4',
      );
      waterParts.push(
        `<path id="water-coast-glow" d="${landmassCombinedD}" fill="none" stroke="${glow}" stroke-opacity="${activeTheme.isDark ? '0.28' : '0.16'}" stroke-width="${fmt(activeTheme.land.coastlineWidth * 3.1)}" stroke-linejoin="round" stroke-linecap="round"/>`,
      );
    }
    waterParts.push(
      `<path id="water-coastlines" d="${landmassCombinedD}" fill="none" stroke="${sanitizeColor(activeTheme.land.coastlineStroke, '#583d27')}" stroke-width="${fmt(activeTheme.land.coastlineWidth)}" stroke-linejoin="round" stroke-linecap="round"/>`,
    );
  }

  /* ---------------------------------------------------------------------- */
  /* 6. layer-routes (3-tier roads, high-contrast railways, stations, lanes)*/
  /* ---------------------------------------------------------------------- */
  const routeParts: string[] = [];
  const filteredSvgRoutes = filterStreetLayoutRoutes(effectiveRoutes, hasStreetLayout);
  if (visibility.routes && filteredSvgRoutes.length > 0) {
    const svgSettleById = new Map<string, SettlementEntity>();
    for (let i = 0; i < effectiveSettlements.length; i += 1) {
      svgSettleById.set(effectiveSettlements[i].id, effectiveSettlements[i]);
    }
    const svgOverlandDeg = buildOverlandHubDegreeMap(filteredSvgRoutes);
    const svgRoadTierById = new Map<string, VisualRoadTier>();
    for (let i = 0; i < filteredSvgRoutes.length; i += 1) {
      const r = filteredSvgRoutes[i];
      if (r.kind === 'road') {
        svgRoadTierById.set(
          r.id,
          resolveRoadVisualTier(r, svgSettleById, svgOverlandDeg, effectiveSettlements),
        );
      }
    }

    const orderWeight = (r: RouteEntity): number => {
      if (r.kind === 'sea_lane') return 0;
      if (r.kind === 'road') {
        const tier = svgRoadTierById.get(r.id) ?? 2;
        return tier === 3 ? 1 : tier === 2 ? 2 : 3;
      }
      if (r.kind === 'railway') return 4;
      return 5;
    };
    const sortedRoutes = [...filteredSvgRoutes].sort(
      (a, b) => orderWeight(a) - orderWeight(b),
    );
    const sections = uniqueTrunkSections(sortedRoutes);
    for (const route of sortedRoutes) {
      const paths = sections.get(route);
      for (const [i, waypoints] of (paths ?? [route.waypoints]).entries()) {
        const rSvg = buildRouteSvg({ ...route, waypoints }, activeTheme, fmt, {
          roadTier: route.kind === 'road' ? svgRoadTierById.get(route.id) : undefined,
          eraPreset: doc.view.eraPreset,
          section: paths ? i : undefined,
        });
        if (rSvg) routeParts.push(rSvg);
      }
    }

    for(const route of sortedRoutes){
      const marks=crossingMarks(route);
      if(!marks.length) continue;
      const path=marks.map(([a,b])=>'M'+fmt(a[0])+' '+fmt(a[1])+'L'+fmt(b[0])+' '+fmt(b[1])).join('');
      routeParts.push('<path class="survey-crossing" stroke="#594231" stroke-width="0.85" fill="none" d="'+path+'"/>');
    }
    // Compact railway hub badges (Canvas == SVG parity)
    const stationHubs = collectRailwayStationHubs(sortedRoutes, effectiveSettlements);
    if (stationHubs.length > 0) {
      const railStyle = resolveRailwayVisualStyle(activeTheme);
      const ringColor = sanitizeColor(railStyle.stationRingColor, '#21262e');
      const ringHalo = sanitizeColor(railStyle.stationHaloColor, '#fcf8ef');
      const stationElems: string[] = [];
      for (let i = 0; i < stationHubs.length; i += 1) {
        const hub = stationHubs[i];
        const [cx, cy] = hub.position;
        const offset = hub.radius * Math.SQRT1_2;
        stationElems.push(
          `<rect x="${fmt(cx-offset-1.96)}" y="${fmt(cy-offset-1.96)}" width="3.92" height="3.92" fill="${ringHalo}" stroke="${ringColor}" stroke-width="1.04"/>`,
        );
      }
      routeParts.push(
        `<g id="routes-railway-stations" data-station-count="${stationHubs.length}">${stationElems.join('')}</g>`,
      );
    }
  }

  /* ---------------------------------------------------------------------- */
  /* 7. layer-settlements (vector icons + Living World status badges)       */
  /* ---------------------------------------------------------------------- */
  const settlementParts: string[] = [];
  const skySites=activeZKind==='sky'?effectiveSettlements:activeZKind==='surface'&&!hasStreetLayout?aerialSites(doc):[];
  if(visibility.terrain)for(const s of skySites){
    for(const points of islandOutlines(s,doc.coordinateSystem.scale))
      terrainParts.push('<polygon class="floating-island" points="'+
        points.map(([x,y])=>fmt(x)+','+fmt(y)).join(' ')+'" stroke="#254e4a" stroke-width="0.035" fill="'+
        (s.status==='ruined'?'#bc9667':'#7baf8c')+'"/>');
  }
  if (visibility.settlements && !hasStreetLayout && effectiveSettlements.length > 0) {
    for (const s of effectiveSettlements) {
      if(visibility.terrain&&activeZKind==='sky'&&s.extensions?.['wms.skySite']?.areaKm2)continue;
      settlementParts.push(buildSettlementSvg(s, activeTheme, fmt));
    }
  }

  /* ---------------------------------------------------------------------- */
  /* 8. layer-annotations (custom annotations + optional overlay pins)      */
  /* ---------------------------------------------------------------------- */
  const annotationParts: string[] = [];
  if (visibility.annotations && effectiveAnnotations.length > 0) {
    for (const ann of effectiveAnnotations) {
      const aSvg = buildAnnotationSvg(ann, activeTheme, fmt);
      if (aSvg) annotationParts.push(aSvg);
    }
  }
  if (options.includeOverlays && overlays.length > 0) {
    for (const pin of overlays) {
      annotationParts.push(buildOverlayPinVectorSvg(pin, activeTheme, fmt));
    }
  }

  /* ---------------------------------------------------------------------- */
  /* 9. layer-decorations (vector frame, compass rose, scale bar, plaque)   */
  /* ---------------------------------------------------------------------- */
  const decorationParts: string[] = [];
  const decorationTextParts: string[] = [];

  if (showFrame) {
    const pad = Math.max(10, Math.min(width, height) * 0.015);
    const frameStroke = sanitizeColor(activeTheme.decorations.frameStroke, '#6a4c32');
    decorationParts.push(
      `<rect x="${fmt(pad)}" y="${fmt(pad)}" width="${fmt(width - pad * 2)}" height="${fmt(height - pad * 2)}" fill="none" stroke="${frameStroke}" stroke-opacity="0.72" stroke-width="1.6"/>`,
    );
    decorationParts.push(
      `<rect x="${fmt(pad + 4)}" y="${fmt(pad + 4)}" width="${fmt(width - (pad + 4) * 2)}" height="${fmt(height - (pad + 4) * 2)}" fill="none" stroke="${frameStroke}" stroke-opacity="0.46" stroke-width="0.8"/>`,
    );
  }

  if (showScaleBar) {
    const metrics = computeScaleBarMetrics(
      1,
      doc.coordinateSystem.scale.unitsPerLogicalUnit,
      doc.coordinateSystem.scale.units,
      Math.min(170, width * 0.16),
    );
    const sx = 36;
    const sy = height - 38;
    decorationParts.push(
      buildScaleBarGeometrySvg(sx, sy, metrics.pixelWidth, activeTheme, fmt),
    );
    const fontFamily =
      activeTheme.id === 'dark-tactical'
        ? activeTheme.typography.monoFamily
        : activeTheme.typography.sansFamily;
    const fill = sanitizeColor(
      activeTheme.isDark ? '#e0f2fe' : activeTheme.decorations.scaleBarFill,
      '#4a311d',
    );
    const halfText = metrics.halfLabel ?? formatScaleNumber(metrics.halfDistance);
    const showHalf = metrics.pixelWidth >= 120;
    decorationTextParts.push(
      `<text x="${fmt(sx)}" y="${fmt(sy - 5)}" text-anchor="start" font-family="${escapeXml(fontFamily)}" font-size="10.5" font-weight="600" fill="${fill}">0</text>`,
    );
    if (showHalf) {
      decorationTextParts.push(
        `<text x="${fmt(sx + metrics.pixelWidth * 0.5)}" y="${fmt(sy - 5)}" text-anchor="middle" font-family="${escapeXml(fontFamily)}" font-size="10.5" font-weight="600" fill="${fill}">${escapeXml(halfText)}</text>`,
      );
    }
    decorationTextParts.push(
      `<text x="${fmt(sx + metrics.pixelWidth + 8)}" y="${fmt(sy - 5)}" text-anchor="end" font-family="${escapeXml(fontFamily)}" font-size="10.5" font-weight="600" fill="${fill}">${escapeXml(metrics.label)}</text>`,
    );
  }

  if (showCompass) {
    const r = Math.max(24, Math.min(36, Math.min(width, height) * 0.036));
    const cx = width - r - 36;
    const cy = height - r - 34;
    decorationParts.push(buildCompassRoseSvg(cx, cy, r, activeTheme, fmt));

    const fontFamily =
      activeTheme.id === 'dark-tactical'
        ? activeTheme.typography.monoFamily
        : activeTheme.id === 'modern-atlas'
          ? activeTheme.typography.sansFamily
          : activeTheme.typography.serifFamily;
    const primary = sanitizeColor(activeTheme.decorations.compassPrimary, '#4a311d');
    const halo = sanitizeColor(activeTheme.typography.haloColor, '#f6ecd7');
    const dist = r * 1.24;
    const fs = Math.max(9, Math.round(r * 0.34));
    const cardinals: Array<[string, number, number]> = [
      ['N', cx, cy - dist],
      ['E', cx + dist, cy],
      ['S', cx, cy + dist],
      ['W', cx - dist, cy],
    ];
    for (const [ch, tx, ty] of cardinals) {
      decorationTextParts.push(
        `<text x="${fmt(tx)}" y="${fmt(ty)}" text-anchor="middle" dominant-baseline="central" font-family="${escapeXml(fontFamily)}" font-size="${fmt(fs)}" font-weight="700" fill="${primary}" stroke="${halo}" stroke-width="2.4" paint-order="stroke">${ch}</text>`,
      );
    }
  }

  if (showTitle && doc.meta.title.trim()) {
    const boxW = Math.min(width * 0.48, Math.max(240, doc.meta.title.length * 22 + 64));
    const boxH = 46;
    const bx = (width - boxW) * 0.5;
    const by = 24;
    const frameStroke = sanitizeColor(activeTheme.decorations.frameStroke, '#6a4c32');
    decorationParts.push(
      `<rect x="${fmt(bx)}" y="${fmt(by)}" width="${fmt(boxW)}" height="${fmt(boxH)}" fill="${activeTheme.isDark ? '#0d1522' : '#fdf9f0'}" fill-opacity="0.9" stroke="${frameStroke}" stroke-width="1.5"/>`,
    );
    const titleFont =
      activeTheme.id === 'parchment-fantasy'
        ? activeTheme.typography.serifFamily
        : activeTheme.typography.sansFamily;
    decorationTextParts.push(
      `<text x="${fmt(bx + boxW * 0.5)}" y="${fmt(by + boxH * 0.5)}" text-anchor="middle" dominant-baseline="central" font-family="${escapeXml(titleFont)}" font-size="21" font-weight="700" fill="${sanitizeColor(activeTheme.typography.realmColor, '#3c2615')}">${escapeXml(doc.meta.title)}</text>`,
    );
  }

  if (showLegend) {
    const shownRealms =
      visibility.realms && !skipSurfaceGeography && !isBathymetryZLayer
        ? scene.realms.slice(0, 5)
        : [];
    const lx = 30;
    const ly = showTitle ? 92 : 30;
    const boxW = 186;
    const boxH = 26 + (3 + shownRealms.length) * 19;
    const frameStroke = sanitizeColor(activeTheme.decorations.frameStroke, '#6a4c32');
    const textFill = sanitizeColor(activeTheme.typography.settlementColor, '#2a1b0f');
    const legendParts: string[] = [
      `<rect x="${fmt(lx)}" y="${fmt(ly)}" width="${fmt(boxW)}" height="${fmt(boxH)}" fill="${activeTheme.isDark ? '#0d1522' : '#fdf9f0'}" fill-opacity="0.88" stroke="${frameStroke}" stroke-width="1.2"/>`,
    ];
    decorationTextParts.push(
      `<text x="${fmt(lx + 12)}" y="${fmt(ly + 16)}" text-anchor="start" dominant-baseline="central" font-family="${escapeXml(activeTheme.typography.sansFamily)}" font-size="12" font-weight="700" fill="${sanitizeColor(activeTheme.typography.realmColor, '#3c2615')}">LEGEND</text>`,
    );

    let cy = ly + 36;
    const capStar = buildStarPolygon(lx + 22, cy, 5.5, 2.5, 5)
      .map((p) => `${fmt(p[0])},${fmt(p[1])}`)
      .join(' ');
    legendParts.push(
      `<polygon points="${capStar}" fill="${sanitizeColor(activeTheme.settlements.capitalFill, '#d8a23a')}" stroke="${sanitizeColor(activeTheme.settlements.capitalStroke, '#3a2211')}" stroke-width="1"/>`,
    );
    decorationTextParts.push(
      `<text x="${fmt(lx + 42)}" y="${fmt(cy)}" text-anchor="start" dominant-baseline="central" font-family="${escapeXml(activeTheme.typography.sansFamily)}" font-size="11" fill="${textFill}">Capital</text>`,
    );

    cy += 19;
    legendParts.push(
      `<line x1="${fmt(lx + 12)}" y1="${fmt(cy)}" x2="${fmt(lx + 34)}" y2="${fmt(cy)}" stroke="${sanitizeColor(activeTheme.routes.railwayColor, '#3a2617')}" stroke-width="2.4"/>`,
    );
    decorationTextParts.push(
      `<text x="${fmt(lx + 42)}" y="${fmt(cy)}" text-anchor="start" dominant-baseline="central" font-family="${escapeXml(activeTheme.typography.sansFamily)}" font-size="11" fill="${textFill}">Railway</text>`,
    );

    cy += 19;
    legendParts.push(
      `<line x1="${fmt(lx + 12)}" y1="${fmt(cy)}" x2="${fmt(lx + 34)}" y2="${fmt(cy)}" stroke="${sanitizeColor(activeTheme.routes.roadColor, '#6f4e33')}" stroke-width="1.6" stroke-dasharray="4 3"/>`,
    );
    decorationTextParts.push(
      `<text x="${fmt(lx + 42)}" y="${fmt(cy)}" text-anchor="start" dominant-baseline="central" font-family="${escapeXml(activeTheme.typography.sansFamily)}" font-size="11" fill="${textFill}">Road</text>`,
    );

    shownRealms.forEach((realm, idx) => {
      cy += 19;
      const rColor = sanitizeColor(
        resolveRealmPaletteColor(realm, idx, activeTheme),
        activeTheme.realms.palette[0] ?? '#a84b3e',
      );
      const rBorder = sanitizeColor(
        resolveRealmBorderColor(realm, idx, activeTheme),
        rColor,
      );
      legendParts.push(
        `<rect x="${fmt(lx + 14)}" y="${fmt(cy - 5)}" width="16" height="10" fill="${rColor}" fill-opacity="0.6" stroke="${rBorder}" stroke-width="1"/>`,
      );
      decorationTextParts.push(
        `<text x="${fmt(lx + 42)}" y="${fmt(cy)}" text-anchor="start" dominant-baseline="central" font-family="${escapeXml(activeTheme.typography.sansFamily)}" font-size="11" fill="${textFill}">${escapeXml(realm.name)}</text>`,
      );
    });

    decorationParts.push(`<g id="decoration-legend">${legendParts.join('')}</g>`);
  }

  // Child map four-edge external junction anchor signposts (shapes in decorations, text in layer-labels)
  const filteredAnchors =
    skipSurfaceGeography || isBathymetryZLayer
      ? []
      : filterStreetLayoutBoundaryAnchors(
          scene.surveyedWindow ? [] : scene.boundaryAnchors,
          activeStreetLayout,
          width,
          height,
        );
  if (filteredAnchors.length > 0) {
    const pillBg = activeTheme.isDark ? '#0d1522' : '#f4ead2';
    const textFill = sanitizeColor(activeTheme.typography.settlementColor, '#29180b');
    const anchorShapes: string[] = [];
    if (hasStreetLayout && activeStreetLayout) {
      const plaqueBg = activeTheme.isDark ? '#141a26' : '#f1e8d4';
      const plaqueBorder = activeTheme.isDark ? '#c8a566' : '#6c5035';
      const anchorFont =
        activeTheme.id !== 'modern-atlas'
          ? CLASSICAL_SERIF_FONT
          : activeTheme.typography.sansFamily;
      const solvedPlaques = solveStreetLayoutBoundaryAnchorPlaques(
        filteredAnchors,
        activeStreetLayout,
        width,
        height,
      );
      for (const pl of solvedPlaques) {
        anchorShapes.push(
          `<rect x="${fmt(pl.x0)}" y="${fmt(pl.y0)}" width="${fmt(pl.pillW)}" height="${fmt(pl.pillH)}" rx="4" fill="${plaqueBg}" fill-opacity="0.92" stroke="${plaqueBorder}" stroke-width="1.1"/>`,
        );
        decorationTextParts.push(
          `<text id="label-anchor-${sanitizeId(pl.anchor.id)}" x="${fmt(pl.cx)}" y="${fmt(pl.cy)}" text-anchor="middle" dominant-baseline="central" font-family="${escapeXml(anchorFont)}" font-size="11" font-weight="600" fill="${textFill}">${escapeXml(pl.text)}</text>`,
        );
      }
    } else {
      for (const anchor of filteredAnchors) {
        const label = formatBoundaryAnchorText(anchor);
        const pillW = Math.min(width * 0.32, Math.max(82, label.length * 10.5 + 22));
        const pillH = 22;
        const edgeInset = 18;
        const northEdgeInset = Math.min(Math.max(82, height * 0.082), height * 0.22);
        const rawX = Number.isFinite(anchor.position[0]) ? anchor.position[0] : anchor.edgeOffset * width;
        const rawY = Number.isFinite(anchor.position[1]) ? anchor.position[1] : anchor.edgeOffset * height;

        let cx = rawX;
        let cy = rawY;
        let edgePtX = cx;
        let edgePtY = cy;
        let stubEndX = cx;
        let stubEndY = cy;
        if (anchor.edge === 'north') {
          cx = Math.max(pillW * 0.5 + 10, Math.min(width - pillW * 0.5 - 10, rawX));
          cy = northEdgeInset + pillH * 0.5;
          edgePtX = cx;
          edgePtY = 0;
          stubEndX = cx;
          stubEndY = northEdgeInset + pillH + 26;
        } else if (anchor.edge === 'south') {
          cx = Math.max(pillW * 0.5 + 10, Math.min(width - pillW * 0.5 - 10, rawX));
          cy = height - edgeInset - pillH * 0.5;
          edgePtX = cx;
          edgePtY = height;
          stubEndX = cx;
          stubEndY = height - edgeInset - pillH - 26;
        } else if (anchor.edge === 'west') {
          cx = edgeInset + pillW * 0.5;
          cy = Math.max(northEdgeInset + pillH * 0.5, Math.min(height - pillH * 0.5 - 14, rawY));
          edgePtX = 0;
          edgePtY = cy;
          stubEndX = edgeInset + pillW + 26;
          stubEndY = cy;
        } else {
          cx = width - edgeInset - pillW * 0.5;
          cy = Math.max(northEdgeInset + pillH * 0.5, Math.min(height - pillH * 0.5 - 14, rawY));
          edgePtX = width;
          edgePtY = cy;
          stubEndX = width - edgeInset - pillW - 26;
          stubEndY = cy;
        }

        const anchorStroke = sanitizeColor(
          anchor.kind === 'air_lane'
            ? '#4d6f80'
            : anchor.kind === 'sea_lane'
              ? activeTheme.routes.seaLaneColor
              : anchor.kind === 'railway'
                ? activeTheme.routes.railwayColor
                : anchor.kind === 'river'
                  ? activeTheme.water.riverStroke
                  : activeTheme.routes.roadColor,
          '#4b3420',
        );
        anchorShapes.push(
          `<line x1="${fmt(edgePtX)}" y1="${fmt(edgePtY)}" x2="${fmt(stubEndX)}" y2="${fmt(stubEndY)}" stroke="${anchorStroke}" stroke-opacity="0.58" stroke-width="1.6" stroke-dasharray="4 3" stroke-linecap="round"/>`,
          `<rect x="${fmt(cx - pillW * 0.5)}" y="${fmt(cy - pillH * 0.5)}" width="${fmt(pillW)}" height="${fmt(pillH)}" rx="10" fill="${pillBg}" fill-opacity="0.92" stroke="${anchorStroke}" stroke-width="1.2"/>`,
        );
        decorationTextParts.push(
          `<text id="label-anchor-${sanitizeId(anchor.id)}" x="${fmt(cx)}" y="${fmt(cy)}" text-anchor="middle" dominant-baseline="central" font-family="${escapeXml(activeTheme.typography.sansFamily)}" font-size="11" font-weight="600" fill="${textFill}">${escapeXml(label)}</text>`,
        );
      }
    }
    if (anchorShapes.length > 0) {
      decorationParts.push(`<g id="decoration-boundary-anchors">${anchorShapes.join('')}</g>`);
    }
  }

  /* ---------------------------------------------------------------------- */
  /* 10. layer-labels (ALL typography consolidated cleanly at topmost layer)*/
  /* ---------------------------------------------------------------------- */
  const labelParts: string[] = [];
  if (visibility.labels) {
    const sourceLabels = isNonSurfaceZLayer
      ? [
          ...effectiveSettlements
            .filter((s) => !streetLandmarkEntityIds.has(s.id))
            .map((s) => ({
              id: `z_lbl_stl_${s.id}`,
              entityId: s.id,
              layer: 'settlements' as const,
              text: s.name,
              position: s.position,
              priority: s.kind === 'capital' ? 88 : s.kind === 'city' ? 74 : 52,
              fontSize: s.kind === 'capital' ? 14 : s.kind === 'city' ? 12.5 : 11,
              style: (s.kind === 'capital' ? 'capital' : s.kind === 'city' ? 'city' : 'town') as
                | 'capital'
                | 'city'
                | 'town',
            })),
          ...effectiveAnnotations
            .filter((ann) => ann.text.trim().length > 0)
            .map((ann) => ({
              id: `z_lbl_ann_${ann.id}`,
              entityId: ann.id,
              layer: 'annotations' as const,
              text: ann.text,
              position: ann.position,
              priority: 64,
              fontSize: ann.style?.fontSize ?? 12,
              style: 'annotation' as const,
              color: ann.style?.color,
            })),
        ]
      : scene.labels;

    if (sourceLabels.length > 0) {
      const filtered = sourceLabels.filter((lbl) => {
        if (lbl.layer === 'realms' && !visibility.realms) return false;
        if (lbl.layer === 'provinces' && visibility.provinces === false) return false;
        if (lbl.layer === 'settlements') {
          if (!visibility.settlements) return false;
          if (hasStreetLayout) return false;
        }
        if (lbl.layer === 'annotations' && !visibility.annotations) return false;
        return true;
      });
      const positioned = layoutVisibleLabels(filtered, 1, 220, {
        disableZoomFiltering: true,
        themeId: activeTheme.id,
      });
      for (const lbl of positioned) {
        labelParts.push(buildLabelTextSvg(lbl, activeTheme, fmt));
      }
    }
  }

  // Inline upright collision-avoided elevation & bathymetry contour labels with band-colored pills (consolidated in layer-labels!)
  if (contoursActive && visibility.labels && !hasStreetLayout && !skipSurfaceGeography) {
    const rawContourLabels = selectContourElevationLabels(
      isBathymetryZLayer ? undefined : scene.elevationContours,
      scene.bathymetry?.contourSegments,
      { viewportScale: 1, maxLabels: 44 },
    );
    const contourLabels =
      effectiveSettlements.length > 0
        ? rawContourLabels.filter((cl) => {
            const [lx, ly] = cl.position;
            for (let s = 0; s < effectiveSettlements.length; s += 1) {
              const [sx, sy] = effectiveSettlements[s].position;
              if (Math.abs(lx - sx) < 46 && ly > sy - 17 && ly < sy + 32) {
                return false;
              }
            }
            return true;
          })
        : rawContourLabels;
    const pillFill = activeTheme.isDark || isBathymetryZLayer ? '#090f1c' : '#fffdf8';
    const fontSize = 10;
    for (let i = 0; i < contourLabels.length; i += 1) {
      const cl = contourLabels[i];
      const bandColor = sanitizeColor(
        cl.isBathymetry
          ? resolveBathymetryContourColor(cl.elevationMeters, activeTheme.isDark || isBathymetryZLayer)
          : resolveElevationContourColor(cl.elevationMeters, activeTheme.isDark),
        '#8e2a1b',
      );
      const textW = Math.max(
        estimateTextWidth(cl.text, fontSize) * 0.92,
        cl.text.length * 6.0,
      );
      const pillW = textW + 7.2;
      const pillH = fontSize + 3.6;
      const rx = pillH * 0.42;
      labelParts.push(
        `<g transform="translate(${fmt(cl.position[0])},${fmt(cl.position[1])}) rotate(${fmt(cl.angleDeg)})">` +
          `<rect x="${fmt(-pillW * 0.5)}" y="${fmt(-pillH * 0.5)}" width="${fmt(pillW)}" height="${fmt(pillH)}" rx="${fmt(rx)}" fill="${pillFill}" fill-opacity="0.93" stroke="${bandColor}" stroke-opacity="0.86" stroke-width="1"/>` +
          `<text id="label-contour-${i}" data-label-style="contour" data-elevation-meters="${Math.round(cl.elevationMeters)}" x="0" y="0" text-anchor="middle" dominant-baseline="central" font-family="${escapeXml(activeTheme.typography.monoFamily)}" font-size="${fmt(fontSize)}" font-weight="700" fill="${bandColor}">${escapeXml(cl.text)}</text>` +
          `</g>`,
      );
    }
  }

  // Italic along-river waterway labels (placed cleanly inside layer-labels!)
  if (
    visibility.water &&
    visibility.labels &&
    !skipSurfaceGeography &&
    !isBathymetryZLayer &&
    scene.rivers.length > 0
  ) {
    const riverLabels = selectMajorRiverLabels(scene.rivers, 6);
    const waterFill = sanitizeColor(activeTheme.typography.waterColor, '#3b6070');
    const halo = sanitizeColor(activeTheme.typography.haloColor, '#f6ecd7');
    const waterFamily =
      activeTheme.id === 'modern-atlas'
        ? activeTheme.typography.sansFamily
        : activeTheme.typography.serifFamily;
    for (const rl of riverLabels) {
      labelParts.push(
        `<text id="label-river-${sanitizeId(rl.riverId)}" data-river-id="${escapeXml(rl.riverId)}" data-label-style="water" transform="translate(${fmt(rl.position[0])},${fmt(rl.position[1])}) rotate(${fmt(rl.angleDeg)})" text-anchor="middle" dominant-baseline="central" font-family="${escapeXml(waterFamily)}" font-size="${fmt(rl.fontSize)}" font-weight="500" font-style="italic" fill="${waterFill}" fill-opacity="${activeTheme.isDark ? '0.88' : '0.84'}" stroke="${halo}" stroke-width="${fmt(activeTheme.typography.haloWidth * 0.92)}" stroke-linejoin="round" paint-order="stroke">${escapeXml(rl.name)}</text>`,
      );
    }
  }

  if (options.includeOverlays && overlays.length > 0) {
    const halo = sanitizeColor(activeTheme.typography.haloColor, '#f6ecd7');
    const textFill = sanitizeColor(activeTheme.typography.settlementColor, '#2a1b0f');
    for (const pin of overlays) {
      if (!pin.label.trim()) continue;
      const [px, py] = pin.position;
      labelParts.push(
        `<text id="label-overlay-${sanitizeId(pin.id)}" x="${fmt(px)}" y="${fmt(py + 14)}" text-anchor="middle" dominant-baseline="hanging" font-family="${escapeXml(activeTheme.typography.sansFamily)}" font-size="11.5" font-weight="600" fill="${textFill}" stroke="${halo}" stroke-width="3" stroke-linejoin="round" paint-order="stroke">${escapeXml(pin.label)}</text>`,
      );
    }
  }

  // Place decoration text cleanly inside layer-labels so 100% of <text> nodes sit in layer-labels
  labelParts.push(...decorationTextParts);

  const biomesVisible = visibility.biomes || hypsometricActive || subtleBackdropContourWash;
  const backdropClipAttr = hasBackdropMeta ? ' clip-path="url(#wms-backdrop-clip)"' : '';
  const biomeGroupOpen = hasBackdropMeta
    ? `<g id="layer-biomes"${biomesVisible ? '' : ' display="none"'}${backdropClipAttr}>`
    : landmassCombinedD && !isBackdropTracingSvg
      ? `<g id="layer-biomes"${biomesVisible ? '' : ' display="none"'} clip-path="url(#wms-landmass-clip)">`
      : `<g id="layer-biomes"${biomesVisible ? '' : ' display="none"'}>`;

  const titleText = escapeXml(doc.meta.title || 'World Map Studio');
  const backdropAttrs = doc.view.backdrop
    ? ` data-backdrop-asset="${escapeXml(doc.view.backdrop.assetId)}" data-backdrop-size="${fmt(doc.view.backdrop.width)}x${fmt(doc.view.backdrop.height)}"`
    : '';

  const zLayerAttrs = isNonSurfaceZLayer
    ? ` data-z-layer="${escapeXml(activeZLayerId)}" data-z-layer-kind="${escapeXml(activeZKind)}"`
    : '';

  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${fmt(width)} ${fmt(height)}" width="${fmt(width)}" height="${fmt(height)}" role="img" aria-label="${titleText}" data-theme="${escapeXml(activeTheme.id)}" data-seed="${escapeXml(scene.seed)}"${backdropAttrs}${zLayerAttrs}>`,
    `  <title>${titleText}</title>`,
    `  <defs>${defsParts.join('')}</defs>`,
    `  <g id="layer-background">${bgParts.join('')}</g>`,
    `  ${biomeGroupOpen}${biomeParts.join('')}</g>`,
    `  <g id="layer-terrain"${visibility.terrain || contoursActive ? '' : ' display="none"'}${backdropClipAttr}>${terrainParts.join('')}</g>`,
    ...(hasStreetLayout && activeStreetLayout
      ? [`  <g id="layer-street-layout" data-street-style="${escapeXml(activeStreetLayout.style)}">${streetLayoutSvg}</g>`]
      : []),
    `  <g id="layer-realms"${visibility.realms ? '' : ' display="none"'}${backdropClipAttr}>${realmParts.join('')}</g>`,
    `  <g id="layer-provinces"${visibility.provinces === false ? ' display="none"' : ''}${backdropClipAttr}>${provinceParts.join('')}</g>`,
    ...(visibility.settlements&&!skipSurfaceGeography&&!isBathymetryZLayer&&scene.urbanAreas?.length?[urbanAreasSvg(scene,fmt)]:[]),
    `  <g id="layer-water"${visibility.water ? '' : ' display="none"'}${backdropClipAttr}>${waterParts.join('')}</g>`,
    ...(reliefStampsSvg ? [`  ${reliefStampsSvg}`] : []),
    `  <g id="layer-routes"${visibility.routes ? '' : ' display="none"'}>${routeParts.join('')}</g>`,
    `  <g id="layer-settlements"${visibility.settlements ? '' : ' display="none"'}>${settlementParts.join('')}</g>`,
    `  <g id="layer-annotations"${visibility.annotations || options.includeOverlays ? '' : ' display="none"'}>${annotationParts.join('')}</g>`,
    `  <g id="layer-decorations"${showDecorations || showFrame || showTitle || showLegend ? '' : ' display="none"'}>${decorationParts.join('')}</g>`,
    `  <g id="layer-labels"${visibility.labels || decorationTextParts.length > 0 ? '' : ' display="none"'}>${labelParts.join('')}</g>`,
    '</svg>',
  ];

  return lines.join('\n');
}
