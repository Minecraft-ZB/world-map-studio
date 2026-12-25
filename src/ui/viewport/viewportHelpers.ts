/**
 * World Map Studio — Viewport Pure Geometry, Hit-Testing, Legend & UI Layout Helpers
 *
 * Shared internal types, constants, and pure helper functions extracted from MapViewport.
 */

import {
  resolveBackdropBounds,
  type CanvasSafeInsets,
  type OverlayRouteHandle,
} from '../../renderer';
import type {
  BackdropImageConfig,
  CityUrbanZoneArchetype,
  MapScaleUnit,
  RenderedCityLandmark,
  StreetDistrictLabel,
  StreetLayoutScene,
  Vec2,
  ZLayer,
} from '../../schema';

export interface DragSettlementState {
  id: string;
  startScreen: Vec2;
  worldPos: Vec2;
  active: boolean;
  fromZLayer?: boolean;
}

export interface DragRouteVertexState {
  routeId: string;
  pointerId: number;
  waypoints: Vec2[];
  activeIndex: number;
  insertedFromMidpoint: boolean;
  startScreen: Vec2;
  moved: boolean;
  fromZLayer?: boolean;
}

export interface CityZoneHoverInfo {
  districtName: string | null;
  zone: CityUrbanZoneArchetype;
}

export interface IndexedCityZoneBlock {
  zone: CityUrbanZoneArchetype;
  name: string | null;
  polygon: readonly Vec2[];
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface ScaleBarTriggerRect {
  left: number;
  bottom: number;
  width: number;
}

export interface ElevationLegendStop {
  label: string;
  shortLabel: string;
  color: string;
}

export const ROUTE_HANDLE_HIT_PX = 12;
export const ALL_CALIBRATION_UNITS: readonly MapScaleUnit[] = ['m', 'km', 'mi', 'leagues'];

export const CITY_URBAN_ZONE_LEGEND_ITEMS: ReadonlyArray<{
  id: CityUrbanZoneArchetype;
  label: string;
  swatch: string;
}> = [
  { id: 'royal_civic', label: '宫廷政务', swatch: '#c2a57c' },
  { id: 'noble_wealthy', label: '贵族庄园', swatch: '#a5a7a4' },
  { id: 'commercial_bustling', label: '繁华商市', swatch: '#b57f61' },
  { id: 'residential_middle', label: '市民坊里', swatch: '#b38c6e' },
  { id: 'workshop_harbor', label: '工坊港务', swatch: '#8f7561' },
  { id: 'slum_tenement', label: '贫民棚户', swatch: '#9a8774' },
];

export const CITY_URBAN_ZONE_META: Record<
  CityUrbanZoneArchetype,
  { label: string; swatch: string }
> = {
  royal_civic: { label: '宫廷政务', swatch: '#c2a57c' },
  noble_wealthy: { label: '贵族庄园', swatch: '#a5a7a4' },
  commercial_bustling: { label: '繁华商市', swatch: '#b57f61' },
  residential_middle: { label: '市民坊里', swatch: '#b38c6e' },
  workshop_harbor: { label: '工坊港务', swatch: '#8f7561' },
  slum_tenement: { label: '贫民棚户', swatch: '#9a8774' },
};

export const BASE_MAX_ZOOM = 6;
export const DRAG_THRESHOLD_PX = 5;
export const TERRAIN_BRUSH_THROTTLE_MS = 18;
export const REALM_BRUSH_THROTTLE_MS = 72;

export function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

export function pointsToSvgAttr(points: readonly Vec2[]): string {
  return points.map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ');
}

export function pointToSegmentDistWorld(pt: Vec2, a: Vec2, b: Vec2): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-8) return Math.hypot(pt[0] - a[0], pt[1] - a[1]);
  const t = Math.max(0, Math.min(1, ((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / lenSq));
  return Math.hypot(pt[0] - (a[0] + dx * t), pt[1] - (a[1] + dy * t));
}

export function distanceToPolylineWorld(pt: Vec2, pts: readonly Vec2[]): number {
  if (pts.length === 0) return Infinity;
  if (pts.length === 1) return Math.hypot(pt[0] - pts[0][0], pt[1] - pts[0][1]);
  let best = Infinity;
  for (let i = 1; i < pts.length; i += 1) {
    const d = pointToSegmentDistWorld(pt, pts[i - 1], pts[i]);
    if (d < best) best = d;
  }
  return best;
}

export function pointInPolygonSimple(pt: Vec2, ring: readonly Vec2[]): boolean {
  const n = ring.length;
  if (n < 3) return false;
  const px = pt[0];
  const py = pt[1];
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i, i += 1) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    const hit = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi;
    if (hit) inside = !inside;
  }
  return inside;
}

export function buildCircleBrushRing(center: Vec2, radius: number, segments = 16): Vec2[] {
  const ring: Vec2[] = [];
  const safeR = Math.max(4, radius);
  for (let i = 0; i < segments; i += 1) {
    const theta = (i / segments) * Math.PI * 2;
    ring.push([
      Math.round((center[0] + Math.cos(theta) * safeR) * 10) / 10,
      Math.round((center[1] + Math.sin(theta) * safeR) * 10) / 10,
    ]);
  }
  return ring;
}

export function findNearestRouteHandle(
  handles: readonly OverlayRouteHandle[] | undefined,
  screenPt: Vec2,
  maxDistPx: number,
  kindFilter?: 'vertex' | 'midpoint',
): OverlayRouteHandle | null {
  if (!handles || handles.length === 0) return null;
  let best: OverlayRouteHandle | null = null;
  let bestScore = Infinity;
  for (const handle of handles) {
    if (kindFilter && handle.kind !== kindFilter) continue;
    const d = Math.hypot(
      screenPt[0] - handle.screenPosition[0],
      screenPt[1] - handle.screenPosition[1],
    );
    if (d > maxDistPx) continue;
    // Slightly prioritize vertex handles over midpoint handles when close
    const score = handle.kind === 'vertex' ? d - 1.5 : d;
    if (score < bestScore) {
      bestScore = score;
      best = handle;
    }
  }
  return best;
}

/**
 * Finds a settlement / RPG landmark owned by the active non-surface Z-layer (e.g. 1F/2F/3F/B1)
 * using either point proximity or RenderedCityLandmark composite footprint bounding box.
 */
export function findHitZLayerSettlementPure(
  zSettlements: NonNullable<ZLayer['settlements']> | undefined,
  renderedLandmarks: readonly RenderedCityLandmark[] | undefined,
  worldPt: Vec2,
  tolerance: number,
) {
  const zList = zSettlements ?? [];
  if (zList.length === 0) return null;

  let best: (typeof zList)[number] | null = null;
  let bestDist = Infinity;

  for (const s of zList) {
    const d = Math.hypot(s.position[0] - worldPt[0], s.position[1] - worldPt[1]);
    if (d <= tolerance * 1.45 && d < bestDist) {
      bestDist = d;
      best = s;
    }
  }
  if (best) return best;

  // Also hit-test rendered composite landmark footprints so clicking anywhere on a palace/guild roof selects it
  const landmarks = renderedLandmarks ?? [];
  for (const lm of landmarks) {
    const pts = lm.courtyard && lm.courtyard.length >= 3 ? lm.courtyard : lm.footprint;
    if (!pts || pts.length < 3) continue;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const [px, py] of pts) {
      if (px < minX) minX = px;
      if (py < minY) minY = py;
      if (px > maxX) maxX = px;
      if (py > maxY) maxY = py;
    }
    const pad = Math.min(12, tolerance * 0.45);
    if (
      worldPt[0] >= minX - pad &&
      worldPt[0] <= maxX + pad &&
      worldPt[1] >= minY - pad &&
      worldPt[1] <= maxY + pad
    ) {
      const matched = zList.find((s) => s.id === lm.entityId);
      if (matched) return matched;
    }
  }

  return null;
}

/**
 * Finds a route owned by the active non-surface Z-layer (e.g. subterranean / 1F / 2F / B1)
 * so non-surface routes are 100% selectable, editable, and deletable.
 */
export function findHitZLayerRoutePure(
  zRoutes: NonNullable<ZLayer['routes']> | undefined,
  routesVisible: boolean | undefined,
  worldPt: Vec2,
  tolerance: number,
) {
  if (routesVisible === false) return null;
  const list = zRoutes ?? [];
  if (list.length === 0) return null;

  let best: (typeof list)[number] | null = null;
  let bestDist = Infinity;
  const hitTol = Math.max(8, tolerance * 1.15);

  for (const r of list) {
    if (!r.waypoints || r.waypoints.length < 2) continue;
    const d = distanceToPolylineWorld(worldPt, r.waypoints);
    if (d <= hitTol && d < bestDist) {
      bestDist = d;
      best = r;
    }
  }
  return best;
}

export function indexCityZoneBlocks(
  streetLayout: StreetLayoutScene | undefined,
): IndexedCityZoneBlock[] {
  if (!streetLayout) return [];
  const list: IndexedCityZoneBlock[] = [];
  const allBlks = [...streetLayout.blocks, ...(streetLayout.suburbZones ?? [])];
  for (let i = 0; i < allBlks.length; i += 1) {
    const blk = allBlks[i];
    if (!blk.zoneArchetype || blk.polygon.length < 3) continue;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let k = 0; k < blk.polygon.length; k += 1) {
      const [px, py] = blk.polygon[k];
      if (px < minX) minX = px;
      if (py < minY) minY = py;
      if (px > maxX) maxX = px;
      if (py > maxY) maxY = py;
    }
    list.push({
      zone: blk.zoneArchetype,
      name: blk.name?.trim() || null,
      polygon: blk.polygon,
      minX,
      minY,
      maxX,
      maxY,
    });
  }
  return list;
}

export function findHoveredCityZone(
  worldPt: Vec2,
  indexedCityZoneBlocks: readonly IndexedCityZoneBlock[],
  districtLabels: readonly StreetDistrictLabel[] | undefined,
): CityZoneHoverInfo | null {
  for (let i = 0; i < indexedCityZoneBlocks.length; i += 1) {
    const blk = indexedCityZoneBlocks[i];
    if (
      worldPt[0] < blk.minX ||
      worldPt[0] > blk.maxX ||
      worldPt[1] < blk.minY ||
      worldPt[1] > blk.maxY
    ) {
      continue;
    }
    if (pointInPolygonSimple(worldPt, blk.polygon)) {
      let distName = blk.name;
      if (!distName && districtLabels) {
        let bestD = 220;
        for (const dl of districtLabels) {
          if (dl.zoneArchetype && dl.zoneArchetype !== blk.zone) continue;
          const d = Math.hypot(
            dl.position[0] - worldPt[0],
            dl.position[1] - worldPt[1],
          );
          if (d < bestD) {
            bestD = d;
            distName = dl.name;
          }
        }
      }
      return { districtName: distName, zone: blk.zone };
    }
  }
  return null;
}

export function isPointInsideBackdrop(
  worldPt: Vec2,
  activeBackdrop: BackdropImageConfig | null,
  sceneWidth: number,
  sceneHeight: number,
): boolean {
  if (!activeBackdrop) return true;
  const [bx0, by0, bx1, by1] = resolveBackdropBounds(
    activeBackdrop,
    sceneWidth,
    sceneHeight,
  );
  return (
    worldPt[0] >= bx0 &&
    worldPt[0] <= bx1 &&
    worldPt[1] >= by0 &&
    worldPt[1] <= by1
  );
}

/**
 * Match exact screen coordinates of canvasRenderer.ts bottom-left scale bar.
 */
export function computeScaleBarTriggerRect(
  viewportWidth: number,
  canvasSafeInsets: CanvasSafeInsets,
  scaleBarPixelWidth: number,
): ScaleBarTriggerRect {
  const compact = viewportWidth < 640;
  const compassR = compact ? 18 : 24;
  const leftMargin = (canvasSafeInsets.left ?? 0) + (compact ? 14 : 20);
  const compassCx = leftMargin + compassR * 1.32 + 4;
  const left = Math.round(compassCx + compassR * 1.42 + 10);
  const bottom = Math.round((canvasSafeInsets.bottom ?? 0) + 12);
  const width = Math.max(96, Math.round(scaleBarPixelWidth + 24));
  return { left, bottom, width };
}

export function getElevationLegendStops(isDark: boolean): ElevationLegendStop[] {
  return isDark
    ? [
        { label: '深海 -3000m', shortLabel: '-3000m', color: '#1d4ed8' },
        { label: '海岸 0m', shortLabel: '0m', color: '#38bdf8' },
        { label: '平原 200m', shortLabel: '200m', color: '#4ade80' },
        { label: '丘陵 600m', shortLabel: '600m', color: '#fbbf24' },
        { label: '高原 1500m', shortLabel: '1500m', color: '#fb923c' },
        { label: '雪峰 3500m+', shortLabel: '3500m+', color: '#f0abfc' },
      ]
    : [
        { label: '深海 -3000m', shortLabel: '-3000m', color: '#1d4ed8' },
        { label: '海岸 0m', shortLabel: '0m', color: '#0284c7' },
        { label: '平原 200m', shortLabel: '200m', color: '#2d8a56' },
        { label: '丘陵 600m', shortLabel: '600m', color: '#c98818' },
        { label: '高原 1500m', shortLabel: '1500m', color: '#c9581a' },
        { label: '雪峰 3500m+', shortLabel: '3500m+', color: '#5a1e46' },
      ];
}

export function getViewportCursorClass(params: {
  isPanning: boolean;
  spacePressed: boolean;
  twoPointCalibrationActive: boolean;
  aiCropMode: boolean;
  hasDragRouteVertex: boolean;
  isDraggingSettlement: boolean;
  mode: string;
  activeTool: string;
  hoveredEntityId: string | null;
}): string {
  const {
    isPanning,
    spacePressed,
    twoPointCalibrationActive,
    aiCropMode,
    hasDragRouteVertex,
    isDraggingSettlement,
    mode,
    activeTool,
    hoveredEntityId,
  } = params;
  if (isPanning || spacePressed) return isPanning ? 'cursor-grabbing' : 'cursor-grab';
  if (twoPointCalibrationActive || aiCropMode) return 'cursor-crosshair';
  if (hasDragRouteVertex) return 'cursor-grabbing';
  if (isDraggingSettlement) return 'cursor-move';
  if (mode !== 'editor') return hoveredEntityId ? 'cursor-pointer' : 'cursor-grab';
  if (activeTool === 'terrain' || activeTool === 'realm') return 'cursor-crosshair';
  if (activeTool === 'settlement' || activeTool === 'route' || activeTool === 'annotation') {
    return 'cursor-crosshair';
  }
  return hoveredEntityId ? 'cursor-pointer' : 'cursor-grab';
}
