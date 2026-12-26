// @vitest-environment jsdom
/**
 * Wave 3 Slice 1 — Real jsdom/RTL Tests for Panels, Dialogs & Controls
 *
 * Covers:
 * - `UI-02` / `ADP-04`: `TopBar` renders persistent alert pill for `saveState === 'error'` and `'memory-only'`
 * - `UI-28`: `ZLayerElevator` aria-labels never contain duplicated `"层层"`
 * - `UI-27`: `ConfirmDialog` + `useDialogFocusTrap` traps `Tab`/`Shift+Tab`, sets initial focus, restores focus
 * - `UI-09`: `ToastBanner` renders with `z-[60]` above modals
 * - `UI-22`: `ScaleCalibratePopover` converts physical width cleanly across `m`/`km`/`mi`/`leagues`
 * - `UI-19`: `InspectorDrawer` exposes editable region fields in editor mode and locks them in read-only mode
 * - `UI-21`: `ImportExportModal` shows manual-edit warning callout above Embed URL
 */

import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useMapStudio, type UseMapStudioReturn } from '../../src/state';
import { ConfirmDialog } from '../../src/ui/ConfirmDialog';
import { ImportExportModal } from '../../src/ui/ImportExportModal';
import { InspectorDrawer } from '../../src/ui/InspectorDrawer';
import { ScaleCalibratePopover } from '../../src/ui/ScaleCalibratePopover';
import { ToastBanner } from '../../src/ui/ToastBanner';
import { TopBar } from '../../src/ui/TopBar';
import { ZLayerElevator } from '../../src/ui/ZLayerElevator';

import type * as AdaptersModule from '../../src/adapters';
vi.mock('../../src/adapters', async (importOriginal) => {
  const actual = await importOriginal<typeof AdaptersModule>();
  class MockIndexedDbStorageAdapter {
    save = vi.fn(() => Promise.resolve());
    saveAtlas = vi.fn(() =>
      Promise.resolve({ atlasId: 'a', nodeCount: 1, writtenNodeCount: 1, updatedAt: '' }),
    );
    loadLatest = vi.fn(() => Promise.resolve(null));
    loadLatestAtlas = vi.fn(() => Promise.resolve(null));
    load = vi.fn(() => Promise.reject(new Error('not found')));
    loadAtlas = vi.fn(() => Promise.resolve(null));
    list = vi.fn(() => Promise.resolve({ items: [], total: 0 }));
    delete = vi.fn(() => Promise.resolve());
    getBlob = vi.fn(() => Promise.resolve(null));
    putBlob = vi.fn(() => Promise.resolve());
    isFallbackActive = vi.fn(() => false);
    gcOrphanBlobs = vi.fn(() => Promise.resolve({ deletedCount: 0, freedBytes: 0 }));
  }
  return {
    ...actual,
    IndexedDbStorageAdapter: MockIndexedDbStorageAdapter,
  };
});

beforeEach(() => {
  window.history.replaceState(null, '', '/?seed=ui-panels-test-7');
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }));
  // jsdom reports empty rects; provide non-empty rect so focus-trap visibility filter sees controls
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(
    () =>
      ({
        length: 1,
        0: { x: 0, y: 0, width: 100, height: 32 },
        item: () => ({ x: 0, y: 0, width: 100, height: 32 }),
        [Symbol.iterator]: function* () {
          yield { x: 0, y: 0, width: 100, height: 32 };
        },
      }) as unknown as DOMRectList,
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

function createStudio(): UseMapStudioReturn {
  return renderHook(() => useMapStudio()).result.current;
}

describe('TopBar save-status alerts (UI-02, ADP-04)', () => {
  it('renders persistent alert pills for error and memory-only states', () => {
    const base = createStudio();
    const openImportExport = vi.fn();

    const { rerender } = render(
      <TopBar studio={{ ...base, saveState: 'error', openImportExport }} />,
    );
    const errAlert = screen.getByRole('alert');
    expect(errAlert).toHaveTextContent('保存失败·备份');
    fireEvent.click(errAlert);
    expect(openImportExport).toHaveBeenCalledWith('project');

    rerender(<TopBar studio={{ ...base, saveState: 'memory-only', openImportExport }} />);
    expect(screen.getByRole('alert')).toHaveTextContent('仅内存暂存');

    rerender(<TopBar studio={{ ...base, saveState: 'saved', openImportExport }} />);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('ZLayerElevator labels (UI-28)', () => {
  it('never emits duplicated "层层" in aria-labels across enabled layers', () => {
    const { result } = renderHook(() => useMapStudio());
    act(() => {
      result.current.enableZLayer('subterranean', '地下层');
      result.current.enableZLayer('bathymetry', '海深层');
    });

    const { container } = render(<ZLayerElevator studio={result.current} />);
    const labelled = container.querySelectorAll('[aria-label]');
    expect(labelled.length).toBeGreaterThan(0);
    for (const el of Array.from(labelled)) {
      const label = el.getAttribute('aria-label') ?? '';
      expect(label).not.toContain('层层');
    }
  });
});

describe('ConfirmDialog + useDialogFocusTrap (UI-27)', () => {
  it('moves initial focus inside dialog, cycles Tab/Shift+Tab, and restores focus on close', () => {
    const opener = document.createElement('button');
    opener.textContent = 'Open';
    document.body.appendChild(opener);
    opener.focus();
    expect(document.activeElement).toBe(opener);

    const onConfirm = vi.fn();
    const onCancel = vi.fn();

    const { rerender } = render(
      <ConfirmDialog
        open={true}
        title="确认操作"
        description="测试焦点陷阱"
        confirmLabel="确定"
        cancelLabel="取消"
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );

    const cancelBtn = screen.getByRole('button', { name: '取消' });
    const confirmBtn = screen.getByRole('button', { name: '确定' });
    expect(document.activeElement).toBe(cancelBtn);

    // Tab forward from last -> wraps to first
    confirmBtn.focus();
    fireEvent.keyDown(window, { key: 'Tab' });
    expect(document.activeElement).toBe(cancelBtn);

    // Shift+Tab backward from first -> wraps to last
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(confirmBtn);

    rerender(
      <ConfirmDialog
        open={false}
        title="确认操作"
        description="测试焦点陷阱"
        confirmLabel="确定"
        cancelLabel="取消"
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });
});

describe('ToastBanner layering (UI-09)', () => {
  it('renders at z-[60] above modals and dispatches dismiss', () => {
    const onDismiss = vi.fn();
    render(
      <ToastBanner
        toast={{ id: 1, message: '保存提示', tone: 'warning' }}
        onDismiss={onDismiss}
      />,
    );
    const status = screen.getByRole('status');
    expect(status.className).toContain('z-[60]');
    expect(status).toHaveTextContent('保存提示');
    fireEvent.click(screen.getByRole('button', { name: '关闭提示' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});

describe('ScaleCalibratePopover 4-unit conversion (UI-22)', () => {
  it('converts total width accurately across km -> m -> mi -> leagues', () => {
    const { result } = renderHook(() => useMapStudio());
    act(() => {
      result.current.applyScaleUpdate({ totalWidth: 4000, units: 'km' });
      result.current.openScalePopover();
    });

    render(<ScaleCalibratePopover studio={result.current} />);

    const widthInput = screen.getByLabelText('整张地图总宽度') as HTMLInputElement;
    const unitSelect = screen.getByLabelText('距离单位') as HTMLSelectElement;
    expect(Number(widthInput.value)).toBeCloseTo(4000, 1);

    fireEvent.change(unitSelect, { target: { value: 'm' } });
    expect(Number(widthInput.value)).toBeCloseTo(4_000_000, 0);

    fireEvent.change(unitSelect, { target: { value: 'mi' } });
    expect(Number(widthInput.value)).toBeCloseTo(4000 / 1.609344, 0);

    fireEvent.change(unitSelect, { target: { value: 'leagues' } });
    // 4000 km / 4.828032 km per league ≈ 828.49 (must NOT stay 4000!)
    expect(Number(widthInput.value)).toBeLessThan(900);
    expect(Number(widthInput.value)).toBeGreaterThan(700);
  });
});

describe('InspectorDrawer editable regions (UI-19)', () => {
  it('allows editing region name/kind/summary in editor mode and locks inputs in viewer mode', () => {
    const { result } = renderHook(() => useMapStudio());
    const region = result.current.document.layers.regions[0];
    expect(region).toBeDefined();

    act(() => {
      result.current.setSelection({ layer: 'regions', entityId: region.id });
    });

    const { rerender } = render(<InspectorDrawer studio={result.current} />);

    const nameInput = screen.getByLabelText('地理区域名称') as HTMLInputElement;
    const kindSelect = screen.getByLabelText('地理区域类型') as HTMLSelectElement;
    const summaryInput = screen.getByLabelText('地理区域简介') as HTMLTextAreaElement;

    expect(nameInput).not.toBeDisabled();
    expect(kindSelect).not.toBeDisabled();
    expect(summaryInput).not.toBeDisabled();

    fireEvent.change(nameInput, { target: { value: '苍翠群岭' } });
    fireEvent.blur(nameInput);
    expect(
      result.current.document.layers.regions.find((r) => r.id === region.id)?.name,
    ).toBe('苍翠群岭');

    rerender(<InspectorDrawer studio={{ ...result.current, isReadOnly: true }} />);
    expect(screen.getByLabelText('地理区域名称')).toBeDisabled();
    expect(screen.getByLabelText('地理区域类型')).toBeDisabled();
    expect(screen.getByLabelText('地理区域简介')).toBeDisabled();
    expect(screen.queryByRole('button', { name: /删除地理区域/ })).toBeNull();
  });
});

describe('ImportExportModal embed warning (UI-21)', () => {
  it('displays manual-edit warning callout above Embed URL when document has edits', () => {
    const { result } = renderHook(() => useMapStudio());
    act(() => {
      result.current.runMutation(
        { type: 'meta:update', patch: { title: '已修改世界' } },
        { actor: 'user', summary: 'edit' },
      );
      result.current.openImportExport('embed');
    });

    expect(result.current.hasManualEdits).toBe(true);
    render(<ImportExportModal studio={result.current} />);
    expect(screen.getByText(/不包含手动编辑、快照或导入底图/)).toBeInTheDocument();
  });
});
