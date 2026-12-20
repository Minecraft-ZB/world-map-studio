/**
 * World Map Studio — Root Application Shell (`src/App.tsx`)
 *
 * Canvas-first interactive layout synchronized seamlessly across all 3 themes
 * and all 3 launch modes (`editor` | `viewer` | `embed`).
 */

import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import { buildThemeCssVariables, useMapStudio } from './state';
import {
  ConfirmDialog,
  ImportExportModal,
  InspectorDrawer,
  LeftPanel,
  MapViewport,
  MobileSheet,
  ToastBanner,
  ToolDock,
  TopBar,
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

  return (
    <main
      style={themeVars}
      className="relative h-full w-full overflow-hidden bg-[var(--wms-surface-solid)] text-[var(--wms-text)]"
      data-theme={studio.theme.id}
      data-mode={studio.mode}
    >
      {/* 100% Full-Bleed Dual-Layer Map Canvas + Synchronized SVG Overlay */}
      <MapViewport studio={studio} />

      {/* Studio Chrome (Strictly hidden in embed mode) */}
      {!studio.isEmbed && (
        <>
          <TopBar studio={studio} />
          <LeftPanel studio={studio} />
          <InspectorDrawer studio={studio} />
          <ToolDock studio={studio} hiddenOnMobile={mobileSheetExpanded} />
          <MobileSheet studio={studio} onExpandedChange={setMobileSheetExpanded} />
          <ImportExportModal studio={studio} />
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
          <ToastBanner toast={studio.toast} onDismiss={studio.dismissToast} />
        </>
      )}
    </main>
  );
}

export default App;
