/**
 * World Map Studio — City Street Layout — Pure-Vector SVG Primitives, Composite Landmarks & Layers 0–5 Emitters
 *
 * Pure TypeScript, zero React dependencies.
 */

import type {
  RenderedCityLandmark,
  StreetBlockZone,
  StreetSegment,
  ThemeTokens,
  Vec2,
} from '../../schema';
import { offsetPolyline, sampleRouteAlongArc, smoothRoutePolyline } from '../drawRoutes';
import {
  getPreparedStreetNetwork,
  type PreparedCasedStreetTier,
  type StreetSvgPassContext,
} from './caches';
import {
  computeBridgeCutwaterPiers,
  computeBridgeDimensions,
  computeDockedSailboats,
  computeFarmFurrowControl,
  computeFarmHedgerowDots,
  computeFarmOrchardTrees,
  computeFarmsteadBuildings,
  computeMonumentalBridgeGeometry,
  computeQuayMasonryDetails,
  computeSandbarStipples,
  computeTreeCanopySilhouette,
  computeWaterRippleSegments,
  extractWaterLandShorelines,
  isElevatedMonumentalStreet,
} from './geometry/featureGeometry';
import { buildArticulatedLandmarkPlan, buildLandmarkPrecinctDetails } from './geometry/landmarkPlans';
import { blendHexColors, CLASSICAL_SERIF_FONT } from './geometry/lod';
import { jitterClosedRing, jitterPolyline, orientRingForNonZero } from './geometry/ringMath';
import {
  computePitchedRoofFacets,
  computeRoofTileHatchSegments,
  type PitchedRoofShadingColors,
} from './geometry/roofGeometry';
import {
  clampVal,
  deriveLandmarkPitchedShades,
  deterministicHash,
  isUpperTieredCitadel,
  resolveCitadelPlinthStyle,
  resolveLandmarkColors,
  resolveZoneBlockFill,
  safeColor,
  type LandmarkVisualStyle,
  type StreetLayoutPalette,
  type WallCourtyardThemeColors,
} from './palette';
import {
  computeCitadelPlinthGeometry,
  computeFarmFurrows,
  computeParkTreeDots,
  computePolygonBounds,
  computePolygonCentroid,
  computeTerraceCliffHachures,
  expandRingOutward,
  isCitadelPlinthBlock,
  isSoftVillageYardBlock,
  normalizeClosedRing,
  normalizeUprightAngleRad,
  resolveLandmarkCenter,
} from './sharedGeometry';
import { computeMoatCausewaySpan, resolveMoatRings } from './wallsAndGates';

/* -------------------------------------------------------------------------- */
/* 100% Headless True-Vector SVG Builder (`<g id="layer-street-layout">`)     */
/* -------------------------------------------------------------------------- */

export function polyPathSvg(ring: readonly Vec2[], fmt: (n: number) => string): string {
  if (ring.length < 3) return '';
  let d = `M${fmt(ring[0][0])},${fmt(ring[0][1])}`;
  for (let i = 1; i < ring.length; i += 1) {
    d += `L${fmt(ring[i][0])},${fmt(ring[i][1])}`;
  }
  return `${d}Z`;
}

export function polyPathOffsetSvg(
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

export function polyPointsSvg(
  ring: readonly Vec2[],
  fmt: (n: number) => string,
  ox = 0,
  oy = 0,
): string {
  if (ring.length < 3) return '';
  return ring.map((p) => `${fmt(p[0] + ox)},${fmt(p[1] + oy)}`).join(' ');
}

export function linePathSvg(pts: readonly Vec2[], fmt: (n: number) => string): string {
  if (pts.length < 2) return '';
  let d = `M${fmt(pts[0][0])},${fmt(pts[0][1])}`;
  for (let i = 1; i < pts.length; i += 1) {
    d += `L${fmt(pts[i][0])},${fmt(pts[i][1])}`;
  }
  return d;
}

export function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function sanitizeSvgId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_');
  return /^[a-zA-Z_]/.test(cleaned) ? cleaned : `id_${cleaned}`;
}

function buildCitadelPlinthBlockSvg(
  blk: StreetBlockZone,
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
  unitScale: number,
  fmt: (n: number) => string,
): string {
  const polyD = polyPathSvg(blk.polygon, fmt);
  if (!polyD) return '';
  const style = resolveCitadelPlinthStyle(palette, theme);
  const geom = computeCitadelPlinthGeometry(blk.polygon, unitScale);
  const shD = polyPathOffsetSvg(blk.polygon, 3.6 * unitScale, 4.2 * unitScale, fmt);
  const stepD = polyPathSvg(geom.innerStep, fmt);
  const capD = polyPathSvg(geom.capRing, fmt);
  const ticksD = geom.batterTicks
    .map((tk) => `M${fmt(tk[0][0])},${fmt(tk[0][1])}L${fmt(tk[1][0])},${fmt(tk[1][1])}`)
    .join('');
  const coursesD = geom.ashlarCourses
    .map((seg) => `M${fmt(seg[0][0])},${fmt(seg[0][1])}L${fmt(seg[1][0])},${fmt(seg[1][1])}`)
    .join('');
  const label = (blk.name && blk.name.trim()) || '二层台地石砌基座';
  const family = escapeXmlAttr(
    theme.id === 'modern-atlas' ? theme.typography.sansFamily : CLASSICAL_SERIF_FONT,
  );
  const fontSize = clampVal(geom.minSpan * 0.085, 7.5, 11.2);
  const labelSvg =
    geom.minSpan >= 28 * unitScale
      ? `<text x="${fmt(geom.centroid[0])}" y="${fmt(geom.centroid[1])}" text-anchor="middle" dominant-baseline="central" font-family="${family}" font-size="${fmt(fontSize)}" font-weight="600" fill="${safeColor(style.labelFill, '#4a3a28')}" fill-opacity="0.88" stroke="${safeColor(style.labelHalo, 'rgba(235,226,208,0.86)')}" stroke-width="${fmt(Math.max(2.2, fontSize * 0.32))}" stroke-linejoin="round" paint-order="stroke">${escapeXmlAttr(label)}</text>`
      : '';

  return (
    `<g id="street-block-${sanitizeSvgId(blk.id)}" data-block-kind="${escapeXmlAttr(blk.kind)}" data-block-plinth="true">` +
    (shD ? `<path d="${shD}" fill="${safeColor(style.shadow, 'rgba(64,48,30,0.28)')}" fill-rule="nonzero"/>` : '') +
    `<path d="${polyD}" fill="${safeColor(style.baseFill, '#c9beaa')}" fill-rule="nonzero"/>` +
    (ticksD
      ? `<path d="${ticksD}" fill="none" stroke="${safeColor(style.hatchStroke, 'rgba(92,74,52,0.24)')}" stroke-width="${fmt(Math.max(0.42, 0.85 * unitScale))}" stroke-linecap="round"/>`
      : '') +
    (stepD
      ? `<path d="${stepD}" fill="${safeColor(style.stepFill, '#d6ccb9')}" fill-rule="nonzero"/>`
      : '') +
    (coursesD
      ? `<path d="${coursesD}" fill="none" stroke="${safeColor(style.hatchStroke, 'rgba(92,74,52,0.24)')}" stroke-width="${fmt(Math.max(0.32, 0.62 * unitScale))}" stroke-linecap="round"/>`
      : '') +
    (stepD
      ? `<path d="${stepD}" fill="none" stroke="${safeColor(style.innerStroke, '#8d7a60')}" stroke-width="${fmt(Math.max(0.55, 1.15 * unitScale))}" stroke-linejoin="round"/>`
      : '') +
    (capD
      ? `<path d="${capD}" fill="none" stroke="${safeColor(style.innerStroke, '#8d7a60')}" stroke-opacity="0.44" stroke-width="${fmt(Math.max(0.35, 0.72 * unitScale))}" stroke-linejoin="round"/>`
      : '') +
    `<path d="${polyD}" fill="none" stroke="${safeColor(style.outerStroke, '#6e5c45')}" stroke-width="${fmt(Math.max(0.85, 1.75 * unitScale))}" stroke-linejoin="round"/>` +
    labelSvg +
    `</g>`
  );
}

export function buildMonumentalStreetsSvg(
  streets: readonly StreetSegment[],
  p11: WallCourtyardThemeColors,
  theme: ThemeTokens,
  fmt: (n: number) => string,
  unitScale = 1,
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
    if (cleanName && geom.totalLength >= 24) {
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

export function buildArticulatedLandmarkSvg(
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
      const hatchSegs = computeRoofTileHatchSegments(facets.ridge, facets.shadedPoly, vol.poly, {
        minRidgeLen: 3.0,
        stepSpacing: 3.8,
        maxSteps: 7,
        maxHatchLen: 3.4,
        ridgeLenFraction: 0.24,
      });
      if (hatchSegs.length > 0) {
        let hD = '';
        for (let s = 0; s < hatchSegs.length; s += 1) {
          hD += `M${fmt(hatchSegs[s][0][0])},${fmt(hatchSegs[s][0][1])}L${fmt(hatchSegs[s][1][0])},${fmt(hatchSegs[s][1][1])}`;
        }
        out.push(`<path d="${hD}" fill="none" stroke="${fineHatch}" stroke-width="0.42" stroke-linecap="round"/>`);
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

/** SVG Pass 0–2: Underworld/citadel substrate, micro-contours, organic farms, gate suburbs & urban blocks. */
export function appendCitySubstrateAndBlocksSvg(svg: StreetSvgPassContext): void {
  const { layout, theme, fmt, palette, unitScale, lod, parts, suburbZones, hasExplicitTrees, p11 } = svg;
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
    const farmFurrowW = fmt(Math.max(0.28, 0.48 * unitScale));
    const farmAmp = clampVal(0.45 * unitScale, 0.18, 0.55);
    const thatchLit = theme.isDark ? '#706046' : '#c9ad78';
    const thatchShade = theme.isDark ? '#544734' : '#a88c5c';
    const barnLit = theme.isDark ? '#5e4f3c' : '#b28e64';
    const barnShade = theme.isDark ? '#463a2c' : '#94734d';
    const fsShadow = safeColor(palette.buildingShadow, 'rgba(64,48,34,0.14)');
    const fsStroke = safeColor(palette.buildingStroke, '#5c4530');
    const fsRidgeCol = theme.isDark ? 'rgba(220,200,156,0.45)' : 'rgba(250,240,214,0.65)';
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
      const furrows = computeFarmFurrows(blk.polygon, Math.max(5.0, 7.2 * Math.max(0.7, unitScale)));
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
      const farmsteads = computeFarmsteadBuildings(blk.polygon, blk.id, unitScale);
      if (farmsteads.length > 0) {
        const fsShX = 1.4 * unitScale;
        const fsShY = 1.7 * unitScale;
        for (const fs of farmsteads) {
          const facets = computePitchedRoofFacets(fs.polygon, fs.ridgeAngle);
          const shD = polyPathOffsetSvg(fs.polygon, fsShX, fsShY, fmt);
          const bD = polyPathSvg(fs.polygon, fmt);
          const sdD = facets.shadedPoly && facets.shadedPoly.length >= 3 ? polyPathSvg(facets.shadedPoly, fmt) : '';
          const rgSvg = facets.ridge
            ? `<line x1="${fmt(facets.ridge[0][0])}" y1="${fmt(facets.ridge[0][1])}" x2="${fmt(facets.ridge[1][0])}" y2="${fmt(facets.ridge[1][1])}" stroke="${fsRidgeCol}" stroke-width="${fmt(Math.max(0.24, 0.55 * unitScale))}" stroke-linecap="round"/>`
            : '';
          farmItems.push(
            `<g data-farmstead="true">` +
              `<path d="${shD}" fill="${fsShadow}" fill-rule="nonzero"/>` +
              `<path d="${bD}" fill="${fs.isMainHouse ? thatchLit : barnLit}" stroke="${fsStroke}" stroke-width="${fmt(Math.max(0.25, 0.62 * unitScale))}" stroke-linejoin="round"/>` +
              (sdD ? `<path d="${sdD}" fill="${fs.isMainHouse ? thatchShade : barnShade}" fill-rule="nonzero"/>` : '') +
              rgSvg +
              `</g>`,
          );
        }
      }
      const orchardTrees = computeFarmOrchardTrees(blk.polygon, blk.id, unitScale);
      if (orchardTrees.length > 0) {
        const tMid = safeColor(palette.treeCanopyMid, 'rgba(134,152,114,0.72)');
        const tLight = safeColor(palette.treeCanopyLight, 'rgba(166,180,142,0.62)');
        const tStroke = safeColor(palette.treeStroke, 'rgba(78,94,64,0.4)');
        const shColor = safeColor(palette.treeShadow, 'rgba(64,50,34,0.16)');
        let shD = '';
        let midD = '';
        let hlD = '';
        for (let oi = 0; oi < orchardTrees.length; oi += 1) {
          const ot = orchardTrees[oi];
          const cPoly = computeTreeCanopySilhouette(ot.pos[0], ot.pos[1], ot.r * 1.08, `${blk.id}_ot_${oi}`);
          const hlPoly = computeTreeCanopySilhouette(ot.pos[0] - ot.r * 0.22, ot.pos[1] - ot.r * 0.22, ot.r * 0.56, `${blk.id}_ohl_${oi}`);
          shD += polyPathOffsetSvg(cPoly, ot.r * 0.34, ot.r * 0.38, fmt);
          midD += polyPathSvg(cPoly, fmt);
          hlD += polyPathSvg(hlPoly, fmt);
        }
        farmItems.push(
          `<path d="${shD}" fill="${shColor}" fill-rule="nonzero"/>` +
            `<path d="${midD}" fill="none" stroke="${tStroke}" stroke-opacity="0.42" stroke-width="${fmt(Math.max(0.45, 0.95 * unitScale))}" stroke-linejoin="round"/>` +
            `<path d="${midD}" fill="${tMid}" fill-rule="nonzero"/>` +
            `<path d="${hlD}" fill="${tLight}" fill-rule="nonzero"/>`,
        );
      }
      const hedges = computeFarmHedgerowDots(blk.polygon, blk.id, unitScale);
      if (hedges.length > 0) {
        const hFill = safeColor(palette.treeCanopyDark, 'rgba(110,128,92,0.56)');
        let hdD = '';
        for (let hi = 0; hi < hedges.length; hi += 1) {
          const hd = hedges[hi];
          hdD += polyPathSvg(computeTreeCanopySilhouette(hd.pos[0], hd.pos[1], hd.r * 1.12, `${blk.id}_hd_${hi}`), fmt);
        }
        farmItems.push(`<path d="${hdD}" fill="${hFill}" fill-opacity="0.46" fill-rule="nonzero"/>`);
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
    const plinthItems: string[] = [];
    for (let i = 0; i < urbanBlocks.length; i += 1) {
      const blk = urbanBlocks[i];
      if (isCitadelPlinthBlock(blk)) {
        const plinthSvg = buildCitadelPlinthBlockSvg(blk, palette, theme, unitScale, fmt);
        if (plinthSvg) plinthItems.push(plinthSvg);
        continue;
      }
      const polyD = polyPathSvg(blk.polygon, fmt);
      if (!polyD) continue;
      if (isSoftVillageYardBlock(blk, layout)) {
        const softFill = safeColor(
          blendHexColors(resolveZoneBlockFill(blk, palette, theme), palette.ground, 0.72),
          '#e2d7be',
        );
        blockItems.push(
          `<path id="street-block-${sanitizeSvgId(blk.id)}" data-block-kind="${escapeXmlAttr(blk.kind)}" d="${polyD}" fill="${softFill}" fill-opacity="0.3" stroke="none" stroke-linejoin="round"/>`,
        );
        continue;
      }
      const fill = safeColor(resolveZoneBlockFill(blk, palette, theme), '#e6d9be');
      const zoneAttr = blk.zoneArchetype ? ` data-zone-archetype="${escapeXmlAttr(blk.zoneArchetype)}"` : '';
      const blkStrokeAttr =
        !lod.isMacroOverview || theme.id === 'tracing-overlay' || blk.kind === 'plaza' || blk.kind === 'park'
          ? ` stroke="${safeColor(palette.blockStroke, 'rgba(112,88,58,0.18)')}" stroke-width="${fmt(Math.max(0.2, 0.55 * unitScale))}"`
          : ' stroke="none"';
      blockItems.push(
        `<path id="street-block-${sanitizeSvgId(blk.id)}" data-block-kind="${escapeXmlAttr(blk.kind)}"${zoneAttr} d="${polyD}" fill="${fill}"${blkStrokeAttr} stroke-linejoin="round"/>`,
      );
      if (blk.kind === 'park' && !hasExplicitTrees) {
        const dots = computeParkTreeDots(blk.polygon, blk.id);
        const dotR = Math.max(1.8, 4.2 * unitScale);
        let pkD = '';
        for (let d = 0; d < dots.length; d += 1) {
          pkD += polyPathSvg(computeTreeCanopySilhouette(dots[d][0], dots[d][1], dotR, `${blk.id}_pk_${d}`), fmt);
        }
        if (pkD) {
          blockItems.push(
            `<path d="${pkD}" fill="${safeColor(palette.parkTreeFill, 'rgba(134,152,114,0.72)')}" fill-rule="nonzero"/>`,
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
              let shrubD = '';
              for (let si = 0; si < shrubCount; si += 1) {
                const ang = ((gh % 360) * Math.PI) / 180 + si * 2.15 + ((gh >> (si * 3)) & 7) * 0.14;
                const dist = Math.min(gW, gH) * (0.14 + (((gh >> (si * 4 + 2)) & 7) / 7) * 0.12);
                const sr = baseSr * (0.78 + (((gh >> (si * 2 + 5)) & 3) / 3) * 0.45);
                shrubD += polyPathSvg(
                  computeTreeCanopySilhouette(gcx + Math.cos(ang) * dist, gcy + Math.sin(ang) * dist, sr * 1.08, `${blk.id}_sh_${si}`),
                  fmt,
                );
              }
              blockItems.push(
                `<path d="M${fmt(gcx - gW * 0.28)},${fmt(gcy)}L${fmt(gcx + gW * 0.28)},${fmt(gcy)}M${fmt(gcx)},${fmt(gcy - gH * 0.28)}L${fmt(gcx)},${fmt(gcy + gH * 0.28)}" fill="none" stroke="${safeColor(p11.gardenPath, 'rgba(243,235,214,0.82)')}" stroke-width="${fmt(Math.max(0.38, 1.15 * unitScale))}"/>`,
                `<path d="${shrubD}" fill="${shrubFill}" fill-rule="nonzero"/>`,
              );
            }
          }
        }
      }
    }
    if (blockItems.length > 0 || plinthItems.length > 0) {
      parts.push(`<g id="street-blocks">${blockItems.join('')}${plinthItems.join('')}</g>`);
    }
  }

  // 2b. Ground stone precinct terrace aprons around EVERY landmark (emitted strictly BENEATH water, streets, walls & roofs!)
  const groundLandmarks = layout.landmarks ?? [];
  if (groundLandmarks.length > 0) {
    const terraceItems: string[] = [];
    const pvStroke = safeColor(palette.landmarkCourtyardStroke, '#735638');
    const pierFill = safeColor(palette.towerFill, '#baa688');
    for (const lm of groundLandmarks) {
      const precinct = buildLandmarkPrecinctDetails(lm, unitScale);
      if (!precinct || precinct.terracePoly.length < 3) continue;
      const colors = resolveLandmarkColors(lm, palette, theme);
      const wallCol = safeColor(
        lm.size === 'monumental' || lm.category === 'palace' || lm.category === 'black_market'
          ? colors.accent
          : palette.landmarkCourtyardStroke,
        '#735638',
      );
      const dash = lm.category === 'black_market' ? ' stroke-dasharray="4 3"' : '';
      const sub: string[] = [
        `<polygon data-landmark-terrace="fill" points="${polyPointsSvg(precinct.terracePoly, fmt)}" fill="${safeColor(colors.courtyard, '#e4d7b8')}" stroke="none"/>`,
      ];
      if (precinct.terracePavingLines.length > 0) {
        const pvD = precinct.terracePavingLines
          .map((sg) => `M${fmt(sg[0][0])},${fmt(sg[0][1])}L${fmt(sg[1][0])},${fmt(sg[1][1])}`)
          .join('');
        sub.push(
          `<path data-landmark-terrace="paving" d="${pvD}" fill="none" stroke="${pvStroke}" stroke-opacity="0.28" stroke-width="${fmt(Math.max(0.18, 0.48 * unitScale))}" stroke-linecap="round"/>`,
        );
      }
      if (precinct.terraceWallSegments.length > 0) {
        const wD = precinct.terraceWallSegments.map((sg) => linePathSvg(sg, fmt)).filter(Boolean).join('');
        if (wD) {
          sub.push(
            `<path data-landmark-terrace="wall" d="${wD}" fill="none" stroke="${wallCol}" stroke-opacity="0.72" stroke-width="${fmt(Math.max(0.28, (lm.size === 'monumental' ? 1.55 : 1.1) * unitScale))}" stroke-linecap="round" stroke-linejoin="round"${dash}/>`,
          );
        }
      }
      for (const gp of precinct.terraceGatePiers) {
        sub.push(
          `<polygon data-landmark-terrace="gate-pier" points="${polyPointsSvg(gp, fmt)}" fill="${pierFill}" stroke="${wallCol}" stroke-width="${fmt(Math.max(0.22, 0.68 * unitScale))}" stroke-linejoin="round"/>`,
        );
      }
      terraceItems.push(`<g data-landmark-terrace-id="${sanitizeSvgId(lm.id)}">${sub.join('')}</g>`);
    }
    if (terraceItems.length > 0) {
      parts.push(`<g id="street-landmark-terraces">${terraceItems.join('')}</g>`);
    }
  }

}

/** SVG Pass 3: Nonzero fortification moats, seamless unified water features, quay kerbs, ripples, piers & sailboats. */
export function appendCityMoatsAndWaterSvg(svg: StreetSvgPassContext): void {
  const { layout, theme, fmt, palette, unitScale, lod, parts, wallRings, p11 } = svg;
  // 3. Fortification moats (strictly `fill-rule="nonzero"`, single C-ribbon OR CW outer + CCW inner hole!) + copperplate water hatching
  const moatItems: string[] = [];
  const moatDefs: string[] = [];
  for (let wi = 0; wi < wallRings.length; wi += 1) {
    const moat = resolveMoatRings(wallRings[wi], unitScale);
    if (!moat) continue;
    const wobbleAmp = clampVal(0.45 * unitScale, 0.2, 0.55);
    const outerJ = orientRingForNonZero(jitterClosedRing(moat.outer, `moat_o_${wallRings[wi].outerRing.length}`, wobbleAmp, 16), true);
    const outerD = polyPathSvg(outerJ, fmt);
    if (!outerD) continue;
    const innerJ = moat.inner
      ? orientRingForNonZero(jitterClosedRing(moat.inner, `moat_i_${wallRings[wi].outerRing.length}`, wobbleAmp, 16), false)
      : null;
    const innerD = innerJ ? polyPathSvg(innerJ, fmt) : '';
    if (moat.inner && !innerD) continue;
    const combinedD = innerD ? `${outerD}${innerD}` : outerD;
    const clipId = `wms-clip-moat-${wi}`;
    moatDefs.push(`<clipPath id="${clipId}"><path d="${combinedD}" clip-rule="nonzero"/></clipPath>`);
    const mStroke = safeColor(palette.moatStroke, '#3c555e');
    const mShimmer = safeColor(palette.moatShimmer, 'rgba(42,66,76,0.36)');
    moatItems.push(
      `<path d="${outerD}" fill="none" stroke="${safeColor(palette.moatShallow, '#a4bec3')}" stroke-opacity="0.45" stroke-width="${fmt(Math.max(1.4, 4.2 * unitScale))}" stroke-linejoin="round"/>`,
      `<path d="${combinedD}" fill="${safeColor(palette.moatFill, '#88a6ae')}" fill-rule="nonzero"/>`,
      `<g clip-path="url(#${clipId})">` +
        `<path d="${combinedD}" fill="none" stroke="${mStroke}" stroke-opacity="0.22" stroke-width="${fmt(Math.max(2.6, 8.2 * unitScale))}" stroke-linejoin="round"/>` +
        `<path d="${combinedD}" fill="none" stroke="${mShimmer}" stroke-opacity="0.54" stroke-width="${fmt(Math.max(0.32, 0.85 * unitScale))}" stroke-dasharray="${fmt(Math.max(4, 11 * unitScale))} ${fmt(Math.max(2.8, 5.5 * unitScale))}" stroke-linecap="round"/>` +
        `<path d="${combinedD}" fill="none" stroke="${mShimmer}" stroke-opacity="0.34" stroke-width="${fmt(Math.max(0.35, 6.2 * unitScale))}" stroke-dasharray="${fmt(Math.max(4, 15 * unitScale))} ${fmt(Math.max(2.8, 8.5 * unitScale))}" stroke-linecap="round"/>` +
        `</g>`,
      `<path d="${combinedD}" fill="none" stroke="${mStroke}" stroke-width="${fmt(Math.max(0.45, 1.3 * unitScale))}" stroke-linejoin="round"/>`,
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

    // Pass 4: Wooden piers cleanly above unified water (with transverse deck planks & mooring bollards!)
    for (let i = 0; i < layout.waterFeatures.length; i += 1) {
      const wf = layout.waterFeatures[i];
      if (wf.piers && wf.piers.length > 0) {
        const bolR = fmt(Math.max(0.36, 0.78 * unitScale));
        const pStroke = safeColor(palette.pierStroke, '#573b21');
        const pPlank = safeColor(palette.pierPlank, 'rgba(87,59,33,0.34)');
        for (let p = 0; p < wf.piers.length; p += 1) {
          const pier = wf.piers[p];
          const pD = polyPathSvg(pier, fmt);
          if (!pD) continue;
          const shD = polyPathOffsetSvg(pier, 1.8 * unitScale, 2.2 * unitScale, fmt);
          const planks = computeFarmFurrows(pier, Math.max(2.0, 4.4 * unitScale));
          const planksD = planks
            .map((pl) => `M${fmt(pl[0][0])},${fmt(pl[0][1])}L${fmt(pl[1][0])},${fmt(pl[1][1])}`)
            .join('');
          let bolSvg = '';
          for (let vi = 0; vi < Math.min(4, pier.length); vi += 1) {
            bolSvg += `<circle cx="${fmt(pier[vi][0])}" cy="${fmt(pier[vi][1])}" r="${bolR}" fill="${pStroke}"/>`;
          }
          waterItems.push(
            `<path d="${shD}" fill="${safeColor(palette.bridgeShadow, 'rgba(58,39,21,0.24)')}"/>`,
            `<path d="${pD}" fill="${safeColor(palette.pierFill, '#9e764d')}" stroke="${pStroke}" stroke-width="${fmt(Math.max(0.35, 1.05 * unitScale))}" stroke-linejoin="round"/>`,
            ...(planksD
              ? [`<path d="${planksD}" fill="none" stroke="${pPlank}" stroke-width="${fmt(Math.max(0.24, 0.72 * unitScale))}" stroke-linecap="round"/>`]
              : []),
            ...(bolSvg ? [bolSvg] : []),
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

}

/** SVG Pass 4–5: Flat ground-level 4-tier capillary streets, rails, bridges & stone moat gate causeways. */
export function appendCityStreetsAndBridgesSvg(svg: StreetSvgPassContext): void {
  const { layout, fmt, palette, unitScale, lod, parts, wallRings, p11 } = svg;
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
      isPrimaryCorridor = false,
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
      if (palette.isUnderworld && isPrimaryCorridor) {
        const glowCol = safeColor(palette.torchGlow, 'rgba(94,234,212,0.16)');
        const glowExtra = Math.max(4, 10 * unitScale);
        for (const bucket of byWidth.values()) {
          const avgW = bucket.wSum / bucket.n;
          streetItems.push(
            `<path${dataKind} d="${bucket.d}" fill="none" stroke="${glowCol}"${opAttr} stroke-width="${fmt(avgW + glowExtra)}" stroke-linecap="butt" stroke-linejoin="round"/>`,
          );
        }
      }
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

    // L4 pedestrian passages: strictly suppressed at LOD 1 (`< 1.25`) on surface cities,
    // kept visible on subterranean B1 underworld so carved tunnel networks read cleanly at overview!
    if ((!lod.isMacroOverview && lod.passageAlpha > 0.01) || (palette.isUnderworld && passages.pts.length > 0)) {
      pushPreparedCasedTierSvg(
        passages,
        palette.passageCasing,
        palette.passageFill,
        passageCasingW,
        lod.isMacroOverview ? 0.78 : lod.passageAlpha,
        'passage',
      );
    }
    pushPreparedCasedTierSvg(alleys, palette.alleyCasing, palette.alleyFill, alleyCasingW);
    pushPreparedCasedTierSvg(streets, palette.streetCasing, palette.streetFill, Math.max(0.42, 2.1 * unitScale), 1, undefined, true);
    pushPreparedCasedTierSvg(arterials, palette.arterialCasing, palette.arterialFill, Math.max(0.62, 2.9 * unitScale), 1, undefined, true);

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

    if (streetItems.length > 0) {
      parts.push(`<g id="street-roads">${streetItems.join('')}</g>`);
    }
  }

  // 5. Stone Arch Cutwater Bridges (`分水桥墩`) & moat gate causeways
  const bridgeItems: string[] = [];
  for (const wf of layout.waterFeatures) {
    if (!wf.bridges) continue;
    for (const br of wf.bridges) {
      const dims = computeBridgeDimensions(br, unitScale);
      const { halfLen, halfW, wingOut, wingDrop } = dims;
      const cutwaters = computeBridgeCutwaterPiers(br, unitScale);
      const isMainRiver = halfLen >= 8.0;
      const effScale = Math.max(isMainRiver ? 0.72 : 0.5, unitScale);
      const shX = Math.max(0.85, Math.min(2.8 * effScale, halfW * 0.55));
      const shY = Math.max(1.0, Math.min(3.2 * effScale, halfW * 0.65));
      const parapetW = Math.max(
        isMainRiver ? 0.85 : 0.42,
        Math.min(halfW * 0.34, (isMainRiver ? 1.85 : 1.45) * effScale),
      );
      const flareOut = Math.max(wingOut, Math.min(4.8 * effScale, halfW * 0.85));
      const flareDrop = Math.max(wingDrop, Math.min(2.6 * effScale, halfW * 0.48));
      const deg = (br.angle * 180) / Math.PI;
      const parapetColor = safeColor(palette.bridgeParapet, '#5a4028');
      const shadowCol = safeColor(palette.bridgeShadow, 'rgba(58,39,21,0.24)');
      const pierUpCol = safeColor(palette.towerFill, '#baa688');
      const pierDnCol = safeColor(palette.wallCore, '#8f775e');
      const wakeCol = safeColor(palette.waterCurrent, 'rgba(66,88,98,0.28)');
      const deckPts =
        `${fmt(-halfLen - flareOut)},${fmt(-halfW - flareDrop)} ` +
        `${fmt(-halfLen)},${fmt(-halfW)} ` +
        `${fmt(halfLen)},${fmt(-halfW)} ` +
        `${fmt(halfLen + flareOut)},${fmt(-halfW - flareDrop)} ` +
        `${fmt(halfLen + flareOut)},${fmt(halfW + flareDrop)} ` +
        `${fmt(halfLen)},${fmt(halfW)} ` +
        `${fmt(-halfLen)},${fmt(halfW)} ` +
        `${fmt(-halfLen - flareOut)},${fmt(halfW + flareDrop)}`;

      let wakeD = '';
      let pierShD = '';
      let cutwaterSvg = '';
      let archRibsD = `M${fmt(-halfLen)},${fmt(-halfW)}L${fmt(-halfLen)},${fmt(halfW)}M${fmt(halfLen)},${fmt(-halfW)}L${fmt(halfLen)},${fmt(halfW)}`;
      if (cutwaters.length > 0) {
        const cwSw = fmt(Math.max(0.38, parapetW * 0.85));
        for (const cw of cutwaters) {
          for (const wl of cw.wakeLines) {
            wakeD += `M${fmt(wl[0][0])},${fmt(wl[0][1])}L${fmt(wl[1][0])},${fmt(wl[1][1])}`;
          }
          pierShD += polyPathOffsetSvg(cw.shaftPoly, shX * 0.9, shY * 0.9, fmt);
          const facetPts =
            cw.upstreamPoly.length >= 5
              ? `${fmt(cw.stationX)},${fmt(-halfW)} ${fmt(cw.upstreamPoly[2][0])},${fmt(cw.upstreamPoly[2][1])} ${fmt(cw.upstreamPoly[3][0])},${fmt(cw.upstreamPoly[3][1])} ${fmt(cw.upstreamPoly[4][0])},${fmt(cw.upstreamPoly[4][1])}`
              : '';
          cutwaterSvg +=
            `<polygon data-bridge-cutwater="upstream" points="${polyPointsSvg(cw.upstreamPoly, fmt)}" fill="${pierUpCol}" stroke="${parapetColor}" stroke-width="${cwSw}" stroke-linejoin="miter"/>` +
            (facetPts ? `<polygon points="${facetPts}" fill="${pierDnCol}" fill-opacity="0.52"/>` : '') +
            `<polygon data-bridge-cutwater="downstream" points="${polyPointsSvg(cw.downstreamPoly, fmt)}" fill="${pierDnCol}" stroke="${parapetColor}" stroke-width="${cwSw}" stroke-linejoin="miter"/>`;
          archRibsD += `M${fmt(cw.stationX)},${fmt(-halfW)}L${fmt(cw.stationX)},${fmt(halfW)}`;
        }
      } else {
        archRibsD += `M0,${fmt(-halfW)}L0,${fmt(halfW)}`;
      }
      const innerCopingSvg = isMainRiver
        ? `<path d="M${fmt(-halfLen)},${fmt(-Math.max(0.4, halfW - parapetW * 0.52))}L${fmt(halfLen)},${fmt(-Math.max(0.4, halfW - parapetW * 0.52))}M${fmt(-halfLen)},${fmt(Math.max(0.4, halfW - parapetW * 0.52))}L${fmt(halfLen)},${fmt(Math.max(0.4, halfW - parapetW * 0.52))}" fill="none" stroke="${safeColor(palette.wallCrest, '#c4b296')}" stroke-opacity="0.72" stroke-width="${fmt(Math.max(0.24, parapetW * 0.36))}"/>`
        : '';
      const bolR = Math.max(0.65, Math.min(1.8 * effScale, parapetW * 0.92));
      const bolSw = fmt(Math.max(0.26, parapetW * 0.55));
      const bollardPts: Array<[number, number]> = [
        [-halfLen - flareOut, -halfW - flareDrop],
        [halfLen + flareOut, -halfW - flareDrop],
        [halfLen + flareOut, halfW + flareDrop],
        [-halfLen - flareOut, halfW + flareDrop],
      ];
      const bollardSvg = bollardPts
        .map(
          ([bxC, byC]) =>
            `<rect x="${fmt(bxC - bolR)}" y="${fmt(byC - bolR)}" width="${fmt(bolR * 2)}" height="${fmt(bolR * 2)}" fill="${pierUpCol}" stroke="${parapetColor}" stroke-width="${bolSw}"/>`,
        )
        .join('');

      bridgeItems.push(
        `<g data-bridge-cutwaters="${cutwaters.length}" transform="translate(${fmt(br.position[0])},${fmt(br.position[1])}) rotate(${fmt(deg)})">` +
          (wakeD ? `<path d="${wakeD}" fill="none" stroke="${wakeCol}" stroke-opacity="0.62" stroke-width="${fmt(Math.max(0.32, 0.88 * effScale))}" stroke-linecap="round"/>` : '') +
          `<rect x="${fmt(-halfLen + shX)}" y="${fmt(-halfW + shY)}" width="${fmt(halfLen * 2)}" height="${fmt(halfW * 2)}" fill="${shadowCol}"/>` +
          (pierShD ? `<path d="${pierShD}" fill="${shadowCol}" fill-rule="nonzero"/>` : '') +
          cutwaterSvg +
          `<polygon points="${deckPts}" fill="${safeColor(palette.bridgeDeck, '#ded0b4')}"/>` +
          `<path d="${archRibsD}" fill="none" stroke="${parapetColor}" stroke-opacity="0.34" stroke-width="${fmt(Math.max(0.28, parapetW * 0.56))}"/>` +
          `<path d="M${fmt(-halfLen - flareOut)},${fmt(-halfW - flareDrop)}L${fmt(-halfLen)},${fmt(-halfW)}L${fmt(halfLen)},${fmt(-halfW)}L${fmt(halfLen + flareOut)},${fmt(-halfW - flareDrop)}M${fmt(-halfLen - flareOut)},${fmt(halfW + flareDrop)}L${fmt(-halfLen)},${fmt(halfW)}L${fmt(halfLen)},${fmt(halfW)}L${fmt(halfLen + flareOut)},${fmt(halfW + flareDrop)}" fill="none" stroke="${parapetColor}" stroke-width="${fmt(parapetW)}" stroke-linecap="round" stroke-linejoin="round"/>` +
          innerCopingSvg +
          bollardSvg +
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
      const span = computeMoatCausewaySpan(
        wall,
        gate,
        wcx,
        wcy,
        thickness,
        unitScale,
      );
      if (!span) continue;
      const { startX, endX, spanLen, halfW } = span;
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

}
