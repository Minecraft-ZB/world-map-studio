/**
 * World Map Studio — Layered Offscreen-Cached Canvas 2D Map Renderer
 *
 * Pure TypeScript, zero React dependencies.
 * Caches expensive cartographic base layers (ocean bathymetry, procedural paper grain,
 * coastal water ripples, clipped biome gradients, hillshade, lakes, rivers, coastlines,
 * hand-drawn terrain symbols, and watercolor realms) keyed by
 * (scene.revision, theme.id, baseLayerMask, cacheScale), delivering crisp 60fps
 * pan/zoom on high-DPR displays.
 */

import {
  createDefaultLayerVisibility,
  type LayerVisibility,
  type MapScaleConfig,
  type RenderScene,
  type RenderedCoastline,
  type RenderedRealm,
  type RenderedRiver,
  type ThemeTokens,
  type TransientOverlayPin,
  type Vec2,
  type ViewportTransform,
} from '../schema';
import { drawRoutes } from './drawRoutes';
import {
  drawAnnotationMarker,
  drawCompassRose,
  drawFeatureSymbols,
  drawMapFrameAndVignette,
  drawOverlayPin,
  drawScaleBar,
  drawSettlementIcon,
} from './drawSymbols';
import {
  getLabelLetterSpacing,
  layoutVisibleLabels,
  type PositionedLabel,
} from './labels';
import { computeScaleBarMetrics, getVisibleWorldBounds } from './viewport';

export interface CanvasSafeInsets {
  top?: number;
  right?: number;
  bottom?: number;
  left?: number;
}

export interface CanvasRenderOptions {
  visibility?: Partial<LayerVisibility>;
  viewport: ViewportTransform;
  selectedEntityId?: string | null;
  highlightedEntityIds?: ReadonlySet<string>;
  highlightColors?: ReadonlyMap<string, string>;
  overlays?: readonly TransientOverlayPin[];
  scaleConfig?: MapScaleConfig;
  /** Device pixel ratio (defaults to window.devicePixelRatio or 1). */
  devicePixelRatio?: number;
  /** Override background: 'theme' (default), 'transparent', or a CSS color string. */
  background?: 'theme' | 'transparent' | string;
  /**
   * When false (default in interactive studio UI), settlements, labels, annotations,
   * and overlay pins are delegated to the crisp lightweight <svg> overlay layer.
   * When true (used in PNG export or pure canvas mode), everything is painted on Canvas.
   */
  renderInteractiveOnCanvas?: boolean;
  /** Controls screen-space decorations (vignette, bottom-left scale bar & compass). */
  drawScreenDecorations?: boolean;
  /** Placement of compass & scale bar ('bottom-left' avoids bottom-right zoom capsule). */
  decorationLayout?: 'bottom-left' | 'corners';
  /** Optional UI chrome safe insets (CSS px) to keep live screen decorations clear of floating panels. */
  safeInsets?: CanvasSafeInsets;
  /** Show cartographic frame border on live viewport. */
  showFrame?: boolean;
}

const DEFAULT_SCALE_CONFIG: MapScaleConfig = {
  units: 'km',
  unitsPerLogicalUnit: 2.5,
};

const MAX_CACHE_DIMENSION = 3200;

function mergeVisibility(partial?: Partial<LayerVisibility>): LayerVisibility {
  return {
    ...createDefaultLayerVisibility(),
    ...(partial ?? {}),
  };
}

function computeBaseLayerMask(vis: LayerVisibility): number {
  let mask = 0;
  if (vis.terrain) mask |= 1 << 0;
  if (vis.biomes) mask |= 1 << 1;
  if (vis.water) mask |= 1 << 2;
  if (vis.realms) mask |= 1 << 3;
  if (vis.grid) mask |= 1 << 4;
  return mask;
}

function tracePolygonRing(ctx: CanvasRenderingContext2D, ring: readonly Vec2[]): void {
  if (ring.length < 3) return;
  ctx.moveTo(ring[0][0], ring[0][1]);
  for (let i = 1; i < ring.length; i += 1) {
    ctx.lineTo(ring[i][0], ring[i][1]);
  }
  ctx.closePath();
}

function traceLandmassPaths(
  ctx: CanvasRenderingContext2D,
  landmasses: readonly RenderedCoastline[],
): void {
  ctx.beginPath();
  for (const lm of landmasses) {
    tracePolygonRing(ctx, lm.points);
  }
}

function createProceduralPaperCanvas(theme: ThemeTokens): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  const size = 96;
  const tile = document.createElement('canvas');
  tile.width = size;
  tile.height = size;
  const tctx = tile.getContext('2d');
  if (!tctx) return null;

  // Deterministic LCG grain so parchment paper feels tactile without external textures
  let state = theme.isDark ? 987654321 : 123456789;
  const nextRand = (): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };

  for (let y = 0; y < size; y += 2) {
    for (let x = 0; x < size; x += 2) {
      const r = nextRand();
      if (r > 0.62) {
        tctx.fillStyle = theme.isDark
          ? 'rgba(255,255,255,0.06)'
          : 'rgba(110, 82, 48, 0.08)';
        tctx.fillRect(x, y, 2, 2);
      } else if (r < 0.22) {
        tctx.fillStyle = theme.isDark
          ? 'rgba(0,0,0,0.09)'
          : 'rgba(255, 250, 238, 0.1)';
        tctx.fillRect(x, y, 2, 2);
      }
    }
  }

  // Subtle horizontal laid-paper fibers for parchment theme
  if (theme.id === 'parchment-fantasy') {
    tctx.strokeStyle = 'rgba(128, 96, 58, 0.055)';
    tctx.lineWidth = 1;
    for (let y = 4; y < size; y += 8) {
      tctx.beginPath();
      tctx.moveTo(0, y + 0.5);
      tctx.lineTo(size, y + 0.5);
      tctx.stroke();
    }
  }

  return tile;
}

function drawOceanBackground(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  background: 'theme' | 'transparent' | string,
): void {
  if (background === 'transparent') {
    return;
  }

  if (background !== 'theme') {
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, scene.width, scene.height);
    return;
  }

  // Elliptical bathymetric ocean gradient converging smoothly to exact `ocean.deep`
  // before the scene perimeter so zoomed-out viewports blend with zero rectangular seam.
  ctx.fillStyle = theme.ocean.deep;
  ctx.fillRect(0, 0, scene.width, scene.height);

  ctx.save();
  const cx = scene.width * 0.5;
  const cy = scene.height * 0.49;
  const rx = Math.max(1, scene.width * 0.52);
  const ry = Math.max(1, scene.height * 0.52);
  ctx.translate(cx, cy);
  ctx.scale(rx, ry);

  const grad = ctx.createRadialGradient(0, 0, 0.06, 0, 0, 0.96);
  grad.addColorStop(0, theme.ocean.shallow);
  grad.addColorStop(0.46, theme.ocean.mid);
  grad.addColorStop(0.92, theme.ocean.deep);
  grad.addColorStop(1, theme.ocean.deep);
  ctx.fillStyle = grad;
  ctx.fillRect(-1.1, -1.1, 2.2, 2.2);
  ctx.restore();
}

function drawExtendedCoordinateGrid(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  viewport: ViewportTransform,
  subtle = false,
): void {
  const step = Math.max(80, Math.round(scene.width / 16));
  const [minX, minY, maxX, maxY] = getVisibleWorldBounds(viewport);
  const startX = Math.floor(minX / step) * step;
  const endX = Math.ceil(maxX / step) * step;
  const startY = Math.floor(minY / step) * step;
  const endY = Math.ceil(maxY / step) * step;

  ctx.save();
  ctx.strokeStyle = theme.ocean.gridLine;
  ctx.globalAlpha = subtle ? 0.45 : 1;
  ctx.lineWidth = subtle ? 0.7 : 0.85;

  ctx.beginPath();
  for (let x = startX; x <= endX; x += step) {
    ctx.moveTo(x, startY);
    ctx.lineTo(x, endY);
  }
  for (let y = startY; y <= endY; y += step) {
    ctx.moveTo(startX, y);
    ctx.lineTo(endX, y);
  }
  ctx.stroke();
  ctx.restore();
}

function drawCoordinateGrid(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  subtle = false,
): void {
  const step = Math.max(80, Math.round(scene.width / 16));
  ctx.save();
  ctx.strokeStyle = theme.ocean.gridLine;
  ctx.globalAlpha = subtle ? 0.45 : 1;
  ctx.lineWidth = subtle ? 0.7 : 0.85;

  ctx.beginPath();
  for (let x = step; x < scene.width; x += step) {
    ctx.moveTo(x, 0);
    ctx.lineTo(x, scene.height);
  }
  for (let y = step; y < scene.height; y += step) {
    ctx.moveTo(0, y);
    ctx.lineTo(scene.width, y);
  }
  ctx.stroke();

  // Tactical intersection crosshairs in dark-tactical theme
  if (theme.id === 'dark-tactical' && !subtle) {
    ctx.strokeStyle = theme.decorations.compassPrimary;
    ctx.globalAlpha = 0.18;
    ctx.lineWidth = 0.8;
    ctx.beginPath();
    for (let x = step; x < scene.width; x += step) {
      for (let y = step; y < scene.height; y += step) {
        ctx.moveTo(x - 3, y);
        ctx.lineTo(x + 3, y);
        ctx.moveTo(x, y - 3);
        ctx.lineTo(x, y + 3);
      }
    }
    ctx.stroke();
  }

  ctx.restore();
}

function drawCoastalShelfAndRipples(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
): void {
  // Shallow coastal shelf glow
  if (scene.shallowWaterPolygons.length > 0) {
    ctx.save();
    ctx.fillStyle = theme.ocean.shallow;
    ctx.globalAlpha = theme.isDark ? 0.55 : 0.45;
    ctx.beginPath();
    for (const poly of scene.shallowWaterPolygons) {
      tracePolygonRing(ctx, poly);
    }
    ctx.fill();
    ctx.restore();
  }

  // Multi-ring engraved coastal water ripples painted outside landmass silhouettes
  // (Inner half of each stroke is cleanly overpainted by the landmass fill right after.)
  const rippleCount = Math.max(0, Math.min(5, theme.ocean.coastRippleCount));
  if (rippleCount > 0 && scene.landmasses.length > 0) {
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    traceLandmassPaths(ctx, scene.landmasses);

    // Soft coastal aqua aura
    ctx.strokeStyle = theme.ocean.shallow;
    ctx.globalAlpha = theme.isDark ? 0.25 : 0.48;
    ctx.lineWidth = rippleCount * 11 + 8;
    ctx.stroke();

    // Concentric fine ink water lines
    for (let i = rippleCount; i >= 1; i -= 1) {
      const bandWidth = i * 9.5;
      ctx.strokeStyle = theme.ocean.coastRipple;
      ctx.globalAlpha = Math.max(0.08, 0.32 - i * 0.065);
      ctx.lineWidth = bandWidth;
      ctx.stroke();

      // Carve clean gap between rings using ocean mid/shallow tint
      if (i > 1) {
        ctx.strokeStyle = theme.ocean.shallow;
        ctx.globalAlpha = theme.isDark ? 0.45 : 0.55;
        ctx.lineWidth = bandWidth - 2.2;
        ctx.stroke();
      }
    }
    ctx.restore();
  }
}

function drawLandAndBiomes(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  visibility: LayerVisibility,
  paperTile: HTMLCanvasElement | null,
): void {
  if (!scene.landmasses.length) return;
  if (!visibility.terrain && !visibility.biomes) return;

  ctx.save();
  traceLandmassPaths(ctx, scene.landmasses);
  ctx.fillStyle = theme.land.base;
  ctx.fill();

  // Clip all interior biome polygons, hillshade, and paper grain tightly inside smooth coastlines
  ctx.clip();

  if (visibility.biomes && scene.cells.length > 0) {
    for (const cell of scene.cells) {
      if (!cell.isLand || cell.isLake || cell.polygon.length < 3) continue;
      const color = theme.biomes[cell.biome] ?? theme.land.base;
      ctx.beginPath();
      tracePolygonRing(ctx, cell.polygon);
      ctx.fillStyle = color;
      ctx.fill();
      // 0.65px same-color stroke seals subpixel Voronoi seams completely
      ctx.strokeStyle = color;
      ctx.lineWidth = 0.7;
      ctx.stroke();
    }
  }

  // Subtle directional elevation relief & hypsometric hillshade
  if (visibility.terrain && theme.land.hillshadeOpacity > 0 && scene.cells.length > 0) {
    const sea = scene.seaLevel;
    const elevRange = Math.max(0.15, 1 - sea);
    for (const cell of scene.cells) {
      if (!cell.isLand || cell.isLake || cell.polygon.length < 3) continue;
      const rel = Math.max(0, Math.min(1, (cell.elevation - sea) / elevRange));
      if (rel < 0.25) continue;

      ctx.beginPath();
      tracePolygonRing(ctx, cell.polygon);
      if (rel > 0.68) {
        // High ridges: cool alpine contrast
        ctx.fillStyle = theme.isDark
          ? 'rgba(148, 163, 184, 0.22)'
          : 'rgba(92, 68, 42, 0.16)';
        ctx.globalAlpha = theme.land.hillshadeOpacity * (rel - 0.5) * 1.4;
        ctx.fill();
      } else {
        // Mid uplands: warm sunlit tint
        ctx.fillStyle = theme.isDark
          ? 'rgba(56, 189, 248, 0.08)'
          : 'rgba(255, 248, 224, 0.24)';
        ctx.globalAlpha = theme.land.hillshadeOpacity * rel * 0.8;
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;
  }

  // Subtle inner shoreline ink vignette for crisp coastal depth
  ctx.save();
  traceLandmassPaths(ctx, scene.landmasses);
  ctx.strokeStyle = theme.land.coastlineStroke;
  ctx.globalAlpha = theme.isDark ? 0.24 : 0.14;
  ctx.lineWidth = 9;
  ctx.stroke();
  ctx.restore();

  // Procedural parchment paper texture overlay
  if (paperTile && theme.land.paperTextureOpacity > 0) {
    const pattern = ctx.createPattern(paperTile, 'repeat');
    if (pattern) {
      ctx.save();
      ctx.globalAlpha = theme.land.paperTextureOpacity;
      ctx.fillStyle = pattern;
      ctx.fillRect(0, 0, scene.width, scene.height);
      ctx.restore();
    }
  }

  ctx.restore();
}

function drawWaterFeatures(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  visibility: LayerVisibility,
): void {
  if (visibility.water) {
    // Inland lakes
    if (scene.lakes.length > 0) {
      ctx.save();
      ctx.beginPath();
      for (const lake of scene.lakes) {
        tracePolygonRing(ctx, lake.points);
      }
      ctx.fillStyle = theme.water.lakeFill;
      ctx.fill();
      ctx.strokeStyle = theme.water.lakeStroke;
      ctx.lineWidth = 1.25;
      ctx.stroke();
      ctx.restore();
    }

    // Flow-tapered rivers
    if (scene.rivers.length > 0) {
      drawRivers(ctx, scene.rivers, theme);
    }
  }

  // Smooth hand-drawn coastline outline
  if ((visibility.terrain || visibility.biomes || visibility.water) && scene.landmasses.length > 0) {
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    traceLandmassPaths(ctx, scene.landmasses);
    ctx.strokeStyle = theme.land.coastlineStroke;
    ctx.lineWidth = theme.land.coastlineWidth;
    ctx.stroke();
    ctx.restore();
  }
}

function drawRivers(
  ctx: CanvasRenderingContext2D,
  rivers: readonly RenderedRiver[],
  theme: ThemeTokens,
): void {
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = theme.water.riverStroke;

  for (const river of rivers) {
    const pts = river.points;
    if (pts.length < 2) continue;

    for (let i = 0; i < pts.length - 1; i += 1) {
      const w0 = river.widths[i] ?? 1.2;
      const w1 = river.widths[i + 1] ?? w0;
      ctx.lineWidth = Math.max(0.75, Math.min(7, (w0 + w1) * 0.5));
      ctx.beginPath();
      ctx.moveTo(pts[i][0], pts[i][1]);
      ctx.lineTo(pts[i + 1][0], pts[i + 1][1]);
      ctx.stroke();
    }
  }

  ctx.restore();
}

function drawRealmsLayer(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
): void {
  if (!scene.realms.length) return;

  ctx.save();
  // Clip realm watercolor fills strictly to landmasses
  if (scene.landmasses.length > 0) {
    traceLandmassPaths(ctx, scene.landmasses);
    ctx.clip();
  }

  for (const realm of scene.realms) {
    if (!realm.polygons.length) continue;

    ctx.save();
    ctx.beginPath();
    for (const poly of realm.polygons) {
      for (const ring of poly) {
        tracePolygonRing(ctx, ring);
      }
    }

    // Soft heraldic fill
    ctx.fillStyle = realm.color;
    ctx.globalAlpha = theme.realms.fillOpacity;
    ctx.fill('evenodd');

    // Antique inner-edge watercolor fringe (clipped inside each realm polygon)
    ctx.clip('evenodd');
    ctx.strokeStyle = realm.borderColor || realm.color;
    ctx.globalAlpha = Math.min(0.42, theme.realms.fillOpacity * 1.45);
    ctx.lineWidth = 9;
    ctx.stroke();
    ctx.restore();
  }

  ctx.restore();

  // Crisp political borders (drawn unclipped or neatly aligned)
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  if (theme.realms.borderDash.length > 0) {
    ctx.setLineDash(theme.realms.borderDash);
  }

  for (const realm of scene.realms) {
    const stroke = realm.borderColor || realm.color;
    ctx.strokeStyle = stroke;
    ctx.lineWidth = theme.realms.borderWidth;
    ctx.globalAlpha = theme.isDark ? 0.92 : 0.86;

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

function drawRealmHighlights(
  ctx: CanvasRenderingContext2D,
  realms: readonly RenderedRealm[],
  theme: ThemeTokens,
  selectedEntityId?: string | null,
  highlightedEntityIds?: ReadonlySet<string>,
  highlightColors?: ReadonlyMap<string, string>,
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
    ctx.lineWidth = theme.realms.borderWidth + 6;
    ctx.stroke();

    ctx.globalAlpha = 0.92;
    ctx.lineWidth = theme.realms.borderWidth + 1.5;
    ctx.stroke();
    ctx.restore();
  }
}

export function resolveLabelColor(
  label: PositionedLabel,
  theme: ThemeTokens,
): string {
  // Engine-generated realm label colors are darkened for light parchment/atlas maps;
  // on dark themes always use the crisp luminous theme realm color paired with dark halo.
  if (theme.isDark && label.style === 'realm') {
    return theme.typography.realmColor;
  }
  if (label.color) return label.color;
  switch (label.style) {
    case 'realm':
      return theme.typography.realmColor;
    case 'region':
      return theme.typography.regionColor;
    case 'water':
      return theme.typography.waterColor;
    default:
      return theme.typography.settlementColor;
  }
}

export function resolveLabelFontFamily(
  label: PositionedLabel,
  theme: ThemeTokens,
): string {
  if (
    label.style === 'realm' ||
    label.style === 'region' ||
    label.style === 'water'
  ) {
    return theme.id === 'modern-atlas'
      ? theme.typography.sansFamily
      : theme.typography.serifFamily;
  }
  if (theme.id === 'parchment-fantasy') {
    return theme.typography.serifFamily;
  }
  return theme.typography.sansFamily;
}

function drawLabelsOnCanvas(
  ctx: CanvasRenderingContext2D,
  labels: readonly PositionedLabel[],
  theme: ThemeTokens,
  viewportScale: number,
): void {
  const safeScale = Math.max(0.25, viewportScale);

  ctx.save();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';

  for (const label of labels) {
    const worldFontSize = label.computedFontSize / safeScale;
    const weight =
      label.style === 'realm' || label.style === 'capital'
        ? '700'
        : label.style === 'city'
          ? '600'
          : '500';
    const italic = label.italic || label.style === 'water' ? 'italic ' : '';
    const family = resolveLabelFontFamily(label, theme);
    const text = label.uppercase ? label.text.toUpperCase() : label.text;
    const spacing = getLabelLetterSpacing(label) / safeScale;

    ctx.font = `${italic}${weight} ${worldFontSize}px ${family}`;
    const [x, y] = label.anchorPosition;

    const drawTextWithTracking = (mode: 'stroke' | 'fill'): void => {
      if (spacing <= 0.15 || text.length <= 1) {
        if (mode === 'stroke') ctx.strokeText(text, x, y);
        else ctx.fillText(text, x, y);
        return;
      }

      // Manual tracking for crisp spaced cartographic realm titles
      const chars = Array.from(text);
      const widths = chars.map((c) => ctx.measureText(c).width);
      const totalW =
        widths.reduce((acc, w) => acc + w, 0) + spacing * (chars.length - 1);
      let cursor = x - totalW * 0.5;
      ctx.textAlign = 'left';
      for (let i = 0; i < chars.length; i += 1) {
        if (mode === 'stroke') ctx.strokeText(chars[i], cursor, y);
        else ctx.fillText(chars[i], cursor, y);
        cursor += widths[i] + spacing;
      }
      ctx.textAlign = 'center';
    };

    ctx.globalAlpha = label.style === 'realm' ? 0.88 : 0.96;
    ctx.strokeStyle = theme.typography.haloColor;
    ctx.lineWidth = (theme.typography.haloWidth / safeScale) * (label.style === 'realm' ? 1.15 : 1);
    drawTextWithTracking('stroke');

    ctx.fillStyle = resolveLabelColor(label, theme);
    drawTextWithTracking('fill');
  }

  ctx.restore();
}

/**
 * Renders the static base map layers directly into a target 2D context in logical map coordinates.
 */
export function renderBaseLayersToContext(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  visibility: LayerVisibility,
  background: 'theme' | 'transparent' | string = 'theme',
  paperTile: HTMLCanvasElement | null = null,
): void {
  drawOceanBackground(ctx, scene, theme, background);

  if (visibility.grid) {
    drawCoordinateGrid(ctx, scene, theme, false);
  } else if (theme.id === 'dark-tactical' && background === 'theme') {
    // Subtle signature tactical bathymetric grid even when explicit grid layer is off
    drawCoordinateGrid(ctx, scene, theme, true);
  }

  if (visibility.water || visibility.terrain) {
    drawCoastalShelfAndRipples(ctx, scene, theme);
  }

  drawLandAndBiomes(ctx, scene, theme, visibility, paperTile);
  drawWaterFeatures(ctx, scene, theme, visibility);

  if (visibility.realms) {
    drawRealmsLayer(ctx, scene, theme);
  }

  if (visibility.terrain && scene.featureSymbols.length > 0) {
    drawFeatureSymbols(ctx, scene.featureSymbols, theme);
  }
}

/**
 * Stateful Canvas 2D Map Renderer with offscreen base-layer caching and high-DPR support.
 */
export class MapCanvasRenderer {
  private baseCacheCanvas: HTMLCanvasElement | null = null;
  private baseCacheKey = '';
  private paperTiles = new Map<string, HTMLCanvasElement | null>();

  private getPaperTile(theme: ThemeTokens): HTMLCanvasElement | null {
    if (!this.paperTiles.has(theme.id)) {
      this.paperTiles.set(theme.id, createProceduralPaperCanvas(theme));
    }
    return this.paperTiles.get(theme.id) ?? null;
  }

  private ensureBaseCache(
    scene: RenderScene,
    theme: ThemeTokens,
    visibility: LayerVisibility,
    dpr: number,
    background: 'theme' | 'transparent' | string,
  ): HTMLCanvasElement | null {
    if (typeof document === 'undefined') return null;

    const maxScaleX = MAX_CACHE_DIMENSION / Math.max(1, scene.width);
    const maxScaleY = MAX_CACHE_DIMENSION / Math.max(1, scene.height);
    const cacheScale = Math.max(
      1,
      Math.min(2.2, Math.max(dpr, 1.5), maxScaleX, maxScaleY),
    );
    const cacheBucket = Math.round(cacheScale * 4) / 4;

    const mask = computeBaseLayerMask(visibility);
    const key = `${scene.revision}|${theme.id}|${mask}|${cacheBucket}|${scene.width}x${scene.height}|${background}`;

    if (this.baseCacheCanvas && this.baseCacheKey === key) {
      return this.baseCacheCanvas;
    }

    const canvas = this.baseCacheCanvas ?? document.createElement('canvas');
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

    renderBaseLayersToContext(
      ctx,
      scene,
      theme,
      visibility,
      background,
      this.getPaperTile(theme),
    );

    this.baseCacheCanvas = canvas;
    this.baseCacheKey = key;
    return canvas;
  }

  /** Clears cached offscreen canvases (call on unmount if desired). */
  public dispose(): void {
    this.baseCacheCanvas = null;
    this.baseCacheKey = '';
    this.paperTiles.clear();
  }

  /**
   * Renders a full frame onto the visible HTMLCanvasElement with crisp high-DPR scaling.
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

    const visibility = mergeVisibility(options.visibility);
    const background = options.background ?? 'theme';

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, vw, vh);

    // Fill outer backdrop seamlessly so panning past scene edge never reveals blank white
    if (background === 'theme') {
      ctx.fillStyle = theme.ocean.deep;
      ctx.fillRect(0, 0, vw, vh);
    } else if (background !== 'transparent') {
      ctx.fillStyle = background;
      ctx.fillRect(0, 0, vw, vh);
    }

    const cachedBase = this.ensureBaseCache(
      scene,
      theme,
      visibility,
      dpr,
      background,
    );

    ctx.save();
    ctx.translate(options.viewport.tx, options.viewport.ty);
    ctx.scale(options.viewport.scale, options.viewport.scale);

    // Extend world-aligned ocean grid seamlessly past scene bounds when zoomed out
    if (
      background === 'theme' &&
      (visibility.grid || theme.id === 'dark-tactical')
    ) {
      drawExtendedCoordinateGrid(
        ctx,
        scene,
        theme,
        options.viewport,
        !visibility.grid,
      );
    }

    if (cachedBase) {
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(cachedBase, 0, 0, scene.width, scene.height);
    } else {
      renderBaseLayersToContext(
        ctx,
        scene,
        theme,
        visibility,
        background,
        this.getPaperTile(theme),
      );
    }

    // Dynamic highlight glow for selected/highlighted realms
    if (visibility.realms) {
      drawRealmHighlights(
        ctx,
        scene.realms,
        theme,
        options.selectedEntityId,
        options.highlightedEntityIds,
        options.highlightColors,
      );
    }

    // Crisp live vector routes (railways, roads, sea lanes, construction/disrupted states)
    if (visibility.routes && scene.routes.length > 0) {
      drawRoutes(ctx, scene.routes, theme, {
        selectedEntityId: options.selectedEntityId,
        highlightedEntityIds: options.highlightedEntityIds,
        highlightColors: options.highlightColors,
        viewportScale: options.viewport.scale,
      });
    }

    // Optional canvas-side rendering of interactive layers (used for PNG export / pure canvas mode)
    if (options.renderInteractiveOnCanvas) {
      const scaleComp = Math.max(
        0.55,
        Math.min(1.25, 1 / Math.pow(Math.max(0.25, options.viewport.scale), 0.35)),
      );

      if (visibility.settlements) {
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
        const positioned = layoutVisibleLabels(
          scene.labels,
          options.viewport.scale,
          160,
          { visibleWorldBounds: visibleBounds },
        );
        drawLabelsOnCanvas(ctx, positioned, theme, options.viewport.scale);
      }
    }

    ctx.restore();

    // Screen-anchored cartographic decorations (vignette, scale bar, compass rose)
    if (visibility.decorations && options.drawScreenDecorations !== false) {
      drawMapFrameAndVignette(ctx, vw, vh, theme, {
        vignette: true,
        frame: options.showFrame ?? false,
      });

      const safeLeft = Math.max(0, options.safeInsets?.left ?? 0);
      const safeRight = Math.max(0, options.safeInsets?.right ?? 0);
      const safeBottom = Math.max(0, options.safeInsets?.bottom ?? 0);

      const scaleCfg = options.scaleConfig ?? DEFAULT_SCALE_CONFIG;
      const availWidth = Math.max(160, vw - safeLeft - safeRight);
      const metrics = computeScaleBarMetrics(
        options.viewport.scale,
        scaleCfg.unitsPerLogicalUnit,
        scaleCfg.units,
        Math.min(148, availWidth * 0.24),
      );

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
        // Keep bottom-right clear for UI zoom capsule; pair compass + scale bar neatly at bottom-left
        // Offset by safeInsets so desktop sidebars and mobile bottom controls never occlude them.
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

  ctx.save();
  ctx.translate(options.viewport.tx, options.viewport.ty);
  ctx.scale(options.viewport.scale, options.viewport.scale);

  renderBaseLayersToContext(ctx, scene, theme, visibility, background, paperTile);

  if (visibility.realms) {
    drawRealmHighlights(
      ctx,
      scene.realms,
      theme,
      options.selectedEntityId,
      options.highlightedEntityIds,
      options.highlightColors,
    );
  }

  if (visibility.routes && scene.routes.length > 0) {
    drawRoutes(ctx, scene.routes, theme, {
      selectedEntityId: options.selectedEntityId,
      highlightedEntityIds: options.highlightedEntityIds,
      highlightColors: options.highlightColors,
      viewportScale: options.viewport.scale,
    });
  }

  if (options.renderInteractiveOnCanvas) {
    const scaleComp = Math.max(
      0.55,
      Math.min(1.25, 1 / Math.pow(Math.max(0.25, options.viewport.scale), 0.35)),
    );

    if (visibility.settlements) {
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
      const positioned = layoutVisibleLabels(
        scene.labels,
        options.viewport.scale,
        220,
        {
          visibleWorldBounds: visibleBounds,
          disableZoomFiltering: true,
        },
      );
      drawLabelsOnCanvas(ctx, positioned, theme, options.viewport.scale);
    }
  }

  ctx.restore();
}
