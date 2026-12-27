/**
 * World Map Studio — Lightweight Interactive SVG Overlay Projection Model
 *
 * Pure TypeScript, zero React / DOM dependencies.
 * Projects settlements, collision-avoided labels, annotations, dynamic Living World
 * overlay pins, and selection/highlight focus rings using the EXACT same
 * ViewportTransform as Canvas 2D — guaranteeing zero drift at any zoom or DPR
 * while enforcing a strict <300 interactive SVG node budget.
 */

import { plateCaption, plateProjection } from './world/sky';
import {
  createDefaultLayerVisibility,
  type AnnotationEntity,
  type BBox,
  type BoundaryAnchor,
  type LayerVisibility,
  type MapScaleConfig,
  type RenderScene,
  type RouteEntity,
  type SettlementEntity,
  type SettlementKind,
  type SettlementStatus,
  type StreetLayoutScene,
  type ThemeTokens,
  type TransientOverlayPin,
  type Vec2,
  type ViewportTransform,
  type ZLayer,
  type ZLayerKind,
} from '../schema';
import { resolveLabelColor, resolveLabelFontFamily } from './canvasRenderer';
import { buildAirLaneGeometry } from './drawRoutes';
import {
  getSettlementRadius,
  resolveAnnotationBadgeKind,
  resolveOverlayPinColor,
} from './drawSymbols';
import {
  computeHudExclusionBoxes,
  getLabelLetterSpacing,
  layoutVisibleLabels,
  resolveOverworldLabelHaloWidth,
} from './labels';
import { CLASSICAL_SERIF_FONT, pointInRing } from './streetLayoutGeometry';
import {
  computeScaleBarMetrics,
  getVisibleWorldBounds,
  getZoomLodTier,
  worldToScreen,
  type ScaleBarMetrics,
  type ZoomLodTier,
} from './viewport';

export const MAX_INTERACTIVE_OVERLAY_NODES = 280;

/**
 * On street-layout city maps, hides inherited/generated overworld dashed routes
 * (`source !== 'manual'` or `kind === 'air_lane'`) so they never slash across the
 * city interior, palace courtyard, or open sea. Real streets, rails, bridges, and
 * sea lanes are rendered natively inside `drawStreetLayout`.
 */
export function filterStreetLayoutRoutes(
  routes: readonly RouteEntity[],
  hasStreetLayout: boolean,
): readonly RouteEntity[] {
  if (!hasStreetLayout || routes.length === 0) return routes;
  return routes.filter((r) => r.source === 'manual' && r.kind !== 'air_lane');
}

/**
 * Filters external edge signpost anchors (`boundaryAnchors`) on street-layout cities:
 *   - Drops all ground-level boundary anchors on non-ground tiers (`tierMeta.zIndex !== 0`,
 *     e.g. `2F`/`3F` elevated terraces and `B1` underworld) so 1F gate plaques never float in mid-air
 *   - Drops `air_lane` airplane pills over historic copperplate cities
 *   - Drops land `road` / `railway` anchors whose edge point or inward coastal approach falls inside
 *     open harbor/sea water across ALL 4 cardinal coast directions (north / east / south / west)
 */
export function filterStreetLayoutBoundaryAnchors(
  anchors: readonly BoundaryAnchor[] | undefined,
  layout: StreetLayoutScene | undefined,
  sceneWidth: number,
  sceneHeight: number,
): readonly BoundaryAnchor[] {
  if (!anchors || anchors.length === 0) return [];
  if (!layout) return anchors;

  // Upper terraces (2F/3F) and underground levels (B1) never inherit 1F outer-gate edge plaques
  if (layout.tierMeta && layout.tierMeta.zIndex !== 0) {
    return [];
  }

  const harborPolys = (layout.waterFeatures ?? [])
    .filter((wf) => wf.kind === 'harbor' && wf.polygon.length >= 3)
    .map((wf) => wf.polygon);

  const isInsideOpenSea = (pt: Vec2): boolean => {
    for (let i = 0; i < harborPolys.length; i += 1) {
      if (pointInRing(pt, harborPolys[i])) return true;
    }
    return false;
  };

  const clampX = (v: number): number => Math.max(0, Math.min(sceneWidth, v));
  const clampY = (v: number): number => Math.max(0, Math.min(sceneHeight, v));

  return anchors.filter((anchor) => {
    if (anchor.kind === 'air_lane') return false;
    if (anchor.kind === 'road' || anchor.kind === 'railway') {
      const x = Number.isFinite(anchor.position[0])
        ? anchor.position[0]
        : anchor.edge === 'west'
          ? 0
          : anchor.edge === 'east'
            ? sceneWidth
            : anchor.edgeOffset * sceneWidth;
      const y = Number.isFinite(anchor.position[1])
        ? anchor.position[1]
        : anchor.edge === 'north'
          ? 0
          : anchor.edge === 'south'
            ? sceneHeight
            : anchor.edgeOffset * sceneHeight;

      if (isInsideOpenSea([x, y])) {
        return false;
      }

      // Probe inward from whichever edge this anchor sits on (N/E/S/W) to catch harbors in any orientation
      const inDx = anchor.edge === 'west' ? 1 : anchor.edge === 'east' ? -1 : 0;
      const inDy = anchor.edge === 'north' ? 1 : anchor.edge === 'south' ? -1 : 0;
      for (const d of [8, 28, 56]) {
        const probe: Vec2 = [clampX(x + inDx * d), clampY(y + inDy * d)];
        if (isInsideOpenSea(probe)) {
          return false;
        }
      }
    }
    return true;
  });
}

export interface OverlayInteractionState {
  selectedEntityId?: string | null;
  hoveredEntityId?: string | null;
  highlightedEntityIds?: ReadonlySet<string> | readonly string[];
  highlightColors?: ReadonlyMap<string, string> | Record<string, string>;
  overlays?: readonly TransientOverlayPin[];
  scaleConfig?: MapScaleConfig;
  skySites?: readonly SettlementEntity[];
  /** Optional override for total node cap (hard-clamped to <= 295). */
  maxNodes?: number;
  /** Optional active vertical Z-layer kind (defaults to `'surface'`). */
  activeZLayerKind?: ZLayerKind;
  /** Optional active non-surface Z-layer entity payload (annotations/settlements). */
  activeZLayer?: ZLayer | null;
  /** When true (viewer/embed readonly mode), suppresses draggable route vertex/midpoint handles. */
  readonly?: boolean;
}

export interface OverlaySettlementNode {
  id: string;
  entityId: string;
  name: string;
  kind: SettlementKind;
  status: SettlementStatus;
  realmId: string | null;
  importance: number;
  worldPosition: Vec2;
  screenPosition: Vec2;
  radius: number;
  fill: string;
  stroke: string;
  haloColor: string;
  statusBadge: Exclude<SettlementStatus, 'thriving'> | null;
  statusColor: string | null;
  selected: boolean;
  hovered: boolean;
  highlighted: boolean;
  highlightColor?: string;
  /** True when rendered as a composite RPG landmark on `scene.streetLayout` (transparent hotspot to prevent double icon/text). */
  isStreetLandmark?: boolean;
}

export interface OverlayLabelNode {
  id: string;
  entityId: string;
  layer: 'realms' | 'provinces' | 'regions' | 'settlements' | 'annotations';
  text: string;
  style:
    | 'realm'
    | 'province'
    | 'region'
    | 'capital'
    | 'city'
    | 'town'
    | 'water'
    | 'annotation';
  worldPosition: Vec2;
  screenPosition: Vec2;
  fontSize: number;
  fontFamily: string;
  fontWeight: number;
  letterSpacing: number;
  fill: string;
  haloColor: string;
  haloWidth: number;
  italic: boolean;
  uppercase: boolean;
  opacity: number;
  selected: boolean;
  highlighted: boolean;
}

export interface OverlayAnnotationNode {
  id: string;
  entityId: string;
  kind: AnnotationEntity['kind'];
  badgeKind: ReturnType<typeof resolveAnnotationBadgeKind>;
  text: string;
  worldPosition: Vec2;
  screenPosition: Vec2;
  screenPolygon?: Vec2[];
  color: string;
  fontSize: number;
  selected: boolean;
  hovered: boolean;
  highlighted: boolean;
}

export interface OverlayPinNode {
  id: string;
  namespace: string;
  kind: TransientOverlayPin['kind'];
  glyphKind: 'party' | 'army' | 'quest' | 'event' | 'marker' | 'custom';
  label: string;
  tooltip?: string;
  worldPosition: Vec2;
  screenPosition: Vec2;
  screenPath?: Vec2[];
  heading?: number;
  color: string;
  haloColor: string;
  pulse: boolean;
  selected: boolean;
  hovered: boolean;
  pin: TransientOverlayPin;
}

export interface OverlayHighlightRing {
  id: string;
  entityId: string;
  layer: 'settlements' | 'annotations' | 'realms' | 'provinces' | 'regions' | 'overlays';
  screenPosition: Vec2;
  radius: number;
  color: string;
  kind: 'selected' | 'hovered' | 'highlighted';
  pulse: boolean;
}

export interface OverlayRouteHandle {
  routeId: string;
  kind: 'vertex' | 'midpoint';
  index: number;
  worldPosition: Vec2;
  screenPosition: Vec2;
  isEndpoint: boolean;
}

export interface InteractiveOverlayModel {
  viewport: ViewportTransform;
  visibleWorldBounds: BBox;
  /** Active cartographic Zoom LOD tier ('world' | 'region' | 'detail'). */
  lodTier: ZoomLodTier;
  settlements: OverlaySettlementNode[];
  labels: OverlayLabelNode[];
  annotations: OverlayAnnotationNode[];
  overlays: OverlayPinNode[];
  highlights: OverlayHighlightRing[];
  /** Draggable waypoint vertices and segment midpoints (`+`) for the currently selected route. */
  selectedRouteHandles?: OverlayRouteHandle[];
  scaleBar: ScaleBarMetrics;
  /** Total interactive elements projected (strictly < 300). */
  nodeCount: number;
}

function toHighlightSet(
  input?: ReadonlySet<string> | readonly string[],
): Set<string> {
  if (!input) return new Set();
  if (input instanceof Set) return new Set(input);
  return new Set(input as readonly string[]);
}

function resolveHighlightColor(
  entityId: string,
  map?: ReadonlyMap<string, string> | Record<string, string>,
): string | undefined {
  if (!map) return undefined;
  if (map instanceof Map) return map.get(entityId);
  return (map as Record<string, string>)[entityId];
}

function isInViewportBounds(
  screenPos: Vec2,
  viewport: ViewportTransform,
  marginPx: number,
): boolean {
  return (
    screenPos[0] >= -marginPx &&
    screenPos[0] <= viewport.viewportWidth + marginPx &&
    screenPos[1] >= -marginPx &&
    screenPos[1] <= viewport.viewportHeight + marginPx
  );
}

function resolveOverlayGlyphKind(
  pin: TransientOverlayPin,
): OverlayPinNode['glyphKind'] {
  if (pin.kind === 'party') return 'party';
  if (pin.kind === 'army') return 'army';
  if (pin.kind === 'quest') return 'quest';
  if (pin.kind === 'alert' || (pin.kind as string) === 'event') return 'event';
  const iconHint = (pin.icon ?? '').toLowerCase();
  if (iconHint === 'event' || iconHint === 'pulse') return 'event';
  if (pin.kind === 'marker') return 'marker';
  return 'custom';
}

function resolveSettlementColors(
  settlement: SettlementEntity,
  theme: ThemeTokens,
): {
  fill: string;
  stroke: string;
  statusBadge: Exclude<SettlementStatus, 'thriving'> | null;
  statusColor: string | null;
} {
  const isRuined = settlement.status === 'ruined';
  const fill = isRuined
    ? theme.settlements.ruinedColor
    : settlement.kind === 'capital'
      ? theme.settlements.capitalFill
      : settlement.kind === 'city' ||
          settlement.kind === 'fortress' ||
          settlement.kind === 'port' ||
          settlement.kind === 'airport'
        ? theme.settlements.cityFill
        : theme.settlements.townFill;

  const stroke = isRuined
    ? theme.settlements.ruinedColor
    : settlement.kind === 'capital'
      ? theme.settlements.capitalStroke
      : settlement.kind === 'city' ||
          settlement.kind === 'fortress' ||
          settlement.kind === 'port' ||
          settlement.kind === 'airport'
        ? theme.settlements.cityStroke
        : theme.settlements.townStroke;

  if (settlement.status === 'building') {
    return {
      fill,
      stroke,
      statusBadge: 'building',
      statusColor: theme.settlements.buildingColor,
    };
  }
  if (settlement.status === 'damaged') {
    return {
      fill,
      stroke,
      statusBadge: 'damaged',
      statusColor: theme.settlements.damagedColor,
    };
  }
  if (settlement.status === 'ruined') {
    return {
      fill,
      stroke,
      statusBadge: 'ruined',
      statusColor: theme.settlements.ruinedColor,
    };
  }
  return { fill, stroke, statusBadge: null, statusColor: null };
}

/**
 * Pure headless builder for the interactive SVG overlay layer.
 * Guarantees total projected interactive node count < 300.
 */
export function buildInteractiveOverlayModel(
  scene: RenderScene,
  theme: ThemeTokens,
  visibilityInput: Partial<LayerVisibility> | undefined,
  viewport: ViewportTransform,
  state: OverlayInteractionState = {},
): InteractiveOverlayModel {
  const visibility: LayerVisibility = {
    ...createDefaultLayerVisibility(),
    ...(visibilityInput ?? {}),
  };

  const budgetCap = Math.max(
    1,
    Math.min(295, state.maxNodes ?? MAX_INTERACTIVE_OVERLAY_NODES),
  );
  let remainingBudget = budgetCap;

  const selectedId = state.selectedEntityId ?? null;
  const hoveredId = state.hoveredEntityId ?? null;
  const highlightedSet = toHighlightSet(state.highlightedEntityIds);
  const boostedIds = new Set<string>(highlightedSet);
  if (selectedId) boostedIds.add(selectedId);
  if (hoveredId) boostedIds.add(hoveredId);

  const lodTier = getZoomLodTier(viewport.scale);
  const visibleWorldBounds = getVisibleWorldBounds(viewport);
  const scaleCfg = state.scaleConfig ?? {
    units: 'km' as const,
    unitsPerLogicalUnit: 2.5,
  };
  const scaleBar = computeScaleBarMetrics(
    viewport.scale,
    scaleCfg.unitsPerLogicalUnit,
    scaleCfg.units,
    Math.min(148, Math.max(80, viewport.viewportWidth * 0.24)),
  );

  const overlays: OverlayPinNode[] = [];
  const highlights: OverlayHighlightRing[] = [];
  const settlements: OverlaySettlementNode[] = [];
  const annotations: OverlayAnnotationNode[] = [];
  const labels: OverlayLabelNode[] = [];
  const selectedRouteHandles: OverlayRouteHandle[] = [];

  // 1. Dynamic Living World overlay pins (highest interactive priority)
  const rawPins = state.overlays ?? [];
  for (const pin of rawPins) {
    if (remainingBudget <= 0) break;
    const screenPosition = worldToScreen(pin.position, viewport);
    const hasPath = Boolean(pin.path && pin.path.length >= 2);
    if (!hasPath && !isInViewportBounds(screenPosition, viewport, 80)) {
      continue;
    }

    const screenPath = hasPath
      ? pin.path!.map((pt) => worldToScreen(pt, viewport))
      : undefined;
    const color = resolveOverlayPinColor(pin, theme);
    const selected = selectedId === pin.id;
    const hovered = hoveredId === pin.id;

    overlays.push({
      id: pin.id,
      namespace: pin.namespace,
      kind: pin.kind,
      glyphKind: resolveOverlayGlyphKind(pin),
      label: pin.label,
      tooltip: pin.tooltip,
      worldPosition: pin.position,
      screenPosition,
      screenPath,
      heading: pin.heading,
      color,
      haloColor: theme.typography.haloColor,
      pulse: pin.pulse ?? (pin.kind === 'alert' || pin.kind === 'party'),
      selected,
      hovered,
      pin,
    });
    remainingBudget -= 1;

    if ((selected || hovered) && remainingBudget > 0) {
      highlights.push({
        id: `hl_ov_${pin.id}`,
        entityId: pin.id,
        layer: 'overlays',
        screenPosition,
        radius: selected ? 15 : 13,
        color: selected ? theme.overlays.selectionRing : theme.overlays.hoverRing,
        kind: selected ? 'selected' : 'hovered',
        pulse: selected,
      });
      remainingBudget -= 1;
    }
  }

  // Resolve active vertical Z-layer entities (surface uses full scene; non-surface scopes to activeZLayer)
  const activeZKind: ZLayerKind =
    state.activeZLayer?.kind ?? state.activeZLayerKind ?? 'surface';
  const isSurface = activeZKind === 'surface';
  const hasStreetLayout = Boolean(scene.streetLayout);
  const isStreetOrFloor = hasStreetLayout || activeZKind === 'floor';
  const streetLandmarkEntityIds = new Set<string>(
    (scene.streetLayout?.landmarks ?? []).map((lm) => lm.entityId),
  );

  const effectiveSettlements: readonly SettlementEntity[] = isSurface
    ? scene.settlements
    : state.activeZLayer?.settlements !== undefined
      ? state.activeZLayer.settlements
      : hasStreetLayout
        ? scene.settlements
        : [];
  const effectiveAnnotations: readonly AnnotationEntity[] = isSurface
    ? scene.annotations
    : state.activeZLayer?.annotations ?? [];
  const rawEffectiveRoutes: readonly RouteEntity[] = isSurface
    ? scene.routes
    : state.activeZLayer?.routes ?? [];
  const effectiveRoutes: readonly RouteEntity[] = filterStreetLayoutRoutes(
    rawEffectiveRoutes,
    hasStreetLayout,
  );

  // 1b. Selected route draggable vertex & midpoint (`+`) handles (high interactive priority, budget-capped)
  if (
    selectedId &&
    visibility.routes &&
    !state.readonly &&
    remainingBudget > 0 &&
    effectiveRoutes.length > 0
  ) {
    const selectedRoute = effectiveRoutes.find((r) => r.id === selectedId);
    if (selectedRoute && selectedRoute.waypoints && selectedRoute.waypoints.length >= 2) {
      const waypoints = selectedRoute.waypoints;
      const n = waypoints.length;
      const isAirLane = selectedRoute.kind === 'air_lane' && selectedRoute.extensions?.['wms.planRef']?.kind !== 'air_lane';
      const airLaneGeom = isAirLane && n === 2 ? buildAirLaneGeometry(waypoints) : null;
      const handleBudget = Math.min(
        remainingBudget,
        Math.max(16, Math.floor(budgetCap * 0.42)),
      );

      // Collect visible vertex handles (`index: 0..n-1`)
      const allVertexHandles: OverlayRouteHandle[] = [];
      for (let i = 0; i < n; i += 1) {
        const wp = waypoints[i];
        const sp = worldToScreen(wp, viewport);
        if (!isInViewportBounds(sp, viewport, 48)) continue;
        allVertexHandles.push({
          routeId: selectedRoute.id,
          kind: 'vertex',
          index: i,
          worldPosition: [wp[0], wp[1]],
          screenPosition: sp,
          isEndpoint: i === 0 || i === n - 1,
        });
      }

      let chosenVertices: OverlayRouteHandle[];
      if (allVertexHandles.length <= handleBudget) {
        chosenVertices = allVertexHandles;
      } else if (handleBudget <= 2) {
        chosenVertices = allVertexHandles.slice(0, handleBudget);
      } else {
        // Preserve first & last visible vertices and uniformly stride interior vertices
        chosenVertices = [allVertexHandles[0]];
        const interiorSlots = handleBudget - 2;
        const interiorCount = allVertexHandles.length - 2;
        for (let k = 0; k < interiorSlots; k += 1) {
          const srcIdx = 1 + Math.floor(((k + 0.5) * interiorCount) / interiorSlots);
          chosenVertices.push(allVertexHandles[Math.min(allVertexHandles.length - 2, srcIdx)]);
        }
        chosenVertices.push(allVertexHandles[allVertexHandles.length - 1]);
      }

      // Collect adjacent midpoint (`+`) handles when segment screen length >= 28px
      const midBudget = Math.max(0, handleBudget - chosenVertices.length);
      const chosenMidpoints: OverlayRouteHandle[] = [];
      if (midBudget > 0) {
        const eligibleMidpoints: OverlayRouteHandle[] = [];
        for (let i = 0; i < n - 1; i += 1) {
          const a = waypoints[i];
          const b = waypoints[i + 1];
          const sa = worldToScreen(a, viewport);
          const sb = worldToScreen(b, viewport);
          const segScreenLen = Math.hypot(sb[0] - sa[0], sb[1] - sa[1]);
          if (segScreenLen < 28) continue;

          // Anchor 2-point parabolic air_lane `+` handle directly on the elevated arc apex
          let worldMid: Vec2 = [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5];
          if (isAirLane) {
            if (airLaneGeom?.midpoint) {
              worldMid = [
                airLaneGeom.midpoint.point[0],
                airLaneGeom.midpoint.point[1],
              ];
            } else if (n > 2) {
              // If collinear multi-point air lane gets lifted segment-by-segment, anchor on segment arch
              const start = waypoints[0];
              const end = waypoints[n - 1];
              const chordDx = end[0] - start[0];
              const chordDy = end[1] - start[1];
              const chordLen = Math.hypot(chordDx, chordDy);
              let maxDev = 0;
              if (chordLen > 1e-4) {
                for (let k = 1; k < n - 1; k += 1) {
                  const dev =
                    Math.abs(
                      (waypoints[k][0] - start[0]) * chordDy -
                        (waypoints[k][1] - start[1]) * chordDx,
                    ) / chordLen;
                  if (dev > maxDev) maxDev = dev;
                }
              }
              if (maxDev < Math.max(4, chordLen * 0.025)) {
                const segMid = buildAirLaneGeometry([a, b]).midpoint;
                if (segMid) {
                  worldMid = [segMid.point[0], segMid.point[1]];
                }
              }
            }
          }
          const screenMid = worldToScreen(worldMid, viewport);
          if (!isInViewportBounds(screenMid, viewport, 48)) continue;

          eligibleMidpoints.push({
            routeId: selectedRoute.id,
            kind: 'midpoint',
            index: i,
            worldPosition: worldMid,
            screenPosition: screenMid,
            isEndpoint: false,
          });
        }

        if (eligibleMidpoints.length <= midBudget) {
          chosenMidpoints.push(...eligibleMidpoints);
        } else {
          // Uniformly thin midpoint handles on ultra-long routes to stay strictly under SVG budget
          for (let k = 0; k < midBudget; k += 1) {
            const srcIdx = Math.floor(((k + 0.5) * eligibleMidpoints.length) / midBudget);
            chosenMidpoints.push(
              eligibleMidpoints[Math.min(eligibleMidpoints.length - 1, srcIdx)],
            );
          }
        }
      }

      selectedRouteHandles.push(...chosenVertices, ...chosenMidpoints);
      remainingBudget -= selectedRouteHandles.length;
    }
  }

  // 2. Settlements (on street-layout cities, suppress redundant parent `center-settlement` star badge
  //    and any stray neighbor overworld settlements so only interactive city landmarks project!)
  const projectedSettlementIds = new Set<string>();
  if (visibility.settlements && effectiveSettlements.length > 0 && remainingBudget > 0) {
    const settlementCap = Math.min(remainingBudget, Math.max(40, Math.floor(budgetCap * 0.42)));
    const visibleSettlements = effectiveSettlements
      .filter((s) => {
        if (hasStreetLayout) {
          return streetLandmarkEntityIds.has(s.id);
        }
        if (isStreetOrFloor || boostedIds.has(s.id) || lodTier === 'detail') return true;
        if (lodTier === 'region') {
          return s.kind !== 'village' && s.kind !== 'ruin';
        }
        // world tier: capitals, major cities, and major airport hubs
        return (
          s.kind === 'capital' ||
          ((s.kind === 'city' || s.kind === 'port') && s.importance >= 4) ||
          (s.kind === 'airport' && s.importance >= 3)
        );
      })
      .map((s) => ({
        entity: s,
        screenPosition: worldToScreen(s.position, viewport),
        boost:
          (selectedId === s.id ? 100 : 0) +
          (highlightedSet.has(s.id) ? 50 : 0) +
          (hoveredId === s.id ? 25 : 0) +
          (streetLandmarkEntityIds.has(s.id) ? 18 : 0) +
          (s.kind === 'capital'
            ? 12
            : s.kind === 'city' || s.kind === 'airport'
              ? 7
              : 0) +
          s.importance,
      }))
      .filter((item) => isInViewportBounds(item.screenPosition, viewport, 36))
      .sort((a, b) => b.boost - a.boost || a.entity.id.localeCompare(b.entity.id));

    for (const item of visibleSettlements) {
      if (settlements.length >= settlementCap || remainingBudget <= 0) break;
      const s = item.entity;
      const selected = selectedId === s.id;
      const hovered = hoveredId === s.id;
      const highlighted = highlightedSet.has(s.id);
      const highlightColor = resolveHighlightColor(s.id, state.highlightColors);
      const isStreetLandmark = streetLandmarkEntityIds.has(s.id);

      const colors = resolveSettlementColors(s, theme);
      const baseR = getSettlementRadius(s.kind);
      // Refine icons on deep zoom (>2.0) so they never bloat or obscure local terrain
      const zoomFactor =
        viewport.scale > 2.0
          ? Math.max(0.86, 1.12 - (viewport.scale - 2.0) * 0.055)
          : Math.pow(Math.max(0.4, viewport.scale), 0.16);
      const radius = isStreetLandmark
        ? Math.max(8, Math.min(13, (baseR + 2.5) * zoomFactor))
        : Math.max(2.4, Math.min(10.5, baseR * zoomFactor));

      settlements.push({
        id: `ov_stl_${s.id}`,
        entityId: s.id,
        name: s.name,
        kind: s.kind,
        status: s.status,
        realmId: s.realmId ?? null,
        importance: s.importance,
        worldPosition: s.position,
        screenPosition: item.screenPosition,
        radius,
        fill: isStreetLandmark ? 'rgba(0, 0, 0, 0)' : colors.fill,
        stroke: isStreetLandmark
          ? selected
            ? theme.overlays.selectionRing
            : hovered
              ? theme.overlays.hoverRing
              : 'rgba(0, 0, 0, 0)'
          : colors.stroke,
        haloColor: isStreetLandmark ? 'rgba(0, 0, 0, 0)' : theme.typography.haloColor,
        statusBadge: colors.statusBadge,
        statusColor: colors.statusColor,
        selected,
        hovered,
        highlighted,
        highlightColor,
        ...(isStreetLandmark ? { isStreetLandmark: true } : {}),
      });
      projectedSettlementIds.add(s.id);
      remainingBudget -= 1;

      // Suppress plastic circular highlight rings over copperplate street-layout landmarks
      // (MapViewport renders a subtle warm-gold engraved polygon outline glow instead!)
      if (!isStreetLandmark && (selected || hovered || highlighted) && remainingBudget > 0) {
        highlights.push({
          id: `hl_stl_${s.id}`,
          entityId: s.id,
          layer: 'settlements',
          screenPosition: item.screenPosition,
          radius: radius + (selected ? 7 : 5.5),
          color:
            highlightColor ??
            (selected
              ? theme.overlays.selectionRing
              : theme.overlays.hoverRing),
          kind: selected ? 'selected' : highlighted ? 'highlighted' : 'hovered',
          pulse: selected || highlighted,
        });
        remainingBudget -= 1;
      }
    }
  }

  // 3. Custom annotations (3-tier LOD filtered: warning/battle in world, plain notes in detail)
  const projectedAnnotationIds = new Set<string>();
  const smallPlanAreas = new Set<string>();
  if (visibility.annotations && effectiveAnnotations.length > 0 && remainingBudget > 0) {
    const annCap = Math.min(remainingBudget, Math.max(20, Math.floor(budgetCap * 0.18)));
    for (const ann of effectiveAnnotations) {
      if (annotations.length >= annCap || remainingBudget <= 0) break;

      const selected = selectedId === ann.id;
      const hovered = hoveredId === ann.id;
      const highlighted = highlightedSet.has(ann.id);
      const badgeKind = resolveAnnotationBadgeKind(ann);
      const isBoosted = selected || hovered || highlighted;

      if (!isBoosted) {
        if (lodTier === 'world' && badgeKind !== 'warning' && badgeKind !== 'battle') {
          continue;
        }
        if (lodTier === 'region' && badgeKind === 'note') {
          continue;
        }
      }

      const screenPosition = worldToScreen(ann.position, viewport);
      const hasPoly = Boolean(ann.polygon && ann.polygon.length >= 3);
      if (!isBoosted && ann.extensions?.['wms.planRef'] && ann.kind==='area' && ann.polygon) {
        const polygon = ann.polygon.map(p=>worldToScreen(p,viewport));
        const extent = (i:number)=>Math.max(...polygon.map(p=>p[i]))-Math.min(...polygon.map(p=>p[i]));
        if (extent(0)<ann.text.length*12+8 || extent(1)<20) smallPlanAreas.add(ann.id);
      }
      if (!hasPoly && !isInViewportBounds(screenPosition, viewport, 48)) {
        continue;
      }

      const color =
        ann.style?.color ??
        (badgeKind === 'warning'
          ? theme.overlays.alertColor
          : badgeKind === 'battle'
            ? theme.overlays.armyColor
            : theme.overlays.questColor);

      annotations.push({
        id: `ov_ann_${ann.id}`,
        entityId: ann.id,
        kind: ann.kind,
        badgeKind,
        text: ann.text,
        worldPosition: ann.position,
        screenPosition,
        screenPolygon: hasPoly
          ? ann.polygon!.map((p) => worldToScreen(p, viewport))
          : undefined,
        color,
        fontSize: ann.style?.fontSize ?? 12,
        selected,
        hovered,
        highlighted,
      });
      projectedAnnotationIds.add(ann.id);
      remainingBudget -= 1;

      if (isBoosted && remainingBudget > 0) {
        highlights.push({
          id: `hl_ann_${ann.id}`,
          entityId: ann.id,
          layer: 'annotations',
          screenPosition,
          radius: selected ? 13 : 11,
          color:
            resolveHighlightColor(ann.id, state.highlightColors) ??
            (selected ? theme.overlays.selectionRing : theme.overlays.hoverRing),
          kind: selected ? 'selected' : highlighted ? 'highlighted' : 'hovered',
          pulse: selected || highlighted,
        });
        remainingBudget -= 1;
      }
    }
  }

  // 4. Realm / Region focus rings if selected or highlighted by host (overworld surface layer only)
  if (isSurface && !isStreetOrFloor && remainingBudget > 0) {
    if (visibility.realms) {
      for (const realm of scene.realms) {
        if (remainingBudget <= 0) break;
        const selected = selectedId === realm.id;
        const highlighted = highlightedSet.has(realm.id);
        if (!selected && !highlighted) continue;
        const sp = worldToScreen(realm.labelAnchor, viewport);
        if (!isInViewportBounds(sp, viewport, 80)) continue;
        highlights.push({
          id: `hl_rlm_${realm.id}`,
          entityId: realm.id,
          layer: 'realms',
          screenPosition: sp,
          radius: 18,
          color:
            resolveHighlightColor(realm.id, state.highlightColors) ??
            (selected ? theme.overlays.selectionRing : theme.overlays.hoverRing),
          kind: selected ? 'selected' : 'highlighted',
          pulse: true,
        });
        remainingBudget -= 1;
      }
    }
    if (visibility.provinces !== false && scene.provinces) {
      for (const province of scene.provinces) {
        if (remainingBudget <= 0) break;
        const selected = selectedId === province.id;
        const highlighted = highlightedSet.has(province.id);
        if (!selected && !highlighted) continue;
        const sp = worldToScreen(province.labelAnchor, viewport);
        if (!isInViewportBounds(sp, viewport, 80)) continue;
        highlights.push({
          id: `hl_prv_${province.id}`,
          entityId: province.id,
          layer: 'provinces',
          screenPosition: sp,
          radius: 16,
          color:
            resolveHighlightColor(province.id, state.highlightColors) ??
            (selected ? theme.overlays.selectionRing : theme.overlays.hoverRing),
          kind: selected ? 'selected' : 'highlighted',
          pulse: true,
        });
        remainingBudget -= 1;
      }
    }
    for (const region of scene.regions) {
      if (remainingBudget <= 0) break;
      const selected = selectedId === region.id;
      const highlighted = highlightedSet.has(region.id);
      if (!selected && !highlighted) continue;
      const sp = worldToScreen(region.labelAnchor, viewport);
      if (!isInViewportBounds(sp, viewport, 80)) continue;
      highlights.push({
        id: `hl_reg_${region.id}`,
        entityId: region.id,
        layer: 'regions',
        screenPosition: sp,
        radius: 15,
        color:
          resolveHighlightColor(region.id, state.highlightColors) ??
          (selected ? theme.overlays.selectionRing : theme.overlays.hoverRing),
        kind: selected ? 'selected' : 'highlighted',
        pulse: true,
      });
      remainingBudget -= 1;
    }
  }

  // 5. Collision-avoided labels filling remaining interactive node budget
  if (visibility.labels && remainingBudget > 0) {
    const sourceLabels = isSurface
      ? scene.labels
      : [
          ...effectiveSettlements.filter(s=>!visibility.terrain||!s.extensions?.['wms.skySite']?.areaKm2).map((s) => ({
            id: `z_lbl_stl_${s.id}`,
            entityId: s.id,
            layer: 'settlements' as const,
            text: s.name,
            position: s.position,
            priority: s.kind === 'capital' ? 88 : s.kind === 'city' || s.kind === 'airport' ? 74 : 52,
            fontSize: s.kind === 'capital' ? 14 : s.kind === 'city' || s.kind === 'airport' ? 12.5 : 11,
            style: (s.kind === 'capital' ? 'capital' : s.kind === 'city' || s.kind === 'airport' ? 'city' : 'town') as
              | 'capital'
              | 'city'
              | 'town',
          })),
          ...effectiveAnnotations
            .filter((ann) => ann.text.trim().length > 0)
            .map((ann) => ({
              id: `z_lbl_ann_${ann.id}`,
              entityId: ann.id,
              layer: 'annotations' as const,
              text: ann.text,
              position: ann.position,
              priority: ['station','airport'].includes(String(ann.extensions?.['wms.planRef']?.kind))?85:64,
              stationLabel: ['station','airport'].includes(String(ann.extensions?.['wms.planRef']?.kind)),
              fontSize: ann.style?.fontSize ?? 12,
              style: 'annotation' as const,
              color: ann.style?.color,
            })),
        ];

    const filteredSourceLabels = sourceLabels.filter((lbl) => {
      // Strict City / Overworld Label Isolation:
      // On street-layout cities OR interior floor submaps, macro overworld polygon/water labels
      // (`realms`, `provinces`, `regions`, and `water`) MUST be completely suppressed (0 macro labels).
      // On street-layout cities, settlement labels are also drawn natively inside `drawStreetLayout`.
      if (isStreetOrFloor) {
        if (
          lbl.layer === 'realms' ||
          lbl.layer === 'provinces' ||
          lbl.layer === 'regions' ||
          lbl.style === 'realm' ||
          lbl.style === 'province' ||
          lbl.style === 'region' ||
          lbl.style === 'water'
        ) {
          return false;
        }
        if (hasStreetLayout && lbl.layer === 'settlements') {
          return false;
        }
      }
      if (lbl.layer === 'realms' && !visibility.realms) return false;
      if (lbl.layer === 'provinces') {
        if (visibility.provinces === false) return false;
        if (lodTier === 'world' && !boostedIds.has(lbl.entityId)) return false;
      }
      if (lbl.layer === 'settlements') {
        if (!visibility.settlements) return false;
        if (hasStreetLayout) return false;
        if (effectiveSettlements.length > 0 && !projectedSettlementIds.has(lbl.entityId)) {
          return false;
        }
      }
      if (lbl.layer === 'annotations') {
        if (smallPlanAreas.has(lbl.entityId)) return false;
        if (!visibility.annotations) return false;
        if (effectiveAnnotations.length > 0 && !projectedAnnotationIds.has(lbl.entityId)) {
          return false;
        }
      }
      return true;
    });

    const hudExclusionBoxes =
      visibility.decorations && !isStreetOrFloor
        ? computeHudExclusionBoxes({
            viewport,
            scaleBarPixelWidth: scaleBar.pixelWidth,
          })
        : [];
    if(visibility.terrain&&!isStreetOrFloor){
      const above=isSurface?state.skySites:activeZKind==='sky'?effectiveSettlements:undefined;
      for(const site of above??[]){
        const z=viewport.scale;
        const plate=plateProjection(site,state.scaleConfig,z,isSurface?'surface':'sky');
        if(!plate)continue;
        // The label engine works in scaled map coordinates before screen translation.
        const x=site.position[0]*z,y=site.position[1]*z;
        const {width,row}=plateCaption(site,plate,z,isSurface?scene.settlements:undefined);
        hudExclusionBoxes.push([x+plate.left-3,y+plate.top,x+plate.right+3,y+plate.bottom+6],
          [x-width,y+row-11,x+width,y+row+11]);
      }
    }

    const laidOut = layoutVisibleLabels(
      filteredSourceLabels,
      viewport.scale,
      remainingBudget,
      {
        visibleWorldBounds,
        boostedEntityIds: boostedIds,
        disableZoomFiltering: isStreetOrFloor,
        themeId: theme.id,
        exclusionBoxes: hudExclusionBoxes,
      },
    );

    for (const lbl of laidOut) {
      const screenPosition = worldToScreen(lbl.anchorPosition, viewport);
      if (!isInViewportBounds(screenPosition, viewport, 100)) continue;
      if (remainingBudget <= 0) break;

      const selected = selectedId === lbl.entityId;
      const highlighted = highlightedSet.has(lbl.entityId);

      labels.push({
        id: lbl.id,
        entityId: lbl.entityId,
        layer: lbl.layer,
        text: lbl.uppercase ? lbl.text.toUpperCase() : lbl.text,
        style: lbl.style,
        worldPosition: lbl.anchorPosition,
        screenPosition,
        fontSize: lbl.computedFontSize,
        fontFamily:
          hasStreetLayout && theme.id !== 'modern-atlas'
            ? CLASSICAL_SERIF_FONT
            : resolveLabelFontFamily(lbl, theme),
        fontWeight:
          lbl.style === 'realm' || lbl.style === 'capital'
            ? 700
            : lbl.style === 'province' || lbl.style === 'city'
              ? 600
              : 500,
        letterSpacing: getLabelLetterSpacing(lbl, theme.id),
        fill: resolveLabelColor(lbl, theme),
        haloColor: theme.typography.haloColor,
        haloWidth: resolveOverworldLabelHaloWidth(lbl.style, theme.typography.haloWidth),
        italic: Boolean(lbl.italic || lbl.style === 'water'),
        uppercase: Boolean(lbl.uppercase),
        opacity:
          lbl.style === 'realm'
            ? theme.isDark
              ? 0.96
              : 0.93
            : lbl.style === 'province'
              ? theme.isDark
                ? 0.92
                : 0.89
              : lbl.style === 'region'
                ? theme.isDark
                  ? 0.94
                  : 0.92
                : 0.97,
        selected,
        highlighted,
      });
      remainingBudget -= 1;
    }
  }

  const nodeCount =
    overlays.length +
    selectedRouteHandles.length +
    settlements.length +
    annotations.length +
    labels.length +
    highlights.length;

  return {
    viewport,
    visibleWorldBounds,
    lodTier,
    settlements,
    labels,
    annotations,
    overlays,
    highlights,
    selectedRouteHandles,
    scaleBar,
    nodeCount,
  };
}
