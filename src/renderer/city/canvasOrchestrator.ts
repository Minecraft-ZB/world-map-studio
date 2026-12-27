import { renderStreetLayoutToContext as renderPattern } from '../drawPatternLayout';
import { drawMetroPlan } from './metroPlan';
/**
 * World Map Studio — City Street Layout — Top-Level Canvas 2D Orchestrator & Z-Layer Onion-Skin Renderer
 *
 * Pure TypeScript, zero React dependencies.
 */

import type { StreetLayoutScene, ThemeTokens } from '../../schema';
import { smoothRoutePolyline } from '../drawRoutes';
import { renderCityBuildingsAndPropsPass } from './blocksAndRoofs';
import {
  getPreparedStreetBlocks,
  getPreparedWaterCache,
  type StreetCanvasPassContext,
} from './caches';
import { renderCityFarmsAndBlocksPass } from './farmsAndBlocks';
import { resolveStreetZoomLod } from './geometry/lod';
import { resolveStreetWallRings, resolveWallRingRole } from './geometry/ringMath';
import { renderCityLabelsAndLinksPass } from './labelsAndAnchors';
import { renderCityLandmarksPass } from './landmarksCanvas';
import {
  clampVal,
  getStreetLayoutPalette,
  isUpperTieredCitadel,
  resolveLayoutUnitScale,
  resolvePhase11SurfacePalette,
  resolveStreetLabelScaleComp,
} from './palette';
import {
  drawMonumentalStreetsCanvas,
  renderCityStreetsAndBridgesPass,
} from './roadsAndBridges';
import {
  resolveLandmarkCenter,
  traceLine,
  tracePoly,
  type RenderStreetLayoutOnionSkinOptions,
  type RenderStreetLayoutOptions,
} from './sharedGeometry';
import {
  renderCityMoatsAndWaterPass,
  renderCitySubstrateAndContoursPass,
} from './substrateAndWater';
import { drawWallRingCanvas } from './wallsAndGates';

/**
 * Renders the full structured settlement / multi-tier citadel / underworld / village
 * street layout onto a Canvas 2D context.
 */
import { canvasBrush, drawMonument } from './engraving';
import { drawDeckPlan } from './skyStructure';

export function renderStreetLayoutToContext(
  ctx: CanvasRenderingContext2D,
  layout: StreetLayoutScene,
  theme: ThemeTokens,
  options: RenderStreetLayoutOptions,
): void {
  const palette = getStreetLayoutPalette(theme, layout);
  if (layout.urbanPattern || layout.interiorPlan) return renderPattern(ctx, layout, theme, options);
  if(layout.metropolis || (layout.island && layout.structure)){
    ctx.save();
    ctx.lineJoin='round';ctx.textAlign='center';ctx.textBaseline='middle';
    const render=layout.metropolis?drawMetroPlan:drawDeckPlan;
    if(layout.metropolis)ctx.lineCap='butt';
    render(canvasBrush(ctx),layout,([x,y],text,size,color,angle=0,halo?:string)=>{
      ctx.save();ctx.translate(x,y);ctx.rotate(angle);
      ctx.font=(halo?'600 ':'bold ')+size+'px '+theme.typography.sansFamily;
      ctx.strokeStyle=halo??(layout.metropolis?'#fffffd':'#fcf2d7');
      ctx.lineWidth=size*(halo?.28:.3);ctx.strokeText(text,0,0);
      ctx.fillStyle=color;ctx.fillText(text,0,0);
      ctx.restore();
    },options.labelViewportScale??options.viewportScale??1,options.sceneWidth,options.sceneHeight,options.clipBounds,options.background==='transparent',ctx);
    ctx.restore();
    return;
  }
  const scaleComp = options.scaleComp ?? 1;
  const viewportScale =
    typeof options.viewportScale === 'number' &&
    Number.isFinite(options.viewportScale) &&
    options.viewportScale > 0
      ? options.viewportScale
      : 1;
  const labelZoom =
    typeof options.labelViewportScale === 'number' &&
    Number.isFinite(options.labelViewportScale) &&
    options.labelViewportScale > 0
      ? options.labelViewportScale
      : viewportScale;
  const unitScale = resolveLayoutUnitScale(layout);
  const labelScaleComp = resolveStreetLabelScaleComp(labelZoom, scaleComp);
  const w = Math.max(1, options.sceneWidth);
  const h = Math.max(1, options.sceneHeight);
  const bg = options.background ?? 'theme';
  const isUnderworld = palette.isUnderworld;
  const isUpperTier = isUpperTieredCitadel(layout);
  const wallRings = resolveStreetWallRings(layout);
  const suburbZones = layout.suburbZones ?? [];
  const hasExplicitTrees = Array.isArray(layout.trees) && layout.trees.length > 0;
  const p11 = resolvePhase11SurfacePalette(theme, isUnderworld);
  const lod = resolveStreetZoomLod(viewportScale);
  const waterCache = getPreparedWaterCache(layout);
  const preparedBlocks = getPreparedStreetBlocks(layout);
  const landmarks = layout.landmarks ?? [];

  const pass: StreetCanvasPassContext = {
    ctx,
    layout,
    theme,
    options,
    palette,
    scaleComp,
    viewportScale,
    labelZoom,
    unitScale,
    labelScaleComp,
    w,
    h,
    bg,
    isUnderworld,
    isUpperTier,
    wallRings,
    suburbZones,
    hasExplicitTrees,
    p11,
    lod,
    waterCache,
    preparedBlocks,
    landmarks,
  };

  renderCitySubstrateAndContoursPass(pass);
  renderCityFarmsAndBlocksPass(pass);
  renderCityMoatsAndWaterPass(pass);
  renderCityStreetsAndBridgesPass(pass);
  renderCityBuildingsAndPropsPass(pass);
  const bird=layout.projection==='birdseye' && !isUnderworld && !theme.isDark && theme.id!=='tracing-overlay';
  if (bird) {
    ctx.save();
    ctx.lineJoin='round';
    for (const lm of [...landmarks].sort((a,b)=>a.position[1]-b.position[1])) drawMonument(canvasBrush(ctx),lm,viewportScale);
    ctx.restore();
  } else renderCityLandmarksPass(pass);

  // 8. Multi-ring stone fortifications (`walls` outer -> inner -> palace, with graceful `wall` fallback)
  if (wallRings.length > 0) {
    for (let wi = 0; wi < wallRings.length; wi += 1) {
      const ring = wallRings[wi];
      const role = resolveWallRingRole(ring, wi, wallRings.length);
      drawWallRingCanvas(ctx, ring, role, palette, scaleComp, unitScale, bird);
    }
  }

  // 8b. Dedicated elevated monumental bridges / viaducts / grand avenues pass (above river, roofs & walls!)
  if (layout.streets.length > 0) {
    drawMonumentalStreetsCanvas(ctx, layout.streets, p11, theme, labelScaleComp, unitScale);
  }


  renderCityLabelsAndLinksPass(pass);
}

export function renderStreetLayoutOnionSkinToContext(
  ctx: CanvasRenderingContext2D,
  refLayout: StreetLayoutScene,
  theme: ThemeTokens,
  options: RenderStreetLayoutOnionSkinOptions = {},
): void {
  const opacity = clampVal(
    Number.isFinite(options.opacity) ? options.opacity! : 0.3,
    0,
    0.6,
  );
  if (opacity <= 0.005) return;

  const scaleComp = options.scaleComp ?? 1;
  const isDark = options.isDarkSubstrate ?? theme.isDark;
  const ghostWall = isDark ? '#93c5fd' : '#1e3a8a';
  const ghostStreet = isDark ? '#e2e8f0' : '#334155';
  const ghostLandmark = isDark ? '#fcd34d' : '#92400e';
  const ghostLink = isDark ? '#38bdf8' : '#0284c7';

  ctx.save();
  ctx.globalAlpha = opacity;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // 1. Lower-tier wall ring(s) OR terrace outline
  const refWalls = resolveStreetWallRings(refLayout);
  if (refWalls.length > 0) {
    ctx.strokeStyle = ghostWall;
    ctx.lineWidth = Math.max(2.2, 3.0 * scaleComp);
    ctx.setLineDash([9 * scaleComp, 5 * scaleComp]);
    for (let wi = 0; wi < refWalls.length; wi += 1) {
      const wRing = refWalls[wi];
      ctx.beginPath();
      tracePoly(ctx, wRing.outerRing);
      ctx.stroke();
    }
    ctx.setLineDash([]);

    for (let wi = 0; wi < refWalls.length; wi += 1) {
      const gates = refWalls[wi].gates;
      for (let g = 0; g < gates.length; g += 1) {
        const gp = gates[g].position;
        ctx.beginPath();
        ctx.arc(gp[0], gp[1], 5.5 * scaleComp, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
  } else if (
    refLayout.tierMeta?.terraceOuterRing &&
    refLayout.tierMeta.terraceOuterRing.length >= 3
  ) {
    ctx.strokeStyle = ghostWall;
    ctx.lineWidth = Math.max(2.2, 3.0 * scaleComp);
    ctx.setLineDash([9 * scaleComp, 5 * scaleComp]);
    ctx.beginPath();
    tracePoly(ctx, refLayout.tierMeta.terraceOuterRing);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // 2. Lower-tier water contours
  if (refLayout.waterFeatures.length > 0) {
    ctx.strokeStyle = ghostLink;
    ctx.lineWidth = Math.max(1.0, 1.3 * scaleComp);
    ctx.setLineDash([4 * scaleComp, 4 * scaleComp]);
    for (let i = 0; i < refLayout.waterFeatures.length; i += 1) {
      const poly = refLayout.waterFeatures[i].polygon;
      if (poly.length < 3) continue;
      ctx.beginPath();
      tracePoly(ctx, poly);
      ctx.stroke();
    }
    ctx.setLineDash([]);
  }

  // 3. Lower-tier arterial / primary / rail streets
  if (refLayout.streets.length > 0) {
    ctx.strokeStyle = ghostStreet;
    ctx.setLineDash([6 * scaleComp, 4 * scaleComp]);
    for (let i = 0; i < refLayout.streets.length; i += 1) {
      const seg = refLayout.streets[i];
      if (seg.points.length < 2) continue;
      if (seg.kind === 'alley' || seg.kind === 'passage') continue;
      const smoothed = smoothRoutePolyline(seg.points, 2);
      ctx.lineWidth = Math.max(
        1.1,
        (seg.kind === 'arterial' || seg.kind === 'rail' ? 2.4 : 1.5) * scaleComp,
      );
      ctx.beginPath();
      traceLine(ctx, smoothed);
      ctx.stroke();
    }
    ctx.setLineDash([]);
  }

  // 4. Lower-tier landmark footprints & courtyards (ghosted silhouettes + faint titles)
  const landmarks = refLayout.landmarks ?? [];
  if (landmarks.length > 0) {
    ctx.font = `600 ${Math.max(9, 10 * scaleComp)}px ${theme.typography.sansFamily}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let i = 0; i < landmarks.length; i += 1) {
      const lm = landmarks[i];
      if (lm.courtyard && lm.courtyard.length >= 3) {
        ctx.strokeStyle = ghostLandmark;
        ctx.lineWidth = Math.max(0.9, 1.1 * scaleComp);
        ctx.setLineDash([3 * scaleComp, 3 * scaleComp]);
        ctx.beginPath();
        tracePoly(ctx, lm.courtyard);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      if (lm.footprint.length >= 3) {
        ctx.strokeStyle = ghostLandmark;
        ctx.lineWidth = Math.max(1.4, 1.8 * scaleComp);
        ctx.beginPath();
        tracePoly(ctx, lm.footprint);
        ctx.stroke();
      }
      const [cx, cy] = resolveLandmarkCenter(lm);
      if (lm.name.trim()) {
        ctx.fillStyle = ghostLandmark;
        ctx.fillText(lm.name, cx, cy);
      }
    }
  }

  // 5. Lower-tier vertical links highlighted with crisp alignment reticles
  const verticalLinks = refLayout.verticalLinks ?? [];
  if (verticalLinks.length > 0) {
    ctx.strokeStyle = ghostLink;
    ctx.fillStyle = ghostLink;
    ctx.lineWidth = Math.max(1.6, 2.0 * scaleComp);
    for (let i = 0; i < verticalLinks.length; i += 1) {
      const [vx, vy] = verticalLinks[i].position;
      const r = 12 * scaleComp;
      ctx.setLineDash([3.5 * scaleComp, 2.5 * scaleComp]);
      ctx.beginPath();
      ctx.arc(vx, vy, r, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);

      // Precision alignment crosshairs
      ctx.beginPath();
      ctx.moveTo(vx - r * 1.35, vy);
      ctx.lineTo(vx - r * 0.45, vy);
      ctx.moveTo(vx + r * 0.45, vy);
      ctx.lineTo(vx + r * 1.35, vy);
      ctx.moveTo(vx, vy - r * 1.35);
      ctx.lineTo(vx, vy - r * 0.45);
      ctx.moveTo(vx, vy + r * 0.45);
      ctx.lineTo(vx, vy + r * 1.35);
      ctx.stroke();
    }
  }

  ctx.restore();
}
