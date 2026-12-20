/**
 * World Map Studio — Key-Free AI Visual Map Extraction Wizard (`AiExtractModal.tsx`)
 *
 * Clean 3-step guided workflow for turning ultra-HD static maps into living editable worlds
 * using any vision AI (Gemini / GPT / Claude) with zero API keys:
 *  Step 1: Export ruled reference images (Macro overview / 1:1 lossless grid chunks & ZIP / Canvas drag-crop)
 *  Step 2: Copy structured Chinese prompt with global coordinate bounds & optional worldbook hints
 *  Step 3: Paste raw AI response -> live parse & dedupe preview -> 1-click atomic `world:batch` merge (Ctrl+Z undoable)
 */

import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  ArrowRight,
  CheckCircle2,
  ClipboardCheck,
  Copy,
  Crop,
  Download,
  Grid3x3,
  Image as ImageIcon,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import {
  buildAiExtractionPrompt,
  computeCropPixelRectFromWorldBounds,
  downloadBlob,
  exportAiChunksZip,
  parseAiMapExtractResponse,
  planAiExtractMergeMutations,
  planAiLosslessGridChunks,
  renderRuledReferenceImage,
  sanitizeDownloadFilename,
  type AiExtractMergePlan,
  type AiGridChunkSpec,
} from '../adapters';
import { resolveBackdropBounds } from '../renderer';
import type { BBox } from '../schema';
import type { UseMapStudioReturn } from '../state';

interface AiExtractModalProps {
  studio: UseMapStudioReturn;
}

type WizardStep = 1 | 2 | 3;
type PromptScopeKey = 'full' | 'crop' | string;

export function AiExtractModal({ studio }: AiExtractModalProps) {
  const {
    document: doc,
    scene,
    activeBackdrop,
    aiExtractOpen,
    closeAiExtract,
    aiCropRect,
    startAiCropSelection,
    clearAiCropRect,
    loadBackdropHighResImage,
    applyAiExtractPayload,
    showToast,
  } = studio;

  const [step, setStep] = useState<WizardStep>(1);
  const [promptScope, setPromptScope] = useState<PromptScopeKey>('full');
  const [worldbookHints, setWorldbookHints] = useState<string>('');
  const [rawAiText, setRawAiText] = useState<string>('');
  const [proximityThreshold, setProximityThreshold] = useState<number>(24);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [zipProgress, setZipProgress] = useState<string | null>(null);
  const [copiedPrompt, setCopiedPrompt] = useState<boolean>(false);
  const [lastAppliedPlan, setLastAppliedPlan] = useState<AiExtractMergePlan | null>(null);

  const worldBounds = useMemo<BBox>(() => {
    if (activeBackdrop) {
      return resolveBackdropBounds(activeBackdrop, scene.width, scene.height);
    }
    return [0, 0, scene.width, scene.height];
  }, [activeBackdrop, scene.height, scene.width]);

  const chunks = useMemo<AiGridChunkSpec[]>(() => {
    if (!activeBackdrop) return [];
    return planAiLosslessGridChunks(
      activeBackdrop.width,
      activeBackdrop.height,
      worldBounds,
    );
  }, [activeBackdrop, worldBounds]);

  const cropSpec = useMemo(() => {
    if (!activeBackdrop || !aiCropRect) return null;
    return computeCropPixelRectFromWorldBounds(
      aiCropRect,
      worldBounds,
      activeBackdrop.width,
      activeBackdrop.height,
    );
  }, [activeBackdrop, aiCropRect, worldBounds]);

  // Auto-select custom crop scope right after user returns from canvas drag-crop
  useEffect(() => {
    if (aiExtractOpen && cropSpec) {
      setPromptScope('crop');
    }
  }, [aiExtractOpen, cropSpec]);

  // Keep promptScope valid if backdrop or crop changes
  useEffect(() => {
    if (promptScope === 'crop' && !cropSpec) {
      setPromptScope('full');
    } else if (
      promptScope !== 'full' &&
      promptScope !== 'crop' &&
      !chunks.some((c) => c.chunkId === promptScope)
    ) {
      setPromptScope('full');
    }
  }, [chunks, cropSpec, promptScope]);

  const selectedChunk = useMemo(
    () =>
      promptScope !== 'full' && promptScope !== 'crop'
        ? chunks.find((c) => c.chunkId === promptScope) ?? null
        : null,
    [chunks, promptScope],
  );

  const promptText = useMemo(() => {
    if (promptScope === 'crop' && cropSpec) {
      return buildAiExtractionPrompt(worldBounds, {
        chunkLabel: '画布局部框选区域',
        chunkBounds: cropSpec.worldBounds,
        worldbookHints,
      });
    }
    if (selectedChunk) {
      return buildAiExtractionPrompt(worldBounds, {
        chunkLabel: selectedChunk.label,
        chunkBounds: selectedChunk.worldBounds,
        worldbookHints,
      });
    }
    return buildAiExtractionPrompt(worldBounds, {
      worldbookHints,
    });
  }, [cropSpec, promptScope, selectedChunk, worldBounds, worldbookHints]);

  const parseResult = useMemo(() => {
    if (!rawAiText.trim()) return null;
    return parseAiMapExtractResponse(rawAiText, [0, 0, scene.width, scene.height]);
  }, [rawAiText, scene.height, scene.width]);

  const mergePreview = useMemo(() => {
    if (!parseResult || !parseResult.ok) return null;
    return planAiExtractMergeMutations(doc, scene, parseResult.payload, {
      proximityThreshold,
    });
  }, [doc, parseResult, proximityThreshold, scene]);

  if (!aiExtractOpen) {
    return null;
  }

  const mapTitleStem = doc.meta.title.trim() || 'world-map';

  const handleDownloadOverviewRef = async () => {
    if (!activeBackdrop || busyAction) return;
    setBusyAction('overview');
    const handle = await loadBackdropHighResImage();
    if (!handle) {
      setBusyAction(null);
      showToast('无法读取当前底图原图数据，请重新导入底图后再试', 'error');
      return;
    }
    try {
      const blob = await renderRuledReferenceImage(
        handle.source,
        activeBackdrop.width,
        activeBackdrop.height,
        [0, 0, activeBackdrop.width, activeBackdrop.height],
        worldBounds,
        {
          title: `${mapTitleStem} · 宏观全局参考图`,
          maxOutputEdge: 2800,
          gridDivisions: 10,
        },
      );
      const filename = sanitizeDownloadFilename(`${mapTitleStem}-ai-global-ref`, '.png');
      downloadBlob(blob, filename);
      showToast(
        handle.isNativeFullRes
          ? '已导出宏观全局参考图（附四边全局坐标尺）'
          : '已按当前可用高清概览导出全局参考图',
        'success',
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : '导出全局参考图失败', 'error');
    } finally {
      handle.release();
      setBusyAction(null);
    }
  };

  const handleDownloadSingleChunk = async (chunk: AiGridChunkSpec) => {
    if (!activeBackdrop || busyAction) return;
    setBusyAction(chunk.chunkId);
    const handle = await loadBackdropHighResImage();
    if (!handle) {
      setBusyAction(null);
      showToast('无法读取底图原图，请重新导入后再试', 'error');
      return;
    }
    try {
      // Strictly NO maxOutputEdge -> 100% 1:1 lossless native pixels!
      const blob = await renderRuledReferenceImage(
        handle.source,
        activeBackdrop.width,
        activeBackdrop.height,
        chunk.pixelRect,
        chunk.worldBounds,
        {
          title: `${mapTitleStem} · ${chunk.label} (1:1 无损)`,
          gridDivisions: 8,
        },
      );
      const filename = sanitizeDownloadFilename(
        `${mapTitleStem}-${chunk.chunkId}-1to1`,
        '.png',
      );
      downloadBlob(blob, filename);
      setPromptScope(chunk.chunkId);
      showToast(
        `已导出 1:1 无损分块 ${chunk.label}（${chunk.pixelRect[2]}×${chunk.pixelRect[3]} px）`,
        'success',
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : '导出分块失败', 'error');
    } finally {
      handle.release();
      setBusyAction(null);
    }
  };

  const handleDownloadAllChunksZip = async () => {
    if (!activeBackdrop || chunks.length === 0 || busyAction) return;
    setBusyAction('zip');
    setZipProgress(`准备读取原图（共 ${chunks.length} 块）...`);
    const handle = await loadBackdropHighResImage();
    if (!handle) {
      setBusyAction(null);
      setZipProgress(null);
      showToast('无法读取底图原图，请重新导入后再试', 'error');
      return;
    }
    try {
      const files: Array<{ filename: string; blob: Blob }> = [];
      for (let i = 0; i < chunks.length; i += 1) {
        const chunk = chunks[i];
        setZipProgress(`正在 1:1 无损渲染第 ${i + 1}/${chunks.length} 块 (${chunk.chunkId})...`);
        // Yield briefly so progress label paints smoothly
        await new Promise((r) => setTimeout(r, 0));
        // Strictly NO maxOutputEdge -> 100% 1:1 lossless native pixels!
        const blob = await renderRuledReferenceImage(
          handle.source,
          activeBackdrop.width,
          activeBackdrop.height,
          chunk.pixelRect,
          chunk.worldBounds,
          {
            title: `${mapTitleStem} · ${chunk.label} (1:1 无损)`,
            gridDivisions: 8,
          },
        );
        files.push({
          filename: sanitizeDownloadFilename(`${mapTitleStem}-${chunk.chunkId}-1to1`, '.png'),
          blob,
        });
      }

      setZipProgress('正在零依赖打包 PKZIP 归档...');
      const zipBlob = await exportAiChunksZip(files);
      const zipFilename = sanitizeDownloadFilename(
        `${mapTitleStem}-ai-chunks-1to1`,
        '.zip',
      );
      downloadBlob(zipBlob, zipFilename);
      showToast(
        `已打包下载全部 ${files.length} 张 1:1 原图无损分块 (${zipFilename})`,
        'success',
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : '打包分块 ZIP 失败', 'error');
    } finally {
      handle.release();
      setBusyAction(null);
      setZipProgress(null);
    }
  };

  const handleDownloadCustomCrop = async () => {
    if (!activeBackdrop || !cropSpec || busyAction) return;
    setBusyAction('crop');
    const handle = await loadBackdropHighResImage();
    if (!handle) {
      setBusyAction(null);
      showToast('无法读取底图原图，请重新导入后再试', 'error');
      return;
    }
    try {
      // Strictly NO maxOutputEdge -> 100% 1:1 lossless native pixels!
      const blob = await renderRuledReferenceImage(
        handle.source,
        activeBackdrop.width,
        activeBackdrop.height,
        cropSpec.pixelRect,
        cropSpec.worldBounds,
        {
          title: `${mapTitleStem} · 局部框选 1:1 无损`,
          gridDivisions: 8,
        },
      );
      const filename = sanitizeDownloadFilename(`${mapTitleStem}-crop-1to1`, '.png');
      downloadBlob(blob, filename);
      setPromptScope('crop');
      showToast(
        `已导出局部框选 1:1 无损参考图（${cropSpec.pixelRect[2]}×${cropSpec.pixelRect[3]} px）`,
        'success',
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : '导出局部框选参考图失败', 'error');
    } finally {
      handle.release();
      setBusyAction(null);
    }
  };

  const handleCopyPrompt = () => {
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(promptText).then(
        () => {
          setCopiedPrompt(true);
          showToast('已复制 AI 识图提示词，可直接连同参考图发给任意视觉 AI', 'success');
          setTimeout(() => setCopiedPrompt(false), 2400);
        },
        () => showToast('复制受限，请全选下方文本框手动复制', 'warning'),
      );
    } else {
      showToast('当前环境不支持自动剪贴板，请手动全选复制', 'warning');
    }
  };

  const handleConfirmApply = () => {
    if (!parseResult || !parseResult.ok) return;
    const applied = applyAiExtractPayload(parseResult.payload, {
      proximityThreshold,
    });
    setLastAppliedPlan(applied);
  };

  const gridSummary =
    chunks.length > 0
      ? `${chunks[0].cols}×${chunks[0].rows}（共 ${chunks.length} 块）`
      : '1×1';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="AI 智能识图提取向导"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-2 backdrop-blur-xs sm:p-4 md:p-6"
      onClick={closeAiExtract}
    >
      <div
        className="wms-glass-elevated flex max-h-[92vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl text-[13px] text-[var(--wms-text)]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div className="flex items-center justify-between gap-2 border-b border-[var(--wms-border)] px-4 py-3 sm:px-5">
          <div className="flex min-w-0 items-center gap-2">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[var(--wms-accent-soft)] text-[var(--wms-accent)]">
              <Sparkles className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <h2 className="m-0 truncate text-[15px] font-semibold sm:text-[16px]">
                AI 智能识图提取（免配 Key）
              </h2>
              <p className="m-0 truncate text-[11.5px] text-[var(--wms-text-muted)]">
                1:1 原图无损分块带坐标尺 → 喂给 Gemini / GPT / Claude → 一键增量合并落位
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={closeAiExtract}
            aria-label="关闭 AI 识图窗口 (Esc)"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* 3-Step Wizard Stepper */}
        <div
          role="tablist"
          aria-label="AI 识图提取三步骤"
          className="grid grid-cols-3 gap-1.5 border-b border-[var(--wms-border)] bg-[var(--wms-surface)] px-3 py-2.5 sm:px-5"
        >
          {(
            [
              { id: 1 as const, label: '1. 导出坐标尺参考图' },
              { id: 2 as const, label: '2. 复制专属提示词' },
              { id: 3 as const, label: '3. 粘贴结果一键落位' },
            ]
          ).map((item) => {
            const active = step === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setStep(item.id)}
                className={`min-h-[36px] truncate rounded-xl px-2.5 py-1.5 text-center text-[12px] font-medium transition-colors sm:text-[13px] ${
                  active
                    ? 'bg-[var(--wms-accent)] text-[var(--wms-accent-text)] shadow-xs'
                    : 'bg-[var(--wms-surface-elevated)] text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]'
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </div>

        {/* Step Body */}
        <div className="wms-scroll flex-1 overflow-y-auto p-4 sm:p-5">
          {/* ================= STEP 1: EXPORT RULED REFERENCE IMAGES ================= */}
          {step === 1 && (
            <div className="flex flex-col gap-4">
              {!activeBackdrop ? (
                <div className="flex flex-col items-center gap-2 rounded-2xl border border-dashed border-[var(--wms-border-strong)] bg-[var(--wms-surface)] p-6 text-center">
                  <ImageIcon className="h-8 w-8 text-[var(--wms-text-muted)]" />
                  <div className="font-semibold">当前尚未导入地图底图图片</div>
                  <p className="m-0 max-w-md text-[12.5px] leading-relaxed text-[var(--wms-text-muted)]">
                    请先点击左上角「新建 / 底图」导入你的地图原图，即可在这里 1:1 原像素无损切分带全局坐标尺的参考图。如果手上已有 AI 生成的坐标 JSON，也可以直接前往第 3 步一键落位。
                  </p>
                  <button
                    type="button"
                    onClick={() => setStep(3)}
                    className="mt-1 inline-flex items-center gap-1.5 rounded-xl bg-[var(--wms-accent)] px-4 py-2 text-[13px] font-medium text-[var(--wms-accent-text)] hover:opacity-90"
                  >
                    直接前往第 3 步粘贴结果
                    <ArrowRight className="h-4 w-4" />
                  </button>
                </div>
              ) : (
                <>
                  {/* Native Resolution & Global Coordinate Info Bar */}
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] px-3.5 py-2.5 text-[12px]">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-[var(--wms-text)]">
                        当前原图真实像素：
                      </span>
                      <span className="rounded-md bg-[var(--wms-accent-soft)] px-2 py-0.5 font-mono font-semibold text-[var(--wms-accent)]">
                        {activeBackdrop.width} × {activeBackdrop.height} px
                      </span>
                    </div>
                    <span className="font-mono text-[11.5px] text-[var(--wms-text-muted)]">
                      全局坐标 X:[{Math.round(worldBounds[0])}..{Math.round(worldBounds[2])}] ·
                      Y:[{Math.round(worldBounds[1])}..{Math.round(worldBounds[3])}]
                    </span>
                  </div>

                  {/* Option 1 & Option 3 Side-by-Side Cards */}
                  <div className="grid gap-3 sm:grid-cols-2">
                    {/* ① Macro Global Reference */}
                    <div className="flex flex-col justify-between gap-3 rounded-2xl border border-[var(--wms-border)] bg-[var(--wms-surface)] p-3.5">
                      <div>
                        <h3 className="m-0 flex items-center gap-1.5 text-[13.5px] font-semibold">
                          <ImageIcon className="h-4 w-4 text-[var(--wms-accent)]" />
                          ① 宏观全局参考图
                        </h3>
                        <p className="mt-1 mb-0 text-[12px] leading-relaxed text-[var(--wms-text-muted)]">
                          整图带四边全局坐标尺（缩至 ≤2800px 控制体积），适合让 AI 先读整体国家版图与跨洲干线。
                        </p>
                      </div>
                      <button
                        type="button"
                        disabled={busyAction !== null}
                        onClick={() => void handleDownloadOverviewRef()}
                        aria-label="下载宏观全局参考图"
                        className="inline-flex min-h-[38px] w-full items-center justify-center gap-1.5 rounded-xl border border-[var(--wms-border-strong)] bg-[var(--wms-surface-elevated)] px-3 py-1.5 text-[12.5px] font-medium hover:bg-[var(--wms-surface-hover)] disabled:opacity-50"
                      >
                        <Download className="h-4 w-4 shrink-0" />
                        {busyAction === 'overview' ? '正在绘制坐标尺...' : '下载宏观全局参考图'}
                      </button>
                    </div>

                    {/* ③ Canvas Drag-Crop 1:1 Lossless */}
                    <div className="flex flex-col justify-between gap-3 rounded-2xl border border-[var(--wms-border)] bg-[var(--wms-surface)] p-3.5">
                      <div>
                        <h3 className="m-0 flex items-center gap-1.5 text-[13.5px] font-semibold">
                          <Crop className="h-4 w-4 text-[var(--wms-accent)]" />
                          ③ 画布拖框选区 1:1 裁切
                        </h3>
                        <p className="mt-1 mb-0 text-[12px] leading-relaxed text-[var(--wms-text-muted)]">
                          临时隐藏弹窗，在画布拖出任意局部区域，1:1 原图像素零压缩带全局坐标尺导出。
                        </p>
                        {cropSpec && (
                          <div className="mt-2 flex items-center justify-between gap-2 rounded-lg border border-[var(--wms-accent)]/40 bg-[var(--wms-accent-soft)] px-2.5 py-1.5 text-[11.5px]">
                            <span className="truncate font-mono text-[var(--wms-accent)]">
                              已框选 {cropSpec.pixelRect[2]}×{cropSpec.pixelRect[3]} px · X:[
                              {Math.round(cropSpec.worldBounds[0])}..
                              {Math.round(cropSpec.worldBounds[2])}]
                            </span>
                            <button
                              type="button"
                              onClick={clearAiCropRect}
                              aria-label="清除框选区域"
                              className="shrink-0 text-[var(--wms-danger)] hover:opacity-80"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={busyAction !== null}
                          onClick={startAiCropSelection}
                          aria-label="在画布上拖框选区"
                          className="inline-flex min-h-[38px] flex-1 items-center justify-center gap-1.5 rounded-xl border border-[var(--wms-border-strong)] bg-[var(--wms-surface-elevated)] px-3 py-1.5 text-[12.5px] font-medium hover:bg-[var(--wms-surface-hover)] disabled:opacity-50"
                        >
                          <Crop className="h-4 w-4 shrink-0" />
                          {cropSpec ? '重新框选' : '在画布上拖框选区'}
                        </button>
                        {cropSpec && (
                          <button
                            type="button"
                            disabled={busyAction !== null}
                            onClick={() => void handleDownloadCustomCrop()}
                            aria-label="导出当前框选区域 1:1 无损 PNG"
                            className="inline-flex min-h-[38px] shrink-0 items-center justify-center gap-1.5 rounded-xl bg-[var(--wms-accent)] px-3 py-1.5 text-[12.5px] font-medium text-[var(--wms-accent-text)] hover:opacity-90 disabled:opacity-50"
                          >
                            <Download className="h-4 w-4 shrink-0" />
                            {busyAction === 'crop' ? '导出中...' : '导出 1:1 PNG'}
                          </button>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* ② 1:1 Lossless Grid Chunks + One-Click ZIP */}
                  <div className="flex flex-col gap-3 rounded-2xl border border-[var(--wms-border-strong)] bg-[var(--wms-surface)] p-3.5 sm:p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <h3 className="m-0 flex items-center gap-1.5 text-[14px] font-semibold">
                          <Grid3x3 className="h-4 w-4 text-[var(--wms-accent)]" />
                          ② 原图 1:1 无损高清分块（{gridSummary}）
                        </h3>
                        <p className="mt-0.5 mb-0 text-[12px] text-[var(--wms-text-muted)]">
                          绝不降清缩放，每块保持 1:1 原生像素并保留 8% 重叠防边境地名被切半，四边直印整图全局坐标。
                        </p>
                      </div>
                      <button
                        type="button"
                        disabled={busyAction !== null || chunks.length === 0}
                        onClick={() => void handleDownloadAllChunksZip()}
                        aria-label="一键打包全部分块 ZIP"
                        className="inline-flex min-h-[38px] shrink-0 items-center justify-center gap-1.5 rounded-xl bg-[var(--wms-accent)] px-3.5 py-1.5 text-[12.5px] font-medium text-[var(--wms-accent-text)] hover:opacity-90 disabled:opacity-50"
                      >
                        <Archive className="h-4 w-4 shrink-0" />
                        {busyAction === 'zip'
                          ? '正在打包分块...'
                          : `一键打包全部分块 .zip (${chunks.length} 张)`}
                      </button>
                    </div>

                    {zipProgress && (
                      <div className="rounded-xl border border-[var(--wms-accent)]/40 bg-[var(--wms-accent-soft)] px-3 py-2 text-[12px] font-medium text-[var(--wms-accent)]">
                        {zipProgress}
                      </div>
                    )}

                    <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                      {chunks.map((chunk) => {
                        const isSelected = promptScope === chunk.chunkId;
                        const isChunkBusy = busyAction === chunk.chunkId;
                        return (
                          <div
                            key={chunk.chunkId}
                            className={`flex flex-col justify-between gap-2 rounded-xl border p-2.5 transition-colors ${
                              isSelected
                                ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)]/70'
                                : 'border-[var(--wms-border)] bg-[var(--wms-surface-elevated)]'
                            }`}
                          >
                            <div className="flex items-start justify-between gap-1.5">
                              <span className="font-semibold text-[12.5px] text-[var(--wms-text)]">
                                {chunk.label}
                              </span>
                              <span className="shrink-0 font-mono text-[11px] text-[var(--wms-text-muted)]">
                                {chunk.pixelRect[2]}×{chunk.pixelRect[3]}
                              </span>
                            </div>
                            <div className="font-mono text-[11px] text-[var(--wms-text-muted)]">
                              X:{Math.round(chunk.worldBounds[0])}..{Math.round(chunk.worldBounds[2])} · Y:
                              {Math.round(chunk.worldBounds[1])}..{Math.round(chunk.worldBounds[3])}
                            </div>
                            <div className="flex items-center gap-1.5 pt-0.5">
                              <button
                                type="button"
                                disabled={busyAction !== null}
                                onClick={() => void handleDownloadSingleChunk(chunk)}
                                aria-label={`下载分块 ${chunk.label} 1:1 PNG`}
                                className="inline-flex min-h-[30px] flex-1 items-center justify-center gap-1 rounded-lg border border-[var(--wms-border-strong)] bg-[var(--wms-surface)] px-2 py-1 text-[11.5px] font-medium hover:bg-[var(--wms-surface-hover)] disabled:opacity-50"
                              >
                                <Download className="h-3.5 w-3.5" />
                                {isChunkBusy ? '导出中...' : '下载 PNG'}
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setPromptScope(chunk.chunkId);
                                  setStep(2);
                                }}
                                aria-label={`选用分块 ${chunk.label} 前往复制提示词`}
                                className="inline-flex min-h-[30px] shrink-0 items-center justify-center rounded-lg px-2 py-1 text-[11.5px] font-medium text-[var(--wms-accent)] hover:bg-[var(--wms-accent-soft)]"
                              >
                                写提示词
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  <div className="flex justify-end">
                    <button
                      type="button"
                      onClick={() => setStep(2)}
                      className="inline-flex min-h-[38px] items-center gap-1.5 rounded-xl bg-[var(--wms-accent)] px-4 py-1.5 text-[13px] font-medium text-[var(--wms-accent-text)] hover:opacity-90"
                    >
                      下一步：复制 AI 提示词
                      <ArrowRight className="h-4 w-4" />
                    </button>
                  </div>
                </>
              )}
            </div>
          )}

          {/* ================= STEP 2: COPY STRUCTURED AI PROMPT ================= */}
          {step === 2 && (
            <div className="flex flex-col gap-4">
              {/* Target Scope Selector */}
              <div className="flex flex-col gap-1.5">
                <span className="font-medium text-[var(--wms-text-muted)]">
                  对应参考图范围（自动同步精确坐标提示）
                </span>
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() => setPromptScope('full')}
                    className={`rounded-xl border px-3 py-1.5 text-[12px] font-medium transition-colors ${
                      promptScope === 'full'
                        ? 'border-[var(--wms-accent)] bg-[var(--wms-accent)] text-[var(--wms-accent-text)]'
                        : 'border-[var(--wms-border)] bg-[var(--wms-surface)] hover:bg-[var(--wms-surface-hover)]'
                    }`}
                  >
                    整张全图
                  </button>
                  {cropSpec && (
                    <button
                      type="button"
                      onClick={() => setPromptScope('crop')}
                      className={`rounded-xl border px-3 py-1.5 text-[12px] font-medium transition-colors ${
                        promptScope === 'crop'
                          ? 'border-[var(--wms-accent)] bg-[var(--wms-accent)] text-[var(--wms-accent-text)]'
                          : 'border-[var(--wms-border)] bg-[var(--wms-surface)] hover:bg-[var(--wms-surface-hover)]'
                      }`}
                    >
                      局部框选 ({Math.round(cropSpec.worldBounds[0])}..
                      {Math.round(cropSpec.worldBounds[2])})
                    </button>
                  )}
                  {chunks.length > 1 &&
                    chunks.map((chunk) => (
                      <button
                        key={chunk.chunkId}
                        type="button"
                        onClick={() => setPromptScope(chunk.chunkId)}
                        className={`rounded-xl border px-2.5 py-1.5 text-[12px] font-medium transition-colors ${
                          promptScope === chunk.chunkId
                            ? 'border-[var(--wms-accent)] bg-[var(--wms-accent)] text-[var(--wms-accent-text)]'
                            : 'border-[var(--wms-border)] bg-[var(--wms-surface)] hover:bg-[var(--wms-surface-hover)]'
                        }`}
                      >
                        {chunk.label}
                      </button>
                    ))}
                </div>
              </div>

              {/* Optional Worldbook / Known Place Names Hints */}
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="wms-ai-worldbook-hints"
                  className="font-medium text-[var(--wms-text-muted)]"
                >
                  已知地名 / 世界书清单（选填，辅助 AI 校对模糊艺术字）
                </label>
                <textarea
                  id="wms-ai-worldbook-hints"
                  rows={3}
                  value={worldbookHints}
                  onChange={(e) => setWorldbookHints(e.target.value)}
                  placeholder="例如：阿斯加德（北方帝国首都）、白石港、铁脊山脉、中央大陆铁路……留空则完全由 AI 直接识图"
                  className="wms-scroll w-full resize-y rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] p-3 text-[12.5px] leading-relaxed text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
                />
              </div>

              {/* Generated Prompt Preview + One-Click Copy */}
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-[var(--wms-text-muted)]">
                    专属结构化中文提示词（直接连同参考图发给 Gemini / GPT / Claude）
                  </span>
                  <button
                    type="button"
                    onClick={handleCopyPrompt}
                    aria-label="一键复制 AI 识图提示词"
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--wms-accent)] px-3.5 py-1.5 text-[12.5px] font-medium text-[var(--wms-accent-text)] hover:opacity-90"
                  >
                    {copiedPrompt ? (
                      <>
                        <ClipboardCheck className="h-4 w-4" />
                        已复制提示词
                      </>
                    ) : (
                      <>
                        <Copy className="h-4 w-4" />
                        一键复制提示词
                      </>
                    )}
                  </button>
                </div>
                <pre className="wms-scroll m-0 max-h-[250px] overflow-auto whitespace-pre-wrap rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] p-3 font-mono text-[11.5px] leading-relaxed text-[var(--wms-text)]">
                  {promptText}
                </pre>
              </div>

              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => setStep(1)}
                  className="rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] px-3.5 py-2 text-[12.5px] font-medium hover:bg-[var(--wms-surface-hover)]"
                >
                  返回第 1 步
                </button>
                <button
                  type="button"
                  onClick={() => setStep(3)}
                  className="inline-flex min-h-[38px] items-center gap-1.5 rounded-xl bg-[var(--wms-accent)] px-4 py-1.5 text-[13px] font-medium text-[var(--wms-accent-text)] hover:opacity-90"
                >
                  下一步：粘贴 AI 返回结果
                  <ArrowRight className="h-4 w-4" />
                </button>
              </div>
            </div>
          )}

          {/* ================= STEP 3: PASTE RESPONSE & ONE-CLICK MERGE ================= */}
          {step === 3 && (
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label
                    htmlFor="wms-ai-response-input"
                    className="font-medium text-[var(--wms-text-muted)]"
                  >
                    粘贴 AI 返回的完整回复（自动提取代码块并容错清洗）
                  </label>
                  <div className="flex items-center gap-2 text-[12px] text-[var(--wms-text-muted)]">
                    <label htmlFor="wms-ai-proximity">近距去重阈值</label>
                    <input
                      id="wms-ai-proximity"
                      type="number"
                      min={0}
                      max={120}
                      step={2}
                      value={proximityThreshold}
                      onChange={(e) => {
                        const v = Number(e.target.value);
                        if (Number.isFinite(v) && v >= 0) {
                          setProximityThreshold(Math.min(120, Math.round(v)));
                        }
                      }}
                      className="w-16 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2 py-0.5 text-right font-mono text-[12px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
                    />
                  </div>
                </div>
                <textarea
                  id="wms-ai-response-input"
                  rows={8}
                  value={rawAiText}
                  onChange={(e) => {
                    setRawAiText(e.target.value);
                    setLastAppliedPlan(null);
                  }}
                  placeholder={'将 Gemini / GPT / Claude 的完整回答粘贴到这里即可，无需手动删掉中文解说或 ```json 围栏...'}
                  className="wms-scroll w-full resize-y rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] p-3 font-mono text-[12px] leading-relaxed text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
                />
              </div>

              {/* Parse Error Banner */}
              {parseResult && !parseResult.ok && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-xl border border-[var(--wms-danger)]/45 bg-[var(--wms-danger-soft)] p-3 text-[12.5px] text-[var(--wms-danger)]"
                >
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                  <div>
                    <div className="font-semibold">暂未解析出有效识图数据</div>
                    <div className="mt-0.5">{parseResult.error}</div>
                  </div>
                </div>
              )}

              {/* Live Parsed Summary & Deduplication Merge Preview */}
              {parseResult && parseResult.ok && mergePreview && (
                <div className="flex flex-col gap-2.5 rounded-2xl border border-[var(--wms-accent)]/45 bg-[var(--wms-accent-soft)]/55 p-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--wms-accent)]">
                      <CheckCircle2 className="h-4 w-4" />
                      解析成功：{parseResult.stats.realmCount} 个势力（
                      {parseResult.stats.polygonCount} 个边界） ·{' '}
                      {parseResult.stats.settlementCount} 座城镇 ·{' '}
                      {parseResult.stats.routeCount} 条路线
                    </span>
                    <span className="text-[11.5px] text-[var(--wms-text-muted)]">
                      合并后可随时 Ctrl+Z 整步撤销
                    </span>
                  </div>

                  <div className="grid grid-cols-3 gap-2 text-center text-[12px]">
                    <div className="rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] p-2">
                      <div className="text-[11px] text-[var(--wms-text-muted)]">势力疆域</div>
                      <div className="mt-0.5 font-semibold">
                        +{mergePreview.stats.realmsCreated} 新增 /{' '}
                        {mergePreview.stats.realmsUpdated} 合并
                      </div>
                    </div>
                    <div className="rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] p-2">
                      <div className="text-[11px] text-[var(--wms-text-muted)]">城镇聚落</div>
                      <div className="mt-0.5 font-semibold">
                        +{mergePreview.stats.settlementsCreated} 新增 /{' '}
                        {mergePreview.stats.settlementsSkippedDuplicate +
                          mergePreview.stats.settlementsSkippedLocked}{' '}
                        去重保护
                      </div>
                    </div>
                    <div className="rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] p-2">
                      <div className="text-[11px] text-[var(--wms-text-muted)]">交通路线</div>
                      <div className="mt-0.5 font-semibold">
                        +{mergePreview.stats.routesCreated} 新增 /{' '}
                        {mergePreview.stats.routesSkippedDuplicate} 去重
                      </div>
                    </div>
                  </div>

                  {(parseResult.warnings.length > 0 || mergePreview.warnings.length > 0) && (
                    <ul className="m-0 list-disc space-y-0.5 pl-4 text-[11.5px] text-[var(--wms-text-muted)]">
                      {[...parseResult.warnings, ...mergePreview.warnings]
                        .slice(0, 6)
                        .map((w, idx) => (
                          <li key={idx}>{w}</li>
                        ))}
                    </ul>
                  )}
                </div>
              )}

              {/* Post-Apply Feedback Card (convenient for multi-chunk incremental merging!) */}
              {lastAppliedPlan && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--wms-border-strong)] bg-[var(--wms-surface)] px-3.5 py-2.5 text-[12.5px]">
                  <span className="font-medium text-[var(--wms-text)]">
                    已落位：{lastAppliedPlan.summary}
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setRawAiText('');
                        setLastAppliedPlan(null);
                      }}
                      className="rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1 text-[12px] font-medium hover:bg-[var(--wms-surface-hover)]"
                    >
                      清空并继续合并下一块
                    </button>
                    <button
                      type="button"
                      onClick={closeAiExtract}
                      className="rounded-lg bg-[var(--wms-accent)] px-2.5 py-1 text-[12px] font-medium text-[var(--wms-accent-text)] hover:opacity-90"
                    >
                      查看地图
                    </button>
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => setStep(2)}
                  className="rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] px-3.5 py-2 text-[12.5px] font-medium hover:bg-[var(--wms-surface-hover)]"
                >
                  返回第 2 步
                </button>
                <div className="flex items-center gap-2">
                  {rawAiText.trim().length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setRawAiText('');
                        setLastAppliedPlan(null);
                      }}
                      className="rounded-xl border border-[var(--wms-border)] px-3 py-2 text-[12.5px] text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]"
                    >
                      清空文本
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={!parseResult || !parseResult.ok}
                    onClick={handleConfirmApply}
                    aria-label="确认合并落位到地图"
                    className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl bg-[var(--wms-accent)] px-5 py-2 text-[13.5px] font-medium text-[var(--wms-accent-text)] hover:opacity-90 disabled:opacity-45"
                  >
                    <Sparkles className="h-4 w-4 shrink-0" />
                    确认合并落位到地图
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
