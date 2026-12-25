/**
 * World Map Studio — Root Application Shell (`src/App.tsx`)
 *
 * Living Map Director's Desk shell synchronized seamlessly across all 3 themes
 * and all 3 launch modes (`editor` | `viewer` | `embed`):
 * - Full-bleed canvas (>= 85% visible area on desktop first screen)
 * - Floating TopBar + on-demand Generate & Layers/Search (Ctrl+K) drawers
 * - 48px vertical left ToolDock + bottom-center Director's TimelineBar
 * - Mobile conflict-free mini timeline + collapsible tools + three-state sheet
 * - Non-native overwrite & unsaved-snapshot-switch confirmation guards
 */

import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import { buildThemeCssVariables, useMapStudio } from './state';
import {
  AiExtractModal,
  AtlasBreadcrumb,
  CityBlueprintModal,
  ConfirmDialog,
  GenerateDrawer,
  ImportExportModal,
  InspectorDrawer,
  LayersSearchDrawer,
  MapViewport,
  MobileSheet,
  ScaleCalibratePopover,
  SnapshotSwitchGuardDialog,
  TimelineBar,
  ToastBanner,
  ToolDock,
  TopBar,
  ZLayerElevator,
} from './ui';

export function App() {
  const studio = useMapStudio();
  const [mobileSheetExpanded, setMobileSheetExpanded] = useState(false);

  const themeVars = useMemo(() => {
    const baseVars = buildThemeCssVariables(studio.theme);
    // Guarantee >= 4.5:1 WCAG AA contrast on Tracing Overlay light accent & danger chrome
    if ((studio.theme.id as string) === 'tracing-overlay') {
      return {
        ...baseVars,
        '--wms-accent': '#0369a1',
        '--wms-accent-soft': 'rgba(3, 105, 161, 0.14)',
        '--wms-danger': '#b91c1c',
        '--wms-danger-soft': 'rgba(185, 28, 28, 0.13)',
        '--wm-accent': '#0369a1',
        '--wm-accent-soft': 'rgba(3, 105, 161, 0.14)',
        '--wm-danger': '#b91c1c',
        '--wm-danger-soft': 'rgba(185, 28, 28, 0.13)',
      } as CSSProperties;
    }
    return baseVars as CSSProperties;
  }, [studio.theme]);

  useEffect(() => {
    document.documentElement.style.colorScheme = studio.theme.isDark ? 'dark' : 'light';
  }, [studio.theme.isDark]);

  const defaultGuardSnapshotLabel = `第${studio.document.timeline.snapshots.length + 1}章`;
  const hasTopBreadcrumb =
    studio.atlasBreadcrumb.length > 1 ||
    (studio.aiAutoState.running && !studio.aiExtractOpen) ||
    (!studio.aiExtractOpen &&
      !studio.backdropAiHintDismissed &&
      Boolean(studio.document.view.backdrop) &&
      studio.document.layers.realms.length === 0 &&
      studio.document.layers.settlements.length === 0 &&
      studio.document.layers.routes.length === 0);
  const hasStreetQuickBar =
    !studio.isEmbed &&
    !studio.panelsHidden &&
    studio.mode === 'editor' &&
    Boolean(studio.scene.streetLayout) &&
    !studio.aiCropMode &&
    !studio.twoPointCalibration.active;

  return (
    <main
      style={themeVars}
      className="relative h-full w-full overflow-hidden bg-[var(--wms-surface-solid)] text-[var(--wms-text)] transition-colors duration-150"
      data-theme={studio.theme.id}
      data-mode={studio.mode}
    >
      {/* 100% Full-Bleed Dual-Layer Map Canvas + Synchronized SVG Overlay */}
      <MapViewport studio={studio} />

      {/* Studio Chrome (Strictly hidden in embed mode) */}
      {!studio.isEmbed && (
        <>
          <TopBar studio={studio} />
          <AtlasBreadcrumb studio={studio} />
          <GenerateDrawer studio={studio} />
          <LayersSearchDrawer studio={studio} />
          <InspectorDrawer studio={studio} />
          <ZLayerElevator studio={studio} hiddenOnMobile={mobileSheetExpanded} />
          <ToolDock studio={studio} hiddenOnMobile={mobileSheetExpanded} />
          <TimelineBar studio={studio} hiddenOnMobile={mobileSheetExpanded} />
          <MobileSheet studio={studio} onExpandedChange={setMobileSheetExpanded} />
          <ImportExportModal studio={studio} />
          <CityBlueprintModal studio={studio} />
          <AiExtractModal studio={studio} />
          <ScaleCalibratePopover studio={studio} />
          <ConfirmDialog
            open={studio.pendingRegenerate !== null}
            title="确认重新生成世界？"
            description={
              studio.pendingRegenerate?.description ??
              '重新生成将覆盖当前的手动编辑与章节快照。'
            }
            confirmLabel="覆盖并重新生成"
            cancelLabel="取消"
            onConfirm={studio.confirmRegenerate}
            onCancel={studio.cancelRegenerate}
          />
          <ConfirmDialog
            open={studio.pendingBackdropReplace !== null}
            title={studio.pendingBackdropReplace?.title ?? '确认改贴现成城图？'}
            description={
              studio.pendingBackdropReplace?.description ??
              '改贴现成城图将清空当前程序化建筑与街道，按 Ctrl+Z 可撤销恢复。'
            }
            confirmLabel="确认改贴城图"
            cancelLabel="保留当前城池"
            onConfirm={studio.confirmBackdropReplace}
            onCancel={studio.cancelBackdropReplace}
          />
          <SnapshotSwitchGuardDialog
            pending={studio.pendingSnapshotSwitch}
            defaultNewLabel={defaultGuardSnapshotLabel}
            onOverwriteAndSwitch={studio.resolveSnapshotSwitchOverwrite}
            onSaveAsNewAndSwitch={studio.resolveSnapshotSwitchSaveAsNew}
            onDiscardAndSwitch={studio.resolveSnapshotSwitchDiscard}
            onCancel={studio.cancelSnapshotSwitch}
          />
          <ToastBanner
            toast={studio.toast}
            onDismiss={studio.dismissToast}
            offsetForBreadcrumb={hasTopBreadcrumb}
            offsetForQuickBar={hasStreetQuickBar}
          />
        </>
      )}
    </main>
  );
}

export default App;
