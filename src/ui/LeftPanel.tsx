/**
 * World Map Studio — On-Demand Generate Drawer & Layers/Entity Quick Search Drawer (`LeftPanel.tsx`)
 *
 * Replaces the permanently open 288px left sidebar so desktop first-screen map visibility >= 85%:
 * - `GenerateDrawer`: Opens on demand from TopBar "新建 / 重塑底图", auto-collapses after generation CTA.
 * - `LayersSearchDrawer`: Collapsed by default, opens via TopBar or `Ctrl+K` / `Cmd+K`.
 *   Upper section: compact layer visibility switches.
 *   Lower section: real-time entity quick search directory (Settlements, Realms, Routes, Regions)
 *   that immediately flies the camera (`focusEntity`) and selects the entity on click or Enter.
 *
 * Exports `GenerateTabContent`, `LayersTabContent`, and `LayersAndSearchContent` for `MobileSheet`.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  Compass,
  Dices,
  Eye,
  EyeOff,
  Flag,
  Layers,
  MapPin,
  Mountain,
  Route,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import {
  ALL_CONTINENT_TEMPLATES,
  type ContinentTemplate,
  type GeneratorParams,
} from '../schema';
import { generateRandomSeed, type UseMapStudioReturn } from '../state';
import {
  CONTINENT_TEMPLATE_LABELS,
  GRID_DENSITY_PRESETS,
  LAYER_LABELS,
  REALM_TYPE_LABELS,
  REGION_KIND_LABELS,
  ROUTE_KIND_LABELS,
  ROUTE_STATUS_LABELS,
  SETTLEMENT_KIND_LABELS,
} from './labelsZh';

interface LeftPanelProps {
  studio: UseMapStudioReturn;
}

type SearchCategory = 'all' | 'settlements' | 'realms' | 'routes' | 'regions';

interface QuickSearchEntry {
  id: string;
  layer: 'settlements' | 'realms' | 'routes' | 'regions';
  name: string;
  subtitle: string;
  searchText: string;
  colorDot?: string;
}

export function GenerateTabContent({
  studio,
  onAfterGenerate,
}: {
  studio: UseMapStudioReturn;
  onAfterGenerate?: () => void;
}) {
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

  const handleConfirmGenerate = () => {
    if (isReadOnly) return;
    requestRegenerate(seedInput, params, undefined, {
      closeDrawerOnSuccess: true,
    });
    if (!hasManualEdits) {
      onAfterGenerate?.();
    }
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
                handleConfirmGenerate();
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
                className={`min-h-[38px] rounded-lg border px-2.5 py-1.5 text-left text-[13px] transition-colors disabled:opacity-50 ${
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
                className={`min-h-[36px] rounded-lg border px-2 py-1 text-center text-[13px] transition-colors disabled:opacity-50 ${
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
          onClick={handleConfirmGenerate}
          className="inline-flex min-h-[40px] w-full items-center justify-center gap-2 rounded-xl bg-[var(--wms-accent)] px-4 py-2 text-[14px] font-medium text-[var(--wms-accent-text)] transition-opacity hover:opacity-90"
        >
          <Sparkles className="h-4 w-4" />
          {hasUnappliedDiff ? '生成底图并收起' : '重新生成当前世界'}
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
        <span className="font-mono text-[12px] text-[var(--wms-text-muted)]">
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
    <div className="grid grid-cols-2 gap-1 text-[12px]">
      {LAYER_LABELS.map((item) => {
        const enabled = vis[item.id];
        return (
          <button
            key={item.id}
            type="button"
            onClick={() => toggleLayerVisibility(item.id)}
            aria-pressed={enabled}
            className={`flex min-h-[34px] w-full items-center justify-between gap-1.5 rounded-lg border px-2 py-1 text-left transition-colors ${
              enabled
                ? 'border-[var(--wms-border)] bg-[var(--wms-surface-elevated)]/80 text-[var(--wms-text)] hover:bg-[var(--wms-surface-hover)]'
                : 'border-transparent bg-transparent text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)]'
            }`}
          >
            <span
              className={`truncate ${
                enabled ? 'font-medium' : 'line-through decoration-current/40'
              }`}
            >
              {item.label}
            </span>
            {enabled ? (
              <Eye className="h-3.5 w-3.5 shrink-0 text-[var(--wms-accent)]" />
            ) : (
              <EyeOff className="h-3.5 w-3.5 shrink-0 opacity-60" />
            )}
          </button>
        );
      })}
    </div>
  );
}

export function LayersAndSearchContent({
  studio,
  focusToken = 0,
  onSelectEntity,
}: {
  studio: UseMapStudioReturn;
  focusToken?: number;
  onSelectEntity?: () => void;
}) {
  const { document: doc, focusEntity, setSelection } = studio;
  const [layersExpanded, setLayersExpanded] = useState(true);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<SearchCategory>('all');
  const [activeResultIdx, setActiveResultIdx] = useState(0);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (focusToken > 0) {
      requestAnimationFrame(() => {
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      });
    }
  }, [focusToken]);

  const realmNameById = useMemo(() => {
    const map = new Map<string, { name: string; color: string }>();
    for (const r of doc.layers.realms) {
      map.set(r.id, { name: r.name, color: r.color });
    }
    return map;
  }, [doc.layers.realms]);

  const allEntries = useMemo<QuickSearchEntry[]>(() => {
    const items: QuickSearchEntry[] = [];

    for (const s of doc.layers.settlements) {
      const kindLabel = SETTLEMENT_KIND_LABELS[s.kind];
      const realmInfo = s.realmId ? realmNameById.get(s.realmId) : undefined;
      const subtitle = realmInfo ? `${kindLabel} · ${realmInfo.name}` : kindLabel;
      items.push({
        id: s.id,
        layer: 'settlements',
        name: s.name,
        subtitle,
        searchText: `${s.name} ${subtitle} ${s.summary ?? ''}`.toLowerCase(),
        colorDot: realmInfo?.color,
      });
    }

    for (const r of doc.layers.realms) {
      const typeLabel = REALM_TYPE_LABELS[r.type];
      items.push({
        id: r.id,
        layer: 'realms',
        name: r.name,
        subtitle: `国家势力 · ${typeLabel}`,
        searchText: `${r.name} ${typeLabel} ${r.summary ?? ''}`.toLowerCase(),
        colorDot: r.color,
      });
    }

    for (const rt of doc.layers.routes) {
      const subtitle = `${ROUTE_KIND_LABELS[rt.kind]} · ${ROUTE_STATUS_LABELS[rt.status]}`;
      items.push({
        id: rt.id,
        layer: 'routes',
        name: rt.name,
        subtitle,
        searchText: `${rt.name} ${subtitle} ${rt.summary ?? ''}`.toLowerCase(),
      });
    }

    for (const reg of doc.layers.regions) {
      const subtitle = `地理区域 · ${REGION_KIND_LABELS[reg.kind]}`;
      items.push({
        id: reg.id,
        layer: 'regions',
        name: reg.name,
        subtitle,
        searchText: `${reg.name} ${subtitle} ${reg.summary ?? ''}`.toLowerCase(),
      });
    }

    return items;
  }, [
    doc.layers.realms,
    doc.layers.regions,
    doc.layers.routes,
    doc.layers.settlements,
    realmNameById,
  ]);

  const filteredEntries = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    return allEntries.filter((entry) => {
      if (category !== 'all' && entry.layer !== category) return false;
      if (!trimmed) return true;
      return entry.searchText.includes(trimmed);
    });
  }, [allEntries, category, query]);

  useEffect(() => {
    setActiveResultIdx(0);
  }, [query, category]);

  const visibleLayerCount = useMemo(
    () => LAYER_LABELS.filter((l) => doc.view.layerVisibility[l.id]).length,
    [doc.view.layerVisibility],
  );

  const handlePickEntry = (entry: QuickSearchEntry) => {
    focusEntity(entry.layer, entry.id, {
      zoom: entry.layer === 'settlements' ? 1.85 : undefined,
      highlight: true,
      animate: true,
    });
    setSelection({ layer: entry.layer, entityId: entry.id });
    onSelectEntity?.();
  };

  const categoryCounts: Record<SearchCategory, number> = {
    all: allEntries.length,
    settlements: doc.layers.settlements.length,
    realms: doc.layers.realms.length,
    routes: doc.layers.routes.length,
    regions: doc.layers.regions.length,
  };

  return (
    <div className="flex flex-col gap-3 text-[13px] text-[var(--wms-text)]">
      {/* Upper Section: Compact Layer Visibility Toggles */}
      <div className="flex flex-col gap-2">
        <button
          type="button"
          onClick={() => setLayersExpanded((prev) => !prev)}
          aria-expanded={layersExpanded}
          className="flex items-center justify-between text-[12px] font-semibold text-[var(--wms-text-muted)] hover:text-[var(--wms-text)]"
        >
          <span className="inline-flex items-center gap-1.5">
            <Layers className="h-3.5 w-3.5 text-[var(--wms-accent)]" />
            图层显隐（{visibleLayerCount}/{LAYER_LABELS.length}）
          </span>
          <ChevronDown
            className={`h-3.5 w-3.5 transition-transform ${
              layersExpanded ? 'rotate-180' : ''
            }`}
          />
        </button>

        {layersExpanded && <LayersTabContent studio={studio} />}
      </div>

      {/* Lower Section: Entity Quick Search Directory */}
      <div className="flex flex-col gap-2 border-t border-[var(--wms-border)] pt-3">
        <div className="flex items-center justify-between">
          <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-[var(--wms-text-muted)]">
            <Compass className="h-3.5 w-3.5 text-[var(--wms-accent)]" />
            实体快搜与飞镜定位
          </span>
          <span className="font-mono text-[11px] text-[var(--wms-text-muted)]">
            {filteredEntries.length} 项
          </span>
        </div>

        {/* Search Input */}
        <div className="relative flex items-center">
          <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-[var(--wms-text-muted)]" />
          <input
            ref={searchInputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setActiveResultIdx((prev) =>
                  filteredEntries.length === 0
                    ? 0
                    : (prev + 1) % filteredEntries.length,
                );
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setActiveResultIdx((prev) =>
                  filteredEntries.length === 0
                    ? 0
                    : (prev - 1 + filteredEntries.length) % filteredEntries.length,
                );
              } else if (e.key === 'Enter' && filteredEntries.length > 0) {
                e.preventDefault();
                const picked =
                  filteredEntries[
                    Math.min(activeResultIdx, filteredEntries.length - 1)
                  ];
                if (picked) handlePickEntry(picked);
              }
            }}
            placeholder="搜索城镇、势力、路线、地理区域..."
            aria-label="搜索地图实体"
            className="w-full rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] py-1.5 pl-8 pr-7 text-[13px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
          />
          {query && (
            <button
              type="button"
              onClick={() => {
                setQuery('');
                searchInputRef.current?.focus();
              }}
              aria-label="清空搜索词"
              className="absolute right-1.5 flex h-6 w-6 items-center justify-center rounded-md text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {/* Category filter chips */}
        <div className="wms-scroll flex items-center gap-1 overflow-x-auto pb-0.5">
          {(
            [
              { id: 'all', label: '全部' },
              { id: 'settlements', label: '城镇' },
              { id: 'realms', label: '势力' },
              { id: 'routes', label: '路线' },
              { id: 'regions', label: '区域' },
            ] as const
          ).map((tab) => {
            const active = category === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setCategory(tab.id)}
                className={`inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium transition-colors ${
                  active
                    ? 'bg-[var(--wms-accent)] text-[var(--wms-accent-text)]'
                    : 'bg-[var(--wms-surface-hover)]/70 text-[var(--wms-text-muted)] hover:text-[var(--wms-text)]'
                }`}
              >
                {tab.label}
                <span className="font-mono opacity-80">{categoryCounts[tab.id]}</span>
              </button>
            );
          })}
        </div>

        {/* Filtered Directory List */}
        <div className="wms-scroll flex max-h-[260px] flex-col gap-1 overflow-y-auto pr-0.5">
          {filteredEntries.length === 0 ? (
            <div className="py-5 text-center text-[12px] text-[var(--wms-text-muted)]">
              未找到匹配的地理实体
            </div>
          ) : (
            filteredEntries.slice(0, 60).map((entry, idx) => {
              const isHighlighted = idx === activeResultIdx;
              const Icon =
                entry.layer === 'settlements'
                  ? MapPin
                  : entry.layer === 'realms'
                    ? Flag
                    : entry.layer === 'routes'
                      ? Route
                      : Mountain;

              return (
                <button
                  key={`${entry.layer}:${entry.id}`}
                  type="button"
                  onMouseEnter={() => setActiveResultIdx(idx)}
                  onClick={() => handlePickEntry(entry)}
                  className={`flex min-h-[38px] w-full items-center gap-2 rounded-xl border px-2.5 py-1.5 text-left transition-colors ${
                    isHighlighted
                      ? 'border-[var(--wms-accent)]/60 bg-[var(--wms-accent-soft)]'
                      : 'border-transparent hover:bg-[var(--wms-surface-hover)]'
                  }`}
                >
                  {entry.colorDot ? (
                    <span
                      className="h-2.5 w-2.5 shrink-0 rounded-full border border-black/15"
                      style={{ backgroundColor: entry.colorDot }}
                    />
                  ) : (
                    <Icon className="h-3.5 w-3.5 shrink-0 text-[var(--wms-accent)]" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px] font-medium text-[var(--wms-text)]">
                      {entry.name}
                    </div>
                    <div className="truncate text-[11px] text-[var(--wms-text-muted)]">
                      {entry.subtitle}
                    </div>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * On-demand Desktop Generate / Reshape Base Map Drawer (closed by default).
 */
export function GenerateDrawer({ studio }: LeftPanelProps) {
  const { generateDrawerOpen, setGenerateDrawerOpen, isReadOnly, panelsHidden } =
    studio;

  if (panelsHidden || isReadOnly || !generateDrawerOpen) {
    return null;
  }

  return (
    <aside
      aria-label="新建与重塑底图抽屉"
      className="wms-glass-elevated pointer-events-auto fixed left-4 top-[68px] z-30 hidden max-h-[calc(100vh-148px)] w-[300px] flex-col overflow-hidden rounded-2xl md:flex"
    >
      <div className="flex items-center justify-between border-b border-[var(--wms-border)] px-4 py-3">
        <h2 className="m-0 inline-flex items-center gap-1.5 text-[14px] font-semibold text-[var(--wms-text)]">
          <Sparkles className="h-4 w-4 text-[var(--wms-accent)]" />
          新建 / 重塑底图
        </h2>
        <button
          type="button"
          onClick={() => setGenerateDrawerOpen(false)}
          aria-label="收起生成抽屉 (Esc)"
          title="收起 (Esc)"
          className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--wms-text-muted)] transition-colors hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="wms-scroll flex-1 overflow-y-auto p-3.5">
        <GenerateTabContent
          studio={studio}
          onAfterGenerate={() => setGenerateDrawerOpen(false)}
        />
      </div>
    </aside>
  );
}

/**
 * Default-collapsed Desktop Layers & Quick Entity Search (`Ctrl+K`) Drawer.
 */
export function LayersSearchDrawer({ studio }: LeftPanelProps) {
  const {
    layersSearchOpen,
    setLayersSearchOpen,
    layersSearchFocusToken,
    panelsHidden,
  } = studio;

  if (panelsHidden || !layersSearchOpen) {
    return null;
  }

  return (
    <aside
      aria-label="图层开关与实体快搜"
      className="wms-glass-elevated pointer-events-auto fixed right-4 top-[68px] z-30 hidden max-h-[calc(100vh-148px)] w-[316px] flex-col overflow-hidden rounded-2xl md:flex"
    >
      <div className="flex items-center justify-between border-b border-[var(--wms-border)] px-4 py-3">
        <div className="flex items-center gap-2">
          <h2 className="m-0 inline-flex items-center gap-1.5 text-[14px] font-semibold text-[var(--wms-text)]">
            <Search className="h-4 w-4 text-[var(--wms-accent)]" />
            图层与实体快搜
          </h2>
          <kbd className="rounded-md border border-[var(--wms-border)] bg-[var(--wms-surface)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--wms-text-muted)]">
            Ctrl+K
          </kbd>
        </div>
        <button
          type="button"
          onClick={() => setLayersSearchOpen(false)}
          aria-label="关闭图层与搜索抽屉 (Esc)"
          title="关闭 (Esc)"
          className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--wms-text-muted)] transition-colors hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="wms-scroll flex-1 overflow-y-auto p-3.5">
        <LayersAndSearchContent
          studio={studio}
          focusToken={layersSearchFocusToken}
          onSelectEntity={() => setLayersSearchOpen(false)}
        />
      </div>
    </aside>
  );
}

/**
 * Compatibility wrapper rendering both on-demand drawers cleanly.
 */
export function LeftPanel({ studio }: LeftPanelProps) {
  return (
    <>
      <GenerateDrawer studio={studio} />
      <LayersSearchDrawer studio={studio} />
    </>
  );
}
