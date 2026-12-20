/**
 * World Map Studio — Framework-Free 60 FPS Four-Layer Incremental Canvas Renderer
 * (`src/runtime/runtimeRenderer.ts`)
 *
 * 100% pure TypeScript, zero React / DOM-framework dependencies.
 *
 * Architecture:
 *   Layer 0 · Static Base Map Offscreen Cache
 *             Built ONCE per `(baseMap, theme, baseMask, cacheScale)`.
 *             High-frequency `setTimeCursor(tick)` NEVER rebuilds Layer 0 — it blits the
 *             offscreen canvas via a single `drawImage` and paints only temporal layers:
 *   Layer 2 · Territorial Control (`sovereign`, `occupied`, `contested`, `vassal`, `influence`, `dissolved`)
 *   Layer 1 · Terrain Mutations (all 11 `op`s with smooth `intensity`)
 *   Layer 3 · Routes & Infrastructure (all 8 `kind`s & 6 `status`es, exact `builtPolyline`/`plannedPolyline`)
 *   Layer 4 · Places, Activity Pins (`event`/`battle`/`catastrophe`/`person`/`rumor`/`portal_event`),
 *             erosion hints, highlight halos, labels, and screen-space decorations.
 *
 * All identifiers are treated strictly as opaque strings.
 */

import {
  extractOrSynthesizeRegionPolygons,
  isWmsBaseMapGeometry,
  type BaseMapDocument,
  type BaseMapPlace,
  type BaseMapRegionGeometry,
  type BridgeRouteKind,
  type EvaluatedWorldState,
  type MapActivityPinKind,
  type MapBindingTable,
  type ResolvedActivityPin,
  type ResolvedRoute,
  type ResolvedTerrainMutation,
  type ResolvedTerritoryControl,
  type TerrainMutationOp,
  type WorldMapLayerMask,
} from '../bridge';
import { buildRenderScene } from '../engine/generator';
import {
  closeRing,
  dist,
  distanceToPolyline,
  pointInPolygon,
  pointInPolygonWithHoles,
} from '../engine/geometry';
import {
  computeScaleBarMetrics,
  drawCompassRose,
  drawMapFrameAndVignette,
  drawScaleBar,
  getVisibleWorldBounds,
  offsetPolyline,
  renderBaseLayersToContext,
  sampleRouteAlongArc,
  smoothRoutePolyline,
  type CanvasSafeInsets,
} from '../renderer';
import type {
  LayerVisibility,
  RenderScene,
  ThemeTokens,
  Vec2,
  ViewportTransform,
} from '../schema';
import { DARK_TACTICAL_THEME, PARCHMENT_FANTASY_THEME } from '../themes';

/* -------------------------------------------------------------------------- */
/* 1. Public Types                                                            */
/* -------------------------------------------------------------------------- */

export type RuntimeThemeMode = 'dark' | 'light';

export interface RuntimePlacePoint {
  placeId: string;
  name: string;
  coord: [number, number];
  regionId?: string;
  kind?: string;
  fromBinding: boolean;
}

export type RuntimeHitResult =
  | { kind: 'pin'; pin: ResolvedActivityPin; coord: [number, number] }
  | { kind: 'place'; place: RuntimePlacePoint; coord: [number, number] }
  | { kind: 'route'; route: ResolvedRoute; coord: [number, number] }
  | {
      kind: 'region';
      regionId: string;
      regionName: string;
      territory?: ResolvedTerritoryControl;
      coord: [number, number];
    };

export interface RuntimeRenderOptions {
  evaluated: EvaluatedWorldState;
  viewport: ViewportTransform;
  themeMode: RuntimeThemeMode;
  layerVisibility: WorldMapLayerMask;
  bindings?: MapBindingTable;
  highlightedEntityIds?: ReadonlySet<string>;
  hoveredHit?: RuntimeHitResult | null;
  selectedHit?: RuntimeHitResult | null;
  /** Timestamp (ms) for subtle highlight pulse animation (optional). */
  nowMs?: number;
  /** Transient focus highlight pulse (world point + expiresAtMs). */
  focusPulse?: { coord: [number, number]; expiresAtMs: number; startedAtMs: number } | null;
  /** Device pixel ratio override (defaults to window.devicePixelRatio || 1). */
  devicePixelRatio?: number;
  /** Screen-space UI chrome safe insets (keeps compass & scale bar clear of controls). */
  safeInsets?: CanvasSafeInsets;
  /** Draft waypoints while drawing a route proposal interactively. */
  draftRoutePoints?: readonly [number, number][];
}

export interface RuntimeRendererStats {
  baseCacheBuildCount: number;
  frameCount: number;
  lastBaseCacheKey: string;
}

/* -------------------------------------------------------------------------- */
/* 2. Internal Geometry & Color Helpers                                       */
/* -------------------------------------------------------------------------- */

const MAX_CACHE_DIMENSION = 2880;

interface CachedWorldGeometry {
  baseMap: BaseMapDocument;
  renderScene: RenderScene | null;
  regionPolygons: Record<string, BaseMapRegionGeometry>;
  regionBBoxes: Map<string, [number, number, number, number]>;
}

export function resolveRuntimeThemeTokens(themeMode: RuntimeThemeMode): ThemeTokens {
  return themeMode === 'dark' ? DARK_TACTICAL_THEME : PARCHMENT_FANTASY_THEME;
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function traceRing(ctx: CanvasRenderingContext2D, ring: readonly Vec2[]): void {
  if (ring.length < 3) return;
  ctx.moveTo(ring[0][0], ring[0][1]);
  for (let i = 1; i < ring.length; i += 1) {
    ctx.lineTo(ring[i][0], ring[i][1]);
  }
  ctx.closePath();
}

function traceMultiPolygon(
  ctx: CanvasRenderingContext2D,
  polygons: readonly [number, number][][][],
): void {
  ctx.beginPath();
  for (let p = 0; p < polygons.length; p += 1) {
    const poly = polygons[p];
    for (let r = 0; r < poly.length; r += 1) {
      traceRing(ctx, poly[r]);
    }
  }
}

function tracePolyline(ctx: CanvasRenderingContext2D, points: readonly [number, number][]): void {
  if (points.length < 2) return;
  ctx.beginPath();
  ctx.moveTo(points[0][0], points[0][1]);
  for (let i = 1; i < points.length; i += 1) {
    ctx.lineTo(points[i][0], points[i][1]);
  }
}

function computeMultiPolygonBBox(
  polygons: readonly [number, number][][][],
): [number, number, number, number] | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let p = 0; p < polygons.length; p += 1) {
    const poly = polygons[p];
    for (let r = 0; r < poly.length; r += 1) {
      const ring = poly[r];
      for (let i = 0; i < ring.length; i += 1) {
        const x = ring[i][0];
        const y = ring[i][1];
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (!Number.isFinite(minX)) return null;
  return [minX, minY, maxX, maxY];
}

function createProceduralGrainTile(isDark: boolean): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  const size = 96;
  const tile = document.createElement('canvas');
  tile.width = size;
  tile.height = size;
  const tctx = tile.getContext('2d');
  if (!tctx) return null;

  let state = isDark ? 987654321 : 123456789;
  const nextRand = (): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };

  for (let y = 0; y < size; y += 2) {
    for (let x = 0; x < size; x += 2) {
      const r = nextRand();
      if (r > 0.64) {
        tctx.fillStyle = isDark ? 'rgba(255,255,255,0.05)' : 'rgba(110,82,48,0.08)';
        tctx.fillRect(x, y, 2, 2);
      } else if (r < 0.22) {
        tctx.fillStyle = isDark ? 'rgba(0,0,0,0.08)' : 'rgba(255,250,238,0.1)';
        tctx.fillRect(x, y, 2, 2);
      }
    }
  }
  return tile;
}

function drawHatchLinesInBBox(
  ctx: CanvasRenderingContext2D,
  bbox: readonly [number, number, number, number],
  spacing: number,
  angleRad: number,
  strokeStyle: string,
  lineWidth: number,
  alpha: number,
  phaseOffset = 0,
): void {
  const [minX, minY, maxX, maxY] = bbox;
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const diag = Math.hypot(maxX - minX, maxY - minY) * 0.6 + spacing * 2;
  const step = Math.max(3.5, spacing);

  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(angleRad);
  ctx.strokeStyle = strokeStyle;
  ctx.lineWidth = lineWidth;
  ctx.globalAlpha = alpha;
  ctx.beginPath();
  for (let x = -diag + phaseOffset; x <= diag; x += step) {
    ctx.moveTo(x, -diag);
    ctx.lineTo(x, diag);
  }
  ctx.stroke();
  ctx.restore();
}

function deterministicHash(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/* -------------------------------------------------------------------------- */
/* 3. Layer 0 External Base Map Fallback Painter (geometry: null / unknown)   */
/* -------------------------------------------------------------------------- */

function renderSyntheticBaseMapToContext(
  ctx: CanvasRenderingContext2D,
  baseMap: BaseMapDocument,
  regionPolygons: Record<string, BaseMapRegionGeometry>,
  theme: ThemeTokens,
  mask: WorldMapLayerMask,
  grainTile: HTMLCanvasElement | null,
): void {
  const { width, height } = baseMap.bounds;

  // 1. Ocean backdrop gradient
  ctx.fillStyle = theme.ocean.deep;
  ctx.fillRect(0, 0, width, height);

  ctx.save();
  const cx = width * 0.5;
  const cy = height * 0.5;
  const rx = Math.max(1, width * 0.54);
  const ry = Math.max(1, height * 0.54);
  ctx.translate(cx, cy);
  ctx.scale(rx, ry);
  const grad = ctx.createRadialGradient(0, 0, 0.08, 0, 0, 0.96);
  grad.addColorStop(0, theme.ocean.shallow);
  grad.addColorStop(0.55, theme.ocean.mid);
  grad.addColorStop(1, theme.ocean.deep);
  ctx.fillStyle = grad;
  ctx.fillRect(-1.1, -1.1, 2.2, 2.2);
  ctx.restore();

  // 2. Landmass & Region Polygons
  const isWaterRegion = (tags?: readonly string[]): boolean => {
    if (!tags) return false;
    return tags.some((t) => {
      const lower = t.toLowerCase();
      return lower === 'ocean' || lower === 'sea' || lower === 'water' || lower === 'void';
    });
  };

  if (mask.terrain) {
    const padX = Math.min(48, width * 0.035);
    const padY = Math.min(40, height * 0.04);

    // Build an organic continent frame inset from canvas bounds so coastal ripples shine
    const drawContinentSilhouette = (): void => {
      const steps = 64;
      const seed = deterministicHash(`${baseMap.mapId}::${baseMap.worldKey ?? 'main'}`);
      ctx.beginPath();
      for (let i = 0; i <= steps; i += 1) {
        const theta = (i / steps) * Math.PI * 2;
        const wobble =
          1 +
          0.038 * Math.sin(theta * 3 + (seed % 17)) +
          0.022 * Math.cos(theta * 5 + (seed % 29)) +
          0.014 * Math.sin(theta * 9 + (seed % 11));
        const px = cx + Math.cos(theta) * (width * 0.5 - padX) * wobble;
        const py = cy + Math.sin(theta) * (height * 0.5 - padY) * wobble;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
    };

    // Coastal ripple rings around continent
    ctx.save();
    drawContinentSilhouette();
    ctx.strokeStyle = theme.ocean.shallow;
    ctx.globalAlpha = theme.isDark ? 0.28 : 0.45;
    ctx.lineWidth = 24;
    ctx.stroke();
    ctx.strokeStyle = theme.ocean.coastRipple;
    ctx.globalAlpha = theme.isDark ? 0.25 : 0.3;
    ctx.lineWidth = 10;
    ctx.stroke();
    ctx.restore();

    // Fill landmass interior
    ctx.save();
    drawContinentSilhouette();
    ctx.fillStyle = theme.land.base;
    ctx.fill();
    ctx.clip();

    // Paint subtle biome-varied tint per region polygon
    const biomeSwatches = theme.isDark
      ? ['#1d2938', '#20303a', '#242f36', '#1e2c2f', '#27313f']
      : ['#efe3c8', '#e7dec1', '#e0d8bc', '#ebd8b4', '#d8d5ba'];

    for (let i = 0; i < baseMap.regions.length; i += 1) {
      const reg = baseMap.regions[i];
      const geom = regionPolygons[reg.regionId];
      if (!geom || geom.polygons.length === 0) continue;

      const water = isWaterRegion(reg.tags);
      const swatch = water
        ? theme.ocean.mid
        : biomeSwatches[deterministicHash(reg.regionId) % biomeSwatches.length];

      ctx.save();
      traceMultiPolygon(ctx, geom.polygons);
      ctx.fillStyle = swatch;
      ctx.globalAlpha = water ? 0.85 : 0.92;
      ctx.fill('evenodd');

      // Subtle topographic relief rings around each region center
      if (!water) {
        const [rcx, rcy] = geom.center;
        ctx.strokeStyle = theme.land.contourLine;
        ctx.lineWidth = 1;
        ctx.globalAlpha = theme.isDark ? 0.35 : 0.45;
        for (let ringIdx = 1; ringIdx <= 2; ringIdx += 1) {
          ctx.beginPath();
          ctx.ellipse(
            rcx,
            rcy,
            26 * ringIdx + (i % 3) * 8,
            18 * ringIdx + ((i + 1) % 3) * 6,
            (i % 5) * 0.4,
            0,
            Math.PI * 2,
          );
          ctx.stroke();
        }
      }

      // Delicate neutral region seam
      ctx.strokeStyle = theme.land.coastlineStroke;
      ctx.globalAlpha = theme.isDark ? 0.24 : 0.22;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();
    }

    // Subtle tactile paper grain overlay
    if (grainTile && theme.land.paperTextureOpacity > 0) {
      const pattern = ctx.createPattern(grainTile, 'repeat');
      if (pattern) {
        ctx.save();
        ctx.globalAlpha = theme.land.paperTextureOpacity;
        ctx.fillStyle = pattern;
        ctx.fillRect(0, 0, width, height);
        ctx.restore();
      }
    }

    ctx.restore();

    // Crisp coastline ink stroke
    ctx.save();
    drawContinentSilhouette();
    ctx.strokeStyle = theme.land.coastlineStroke;
    ctx.lineWidth = theme.land.coastlineWidth;
    ctx.stroke();
    ctx.restore();
  }

  // 3. Coordinate grid
  if (mask.grid || theme.isDark) {
    const step = Math.max(80, Math.round(width / 16));
    ctx.save();
    ctx.strokeStyle = theme.ocean.gridLine;
    ctx.globalAlpha = mask.grid ? 0.85 : 0.38;
    ctx.lineWidth = mask.grid ? 0.9 : 0.65;
    ctx.beginPath();
    for (let x = step; x < width; x += step) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, height);
    }
    for (let y = step; y < height; y += step) {
      ctx.moveTo(0, y);
      ctx.lineTo(width, y);
    }
    ctx.stroke();
    ctx.restore();
  }
}

/* -------------------------------------------------------------------------- */
/* 4. Layer 2: Territorial Control Painter                                    */
/* -------------------------------------------------------------------------- */

function drawTerritoriesLayer(
  ctx: CanvasRenderingContext2D,
  evaluated: EvaluatedWorldState,
  worldGeom: CachedWorldGeometry,
  theme: ThemeTokens,
  highlightedSet: ReadonlySet<string>,
  selectedRegionId: string | null,
  hoveredRegionId: string | null,
  scaleComp: number,
  pass: 'fills' | 'borders',
): void {
  if (evaluated.territories.length === 0) return;

  const factionColorMap = new Map<string, string>();
  for (let i = 0; i < evaluated.factions.length; i += 1) {
    const f = evaluated.factions[i];
    if (f.color) factionColorMap.set(f.orgId, f.color);
  }

  const clipToLand =
    pass === 'fills' &&
    worldGeom.renderScene !== null &&
    worldGeom.renderScene.landmasses.length > 0;

  ctx.save();
  if (clipToLand && worldGeom.renderScene) {
    ctx.beginPath();
    for (const lm of worldGeom.renderScene.landmasses) {
      traceRing(ctx, lm.points);
    }
    ctx.clip();
  }

  for (let i = 0; i < evaluated.territories.length; i += 1) {
    const terr = evaluated.territories[i];
    const geom = worldGeom.regionPolygons[terr.regionId];
    if (!geom || geom.polygons.length === 0) continue;
    if (terr.orgId === null && terr.controlKind !== 'contested') continue;

    const bbox = worldGeom.regionBBoxes.get(terr.regionId);
    const isDissolved = terr.dissolved;
    const baseColor = isDissolved
      ? theme.isDark
        ? '#64748b'
        : '#8b8378'
      : terr.color ?? theme.realms.palette[i % theme.realms.palette.length];
    const borderColor = isDissolved
      ? theme.isDark
        ? '#94a3b8'
        : '#736c63'
      : terr.borderColor ?? baseColor;

    const isHighlighted =
      (terr.orgId !== null && highlightedSet.has(terr.orgId)) ||
      highlightedSet.has(terr.regionId);
    const isSelected = selectedRegionId === terr.regionId;
    const isHovered = hoveredRegionId === terr.regionId;

    if (pass === 'fills') {
      ctx.save();
      traceMultiPolygon(ctx, geom.polygons);

      if (isDissolved) {
        ctx.fillStyle = baseColor;
        ctx.globalAlpha = 0.11;
        ctx.fill('evenodd');
        if (bbox) {
          ctx.clip('evenodd');
          drawHatchLinesInBBox(ctx, bbox, 14 * scaleComp, -Math.PI / 4, baseColor, 1 * scaleComp, 0.24);
        }
        ctx.restore();
        continue;
      }

      switch (terr.controlKind) {
        case 'sovereign': {
          ctx.fillStyle = baseColor;
          ctx.globalAlpha = theme.isDark ? 0.26 : 0.24;
          ctx.fill('evenodd');
          // Soft inner cartographic border fringe
          ctx.clip('evenodd');
          ctx.strokeStyle = borderColor;
          ctx.globalAlpha = theme.isDark ? 0.42 : 0.34;
          ctx.lineWidth = 8 * scaleComp;
          ctx.stroke();
          break;
        }
        case 'occupied': {
          ctx.fillStyle = baseColor;
          ctx.globalAlpha = theme.isDark ? 0.18 : 0.16;
          ctx.fill('evenodd');
          if (bbox) {
            ctx.clip('evenodd');
            drawHatchLinesInBBox(
              ctx,
              bbox,
              9.5 * scaleComp,
              Math.PI / 4,
              borderColor,
              1.6 * scaleComp,
              theme.isDark ? 0.56 : 0.48,
            );
          }
          break;
        }
        case 'contested': {
          const secondOrgId = terr.contestedByOrgIds[0];
          const secondColor =
            (secondOrgId ? factionColorMap.get(secondOrgId) : undefined) ??
            (theme.isDark ? '#f59e0b' : '#b91c1c');
          ctx.fillStyle = baseColor;
          ctx.globalAlpha = 0.14;
          ctx.fill('evenodd');
          if (bbox) {
            ctx.clip('evenodd');
            const stripeSpacing = 12 * scaleComp;
            drawHatchLinesInBBox(
              ctx,
              bbox,
              stripeSpacing,
              Math.PI / 4,
              baseColor,
              3.4 * scaleComp,
              theme.isDark ? 0.52 : 0.45,
              0,
            );
            drawHatchLinesInBBox(
              ctx,
              bbox,
              stripeSpacing,
              Math.PI / 4,
              secondColor,
              3.4 * scaleComp,
              theme.isDark ? 0.56 : 0.48,
              stripeSpacing * 0.5,
            );
          }
          break;
        }
        case 'vassal': {
          ctx.fillStyle = baseColor;
          ctx.globalAlpha = theme.isDark ? 0.16 : 0.15;
          ctx.fill('evenodd');
          ctx.clip('evenodd');
          // Inner dashed suzerain frame
          ctx.strokeStyle = borderColor;
          ctx.globalAlpha = theme.isDark ? 0.72 : 0.68;
          ctx.lineWidth = 2.6 * scaleComp;
          ctx.setLineDash([7 * scaleComp, 5 * scaleComp]);
          ctx.stroke();
          ctx.setLineDash([]);
          break;
        }
        case 'influence': {
          ctx.fillStyle = baseColor;
          ctx.globalAlpha = theme.isDark ? 0.1 : 0.09;
          ctx.fill('evenodd');
          break;
        }
      }

      ctx.restore();
    } else {
      // Pass === 'borders'
      ctx.save();
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      traceMultiPolygon(ctx, geom.polygons);

      if (isDissolved) {
        ctx.strokeStyle = borderColor;
        ctx.lineWidth = 1.4 * scaleComp;
        ctx.globalAlpha = 0.52;
        ctx.setLineDash([4 * scaleComp, 7 * scaleComp]);
        ctx.stroke();
        ctx.setLineDash([]);
      } else {
        switch (terr.controlKind) {
          case 'sovereign':
            ctx.strokeStyle = borderColor;
            ctx.lineWidth = 2.3 * scaleComp;
            ctx.globalAlpha = theme.isDark ? 0.92 : 0.86;
            ctx.stroke();
            break;
          case 'occupied':
            ctx.strokeStyle = borderColor;
            ctx.lineWidth = 2.1 * scaleComp;
            ctx.globalAlpha = 0.9;
            ctx.setLineDash([9 * scaleComp, 4 * scaleComp, 2 * scaleComp, 4 * scaleComp]);
            ctx.stroke();
            ctx.setLineDash([]);
            break;
          case 'contested':
            ctx.strokeStyle = theme.isDark ? '#fbbf24' : '#b91c1c';
            ctx.lineWidth = 2.3 * scaleComp;
            ctx.globalAlpha = 0.92;
            ctx.setLineDash([6 * scaleComp, 5 * scaleComp]);
            ctx.stroke();
            ctx.setLineDash([]);
            break;
          case 'vassal':
            ctx.strokeStyle = borderColor;
            ctx.lineWidth = 1.8 * scaleComp;
            ctx.globalAlpha = 0.8;
            ctx.stroke();
            break;
          case 'influence':
            ctx.strokeStyle = borderColor;
            ctx.lineWidth = 1.8 * scaleComp;
            ctx.globalAlpha = 0.68;
            ctx.setLineDash([2.5 * scaleComp, 6 * scaleComp]);
            ctx.stroke();
            ctx.setLineDash([]);
            break;
        }
      }

      // Highlighted faction / selected / hovered luminous territory rim
      if (isHighlighted || isSelected || isHovered) {
        const glowColor = isSelected
          ? theme.overlays.selectionRing
          : isHighlighted
            ? theme.isDark
              ? '#38bdf8'
              : '#d97706'
            : theme.overlays.hoverRing;
        ctx.strokeStyle = glowColor;
        ctx.globalAlpha = isHighlighted || isSelected ? 0.36 : 0.24;
        ctx.lineWidth = 7.5 * scaleComp;
        ctx.stroke();

        ctx.globalAlpha = isHighlighted || isSelected ? 0.95 : 0.72;
        ctx.lineWidth = 2.4 * scaleComp;
        ctx.stroke();
      }

      ctx.restore();
    }
  }

  ctx.restore();
}

/* -------------------------------------------------------------------------- */
/* 5. Layer 1: All 11 Terrain Mutation Visual Effects                         */
/* -------------------------------------------------------------------------- */

function collectMutationPolygons(
  mut: ResolvedTerrainMutation,
  worldGeom: CachedWorldGeometry,
): [number, number][][][] {
  if (mut.target.polygon && mut.target.polygon.length >= 3) {
    return [[closeRing(mut.target.polygon).map((pt) => [pt[0], pt[1]] as [number, number])]];
  }
  const collected: [number, number][][][] = [];
  for (let i = 0; i < mut.target.regionIds.length; i += 1) {
    const geom = worldGeom.regionPolygons[mut.target.regionIds[i]];
    if (geom && geom.polygons.length > 0) {
      for (const poly of geom.polygons) {
        collected.push(poly);
      }
    }
  }
  return collected;
}

function drawTerrainMutationOp(
  ctx: CanvasRenderingContext2D,
  mut: ResolvedTerrainMutation,
  worldGeom: CachedWorldGeometry,
  theme: ThemeTokens,
  scaleComp: number,
): void {
  const intensity = clamp(mut.intensity, 0.15, 1);
  const polys = collectMutationPolygons(mut, worldGeom);
  const center = mut.target.center ?? mut.resolvedCenter;
  const radius = Math.max(18, mut.target.radius ?? 56);
  const seed = deterministicHash(mut.id);

  if (polys.length === 0 && !center) return;

  // Build clipping region (either explicit polygons or radial footprint)
  const traceFootprint = (): void => {
    if (polys.length > 0) {
      traceMultiPolygon(ctx, polys);
    } else if (center) {
      ctx.beginPath();
      ctx.arc(center[0], center[1], radius, 0, Math.PI * 2);
    }
  };

  const bbox: [number, number, number, number] =
    polys.length > 0
      ? computeMultiPolygonBBox(polys) ?? [0, 0, 100, 100]
      : [center![0] - radius, center![1] - radius, center![0] + radius, center![1] + radius];
  const [cx, cy] = center ?? [(bbox[0] + bbox[2]) * 0.5, (bbox[1] + bbox[3]) * 0.5];
  const effRadius =
    mut.target.radius ?? Math.max(24, Math.min(bbox[2] - bbox[0], bbox[3] - bbox[1]) * 0.45);

  const op: TerrainMutationOp = mut.op;
  ctx.save();

  switch (op) {
    case 'crater': {
      // Charred deep crater depression + shockwave rings + radial ejecta
      const grad = ctx.createRadialGradient(cx, cy, effRadius * 0.08, cx, cy, effRadius * 1.05);
      grad.addColorStop(0, `rgba(18, 12, 10, ${0.82 * intensity})`);
      grad.addColorStop(0.52, `rgba(74, 34, 22, ${0.65 * intensity})`);
      grad.addColorStop(0.84, `rgba(168, 84, 42, ${0.42 * intensity})`);
      grad.addColorStop(1, 'rgba(168, 84, 42, 0)');
      traceFootprint();
      ctx.fillStyle = grad;
      ctx.fill('evenodd');

      // Concentric shockwave impact rings
      ctx.strokeStyle = theme.isDark ? '#fb923c' : '#7c2d12';
      ctx.globalAlpha = 0.78 * intensity;
      ctx.lineWidth = 2 * scaleComp;
      ctx.beginPath();
      ctx.arc(cx, cy, effRadius * 0.76, 0, Math.PI * 2);
      ctx.stroke();

      ctx.strokeStyle = theme.isDark ? '#fde68a' : '#431407';
      ctx.globalAlpha = 0.55 * intensity;
      ctx.lineWidth = 1.2 * scaleComp;
      ctx.setLineDash([5 * scaleComp, 4 * scaleComp]);
      ctx.beginPath();
      ctx.arc(cx, cy, effRadius * 0.42, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);

      // Radial ejecta streaks
      ctx.strokeStyle = theme.isDark ? 'rgba(251, 146, 60, 0.55)' : 'rgba(92, 34, 16, 0.52)';
      ctx.lineWidth = 1.3 * scaleComp;
      ctx.beginPath();
      const rays = 10;
      for (let i = 0; i < rays; i += 1) {
        const a = (i / rays) * Math.PI * 2 + (seed % 7) * 0.2;
        const r0 = effRadius * 0.52;
        const r1 = effRadius * (0.95 + ((i + seed) % 3) * 0.14);
        ctx.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0);
        ctx.lineTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1);
      }
      ctx.stroke();
      break;
    }

    case 'flood': {
      // Deep blue submerged water overlay + sinusoidal wave lines + foam rim
      traceFootprint();
      ctx.fillStyle = theme.isDark
        ? `rgba(14, 116, 184, ${0.62 * intensity})`
        : `rgba(37, 99, 155, ${0.56 * intensity})`;
      ctx.fill('evenodd');
      ctx.save();
      ctx.clip('evenodd');

      // Wavy horizontal flood ripples
      ctx.strokeStyle = theme.isDark ? '#7dd3fc' : '#e0f2fe';
      ctx.globalAlpha = 0.62 * intensity;
      ctx.lineWidth = 1.3 * scaleComp;
      const waveStep = Math.max(8, 12 * scaleComp);
      for (let y = bbox[1]; y <= bbox[3]; y += waveStep) {
        ctx.beginPath();
        for (let x = bbox[0]; x <= bbox[2]; x += 10) {
          const wy = y + Math.sin(x * 0.14 + y * 0.08) * 2.2;
          if (x === bbox[0]) ctx.moveTo(x, wy);
          else ctx.lineTo(x, wy);
        }
        ctx.stroke();
      }
      ctx.restore();

      traceFootprint();
      ctx.strokeStyle = theme.isDark ? '#38bdf8' : '#1d4ed8';
      ctx.globalAlpha = 0.85 * intensity;
      ctx.lineWidth = 1.8 * scaleComp;
      ctx.stroke();
      break;
    }

    case 'uplift': {
      // Highland plateau uplift + stepped elevation contour rings + ridge ticks
      traceFootprint();
      ctx.fillStyle = theme.isDark
        ? `rgba(168, 134, 92, ${0.34 * intensity})`
        : `rgba(154, 114, 62, ${0.32 * intensity})`;
      ctx.fill('evenodd');

      const rings = 3;
      for (let k = 1; k <= rings; k += 1) {
        const frac = k / (rings + 0.35);
        ctx.strokeStyle = theme.isDark ? '#fcd34d' : '#6c471f';
        ctx.globalAlpha = (0.35 + frac * 0.45) * intensity;
        ctx.lineWidth = (k === 1 ? 2 : 1.3) * scaleComp;
        ctx.beginPath();
        ctx.ellipse(cx, cy, effRadius * frac, effRadius * frac * 0.72, -0.22, 0, Math.PI * 2);
        ctx.stroke();
      }

      // Peak chevron marker at crest
      const s = Math.max(7, effRadius * 0.22);
      ctx.strokeStyle = theme.isDark ? '#fef3c7' : '#4a2f12';
      ctx.globalAlpha = 0.88 * intensity;
      ctx.lineWidth = 1.8 * scaleComp;
      ctx.beginPath();
      ctx.moveTo(cx - s, cy + s * 0.45);
      ctx.lineTo(cx, cy - s * 0.65);
      ctx.lineTo(cx + s, cy + s * 0.45);
      ctx.stroke();
      break;
    }

    case 'rift': {
      // Jagged tectonic abyssal rift + glowing magma/arcane fault core
      traceFootprint();
      ctx.fillStyle = `rgba(15, 10, 22, ${0.52 * intensity})`;
      ctx.fill('evenodd');

      const angle = ((seed % 60) - 30) * (Math.PI / 180);
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const halfLen = effRadius * 0.96;
      const segs = 8;
      const pts: [number, number][] = [];
      for (let i = 0; i <= segs; i += 1) {
        const t = (i / segs) * 2 - 1;
        const jitter = i === 0 || i === segs ? 0 : (i % 2 === 0 ? 1 : -1) * effRadius * 0.14;
        pts.push([cx + cos * halfLen * t - sin * jitter, cy + sin * halfLen * t + cos * jitter]);
      }

      // Dark chasm casing
      ctx.strokeStyle = '#09070d';
      ctx.lineCap = 'round';
      ctx.lineJoin = 'miter';
      ctx.lineWidth = 7.2 * scaleComp * intensity;
      ctx.globalAlpha = 0.92;
      tracePolyline(ctx, pts);
      ctx.stroke();

      // Glowing magma / tectonic seam
      ctx.strokeStyle = theme.isDark ? '#f97316' : '#dc2626';
      ctx.lineWidth = 2.4 * scaleComp;
      ctx.globalAlpha = 0.92 * intensity;
      tracePolyline(ctx, pts);
      ctx.stroke();
      break;
    }

    case 'scorch': {
      // Soot-black charred wasteland + glowing ember crack lines
      const grad = ctx.createRadialGradient(cx, cy, effRadius * 0.1, cx, cy, effRadius * 1.08);
      grad.addColorStop(0, `rgba(24, 18, 16, ${0.78 * intensity})`);
      grad.addColorStop(0.65, `rgba(68, 32, 18, ${0.52 * intensity})`);
      grad.addColorStop(1, 'rgba(68, 32, 18, 0)');
      traceFootprint();
      ctx.fillStyle = grad;
      ctx.fill('evenodd');

      ctx.strokeStyle = '#fb923c';
      ctx.globalAlpha = 0.72 * intensity;
      ctx.lineWidth = 1.4 * scaleComp;
      ctx.beginPath();
      for (let i = 0; i < 6; i += 1) {
        const a = (i / 6) * Math.PI * 2 + 0.35;
        ctx.moveTo(cx + Math.cos(a) * effRadius * 0.15, cy + Math.sin(a) * effRadius * 0.15);
        ctx.lineTo(
          cx + Math.cos(a + 0.18) * effRadius * 0.45,
          cy + Math.sin(a + 0.18) * effRadius * 0.45,
        );
        ctx.lineTo(cx + Math.cos(a) * effRadius * 0.72, cy + Math.sin(a) * effRadius * 0.72);
      }
      ctx.stroke();
      break;
    }

    case 'ruin': {
      // Devastated ruins ash veil + cross-hatched rubble stripes
      traceFootprint();
      ctx.fillStyle = theme.isDark
        ? `rgba(100, 116, 139, ${0.36 * intensity})`
        : `rgba(107, 99, 89, ${0.34 * intensity})`;
      ctx.fill('evenodd');
      ctx.save();
      ctx.clip('evenodd');
      drawHatchLinesInBBox(
        ctx,
        bbox,
        10 * scaleComp,
        Math.PI / 4,
        theme.isDark ? '#cbd5e1' : '#44403c',
        1.15 * scaleComp,
        0.48 * intensity,
      );
      drawHatchLinesInBBox(
        ctx,
        bbox,
        10 * scaleComp,
        -Math.PI / 4,
        theme.isDark ? '#94a3b8' : '#57534e',
        1.15 * scaleComp,
        0.38 * intensity,
      );
      ctx.restore();

      traceFootprint();
      ctx.strokeStyle = theme.isDark ? '#cbd5e1' : '#57534e';
      ctx.lineWidth = 1.5 * scaleComp;
      ctx.setLineDash([4 * scaleComp, 4 * scaleComp]);
      ctx.globalAlpha = 0.75 * intensity;
      ctx.stroke();
      ctx.setLineDash([]);
      break;
    }

    case 'terraforming': {
      // Emerald ecological halo + concentric rings + clean geometric shimmer
      const grad = ctx.createRadialGradient(cx, cy, effRadius * 0.08, cx, cy, effRadius * 1.1);
      grad.addColorStop(0, `rgba(16, 185, 129, ${0.52 * intensity})`);
      grad.addColorStop(0.65, `rgba(52, 211, 153, ${0.28 * intensity})`);
      grad.addColorStop(1, 'rgba(52, 211, 153, 0)');
      traceFootprint();
      ctx.fillStyle = grad;
      ctx.fill('evenodd');

      ctx.strokeStyle = theme.isDark ? '#34d399' : '#047857';
      ctx.lineWidth = 1.6 * scaleComp;
      ctx.globalAlpha = 0.85 * intensity;
      ctx.beginPath();
      ctx.arc(cx, cy, effRadius * 0.68, 0, Math.PI * 2);
      ctx.stroke();

      ctx.setLineDash([3 * scaleComp, 4 * scaleComp]);
      ctx.beginPath();
      ctx.arc(cx, cy, effRadius * 0.94, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
      break;
    }

    case 'biome_change': {
      // Distinct ecological biome shift patch + stipple contour
      traceFootprint();
      ctx.fillStyle = theme.isDark
        ? `rgba(132, 204, 22, ${0.28 * intensity})`
        : `rgba(101, 163, 13, ${0.28 * intensity})`;
      ctx.fill('evenodd');

      traceFootprint();
      ctx.strokeStyle = theme.isDark ? '#bef264' : '#4d7c0f';
      ctx.lineWidth = 1.7 * scaleComp;
      ctx.setLineDash([7 * scaleComp, 4 * scaleComp]);
      ctx.globalAlpha = 0.82 * intensity;
      ctx.stroke();
      ctx.setLineDash([]);

      // Deterministic stipple dots
      ctx.fillStyle = theme.isDark ? '#d9f99d' : '#3f6212';
      ctx.globalAlpha = 0.62 * intensity;
      for (let i = 0; i < 12; i += 1) {
        const a = (i / 12) * Math.PI * 2 + (seed % 11);
        const r = effRadius * (0.2 + ((i * 37 + seed) % 55) / 100);
        ctx.beginPath();
        ctx.arc(cx + Math.cos(a) * r, cy + Math.sin(a) * r, 1.8 * scaleComp, 0, Math.PI * 2);
        ctx.fill();
      }
      break;
    }

    case 'continent_merge': {
      // Tectonic plate suture zone + stitched seam marks
      traceFootprint();
      ctx.fillStyle = theme.isDark
        ? `rgba(217, 119, 6, ${0.26 * intensity})`
        : `rgba(180, 83, 9, ${0.24 * intensity})`;
      ctx.fill('evenodd');

      const y0 = cy - effRadius * 0.85;
      const y1 = cy + effRadius * 0.85;
      ctx.strokeStyle = theme.isDark ? '#fbbf24' : '#92400e';
      ctx.lineWidth = 2.4 * scaleComp;
      ctx.globalAlpha = 0.9 * intensity;
      ctx.beginPath();
      ctx.moveTo(cx, y0);
      ctx.lineTo(cx, y1);
      // Cross-stitch sutures
      for (let y = y0 + 10; y <= y1 - 10; y += 12 * scaleComp) {
        ctx.moveTo(cx - 8 * scaleComp, y - 3 * scaleComp);
        ctx.lineTo(cx + 8 * scaleComp, y + 3 * scaleComp);
      }
      ctx.stroke();
      break;
    }

    case 'continent_split': {
      // Continental fracture & oceanic trench + diverging split chevrons
      traceFootprint();
      ctx.fillStyle = theme.isDark
        ? `rgba(12, 74, 110, ${0.65 * intensity})`
        : `rgba(30, 64, 115, ${0.58 * intensity})`;
      ctx.fill('evenodd');

      const x0 = cx - effRadius * 0.85;
      const x1 = cx + effRadius * 0.85;
      const crackPts: [number, number][] = [
        [x0, cy - effRadius * 0.25],
        [cx - effRadius * 0.3, cy + effRadius * 0.14],
        [cx + effRadius * 0.25, cy - effRadius * 0.16],
        [x1, cy + effRadius * 0.22],
      ];
      ctx.strokeStyle = theme.ocean.deep;
      ctx.lineWidth = 8.5 * scaleComp;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      tracePolyline(ctx, crackPts);
      ctx.stroke();

      ctx.strokeStyle = theme.isDark ? '#38bdf8' : '#e0f2fe';
      ctx.lineWidth = 1.8 * scaleComp;
      ctx.setLineDash([6 * scaleComp, 4 * scaleComp]);
      tracePolyline(ctx, crackPts);
      ctx.stroke();
      ctx.setLineDash([]);
      break;
    }

    case 'custom_mask': {
      // Arcane violet-gold custom anomaly mask + lattice border
      traceFootprint();
      ctx.fillStyle = theme.isDark
        ? `rgba(168, 85, 247, ${0.32 * intensity})`
        : `rgba(126, 34, 206, ${0.24 * intensity})`;
      ctx.fill('evenodd');
      ctx.save();
      ctx.clip('evenodd');
      drawHatchLinesInBBox(
        ctx,
        bbox,
        14 * scaleComp,
        Math.PI / 6,
        theme.isDark ? '#e9d5ff' : '#7e22ce',
        1 * scaleComp,
        0.38 * intensity,
      );
      ctx.restore();

      traceFootprint();
      ctx.strokeStyle = theme.isDark ? '#c084fc' : '#7e22ce';
      ctx.lineWidth = 2 * scaleComp;
      ctx.setLineDash([8 * scaleComp, 4 * scaleComp, 2 * scaleComp, 4 * scaleComp]);
      ctx.globalAlpha = 0.88 * intensity;
      ctx.stroke();
      ctx.setLineDash([]);
      break;
    }
  }

  ctx.restore();
}

/* -------------------------------------------------------------------------- */
/* 6. Layer 3: All 8 Route Kinds & 6 Route Statuses                           */
/* -------------------------------------------------------------------------- */

function liftAirLaneCurve(points: readonly [number, number][]): [number, number][] {
  if (points.length < 2) return points.map((p) => [p[0], p[1]]);
  const out: [number, number][] = [];
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i];
    const b = points[i + 1];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    const lift = Math.min(72, Math.max(16, len * 0.18));
    const mx = (a[0] + b[0]) * 0.5;
    const my = (a[1] + b[1]) * 0.5 - lift;
    const steps = 12;
    for (let s = 0; s < steps; s += 1) {
      const t = s / steps;
      const omt = 1 - t;
      out.push([
        omt * omt * a[0] + 2 * omt * t * mx + t * t * b[0],
        omt * omt * a[1] + 2 * omt * t * my + t * t * b[1],
      ]);
    }
  }
  const last = points[points.length - 1];
  out.push([last[0], last[1]]);
  return out;
}

function drawDisruptedCrossMarks(
  ctx: CanvasRenderingContext2D,
  points: readonly [number, number][],
  color: string,
  haloColor: string,
  scaleComp: number,
  dense: boolean,
): void {
  const spacing = (dense ? 34 : 52) * scaleComp;
  const samples = sampleRouteAlongArc(points, spacing, spacing * 0.5);
  const sz = (dense ? 4.4 : 3.6) * scaleComp;
  ctx.save();
  ctx.lineCap = 'round';
  for (const s of samples) {
    const [x, y] = s.point;
    ctx.strokeStyle = haloColor;
    ctx.lineWidth = 3.6 * scaleComp;
    ctx.beginPath();
    ctx.moveTo(x - sz, y - sz);
    ctx.lineTo(x + sz, y + sz);
    ctx.moveTo(x + sz, y - sz);
    ctx.lineTo(x - sz, y + sz);
    ctx.stroke();

    ctx.strokeStyle = color;
    ctx.lineWidth = 1.7 * scaleComp;
    ctx.beginPath();
    ctx.moveTo(x - sz, y - sz);
    ctx.lineTo(x + sz, y + sz);
    ctx.moveTo(x + sz, y - sz);
    ctx.lineTo(x - sz, y + sz);
    ctx.stroke();
  }
  ctx.restore();
}

function drawRouteSegmentByKind(
  ctx: CanvasRenderingContext2D,
  rawPoints: readonly [number, number][],
  kind: BridgeRouteKind,
  status: ResolvedRoute['status'],
  theme: ThemeTokens,
  scaleComp: number,
  isPlannedPreview: boolean,
  controllerColor?: string,
): void {
  if (rawPoints.length < 2) return;
  const pts =
    kind === 'air_lane' ? liftAirLaneCurve(rawPoints) : smoothRoutePolyline(rawPoints, 4);

  const isDamaged = status === 'damaged';
  const isDestroyed = status === 'destroyed';
  const isAbandoned = status === 'abandoned';
  const baseAlpha = isAbandoned ? 0.42 : isPlannedPreview ? 0.64 : isDestroyed ? 0.58 : 0.96;

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.globalAlpha = baseAlpha;

  // Planned preview branch (used for `status === 'planned'` and the unbuilt tail of `status === 'building'`)
  if (isPlannedPreview) {
    const previewColor =
      kind === 'cross_world_bridge'
        ? '#c084fc'
        : kind === 'portal'
          ? '#38bdf8'
          : theme.routes.buildingColor;
    ctx.strokeStyle = theme.typography.haloColor;
    ctx.lineWidth = 4.4 * scaleComp;
    ctx.globalAlpha = 0.35;
    tracePolyline(ctx, pts);
    ctx.stroke();

    ctx.strokeStyle = previewColor;
    ctx.lineWidth = 2.1 * scaleComp;
    ctx.globalAlpha = 0.78;
    ctx.setLineDash([6 * scaleComp, 6 * scaleComp]);
    tracePolyline(ctx, pts);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();
    return;
  }

  const warnColor = theme.routes.disruptedColor;

  switch (kind) {
    case 'railway': {
      const gauge = Math.max(2.8, theme.routes.railwayWidth * scaleComp * 1.2);
      const railW = Math.max(0.95, gauge * 0.3);
      const tieSpacing = Math.max(5.5, gauge * 2.1);
      const tieHalf = gauge * 0.95;
      const primary = isDestroyed || isDamaged ? warnColor : theme.routes.railwayColor;
      const tieColor = isDestroyed || isDamaged ? warnColor : theme.routes.railwayTieColor;

      // Ballast halo
      ctx.strokeStyle = theme.typography.haloColor;
      ctx.lineWidth = gauge + 2.4 * scaleComp;
      ctx.globalAlpha = baseAlpha * 0.55;
      tracePolyline(ctx, pts);
      ctx.stroke();

      // Perpendicular sleepers
      ctx.globalAlpha = baseAlpha;
      const ties = sampleRouteAlongArc(pts, tieSpacing, tieSpacing * 0.5);
      ctx.strokeStyle = tieColor;
      ctx.lineWidth = Math.max(0.95, railW * 0.95);
      ctx.beginPath();
      for (let i = 0; i < ties.length; i += 1) {
        if ((isDamaged || isDestroyed) && i % 3 === 1) continue;
        if (isAbandoned && i % 2 === 1) continue;
        const t = ties[i];
        ctx.moveTo(t.point[0] - t.normal[0] * tieHalf, t.point[1] - t.normal[1] * tieHalf);
        ctx.lineTo(t.point[0] + t.normal[0] * tieHalf, t.point[1] + t.normal[1] * tieHalf);
      }
      ctx.stroke();

      // Double parallel rails
      const left = offsetPolyline(pts, gauge * 0.48);
      const right = offsetPolyline(pts, -gauge * 0.48);
      ctx.strokeStyle = primary;
      ctx.lineWidth = railW;
      if (isDestroyed) ctx.setLineDash([7 * scaleComp, 11 * scaleComp]);
      else if (isDamaged) ctx.setLineDash([11 * scaleComp, 6 * scaleComp]);
      tracePolyline(ctx, left);
      ctx.stroke();
      tracePolyline(ctx, right);
      ctx.stroke();
      ctx.setLineDash([]);
      break;
    }

    case 'road': {
      const w = theme.routes.roadWidth * scaleComp;
      const color = isDestroyed || isDamaged ? warnColor : theme.routes.roadColor;
      ctx.strokeStyle = theme.typography.haloColor;
      ctx.lineWidth = w + 2 * scaleComp;
      ctx.globalAlpha = baseAlpha * 0.5;
      tracePolyline(ctx, pts);
      ctx.stroke();

      ctx.globalAlpha = baseAlpha;
      ctx.strokeStyle = color;
      ctx.lineWidth = w;
      ctx.setLineDash(
        isDestroyed ? [4 * scaleComp, 9 * scaleComp] : [8 * scaleComp, 4.5 * scaleComp],
      );
      tracePolyline(ctx, pts);
      ctx.stroke();
      ctx.setLineDash([]);
      break;
    }

    case 'sea_lane': {
      const w = theme.routes.seaLaneWidth * scaleComp;
      const color = isDestroyed || isDamaged ? warnColor : theme.routes.seaLaneColor;
      ctx.strokeStyle = color;
      ctx.lineWidth = w;
      ctx.setLineDash([2.2 * scaleComp, 6 * scaleComp]);
      tracePolyline(ctx, pts);
      ctx.stroke();
      ctx.setLineDash([]);

      if (status === 'active' || status === 'building') {
        const beads = sampleRouteAlongArc(pts, 42 * scaleComp, 21 * scaleComp);
        ctx.fillStyle = color;
        for (const b of beads) {
          ctx.beginPath();
          ctx.arc(b.point[0], b.point[1], Math.max(1.4, w * 0.95), 0, Math.PI * 2);
          ctx.fill();
        }
      }
      break;
    }

    case 'air_lane': {
      const color = isDestroyed || isDamaged ? warnColor : theme.isDark ? '#7dd3fc' : '#0284c7';
      // Subtle ground projection shadow
      ctx.strokeStyle = theme.isDark ? 'rgba(56, 189, 248, 0.16)' : 'rgba(2, 132, 199, 0.16)';
      ctx.lineWidth = 1.4 * scaleComp;
      ctx.setLineDash([4 * scaleComp, 6 * scaleComp]);
      tracePolyline(ctx, rawPoints);
      ctx.stroke();

      // Elevated arched air corridor
      ctx.strokeStyle = color;
      ctx.lineWidth = 2 * scaleComp;
      ctx.setLineDash([12 * scaleComp, 5 * scaleComp]);
      tracePolyline(ctx, pts);
      ctx.stroke();
      ctx.setLineDash([]);

      // Directional flight chevrons
      const chevrons = sampleRouteAlongArc(pts, 64 * scaleComp, 32 * scaleComp);
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.6 * scaleComp;
      for (const c of chevrons) {
        const sz = 4.5 * scaleComp;
        const backX = c.point[0] - Math.cos(c.angle) * sz;
        const backY = c.point[1] - Math.sin(c.angle) * sz;
        ctx.beginPath();
        ctx.moveTo(backX + c.normal[0] * sz * 0.7, backY + c.normal[1] * sz * 0.7);
        ctx.lineTo(c.point[0], c.point[1]);
        ctx.lineTo(backX - c.normal[0] * sz * 0.7, backY - c.normal[1] * sz * 0.7);
        ctx.stroke();
      }
      break;
    }

    case 'portal': {
      const primary = isDestroyed || isDamaged ? warnColor : theme.isDark ? '#22d3ee' : '#0891b2';
      const glow = isDestroyed || isDamaged ? warnColor : '#a855f7';
      // Outer arcane glow
      ctx.strokeStyle = glow;
      ctx.lineWidth = 6.5 * scaleComp;
      ctx.globalAlpha = baseAlpha * 0.28;
      tracePolyline(ctx, pts);
      ctx.stroke();

      // Luminous inner beam
      ctx.globalAlpha = baseAlpha;
      ctx.strokeStyle = primary;
      ctx.lineWidth = 2.1 * scaleComp;
      ctx.setLineDash([9 * scaleComp, 4 * scaleComp, 2 * scaleComp, 4 * scaleComp]);
      tracePolyline(ctx, pts);
      ctx.stroke();
      ctx.setLineDash([]);

      // Twin glowing portal rings at endpoints
      const ends = [pts[0], pts[pts.length - 1]];
      for (const [ex, ey] of ends) {
        ctx.strokeStyle = glow;
        ctx.lineWidth = 2.4 * scaleComp;
        ctx.beginPath();
        ctx.arc(ex, ey, 6.2 * scaleComp, 0, Math.PI * 2);
        ctx.stroke();
        ctx.fillStyle = primary;
        ctx.beginPath();
        ctx.arc(ex, ey, 2.8 * scaleComp, 0, Math.PI * 2);
        ctx.fill();
      }
      break;
    }

    case 'barrier': {
      // Serrated defense barrier / wall line with bastion teeth
      const primary = isDestroyed ? warnColor : theme.isDark ? '#f43f5e' : '#991b1b';
      ctx.strokeStyle = theme.typography.haloColor;
      ctx.lineWidth = 5 * scaleComp;
      ctx.globalAlpha = baseAlpha * 0.45;
      tracePolyline(ctx, pts);
      ctx.stroke();

      ctx.globalAlpha = baseAlpha;
      ctx.strokeStyle = primary;
      ctx.lineWidth = 2.6 * scaleComp;
      if (isDestroyed) ctx.setLineDash([6 * scaleComp, 10 * scaleComp]);
      tracePolyline(ctx, pts);
      ctx.stroke();
      ctx.setLineDash([]);

      const teeth = sampleRouteAlongArc(pts, 14 * scaleComp, 7 * scaleComp);
      const toothLen = 4.6 * scaleComp;
      ctx.beginPath();
      for (let i = 0; i < teeth.length; i += 1) {
        const t = teeth[i];
        const dir = i % 2 === 0 ? 1 : -1;
        ctx.moveTo(t.point[0], t.point[1]);
        ctx.lineTo(t.point[0] + t.normal[0] * toothLen * dir, t.point[1] + t.normal[1] * toothLen * dir);
      }
      ctx.stroke();
      break;
    }

    case 'cross_world_bridge': {
      // Signature purple-gold dual-rail interdimensional bridge!
      const purple = isDestroyed || isDamaged ? warnColor : '#a855f7';
      const gold = isDestroyed || isDamaged ? '#fca5a5' : '#fbbf24';
      const spread = 2.4 * scaleComp;

      // Violet dimensional aura
      ctx.strokeStyle = purple;
      ctx.lineWidth = 8.5 * scaleComp;
      ctx.globalAlpha = baseAlpha * 0.28;
      tracePolyline(ctx, pts);
      ctx.stroke();

      // Twin purple & gold rails
      ctx.globalAlpha = baseAlpha;
      const left = offsetPolyline(pts, spread);
      const right = offsetPolyline(pts, -spread);
      ctx.strokeStyle = purple;
      ctx.lineWidth = 1.9 * scaleComp;
      tracePolyline(ctx, left);
      ctx.stroke();

      ctx.strokeStyle = gold;
      ctx.lineWidth = 1.9 * scaleComp;
      tracePolyline(ctx, right);
      ctx.stroke();

      // Interdimensional rift diamond nodes at ends
      const ends = [pts[0], pts[pts.length - 1]];
      const r = 6.2 * scaleComp;
      for (const [ex, ey] of ends) {
        ctx.fillStyle = purple;
        ctx.strokeStyle = gold;
        ctx.lineWidth = 1.8 * scaleComp;
        ctx.beginPath();
        ctx.moveTo(ex, ey - r);
        ctx.lineTo(ex + r, ey);
        ctx.lineTo(ex, ey + r);
        ctx.lineTo(ex - r, ey);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      }
      break;
    }

    case 'custom': {
      const color =
        isDestroyed || isDamaged
          ? warnColor
          : controllerColor ?? (theme.isDark ? '#2dd4bf' : '#0f766e');
      ctx.strokeStyle = theme.typography.haloColor;
      ctx.lineWidth = 4.2 * scaleComp;
      ctx.globalAlpha = baseAlpha * 0.45;
      tracePolyline(ctx, pts);
      ctx.stroke();

      ctx.globalAlpha = baseAlpha;
      ctx.strokeStyle = color;
      ctx.lineWidth = 2 * scaleComp;
      ctx.setLineDash([10 * scaleComp, 4 * scaleComp, 3 * scaleComp, 4 * scaleComp]);
      tracePolyline(ctx, pts);
      ctx.stroke();
      ctx.setLineDash([]);
      break;
    }
  }

  if (isDamaged || isDestroyed) {
    drawDisruptedCrossMarks(
      ctx,
      pts,
      theme.routes.disruptedColor,
      theme.typography.haloColor,
      scaleComp,
      isDestroyed,
    );
  }

  ctx.restore();
}

function drawRoutesLayer(
  ctx: CanvasRenderingContext2D,
  routes: readonly ResolvedRoute[],
  theme: ThemeTokens,
  highlightedSet: ReadonlySet<string>,
  selectedRouteId: string | null,
  hoveredRouteId: string | null,
  scaleComp: number,
): void {
  if (routes.length === 0) return;

  const orderWeight: Record<BridgeRouteKind, number> = {
    sea_lane: 0,
    road: 1,
    custom: 2,
    railway: 3,
    barrier: 4,
    air_lane: 5,
    portal: 6,
    cross_world_bridge: 7,
  };
  const sorted = [...routes].sort((a, b) => orderWeight[a.kind] - orderWeight[b.kind]);

  for (let i = 0; i < sorted.length; i += 1) {
    const route = sorted[i];
    if (route.polyline.length < 2) continue;

    const isHighlighted =
      highlightedSet.has(route.routeId) ||
      (route.controllerOrgId !== undefined && highlightedSet.has(route.controllerOrgId));
    const isSelected = selectedRouteId === route.routeId;
    const isHovered = hoveredRouteId === route.routeId;

    if (isHighlighted || isSelected || isHovered) {
      const glowPts =
        route.kind === 'air_lane'
          ? liftAirLaneCurve(route.polyline)
          : smoothRoutePolyline(route.polyline, 4);
      ctx.save();
      ctx.strokeStyle = isSelected
        ? theme.overlays.selectionRing
        : isHighlighted
          ? '#38bdf8'
          : theme.overlays.hoverRing;
      ctx.globalAlpha = isSelected || isHighlighted ? 0.42 : 0.28;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.lineWidth = 10 * scaleComp;
      tracePolyline(ctx, glowPts);
      ctx.stroke();
      ctx.restore();
    }

    if (route.status === 'planned') {
      drawRouteSegmentByKind(
        ctx,
        route.plannedPolyline.length >= 2 ? route.plannedPolyline : route.polyline,
        route.kind,
        route.status,
        theme,
        scaleComp,
        true,
        route.controllerColor,
      );
    } else if (route.status === 'building') {
      // Draw unbuilt planned tail first, then solid built section on top
      if (route.plannedPolyline.length >= 2) {
        drawRouteSegmentByKind(
          ctx,
          route.plannedPolyline,
          route.kind,
          route.status,
          theme,
          scaleComp,
          true,
          route.controllerColor,
        );
      }
      if (route.builtPolyline.length >= 2) {
        drawRouteSegmentByKind(
          ctx,
          route.builtPolyline,
          route.kind,
          route.status,
          theme,
          scaleComp,
          false,
          route.controllerColor,
        );
        // Active construction head beacon at exact arc-length cut point
        const head = route.builtPolyline[route.builtPolyline.length - 1];
        const r = 4.6 * scaleComp;
        ctx.save();
        ctx.fillStyle = theme.routes.buildingColor;
        ctx.strokeStyle = theme.typography.haloColor;
        ctx.lineWidth = 1.8 * scaleComp;
        ctx.beginPath();
        ctx.moveTo(head[0], head[1] - r);
        ctx.lineTo(head[0] + r, head[1]);
        ctx.lineTo(head[0], head[1] + r);
        ctx.lineTo(head[0] - r, head[1]);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      }
    } else {
      drawRouteSegmentByKind(
        ctx,
        route.polyline,
        route.kind,
        route.status,
        theme,
        scaleComp,
        false,
        route.controllerColor,
      );
    }
  }
}

/* -------------------------------------------------------------------------- */
/* 7. Layer 4: Places & Activity Pins                                         */
/* -------------------------------------------------------------------------- */

export function collectResolvedPlaces(
  evaluated: EvaluatedWorldState,
  bindings?: MapBindingTable,
): RuntimePlacePoint[] {
  const result: RuntimePlacePoint[] = [];
  const seen = new Set<string>();
  const activeWk = evaluated.activeWorldKey;

  if (evaluated.baseMap) {
    for (let i = 0; i < evaluated.baseMap.places.length; i += 1) {
      const p: BaseMapPlace = evaluated.baseMap.places[i];
      const binding = bindings?.placeBindings[p.placeId];
      const useBinding =
        binding !== undefined &&
        (binding.worldKey === undefined || binding.worldKey === activeWk);

      seen.add(p.placeId);
      result.push({
        placeId: p.placeId,
        name: (useBinding && binding.label) || p.name,
        coord: useBinding ? [binding.coord[0], binding.coord[1]] : [p.coord[0], p.coord[1]],
        regionId: (useBinding && binding.regionId) || p.regionId,
        kind: (useBinding && binding.kind) || p.kind,
        fromBinding: useBinding,
      });
    }
  }

  // Include bound external places that aren't statically in baseMap.places
  if (bindings) {
    for (const placeId of Object.keys(bindings.placeBindings)) {
      if (seen.has(placeId)) continue;
      const entry = bindings.placeBindings[placeId];
      if (!entry) continue;
      if (entry.worldKey !== undefined && entry.worldKey !== activeWk) continue;
      seen.add(placeId);
      result.push({
        placeId,
        name: entry.label ?? placeId,
        coord: [entry.coord[0], entry.coord[1]],
        regionId: entry.regionId,
        kind: entry.kind,
        fromBinding: true,
      });
    }
  }

  return result;
}

function drawPlacesLayer(
  ctx: CanvasRenderingContext2D,
  places: readonly RuntimePlacePoint[],
  theme: ThemeTokens,
  highlightedSet: ReadonlySet<string>,
  selectedPlaceId: string | null,
  hoveredPlaceId: string | null,
  scaleComp: number,
): void {
  for (let i = 0; i < places.length; i += 1) {
    const place = places[i];
    const [x, y] = place.coord;
    const kind = (place.kind ?? 'town').toLowerCase();
    const isCapital = kind === 'capital';
    const isCity = kind === 'city' || kind === 'fortress' || kind === 'port';
    const r = (isCapital ? 6.5 : isCity ? 5 : 3.8) * scaleComp;

    const isHighlighted = highlightedSet.has(place.placeId);
    const isSelected = selectedPlaceId === place.placeId;
    const isHovered = hoveredPlaceId === place.placeId;

    ctx.save();
    if (isHighlighted || isSelected || isHovered) {
      ctx.strokeStyle = isSelected ? theme.overlays.selectionRing : theme.overlays.hoverRing;
      ctx.lineWidth = 2.4 * scaleComp;
      ctx.globalAlpha = 0.88;
      ctx.beginPath();
      ctx.arc(x, y, r + 4.5 * scaleComp, 0, Math.PI * 2);
      ctx.stroke();
    }

    if (isCapital) {
      // Crisp 5-point capital star medallion
      ctx.fillStyle = theme.settlements.capitalFill;
      ctx.strokeStyle = theme.settlements.capitalStroke;
      ctx.lineWidth = 1.5 * scaleComp;
      ctx.beginPath();
      for (let k = 0; k < 10; k += 1) {
        const a = -Math.PI * 0.5 + (k * Math.PI) / 5;
        const rad = k % 2 === 0 ? r * 1.15 : r * 0.52;
        const px = x + Math.cos(a) * rad;
        const py = y + Math.sin(a) * rad;
        if (k === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    } else if (kind === 'fortress') {
      // Square keep symbol
      ctx.fillStyle = theme.settlements.cityFill;
      ctx.strokeStyle = theme.settlements.cityStroke;
      ctx.lineWidth = 1.6 * scaleComp;
      ctx.fillRect(x - r, y - r, r * 2, r * 2);
      ctx.strokeRect(x - r, y - r, r * 2, r * 2);
    } else if (kind === 'port') {
      // Diamond maritime port symbol
      ctx.fillStyle = theme.settlements.cityFill;
      ctx.strokeStyle = theme.routes.seaLaneColor;
      ctx.lineWidth = 1.7 * scaleComp;
      ctx.beginPath();
      ctx.moveTo(x, y - r * 1.15);
      ctx.lineTo(x + r * 1.15, y);
      ctx.lineTo(x, y + r * 1.15);
      ctx.lineTo(x - r * 1.15, y);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    } else {
      ctx.fillStyle = isCity ? theme.settlements.cityFill : theme.settlements.townFill;
      ctx.strokeStyle = isCity ? theme.settlements.cityStroke : theme.settlements.townStroke;
      ctx.lineWidth = 1.5 * scaleComp;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      if (isCity) {
        ctx.fillStyle = theme.settlements.cityStroke;
        ctx.beginPath();
        ctx.arc(x, y, r * 0.36, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Subtle emerald ring on dynamically bound places
    if (place.fromBinding) {
      ctx.strokeStyle = '#34d399';
      ctx.lineWidth = 1.1 * scaleComp;
      ctx.setLineDash([2.5 * scaleComp, 2.5 * scaleComp]);
      ctx.beginPath();
      ctx.arc(x, y, r + 2.4 * scaleComp, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    ctx.restore();
  }
}

const PIN_STYLE_MAP: Record<
  MapActivityPinKind,
  { fill: string; stroke: string; glyphColor: string }
> = {
  event: { fill: '#f59e0b', stroke: '#fef3c7', glyphColor: '#1f1302' },
  battle: { fill: '#dc2626', stroke: '#fee2e2', glyphColor: '#ffffff' },
  catastrophe: { fill: '#ea580c', stroke: '#ffedd5', glyphColor: '#ffffff' },
  person: { fill: '#2563eb', stroke: '#dbeafe', glyphColor: '#ffffff' },
  rumor: { fill: '#7c3aed', stroke: '#ede9fe', glyphColor: '#ffffff' },
  portal_event: { fill: '#0891b2', stroke: '#cffafe', glyphColor: '#ffffff' },
};

function drawActivityPinsLayer(
  ctx: CanvasRenderingContext2D,
  pins: readonly ResolvedActivityPin[],
  theme: ThemeTokens,
  highlightedSet: ReadonlySet<string>,
  selectedPinId: string | null,
  hoveredPinId: string | null,
  scaleComp: number,
  nowMs: number,
): void {
  const pulseWave = 0.5 + 0.5 * Math.sin(nowMs * 0.006);

  for (let i = 0; i < pins.length; i += 1) {
    const pin = pins[i];
    if (!pin.coord) continue;
    const [x, y] = pin.coord;
    const importance = clamp(Math.round(pin.importance || 1), 1, 5);
    const r = (7.2 + importance * 1.45) * scaleComp;
    const style = PIN_STYLE_MAP[pin.kind];

    const isHighlighted =
      highlightedSet.has(pin.pinId) ||
      (pin.entityId !== undefined && highlightedSet.has(pin.entityId)) ||
      (pin.placeId !== undefined && highlightedSet.has(pin.placeId)) ||
      (pin.occurrenceId !== undefined && highlightedSet.has(pin.occurrenceId));
    const isSelected = selectedPinId === pin.pinId;
    const isHovered = hoveredPinId === pin.pinId;

    const erosion = (pin.erosionStatus ?? '').toLowerCase();
    const isWeakened = erosion === 'weakened';
    const isSevered = erosion === 'severed';

    ctx.save();
    ctx.globalAlpha = isSevered ? 0.6 : isWeakened ? 0.8 : 1;

    // Pulsing highlight aura
    if (isHighlighted || isSelected || isHovered) {
      const pulseR = r + (5 + pulseWave * 4.5) * scaleComp;
      ctx.save();
      ctx.strokeStyle = isSelected
        ? theme.overlays.selectionRing
        : isHighlighted
          ? '#38bdf8'
          : theme.overlays.hoverRing;
      ctx.lineWidth = 2.4 * scaleComp;
      ctx.globalAlpha = 0.45 + pulseWave * 0.4;
      ctx.beginPath();
      ctx.arc(x, y, pulseR, 0, Math.PI * 2);
      ctx.stroke();

      ctx.fillStyle = ctx.strokeStyle;
      ctx.globalAlpha = 0.14;
      ctx.beginPath();
      ctx.arc(x, y, pulseR, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // Soft drop shadow halo
    ctx.fillStyle = 'rgba(0, 0, 0, 0.32)';
    ctx.beginPath();
    ctx.arc(x + 1.2 * scaleComp, y + 1.8 * scaleComp, r + 1.2 * scaleComp, 0, Math.PI * 2);
    ctx.fill();

    // Shape per pin kind
    ctx.fillStyle = style.fill;
    ctx.strokeStyle = style.stroke;
    ctx.lineWidth = 1.8 * scaleComp;
    if (isWeakened) ctx.setLineDash([4 * scaleComp, 3 * scaleComp]);
    if (isSevered) ctx.setLineDash([3 * scaleComp, 5 * scaleComp]);

    if (pin.kind === 'catastrophe') {
      // Warning triangle
      ctx.beginPath();
      ctx.moveTo(x, y - r * 1.15);
      ctx.lineTo(x + r * 1.08, y + r * 0.88);
      ctx.lineTo(x - r * 1.08, y + r * 0.88);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    } else if (pin.kind === 'event') {
      // Diamond emblem
      ctx.beginPath();
      ctx.moveTo(x, y - r * 1.15);
      ctx.lineTo(x + r * 1.05, y);
      ctx.lineTo(x, y + r * 1.15);
      ctx.lineTo(x - r * 1.05, y);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    } else if (pin.kind === 'portal_event') {
      // Concentric arcane vortex badge
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.strokeStyle = '#a855f7';
      ctx.lineWidth = 1.4 * scaleComp;
      ctx.beginPath();
      ctx.arc(x, y, r * 1.32, 0, Math.PI * 2);
      ctx.stroke();
    } else {
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    ctx.setLineDash([]);

    // Inner glyph
    ctx.strokeStyle = style.glyphColor;
    ctx.fillStyle = style.glyphColor;
    ctx.lineCap = 'round';
    ctx.lineWidth = 1.6 * scaleComp;

    if (pin.kind === 'battle') {
      const s = r * 0.44;
      ctx.beginPath();
      ctx.moveTo(x - s, y - s);
      ctx.lineTo(x + s, y + s);
      ctx.moveTo(x + s, y - s);
      ctx.lineTo(x - s, y + s);
      ctx.stroke();
    } else if (pin.kind === 'catastrophe') {
      ctx.beginPath();
      ctx.moveTo(x, y - r * 0.42);
      ctx.lineTo(x, y + r * 0.16);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(x, y + r * 0.45, 1.35 * scaleComp, 0, Math.PI * 2);
      ctx.fill();
    } else if (pin.kind === 'person') {
      ctx.beginPath();
      ctx.arc(x, y - r * 0.22, r * 0.24, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(x, y + r * 0.46, r * 0.42, Math.PI * 1.15, Math.PI * 1.85);
      ctx.stroke();
    } else if (pin.kind === 'rumor') {
      ctx.font = `700 ${Math.round(r * 1.15)}px ${theme.typography.sansFamily}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('?', x, y + 0.5 * scaleComp);
    } else if (pin.kind === 'portal_event') {
      const s = r * 0.52;
      ctx.beginPath();
      ctx.moveTo(x, y - s);
      ctx.lineTo(x, y + s);
      ctx.moveTo(x - s, y);
      ctx.lineTo(x + s, y);
      ctx.stroke();
    } else {
      ctx.beginPath();
      ctx.arc(x, y, r * 0.28, 0, Math.PI * 2);
      ctx.fill();
    }

    // Erosion severed fracture slash
    if (isSevered) {
      ctx.strokeStyle = theme.isDark ? '#f87171' : '#991b1b';
      ctx.lineWidth = 1.9 * scaleComp;
      ctx.beginPath();
      ctx.moveTo(x - r * 1.15, y + r * 0.85);
      ctx.lineTo(x + r * 1.15, y - r * 0.85);
      ctx.stroke();
    }

    ctx.restore();
  }
}

/* -------------------------------------------------------------------------- */
/* 8. Lightweight Collision-Aware Cartographic Labels                         */
/* -------------------------------------------------------------------------- */

function drawRuntimeLabels(
  ctx: CanvasRenderingContext2D,
  evaluated: EvaluatedWorldState,
  places: readonly RuntimePlacePoint[],
  theme: ThemeTokens,
  viewport: ViewportTransform,
  layerVisibility: WorldMapLayerMask,
): void {
  const safeScale = Math.max(0.25, viewport.scale);
  const visible = getVisibleWorldBounds(viewport);
  const placedBoxes: Array<[number, number, number, number]> = [];
  const activePinPlaceIds = new Set<string>();
  const activePinCoords: Array<[number, number]> = [];

  const overlaps = (box: [number, number, number, number]): boolean => {
    for (let i = 0; i < placedBoxes.length; i += 1) {
      const b = placedBoxes[i];
      if (box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1]) {
        return true;
      }
    }
    return false;
  };

  const paintLabel = (
    text: string,
    x: number,
    y: number,
    screenFontPx: number,
    color: string,
    weight: string,
    serif: boolean,
    alpha = 0.96,
  ): void => {
    if (!text.trim()) return;
    if (x < visible[0] - 120 || x > visible[2] + 120 || y < visible[1] - 60 || y > visible[3] + 60) {
      return;
    }
    const worldPx = screenFontPx / safeScale;
    const estW = text.length * worldPx * 0.78;
    const estH = worldPx * 1.15;
    const box: [number, number, number, number] = [
      x - estW * 0.52,
      y - estH * 0.55,
      x + estW * 0.52,
      y + estH * 0.55,
    ];
    if (overlaps(box)) return;
    placedBoxes.push(box);

    ctx.save();
    ctx.font = `${weight} ${worldPx}px ${serif ? theme.typography.serifFamily : theme.typography.sansFamily}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = theme.typography.haloColor;
    ctx.lineWidth = (theme.typography.haloWidth * 0.95) / safeScale;
    ctx.strokeText(text, x, y);
    ctx.fillStyle = color;
    ctx.fillText(text, x, y);
    ctx.restore();
  };

  // 1. High-importance active pins get label priority
  if (layerVisibility.pins) {
    for (let i = 0; i < evaluated.pins.length; i += 1) {
      const pin = evaluated.pins[i];
      if (!pin.coord) continue;
      if (pin.placeId !== undefined) {
        activePinPlaceIds.add(pin.placeId);
      }
      activePinCoords.push(pin.coord);
      const offset = (14 + pin.importance * 1.6) / safeScale;
      paintLabel(
        pin.title,
        pin.coord[0],
        pin.coord[1] + offset,
        11.5,
        theme.isDark ? '#f8fafc' : '#1f160c',
        '600',
        false,
        0.95,
      );
    }
  }

  // 2. Places (capitals & cities first; deduplicate places covered by an active pin at same placeId or < 12px)
  if (layerVisibility.places) {
    const orderedPlaces = [...places].sort((a, b) => {
      const score = (k?: string) => (k === 'capital' ? 3 : k === 'city' || k === 'fortress' ? 2 : 1);
      return score(b.kind) - score(a.kind);
    });
    for (let i = 0; i < orderedPlaces.length; i += 1) {
      const p = orderedPlaces[i];
      const coveredByPin =
        layerVisibility.pins &&
        (activePinPlaceIds.has(p.placeId) ||
          activePinCoords.some((pc) => dist(p.coord, pc) < 12));
      if (coveredByPin) continue;

      const isCap = p.kind === 'capital';
      paintLabel(
        p.name,
        p.coord[0],
        p.coord[1] - 11 / safeScale,
        isCap ? 12.5 : 11,
        theme.typography.settlementColor,
        isCap ? '700' : '600',
        theme.id === 'parchment-fantasy',
        0.96,
      );
    }
  }

  // 3. Regions (with controlling faction subtitle when clear)
  if (evaluated.baseMap) {
    for (let i = 0; i < evaluated.baseMap.regions.length; i += 1) {
      const reg = evaluated.baseMap.regions[i];
      const terr = evaluated.territoryByRegionId[reg.regionId];
      const title =
        terr && terr.factionName && !terr.dissolved
          ? `${reg.name} · ${terr.factionName}`
          : reg.name;
      paintLabel(
        title,
        reg.center[0],
        reg.center[1],
        13.5,
        theme.isDark ? theme.typography.realmColor : theme.typography.regionColor,
        '700',
        true,
        0.86,
      );
    }
  }
}

/* -------------------------------------------------------------------------- */
/* 9. Stateful 60 FPS Runtime Map Renderer                                    */
/* -------------------------------------------------------------------------- */

export class RuntimeMapRenderer {
  private baseCacheCanvas: HTMLCanvasElement | null = null;
  private baseCacheKey = '';
  private baseCacheBuildCount = 0;
  private frameCount = 0;
  private worldGeomCache = new WeakMap<BaseMapDocument, CachedWorldGeometry>();
  private grainTiles = new Map<RuntimeThemeMode, HTMLCanvasElement | null>();

  public getStats(): RuntimeRendererStats {
    return {
      baseCacheBuildCount: this.baseCacheBuildCount,
      frameCount: this.frameCount,
      lastBaseCacheKey: this.baseCacheKey,
    };
  }

  public getWorldGeometry(baseMap: BaseMapDocument): CachedWorldGeometry {
    const existing = this.worldGeomCache.get(baseMap);
    if (existing) return existing;

    const renderScene = isWmsBaseMapGeometry(baseMap.geometry)
      ? buildRenderScene(baseMap.geometry.document)
      : null;
    const regionPolygons = extractOrSynthesizeRegionPolygons(baseMap);
    const regionBBoxes = new Map<string, [number, number, number, number]>();
    for (const rid of Object.keys(regionPolygons)) {
      const bbox = computeMultiPolygonBBox(regionPolygons[rid].polygons);
      if (bbox) regionBBoxes.set(rid, bbox);
    }

    const entry: CachedWorldGeometry = {
      baseMap,
      renderScene,
      regionPolygons,
      regionBBoxes,
    };
    this.worldGeomCache.set(baseMap, entry);
    return entry;
  }

  private getGrainTile(themeMode: RuntimeThemeMode): HTMLCanvasElement | null {
    if (!this.grainTiles.has(themeMode)) {
      this.grainTiles.set(themeMode, createProceduralGrainTile(themeMode === 'dark'));
    }
    return this.grainTiles.get(themeMode) ?? null;
  }

  /**
   * Builds or reuses the Layer 0 static base-map offscreen canvas.
   * Keyed STRICTLY on static base-map identity + theme + static base layer flags + cache scale.
   * NEVER invalidated by `tick`, `territories`, `terrainMutations`, `routes`, or `pins`!
   */
  private ensureLayer0Cache(
    baseMap: BaseMapDocument,
    worldGeom: CachedWorldGeometry,
    themeMode: RuntimeThemeMode,
    theme: ThemeTokens,
    mask: WorldMapLayerMask,
    dpr: number,
  ): HTMLCanvasElement | null {
    if (typeof document === 'undefined') return null;

    const w = Math.max(1, baseMap.bounds.width);
    const h = Math.max(1, baseMap.bounds.height);
    const maxScaleX = MAX_CACHE_DIMENSION / w;
    const maxScaleY = MAX_CACHE_DIMENSION / h;
    const cacheScale = clamp(Math.max(dpr, 1.5), 1, Math.min(2, maxScaleX, maxScaleY));
    const bucket = Math.round(cacheScale * 4) / 4;

    const staticMaskBits = (mask.terrain ? 1 : 0) | (mask.grid ? 2 : 0);
    const geomRev = worldGeom.renderScene ? `wms:${worldGeom.renderScene.revision}` : 'synth';
    const key = `${baseMap.mapId}|${baseMap.worldKey ?? 'main'}|${w}x${h}|${geomRev}|${themeMode}|${staticMaskBits}|${bucket}`;

    if (this.baseCacheCanvas && this.baseCacheKey === key) {
      return this.baseCacheCanvas;
    }

    const canvas = this.baseCacheCanvas ?? document.createElement('canvas');
    const targetW = Math.max(1, Math.round(w * bucket));
    const targetH = Math.max(1, Math.round(h * bucket));
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    ctx.setTransform(bucket, 0, 0, bucket, 0, 0);
    ctx.clearRect(0, 0, w, h);

    if (worldGeom.renderScene) {
      const baseVis: LayerVisibility = {
        terrain: mask.terrain,
        biomes: mask.terrain,
        water: mask.terrain,
        realms: false, // Dynamic Layer 2 handles all temporal faction borders!
        routes: false, // Dynamic Layer 3 handles all temporal routes!
        settlements: false,
        labels: false,
        annotations: false,
        grid: mask.grid,
        decorations: false,
      };
      renderBaseLayersToContext(
        ctx,
        worldGeom.renderScene,
        theme,
        baseVis,
        'theme',
        this.getGrainTile(themeMode),
      );
    } else {
      renderSyntheticBaseMapToContext(
        ctx,
        baseMap,
        worldGeom.regionPolygons,
        theme,
        mask,
        this.getGrainTile(themeMode),
      );
    }

    this.baseCacheCanvas = canvas;
    this.baseCacheKey = key;
    this.baseCacheBuildCount += 1;
    return canvas;
  }

  /**
   * Precision hit-testing in logical world space.
   * Priority strictly obeys: pin > place > route > region.
   * Operates exclusively on the spoiler-filtered `EvaluatedWorldState`.
   */
  public hitTest(
    worldPoint: [number, number],
    evaluated: EvaluatedWorldState,
    viewportScale: number,
    layerVisibility: WorldMapLayerMask,
    bindings?: MapBindingTable,
  ): RuntimeHitResult | null {
    const safeScale = Math.max(0.25, viewportScale);
    const scaleComp = clamp(1 / Math.pow(safeScale, 0.35), 0.55, 1.35);

    // 1. Pins (highest priority)
    if (layerVisibility.pins) {
      let bestPin: ResolvedActivityPin | null = null;
      let bestDist = Infinity;
      for (let i = 0; i < evaluated.pins.length; i += 1) {
        const pin = evaluated.pins[i];
        if (!pin.coord) continue;
        const importance = clamp(Math.round(pin.importance || 1), 1, 5);
        const hitRadius = Math.max(14 / safeScale, (10 + importance * 1.8) * scaleComp);
        const d = dist(worldPoint, pin.coord);
        if (d <= hitRadius && d < bestDist) {
          bestDist = d;
          bestPin = pin;
        }
      }
      if (bestPin && bestPin.coord) {
        return { kind: 'pin', pin: bestPin, coord: [bestPin.coord[0], bestPin.coord[1]] };
      }
    }

    // 2. Places
    if (layerVisibility.places) {
      const places = collectResolvedPlaces(evaluated, bindings);
      let bestPlace: RuntimePlacePoint | null = null;
      let bestDist = Infinity;
      const hitRadius = Math.max(12 / safeScale, 10 * scaleComp);
      for (let i = 0; i < places.length; i += 1) {
        const place = places[i];
        const d = dist(worldPoint, place.coord);
        if (d <= hitRadius && d < bestDist) {
          bestDist = d;
          bestPlace = place;
        }
      }
      if (bestPlace) {
        return { kind: 'place', place: bestPlace, coord: [bestPlace.coord[0], bestPlace.coord[1]] };
      }
    }

    // 3. Routes
    if (layerVisibility.routes) {
      let bestRoute: ResolvedRoute | null = null;
      let bestDist = Infinity;
      const hitThreshold = Math.max(9 / safeScale, 8 * scaleComp);
      for (let i = 0; i < evaluated.routes.length; i += 1) {
        const route = evaluated.routes[i];
        if (route.polyline.length < 2) continue;
        const testPts =
          route.kind === 'air_lane' ? liftAirLaneCurve(route.polyline) : route.polyline;
        const d = distanceToPolyline(worldPoint, testPts);
        if (d <= hitThreshold && d < bestDist) {
          bestDist = d;
          bestRoute = route;
        }
      }
      if (bestRoute) {
        return { kind: 'route', route: bestRoute, coord: [worldPoint[0], worldPoint[1]] };
      }
    }

    // 4. Regions
    if (evaluated.baseMap) {
      const worldGeom = this.getWorldGeometry(evaluated.baseMap);
      for (let i = 0; i < evaluated.baseMap.regions.length; i += 1) {
        const reg = evaluated.baseMap.regions[i];
        const geom = worldGeom.regionPolygons[reg.regionId];
        if (!geom || geom.polygons.length === 0) continue;
        const bbox = worldGeom.regionBBoxes.get(reg.regionId);
        if (
          bbox &&
          (worldPoint[0] < bbox[0] ||
            worldPoint[0] > bbox[2] ||
            worldPoint[1] < bbox[1] ||
            worldPoint[1] > bbox[3])
        ) {
          continue;
        }
        for (let p = 0; p < geom.polygons.length; p += 1) {
          if (pointInPolygonWithHoles(worldPoint, geom.polygons[p])) {
            return {
              kind: 'region',
              regionId: reg.regionId,
              regionName: reg.name,
              territory: evaluated.territoryByRegionId[reg.regionId],
              coord: [worldPoint[0], worldPoint[1]],
            };
          }
        }
      }
    }

    return null;
  }

  /**
   * Computes world-space bounding box for a region or faction (used by `focusTarget`).
   */
  public computeRegionBounds(
    baseMap: BaseMapDocument,
    regionIds: readonly string[],
  ): [number, number, number, number] | null {
    const worldGeom = this.getWorldGeometry(baseMap);
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < regionIds.length; i += 1) {
      const bbox = worldGeom.regionBBoxes.get(regionIds[i]);
      if (bbox) {
        if (bbox[0] < minX) minX = bbox[0];
        if (bbox[1] < minY) minY = bbox[1];
        if (bbox[2] > maxX) maxX = bbox[2];
        if (bbox[3] > maxY) maxY = bbox[3];
      } else {
        const reg = baseMap.regions.find((r) => r.regionId === regionIds[i]);
        if (reg) {
          if (reg.center[0] - 80 < minX) minX = reg.center[0] - 80;
          if (reg.center[1] - 80 < minY) minY = reg.center[1] - 80;
          if (reg.center[0] + 80 > maxX) maxX = reg.center[0] + 80;
          if (reg.center[1] + 80 > maxY) maxY = reg.center[1] + 80;
        }
      }
    }
    return Number.isFinite(minX) ? [minX, minY, maxX, maxY] : null;
  }

  /**
   * Renders a full 60 FPS frame onto the foreground Canvas 2D surface.
   */
  public render(canvas: HTMLCanvasElement, options: RuntimeRenderOptions): void {
    const { evaluated, viewport, themeMode, layerVisibility, bindings } = options;
    const theme = resolveRuntimeThemeTokens(themeMode);
    const dpr = clamp(
      options.devicePixelRatio ?? (typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1),
      1,
      3,
    );

    const vw = Math.max(1, Math.round(viewport.viewportWidth));
    const vh = Math.max(1, Math.round(viewport.viewportHeight));
    const backingW = Math.round(vw * dpr);
    const backingH = Math.round(vh * dpr);
    if (canvas.width !== backingW || canvas.height !== backingH) {
      canvas.width = backingW;
      canvas.height = backingH;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    this.frameCount += 1;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, vw, vh);

    // Seamless outer ocean backdrop
    ctx.fillStyle = theme.ocean.deep;
    ctx.fillRect(0, 0, vw, vh);

    const baseMap = evaluated.baseMap;
    if (!baseMap) return;

    const worldGeom = this.getWorldGeometry(baseMap);
    const cachedBase = this.ensureLayer0Cache(
      baseMap,
      worldGeom,
      themeMode,
      theme,
      layerVisibility,
      dpr,
    );

    const safeScale = Math.max(0.25, viewport.scale);
    const scaleComp = clamp(1 / Math.pow(safeScale, 0.34), 0.55, 1.32);
    const highlightedSet = options.highlightedEntityIds ?? new Set<string>();
    const nowMs = options.nowMs ?? 0;

    const selectedRegionId =
      options.selectedHit?.kind === 'region' ? options.selectedHit.regionId : null;
    const hoveredRegionId =
      options.hoveredHit?.kind === 'region' ? options.hoveredHit.regionId : null;
    const selectedRouteId =
      options.selectedHit?.kind === 'route' ? options.selectedHit.route.routeId : null;
    const hoveredRouteId =
      options.hoveredHit?.kind === 'route' ? options.hoveredHit.route.routeId : null;
    const selectedPlaceId =
      options.selectedHit?.kind === 'place' ? options.selectedHit.place.placeId : null;
    const hoveredPlaceId =
      options.hoveredHit?.kind === 'place' ? options.hoveredHit.place.placeId : null;
    const selectedPinId =
      options.selectedHit?.kind === 'pin' ? options.selectedHit.pin.pinId : null;
    const hoveredPinId =
      options.hoveredHit?.kind === 'pin' ? options.hoveredHit.pin.pinId : null;

    ctx.save();
    ctx.translate(viewport.tx, viewport.ty);
    ctx.scale(viewport.scale, viewport.scale);

    // Layer 0: Single fast `drawImage` blit from offscreen base-map cache
    if (cachedBase) {
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(cachedBase, 0, 0, baseMap.bounds.width, baseMap.bounds.height);
    } else if (worldGeom.renderScene) {
      renderBaseLayersToContext(
        ctx,
        worldGeom.renderScene,
        theme,
        {
          terrain: layerVisibility.terrain,
          biomes: layerVisibility.terrain,
          water: layerVisibility.terrain,
          realms: false,
          routes: false,
          settlements: false,
          labels: false,
          annotations: false,
          grid: layerVisibility.grid,
          decorations: false,
        },
        'theme',
        null,
      );
    } else {
      renderSyntheticBaseMapToContext(
        ctx,
        baseMap,
        worldGeom.regionPolygons,
        theme,
        layerVisibility,
        null,
      );
    }

    // Layer 2 (Pass 1): Political territory fills
    if (layerVisibility.territories) {
      drawTerritoriesLayer(
        ctx,
        evaluated,
        worldGeom,
        theme,
        highlightedSet,
        selectedRegionId,
        hoveredRegionId,
        scaleComp,
        'fills',
      );
    }

    // Layer 1: Active terrain mutations (all 11 ops)
    if (layerVisibility.terrainMutations && evaluated.activeTerrainMutations.length > 0) {
      for (let i = 0; i < evaluated.activeTerrainMutations.length; i += 1) {
        drawTerrainMutationOp(
          ctx,
          evaluated.activeTerrainMutations[i],
          worldGeom,
          theme,
          scaleComp,
        );
      }
    }

    // Layer 2 (Pass 2): Crisp political borders & highlighted faction perimeter glow
    if (layerVisibility.territories) {
      drawTerritoriesLayer(
        ctx,
        evaluated,
        worldGeom,
        theme,
        highlightedSet,
        selectedRegionId,
        hoveredRegionId,
        scaleComp,
        'borders',
      );
    }

    // Layer 3: Routes & infrastructure (all 8 kinds, exact arc-length progress slicing)
    if (layerVisibility.routes) {
      drawRoutesLayer(
        ctx,
        evaluated.routes,
        theme,
        highlightedSet,
        selectedRouteId,
        hoveredRouteId,
        scaleComp,
      );
    }

    // Draft interactive route preview (when user is proposing a new railway/route)
    if (options.draftRoutePoints && options.draftRoutePoints.length >= 1) {
      ctx.save();
      ctx.strokeStyle = theme.routes.buildingColor;
      ctx.lineWidth = 2.4 * scaleComp;
      ctx.setLineDash([6 * scaleComp, 4 * scaleComp]);
      if (options.draftRoutePoints.length >= 2) {
        tracePolyline(ctx, options.draftRoutePoints);
        ctx.stroke();
      }
      ctx.setLineDash([]);
      for (const [dx, dy] of options.draftRoutePoints) {
        ctx.fillStyle = theme.routes.buildingColor;
        ctx.strokeStyle = theme.typography.haloColor;
        ctx.lineWidth = 1.6 * scaleComp;
        ctx.beginPath();
        ctx.arc(dx, dy, 4.8 * scaleComp, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      ctx.restore();
    }

    // Layer 4a: Base & bound places
    const resolvedPlaces = collectResolvedPlaces(evaluated, bindings);
    if (layerVisibility.places) {
      drawPlacesLayer(
        ctx,
        resolvedPlaces,
        theme,
        highlightedSet,
        selectedPlaceId,
        hoveredPlaceId,
        scaleComp,
      );
    }

    // Layer 4b: Activity pins
    if (layerVisibility.pins) {
      drawActivityPinsLayer(
        ctx,
        evaluated.pins,
        theme,
        highlightedSet,
        selectedPinId,
        hoveredPinId,
        scaleComp,
        nowMs,
      );
    }

    // Focus target expanding beacon pulse
    if (options.focusPulse && nowMs < options.focusPulse.expiresAtMs) {
      const dur = Math.max(1, options.focusPulse.expiresAtMs - options.focusPulse.startedAtMs);
      const t = clamp((nowMs - options.focusPulse.startedAtMs) / dur, 0, 1);
      const [fx, fy] = options.focusPulse.coord;
      const ringR = (14 + t * 44) * scaleComp;
      ctx.save();
      ctx.strokeStyle = theme.overlays.selectionRing;
      ctx.lineWidth = (3.2 * (1 - t * 0.6)) * scaleComp;
      ctx.globalAlpha = 1 - t;
      ctx.beginPath();
      ctx.arc(fx, fy, ringR, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    // Cartographic labels
    if (layerVisibility.labels) {
      drawRuntimeLabels(ctx, evaluated, resolvedPlaces, theme, viewport, layerVisibility);
    }

    ctx.restore();

    // Screen-space decorations (vignette, compass rose, scale bar)
    if (layerVisibility.decorations) {
      drawMapFrameAndVignette(ctx, vw, vh, theme, { vignette: true, frame: false });

      const safeLeft = Math.max(0, options.safeInsets?.left ?? 10);
      const safeRight = Math.max(0, options.safeInsets?.right ?? 10);
      const safeBottom = Math.max(0, options.safeInsets?.bottom ?? 58);

      const availW = Math.max(140, vw - safeLeft - safeRight);
      const compact = vw < 520;
      const compassR = compact ? 14 : 20;
      const leftMargin = safeLeft + (compact ? 10 : 16);
      const bottomEdge = vh - safeBottom;
      const compassCx = leftMargin + compassR * 1.3;
      const compassCy = bottomEdge - 12 - compassR * 1.3;

      drawCompassRose(ctx, compassCx, compassCy, compassR, theme);
      if (vw >= 340) {
        const metrics = computeScaleBarMetrics(
          viewport.scale,
          2.5,
          'km',
          Math.min(132, availW * 0.24),
        );
        drawScaleBar(ctx, compassCx + compassR * 1.4 + 12, bottomEdge - 22, metrics, theme);
      }
    }
  }

  /**
   * Releases all offscreen GPU/bitmap buffers to prevent memory leaks when unmounting.
   */
  public dispose(): void {
    if (this.baseCacheCanvas) {
      this.baseCacheCanvas.width = 0;
      this.baseCacheCanvas.height = 0;
      this.baseCacheCanvas = null;
    }
    this.baseCacheKey = '';
    for (const tile of this.grainTiles.values()) {
      if (tile) {
        tile.width = 0;
        tile.height = 0;
      }
    }
    this.grainTiles.clear();
  }
}

export { pointInPolygon };
