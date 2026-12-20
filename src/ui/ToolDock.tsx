/**
 * World Map Studio — Bottom Floating Tool Dock (`ToolDock.tsx`)
 *
 * Strictly <= 6 core tools + Undo/Redo, plus a contextual floating strip
 * that appears ONLY when a creation or brush tool is active.
 */

import {
  Hand,
  MapPinPlus,
  Mountain,
  MousePointer2,
  Paintbrush,
  Plus,
  Redo2,
  Route,
  StickyNote,
  Undo2,
  X,
} from 'lucide-react';
import {
  ALL_ROUTE_KINDS,
  ALL_SETTLEMENT_KINDS,
  type BiomeId,
  type RouteKind,
  type SettlementKind,
} from '../schema';
import {
  REALM_COLOR_PALETTE,
  type AnnotationPresetKind,
  type StudioTool,
  type UseMapStudioReturn,
} from '../state';
import {
  PAINTABLE_BIOMES,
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
    isReadOnly,
    leftPanelOpen,
    panelsHidden,
    selection,
    activeTool,
    setActiveTool,
    toolSettings,
    updateToolSettings,
    routeDraft,
    setRouteDraft,
    canUndo,
    canRedo,
    undo,
    redo,
    runMutation,
    setSelection,
    showToast,
  } = studio;

  if (isReadOnly || panelsHidden) {
    return null;
  }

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
        },
      },
      { actor: 'user', summary: `建立新势力「${name}」` },
    );
    const createdId = res.affectedEntityIds[0];
    if (createdId) {
      updateToolSettings({ realmBrushTargetId: createdId });
      setSelection({ layer: 'realms', entityId: createdId });
      showToast(`已创建「${name}」，可直接在地图上涂抹疆域`, 'success');
    }
  };

  const dockHorizontalBounds =
    leftPanelOpen && selection
      ? 'inset-x-0 md:left-[304px] md:right-[304px]'
      : leftPanelOpen
        ? 'inset-x-0 md:left-[304px] md:right-0'
        : selection
          ? 'inset-x-0 md:left-0 md:right-[304px]'
          : 'inset-x-0';

  return (
    <div
      className={`pointer-events-none fixed bottom-[74px] z-20 max-w-full flex-col items-center gap-2 px-2 sm:px-3 md:bottom-4 ${
        hiddenOnMobile ? 'hidden md:flex' : 'flex'
      } ${dockHorizontalBounds}`}
    >
      {/* Contextual Sub-Bar (visible only for non-select active tools) */}
      {activeTool !== 'select' && (
        <div className="wms-glass-elevated pointer-events-auto flex max-w-full flex-wrap items-center justify-center gap-1.5 rounded-2xl px-2.5 py-1.5 text-[13px] text-[var(--wms-text)] sm:gap-2.5 sm:px-4 sm:py-2">
          {activeTool === 'settlement' && (
            <>
              <span className="shrink-0 whitespace-nowrap text-[var(--wms-text-muted)]">
                聚落类型
              </span>
              <div className="flex flex-wrap items-center justify-center gap-1">
                {ALL_SETTLEMENT_KINDS.map((kind: SettlementKind) => (
                  <button
                    key={kind}
                    type="button"
                    onClick={() => updateToolSettings({ settlementKind: kind })}
                    className={`shrink-0 whitespace-nowrap rounded-lg px-2 py-1 text-[13px] transition-colors sm:px-2.5 ${
                      toolSettings.settlementKind === kind
                        ? 'bg-[var(--wms-accent)] font-medium text-[var(--wms-accent-text)]'
                        : 'hover:bg-[var(--wms-surface-hover)]'
                    }`}
                  >
                    {SETTLEMENT_KIND_LABELS[kind]}
                  </button>
                ))}
              </div>
            </>
          )}

          {activeTool === 'route' && (
            <>
              <span className="shrink-0 whitespace-nowrap text-[var(--wms-text-muted)]">
                线路类型
              </span>
              <div className="flex flex-wrap items-center justify-center gap-1">
                {ALL_ROUTE_KINDS.map((kind: RouteKind) => (
                  <button
                    key={kind}
                    type="button"
                    onClick={() => updateToolSettings({ routeKind: kind })}
                    className={`shrink-0 whitespace-nowrap rounded-lg px-2 py-1 text-[13px] transition-colors sm:px-2.5 ${
                      toolSettings.routeKind === kind
                        ? 'bg-[var(--wms-accent)] font-medium text-[var(--wms-accent-text)]'
                        : 'hover:bg-[var(--wms-surface-hover)]'
                    }`}
                  >
                    {ROUTE_KIND_LABELS[kind]}
                  </button>
                ))}
              </div>
              <span className="hidden whitespace-nowrap text-[var(--wms-text-muted)] sm:inline">
                {routeDraft
                  ? `已选起点「${routeDraft.fromLabel}」，点击终点完成修筑`
                  : '依次点击起止城镇或画布'}
              </span>
              {routeDraft && (
                <button
                  type="button"
                  onClick={() => setRouteDraft(null)}
                  className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-2 py-1 text-[13px] text-[var(--wms-danger)] hover:bg-[var(--wms-danger-soft)]"
                >
                  <X className="h-3.5 w-3.5" />
                  取消
                </button>
              )}
            </>
          )}

          {activeTool === 'annotation' && (
            <>
              <span className="shrink-0 whitespace-nowrap text-[var(--wms-text-muted)]">
                标注样式
              </span>
              <div className="flex flex-wrap items-center justify-center gap-1">
                {ANNOTATION_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => updateToolSettings({ annotationPreset: preset.id })}
                    className={`shrink-0 whitespace-nowrap rounded-lg px-2 py-1 text-[13px] transition-colors sm:px-2.5 ${
                      toolSettings.annotationPreset === preset.id
                        ? 'bg-[var(--wms-accent)] font-medium text-[var(--wms-accent-text)]'
                        : 'hover:bg-[var(--wms-surface-hover)]'
                    }`}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </>
          )}

          {activeTool === 'terrain' && (
            <>
              <div className="flex flex-wrap items-center justify-center gap-1">
                {(
                  [
                    { id: 'raise', label: '抬升陆地' },
                    { id: 'lower', label: '下沉成海' },
                    { id: 'set_biome', label: '地貌生态' },
                  ] as const
                ).map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => updateToolSettings({ terrainBrushMode: m.id })}
                    className={`shrink-0 whitespace-nowrap rounded-lg px-2 py-1 text-[13px] transition-colors sm:px-2.5 ${
                      toolSettings.terrainBrushMode === m.id
                        ? 'bg-[var(--wms-accent)] font-medium text-[var(--wms-accent-text)]'
                        : 'hover:bg-[var(--wms-surface-hover)]'
                    }`}
                  >
                    {m.label}
                  </button>
                ))}
              </div>

              {toolSettings.terrainBrushMode === 'set_biome' && (
                <select
                  aria-label="选择绘制生态地貌"
                  value={toolSettings.terrainBrushBiome}
                  onChange={(e) =>
                    updateToolSettings({ terrainBrushBiome: e.target.value as BiomeId })
                  }
                  className="max-w-full shrink-0 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2 py-1 text-[13px] text-[var(--wms-text)] outline-none"
                >
                  {PAINTABLE_BIOMES.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.label}
                    </option>
                  ))}
                </select>
              )}

              <div className="flex shrink-0 items-center gap-1.5 pl-0.5 pr-0.5 sm:gap-2 sm:pl-1">
                <span className="shrink-0 whitespace-nowrap text-[var(--wms-text-muted)]">
                  笔刷
                </span>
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
                  className="wms-range w-20 shrink-0 sm:w-24"
                />
                <span className="min-w-[26px] shrink-0 whitespace-nowrap text-right font-mono text-[13px] text-[var(--wms-text-muted)] sm:min-w-[28px]">
                  {toolSettings.terrainBrushRadius}
                </span>
              </div>

              {/* Mobile touch Pan vs Draw lock */}
              <button
                type="button"
                onClick={() =>
                  updateToolSettings({ touchDrawLocked: !toolSettings.touchDrawLocked })
                }
                className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border px-2 py-1 text-[13px] sm:px-2.5 md:hidden ${
                  toolSettings.touchDrawLocked
                    ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)] font-medium text-[var(--wms-accent)]'
                    : 'border-[var(--wms-border)] text-[var(--wms-text-muted)]'
                }`}
              >
                <Hand className="h-3.5 w-3.5" />
                {toolSettings.touchDrawLocked ? '单指绘制中' : '单指平移中'}
              </button>
            </>
          )}

          {activeTool === 'realm' && (
            <>
              <div className="wms-scroll flex max-w-full items-center gap-1 overflow-x-auto sm:max-w-[340px]">
                {doc.layers.realms.map((realm) => {
                  const selected = toolSettings.realmBrushTargetId === realm.id;
                  return (
                    <button
                      key={realm.id}
                      type="button"
                      onClick={() => updateToolSettings({ realmBrushTargetId: realm.id })}
                      className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border px-2 py-1 text-[13px] transition-colors sm:px-2.5 ${
                        selected
                          ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)] font-medium'
                          : 'border-transparent hover:bg-[var(--wms-surface-hover)]'
                      }`}
                    >
                      <span
                        className="h-2.5 w-2.5 shrink-0 rounded-full"
                        style={{ backgroundColor: realm.color }}
                      />
                      <span className="max-w-[92px] truncate">{realm.name}</span>
                    </button>
                  );
                })}
                <button
                  type="button"
                  onClick={() => updateToolSettings({ realmBrushTargetId: null })}
                  className={`shrink-0 whitespace-nowrap rounded-lg border px-2 py-1 text-[13px] transition-colors sm:px-2.5 ${
                    toolSettings.realmBrushTargetId === null
                      ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)] font-medium'
                      : 'border-transparent text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)]'
                  }`}
                >
                  无主之地
                </button>
              </div>

              <button
                type="button"
                onClick={handleCreateNewRealm}
                className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2 py-1 text-[13px] font-medium hover:bg-[var(--wms-surface-hover)] sm:px-2.5"
              >
                <Plus className="h-3.5 w-3.5" />
                新建势力
              </button>

              <div className="flex shrink-0 items-center gap-1.5 pl-0.5 pr-0.5 sm:gap-2 sm:pl-1">
                <span className="shrink-0 whitespace-nowrap text-[var(--wms-text-muted)]">
                  笔刷
                </span>
                <input
                  type="range"
                  aria-label="势力画笔半径"
                  min={22}
                  max={130}
                  step={4}
                  value={toolSettings.realmBrushRadius}
                  onChange={(e) =>
                    updateToolSettings({ realmBrushRadius: Number(e.target.value) })
                  }
                  className="wms-range w-20 shrink-0 sm:w-24"
                />
                <span className="min-w-[26px] shrink-0 whitespace-nowrap text-right font-mono text-[13px] text-[var(--wms-text-muted)] sm:min-w-[28px]">
                  {toolSettings.realmBrushRadius}
                </span>
              </div>

              <button
                type="button"
                onClick={() =>
                  updateToolSettings({ touchDrawLocked: !toolSettings.touchDrawLocked })
                }
                className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border px-2 py-1 text-[13px] sm:px-2.5 md:hidden ${
                  toolSettings.touchDrawLocked
                    ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)] font-medium text-[var(--wms-accent)]'
                    : 'border-[var(--wms-border)] text-[var(--wms-text-muted)]'
                }`}
              >
                <Hand className="h-3.5 w-3.5" />
                {toolSettings.touchDrawLocked ? '单指绘制中' : '单指平移中'}
              </button>
            </>
          )}
        </div>
      )}

      {/* Main Floating Tool Island (zero overflow from 320px narrow phones to 1440px+ desktop) */}
      <nav
        aria-label="地图编辑工具栏"
        className="wms-glass wms-scroll pointer-events-auto flex max-w-full items-center gap-0.5 overflow-x-auto rounded-2xl p-1 sm:gap-1 sm:p-1.5"
      >
        {CORE_TOOLS.map((tool) => {
          const Icon = tool.icon;
          const active = activeTool === tool.id;
          return (
            <button
              key={tool.id}
              type="button"
              onClick={() => setActiveTool(tool.id)}
              aria-label={`${tool.label} (${tool.shortcut})`}
              aria-pressed={active}
              title={`${tool.label} (快捷键 ${tool.shortcut})`}
              className={`flex h-9 w-8 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl px-0 text-[13px] font-medium transition-all min-[380px]:h-10 min-[380px]:w-9 sm:w-auto sm:min-w-[40px] sm:px-2.5 ${
                active
                  ? 'bg-[var(--wms-accent)] text-[var(--wms-accent-text)] shadow-xs'
                  : 'text-[var(--wms-text)] hover:bg-[var(--wms-surface-hover)]'
              }`}
            >
              <Icon className="h-4 w-4 shrink-0" />
              <span className="hidden lg:inline">{tool.shortLabel}</span>
            </button>
          );
        })}

        <div className="mx-0.5 h-5 w-px shrink-0 bg-[var(--wms-border)] sm:mx-1" />

        <button
          type="button"
          onClick={undo}
          disabled={!canUndo}
          aria-label="撤销 (Ctrl+Z)"
          title="撤销上一步 (Ctrl+Z)"
          className="flex h-9 w-8 shrink-0 items-center justify-center rounded-xl text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)] disabled:opacity-35 min-[380px]:h-10 min-[380px]:w-9 sm:w-10"
        >
          <Undo2 className="h-4 w-4" />
        </button>

        <button
          type="button"
          onClick={redo}
          disabled={!canRedo}
          aria-label="重做 (Ctrl+Y)"
          title="重做 (Ctrl+Y / Ctrl+Shift+Z)"
          className="flex h-9 w-8 shrink-0 items-center justify-center rounded-xl text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)] disabled:opacity-35 min-[380px]:h-10 min-[380px]:w-9 sm:w-10"
        >
          <Redo2 className="h-4 w-4" />
        </button>
      </nav>
    </div>
  );
}
