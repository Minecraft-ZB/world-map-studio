/**
 * World Map Studio — Lightweight Toast Notification Pill (`ToastBanner.tsx`)
 */

import { AlertCircle, CheckCircle2, Info, X } from 'lucide-react';
import type { StudioToast } from '../state';

interface ToastBannerProps {
  toast: StudioToast | null;
  onDismiss: () => void;
  offsetForBreadcrumb?: boolean;
  offsetForQuickBar?: boolean;
}

export function ToastBanner({
  toast,
  onDismiss,
  offsetForBreadcrumb = false,
  offsetForQuickBar = false,
}: ToastBannerProps) {
  if (!toast) return null;

  const Icon =
    toast.tone === 'success'
      ? CheckCircle2
      : toast.tone === 'error' || toast.tone === 'warning'
        ? AlertCircle
        : Info;

  const iconClass =
    toast.tone === 'error'
      ? 'text-[var(--wms-danger)]'
      : toast.tone === 'warning'
        ? 'text-[var(--wms-warning)]'
        : 'text-[var(--wms-accent)]';

  const hasAction = Boolean(toast.action);

  return (
    <div
      role="status"
      aria-live="polite"
      data-offset-breadcrumb={offsetForBreadcrumb ? 'true' : 'false'}
      data-offset-quickbar={offsetForQuickBar ? 'true' : 'false'}
      className="wms-toast pointer-events-none flex justify-center"
    >
      <div
        className={`wms-glass-elevated pointer-events-auto flex max-w-full flex-wrap items-center gap-2 rounded-2xl py-2 pl-3 pr-2 text-[13px] text-[var(--wms-text)] sm:flex-nowrap sm:pl-3.5 ${
          hasAction ? 'sm:max-w-xl' : 'sm:max-w-md sm:rounded-full'
        }`}
      >
        <Icon className={`h-4 w-4 shrink-0 ${iconClass}`} />
        <span className="min-w-0 flex-1 break-words leading-snug">{toast.message}</span>
        {toast.action && (
          <button
            type="button"
            onClick={() => {
              void toast.action?.onClick();
            }}
            className="shrink-0 rounded-full bg-[var(--wms-accent)] px-2.5 py-1 text-[12px] font-semibold text-[var(--wms-accent-text)] shadow-xs transition-opacity hover:opacity-90"
          >
            {toast.action.label}
          </button>
        )}
        <button
          type="button"
          onClick={onDismiss}
          aria-label="关闭提示"
          className="ml-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}
