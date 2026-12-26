/**
 * World Map Studio — React Error Boundary (`ErrorBoundary.tsx`)
 *
 * Prevents uncaught render exceptions from collapsing the studio into a blank
 * white screen. Styled exclusively with theme-synchronized `--wms-*` tokens.
 */

import { Component, type ErrorInfo, type ReactNode } from 'react';

interface ErrorBoundaryProps {
  children: ReactNode;
  scopeLabel?: string;
}

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = {
    hasError: false,
    errorMessage: '',
  };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error?.message || '未知渲染错误',
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[WorldMapStudio ErrorBoundary]', error, info.componentStack);
  }

  private handleRetry = (): void => {
    this.setState({ hasError: false, errorMessage: '' });
  };

  private handleReload = (): void => {
    if (typeof window !== 'undefined') {
      window.location.reload();
    }
  };

  render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const label = this.props.scopeLabel ?? '工作台界面';

    return (
      <div
        role="alert"
        className="flex h-full min-h-[240px] w-full items-center justify-center bg-[var(--wms-surface-solid,#f7efe0)] p-6 text-[var(--wms-text,#2d2014)]"
      >
        <div className="wms-glass-elevated flex w-full max-w-md flex-col gap-3 rounded-2xl border border-[var(--wms-danger,#b93829)]/40 p-5">
          <h2 className="m-0 text-[16px] font-semibold text-[var(--wms-danger,#b93829)]">
            {label}发生意外错误
          </h2>
          <p className="m-0 text-[13px] leading-relaxed text-[var(--wms-text-muted,#6b553e)]">
            为避免整页白屏并保护您的草稿，异常已被拦截。您可以尝试重新渲染该模块，或刷新页面恢复最近一次自动保存的草稿。
          </p>
          {this.state.errorMessage && (
            <pre className="wms-scroll m-0 max-h-28 overflow-auto rounded-lg border border-[var(--wms-border,rgba(0,0,0,0.15))] bg-[var(--wms-surface,rgba(255,255,255,0.6))] p-2.5 font-mono text-[11.5px] text-[var(--wms-text,#2d2014)]">
              {this.state.errorMessage}
            </pre>
          )}
          <div className="mt-1 flex justify-end gap-2">
            <button
              type="button"
              onClick={this.handleRetry}
              className="min-h-[36px] rounded-xl border border-[var(--wms-border,rgba(0,0,0,0.2))] bg-[var(--wms-surface,#fff)] px-3.5 py-1.5 text-[13px] font-medium hover:bg-[var(--wms-surface-hover,rgba(0,0,0,0.06))]"
            >
              尝试恢复
            </button>
            <button
              type="button"
              onClick={this.handleReload}
              className="min-h-[36px] rounded-xl bg-[var(--wms-accent,#8c4a27)] px-3.5 py-1.5 text-[13px] font-medium text-[var(--wms-accent-text,#fff)] hover:opacity-90"
            >
              刷新页面
            </button>
          </div>
        </div>
      </div>
    );
  }
}
