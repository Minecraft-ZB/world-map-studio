/**
 * World Map Studio — On-Demand Entity Inspector Drawer (`InspectorDrawer.tsx`)
 *
 * Hidden by default on desktop; slides out on entity selection (288px) and closes
 * on Escape, close button, or clicking empty map canvas.
 * Supports editing Settlements, Routes, Realms, Annotations, Regions, read-only
 * Living World Overlay Pins, collapsible `extensions` JSON inspection/editing,
 * and 0-cost local AI geographic briefings.
 *
 * Text / numeric / color / slider inputs keep local drafts and commit via
 * 450ms debounce, `onBlur`, or `Enter` (no-op when unchanged, IME-safe),
 * preventing keystroke-by-keystroke Undo stack & event log flooding.
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeftRight,
  ArrowRight,
  Check,
  ChevronDown,
  Code2,
  Copy,
  Crosshair,
  Dices,
  Image as ImageIcon,
  Landmark,
  Layers,
  Lock,
  Paintbrush,
  RotateCcw,
  Sparkles,
  Trash2,
  Unlock,
  X,
} from 'lucide-react';
import {
  CITY_BLUEPRINT_EXTENSION_KEY,
  CITY_LANDMARK_CATEGORY_META,
  STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY,
} from '../engine';
import {
  MONUMENTAL_STREET_SELECTION_PREFIX,
  focusPointInViewport,
} from '../renderer';
import {
  ALL_ANNOTATION_KINDS,
  ALL_REALM_TYPES,
  ALL_ROUTE_KINDS,
  ALL_ROUTE_STATUSES,
  ALL_SETTLEMENT_KINDS,
  ALL_SETTLEMENT_STATUSES,
  EXTENSION_NAMESPACE_REGEX,
  type AnnotationKind,
  type CityLandmarkCategory,
  type CityLandmarkSize,
  type ExtensionMap,
  type RealmType,
  type RouteKind,
  type RouteStatus,
  type SettlementKind,
  type SettlementStatus,
} from '../schema';
import { REALM_COLOR_PALETTE, type UseMapStudioReturn } from '../state';
import {
  ANNOTATION_KIND_LABELS,
  MAP_SCALE_LABELS,
  OVERLAY_PIN_KIND_LABELS,
  REALM_TYPE_LABELS,
  REGION_KIND_LABELS,
  ROUTE_KIND_LABELS,
  ROUTE_STATUS_LABELS,
  SETTLEMENT_KIND_LABELS,
  SETTLEMENT_STATUS_LABELS,
  formatScaleRatioZh,
} from './labelsZh';

interface InspectorDrawerProps {
  studio: UseMapStudioReturn;
}

const TEXT_COMMIT_DEBOUNCE_MS = 450;
const COLOR_COMMIT_DEBOUNCE_MS = 280;

/* -------------------------------------------------------------------------- */
/* Debounced / Draft-Buffered Form Controls (Zero Undo-Stack Flooding)        */
/* -------------------------------------------------------------------------- */

function DebouncedTextInput({
  value,
  disabled,
  placeholder,
  ariaLabel,
  className,
  debounceMs = TEXT_COMMIT_DEBOUNCE_MS,
  onCommit,
}: {
  value: string;
  disabled?: boolean;
  placeholder?: string;
  ariaLabel?: string;
  className?: string;
  debounceMs?: number;
  onCommit: (nextValue: string) => void;
}) {
  const [localDraft, setLocalDraft] = useState(value);
  const draftRef = useRef(value);
  const committedRef = useRef(value);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isComposingRef = useRef(false);
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const flush = useCallback(() => {
    clearTimer();
    const next = draftRef.current;
    if (next === committedRef.current) return;
    committedRef.current = next;
    onCommitRef.current(next);
  }, [clearTimer]);

  // Sync external updates (e.g. Undo / Redo / timeline switch)
  useEffect(() => {
    clearTimer();
    setLocalDraft(value);
    draftRef.current = value;
    committedRef.current = value;
  }, [clearTimer, value]);

  // Flush any pending unsaved text edit cleanly on unmount (e.g. closing drawer or switching entity)
  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
        const pending = draftRef.current;
        if (pending !== committedRef.current) {
          committedRef.current = pending;
          onCommitRef.current(pending);
        }
      }
    };
  }, []);

  const scheduleCommit = () => {
    clearTimer();
    if (isComposingRef.current) return;
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      flush();
    }, debounceMs);
  };

  return (
    <input
      type="text"
      disabled={disabled}
      value={localDraft}
      placeholder={placeholder}
      aria-label={ariaLabel}
      onChange={(e) => {
        const next = e.target.value;
        setLocalDraft(next);
        draftRef.current = next;
        scheduleCommit();
      }}
      onCompositionStart={() => {
        isComposingRef.current = true;
        clearTimer();
      }}
      onCompositionEnd={(e) => {
        isComposingRef.current = false;
        const next = e.currentTarget.value;
        setLocalDraft(next);
        draftRef.current = next;
        scheduleCommit();
      }}
      onBlur={flush}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !isComposingRef.current) {
          flush();
        } else if (e.key === 'Escape') {
          clearTimer();
          setLocalDraft(committedRef.current);
          draftRef.current = committedRef.current;
          e.currentTarget.blur();
        }
      }}
      className={className}
    />
  );
}

function DebouncedTextArea({
  value,
  rows = 3,
  disabled,
  placeholder,
  ariaLabel,
  className,
  debounceMs = TEXT_COMMIT_DEBOUNCE_MS,
  onCommit,
}: {
  value: string;
  rows?: number;
  disabled?: boolean;
  placeholder?: string;
  ariaLabel?: string;
  className?: string;
  debounceMs?: number;
  onCommit: (nextValue: string) => void;
}) {
  const [localDraft, setLocalDraft] = useState(value);
  const draftRef = useRef(value);
  const committedRef = useRef(value);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isComposingRef = useRef(false);
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const flush = useCallback(() => {
    clearTimer();
    const next = draftRef.current;
    if (next === committedRef.current) return;
    committedRef.current = next;
    onCommitRef.current(next);
  }, [clearTimer]);

  useEffect(() => {
    clearTimer();
    setLocalDraft(value);
    draftRef.current = value;
    committedRef.current = value;
  }, [clearTimer, value]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
        const pending = draftRef.current;
        if (pending !== committedRef.current) {
          committedRef.current = pending;
          onCommitRef.current(pending);
        }
      }
    };
  }, []);

  const scheduleCommit = () => {
    clearTimer();
    if (isComposingRef.current) return;
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      flush();
    }, debounceMs);
  };

  return (
    <textarea
      rows={rows}
      disabled={disabled}
      value={localDraft}
      placeholder={placeholder}
      aria-label={ariaLabel}
      onChange={(e) => {
        const next = e.target.value;
        setLocalDraft(next);
        draftRef.current = next;
        scheduleCommit();
      }}
      onCompositionStart={() => {
        isComposingRef.current = true;
        clearTimer();
      }}
      onCompositionEnd={(e) => {
        isComposingRef.current = false;
        const next = e.currentTarget.value;
        setLocalDraft(next);
        draftRef.current = next;
        scheduleCommit();
      }}
      onBlur={flush}
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
          flush();
        }
      }}
      className={className}
    />
  );
}

function DebouncedNumberInput({
  value,
  disabled,
  min,
  step,
  placeholder,
  ariaLabel,
  className,
  onCommit,
}: {
  value: number | undefined;
  disabled?: boolean;
  min?: number;
  step?: number;
  placeholder?: string;
  ariaLabel?: string;
  className?: string;
  onCommit: (nextValue: number | undefined) => void;
}) {
  const stringified = value === undefined ? '' : String(value);
  const [localDraft, setLocalDraft] = useState(stringified);
  const draftRef = useRef(stringified);
  const committedNumRef = useRef<number | undefined>(value);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;

  const parseValue = useCallback(
    (raw: string): number | undefined => {
      const trimmed = raw.trim();
      if (trimmed === '') return undefined;
      const parsed = Number(trimmed);
      if (!Number.isFinite(parsed)) return committedNumRef.current;
      return min !== undefined ? Math.max(min, parsed) : parsed;
    },
    [min],
  );

  const parseValueRef = useRef(parseValue);
  parseValueRef.current = parseValue;

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const flush = useCallback(() => {
    clearTimer();
    const parsed = parseValueRef.current(draftRef.current);
    if (parsed === committedNumRef.current) return;
    committedNumRef.current = parsed;
    onCommitRef.current(parsed);
  }, [clearTimer]);

  useEffect(() => {
    clearTimer();
    const nextStr = value === undefined ? '' : String(value);
    setLocalDraft(nextStr);
    draftRef.current = nextStr;
    committedNumRef.current = value;
  }, [clearTimer, value]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
        const parsed = parseValueRef.current(draftRef.current);
        if (parsed !== committedNumRef.current) {
          committedNumRef.current = parsed;
          onCommitRef.current(parsed);
        }
      }
    };
  }, []);

  return (
    <input
      type="number"
      min={min}
      step={step}
      disabled={disabled}
      value={localDraft}
      placeholder={placeholder}
      aria-label={ariaLabel}
      onChange={(e) => {
        const next = e.target.value;
        setLocalDraft(next);
        draftRef.current = next;
        clearTimer();
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          flush();
        }, TEXT_COMMIT_DEBOUNCE_MS);
      }}
      onBlur={flush}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          flush();
        }
      }}
      className={className}
    />
  );
}

function DebouncedColorInput({
  value,
  disabled,
  ariaLabel,
  className,
  onCommit,
}: {
  value: string;
  disabled?: boolean;
  ariaLabel?: string;
  className?: string;
  onCommit: (nextColor: string) => void;
}) {
  const [localColor, setLocalColor] = useState(value);
  const draftRef = useRef(value);
  const committedRef = useRef(value);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const flush = useCallback(() => {
    clearTimer();
    const next = draftRef.current;
    if (next.toLowerCase() === committedRef.current.toLowerCase()) return;
    committedRef.current = next;
    onCommitRef.current(next);
  }, [clearTimer]);

  useEffect(() => {
    clearTimer();
    setLocalColor(value);
    draftRef.current = value;
    committedRef.current = value;
  }, [clearTimer, value]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
        if (draftRef.current.toLowerCase() !== committedRef.current.toLowerCase()) {
          committedRef.current = draftRef.current;
          onCommitRef.current(draftRef.current);
        }
      }
    };
  }, []);

  return (
    <input
      type="color"
      disabled={disabled}
      value={localColor}
      aria-label={ariaLabel}
      onChange={(e) => {
        const next = e.target.value;
        setLocalColor(next);
        draftRef.current = next;
        clearTimer();
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          flush();
        }, COLOR_COMMIT_DEBOUNCE_MS);
      }}
      onBlur={flush}
      className={className}
    />
  );
}

function CommitRangeInput({
  value,
  min,
  max,
  step,
  disabled,
  className,
  onCommit,
  onLiveChange,
}: {
  value: number;
  min: number;
  max: number;
  step: number;
  disabled?: boolean;
  className?: string;
  onCommit: (nextValue: number) => void;
  onLiveChange?: (nextValue: number) => void;
}) {
  const [localVal, setLocalVal] = useState(value);
  const valRef = useRef(value);
  const committedRef = useRef(value);

  useEffect(() => {
    setLocalVal(value);
    valRef.current = value;
    committedRef.current = value;
  }, [value]);

  const flush = () => {
    if (valRef.current === committedRef.current) return;
    committedRef.current = valRef.current;
    onCommit(valRef.current);
  };

  return (
    <input
      type="range"
      min={min}
      max={max}
      step={step}
      disabled={disabled}
      value={localVal}
      onChange={(e) => {
        const next = Number(e.target.value);
        setLocalVal(next);
        valRef.current = next;
        onLiveChange?.(next);
      }}
      onPointerUp={flush}
      onKeyUp={flush}
      onBlur={flush}
      className={className}
    />
  );
}

/* -------------------------------------------------------------------------- */
/* Local 0-Cost AI Geographic Briefing & Extensions Editor                    */
/* -------------------------------------------------------------------------- */

function LocationBriefingSection({
  studio,
  layer,
  entityId,
  defaultOpen = false,
}: {
  studio: UseMapStudioReturn;
  layer: 'settlements' | 'realms' | 'regions';
  entityId: string;
  defaultOpen?: boolean;
}) {
  const { generateLocationBriefing, revision, showToast } = studio;
  const [open, setOpen] = useState(defaultOpen);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setCopied(false);
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, [entityId, layer, revision]);

  const briefingText = useMemo(() => {
    if (!open) return null;
    return generateLocationBriefing({ layer, entityId, locale: 'zh' });
  }, [entityId, generateLocationBriefing, layer, open, revision]);

  const handleCopyBriefing = () => {
    if (!briefingText) return;
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(briefingText).then(
        () => {
          setCopied(true);
          showToast('已复制地理局势简报，可直接粘贴至世界书或剧情上下文', 'success');
          if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
          copyTimerRef.current = setTimeout(() => {
            copyTimerRef.current = null;
            setCopied(false);
          }, 1800);
        },
        () => {
          showToast('浏览器未授权剪贴板，请直接选中上方文字复制', 'warning');
        },
      );
    } else {
      showToast('请直接选中上方简报文字手动复制', 'info');
    }
  };

  return (
    <div className="border-t border-[var(--wm-border)] pt-3">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        className="flex min-h-[36px] w-full items-center justify-between gap-2 text-left text-[13px] font-medium text-[var(--wm-text-muted)] transition-colors hover:text-[var(--wm-text)]"
      >
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <Sparkles className="h-4 w-4 shrink-0 text-[var(--wm-accent)]" />
          <span className="truncate">AI 地理局势简报（0 费用本地生成）</span>
        </span>
        <ChevronDown
          className={`h-4 w-4 shrink-0 transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </button>

      {open && (
        <div className="mt-2 flex flex-col gap-2">
          <div className="wm-briefing-card">
            <p className="wm-briefing-text">
              {briefingText ?? '暂无法生成该位置的地理局势简报。'}
            </p>
          </div>
          <p className="m-0 text-[12px] leading-relaxed text-[var(--wm-text-muted)]">
            完全离线本地计算，不消耗任何模型费用，可直接贴入 SillyTavern 世界书或剧情上下文。
          </p>
          <button
            type="button"
            disabled={!briefingText}
            onClick={handleCopyBriefing}
            className="inline-flex min-h-[36px] w-full items-center justify-center gap-1.5 rounded-lg border border-[var(--wm-border-strong)] bg-[var(--wm-accent-soft)] px-3 py-1.5 text-[13px] font-medium text-[var(--wm-accent)] transition-opacity hover:opacity-90 disabled:opacity-45"
          >
            {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            {copied ? '已复制简报' : '一键复制简报'}
          </button>
        </div>
      )}
    </div>
  );
}

function ExtensionsEditor({
  extensions,
  readOnly,
  onSave,
}: {
  extensions?: ExtensionMap;
  readOnly: boolean;
  onSave: (next: ExtensionMap) => void;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);

  const namespaceCount = extensions ? Object.keys(extensions).length : 0;

  useEffect(() => {
    setDraft(
      extensions && Object.keys(extensions).length > 0
        ? JSON.stringify(extensions, null, 2)
        : '{\n  "story.world": {\n    "tag": "示例字段"\n  }\n}',
    );
    setError(null);
  }, [extensions]);

  const handleSave = () => {
    try {
      const parsed: unknown = JSON.parse(draft);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        setError('扩展数据必须是 JSON 对象（以反向域名为键）。');
        return;
      }
      const clean: ExtensionMap = {};
      for (const [ns, val] of Object.entries(parsed as Record<string, unknown>)) {
        if (!EXTENSION_NAMESPACE_REGEX.test(ns)) {
          setError(`命名空间「${ns}」不合法，需采用反向域名格式（如 story.lore）。`);
          return;
        }
        if (val === null || typeof val !== 'object' || Array.isArray(val)) {
          setError(`命名空间「${ns}」的值必须是一个 JSON 对象。`);
          return;
        }
        clean[ns] = val as Record<string, unknown>;
      }
      setError(null);
      onSave(clean);
    } catch (err) {
      setError(`JSON 语法错误：${err instanceof Error ? err.message : '解析失败'}`);
    }
  };

  return (
    <div className="border-t border-[var(--wms-border)] pt-3">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        className="flex w-full items-center justify-between text-[13px] font-medium text-[var(--wms-text-muted)] hover:text-[var(--wms-text)]"
      >
        <span className="inline-flex items-center gap-1.5">
          <Code2 className="h-4 w-4" />
          外部对接扩展数据（{namespaceCount}）
        </span>
        <ChevronDown
          className={`h-4 w-4 transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </button>

      {open && (
        <div className="mt-2 flex flex-col gap-2">
          <p className="text-[13px] leading-relaxed text-[var(--wms-text-muted)]">
            以反向域名命名空间（如 <code>story.lore</code>）挂载角色卡或游戏数据，导出时完整无损保留。
          </p>
          <textarea
            rows={5}
            readOnly={readOnly}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            spellCheck={false}
            aria-label="实体外部扩展数据 JSON"
            className="w-full rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] p-2 font-mono text-[13px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
          />
          {error && (
            <p className="rounded-lg bg-[var(--wms-danger-soft)] px-2.5 py-1.5 text-[13px] text-[var(--wms-danger)]">
              {error}
            </p>
          )}
          {!readOnly && (
            <button
              type="button"
              onClick={handleSave}
              className="rounded-lg border border-[var(--wms-border-strong)] bg-[var(--wms-accent-soft)] px-3 py-1.5 text-[13px] font-medium text-[var(--wms-accent)] transition-opacity hover:opacity-90"
            >
              保存扩展数据
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Main Inspector Content                                                     */
/* -------------------------------------------------------------------------- */

export function InspectorContent({ studio }: { studio: UseMapStudioReturn }) {
  const {
    document: doc,
    scene,
    activeZLayerId,
    activeZLayer,
    selection,
    setSelection,
    isReadOnly,
    allOverlays,
    runMutation,
    focusEntity,
    setActiveTool,
    updateToolSettings,
    clearOverlayNamespace,
    getChildNodeForEntity,
    createAndEnterChildNode,
    enterChildNode,
    rerollChildCityNode,
    openCityBlueprintModal,
    upsertActiveZLayerAnnotation,
    removeActiveZLayerAnnotation,
    upsertActiveZLayerSettlement,
    removeActiveZLayerSettlement,
    upsertActiveZLayerRoute,
    removeActiveZLayerRoute,
    showToast,
  } = studio;

  const [liveImportance, setLiveImportance] = useState<number | null>(null);
  const [creatingChild, setCreatingChild] = useState(false);
  const [transferRealmDraft, setTransferRealmDraft] = useState<string>('');
  const childBackdropInputRef = useRef<HTMLInputElement | null>(null);

  const selectedProvinceRealmId =
    selection?.layer === 'provinces'
      ? ((doc.layers.provinces ?? []).find((p) => p.id === selection.entityId)?.realmId ?? '')
      : '';

  useEffect(() => {
    setLiveImportance(null);
    setCreatingChild(false);
    setTransferRealmDraft(selectedProvinceRealmId);
  }, [selection?.entityId, selection?.layer, selectedProvinceRealmId]);

  if (!selection) {
    return (
      <div className="py-8 text-center text-[13px] text-[var(--wms-text-muted)]">
        在地图上点击任意城镇、国家、行省、路线、地理区域、标注或棋子即可查看与编辑属性。
      </div>
    );
  }

  const isNonSurfaceZLayer = activeZLayerId !== 'surface';

  /* ---- 1. Settlement Inspector ---- */
  if (selection.layer === 'settlements') {
    const zSettlement = isNonSurfaceZLayer
      ? (activeZLayer.settlements ?? []).find((s) => s.id === selection.entityId)
      : undefined;
    const stl =
      zSettlement ??
      doc.layers.settlements.find((s) => s.id === selection.entityId);
    const isFromZLayer = Boolean(zSettlement);

    if (!stl) {
      return (
        <div className="py-6 text-center text-[13px] text-[var(--wms-text-muted)]">
          该聚落已不存在。
        </div>
      );
    }

    const childNode = getChildNodeForEntity(stl.id, 'settlements');

    const patchSettlement = (
      patch: Parameters<typeof runMutation>[0] extends never
        ? never
        : Record<string, unknown>,
      summary?: string,
    ) => {
      if (isFromZLayer) {
        upsertActiveZLayerSettlement({
          ...stl,
          ...patch,
        });
        return;
      }
      runMutation(
        {
          type: 'settlement:update',
          id: stl.id,
          patch,
        },
        { actor: 'user', summary },
      );
    };

    const isInsideStreetCity = Boolean(
      scene.streetLayout ||
        doc.extensions[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY] ||
        doc.extensions[CITY_BLUEPRINT_EXTENSION_KEY],
    );
    const isFloorLandmark = isInsideStreetCity || isFromZLayer;
    const landmarkExt = stl.extensions?.['wms.landmark'] as
      | { category?: CityLandmarkCategory; size?: CityLandmarkSize; tierId?: string }
      | undefined;
    const renderedLandmark = scene.streetLayout?.landmarks?.find(
      (lm) => lm.entityId === stl.id,
    );
    const landmarkCategory = landmarkExt?.category ?? renderedLandmark?.category;
    const landmarkSize = landmarkExt?.size ?? renderedLandmark?.size;
    const landmarkMeta = landmarkCategory
      ? CITY_LANDMARK_CATEGORY_META[landmarkCategory]
      : undefined;
    const landmarkSizeLabel =
      landmarkSize === 'monumental'
        ? '宏伟地标'
        : landmarkSize === 'large'
          ? '大型建筑'
          : landmarkSize === 'small'
            ? '小型建筑'
            : landmarkSize === 'medium'
              ? '中型建筑'
              : null;

    const streetMapCtaLabel =
      stl.kind === 'village'
        ? '一键快捷生成乡村街道图'
        : stl.kind === 'town'
          ? '一键快捷生成城镇街道图'
          : stl.kind === 'port'
            ? '一键快捷生成港口街道图'
            : stl.kind === 'fortress'
              ? '一键快捷生成要塞街道图'
              : '一键快捷生成城市街道图';

    const handleCreateSkeletonChild = async () => {
      if (isReadOnly || creatingChild) return;
      setCreatingChild(true);
      try {
        await createAndEnterChildNode(
          {
            entityId: stl.id,
            layer: 'settlements',
            position: [stl.position[0], stl.position[1]],
          },
          isFloorLandmark
            ? {
                title: `${stl.name}室内平面`,
                scaleKind: 'interior',
                generatorId: 'interior-floorplan',
                ...(landmarkCategory
                  ? {
                      cityBlueprint: {
                        title: stl.name,
                        stackMode: 'single' as const,
                        tiers: [{ id: 'floor-1f', zIndex: 0, label: '一层', shortCode: '1F' }],
                        landmarks: [
                          {
                            id: stl.id,
                            name: stl.name,
                            category: landmarkCategory,
                            tierId: 'floor-1f',
                            ...(landmarkSize ? { size: landmarkSize } : {}),
                          },
                        ],
                        namedStreets: [],
                      },
                    }
                  : {}),
              }
            : {
                title: `${stl.name}街道图`,
                generatorId: 'settlement-street',
              },
        );
      } finally {
        setCreatingChild(false);
      }
    };

    const handleCreateBackdropChild = async (file: File | null | undefined) => {
      if (!file || isReadOnly || creatingChild) return;
      setCreatingChild(true);
      try {
        await createAndEnterChildNode(
          {
            entityId: stl.id,
            layer: 'settlements',
            position: [stl.position[0], stl.position[1]],
          },
          {
            title: isFloorLandmark ? `${stl.name}室内详图` : `${stl.name}详图`,
            ...(isFloorLandmark ? { scaleKind: 'interior' as const } : {}),
            generatorId: 'image-backdrop',
            backdropFile: file,
          },
        );
      } finally {
        setCreatingChild(false);
      }
    };

    const shownImportance = liveImportance ?? stl.importance;

    return (
      <div className="flex flex-col gap-3.5 text-[13px] text-[var(--wms-text)]">
        {/* Hidden input for "贴入现成详图" */}
        <input
          ref={childBackdropInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/avif,.avif,image/*"
          aria-label="选择现成内部详图图片"
          className="hidden"
          onChange={(e) => {
            void handleCreateBackdropChild(e.target.files?.[0]);
            e.currentTarget.value = '';
          }}
        />

        {/* Interior Space / Child Map Drill-Down Card (enabled on both overworld AND 1F/2F/3F/B1 city landmarks!) */}
        <div className="flex flex-col gap-2 rounded-xl border border-[var(--wms-border-strong)] bg-[var(--wms-accent-soft)]/55 p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-[var(--wms-text)]">
              <Layers className="h-3.5 w-3.5 text-[var(--wms-accent)]" />
              内部空间
            </span>
            {childNode && (
              <span className="rounded-full bg-[var(--wms-surface-elevated)] px-2 py-0.5 text-[11px] font-medium text-[var(--wms-accent)]">
                {MAP_SCALE_LABELS[childNode.scaleKind]}
              </span>
            )}
          </div>

          {childNode ? (
            <>
              <div className="min-w-0">
                <div className="truncate font-semibold text-[var(--wms-text)]">
                  {childNode.title}
                </div>
                <div className="mt-0.5 text-[11px] text-[var(--wms-text-muted)]">
                  {formatScaleRatioZh(childNode.metersPerUnit)}
                  {childNode.boundaryAnchors && childNode.boundaryAnchors.length > 0
                    ? ` · 已接 ${childNode.boundaryAnchors.length} 处外部路口`
                    : ''}
                </div>
              </div>
              <button
                type="button"
                onClick={() => enterChildNode(childNode.nodeId)}
                aria-label={`潜入查看或编辑「${childNode.title}」`}
                className="inline-flex min-h-[36px] w-full items-center justify-center gap-1.5 rounded-lg bg-[var(--wms-accent)] px-3 py-1.5 text-[12px] font-medium text-[var(--wms-accent-text)] transition-opacity hover:opacity-90"
              >
                潜入查看 / 编辑
                <ArrowRight className="h-3.5 w-3.5 shrink-0" />
              </button>
              {!isReadOnly && !isFloorLandmark && (
                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    type="button"
                    onClick={() =>
                      openCityBlueprintModal({
                        mode: 'reshape-child',
                        targetSettlementId: stl.id,
                        targetChildNodeId: childNode.nodeId,
                      })
                    }
                    aria-label={`重新定制「${stl.name}」城池蓝图`}
                    className="inline-flex min-h-[32px] items-center justify-center gap-1 whitespace-nowrap rounded-lg border border-[var(--wms-border-strong)] bg-[var(--wms-surface-elevated)] px-2 py-1 text-[11.5px] font-medium text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)]"
                  >
                    <Landmark className="h-3.5 w-3.5 shrink-0 text-[var(--wms-accent)]" />
                    重新定制城池
                  </button>
                  <button
                    type="button"
                    onClick={() => rerollChildCityNode(childNode.nodeId)}
                    aria-label={`换种子重摇「${stl.name}」城池布局`}
                    className="inline-flex min-h-[32px] items-center justify-center gap-1 whitespace-nowrap rounded-lg border border-[var(--wms-border-strong)] bg-[var(--wms-surface-elevated)] px-2 py-1 text-[11.5px] font-medium text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)]"
                  >
                    <Dices className="h-3.5 w-3.5 shrink-0 text-[var(--wms-accent)]" />
                    换种子重摇
                  </button>
                </div>
              )}
            </>
          ) : isReadOnly ? (
            <p className="m-0 text-[12px] text-[var(--wms-text-muted)]">
              该地点暂未展开内部详图。
            </p>
          ) : isFloorLandmark ? (
            <div className="flex flex-col gap-1.5">
              <button
                type="button"
                disabled={creatingChild}
                onClick={() => void handleCreateSkeletonChild()}
                aria-label={`为「${stl.name}」创建内部详图`}
                className="inline-flex min-h-[36px] w-full items-center justify-center gap-1.5 rounded-lg bg-[var(--wms-accent)] px-2.5 py-1.5 text-[12px] font-medium text-[var(--wms-accent-text)] transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                <Sparkles className="h-3.5 w-3.5 shrink-0" />
                {creatingChild ? '正在创建室内平面...' : '✨ 创建内部详图（室内平面）'}
              </button>
              <button
                type="button"
                disabled={creatingChild}
                onClick={() => childBackdropInputRef.current?.click()}
                aria-label={`为「${stl.name}」贴入现成室内平面图`}
                className="inline-flex min-h-[34px] w-full items-center justify-center gap-1.5 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5 text-[12px] font-medium text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)] disabled:opacity-50"
              >
                <ImageIcon className="h-3.5 w-3.5 shrink-0 text-[var(--wms-accent)]" />
                贴入现成室内 / 详图
              </button>
            </div>
          ) : (
            <div className="flex flex-col gap-1.5">
              <button
                type="button"
                disabled={creatingChild}
                onClick={() =>
                  openCityBlueprintModal({
                    mode: 'create-child',
                    targetSettlementId: stl.id,
                  })
                }
                aria-label={`为「${stl.name}」定制生成城池或街道图`}
                className="inline-flex min-h-[36px] w-full items-center justify-center gap-1.5 rounded-lg bg-[var(--wms-accent)] px-2.5 py-1.5 text-[12px] font-semibold text-[var(--wms-accent-text)] transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                <Landmark className="h-3.5 w-3.5 shrink-0" />
                定制生成城池 / 街道图
              </button>
              <button
                type="button"
                disabled={creatingChild}
                onClick={() => void handleCreateSkeletonChild()}
                aria-label={`为「${stl.name}」自动生成街道图并承接外部路口`}
                className="inline-flex min-h-[34px] w-full items-center justify-center gap-1.5 rounded-lg border border-[var(--wms-border-strong)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5 text-[12px] font-medium text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)] disabled:opacity-50"
              >
                <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--wms-accent)]" />
                {creatingChild ? '正在生成街道图...' : streetMapCtaLabel}
              </button>
              <button
                type="button"
                disabled={creatingChild}
                onClick={() => childBackdropInputRef.current?.click()}
                aria-label={`为「${stl.name}」贴入现成城图或详图图片`}
                className="inline-flex min-h-[32px] w-full items-center justify-center gap-1.5 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--wms-text-muted)] transition-colors hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)] disabled:opacity-50"
              >
                <ImageIcon className="h-3.5 w-3.5 shrink-0 text-[var(--wms-accent)]" />
                贴入现成城图 / 详图
              </button>
            </div>
          )}
        </div>

        {/* RPG Landmark Category Badge & Floor Tag */}
        {(landmarkMeta || isFromZLayer) && (
          <div className="flex flex-wrap items-center justify-between gap-1.5 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] px-2.5 py-2 text-[11.5px]">
            {landmarkMeta ? (
              <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--wms-text)]">
                <span className="inline-flex h-5 min-w-[24px] items-center justify-center rounded-md bg-[var(--wms-accent-soft)] px-1 text-[10.5px] font-bold text-[var(--wms-accent)]">
                  {landmarkMeta.badgeText}
                </span>
                <span>{landmarkMeta.labelZh}</span>
                {landmarkSizeLabel && (
                  <span className="rounded bg-[var(--wms-surface-elevated)] px-1.5 py-0.5 text-[10px] font-normal text-[var(--wms-text-muted)]">
                    {landmarkSizeLabel}
                  </span>
                )}
              </span>
            ) : (
              <span className="text-[var(--wms-text-muted)]">独立立体层地标</span>
            )}
            {isFromZLayer && (
              <span className="rounded-full bg-[var(--wms-surface-elevated)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--wms-accent)]">
                {activeZLayer.label}
              </span>
            )}
          </div>
        )}

        <div className="flex flex-col gap-1">
          <label className="text-[var(--wms-text-muted)]">聚落名称</label>
          <DebouncedTextInput
            disabled={isReadOnly}
            value={stl.name}
            ariaLabel="聚落名称"
            onCommit={(nextName) => {
              if (nextName !== stl.name) {
                patchSettlement({ name: nextName }, `重命名聚落为「${nextName}」`);
              }
            }}
            className="rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5 text-[13px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)] disabled:opacity-70"
          />
        </div>

        <div className="grid grid-cols-2 gap-2">
          <div className="flex min-w-0 flex-col gap-1">
            <label className="text-[var(--wms-text-muted)]">类型规模</label>
            <select
              disabled={isReadOnly}
              value={stl.kind}
              onChange={(e) => {
                const nextKind = e.target.value as SettlementKind;
                if (nextKind !== stl.kind) {
                  patchSettlement({ kind: nextKind });
                }
              }}
              className="w-full min-w-0 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2 py-1.5 text-[13px] text-[var(--wms-text)] outline-none"
            >
              {ALL_SETTLEMENT_KINDS.map((k) => (
                <option key={k} value={k}>
                  {SETTLEMENT_KIND_LABELS[k]}
                </option>
              ))}
            </select>
          </div>

          <div className="flex min-w-0 flex-col gap-1">
            <label className="text-[var(--wms-text-muted)]">当前状态</label>
            <select
              disabled={isReadOnly}
              value={stl.status}
              onChange={(e) => {
                const nextStatus = e.target.value as SettlementStatus;
                if (nextStatus !== stl.status) {
                  patchSettlement({ status: nextStatus }, `变更「${stl.name}」状态`);
                }
              }}
              className="w-full min-w-0 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2 py-1.5 text-[13px] text-[var(--wms-text)] outline-none"
            >
              {ALL_SETTLEMENT_STATUSES.map((st) => (
                <option key={st} value={st}>
                  {SETTLEMENT_STATUS_LABELS[st]}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="flex flex-col gap-1">
          <label className="text-[var(--wms-text-muted)]">归属势力</label>
          <select
            disabled={isReadOnly}
            value={stl.realmId ?? ''}
            onChange={(e) => {
              const nextRealmId = e.target.value || null;
              if (nextRealmId !== (stl.realmId ?? null)) {
                patchSettlement({ realmId: nextRealmId });
              }
            }}
            className="rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2 py-1.5 text-[13px] text-[var(--wms-text)] outline-none"
          >
            <option value="">中立 / 无归属</option>
            {doc.layers.realms.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <div className="flex min-w-0 flex-col gap-1">
            <label className="text-[var(--wms-text-muted)]">人口估算</label>
            <DebouncedNumberInput
              min={0}
              step={500}
              disabled={isReadOnly}
              value={stl.population}
              placeholder="选填"
              ariaLabel="人口估算"
              onCommit={(nextPop) => {
                if (nextPop !== stl.population) {
                  patchSettlement({ population: nextPop }, `更新「${stl.name}」人口`);
                }
              }}
              className="w-full min-w-0 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5 font-mono text-[13px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
            />
          </div>

          <div className="flex min-w-0 flex-col gap-1">
            <label className="text-[var(--wms-text-muted)]">
              地标权重（{shownImportance}）
            </label>
            <CommitRangeInput
              min={1}
              max={5}
              step={1}
              disabled={isReadOnly}
              value={stl.importance}
              onLiveChange={(v) => setLiveImportance(v)}
              onCommit={(nextImp) => {
                setLiveImportance(null);
                if (nextImp !== stl.importance) {
                  patchSettlement({ importance: nextImp }, `调整「${stl.name}」地标权重`);
                }
              }}
              className="wms-range mt-2"
            />
          </div>
        </div>

        <div className="flex flex-col gap-1">
          <label className="text-[var(--wms-text-muted)]">
            {isFloorLandmark ? '跑团场景简介' : '世界观简介'}
          </label>
          <DebouncedTextArea
            rows={3}
            disabled={isReadOnly}
            value={stl.summary ?? ''}
            placeholder={
              isFloorLandmark
                ? '记录这座地标的氛围、关键 NPC、暗门或跑团剧情线索...'
                : '记录这座城镇的历史、特产或当前局势...'
            }
            ariaLabel={isFloorLandmark ? '地标跑团简介' : '聚落世界观简介'}
            onCommit={(nextSummary) => {
              if (nextSummary !== (stl.summary ?? '')) {
                patchSettlement({ summary: nextSummary }, `更新「${stl.name}」简介`);
              }
            }}
            className="rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5 text-[13px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
          />
        </div>

        <div className="flex items-center justify-between gap-2 pt-1">
          <button
            type="button"
            onClick={() => focusEntity('settlements', stl.id, { zoom: 1.8, animate: true })}
            className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-3 py-2 text-[13px] hover:bg-[var(--wms-surface-hover)]"
          >
            <Crosshair className="h-3.5 w-3.5" />
            定位居中
          </button>
          {!isReadOnly && (
            <button
              type="button"
              onClick={() => {
                if (isFromZLayer) {
                  removeActiveZLayerSettlement(stl.id);
                } else {
                  runMutation(
                    {
                      type: 'settlement:remove',
                      id: stl.id,
                      removeConnectedRoutes: false,
                    },
                    { actor: 'user', summary: `移除聚落「${stl.name}」` },
                  );
                }
                setSelection(null);
                showToast(`已移除聚落「${stl.name}」`, 'info');
              }}
              aria-label={`删除聚落「${stl.name}」`}
              className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-transparent bg-[var(--wms-danger-soft)] px-3 py-2 text-[13px] font-medium text-[var(--wms-danger)] hover:opacity-90"
            >
              <Trash2 className="h-3.5 w-3.5" />
              删除
            </button>
          )}
        </div>

        <ExtensionsEditor
          extensions={stl.extensions}
          readOnly={isReadOnly}
          onSave={(ext) => {
            patchSettlement({ extensions: ext }, `更新「${stl.name}」扩展数据`);
            showToast('已保存扩展数据', 'success');
          }}
        />

        <LocationBriefingSection studio={studio} layer="settlements" entityId={stl.id} />
      </div>
    );
  }

  /* ---- 2. Route & Monumental Street / Bridge Inspector ---- */
  if (selection.layer === 'routes') {
    if (selection.entityId.startsWith(MONUMENTAL_STREET_SELECTION_PREFIX)) {
      const streetId = selection.entityId.slice(MONUMENTAL_STREET_SELECTION_PREFIX.length);
      const street = scene.streetLayout?.streets?.find((s) => s.id === streetId);
      if (!street) {
        return (
          <div className="py-6 text-center text-[13px] text-[var(--wms-text-muted)]">
            该奇观通道已不存在。
          </div>
        );
      }

      const styleLabel =
        street.style === 'monumental_bridge'
          ? '奇观拱桥'
          : street.style === 'viaduct'
            ? '高架长廊'
            : '宏伟大路';
      const styleBadgeClass =
        street.style === 'monumental_bridge'
          ? 'border-amber-500/40 bg-amber-500/15 text-amber-800 dark:text-amber-200'
          : street.style === 'viaduct'
            ? 'border-sky-500/40 bg-sky-500/15 text-sky-800 dark:text-sky-200'
            : 'border-stone-500/40 bg-stone-500/15 text-stone-800 dark:text-stone-200';
      const isElevated =
        Boolean(street.elevated) ||
        street.style === 'monumental_bridge' ||
        street.style === 'viaduct';
      const metersPerUnit = scene.streetLayout?.metersPerUnit ?? 2;
      let totalUnits = 0;
      for (let i = 1; i < street.points.length; i += 1) {
        totalUnits += Math.hypot(
          street.points[i][0] - street.points[i - 1][0],
          street.points[i][1] - street.points[i - 1][1],
        );
      }
      const approxLenM = Math.round(totalUnits * metersPerUnit);
      const approxWidthM = Math.round(street.width * metersPerUnit);
      const midPt = street.points[Math.floor(street.points.length / 2)] ?? [scene.width * 0.5, scene.height * 0.5];

      return (
        <div
          data-testid="monumental-street-inspector"
          className="flex flex-col gap-3.5 text-[13px] text-[var(--wms-text)]"
        >
          <div className="flex flex-col gap-2 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] p-3">
            <div className="flex flex-wrap items-center gap-1.5">
              <span
                className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-semibold ${styleBadgeClass}`}
              >
                {styleLabel}
              </span>
              {isElevated && (
                <span className="inline-flex items-center rounded-md border border-[var(--wms-border-strong)] bg-[var(--wms-accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--wms-accent)]">
                  高架跨越
                </span>
              )}
            </div>
            <h3 className="m-0 text-[16px] font-bold leading-snug text-[var(--wms-text)]">
              {street.name?.trim() || styleLabel}
            </h3>
          </div>

          {(street.connectsFrom || street.connectsTo) && (
            <div className="flex flex-col gap-1.5 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] p-3">
              <span className="text-[11px] font-medium text-[var(--wms-text-muted)]">
                连通区域
              </span>
              <div className="flex flex-wrap items-center gap-1.5 text-[12px] font-semibold text-[var(--wms-text)]">
                <span className="rounded-md bg-[var(--wms-accent-soft)] px-2 py-0.5 text-[var(--wms-accent)]">
                  {street.connectsFrom || '城区一端'}
                </span>
                <ArrowLeftRight className="h-3.5 w-3.5 shrink-0 text-[var(--wms-text-muted)]" />
                <span className="rounded-md bg-[var(--wms-accent-soft)] px-2 py-0.5 text-[var(--wms-accent)]">
                  {street.connectsTo || '城区另一端'}
                </span>
              </div>
            </div>
          )}

          <div className="grid grid-cols-2 gap-2">
            <div className="rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface)] px-2.5 py-2">
              <div className="text-[10px] text-[var(--wms-text-muted)]">估算跨度</div>
              <div className="mt-0.5 text-[13px] font-semibold">
                {approxLenM > 0 ? `约 ${approxLenM} m` : '—'}
              </div>
            </div>
            <div className="rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface)] px-2.5 py-2">
              <div className="text-[10px] text-[var(--wms-text-muted)]">估算宽度</div>
              <div className="mt-0.5 text-[13px] font-semibold">
                {approxWidthM > 0 ? `约 ${approxWidthM} m` : '—'}
              </div>
            </div>
          </div>

          <div className="flex flex-col gap-1.5 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] p-3">
            <span className="text-[11px] font-medium text-[var(--wms-text-muted)]">
              建筑与场景简介
            </span>
            <p className="m-0 whitespace-pre-wrap text-[12.5px] leading-relaxed text-[var(--wms-text)]">
              {street.summary?.trim() || '暂无更多文字记录。'}
            </p>
          </div>

          <button
            type="button"
            onClick={() => {
              const next = focusPointInViewport(
                midPt,
                Math.max(studio.viewport.scale, 1.35),
                studio.viewport.viewportWidth,
                studio.viewport.viewportHeight,
              );
              studio.setViewportDirect(next);
            }}
            className="flex h-8 items-center justify-center gap-1.5 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface)] text-[12px] font-medium text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)]"
          >
            <Crosshair className="h-3.5 w-3.5" />
            定位居中
          </button>
        </div>
      );
    }

    const zRoute = isNonSurfaceZLayer
      ? (activeZLayer.routes ?? []).find((r) => r.id === selection.entityId)
      : undefined;
    const rte =
      zRoute ?? doc.layers.routes.find((r) => r.id === selection.entityId);
    const isRouteFromZLayer = Boolean(zRoute);

    if (!rte) {
      return (
        <div className="py-6 text-center text-[13px] text-[var(--wms-text-muted)]">
          该路线已不存在。
        </div>
      );
    }

    const updateRoute = (
      patch: Partial<typeof rte>,
      summary?: string,
    ) => {
      if (isRouteFromZLayer) {
        upsertActiveZLayerRoute({ ...rte, ...patch });
        return;
      }
      runMutation(
        { type: 'route:update', id: rte.id, patch },
        { actor: 'user', summary },
      );
    };

    const fromName = rte.fromId
      ? doc.layers.settlements.find((s) => s.id === rte.fromId)?.name
      : null;
    const toName = rte.toId
      ? doc.layers.settlements.find((s) => s.id === rte.toId)?.name
      : null;

    return (
      <div className="flex flex-col gap-3.5 text-[13px] text-[var(--wms-text)]">
        {isRouteFromZLayer && (
          <div className="rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface)] px-2.5 py-1.5 text-[11px] text-[var(--wms-text-muted)]">
            归属立体层：<strong>{activeZLayer.label}</strong>（独立于地表层）
          </div>
        )}
        <div className="flex flex-col gap-1">
          <label className="text-[var(--wms-text-muted)]">路线名称</label>
          <DebouncedTextInput
            disabled={isReadOnly}
            value={rte.name}
            ariaLabel="路线名称"
            onCommit={(nextName) => {
              if (nextName !== rte.name) {
                updateRoute({ name: nextName }, `重命名路线为「${nextName}」`);
              }
            }}
            className="rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5 text-[13px] outline-none focus:border-[var(--wms-accent)]"
          />
        </div>

        <div className="grid grid-cols-2 gap-2">
          <div className="flex min-w-0 flex-col gap-1">
            <label className="text-[var(--wms-text-muted)]">线路类型</label>
            <select
              disabled={isReadOnly}
              value={rte.kind}
              onChange={(e) => {
                const nextKind = e.target.value as RouteKind;
                if (nextKind !== rte.kind) {
                  updateRoute({ kind: nextKind });
                }
              }}
              className="w-full min-w-0 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2 py-1.5 text-[13px] outline-none"
            >
              {ALL_ROUTE_KINDS.map((k) => (
                <option key={k} value={k}>
                  {ROUTE_KIND_LABELS[k]}
                </option>
              ))}
            </select>
          </div>

          <div className="flex min-w-0 flex-col gap-1">
            <label className="text-[var(--wms-text-muted)]">运营状态</label>
            <select
              disabled={isReadOnly}
              value={rte.status}
              onChange={(e) => {
                const nextStatus = e.target.value as RouteStatus;
                if (nextStatus !== rte.status) {
                  updateRoute({ status: nextStatus }, `调整路线「${rte.name}」状态`);
                }
              }}
              className="w-full min-w-0 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2 py-1.5 text-[13px] outline-none"
            >
              {ALL_ROUTE_STATUSES.map((st) => (
                <option key={st} value={st}>
                  {ROUTE_STATUS_LABELS[st]}
                </option>
              ))}
            </select>
          </div>
        </div>

        {(fromName || toName) && (
          <div className="rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-3 py-2 text-[13px] text-[var(--wms-text-muted)]">
            连接端点：{fromName ?? '起点'} → {toName ?? '终点'}
          </div>
        )}

        {!isReadOnly && !isRouteFromZLayer && (
          <div className="rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface)] px-2.5 py-2 text-[11.5px] leading-relaxed text-[var(--wms-text-muted)]">
            共 <strong className="font-mono text-[var(--wms-text)]">{rte.waypoints.length}</strong>{' '}
            个路径点：画布上可<strong>拖圆点改弯曲</strong>、<strong>点/拖「+」加弯点</strong>、
            <strong>右键点中间拐点删除</strong>。
          </div>
        )}

        <div className="flex flex-col gap-1">
          <label className="text-[var(--wms-text-muted)]">线路说明</label>
          <DebouncedTextArea
            rows={3}
            disabled={isReadOnly}
            value={rte.summary ?? ''}
            placeholder="记录通行物资、工期或中断原因..."
            ariaLabel="线路说明"
            onCommit={(nextSummary) => {
              if (nextSummary !== (rte.summary ?? '')) {
                updateRoute({ summary: nextSummary }, `更新路线「${rte.name}」说明`);
              }
            }}
            className="rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5 text-[13px] outline-none focus:border-[var(--wms-accent)]"
          />
        </div>

        <div className="flex items-center gap-2 pt-1">
          <button
            type="button"
            onClick={() => focusEntity('routes', rte.id, { animate: true })}
            className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-3 py-2 text-[13px] hover:bg-[var(--wms-surface-hover)]"
          >
            <Crosshair className="h-3.5 w-3.5" />
            全线居中
          </button>
          {!isReadOnly && (
            <button
              type="button"
              onClick={() => {
                if (isRouteFromZLayer) {
                  removeActiveZLayerRoute(rte.id);
                } else {
                  runMutation(
                    { type: 'route:remove', id: rte.id },
                    { actor: 'user', summary: `拆除路线「${rte.name}」` },
                  );
                }
                setSelection(null);
                showToast(`已移除路线「${rte.name}」`, 'info');
              }}
              aria-label={`删除路线「${rte.name}」`}
              className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-[var(--wms-danger-soft)] px-3 py-2 text-[13px] font-medium text-[var(--wms-danger)]"
            >
              <Trash2 className="h-3.5 w-3.5" />
              删除
            </button>
          )}
        </div>

        <ExtensionsEditor
          extensions={rte.extensions}
          readOnly={isReadOnly}
          onSave={(ext) => {
            updateRoute({ extensions: ext }, `更新路线「${rte.name}」扩展数据`);
            showToast('已保存扩展数据', 'success');
          }}
        />
      </div>
    );
  }

  /* ---- 3. Realm Inspector ---- */
  if (selection.layer === 'realms') {
    const realm = doc.layers.realms.find((r) => r.id === selection.entityId);
    if (!realm) {
      return (
        <div className="py-6 text-center text-[13px] text-[var(--wms-text-muted)]">
          该势力已解散。
        </div>
      );
    }

    const realmSettlements = doc.layers.settlements.filter(
      (s) => s.realmId === realm.id,
    );

    return (
      <div className="flex flex-col gap-3.5 text-[13px] text-[var(--wms-text)]">
        <div className="flex flex-col gap-1">
          <label className="text-[var(--wms-text-muted)]">势力名称</label>
          <DebouncedTextInput
            disabled={isReadOnly}
            value={realm.name}
            ariaLabel="势力名称"
            onCommit={(nextName) => {
              if (nextName !== realm.name) {
                runMutation(
                  { type: 'realm:update', id: realm.id, patch: { name: nextName } },
                  { actor: 'user', summary: `重命名势力为「${nextName}」` },
                );
              }
            }}
            className="rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5 text-[13px] outline-none focus:border-[var(--wms-accent)]"
          />
        </div>

        <div className="grid grid-cols-2 gap-2">
          <div className="flex min-w-0 flex-col gap-1">
            <label className="text-[var(--wms-text-muted)]">政体类型</label>
            <select
              disabled={isReadOnly}
              value={realm.type}
              onChange={(e) => {
                const nextType = e.target.value as RealmType;
                if (nextType !== realm.type) {
                  runMutation(
                    {
                      type: 'realm:update',
                      id: realm.id,
                      patch: { type: nextType },
                    },
                    { actor: 'user' },
                  );
                }
              }}
              className="w-full min-w-0 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2 py-1.5 text-[13px] outline-none"
            >
              {ALL_REALM_TYPES.map((t) => (
                <option key={t} value={t}>
                  {REALM_TYPE_LABELS[t]}
                </option>
              ))}
            </select>
          </div>

          <div className="flex min-w-0 flex-col gap-1">
            <label className="text-[var(--wms-text-muted)]">首都聚落</label>
            <select
              disabled={isReadOnly}
              value={realm.capitalId ?? ''}
              onChange={(e) => {
                const nextCapitalId = e.target.value || null;
                if (nextCapitalId !== (realm.capitalId ?? null)) {
                  runMutation(
                    {
                      type: 'realm:update',
                      id: realm.id,
                      patch: { capitalId: nextCapitalId },
                    },
                    { actor: 'user' },
                  );
                }
              }}
              className="w-full min-w-0 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2 py-1.5 text-[13px] outline-none"
            >
              <option value="">暂未指定</option>
              {(realmSettlements.length > 0 ? realmSettlements : doc.layers.settlements).map(
                (s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ),
              )}
            </select>
          </div>
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between">
            <label className="text-[var(--wms-text-muted)]">疆域代表色</label>
            <DebouncedColorInput
              disabled={isReadOnly}
              value={realm.color}
              ariaLabel="自定义势力颜色"
              onCommit={(nextColor) => {
                if (nextColor.toLowerCase() !== realm.color.toLowerCase()) {
                  runMutation(
                    { type: 'realm:update', id: realm.id, patch: { color: nextColor } },
                    { actor: 'user', summary: `调整势力「${realm.name}」配色` },
                  );
                }
              }}
              className="h-7 w-10 cursor-pointer rounded border border-[var(--wms-border)] bg-transparent"
            />
          </div>
          <div className="flex flex-wrap gap-1.5">
            {REALM_COLOR_PALETTE.slice(0, 10).map((swatch) => (
              <button
                key={swatch}
                type="button"
                disabled={isReadOnly}
                aria-label={`选择颜色 ${swatch}`}
                onClick={() => {
                  if (swatch.toLowerCase() !== realm.color.toLowerCase()) {
                    runMutation(
                      { type: 'realm:update', id: realm.id, patch: { color: swatch } },
                      { actor: 'user', summary: `调整势力「${realm.name}」配色` },
                    );
                  }
                }}
                className={`h-6 w-6 rounded-full border-2 transition-transform hover:scale-110 ${
                  realm.color.toLowerCase() === swatch.toLowerCase()
                    ? 'border-[var(--wms-text)]'
                    : 'border-transparent'
                }`}
                style={{ backgroundColor: swatch }}
              />
            ))}
          </div>
        </div>

        <div className="flex flex-col gap-1">
          <label className="text-[var(--wms-text-muted)]">势力设定</label>
          <DebouncedTextArea
            rows={3}
            disabled={isReadOnly}
            value={realm.summary ?? ''}
            placeholder="记录政权背景、外交关系与文化特征..."
            ariaLabel="势力设定"
            onCommit={(nextSummary) => {
              if (nextSummary !== (realm.summary ?? '')) {
                runMutation(
                  { type: 'realm:update', id: realm.id, patch: { summary: nextSummary } },
                  { actor: 'user', summary: `更新势力「${realm.name}」设定` },
                );
              }
            }}
            className="rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5 text-[13px] outline-none focus:border-[var(--wms-accent)]"
          />
        </div>

        <div className="flex flex-col gap-2 pt-1">
          {!isReadOnly && (
            <button
              type="button"
              onClick={() => {
                updateToolSettings({ realmBrushTargetId: realm.id });
                setActiveTool('realm');
                showToast(`已切换势力画笔至「${realm.name}」`, 'info');
              }}
              className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-[var(--wms-accent-soft)] px-3 py-2 text-[13px] font-medium text-[var(--wms-accent)] hover:opacity-90"
            >
              <Paintbrush className="h-3.5 w-3.5" />
              用势力画笔扩划疆域
            </button>
          )}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => focusEntity('realms', realm.id, { animate: true })}
              className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-3 py-2 text-[13px] hover:bg-[var(--wms-surface-hover)]"
            >
              <Crosshair className="h-3.5 w-3.5" />
              聚焦疆域
            </button>
            {!isReadOnly && (
              <button
                type="button"
                onClick={() => {
                  runMutation(
                    { type: 'realm:remove', id: realm.id, reassignToRealmId: null },
                    { actor: 'user', summary: `解散势力「${realm.name}」` },
                  );
                  setSelection(null);
                  showToast(`已解散势力「${realm.name}」`, 'info');
                }}
                className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-[var(--wms-danger-soft)] px-3 py-2 text-[13px] font-medium text-[var(--wms-danger)]"
              >
                <Trash2 className="h-3.5 w-3.5" />
                解散
              </button>
            )}
          </div>
        </div>

        <ExtensionsEditor
          extensions={realm.extensions}
          readOnly={isReadOnly}
          onSave={(ext) => {
            runMutation(
              { type: 'realm:update', id: realm.id, patch: { extensions: ext } },
              { actor: 'user', summary: `更新势力「${realm.name}」扩展数据` },
            );
            showToast('已保存扩展数据', 'success');
          }}
        />

        <LocationBriefingSection studio={studio} layer="realms" entityId={realm.id} />
      </div>
    );
  }

  /* ---- 3.5 Province Inspector (Secondary Administrative Division & Live Realm Transfer) ---- */
  if (selection.layer === 'provinces') {
    const prov = (doc.layers.provinces ?? []).find(
      (p) => p.id === selection.entityId,
    );
    if (!prov) {
      return (
        <div className="py-6 text-center text-[13px] text-[var(--wms-text-muted)]">
          该行省已不存在。
        </div>
      );
    }

    const parentRealm = prov.realmId
      ? doc.layers.realms.find((r) => r.id === prov.realmId) ?? null
      : null;
    const effectiveColor = prov.color ?? parentRealm?.color ?? '#64748b';
    const transferDirty = transferRealmDraft !== (prov.realmId ?? '');

    const handleTransferRealm = () => {
      if (isReadOnly || !transferDirty) return;
      const targetId = transferRealmDraft || null;
      const targetRealm = targetId
        ? doc.layers.realms.find((r) => r.id === targetId) ?? null
        : null;
      runMutation(
        {
          type: 'province:transferRealm',
          id: prov.id,
          targetRealmId: targetId,
          syncRealmGeometry: true,
        },
        {
          actor: 'user',
          summary: targetRealm
            ? `将行省「${prov.name}」划转至「${targetRealm.name}」`
            : `将行省「${prov.name}」设为独立无主行省`,
        },
      );
      showToast(
        targetRealm
          ? `已将行省「${prov.name}」划转给「${targetRealm.name}」（可 Ctrl+Z 撤销）`
          : `已将行省「${prov.name}」转为独立无主行省`,
        'success',
      );
    };

    return (
      <div className="flex flex-col gap-3.5 text-[13px] text-[var(--wms-text)]">
        {/* Province Name */}
        <div className="flex flex-col gap-1">
          <label className="text-[var(--wms-text-muted)]">行省名称</label>
          <DebouncedTextInput
            disabled={isReadOnly}
            value={prov.name}
            ariaLabel="行省名称"
            onCommit={(nextName) => {
              const trimmed = nextName.trim();
              if (trimmed && trimmed !== prov.name) {
                runMutation(
                  { type: 'province:update', id: prov.id, patch: { name: trimmed } },
                  { actor: 'user', summary: `重命名行省为「${trimmed}」` },
                );
              }
            }}
            className="rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5 text-[13px] outline-none focus:border-[var(--wms-accent)] disabled:opacity-70"
          />
        </div>

        {/* Living Map Core Action: Transfer Province to Another Realm */}
        <div className="flex flex-col gap-2 rounded-xl border border-[var(--wms-border-strong)] bg-[var(--wms-accent-soft)]/50 p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-[var(--wms-text)]">
              <ArrowLeftRight className="h-3.5 w-3.5 text-[var(--wms-accent)]" />
              划转给其他国家
            </span>
            <span className="inline-flex max-w-[130px] items-center gap-1 rounded-full bg-[var(--wms-surface-elevated)] px-2 py-0.5 text-[11px] font-medium text-[var(--wms-text-muted)]">
              {parentRealm && (
                <span
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{ backgroundColor: parentRealm.color }}
                />
              )}
              <span className="truncate">{parentRealm ? parentRealm.name : '独立无主'}</span>
            </span>
          </div>

          <select
            disabled={isReadOnly}
            aria-label="选择划转目标国家"
            value={transferRealmDraft}
            onChange={(e) => setTransferRealmDraft(e.target.value)}
            className="w-full rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2 py-1.5 text-[13px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
          >
            <option value="">无主 / 独立行省</option>
            {doc.layers.realms.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>

          {!isReadOnly && (
            <button
              type="button"
              disabled={!transferDirty}
              onClick={handleTransferRealm}
              aria-label="确认将行省划转给所选国家"
              className="inline-flex min-h-[34px] w-full items-center justify-center gap-1.5 rounded-lg bg-[var(--wms-accent)] px-3 py-1.5 text-[12.5px] font-semibold text-[var(--wms-accent-text)] transition-opacity hover:opacity-90 disabled:opacity-45"
            >
              <ArrowLeftRight className="h-3.5 w-3.5 shrink-0" />
              {transferDirty ? '确认划转归属' : '选择不同国家以划转'}
            </button>
          )}
        </div>

        {/* Province Color Swatches */}
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <label className="text-[var(--wms-text-muted)]">行省配色</label>
            <div className="flex items-center gap-1.5">
              {prov.color && !isReadOnly && (
                <button
                  type="button"
                  onClick={() => {
                    runMutation(
                      { type: 'province:update', id: prov.id, patch: { color: undefined } },
                      { actor: 'user', summary: `恢复行省「${prov.name}」默认国色` },
                    );
                  }}
                  title="恢复自动沿用所属国家同色系"
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-1.5 py-0.5 text-[11px] text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]"
                >
                  <RotateCcw className="h-3 w-3" />
                  随国色
                </button>
              )}
              <DebouncedColorInput
                disabled={isReadOnly}
                value={effectiveColor}
                ariaLabel="自定义行省颜色"
                onCommit={(nextColor) => {
                  if (nextColor.toLowerCase() !== (prov.color ?? '').toLowerCase()) {
                    runMutation(
                      { type: 'province:update', id: prov.id, patch: { color: nextColor } },
                      { actor: 'user', summary: `调整行省「${prov.name}」配色` },
                    );
                  }
                }}
                className="h-7 w-10 cursor-pointer rounded border border-[var(--wms-border)] bg-transparent"
              />
            </div>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {REALM_COLOR_PALETTE.slice(0, 10).map((swatch) => (
              <button
                key={swatch}
                type="button"
                disabled={isReadOnly}
                aria-label={`选择行省颜色 ${swatch}`}
                onClick={() => {
                  if (swatch.toLowerCase() !== (prov.color ?? '').toLowerCase()) {
                    runMutation(
                      { type: 'province:update', id: prov.id, patch: { color: swatch } },
                      { actor: 'user', summary: `调整行省「${prov.name}」配色` },
                    );
                  }
                }}
                className={`h-6 w-6 rounded-full border-2 transition-transform hover:scale-110 ${
                  effectiveColor.toLowerCase() === swatch.toLowerCase()
                    ? 'border-[var(--wms-text)]'
                    : 'border-transparent'
                }`}
                style={{ backgroundColor: swatch }}
              />
            ))}
          </div>
        </div>

        {/* Lock Protection Toggle */}
        <button
          type="button"
          disabled={isReadOnly}
          aria-pressed={Boolean(prov.locked)}
          onClick={() => {
            const nextLocked = !prov.locked;
            runMutation(
              { type: 'province:update', id: prov.id, patch: { locked: nextLocked } },
              {
                actor: 'user',
                summary: `${nextLocked ? '锁定' : '解锁'}行省「${prov.name}」`,
              },
            );
            showToast(
              nextLocked
                ? `已锁定行省「${prov.name}」，AI 识图与重叠扣减不会修改其边界`
                : `已解锁行省「${prov.name}」`,
              'info',
            );
          }}
          className={`flex min-h-[36px] items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-[12.5px] transition-colors disabled:opacity-55 ${
            prov.locked
              ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)] font-medium text-[var(--wms-accent)]'
              : 'border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] text-[var(--wms-text)] hover:bg-[var(--wms-surface-hover)]'
          }`}
        >
          <span className="inline-flex items-center gap-1.5">
            {prov.locked ? (
              <Lock className="h-3.5 w-3.5 shrink-0" />
            ) : (
              <Unlock className="h-3.5 w-3.5 shrink-0 text-[var(--wms-text-muted)]" />
            )}
            <span>{prov.locked ? '边界已锁定保护' : '边界未锁定'}</span>
          </span>
          <span className="text-[11px] opacity-80">
            {prov.locked ? '点击解锁' : '点击锁定'}
          </span>
        </button>

        {/* Province Notes */}
        <div className="flex flex-col gap-1">
          <label className="text-[var(--wms-text-muted)]">行省备注</label>
          <DebouncedTextArea
            rows={3}
            disabled={isReadOnly}
            value={prov.notes ?? ''}
            placeholder="记录总督、物产、驻军或行政沿革..."
            ariaLabel="行省备注"
            onCommit={(nextNotes) => {
              if (nextNotes !== (prov.notes ?? '')) {
                runMutation(
                  { type: 'province:update', id: prov.id, patch: { notes: nextNotes } },
                  { actor: 'user', summary: `更新行省「${prov.name}」备注` },
                );
              }
            }}
            className="rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5 text-[13px] outline-none focus:border-[var(--wms-accent)]"
          />
        </div>

        {/* Actions */}
        <div className="flex flex-col gap-2 pt-1">
          {!isReadOnly && (
            <button
              type="button"
              onClick={() => {
                updateToolSettings({
                  territoryEditTarget: 'province',
                  provinceBrushTargetId: prov.id,
                  provinceParentRealmId: prov.realmId ?? null,
                });
                setActiveTool('realm');
                showToast(`已切换行省圈地画笔至「${prov.name}」`, 'info');
              }}
              className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-[var(--wms-accent-soft)] px-3 py-2 text-[13px] font-medium text-[var(--wms-accent)] hover:opacity-90"
            >
              <Paintbrush className="h-3.5 w-3.5" />
              用圈地工具扩划行省边界
            </button>
          )}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => focusEntity('provinces', prov.id, { animate: true })}
              className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-3 py-2 text-[13px] hover:bg-[var(--wms-surface-hover)]"
            >
              <Crosshair className="h-3.5 w-3.5" />
              聚焦行省
            </button>
            {!isReadOnly && (
              <button
                type="button"
                onClick={() => {
                  runMutation(
                    { type: 'province:remove', id: prov.id },
                    { actor: 'user', summary: `删除行省「${prov.name}」` },
                  );
                  setSelection(null);
                  showToast(`已删除行省「${prov.name}」`, 'info');
                }}
                aria-label={`删除行省「${prov.name}」`}
                className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-[var(--wms-danger-soft)] px-3 py-2 text-[13px] font-medium text-[var(--wms-danger)]"
              >
                <Trash2 className="h-3.5 w-3.5" />
                删除
              </button>
            )}
          </div>
        </div>

        <ExtensionsEditor
          extensions={prov.extensions}
          readOnly={isReadOnly}
          onSave={(ext) => {
            runMutation(
              { type: 'province:update', id: prov.id, patch: { extensions: ext } },
              { actor: 'user', summary: `更新行省「${prov.name}」扩展数据` },
            );
            showToast('已保存扩展数据', 'success');
          }}
        />
      </div>
    );
  }

  /* ---- 4. Annotation Inspector ---- */
  if (selection.layer === 'annotations') {
    const zAnn = isNonSurfaceZLayer
      ? (activeZLayer.annotations ?? []).find((a) => a.id === selection.entityId)
      : undefined;
    const ann =
      zAnn ?? doc.layers.annotations.find((a) => a.id === selection.entityId);
    const isAnnFromZLayer = Boolean(zAnn);

    if (!ann) {
      return (
        <div className="py-6 text-center text-[13px] text-[var(--wms-text-muted)]">
          该标注已移除。
        </div>
      );
    }

    const updateAnn = (patch: Partial<typeof ann>, summary?: string) => {
      if (isAnnFromZLayer) {
        upsertActiveZLayerAnnotation({ ...ann, ...patch });
        return;
      }
      runMutation(
        {
          type: 'annotation:upsert',
          annotation: {
            ...ann,
            ...patch,
          },
        },
        { actor: 'user', summary },
      );
    };

    return (
      <div className="flex flex-col gap-3.5 text-[13px] text-[var(--wms-text)]">
        {isAnnFromZLayer && (
          <div className="rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface)] px-2.5 py-1.5 text-[11px] text-[var(--wms-text-muted)]">
            归属立体层：<strong>{activeZLayer.label}</strong>（独立于地表层）
          </div>
        )}
        <div className="flex flex-col gap-1">
          <label className="text-[var(--wms-text-muted)]">标注文字</label>
          <DebouncedTextInput
            disabled={isReadOnly}
            value={ann.text}
            ariaLabel="标注文字"
            onCommit={(nextText) => {
              if (nextText !== ann.text) {
                updateAnn({ text: nextText }, `修改标注文字为「${nextText}」`);
              }
            }}
            className="rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5 text-[13px] outline-none focus:border-[var(--wms-accent)]"
          />
        </div>

        <div className="grid grid-cols-2 gap-2">
          <div className="flex min-w-0 flex-col gap-1">
            <label className="text-[var(--wms-text-muted)]">标注类型</label>
            <select
              disabled={isReadOnly}
              value={ann.kind}
              onChange={(e) => {
                const nextKind = e.target.value as AnnotationKind;
                if (nextKind !== ann.kind) {
                  updateAnn({ kind: nextKind });
                }
              }}
              className="w-full min-w-0 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2 py-1.5 text-[13px] outline-none"
            >
              {ALL_ANNOTATION_KINDS.map((k) => (
                <option key={k} value={k}>
                  {ANNOTATION_KIND_LABELS[k]}
                </option>
              ))}
            </select>
          </div>

          <div className="flex min-w-0 flex-col gap-1">
            <label className="text-[var(--wms-text-muted)]">标注颜色</label>
            <DebouncedColorInput
              disabled={isReadOnly}
              value={ann.style?.color ?? '#d97706'}
              ariaLabel="标注颜色"
              onCommit={(nextColor) => {
                if (nextColor.toLowerCase() !== (ann.style?.color ?? '#d97706').toLowerCase()) {
                  updateAnn(
                    { style: { ...(ann.style ?? {}), color: nextColor } },
                    '调整标注颜色',
                  );
                }
              }}
              className="h-[34px] w-full cursor-pointer rounded-lg border border-[var(--wms-border)] bg-transparent p-0.5"
            />
          </div>
        </div>

        <div className="flex items-center gap-2 pt-1">
          <button
            type="button"
            onClick={() => focusEntity('annotations', ann.id, { zoom: 1.7, animate: true })}
            className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-3 py-2 text-[13px] hover:bg-[var(--wms-surface-hover)]"
          >
            <Crosshair className="h-3.5 w-3.5" />
            定位居中
          </button>
          {!isReadOnly && (
            <button
              type="button"
              onClick={() => {
                if (isAnnFromZLayer) {
                  removeActiveZLayerAnnotation(ann.id);
                } else {
                  runMutation(
                    { type: 'annotation:remove', id: ann.id },
                    { actor: 'user', summary: `移除标注「${ann.text}」` },
                  );
                }
                setSelection(null);
                showToast('已删除地图标注', 'info');
              }}
              aria-label={`删除标注「${ann.text}」`}
              className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-[var(--wms-danger-soft)] px-3 py-2 text-[13px] font-medium text-[var(--wms-danger)]"
            >
              <Trash2 className="h-3.5 w-3.5" />
              删除
            </button>
          )}
        </div>

        <ExtensionsEditor
          extensions={ann.extensions}
          readOnly={isReadOnly}
          onSave={(ext) => {
            updateAnn({ extensions: ext }, '更新标注扩展数据');
            showToast('已保存扩展数据', 'success');
          }}
        />
      </div>
    );
  }

  /* ---- 5. Region Inspector (Editable Geographic Regions + 0-Cost AI Briefing) ---- */
  if (selection.layer === 'regions') {
    const reg = doc.layers.regions.find((r) => r.id === selection.entityId);
    if (!reg) {
      return (
        <div className="py-6 text-center text-[13px] text-[var(--wms-text-muted)]">
          该地理区域已不存在。
        </div>
      );
    }

    const updateReg = (patch: Partial<typeof reg>, summary: string) => {
      runMutation(
        {
          type: 'region:upsert',
          region: {
            ...reg,
            ...patch,
          },
        },
        { actor: 'user', summary },
      );
    };

    return (
      <div className="flex flex-col gap-3 text-[13px] text-[var(--wms-text)]">
        <div className="flex flex-col gap-1">
          <label className="text-[var(--wms-text-muted)]">区域名称</label>
          <DebouncedTextInput
            disabled={isReadOnly}
            value={reg.name}
            ariaLabel="地理区域名称"
            onCommit={(nextName) => {
              const trimmed = nextName.trim();
              if (trimmed && trimmed !== reg.name) {
                updateReg({ name: trimmed }, `重命名地理区域为「${trimmed}」`);
              }
            }}
            className="rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5 text-[13px] outline-none focus:border-[var(--wms-accent)] disabled:opacity-70"
          />
        </div>

        <div className="flex flex-col gap-1">
          <label className="text-[var(--wms-text-muted)]">地貌类型</label>
          <select
            disabled={isReadOnly}
            aria-label="地理区域类型"
            value={reg.kind}
            onChange={(e) => {
              const nextKind = e.target.value as typeof reg.kind;
              if (nextKind !== reg.kind) {
                updateReg({ kind: nextKind }, `修改「${reg.name}」地貌类型`);
              }
            }}
            className="rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5 text-[13px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)] disabled:opacity-70"
          >
            {(Object.keys(REGION_KIND_LABELS) as Array<keyof typeof REGION_KIND_LABELS>).map(
              (k) => (
                <option key={k} value={k}>
                  {REGION_KIND_LABELS[k]}
                </option>
              ),
            )}
          </select>
        </div>

        <div className="flex flex-col gap-1">
          <label className="text-[var(--wms-text-muted)]">区域简介</label>
          <DebouncedTextArea
            disabled={isReadOnly}
            rows={3}
            value={reg.summary ?? ''}
            ariaLabel="地理区域简介"
            placeholder="补充该山脉、林海或海域的地理与设定描述..."
            onCommit={(nextSummary) => {
              const trimmed = nextSummary.trim();
              if (trimmed !== (reg.summary ?? '')) {
                updateReg(
                  { summary: trimmed || undefined },
                  `更新「${reg.name}」区域简介`,
                );
              }
            }}
            className="resize-y rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5 text-[13px] outline-none focus:border-[var(--wms-accent)] disabled:opacity-70"
          />
        </div>

        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => focusEntity('regions', reg.id, { animate: true })}
            className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-3 py-2 text-[13px] hover:bg-[var(--wms-surface-hover)]"
          >
            <Crosshair className="h-3.5 w-3.5" />
            定位至该区域
          </button>
          {!isReadOnly && (
            <button
              type="button"
              onClick={() => {
                runMutation(
                  { type: 'region:remove', id: reg.id },
                  { actor: 'user', summary: `移除地理区域「${reg.name}」` },
                );
                setSelection(null);
                showToast(`已移除地理区域「${reg.name}」`, 'info');
              }}
              aria-label={`删除地理区域「${reg.name}」`}
              className="inline-flex items-center justify-center gap-1 rounded-lg bg-[var(--wms-danger-soft)] px-3 py-2 text-[13px] font-medium text-[var(--wms-danger)]"
            >
              <Trash2 className="h-3.5 w-3.5" />
              删除
            </button>
          )}
        </div>

        <LocationBriefingSection
          studio={studio}
          layer="regions"
          entityId={reg.id}
          defaultOpen
        />
      </div>
    );
  }

  /* ---- 6. Transient Dynamic Overlay Pin Inspector ---- */
  const pin = allOverlays.find((p) => p.id === selection.entityId);
  if (!pin) return null;

  return (
    <div className="flex flex-col gap-3 text-[13px] text-[var(--wms-text)]">
      <div className="flex items-center gap-2">
        <span
          className="h-3 w-3 shrink-0 rounded-full"
          style={{ backgroundColor: pin.color ?? '#38bdf8' }}
        />
        <span className="font-semibold text-[15px]">{pin.label}</span>
      </div>
      <div className="text-[var(--wms-text-muted)]">
        动态临时棋子 · {OVERLAY_PIN_KIND_LABELS[pin.kind]} · 命名空间{' '}
        <code>{pin.namespace}</code>
      </div>
      {pin.tooltip && <p className="m-0 leading-relaxed">{pin.tooltip}</p>}
      {pin.metadata && Object.keys(pin.metadata).length > 0 && (
        <pre className="wms-scroll max-h-48 overflow-auto rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] p-2.5 font-mono text-[13px]">
          {JSON.stringify(pin.metadata, null, 2)}
        </pre>
      )}
      {!isReadOnly && (
        <button
          type="button"
          onClick={() => {
            const count = clearOverlayNamespace(pin.namespace);
            setSelection(null);
            showToast(`已清除 ${count} 枚动态临时棋子`, 'info');
          }}
          className="rounded-lg bg-[var(--wms-danger-soft)] px-3 py-2 text-[13px] font-medium text-[var(--wms-danger)]"
        >
          清除该命名空间临时棋子
        </button>
      )}
    </div>
  );
}

const LAYER_TITLE_MAP = {
  settlements: '城镇聚落属性',
  routes: '交通路线属性',
  realms: '国家势力属性',
  provinces: '行省疆域属性',
  annotations: '自定义标注',
  regions: '地理区域信息',
  overlays: '动态活地图棋子',
} as const;

export const InspectorDrawer = memo(function InspectorDrawer({
  studio,
}: InspectorDrawerProps) {
  const { selection, setSelection, panelsHidden, layersSearchOpen } = studio;

  if (panelsHidden || !selection) {
    return null;
  }

  return (
    <aside
      aria-label="实体属性检查器"
      className={`wms-glass pointer-events-auto fixed bottom-16 top-[68px] z-20 flex-col overflow-hidden rounded-2xl transition-[right] duration-150 ${
        layersSearchOpen ? 'hidden xl:right-[348px] xl:flex' : 'right-4 hidden md:flex'
      } w-[288px]`}
    >
      <div className="flex items-center justify-between border-b border-[var(--wms-border)] px-4 py-3">
        <h2 className="m-0 text-[14px] font-semibold text-[var(--wms-text)]">
          {selection.layer === 'routes' &&
          selection.entityId.startsWith(MONUMENTAL_STREET_SELECTION_PREFIX)
            ? '奇观通道信息'
            : LAYER_TITLE_MAP[selection.layer]}
        </h2>
        <button
          type="button"
          onClick={() => setSelection(null)}
          aria-label="关闭属性面板 (Esc)"
          title="关闭属性面板 (Esc)"
          className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--wms-text-muted)] transition-colors hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="wms-scroll flex-1 overflow-y-auto p-4">
        <InspectorContent
          key={`${selection.layer}:${selection.entityId}`}
          studio={studio}
        />
      </div>
    </aside>
  );
});
