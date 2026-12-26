/**
 * World Map Studio — On-Demand Atlas Drill-Down Breadcrumb (`AtlasBreadcrumb.tsx`)
 *
 * Strictly hidden at the top-level world (`atlasBreadcrumb.length <= 1`) so the
 * top-center canvas remains completely clean and uncluttered.
 * When drilled into any child map node, smoothly surfaces a frosted breadcrumb
 * capsule (`← | Root > ... > Parent > Current`) with direct jump to any level,
 * automatic `…` folding when depth > 3, and Backspace return hint.
 */

import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ChevronRight, MoreHorizontal } from 'lucide-react';
import type { MapNodeStub } from '../schema';
import type { UseMapStudioReturn } from '../state';
import { MAP_SCALE_LABELS } from './labelsZh';

interface AtlasBreadcrumbProps {
  studio: UseMapStudioReturn;
}

export function AtlasBreadcrumb({ studio }: AtlasBreadcrumbProps) {
  const {
    atlasBreadcrumb,
    activeNodeId,
    panelsHidden,
    navigateToAtlasNode,
    navigateToParentNode,
  } = studio;

  const [foldedMenuOpen, setFoldedMenuOpen] = useState(false);
  const menuRootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setFoldedMenuOpen(false);
  }, [activeNodeId]);

  useEffect(() => {
    if (!foldedMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (menuRootRef.current && !menuRootRef.current.contains(e.target as Node)) {
        setFoldedMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setFoldedMenuOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [foldedMenuOpen]);

  // Completely hidden on top-level world or when UI chrome is hidden
  if (panelsHidden || atlasBreadcrumb.length <= 1) {
    return null;
  }

  const isFolded = atlasBreadcrumb.length > 3;
  const rootNode = atlasBreadcrumb[0];
  const hiddenMiddleNodes: MapNodeStub[] = isFolded
    ? atlasBreadcrumb.slice(1, atlasBreadcrumb.length - 1)
    : [];
  const currentNode = atlasBreadcrumb[atlasBreadcrumb.length - 1];
  const parentNode = atlasBreadcrumb[atlasBreadcrumb.length - 2];

  return (
    <nav
      ref={menuRootRef}
      aria-label="地图层级导航"
      className="pointer-events-none fixed left-2 top-[54px] z-30 flex max-w-[calc(100vw-182px)] justify-start sm:top-[60px] md:left-1/2 md:top-[62px] md:max-w-[min(560px,calc(100vw-96px))] md:-translate-x-1/2 md:justify-center"
    >
      <div className="wms-glass-elevated pointer-events-auto relative flex max-w-full items-center gap-1 rounded-full px-1.5 py-1 text-[12px] text-[var(--wms-text)] sm:px-2 sm:py-1.5 sm:text-[13px]">
        {/* Back to Parent Button */}
        <button
          type="button"
          onClick={navigateToParentNode}
          aria-label={`返回上一级「${parentNode?.title ?? '大世界'}」(Backspace)`}
          title={`返回上一级「${parentNode?.title ?? '大世界'}」(快捷键 Backspace)`}
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[var(--wms-accent)] transition-colors hover:bg-[var(--wms-accent-soft)]"
        >
          <ArrowLeft className="h-3.5 w-3.5 shrink-0" />
        </button>

        <div className="h-3.5 w-px shrink-0 bg-[var(--wms-border)]" />

        {/* Mobile Compact View (<640px): show parent shortcut + current node */}
        <div className="flex min-w-0 items-center gap-0.5 sm:hidden">
          <button
            type="button"
            onClick={() => navigateToAtlasNode(rootNode.nodeId)}
            aria-label={`直达顶层「${rootNode.title}」`}
            title={rootNode.title}
            className="max-w-[54px] shrink-0 truncate rounded-md px-1 py-0.5 text-[12px] text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]"
          >
            {rootNode.title}
          </button>
          <ChevronRight className="h-3 w-3 shrink-0 text-[var(--wms-text-muted)] opacity-65" />
          <span
            className="truncate px-1 font-semibold text-[var(--wms-text)]"
            title={`${currentNode.title} · ${MAP_SCALE_LABELS[currentNode.scaleKind]}`}
          >
            {currentNode.title}
          </span>
        </div>

        {/* Tablet & Desktop Breadcrumb Trail (>=640px) */}
        <ol className="m-0 hidden min-w-0 list-none items-center gap-0.5 p-0 sm:flex">
          {!isFolded ? (
            atlasBreadcrumb.map((node, idx) => {
              const isCurrent = idx === atlasBreadcrumb.length - 1;
              return (
                <li key={node.nodeId} className="flex min-w-0 items-center gap-0.5">
                  {idx > 0 && (
                    <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--wms-text-muted)] opacity-65" />
                  )}
                  {isCurrent ? (
                    <span
                      aria-current="page"
                      title={`${node.title}（${MAP_SCALE_LABELS[node.scaleKind]}）`}
                      className="max-w-[130px] truncate rounded-md px-1.5 py-0.5 font-semibold text-[var(--wms-text)]"
                    >
                      {node.title}
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => navigateToAtlasNode(node.nodeId)}
                      aria-label={`切换到「${node.title}」`}
                      title={`切换到「${node.title}」`}
                      className="max-w-[110px] truncate rounded-md px-1.5 py-0.5 text-[var(--wms-text-muted)] transition-colors hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]"
                    >
                      {node.title}
                    </button>
                  )}
                </li>
              );
            })
          ) : (
            <>
              {/* Root */}
              <li className="flex min-w-0 items-center">
                <button
                  type="button"
                  onClick={() => navigateToAtlasNode(rootNode.nodeId)}
                  aria-label={`切换到顶层「${rootNode.title}」`}
                  title={`切换到「${rootNode.title}」`}
                  className="max-w-[100px] truncate rounded-md px-1.5 py-0.5 text-[var(--wms-text-muted)] transition-colors hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]"
                >
                  {rootNode.title}
                </button>
              </li>

              {/* Folded Middle Levels (`…`) */}
              <li className="relative flex shrink-0 items-center gap-0.5">
                <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--wms-text-muted)] opacity-65" />
                <button
                  type="button"
                  onClick={() => setFoldedMenuOpen((prev) => !prev)}
                  aria-label="展开折叠的中间层级"
                  aria-expanded={foldedMenuOpen}
                  title="查看并跳转中间层级"
                  className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--wms-text-muted)] transition-colors hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]"
                >
                  <MoreHorizontal className="h-3.5 w-3.5" />
                </button>

                {foldedMenuOpen && (
                  <div className="wms-glass-elevated absolute left-0 top-full mt-2 flex min-w-[176px] max-w-[240px] flex-col gap-0.5 rounded-xl p-1.5 text-[12px]">
                    {hiddenMiddleNodes.map((mid) => (
                      <button
                        key={mid.nodeId}
                        type="button"
                        onClick={() => {
                          setFoldedMenuOpen(false);
                          navigateToAtlasNode(mid.nodeId);
                        }}
                        aria-label={`跳转到「${mid.title}」`}
                        className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)]"
                      >
                        <span className="truncate font-medium">{mid.title}</span>
                        <span className="shrink-0 text-[11px] text-[var(--wms-text-muted)]">
                          {MAP_SCALE_LABELS[mid.scaleKind]}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </li>

              {/* Current Active Leaf */}
              <li className="flex min-w-0 items-center gap-0.5">
                <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--wms-text-muted)] opacity-65" />
                <span
                  aria-current="page"
                  title={`${currentNode.title}（${MAP_SCALE_LABELS[currentNode.scaleKind]}）`}
                  className="max-w-[140px] truncate rounded-md px-1.5 py-0.5 font-semibold text-[var(--wms-text)]"
                >
                  {currentNode.title}
                </span>
              </li>
            </>
          )}
        </ol>
      </div>
    </nav>
  );
}
