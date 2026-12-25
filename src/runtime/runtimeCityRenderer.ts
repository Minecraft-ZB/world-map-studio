/**
 * World Map Studio — Lean Offline Runtime City Street Layout Renderer
 * (`src/runtime/runtimeCityRenderer.ts`)
 *
 * 100% pure TypeScript, ZERO `organicCityEngine` / `drawStreetLayout` / React, nonzero fill rule only.
 * Renders `StreetLayoutScene` with true 3-Tier Zoom LOD (1x–24x):
 *   - LOD 1 (`scale < 1.25`): Ground, index micro-contours, waterways, farm/block fills,
 *     major arterials/streets/rail, bridges, fortification walls/gates, landmark footprints & district titles.
 *   - LOD 2 (`1.25 <= scale < 3.2`): Adds L4 alleys/passages/dirt paths, piers, crisp block roof outlines,
 *     stored building silhouettes, landmark wings/courtyards & tree canopies.
 *   - LOD 3 (`scale >= 3.2`): Adds dense perimeter/courtyard pitched roofs (lit/shaded facets, ridge lines,
 *     eaves, SE drop shadows), striped market stalls, multi-lobe park trees, water ripples & landmark/street labels.
 */

import type {
  StreetBlockKind,
  StreetBlockZone,
  StreetBuildingFootprint,
  StreetLayoutScene,
  StreetSegment,
  StreetWallRing,
  ThemeTokens,
} from '../schema/engine-contract';
import type { BBox, Vec2 } from '../schema/types';

export type RuntimeCityLodTier = 1 | 2 | 3;

export interface RenderRuntimeCityOptions {
  sceneWidth: number;
  sceneHeight: number;
  viewportScale: number;
  visibleBounds?: BBox;
  showLabels?: boolean;
}

interface CityPalette {
  ground: string;
  outerMeadow: string;
  waterFill: string;
  waterStroke: string;
  waterRipple: string;
  moatFill: string;
  pierFill: string;
  pierStroke: string;
  bridgeDeck: string;
  bridgeParapet: string;
  blockFill: Record<StreetBlockKind, string>;
  blockStroke: string;
  courtyardFill: string;
  roofLit: string;
  roofShade: string;
  roofNoble: string;
  roofSlum: string;
  roofCommercial: string;
  roofWorkshop: string;
  roofRidge: string;
  roofStroke: string;
  roofShadow: string;
  roadCasing: string;
  roadArterial: string;
  roadStreet: string;
  roadAlley: string;
  railColor: string;
  wallOuter: string;
  wallCore: string;
  wallCrest: string;
  gateFill: string;
  treeFill: string;
  treeLight: string;
  treeStroke: string;
  contourMinor: string;
  contourIndex: string;
  labelInk: string;
  labelHalo: string;
}

export function resolveRuntimeCityLodTier(scale: number): RuntimeCityLodTier {
  const s = Number.isFinite(scale) && scale > 0 ? scale : 1;
  if (s >= 3.2) return 3;
  if (s >= 1.25) return 2;
  return 1;
}

function isUnderworldLayout(layout: StreetLayoutScene): boolean {
  const role = (layout.tierMeta?.role ?? '').toLowerCase();
  const id = (layout.tierMeta?.layerId ?? '').toLowerCase();
  return (
    role === 'underworld' ||
    id.includes('subterranean') ||
    id.includes('underworld') ||
    (layout.tierMeta?.zIndex ?? 0) < 0
  );
}

export function getRuntimeCityGroundColor(
  theme: ThemeTokens,
  layout?: StreetLayoutScene | null,
): string {
  if (layout && isUnderworldLayout(layout)) {
    return '#181520';
  }
  if (layout?.groundTint && layout.groundTint.trim().length > 0 && !theme.isDark) {
    return layout.groundTint;
  }
  if (theme.id === 'dark-tactical') return '#15202e';
  if (theme.id === 'modern-atlas') return '#ebe6d8';
  if (theme.id === 'tracing-overlay') return '#f5f2ea';
  return '#efe3ca';
}

function resolveCityPalette(theme: ThemeTokens, layout: StreetLayoutScene): CityPalette {
  const dark = theme.isDark || isUnderworldLayout(layout);
  if (dark) {
    return {
      ground: isUnderworldLayout(layout) ? '#181520' : '#15202e',
      outerMeadow: isUnderworldLayout(layout) ? '#14111b' : '#192735',
      waterFill: '#12314a',
      waterStroke: '#38bdf8',
      waterRipple: 'rgba(125, 211, 252, 0.25)',
      moatFill: '#102a42',
      pierFill: '#473a2d',
      pierStroke: '#8c7258',
      bridgeDeck: '#475569',
      bridgeParapet: '#94a3b8',
      blockFill: {
        core: '#2c3a4c',
        commercial: '#333b4a',
        residential: '#263344',
        workshop: '#2f333d',
        farm: '#1f332c',
        dock: '#253445',
        plaza: '#384659',
        park: '#1e3830',
      },
      blockStroke: 'rgba(148, 163, 184, 0.28)',
      courtyardFill: '#213a33',
      roofLit: '#54667d',
      roofShade: '#354558',
      roofNoble: '#5d5278',
      roofSlum: '#444c59',
      roofCommercial: '#6e5248',
      roofWorkshop: '#4c5563',
      roofRidge: '#94a3b8',
      roofStroke: '#1e293b',
      roofShadow: 'rgba(2, 6, 18, 0.45)',
      roadCasing: '#0c131d',
      roadArterial: '#475970',
      roadStreet: '#38475c',
      roadAlley: '#2c394b',
      railColor: '#94a3b8',
      wallOuter: '#0f172a',
      wallCore: '#64748b',
      wallCrest: '#cbd5e1',
      gateFill: '#d97706',
      treeFill: '#2a5646',
      treeLight: '#3c755e',
      treeStroke: '#153127',
      contourMinor: 'rgba(148, 163, 184, 0.14)',
      contourIndex: 'rgba(148, 163, 184, 0.28)',
      labelInk: '#e2e8f0',
      labelHalo: 'rgba(9, 15, 28, 0.9)',
    };
  }

  return {
    ground: getRuntimeCityGroundColor(theme, layout),
    outerMeadow: theme.id === 'modern-atlas' ? '#dfe6cf' : '#e6ddc0',
    waterFill: theme.water.lakeFill,
    waterStroke: theme.water.lakeStroke,
    waterRipple: 'rgba(255, 255, 255, 0.34)',
    moatFill: '#9ec0c8',
    pierFill: '#a8845c',
    pierStroke: '#5d4227',
    bridgeDeck: '#d8cbb4',
    bridgeParapet: '#6b533b',
    blockFill: {
      core: '#dfc9a6',
      commercial: '#e3c4a4',
      residential: '#e5d4b7',
      workshop: '#d5c7b2',
      farm: '#d7dca8',
      dock: '#d6cbb8',
      plaza: '#ebe0c9',
      park: '#bfd0a2',
    },
    blockStroke: 'rgba(96, 70, 44, 0.3)',
    courtyardFill: '#c7d5a7',
    roofLit: '#c9855a',
    roofShade: '#9a5f3d',
    roofNoble: '#88687e',
    roofSlum: '#a6947e',
    roofCommercial: '#c4724d',
    roofWorkshop: '#8f8476',
    roofRidge: '#f2e4cc',
    roofStroke: '#553a24',
    roofShadow: 'rgba(58, 39, 20, 0.26)',
    roadCasing: '#6c5238',
    roadArterial: '#f5ecda',
    roadStreet: '#f2e7d3',
    roadAlley: '#eadec7',
    railColor: '#43301f',
    wallOuter: '#4c3826',
    wallCore: '#b8a890',
    wallCrest: '#e6dbc8',
    gateFill: '#8d5b34',
    treeFill: '#7a9566',
    treeLight: '#9cb582',
    treeStroke: '#465c39',
    contourMinor: 'rgba(110, 82, 48, 0.16)',
    contourIndex: 'rgba(110, 82, 48, 0.32)',
    labelInk: theme.typography.settlementColor,
    labelHalo: theme.typography.haloColor,
  };
}

function hashStr(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function signedArea(ring: readonly Vec2[]): number {
  const n = ring.length;
  if (n < 3) return 0;
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    const a = ring[i];
    const b = ring[(i + 1) % n];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum * 0.5;
}

function ringCentroid(ring: readonly Vec2[]): Vec2 {
  const n = ring.length;
  if (n === 0) return [0, 0];
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < n; i += 1) {
    sx += ring[i][0];
    sy += ring[i][1];
  }
  return [sx / n, sy / n];
}

function ringBBox(ring: readonly Vec2[]): BBox {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < ring.length; i += 1) {
    const [x, y] = ring[i];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return [minX, minY, maxX, maxY];
}

function boxesOverlap(a: BBox, b: BBox, pad = 0): boolean {
  return !(
    a[2] < b[0] - pad ||
    a[0] > b[2] + pad ||
    a[3] < b[1] - pad ||
    a[1] > b[3] + pad
  );
}

function traceRing(ctx: CanvasRenderingContext2D, ring: readonly Vec2[]): void {
  if (ring.length < 3) return;
  ctx.moveTo(ring[0][0], ring[0][1]);
  for (let i = 1; i < ring.length; i += 1) {
    ctx.lineTo(ring[i][0], ring[i][1]);
  }
  ctx.closePath();
}

function traceOpenPolyline(ctx: CanvasRenderingContext2D, pts: readonly Vec2[]): void {
  if (pts.length < 2) return;
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i += 1) {
    ctx.lineTo(pts[i][0], pts[i][1]);
  }
}

function resolveBlockRoofColor(block: StreetBlockZone, pal: CityPalette): string {
  switch (block.zoneArchetype) {
    case 'noble_wealthy':
    case 'royal_civic':
      return pal.roofNoble;
    case 'slum_tenement':
      return pal.roofSlum;
    case 'commercial_bustling':
      return pal.roofCommercial;
    case 'workshop_harbor':
      return pal.roofWorkshop;
    default:
      break;
  }
  if (block.kind === 'workshop') return pal.roofWorkshop;
  if (block.kind === 'commercial' || block.kind === 'core') return pal.roofCommercial;
  return pal.roofLit;
}

/**
 * Generates lightweight deterministic perimeter pitched-roof house footprints along the
 * street-facing edges of an urban `StreetBlockZone` for LOD 3 close-ups when stored
 * `block.buildings` are absent or sparse (zero `organicCityEngine` dependency).
 */
function synthesizeLeanBlockHouses(
  block: StreetBlockZone,
  pal: CityPalette,
): Array<{ poly: Vec2[]; ridge: [Vec2, Vec2]; color: string }> {
  const ring = block.polygon;
  if (ring.length < 3) return [];
  const area = Math.abs(signedArea(ring));
  if (area < 18) return [];

  const open =
    ring.length > 3 &&
    Math.hypot(ring[0][0] - ring[ring.length - 1][0], ring[0][1] - ring[ring.length - 1][1]) <
      1e-4
      ? ring.slice(0, -1)
      : ring;
  const n = open.length;
  if (n < 3) return [];

  const [cx, cy] = ringCentroid(open);
  const baseColor = resolveBlockRoofColor(block, pal);
  const seed = hashStr(block.id);
  const houses: Array<{ poly: Vec2[]; ridge: [Vec2, Vec2]; color: string }> = [];

  const targetLotW =
    block.zoneArchetype === 'slum_tenement'
      ? 3.8
      : block.zoneArchetype === 'noble_wealthy' || block.zoneArchetype === 'royal_civic'
        ? 7.2
        : 5.0;

  for (let i = 0; i < n; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % n];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const edgeLen = Math.hypot(dx, dy);
    if (edgeLen < 3.6) continue;

    // Unit tangent and inward normal pointing toward block centroid
    const tx = dx / edgeLen;
    const ty = dy / edgeLen;
    let nx = -ty;
    let ny = tx;
    const midX = (a[0] + b[0]) * 0.5;
    const midY = (a[1] + b[1]) * 0.5;
    if ((cx - midX) * nx + (cy - midY) * ny < 0) {
      nx = -nx;
      ny = -ny;
    }

    const toCenterDist = Math.hypot(cx - midX, cy - midY);
    const maxDepth = Math.min(targetLotW * 0.92, toCenterDist * 0.44);
    if (maxDepth < 1.8) continue;

    const count = Math.max(1, Math.min(8, Math.floor((edgeLen - 1.2) / targetLotW)));
    const margin = Math.min(1.2, edgeLen * 0.1);
    const usable = edgeLen - margin * 2;
    if (usable < 2.2) continue;
    const slotW = usable / count;

    for (let k = 0; k < count; k += 1) {
      const gap = Math.min(0.45, slotW * 0.08);
      const s0 = margin + k * slotW + gap;
      const s1 = margin + (k + 1) * slotW - gap;
      if (s1 - s0 < 1.6) continue;

      const vary = 0.78 + (((seed + i * 17 + k * 31) % 30) / 100);
      const depth = Math.max(1.5, Math.min(maxDepth, maxDepth * vary));
      const setback = 0.45;

      const p0: Vec2 = [a[0] + tx * s0 + nx * setback, a[1] + ty * s0 + ny * setback];
      const p1: Vec2 = [a[0] + tx * s1 + nx * setback, a[1] + ty * s1 + ny * setback];
      const p2: Vec2 = [
        a[0] + tx * s1 + nx * (setback + depth),
        a[1] + ty * s1 + ny * (setback + depth),
      ];
      const p3: Vec2 = [
        a[0] + tx * s0 + nx * (setback + depth),
        a[1] + ty * s0 + ny * (setback + depth),
      ];
      const r0: Vec2 = [(p0[0] + p3[0]) * 0.5, (p0[1] + p3[1]) * 0.5];
      const r1: Vec2 = [(p1[0] + p2[0]) * 0.5, (p1[1] + p2[1]) * 0.5];

      houses.push({
        poly: [p0, p1, p2, p3],
        ridge: [r0, r1],
        color: baseColor,
      });
    }
  }

  return houses;
}

function drawPitchedBuilding(
  ctx: CanvasRenderingContext2D,
  poly: readonly Vec2[],
  ridge: readonly [Vec2, Vec2] | null,
  roofColor: string,
  pal: CityPalette,
  lineW: number,
  drawShadowAndRidge: boolean,
): void {
  if (poly.length < 3) return;

  if (drawShadowAndRidge) {
    const sh = Math.max(0.55, lineW * 1.4);
    ctx.beginPath();
    ctx.moveTo(poly[0][0] + sh, poly[0][1] + sh);
    for (let i = 1; i < poly.length; i += 1) {
      ctx.lineTo(poly[i][0] + sh, poly[i][1] + sh);
    }
    ctx.closePath();
    ctx.fillStyle = pal.roofShadow;
    ctx.fill();
  }

  ctx.beginPath();
  traceRing(ctx, poly);
  ctx.fillStyle = roofColor;
  ctx.fill();

  if (drawShadowAndRidge) {
    // Shaded SE roof facet along half of polygon
    if (poly.length >= 4 && ridge) {
      ctx.beginPath();
      ctx.moveTo(ridge[0][0], ridge[0][1]);
      ctx.lineTo(ridge[1][0], ridge[1][1]);
      ctx.lineTo(poly[2][0], poly[2][1]);
      ctx.lineTo(poly[3][0], poly[3][1]);
      ctx.closePath();
      ctx.fillStyle = pal.roofShade;
      ctx.globalAlpha = 0.42;
      ctx.fill();
      ctx.globalAlpha = 1;
    }

    ctx.strokeStyle = pal.roofStroke;
    ctx.lineWidth = lineW;
    ctx.beginPath();
    traceRing(ctx, poly);
    ctx.stroke();

    if (ridge) {
      ctx.strokeStyle = pal.roofRidge;
      ctx.lineWidth = Math.max(0.3, lineW * 0.72);
      ctx.beginPath();
      ctx.moveTo(ridge[0][0], ridge[0][1]);
      ctx.lineTo(ridge[1][0], ridge[1][1]);
      ctx.stroke();
    }
  } else {
    ctx.strokeStyle = pal.roofStroke;
    ctx.lineWidth = lineW;
    ctx.stroke();
  }
}

function buildingRidge(b: StreetBuildingFootprint): [Vec2, Vec2] | null {
  const p = b.polygon;
  if (p.length < 4) return null;
  const e0 = Math.hypot(p[1][0] - p[0][0], p[1][1] - p[0][1]);
  const e1 = Math.hypot(p[2][0] - p[1][0], p[2][1] - p[1][1]);
  if (e0 >= e1) {
    return [
      [(p[0][0] + p[3][0]) * 0.5, (p[0][1] + p[3][1]) * 0.5],
      [(p[1][0] + p[2][0]) * 0.5, (p[1][1] + p[2][1]) * 0.5],
    ];
  }
  return [
    [(p[0][0] + p[1][0]) * 0.5, (p[0][1] + p[1][1]) * 0.5],
    [(p[3][0] + p[2][0]) * 0.5, (p[3][1] + p[2][1]) * 0.5],
  ];
}

function drawWallRing(
  ctx: CanvasRenderingContext2D,
  wall: StreetWallRing,
  pal: CityPalette,
  invScale: number,
  lod: RuntimeCityLodTier,
): void {
  // Optional moat ring
  if (wall.hasMoat && wall.moatOuterRing && wall.moatOuterRing.length >= 3) {
    ctx.save();
    ctx.beginPath();
    traceRing(ctx, wall.moatOuterRing);
    ctx.strokeStyle = pal.moatFill;
    ctx.lineWidth = Math.max(4, wall.thickness * 1.9);
    ctx.lineJoin = 'round';
    ctx.stroke();
    ctx.restore();
  }

  const thickness = Math.max(2.2, wall.thickness);
  const drawPath = (): void => {
    ctx.beginPath();
    if (wall.segments && wall.segments.length > 0) {
      for (let i = 0; i < wall.segments.length; i += 1) {
        traceOpenPolyline(ctx, wall.segments[i]);
      }
    } else if (wall.outerRing.length >= 3) {
      traceRing(ctx, wall.outerRing);
    }
  };

  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  drawPath();
  ctx.strokeStyle = pal.wallOuter;
  ctx.lineWidth = thickness + 1.6 * invScale;
  ctx.stroke();

  drawPath();
  ctx.strokeStyle = pal.wallCore;
  ctx.lineWidth = thickness;
  ctx.stroke();

  if (lod >= 2) {
    drawPath();
    ctx.strokeStyle = pal.wallCrest;
    ctx.lineWidth = Math.max(0.7, thickness * 0.32);
    ctx.stroke();
  }

  // Bastion towers
  if (wall.bastions && wall.bastions.length > 0) {
    const r = Math.max(2.2, thickness * 0.68);
    ctx.fillStyle = pal.wallCore;
    ctx.strokeStyle = pal.wallOuter;
    ctx.lineWidth = Math.max(0.7, 0.9 * invScale);
    for (let i = 0; i < wall.bastions.length; i += 1) {
      const [bx, by] = wall.bastions[i];
      ctx.beginPath();
      ctx.arc(bx, by, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }

  // City gates
  for (let i = 0; i < wall.gates.length; i += 1) {
    const g = wall.gates[i];
    const [gx, gy] = g.position;
    ctx.save();
    ctx.translate(gx, gy);
    ctx.rotate(g.angle);
    const gw = thickness * 1.35;
    const gh = thickness * 1.75;
    ctx.fillStyle = pal.gateFill;
    ctx.strokeStyle = pal.wallOuter;
    ctx.lineWidth = Math.max(0.7, 0.9 * invScale);
    ctx.fillRect(-gw * 0.5, -gh * 0.5, gw, gh);
    ctx.strokeRect(-gw * 0.5, -gh * 0.5, gw, gh);
    ctx.restore();
  }

  ctx.restore();
}

/**
 * Renders a `StreetLayoutScene` cleanly in world coordinates with 3-tier Zoom LOD
 * (`LOD 1` < 1.25, `LOD 2` 1.25..3.2, `LOD 3` >= 3.2) using nonzero fill rule only.
 */
export function renderRuntimeCityLayout(
  ctx: CanvasRenderingContext2D,
  layout: StreetLayoutScene,
  theme: ThemeTokens,
  options: RenderRuntimeCityOptions,
): void {
  const { sceneWidth, sceneHeight, viewportScale, visibleBounds } = options;
  const safeScale = Math.max(0.25, Number.isFinite(viewportScale) ? viewportScale : 1);
  const invScale = Math.max(0.18, Math.min(1.5, 1 / Math.pow(safeScale, 0.45)));
  const lod = resolveRuntimeCityLodTier(safeScale);
  const pal = resolveCityPalette(theme, layout);

  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  // 0. Ground & outer meadow backdrop
  ctx.fillStyle = pal.outerMeadow;
  ctx.fillRect(0, 0, sceneWidth, sceneHeight);

  // 1. Micro-terrain contour lines (LOD 1 index only; LOD 2+ minor + index)
  if (layout.microContours && layout.microContours.length > 0) {
    for (let i = 0; i < layout.microContours.length; i += 1) {
      const level = layout.microContours[i];
      if (lod === 1 && !level.isIndex) continue;
      if (level.polylines.length === 0) continue;
      ctx.beginPath();
      for (let p = 0; p < level.polylines.length; p += 1) {
        traceOpenPolyline(ctx, level.polylines[p]);
      }
      ctx.strokeStyle = level.isIndex ? pal.contourIndex : pal.contourMinor;
      ctx.lineWidth = (level.isIndex ? 1.0 : 0.6) * invScale;
      ctx.stroke();
    }
  }

  // 2. Suburb / farmland zones
  const suburbs = layout.suburbZones ?? [];
  if (suburbs.length > 0) {
    for (let i = 0; i < suburbs.length; i += 1) {
      const z = suburbs[i];
      if (z.polygon.length < 3) continue;
      if (visibleBounds && !boxesOverlap(ringBBox(z.polygon), visibleBounds, 16)) continue;
      ctx.beginPath();
      traceRing(ctx, z.polygon);
      ctx.fillStyle = pal.blockFill[z.kind] ?? pal.outerMeadow;
      ctx.fill();
      if (lod >= 2) {
        ctx.strokeStyle = pal.blockStroke;
        ctx.lineWidth = 0.6 * invScale;
        ctx.stroke();
      }
    }
  }

  // 3. Water features (harbors, rivers, canals, ponds + piers + ripples)
  for (let i = 0; i < layout.waterFeatures.length; i += 1) {
    const wf = layout.waterFeatures[i];
    if (wf.polygon.length >= 3) {
      ctx.beginPath();
      traceRing(ctx, wf.polygon);
      ctx.fillStyle = pal.waterFill;
      ctx.fill();
      ctx.strokeStyle = pal.waterStroke;
      ctx.lineWidth = 1.2 * invScale;
      ctx.stroke();

      // Waterfront wave ripples at LOD 3
      if (lod === 3 && wf.centerline && wf.centerline.length >= 2) {
        ctx.beginPath();
        traceOpenPolyline(ctx, wf.centerline);
        ctx.strokeStyle = pal.waterRipple;
        ctx.lineWidth = 1.1 * invScale;
        ctx.setLineDash([6 * invScale, 8 * invScale]);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }

    // Wooden piers at LOD 2+
    if (lod >= 2 && wf.piers && wf.piers.length > 0) {
      ctx.fillStyle = pal.pierFill;
      ctx.strokeStyle = pal.pierStroke;
      ctx.lineWidth = 0.7 * invScale;
      for (let p = 0; p < wf.piers.length; p += 1) {
        const pier = wf.piers[p];
        if (pier.length < 3) continue;
        ctx.beginPath();
        traceRing(ctx, pier);
        ctx.fill();
        ctx.stroke();
      }
    }
  }

  // 4. Urban blocks + courtyards + LOD 2/3 pitched buildings
  const urbanBlocks = layout.blocks;
  for (let i = 0; i < urbanBlocks.length; i += 1) {
    const blk = urbanBlocks[i];
    if (blk.polygon.length < 3) continue;
    if (visibleBounds && !boxesOverlap(ringBBox(blk.polygon), visibleBounds, 18)) continue;

    ctx.beginPath();
    traceRing(ctx, blk.polygon);
    ctx.fillStyle = pal.blockFill[blk.kind] ?? pal.ground;
    ctx.fill();
    ctx.strokeStyle = pal.blockStroke;
    ctx.lineWidth = (lod === 1 ? 0.55 : 0.75) * invScale;
    ctx.stroke();

    // Open interior courtyard / garden
    if (blk.courtyard && blk.courtyard.length >= 3) {
      ctx.beginPath();
      traceRing(ctx, blk.courtyard);
      ctx.fillStyle = blk.hasCourtyardGarden ? pal.courtyardFill : pal.ground;
      ctx.fill();
    }

    if (blk.kind === 'farm' || blk.kind === 'park' || blk.kind === 'plaza') {
      continue;
    }

    if (lod === 2) {
      // Mid-zoom: crisp stored building silhouettes or perimeter roof band outline
      if (blk.buildings.length > 0) {
        const lineW = Math.max(0.45, 0.6 * invScale);
        for (let b = 0; b < blk.buildings.length; b += 1) {
          const bldg = blk.buildings[b];
          drawPitchedBuilding(
            ctx,
            bldg.polygon,
            null,
            bldg.roofColor ?? resolveBlockRoofColor(blk, pal),
            pal,
            lineW,
            false,
          );
        }
      } else {
        ctx.beginPath();
        traceRing(ctx, blk.polygon);
        ctx.strokeStyle = resolveBlockRoofColor(blk, pal);
        ctx.globalAlpha = 0.72;
        ctx.lineWidth = Math.max(1.2, 2.2 * invScale);
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
    } else if (lod === 3) {
      // Close-up: dense perimeter/courtyard pitched roofs, shadows, shaded facets & ridge lines
      const lineW = Math.max(0.35, 0.55 * invScale);
      if (blk.buildings.length >= 2) {
        for (let b = 0; b < blk.buildings.length; b += 1) {
          const bldg = blk.buildings[b];
          drawPitchedBuilding(
            ctx,
            bldg.polygon,
            buildingRidge(bldg),
            bldg.roofColor ?? resolveBlockRoofColor(blk, pal),
            pal,
            lineW,
            true,
          );
        }
      } else {
        const synth = synthesizeLeanBlockHouses(blk, pal);
        for (let h = 0; h < synth.length; h += 1) {
          drawPitchedBuilding(
            ctx,
            synth[h].poly,
            synth[h].ridge,
            synth[h].color,
            pal,
            lineW,
            true,
          );
        }
      }
    }
  }

  // 5. Streets by hierarchy (LOD 1: arterial/street/rail only; LOD 2+: adds alley/passage/dirt_path)
  const streetOrder = (k: StreetSegment['kind']): number => {
    if (k === 'dirt_path') return 0;
    if (k === 'passage') return 1;
    if (k === 'alley') return 2;
    if (k === 'street') return 3;
    if (k === 'arterial') return 4;
    return 5;
  };
  const visibleStreets = layout.streets
    .filter((st) => {
      if (st.points.length < 2) return false;
      if (lod === 1 && (st.kind === 'alley' || st.kind === 'passage' || st.kind === 'dirt_path')) {
        return false;
      }
      return true;
    })
    .sort((a, b) => streetOrder(a.kind) - streetOrder(b.kind));

  for (let i = 0; i < visibleStreets.length; i += 1) {
    const st = visibleStreets[i];
    const w = Math.max(0.8, st.width);
    if (st.kind === 'rail') {
      ctx.beginPath();
      traceOpenPolyline(ctx, st.points);
      ctx.strokeStyle = pal.railColor;
      ctx.lineWidth = Math.max(1.4, w * 0.7);
      ctx.stroke();
      continue;
    }

    // Road casing
    ctx.beginPath();
    traceOpenPolyline(ctx, st.points);
    ctx.strokeStyle = pal.roadCasing;
    ctx.lineWidth = w + 1.1 * invScale;
    ctx.stroke();

    // Road deck fill
    ctx.beginPath();
    traceOpenPolyline(ctx, st.points);
    ctx.strokeStyle =
      st.kind === 'arterial'
        ? pal.roadArterial
        : st.kind === 'street'
          ? pal.roadStreet
          : pal.roadAlley;
    ctx.lineWidth = Math.max(0.65, w);
    ctx.stroke();
  }

  // 6. Bridges spanning waterways
  for (let i = 0; i < layout.waterFeatures.length; i += 1) {
    const bridges = layout.waterFeatures[i].bridges ?? [];
    for (let b = 0; b < bridges.length; b += 1) {
      const br = bridges[b];
      const bw = Math.max(3, br.width);
      const bl = Math.max(bw * 1.4, br.length ?? bw * 2.2);
      ctx.save();
      ctx.translate(br.position[0], br.position[1]);
      ctx.rotate(br.angle);
      ctx.fillStyle = pal.bridgeDeck;
      ctx.strokeStyle = pal.bridgeParapet;
      ctx.lineWidth = Math.max(0.7, 0.95 * invScale);
      ctx.fillRect(-bl * 0.5, -bw * 0.5, bl, bw);
      ctx.strokeRect(-bl * 0.5, -bw * 0.5, bl, bw);
      ctx.restore();
    }
  }

  // 7. Market stalls (LOD 3 close-up)
  if (lod === 3 && layout.marketStalls && layout.marketStalls.length > 0) {
    for (let i = 0; i < layout.marketStalls.length; i += 1) {
      const st = layout.marketStalls[i];
      if (
        visibleBounds &&
        (st.center[0] < visibleBounds[0] - 10 ||
          st.center[0] > visibleBounds[2] + 10 ||
          st.center[1] < visibleBounds[1] - 10 ||
          st.center[1] > visibleBounds[3] + 10)
      ) {
        continue;
      }
      ctx.save();
      ctx.translate(st.center[0], st.center[1]);
      ctx.rotate(st.angle);
      ctx.fillStyle = st.awningColor || pal.roofCommercial;
      ctx.strokeStyle = pal.roofStroke;
      ctx.lineWidth = 0.45 * invScale;
      ctx.fillRect(-st.width * 0.5, -st.height * 0.5, st.width, st.height);
      ctx.strokeRect(-st.width * 0.5, -st.height * 0.5, st.width, st.height);
      // Striped awning rib
      ctx.strokeStyle = pal.roofRidge;
      ctx.beginPath();
      ctx.moveTo(0, -st.height * 0.5);
      ctx.lineTo(0, st.height * 0.5);
      ctx.stroke();
      ctx.restore();
    }
  }

  // 8. Trees (LOD 2 single canopy dots; LOD 3 multi-lobe canopies with highlights)
  if (lod >= 2 && layout.trees && layout.trees.length > 0) {
    for (let i = 0; i < layout.trees.length; i += 1) {
      const tr = layout.trees[i];
      if (
        visibleBounds &&
        (tr.position[0] < visibleBounds[0] - 14 ||
          tr.position[0] > visibleBounds[2] + 14 ||
          tr.position[1] < visibleBounds[1] - 14 ||
          tr.position[1] > visibleBounds[3] + 14)
      ) {
        continue;
      }
      const r = Math.max(1.2, tr.radius);
      ctx.fillStyle = pal.treeFill;
      ctx.strokeStyle = pal.treeStroke;
      ctx.lineWidth = 0.5 * invScale;
      ctx.beginPath();
      ctx.arc(tr.position[0], tr.position[1], r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      if (lod === 3) {
        ctx.fillStyle = pal.treeLight;
        ctx.beginPath();
        ctx.arc(tr.position[0] - r * 0.28, tr.position[1] - r * 0.28, r * 0.58, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  // 9. Fortification wall rings
  const walls: StreetWallRing[] = Array.isArray(layout.walls)
    ? layout.walls
    : layout.wall
      ? [layout.wall]
      : [];
  for (let i = 0; i < walls.length; i += 1) {
    drawWallRing(ctx, walls[i], pal, invScale, lod);
  }

  // 10. Landmarks (LOD 1 main footprint; LOD 2+ wings/courtyard; LOD 3 ridge & accent detail)
  const landmarks = layout.landmarks ?? [];
  for (let i = 0; i < landmarks.length; i += 1) {
    const lm = landmarks[i];
    if (lm.footprint.length < 3) continue;

    if (lod >= 2 && lm.wings && lm.wings.length > 0) {
      for (let w = 0; w < lm.wings.length; w += 1) {
        const wing = lm.wings[w];
        if (wing.length < 3) continue;
        ctx.beginPath();
        traceRing(ctx, wing);
        ctx.fillStyle = lm.roofColor || pal.roofNoble;
        ctx.fill();
        ctx.strokeStyle = pal.roofStroke;
        ctx.lineWidth = 0.85 * invScale;
        ctx.stroke();
      }
    }

    ctx.beginPath();
    traceRing(ctx, lm.footprint);
    ctx.fillStyle = lm.roofColor || pal.roofNoble;
    ctx.fill();
    ctx.strokeStyle = lm.accentColor || pal.roofStroke;
    ctx.lineWidth = (lod === 3 ? 1.2 : 0.95) * invScale;
    ctx.stroke();

    if (lod >= 2 && lm.courtyard && lm.courtyard.length >= 3) {
      ctx.beginPath();
      traceRing(ctx, lm.courtyard);
      ctx.fillStyle = pal.courtyardFill;
      ctx.fill();
    }

    if (lod === 3) {
      const [lx, ly] = lm.position;
      const r = 2.6 * invScale;
      ctx.fillStyle = lm.accentColor || pal.roofRidge;
      ctx.beginPath();
      ctx.arc(lx, ly, r, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // 11. City district & landmark labels (never emits overworld "无主荒原")
  if (options.showLabels !== false) {
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const districtLabels = layout.districtLabels ?? [];
    if (districtLabels.length > 0) {
      const fontPx = Math.max(7, 11.5 / Math.pow(safeScale, 0.55));
      ctx.font = `700 ${fontPx}px ${theme.typography.serifFamily}`;
      ctx.strokeStyle = pal.labelHalo;
      ctx.lineWidth = 2.6 / Math.pow(safeScale, 0.55);
      ctx.fillStyle = pal.labelInk;
      for (let i = 0; i < districtLabels.length; i += 1) {
        const dl = districtLabels[i];
        if (!dl.name || dl.name.includes('无主荒原')) continue;
        ctx.strokeText(dl.name, dl.position[0], dl.position[1]);
        ctx.fillText(dl.name, dl.position[0], dl.position[1]);
      }
    }

    if (lod >= 2 && landmarks.length > 0) {
      const fontPx = Math.max(5.5, 9.5 / Math.pow(safeScale, 0.65));
      ctx.font = `600 ${fontPx}px ${theme.typography.sansFamily}`;
      ctx.strokeStyle = pal.labelHalo;
      ctx.lineWidth = 2.2 / Math.pow(safeScale, 0.65);
      ctx.fillStyle = pal.labelInk;
      for (let i = 0; i < landmarks.length; i += 1) {
        const lm = landmarks[i];
        if (!lm.name) continue;
        ctx.strokeText(lm.name, lm.position[0], lm.position[1] + 8 * invScale);
        ctx.fillText(lm.name, lm.position[0], lm.position[1] + 8 * invScale);
      }
    }
  }

  ctx.restore();
}
