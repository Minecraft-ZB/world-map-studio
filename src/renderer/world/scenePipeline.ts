import { renderUrbanAreas } from './metro';
import { drawIslands } from './sky';
/**
 * World Map Studio — World Canvas Renderer — Full One-Shot Headless & Export Scene Pipeline (`renderSceneToContext`)
 *
 * Pure TypeScript, zero React dependencies.
 */

import type { RenderScene, ThemeTokens } from '../../schema';
import {
  drawBackdropToContext,
  hasRenderableBackdrop,
  resolveBackdropBounds,
} from '../backdropRenderer';
import { computeRouteScaleComp, drawRoutes } from '../drawRoutes';
import { drawStreetLayoutBoundaryAnchors } from '../drawStreetLayout';
import {
  drawAnnotationMarker,
  drawBoundaryAnchors,
  drawOverlayPin,
  drawRiverLabels,
  drawSettlementIcon,
} from '../drawSymbols';
import { layoutVisibleLabels } from '../labels';
import { filterStreetLayoutBoundaryAnchors, filterStreetLayoutRoutes } from '../overlayModel';
import {
  buildReliefStampLayout,
  drawReliefStampsCanvas,
  shouldRenderReliefStamps,
} from '../reliefStamps';
import { getVisibleWorldBounds, getZoomLodTier } from '../viewport';
import {
  renderElevationAndBathymetryContoursToContext,
  renderWaterAndCoastlinesToContext,
} from './contoursAndWater';
import {
  buildLandmarkNameOverrideMap,
  drawLabelsOnCanvas,
  drawOnionSkinOverlay,
  filterLabelsByVisibility,
} from './entitiesAndLabels';
import {
  drawCoordinateGrid,
  drawNonSurfaceLayerBackdrop,
  renderGeographyBaseToContext,
  renderHypsometricBackdropOverlayToContext,
  shouldDrawBackdropHypsometricWash,
} from './geographyBase';
import {
  drawProvinceHighlights,
  drawRealmHighlights,
  renderProvincesToContext,
  renderRealmsToContext,
  shouldClipRealmsToLandmasses,
} from './politicalAndProvinces';
import {
  applyBackdropRectClip,
  mergeVisibility,
  resolveActiveZLayerKind,
  type CanvasRenderOptions,
} from './shared';
import { createProceduralPaperCanvas } from './terrainPalettes';

/**
 * Convenience stateless helper to render a scene onto any Canvas 2D context
 * (ideal for offscreen PNG export or one-off rendering).
 */
export function renderSceneToContext(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  options: CanvasRenderOptions,
): void {
  const visibility = mergeVisibility(options.visibility);
  const background = options.background ?? 'theme';
  const paperTile = createProceduralPaperCanvas(theme);
  const scaleComp = computeRouteScaleComp(options.viewport.scale);
  const dpr = options.devicePixelRatio ?? 1;
  const streetLayoutViewportScale =
    typeof options.streetLayoutLodZoom === 'number' &&
    Number.isFinite(options.streetLayoutLodZoom) &&
    options.streetLayoutLodZoom > 0
      ? options.streetLayoutLodZoom
      : options.viewport.scale;
  const activeZKind = resolveActiveZLayerKind(options, scene);
  const activeLayerId = options.activeZLayer?.id ?? scene.activeZLayerId;
  const isFloorWithStreetLayout =
    Boolean(scene.streetLayout) &&
    (activeZKind === 'floor' ||
      (Boolean(activeLayerId) && Boolean(scene.streetLayoutsByLayer?.[activeLayerId!])));
  const landmarkNameOverrides = scene.streetLayout
    ? buildLandmarkNameOverrideMap(
        activeZKind === 'surface'
          ? scene.settlements
          : options.activeZLayer?.settlements ?? scene.settlements,
      )
    : undefined;
  const hasBackdrop = hasRenderableBackdrop(options.backdropSource);
  const bdBounds =
    hasBackdrop && options.backdropSource
      ? resolveBackdropBounds(options.backdropSource.config, scene.width, scene.height)
      : null;
  const isBackdropTracing =
    activeZKind === 'surface' && theme.id === 'tracing-overlay' && hasBackdrop;

  ctx.save();
  ctx.translate(options.viewport.tx, options.viewport.ty);
  ctx.scale(options.viewport.scale, options.viewport.scale);

  if (
    activeZKind === 'subterranean' ||
    activeZKind === 'sky' ||
    activeZKind === 'floor'
  ) {
    if (isFloorWithStreetLayout && scene.streetLayout) {
      renderGeographyBaseToContext(
        ctx,
        scene,
        theme,
        visibility,
        background,
        paperTile,
        undefined,
        'surface',
        landmarkNameOverrides,
        false,
        streetLayoutViewportScale,
        options.viewport.scale,
      );
    } else {
      drawNonSurfaceLayerBackdrop(
        ctx,
        scene,
        theme,
        activeZKind,
        options.viewport,
        visibility,
      );
    }
    if (hasBackdrop && options.backdropSource) {
      drawBackdropToContext(
        ctx,
        scene.width,
        scene.height,
        options.backdropSource,
        options.viewport,
        dpr,
      );
    }
    if (options.onionSkin?.enabled) {
      drawOnionSkinOverlay(
        ctx,
        scene,
        theme,
        options.onionSkin,
        activeZKind,
        scaleComp,
        activeLayerId,
      );
    }
    const layerRoutes = filterStreetLayoutRoutes(
      options.activeZLayer?.routes ?? [],
      Boolean(scene.streetLayout),
    );
    if (visibility.routes && layerRoutes.length > 0) {
      drawRoutes(ctx, layerRoutes, theme, {
        viewportScale: options.viewport.scale,
        disableLodFiltering: true,
      });
    }
    if(activeZKind==='sky'&&visibility.terrain)
      drawIslands(ctx,options.activeZLayer?.settlements??[],options.scaleConfig,options.viewport.scale);
    if (options.renderInteractiveOnCanvas) {
      if (visibility.settlements && !scene.streetLayout) {
        for (const s of options.activeZLayer?.settlements ?? []) {
          if(visibility.terrain&&s.extensions?.['wms.skySite']?.areaKm2)continue;
          drawSettlementIcon(ctx, s, theme, scaleComp);
        }
      }
      for (const ann of options.activeZLayer?.annotations ?? []) {
        if (visibility.annotations) drawAnnotationMarker(ctx, ann, theme, scaleComp);
      }
    }
    const floorAnchorsCtx = filterStreetLayoutBoundaryAnchors(
      scene.surveyedWindow ? [] : scene.boundaryAnchors,
      scene.streetLayout,
      scene.width,
      scene.height,
    );
    if (floorAnchorsCtx.length > 0) {
      if (scene.streetLayout) {
        drawStreetLayoutBoundaryAnchors(
          ctx,
          floorAnchorsCtx,
          scene.streetLayout,
          scene.width,
          scene.height,
          theme,
          options.viewport.scale,
        );
      } else {
        drawBoundaryAnchors(
          ctx,
          floorAnchorsCtx,
          scene.width,
          scene.height,
          theme,
          options.viewport.scale,
        );
      }
    }
    ctx.restore();
    return;
  }

  if (activeZKind === 'bathymetry') {
    renderGeographyBaseToContext(
      ctx,
      scene,
      theme,
      visibility,
      background,
      null,
      undefined,
      'bathymetry',
    );
    if (hasBackdrop && options.backdropSource) {
      drawBackdropToContext(
        ctx,
        scene.width,
        scene.height,
        options.backdropSource,
        options.viewport,
        dpr,
      );
    }
    if (options.onionSkin?.enabled) {
      drawOnionSkinOverlay(ctx, scene, theme, options.onionSkin, 'bathymetry', scaleComp);
    }
    if (options.renderInteractiveOnCanvas) {
      for (const s of options.activeZLayer?.settlements ?? []) {
        if (visibility.settlements) drawSettlementIcon(ctx, s, theme, scaleComp);
      }
      for (const ann of options.activeZLayer?.annotations ?? []) {
        if (visibility.annotations) drawAnnotationMarker(ctx, ann, theme, scaleComp);
      }
    }
    if (scene.boundaryAnchors && scene.boundaryAnchors.length > 0) {
      drawBoundaryAnchors(
        ctx,
        scene.surveyedWindow ? [] : scene.boundaryAnchors,
        scene.width,
        scene.height,
        theme,
        options.viewport.scale,
      );
    }
    ctx.restore();
    return;
  }

  if (isBackdropTracing && options.backdropSource) {
    drawBackdropToContext(
      ctx,
      scene.width,
      scene.height,
      options.backdropSource,
      options.viewport,
      dpr,
    );
    if (bdBounds) {
      applyBackdropRectClip(ctx, bdBounds);
    }
    if (shouldDrawBackdropHypsometricWash(scene, visibility)) {
      renderHypsometricBackdropOverlayToContext(
        ctx,
        scene,
        theme,
        visibility,
        undefined,
        { subtleContourWash: visibility.hypsometric !== true },
      );
    }
    if (visibility.grid) {
      drawCoordinateGrid(ctx, scene, theme, false, options.viewport, dpr);
    }
    if (visibility.realms && scene.realms.length > 0) {
      renderRealmsToContext(ctx, scene, theme, {
        scaleComp,
        clipToLandmasses: false,
      });
    }
    if (
      visibility.provinces !== false &&
      scene.provinces &&
      scene.provinces.length > 0
    ) {
      renderProvincesToContext(ctx, scene, theme, {
        scaleComp,
        lodTier: getZoomLodTier(options.viewport.scale),
        disableLodFiltering: options.disableLodFiltering ?? true,
        clipToLandmasses: false,
      });
    }
    if (visibility.contours === true) {
      renderElevationAndBathymetryContoursToContext(
        ctx,
        scene,
        theme,
        options.viewport.scale,
        {
          scaleComp,
          hasBackdrop: true,
          drawLabels: visibility.labels,
        },
      );
    }
    if (visibility.water && (scene.rivers.length > 0 || scene.lakes.length > 0)) {
      renderWaterAndCoastlinesToContext(ctx, scene, theme, visibility, scaleComp, {
        drawCoastlines: false,
      });
    }
    // Phase 10 Contract ③ + Phase 16 RED LINE: Strictly 0 relief stamps over user artwork
    // backdrops by default; render only on explicit manual opt-in (`visibility.reliefStamps === true`).
    if (
      shouldRenderReliefStamps(visibility, {
        hasBackdrop: true,
        themeId: theme.id,
        hasStreetLayout: Boolean(scene.streetLayout),
        hasSculptedTerrain: Boolean(scene.hasSculptedTerrain),
      })
    ) {
      drawReliefStampsCanvas(ctx, buildReliefStampLayout(scene), theme, {
        viewportScale: options.viewport.scale,
        includeVegetation: visibility.vegetation !== false,
      });
    }
    if (visibility.realms) {
      drawRealmHighlights(
        ctx,
        scene.realms,
        theme,
        options.selectedEntityId,
        options.highlightedEntityIds,
        options.highlightColors,
        scaleComp,
      );
    }
    if (visibility.provinces !== false) {
      drawProvinceHighlights(
        ctx,
        scene.provinces,
        theme,
        options.selectedEntityId,
        options.highlightedEntityIds,
        options.highlightColors,
        scaleComp,
      );
    }
    if (visibility.water && visibility.labels && scene.rivers.length > 0) {
      drawRiverLabels(ctx, scene.rivers, theme, options.viewport.scale, {
        ignoreZoomLod: true,
      });
    }
    if (bdBounds) {
      ctx.restore();
    }
  } else {
    renderGeographyBaseToContext(
      ctx,
      scene,
      theme,
      visibility,
      background,
      paperTile,
      undefined,
      'surface',
      landmarkNameOverrides,
      false,
      streetLayoutViewportScale,
      options.viewport.scale,
    );
    if (hasBackdrop && options.backdropSource) {
      drawBackdropToContext(
        ctx,
        scene.width,
        scene.height,
        options.backdropSource,
        options.viewport,
        dpr,
      );
    }
    if (bdBounds) {
      applyBackdropRectClip(ctx, bdBounds);
    }
    if (hasBackdrop && shouldDrawBackdropHypsometricWash(scene, visibility)) {
      renderHypsometricBackdropOverlayToContext(
        ctx,
        scene,
        theme,
        visibility,
        undefined,
        { subtleContourWash: visibility.hypsometric !== true },
      );
    }
    if (visibility.realms) {
      renderRealmsToContext(ctx, scene, theme, {
        scaleComp,
        clipToLandmasses: shouldClipRealmsToLandmasses(scene, hasBackdrop),
      });
    }
    if (
      visibility.provinces !== false &&
      scene.provinces &&
      scene.provinces.length > 0
    ) {
      renderProvincesToContext(ctx, scene, theme, {
        scaleComp,
        lodTier: getZoomLodTier(options.viewport.scale),
        disableLodFiltering: options.disableLodFiltering ?? true,
        clipToLandmasses: shouldClipRealmsToLandmasses(scene, hasBackdrop),
      });
    }
    if (!scene.streetLayout && visibility.contours === true) {
      renderElevationAndBathymetryContoursToContext(
        ctx,
        scene,
        theme,
        options.viewport.scale,
        {
          scaleComp,
          hasBackdrop,
          drawLabels: visibility.labels,
        },
      );
    }
    if(visibility.settlements)renderUrbanAreas(ctx,scene);
    renderWaterAndCoastlinesToContext(ctx, scene, theme, visibility, scaleComp, {
      drawCoastlines: !scene.streetLayout && (!hasBackdrop || Boolean(scene.hasSculptedTerrain)),
    });
    if (
      shouldRenderReliefStamps(visibility, {
        hasBackdrop,
        themeId: theme.id,
        hasStreetLayout: Boolean(scene.streetLayout),
        ...(hasBackdrop ? { hasSculptedTerrain: Boolean(scene.hasSculptedTerrain) } : {}),
      })
    ) {
      drawReliefStampsCanvas(ctx, buildReliefStampLayout(scene), theme, {
        viewportScale: options.viewport.scale,
        includeVegetation: visibility.vegetation !== false,
      });
    }
    if (visibility.realms) {
      drawRealmHighlights(
        ctx,
        scene.realms,
        theme,
        options.selectedEntityId,
        options.highlightedEntityIds,
        options.highlightColors,
        scaleComp,
      );
    }
    if (visibility.provinces !== false) {
      drawProvinceHighlights(
        ctx,
        scene.provinces,
        theme,
        options.selectedEntityId,
        options.highlightedEntityIds,
        options.highlightColors,
        scaleComp,
      );
    }
    if (visibility.water && visibility.labels && scene.rivers.length > 0) {
      drawRiverLabels(ctx, scene.rivers, theme, options.viewport.scale, {
        ignoreZoomLod: true,
      });
    }
    if (bdBounds) {
      ctx.restore();
    }
  }

  const ctxSurfaceRoutes = filterStreetLayoutRoutes(
    scene.routes,
    Boolean(scene.streetLayout),
  );
  if (visibility.routes && ctxSurfaceRoutes.length > 0) {
    drawRoutes(ctx, ctxSurfaceRoutes, theme, {
      selectedEntityId: options.selectedEntityId,
      highlightedEntityIds: options.highlightedEntityIds,
      highlightColors: options.highlightColors,
      viewportScale: options.viewport.scale,
      disableLodFiltering: true,
      settlements: scene.settlements,
    });
  }

  if(!scene.streetLayout&&visibility.terrain&&options.skySites?.length)
    drawIslands(ctx,options.skySites,options.scaleConfig,options.viewport.scale);
  const ctxSurfaceAnchors = filterStreetLayoutBoundaryAnchors(
    scene.surveyedWindow ? [] : scene.boundaryAnchors,
    scene.streetLayout,
    scene.width,
    scene.height,
  );
  if (ctxSurfaceAnchors.length > 0) {
    if (scene.streetLayout) {
      drawStreetLayoutBoundaryAnchors(
        ctx,
        ctxSurfaceAnchors,
        scene.streetLayout,
        scene.width,
        scene.height,
        theme,
        options.viewport.scale,
      );
    } else {
      drawBoundaryAnchors(
        ctx,
        ctxSurfaceAnchors,
        scene.width,
        scene.height,
        theme,
        options.viewport.scale,
      );
    }
  }

  if (options.renderInteractiveOnCanvas) {
    if (visibility.settlements && !scene.streetLayout) {
      for (const s of scene.settlements) {
        drawSettlementIcon(ctx, s, theme, scaleComp);
      }
    }

    if (visibility.annotations) {
      for (const ann of scene.annotations) {
        drawAnnotationMarker(ctx, ann, theme, scaleComp);
      }
    }

    if (options.overlays && options.overlays.length > 0) {
      for (const pin of options.overlays) {
        drawOverlayPin(ctx, pin, theme, scaleComp);
      }
    }

    if (visibility.labels && scene.labels.length > 0) {
      const visibleBounds = getVisibleWorldBounds(options.viewport);
      const baseLabels = filterLabelsByVisibility(scene.labels, visibility).filter(
        (lbl) => !(scene.streetLayout && lbl.layer === 'settlements'),
      );
      const positioned = layoutVisibleLabels(
        baseLabels,
        options.viewport.scale,
        220,
        {
          visibleWorldBounds: visibleBounds,
          disableZoomFiltering: options.disableLodFiltering ?? true,
          themeId: theme.id,
        },
      );
      drawLabelsOnCanvas(ctx, positioned, theme, options.viewport.scale);
    }
  }

  ctx.restore();
}
