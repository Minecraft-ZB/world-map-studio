/**
 * World Map Studio — Cartographic Multi-Tier Settlement & Rural Street Layout Renderer
 *
 * Pure TypeScript, zero React / DOM / Zod / SVG-export dependencies.
 * Orchestrates the 4 cohesive Canvas DAG modules under `src/renderer/street/`:
 *   - streetCacheAndLod.ts        (LOD tiers, revision-keyed WeakMap & Path2D caches, palettes, math)
 *   - streetWaterAndWalls.ts      (rivers, harbors, quays, piers, sailboats, walls, gates, moats, bridges)
 *   - streetBuildingsAndLandmarks.ts (farms, trees, stalls, buildings, articulated landmarks, vertical links)
 *   - streetRoadsAndLabels.ts     (L1-L4 cased streets, rails, monumental spans, labels, boundary anchors)
 *
 * Re-exports the complete historical surface so canvasRenderer, runtimeRenderer,
 * drawStreetLayoutSvg, index.ts, and all tests stay 100% compatible.
 */

import type {
  StreetBlockZone,
  StreetLayoutScene,
  ThemeTokens,
  Vec2,
} from '../schema';
import { getStreetLayoutRevision } from '../schema/revision';
import {
  offsetPolyline,
  smoothRoutePolyline,
} from './drawRoutes';
import {
  CLASSICAL_SERIF_FONT,
  computeDockedSailboats,
  computeFarmFurrowControl,
  computeFarmHedgerowDots,
  computeFarmOrchardTrees,
  computePitchedRoofFacets,
  computeQuayMasonryDetails,
  computeSandbarStipples,
  computeWaterRippleSegments,
  derivePitchedRoofColors,
  extractWaterLandShorelines,
  jitterClosedRing,
  jitterPolyline,
  resolveStreetWallRings,
  resolveStreetZoomLod,
  resolveWallRingRole,
  solveMegacityLabels,
} from './streetLayoutGeometry';
import {
  CANVAS_PATH_CHUNK,
  BUILDING_GRID_COLS,
  BUILDING_GRID_ROWS,
  canUseBrowserPath2D,
  clampHatchToPoly,
  clampVal,
  computePolygonBounds,
  computePolygonCentroid,
  computeTerraceCliffHachures,
  deterministicHash,
  ensureLod1FillPathChunks,
  ensureLod1DetailPathChunks,
  ensureLod1ShadowPathChunks,
  expandRingOutward,
  getBuildingDoorway,
  hasFlatDeck, deckFill,
  getBuildingFacets,
  getBuildingJitteredPoly,
  getLod1ThemeBuildingCache,
  getPreparedStreetBlocks,
  getPreparedStreetBuildings,
  getPreparedStreetNetwork,
  getPreparedWaterCache,
  getStreetLayoutBackdropColor,
  getStreetLayoutPalette,
  isPointNearClip,
  isPolyNearClip,
  isUnderworldStreetLayout,
  isUpperTieredCitadel,
  normalizeClosedRing,
  normalizeUprightAngleRad,
  preparedLabelWeakCache,
  resolveBuildingShadowOffset,
  resolveLayoutUnitScale,
  resolveMutedAwningColor,
  resolvePhase11SurfacePalette,
  resolveStreetLabelScaleComp,
  resolveVerticalLinkColor,
  resolveZoneBlockFill,
  safeColor,
  traceLine,
  tracePoly,
  tracePolyOffset,
  type PreparedCasedStreetTier,
  type RenderStreetLayoutOnionSkinOptions,
  type RenderStreetLayoutOptions,
  type StreetLabelPlacement,
  type StreetLayoutPalette,
  type WallCourtyardThemeColors,
} from './street/streetCacheAndLod';
import {
  computeMoatCausewaySpan,
  drawBridgeCanvas,
  drawDockedSailboatsCanvas,
  drawMicroContoursCanvas,
  drawMoatGateCausewayCanvas,
  drawMoatRingCanvas,
  drawWallRingCanvas,
  resolveMoatRings,
  resolveWallDrawSegments,
  resolveWallRoleStyle,
  selectWallBastionPoints,
  splitWallRingByGates,
} from './street/streetWaterAndWalls';
import {
  buildArticulatedLandmarkPlan,
  computeFarmFurrows,
  computeMedialRidgeFallback,
  computeParkTreeDots,
  deriveLandmarkPitchedShades,
  drawArticulatedLandmarkCanvas,
  drawBlockSemanticVoidCanvas,
  drawInteriorFloorplanCanvas,
  drawMarketStallsCanvas,
  drawTreesCanvas,
  drawVerticalLinkCanvas,
  landmarkShadowOffset,
  landmarkSizeOrder,
  resolveEffectiveVoidSemantic,
  resolveInteriorThemePalette,
  resolveLandmarkCenter,
  resolveLandmarkColors,
  type LandmarkVisualStyle,
} from './street/streetBuildingsAndLandmarks';
import {
  computeStreetLabelPlacements,
  drawDistrictLabelsCanvas,
  drawJunctionFilletsAndCulDeSacsCanvas,
  drawMonumentalStreetsCanvas,
  drawStreetLayoutBoundaryAnchors,
  drawStreetRailCanvas,
  drawTreeAlleesCanvas,
} from './street/streetRoadsAndLabels';

export {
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
  drawStreetLayoutBoundaryAnchors,
  expandRingOutward,
  getBuildingDoorway,
  getBuildingFacets,
  getBuildingJitteredPoly,
  getLod1ThemeBuildingCache,
  getPreparedStreetBlocks,
  getPreparedStreetBuildings,
  getPreparedStreetNetwork,
  getStreetLayoutBackdropColor,
  getStreetLayoutPalette,
  isUnderworldStreetLayout,
  isUpperTieredCitadel,
  landmarkShadowOffset,
  landmarkSizeOrder,
  normalizeClosedRing,
  normalizeUprightAngleRad,
  resolveBuildingShadowOffset,
  resolveInteriorThemePalette,
  resolveLandmarkCenter,
  resolveLandmarkColors,
  resolveLayoutUnitScale,
  resolveMoatRings,
  resolveMutedAwningColor,
  resolvePhase11SurfacePalette,
  resolveEffectiveVoidSemantic,
  resolveVerticalLinkColor,
  resolveWallDrawSegments,
  resolveWallRoleStyle,
  resolveZoneBlockFill,
  safeColor,
  selectWallBastionPoints,
  splitWallRingByGates,
  type LandmarkVisualStyle,
  type PreparedCasedStreetTier,
  type RenderStreetLayoutOnionSkinOptions,
  type RenderStreetLayoutOptions,
  type StreetLabelPlacement,
  type StreetLayoutPalette,
  type WallCourtyardThemeColors,
};

export function renderStreetLayoutToContext(
  ctx: CanvasRenderingContext2D,
  layout: StreetLayoutScene,
  theme: ThemeTokens,
  options: RenderStreetLayoutOptions,
): void {
  const palette = getStreetLayoutPalette(theme, layout);
  const scaleComp = options.scaleComp ?? 1;
  const viewportScale =
    typeof options.viewportScale === 'number' &&
    Number.isFinite(options.viewportScale) &&
    options.viewportScale > 0
      ? options.viewportScale
      : 1;
  const unitScale = resolveLayoutUnitScale(layout);
  const labelScaleComp = resolveStreetLabelScaleComp(viewportScale, scaleComp);
  const w = Math.max(1, options.sceneWidth);
  const h = Math.max(1, options.sceneHeight);
  const bg = options.background ?? 'theme';
  const isUnderworld = palette.isUnderworld;
  const isUpperTier = isUpperTieredCitadel(layout);

  // Route C: Professional architectural interior floorplan poche renderer
  if (layout.interiorPlan) {
    drawInteriorFloorplanCanvas(
      ctx,
      layout.interiorPlan,
      theme,
      w,
      h,
      scaleComp,
      options.showGrid !== false,
    );
    return;
  }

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

  const wallRings = resolveStreetWallRings(layout);
  const suburbZones = layout.suburbZones ?? [];
  const hasExplicitTrees = Array.isArray(layout.trees) && layout.trees.length > 0;
  const p11 = resolvePhase11SurfacePalette(theme, isUnderworld);
  const lod = resolveStreetZoomLod(viewportScale);
  const waterCache = getPreparedWaterCache(layout);
  const preparedBlocks = getPreparedStreetBlocks(layout);

  // 0. Subtle city micro-terrain contour lines drawn underneath farm parcels, blocks & roads
  if (layout.microContours && layout.microContours.length > 0) {
    drawMicroContoursCanvas(ctx, layout, palette, scaleComp, unitScale, options.clipBounds);
  }

  // 1. Organic watercolor patchwork agricultural farm parcels (`kind === 'farm'`) with hand-inked furrows, hedgerows & orchards
  const farmBlocks = preparedBlocks.farmBlocks;
  if (farmBlocks.length > 0) {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    const farmAmp = clampVal(0.45 * unitScale, 0.18, 0.55);
    for (let i = 0; i < farmBlocks.length; i += 1) {
      const blk = farmBlocks[i];
      if (blk.polygon.length < 3) continue;
      if (options.clipBounds && !isPolyNearClip(blk.polygon, options.clipBounds, 28)) continue;
      const fill =
        palette.farmFills[deterministicHash(blk.id) % palette.farmFills.length];
      const farmRing = jitterClosedRing(blk.polygon, `farm_${blk.id}`, farmAmp, 22);

      // Feathered watercolor bleed beyond the hedge line: fields melt softly into the paper
      // instead of reading as stark floating green islands.
      ctx.beginPath();
      tracePoly(ctx, farmRing);
      ctx.strokeStyle = fill;
      ctx.globalAlpha = 0.1;
      ctx.lineWidth = Math.max(6, 18 * unitScale);
      ctx.stroke();
      ctx.globalAlpha = 0.16;
      ctx.lineWidth = Math.max(3, 9 * unitScale);
      ctx.stroke();
      ctx.globalAlpha = 1;

      ctx.beginPath();
      tracePoly(ctx, farmRing);
      ctx.fillStyle = fill;
      ctx.fill();

      // Pooled pigment along the inner edge (clipped to the parcel)
      ctx.save();
      ctx.beginPath();
      tracePoly(ctx, farmRing);
      ctx.clip('nonzero');
      ctx.strokeStyle = palette.treeCanopyDark;
      ctx.globalAlpha = 0.09;
      ctx.lineWidth = Math.max(5, 15 * unitScale);
      ctx.beginPath();
      tracePoly(ctx, farmRing);
      ctx.stroke();
      ctx.globalAlpha = 0.11;
      ctx.lineWidth = Math.max(2.4, 6 * unitScale);
      ctx.stroke();
      ctx.restore();

      const furrows = computeFarmFurrows(blk.polygon, Math.max(6.2, 8.8 * Math.max(0.7, unitScale)));
      if (furrows.length > 0) {
        ctx.strokeStyle = palette.farmFurrow;
        ctx.lineWidth = Math.max(0.38, 0.62 * Math.min(unitScale, scaleComp));
        ctx.beginPath();
        for (let f = 0; f < furrows.length; f += 1) {
          const [p0, p1] = furrows[f];
          const ctrl = computeFarmFurrowControl(p0, p1, i, f, unitScale);
          ctx.moveTo(p0[0], p0[1]);
          ctx.quadraticCurveTo(ctrl[0], ctrl[1], p1[0], p1[1]);
        }
        ctx.stroke();
      }

      // Organic watercolor sage-olive woodland copses inside ~1/3 of outer transition fields
      const orchardTrees = computeFarmOrchardTrees(blk.polygon, blk.id, unitScale);
      if (orchardTrees.length > 0) {
        ctx.fillStyle = palette.treeShadow;
        ctx.beginPath();
        for (let oi = 0; oi < orchardTrees.length; oi += 1) {
          const ot = orchardTrees[oi];
          ctx.moveTo(ot.pos[0] + ot.r * 0.34 + ot.r * 0.92, ot.pos[1] + ot.r * 0.38);
          ctx.arc(ot.pos[0] + ot.r * 0.34, ot.pos[1] + ot.r * 0.38, ot.r * 0.92, 0, Math.PI * 2);
        }
        ctx.fill('nonzero');

        ctx.fillStyle = palette.treeCanopyMid;
        ctx.beginPath();
        for (let oi = 0; oi < orchardTrees.length; oi += 1) {
          const ot = orchardTrees[oi];
          ctx.moveTo(ot.pos[0] + ot.r * 1.06, ot.pos[1]);
          ctx.arc(ot.pos[0], ot.pos[1], ot.r * 1.06, 0, Math.PI * 2);
        }
        ctx.fill('nonzero');

        ctx.fillStyle = palette.treeCanopyLight;
        ctx.beginPath();
        for (let oi = 0; oi < orchardTrees.length; oi += 1) {
          const ot = orchardTrees[oi];
          ctx.moveTo(ot.pos[0] - ot.r * 0.24 + ot.r * 0.5, ot.pos[1] - ot.r * 0.24);
          ctx.arc(ot.pos[0] - ot.r * 0.24, ot.pos[1] - ot.r * 0.24, ot.r * 0.5, 0, Math.PI * 2);
        }
        ctx.fill('nonzero');

        ctx.strokeStyle = palette.treeStroke;
        ctx.globalAlpha = 0.28;
        ctx.lineWidth = Math.max(0.18, 0.38 * Math.min(unitScale, scaleComp));
        ctx.beginPath();
        for (let oi = 0; oi < orchardTrees.length; oi += 1) {
          const ot = orchardTrees[oi];
          ctx.moveTo(ot.pos[0] + ot.r, ot.pos[1]);
          ctx.arc(ot.pos[0], ot.pos[1], ot.r, 0, Math.PI * 2);
        }
        ctx.stroke();
        ctx.globalAlpha = 1;
      }

      // Delicate organic hedgerow clumps hugging farm boundaries
      const hedges = computeFarmHedgerowDots(blk.polygon, blk.id, unitScale);
      if (hedges.length > 0) {
        ctx.fillStyle = palette.treeCanopyDark;
        ctx.globalAlpha = 0.44;
        ctx.beginPath();
        for (let hi = 0; hi < hedges.length; hi += 1) {
          const hd = hedges[hi];
          ctx.moveTo(hd.pos[0] + hd.r, hd.pos[1]);
          ctx.arc(hd.pos[0], hd.pos[1], hd.r, 0, Math.PI * 2);
        }
        ctx.fill('nonzero');
        ctx.globalAlpha = 1;
      }

      ctx.beginPath();
      tracePoly(ctx, farmRing);
      // Soft hand-inked hedgerow band under the fine ink border
      ctx.strokeStyle = palette.treeCanopyDark;
      ctx.globalAlpha = 0.28;
      ctx.lineWidth = Math.max(1.0, 1.8 * unitScale);
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.strokeStyle = palette.farmBorder;
      ctx.lineWidth = Math.max(0.45, 0.78 * Math.min(unitScale, scaleComp));
      ctx.stroke();
    }
    ctx.restore();
  }

  // 1b. Gate suburbs (`suburbZones`) ground pads outside the outer wall (drawn before moats & walls!)
  if (suburbZones.length > 0) {
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    for (let i = 0; i < suburbZones.length; i += 1) {
      const sub = suburbZones[i];
      if (sub.polygon.length < 3) continue;
      if (options.clipBounds && !isPolyNearClip(sub.polygon, options.clipBounds, 24)) continue;
      ctx.beginPath();
      tracePoly(ctx, sub.polygon);
      ctx.fillStyle = palette.suburbFill;
      ctx.fill();
      ctx.strokeStyle = palette.suburbStroke;
      ctx.lineWidth = Math.max(0.65, 0.85 * scaleComp);
      ctx.stroke();
    }
    ctx.restore();
  }

  // 2. Functional urban district blocks (`blocks` excluding `'farm'`) — drawn BEFORE moats & waterFeatures
  //    so through-rivers, moats, and split river-island canals flow continuously without opaque block clipping.
  const { urbanBlocks, urbanBBoxes } = preparedBlocks;
  if (urbanBlocks.length > 0) {
    const blockStrokeW = lod.isMacroOverview
      ? Math.max(0.18, 0.42 * Math.min(unitScale, scaleComp))
      : clampVal(0.65 / viewportScale, 0.05, 0.52);
    const blkClip = options.clipBounds;
    const bMinX = blkClip ? blkClip[0] - 24 : -Infinity;
    const bMinY = blkClip ? blkClip[1] - 24 : -Infinity;
    const bMaxX = blkClip ? blkClip[2] + 24 : Infinity;
    const bMaxY = blkClip ? blkClip[3] + 24 : Infinity;

    const visibleBlocks: StreetBlockZone[] = [];
    const fillBuckets = new Map<string, StreetBlockZone[]>();
    const strokeBlocks: StreetBlockZone[] = [];
    const isTracingBlock = theme.id === 'tracing-overlay';

    for (let i = 0; i < urbanBlocks.length; i += 1) {
      if (blkClip) {
        const base = i * 4;
        if (
          urbanBBoxes[base + 2] < bMinX ||
          urbanBBoxes[base] > bMaxX ||
          urbanBBoxes[base + 3] < bMinY ||
          urbanBBoxes[base + 1] > bMaxY
        ) {
          continue;
        }
      }
      const blk = urbanBlocks[i];
      visibleBlocks.push(blk);
      const fillCol = resolveZoneBlockFill(blk, palette, theme);
      let grp = fillBuckets.get(fillCol);
      if (!grp) {
        grp = [];
        fillBuckets.set(fillCol, grp);
      }
      grp.push(blk);
      if (!lod.isMacroOverview || isTracingBlock || blk.kind === 'plaza' || blk.kind === 'park') {
        strokeBlocks.push(blk);
      }
    }

    if (visibleBlocks.length > 0) {
      ctx.save();
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';

      // Batched chunked block ground washes (eliminates 1,800 separate fill calls per frame!)
      for (const [fillCol, grp] of fillBuckets.entries()) {
        ctx.fillStyle = fillCol;
        ctx.beginPath();
        let fc = 0;
        for (let k = 0; k < grp.length; k += 1) {
          tracePoly(ctx, grp[k].polygon);
          fc += 1;
          if (fc >= CANVAS_PATH_CHUNK) {
            ctx.fill('nonzero');
            ctx.beginPath();
            fc = 0;
          }
        }
        if (fc > 0) ctx.fill('nonzero');
      }

      if (strokeBlocks.length > 0) {
        ctx.strokeStyle = palette.blockStroke;
        ctx.lineWidth = blockStrokeW;
        ctx.beginPath();
        let sc = 0;
        for (let k = 0; k < strokeBlocks.length; k += 1) {
          tracePoly(ctx, strokeBlocks[k].polygon);
          sc += 1;
          if (sc >= CANVAS_PATH_CHUNK) {
            ctx.stroke();
            ctx.beginPath();
            sc = 0;
          }
        }
        if (sc > 0) ctx.stroke();
      }

      for (let i = 0; i < visibleBlocks.length; i += 1) {
        const blk = visibleBlocks[i];
        const voidSem = resolveEffectiveVoidSemantic(blk, layout);
        if (voidSem) {
          drawBlockSemanticVoidCanvas(ctx, blk, voidSem, palette, theme, unitScale);
          continue;
        }
        if (blk.kind === 'park' && !hasExplicitTrees) {
          const dots = computeParkTreeDots(blk.polygon, blk.id);
          const dotR = Math.max(1.8, 4.2 * unitScale);
          for (let d = 0; d < dots.length; d += 1) {
            const [tx, ty] = dots[d];
            ctx.beginPath();
            ctx.arc(tx, ty, dotR, 0, Math.PI * 2);
            ctx.fillStyle = palette.parkTreeFill;
            ctx.fill();
          }
        }

        // Open interior courtyard / garden center carved out by perimeter-block layout
        if (blk.courtyard && blk.courtyard.length >= 3) {
          const isGarden = Boolean(blk.hasCourtyardGarden) || blk.zoneArchetype === 'noble_wealthy';
          ctx.beginPath();
          tracePoly(ctx, blk.courtyard);
          ctx.fillStyle = isGarden ? p11.gardenFill : p11.stoneFill;
          ctx.fill('nonzero');
          if (!lod.isMacroOverview || isGarden) {
            ctx.strokeStyle = isGarden ? p11.gardenStroke : p11.stoneStroke;
            ctx.globalAlpha = isGarden ? 0.55 : 0.7;
            ctx.lineWidth = lod.isStreetLevel
              ? clampVal(0.65 / viewportScale, 0.04, 0.38)
              : Math.max(0.2, 0.55 * Math.min(unitScale, scaleComp));
            ctx.stroke();
            ctx.globalAlpha = 1;
          }

          const [gcx, gcy] = computePolygonCentroid(blk.courtyard);
          const [gMinX, gMinY, gMaxX, gMaxY] = computePolygonBounds(blk.courtyard);
          const gW = gMaxX - gMinX;
          const gH = gMaxY - gMinY;

          // Subtle ashlar stone paving joints & central well/fountain inside paved courtyards
          if (!isGarden && !lod.isMacroOverview && gW >= 14 * unitScale && gH >= 14 * unitScale) {
            ctx.save();
            ctx.beginPath();
            tracePoly(ctx, blk.courtyard);
            ctx.clip();
            const step = Math.max(4.5, 8.5 * unitScale);
            ctx.strokeStyle = p11.stoneStroke;
            ctx.globalAlpha = lod.isStreetLevel ? 0.42 : 0.24;
            ctx.lineWidth = clampVal(0.45 / viewportScale, 0.03, 0.24);
            ctx.beginPath();
            for (let gx = gMinX + step; gx < gMaxX; gx += step) {
              ctx.moveTo(gx, gMinY);
              ctx.lineTo(gx, gMaxY);
            }
            for (let gy = gMinY + step; gy < gMaxY; gy += step) {
              ctx.moveTo(gMinX, gy);
              ctx.lineTo(gMaxX, gy);
            }
            ctx.stroke();
            ctx.restore();

            // Deterministic central courtyard stone well / fountain
            const ch = deterministicHash(blk.id);
            if ((ch & 3) === 0 && Math.min(gW, gH) >= 18 * unitScale) {
              const wr = Math.max(1.2, Math.min(3.2, Math.min(gW, gH) * 0.09));
              ctx.fillStyle = palette.waterFill;
              ctx.strokeStyle = p11.stoneStroke;
              ctx.lineWidth = Math.max(0.25, 0.65 * Math.min(unitScale, scaleComp));
              ctx.beginPath();
              ctx.arc(gcx, gcy, wr, 0, Math.PI * 2);
              ctx.fill();
              ctx.stroke();
            }
          }

          // Crisp courtyard stone kerb inner hairline at LOD 3 street-level stroll
          if (lod.isStreetLevel && blk.courtyard.length >= 3) {
            ctx.beginPath();
            for (let ci = 0; ci < blk.courtyard.length; ci += 1) {
              const px = gcx + (blk.courtyard[ci][0] - gcx) * 0.88;
              const py = gcy + (blk.courtyard[ci][1] - gcy) * 0.88;
              if (ci === 0) ctx.moveTo(px, py);
              else ctx.lineTo(px, py);
            }
            ctx.closePath();
            ctx.strokeStyle = isGarden ? p11.gardenStroke : p11.stoneStroke;
            ctx.globalAlpha = 0.45;
            ctx.lineWidth = clampVal(0.45 / viewportScale, 0.03, 0.25);
            ctx.stroke();
            ctx.globalAlpha = 1;
          }

          if (isGarden && gW >= 12 * unitScale && gH >= 12 * unitScale) {
            ctx.strokeStyle = p11.gardenPath;
            ctx.lineWidth = Math.max(0.38, 1.15 * Math.min(unitScale, scaleComp));
            ctx.beginPath();
            ctx.moveTo(gcx - gW * 0.28, gcy);
            ctx.lineTo(gcx + gW * 0.28, gcy);
            ctx.moveTo(gcx, gcy - gH * 0.28);
            ctx.lineTo(gcx, gcy + gH * 0.28);
            ctx.stroke();

            // Organic asymmetric sage-olive garden tree & shrub cluster + central stone basin
            const gh = deterministicHash(blk.id);
            const shrubCount = 3 + (gh % 4);
            const baseSr = Math.max(1.2, Math.min(4.0, Math.min(gW, gH) * 0.13));
            ctx.fillStyle = p11.shrubFill;
            ctx.beginPath();
            for (let si = 0; si < shrubCount; si += 1) {
              const ang = ((gh % 360) * Math.PI) / 180 + si * 1.85 + ((gh >> (si * 3)) & 7) * 0.14;
              const dist = Math.min(gW, gH) * (0.14 + (((gh >> (si * 4 + 2)) & 7) / 7) * 0.16);
              const sr = baseSr * (0.76 + (((gh >> (si * 2 + 5)) & 3) / 3) * 0.5);
              const sx = gcx + Math.cos(ang) * dist;
              const sy = gcy + Math.sin(ang) * dist;
              ctx.moveTo(sx + sr, sy);
              ctx.arc(sx, sy, sr, 0, Math.PI * 2);
            }
            ctx.fill('nonzero');

            if (Math.min(gW, gH) >= 20 * unitScale) {
              const fr = Math.max(1.1, Math.min(2.8, Math.min(gW, gH) * 0.08));
              ctx.fillStyle = palette.waterFill;
              ctx.strokeStyle = p11.stoneStroke;
              ctx.lineWidth = Math.max(0.22, 0.55 * Math.min(unitScale, scaleComp));
              ctx.beginPath();
              ctx.arc(gcx, gcy, fr, 0, Math.PI * 2);
              ctx.fill();
              ctx.stroke();
            }
          }
        }
      }
      ctx.restore();
    }
  }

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

          const planks = computeFarmFurrows(wf.piers[p], Math.max(2.2, 5.2 * unitScale));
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

  // 4. Flat ground-level 4-tier capillary street hierarchy (`dirt_path` -> `passage` -> `alley` -> `street` -> `arterial` -> `rail`)
  //    - LOD 1 (`< 1.25`): L4 `passage` strokes strictly suppressed so panoramas read clean & grand;
  //    - LOD 2 (`1.25–3.20`): L4 `passage` fades in smoothly (`lod.passageAlpha`) with delicate warm paving;
  //    - LOD 3 (`>= 3.20` to `24.0`): Full crisp L4 `passage` walkability alongside L1–L3 avenues & alleys.
  //    Only genuinely elevated spans (`monumental_bridge` / `viaduct`) render later above water & roofs!
  if (layout.streets.length > 0) {
    const preparedStreets = getPreparedStreetNetwork(layout, unitScale);
    const { dirtPaths, passages, alleys, streets, arterials, groundAvenues, rails } = preparedStreets;
    const stClip = options.clipBounds;
    const sMinX = stClip ? stClip[0] - 28 : -Infinity;
    const sMinY = stClip ? stClip[1] - 28 : -Infinity;
    const sMaxX = stClip ? stClip[2] + 28 : Infinity;
    const sMaxY = stClip ? stClip[3] + 28 : Infinity;

    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    if (dirtPaths.length > 0) {
      for (let i = 0; i < dirtPaths.length; i += 1) {
        const seg = dirtPaths[i];
        const smoothed = smoothRoutePolyline(seg.points, 3);
        const baseW = Math.max(1.0, seg.width);
        ctx.strokeStyle = palette.dirtBed;
        ctx.lineWidth = baseW;
        ctx.beginPath();
        traceLine(ctx, smoothed);
        ctx.stroke();

        ctx.strokeStyle = palette.dirtVerge;
        ctx.lineWidth = Math.max(0.32, 1.1 * Math.min(unitScale, scaleComp));
        ctx.setLineDash([Math.max(1.8, 4.5 * unitScale), Math.max(1.8, 4.5 * unitScale)]);
        const left = offsetPolyline(smoothed, baseW * 0.48);
        const right = offsetPolyline(smoothed, -baseW * 0.48);
        ctx.beginPath();
        traceLine(ctx, left);
        ctx.stroke();
        ctx.beginPath();
        traceLine(ctx, right);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }

    const drawPreparedCasedTier = (
      tier: PreparedCasedStreetTier,
      casingColor: string,
      fillColor: string,
      casingDelta: number,
      isPrimaryCorridor: boolean,
      alpha = 1,
    ): void => {
      const count = tier.pts.length;
      if (count === 0 || alpha <= 0.005) return;

      // Group visible polylines by quantized width key so hundreds of alleys/passages batch
      // cleanly into 128-segment strokes with strictly `'butt'` caps (zero protruding blisters!)
      const byWidth = new Map<number, number[]>();
      const widthSum = new Map<number, number>();
      let visibleCount = 0;
      const { bboxes, widthKeys, widths, pts } = tier;
      for (let i = 0; i < count; i += 1) {
        if (stClip) {
          const base = i * 4;
          if (
            bboxes[base + 2] < sMinX ||
            bboxes[base] > sMaxX ||
            bboxes[base + 3] < sMinY ||
            bboxes[base + 1] > sMaxY
          ) {
            continue;
          }
        }
        const wk = widthKeys[i];
        let arr = byWidth.get(wk);
        if (!arr) {
          arr = [];
          byWidth.set(wk, arr);
          widthSum.set(wk, 0);
        }
        arr.push(i);
        widthSum.set(wk, widthSum.get(wk)! + widths[i]);
        visibleCount += 1;
      }
      if (visibleCount === 0) return;

      const prevAlpha = ctx.globalAlpha;
      if (alpha < 0.999) ctx.globalAlpha = prevAlpha * alpha;
      ctx.lineCap = 'butt';
      ctx.lineJoin = 'round';

      const strokeWidthBuckets = (strokeCol: string, extraW: number): void => {
        ctx.strokeStyle = strokeCol;
        for (const [wk, indices] of byWidth.entries()) {
          const avgW = widthSum.get(wk)! / indices.length;
          ctx.lineWidth = avgW + extraW;
          ctx.beginPath();
          let chunk = 0;
          for (let k = 0; k < indices.length; k += 1) {
            traceLine(ctx, pts[indices[k]]);
            chunk += 1;
            if (chunk >= CANVAS_PATH_CHUNK) {
              ctx.stroke();
              ctx.beginPath();
              chunk = 0;
            }
          }
          if (chunk > 0) ctx.stroke();
        }
      };

      // Subtle warm torchlight corridor halo on underworld arterial/primary corridors
      if (isUnderworld && isPrimaryCorridor) {
        strokeWidthBuckets(palette.torchGlow, Math.max(4, 10 * unitScale));
      }

      strokeWidthBuckets(casingColor, casingDelta);
      strokeWidthBuckets(fillColor, 0);

      if (alpha < 0.999) ctx.globalAlpha = prevAlpha;
      ctx.lineCap = 'round';
    };

    const passageCasingW = lod.isStreetLevel
      ? Math.max(0.16, 0.78 * unitScale)
      : Math.max(0.14, 0.72 * unitScale);
    const alleyCasingW =
      lod.isMacroOverview && alleys.pts.length >= 120
        ? Math.max(0.2, 1.05 * unitScale)
        : Math.max(0.28, 1.45 * unitScale);
    const streetCasingW = Math.max(0.42, 2.1 * unitScale);
    const arterialCasingW = Math.max(0.62, 2.9 * unitScale);

    // 4a. Curb-fillet junction aprons & cul-de-sac turning heads UNDER road fills (zero white donuts!)
    drawJunctionFilletsAndCulDeSacsCanvas(ctx, layout, palette, unitScale, options.clipBounds);

    // L4 pedestrian passages: render softly even at LOD 1 so rowhouse lanes never look like blank 9m gaps!
    const passageAlpha = lod.isMacroOverview ? 0.58 : Math.max(0.58, lod.passageAlpha);
    drawPreparedCasedTier(
      passages,
      palette.passageCasing,
      palette.passageFill,
      passageCasingW,
      false,
      passageAlpha,
    );
    drawPreparedCasedTier(alleys, palette.alleyCasing, palette.alleyFill, alleyCasingW, false);
    drawPreparedCasedTier(streets, palette.streetCasing, palette.streetFill, streetCasingW, true);
    drawPreparedCasedTier(arterials, palette.arterialCasing, palette.arterialFill, arterialCasingW, true);

    if (groundAvenues.pts.length > 0) {
      drawPreparedCasedTier(
        groundAvenues,
        p11.monumentalParapet,
        p11.monumentalDeck,
        arterialCasingW * 1.15,
        true,
      );
    }

    for (let i = 0; i < rails.length; i += 1) {
      drawStreetRailCanvas(ctx, rails[i], palette, theme, scaleComp, unitScale);
    }

    // 4c. Rhythmic double-row boulevard trees (`treeAllee: true` / Haussmann / Modern)
    drawTreeAlleesCanvas(ctx, layout, palette, unitScale, options.clipBounds);

    ctx.restore();
  }

  // 5. Bridges spanning over waterways & stone moat gate causeways
  for (let i = 0; i < layout.waterFeatures.length; i += 1) {
    const bridges = layout.waterFeatures[i].bridges;
    if (!bridges || bridges.length === 0) continue;
    for (let b = 0; b < bridges.length; b += 1) {
      drawBridgeCanvas(ctx, bridges[b], palette, scaleComp, unitScale);
    }
  }
  for (let i = 0; i < wallRings.length; i += 1) {
    if (wallRings[i].hasMoat) {
      drawMoatGateCausewayCanvas(ctx, wallRings[i], palette, scaleComp, unitScale);
    }
  }

  // 6. 3-Tier Cartographic LOD Buildings (14,000–26,000+ deep-eave buildings at silky 60 FPS!)
  //    - LOD 1 (`zoom < 1.25`): Borderless muted-solid zone-palette architectural massing + soft
  //      translucent SE cast shadow (`rgba(64, 48, 34, 0.14)`). ZERO dark waffle outlines or ridge noise!
  //    - LOD 2 (`1.25 <= zoom < 3.20`): Smooth alpha fade-in of crisp warm sepia hairlines (`0.35–0.6px`)
  //      delineating wide-eave rowhouses, manor courtyards & L/U wing joints!
  //    - LOD 3 (`zoom >= 3.20` to `24.0`): Full crisp deep-eave craft — dual-slope & 4-slope hipped pitched roofs,
  //      deeper eave-overhang cast + soft contact shadows, hand-drawn ink micro-jitter, tile hatching & doorways!
  const preparedBuildings = getPreparedStreetBuildings(layout);
  if (preparedBuildings.buildings.length > 0) {
    const clip = options.clipBounds;
    const pad = 6 * unitScale + 2;
    const cMinX = clip ? clip[0] - pad : -Infinity;
    const cMinY = clip ? clip[1] - pad : -Infinity;
    const cMaxX = clip ? clip[2] + pad : Infinity;
    const cMaxY = clip ? clip[3] + pad : Infinity;
    const { buildings, bboxes, tierRanges, allBounds, gridBuckets, gridInvW, gridInvH } = preparedBuildings;
    const isTracingTheme = theme.id === 'tracing-overlay' && !isUnderworld;
    const themeCache = getLod1ThemeBuildingCache(preparedBuildings, palette, theme);

    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    if (lod.isMacroOverview) {
      // ------------------------------------------------------------------
      // LOD 1 · Macro Overview (`zoom < 1.25`): Borderless Warm Massing
      // ------------------------------------------------------------------
      if (canUseBrowserPath2D(ctx)) {
        // Ultra-fast browser Path2D chunk cache with chunk-level frustum culling:
        // zero JS->C++ moveTo/lineTo overhead & zero pan boundary spikes across 26k roofs!
        const shadowChunks = ensureLod1ShadowPathChunks(preparedBuildings);
        ctx.fillStyle = palette.buildingShadow;
        for (let i = 0; i < shadowChunks.length; i += 1) {
          const ch = shadowChunks[i];
          if (clip && (ch.maxX < cMinX || ch.minX > cMaxX || ch.maxY < cMinY || ch.minY > cMaxY)) {
            continue;
          }
          ctx.fill(ch.path, 'nonzero');
        }

        const fillChunks = ensureLod1FillPathChunks(preparedBuildings, themeCache);
        for (let g = 0; g < fillChunks.length; g += 1) {
          ctx.fillStyle = fillChunks[g].color;
          const chunks = fillChunks[g].chunks;
          for (let ci = 0; ci < chunks.length; ci += 1) {
            const ch = chunks[ci];
            if (clip && (ch.maxX < cMinX || ch.minX > cMaxX || ch.maxY < cMinY || ch.minY > cMaxY)) {
              continue;
            }
            ctx.fill(ch.path, 'nonzero');
          }
        }

        // Wave 7 LOD 1 2.5D sculptural roof detail: shaded SE slopes, mansard/tower crownPoly,
        // sunlit ridges, white Jiangnan matouqiang gable caps & whisper-thin eave hairlines!
        const details = ensureLod1DetailPathChunks(preparedBuildings, themeCache);
        if (details.shadedChunks.length > 0 && !isTracingTheme) {
          ctx.fillStyle = isUnderworld || theme.isDark ? 'rgba(6, 10, 18, 0.30)' : 'rgba(54, 38, 22, 0.20)';
          for (let ci = 0; ci < details.shadedChunks.length; ci += 1) {
            const ch = details.shadedChunks[ci];
            if (clip && (ch.maxX < cMinX || ch.minX > cMaxX || ch.maxY < cMinY || ch.minY > cMaxY)) continue;
            ctx.fill(ch.path, 'nonzero');
          }
        }
        if (details.crownChunks.length > 0) {
          ctx.fillStyle = isUnderworld || theme.isDark ? 'rgba(205, 220, 238, 0.16)' : 'rgba(255, 248, 232, 0.26)';
          for (let ci = 0; ci < details.crownChunks.length; ci += 1) {
            const ch = details.crownChunks[ci];
            if (clip && (ch.maxX < cMinX || ch.minX > cMaxX || ch.maxY < cMinY || ch.minY > cMaxY)) continue;
            ctx.fill(ch.path, 'nonzero');
          }
        }
        if (details.ridgeChunks.length > 0 && !isTracingTheme) {
          ctx.strokeStyle = palette.buildingRidge;
          ctx.globalAlpha = 0.42;
          ctx.lineWidth = Math.max(0.18, 0.42 * unitScale);
          for (let ci = 0; ci < details.ridgeChunks.length; ci += 1) {
            const ch = details.ridgeChunks[ci];
            if (clip && (ch.maxX < cMinX || ch.minX > cMaxX || ch.maxY < cMinY || ch.minY > cMaxY)) continue;
            ctx.stroke(ch.path);
          }
          ctx.globalAlpha = 1;
        }
        if (details.matouqiangChunks.length > 0 && !isTracingTheme) {
          ctx.strokeStyle = theme.isDark ? 'rgba(226, 232, 240, 0.72)' : 'rgba(250, 247, 240, 0.88)';
          ctx.lineWidth = Math.max(0.32, 0.75 * unitScale);
          for (let ci = 0; ci < details.matouqiangChunks.length; ci += 1) {
            const ch = details.matouqiangChunks[ci];
            if (clip && (ch.maxX < cMinX || ch.minX > cMaxX || ch.maxY < cMinY || ch.minY > cMaxY)) continue;
            ctx.stroke(ch.path);
          }
        }
        // Subtle eave hairline giving every single building crisp architectural silhouette at overview
        if (details.eaveChunks.length > 0) {
          ctx.strokeStyle = palette.buildingStroke;
          ctx.globalAlpha = isTracingTheme ? 0.24 : 0.26;
          ctx.lineWidth = Math.max(0.14, 0.28 * unitScale);
          for (let ci = 0; ci < details.eaveChunks.length; ci += 1) {
            const ch = details.eaveChunks[ci];
            if (clip && (ch.maxX < cMinX || ch.minX > cMaxX || ch.maxY < cMinY || ch.minY > cMaxY)) continue;
            ctx.stroke(ch.path);
          }
          ctx.globalAlpha = 1;
        }
      } else {
        // Direct chunked Canvas 2D path (Node tests & partial-clip LOD 1 views) with floor-scaled shadows
        ctx.fillStyle = palette.buildingShadow;
        ctx.beginPath();
        let shCount = 0;
        for (let tIdx = 0; tIdx < 3; tIdx += 1) {
          const tierNum = (tIdx + 1) as 1 | 2 | 3;
          const [start, end] = tierRanges[tIdx];
          for (let i = start; i < end; i += 1) {
            if (clip) {
              const base = i * 4;
              if (
                bboxes[base + 2] < cMinX ||
                bboxes[base] > cMaxX ||
                bboxes[base + 3] < cMinY ||
                bboxes[base + 1] > cMaxY
              ) {
                continue;
              }
            }
            const [rawOx, rawOy] = resolveBuildingShadowOffset(tierNum, unitScale, buildings[i].heightFloors);
            tracePolyOffset(ctx, buildings[i].polygon, rawOx * 0.72, rawOy * 0.76);
            shCount += 1;
            if (shCount >= CANVAS_PATH_CHUNK) {
              ctx.fill('nonzero');
              ctx.beginPath();
              shCount = 0;
            }
          }
        }
        if (shCount > 0) ctx.fill('nonzero');

        for (let gi = 0; gi < themeCache.colorGroups.length; gi += 1) {
          const { color, indices } = themeCache.colorGroups[gi];
          ctx.fillStyle = color;
          ctx.beginPath();
          let fc = 0;
          for (let k = 0; k < indices.length; k += 1) {
            const idx = indices[k];
            if (clip) {
              const base = idx * 4;
              if (
                bboxes[base + 2] < cMinX ||
                bboxes[base] > cMaxX ||
                bboxes[base + 3] < cMinY ||
                bboxes[base + 1] > cMaxY
              ) {
                continue;
              }
            }
            tracePoly(ctx, buildings[idx].polygon);
            fc += 1;
            if (fc >= CANVAS_PATH_CHUNK) {
              ctx.fill('nonzero');
              ctx.beginPath();
              fc = 0;
            }
          }
          if (fc > 0) ctx.fill('nonzero');
        }

        // Only `tracing-overlay` keeps a whisper-thin technical line at overview zoom
        if (isTracingTheme) {
          ctx.strokeStyle = palette.buildingStroke;
          ctx.globalAlpha = 0.22;
          ctx.lineWidth = Math.max(0.16, 0.24 * unitScale);
          ctx.beginPath();
          let trc = 0;
          for (let i = 0; i < buildings.length; i += 1) {
            if (clip) {
              const base = i * 4;
              if (
                bboxes[base + 2] < cMinX ||
                bboxes[base] > cMaxX ||
                bboxes[base + 3] < cMinY ||
                bboxes[base + 1] > cMaxY
              ) {
                continue;
              }
            }
            tracePoly(ctx, buildings[i].polygon);
            trc += 1;
            if (trc >= CANVAS_PATH_CHUNK) {
              ctx.stroke();
              ctx.beginPath();
              trc = 0;
            }
          }
          if (trc > 0) ctx.stroke();
          ctx.globalAlpha = 1;
        }
      }
    } else {
      // ------------------------------------------------------------------
      // LOD 2 (`1.25 <= zoom < 3.20`) & LOD 3 (`zoom >= 3.20` to `24.0`)
      // ------------------------------------------------------------------
      const visibleByTier: [number[], number[], number[]] = [[], [], []];
      let visibleTotal = 0;
      const t1End = tierRanges[0][1];
      const t2End = tierRanges[1][1];

      if (clip && gridBuckets) {
        const cx0 = clampVal(Math.floor((cMinX - allBounds[0]) * gridInvW), 0, BUILDING_GRID_COLS - 1);
        const cx1 = clampVal(Math.floor((cMaxX - allBounds[0]) * gridInvW), 0, BUILDING_GRID_COLS - 1);
        const cy0 = clampVal(Math.floor((cMinY - allBounds[1]) * gridInvH), 0, BUILDING_GRID_ROWS - 1);
        const cy1 = clampVal(Math.floor((cMaxY - allBounds[1]) * gridInvH), 0, BUILDING_GRID_ROWS - 1);
        const queriedCells = (cx1 - cx0 + 1) * (cy1 - cy0 + 1);
        if (queriedCells < BUILDING_GRID_COLS * BUILDING_GRID_ROWS * 0.72) {
          preparedBuildings.stampCounter += 1;
          if (preparedBuildings.stampCounter >= 0xfffffff0) {
            preparedBuildings.visitStamp.fill(0);
            preparedBuildings.stampCounter = 1;
          }
          const stamp = preparedBuildings.stampCounter;
          const visitStamp = preparedBuildings.visitStamp;
          for (let gy = cy0; gy <= cy1; gy += 1) {
            const rowOff = gy * BUILDING_GRID_COLS;
            for (let gx = cx0; gx <= cx1; gx += 1) {
              const cell = gridBuckets[rowOff + gx];
              for (let k = 0; k < cell.length; k += 1) {
                const idx = cell[k];
                if (visitStamp[idx] === stamp) continue;
                visitStamp[idx] = stamp;
                const base = idx * 4;
                if (
                  bboxes[base + 2] < cMinX ||
                  bboxes[base] > cMaxX ||
                  bboxes[base + 3] < cMinY ||
                  bboxes[base + 1] > cMaxY
                ) {
                  continue;
                }
                const tIdx = idx < t1End ? 0 : idx < t2End ? 1 : 2;
                visibleByTier[tIdx].push(idx);
                visibleTotal += 1;
              }
            }
          }
        } else {
          for (let tIdx = 0; tIdx < 3; tIdx += 1) {
            const [start, end] = tierRanges[tIdx];
            const bucket = visibleByTier[tIdx];
            for (let i = start; i < end; i += 1) {
              const base = i * 4;
              if (
                bboxes[base + 2] < cMinX ||
                bboxes[base] > cMaxX ||
                bboxes[base + 3] < cMinY ||
                bboxes[base + 1] > cMaxY
              ) {
                continue;
              }
              bucket.push(i);
              visibleTotal += 1;
            }
          }
        }
      } else {
        for (let tIdx = 0; tIdx < 3; tIdx += 1) {
          const [start, end] = tierRanges[tIdx];
          const bucket = visibleByTier[tIdx];
          for (let i = start; i < end; i += 1) {
            if (clip) {
              const base = i * 4;
              if (
                bboxes[base + 2] < cMinX ||
                bboxes[base] > cMaxX ||
                bboxes[base + 3] < cMinY ||
                bboxes[base + 1] > cMaxY
              ) {
                continue;
              }
            }
            bucket.push(i);
            visibleTotal += 1;
          }
        }
      }

      if (visibleTotal > 0) {
        const useJitter = lod.isStreetLevel;
        const polyAt = (idx: number): Vec2[] =>
          useJitter ? getBuildingJitteredPoly(preparedBuildings, idx) : buildings[idx].polygon;

        // 1. Chunked deep-eave SE cast drop shadows (eliminates Blink O(N^2) closePath() stall!)
        ctx.fillStyle = palette.buildingShadow;
        ctx.beginPath();
        let shCount = 0;
        for (let tIdx = 0; tIdx < 3; tIdx += 1) {
          const tierNum = (tIdx + 1) as 1 | 2 | 3;
          const [ox, oy] = resolveBuildingShadowOffset(tierNum, unitScale);
          const shScale = lod.isStreetLevel ? 1.04 : 0.8;
          const indices = visibleByTier[tIdx];
          for (let k = 0; k < indices.length; k += 1) {
            tracePolyOffset(ctx, polyAt(indices[k]), ox * shScale, oy * shScale);
            shCount += 1;
            if (shCount >= CANVAS_PATH_CHUNK) {
              ctx.fill('nonzero');
              ctx.beginPath();
              shCount = 0;
            }
          }
        }
        if (shCount > 0) ctx.fill('nonzero');

        // 1b. LOD 3 (`zoom >= 3.20`): soft tight SE eave-underhang contact shadows grounding deep eaves
        if (lod.isStreetLevel) {
          ctx.fillStyle = palette.buildingContactShadow;
          ctx.beginPath();
          let csCount = 0;
          for (let tIdx = 0; tIdx < 3; tIdx += 1) {
            const tierNum = (tIdx + 1) as 1 | 2 | 3;
            const [ox, oy] = resolveBuildingShadowOffset(tierNum, unitScale);
            const cOx = ox * 0.36;
            const cOy = oy * 0.4;
            const indices = visibleByTier[tIdx];
            for (let k = 0; k < indices.length; k += 1) {
              tracePolyOffset(ctx, polyAt(indices[k]), cOx, cOy);
              csCount += 1;
              if (csCount >= CANVAS_PATH_CHUNK) {
                ctx.fill('nonzero');
                ctx.beginPath();
                csCount = 0;
              }
            }
          }
          if (csCount > 0) ctx.fill('nonzero');
        }

        const ridgeW = clampVal(0.62 / viewportScale, 0.026, 0.34);
        const showShadedFacets = lod.detailAlpha > 0.04;
        const showFullStreetCraft = lod.isStreetLevel;
        const { colorTable, colorIdByBldg } = themeCache;

        for (let tIdx = 0; tIdx < 3; tIdx += 1) {
          const indices = visibleByTier[tIdx];
          if (indices.length === 0) continue;
          const tierNum = (tIdx + 1) as 1 | 2 | 3;

          const litGroups = new Map<string, number[]>();
          const shadedGroups = new Map<string, number[]>();
          const crestGroups = new Map<string, number[]>();
          const strokeGroups = new Map<string, number[]>();

          for (let k = 0; k < indices.length; k += 1) {
            const idx = indices[k];
            const b = buildings[idx];
            const baseRoof = colorTable[colorIdByBldg[idx]];
            const shades = showShadedFacets && !hasFlatDeck(b)
              ? derivePitchedRoofColors(baseRoof, theme.id, isUnderworld)
              : null;
            const fillColor = shades && showFullStreetCraft ? shades.lit : baseRoof;

            let litArr = litGroups.get(fillColor);
            if (!litArr) {
              litArr = [];
              litGroups.set(fillColor, litArr);
            }
            litArr.push(idx);

            if (showShadedFacets && shades) {
              const f = getBuildingFacets(preparedBuildings, idx, lod.isStreetLevel);
              const fallbackMedial =
                !f.ridge && !f.shadedPoly && b.polygon.length >= 4
                  ? computeMedialRidgeFallback(polyAt(idx))
                  : null;
              if (
                (f.shadedPoly && f.shadedPoly.length >= 3) ||
                (fallbackMedial?.shadedPoly && fallbackMedial.shadedPoly.length >= 3) ||
                (f.extraParts && f.extraParts.length > 0)
              ) {
                let shArr = shadedGroups.get(shades.shaded);
                if (!shArr) {
                  shArr = [];
                  shadedGroups.set(shades.shaded, shArr);
                }
                shArr.push(idx);
              }
              if (
                showFullStreetCraft &&
                (f.ridge || fallbackMedial?.ridge || (f.extraParts && f.extraParts.length > 0))
              ) {
                let crArr = crestGroups.get(shades.crest);
                if (!crArr) {
                  crArr = [];
                  crestGroups.set(shades.crest, crArr);
                }
                crArr.push(idx);
              }
            }

            const strokeColor =
              (theme.id === 'dark-tactical' || isUnderworld) &&
              (tierNum === 3 || b.ringRole === 'palace')
                ? '#c8a86b'
                : palette.buildingStroke;
            let stArr = strokeGroups.get(strokeColor);
            if (!stArr) {
              stArr = [];
              strokeGroups.set(strokeColor, stArr);
            }
            stArr.push(idx);
          }

          // Chunked sunlit NW base roof fills
          for (const [color, group] of litGroups.entries()) {
            ctx.fillStyle = color;
            ctx.beginPath();
            let lc = 0;
            for (let k = 0; k < group.length; k += 1) {
              tracePoly(ctx, polyAt(group[k]));
              lc += 1;
              if (lc >= CANVAS_PATH_CHUNK) {
                ctx.fill('nonzero');
                ctx.beginPath();
                lc = 0;
              }
            }
            if (lc > 0) ctx.fill('nonzero');
          }

          // Chunked SE shaded pitched roof slope facets (fades smoothly from upper LOD 2 -> full LOD 3!)
          if (showShadedFacets && shadedGroups.size > 0) {
            ctx.globalAlpha = showFullStreetCraft ? 1 : lod.detailAlpha * 0.85;
            for (const [color, group] of shadedGroups.entries()) {
              ctx.fillStyle = color;
              ctx.beginPath();
              let sc = 0;
              for (let k = 0; k < group.length; k += 1) {
                const fg = getBuildingFacets(preparedBuildings, group[k], lod.isStreetLevel);
                if (fg.shadedPoly && fg.shadedPoly.length >= 3) {
                  tracePoly(ctx, fg.shadedPoly);
                  sc += 1;
                } else if (!fg.ridge && buildings[group[k]].polygon.length >= 4) {
                  const fb = computeMedialRidgeFallback(polyAt(group[k]));
                  if (fb.shadedPoly && fb.shadedPoly.length >= 3) {
                    tracePoly(ctx, fb.shadedPoly);
                    sc += 1;
                  }
                }
                if (fg.extraParts) {
                  for (let ep = 0; ep < fg.extraParts.length; ep += 1) {
                    const esp = fg.extraParts[ep].shadedPoly;
                    if (esp && esp.length >= 3) {
                      tracePoly(ctx, esp);
                      sc += 1;
                    }
                  }
                }
                if (sc >= CANVAS_PATH_CHUNK) {
                  ctx.fill('nonzero');
                  ctx.beginPath();
                  sc = 0;
                }
              }
              if (sc > 0) ctx.fill('nonzero');
            }
            ctx.globalAlpha = 1;
          }

          // A stepped tower keeps its top deck at street level, too. Never invent a gable.
          if (!isTracingTheme) {
            ctx.fillStyle = deckFill(isUnderworld || theme.isDark);
            ctx.strokeStyle = theme.isDark ? 'rgba(216,235,244,.42)' : 'rgba(50,77,92,.52)';
            ctx.lineWidth = clampVal(.56 / viewportScale, .025, .32);
            let decks = 0;
            ctx.beginPath();
            for (const idx of indices) {
              const b = buildings[idx];
              if (!hasFlatDeck(b) || !b.crownPoly || b.crownPoly.length < 3) continue;
              tracePoly(ctx, b.crownPoly);
              if (++decks === CANVAS_PATH_CHUNK) {
                ctx.fill('nonzero'); ctx.stroke(); ctx.beginPath(); decks = 0;
              }
            }
            if (decks > 0) { ctx.fill('nonzero'); ctx.stroke(); }
          }

          // LOD 3 (`zoom >= 3.20`): chunked 4-slope hipped roof corner creases + delicate tile hatch
          if (showFullStreetCraft) {
            ctx.strokeStyle =
              isUnderworld || theme.id === 'dark-tactical'
                ? 'rgba(12, 10, 18, 0.32)'
                : 'rgba(72, 50, 30, 0.24)';
            ctx.lineWidth = clampVal(0.45 / viewportScale, 0.02, 0.22);
            ctx.beginPath();
            const hatchMin = 3.2 * Math.max(0.5, unitScale);
            const hatchUs = Math.max(0.5, unitScale);
            const addRoofHatch = (r: readonly [Vec2, Vec2], poly: readonly Vec2[]): void => {
              const dx = r[1][0] - r[0][0];
              const dy = r[1][1] - r[0][1];
              const rLen = Math.hypot(dx, dy);
              if (rLen < hatchMin) return;
              const steps = Math.min(7, Math.max(2, Math.floor(rLen / (3.4 * hatchUs))));
              const nx = -dy / rLen;
              const ny = dx / rLen;
              const seSign = nx + ny >= 0 ? 1 : -1;
              const maxHLen = Math.min(2.8 * hatchUs, rLen * 0.24);
              for (let s = 1; s < steps; s += 1) {
                const t = s / steps;
                const hx = r[0][0] + dx * t;
                const hy = r[0][1] + dy * t;
                const hLen = clampHatchToPoly(hx, hy, nx * seSign, ny * seSign, maxHLen, poly);
                if (hLen <= 0.12) continue;
                ctx.moveTo(hx, hy);
                ctx.lineTo(hx + nx * seSign * hLen, hy + ny * seSign * hLen);
              }
            };
            let hc = 0;
            for (let k = 0; k < indices.length; k += 1) {
              const bIdx = indices[k];
              const bPoly = polyAt(bIdx);
              const fh = getBuildingFacets(preparedBuildings, bIdx, true);
              if (fh.shadedPoly && fh.ridge) addRoofHatch(fh.ridge, bPoly);
              if (fh.hipLines) {
                for (let hi = 0; hi < fh.hipLines.length; hi += 1) {
                  const hl = fh.hipLines[hi];
                  ctx.moveTo(hl[0][0], hl[0][1]);
                  ctx.lineTo(hl[1][0], hl[1][1]);
                }
              }
              if (fh.extraParts) {
                for (let ep = 0; ep < fh.extraParts.length; ep += 1) {
                  const part = fh.extraParts[ep];
                  if (part.shadedPoly && part.ridge) addRoofHatch(part.ridge, bPoly);
                }
              }
              hc += 1;
              if (hc >= CANVAS_PATH_CHUNK) {
                ctx.stroke();
                ctx.beginPath();
                hc = 0;
              }
            }
            if (hc > 0) ctx.stroke();

            // Chunked crisp sunlit roof ridge crest lines
            ctx.lineWidth = ridgeW;
            for (const [color, group] of crestGroups.entries()) {
              ctx.strokeStyle = color;
              ctx.beginPath();
              let cc = 0;
              for (let k = 0; k < group.length; k += 1) {
                const fg = getBuildingFacets(preparedBuildings, group[k], lod.isStreetLevel);
                if (fg.ridge) {
                  ctx.moveTo(fg.ridge[0][0], fg.ridge[0][1]);
                  ctx.lineTo(fg.ridge[1][0], fg.ridge[1][1]);
                } else if (buildings[group[k]].polygon.length >= 4) {
                  const fb = computeMedialRidgeFallback(polyAt(group[k]));
                  if (fb.ridge) {
                    ctx.moveTo(fb.ridge[0][0], fb.ridge[0][1]);
                    ctx.lineTo(fb.ridge[1][0], fb.ridge[1][1]);
                  }
                }
                if (fg.extraParts) {
                  for (let ep = 0; ep < fg.extraParts.length; ep += 1) {
                    const er = fg.extraParts[ep].ridge;
                    if (er) {
                      ctx.moveTo(er[0][0], er[0][1]);
                      ctx.lineTo(er[1][0], er[1][1]);
                    }
                  }
                }
                cc += 1;
                if (cc >= CANVAS_PATH_CHUNK) {
                  ctx.stroke();
                  ctx.beginPath();
                  cc = 0;
                }
              }
              if (cc > 0) ctx.stroke();
            }
          }

          // Chunked compound L/U-shape wing valley seams (visible in LOD 2 & LOD 3)
          {
            let seamStarted = false;
            let smCount = 0;
            for (let k = 0; k < indices.length; k += 1) {
              const idx = indices[k];
              if (buildings[idx].polygon.length < 5) continue;
              const sm = getBuildingFacets(preparedBuildings, idx, lod.isStreetLevel).seams;
              if (!sm || sm.length === 0) continue;
              if (!seamStarted) {
                ctx.strokeStyle =
                  isUnderworld || theme.id === 'dark-tactical'
                    ? 'rgba(18, 16, 26, 0.42)'
                    : 'rgba(84, 58, 36, 0.34)';
                ctx.globalAlpha = lod.hairlineAlpha;
                ctx.lineWidth = Math.max(0.03, ridgeW * 0.78);
                ctx.beginPath();
                seamStarted = true;
              }
              for (let s = 0; s < sm.length; s += 1) {
                ctx.moveTo(sm[s][0][0], sm[s][0][1]);
                ctx.lineTo(sm[s][1][0], sm[s][1][1]);
              }
              smCount += 1;
              if (smCount >= CANVAS_PATH_CHUNK) {
                ctx.stroke();
                ctx.beginPath();
                smCount = 0;
              }
            }
            if (seamStarted) {
              if (smCount > 0) ctx.stroke();
              ctx.globalAlpha = 1;
            }
          }

          // Chunked ultra-fine warm sepia ink hairlines (73x faster in Blink Canvas2D!)
          const targetCssPx = showFullStreetCraft
            ? tierNum === 3
              ? 0.82
              : tierNum === 2
                ? 0.7
                : 0.6
            : tierNum === 3
              ? 0.56
              : tierNum === 2
                ? 0.46
                : 0.38;
          const outlineW = clampVal(targetCssPx / viewportScale, 0.028, 0.38);
          ctx.lineWidth = outlineW;
          ctx.globalAlpha = showFullStreetCraft ? 0.82 : 0.68 * lod.hairlineAlpha;
          for (const [strokeColor, group] of strokeGroups.entries()) {
            ctx.strokeStyle = strokeColor;
            ctx.beginPath();
            let oc = 0;
            for (let k = 0; k < group.length; k += 1) {
              tracePoly(ctx, polyAt(group[k]));
              oc += 1;
              if (oc >= CANVAS_PATH_CHUNK) {
                ctx.stroke();
                ctx.beginPath();
                oc = 0;
              }
            }
            if (oc > 0) ctx.stroke();
          }
          ctx.globalAlpha = 1;

          // LOD 3 (`zoom >= 3.20`): chunked sunlit NW eave highlight + chimney/dormer + doorway ticks!
          if (showFullStreetCraft && indices.length <= 6500) {
            const rimInset = outlineW * 1.2;
            ctx.strokeStyle =
              isUnderworld || theme.id === 'dark-tactical'
                ? 'rgba(226, 232, 240, 0.24)'
                : 'rgba(255, 248, 228, 0.48)';
            ctx.lineWidth = Math.max(0.022, outlineW * 0.68);
            ctx.beginPath();
            let ec = 0;
            for (let k = 0; k < indices.length; k += 1) {
              const ring = polyAt(indices[k]);
              const rn = ring.length;
              if (rn < 3) continue;
              let area2 = 0;
              for (let v = 0; v < rn; v += 1) {
                const pa = ring[v];
                const pb = ring[(v + 1) % rn];
                area2 += pa[0] * pb[1] - pb[0] * pa[1];
              }
              const outSign = area2 >= 0 ? 1 : -1;
              for (let v = 0; v < rn; v += 1) {
                const pa = ring[v];
                const pb = ring[(v + 1) % rn];
                const ex = pb[0] - pa[0];
                const ey = pb[1] - pa[1];
                const eLen = Math.hypot(ex, ey);
                if (eLen < 1.2) continue;
                const onx = (ey / eLen) * outSign;
                const ony = (-ex / eLen) * outSign;
                if (-(onx + ony) * Math.SQRT1_2 < 0.5) continue;
                ctx.moveTo(pa[0] - onx * rimInset, pa[1] - ony * rimInset);
                ctx.lineTo(pb[0] - onx * rimInset, pb[1] - ony * rimInset);
              }
              ec += 1;
              if (ec >= CANVAS_PATH_CHUNK) {
                ctx.stroke();
                ctx.beginPath();
                ec = 0;
              }
            }
            if (ec > 0) ctx.stroke();

            // Crisp architectural doorway / stoop entrance ticks on street-level houses
            ctx.strokeStyle =
              isUnderworld || theme.id === 'dark-tactical'
                ? 'rgba(220, 196, 146, 0.55)'
                : 'rgba(72, 50, 32, 0.62)';
            ctx.lineWidth = Math.max(0.03, outlineW * 1.15);
            ctx.beginPath();
            let dc = 0;
            for (let k = 0; k < indices.length; k += 1) {
              const door = getBuildingDoorway(preparedBuildings, indices[k], true);
              if (!door) continue;
              ctx.moveTo(door[0][0], door[0][1]);
              ctx.lineTo(door[1][0], door[1][1]);
              dc += 1;
              if (dc >= CANVAS_PATH_CHUNK) {
                ctx.stroke();
                ctx.beginPath();
                dc = 0;
              }
            }
            if (dc > 0) ctx.stroke();

            // Subtle roof chimney / skylight micro-accents on larger street-level structures
            ctx.fillStyle =
              isUnderworld || theme.id === 'dark-tactical'
                ? 'rgba(18, 16, 26, 0.58)'
                : 'rgba(92, 68, 46, 0.46)';
            ctx.beginPath();
            const chSize = Math.max(0.42, 1.05 * Math.max(0.55, unitScale));
            let chc = 0;
            for (let k = 0; k < indices.length; k += 1) {
              const bIdx = indices[k];
              const bh = deterministicHash(buildings[bIdx].id);
              if ((bh & 3) !== 0) continue;
              const rf = getBuildingFacets(preparedBuildings, bIdx, true);
              if (!rf.ridge) continue;
              const rx = rf.ridge[0][0] + (rf.ridge[1][0] - rf.ridge[0][0]) * 0.32;
              const ry = rf.ridge[0][1] + (rf.ridge[1][1] - rf.ridge[0][1]) * 0.32;
              ctx.rect(rx - chSize * 0.5, ry - chSize * 0.5, chSize, chSize);
              chc += 1;
              if (chc >= CANVAS_PATH_CHUNK) {
                ctx.fill('nonzero');
                ctx.beginPath();
                chc = 0;
              }
            }
            if (chc > 0) ctx.fill('nonzero');
          }
        }
      }
    }
    ctx.restore();
  }

  // 6c. Restrained warm market stall awnings (`marketStalls`)
  if (layout.marketStalls && layout.marketStalls.length > 0) {
    drawMarketStallsCanvas(
      ctx,
      layout.marketStalls,
      palette,
      theme,
      scaleComp,
      options.clipBounds,
      viewportScale,
    );
  }

  // 6d. Layered botanical park / avenue / grove tree clusters (`trees`)
  if (hasExplicitTrees && layout.trees) {
    drawTreesCanvas(
      ctx,
      layout.trees,
      palette,
      scaleComp,
      options.clipBounds,
      unitScale,
      viewportScale,
    );
  }

  // 7. 16-Category RPG Composite Landmarks Architecture (Courtyards -> 2.5D Wings -> 2.5D Main Halls)
  const landmarks = layout.landmarks ?? [];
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

      // 7a. Subtle stone precinct terrace (no rigid dark/green rectangle box framing!)
      if (lm.courtyard && lm.courtyard.length >= 3) {
        ctx.beginPath();
        tracePoly(ctx, lm.courtyard);
        ctx.fillStyle = colors.courtyard;
        ctx.globalAlpha = 0.72;
        ctx.fill('nonzero');
        ctx.globalAlpha = 1;

        ctx.setLineDash(
          lm.category === 'black_market'
            ? [4 * lmStrokeScale, 3 * lmStrokeScale]
            : [5 * lmStrokeScale, 3.5 * lmStrokeScale],
        );
        ctx.strokeStyle =
          lm.category === 'black_market'
            ? colors.accent
            : palette.landmarkCourtyardStroke;
        ctx.globalAlpha = lm.category === 'black_market' ? 0.75 : 0.34;
        ctx.lineWidth = Math.max(0.24, 0.75 * lmStrokeScale);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;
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

  // 8. Multi-ring stone fortifications (`walls` outer -> inner -> palace, with graceful `wall` fallback)
  if (wallRings.length > 0) {
    for (let wi = 0; wi < wallRings.length; wi += 1) {
      const ring = wallRings[wi];
      const role = resolveWallRingRole(ring, wi, wallRings.length);
      drawWallRingCanvas(ctx, ring, role, palette, scaleComp, unitScale);
    }
  }

  // 8b. Dedicated elevated monumental bridges / viaducts / grand avenues pass (above river, roofs & walls!)
  if (layout.streets.length > 0) {
    drawMonumentalStreetsCanvas(ctx, layout.streets, p11, theme, labelScaleComp, unitScale);
  }

  // 9. Global Zero-Overlap Typography Solver (Landmarks + Vertical Links + District Labels + Streets)
  //    Cached per layout & rounded scaleComp so panning and LOD 1 zooming skip greedy solving in O(1)!
  let overrideKey = '';
  if (options.landmarkNameOverrides && options.landmarkNameOverrides.size > 0) {
    const partsKey: string[] = [];
    options.landmarkNameOverrides.forEach((val, key) => {
      partsKey.push(`${key}=${val}`);
    });
    partsKey.sort();
    overrideKey = partsKey.join(';');
  }
  const layoutRev = getStreetLayoutRevision(layout);
  const labelCacheKey =
    `r:${layoutRev}|${Math.round(w)}|${Math.round(h)}|${Math.round(labelScaleComp * 200)}|` +
    `${layout.streets.length}|${layout.blocks.length}|${landmarks.length}|` +
    `${layout.districtLabels?.length ?? 0}|${layout.verticalLinks?.length ?? 0}|${overrideKey}`;
  let cachedLabels = preparedLabelWeakCache.get(layout);
  if (!cachedLabels || cachedLabels.key !== labelCacheKey) {
    const solved = solveMegacityLabels(layout, {
      sceneWidth: w,
      sceneHeight: h,
      scaleComp: labelScaleComp,
      nameOverrides: options.landmarkNameOverrides,
    });
    const solvedStreets =
      layout.streets.length > 0
        ? computeStreetLabelPlacements(
            layout.streets,
            solved.obstacleBoxes,
            solved.landmarkCenters,
            labelScaleComp,
            solved.obstacleField,
          )
        : [];
    cachedLabels = {
      key: labelCacheKey,
      labelSolution: solved,
      streetLabels: solvedStreets,
    };
    preparedLabelWeakCache.set(layout, cachedLabels);
  }
  const { labelSolution, streetLabels } = cachedLabels;

  // 9a. Subtle low-saturation Chinese district labels (below landmark badges & titles, guaranteed non-overlapping)
  if (labelSolution.districts.length > 0) {
    drawDistrictLabelsCanvas(ctx, labelSolution.districts, palette, theme, labelScaleComp);
  }

  // 9b. Classical serif landmark titles with wide ultra-soft parchment halo
  //     (ZERO engineering leader lines, ZERO clunky rectangular callout boxes!)
  if (landmarks.length > 0) {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const labelFontFamily =
      theme.id === 'modern-atlas'
        ? theme.typography.sansFamily
        : CLASSICAL_SERIF_FONT;

    for (let i = 0; i < labelSolution.landmarks.length; i += 1) {
      const item = labelSolution.landmarks[i];
      ctx.font = `${item.fontWeight} ${item.fontSize}px ${labelFontFamily}`;
      // Soft outer wide parchment aura + inner halo so ink typography floats effortlessly over dense city fabric
      ctx.strokeStyle = palette.landmarkLabelHalo;
      ctx.globalAlpha = 0.62;
      ctx.lineWidth = Math.max(1.1, 5.6 * labelScaleComp);
      ctx.strokeText(item.displayName, item.anchor[0], item.anchor[1]);
      ctx.globalAlpha = 0.96;
      ctx.lineWidth = Math.max(0.7, 3.6 * labelScaleComp);
      ctx.strokeText(item.displayName, item.anchor[0], item.anchor[1]);
      ctx.globalAlpha = 1;
      ctx.fillStyle = palette.landmarkLabelFill;
      ctx.fillText(item.displayName, item.anchor[0], item.anchor[1]);
    }

    ctx.restore();
  }

  // 10. Vertical Connectivity Facilities (`stairway` / `elevator` / `ramp` / `portal`)
  if (labelSolution.verticalLinks.length > 0) {
    for (let i = 0; i < labelSolution.verticalLinks.length; i += 1) {
      drawVerticalLinkCanvas(
        ctx,
        labelSolution.verticalLinks[i],
        palette,
        theme,
        labelScaleComp,
      );
    }
  }

  // 11. Upright Tangent-Aligned Curved Street Names (`street.name`, `isLandmarkStreet`)
  if (streetLabels.length > 0) {
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    const streetFamily =
      theme.id === 'modern-atlas'
        ? theme.typography.sansFamily
        : CLASSICAL_SERIF_FONT;

    for (let i = 0; i < streetLabels.length; i += 1) {
      const sl = streetLabels[i];
      ctx.save();
      ctx.translate(sl.position[0], sl.position[1]);
      ctx.rotate(sl.angleRad);
      ctx.font = `${sl.isLandmarkStreet ? 'italic 600' : 'italic 500'} ${sl.fontSize}px ${streetFamily}`;
      const baseAlpha = sl.isLandmarkStreet ? 0.96 : 0.86;
      ctx.strokeStyle = palette.streetLabelHalo;
      ctx.globalAlpha = 0.58;
      ctx.lineWidth = Math.max(0.85, 4.6 * labelScaleComp);
      ctx.strokeText(sl.name, 0, 0);
      ctx.globalAlpha = baseAlpha;
      ctx.lineWidth = Math.max(0.5, 3.0 * labelScaleComp);
      ctx.strokeText(sl.name, 0, 0);
      ctx.fillStyle = palette.streetLabelFill;
      ctx.fillText(sl.name, 0, 0);
      ctx.restore();
    }

    ctx.restore();
  }
}

/* -------------------------------------------------------------------------- */
/* Multi-Tier City Onion-Skin Wireframe / Ghost Perspective Renderer          */
/* -------------------------------------------------------------------------- */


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
