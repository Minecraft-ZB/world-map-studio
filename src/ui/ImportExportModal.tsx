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

import { useMemo, useState, type DragEvent } from 'react';
import {
  Code,
  Copy,
  Download,
  ExternalLink,
  FileCode2,
  FileJson,
  FolderOpen,
  Globe,
  Image as ImageIcon,
  Layers,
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
  type GeoProjectionPreset,
} from '../schema';
import type { ImportExportTab, UseMapStudioReturn } from '../state';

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
    importExportOpen,
    importExportTab,
    openImportExport,
    closeImportExport,
    savedDrafts,
    loadSavedDraft,
    deleteSavedDraft,
    exportProjectFile,
    exportBaseMapFile,
    importProjectFileViaPicker,
    importProjectFileBlob,
    showToast,
  } = studio;

  // Import state
  const [importError, setImportError] = useState<string | null>(null);
  const [importWarnings, setImportWarnings] = useState<string[]>([]);
  const [dragOver, setDragOver] = useState(false);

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
      const svg = exportToSvg(
        scene,
        doc,
        theme,
        {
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
        },
        allOverlays,
      );
      const filename = sanitizeDownloadFilename(
        doc.meta.title.trim() || 'world-map',
        '.svg',
      );
      downloadTextFile(svg, filename, 'image/svg+xml;charset=utf-8');
      showToast('已导出 10 层真矢量 SVG', 'success');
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
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).then(
        () => showToast(`已复制${label}`, 'success'),
        () => showToast(`请手动复制${label}`, 'warning'),
      );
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
          {/* Tab 1: Native .worldmap.json / WorldLoom BaseMapDocument & Local Drafts */}
          {importExportTab === 'project' && (
            <div className="flex flex-col gap-4 sm:gap-5">
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="flex min-w-0 flex-col justify-between gap-3 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] p-3.5 sm:p-4">
                  <div>
                    <h3 className="m-0 text-[14px] font-semibold">导出原生无损工程</h3>
                    <p className="mt-1 text-[13px] leading-relaxed text-[var(--wms-text-muted)]">
                      完整保留世界种子、手绘地形与疆域修改、时间线快照、演进日志与所有外部扩展数据。
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void exportProjectFile()}
                    className="inline-flex min-h-[40px] w-full items-center justify-center gap-2 rounded-xl bg-[var(--wms-accent)] px-3.5 py-2 text-[13px] font-medium text-[var(--wms-accent-text)] hover:opacity-90"
                  >
                    <Download className="h-4 w-4 shrink-0" />
                    下载 .worldmap.json
                  </button>
                </div>

                <div
                  onDragOver={(e) => {
                    e.preventDefault();
                    setDragOver(true);
                  }}
                  onDragLeave={() => setDragOver(false)}
                  onDrop={(e) => void handleDropImport(e)}
                  className={`flex min-w-0 flex-col justify-between gap-3 rounded-xl border-2 border-dashed p-3.5 transition-colors sm:p-4 ${
                    dragOver
                      ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)]'
                      : 'border-[var(--wms-border)] bg-[var(--wms-surface)]'
                  }`}
                >
                  <div>
                    <h3 className="m-0 text-[14px] font-semibold">导入工程或基准底图</h3>
                    <p className="mt-1 text-[13px] leading-relaxed text-[var(--wms-text-muted)]">
                      支持选择或拖拽 <code>.worldmap.json</code>、<code>.wms.json</code>、<code>.json</code>，自动识别工作室工程与 WorldLoom 基准底图并做安全校验。
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handlePickerImport()}
                    className="inline-flex min-h-[40px] w-full items-center justify-center gap-2 rounded-xl border border-[var(--wms-border-strong)] bg-[var(--wms-surface-elevated)] px-3.5 py-2 text-[13px] font-medium hover:bg-[var(--wms-surface-hover)]"
                  >
                    <Upload className="h-4 w-4 shrink-0" />
                    选择本地文件
                  </button>
                </div>
              </div>

              {/* WorldLoom BaseMapDocument Dedicated Export Card */}
              <div className="wm-bridge-callout flex flex-col justify-between gap-3 p-3.5 sm:flex-row sm:items-center sm:p-4">
                <div className="min-w-0 flex-1">
                  <h3 className="m-0 inline-flex items-center gap-1.5 text-[14px] font-semibold text-[var(--wm-text)]">
                    <Layers className="h-4 w-4 shrink-0 text-[var(--wm-accent)]" />
                    导出 WorldLoom 基准底图（BaseMapDocument）
                  </h3>
                  <p className="mt-1 mb-0 text-[13px] leading-relaxed text-[var(--wm-text-muted)]">
                    打包稳定的区域与地点编号及完整底图几何，可直接供 SillyTavern / WorldLoom 做四层时序叠绘，也能随时重新导回本工作台无损继续编辑。
                  </p>
                </div>
                <button
                  type="button"
                  onClick={exportBaseMapFile}
                  className="inline-flex min-h-[40px] shrink-0 items-center justify-center gap-1.5 rounded-xl bg-[var(--wm-accent)] px-3.5 py-2 text-[13px] font-medium text-[var(--wm-accent-text)] transition-opacity hover:opacity-90"
                >
                  <Download className="h-4 w-4 shrink-0" />
                  导出 WorldLoom 基准底图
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
                              onClick={() => void deleteSavedDraft(item.id)}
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
                  <span className="font-medium text-[var(--wms-text-muted)]">嵌入地址</span>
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
