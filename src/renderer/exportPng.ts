import { aerialSites } from './world/sky';
/**
 * World Map Studio — High-Resolution Offscreen PNG Exporter
 *
 * Pure TypeScript, zero React dependencies.
 * Renders a crisp offscreen canvas at 1x–4x scale (with memory-safe clamping),
 * supporting full-map or viewport cropping, custom/transparent backgrounds,
 * optional cartographic title plaque, legend, compass rose, scale bar, and frame,
 * while strictly omitting UI editor handles or selection chrome.
 */

import {
  createDefaultLayerVisibility,
  type ExportPngOptions,
  type LayerVisibility,
  type MapDocumentV1,
  type RenderScene,
  type ThemeTokens,
  type TransientOverlayPin,
  type ViewportTransform,
  type ZLayer,
  type ZLayerKind,
} from '../schema';
import { getThemeTokens } from '../themes';
import { hasRenderableBackdrop, type CanvasBackdropSource } from './backdropRenderer';
import { renderSceneToContext, type CanvasOnionSkinOptions } from './canvasRenderer';
import { getStreetLayoutPalette } from './drawStreetLayout';
import {
  drawCompassRose,
  drawExportLegend,
  drawExportTitleCartouche,
  drawMapFrameAndVignette,
  drawScaleBar,
} from './drawSymbols';
import { computeScaleBarMetrics } from './viewport';

export interface ExportPngResult {
  blob: Blob;
  buffer: ArrayBuffer;
  width: number;
  height: number;
  warnings: string[];
}

const MAX_EXPORT_EDGE = 8192;
const MAX_EXPORT_PIXELS = 33_554_432; // ~33.5 MP (~134 MB RGBA ceiling)

export function clampExportDimensions(
  baseWidth: number,
  baseHeight: number,
  requestedScale: number,
): { width: number; height: number; effectiveScale: number; warnings: string[] } {
  const warnings: string[] = [];
  const safeBaseW = Math.max(1, Math.round(baseWidth));
  const safeBaseH = Math.max(1, Math.round(baseHeight));
  let scale = Math.max(1, Math.min(4, requestedScale));

  let targetW = Math.round(safeBaseW * scale);
  let targetH = Math.round(safeBaseH * scale);

  if (targetW > MAX_EXPORT_EDGE || targetH > MAX_EXPORT_EDGE) {
    const edgeRatio = Math.min(
      MAX_EXPORT_EDGE / targetW,
      MAX_EXPORT_EDGE / targetH,
    );
    scale *= edgeRatio;
    targetW = Math.max(1, Math.floor(safeBaseW * scale));
    targetH = Math.max(1, Math.floor(safeBaseH * scale));
    warnings.push(
      `Export dimensions exceeded ${MAX_EXPORT_EDGE}px safety limit; clamped to ${targetW}x${targetH}.`,
    );
  }

  if (targetW * targetH > MAX_EXPORT_PIXELS) {
    const areaRatio = Math.sqrt(MAX_EXPORT_PIXELS / (targetW * targetH));
    scale *= areaRatio;
    targetW = Math.max(1, Math.floor(safeBaseW * scale));
    targetH = Math.max(1, Math.floor(safeBaseH * scale));
    warnings.push(
      `Export pixel count exceeded memory safety budget; clamped to ${targetW}x${targetH}.`,
    );
  }

  return { width: targetW, height: targetH, effectiveScale: scale, warnings };
}

function createExportCanvas(
  width: number,
  height: number,
): {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
} {
  if (typeof document === 'undefined') {
    throw new Error(
      'PNG export requires a browser Canvas 2D environment (document is unavailable).',
    );
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Failed to acquire 2D rendering context for PNG export.');
  }
  return { canvas, ctx };
}

function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error('Canvas PNG encoding returned an empty Blob.'));
        return;
      }
      resolve(blob);
    }, 'image/png');
  });
}

export interface ExportPngExtras {
  backdropSource?: CanvasBackdropSource | null;
  activeZLayerKind?: ZLayerKind;
  activeZLayer?: ZLayer | null;
  onionSkin?: CanvasOnionSkinOptions | null;
}

/**
 * Exports a clean, publication-ready high-resolution PNG offscreen without
 * any editor selection boxes or UI controls.
 */
export async function exportToPng(
  scene: RenderScene,
  doc: MapDocumentV1,
  theme: ThemeTokens,
  options: ExportPngOptions = {},
  overlays: readonly TransientOverlayPin[] = [],
  extras: ExportPngExtras = {},
): Promise<ExportPngResult> {
  const activeTheme =
    options.themeId && options.themeId !== theme.id
      ? getThemeTokens(options.themeId)
      : theme;

  const visibility: LayerVisibility = {
    ...createDefaultLayerVisibility(),
    ...doc.view.layerVisibility,
    ...(options.layers ?? {}),
  };

  const area = options.area ?? 'full';
  const requestedScale = options.scale ?? 2;
  const background = options.background ?? 'theme';

  const sourceViewport: ViewportTransform =
    area === 'viewport' && options.viewport
      ? options.viewport
      : {
          tx: 0,
          ty: 0,
          scale: 1,
          viewportWidth: scene.width,
          viewportHeight: scene.height,
        };

  const baseW =
    area === 'viewport' && options.viewport
      ? options.viewport.viewportWidth
      : scene.width;
  const baseH =
    area === 'viewport' && options.viewport
      ? options.viewport.viewportHeight
      : scene.height;

  const { width, height, effectiveScale, warnings } = clampExportDimensions(
    baseW,
    baseH,
    requestedScale,
  );

  const { canvas, ctx } = createExportCanvas(width, height);

  // Fill outer backdrop cleanly (if viewport extends past logical bounds)
  ctx.setTransform(effectiveScale, 0, 0, effectiveScale, 0, 0);
  const isBackdropTracing =
    activeTheme.id === 'tracing-overlay' && hasRenderableBackdrop(extras.backdropSource);
  if (background === 'theme') {
    ctx.fillStyle =
      extras.activeZLayerKind === 'bathymetry'
        ? '#071130'
        : extras.activeZLayerKind === 'subterranean'
          ? '#141219'
          : isBackdropTracing
            ? activeTheme.ui.surface
            : scene.streetLayout
              ? getStreetLayoutPalette(activeTheme, scene.streetLayout).ground
              : activeTheme.ocean.deep;
    ctx.fillRect(0, 0, baseW, baseH);
  } else if (background !== 'transparent') {
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, baseW, baseH);
  }

  const streetLayoutLodZoom =
    typeof options.lodZoom === 'number' &&
    Number.isFinite(options.lodZoom) &&
    options.lodZoom > 0
      ? options.lodZoom
      : sourceViewport.scale * Math.max(1, effectiveScale);

  // Render full map geometry + settlements + collision-avoided labels + optional dynamic pins
  renderSceneToContext(ctx, scene, activeTheme, {
    visibility,
    viewport: sourceViewport,
    overlays: options.includeOverlays ? overlays : [],
    scaleConfig: doc.coordinateSystem.scale,
      skySites: aerialSites(doc),
    background,
    devicePixelRatio: effectiveScale,
    streetLayoutLodZoom,
    renderInteractiveOnCanvas: true,
    drawScreenDecorations: false,
    backdropSource: extras.backdropSource ?? null,
    activeZLayerKind: extras.activeZLayerKind,
    activeZLayer: extras.activeZLayer ?? null,
    onionSkin: extras.onionSkin ?? null,
    // Strictly omit editor selection / hover chrome from exported PNGs
    selectedEntityId: null,
    highlightedEntityIds: undefined,
  });

  // Cartographic export decorations (vignette, frame, compass, scale bar, optional title & legend)
  const dec = options.decorations ?? {};
  const showDecorations = visibility.decorations;
  const showFrame = dec.frame ?? showDecorations;
  const showCompass = dec.compass ?? showDecorations;
  const showScaleBar = dec.scaleBar ?? showDecorations;
  const showTitle = dec.title ?? false;
  const showLegend = dec.legend ?? false;

  if (showDecorations || showFrame) {
    drawMapFrameAndVignette(ctx, baseW, baseH, activeTheme, {
      vignette: background !== 'transparent' && showDecorations,
      frame: showFrame,
    });
  }

  if (showTitle) {
    const subtitle = doc.meta.description?.trim() || undefined;
    drawExportTitleCartouche(ctx, doc.meta.title, subtitle, baseW, activeTheme);
  }

  if (showScaleBar) {
    const metrics = computeScaleBarMetrics(
      sourceViewport.scale,
      doc.coordinateSystem.scale.unitsPerLogicalUnit,
      doc.coordinateSystem.scale.units,
      Math.min(170, baseW * 0.2),
    );
    drawScaleBar(ctx, 36, baseH - 38, metrics, activeTheme);
  }

  if (showCompass) {
    const compassR = Math.max(24, Math.min(38, Math.min(baseW, baseH) * 0.04));
    drawCompassRose(
      ctx,
      baseW - compassR - 36,
      baseH - compassR - 34,
      compassR,
      activeTheme,
    );
  }

  if (showLegend) {
    drawExportLegend(
      ctx,
      30,
      showTitle ? 98 : 30,
      activeTheme,
      visibility.realms ? scene.realms : [],
    );
  }

  const blob = await canvasToPngBlob(canvas);
  const buffer = await blob.arrayBuffer();

  return {
    blob,
    buffer,
    width,
    height,
    warnings,
  };
}
