/**
 * World Map Studio — On-Demand Entity Inspector Drawer (`InspectorDrawer.tsx`)
 *
 * Hidden by default on desktop; slides out on entity selection (288px) and closes
 * on Escape, close button, or clicking empty map canvas.
 * Supports editing Settlements, Routes, Realms, Annotations, Regions, read-only
 * Living World Overlay Pins, and collapsible `extensions` JSON inspection/editing.
 */

import { useEffect, useMemo, useState } from 'react';
import {
  Check,
  ChevronDown,
  Code2,
  Copy,
  Crosshair,
  Paintbrush,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import {
  ALL_ANNOTATION_KINDS,
  ALL_REALM_TYPES,
  ALL_ROUTE_KINDS,
  ALL_ROUTE_STATUSES,
  ALL_SETTLEMENT_KINDS,
  ALL_SETTLEMENT_STATUSES,
  EXTENSION_NAMESPACE_REGEX,
  type AnnotationKind,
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
  OVERLAY_PIN_KIND_LABELS,
  REALM_TYPE_LABELS,
  REGION_KIND_LABELS,
  ROUTE_KIND_LABELS,
  ROUTE_STATUS_LABELS,
  SETTLEMENT_KIND_LABELS,
  SETTLEMENT_STATUS_LABELS,
} from './labelsZh';

interface InspectorDrawerProps {
  studio: UseMapStudioReturn;
}

function LocationBriefingSection({
  studio,
  layer,
  entityId,
}: {
  studio: UseMapStudioReturn;
  layer: 'settlements' | 'realms' | 'regions';
  entityId: string;
}) {
  const { generateLocationBriefing, revision, showToast } = studio;
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setCopied(false);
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
          setTimeout(() => setCopied(false), 1800);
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

export function InspectorContent({ studio }: { studio: UseMapStudioReturn }) {
  const {
    document: doc,
    selection,
    setSelection,
    isReadOnly,
    allOverlays,
    runMutation,
    focusEntity,
    setActiveTool,
    updateToolSettings,
    clearOverlayNamespace,
    showToast,
  } = studio;

  if (!selection) {
    return (
      <div className="py-8 text-center text-[13px] text-[var(--wms-text-muted)]">
        在地图上点击任意城镇、国家、路线、标注或棋子即可查看与编辑属性。
      </div>
    );
  }

  /* ---- 1. Settlement Inspector ---- */
  if (selection.layer === 'settlements') {
    const stl = doc.layers.settlements.find((s) => s.id === selection.entityId);
    if (!stl) {
      return (
        <div className="py-6 text-center text-[13px] text-[var(--wms-text-muted)]">
          该聚落已不存在。
        </div>
      );
    }

    const patchSettlement = (
      patch: Parameters<typeof runMutation>[0] extends never
        ? never
        : Record<string, unknown>,
      summary?: string,
    ) => {
      runMutation(
        {
          type: 'settlement:update',
          id: stl.id,
          patch,
        },
        { actor: 'user', summary },
      );
    };

    return (
      <div className="flex flex-col gap-3.5 text-[13px] text-[var(--wms-text)]">
        <div className="flex flex-col gap-1">
          <label className="text-[var(--wms-text-muted)]">聚落名称</label>
          <input
            type="text"
            disabled={isReadOnly}
            value={stl.name}
            onChange={(e) => patchSettlement({ name: e.target.value })}
            className="rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5 text-[13px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)] disabled:opacity-70"
          />
        </div>

        <div className="grid grid-cols-2 gap-2">
          <div className="flex min-w-0 flex-col gap-1">
            <label className="text-[var(--wms-text-muted)]">类型规模</label>
            <select
              disabled={isReadOnly}
              value={stl.kind}
              onChange={(e) =>
                patchSettlement({ kind: e.target.value as SettlementKind })
              }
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
              onChange={(e) =>
                patchSettlement(
                  { status: e.target.value as SettlementStatus },
                  `变更「${stl.name}」状态`,
                )
              }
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
            onChange={(e) =>
              patchSettlement({ realmId: e.target.value || null })
            }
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
            <input
              type="number"
              min={0}
              step={500}
              disabled={isReadOnly}
              value={stl.population ?? ''}
              placeholder="选填"
              onChange={(e) => {
                const val = e.target.value;
                patchSettlement({
                  population: val === '' ? undefined : Math.max(0, Number(val)),
                });
              }}
              className="w-full min-w-0 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5 font-mono text-[13px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
            />
          </div>

          <div className="flex min-w-0 flex-col gap-1">
            <label className="text-[var(--wms-text-muted)]">
              地标权重（{stl.importance}）
            </label>
            <input
              type="range"
              min={1}
              max={5}
              step={1}
              disabled={isReadOnly}
              value={stl.importance}
              onChange={(e) =>
                patchSettlement({ importance: Number(e.target.value) })
              }
              className="wms-range mt-2"
            />
          </div>
        </div>

        <div className="flex flex-col gap-1">
          <label className="text-[var(--wms-text-muted)]">世界观简介</label>
          <textarea
            rows={3}
            disabled={isReadOnly}
            value={stl.summary ?? ''}
            placeholder="记录这座城镇的历史、特产或当前局势..."
            onChange={(e) => patchSettlement({ summary: e.target.value })}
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
                runMutation(
                  {
                    type: 'settlement:remove',
                    id: stl.id,
                    removeConnectedRoutes: false,
                  },
                  { actor: 'user', summary: `移除聚落「${stl.name}」` },
                );
                setSelection(null);
                showToast(`已移除聚落「${stl.name}」`, 'info');
              }}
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

  /* ---- 2. Route Inspector ---- */
  if (selection.layer === 'routes') {
    const rte = doc.layers.routes.find((r) => r.id === selection.entityId);
    if (!rte) {
      return (
        <div className="py-6 text-center text-[13px] text-[var(--wms-text-muted)]">
          该路线已不存在。
        </div>
      );
    }

    const fromName = rte.fromId
      ? doc.layers.settlements.find((s) => s.id === rte.fromId)?.name
      : null;
    const toName = rte.toId
      ? doc.layers.settlements.find((s) => s.id === rte.toId)?.name
      : null;

    return (
      <div className="flex flex-col gap-3.5 text-[13px] text-[var(--wms-text)]">
        <div className="flex flex-col gap-1">
          <label className="text-[var(--wms-text-muted)]">路线名称</label>
          <input
            type="text"
            disabled={isReadOnly}
            value={rte.name}
            onChange={(e) =>
              runMutation(
                { type: 'route:update', id: rte.id, patch: { name: e.target.value } },
                { actor: 'user' },
              )
            }
            className="rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5 text-[13px] outline-none focus:border-[var(--wms-accent)]"
          />
        </div>

        <div className="grid grid-cols-2 gap-2">
          <div className="flex min-w-0 flex-col gap-1">
            <label className="text-[var(--wms-text-muted)]">线路类型</label>
            <select
              disabled={isReadOnly}
              value={rte.kind}
              onChange={(e) =>
                runMutation(
                  {
                    type: 'route:update',
                    id: rte.id,
                    patch: { kind: e.target.value as RouteKind },
                  },
                  { actor: 'user' },
                )
              }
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
              onChange={(e) =>
                runMutation(
                  {
                    type: 'route:update',
                    id: rte.id,
                    patch: { status: e.target.value as RouteStatus },
                  },
                  { actor: 'user', summary: `调整路线「${rte.name}」状态` },
                )
              }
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

        <div className="flex flex-col gap-1">
          <label className="text-[var(--wms-text-muted)]">线路说明</label>
          <textarea
            rows={3}
            disabled={isReadOnly}
            value={rte.summary ?? ''}
            placeholder="记录通行物资、工期或中断原因..."
            onChange={(e) =>
              runMutation(
                { type: 'route:update', id: rte.id, patch: { summary: e.target.value } },
                { actor: 'user' },
              )
            }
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
                runMutation(
                  { type: 'route:remove', id: rte.id },
                  { actor: 'user', summary: `拆除路线「${rte.name}」` },
                );
                setSelection(null);
                showToast(`已移除路线「${rte.name}」`, 'info');
              }}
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
            runMutation(
              { type: 'route:update', id: rte.id, patch: { extensions: ext } },
              { actor: 'user', summary: `更新路线「${rte.name}」扩展数据` },
            );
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
          <input
            type="text"
            disabled={isReadOnly}
            value={realm.name}
            onChange={(e) =>
              runMutation(
                { type: 'realm:update', id: realm.id, patch: { name: e.target.value } },
                { actor: 'user' },
              )
            }
            className="rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5 text-[13px] outline-none focus:border-[var(--wms-accent)]"
          />
        </div>

        <div className="grid grid-cols-2 gap-2">
          <div className="flex min-w-0 flex-col gap-1">
            <label className="text-[var(--wms-text-muted)]">政体类型</label>
            <select
              disabled={isReadOnly}
              value={realm.type}
              onChange={(e) =>
                runMutation(
                  {
                    type: 'realm:update',
                    id: realm.id,
                    patch: { type: e.target.value as RealmType },
                  },
                  { actor: 'user' },
                )
              }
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
              onChange={(e) =>
                runMutation(
                  {
                    type: 'realm:update',
                    id: realm.id,
                    patch: { capitalId: e.target.value || null },
                  },
                  { actor: 'user' },
                )
              }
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
            <input
              type="color"
              disabled={isReadOnly}
              value={realm.color}
              aria-label="自定义势力颜色"
              onChange={(e) =>
                runMutation(
                  { type: 'realm:update', id: realm.id, patch: { color: e.target.value } },
                  { actor: 'user' },
                )
              }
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
                onClick={() =>
                  runMutation(
                    { type: 'realm:update', id: realm.id, patch: { color: swatch } },
                    { actor: 'user' },
                  )
                }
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
          <textarea
            rows={3}
            disabled={isReadOnly}
            value={realm.summary ?? ''}
            placeholder="记录政权背景、外交关系与文化特征..."
            onChange={(e) =>
              runMutation(
                { type: 'realm:update', id: realm.id, patch: { summary: e.target.value } },
                { actor: 'user' },
              )
            }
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

  /* ---- 4. Annotation Inspector ---- */
  if (selection.layer === 'annotations') {
    const ann = doc.layers.annotations.find((a) => a.id === selection.entityId);
    if (!ann) {
      return (
        <div className="py-6 text-center text-[13px] text-[var(--wms-text-muted)]">
          该标注已移除。
        </div>
      );
    }

    const updateAnn = (patch: Partial<typeof ann>, summary?: string) => {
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
        <div className="flex flex-col gap-1">
          <label className="text-[var(--wms-text-muted)]">标注文字</label>
          <input
            type="text"
            disabled={isReadOnly}
            value={ann.text}
            onChange={(e) => updateAnn({ text: e.target.value })}
            className="rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5 text-[13px] outline-none focus:border-[var(--wms-accent)]"
          />
        </div>

        <div className="grid grid-cols-2 gap-2">
          <div className="flex min-w-0 flex-col gap-1">
            <label className="text-[var(--wms-text-muted)]">标注类型</label>
            <select
              disabled={isReadOnly}
              value={ann.kind}
              onChange={(e) => updateAnn({ kind: e.target.value as AnnotationKind })}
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
            <input
              type="color"
              disabled={isReadOnly}
              value={ann.style?.color ?? '#d97706'}
              onChange={(e) =>
                updateAnn({
                  style: { ...(ann.style ?? {}), color: e.target.value },
                })
              }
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
                runMutation(
                  { type: 'annotation:remove', id: ann.id },
                  { actor: 'user', summary: `移除标注「${ann.text}」` },
                );
                setSelection(null);
                showToast('已删除地图标注', 'info');
              }}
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

  /* ---- 5. Region Inspector ---- */
  if (selection.layer === 'regions') {
    const reg = doc.layers.regions.find((r) => r.id === selection.entityId);
    if (!reg) return null;

    return (
      <div className="flex flex-col gap-3 text-[13px] text-[var(--wms-text)]">
        <div className="font-semibold text-[15px]">{reg.name}</div>
        <div className="text-[var(--wms-text-muted)]">
          地理区域 · {REGION_KIND_LABELS[reg.kind]}
        </div>
        {reg.summary && <p className="leading-relaxed">{reg.summary}</p>}
        <button
          type="button"
          onClick={() => focusEntity('regions', reg.id, { animate: true })}
          className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-3 py-2 text-[13px] hover:bg-[var(--wms-surface-hover)]"
        >
          <Crosshair className="h-3.5 w-3.5" />
          定位至该区域
        </button>

        <LocationBriefingSection studio={studio} layer="regions" entityId={reg.id} />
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
      {pin.tooltip && <p className="leading-relaxed">{pin.tooltip}</p>}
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
  annotations: '自定义标注',
  regions: '地理区域信息',
  overlays: '动态活地图棋子',
} as const;

export function InspectorDrawer({ studio }: InspectorDrawerProps) {
  const { selection, setSelection, panelsHidden } = studio;

  if (panelsHidden || !selection) {
    return null;
  }

  return (
    <aside
      aria-label="实体属性检查器"
      className="wms-glass pointer-events-auto fixed bottom-16 right-4 top-[68px] z-20 hidden w-[288px] flex-col overflow-hidden rounded-2xl md:flex"
    >
      <div className="flex items-center justify-between border-b border-[var(--wms-border)] px-4 py-3">
        <h2 className="m-0 text-[14px] font-semibold text-[var(--wms-text)]">
          {LAYER_TITLE_MAP[selection.layer]}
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
        <InspectorContent studio={studio} />
      </div>
    </aside>
  );
}
