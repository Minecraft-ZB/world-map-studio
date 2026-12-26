// @vitest-environment jsdom
/**
 * Wave 3 Slice 1 — Real jsdom/RTL Tests for `useMapStudio` State Machine
 *
 * Covers:
 * - `ENG-14`: COW undo/redo immutability & shared `extensions` reference across edits
 * - `UI-01`: `requestRegenerate` prompts confirmation when child atlas nodes exist
 * - `UI-02` / `UI-15`: `saveState` `'error'` & `'memory-only'` states + monotonic `saveSeqRef`
 * - `UI-03`: Global shortcuts (`Tab`, `v`, `Ctrl+Z`) suppressed inside modals or focused controls
 * - `UI-04`: `BaseMapDocument[]` import preserves meter scale (no 1000x inflation)
 * - `UI-19`: Region editing (`region:upsert`) and removal (`region:remove`)
 * - `XMOD-01`: Host bridge `map:load` / `map:generate` reset multi-node atlas cleanly
 */

import '@testing-library/jest-dom/vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mapDocumentToBaseMap } from '../../src/bridge';
import { buildRenderScene, generateDocument } from '../../src/engine';
import { createCommandMessage } from '../../src/integration';
import { useMapStudio } from '../../src/state';

const mockSave = vi.fn<() => Promise<void>>(() => Promise.resolve());
const mockSaveAtlas = vi.fn<() => Promise<{ atlasId: string; nodeCount: number; writtenNodeCount: number; updatedAt: string }>>(() =>
  Promise.resolve({ atlasId: 'a', nodeCount: 1, writtenNodeCount: 1, updatedAt: new Date().toISOString() }),
);
const mockIsFallbackActive = vi.fn<() => boolean>(() => false);
const mockLoadLatest = vi.fn<() => Promise<null>>(() => Promise.resolve(null));
const mockLoadLatestAtlas = vi.fn<() => Promise<null>>(() => Promise.resolve(null));

import type * as AdaptersModule from '../../src/adapters';
vi.mock('../../src/adapters', async (importOriginal) => {
  const actual = await importOriginal<typeof AdaptersModule>();
  class MockIndexedDbStorageAdapter {
    save = mockSave;
    saveAtlas = mockSaveAtlas;
    loadLatest = mockLoadLatest;
    loadLatestAtlas = mockLoadLatestAtlas;
    load = vi.fn(() => Promise.reject(new Error('not found')));
    loadAtlas = vi.fn(() => Promise.resolve(null));
    list = vi.fn(() => Promise.resolve({ items: [], total: 0 }));
    delete = vi.fn(() => Promise.resolve());
    getBlob = vi.fn(() => Promise.resolve(null));
    putBlob = vi.fn(() => Promise.resolve());
    isFallbackActive = mockIsFallbackActive;
    gcOrphanBlobs = vi.fn(() => Promise.resolve({ deletedCount: 0, freedBytes: 0 }));
  }
  return {
    ...actual,
    IndexedDbStorageAdapter: MockIndexedDbStorageAdapter,
  };
});

beforeEach(() => {
  vi.useFakeTimers();
  window.history.replaceState(null, '', '/?seed=state-test-42');
  mockSave.mockReset().mockResolvedValue(undefined);
  mockSaveAtlas.mockReset().mockResolvedValue({
    atlasId: 'a',
    nodeCount: 1,
    writtenNodeCount: 1,
    updatedAt: new Date().toISOString(),
  });
  mockIsFallbackActive.mockReset().mockReturnValue(false);
  mockLoadLatest.mockReset().mockResolvedValue(null);
  mockLoadLatestAtlas.mockReset().mockResolvedValue(null);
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
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('useMapStudio state machine', () => {
  it('preserves shared extensions object reference across COW undo/redo (ENG-14)', () => {
    const { result } = renderHook(() => useMapStudio());
    const initialExtRef = result.current.document.extensions;
    const initialTitle = result.current.document.meta.title;

    act(() => {
      result.current.runMutation(
        { type: 'meta:update', patch: { title: '新世界标题' } },
        { actor: 'user', summary: 'rename' },
      );
    });

    expect(result.current.document.meta.title).toBe('新世界标题');
    expect(result.current.document.extensions).toBe(initialExtRef);
    expect(result.current.canUndo).toBe(true);

    act(() => {
      result.current.undo();
    });

    expect(result.current.document.meta.title).toBe(initialTitle);
    expect(result.current.document.extensions).toBe(initialExtRef);
    expect(result.current.canRedo).toBe(true);

    act(() => {
      result.current.redo();
    });

    expect(result.current.document.meta.title).toBe('新世界标题');
    expect(result.current.document.extensions).toBe(initialExtRef);
  });

  it('prompts confirmation before regenerating when child atlas nodes exist even with clean overworld (UI-01)', async () => {
    const { result } = renderHook(() => useMapStudio());
    const stl = result.current.document.layers.settlements[0];
    expect(stl).toBeDefined();

    await act(async () => {
      await result.current.createAndEnterChildNode(
        {
          entityId: stl.id,
          layer: 'settlements',
          position: [stl.position[0], stl.position[1]],
        },
        { title: `${stl.name}街道`, generatorId: 'settlement-street' },
      );
    });

    expect(Object.keys(result.current.nodesById).length).toBeGreaterThan(1);

    act(() => {
      result.current.navigateToParentNode();
    });

    expect(result.current.atlasBreadcrumb.length).toBe(1);
    expect(result.current.hasManualEdits).toBe(true);

    act(() => {
      result.current.requestRegenerate('fresh-seed-999', result.current.document.generator.params);
    });

    expect(result.current.pendingRegenerate).not.toBeNull();
    expect(Object.keys(result.current.nodesById).length).toBeGreaterThan(1);

    act(() => {
      result.current.cancelRegenerate();
    });
    expect(result.current.pendingRegenerate).toBeNull();
  });

  it('surfaces saveState error, memory-only fallback, and guards stale autosaves monotonically (UI-02, UI-15)', async () => {
    let resolveFirst!: () => void;
    let rejectSecond!: (err: Error) => void;
    mockSave
      .mockImplementationOnce(
        () =>
          new Promise<void>((res) => {
            resolveFirst = res;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((_res, rej) => {
            rejectSecond = rej;
          }),
      );

    const { result } = renderHook(() => useMapStudio());

    // Edit #1 starts Save #1 (slow, will resolve later)
    act(() => {
      result.current.runMutation(
        { type: 'meta:update', patch: { title: 'Edit 1' } },
        { actor: 'user', summary: 'e1' },
      );
    });
    await act(async () => {
      vi.advanceTimersByTime(700);
    });
    expect(mockSave).toHaveBeenCalledTimes(1);

    // Edit #2 starts Save #2 (will fail!)
    act(() => {
      result.current.runMutation(
        { type: 'meta:update', patch: { title: 'Edit 2' } },
        { actor: 'user', summary: 'e2' },
      );
    });
    await act(async () => {
      vi.advanceTimersByTime(700);
    });
    expect(mockSave).toHaveBeenCalledTimes(2);

    // Fail Save #2 first
    await act(async () => {
      rejectSecond(new Error('QuotaExceededError'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.saveState).toBe('error');

    // Now slow Save #1 resolves — MUST NOT overwrite 'error' back to 'saved'!
    await act(async () => {
      resolveFirst();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.saveState).toBe('error');

    // When storage adapter switches to volatile memory-only fallback
    mockIsFallbackActive.mockReturnValue(true);
    mockSave.mockResolvedValueOnce(undefined);
    act(() => {
      result.current.runMutation(
        { type: 'meta:update', patch: { title: 'Edit 3' } },
        { actor: 'user', summary: 'e3' },
      );
    });
    await act(async () => {
      vi.advanceTimersByTime(700);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.saveState).toBe('memory-only');
  });

  it('suppresses global keyboard shortcuts when modal is open or button/input is focused (UI-03)', () => {
    const { result } = renderHook(() => useMapStudio());

    act(() => {
      result.current.runMutation(
        { type: 'meta:update', patch: { title: 'Keep Me' } },
        { actor: 'user', summary: 'keep' },
      );
    });
    expect(result.current.canUndo).toBe(true);

    // While a modal is open, Tab / v / Ctrl+Z must NOT fire
    act(() => {
      result.current.openImportExport('project');
    });
    expect(result.current.importExportOpen).toBe(true);

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', bubbles: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', bubbles: true }));
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }),
      );
    });

    expect(result.current.panelsHidden).toBe(false);
    expect(result.current.activeTool).toBe('select');
    expect(result.current.document.meta.title).toBe('Keep Me');

    // Close modal; verify focused button also suppresses Tab & tool keys
    act(() => {
      result.current.closeImportExport();
    });
    const btn = document.createElement('button');
    document.body.appendChild(btn);
    btn.focus();

    act(() => {
      btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
      btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', bubbles: true }));
      btn.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }),
      );
    });

    expect(result.current.panelsHidden).toBe(false);
    expect(result.current.activeTool).toBe('select');
    expect(result.current.document.meta.title).toBe('Keep Me');
    btn.remove();

    // Outside modal/control, 'p' selects settlement tool
    act(() => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', bubbles: true }));
    });
    expect(result.current.activeTool).toBe('settlement');
  });

  it('preserves meter scale when importing BaseMapDocument[] without 1000x inflation (UI-04)', async () => {
    const { result } = renderHook(() => useMapStudio());

    const worldDoc = generateDocument('world-bundle-1', undefined);
    const cityDoc = generateDocument('city-bundle-1', undefined);
    cityDoc.meta.title = '米尺城';
    cityDoc.scaleKind = 'settlement';
    cityDoc.coordinateSystem = {
      ...cityDoc.coordinateSystem,
      scale: {
        units: 'm',
        unitsPerLogicalUnit: 2.5,
      },
    };

    const bmWorld = mapDocumentToBaseMap(worldDoc, buildRenderScene(worldDoc));
    const bmCity = mapDocumentToBaseMap(cityDoc, buildRenderScene(cityDoc));

    const payload = JSON.stringify([bmWorld, bmCity]);
    const fileLike = {
      name: 'bundle.json',
      size: payload.length,
      type: 'application/json',
      text: () => Promise.resolve(payload),
      arrayBuffer: () => Promise.resolve(new TextEncoder().encode(payload).buffer),
    };

    let importRes!: { ok: boolean; error?: string; warnings?: string[] };
    await act(async () => {
      importRes = await result.current.importProjectFileBlob(fileLike);
    });

    expect(importRes.ok).toBe(true);
    const childStub = result.current.atlasManifest.nodes['node_1'];
    expect(childStub).toBeDefined();
    // Must stay 2.5 m/u (NOT 2500 m/u!)
    expect(childStub.metersPerUnit).toBeCloseTo(2.5, 4);
  });

  it('supports editing and deleting regions via region:upsert and region:remove (UI-19)', () => {
    const { result } = renderHook(() => useMapStudio());
    const region = result.current.document.layers.regions[0];
    expect(region).toBeDefined();

    act(() => {
      result.current.runMutation(
        {
          type: 'region:upsert',
          region: {
            ...region,
            name: '玄霜山脉',
            summary: '终年积雪的北境屏障',
          },
        },
        { actor: 'user', summary: 'edit region' },
      );
    });

    const edited = result.current.document.layers.regions.find((r) => r.id === region.id);
    expect(edited?.name).toBe('玄霜山脉');
    expect(edited?.summary).toBe('终年积雪的北境屏障');

    act(() => {
      result.current.runMutation(
        { type: 'region:remove', id: region.id },
        { actor: 'user', summary: 'delete region' },
      );
    });

    expect(result.current.document.layers.regions.some((r) => r.id === region.id)).toBe(false);
  });

  it('resets multi-node atlas cleanly on hostBridge map:load and map:generate (XMOD-01)', async () => {
    const sameOrigin = window.location.origin;
    const origParent = window.parent;
    const fakeParent = { postMessage: vi.fn() };
    Object.defineProperty(window, 'parent', {
      configurable: true,
      value: fakeParent,
    });
    window.history.replaceState(
      null,
      '',
      `/?mode=embed&seed=bridge-root-1&parentOrigin=${encodeURIComponent(sameOrigin)}`,
    );
    try {
      const { result } = renderHook(() => useMapStudio());
      const stl = result.current.document.layers.settlements[0];
      expect(stl).toBeDefined();

      await act(async () => {
        await result.current.createAndEnterChildNode(
          {
            entityId: stl.id,
            layer: 'settlements',
            position: [stl.position[0], stl.position[1]],
          },
          { title: '待重置子城', generatorId: 'settlement-street' },
        );
      });
      expect(Object.keys(result.current.nodesById).length).toBeGreaterThan(1);

      const newWorld = generateDocument('loaded-world-77', undefined);
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            origin: sameOrigin,
            source: fakeParent as unknown as MessageEventSource,
            data: createCommandMessage('host:init', {
              locale: 'zh-CN',
            }),
          }),
        );
        window.dispatchEvent(
          new MessageEvent('message', {
            origin: sameOrigin,
            source: fakeParent as unknown as MessageEventSource,
            data: createCommandMessage('map:load', {
              document: newWorld,
            }),
          }),
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(result.current.document.meta.id).toBe(newWorld.meta.id);
      expect(Object.keys(result.current.nodesById).length).toBe(1);
      expect(result.current.atlasBreadcrumb.length).toBe(1);

      // Also verify map:generate resets a newly populated multi-node atlas
      const stl2 = result.current.document.layers.settlements[0];
      await act(async () => {
        await result.current.createAndEnterChildNode(
          {
            entityId: stl2.id,
            layer: 'settlements',
            position: [stl2.position[0], stl2.position[1]],
          },
          { title: '待生成重置子城', generatorId: 'settlement-street' },
        );
      });
      expect(Object.keys(result.current.nodesById).length).toBeGreaterThan(1);

      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            origin: sameOrigin,
            source: fakeParent as unknown as MessageEventSource,
            data: createCommandMessage('map:generate', {
              seed: 'generated-bridge-seed-88',
            }),
          }),
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(result.current.document.generator.seed).toBe('generated-bridge-seed-88');
      expect(Object.keys(result.current.nodesById).length).toBe(1);
      expect(result.current.atlasBreadcrumb.length).toBe(1);
    } finally {
      Object.defineProperty(window, 'parent', {
        configurable: true,
        value: origParent,
      });
    }
  });
});
