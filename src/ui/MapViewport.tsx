/**
 * World Map Studio — Dual-Layer Canvas 2D + Synchronized Lightweight SVG Viewport
 *
 * Guarantees exact 1:1 ViewportTransform alignment between the offscreen-cached
 * Canvas 2D cartographic base and the <300-node interactive SVG overlay layer.
 * Supports desktop wheel/drag/Space-pan/settlement-drag/brush-painting and
 * mobile single-finger pan + two-finger pinch-to-zoom via unified Pointer Events.
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  BookOpen,
  Check,
  Crop,
  Dices,
  Image as ImageIcon,
  Landmark,
  Loader2,
  Maximize2,
  Minus,
  Mountain,
  Plus,
  RotateCcw,
  Ruler,
  Sparkles,
  Square,
  Upload,
  Waves,
  X,
} from 'lucide-react';
import { queryWorldbookForCity } from '../adapters';
import {
  computeScaleFromTwoPoints,
  hitTest,
  sampleTerrainAtPoint,
  subtractRealmOverlap,
} from '../engine';
import {
  MONUMENTAL_STREET_SELECTION_PREFIX,
  MapCanvasRenderer,
  ZOOM_LOD_LABELS_ZH,
  buildInteractiveOverlayModel,
  buildStarPolygon,
  computeDisplayZoomPercent,
  computeDynamicMaxZoom,
  computeNative1to1Scale,
  getZoomLodTier,
  hitTestMonumentalStreet,
  panViewport,
  resolveBackdropBounds,
  screenToWorld,
  worldToScreen,
  zoomAtPoint,
  type CanvasBackdropSource,
  type OverlayAnnotationNode,
  type OverlayPinNode,
  type OverlayRouteHandle,
  type OverlaySettlementNode,
} from '../renderer';
import {
  createTerrainSmoothMutation,
  type BBox,
  type CityUrbanZoneArchetype,
  type MapScaleUnit,
  type TerrainPointSample,
  type Vec2,
  type ViewportTransform,
} from '../schema';
import {
  collectOtherOverworldSettlementNames,
  type BathymetryHoverInfo,
  type UseMapStudioReturn,
} from '../state';
import {
  BATHYMETRY_ZONE_LABELS,
  ROUTE_KIND_LABELS,
  SCALE_UNIT_LABELS,
  SETTLEMENT_KIND_LABELS,
} from './labelsZh';
import { formatDistanceWithUnitZh } from './ScaleCalibratePopover';

interface MapViewportProps {
  studio: UseMapStudioReturn;
}

interface DragSettlementState {
  id: string;
  startScreen: Vec2;
  worldPos: Vec2;
  active: boolean;
  fromZLayer?: boolean;
}

interface DragRouteVertexState {
  routeId: string;
  pointerId: number;
  waypoints: Vec2[];
  activeIndex: number;
  insertedFromMidpoint: boolean;
  startScreen: Vec2;
  moved: boolean;
  fromZLayer?: boolean;
}

function pointToSegmentDistWorld(pt: Vec2, a: Vec2, b: Vec2): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-8) return Math.hypot(pt[0] - a[0], pt[1] - a[1]);
  const t = Math.max(0, Math.min(1, ((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / lenSq));
  return Math.hypot(pt[0] - (a[0] + dx * t), pt[1] - (a[1] + dy * t));
}

function distanceToPolylineWorld(pt: Vec2, pts: readonly Vec2[]): number {
  if (pts.length === 0) return Infinity;
  if (pts.length === 1) return Math.hypot(pt[0] - pts[0][0], pt[1] - pts[0][1]);
  let best = Infinity;
  for (let i = 1; i < pts.length; i += 1) {
    const d = pointToSegmentDistWorld(pt, pts[i - 1], pts[i]);
    if (d < best) best = d;
  }
  return best;
}

const ROUTE_HANDLE_HIT_PX = 12;
const ALL_CALIBRATION_UNITS: readonly MapScaleUnit[] = ['m', 'km', 'mi', 'leagues'];

const CITY_URBAN_ZONE_LEGEND_ITEMS: ReadonlyArray<{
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

const CITY_URBAN_ZONE_META: Record<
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

function pointInPolygonSimple(pt: Vec2, ring: readonly Vec2[]): boolean {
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

function buildCircleBrushRing(center: Vec2, radius: number, segments = 16): Vec2[] {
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

function findNearestRouteHandle(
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

const BASE_MAX_ZOOM = 6;
const DRAG_THRESHOLD_PX = 5;
const TERRAIN_BRUSH_THROTTLE_MS = 18;
const REALM_BRUSH_THROTTLE_MS = 72;

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function pointsToSvgAttr(points: readonly Vec2[]): string {
  return points.map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ');
}

function renderSettlementGlyph(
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

function renderAnnotationGlyph(ann: OverlayAnnotationNode, haloColor: string) {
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

function renderOverlayPin(pin: OverlayPinNode, fontSans: string) {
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

export function MapViewport({ studio }: MapViewportProps) {
  const {
    document: doc,
    scene,
    theme,
    viewport,
    mode,
    isEmbed,
    controls,
    atlasManifest,
    activeNodeId,
    nodesById,
    getNodeDocument,
    atlasBreadcrumb,
    activeParentSettlementName,
    generateDrawerOpen,
    setGenerateDrawerOpen,
    layersSearchOpen,
    panelsHidden,
    activeTool,
    toolSettings,
    routeDraft,
    setRouteDraft,
    polygonDraft,
    appendPolygonDraftPoint,
    commitPolygonDraft,
    geoDraft,
    appendGeoDraftPoint,
    commitGeoDraft,
    runMagicWandAtPoint,
    aiExtractOpen,
    openAiExtract,
    aiAutoState,
    stopAutoAiExtraction,
    backdropAiHintDismissed,
    dismissBackdropAiHint,
    aiCropMode,
    completeAiCropSelection,
    cancelAiCropSelection,
    selection,
    setSelection,
    hoveredEntityId,
    setHoveredEntityId,
    highlightedEntityIds,
    highlightColors,
    allOverlays,
    activeBackdrop,
    backdropOverviewImage,
    backdropLiveImage,
    backdropVersion,
    resolveBackdropTileImage,
    peekBackdropTileImage,
    pinVisibleBackdropTiles,
    importBackdropImage,
    requestReplaceCityBackdrop,
    zLayers,
    activeZLayerId,
    activeZLayer,
    onionSkin,
    getChildNodeForEntity,
    createAndEnterChildNode,
    enterChildNode,
    rerollStreetLayout,
    rebuildCurrentCityFromWorldbook,
    mountedWorldbook,
    openCityBlueprintModal,
    scalePopoverOpen,
    toggleScalePopover,
    openScalePopover,
    twoPointCalibration,
    pickTwoPointCalibrationPoint,
    resetTwoPointCalibrationPoints,
    cancelTwoPointCalibration,
    applyScaleUpdate,
    createNewProvince,
    upsertActiveZLayerAnnotation,
    upsertActiveZLayerSettlement,
    upsertActiveZLayerRoute,
    setViewportDirect,
    handleViewportResize,
    zoomByFactor,
    zoomToScale,
    fitToScreen,
    runMutation,
    beginBrushStroke,
    applyBrushStep,
    endBrushStroke,
    notifyMapClick,
    showToast,
  } = studio;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<MapCanvasRenderer | null>(null);

  const [spacePressed, setSpacePressed] = useState<boolean>(false);
  const [isPanning, setIsPanning] = useState<boolean>(false);
  const [pointerScreen, setPointerScreen] = useState<Vec2 | null>(null);
  const [dragSettlement, setDragSettlement] = useState<DragSettlementState | null>(null);
  const [dragRouteVertex, setDragRouteVertex] = useState<DragRouteVertexState | null>(null);
  const [bathymetryHover, setBathymetryHover] = useState<BathymetryHoverInfo | null>(null);
  const [terrainHover, setTerrainHover] = useState<TerrainPointSample | null>(null);
  const [cityZoneHover, setCityZoneHover] = useState<{
    districtName: string | null;
    zone: CityUrbanZoneArchetype;
  } | null>(null);
  const [cityZoneLegendOpen, setCityZoneLegendOpen] = useState<boolean>(false);
  const [aiCropDraft, setAiCropDraft] = useState<BBox | null>(null);
  const [canvasImageDragOver, setCanvasImageDragOver] = useState<boolean>(false);
  const [calibDistDraft, setCalibDistDraft] = useState<string>('500');
  const [calibUnitsDraft, setCalibUnitsDraft] = useState<MapScaleUnit>(
    doc.coordinateSystem.scale.units,
  );
  const dragDepthRef = useRef<number>(0);
  const streetBackdropInputRef = useRef<HTMLInputElement | null>(null);
  const calibInputRef = useRef<HTMLInputElement | null>(null);
  const provinceBrushAutoIdRef = useRef<string | null>(null);
  const lastTerrainHoverTimeRef = useRef<number>(0);
  const lastCityZoneHoverTimeRef = useRef<number>(0);

  const shouldShowCityZonePill =
    !isEmbed &&
    !panelsHidden &&
    Boolean(scene.streetLayout) &&
    !aiCropMode &&
    !twoPointCalibration.active;

  const indexedCityZoneBlocks = useMemo(() => {
    const sl = scene.streetLayout;
    if (!sl) return [];
    const list: Array<{
      zone: CityUrbanZoneArchetype;
      name: string | null;
      polygon: readonly Vec2[];
      minX: number;
      minY: number;
      maxX: number;
      maxY: number;
    }> = [];
    const allBlks = [...sl.blocks, ...(sl.suburbZones ?? [])];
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
  }, [scene.streetLayout]);

  const shouldShowTerrainHover =
    !isEmbed &&
    !panelsHidden &&
    activeZLayerId === 'surface' &&
    !scene.streetLayout &&
    (doc.view.layerVisibility.contours === true ||
      doc.view.layerVisibility.hypsometric === true ||
      Boolean(scene.hasSculptedTerrain) ||
      !activeBackdrop);

  // Sync sensible default distance when user finishes picking pointA and pointB
  useEffect(() => {
    if (twoPointCalibration.active && twoPointCalibration.pointA && twoPointCalibration.pointB) {
      const logicalDist = Math.hypot(
        twoPointCalibration.pointB[0] - twoPointCalibration.pointA[0],
        twoPointCalibration.pointB[1] - twoPointCalibration.pointA[1],
      );
      const currentScale = doc.coordinateSystem.scale;
      const estimated = logicalDist * currentScale.unitsPerLogicalUnit;
      const rounded =
        estimated >= 100
          ? Math.round(estimated)
          : estimated >= 10
            ? Math.round(estimated * 10) / 10
            : Math.max(0.1, Math.round(estimated * 100) / 100);
      setCalibDistDraft(String(rounded));
      setCalibUnitsDraft(currentScale.units);
      requestAnimationFrame(() => {
        calibInputRef.current?.focus();
        calibInputRef.current?.select();
      });
    }
  }, [
    doc.coordinateSystem.scale,
    twoPointCalibration.active,
    twoPointCalibration.pointA,
    twoPointCalibration.pointB,
  ]);

  useEffect(() => {
    if (activeZLayer.kind !== 'bathymetry') {
      setBathymetryHover(null);
    }
  }, [activeZLayer.kind]);

  useEffect(() => {
    if (!shouldShowTerrainHover) {
      setTerrainHover(null);
    }
  }, [shouldShowTerrainHover]);

  useEffect(() => {
    if (!shouldShowCityZonePill) {
      setCityZoneHover(null);
      setCityZoneLegendOpen(false);
    }
  }, [shouldShowCityZonePill]);

  useEffect(() => {
    if (!aiCropMode) {
      setAiCropDraft(null);
    }
  }, [aiCropMode]);

  // Refs for low-latency pointer handling without re-subscribing listeners
  const viewportRef = useRef<ViewportTransform>(viewport);
  viewportRef.current = viewport;

  const activePointersRef = useRef<Map<number, Vec2>>(new Map());
  const panStateRef = useRef<{
    pointerId: number;
    lastScreen: Vec2;
    startScreen: Vec2;
    moved: boolean;
    button: number;
  } | null>(null);
  const pinchStateRef = useRef<{
    lastDist: number;
    lastMid: Vec2;
  } | null>(null);
  const brushActivePointerRef = useRef<number | null>(null);
  const pendingTouchBrushRef = useRef<{
    pointerId: number;
    startScreen: Vec2;
    startWorld: Vec2;
  } | null>(null);
  const lastBrushTimeRef = useRef<number>(0);
  const lastBrushWorldRef = useRef<Vec2 | null>(null);
  const dragSettleRef = useRef<DragSettlementState | null>(null);
  dragSettleRef.current = dragSettlement;
  const dragRouteVertexRef = useRef<DragRouteVertexState | null>(null);
  dragRouteVertexRef.current = dragRouteVertex;
  const overlayRouteHandlesRef = useRef<readonly OverlayRouteHandle[] | undefined>(undefined);
  const aiCropDragRef = useRef<{
    pointerId: number;
    startScreen: Vec2;
    startWorld: Vec2;
    currentWorld: Vec2;
  } | null>(null);

  // Initialize Canvas renderer once
  useEffect(() => {
    const renderer = new MapCanvasRenderer();
    rendererRef.current = renderer;
    return () => {
      renderer.dispose();
      rendererRef.current = null;
    };
  }, []);

  // Measure container size via ResizeObserver
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const measure = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        handleViewportResize(Math.round(rect.width), Math.round(rect.height));
      }
    };

    measure();
    const ro = new ResizeObserver(() => measure());
    ro.observe(el);
    return () => ro.disconnect();
  }, [handleViewportResize]);

  // Spacebar temporary hand pan
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== 'Space') return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      setSpacePressed(true);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') {
        setSpacePressed(false);
      }
    };
    const onBlur = () => setSpacePressed(false);

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, []);

  const viewportDpr =
    typeof window !== 'undefined' && Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0
      ? window.devicePixelRatio
      : 1;

  const dynamicMinZoom = useMemo(() => {
    const vw = Math.max(120, viewport.viewportWidth || 1280);
    const vh = Math.max(120, viewport.viewportHeight || 720);
    const sw = Math.max(1, scene.width || 1600);
    const sh = Math.max(1, scene.height || 1000);
    const fitScale = Math.min((vw - 24) / sw, (vh - 24) / sh);
    return Math.min(0.25, Math.max(0.08, fitScale * 0.85));
  }, [scene.height, scene.width, viewport.viewportHeight, viewport.viewportWidth]);
  const minZoomRef = useRef<number>(dynamicMinZoom);
  minZoomRef.current = dynamicMinZoom;

  const dynamicMaxZoom = useMemo(
    () =>
      computeDynamicMaxZoom(
        scene.width,
        scene.height,
        activeBackdrop,
        BASE_MAX_ZOOM,
        undefined,
        { hasStreetLayout: Boolean(scene.streetLayout), dpr: viewportDpr },
      ),
    [activeBackdrop, scene.height, scene.streetLayout, scene.width, viewportDpr],
  );
  const maxZoomRef = useRef<number>(dynamicMaxZoom);
  maxZoomRef.current = dynamicMaxZoom;

  // Non-passive wheel listener for cursor-centered zooming (dynamicMinZoom .. dynamicMaxZoom up to 16x+ for 14K maps)
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const localPoint: Vec2 = [e.clientX - rect.left, e.clientY - rect.top];
      const delta = e.deltaMode === 1 ? e.deltaY * 18 : e.deltaY;
      const factor = Math.exp(-delta * 0.00145);
      const next = zoomAtPoint(
        viewportRef.current,
        localPoint,
        factor,
        minZoomRef.current,
        maxZoomRef.current,
      );
      setViewportDirect(next);
    };

    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [setViewportDirect]);

  // Compute UI-aware safe insets so compass rose & scale bar stay 100% unobstructed
  // alongside the 48px vertical left ToolDock, shifted GenerateDrawer (left-[72px] + 308px), bottom-center TimelineBar, and mobile chrome.
  const canvasSafeInsets = useMemo(() => {
    if (isEmbed || panelsHidden) {
      return { left: 0, bottom: 0, right: 0, top: 0 };
    }
    const vw = viewport.viewportWidth;
    if (vw < 768) {
      // Mobile: clear collapsed MobileSheet (72px) + Mini TimelineBar (46px) + editor entry/sub-bar
      const mobileBottom =
        mode === 'editor' ? (activeTool === 'select' ? 170 : 228) : 128;
      return { left: 0, bottom: mobileBottom, right: 0, top: 0 };
    }
    // Desktop: clear narrow 48px vertical left ToolDock (72px) or shifted GenerateDrawer (72 + 308 + 16 = 396px)
    const desktopLeft = generateDrawerOpen ? 396 : mode === 'editor' ? 72 : 0;
    const desktopRight = layersSearchOpen ? 348 : selection ? 320 : 0;
    // Lift compass + scale bar neatly above bottom-center TimelineBar on narrower desktop widths
    const desktopBottom = vw < 1280 || generateDrawerOpen ? 72 : 0;
    return { left: desktopLeft, bottom: desktopBottom, right: desktopRight, top: 0 };
  }, [
    activeTool,
    generateDrawerOpen,
    isEmbed,
    layersSearchOpen,
    mode,
    panelsHidden,
    selection,
    viewport.viewportWidth,
  ]);

  const backdropSource = useMemo<CanvasBackdropSource | null>(() => {
    if (!activeBackdrop) return null;
    return {
      config: activeBackdrop,
      overviewImage: backdropOverviewImage,
      liveSourceImage: backdropLiveImage,
      liveSourceWidth: activeBackdrop.width,
      liveSourceHeight: activeBackdrop.height,
      resolveTileImage: resolveBackdropTileImage,
      peekTileImage: peekBackdropTileImage,
      onVisibleTileHashes: pinVisibleBackdropTiles,
    };
  }, [
    activeBackdrop,
    backdropLiveImage,
    backdropOverviewImage,
    peekBackdropTileImage,
    pinVisibleBackdropTiles,
    resolveBackdropTileImage,
  ]);

  const onionSkinOption = useMemo(() => {
    if (!onionSkin.enabled) return null;
    const refLayer = onionSkin.targetZLayerId
      ? zLayers.find((l) => l.id === onionSkin.targetZLayerId) ?? null
      : null;
    return {
      enabled: true,
      opacity: onionSkin.opacity,
      targetZLayerId: onionSkin.targetZLayerId,
      targetZLayerKind: refLayer?.kind ?? 'surface',
      referenceLayer: refLayer,
    };
  }, [onionSkin.enabled, onionSkin.opacity, onionSkin.targetZLayerId, zLayers]);

  // Synchronous Canvas 2D frame paint matched strictly to React's SVG overlay viewport
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    const renderer = rendererRef.current;
    if (!canvas || !renderer) return;
    if (viewport.viewportWidth <= 0 || viewport.viewportHeight <= 0) return;

    renderer.render(canvas, scene, theme, {
      visibility: doc.view.layerVisibility,
      viewport,
      selectedEntityId: selection?.entityId ?? null,
      highlightedEntityIds,
      highlightColors,
      overlays: allOverlays,
      scaleConfig: doc.coordinateSystem.scale,
      renderInteractiveOnCanvas: false,
      drawScreenDecorations: true,
      decorationLayout: 'bottom-left',
      safeInsets: canvasSafeInsets,
      showFrame: false,
      backdropSource,
      activeZLayerKind: activeZLayer.kind,
      activeZLayer,
      onionSkin: onionSkinOption,
      verticalPortals: doc.verticalPortals,
    });
  }, [
    activeZLayer,
    allOverlays,
    backdropSource,
    backdropVersion,
    canvasSafeInsets,
    doc.coordinateSystem.scale,
    doc.verticalPortals,
    doc.view.layerVisibility,
    highlightColors,
    highlightedEntityIds,
    onionSkinOption,
    scene,
    selection?.entityId,
    theme,
    viewport,
  ]);

  // Compute lightweight (<300 nodes) SVG overlay model sharing the exact same ViewportTransform
  const overlayModel = useMemo(
    () =>
      buildInteractiveOverlayModel(scene, theme, doc.view.layerVisibility, viewport, {
        selectedEntityId: selection?.entityId ?? null,
        hoveredEntityId,
        highlightedEntityIds,
        highlightColors,
        overlays: allOverlays,
        scaleConfig: doc.coordinateSystem.scale,
        activeZLayerKind: activeZLayer.kind,
        activeZLayer,
        readonly: isEmbed || mode !== 'editor',
      }),
    [
      activeZLayer,
      allOverlays,
      doc.coordinateSystem.scale,
      doc.view.layerVisibility,
      highlightColors,
      highlightedEntityIds,
      hoveredEntityId,
      isEmbed,
      mode,
      scene,
      selection?.entityId,
      theme,
      viewport,
    ],
  );
  overlayRouteHandlesRef.current = overlayModel.selectedRouteHandles;

  const getLocalScreenPoint = useCallback((clientX: number, clientY: number): Vec2 => {
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return [clientX, clientY];
    return [clientX - rect.left, clientY - rect.top];
  }, []);

  /**
   * Finds a settlement / RPG landmark owned by the active non-surface Z-layer (e.g. 1F/2F/3F/B1)
   * using either point proximity or RenderedCityLandmark composite footprint bounding box.
   */
  const findHitZLayerSettlement = useCallback(
    (worldPt: Vec2, tolerance: number) => {
      const zList = activeZLayer.settlements ?? [];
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
      const renderedLandmarks = scene.streetLayout?.landmarks ?? [];
      for (const lm of renderedLandmarks) {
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
    },
    [activeZLayer.settlements, scene.streetLayout?.landmarks],
  );

  /**
   * Finds a route owned by the active non-surface Z-layer (e.g. subterranean / 1F / 2F / B1)
   * so non-surface routes are 100% selectable, editable, and deletable.
   */
  const findHitZLayerRoute = useCallback(
    (worldPt: Vec2, tolerance: number) => {
      if (doc.view.layerVisibility.routes === false) return null;
      const zRoutes = activeZLayer.routes ?? [];
      if (zRoutes.length === 0) return null;

      let best: (typeof zRoutes)[number] | null = null;
      let bestDist = Infinity;
      const hitTol = Math.max(8, tolerance * 1.15);

      for (const r of zRoutes) {
        if (!r.waypoints || r.waypoints.length < 2) continue;
        const d = distanceToPolylineWorld(worldPt, r.waypoints);
        if (d <= hitTol && d < bestDist) {
          bestDist = d;
          best = r;
        }
      }
      return best;
    },
    [activeZLayer.routes, doc.view.layerVisibility.routes],
  );

  const applyBrushAtWorld = useCallback(
    (worldPt: Vec2, force = false) => {
      // Strictly isolate non-surface Z-layers from surface terrain & realm paint brushes
      if (activeZLayer.kind !== 'surface') {
        return;
      }
      const now = performance.now();
      const radius =
        activeTool === 'terrain'
          ? toolSettings.terrainBrushRadius
          : toolSettings.realmBrushRadius;
      const throttleMs =
        activeTool === 'terrain'
          ? TERRAIN_BRUSH_THROTTLE_MS
          : REALM_BRUSH_THROTTLE_MS;

      if (!force) {
        const dt = now - lastBrushTimeRef.current;
        const prevPt = lastBrushWorldRef.current;
        const distMoved = prevPt
          ? Math.hypot(worldPt[0] - prevPt[0], worldPt[1] - prevPt[1])
          : Infinity;
        if (dt < throttleMs && distMoved < radius * 0.25) {
          return;
        }
      }

      lastBrushTimeRef.current = now;
      lastBrushWorldRef.current = worldPt;

      if (activeTool === 'terrain') {
        const jagged = toolSettings.terrainBrushJagged
          ? toolSettings.terrainBrushJaggedStrength
          : 0;
        const sharpness = toolSettings.terrainBrushSharpness;
        const seaLevel = doc.generator.params.seaLevel ?? 0.45;
        if (toolSettings.terrainBrushMode === 'set_biome') {
          applyBrushStep(
            {
              type: 'terrain:modify',
              mode: 'set_biome',
              center: worldPt,
              radius,
              biome: toolSettings.terrainBrushBiome,
              falloff: 'flat',
              jagged,
              skipHydrology: true,
            },
            '绘制生物群系',
          );
        } else if (toolSettings.terrainBrushMode === 'smooth') {
          applyBrushStep(
            createTerrainSmoothMutation({
              center: worldPt,
              radius,
              delta: 0.5,
              falloff: 'smooth',
              falloffSharpness: sharpness,
              jagged,
              skipHydrology: true,
            }),
            '笔刷平滑地形',
          );
        } else if (toolSettings.terrainBrushMode === 'hill') {
          applyBrushStep(
            {
              type: 'terrain:modify',
              mode: 'set_elevation',
              center: worldPt,
              radius,
              elevation: Math.min(0.84, seaLevel + 0.24),
              falloff: 'smooth',
              falloffSharpness: sharpness,
              jagged,
              skipHydrology: true,
            },
            '笔刷雕刻丘陵',
          );
        } else if (toolSettings.terrainBrushMode === 'plain') {
          applyBrushStep(
            {
              type: 'terrain:modify',
              mode: 'set_elevation',
              center: worldPt,
              radius,
              elevation: Math.min(0.68, seaLevel + 0.09),
              falloff: 'smooth',
              falloffSharpness: sharpness,
              jagged,
              skipHydrology: true,
            },
            '笔刷铺展平原陆地',
          );
        } else if (
          toolSettings.terrainBrushMode === 'raise' ||
          toolSettings.terrainBrushMode === 'lower'
        ) {
          applyBrushStep(
            {
              type: 'terrain:modify',
              mode: toolSettings.terrainBrushMode,
              center: worldPt,
              radius,
              delta: 0.16,
              falloff: 'smooth',
              falloffSharpness: sharpness,
              jagged,
              skipHydrology: true,
            },
            toolSettings.terrainBrushMode === 'raise' ? '笔刷抬高山脉' : '笔刷挖为海洋',
          );
        }
      } else if (activeTool === 'realm') {
        const isEraser = toolSettings.realmToolMode === 'eraser';
        if (toolSettings.territoryEditTarget === 'province') {
          const circleRing = buildCircleBrushRing(worldPt, radius, 16);
          const provinces = doc.layers.provinces ?? [];
          if (isEraser) {
            const brushMinX = worldPt[0] - radius - 2;
            const brushMinY = worldPt[1] - radius - 2;
            const brushMaxX = worldPt[0] + radius + 2;
            const brushMaxY = worldPt[1] + radius + 2;
            for (const prov of provinces) {
              if (prov.locked || prov.polygons.length === 0) continue;
              let touchesBBox = false;
              for (const poly of prov.polygons) {
                const outer = poly[0];
                if (!outer) continue;
                let pMinX = Infinity;
                let pMinY = Infinity;
                let pMaxX = -Infinity;
                let pMaxY = -Infinity;
                for (const [px, py] of outer) {
                  if (px < pMinX) pMinX = px;
                  if (py < pMinY) pMinY = py;
                  if (px > pMaxX) pMaxX = px;
                  if (py > pMaxY) pMaxY = py;
                }
                if (
                  pMaxX >= brushMinX &&
                  pMinX <= brushMaxX &&
                  pMaxY >= brushMinY &&
                  pMinY <= brushMaxY
                ) {
                  touchesBBox = true;
                  break;
                }
              }
              if (!touchesBBox) continue;
              const remaining = subtractRealmOverlap(prov.polygons, [[circleRing]]);
              applyBrushStep(
                {
                  type: 'province:update',
                  id: prov.id,
                  patch: { polygons: remaining },
                },
                `擦除行省「${prov.name}」边界`,
              );
            }
            return;
          }

          let targetProvId =
            toolSettings.provinceBrushTargetId ?? provinceBrushAutoIdRef.current;
          if (!targetProvId || !provinces.some((p) => p.id === targetProvId)) {
            targetProvId = createNewProvince();
            provinceBrushAutoIdRef.current = targetProvId;
          }
          if (targetProvId) {
            const targetProv = provinces.find((p) => p.id === targetProvId);
            applyBrushStep(
              {
                type: 'province:addPolygon',
                provinceId: targetProvId,
                ring: circleRing,
                mode: 'append',
                smoothPasses: 0,
                subtractOthers: toolSettings.realmSubtractOthers,
              },
              targetProv ? `涂抹行省「${targetProv.name}」边界` : '涂抹行省边界',
            );
          }
          return;
        }

        const targetRealm =
          !isEraser && toolSettings.realmBrushTargetId
            ? doc.layers.realms.find((r) => r.id === toolSettings.realmBrushTargetId)
            : null;
        applyBrushStep(
          {
            type: 'territory:transfer',
            targetRealmId: targetRealm ? targetRealm.id : null,
            center: worldPt,
            radius,
            updateSettlements: true,
            allowAnyCanvas: true,
          },
          targetRealm ? `扩划「${targetRealm.name}」疆域` : '擦除势力疆域为无主之地',
        );
      }
    },
    [
      activeTool,
      activeZLayer.kind,
      applyBrushStep,
      createNewProvince,
      doc.generator.params.seaLevel,
      doc.layers.provinces,
      doc.layers.realms,
      toolSettings,
    ],
  );

  const handleEditorToolClick = useCallback(
    (
      worldPt: Vec2,
      screenPt: Vec2,
      modifiers: { shift: boolean; ctrl: boolean; alt: boolean; meta: boolean },
    ) => {
      const clampedWorld: Vec2 = [
        Math.round(clamp(worldPt[0], 10, scene.width - 10) * 10) / 10,
        Math.round(clamp(worldPt[1], 10, scene.height - 10) * 10) / 10,
      ];
      const worldTolerance = Math.max(10, 15 / Math.max(0.35, viewportRef.current.scale));

      if (mode !== 'editor' || activeTool === 'select') {
        // When editing a non-surface Z-layer, prioritize hitting entities owned by this Z-layer
        if (activeZLayerId !== 'surface') {
          const zSettle = findHitZLayerSettlement(worldPt, worldTolerance);
          if (zSettle) {
            setSelection({ layer: 'settlements', entityId: zSettle.id });
            return;
          }
          const zAnn = (activeZLayer.annotations ?? []).find(
            (a) => Math.hypot(a.position[0] - worldPt[0], a.position[1] - worldPt[1]) <= worldTolerance * 1.25,
          );
          if (zAnn) {
            setSelection({ layer: 'annotations', entityId: zAnn.id });
            return;
          }
          const zRoute = findHitZLayerRoute(worldPt, worldTolerance);
          if (zRoute) {
            setSelection({ layer: 'routes', entityId: zRoute.id });
            return;
          }
          const hitStreet = hitTestMonumentalStreet(scene.streetLayout, worldPt, worldTolerance);
          if (hitStreet) {
            setSelection({
              layer: 'routes',
              entityId: `${MONUMENTAL_STREET_SELECTION_PREFIX}${hitStreet.id}`,
            });
            return;
          }
          // Reference layer under onion skin is strictly locked against accidental clicks
          if (activeZLayer.kind !== 'bathymetry') {
            setSelection(null);
            return;
          }
        }

        const hit = hitTest(scene, worldPt, worldTolerance, allOverlays, {
          layerVisibility: doc.view.layerVisibility,
          includeRegions: true,
        });
        if (
          scene.streetLayout &&
          hit.kind !== 'overlay' &&
          hit.kind !== 'settlement' &&
          hit.kind !== 'annotation' &&
          hit.kind !== 'route'
        ) {
          const hitStreet = hitTestMonumentalStreet(scene.streetLayout, worldPt, worldTolerance);
          if (hitStreet) {
            setSelection({
              layer: 'routes',
              entityId: `${MONUMENTAL_STREET_SELECTION_PREFIX}${hitStreet.id}`,
            });
            return;
          }
        }
        notifyMapClick(hit, screenPt, modifiers);
        return;
      }

      if (activeTool === 'settlement') {
        const kind = toolSettings.settlementKind;
        const kindLabel = SETTLEMENT_KIND_LABELS[kind];
        if (activeZLayerId !== 'surface') {
          const zList = activeZLayer.settlements ?? [];
          const createdId = upsertActiveZLayerSettlement({
            name: `${activeZLayer.label}${kindLabel} ${zList.length + 1}`,
            kind,
            status: 'thriving',
            importance: 3,
            position: clampedWorld,
            source: 'manual',
          });
          if (createdId) {
            setSelection({ layer: 'settlements', entityId: createdId });
          }
          const layerDisplay = activeZLayer.label.endsWith('层')
            ? activeZLayer.label
            : `${activeZLayer.label}层`;
          showToast(`已在「${layerDisplay}」新建${kindLabel}`, 'success');
          return;
        }
        const nextNum = doc.layers.settlements.length + 1;
        const res = runMutation(
          {
            type: 'settlement:create',
            settlement: {
              name: `新${kindLabel} ${nextNum}`,
              kind,
              status: 'thriving',
              position: clampedWorld,
              source: 'manual',
            },
          },
          { actor: 'user' },
        );
        const createdId = res.affectedEntityIds[0];
        if (createdId) {
          setSelection({ layer: 'settlements', entityId: createdId });
        }
        showToast(`已新建${kindLabel}，可在右侧面板修改名称与属性`, 'success');
        return;
      }

      if (activeTool === 'route') {
        const hit = hitTest(scene, worldPt, worldTolerance * 1.25, [], {
          layerVisibility: doc.view.layerVisibility,
          includeRegions: false,
        });
        const snappedSettlement =
          activeZLayerId === 'surface' && hit.kind === 'settlement' && hit.entityId
            ? doc.layers.settlements.find((s) => s.id === hit.entityId)
            : undefined;

        const targetPoint: Vec2 = snappedSettlement
          ? [snappedSettlement.position[0], snappedSettlement.position[1]]
          : clampedWorld;
        const targetId = snappedSettlement?.id ?? null;
        const targetLabel = snappedSettlement?.name ?? '自定义点位';

        if (!routeDraft) {
          setRouteDraft({
            fromId: targetId,
            fromPoint: targetPoint,
            fromLabel: targetLabel,
          });
          showToast(
            `已选起点「${targetLabel}」，请点击终点城镇或画布完成${ROUTE_KIND_LABELS[toolSettings.routeKind]}修筑`,
            'info',
          );
          return;
        }

        if (targetId && routeDraft.fromId && targetId === routeDraft.fromId) {
          showToast('终点与起点相同，请选择另一座城镇或画布位置', 'warning');
          return;
        }

        const kind = toolSettings.routeKind;
        const kindLabel = ROUTE_KIND_LABELS[kind];
        const routeName =
          routeDraft.fromId && targetId
            ? `${routeDraft.fromLabel}—${targetLabel}${kindLabel}`
            : `新${kindLabel} ${(activeZLayerId === 'surface' ? doc.layers.routes.length : (activeZLayer.routes?.length ?? 0)) + 1}`;

        if (activeZLayerId !== 'surface') {
          const createdId = upsertActiveZLayerRoute({
            name: routeName,
            kind,
            status: 'active',
            fromId: null,
            toId: null,
            waypoints: [routeDraft.fromPoint, targetPoint],
            source: 'manual',
          });
          setRouteDraft(null);
          if (createdId) {
            setSelection({ layer: 'routes', entityId: createdId });
          }
          const layerDisplay = activeZLayer.label.endsWith('层')
            ? activeZLayer.label
            : `${activeZLayer.label}层`;
          showToast(`已在「${layerDisplay}」修筑「${routeName}」`, 'success');
          return;
        }

        const res = runMutation(
          {
            type: 'route:create',
            route: {
              name: routeName,
              kind,
              status: 'active',
              fromId: routeDraft.fromId,
              toId: targetId,
              autoPath: Boolean(routeDraft.fromId && targetId),
              waypoints:
                routeDraft.fromId && targetId
                  ? undefined
                  : [routeDraft.fromPoint, targetPoint],
              source: 'manual',
            },
          },
          { actor: 'user' },
        );

        setRouteDraft(null);
        const createdId = res.affectedEntityIds[0];
        if (createdId) {
          setSelection({ layer: 'routes', entityId: createdId });
        }
        showToast(`已修筑「${routeName}」`, 'success');
        return;
      }

      if (activeTool === 'annotation') {
        const preset = toolSettings.annotationPreset;
        const styleMap = {
          pin: {
            kind: 'pin' as const,
            text:
              activeZLayer.kind === 'bathymetry'
                ? '海底遗迹 / 沉船点'
                : '新地图标注',
            style: { color: theme.overlays.questColor },
          },
          warning: {
            kind: 'pin' as const,
            text: '危险警示点',
            style: { color: theme.overlays.alertColor, badge: '警示', icon: 'warning' },
          },
          battle: {
            kind: 'pin' as const,
            text: '战役发生地',
            style: { color: theme.overlays.armyColor, badge: '战地', icon: 'battle' },
          },
          label: {
            kind: 'label' as const,
            text: '新地理标注',
            style: { color: theme.typography.settlementColor, fontSize: 13 },
          },
        }[preset];

        if (activeZLayerId !== 'surface') {
          const createdId = upsertActiveZLayerAnnotation({
            kind: styleMap.kind,
            text: styleMap.text,
            position: clampedWorld,
            style: styleMap.style,
            source: 'manual',
          });
          if (createdId) {
            setSelection({ layer: 'annotations', entityId: createdId });
          }
          const layerDisplay = activeZLayer.label.endsWith('层')
            ? activeZLayer.label
            : `${activeZLayer.label}层`;
          showToast(`已在「${layerDisplay}」添加标注`, 'success');
          return;
        }

        const res = runMutation(
          {
            type: 'annotation:upsert',
            annotation: {
              kind: styleMap.kind,
              text: styleMap.text,
              position: clampedWorld,
              style: styleMap.style,
              source: 'manual',
            },
          },
          { actor: 'user' },
        );
        const createdId = res.affectedEntityIds[0];
        if (createdId) {
          setSelection({ layer: 'annotations', entityId: createdId });
        }
        showToast('已添加地图标注，可在右侧面板修改文字', 'success');
        return;
      }

      if (
        activeTool === 'terrain' &&
        (toolSettings.terrainBrushMode === 'river' ||
          toolSettings.terrainBrushMode === 'lake')
      ) {
        if (activeZLayer.kind !== 'surface') {
          showToast(
            `当前位于「${activeZLayer.label}」，地形与河湖画笔仅在地表层可用`,
            'warning',
          );
          return;
        }
        const geoPoint: Vec2 = [
          Math.round(clamp(worldPt[0], 0, scene.width) * 10) / 10,
          Math.round(clamp(worldPt[1], 0, scene.height) * 10) / 10,
        ];
        if (toolSettings.terrainBrushMode === 'lake' && geoDraft.length >= 3) {
          const firstScreen = worldToScreen(geoDraft[0], viewportRef.current);
          if (
            Math.hypot(screenPt[0] - firstScreen[0], screenPt[1] - firstScreen[1]) <= 14
          ) {
            commitGeoDraft();
            return;
          }
        }
        if (geoDraft.length > 0) {
          const lastScreen = worldToScreen(
            geoDraft[geoDraft.length - 1],
            viewportRef.current,
          );
          if (
            Math.hypot(screenPt[0] - lastScreen[0], screenPt[1] - lastScreen[1]) < 4
          ) {
            return;
          }
        }
        appendGeoDraftPoint(geoPoint);
        return;
      }

      if (activeTool === 'realm') {
        if (activeZLayer.kind !== 'surface') {
          showToast(
            `当前位于「${activeZLayer.label}」，国家与行省疆域画笔仅在地表层可用`,
            'warning',
          );
          return;
        }
        if (toolSettings.realmToolMode === 'polygon') {
          const polyPoint: Vec2 = [
            Math.round(clamp(worldPt[0], 0, scene.width) * 10) / 10,
            Math.round(clamp(worldPt[1], 0, scene.height) * 10) / 10,
          ];
          if (polygonDraft.length >= 3) {
            const firstScreen = worldToScreen(polygonDraft[0], viewportRef.current);
            if (
              Math.hypot(screenPt[0] - firstScreen[0], screenPt[1] - firstScreen[1]) <= 14
            ) {
              commitPolygonDraft();
              return;
            }
          }
          if (polygonDraft.length > 0) {
            const lastScreen = worldToScreen(
              polygonDraft[polygonDraft.length - 1],
              viewportRef.current,
            );
            if (
              Math.hypot(screenPt[0] - lastScreen[0], screenPt[1] - lastScreen[1]) < 4
            ) {
              // Avoid duplicate tail vertex right before a closing double-click
              return;
            }
          }
          appendPolygonDraftPoint(polyPoint);
          return;
        }

        if (toolSettings.realmToolMode === 'wand') {
          void runMagicWandAtPoint(worldPt);
          return;
        }
      }
    },
    [
      activeTool,
      activeZLayer,
      activeZLayerId,
      allOverlays,
      appendGeoDraftPoint,
      appendPolygonDraftPoint,
      commitGeoDraft,
      commitPolygonDraft,
      doc.layers.routes.length,
      doc.layers.settlements,
      doc.view.layerVisibility,
      findHitZLayerRoute,
      findHitZLayerSettlement,
      geoDraft,
      mode,
      notifyMapClick,
      polygonDraft,
      routeDraft,
      runMagicWandAtPoint,
      runMutation,
      scene,
      setRouteDraft,
      setSelection,
      showToast,
      theme.overlays.alertColor,
      theme.overlays.armyColor,
      theme.overlays.questColor,
      theme.typography.settlementColor,
      toolSettings,
      upsertActiveZLayerAnnotation,
      upsertActiveZLayerRoute,
      upsertActiveZLayerSettlement,
    ],
  );

  const onPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.button === 2) return;
      const screenPt = getLocalScreenPoint(e.clientX, e.clientY);
      setPointerScreen(screenPt);

      activePointersRef.current.set(e.pointerId, screenPt);
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Ignore capture failure on synthetic events
      }

      // Two-finger pinch-to-zoom initialization
      if (activePointersRef.current.size === 2) {
        const pts = Array.from(activePointersRef.current.values());
        const dist = Math.hypot(pts[1][0] - pts[0][0], pts[1][1] - pts[0][1]);
        const mid: Vec2 = [(pts[0][0] + pts[1][0]) * 0.5, (pts[0][1] + pts[1][1]) * 0.5];
        pinchStateRef.current = { lastDist: Math.max(1, dist), lastMid: mid };
        panStateRef.current = null;
        pendingTouchBrushRef.current = null;
        aiCropDragRef.current = null;
        setAiCropDraft(null);
        if (brushActivePointerRef.current !== null) {
          brushActivePointerRef.current = null;
          endBrushStroke();
        }
        setDragSettlement(null);
        return;
      }

      const worldPt = screenToWorld(screenPt, viewportRef.current);
      const isForcePan = e.button === 1 || spacePressed;

      // Two-point scale calibration click picking (pan still works via Space/middle mouse)
      if (twoPointCalibration.active && !isForcePan && e.button === 0) {
        if (!twoPointCalibration.pointB) {
          const clampedPt: Vec2 = [
            clamp(worldPt[0], 0, scene.width),
            clamp(worldPt[1], 0, scene.height),
          ];
          pickTwoPointCalibrationPoint(clampedPt);
        }
        return;
      }

      // AI 1:1 local drag-crop selection mode
      if (aiCropMode && !isForcePan && e.button === 0) {
        const startWorld: Vec2 = [
          clamp(worldPt[0], 0, scene.width),
          clamp(worldPt[1], 0, scene.height),
        ];
        aiCropDragRef.current = {
          pointerId: e.pointerId,
          startScreen: screenPt,
          startWorld,
          currentWorld: startWorld,
        };
        setAiCropDraft([startWorld[0], startWorld[1], startWorld[0], startWorld[1]]);
        return;
      }

      // Selected route handle drag / midpoint '+' bend insertion (works on BOTH surface and non-surface Z-layers!)
      if (
        mode === 'editor' &&
        !isEmbed &&
        !isForcePan &&
        e.button === 0 &&
        overlayRouteHandlesRef.current &&
        overlayRouteHandlesRef.current.length > 0
      ) {
        const hitHandle = findNearestRouteHandle(
          overlayRouteHandlesRef.current,
          screenPt,
          ROUTE_HANDLE_HIT_PX,
        );
        if (hitHandle) {
          const isZRoute = activeZLayerId !== 'surface';
          const candidateRoutes = isZRoute
            ? (activeZLayer.routes ?? [])
            : doc.layers.routes;
          const rte = candidateRoutes.find((r) => r.id === hitHandle.routeId);
          if (rte) {
            if (rte.locked) {
              showToast(`路线「${rte.name}」已锁定，无法拖动拐点`, 'warning');
              return;
            }
            const clonedWaypoints = rte.waypoints.map((p): Vec2 => [p[0], p[1]]);
            if (hitHandle.kind === 'midpoint') {
              const insertIdx = clamp(hitHandle.index + 1, 1, clonedWaypoints.length);
              const insertedPt: Vec2 = [
                Math.round(clamp(hitHandle.worldPosition[0], 4, scene.width - 4) * 10) / 10,
                Math.round(clamp(hitHandle.worldPosition[1], 4, scene.height - 4) * 10) / 10,
              ];
              clonedWaypoints.splice(insertIdx, 0, insertedPt);
              setDragRouteVertex({
                routeId: rte.id,
                pointerId: e.pointerId,
                waypoints: clonedWaypoints,
                activeIndex: insertIdx,
                insertedFromMidpoint: true,
                startScreen: screenPt,
                moved: false,
                fromZLayer: isZRoute,
              });
              return;
            }
            if (hitHandle.index >= 0 && hitHandle.index < clonedWaypoints.length) {
              setDragRouteVertex({
                routeId: rte.id,
                pointerId: e.pointerId,
                waypoints: clonedWaypoints,
                activeIndex: hitHandle.index,
                insertedFromMidpoint: false,
                startScreen: screenPt,
                moved: false,
                fromZLayer: isZRoute,
              });
              return;
            }
          }
        }
      }

      const isTerrainDragBrush =
        activeTool === 'terrain' &&
        toolSettings.terrainBrushMode !== 'river' &&
        toolSettings.terrainBrushMode !== 'lake';
      const isRealmDragBrush =
        activeTool === 'realm' &&
        (toolSettings.realmToolMode === 'brush' ||
          toolSettings.realmToolMode === 'eraser');
      const isBrushTool =
        mode === 'editor' &&
        activeZLayer.kind === 'surface' &&
        (isTerrainDragBrush || isRealmDragBrush);
      const canBrushWithPointer =
        isBrushTool &&
        !isForcePan &&
        e.button === 0 &&
        (e.pointerType !== 'touch' || toolSettings.touchDrawLocked);

      if (canBrushWithPointer) {
        if (e.pointerType === 'touch') {
          // Defer touch stroke start slightly so a 2-finger pinch-zoom never leaves an accidental dab
          pendingTouchBrushRef.current = {
            pointerId: e.pointerId,
            startScreen: screenPt,
            startWorld: worldPt,
          };
          return;
        }
        brushActivePointerRef.current = e.pointerId;
        lastBrushTimeRef.current = 0;
        lastBrushWorldRef.current = null;
        beginBrushStroke();
        applyBrushAtWorld(worldPt, true);
        return;
      }

      // Settlement / city landmark direct drag in editor select mode (surface AND 1F/2F/3F/B1 floor layers)
      if (mode === 'editor' && activeTool === 'select' && !isForcePan && e.button === 0) {
        const tol = Math.max(11, 15 / Math.max(0.35, viewportRef.current.scale));
        if (activeZLayerId !== 'surface') {
          const zStl = findHitZLayerSettlement(worldPt, tol);
          if (zStl) {
            setDragSettlement({
              id: zStl.id,
              startScreen: screenPt,
              worldPos: [zStl.position[0], zStl.position[1]],
              active: false,
              fromZLayer: true,
            });
            panStateRef.current = {
              pointerId: e.pointerId,
              lastScreen: screenPt,
              startScreen: screenPt,
              moved: false,
              button: e.button,
            };
            return;
          }
        } else {
          const hit = hitTest(scene, worldPt, tol, allOverlays, {
            layerVisibility: doc.view.layerVisibility,
            includeRegions: false,
          });
          if (hit.kind === 'settlement' && hit.entityId) {
            const stl = doc.layers.settlements.find((s) => s.id === hit.entityId);
            if (stl) {
              setDragSettlement({
                id: stl.id,
                startScreen: screenPt,
                worldPos: [stl.position[0], stl.position[1]],
                active: false,
                fromZLayer: false,
              });
              panStateRef.current = {
                pointerId: e.pointerId,
                lastScreen: screenPt,
                startScreen: screenPt,
                moved: false,
                button: e.button,
              };
              return;
            }
          }
        }
      }

      // Default: track pan (or click on release if movement < DRAG_THRESHOLD_PX)
      panStateRef.current = {
        pointerId: e.pointerId,
        lastScreen: screenPt,
        startScreen: screenPt,
        moved: false,
        button: e.button,
      };
      if (isForcePan) {
        setIsPanning(true);
      }
    },
    [
      activeTool,
      activeZLayer.kind,
      activeZLayer.routes,
      activeZLayerId,
      aiCropMode,
      allOverlays,
      applyBrushAtWorld,
      beginBrushStroke,
      doc.layers.routes,
      doc.layers.settlements,
      doc.view.layerVisibility,
      endBrushStroke,
      findHitZLayerSettlement,
      getLocalScreenPoint,
      isEmbed,
      mode,
      pickTwoPointCalibrationPoint,
      scene,
      showToast,
      spacePressed,
      toolSettings.realmToolMode,
      toolSettings.terrainBrushMode,
      toolSettings.touchDrawLocked,
      twoPointCalibration.active,
      twoPointCalibration.pointB,
    ],
  );

  const onPointerMove = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      const screenPt = getLocalScreenPoint(e.clientX, e.clientY);
      setPointerScreen(screenPt);

      if (activePointersRef.current.has(e.pointerId)) {
        activePointersRef.current.set(e.pointerId, screenPt);
      }

      // Handle 2-finger pinch zoom & pan
      if (activePointersRef.current.size === 2 && pinchStateRef.current) {
        const pts = Array.from(activePointersRef.current.values());
        const dist = Math.max(1, Math.hypot(pts[1][0] - pts[0][0], pts[1][1] - pts[0][1]));
        const mid: Vec2 = [(pts[0][0] + pts[1][0]) * 0.5, (pts[0][1] + pts[1][1]) * 0.5];

        const prev = pinchStateRef.current;
        const dx = mid[0] - prev.lastMid[0];
        const dy = mid[1] - prev.lastMid[1];
        const ratio = dist / prev.lastDist;

        let nextVp = panViewport(viewportRef.current, dx, dy);
        nextVp = zoomAtPoint(nextVp, mid, ratio, minZoomRef.current, maxZoomRef.current);
        setViewportDirect(nextVp);

        pinchStateRef.current = { lastDist: dist, lastMid: mid };
        return;
      }

      // Active route vertex / midpoint bend-point dragging
      const curRouteDrag = dragRouteVertexRef.current;
      if (curRouteDrag && curRouteDrag.pointerId === e.pointerId) {
        const totalDist = Math.hypot(
          screenPt[0] - curRouteDrag.startScreen[0],
          screenPt[1] - curRouteDrag.startScreen[1],
        );
        if (
          curRouteDrag.moved ||
          curRouteDrag.insertedFromMidpoint ||
          totalDist > 2.5
        ) {
          const wp = screenToWorld(screenPt, viewportRef.current);
          const clamped: Vec2 = [
            Math.round(clamp(wp[0], 4, scene.width - 4) * 10) / 10,
            Math.round(clamp(wp[1], 4, scene.height - 4) * 10) / 10,
          ];
          const nextWps = curRouteDrag.waypoints.map((p): Vec2 => [p[0], p[1]]);
          nextWps[curRouteDrag.activeIndex] = clamped;
          setDragRouteVertex({
            ...curRouteDrag,
            waypoints: nextWps,
            moved: true,
          });
        }
        return;
      }

      // Active AI 1:1 local drag-crop selection
      const cropDrag = aiCropDragRef.current;
      if (cropDrag && cropDrag.pointerId === e.pointerId) {
        const wp = screenToWorld(screenPt, viewportRef.current);
        const clamped: Vec2 = [
          clamp(wp[0], 0, scene.width),
          clamp(wp[1], 0, scene.height),
        ];
        cropDrag.currentWorld = clamped;
        setAiCropDraft([
          Math.min(cropDrag.startWorld[0], clamped[0]),
          Math.min(cropDrag.startWorld[1], clamped[1]),
          Math.max(cropDrag.startWorld[0], clamped[0]),
          Math.max(cropDrag.startWorld[1], clamped[1]),
        ]);
        return;
      }

      // Promote pending single-finger touch brush once finger moves past jitter threshold
      const pendingTouch = pendingTouchBrushRef.current;
      if (pendingTouch && pendingTouch.pointerId === e.pointerId) {
        const movedDist = Math.hypot(
          screenPt[0] - pendingTouch.startScreen[0],
          screenPt[1] - pendingTouch.startScreen[1],
        );
        if (movedDist >= 3) {
          pendingTouchBrushRef.current = null;
          brushActivePointerRef.current = e.pointerId;
          lastBrushTimeRef.current = 0;
          lastBrushWorldRef.current = null;
          beginBrushStroke();
          applyBrushAtWorld(pendingTouch.startWorld, true);
          const worldPt = screenToWorld(screenPt, viewportRef.current);
          applyBrushAtWorld(worldPt, false);
        }
        return;
      }

      // Active brush dragging
      if (brushActivePointerRef.current === e.pointerId) {
        const worldPt = screenToWorld(screenPt, viewportRef.current);
        applyBrushAtWorld(worldPt, false);
        return;
      }

      // Active settlement dragging
      const curDrag = dragSettleRef.current;
      if (curDrag && panStateRef.current?.pointerId === e.pointerId) {
        const totalDist = Math.hypot(
          screenPt[0] - curDrag.startScreen[0],
          screenPt[1] - curDrag.startScreen[1],
        );
        if (curDrag.active || totalDist > DRAG_THRESHOLD_PX) {
          const wp = screenToWorld(screenPt, viewportRef.current);
          const clamped: Vec2 = [
            Math.round(clamp(wp[0], 10, scene.width - 10) * 10) / 10,
            Math.round(clamp(wp[1], 10, scene.height - 10) * 10) / 10,
          ];
          setDragSettlement({
            ...curDrag,
            active: true,
            worldPos: clamped,
          });
          panStateRef.current.moved = true;
        }
        return;
      }

      // Map panning
      const pan = panStateRef.current;
      if (pan && pan.pointerId === e.pointerId) {
        const dx = screenPt[0] - pan.lastScreen[0];
        const dy = screenPt[1] - pan.lastScreen[1];
        const totalDist = Math.hypot(
          screenPt[0] - pan.startScreen[0],
          screenPt[1] - pan.startScreen[1],
        );
        const isTerrainDragBrush =
          activeTool === 'terrain' &&
          toolSettings.terrainBrushMode !== 'river' &&
          toolSettings.terrainBrushMode !== 'lake';
        const isRealmDragBrush =
          activeTool === 'realm' &&
          (toolSettings.realmToolMode === 'brush' ||
            toolSettings.realmToolMode === 'eraser');
        const allowPan =
          pan.button === 1 ||
          spacePressed ||
          mode !== 'editor' ||
          activeTool === 'select' ||
          ((isTerrainDragBrush || isRealmDragBrush) &&
            e.pointerType === 'touch' &&
            !toolSettings.touchDrawLocked);

        if (allowPan && (pan.moved || totalDist > DRAG_THRESHOLD_PX)) {
          pan.moved = true;
          pan.lastScreen = screenPt;
          setIsPanning(true);
          setViewportDirect(panViewport(viewportRef.current, dx, dy));
        }
        return;
      }

      // Lightweight hover detection for pointer feedback & bathymetry live depth readout (mouse only)
      if (e.pointerType === 'mouse') {
        const worldPt = screenToWorld(screenPt, viewportRef.current);
        const tol = Math.max(10, 14 / Math.max(0.35, viewportRef.current.scale));
        let nextHover: string | null = null;
        if (activeZLayerId !== 'surface') {
          const zStl = findHitZLayerSettlement(worldPt, tol);
          if (zStl) {
            nextHover = zStl.id;
          } else {
            const zAnn = (activeZLayer.annotations ?? []).find(
              (a) => Math.hypot(a.position[0] - worldPt[0], a.position[1] - worldPt[1]) <= tol * 1.25,
            );
            if (zAnn) {
              nextHover = zAnn.id;
            } else {
              const zRoute = findHitZLayerRoute(worldPt, tol);
              if (zRoute) {
                nextHover = zRoute.id;
              } else {
                const hitStreet = hitTestMonumentalStreet(scene.streetLayout, worldPt, tol);
                nextHover = hitStreet ? `${MONUMENTAL_STREET_SELECTION_PREFIX}${hitStreet.id}` : null;
              }
            }
          }
        }
        const hit =
          nextHover === null
            ? hitTest(scene, worldPt, tol, allOverlays, {
                layerVisibility: doc.view.layerVisibility,
                includeRegions: true,
              })
            : null;
        if (nextHover === null && hit) {
          nextHover =
            hit.kind === 'overlay' ||
            hit.kind === 'settlement' ||
            hit.kind === 'annotation' ||
            hit.kind === 'route' ||
            hit.kind === 'province' ||
            hit.kind === 'region'
              ? (hit.entityId ?? null)
              : null;
        }
        if (nextHover === null && scene.streetLayout) {
          const hitStreet = hitTestMonumentalStreet(scene.streetLayout, worldPt, tol);
          if (hitStreet) {
            nextHover = `${MONUMENTAL_STREET_SELECTION_PREFIX}${hitStreet.id}`;
          }
        }
        if (nextHover !== hoveredEntityId) {
          setHoveredEntityId(nextHover);
        }

        const insideBackdrop = !activeBackdrop
          ? true
          : (() => {
              const [bx0, by0, bx1, by1] = resolveBackdropBounds(
                activeBackdrop,
                scene.width,
                scene.height,
              );
              return (
                worldPt[0] >= bx0 &&
                worldPt[0] <= bx1 &&
                worldPt[1] >= by0 &&
                worldPt[1] <= by1
              );
            })();

        if (!insideBackdrop) {
          setBathymetryHover(null);
          setTerrainHover(null);
        } else {
          if (activeZLayer.kind === 'bathymetry' && hit) {
            const info = hit.terrainInfo;
            if (
              info &&
              !info.isLand &&
              !info.isLake &&
              info.waterDepthMeters !== undefined &&
              info.bathymetryZone
            ) {
              setBathymetryHover({
                depthMeters: info.waterDepthMeters,
                zone: info.bathymetryZone,
                worldPoint: worldPt,
              });
            } else {
              setBathymetryHover(null);
            }
          }

          if (shouldShowTerrainHover) {
            const nowHover = performance.now();
            if (nowHover - lastTerrainHoverTimeRef.current >= 45) {
              lastTerrainHoverTimeRef.current = nowHover;
              const sample = sampleTerrainAtPoint(scene, worldPt[0], worldPt[1]);
              setTerrainHover((prev) => {
                if (!sample) return prev ? null : prev;
                if (prev && prev.summaryZh === sample.summaryZh) return prev;
                return sample;
              });
            }
          }

          if (shouldShowCityZonePill && indexedCityZoneBlocks.length > 0) {
            const nowZone = performance.now();
            if (nowZone - lastCityZoneHoverTimeRef.current >= 55) {
              lastCityZoneHoverTimeRef.current = nowZone;
              let matched: { districtName: string | null; zone: CityUrbanZoneArchetype } | null = null;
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
                  if (!distName && scene.streetLayout?.districtLabels) {
                    let bestD = 220;
                    for (const dl of scene.streetLayout.districtLabels) {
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
                  matched = { districtName: distName, zone: blk.zone };
                  break;
                }
              }
              setCityZoneHover((prev) => {
                if (!matched) return prev ? null : prev;
                if (
                  prev &&
                  prev.zone === matched.zone &&
                  prev.districtName === matched.districtName
                ) {
                  return prev;
                }
                return matched;
              });
            }
          }
        }
      }
    },
    [
      activeBackdrop,
      activeTool,
      activeZLayer.annotations,
      activeZLayer.kind,
      activeZLayerId,
      allOverlays,
      applyBrushAtWorld,
      beginBrushStroke,
      doc.view.layerVisibility,
      findHitZLayerRoute,
      findHitZLayerSettlement,
      getLocalScreenPoint,
      hoveredEntityId,
      indexedCityZoneBlocks,
      mode,
      scene,
      setHoveredEntityId,
      setViewportDirect,
      shouldShowCityZonePill,
      shouldShowTerrainHover,
      spacePressed,
      toolSettings.realmToolMode,
      toolSettings.terrainBrushMode,
      toolSettings.touchDrawLocked,
    ],
  );

  const finishPointer = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
      const screenPt = getLocalScreenPoint(e.clientX, e.clientY);
      activePointersRef.current.delete(e.pointerId);

      if (activePointersRef.current.size < 2) {
        pinchStateRef.current = null;
      }

      const curRouteDrag = dragRouteVertexRef.current;
      if (curRouteDrag && curRouteDrag.pointerId === e.pointerId) {
        setDragRouteVertex(null);
        if (!cancelled && (curRouteDrag.moved || curRouteDrag.insertedFromMidpoint)) {
          const isZRoute = curRouteDrag.fromZLayer === true;
          const candidateRoutes = isZRoute
            ? (activeZLayer.routes ?? [])
            : doc.layers.routes;
          const candidateSettlements = isZRoute
            ? (activeZLayer.settlements ?? [])
            : doc.layers.settlements;
          const rte = candidateRoutes.find((r) => r.id === curRouteDrag.routeId);
          if (rte) {
            const finalWaypoints = curRouteDrag.waypoints.map((p): Vec2 => [p[0], p[1]]);
            const patch: {
              waypoints: Vec2[];
              fromId?: string | null;
              toId?: string | null;
            } = { waypoints: finalWaypoints };

            // Snap endpoint drags cleanly to nearby settlements (or detach if moved far away)
            const isStart = curRouteDrag.activeIndex === 0;
            const isEnd = curRouteDrag.activeIndex === finalWaypoints.length - 1;
            if ((isStart || isEnd) && !curRouteDrag.insertedFromMidpoint) {
              const dropPt = finalWaypoints[curRouteDrag.activeIndex];
              let nearestSettleId: string | null = null;
              let nearestSettlePos: Vec2 | null = null;
              let bestD = 18;
              for (const stl of candidateSettlements) {
                const d = Math.hypot(
                  stl.position[0] - dropPt[0],
                  stl.position[1] - dropPt[1],
                );
                if (d <= bestD) {
                  bestD = d;
                  nearestSettleId = stl.id;
                  nearestSettlePos = [stl.position[0], stl.position[1]];
                }
              }
              if (nearestSettleId && nearestSettlePos) {
                finalWaypoints[curRouteDrag.activeIndex] = nearestSettlePos;
                if (isStart) patch.fromId = nearestSettleId;
                else patch.toId = nearestSettleId;
              } else {
                const linkedId = isStart ? rte.fromId : rte.toId;
                if (linkedId) {
                  const linked = candidateSettlements.find((s) => s.id === linkedId);
                  if (
                    linked &&
                    Math.hypot(
                      linked.position[0] - dropPt[0],
                      linked.position[1] - dropPt[1],
                    ) > 22
                  ) {
                    if (isStart) patch.fromId = null;
                    else patch.toId = null;
                  }
                }
              }
            }

            if (isZRoute) {
              upsertActiveZLayerRoute({
                ...rte,
                ...patch,
              });
            } else {
              runMutation(
                {
                  type: 'route:update',
                  id: curRouteDrag.routeId,
                  patch,
                },
                {
                  actor: 'user',
                  summary: curRouteDrag.insertedFromMidpoint
                    ? `插入路线「${rte.name}」弯点`
                    : `调整路线「${rte.name}」拐点`,
                },
              );
            }
          }
        }
        return;
      }

      const cropDrag = aiCropDragRef.current;
      if (cropDrag && cropDrag.pointerId === e.pointerId) {
        aiCropDragRef.current = null;
        setAiCropDraft(null);
        if (!cancelled) {
          const dxScreen = Math.abs(screenPt[0] - cropDrag.startScreen[0]);
          const dyScreen = Math.abs(screenPt[1] - cropDrag.startScreen[1]);
          if (dxScreen < 12 || dyScreen < 12) {
            showToast('框选区域过小，请按住左键拖出更大范围', 'warning');
          } else {
            const wp = screenToWorld(screenPt, viewportRef.current);
            const endWorld: Vec2 = [
              clamp(wp[0], 0, scene.width),
              clamp(wp[1], 0, scene.height),
            ];
            completeAiCropSelection([
              Math.round(Math.min(cropDrag.startWorld[0], endWorld[0]) * 10) / 10,
              Math.round(Math.min(cropDrag.startWorld[1], endWorld[1]) * 10) / 10,
              Math.round(Math.max(cropDrag.startWorld[0], endWorld[0]) * 10) / 10,
              Math.round(Math.max(cropDrag.startWorld[1], endWorld[1]) * 10) / 10,
            ]);
          }
        }
        return;
      }

      const pendingTouch = pendingTouchBrushRef.current;
      if (pendingTouch && pendingTouch.pointerId === e.pointerId) {
        pendingTouchBrushRef.current = null;
        if (!cancelled) {
          lastBrushTimeRef.current = 0;
          lastBrushWorldRef.current = null;
          beginBrushStroke();
          applyBrushAtWorld(pendingTouch.startWorld, true);
          endBrushStroke();
        }
        return;
      }

      if (brushActivePointerRef.current === e.pointerId) {
        brushActivePointerRef.current = null;
        provinceBrushAutoIdRef.current = null;
        endBrushStroke();
        return;
      }

      const curDrag = dragSettleRef.current;
      const pan = panStateRef.current;

      if (curDrag && pan?.pointerId === e.pointerId) {
        setDragSettlement(null);
        panStateRef.current = null;
        setIsPanning(false);

        if (curDrag.active && !cancelled) {
          if (curDrag.fromZLayer) {
            const zStl = (activeZLayer.settlements ?? []).find((s) => s.id === curDrag.id);
            if (zStl) {
              upsertActiveZLayerSettlement({
                ...zStl,
                position: curDrag.worldPos,
              });
            }
          } else {
            runMutation(
              {
                type: 'settlement:update',
                id: curDrag.id,
                patch: { position: curDrag.worldPos },
              },
              { actor: 'user', summary: '移动聚落位置' },
            );
          }
          setSelection({ layer: 'settlements', entityId: curDrag.id });
          return;
        }

        if (!cancelled) {
          const worldPt = screenToWorld(screenPt, viewportRef.current);
          handleEditorToolClick(worldPt, screenPt, {
            shift: e.shiftKey,
            ctrl: e.ctrlKey,
            alt: e.altKey,
            meta: e.metaKey,
          });
        }
        return;
      }

      if (pan && pan.pointerId === e.pointerId) {
        const wasMoved = pan.moved;
        const btn = pan.button;
        panStateRef.current = null;
        setIsPanning(false);

        if (!wasMoved && !cancelled && btn === 0 && !spacePressed) {
          const worldPt = screenToWorld(screenPt, viewportRef.current);
          handleEditorToolClick(worldPt, screenPt, {
            shift: e.shiftKey,
            ctrl: e.ctrlKey,
            alt: e.altKey,
            meta: e.metaKey,
          });
        }
      }
    },
    [
      activeZLayer.routes,
      activeZLayer.settlements,
      applyBrushAtWorld,
      beginBrushStroke,
      completeAiCropSelection,
      doc.layers.routes,
      doc.layers.settlements,
      endBrushStroke,
      getLocalScreenPoint,
      handleEditorToolClick,
      runMutation,
      scene.height,
      scene.width,
      setSelection,
      showToast,
      spacePressed,
      upsertActiveZLayerRoute,
      upsertActiveZLayerSettlement,
    ],
  );

  const cursorClass = useMemo(() => {
    if (isPanning || spacePressed) return isPanning ? 'cursor-grabbing' : 'cursor-grab';
    if (twoPointCalibration.active || aiCropMode) return 'cursor-crosshair';
    if (dragRouteVertex) return 'cursor-grabbing';
    if (dragSettlement?.active) return 'cursor-move';
    if (mode !== 'editor') return hoveredEntityId ? 'cursor-pointer' : 'cursor-grab';
    if (activeTool === 'terrain' || activeTool === 'realm') return 'cursor-crosshair';
    if (activeTool === 'settlement' || activeTool === 'route' || activeTool === 'annotation') {
      return 'cursor-crosshair';
    }
    return hoveredEntityId ? 'cursor-pointer' : 'cursor-grab';
  }, [
    activeTool,
    aiCropMode,
    dragRouteVertex,
    dragSettlement?.active,
    hoveredEntityId,
    isPanning,
    mode,
    spacePressed,
    twoPointCalibration.active,
  ]);

  const showBrushPreview =
    !aiCropMode &&
    mode === 'editor' &&
    ((activeTool === 'terrain' &&
      toolSettings.terrainBrushMode !== 'river' &&
      toolSettings.terrainBrushMode !== 'lake') ||
      (activeTool === 'realm' &&
        (toolSettings.realmToolMode === 'brush' ||
          toolSettings.realmToolMode === 'eraser'))) &&
    pointerScreen !== null &&
    !spacePressed &&
    !isPanning;

  const brushScreenRadius =
    (activeTool === 'terrain'
      ? toolSettings.terrainBrushRadius
      : toolSettings.realmBrushRadius) * viewport.scale;

  const routeDraftScreenStart = routeDraft
    ? worldToScreen(routeDraft.fromPoint, viewport)
    : null;

  const polygonDraftScreenPoints = useMemo<Vec2[]>(
    () =>
      mode === 'editor' &&
      activeTool === 'realm' &&
      toolSettings.realmToolMode === 'polygon' &&
      polygonDraft.length > 0
        ? polygonDraft.map((pt) => worldToScreen(pt, viewport))
        : [],
    [activeTool, mode, polygonDraft, toolSettings.realmToolMode, viewport],
  );

  const polygonDraftColor = useMemo(() => {
    if (toolSettings.territoryEditTarget === 'province') {
      const prov = toolSettings.provinceBrushTargetId
        ? (doc.layers.provinces ?? []).find(
            (p) => p.id === toolSettings.provinceBrushTargetId,
          )
        : undefined;
      if (prov?.color) return prov.color;
      const parentRealmId = prov?.realmId ?? toolSettings.provinceParentRealmId;
      if (parentRealmId) {
        const parentRealm = doc.layers.realms.find((r) => r.id === parentRealmId);
        if (parentRealm) return parentRealm.color;
      }
      return theme.ui.accent;
    }
    if (toolSettings.realmBrushTargetId) {
      const target = doc.layers.realms.find((r) => r.id === toolSettings.realmBrushTargetId);
      if (target) return target.color;
    }
    return theme.ui.accent;
  }, [
    doc.layers.provinces,
    doc.layers.realms,
    theme.ui.accent,
    toolSettings.provinceBrushTargetId,
    toolSettings.provinceParentRealmId,
    toolSettings.realmBrushTargetId,
    toolSettings.territoryEditTarget,
  ]);

  const hoveringPolygonCloseAnchor =
    polygonDraftScreenPoints.length >= 3 &&
    pointerScreen !== null &&
    Math.hypot(
      pointerScreen[0] - polygonDraftScreenPoints[0][0],
      pointerScreen[1] - polygonDraftScreenPoints[0][1],
    ) <= 14;

  const isGeoDrawMode =
    mode === 'editor' &&
    activeTool === 'terrain' &&
    (toolSettings.terrainBrushMode === 'river' ||
      toolSettings.terrainBrushMode === 'lake');

  const geoDraftScreenPoints = useMemo<Vec2[]>(
    () =>
      isGeoDrawMode && geoDraft.length > 0
        ? geoDraft.map((pt) => worldToScreen(pt, viewport))
        : [],
    [geoDraft, isGeoDrawMode, viewport],
  );

  const hoveringGeoCloseAnchor =
    toolSettings.terrainBrushMode === 'lake' &&
    geoDraftScreenPoints.length >= 3 &&
    pointerScreen !== null &&
    Math.hypot(
      pointerScreen[0] - geoDraftScreenPoints[0][0],
      pointerScreen[1] - geoDraftScreenPoints[0][1],
    ) <= 14;

  const aiCropScreenRect = useMemo(() => {
    if (!aiCropDraft) return null;
    const tl = worldToScreen([aiCropDraft[0], aiCropDraft[1]], viewport);
    const br = worldToScreen([aiCropDraft[2], aiCropDraft[3]], viewport);
    return {
      x: Math.min(tl[0], br[0]),
      y: Math.min(tl[1], br[1]),
      w: Math.abs(br[0] - tl[0]),
      h: Math.abs(br[1] - tl[1]),
    };
  }, [aiCropDraft, viewport]);

  const showZoomControls = !(isEmbed && controls === 'none');
  const native1to1Scale = computeNative1to1Scale(scene.width, activeBackdrop, viewportDpr);
  const zoomPercent = computeDisplayZoomPercent(
    viewport.scale,
    scene.width,
    activeBackdrop,
    viewportDpr,
  );
  const isNearNative1to1 =
    native1to1Scale !== null &&
    (Math.abs(zoomPercent - 100) <= 3 ||
      Math.abs(viewport.scale - native1to1Scale) / Math.max(0.01, native1to1Scale) <= 0.04);
  const handleZoomCapsuleClick = () => {
    if (native1to1Scale !== null) {
      if (isNearNative1to1) {
        fitToScreen(true);
      } else {
        zoomToScale(native1to1Scale, true);
      }
      return;
    }
    fitToScreen(true);
  };
  const zoomCapsuleTitle =
    native1to1Scale !== null
      ? isNearNative1to1
        ? `当前为原图 100%（1 原图像素 = 1 屏幕像素），点击切回「适配全图」（快捷键 0）`
        : `当前为原图物理像素 ${zoomPercent}%（100% = 1 原图像素 : 1 屏幕像素），点击切至「原图 100%（1:1）」（快捷键 0 适配全图）`
      : '点击适配全图 (快捷键 0)';
  const zoomCapsuleAriaLabel =
    native1to1Scale !== null
      ? isNearNative1to1
        ? `当前原图 100% 物理像素，点击适配全图`
        : `当前原图物理像素 ${zoomPercent}%，点击切换至原图 100%（1:1）`
      : '重置缩放并适配全图 (0)';
  const effectiveLodScale =
    native1to1Scale !== null ? zoomPercent / 100 : viewport.scale;
  const zoomLodTier = getZoomLodTier(effectiveLodScale);
  const zoomLodLabel = ZOOM_LOD_LABELS_ZH[zoomLodTier];

  const isCanvasEmptyOfEntities =
    doc.layers.realms.length === 0 &&
    doc.layers.settlements.length === 0 &&
    doc.layers.routes.length === 0 &&
    doc.layers.annotations.length === 0;

  const showAutoRunningBar =
    !isEmbed &&
    !panelsHidden &&
    !aiCropMode &&
    aiAutoState.running &&
    !aiExtractOpen;

  const showEmptyBackdropAiHint =
    !isEmbed &&
    !panelsHidden &&
    !aiCropMode &&
    mode === 'editor' &&
    !aiAutoState.running &&
    !aiExtractOpen &&
    activeBackdrop !== null &&
    !backdropAiHintDismissed &&
    isCanvasEmptyOfEntities;

  const showStreetQuickBar =
    !isEmbed &&
    !panelsHidden &&
    mode === 'editor' &&
    Boolean(scene.streetLayout) &&
    !aiCropMode &&
    !twoPointCalibration.active &&
    !showAutoRunningBar &&
    !showEmptyBackdropAiHint;

  const streetWorldbookMatch = useMemo(() => {
    if (!showStreetQuickBar || !mountedWorldbook) return null;
    const activeStub = atlasManifest.nodes[activeNodeId];
    const parentDoc = activeStub?.parentNodeId
      ? getNodeDocument(activeStub.parentNodeId) ?? nodesById[activeStub.parentNodeId] ?? null
      : null;
    const excludeSettlementNames = collectOtherOverworldSettlementNames(
      parentDoc,
      activeStub?.parentAnchorRef?.layer === 'settlements'
        ? activeStub.parentAnchorRef.entityId
        : null,
      doc.meta.title,
    );
    const res = queryWorldbookForCity(mountedWorldbook, doc.meta.title, {
      parentSettlementName: activeParentSettlementName ?? undefined,
      excludeSettlementNames,
    });
    return res.totalMatchedCount > 0 ? res : null;
  }, [
    activeNodeId,
    activeParentSettlementName,
    atlasManifest.nodes,
    doc.meta.title,
    getNodeDocument,
    mountedWorldbook,
    nodesById,
    showStreetQuickBar,
  ]);

  const showElevationLegend =
    !isEmbed &&
    !panelsHidden &&
    !scene.streetLayout &&
    activeZLayer.kind === 'surface' &&
    (doc.view.layerVisibility.contours === true ||
      doc.view.layerVisibility.hypsometric === true);

  const elevationLegendStops = useMemo(
    () =>
      theme.isDark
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
          ],
    [theme.isDark],
  );

  const showClickableScaleBarTrigger =
    doc.view.layerVisibility.decorations &&
    !isEmbed &&
    !panelsHidden &&
    !twoPointCalibration.active &&
    viewport.viewportWidth > 0 &&
    viewport.viewportHeight > 0;

  // Match exact screen coordinates of canvasRenderer.ts bottom-left scale bar
  const scaleBarTriggerRect = useMemo(() => {
    const compact = viewport.viewportWidth < 640;
    const compassR = compact ? 18 : 24;
    const leftMargin = canvasSafeInsets.left + (compact ? 14 : 20);
    const compassCx = leftMargin + compassR * 1.32 + 4;
    const left = Math.round(compassCx + compassR * 1.42 + 10);
    const bottom = Math.round(canvasSafeInsets.bottom + 12);
    const width = Math.max(96, Math.round(overlayModel.scaleBar.pixelWidth + 24));
    return { left, bottom, width };
  }, [
    canvasSafeInsets.bottom,
    canvasSafeInsets.left,
    overlayModel.scaleBar.pixelWidth,
    viewport.viewportWidth,
  ]);

  // Two-point calibration screen projections & inline input card position
  const calibScreenA = twoPointCalibration.pointA
    ? worldToScreen(twoPointCalibration.pointA, viewport)
    : null;
  const calibScreenB = twoPointCalibration.pointB
    ? worldToScreen(twoPointCalibration.pointB, viewport)
    : null;
  const calibLiveEndScreen = calibScreenB ?? (twoPointCalibration.active ? pointerScreen : null);

  const calibInlinePopupPos = useMemo(() => {
    if (!calibScreenA || !calibScreenB) return null;
    const midX = (calibScreenA[0] + calibScreenB[0]) * 0.5;
    const midY = (calibScreenA[1] + calibScreenB[1]) * 0.5;
    const cardW = 286;
    const cardH = 178;
    const left = clamp(
      Math.round(midX - cardW * 0.5),
      12,
      Math.max(12, viewport.viewportWidth - cardW - 12),
    );
    const top = clamp(
      Math.round(midY + 18),
      72,
      Math.max(72, viewport.viewportHeight - cardH - 16),
    );
    return { left, top };
  }, [calibScreenA, calibScreenB, viewport.viewportHeight, viewport.viewportWidth]);

  const parsedCalibDist = Number(calibDistDraft.trim());
  const isCalibDistValid = Number.isFinite(parsedCalibDist) && parsedCalibDist > 0;
  const calibPreviewTotalWidth = useMemo(() => {
    if (
      !twoPointCalibration.pointA ||
      !twoPointCalibration.pointB ||
      !isCalibDistValid
    ) {
      return null;
    }
    const upl = computeScaleFromTwoPoints(
      twoPointCalibration.pointA,
      twoPointCalibration.pointB,
      parsedCalibDist,
    );
    if (upl <= 0) return null;
    return upl * doc.coordinateSystem.width;
  }, [
    doc.coordinateSystem.width,
    isCalibDistValid,
    parsedCalibDist,
    twoPointCalibration.pointA,
    twoPointCalibration.pointB,
  ]);

  const handleConfirmTwoPointCalibration = useCallback(() => {
    if (
      !twoPointCalibration.pointA ||
      !twoPointCalibration.pointB ||
      !isCalibDistValid
    ) {
      showToast('请输入大于 0 的真实距离数值', 'warning');
      return;
    }
    applyScaleUpdate(
      {
        twoPointCalibration: {
          pointA: twoPointCalibration.pointA,
          pointB: twoPointCalibration.pointB,
          realDistance: parsedCalibDist,
          units: calibUnitsDraft,
        },
      },
      `已按两点实距 ${formatDistanceWithUnitZh(parsedCalibDist, calibUnitsDraft)} 完成定尺校准`,
    );
  }, [
    applyScaleUpdate,
    calibUnitsDraft,
    isCalibDistValid,
    parsedCalibDist,
    showToast,
    twoPointCalibration.pointA,
    twoPointCalibration.pointB,
  ]);

  const handleContextMenu = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>) => {
      e.preventDefault();
      if (
        mode !== 'editor' ||
        isEmbed ||
        aiCropMode ||
        twoPointCalibration.active
      ) {
        return;
      }
      const handles = overlayRouteHandlesRef.current;
      if (!handles || handles.length === 0) return;

      const screenPt = getLocalScreenPoint(e.clientX, e.clientY);
      const hitVertex = findNearestRouteHandle(
        handles,
        screenPt,
        ROUTE_HANDLE_HIT_PX + 2,
        'vertex',
      );
      if (!hitVertex) return;

      const isZRoute = activeZLayerId !== 'surface';
      const candidateRoutes = isZRoute
        ? (activeZLayer.routes ?? [])
        : doc.layers.routes;
      const rte = candidateRoutes.find((r) => r.id === hitVertex.routeId);
      if (!rte) return;
      if (rte.locked) {
        showToast(`路线「${rte.name}」已锁定，无法删除拐点`, 'warning');
        return;
      }
      if (hitVertex.isEndpoint || rte.waypoints.length <= 2) {
        showToast('起止端点不可删除（路线至少保留 2 个端点）', 'info');
        return;
      }
      if (hitVertex.index <= 0 || hitVertex.index >= rte.waypoints.length - 1) {
        return;
      }
      const nextWaypoints = rte.waypoints
        .filter((_, idx) => idx !== hitVertex.index)
        .map((p): Vec2 => [p[0], p[1]]);
      if (isZRoute) {
        upsertActiveZLayerRoute({
          ...rte,
          waypoints: nextWaypoints,
        });
      } else {
        runMutation(
          {
            type: 'route:update',
            id: rte.id,
            patch: { waypoints: nextWaypoints },
          },
          { actor: 'user', summary: `删除路线「${rte.name}」拐点` },
        );
      }
      showToast(`已删除「${rte.name}」拐点（可 Ctrl+Z 撤销）`, 'info');
    },
    [
      activeZLayer.routes,
      activeZLayerId,
      aiCropMode,
      doc.layers.routes,
      getLocalScreenPoint,
      isEmbed,
      mode,
      runMutation,
      showToast,
      twoPointCalibration.active,
      upsertActiveZLayerRoute,
    ],
  );

  const handleStreetBackdropFile = useCallback(
    (file: File | null | undefined) => {
      if (!file || isEmbed || mode !== 'editor') return;
      requestReplaceCityBackdrop(file, {
        mode: 'clean-canvas',
        autoSwitchTracing: true,
      });
    },
    [isEmbed, mode, requestReplaceCityBackdrop],
  );

  const topBannerOffsetClass =
    atlasBreadcrumb.length > 1
      ? 'top-[96px] sm:top-[102px] md:top-[108px]'
      : 'top-[94px] sm:top-[100px] md:top-[64px]';

  const autoProgress = aiAutoState.progress;
  const autoTotalSteps = Math.max(1, autoProgress?.totalSteps ?? 1);
  const autoCompletedSteps = Math.min(autoTotalSteps, autoProgress?.completedSteps ?? 0);
  const autoCurrentStep = Math.min(
    autoTotalSteps,
    Math.max(
      1,
      autoCompletedSteps + ((autoProgress?.activeChunkLabels.length ?? 0) > 0 ? 1 : 0),
    ),
  );
  const autoPercent =
    autoProgress?.phase === 'preparing'
      ? 8
      : Math.max(
          10,
          Math.min(
            98,
            Math.round(
              ((autoCompletedSteps +
                ((autoProgress?.activeChunkLabels.length ?? 0) > 0 ? 0.35 : 0)) /
                autoTotalSteps) *
                100,
            ),
          ),
        );
  const autoLiveRealms = Math.max(
    autoProgress?.discoveredRealms ?? 0,
    doc.layers.realms.length,
  );
  const autoLiveProvinces = Math.max(
    autoProgress?.discoveredProvinces ?? 0,
    (doc.layers.provinces ?? []).length,
  );
  const autoLiveSettlements = Math.max(
    autoProgress?.discoveredSettlements ?? 0,
    doc.layers.settlements.length,
  );
  const autoLiveRoutes = Math.max(
    autoProgress?.discoveredRoutes ?? 0,
    doc.layers.routes.length,
  );

  const handleCanvasDragEnter = useCallback(
    (e: ReactDragEvent<HTMLDivElement>) => {
      if (isEmbed || mode !== 'editor') return;
      if (!e.dataTransfer.types.includes('Files')) return;
      e.preventDefault();
      dragDepthRef.current += 1;
      setCanvasImageDragOver(true);
    },
    [isEmbed, mode],
  );

  const handleCanvasDragOver = useCallback(
    (e: ReactDragEvent<HTMLDivElement>) => {
      if (isEmbed || mode !== 'editor') return;
      if (!e.dataTransfer.types.includes('Files')) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      if (!canvasImageDragOver) {
        setCanvasImageDragOver(true);
      }
    },
    [canvasImageDragOver, isEmbed, mode],
  );

  const handleCanvasDragLeave = useCallback((e: ReactDragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer.types.includes('Files')) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setCanvasImageDragOver(false);
    }
  }, []);

  const handleCanvasDrop = useCallback(
    (e: ReactDragEvent<HTMLDivElement>) => {
      dragDepthRef.current = 0;
      setCanvasImageDragOver(false);
      if (isEmbed || mode !== 'editor') return;
      const file = e.dataTransfer.files?.[0];
      if (!file) return;
      const isImageFile =
        file.type.startsWith('image/') ||
        /\.(png|jpe?g|webp|avif)$/i.test(file.name);
      if (!isImageFile) return;
      e.preventDefault();
      setGenerateDrawerOpen(false);
      void importBackdropImage(file, {
        mode: 'clean-canvas',
        autoSwitchTracing: true,
      });
    },
    [importBackdropImage, isEmbed, mode, setGenerateDrawerOpen],
  );

  const handleDoubleClick = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>) => {
      if (aiCropMode) return;
      if (
        mode === 'editor' &&
        activeTool === 'terrain' &&
        (toolSettings.terrainBrushMode === 'river' ||
          toolSettings.terrainBrushMode === 'lake')
      ) {
        const minPts = toolSettings.terrainBrushMode === 'river' ? 2 : 3;
        if (geoDraft.length >= minPts) {
          commitGeoDraft();
        }
        return;
      }
      if (
        mode === 'editor' &&
        activeTool === 'realm' &&
        toolSettings.realmToolMode === 'polygon'
      ) {
        if (polygonDraft.length >= 3) {
          commitPolygonDraft();
        }
        return;
      }
      if (activeTool !== 'select' && mode === 'editor') return;
      const screenPt = getLocalScreenPoint(e.clientX, e.clientY);
      const worldPt = screenToWorld(screenPt, viewportRef.current);
      const tol = Math.max(12, 16 / Math.max(0.35, viewportRef.current.scale));

      if (activeZLayer.kind === 'floor' || activeZLayerId !== 'surface') {
        const zStl = findHitZLayerSettlement(worldPt, tol);
        if (zStl) {
          const child = getChildNodeForEntity(zStl.id, 'settlements');
          if (child) {
            enterChildNode(child.nodeId);
            return;
          }
          if (mode === 'editor' && activeZLayer.kind === 'floor') {
            void createAndEnterChildNode(
              {
                entityId: zStl.id,
                layer: 'settlements',
                position: [zStl.position[0], zStl.position[1]],
              },
              {
                title: `${zStl.name}室内平面`,
                scaleKind: 'interior',
                generatorId: 'child-skeleton',
              },
            );
          }
        }
        return;
      }

      const hit = hitTest(scene, worldPt, tol, [], {
        layerVisibility: doc.view.layerVisibility,
        includeRegions: false,
      });
      if (hit.kind === 'settlement' && hit.entityId) {
        const child = getChildNodeForEntity(hit.entityId, 'settlements');
        if (child) {
          enterChildNode(child.nodeId);
          return;
        }
        if (mode === 'editor') {
          const stl = doc.layers.settlements.find((s) => s.id === hit.entityId);
          if (stl) {
            void createAndEnterChildNode(
              {
                entityId: stl.id,
                layer: 'settlements',
                position: [stl.position[0], stl.position[1]],
              },
              scene.streetLayout
                ? {
                    title: `${stl.name}室内平面`,
                    scaleKind: 'interior',
                    generatorId: 'child-skeleton',
                  }
                : {
                    title: `${stl.name}街道图`,
                    generatorId: 'settlement-street',
                  },
            );
          }
        }
      }
    },
    [
      activeTool,
      activeZLayer.kind,
      activeZLayerId,
      aiCropMode,
      commitGeoDraft,
      commitPolygonDraft,
      createAndEnterChildNode,
      doc.layers.settlements,
      doc.view.layerVisibility,
      enterChildNode,
      findHitZLayerSettlement,
      geoDraft.length,
      getChildNodeForEntity,
      getLocalScreenPoint,
      mode,
      polygonDraft.length,
      scene,
      toolSettings.realmToolMode,
      toolSettings.terrainBrushMode,
    ],
  );

  return (
    <div
      ref={containerRef}
      className={`relative h-full w-full overflow-hidden select-none touch-none ${cursorClass}`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(e) => finishPointer(e, false)}
      onPointerCancel={(e) => finishPointer(e, true)}
      onDoubleClick={handleDoubleClick}
      onDragEnter={handleCanvasDragEnter}
      onDragOver={handleCanvasDragOver}
      onDragLeave={handleCanvasDragLeave}
      onDrop={handleCanvasDrop}
      onPointerLeave={() => {
        setPointerScreen(null);
        setHoveredEntityId(null);
        setBathymetryHover(null);
        setTerrainHover(null);
        setCityZoneHover(null);
      }}
      onContextMenu={handleContextMenu}
    >
      {/* Hidden file picker for switching a generated street sub-map to a custom city image */}
      <input
        ref={streetBackdropInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/avif,.avif,image/*"
        aria-label="改贴现成城图图片"
        className="hidden"
        onChange={(e) => {
          handleStreetBackdropFile(e.target.files?.[0]);
          e.currentTarget.value = '';
        }}
      />

      {/* Layer 1: High-DPR Offscreen-Cached Canvas 2D */}
      <canvas
        ref={canvasRef}
        className="block h-full w-full"
        aria-label="交互式架空世界地图画布"
      />

      {/* Layer 2: Synchronized Lightweight Interactive SVG Overlay (<300 nodes) */}
      <svg
        width={viewport.viewportWidth}
        height={viewport.viewportHeight}
        viewBox={`0 0 ${viewport.viewportWidth} ${viewport.viewportHeight}`}
        className="pointer-events-none absolute inset-0 h-full w-full"
        aria-hidden="true"
      >
        {/* 2.1 Selection & Highlight Pulse Rings */}
        <g id="wms-ov-highlights">
          {overlayModel.highlights.map((hl) => (
            <g key={hl.id}>
              {hl.pulse && (
                <circle
                  cx={hl.screenPosition[0]}
                  cy={hl.screenPosition[1]}
                  r={hl.radius + 3}
                  fill="none"
                  stroke={hl.color}
                  strokeWidth={2}
                  className="wms-pulse-ring"
                />
              )}
              <circle
                cx={hl.screenPosition[0]}
                cy={hl.screenPosition[1]}
                r={hl.radius}
                fill={hl.color}
                fillOpacity={hl.kind === 'selected' ? 0.14 : 0.08}
                stroke={hl.color}
                strokeWidth={hl.kind === 'selected' ? 2.2 : 1.7}
                strokeDasharray={hl.kind === 'hovered' ? '4 3' : undefined}
              />
            </g>
          ))}
        </g>

        {/* 2.1b Warm-Gold Engraved Copperplate Outline Glow for Hovered/Selected Landmarks & Monumental Bridges */}
        {scene.streetLayout && (hoveredEntityId || selection?.entityId) && (
          <g id="wms-ov-street-hover-glow">
            {(scene.streetLayout.landmarks ?? []).map((lm) => {
              const isSelected = selection?.entityId === lm.entityId;
              const isHovered = hoveredEntityId === lm.entityId;
              if (!isSelected && !isHovered) return null;
              const poly = lm.courtyard && lm.courtyard.length >= 3 ? lm.courtyard : lm.footprint;
              if (!poly || poly.length < 3) return null;
              const screenPts = pointsToSvgAttr(poly.map((p) => worldToScreen(p, viewport)));
              return (
                <g key={`glow_lm_${lm.id}`} aria-hidden="true">
                  <polygon
                    points={screenPts}
                    fill="#c89a3f"
                    fillOpacity={isSelected ? 0.14 : 0.08}
                    stroke="#edd082"
                    strokeOpacity={isSelected ? 0.65 : 0.45}
                    strokeWidth={isSelected ? 5.5 : 4.2}
                    strokeLinejoin="round"
                  />
                  <polygon
                    points={screenPts}
                    fill="none"
                    stroke="#b8862b"
                    strokeOpacity={isSelected ? 0.92 : 0.78}
                    strokeWidth={isSelected ? 2 : 1.5}
                    strokeLinejoin="round"
                  />
                </g>
              );
            })}
            {(scene.streetLayout.streets ?? []).map((st) => {
              const keyId = `${MONUMENTAL_STREET_SELECTION_PREFIX}${st.id}`;
              const isSelected = selection?.entityId === keyId;
              const isHovered = hoveredEntityId === keyId;
              if (!isSelected && !isHovered) return null;
              if (!st.points || st.points.length < 2) return null;
              const screenPts = pointsToSvgAttr(st.points.map((p) => worldToScreen(p, viewport)));
              const baseW = Math.max(8, st.width * viewport.scale);
              return (
                <g key={`glow_st_${st.id}`} aria-hidden="true">
                  <polyline
                    points={screenPts}
                    fill="none"
                    stroke="#edd082"
                    strokeOpacity={isSelected ? 0.55 : 0.38}
                    strokeWidth={baseW + 6}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                  <polyline
                    points={screenPts}
                    fill="none"
                    stroke="#b8862b"
                    strokeOpacity={isSelected ? 0.9 : 0.75}
                    strokeWidth={isSelected ? 2.4 : 1.8}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </g>
              );
            })}
          </g>
        )}

        {/* 2.2 Dynamic Overlay Trajectories (rendered beneath pins & settlements) */}
        <g id="wms-ov-paths">
          {overlayModel.overlays.map((pin) =>
            pin.screenPath && pin.screenPath.length >= 2 ? (
              <polyline
                key={`path_${pin.namespace}_${pin.id}`}
                points={pointsToSvgAttr(pin.screenPath)}
                fill="none"
                stroke={pin.color}
                strokeWidth={2.4}
                strokeOpacity={0.82}
                strokeDasharray="6 5"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="wms-dash-flow"
              />
            ) : null,
          )}
        </g>

        {/* 2.3 Custom Annotations */}
        <g id="wms-ov-annotations">
          {overlayModel.annotations.map((ann) =>
            renderAnnotationGlyph(ann, theme.typography.haloColor),
          )}
        </g>

        {/* 2.4 Settlements (with live position override when user drags a settlement + sub-map corner badge) */}
        <g id="wms-ov-settlements">
          {overlayModel.settlements.map((node) => {
            const isDraggingThis = Boolean(
              dragSettlement?.active && dragSettlement.id === node.entityId,
            );
            const screenPos = isDraggingThis && dragSettlement
              ? worldToScreen(dragSettlement.worldPos, viewport)
              : node.screenPosition;
            const hasChildMap =
              (activeZLayerId === 'surface' || activeZLayer.kind === 'floor') &&
              getChildNodeForEntity(node.entityId, 'settlements') !== null;
            return renderSettlementGlyph(
              node,
              screenPos,
              hasChildMap,
              theme.ui.accent,
              isDraggingThis,
            );
          })}
        </g>

        {/* 2.5 Active Route Creation Preview */}
        {routeDraftScreenStart && pointerScreen && (
          <g id="wms-ov-route-draft">
            <line
              x1={routeDraftScreenStart[0]}
              y1={routeDraftScreenStart[1]}
              x2={pointerScreen[0]}
              y2={pointerScreen[1]}
              stroke={theme.ui.accent}
              strokeWidth={2.4}
              strokeDasharray="7 5"
              strokeLinecap="round"
            />
            <circle
              cx={routeDraftScreenStart[0]}
              cy={routeDraftScreenStart[1]}
              r={6.5}
              fill={theme.ui.accent}
              stroke={theme.typography.haloColor}
              strokeWidth={2}
            />
          </g>
        )}

        {/* 2.6 Terrain / Realm Brush Preview Ring */}
        {showBrushPreview && pointerScreen && (
          <g id="wms-ov-brush-preview">
            <circle
              cx={pointerScreen[0]}
              cy={pointerScreen[1]}
              r={Math.max(8, brushScreenRadius)}
              fill={
                activeTool === 'realm' && toolSettings.realmToolMode === 'eraser'
                  ? '#ef4444'
                  : activeTool === 'realm'
                    ? polygonDraftColor
                    : theme.ui.accent
              }
              fillOpacity={0.14}
              stroke={
                activeTool === 'realm' && toolSettings.realmToolMode === 'eraser'
                  ? '#ef4444'
                  : activeTool === 'realm'
                    ? polygonDraftColor
                    : theme.ui.accent
              }
              strokeWidth={1.6}
              strokeDasharray="5 4"
            />
          </g>
        )}

        {/* 2.6b Realm Polygon Drawing Live Preview */}
        {polygonDraftScreenPoints.length > 0 && (
          <g id="wms-ov-realm-polygon-draft">
            {(polygonDraftScreenPoints.length >= 2 && pointerScreen) ||
            polygonDraftScreenPoints.length >= 3 ? (
              <polygon
                points={pointsToSvgAttr(
                  pointerScreen && !hoveringPolygonCloseAnchor
                    ? [...polygonDraftScreenPoints, pointerScreen]
                    : polygonDraftScreenPoints,
                )}
                fill={polygonDraftColor}
                fillOpacity={0.18}
                stroke="none"
              />
            ) : null}

            {polygonDraftScreenPoints.length >= 2 && (
              <polyline
                points={pointsToSvgAttr(polygonDraftScreenPoints)}
                fill="none"
                stroke={polygonDraftColor}
                strokeWidth={2.4}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            )}

            {pointerScreen && (
              <>
                <line
                  x1={polygonDraftScreenPoints[polygonDraftScreenPoints.length - 1][0]}
                  y1={polygonDraftScreenPoints[polygonDraftScreenPoints.length - 1][1]}
                  x2={
                    hoveringPolygonCloseAnchor
                      ? polygonDraftScreenPoints[0][0]
                      : pointerScreen[0]
                  }
                  y2={
                    hoveringPolygonCloseAnchor
                      ? polygonDraftScreenPoints[0][1]
                      : pointerScreen[1]
                  }
                  stroke={polygonDraftColor}
                  strokeWidth={2}
                  strokeDasharray="6 4"
                  strokeLinecap="round"
                />
                {polygonDraftScreenPoints.length >= 2 && !hoveringPolygonCloseAnchor && (
                  <line
                    x1={pointerScreen[0]}
                    y1={pointerScreen[1]}
                    x2={polygonDraftScreenPoints[0][0]}
                    y2={polygonDraftScreenPoints[0][1]}
                    stroke={polygonDraftColor}
                    strokeWidth={1.4}
                    strokeOpacity={0.55}
                    strokeDasharray="4 4"
                  />
                )}
              </>
            )}

            {polygonDraftScreenPoints.map((pt, idx) => {
              const isStart = idx === 0;
              const showCloseRing = isStart && polygonDraftScreenPoints.length >= 3;
              return (
                <g key={idx}>
                  {showCloseRing && (
                    <circle
                      cx={pt[0]}
                      cy={pt[1]}
                      r={hoveringPolygonCloseAnchor ? 12 : 9.5}
                      fill={polygonDraftColor}
                      fillOpacity={hoveringPolygonCloseAnchor ? 0.28 : 0.14}
                      stroke={polygonDraftColor}
                      strokeWidth={hoveringPolygonCloseAnchor ? 2.4 : 1.6}
                    />
                  )}
                  <circle
                    cx={pt[0]}
                    cy={pt[1]}
                    r={isStart ? 5 : 3.8}
                    fill={isStart ? polygonDraftColor : '#ffffff'}
                    stroke={isStart ? '#ffffff' : polygonDraftColor}
                    strokeWidth={2}
                  />
                </g>
              );
            })}
          </g>
        )}

        {/* 2.6b2 Hand-Drawn River / Lake Live Preview */}
        {geoDraftScreenPoints.length > 0 && (
          <g id="wms-ov-geo-draft">
            {toolSettings.terrainBrushMode === 'lake' &&
              ((geoDraftScreenPoints.length >= 2 && pointerScreen) ||
                geoDraftScreenPoints.length >= 3) && (
                <polygon
                  points={pointsToSvgAttr(
                    pointerScreen && !hoveringGeoCloseAnchor
                      ? [...geoDraftScreenPoints, pointerScreen]
                      : geoDraftScreenPoints,
                  )}
                  fill="#0284c7"
                  fillOpacity={0.22}
                  stroke="none"
                />
              )}
            {geoDraftScreenPoints.length >= 2 && (
              <polyline
                points={pointsToSvgAttr(geoDraftScreenPoints)}
                fill="none"
                stroke="#0284c7"
                strokeWidth={
                  toolSettings.terrainBrushMode === 'river'
                    ? Math.max(2.2, toolSettings.riverBrushWidth * Math.min(2, viewport.scale))
                    : 2.2
                }
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            )}
            {pointerScreen && (
              <>
                <line
                  x1={geoDraftScreenPoints[geoDraftScreenPoints.length - 1][0]}
                  y1={geoDraftScreenPoints[geoDraftScreenPoints.length - 1][1]}
                  x2={
                    hoveringGeoCloseAnchor
                      ? geoDraftScreenPoints[0][0]
                      : pointerScreen[0]
                  }
                  y2={
                    hoveringGeoCloseAnchor
                      ? geoDraftScreenPoints[0][1]
                      : pointerScreen[1]
                  }
                  stroke="#0284c7"
                  strokeWidth={2}
                  strokeDasharray="6 4"
                  strokeLinecap="round"
                />
                {toolSettings.terrainBrushMode === 'lake' &&
                  geoDraftScreenPoints.length >= 2 &&
                  !hoveringGeoCloseAnchor && (
                    <line
                      x1={pointerScreen[0]}
                      y1={pointerScreen[1]}
                      x2={geoDraftScreenPoints[0][0]}
                      y2={geoDraftScreenPoints[0][1]}
                      stroke="#0284c7"
                      strokeWidth={1.4}
                      strokeOpacity={0.55}
                      strokeDasharray="4 4"
                    />
                  )}
              </>
            )}
            {geoDraftScreenPoints.map((pt, idx) => {
              const isStart = idx === 0;
              const showCloseRing =
                toolSettings.terrainBrushMode === 'lake' &&
                isStart &&
                geoDraftScreenPoints.length >= 3;
              return (
                <g key={`geo_${idx}`}>
                  {showCloseRing && (
                    <circle
                      cx={pt[0]}
                      cy={pt[1]}
                      r={hoveringGeoCloseAnchor ? 12 : 9.5}
                      fill="#0284c7"
                      fillOpacity={hoveringGeoCloseAnchor ? 0.28 : 0.14}
                      stroke="#0284c7"
                      strokeWidth={hoveringGeoCloseAnchor ? 2.4 : 1.6}
                    />
                  )}
                  <circle
                    cx={pt[0]}
                    cy={pt[1]}
                    r={isStart ? 5 : 3.6}
                    fill={isStart ? '#0284c7' : '#ffffff'}
                    stroke={isStart ? '#ffffff' : '#0284c7'}
                    strokeWidth={2}
                  />
                </g>
              );
            })}
          </g>
        )}

        {/* 2.6c AI 1:1 Local Crop Drag Box */}
        {aiCropMode && aiCropScreenRect && aiCropDraft && (
          <g id="wms-ov-ai-crop-rect">
            <rect
              x={aiCropScreenRect.x}
              y={aiCropScreenRect.y}
              width={Math.max(1, aiCropScreenRect.w)}
              height={Math.max(1, aiCropScreenRect.h)}
              fill={theme.ui.accent}
              fillOpacity={0.14}
              stroke={theme.ui.accent}
              strokeWidth={2.2}
              strokeDasharray="8 5"
            />
            <rect
              x={aiCropScreenRect.x + 6}
              y={Math.max(8, aiCropScreenRect.y - 24)}
              width={166}
              height={20}
              rx={6}
              fill="#0f172a"
              fillOpacity={0.86}
            />
            <text
              x={aiCropScreenRect.x + 14}
              y={Math.max(8, aiCropScreenRect.y - 24) + 13}
              fontSize={11}
              fontFamily="ui-monospace, monospace"
              fill="#f8fafc"
            >
              {`X:${Math.round(aiCropDraft[0])}..${Math.round(aiCropDraft[2])} Y:${Math.round(aiCropDraft[1])}..${Math.round(aiCropDraft[3])}`}
            </text>
          </g>
        )}

        {/* 2.6d Selected Route Editable Vertex & Midpoint '+' Handles (surface & non-surface Z-layers) */}
        {mode === 'editor' && !isEmbed && (
          <g id="wms-ov-route-handles">
            {dragRouteVertex ? (
              <>
                <polyline
                  points={pointsToSvgAttr(
                    dragRouteVertex.waypoints.map((pt) => worldToScreen(pt, viewport)),
                  )}
                  fill="none"
                  stroke={theme.ui.accent}
                  strokeWidth={3}
                  strokeOpacity={0.92}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                {dragRouteVertex.waypoints.map((pt, idx) => {
                  const sp = worldToScreen(pt, viewport);
                  const isActive = idx === dragRouteVertex.activeIndex;
                  const isEnd =
                    idx === 0 || idx === dragRouteVertex.waypoints.length - 1;
                  return (
                    <g key={`drag_v_${idx}`}>
                      {isActive && (
                        <circle
                          cx={sp[0]}
                          cy={sp[1]}
                          r={11}
                          fill={theme.ui.accent}
                          fillOpacity={0.22}
                          stroke={theme.ui.accent}
                          strokeWidth={1.5}
                        />
                      )}
                      <circle
                        cx={sp[0]}
                        cy={sp[1]}
                        r={isActive ? 6.5 : isEnd ? 6 : 5}
                        fill={isEnd ? '#ffffff' : theme.ui.accent}
                        stroke={isEnd ? theme.ui.accent : '#ffffff'}
                        strokeWidth={2.2}
                      />
                    </g>
                  );
                })}
              </>
            ) : overlayModel.selectedRouteHandles &&
              overlayModel.selectedRouteHandles.length > 0 ? (
              <>
                {/* Midpoint '+' insertion handles rendered beneath vertices */}
                {overlayModel.selectedRouteHandles
                  .filter((h) => h.kind === 'midpoint')
                  .map((h) => (
                    <g
                      key={`rh_mid_${h.routeId}_${h.index}`}
                      style={{ pointerEvents: 'auto', cursor: 'copy' }}
                    >
                      <circle
                        cx={h.screenPosition[0]}
                        cy={h.screenPosition[1]}
                        r={5.8}
                        fill="#ffffff"
                        fillOpacity={0.86}
                        stroke={theme.ui.accent}
                        strokeOpacity={0.78}
                        strokeWidth={1.5}
                      />
                      <path
                        d={`M${h.screenPosition[0] - 2.6},${h.screenPosition[1]}L${h.screenPosition[0] + 2.6},${h.screenPosition[1]}M${h.screenPosition[0]},${h.screenPosition[1] - 2.6}L${h.screenPosition[0]},${h.screenPosition[1] + 2.6}`}
                        stroke={theme.ui.accent}
                        strokeWidth={1.5}
                        strokeLinecap="round"
                      />
                      <title>点击或拖动在此段插入新弯点</title>
                    </g>
                  ))}

                {/* Vertex drag handles (distinct styling for endpoints vs interior bends) */}
                {overlayModel.selectedRouteHandles
                  .filter((h) => h.kind === 'vertex')
                  .map((h) => (
                    <g
                      key={`rh_vtx_${h.routeId}_${h.index}`}
                      style={{ pointerEvents: 'auto', cursor: 'grab' }}
                    >
                      {h.isEndpoint ? (
                        <>
                          <circle
                            cx={h.screenPosition[0]}
                            cy={h.screenPosition[1]}
                            r={6.8}
                            fill="#ffffff"
                            stroke={theme.ui.accent}
                            strokeWidth={2.4}
                          />
                          <circle
                            cx={h.screenPosition[0]}
                            cy={h.screenPosition[1]}
                            r={2.5}
                            fill={theme.ui.accent}
                          />
                          <title>拖动调整路线起止端点</title>
                        </>
                      ) : (
                        <>
                          <circle
                            cx={h.screenPosition[0]}
                            cy={h.screenPosition[1]}
                            r={5.6}
                            fill={theme.ui.accent}
                            stroke="#ffffff"
                            strokeWidth={2}
                          />
                          <title>拖动调整路线拐点 · 右键点击删除该拐点</title>
                        </>
                      )}
                    </g>
                  ))}
              </>
            ) : null}
          </g>
        )}

        {/* 2.6e Two-Point Scale Calibration Live Measuring Line */}
        {twoPointCalibration.active && calibScreenA && (
          <g id="wms-ov-scale-calibration">
            {calibLiveEndScreen && (
              <>
                <line
                  x1={calibScreenA[0]}
                  y1={calibScreenA[1]}
                  x2={calibLiveEndScreen[0]}
                  y2={calibLiveEndScreen[1]}
                  stroke="#ffffff"
                  strokeWidth={4.2}
                  strokeOpacity={0.8}
                  strokeLinecap="round"
                />
                <line
                  x1={calibScreenA[0]}
                  y1={calibScreenA[1]}
                  x2={calibLiveEndScreen[0]}
                  y2={calibLiveEndScreen[1]}
                  stroke={theme.ui.accent}
                  strokeWidth={2.2}
                  strokeDasharray="7 5"
                  strokeLinecap="round"
                />
              </>
            )}
            <circle
              cx={calibScreenA[0]}
              cy={calibScreenA[1]}
              r={6.5}
              fill={theme.ui.accent}
              stroke="#ffffff"
              strokeWidth={2.2}
            />
            {calibScreenB && (
              <circle
                cx={calibScreenB[0]}
                cy={calibScreenB[1]}
                r={6.5}
                fill={theme.ui.accent}
                stroke="#ffffff"
                strokeWidth={2.2}
              />
            )}
          </g>
        )}

        {/* 2.7 Collision-Avoided Cartographic Labels */}
        <g id="wms-ov-labels">
          {overlayModel.labels.map((lbl) => (
            <text
              key={lbl.id}
              x={lbl.screenPosition[0]}
              y={lbl.screenPosition[1]}
              textAnchor="middle"
              dominantBaseline="central"
              fontFamily={lbl.fontFamily}
              fontSize={lbl.fontSize}
              fontWeight={lbl.fontWeight}
              fontStyle={lbl.italic ? 'italic' : 'normal'}
              letterSpacing={lbl.letterSpacing > 0.2 ? lbl.letterSpacing : undefined}
              fill={lbl.fill}
              fillOpacity={lbl.opacity}
              stroke={lbl.haloColor}
              strokeWidth={lbl.haloWidth}
              strokeLinejoin="round"
              paintOrder="stroke"
              style={{ userSelect: 'none' }}
            >
              {lbl.text}
            </text>
          ))}
        </g>

        {/* 2.8 Living World Dynamic Overlay Pins */}
        <g id="wms-ov-pins">
          {overlayModel.overlays.map((pin) =>
            renderOverlayPin(pin, theme.typography.sansFamily),
          )}
        </g>
      </svg>

      {/* Direct Canvas Image Drag-and-Drop Overlay */}
      {canvasImageDragOver && !isEmbed && mode === 'editor' && (
        <div
          aria-live="polite"
          className="pointer-events-none absolute inset-3 z-40 flex items-center justify-center rounded-3xl border-2 border-dashed border-[var(--wms-accent)] bg-[var(--wms-surface)]/80 backdrop-blur-xs"
        >
          <div className="wms-glass-elevated flex flex-col items-center gap-2 rounded-2xl border border-[var(--wms-accent)]/50 px-6 py-4 text-center shadow-lg">
            <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-[var(--wms-accent-soft)] text-[var(--wms-accent)]">
              <Upload className="h-5 w-5" />
            </div>
            <div className="text-[14px] font-semibold text-[var(--wms-text)]">
              松开鼠标，导入高清地图底图
            </div>
            <div className="text-[12px] text-[var(--wms-text-muted)]">
              导入后即可点两下启动「✨ AI 全自动识图」
            </div>
          </div>
        </div>
      )}

      {/* Full-Auto AI Live Streaming Progress Banner (shown when watching canvas live) */}
      {showAutoRunningBar && (
        <div
          role="status"
          aria-live="polite"
          onPointerDown={(e) => e.stopPropagation()}
          className={`wms-glass-elevated pointer-events-auto absolute left-1/2 z-30 flex w-[min(640px,calc(100vw-20px))] -translate-x-1/2 flex-col gap-1.5 rounded-2xl border border-[var(--wms-accent)]/60 px-3.5 py-2.5 text-[12.5px] text-[var(--wms-text)] shadow-md ${topBannerOffsetClass}`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[var(--wms-accent)]" />
              <span className="truncate font-medium">
                {autoProgress?.phase === 'preparing'
                  ? '🔍 正在准备高清底图原图...'
                  : autoProgress?.phase === 'roads'
                    ? `🛣️ 正在全图道路补全追踪（第 ${autoCurrentStep} / ${autoTotalSteps} 步）· 已识别 ${autoLiveRealms} 势力${autoLiveProvinces > 0 ? ` / ${autoLiveProvinces} 行省` : ''} / ${autoLiveSettlements} 城镇 / ${autoLiveRoutes} 路线`
                    : aiAutoState.mode === 'macro'
                      ? `🔍 正在宏观全图识图 · 已识别 ${autoLiveRealms} 势力${autoLiveProvinces > 0 ? ` / ${autoLiveProvinces} 行省` : ''} / ${autoLiveSettlements} 城镇 / ${autoLiveRoutes} 路线`
                      : `🔍 正在精读第 ${autoCurrentStep} / ${autoTotalSteps} 块 · 已识别 ${autoLiveRealms} 势力${autoLiveProvinces > 0 ? ` / ${autoLiveProvinces} 行省` : ''} / ${autoLiveSettlements} 城镇 / ${autoLiveRoutes} 路线`}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={openAiExtract}
                aria-label="展开 AI 识图详细进度"
                className="inline-flex min-h-[28px] items-center rounded-lg border border-[var(--wms-border-strong)] bg-[var(--wms-surface-elevated)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)]"
              >
                展开详情
              </button>
              <button
                type="button"
                onClick={stopAutoAiExtraction}
                aria-label="停止全自动识图并保留已识别成果"
                className="inline-flex min-h-[28px] items-center gap-1 rounded-lg border border-[var(--wms-danger)]/45 bg-[var(--wms-danger-soft)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--wms-danger)] transition-opacity hover:opacity-90"
              >
                <Square className="h-3 w-3 fill-current" />
                停止并保留
              </button>
            </div>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--wms-surface-hover)]">
            <div
              className="h-full rounded-full bg-[var(--wms-accent)] transition-[width] duration-300"
              style={{ width: `${autoPercent}%` }}
            />
          </div>
        </div>
      )}

      {/* Gentle Empty-Backdrop Auto AI Prompt Bar */}
      {showEmptyBackdropAiHint && (
        <div
          role="region"
          aria-label="高清底图 AI 识图引导"
          onPointerDown={(e) => e.stopPropagation()}
          className={`wms-glass-elevated pointer-events-auto absolute left-1/2 z-30 flex max-w-[calc(100vw-20px)] -translate-x-1/2 flex-wrap items-center justify-center gap-2 rounded-2xl border border-[var(--wms-accent)]/55 px-3.5 py-2 text-[12.5px] text-[var(--wms-text)] shadow-md sm:flex-nowrap sm:rounded-full ${topBannerOffsetClass}`}
        >
          <Sparkles className="h-4 w-4 shrink-0 text-[var(--wms-accent)]" />
          <span className="truncate font-medium">
            已导入高清底图，想自动提取国家、行省、城镇和弯曲路网吗？
          </span>
          <button
            type="button"
            onClick={() => {
              setGenerateDrawerOpen(false);
              openAiExtract();
            }}
            aria-label="立即打开 AI 全自动识图"
            className="inline-flex min-h-[30px] shrink-0 items-center gap-1 rounded-full bg-[var(--wms-accent)] px-3 py-1 text-[12px] font-semibold text-[var(--wms-accent-text)] shadow-xs transition-opacity hover:opacity-90"
          >
            <Sparkles className="h-3.5 w-3.5 shrink-0" />
            ✨ AI 全自动识图
          </button>
          <button
            type="button"
            onClick={dismissBackdropAiHint}
            aria-label="关闭 AI 识图提示"
            title="不再提示"
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[var(--wms-text-muted)] transition-colors hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Two-Point Scale Calibration Top Guide Banner */}
      {twoPointCalibration.active && (
        <div
          role="status"
          aria-live="polite"
          onPointerDown={(e) => e.stopPropagation()}
          className="wms-glass-elevated pointer-events-auto absolute left-1/2 top-16 z-30 flex max-w-[calc(100vw-24px)] -translate-x-1/2 flex-wrap items-center justify-center gap-2 rounded-2xl border border-[var(--wms-accent)] px-3.5 py-2 text-[12.5px] font-medium text-[var(--wms-text)] shadow-md sm:flex-nowrap sm:rounded-full"
        >
          <Ruler className="h-4 w-4 shrink-0 text-[var(--wms-accent)]" />
          <span className="truncate">
            {!twoPointCalibration.pointA
              ? '第 1/2 步：请在图上点击起点（滚轮可缩放、按住空格可拖图）'
              : !twoPointCalibration.pointB
                ? '第 2/2 步：请在图上点击终点'
                : '已选定两点，请在下方输入框填写这两点的真实距离'}
          </span>
          {twoPointCalibration.pointA && (
            <button
              type="button"
              onClick={resetTwoPointCalibrationPoints}
              aria-label="重新选择两点"
              className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1 text-[11.5px] text-[var(--wms-text)] hover:bg-[var(--wms-surface-hover)]"
            >
              <RotateCcw className="h-3 w-3" />
              重选
            </button>
          )}
          <button
            type="button"
            onClick={cancelTwoPointCalibration}
            aria-label="取消两点定尺校准 (Esc)"
            className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--wms-surface-hover)] px-2.5 py-1 text-[11.5px] text-[var(--wms-text)] hover:opacity-85"
          >
            <X className="h-3.5 w-3.5" />
            取消 (Esc)
          </button>
        </div>
      )}

      {/* Two-Point Scale Calibration In-Place Distance Input Card */}
      {twoPointCalibration.active &&
        twoPointCalibration.pointA &&
        twoPointCalibration.pointB &&
        calibInlinePopupPos && (
          <div
            role="dialog"
            aria-label="输入两点真实距离"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            style={{
              left: `${calibInlinePopupPos.left}px`,
              top: `${calibInlinePopupPos.top}px`,
            }}
            className="wms-glass-elevated pointer-events-auto absolute z-40 flex w-[286px] flex-col gap-2.5 rounded-2xl border border-[var(--wms-accent)]/70 p-3 text-[12.5px] text-[var(--wms-text)] shadow-xl"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--wms-text)]">
                <Ruler className="h-3.5 w-3.5 text-[var(--wms-accent)]" />
                输入这两点的真实距离
              </span>
              <button
                type="button"
                onClick={cancelTwoPointCalibration}
                aria-label="取消定尺"
                className="flex h-6 w-6 items-center justify-center rounded-lg text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            <div className="flex items-center gap-1.5">
              <input
                ref={calibInputRef}
                type="number"
                aria-label="两点间真实距离数值"
                min={0.01}
                step="any"
                value={calibDistDraft}
                onChange={(e) => setCalibDistDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleConfirmTwoPointCalibration();
                  } else if (e.key === 'Escape') {
                    e.stopPropagation();
                    cancelTwoPointCalibration();
                  }
                }}
                placeholder="如 600 或 200"
                className="min-w-0 flex-1 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5 font-mono text-[13px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
              />
              <select
                aria-label="两点距离单位"
                value={calibUnitsDraft}
                onChange={(e) => setCalibUnitsDraft(e.target.value as MapScaleUnit)}
                className="shrink-0 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2 py-1.5 text-[12px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
              >
                {ALL_CALIBRATION_UNITS.map((u) => (
                  <option key={u} value={u}>
                    {SCALE_UNIT_LABELS[u]}
                  </option>
                ))}
              </select>
            </div>

            {calibPreviewTotalWidth !== null && (
              <div className="rounded-lg bg-[var(--wms-surface)] px-2.5 py-1.5 text-[11.5px] text-[var(--wms-text-muted)]">
                反算后整张地图宽度 ≈{' '}
                <strong className="font-mono text-[var(--wms-accent)]">
                  {formatDistanceWithUnitZh(calibPreviewTotalWidth, calibUnitsDraft)}
                </strong>
              </div>
            )}

            <div className="flex items-center justify-end gap-1.5">
              <button
                type="button"
                onClick={resetTwoPointCalibrationPoints}
                className="rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5 text-[12px] text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]"
              >
                重选两点
              </button>
              <button
                type="button"
                disabled={!isCalibDistValid}
                onClick={handleConfirmTwoPointCalibration}
                className="inline-flex items-center gap-1 rounded-lg bg-[var(--wms-accent)] px-3 py-1.5 text-[12px] font-semibold text-[var(--wms-accent-text)] transition-opacity hover:opacity-90 disabled:opacity-45"
              >
                <Check className="h-3.5 w-3.5" />
                确认定尺
              </button>
            </div>
          </div>
        )}

      {/* Street Sub-Map Canvas Quick Entry Pill (Reroll Seed / Reshape City / Replace Image / Scale) */}
      {showStreetQuickBar && (
        <div
          role="region"
          aria-label="街道子图快捷操作"
          onPointerDown={(e) => e.stopPropagation()}
          className={`wms-glass-elevated pointer-events-auto absolute left-1/2 z-20 flex max-w-[calc(100vw-20px)] -translate-x-1/2 items-center gap-1 overflow-x-auto rounded-full border border-[var(--wms-border-strong)] px-2 py-1 text-[12px] text-[var(--wms-text)] shadow-sm ${topBannerOffsetClass}`}
        >
          <button
            type="button"
            onClick={() => rerollStreetLayout()}
            aria-label="换种子重摇"
            title="保留外部路口与城池设定，换新种子重新生成街区布局"
            className="inline-flex min-h-[28px] shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-[var(--wms-accent-soft)] px-2.5 py-0.5 font-medium text-[var(--wms-accent)] transition-opacity hover:opacity-90"
          >
            <Dices className="h-3.5 w-3.5 shrink-0" />
            <span>换种子重摇</span>
          </button>
          <div className="h-3.5 w-px shrink-0 bg-[var(--wms-border)]" />
          <button
            type="button"
            onClick={() => openCityBlueprintModal({ mode: 'reshape-current' })}
            aria-label="重塑城池"
            title="调整城市骨架、城墙环数、水系格局、分层与 RPG 地标"
            className="inline-flex min-h-[28px] shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-0.5 font-medium text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)]"
          >
            <Landmark className="h-3.5 w-3.5 shrink-0 text-[var(--wms-accent)]" />
            <span>重塑城池</span>
          </button>
          {streetWorldbookMatch && (
            <>
              <div className="h-3.5 w-px shrink-0 bg-[var(--wms-border)]" />
              <button
                type="button"
                onClick={() => rebuildCurrentCityFromWorldbook()}
                aria-label="用世界书重建"
                title={`按世界书「${mountedWorldbook?.sourceName}」匹配的 ${streetWorldbookMatch.totalMatchedCount} 条设定重建当前城池（Ctrl+Z 可撤销）`}
                className="inline-flex min-h-[28px] shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-emerald-500/15 px-2.5 py-0.5 font-semibold text-emerald-900 transition-opacity hover:opacity-90 dark:text-emerald-200"
              >
                <BookOpen className="h-3.5 w-3.5 shrink-0" />
                <span>用世界书重建</span>
              </button>
            </>
          )}
          <div className="h-3.5 w-px shrink-0 bg-[var(--wms-border)]" />
          <button
            type="button"
            onClick={() => streetBackdropInputRef.current?.click()}
            aria-label="改贴现成城图"
            title="导入本地现成城市/建筑平面图替换当前生成的街道图"
            className="inline-flex min-h-[28px] shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-0.5 text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)]"
          >
            <ImageIcon className="h-3.5 w-3.5 shrink-0 text-[var(--wms-accent)]" />
            <span className="hidden sm:inline">改贴现成城图</span>
            <span className="sm:hidden">贴城图</span>
          </button>
          <div className="hidden h-3.5 w-px shrink-0 bg-[var(--wms-border)] sm:block" />
          <button
            type="button"
            onClick={openScalePopover}
            aria-label="比例尺"
            title="调整当前城图大小与比例尺"
            className="hidden min-h-[28px] shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[var(--wms-text-muted)] transition-colors hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)] sm:inline-flex"
          >
            <Ruler className="h-3.5 w-3.5 shrink-0" />
            <span>比例尺</span>
          </button>
        </div>
      )}

      {/* Clickable Bottom-Left Scale Bar Overlay Button (with soft hover hint) */}
      {showClickableScaleBarTrigger && (
        <button
          type="button"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={toggleScalePopover}
          aria-expanded={scalePopoverOpen}
          aria-label="点击调整世界大小与比例尺"
          title="点击调整世界大小与比例尺"
          style={{
            left: `${scaleBarTriggerRect.left}px`,
            bottom: `${scaleBarTriggerRect.bottom}px`,
            width: `${scaleBarTriggerRect.width}px`,
          }}
          className={`group pointer-events-auto absolute z-20 flex h-[34px] items-center justify-end rounded-lg border px-1.5 transition-all ${
            scalePopoverOpen
              ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)]/40 shadow-xs'
              : 'border-transparent bg-transparent hover:border-[var(--wms-accent)]/60 hover:bg-[var(--wms-surface)]/45 hover:backdrop-blur-xs'
          }`}
        >
          <span
            aria-hidden="true"
            className="pointer-events-none absolute -top-7 left-0 whitespace-nowrap rounded-md border border-[var(--wms-border-strong)] bg-[var(--wms-surface-solid)] px-2 py-0.5 text-[11px] font-medium text-[var(--wms-text)] opacity-0 shadow-sm transition-opacity group-hover:opacity-100"
          >
            📏 点击调整世界大小与比例尺
          </span>
          <Ruler
            aria-hidden="true"
            className="h-3.5 w-3.5 shrink-0 text-[var(--wms-accent)] opacity-0 transition-opacity group-hover:opacity-100"
          />
        </button>
      )}

      {/* AI 1:1 Drag-Crop Mode Banner */}
      {aiCropMode && (
        <div
          role="status"
          aria-live="polite"
          onPointerDown={(e) => e.stopPropagation()}
          className="wms-glass-elevated pointer-events-auto absolute left-1/2 top-16 z-30 flex max-w-[calc(100vw-24px)] -translate-x-1/2 items-center gap-2.5 rounded-full border border-[var(--wms-accent)] px-3.5 py-2 text-[12.5px] font-medium text-[var(--wms-text)] shadow-md"
        >
          <Crop className="h-4 w-4 shrink-0 text-[var(--wms-accent)]" />
          <span className="truncate">
            按住左键拖框选择局部区域，松手即回弹窗导出 1:1 原像素参考图
          </span>
          <button
            type="button"
            onClick={cancelAiCropSelection}
            aria-label="取消框选并返回 AI 识图窗口"
            className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--wms-surface-hover)] px-2.5 py-1 text-[12px] text-[var(--wms-text)] hover:opacity-85"
          >
            <X className="h-3.5 w-3.5" />
            取消 (Esc)
          </button>
        </div>
      )}

      {/* Compact Elevation Color-Band Legend (guaranteed zero-collision top-left below TopBar) */}
      {showElevationLegend && (
        <div
          role="region"
          aria-label="海拔高低色带图例"
          data-testid="elevation-color-legend"
          onPointerDown={(e) => e.stopPropagation()}
          className={`wms-glass pointer-events-auto absolute z-20 flex w-[256px] max-w-[calc(100vw-164px)] flex-col gap-1.5 rounded-xl border border-[var(--wms-border-strong)] px-2.5 py-2 text-[11px] text-[var(--wms-text)] shadow-sm sm:w-[308px] ${
            atlasBreadcrumb.length > 1
              ? 'top-[96px] left-2 sm:left-4 md:top-[64px]'
              : 'top-[64px] left-2 sm:left-4'
          } ${generateDrawerOpen ? 'md:left-[396px]' : 'md:left-4'}`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1 font-semibold text-[var(--wms-text)]">
              <Mountain className="h-3.5 w-3.5 shrink-0 text-[var(--wms-accent)]" />
              海拔高低色带图例
            </span>
            {/* Miniature colored contour line + downhill hachure tick swatch */}
            <span
              title="等高线短齿（示坡线）指向低海拔下坡方向"
              className="inline-flex shrink-0 items-center gap-1 text-[10px] text-[var(--wms-text-muted)]"
            >
              <svg
                width="30"
                height="12"
                viewBox="0 0 30 12"
                aria-hidden="true"
                className="shrink-0 overflow-visible"
              >
                <path
                  d="M1 7 Q15 2 29 7"
                  fill="none"
                  stroke={theme.isDark ? '#fb923c' : '#c9581a'}
                  strokeWidth="1.8"
                  strokeLinecap="round"
                />
                <line
                  x1="7"
                  y1="5.4"
                  x2="5.8"
                  y2="9.6"
                  stroke={theme.isDark ? '#fb923c' : '#c9581a'}
                  strokeWidth="1.25"
                  strokeLinecap="round"
                />
                <line
                  x1="15"
                  y1="4.5"
                  x2="15"
                  y2="9.2"
                  stroke={theme.isDark ? '#fb923c' : '#c9581a'}
                  strokeWidth="1.25"
                  strokeLinecap="round"
                />
                <line
                  x1="23"
                  y1="5.4"
                  x2="24.2"
                  y2="9.6"
                  stroke={theme.isDark ? '#fb923c' : '#c9581a'}
                  strokeWidth="1.25"
                  strokeLinecap="round"
                />
              </svg>
              <span>示坡线→低处</span>
            </span>
          </div>

          <div
            aria-hidden="true"
            className="h-2 w-full rounded-full border border-black/15 dark:border-white/15"
            style={{
              background: theme.isDark
                ? 'linear-gradient(90deg, #1e3a8a 0%, #1d4ed8 14%, #38bdf8 28%, #4ade80 42%, #fbbf24 58%, #fb923c 72%, #f87171 86%, #f0abfc 100%)'
                : 'linear-gradient(90deg, #1e3a8a 0%, #0284c7 18%, #38bdf8 28%, #2d8a56 42%, #c98818 58%, #c9581a 72%, #8e2a1b 86%, #5a1e46 100%)',
            }}
          />

          <div className="grid grid-cols-3 gap-x-1.5 gap-y-0.5 text-[10px] leading-tight text-[var(--wms-text-muted)] sm:grid-cols-6 sm:gap-x-1">
            {elevationLegendStops.map((stop) => (
              <div
                key={stop.label}
                title={stop.label}
                className="flex items-center gap-1 whitespace-nowrap"
              >
                <span
                  aria-hidden="true"
                  className="h-2 w-2 shrink-0 rounded-full border border-black/15"
                  style={{ backgroundColor: stop.color }}
                />
                <span className="truncate sm:hidden">{stop.label}</span>
                <span className="hidden truncate sm:inline">{stop.label.split(' ')[0]}</span>
              </div>
            ))}
          </div>
          <div className="hidden items-center justify-between font-mono text-[9.5px] leading-none text-[var(--wms-text-muted)] sm:flex">
            <span>-3000m</span>
            <span>0m</span>
            <span>200m</span>
            <span>600m</span>
            <span>1500m</span>
            <span>3500m+</span>
          </div>
        </div>
      )}

      {/* Live Surface Elevation / Biome Hover Readout Pill directly above Scale Bar (zero layout shift) */}
      {shouldShowTerrainHover && terrainHover && !isPanning && !dragSettlement?.active && (
        <div
          role="status"
          aria-live="polite"
          style={{
            left: `${
              doc.view.layerVisibility.decorations
                ? scaleBarTriggerRect.left
                : canvasSafeInsets.left + 16
            }px`,
            bottom: `${
              doc.view.layerVisibility.decorations
                ? scaleBarTriggerRect.bottom + 44
                : canvasSafeInsets.bottom + 14
            }px`,
          }}
          className="wms-glass pointer-events-none absolute z-20 hidden max-w-[260px] items-center gap-1.5 rounded-full border border-[var(--wms-border)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--wms-text)] shadow-xs sm:inline-flex"
        >
          {terrainHover.isLand && !terrainHover.isLake ? (
            <Mountain className="h-3.5 w-3.5 shrink-0 text-[var(--wms-accent)]" />
          ) : (
            <Waves className="h-3.5 w-3.5 shrink-0 text-[var(--wms-accent)]" />
          )}
          <span className="truncate font-mono">{terrainHover.summaryZh}</span>
        </div>
      )}

      {/* Live Bathymetry Depth Readout Pill (visible only while hovering ocean in Bathymetry layer) */}
      {activeZLayer.kind === 'bathymetry' && bathymetryHover && (
        <div
          role="status"
          aria-live="polite"
          className="wms-glass-elevated pointer-events-none absolute bottom-[154px] left-2 z-20 inline-flex max-w-[calc(100vw-24px)] items-center gap-1.5 rounded-full px-3 py-1.5 text-[12px] font-medium text-[var(--wms-text)] md:bottom-[68px] md:left-[72px]"
        >
          <Waves className="h-3.5 w-3.5 shrink-0 text-[var(--wms-accent)]" />
          <span className="truncate font-mono">
            水深约 {Math.round(bathymetryHover.depthMeters).toLocaleString('zh-CN')} m
          </span>
          <span className="text-[var(--wms-text-muted)]">·</span>
          <span className="shrink-0 font-semibold text-[var(--wms-accent)]">
            {BATHYMETRY_ZONE_LABELS[bathymetryHover.zone]}
          </span>
        </div>
      )}

      {/* Tiny Unobtrusive Collapsible 6-Zone City Legend & Hover Readout Pill (top-right, stacks cleanly below StreetQuickBar at <=1280px & keeps 16px right clearance from drawers) */}
      {shouldShowCityZonePill && (
        <div
          role="region"
          aria-label="城市功能分区图例"
          data-testid="city-zone-legend-pill"
          onPointerDown={(e) => e.stopPropagation()}
          className={`pointer-events-auto absolute z-20 hidden flex-col items-end gap-1.5 transition-[right,top] duration-150 sm:flex ${
            showStreetQuickBar &&
            (viewport.viewportWidth < 1420 || selection !== null || layersSearchOpen)
              ? atlasBreadcrumb.length > 1
                ? 'top-[138px] sm:top-[144px] md:top-[152px]'
                : 'top-[136px] sm:top-[142px] md:top-[108px]'
              : topBannerOffsetClass
          } ${
            layersSearchOpen
              ? 'right-3 md:right-[348px]'
              : selection !== null
                ? 'right-3 md:right-[320px]'
                : 'right-3 md:right-4'
          }`}
        >
          <button
            type="button"
            onClick={() => setCityZoneLegendOpen((v) => !v)}
            aria-expanded={cityZoneLegendOpen}
            title="点击展开 / 收起六类城市功能分区图例"
            className="wms-glass inline-flex items-center gap-1.5 rounded-full border border-[var(--wms-border)] px-2.5 py-1 text-[11px] font-medium text-[var(--wms-text)] shadow-xs transition-colors hover:bg-[var(--wms-surface-hover)]"
          >
            {cityZoneHover && !isPanning && !dragSettlement?.active ? (
              <>
                <span
                  aria-hidden="true"
                  className="h-2.5 w-2.5 shrink-0 rounded-full border border-black/20"
                  style={{ backgroundColor: CITY_URBAN_ZONE_META[cityZoneHover.zone].swatch }}
                />
                <span className="max-w-[168px] truncate">
                  {cityZoneHover.districtName
                    ? `${cityZoneHover.districtName} · ${CITY_URBAN_ZONE_META[cityZoneHover.zone].label}`
                    : CITY_URBAN_ZONE_META[cityZoneHover.zone].label}
                </span>
              </>
            ) : (
              <>
                <span aria-hidden="true" className="flex items-center -space-x-0.5">
                  <span className="h-2 w-2 rounded-full border border-black/20 bg-[#c2a57c]" />
                  <span className="h-2 w-2 rounded-full border border-black/20 bg-[#a5a7a4]" />
                  <span className="h-2 w-2 rounded-full border border-black/20 bg-[#b57f61]" />
                </span>
                <span>分区图例</span>
              </>
            )}
          </button>

          {cityZoneLegendOpen && (
            <div className="wms-glass-elevated flex w-[174px] flex-col gap-1 rounded-xl border border-[var(--wms-border-strong)] p-2 text-[11px] text-[var(--wms-text)] shadow-md">
              <div className="mb-0.5 flex items-center justify-between text-[10.5px] font-semibold text-[var(--wms-text-muted)]">
                <span>功能分区色标</span>
                <button
                  type="button"
                  onClick={() => setCityZoneLegendOpen(false)}
                  aria-label="收起分区图例"
                  className="flex h-4 w-4 items-center justify-center rounded hover:bg-[var(--wms-surface-hover)]"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
              <div className="grid grid-cols-2 gap-x-2 gap-y-1">
                {CITY_URBAN_ZONE_LEGEND_ITEMS.map((item) => (
                  <div
                    key={item.id}
                    className={`flex items-center gap-1.5 rounded px-1 py-0.5 ${
                      cityZoneHover?.zone === item.id ? 'bg-[var(--wms-accent-soft)] font-semibold' : ''
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className="h-2.5 w-2.5 shrink-0 rounded-sm border border-black/20"
                      style={{ backgroundColor: item.swatch }}
                    />
                    <span className="truncate">{item.label}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Minimal Zoom / LOD / Reset Capsule: top-right on mobile (<768px) cleanly above ToastBanner; bottom-right on desktop & embed */}
      {showZoomControls && (
        <div
          className={`wms-glass pointer-events-auto absolute z-20 flex max-w-[calc(100vw-16px)] items-center gap-0.5 rounded-full p-1 ${
            isEmbed || panelsHidden
              ? 'bottom-4 right-4'
              : 'top-[54px] right-2 sm:top-[60px] sm:right-3 md:top-auto md:bottom-3 md:right-4'
          }`}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <span
            aria-label={`当前缩放级别：${zoomLodLabel}`}
            title={
              native1to1Scale !== null
                ? '原图缩放分级：世界 (<80%) · 区域 (80%-200%) · 细部 (>200%) · 100% = 原图 1:1 物理像素'
                : '缩放分级：世界 (<80%) · 区域 (80%-200%) · 细部 (>200%)'
            }
            className="ml-1 shrink-0 rounded-full bg-[var(--wms-accent-soft)] px-2 py-0.5 text-[11px] font-semibold text-[var(--wms-accent)]"
          >
            {zoomLodLabel}
          </span>
          <button
            type="button"
            onClick={() => zoomByFactor(0.8)}
            aria-label="缩小地图"
            title="缩小地图"
            className="flex h-7 w-7 items-center justify-center rounded-full text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)] md:h-8 md:w-8"
          >
            <Minus className="h-3.5 w-3.5 md:h-4 md:w-4" />
          </button>
          <button
            type="button"
            onClick={handleZoomCapsuleClick}
            aria-label={zoomCapsuleAriaLabel}
            title={zoomCapsuleTitle}
            className="min-w-[46px] whitespace-nowrap rounded-full px-1.5 py-0.5 text-center font-mono text-[12px] font-medium text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)] md:min-w-[54px] md:px-2 md:py-1 md:text-[13px]"
          >
            {zoomPercent}%
          </button>
          <button
            type="button"
            onClick={() => zoomByFactor(1.25)}
            aria-label="放大地图"
            title="放大地图"
            className="flex h-7 w-7 items-center justify-center rounded-full text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)] md:h-8 md:w-8"
          >
            <Plus className="h-3.5 w-3.5 md:h-4 md:w-4" />
          </button>
          <div className="mx-0.5 h-4 w-px bg-[var(--wms-border)]" />
          <button
            type="button"
            onClick={() => fitToScreen(true)}
            aria-label="适配全图视野 (0)"
            title="适配全图视野 (0)"
            className="flex h-7 w-7 items-center justify-center rounded-full text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)] md:h-8 md:w-8"
          >
            <Maximize2 className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </div>
  );
}
