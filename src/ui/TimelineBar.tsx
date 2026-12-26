/**
 * World Map Studio — Director's Desk Bottom Timeline Bar & Chapter Manager (`TimelineBar.tsx`)
 *
 * Visually harmonized with WorldLoom runtime `.wm-timeline`:
 * - Desktop (`md+`): Bottom-center floating director's timeline bar with Play/Pause
 *   (1.8s auto-stepping), Prev/Next chapter, interactive clickable & draggable node
 *   track with rich hover cards, quick "+ 新章节" popover, and expandable Chapter
 *   Manager + Event Log popover (overwrite, inline rename/era edit, protected delete).
 * - Mobile (`<768px`): Compact single-row mini timeline bar (`<` dots/chapter `>` `+`),
 *   cleanly hidden whenever `MobileSheet` expands to `half` / `full`.
 */

import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  History,
  Pause,
  Pencil,
  Play,
  Plus,
  Save,
  Trash2,
  X,
} from 'lucide-react';
import type { TimelineSnapshot, WorldEventLogEntry } from '../schema';
import type { UseMapStudioReturn } from '../state';

interface TimelineBarProps {
  studio: UseMapStudioReturn;
  hiddenOnMobile?: boolean;
}

function summarizeSnapshotHint(
  snap: TimelineSnapshot,
  isBase: boolean,
  eventLog: readonly WorldEventLogEntry[],
): string {
  if (snap.description && snap.description.trim().length > 0) {
    return snap.description.trim();
  }
  const matched = eventLog.filter((entry) => entry.snapshotId === snap.id);
  if (matched.length > 0) {
    const latest = matched[matched.length - 1];
    return matched.length > 1
      ? `${latest.summary}（共 ${matched.length} 条演进）`
      : latest.summary;
  }
  return isBase ? '世界初始底图（受保护）' : '已保存的章节状态快照';
}

export function TimelineManagerContent({
  studio,
  onClose,
}: {
  studio: UseMapStudioReturn;
  onClose?: () => void;
}) {
  const {
    document: doc,
    isReadOnly,
    hasUnsavedSnapshotChanges,
    createTimelineSnapshot,
    requestSwitchTimelineSnapshot,
    updateTimelineSnapshot,
    deleteTimelineSnapshot,
  } = studio;

  const [newLabel, setNewLabel] = useState('');
  const [newEra, setNewEra] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [showLog, setShowLog] = useState(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editLabel, setEditLabel] = useState('');
  const [editEra, setEditEra] = useState('');
  const [editDesc, setEditDesc] = useState('');

  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const allSnapshots = useMemo(
    () => [doc.timeline.base, ...doc.timeline.snapshots],
    [doc.timeline.base, doc.timeline.snapshots],
  );
  const recentLogs = useMemo(
    () => [...doc.timeline.eventLog].reverse().slice(0, 16),
    [doc.timeline.eventLog],
  );

  const handleSaveSnapshot = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newLabel.trim();
    if (!trimmed) return;
    createTimelineSnapshot({
      label: trimmed,
      era: newEra.trim() || undefined,
      description: newDesc.trim() || undefined,
    });
    setNewLabel('');
    setNewEra('');
    setNewDesc('');
  };

  const beginEdit = (snap: TimelineSnapshot) => {
    setConfirmDeleteId(null);
    setEditingId(snap.id);
    setEditLabel(snap.label);
    setEditEra(snap.era ?? '');
    setEditDesc(snap.description ?? '');
  };

  const commitEdit = (snap: TimelineSnapshot) => {
    const trimmedLabel = editLabel.trim() || snap.label;
    const trimmedEra = editEra.trim();
    const trimmedDesc = editDesc.trim();
    updateTimelineSnapshot(snap.id, {
      label: trimmedLabel,
      era: trimmedEra,
      description: trimmedDesc,
    });
    setEditingId(null);
  };

  return (
    <div className="flex flex-col gap-3 text-[13px] text-[var(--wms-text)]">
      <div>
        <div className="mb-1.5 flex items-center justify-between gap-2">
          <span className="font-semibold text-[var(--wms-text)]">章节快照管理</span>
          <span className="text-[12px] text-[var(--wms-text-muted)]">
            共 {allSnapshots.length} 个阶段
          </span>
        </div>

        <div className="wms-scroll flex max-h-56 flex-col gap-1.5 overflow-y-auto pr-0.5">
          {allSnapshots.map((snap, idx) => {
            const isBase = snap.id === 'base' || snap.id === doc.timeline.base.id;
            const active = snap.id === doc.timeline.activeSnapshotId;
            const isEditing = editingId === snap.id;
            const isConfirmingDelete = confirmDeleteId === snap.id;

            if (isEditing && !isReadOnly) {
              return (
                <form
                  key={snap.id}
                  onSubmit={(e) => {
                    e.preventDefault();
                    commitEdit(snap);
                  }}
                  className="flex flex-col gap-1.5 rounded-xl border border-[var(--wms-accent)] bg-[var(--wms-surface-elevated)] p-2.5"
                >
                  <input
                    type="text"
                    autoFocus
                    value={editLabel}
                    onChange={(e) => setEditLabel(e.target.value)}
                    maxLength={60}
                    placeholder="章节名称"
                    aria-label="修改章节名称"
                    className="w-full rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface)] px-2 py-1 text-[13px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
                  />
                  <input
                    type="text"
                    value={editEra}
                    onChange={(e) => setEditEra(e.target.value)}
                    maxLength={40}
                    placeholder="纪年（选填）"
                    aria-label="修改章节纪年"
                    className="w-full rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface)] px-2 py-1 text-[12px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
                  />
                  <input
                    type="text"
                    value={editDesc}
                    onChange={(e) => setEditDesc(e.target.value)}
                    maxLength={120}
                    placeholder="事件摘要或简介（选填）"
                    aria-label="修改章节简介"
                    className="w-full rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface)] px-2 py-1 text-[12px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
                  />
                  <div className="flex justify-end gap-1.5 pt-0.5">
                    <button
                      type="button"
                      onClick={() => setEditingId(null)}
                      className="rounded-lg border border-[var(--wms-border)] px-2.5 py-1 text-[12px] text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)]"
                    >
                      取消
                    </button>
                    <button
                      type="submit"
                      className="rounded-lg bg-[var(--wms-accent)] px-2.5 py-1 text-[12px] font-medium text-[var(--wms-accent-text)] hover:opacity-90"
                    >
                      保存修改
                    </button>
                  </div>
                </form>
              );
            }

            return (
              <div
                key={snap.id}
                className={`flex flex-col gap-1.5 rounded-xl border p-2 transition-colors ${
                  active
                    ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)]'
                    : 'border-[var(--wms-border)]/70 bg-[var(--wms-surface-elevated)]/65 hover:bg-[var(--wms-surface-hover)]'
                }`}
              >
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      requestSwitchTimelineSnapshot(snap.id);
                      onClose?.();
                    }}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left"
                  >
                    <span
                      className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full font-mono text-[11px] font-semibold ${
                        active
                          ? 'bg-[var(--wms-accent)] text-[var(--wms-accent-text)]'
                          : 'bg-[var(--wms-surface)] text-[var(--wms-text-muted)]'
                      }`}
                    >
                      {idx}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-[13px] font-medium text-[var(--wms-text)]">
                          {snap.label}
                        </span>
                        {active && hasUnsavedSnapshotChanges && !isReadOnly && (
                          <span className="shrink-0 rounded-full bg-[var(--wms-warning-soft)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--wms-warning)]">
                            未存改动
                          </span>
                        )}
                      </div>
                      {(snap.era || snap.description) && (
                        <div className="truncate text-[12px] text-[var(--wms-text-muted)]">
                          {[snap.era, snap.description].filter(Boolean).join(' · ')}
                        </div>
                      )}
                    </div>
                  </button>

                  {/* Action icons */}
                  {!isReadOnly ? (
                    <div className="flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        onClick={() =>
                          updateTimelineSnapshot(snap.id, { overwriteState: true })
                        }
                        title={
                          active && hasUnsavedSnapshotChanges
                            ? `将当前未保存改动覆盖更新至「${snap.label}」`
                            : `用当前画布状态覆盖更新「${snap.label}」`
                        }
                        aria-label={`覆盖更新「${snap.label}」`}
                        className={`flex h-7 w-7 items-center justify-center rounded-lg transition-colors ${
                          active && hasUnsavedSnapshotChanges
                            ? 'bg-[var(--wms-accent)] text-[var(--wms-accent-text)] hover:opacity-90'
                            : 'text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]'
                        }`}
                      >
                        <Save className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => beginEdit(snap)}
                        title={`重命名或修改「${snap.label}」纪年`}
                        aria-label={`编辑「${snap.label}」`}
                        className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--wms-text-muted)] transition-colors hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </button>
                      {!isBase && (
                        <button
                          type="button"
                          onClick={() =>
                            setConfirmDeleteId(isConfirmingDelete ? null : snap.id)
                          }
                          title={`删除章节「${snap.label}」`}
                          aria-label={`删除章节「${snap.label}」`}
                          className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--wms-danger)] transition-colors hover:bg-[var(--wms-danger-soft)]"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  ) : (
                    active && (
                      <Check className="h-4 w-4 shrink-0 text-[var(--wms-accent)]" />
                    )
                  )}
                </div>

                {/* Inline non-native delete confirmation */}
                {isConfirmingDelete && !isBase && !isReadOnly && (
                  <div className="flex items-center justify-between gap-2 rounded-lg bg-[var(--wms-danger-soft)] px-2.5 py-1.5 text-[12px]">
                    <span className="text-[var(--wms-danger)]">确认删除此章节？</span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(null)}
                        className="rounded-md border border-[var(--wms-border)] bg-[var(--wms-surface)] px-2 py-0.5 text-[var(--wms-text)]"
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setConfirmDeleteId(null);
                          deleteTimelineSnapshot(snap.id);
                        }}
                        className="rounded-md bg-[var(--wms-danger)] px-2 py-0.5 font-medium text-white"
                      >
                        确认删除
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Create new snapshot form */}
      {!isReadOnly && (
        <form
          onSubmit={handleSaveSnapshot}
          className="flex flex-col gap-2 border-t border-[var(--wms-border)] pt-2.5"
        >
          <span className="text-[12px] font-medium text-[var(--wms-text-muted)]">
            将当前地图存为新章节
          </span>
          <input
            type="text"
            value={newLabel}
            onChange={(e) => setNewLabel(e.target.value)}
            placeholder={`如：第${doc.timeline.snapshots.length + 1}章·铁道通车`}
            maxLength={60}
            className="w-full rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5 text-[13px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
          />
          <input
            type="text"
            value={newDesc}
            onChange={(e) => setNewDesc(e.target.value)}
            placeholder="本章节事件摘要（选填）"
            maxLength={120}
            className="w-full rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5 text-[12px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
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

      {/* Collapsible Event Log */}
      <div className="border-t border-[var(--wms-border)] pt-2">
        <button
          type="button"
          onClick={() => setShowLog((prev) => !prev)}
          className="flex w-full items-center justify-between py-1 text-[13px] font-medium text-[var(--wms-text-muted)] hover:text-[var(--wms-text)]"
        >
          <span className="inline-flex items-center gap-1.5">
            <Clock className="h-3.5 w-3.5" />
            演进事件日志（{doc.timeline.eventLog.length}）
          </span>
          <ChevronDown
            className={`h-4 w-4 transition-transform ${showLog ? 'rotate-180' : ''}`}
          />
        </button>

        {showLog && (
          <div className="wms-scroll mt-1.5 flex max-h-40 flex-col gap-1.5 overflow-y-auto pr-0.5">
            {recentLogs.length === 0 ? (
              <p className="m-0 py-1 text-[12px] text-[var(--wms-text-muted)]">
                暂无演进记录，编辑地图后将自动留痕。
              </p>
            ) : (
              recentLogs.map((entry) => (
                <div
                  key={entry.id}
                  className="rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5"
                >
                  <div className="text-[12px] leading-snug text-[var(--wms-text)]">
                    {entry.summary}
                  </div>
                  {entry.era && (
                    <div className="mt-0.5 text-[11px] text-[var(--wms-text-muted)]">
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

export const TimelineBar = memo(function TimelineBar({ studio, hiddenOnMobile = false }: TimelineBarProps) {
  const {
    document: doc,
    isReadOnly,
    panelsHidden,
    hasUnsavedSnapshotChanges,
    timelinePlaying,
    toggleTimelinePlayback,
    createTimelineSnapshot,
    requestSwitchTimelineSnapshot,
    updateTimelineSnapshot,
    requestMobileSheetTab,
  } = studio;

  const [popoverMode, setPopoverMode] = useState<'none' | 'create' | 'manage'>('none');
  const [quickLabel, setQuickLabel] = useState('');
  const [quickEra, setQuickEra] = useState('');
  const [quickDesc, setQuickDesc] = useState('');
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [scrubIdx, setScrubIdx] = useState<number | null>(null);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);

  const allSnapshots = useMemo(
    () => [doc.timeline.base, ...doc.timeline.snapshots],
    [doc.timeline.base, doc.timeline.snapshots],
  );

  const activeIdx = useMemo(() => {
    const idx = allSnapshots.findIndex(
      (s) => s.id === doc.timeline.activeSnapshotId,
    );
    return idx >= 0 ? idx : 0;
  }, [allSnapshots, doc.timeline.activeSnapshotId]);

  const activeSnapshot = allSnapshots[activeIdx] ?? doc.timeline.base;
  const totalCount = allSnapshots.length;
  const canStepPrev = activeIdx > 0;
  const canStepNext = activeIdx < totalCount - 1;

  // Close floating popovers on outside click
  useEffect(() => {
    if (popoverMode === 'none') return;
    const onPointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setPopoverMode('none');
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    return () => window.removeEventListener('pointerdown', onPointerDown);
  }, [popoverMode]);

  // Close popovers on Escape
  useEffect(() => {
    if (popoverMode === 'none') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setPopoverMode('none');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [popoverMode]);

  if (panelsHidden) {
    return null;
  }

  const resolveIndexFromClientX = (clientX: number): number => {
    const el = trackRef.current;
    if (!el || totalCount <= 1) return 0;
    const rect = el.getBoundingClientRect();
    const ratio = Math.max(
      0,
      Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)),
    );
    return Math.round(ratio * (totalCount - 1));
  };

  const handleTrackPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (totalCount <= 1) return;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic capture failures
    }
    const idx = resolveIndexFromClientX(e.clientX);
    setScrubIdx(idx);
    setHoveredIdx(idx);
  };

  const handleTrackPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (scrubIdx === null) return;
    const idx = resolveIndexFromClientX(e.clientX);
    setScrubIdx(idx);
    setHoveredIdx(idx);
  };

  const handleTrackPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (scrubIdx === null) return;
    const idx = resolveIndexFromClientX(e.clientX);
    setScrubIdx(null);
    setHoveredIdx(null);
    const target = allSnapshots[idx];
    if (target && target.id !== doc.timeline.activeSnapshotId) {
      requestSwitchTimelineSnapshot(target.id);
    }
  };

  const handleQuickCreateSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const label = quickLabel.trim() || `第${doc.timeline.snapshots.length + 1}章`;
    createTimelineSnapshot({
      label,
      era: quickEra.trim() || undefined,
      description: quickDesc.trim() || undefined,
    });
    setQuickLabel('');
    setQuickEra('');
    setQuickDesc('');
    setPopoverMode('none');
  };

  const openQuickCreate = () => {
    if (popoverMode === 'create') {
      setPopoverMode('none');
      return;
    }
    setQuickLabel(`第${doc.timeline.snapshots.length + 1}章`);
    setQuickEra('');
    setQuickDesc('');
    setPopoverMode('create');
  };

  const displayIdx = scrubIdx ?? activeIdx;
  const progressPct =
    totalCount <= 1 ? 100 : (displayIdx / (totalCount - 1)) * 100;
  const tooltipIdx = scrubIdx ?? hoveredIdx;
  const tooltipSnap = tooltipIdx !== null ? allSnapshots[tooltipIdx] : null;
  const tooltipLeftPct =
    tooltipIdx !== null && totalCount > 1
      ? (tooltipIdx / (totalCount - 1)) * 100
      : 50;

  return (
    <div ref={rootRef} className="pointer-events-none">
      {/* ==================== DESKTOP DIRECTOR'S TIMELINE BAR ==================== */}
      <div className="pointer-events-none fixed bottom-3 left-[68px] right-[238px] z-20 hidden justify-center md:flex lg:left-1/2 lg:right-auto lg:w-[min(560px,calc(100vw-468px))] lg:-translate-x-1/2 xl:w-[min(620px,calc(100vw-500px))]">
        <div className="relative flex w-full flex-col items-center">
          {/* Quick "+ 新章节" Popover */}
          {popoverMode === 'create' && !isReadOnly && (
            <form
              onSubmit={handleQuickCreateSubmit}
              className="wms-glass-elevated pointer-events-auto absolute bottom-full right-0 mb-2.5 flex w-[290px] flex-col gap-2 rounded-2xl p-3.5 text-[13px] text-[var(--wms-text)]"
            >
              <div className="flex items-center justify-between">
                <span className="font-semibold">存为新章节快照</span>
                <button
                  type="button"
                  onClick={() => setPopoverMode('none')}
                  aria-label="关闭新建章节浮窗"
                  className="flex h-6 w-6 items-center justify-center rounded-lg text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              <input
                type="text"
                autoFocus
                value={quickLabel}
                onChange={(e) => setQuickLabel(e.target.value)}
                placeholder="章节名称，如：第1章·南北通车"
                maxLength={60}
                className="w-full rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface)] px-2.5 py-1.5 text-[13px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
              />
              <input
                type="text"
                value={quickEra}
                onChange={(e) => setQuickEra(e.target.value)}
                placeholder="纪年（选填，如：新历 102 年）"
                maxLength={40}
                className="w-full rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface)] px-2.5 py-1.5 text-[12px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
              />
              <input
                type="text"
                value={quickDesc}
                onChange={(e) => setQuickDesc(e.target.value)}
                placeholder="事件摘要（选填）"
                maxLength={120}
                className="w-full rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface)] px-2.5 py-1.5 text-[12px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
              />
              <div className="flex justify-end gap-1.5 pt-0.5">
                <button
                  type="button"
                  onClick={() => setPopoverMode('none')}
                  className="rounded-lg border border-[var(--wms-border)] px-3 py-1.5 text-[12px] text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)]"
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="inline-flex items-center gap-1 rounded-lg bg-[var(--wms-accent)] px-3 py-1.5 text-[12px] font-medium text-[var(--wms-accent-text)] hover:opacity-90"
                >
                  <Plus className="h-3.5 w-3.5" />
                  立即保存
                </button>
              </div>
            </form>
          )}

          {/* Expandable Chapter Manager & Event Log Popover */}
          {popoverMode === 'manage' && (
            <div className="wms-glass-elevated pointer-events-auto absolute bottom-full right-0 mb-2.5 w-[340px] max-w-[calc(100vw-32px)] rounded-2xl p-3.5">
              <div className="mb-2 flex items-center justify-between border-b border-[var(--wms-border)] pb-2">
                <span className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-[var(--wms-text)]">
                  <History className="h-4 w-4 text-[var(--wms-accent)]" />
                  时间轴章节与演进日志
                </span>
                <button
                  type="button"
                  onClick={() => setPopoverMode('none')}
                  aria-label="关闭章节管理浮层"
                  className="flex h-6 w-6 items-center justify-center rounded-lg text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              <TimelineManagerContent
                studio={studio}
                onClose={() => setPopoverMode('none')}
              />
            </div>
          )}

          {/* Main Director's Timeline Pill Bar (aligned with .wm-timeline) */}
          <nav
            aria-label="世界演进时间轴"
            className="wms-timeline-bar wms-glass pointer-events-auto flex w-full items-center gap-1.5 rounded-2xl px-2.5 py-1.5"
          >
            {/* Play / Pause + Prev / Next */}
            <div className="flex shrink-0 items-center gap-0.5">
              <button
                type="button"
                onClick={toggleTimelinePlayback}
                aria-label={timelinePlaying ? '暂停章节演进播放' : '播放章节演进'}
                title={
                  totalCount <= 1
                    ? '保存新章节后即可播放世界演进'
                    : timelinePlaying
                      ? '暂停演进播放'
                      : '按章节自动播放世界演进（1.8 秒/章）'
                }
                className={`flex h-8 w-8 items-center justify-center rounded-xl transition-colors ${
                  timelinePlaying
                    ? 'bg-[var(--wms-accent)] text-[var(--wms-accent-text)]'
                    : 'text-[var(--wms-text)] hover:bg-[var(--wms-surface-hover)]'
                }`}
              >
                {timelinePlaying ? (
                  <Pause className="h-3.5 w-3.5" />
                ) : (
                  <Play className="h-3.5 w-3.5 translate-x-[0.5px]" />
                )}
              </button>

              <button
                type="button"
                disabled={!canStepPrev}
                onClick={() =>
                  canStepPrev &&
                  requestSwitchTimelineSnapshot(allSnapshots[activeIdx - 1].id)
                }
                aria-label="上一章"
                title="切换到上一章"
                className="flex h-8 w-7 items-center justify-center rounded-lg text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)] disabled:opacity-35"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>

              <button
                type="button"
                disabled={!canStepNext}
                onClick={() =>
                  canStepNext &&
                  requestSwitchTimelineSnapshot(allSnapshots[activeIdx + 1].id)
                }
                aria-label="下一章"
                title="切换到下一章"
                className="flex h-8 w-7 items-center justify-center rounded-lg text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)] disabled:opacity-35"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>

            {/* Active Chapter Meta */}
            <button
              type="button"
              onClick={() =>
                setPopoverMode((m) => (m === 'manage' ? 'none' : 'manage'))
              }
              title={
                activeSnapshot.era
                  ? `${activeSnapshot.label} · ${activeSnapshot.era}`
                  : activeSnapshot.label
              }
              className="flex min-w-0 max-w-[148px] shrink-0 flex-col rounded-lg px-1.5 py-0.5 text-left transition-colors hover:bg-[var(--wms-surface-hover)]"
            >
              <div className="flex items-center gap-1">
                <span className="truncate text-[12px] font-semibold leading-tight text-[var(--wms-text)]">
                  {activeSnapshot.label}
                </span>
                {hasUnsavedSnapshotChanges && !isReadOnly && (
                  <span
                    className="h-2 w-2 shrink-0 rounded-full bg-amber-500"
                    title="当前画布有未保存到本章节的改动"
                  />
                )}
              </div>
              <span className="truncate font-mono text-[11px] leading-tight text-[var(--wms-text-muted)]">
                {activeSnapshot.era || `第 ${activeIdx + 1}/${totalCount} 阶段`}
              </span>
            </button>

            {/* Interactive Scrubbing Track with Chapter Node Dots */}
            <div className="relative flex min-w-[76px] flex-1 items-center px-2 py-2">
              {/* Node Hover / Scrub Preview Card */}
              {tooltipSnap && (
                <div
                  role="tooltip"
                  style={{
                    left: `${Math.max(14, Math.min(86, tooltipLeftPct))}%`,
                  }}
                  className="wms-glass-elevated pointer-events-none absolute bottom-full mb-2.5 w-max max-w-[230px] -translate-x-1/2 rounded-xl px-2.5 py-2 text-[12px] text-[var(--wms-text)]"
                >
                  <div className="flex items-center gap-1.5 font-semibold">
                    <span className="truncate">{tooltipSnap.label}</span>
                    {tooltipSnap.era && (
                      <span className="shrink-0 rounded-full bg-[var(--wms-accent-soft)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--wms-accent)]">
                        {tooltipSnap.era}
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 mb-0 line-clamp-2 text-[11px] leading-snug text-[var(--wms-text-muted)]">
                    {summarizeSnapshotHint(
                      tooltipSnap,
                      tooltipSnap.id === 'base' ||
                        tooltipSnap.id === doc.timeline.base.id,
                      doc.timeline.eventLog,
                    )}
                  </p>
                </div>
              )}

              <div
                ref={trackRef}
                role="slider"
                aria-label="章节时间轴轨道"
                aria-valuemin={1}
                aria-valuemax={totalCount}
                aria-valuenow={activeIdx + 1}
                aria-valuetext={activeSnapshot.label}
                tabIndex={0}
                onPointerDown={handleTrackPointerDown}
                onPointerMove={handleTrackPointerMove}
                onPointerUp={handleTrackPointerUp}
                onPointerCancel={() => {
                  setScrubIdx(null);
                  setHoveredIdx(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowLeft' && canStepPrev) {
                    e.preventDefault();
                    requestSwitchTimelineSnapshot(allSnapshots[activeIdx - 1].id);
                  } else if (e.key === 'ArrowRight' && canStepNext) {
                    e.preventDefault();
                    requestSwitchTimelineSnapshot(allSnapshots[activeIdx + 1].id);
                  }
                }}
                className="relative flex h-5 w-full cursor-pointer items-center touch-none"
              >
                {/* Track rail */}
                <div className="h-[4px] w-full overflow-hidden rounded-full bg-[var(--wms-border)]">
                  <div
                    className="h-full rounded-full bg-[var(--wms-accent)] transition-[width] duration-150"
                    style={{ width: `${progressPct}%` }}
                  />
                </div>

                {/* Chapter Node Dots */}
                {allSnapshots.map((snap, idx) => {
                  const pct =
                    totalCount <= 1 ? 50 : (idx / (totalCount - 1)) * 100;
                  const isCurrent = idx === displayIdx;
                  const isPassed = idx <= displayIdx;
                  return (
                    <button
                      key={snap.id}
                      type="button"
                      tabIndex={-1}
                      aria-label={`跳转至章节「${snap.label}」`}
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        requestSwitchTimelineSnapshot(snap.id);
                      }}
                      onMouseEnter={() => setHoveredIdx(idx)}
                      onMouseLeave={() =>
                        setHoveredIdx((prev) => (prev === idx ? null : prev))
                      }
                      style={{ left: `${pct}%` }}
                      className={`wms-timeline-dot absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 transition-transform ${
                        isCurrent
                          ? 'z-10 h-3.5 w-3.5 scale-110 border-[var(--wms-surface-solid)] bg-[var(--wms-accent)] shadow-xs'
                          : isPassed
                            ? 'h-2.5 w-2.5 border-[var(--wms-surface-solid)] bg-[var(--wms-accent)]/80 hover:scale-125'
                            : 'h-2.5 w-2.5 border-[var(--wms-border-strong)] bg-[var(--wms-surface-solid)] hover:scale-125'
                      }`}
                    />
                  );
                })}
              </div>
            </div>

            {/* Right Actions: Quick Overwrite (when dirty), + New Chapter, Manage */}
            <div className="flex shrink-0 items-center gap-1">
              {!isReadOnly && hasUnsavedSnapshotChanges && (
                <button
                  type="button"
                  onClick={() =>
                    updateTimelineSnapshot(activeSnapshot.id, {
                      overwriteState: true,
                    })
                  }
                  aria-label={`覆盖保存当前改动到「${activeSnapshot.label}」`}
                  title={`有未存改动 · 点击覆盖保存到「${activeSnapshot.label}」`}
                  className="inline-flex h-8 items-center gap-1 rounded-xl border border-amber-500/45 bg-amber-500/15 px-2 text-[12px] font-medium text-amber-700 transition-colors hover:bg-amber-500/25 dark:text-amber-300"
                >
                  <Save className="h-3.5 w-3.5 shrink-0" />
                  <span className="hidden xl:inline">更新本章</span>
                </button>
              )}

              {!isReadOnly && (
                <button
                  type="button"
                  onClick={openQuickCreate}
                  aria-label="存为新章节"
                  title="将当前地图状态存为新章节"
                  className={`inline-flex h-8 items-center gap-1 rounded-xl px-2.5 text-[12px] font-medium transition-colors ${
                    popoverMode === 'create'
                      ? 'bg-[var(--wms-accent)] text-[var(--wms-accent-text)]'
                      : 'bg-[var(--wms-accent-soft)] text-[var(--wms-accent)] hover:opacity-90'
                  }`}
                >
                  <Plus className="h-3.5 w-3.5 shrink-0" />
                  <span className="hidden lg:inline">存为新章节</span>
                </button>
              )}

              <button
                type="button"
                onClick={() =>
                  setPopoverMode((m) => (m === 'manage' ? 'none' : 'manage'))
                }
                aria-expanded={popoverMode === 'manage'}
                aria-label="展开章节管理与演进事件日志"
                title="章节管理与演进事件日志"
                className={`inline-flex h-8 items-center gap-1 rounded-xl px-2 text-[12px] font-medium transition-colors ${
                  popoverMode === 'manage'
                    ? 'bg-[var(--wms-accent)] text-[var(--wms-accent-text)]'
                    : 'text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]'
                }`}
              >
                <History className="h-3.5 w-3.5 shrink-0" />
                <span className="font-mono text-[11px]">
                  {activeIdx + 1}/{totalCount}
                </span>
              </button>
            </div>
          </nav>
        </div>
      </div>

      {/* ==================== MOBILE SINGLE-ROW MINI TIMELINE BAR ==================== */}
      {!hiddenOnMobile && (
        <div className="pointer-events-none fixed inset-x-2 bottom-[62px] z-20 flex flex-col items-center md:hidden">
          {/* Mobile Quick Create Popover */}
          {popoverMode === 'create' && !isReadOnly && (
            <form
              onSubmit={handleQuickCreateSubmit}
              className="wms-glass-elevated pointer-events-auto mb-2 flex w-full max-w-sm flex-col gap-2 rounded-2xl p-3 text-[13px] text-[var(--wms-text)]"
            >
              <div className="flex items-center justify-between">
                <span className="font-semibold">存为新章节</span>
                <button
                  type="button"
                  onClick={() => setPopoverMode('none')}
                  aria-label="关闭"
                  className="flex h-6 w-6 items-center justify-center rounded-lg text-[var(--wms-text-muted)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              <input
                type="text"
                autoFocus
                value={quickLabel}
                onChange={(e) => setQuickLabel(e.target.value)}
                placeholder="章节名称"
                maxLength={60}
                className="w-full rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface)] px-2.5 py-1.5 text-[13px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
              />
              <div className="flex gap-2">
                <input
                  type="text"
                  value={quickEra}
                  onChange={(e) => setQuickEra(e.target.value)}
                  placeholder="纪年（选填）"
                  maxLength={40}
                  className="min-w-0 flex-1 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface)] px-2.5 py-1.5 text-[12px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
                />
                <button
                  type="submit"
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--wms-accent)] px-3 py-1.5 text-[12px] font-medium text-[var(--wms-accent-text)]"
                >
                  <Plus className="h-3.5 w-3.5" />
                  保存
                </button>
              </div>
            </form>
          )}

          <nav
            aria-label="移动端迷你时间轴"
            className="wms-glass pointer-events-auto flex h-[40px] w-full max-w-full items-center gap-1 rounded-2xl px-1.5"
          >
            <button
              type="button"
              disabled={!canStepPrev}
              onClick={() =>
                canStepPrev &&
                requestSwitchTimelineSnapshot(allSnapshots[activeIdx - 1].id)
              }
              aria-label="上一章"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl text-[var(--wms-text)] hover:bg-[var(--wms-surface-hover)] disabled:opacity-35"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>

            <button
              type="button"
              onClick={() => requestMobileSheetTab('timeline')}
              aria-label={`当前章节：${activeSnapshot.label}，点击打开章节管理`}
              className="flex min-w-0 flex-1 items-center justify-center gap-1.5 rounded-xl px-1.5 py-1 text-center hover:bg-[var(--wms-surface-hover)]"
            >
              {/* Compact chapter dots */}
              <span className="hidden items-center gap-1 min-[360px]:inline-flex">
                {allSnapshots.slice(0, 6).map((s, idx) => (
                  <span
                    key={s.id}
                    className={`rounded-full ${
                      idx === activeIdx
                        ? 'h-2 w-2 bg-[var(--wms-accent)]'
                        : 'h-1.5 w-1.5 bg-[var(--wms-border-strong)]'
                    }`}
                  />
                ))}
                {totalCount > 6 && (
                  <span className="font-mono text-[10px] text-[var(--wms-text-muted)]">
                    +{totalCount - 6}
                  </span>
                )}
              </span>

              <span className="truncate text-[12px] font-semibold text-[var(--wms-text)]">
                {activeSnapshot.label}
              </span>
              {hasUnsavedSnapshotChanges && !isReadOnly && (
                <span
                  className="h-2 w-2 shrink-0 rounded-full bg-amber-500"
                  title="当前有未保存改动"
                />
              )}
              <span className="shrink-0 font-mono text-[11px] text-[var(--wms-text-muted)]">
                {activeIdx + 1}/{totalCount}
              </span>
            </button>

            <button
              type="button"
              disabled={!canStepNext}
              onClick={() =>
                canStepNext &&
                requestSwitchTimelineSnapshot(allSnapshots[activeIdx + 1].id)
              }
              aria-label="下一章"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl text-[var(--wms-text)] hover:bg-[var(--wms-surface-hover)] disabled:opacity-35"
            >
              <ChevronRight className="h-4 w-4" />
            </button>

            {!isReadOnly && (
              <button
                type="button"
                onClick={openQuickCreate}
                aria-label="存为新章节"
                title="存为新章节"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[var(--wms-accent-soft)] text-[var(--wms-accent)]"
              >
                <Plus className="h-4 w-4" />
              </button>
            )}
          </nav>
        </div>
      )}
    </div>
  );
});
