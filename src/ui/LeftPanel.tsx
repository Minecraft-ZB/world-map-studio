/**
 * World Map Studio — On-Demand Generate Drawer & Layers/Entity Quick Search Drawer (`LeftPanel.tsx`)
 *
 * Replaces the permanently open 288px left sidebar so desktop first-screen map visibility >= 85%:
 * - `GenerateDrawer`: Opens on demand from TopBar "新建 / 重塑底图", auto-collapses after generation CTA.
 * - `LayersSearchDrawer`: Collapsed by default, opens via TopBar or `Ctrl+K` / `Cmd+K`.
 *   Upper section: compact layer visibility switches.
 *   Lower section: real-time entity quick search directory (Settlements, Realms, Routes, Regions)
 *   that immediately flies the camera (`focusEntity`) and selects the entity on click or Enter.
 *
 * Exports `GenerateTabContent`, `LayersTabContent`, and `LayersAndSearchContent` for `MobileSheet`.
 */

import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import {
  BookOpen,
  Building2,
  ChevronDown,
  ChevronRight,
  Compass,
  Dices,
  Eye,
  EyeOff,
  FileUp,
  Flag,
  GitBranch,
  Globe2,
  Image as ImageIcon,
  Landmark,
  Layers,
  Map as MapIcon,
  MapPin,
  Mountain,
  Route,
  Ruler,
  Search,
  Sparkles,
  Trash2,
  Upload,
  Wand2,
  X,
  Zap,
} from 'lucide-react';
import { queryWorldbookForCity } from '../adapters';
import { computeTotalMapMetrics } from '../engine';
import { shouldRenderReliefStamps } from '../renderer';
import {
  createDefaultGeneratorParams,
  ALL_CONTINENT_TEMPLATES,
  ALL_ERA_PRESET_IDS,
  ALL_ROAD_DENSITY_TIERS,
  type ContinentTemplate,
  type EraPresetId,
  type GeneratorParams,
  type MapNodeStub,
  type RoadDensityTier,
} from '../schema';
import {
  collectOtherOverworldSettlementNames,
  generateRandomSeed,
  hasDocumentManualEdits,
  type BackdropImportMode,
  type GenerateDrawerTab,
  type LayersDrawerTab,
  type UseMapStudioReturn,
} from '../state';
import {
  BACKDROP_IMPORT_MODE_LABELS,
  CONTINENT_TEMPLATE_LABELS,
  ERA_PRESET_LABELS,
  GRID_DENSITY_PRESETS,
  LAYER_LABELS,
  MAP_SCALE_LABELS,
  OPTIONAL_GEO_LAYER_DEFAULTS,
  OPTIONAL_GEO_LAYER_LABELS,
  REALM_TYPE_LABELS,
  REGION_KIND_LABELS,
  ROAD_DENSITY_LABELS,
  ROUTE_KIND_LABELS,
  ROUTE_STATUS_LABELS,
  SETTLEMENT_KIND_LABELS,
  STREET_STYLE_LABELS,
  formatBytesZh,
  formatScaleRatioZh,
} from './labelsZh';
import { formatDistanceWithUnitZh } from './ScaleCalibratePopover';

interface LeftPanelProps {
  studio: UseMapStudioReturn;
}

type SearchCategory =
  | 'all'
  | 'settlements'
  | 'realms'
  | 'provinces'
  | 'routes'
  | 'regions';

interface QuickSearchEntry {
  id: string;
  layer: 'settlements' | 'realms' | 'provinces' | 'routes' | 'regions';
  name: string;
  subtitle: string;
  searchText: string;
  colorDot?: string;
  zLayerId?: string;
}

type WorldMode = 'random' | 'book' | 'joint';

type HydrologyModel = NonNullable<GeneratorParams['hydrologyModel']>;

function HydrologyPicker({ value = 'classic', disabled, onChange }: {
  value?: HydrologyModel;
  disabled: boolean;
  onChange: (model: HydrologyModel) => void;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="font-medium text-[var(--wms-text-muted)]">水系推演</span>
      <div className="grid grid-cols-2 gap-1.5" role="group" aria-label="地形与水系">
        {(['classic', 'relief'] as const).map(model => (
          <button type="button" key={model} disabled={disabled} aria-pressed={value === model}
            className={'rounded-lg border px-2 py-2 text-xs ' + (value === model
              ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)] text-[var(--wms-accent)]'
              : 'border-[var(--wms-border)]')}
            onClick={() => { if (value !== model) onChange(model); }}>
            {model === 'classic' ? '经典水系' : '地形与融雪'}
          </button>
        ))}
      </div>
    </div>
  );
}

function WorldbookGeoEmpowerCard({ studio, mode, seed, hydrologyModel, onHydrologyChange, onDone }: {
  hydrologyModel?: HydrologyModel;
  onHydrologyChange?: (model: HydrologyModel) => void;
  studio: UseMapStudioReturn;
  mode?: Exclude<WorldMode, 'random'>;
  seed?: string;
  onDone?: () => void;
}) {
  const {
    isReadOnly,
    activeBackdrop,
    mountedWorldbook,
    mountWorldbookFile,
    clearMountedWorldbook,
    applyMountedWorldbookToWorld,
  } = studio;
  const wbFileInputRef = useRef<HTMLInputElement | null>(null);
  const [forceSculptOnBackdrop, setForceSculptOnBackdrop] = useState(false);
  const artRef = useRef<HTMLInputElement | null>(null);
  const [art, setArt] = useState<File>();
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [loading, setLoading] = useState(false);
  const ready = !loading && !busy && !!mountedWorldbook?.anchors.length && (mode !== 'joint' || !!art);
  const run = async () => {
    if (!ready) return;
    if (!confirm && (studio.hasManualEdits || studio.atlasManifest.nodes[studio.activeNodeId]?.parentNodeId)) {
      setConfirm(true);
      return;
    }
    setConfirm(false);
    setBusy(true);
    try {
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      if (await studio.rebuildWorld(seed ?? '', mode === 'joint' ? art : undefined, hydrologyModel ?? 'classic')) onDone?.();
    } finally {
      setBusy(false);
    }
  };

  if (isReadOnly) return null;

  const bc = mountedWorldbook?.bucketCounts;
  const safeBackdropMode = Boolean(activeBackdrop) && !forceSculptOnBackdrop;

  return (
    <div className="flex flex-col gap-2.5 rounded-2xl border border-[var(--wms-border-strong)] bg-[var(--wms-surface-elevated)] p-3">
      <input
        ref={wbFileInputRef}
        type="file"
        accept=".json,.txt,.md,application/json,text/plain"
        aria-label="导入世界书文件用于地形与城池赋能"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) {
            setConfirm(false);
            setLoading(true);
            void mountWorldbookFile(f).finally(() => setLoading(false));
          }
          e.currentTarget.value = '';
        }}
      />

      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--wms-text)]">
            <BookOpen className="h-3.5 w-3.5 shrink-0 text-[var(--wms-accent)]" />
            <span>{mode === 'joint' ? '从原图和世界书重建' : mode ? '世界书或外部坐标' : '沿用原画与已有内容'}</span>
          </div>
          <p className="mt-0.5 mb-0 text-[11px] leading-snug text-[var(--wms-text-muted)]">
            {mode === 'joint' ? '用原图识别岸线和冰雪，按书中坐标、归属生成可编辑地图。边界由地势推算。'
              : mode ? '固定地点坐标，拟合海陆和交通。可导入含坐标的世界书或 anchors 坐标 JSON。'
                : '保留现有底图，校准比例尺并补充地点。'}
          </p>
        </div>
        {mountedWorldbook && (
          <button
            type="button"
            disabled={busy || loading}
            onClick={clearMountedWorldbook}
            aria-label="卸载已挂载的世界书"
            title="卸载世界书"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--wms-text-muted)] hover:bg-[var(--wms-danger-soft)] hover:text-[var(--wms-danger)]"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      {mountedWorldbook && bc && (
        <div className="flex flex-col gap-1 rounded-xl border border-[var(--wms-accent)]/35 bg-[var(--wms-accent-soft)]/55 px-2.5 py-2 text-[11.5px]">
          <div className="flex items-center justify-between gap-2">
            <span className="truncate font-semibold text-[var(--wms-accent)]">
              {mountedWorldbook.structured ? '已读取坐标' : '已挂载世界书'} · {mountedWorldbook.entryCount} 条
            </span>
            <span className="max-w-[110px] shrink-0 truncate font-mono text-[10.5px] text-[var(--wms-text-muted)]">
              {mountedWorldbook.sourceName}
            </span>
          </div>
          {!mountedWorldbook.structured && <div className="flex flex-wrap gap-x-2 gap-y-0.5 text-[11px] text-[var(--wms-text-muted)]">
            <span>地形 {bc.terrain}</span>
            <span>政权 {bc.polities}</span>
            <span>城池 {bc.cities}</span>
            <span>地标 {bc.landmarks}</span>
            <span>交通 {bc.transport}</span>
          </div>}
          {mountedWorldbook.anchors.length > 0 && (
            <div className="font-mono text-[10.5px] text-[var(--wms-text-muted)]">
              已解析 {mountedWorldbook.anchors.length} 处坐标锚点 ·{' '}
              {mountedWorldbook.routes.length} 条城际交通
            </div>
          )}
        </div>
      )}

      {mode === 'joint' && (
        <div className="flex flex-col gap-1">
          <input hidden ref={artRef} aria-label="选择联合重建原图" type="file" accept="image/png,image/jpeg,image/webp"
            onChange={e => {
              const file = e.target.files?.[0];
              if (file) { setArt(file); setConfirm(false); }
              e.currentTarget.value = '';
            }} />
          <button type="button" disabled={busy} aria-label="导入联合重建原图" onClick={() => artRef.current?.click()}
            className="flex min-h-10 items-center justify-center gap-2 rounded-xl border border-dashed border-[var(--wms-border-strong)] bg-[var(--wms-surface)] px-2 text-xs font-semibold">
            <ImageIcon className="h-4 w-4 shrink-0" />
            <span className="truncate">{art ? art.name : '选择地图原图'}</span>
          </button>
          <span className="text-[11px] text-[var(--wms-text-muted)]">本机识别 · 海陆色差较大或透明海洋的图效果更好</span>
        </div>
      )}
      {!mode && activeBackdrop && mountedWorldbook && (
        <div className="flex flex-col gap-1.5 rounded-xl border border-amber-500/35 bg-amber-500/10 px-2.5 py-2 text-[11px] leading-snug text-[var(--wms-text)]">
          <div className="font-medium">
            检测到当前画布有底图原画，默认启用原画保护模式（不覆写海陆地形，不自动开启绿色晕染）。
          </div>
          <label className="flex cursor-pointer items-start gap-2 text-[11px] text-[var(--wms-text-muted)]">
            <input
              type="checkbox"
              checked={forceSculptOnBackdrop}
              onChange={(e) => setForceSculptOnBackdrop(e.target.checked)}
              className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--wms-accent)]"
            />
            <span>仍强制用锚点粗雕底层地形（仅限空白测试，会覆盖原画海陆）</span>
          </label>
        </div>
      )}

      <div className="flex flex-col gap-1.5">
        <button
          type="button"
          disabled={busy || loading}
          onClick={() => wbFileInputRef.current?.click()}
          aria-label={mode ? '导入世界书或坐标' : '导入世界书 (.json/.txt)'}
          className="inline-flex min-h-[34px] w-full items-center justify-center gap-1.5 rounded-xl border border-[var(--wms-border-strong)] bg-[var(--wms-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)]"
        >
          <FileUp className="h-3.5 w-3.5 shrink-0 text-[var(--wms-accent)]" />
          {loading ? '正在解析…' : mode ? (mountedWorldbook ? '更换世界书或坐标' : '导入世界书或坐标') :
            mountedWorldbook ? '更换世界书 (.json/.txt)' : '导入世界书 (.json/.txt)'}
        </button>

        {mode && (
          <>
            {onHydrologyChange && <HydrologyPicker value={hydrologyModel} disabled={busy || loading}
              onChange={model => { setConfirm(false); onHydrologyChange(model); }} />}
            {mountedWorldbook && !mountedWorldbook.anchors.length && <span role="status" className="text-xs">未找到坐标。请导入含位置的世界书或坐标文件。</span>}
            {confirm && <p className="text-xs text-[var(--wms-text)]">重建会替换当前地图、子图和章节。需要保留时，请先导出工程。</p>}
            <button type="button" onClick={() => void run()} disabled={!ready}
              className="min-h-10 rounded-xl bg-[var(--wms-accent)] px-3 py-2 text-[13px] font-semibold text-[var(--wms-accent-text)] disabled:opacity-45">
              {busy ? '正在拟合地形、疆域与路网…' : confirm ? '确认替换并重建' : mode === 'joint' ? '联合重建地图' : '按坐标重建地图'}
            </button>
            {confirm && <button type="button" className="text-xs" onClick={() => setConfirm(false)}>取消</button>}
          </>
        )}
        {!mode && mountedWorldbook && (
          <button
            type="button"
            onClick={() =>
              applyMountedWorldbookToWorld({
                forceSculptOnBackdrop: Boolean(activeBackdrop) && forceSculptOnBackdrop,
              })
            }
            aria-label={
              safeBackdropMode
                ? '按原画保护模式赋能（0 费用）'
                : '一键雕刻地形与坐标（0 费用）'
            }
            className="inline-flex min-h-[36px] w-full items-center justify-center gap-1.5 rounded-xl bg-[var(--wms-accent)] px-3 py-1.5 text-[12px] font-semibold text-[var(--wms-accent-text)] shadow-xs transition-opacity hover:opacity-90"
          >
            <Zap className="h-3.5 w-3.5 shrink-0" />
            {safeBackdropMode
              ? '按原画保护模式赋能（0 费用）'
              : '一键雕刻地形与坐标（0 费用）'}
          </button>
        )}
      </div>
    </div>
  );
}

function BackdropImportTabContent({
  studio,
}: {
  studio: UseMapStudioReturn;
}) {
  const {
    document: doc,
    isReadOnly,
    activeBackdrop,
    backdropImportState,
    importBackdropImage,
    updateBackdropConfig,
    removeBackdropImage,
    switchToTracingOverlay,
    openAiExtract,
    aiAutoState,
    openScalePopover,
    setGenerateDrawerOpen,
  } = studio;

  const [importMode, setImportMode] = useState<BackdropImportMode>('clean-canvas');
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const handleFileSelected = (file: File | null | undefined) => {
    if (!file || isReadOnly) return;
    void importBackdropImage(file, {
      mode: importMode,
      autoSwitchTracing: importMode === 'clean-canvas' ? true : undefined,
    });
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragOver(false);
    const file = e.dataTransfer.files?.[0];
    handleFileSelected(file);
  };

  const isBusy =
    backdropImportState.stage === 'reading' ||
    backdropImportState.stage === 'overview' ||
    backdropImportState.stage === 'tiling';

  const stageLabel =
    backdropImportState.stage === 'reading'
      ? '步骤 1/3 · 正在读取原图信息...'
      : backdropImportState.stage === 'overview'
        ? '步骤 2/3 · 秒出高清概览预览...'
        : backdropImportState.stage === 'tiling'
          ? '步骤 3/3 · 后台静默切片 512px 瓦片金字塔...'
          : backdropImportState.stage === 'done'
            ? '高清原图与瓦片金字塔已就绪'
            : '';

  const isTracingTheme = doc.view.themeId === 'tracing-overlay';
  const calibratedUnits =
    activeBackdrop?.calibratedUnitsPerLogicalUnit ??
    doc.coordinateSystem.scale.unitsPerLogicalUnit;
  const scaleUnitLabel =
    doc.coordinateSystem.scale.units === 'm'
      ? 'm'
      : doc.coordinateSystem.scale.units === 'km'
        ? 'km'
        : doc.coordinateSystem.scale.units === 'mi'
          ? 'mi'
          : '里格';
  const backdropTotalMetrics = useMemo(
    () =>
      computeTotalMapMetrics(
        doc.coordinateSystem.width,
        doc.coordinateSystem.height,
        doc.coordinateSystem.scale,
      ),
    [
      doc.coordinateSystem.height,
      doc.coordinateSystem.scale,
      doc.coordinateSystem.width,
    ],
  );

  return (
    <div className="flex flex-col gap-3.5 text-[13px] text-[var(--wms-text)]">
      {/* Hidden native file input (accepts large PNG/JPG/WebP/AVIF with zero size blocking) */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/avif,.avif,image/*"
        aria-label="选择本地地图原图文件"
        className="hidden"
        onChange={(e) => {
          handleFileSelected(e.target.files?.[0]);
          e.currentTarget.value = '';
        }}
      />

      {/* Two-Option Backdrop Import Mode Selector */}
      {!isReadOnly && (
        <div
          role="radiogroup"
          aria-label="选择底图导入方式"
          className="flex flex-col gap-1.5"
        >
          <span className="text-[12px] font-medium text-[var(--wms-text-muted)]">
            导入方式
          </span>
          {(
            ['clean-canvas', 'replace-only'] as const
          ).map((modeKey) => {
            const info = BACKDROP_IMPORT_MODE_LABELS[modeKey];
            const selected = importMode === modeKey;
            return (
              <button
                key={modeKey}
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => setImportMode(modeKey)}
                className={`flex items-start gap-2.5 rounded-xl border p-2.5 text-left transition-colors ${
                  selected
                    ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)]'
                    : 'border-[var(--wms-border)] bg-[var(--wms-surface)] hover:bg-[var(--wms-surface-hover)]'
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border-2 ${
                    selected
                      ? 'border-[var(--wms-accent)]'
                      : 'border-[var(--wms-border-strong)]'
                  }`}
                >
                  {selected && (
                    <span className="h-2 w-2 rounded-full bg-[var(--wms-accent)]" />
                  )}
                </span>
                <span className="min-w-0 flex-1">
                  <span
                    className={`block text-[12.5px] font-semibold leading-snug ${
                      selected ? 'text-[var(--wms-accent)]' : 'text-[var(--wms-text)]'
                    }`}
                  >
                    {info.title}
                    {modeKey === 'clean-canvas' ? '（推荐）' : ''}
                  </span>
                  <span className="mt-0.5 block text-[11.5px] leading-snug text-[var(--wms-text-muted)]">
                    {info.desc}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* Drag & Drop / File Picker Zone */}
      <div
        onDragOver={(e) => {
          e.preventDefault();
          if (!isReadOnly) setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={handleDrop}
        className={`flex flex-col items-center gap-2.5 rounded-2xl border-2 border-dashed p-4 text-center transition-colors ${
          dragOver
            ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)]'
            : 'border-[var(--wms-border)] bg-[var(--wms-surface)]'
        }`}
      >
        <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[var(--wms-accent-soft)] text-[var(--wms-accent)]">
          <ImageIcon className="h-5 w-5" />
        </div>
        <div>
          <div className="font-semibold text-[var(--wms-text)]">
            拖放或选择现成地图图片
          </div>
          <p className="mt-1 mb-0 text-[12px] leading-relaxed text-[var(--wms-text-muted)]">
            支持 70MB+ 超高清 PNG / JPG / WebP / AVIF，首帧 1:1 原图直绘零等待，后台多线程静默切片 512px 瓦片。
          </p>
        </div>
        {!isReadOnly && (
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            aria-label="选择本地图片作为地图底图"
            className="inline-flex min-h-[38px] items-center justify-center gap-1.5 rounded-xl bg-[var(--wms-accent)] px-4 py-1.5 text-[13px] font-medium text-[var(--wms-accent-text)] transition-opacity hover:opacity-90"
          >
            <Upload className="h-4 w-4 shrink-0" />
            {activeBackdrop
              ? importMode === 'clean-canvas'
                ? '选择新图并建干净画布'
                : '选择图片替换底图'
              : '选择图片文件'}
          </button>
        )}
      </div>

      {/* Lightweight 3-Stage Ingestion Progress */}
      {backdropImportState.stage !== 'idle' && (
        <div className="flex flex-col gap-1.5 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] p-3">
          <div className="flex items-center justify-between gap-2 text-[12px]">
            <span className="truncate font-medium text-[var(--wms-text)]">
              {backdropImportState.stage === 'error'
                ? '底图导入失败'
                : stageLabel}
            </span>
            {backdropImportState.stage !== 'error' && (
              <span className="shrink-0 font-mono text-[11px] text-[var(--wms-accent)]">
                {Math.round(backdropImportState.percent)}%
              </span>
            )}
          </div>
          {backdropImportState.stage === 'error' ? (
            <p className="m-0 text-[12px] text-[var(--wms-danger)]">
              {backdropImportState.error ?? '无法解析该图片文件'}
            </p>
          ) : (
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--wms-surface-hover)]">
              <div
                className="h-full rounded-full bg-[var(--wms-accent)] transition-[width] duration-200"
                style={{
                  width: `${Math.max(4, Math.min(100, backdropImportState.percent))}%`,
                }}
              />
            </div>
          )}
          {isBusy && backdropImportState.fileName && (
            <div className="truncate text-[11px] text-[var(--wms-text-muted)]">
              {backdropImportState.fileName}（可立即在画布上标注，切片在后台完成）
            </div>
          )}
        </div>
      )}

      {/* Active Backdrop Controls */}
      {activeBackdrop && (
        <div className="flex flex-col gap-3 rounded-2xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] p-3">
          <div className="flex items-center justify-between gap-2 border-b border-[var(--wms-border)] pb-2">
            <div className="min-w-0">
              <div className="text-[12px] font-semibold text-[var(--wms-text)]">
                当前底图参数
              </div>
              <div className="mt-0.5 font-mono text-[11px] text-[var(--wms-text-muted)]">
                {activeBackdrop.width} × {activeBackdrop.height} ·{' '}
                {formatBytesZh(activeBackdrop.byteSize)}
                {activeBackdrop.tilePyramid ? ' · 瓦片就绪' : ''}
              </div>
            </div>
            {!isReadOnly && (
              <button
                type="button"
                onClick={removeBackdropImage}
                aria-label="移除当前底图图片"
                title="移除底图"
                className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg bg-[var(--wms-danger-soft)] px-2 text-[12px] font-medium text-[var(--wms-danger)] hover:opacity-90"
              >
                <Trash2 className="h-3.5 w-3.5" />
                移除
              </button>
            )}
          </div>

          <SliderField
            id="wms-backdrop-opacity"
            label="底图透明度"
            valueDisplay={`${Math.round(activeBackdrop.opacity * 100)}%`}
            min={0.1}
            max={1}
            step={0.02}
            value={activeBackdrop.opacity}
            disabled={isReadOnly}
            onChange={(v) => updateBackdropConfig({ opacity: v })}
            onCommit={(v) => updateBackdropConfig({ opacity: v })}
          />

          <SliderField
            id="wms-backdrop-brightness"
            label="底图明暗度"
            valueDisplay={`${Math.round(activeBackdrop.brightness * 100)}%`}
            min={0.4}
            max={1.4}
            step={0.05}
            value={activeBackdrop.brightness}
            disabled={isReadOnly}
            onChange={(v) => updateBackdropConfig({ brightness: v })}
            onCommit={(v) => updateBackdropConfig({ brightness: v })}
          />

          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="wms-backdrop-scale"
                className="text-[13px] text-[var(--wms-text)]"
              >
                比例尺校准（1 格 =）
              </label>
              <span className="font-mono text-[12px] text-[var(--wms-text-muted)]">
                {calibratedUnits} {scaleUnitLabel}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <input
                id="wms-backdrop-scale"
                type="range"
                aria-label="比例尺校准滑杆"
                min={0.05}
                max={20}
                step={0.05}
                value={Math.min(20, Math.max(0.05, calibratedUnits))}
                disabled={isReadOnly}
                onChange={(e) =>
                  updateBackdropConfig({
                    calibratedUnitsPerLogicalUnit: parseFloat(e.target.value),
                  })
                }
                className="wms-range flex-1"
              />
              <input
                type="number"
                aria-label="比例尺校准数值"
                min={0.01}
                step={0.1}
                disabled={isReadOnly}
                value={calibratedUnits}
                onChange={(e) => {
                  const val = parseFloat(e.target.value);
                  if (Number.isFinite(val) && val > 0) {
                    updateBackdropConfig({
                      calibratedUnitsPerLogicalUnit: val,
                    });
                  }
                }}
                className="w-[68px] shrink-0 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface)] px-2 py-1 text-right font-mono text-[12px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
              />
            </div>
            <button
              type="button"
              onClick={() => {
                setGenerateDrawerOpen(false);
                openScalePopover();
              }}
              aria-label="打开世界大小与两点定尺校准弹窗"
              className="mt-0.5 inline-flex min-h-[34px] w-full items-center justify-between gap-2 rounded-xl border border-[var(--wms-border-strong)] bg-[var(--wms-surface)] px-2.5 py-1.5 text-[12px] font-medium text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)]"
            >
              <span className="inline-flex items-center gap-1.5">
                <Ruler className="h-3.5 w-3.5 shrink-0 text-[var(--wms-accent)]" />
                <span>世界大小 / 两点定尺校准</span>
              </span>
              <span className="font-mono text-[11px] text-[var(--wms-accent)]">
                宽 {formatDistanceWithUnitZh(backdropTotalMetrics.totalWidth, backdropTotalMetrics.units)}
              </span>
            </button>
          </div>

          {/* One-click Tracing Overlay Style Switch */}
          <button
            type="button"
            onClick={switchToTracingOverlay}
            aria-label="一键切换透明描图风"
            className={`inline-flex min-h-[38px] w-full items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-[13px] font-medium transition-colors ${
              isTracingTheme
                ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)] text-[var(--wms-accent)]'
                : 'border-[var(--wms-border-strong)] bg-[var(--wms-surface)] text-[var(--wms-text)] hover:bg-[var(--wms-surface-hover)]'
            }`}
          >
            <Wand2 className="h-4 w-4 shrink-0" />
            {isTracingTheme ? '已启用透明描图风（忠实透出原画）' : '一键切换透明描图风'}
          </button>

          {/* Prominent Primary Action Card: Full-Auto AI Map Extraction */}
          {!isReadOnly && (
            <div className="flex flex-col gap-2 rounded-2xl border border-[var(--wms-accent)]/55 bg-[var(--wms-accent-soft)]/70 p-3">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-[13px] font-semibold text-[var(--wms-accent)]">
                    <Sparkles className="h-4 w-4 shrink-0" />
                    <span>✨ AI 全自动识图</span>
                  </div>
                  <p className="mt-1 mb-0 text-[11.5px] leading-snug text-[var(--wms-text-muted)]">
                    {aiAutoState.running
                      ? `正在识图（${aiAutoState.progress?.completedSteps ?? 0}/${aiAutoState.progress?.totalSteps ?? 1} 块），画布正在实时生成...`
                      : '自动识别国家疆域、二级行省、城镇与弯曲路网，支持 1:1 原图无损分块与单步撤销。'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setGenerateDrawerOpen(false);
                  openAiExtract();
                }}
                aria-label="打开 AI 全自动识图"
                className="inline-flex min-h-[40px] w-full items-center justify-center gap-1.5 rounded-xl bg-[var(--wms-accent)] px-3 py-2 text-[13px] font-semibold text-[var(--wms-accent-text)] shadow-xs transition-opacity hover:opacity-90"
              >
                <Sparkles className="h-4 w-4 shrink-0" />
                {aiAutoState.running ? '查看全自动识图进度' : '✨ AI 全自动识图'}
              </button>
            </div>
          )}
        </div>
      )}

      {/* Direct World Size & Scale Entry (also reachable before importing a backdrop) */}
      {!activeBackdrop && !isReadOnly && (
        <button
          type="button"
          onClick={() => {
            setGenerateDrawerOpen(false);
            openScalePopover();
          }}
          aria-label="调整世界大小与比例尺"
          className="flex min-h-[38px] w-full items-center justify-between gap-2 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-3 py-2 text-[12px] font-medium text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)]"
        >
          <span className="inline-flex items-center gap-1.5">
            <Ruler className="h-3.5 w-3.5 shrink-0 text-[var(--wms-accent)]" />
            <span>世界大小与比例尺</span>
          </span>
          <span className="font-mono text-[11px] text-[var(--wms-accent)]">
            宽 {formatDistanceWithUnitZh(backdropTotalMetrics.totalWidth, backdropTotalMetrics.units)}
          </span>
        </button>
      )}
    </div>
  );
}

export function GenerateTabContent({
  studio,
  onAfterGenerate,
}: {
  studio: UseMapStudioReturn;
  onAfterGenerate?: () => void;
}) {
  const {
    document: doc,
    scene,
    eraPreset,
    setEraPreset,
    activeBackdrop,
    hasManualEdits,
    isReadOnly,
    requestRegenerate,
    rerollStreetLayout,
    openCityBlueprintModal,
    requestReplaceCityBackdrop,
    openScalePopover,
    setGenerateDrawerOpen,
    mountedWorldbook,
    mountWorldbookFile,
    rebuildCurrentCityFromWorldbook,
    activeParentSettlementName,
    atlasManifest,
    activeNodeId,
    nodesById,
    getNodeDocument,
    atlasBreadcrumb,
    navigateToAtlasNode,
  } = studio;

  const isCitySubMap =
    Boolean(scene.streetLayout) ||
    (doc.scaleKind !== undefined && doc.scaleKind !== 'world');

  const cityWbFileInputRef = useRef<HTMLInputElement | null>(null);
  const cityWbQuery = useMemo(() => {
    if (!isCitySubMap || !mountedWorldbook) return null;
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
    return queryWorldbookForCity(mountedWorldbook, doc.meta.title, {
      parentSettlementName: activeParentSettlementName ?? undefined,
      excludeSettlementNames,
    });
  }, [
    activeNodeId,
    activeParentSettlementName,
    atlasManifest.nodes,
    doc.meta.title,
    getNodeDocument,
    isCitySubMap,
    mountedWorldbook,
    nodesById,
  ]);

  const [worldMode, setWorldMode] = useState<WorldMode>(() =>
    doc.meta.tags.includes('map-reconstruction') ? 'joint' :
      doc.meta.tags.includes('coordinate-reconstruction') ? 'book' : 'random');
  const [entryTab, setEntryTab] = useState<GenerateDrawerTab>(() =>
    activeBackdrop ? 'backdrop' : 'generate',
  );
  const prevCityBackdropHashRef = useRef<string | null>(activeBackdrop?.hash ?? null);
  useEffect(() => {
    const nextHash = activeBackdrop?.hash ?? null;
    if (nextHash && nextHash !== prevCityBackdropHashRef.current) {
      setEntryTab('backdrop');
    }
    prevCityBackdropHashRef.current = nextHash;
  }, [activeBackdrop?.hash]);
  const streetReplaceInputRef = useRef<HTMLInputElement | null>(null);
  const [seedInput, setSeedInput] = useState<string>(doc.generator.seed);
  const [params, setParams] = useState<GeneratorParams>({
    ...doc.generator.params,
  });

  const currentMapMetrics = useMemo(
    () =>
      computeTotalMapMetrics(
        doc.coordinateSystem.width,
        doc.coordinateSystem.height,
        doc.coordinateSystem.scale,
      ),
    [
      doc.coordinateSystem.height,
      doc.coordinateSystem.scale,
      doc.coordinateSystem.width,
    ],
  );

  useEffect(() => {
    setSeedInput(doc.generator.seed);
    setParams(doc.meta.tags.some(t => t.endsWith('-reconstruction')) ?
      { ...createDefaultGeneratorParams(), hydrologyModel: doc.generator.params.hydrologyModel ?? 'classic' } :
      { ...doc.generator.params });
  }, [doc.generator.seed, doc.generator.params, doc.meta.tags]);

  const isBlankOcean = params.template === 'blank-ocean';

  const hasUnappliedDiff =
    seedInput.trim() !== doc.generator.seed ||
    params.template !== doc.generator.params.template ||
    params.cellCount !== doc.generator.params.cellCount ||
    Math.abs(params.seaLevel - doc.generator.params.seaLevel) > 1e-3 ||
    Math.abs(params.roughness - doc.generator.params.roughness) > 1e-3 ||
    Math.abs(params.moisture - doc.generator.params.moisture) > 1e-3 ||
    (params.hydrologyModel ?? 'classic') !== (doc.generator.params.hydrologyModel ?? 'classic') ||
    params.realmCount !== doc.generator.params.realmCount ||
    Math.abs(params.settlementDensity - doc.generator.params.settlementDensity) > 1e-3 ||
    (eraPreset==='modern' && (params.modernExtent??'world')!==(doc.generator.params.modernExtent??'world')) ||
    (params.roadDensity ?? 'standard') !== (doc.generator.params.roadDensity ?? 'standard');

  const triggerIfSafeOrDirty = (nextSeed: string, nextParams: GeneratorParams) => {
    if (isReadOnly) return;
    if (!hasDocumentManualEdits(doc, atlasManifest, nodesById)) {
      requestRegenerate(nextSeed, nextParams);
    }
  };

  const handleTemplateSelect = (template: ContinentTemplate) => {
    if (isReadOnly) return;
    const next = { ...params, template };
    setParams(next);
    triggerIfSafeOrDirty(seedInput, next);
  };

  const handleDensitySelect = (cellCount: number) => {
    if (isReadOnly) return;
    const next = { ...params, cellCount };
    setParams(next);
    triggerIfSafeOrDirty(seedInput, next);
  };

  const handleRoadDensitySelect = (roadDensity: RoadDensityTier) => {
    if (isReadOnly || isBlankOcean) return;
    const next: GeneratorParams = { ...params, roadDensity };
    setParams(next);
    triggerIfSafeOrDirty(seedInput, next);
  };

  const handleDice = () => {
    if (isReadOnly) return;
    const nextSeed = generateRandomSeed();
    setSeedInput(nextSeed);
    if (worldMode === 'random') requestRegenerate(nextSeed, params);
  };

  const handleConfirmGenerate = () => {
    if (isReadOnly) return;
    requestRegenerate(seedInput, params, undefined, {
      closeDrawerOnSuccess: true,
    });
    if (!hasManualEdits) {
      onAfterGenerate?.();
    }
  };

  if (isCitySubMap) {
    const parentNode =
      atlasBreadcrumb.length > 1
        ? atlasBreadcrumb[atlasBreadcrumb.length - 2]
        : null;
    const scaleSummary =
      currentMapMetrics.totalWidth > 0
        ? `宽 ${formatDistanceWithUnitZh(currentMapMetrics.totalWidth, currentMapMetrics.units)} × 高 ${formatDistanceWithUnitZh(currentMapMetrics.totalHeight, currentMapMetrics.units)}`
        : undefined;

    return (
      <div className="flex flex-col gap-3 text-[13px] text-[var(--wms-text)]">
        {/* Hidden file inputs for custom city artwork & worldbook */}
        <input
          ref={streetReplaceInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/avif,.avif,image/*"
          aria-label="改贴现成城图图片"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file && !isReadOnly) {
              requestReplaceCityBackdrop(file, {
                mode: 'clean-canvas',
                autoSwitchTracing: true,
              });
              setEntryTab('backdrop');
            }
            e.currentTarget.value = '';
          }}
        />
        <input
          ref={cityWbFileInputRef}
          type="file"
          accept=".json,.txt,.md,application/json,text/plain"
          aria-label="导入世界书用于当前城池"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void mountWorldbookFile(f);
            e.currentTarget.value = '';
          }}
        />

        {/* Dual-Tab Switcher on City Submaps: City Blueprint vs Image Backdrop / AI Extract */}
        <div
          role="tablist"
          aria-label="选择城池子图配置或图片底图"
          className="grid grid-cols-2 gap-1 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] p-1"
        >
          <button
            type="button"
            role="tab"
            aria-selected={entryTab === 'generate'}
            aria-label="城池蓝图与程序化配置"
            onClick={() => setEntryTab('generate')}
            className={`inline-flex min-h-[34px] items-center justify-center gap-1.5 rounded-lg px-2 py-1 text-[12px] font-medium transition-colors ${
              entryTab === 'generate'
                ? 'bg-[var(--wms-accent)] text-[var(--wms-accent-text)] shadow-xs'
                : 'text-[var(--wms-text-muted)] hover:text-[var(--wms-text)]'
            }`}
          >
            <Building2 className="h-3.5 w-3.5 shrink-0" />
            城池蓝图配置
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={entryTab === 'backdrop'}
            aria-label="图片底图调节与 AI 识图"
            onClick={() => setEntryTab('backdrop')}
            className={`inline-flex min-h-[34px] items-center justify-center gap-1.5 rounded-lg px-2 py-1 text-[12px] font-medium transition-colors ${
              entryTab === 'backdrop'
                ? 'bg-[var(--wms-accent)] text-[var(--wms-accent-text)] shadow-xs'
                : 'text-[var(--wms-text-muted)] hover:text-[var(--wms-text)]'
            }`}
          >
            <ImageIcon className="h-3.5 w-3.5 shrink-0" />
            底图 / AI识图
          </button>
        </div>

        {entryTab === 'backdrop' ? (
          <>
            <BackdropImportTabContent studio={studio} />
            {parentNode && (
              <button
                type="button"
                onClick={() => {
                  setGenerateDrawerOpen(false);
                  navigateToAtlasNode(parentNode.nodeId);
                }}
                aria-label="返回上级大世界地图"
                className="inline-flex min-h-[34px] w-full items-center justify-center gap-1.5 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--wms-text-muted)] transition-colors hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]"
              >
                <Globe2 className="h-3.5 w-3.5 shrink-0 text-[var(--wms-accent)]" />
                返回上级大世界地图（{parentNode.title}）
              </button>
            )}
          </>
        ) : (
          <>
            {/* Dedicated Current City Configuration Card */}
            <div className="flex flex-col gap-2.5 rounded-2xl border border-[var(--wms-accent)]/50 bg-[var(--wms-accent-soft)]/55 p-3">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--wms-accent)]">
                    <Building2 className="h-3.5 w-3.5 shrink-0" />
                    <span>当前城池配置</span>
                  </div>
                  <h3 className="m-0 mt-0.5 truncate text-[14.5px] font-semibold text-[var(--wms-text)]">
                    {doc.meta.title}
                  </h3>
                  <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--wms-text-muted)]">
                    {scene.streetLayout && (
                      <span>{STREET_STYLE_LABELS[scene.streetLayout.style] ?? '自动生成街道图'}</span>
                    )}
                    {scaleSummary && <span>· {scaleSummary}</span>}
                  </div>
                </div>
                <span className="max-w-[100px] shrink-0 truncate rounded-md bg-[var(--wms-surface-elevated)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--wms-text-muted)]">
                  种子 {doc.generator.seed}
                </span>
              </div>

              {!isReadOnly && (
                <div className="flex flex-col gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setGenerateDrawerOpen(false);
                      openCityBlueprintModal({ mode: 'reshape-current' });
                    }}
                    aria-label="打开城池蓝图（形态/微地形/城墙/水系/地标）"
                    className="inline-flex min-h-[38px] w-full items-center justify-center gap-1.5 rounded-xl bg-[var(--wms-accent)] px-3 py-2 text-[12.5px] font-semibold text-[var(--wms-accent-text)] shadow-xs transition-opacity hover:opacity-90"
                  >
                    <Landmark className="h-4 w-4 shrink-0" />
                    打开城池蓝图（形态/微地形/城墙/水系/地标）
                  </button>

                  {scene.streetLayout && (
                    <button
                      type="button"
                      onClick={() => rerollStreetLayout()}
                      aria-label="换个种子重摇布局"
                      className="inline-flex min-h-[34px] w-full items-center justify-center gap-1.5 rounded-xl border border-[var(--wms-border-strong)] bg-[var(--wms-surface-elevated)] px-3 py-1.5 text-[12px] font-medium text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)]"
                    >
                      <Dices className="h-3.5 w-3.5 shrink-0 text-[var(--wms-accent)]" />
                      换个种子重摇布局
                    </button>
                  )}
                </div>
              )}
            </div>

            {/* Mounted Worldbook City Rebuild Card */}
            {!isReadOnly && (
              <div className="flex flex-col gap-2 rounded-2xl border border-[var(--wms-border-strong)] bg-[var(--wms-surface-elevated)] p-3">
                <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--wms-text)]">
                  <BookOpen className="h-3.5 w-3.5 shrink-0 text-[var(--wms-accent)]" />
                  <span>世界书城池设定联动</span>
                </div>
                {mountedWorldbook && cityWbQuery ? (
                  <>
                    <div className="rounded-xl border border-[var(--wms-accent)]/30 bg-[var(--wms-accent-soft)]/45 px-2.5 py-2 text-[11.5px]">
                      <div className="font-medium text-[var(--wms-text)]">
                        {cityWbQuery.totalMatchedCount > 0
                          ? `已匹配到 ${cityWbQuery.totalMatchedCount} 条「${cityWbQuery.cityName}」设定`
                          : `已挂载「${mountedWorldbook.sourceName}」，暂未匹配同名城池条目`}
                      </div>
                      {cityWbQuery.totalMatchedCount > 0 && (
                        <div className="mt-0.5 flex flex-wrap gap-x-2 gap-y-0.5 text-[11px] text-[var(--wms-text-muted)]">
                          {cityWbQuery.districts.length > 0 && (
                            <span>街区 {cityWbQuery.districts.length}</span>
                          )}
                          {cityWbQuery.landmarks.length > 0 && (
                            <span>地标 {cityWbQuery.landmarks.length}</span>
                          )}
                          {cityWbQuery.streets.length > 0 && (
                            <span>街道 {cityWbQuery.streets.length}</span>
                          )}
                        </div>
                      )}
                    </div>
                    {cityWbQuery.totalMatchedCount > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          rebuildCurrentCityFromWorldbook();
                        }}
                        aria-label="用世界书重建当前城池"
                        className="inline-flex min-h-[36px] w-full items-center justify-center gap-1.5 rounded-xl bg-emerald-700 px-3 py-1.5 text-[12px] font-semibold text-white shadow-xs transition-opacity hover:opacity-90"
                      >
                        <Sparkles className="h-3.5 w-3.5 shrink-0" />
                        用世界书重建当前城池
                      </button>
                    )}
                  </>
                ) : (
                  <button
                    type="button"
                    onClick={() => cityWbFileInputRef.current?.click()}
                    aria-label="导入世界书 (.json/.txt)"
                    className="inline-flex min-h-[34px] w-full items-center justify-center gap-1.5 rounded-xl border border-[var(--wms-border-strong)] bg-[var(--wms-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)]"
                  >
                    <FileUp className="h-3.5 w-3.5 shrink-0 text-[var(--wms-accent)]" />
                    导入世界书 (.json/.txt)
                  </button>
                )}
              </div>
            )}

            {/* City Image Backdrop & Scale & Return Actions */}
            <div className="flex flex-col gap-1.5 rounded-2xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] p-2.5">
              {!isReadOnly && (
                <button
                  type="button"
                  onClick={() => streetReplaceInputRef.current?.click()}
                  aria-label="改贴现成城图图片"
                  className="inline-flex min-h-[34px] w-full items-center justify-center gap-1.5 rounded-xl border border-[var(--wms-border-strong)] bg-[var(--wms-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)]"
                >
                  <ImageIcon className="h-3.5 w-3.5 shrink-0 text-[var(--wms-accent)]" />
                  改贴现成城图图片
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setGenerateDrawerOpen(false);
                  openScalePopover();
                }}
                aria-label="比例尺设置"
                className="inline-flex min-h-[34px] w-full items-center justify-center gap-1.5 rounded-xl border border-[var(--wms-border-strong)] bg-[var(--wms-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)]"
              >
                <Ruler className="h-3.5 w-3.5 shrink-0 text-[var(--wms-accent)]" />
                比例尺设置
              </button>
              {parentNode && (
                <button
                  type="button"
                  onClick={() => {
                    setGenerateDrawerOpen(false);
                    navigateToAtlasNode(parentNode.nodeId);
                  }}
                  aria-label="返回上级大世界地图"
                  className="inline-flex min-h-[34px] w-full items-center justify-center gap-1.5 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--wms-text-muted)] transition-colors hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]"
                >
                  <Globe2 className="h-3.5 w-3.5 shrink-0 text-[var(--wms-accent)]" />
                  返回上级大世界地图（{parentNode.title}）
                </button>
              )}
            </div>
          </>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3.5 text-[13px] text-[var(--wms-text)]">
      {/* Hidden native file input for switching a generated street sub-map to a custom city image */}
      <input
        ref={streetReplaceInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/avif,.avif,image/*"
        aria-label="改贴现成城图文件"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file && !isReadOnly) {
            requestReplaceCityBackdrop(file, {
              mode: 'clean-canvas',
              autoSwitchTracing: true,
            });
            setEntryTab('backdrop');
          }
          e.currentTarget.value = '';
        }}
      />

      {/* Active Street Sub-Map Dedicated Controls (Reroll Seed / Replace with Custom City Map) */}
      {scene.streetLayout && !isReadOnly && (
        <div className="flex flex-col gap-2 rounded-2xl border border-[var(--wms-accent)]/55 bg-[var(--wms-accent-soft)]/60 p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--wms-accent)]">
              <Building2 className="h-4 w-4 shrink-0" />
              {STREET_STYLE_LABELS[scene.streetLayout.style] ?? '自动生成街道图'}
            </span>
            <span className="max-w-[110px] truncate rounded-md bg-[var(--wms-surface-elevated)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--wms-text-muted)]">
              种子 {doc.generator.seed}
            </span>
          </div>
          <p className="m-0 text-[11.5px] leading-snug text-[var(--wms-text-muted)]">
            重摇街区布局会自动保留父级外部路口与城门锚点，并支持 Ctrl+Z 一键撤销。
          </p>
          <div className="flex flex-col gap-1.5">
            <button
              type="button"
              onClick={() => {
                setGenerateDrawerOpen(false);
                openCityBlueprintModal({ mode: 'reshape-current' });
              }}
              aria-label="重塑城池分层与地标"
              className="inline-flex min-h-[36px] w-full items-center justify-center gap-1.5 rounded-xl bg-[var(--wms-accent)] px-3 py-1.5 text-[12.5px] font-semibold text-[var(--wms-accent-text)] shadow-xs transition-opacity hover:opacity-90"
            >
              <Landmark className="h-4 w-4 shrink-0" />
              重塑城池分层与地标
            </button>
            <button
              type="button"
              onClick={() => rerollStreetLayout()}
              aria-label="换种子重摇街区布局"
              className="inline-flex min-h-[34px] w-full items-center justify-center gap-1.5 rounded-xl border border-[var(--wms-border-strong)] bg-[var(--wms-surface-elevated)] px-3 py-1.5 text-[12px] font-medium text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)]"
            >
              <Dices className="h-3.5 w-3.5 shrink-0 text-[var(--wms-accent)]" />
              换种子重摇街区布局
            </button>
            <button
              type="button"
              onClick={() => streetReplaceInputRef.current?.click()}
              aria-label="改贴现成城图"
              className="inline-flex min-h-[34px] w-full items-center justify-center gap-1.5 rounded-xl border border-[var(--wms-border-strong)] bg-[var(--wms-surface-elevated)] px-3 py-1.5 text-[12px] font-medium text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)]"
            >
              <ImageIcon className="h-3.5 w-3.5 shrink-0 text-[var(--wms-accent)]" />
              改贴现成城图
            </button>
          </div>
        </div>
      )}

      {/* Dual-Entry Tab Switcher: Image Backdrop vs Procedural / Hand-Sculpted World */}
      <div
        role="tablist"
        aria-label="选择地图底图来源"
        className="grid grid-cols-2 gap-1 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] p-1"
      >
        <button
          type="button"
          role="tab"
          aria-selected={entryTab === 'backdrop'}
          aria-label="导入现成图片当底图"
          onClick={() => setEntryTab('backdrop')}
          className={`inline-flex min-h-[34px] items-center justify-center gap-1.5 rounded-lg px-2 py-1 text-[12px] font-medium transition-colors ${
            entryTab === 'backdrop'
              ? 'bg-[var(--wms-accent)] text-[var(--wms-accent-text)] shadow-xs'
              : 'text-[var(--wms-text-muted)] hover:text-[var(--wms-text)]'
          }`}
        >
          <ImageIcon className="h-3.5 w-3.5 shrink-0" />
          导入图片底图
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={entryTab === 'generate'}
          aria-label="生成或手捏新世界"
          onClick={() => setEntryTab('generate')}
          className={`inline-flex min-h-[34px] items-center justify-center gap-1.5 rounded-lg px-2 py-1 text-[12px] font-medium transition-colors ${
            entryTab === 'generate'
              ? 'bg-[var(--wms-accent)] text-[var(--wms-accent-text)] shadow-xs'
              : 'text-[var(--wms-text-muted)] hover:text-[var(--wms-text)]'
          }`}
        >
          <Globe2 className="h-3.5 w-3.5 shrink-0" />
          生成 / 手捏世界
        </button>
      </div>

      {entryTab === 'backdrop' ? (
        <BackdropImportTabContent studio={studio} />
      ) : (
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <span className="font-medium text-[var(--wms-text-muted)]">生成方式</span>
            <div className="grid grid-cols-3 gap-1" role="group" aria-label="生成方式">
              {([['random', '随机世界'], ['book', '世界书'], ['joint', '联合重建']] as const).map(([key, label]) => (
                <button key={key} type="button" disabled={isReadOnly} aria-pressed={worldMode === key}
                  onClick={() => setWorldMode(key)}
                  className={`min-h-9 rounded-xl border text-xs font-semibold ${worldMode === key ?
                    'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)] text-[var(--wms-accent)]' :
                    'border-[var(--wms-border)] bg-[var(--wms-surface-elevated)]'}`}>
                  {label}
                </button>
              ))}
            </div>
          </div>
          {/* Lightweight Era Preset Switcher */}
          <div className="flex flex-col gap-1.5">
            <span className="font-medium text-[var(--wms-text-muted)]">时代预设</span>
            <div
              role="group"
              aria-label="切换世界观时代预设"
              className="grid grid-cols-2 gap-1.5"
            >
              {ALL_ERA_PRESET_IDS.map((id: EraPresetId) => {
                const info = ERA_PRESET_LABELS[id];
                const active = eraPreset === id;
                return (
                  <button
                    key={id}
                    type="button"
                    disabled={isReadOnly}
                    aria-label={`选择时代预设：${info.name}`}
                    aria-pressed={active}
                    onClick={() => setEraPreset(id)}
                    title={info.desc}
                    className={`min-h-[34px] rounded-lg border px-2 py-1 text-left text-[12px] transition-colors disabled:opacity-50 ${
                      active
                        ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)] font-semibold text-[var(--wms-accent)]'
                        : 'border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] text-[var(--wms-text)] hover:bg-[var(--wms-surface-hover)]'
                    }`}
                  >
                    {info.name}
                  </button>
                );
              })}
            </div>
          </div>

          {eraPreset==='modern' && worldMode==='random' && (
            <div className="flex flex-col gap-1.5">
              <span className="font-medium text-[var(--wms-text-muted)]">现代地图范围</span>
              <div className="grid grid-cols-2 gap-1.5" role="group" aria-label="现代地图范围">
                {(['world','region'] as const).map(extent=>{
                  const active=(params.modernExtent??'world')===extent;
                  return <button type="button" key={extent} disabled={isReadOnly}
                    aria-pressed={active} className={'rounded-lg border px-2 py-2 text-xs '+(active?
                      'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)] text-[var(--wms-accent)]':'border-[var(--wms-border)]')}
                    onClick={()=>{
                      const next={...params,modernExtent:extent};
                      setParams(next);
                      triggerIfSafeOrDirty(seedInput,next);
                    }}>{extent==='world'?'世界 · 4000 公里':'城市群 · 800 公里'}</button>;
                })}
              </div>
              <span className="text-xs text-[var(--wms-text-muted)]">按实际比例显示连片城区。进入首都可查看 120 公里都市圈。</span>
            </div>
          )}
          {/* Seed + Dice */}
          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="wms-seed-input"
              className="font-medium text-[var(--wms-text-muted)]"
            >
              世界种子
            </label>
            <div className="flex items-center gap-1.5">
              <input
                id="wms-seed-input"
                type="text"
                disabled={isReadOnly}
                value={seedInput}
                onChange={(e) => setSeedInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !isReadOnly && worldMode === 'random') {
                    handleConfirmGenerate();
                  }
                }}
                placeholder="输入任意文字或编号"
                className="min-w-0 flex-1 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-2 font-mono text-[13px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)] disabled:opacity-60"
              />
              <button
                type="button"
                disabled={isReadOnly}
                onClick={handleDice}
                aria-label="掷骰子随机种子"
                title="掷骰子生成随机种子"
                className="flex h-[38px] w-[38px] shrink-0 items-center justify-center rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)] disabled:opacity-45"
              >
                <Dices className="h-4 w-4" />
              </button>
            </div>
          </div>

          {worldMode !== 'random' ? (
            <WorldbookGeoEmpowerCard key={worldMode} studio={studio} mode={worldMode} seed={seedInput}
              hydrologyModel={params.hydrologyModel}
              onHydrologyChange={hydrologyModel => setParams(prev => ({ ...prev, hydrologyModel }))}
              onDone={onAfterGenerate} />
          ) : <>
          {/* 5 Continent Templates (including Blank Ocean Hand-Sculpting) */}
          <div className="flex flex-col gap-1.5">
            <span className="font-medium text-[var(--wms-text-muted)]">大陆形态</span>
            <div className="grid grid-cols-2 gap-1.5">
              {ALL_CONTINENT_TEMPLATES.map((tpl) => {
                const info = CONTINENT_TEMPLATE_LABELS[tpl];
                const active = params.template === tpl;
                const isBlank = tpl === 'blank-ocean';
                return (
                  <button
                    key={tpl}
                    type="button"
                    disabled={isReadOnly}
                    aria-label={`选择大陆形态：${info.name}`}
                    aria-pressed={active}
                    onClick={() => handleTemplateSelect(tpl)}
                    title={info.desc}
                    className={`min-h-[38px] rounded-lg border px-2.5 py-1.5 text-left text-[13px] transition-colors disabled:opacity-50 ${
                      isBlank ? 'col-span-2 flex items-center justify-between gap-2' : ''
                    } ${
                      active
                        ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)] font-semibold text-[var(--wms-accent)]'
                        : 'border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] text-[var(--wms-text)] hover:bg-[var(--wms-surface-hover)]'
                    }`}
                  >
                    <span>{info.name}</span>
                    {isBlank && (
                      <span className="text-[11px] font-normal opacity-80">
                        直接涂抹造陆
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
            {isBlankOcean && (
              <p className="m-0 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] px-2.5 py-2 text-[12px] leading-snug text-[var(--wms-text-muted)]">
                生成空白海洋后将自动选中「地形画笔（自然海岸锯齿）」，在海面上自由涂抹即可造出自然半岛与群岛。
              </p>
            )}
          </div>

          {/* 5 Core Sliders (dimmed gently when Blank Ocean is selected) */}
          <div
            className={`flex flex-col gap-3 transition-opacity ${
              isBlankOcean ? 'opacity-45' : ''
            }`}
          >
            <SliderField
              id="wms-slider-sea"
              label="海平面高度"
              valueDisplay={`${Math.round(params.seaLevel * 100)}%`}
              min={0.22}
              max={0.72}
              step={0.01}
              value={params.seaLevel}
              disabled={isReadOnly || isBlankOcean}
              onChange={(v) => setParams((prev) => ({ ...prev, seaLevel: v }))}
              onCommit={(v) => triggerIfSafeOrDirty(seedInput, { ...params, seaLevel: v })}
            />

            <SliderField
              id="wms-slider-roughness"
              label="地形起伏度"
              valueDisplay={`${Math.round(params.roughness * 100)}%`}
              min={0.15}
              max={0.9}
              step={0.01}
              value={params.roughness}
              disabled={isReadOnly || isBlankOcean}
              onChange={(v) => setParams((prev) => ({ ...prev, roughness: v }))}
              onCommit={(v) => triggerIfSafeOrDirty(seedInput, { ...params, roughness: v })}
            />

            <SliderField
              id="wms-slider-moisture"
              label="气候湿润度"
              valueDisplay={`${Math.round(params.moisture * 100)}%`}
              min={0.1}
              max={0.9}
              step={0.01}
              value={params.moisture}
              disabled={isReadOnly || isBlankOcean}
              onChange={(v) => setParams((prev) => ({ ...prev, moisture: v }))}
              onCommit={(v) => triggerIfSafeOrDirty(seedInput, { ...params, moisture: v })}
            />

            <HydrologyPicker value={params.hydrologyModel} disabled={isReadOnly || isBlankOcean}
              onChange={hydrologyModel => {
                const next = { ...params, hydrologyModel };
                setParams(next);
                triggerIfSafeOrDirty(seedInput, next);
              }} />

            <SliderField
              id="wms-slider-realms"
              label="国家势力数"
              valueDisplay={`${params.realmCount} 个`}
              min={0}
              max={14}
              step={1}
              value={params.realmCount}
              disabled={isReadOnly || isBlankOcean}
              onChange={(v) => setParams((prev) => ({ ...prev, realmCount: Math.round(v) }))}
              onCommit={(v) =>
                triggerIfSafeOrDirty(seedInput, { ...params, realmCount: Math.round(v) })
              }
            />

            <SliderField
              id="wms-slider-settlements"
              label="城镇聚落密度"
              valueDisplay={`${Math.round(params.settlementDensity * 100)}%`}
              min={0.1}
              max={1.0}
              step={0.05}
              value={params.settlementDensity}
              disabled={isReadOnly || isBlankOcean}
              onChange={(v) => setParams((prev) => ({ ...prev, settlementDensity: v }))}
              onCommit={(v) =>
                triggerIfSafeOrDirty(seedInput, { ...params, settlementDensity: v })
              }
            />

            {/* Initial Overworld Road Network Density 3-Pill Selector */}
            <div className="flex flex-col gap-1.5">
              <span className="text-[13px] text-[var(--wms-text)]">初始路网密度</span>
              <div
                role="group"
                aria-label="选择初始路网密度"
                className="grid grid-cols-3 gap-1.5"
              >
                {ALL_ROAD_DENSITY_TIERS.map((tier: RoadDensityTier) => {
                  const info = ROAD_DENSITY_LABELS[tier];
                  const active = (params.roadDensity ?? 'standard') === tier;
                  return (
                    <button
                      key={tier}
                      type="button"
                      disabled={isReadOnly || isBlankOcean}
                      aria-label={`选择初始路网密度：${info.label}`}
                      aria-pressed={active}
                      onClick={() => handleRoadDensitySelect(tier)}
                      title={info.desc}
                      className={`min-h-[36px] whitespace-nowrap rounded-lg border px-1.5 py-1 text-center text-[12px] transition-colors disabled:opacity-50 ${
                        active
                          ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)] font-semibold text-[var(--wms-accent)]'
                          : 'border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] text-[var(--wms-text)] hover:bg-[var(--wms-surface-hover)]'
                      }`}
                    >
                      {info.label}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Grid Density Preset */}
          <div className="flex flex-col gap-1.5">
            <span className="font-medium text-[var(--wms-text-muted)]">网格精细度</span>
            <div className="grid grid-cols-3 gap-1.5">
              {GRID_DENSITY_PRESETS.map((preset) => {
                const active = params.cellCount === preset.count;
                return (
                  <button
                    key={preset.count}
                    type="button"
                    disabled={isReadOnly}
                    aria-label={`选择网格精细度：${preset.label}`}
                    aria-pressed={active}
                    onClick={() => handleDensitySelect(preset.count)}
                    title={preset.hint}
                    className={`min-h-[36px] rounded-lg border px-2 py-1 text-center text-[13px] transition-colors disabled:opacity-50 ${
                      active
                        ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)] font-semibold text-[var(--wms-accent)]'
                        : 'border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] text-[var(--wms-text)] hover:bg-[var(--wms-surface-hover)]'
                    }`}
                  >
                    {preset.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* World Size & Scale Direct Entry */}
          <button
            type="button"
            onClick={() => {
              setGenerateDrawerOpen(false);
              openScalePopover();
            }}
            aria-label="调整世界大小与比例尺"
            className="flex min-h-[38px] w-full items-center justify-between gap-2 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-3 py-2 text-[12.5px] font-medium text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)]"
          >
            <span className="inline-flex items-center gap-1.5">
              <Ruler className="h-3.5 w-3.5 shrink-0 text-[var(--wms-accent)]" />
              <span>世界大小与比例尺</span>
            </span>
            <span className="font-mono text-[11.5px] text-[var(--wms-accent)]">
              宽 {formatDistanceWithUnitZh(currentMapMetrics.totalWidth, currentMapMetrics.units)}
            </span>
          </button>

          {/* Apply / Regenerate CTA */}
          {!isReadOnly && (
            <button
              type="button"
              onClick={handleConfirmGenerate}
              aria-label={
                isBlankOcean
                  ? '生成空白海洋画布并开始手绘'
                  : hasUnappliedDiff
                    ? '生成底图并收起抽屉'
                    : '重新生成当前世界'
              }
              className="inline-flex min-h-[40px] w-full items-center justify-center gap-2 rounded-xl bg-[var(--wms-accent)] px-4 py-2 text-[14px] font-medium text-[var(--wms-accent-text)] transition-opacity hover:opacity-90"
            >
              <Sparkles className="h-4 w-4" />
              {isBlankOcean
                ? '创建空白海洋并手绘'
                : hasUnappliedDiff
                  ? '生成底图并收起'
                  : '重新生成当前世界'}
            </button>
          )}
          </>}
        </div>
      )}
      {entryTab === 'backdrop' && activeBackdrop && <WorldbookGeoEmpowerCard studio={studio} />}
    </div>
  );
}

function SliderField({
  id,
  label,
  valueDisplay,
  min,
  max,
  step,
  value,
  disabled,
  onChange,
  onCommit,
}: {
  id: string;
  label: string;
  valueDisplay: string;
  min: number;
  max: number;
  step: number;
  value: number;
  disabled: boolean;
  onChange: (v: number) => void;
  onCommit: (v: number) => void;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between">
        <label htmlFor={id} className="text-[13px] text-[var(--wms-text)]">
          {label}
        </label>
        <span className="font-mono text-[12px] text-[var(--wms-text-muted)]">
          {valueDisplay}
        </span>
      </div>
      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(parseFloat(e.target.value))}
        onPointerUp={(e) => onCommit(parseFloat(e.currentTarget.value))}
        onKeyUp={(e) => onCommit(parseFloat(e.currentTarget.value))}
        className="wms-range disabled:opacity-45"
      />
    </div>
  );
}

export function LayersTabContent({ studio }: { studio: UseMapStudioReturn }) {
  const { document: doc, scene, activeBackdrop, toggleLayerVisibility } = studio;
  const vis = doc.view.layerVisibility;
  const reliefStampEffective = shouldRenderReliefStamps(vis, {
    hasBackdrop: Boolean(activeBackdrop),
    themeId: doc.view.themeId,
    hasStreetLayout: Boolean(scene.streetLayout),
  });

  return (
    <div className="flex flex-col gap-2.5 text-[12px]">
      <div className="grid grid-cols-2 gap-1">
        {LAYER_LABELS.map((item) => {
          const enabled = vis[item.id] !== false;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => toggleLayerVisibility(item.id)}
              aria-pressed={enabled}
              className={`flex min-h-[34px] w-full items-center justify-between gap-1.5 rounded-lg border px-2 py-1 text-left transition-colors ${
                enabled
                  ? 'border-[var(--wms-border)] bg-[var(--wms-surface-elevated)]/80 text-[var(--wms-text)] hover:bg-[var(--wms-surface-hover)]'
                  : 'border-transparent bg-transparent text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)]'
              }`}
            >
              <span
                className={`truncate ${
                  enabled ? 'font-medium' : 'line-through decoration-current/40'
                }`}
              >
                {item.label}
              </span>
              {enabled ? (
                <Eye className="h-3.5 w-3.5 shrink-0 text-[var(--wms-accent)]" />
              ) : (
                <EyeOff className="h-3.5 w-3.5 shrink-0 opacity-60" />
              )}
            </button>
          );
        })}
      </div>

      {/* Natural Geography & Elevation Contours Optional Toggle Group */}
      <div className="flex flex-col gap-1.5 border-t border-[var(--wms-border)] pt-2">
        <span className="inline-flex items-center gap-1.5 text-[11.5px] font-semibold text-[var(--wms-text-muted)]">
          <Mountain className="h-3.5 w-3.5 text-[var(--wms-accent)]" />
          自然地理与等高线
        </span>
        <div className="grid grid-cols-2 gap-1">
          {OPTIONAL_GEO_LAYER_LABELS.map((item) => {
            const enabled =
              item.id === 'reliefStamps'
                ? reliefStampEffective
                : (vis[item.id] ?? OPTIONAL_GEO_LAYER_DEFAULTS[item.id]);
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => toggleLayerVisibility(item.id)}
                aria-pressed={enabled}
                className={`flex min-h-[34px] w-full items-center justify-between gap-1.5 rounded-lg border px-2 py-1 text-left transition-colors ${
                  enabled
                    ? 'border-[var(--wms-accent)]/45 bg-[var(--wms-accent-soft)]/60 text-[var(--wms-text)] hover:bg-[var(--wms-accent-soft)]'
                    : 'border-transparent bg-transparent text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)]'
                }`}
              >
                <span
                  className={`truncate ${
                    enabled ? 'font-medium' : 'line-through decoration-current/40'
                  }`}
                >
                  {item.label}
                </span>
                {enabled ? (
                  <Eye className="h-3.5 w-3.5 shrink-0 text-[var(--wms-accent)]" />
                ) : (
                  <EyeOff className="h-3.5 w-3.5 shrink-0 opacity-60" />
                )}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function AtlasTreeContent({
  studio,
  onNavigate,
}: {
  studio: UseMapStudioReturn;
  onNavigate?: () => void;
}) {
  const {
    atlasManifest,
    activeNodeId,
    materializedNodes,
    nodesById,
    navigateToAtlasNode,
  } = studio;

  const childrenByParent = useMemo(() => {
    const map = new Map<string, MapNodeStub[]>();
    for (const node of materializedNodes) {
      if (node.parentNodeId) {
        const list = map.get(node.parentNodeId) ?? [];
        list.push(node);
        map.set(node.parentNodeId, list);
      }
    }
    return map;
  }, [materializedNodes]);

  const rootStub = atlasManifest.nodes[atlasManifest.rootNodeId];

  const renderNodeBranch = (node: MapNodeStub, depth: number) => {
    const isCurrent = node.nodeId === activeNodeId;
    const children = childrenByParent.get(node.nodeId) ?? [];
    const nodeDoc = nodesById[node.nodeId];
    const hasBackdrop = Boolean(nodeDoc?.view.backdrop);
    const Icon =
      node.scaleKind === 'world'
        ? Globe2
        : node.scaleKind === 'manor' || node.scaleKind === 'interior'
          ? Building2
          : MapPin;

    return (
      <div key={node.nodeId} className="flex flex-col gap-1">
        <button
          type="button"
          onClick={() => {
            navigateToAtlasNode(node.nodeId);
            onNavigate?.();
          }}
          aria-label={`切换到图谱节点「${node.title}」`}
          aria-current={isCurrent ? 'page' : undefined}
          style={{ paddingLeft: `${8 + Math.min(depth, 5) * 14}px` }}
          className={`flex min-h-[40px] w-full items-center gap-2 rounded-xl border pr-2.5 py-1.5 text-left transition-colors ${
            isCurrent
              ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)]'
              : 'border-transparent hover:bg-[var(--wms-surface-hover)]'
          }`}
        >
          {depth > 0 && (
            <ChevronRight className="h-3 w-3 shrink-0 text-[var(--wms-text-muted)] opacity-60" />
          )}
          <Icon
            className={`h-3.5 w-3.5 shrink-0 ${
              isCurrent ? 'text-[var(--wms-accent)]' : 'text-[var(--wms-text-muted)]'
            }`}
          />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span
                className={`truncate text-[13px] ${
                  isCurrent ? 'font-semibold text-[var(--wms-accent)]' : 'font-medium text-[var(--wms-text)]'
                }`}
              >
                {node.title}
              </span>
              {hasBackdrop && (
                <span className="shrink-0 rounded bg-[var(--wms-surface-elevated)] px-1 py-0.5 text-[10px] text-[var(--wms-text-muted)]">
                  底图
                </span>
              )}
            </div>
            <div className="truncate text-[11px] text-[var(--wms-text-muted)]">
              {MAP_SCALE_LABELS[node.scaleKind]} · {formatScaleRatioZh(node.metersPerUnit)}
            </div>
          </div>
          {isCurrent && (
            <span className="shrink-0 rounded-full bg-[var(--wms-accent)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--wms-accent-text)]">
              当前
            </span>
          )}
        </button>

        {children.length > 0 && (
          <div className="flex flex-col gap-1">
            {children.map((child) => renderNodeBranch(child, depth + 1))}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="flex flex-col gap-2.5 text-[13px] text-[var(--wms-text)]">
      <div className="flex items-center justify-between text-[12px] text-[var(--wms-text-muted)]">
        <span className="inline-flex items-center gap-1.5 font-semibold">
          <GitBranch className="h-3.5 w-3.5 text-[var(--wms-accent)]" />
          已展开地图层级树
        </span>
        <span className="font-mono text-[11px]">共 {materializedNodes.length} 张</span>
      </div>

      <div className="wms-scroll flex max-h-[340px] flex-col gap-1 overflow-y-auto pr-0.5">
        {rootStub ? (
          renderNodeBranch(rootStub, 0)
        ) : (
          <div className="py-4 text-center text-[12px] text-[var(--wms-text-muted)]">
            暂无已展开节点
          </div>
        )}
      </div>

      <p className="m-0 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] px-2.5 py-2 text-[11px] leading-relaxed text-[var(--wms-text-muted)]">
        点击任意节点可跨层直达。选中地图上的城镇并在右侧「内部空间」中点击创建，即可按需展开子图。
      </p>
    </div>
  );
}

export function LayersAndSearchContent({
  studio,
  focusToken = 0,
  onSelectEntity,
}: {
  studio: UseMapStudioReturn;
  focusToken?: number;
  onSelectEntity?: () => void;
}) {
  const {
    document: doc,
    scene,
    activeBackdrop,
    zLayers,
    activeZLayerId,
    setActiveZLayer,
    materializedNodes,
    focusEntity,
    setSelection,
  } = studio;
  const [drawerTab, setDrawerTab] = useState<LayersDrawerTab>('layers');
  const [layersExpanded, setLayersExpanded] = useState(true);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<SearchCategory>('all');
  const [activeResultIdx, setActiveResultIdx] = useState(0);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (focusToken > 0) {
      setDrawerTab('layers');
      requestAnimationFrame(() => {
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      });
    }
  }, [focusToken]);

  const realmNameById = useMemo(() => {
    const map = new Map<string, { name: string; color: string }>();
    for (const r of doc.layers.realms) {
      map.set(r.id, { name: r.name, color: r.color });
    }
    return map;
  }, [doc.layers.realms]);

  const allEntries = useMemo<QuickSearchEntry[]>(() => {
    const items: QuickSearchEntry[] = [];

    const seenSettlementIds = new Set<string>();
    for (const s of doc.layers.settlements) {
      seenSettlementIds.add(s.id);
      const kindLabel = SETTLEMENT_KIND_LABELS[s.kind];
      const realmInfo = s.realmId ? realmNameById.get(s.realmId) : undefined;
      const subtitle = realmInfo ? `${kindLabel} · ${realmInfo.name}` : kindLabel;
      items.push({
        id: s.id,
        layer: 'settlements',
        name: s.name,
        subtitle,
        searchText: `${s.name} ${subtitle} ${s.summary ?? ''}`.toLowerCase(),
        colorDot: realmInfo?.color,
      });
    }

    // Also include multi-tier floor landmarks (e.g. 2F/3F/B1) so Ctrl+K quick search finds landmarks across every floor
    for (const zLayer of zLayers) {
      if ((zLayer.kind !== 'floor' && zLayer.kind !== 'sky') || !zLayer.enabled) continue;
      for (const s of zLayer.settlements ?? []) {
        if (seenSettlementIds.has(s.id)) continue;
        seenSettlementIds.add(s.id);
        const subtitle = `${zLayer.label} · ${SETTLEMENT_KIND_LABELS[s.kind]}`;
        items.push({
          id: s.id,
          layer: 'settlements',
          name: s.name,
          subtitle,
          searchText: `${s.name} ${subtitle} ${s.summary ?? ''}`.toLowerCase(),
          zLayerId: zLayer.id,
        });
      }
    }

    for (const r of doc.layers.realms) {
      const typeLabel = REALM_TYPE_LABELS[r.type];
      items.push({
        id: r.id,
        layer: 'realms',
        name: r.name,
        subtitle: `国家势力 · ${typeLabel}`,
        searchText: `${r.name} ${typeLabel} ${r.summary ?? ''}`.toLowerCase(),
        colorDot: r.color,
      });
    }

    for (const p of doc.layers.provinces ?? []) {
      const parentInfo = p.realmId ? realmNameById.get(p.realmId) : undefined;
      const subtitle = parentInfo ? `行省 · 隶属 ${parentInfo.name}` : '独立行省';
      items.push({
        id: p.id,
        layer: 'provinces',
        name: p.name,
        subtitle,
        searchText: `${p.name} ${subtitle} ${p.notes ?? ''}`.toLowerCase(),
        colorDot: p.color ?? parentInfo?.color,
      });
    }

    for (const rt of doc.layers.routes) {
      const subtitle = `${ROUTE_KIND_LABELS[rt.kind]} · ${ROUTE_STATUS_LABELS[rt.status]}`;
      items.push({
        id: rt.id,
        layer: 'routes',
        name: rt.name,
        subtitle,
        searchText: `${rt.name} ${subtitle} ${rt.summary ?? ''}`.toLowerCase(),
      });
    }

    for (const reg of doc.layers.regions) {
      const subtitle = `地理区域 · ${REGION_KIND_LABELS[reg.kind]}`;
      items.push({
        id: reg.id,
        layer: 'regions',
        name: reg.name,
        subtitle,
        searchText: `${reg.name} ${subtitle} ${reg.summary ?? ''}`.toLowerCase(),
      });
    }

    return items;
  }, [
    doc.layers.provinces,
    doc.layers.realms,
    doc.layers.regions,
    doc.layers.routes,
    doc.layers.settlements,
    realmNameById,
    zLayers,
  ]);

  const filteredEntries = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    return allEntries.filter((entry) => {
      if (category !== 'all' && entry.layer !== category) return false;
      if (!trimmed) return true;
      return entry.searchText.includes(trimmed);
    });
  }, [allEntries, category, query]);

  useEffect(() => {
    setActiveResultIdx(0);
  }, [query, category]);

  const visibleLayerCount = useMemo(() => {
    const coreCount = LAYER_LABELS.filter(
      (l) => doc.view.layerVisibility[l.id] !== false,
    ).length;
    const optCount = OPTIONAL_GEO_LAYER_LABELS.filter((l) => {
      if (l.id === 'reliefStamps') {
        return shouldRenderReliefStamps(doc.view.layerVisibility, {
          hasBackdrop: Boolean(activeBackdrop),
          themeId: doc.view.themeId,
          hasStreetLayout: Boolean(scene.streetLayout),
        });
      }
      return (
        (doc.view.layerVisibility[l.id] ?? OPTIONAL_GEO_LAYER_DEFAULTS[l.id]) ===
        true
      );
    }).length;
    return coreCount + optCount;
  }, [activeBackdrop, doc.view.layerVisibility, doc.view.themeId, scene.streetLayout]);
  const totalLayerCount = LAYER_LABELS.length + OPTIONAL_GEO_LAYER_LABELS.length;

  const handlePickEntry = (entry: QuickSearchEntry) => {
    if (entry.zLayerId && entry.zLayerId !== activeZLayerId) {
      setActiveZLayer(entry.zLayerId);
    }
    focusEntity(entry.layer, entry.id, {
      zoom: entry.layer === 'settlements' ? 1.85 : undefined,
      highlight: true,
      animate: true,
    });
    setSelection({ layer: entry.layer, entityId: entry.id });
    onSelectEntity?.();
  };

  const totalSettlementCount = useMemo(
    () => allEntries.filter((e) => e.layer === 'settlements').length,
    [allEntries],
  );

  const categoryCounts: Record<SearchCategory, number> = {
    all: allEntries.length,
    settlements: totalSettlementCount,
    realms: doc.layers.realms.length,
    provinces: (doc.layers.provinces ?? []).length,
    routes: doc.layers.routes.length,
    regions: doc.layers.regions.length,
  };

  return (
    <div className="flex flex-col gap-3 text-[13px] text-[var(--wms-text)]">
      {/* Compact Top Tab Switcher: Layers & Quick Search vs Atlas Tree */}
      <div
        role="tablist"
        aria-label="切换图层快搜或图谱树"
        className="grid grid-cols-2 gap-1 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] p-1"
      >
        <button
          type="button"
          role="tab"
          aria-selected={drawerTab === 'layers'}
          aria-label="图层与实体快搜"
          onClick={() => setDrawerTab('layers')}
          className={`inline-flex min-h-[32px] items-center justify-center gap-1.5 rounded-lg px-2 py-1 text-[12px] font-medium transition-colors ${
            drawerTab === 'layers'
              ? 'bg-[var(--wms-accent)] text-[var(--wms-accent-text)] shadow-xs'
              : 'text-[var(--wms-text-muted)] hover:text-[var(--wms-text)]'
          }`}
        >
          <Layers className="h-3.5 w-3.5 shrink-0" />
          图层与快搜
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={drawerTab === 'atlas'}
          aria-label="查看图谱树"
          onClick={() => setDrawerTab('atlas')}
          className={`inline-flex min-h-[32px] items-center justify-center gap-1.5 rounded-lg px-2 py-1 text-[12px] font-medium transition-colors ${
            drawerTab === 'atlas'
              ? 'bg-[var(--wms-accent)] text-[var(--wms-accent-text)] shadow-xs'
              : 'text-[var(--wms-text-muted)] hover:text-[var(--wms-text)]'
          }`}
        >
          <GitBranch className="h-3.5 w-3.5 shrink-0" />
          图谱树
          <span
            className={`rounded-full px-1.5 py-0.5 font-mono text-[10px] leading-none ${
              drawerTab === 'atlas'
                ? 'bg-black/15 text-[var(--wms-accent-text)]'
                : 'bg-[var(--wms-surface-hover)] text-[var(--wms-text-muted)]'
            }`}
          >
            {materializedNodes.length}
          </span>
        </button>
      </div>

      {drawerTab === 'atlas' ? (
        <AtlasTreeContent studio={studio} onNavigate={onSelectEntity} />
      ) : (
        <>
          {/* Upper Section: Compact Layer Visibility Toggles */}
          <div className="flex flex-col gap-2">
            <button
              type="button"
              onClick={() => setLayersExpanded((prev) => !prev)}
              aria-expanded={layersExpanded}
              aria-label="展开或收起图层显隐开关"
              className="flex items-center justify-between text-[12px] font-semibold text-[var(--wms-text-muted)] hover:text-[var(--wms-text)]"
            >
              <span className="inline-flex items-center gap-1.5">
                <Layers className="h-3.5 w-3.5 text-[var(--wms-accent)]" />
                图层显隐（{visibleLayerCount}/{totalLayerCount}）
              </span>
              <ChevronDown
                className={`h-3.5 w-3.5 transition-transform ${
                  layersExpanded ? 'rotate-180' : ''
                }`}
              />
            </button>

            {layersExpanded && <LayersTabContent studio={studio} />}
          </div>

          {/* Lower Section: Entity Quick Search Directory */}
          <div className="flex flex-col gap-2 border-t border-[var(--wms-border)] pt-3">
        <div className="flex items-center justify-between">
          <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-[var(--wms-text-muted)]">
            <Compass className="h-3.5 w-3.5 text-[var(--wms-accent)]" />
            实体快搜与飞镜定位
          </span>
          <span className="font-mono text-[11px] text-[var(--wms-text-muted)]">
            {filteredEntries.length} 项
          </span>
        </div>

        {/* Search Input */}
        <div className="relative flex items-center">
          <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-[var(--wms-text-muted)]" />
          <input
            ref={searchInputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setActiveResultIdx((prev) =>
                  filteredEntries.length === 0
                    ? 0
                    : (prev + 1) % filteredEntries.length,
                );
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setActiveResultIdx((prev) =>
                  filteredEntries.length === 0
                    ? 0
                    : (prev - 1 + filteredEntries.length) % filteredEntries.length,
                );
              } else if (e.key === 'Enter' && filteredEntries.length > 0) {
                e.preventDefault();
                const picked =
                  filteredEntries[
                    Math.min(activeResultIdx, filteredEntries.length - 1)
                  ];
                if (picked) handlePickEntry(picked);
              }
            }}
            placeholder="搜索城镇、国家、行省、路线、区域..."
            aria-label="搜索地图实体"
            className="w-full rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] py-1.5 pl-8 pr-7 text-[13px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
          />
          {query && (
            <button
              type="button"
              onClick={() => {
                setQuery('');
                searchInputRef.current?.focus();
              }}
              aria-label="清空搜索词"
              className="absolute right-1.5 flex h-6 w-6 items-center justify-center rounded-md text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {/* Category filter chips (wrap cleanly so no pill label like '区域 3' ever clips) */}
        <div className="flex flex-wrap items-center gap-1 pb-0.5">
          {(
            [
              { id: 'all', label: '全部' },
              { id: 'settlements', label: '城镇' },
              { id: 'realms', label: '势力' },
              { id: 'provinces', label: '行省' },
              { id: 'routes', label: '路线' },
              { id: 'regions', label: '区域' },
            ] as const
          ).map((tab) => {
            const active = category === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setCategory(tab.id)}
                className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-2 py-1 text-[11px] font-medium transition-colors ${
                  active
                    ? 'bg-[var(--wms-accent)] text-[var(--wms-accent-text)]'
                    : 'bg-[var(--wms-surface-hover)]/70 text-[var(--wms-text-muted)] hover:text-[var(--wms-text)]'
                }`}
              >
                <span className="whitespace-nowrap">{tab.label}</span>
                <span className="font-mono opacity-80">{categoryCounts[tab.id]}</span>
              </button>
            );
          })}
        </div>

        {/* Filtered Directory List */}
        <div className="wms-scroll flex max-h-[260px] flex-col gap-1 overflow-y-auto pr-0.5">
          {filteredEntries.length === 0 ? (
            <div className="py-5 text-center text-[12px] text-[var(--wms-text-muted)]">
              未找到匹配的地理实体
            </div>
          ) : (
            filteredEntries.slice(0, 60).map((entry, idx) => {
              const isHighlighted = idx === activeResultIdx;
              const Icon =
                entry.layer === 'settlements'
                  ? MapPin
                  : entry.layer === 'realms'
                    ? Flag
                    : entry.layer === 'provinces'
                      ? MapIcon
                      : entry.layer === 'routes'
                        ? Route
                        : Mountain;

              return (
                <button
                  key={`${entry.layer}:${entry.id}`}
                  type="button"
                  onMouseEnter={() => setActiveResultIdx(idx)}
                  onClick={() => handlePickEntry(entry)}
                  className={`flex min-h-[38px] w-full items-center gap-2 rounded-xl border px-2.5 py-1.5 text-left transition-colors ${
                    isHighlighted
                      ? 'border-[var(--wms-accent)]/60 bg-[var(--wms-accent-soft)]'
                      : 'border-transparent hover:bg-[var(--wms-surface-hover)]'
                  }`}
                >
                  {entry.colorDot ? (
                    <span
                      className="h-2.5 w-2.5 shrink-0 rounded-full border border-black/15"
                      style={{ backgroundColor: entry.colorDot }}
                    />
                  ) : (
                    <Icon className="h-3.5 w-3.5 shrink-0 text-[var(--wms-accent)]" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px] font-medium text-[var(--wms-text)]">
                      {entry.name}
                    </div>
                    <div className="truncate text-[11px] text-[var(--wms-text-muted)]">
                      {entry.subtitle}
                    </div>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>
        </>
      )}
    </div>
  );
}

/**
 * On-demand Desktop Generate / Backdrop Drawer (closed by default).
 */
export function GenerateDrawer({ studio }: LeftPanelProps) {
  const { generateDrawerOpen, setGenerateDrawerOpen, isReadOnly, panelsHidden } =
    studio;

  if (panelsHidden || isReadOnly || !generateDrawerOpen) {
    return null;
  }

  return (
    <aside
      aria-label="新建与底图抽屉"
      className="wms-glass-elevated pointer-events-auto fixed left-[72px] top-[68px] z-30 hidden max-h-[calc(100vh-148px)] w-[308px] flex-col overflow-hidden rounded-2xl md:flex"
    >
      <div className="flex items-center justify-between border-b border-[var(--wms-border)] px-4 py-3">
        <h2 className="m-0 inline-flex items-center gap-1.5 text-[14px] font-semibold text-[var(--wms-text)]">
          <Sparkles className="h-4 w-4 text-[var(--wms-accent)]" />
          新建 / 底图
        </h2>
        <button
          type="button"
          onClick={() => setGenerateDrawerOpen(false)}
          aria-label="收起生成抽屉 (Esc)"
          title="收起 (Esc)"
          className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--wms-text-muted)] transition-colors hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="wms-scroll flex-1 overflow-y-auto p-3.5">
        <GenerateTabContent
          studio={studio}
          onAfterGenerate={() => setGenerateDrawerOpen(false)}
        />
      </div>
    </aside>
  );
}

/**
 * Default-collapsed Desktop Layers & Quick Entity Search (`Ctrl+K`) Drawer.
 */
export function LayersSearchDrawer({ studio }: LeftPanelProps) {
  const {
    layersSearchOpen,
    setLayersSearchOpen,
    layersSearchFocusToken,
    panelsHidden,
  } = studio;

  if (panelsHidden || !layersSearchOpen) {
    return null;
  }

  return (
    <aside
      aria-label="图层开关与实体快搜"
      className="wms-glass-elevated pointer-events-auto fixed right-4 top-[68px] z-30 hidden max-h-[calc(100vh-148px)] w-[316px] flex-col overflow-hidden rounded-2xl md:flex"
    >
      <div className="flex items-center justify-between border-b border-[var(--wms-border)] px-4 py-3">
        <div className="flex items-center gap-2">
          <h2 className="m-0 inline-flex items-center gap-1.5 text-[14px] font-semibold text-[var(--wms-text)]">
            <Search className="h-4 w-4 text-[var(--wms-accent)]" />
            图层与实体快搜
          </h2>
          <kbd className="rounded-md border border-[var(--wms-border)] bg-[var(--wms-surface)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--wms-text-muted)]">
            Ctrl+K
          </kbd>
        </div>
        <button
          type="button"
          onClick={() => setLayersSearchOpen(false)}
          aria-label="关闭图层与搜索抽屉 (Esc)"
          title="关闭 (Esc)"
          className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--wms-text-muted)] transition-colors hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="wms-scroll flex-1 overflow-y-auto p-3.5">
        <LayersAndSearchContent
          studio={studio}
          focusToken={layersSearchFocusToken}
          onSelectEntity={() => setLayersSearchOpen(false)}
        />
      </div>
    </aside>
  );
}

/**
 * Compatibility wrapper rendering both on-demand drawers cleanly.
 */
export function LeftPanel({ studio }: LeftPanelProps) {
  return (
    <>
      <GenerateDrawer studio={studio} />
      <LayersSearchDrawer studio={studio} />
    </>
  );
}
