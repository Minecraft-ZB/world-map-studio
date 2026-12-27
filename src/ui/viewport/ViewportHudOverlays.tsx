import { AtlasWindows } from './AtlasWindows';
/**
 * World Map Studio — Viewport HUD Overlays
 *
 * Floating HUD controls and legends:
 * - Full-auto AI streaming progress banner & empty-backdrop AI hint bar
 * - Street sub-map quickbar (reroll seed, reshape city, worldbook rebuild, replace city image, scale)
 * - Clickable bottom-left scale bar trigger
 * - Elevation color-band legend
 * - Collapsible 6-zone city functional legend & live zone hover pill
 * - Minimal Zoom / LOD / 1:1 / Fit capsule
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  ChevronDown,
  Dices,
  Image as ImageIcon,
  Landmark,
  Loader2,
  Maximize2,
  Minus,
  Mountain,
  Plus,
  Ruler,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import { queryWorldbookForCity } from '../../adapters';
import {
  ZOOM_LOD_LABELS_ZH,
  computeDisplayZoomPercent,
  computeNative1to1Scale,
  getZoomLodTier,
} from '../../renderer';
import {
  collectOtherOverworldSettlementNames,
  type UseMapStudioReturn,
} from '../../state';
import {
  CITY_URBAN_ZONE_LEGEND_ITEMS,
  CITY_URBAN_ZONE_META,
  getElevationLegendStops,
  type CityZoneHoverInfo,
  type ScaleBarTriggerRect,
} from './viewportHelpers';

const metroLegend=[
  {id:'core',label:'商务核心',swatch:'#65768c'},
  {id:'commercial',label:'商住混合',swatch:'#ac998a'},
  {id:'residential',label:'居住街区',swatch:'#97a6a9'},
  {id:'workshop',label:'仓储产业',swatch:'#7795ac'},
  {id:'park',label:'城市公园',swatch:'#95c18e'},
  {id:'water',label:'河道水面',swatch:'#7abbda'},
];

export interface ViewportHudOverlaysProps {
  studio: UseMapStudioReturn;
  viewportDpr: number;
  scaleBarTriggerRect: ScaleBarTriggerRect;
  shouldShowCityZonePill: boolean;
  cityZoneHover: CityZoneHoverInfo | null;
  isPanning: boolean;
  isDraggingSettlement: boolean;
  showAutoRunningBar: boolean;
  showEmptyBackdropAiHint: boolean;
  showStreetQuickBar: boolean;
  topBannerOffsetClass: string;
}

export function ViewportHudOverlays({
  studio,
  viewportDpr,
  scaleBarTriggerRect,
  shouldShowCityZonePill,
  cityZoneHover,
  isPanning,
  isDraggingSettlement,
  showAutoRunningBar,
  showEmptyBackdropAiHint,
  showStreetQuickBar,
  topBannerOffsetClass,
}: ViewportHudOverlaysProps) {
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
    openAiExtract,
    aiAutoState,
    stopAutoAiExtraction,
    dismissBackdropAiHint,
    selection,
    activeBackdrop,
    requestReplaceCityBackdrop,
    activeZLayer,
    rerollStreetLayout,
    rebuildCurrentCityFromWorldbook,
    mountedWorldbook,
    openCityBlueprintModal,
    scalePopoverOpen,
    toggleScalePopover,
    openScalePopover,
    twoPointCalibration,
    zoomByFactor,
    zoomToScale,
    fitToScreen,
  } = studio;

  const [cityZoneLegendOpen, setCityZoneLegendOpen] = useState<boolean>(false);
  const [elevationOpen, setElevationOpen] = useState(false);
  const streetBackdropInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!shouldShowCityZonePill) {
      setCityZoneLegendOpen(false);
    }
  }, [shouldShowCityZonePill]);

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

  const transit=useMemo(()=>{
    const l=scene.streetLayout;
    if(!l?.metropolis)return;
    const rail=l.streets.some(s=>s.kind==='rail'&&(!s.railService||s.railService==='intercity'));
    const tram=l.streets.some(s=>s.railService==='tram');
    const metro=l.streets.some(s=>s.railService==='metro');
    const commuter=l.streets.some(s=>s.railService==='commuter');
    const transfer=l.streets.some(s=>s.transfers?.length);
    return {rail,tram,metro,commuter,transfer};
  },[scene.streetLayout]);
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

  const compactElevation = viewport.viewportWidth < 1152 || generateDrawerOpen;
  const legendLeft = generateDrawerOpen ? 'left-2 md:left-[396px]' : 'left-2 sm:left-4';
  const elevationLegendStops = useMemo(
    () => getElevationLegendStops(theme.isDark),
    [theme.isDark],
  );

  const showClickableScaleBarTrigger =
    doc.view.layerVisibility.decorations &&
    !isEmbed &&
    !panelsHidden &&
    !twoPointCalibration.active &&
    viewport.viewportWidth > 0 &&
    viewport.viewportHeight > 0;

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

  return (
    <>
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

      {/* Street Sub-Map Canvas Quick Entry Pill (Reroll Seed / Reshape City / Replace Image / Scale) */}
      {mode==='editor' && !isEmbed && !panelsHidden && !showAutoRunningBar && !showEmptyBackdropAiHint &&
        !twoPointCalibration.active && !activeBackdrop && !studio.aiCropMode &&
        (doc.scaleKind==='district' || (!scene.streetLayout && (!doc.scaleKind || doc.scaleKind==='world' || doc.scaleKind==='region'))) && (
        <div role="group" aria-label="地图层级" onPointerDown={e=>e.stopPropagation()} onDoubleClick={e=>e.stopPropagation()}
          className={`wms-glass-elevated pointer-events-auto absolute left-1/2 z-20 flex max-w-[calc(100vw-24px)] -translate-x-1/2 items-center gap-1 overflow-x-auto whitespace-nowrap rounded-full border border-[var(--wms-border-strong)] p-1 text-xs text-[var(--wms-text)] shadow-sm ${topBannerOffsetClass}`}>
          <AtlasWindows studio={studio}/>
        </div>
      )}
      {showStreetQuickBar && doc.scaleKind!=='district' && (
        <div
          role="region"
          aria-label="街道子图快捷操作"
          onDoubleClick={e=>e.stopPropagation()}
          onPointerDown={(e) => e.stopPropagation()}
          className={`wms-glass-elevated pointer-events-auto absolute left-1/2 z-20 flex max-w-[calc(100vw-20px)] -translate-x-1/2 items-center gap-1 overflow-x-auto rounded-full border border-[var(--wms-border-strong)] px-2 py-1 text-[12px] text-[var(--wms-text)] shadow-sm ${topBannerOffsetClass}`}
        >
          <AtlasWindows studio={studio}/>
          <button type="button" onClick={studio.toggleCityProjection}
            aria-pressed={doc.view.cityProjection === 'birdseye'} aria-label="鸟瞰图"
            title="在老地图鸟瞰图与正俯视平面图之间切换，保留缩放和位置"
            className="inline-flex min-h-[28px] shrink-0 items-center rounded-full border border-[var(--wms-border)] px-2.5 font-semibold aria-pressed:bg-[var(--wms-accent)] aria-pressed:text-white">
            {doc.view.cityProjection === 'birdseye' ? '鸟瞰图' : '平面图'}
          </button>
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

      {/* Leave the map hierarchy and zoom controls accessible on narrow screens. */}
      {showElevationLegend && compactElevation && (
        <button type="button" aria-expanded={elevationOpen}
          className={`wms-glass pointer-events-auto absolute top-[144px] z-20 inline-flex items-center gap-1 rounded-full px-2.5 py-2 text-xs text-[var(--wms-text)] shadow-sm sm:top-[154px] ${legendLeft}`}
          onPointerDown={e => e.stopPropagation()} onClick={() => setElevationOpen(open => !open)}>
          <Mountain size={14}/>海拔图例<ChevronDown size={13} className={elevationOpen ? 'rotate-180' : ''}/>
        </button>
      )}
      {showElevationLegend && (!compactElevation || elevationOpen) && (
        <div
          role="region"
          aria-label="海拔高低色带图例"
          data-testid="elevation-color-legend"
          onPointerDown={(e) => e.stopPropagation()}
          className={`wms-glass pointer-events-auto absolute z-20 flex w-[308px] max-w-[calc(100vw-16px)] flex-col gap-1.5 rounded-xl border border-[var(--wms-border-strong)] px-2.5 py-2 text-[11px] text-[var(--wms-text)] shadow-sm ${
            compactElevation ? 'top-[184px] sm:top-[194px]' : 'top-[64px]'
          } ${legendLeft}`}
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

      {/* Tiny Unobtrusive Collapsible 6-Zone City Legend & Hover Readout Pill (top-right, stacks cleanly below StreetQuickBar at <=1280px & keeps 16px right clearance from drawers) */}
      {shouldShowCityZonePill && (
        <div
          role="region"
          aria-label="城市功能分区图例"
          data-testid="city-zone-legend-pill"
          onPointerDown={(e) => e.stopPropagation()}
          className={`pointer-events-auto absolute z-20 ${transit?'flex':'hidden'} flex-col items-end gap-1.5 transition-[right,top] duration-150 sm:flex ${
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
            title="点击展开或收起分区图例"
            className="wms-glass hidden sm:inline-flex items-center gap-1.5 rounded-full border border-[var(--wms-border)] px-2.5 py-1 text-[11px] font-medium text-[var(--wms-text)] shadow-xs transition-colors hover:bg-[var(--wms-surface-hover)]"
          >
            {transit ? <>
              {metroLegend.slice(0,3).map(item=><span key={item.id} className="h-2 w-2 rounded-sm" style={{backgroundColor:item.swatch}}/>)}
              分区图例
            </> : cityZoneHover && !isPanning && !isDraggingSettlement ? (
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

          {transit && (transit.rail||transit.tram||transit.metro||transit.commuter) && (
            <div aria-label="轨道交通图例" className="wms-glass flex max-w-[230px] flex-wrap items-center justify-end gap-x-3 gap-y-1.5 rounded-xl border border-[var(--wms-border)] px-2.5 py-1.5 text-[11px] text-[var(--wms-text)] shadow-xs">
              {transit.rail && <span className="inline-flex items-center gap-1">
                <svg width="25" height="10" aria-hidden="true">
                  <path d="M0 5h25" stroke="#455664" strokeWidth="4"/>
                  <path d="M0 5h25" stroke="white" strokeDasharray="5 4" strokeWidth="2"/>
                </svg>城际铁路
              </span>}
              {transit.commuter && <span className="inline-flex items-center gap-1">
                <svg width="24" height="10" aria-hidden="true">
                  <path d="M0 5h24" stroke="#245776" strokeWidth="4"/>
                  <path d="M0 5h24" stroke="white" strokeDasharray="6 4" strokeWidth="2"/>
                  <circle cx="12" cy="5" r="3" fill="white" stroke="#245776" strokeWidth="1.4"/>
                </svg>S 市域铁路
              </span>}
              {transit.metro && <span className="inline-flex items-center gap-1" title="不同颜色和编号代表不同地铁线">
                <svg width="23" height="11" aria-hidden="true">
                  <path d="M0 3h23" stroke="#b44769" strokeWidth="2.5"/>
                  <path d="M0 8h23" stroke="#4968b3" strokeWidth="2.5"/>
                </svg>M 地铁
              </span>}
              {transit.tram && <span className="inline-flex items-center gap-1" title="青绿色细线上的空心圆代表电车站">
                <svg width="25" height="10" aria-hidden="true">
                  <path d="M0 5h25" stroke="#087e89" strokeWidth="2"/>
                  <circle cx="12" cy="5" r="3" fill="white" stroke="#087e89" strokeWidth="1.6"/>
                </svg>T 有轨电车
              </span>}
              {transit.transfer && <span className="inline-flex items-center gap-1">
                <svg width="14" height="14" aria-hidden="true">
                  <circle cx="7" cy="7" r="5.3" fill="white" stroke="#1f374a" strokeWidth="1.8"/>
                  <circle cx="7" cy="7" r="2" fill="#1f374a"/>
                </svg>换乘
              </span>}
            </div>
          )}
          {cityZoneLegendOpen && viewport.viewportWidth>=640 && (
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
                {(transit?metroLegend:CITY_URBAN_ZONE_LEGEND_ITEMS).map((item) => (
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
    </>
  );
}
