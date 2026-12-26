/**
 * World Map Studio — Viewport SVG Glyphs & Pure Geometry Helpers
 * (`src/ui/viewport/viewportGlyphs.tsx`)
 */

import {
  buildStarPolygon,
  type OverlayAnnotationNode,
  type OverlayPinNode,
  type OverlayRouteHandle,
  type OverlaySettlementNode,
} from '../../renderer';
import type {
  CityUrbanZoneArchetype,
  MapScaleUnit,
  Vec2,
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

export const MIN_ZOOM = 0.35;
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

export function renderSettlementGlyph(
  node: OverlaySettlementNode,
  screenPos: Vec2,
  hasChildMap: boolean,
  accentColor: string,
  isDragging = false,
) {
  const [x, y] = screenPos;
  const r = node.radius;
  const isRuined = node.status === 'ruined';

  // Hand-drawn copperplate landmarks are rendered directly in the Canvas 2D base without app stickers;
  // render a completely transparent interactive hit target (subtle warm-gold polygon outline glow is drawn separately in SVG!).
  if (node.isStreetLandmark) {
    const hitR = Math.max(15, r + 6);
    return (
      <g
        key={node.id}
        data-entity-id={node.entityId}
        data-layer="settlements"
        className="cursor-pointer"
      >
        <circle
          cx={x}
          cy={y}
          r={hitR}
          fill={isDragging ? '#c99a3f' : 'transparent'}
          fillOpacity={isDragging ? 0.14 : 0}
          stroke="none"
        />
        {hasChildMap && (
          <g aria-hidden="true">
            <circle
              cx={x + hitR * 0.72}
              cy={y - hitR * 0.72}
              r={3.8}
              fill="#b0843c"
              stroke="#f2e6cb"
              strokeWidth={1.1}
            />
          </g>
        )}
        <title>
          {hasChildMap
            ? `${node.name}（双击潜入室内平面）`
            : `${node.name}（单击查看属性 · 双击创建室内平面）`}
        </title>
      </g>
    );
  }

  return (
    <g
      key={node.id}
      data-entity-id={node.entityId}
      data-layer="settlements"
      opacity={isRuined ? 0.74 : 1}
      className="cursor-pointer"
    >
      <circle cx={x} cy={y} r={r + 2.4} fill={node.haloColor} fillOpacity={0.74} />
      {node.kind === 'capital' ? (
        <>
          <circle
            cx={x}
            cy={y}
            r={r * 1.14}
            fill={node.haloColor}
            stroke={node.stroke}
            strokeWidth={1.6}
          />
          <polygon
            points={pointsToSvgAttr(buildStarPolygon(x, y, r * 0.94, r * 0.42, 5))}
            fill={node.fill}
            stroke={node.stroke}
            strokeWidth={1.1}
            strokeLinejoin="round"
          />
        </>
      ) : node.kind === 'fortress' ? (
        <path
          d={`M${x - r * 0.85},${y - r * 0.85}L${x + r * 0.85},${y - r * 0.85}L${x + r * 0.85},${y + r * 0.15}Q${x},${y + r * 1.15} ${x - r * 0.85},${y + r * 0.15}Z`}
          fill={node.fill}
          stroke={node.stroke}
          strokeWidth={1.5}
          strokeLinejoin="round"
        />
      ) : node.kind === 'port' ? (
        <>
          <circle
            cx={x}
            cy={y}
            r={r}
            fill={node.fill}
            stroke={node.stroke}
            strokeWidth={1.35}
          />
          <path
            d={`M${x},${y - r * 0.55}L${x},${y + r * 0.52}M${x - r * 0.42},${y - r * 0.18}L${x + r * 0.42},${y - r * 0.18}M${x - r * 0.5},${y + r * 0.18}Q${x},${y + r * 0.72} ${x + r * 0.5},${y + r * 0.18}`}
            fill="none"
            stroke={node.stroke}
            strokeWidth={1.25}
            strokeLinecap="round"
          />
        </>
      ) : node.kind === 'airport' ? (
        <>
          <circle
            cx={x}
            cy={y}
            r={r * 1.08}
            fill={node.fill}
            stroke={node.stroke}
            strokeWidth={1.4}
          />
          <path
            d={`M${x},${y - r * 0.68}L${x + r * 0.16},${y - r * 0.14}L${x + r * 0.68},${y + r * 0.08}L${x + r * 0.68},${y + r * 0.24}L${x + r * 0.14},${y + r * 0.14}L${x + r * 0.1},${y + r * 0.46}L${x + r * 0.34},${y + r * 0.62}L${x + r * 0.34},${y + r * 0.72}L${x},${y + r * 0.62}L${x - r * 0.34},${y + r * 0.72}L${x - r * 0.34},${y + r * 0.62}L${x - r * 0.1},${y + r * 0.46}L${x - r * 0.14},${y + r * 0.14}L${x - r * 0.68},${y + r * 0.24}L${x - r * 0.68},${y + r * 0.08}L${x - r * 0.16},${y - r * 0.14}Z`}
            fill={node.stroke}
          />
        </>
      ) : node.kind === 'city' ? (
        <>
          <circle
            cx={x}
            cy={y}
            r={r}
            fill={node.fill}
            stroke={node.stroke}
            strokeWidth={1.55}
          />
          <circle cx={x} cy={y} r={r * 0.42} fill={node.stroke} />
        </>
      ) : node.kind === 'village' ? (
        <circle
          cx={x}
          cy={y}
          r={Math.max(2.6, r * 0.8)}
          fill={node.haloColor}
          stroke={node.stroke}
          strokeWidth={1.2}
          fillOpacity={0.86}
        />
      ) : node.kind === 'landmark' ? (
        <polygon
          points={`${x},${y - r} ${x + r * 0.82},${y} ${x},${y + r} ${x - r * 0.82},${y}`}
          fill={node.fill}
          stroke={node.stroke}
          strokeWidth={1.35}
          strokeLinejoin="round"
        />
      ) : (
        <circle
          cx={x}
          cy={y}
          r={r}
          fill={node.fill}
          stroke={node.stroke}
          strokeWidth={1.3}
        />
      )}

      {/* Living World status badge */}
      {node.statusBadge === 'building' && node.statusColor && (
        <circle
          cx={x}
          cy={y}
          r={r + 3.8}
          fill="none"
          stroke={node.statusColor}
          strokeWidth={1.65}
          strokeDasharray="3.2 2.4"
        />
      )}
      {node.statusBadge === 'damaged' && node.statusColor && (
        <polygon
          points={`${x + r * 0.95},${y - r * 0.95 - 4.2} ${x + r * 0.95 + 4.2},${y - r * 0.95 + 3.4} ${x + r * 0.95 - 4.2},${y - r * 0.95 + 3.4}`}
          fill={node.statusColor}
          stroke={node.haloColor}
          strokeWidth={1.1}
          strokeLinejoin="round"
        />
      )}
      {node.statusBadge === 'ruined' && node.statusColor && (
        <path
          d={`M${x - r * 0.72},${y - r * 0.72}L${x + r * 0.72},${y + r * 0.72}M${x + r * 0.72},${y - r * 0.72}L${x - r * 0.72},${y + r * 0.72}`}
          fill="none"
          stroke={node.statusColor}
          strokeWidth={1.7}
          strokeLinecap="round"
        />
      )}

      {/* Subtle corner badge strictly for settlements that ALREADY have a materialized child map */}
      {hasChildMap && (
        <g aria-hidden="true">
          <circle
            cx={x + r * 0.92}
            cy={y + r * 0.92}
            r={4.2}
            fill={accentColor}
            stroke={node.haloColor}
            strokeWidth={1.4}
          />
          <polygon
            points={`${x + r * 0.92},${y + r * 0.92 - 2} ${x + r * 0.92 + 2},${y + r * 0.92} ${x + r * 0.92},${y + r * 0.92 + 2} ${x + r * 0.92 - 2},${y + r * 0.92}`}
            fill="#ffffff"
          />
        </g>
      )}

      <title>{hasChildMap ? `${node.name}（双击潜入内部详图）` : node.name}</title>
    </g>
  );
}

export function renderAnnotationGlyph(ann: OverlayAnnotationNode, haloColor: string) {
  const [x, y] = ann.screenPosition;
  const r = 6.2;

  if (ann.badgeKind === 'area' && ann.screenPolygon && ann.screenPolygon.length >= 3) {
    return (
      <g key={ann.id} data-entity-id={ann.entityId} data-layer="annotations">
        <polygon
          points={pointsToSvgAttr(ann.screenPolygon)}
          fill={ann.color}
          fillOpacity={0.16}
          stroke={ann.color}
          strokeWidth={1.6}
          strokeDasharray="5 4"
        />
        <title>{ann.text}</title>
      </g>
    );
  }

  if (ann.badgeKind === 'label') {
    return null;
  }

  if (ann.badgeKind === 'warning') {
    return (
      <g key={ann.id} data-entity-id={ann.entityId} data-layer="annotations">
        <polygon
          points={`${x},${y - r * 1.2} ${x + r * 1.15},${y + r * 0.95} ${x - r * 1.15},${y + r * 0.95}`}
          fill={ann.color}
          stroke={haloColor}
          strokeWidth={1.5}
          strokeLinejoin="round"
        />
        <line
          x1={x}
          y1={y - r * 0.45}
          x2={x}
          y2={y + r * 0.25}
          stroke="#ffffff"
          strokeWidth={1.6}
          strokeLinecap="round"
        />
        <circle cx={x} cy={y + r * 0.58} r={1} fill="#ffffff" />
        <title>{ann.text}</title>
      </g>
    );
  }

  if (ann.badgeKind === 'battle') {
    const s = r * 0.72;
    return (
      <g key={ann.id} data-entity-id={ann.entityId} data-layer="annotations">
        <circle cx={x} cy={y} r={r * 1.22} fill={haloColor} fillOpacity={0.9} />
        <circle
          cx={x}
          cy={y}
          r={r * 1.05}
          fill={ann.color}
          fillOpacity={0.18}
          stroke={ann.color}
          strokeWidth={1.3}
        />
        <path
          d={`M${x - s},${y - s}L${x + s},${y + s}M${x + s},${y - s}L${x - s},${y + s}`}
          stroke={ann.color}
          strokeWidth={1.85}
          strokeLinecap="round"
        />
        <title>{ann.text}</title>
      </g>
    );
  }

  // Default teardrop pin / note
  return (
    <g key={ann.id} data-entity-id={ann.entityId} data-layer="annotations">
      <path
        d={`M${x},${y + r * 0.65}L${x - r * 0.75},${y - r * 0.45}A${r * 0.78},${r * 0.78} 0 1,1 ${x + r * 0.75},${y - r * 0.45}Z`}
        fill={ann.color}
        stroke={haloColor}
        strokeWidth={1.45}
        strokeLinejoin="round"
      />
      <circle cx={x} cy={y - r * 0.55} r={r * 0.28} fill="#ffffff" fillOpacity={0.92} />
      <title>{ann.text}</title>
    </g>
  );
}

export function renderOverlayPin(pin: OverlayPinNode, fontSans: string) {
  const [x, y] = pin.screenPosition;
  const r = 8.5;

  return (
    <g key={`pin_${pin.namespace}_${pin.id}`} data-entity-id={pin.id} data-layer="overlays">
      {/* Pulse beacon ring */}
      {pin.pulse && (
        <circle
          cx={x}
          cy={y}
          r={r + 4}
          fill="none"
          stroke={pin.color}
          strokeWidth={2}
          className="wms-pulse-ring"
        />
      )}

      {/* Optional heading wedge for armies/expeditions */}
      {pin.heading !== undefined && Number.isFinite(pin.heading) && (
        <g transform={`translate(${x}, ${y}) rotate(${pin.heading})`}>
          <polygon
            points={`${r + 7},0 ${r + 1},-4 ${r + 1},4`}
            fill={pin.color}
            stroke={pin.haloColor}
            strokeWidth={1}
            strokeLinejoin="round"
          />
        </g>
      )}

      {/* Outer glow */}
      <circle cx={x} cy={y} r={r + 3.2} fill={pin.color} fillOpacity={0.22} />

      {/* Main token disc */}
      <circle
        cx={x}
        cy={y}
        r={r}
        fill={pin.color}
        stroke={pin.haloColor}
        strokeWidth={2}
      />

      {/* Inner semantic glyph */}
      {pin.glyphKind === 'party' ? (
        <polygon
          points={pointsToSvgAttr(buildStarPolygon(x, y, 4.8, 2.2, 4))}
          fill="#ffffff"
        />
      ) : pin.glyphKind === 'army' ? (
        <path
          d={`M${x - 3.6},${y - 3.4}L${x + 3.6},${y - 3.4}L${x + 3.6},${y + 0.6}Q${x},${y + 4.8} ${x - 3.6},${y + 0.6}Z`}
          fill="#ffffff"
        />
      ) : pin.glyphKind === 'quest' ? (
        <path
          d={`M${x},${y - 4}L${x},${y + 1.2}M${x},${y + 3.6}L${x},${y + 3.8}`}
          stroke="#ffffff"
          strokeWidth={2}
          strokeLinecap="round"
        />
      ) : (
        <circle cx={x} cy={y} r={2.8} fill="#ffffff" />
      )}

      {/* Crisp label beneath dynamic pin */}
      <text
        x={x}
        y={y + r + 13}
        textAnchor="middle"
        dominantBaseline="central"
        fontFamily={fontSans}
        fontSize={12.5}
        fontWeight={600}
        fill={pin.color}
        stroke={pin.haloColor}
        strokeWidth={3.6}
        strokeLinejoin="round"
        paintOrder="stroke"
        style={{ pointerEvents: 'none', userSelect: 'none' }}
      >
        {pin.label}
      </text>

      <title>{pin.tooltip ? `${pin.label} — ${pin.tooltip}` : pin.label}</title>
    </g>
  );
}
