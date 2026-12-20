/**
 * World Map Studio — Clean Confirmation Dialog (`ConfirmDialog.tsx`)
 *
 * Guards manual edits before destructive actions such as regenerating the world.
 */

import { AlertTriangle } from 'lucide-react';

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
