/**
 * World Map Studio — Clean Confirmation & Unsaved Snapshot Guard Dialogs (`ConfirmDialog.tsx`)
 *
 * Guards manual edits before destructive actions such as regenerating the world
 * or switching chapters when there are unsaved changes compared to the active snapshot.
 * Zero native alert()/confirm()/prompt() calls.
 */

import { useEffect, useState } from 'react';
import { AlertTriangle, BookmarkPlus, Save, Trash2 } from 'lucide-react';
import type { CreateSnapshotInput } from '../schema';
import type { PendingSnapshotSwitchState } from '../state';
import { useDialogFocusTrap } from './useDialogFocusTrap';

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel?: string;
  cancelLabel?: string;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel = '确认继续',
  cancelLabel = '保留当前地图',
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const dialogRef = useDialogFocusTrap<HTMLDivElement>(open);
  if (!open) return null;

  return (
    <div
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="wms-confirm-title"
      aria-describedby="wms-confirm-desc"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs"
      onClick={onCancel}
    >
      <div
        ref={dialogRef}
        className="wms-glass-elevated w-full max-w-md rounded-2xl p-5 text-[var(--wms-text)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[var(--wms-danger-soft)] text-[var(--wms-danger)]">
            <AlertTriangle className="h-5 w-5" />
          </div>
          <div className="min-w-0 flex-1">
            <h2 id="wms-confirm-title" className="m-0 text-[15px] font-semibold">
              {title}
            </h2>
            <p
              id="wms-confirm-desc"
              className="mt-1.5 text-[13px] leading-relaxed text-[var(--wms-text-muted)]"
            >
              {description}
            </p>
          </div>
        </div>

        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="min-h-[38px] rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] px-4 py-1.5 text-[13px] font-medium text-[var(--wms-text)] hover:bg-[var(--wms-surface-hover)]"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className="min-h-[38px] rounded-xl bg-[var(--wms-danger)] px-4 py-1.5 text-[13px] font-medium text-white hover:opacity-90"
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

interface SnapshotSwitchGuardDialogProps {
  pending: PendingSnapshotSwitchState | null;
  defaultNewLabel: string;
  onOverwriteAndSwitch: () => void;
  onSaveAsNewAndSwitch: (input: CreateSnapshotInput) => void;
  onDiscardAndSwitch: () => void;
  onCancel: () => void;
}

export function SnapshotSwitchGuardDialog({
  pending,
  defaultNewLabel,
  onOverwriteAndSwitch,
  onSaveAsNewAndSwitch,
  onDiscardAndSwitch,
  onCancel,
}: SnapshotSwitchGuardDialogProps) {
  const [saveNewExpanded, setSaveNewExpanded] = useState(false);
  const [newLabel, setNewLabel] = useState(defaultNewLabel);
  const [newEra, setNewEra] = useState('');
  const dialogRef = useDialogFocusTrap<HTMLDivElement>(pending !== null);

  useEffect(() => {
    if (pending) {
      setSaveNewExpanded(false);
      setNewLabel(defaultNewLabel);
      setNewEra('');
    }
  }, [defaultNewLabel, pending]);

  if (!pending) return null;

  const handleSaveAsNewSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const label = newLabel.trim() || defaultNewLabel;
    onSaveAsNewAndSwitch({
      label,
      era: newEra.trim() || undefined,
    });
  };

  return (
    <div
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="wms-snap-guard-title"
      aria-describedby="wms-snap-guard-desc"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs"
      onClick={onCancel}
    >
      <div
        ref={dialogRef}
        className="wms-glass-elevated w-full max-w-md rounded-2xl p-5 text-[var(--wms-text)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[var(--wms-accent-soft)] text-[var(--wms-accent)]">
            <AlertTriangle className="h-5 w-5" />
          </div>
          <div className="min-w-0 flex-1">
            <h2 id="wms-snap-guard-title" className="m-0 text-[15px] font-semibold">
              当前章节有未保存的改动
            </h2>
            <p
              id="wms-snap-guard-desc"
              className="mt-1.5 text-[13px] leading-relaxed text-[var(--wms-text-muted)]"
            >
              离开「{pending.activeLabel}」并切换至「{pending.targetLabel}」前，如何处理画布上尚未写入章节快照的修改？
            </p>
          </div>
        </div>

        {saveNewExpanded ? (
          <form onSubmit={handleSaveAsNewSubmit} className="mt-4 flex flex-col gap-2.5">
            <div className="flex flex-col gap-1">
              <label
                htmlFor="wms-guard-new-label"
                className="text-[12px] font-medium text-[var(--wms-text-muted)]"
              >
                新章节名称
              </label>
              <input
                id="wms-guard-new-label"
                type="text"
                autoFocus
                value={newLabel}
                onChange={(e) => setNewLabel(e.target.value)}
                maxLength={60}
                placeholder="如：第2章·边境战事"
                className="w-full rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] px-3 py-2 text-[13px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
              />
            </div>
            <div className="flex flex-col gap-1">
              <label
                htmlFor="wms-guard-new-era"
                className="text-[12px] font-medium text-[var(--wms-text-muted)]"
              >
                纪年（选填）
              </label>
              <input
                id="wms-guard-new-era"
                type="text"
                value={newEra}
                onChange={(e) => setNewEra(e.target.value)}
                maxLength={40}
                placeholder="如：新历 104 年春"
                className="w-full rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] px-3 py-2 text-[13px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
              />
            </div>
            <div className="mt-1 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setSaveNewExpanded(false)}
                className="min-h-[38px] rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] px-3.5 py-1.5 text-[13px] font-medium text-[var(--wms-text)] hover:bg-[var(--wms-surface-hover)]"
              >
                返回选项
              </button>
              <button
                type="submit"
                className="min-h-[38px] rounded-xl bg-[var(--wms-accent)] px-4 py-1.5 text-[13px] font-medium text-[var(--wms-accent-text)] hover:opacity-90"
              >
                保存新章节并切换
              </button>
            </div>
          </form>
        ) : (
          <div className="mt-4 flex flex-col gap-2">
            <button
              type="button"
              onClick={onOverwriteAndSwitch}
              className="flex min-h-[40px] w-full items-center justify-center gap-2 rounded-xl bg-[var(--wms-accent)] px-4 py-2 text-[13px] font-medium text-[var(--wms-accent-text)] transition-opacity hover:opacity-90"
            >
              <Save className="h-4 w-4 shrink-0" />
              覆盖更新「{pending.activeLabel}」并切换
            </button>

            <button
              type="button"
              onClick={() => setSaveNewExpanded(true)}
              className="flex min-h-[40px] w-full items-center justify-center gap-2 rounded-xl border border-[var(--wms-border-strong)] bg-[var(--wms-accent-soft)] px-4 py-2 text-[13px] font-medium text-[var(--wms-accent)] transition-opacity hover:opacity-90"
            >
              <BookmarkPlus className="h-4 w-4 shrink-0" />
              另存为新章节并切换
            </button>

            <div className="mt-1 grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={onDiscardAndSwitch}
                className="flex min-h-[38px] items-center justify-center gap-1.5 rounded-xl bg-[var(--wms-danger-soft)] px-3 py-1.5 text-[13px] font-medium text-[var(--wms-danger)] hover:opacity-90"
              >
                <Trash2 className="h-3.5 w-3.5 shrink-0" />
                放弃未存改动并切换
              </button>
              <button
                type="button"
                onClick={onCancel}
                className="min-h-[38px] rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] px-3 py-1.5 text-[13px] font-medium text-[var(--wms-text)] hover:bg-[var(--wms-surface-hover)]"
              >
                取消
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
