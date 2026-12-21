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

  const themeVars = useMemo(
    () => buildThemeCssVariables(studio.theme) as CSSProperties,
    [studio.theme],
  );

  useEffect(() => {
    document.documentElement.style.colorScheme = studio.theme.isDark ? 'dark' : 'light';
  }, [studio.theme.isDark]);

  const defaultGuardSnapshotLabel = `第${studio.document.timeline.snapshots.length + 1}章`;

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
            offsetForBreadcrumb={
              studio.atlasBreadcrumb.length > 1 ||
              (studio.aiAutoState.running && !studio.aiExtractOpen) ||
              (!studio.aiExtractOpen &&
                !studio.backdropAiHintDismissed &&
                Boolean(studio.document.view.backdrop) &&
                studio.document.layers.realms.length === 0 &&
                studio.document.layers.settlements.length === 0 &&
                studio.document.layers.routes.length === 0)
            }
          />
        </>
      )}
    </main>
  );
}

export default App;
