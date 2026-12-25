/**
 * World Map Studio — Director's Desk Floating TopBar (`TopBar.tsx`)
 *
 * Two light, non-full-width floating frosted capsules leaving the top-center
 * canvas open (timeline promoted to bottom-center C-position `TimelineBar`):
 * - Left: Inline editable map title, clickable Seed chip, on-demand "新建 / 重塑底图"
 *   drawer trigger, and quick random world button.
 * - Right: Default-collapsed "图层与搜索 (Ctrl+K)" trigger, 3-theme switcher,
 *   Edit/Preview toggle, Import/Export, and Zen Hide Panels (Tab).
 */

import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Compass,
  Copy,
  Download,
  Eye,
  EyeOff,
  Layers,
  Pencil,
  Search,
  Shuffle,
  Sparkles,
} from 'lucide-react';
import { THEME_LIST } from '../themes';
import type { UseMapStudioReturn } from '../state';
import { THEME_SHORT_LABELS } from './labelsZh';
export { TimelineManagerContent as TimelinePopoverContent } from './TimelineBar';

interface TopBarProps {
  studio: UseMapStudioReturn;
}

export function TopBar({ studio }: TopBarProps) {
  const {
    document: doc,
    atlasBreadcrumb,
    mode,
    isReadOnly,
    generateDrawerOpen,
    setGenerateDrawerOpen,
    layersSearchOpen,
    setLayersSearchOpen,
    openLayersSearch,
    requestMobileSheetTab,
    panelsHidden,
    togglePanelsHidden,
    setMode,
    setTheme,
    openImportExport,
    runMutation,
    requestRandomWorld,
    showToast,
    saveState,
    saveErrorKind,
  } = studio;

  const saveErrorTooltip =
    saveErrorKind === 'quota'
      ? '浏览器本地存储空间已满，请清理历史底图缓存或立即点击导出 .worldmap.zip / .worldmap.json 备份'
      : saveErrorKind === 'transaction'
        ? '浏览器数据库写入被中断，请稍后重试或点击导出 .worldmap.zip / .worldmap.json 备份'
        : saveErrorKind === 'validation'
          ? '本地自动保存数据校验未通过，请查看控制台日志或立即点击导出 .worldmap.zip / .worldmap.json 备份'
          : '浏览器本地自动保存失败，请点击导出 .worldmap.zip / .worldmap.json 备份';

  const isDrilledIn = atlasBreadcrumb.length > 1;

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(doc.meta.title);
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
    const fallbackCopy = (): boolean => {
      try {
        const ta = document.createElement('textarea');
        ta.value = seed;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return ok;
      } catch {
        return false;
      }
    };
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(seed).then(
        () => showToast(`已复制世界种子：${seed}`, 'success'),
        () => {
          if (fallbackCopy()) {
            showToast(`已复制世界种子：${seed}`, 'success');
          } else {
            showToast(`世界种子：${seed}`, 'info');
          }
        },
      );
    } else if (fallbackCopy()) {
      showToast(`已复制世界种子：${seed}`, 'success');
    } else {
      showToast(`世界种子：${seed}`, 'info');
    }
  };

  const handleToggleGenerateDrawer = () => {
    if (typeof window !== 'undefined' && window.innerWidth < 768) {
      requestMobileSheetTab('generate');
      return;
    }
    setGenerateDrawerOpen(!generateDrawerOpen);
  };

  const handleToggleLayersSearch = () => {
    if (typeof window !== 'undefined' && window.innerWidth < 768) {
      requestMobileSheetTab('layers');
      return;
    }
    if (layersSearchOpen) {
      setLayersSearchOpen(false);
    } else {
      openLayersSearch(true);
    }
  };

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
    <header className="pointer-events-none fixed inset-x-0 top-2 z-30 flex items-start justify-between gap-1.5 px-2 sm:top-3 sm:gap-2 sm:px-3 md:px-4">
      {/* Left Floating Capsule: Map Title + Seed + On-Demand Generate/Backdrop Drawer + Quick Random */}
      <div className="wms-glass pointer-events-auto flex min-w-0 flex-1 items-center gap-1 rounded-full px-1.5 py-1 sm:gap-1.5 sm:px-2 sm:py-1.5 md:flex-none md:max-w-[440px] lg:max-w-[500px]">
        <div className="hidden h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[var(--wms-accent-soft)] text-[var(--wms-accent)] min-[380px]:flex">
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
              aria-label={isReadOnly ? doc.meta.title : `修改地图名称：${doc.meta.title}`}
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

        {!isDrilledIn && (
          <button
            type="button"
            onClick={handleCopySeed}
            aria-label={`复制世界种子 ${doc.generator.seed}`}
            title={`点击复制世界种子：${doc.generator.seed}`}
            className="hidden shrink-0 items-center gap-1 rounded-full border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1 font-mono text-[12px] text-[var(--wms-text-muted)] transition-colors hover:text-[var(--wms-text)] lg:inline-flex"
          >
            <span className="max-w-[120px] truncate xl:max-w-[150px]">
              {doc.generator.seed}
            </span>
            <Copy className="h-3 w-3 shrink-0 opacity-70" />
          </button>
        )}

        {!isReadOnly && (
          <>
            <button
              type="button"
              onClick={handleToggleGenerateDrawer}
              aria-expanded={generateDrawerOpen}
              aria-label="打开新建与底图抽屉"
              title="导入图片底图或生成/手捏新世界"
              className={`inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-full px-2 text-[12px] font-medium transition-colors duration-150 sm:px-3 sm:text-[13px] ${
                generateDrawerOpen
                  ? 'bg-[var(--wms-accent)] text-[var(--wms-accent-text)] shadow-xs'
                  : 'bg-[var(--wms-accent-soft)] text-[var(--wms-accent)] hover:opacity-90'
              }`}
            >
              <Sparkles className="h-3.5 w-3.5 shrink-0" />
              <span className="hidden sm:inline">新建 / 底图</span>
            </button>

            <button
              type="button"
              onClick={requestRandomWorld}
              aria-label="随机生成新世界"
              title="随机生成新世界"
              className="hidden h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--wms-text-muted)] transition-colors hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)] sm:inline-flex"
            >
              <Shuffle className="h-3.5 w-3.5 shrink-0" />
            </button>
          </>
        )}
      </div>

      {/* Right Floating Capsule: Layers & Quick Search (Ctrl+K) + Themes + Mode + Import/Export + Tab */}
      <div className="wms-glass pointer-events-auto flex shrink-0 items-center gap-0.5 rounded-full p-1 sm:gap-1 sm:p-1.5">
        {/* On-Demand Layers & Entity Quick Search (Ctrl+K) */}
        <button
          type="button"
          onClick={handleToggleLayersSearch}
          aria-expanded={layersSearchOpen}
          aria-label="打开图层开关与实体快搜 (Ctrl+K)"
          title="图层开关与实体快搜 (快捷键 Ctrl+K)"
          className={`inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-full px-2 text-[13px] font-medium transition-colors md:px-2.5 ${
            layersSearchOpen
              ? 'bg-[var(--wms-accent)] text-[var(--wms-accent-text)]'
              : 'text-[var(--wms-text)] hover:bg-[var(--wms-surface-hover)]'
          }`}
        >
          <span className="relative inline-flex items-center">
            <Layers className="h-3.5 w-3.5 shrink-0" />
            <Search className="hidden h-3 w-3 shrink-0 -ml-0.5 opacity-80 lg:inline" />
          </span>
          <span className="hidden lg:inline">图层与搜索</span>
          <kbd
            className={`hidden rounded px-1 py-0.5 font-mono text-[10px] xl:inline ${
              layersSearchOpen
                ? 'bg-black/15 text-[var(--wms-accent-text)]'
                : 'border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] text-[var(--wms-text-muted)]'
            }`}
          >
            Ctrl+K
          </kbd>
        </button>

        <div className="mx-0.5 hidden h-4 w-px bg-[var(--wms-border)] sm:block" />

        {/* 4 Theme quick switch (Parchment / Atlas / Tactical / Tracing Overlay) */}
        <div
          className="hidden items-center gap-0.5 rounded-full bg-[var(--wms-surface-hover)] p-0.5 xl:flex"
          role="group"
          aria-label="切换地图视觉主题"
        >
          {THEME_LIST.map((t) => {
            const active = doc.view.themeId === t.id;
            const isTracing = t.id === 'tracing-overlay';
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setTheme(t.id)}
                title={t.description || t.name}
                aria-label={`切换至${THEME_SHORT_LABELS[t.id] ?? t.name}主题`}
                aria-pressed={active}
                className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-1 text-[12px] transition-colors duration-150 ${
                  active
                    ? 'bg-[var(--wms-surface-elevated)] font-semibold text-[var(--wms-text)] shadow-xs'
                    : 'text-[var(--wms-text-muted)] hover:text-[var(--wms-text)]'
                }`}
              >
                <span
                  className="h-2.5 w-2.5 shrink-0 rounded-full border border-black/25"
                  style={{
                    background: isTracing
                      ? 'conic-gradient(#cbd5e1 90deg, #ffffff 90deg 180deg, #cbd5e1 180deg 270deg, #ffffff 270deg)'
                      : t.land.base,
                  }}
                />
                {THEME_SHORT_LABELS[t.id] ?? t.name}
              </button>
            );
          })}
        </div>

        {/* Compact theme dots on smaller screens */}
        <div
          className="flex items-center gap-1 px-0.5 sm:px-1 xl:hidden"
          role="group"
          aria-label="切换地图主题"
        >
          {THEME_LIST.map((t) => {
            const active = doc.view.themeId === t.id;
            const isTracing = t.id === 'tracing-overlay';
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setTheme(t.id)}
                aria-label={`切换至${THEME_SHORT_LABELS[t.id] ?? t.name}主题`}
                aria-pressed={active}
                title={t.name}
                className={`h-5 w-5 shrink-0 rounded-full border-2 transition-transform sm:h-6 sm:w-6 ${
                  active
                    ? 'scale-110 border-[var(--wms-accent)]'
                    : 'border-[var(--wms-border)]'
                }`}
                style={{
                  background: isTracing
                    ? 'conic-gradient(#cbd5e1 90deg, #ffffff 90deg 180deg, #cbd5e1 180deg 270deg, #ffffff 270deg)'
                    : `linear-gradient(135deg, ${t.ocean.mid} 50%, ${t.land.base} 50%)`,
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

        {/* IndexedDB Save Failure High-Contrast Alert & Immediate Backup CTA */}
        {saveState === 'error' && (
          <button
            type="button"
            role="alert"
            onClick={() => openImportExport('project')}
            aria-label="本地自动保存失败，立即导出本地备份"
            title={saveErrorTooltip}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-[var(--wms-danger)] px-2.5 text-[12px] font-semibold text-white shadow-xs transition-opacity hover:opacity-90"
          >
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span className="whitespace-nowrap">保存失败 · 立即备份</span>
          </button>
        )}

        {/* Import / Export */}
        <button
          type="button"
          onClick={() => openImportExport('project')}
          aria-label="导入与导出地图"
          title={
            saveState === 'error'
              ? '自动保存失败！请立即导出工程备份'
              : saveState === 'saving'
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
