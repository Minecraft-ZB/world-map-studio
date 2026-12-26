/**
 * World Map Studio — Framework-Free World Map Runtime Controller
 * (`src/runtime/mountWorldMap.ts`)
 *
 * 100% pure TypeScript, zero React / Vue / DOM-framework dependencies.
 * Designed for direct offline embedding inside SillyTavern / WorldLoom `[popover]`
 * Top Layer or any web page via `<script type="module">` / `import()`.
 *
 * Invariants:
 * - Zero native `alert()` / `confirm()` / `prompt()`.
 * - All CSS classes prefixed `.wm-*`, scoped under `[data-wm-theme="dark" | "light"]`.
 * - All IDs treated as opaque strings (never split, never interpolated into CSS selectors).
 * - `setTimeCursor(tick, { silent: true })` NEVER fires `onTimeCursorChange`.
 * - Blind-play anti-spoiler hard gate: `spoilers: false` leaks zero future or non-public items.
 * - Editing NEVER mutates `baseMaps` or `snapshot`; always emits `MapEditorProposal` via `onProposeDelta`.
 * - `destroy()` releases all observers, RAF handles, timers, DOM listeners, and GPU canvas buffers.
 */

import {
  ALL_BRIDGE_ROUTE_KINDS,
  ALL_BRIDGE_ROUTE_STATUSES,
  ALL_TERRAIN_MUTATION_OPS,
  ALL_TERRITORY_CONTROL_KINDS,
  DEFAULT_WORLD_KEY,
  createDefaultWorldMapLayerMask,
  describeLocationAtTick as evaluateLocationBriefing,
  evaluateWorldAtTick,
  isItemVisibleAtTick,
  normalizeWorldKey,
  type BaseMapDocument,
  type BindPlaceProposal,
  type BridgeRouteKind,
  type BridgeRouteStatus,
  type EvaluatedWorldState,
  type MapActivityPin,
  type MapBindingTable,
  type MapEditorProposal,
  type MapFactionInfo,
  type MountWorldMapOptions,
  type RouteChangeProposal,
  type RouteDelta,
  type SetTimeCursorOptions,
  type TerrainMutationOp,
  type TerrainMutationProposal,
  type TerritoryControlKind,
  type TerritoryControlProposal,
  type UnboundPlaceItem,
  type WorldMapCallbacks,
  type WorldMapController,
  type WorldMapControllerState,
  type WorldMapFocusTarget,
  type WorldMapLayerMask,
  type WorldMapLocationQuery,
  type WorldMapSnapshotAtTick,
} from '../bridge';
import {
  DEFAULT_CITY_MAX_SCALE,
  clampViewportToScene,
  fitSceneToViewport,
  focusBoundsInViewport,
  focusPointInViewport,
  panViewport,
  screenToWorld,
  zoomAtPoint,
} from '../renderer/viewport';
import type { ViewportTransform } from '../schema/engine-contract';
import type { ThemeId } from '../schema/types';
import {
  RuntimeMapRenderer,
  collectResolvedPlaces,
  resolveRuntimeThemeTokens,
  type RuntimeHitResult,
  type RuntimeRendererStats,
  type RuntimeThemeMode,
} from './runtimeRenderer';

/* -------------------------------------------------------------------------- */
/* 1. Public Extended Options & Controller Interface                          */
/* -------------------------------------------------------------------------- */

export interface RuntimeMountOptions extends MountWorldMapOptions {
  /**
   * Optional cartographic style preset ('parchment-fantasy' | 'dark-tactical' | 'modern-atlas' | 'tracing-overlay').
   * Resolution priority: `options.stylePreset` > compatible `baseMap.geometry` stylePreset/themeId > theme default.
   */
  stylePreset?: ThemeId;
  /** Optional active Z-layer ID ('surface' | 'bathymetry' etc.) for multi-layer city/world maps. */
  activeZLayerId?: string;
  /** Opt-in to loading remote `http(s)://` backdrop image URLs (default `false` for offline privacy). */
  allowRemoteBackdrop?: boolean;
}

export interface MountedWorldMapController extends WorldMapController {
  setActiveWorld(worldKey: string): void;
  setBindings(bindings: MapBindingTable): void;
  /** Optional incremental preset switcher (pass `null` to clear override and revert to theme default). */
  setStylePreset?(preset: ThemeId | null): void;
  /** Optional Z-layer mode switcher ('surface' | 'bathymetry'). */
  setActiveZLayer?(zLayerId: string): void;
  getState(): WorldMapControllerState;
  /** Optional helper to inspect renderer cache hit / frame metrics (useful in diagnostics & tests). */
  getRendererStats(): RuntimeRendererStats;
  /** Optional helper to inspect currently evaluated (already spoiler-gated) world state. */
  getEvaluatedState(): EvaluatedWorldState;
}

/* -------------------------------------------------------------------------- */
/* 2. Localized Labels (Zero External i18n Dependencies)                      */
/* -------------------------------------------------------------------------- */

type Locale = 'zh' | 'en';
type EditTab = 'terrain' | 'territory' | 'route';

const LAYER_LABELS: Record<keyof WorldMapLayerMask, { zh: string; en: string }> = {
  terrain: { zh: '底图地形', en: 'Terrain' },
  terrainMutations: { zh: '地形剧变', en: 'Mutations' },
  territories: { zh: '势力版图', en: 'Territories' },
  routes: { zh: '交通设施', en: 'Routes' },
  places: { zh: '地点地标', en: 'Places' },
  pins: { zh: '事件标注', en: 'Pins' },
  labels: { zh: '文字标注', en: 'Labels' },
  grid: { zh: '经纬网格', en: 'Grid' },
  decorations: { zh: '罗盘比例尺', en: 'Compass' },
};

const TERRAIN_OP_NAMES: Record<TerrainMutationOp, { zh: string; en: string }> = {
  crater: { zh: '陨石坑 (crater)', en: 'Crater' },
  flood: { zh: '洪涝淹没 (flood)', en: 'Flood' },
  uplift: { zh: '地壳隆起 (uplift)', en: 'Uplift' },
  rift: { zh: '大裂谷 (rift)', en: 'Rift' },
  scorch: { zh: '焦土灼痕 (scorch)', en: 'Scorch' },
  ruin: { zh: '灾毁废墟 (ruin)', en: 'Ruin' },
  terraforming: { zh: '生态改造 (terraforming)', en: 'Terraforming' },
  biome_change: { zh: '地貌异变 (biome_change)', en: 'Biome Change' },
  continent_merge: { zh: '板块缝合 (continent_merge)', en: 'Continent Merge' },
  continent_split: { zh: '裂海沉陆 (continent_split)', en: 'Continent Split' },
  custom_mask: { zh: '自定义蒙版 (custom_mask)', en: 'Custom Mask' },
};

const CONTROL_KIND_NAMES: Record<TerritoryControlKind, { zh: string; en: string }> = {
  sovereign: { zh: '主权实控', en: 'Sovereign' },
  occupied: { zh: '军事占领', en: 'Occupied' },
  contested: { zh: '争夺战区', en: 'Contested' },
  vassal: { zh: '附庸领地', en: 'Vassal' },
  influence: { zh: '势力影响圈', en: 'Influence' },
};

const ROUTE_KIND_NAMES: Record<BridgeRouteKind, { zh: string; en: string }> = {
  railway: { zh: '铁路', en: 'Railway' },
  road: { zh: '公路/官道', en: 'Road' },
  sea_lane: { zh: '海运航线', en: 'Sea Lane' },
  air_lane: { zh: '空中航线', en: 'Air Lane' },
  portal: { zh: '传送门连线', en: 'Portal' },
  barrier: { zh: '封锁结界', en: 'Barrier' },
  cross_world_bridge: { zh: '跨界通道', en: 'Cross-World Bridge' },
  custom: { zh: '自定义线路', en: 'Custom' },
};

const ROUTE_STATUS_NAMES: Record<BridgeRouteStatus, { zh: string; en: string }> = {
  planned: { zh: '规划中', en: 'Planned' },
  building: { zh: '修建中', en: 'Building' },
  active: { zh: '畅通', en: 'Active' },
  damaged: { zh: '受损', en: 'Damaged' },
  destroyed: { zh: '已损毁', en: 'Destroyed' },
  abandoned: { zh: '已废弃', en: 'Abandoned' },
};

const PIN_KIND_NAMES: Record<MapActivityPin['kind'], { zh: string; en: string }> = {
  event: { zh: '事件', en: 'Event' },
  battle: { zh: '战役', en: 'Battle' },
  catastrophe: { zh: '灾变', en: 'Catastrophe' },
  person: { zh: '人物', en: 'Person' },
  rumor: { zh: '传闻', en: 'Rumor' },
  portal_event: { zh: '跨界异象', en: 'Portal Event' },
};

/* -------------------------------------------------------------------------- */
/* 3. Pure Helpers                                                            */
/* -------------------------------------------------------------------------- */

function createFallbackSnapshot(originTick: number, spoilers: boolean): WorldMapSnapshotAtTick {
  return {
    tick: originTick,
    clockTick: originTick,
    mode: 'current',
    spoilers,
    factions: [],
    terrainMutations: [],
    territories: [],
    routes: [],
    pins: [],
  };
}

function getOwnerDocument(container: HTMLElement): Document {
  if (container.ownerDocument) {
    return container.ownerDocument;
  }
  return document;
}

function computeTimelineRange(
  baseMaps: readonly BaseMapDocument[],
  snapshot: WorldMapSnapshotAtTick,
  currentTick: number,
  spoilers: boolean,
): { min: number; max: number } {
  let min = Number.isFinite(currentTick) ? currentTick : 0;
  let max = min;

  const include = (t: number): void => {
    if (!Number.isFinite(t)) return;
    if (t < min) min = t;
    if (t > max) max = t;
  };

  for (let i = 0; i < baseMaps.length; i += 1) {
    include(baseMaps[i].originTick);
  }
  include(snapshot.tick);
  include(snapshot.clockTick);

  // In blind-play mode (`spoilers: false`), NEVER let future ticks expand the slider max past `clockTick` / `currentTick`!
  const capTick = Math.max(snapshot.clockTick, currentTick);
  const includeIfSafe = (t: number): void => {
    if (spoilers || t <= capTick) {
      include(t);
    }
  };

  for (let i = 0; i < snapshot.terrainMutations.length; i += 1) {
    const m = snapshot.terrainMutations[i];
    if (spoilers || isItemVisibleAtTick(m, capTick, false)) {
      includeIfSafe(m.tick);
      if (m.revertedAtTick !== undefined) includeIfSafe(m.revertedAtTick);
    }
  }
  for (let i = 0; i < snapshot.territories.length; i += 1) {
    const d = snapshot.territories[i];
    if (spoilers || isItemVisibleAtTick(d, capTick, false)) {
      includeIfSafe(d.tick);
    }
  }
  for (let i = 0; i < snapshot.routes.length; i += 1) {
    const r = snapshot.routes[i];
    if (spoilers || isItemVisibleAtTick(r, capTick, false)) {
      includeIfSafe(r.tick);
    }
  }
  for (let i = 0; i < snapshot.pins.length; i += 1) {
    const p = snapshot.pins[i];
    if (spoilers || isItemVisibleAtTick(p, capTick, false)) {
      includeIfSafe(p.tickLo);
      includeIfSafe(p.tickHi);
    }
  }

  if (max <= min) {
    max = min + 100;
  }
  return { min, max };
}

function nowTimestamp(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function scheduleRaf(cb: (ts: number) => void): number {
  if (typeof requestAnimationFrame === 'function') {
    return requestAnimationFrame(cb);
  }
  return setTimeout(() => cb(nowTimestamp()), 16) as unknown as number;
}

function cancelRaf(id: number): void {
  if (typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(id);
  } else {
    clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
  }
}

function getHitIdentityKey(hit: RuntimeHitResult | null): string {
  if (!hit) return 'none';
  switch (hit.kind) {
    case 'pin':
      return `pin:${hit.pin.pinId}`;
    case 'place':
      return `place:${hit.place.placeId}`;
    case 'route':
      return `route:${hit.route.routeId}`;
    case 'region':
      return `region:${hit.regionId}`;
  }
}

function setCssVar(el: HTMLElement, name: string, value: string): void {
  const styleObj = el.style as CSSStyleDeclaration | Record<string, string> | undefined;
  if (!styleObj) return;
  if (typeof (styleObj as CSSStyleDeclaration).setProperty === 'function') {
    (styleObj as CSSStyleDeclaration).setProperty(name, value);
  } else {
    (styleObj as Record<string, string>)[name] = value;
  }
}

/* -------------------------------------------------------------------------- */
/* 4. Main Mount Factory                                                      */
/* -------------------------------------------------------------------------- */

export function mountWorldMap(
  container: HTMLElement,
  options: RuntimeMountOptions,
): MountedWorldMapController {
  const doc = getOwnerDocument(container);
  const locale: Locale = options.locale ?? 'zh';
  const readonlyMode = options.readonly ?? false;
  const callbacks: WorldMapCallbacks = options.callbacks ?? {};
  const baseMaps: readonly BaseMapDocument[] = [...options.baseMaps];

  const t = (zh: string, en: string): string => (locale === 'en' ? en : zh);

  let themeMode: RuntimeThemeMode = options.theme;
  let stylePreset: ThemeId | undefined = options.stylePreset;
  let bindings: MapBindingTable | undefined = options.bindings;
  let hasSnapshot = options.initialSnapshot !== undefined;
  // BRG-08: Explicit options.spoilers === false locks blind-play mode against setSnapshot({ spoilers: true })!
  const spoilersLockedFalse = options.spoilers === false;
  let spoilers: boolean = spoilersLockedFalse
    ? false
    : options.spoilers !== undefined
      ? options.spoilers
      : options.initialSnapshot?.spoilers ?? false;
  const allowRemoteBackdrop = options.allowRemoteBackdrop === true;
  let activeZLayerId: string = options.activeZLayerId ?? 'surface';
  let staticLayerOverrides: {
    contours: boolean;
    hypsometric: boolean;
    reliefStamps: boolean;
    vegetation: boolean;
    farmland: boolean;
  } = {
    contours: true,
    hypsometric: true,
    reliefStamps: true,
    vegetation: true,
    farmland: true,
  };
  let legendPanelOpen = false;
  let snapshot: WorldMapSnapshotAtTick =
    options.initialSnapshot ??
    createFallbackSnapshot(baseMaps[0]?.originTick ?? 0, spoilers);
  let currentTick: number = snapshot.tick;
  let activeWorldKey: string =
    baseMaps.length > 0 ? normalizeWorldKey(baseMaps[0].worldKey) : DEFAULT_WORLD_KEY;
  let layerVisibility: WorldMapLayerMask = createDefaultWorldMapLayerMask();
  let explicitHighlights: string[] = [];

  let destroyed = false;
  const renderer = new RuntimeMapRenderer();
  let evaluated: EvaluatedWorldState = evaluateWorldAtTick(baseMaps, snapshot, {
    targetTick: currentTick,
    spoilers,
    activeWorldKey,
    bindings,
  });

  // BRG-19: Track 0x0 initial mount (hidden SillyTavern `[popover]`) so first non-zero resize fits cleanly!
  const initRawW = container.clientWidth || 0;
  const initRawH = container.clientHeight || 0;
  let needsInitialFit = initRawW <= 0 || initRawH <= 0;

  // Interaction & animation state
  let viewport: ViewportTransform = fitSceneToViewport(
    evaluated.baseMap?.bounds.width ?? 1600,
    evaluated.baseMap?.bounds.height ?? 1000,
    Math.max(320, initRawW || 800),
    Math.max(220, initRawH || 520),
    20,
  );
  let hoveredHit: RuntimeHitResult | null = null;
  let selectedHit: RuntimeHitResult | null = null;
  let hoverClientPos: [number, number] | null = null;
  let pinnedCardHit: RuntimeHitResult | null = null;
  let pinnedCardClientPos: [number, number] | null = null;
  let renderedTooltipSignature = '';
  let focusPulse: { coord: [number, number]; startedAtMs: number; expiresAtMs: number } | null =
    null;

  // Camera & tick animation state
  let cameraAnim: {
    from: ViewportTransform;
    to: ViewportTransform;
    startedAtMs: number;
    durationMs: number;
  } | null = null;
  let tickAnim: {
    fromTick: number;
    toTick: number;
    startedAtMs: number;
    durationMs: number;
  } | null = null;
  let rafId: number | null = null;
  let toastTimer: ReturnType<typeof setTimeout> | null = null;

  // Inline editor & unbound-place workflow state
  const canEdit = !readonlyMode && typeof callbacks.onProposeDelta === 'function';
  let editPanelOpen = false;
  let layersPanelOpen = false;
  let unboundPanelOpen = false;
  let activeEditTab: EditTab = 'terrain';
  let pendingBindPlace: UnboundPlaceItem | null = null;
  let externalUnboundPlaces: UnboundPlaceItem[] = [];
  let draftRoutePoints: [number, number][] = [];
  let editProposalSeq = 0;

  // Cleanup registry for leak-proof `destroy()`
  const cleanups: Array<() => void> = [];
  const addListener = (
    target: EventTarget,
    type: string,
    listener: (ev: Event) => void,
    opts?: boolean | AddEventListenerOptions,
  ): void => {
    target.addEventListener(type, listener, opts);
    cleanups.push(() => target.removeEventListener(type, listener, opts));
  };

  /* ------------------------------------------------------------------------ */
  /* Build Scoped `.wm-*` DOM Tree                                            */
  /* ------------------------------------------------------------------------ */

  const root = doc.createElement('div');
  root.className = 'wm-root';
  root.setAttribute('data-wm-theme', themeMode);

  const canvas = doc.createElement('canvas');
  canvas.className = 'wm-canvas';
  root.appendChild(canvas);

  const chrome = doc.createElement('div');
  chrome.className = 'wm-chrome';
  root.appendChild(chrome);

  // Responsive top bar wrapping left & right groups to eliminate narrow-screen (<=480px) collisions
  const topBar = doc.createElement('div');
  topBar.className = 'wm-top-bar';
  chrome.appendChild(topBar);

  // Top-left bar: world switcher + layers toggle
  const topLeft = doc.createElement('div');
  topLeft.className = 'wm-top-left';
  topBar.appendChild(topLeft);

  const worldBar = doc.createElement('div');
  worldBar.className = 'wm-pill-group wm-worlds';
  if (baseMaps.length <= 1) {
    worldBar.hidden = true;
  }
  topLeft.appendChild(worldBar);

  const layersGroup = doc.createElement('div');
  layersGroup.className = 'wm-pill-group';
  const layersBtn = doc.createElement('button');
  layersBtn.type = 'button';
  layersBtn.className = 'wm-btn wm-layers-btn';
  layersBtn.textContent = t('图层', 'Layers');
  layersGroup.appendChild(layersBtn);
  topLeft.appendChild(layersGroup);

  // World Z-layer switcher (`地表 | 海深`), shown on world maps with WMS geometry
  const zLayerGroup = doc.createElement('div');
  zLayerGroup.className = 'wm-pill-group wm-zlayer-group';
  const zSurfaceBtn = doc.createElement('button');
  zSurfaceBtn.type = 'button';
  zSurfaceBtn.className = activeZLayerId === 'bathymetry' ? 'wm-btn' : 'wm-btn wm-active';
  zSurfaceBtn.textContent = t('地表', 'Surface');
  const zBathyBtn = doc.createElement('button');
  zBathyBtn.type = 'button';
  zBathyBtn.className = activeZLayerId === 'bathymetry' ? 'wm-btn wm-active' : 'wm-btn';
  zBathyBtn.textContent = t('海深', 'Bathymetry');
  zLayerGroup.appendChild(zSurfaceBtn);
  zLayerGroup.appendChild(zBathyBtn);
  topLeft.appendChild(zLayerGroup);

  // Top-right bar: zoom + optional edit & unbound places
  const topRight = doc.createElement('div');
  topRight.className = 'wm-top-right';
  topBar.appendChild(topRight);

  const zoomGroup = doc.createElement('div');
  zoomGroup.className = 'wm-pill-group wm-zoom-bar';
  const zoomInBtn = doc.createElement('button');
  zoomInBtn.type = 'button';
  zoomInBtn.className = 'wm-btn wm-btn-icon';
  zoomInBtn.textContent = '+';
  zoomInBtn.title = t('放大', 'Zoom In');
  const zoomOutBtn = doc.createElement('button');
  zoomOutBtn.type = 'button';
  zoomOutBtn.className = 'wm-btn wm-btn-icon';
  zoomOutBtn.textContent = '−';
  zoomOutBtn.title = t('缩小', 'Zoom Out');
  const zoomReadoutBtn = doc.createElement('button');
  zoomReadoutBtn.type = 'button';
  zoomReadoutBtn.className = 'wm-btn wm-zoom-readout';
  zoomReadoutBtn.title = t('点击恢复全景视野', 'Click to fit map');
  const zoomFitBtn = doc.createElement('button');
  zoomFitBtn.type = 'button';
  zoomFitBtn.className = 'wm-btn';
  zoomFitBtn.textContent = t('全景', 'Fit');
  zoomGroup.appendChild(zoomOutBtn);
  zoomGroup.appendChild(zoomReadoutBtn);
  zoomGroup.appendChild(zoomInBtn);
  zoomGroup.appendChild(zoomFitBtn);
  topRight.appendChild(zoomGroup);

  let editBtn: HTMLButtonElement | null = null;
  let unboundBtn: HTMLButtonElement | null = null;
  let unboundBadge: HTMLSpanElement | null = null;
  if (canEdit) {
    const toolsGroup = doc.createElement('div');
    toolsGroup.className = 'wm-pill-group';

    editBtn = doc.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'wm-btn wm-edit-btn';
    editBtn.textContent = t('编辑提案', 'Propose');
    toolsGroup.appendChild(editBtn);

    unboundBtn = doc.createElement('button');
    unboundBtn.type = 'button';
    unboundBtn.className = 'wm-btn wm-unbound-btn';
    const unboundLabel = doc.createElement('span');
    unboundLabel.textContent = t('待落点', 'Unbound');
    unboundBadge = doc.createElement('span');
    unboundBadge.className = 'wm-badge';
    unboundBadge.textContent = '0';
    unboundBadge.hidden = true;
    unboundBtn.appendChild(unboundLabel);
    unboundBtn.appendChild(unboundBadge);
    toolsGroup.appendChild(unboundBtn);

    topRight.appendChild(toolsGroup);
  }

  // Layers popover panel
  const layersPanel = doc.createElement('div');
  layersPanel.className = 'wm-panel wm-panel-left wm-layers-panel';
  layersPanel.hidden = true;
  chrome.appendChild(layersPanel);

  // Inline Edit Panel (shown when !readonly && onProposeDelta)
  const editPanel = doc.createElement('div');
  editPanel.className = 'wm-panel wm-edit-panel';
  editPanel.hidden = true;
  chrome.appendChild(editPanel);

  // Unbound Places Drawer
  const unboundPanel = doc.createElement('div');
  unboundPanel.className = 'wm-panel wm-unbound-panel';
  unboundPanel.hidden = true;
  chrome.appendChild(unboundPanel);

  // Active placement / edit mode banner
  const modeBanner = doc.createElement('div');
  modeBanner.className = 'wm-mode-banner';
  modeBanner.hidden = true;
  const modeBannerText = doc.createElement('span');
  const modeBannerCancel = doc.createElement('button');
  modeBannerCancel.type = 'button';
  modeBannerCancel.className = 'wm-btn wm-btn-secondary';
  modeBannerCancel.textContent = t('取消', 'Cancel');
  modeBanner.appendChild(modeBannerText);
  modeBanner.appendChild(modeBannerCancel);
  chrome.appendChild(modeBanner);

  // Bottom compact timeline scrubber
  const timelineBar = doc.createElement('div');
  timelineBar.className = 'wm-timeline';
  const timelineMeta = doc.createElement('div');
  timelineMeta.className = 'wm-timeline-meta';
  const timelineClockEl = doc.createElement('span');
  timelineClockEl.className = 'wm-timeline-clock';
  const timelineTickEl = doc.createElement('span');
  timelineTickEl.className = 'wm-timeline-tick';
  timelineMeta.appendChild(timelineClockEl);
  timelineMeta.appendChild(timelineTickEl);

  const timelineSlider = doc.createElement('input');
  timelineSlider.type = 'range';
  timelineSlider.className = 'wm-range';
  timelineSlider.setAttribute('aria-label', t('时间轴刻度', 'Timeline tick'));
  timelineBar.appendChild(timelineMeta);
  timelineBar.appendChild(timelineSlider);
  chrome.appendChild(timelineBar);

  // Bottom-right compact collapsible legend capsule (default collapsed for clean canvas)
  const legendWrap = doc.createElement('div');
  legendWrap.className = 'wm-legend-wrap';
  const legendCard = doc.createElement('div');
  legendCard.className = 'wm-legend-card';
  legendCard.hidden = true;
  const legendToggleBtn = doc.createElement('button');
  legendToggleBtn.type = 'button';
  legendToggleBtn.className = 'wm-btn wm-legend-toggle';
  legendToggleBtn.textContent = t('图例', 'Legend');
  const legendToggleGroup = doc.createElement('div');
  legendToggleGroup.className = 'wm-pill-group';
  legendToggleGroup.appendChild(legendToggleBtn);
  legendWrap.appendChild(legendCard);
  legendWrap.appendChild(legendToggleGroup);
  chrome.appendChild(legendWrap);

  // Spoiler-gated hover tooltip
  const tooltipEl = doc.createElement('div');
  tooltipEl.className = 'wm-tooltip';
  tooltipEl.hidden = true;
  chrome.appendChild(tooltipEl);

  // Inline toast (replaces alert/confirm)
  const toastEl = doc.createElement('div');
  toastEl.className = 'wm-toast';
  toastEl.hidden = true;
  chrome.appendChild(toastEl);

  container.appendChild(root);

  /* ------------------------------------------------------------------------ */
  /* Core State Evaluation & Render Scheduling                                */
  /* ------------------------------------------------------------------------ */

  const getCombinedHighlights = (): Set<string> => {
    const merged = new Set<string>(evaluated.highlightedEntityIds);
    for (let i = 0; i < explicitHighlights.length; i += 1) {
      merged.add(explicitHighlights[i]);
    }
    return merged;
  };

  const showToast = (msg: string): void => {
    toastEl.textContent = msg;
    toastEl.hidden = false;
    if (toastTimer !== null) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastTimer = null;
      toastEl.hidden = true;
    }, 2400);
  };

  const recomputeEvaluated = (): void => {
    evaluated = evaluateWorldAtTick(baseMaps, snapshot, {
      targetTick: currentTick,
      spoilers,
      activeWorldKey,
      bindings,
    });
  };

  const isCurrentMapCity = (): boolean => renderer.hasStreetLayout(evaluated.baseMap);
  const isCurrentMapInterior = (): boolean => renderer.hasInteriorPlan(evaluated.baseMap);

  const hasMeaningfulTimeline = (): boolean => {
    if (snapshot.terrainMutations.length > 0) return true;
    if (snapshot.territories.length > 0) return true;
    if (snapshot.routes.length > 0) return true;
    const origin = evaluated.baseMap?.originTick ?? 0;
    if (Math.round(currentTick) !== Math.round(origin)) return true;
    if (Math.round(snapshot.clockTick) !== Math.round(origin)) return true;
    if (
      snapshot.pins.some(
        (p) =>
          p.tickLo > origin ||
          (Number.isFinite(p.tickHi) && p.tickHi !== p.tickLo && p.tickHi < snapshot.clockTick),
      )
    ) {
      return true;
    }
    return false;
  };

  const syncZLayerChrome = (): void => {
    const cityMode = isCurrentMapCity();
    // Strictly hide `地表 | 海深` on city street-layout maps; show on all world maps (WMS & synthetic)
    zLayerGroup.hidden = cityMode;
    const isBathy = activeZLayerId === 'bathymetry';
    zSurfaceBtn.classList.toggle('wm-active', !isBathy);
    zBathyBtn.classList.toggle('wm-active', isBathy);
    zSurfaceBtn.setAttribute('aria-pressed', String(!isBathy));
    zBathyBtn.setAttribute('aria-pressed', String(isBathy));
  };

  const syncZoomReadout = (): void => {
    const bounds = evaluated.baseMap?.bounds ?? { width: 1600, height: 1000 };
    const fitScale = Math.max(
      0.01,
      fitSceneToViewport(
        bounds.width,
        bounds.height,
        Math.max(1, viewport.viewportWidth),
        Math.max(1, viewport.viewportHeight),
        20,
      ).scale,
    );
    const pct = Math.max(10, Math.round((viewport.scale / fitScale) * 100));
    const cityMode = isCurrentMapCity();
    const interiorMode = isCurrentMapInterior();
    const lodLabel = interiorMode
      ? viewport.scale >= 1.8
        ? t('细部', 'Detail')
        : viewport.scale >= 0.9
          ? t('房间', 'Rooms')
          : t('室内', 'Interior')
      : cityMode
        ? viewport.scale >= 1.6
          ? t('细部', 'Detail')
          : viewport.scale >= 0.9
            ? t('街区', 'District')
            : t('全城', 'City')
        : viewport.scale > 2.0
          ? t('细部', 'Detail')
          : viewport.scale >= 0.8
            ? t('区域', 'Region')
            : t('大陆', 'World');
    zoomReadoutBtn.textContent = `${pct}% · ${lodLabel}`;
  };

  const renderLegendCard = (): void => {
    legendCard.textContent = '';
    const cityMode = isCurrentMapCity();
    const interiorMode = isCurrentMapInterior();
    const header = doc.createElement('div');
    header.className = 'wm-legend-title';
    const title = doc.createElement('span');
    title.textContent = interiorMode
      ? t('建筑平面图例', 'Floorplan')
      : cityMode
        ? t('城市功能分区', 'Urban Zones')
        : activeZLayerId === 'bathymetry'
          ? t('海底等深色带', 'Bathymetry')
          : t('海拔地形图例', 'Elevation');
    const closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'wm-panel-close';
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', () => {
      legendPanelOpen = false;
      legendCard.hidden = true;
      legendToggleBtn.classList.remove('wm-active');
    });
    header.appendChild(title);
    header.appendChild(closeBtn);
    legendCard.appendChild(header);

    if (interiorMode) {
      const grid = doc.createElement('div');
      grid.className = 'wm-legend-grid';
      const items: Array<{ label: string; color: string }> = [
        { label: t('承重墙体', 'Wall'), color: '#3b3026' },
        { label: t('门窗开口', 'Opening'), color: '#c4832e' },
        { label: t('厅堂地面', 'Hall'), color: '#dfd3be' },
        { label: t('走廊过道', 'Corridor'), color: '#cbbda5' },
        { label: t('楼梯踏步', 'Stairs'), color: '#8c7a66' },
        { label: t('室内家具', 'Furniture'), color: '#8c4a27' },
      ];
      for (const z of items) {
        const item = doc.createElement('div');
        item.className = 'wm-legend-item';
        const sw = doc.createElement('span');
        sw.className = 'wm-legend-swatch';
        sw.style.backgroundColor = z.color;
        const lbl = doc.createElement('span');
        lbl.textContent = z.label;
        item.appendChild(sw);
        item.appendChild(lbl);
        grid.appendChild(item);
      }
      legendCard.appendChild(grid);
    } else if (cityMode) {
      const grid = doc.createElement('div');
      grid.className = 'wm-legend-grid';
      const zones: Array<{ label: string; color: string }> = [
        { label: t('皇室公共', 'Imperial'), color: '#b85d43' },
        { label: t('贵族园邸', 'Noble'), color: '#c98a5b' },
        { label: t('商业中心', 'Market'), color: '#d4a359' },
        { label: t('中产住宅', 'Residential'), color: '#b9a58c' },
        { label: t('工坊港务', 'Harbor'), color: '#7f8e8a' },
        { label: t('平民旧坊', 'Old Ward'), color: '#9a8b7a' },
      ];
      for (const z of zones) {
        const item = doc.createElement('div');
        item.className = 'wm-legend-item';
        const sw = doc.createElement('span');
        sw.className = 'wm-legend-swatch';
        sw.style.backgroundColor = z.color;
        const lbl = doc.createElement('span');
        lbl.textContent = z.label;
        item.appendChild(sw);
        item.appendChild(lbl);
        grid.appendChild(item);
      }
      legendCard.appendChild(grid);
    } else {
      const band = doc.createElement('div');
      band.className = 'wm-legend-band';
      const resolved = resolveRuntimeThemeTokens(themeMode, stylePreset, evaluated.baseMap);
      band.style.background =
        activeZLayerId === 'bathymetry'
          ? 'linear-gradient(90deg, #06131e 0%, #0a1e2d 30%, #0e293b 55%, #1d6fa3 80%, #7dd3fc 100%)'
          : resolved.isDark
            ? 'linear-gradient(90deg, #0a1e2d 0%, #18222b 28%, #212d38 50%, #2c3946 72%, #3e4c5b 100%)'
            : resolved.id === 'modern-atlas'
              ? 'linear-gradient(90deg, #72b2d8 0%, #d8eefa 26%, #dce8d5 46%, #ece5c4 66%, #dfc39d 84%, #c99e7a 100%)'
              : 'linear-gradient(90deg, #9eb2b0 0%, #d4dfda 26%, #e7dfc6 48%, #d7c9a5 68%, #c2aa82 86%, #a98c66 100%)';
      legendCard.appendChild(band);

      const scale = doc.createElement('div');
      scale.className = 'wm-legend-scale';
      const marks =
        activeZLayerId === 'bathymetry'
          ? ['-4000m', '-1200m', '-200m', '0m']
          : ['-3000m', '0m', '600m', '3500m+'];
      for (const m of marks) {
        const s = doc.createElement('span');
        s.textContent = m;
        scale.appendChild(s);
      }
      legendCard.appendChild(scale);

      const grid = doc.createElement('div');
      grid.className = 'wm-legend-grid';
      const keys: Array<{ label: string; color: string }> = [
        { label: t('王室/势力', 'Realms'), color: '#2d6ea3' },
        { label: t('边疆守望', 'Border'), color: '#b55442' },
        { label: t('河流湖泊', 'Water'), color: resolved.isDark ? '#228be6' : '#4a94c4' },
        { label: t('山脉丘陵', 'Highland'), color: resolved.isDark ? '#64748b' : '#8d7354' },
      ];
      for (const k of keys) {
        const item = doc.createElement('div');
        item.className = 'wm-legend-item';
        const sw = doc.createElement('span');
        sw.className = 'wm-legend-swatch';
        sw.style.backgroundColor = k.color;
        const lbl = doc.createElement('span');
        lbl.textContent = k.label;
        item.appendChild(sw);
        item.appendChild(lbl);
        grid.appendChild(item);
      }
      legendCard.appendChild(grid);
    }
  };

  const syncTimelineChrome = (): void => {
    const showTimeline = hasMeaningfulTimeline();
    timelineBar.hidden = !showTimeline;
    setCssVar(root, '--wm-legend-bottom', showTimeline ? '64px' : '12px');

    const range = computeTimelineRange(baseMaps, snapshot, currentTick, spoilers);
    const roundedTick = Math.round(currentTick);
    timelineSlider.min = String(range.min);
    timelineSlider.max = String(range.max);
    timelineSlider.step = '1';
    timelineSlider.value = String(roundedTick);

    let clockText: string;
    if (typeof options.formatTickLabel === 'function') {
      clockText = options.formatTickLabel(roundedTick);
    } else if (
      evaluated.clockLabel &&
      evaluated.clockLabel.trim().length > 0 &&
      Math.round(evaluated.clockTick) === roundedTick
    ) {
      clockText = evaluated.clockLabel.trim();
    } else {
      clockText = `Tick ${roundedTick}`;
    }
    timelineClockEl.textContent = clockText;
    timelineTickEl.textContent = `tick ${roundedTick}`;
    syncZLayerChrome();
  };

  const getSafeUnboundPlaces = (): UnboundPlaceItem[] => {
    const byId = new Map<string, UnboundPlaceItem>();
    const activeWk = evaluated.activeWorldKey;

    // 1. Evaluated unbound places are already strictly spoiler-gated
    for (let i = 0; i < evaluated.unboundPlaces.length; i += 1) {
      const item = evaluated.unboundPlaces[i];
      byId.set(item.placeId, item);
    }

    // 2. Host-supplied unbound places, cross-checked against spoiler wall and existing bindings
    const rawPinById = new Map<string, MapActivityPin>();
    for (let i = 0; i < snapshot.pins.length; i += 1) {
      rawPinById.set(snapshot.pins[i].pinId, snapshot.pins[i]);
    }
    const basePlaceIds = new Set<string>(
      (evaluated.baseMap?.places ?? []).map((p) => p.placeId),
    );

    for (let i = 0; i < externalUnboundPlaces.length; i += 1) {
      const item = externalUnboundPlaces[i];
      const itemWk = item.worldKey ? normalizeWorldKey(item.worldKey) : activeWk;
      if (itemWk !== activeWk) continue;
      if (basePlaceIds.has(item.placeId)) continue;
      const existingBinding = bindings?.placeBindings[item.placeId];
      if (
        existingBinding &&
        (existingBinding.worldKey === undefined || existingBinding.worldKey === activeWk)
      ) {
        continue;
      }
      // BRG-10: Defense-in-depth blind-play check even if sourcePinId is omitted
      if (!spoilers) {
        if (item.sourcePinId) {
          const rawPin = rawPinById.get(item.sourcePinId);
          if (rawPin && !isItemVisibleAtTick(rawPin, currentTick, false)) {
            continue;
          }
        }
        const matchingPins = snapshot.pins.filter((p) => p.placeId === item.placeId);
        if (
          matchingPins.length > 0 &&
          !matchingPins.some((p) => isItemVisibleAtTick(p, currentTick, false))
        ) {
          continue;
        }
      }
      if (!byId.has(item.placeId)) {
        byId.set(item.placeId, item);
      }
    }

    return Array.from(byId.values());
  };

  const renderWorldSwitcher = (): void => {
    worldBar.textContent = '';
    if (baseMaps.length <= 1) {
      worldBar.hidden = true;
      return;
    }
    worldBar.hidden = false;
    for (let i = 0; i < baseMaps.length; i += 1) {
      const bm = baseMaps[i];
      const wk = normalizeWorldKey(bm.worldKey);
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = wk === activeWorldKey ? 'wm-btn wm-active' : 'wm-btn';
      btn.textContent = bm.title || wk;
      btn.addEventListener('click', () => {
        setActiveWorldInternal(wk);
      });
      worldBar.appendChild(btn);
    }
  };

  const renderLayersPanel = (): void => {
    layersPanel.textContent = '';
    const header = doc.createElement('div');
    header.className = 'wm-panel-header';
    const title = doc.createElement('h4');
    title.className = 'wm-panel-title';
    title.textContent = t('图层显示', 'Layers');
    const closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'wm-panel-close';
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', () => {
      layersPanelOpen = false;
      layersPanel.hidden = true;
      layersBtn.classList.remove('wm-active');
    });
    header.appendChild(title);
    header.appendChild(closeBtn);
    layersPanel.appendChild(header);

    const list = doc.createElement('div');
    list.className = 'wm-check-list';
    const cityMode = isCurrentMapCity();
    const keys: Array<keyof WorldMapLayerMask> = cityMode
      ? ['terrain', 'pins', 'labels', 'grid', 'decorations']
      : (Object.keys(LAYER_LABELS) as Array<keyof WorldMapLayerMask>);
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      const label = doc.createElement('label');
      label.className = 'wm-check-item';
      const cb = doc.createElement('input');
      cb.type = 'checkbox';
      cb.checked = layerVisibility[k];
      cb.addEventListener('change', () => {
        layerVisibility = { ...layerVisibility, [k]: cb.checked };
        renderFrameNow();
      });
      const span = doc.createElement('span');
      span.textContent =
        isCurrentMapInterior() && k === 'terrain'
          ? t('建筑结构', 'Structure')
          : cityMode && k === 'terrain'
            ? t('街区与建筑', 'Buildings & Streets')
            : LAYER_LABELS[k][locale];
      label.appendChild(cb);
      label.appendChild(span);
      list.appendChild(label);
    }
    if (!cityMode) {
      const terrainExtras: Array<{
        key: 'contours' | 'hypsometric' | 'reliefStamps';
        label: string;
      }> = [
        { key: 'contours', label: t('等高线', 'Contours') },
        { key: 'hypsometric', label: t('分层设色', 'Hypsometric') },
        { key: 'reliefStamps', label: t('山脉浮雕', 'Relief') },
      ];
      for (const extra of terrainExtras) {
        const label = doc.createElement('label');
        label.className = 'wm-check-item';
        const cb = doc.createElement('input');
        cb.type = 'checkbox';
        cb.checked = staticLayerOverrides[extra.key];
        cb.addEventListener('change', () => {
          staticLayerOverrides = { ...staticLayerOverrides, [extra.key]: cb.checked };
          renderFrameNow();
        });
        const span = doc.createElement('span');
        span.textContent = extra.label;
        label.appendChild(cb);
        label.appendChild(span);
        list.appendChild(label);
      }
    }
    layersPanel.appendChild(list);
  };

  // Inline Editor State Inputs
  let editTerrainOp: TerrainMutationOp = 'crater';
  let editTerrainRadius = 64;
  let editTerrainLabel = t('天外陨击坑', 'Impact Crater');
  let editTerritoryOrgId: string = '__unclaimed__';
  let territoryOrgInitialized = false;
  let editTerritoryKind: TerritoryControlKind = 'occupied';
  let editRouteKind: BridgeRouteKind = 'railway';
  let editRouteStatus: BridgeRouteStatus = 'building';
  let editRouteProgress = 0.6;
  let editRouteName = t('新建干线', 'New Line');

  const syncStyleAttribute = (): void => {
    const resolvedTheme = resolveRuntimeThemeTokens(themeMode, stylePreset, evaluated.baseMap);
    root.setAttribute('data-wm-style', resolvedTheme.id);
  };

  const syncChromeLayoutOffsets = (): void => {
    const topBarHeight =
      (topBar as unknown as { offsetHeight?: number }).offsetHeight ||
      (viewport.viewportWidth <= 480 ? 74 : 40);
    const bannerTop = topBarHeight + 14;
    setCssVar(root, '--wm-banner-top', `${Math.round(bannerTop)}px`);

    const bannerHeight = !modeBanner.hidden
      ? ((modeBanner as unknown as { offsetHeight?: number }).offsetHeight || 36) + 8
      : 0;
    const panelTop = bannerTop + bannerHeight;
    setCssVar(root, '--wm-panel-top', `${Math.round(panelTop)}px`);
  };

  const syncModeBanner = (): void => {
    if (pendingBindPlace) {
      const label = pendingBindPlace.title || pendingBindPlace.placeId;
      modeBannerText.textContent = t(
        `点击地图任意位置为「${label}」落点绑定`,
        `Click map to bind "${label}"`,
      );
      modeBanner.hidden = false;
      canvas.classList.add('wm-crosshair');
      syncChromeLayoutOffsets();
      return;
    }

    if (canEdit && editPanelOpen) {
      if (activeEditTab === 'terrain') {
        modeBannerText.textContent = t(
          `地形提案模式：点击地图放置「${TERRAIN_OP_NAMES[editTerrainOp].zh}」`,
          `Terrain Proposal: Click map to place ${TERRAIN_OP_NAMES[editTerrainOp].en}`,
        );
      } else if (activeEditTab === 'territory') {
        modeBannerText.textContent = t(
          '领土划界模式：点击任意地块生成归属变更提案',
          'Territory Proposal: Click any region to change control',
        );
      } else {
        modeBannerText.textContent = t(
          `线路模式：点击地图添加途经点（已选 ${draftRoutePoints.length} 点），或点击已有线路改状态`,
          `Route Proposal: Click map for waypoints (${draftRoutePoints.length}) or click existing route`,
        );
      }
      modeBanner.hidden = false;
      canvas.classList.add('wm-crosshair');
      syncChromeLayoutOffsets();
      return;
    }

    modeBanner.hidden = true;
    canvas.classList.remove('wm-crosshair');
    syncChromeLayoutOffsets();
  };

  const renderUnboundPanel = (): void => {
    const items = getSafeUnboundPlaces();
    if (unboundBadge) {
      unboundBadge.textContent = String(items.length);
      unboundBadge.hidden = items.length === 0;
    }
    if (!canEdit) return;

    unboundPanel.textContent = '';
    const header = doc.createElement('div');
    header.className = 'wm-panel-header';
    const title = doc.createElement('h4');
    title.className = 'wm-panel-title';
    title.textContent = t(`待落点列表 (${items.length})`, `Unbound Places (${items.length})`);
    const closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'wm-panel-close';
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', () => {
      unboundPanelOpen = false;
      unboundPanel.hidden = true;
      unboundBtn?.classList.remove('wm-active');
    });
    header.appendChild(title);
    header.appendChild(closeBtn);
    unboundPanel.appendChild(header);

    if (items.length === 0) {
      const empty = doc.createElement('div');
      empty.className = 'wm-empty';
      empty.textContent = t('当前时刻没有待落点地点。', 'No unbound places at current tick.');
      unboundPanel.appendChild(empty);
      return;
    }

    const hint = doc.createElement('p');
    hint.className = 'wm-hint';
    hint.textContent = t(
      '选中一个待落点地点，然后点击地图任意位置即可发起坐标绑定提案（不篡改静态底图）。',
      'Select an unbound place, then click anywhere on the map to propose a coordinate binding.',
    );
    unboundPanel.appendChild(hint);

    const list = doc.createElement('div');
    list.className = 'wm-unbound-list';
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      const row = doc.createElement('button');
      row.type = 'button';
      row.className =
        pendingBindPlace?.placeId === item.placeId
          ? 'wm-unbound-item wm-active'
          : 'wm-unbound-item';
      const left = doc.createElement('div');
      left.style.minWidth = '0';
      const nameEl = doc.createElement('span');
      nameEl.className = 'wm-unbound-name';
      nameEl.textContent = item.title || item.placeId;
      const idEl = doc.createElement('span');
      idEl.className = 'wm-unbound-id';
      idEl.textContent = item.placeId;
      left.appendChild(nameEl);
      left.appendChild(idEl);

      const actionTag = doc.createElement('span');
      actionTag.className = 'wm-btn';
      actionTag.textContent =
        pendingBindPlace?.placeId === item.placeId ? t('落点中', 'Placing') : t('去落点', 'Pin');
      row.appendChild(left);
      row.appendChild(actionTag);

      row.addEventListener('click', () => {
        pendingBindPlace = pendingBindPlace?.placeId === item.placeId ? null : item;
        syncModeBanner();
        renderUnboundPanel();
      });
      list.appendChild(row);
    }
    unboundPanel.appendChild(list);
  };

  const emitProposal = (proposal: MapEditorProposal, toastMsg: string): void => {
    callbacks.onProposeDelta?.(proposal);
    showToast(toastMsg);
  };

  const renderEditPanel = (): void => {
    if (!canEdit) return;
    editPanel.textContent = '';

    const header = doc.createElement('div');
    header.className = 'wm-panel-header';
    const title = doc.createElement('h4');
    title.className = 'wm-panel-title';
    title.textContent = t('时空变更提案（不改静态底图）', 'Propose Temporal Delta');
    const closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'wm-panel-close';
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', () => {
      editPanelOpen = false;
      draftRoutePoints = [];
      editPanel.hidden = true;
      editBtn?.classList.remove('wm-active');
      syncModeBanner();
      renderFrameNow();
    });
    header.appendChild(title);
    header.appendChild(closeBtn);
    editPanel.appendChild(header);

    const tabs = doc.createElement('div');
    tabs.className = 'wm-tabs';
    const tabDefs: Array<{ id: EditTab; label: string }> = [
      { id: 'terrain', label: t('地形剧变', 'Terrain') },
      { id: 'territory', label: t('领土划界', 'Territory') },
      { id: 'route', label: t('铁路设施', 'Route') },
    ];
    for (const def of tabDefs) {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = activeEditTab === def.id ? 'wm-tab wm-active' : 'wm-tab';
      btn.textContent = def.label;
      btn.addEventListener('click', () => {
        activeEditTab = def.id;
        draftRoutePoints = [];
        renderEditPanel();
        syncModeBanner();
        renderFrameNow();
      });
      tabs.appendChild(btn);
    }
    editPanel.appendChild(tabs);

    if (activeEditTab === 'terrain') {
      const opField = doc.createElement('div');
      opField.className = 'wm-field';
      const opLabel = doc.createElement('label');
      opLabel.className = 'wm-field-label';
      opLabel.textContent = t('剧变类型', 'Mutation Op');
      const opSelect = doc.createElement('select');
      opSelect.className = 'wm-select';
      for (const op of ALL_TERRAIN_MUTATION_OPS) {
        const opt = doc.createElement('option');
        opt.value = op;
        opt.textContent = TERRAIN_OP_NAMES[op][locale];
        if (op === editTerrainOp) opt.selected = true;
        opSelect.appendChild(opt);
      }
      opSelect.addEventListener('change', () => {
        editTerrainOp = opSelect.value as TerrainMutationOp;
        syncModeBanner();
      });
      opField.appendChild(opLabel);
      opField.appendChild(opSelect);
      editPanel.appendChild(opField);

      const radField = doc.createElement('div');
      radField.className = 'wm-field';
      const radLabel = doc.createElement('label');
      radLabel.className = 'wm-field-label';
      const radText = doc.createElement('span');
      radText.textContent = t('影响半径', 'Radius');
      const radVal = doc.createElement('span');
      radVal.textContent = String(editTerrainRadius);
      radLabel.appendChild(radText);
      radLabel.appendChild(radVal);
      const radInput = doc.createElement('input');
      radInput.type = 'range';
      radInput.className = 'wm-range';
      radInput.min = '24';
      radInput.max = '180';
      radInput.value = String(editTerrainRadius);
      radInput.addEventListener('input', () => {
        editTerrainRadius = Number(radInput.value);
        radVal.textContent = String(editTerrainRadius);
      });
      radField.appendChild(radLabel);
      radField.appendChild(radInput);
      editPanel.appendChild(radField);

      const nameField = doc.createElement('div');
      nameField.className = 'wm-field';
      const nameLabel = doc.createElement('label');
      nameLabel.className = 'wm-field-label';
      nameLabel.textContent = t('事件名称', 'Label');
      const nameInput = doc.createElement('input');
      nameInput.type = 'text';
      nameInput.className = 'wm-input';
      nameInput.value = editTerrainLabel;
      nameInput.addEventListener('input', () => {
        editTerrainLabel = nameInput.value;
      });
      nameField.appendChild(nameLabel);
      nameField.appendChild(nameInput);
      editPanel.appendChild(nameField);

      const hint = doc.createElement('p');
      hint.className = 'wm-hint';
      hint.textContent = t(
        '点击地图任意位置，即在当前 tick 抛出地形剧变提案。',
        'Click anywhere on the map to emit a terrain mutation proposal at current tick.',
      );
      editPanel.appendChild(hint);
    } else if (activeEditTab === 'territory') {
      const orgField = doc.createElement('div');
      orgField.className = 'wm-field';
      const orgLabel = doc.createElement('label');
      orgLabel.className = 'wm-field-label';
      orgLabel.textContent = t('目标势力', 'Faction');
      const orgSelect = doc.createElement('select');
      orgSelect.className = 'wm-select';

      const unclaimedOpt = doc.createElement('option');
      unclaimedOpt.value = '__unclaimed__';
      unclaimedOpt.textContent = t('无主荒地 (null)', 'Unclaimed (null)');
      orgSelect.appendChild(unclaimedOpt);

      if (
        !territoryOrgInitialized &&
        editTerritoryOrgId === '__unclaimed__' &&
        evaluated.factions.length > 0
      ) {
        editTerritoryOrgId = evaluated.factions[0].orgId;
        territoryOrgInitialized = true;
      }

      for (let i = 0; i < evaluated.factions.length; i += 1) {
        const f = evaluated.factions[i];
        const opt = doc.createElement('option');
        opt.value = f.orgId;
        opt.textContent = f.dissolved ? `${f.name} (${t('已覆灭', 'dissolved')})` : f.name;
        if (f.orgId === editTerritoryOrgId) opt.selected = true;
        orgSelect.appendChild(opt);
      }
      orgSelect.value = editTerritoryOrgId;
      orgSelect.addEventListener('change', () => {
        editTerritoryOrgId = orgSelect.value;
      });
      orgField.appendChild(orgLabel);
      orgField.appendChild(orgSelect);
      editPanel.appendChild(orgField);

      const kindField = doc.createElement('div');
      kindField.className = 'wm-field';
      const kindLabel = doc.createElement('label');
      kindLabel.className = 'wm-field-label';
      kindLabel.textContent = t('控制态', 'Control Kind');
      const kindSelect = doc.createElement('select');
      kindSelect.className = 'wm-select';
      for (const ck of ALL_TERRITORY_CONTROL_KINDS) {
        const opt = doc.createElement('option');
        opt.value = ck;
        opt.textContent = CONTROL_KIND_NAMES[ck][locale];
        if (ck === editTerritoryKind) opt.selected = true;
        kindSelect.appendChild(opt);
      }
      kindSelect.addEventListener('change', () => {
        editTerritoryKind = kindSelect.value as TerritoryControlKind;
      });
      kindField.appendChild(kindLabel);
      kindField.appendChild(kindSelect);
      editPanel.appendChild(kindField);

      const hint = doc.createElement('p');
      hint.className = 'wm-hint';
      hint.textContent = t(
        '点击地图任意地块，将向宿主发出领土归属变更提案。',
        'Click any region on the map to propose a territory control change.',
      );
      editPanel.appendChild(hint);
    } else {
      const kindField = doc.createElement('div');
      kindField.className = 'wm-field';
      const kindLabel = doc.createElement('label');
      kindLabel.className = 'wm-field-label';
      kindLabel.textContent = t('线路类型', 'Route Kind');
      const kindSelect = doc.createElement('select');
      kindSelect.className = 'wm-select';
      for (const rk of ALL_BRIDGE_ROUTE_KINDS) {
        const opt = doc.createElement('option');
        opt.value = rk;
        opt.textContent = ROUTE_KIND_NAMES[rk][locale];
        if (rk === editRouteKind) opt.selected = true;
        kindSelect.appendChild(opt);
      }
      kindSelect.addEventListener('change', () => {
        editRouteKind = kindSelect.value as BridgeRouteKind;
      });
      kindField.appendChild(kindLabel);
      kindField.appendChild(kindSelect);
      editPanel.appendChild(kindField);

      const statusField = doc.createElement('div');
      statusField.className = 'wm-field';
      const statusLabel = doc.createElement('label');
      statusLabel.className = 'wm-field-label';
      statusLabel.textContent = t('线路状态', 'Status');
      const statusSelect = doc.createElement('select');
      statusSelect.className = 'wm-select';
      for (const rs of ALL_BRIDGE_ROUTE_STATUSES) {
        const opt = doc.createElement('option');
        opt.value = rs;
        opt.textContent = ROUTE_STATUS_NAMES[rs][locale];
        if (rs === editRouteStatus) opt.selected = true;
        statusSelect.appendChild(opt);
      }
      statusSelect.addEventListener('change', () => {
        editRouteStatus = statusSelect.value as BridgeRouteStatus;
      });
      statusField.appendChild(statusLabel);
      statusField.appendChild(statusSelect);
      editPanel.appendChild(statusField);

      const progField = doc.createElement('div');
      progField.className = 'wm-field';
      const progLabel = doc.createElement('label');
      progLabel.className = 'wm-field-label';
      const progText = doc.createElement('span');
      progText.textContent = t('完工进度', 'Progress');
      const progVal = doc.createElement('span');
      progVal.textContent = `${Math.round(editRouteProgress * 100)}%`;
      progLabel.appendChild(progText);
      progLabel.appendChild(progVal);
      const progInput = doc.createElement('input');
      progInput.type = 'range';
      progInput.className = 'wm-range';
      progInput.min = '0';
      progInput.max = '100';
      progInput.value = String(Math.round(editRouteProgress * 100));
      progInput.addEventListener('input', () => {
        editRouteProgress = Number(progInput.value) / 100;
        progVal.textContent = `${Math.round(editRouteProgress * 100)}%`;
      });
      progField.appendChild(progLabel);
      progField.appendChild(progInput);
      editPanel.appendChild(progField);

      const nameField = doc.createElement('div');
      nameField.className = 'wm-field';
      const nameLabel = doc.createElement('label');
      nameLabel.className = 'wm-field-label';
      nameLabel.textContent = t('线路名称', 'Route Name');
      const nameInput = doc.createElement('input');
      nameInput.type = 'text';
      nameInput.className = 'wm-input';
      nameInput.value = editRouteName;
      nameInput.addEventListener('input', () => {
        editRouteName = nameInput.value;
      });
      nameField.appendChild(nameLabel);
      nameField.appendChild(nameInput);
      editPanel.appendChild(nameField);

      const actionRow = doc.createElement('div');
      actionRow.className = 'wm-action-row';
      const submitBtn = doc.createElement('button');
      submitBtn.type = 'button';
      submitBtn.className = 'wm-btn wm-btn-primary';
      submitBtn.textContent = t(
        `提交线路 (${draftRoutePoints.length} 点)`,
        `Submit Route (${draftRoutePoints.length} pts)`,
      );
      submitBtn.addEventListener('click', () => {
        if (draftRoutePoints.length < 2) {
          showToast(t('请先在地图上点击至少 2 个途经点。', 'Click at least 2 waypoints first.'));
          return;
        }
        editProposalSeq += 1;
        const proposal: RouteChangeProposal = {
          kind: 'route_change',
          tick: Math.round(currentTick),
          worldKey: activeWorldKey,
          route: {
            routeId: `route::proposed_${Date.now().toString(36)}_${editProposalSeq}`,
            kind: editRouteKind,
            name: editRouteName.trim() || ROUTE_KIND_NAMES[editRouteKind][locale],
            waypoints: draftRoutePoints.map((pt) => ({
              coord: [Math.round(pt[0]), Math.round(pt[1])],
              worldKey: activeWorldKey,
            })),
            status: editRouteStatus,
            progress: editRouteStatus === 'building' ? editRouteProgress : undefined,
            worldKey: activeWorldKey,
          },
          reason: t('地图内联编辑器修筑/调整线路提案', 'Inline route editor proposal'),
        };
        draftRoutePoints = [];
        emitProposal(proposal, t('已向宿主发送线路变更提案', 'Route change proposal sent'));
        renderEditPanel();
        syncModeBanner();
        renderFrameNow();
      });

      const clearBtn = doc.createElement('button');
      clearBtn.type = 'button';
      clearBtn.className = 'wm-btn wm-btn-secondary';
      clearBtn.textContent = t('清空点', 'Clear');
      clearBtn.addEventListener('click', () => {
        draftRoutePoints = [];
        renderEditPanel();
        syncModeBanner();
        renderFrameNow();
      });

      actionRow.appendChild(submitBtn);
      actionRow.appendChild(clearBtn);
      editPanel.appendChild(actionRow);
    }
  };

  /* ------------------------------------------------------------------------ */
  /* Tooltip & Touch Info Card (Strictly Operates on Spoiler-Filtered Hit)    */
  /* ------------------------------------------------------------------------ */

  const updateTooltip = (): void => {
    const isCard = pinnedCardHit !== null;
    const activeHit = pinnedCardHit ?? hoveredHit;
    const activePos = pinnedCardClientPos ?? hoverClientPos;

    if (!activeHit || !activePos) {
      tooltipEl.hidden = true;
      tooltipEl.classList.remove('wm-tooltip-card');
      renderedTooltipSignature = '';
      return;
    }

    const signature = `${isCard ? 'card' : 'hover'}|${getHitIdentityKey(activeHit)}|${Math.round(currentTick)}|${spoilers ? 1 : 0}`;
    if (signature !== renderedTooltipSignature) {
      renderedTooltipSignature = signature;
      tooltipEl.textContent = '';

      const headerRow = doc.createElement('div');
      headerRow.className = 'wm-tooltip-header';

      const titleEl = doc.createElement('div');
      titleEl.className = 'wm-tooltip-title';
      const subEl = doc.createElement('div');
      subEl.className = 'wm-tooltip-sub';

      if (activeHit.kind === 'pin') {
        const pin = activeHit.pin;
        titleEl.textContent = `${PIN_KIND_NAMES[pin.kind][locale]} · ${pin.title}`;
        const details: string[] = [];
        if (pin.summary) details.push(pin.summary);
        if (pin.erosionStatus) details.push(`${t('侵蚀态', 'Erosion')}: ${pin.erosionStatus}`);
        details.push(`tick ${pin.tickLo}–${pin.tickHi}`);
        subEl.textContent = details.join(' · ');
      } else if (activeHit.kind === 'place') {
        const p = activeHit.place;
        titleEl.textContent = p.name;
        const regName = p.regionId
          ? evaluated.baseMap?.regions.find((r) => r.regionId === p.regionId)?.name
          : undefined;
        const terr = p.regionId ? evaluated.territoryByRegionId[p.regionId] : undefined;
        const parts: string[] = [];
        if (regName) parts.push(regName);
        if (terr?.factionName) {
          parts.push(`${terr.factionName} (${CONTROL_KIND_NAMES[terr.controlKind][locale]})`);
        }
        if (p.fromBinding) parts.push(t('已绑定坐标', 'Bound'));
        subEl.textContent = parts.join(' · ') || p.placeId;
      } else if (activeHit.kind === 'route') {
        const r = activeHit.route;
        titleEl.textContent = `${ROUTE_KIND_NAMES[r.kind][locale]} · ${r.name}`;
        const statusText =
          r.status === 'building'
            ? `${ROUTE_STATUS_NAMES[r.status][locale]} ${Math.round(r.progress * 100)}%`
            : ROUTE_STATUS_NAMES[r.status][locale];
        const parts = [statusText];
        if (r.controllerName) parts.push(r.controllerName);
        if (r.isCrossWorld) parts.push(t('跨世界通道', 'Cross-World'));
        subEl.textContent = parts.join(' · ');
      } else {
        titleEl.textContent = activeHit.regionName;
        const terr = activeHit.territory;
        if (terr && terr.orgId !== null) {
          const fac = terr.factionName ?? terr.orgId;
          const dissolvedTag = terr.dissolved ? t('（已覆灭）', ' (dissolved)') : '';
          subEl.textContent = `${fac}${dissolvedTag} · ${CONTROL_KIND_NAMES[terr.controlKind][locale]}`;
        } else {
          subEl.textContent = t('无主荒地', 'Unclaimed territory');
        }
      }

      headerRow.appendChild(titleEl);
      if (isCard) {
        const closeBtn = doc.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'wm-tooltip-close';
        closeBtn.textContent = '×';
        closeBtn.setAttribute('aria-label', t('关闭信息卡', 'Close info card'));
        closeBtn.addEventListener('click', (ev) => {
          ev.stopPropagation?.();
          pinnedCardHit = null;
          pinnedCardClientPos = null;
          hoveredHit = null;
          hoverClientPos = null;
          updateTooltip();
          renderFrameNow();
        });
        headerRow.appendChild(closeBtn);
      }

      tooltipEl.appendChild(headerRow);
      tooltipEl.appendChild(subEl);
    }

    tooltipEl.classList.toggle('wm-tooltip-card', isCard);
    tooltipEl.hidden = false;

    const cardWidth = Math.min(268, Math.max(180, viewport.viewportWidth - 20));
    const maxLeft = Math.max(8, viewport.viewportWidth - cardWidth - 8);
    const maxTop = Math.max(8, viewport.viewportHeight - (isCard ? 124 : 92));
    if (isCard && viewport.viewportWidth <= 480) {
      // On narrow mobile screens, anchor card cleanly centered above the bottom timeline bar
      const x = Math.max(8, Math.round((viewport.viewportWidth - cardWidth) * 0.5));
      const y = Math.max(8, Math.round(viewport.viewportHeight - 134));
      tooltipEl.style.transform = `translate(${x}px, ${y}px)`;
    } else {
      const offset = isCard ? 10 : 14;
      const x = Math.min(maxLeft, Math.max(8, activePos[0] + offset));
      const y = Math.min(maxTop, Math.max(8, activePos[1] + offset));
      tooltipEl.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
    }
  };

  /* ------------------------------------------------------------------------ */
  /* Render Loop (On-Demand + Smooth 60 FPS During Active Animations)         */
  /* ------------------------------------------------------------------------ */

  const renderFrameNow = (nowMs = nowTimestamp()): void => {
    if (destroyed) return;
    syncZoomReadout();
    const highlights = getCombinedHighlights();
    const bottomInset = timelineBar.hidden ? 16 : 60;
    renderer.render(canvas, {
      evaluated,
      viewport,
      themeMode,
      stylePreset,
      layerVisibility,
      bindings,
      highlightedEntityIds: highlights,
      hoveredHit,
      selectedHit,
      nowMs,
      focusPulse,
      safeInsets: { bottom: bottomInset, left: 10, right: 10 },
      draftRoutePoints: editPanelOpen && activeEditTab === 'route' ? draftRoutePoints : undefined,
      activeZLayerId,
      allowRemoteBackdrop,
      staticLayerOverrides,
    });
  };

  const needsContinuousLoop = (nowMs: number): boolean => {
    if (cameraAnim !== null || tickAnim !== null) return true;
    if (focusPulse !== null && nowMs < focusPulse.expiresAtMs) return true;
    return false;
  };

  const tickLoop = (ts: number): void => {
    rafId = null;
    if (destroyed) return;

    if (tickAnim) {
      const tNorm = Math.min(1, Math.max(0, (ts - tickAnim.startedAtMs) / tickAnim.durationMs));
      const eased = 1 - Math.pow(1 - tNorm, 3);
      currentTick = tickAnim.fromTick + (tickAnim.toTick - tickAnim.fromTick) * eased;
      if (tNorm >= 1) {
        currentTick = tickAnim.toTick;
        tickAnim = null;
      }
      recomputeEvaluated();
      syncTimelineChrome();
    }

    if (cameraAnim) {
      const tNorm = Math.min(
        1,
        Math.max(0, (ts - cameraAnim.startedAtMs) / cameraAnim.durationMs),
      );
      const eased = 1 - Math.pow(1 - tNorm, 3);
      viewport = {
        viewportWidth: cameraAnim.to.viewportWidth,
        viewportHeight: cameraAnim.to.viewportHeight,
        tx: cameraAnim.from.tx + (cameraAnim.to.tx - cameraAnim.from.tx) * eased,
        ty: cameraAnim.from.ty + (cameraAnim.to.ty - cameraAnim.from.ty) * eased,
        scale: cameraAnim.from.scale + (cameraAnim.to.scale - cameraAnim.from.scale) * eased,
      };
      if (tNorm >= 1) {
        viewport = cameraAnim.to;
        cameraAnim = null;
      }
    }

    if (focusPulse && ts >= focusPulse.expiresAtMs) {
      focusPulse = null;
    }

    renderFrameNow(ts);

    if (needsContinuousLoop(ts)) {
      rafId = scheduleRaf(tickLoop);
    }
  };

  const requestAnimationTick = (): void => {
    if (destroyed || rafId !== null) return;
    rafId = scheduleRaf(tickLoop);
  };

  renderer.setOnBackdropLoaded(() => {
    if (!destroyed) {
      requestAnimationTick();
    }
  });

  /* ------------------------------------------------------------------------ */
  /* Viewport & World Switching Helpers                                       */
  /* ------------------------------------------------------------------------ */

  const measureAndResize = (): void => {
    if (destroyed) return;
    const rawW = root.clientWidth || container.clientWidth || 0;
    const rawH = root.clientHeight || container.clientHeight || 0;
    if (rawW <= 0 || rawH <= 0) {
      // Container is currently hidden (e.g. closed SillyTavern `[popover]`). Defer fit until visible.
      needsInitialFit = true;
      return;
    }
    const w = Math.max(1, Math.round(rawW));
    const h = Math.max(1, Math.round(rawH));
    const bounds = evaluated.baseMap?.bounds ?? { width: 1600, height: 1000 };

    if (needsInitialFit) {
      needsInitialFit = false;
      viewport = fitSceneToViewport(bounds.width, bounds.height, w, h, 20);
    } else {
      const prevW = viewport.viewportWidth;
      const prevH = viewport.viewportHeight;
      if (prevW > 0 && prevH > 0) {
        // Preserve centered world anchor across minor resizes, re-clamp when container shrinks drastically
        const centerWorld = screenToWorld([prevW * 0.5, prevH * 0.5], viewport);
        const fitNext = fitSceneToViewport(bounds.width, bounds.height, w, h, 20);
        const prevFit = fitSceneToViewport(bounds.width, bounds.height, prevW, prevH, 20);
        const wasNearFit = viewport.scale <= prevFit.scale * 1.15;
        const nextScale = wasNearFit ? fitNext.scale : viewport.scale;
        viewport = wasNearFit
          ? fitNext
          : clampViewportToScene(
              focusPointInViewport(centerWorld, nextScale, w, h, DEFAULT_CITY_MAX_SCALE),
              bounds.width,
              bounds.height,
            );
      } else {
        viewport = fitSceneToViewport(bounds.width, bounds.height, w, h, 20);
      }
    }
    syncChromeLayoutOffsets();
    renderFrameNow();
  };

  const fitCurrentWorld = (): void => {
    cameraAnim = null;
    const bounds = evaluated.baseMap?.bounds ?? { width: 1600, height: 1000 };
    viewport = fitSceneToViewport(
      bounds.width,
      bounds.height,
      viewport.viewportWidth,
      viewport.viewportHeight,
      20,
    );
    renderFrameNow();
  };

  const setActiveWorldInternal = (worldKey: string): void => {
    if (destroyed) return;
    const normalized = normalizeWorldKey(worldKey);
    const exists = baseMaps.some((bm) => normalizeWorldKey(bm.worldKey) === normalized);
    if (!exists || normalized === activeWorldKey) return;

    activeWorldKey = normalized;
    hoveredHit = null;
    selectedHit = null;
    pinnedCardHit = null;
    pinnedCardClientPos = null;
    draftRoutePoints = [];
    recomputeEvaluated();
    syncStyleAttribute();
    renderWorldSwitcher();
    syncChromeLayoutOffsets();
    renderUnboundPanel();
    syncTimelineChrome();
    if (legendPanelOpen) renderLegendCard();
    if (layersPanelOpen) renderLayersPanel();
    fitCurrentWorld();
    updateTooltip();
  };

  const refreshExternalUnboundPlaces = (): void => {
    if (!callbacks.onRequestUnboundPlaces) return;
    try {
      const res = callbacks.onRequestUnboundPlaces();
      if (res && typeof (res as Promise<UnboundPlaceItem[]>).then === 'function') {
        void (res as Promise<UnboundPlaceItem[]>).then((items) => {
          if (destroyed) return;
          externalUnboundPlaces = Array.isArray(items) ? [...items] : [];
          renderUnboundPanel();
        });
      } else if (Array.isArray(res)) {
        externalUnboundPlaces = [...res];
        renderUnboundPanel();
      }
    } catch {
      // Ignore host callback error safely without breaking map render
    }
  };

  /* ------------------------------------------------------------------------ */
  /* Pointer, Wheel, Pinch & Keyboard Event Handlers                          */
  /* ------------------------------------------------------------------------ */

  const activePointers = new Map<number, { x: number; y: number }>();
  let dragPointerId: number | null = null;
  let dragPointerType = 'mouse';
  let dragStartX = 0;
  let dragStartY = 0;
  let dragLastX = 0;
  let dragLastY = 0;
  let dragMoved = false;
  let lastPinchDist = 0;
  let lastPinchMid: [number, number] | null = null;

  const getLocalCanvasPoint = (clientX: number, clientY: number): [number, number] => {
    const rect =
      typeof canvas.getBoundingClientRect === 'function'
        ? canvas.getBoundingClientRect()
        : { left: 0, top: 0 };
    return [clientX - rect.left, clientY - rect.top];
  };

  const handleCanvasClick = (
    worldPt: [number, number],
    localPt: [number, number],
    pointerType = 'mouse',
  ): void => {
    // 1. Unbound place binding mode (highest priority when active)
    if (canEdit && pendingBindPlace) {
      const regionHit = renderer.hitTest(
        worldPt,
        evaluated,
        viewport.scale,
        { ...layerVisibility, pins: false, places: false, routes: false },
        bindings,
      );
      const proposal: BindPlaceProposal = {
        kind: 'bind_place',
        placeId: pendingBindPlace.placeId,
        coord: [Math.round(worldPt[0]), Math.round(worldPt[1])],
        worldKey: activeWorldKey,
        label: pendingBindPlace.title,
        kindHint: pendingBindPlace.kind,
        reason: t('用户点击地图完成待落点绑定', 'User bound unbound place on map'),
      };
      if (regionHit && regionHit.kind === 'region') {
        proposal.regionId = regionHit.regionId;
      }
      const label = pendingBindPlace.title || pendingBindPlace.placeId;
      pendingBindPlace = null;
      emitProposal(
        proposal,
        t(`已提交「${label}」落点绑定提案`, `Bind proposal sent for "${label}"`),
      );
      syncModeBanner();
      renderUnboundPanel();
      renderFrameNow();
      return;
    }

    // 2. Inline edit mode proposals
    if (canEdit && editPanelOpen) {
      if (activeEditTab === 'terrain') {
        const proposal: TerrainMutationProposal = {
          kind: 'terrain_mutation',
          tick: Math.round(currentTick),
          worldKey: activeWorldKey,
          mutation: {
            op: editTerrainOp,
            target: {
              center: [Math.round(worldPt[0]), Math.round(worldPt[1])],
              radius: editTerrainRadius,
            },
            intensity: 0.85,
            label: editTerrainLabel.trim() || TERRAIN_OP_NAMES[editTerrainOp][locale],
            worldKey: activeWorldKey,
            visibility: 'public',
            playerVisible: true,
          },
          reason: t('地图内联编辑器地形剧变提案', 'Inline terrain mutation proposal'),
        };
        emitProposal(proposal, t('已向宿主发送地形剧变提案', 'Terrain mutation proposal sent'));
        return;
      }

      if (activeEditTab === 'territory') {
        const regionHit = renderer.hitTest(
          worldPt,
          evaluated,
          viewport.scale,
          { ...layerVisibility, pins: false, places: false, routes: false },
          bindings,
        );
        if (!regionHit || regionHit.kind !== 'region') {
          showToast(t('请点击地图上的某个地块。', 'Click inside a region polygon.'));
          return;
        }
        const orgId = editTerritoryOrgId === '__unclaimed__' ? null : editTerritoryOrgId;
        const proposal: TerritoryControlProposal = {
          kind: 'territory_control',
          tick: Math.round(currentTick),
          worldKey: activeWorldKey,
          delta: {
            regionId: regionHit.regionId,
            orgId,
            controlKind: editTerritoryKind,
            worldKey: activeWorldKey,
          },
          reason: t('地图内联编辑器领土划界提案', 'Inline territory control proposal'),
        };
        emitProposal(
          proposal,
          t(`已提交「${regionHit.regionName}」领土变更提案`, `Territory proposal sent for ${regionHit.regionName}`),
        );
        return;
      }

      if (activeEditTab === 'route') {
        // If user clicks an existing route with no draft points yet, propose changing its status
        if (draftRoutePoints.length === 0) {
          const hit = renderer.hitTest(worldPt, evaluated, viewport.scale, layerVisibility, bindings);
          if (hit && hit.kind === 'route') {
            const existing = hit.route;
            const proposal: RouteChangeProposal = {
              kind: 'route_change',
              tick: Math.round(currentTick),
              worldKey: existing.worldKey,
              route: {
                routeId: existing.routeId,
                kind: existing.kind,
                name: existing.name,
                waypoints: existing.waypoints.map((wp) => {
                  const w: { placeId?: string; coord: [number, number]; worldKey?: string } = {
                    coord: [wp.coord[0], wp.coord[1]],
                    worldKey: wp.worldKey,
                  };
                  if (wp.placeId !== undefined) w.placeId = wp.placeId;
                  return w;
                }),
                status: editRouteStatus,
                progress: editRouteStatus === 'building' ? editRouteProgress : undefined,
                controllerOrgId: existing.controllerOrgId,
                worldKey: existing.worldKey,
              },
              reason: t('修改已有线路状态提案', 'Existing route status update proposal'),
            };
            emitProposal(
              proposal,
              t(`已提交「${existing.name}」状态变更提案`, `Route status proposal sent for ${existing.name}`),
            );
            return;
          }
        }
        draftRoutePoints = [...draftRoutePoints, [worldPt[0], worldPt[1]]];
        renderEditPanel();
        syncModeBanner();
        renderFrameNow();
        return;
      }
    }

    // 3. Standard interactive selection callbacks (strictly spoiler-gated!)
    const hit = renderer.hitTest(worldPt, evaluated, viewport.scale, layerVisibility, bindings);
    selectedHit = hit;

    // Touch / compact mobile tap pops a lightweight dismissible info card via `.wm-tooltip`;
    // tapping blank canvas dismisses any active card.
    const isTouchOrCompactTap =
      pointerType === 'touch' ||
      pointerType === 'pen' ||
      viewport.viewportWidth <= 640;
    if (!hit) {
      if (pinnedCardHit !== null || hoveredHit !== null) {
        pinnedCardHit = null;
        pinnedCardClientPos = null;
        hoveredHit = null;
        hoverClientPos = null;
        updateTooltip();
      }
      renderFrameNow();
      return;
    }

    if (isTouchOrCompactTap) {
      pinnedCardHit = hit;
      pinnedCardClientPos = localPt;
      updateTooltip();
    } else if (pinnedCardHit !== null) {
      pinnedCardHit = null;
      pinnedCardClientPos = null;
      updateTooltip();
    }

    renderFrameNow();
    if (hit.kind === 'pin') {
      // BRG-10: Pass a cloned spoiler-safe pin projection (never leak raw snapshot object reference)
      callbacks.onSelectPin?.({
        pinId: hit.pin.pinId,
        kind: hit.pin.kind,
        title: hit.pin.title,
        summary: hit.pin.summary,
        worldKey: hit.pin.worldKey,
        entityId: hit.pin.entityId,
        occurrenceId: hit.pin.occurrenceId,
        packEventId: hit.pin.packEventId,
        placeId: hit.pin.placeId,
        regionId: hit.pin.regionId,
        coord: hit.pin.coord ? [hit.pin.coord[0], hit.pin.coord[1]] : undefined,
        tickLo: hit.pin.tickLo,
        tickHi: hit.pin.tickHi,
        importance: hit.pin.importance,
        anchorClass: hit.pin.anchorClass,
        erosionStatus: hit.pin.erosionStatus,
        visibility: hit.pin.visibility,
        playerVisible: hit.pin.playerVisible,
      });
    } else if (hit.kind === 'route') {
      const clonedRoute: RouteDelta = {
        id: hit.route.id,
        routeId: hit.route.routeId,
        tick: hit.route.tick,
        worldKey: hit.route.worldKey,
        kind: hit.route.kind,
        name: hit.route.name,
        waypoints: hit.route.waypoints.map((wp) => ({
          coord: [wp.coord[0], wp.coord[1]],
          ...(wp.placeId !== undefined ? { placeId: wp.placeId } : {}),
          ...(wp.worldKey !== undefined ? { worldKey: wp.worldKey } : {}),
        })),
        status: hit.route.status,
        progress: hit.route.progress,
        ...(hit.route.controllerOrgId !== undefined
          ? { controllerOrgId: hit.route.controllerOrgId }
          : {}),
        ...(hit.route.sourceOccurrenceId !== undefined
          ? { sourceOccurrenceId: hit.route.sourceOccurrenceId }
          : {}),
      };
      callbacks.onSelectRoute?.(hit.route.routeId, clonedRoute);
    } else if (hit.kind === 'place') {
      if (hit.place.regionId) {
        callbacks.onSelectRegion?.(hit.place.regionId, activeWorldKey);
        const terr = evaluated.territoryByRegionId[hit.place.regionId];
        if (terr?.orgId) {
          const fac: MapFactionInfo | undefined = evaluated.factions.find(
            (f) => f.orgId === terr.orgId,
          );
          callbacks.onSelectOrg?.(terr.orgId, fac);
        }
      }
    } else if (hit.kind === 'region') {
      callbacks.onSelectRegion?.(hit.regionId, activeWorldKey);
      if (hit.territory?.orgId) {
        const fac: MapFactionInfo | undefined = evaluated.factions.find(
          (f) => f.orgId === hit.territory?.orgId,
        );
        callbacks.onSelectOrg?.(hit.territory.orgId, fac);
      }
    }
  };

  addListener(canvas, 'wheel', (ev) => {
    const wev = ev as WheelEvent;
    wev.preventDefault?.();
    cameraAnim = null;
    const localPt = getLocalCanvasPoint(wev.clientX, wev.clientY);
    const factor = wev.deltaY < 0 ? 1.14 : 1 / 1.14;
    const bounds = evaluated.baseMap?.bounds ?? { width: 1600, height: 1000 };
    viewport = clampViewportToScene(
      zoomAtPoint(viewport, localPt, factor, undefined, DEFAULT_CITY_MAX_SCALE),
      bounds.width,
      bounds.height,
    );
    renderFrameNow();
  }, { passive: false });

  addListener(canvas, 'pointerdown', (ev) => {
    const pev = ev as PointerEvent;
    const pid = pev.pointerId ?? 1;
    const pt = getLocalCanvasPoint(pev.clientX, pev.clientY);
    activePointers.set(pid, { x: pt[0], y: pt[1] });
    cameraAnim = null;

    if (typeof canvas.setPointerCapture === 'function' && pev.pointerId !== undefined) {
      try {
        canvas.setPointerCapture(pev.pointerId);
      } catch {
        // Safe ignore in synthetic events
      }
    }

    if (activePointers.size === 1) {
      dragPointerId = pid;
      dragPointerType = pev.pointerType || 'mouse';
      dragStartX = pt[0];
      dragStartY = pt[1];
      dragLastX = pt[0];
      dragLastY = pt[1];
      dragMoved = false;
    } else if (activePointers.size === 2) {
      dragPointerId = null;
      const pts = Array.from(activePointers.values());
      lastPinchDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      lastPinchMid = [(pts[0].x + pts[1].x) * 0.5, (pts[0].y + pts[1].y) * 0.5];
    }
  });

  addListener(canvas, 'pointermove', (ev) => {
    const pev = ev as PointerEvent;
    const pid = pev.pointerId ?? 1;
    const pt = getLocalCanvasPoint(pev.clientX, pev.clientY);

    if (activePointers.has(pid)) {
      activePointers.set(pid, { x: pt[0], y: pt[1] });
    }

    const bounds = evaluated.baseMap?.bounds ?? { width: 1600, height: 1000 };

    // Two-finger touch pinch-to-zoom + pan
    if (activePointers.size === 2) {
      const pts = Array.from(activePointers.values());
      const curDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      const curMid: [number, number] = [(pts[0].x + pts[1].x) * 0.5, (pts[0].y + pts[1].y) * 0.5];
      if (lastPinchDist > 4 && lastPinchMid) {
        const factor = curDist / lastPinchDist;
        let next = panViewport(viewport, curMid[0] - lastPinchMid[0], curMid[1] - lastPinchMid[1]);
        next = zoomAtPoint(next, curMid, factor, undefined, DEFAULT_CITY_MAX_SCALE);
        viewport = clampViewportToScene(next, bounds.width, bounds.height);
        renderFrameNow();
      }
      lastPinchDist = curDist;
      lastPinchMid = curMid;
      return;
    }

    // Single-pointer drag pan
    if (dragPointerId === pid) {
      const dx = pt[0] - dragLastX;
      const dy = pt[1] - dragLastY;
      if (!dragMoved && Math.hypot(pt[0] - dragStartX, pt[1] - dragStartY) > 4) {
        dragMoved = true;
        canvas.classList.add('wm-dragging');
        pinnedCardHit = null;
        pinnedCardClientPos = null;
        tooltipEl.hidden = true;
        tooltipEl.classList.remove('wm-tooltip-card');
        renderedTooltipSignature = '';
      }
      if (dragMoved) {
        viewport = clampViewportToScene(panViewport(viewport, dx, dy), bounds.width, bounds.height);
        dragLastX = pt[0];
        dragLastY = pt[1];
        renderFrameNow();
      }
      return;
    }

    // Touch pointers do not hover; tap handles lightweight touch info cards
    if (pev.pointerType === 'touch') {
      return;
    }

    // Hover hit test — strictly compare entity identity key (NOT pixel coords!) to eliminate 1px empty redraws
    hoverClientPos = pt;
    const worldPt = screenToWorld(pt, viewport);
    const nextHit = renderer.hitTest(worldPt, evaluated, viewport.scale, layerVisibility, bindings);
    const prevKey = getHitIdentityKey(hoveredHit);
    const nextKey = getHitIdentityKey(nextHit);
    hoveredHit = nextHit;
    if (!pinnedCardHit) {
      updateTooltip();
    }
    if (prevKey !== nextKey) {
      renderFrameNow();
    }
  });

  const endPointer = (ev: Event, treatAsClick: boolean): void => {
    const pev = ev as PointerEvent;
    const pid = pev.pointerId ?? 1;
    const pt = getLocalCanvasPoint(pev.clientX, pev.clientY);
    const wasPrimaryDrag = dragPointerId === pid;
    const wasMoved = dragMoved;
    const pointerType = pev.pointerType || dragPointerType;

    activePointers.delete(pid);
    if (activePointers.size < 2) {
      lastPinchDist = 0;
      lastPinchMid = null;
    }
    if (wasPrimaryDrag) {
      dragPointerId = null;
      dragMoved = false;
      canvas.classList.remove('wm-dragging');
      if (treatAsClick && !wasMoved) {
        handleCanvasClick(screenToWorld(pt, viewport), pt, pointerType);
      }
    }
  };

  addListener(canvas, 'pointerup', (ev) => endPointer(ev, true));
  addListener(canvas, 'pointercancel', (ev) => endPointer(ev, false));
  // BRG-14: Clean up activePointers when capture is forcibly lost (tab switch / OS gesture / popover close)
  addListener(canvas, 'lostpointercapture', (ev) => endPointer(ev, false));
  addListener(canvas, 'pointerleave', () => {
    if (dragPointerId === null) {
      const hadHover = hoveredHit !== null;
      hoveredHit = null;
      hoverClientPos = null;
      if (!pinnedCardHit) {
        updateTooltip();
      }
      if (hadHover) {
        renderFrameNow();
      }
    }
  });

  addListener(canvas, 'dblclick', (ev) => {
    const mev = ev as MouseEvent;
    if (canEdit && (editPanelOpen || pendingBindPlace)) return;
    const pt = getLocalCanvasPoint(mev.clientX, mev.clientY);
    const bounds = evaluated.baseMap?.bounds ?? { width: 1600, height: 1000 };
    viewport = clampViewportToScene(
      zoomAtPoint(viewport, pt, 1.4, undefined, DEFAULT_CITY_MAX_SCALE),
      bounds.width,
      bounds.height,
    );
    renderFrameNow();
  });

  // Control button bindings
  addListener(zoomInBtn, 'click', () => {
    cameraAnim = null;
    const bounds = evaluated.baseMap?.bounds ?? { width: 1600, height: 1000 };
    viewport = clampViewportToScene(
      zoomAtPoint(
        viewport,
        [viewport.viewportWidth * 0.5, viewport.viewportHeight * 0.5],
        1.28,
        undefined,
        DEFAULT_CITY_MAX_SCALE,
      ),
      bounds.width,
      bounds.height,
    );
    renderFrameNow();
  });

  addListener(zoomOutBtn, 'click', () => {
    cameraAnim = null;
    const bounds = evaluated.baseMap?.bounds ?? { width: 1600, height: 1000 };
    viewport = clampViewportToScene(
      zoomAtPoint(
        viewport,
        [viewport.viewportWidth * 0.5, viewport.viewportHeight * 0.5],
        1 / 1.28,
        undefined,
        DEFAULT_CITY_MAX_SCALE,
      ),
      bounds.width,
      bounds.height,
    );
    renderFrameNow();
  });

  addListener(zoomFitBtn, 'click', () => fitCurrentWorld());
  addListener(zoomReadoutBtn, 'click', () => fitCurrentWorld());

  addListener(zSurfaceBtn, 'click', () => {
    if (activeZLayerId === 'surface') return;
    activeZLayerId = 'surface';
    syncZLayerChrome();
    if (legendPanelOpen) renderLegendCard();
    renderFrameNow();
  });

  addListener(zBathyBtn, 'click', () => {
    if (activeZLayerId === 'bathymetry') return;
    activeZLayerId = 'bathymetry';
    syncZLayerChrome();
    if (legendPanelOpen) renderLegendCard();
    renderFrameNow();
  });

  addListener(legendToggleBtn, 'click', () => {
    legendPanelOpen = !legendPanelOpen;
    legendCard.hidden = !legendPanelOpen;
    legendToggleBtn.classList.toggle('wm-active', legendPanelOpen);
    if (legendPanelOpen) renderLegendCard();
  });

  addListener(layersBtn, 'click', () => {
    layersPanelOpen = !layersPanelOpen;
    layersPanel.hidden = !layersPanelOpen;
    layersBtn.classList.toggle('wm-active', layersPanelOpen);
    if (layersPanelOpen) renderLayersPanel();
    syncChromeLayoutOffsets();
  });

  if (editBtn) {
    addListener(editBtn, 'click', () => {
      editPanelOpen = !editPanelOpen;
      if (editPanelOpen) {
        unboundPanelOpen = false;
        unboundPanel.hidden = true;
        unboundBtn?.classList.remove('wm-active');
        pendingBindPlace = null;
        renderEditPanel();
      } else {
        draftRoutePoints = [];
      }
      editPanel.hidden = !editPanelOpen;
      editBtn?.classList.toggle('wm-active', editPanelOpen);
      syncModeBanner();
      renderFrameNow();
    });
  }

  if (unboundBtn) {
    addListener(unboundBtn, 'click', () => {
      unboundPanelOpen = !unboundPanelOpen;
      if (unboundPanelOpen) {
        editPanelOpen = false;
        editPanel.hidden = true;
        editBtn?.classList.remove('wm-active');
        draftRoutePoints = [];
        refreshExternalUnboundPlaces();
        renderUnboundPanel();
      } else {
        pendingBindPlace = null;
      }
      unboundPanel.hidden = !unboundPanelOpen;
      unboundBtn?.classList.toggle('wm-active', unboundPanelOpen);
      syncModeBanner();
      renderFrameNow();
    });
  }

  addListener(modeBannerCancel, 'click', () => {
    pendingBindPlace = null;
    editPanelOpen = false;
    draftRoutePoints = [];
    editPanel.hidden = true;
    editBtn?.classList.remove('wm-active');
    renderUnboundPanel();
    syncModeBanner();
    renderFrameNow();
  });

  // Internal timeline slider user drag -> updates tick & notifies host via `onTimeCursorChange`
  addListener(timelineSlider, 'input', () => {
    const nextTick = Number(timelineSlider.value);
    if (!Number.isFinite(nextTick)) return;
    setTimeCursorInternal(nextTick, { silent: false });
  });

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    addListener(window, 'keydown', (ev) => {
      const kev = ev as KeyboardEvent;
      if (kev.key === 'Escape') {
        if (pinnedCardHit) {
          pinnedCardHit = null;
          pinnedCardClientPos = null;
          updateTooltip();
        }
        if (pendingBindPlace || editPanelOpen) {
          pendingBindPlace = null;
          editPanelOpen = false;
          draftRoutePoints = [];
          editPanel.hidden = true;
          editBtn?.classList.remove('wm-active');
          renderUnboundPanel();
          syncModeBanner();
          renderFrameNow();
        }
      }
    });
  }

  // ResizeObserver (cleaned up in `destroy()`)
  let resizeObserver: ResizeObserver | null = null;
  if (typeof ResizeObserver === 'function') {
    resizeObserver = new ResizeObserver(() => {
      measureAndResize();
    });
    resizeObserver.observe(root);
  }

  /* ------------------------------------------------------------------------ */
  /* Controller API Implementation                                            */
  /* ------------------------------------------------------------------------ */

  const setTimeCursorInternal = (tick: number, opts?: SetTimeCursorOptions): void => {
    if (destroyed || !Number.isFinite(tick)) return;
    const prevTick = currentTick;

    if (opts?.animate && typeof requestAnimationFrame === 'function') {
      tickAnim = {
        fromTick: currentTick,
        toTick: tick,
        startedAtMs: nowTimestamp(),
        durationMs: 260,
      };
      requestAnimationTick();
    } else {
      tickAnim = null;
      currentTick = tick;
      hoveredHit = null;
      pinnedCardHit = null;
      pinnedCardClientPos = null;
      updateTooltip();
      recomputeEvaluated();
      syncTimelineChrome();
      renderUnboundPanel();
      if (editPanelOpen && activeEditTab === 'territory') {
        renderEditPanel();
      }
      renderFrameNow();
    }

    // Strict anti-loop guarantee: NEVER fire `onTimeCursorChange` when `silent: true`!
    if (!opts?.silent && tick !== prevTick) {
      callbacks.onTimeCursorChange?.(tick);
    }
  };

  const flyToTransform = (targetTransform: ViewportTransform, pulseCoord?: [number, number]): void => {
    const now = nowTimestamp();
    if (pulseCoord) {
      focusPulse = {
        coord: [pulseCoord[0], pulseCoord[1]],
        startedAtMs: now,
        expiresAtMs: now + 1200,
      };
    }

    if (typeof requestAnimationFrame === 'function') {
      cameraAnim = {
        from: { ...viewport },
        to: targetTransform,
        startedAtMs: now,
        durationMs: 320,
      };
      requestAnimationTick();
    } else {
      cameraAnim = null;
      viewport = targetTransform;
      renderFrameNow(now);
    }
  };

  const findWorldForTarget = (target: WorldMapFocusTarget): string | null => {
    if (target.worldKey && target.worldKey.trim().length > 0) {
      const wk = normalizeWorldKey(target.worldKey);
      if (baseMaps.some((bm) => normalizeWorldKey(bm.worldKey) === wk)) {
        return wk;
      }
    }

    // Search active world first, then all other worlds (strictly respecting `spoilers`)
    const candidateWorlds = [
      activeWorldKey,
      ...baseMaps
        .map((bm) => normalizeWorldKey(bm.worldKey))
        .filter((wk) => wk !== activeWorldKey),
    ];

    for (let i = 0; i < candidateWorlds.length; i += 1) {
      const wk = candidateWorlds[i];
      const worldEval =
        wk === activeWorldKey
          ? evaluated
          : evaluateWorldAtTick(baseMaps, snapshot, {
              targetTick: currentTick,
              spoilers,
              activeWorldKey: wk,
              bindings,
            });

      if (target.pinId && worldEval.pins.some((p) => p.pinId === target.pinId)) return wk;
      if (target.placeId) {
        const places = collectResolvedPlaces(worldEval, bindings);
        if (places.some((p) => p.placeId === target.placeId)) return wk;
      }
      if (target.routeId && worldEval.routes.some((r) => r.routeId === target.routeId)) return wk;
      if (
        target.regionId &&
        worldEval.baseMap?.regions.some((r) => r.regionId === target.regionId)
      ) {
        return wk;
      }
      if (
        target.orgId &&
        worldEval.territories.some((tr) => tr.orgId === target.orgId)
      ) {
        return wk;
      }
      if (target.entityId) {
        const eid = target.entityId;
        if (
          worldEval.pins.some((p) => p.entityId === eid || p.pinId === eid) ||
          worldEval.territories.some((tr) => tr.orgId === eid || tr.regionId === eid) ||
          worldEval.routes.some((r) => r.routeId === eid || r.controllerOrgId === eid) ||
          collectResolvedPlaces(worldEval, bindings).some((p) => p.placeId === eid)
        ) {
          return wk;
        }
      }
    }
    return null;
  };

  const controller: MountedWorldMapController = {
    setSnapshot(nextSnapshot: WorldMapSnapshotAtTick): void {
      if (destroyed) return;
      hasSnapshot = true;
      snapshot = nextSnapshot;
      // BRG-08: Preserve host-locked blind-play spoilers === false policy!
      if (!spoilersLockedFalse) {
        spoilers = Boolean(nextSnapshot.spoilers);
      }
      currentTick = nextSnapshot.tick;
      tickAnim = null;
      hoveredHit = null;
      pinnedCardHit = null;
      pinnedCardClientPos = null;
      updateTooltip();
      recomputeEvaluated();
      syncTimelineChrome();
      refreshExternalUnboundPlaces();
      renderUnboundPanel();
      if (editPanelOpen) renderEditPanel();
      renderFrameNow();
    },

    setTimeCursor(tick: number, opts?: SetTimeCursorOptions): void {
      setTimeCursorInternal(tick, opts);
    },

    focusTarget(target: WorldMapFocusTarget): void {
      if (destroyed) return;
      const targetWorld = findWorldForTarget(target);
      if (targetWorld && targetWorld !== activeWorldKey) {
        setActiveWorldInternal(targetWorld);
      }

      const vw = viewport.viewportWidth;
      const vh = viewport.viewportHeight;
      const baseMap = evaluated.baseMap;
      if (!baseMap) return;

      // 1. Pin focus
      if (target.pinId) {
        const pin = evaluated.pins.find((p) => p.pinId === target.pinId);
        if (pin?.coord) {
          flyToTransform(focusPointInViewport(pin.coord, Math.max(1.8, viewport.scale), vw, vh), pin.coord);
          return;
        }
      }

      // 2. Place focus
      if (target.placeId) {
        const places = collectResolvedPlaces(evaluated, bindings);
        const place = places.find((p) => p.placeId === target.placeId);
        if (place) {
          flyToTransform(focusPointInViewport(place.coord, Math.max(1.8, viewport.scale), vw, vh), place.coord);
          return;
        }
      }

      // 3. Route focus
      if (target.routeId) {
        const route = evaluated.routes.find((r) => r.routeId === target.routeId);
        if (route && route.polyline.length > 0) {
          let minX = Infinity;
          let minY = Infinity;
          let maxX = -Infinity;
          let maxY = -Infinity;
          for (const [x, y] of route.polyline) {
            if (x < minX) minX = x;
            if (y < minY) minY = y;
            if (x > maxX) maxX = x;
            if (y > maxY) maxY = y;
          }
          const mid = route.polyline[Math.floor(route.polyline.length / 2)];
          flyToTransform(focusBoundsInViewport([minX, minY, maxX, maxY], vw, vh, 2.5, 64), mid);
          return;
        }
      }

      // 4. Region focus
      if (target.regionId) {
        const bbox = renderer.computeRegionBounds(baseMap, [target.regionId]);
        if (bbox) {
          const mid: [number, number] = [(bbox[0] + bbox[2]) * 0.5, (bbox[1] + bbox[3]) * 0.5];
          flyToTransform(focusBoundsInViewport(bbox, vw, vh, 2.4, 56), mid);
          return;
        }
      }

      // 5. Org / Faction territory focus
      if (target.orgId) {
        const ownedRegionIds = evaluated.territories
          .filter((tr) => tr.orgId === target.orgId)
          .map((tr) => tr.regionId);
        if (ownedRegionIds.length > 0) {
          const bbox = renderer.computeRegionBounds(baseMap, ownedRegionIds);
          if (bbox) {
            const mid: [number, number] = [(bbox[0] + bbox[2]) * 0.5, (bbox[1] + bbox[3]) * 0.5];
            flyToTransform(focusBoundsInViewport(bbox, vw, vh, 2.2, 56), mid);
            return;
          }
        }
      }

      // 6. Generic opaque entityId fallback (pin -> place -> org -> region -> route)
      if (target.entityId) {
        const eid = target.entityId;
        const pin = evaluated.pins.find((p) => p.entityId === eid || p.pinId === eid);
        if (pin?.coord) {
          flyToTransform(focusPointInViewport(pin.coord, Math.max(1.8, viewport.scale), vw, vh), pin.coord);
          return;
        }
        const places = collectResolvedPlaces(evaluated, bindings);
        const place = places.find((p) => p.placeId === eid);
        if (place) {
          flyToTransform(focusPointInViewport(place.coord, Math.max(1.8, viewport.scale), vw, vh), place.coord);
          return;
        }
        const ownedRegionIds = evaluated.territories
          .filter((tr) => tr.orgId === eid || tr.regionId === eid)
          .map((tr) => tr.regionId);
        if (ownedRegionIds.length > 0) {
          const bbox = renderer.computeRegionBounds(baseMap, ownedRegionIds);
          if (bbox) {
            const mid: [number, number] = [(bbox[0] + bbox[2]) * 0.5, (bbox[1] + bbox[3]) * 0.5];
            flyToTransform(focusBoundsInViewport(bbox, vw, vh, 2.2, 56), mid);
            return;
          }
        }
      }

      // 7. World-only focus: fit full world
      fitCurrentWorld();
    },

    setHighlightEntities(entityIds: string[]): void {
      if (destroyed) return;
      explicitHighlights = [...entityIds];
      renderFrameNow();
    },

    setTheme(theme: 'dark' | 'light'): void {
      if (destroyed || theme === themeMode) return;
      themeMode = theme;
      root.setAttribute('data-wm-theme', themeMode);
      syncStyleAttribute();
      if (legendPanelOpen) renderLegendCard();
      renderFrameNow();
    },

    setStylePreset(preset: ThemeId | null): void {
      if (destroyed) return;
      const next = preset ?? undefined;
      if (next === stylePreset) return;
      stylePreset = next;
      syncStyleAttribute();
      if (legendPanelOpen) renderLegendCard();
      renderFrameNow();
    },

    setActiveZLayer(zLayerId: string): void {
      if (destroyed) return;
      if (zLayerId === activeZLayerId) return;
      activeZLayerId = zLayerId;
      syncZLayerChrome();
      if (legendPanelOpen) renderLegendCard();
      renderFrameNow();
    },

    setLayerVisibility(mask: Partial<WorldMapLayerMask>): void {
      if (destroyed) return;
      layerVisibility = { ...layerVisibility, ...mask };
      if (layersPanelOpen) renderLayersPanel();
      renderFrameNow();
    },

    setActiveWorld(worldKey: string): void {
      setActiveWorldInternal(worldKey);
    },

    setBindings(nextBindings: MapBindingTable): void {
      if (destroyed) return;
      bindings = nextBindings;
      recomputeEvaluated();
      renderUnboundPanel();
      renderFrameNow();
    },

    resize(): void {
      measureAndResize();
    },

    describeLocationAtTick(tick: number, query: WorldMapLocationQuery): string {
      return evaluateLocationBriefing(baseMaps, snapshot, tick, query, {
        locale,
        spoilers,
        bindings,
      });
    },

    getState(): WorldMapControllerState {
      return {
        tick: currentTick,
        theme: themeMode,
        locale,
        readonly: readonlyMode,
        spoilers,
        activeWorldKey,
        layerVisibility: { ...layerVisibility },
        highlightedEntityIds: Array.from(getCombinedHighlights()),
        hasSnapshot,
      };
    },

    getRendererStats(): RuntimeRendererStats {
      return renderer.getStats();
    },

    getEvaluatedState(): EvaluatedWorldState {
      return evaluated;
    },

    destroy(): void {
      if (destroyed) return;
      destroyed = true;

      if (rafId !== null) {
        cancelRaf(rafId);
        rafId = null;
      }
      if (toastTimer !== null) {
        clearTimeout(toastTimer);
        toastTimer = null;
      }
      if (resizeObserver) {
        resizeObserver.disconnect();
        resizeObserver = null;
      }

      while (cleanups.length > 0) {
        const fn = cleanups.pop();
        try {
          fn?.();
        } catch {
          // Ignore teardown errors on already-detached nodes
        }
      }

      activePointers.clear();
      hoveredHit = null;
      selectedHit = null;
      pinnedCardHit = null;
      pinnedCardClientPos = null;
      renderedTooltipSignature = '';
      cameraAnim = null;
      tickAnim = null;
      focusPulse = null;
      draftRoutePoints = [];

      // Release foreground and offscreen GPU/bitmap canvas backing stores
      canvas.width = 0;
      canvas.height = 0;
      renderer.dispose();

      // Remove our mounted root cleanly from host container
      if (root.parentNode === container) {
        container.removeChild(root);
      } else if (typeof root.remove === 'function') {
        root.remove();
      }
    },
  };

  // Initial chrome sync & first paint
  syncStyleAttribute();
  renderWorldSwitcher();
  syncChromeLayoutOffsets();
  syncTimelineChrome();
  refreshExternalUnboundPlaces();
  renderUnboundPanel();
  measureAndResize();

  return controller;
}
