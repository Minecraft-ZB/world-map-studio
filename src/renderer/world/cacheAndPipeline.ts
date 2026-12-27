import { renderUrbanAreas } from './metro';
import { drawIslands } from './sky';
/**
 * World Map Studio — World Canvas Renderer — Interactive Offscreen-Cached `MapCanvasRenderer` Engine
 *
 * Pure TypeScript, zero React dependencies.
 */

import type {
  BBox,
  LayerVisibility,
  RenderScene,
  ThemeTokens,
  ViewportTransform,
} from '../../schema';
import {
  drawBackdropToContext,
  hasRenderableBackdrop,
  resolveBackdropBounds,
} from '../backdropRenderer';
import { computeRouteScaleComp, drawRoutes } from '../drawRoutes';
import {
  drawStreetLayoutBoundaryAnchors,
  getStreetLayoutBackdropColor,
} from '../drawStreetLayout';
import {
  drawAnnotationMarker,
  drawBoundaryAnchors,
  drawCompassRose,
  drawMapFrameAndVignette,
  drawOverlayPin,
  drawRiverLabels,
  drawScaleBar,
  drawSettlementIcon,
  resolveAnnotationBadgeKind,
} from '../drawSymbols';
import {
  computeHudExclusionBoxes,
  layoutVisibleLabels,
  type PositionedLabel,
} from '../labels';
import { filterStreetLayoutBoundaryAnchors, filterStreetLayoutRoutes } from '../overlayModel';
import {
  buildReliefStampLayout,
  drawReliefStampsCanvas,
  shouldRenderReliefStamps,
} from '../reliefStamps';
import { resolveStreetZoomLod } from '../streetLayoutGeometry';
import {
  computeScaleBarMetrics,
  getVisibleWorldBounds,
  getZoomLodTier,
  ZOOM_LOD_THRESHOLDS,
} from '../viewport';
import {
  renderElevationAndBathymetryContoursToContext,
  renderWaterAndCoastlinesToContext,
} from './contoursAndWater';
import {
  buildLandmarkNameOverrideMap,
  buildOverworldLabelCoreWorldBoxes,
  buildStreetCacheSignature,
  computeNorthSafeTopWorld,
  computeSouthSafeBottomWorld,
  drawLabelsOnCanvas,
  drawOnionSkinOverlay,
  drawVerticalPortals,
  filterLabelsByVisibility,
  filterUncoveredVerticalPortals,
  isSettlementVisibleAtLod,
} from './entitiesAndLabels';
import {
  drawCoordinateGrid,
  drawExtendedCoordinateGrid,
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
  BATHYMETRY_ABYSSAL_BG,
  clamp,
  computeGeoLayerMask,
  DEFAULT_SCALE_CONFIG,
  DETAIL_VIEWPORT_MARGIN_RATIO,
  getGeographyRevision,
  getPoliticalRevision,
  MAX_CACHE_DIMENSION,
  MAX_DETAIL_CACHE_DIMENSION,
  MAX_STREET_DETAIL_CACHE_DIMENSION,
  mergeVisibility,
  resolveActiveZLayerKind,
  type CanvasRenderOptions,
  type MapCanvasRendererStats,
} from './shared';
import { createProceduralPaperCanvas } from './terrainPalettes';

interface DetailTileCache {
  canvas: HTMLCanvasElement;
  key: string;
  worldBounds: BBox;
  pixelScale: number;
  viewportScale: number;
  dpr: number;
}

/**
 * Stateful Canvas 2D Map Renderer with decoupled Geography (Layer A) + Political (Layer B)
 * offscreen caches and dynamic high-zoom viewport crispness (`scale > 2.0`).
 */
export class MapCanvasRenderer {
  private geoCacheCanvas: HTMLCanvasElement | null = null;
  private geoCacheKey = '';
  private geoCacheBuildCount = 0;

  private politicalCacheCanvas: HTMLCanvasElement | null = null;
  private politicalCacheKey = '';
  private politicalCacheBuildCount = 0;

  private detailCache: DetailTileCache | null = null;
  private detailCacheBuildCount = 0;

  private frameCount = 0;
  private paperTiles = new Map<string, HTMLCanvasElement | null>();

  public getStats(): MapCanvasRendererStats {
    return {
      geoCacheBuildCount: this.geoCacheBuildCount,
      politicalCacheBuildCount: this.politicalCacheBuildCount,
      detailCacheBuildCount: this.detailCacheBuildCount,
      frameCount: this.frameCount,
      lastGeoCacheKey: this.geoCacheKey,
      lastPoliticalCacheKey: this.politicalCacheKey,
    };
  }

  private getPaperTile(theme: ThemeTokens): HTMLCanvasElement | null {
    if (!this.paperTiles.has(theme.id)) {
      this.paperTiles.set(theme.id, createProceduralPaperCanvas(theme));
    }
    return this.paperTiles.get(theme.id) ?? null;
  }

  private computeCacheBucket(scene: RenderScene, dpr: number): number {
    const maxScaleX = MAX_CACHE_DIMENSION / Math.max(1, scene.width);
    const maxScaleY = MAX_CACHE_DIMENSION / Math.max(1, scene.height);
    const cacheScale = Math.max(
      1,
      Math.min(2.2, Math.max(dpr, 1.5), maxScaleX, maxScaleY),
    );
    return Math.round(cacheScale * 4) / 4;
  }

  /**
   * Layer A: Pure geography offscreen cache.
   * Key depends strictly on `(geographyRevision, theme.id, geoVisibilityMask, bucket, size, background)`.
   * City renames, annotations, route edits, and political territory painting NEVER invalidate Layer A.
   */
  private ensureGeoCache(
    scene: RenderScene,
    theme: ThemeTokens,
    visibility: LayerVisibility,
    dpr: number,
    background: 'theme' | 'transparent' | string,
    zLayerMode: 'surface' | 'bathymetry' = 'surface',
    landmarkNameOverrides?: ReadonlyMap<string, string>,
    skipCoordinateGrid = false,
    viewportScale = 1,
  ): HTMLCanvasElement | null {
    if (typeof document === 'undefined') return null;

    const cacheBucket = this.computeCacheBucket(scene, dpr);
    const geoMask = computeGeoLayerMask(visibility);
    const geoRev = getGeographyRevision(scene);
    const streetSig = buildStreetCacheSignature(scene, landmarkNameOverrides);
    const streetLodKey = scene.streetLayout
      ? `|lod:${resolveStreetZoomLod(viewportScale).tier}|dpr:${Math.round(dpr * 100)}`
      : '';
    const key = `geo:${geoRev}|${theme.id}|${geoMask}|${cacheBucket}|${scene.width}x${scene.height}|${background}|z:${zLayerMode}|ng:${skipCoordinateGrid ? 1 : 0}|st:${streetSig}${streetLodKey}`;

    if (this.geoCacheCanvas && this.geoCacheKey === key) {
      return this.geoCacheCanvas;
    }

    const canvas = this.geoCacheCanvas ?? document.createElement('canvas');
    const targetW = Math.max(1, Math.round(scene.width * cacheBucket));
    const targetH = Math.max(1, Math.round(scene.height * cacheBucket));
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    ctx.setTransform(cacheBucket, 0, 0, cacheBucket, 0, 0);
    ctx.clearRect(0, 0, scene.width, scene.height);

    renderGeographyBaseToContext(
      ctx,
      scene,
      theme,
      visibility,
      background,
      this.getPaperTile(theme),
      undefined,
      zLayerMode,
      landmarkNameOverrides,
      skipCoordinateGrid,
      viewportScale,
    );

    this.geoCacheCanvas = canvas;
    this.geoCacheKey = key;
    this.geoCacheBuildCount += 1;
    return canvas;
  }

  /**
   * Layer B: Political realms offscreen cache.
   * Key depends strictly on `(politicalRevision, geographyRevision, theme.id, bucket, size)`.
   * Only rebuilt when political territories/colors change (or theme/landmass changes).
   */
  private ensurePoliticalCache(
    scene: RenderScene,
    theme: ThemeTokens,
    visibility: LayerVisibility,
    dpr: number,
  ): HTMLCanvasElement | null {
    if (typeof document === 'undefined') return null;
    if (!visibility.realms || scene.realms.length === 0) return null;

    const cacheBucket = this.computeCacheBucket(scene, dpr);
    const geoRev = getGeographyRevision(scene);
    const polRev = getPoliticalRevision(scene);
    const clipToLandmasses = shouldClipRealmsToLandmasses(scene, false);
    const key = `pol:${polRev}|geo:${geoRev}|${theme.id}|${cacheBucket}|${scene.width}x${scene.height}|clip:${clipToLandmasses ? 1 : 0}`;

    if (this.politicalCacheCanvas && this.politicalCacheKey === key) {
      return this.politicalCacheCanvas;
    }

    const canvas = this.politicalCacheCanvas ?? document.createElement('canvas');
    const targetW = Math.max(1, Math.round(scene.width * cacheBucket));
    const targetH = Math.max(1, Math.round(scene.height * cacheBucket));
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    ctx.setTransform(cacheBucket, 0, 0, cacheBucket, 0, 0);
    ctx.clearRect(0, 0, scene.width, scene.height);

    renderRealmsToContext(ctx, scene, theme, {
      scaleComp: 1,
      drawFills: true,
      drawBorders: true,
      clipToLandmasses,
    });

    this.politicalCacheCanvas = canvas;
    this.politicalCacheKey = key;
    this.politicalCacheBuildCount += 1;
    return canvas;
  }

  /**
   * High-Zoom Detail Viewport Cache (`scale > 2.0`, and up to `16x` for street-city maps).
   * Renders ONLY the currently visible padded viewport rect onto an offscreen canvas sized to
   * `(visibleScreenW * dpr, visibleScreenH * dpr)` (capped sensibly at `<= 3072px` per side for
   * street layouts, `<= 2400px` for world maps) so 600%–1600% city roofs, alleys, stalls, and
   * landmarks stay at 100% native device-pixel vector sharpness with zero blur!
   */
  private ensureHighZoomDetailCache(
    scene: RenderScene,
    theme: ThemeTokens,
    visibility: LayerVisibility,
    viewport: ViewportTransform,
    dpr: number,
    background: 'theme' | 'transparent' | string,
    zLayerMode: 'surface' | 'bathymetry' = 'surface',
    landmarkNameOverrides?: ReadonlyMap<string, string>,
    skipCoordinateGrid = false,
  ): DetailTileCache | null {
    if (typeof document === 'undefined') return null;

    const visible = getVisibleWorldBounds(viewport);
    const geoRev = getGeographyRevision(scene);
    const polRev = getPoliticalRevision(scene);
    const geoMask = computeGeoLayerMask(visibility);
    const realmsFlag = zLayerMode === 'surface' && visibility.realms ? 1 : 0;
    const clipToLandmasses = shouldClipRealmsToLandmasses(scene, false);
    const streetSig = buildStreetCacheSignature(scene, landmarkNameOverrides);
    const isStreetCity = Boolean(scene.streetLayout);
    const streetLodKey = isStreetCity
      ? `|lod:${resolveStreetZoomLod(viewport.scale).tier}|dpr:${Math.round(dpr * 100)}`
      : `|dpr:${Math.round(dpr * 100)}`;
    const baseKey = `det:${geoRev}|${polRev}|${theme.id}|${geoMask}|${realmsFlag}|${background}|z:${zLayerMode}|ng:${skipCoordinateGrid ? 1 : 0}|clip:${clipToLandmasses ? 1 : 0}|st:${streetSig}${streetLodKey}`;
    const desiredPixelScale = viewport.scale * dpr;

    if (this.detailCache && this.detailCache.key === baseKey) {
      const b = this.detailCache.worldBounds;
      const zoomRatio = viewport.scale / Math.max(0.1, this.detailCache.viewportScale);
      const sameDpr = Math.abs(dpr - this.detailCache.dpr) < 0.01;
      const coversViewport =
        visible[0] >= b[0] &&
        visible[1] >= b[1] &&
        visible[2] <= b[2] &&
        visible[3] <= b[3];
      const minRatio = isStreetCity ? 0.94 : 0.85;
      const maxRatio = isStreetCity ? 1.05 : 1.18;
      if (coversViewport && sameDpr && zoomRatio >= minRatio && zoomRatio <= maxRatio) {
        return this.detailCache;
      }
    }

    const visW = Math.max(1, visible[2] - visible[0]);
    const visH = Math.max(1, visible[3] - visible[1]);
    const maxDetailDim = isStreetCity
      ? MAX_STREET_DETAIL_CACHE_DIMENSION
      : MAX_DETAIL_CACHE_DIMENSION;
    let marginRatio = DETAIL_VIEWPORT_MARGIN_RATIO;
    if (isStreetCity) {
      // Preserve 100% native device-pixel sharpness up to 16x zoom by adapting pan margin
      // so (visibleScreen * dpr) never gets needlessly downscaled by margin overflow.
      const maxAllowedFactor = Math.min(
        maxDetailDim / Math.max(1, visW * desiredPixelScale),
        maxDetailDim / Math.max(1, visH * desiredPixelScale),
      );
      if (maxAllowedFactor < 1 + DETAIL_VIEWPORT_MARGIN_RATIO * 2) {
        marginRatio = clamp((maxAllowedFactor - 1) * 0.5, 0.02, DETAIL_VIEWPORT_MARGIN_RATIO);
      }
    }
    const marginX = visW * marginRatio;
    const marginY = visH * marginRatio;

    const tileMinX = visible[0] - marginX;
    const tileMinY = visible[1] - marginY;
    const tileMaxX = visible[2] + marginX;
    const tileMaxY = visible[3] + marginY;
    const tileWorldW = Math.max(1, tileMaxX - tileMinX);
    const tileWorldH = Math.max(1, tileMaxY - tileMinY);

    const maxScaleForCap = Math.min(
      maxDetailDim / tileWorldW,
      maxDetailDim / tileWorldH,
    );
    const effectiveScale = Math.max(1, Math.min(desiredPixelScale, maxScaleForCap));
    const backingW = Math.max(1, Math.min(maxDetailDim, Math.round(tileWorldW * effectiveScale)));
    const backingH = Math.max(1, Math.min(maxDetailDim, Math.round(tileWorldH * effectiveScale)));

    const canvas = this.detailCache?.canvas ?? document.createElement('canvas');
    if (canvas.width !== backingW || canvas.height !== backingH) {
      canvas.width = backingW;
      canvas.height = backingH;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    const sx = backingW / tileWorldW;
    const sy = backingH / tileWorldH;
    ctx.setTransform(sx, 0, 0, sy, -tileMinX * sx, -tileMinY * sy);
    ctx.clearRect(tileMinX, tileMinY, tileWorldW, tileWorldH);

    const tileBounds: BBox = [tileMinX, tileMinY, tileMaxX, tileMaxY];
    renderGeographyBaseToContext(
      ctx,
      scene,
      theme,
      visibility,
      background,
      this.getPaperTile(theme),
      tileBounds,
      zLayerMode,
      landmarkNameOverrides,
      skipCoordinateGrid,
      viewport.scale,
    );

    if (zLayerMode === 'surface' && visibility.realms && scene.realms.length > 0) {
      const detailScaleComp = computeRouteScaleComp(viewport.scale);
      renderRealmsToContext(ctx, scene, theme, {
        scaleComp: detailScaleComp,
        drawFills: true,
        drawBorders: false, // Borders drawn live on foreground vector pass for razor sharpness
        clipToLandmasses,
      });
    }

    const entry: DetailTileCache = {
      canvas,
      key: baseKey,
      worldBounds: tileBounds,
      pixelScale: effectiveScale,
      viewportScale: viewport.scale,
      dpr,
    };
    this.detailCache = entry;
    this.detailCacheBuildCount += 1;
    return entry;
  }

  /** Clears cached offscreen canvases (call on unmount if desired). */
  public dispose(): void {
    if (this.geoCacheCanvas) {
      this.geoCacheCanvas.width = 0;
      this.geoCacheCanvas.height = 0;
      this.geoCacheCanvas = null;
    }
    this.geoCacheKey = '';

    if (this.politicalCacheCanvas) {
      this.politicalCacheCanvas.width = 0;
      this.politicalCacheCanvas.height = 0;
      this.politicalCacheCanvas = null;
    }
    this.politicalCacheKey = '';

    if (this.detailCache) {
      this.detailCache.canvas.width = 0;
      this.detailCache.canvas.height = 0;
      this.detailCache = null;
    }

    for (const tile of this.paperTiles.values()) {
      if (tile) {
        tile.width = 0;
        tile.height = 0;
      }
    }
    this.paperTiles.clear();
  }

  /**
   * Renders a full frame onto the visible HTMLCanvasElement with crisp high-DPR scaling,
   * 3-tier Zoom LOD, decoupled Layer A/B caching, and high-zoom anti-blur crispness.
   */
  public render(
    canvas: HTMLCanvasElement,
    scene: RenderScene,
    theme: ThemeTokens,
    options: CanvasRenderOptions,
  ): void {
    const dpr = Math.max(
      1,
      Math.min(
        3,
        options.devicePixelRatio ??
          (typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1),
      ),
    );

    const vw = Math.max(1, Math.round(options.viewport.viewportWidth));
    const vh = Math.max(1, Math.round(options.viewport.viewportHeight));
    const backingW = Math.round(vw * dpr);
    const backingH = Math.round(vh * dpr);

    if (canvas.width !== backingW || canvas.height !== backingH) {
      canvas.width = backingW;
      canvas.height = backingH;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    this.frameCount += 1;

    const visibility = mergeVisibility(options.visibility);
    const background = options.background ?? 'theme';
    const lodTier = getZoomLodTier(options.viewport.scale);
    const streetLod = scene.streetLayout
      ? resolveStreetZoomLod(options.viewport.scale)
      : null;
    const isHighZoom =
      options.viewport.scale > ZOOM_LOD_THRESHOLDS.regionMax ||
      (Boolean(scene.streetLayout) &&
        ((streetLod !== null && streetLod.tier >= 2) ||
          options.viewport.scale * dpr > this.computeCacheBucket(scene, dpr) * 1.05));
    const vectorScaleComp = computeRouteScaleComp(options.viewport.scale);
    const visibleBounds = getVisibleWorldBounds(options.viewport);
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
    const northSafeTopWorld = computeNorthSafeTopWorld(
      options.viewport,
      scene.height,
      options.safeInsets,
    );
    const southSafeBottomWorld = computeSouthSafeBottomWorld(
      options.viewport,
      scene.height,
      options.safeInsets,
    );
    const hasBackdrop = hasRenderableBackdrop(options.backdropSource);
    const bdBounds =
      hasBackdrop && options.backdropSource
        ? resolveBackdropBounds(options.backdropSource.config, scene.width, scene.height)
        : null;
    const isBackdropTracing =
      activeZKind === 'surface' && theme.id === 'tracing-overlay' && hasBackdrop;

    // Precompute screen-space bottom-left compass/scalebar HUD exclusion boxes & visible overworld
    // label core boxes ONCE per frame so both relief stamp label-clearance fading and canvas label
    // rendering share the exact same collision-avoided overworld label set!
    const boostedEntitySet = new Set<string>(options.highlightedEntityIds ?? []);
    if (options.selectedEntityId) boostedEntitySet.add(options.selectedEntityId);
    const scaleCfg = options.scaleConfig ?? DEFAULT_SCALE_CONFIG;
    const hudSafeLeft = Math.max(0, options.safeInsets?.left ?? 0);
    const hudSafeRight = Math.max(0, options.safeInsets?.right ?? 0);
    const hudAvailWidth = Math.max(160, vw - hudSafeLeft - hudSafeRight);
    const scaleMetrics = computeScaleBarMetrics(
      options.viewport.scale,
      scaleCfg.unitsPerLogicalUnit,
      scaleCfg.units,
      Math.min(148, hudAvailWidth * 0.24),
    );
    const hudExclusionBoxes =
      visibility.decorations && options.drawScreenDecorations !== false && !scene.streetLayout
        ? computeHudExclusionBoxes({
            viewport: options.viewport,
            safeInsets: options.safeInsets,
            decorationLayout: options.decorationLayout,
            scaleBarPixelWidth: scaleMetrics.pixelWidth,
          })
        : undefined;
    const precomputedOverworldLabels: PositionedLabel[] =
      activeZKind === 'surface' &&
      visibility.labels &&
      !scene.streetLayout &&
      scene.labels.length > 0
        ? layoutVisibleLabels(
            filterLabelsByVisibility(scene.labels, visibility, false),
            options.viewport.scale,
            160,
            {
              visibleWorldBounds: visibleBounds,
              boostedEntityIds: boostedEntitySet,
              disableZoomFiltering: options.disableLodFiltering,
              themeId: theme.id,
              exclusionBoxes: hudExclusionBoxes,
            },
          )
        : [];
    const overworldLabelCoreBoxes =
      precomputedOverworldLabels.length > 0
        ? buildOverworldLabelCoreWorldBoxes(precomputedOverworldLabels, options.viewport.scale)
        : undefined;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, vw, vh);

    // Fill outer backdrop seamlessly according to active Z-layer, multi-tier city floor & tracing mode
    if (background === 'theme') {
      if (activeZKind === 'bathymetry') {
        ctx.fillStyle = BATHYMETRY_ABYSSAL_BG;
      } else if (activeZKind === 'subterranean') {
        ctx.fillStyle = '#141219';
      } else if (activeZKind === 'sky') {
        ctx.fillStyle = theme.isDark ? '#0a162e' : '#d8ecff';
      } else if (isFloorWithStreetLayout && scene.streetLayout) {
        ctx.fillStyle = getStreetLayoutBackdropColor(theme, scene.streetLayout);
      } else if (activeZKind === 'floor') {
        ctx.fillStyle = theme.isDark ? '#0e1623' : '#efede6';
      } else if (isBackdropTracing) {
        ctx.fillStyle = theme.ui.surface;
      } else if (scene.streetLayout) {
        ctx.fillStyle = getStreetLayoutBackdropColor(theme, scene.streetLayout);
      } else {
        ctx.fillStyle = theme.ocean.deep;
      }
      ctx.fillRect(0, 0, vw, vh);
    } else if (background !== 'transparent') {
      ctx.fillStyle = background;
      ctx.fillRect(0, 0, vw, vh);
    }

    ctx.save();
    ctx.translate(options.viewport.tx, options.viewport.ty);
    ctx.scale(options.viewport.scale, options.viewport.scale);

    if (
      activeZKind === 'subterranean' ||
      activeZKind === 'sky' ||
      activeZKind === 'floor'
    ) {
      if (isFloorWithStreetLayout && scene.streetLayout) {
        // Multi-tier city floor with structured street layout (1F / 2F / 3F / B1):
        // render full stepped terrace / underworld / landmarks / streets / vertical links
        if (isHighZoom && !hasBackdrop) {
          const detail = this.ensureHighZoomDetailCache(
            scene,
            theme,
            visibility,
            options.viewport,
            dpr,
            background,
            'surface',
            landmarkNameOverrides,
          );
          if (detail) {
            const [minX, minY, maxX, maxY] = detail.worldBounds;
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(detail.canvas, minX, minY, maxX - minX, maxY - minY);
          } else {
            renderGeographyBaseToContext(
              ctx,
              scene,
              theme,
              visibility,
              background,
              this.getPaperTile(theme),
              visibleBounds,
              'surface',
              landmarkNameOverrides,
              false,
              options.viewport.scale,
            );
          }
        } else {
          const cachedFloor = this.ensureGeoCache(
            scene,
            theme,
            visibility,
            dpr,
            background,
            'surface',
            landmarkNameOverrides,
            false,
            options.viewport.scale,
          );
          if (cachedFloor) {
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(cachedFloor, 0, 0, scene.width, scene.height);
          } else {
            renderGeographyBaseToContext(
              ctx,
              scene,
              theme,
              visibility,
              background,
              this.getPaperTile(theme),
              undefined,
              'surface',
              landmarkNameOverrides,
              false,
              options.viewport.scale,
            );
          }
        }
      } else {
        // Blank editable vertical layer substrate (cavern / sky / interior floorplan)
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
          vectorScaleComp,
          activeLayerId,
        );
      }

      const layerRoutes = filterStreetLayoutRoutes(
        options.activeZLayer?.routes ?? [],
        Boolean(scene.streetLayout),
      );
      if (visibility.routes && layerRoutes.length > 0) {
        drawRoutes(ctx, layerRoutes, theme, {
          selectedEntityId: options.selectedEntityId,
          highlightedEntityIds: options.highlightedEntityIds,
          highlightColors: options.highlightColors,
          viewportScale: options.viewport.scale,
          lodTier,
          disableLodFiltering: options.disableLodFiltering,
          settlements: options.activeZLayer?.settlements,
        });
      }

      if (options.verticalPortals && options.verticalPortals.length > 0) {
        const visiblePortals = isFloorWithStreetLayout
          ? filterUncoveredVerticalPortals(options.verticalPortals, scene.streetLayout)
          : options.verticalPortals;
        if (visiblePortals.length > 0) {
          drawVerticalPortals(
            ctx,
            visiblePortals,
            activeLayerId,
            theme,
            vectorScaleComp,
          );
        }
      }

      if(activeZKind==='sky'&&visibility.terrain)
        drawIslands(ctx,options.activeZLayer?.settlements??[],options.scaleConfig,options.viewport.scale,
          'sky',options.surveys,visibility.labels);
      if (options.renderInteractiveOnCanvas) {
        const layerSettlements = options.activeZLayer?.settlements ?? [];
        const layerAnnotations = options.activeZLayer?.annotations ?? [];
        if (visibility.settlements && !scene.streetLayout) {
          for (const s of layerSettlements) {
            if(activeZKind==='sky'&&visibility.terrain&&s.extensions?.['wms.skySite']?.areaKm2)continue;
            drawSettlementIcon(ctx, s, theme, vectorScaleComp);
          }
        }
        if (visibility.annotations) {
          for (const ann of layerAnnotations) {
            drawAnnotationMarker(ctx, ann, theme, vectorScaleComp);
          }
        }
      }

      const floorAnchors = filterStreetLayoutBoundaryAnchors(
        scene.surveyedWindow ? [] : scene.boundaryAnchors,
        scene.streetLayout,
        scene.width,
        scene.height,
      );
      if (floorAnchors.length > 0) {
        if (scene.streetLayout) {
          drawStreetLayoutBoundaryAnchors(
            ctx,
            floorAnchors,
            scene.streetLayout,
            scene.width,
            scene.height,
            theme,
            options.viewport.scale,
          );
        } else {
          drawBoundaryAnchors(
            ctx,
            floorAnchors,
            scene.width,
            scene.height,
            theme,
            options.viewport.scale,
            { northSafeTopWorld, southSafeBottomWorld },
          );
        }
      }
    } else if (activeZKind === 'bathymetry') {
      // Dedicated bathymetry / seabed focus mode: vivid 5-tier ocean depth + seamless abyssal outer fade + retreated land silhouettes
      if (isHighZoom) {
        const detail = this.ensureHighZoomDetailCache(
          scene,
          theme,
          visibility,
          options.viewport,
          dpr,
          background,
          'bathymetry',
          undefined,
          true,
        );
        if (detail) {
          const [minX, minY, maxX, maxY] = detail.worldBounds;
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(detail.canvas, minX, minY, maxX - minX, maxY - minY);
        } else {
          renderGeographyBaseToContext(
            ctx,
            scene,
            theme,
            visibility,
            background,
            null,
            visibleBounds,
            'bathymetry',
            undefined,
            true,
          );
        }
      } else {
        const cachedBathy = this.ensureGeoCache(
          scene,
          theme,
          visibility,
          dpr,
          background,
          'bathymetry',
          undefined,
          true,
        );
        if (cachedBathy) {
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(cachedBathy, 0, 0, scene.width, scene.height);
        } else {
          renderGeographyBaseToContext(
            ctx,
            scene,
            theme,
            visibility,
            background,
            null,
            undefined,
            'bathymetry',
            undefined,
            true,
          );
        }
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

      if (visibility.grid) {
        drawExtendedCoordinateGrid(ctx, scene, theme, options.viewport, true, dpr);
      }

      if (options.onionSkin?.enabled) {
        drawOnionSkinOverlay(
          ctx,
          scene,
          theme,
          options.onionSkin,
          'bathymetry',
          vectorScaleComp,
        );
      }

      const bathyRoutes = options.activeZLayer?.routes ?? [];
      if (visibility.routes && bathyRoutes.length > 0) {
        drawRoutes(ctx, bathyRoutes, theme, {
          selectedEntityId: options.selectedEntityId,
          highlightedEntityIds: options.highlightedEntityIds,
          highlightColors: options.highlightColors,
          viewportScale: options.viewport.scale,
          lodTier,
          disableLodFiltering: options.disableLodFiltering,
        });
      }

      if (options.verticalPortals && options.verticalPortals.length > 0) {
        drawVerticalPortals(
          ctx,
          options.verticalPortals,
          options.activeZLayer?.id ?? 'bathymetry',
          theme,
          vectorScaleComp,
        );
      }

      if (options.renderInteractiveOnCanvas) {
        const bathySettlements = options.activeZLayer?.settlements ?? [];
        const bathyAnnotations = options.activeZLayer?.annotations ?? [];
        if (visibility.settlements) {
          for (const s of bathySettlements) {
            drawSettlementIcon(ctx, s, theme, vectorScaleComp);
          }
        }
        if (visibility.annotations) {
          for (const ann of bathyAnnotations) {
            drawAnnotationMarker(ctx, ann, theme, vectorScaleComp);
          }
        }
      }

      const tracingAnchors = filterStreetLayoutBoundaryAnchors(
        scene.surveyedWindow ? [] : scene.boundaryAnchors,
        scene.streetLayout,
        scene.width,
        scene.height,
      );
      if (tracingAnchors.length > 0) {
        drawBoundaryAnchors(
          ctx,
          tracingAnchors,
          scene.width,
          scene.height,
          theme,
          options.viewport.scale,
          { northSafeTopWorld, southSafeBottomWorld },
        );
      }
    } else if (isBackdropTracing && options.backdropSource) {
      // Transparent tracing-overlay with active artwork backdrop:
      // Hide procedural opaque ocean/land/biomes so the artwork shines cleanly through;
      // overlay translucent hypsometric relief (if enabled), crisp topographic/bathymetry contours (if enabled),
      // half-pixel snapped grid (if enabled), translucent faction territories, drawn water, routes, symbols & labels.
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
          visibleBounds,
          { subtleContourWash: visibility.hypsometric !== true },
        );
      }

      if (visibility.grid) {
        drawCoordinateGrid(ctx, scene, theme, false, options.viewport, dpr);
      }

      if (visibility.realms && scene.realms.length > 0) {
        renderRealmsToContext(ctx, scene, theme, {
          scaleComp: vectorScaleComp,
          drawFills: true,
          drawBorders: true,
          clipToLandmasses: false,
        });
      }

      if (
        visibility.provinces !== false &&
        scene.provinces &&
        scene.provinces.length > 0
      ) {
        renderProvincesToContext(ctx, scene, theme, {
          scaleComp: vectorScaleComp,
          lodTier,
          disableLodFiltering: options.disableLodFiltering,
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
            scaleComp: vectorScaleComp,
            visibleWorldBounds: visibleBounds,
            hasBackdrop: true,
            drawLabels: visibility.labels,
          },
        );
      }

      if (visibility.water && (scene.rivers.length > 0 || scene.lakes.length > 0)) {
        renderWaterAndCoastlinesToContext(
          ctx,
          scene,
          theme,
          visibility,
          isHighZoom ? vectorScaleComp : 1,
          { drawCoastlines: false },
        );
      }

      // Phase 10 Contract ③ + Phase 16 RED LINE: Strictly 0 relief stamps over user artwork
      // backdrops by default; draw ONLY when user explicitly opts in via `visibility.reliefStamps === true`.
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
          lodTier: options.disableLodFiltering ? undefined : lodTier,
          visibleWorldBounds: visibleBounds,
          includeVegetation: visibility.vegetation !== false,
          labelExclusionBoxes: overworldLabelCoreBoxes,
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
          vectorScaleComp,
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
          vectorScaleComp,
        );
      }

      if (!scene.streetLayout && visibility.water && visibility.labels && scene.rivers.length > 0) {
        drawRiverLabels(ctx, scene.rivers, theme, options.viewport.scale, {
          ignoreZoomLod: options.disableLodFiltering,
          visibleWorldBounds: visibleBounds,
        });
      }

      if (bdBounds) {
        ctx.restore();
      }

      const tracingRoutes = filterStreetLayoutRoutes(
        scene.routes,
        Boolean(scene.streetLayout),
      );
      if (visibility.routes && tracingRoutes.length > 0) {
        drawRoutes(ctx, tracingRoutes, theme, {
          selectedEntityId: options.selectedEntityId,
          highlightedEntityIds: options.highlightedEntityIds,
          highlightColors: options.highlightColors,
          viewportScale: options.viewport.scale,
          lodTier,
          disableLodFiltering: options.disableLodFiltering,
          settlements: scene.settlements,
        });
      }

      if (options.verticalPortals && options.verticalPortals.length > 0) {
        drawVerticalPortals(
          ctx,
          options.verticalPortals,
          options.activeZLayer?.id ?? 'surface',
          theme,
          vectorScaleComp,
        );
      }

      const tracingAnchors = filterStreetLayoutBoundaryAnchors(
        scene.surveyedWindow ? [] : scene.boundaryAnchors,
        scene.streetLayout,
        scene.width,
        scene.height,
      );
      if (tracingAnchors.length > 0) {
        drawBoundaryAnchors(
          ctx,
          tracingAnchors,
          scene.width,
          scene.height,
          theme,
          options.viewport.scale,
          { northSafeTopWorld, southSafeBottomWorld },
        );
      }

      if (options.renderInteractiveOnCanvas) {
        const boostedSet = boostedEntitySet;

        if (visibility.settlements) {
          for (const s of scene.settlements) {
            if (
              !options.disableLodFiltering &&
              !isSettlementVisibleAtLod(s, lodTier, boostedSet.has(s.id))
            ) {
              continue;
            }
            drawSettlementIcon(ctx, s, theme, vectorScaleComp);
          }
        }

        if (visibility.annotations) {
          for (const ann of scene.annotations) {
            const badge = resolveAnnotationBadgeKind(ann);
            const isBoosted = boostedSet.has(ann.id);
            if (!options.disableLodFiltering && !isBoosted) {
              if (lodTier === 'world' && badge !== 'warning' && badge !== 'battle') {
                continue;
              }
              if (lodTier === 'region' && badge === 'note') {
                continue;
              }
            }
            drawAnnotationMarker(ctx, ann, theme, vectorScaleComp);
          }
        }

        if (options.overlays && options.overlays.length > 0) {
          for (const pin of options.overlays) {
            drawOverlayPin(ctx, pin, theme, vectorScaleComp);
          }
        }

        if (visibility.labels && scene.labels.length > 0) {
          const positioned = scene.streetLayout
            ? layoutVisibleLabels(
                filterLabelsByVisibility(scene.labels, visibility, true),
                options.viewport.scale,
                160,
                {
                  visibleWorldBounds: visibleBounds,
                  boostedEntityIds: boostedSet,
                  disableZoomFiltering: options.disableLodFiltering,
                  themeId: theme.id,
                },
              )
            : precomputedOverworldLabels;
          drawLabelsOnCanvas(ctx, positioned, theme, options.viewport.scale);
        }
      }
    } else {
      // Standard Surface cartographic path (parchment / modern-atlas / dark-tactical / tracing-overlay line-art)
      if (isHighZoom && !hasBackdrop) {
        // High-zoom crisp path (`scale > 2.0`): blit dynamic high-res viewport tile (15% buffer)
        // + native crisp vector political borders, contours, water, coastlines, snapped grid, and symbols!
        const detail = this.ensureHighZoomDetailCache(
          scene,
          theme,
          visibility,
          options.viewport,
          dpr,
          background,
          'surface',
          landmarkNameOverrides,
          !scene.streetLayout,
        );
        if (detail) {
          const [minX, minY, maxX, maxY] = detail.worldBounds;
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(detail.canvas, minX, minY, maxX - minX, maxY - minY);
        } else {
          renderGeographyBaseToContext(
            ctx,
            scene,
            theme,
            visibility,
            background,
            this.getPaperTile(theme),
            visibleBounds,
            'surface',
            landmarkNameOverrides,
            !scene.streetLayout,
            options.viewport.scale,
          );
          if (visibility.realms) {
            renderRealmsToContext(ctx, scene, theme, {
              scaleComp: vectorScaleComp,
              drawFills: true,
              drawBorders: false,
              clipToLandmasses: shouldClipRealmsToLandmasses(scene, hasBackdrop),
            });
          }
        }

        // Half-pixel snapped live coordinate grid (zero 1px panning shimmer)
        if (!scene.streetLayout) {
          if (visibility.grid) {
            drawExtendedCoordinateGrid(ctx, scene, theme, options.viewport, false, dpr);
          } else if (theme.id === 'dark-tactical' && background === 'theme') {
            drawExtendedCoordinateGrid(ctx, scene, theme, options.viewport, true, dpr);
          }
        }

        // Razor-sharp native vector realm borders at 2x–6x zoom
        if (visibility.realms && scene.realms.length > 0) {
          renderRealmsToContext(ctx, scene, theme, {
            scaleComp: vectorScaleComp,
            drawFills: false,
            drawBorders: true,
          });
        }
      } else {
        // Standard & overview path (`scale <= 2.0`, or non-tracing theme with backdrop overlay)
        const cachedGeo = this.ensureGeoCache(
          scene,
          theme,
          visibility,
          dpr,
          background,
          'surface',
          landmarkNameOverrides,
          !scene.streetLayout,
          options.viewport.scale,
        );
        if (cachedGeo) {
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(cachedGeo, 0, 0, scene.width, scene.height);
        } else {
          renderGeographyBaseToContext(
            ctx,
            scene,
            theme,
            visibility,
            background,
            this.getPaperTile(theme),
            undefined,
            'surface',
            landmarkNameOverrides,
            !scene.streetLayout,
            options.viewport.scale,
          );
        }

        // If user loaded a backdrop image on a non-tracing theme, composite it cleanly beneath realms/contours/routes
        if (hasBackdrop && options.backdropSource) {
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
              visibleBounds,
              { subtleContourWash: visibility.hypsometric !== true },
            );
          }
          if (bdBounds) {
            ctx.restore();
          }
        }

        // Half-pixel snapped live coordinate grid (zero 1px panning shimmer across map & outer ocean)
        if (!scene.streetLayout) {
          if (visibility.grid) {
            drawExtendedCoordinateGrid(ctx, scene, theme, options.viewport, false, dpr);
          } else if (theme.id === 'dark-tactical' && background === 'theme') {
            drawExtendedCoordinateGrid(ctx, scene, theme, options.viewport, true, dpr);
          }
        }

        if (bdBounds) {
          applyBackdropRectClip(ctx, bdBounds);
        }

        if (visibility.realms && scene.realms.length > 0) {
          if (hasBackdrop) {
            renderRealmsToContext(ctx, scene, theme, {
              scaleComp: isHighZoom ? vectorScaleComp : 1,
              clipToLandmasses: shouldClipRealmsToLandmasses(scene, hasBackdrop),
            });
          } else {
            const cachedPolitical = this.ensurePoliticalCache(
              scene,
              theme,
              visibility,
              dpr,
            );
            if (cachedPolitical) {
              ctx.imageSmoothingEnabled = true;
              ctx.imageSmoothingQuality = 'high';
              ctx.drawImage(cachedPolitical, 0, 0, scene.width, scene.height);
            } else {
              renderRealmsToContext(ctx, scene, theme, {
                scaleComp: 1,
                clipToLandmasses: shouldClipRealmsToLandmasses(scene, hasBackdrop),
              });
            }
          }
        }

        if (bdBounds) {
          ctx.restore();
        }
      }

      if (bdBounds) {
        applyBackdropRectClip(ctx, bdBounds);
      }

      // Secondary administrative provinces (hidden at world overview LOD, crisp dashed borders at region/detail)
      if (
        visibility.provinces !== false &&
        scene.provinces &&
        scene.provinces.length > 0
      ) {
        renderProvincesToContext(ctx, scene, theme, {
          scaleComp: vectorScaleComp,
          lodTier,
          disableLodFiltering: options.disableLodFiltering,
          clipToLandmasses: shouldClipRealmsToLandmasses(scene, hasBackdrop),
        });
      }

      // Multi-level smoothed topographic elevation contours + 5-tier ocean bathymetry contours
      if (!scene.streetLayout && visibility.contours === true) {
        renderElevationAndBathymetryContoursToContext(
          ctx,
          scene,
          theme,
          options.viewport.scale,
          {
            scaleComp: vectorScaleComp,
            visibleWorldBounds: visibleBounds,
            hasBackdrop,
            drawLabels: visibility.labels,
          },
        );
      }

      if(visibility.settlements)renderUrbanAreas(ctx,scene);
      // Crisp vector water (lakes + rivers) & coastlines (with dark coastal micro-glow) ABOVE realms & contours
      renderWaterAndCoastlinesToContext(
        ctx,
        scene,
        theme,
        visibility,
        isHighZoom ? vectorScaleComp : 1,
        { drawCoastlines: !scene.streetLayout && (!hasBackdrop || Boolean(scene.hasSculptedTerrain)) },
      );

      // Hand-drawn Azgaar/copperplate relief stamps (strictly OFF by default over any backdrop artwork,
      // even when `hasSculptedTerrain` is true; ON by default for procedural overworlds).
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
          lodTier: options.disableLodFiltering ? undefined : lodTier,
          visibleWorldBounds: visibleBounds,
          includeVegetation: visibility.vegetation !== false,
          labelExclusionBoxes: overworldLabelCoreBoxes,
        });
      }

      // Dynamic highlight glow for selected/highlighted realms & provinces
      if (visibility.realms) {
        drawRealmHighlights(
          ctx,
          scene.realms,
          theme,
          options.selectedEntityId,
          options.highlightedEntityIds,
          options.highlightColors,
          vectorScaleComp,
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
          vectorScaleComp,
        );
      }

      if (!scene.streetLayout && visibility.water && visibility.labels && scene.rivers.length > 0) {
        drawRiverLabels(ctx, scene.rivers, theme, options.viewport.scale, {
          ignoreZoomLod: options.disableLodFiltering,
          visibleWorldBounds: visibleBounds,
        });
      }

      if (bdBounds) {
        ctx.restore();
      }

      // Crisp live vector routes (on street-layout cities, suppress inherited dashed overworld routes!)
      const surfaceRoutes = filterStreetLayoutRoutes(
        scene.routes,
        Boolean(scene.streetLayout),
      );
      if (visibility.routes && surfaceRoutes.length > 0) {
        drawRoutes(ctx, surfaceRoutes, theme, {
          selectedEntityId: options.selectedEntityId,
          highlightedEntityIds: options.highlightedEntityIds,
          highlightColors: options.highlightColors,
          viewportScale: options.viewport.scale,
          lodTier,
          disableLodFiltering: options.disableLodFiltering,
          settlements: scene.settlements,
        });
      }

      if (scene.streetLayout && options.onionSkin?.enabled) {
        drawOnionSkinOverlay(
          ctx,
          scene,
          theme,
          options.onionSkin,
          activeZKind,
          vectorScaleComp,
          activeLayerId,
        );
      }

      if (options.verticalPortals && options.verticalPortals.length > 0) {
        const visiblePortals = scene.streetLayout
          ? filterUncoveredVerticalPortals(options.verticalPortals, scene.streetLayout)
          : options.verticalPortals;
        if (visiblePortals.length > 0) {
          drawVerticalPortals(
            ctx,
            visiblePortals,
            options.activeZLayer?.id ?? 'surface',
            theme,
            vectorScaleComp,
          );
        }
      }

      if(!scene.streetLayout&&visibility.terrain&&options.skySites?.length)
        drawIslands(ctx,options.skySites,options.scaleConfig,options.viewport.scale,
          'surface',options.surveys,visibility.labels,scene.settlements);
      const surfaceAnchors = filterStreetLayoutBoundaryAnchors(
        scene.surveyedWindow ? [] : scene.boundaryAnchors,
        scene.streetLayout,
        scene.width,
        scene.height,
      );
      if (surfaceAnchors.length > 0) {
        if (scene.streetLayout) {
          drawStreetLayoutBoundaryAnchors(
            ctx,
            surfaceAnchors,
            scene.streetLayout,
            scene.width,
            scene.height,
            theme,
            options.viewport.scale,
          );
        } else {
          drawBoundaryAnchors(
            ctx,
            surfaceAnchors,
            scene.width,
            scene.height,
            theme,
            options.viewport.scale,
            { northSafeTopWorld, southSafeBottomWorld },
          );
        }
      }

      // Optional canvas-side rendering of interactive layers (used for PNG export / pure canvas mode)
      if (options.renderInteractiveOnCanvas) {
        const boostedSet = boostedEntitySet;

        if (visibility.settlements && !scene.streetLayout) {
          for (const s of scene.settlements) {
            if (
              !options.disableLodFiltering &&
              !isSettlementVisibleAtLod(s, lodTier, boostedSet.has(s.id))
            ) {
              continue;
            }
            drawSettlementIcon(ctx, s, theme, vectorScaleComp);
          }
        }

        if (visibility.annotations) {
          for (const ann of scene.annotations) {
            const badge = resolveAnnotationBadgeKind(ann);
            const isBoosted = boostedSet.has(ann.id);
            if (!options.disableLodFiltering && !isBoosted) {
              if (lodTier === 'world' && badge !== 'warning' && badge !== 'battle') {
                continue;
              }
              if (lodTier === 'region' && badge === 'note') {
                continue;
              }
            }
            drawAnnotationMarker(ctx, ann, theme, vectorScaleComp);
          }
        }

        if (options.overlays && options.overlays.length > 0) {
          for (const pin of options.overlays) {
            drawOverlayPin(ctx, pin, theme, vectorScaleComp);
          }
        }

        if (visibility.labels && scene.labels.length > 0) {
          const positioned = scene.streetLayout
            ? layoutVisibleLabels(
                filterLabelsByVisibility(scene.labels, visibility, true),
                options.viewport.scale,
                160,
                {
                  visibleWorldBounds: visibleBounds,
                  boostedEntityIds: boostedSet,
                  disableZoomFiltering: options.disableLodFiltering,
                  themeId: theme.id,
                },
              )
            : precomputedOverworldLabels;
          drawLabelsOnCanvas(ctx, positioned, theme, options.viewport.scale);
        }
      }
    }

    ctx.restore();

    // Screen-anchored cartographic decorations (vignette, scale bar, compass rose)
    if (visibility.decorations && options.drawScreenDecorations !== false) {
      drawMapFrameAndVignette(ctx, vw, vh, theme, {
        vignette: activeZKind !== 'bathymetry' || theme.isDark,
        frame: options.showFrame ?? false,
      });

      const safeLeft = hudSafeLeft;
      const safeRight = hudSafeRight;
      const safeBottom = Math.max(0, options.safeInsets?.bottom ?? 0);
      const metrics = scaleMetrics;

      const layout = options.decorationLayout ?? 'bottom-left';
      if (layout === 'corners') {
        drawScaleBar(ctx, 28 + safeLeft, vh - 30 - safeBottom, metrics, theme);
        drawCompassRose(
          ctx,
          vw - 58 - safeRight,
          vh - 58 - safeBottom,
          30,
          theme,
        );
      } else {
        const compact = vw < 640;
        const compassR = compact ? 18 : 24;
        const leftMargin = safeLeft + (compact ? 14 : 20);
        const bottomEdge = vh - safeBottom;
        const compassCx = leftMargin + compassR * 1.32 + 4;
        const compassCy = bottomEdge - 16 - compassR * 1.32;

        drawCompassRose(ctx, compassCx, compassCy, compassR, theme);
        drawScaleBar(
          ctx,
          compassCx + compassR * 1.42 + 16,
          bottomEdge - 28,
          metrics,
          theme,
        );
      }
    }
  }
}
