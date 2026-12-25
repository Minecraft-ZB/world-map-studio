/**
 * World Map Studio — Narrow Left Vertical Tool Dock & Mobile Collapsible Tool Entry (`ToolDock.tsx`)
 *
 * - Desktop (`md+`): 48px narrow vertical dock anchored vertically centered on the left edge,
 *   freeing the entire bottom center for the Director's Timeline Bar. Contextual tool options
 *   unfold cleanly right next to the dock and auto-collapse when returning to Select.
 * - Mobile (`<768px`): Compact light entry trigger above the mini timeline bar (zero overlap),
 *   expanding on tap into the 6 tools + contextual sub-strip; completely hidden whenever
 *   `MobileSheet` expands to `half` / `full`.
 */

import { useEffect, useState } from 'react';
import {
  Building2,
  Check,
  ChevronDown,
  Eraser,
  Hand,
  MapPinPlus,
  Mountain,
  MousePointer2,
  Paintbrush,
  Pentagon,
  Plus,
  Redo2,
  RotateCcw,
  Route,
  Sparkles,
  StickyNote,
  Undo2,
  Wand2,
  Waves,
  Wrench,
  X,
  Zap,
} from 'lucide-react';
import {
  ALL_ROAD_DENSITY_TIERS,
  ERA_PRESET_CONFIG,
  type BiomeId,
  type RoadDensityTier,
  type RouteKind,
  type SettlementKind,
} from '../schema';
import {
  REALM_COLOR_PALETTE,
  type AnnotationPresetKind,
  type RealmToolMode,
  type StudioTool,
  type TerritoryEditTarget,
  type UseMapStudioReturn,
} from '../state';
import {
  ERA_PRESET_LABELS,
  ERA_RURAL_ACTION_LABELS,
  PAINTABLE_BIOMES,
  REALM_TOOL_MODE_LABELS,
  ROAD_DENSITY_LABELS,
  ROUTE_KIND_LABELS,
  SETTLEMENT_KIND_LABELS,
} from './labelsZh';

interface ToolDockProps {
  studio: UseMapStudioReturn;
  hiddenOnMobile?: boolean;
}

const CORE_TOOLS: Array<{
  id: StudioTool;
  label: string;
  shortLabel: string;
  shortcut: string;
  icon: typeof MousePointer2;
}> = [
  { id: 'select', label: '选择与平移', shortLabel: '选择', shortcut: 'V', icon: MousePointer2 },
  { id: 'settlement', label: '新增地点', shortLabel: '地点', shortcut: 'P', icon: MapPinPlus },
  { id: 'route', label: '修筑路网', shortLabel: '路网', shortcut: 'L', icon: Route },
  { id: 'annotation', label: '添加标注', shortLabel: '标注', shortcut: 'T', icon: StickyNote },
  { id: 'terrain', label: '地形画笔', shortLabel: '地形', shortcut: 'B', icon: Mountain },
  { id: 'realm', label: '势力画笔', shortLabel: '势力', shortcut: 'R', icon: Paintbrush },
];

const ANNOTATION_PRESETS: Array<{ id: AnnotationPresetKind; label: string }> = [
  { id: 'pin', label: '图钉' },
  { id: 'warning', label: '警示' },
  { id: 'battle', label: '战地' },
  { id: 'label', label: '文字' },
];

export function ToolDock({ studio, hiddenOnMobile = false }: ToolDockProps) {
  const {
    document: doc,
    scene,
    eraPreset,
    isReadOnly,
    panelsHidden,
    activeTool,
    setActiveTool,
    toolSettings,
    updateToolSettings,
    touchBrushHintDismissed,
    dismissTouchBrushHint,
    routeDraft,
    setRouteDraft,
    polygonDraft,
    popPolygonDraftPoint,
    clearPolygonDraft,
    commitPolygonDraft,
    geoDraft,
    popGeoDraftPoint,
    clearGeoDraft,
    commitGeoDraft,
    canUndo,
    canRedo,
    undo,
    redo,
    runMutation,
    recomputeTerrainHydrology,
    createNewProvince,
    smartCompleteRoadNetwork,
    rebuildRoadNetworkFromTerrain,
    populateEraSettlements,
    showToast,
  } = studio;

  const [mobileToolsOpen, setMobileToolsOpen] = useState(false);
  const [moreSettlementsOpen, setMoreSettlementsOpen] = useState(false);
  const [moreRoutesOpen, setMoreRoutesOpen] = useState(false);

  useEffect(() => {
    setMoreSettlementsOpen(false);
    setMoreRoutesOpen(false);
  }, [activeTool, eraPreset]);

  if (isReadOnly || panelsHidden) {
    return null;
  }

  const eraConfig = ERA_PRESET_CONFIG[eraPreset] ?? ERA_PRESET_CONFIG.fantasy;
  const activeToolMeta =
    CORE_TOOLS.find((t) => t.id === activeTool) ?? CORE_TOOLS[0];
  const ActiveToolIcon = activeToolMeta.icon;
  const isBrushTool =
    (activeTool === 'terrain' &&
      toolSettings.terrainBrushMode !== 'river' &&
      toolSettings.terrainBrushMode !== 'lake') ||
    (activeTool === 'realm' &&
      (toolSettings.realmToolMode === 'brush' ||
        toolSettings.realmToolMode === 'eraser'));

  const handleCreateNewRealm = () => {
    const idx = doc.layers.realms.length;
    const color = REALM_COLOR_PALETTE[idx % REALM_COLOR_PALETTE.length];
    const name = `新势力 ${idx + 1}`;
    const anchor: [number, number] = [scene.width * 0.5, scene.height * 0.5];
    const res = runMutation(
      {
        type: 'realm:create',
        realm: {
          name,
          type: 'kingdom',
          color,
          labelAnchor: anchor,
          source: 'manual',
          allowAnyCanvas: true,
        },
      },
      { actor: 'user', summary: `建立新势力「${name}」` },
    );
    const createdId = res.affectedEntityIds[0];
    if (createdId) {
      // Select directly as target WITHOUT opening InspectorDrawer / MobileSheet
      updateToolSettings({
        territoryEditTarget: 'realm',
        realmBrushTargetId: createdId,
        ...(toolSettings.realmToolMode === 'eraser' ? { realmToolMode: 'brush' } : {}),
      });
      showToast(`已创建「${name}」，可直接开始圈地或涂色（随时可在右侧改名）`, 'success');
    }
  };

  const handleCreateNewProvince = () => {
    const parentId =
      toolSettings.provinceParentRealmId &&
      doc.layers.realms.some((r) => r.id === toolSettings.provinceParentRealmId)
        ? toolSettings.provinceParentRealmId
        : null;
    const createdId = createNewProvince({ realmId: parentId });
    if (createdId) {
      const parentName = parentId
        ? doc.layers.realms.find((r) => r.id === parentId)?.name
        : null;
      showToast(
        parentName
          ? `已新建行省（隶属「${parentName}」），可直接用多边形/魔棒/画笔圈划边界`
          : '已新建独立行省，可直接用多边形/魔棒/画笔圈划边界',
        'success',
      );
    }
  };

  const renderContextualOptions = (compactLayout: 'desktop' | 'mobile') => {
    const isDesktop = compactLayout === 'desktop';

    if (activeTool === 'settlement') {
      const primaryKinds = eraConfig.primarySettlementKinds;
      const secondaryKinds = eraConfig.secondarySettlementKinds;
      const selectedInSecondary = secondaryKinds.includes(
        toolSettings.settlementKind,
      );

      return (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between text-[11px] text-[var(--wms-text-muted)]">
            <span>时代：{ERA_PRESET_LABELS[eraPreset].name}</span>
          </div>
          <div className="grid grid-cols-2 gap-1">
            {primaryKinds.map((kind: SettlementKind) => (
              <button
                key={kind}
                type="button"
                aria-label={`选择地点类型：${SETTLEMENT_KIND_LABELS[kind]}`}
                aria-pressed={toolSettings.settlementKind === kind}
                onClick={() => {
                  updateToolSettings({ settlementKind: kind });
                  setMoreSettlementsOpen(false);
                }}
                className={`whitespace-nowrap rounded-lg px-2 py-1.5 text-[12px] transition-colors ${
                  toolSettings.settlementKind === kind
                    ? 'bg-[var(--wms-accent)] font-medium text-[var(--wms-accent-text)]'
                    : 'hover:bg-[var(--wms-surface-hover)]'
                }`}
              >
                {SETTLEMENT_KIND_LABELS[kind]}
              </button>
            ))}
          </div>

          {secondaryKinds.length > 0 && (
            <div className="relative">
              <button
                type="button"
                aria-label="展开更多地点类型"
                aria-expanded={moreSettlementsOpen}
                onClick={() => setMoreSettlementsOpen((prev) => !prev)}
                className={`flex w-full items-center justify-between rounded-lg border px-2 py-1 text-[11px] font-medium transition-colors ${
                  selectedInSecondary
                    ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)] text-[var(--wms-accent)]'
                    : 'border-[var(--wms-border)] text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]'
                }`}
              >
                <span>
                  {selectedInSecondary
                    ? `更多 · ${SETTLEMENT_KIND_LABELS[toolSettings.settlementKind]}`
                    : '更多地点类型'}
                </span>
                <ChevronDown
                  className={`h-3.5 w-3.5 transition-transform ${
                    moreSettlementsOpen ? 'rotate-180' : ''
                  }`}
                />
              </button>
              {moreSettlementsOpen && (
                <div className="mt-1 grid grid-cols-2 gap-1 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] p-1">
                  {secondaryKinds.map((kind: SettlementKind) => (
                    <button
                      key={kind}
                      type="button"
                      aria-label={`选择地点类型：${SETTLEMENT_KIND_LABELS[kind]}`}
                      aria-pressed={toolSettings.settlementKind === kind}
                      onClick={() => {
                        updateToolSettings({ settlementKind: kind });
                        setMoreSettlementsOpen(false);
                      }}
                      className={`whitespace-nowrap rounded-lg px-2 py-1 text-[12px] transition-colors ${
                        toolSettings.settlementKind === kind
                          ? 'bg-[var(--wms-accent)] font-medium text-[var(--wms-accent-text)]'
                          : 'hover:bg-[var(--wms-surface-hover)]'
                      }`}
                    >
                      {SETTLEMENT_KIND_LABELS[kind]}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          <button
            type="button"
            onClick={() => populateEraSettlements()}
            aria-label="按地形与时代补全村落与设施"
            title={ERA_RURAL_ACTION_LABELS[eraPreset].desc}
            className="flex min-h-[34px] w-full flex-col items-center justify-center gap-0.5 rounded-xl border border-[var(--wms-accent)]/55 bg-[var(--wms-accent-soft)] px-2 py-1.5 text-center transition-opacity hover:opacity-90"
          >
            <span className="inline-flex items-center gap-1 text-[11.5px] font-semibold text-[var(--wms-accent)]">
              <Building2 className="h-3.5 w-3.5 shrink-0" />
              <span>按地形与时代补全村落 / 设施</span>
            </span>
            <span className="rounded-full bg-[var(--wms-surface-elevated)] px-2 py-0.5 text-[10px] font-medium text-[var(--wms-text-muted)]">
              {ERA_RURAL_ACTION_LABELS[eraPreset].badge}
            </span>
          </button>

          <p className="m-0 text-[11px] leading-snug text-[var(--wms-text-muted)]">
            点击地图空白处即可放置聚落
          </p>
        </div>
      );
    }

    if (activeTool === 'route') {
      const primaryRoutes = eraConfig.primaryRouteKinds;
      const secondaryRoutes = eraConfig.secondaryRouteKinds;
      const selectedInSecondary = secondaryRoutes.includes(toolSettings.routeKind);

      return (
        <div className="flex flex-col gap-2">
          <div className="grid grid-cols-2 gap-1">
            {primaryRoutes.map((kind: RouteKind) => (
              <button
                key={kind}
                type="button"
                aria-label={`选择路网类型：${ROUTE_KIND_LABELS[kind]}`}
                aria-pressed={toolSettings.routeKind === kind}
                onClick={() => {
                  updateToolSettings({ routeKind: kind });
                  setMoreRoutesOpen(false);
                }}
                className={`whitespace-nowrap rounded-lg px-2 py-1.5 text-[12px] transition-colors ${
                  toolSettings.routeKind === kind
                    ? 'bg-[var(--wms-accent)] font-medium text-[var(--wms-accent-text)]'
                    : 'hover:bg-[var(--wms-surface-hover)]'
                }`}
              >
                {ROUTE_KIND_LABELS[kind]}
              </button>
            ))}
          </div>

          {secondaryRoutes.length > 0 && (
            <div className="relative">
              <button
                type="button"
                aria-label="展开更多路网类型"
                aria-expanded={moreRoutesOpen}
                onClick={() => setMoreRoutesOpen((prev) => !prev)}
                className={`flex w-full items-center justify-between rounded-lg border px-2 py-1 text-[11px] font-medium transition-colors ${
                  selectedInSecondary
                    ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)] text-[var(--wms-accent)]'
                    : 'border-[var(--wms-border)] text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]'
                }`}
              >
                <span>
                  {selectedInSecondary
                    ? `更多 · ${ROUTE_KIND_LABELS[toolSettings.routeKind]}`
                    : '更多路网类型'}
                </span>
                <ChevronDown
                  className={`h-3.5 w-3.5 transition-transform ${
                    moreRoutesOpen ? 'rotate-180' : ''
                  }`}
                />
              </button>
              {moreRoutesOpen && (
                <div className="mt-1 grid grid-cols-2 gap-1 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] p-1">
                  {secondaryRoutes.map((kind: RouteKind) => (
                    <button
                      key={kind}
                      type="button"
                      aria-label={`选择路网类型：${ROUTE_KIND_LABELS[kind]}`}
                      aria-pressed={toolSettings.routeKind === kind}
                      onClick={() => {
                        updateToolSettings({ routeKind: kind });
                        setMoreRoutesOpen(false);
                      }}
                      className={`whitespace-nowrap rounded-lg px-2 py-1 text-[12px] transition-colors ${
                        toolSettings.routeKind === kind
                          ? 'bg-[var(--wms-accent)] font-medium text-[var(--wms-accent-text)]'
                          : 'hover:bg-[var(--wms-surface-hover)]'
                      }`}
                    >
                      {ROUTE_KIND_LABELS[kind]}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          <div className="flex flex-col gap-1">
            <span className="text-[11px] font-medium text-[var(--wms-text-muted)]">
              补全路网密度
            </span>
            <div
              role="group"
              aria-label="选择智能补全路网密度"
              className="grid grid-cols-3 gap-0.5 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] p-0.5"
            >
              {ALL_ROAD_DENSITY_TIERS.map((tier: RoadDensityTier) => {
                const info = ROAD_DENSITY_LABELS[tier];
                const active = toolSettings.roadDensity === tier;
                return (
                  <button
                    key={tier}
                    type="button"
                    aria-label={`选择路网密度：${info.label}`}
                    aria-pressed={active}
                    title={info.desc}
                    onClick={() => updateToolSettings({ roadDensity: tier })}
                    className={`min-h-[26px] whitespace-nowrap rounded-lg px-1 py-0.5 text-[11px] font-medium transition-colors ${
                      active
                        ? 'bg-[var(--wms-accent)] text-[var(--wms-accent-text)] shadow-xs'
                        : 'text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]'
                    }`}
                  >
                    {info.label}
                  </button>
                );
              })}
            </div>
          </div>

          <button
            type="button"
            onClick={() =>
              smartCompleteRoadNetwork({ density: toolSettings.roadDensity })
            }
            disabled={doc.layers.settlements.length < 2}
            aria-label="智能补全邻城路网"
            title="按所选密度与地理地形自动补全邻城公路与海港航线（零交叉，单步 Ctrl+Z 可撤销）"
            className="inline-flex min-h-[34px] w-full items-center justify-center gap-1.5 rounded-xl bg-[var(--wms-accent)] px-2.5 py-1.5 text-[12px] font-semibold text-[var(--wms-accent-text)] shadow-xs transition-opacity hover:opacity-90 disabled:opacity-45"
          >
            <Zap className="h-3.5 w-3.5 shrink-0" />
            <span>智能补全邻城路网</span>
          </button>

          <button
            type="button"
            onClick={() =>
              rebuildRoadNetworkFromTerrain({ density: toolSettings.roadDensity })
            }
            disabled={doc.layers.settlements.length < 2}
            aria-label="清空旧路并按地形重铺"
            title="清空现有道路并基于地形高程、世界书主干与聚落重新铺设零重复零交叉路网（单步 Ctrl+Z 可还原旧路）"
            className="inline-flex min-h-[32px] w-full items-center justify-center gap-1.5 rounded-xl border border-[var(--wms-border-strong)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)] disabled:opacity-45"
          >
            <RotateCcw className="h-3.5 w-3.5 shrink-0 text-[var(--wms-accent)]" />
            <span>清空旧路并按地形重铺</span>
          </button>

          <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--wms-text-muted)]">
            <span className="leading-snug">
              {routeDraft
                ? `已选起点「${routeDraft.fromLabel}」，再点终点`
                : '依次点击起止城镇；选中路线可拖拐点、点「+」加弯点或右键删点'}
            </span>
            {routeDraft && (
              <button
                type="button"
                aria-label="取消当前路线起止绘制"
                onClick={() => setRouteDraft(null)}
                className="inline-flex shrink-0 items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[11px] text-[var(--wms-danger)] hover:bg-[var(--wms-danger-soft)]"
              >
                <X className="h-3 w-3" />
                取消
              </button>
            )}
          </div>
        </div>
      );
    }

    if (activeTool === 'annotation') {
      return (
        <div className="flex flex-col gap-1.5">
          <div className="grid grid-cols-2 gap-1">
            {ANNOTATION_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                onClick={() => updateToolSettings({ annotationPreset: preset.id })}
                className={`whitespace-nowrap rounded-lg px-2 py-1.5 text-[12px] transition-colors ${
                  toolSettings.annotationPreset === preset.id
                    ? 'bg-[var(--wms-accent)] font-medium text-[var(--wms-accent-text)]'
                    : 'hover:bg-[var(--wms-surface-hover)]'
                }`}
              >
                {preset.label}
              </button>
            ))}
          </div>
          <p className="m-0 text-[11px] leading-snug text-[var(--wms-text-muted)]">
            点击地图即可添加自定义标注
          </p>
        </div>
      );
    }

    if (activeTool === 'terrain') {
      const isWaterDrawMode =
        toolSettings.terrainBrushMode === 'river' ||
        toolSettings.terrainBrushMode === 'lake';
      const minGeoPoints = toolSettings.terrainBrushMode === 'river' ? 2 : 3;

      const quickBiomes: ReadonlyArray<{ id: BiomeId; label: string }> = [
        { id: 'temperate_forest', label: '刷森林' },
        { id: 'farmland', label: '刷农田' },
        { id: 'desert', label: '刷沙漠' },
        { id: 'wetland', label: '刷湿地' },
      ];

      return (
        <div className="flex flex-col gap-2">
          {/* 1. Elevation / Relief Sculpt Brushes */}
          <div className="flex flex-col gap-1">
            <span className="text-[11px] font-medium text-[var(--wms-text-muted)]">
              海拔地势雕刻
            </span>
            <div className="grid grid-cols-2 gap-1">
              {(
                [
                  { id: 'raise', label: '抬高山脉' },
                  { id: 'hill', label: '丘陵' },
                  { id: 'plain', label: '平原陆地' },
                  { id: 'lower', label: '挖为海洋' },
                ] as const
              ).map((m) => (
                <button
                  key={m.id}
                  type="button"
                  aria-pressed={toolSettings.terrainBrushMode === m.id}
                  onClick={() => updateToolSettings({ terrainBrushMode: m.id })}
                  className={`whitespace-nowrap rounded-lg border px-1.5 py-1 text-[11.5px] transition-colors ${
                    toolSettings.terrainBrushMode === m.id
                      ? 'border-[var(--wms-accent)] bg-[var(--wms-accent)] font-medium text-[var(--wms-accent-text)]'
                      : 'border-[var(--wms-border)] bg-[var(--wms-surface)] hover:bg-[var(--wms-surface-hover)]'
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>
            <button
              type="button"
              aria-label="平滑地形笔刷"
              aria-pressed={toolSettings.terrainBrushMode === 'smooth'}
              onClick={() => updateToolSettings({ terrainBrushMode: 'smooth' })}
              className={`w-full whitespace-nowrap rounded-lg border px-2 py-1 text-[11.5px] transition-colors ${
                toolSettings.terrainBrushMode === 'smooth'
                  ? 'border-[var(--wms-accent)] bg-[var(--wms-accent)] font-medium text-[var(--wms-accent-text)]'
                  : 'border-[var(--wms-border)] bg-[var(--wms-surface)] hover:bg-[var(--wms-surface-hover)]'
              }`}
            >
              平滑地形（柔和过渡）
            </button>
          </div>

          {/* 2. Quick Ecology & Biome Brushes */}
          <div className="flex flex-col gap-1">
            <span className="text-[11px] font-medium text-[var(--wms-text-muted)]">
              植被与生态刷
            </span>
            <div className="grid grid-cols-2 gap-1">
              {quickBiomes.map((qb) => {
                const active =
                  toolSettings.terrainBrushMode === 'set_biome' &&
                  toolSettings.terrainBrushBiome === qb.id;
                return (
                  <button
                    key={qb.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() =>
                      updateToolSettings({
                        terrainBrushMode: 'set_biome',
                        terrainBrushBiome: qb.id,
                      })
                    }
                    className={`whitespace-nowrap rounded-lg border px-1.5 py-1 text-[11.5px] transition-colors ${
                      active
                        ? 'border-[var(--wms-accent)] bg-[var(--wms-accent)] font-medium text-[var(--wms-accent-text)]'
                        : 'border-[var(--wms-border)] bg-[var(--wms-surface)] hover:bg-[var(--wms-surface-hover)]'
                    }`}
                  >
                    {qb.label}
                  </button>
                );
              })}
            </div>
            {toolSettings.terrainBrushMode === 'set_biome' && (
              <select
                aria-label="选择绘制生态地貌"
                value={toolSettings.terrainBrushBiome}
                onChange={(e) =>
                  updateToolSettings({ terrainBrushBiome: e.target.value as BiomeId })
                }
                className="w-full rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2 py-1 text-[11.5px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
              >
                {PAINTABLE_BIOMES.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.label}
                  </option>
                ))}
              </select>
            )}
          </div>

          {/* 3. Hand-Drawn River & Lake Modes */}
          <div className="flex flex-col gap-1">
            <span className="text-[11px] font-medium text-[var(--wms-text-muted)]">
              手绘水系（逐点勾勒）
            </span>
            <div className="grid grid-cols-2 gap-1">
              {(
                [
                  { id: 'river', label: '画河道' },
                  { id: 'lake', label: '画湖泊' },
                ] as const
              ).map((wm) => {
                const active = toolSettings.terrainBrushMode === wm.id;
                return (
                  <button
                    key={wm.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => updateToolSettings({ terrainBrushMode: wm.id })}
                    className={`inline-flex items-center justify-center gap-1 whitespace-nowrap rounded-lg border px-1.5 py-1 text-[11.5px] font-medium transition-colors ${
                      active
                        ? 'border-[var(--wms-accent)] bg-[var(--wms-accent)] text-[var(--wms-accent-text)]'
                        : 'border-[var(--wms-border)] bg-[var(--wms-surface)] hover:bg-[var(--wms-surface-hover)]'
                    }`}
                  >
                    <Waves className="h-3 w-3 shrink-0" />
                    <span>{wm.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {isWaterDrawMode ? (
            <div className="flex flex-col gap-1.5 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] p-2">
              <div className="flex items-center justify-between text-[11px] text-[var(--wms-text-muted)]">
                <span>
                  {toolSettings.terrainBrushMode === 'river' ? '手绘河道' : '手绘湖泊'}
                </span>
                <span className="font-mono font-medium text-[var(--wms-accent)]">
                  已点 {geoDraft.length} 点
                </span>
              </div>
              {toolSettings.terrainBrushMode === 'river' && (
                <div className="flex items-center gap-2">
                  <span className="shrink-0 text-[11px] text-[var(--wms-text-muted)]">
                    河宽
                  </span>
                  <input
                    type="range"
                    aria-label="手绘河道宽度"
                    min={1.2}
                    max={5}
                    step={0.2}
                    value={toolSettings.riverBrushWidth}
                    onChange={(e) =>
                      updateToolSettings({ riverBrushWidth: Number(e.target.value) })
                    }
                    className="wms-range flex-1"
                  />
                  <span className="min-w-[26px] shrink-0 text-right font-mono text-[11px] text-[var(--wms-text-muted)]">
                    {toolSettings.riverBrushWidth.toFixed(1)}
                  </span>
                </div>
              )}
              <p className="m-0 text-[11px] leading-snug text-[var(--wms-text-muted)]">
                逐点点击勾勒 · Backspace 撤点 · 双击 / Enter 完成 · Esc 取消
              </p>
              <div className="grid grid-cols-2 gap-1 pt-0.5">
                <button
                  type="button"
                  disabled={geoDraft.length === 0}
                  onClick={popGeoDraftPoint}
                  aria-label="撤销上一个水系顶点"
                  className="inline-flex min-h-[28px] items-center justify-center gap-1 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2 py-1 text-[11.5px] hover:bg-[var(--wms-surface-hover)] disabled:opacity-40"
                >
                  <Undo2 className="h-3 w-3" />
                  撤一点
                </button>
                <button
                  type="button"
                  disabled={geoDraft.length < minGeoPoints}
                  onClick={() => {
                    commitGeoDraft();
                  }}
                  aria-label={
                    toolSettings.terrainBrushMode === 'river'
                      ? '完成绘制河道'
                      : '完成绘制湖泊'
                  }
                  className="inline-flex min-h-[28px] items-center justify-center gap-1 rounded-lg bg-[var(--wms-accent)] px-2 py-1 text-[11.5px] font-medium text-[var(--wms-accent-text)] hover:opacity-90 disabled:opacity-40"
                >
                  <Check className="h-3 w-3" />
                  完成绘制
                </button>
              </div>
              {geoDraft.length > 0 && (
                <button
                  type="button"
                  onClick={clearGeoDraft}
                  className="w-full rounded-lg py-0.5 text-center text-[11px] text-[var(--wms-danger)] hover:bg-[var(--wms-danger-soft)]"
                >
                  取消绘制 (Esc)
                </button>
              )}
            </div>
          ) : (
            <>
              <div className="flex items-center gap-2">
                <span className="shrink-0 text-[12px] text-[var(--wms-text-muted)]">笔刷</span>
                <input
                  type="range"
                  aria-label="地形画笔半径"
                  min={22}
                  max={130}
                  step={4}
                  value={toolSettings.terrainBrushRadius}
                  onChange={(e) =>
                    updateToolSettings({ terrainBrushRadius: Number(e.target.value) })
                  }
                  className="wms-range flex-1"
                />
                <span className="min-w-[26px] shrink-0 text-right font-mono text-[12px] text-[var(--wms-text-muted)]">
                  {toolSettings.terrainBrushRadius}
                </span>
              </div>

              <div className="flex items-center gap-2">
                <span className="shrink-0 text-[12px] text-[var(--wms-text-muted)]">边缘</span>
                <input
                  type="range"
                  aria-label="地形笔刷柔锐衰减"
                  min={0}
                  max={1}
                  step={0.05}
                  value={toolSettings.terrainBrushSharpness}
                  onChange={(e) =>
                    updateToolSettings({ terrainBrushSharpness: Number(e.target.value) })
                  }
                  className="wms-range flex-1"
                />
                <span className="min-w-[26px] shrink-0 text-right font-mono text-[11px] text-[var(--wms-text-muted)]">
                  {toolSettings.terrainBrushSharpness <= 0.3
                    ? '柔'
                    : toolSettings.terrainBrushSharpness >= 0.75
                      ? '锐'
                      : '中'}
                </span>
              </div>

              <button
                type="button"
                aria-label="开关自然海岸锯齿笔刷"
                aria-pressed={toolSettings.terrainBrushJagged}
                onClick={() =>
                  updateToolSettings({
                    terrainBrushJagged: !toolSettings.terrainBrushJagged,
                  })
                }
                className={`flex min-h-[32px] w-full items-center justify-between rounded-lg border px-2 py-1 text-[12px] transition-colors ${
                  toolSettings.terrainBrushJagged
                    ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)] font-medium text-[var(--wms-accent)]'
                    : 'border-[var(--wms-border)] text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]'
                }`}
              >
                <span className="inline-flex items-center gap-1.5">
                  <Sparkles className="h-3.5 w-3.5 shrink-0" />
                  自然海岸锯齿
                </span>
                <span className="font-mono text-[11px]">
                  {toolSettings.terrainBrushJagged ? '开' : '关'}
                </span>
              </button>

              <button
                type="button"
                onClick={() => recomputeTerrainHydrology(true)}
                aria-label="一键重算水系与生态"
                title="基于当前地形高程重算自然河道与气候生态，100% 保留手绘河湖、城镇、势力与路线（单步 Ctrl+Z 可撤销）"
                className="inline-flex min-h-[32px] w-full items-center justify-center gap-1.5 rounded-xl border border-[var(--wms-accent)]/55 bg-[var(--wms-accent-soft)] px-2 py-1 text-[11.5px] font-semibold text-[var(--wms-accent)] transition-opacity hover:opacity-90"
              >
                <RotateCcw className="h-3.5 w-3.5 shrink-0" />
                <span>一键重算水系与生态</span>
              </button>

              {!isDesktop && (
                <div className="flex items-center justify-between gap-2 pt-0.5">
                  <button
                    type="button"
                    onClick={() =>
                      updateToolSettings({ touchDrawLocked: !toolSettings.touchDrawLocked })
                    }
                    className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[12px] transition-colors ${
                      toolSettings.touchDrawLocked
                        ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)] font-medium text-[var(--wms-accent)]'
                        : 'border-[var(--wms-border)] text-[var(--wms-text-muted)]'
                    }`}
                  >
                    <Hand className="h-3.5 w-3.5" />
                    {toolSettings.touchDrawLocked ? '单指绘制（双指缩放）' : '单指平移模式'}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      );
    }

    if (activeTool === 'realm') {
      const realmSubModes: Array<{
        id: RealmToolMode;
        label: string;
        icon: typeof Paintbrush;
      }> = [
        { id: 'brush', label: REALM_TOOL_MODE_LABELS.brush.label, icon: Paintbrush },
        { id: 'polygon', label: REALM_TOOL_MODE_LABELS.polygon.label, icon: Pentagon },
        { id: 'wand', label: REALM_TOOL_MODE_LABELS.wand.label, icon: Wand2 },
        { id: 'eraser', label: REALM_TOOL_MODE_LABELS.eraser.label, icon: Eraser },
      ];
      const activeSubMode = toolSettings.realmToolMode;
      const isBrushOrEraser = activeSubMode === 'brush' || activeSubMode === 'eraser';
      const editTarget: TerritoryEditTarget = toolSettings.territoryEditTarget;
      const isProvinceTarget = editTarget === 'province';
      const provinces = doc.layers.provinces ?? [];
      const realmById = new Map(doc.layers.realms.map((r) => [r.id, r]));

      return (
        <div className="flex flex-col gap-2">
          {/* Top Segmented Toggle: Realm (国家) | Province (行省) */}
          <div
            role="tablist"
            aria-label="切换圈地层级：国家或行省"
            className="grid grid-cols-2 gap-1 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] p-0.5"
          >
            {(
              [
                { id: 'realm' as const, label: '国家' },
                { id: 'province' as const, label: '行省' },
              ]
            ).map((seg) => {
              const active = editTarget === seg.id;
              return (
                <button
                  key={seg.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => {
                    if (seg.id === 'province') {
                      const nextProvId =
                        toolSettings.provinceBrushTargetId &&
                        provinces.some((p) => p.id === toolSettings.provinceBrushTargetId)
                          ? toolSettings.provinceBrushTargetId
                          : (provinces[0]?.id ?? null);
                      const nextParentId =
                        toolSettings.provinceParentRealmId &&
                        doc.layers.realms.some(
                          (r) => r.id === toolSettings.provinceParentRealmId,
                        )
                          ? toolSettings.provinceParentRealmId
                          : (toolSettings.realmBrushTargetId ??
                              doc.layers.realms[0]?.id ??
                              null);
                      updateToolSettings({
                        territoryEditTarget: 'province',
                        provinceBrushTargetId: nextProvId,
                        provinceParentRealmId: nextParentId,
                      });
                    } else {
                      updateToolSettings({ territoryEditTarget: 'realm' });
                    }
                  }}
                  className={`min-h-[28px] rounded-lg px-2 py-1 text-[12px] font-semibold transition-colors ${
                    active
                      ? 'bg-[var(--wms-accent)] text-[var(--wms-accent-text)] shadow-xs'
                      : 'text-[var(--wms-text-muted)] hover:text-[var(--wms-text)]'
                  }`}
                >
                  {seg.label}
                </button>
              );
            })}
          </div>

          {/* 4 Realm / Province Editing Sub-Modes */}
          <div
            role="group"
            aria-label={isProvinceTarget ? '行省圈地子模式' : '势力编辑子模式'}
            className="grid grid-cols-2 gap-1"
          >
            {realmSubModes.map((m) => {
              const ModeIcon = m.icon;
              const active = activeSubMode === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  aria-pressed={active}
                  aria-label={`切换${isProvinceTarget ? '行省' : '势力'}模式：${m.label}`}
                  onClick={() => updateToolSettings({ realmToolMode: m.id })}
                  className={`inline-flex min-h-[30px] items-center justify-center gap-1 whitespace-nowrap rounded-lg border px-1.5 py-1 text-[11.5px] font-medium transition-colors ${
                    active
                      ? 'border-[var(--wms-accent)] bg-[var(--wms-accent)] text-[var(--wms-accent-text)]'
                      : 'border-[var(--wms-border)] bg-[var(--wms-surface)] text-[var(--wms-text)] hover:bg-[var(--wms-surface-hover)]'
                  }`}
                >
                  <ModeIcon className="h-3.5 w-3.5 shrink-0" />
                  <span>{m.label}</span>
                </button>
              );
            })}
          </div>

          {/* Mode-Specific Controls */}
          {isBrushOrEraser && (
            <div className="flex items-center gap-2">
              <span className="shrink-0 text-[12px] text-[var(--wms-text-muted)]">
                {activeSubMode === 'eraser' ? '擦除' : '笔刷'}
              </span>
              <input
                type="range"
                aria-label={isProvinceTarget ? '行省画笔半径' : '势力画笔半径'}
                min={22}
                max={130}
                step={4}
                value={toolSettings.realmBrushRadius}
                onChange={(e) =>
                  updateToolSettings({ realmBrushRadius: Number(e.target.value) })
                }
                className="wms-range flex-1"
              />
              <span className="min-w-[26px] shrink-0 text-right font-mono text-[12px] text-[var(--wms-text-muted)]">
                {toolSettings.realmBrushRadius}
              </span>
            </div>
          )}

          {activeSubMode === 'polygon' && (
            <div className="flex flex-col gap-1.5 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] p-2">
              <div className="flex items-center justify-between text-[11px] text-[var(--wms-text-muted)]">
                <span>{isProvinceTarget ? '行省多边形圈地' : '多边形勾勒'}</span>
                <span className="font-mono font-medium text-[var(--wms-accent)]">
                  已点 {polygonDraft.length} 点
                </span>
              </div>
              <p className="m-0 text-[11px] leading-snug text-[var(--wms-text-muted)]">
                {REALM_TOOL_MODE_LABELS.polygon.hint}
              </p>
              <div className="grid grid-cols-2 gap-1 pt-0.5">
                <button
                  type="button"
                  disabled={polygonDraft.length === 0}
                  onClick={popPolygonDraftPoint}
                  aria-label="撤销上一个多边形顶点"
                  className="inline-flex min-h-[28px] items-center justify-center gap-1 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2 py-1 text-[11.5px] hover:bg-[var(--wms-surface-hover)] disabled:opacity-40"
                >
                  <Undo2 className="h-3 w-3" />
                  撤一点
                </button>
                <button
                  type="button"
                  disabled={polygonDraft.length < 3}
                  onClick={() => {
                    commitPolygonDraft();
                  }}
                  aria-label={isProvinceTarget ? '闭合完成行省边界' : '闭合完成多边形疆域'}
                  className="inline-flex min-h-[28px] items-center justify-center gap-1 rounded-lg bg-[var(--wms-accent)] px-2 py-1 text-[11.5px] font-medium text-[var(--wms-accent-text)] hover:opacity-90 disabled:opacity-40"
                >
                  <Check className="h-3 w-3" />
                  闭合完成
                </button>
              </div>
              {polygonDraft.length > 0 && (
                <button
                  type="button"
                  onClick={clearPolygonDraft}
                  className="w-full rounded-lg py-0.5 text-center text-[11px] text-[var(--wms-danger)] hover:bg-[var(--wms-danger-soft)]"
                >
                  放弃当前勾勒 (Esc)
                </button>
              )}
            </div>
          )}

          {activeSubMode === 'wand' && (
            <div className="flex flex-col gap-1.5 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] p-2">
              <div className="flex items-center gap-2">
                <span className="shrink-0 text-[12px] text-[var(--wms-text-muted)]">
                  容差
                </span>
                <input
                  type="range"
                  aria-label="魔棒吸色容差"
                  min={5}
                  max={80}
                  step={1}
                  value={toolSettings.wandTolerance}
                  onChange={(e) =>
                    updateToolSettings({ wandTolerance: Number(e.target.value) })
                  }
                  className="wms-range flex-1"
                />
                <span className="min-w-[26px] shrink-0 text-right font-mono text-[12px] text-[var(--wms-accent)]">
                  {toolSettings.wandTolerance}
                </span>
              </div>
              <p className="m-0 text-[11px] leading-snug text-[var(--wms-text-muted)]">
                {REALM_TOOL_MODE_LABELS.wand.hint}
              </p>
            </div>
          )}

          {(activeSubMode === 'polygon' ||
            activeSubMode === 'wand' ||
            (isProvinceTarget && activeSubMode === 'brush')) && (
            <label
              title={
                isProvinceTarget
                  ? '跨行省圈地时自动扣除邻省被覆盖的重叠区域，省界严丝合缝'
                  : '跨势力圈地时自动扣除邻国被覆盖的重叠区域，边界严丝合缝'
              }
              className="flex min-h-[30px] cursor-pointer items-center justify-between gap-2 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] px-2.5 py-1.5 text-[11.5px] text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)]"
            >
              <span className="inline-flex items-center gap-1.5 font-medium">
                <input
                  type="checkbox"
                  aria-label="自动扣重叠"
                  checked={toolSettings.realmSubtractOthers}
                  onChange={(e) =>
                    updateToolSettings({ realmSubtractOthers: e.target.checked })
                  }
                  className="h-3.5 w-3.5 rounded accent-[var(--wms-accent)]"
                />
                <span>自动扣重叠</span>
              </span>
              <span className="text-[10.5px] text-[var(--wms-text-muted)]">
                {toolSettings.realmSubtractOthers ? '已开启' : '已关闭'}
              </span>
            </label>
          )}

          {/* Target Realm OR Province Swatch Picker (hidden only in pure Eraser mode) */}
          {activeSubMode !== 'eraser' && !isProvinceTarget && (
            <>
              <div
                className={`wms-scroll flex gap-1 ${
                  isDesktop
                    ? 'max-h-32 flex-col overflow-y-auto pr-0.5'
                    : 'max-w-full flex-row items-center overflow-x-auto pb-0.5'
                }`}
              >
                {doc.layers.realms.map((realm) => {
                  const selected = toolSettings.realmBrushTargetId === realm.id;
                  return (
                    <button
                      key={realm.id}
                      type="button"
                      onClick={() => updateToolSettings({ realmBrushTargetId: realm.id })}
                      className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border px-2 py-1 text-left text-[12px] transition-colors ${
                        selected
                          ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)] font-medium'
                          : 'border-transparent hover:bg-[var(--wms-surface-hover)]'
                      }`}
                    >
                      <span
                        className="h-2.5 w-2.5 shrink-0 rounded-full"
                        style={{ backgroundColor: realm.color }}
                      />
                      <span className={isDesktop ? 'truncate' : 'max-w-[88px] truncate'}>
                        {realm.name}
                      </span>
                    </button>
                  );
                })}
                {activeSubMode === 'brush' && (
                  <button
                    type="button"
                    onClick={() => updateToolSettings({ realmBrushTargetId: null })}
                    className={`shrink-0 whitespace-nowrap rounded-lg border px-2 py-1 text-left text-[12px] transition-colors ${
                      toolSettings.realmBrushTargetId === null
                        ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)] font-medium'
                        : 'border-transparent text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)]'
                    }`}
                  >
                    无主之地
                  </button>
                )}
              </div>

              <button
                type="button"
                onClick={handleCreateNewRealm}
                className="inline-flex w-full items-center justify-center gap-1 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5 text-[12px] font-medium hover:bg-[var(--wms-surface-hover)]"
              >
                <Plus className="h-3.5 w-3.5" />
                新建势力
              </button>
            </>
          )}

          {activeSubMode !== 'eraser' && isProvinceTarget && (
            <>
              {/* Parent Realm Selector for New Provinces */}
              <div className="flex flex-col gap-1">
                <label
                  htmlFor="wms-prov-parent-realm"
                  className="text-[11px] font-medium text-[var(--wms-text-muted)]"
                >
                  新建行省所属国家
                </label>
                <select
                  id="wms-prov-parent-realm"
                  aria-label="选择新建行省所属国家"
                  value={toolSettings.provinceParentRealmId ?? ''}
                  onChange={(e) =>
                    updateToolSettings({
                      provinceParentRealmId: e.target.value || null,
                    })
                  }
                  className="w-full rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2 py-1 text-[12px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
                >
                  <option value="">无主 / 独立行省</option>
                  {doc.layers.realms.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}
                    </option>
                  ))}
                </select>
              </div>

              {/* Target Province Picker */}
              <div
                className={`wms-scroll flex gap-1 ${
                  isDesktop
                    ? 'max-h-32 flex-col overflow-y-auto pr-0.5'
                    : 'max-w-full flex-row items-center overflow-x-auto pb-0.5'
                }`}
              >
                {provinces.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-[var(--wms-border)] px-2 py-1.5 text-[11px] text-[var(--wms-text-muted)]">
                    暂无行省，直接圈地或点下方「新建行省」
                  </div>
                ) : (
                  provinces.map((prov) => {
                    const selected = toolSettings.provinceBrushTargetId === prov.id;
                    const parent = prov.realmId ? realmById.get(prov.realmId) : undefined;
                    const swatch = prov.color ?? parent?.color ?? '#64748b';
                    return (
                      <button
                        key={prov.id}
                        type="button"
                        onClick={() =>
                          updateToolSettings({
                            provinceBrushTargetId: prov.id,
                            ...(prov.realmId !== undefined
                              ? { provinceParentRealmId: prov.realmId }
                              : {}),
                          })
                        }
                        className={`inline-flex shrink-0 items-center justify-between gap-1.5 whitespace-nowrap rounded-lg border px-2 py-1 text-left text-[12px] transition-colors ${
                          selected
                            ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)] font-medium'
                            : 'border-transparent hover:bg-[var(--wms-surface-hover)]'
                        }`}
                      >
                        <span className="inline-flex min-w-0 items-center gap-1.5">
                          <span
                            className="h-2.5 w-2.5 shrink-0 rounded-sm border border-black/15"
                            style={{ backgroundColor: swatch }}
                          />
                          <span className={isDesktop ? 'truncate' : 'max-w-[82px] truncate'}>
                            {prov.name}
                          </span>
                        </span>
                        {isDesktop && parent && (
                          <span className="max-w-[68px] shrink-0 truncate text-[10.5px] text-[var(--wms-text-muted)]">
                            {parent.name}
                          </span>
                        )}
                      </button>
                    );
                  })
                )}
              </div>

              <button
                type="button"
                onClick={handleCreateNewProvince}
                aria-label="新建行省"
                className="inline-flex w-full items-center justify-center gap-1 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5 text-[12px] font-medium hover:bg-[var(--wms-surface-hover)]"
              >
                <Plus className="h-3.5 w-3.5" />
                新建行省
              </button>
            </>
          )}

          {activeSubMode === 'eraser' && (
            <p className="m-0 text-[11px] leading-snug text-[var(--wms-text-muted)]">
              {isProvinceTarget
                ? '在画布上拖曳即可局部擦除已绘制的行省边界'
                : REALM_TOOL_MODE_LABELS.eraser.hint}
            </p>
          )}

          {!isDesktop && isBrushOrEraser && (
            <div className="flex items-center justify-between gap-2 pt-0.5">
              <button
                type="button"
                onClick={() =>
                  updateToolSettings({ touchDrawLocked: !toolSettings.touchDrawLocked })
                }
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[12px] transition-colors ${
                  toolSettings.touchDrawLocked
                    ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)] font-medium text-[var(--wms-accent)]'
                    : 'border-[var(--wms-border)] text-[var(--wms-text-muted)]'
                }`}
              >
                <Hand className="h-3.5 w-3.5" />
                {toolSettings.touchDrawLocked ? '单指绘制（双指缩放）' : '单指平移模式'}
              </button>
            </div>
          )}
        </div>
      );
    }

    return null;
  };

  return (
    <>
      {/* ==================== DESKTOP NARROW LEFT VERTICAL TOOL DOCK (48px) ==================== */}
      <div className="pointer-events-none fixed left-3 top-1/2 z-20 hidden -translate-y-1/2 items-center gap-2 md:flex">
        <nav
          aria-label="地图编辑工具条"
          className="wms-glass pointer-events-auto flex w-12 flex-col items-center gap-1 rounded-2xl p-1.5"
        >
          {CORE_TOOLS.map((tool) => {
            const Icon = tool.icon;
            const active = activeTool === tool.id;
            const disabledOnNonSurface =
              studio.activeZLayer.kind !== 'surface' &&
              (tool.id === 'terrain' || tool.id === 'realm');
            return (
              <button
                key={tool.id}
                type="button"
                disabled={disabledOnNonSurface}
                onClick={() => setActiveTool(tool.id)}
                aria-label={`${tool.label} (${tool.shortcut})${disabledOnNonSurface ? '（仅地表层可用）' : ''}`}
                aria-pressed={active}
                title={
                  disabledOnNonSurface
                    ? `「${studio.activeZLayer.label}」为非地表立体层，${tool.label}仅在地表层可用（防误涂毁图）`
                    : `${tool.label} (${tool.shortcut})`
                }
                className={`flex h-9 w-9 items-center justify-center rounded-xl transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-35 ${
                  active
                    ? 'bg-[var(--wms-accent)] text-[var(--wms-accent-text)] shadow-xs'
                    : 'text-[var(--wms-text)] hover:bg-[var(--wms-surface-hover)]'
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
              </button>
            );
          })}

          <div className="my-0.5 h-px w-6 bg-[var(--wms-border)]" />

          <button
            type="button"
            onClick={undo}
            disabled={!canUndo}
            aria-label="撤销 (Ctrl+Z)"
            title="撤销上一步 (Ctrl+Z)"
            className="flex h-9 w-9 items-center justify-center rounded-xl text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)] disabled:opacity-35"
          >
            <Undo2 className="h-4 w-4" />
          </button>

          <button
            type="button"
            onClick={redo}
            disabled={!canRedo}
            aria-label="重做 (Ctrl+Y)"
            title="重做 (Ctrl+Y / Ctrl+Shift+Z)"
            className="flex h-9 w-9 items-center justify-center rounded-xl text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)] disabled:opacity-35"
          >
            <Redo2 className="h-4 w-4" />
          </button>
        </nav>

        {/* Slim Contextual Parameter Strip docked to the right of the vertical toolbar */}
        {activeTool !== 'select' && (
          <div className="wms-glass-elevated wms-scroll pointer-events-auto flex max-h-[calc(100vh-144px)] w-[224px] flex-col gap-2 overflow-y-auto rounded-2xl p-3 text-[12px] text-[var(--wms-text)]">
            <div className="flex items-center justify-between gap-2 border-b border-[var(--wms-border)] pb-1.5">
              <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--wms-text)]">
                <ActiveToolIcon className="h-3.5 w-3.5 text-[var(--wms-accent)]" />
                {activeTool === 'realm'
                  ? toolSettings.territoryEditTarget === 'province'
                    ? '行省圈地画笔'
                    : '国家疆域画笔'
                  : activeToolMeta.label}
              </span>
              <button
                type="button"
                onClick={() => setActiveTool('select')}
                aria-label="切回选择工具并收起参数条"
                title="切回选择工具 (V)"
                className="flex h-6 w-6 items-center justify-center rounded-lg text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            {renderContextualOptions('desktop')}
          </div>
        )}
      </div>

      {/* ==================== MOBILE COLLAPSIBLE TOOL ENTRY (ABOVE MINI TIMELINE) ==================== */}
      {!hiddenOnMobile && (
        <div className="pointer-events-none fixed inset-x-2 bottom-[124px] z-20 flex flex-col items-start gap-1.5 md:hidden">
          {/* One-time dismissible mobile brush gesture hint */}
          {isBrushTool && !touchBrushHintDismissed && (
            <div className="wms-glass-elevated pointer-events-auto flex w-full items-center justify-between gap-2 rounded-xl border border-[var(--wms-accent)]/45 px-2.5 py-1.5 text-[12px] text-[var(--wms-text)]">
              <span className="leading-snug">
                已就绪：<strong>单指直接绘制</strong>，双指平移与缩放画布
              </span>
              <button
                type="button"
                onClick={dismissTouchBrushHint}
                aria-label="关闭画笔手势提示"
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {/* Expanded Mobile Tools Panel */}
          {mobileToolsOpen ? (
            <div className="wms-glass-elevated pointer-events-auto flex w-full max-w-full flex-col gap-2 rounded-2xl p-2 text-[12px] text-[var(--wms-text)]">
              {activeTool !== 'select' && (
                <div className="border-b border-[var(--wms-border)] pb-2">
                  {renderContextualOptions('mobile')}
                </div>
              )}

              <div className="flex items-center justify-between gap-1">
                <div className="wms-scroll flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto">
                  {CORE_TOOLS.map((tool) => {
                    const Icon = tool.icon;
                    const active = activeTool === tool.id;
                    const disabledOnNonSurface =
                      studio.activeZLayer.kind !== 'surface' &&
                      (tool.id === 'terrain' || tool.id === 'realm');
                    return (
                      <button
                        key={tool.id}
                        type="button"
                        disabled={disabledOnNonSurface}
                        onClick={() => setActiveTool(tool.id)}
                        aria-label={`${tool.label}${disabledOnNonSurface ? '（仅地表层可用）' : ''}`}
                        aria-pressed={active}
                        title={
                          disabledOnNonSurface
                            ? `「${studio.activeZLayer.label}」为非地表层，${tool.label}仅在地表层可用`
                            : tool.label
                        }
                        className={`flex h-9 shrink-0 items-center gap-1 rounded-xl px-2 text-[12px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-35 ${
                          active
                            ? 'bg-[var(--wms-accent)] text-[var(--wms-accent-text)]'
                            : 'text-[var(--wms-text)] hover:bg-[var(--wms-surface-hover)]'
                        }`}
                      >
                        <Icon className="h-4 w-4 shrink-0" />
                        <span className="hidden min-[380px]:inline">{tool.shortLabel}</span>
                      </button>
                    );
                  })}
                </div>

                <div className="flex shrink-0 items-center gap-0.5 border-l border-[var(--wms-border)] pl-1">
                  <button
                    type="button"
                    onClick={undo}
                    disabled={!canUndo}
                    aria-label="撤销"
                    className="flex h-9 w-8 items-center justify-center rounded-xl text-[var(--wms-text)] disabled:opacity-35"
                  >
                    <Undo2 className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    onClick={redo}
                    disabled={!canRedo}
                    aria-label="重做"
                    className="flex h-9 w-8 items-center justify-center rounded-xl text-[var(--wms-text)] disabled:opacity-35"
                  >
                    <Redo2 className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setMobileToolsOpen(false)}
                    aria-label="收起编辑工具条"
                    className="flex h-9 w-8 items-center justify-center rounded-xl text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)]"
                  >
                    <ChevronDown className="h-4 w-4" />
                  </button>
                </div>
              </div>
            </div>
          ) : (
            /* Compact Mobile Floating Entry Pill */
            <div className="wms-glass pointer-events-auto flex max-w-full items-center gap-1 rounded-full p-1">
              <button
                type="button"
                onClick={() => setMobileToolsOpen(true)}
                aria-label="展开地图编辑工具"
                className={`inline-flex h-8 items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium transition-colors ${
                  activeTool !== 'select'
                    ? 'bg-[var(--wms-accent)] text-[var(--wms-accent-text)]'
                    : 'text-[var(--wms-text)] hover:bg-[var(--wms-surface-hover)]'
                }`}
              >
                {activeTool === 'select' ? (
                  <Wrench className="h-3.5 w-3.5 shrink-0" />
                ) : (
                  <ActiveToolIcon className="h-3.5 w-3.5 shrink-0" />
                )}
                <span>
                  {activeTool === 'select' ? '编辑工具' : activeToolMeta.shortLabel}
                </span>
              </button>

              {activeTool !== 'select' && (
                <button
                  type="button"
                  onClick={() => setActiveTool('select')}
                  aria-label="退出当前工具回到选择"
                  className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}

              {(canUndo || canRedo) && (
                <>
                  <div className="h-4 w-px bg-[var(--wms-border)]" />
                  <button
                    type="button"
                    onClick={undo}
                    disabled={!canUndo}
                    aria-label="撤销"
                    className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--wms-text)] disabled:opacity-35"
                  >
                    <Undo2 className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={redo}
                    disabled={!canRedo}
                    aria-label="重做"
                    className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--wms-text)] disabled:opacity-35"
                  >
                    <Redo2 className="h-3.5 w-3.5" />
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      )}
    </>
  );
}
