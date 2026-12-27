/**
 * World Map Studio — Headless True-Vector Street Layout SVG Builder
 *
 * Extracted from drawStreetLayout.ts so world-map-runtime.mjs never bundles
 * SVG export serialization code (ARCH-01 / runtime slimming).
 * Pure TypeScript, zero DOM / Canvas / React dependencies.
 */

import type {
  RenderedCityLandmark,
  StreetSegment,
  StreetLayoutScene,
  ThemeTokens,
  Vec2,
} from '../schema';
import {
  offsetPolyline,
  sampleRouteAlongArc,
  smoothRoutePolyline,
} from './drawRoutes';
import {
  buildArticulatedLandmarkPlan,
  clampHatchToPoly,
  clampVal,
  computeFarmFurrows,
  computeMedialRidgeFallback,
  computeMoatCausewaySpan,
  computeParkTreeDots,
  computePolygonBounds,
  computePolygonCentroid,
  computeStreetLabelPlacements,
  computeTerraceCliffHachures,
  deriveLandmarkPitchedShades,
  deterministicHash,
  expandRingOutward,
  getBuildingDoorway,
  getBuildingFacets,
  getBuildingJitteredPoly,
  getLod1ThemeBuildingCache,
  getPreparedStreetBuildings,
  getPreparedStreetNetwork,
  getStreetLayoutPalette,
  isUpperTieredCitadel,
  landmarkShadowOffset,
  landmarkSizeOrder,
  normalizeClosedRing,
  resolveEffectiveVoidSemantic,
  resolveInteriorThemePalette,
  normalizeUprightAngleRad,
  resolveBuildingShadowOffset,
  resolveLandmarkCenter,
  resolveLandmarkColors,
  resolveLayoutUnitScale,
  resolveMoatRings,
  resolveMutedAwningColor,
  resolvePhase11SurfacePalette,
  resolveVerticalLinkColor,
  resolveWallDrawSegments,
  resolveWallRoleStyle,
  resolveZoneBlockFill,
  safeColor,
  selectWallBastionPoints,
  type LandmarkVisualStyle,
  type PreparedCasedStreetTier,
  type StreetLayoutPalette,
  type WallCourtyardThemeColors,
} from './drawPatternLayout';
import { hasFlatDeck, deckFill } from './street/streetCacheAndLod';
import {
  computeSemanticCanopyCircles,
  resolveSemanticVoidPolygon,
} from './street/streetBuildingsAndLandmarks';
import { escapeXmlSafe, sanitizeSvgIdSafe } from './renderShared';
import {
  CLASSICAL_SERIF_FONT,
  computeBridgeDimensions,
  computeDockedSailboats,
  computeFarmFurrowControl,
  computeFarmHedgerowDots,
  computeFarmOrchardTrees,
  computeMonumentalBridgeGeometry,
  computePitchedRoofFacets,
  computeQuayMasonryDetails,
  computeSandbarStipples,
  computeTreeCanopyLobes,
  computeWaterRippleSegments,
  derivePitchedRoofColors,
  extractWaterLandShorelines,
  isElevatedMonumentalStreet,
  jitterClosedRing,
  jitterPolyline,
  orientRingForNonZero,
  resolveDistrictLabelTracking,
  resolveStreetWallRings,
  resolveStreetZoomLod,
  resolveWallRingRole,
  solveMegacityLabels,
  type PitchedRoofShadingColors,
} from './streetLayoutGeometry';

function buildMonumentalStreetsSvg(
  streets: readonly StreetSegment[],
  p11: WallCourtyardThemeColors,
  theme: ThemeTokens,
  fmt: (n: number) => string,
  unitScale = 1,
  showLabels = true,
): string {
  const monumental = streets.filter(
    (s) => isElevatedMonumentalStreet(s) && s.points.length >= 2,
  );
  if (monumental.length === 0) return '';

  const streetFamily = escapeXmlAttr(
    theme.id === 'modern-atlas'
      ? theme.typography.sansFamily
      : CLASSICAL_SERIF_FONT,
  );
  const items: string[] = [];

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
    const centerD = linePathSvg(smoothed, fmt);
    const shadowD = linePathSvg(
      smoothed.map((p) => [p[0] + shX, p[1] + shY] as Vec2),
      fmt,
    );
    const leftD = linePathSvg(offsetPolyline(smoothed, parapetOff), fmt);
    const rightD = linePathSvg(offsetPolyline(smoothed, -parapetOff), fmt);

    const pieces: string[] = [];
    const shColor = safeColor(p11.monumentalShadow, 'rgba(46,30,16,0.34)');
    const deckColor = safeColor(p11.monumentalDeck, '#f4ede0');
    const seamColor = safeColor(p11.monumentalDeckSeam, 'rgba(112,86,56,0.28)');
    const parapetColor = safeColor(p11.monumentalParapet, '#5c432b');
    const pierColor = safeColor(p11.monumentalPier, '#d6c8b0');

    // Drop shadow
    pieces.push(
      `<path d="${shadowD}" fill="none" stroke="${shColor}" stroke-opacity="${isElevated ? '0.56' : '0.3'}" stroke-width="${fmt(deckW + Math.max(1.6, 3.2 * unitScale))}" stroke-linecap="butt" stroke-linejoin="round"/>`,
    );
    if (isElevated && geom.totalLength >= deckW * 2.2) {
      for (const side of [-1, 1] as const) {
        const ocx = geom.midpoint[0] + geom.normal[0] * geom.halfWidth * side + shX;
        const ocy = geom.midpoint[1] + geom.normal[1] * geom.halfWidth * side + shY;
        pieces.push(
          `<circle cx="${fmt(ocx)}" cy="${fmt(ocy)}" r="${fmt(geom.overlookRadius)}" fill="${shColor}" fill-opacity="0.52"/>`,
        );
      }
    }

    // Outer parapet casing
    pieces.push(
      `<path d="${centerD}" fill="none" stroke="${parapetColor}" stroke-width="${fmt(deckW + Math.max(1.4, 2.8 * unitScale))}" stroke-linecap="butt" stroke-linejoin="round"/>`,
    );

    // Semicircular mid-span overlook balconies
    if (isElevated && geom.totalLength >= deckW * 2.2) {
      for (const side of [-1, 1] as const) {
        const ocx = geom.midpoint[0] + geom.normal[0] * geom.halfWidth * side;
        const ocy = geom.midpoint[1] + geom.normal[1] * geom.halfWidth * side;
        pieces.push(
          `<circle data-bridge-overlook="true" cx="${fmt(ocx)}" cy="${fmt(ocy)}" r="${fmt(geom.overlookRadius)}" fill="${deckColor}" stroke="${parapetColor}" stroke-width="${fmt(Math.max(0.75, 1.55 * unitScale))}"/>`,
          `<circle cx="${fmt(ocx)}" cy="${fmt(ocy)}" r="${fmt(Math.max(1.2, geom.overlookRadius * 0.72))}" fill="none" stroke="${seamColor}" stroke-width="${fmt(Math.max(0.35, 0.72 * unitScale))}"/>`,
        );
      }
    }

    // Wide marble/platinum stone deck + ceremonial seam + crisp stone balustrades
    pieces.push(
      `<path data-monumental-deck="true" d="${centerD}" fill="none" stroke="${deckColor}" stroke-width="${fmt(deckW)}" stroke-linecap="butt" stroke-linejoin="round"/>`,
      `<path d="${centerD}" fill="none" stroke="${seamColor}" stroke-width="${fmt(Math.max(0.35, 0.8 * unitScale))}" stroke-dasharray="${fmt(Math.max(2.4, 6.2 * unitScale))} ${fmt(Math.max(1.8, 4.4 * unitScale))}"/>`,
      `<path data-monumental-balustrade="true" d="${leftD}${rightD}" fill="none" stroke="${parapetColor}" stroke-width="${fmt(Math.max(0.55, 1.15 * unitScale))}" stroke-linecap="round" stroke-linejoin="round"/>`,
    );

    // Rhythmic stone bridge piers
    if (geom.piers.length > 0) {
      const pierR = Math.max(0.75, Math.min(2.8, deckW * 0.16));
      for (const pier of geom.piers) {
        if (pier.isMidOverlook && isElevated) continue;
        for (const side of [-1, 1] as const) {
          const px = pier.point[0] + pier.normal[0] * parapetOff * side;
          const py = pier.point[1] + pier.normal[1] * parapetOff * side;
          pieces.push(
            `<circle cx="${fmt(px)}" cy="${fmt(py)}" r="${fmt(pierR)}" fill="${pierColor}" stroke="${parapetColor}" stroke-width="${fmt(Math.max(0.32, 0.72 * unitScale))}"/>`,
          );
        }
      }
    }

    // End abutment pylons (stately pale ivory-sandstone)
    if (isElevated) {
      const towerFill = safeColor(p11.monumentalPier, '#ddd0b4');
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
          pieces.push(
            `<rect x="${fmt(px - pylonR)}" y="${fmt(py - pylonR)}" width="${fmt(pylonR * 2)}" height="${fmt(pylonR * 2)}" fill="${towerFill}" stroke="${parapetColor}" stroke-width="${fmt(Math.max(0.4, 0.9 * unitScale))}"/>`,
          );
        }
      }
    }

    // Tangent-aligned monumental street/bridge name
    const cleanName = (seg.name ?? '').trim();
    if (showLabels && cleanName && geom.totalLength >= 24) {
      const angleDeg = (normalizeUprightAngleRad(geom.angleRad) * 180) / Math.PI;
      const fs = Math.max(9.8, Math.min(13.5, deckW * 0.72));
      pieces.push(
        `<text data-monumental-label="true" data-landmark-street="${seg.isLandmarkStreet ? 'true' : 'false'}" transform="translate(${fmt(geom.midpoint[0])},${fmt(geom.midpoint[1])}) rotate(${fmt(angleDeg)})" text-anchor="middle" dominant-baseline="central" font-family="${streetFamily}" font-size="${fmt(fs)}" font-weight="700" fill="${safeColor(p11.monumentalLabelFill, '#2f1e10')}" stroke="${safeColor(p11.monumentalLabelHalo, '#fcf8ee')}" stroke-width="3.6" stroke-linejoin="round" paint-order="stroke">${escapeXmlAttr(cleanName)}</text>`,
      );
    }

    items.push(
      `<g id="street-monumental-${sanitizeSvgId(seg.id)}" data-street-id="${escapeXmlAttr(seg.id)}" data-street-style="${escapeXmlAttr(seg.style ?? 'monumental_bridge')}" data-elevated="${isElevated ? 'true' : 'false'}">${pieces.join('')}</g>`,
    );
  }

  return `<g id="street-monumental-spans">${items.join('')}</g>`;
}


/* -------------------------------------------------------------------------- */
/* 100% Headless True-Vector SVG Builder (`<g id="layer-street-layout">`)     */
/* -------------------------------------------------------------------------- */

function polyPathSvg(ring: readonly Vec2[], fmt: (n: number) => string): string {
  if (ring.length < 3) return '';
  let d = `M${fmt(ring[0][0])},${fmt(ring[0][1])}`;
  for (let i = 1; i < ring.length; i += 1) {
    d += `L${fmt(ring[i][0])},${fmt(ring[i][1])}`;
  }
  return `${d}Z`;
}

function polyPathOffsetSvg(
  ring: readonly Vec2[],
  ox: number,
  oy: number,
  fmt: (n: number) => string,
): string {
  if (ring.length < 3) return '';
  let d = `M${fmt(ring[0][0] + ox)},${fmt(ring[0][1] + oy)}`;
  for (let i = 1; i < ring.length; i += 1) {
    d += `L${fmt(ring[i][0] + ox)},${fmt(ring[i][1] + oy)}`;
  }
  return `${d}Z`;
}

function polyPointsSvg(
  ring: readonly Vec2[],
  fmt: (n: number) => string,
  ox = 0,
  oy = 0,
): string {
  if (ring.length < 3) return '';
  return ring.map((p) => `${fmt(p[0] + ox)},${fmt(p[1] + oy)}`).join(' ');
}

function linePathSvg(pts: readonly Vec2[], fmt: (n: number) => string): string {
  if (pts.length < 2) return '';
  let d = `M${fmt(pts[0][0])},${fmt(pts[0][1])}`;
  for (let i = 1; i < pts.length; i += 1) {
    d += `L${fmt(pts[i][0])},${fmt(pts[i][1])}`;
  }
  return d;
}

function escapeXmlAttr(value: string): string {
  return escapeXmlSafe(value);
}

function sanitizeSvgId(raw: string): string {
  return sanitizeSvgIdSafe(raw);
}

function buildArticulatedLandmarkSvg(
  lm: RenderedCityLandmark,
  colors: LandmarkVisualStyle,
  mainShades: PitchedRoofShadingColors,
  wingShades: PitchedRoofShadingColors,
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
  shX: number,
  shY: number,
  fmt: (n: number) => string,
): string {
  const plan = buildArticulatedLandmarkPlan(lm, colors, palette, theme);
  const isDark = palette.isUnderworld || theme.isDark;
  const bStroke = safeColor(isDark ? colors.accent : palette.buildingStroke, '#5c4530');
  const yStroke = safeColor(palette.landmarkCourtyardStroke, '#7a6247');
  const fineHatch = isDark ? 'rgba(218,198,152,0.22)' : 'rgba(78,56,36,0.22)';
  const shadowFill = safeColor(palette.buildingShadow, 'rgba(64,48,34,0.14)');
  const baseSw = lm.size === 'monumental' ? 1.15 : lm.size === 'large' ? 0.95 : 0.8;
  const out: string[] = [];

  // 1. Subtle recessed stone precinct plinth
  if (plan.plinthPoly && plan.plinthPoly.length >= 3) {
    out.push(
      `<polygon data-landmark-part="plinth" points="${polyPointsSvg(plan.plinthPoly, fmt)}" fill="${safeColor(colors.courtyard, '#eae0c9')}" stroke="${yStroke}" stroke-opacity="0.42" stroke-width="0.6" stroke-linejoin="round"/>`,
    );
  }

  // 2. Open recessed cloister courtyards & muted sage parterre gardens
  for (const g of plan.gardens) {
    if (g.poly.length < 3) continue;
    const gFill = safeColor(
      g.kind === 'garden'
        ? palette.treeCanopyLight
        : g.kind === 'water'
          ? palette.waterFill
          : palette.landmarkCourtyardFill,
      '#e8dec5',
    );
    const gStroke = g.dashed ? safeColor(colors.accent, '#8a6f4b') : yStroke;
    const dashAttr = g.dashed ? ' stroke-dasharray="3 2.4"' : '';
    const tagAttr = g.planTag ? ` data-lm-plan="${escapeXmlAttr(g.planTag)}"` : '';
    out.push(
      `<polygon${tagAttr} points="${polyPointsSvg(g.poly, fmt)}" fill="${gFill}" stroke="${gStroke}" stroke-width="0.68" stroke-linejoin="round"${dashAttr}/>`,
    );
    if (g.crossPaths && g.crossPaths.length > 0) {
      const cpD = g.crossPaths
        .map((p) => `M${fmt(p[0][0])},${fmt(p[0][1])}L${fmt(p[1][0])},${fmt(p[1][1])}`)
        .join('');
      out.push(
        `<path d="${cpD}" fill="none" stroke="${safeColor(palette.landmarkCourtyardFill, '#e8dec5')}" stroke-width="0.6" stroke-linecap="round"/>`,
      );
    }
  }

  // 3. Restrained copperplate market stall awnings
  for (const aw of plan.awnings) {
    out.push(
      `<polygon points="${polyPointsSvg(aw.poly, fmt)}" fill="${safeColor(aw.fill, '#c79a7c')}" stroke="${bStroke}" stroke-width="0.5" stroke-linejoin="round"/>`,
      `<polygon points="${polyPointsSvg(aw.stripePoly, fmt)}" fill="#fffaf0" fill-opacity="0.76"/>`,
    );
  }

  // 4. Articulated 2.5D pitched-roof architectural wing volumes (strictly L >= 0.35 on light themes!)
  const domeShades = deriveLandmarkPitchedShades(
    isDark ? '#5a5364' : '#d8cab0',
    theme.id,
    palette.isUnderworld,
  );
  for (const vol of plan.volumes) {
    if (vol.poly.length < 3) continue;
    const shades =
      vol.tone === 'main' ? mainShades : vol.tone === 'dome' ? domeShades : wingShades;
    const facets = computePitchedRoofFacets(vol.poly, vol.ridgeAngle);
    const vSh = vol.isPrimary ? 0.85 : 0.68;
    const partAttr = vol.isPrimary ? ' data-landmark-part="footprint"' : ' data-landmark-part="wing"';
    const tagAttr = vol.planTag ? ` data-lm-plan="${escapeXmlAttr(vol.planTag)}"` : '';
    const sw = fmt(vol.isPrimary ? baseSw : baseSw * 0.85);

    out.push(
      `<polygon data-landmark-shadow="true" points="${polyPointsSvg(vol.poly, fmt, shX * vSh, shY * vSh)}" fill="${shadowFill}"/>`,
      `<polygon${partAttr}${tagAttr} points="${polyPointsSvg(vol.poly, fmt)}" fill="${safeColor(shades.lit, '#baa184')}" stroke="${bStroke}" stroke-width="${sw}" stroke-linejoin="round"/>`,
    );
    if (!vol.isOctagon && facets.shadedPoly && facets.shadedPoly.length >= 3) {
      out.push(
        `<polygon points="${polyPointsSvg(facets.shadedPoly, fmt)}" fill="${safeColor(shades.shaded, '#a68d70')}"/>`,
      );
    }
    if (!vol.isOctagon && facets.ridge && facets.shadedPoly) {
      const r0 = facets.ridge[0];
      const r1 = facets.ridge[1];
      const rdx = r1[0] - r0[0];
      const rdy = r1[1] - r0[1];
      const rLen = Math.hypot(rdx, rdy);
      if (rLen > 3.0) {
        const steps = Math.min(7, Math.max(2, Math.floor(rLen / 3.8)));
        const nx = -rdy / rLen;
        const ny = rdx / rLen;
        const seSign = nx + ny >= 0 ? 1 : -1;
        const maxHatch = Math.min(3.4, rLen * 0.24);
        let hD = '';
        for (let s = 1; s < steps; s += 1) {
          const t = s / steps;
          const hx = r0[0] + rdx * t;
          const hy = r0[1] + rdy * t;
          const hLen = clampHatchToPoly(hx, hy, nx * seSign, ny * seSign, maxHatch, vol.poly);
          if (hLen <= 0.15) continue;
          hD += `M${fmt(hx)},${fmt(hy)}L${fmt(hx + nx * seSign * hLen)},${fmt(hy + ny * seSign * hLen)}`;
        }
        if (hD) {
          out.push(`<path d="${hD}" fill="none" stroke="${fineHatch}" stroke-width="0.42" stroke-linecap="round"/>`);
        }
      }
    }
    if (!vol.isOctagon && facets.hipLines && facets.hipLines.length > 0) {
      const hipD = facets.hipLines
        .map((h) => `M${fmt(h[0][0])},${fmt(h[0][1])}L${fmt(h[1][0])},${fmt(h[1][1])}`)
        .join('');
      out.push(`<path d="${hipD}" fill="none" stroke="${fineHatch}" stroke-width="0.48" stroke-linecap="round"/>`);
    }
    if (!vol.isOctagon && facets.ridge) {
      out.push(
        `<line x1="${fmt(facets.ridge[0][0])}" y1="${fmt(facets.ridge[0][1])}" x2="${fmt(facets.ridge[1][0])}" y2="${fmt(facets.ridge[1][1])}" stroke="${safeColor(shades.crest, 'rgba(248,236,206,0.52)')}" stroke-width="0.85" stroke-linecap="round"/>`,
      );
    }
    if (vol.ribs && vol.ribs.length > 0) {
      const rD = vol.ribs
        .map((r) => `M${fmt(r[0][0])},${fmt(r[0][1])}L${fmt(r[1][0])},${fmt(r[1][1])}`)
        .join('');
      out.push(`<path d="${rD}" fill="none" stroke="${bStroke}" stroke-opacity="0.65" stroke-width="0.48" stroke-linecap="round"/>`);
    }
  }

  // 5. Engraved architectural accent lines
  for (const ln of plan.lines) {
    const opAttr = ln.opacity !== undefined && ln.opacity < 1 ? ` stroke-opacity="${fmt(ln.opacity)}"` : '';
    out.push(
      `<line x1="${fmt(ln.a[0])}" y1="${fmt(ln.a[1])}" x2="${fmt(ln.b[0])}" y2="${fmt(ln.b[1])}" stroke="${safeColor(ln.color, bStroke)}"${opAttr} stroke-width="${fmt(ln.weight)}" stroke-linecap="round"/>`,
    );
  }

  // 6. Ribbed cupolas, crossing spires, corner turrets, colonnade capitals & fountains
  for (const c of plan.circles) {
    const cFill = safeColor(c.fill, '#ddd0b4');
    const cStroke = safeColor(c.stroke, bStroke);
    out.push(
      `<circle cx="${fmt(c.pos[0])}" cy="${fmt(c.pos[1])}" r="${fmt(c.r)}" fill="${cFill}" stroke="${cStroke}" stroke-width="${fmt(c.strokeWeight)}"/>`,
    );
    if (c.ribs && c.ribs > 0) {
      let rD = '';
      for (let rib = 0; rib < c.ribs; rib += 1) {
        const th = (rib * Math.PI) / c.ribs;
        rD += `M${fmt(c.pos[0] + Math.cos(th) * c.r)},${fmt(c.pos[1] + Math.sin(th) * c.r)}L${fmt(c.pos[0] - Math.cos(th) * c.r)},${fmt(c.pos[1] - Math.sin(th) * c.r)}`;
      }
      out.push(`<path d="${rD}" fill="none" stroke="${cStroke}" stroke-width="0.44"/>`);
    }
    if (c.innerRingFill) {
      out.push(
        `<circle cx="${fmt(c.pos[0])}" cy="${fmt(c.pos[1])}" r="${fmt(Math.max(0.6, c.r * 0.42))}" fill="${safeColor(c.innerRingFill, '#ebe1ca')}" stroke="${cStroke}" stroke-width="${fmt(c.strokeWeight * 0.8)}"/>`,
      );
    }
    if (c.cross) {
      const cr = Math.max(0.8, c.r * 0.56);
      out.push(
        `<path d="M${fmt(c.pos[0] - cr)},${fmt(c.pos[1])}L${fmt(c.pos[0] + cr)},${fmt(c.pos[1])}M${fmt(c.pos[0])},${fmt(c.pos[1] - cr)}L${fmt(c.pos[0])},${fmt(c.pos[1] + cr)}" fill="none" stroke="${cStroke}" stroke-width="0.78" stroke-linecap="round"/>`,
      );
    }
  }

  return out.join('');
}

export interface BuildStreetLayoutSvgOptions {
  landmarkNameOverrides?: ReadonlyMap<string, string>;
  sceneWidth?: number;
  sceneHeight?: number;
  /** Optional zoom level (`1.0` default macro overview; `>= 1.25` LOD 2; `>= 3.20` LOD 3). */
  lodZoom?: number;
  /** When false, suppresses district, landmark, vertical-link, and street-name text labels (REND-13). */
  showLabels?: boolean;
}

/**
 * Builds the pure-vector SVG inner content for `<g id="layer-street-layout">`.
 * Emits tiered terrace cliffs, organic farms, gate suburbs, moats (`nonzero`), water +
 * sailboats, urban blocks, multi-hierarchy streets, bridges, 2.5D two-facet pitched-roof
 * buildings, market stalls, layered trees, multi-ring fortifications (`walls`), 16-category
 * composite landmarks (`<polygon>` + 2.5D roof shading + micro-badges + leader lines +
 * zero-overlap `<text>`), district labels, vertical connectivity facilities, and upright
 * tangent-rotated street names `<text>`.
 * Strictly zero `<image>`, zero `<script>`, zero `on*=`, always `nonzero` fill rule.
 */
export interface StreetLayoutSvgParts {
  geometrySvg: string;
  labelsSvg: string;
}

export function buildStreetLayoutSvgParts(
  layout: StreetLayoutScene,
  theme: ThemeTokens,
  fmt: (n: number) => string,
  options: BuildStreetLayoutSvgOptions = {},
): StreetLayoutSvgParts {
  const palette = getStreetLayoutPalette(theme, layout);
  const unitScale = resolveLayoutUnitScale(layout);

  // Route C: Architectural interior floorplan SVG export parity (all 4 themes)
  if (layout.interiorPlan) {
    const plan = layout.interiorPlan;
    const pal = resolveInteriorThemePalette(theme);
    const geomItems: string[] = [];
    const labelItems: string[] = [];

    if (plan.envelope && plan.envelope.length >= 3) {
      geomItems.push(
        `<path d="${polyPathOffsetSvg(plan.envelope, 6, 8, fmt)}" fill="${theme.isDark ? 'rgba(0,0,0,0.45)' : 'rgba(42,30,18,0.16)'}"/>`,
        `<path d="${polyPathSvg(plan.envelope, fmt)}" fill="${safeColor(pal.floors.stone, '#e4d8c1')}"/>`,
      );
    }
    for (const rm of plan.rooms) {
      if (!rm.polygon || rm.polygon.length < 3) continue;
      geomItems.push(
        `<path data-room-kind="${escapeXmlAttr(rm.kind)}" d="${polyPathSvg(rm.polygon, fmt)}" fill="${safeColor(pal.floors[rm.floorMaterial], '#e4d8c1')}"/>`,
      );
      if (rm.name) {
        const [lx, ly] = rm.labelPosition ?? computePolygonCentroid(rm.polygon);
        const fontFamily = theme.id === 'modern-atlas' ? theme.typography.sansFamily : theme.typography.serifFamily;
        labelItems.push(
          `<text x="${fmt(lx)}" y="${fmt(ly)}" text-anchor="middle" dominant-baseline="central" font-family="${escapeXmlAttr(fontFamily)}" font-size="11" font-weight="700" fill="${safeColor(pal.labelFill, '#2a1d12')}" stroke="${safeColor(pal.labelHalo, '#f6efe0')}" stroke-width="2.6" paint-order="stroke">${escapeXmlAttr(rm.name)}</text>`,
        );
      }
    }
    for (const st of plan.stairs) {
      if (!st.polygon || st.polygon.length < 3) continue;
      geomItems.push(
        `<path data-interior-stair="true" d="${polyPathSvg(st.polygon, fmt)}" fill="${safeColor(pal.floors.marble, '#f3ebd8')}" stroke="${safeColor(pal.stairStroke, '#543e2a')}" stroke-width="1"/>`,
      );
    }
    for (const fn of plan.furniture) {
      const deg = (fn.angle * 180) / Math.PI;
      const hw = Math.max(2, fn.width * 0.5);
      const hh = Math.max(2, fn.height * 0.5);
      const fill = fn.kind === 'carpet_runner' ? pal.floors.carpet : fn.kind === 'fountain' ? theme.water.lakeFill : pal.furnitureFill;
      const shape =
        fn.kind === 'round_table' || fn.kind === 'fountain' || fn.kind === 'cauldron' || fn.kind === 'barrel' || fn.kind === 'pillar' || fn.kind === 'statue'
          ? `<circle cx="0" cy="0" r="${fmt(Math.max(hw, hh))}" fill="${safeColor(fill, '#dcc7a6')}" stroke="${safeColor(pal.furnitureStroke, '#5c432c')}" stroke-width="0.9"/>`
          : `<rect x="${fmt(-hw)}" y="${fmt(-hh)}" width="${fmt(hw * 2)}" height="${fmt(hh * 2)}" fill="${safeColor(fill, '#dcc7a6')}" stroke="${safeColor(pal.furnitureStroke, '#5c432c')}" stroke-width="0.9"/>`;
      geomItems.push(`<g transform="translate(${fmt(fn.position[0])},${fmt(fn.position[1])}) rotate(${fmt(deg)})">${shape}</g>`);
    }
    for (const wl of plan.walls) {
      const t = Math.max(2, wl.thickness);
      geomItems.push(
        `<line x1="${fmt(wl.from[0])}" y1="${fmt(wl.from[1])}" x2="${fmt(wl.to[0])}" y2="${fmt(wl.to[1])}" stroke="${safeColor(pal.wallBorder, '#2c1e12')}" stroke-width="${fmt(t + 1.2)}" stroke-linecap="square"/>`,
        `<line x1="${fmt(wl.from[0])}" y1="${fmt(wl.from[1])}" x2="${fmt(wl.to[0])}" y2="${fmt(wl.to[1])}" stroke="${safeColor(pal.wallPoche, '#4a3726')}" stroke-width="${fmt(t)}" stroke-linecap="square"/>`,
      );
    }
    for (const p of plan.pillars) {
      geomItems.push(
        `<circle cx="${fmt(p.position[0])}" cy="${fmt(p.position[1])}" r="${fmt(Math.max(2, p.radius))}" fill="${safeColor(pal.wallPoche, '#4a3726')}" stroke="${safeColor(pal.wallBorder, '#2c1e12')}" stroke-width="1"/>`,
      );
    }
    for (const op of plan.openings) {
      const deg = (op.angle * 180) / Math.PI;
      const hw = Math.max(3, op.width * 0.5);
      const ht = Math.max(2, (op.wallThickness ?? plan.wallThickness) * 0.5 + 1.2);
      const swing = op.swingSign ?? 1;
      const detail =
        op.kind === 'window'
          ? `<rect x="${fmt(-hw)}" y="${fmt(-ht * 0.45)}" width="${fmt(hw * 2)}" height="${fmt(ht * 0.9)}" fill="none" stroke="${safeColor(pal.glassStroke, '#4a7a8c')}" stroke-width="1.2"/>`
          : op.kind === 'door' || op.kind === 'double_door'
            ? `<line x1="${fmt(-hw)}" y1="0" x2="${fmt(-hw)}" y2="${fmt((op.kind === 'double_door' ? hw : hw * 2) * swing)}" stroke="${safeColor(pal.openingStroke, '#8c4a27')}" stroke-width="1.1"/>`
            : '';
      geomItems.push(
        `<g data-opening-kind="${escapeXmlAttr(op.kind)}" transform="translate(${fmt(op.position[0])},${fmt(op.position[1])}) rotate(${fmt(deg)})">` +
          `<rect x="${fmt(-hw)}" y="${fmt(-ht)}" width="${fmt(hw * 2)}" height="${fmt(ht * 2)}" fill="${safeColor(pal.openingBg, '#f6efe0')}"/>` +
          `${detail}</g>`,
      );
    }
    return {
      geometrySvg: `<g id="street-interior-floorplan" data-category="${escapeXmlAttr(plan.category)}">${geomItems.join('')}</g>`,
      labelsSvg: labelItems.length > 0 ? `<g id="street-interior-labels">${labelItems.join('')}</g>` : '',
    };
  }
  const lod = resolveStreetZoomLod(options.lodZoom ?? 1);
  const parts: string[] = [];
  const wallRings = resolveStreetWallRings(layout);
  const suburbZones = layout.suburbZones ?? [];
  const hasExplicitTrees = Array.isArray(layout.trees) && layout.trees.length > 0;
  const p11 = resolvePhase11SurfacePalette(theme, palette.isUnderworld);

  // 0. Underworld Subterranean Cavern OR Stepped Citadel Terrace Cliff Escarpment (`tierMeta`)
  if (palette.isUnderworld && layout.tierMeta) {
    const uwItems: string[] = [];
    if (
      layout.tierMeta.terraceOuterRing &&
      layout.tierMeta.terraceOuterRing.length >= 3
    ) {
      const cavernD = polyPathSvg(
        normalizeClosedRing(layout.tierMeta.terraceOuterRing),
        fmt,
      );
      if (cavernD) {
        uwItems.push(
          `<path id="street-cavern-chamber" d="${cavernD}" fill="${safeColor(palette.ground, '#1b1722')}" stroke="${safeColor(palette.terraceRimHighlight, '#f5c27a')}" stroke-opacity="0.35" stroke-width="2.2" stroke-linejoin="round"/>`,
        );
      }
    }
    for (const lm of layout.landmarks ?? []) {
      const [lx, ly] = resolveLandmarkCenter(lm);
      const glowR = lm.size === 'monumental' ? 62 : 42;
      uwItems.push(
        `<circle cx="${fmt(lx)}" cy="${fmt(ly)}" r="${fmt(glowR)}" fill="${safeColor(palette.torchGlow, 'rgba(251,176,64,0.2)')}"/>`,
      );
    }
    parts.push(
      `<g id="street-underworld" data-tier-id="${escapeXmlAttr(layout.tierMeta.layerId)}" data-tier-z="${layout.tierMeta.zIndex}">${uwItems.join('')}</g>`,
    );
  } else if (isUpperTieredCitadel(layout) && layout.tierMeta?.terraceOuterRing) {
    const tm = layout.tierMeta;
    const terraceRing = normalizeClosedRing(tm.terraceOuterRing ?? []);
    const terraceItems: string[] = [];

    if (tm.lowerTierShadowRing && tm.lowerTierShadowRing.length >= 3) {
      const lowerD = polyPathSvg(normalizeClosedRing(tm.lowerTierShadowRing), fmt);
      if (lowerD) {
        terraceItems.push(
          `<path id="street-lower-tier-shadow" d="${lowerD}" fill="${safeColor(palette.terraceLowerShadowFill, 'rgba(122,102,72,0.2)')}" stroke="${safeColor(palette.terraceLowerShadowStroke, 'rgba(98,76,48,0.38)')}" stroke-width="1.8" stroke-dasharray="8 6" stroke-linejoin="round"/>`,
        );
      }
    }

    if (terraceRing.length >= 3) {
      const cliffWidth = clampVal(11 + Math.max(0, tm.zIndex) * 2.5, 11, 18);
      const cliffToeRing = expandRingOutward(terraceRing, cliffWidth);
      const cliffShadowColor = safeColor(palette.terraceCliffShadow, 'rgba(56,38,18,0.34)');
      terraceItems.push(
        `<path d="${polyPathOffsetSvg(cliffToeRing, 14, 17, fmt)}" fill="${cliffShadowColor}" fill-opacity="0.18"/>`,
        `<path d="${polyPathOffsetSvg(cliffToeRing, 7, 9, fmt)}" fill="${cliffShadowColor}" fill-opacity="0.28"/>`,
      );

      const toeD = polyPathSvg(cliffToeRing, fmt);
      terraceItems.push(
        `<path id="street-terrace-plinth" d="${toeD}" fill="${safeColor(palette.terraceSlopeFill, '#cbbba0')}" stroke="${safeColor(palette.terraceRimShadow, '#543c24')}" stroke-width="1.35" stroke-linejoin="round"/>`,
      );

      const hachures = computeTerraceCliffHachures(terraceRing, cliffToeRing, 15);
      if (hachures.length > 0) {
        let hachD = '';
        for (let i = 0; i < hachures.length; i += 1) {
          hachD += `M${fmt(hachures[i].p0[0])},${fmt(hachures[i].p0[1])}L${fmt(hachures[i].p1[0])},${fmt(hachures[i].p1[1])}`;
        }
        terraceItems.push(
          `<path d="${hachD}" fill="none" stroke="${safeColor(palette.terraceSlopeHachure, 'rgba(84,60,34,0.42)')}" stroke-width="1.2" stroke-linecap="round"/>`,
        );
      }

      const terraceD = polyPathSvg(terraceRing, fmt);
      terraceItems.push(
        `<path id="street-terrace-surface" d="${terraceD}" fill="${safeColor(palette.ground, '#efe5cc')}" stroke="${safeColor(palette.terraceRimShadow, '#543c24')}" stroke-width="2.8" stroke-linejoin="round"/>`,
        `<path d="${terraceD}" fill="none" stroke="${safeColor(palette.terraceRimHighlight, '#fbf4e3')}" stroke-opacity="0.72" stroke-width="1.2" stroke-linejoin="round"/>`,
      );
    }

    if (terraceItems.length > 0) {
      parts.push(
        `<g id="street-terrace" data-tier-id="${escapeXmlAttr(tm.layerId)}" data-tier-z="${tm.zIndex}">${terraceItems.join('')}</g>`,
      );
    }
  }

  // 0b. Subtle city micro-terrain contour lines drawn underneath farm parcels, blocks & roads
  if (layout.microContours && layout.microContours.length > 0) {
    const strokeScale = Math.max(0.55, unitScale);
    const minorW = fmt(Math.max(0.32, 0.72 * strokeScale));
    const indexW = fmt(Math.max(0.52, 1.12 * strokeScale));
    let minorD = '';
    let indexD = '';
    for (let i = 0; i < layout.microContours.length; i += 1) {
      const lvl = layout.microContours[i];
      if (!lvl || !Array.isArray(lvl.polylines)) continue;
      for (let p = 0; p < lvl.polylines.length; p += 1) {
        const d = linePathSvg(lvl.polylines[p], fmt);
        if (!d) continue;
        if (lvl.isIndex) indexD += d;
        else minorD += d;
      }
    }
    const mcItems: string[] = [];
    if (minorD) {
      mcItems.push(
        `<path data-micro-contour="minor" d="${minorD}" fill="none" stroke="${safeColor(palette.microContourMinor, 'rgba(134,106,70,0.22)')}" stroke-width="${minorW}" stroke-linecap="round" stroke-linejoin="round"/>`,
      );
    }
    if (indexD) {
      mcItems.push(
        `<path data-micro-contour="index" d="${indexD}" fill="none" stroke="${safeColor(palette.microContourIndex, 'rgba(112,84,50,0.34)')}" stroke-width="${indexW}" stroke-linecap="round" stroke-linejoin="round"/>`,
      );
    }
    if (mcItems.length > 0) {
      parts.push(`<g id="street-micro-contours">${mcItems.join('')}</g>`);
    }
  }

  // 1. Organic watercolor farms (`kind === 'farm'`) with delicate boundary-aligned furrows
  const farmBlocks = layout.blocks.filter((b) => b.kind === 'farm');
  if (farmBlocks.length > 0) {
    const farmItems: string[] = [];
    const farmBorderW = fmt(Math.max(0.5, 0.78 * unitScale));
    const farmFurrowW = fmt(Math.max(0.42, 0.65 * unitScale));
    const farmAmp = clampVal(0.45 * unitScale, 0.18, 0.55);
    for (let i = 0; i < farmBlocks.length; i += 1) {
      const blk = farmBlocks[i];
      const farmRing = jitterClosedRing(blk.polygon, `farm_${blk.id}`, farmAmp, 22);
      const polyD = polyPathSvg(farmRing, fmt);
      if (!polyD) continue;
      const fill = safeColor(
        palette.farmFills[deterministicHash(blk.id) % palette.farmFills.length],
        '#dfd4b3',
      );
      farmItems.push(
        `<path d="${polyD}" fill="none" stroke="${fill}" stroke-opacity="0.1" stroke-width="${fmt(Math.max(6, 18 * unitScale))}" stroke-linejoin="round"/>`,
        `<path d="${polyD}" fill="none" stroke="${fill}" stroke-opacity="0.16" stroke-width="${fmt(Math.max(3, 9 * unitScale))}" stroke-linejoin="round"/>`,
        `<path d="${polyD}" fill="${fill}" stroke="none"/>`,
        `<path d="${polyD}" fill="none" stroke="${safeColor(palette.treeCanopyDark, '#5b7042')}" stroke-opacity="0.28" stroke-width="${fmt(Math.max(1.0, 1.8 * unitScale))}" stroke-linejoin="round"/>`,
        `<path d="${polyD}" fill="none" stroke="${safeColor(palette.farmBorder, 'rgba(92,74,48,0.38)')}" stroke-width="${farmBorderW}" stroke-linejoin="round"/>`,
      );
      const furrows = computeFarmFurrows(blk.polygon, Math.max(6.2, 8.8 * Math.max(0.7, unitScale)));
      if (furrows.length > 0) {
        let fD = '';
        for (let f = 0; f < furrows.length; f += 1) {
          const [p0, p1] = furrows[f];
          const ctrl = computeFarmFurrowControl(p0, p1, i, f, unitScale);
          fD += `M${fmt(p0[0])},${fmt(p0[1])}Q${fmt(ctrl[0])},${fmt(ctrl[1])} ${fmt(p1[0])},${fmt(p1[1])}`;
        }
        farmItems.push(
          `<path d="${fD}" fill="none" stroke="${safeColor(palette.farmFurrow, 'rgba(96,78,50,0.24)')}" stroke-width="${farmFurrowW}" stroke-linecap="round"/>`,
        );
      }
      const orchardTrees = computeFarmOrchardTrees(blk.polygon, blk.id, unitScale);
      if (orchardTrees.length > 0) {
        const tMid = safeColor(palette.treeCanopyMid, 'rgba(134,152,114,0.72)');
        const tLight = safeColor(palette.treeCanopyLight, 'rgba(166,180,142,0.62)');
        const tStroke = safeColor(palette.treeStroke, 'rgba(78,94,64,0.4)');
        const shColor = safeColor(palette.treeShadow, 'rgba(64,50,34,0.16)');
        for (const ot of orchardTrees) {
          farmItems.push(
            `<circle cx="${fmt(ot.pos[0] + ot.r * 0.34)}" cy="${fmt(ot.pos[1] + ot.r * 0.38)}" r="${fmt(ot.r * 0.92)}" fill="${shColor}"/>` +
              `<circle cx="${fmt(ot.pos[0])}" cy="${fmt(ot.pos[1])}" r="${fmt(ot.r * 1.06)}" fill="${tMid}" stroke="${tStroke}" stroke-opacity="0.28" stroke-width="${fmt(Math.max(0.18, 0.38 * unitScale))}"/>` +
              `<circle cx="${fmt(ot.pos[0] - ot.r * 0.24)}" cy="${fmt(ot.pos[1] - ot.r * 0.24)}" r="${fmt(ot.r * 0.5)}" fill="${tLight}"/>`,
          );
        }
      }
      const hedges = computeFarmHedgerowDots(blk.polygon, blk.id, unitScale);
      if (hedges.length > 0) {
        const hFill = safeColor(palette.treeCanopyDark, 'rgba(110,128,92,0.56)');
        const dots = hedges
          .map((hd) => `<circle cx="${fmt(hd.pos[0])}" cy="${fmt(hd.pos[1])}" r="${fmt(hd.r)}"/>`)
          .join('');
        farmItems.push(`<g fill="${hFill}" fill-opacity="0.44">${dots}</g>`);
      }
    }
    if (farmItems.length > 0) {
      parts.push(`<g id="street-farms">${farmItems.join('')}</g>`);
    }
  }

  // 1b. Gate suburbs (`suburbZones`) ground pads outside outer wall
  if (suburbZones.length > 0) {
    const subItems: string[] = [];
    const subFill = safeColor(palette.suburbFill, 'rgba(232,221,194,0.84)');
    const subStroke = safeColor(palette.suburbStroke, 'rgba(118,92,58,0.32)');
    for (let i = 0; i < suburbZones.length; i += 1) {
      const subD = polyPathSvg(suburbZones[i].polygon, fmt);
      if (!subD) continue;
      subItems.push(
        `<path id="street-suburb-${sanitizeSvgId(suburbZones[i].id)}" d="${subD}" fill="${subFill}" stroke="${subStroke}" stroke-width="0.85" stroke-linejoin="round"/>`,
      );
    }
    if (subItems.length > 0) {
      parts.push(`<g id="street-suburbs">${subItems.join('')}</g>`);
    }
  }

  // 2. Urban functional district blocks — emitted BEFORE moats & waterFeatures
  //    so through-rivers, moats, and split river-island canals flow continuously without opaque block clipping.
  const urbanBlocks = layout.blocks.filter((b) => b.kind !== 'farm');
  if (urbanBlocks.length > 0) {
    const blockItems: string[] = [];
    for (let i = 0; i < urbanBlocks.length; i += 1) {
      const blk = urbanBlocks[i];
      const polyD = polyPathSvg(blk.polygon, fmt);
      if (!polyD) continue;
      const fill = safeColor(resolveZoneBlockFill(blk, palette, theme), '#e6d9be');
      const zoneAttr = blk.zoneArchetype ? ` data-zone-archetype="${escapeXmlAttr(blk.zoneArchetype)}"` : '';
      const blkStrokeAttr =
        !lod.isMacroOverview || theme.id === 'tracing-overlay' || blk.kind === 'plaza' || blk.kind === 'park'
          ? ` stroke="${safeColor(palette.blockStroke, 'rgba(112,88,58,0.18)')}" stroke-width="${fmt(Math.max(0.2, 0.55 * unitScale))}"`
          : ' stroke="none"';
      blockItems.push(
        `<path id="street-block-${sanitizeSvgId(blk.id)}" data-block-kind="${escapeXmlAttr(blk.kind)}"${zoneAttr} d="${polyD}" fill="${fill}"${blkStrokeAttr} stroke-linejoin="round"/>`,
      );
      const voidSem = resolveEffectiveVoidSemantic(blk, layout);
      if (voidSem) {
        const voidPoly = resolveSemanticVoidPolygon(blk, voidSem);
        const voidPolyD = voidPoly ? (voidPoly === blk.polygon ? polyD : polyPathSvg(voidPoly, fmt)) : '';
        if (voidPoly && voidPolyD) {
          const isDarkSem = palette.isUnderworld || theme.isDark;
          const isTracingSem = theme.id === 'tracing-overlay' && !isDarkSem;
          const [vMinX, vMinY, vMaxX, vMaxY] = computePolygonBounds(voidPoly);
          const [vcx, vcy] = computePolygonCentroid(voidPoly);
          const vW = Math.max(4, vMaxX - vMinX);
          const vH = Math.max(4, vMaxY - vMinY);
          const vMinSpan = Math.min(vW, vH);
          const semBg =
            voidSem === 'pine_forest_core'
              ? (isTracingSem ? '#dbe6da' : isDarkSem ? '#152014' : '#34482f')
              : voidSem === 'bosquets'
                ? (isTracingSem ? '#e2ece1' : isDarkSem ? '#172b20' : '#4a6b48')
                : voidSem === 'lightwell'
                  ? (isTracingSem ? '#e5e7eb' : isDarkSem ? '#1e2430' : '#d2c7b4')
                  : voidSem === 'gravel_forecourt'
                    ? (isTracingSem ? '#f1f5f9' : isDarkSem ? '#2d3540' : '#ebe4d6')
                    : voidSem === 'mikrorayon_park' || voidSem === 'athletic_field'
                      ? (isTracingSem ? '#e5f0e3' : isDarkSem ? '#1c3326' : '#8fb37d')
                      : voidSem === 'central_park' || voidSem === 'cellular_square'
                        ? (isTracingSem ? '#e5f0e2' : isDarkSem ? '#1d3625' : '#9ab87e')
                        : (isTracingSem ? '#eef4ec' : isDarkSem ? '#1e3326' : voidSem === 'binnentuinen' ? '#c2d8a8' : '#ccd8b4');
          const semOpacity =
            voidSem === 'lightwell'
              ? ` fill-opacity="${isTracingSem ? '0.5' : isDarkSem ? '0.72' : '0.78'}"`
              : '';
          const semStroke =
            voidSem === 'lightwell'
              ? ` stroke="${isTracingSem ? 'rgba(148,163,184,0.35)' : isDarkSem ? 'rgba(0,0,0,0.34)' : 'rgba(92,74,52,0.28)'}" stroke-width="${fmt(Math.max(0.6, 1.4 * unitScale))}"`
              : '';
          blockItems.push(
            `<path data-void-semantic="${escapeXmlAttr(voidSem)}" d="${voidPolyD}" fill="${safeColor(semBg, '#ccd8b4')}"${semOpacity}${semStroke}/>`,
          );

          const emitClippedCanopySvg = (
            count: number,
            baseR: number,
            darkCol: string,
            midCol: string,
            lightCol: string,
            perimeterBias = false,
          ): void => {
            const pts = computeSemanticCanopyCircles(
              blk.id,
              vMinX,
              vMinY,
              vW,
              vH,
              count,
              baseR,
              perimeterBias,
            );
            if (pts.length === 0) return;
            const clipId = `clip-void-${sanitizeSvgId(blk.id)}`;
            let darkD = '';
            let midD = '';
            let lightD = '';
            for (let pi = 0; pi < pts.length; pi += 1) {
              const p = pts[pi];
              const dr = p.r * 1.12;
              const dx = p.x + 0.9;
              const dy = p.y + 1.0;
              darkD += `M${fmt(dx - dr)},${fmt(dy)}a${fmt(dr)},${fmt(dr)} 0 1,0 ${fmt(dr * 2)},0a${fmt(dr)},${fmt(dr)} 0 1,0 ${fmt(-dr * 2)},0Z`;
              midD += `M${fmt(p.x - p.r)},${fmt(p.y)}a${fmt(p.r)},${fmt(p.r)} 0 1,0 ${fmt(p.r * 2)},0a${fmt(p.r)},${fmt(p.r)} 0 1,0 ${fmt(-p.r * 2)},0Z`;
              const lr = p.r * 0.56;
              const lx = p.x - p.r * 0.2;
              const ly = p.y - p.r * 0.2;
              lightD += `M${fmt(lx - lr)},${fmt(ly)}a${fmt(lr)},${fmt(lr)} 0 1,0 ${fmt(lr * 2)},0a${fmt(lr)},${fmt(lr)} 0 1,0 ${fmt(-lr * 2)},0Z`;
            }
            blockItems.push(
              `<clipPath id="${clipId}"><path d="${voidPolyD}"/></clipPath>` +
                `<g clip-path="url(#${clipId})">` +
                `<path d="${darkD}" fill="${safeColor(darkCol, '#283924')}"/>` +
                `<path d="${midD}" fill="${safeColor(midCol, '#34482f')}"/>` +
                `<path d="${lightD}" fill="${safeColor(lightCol, '#43593b')}" fill-opacity="0.58"/>` +
                `</g>`,
            );
          };

          if (voidSem === 'athletic_field') {
            blockItems.push(
              `<ellipse cx="${fmt(vcx)}" cy="${fmt(vcy)}" rx="${fmt(Math.max(6, vW * 0.36))}" ry="${fmt(Math.max(4, vH * 0.32))}" fill="#b85c4a"/>`,
              `<ellipse cx="${fmt(vcx)}" cy="${fmt(vcy)}" rx="${fmt(Math.max(4, vW * 0.26))}" ry="${fmt(Math.max(3, vH * 0.22))}" fill="#639b57"/>`,
            );
          } else if (voidSem === 'bosquets') {
            blockItems.push(
              `<circle cx="${fmt(vcx)}" cy="${fmt(vcy)}" r="${fmt(Math.max(3.5, vMinSpan * 0.16))}" fill="${safeColor(palette.waterFill, '#7a9ca3')}" stroke="${isDarkSem ? '#94a3b8' : '#e5dbc4'}" stroke-width="${fmt(Math.max(1.0, 2.2 * unitScale))}"/>`,
            );
          } else if (voidSem === 'mikrorayon_park') {
            // Sunlit lawn + clustered perimeter conifer dots (NO per-block blue fountain pond!)
            if (blk.intentionalMacroVoid || blk.kind === 'park' || vW * vH >= 900) {
              const count = Math.min(110, Math.max(10, Math.floor((vW * vH) / 260)));
              emitClippedCanopySvg(
                count,
                Math.max(1.8, Math.min(6.4, vMinSpan * 0.095)),
                isDarkSem ? '#14261b' : '#4a6b42',
                isDarkSem ? '#254a32' : '#658c56',
                isDarkSem ? '#3a6e4b' : '#8fb37d',
                true,
              );
            }
          } else if (voidSem === 'pine_forest_core') {
            // Deep dark olive overlapping pine canopy sea (65-75% coverage)
            const count = Math.min(480, Math.max(28, Math.floor((vW * vH) / 56)));
            const pineR = Math.max(2.8, Math.min(12.5, Math.sqrt((vW * vH) / count) * 0.62));
            emitClippedCanopySvg(
              count,
              pineR,
              isTracingSem ? '#b5cbb3' : '#283924',
              isTracingSem ? '#cbd9ca' : '#34482f',
              isTracingSem ? '#dfe9de' : '#43593b',
            );
          } else if (voidSem === 'central_park') {
            // Lush deciduous canopy sea (55-68% coverage; NO duplicate fake blue ellipse lake!)
            const count = Math.min(420, Math.max(24, Math.floor((vW * vH) / 68)));
            const parkR = Math.max(2.6, Math.min(11.5, Math.sqrt((vW * vH) / count) * 0.56));
            emitClippedCanopySvg(
              count,
              parkR,
              isDarkSem ? '#132619' : '#3f6034',
              isDarkSem ? '#274f32' : '#5d844b',
              isDarkSem ? '#3e734c' : '#88ad6c',
            );
          } else if (voidSem === 'cellular_square') {
            blockItems.push(
              `<circle cx="${fmt(vcx)}" cy="${fmt(vcy)}" r="${fmt(Math.max(2.0, vMinSpan * 0.09))}" fill="#ebe2cc" stroke="${safeColor(palette.buildingStroke, '#5c4530')}" stroke-width="${fmt(Math.max(0.5, 1.0 * unitScale))}"/>`,
            );
          }
        }
      } else if (blk.kind === 'park' && !hasExplicitTrees) {
        const dots = computeParkTreeDots(blk.polygon, blk.id);
        for (let d = 0; d < dots.length; d += 1) {
          blockItems.push(
            `<circle cx="${fmt(dots[d][0])}" cy="${fmt(dots[d][1])}" r="4.2" fill="${safeColor(palette.parkTreeFill, 'rgba(134,152,114,0.72)')}"/>`,
          );
        }
      }

      if (blk.courtyard && blk.courtyard.length >= 3) {
        const cyD = polyPathSvg(blk.courtyard, fmt);
        if (cyD) {
          const isGarden = Boolean(blk.hasCourtyardGarden) || blk.zoneArchetype === 'noble_wealthy';
          blockItems.push(
            `<path data-block-courtyard="${isGarden ? 'garden' : 'stone'}" d="${cyD}" fill="${safeColor(isGarden ? p11.gardenFill : p11.stoneFill, '#cfd8b6')}" fill-rule="nonzero" stroke="${safeColor(isGarden ? p11.gardenStroke : p11.stoneStroke, 'rgba(90,110,72,0.28)')}" stroke-width="${fmt(Math.max(0.22, 0.65 * unitScale))}" stroke-linejoin="round"/>`,
          );
          if (isGarden) {
            const [gcx, gcy] = computePolygonCentroid(blk.courtyard);
            const [gMinX, gMinY, gMaxX, gMaxY] = computePolygonBounds(blk.courtyard);
            const gW = gMaxX - gMinX;
            const gH = gMaxY - gMinY;
            if (gW >= 12 * unitScale && gH >= 12 * unitScale) {
              const gh = deterministicHash(blk.id);
              const shrubCount = 2 + (gh % 3);
              const baseSr = Math.max(1.1, Math.min(3.4, Math.min(gW, gH) * 0.11));
              const shrubFill = safeColor(p11.shrubFill, 'rgba(134,152,114,0.72)');
              let shrubSvg = '';
              for (let si = 0; si < shrubCount; si += 1) {
                const ang = ((gh % 360) * Math.PI) / 180 + si * 2.15 + ((gh >> (si * 3)) & 7) * 0.14;
                const dist = Math.min(gW, gH) * (0.14 + (((gh >> (si * 4 + 2)) & 7) / 7) * 0.12);
                const sr = baseSr * (0.78 + (((gh >> (si * 2 + 5)) & 3) / 3) * 0.45);
                shrubSvg += `<circle cx="${fmt(gcx + Math.cos(ang) * dist)}" cy="${fmt(gcy + Math.sin(ang) * dist)}" r="${fmt(sr)}" fill="${shrubFill}"/>`;
              }
              blockItems.push(
                `<path d="M${fmt(gcx - gW * 0.28)},${fmt(gcy)}L${fmt(gcx + gW * 0.28)},${fmt(gcy)}M${fmt(gcx)},${fmt(gcy - gH * 0.28)}L${fmt(gcx)},${fmt(gcy + gH * 0.28)}" fill="none" stroke="${safeColor(p11.gardenPath, 'rgba(243,235,214,0.82)')}" stroke-width="${fmt(Math.max(0.38, 1.15 * unitScale))}"/>`,
                shrubSvg,
              );
            }
          }
        }
      }
    }
    if (blockItems.length > 0) {
      parts.push(`<g id="street-blocks">${blockItems.join('')}</g>`);
    }
  }

  // 3. Fortification moats (strictly `fill-rule="nonzero"`, CW outer + CCW inner hole!) + copperplate water hatching
  const moatItems: string[] = [];
  const moatDefs: string[] = [];
  for (let wi = 0; wi < wallRings.length; wi += 1) {
    const moat = resolveMoatRings(wallRings[wi], unitScale);
    if (!moat) continue;
    const wobbleAmp = clampVal(0.45 * unitScale, 0.2, 0.55);
    const outerJ = orientRingForNonZero(jitterClosedRing(moat.outer, `moat_o_${wallRings[wi].outerRing.length}`, wobbleAmp, 16), true);
    const innerJ = orientRingForNonZero(jitterClosedRing(moat.inner, `moat_i_${wallRings[wi].outerRing.length}`, wobbleAmp, 16), false);
    const outerD = polyPathSvg(outerJ, fmt);
    const innerD = polyPathSvg(innerJ, fmt);
    if (!outerD || !innerD) continue;
    const clipId = `wms-clip-moat-${wi}`;
    moatDefs.push(`<clipPath id="${clipId}"><path d="${outerD}${innerD}" clip-rule="nonzero"/></clipPath>`);
    const mStroke = safeColor(palette.moatStroke, '#3c555e');
    const mShimmer = safeColor(palette.moatShimmer, 'rgba(42,66,76,0.36)');
    moatItems.push(
      `<path d="${outerD}" fill="none" stroke="${safeColor(palette.moatShallow, '#a4bec3')}" stroke-opacity="0.45" stroke-width="${fmt(Math.max(1.4, 4.2 * unitScale))}" stroke-linejoin="round"/>`,
      `<path d="${outerD}${innerD}" fill="${safeColor(palette.moatFill, '#88a6ae')}" fill-rule="nonzero"/>`,
      `<g clip-path="url(#${clipId})">` +
        `<path d="${outerD}${innerD}" fill="none" stroke="${mStroke}" stroke-opacity="0.22" stroke-width="${fmt(Math.max(2.6, 8.2 * unitScale))}" stroke-linejoin="round"/>` +
        `<path d="${outerD}${innerD}" fill="none" stroke="${mShimmer}" stroke-opacity="0.54" stroke-width="${fmt(Math.max(0.32, 0.85 * unitScale))}" stroke-dasharray="${fmt(Math.max(4, 11 * unitScale))} ${fmt(Math.max(2.8, 5.5 * unitScale))}" stroke-linecap="round"/>` +
        `<path d="${outerD}${innerD}" fill="none" stroke="${mShimmer}" stroke-opacity="0.34" stroke-width="${fmt(Math.max(0.35, 6.2 * unitScale))}" stroke-dasharray="${fmt(Math.max(4, 15 * unitScale))} ${fmt(Math.max(2.8, 8.5 * unitScale))}" stroke-linecap="round"/>` +
        `</g>`,
      `<path d="${outerD}${innerD}" fill="none" stroke="${mStroke}" stroke-width="${fmt(Math.max(0.45, 1.3 * unitScale))}" stroke-linejoin="round"/>`,
    );
  }
  if (moatItems.length > 0) {
    const defsStr = moatDefs.length > 0 ? `<defs>${moatDefs.join('')}</defs>` : '';
    parts.push(`<g id="street-moats">${defsStr}${moatItems.join('')}</g>`);
  }

  // 3b. Unified Water Features (zero cross-canal seams!) + LOD 3 stone quay kerbs + sandbars + piers + sailboats
  if (layout.waterFeatures.length > 0) {
    const waterItems: string[] = [];
    const bankWobbleAmp = clampVal(0.48 * unitScale, 0.2, 0.62);
    const clipDefs: string[] = [];
    const wPolys = layout.waterFeatures.map((wf) =>
      wf.polygon.length >= 3 ? jitterClosedRing(wf.polygon, `wf_${wf.id}`, bankWobbleAmp, 20) : [],
    );
    const landShorelines = extractWaterLandShorelines(wPolys);
    const polyDs = wPolys.map((p) => (p.length >= 3 ? polyPathSvg(p, fmt) : ''));
    const shoreDs = landShorelines.map((lines) =>
      lines.map((l) => linePathSvg(l, fmt)).filter(Boolean).join(''),
    );
    const allWaterPolyD = polyDs.filter(Boolean).join('');
    const allShoreD = shoreDs.filter(Boolean).join('');
    const unifiedClipId = 'wms-clip-wf-unified';
    if (allWaterPolyD) {
      clipDefs.push(`<clipPath id="${unifiedClipId}"><path d="${allWaterPolyD}" clip-rule="nonzero"/></clipPath>`);
    }

    // Pass 1: Embankments & LOD 3 stepped stone quay kerbs strictly along true land shorelines
    for (let i = 0; i < layout.waterFeatures.length; i += 1) {
      const wf = layout.waterFeatures[i];
      const sD = shoreDs[i];
      if (!sD) continue;
      if (wf.kind === 'river' || wf.kind === 'canal') {
        waterItems.push(
          `<path d="${sD}" fill="none" stroke="${safeColor(p11.embankmentShadow, 'rgba(64,48,32,0.16)')}" stroke-width="${fmt(Math.max(2.0, 6.2 * unitScale))}" stroke-linejoin="round"/>`,
          `<path d="${sD}" fill="none" stroke="${safeColor(p11.embankmentStone, '#d4c8b0')}" stroke-width="${fmt(Math.max(1.6, 4.8 * unitScale))}" stroke-linejoin="round"/>`,
        );
      }
      if (lod.isStreetLevel && (wf.kind === 'river' || wf.kind === 'canal' || wf.kind === 'harbor')) {
        const qDetails = computeQuayMasonryDetails(landShorelines[i], wPolys[i], unitScale);
        const rimColor = safeColor(p11.embankmentRim, '#7c684e');
        const kerbW = fmt(Math.max(0.18, 0.42 * unitScale));
        const edgeD = qDetails.copingOuterEdges.map((l) => linePathSvg(l, fmt)).filter(Boolean).join('');
        const jointD = qDetails.copingJoints
          .map((tk) => `M${fmt(tk[0][0])},${fmt(tk[0][1])}L${fmt(tk[1][0])},${fmt(tk[1][1])}`)
          .join('');
        const bollardR = fmt(Math.max(0.32, Math.min(0.95, 1.35 * unitScale)));
        const bollardCircles = qDetails.bollards
          .map((bp) => `<circle cx="${fmt(bp[0])}" cy="${fmt(bp[1])}" r="${bollardR}"/>`)
          .join('');
        if (edgeD || jointD || bollardCircles) {
          waterItems.push(
            `<g data-quay-masonry="true">` +
              (edgeD ? `<path d="${edgeD}" fill="none" stroke="${rimColor}" stroke-opacity="0.72" stroke-width="${kerbW}" stroke-linejoin="round"/>` : '') +
              (jointD ? `<path d="${jointD}" fill="none" stroke="${rimColor}" stroke-opacity="0.62" stroke-width="${kerbW}" stroke-linecap="round"/>` : '') +
              (bollardCircles ? `<g fill="${safeColor(p11.embankmentStone, '#d4c8b0')}" stroke="${rimColor}" stroke-width="${kerbW}">${bollardCircles}</g>` : '') +
              `</g>`,
          );
        }
      }
    }

    // Pass 2: Seamless unified water base fill (retains per-feature ids for semantic selectors)
    const wfFill = safeColor(palette.waterFill, '#8ea8b5');
    const wfStroke = safeColor(palette.waterStroke, '#5c727d');
    const wfCurr = safeColor(palette.waterCurrent, 'rgba(66,88,98,0.28)');
    const wfShallow = safeColor(palette.waterShallow, '#9ab2bd');
    const wfMidWash = safeColor(palette.moatFill, '#8eaeb6');

    for (let i = 0; i < layout.waterFeatures.length; i += 1) {
      const wf = layout.waterFeatures[i];
      const polyD = polyDs[i];
      if (!polyD) continue;
      waterItems.push(
        `<path id="street-water-${sanitizeSvgId(wf.id)}" data-water-kind="${escapeXmlAttr(wf.kind)}" d="${polyD}" fill="${wfFill}" fill-rule="nonzero"/>`,
      );
    }

    // Pass 3: Clipped watercolor bank washes (ONLY on land shorelines!) + ripples + centerlines + sandbars
    if (allWaterPolyD) {
      const interiorParts: string[] = [
        `<path d="${allWaterPolyD}" fill="${wfShallow}" fill-opacity="0.38" fill-rule="nonzero"/>`,
      ];
      if (allShoreD) {
        interiorParts.push(
          `<path d="${allShoreD}" fill="none" stroke="${wfMidWash}" stroke-opacity="0.28" stroke-width="${fmt(Math.max(2.0, 26 * unitScale))}" stroke-linecap="round" stroke-linejoin="round"/>`,
          `<path d="${allShoreD}" fill="none" stroke="${wfStroke}" stroke-opacity="0.11" stroke-width="${fmt(Math.max(1.6, 24 * unitScale))}" stroke-linecap="round" stroke-linejoin="round"/>`,
          `<path d="${allShoreD}" fill="none" stroke="${wfStroke}" stroke-opacity="0.16" stroke-width="${fmt(Math.max(1.6, 13 * unitScale))}" stroke-linecap="round" stroke-linejoin="round"/>`,
          `<path d="${allShoreD}" fill="none" stroke="${wfStroke}" stroke-opacity="0.22" stroke-width="${fmt(Math.max(1.6, 5.5 * unitScale))}" stroke-linecap="round" stroke-linejoin="round"/>`,
          `<path d="${allShoreD}" fill="none" stroke="${wfCurr}" stroke-opacity="0.30" stroke-width="${fmt(Math.max(0.28, 0.72 * unitScale))}" stroke-dasharray="${fmt(Math.max(4, 18 * unitScale))} ${fmt(Math.max(3, 9 * unitScale))}" stroke-linejoin="round"/>`,
          `<path d="${allShoreD}" fill="none" stroke="${wfCurr}" stroke-opacity="0.20" stroke-width="${fmt(Math.max(0.36, 12.0 * unitScale))}" stroke-dasharray="${fmt(Math.max(4, 24 * unitScale))} ${fmt(Math.max(3, 14 * unitScale))}" stroke-linejoin="round"/>`,
        );
      }

      for (let i = 0; i < layout.waterFeatures.length; i += 1) {
        const wf = layout.waterFeatures[i];
        if (!polyDs[i]) continue;
        const ripples = computeWaterRippleSegments(wf, unitScale);
        const rippleD = ripples.map((rPts) => linePathSvg(rPts, fmt)).filter(Boolean).join('');
        if (rippleD) {
          interiorParts.push(
            `<path d="${rippleD}" fill="none" stroke="${wfCurr}" stroke-opacity="0.54" stroke-width="${fmt(Math.max(0.28, 0.68 * unitScale))}" stroke-linecap="round"/>`,
          );
        }
        if (wf.centerline && wf.centerline.length >= 2) {
          const cD = linePathSvg(
            jitterPolyline(wf.centerline, `wf_cl_${wf.id}`, 0.45 * unitScale, 18),
            fmt,
          );
          if (cD) {
            interiorParts.push(
              `<path d="${cD}" fill="none" stroke="${wfCurr}" stroke-opacity="0.46" stroke-width="${fmt(Math.max(0.32, 0.85 * unitScale))}" stroke-dasharray="${fmt(Math.max(5, 14 * unitScale))} ${fmt(Math.max(4, 11 * unitScale))}" stroke-linecap="round"/>`,
            );
          }
        }
        if (Array.isArray(wf.sandbars) && wf.sandbars.length > 0) {
          const sandFill =
            palette.isUnderworld || theme.id === 'dark-tactical'
              ? '#3c4044'
              : theme.id === 'tracing-overlay'
                ? '#eae6dc'
                : theme.id === 'modern-atlas'
                  ? '#dad3c1'
                  : '#ddd0b2';
          const sandHalo =
            palette.isUnderworld || theme.id === 'dark-tactical'
              ? 'rgba(128,152,162,0.22)'
              : 'rgba(182,198,194,0.56)';
          const sandEdge =
            palette.isUnderworld || theme.id === 'dark-tactical'
              ? 'rgba(168,154,128,0.42)'
              : 'rgba(148,126,94,0.52)';
          const stippleColor =
            palette.isUnderworld || theme.id === 'dark-tactical'
              ? 'rgba(202,182,142,0.4)'
              : 'rgba(122,96,62,0.46)';

          for (let si = 0; si < wf.sandbars.length; si += 1) {
            const rawBar = wf.sandbars[si];
            if (!rawBar || rawBar.length < 3) continue;
            const barRing = jitterClosedRing(rawBar, `sb_${wf.id}_${si}`, 0.32 * unitScale, 14);
            const barD = polyPathSvg(barRing, fmt);
            if (!barD) continue;
            const stipples = computeSandbarStipples(rawBar, `${wf.id}_sb_${si}`, unitScale);
            const dots = stipples
              .map((stp) => `<circle cx="${fmt(stp.pos[0])}" cy="${fmt(stp.pos[1])}" r="${fmt(stp.r)}"/>`)
              .join('');
            interiorParts.push(
              `<g data-sandbar="true">` +
                `<path d="${barD}" fill="none" stroke="${sandHalo}" stroke-width="${fmt(Math.max(1.8, 5.2 * unitScale))}" stroke-linejoin="round"/>` +
                `<path d="${barD}" fill="${sandFill}" fill-rule="nonzero" stroke="${sandEdge}" stroke-width="${fmt(Math.max(0.32, 0.72 * unitScale))}" stroke-linejoin="round"/>` +
                (dots ? `<g fill="${stippleColor}">${dots}</g>` : '') +
                `</g>`,
            );
          }
        }
      }

      waterItems.push(`<g clip-path="url(#${unifiedClipId})">${interiorParts.join('')}</g>`);
      if (allShoreD) {
        waterItems.push(
          `<path d="${allShoreD}" fill="none" stroke="${wfStroke}" stroke-opacity="0.85" stroke-width="${fmt(Math.max(0.42, 1.05 * unitScale))}" stroke-linecap="round" stroke-linejoin="round"/>`,
        );
      }
    }

    // Pass 4: Wooden piers cleanly above unified water
    for (let i = 0; i < layout.waterFeatures.length; i += 1) {
      const wf = layout.waterFeatures[i];
      if (wf.piers && wf.piers.length > 0) {
        for (let p = 0; p < wf.piers.length; p += 1) {
          const rawPier = wf.piers[p];
          const pier = jitterClosedRing(rawPier, `pier_${wf.id}_${p}`, 0.22 * unitScale, 14);
          const pD = polyPathSvg(pier, fmt);
          if (!pD) continue;
          const shD = polyPathOffsetSvg(pier, 1.8 * unitScale, 2.2 * unitScale, fmt);
          const planks = computeFarmFurrows(rawPier, Math.max(2.2, 5.2 * unitScale));
          const plankD = planks
            .map((pl) => `M${fmt(pl[0][0])},${fmt(pl[0][1])}L${fmt(pl[1][0])},${fmt(pl[1][1])}`)
            .join('');
          waterItems.push(
            `<path d="${shD}" fill="${safeColor(palette.bridgeShadow, 'rgba(58,39,21,0.24)')}"/>`,
            `<path d="${pD}" fill="${safeColor(palette.pierFill, '#9e764d')}" stroke="${safeColor(palette.pierStroke, '#573b21')}" stroke-width="${fmt(Math.max(0.35, 1.05 * unitScale))}" stroke-linejoin="round"/>` +
              (plankD
                ? `<path d="${plankD}" fill="none" stroke="${safeColor(palette.pierPlank, 'rgba(92,62,32,0.34)')}" stroke-width="${fmt(Math.max(0.24, 0.72 * unitScale))}" stroke-linecap="round"/>`
                : ''),
          );
        }
      }
    }

    const dockedBoats = computeDockedSailboats(layout.waterFeatures, layout.metersPerUnit);
    if (dockedBoats.length > 0) {
      const hullFill = safeColor(palette.sailHull, '#7c512c');
      const hullStroke = safeColor(palette.sailHullStroke, '#422813');
      const sailFill = safeColor(palette.sailCanvas, '#fdf6e3');
      const sailStroke = safeColor(palette.sailCanvasStroke, '#6d5034');
      const wakeStroke = safeColor(palette.sailWake, 'rgba(252,246,232,0.55)');
      const boatParts: string[] = [];
      for (let bi = 0; bi < dockedBoats.length; bi += 1) {
        const b = dockedBoats[bi];
        const halfL = b.length * 0.5;
        const halfB = b.beam * 0.5;
        const deg = (b.angle * 180) / Math.PI;
        const hullD = `M${fmt(halfL)},0Q${fmt(halfL * 0.2)},${fmt(-halfB)} ${fmt(-halfL)},${fmt(-halfB * 0.72)}L${fmt(-halfL)},${fmt(halfB * 0.72)}Q${fmt(halfL * 0.2)},${fmt(halfB)} ${fmt(halfL)},0Z`;
        const sf = b.sailFlip;
        const sailSvg = b.hasSail
          ? `<path d="M${fmt(halfL * 0.38)},${fmt(-halfB * 0.1 * sf)}Q0,${fmt(halfB * 1.45 * sf)} ${fmt(-halfL * 0.52)},${fmt(halfB * 0.28 * sf)}L${fmt(halfL * 0.1)},${fmt(-halfB * 0.35 * sf)}Z" fill="${sailFill}" stroke="${sailStroke}" stroke-width="0.8" stroke-linejoin="round"/>`
          : '';
        boatParts.push(
          `<g transform="translate(${fmt(b.position[0])},${fmt(b.position[1])}) rotate(${fmt(deg)})">` +
            `<ellipse cx="0" cy="0" rx="${fmt(halfL + 1.8)}" ry="${fmt(halfB + 1.4)}" fill="none" stroke="${wakeStroke}" stroke-width="0.9"/>` +
            `<path d="${hullD}" fill="${hullFill}" stroke="${hullStroke}" stroke-width="0.85" stroke-linejoin="round"/>` +
            `${sailSvg}<circle cx="${fmt(halfL * 0.08)}" cy="0" r="1" fill="${hullStroke}"/></g>`,
        );
      }
      waterItems.push(`<g id="street-sailboats">${boatParts.join('')}</g>`);
    }

    if (waterItems.length > 0) {
      const defsStr = clipDefs.length > 0 ? `<defs>${clipDefs.join('')}</defs>` : '';
      parts.push(`<g id="street-water">${defsStr}${waterItems.join('')}</g>`);
    }
  }

  // 4. Flat ground-level 4-tier capillary streets (`dirt_path` -> `passage` -> `alley` -> `street` -> `arterial` -> `rail`)
  if (layout.streets.length > 0) {
    const streetItems: string[] = [];
    const preparedStreets = getPreparedStreetNetwork(layout, unitScale);
    const { dirtPaths, passages, alleys, streets, arterials, groundAvenues, rails } = preparedStreets;

    for (const seg of dirtPaths) {
      const smoothed = smoothRoutePolyline(seg.points, 3);
      const baseW = Math.max(1.0, seg.width);
      const d = linePathSvg(smoothed, fmt);
      streetItems.push(
        `<path d="${d}" fill="none" stroke="${safeColor(palette.dirtBed, '#d9c397')}" stroke-width="${fmt(baseW)}" stroke-linecap="round" stroke-linejoin="round"/>`,
      );
      const leftD = linePathSvg(offsetPolyline(smoothed, baseW * 0.48), fmt);
      const rightD = linePathSvg(offsetPolyline(smoothed, -baseW * 0.48), fmt);
      streetItems.push(
        `<path d="${leftD}${rightD}" fill="none" stroke="${safeColor(palette.dirtVerge, '#856740')}" stroke-width="${fmt(Math.max(0.35, 1.1 * unitScale))}" stroke-dasharray="${fmt(Math.max(1.8, 4.5 * unitScale))} ${fmt(Math.max(1.8, 4.5 * unitScale))}" stroke-linecap="round"/>`,
      );
    }

    const pushPreparedCasedTierSvg = (
      tier: PreparedCasedStreetTier,
      casing: string,
      fill: string,
      casingDelta: number,
      alpha = 1,
      kindAttr?: string,
    ): void => {
      const count = tier.pts.length;
      if (count === 0 || alpha <= 0.005) return;
      const byWidth = new Map<number, { d: string; wSum: number; n: number }>();
      for (let i = 0; i < count; i += 1) {
        const d = linePathSvg(tier.pts[i], fmt);
        if (!d) continue;
        const wk = tier.widthKeys[i];
        const cur = byWidth.get(wk);
        if (cur) {
          cur.d += d;
          cur.wSum += tier.widths[i];
          cur.n += 1;
        } else {
          byWidth.set(wk, { d, wSum: tier.widths[i], n: 1 });
        }
      }
      const safeCasing = safeColor(casing, '#775a3c');
      const safeFill = safeColor(fill, '#f7efdd');
      const opAttr = alpha < 0.999 ? ` stroke-opacity="${fmt(alpha)}"` : '';
      const dataKind = kindAttr ? ` data-street-kind="${escapeXmlAttr(kindAttr)}"` : '';
      for (const bucket of byWidth.values()) {
        const avgW = bucket.wSum / bucket.n;
        streetItems.push(
          `<path${dataKind} d="${bucket.d}" fill="none" stroke="${safeCasing}"${opAttr} stroke-width="${fmt(avgW + casingDelta)}" stroke-linecap="butt" stroke-linejoin="round"/>`,
        );
      }
      for (const bucket of byWidth.values()) {
        const avgW = bucket.wSum / bucket.n;
        streetItems.push(
          `<path${dataKind} d="${bucket.d}" fill="none" stroke="${safeFill}"${opAttr} stroke-width="${fmt(avgW)}" stroke-linecap="butt" stroke-linejoin="round"/>`,
        );
      }
    };

    const passageCasingW = lod.isStreetLevel
      ? Math.max(0.16, 0.78 * unitScale)
      : Math.max(0.14, 0.72 * unitScale);
    const alleyCasingW =
      lod.isMacroOverview && alleys.pts.length >= 120
        ? Math.max(0.2, 1.05 * unitScale)
        : Math.max(0.28, 1.45 * unitScale);

    // L4 pedestrian passages: render softly at LOD 1 too so lane corridors stay legible
    const passageAlpha = lod.isMacroOverview ? 0.58 : Math.max(0.58, lod.passageAlpha);
    // Curb-fillet junction aprons UNDER road fills (proportional radius, zero white donuts!)
    if (Array.isArray(layout.junctions) && layout.junctions.length > 0) {
      const jCasing = safeColor(palette.streetCasing, '#9c8364');
      const jFill = safeColor(palette.streetFill, '#f1e6cc');
      const casingDelta = Math.max(0.45, 1.55 * unitScale);
      for (const j of layout.junctions) {
        if (j.kind === 'cul_de_sac' || j.degree < 2) continue;
        const baseR = j.maxHalfWidth + Math.min(j.maxHalfWidth * 0.25, 0.30);
        const outerR = Math.max(0.2, baseR + Math.min(casingDelta * 0.4, j.maxHalfWidth * 0.32));
        streetItems.push(
          `<circle cx="${fmt(j.position[0])}" cy="${fmt(j.position[1])}" r="${fmt(outerR)}" fill="${jCasing}"/>`,
          `<circle cx="${fmt(j.position[0])}" cy="${fmt(j.position[1])}" r="${fmt(Math.max(0.18, baseR))}" fill="${jFill}"/>`,
        );
      }
    }
    pushPreparedCasedTierSvg(
      passages,
      palette.passageCasing,
      palette.passageFill,
      passageCasingW,
      passageAlpha,
      'passage',
    );
    pushPreparedCasedTierSvg(alleys, palette.alleyCasing, palette.alleyFill, alleyCasingW);
    pushPreparedCasedTierSvg(streets, palette.streetCasing, palette.streetFill, Math.max(0.42, 2.1 * unitScale));
    pushPreparedCasedTierSvg(arterials, palette.arterialCasing, palette.arterialFill, Math.max(0.62, 2.9 * unitScale));

    if (groundAvenues.pts.length > 0) {
      pushPreparedCasedTierSvg(
        groundAvenues,
        p11.monumentalParapet,
        p11.monumentalDeck,
        Math.max(0.75, 3.35 * unitScale),
      );
    }

    for (const seg of rails) {
      const smoothed = smoothRoutePolyline(seg.points, 4);
      const gauge = Math.max(1.4, Math.min(7.5, seg.width * 0.72));
      const cD = linePathSvg(smoothed, fmt);
      streetItems.push(
        `<path d="${cD}" fill="none" stroke="${safeColor(palette.railBallast, '#d9cbb3')}" stroke-width="${fmt(gauge + Math.max(1.2, 4.0 * unitScale))}" stroke-linecap="round" stroke-linejoin="round"/>`,
      );
      const tieSpacing = Math.max(2.4, gauge * 2.0);
      const tieHalf = gauge * 0.9;
      const ties = sampleRouteAlongArc(smoothed, tieSpacing, tieSpacing * 0.5);
      let tiesD = '';
      for (const t of ties) {
        tiesD += `M${fmt(t.point[0] - t.normal[0] * tieHalf)},${fmt(t.point[1] - t.normal[1] * tieHalf)}L${fmt(t.point[0] + t.normal[0] * tieHalf)},${fmt(t.point[1] + t.normal[1] * tieHalf)}`;
      }
      if (tiesD) {
        streetItems.push(
          `<path d="${tiesD}" fill="none" stroke="${safeColor(palette.railTieColor, '#5c3f28')}" stroke-width="${fmt(Math.max(0.32, 1.0 * unitScale))}" stroke-linecap="round"/>`,
        );
      }
      const leftD = linePathSvg(offsetPolyline(smoothed, gauge * 0.46), fmt);
      const rightD = linePathSvg(offsetPolyline(smoothed, -gauge * 0.46), fmt);
      streetItems.push(
        `<path d="${leftD}${rightD}" fill="none" stroke="${safeColor(palette.railColor, '#3a2617')}" stroke-width="${fmt(Math.max(0.36, 1.15 * unitScale))}" stroke-linecap="round" stroke-linejoin="round"/>`,
      );
    }

    if (Array.isArray(layout.culDeSacs) && layout.culDeSacs.length > 0) {
      const cCasing = safeColor(palette.alleyCasing, '#b29b7c');
      const cFill = safeColor(palette.alleyFill, '#efe5cc');
      const casingDelta = Math.max(0.45, 1.55 * unitScale);
      for (const c of layout.culDeSacs) {
        const r = Math.max(2.6, c.radius);
        streetItems.push(
          `<circle data-cul-de-sac="true" cx="${fmt(c.position[0])}" cy="${fmt(c.position[1])}" r="${fmt(r + casingDelta * 0.55)}" fill="${cCasing}"/>`,
          `<circle cx="${fmt(c.position[0])}" cy="${fmt(c.position[1])}" r="${fmt(r)}" fill="${cFill}"/>`,
        );
      }
    }

    if (streetItems.length > 0) {
      parts.push(`<g id="street-roads">${streetItems.join('')}</g>`);
    }
  }

  // 5. Bridges & moat gate causeways
  const bridgeItems: string[] = [];
  for (const wf of layout.waterFeatures) {
    if (!wf.bridges) continue;
    for (const br of wf.bridges) {
      const dims = computeBridgeDimensions(br, unitScale);
      const { halfLen, halfW, wingOut, wingDrop } = dims;
      const shX = Math.max(0.55, Math.min(2.0 * unitScale, halfW * 0.48));
      const shY = Math.max(0.65, Math.min(2.3 * unitScale, halfW * 0.56));
      const parapetW = Math.max(0.32, Math.min(halfW * 0.34, 1.35 * unitScale));
      const deg = (br.angle * 180) / Math.PI;
      const parapetColor = safeColor(palette.bridgeParapet, '#5a4028');
      const deckPts =
        `${fmt(-halfLen - wingOut)},${fmt(-halfW - wingDrop)} ` +
        `${fmt(-halfLen)},${fmt(-halfW)} ` +
        `${fmt(halfLen)},${fmt(-halfW)} ` +
        `${fmt(halfLen + wingOut)},${fmt(-halfW - wingDrop)} ` +
        `${fmt(halfLen + wingOut)},${fmt(halfW + wingDrop)} ` +
        `${fmt(halfLen)},${fmt(halfW)} ` +
        `${fmt(-halfLen)},${fmt(halfW)} ` +
        `${fmt(-halfLen - wingOut)},${fmt(halfW + wingDrop)}`;
      bridgeItems.push(
        `<g transform="translate(${fmt(br.position[0])},${fmt(br.position[1])}) rotate(${fmt(deg)})">` +
          `<rect x="${fmt(-halfLen + shX)}" y="${fmt(-halfW + shY)}" width="${fmt(halfLen * 2)}" height="${fmt(halfW * 2)}" fill="${safeColor(palette.bridgeShadow, 'rgba(58,39,21,0.24)')}"/>` +
          `<polygon points="${deckPts}" fill="${safeColor(palette.bridgeDeck, '#ded0b4')}"/>` +
          `<line x1="0" y1="${fmt(-halfW)}" x2="0" y2="${fmt(halfW)}" stroke="${parapetColor}" stroke-opacity="0.24" stroke-width="${fmt(Math.max(0.24, parapetW * 0.65))}"/>` +
          `<path d="M${fmt(-halfLen - wingOut)},${fmt(-halfW - wingDrop)}L${fmt(-halfLen)},${fmt(-halfW)}L${fmt(halfLen)},${fmt(-halfW)}L${fmt(halfLen + wingOut)},${fmt(-halfW - wingDrop)}M${fmt(-halfLen - wingOut)},${fmt(halfW + wingDrop)}L${fmt(-halfLen)},${fmt(halfW)}L${fmt(halfLen)},${fmt(halfW)}L${fmt(halfLen + wingOut)},${fmt(halfW + wingDrop)}" fill="none" stroke="${parapetColor}" stroke-width="${fmt(parapetW)}" stroke-linecap="round" stroke-linejoin="round"/>` +
          `</g>`,
      );
    }
  }
  for (const wall of wallRings) {
    if (!wall.hasMoat || !wall.gates.length) continue;
    const [wcx, wcy] = computePolygonCentroid(wall.outerRing);
    const thickness = Math.max(1.8 * unitScale + 1.1, wall.thickness || 7);
    const shX = 1.6 * unitScale;
    const shY = 2.0 * unitScale;
    for (const gate of wall.gates) {
      const [gx, gy] = gate.position;
      const { startX, endX, spanLen, halfW } = computeMoatCausewaySpan(
        wall,
        gate,
        wcx,
        wcy,
        thickness,
        unitScale,
      );
      const deg = (gate.angle * 180) / Math.PI;
      bridgeItems.push(
        `<g data-moat-bridge="true" transform="translate(${fmt(gx)},${fmt(gy)}) rotate(${fmt(deg)})">` +
          `<rect x="${fmt(startX + shX)}" y="${fmt(-halfW + shY)}" width="${fmt(spanLen)}" height="${fmt(halfW * 2)}" fill="${safeColor(palette.bridgeShadow, 'rgba(58,39,21,0.24)')}"/>` +
          `<rect x="${fmt(startX)}" y="${fmt(-halfW)}" width="${fmt(spanLen)}" height="${fmt(halfW * 2)}" fill="${safeColor(palette.bridgeDeck, '#ded0b4')}"/>` +
          `<path d="M${fmt(startX)},${fmt(-halfW)}L${fmt(endX)},${fmt(-halfW)}M${fmt(startX)},${fmt(halfW)}L${fmt(endX)},${fmt(halfW)}" fill="none" stroke="${safeColor(palette.bridgeParapet, '#5a4028')}" stroke-width="${fmt(Math.max(0.4, 1.4 * unitScale))}" stroke-linecap="butt"/>` +
          `</g>`,
      );
    }
  }
  if (bridgeItems.length > 0) {
    parts.push(`<g id="street-bridges">${bridgeItems.join('')}</g>`);
  }

  // 6. 3-Tier LOD-Aware Buildings (Canvas <-> SVG visual parity, zero dark waffle at overview!)
  const preparedBuildings = getPreparedStreetBuildings(layout);
  if (preparedBuildings.buildings.length > 0) {
    const { buildings: allBuildings, bboxes } = preparedBuildings;
    const themeCache = getLod1ThemeBuildingCache(preparedBuildings, palette, theme);
    const { colorTable, colorIdByBldg } = themeCache;
    const shadowParts: string[] = [];
    const contactShadowParts: string[] = [];
    const litByColor = new Map<string, string[]>();
    const shadedByColor = new Map<string, string[]>();
    const strokeByStyle = new Map<string, string[]>();
    const ridgeByColor = new Map<string, string[]>();
    const matouqiangParts: string[] = [];
    const hipParts: string[] = [];
    const hatchParts: string[] = [];
    const seamParts: string[] = [];
    const doorParts: string[] = [];
    const isTracingTheme = theme.id === 'tracing-overlay' && !palette.isUnderworld;

    const pushMatouqiangCaps = (idx: number, r0: Vec2, r1: Vec2): void => {
      const base = idx * 4;
      const bx0 = bboxes[base];
      const by0 = bboxes[base + 1];
      const bx1 = bboxes[base + 2];
      const by1 = bboxes[base + 3];
      const rdx = r1[0] - r0[0];
      const rdy = r1[1] - r0[1];
      const rLen = Math.hypot(rdx, rdy);
      if (rLen <= 1.2) return;
      const nx = -rdy / rLen;
      const ny = rdx / rLen;
      const half = Math.min(2.6, Math.max(0.8, Math.min(bx1 - bx0, by1 - by0) * 0.44));
      matouqiangParts.push(
        `M${fmt(r0[0] - nx * half)},${fmt(r0[1] - ny * half)}L${fmt(r0[0] + nx * half)},${fmt(r0[1] + ny * half)}` +
          `M${fmt(r1[0] - nx * half)},${fmt(r1[1] - ny * half)}L${fmt(r1[0] + nx * half)},${fmt(r1[1] + ny * half)}`,
      );
    };

    const pushBucket = (map: Map<string, string[]>, key: string, seg: string): void => {
      if (!seg) return;
      const arr = map.get(key);
      if (arr) arr.push(seg);
      else map.set(key, [seg]);
    };

    for (let i = 0; i < allBuildings.length; i += 1) {
      const b = allBuildings[i];
      const tier = b.heightTier ?? 1;
      const poly = lod.isStreetLevel ? getBuildingJitteredPoly(preparedBuildings, i) : b.polygon;
      const [rawOx, rawOy] = resolveBuildingShadowOffset(b.heightTier, unitScale, b.heightFloors);
      const shScale = lod.isMacroOverview ? 0.72 : lod.isStreetLevel ? 1.04 : 0.8;
      const shSeg = polyPathOffsetSvg(poly, rawOx * shScale, rawOy * shScale, fmt);
      if (shSeg) shadowParts.push(shSeg);
      if (lod.isStreetLevel) {
        const csSeg = polyPathOffsetSvg(poly, rawOx * 0.36, rawOy * 0.4, fmt);
        if (csSeg) contactShadowParts.push(csSeg);
      }

      const bD = polyPathSvg(poly, fmt);
      const baseRoof = safeColor(colorTable[colorIdByBldg[i]], '#b38c6e');

      if (lod.isMacroOverview) {
        // Wave 7 LOD 1: 5-step toneShift massing + 2.5D SE shaded slope + crownPoly + ridge + thin eave line!
        pushBucket(litByColor, baseRoof, bD);
        if (b.crownPoly && b.crownPoly.length >= 3) {
          pushBucket(
            shadedByColor,
            palette.isUnderworld || theme.isDark ? 'rgba(205,220,238,0.18)' : 'rgba(255,248,232,0.32)',
            polyPathSvg(b.crownPoly, fmt),
          );
        } else if (!hasFlatDeck(b)) {
          const facets = getBuildingFacets(preparedBuildings, i, false);
          if (facets.shadedPoly && facets.shadedPoly.length >= 3 && !isTracingTheme) {
            pushBucket(
              shadedByColor,
              palette.isUnderworld || theme.isDark ? 'rgba(6,10,18,0.28)' : 'rgba(54,38,22,0.18)',
              polyPathSvg(facets.shadedPoly, fmt),
            );
          }
          if (facets.ridge && !isTracingTheme) {
            if (b.roofStyle === 'matouqiang') {
              pushMatouqiangCaps(i, facets.ridge[0], facets.ridge[1]);
            } else {
              pushBucket(
                ridgeByColor,
                safeColor(palette.buildingRidge, 'rgba(250,240,218,0.45)'),
                `M${fmt(facets.ridge[0][0])},${fmt(facets.ridge[0][1])}L${fmt(facets.ridge[1][0])},${fmt(facets.ridge[1][1])}`,
              );
            }
          }
        }
        pushBucket(
          strokeByStyle,
          `${safeColor(palette.buildingStroke, '#334155')}|${fmt(Math.max(0.14, 0.26 * unitScale))}|${isTracingTheme ? '0.24' : '0.26'}`,
          bD,
        );
      } else {
        const shades = derivePitchedRoofColors(baseRoof, theme.id, palette.isUnderworld);
        const facets = getBuildingFacets(preparedBuildings, i, lod.isStreetLevel);
        const flat = hasFlatDeck(b);
        pushBucket(litByColor, lod.isStreetLevel && !flat ? shades.lit : baseRoof, bD);
        if (flat && !isTracingTheme && b.crownPoly && b.crownPoly.length >= 3) {
          const path = polyPathSvg(b.crownPoly, fmt);
          pushBucket(litByColor, deckFill(theme.isDark || palette.isUnderworld), path);
          pushBucket(strokeByStyle, [theme.isDark ? '#d8ebf4' : '#324d5c', fmt(clampVal(.56 / (options.lodZoom || 2), .025, .32)), '0.48'].join('|'), path);
        }

        if (lod.detailAlpha > 0.04) {
          if (facets.shadedPoly && facets.shadedPoly.length >= 3) {
            pushBucket(shadedByColor, shades.shaded, polyPathSvg(facets.shadedPoly, fmt));
          }
          if (facets.extraParts) {
            for (const part of facets.extraParts) {
              if (part.shadedPoly && part.shadedPoly.length >= 3) {
                pushBucket(shadedByColor, shades.shaded, polyPathSvg(part.shadedPoly, fmt));
              }
            }
          }
        }

        if (lod.isStreetLevel) {
          if (facets.ridge) {
            if (b.roofStyle === 'matouqiang' && !isTracingTheme) {
              pushMatouqiangCaps(i, facets.ridge[0], facets.ridge[1]);
            }
            pushBucket(
              ridgeByColor,
              shades.crest,
              `M${fmt(facets.ridge[0][0])},${fmt(facets.ridge[0][1])}L${fmt(facets.ridge[1][0])},${fmt(facets.ridge[1][1])}`,
            );
            if (facets.shadedPoly) {
              const rdx = facets.ridge[1][0] - facets.ridge[0][0];
              const rdy = facets.ridge[1][1] - facets.ridge[0][1];
              const rLen = Math.hypot(rdx, rdy);
              const hatchUs = Math.max(0.5, unitScale);
              if (rLen >= 3.2 * hatchUs) {
                const steps = Math.min(5, Math.max(2, Math.floor(rLen / (4.2 * hatchUs))));
                const nx = -rdy / rLen;
                const ny = rdx / rLen;
                const seSign = nx + ny >= 0 ? 1 : -1;
                const maxHLen = Math.min(2.4 * hatchUs, rLen * 0.22);
                for (let s = 1; s < steps; s += 1) {
                  const t = s / steps;
                  const hx = facets.ridge[0][0] + rdx * t;
                  const hy = facets.ridge[0][1] + rdy * t;
                  const hLen = clampHatchToPoly(hx, hy, nx * seSign, ny * seSign, maxHLen, poly);
                  if (hLen <= 0.12) continue;
                  hatchParts.push(`M${fmt(hx)},${fmt(hy)}L${fmt(hx + nx * seSign * hLen)},${fmt(hy + ny * seSign * hLen)}`);
                }
              }
            }
          }
          if (facets.hipLines) {
            for (const hl of facets.hipLines) {
              hipParts.push(`M${fmt(hl[0][0])},${fmt(hl[0][1])}L${fmt(hl[1][0])},${fmt(hl[1][1])}`);
            }
          }
          if (facets.extraParts) {
            for (const part of facets.extraParts) {
              if (part.ridge) {
                pushBucket(
                  ridgeByColor,
                  shades.crest,
                  `M${fmt(part.ridge[0][0])},${fmt(part.ridge[0][1])}L${fmt(part.ridge[1][0])},${fmt(part.ridge[1][1])}`,
                );
              }
            }
          }
          if (!flat && !facets.ridge && poly.length >= 4) {
            const fb = computeMedialRidgeFallback(poly);
            if (fb.ridge) {
              if (b.roofStyle === 'matouqiang' && !isTracingTheme) {
                pushMatouqiangCaps(i, fb.ridge[0], fb.ridge[1]);
              }
              pushBucket(
                ridgeByColor,
                shades.crest,
                `M${fmt(fb.ridge[0][0])},${fmt(fb.ridge[0][1])}L${fmt(fb.ridge[1][0])},${fmt(fb.ridge[1][1])}`,
              );
            }
            if (fb.shadedPoly && fb.shadedPoly.length >= 3) {
              pushBucket(shadedByColor, shades.shaded, polyPathSvg(fb.shadedPoly, fmt));
            }
          }
          const door = getBuildingDoorway(preparedBuildings, i, lod.isStreetLevel);
          if (door) {
            doorParts.push(`M${fmt(door[0][0])},${fmt(door[0][1])}L${fmt(door[1][0])},${fmt(door[1][1])}`);
          }
        }

        if (facets.seams) {
          for (const sm of facets.seams) {
            seamParts.push(`M${fmt(sm[0][0])},${fmt(sm[0][1])}L${fmt(sm[1][0])},${fmt(sm[1][1])}`);
          }
        }

        const stroke = safeColor(
          (theme.id === 'dark-tactical' || palette.isUnderworld) &&
            (tier === 3 || b.ringRole === 'palace')
            ? '#c8a86b'
            : palette.buildingStroke,
          '#5c4530',
        );
        const zoomRef = Math.max(1.25, options.lodZoom ?? 2);
        const targetCssPx = lod.isStreetLevel
          ? tier === 3
            ? 0.82
            : tier === 2
              ? 0.7
              : 0.6
          : tier === 3
            ? 0.56
            : tier === 2
              ? 0.46
              : 0.38;
        const sw = fmt(clampVal(targetCssPx / zoomRef, 0.028, 0.38));
        const op = fmt(lod.isStreetLevel ? 0.82 : 0.68 * lod.hairlineAlpha);
        pushBucket(strokeByStyle, `${stroke}|${sw}|${op}`, bD);
      }
    }

    const bldgParts: string[] = [];
    if (shadowParts.length > 0) {
      bldgParts.push(
        `<path d="${shadowParts.join('')}" fill="${safeColor(palette.buildingShadow, 'rgba(64,48,34,0.14)')}" fill-rule="nonzero"/>`,
      );
    }
    if (contactShadowParts.length > 0) {
      bldgParts.push(
        `<path d="${contactShadowParts.join('')}" fill="${safeColor(palette.buildingContactShadow, 'rgba(54,38,24,0.16)')}" fill-rule="nonzero"/>`,
      );
    }
    for (const [color, paths] of litByColor.entries()) {
      bldgParts.push(`<path d="${paths.join('')}" fill="${color}" fill-rule="nonzero"/>`);
    }
    if (shadedByColor.size > 0) {
      const shOpacity = lod.isMacroOverview || lod.isStreetLevel ? '' : ` fill-opacity="${fmt(lod.detailAlpha * 0.85)}"`;
      for (const [color, paths] of shadedByColor.entries()) {
        bldgParts.push(`<path d="${paths.join('')}" fill="${color}"${shOpacity} fill-rule="nonzero"/>`);
      }
    }
    const svgRidgeW = fmt(Math.max(0.08, 0.24 * unitScale));
    if (hatchParts.length > 0 || hipParts.length > 0) {
      const hatchD = hatchParts.join('') + hipParts.join('');
      bldgParts.push(
        `<path d="${hatchD}" fill="none" stroke="${palette.isUnderworld || theme.id === 'dark-tactical' ? 'rgba(12,10,18,0.32)' : 'rgba(72,50,30,0.24)'}" stroke-width="${fmt(Math.max(0.06, 0.16 * unitScale))}" stroke-linecap="round"/>`,
      );
    }
    for (const [crest, segs] of ridgeByColor.entries()) {
      bldgParts.push(
        `<path d="${segs.join('')}" fill="none" stroke="${crest}" stroke-width="${svgRidgeW}" stroke-linecap="round"/>`,
      );
    }
    if (matouqiangParts.length > 0 && !isTracingTheme) {
      const mqColor =
        palette.isUnderworld || theme.isDark
          ? 'rgba(226,232,240,0.72)'
          : 'rgba(250,247,240,0.88)';
      const mqW = fmt(Math.max(0.32, 0.75 * unitScale));
      bldgParts.push(
        `<path data-roof-craft="matouqiang" d="${matouqiangParts.join('')}" fill="none" stroke="${mqColor}" stroke-width="${mqW}" stroke-linecap="butt"/>`,
      );
    }
    if (seamParts.length > 0) {
      bldgParts.push(
        `<path d="${seamParts.join('')}" fill="none" stroke="${palette.isUnderworld || theme.id === 'dark-tactical' ? 'rgba(18,16,26,0.42)' : 'rgba(84,58,36,0.34)'}" stroke-width="${svgRidgeW}" stroke-linecap="round"/>`,
      );
    }
    for (const [styleKey, paths] of strokeByStyle.entries()) {
      const [strokeColor, sw, op] = styleKey.split('|');
      bldgParts.push(
        `<path d="${paths.join('')}" fill="none" stroke="${strokeColor}" stroke-opacity="${op}" stroke-width="${sw}" stroke-linejoin="round"/>`,
      );
    }
    if (doorParts.length > 0) {
      bldgParts.push(
        `<path data-building-doorways="true" d="${doorParts.join('')}" fill="none" stroke="${palette.isUnderworld || theme.id === 'dark-tactical' ? 'rgba(220,196,146,0.55)' : 'rgba(72,50,32,0.62)'}" stroke-width="${fmt(Math.max(0.08, 0.22 * unitScale))}" stroke-linecap="round"/>`,
      );
    }
    parts.push(`<g id="street-buildings" data-lod-tier="${lod.tier}">${bldgParts.join('')}</g>`);
  }

  // 6b. Restrained warm bazaar market stalls (`marketStalls`)
  if (layout.marketStalls && layout.marketStalls.length > 0) {
    const stallItems: string[] = [];
    const alt = safeColor(palette.stallStripeAlt, '#f4ecd8');
    const stStroke = safeColor(palette.stallStroke, '#634c36');
    const stShadow = safeColor(palette.buildingShadow, 'rgba(64,48,34,0.14)');
    for (let i = 0; i < layout.marketStalls.length; i += 1) {
      const st = layout.marketStalls[i];
      const sw = Math.max(0.55, st.width);
      const sh = Math.max(0.4, st.height);
      const hw = sw * 0.5;
      const hh = sh * 0.5;
      const shX = Math.min(1.1, sw * 0.16);
      const shY = Math.min(1.25, sh * 0.22);
      const deg = (st.angle * 180) / Math.PI;
      const awning = resolveMutedAwningColor(st.awningColor, theme, palette.isUnderworld);
      const stripeCount = sw >= 4.2 ? 5 : 3;
      const stripeW = sw / stripeCount;
      let stripesSvg = '';
      for (let k = 1; k < stripeCount; k += 2) {
        stripesSvg += `<rect x="${fmt(-hw + k * stripeW)}" y="${fmt(-hh)}" width="${fmt(stripeW)}" height="${fmt(sh)}" fill="${alt}" fill-opacity="${lod.isMacroOverview ? '0.45' : '0.72'}"/>`;
      }
      const borderSvg = lod.isMacroOverview
        ? ''
        : `<rect x="${fmt(-hw)}" y="${fmt(-hh)}" width="${fmt(sw)}" height="${fmt(sh)}" fill="none" stroke="${stStroke}" stroke-opacity="0.58" stroke-width="${fmt(Math.min(Math.min(sw, sh) * 0.14, Math.max(0.12, 0.34 * unitScale)))}"/>`;
      stallItems.push(
        `<g transform="translate(${fmt(st.center[0])},${fmt(st.center[1])}) rotate(${fmt(deg)})">` +
          `<rect x="${fmt(-hw + shX)}" y="${fmt(-hh + shY)}" width="${fmt(sw)}" height="${fmt(sh)}" fill="${stShadow}"/>` +
          `<rect x="${fmt(-hw)}" y="${fmt(-hh)}" width="${fmt(sw)}" height="${fmt(sh)}" fill="${awning}"/>` +
          `${stripesSvg}` +
          `<rect x="${fmt(-hw)}" y="0" width="${fmt(sw)}" height="${fmt(hh)}" fill="#403022" fill-opacity="0.12"/>` +
          borderSvg +
          `</g>`,
      );
    }
    parts.push(`<g id="street-market-stalls">${stallItems.join('')}</g>`);
  }

  // 6c. Organic watercolor sage-olive clustered canopy trees (`trees`: `park` / `avenue` / `grove`)
  if (hasExplicitTrees && layout.trees) {
    const tShadow = safeColor(palette.treeShadow, 'rgba(64,50,34,0.16)');
    const tDark = safeColor(palette.treeCanopyDark, 'rgba(110,128,92,0.56)');
    const tMid = safeColor(palette.treeCanopyMid, 'rgba(134,152,114,0.72)');
    const tLight = safeColor(palette.treeCanopyLight, 'rgba(166,180,142,0.62)');
    const tAve = safeColor(palette.treeAvenueFill, 'rgba(128,146,108,0.70)');
    const tStroke = safeColor(palette.treeStroke, 'rgba(78,94,64,0.40)');
    const baseTreeSw = fmt(Math.max(0.14, 0.34 * unitScale));

    const shadowItems: string[] = [];
    const midItems: string[] = [];
    const aveItems: string[] = [];
    const darkItems: string[] = [];
    const lightItems: string[] = [];
    const outlineItems: string[] = [];

    for (let i = 0; i < layout.trees.length; i += 1) {
      const t = layout.trees[i];
      const [tx, ty] = t.position;
      const geom = computeTreeCanopyLobes(tx, ty, t.radius, i, t.kind);
      const sx = tx + geom.shadowDx;
      const sy = ty + geom.shadowDy;
      for (let li = 0; li < geom.lobes.length; li += 1) {
        const lobe = geom.lobes[li];
        shadowItems.push(`<circle cx="${fmt(sx + lobe.dx)}" cy="${fmt(sy + lobe.dy)}" r="${fmt(lobe.r)}"/>`);
        if (t.kind === 'avenue') {
          aveItems.push(`<circle cx="${fmt(tx + lobe.dx)}" cy="${fmt(ty + lobe.dy)}" r="${fmt(lobe.r * 1.02)}"/>`);
        } else {
          midItems.push(`<circle cx="${fmt(tx + lobe.dx)}" cy="${fmt(ty + lobe.dy)}" r="${fmt(lobe.r * 1.04)}"/>`);
        }
        if (lobe.tone === 'dark') {
          darkItems.push(`<circle cx="${fmt(tx + lobe.dx)}" cy="${fmt(ty + lobe.dy)}" r="${fmt(lobe.r * 0.88)}"/>`);
        } else if (lobe.tone === 'light') {
          lightItems.push(`<circle cx="${fmt(tx + lobe.dx)}" cy="${fmt(ty + lobe.dy)}" r="${fmt(lobe.r * 0.82)}"/>`);
        }
      }
      lightItems.push(
        `<circle cx="${fmt(tx + geom.highlightDx)}" cy="${fmt(ty + geom.highlightDy)}" r="${fmt(geom.highlightR)}"/>`,
      );
      outlineItems.push(
        `<circle cx="${fmt(tx)}" cy="${fmt(ty)}" r="${fmt(Math.max(0.55, t.radius * 0.98))}"/>`,
      );
    }

    const treeGroups: string[] = [];
    if (shadowItems.length > 0) treeGroups.push(`<g fill="${tShadow}">${shadowItems.join('')}</g>`);
    if (midItems.length > 0) treeGroups.push(`<g fill="${tMid}">${midItems.join('')}</g>`);
    if (aveItems.length > 0) treeGroups.push(`<g fill="${tAve}">${aveItems.join('')}</g>`);
    if (darkItems.length > 0) treeGroups.push(`<g fill="${tDark}">${darkItems.join('')}</g>`);
    if (lightItems.length > 0) treeGroups.push(`<g fill="${tLight}">${lightItems.join('')}</g>`);
    if (outlineItems.length > 0) {
      treeGroups.push(
        `<g fill="none" stroke="${tStroke}" stroke-opacity="0.28" stroke-width="${baseTreeSw}">${outlineItems.join('')}</g>`,
      );
    }
    if (treeGroups.length > 0) {
      parts.push(`<g id="street-trees">${treeGroups.join('')}</g>`);
    }
  }

  // 7. Multi-ring stone fortifications (`walls`, falling back gracefully to `wall`; strictly omitted when empty)
  if (wallRings.length > 0) {
    const allWallItems: string[] = [];

    for (let wi = 0; wi < wallRings.length; wi += 1) {
      const wall = wallRings[wi];
      const role = resolveWallRingRole(wall, wi, wallRings.length);
      const style = resolveWallRoleStyle(role, palette);
      const thickness = Math.max(1.8 * unitScale + 1.1, (wall.thickness || 7) * style.thicknessMult);
      const hasRiverSegments = Array.isArray(wall.segments) && wall.segments.some((s) => s.length >= 2);
      const rawSegments = resolveWallDrawSegments(wall, thickness, unitScale);
      const wallAmp = clampVal(0.48 * unitScale, 0.2, 0.62);
      const segments = rawSegments.map((seg, si) =>
        jitterPolyline(seg, `wall_${role}_${si}_${seg.length}`, wallAmp, 16, false),
      );
      const bastions =
        wall.bastions && wall.bastions.length > 0
          ? wall.bastions
          : hasRiverSegments
            ? []
            : selectWallBastionPoints(wall.outerRing, wall.gates, thickness, unitScale);
      const ringItems: string[] = [];
      const wShX = 2.4 * unitScale;
      const wShY = 2.9 * unitScale;

      if (segments.length > 0) {
        const wallD = segments.map((s) => linePathSvg(s, fmt)).filter(Boolean).join('');
        const shadowD = segments
          .map((s) => linePathSvg(s.map((p) => [p[0] + wShX, p[1] + wShY] as Vec2), fmt))
          .filter(Boolean)
          .join('');
        if (shadowD) {
          ringItems.push(
            `<path d="${shadowD}" fill="none" stroke="${safeColor(palette.wallShadow, 'rgba(54,40,26,0.24)')}" stroke-width="${fmt(thickness + Math.max(0.8, 2.6 * unitScale))}" stroke-linejoin="round"/>`,
          );
        }
        if (wallD) {
          const dashStr = style.isPalace
            ? `${fmt(Math.max(1.5, 5.4 * unitScale))} ${fmt(Math.max(1.2, 3.0 * unitScale))}`
            : `${fmt(Math.max(1.3, 3.8 * unitScale))} ${fmt(Math.max(1.3, 3.8 * unitScale))}`;
          ringItems.push(
            `<path d="${wallD}" fill="none" stroke="${safeColor(style.outer, '#4e3d2e')}" stroke-width="${fmt(thickness + Math.max(0.55, 1.45 * unitScale))}" stroke-linejoin="round"/>`,
            `<path d="${wallD}" fill="none" stroke="${safeColor(style.core, '#8f775e')}" stroke-width="${fmt(Math.max(0.95, thickness - Math.max(0.28, 0.55 * unitScale)))}" stroke-linejoin="round"/>`,
            `<path d="${wallD}" fill="none" stroke="${safeColor(style.crest, '#c4b296')}" stroke-opacity="0.72" stroke-width="${fmt(Math.max(0.32, thickness * (style.isPalace ? 0.24 : 0.18)))}" stroke-dasharray="${dashStr}" stroke-linejoin="round"/>`,
          );
        }
      }

      const bastionR = Math.max(1.5, thickness * (style.isInner ? 0.68 : 0.62));
      const bShX = 1.9 * unitScale;
      const bShY = 2.1 * unitScale;
      const tFill = safeColor(style.towerFill, '#baa688');
      const tStroke = safeColor(style.towerStroke, '#47301c');
      const wShadow = safeColor(palette.wallShadow, 'rgba(58,38,20,0.28)');
      const crestColor = safeColor(style.crest, '#7b5f42');
      const tSw = fmt(Math.max(0.38, 1.35 * unitScale));

      for (const [bx, by] of bastions) {
        if (style.isPalace) {
          const sq = bastionR * 1.02;
          ringItems.push(
            `<rect x="${fmt(bx - sq + bShX)}" y="${fmt(by - sq + bShY)}" width="${fmt(sq * 2)}" height="${fmt(sq * 2)}" fill="${wShadow}"/>`,
            `<rect x="${fmt(bx - sq)}" y="${fmt(by - sq)}" width="${fmt(sq * 2)}" height="${fmt(sq * 2)}" fill="${tFill}" stroke="${tStroke}" stroke-width="${tSw}"/>`,
            `<rect x="${fmt(bx - sq * 0.54)}" y="${fmt(by - sq * 0.54)}" width="${fmt(sq * 1.08)}" height="${fmt(sq * 1.08)}" fill="none" stroke="${crestColor}" stroke-width="${fmt(Math.max(0.3, 1.0 * unitScale))}"/>`,
          );
        } else {
          ringItems.push(
            `<circle cx="${fmt(bx + bShX)}" cy="${fmt(by + bShY)}" r="${fmt(bastionR)}" fill="${wShadow}"/>`,
            `<circle cx="${fmt(bx)}" cy="${fmt(by)}" r="${fmt(bastionR)}" fill="${tFill}" stroke="${tStroke}" stroke-width="${tSw}"/>`,
          );
          if (style.isInner) {
            ringItems.push(
              `<circle cx="${fmt(bx)}" cy="${fmt(by)}" r="${fmt(bastionR * 0.54)}" fill="none" stroke="${crestColor}" stroke-width="${fmt(Math.max(0.28, 0.92 * unitScale))}"/>`,
            );
          }
        }
      }

      const span = Math.max(5.2, Math.max(12.5 * unitScale, thickness * 1.48));
      const towerR = Math.max(2.35, thickness * (style.isInner ? 0.72 : 0.66));
      const railGap = Math.max(0.8, 2.4 * unitScale);
      for (const gate of wall.gates) {
        const deg = (gate.angle * 180) / Math.PI;
        const accent = safeColor(
          gate.kind === 'rail_gate'
            ? palette.railGateAccent
            : gate.kind === 'harbor_gate'
              ? palette.harborGateAccent
              : style.isPalace
                ? palette.palaceWallCrest
                : palette.gateStroke,
          '#4c331e',
        );
        const extraMark =
          gate.kind === 'rail_gate'
            ? `<path d="M${fmt(-towerR * 1.35)},${fmt(-railGap)}L${fmt(towerR * 1.35)},${fmt(-railGap)}M${fmt(-towerR * 1.35)},${fmt(railGap)}L${fmt(towerR * 1.35)},${fmt(railGap)}" fill="none" stroke="${accent}" stroke-width="${fmt(Math.max(0.35, 1.25 * unitScale))}" stroke-linecap="round"/>`
            : gate.kind === 'harbor_gate'
              ? `<path d="M${fmt(towerR * 0.2)},${fmt(-span * 0.45)}L${fmt(towerR * 0.9)},0L${fmt(towerR * 0.2)},${fmt(span * 0.45)}" fill="none" stroke="${accent}" stroke-width="${fmt(Math.max(0.35, 1.25 * unitScale))}" stroke-linecap="round" stroke-linejoin="round"/>`
              : '';
        const towerShapes = style.isPalace
          ? `<rect x="${fmt(-towerR * 1.05)}" y="${fmt(-span - towerR * 1.05)}" width="${fmt(towerR * 2.1)}" height="${fmt(towerR * 2.1)}" fill="${tFill}" stroke="${tStroke}" stroke-width="${tSw}"/>` +
            `<rect x="${fmt(-towerR * 1.05)}" y="${fmt(span - towerR * 1.05)}" width="${fmt(towerR * 2.1)}" height="${fmt(towerR * 2.1)}" fill="${tFill}" stroke="${tStroke}" stroke-width="${tSw}"/>`
          : `<circle cx="0" cy="${fmt(-span)}" r="${fmt(towerR)}" fill="${tFill}" stroke="${tStroke}" stroke-width="${tSw}"/>` +
            `<circle cx="0" cy="${fmt(span)}" r="${fmt(towerR)}" fill="${tFill}" stroke="${tStroke}" stroke-width="${tSw}"/>`;
        const jambHalfY = Math.max(1.5, span - towerR * 0.72);
        ringItems.push(
          `<g id="street-gate-${sanitizeSvgId(gate.id)}" data-gate-kind="${escapeXmlAttr(gate.kind)}" transform="translate(${fmt(gate.position[0])},${fmt(gate.position[1])}) rotate(${fmt(deg)})">` +
            `<path d="M${fmt(-towerR * 0.65)},${fmt(-jambHalfY)}L${fmt(towerR * 0.65)},${fmt(-jambHalfY)}M${fmt(-towerR * 0.65)},${fmt(jambHalfY)}L${fmt(towerR * 0.65)},${fmt(jambHalfY)}" fill="none" stroke="${safeColor(style.outer, '#4e3d2e')}" stroke-width="${fmt(Math.max(0.28, 0.85 * unitScale))}"/>` +
            `${towerShapes}` +
            `<path d="M${fmt(-towerR * 0.55)},${fmt(-span + towerR * 0.5)}Q${fmt(towerR * 0.48)},0 ${fmt(-towerR * 0.55)},${fmt(span - towerR * 0.5)}" fill="none" stroke="${accent}" stroke-width="${fmt(Math.max(0.55, 2.0 * unitScale))}" stroke-linecap="round"/>` +
            `${extraMark}</g>`,
        );
      }

      if (Array.isArray(wall.watergateTowers) && wall.watergateTowers.length > 0) {
        const wtR = Math.max(2.2, thickness * 0.95);
        for (const [wx, wy] of wall.watergateTowers) {
          ringItems.push(
            `<g data-watergate-tower="true">` +
              `<circle cx="${fmt(wx + bShX * 1.15)}" cy="${fmt(wy + bShY * 1.15)}" r="${fmt(wtR * 1.06)}" fill="${wShadow}"/>` +
              `<circle cx="${fmt(wx)}" cy="${fmt(wy)}" r="${fmt(wtR)}" fill="${tFill}" stroke="${tStroke}" stroke-width="${fmt(Math.max(0.42, 1.35 * unitScale))}"/>` +
              `<circle cx="${fmt(wx)}" cy="${fmt(wy)}" r="${fmt(wtR * 0.54)}" fill="${crestColor}" fill-opacity="0.72" stroke="${tStroke}" stroke-opacity="0.65" stroke-width="${fmt(Math.max(0.24, 0.75 * unitScale))}"/>` +
              `<circle cx="${fmt(wx - wtR * 0.14)}" cy="${fmt(wy - wtR * 0.14)}" r="${fmt(Math.max(0.45, wtR * 0.18))}" fill="#e8dec5"/>` +
              `</g>`,
          );
        }
      }

      if (ringItems.length > 0) {
        allWallItems.push(
          `<g id="street-wall-ring-${wi}" data-ring-role="${escapeXmlAttr(role)}">${ringItems.join('')}</g>`,
        );
      }
    }

    if (allWallItems.length > 0) {
      parts.push(`<g id="street-wall">${allWallItems.join('')}</g>`);
    }
  }

  // 7b. Dedicated elevated monumental bridges / viaducts / grand avenues SVG layer
  if (layout.streets.length > 0) {
    const monSvg = buildMonumentalStreetsSvg(
      layout.streets,
      p11,
      theme,
      fmt,
      unitScale,
      options.showLabels !== false,
    );
    if (monSvg) {
      parts.push(monSvg);
    }
  }

  // 8. Global Zero-Overlap Typography Solver (Landmarks + Vertical Links + District Labels)
  const labelSolution = solveMegacityLabels(layout, {
    sceneWidth: options.sceneWidth,
    sceneHeight: options.sceneHeight,
    scaleComp: 1,
    nameOverrides: options.landmarkNameOverrides,
  });

  const showLabels = options.showLabels !== false;
  const labelSvgParts: string[] = [];

  // 8a. Crisp classical serif district labels with generous soft parchment halo
  if (showLabels && labelSolution.districts.length > 0) {
    const distFamily = escapeXmlAttr(
      theme.id === 'modern-atlas'
        ? theme.typography.sansFamily
        : CLASSICAL_SERIF_FONT,
    );
    const distFill = safeColor(palette.districtLabelFill, 'rgba(66,44,26,0.88)');
    const distHalo = safeColor(palette.districtLabelHalo, 'rgba(241,232,212,0.88)');
    const distItems = labelSolution.districts.map((dl, idx) => {
      const tracking = fmt(resolveDistrictLabelTracking(dl.label.name, 1));
      const zoneAttr = dl.label.zoneArchetype
        ? ` data-zone-archetype="${escapeXmlAttr(dl.label.zoneArchetype)}"`
        : '';
      return `<text id="street-district-${idx}" data-district-kind="${escapeXmlAttr(dl.label.kind)}"${zoneAttr} x="${fmt(dl.position[0])}" y="${fmt(dl.position[1])}" text-anchor="middle" dominant-baseline="central" font-family="${distFamily}" font-size="${fmt(dl.fontSize)}" font-weight="700" letter-spacing="${tracking}" fill="${distFill}" stroke="${distHalo}" stroke-width="4.8" stroke-linejoin="round" paint-order="stroke">${escapeXmlAttr(dl.label.name)}</text>`;
    });
    labelSvgParts.push(`<g id="street-district-labels">${distItems.join('')}</g>`);
  }

  // 8b. 16-Category Copperplate Hand-Inked Architectural Landmarks (ZERO plastic sticker badges!)
  const landmarks = layout.landmarks ?? [];
  if (landmarks.length > 0) {
    const orderedLandmarks = [...landmarks].sort(
      (a, b) => landmarkSizeOrder(a.size) - landmarkSizeOrder(b.size) || a.id.localeCompare(b.id),
    );
    const lmItems: string[] = [];
    const labelFontFamily = escapeXmlAttr(
      theme.id === 'modern-atlas'
        ? theme.typography.sansFamily
        : CLASSICAL_SERIF_FONT,
    );

    for (const lm of orderedLandmarks) {
      const colors = resolveLandmarkColors(lm, palette, theme);
      const [shX, shY] = landmarkShadowOffset(lm.size, unitScale);
      const wingShades = deriveLandmarkPitchedShades(colors.wingRoof, theme.id, palette.isUnderworld);
      const mainShades = deriveLandmarkPitchedShades(colors.roof, theme.id, palette.isUnderworld);
      const pieces: string[] = [];

      if (lm.courtyard && lm.courtyard.length >= 3) {
        const dash = lm.category === 'black_market' ? ' stroke-dasharray="4 3"' : '';
        const cStroke = safeColor(
          lm.size === 'monumental' || lm.category === 'palace' || lm.category === 'black_market'
            ? colors.accent
            : palette.landmarkCourtyardStroke,
          '#735638',
        );
        pieces.push(
          `<polygon data-landmark-part="courtyard" points="${polyPointsSvg(lm.courtyard, fmt)}" fill="${safeColor(colors.courtyard, '#e4d7b8')}" stroke="${cStroke}" stroke-width="${lm.size === 'monumental' ? '1.85' : '1.35'}" stroke-linejoin="round"${dash}/>`,
        );
      }

      if (lm.wings && lm.wings.length > 0) {
        for (const wing of lm.wings) {
          if (wing.length < 3) continue;
          const wingFacets = computePitchedRoofFacets(wing);
          pieces.push(
            `<polygon data-landmark-part="wing-shadow" points="${polyPointsSvg(wing, fmt, shX * 0.72, shY * 0.72)}" fill="${safeColor(palette.buildingShadow, 'rgba(68,46,24,0.24)')}"/>`,
            `<polygon data-landmark-part="wing" points="${polyPointsSvg(wing, fmt)}" fill="${safeColor(wingShades.lit, '#8f5b3a')}" stroke="${safeColor(palette.buildingStroke, '#4a321e')}" stroke-width="1.15" stroke-linejoin="round"/>`,
          );
          if (wingFacets.shadedPoly && wingFacets.shadedPoly.length >= 3) {
            pieces.push(
              `<polygon points="${polyPointsSvg(wingFacets.shadedPoly, fmt)}" fill="${safeColor(wingShades.shaded, '#74482c')}"/>`,
            );
          }
          if (wingFacets.ridge) {
            pieces.push(
              `<line x1="${fmt(wingFacets.ridge[0][0])}" y1="${fmt(wingFacets.ridge[0][1])}" x2="${fmt(wingFacets.ridge[1][0])}" y2="${fmt(wingFacets.ridge[1][1])}" stroke="${safeColor(wingShades.crest, 'rgba(255,248,232,0.5)')}" stroke-width="0.9" stroke-linecap="round"/>`,
            );
          }
        }
      }

      if (lm.footprint.length >= 3) {
        pieces.push(
          buildArticulatedLandmarkSvg(
            lm,
            colors,
            mainShades,
            wingShades,
            palette,
            theme,
            shX,
            shY,
            fmt,
          ),
        );
      }

      lmItems.push(
        `<g id="street-landmark-${sanitizeSvgId(lm.id)}" data-landmark-id="${escapeXmlAttr(lm.id)}" data-entity-id="${escapeXmlAttr(lm.entityId)}" data-landmark-category="${escapeXmlAttr(lm.category)}" data-landmark-size="${escapeXmlAttr(lm.size)}">${pieces.join('')}</g>`,
      );
    }

    parts.push(`<g id="street-landmarks">${lmItems.join('')}</g>`);

    // ZERO engineering leader lines & ZERO rectangular callout boxes — classical serif titles with wide soft parchment halo!
    if (showLabels && labelSolution.landmarks.length > 0) {
      const fill = safeColor(palette.landmarkLabelFill, '#2c1c0f');
      const halo = safeColor(palette.landmarkLabelHalo, 'rgba(241,232,212,0.88)');
      const lmLabelItems: string[] = [];
      for (const item of labelSolution.landmarks) {
        lmLabelItems.push(
          `<text id="street-landmark-label-${sanitizeSvgId(item.landmark.id)}" data-landmark-id="${escapeXmlAttr(item.landmark.id)}" x="${fmt(item.anchor[0])}" y="${fmt(item.anchor[1])}" text-anchor="middle" dominant-baseline="central" font-family="${labelFontFamily}" font-size="${fmt(item.fontSize)}" font-weight="${item.fontWeight}" fill="${fill}" stroke="${halo}" stroke-width="4.8" stroke-linejoin="round" paint-order="stroke">${escapeXmlAttr(item.displayName)}</text>`,
        );
      }
      labelSvgParts.push(`<g id="street-landmark-labels">${lmLabelItems.join('')}</g>`);
    }
  }

  // 9. Vertical Connectivity Facilities (`stairway` / `elevator` / `ramp` / `portal`)
  if (labelSolution.verticalLinks.length > 0) {
    const linkItems: string[] = [];
    const sansFont = escapeXmlAttr(theme.typography.sansFamily);
    for (const placedLink of labelSolution.verticalLinks) {
      const link = placedLink.link;
      const [lx, ly] = link.position;
      const r = placedLink.iconRadius;
      const accent = safeColor(resolveVerticalLinkColor(link.kind, palette, theme), '#b45309');
      const bg = safeColor(palette.verticalLinkBg, '#fbf5e6');
      const stroke = safeColor(palette.verticalLinkStroke, '#593d23');
      const textFill = safeColor(palette.verticalLinkText, '#2c1b0e');
      let shapeSvg = '';

      if (link.kind === 'elevator') {
        const cage = r * 0.46;
        shapeSvg =
          `<polygon points="0,${fmt(-r * 1.15)} ${fmt(r * 1.15)},0 0,${fmt(r * 1.15)} ${fmt(-r * 1.15)},0" fill="${bg}" stroke="${accent}" stroke-width="1.7"/>` +
          `<rect x="${fmt(-cage)}" y="${fmt(-cage)}" width="${fmt(cage * 2)}" height="${fmt(cage * 2)}" fill="none" stroke="${stroke}" stroke-width="1.1"/>` +
          `<path d="M${fmt(-cage)},${fmt(-cage)}L${fmt(cage)},${fmt(cage)}M${fmt(cage)},${fmt(-cage)}L${fmt(-cage)},${fmt(cage)}" fill="none" stroke="${stroke}" stroke-width="1"/>`;
      } else if (link.kind === 'portal') {
        const sp = r * 0.42;
        shapeSvg =
          `<circle cx="0" cy="0" r="${fmt(r * 1.35)}" fill="${accent}" fill-opacity="0.2"/>` +
          `<circle cx="0" cy="0" r="${fmt(r)}" fill="${bg}" stroke="${accent}" stroke-width="1.75"/>` +
          `<circle cx="0" cy="0" r="${fmt(r * 0.64)}" fill="none" stroke="${accent}" stroke-width="1.1" stroke-dasharray="2.6 2.2"/>` +
          `<polygon points="0,${fmt(-sp)} ${fmt(sp * 0.35)},${fmt(-sp * 0.35)} ${fmt(sp)},0 ${fmt(sp * 0.35)},${fmt(sp * 0.35)} 0,${fmt(sp)} ${fmt(-sp * 0.35)},${fmt(sp * 0.35)} ${fmt(-sp)},0 ${fmt(-sp * 0.35)},${fmt(-sp * 0.35)}" fill="${accent}"/>`;
      } else if (link.kind === 'ramp') {
        shapeSvg =
          `<rect x="${fmt(-r)}" y="${fmt(-r * 0.88)}" width="${fmt(r * 2)}" height="${fmt(r * 1.76)}" rx="3.5" fill="${bg}" stroke="${accent}" stroke-width="1.7"/>` +
          `<polygon points="${fmt(-r * 0.58)},${fmt(r * 0.42)} ${fmt(r * 0.58)},${fmt(-r * 0.38)} ${fmt(r * 0.58)},${fmt(r * 0.42)}" fill="none" stroke="${accent}" stroke-width="1.4" stroke-linejoin="round"/>`;
      } else {
        let treadsD = '';
        for (let s = 0; s < 4; s += 1) {
          const sy = -r * 0.52 + s * (r * 0.34);
          const half = r * (0.44 + s * 0.06);
          treadsD += `M${fmt(-half)},${fmt(sy)}L${fmt(half)},${fmt(sy)}`;
        }
        shapeSvg =
          `<rect x="${fmt(-r * 0.95)}" y="${fmt(-r * 0.95)}" width="${fmt(r * 1.9)}" height="${fmt(r * 1.9)}" rx="3.5" fill="${bg}" stroke="${accent}" stroke-width="1.7"/>` +
          `<path d="${treadsD}" fill="none" stroke="${stroke}" stroke-width="1.2" stroke-linecap="round"/>`;
      }

      const [px, py] = placedLink.pillCenter;
      const pillW = placedLink.pillWidth;
      const pillH = placedLink.pillHeight;

      linkItems.push(
        `<g id="street-vlink-${sanitizeSvgId(link.id)}" data-vlink-kind="${escapeXmlAttr(link.kind)}" data-vlink-dir="${escapeXmlAttr(link.direction)}" data-to-layer="${escapeXmlAttr(link.toLayerId)}">` +
          `<g transform="translate(${fmt(lx)},${fmt(ly)})">${shapeSvg}</g>` +
          (showLabels
            ? `<rect x="${fmt(px - pillW * 0.5)}" y="${fmt(py - pillH * 0.5)}" width="${fmt(pillW)}" height="${fmt(pillH)}" rx="${fmt(pillH * 0.45)}" fill="${bg}" fill-opacity="0.92" stroke="${accent}" stroke-width="1.1"/>` +
              `<text x="${fmt(px)}" y="${fmt(py)}" text-anchor="middle" dominant-baseline="central" font-family="${sansFont}" font-size="9.2" font-weight="600" fill="${textFill}">${escapeXmlAttr(placedLink.caption)}</text>`
            : '') +
          `</g>`,
      );
    }
    parts.push(`<g id="street-vertical-links">${linkItems.join('')}</g>`);
  }

  // 10. Tangent-Aligned Upright Curved Street Names `<text transform="translate(...) rotate(...)">`
  if (showLabels && layout.streets.length > 0) {
    const streetLabels = computeStreetLabelPlacements(
      layout.streets,
      labelSolution.obstacleBoxes,
      labelSolution.landmarkCenters,
      1,
      labelSolution.obstacleField,
    );
    if (streetLabels.length > 0) {
      const streetFamily = escapeXmlAttr(
        theme.id === 'modern-atlas'
          ? theme.typography.sansFamily
          : CLASSICAL_SERIF_FONT,
      );
      const fill = safeColor(palette.streetLabelFill, '#422c19');
      const halo = safeColor(palette.streetLabelHalo, 'rgba(241,232,212,0.88)');
      const nameItems = streetLabels.map(
        (sl) =>
          `<text id="street-name-${sanitizeSvgId(sl.streetId)}" data-street-id="${escapeXmlAttr(sl.streetId)}" data-landmark-street="${sl.isLandmarkStreet ? 'true' : 'false'}" transform="translate(${fmt(sl.position[0])},${fmt(sl.position[1])}) rotate(${fmt(sl.angleDeg)})" text-anchor="middle" dominant-baseline="central" font-family="${streetFamily}" font-size="${fmt(sl.fontSize)}" font-weight="${sl.isLandmarkStreet ? '600' : '500'}" font-style="italic" fill="${fill}" fill-opacity="${sl.isLandmarkStreet ? '0.96' : '0.86'}" stroke="${halo}" stroke-width="4.0" stroke-linejoin="round" paint-order="stroke">${escapeXmlAttr(sl.name)}</text>`,
      );
      labelSvgParts.push(`<g id="street-names">${nameItems.join('')}</g>`);
    }
  }

  return {
    geometrySvg: parts.join(''),
    labelsSvg: labelSvgParts.join(''),
  };
}

export function buildStreetLayoutSvg(
  layout: StreetLayoutScene,
  theme: ThemeTokens,
  fmt: (n: number) => string,
  options: BuildStreetLayoutSvgOptions = {},
): string {
  const { geometrySvg, labelsSvg } = buildStreetLayoutSvgParts(layout, theme, fmt, options);
  return geometrySvg + labelsSvg;
}
