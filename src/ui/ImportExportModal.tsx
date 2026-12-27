/**
 * World Map Studio — Multi-Format Import / Export & Cross-Web Embed Modal (`ImportExportModal.tsx`)
 *
 * Tabs:
 * - 工程文件 (.worldmap.json / .wms.json lossless export, WorldLoom BaseMapDocument export,
 *   validated bidirectional import + drag-and-drop, IndexedDB local drafts)
 * - 高清图片 (PNG 1x–4x, full/viewport, theme/transparent, decorations & overlays)
 * - 矢量图 (10-layer true-vector SVG)
 * - 地理数据 (RFC 7946 GeoJSON export-only with projection preset & layers)
 * - 跨网页嵌入 (URL builder, iframe snippet copy, offline ESM runtime & WorldLoom bridge demo)
 */

import { useEffect, useMemo, useState, type DragEvent } from 'react';
import {
  Archive,
  Code,
  Copy,
  Download,
  ExternalLink,
  Feather,
  FileCode2,
  FileJson,
  FolderOpen,
  Globe,
  Image as ImageIcon,
  Layers,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  downloadBlob,
  downloadTextFile,
  sanitizeDownloadFilename,
} from '../adapters';
import { buildLaunchUrl } from '../integration';
import { exportToPng, exportToSvg } from '../renderer';
import {
  exportToGeoJSON,
  type EmbedControlsMode,
  type ExportGeoJsonOptions,
  type ExportSvgOptions,
  type GeoProjectionPreset,
  type MapDocumentV1,
  type RenderScene,
} from '../schema';
import type { ImportExportTab, UseMapStudioReturn } from '../state';
import { ConfirmDialog } from './ConfirmDialog';
import { MAP_SCALE_LABELS, formatBytesZh } from './labelsZh';

interface ImportExportModalProps {
  studio: UseMapStudioReturn;
}

const MODAL_TABS: Array<{
  id: ImportExportTab;
  label: string;
  icon: typeof FileJson;
}> = [
  { id: 'project', label: '工程文件', icon: FileJson },
  { id: 'png', label: '高清 PNG', icon: ImageIcon },
  { id: 'svg', label: '矢量 SVG', icon: FileCode2 },
  { id: 'geojson', label: 'GeoJSON', icon: Globe },
  { id: 'embed', label: '跨网页嵌入', icon: Code },
];

export function ImportExportModal({ studio }: ImportExportModalProps) {
  const {
    document: doc,
    scene,
    theme,
    viewport,
    allOverlays,
    activeBackdrop,
    backdropOverviewImage,
    backdropLiveImage,
    resolveBackdropTileImage,
    peekBackdropTileImage,
    zLayers,
    activeZLayer,
    onionSkin,
    materializedNodes,
    activeNodeId,
    isReadOnly,
    importExportOpen,
    importExportTab,
    openImportExport,
    closeImportExport,
    openAiExtract,
    savedDrafts,
    loadSavedDraft,
    deleteSavedDraft,
    exportZipArchive,
    exportLightweightSyncBundle,
    exportLightweightWorldLoomBundle,
    estimateAtlasExportSizes,
    importProjectFileViaPicker,
    importProjectFileBlob,
    showToast,
  } = studio;

  // Import state
  const [importError, setImportError] = useState<string | null>(null);
  const [importWarnings, setImportWarnings] = useState<string[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [pendingDeleteDraft, setPendingDeleteDraft] = useState<{
    id: string;
    title: string;
    isCurrent: boolean;
  } | null>(null);

  // Dual-track export state
  const [selectedSyncNodeIds, setSelectedSyncNodeIds] = useState<string[]>(() =>
    materializedNodes.map((n) => n.nodeId),
  );
  const [exportEstimate, setExportEstimate] = useState<{
    zipBytes: number;
    lightweightJsonBytes: number;
    nodeCount: number;
    assetCount: number;
  } | null>(null);
  const [exportingZip, setExportingZip] = useState(false);
  const [exportingLight, setExportingLight] = useState(false);
  const [exportingWorldLoom, setExportingWorldLoom] = useState(false);

  useEffect(() => {
    if (!importExportOpen) return;
    setSelectedSyncNodeIds((prev) => {
      const validIds = new Set(materializedNodes.map((n) => n.nodeId));
      const kept = prev.filter((id) => validIds.has(id));
      if (kept.length > 0) return kept;
      return materializedNodes.map((n) => n.nodeId);
    });
  }, [importExportOpen, materializedNodes]);

  useEffect(() => {
    if (!importExportOpen || importExportTab !== 'project') return;
    let cancelled = false;
    void estimateAtlasExportSizes(selectedSyncNodeIds).then((res) => {
      if (!cancelled) setExportEstimate(res);
    });
    return () => {
      cancelled = true;
    };
  }, [estimateAtlasExportSizes, importExportOpen, importExportTab, selectedSyncNodeIds]);

  // PNG export options
  const [pngScale, setPngScale] = useState<1 | 2 | 3 | 4>(2);
  const [pngArea, setPngArea] = useState<'full' | 'viewport'>('full');
  const [pngBg, setPngBg] = useState<'theme' | 'transparent'>('theme');
  const [pngTitle, setPngTitle] = useState(true);
  const [pngLegend, setPngLegend] = useState(false);
  const [pngCompass, setPngCompass] = useState(true);
  const [pngScaleBar, setPngScaleBar] = useState(true);
  const [pngFrame, setPngFrame] = useState(true);
  const [pngIncludeOverlays, setPngIncludeOverlays] = useState(false);
  const [exportingPng, setExportingPng] = useState(false);

  // SVG export options
  const [svgBg, setSvgBg] = useState<'theme' | 'transparent'>('theme');
  const [svgTitle, setSvgTitle] = useState(false);
  const [svgLegend, setSvgLegend] = useState(false);
  const [svgCompass, setSvgCompass] = useState(true);
  const [svgScaleBar, setSvgScaleBar] = useState(true);
  const [svgFrame, setSvgFrame] = useState(true);
  const [svgIncludeOverlays, setSvgIncludeOverlays] = useState(false);

  // GeoJSON export options
  const [geoPreset, setGeoPreset] =
    useState<Exclude<GeoProjectionPreset, 'custom'>>('mercator-friendly');
  const [geoLayers, setGeoLayers] = useState<
    Record<'realms' | 'regions' | 'routes' | 'settlements' | 'annotations' | 'terrain', boolean>
  >({
    realms: true,
    regions: true,
    routes: true,
    settlements: true,
    annotations: true,
    terrain: true,
  });
  const [geoIncludeExt, setGeoIncludeExt] = useState(true);

  // Embed options
  const [embedControls, setEmbedControls] = useState<EmbedControlsMode>('minimal');
  const [embedParentOrigin, setEmbedParentOrigin] = useState('');

  const embedUrl = useMemo(() => {
    const origin =
      typeof window !== 'undefined' && window.location.origin !== 'null'
        ? `${window.location.origin}${window.location.pathname}`
        : './';
    return buildLaunchUrl(origin, {
      mode: 'embed',
      seed: doc.generator.seed,
      theme: doc.view.themeId,
      controls: embedControls,
      parentOrigin: embedParentOrigin.trim() || undefined,
    });
  }, [doc.generator.seed, doc.view.themeId, embedControls, embedParentOrigin]);

  const iframeSnippet = useMemo(
    () =>
      `<iframe\n  src="${embedUrl}"\n  title="${doc.meta.title}"\n  style="width:100%;height:560px;border:0;border-radius:12px;"\n  loading="lazy"\n></iframe>`,
    [doc.meta.title, embedUrl],
  );

  const esmRuntimeSnippet = useMemo(
    () =>
      `<link rel="stylesheet" href="./dist/world-map-runtime.css" />\n<div id="world-map-host" style="width:100%;height:540px;"></div>\n<script type="module">\n  import { mountWorldMap } from './dist/world-map-runtime.mjs';\n  const map = mountWorldMap(document.getElementById('world-map-host'), {\n    theme: '${theme.isDark ? 'dark' : 'light'}',\n    baseMaps: [baseMapDocument],\n    initialSnapshot: snapshotAtTick,\n    callbacks: {\n      onTimeCursorChange: (tick) => console.log('当前时间刻度', tick),\n    },\n  });\n</script>`,
    [theme.isDark],
  );

  if (!importExportOpen) {
    return null;
  }

  const handlePickerImport = async () => {
    setImportError(null);
    setImportWarnings([]);
    const res = await importProjectFileViaPicker();
    if (res.ok) {
      setImportWarnings(res.warnings ?? []);
      if (!res.warnings?.length) {
        closeImportExport();
      }
    } else if (res.error) {
      setImportError(res.error);
    }
  };

  const handleDropImport = async (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragOver(false);
    const file = e.dataTransfer.files?.[0];
    if (!file) return;
    setImportError(null);
    setImportWarnings([]);
    const res = await importProjectFileBlob(file);
    if (res.ok) {
      setImportWarnings(res.warnings ?? []);
      if (!res.warnings?.length) {
        closeImportExport();
      }
    } else if (res.error) {
      setImportError(res.error);
    }
  };

  const handleExportPng = async () => {
    setExportingPng(true);
    try {
      const pngBackdropSource = activeBackdrop
        ? {
            config: activeBackdrop,
            overviewImage: backdropOverviewImage,
            liveSourceImage: backdropLiveImage,
            liveSourceWidth: activeBackdrop.width,
            liveSourceHeight: activeBackdrop.height,
            resolveTileImage: resolveBackdropTileImage,
            peekTileImage: peekBackdropTileImage,
          }
        : null;
      const pngOnionSkin = onionSkin.enabled
        ? {
            enabled: true,
            opacity: onionSkin.opacity,
            targetZLayerId: onionSkin.targetZLayerId,
            targetZLayerKind:
              (onionSkin.targetZLayerId
                ? zLayers.find((l) => l.id === onionSkin.targetZLayerId)?.kind
                : undefined) ?? 'surface',
            referenceLayer: onionSkin.targetZLayerId
              ? zLayers.find((l) => l.id === onionSkin.targetZLayerId) ?? null
              : null,
          }
        : null;

      const result = await exportToPng(
        scene,
        doc,
        theme,
        {
          scale: pngScale,
          area: pngArea,
          viewport,
          background: pngBg,
          includeOverlays: pngIncludeOverlays,
          decorations: {
            title: pngTitle,
            legend: pngLegend,
            compass: pngCompass,
            scaleBar: pngScaleBar,
            frame: pngFrame,
          },
        },
        allOverlays,
        {
          backdropSource: pngBackdropSource,
          activeZLayerKind: activeZLayer.kind,
          activeZLayer,
          onionSkin: pngOnionSkin,
        },
      );
      const baseTitle = doc.meta.title.trim() || 'world-map';
      const filename = sanitizeDownloadFilename(
        `${baseTitle}-${pngScale}x`,
        '.png',
      );
      downloadBlob(result.blob, filename);
      showToast(
        `已导出高清 PNG（${result.width} × ${result.height}）`,
        'success',
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'PNG 导出失败', 'error');
    } finally {
      setExportingPng(false);
    }
  };

  const handleExportSvg = () => {
    try {
      const isNonSurface = activeZLayer.kind !== 'surface';
      const svgDoc: MapDocumentV1 = isNonSurface
        ? {
            ...doc,
            view: {
              ...doc.view,
              activeZLayerId: activeZLayer.id,
            },
          }
        : doc;
      const svgScene: RenderScene = isNonSurface
        ? {
            ...scene,
            activeZLayerId: activeZLayer.id,
          }
        : scene;

      const svgOptions: ExportSvgOptions = {
        background: svgBg,
        precision: 2,
        includeOverlays: svgIncludeOverlays,
        decorations: {
          title: svgTitle,
          legend: svgLegend,
          compass: svgCompass,
          scaleBar: svgScaleBar,
          frame: svgFrame,
        },
      };

      const svg = exportToSvg(
        svgScene,
        svgDoc,
        theme,
        svgOptions,
        allOverlays,
      );
      const baseTitle = doc.meta.title.trim() || 'world-map';
      const stem = isNonSurface ? `${baseTitle}-${activeZLayer.label}` : baseTitle;
      const filename = sanitizeDownloadFilename(stem, '.svg');
      downloadTextFile(svg, filename, 'image/svg+xml;charset=utf-8');
      const layerDisplay = activeZLayer.label.endsWith('层')
        ? activeZLayer.label
        : `${activeZLayer.label}层`;
      showToast(
        isNonSurface
          ? `已导出「${layerDisplay}」真矢量 SVG`
          : '已导出 10 层真矢量 SVG',
        'success',
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'SVG 导出失败', 'error');
    }
  };

  const handleExportGeoJson = () => {
    try {
      const enabledLayers = (
        Object.keys(geoLayers) as Array<keyof typeof geoLayers>
      ).filter((k) => geoLayers[k]);

      const opts: ExportGeoJsonOptions = {
        preset: geoPreset,
        layers: enabledLayers,
        includeExtensions: geoIncludeExt,
        landmassPolygons: geoLayers.terrain
          ? scene.landmasses.map((lm) => [lm.points])
          : undefined,
      };
      const fc = exportToGeoJSON(doc, opts);
      const filename = sanitizeDownloadFilename(
        doc.meta.title.trim() || 'world-map',
        '.geojson',
      );
      downloadTextFile(
        JSON.stringify(fc, null, 2),
        filename,
        'application/geo+json;charset=utf-8',
      );
      showToast(
        `已导出 RFC 7946 GeoJSON（共 ${fc.features.length} 个要素）`,
        'success',
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'GeoJSON 导出失败', 'error');
    }
  };

  const copyText = (text: string, label: string) => {
    const legacyExecCopy = (): boolean => {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.top = '-9999px';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return ok;
      } catch {
        return false;
      }
    };

    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).then(
        () => showToast(`已复制${label}`, 'success'),
        () => {
          if (legacyExecCopy()) {
            showToast(`已复制${label}`, 'success');
          } else {
            showToast(`当前环境不支持剪贴板写入，请手动选中复制${label}`, 'warning');
          }
        },
      );
    } else if (legacyExecCopy()) {
      showToast(`已复制${label}`, 'success');
    } else {
      showToast(`当前环境不支持剪贴板写入，请手动选中复制${label}`, 'warning');
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="导入导出与跨网页嵌入"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-2 backdrop-blur-xs sm:p-4 md:p-6"
      onClick={closeImportExport}
    >
      <div
        className="wms-glass-elevated flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl text-[13px] text-[var(--wms-text)]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-2 border-b border-[var(--wms-border)] px-3.5 py-3 sm:px-5 sm:py-3.5">
          <h2 className="m-0 truncate text-[15px] font-semibold sm:text-[16px]">
            导入、导出与跨网页嵌入
          </h2>
          <button
            type="button"
            onClick={closeImportExport}
            aria-label="关闭窗口 (Esc)"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Tab Strip */}
        <div className="wms-scroll flex gap-1 overflow-x-auto border-b border-[var(--wms-border)] px-2.5 py-2 sm:px-4">
          {MODAL_TABS.map((tab) => {
            const Icon = tab.icon;
            const active = importExportTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => openImportExport(tab.id)}
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-xl px-2.5 py-2 text-[13px] font-medium transition-colors sm:px-3 ${
                  active
                    ? 'bg-[var(--wms-accent)] text-[var(--wms-accent-text)]'
                    : 'text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]'
                }`}
              >
                <Icon className="h-4 w-4" />
                {tab.label}
              </button>
            );
          })}
        </div>

        {/* Body */}
        <div className="wms-scroll flex-1 overflow-y-auto overflow-x-hidden p-3.5 sm:p-5">
          {/* Tab 1: Dual-Track Project Export (.worldmap.zip vs Lightweight Sync / WorldLoom) & Unified Import */}
          {importExportTab === 'project' && (
            <div className="flex flex-col gap-4 sm:gap-5">
              {/* Dual-Track Export Cards */}
              <div className="grid gap-3 sm:grid-cols-2">
                {/* Track 1: High-Fidelity ZIP Archive (.worldmap.zip) */}
                <div className="flex min-w-0 flex-col justify-between gap-3 rounded-xl border border-[var(--wms-border-strong)] bg-[var(--wms-surface)] p-3.5 sm:p-4">
                  <div className="flex flex-col gap-1.5">
                    <div className="flex items-start justify-between gap-2">
                      <h3 className="m-0 inline-flex items-center gap-1.5 text-[14px] font-semibold">
                        <Archive className="h-4 w-4 shrink-0 text-[var(--wms-accent)]" />
                        自用存档
                      </h3>
                      <span className="shrink-0 rounded-full bg-[var(--wms-accent-soft)] px-2 py-0.5 font-mono text-[11px] font-medium text-[var(--wms-accent)]">
                        {materializedNodes.length} 张地图
                      </span>
                    </div>
                    <p className="m-0 text-[12.5px] leading-relaxed text-[var(--wms-text-muted)]">
                      保留地图、底图、章节和撤销记录。重开后可以撤销和重做，也能找回历史中已删除的内容。
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={exportingZip}
                    aria-label="下载完整高保真工程包 .worldmap.zip"
                    onClick={() => {
                      setExportingZip(true);
                      void exportZipArchive().finally(() => setExportingZip(false));
                    }}
                    className="inline-flex min-h-[40px] w-full items-center justify-center gap-2 rounded-xl bg-[var(--wms-accent)] px-3.5 py-2 text-[13px] font-medium text-[var(--wms-accent-text)] transition-opacity hover:opacity-90 disabled:opacity-50"
                  >
                    <Download className="h-4 w-4 shrink-0" />
                    {exportingZip ? '正在打包…' : '保存完整工程 .worldmap.zip'}
                  </button>
                  <div className="border-t border-[var(--wms-border-strong)] pt-3">
                    <h3 className="m-0 text-[14px] font-semibold">分享副本</h3>
                    <p className="my-1.5 text-[12.5px] leading-relaxed text-[var(--wms-text-muted)]">
                      清除撤销和重做、旧章节、日志、删除记录、未使用的图片和未知扩展。保留现有图层（含隐藏层）、文字、作者信息和在用底图。原工程不变。
                    </p>
                    <button type="button" disabled={exportingZip}
                      onClick={() => {
                        setExportingZip(true);
                        void exportZipArchive('share').finally(() => setExportingZip(false));
                      }}
                      className="mt-1 inline-flex min-h-[40px] w-full items-center justify-center gap-2 rounded-xl border border-[var(--wms-accent)] px-3 py-2 text-[13px] font-semibold text-[var(--wms-accent)] disabled:opacity-50">
                      <Download className="h-4 w-4 shrink-0" />
                      下载无历史分享副本
                    </button>
                  </div>
                </div>

                {/* Track 2: Lightweight Sync Bundle & WorldLoom BaseMapDocument[] */}
                <div className="wm-bridge-callout flex min-w-0 flex-col justify-between gap-3 p-3.5 sm:p-4">
                  <div className="flex flex-col gap-1.5">
                    <div className="flex items-start justify-between gap-2">
                      <h3 className="m-0 inline-flex items-center gap-1.5 text-[14px] font-semibold text-[var(--wm-text)]">
                        <Feather className="h-4 w-4 shrink-0 text-[var(--wm-accent)]" />
                        轻量同步包 / WorldLoom
                      </h3>
                      <span className="shrink-0 rounded-full bg-[var(--wm-surface-elevated)] px-2 py-0.5 font-mono text-[11px] font-medium text-[var(--wm-accent)]">
                        {exportEstimate
                          ? `约 ${formatBytesZh(exportEstimate.lightweightJsonBytes)}`
                          : '估算中...'}
                      </span>
                    </div>
                    <p className="m-0 text-[12.5px] leading-relaxed text-[var(--wm-text-muted)]">
                      用于同步数据，底图压缩至 2048px 以内。可能含有旧章节和已删内容，对外分享请用「下载无历史分享副本」。
                    </p>

                    {/* Multi-node selector when child maps have been materialized */}
                    {materializedNodes.length > 1 && (
                      <div className="mt-1 flex flex-col gap-1 rounded-xl border border-[var(--wm-border)] bg-[var(--wm-surface-elevated)]/85 p-2">
                        <div className="flex items-center justify-between text-[11px] font-medium text-[var(--wm-text-muted)]">
                          <span>勾选同步的地图节点（{selectedSyncNodeIds.length}/{materializedNodes.length}）</span>
                          <button
                            type="button"
                            aria-label="全选或重置同步节点"
                            onClick={() =>
                              setSelectedSyncNodeIds(
                                selectedSyncNodeIds.length === materializedNodes.length
                                  ? [activeNodeId]
                                  : materializedNodes.map((n) => n.nodeId),
                              )
                            }
                            className="text-[var(--wm-accent)] hover:underline"
                          >
                            {selectedSyncNodeIds.length === materializedNodes.length
                              ? '仅当前'
                              : '全选'}
                          </button>
                        </div>
                        <div className="wms-scroll flex max-h-[88px] flex-col gap-1 overflow-y-auto pr-0.5">
                          {materializedNodes.map((node) => {
                            const checked = selectedSyncNodeIds.includes(node.nodeId);
                            return (
                              <label
                                key={node.nodeId}
                                className="flex cursor-pointer items-center justify-between gap-2 rounded-lg px-1.5 py-0.5 text-[12px] hover:bg-[var(--wm-surface-hover)]"
                              >
                                <span className="inline-flex min-w-0 items-center gap-1.5">
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={(e) => {
                                      if (e.target.checked) {
                                        setSelectedSyncNodeIds((prev) =>
                                          prev.includes(node.nodeId)
                                            ? prev
                                            : [...prev, node.nodeId],
                                        );
                                      } else if (selectedSyncNodeIds.length > 1) {
                                        setSelectedSyncNodeIds((prev) =>
                                          prev.filter((id) => id !== node.nodeId),
                                        );
                                      }
                                    }}
                                    className="h-3.5 w-3.5 accent-[var(--wm-accent)]"
                                  />
                                  <span className="truncate font-medium text-[var(--wm-text)]">
                                    {node.title}
                                  </span>
                                </span>
                                <span className="shrink-0 text-[10px] text-[var(--wm-text-muted)]">
                                  {MAP_SCALE_LABELS[node.scaleKind]}
                                </span>
                              </label>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <button
                      type="button"
                      disabled={exportingWorldLoom || selectedSyncNodeIds.length === 0}
                      aria-label="导出 WorldLoom 基准底图包"
                      onClick={() => {
                        setExportingWorldLoom(true);
                        void exportLightweightWorldLoomBundle(selectedSyncNodeIds).finally(
                          () => setExportingWorldLoom(false),
                        );
                      }}
                      className="inline-flex min-h-[38px] w-full items-center justify-center gap-1.5 rounded-xl bg-[var(--wm-accent)] px-3 py-1.5 text-[13px] font-medium text-[var(--wm-accent-text)] transition-opacity hover:opacity-90 disabled:opacity-50"
                    >
                      <Layers className="h-3.5 w-3.5 shrink-0" />
                      {exportingWorldLoom
                        ? '正在生成基准底图...'
                        : materializedNodes.length > 1
                          ? `导出 WorldLoom 基准底图（${selectedSyncNodeIds.length} 张）`
                          : '导出 WorldLoom 基准底图'}
                    </button>
                    <button
                      type="button"
                      disabled={exportingLight || selectedSyncNodeIds.length === 0}
                      aria-label="导出轻量同步包 .worldmap.json"
                      onClick={() => {
                        setExportingLight(true);
                        void exportLightweightSyncBundle(selectedSyncNodeIds).finally(
                          () => setExportingLight(false),
                        );
                      }}
                      className="inline-flex min-h-[36px] w-full items-center justify-center gap-1.5 rounded-xl border border-[var(--wm-border-strong)] bg-[var(--wm-surface-elevated)] px-3 py-1.5 text-[12px] font-medium text-[var(--wm-text)] transition-colors hover:bg-[var(--wm-surface-hover)] disabled:opacity-50"
                    >
                      <Download className="h-3.5 w-3.5 shrink-0" />
                      {exportingLight
                        ? '正在压缩生成轻量包...'
                        : '下载轻量同步包 (.worldmap.json)'}
                    </button>
                  </div>
                </div>
              </div>

              {/* AI Visual Map Extraction Quick Entry */}
              {!isReadOnly && (
                <div className="flex flex-col justify-between gap-3 rounded-xl border border-[var(--wms-accent)]/40 bg-[var(--wms-accent-soft)]/50 p-3.5 sm:flex-row sm:items-center sm:p-4">
                  <div className="min-w-0 flex-1">
                    <h3 className="m-0 inline-flex items-center gap-1.5 text-[14px] font-semibold text-[var(--wms-accent)]">
                      <Sparkles className="h-4 w-4 shrink-0" />
                      AI 智能识图提取（免配 Key）
                    </h3>
                    <p className="mt-1 mb-0 text-[12.5px] leading-relaxed text-[var(--wms-text-muted)]">
                      将超清地图按原图 1:1 无损分块并加印全局坐标尺，粘贴 Gemini / GPT / Claude 返回结果即可一键生成势力、城镇与路线。
                    </p>
                  </div>
                  <button
                    type="button"
                    aria-label="打开 AI 智能识图提取向导"
                    onClick={() => {
                      closeImportExport();
                      openAiExtract();
                    }}
                    className="inline-flex min-h-[38px] shrink-0 items-center justify-center gap-1.5 rounded-xl bg-[var(--wms-accent)] px-3.5 py-2 text-[13px] font-medium text-[var(--wms-accent-text)] hover:opacity-90"
                  >
                    <Sparkles className="h-4 w-4 shrink-0" />
                    打开 AI 识图向导
                  </button>
                </div>
              )}

              {/* Unified Smart Import Zone */}
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => void handleDropImport(e)}
                className={`flex flex-col justify-between gap-3 rounded-xl border-2 border-dashed p-3.5 transition-colors sm:flex-row sm:items-center sm:p-4 ${
                  dragOver
                    ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)]'
                    : 'border-[var(--wms-border)] bg-[var(--wms-surface)]'
                }`}
              >
                <div className="min-w-0 flex-1">
                  <h3 className="m-0 text-[14px] font-semibold">导入工程包或基准底图</h3>
                  <p className="mt-1 mb-0 text-[12.5px] leading-relaxed text-[var(--wms-text-muted)]">
                    支持拖放或选择 <code>.worldmap.zip</code>、<code>.worldmap.json</code>、<code>.wms.json</code> 与 WorldLoom <code>BaseMapDocument</code>，自动识别格式、还原无损原图资产并做安全校验。
                  </p>
                </div>
                <button
                  type="button"
                  aria-label="选择本地地图工程文件导入"
                  onClick={() => void handlePickerImport()}
                  className="inline-flex min-h-[40px] shrink-0 items-center justify-center gap-2 rounded-xl border border-[var(--wms-border-strong)] bg-[var(--wms-surface-elevated)] px-4 py-2 text-[13px] font-medium hover:bg-[var(--wms-surface-hover)]"
                >
                  <Upload className="h-4 w-4 shrink-0" />
                  选择本地文件
                </button>
              </div>

              {importError && (
                <div
                  role="alert"
                  className="rounded-xl border border-[var(--wms-danger)]/40 bg-[var(--wms-danger-soft)] p-3 text-[13px] text-[var(--wms-danger)]"
                >
                  <div className="font-semibold">导入未通过校验（当前地图未受影响）</div>
                  <div className="mt-1">{importError}</div>
                </div>
              )}

              {importWarnings.length > 0 && (
                <div className="rounded-xl border border-[var(--wms-border-strong)] bg-[var(--wms-accent-soft)] p-3 text-[13px]">
                  <div className="font-semibold text-[var(--wms-accent)]">
                    兼容提示（已成功导入）
                  </div>
                  <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[var(--wms-text)]">
                    {importWarnings.map((w, idx) => (
                      <li key={idx}>{w}</li>
                    ))}
                  </ul>
                </div>
              )}

              {/* IndexedDB Local Browser Drafts */}
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <h3 className="m-0 inline-flex items-center gap-1.5 text-[14px] font-semibold">
                    <FolderOpen className="h-4 w-4 text-[var(--wms-accent)]" />
                    浏览器本地自动保存草稿
                  </h3>
                  <span className="text-[13px] text-[var(--wms-text-muted)]">
                    共 {savedDrafts.length} 份
                  </span>
                </div>
                {savedDrafts.length === 0 ? (
                  <p className="rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] px-3.5 py-3 text-[13px] text-[var(--wms-text-muted)]">
                    暂无历史草稿。在编辑模式下每次修改都会自动保存在本地浏览器中。
                  </p>
                ) : (
                  <div className="flex flex-col gap-1.5">
                    {savedDrafts.map((item) => {
                      const isCurrent = item.id === doc.meta.id;
                      return (
                        <div
                          key={item.id}
                          className="flex items-center justify-between gap-2 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] px-3.5 py-2.5"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <span className="truncate font-medium">{item.title}</span>
                              {isCurrent && (
                                <span className="rounded-full bg-[var(--wms-accent-soft)] px-2 py-0.5 text-[13px] text-[var(--wms-accent)]">
                                  当前
                                </span>
                              )}
                            </div>
                            <div className="text-[13px] text-[var(--wms-text-muted)]">
                              种子：{item.seed ?? '-'} · 更新于{' '}
                              {new Date(item.updatedAt).toLocaleString('zh-CN')}
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            {!isCurrent && (
                              <button
                                type="button"
                                onClick={() => void loadSavedDraft(item.id)}
                                className="rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5 text-[13px] hover:bg-[var(--wms-surface-hover)]"
                              >
                                打开
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() =>
                                setPendingDeleteDraft({
                                  id: item.id,
                                  title: item.title,
                                  isCurrent,
                                })
                              }
                              aria-label={`删除草稿 ${item.title}`}
                              className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--wms-danger)] hover:bg-[var(--wms-danger-soft)]"
                            >
                              <Trash2 className="h-4 w-4" />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Tab 2: High-Resolution PNG */}
          {importExportTab === 'png' && (
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-1.5">
                <span className="font-medium text-[var(--wms-text-muted)]">输出倍率</span>
                <div className="grid grid-cols-4 gap-2">
                  {([1, 2, 3, 4] as const).map((s) => (
                    <button
                      key={s}
                      type="button"
                      onClick={() => setPngScale(s)}
                      className={`rounded-xl border py-2 text-center font-mono text-[13px] transition-colors ${
                        pngScale === s
                          ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)] font-semibold text-[var(--wms-accent)]'
                          : 'border-[var(--wms-border)] bg-[var(--wms-surface)] hover:bg-[var(--wms-surface-hover)]'
                      }`}
                    >
                      {s}x
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <span className="font-medium text-[var(--wms-text-muted)]">裁切范围</span>
                  <div className="grid grid-cols-2 gap-1.5">
                    {(
                      [
                        { id: 'full', label: '完整全图' },
                        { id: 'viewport', label: '当前视野' },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setPngArea(opt.id)}
                        className={`rounded-xl border py-2 text-[13px] ${
                          pngArea === opt.id
                            ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)] font-semibold text-[var(--wms-accent)]'
                            : 'border-[var(--wms-border)] bg-[var(--wms-surface)]'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex flex-col gap-1.5">
                  <span className="font-medium text-[var(--wms-text-muted)]">背景模式</span>
                  <div className="grid grid-cols-2 gap-1.5">
                    {(
                      [
                        { id: 'theme', label: '跟随主题' },
                        { id: 'transparent', label: '透明背景' },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setPngBg(opt.id)}
                        className={`rounded-xl border py-2 text-[13px] ${
                          pngBg === opt.id
                            ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)] font-semibold text-[var(--wms-accent)]'
                            : 'border-[var(--wms-border)] bg-[var(--wms-surface)]'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="flex flex-col gap-2">
                <span className="font-medium text-[var(--wms-text-muted)]">装饰与内容开关</span>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                  <CheckboxPill label="地图标题框" checked={pngTitle} onChange={setPngTitle} />
                  <CheckboxPill label="政区图例" checked={pngLegend} onChange={setPngLegend} />
                  <CheckboxPill label="指北针" checked={pngCompass} onChange={setPngCompass} />
                  <CheckboxPill label="比例尺" checked={pngScaleBar} onChange={setPngScaleBar} />
                  <CheckboxPill label="地图装饰框" checked={pngFrame} onChange={setPngFrame} />
                  <CheckboxPill
                    label="临时动态棋子"
                    checked={pngIncludeOverlays}
                    onChange={setPngIncludeOverlays}
                  />
                </div>
              </div>

              <button
                type="button"
                disabled={exportingPng}
                onClick={() => void handleExportPng()}
                className="inline-flex min-h-[42px] items-center justify-center gap-2 rounded-xl bg-[var(--wms-accent)] px-4 py-2.5 text-[14px] font-medium text-[var(--wms-accent-text)] hover:opacity-90 disabled:opacity-50"
              >
                <Download className="h-4 w-4" />
                {exportingPng ? '正在离屏渲染高清图片...' : `导出 ${pngScale}x 高清 PNG`}
              </button>
            </div>
          )}

          {/* Tab 3: True-Vector 10-Layer SVG */}
          {importExportTab === 'svg' && (
            <div className="flex flex-col gap-4">
              <p className="m-0 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] p-3.5 text-[13px] leading-relaxed text-[var(--wms-text-muted)]">
                导出 10 组语义分层（底图、生态、山林地形、水系、政区、铁路道路、城镇、标注、装饰、地名文字）的纯矢量 SVG，可直接拖入 Illustrator、Figma 或 Inkscape 二次精修排版。
              </p>

              <div className="flex flex-col gap-1.5">
                <span className="font-medium text-[var(--wms-text-muted)]">背景模式</span>
                <div className="grid grid-cols-2 gap-2">
                  {(
                    [
                      { id: 'theme', label: '跟随主题底色' },
                      { id: 'transparent', label: '透明背景' },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setSvgBg(opt.id)}
                      className={`rounded-xl border py-2 text-[13px] ${
                        svgBg === opt.id
                          ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)] font-semibold text-[var(--wms-accent)]'
                          : 'border-[var(--wms-border)] bg-[var(--wms-surface)]'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                <CheckboxPill label="地图标题框" checked={svgTitle} onChange={setSvgTitle} />
                <CheckboxPill label="政区图例" checked={svgLegend} onChange={setSvgLegend} />
                <CheckboxPill label="指北针" checked={svgCompass} onChange={setSvgCompass} />
                <CheckboxPill label="比例尺" checked={svgScaleBar} onChange={setSvgScaleBar} />
                <CheckboxPill label="地图装饰框" checked={svgFrame} onChange={setSvgFrame} />
                <CheckboxPill
                  label="临时动态棋子"
                  checked={svgIncludeOverlays}
                  onChange={setSvgIncludeOverlays}
                />
              </div>

              <button
                type="button"
                onClick={handleExportSvg}
                className="inline-flex min-h-[42px] items-center justify-center gap-2 rounded-xl bg-[var(--wms-accent)] px-4 py-2.5 text-[14px] font-medium text-[var(--wms-accent-text)] hover:opacity-90"
              >
                <Download className="h-4 w-4" />
                导出 10 层真矢量 SVG
              </button>
            </div>
          )}

          {/* Tab 4: RFC 7946 GeoJSON */}
          {importExportTab === 'geojson' && (
            <div className="flex flex-col gap-4">
              <p className="m-0 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] p-3.5 text-[13px] leading-relaxed text-[var(--wms-text-muted)]">
                遵循 RFC 7946 标准导出（含合法环闭合与右手定则），适合接入 MapLibre、Leaflet、QGIS 等地理与游戏引擎。如需再次编辑请保留 <code>.worldmap.json</code> 工程文件。
              </p>

              <div className="flex flex-col gap-1.5">
                <span className="font-medium text-[var(--wms-text-muted)]">经纬度投影范围</span>
                <div className="grid gap-2 sm:grid-cols-2">
                  <button
                    type="button"
                    onClick={() => setGeoPreset('mercator-friendly')}
                    className={`rounded-xl border px-3 py-2 text-left text-[13px] ${
                      geoPreset === 'mercator-friendly'
                        ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)] font-semibold text-[var(--wms-accent)]'
                        : 'border-[var(--wms-border)] bg-[var(--wms-surface)]'
                    }`}
                  >
                    <div>墨卡托友好窗口（推荐）</div>
                    <div className="font-mono text-[13px] opacity-75">
                      [-60, -36, 60, 36]
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => setGeoPreset('full-world')}
                    className={`rounded-xl border px-3 py-2 text-left text-[13px] ${
                      geoPreset === 'full-world'
                        ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)] font-semibold text-[var(--wms-accent)]'
                        : 'border-[var(--wms-border)] bg-[var(--wms-surface)]'
                    }`}
                  >
                    <div>全球范围投影</div>
                    <div className="font-mono text-[13px] opacity-75">
                      [-180, -85, 180, 85]
                    </div>
                  </button>
                </div>
              </div>

              <div className="flex flex-col gap-2">
                <span className="font-medium text-[var(--wms-text-muted)]">导出要素图层</span>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                  <CheckboxPill
                    label="大陆轮廓"
                    checked={geoLayers.terrain}
                    onChange={(v) => setGeoLayers((p) => ({ ...p, terrain: v }))}
                  />
                  <CheckboxPill
                    label="政区疆域"
                    checked={geoLayers.realms}
                    onChange={(v) => setGeoLayers((p) => ({ ...p, realms: v }))}
                  />
                  <CheckboxPill
                    label="地理区域"
                    checked={geoLayers.regions}
                    onChange={(v) => setGeoLayers((p) => ({ ...p, regions: v }))}
                  />
                  <CheckboxPill
                    label="铁路与道路"
                    checked={geoLayers.routes}
                    onChange={(v) => setGeoLayers((p) => ({ ...p, routes: v }))}
                  />
                  <CheckboxPill
                    label="城镇聚落"
                    checked={geoLayers.settlements}
                    onChange={(v) => setGeoLayers((p) => ({ ...p, settlements: v }))}
                  />
                  <CheckboxPill
                    label="自定义标注"
                    checked={geoLayers.annotations}
                    onChange={(v) => setGeoLayers((p) => ({ ...p, annotations: v }))}
                  />
                </div>
                <CheckboxPill
                  label="保留实体 extensions 扩展属性"
                  checked={geoIncludeExt}
                  onChange={setGeoIncludeExt}
                />
              </div>

              <button
                type="button"
                onClick={handleExportGeoJson}
                className="inline-flex min-h-[42px] items-center justify-center gap-2 rounded-xl bg-[var(--wms-accent)] px-4 py-2.5 text-[14px] font-medium text-[var(--wms-accent-text)] hover:opacity-90"
              >
                <Download className="h-4 w-4" />
                导出 GeoJSON 文件
              </button>
            </div>
          )}

          {/* Tab 5: Cross-Web Embed, Offline ESM Runtime & Living Map Demos */}
          {importExportTab === 'embed' && (
            <div className="flex flex-col gap-4">
              {/* WorldLoom / SillyTavern Bidirectional Bridge & Offline ESM Runtime */}
              <div className="wm-bridge-callout flex flex-col gap-3 p-3.5">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="font-semibold text-[var(--wm-text)]">
                      WorldLoom / SillyTavern 双向对接与独立离线 ESM 运行时
                    </div>
                    <p className="mt-1 mb-0 text-[13px] leading-relaxed text-[var(--wm-text-muted)]">
                      零 React 依赖的独立离线模块 <code>dist/world-map-runtime.mjs</code>（搭配 <code>dist/world-map-runtime.css</code>），通过 <code>mountWorldMap()</code> 直接挂载 60 FPS 四层时序地图，原生支持盲玩防剧透、多世界切换与 0 费用本地地理简报。
                    </p>
                  </div>
                  <a
                    href="./examples/worldloom-bridge-demo.html"
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex min-h-[38px] shrink-0 items-center gap-1.5 rounded-xl bg-[var(--wm-accent)] px-3.5 py-2 text-[13px] font-medium text-[var(--wm-accent-text)] no-underline hover:opacity-90"
                  >
                    打开 WorldLoom 演示页
                    <ExternalLink className="h-3.5 w-3.5" />
                  </a>
                </div>

                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-[var(--wm-text-muted)]">
                      离线 ESM 快速挂载代码
                    </span>
                    <button
                      type="button"
                      onClick={() => copyText(esmRuntimeSnippet, '离线 ESM 接入代码')}
                      className="inline-flex shrink-0 items-center gap-1 text-[13px] font-medium text-[var(--wm-accent)] hover:underline"
                    >
                      <Copy className="h-3.5 w-3.5" />
                      复制代码
                    </button>
                  </div>
                  <pre className="wms-scroll m-0 max-w-full overflow-x-auto rounded-xl border border-[var(--wm-border)] bg-[var(--wm-surface-elevated)] p-3 font-mono text-[12px] leading-relaxed text-[var(--wm-text)]">
                    {esmRuntimeSnippet}
                  </pre>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] p-3.5">
                <div className="min-w-0 flex-1">
                  <div className="font-semibold text-[var(--wms-text)]">
                    活地图跨网页 iframe 联动演示页
                  </div>
                  <p className="mt-0.5 mb-0 text-[13px] text-[var(--wms-text-muted)]">
                    体验外部网站通过 <code>world-map-studio/v1</code> 实时修铁路、改疆域、沉陆地、派小队与双向点击联动。
                  </p>
                </div>
                <a
                  href="./examples/embed-host-demo.html"
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex min-h-[38px] shrink-0 items-center gap-1.5 rounded-xl border border-[var(--wms-border-strong)] bg-[var(--wms-surface-elevated)] px-3.5 py-2 text-[13px] font-medium text-[var(--wms-text)] no-underline hover:bg-[var(--wms-surface-hover)]"
                >
                  打开 iframe 演示页
                  <ExternalLink className="h-3.5 w-3.5" />
                </a>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <span className="font-medium text-[var(--wms-text-muted)]">嵌入控件</span>
                  <div className="grid grid-cols-2 gap-1.5">
                    <button
                      type="button"
                      onClick={() => setEmbedControls('minimal')}
                      className={`rounded-xl border py-2 text-[13px] ${
                        embedControls === 'minimal'
                          ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)] font-semibold text-[var(--wms-accent)]'
                          : 'border-[var(--wms-border)] bg-[var(--wms-surface)]'
                      }`}
                    >
                      极简缩放按钮
                    </button>
                    <button
                      type="button"
                      onClick={() => setEmbedControls('none')}
                      className={`rounded-xl border py-2 text-[13px] ${
                        embedControls === 'none'
                          ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)] font-semibold text-[var(--wms-accent)]'
                          : 'border-[var(--wms-border)] bg-[var(--wms-surface)]'
                      }`}
                    >
                      纯净无按钮
                    </button>
                  </div>
                </div>

                <div className="flex flex-col gap-1.5">
                  <label className="font-medium text-[var(--wms-text-muted)]">
                    宿主站点 Origin（选填）
                  </label>
                  <input
                    type="url"
                    value={embedParentOrigin}
                    onChange={(e) => setEmbedParentOrigin(e.target.value)}
                    placeholder="https://example.org"
                    className="rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-3 py-2 font-mono text-[13px] outline-none focus:border-[var(--wms-accent)]"
                  />
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-[var(--wms-text-muted)]">嵌入地址（仅含种子与主题）</span>
                  <button
                    type="button"
                    onClick={() => copyText(embedUrl, '嵌入链接')}
                    className="inline-flex items-center gap-1 text-[13px] font-medium text-[var(--wms-accent)] hover:underline"
                  >
                    <Copy className="h-3.5 w-3.5" />
                    复制链接
                  </button>
                </div>
                <div className="overflow-x-auto rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] px-3 py-2 font-mono text-[13px] break-all">
                  {embedUrl}
                </div>
                <p className="m-0 rounded-xl border border-[var(--wms-warning)]/40 bg-[var(--wms-warning-soft)] px-3 py-2 text-[12px] leading-relaxed text-[var(--wms-text)]">
                  注意：URL 仅携带世界种子（<code>seed</code>）与主题参数，<strong>不包含本地手动编辑、自定义底图或子地图</strong>。若要在外部站点加载含手改内容的完整作品，请先在「工程文件」导出 <code>.worldmap.json</code> 或 WorldLoom 基准底图，再通过上方离线 ESM 运行时或 <code>map:load</code> 文档加载接口载入。
                </p>
              </div>

              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-[var(--wms-text-muted)]">
                    HTML 嵌入代码
                  </span>
                  <button
                    type="button"
                    onClick={() => copyText(iframeSnippet, 'iframe 代码')}
                    className="inline-flex items-center gap-1 text-[13px] font-medium text-[var(--wms-accent)] hover:underline"
                  >
                    <Copy className="h-3.5 w-3.5" />
                    复制代码
                  </button>
                </div>
                <pre className="m-0 overflow-x-auto rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] p-3 font-mono text-[13px]">
                  {iframeSnippet}
                </pre>
              </div>
            </div>
          )}
        </div>
      </div>

      <ConfirmDialog
        open={pendingDeleteDraft !== null}
        title="确认删除本地草稿？"
        description={
          pendingDeleteDraft?.isCurrent
            ? `「${pendingDeleteDraft.title}」正是当前正在编辑的工程草稿，删除后将从浏览器本地草稿列表中永久移除（建议先下载 .worldmap.zip 备份）。`
            : `确定从浏览器本地草稿列表中永久删除「${pendingDeleteDraft?.title ?? ''}」吗？此操作无法撤销。`
        }
        confirmLabel="确认删除草稿"
        cancelLabel="取消"
        onConfirm={() => {
          const target = pendingDeleteDraft;
          setPendingDeleteDraft(null);
          if (target) {
            void deleteSavedDraft(target.id);
          }
        }}
        onCancel={() => setPendingDeleteDraft(null)}
      />
    </div>
  );
}

function CheckboxPill({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <label className="flex min-h-[38px] cursor-pointer items-center gap-2 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] px-3 py-1.5 text-[13px] transition-colors hover:bg-[var(--wms-surface-hover)]">
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="h-4 w-4 accent-[var(--wms-accent)]"
      />
      <span>{label}</span>
    </label>
  );
}
