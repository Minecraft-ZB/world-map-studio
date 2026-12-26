// @vitest-environment jsdom
/**
 * Wave 3 Slice 1 — Real jsdom/RTL Tests for `<App />` & `<ErrorBoundary />`
 *
 * Covers:
 * - `UI-06`: ErrorBoundary catches throwing children, renders recovery UI, resets on retry
 * - `UI-10`: `<App />` renders across `editor`, `viewer`, and `embed` modes and syncs
 *   `data-theme="dark-tactical"` + `document.documentElement.style.colorScheme`
 * - `ARCH-03`: `React.lazy()` modals (`ImportExportModal`, `CityBlueprintModal`, `AiExtractModal`)
 *   resolve via `<Suspense>` on demand when opened
 */

import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../src/App';
import { ErrorBoundary } from '../../src/ui/ErrorBoundary';

function createStubCanvasContext(): CanvasRenderingContext2D {
  const noop = () => {};
  const grad = { addColorStop: noop };
  const target: Record<string, unknown> = {
    canvas: document.createElement('canvas'),
    save: noop,
    restore: noop,
    scale: noop,
    translate: noop,
    rotate: noop,
    setTransform: noop,
    resetTransform: noop,
    clearRect: noop,
    fillRect: noop,
    strokeRect: noop,
    beginPath: noop,
    closePath: noop,
    moveTo: noop,
    lineTo: noop,
    quadraticCurveTo: noop,
    bezierCurveTo: noop,
    arc: noop,
    ellipse: noop,
    rect: noop,
    roundRect: noop,
    fill: noop,
    stroke: noop,
    clip: noop,
    drawImage: noop,
    fillText: noop,
    strokeText: noop,
    measureText: (txt: string) => ({ width: txt.length * 7 }),
    setLineDash: noop,
    getLineDash: () => [],
    createLinearGradient: () => grad,
    createRadialGradient: () => grad,
    createPattern: () => null,
    getImageData: (_x: number, _y: number, w: number, h: number) => ({
      data: new Uint8ClampedArray(Math.max(1, w) * Math.max(1, h) * 4),
      width: Math.max(1, w),
      height: Math.max(1, h),
    }),
    putImageData: noop,
  };
  return new Proxy(target, {
    get(obj, prop) {
      if (prop in obj) return obj[String(prop)];
      return noop;
    },
    set(obj, prop, val) {
      obj[String(prop)] = val;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
}

class StubResizeObserver {
  private cb: ResizeObserverCallback;
  constructor(cb: ResizeObserverCallback) {
    this.cb = cb;
  }
  observe(target: Element) {
    this.cb(
      [
        {
          target,
          contentRect: {
            width: 1280,
            height: 720,
            x: 0,
            y: 0,
            top: 0,
            left: 0,
            right: 1280,
            bottom: 720,
            toJSON: () => ({}),
          },
          borderBoxSize: [],
          contentBoxSize: [],
          devicePixelContentBoxSize: [],
        } as unknown as ResizeObserverEntry,
      ],
      this as unknown as ResizeObserver,
    );
  }
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  window.history.replaceState(null, '', '/');
  vi.stubGlobal('ResizeObserver', StubResizeObserver);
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
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() =>
    createStubCanvasContext(),
  );
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    () =>
      ({
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: 1280,
        bottom: 720,
        width: 1280,
        height: 720,
        toJSON: () => ({}),
      }) as DOMRect,
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('ErrorBoundary (UI-06)', () => {
  it('catches throwing child, renders fallback UI, and resets cleanly on retry', () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let shouldThrow = true;

    function MaybeBoom() {
      if (shouldThrow) {
        throw new Error('Synthetic canvas boom');
      }
      return <div data-testid="recovered-child">Recovered OK</div>;
    }

    render(
      <ErrorBoundary scopeLabel="地图画布">
        <MaybeBoom />
      </ErrorBoundary>,
    );

    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.getByText('地图画布发生意外错误')).toBeInTheDocument();
    expect(screen.getByText('Synthetic canvas boom')).toBeInTheDocument();

    shouldThrow = false;
    fireEvent.click(screen.getByRole('button', { name: '尝试恢复' }));

    expect(screen.getByTestId('recovered-child')).toHaveTextContent('Recovered OK');
    consoleSpy.mockRestore();
  });
});

describe('<App /> Studio Shell (UI-10, ARCH-03)', () => {
  it('mounts cleanly in editor mode and switches to dark-tactical theme', async () => {
    render(<App />);

    const main = screen.getByRole('main');
    expect(main).toHaveAttribute('data-mode', 'editor');
    expect(main).toHaveAttribute('data-theme', 'parchment-fantasy');
    expect(document.documentElement.style.colorScheme).toBe('light');

    const darkButtons = screen.getAllByRole('button', { name: '切换至深色战术主题' });
    expect(darkButtons.length).toBeGreaterThan(0);

    await act(async () => {
      fireEvent.click(darkButtons[0]);
    });

    expect(main).toHaveAttribute('data-theme', 'dark-tactical');
    expect(document.documentElement.style.colorScheme).toBe('dark');
  });

  it('mounts cleanly in viewer mode with read-only indicator', () => {
    window.history.replaceState(null, '', '/?mode=viewer&seed=viewer-test-1');
    render(<App />);

    const main = screen.getByRole('main');
    expect(main).toHaveAttribute('data-mode', 'viewer');
    expect(screen.queryByRole('button', { name: '打开新建与底图抽屉' })).toBeNull();
    expect(screen.getByRole('button', { name: '返回编辑模式' })).toBeInTheDocument();
  });

  it('mounts cleanly in embed mode and strictly hides studio chrome', () => {
    window.history.replaceState(null, '', '/?mode=embed&controls=minimal&seed=embed-test-1');
    render(<App />);

    const main = screen.getByRole('main');
    expect(main).toHaveAttribute('data-mode', 'embed');
    expect(screen.queryByRole('button', { name: '导入与导出地图' })).toBeNull();
    expect(screen.queryByRole('navigation', { name: '地图编辑工具条' })).toBeNull();
    expect(screen.getByLabelText('交互式架空世界地图画布')).toBeInTheDocument();
  });

  it('lazily resolves ImportExportModal through Suspense when opened', async () => {
    render(<App />);

    expect(screen.queryByRole('dialog', { name: '导入导出与跨网页嵌入' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '导入与导出地图' }));

    await waitFor(
      () => {
        expect(
          screen.getByRole('dialog', { name: '导入导出与跨网页嵌入' }),
        ).toBeInTheDocument();
      },
      { timeout: 10_000 },
    );
  });
});
