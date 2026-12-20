/**
 * World Map Studio — Left Panel (`LeftPanel.tsx`)
 *
 * Desktop 288px collapsible floating card with strictly 2 Tabs:
 * - 生成 (Generator: Seed + Dice, 4 Continent templates, 5 Core sliders, Grid density)
 * - 图层 (Layers: Clean eye-toggle rows for every cartographic layer)
 *
 * Exports `GenerateTabContent` and `LayersTabContent` for seamless reuse in `MobileSheet`.
 */

import { useEffect, useState } from 'react';
import { Dices, Eye, EyeOff, Layers, Sparkles } from 'lucide-react';
import { ALL_CONTINENT_TEMPLATES, type ContinentTemplate, type GeneratorParams } from '../schema';
import { generateRandomSeed, type UseMapStudioReturn } from '../state';
import {
  CONTINENT_TEMPLATE_LABELS,
  GRID_DENSITY_PRESETS,
  LAYER_LABELS,
} from './labelsZh';

interface LeftPanelProps {
  studio: UseMapStudioReturn;
}

export function GenerateTabContent({ studio }: { studio: UseMapStudioReturn }) {
  const { document: doc, hasManualEdits, isReadOnly, requestRegenerate } = studio;

  const [seedInput, setSeedInput] = useState<string>(doc.generator.seed);
  const [params, setParams] = useState<GeneratorParams>({
    ...doc.generator.params,
  });

  useEffect(() => {
    setSeedInput(doc.generator.seed);
    setParams({ ...doc.generator.params });
  }, [doc.generator.seed, doc.generator.params]);

  const hasUnappliedDiff =
    seedInput.trim() !== doc.generator.seed ||
    params.template !== doc.generator.params.template ||
    params.cellCount !== doc.generator.params.cellCount ||
    Math.abs(params.seaLevel - doc.generator.params.seaLevel) > 1e-3 ||
    Math.abs(params.roughness - doc.generator.params.roughness) > 1e-3 ||
    Math.abs(params.moisture - doc.generator.params.moisture) > 1e-3 ||
    params.realmCount !== doc.generator.params.realmCount ||
    Math.abs(params.settlementDensity - doc.generator.params.settlementDensity) > 1e-3;

  const triggerIfSafeOrDirty = (nextSeed: string, nextParams: GeneratorParams) => {
    if (isReadOnly) return;
    if (!hasManualEdits) {
      requestRegenerate(nextSeed, nextParams);
    }
  };

  const handleTemplateSelect = (template: ContinentTemplate) => {
    if (isReadOnly) return;
    const next = { ...params, template };
    setParams(next);
    triggerIfSafeOrDirty(seedInput, next);
  };

  const handleDensitySelect = (cellCount: number) => {
    if (isReadOnly) return;
    const next = { ...params, cellCount };
    setParams(next);
    triggerIfSafeOrDirty(seedInput, next);
  };

  const handleDice = () => {
    if (isReadOnly) return;
    const nextSeed = generateRandomSeed();
    setSeedInput(nextSeed);
    requestRegenerate(nextSeed, params);
  };

  return (
    <div className="flex flex-col gap-4 text-[13px] text-[var(--wms-text)]">
      {/* Seed + Dice */}
      <div className="flex flex-col gap-1.5">
        <label
          htmlFor="wms-seed-input"
          className="font-medium text-[var(--wms-text-muted)]"
        >
          世界种子
        </label>
        <div className="flex items-center gap-1.5">
          <input
            id="wms-seed-input"
            type="text"
            disabled={isReadOnly}
            value={seedInput}
            onChange={(e) => setSeedInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !isReadOnly) {
                requestRegenerate(seedInput, params);
              }
            }}
            placeholder="输入任意文字或编号"
            className="min-w-0 flex-1 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-2 font-mono text-[13px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)] disabled:opacity-60"
          />
          <button
            type="button"
            disabled={isReadOnly}
            onClick={handleDice}
            aria-label="掷骰子随机种子"
            title="掷骰子生成随机种子"
            className="flex h-[38px] w-[38px] shrink-0 items-center justify-center rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)] disabled:opacity-45"
          >
            <Dices className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* 4 Continent Templates */}
      <div className="flex flex-col gap-1.5">
        <span className="font-medium text-[var(--wms-text-muted)]">大陆形态</span>
        <div className="grid grid-cols-2 gap-1.5">
          {ALL_CONTINENT_TEMPLATES.map((tpl) => {
            const info = CONTINENT_TEMPLATE_LABELS[tpl];
            const active = params.template === tpl;
            return (
              <button
                key={tpl}
                type="button"
                disabled={isReadOnly}
                onClick={() => handleTemplateSelect(tpl)}
                title={info.desc}
                className={`min-h-[40px] rounded-lg border px-2.5 py-2 text-left text-[13px] transition-colors disabled:opacity-50 ${
                  active
                    ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)] font-semibold text-[var(--wms-accent)]'
                    : 'border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] text-[var(--wms-text)] hover:bg-[var(--wms-surface-hover)]'
                }`}
              >
                {info.name}
              </button>
            );
          })}
        </div>
      </div>

      {/* 5 Core Sliders */}
      <div className="flex flex-col gap-3">
        <SliderField
          id="wms-slider-sea"
          label="海平面高度"
          valueDisplay={`${Math.round(params.seaLevel * 100)}%`}
          min={0.22}
          max={0.72}
          step={0.01}
          value={params.seaLevel}
          disabled={isReadOnly}
          onChange={(v) => setParams((prev) => ({ ...prev, seaLevel: v }))}
          onCommit={(v) => triggerIfSafeOrDirty(seedInput, { ...params, seaLevel: v })}
        />

        <SliderField
          id="wms-slider-roughness"
          label="地形起伏度"
          valueDisplay={`${Math.round(params.roughness * 100)}%`}
          min={0.15}
          max={0.9}
          step={0.01}
          value={params.roughness}
          disabled={isReadOnly}
          onChange={(v) => setParams((prev) => ({ ...prev, roughness: v }))}
          onCommit={(v) => triggerIfSafeOrDirty(seedInput, { ...params, roughness: v })}
        />

        <SliderField
          id="wms-slider-moisture"
          label="气候湿润度"
          valueDisplay={`${Math.round(params.moisture * 100)}%`}
          min={0.1}
          max={0.9}
          step={0.01}
          value={params.moisture}
          disabled={isReadOnly}
          onChange={(v) => setParams((prev) => ({ ...prev, moisture: v }))}
          onCommit={(v) => triggerIfSafeOrDirty(seedInput, { ...params, moisture: v })}
        />

        <SliderField
          id="wms-slider-realms"
          label="国家势力数"
          valueDisplay={`${params.realmCount} 个`}
          min={0}
          max={14}
          step={1}
          value={params.realmCount}
          disabled={isReadOnly}
          onChange={(v) => setParams((prev) => ({ ...prev, realmCount: Math.round(v) }))}
          onCommit={(v) =>
            triggerIfSafeOrDirty(seedInput, { ...params, realmCount: Math.round(v) })
          }
        />

        <SliderField
          id="wms-slider-settlements"
          label="城镇聚落密度"
          valueDisplay={`${Math.round(params.settlementDensity * 100)}%`}
          min={0.1}
          max={1.0}
          step={0.05}
          value={params.settlementDensity}
          disabled={isReadOnly}
          onChange={(v) => setParams((prev) => ({ ...prev, settlementDensity: v }))}
          onCommit={(v) =>
            triggerIfSafeOrDirty(seedInput, { ...params, settlementDensity: v })
          }
        />
      </div>

      {/* Grid Density Preset */}
      <div className="flex flex-col gap-1.5">
        <span className="font-medium text-[var(--wms-text-muted)]">网格精细度</span>
        <div className="grid grid-cols-3 gap-1.5">
          {GRID_DENSITY_PRESETS.map((preset) => {
            const active = params.cellCount === preset.count;
            return (
              <button
                key={preset.count}
                type="button"
                disabled={isReadOnly}
                onClick={() => handleDensitySelect(preset.count)}
                title={preset.hint}
                className={`min-h-[38px] rounded-lg border px-2 py-1.5 text-center text-[13px] transition-colors disabled:opacity-50 ${
                  active
                    ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)] font-semibold text-[var(--wms-accent)]'
                    : 'border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] text-[var(--wms-text)] hover:bg-[var(--wms-surface-hover)]'
                }`}
              >
                {preset.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Apply / Regenerate CTA */}
      {!isReadOnly && (
        <button
          type="button"
          onClick={() => requestRegenerate(seedInput, params)}
          className="inline-flex min-h-[40px] w-full items-center justify-center gap-2 rounded-xl bg-[var(--wms-accent)] px-4 py-2 text-[14px] font-medium text-[var(--wms-accent-text)] transition-opacity hover:opacity-90"
        >
          <Sparkles className="h-4 w-4" />
          {hasUnappliedDiff ? '按新参数重新生成' : '重新生成当前世界'}
        </button>
      )}
    </div>
  );
}

function SliderField({
  id,
  label,
  valueDisplay,
  min,
  max,
  step,
  value,
  disabled,
  onChange,
  onCommit,
}: {
  id: string;
  label: string;
  valueDisplay: string;
  min: number;
  max: number;
  step: number;
  value: number;
  disabled: boolean;
  onChange: (v: number) => void;
  onCommit: (v: number) => void;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between">
        <label htmlFor={id} className="text-[13px] text-[var(--wms-text)]">
          {label}
        </label>
        <span className="font-mono text-[13px] text-[var(--wms-text-muted)]">
          {valueDisplay}
        </span>
      </div>
      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(parseFloat(e.target.value))}
        onPointerUp={(e) => onCommit(parseFloat(e.currentTarget.value))}
        onKeyUp={(e) => onCommit(parseFloat(e.currentTarget.value))}
        className="wms-range disabled:opacity-45"
      />
    </div>
  );
}

export function LayersTabContent({ studio }: { studio: UseMapStudioReturn }) {
  const { document: doc, toggleLayerVisibility } = studio;
  const vis = doc.view.layerVisibility;

  return (
    <div className="flex flex-col gap-1 text-[13px]">
      {LAYER_LABELS.map((item) => {
        const enabled = vis[item.id];
        return (
          <button
            key={item.id}
            type="button"
            onClick={() => toggleLayerVisibility(item.id)}
            aria-pressed={enabled}
            className="flex min-h-[42px] w-full items-center justify-between rounded-xl px-3 py-2 text-left transition-colors hover:bg-[var(--wms-surface-hover)]"
          >
            <span
              className={
                enabled
                  ? 'font-medium text-[var(--wms-text)]'
                  : 'text-[var(--wms-text-muted)] line-through decoration-current/40'
              }
            >
              {item.label}
            </span>
            <span
              className={`flex h-7 w-7 items-center justify-center rounded-lg ${
                enabled
                  ? 'bg-[var(--wms-accent-soft)] text-[var(--wms-accent)]'
                  : 'text-[var(--wms-text-muted)]'
              }`}
            >
              {enabled ? <Eye className="h-4 w-4" /> : <EyeOff className="h-4 w-4" />}
            </span>
          </button>
        );
      })}
    </div>
  );
}

export function LeftPanel({ studio }: LeftPanelProps) {
  const { leftPanelOpen, leftPanelTab, setLeftPanelTab, panelsHidden } = studio;

  if (panelsHidden || !leftPanelOpen) {
    return null;
  }

  return (
    <aside
      aria-label="地图生成与图层面板"
      className="wms-glass pointer-events-auto fixed bottom-4 left-4 top-[68px] z-20 hidden w-[288px] flex-col overflow-hidden rounded-2xl md:flex"
    >
      {/* 2 Clean Tabs: 生成 / 图层 */}
      <div className="grid grid-cols-2 gap-1 border-b border-[var(--wms-border)] p-2">
        <button
          type="button"
          onClick={() => setLeftPanelTab('generate')}
          className={`inline-flex items-center justify-center gap-1.5 rounded-xl py-2 text-[13px] font-medium transition-colors ${
            leftPanelTab === 'generate'
              ? 'bg-[var(--wms-accent-soft)] text-[var(--wms-accent)]'
              : 'text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]'
          }`}
        >
          <Sparkles className="h-4 w-4" />
          生成
        </button>
        <button
          type="button"
          onClick={() => setLeftPanelTab('layers')}
          className={`inline-flex items-center justify-center gap-1.5 rounded-xl py-2 text-[13px] font-medium transition-colors ${
            leftPanelTab === 'layers'
              ? 'bg-[var(--wms-accent-soft)] text-[var(--wms-accent)]'
              : 'text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]'
          }`}
        >
          <Layers className="h-4 w-4" />
          图层
        </button>
      </div>

      {/* Scrollable Body */}
      <div className="wms-scroll flex-1 overflow-y-auto p-3.5">
        {leftPanelTab === 'generate' ? (
          <GenerateTabContent studio={studio} />
        ) : (
          <LayersTabContent studio={studio} />
        )}
      </div>
    </aside>
  );
}
