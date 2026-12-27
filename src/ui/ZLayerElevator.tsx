/**
 * World Map Studio — Minimalist Right Vertical Z-Layer Elevator (`ZLayerElevator.tsx`)
 *
 * - Desktop (`md+`): Ultra-slim (~38px) floating vertical capsule docked vertically
 *   centered along the right edge; smoothly shifts left (`right-[304px]` / `right-[336px]`)
 *   when `InspectorDrawer` or `LayersSearchDrawer` opens.
 * - World/Region scale: displays only enabled layers by default (`⛰ 地表`), with a `+`
 *   popover to one-click enable & enter `🌊 海深/海床`, `🕳 地下层`, or `☁ 浮空群岛`.
 * - Building/Manor/Interior scale: automatically renders architectural floors (`2F / 1F / B1`).
 * - Bottom Onion Skin ("透视参照") toggle + 0–60% opacity slider (reference layer locked).
 * - Mobile (`<768px`): collapses into a single circular current-layer button that opens a
 *   clean floating popover on tap; hides whenever `MobileSheet` expands.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDownToLine,
  Building2,
  Cloud,
  Eye,
  EyeOff,
  Mountain,
  Plus,
  Waves,
  X,
} from 'lucide-react';
import {
  CITY_BLUEPRINT_EXTENSION_KEY,
  STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY,
} from '../engine';
import type {
  CityBlueprintSpec,
  MapDocumentV1,
  RenderScene,
  ZLayer,
  ZLayerKind,
} from '../schema';
import type { UseMapStudioReturn } from '../state';

interface ZLayerElevatorProps {
  studio: UseMapStudioReturn;
  hiddenOnMobile?: boolean;
}

interface OptionalWorldLayerMeta {
  kind: Exclude<ZLayerKind, 'surface' | 'floor'>;
  label: string;
  desc: string;
  badge?: string;
}

const WORLD_ADDABLE_LAYERS: readonly OptionalWorldLayerMeta[] = [
  {
    kind: 'sky',
    label: '浮空群岛',
    desc: '进入空岛层，空白时按世界种子生成岛屿与空中航线',
  },
  {
    kind: 'bathymetry',
    label: '海深 / 海床',
    desc: '测深色带、等深线与海底标注',
  },
  {
    kind: 'subterranean',
    label: '地下层',
    desc: '可编辑洞穴、地铁或地城空白层',
  },
];

function formatLayerAccessibleName(label: string): string {
  const trimmed = label.trim();
  return trimmed.endsWith('层') ? trimmed : `${trimmed}层`;
}

function renderLayerIcon(kind: ZLayerKind, className = 'h-4 w-4 shrink-0') {
  switch (kind) {
    case 'surface':
      return <Mountain className={className} />;
    case 'bathymetry':
      return <Waves className={className} />;
    case 'subterranean':
      return <ArrowDownToLine className={className} />;
    case 'sky':
      return <Cloud className={className} />;
    case 'floor':
      return <Building2 className={className} />;
  }
}

function getShortElevatorLabel(
  layer: ZLayer,
  scene: RenderScene,
  doc: MapDocumentV1,
  hasZeroFloor: boolean,
): string {
  if (layer.kind === 'floor') {
    const metaCode = scene.streetLayoutsByLayer?.[layer.id]?.tierMeta?.shortCode?.trim();
    if (metaCode) return metaCode.slice(0, 4);

    const savedBp = doc.extensions[CITY_BLUEPRINT_EXTENSION_KEY] as
      | unknown
      | undefined as CityBlueprintSpec | undefined;
    const bpTierCode = savedBp?.tiers?.find((t) => t.id === layer.id)?.shortCode?.trim();
    if (bpTierCode) return bpTierCode.slice(0, 4);

    const labelMatch = /\b(B\d+|\d+F)\b/i.exec(layer.label);
    if (labelMatch) return labelMatch[1].toUpperCase();

    const idMatch = /^floor-(b\d+|\d+f)/i.exec(layer.id);
    if (idMatch) return idMatch[1].toUpperCase();

    if (layer.zIndex < 0) return `B${Math.abs(layer.zIndex)}`;
    return hasZeroFloor ? `${layer.zIndex + 1}F` : `${Math.max(1, layer.zIndex)}F`;
  }
  switch (layer.kind) {
    case 'surface':
      return '表';
    case 'bathymetry':
      return '海';
    case 'subterranean':
      return '地';
    case 'sky':
      return '空';
  }
}

export function ZLayerElevator({
  studio,
  hiddenOnMobile = false,
}: ZLayerElevatorProps) {
  const {
    document: doc,
    scene,
    isEmbed,
    isReadOnly,
    panelsHidden,
    selection,
    layersSearchOpen,
    zLayers,
    activeZLayerId,
    activeZLayer,
    enableZLayer,
    addCustomCityFloor,
    setActiveZLayer,
    onionSkin,
    toggleOnionSkin,
    setOnionSkinOpacity,
  } = studio;

  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [onionPopoverOpen, setOnionPopoverOpen] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!addMenuOpen && !onionPopoverOpen && !mobileOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setAddMenuOpen(false);
        setOnionPopoverOpen(false);
        setMobileOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setAddMenuOpen(false);
        setOnionPopoverOpen(false);
        setMobileOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [addMenuOpen, mobileOpen, onionPopoverOpen]);

  const floorLayers = useMemo(
    () => zLayers.filter((l) => l.kind === 'floor'),
    [zLayers],
  );
  const hasZeroFloor = useMemo(
    () => floorLayers.some((l) => l.zIndex === 0),
    [floorLayers],
  );
  const isStreetCityMap = Boolean(
    scene.streetLayout ||
      doc.extensions[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY] ||
      doc.extensions[CITY_BLUEPRINT_EXTENSION_KEY],
  );
  const isBuildingScale =
    doc.scaleKind === 'manor' ||
    doc.scaleKind === 'interior' ||
    zLayers.every((l) => l.kind === 'floor') ||
    floorLayers.length > 1;

  const visibleLayers = useMemo(() => {
    const enabled = zLayers.filter((l) => l.enabled);
    const list = enabled.length > 0 ? enabled : zLayers.slice(0, 1);
    return [...list].sort((a, b) => b.zIndex - a.zIndex);
  }, [zLayers]);

  const disabledWorldTemplates = useMemo(() => {
    if (isBuildingScale) return [];
    return WORLD_ADDABLE_LAYERS.filter((item) => {
      const existing = zLayers.find((l) => l.kind === item.kind);
      return !existing || !existing.enabled;
    });
  }, [isBuildingScale, zLayers]);

  const nextUpperFloorLabel = useMemo(() => {
    const aboveCount = floorLayers.filter((l) => l.zIndex >= 0).length;
    if (hasZeroFloor || isStreetCityMap) {
      return `${Math.max(2, aboveCount + 1)}F`;
    }
    const maxZ = zLayers.reduce((m, l) => Math.max(m, l.zIndex), 1);
    return `${Math.max(1, maxZ + 1)}F`;
  }, [floorLayers, hasZeroFloor, isStreetCityMap, zLayers]);

  const nextBasementLabel = useMemo(() => {
    const minZ = zLayers.reduce((m, l) => Math.min(m, l.zIndex), 0);
    const nextB = minZ < 0 ? Math.abs(minZ) + 1 : 1;
    return `B${nextB}`;
  }, [zLayers]);

  const onionRefLayerLabel = useMemo(() => {
    if (!onionSkin.targetZLayerId) return '地表';
    return zLayers.find((l) => l.id === onionSkin.targetZLayerId)?.label ?? '地表';
  }, [onionSkin.targetZLayerId, zLayers]);

  const handleAddFloor = (shortLabel: string, underground: boolean) => {
    if (isStreetCityMap) {
      addCustomCityFloor(shortLabel, { underground });
    } else {
      enableZLayer('floor', shortLabel);
    }
  };

  if (isEmbed || panelsHidden) {
    return null;
  }

  // Smooth horizontal avoidance with >=16px breathing gap when right-side drawers open on desktop
  // LayersSearchDrawer: right-4 (16px) + w-[316px] = 332px -> right-[348px] (16px gap)
  // InspectorDrawer: right-4 (16px) + w-[288px] = 304px -> right-[320px] (16px gap)
  const desktopRightClass = layersSearchOpen
    ? 'right-[348px]'
    : selection
      ? 'right-[320px]'
      : 'right-3';

  const onionOpacityPct = Math.round(
    Math.max(0, Math.min(0.6, onionSkin.opacity)) * 100,
  );

  const handleToggleOnion = () => {
    const willEnable = !onionSkin.enabled;
    toggleOnionSkin();
    setAddMenuOpen(false);
    setOnionPopoverOpen(willEnable);
  };

  return (
    <div ref={rootRef} className="pointer-events-none">
      {/* ==================== DESKTOP SLIM VERTICAL ELEVATOR (~38px) ==================== */}
      <aside
        aria-label="纵向立体图层电梯"
        className={`pointer-events-none fixed top-1/2 z-20 hidden -translate-y-1/2 items-center transition-[right] duration-150 ease-out md:flex ${desktopRightClass}`}
      >
        <div className="wms-glass pointer-events-auto relative flex w-[38px] flex-col items-center gap-1 rounded-2xl p-1">
          {/* Active / Enabled Z-Layer Buttons */}
          {visibleLayers.map((layer) => {
            const active = layer.id === activeZLayerId;
            return (
              <button
                key={layer.id}
                type="button"
                onClick={() => {
                  setActiveZLayer(layer.id);
                  setAddMenuOpen(false);
                }}
                aria-label={`切换到${formatLayerAccessibleName(layer.label)}`}
                aria-pressed={active}
                title={`${layer.label}${active ? '（当前层）' : ''}`}
                className={`flex h-8 w-8 items-center justify-center rounded-xl transition-colors duration-150 ${
                  active
                    ? 'bg-[var(--wms-accent)] text-[var(--wms-accent-text)] shadow-xs'
                    : 'text-[var(--wms-text)] hover:bg-[var(--wms-surface-hover)]'
                }`}
              >
                {layer.kind === 'floor' ? (
                  <span className="font-mono text-[11px] font-bold leading-none">
                    {getShortElevatorLabel(layer, scene, doc, hasZeroFloor)}
                  </span>
                ) : (
                  renderLayerIcon(layer.kind, 'h-4 w-4 shrink-0')
                )}
              </button>
            );
          })}

          {/* "+" Button to Enable Optional Z-Layers or Add Building Floors */}
          {!isReadOnly && (isBuildingScale || disabledWorldTemplates.length > 0) && (
            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setOnionPopoverOpen(false);
                  setAddMenuOpen((prev) => !prev);
                }}
                aria-label="开启更多立体图层"
                aria-expanded={addMenuOpen}
                title="开启海深、地下或楼层"
                className={`flex h-7 w-7 items-center justify-center rounded-xl transition-colors ${
                  addMenuOpen
                    ? 'bg-[var(--wms-accent-soft)] text-[var(--wms-accent)]'
                    : 'text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]'
                }`}
              >
                <Plus className="h-3.5 w-3.5" />
              </button>

              {addMenuOpen && (
                <div className="wms-glass-elevated absolute right-full top-1/2 mr-2.5 w-[216px] -translate-y-1/2 rounded-2xl p-2 text-[12px] text-[var(--wms-text)]">
                  <div className="mb-1.5 flex items-center justify-between px-1.5">
                    <span className="font-semibold">开启纵向图层</span>
                    <button
                      type="button"
                      onClick={() => setAddMenuOpen(false)}
                      aria-label="关闭纵向图层菜单"
                      className="flex h-5 w-5 items-center justify-center rounded-md text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)]"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>

                  {isBuildingScale ? (
                    <div className="flex flex-col gap-1">
                      <button
                        type="button"
                        onClick={() => {
                          handleAddFloor(nextUpperFloorLabel, false);
                          setAddMenuOpen(false);
                        }}
                        aria-label={`新增一层 ${nextUpperFloorLabel}`}
                        className="flex items-center justify-between rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-[var(--wms-surface-hover)]"
                      >
                        <span className="font-medium">+ 新增一层（地上）</span>
                        <span className="font-mono text-[11px] text-[var(--wms-accent)]">
                          {nextUpperFloorLabel}
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          handleAddFloor(nextBasementLabel, true);
                          setAddMenuOpen(false);
                        }}
                        aria-label={`新增地下楼层 ${nextBasementLabel}`}
                        className="flex items-center justify-between rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-[var(--wms-surface-hover)]"
                      >
                        <span className="font-medium">+ 新增地下层</span>
                        <span className="font-mono text-[11px] text-[var(--wms-accent)]">
                          {nextBasementLabel}
                        </span>
                      </button>
                    </div>
                  ) : (
                    <div className="flex flex-col gap-1">
                      {isStreetCityMap && (
                        <button
                          type="button"
                          onClick={() => {
                            handleAddFloor(nextUpperFloorLabel, false);
                            setAddMenuOpen(false);
                          }}
                          aria-label={`新增一层 ${nextUpperFloorLabel}`}
                          className="flex items-center justify-between rounded-xl border border-[var(--wms-accent)]/40 bg-[var(--wms-accent-soft)]/60 px-2.5 py-2 text-left transition-colors hover:opacity-90"
                        >
                          <span className="font-medium text-[var(--wms-accent)]">
                            + 新增一层（扩为多层城）
                          </span>
                          <span className="font-mono text-[11px] font-semibold text-[var(--wms-accent)]">
                            {nextUpperFloorLabel}
                          </span>
                        </button>
                      )}
                      {disabledWorldTemplates.map((tpl) => (
                        <button
                          key={tpl.kind}
                          type="button"
                          onClick={() => {
                            enableZLayer(tpl.kind, tpl.label);
                            setAddMenuOpen(false);
                          }}
                          aria-label={`开启并切换至${tpl.label}`}
                          className="flex items-start gap-2 rounded-xl px-2 py-2 text-left transition-colors hover:bg-[var(--wms-surface-hover)]"
                        >
                          <span className="mt-0.5 text-[var(--wms-accent)]">
                            {renderLayerIcon(tpl.kind, 'h-4 w-4 shrink-0')}
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5 font-medium">
                              <span>{tpl.label}</span>
                              {tpl.badge && (
                                <span className="rounded bg-[var(--wms-surface-hover)] px-1 py-0.5 text-[10px] text-[var(--wms-text-muted)]">
                                  {tpl.badge}
                                </span>
                              )}
                            </div>
                            <div className="mt-0.5 text-[11px] leading-snug text-[var(--wms-text-muted)]">
                              {tpl.desc}
                            </div>
                          </div>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          <div className="my-0.5 h-px w-5 bg-[var(--wms-border)]" />

          {/* Onion Skin ("透视参照") Toggle & Opacity Slider Popover */}
          <div className="relative flex flex-col items-center gap-0.5">
            <button
              type="button"
              onClick={handleToggleOnion}
              aria-label={onionSkin.enabled ? '关闭透视参照（洋葱皮）' : '开启透视参照（洋葱皮）'}
              aria-pressed={onionSkin.enabled}
              title={
                onionSkin.enabled
                  ? `透视参照已开启（${onionOpacityPct}% · 参照层锁定防误点）`
                  : '开启透视参照（半透明叠显地表/对照层辅助对齐）'
              }
              className={`flex h-8 w-8 items-center justify-center rounded-xl transition-colors ${
                onionSkin.enabled
                  ? 'bg-[var(--wms-accent-soft)] text-[var(--wms-accent)]'
                  : 'text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]'
              }`}
            >
              {onionSkin.enabled ? (
                <Eye className="h-4 w-4 shrink-0" />
              ) : (
                <EyeOff className="h-4 w-4 shrink-0" />
              )}
            </button>

            {onionSkin.enabled && (
              <button
                type="button"
                onClick={() => {
                  setAddMenuOpen(false);
                  setOnionPopoverOpen((prev) => !prev);
                }}
                aria-label="调节透视参照透明度"
                title="点击调节透视参照透明度 (0–60%)"
                className="rounded-md px-1 py-0.5 font-mono text-[9px] font-semibold leading-none text-[var(--wms-accent)] hover:bg-[var(--wms-surface-hover)]"
              >
                {onionOpacityPct}%
              </button>
            )}

            {onionPopoverOpen && onionSkin.enabled && (
              <div className="wms-glass-elevated absolute bottom-0 right-full mr-2.5 flex w-[204px] flex-col gap-2 rounded-2xl p-3 text-[12px] text-[var(--wms-text)]">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold">透视参照透明度</span>
                  <div className="flex items-center gap-1">
                    <span className="font-mono text-[11px] text-[var(--wms-accent)]">
                      {onionOpacityPct}%
                    </span>
                    <button
                      type="button"
                      onClick={() => setOnionPopoverOpen(false)}
                      aria-label="收起透视参照调节"
                      className="flex h-5 w-5 items-center justify-center rounded-md text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)]"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                </div>
                <input
                  type="range"
                  aria-label="透视参照（洋葱皮）透明度"
                  min={0}
                  max={0.6}
                  step={0.05}
                  value={onionSkin.opacity}
                  onChange={(e) => setOnionSkinOpacity(parseFloat(e.target.value))}
                  className="wms-range"
                />
                <p className="m-0 text-[11px] leading-snug text-[var(--wms-text-muted)]">
                  参照层：<strong>{onionRefLayerLabel}</strong>（仅作对齐透视，已锁定防误点）。
                </p>
              </div>
            )}
          </div>
        </div>
      </aside>

      {/* ==================== MOBILE SINGLE CIRCULAR LAYER TRIGGER (<768px) ==================== */}
      {!hiddenOnMobile && (
        <div className="pointer-events-none fixed bottom-[124px] right-2 z-20 flex flex-col items-end gap-1.5 md:hidden">
          {mobileOpen && (
            <div className="wms-glass-elevated pointer-events-auto flex w-[228px] max-w-[calc(100vw-24px)] flex-col gap-2 rounded-2xl p-3 text-[12px] text-[var(--wms-text)]">
              <div className="flex items-center justify-between border-b border-[var(--wms-border)] pb-1.5">
                <span className="font-semibold">纵向立体图层</span>
                <button
                  type="button"
                  onClick={() => setMobileOpen(false)}
                  aria-label="关闭立体图层浮层"
                  className="flex h-6 w-6 items-center justify-center rounded-lg text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>

              <div className="flex flex-col gap-1">
                {visibleLayers.map((layer) => {
                  const active = layer.id === activeZLayerId;
                  return (
                    <button
                      key={layer.id}
                      type="button"
                      onClick={() => setActiveZLayer(layer.id)}
                      aria-label={`切换到${layer.label}`}
                      aria-pressed={active}
                      className={`flex min-h-[36px] items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left transition-colors ${
                        active
                          ? 'bg-[var(--wms-accent)] font-semibold text-[var(--wms-accent-text)]'
                          : 'bg-[var(--wms-surface)] text-[var(--wms-text)] hover:bg-[var(--wms-surface-hover)]'
                      }`}
                    >
                      <span className="inline-flex items-center gap-2">
                        {renderLayerIcon(layer.kind, 'h-3.5 w-3.5 shrink-0')}
                        {layer.label}
                      </span>
                      {active && <span className="text-[11px] opacity-90">当前</span>}
                    </button>
                  );
                })}
              </div>

              {!isReadOnly && (isBuildingScale || disabledWorldTemplates.length > 0) && (
                <div className="flex flex-wrap gap-1 border-t border-[var(--wms-border)] pt-2">
                  {isBuildingScale ? (
                    <>
                      <button
                        type="button"
                        onClick={() => handleAddFloor(nextUpperFloorLabel, false)}
                        aria-label={`新增一层 ${nextUpperFloorLabel}`}
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface)] px-2 py-1 text-[11px]"
                      >
                        <Plus className="h-3 w-3" />
                        新增 {nextUpperFloorLabel}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleAddFloor(nextBasementLabel, true)}
                        aria-label={`新增地下楼层 ${nextBasementLabel}`}
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface)] px-2 py-1 text-[11px]"
                      >
                        <Plus className="h-3 w-3" />
                        新增 {nextBasementLabel}
                      </button>
                    </>
                  ) : (
                    <>
                      {isStreetCityMap && (
                        <button
                          type="button"
                          onClick={() => {
                            handleAddFloor(nextUpperFloorLabel, false);
                            setMobileOpen(false);
                          }}
                          aria-label={`新增一层 ${nextUpperFloorLabel}（扩为多层城）`}
                          className="inline-flex w-full items-center justify-between gap-1 rounded-lg border border-[var(--wms-accent)]/45 bg-[var(--wms-accent-soft)]/65 px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--wms-accent)]"
                        >
                          <span className="inline-flex items-center gap-1">
                            <Plus className="h-3.5 w-3.5 shrink-0" />
                            新增一层（扩为多层城）
                          </span>
                          <span className="font-mono text-[11px] font-semibold">
                            {nextUpperFloorLabel}
                          </span>
                        </button>
                      )}
                      {disabledWorldTemplates.map((tpl) => (
                        <button
                          key={tpl.kind}
                          type="button"
                          onClick={() => enableZLayer(tpl.kind, tpl.label)}
                          aria-label={`开启${tpl.label}`}
                          className="inline-flex items-center gap-1 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface)] px-2 py-1 text-[11px] hover:bg-[var(--wms-surface-hover)]"
                        >
                          <Plus className="h-3 w-3 text-[var(--wms-accent)]" />
                          {tpl.label}
                        </button>
                      ))}
                    </>
                  )}
                </div>
              )}

              {/* Mobile Onion Skin Toggle + Slider */}
              <div className="flex flex-col gap-1.5 border-t border-[var(--wms-border)] pt-2">
                <button
                  type="button"
                  onClick={toggleOnionSkin}
                  aria-label="开关透视参照（洋葱皮）"
                  aria-pressed={onionSkin.enabled}
                  className={`flex min-h-[34px] items-center justify-between rounded-xl border px-2.5 py-1 text-[12px] font-medium ${
                    onionSkin.enabled
                      ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)] text-[var(--wms-accent)]'
                      : 'border-[var(--wms-border)] text-[var(--wms-text-muted)]'
                  }`}
                >
                  <span className="inline-flex items-center gap-1.5">
                    {onionSkin.enabled ? (
                      <Eye className="h-3.5 w-3.5" />
                    ) : (
                      <EyeOff className="h-3.5 w-3.5" />
                    )}
                    透视参照（洋葱皮）
                  </span>
                  <span className="font-mono text-[11px]">
                    {onionSkin.enabled ? `${onionOpacityPct}%` : '关'}
                  </span>
                </button>
                {onionSkin.enabled && (
                  <input
                    type="range"
                    aria-label="移动端透视参照透明度"
                    min={0}
                    max={0.6}
                    step={0.05}
                    value={onionSkin.opacity}
                    onChange={(e) => setOnionSkinOpacity(parseFloat(e.target.value))}
                    className="wms-range"
                  />
                )}
              </div>
            </div>
          )}

          <button
            type="button"
            onClick={() => setMobileOpen((prev) => !prev)}
            aria-label={`切换纵向立体图层（当前：${activeZLayer.label}）`}
            aria-expanded={mobileOpen}
            title={`当前层：${activeZLayer.label}`}
            className={`wms-glass pointer-events-auto flex h-10 w-10 items-center justify-center rounded-full transition-colors ${
              mobileOpen || activeZLayer.kind !== 'surface'
                ? 'border-[var(--wms-accent)] bg-[var(--wms-accent)] text-[var(--wms-accent-text)]'
                : 'text-[var(--wms-text)]'
            }`}
          >
            {activeZLayer.kind === 'floor' ? (
              <span className="font-mono text-[11px] font-bold">
                {getShortElevatorLabel(activeZLayer, scene, doc, hasZeroFloor)}
              </span>
            ) : (
              renderLayerIcon(activeZLayer.kind, 'h-4 w-4 shrink-0')
            )}
          </button>
        </div>
      )}
    </div>
  );
}
