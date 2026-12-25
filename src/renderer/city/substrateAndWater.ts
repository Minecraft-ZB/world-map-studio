/**
 * World Map Studio — City Street Layout — Canvas Pass 0 (Substrate & Contours) & Pass 3 (Moats, Water & Sailboats)
 *
 * Pure TypeScript, zero React dependencies.
 */

import type { BBox, StreetLayoutScene, StreetWallRing } from '../../schema';
import type { StreetCanvasPassContext } from './caches';
import {
  computeDockedSailboats,
  computeQuayMasonryDetails,
  computeSandbarStipples,
  computeWaterRippleSegments,
  extractWaterLandShorelines,
  type DockedSailboat,
} from './geometry/featureGeometry';
import { jitterClosedRing, jitterPolyline, orientRingForNonZero } from './geometry/ringMath';
import { CANVAS_PATH_CHUNK, clampVal, type StreetLayoutPalette } from './palette';
import {
  computeFarmFurrows,
  computeTerraceCliffHachures,
  expandRingOutward,
  isPointNearClip,
  isPolyNearClip,
  normalizeClosedRing,
  traceLine,
  tracePoly,
  tracePolyOffset,
} from './sharedGeometry';
import { resolveMoatRings } from './wallsAndGates';

function drawMoatRingCanvas(
  ctx: CanvasRenderingContext2D,
  wall: StreetWallRing,
  palette: StreetLayoutPalette,
  scaleComp: number,
  unitScale = 1,
): void {
  const moat = resolveMoatRings(wall, unitScale);
  if (!moat) return;
  const wobbleAmp = clampVal(0.45 * unitScale, 0.2, 0.55);
  const outerJ = jitterClosedRing(moat.outer, `moat_o_${wall.outerRing.length}`, wobbleAmp, 16);
  // Preserve winding strictly for `'nonzero'` fill (single closed C-ribbon or CW outer + CCW inner hole)
  const outer = orientRingForNonZero(outerJ, true);
  const inner = moat.inner
    ? orientRingForNonZero(jitterClosedRing(moat.inner, `moat_i_${wall.outerRing.length}`, wobbleAmp, 16), false)
    : null;
  if (outer.length < 3 || (inner !== null && inner.length < 3)) return;

  const traceMoatContour = (): void => {
    tracePoly(ctx, outer);
    if (inner) tracePoly(ctx, inner);
  };

  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  // Soft outer shallow bank wash
  ctx.beginPath();
  tracePoly(ctx, outer);
  ctx.strokeStyle = palette.moatShallow;
  ctx.lineWidth = Math.max(1.4, 4.2 * unitScale);
  ctx.globalAlpha = 0.45;
  ctx.stroke();

  // Strictly `'nonzero'` moat water fill (CW outer + optional CCW inner hole)
  ctx.globalAlpha = 1;
  ctx.beginPath();
  traceMoatContour();
  ctx.fillStyle = palette.moatFill;
  ctx.fill('nonzero');

  // Clipped copperplate bank watercolor darkening + parallel contour ripple hatching inside the moat!
  ctx.save();
  ctx.beginPath();
  traceMoatContour();
  ctx.clip('nonzero');

  // Bank watercolor darkening wash
  ctx.strokeStyle = palette.moatStroke;
  ctx.globalAlpha = 0.22;
  ctx.lineWidth = Math.max(2.6, 8.2 * unitScale);
  ctx.beginPath();
  traceMoatContour();
  ctx.stroke();

  // Fine parallel copperplate wave/ripple contour lines running along moat banks
  ctx.strokeStyle = palette.moatShimmer;
  const rippleLW = Math.max(0.32, 0.85 * Math.min(unitScale, scaleComp));
  const rippleOffsets = [2.8, 6.2, 9.8];
  for (let ri = 0; ri < rippleOffsets.length; ri += 1) {
    ctx.globalAlpha = ri === 0 ? 0.56 : ri === 1 ? 0.38 : 0.24;
    ctx.lineWidth = rippleLW;
    ctx.setLineDash([
      Math.max(4, (11 + ri * 4) * unitScale),
      Math.max(2.8, (5.5 + ri * 3) * unitScale),
    ]);
    ctx.lineDashOffset = ri * 5.2 * unitScale;
    ctx.beginPath();
    traceMoatContour();
    ctx.stroke();
    // Draw at offset width band
    ctx.lineWidth = Math.max(0.35, rippleOffsets[ri] * unitScale);
    ctx.globalAlpha = 0.08;
    ctx.stroke();
  }
  ctx.setLineDash([]);
  ctx.restore();

  // Crisp sepia-slate outer & inner stone retaining bank outlines
  ctx.strokeStyle = palette.moatStroke;
  ctx.lineWidth = Math.max(0.45, 1.3 * Math.min(unitScale, scaleComp));
  ctx.beginPath();
  traceMoatContour();
  ctx.stroke();

  ctx.restore();
}

function drawDockedSailboatsCanvas(
  ctx: CanvasRenderingContext2D,
  boats: readonly DockedSailboat[],
  palette: StreetLayoutPalette,
  scaleComp: number,
): void {
  if (boats.length === 0) return;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  for (let i = 0; i < boats.length; i += 1) {
    const boat = boats[i];
    const halfL = boat.length * 0.5;
    const halfB = boat.beam * 0.5;

    ctx.save();
    ctx.translate(boat.position[0], boat.position[1]);
    ctx.rotate(boat.angle);

    // Subtle water wake / ripple halo
    ctx.strokeStyle = palette.sailWake;
    ctx.lineWidth = Math.max(0.75, 0.9 * scaleComp);
    ctx.beginPath();
    ctx.ellipse(0, 0, halfL + 1.8, halfB + 1.4, 0, 0, Math.PI * 2);
    ctx.stroke();

    // Soft hull shadow
    ctx.fillStyle = palette.bridgeShadow;
    ctx.beginPath();
    ctx.moveTo(halfL + 1.2, 1.4);
    ctx.quadraticCurveTo(halfL * 0.2 + 1.2, -halfB + 1.4, -halfL + 1.2, -halfB * 0.72 + 1.4);
    ctx.lineTo(-halfL + 1.2, halfB * 0.72 + 1.4);
    ctx.quadraticCurveTo(halfL * 0.2 + 1.2, halfB + 1.4, halfL + 1.2, 1.4);
    ctx.closePath();
    ctx.fill();

    // Pointed wooden hull
    ctx.fillStyle = palette.sailHull;
    ctx.strokeStyle = palette.sailHullStroke;
    ctx.lineWidth = Math.max(0.7, 0.85 * scaleComp);
    ctx.beginPath();
    ctx.moveTo(halfL, 0);
    ctx.quadraticCurveTo(halfL * 0.2, -halfB, -halfL, -halfB * 0.72);
    ctx.lineTo(-halfL, halfB * 0.72);
    ctx.quadraticCurveTo(halfL * 0.2, halfB, halfL, 0);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    if (boat.hasSail) {
      // Billowing triangular canvas sail
      const sf = boat.sailFlip;
      ctx.fillStyle = palette.sailCanvas;
      ctx.strokeStyle = palette.sailCanvasStroke;
      ctx.lineWidth = Math.max(0.65, 0.8 * scaleComp);
      ctx.beginPath();
      ctx.moveTo(halfL * 0.38, -halfB * 0.1 * sf);
      ctx.quadraticCurveTo(0, halfB * 1.45 * sf, -halfL * 0.52, halfB * 0.28 * sf);
      ctx.lineTo(halfL * 0.1, -halfB * 0.35 * sf);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    } else {
      // Cross thwarts on open cargo skiff
      ctx.strokeStyle = palette.pierPlank;
      ctx.lineWidth = Math.max(0.6, 0.75 * scaleComp);
      ctx.beginPath();
      ctx.moveTo(-halfL * 0.3, -halfB * 0.6);
      ctx.lineTo(-halfL * 0.3, halfB * 0.6);
      ctx.moveTo(halfL * 0.15, -halfB * 0.55);
      ctx.lineTo(halfL * 0.15, halfB * 0.55);
      ctx.stroke();
    }

    // Tiny mast post dot
    ctx.fillStyle = palette.sailHullStroke;
    ctx.beginPath();
    ctx.arc(halfL * 0.08, 0, Math.max(0.85, 1.0 * scaleComp), 0, Math.PI * 2);
    ctx.fill();

    ctx.restore();
  }

  ctx.restore();
}

function drawMicroContoursCanvas(
  ctx: CanvasRenderingContext2D,
  layout: StreetLayoutScene,
  palette: StreetLayoutPalette,
  scaleComp: number,
  unitScale: number,
  clipBounds?: BBox,
): void {
  const levels = layout.microContours;
  if (!levels || levels.length === 0) return;
  const strokeScale = Math.min(Math.max(0.55, unitScale), scaleComp);
  const minorW = Math.max(0.32, 0.72 * strokeScale);
  const indexW = Math.max(0.52, 1.12 * strokeScale);

  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  // Pass A: Thin delicate minor terrain contours
  ctx.strokeStyle = palette.microContourMinor;
  ctx.lineWidth = minorW;
  ctx.beginPath();
  for (let i = 0; i < levels.length; i += 1) {
    const lvl = levels[i];
    if (lvl.isIndex) continue;
    for (let p = 0; p < lvl.polylines.length; p += 1) {
      const poly = lvl.polylines[p];
      if (poly.length < 2) continue;
      if (clipBounds && !isPolyNearClip(poly, clipBounds, 32)) continue;
      traceLine(ctx, poly);
    }
  }
  ctx.stroke();

  // Pass B: Slightly bolder index terrain contours
  ctx.strokeStyle = palette.microContourIndex;
  ctx.lineWidth = indexW;
  ctx.beginPath();
  for (let i = 0; i < levels.length; i += 1) {
    const lvl = levels[i];
    if (!lvl.isIndex) continue;
    for (let p = 0; p < lvl.polylines.length; p += 1) {
      const poly = lvl.polylines[p];
      if (poly.length < 2) continue;
      if (clipBounds && !isPolyNearClip(poly, clipBounds, 32)) continue;
      traceLine(ctx, poly);
    }
  }
  ctx.stroke();

  ctx.restore();
}

/** Pass 0: Tiered citadel aerial mist & 3D cliff plinth, underworld cavern, urban ground, grid & micro-contours. */
export function renderCitySubstrateAndContoursPass(pass: StreetCanvasPassContext): void {
  const {
    ctx,
    layout,
    theme,
    options,
    palette,
    scaleComp,
    unitScale,
    w,
    h,
    bg,
    isUnderworld,
    isUpperTier,
  } = pass;
  // 0. Substrate: Tiered Citadel aerial mist + 3D cliff plinth, Underworld cavern, or standard urban ground
  if (bg !== 'transparent') {
    const rx0 = options.clipBounds ? Math.min(0, options.clipBounds[0]) : 0;
    const ry0 = options.clipBounds ? Math.min(0, options.clipBounds[1]) : 0;
    const rw = options.clipBounds ? Math.max(w, options.clipBounds[2]) - rx0 : w;
    const rh = options.clipBounds ? Math.max(h, options.clipBounds[3]) - ry0 : h;

    ctx.save();
    if (isUpperTier && layout.tierMeta?.terraceOuterRing) {
      const tm = layout.tierMeta;
      const terraceRing = normalizeClosedRing(tm.terraceOuterRing!);

      // 0a. Soft lower-contrast aerial / cloud-mist outer backdrop
      ctx.fillStyle = bg === 'theme' ? palette.terraceOuterBackdrop : bg;
      ctx.fillRect(rx0, ry0, rw, rh);

      if (bg === 'theme') {
        ctx.save();
        ctx.translate(w * 0.5, h * 0.5);
        ctx.scale(Math.max(1, w * 0.62), Math.max(1, h * 0.62));
        const mistGrad = ctx.createRadialGradient(0, 0, 0.22, 0, 0, 1.0);
        mistGrad.addColorStop(
          0,
          theme.isDark ? 'rgba(56, 189, 248, 0.06)' : 'rgba(255, 255, 255, 0.24)',
        );
        mistGrad.addColorStop(
          1,
          theme.isDark ? 'rgba(2, 6, 23, 0.38)' : 'rgba(100, 116, 139, 0.14)',
        );
        ctx.fillStyle = mistGrad;
        ctx.fillRect(-1.1, -1.1, 2.2, 2.2);
        ctx.restore();
      }

      // 0b. Faint lower-tier city silhouette (`lowerTierShadowRing`) receding below
      if (tm.lowerTierShadowRing && tm.lowerTierShadowRing.length >= 3) {
        const lowerRing = normalizeClosedRing(tm.lowerTierShadowRing);
        if (lowerRing.length >= 3) {
          ctx.save();
          ctx.beginPath();
          tracePoly(ctx, lowerRing);
          ctx.fillStyle = palette.terraceLowerShadowFill;
          ctx.fill();
          ctx.strokeStyle = palette.terraceLowerShadowStroke;
          ctx.lineWidth = Math.max(1.4, 2.0 * scaleComp);
          ctx.setLineDash([8 * scaleComp, 6 * scaleComp]);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.restore();
        }
      }

      // 0c. Multi-layered SE monumental cliff drop shadow beneath `terraceOuterRing`
      if (terraceRing.length >= 3) {
        const cliffWidth = clampVal(11 + Math.max(0, tm.zIndex) * 2.5, 11, 18);
        const cliffToeRing = expandRingOutward(terraceRing, cliffWidth);
        const shadowSteps: Array<[number, number, number]> = [
          [16, 19, 0.16],
          [10, 12, 0.24],
          [5, 6, 0.34],
        ];
        ctx.save();
        for (let s = 0; s < shadowSteps.length; s += 1) {
          const [ox, oy, alpha] = shadowSteps[s];
          ctx.globalAlpha = alpha;
          ctx.fillStyle = palette.terraceCliffShadow;
          ctx.beginPath();
          tracePolyOffset(ctx, cliffToeRing, ox, oy);
          ctx.fill();
        }
        ctx.globalAlpha = 1;

        // 0d. Sloped stone plinth / masonry escarpment ring (`cliffToeRing`)
        ctx.beginPath();
        tracePoly(ctx, cliffToeRing);
        ctx.fillStyle = palette.terraceSlopeFill;
        ctx.fill();
        ctx.strokeStyle = palette.terraceRimShadow;
        ctx.lineWidth = Math.max(1.1, 1.45 * scaleComp);
        ctx.globalAlpha = 0.65;
        ctx.stroke();
        ctx.globalAlpha = 1;

        // Radiating stone escarpment / cliff buttress hachures
        const hachures = computeTerraceCliffHachures(terraceRing, cliffToeRing, 14);
        if (hachures.length > 0) {
          ctx.lineCap = 'round';
          for (const shadedPass of [false, true]) {
            ctx.strokeStyle = palette.terraceSlopeHachure;
            ctx.globalAlpha = shadedPass ? 0.85 : 0.45;
            ctx.lineWidth = Math.max(0.8, (shadedPass ? 1.35 : 0.95) * scaleComp);
            ctx.beginPath();
            for (let hi = 0; hi < hachures.length; hi += 1) {
              if (hachures[hi].shaded !== shadedPass) continue;
              ctx.moveTo(hachures[hi].p0[0], hachures[hi].p0[1]);
              ctx.lineTo(hachures[hi].p1[0], hachures[hi].p1[1]);
            }
            ctx.stroke();
          }
          ctx.globalAlpha = 1;
        }

        // 0e. Elevated sunlit terrace surface inside `terraceOuterRing`
        ctx.save();
        ctx.beginPath();
        tracePoly(ctx, terraceRing);
        ctx.fillStyle = palette.ground;
        ctx.fill();
        ctx.clip();

        if (options.paperTile && theme.land.paperTextureOpacity > 0) {
          const pattern = ctx.createPattern(options.paperTile, 'repeat');
          if (pattern) {
            ctx.globalAlpha = Math.min(0.18, theme.land.paperTextureOpacity);
            ctx.fillStyle = pattern;
            ctx.fillRect(0, 0, w, h);
            ctx.globalAlpha = 1;
          }
        }
        ctx.restore();

        // Crisp retaining parapet stone rim along `terraceOuterRing`
        ctx.beginPath();
        tracePoly(ctx, terraceRing);
        ctx.strokeStyle = palette.terraceRimShadow;
        ctx.lineWidth = Math.max(2.4, 3.0 * scaleComp);
        ctx.lineJoin = 'round';
        ctx.stroke();

        ctx.beginPath();
        tracePoly(ctx, terraceRing);
        ctx.strokeStyle = palette.terraceRimHighlight;
        ctx.lineWidth = Math.max(1.0, 1.3 * scaleComp);
        ctx.globalAlpha = 0.72;
        ctx.stroke();
        ctx.globalAlpha = 1;
        ctx.restore();
      }
    } else if (isUnderworld) {
      // Subterranean deep stone cavern substrate + rock strata framing + warm radial core
      ctx.fillStyle = bg === 'theme' ? palette.outerMeadow : bg;
      ctx.fillRect(rx0, ry0, rw, rh);

      if (bg === 'theme') {
        ctx.fillStyle = palette.ground;
        ctx.fillRect(0, 0, w, h);

        // If the underworld floor carries a carved cavern boundary ring, recess the surrounding bedrock
        if (
          layout.tierMeta?.terraceOuterRing &&
          layout.tierMeta.terraceOuterRing.length >= 3
        ) {
          const cavernRing = normalizeClosedRing(layout.tierMeta.terraceOuterRing);
          if (cavernRing.length >= 3) {
            ctx.fillStyle = palette.outerMeadow;
            ctx.fillRect(rx0, ry0, rw, rh);
            ctx.beginPath();
            tracePoly(ctx, cavernRing);
            ctx.fillStyle = palette.ground;
            ctx.fill();
            ctx.strokeStyle = palette.terraceRimHighlight;
            ctx.globalAlpha = 0.35;
            ctx.lineWidth = Math.max(1.8, 2.4 * scaleComp);
            ctx.stroke();
            ctx.globalAlpha = 1;
          }
        }

        // Cavern rock-wall vignette around perimeter
        ctx.save();
        ctx.translate(w * 0.5, h * 0.5);
        ctx.scale(Math.max(1, w * 0.56), Math.max(1, h * 0.56));
        const caveGrad = ctx.createRadialGradient(0, 0, 0.25, 0, 0, 1.0);
        caveGrad.addColorStop(0, 'rgba(251, 176, 64, 0.05)');
        caveGrad.addColorStop(0.7, 'rgba(10, 8, 18, 0.14)');
        caveGrad.addColorStop(1, 'rgba(4, 3, 10, 0.62)');
        ctx.fillStyle = caveGrad;
        ctx.fillRect(-1.1, -1.1, 2.2, 2.2);
        ctx.restore();
      }
    } else {
      ctx.fillStyle = bg === 'theme' ? palette.ground : bg;
      ctx.fillRect(rx0, ry0, rw, rh);

      // Aged parchment edge patina / foxing vignette + subtle central lift
      if (bg === 'theme') {
        ctx.save();
        ctx.translate(w * 0.5, h * 0.5);
        ctx.scale(Math.max(1, w * 0.58), Math.max(1, h * 0.58));
        const grad = ctx.createRadialGradient(0, 0, 0.14, 0, 0, 1.0);
        grad.addColorStop(0, theme.isDark ? 'rgba(200, 165, 102, 0.04)' : 'rgba(255, 249, 232, 0.18)');
        grad.addColorStop(0.66, 'rgba(0, 0, 0, 0)');
        grad.addColorStop(1, theme.isDark ? 'rgba(4, 7, 14, 0.36)' : 'rgba(98, 72, 42, 0.18)');
        ctx.fillStyle = grad;
        ctx.fillRect(-1.1, -1.1, 2.2, 2.2);
        ctx.restore();
      }

      if (options.paperTile && theme.land.paperTextureOpacity > 0) {
        const pattern = ctx.createPattern(options.paperTile, 'repeat');
        if (pattern) {
          ctx.globalAlpha =
            theme.id === 'parchment-fantasy'
              ? Math.max(0.38, Math.min(0.54, theme.land.paperTextureOpacity * 1.45))
              : theme.id === 'dark-tactical'
                ? 0.28
                : Math.min(0.22, theme.land.paperTextureOpacity);
          ctx.fillStyle = pattern;
          ctx.fillRect(rx0, ry0, rw, rh);
          ctx.globalAlpha = 1;
        }
      }

      // Subtle architectural deck edge frame on upper `'stacked_decks'` layers
      if (
        layout.tierMeta?.stackMode === 'stacked_decks' &&
        layout.tierMeta.zIndex > 0 &&
        layout.tierMeta.terraceOuterRing &&
        layout.tierMeta.terraceOuterRing.length >= 3
      ) {
        const deckRing = normalizeClosedRing(layout.tierMeta.terraceOuterRing);
        if (deckRing.length >= 3) {
          ctx.save();
          ctx.beginPath();
          tracePolyOffset(ctx, deckRing, 5, 6);
          ctx.strokeStyle = palette.terraceCliffShadow;
          ctx.lineWidth = 5 * scaleComp;
          ctx.stroke();

          ctx.beginPath();
          tracePoly(ctx, deckRing);
          ctx.strokeStyle = palette.terraceRimShadow;
          ctx.lineWidth = 2.4 * scaleComp;
          ctx.stroke();
          ctx.restore();
        }
      }
    }
    ctx.restore();
  }

  if (options.showGrid) {
    const step = Math.max(60, Math.round(w / 16));
    ctx.save();
    ctx.strokeStyle = isUnderworld ? 'rgba(251, 191, 36, 0.12)' : theme.ocean.gridLine;
    ctx.globalAlpha = 0.65;
    ctx.lineWidth = 0.75;
    ctx.beginPath();
    for (let x = step; x < w; x += step) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
    }
    for (let y = step; y < h; y += step) {
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
    }
    ctx.stroke();
    ctx.restore();
  }

  // 0. Subtle city micro-terrain contour lines drawn underneath farm parcels, blocks & roads
  if (layout.microContours && layout.microContours.length > 0) {
    drawMicroContoursCanvas(ctx, layout, palette, scaleComp, unitScale, options.clipBounds);
  }
}

/** Pass 3: Nonzero fortification moats, unified water features, bank washes, ripples, piers & docked sailboats. */
export function renderCityMoatsAndWaterPass(pass: StreetCanvasPassContext): void {
  const {
    ctx,
    layout,
    theme,
    options,
    palette,
    scaleComp,
    viewportScale,
    unitScale,
    isUnderworld,
    wallRings,
    p11,
    lod,
    waterCache,
  } = pass;
  // 3. Fortification moats (strictly `'nonzero'` annular rings) + Water features + Piers + Sailboats
  for (let i = 0; i < wallRings.length; i += 1) {
    if (wallRings[i].hasMoat) {
      drawMoatRingCanvas(ctx, wallRings[i], palette, scaleComp, unitScale);
    }
  }

  if (layout.waterFeatures.length > 0) {
    const waterStrokeFactor = Math.min(unitScale, scaleComp);
    const bankWobbleAmp = clampVal(0.48 * unitScale, 0.2, 0.62);
    if (!waterCache.jitteredPolys || !waterCache.landShorelines) {
      const jPolys = layout.waterFeatures.map((wf) =>
        wf.polygon.length >= 3 ? jitterClosedRing(wf.polygon, `wf_${wf.id}`, bankWobbleAmp, 20) : [],
      );
      waterCache.jitteredPolys = jPolys;
      waterCache.landShorelines = extractWaterLandShorelines(jPolys);
    }
    const wPolys = waterCache.jitteredPolys;
    const landShorelines = waterCache.landShorelines;

    ctx.save();
    ctx.lineCap = 'butt';
    ctx.lineJoin = 'round';

    // PASS 3a: Cut-stone embankments & LOD 3 dressed-stone quay coping kerbs strictly along
    // true LAND shorelines (NEVER crossing intersecting canal water surfaces!)
    for (let i = 0; i < layout.waterFeatures.length; i += 1) {
      const wf = layout.waterFeatures[i];
      const wPoly = wPolys[i];
      const shores = landShorelines[i];
      if (wPoly.length < 3 || shores.length === 0) continue;
      if (wf.kind !== 'river' && wf.kind !== 'canal' && wf.kind !== 'harbor') continue;

      if (wf.kind === 'river' || wf.kind === 'canal') {
        ctx.beginPath();
        for (let si = 0; si < shores.length; si += 1) {
          traceLine(ctx, shores[si]);
        }
        ctx.strokeStyle = p11.embankmentShadow;
        ctx.lineWidth = Math.max(2.0, 6.2 * unitScale);
        ctx.stroke();

        ctx.strokeStyle = p11.embankmentStone;
        ctx.lineWidth = Math.max(1.6, 4.8 * unitScale);
        ctx.stroke();
      }

      // LOD 3 (`zoom >= 3.0`): crisp stepped dressed-stone quay coping kerb blocks + mooring bollards!
      if (lod.isStreetLevel) {
        let qDetails = waterCache.quayDetailsById.get(wf.id);
        if (!qDetails) {
          qDetails = computeQuayMasonryDetails(shores, wPoly, unitScale);
          waterCache.quayDetailsById.set(wf.id, qDetails);
        }
        const kerbW = clampVal(0.9 / viewportScale, 0.12, 0.55);
        // Stepped stone kerb outer edge framing the coping ledge
        if (qDetails.copingOuterEdges.length > 0) {
          ctx.strokeStyle = p11.embankmentRim;
          ctx.globalAlpha = 0.72;
          ctx.lineWidth = kerbW;
          ctx.beginPath();
          for (let ei = 0; ei < qDetails.copingOuterEdges.length; ei += 1) {
            traceLine(ctx, qDetails.copingOuterEdges[ei]);
          }
          ctx.stroke();
        }
        // Crisp perpendicular ashlar coping stone mortar joints
        if (qDetails.copingJoints.length > 0) {
          ctx.strokeStyle = p11.embankmentRim;
          ctx.globalAlpha = 0.62;
          ctx.lineWidth = Math.max(0.08, kerbW * 0.85);
          ctx.beginPath();
          let jc = 0;
          for (let qi = 0; qi < qDetails.copingJoints.length; qi += 1) {
            const tk = qDetails.copingJoints[qi];
            if (options.clipBounds && !isPointNearClip(tk[0], options.clipBounds, 12)) continue;
            ctx.moveTo(tk[0][0], tk[0][1]);
            ctx.lineTo(tk[1][0], tk[1][1]);
            jc += 1;
            if (jc >= CANVAS_PATH_CHUNK) {
              ctx.stroke();
              ctx.beginPath();
              jc = 0;
            }
          }
          if (jc > 0) ctx.stroke();
        }
        // Rhythmic stone mooring bollards lining the quay promenade
        if (qDetails.bollards.length > 0) {
          const bolR = Math.max(0.32, Math.min(0.95, 1.35 * unitScale));
          ctx.fillStyle = p11.embankmentStone;
          ctx.strokeStyle = p11.embankmentRim;
          ctx.globalAlpha = 0.86;
          ctx.lineWidth = Math.max(0.08, kerbW * 0.85);
          ctx.beginPath();
          for (let bi = 0; bi < qDetails.bollards.length; bi += 1) {
            const bp = qDetails.bollards[bi];
            if (options.clipBounds && !isPointNearClip(bp, options.clipBounds, 12)) continue;
            ctx.moveTo(bp[0] + bolR, bp[1]);
            ctx.arc(bp[0], bp[1], bolR, 0, Math.PI * 2);
          }
          ctx.fill('nonzero');
          ctx.stroke();
        }
        ctx.globalAlpha = 1;
      }
    }

    // PASS 3b: Unified seamless watercolor water fill across ALL water features (0 crossing seams!)
    ctx.beginPath();
    for (let i = 0; i < layout.waterFeatures.length; i += 1) {
      if (wPolys[i].length >= 3) tracePoly(ctx, wPolys[i]);
    }
    ctx.fillStyle = palette.waterFill;
    ctx.fill('nonzero');

    ctx.fillStyle = palette.waterShallow;
    ctx.globalAlpha = 0.38;
    ctx.beginPath();
    for (let i = 0; i < layout.waterFeatures.length; i += 1) {
      if (wPolys[i].length >= 3) tracePoly(ctx, wPolys[i]);
    }
    ctx.fill('nonzero');
    ctx.globalAlpha = 1;

    // PASS 3c: Clipped watercolor bank shadow washes (ONLY on land shorelines!), flow ripples & sandbars
    ctx.save();
    ctx.beginPath();
    for (let i = 0; i < layout.waterFeatures.length; i += 1) {
      if (wPolys[i].length >= 3) tracePoly(ctx, wPolys[i]);
    }
    ctx.clip('nonzero');

    // Multi-band soft darker bank shadow washes pooling organically along land shorelines ONLY
    const washBands: ReadonlyArray<readonly [number, number]> = [
      [24 * unitScale, 0.11],
      [13 * unitScale, 0.16],
      [5.5 * unitScale, 0.22],
    ];
    ctx.strokeStyle = palette.waterStroke;
    ctx.lineCap = 'round';
    for (let bi = 0; bi < washBands.length; bi += 1) {
      const [bw, ba] = washBands[bi];
      ctx.globalAlpha = ba;
      ctx.lineWidth = Math.max(1.6, bw);
      ctx.beginPath();
      for (let i = 0; i < layout.waterFeatures.length; i += 1) {
        const shores = landShorelines[i];
        for (let si = 0; si < shores.length; si += 1) {
          traceLine(ctx, shores[si]);
        }
      }
      ctx.stroke();
    }

    // Delicate bank-hugging watercolor contour ripples along land shorelines ONLY
    const contourBands: ReadonlyArray<readonly [number, number, number, number]> = [
      [5.2, 0.30, 18, 9],
      [12.0, 0.22, 24, 14],
    ];
    ctx.strokeStyle = palette.waterCurrent;
    for (let ci = 0; ci < contourBands.length; ci += 1) {
      const [cw, ca, dOn, dOff] = contourBands[ci];
      ctx.globalAlpha = ca;
      ctx.lineWidth = Math.max(0.28, 0.72 * waterStrokeFactor);
      ctx.setLineDash([Math.max(4, dOn * unitScale), Math.max(3, dOff * unitScale)]);
      ctx.lineDashOffset = ci * 7.5 * unitScale;
      ctx.beginPath();
      for (let i = 0; i < layout.waterFeatures.length; i += 1) {
        const shores = landShorelines[i];
        for (let si = 0; si < shores.length; si += 1) {
          traceLine(ctx, shores[si]);
        }
      }
      ctx.stroke();
      ctx.lineWidth = Math.max(0.36, cw * unitScale);
      ctx.globalAlpha = ca * 0.12;
      ctx.stroke();
    }
    ctx.setLineDash([]);

    // Per-feature directional flow ripples, centerline current, and warm stippled sandbars
    for (let i = 0; i < layout.waterFeatures.length; i += 1) {
      const wf = layout.waterFeatures[i];
      if (wPolys[i].length < 3) continue;

      let ripples = waterCache.ripplesById.get(wf.id);
      if (!ripples) {
        ripples = computeWaterRippleSegments(wf, unitScale);
        waterCache.ripplesById.set(wf.id, ripples);
      }
      if (ripples.length > 0) {
        ctx.strokeStyle = palette.waterCurrent;
        ctx.globalAlpha = theme.id === 'dark-tactical' ? 0.50 : 0.56;
        ctx.lineWidth = Math.max(0.28, 0.68 * waterStrokeFactor);
        ctx.beginPath();
        for (let ri = 0; ri < ripples.length; ri += 1) {
          traceLine(ctx, ripples[ri]);
        }
        ctx.stroke();
      }

      if (wf.centerline && wf.centerline.length >= 2) {
        const flowLine = jitterPolyline(wf.centerline, `wf_cl_${wf.id}`, 0.45 * unitScale, 18);
        ctx.strokeStyle = palette.waterCurrent;
        ctx.globalAlpha = 0.46;
        ctx.lineWidth = Math.max(0.32, 0.85 * waterStrokeFactor);
        ctx.setLineDash([Math.max(5, 14 * unitScale), Math.max(4, 11 * unitScale)]);
        ctx.beginPath();
        traceLine(ctx, flowLine);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      if (Array.isArray(wf.sandbars) && wf.sandbars.length > 0) {
        const sandFill = isUnderworld || theme.id === 'dark-tactical'
          ? '#3c4044'
          : theme.id === 'tracing-overlay'
            ? '#eae6dc'
            : theme.id === 'modern-atlas'
              ? '#dad3c1'
              : '#ddd0b2';
        const sandHalo = isUnderworld || theme.id === 'dark-tactical'
          ? 'rgba(128, 152, 162, 0.22)'
          : 'rgba(182, 198, 194, 0.56)';
        const sandEdge = isUnderworld || theme.id === 'dark-tactical'
          ? 'rgba(168, 154, 128, 0.42)'
          : 'rgba(148, 126, 94, 0.52)';
        const stippleColor = isUnderworld || theme.id === 'dark-tactical'
          ? 'rgba(202, 182, 142, 0.40)'
          : 'rgba(122, 96, 62, 0.46)';

        for (let si = 0; si < wf.sandbars.length; si += 1) {
          const rawBar = wf.sandbars[si];
          if (!rawBar || rawBar.length < 3) continue;
          const barRing = jitterClosedRing(rawBar, `sb_${wf.id}_${si}`, 0.32 * unitScale, 14);
          if (barRing.length < 3) continue;

          ctx.globalAlpha = 1;
          ctx.beginPath();
          tracePoly(ctx, barRing);
          ctx.strokeStyle = sandHalo;
          ctx.lineWidth = Math.max(1.8, 5.2 * unitScale);
          ctx.stroke();

          ctx.beginPath();
          tracePoly(ctx, barRing);
          ctx.fillStyle = sandFill;
          ctx.fill('nonzero');
          ctx.strokeStyle = sandEdge;
          ctx.lineWidth = Math.max(0.32, 0.72 * waterStrokeFactor);
          ctx.stroke();

          const sbKey = `${wf.id}_sb_${si}`;
          let stipples = waterCache.sandbarStipplesByKey.get(sbKey);
          if (!stipples) {
            stipples = computeSandbarStipples(rawBar, sbKey, unitScale);
            waterCache.sandbarStipplesByKey.set(sbKey, stipples);
          }
          if (stipples.length > 0) {
            ctx.fillStyle = stippleColor;
            ctx.beginPath();
            for (let di = 0; di < stipples.length; di += 1) {
              const stp = stipples[di];
              ctx.moveTo(stp.pos[0] + stp.r, stp.pos[1]);
              ctx.arc(stp.pos[0], stp.pos[1], stp.r, 0, Math.PI * 2);
            }
            ctx.fill('nonzero');
          }
        }
      }
    }

    ctx.restore();

    // PASS 3d: Delicate hand-inked shoreline border ONLY along true land shorelines (0 canal seam lines!)
    ctx.globalAlpha = 0.85;
    ctx.strokeStyle = palette.waterStroke;
    ctx.lineCap = 'round';
    ctx.lineWidth = Math.max(0.42, 1.05 * waterStrokeFactor);
    ctx.beginPath();
    for (let i = 0; i < layout.waterFeatures.length; i += 1) {
      const shores = landShorelines[i];
      for (let si = 0; si < shores.length; si += 1) {
        traceLine(ctx, shores[si]);
      }
    }
    ctx.stroke();
    ctx.globalAlpha = 1;

    // PASS 3e: Wooden piers cleanly above unified water
    for (let i = 0; i < layout.waterFeatures.length; i += 1) {
      const wf = layout.waterFeatures[i];
      if (wf.piers && wf.piers.length > 0) {
        const pierShX = 1.8 * unitScale;
        const pierShY = 2.2 * unitScale;
        for (let p = 0; p < wf.piers.length; p += 1) {
          const pier = jitterClosedRing(wf.piers[p], `pier_${wf.id}_${p}`, 0.22 * unitScale, 14);
          if (pier.length < 3) continue;
          ctx.beginPath();
          tracePolyOffset(ctx, pier, pierShX, pierShY);
          ctx.fillStyle = palette.bridgeShadow;
          ctx.fill('nonzero');

          ctx.beginPath();
          tracePoly(ctx, pier);
          ctx.fillStyle = palette.pierFill;
          ctx.fill('nonzero');
          ctx.strokeStyle = palette.pierStroke;
          ctx.lineWidth = Math.max(0.36, 1.05 * waterStrokeFactor);
          ctx.stroke();

          const planks = computeFarmFurrows(wf.piers[p], Math.max(2.0, 4.4 * unitScale));
          if (planks.length > 0) {
            ctx.strokeStyle = palette.pierPlank;
            ctx.lineWidth = Math.max(0.24, 0.72 * waterStrokeFactor);
            ctx.beginPath();
            for (let k = 0; k < planks.length; k += 1) {
              ctx.moveTo(planks[k][0][0], planks[k][0][1]);
              ctx.lineTo(planks[k][1][0], planks[k][1][1]);
            }
            ctx.stroke();
          }

          // Corner timber mooring bollards along the jetty deck
          const rawPier = wf.piers[p];
          const bolR = Math.max(0.36, 0.78 * unitScale);
          ctx.fillStyle = palette.pierStroke;
          ctx.beginPath();
          for (let vi = 0; vi < Math.min(4, rawPier.length); vi += 1) {
            const vp = rawPier[vi];
            ctx.moveTo(vp[0] + bolR, vp[1]);
            ctx.arc(vp[0], vp[1], bolR, 0, Math.PI * 2);
          }
          ctx.fill('nonzero');
        }
      }
    }
    ctx.restore();

    // Small moored sailboats alongside harbor / river / canal piers (cached per layout)
    if (!waterCache.dockedBoats) {
      waterCache.dockedBoats = computeDockedSailboats(layout.waterFeatures, layout.metersPerUnit);
    }
    if (waterCache.dockedBoats.length > 0) {
      drawDockedSailboatsCanvas(ctx, waterCache.dockedBoats, palette, waterStrokeFactor);
    }
  }

}
