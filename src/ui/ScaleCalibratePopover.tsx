/**
 * World Map Studio — Interactive World Size & Scale Calibration Popover (`ScaleCalibratePopover.tsx`)
 *
 * Accessible anytime from the clickable bottom-left scale bar or the LeftPanel drawer
 * in BOTH world-scale maps and drilled-in child/street maps:
 *  1. 6 one-click world scale preset cards (Earth 20,000 km -> Manor/Interior 150 m)
 *  2. Direct total map width numeric input + unit switcher (`m` / `km` / `mi` / `leagues`)
 *     with live calculated dimensions, area, and per-logical-unit length
 *  3. One-click entry into interactive canvas "📏 图上两点定尺校准" mode
 */

import { useEffect, useMemo, useState } from 'react';
import { Check, Compass, Globe2, Ruler, X } from 'lucide-react';
import { computeScaleFromTotalWidth, computeTotalMapMetrics, scaleUnitToMeters } from '../engine';
import type { MapScaleUnit } from '../schema';
import type { UseMapStudioReturn } from '../state';
import { SCALE_UNIT_LABELS, SCALE_UNIT_SHORT_LABELS } from './labelsZh';
import { useDialogFocusTrap } from './useDialogFocusTrap';

interface ScaleCalibratePopoverProps {
  studio: UseMapStudioReturn;
}

export interface WorldScalePreset {
  id: string;
  label: string;
  badge: string;
  totalWidth: number;
  units: MapScaleUnit;
  hint: string;
}

export const WORLD_SCALE_PRESETS: readonly WorldScalePreset[] = [
  {
    id: 'earth',
    label: '地球级',
    badge: '20,000 km',
    totalWidth: 20000,
    units: 'km',
    hint: '行星全图 / 跨洋远航',
  },
  {
    id: 'continent',
    label: '大洲级',
    badge: '4,000 km',
    totalWidth: 4000,
    units: 'km',
    hint: '经典奇幻主大陆',
  },
  {
    id: 'kingdom',
    label: '单国 / 行省',
    badge: '800 km',
    totalWidth: 800,
    units: 'km',
    hint: '王国领地 / 战区沙盘',
  },
  {
    id: 'metropolis',
    label: '大都市',
    badge: '30 km',
    totalWidth: 30,
    units: 'km',
    hint: '首都都市圈 / 城郊',
  },
  {
    id: 'town',
    label: '镇村街区',
    badge: '3 km',
    totalWidth: 3000,
    units: 'm',
    hint: '城镇街道 / 乡村农田',
  },
  {
    id: 'manor',
    label: '庄园 / 室内',
    badge: '150 m',
    totalWidth: 150,
    units: 'm',
    hint: '堡垒庄园 / 建筑平面',
  },
];

const ALL_SCALE_UNITS: readonly MapScaleUnit[] = ['m', 'km', 'mi', 'leagues'];

function formatNumericValue(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  if (value >= 1000) return Math.round(value).toLocaleString('zh-CN');
  if (value >= 100) return Math.round(value).toString();
  if (value >= 10) return Number(value.toFixed(1)).toString();
  if (value >= 1) return Number(value.toFixed(2)).toString();
  return Number(value.toFixed(3)).toString();
}

export function formatDistanceWithUnitZh(
  value: number,
  units: MapScaleUnit,
): string {
  if (!Number.isFinite(value) || value <= 0) {
    return `0 ${SCALE_UNIT_SHORT_LABELS[units]}`;
  }
  if (units === 'm' && value >= 1000) {
    return `${formatNumericValue(value / 1000)} km`;
  }
  if (units === 'km' && value < 1) {
    return `${formatNumericValue(value * 1000)} m`;
  }
  return `${formatNumericValue(value)} ${SCALE_UNIT_SHORT_LABELS[units]}`;
}

export function formatMapAreaZh(
  totalArea: number,
  totalAreaKm2: number,
  units: MapScaleUnit,
): string {
  if (!Number.isFinite(totalArea) || totalArea <= 0) return '-';
  if (units === 'm') {
    if (totalArea >= 1_000_000) {
      return `${formatNumericValue(totalArea / 1_000_000)} km²`;
    }
    return `${formatNumericValue(totalArea)} m²`;
  }
  if (units === 'km') {
    if (totalArea < 0.1) {
      return `${formatNumericValue(totalArea * 1_000_000)} m²`;
    }
    return `${formatNumericValue(totalArea)} km²`;
  }
  if (units === 'mi') {
    return `${formatNumericValue(totalArea)} mi²（≈ ${formatNumericValue(totalAreaKm2)} km²）`;
  }
  return `${formatNumericValue(totalArea)} 平方里格（≈ ${formatNumericValue(totalAreaKm2)} km²）`;
}

export function ScaleCalibratePopover({ studio }: ScaleCalibratePopoverProps) {
  const {
    document: doc,
    isReadOnly,
    scalePopoverOpen,
    closeScalePopover,
    startTwoPointCalibration,
    applyScaleUpdate,
    showToast,
  } = studio;

  const currentScale = doc.coordinateSystem.scale;
  const logicalWidth = doc.coordinateSystem.width;
  const logicalHeight = doc.coordinateSystem.height;

  const currentMetrics = useMemo(
    () => computeTotalMapMetrics(logicalWidth, logicalHeight, currentScale),
    [currentScale, logicalHeight, logicalWidth],
  );

  const [unitsDraft, setUnitsDraft] = useState<MapScaleUnit>(currentScale.units);
  const [widthDraft, setWidthDraft] = useState<string>(() =>
    String(Math.round(currentMetrics.totalWidth * 100) / 100),
  );

  useEffect(() => {
    if (!scalePopoverOpen) return;
    setUnitsDraft(currentScale.units);
    const rounded = Math.round(currentMetrics.totalWidth * 100) / 100;
    setWidthDraft(String(rounded));
  }, [currentMetrics.totalWidth, currentScale.units, scalePopoverOpen]);

  const parsedWidth = Number(widthDraft.trim());
  const isWidthValid = Number.isFinite(parsedWidth) && parsedWidth > 0;

  const previewMetrics = useMemo(() => {
    if (!isWidthValid) return currentMetrics;
    const upl = computeScaleFromTotalWidth(parsedWidth, logicalWidth);
    if (upl <= 0) return currentMetrics;
    return computeTotalMapMetrics(logicalWidth, logicalHeight, {
      units: unitsDraft,
      unitsPerLogicalUnit: upl,
    });
  }, [
    currentMetrics,
    isWidthValid,
    logicalHeight,
    logicalWidth,
    parsedWidth,
    unitsDraft,
  ]);

  const dialogRef = useDialogFocusTrap<HTMLDivElement>(scalePopoverOpen);

  if (!scalePopoverOpen) {
    return null;
  }

  const handleApplyPreset = (preset: WorldScalePreset) => {
    if (isReadOnly) return;
    setUnitsDraft(preset.units);
    setWidthDraft(String(preset.totalWidth));
    applyScaleUpdate(
      {
        totalWidth: preset.totalWidth,
        units: preset.units,
      },
      `已套用「${preset.label}」世界尺度（整图宽 ${preset.badge}）`,
    );
  };

  const handleApplyCustom = () => {
    if (isReadOnly) return;
    if (!isWidthValid) {
      showToast('请输入大于 0 的整张地图总宽度数值', 'warning');
      return;
    }
    applyScaleUpdate(
      {
        totalWidth: parsedWidth,
        units: unitsDraft,
      },
      `已调整全图宽度为 ${formatDistanceWithUnitZh(parsedWidth, unitsDraft)}`,
    );
    closeScalePopover();
  };

  const handleUnitChange = (nextUnit: MapScaleUnit) => {
    if (nextUnit === unitsDraft) return;
    // Convert physical width via canonical meters across all 4 supported units
    if (isWidthValid) {
      const meters = parsedWidth * scaleUnitToMeters(unitsDraft);
      const nextValue = meters / scaleUnitToMeters(nextUnit);
      if (Number.isFinite(nextValue) && nextValue > 0) {
        const precision = nextValue >= 100 ? 100 : nextValue >= 1 ? 1000 : 10000;
        setWidthDraft(String(Math.round(nextValue * precision) / precision));
      }
    }
    setUnitsDraft(nextUnit);
  };

  const activePresetId = WORLD_SCALE_PRESETS.find((preset) => {
    const presetMeters =
      preset.units === 'km' ? preset.totalWidth * 1000 : preset.totalWidth;
    if (currentMetrics.totalWidthMeters <= 0) return false;
    const ratio = currentMetrics.totalWidthMeters / presetMeters;
    return ratio >= 0.94 && ratio <= 1.06;
  })?.id;

  return (
    <div
      className="fixed inset-0 z-40 flex items-end justify-center bg-black/25 p-2 sm:items-end sm:justify-start sm:bg-transparent sm:p-0"
      onClick={closeScalePopover}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="调整世界大小与比例尺"
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        className="wms-glass-elevated flex max-h-[82vh] w-full max-w-[368px] flex-col overflow-hidden rounded-2xl border border-[var(--wms-border-strong)] text-[13px] text-[var(--wms-text)] shadow-xl sm:fixed sm:bottom-[72px] sm:left-[84px]"
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-2 border-b border-[var(--wms-border)] px-3.5 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--wms-accent-soft)] text-[var(--wms-accent)]">
              <Ruler className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <h2 className="m-0 truncate text-[14px] font-semibold">
                世界大小 &amp; 比例尺
              </h2>
              <p className="m-0 truncate text-[11px] text-[var(--wms-text-muted)]">
                全图与子图通用 · 实时更新左下角比例尺
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={closeScalePopover}
            aria-label="关闭世界大小与比例尺弹窗 (Esc)"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Scrollable Content */}
        <div className="wms-scroll flex flex-col gap-3.5 overflow-y-auto p-3.5">
          {/* ① 6 World Scale Presets */}
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between text-[12px] font-medium text-[var(--wms-text-muted)]">
              <span className="inline-flex items-center gap-1">
                <Globe2 className="h-3.5 w-3.5 text-[var(--wms-accent)]" />
                ① 一键世界尺度预设
              </span>
              <span className="text-[11px]">点击立即生效</span>
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              {WORLD_SCALE_PRESETS.map((preset) => {
                const selected = activePresetId === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    disabled={isReadOnly}
                    aria-pressed={selected}
                    title={preset.hint}
                    onClick={() => handleApplyPreset(preset)}
                    className={`flex flex-col gap-0.5 rounded-xl border px-2.5 py-2 text-left transition-colors disabled:opacity-55 ${
                      selected
                        ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)]'
                        : 'border-[var(--wms-border)] bg-[var(--wms-surface)] hover:bg-[var(--wms-surface-hover)]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span
                        className={`text-[12.5px] font-semibold ${
                          selected ? 'text-[var(--wms-accent)]' : 'text-[var(--wms-text)]'
                        }`}
                      >
                        {preset.label}
                      </span>
                      <span className="rounded bg-[var(--wms-surface-elevated)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--wms-text-muted)]">
                        {preset.badge}
                      </span>
                    </div>
                    <span className="truncate text-[10.5px] text-[var(--wms-text-muted)]">
                      {preset.hint}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* ② Direct Map Total Width + Unit Selector */}
          <div className="flex flex-col gap-2 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] p-3">
            <span className="text-[12px] font-medium text-[var(--wms-text-muted)]">
              ② 自定义整张地图总宽度
            </span>

            <div className="flex items-center gap-1.5">
              <input
                type="number"
                aria-label="整张地图总宽度"
                min={0.01}
                step="any"
                disabled={isReadOnly}
                value={widthDraft}
                onChange={(e) => setWidthDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !isReadOnly) {
                    handleApplyCustom();
                  }
                }}
                placeholder="输入总宽度"
                className="min-w-0 flex-1 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5 font-mono text-[13px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)] disabled:opacity-60"
              />
              <select
                aria-label="距离单位"
                disabled={isReadOnly}
                value={unitsDraft}
                onChange={(e) => handleUnitChange(e.target.value as MapScaleUnit)}
                className="shrink-0 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2 py-1.5 text-[12px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)] disabled:opacity-60"
              >
                {ALL_SCALE_UNITS.map((u) => (
                  <option key={u} value={u}>
                    {SCALE_UNIT_LABELS[u]}
                  </option>
                ))}
              </select>
            </div>

            {/* Live Computed Metrics Summary */}
            <div className="flex flex-col gap-1 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-2 text-[11.5px]">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[var(--wms-text-muted)]">全图尺寸</span>
                <span className="font-mono font-medium text-[var(--wms-text)]">
                  {formatDistanceWithUnitZh(previewMetrics.totalWidth, previewMetrics.units)} ×{' '}
                  {formatDistanceWithUnitZh(previewMetrics.totalHeight, previewMetrics.units)}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-[var(--wms-text-muted)]">全图面积</span>
                <span className="truncate font-mono text-[var(--wms-text)]">
                  {formatMapAreaZh(
                    previewMetrics.totalArea,
                    previewMetrics.totalAreaKm2,
                    previewMetrics.units,
                  )}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-[var(--wms-text-muted)]">每格长度</span>
                <span className="font-mono text-[var(--wms-accent)]">
                  1 格 ={' '}
                  {formatDistanceWithUnitZh(
                    previewMetrics.unitsPerLogicalUnit,
                    previewMetrics.units,
                  )}
                </span>
              </div>
            </div>

            {!isReadOnly && (
              <button
                type="button"
                disabled={!isWidthValid}
                onClick={handleApplyCustom}
                aria-label="应用自定义地图总宽度与比例尺"
                className="inline-flex min-h-[34px] w-full items-center justify-center gap-1.5 rounded-lg bg-[var(--wms-accent)] px-3 py-1.5 text-[12.5px] font-medium text-[var(--wms-accent-text)] transition-opacity hover:opacity-90 disabled:opacity-45"
              >
                <Check className="h-3.5 w-3.5" />
                应用比例尺
              </button>
            )}
          </div>

          {/* ③ Two-Point Interactive Canvas Calibration */}
          {!isReadOnly && (
            <div className="flex flex-col gap-1.5 rounded-xl border border-[var(--wms-accent)]/45 bg-[var(--wms-accent-soft)]/60 p-3">
              <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--wms-accent)]">
                <Compass className="h-3.5 w-3.5 shrink-0" />
                <span>③ 图上两点定尺校准</span>
              </div>
              <p className="m-0 text-[11.5px] leading-snug text-[var(--wms-text-muted)]">
                直接对照原图比例尺或两座已知间距的城镇，在画布点起点与终点并输入真实距离，自动反算精准比例尺。
              </p>
              <button
                type="button"
                onClick={startTwoPointCalibration}
                aria-label="开始图上两点定尺校准"
                className="mt-0.5 inline-flex min-h-[36px] w-full items-center justify-center gap-1.5 rounded-lg border border-[var(--wms-accent)] bg-[var(--wms-surface-elevated)] px-3 py-1.5 text-[12.5px] font-semibold text-[var(--wms-accent)] transition-colors hover:bg-[var(--wms-accent)] hover:text-[var(--wms-accent-text)]"
              >
                <Ruler className="h-3.5 w-3.5 shrink-0" />
                📏 图上两点定尺校准
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
