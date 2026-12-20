/**
 * World Map Studio — Floating TopBar (`TopBar.tsx`)
 *
 * Three non-full-width floating frosted capsules:
 * - Left: Inline editable map title, clickable Seed chip, Random New World
 * - Center: Living World Timeline Snapshot capsule (switch / create snapshot / event log)
 * - Right: 3-theme quick switch, Edit/Preview toggle, Import/Export, Hide Panels (Tab)
 */

import { useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  Clock,
  Compass,
  Copy,
  Download,
  Eye,
  EyeOff,
  History,
  PanelLeft,
  Pencil,
  Plus,
  Shuffle,
} from 'lucide-react';
import { THEME_LIST } from '../themes';
import type { UseMapStudioReturn } from '../state';
import { THEME_SHORT_LABELS } from './labelsZh';

interface TopBarProps {
  studio: UseMapStudioReturn;
}

export function TimelinePopoverContent({
  studio,
  onClose,
}: {
  studio: UseMapStudioReturn;
  onClose?: () => void;
}) {
  const {
    document: doc,
    isReadOnly,
    createTimelineSnapshot,
    switchTimelineSnapshot,
  } = studio;

  const [newLabel, setNewLabel] = useState('');
  const [newEra, setNewEra] = useState('');
  const [showLog, setShowLog] = useState(false);

  const allSnapshots = [doc.timeline.base, ...doc.timeline.snapshots];
  const recentLogs = [...doc.timeline.eventLog].reverse().slice(0, 10);

  const handleSaveSnapshot = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newLabel.trim();
    if (!trimmed) return;
    createTimelineSnapshot({
      label: trimmed,
      era: newEra.trim() || undefined,
    });
    setNewLabel('');
    setNewEra('');
  };

  return (
    <div className="flex flex-col gap-3 text-[13px] text-[var(--wms-text)]">
      <div>
        <div className="mb-1.5 flex items-center justify-between">
          <span className="font-semibold text-[var(--wms-text)]">章节快照</span>
          <span className="text-[13px] text-[var(--wms-text-muted)]">
            共 {allSnapshots.length} 个阶段
          </span>
        </div>
        <div className="wms-scroll flex max-h-48 flex-col gap-1 overflow-y-auto pr-0.5">
          {allSnapshots.map((snap) => {
            const active = snap.id === doc.timeline.activeSnapshotId;
            return (
              <button
                key={snap.id}
                type="button"
                onClick={() => {
                  switchTimelineSnapshot(snap.id);
                  onClose?.();
                }}
                className={`flex min-h-[40px] w-full items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left transition-colors ${
                  active
                    ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)] font-semibold'
                    : 'border-transparent hover:bg-[var(--wms-surface-hover)]'
                }`}
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px]">{snap.label}</div>
                  {snap.era && (
                    <div className="truncate text-[13px] text-[var(--wms-text-muted)]">
                      {snap.era}
                    </div>
                  )}
                </div>
                {active && (
                  <Check className="h-4 w-4 shrink-0 text-[var(--wms-accent)]" />
                )}
              </button>
            );
          })}
        </div>
      </div>

      {!isReadOnly && (
        <form
          onSubmit={handleSaveSnapshot}
          className="flex flex-col gap-2 border-t border-[var(--wms-border)] pt-2.5"
        >
          <span className="font-medium text-[var(--wms-text-muted)]">
            将当前地图存为新快照
          </span>
          <input
            type="text"
            value={newLabel}
            onChange={(e) => setNewLabel(e.target.value)}
            placeholder="快照名称，如：第1章·铁道通车"
            maxLength={60}
            className="w-full rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5 text-[13px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
          />
          <div className="flex gap-2">
            <input
              type="text"
              value={newEra}
              onChange={(e) => setNewEra(e.target.value)}
              placeholder="纪年（选填）"
              maxLength={40}
              className="min-w-0 flex-1 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5 text-[13px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
            />
            <button
              type="submit"
              disabled={!newLabel.trim()}
              className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--wms-accent)] px-3 py-1.5 text-[13px] font-medium text-[var(--wms-accent-text)] transition-opacity hover:opacity-90 disabled:opacity-40"
            >
              <Plus className="h-3.5 w-3.5" />
              保存
            </button>
          </div>
        </form>
      )}

      <div className="border-t border-[var(--wms-border)] pt-2">
        <button
          type="button"
          onClick={() => setShowLog((prev) => !prev)}
          className="flex w-full items-center justify-between py-1 text-[13px] font-medium text-[var(--wms-text-muted)] hover:text-[var(--wms-text)]"
        >
          <span className="inline-flex items-center gap-1.5">
            <Clock className="h-3.5 w-3.5" />
            最近演进记录（{doc.timeline.eventLog.length}）
          </span>
          <ChevronDown
            className={`h-4 w-4 transition-transform ${showLog ? 'rotate-180' : ''}`}
          />
        </button>

        {showLog && (
          <div className="wms-scroll mt-1.5 flex max-h-36 flex-col gap-1.5 overflow-y-auto pr-0.5">
            {recentLogs.length === 0 ? (
              <p className="py-1 text-[13px] text-[var(--wms-text-muted)]">
                暂无演进记录，编辑地图后将自动留痕。
              </p>
            ) : (
              recentLogs.map((entry) => (
                <div
                  key={entry.id}
                  className="rounded-md border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5"
                >
                  <div className="text-[13px] leading-snug text-[var(--wms-text)]">
                    {entry.summary}
                  </div>
                  {entry.era && (
                    <div className="mt-0.5 text-[13px] text-[var(--wms-text-muted)]">
                      {entry.era}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export function TopBar({ studio }: TopBarProps) {
  const {
    document: doc,
    mode,
    isReadOnly,
    leftPanelOpen,
    setLeftPanelOpen,
    panelsHidden,
    togglePanelsHidden,
    setMode,
    setTheme,
    openImportExport,
    runMutation,
    requestRandomWorld,
    showToast,
    saveState,
  } = studio;

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(doc.meta.title);
  const [timelineOpen, setTimelineOpen] = useState(false);
  const timelineWrapRef = useRef<HTMLDivElement | null>(null);
  const titleInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setTitleDraft(doc.meta.title);
  }, [doc.meta.title]);

  useEffect(() => {
    if (editingTitle) {
      titleInputRef.current?.focus();
      titleInputRef.current?.select();
    }
  }, [editingTitle]);

  useEffect(() => {
    if (!timelineOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (
        timelineWrapRef.current &&
        !timelineWrapRef.current.contains(e.target as Node)
      ) {
        setTimelineOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    return () => window.removeEventListener('pointerdown', onPointerDown);
  }, [timelineOpen]);

  const commitTitle = () => {
    setEditingTitle(false);
    const trimmed = titleDraft.trim();
    if (!trimmed) {
      setTitleDraft(doc.meta.title);
      return;
    }
    if (trimmed !== doc.meta.title) {
      runMutation(
        { type: 'meta:update', patch: { title: trimmed } },
        { actor: 'user', summary: `重命名地图为「${trimmed}」` },
      );
    }
  };

  const handleCopySeed = () => {
    const seed = doc.generator.seed;
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(seed).then(
        () => showToast(`已复制世界种子：${seed}`, 'success'),
        () => showToast(`世界种子：${seed}`, 'info'),
      );
    } else {
      showToast(`世界种子：${seed}`, 'info');
    }
  };

  const activeSnapshot =
    doc.timeline.activeSnapshotId === 'base'
      ? doc.timeline.base
      : doc.timeline.snapshots.find((s) => s.id === doc.timeline.activeSnapshotId) ??
        doc.timeline.base;

  // Zen mode: only show a quiet restore pill in top-right
  if (panelsHidden) {
    return (
      <div className="pointer-events-none fixed inset-x-0 top-3 z-30 flex justify-end px-4">
        <button
          type="button"
          onClick={togglePanelsHidden}
          aria-label="显示工作台面板 (Tab)"
          title="显示工作台面板 (Tab)"
          className="wms-glass pointer-events-auto inline-flex items-center gap-1.5 rounded-full px-3.5 py-2 text-[13px] font-medium text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-elevated)]"
        >
          <Eye className="h-4 w-4" />
          显示面板
        </button>
      </div>
    );
  }

  return (
    <header className="pointer-events-none fixed inset-x-0 top-2.5 z-30 flex items-start justify-between gap-1.5 px-2 sm:top-3 sm:gap-2 sm:px-3 md:px-4">
      {/* Left Floating Capsule: Panel toggle + Map Title + Seed + Random */}
      <div className="wms-glass pointer-events-auto flex min-w-0 flex-1 items-center gap-1 rounded-full px-1.5 py-1 sm:gap-1.5 sm:px-2 sm:py-1.5 md:flex-none md:max-w-[440px] lg:max-w-[520px] xl:max-w-[600px]">
        <button
          type="button"
          onClick={() => setLeftPanelOpen(!leftPanelOpen)}
          aria-label={leftPanelOpen ? '折叠左侧面板' : '展开左侧面板'}
          title={leftPanelOpen ? '折叠左侧面板' : '展开左侧面板'}
          className={`hidden h-8 w-8 shrink-0 items-center justify-center rounded-full transition-colors md:flex ${
            leftPanelOpen
              ? 'bg-[var(--wms-accent-soft)] text-[var(--wms-accent)]'
              : 'text-[var(--wms-text)] hover:bg-[var(--wms-surface-hover)]'
          }`}
        >
          <PanelLeft className="h-4 w-4" />
        </button>

        <div className="hidden h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--wms-accent-soft)] text-[var(--wms-accent)] min-[380px]:flex md:hidden">
          <Compass className="h-4 w-4" />
        </div>

        <div className="min-w-0 flex-1 px-0.5 sm:px-1">
          {editingTitle && !isReadOnly ? (
            <input
              ref={titleInputRef}
              type="text"
              value={titleDraft}
              onChange={(e) => setTitleDraft(e.target.value)}
              onBlur={commitTitle}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitTitle();
                if (e.key === 'Escape') {
                  setTitleDraft(doc.meta.title);
                  setEditingTitle(false);
                }
              }}
              aria-label="编辑地图标题"
              className="w-full min-w-0 rounded-md border border-[var(--wms-accent)] bg-[var(--wms-surface-elevated)] px-2 py-0.5 text-[14px] font-semibold text-[var(--wms-text)] outline-none"
            />
          ) : (
            <button
              type="button"
              disabled={isReadOnly}
              onClick={() => !isReadOnly && setEditingTitle(true)}
              title={isReadOnly ? doc.meta.title : '点击修改地图名称'}
              className="group flex max-w-full items-center gap-1 truncate rounded-md px-1 py-0.5 text-left text-[13px] font-semibold text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)] disabled:cursor-default disabled:hover:bg-transparent sm:gap-1.5 sm:text-[14px]"
            >
              <span className="truncate">{doc.meta.title}</span>
              {!isReadOnly && (
                <Pencil className="h-3 w-3 shrink-0 opacity-0 transition-opacity group-hover:opacity-65" />
              )}
            </button>
          )}
        </div>

        <button
          type="button"
          onClick={handleCopySeed}
          aria-label={`复制世界种子 ${doc.generator.seed}`}
          title={`点击复制世界种子：${doc.generator.seed}`}
          className="hidden shrink-0 items-center gap-1 rounded-full border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1 font-mono text-[13px] text-[var(--wms-text-muted)] transition-colors hover:text-[var(--wms-text)] lg:inline-flex"
        >
          <span className="max-w-[160px] truncate xl:max-w-[220px]">{doc.generator.seed}</span>
          <Copy className="h-3 w-3 shrink-0 opacity-70" />
        </button>

        {!isReadOnly && (
          <button
            type="button"
            onClick={requestRandomWorld}
            aria-label="随机生成新世界"
            title="随机生成新世界"
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center gap-1.5 rounded-full bg-[var(--wms-accent)] text-[13px] font-medium text-[var(--wms-accent-text)] transition-opacity hover:opacity-90 sm:w-auto sm:px-3"
          >
            <Shuffle className="h-3.5 w-3.5 shrink-0" />
            <span className="hidden sm:inline">新世界</span>
          </button>
        )}
      </div>

      {/* Center Floating Capsule: Living World Timeline Snapshot */}
      <div
        ref={timelineWrapRef}
        className="pointer-events-auto relative hidden md:block"
      >
        <button
          type="button"
          onClick={() => setTimelineOpen((prev) => !prev)}
          aria-expanded={timelineOpen}
          aria-label="切换或保存世界演进快照"
          title="世界演进时间线与章节快照"
          className="wms-glass inline-flex h-[44px] items-center gap-2 rounded-full px-3.5 text-[13px] font-medium text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-elevated)]"
        >
          <History className="h-4 w-4 text-[var(--wms-accent)]" />
          <span className="max-w-[150px] truncate">{activeSnapshot.label}</span>
          {activeSnapshot.era && (
            <span className="hidden rounded-full bg-[var(--wms-accent-soft)] px-2 py-0.5 text-[13px] text-[var(--wms-accent)] xl:inline">
              {activeSnapshot.era}
            </span>
          )}
          <ChevronDown
            className={`h-3.5 w-3.5 text-[var(--wms-text-muted)] transition-transform ${
              timelineOpen ? 'rotate-180' : ''
            }`}
          />
        </button>

        {timelineOpen && (
          <div className="wms-glass-elevated absolute left-1/2 top-full mt-2 w-[310px] -translate-x-1/2 rounded-2xl p-3.5">
            <TimelinePopoverContent
              studio={studio}
              onClose={() => setTimelineOpen(false)}
            />
          </div>
        )}
      </div>

      {/* Right Floating Capsule: Themes + Mode + Import/Export + Hide Panels */}
      <div className="wms-glass pointer-events-auto flex shrink-0 items-center gap-0.5 rounded-full p-1 sm:gap-1 sm:p-1.5">
        {/* 3 Theme quick switch */}
        <div
          className="hidden items-center gap-0.5 rounded-full bg-[var(--wms-surface-hover)] p-0.5 xl:flex"
          role="group"
          aria-label="切换地图视觉主题"
        >
          {THEME_LIST.map((t) => {
            const active = doc.view.themeId === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setTheme(t.id)}
                title={t.name}
                aria-label={`切换至${t.name}`}
                aria-pressed={active}
                className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[13px] transition-colors ${
                  active
                    ? 'bg-[var(--wms-surface-elevated)] font-semibold text-[var(--wms-text)] shadow-xs'
                    : 'text-[var(--wms-text-muted)] hover:text-[var(--wms-text)]'
                }`}
              >
                <span
                  className="h-2.5 w-2.5 rounded-full border border-black/20"
                  style={{ background: t.land.base }}
                />
                {THEME_SHORT_LABELS[t.id] ?? t.name}
              </button>
            );
          })}
        </div>

        {/* Compact theme dot cycle on smaller screens */}
        <div
          className="flex items-center gap-1 px-0.5 sm:px-1 xl:hidden"
          role="group"
          aria-label="切换地图主题"
        >
          {THEME_LIST.map((t) => {
            const active = doc.view.themeId === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setTheme(t.id)}
                aria-label={`切换至${t.name}`}
                title={t.name}
                className={`h-6 w-6 shrink-0 rounded-full border-2 transition-transform ${
                  active ? 'scale-110 border-[var(--wms-accent)]' : 'border-[var(--wms-border)]'
                }`}
                style={{
                  background: `linear-gradient(135deg, ${t.ocean.mid} 50%, ${t.land.base} 50%)`,
                }}
              />
            );
          })}
        </div>

        <div className="mx-0.5 hidden h-4 w-px bg-[var(--wms-border)] sm:block" />

        {/* Edit / Preview mode switch */}
        <button
          type="button"
          onClick={() => setMode(mode === 'editor' ? 'viewer' : 'editor')}
          aria-label={mode === 'editor' ? '切换至只读预览模式' : '返回编辑模式'}
          title={mode === 'editor' ? '切换至纯净预览模式' : '返回创作编辑模式'}
          className="hidden h-8 items-center gap-1.5 rounded-full px-2.5 text-[13px] font-medium text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)] sm:inline-flex"
        >
          {mode === 'editor' ? (
            <>
              <Eye className="h-3.5 w-3.5 text-[var(--wms-text-muted)]" />
              预览
            </>
          ) : (
            <>
              <Pencil className="h-3.5 w-3.5 text-[var(--wms-accent)]" />
              编辑
            </>
          )}
        </button>

        {/* Import / Export */}
        <button
          type="button"
          onClick={() => openImportExport('project')}
          aria-label="导入与导出地图"
          title={
            saveState === 'saving'
              ? '正在自动保存草稿 · 点击导入/导出'
              : '导入或导出工程、WorldLoom 基准底图、PNG、SVG、GeoJSON 与嵌入链接'
          }
          className="inline-flex h-8 w-8 shrink-0 items-center justify-center gap-1.5 rounded-full text-[13px] font-medium text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)] sm:w-auto sm:px-2.5"
        >
          <Download className="h-3.5 w-3.5 shrink-0" />
          <span className="hidden sm:inline">导入导出</span>
        </button>

        {/* Hide UI Chrome (Tab) */}
        <button
          type="button"
          onClick={togglePanelsHidden}
          aria-label="收起全部面板 (Tab)"
          title="收起全部面板沉浸看图 (快捷键 Tab)"
          className="hidden h-8 w-8 items-center justify-center rounded-full text-[var(--wms-text-muted)] transition-colors hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)] md:flex"
        >
          <EyeOff className="h-4 w-4" />
        </button>
      </div>
    </header>
  );
}
