/**
 * World Map Studio — World Canvas Renderer — Realms, Provinces, Selection Highlights & Base Layer Compositor
 *
 * Pure TypeScript, zero React dependencies.
 */

import type {
  BBox,
  LayerVisibility,
  RenderedProvince,
  RenderedRealm,
  RenderScene,
  ThemeTokens,
} from '../../schema';
import { resolveRealmBorderColor, resolveRealmPaletteColor } from '../drawSymbols';
import {
  buildReliefStampLayout,
  drawReliefStampsCanvas,
  shouldRenderReliefStamps,
} from '../reliefStamps';
import type { ZoomLodTier } from '../viewport';
import {
  renderElevationAndBathymetryContoursToContext,
  renderWaterAndCoastlinesToContext,
} from './contoursAndWater';
import { renderGeographyBaseToContext } from './geographyBase';
import { traceLandmassPaths, traceOrientedPolygonRing, tracePolygonRing } from './shared';

function hasUnclippedCustomRealms(scene: RenderScene): boolean {
  for (let i = 0; i < scene.realms.length; i += 1) {
    const realm = scene.realms[i];
    if (realm.polygons.length > 0 && realm.cellIds.length === 0) {
      return true;
    }
    for (let j = 0; j < realm.cellIds.length; j += 1) {
      const cell = scene.cells[realm.cellIds[j]];
      if (cell && !cell.isLand) {
        return true;
      }
    }
  }
  return false;
}

export function shouldClipRealmsToLandmasses(
  scene: RenderScene,
  hasBackdrop: boolean,
): boolean {
  if (hasBackdrop || scene.landmasses.length === 0) {
    return false;
  }
  return !hasUnclippedCustomRealms(scene);
}

/**
 * Renders Layer B: Political realms with theme-harmonized palette mapping,
 * theme-distinct inner borders (parchment watercolor wash / modern-atlas bold solid
 * grand-strategy inner band / dark-tactical luminous rim), and outer borders.
 */
export function renderRealmsToContext(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  options: {
    scaleComp?: number;
    drawBorders?: boolean;
    drawFills?: boolean;
    clipToLandmasses?: boolean;
  } = {},
): void {
  if (!scene.realms.length) return;
  const scaleComp = options.scaleComp ?? 1;
  const drawFills = options.drawFills !== false;
  const drawBorders = options.drawBorders !== false;
  const clipToLandmasses =
    options.clipToLandmasses ?? shouldClipRealmsToLandmasses(scene, false);

  if (drawFills) {
    ctx.save();
    // Clip realm fills strictly to landmasses (skipped in tracing-overlay backdrop mode)
    if (clipToLandmasses && scene.landmasses.length > 0) {
      traceLandmassPaths(ctx, scene.landmasses);
      ctx.clip();
    }

    for (let idx = 0; idx < scene.realms.length; idx += 1) {
      const realm = scene.realms[idx];
      if (!realm.polygons.length) continue;

      const fillColor = resolveRealmPaletteColor(realm, idx, theme);
      const borderColor = resolveRealmBorderColor(realm, idx, theme);

      ctx.save();
      ctx.beginPath();
      for (const poly of realm.polygons) {
        for (let rIdx = 0; rIdx < poly.length; rIdx += 1) {
          traceOrientedPolygonRing(ctx, poly[rIdx], rIdx === 0);
        }
      }

      // Translucent realm wash letting relief hillshade & biomes breathe underneath
      ctx.fillStyle = fillColor;
      ctx.globalAlpha = theme.realms.fillOpacity;
      ctx.fill('nonzero');

      // Theme-tailored inner border finish (clipped strictly inside each realm polygon)
      ctx.clip('nonzero');
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';

      if (theme.id === 'modern-atlas' || theme.id === 'tracing-overlay') {
        // Grand-strategy / tracing-overlay crisp inner-edge band for high contrast over terrain or artwork
        const innerW = (theme.realms.innerBorderWidth ?? 6) * scaleComp;
        ctx.strokeStyle = fillColor;
        ctx.globalAlpha = theme.realms.innerGlowOpacity ?? 0.36;
        ctx.lineWidth = innerW;
        ctx.stroke();
      } else if (theme.id === 'parchment-fantasy') {
        // Layered soft watercolor inner-edge bleed
        const outerFringeW = (theme.realms.innerBorderWidth ?? 11) * scaleComp;
        ctx.strokeStyle = borderColor;
        ctx.globalAlpha = Math.min(0.24, (theme.realms.innerGlowOpacity ?? 0.34) * 0.6);
        ctx.lineWidth = outerFringeW;
        ctx.stroke();

        ctx.globalAlpha = Math.min(0.42, theme.realms.innerGlowOpacity ?? 0.36);
        ctx.lineWidth = outerFringeW * 0.45;
        ctx.stroke();
      } else {
        // Dark-tactical luminous neon inner border halo
        const glowW = (theme.realms.innerBorderWidth ?? 9) * scaleComp;
        ctx.strokeStyle = borderColor;
        ctx.globalAlpha = theme.realms.innerGlowOpacity ?? 0.42;
        ctx.lineWidth = glowW;
        ctx.stroke();
      }

      ctx.restore();
    }

    ctx.restore();
  }

  // Crisp political borders
  if (drawBorders) {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (theme.realms.borderDash.length > 0) {
      ctx.setLineDash(theme.realms.borderDash.map((d) => d * scaleComp));
    }

    const borderBoost = theme.id === 'modern-atlas' ? 1.12 : 1.0;

    for (let idx = 0; idx < scene.realms.length; idx += 1) {
      const realm = scene.realms[idx];
      const stroke = resolveRealmBorderColor(realm, idx, theme);
      ctx.strokeStyle = stroke;
      ctx.lineWidth = Math.max(1.0, theme.realms.borderWidth * borderBoost * scaleComp);
      ctx.globalAlpha = theme.isDark ? 0.94 : 0.88;

      if (realm.borderSegments.length > 0) {
        ctx.beginPath();
        for (const seg of realm.borderSegments) {
          if (seg.length < 2) continue;
          ctx.moveTo(seg[0][0], seg[0][1]);
          for (let i = 1; i < seg.length; i += 1) {
            ctx.lineTo(seg[i][0], seg[i][1]);
          }
        }
        ctx.stroke();
      } else if (realm.polygons.length > 0) {
        ctx.beginPath();
        for (const poly of realm.polygons) {
          for (const ring of poly) {
            tracePolygonRing(ctx, ring);
          }
        }
        ctx.stroke();
      }
    }

    ctx.setLineDash([]);
    ctx.restore();
  }
}

export function drawRealmHighlights(
  ctx: CanvasRenderingContext2D,
  realms: readonly RenderedRealm[],
  theme: ThemeTokens,
  selectedEntityId?: string | null,
  highlightedEntityIds?: ReadonlySet<string>,
  highlightColors?: ReadonlyMap<string, string>,
  scaleComp = 1,
): void {
  for (const realm of realms) {
    const isSelected = selectedEntityId === realm.id;
    const isHighlighted = Boolean(highlightedEntityIds?.has(realm.id));
    if (!isSelected && !isHighlighted) continue;

    const glowColor =
      highlightColors?.get(realm.id) ??
      (isSelected ? theme.overlays.selectionRing : theme.overlays.hoverRing);

    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    if (realm.polygons.length > 0) {
      for (const poly of realm.polygons) {
        for (const ring of poly) {
          tracePolygonRing(ctx, ring);
        }
      }
    } else {
      for (const seg of realm.borderSegments) {
        if (seg.length < 2) continue;
        ctx.moveTo(seg[0][0], seg[0][1]);
        for (let i = 1; i < seg.length; i += 1) {
          ctx.lineTo(seg[i][0], seg[i][1]);
        }
      }
    }

    ctx.strokeStyle = glowColor;
    ctx.globalAlpha = 0.34;
    ctx.lineWidth = (theme.realms.borderWidth + 6) * scaleComp;
    ctx.stroke();

    ctx.globalAlpha = 0.92;
    ctx.lineWidth = (theme.realms.borderWidth + 1.5) * scaleComp;
    ctx.stroke();
    ctx.restore();
  }
}

/**
 * Renders secondary administrative provinces with LOD gating:
 * - World LOD (`scale < 0.8`): hidden to keep macro view clean and uncluttered
 * - Region / Detail LOD (`scale >= 0.8`): soft translucent wash (CW/CCW `'nonzero'`, zero holes)
 *   plus refined dashed province borders strictly lighter than primary realm borders.
 */
export function renderProvincesToContext(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  options: {
    scaleComp?: number;
    lodTier?: ZoomLodTier;
    disableLodFiltering?: boolean;
    clipToLandmasses?: boolean;
  } = {},
): void {
  const provinces = scene.provinces;
  if (!provinces || provinces.length === 0) return;
  if (!options.disableLodFiltering && options.lodTier === 'world') return;

  const scaleComp = options.scaleComp ?? 1;
  const clipToLandmasses =
    options.clipToLandmasses ?? shouldClipRealmsToLandmasses(scene, false);

  const fillAlpha =
    theme.id === 'tracing-overlay' ? 0.08 : theme.isDark ? 0.11 : 0.095;
  const borderWidth = Math.max(0.85, theme.realms.borderWidth * 0.56 * scaleComp);
  const borderAlpha = theme.isDark ? 0.76 : 0.72;

  // Pass 1: Subtle micro-transparent province wash (never overpowering realm colors)
  ctx.save();
  if (clipToLandmasses && scene.landmasses.length > 0 && !scene.streetLayout) {
    traceLandmassPaths(ctx, scene.landmasses);
    ctx.clip();
  }
  for (let idx = 0; idx < provinces.length; idx += 1) {
    const province = provinces[idx];
    if (!province.polygons.length) continue;

    const fillColor =
      province.color?.trim() ||
      theme.realms.palette[idx % Math.max(1, theme.realms.palette.length)] ||
      '#64748b';

    ctx.beginPath();
    for (const poly of province.polygons) {
      for (let rIdx = 0; rIdx < poly.length; rIdx += 1) {
        traceOrientedPolygonRing(ctx, poly[rIdx], rIdx === 0);
      }
    }
    ctx.fillStyle = fillColor;
    ctx.globalAlpha = fillAlpha;
    ctx.fill('nonzero');
  }
  ctx.restore();

  // Pass 2: Crisp fine dashed province boundaries (`[6, 4]`)
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.setLineDash([6 * scaleComp, 4 * scaleComp]);
  ctx.lineWidth = borderWidth;
  ctx.globalAlpha = borderAlpha;

  for (let idx = 0; idx < provinces.length; idx += 1) {
    const province = provinces[idx];
    if (!province.polygons.length) continue;

    const strokeColor =
      province.borderColor?.trim() ||
      province.color?.trim() ||
      theme.typography.regionColor;
    ctx.strokeStyle = strokeColor;
    ctx.beginPath();
    for (const poly of province.polygons) {
      for (let rIdx = 0; rIdx < poly.length; rIdx += 1) {
        traceOrientedPolygonRing(ctx, poly[rIdx], rIdx === 0);
      }
    }
    ctx.stroke();
  }

  ctx.setLineDash([]);
  ctx.restore();
}

export function drawProvinceHighlights(
  ctx: CanvasRenderingContext2D,
  provinces: readonly RenderedProvince[] | undefined,
  theme: ThemeTokens,
  selectedEntityId?: string | null,
  highlightedEntityIds?: ReadonlySet<string>,
  highlightColors?: ReadonlyMap<string, string>,
  scaleComp = 1,
): void {
  if (!provinces || provinces.length === 0) return;
  for (const province of provinces) {
    const isSelected = selectedEntityId === province.id;
    const isHighlighted = Boolean(highlightedEntityIds?.has(province.id));
    if (!isSelected && !isHighlighted) continue;
    if (!province.polygons.length) continue;

    const glowColor =
      highlightColors?.get(province.id) ??
      (isSelected ? theme.overlays.selectionRing : theme.overlays.hoverRing);

    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    for (const poly of province.polygons) {
      for (let rIdx = 0; rIdx < poly.length; rIdx += 1) {
        traceOrientedPolygonRing(ctx, poly[rIdx], rIdx === 0);
      }
    }

    ctx.strokeStyle = glowColor;
    ctx.globalAlpha = 0.3;
    ctx.lineWidth = (theme.realms.borderWidth + 4.5) * scaleComp;
    ctx.stroke();

    ctx.globalAlpha = 0.92;
    ctx.setLineDash([6 * scaleComp, 4 * scaleComp]);
    ctx.lineWidth = Math.max(1.4, theme.realms.borderWidth * 0.85 * scaleComp);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();
  }
}

/**
 * Renders all static cartographic base layers in canonical painter's order:
 *   Geography (ocean/biomes/hypsometric/farmland/hillshade) -> Realms -> Contours -> Water & Coastlines -> Feature Symbols.
 * Keeps rivers, lakes, and coastlines crisp on top of translucent political territories.
 */
export function renderBaseLayersToContext(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  visibility: LayerVisibility,
  background: 'theme' | 'transparent' | string = 'theme',
  paperTile: HTMLCanvasElement | null = null,
  options: { lodTier?: ZoomLodTier; scaleComp?: number; clipBounds?: BBox } = {},
): void {
  renderGeographyBaseToContext(
    ctx,
    scene,
    theme,
    visibility,
    background,
    paperTile,
    options.clipBounds,
  );

  if (visibility.realms) {
    renderRealmsToContext(ctx, scene, theme, {
      scaleComp: options.scaleComp ?? 1,
      clipToLandmasses: shouldClipRealmsToLandmasses(scene, false),
    });
  }

  if (visibility.provinces !== false && scene.provinces && scene.provinces.length > 0) {
    renderProvincesToContext(ctx, scene, theme, {
      scaleComp: options.scaleComp ?? 1,
      lodTier: options.lodTier,
      disableLodFiltering: options.lodTier === undefined,
      clipToLandmasses: shouldClipRealmsToLandmasses(scene, false),
    });
  }

  if (!scene.streetLayout && visibility.contours === true) {
    renderElevationAndBathymetryContoursToContext(ctx, scene, theme, 1, {
      scaleComp: options.scaleComp ?? 1,
      visibleWorldBounds: options.clipBounds,
      hasBackdrop: false,
      drawLabels: visibility.labels,
    });
  }

  renderWaterAndCoastlinesToContext(
    ctx,
    scene,
    theme,
    visibility,
    options.scaleComp ?? 1,
    { drawCoastlines: !scene.streetLayout },
  );

  if (
    shouldRenderReliefStamps(visibility, {
      hasBackdrop: false,
      themeId: theme.id,
      hasStreetLayout: Boolean(scene.streetLayout),
    })
  ) {
    drawReliefStampsCanvas(ctx, buildReliefStampLayout(scene), theme, {
      lodTier: options.lodTier,
      visibleWorldBounds: options.clipBounds,
      includeVegetation: visibility.vegetation !== false,
    });
  }
}
