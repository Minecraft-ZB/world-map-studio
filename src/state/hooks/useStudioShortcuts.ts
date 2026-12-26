/**
 * World Map Studio — Modal-Safe Global Keyboard Shortcuts Hook (`useStudioShortcuts.ts`)
 *
 * Extracted from `useMapStudio.ts` (Wave 2 Slice D decomposition).
 * Respects `e.defaultPrevented`, open modals/dialogs, and focused interactive controls
 * (`[role="dialog"], [role="alertdialog"], button, a`, editable inputs).
 */

import { useEffect, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type { AppMode, AtlasManifest, Vec2 } from '../../schema';
import type {
  CityBlueprintModalState,
  EntitySelection,
  PendingRegenerateState,
  PendingSnapshotSwitchState,
  RouteDraftState,
  StudioRuntimeConfig,
  StudioTool,
  ToolSettings,
} from '../types';

export interface UseStudioShortcutsParams {
  configRef: MutableRefObject<StudioRuntimeConfig>;
  modeRef: MutableRefObject<AppMode>;
  atlasManifestRef: MutableRefObject<AtlasManifest>;
  activeNodeIdRef: MutableRefObject<string>;
  toolSettingsRef: MutableRefObject<ToolSettings>;
  polygonDraftRef: MutableRefObject<Vec2[]>;
  geoDraftRef: MutableRefObject<Vec2[]>;

  activeTool: StudioTool;
  aiCropMode: boolean;
  aiExtractOpen: boolean;
  cityBlueprintModalState: CityBlueprintModalState;
  generateDrawerOpen: boolean;
  importExportOpen: boolean;
  layersSearchOpen: boolean;
  pendingRegenerate: PendingRegenerateState | null;
  pendingSnapshotSwitch: PendingSnapshotSwitchState | null;
  routeDraft: RouteDraftState | null;
  scalePopoverOpen: boolean;
  selection: EntitySelection | null;
  twoPointCalibrationActive: boolean;

  setAiExtractOpen: Dispatch<SetStateAction<boolean>>;
  setCityBlueprintModalState: Dispatch<SetStateAction<CityBlueprintModalState>>;
  setGenerateDrawerOpen: Dispatch<SetStateAction<boolean>>;
  setGeoDraft: Dispatch<SetStateAction<Vec2[]>>;
  setImportExportOpen: Dispatch<SetStateAction<boolean>>;
  setLayersSearchOpen: Dispatch<SetStateAction<boolean>>;
  setPanelsHidden: Dispatch<SetStateAction<boolean>>;
  setPendingRegenerate: Dispatch<SetStateAction<PendingRegenerateState | null>>;
  setPendingSnapshotSwitch: Dispatch<SetStateAction<PendingSnapshotSwitchState | null>>;
  setPolygonDraft: Dispatch<SetStateAction<Vec2[]>>;
  setRouteDraft: Dispatch<SetStateAction<RouteDraftState | null>>;
  setScalePopoverOpen: Dispatch<SetStateAction<boolean>>;
  setSelection: Dispatch<SetStateAction<EntitySelection | null>>;
  setActiveToolState: Dispatch<SetStateAction<StudioTool>>;

  cancelAiCropSelection: () => void;
  cancelTwoPointCalibration: () => void;
  commitGeoDraft: () => boolean;
  commitPolygonDraft: () => boolean;
  fitToScreen: (animate?: boolean) => void;
  navigateToParentNode: () => void;
  openLayersSearch: (focusInput?: boolean) => void;
  popGeoDraftPoint: () => void;
  popPolygonDraftPoint: () => void;
  redo: () => void;
  requestMobileSheetTab: (tab: 'generate' | 'layers' | 'timeline' | 'inspector') => void;
  setActiveTool: (tool: StudioTool) => void;
  undo: () => void;
}

export function useStudioShortcuts(p: UseStudioShortcutsParams): void {
  const {
    configRef,
    modeRef,
    atlasManifestRef,
    activeNodeIdRef,
    toolSettingsRef,
    polygonDraftRef,
    geoDraftRef,
    activeTool,
    aiCropMode,
    aiExtractOpen,
    cityBlueprintModalState,
    generateDrawerOpen,
    importExportOpen,
    layersSearchOpen,
    pendingRegenerate,
    pendingSnapshotSwitch,
    routeDraft,
    scalePopoverOpen,
    selection,
    twoPointCalibrationActive,
    setAiExtractOpen,
    setCityBlueprintModalState,
    setGenerateDrawerOpen,
    setGeoDraft,
    setImportExportOpen,
    setLayersSearchOpen,
    setPanelsHidden,
    setPendingRegenerate,
    setPendingSnapshotSwitch,
    setPolygonDraft,
    setRouteDraft,
    setScalePopoverOpen,
    setSelection,
    setActiveToolState,
    cancelAiCropSelection,
    cancelTwoPointCalibration,
    commitGeoDraft,
    commitPolygonDraft,
    fitToScreen,
    navigateToParentNode,
    openLayersSearch,
    popGeoDraftPoint,
    popPolygonDraftPoint,
    redo,
    requestMobileSheetTab,
    setActiveTool,
    undo,
  } = p;

  useEffect(() => {
    if (configRef.current.mode === 'embed') return;

    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isEditable =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      // Global quick entity search & layers drawer shortcut: Ctrl+K / Cmd+K
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (typeof window !== 'undefined' && window.innerWidth < 768) {
          requestMobileSheetTab('layers');
        } else {
          openLayersSearch(true);
        }
        return;
      }

      if (e.key === 'Escape') {
        if (e.defaultPrevented) return;
        if (twoPointCalibrationActive) {
          cancelTwoPointCalibration();
          return;
        }
        if (scalePopoverOpen) {
          setScalePopoverOpen(false);
          return;
        }
        if (aiCropMode) {
          cancelAiCropSelection();
          return;
        }
        if (aiExtractOpen) {
          setAiExtractOpen(false);
          return;
        }
        if (cityBlueprintModalState.open) {
          setCityBlueprintModalState((prev) => ({ ...prev, open: false }));
          return;
        }
        if (pendingSnapshotSwitch) {
          setPendingSnapshotSwitch(null);
          return;
        }
        if (importExportOpen) {
          setImportExportOpen(false);
          return;
        }
        if (pendingRegenerate) {
          setPendingRegenerate(null);
          return;
        }
        if (layersSearchOpen) {
          setLayersSearchOpen(false);
          return;
        }
        if (generateDrawerOpen) {
          setGenerateDrawerOpen(false);
          return;
        }
        if (polygonDraftRef.current.length > 0) {
          setPolygonDraft([]);
          return;
        }
        if (geoDraftRef.current.length > 0) {
          setGeoDraft([]);
          return;
        }
        if (routeDraft) {
          setRouteDraft(null);
          return;
        }
        if (selection) {
          setSelection(null);
          return;
        }
        if (activeTool !== 'select') {
          setActiveToolState('select');
          return;
        }
        return;
      }

      const hasOpenModal =
        aiExtractOpen ||
        cityBlueprintModalState.open ||
        importExportOpen ||
        pendingRegenerate !== null ||
        pendingSnapshotSwitch !== null ||
        scalePopoverOpen;
      const isInteractiveControl = Boolean(
        typeof target?.closest === 'function' &&
          target.closest('[role="dialog"], [role="alertdialog"], button, a'),
      );

      if (isEditable || hasOpenModal || isInteractiveControl) return;

      // Enter in realm polygon mode closes & commits draft polygon
      if (
        e.key === 'Enter' &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        modeRef.current === 'editor' &&
        activeTool === 'realm' &&
        toolSettingsRef.current.realmToolMode === 'polygon' &&
        polygonDraftRef.current.length >= 3
      ) {
        e.preventDefault();
        commitPolygonDraft();
        return;
      }

      // Enter in terrain river/lake draw mode commits draft river/lake
      if (
        e.key === 'Enter' &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        modeRef.current === 'editor' &&
        activeTool === 'terrain' &&
        ((toolSettingsRef.current.terrainBrushMode === 'river' &&
          geoDraftRef.current.length >= 2) ||
          (toolSettingsRef.current.terrainBrushMode === 'lake' &&
            geoDraftRef.current.length >= 3))
      ) {
        e.preventDefault();
        commitGeoDraft();
        return;
      }

      // Undo / Redo
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        if (modeRef.current !== 'editor') return;
        e.preventDefault();
        if (e.shiftKey) {
          redo();
        } else {
          undo();
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        if (modeRef.current !== 'editor') return;
        e.preventDefault();
        redo();
        return;
      }

      // Tab: toggle zen canvas mode
      if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        setPanelsHidden((prev) => !prev);
        return;
      }

      // Backspace in realm polygon mode pops the last vertex
      if (
        e.key === 'Backspace' &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        modeRef.current === 'editor' &&
        activeTool === 'realm' &&
        toolSettingsRef.current.realmToolMode === 'polygon' &&
        polygonDraftRef.current.length > 0
      ) {
        e.preventDefault();
        popPolygonDraftPoint();
        return;
      }

      // Backspace in terrain river/lake mode pops the last drawn point
      if (
        e.key === 'Backspace' &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        modeRef.current === 'editor' &&
        activeTool === 'terrain' &&
        (toolSettingsRef.current.terrainBrushMode === 'river' ||
          toolSettingsRef.current.terrainBrushMode === 'lake') &&
        geoDraftRef.current.length > 0
      ) {
        e.preventDefault();
        popGeoDraftPoint();
        return;
      }

      // Backspace (outside editable inputs & modals): return to parent atlas node
      if (
        e.key === 'Backspace' &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !aiExtractOpen &&
        !cityBlueprintModalState.open &&
        !importExportOpen &&
        !pendingRegenerate &&
        !pendingSnapshotSwitch
      ) {
        const curStub = atlasManifestRef.current.nodes[activeNodeIdRef.current];
        if (curStub?.parentNodeId) {
          e.preventDefault();
          navigateToParentNode();
          return;
        }
      }

      if (e.ctrlKey || e.metaKey || e.altKey) return;

      // Single-key tool shortcuts in editor mode
      if (modeRef.current === 'editor') {
        switch (e.key.toLowerCase()) {
          case 'v':
            setActiveTool('select');
            return;
          case 'p':
            setActiveTool('settlement');
            return;
          case 'l':
            setActiveTool('route');
            return;
          case 't':
            setActiveTool('annotation');
            return;
          case 'b':
            setActiveTool('terrain');
            return;
          case 'r':
            setActiveTool('realm');
            return;
        }
      }

      // Fit full map with 0
      if (e.key === '0') {
        fitToScreen(true);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activeNodeIdRef,
    activeTool,
    aiCropMode,
    aiExtractOpen,
    atlasManifestRef,
    cancelAiCropSelection,
    cancelTwoPointCalibration,
    cityBlueprintModalState.open,
    commitGeoDraft,
    commitPolygonDraft,
    configRef,
    fitToScreen,
    generateDrawerOpen,
    geoDraftRef,
    importExportOpen,
    layersSearchOpen,
    modeRef,
    navigateToParentNode,
    openLayersSearch,
    pendingRegenerate,
    pendingSnapshotSwitch,
    polygonDraftRef,
    popGeoDraftPoint,
    popPolygonDraftPoint,
    redo,
    requestMobileSheetTab,
    routeDraft,
    scalePopoverOpen,
    selection,
    setActiveTool,
    setActiveToolState,
    setAiExtractOpen,
    setCityBlueprintModalState,
    setGenerateDrawerOpen,
    setGeoDraft,
    setImportExportOpen,
    setLayersSearchOpen,
    setPanelsHidden,
    setPendingRegenerate,
    setPendingSnapshotSwitch,
    setPolygonDraft,
    setRouteDraft,
    setScalePopoverOpen,
    setSelection,
    toolSettingsRef,
    twoPointCalibrationActive,
    undo,
  ]);
}
