/**
 * World Map Studio — City Street Layout — Canvas Pass 7 (Articulated Landmarks & Vertical Connectivity Facilities)
 *
 * Pure TypeScript, zero React dependencies.
 */

import type { RenderedCityLandmark, ThemeTokens } from '../../schema';
import type { StreetCanvasPassContext } from './caches';
import { computeTreeCanopySilhouette } from './geometry/featureGeometry';
import type { PlacedVerticalLinkPillItem } from './geometry/labelPlacement';
import {
  buildArticulatedLandmarkPlan,
  buildLandmarkPrecinctDetails,
} from './geometry/landmarkPlans';
import {
  computePitchedRoofFacets,
  computeRoofTileHatchSegments,
  type PitchedRoofShadingColors,
} from './geometry/roofGeometry';
import {
  clampVal,
  deriveLandmarkPitchedShades,
  landmarkShadowOffset,
  landmarkSizeOrder,
  resolveLandmarkColors,
  resolveVerticalLinkColor,
  type LandmarkVisualStyle,
  type StreetLayoutPalette,
} from './palette';
import { resolveLandmarkCenter, tracePoly, tracePolyOffset } from './sharedGeometry';

/**
 * Renders an articulated multi-wing copperplate landmark compound on Canvas 2D.
 */
function drawArticulatedLandmarkCanvas(
  ctx: CanvasRenderingContext2D,
  lm: RenderedCityLandmark,
  colors: LandmarkVisualStyle,
  mainShades: PitchedRoofShadingColors,
  wingShades: PitchedRoofShadingColors,
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
  shX: number,
  shY: number,
  lmStrokeScale: number,
): void {
  const plan = buildArticulatedLandmarkPlan(lm, colors, palette, theme);
  const isDark = palette.isUnderworld || theme.isDark;
  const bStroke = isDark ? colors.accent : palette.buildingStroke;
  const fineHatch = isDark ? 'rgba(218, 198, 152, 0.22)' : 'rgba(78, 56, 36, 0.22)';
  const baseLineW = Math.max(
    0.3,
    (lm.size === 'monumental' ? 1.15 : lm.size === 'large' ? 0.95 : 0.8) * lmStrokeScale,
  );

  // 1. Subtle open stone precinct plinth (ONLY gentle limestone terrace paving, never a giant dark box!)
  if (plan.plinthPoly && plan.plinthPoly.length >= 3) {
    ctx.beginPath();
    tracePoly(ctx, plan.plinthPoly);
    ctx.fillStyle = colors.courtyard;
    ctx.fill('nonzero');
    ctx.strokeStyle = palette.landmarkCourtyardStroke;
    ctx.globalAlpha = 0.42;
    ctx.lineWidth = Math.max(0.22, 0.6 * lmStrokeScale);
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  // 2. Open recessed cloister courtyards & muted sage parterre gardens
  for (let gi = 0; gi < plan.gardens.length; gi += 1) {
    const g = plan.gardens[gi];
    if (g.poly.length < 3) continue;
    ctx.beginPath();
    tracePoly(ctx, g.poly);
    ctx.fillStyle =
      g.kind === 'garden'
        ? palette.treeCanopyLight
        : g.kind === 'water'
          ? palette.waterFill
          : palette.landmarkCourtyardFill;
    ctx.fill('nonzero');
    if (g.dashed) {
      ctx.setLineDash([Math.max(1.2, 3.0 * lmStrokeScale), Math.max(1.0, 2.4 * lmStrokeScale)]);
    }
    ctx.strokeStyle = g.dashed ? colors.accent : palette.landmarkCourtyardStroke;
    ctx.lineWidth = Math.max(0.24, 0.68 * lmStrokeScale);
    ctx.stroke();
    if (g.dashed) ctx.setLineDash([]);

    if (g.crossPaths && g.crossPaths.length > 0) {
      ctx.strokeStyle = palette.landmarkCourtyardFill;
      ctx.lineWidth = Math.max(0.22, 0.6 * lmStrokeScale);
      ctx.beginPath();
      for (let pi = 0; pi < g.crossPaths.length; pi += 1) {
        ctx.moveTo(g.crossPaths[pi][0][0], g.crossPaths[pi][0][1]);
        ctx.lineTo(g.crossPaths[pi][1][0], g.crossPaths[pi][1][1]);
      }
      ctx.stroke();
    }
  }

  // 3. Restrained copperplate market awning stalls (when present inside market plaza)
  for (let ai = 0; ai < plan.awnings.length; ai += 1) {
    const aw = plan.awnings[ai];
    ctx.beginPath();
    tracePoly(ctx, aw.poly);
    ctx.fillStyle = aw.fill;
    ctx.fill('nonzero');
    ctx.beginPath();
    tracePoly(ctx, aw.stripePoly);
    ctx.fillStyle = 'rgba(255, 250, 238, 0.78)';
    ctx.fill('nonzero');
    ctx.beginPath();
    tracePoly(ctx, aw.poly);
    ctx.strokeStyle = palette.buildingStroke;
    ctx.lineWidth = Math.max(0.2, 0.5 * lmStrokeScale);
    ctx.stroke();
  }

  // 4. Articulated 2.5D pitched-roof architectural wing volumes (shadows -> NW lit -> SE shaded -> hatching -> ridge -> sepia pen!)
  const domeShades = deriveLandmarkPitchedShades(
    isDark ? '#5a5364' : '#d8cab0',
    theme.id,
    palette.isUnderworld,
  );
  for (let vi = 0; vi < plan.volumes.length; vi += 1) {
    const vol = plan.volumes[vi];
    if (vol.poly.length < 3) continue;
    const shades =
      vol.tone === 'main' ? mainShades : vol.tone === 'dome' ? domeShades : wingShades;
    const facets = computePitchedRoofFacets(vol.poly, vol.ridgeAngle);
    const vSh = vol.isPrimary ? 0.85 : 0.68;

    // Soft SE cast shadow onto courtyard/plinth
    ctx.beginPath();
    tracePolyOffset(ctx, vol.poly, shX * vSh, shY * vSh);
    ctx.fillStyle = palette.buildingShadow;
    ctx.fill('nonzero');

    // Sunlit NW roof slope
    ctx.beginPath();
    tracePoly(ctx, vol.poly);
    ctx.fillStyle = shades.lit;
    ctx.fill('nonzero');

    // Shaded SE pitched slope facet (strictly L >= 0.35 on light themes!)
    if (!vol.isOctagon && facets.shadedPoly && facets.shadedPoly.length >= 3) {
      ctx.beginPath();
      tracePoly(ctx, facets.shadedPoly);
      ctx.fillStyle = shades.shaded;
      ctx.fill('nonzero');
    }

    // Subtle sepia roof cross-hatching along SE slope (strictly clamped inside wing polygon)
    if (!vol.isOctagon && facets.ridge && facets.shadedPoly) {
      const hatchSegs = computeRoofTileHatchSegments(facets.ridge, facets.shadedPoly, vol.poly, {
        minRidgeLen: 3.0,
        stepSpacing: 3.8,
        maxSteps: 7,
        maxHatchLen: 3.4,
        ridgeLenFraction: 0.24,
      });
      if (hatchSegs.length > 0) {
        ctx.strokeStyle = fineHatch;
        ctx.lineWidth = Math.max(0.18, 0.42 * lmStrokeScale);
        ctx.beginPath();
        for (let s = 0; s < hatchSegs.length; s += 1) {
          ctx.moveTo(hatchSegs[s][0][0], hatchSegs[s][0][1]);
          ctx.lineTo(hatchSegs[s][1][0], hatchSegs[s][1][1]);
        }
        ctx.stroke();
      }
    }

    // 4-slope hip corner creases + pale sunlit ridge crest
    if (!vol.isOctagon && facets.hipLines && facets.hipLines.length > 0) {
      ctx.strokeStyle = fineHatch;
      ctx.lineWidth = Math.max(0.18, 0.48 * lmStrokeScale);
      ctx.beginPath();
      for (let hi = 0; hi < facets.hipLines.length; hi += 1) {
        ctx.moveTo(facets.hipLines[hi][0][0], facets.hipLines[hi][0][1]);
        ctx.lineTo(facets.hipLines[hi][1][0], facets.hipLines[hi][1][1]);
      }
      ctx.stroke();
    }
    if (!vol.isOctagon && facets.ridge) {
      ctx.strokeStyle = shades.crest;
      ctx.lineWidth = Math.max(0.28, 0.85 * lmStrokeScale);
      ctx.beginPath();
      ctx.moveTo(facets.ridge[0][0], facets.ridge[0][1]);
      ctx.lineTo(facets.ridge[1][0], facets.ridge[1][1]);
      ctx.stroke();
    }
    if (vol.ribs && vol.ribs.length > 0) {
      ctx.strokeStyle = bStroke;
      ctx.globalAlpha = 0.65;
      ctx.lineWidth = Math.max(0.2, 0.48 * lmStrokeScale);
      ctx.beginPath();
      for (let ri = 0; ri < vol.ribs.length; ri += 1) {
        ctx.moveTo(vol.ribs[ri][0][0], vol.ribs[ri][0][1]);
        ctx.lineTo(vol.ribs[ri][1][0], vol.ribs[ri][1][1]);
      }
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    // Crisp hand-inked warm sepia perimeter outline
    ctx.beginPath();
    tracePoly(ctx, vol.poly);
    ctx.strokeStyle = bStroke;
    ctx.lineWidth = vol.isPrimary ? baseLineW : Math.max(0.25, baseLineW * 0.85);
    ctx.stroke();
  }

  // 5. Engraved architectural details (buttresses, stairways, trusses, derrick crane)
  for (let li = 0; li < plan.lines.length; li += 1) {
    const ln = plan.lines[li];
    ctx.strokeStyle = ln.color;
    ctx.globalAlpha = ln.opacity ?? 1;
    ctx.lineWidth = Math.max(0.2, ln.weight * lmStrokeScale);
    ctx.beginPath();
    ctx.moveTo(ln.a[0], ln.a[1]);
    ctx.lineTo(ln.b[0], ln.b[1]);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;

  // 6. Ribbed cupolas, crossing spires, corner turrets, colonnade capitals & fountains
  for (let ci = 0; ci < plan.circles.length; ci += 1) {
    const c = plan.circles[ci];
    ctx.fillStyle = c.fill;
    ctx.strokeStyle = c.stroke;
    ctx.lineWidth = Math.max(0.22, c.strokeWeight * lmStrokeScale);
    ctx.beginPath();
    ctx.arc(c.pos[0], c.pos[1], c.r, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    if (c.ribs && c.ribs > 0) {
      ctx.lineWidth = Math.max(0.18, 0.44 * lmStrokeScale);
      ctx.beginPath();
      for (let rib = 0; rib < c.ribs; rib += 1) {
        const th = (rib * Math.PI) / c.ribs;
        ctx.moveTo(c.pos[0] + Math.cos(th) * c.r, c.pos[1] + Math.sin(th) * c.r);
        ctx.lineTo(c.pos[0] - Math.cos(th) * c.r, c.pos[1] - Math.sin(th) * c.r);
      }
      ctx.stroke();
    }
    if (c.innerRingFill) {
      ctx.fillStyle = c.innerRingFill;
      ctx.beginPath();
      ctx.arc(c.pos[0], c.pos[1], Math.max(0.6, c.r * 0.42), 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    if (c.cross) {
      const cr = Math.max(0.8, c.r * 0.56);
      ctx.strokeStyle = c.stroke;
      ctx.lineWidth = Math.max(0.28, 0.78 * lmStrokeScale);
      ctx.beginPath();
      ctx.moveTo(c.pos[0] - cr, c.pos[1]);
      ctx.lineTo(c.pos[0] + cr, c.pos[1]);
      ctx.moveTo(c.pos[0], c.pos[1] - cr);
      ctx.lineTo(c.pos[0], c.pos[1] + cr);
      ctx.stroke();
    }
  }
}

/**
 * Draws a vertical connectivity facility (`stairway` / `elevator` / `ramp` / `portal`)
 * with architectural symbol and pre-solved collision-free directional caption pill on Canvas 2D.
 */
export function drawVerticalLinkCanvas(
  ctx: CanvasRenderingContext2D,
  placedLink: PlacedVerticalLinkPillItem,
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
  scaleComp: number,
): void {
  const link = placedLink.link;
  const [x, y] = link.position;
  const r = placedLink.iconRadius;
  const accent = resolveVerticalLinkColor(link.kind, palette, theme);

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // Soft drop shadow
  ctx.fillStyle = palette.buildingShadow;
  ctx.beginPath();
  ctx.arc(x + 1.8 * scaleComp, y + 2.2 * scaleComp, r + 1.5 * scaleComp, 0, Math.PI * 2);
  ctx.fill();

  // Architectural icon base frame
  if (link.kind === 'elevator') {
    // Rotated diamond mechanical lift shaft
    ctx.beginPath();
    ctx.moveTo(x, y - r * 1.15);
    ctx.lineTo(x + r * 1.15, y);
    ctx.lineTo(x, y + r * 1.15);
    ctx.lineTo(x - r * 1.15, y);
    ctx.closePath();
    ctx.fillStyle = palette.verticalLinkBg;
    ctx.fill();
    ctx.strokeStyle = accent;
    ctx.lineWidth = Math.max(0.3, 1.75 * scaleComp);
    ctx.stroke();

    // Inner elevator shaft X-cage
    const cage = r * 0.46;
    ctx.strokeStyle = palette.verticalLinkStroke;
    ctx.lineWidth = Math.max(0.2, 1.1 * scaleComp);
    ctx.strokeRect(x - cage, y - cage, cage * 2, cage * 2);
    ctx.beginPath();
    ctx.moveTo(x - cage, y - cage);
    ctx.lineTo(x + cage, y + cage);
    ctx.moveTo(x + cage, y - cage);
    ctx.lineTo(x - cage, y + cage);
    ctx.stroke();
  } else if (link.kind === 'portal') {
    // Glowing arcane portal concentric circle
    ctx.fillStyle = accent;
    ctx.globalAlpha = 0.2;
    ctx.beginPath();
    ctx.arc(x, y, r * 1.38, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1;

    ctx.fillStyle = palette.verticalLinkBg;
    ctx.strokeStyle = accent;
    ctx.lineWidth = Math.max(0.32, 1.8 * scaleComp);
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    ctx.setLineDash([2.6 * scaleComp, 2.2 * scaleComp]);
    ctx.lineWidth = Math.max(0.2, 1.1 * scaleComp);
    ctx.beginPath();
    ctx.arc(x, y, r * 0.64, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);

    // 4-point inner star spark
    const sp = r * 0.42;
    ctx.fillStyle = accent;
    ctx.beginPath();
    ctx.moveTo(x, y - sp);
    ctx.lineTo(x + sp * 0.35, y - sp * 0.35);
    ctx.lineTo(x + sp, y);
    ctx.lineTo(x + sp * 0.35, y + sp * 0.35);
    ctx.lineTo(x, y + sp);
    ctx.lineTo(x - sp * 0.35, y + sp * 0.35);
    ctx.lineTo(x - sp, y);
    ctx.lineTo(x - sp * 0.35, y - sp * 0.35);
    ctx.closePath();
    ctx.fill();
  } else if (link.kind === 'ramp') {
    // Beveled stone carriage ramp frame
    ctx.fillStyle = palette.verticalLinkBg;
    ctx.strokeStyle = accent;
    ctx.lineWidth = Math.max(0.3, 1.75 * scaleComp);
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(x - r, y - r * 0.88, r * 2, r * 1.76, 3.5 * scaleComp);
    } else {
      ctx.rect(x - r, y - r * 0.88, r * 2, r * 1.76);
    }
    ctx.fill();
    ctx.stroke();

    // Sloped ramp wedge & incline chevrons
    ctx.strokeStyle = accent;
    ctx.lineWidth = Math.max(0.26, 1.45 * scaleComp);
    ctx.beginPath();
    ctx.moveTo(x - r * 0.58, y + r * 0.42);
    ctx.lineTo(x + r * 0.58, y - r * 0.38);
    ctx.lineTo(x + r * 0.58, y + r * 0.42);
    ctx.closePath();
    ctx.stroke();
  } else {
    // `'stairway'`: stone stairwell frame with horizontal step treads
    ctx.fillStyle = palette.verticalLinkBg;
    ctx.strokeStyle = accent;
    ctx.lineWidth = Math.max(0.3, 1.75 * scaleComp);
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(x - r * 0.95, y - r * 0.95, r * 1.9, r * 1.9, 3.5 * scaleComp);
    } else {
      ctx.rect(x - r * 0.95, y - r * 0.95, r * 1.9, r * 1.9);
    }
    ctx.fill();
    ctx.stroke();

    // 4 horizontal stone step treads
    ctx.strokeStyle = palette.verticalLinkStroke;
    ctx.lineWidth = Math.max(0.22, 1.25 * scaleComp);
    ctx.beginPath();
    for (let s = 0; s < 4; s += 1) {
      const sy = y - r * 0.52 + s * (r * 0.34);
      const half = r * (0.44 + s * 0.06);
      ctx.moveTo(x - half, sy);
      ctx.lineTo(x + half, sy);
    }
    ctx.stroke();
  }

  // Up / down directional arrow accent badge perched at top-right corner of icon
  const arrowY = link.direction === 'down' ? y + r * 0.55 : y - r * 0.58;
  const arrowX = x + r * 0.72;
  const ar = 3.2 * scaleComp;
  ctx.fillStyle = accent;
  ctx.beginPath();
  if (link.direction === 'down') {
    ctx.moveTo(arrowX - ar, arrowY - ar * 0.6);
    ctx.lineTo(arrowX + ar, arrowY - ar * 0.6);
    ctx.lineTo(arrowX, arrowY + ar * 0.9);
  } else {
    ctx.moveTo(arrowX - ar, arrowY + ar * 0.6);
    ctx.lineTo(arrowX + ar, arrowY + ar * 0.6);
    ctx.lineTo(arrowX, arrowY - ar * 0.9);
  }
  ctx.closePath();
  ctx.fill();

  // Compact directional tag pill (`▲ 往二层` / `▼ 往一层`) at globally solved zero-overlap coordinates
  const caption = placedLink.caption;
  const fs = Math.max(1.4, 9.2 * scaleComp);
  ctx.font = `600 ${fs}px ${theme.typography.sansFamily}`;
  const [px, py] = placedLink.pillCenter;
  const pillW = Math.max(placedLink.pillWidth, ctx.measureText(caption).width + 10 * scaleComp);
  const pillH = placedLink.pillHeight;

  ctx.fillStyle = palette.verticalLinkBg;
  ctx.globalAlpha = 0.92;
  ctx.strokeStyle = accent;
  ctx.lineWidth = Math.max(0.22, 1.15 * scaleComp);
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(px - pillW * 0.5, py - pillH * 0.5, pillW, pillH, pillH * 0.45);
  } else {
    ctx.rect(px - pillW * 0.5, py - pillH * 0.5, pillW, pillH);
  }
  ctx.fill();
  ctx.stroke();
  ctx.globalAlpha = 1;

  ctx.fillStyle = palette.verticalLinkText;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(caption, px, py + 0.4 * scaleComp);

  ctx.restore();
}

/** Pass 7: 16-Category RPG composite landmarks architecture (courtyards, 2.5D wings & main halls). */
export function renderCityLandmarksPass(pass: StreetCanvasPassContext): void {
  const {
    ctx,
    theme,
    palette,
    scaleComp,
    viewportScale,
    unitScale,
    isUnderworld,
    landmarks,
  } = pass;
  if (landmarks.length > 0) {
    const orderedLandmarks = [...landmarks].sort(
      (a, b) => landmarkSizeOrder(a.size) - landmarkSizeOrder(b.size) || a.id.localeCompare(b.id),
    );
    const lmStrokeScale =
      viewportScale >= 1.5
        ? clampVal(1 / Math.pow(viewportScale, 0.58), 0.2, 1)
        : Math.min(1, Math.max(0.58, unitScale) * scaleComp);
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    for (let i = 0; i < orderedLandmarks.length; i += 1) {
      const lm = orderedLandmarks[i];
      const colors = resolveLandmarkColors(lm, palette, theme);
      const [shX, shY] = landmarkShadowOffset(lm.size, unitScale);
      const wingShades = deriveLandmarkPitchedShades(colors.wingRoof, theme.id, isUnderworld);
      const mainShades = deriveLandmarkPitchedShades(colors.roof, theme.id, isUnderworld);

      // Underworld warm brazier pool beneath each landmark
      if (isUnderworld) {
        const [lx, ly] = resolveLandmarkCenter(lm);
        const glowR = (lm.size === 'monumental' ? 68 : lm.size === 'large' ? 52 : 38) * Math.max(0.55, unitScale);
        const glow = ctx.createRadialGradient(lx, ly, 4 * unitScale, lx, ly, glowR);
        glow.addColorStop(0, palette.torchGlow);
        glow.addColorStop(1, 'rgba(0, 0, 0, 0)');
        ctx.fillStyle = glow;
        ctx.beginPath();
        ctx.arc(lx, ly, glowR, 0, Math.PI * 2);
        ctx.fill();
      }

      // 7a. Paved courtyard precinct: flagstone/radial paving, low precinct walls with gate piers, front steps, fountain/stalls & corner trees
      const precinct = buildLandmarkPrecinctDetails(lm, unitScale);
      const wallColor =
        lm.size === 'monumental' || lm.category === 'palace' || lm.category === 'black_market'
          ? colors.accent
          : palette.landmarkCourtyardStroke;

      if (lm.courtyard && lm.courtyard.length >= 3) {
        ctx.beginPath();
        tracePoly(ctx, lm.courtyard);
        ctx.fillStyle = colors.courtyard;
        ctx.fill('nonzero');

        if (precinct) {
          // Flagstone grid or radial courtyard stone paving lines
          if (precinct.pavingLines.length > 0) {
            ctx.strokeStyle = palette.landmarkCourtyardStroke;
            ctx.globalAlpha = 0.32;
            ctx.lineWidth = Math.max(0.18, 0.5 * lmStrokeScale);
            ctx.beginPath();
            for (let pi = 0; pi < precinct.pavingLines.length; pi += 1) {
              const seg = precinct.pavingLines[pi];
              ctx.moveTo(seg[0][0], seg[0][1]);
              ctx.lineTo(seg[1][0], seg[1][1]);
            }
            ctx.stroke();
            ctx.globalAlpha = 1;
          }

          // Low precinct enclosure walls leaving an open street-facing entrance gateway
          if (precinct.wallSegments.length > 0) {
            if (lm.category === 'black_market') {
              ctx.setLineDash([4 * lmStrokeScale, 3 * lmStrokeScale]);
            }
            ctx.strokeStyle = wallColor;
            ctx.lineWidth = Math.max(
              0.32,
              (lm.size === 'monumental' ? 1.8 : 1.3) * lmStrokeScale,
            );
            ctx.beginPath();
            for (let wi = 0; wi < precinct.wallSegments.length; wi += 1) {
              const seg = precinct.wallSegments[wi];
              if (seg.length < 2) continue;
              ctx.moveTo(seg[0][0], seg[0][1]);
              for (let k = 1; k < seg.length; k += 1) ctx.lineTo(seg[k][0], seg[k][1]);
            }
            ctx.stroke();
            ctx.setLineDash([]);
          }

          // Twin square stone gate piers flanking the open gateway
          if (precinct.gatePiers.length > 0) {
            ctx.fillStyle = isUnderworld || theme.isDark ? palette.towerFill : '#c2ae90';
            ctx.strokeStyle = wallColor;
            ctx.lineWidth = Math.max(0.24, 0.72 * lmStrokeScale);
            for (let gi = 0; gi < precinct.gatePiers.length; gi += 1) {
              ctx.beginPath();
              tracePoly(ctx, precinct.gatePiers[gi]);
              ctx.fill('nonzero');
              ctx.stroke();
            }
          }
        } else {
          if (lm.category === 'black_market') {
            ctx.setLineDash([4 * lmStrokeScale, 3 * lmStrokeScale]);
          }
          ctx.strokeStyle = wallColor;
          ctx.lineWidth = Math.max(
            0.3,
            (lm.size === 'monumental' ? 1.85 : 1.35) * lmStrokeScale,
          );
          ctx.stroke();
          ctx.setLineDash([]);
        }
      }

      // 7a-ii. Ceremonial forecourt entrance steps, focal fountain/plinth, market stalls & corner courtyard trees
      if (precinct) {
        if (precinct.stairLines.length > 0) {
          ctx.strokeStyle = wallColor;
          ctx.globalAlpha = 0.76;
          ctx.lineWidth = Math.max(0.24, 0.65 * lmStrokeScale);
          ctx.beginPath();
          for (let si = 0; si < precinct.stairLines.length; si += 1) {
            const st = precinct.stairLines[si];
            ctx.moveTo(st[0][0], st[0][1]);
            ctx.lineTo(st[1][0], st[1][1]);
          }
          ctx.stroke();
          ctx.globalAlpha = 1;
        }

        if (precinct.fountain) {
          const ft = precinct.fountain;
          ctx.beginPath();
          ctx.arc(ft.pos[0], ft.pos[1], ft.r, 0, Math.PI * 2);
          ctx.fillStyle = ft.isWater
            ? palette.waterFill
            : isUnderworld || theme.isDark
              ? palette.towerFill
              : '#c2ae90';
          ctx.fill();
          ctx.strokeStyle = wallColor;
          ctx.lineWidth = Math.max(0.24, 0.75 * lmStrokeScale);
          ctx.stroke();
          ctx.beginPath();
          ctx.arc(ft.pos[0], ft.pos[1], Math.max(0.32, ft.r * 0.42), 0, Math.PI * 2);
          ctx.fillStyle = colors.courtyard;
          ctx.fill();
        }

        if (precinct.stalls.length > 0) {
          const stallColors = ['#c48e6c', '#b57f61', '#c2a57c', '#b89b7e'];
          for (let si = 0; si < precinct.stalls.length; si += 1) {
            const st = precinct.stalls[si];
            ctx.beginPath();
            tracePoly(ctx, st.poly);
            ctx.fillStyle = stallColors[st.colorIdx % stallColors.length];
            ctx.fill('nonzero');
            ctx.strokeStyle = palette.buildingStroke;
            ctx.lineWidth = Math.max(0.18, 0.45 * lmStrokeScale);
            ctx.stroke();
          }
        }

        if (!isUnderworld && pass.layout.settlementKind !== 'fortress' && precinct.trees.length > 0) {
          for (let ti = 0; ti < precinct.trees.length; ti += 1) {
            const tr = precinct.trees[ti];
            const cPoly = computeTreeCanopySilhouette(tr.pos[0], tr.pos[1], tr.r, `${lm.id}_tr_${ti}`);
            ctx.beginPath();
            tracePolyOffset(ctx, cPoly, tr.r * 0.34, tr.r * 0.38);
            ctx.fillStyle = palette.treeShadow;
            ctx.fill('nonzero');
            ctx.beginPath();
            tracePoly(ctx, cPoly);
            ctx.fillStyle = palette.treeCanopyMid;
            ctx.fill('nonzero');
            ctx.strokeStyle = palette.treeStroke;
            ctx.globalAlpha = 0.46;
            ctx.lineWidth = Math.max(0.22, 0.55 * lmStrokeScale);
            ctx.stroke();
            ctx.globalAlpha = 1;
            const hlPoly = computeTreeCanopySilhouette(tr.pos[0] - tr.r * 0.22, tr.pos[1] - tr.r * 0.22, tr.r * 0.54, `${lm.id}_th_${ti}`);
            ctx.beginPath();
            tracePoly(ctx, hlPoly);
            ctx.fillStyle = palette.treeCanopyLight;
            ctx.fill('nonzero');
          }
        }
      }

      // 7b. Flanking wings & annex towers (`wings`) with 2.5D two-facet pitched roofs
      if (lm.wings && lm.wings.length > 0) {
        for (let wi = 0; wi < lm.wings.length; wi += 1) {
          const wing = lm.wings[wi];
          if (wing.length < 3) continue;
          const wingFacets = computePitchedRoofFacets(wing);

          ctx.beginPath();
          tracePolyOffset(ctx, wing, shX * 0.72, shY * 0.72);
          ctx.fillStyle = palette.buildingShadow;
          ctx.fill('nonzero');

          ctx.beginPath();
          tracePoly(ctx, wing);
          ctx.fillStyle = wingShades.lit;
          ctx.fill('nonzero');

          if (wingFacets.shadedPoly && wingFacets.shadedPoly.length >= 3) {
            ctx.beginPath();
            tracePoly(ctx, wingFacets.shadedPoly);
            ctx.fillStyle = wingShades.shaded;
            ctx.fill('nonzero');
          }

          if (wingFacets.ridge) {
            ctx.strokeStyle = wingShades.crest;
            ctx.lineWidth = Math.max(0.24, 0.92 * lmStrokeScale);
            ctx.beginPath();
            ctx.moveTo(wingFacets.ridge[0][0], wingFacets.ridge[0][1]);
            ctx.lineTo(wingFacets.ridge[1][0], wingFacets.ridge[1][1]);
            ctx.stroke();
          }

          ctx.beginPath();
          tracePoly(ctx, wing);
          ctx.strokeStyle = palette.buildingStroke;
          ctx.lineWidth = Math.max(0.28, 1.15 * lmStrokeScale);
          ctx.stroke();
        }
      }

      // 7c. Articulated Multi-Wing 2.5D Pitched-Roof Copperplate Landmark Compound (ZERO flat box stickers!)
      if (lm.footprint.length >= 3) {
        drawArticulatedLandmarkCanvas(
          ctx,
          lm,
          colors,
          mainShades,
          wingShades,
          palette,
          theme,
          shX,
          shY,
          lmStrokeScale,
        );
      }
    }

    ctx.restore();
  }

}
