/**
 * World Map Studio — Mobile Three-State Bottom Sheet (`MobileSheet.tsx`)
 *
 * Shown strictly below 768px (`md:hidden`) in editor/viewer modes.
 * Supports three ergonomic states: collapsed (56px) / half / full, with >= 44px touch targets
 * hosting Generator, Layers & Entity Search, Chapter Timeline Manager, and Entity Inspector.
 * Notifies parent whenever expanded (`half` / `full`) so mobile TimelineBar & ToolDock hide cleanly.
 */

import { useEffect, useRef, useState, type TouchEvent as ReactTouchEvent } from 'react';
import { ChevronUp, History, Layers, SlidersHorizontal, Sparkles } from 'lucide-react';
import type { UseMapStudioReturn } from '../state';
import { InspectorContent } from './InspectorDrawer';
import { GenerateTabContent, LayersAndSearchContent } from './LeftPanel';
import { TimelineManagerContent } from './TimelineBar';

interface MobileSheetProps {
  studio: UseMapStudioReturn;
  onExpandedChange?: (expanded: boolean) => void;
}

type SheetSnap = 'collapsed' | 'half' | 'full';
type MobileTab = 'generate' | 'layers' | 'timeline' | 'inspector';

export function MobileSheet({ studio, onExpandedChange }: MobileSheetProps) {
  const { selection, panelsHidden, mobileSheetRequest } = studio;
  const [snap, setSnap] = useState<SheetSnap>('collapsed');
  const [tab, setTab] = useState<MobileTab>('generate');
  const touchStartYRef = useRef<number | null>(null);
  const swipeHandledRef = useRef<boolean>(false);

  // Auto-open inspector half-sheet when user taps a map entity on mobile
  useEffect(() => {
    if (selection) {
      setTab('inspector');
      setSnap((prev) => (prev === 'collapsed' ? 'half' : prev));
    }
  }, [selection]);

  // Respond to external mobile tab open triggers (TopBar / Mini TimelineBar)
  useEffect(() => {
    if (!mobileSheetRequest) return;
    setTab(mobileSheetRequest.tab);
    setSnap((prev) => (prev === 'collapsed' ? 'half' : prev));
  }, [mobileSheetRequest]);

  // Notify shell so floating mobile TimelineBar & ToolDock hide cleanly behind expanded sheets
  useEffect(() => {
    onExpandedChange?.(!panelsHidden && snap !== 'collapsed');
  }, [onExpandedChange, panelsHidden, snap]);

  useEffect(() => {
    return () => {
      onExpandedChange?.(false);
    };
  }, [onExpandedChange]);

  if (panelsHidden) {
    return null;
  }

  const cycleSnap = () => {
    if (swipeHandledRef.current) {
      swipeHandledRef.current = false;
      return;
    }
    setSnap((prev) =>
      prev === 'collapsed' ? 'half' : prev === 'half' ? 'full' : 'collapsed',
    );
  };

  const handleTouchStart = (e: ReactTouchEvent<HTMLButtonElement>) => {
    if (e.touches.length !== 1) return;
    touchStartYRef.current = e.touches[0].clientY;
    swipeHandledRef.current = false;
  };

  const handleTouchEnd = (e: ReactTouchEvent<HTMLButtonElement>) => {
    const startY = touchStartYRef.current;
    touchStartYRef.current = null;
    if (startY === null || e.changedTouches.length === 0) return;
    const dy = e.changedTouches[0].clientY - startY;
    if (Math.abs(dy) < 24) return;
    swipeHandledRef.current = true;
    if (dy < 0) {
      // Swipe up -> expand
      setSnap((prev) =>
        prev === 'collapsed' ? 'half' : prev === 'half' ? 'full' : 'full',
      );
    } else {
      // Swipe down -> collapse
      setSnap((prev) =>
        prev === 'full' ? 'half' : prev === 'half' ? 'collapsed' : 'collapsed',
      );
    }
  };

  const selectTab = (next: MobileTab) => {
    if (tab === next && snap !== 'collapsed') {
      setSnap('collapsed');
      return;
    }
    setTab(next);
    if (snap === 'collapsed') {
      setSnap('half');
    }
  };

  const heightClass =
    snap === 'collapsed'
      ? 'h-[72px]'
      : snap === 'half'
        ? 'h-[52vh]'
        : 'h-[82vh]';

  return (
    <section
      aria-label="移动端控制抽屉"
      className={`wms-glass-elevated fixed inset-x-0 bottom-0 z-30 flex max-w-full flex-col overflow-hidden rounded-t-2xl transition-[height] duration-200 ease-out md:hidden ${heightClass}`}
    >
      {/* Drag / Snap Handle Bar (>= 32px ergonomic touch hit target + swipe support) */}
      <div className="flex shrink-0 flex-col border-b border-[var(--wms-border)]">
        <button
          type="button"
          onClick={cycleSnap}
          onTouchStart={handleTouchStart}
          onTouchEnd={handleTouchEnd}
          aria-label={
            snap === 'collapsed'
              ? '上滑或点击展开底部面板'
              : snap === 'half'
                ? '上滑全屏展开或下滑收起底部面板'
                : '下滑或点击收起底部面板'
          }
          className="flex h-8 min-h-[32px] w-full touch-none items-center justify-center"
        >
          <span className="h-1.5 w-11 rounded-full bg-[var(--wms-border-strong)]" />
        </button>

        {/* 4 Touch-Friendly Tabs (320px safe) */}
        <div className="grid grid-cols-4 gap-0.5 px-1.5 pb-1 sm:px-2">
          {(
            [
              { id: 'generate', label: '底图', icon: Sparkles },
              { id: 'layers', label: '图层', icon: Layers },
              { id: 'timeline', label: '章节', icon: History },
              { id: 'inspector', label: '属性', icon: SlidersHorizontal },
            ] as const
          ).map((item) => {
            const Icon = item.icon;
            const active = snap !== 'collapsed' && tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => selectTab(item.id)}
                className={`flex min-h-[38px] min-w-0 items-center justify-center gap-1 whitespace-nowrap rounded-xl px-1 text-[12px] font-medium transition-colors ${
                  active
                    ? 'bg-[var(--wms-accent-soft)] text-[var(--wms-accent)]'
                    : 'text-[var(--wms-text-muted)]'
                }`}
              >
                <Icon className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">{item.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Expandable Body */}
      {snap !== 'collapsed' && (
        <div className="wms-scroll relative flex-1 overflow-y-auto overflow-x-hidden p-3 sm:p-4">
          <div className="mb-2 flex justify-end">
            <button
              type="button"
              onClick={cycleSnap}
              className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[12px] text-[var(--wms-text-muted)]"
            >
              <ChevronUp
                className={`h-4 w-4 transition-transform ${
                  snap === 'full' ? 'rotate-180' : ''
                }`}
              />
              {snap === 'full' ? '收起' : '展开更多'}
            </button>
          </div>
          {tab === 'generate' && (
            <GenerateTabContent
              studio={studio}
              onAfterGenerate={() => setSnap('collapsed')}
            />
          )}
          {tab === 'layers' && (
            <LayersAndSearchContent
              studio={studio}
              onSelectEntity={() => {
                setTab('inspector');
                setSnap('half');
              }}
            />
          )}
          {tab === 'timeline' && (
            <TimelineManagerContent
              studio={studio}
              onClose={() => setSnap('collapsed')}
            />
          )}
          {tab === 'inspector' && (
            <InspectorContent
              key={selection ? `${selection.layer}:${selection.entityId}` : 'empty'}
              studio={studio}
            />
          )}
        </div>
      )}
    </section>
  );
}
