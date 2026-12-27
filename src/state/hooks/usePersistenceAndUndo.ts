import { upgradeWindows } from '../../engine/atlas/legacy';
import { syncPlanAnchors } from '../../engine/atlas/plan';
import { historyPeers } from '../../engine/timeline';
import { hasHistory, openHistory, saveHistory, withoutHistory, type HistoryStatus } from '../../engine/atlas/history';
/**
 * World Map Studio — Persistence, Autosave, Undo/Redo, Unified Mutation Pipeline & IDB Hydration
 *
 * Extracted cleanly from `useMapStudio.ts` with zero behavioral change.
 */

import { useCallback, useEffect } from 'react';
import {
  STREET_LAYOUT_EXTENSION_KEY,
  STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY,
  applyMutation,
  buildRenderScene,
  deepClone,
  switchSnapshot,
} from '../../engine';
import {
  applyUrlLayerVisibility,
  parseUrlLaunchOptions,
} from '../../integration';
import type {
  ApplyMutationOptions,
  AtlasManifest,
  MapDocumentV1,
  MutationResult,
  RenderScene,
  WorldMutation,
} from '../../schema';
import type { PersistenceErrorKind } from '../types';
import type { StudioCore } from './studioContext';
import {
  computeSceneFitViewport,
  hasDocumentManualEdits,
  inferMetersPerUnitFromScale,
  isSelectionValidInDoc,
  preserveViewPreferencesAcrossUndo,
  removeStreetLandmarkByEntityId,
  sanitizeAtlasManifestForPersistence,
  sanitizeDocumentForPersistence,
  syncStreetLandmarkWithSettlement,
} from './studioHelpers';

export const DEFAULT_TRANSACTION_RETRY_DELAY_MS = 150;

export interface PersistenceValidationIssueSummary {
  path: string;
  code?: string;
  message: string;
}

export interface ClassifiedPersistenceError {
  kind: PersistenceErrorKind;
  code: string | null;
  name: string;
  causeName: string | null;
  message: string;
  zodIssues: PersistenceValidationIssueSummary[];
  zodIssuePaths: string[];
}

function tabDraftKey() {
  return 'wms.activeAtlas.v1:' + window.location.pathname;
}

export interface PersistWithRecoveryAdapter {
  save(
    document: MapDocumentV1,
    options?: { expectedRevision?: string },
  ): Promise<{ id: string; revision: string; updatedAt: string }>;
  saveAtlas(
    manifest: AtlasManifest,
    docsByNodeId: Record<string, MapDocumentV1>,
  ): Promise<{ atlasId: string; nodeCount: number; updatedAt: string }>;
  garbageCollectOrphanBlobs(
    protectedHashes?: ReadonlySet<string>,
  ): Promise<string[]>;
}

export interface PersistWithRecoveryInput {
  adapter: PersistWithRecoveryAdapter;
  docToSave: MapDocumentV1;
  manifest: AtlasManifest;
  allNodes: Record<string, MapDocumentV1>;
  activeNodeId: string;
  protectedHashes?: ReadonlySet<string>;
  /** Set true when caller already ran `garbageCollectOrphanBlobs` immediately before retrying. */
  skipQuotaAutoGc?: boolean;
  transactionRetryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  onLogError?: (
    phase: 'initial' | 'retry',
    classified: ClassifiedPersistenceError,
    rawError: unknown,
  ) => void;
}

export type PersistWithRecoveryResult =
  | {
      ok: true;
      recoveredBy:
        | 'none'
        | 'quota-gc'
        | 'transaction-retry'
        | 'validation-sanitize';
      freedBlobCount?: number;
      sanitizedDoc?: MapDocumentV1;
      sanitizedManifest?: AtlasManifest;
      sanitizedNodes?: Record<string, MapDocumentV1>;
    }
  | {
      ok: false;
      classified: ClassifiedPersistenceError;
      initialClassified: ClassifiedPersistenceError;
      freedBlobCount?: number;
      toastMessage: string;
      offerCleanCacheAction: boolean;
    };

const QUOTA_NAME_REGEX = /^(QuotaExceededError|NS_ERROR_DOM_QUOTA_REACHED)$/i;
const QUOTA_MESSAGE_REGEX =
  /QuotaExceededError|NS_ERROR_DOM_QUOTA_REACHED|quota\s*(?:has\s*been\s*)?exceeded|storage\s*(?:quota\s*)?(?:full|exceeded)|disk\s*full|no\s*space\s*left|存储配额|存储空间已满/i;
const TRANSACTION_NAME_REGEX = /^(TransactionInactiveError|AbortError)$/i;
const TRANSACTION_MESSAGE_REGEX =
  /TransactionInactiveError|AbortError|transaction\s+(?:is\s+)?(?:inactive|finished|aborted|closed)|事务已中止|事务未激活/i;

function extractValidationIssuesFromNode(
  value: unknown,
): PersistenceValidationIssueSummary[] {
  if (!value) return [];
  if (Array.isArray(value)) {
    const out: PersistenceValidationIssueSummary[] = [];
    for (const item of value) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const rawPath = rec.path;
      const pathStr = Array.isArray(rawPath)
        ? rawPath.map((p) => String(p)).join('.') || '$'
        : typeof rawPath === 'string' && rawPath.length > 0
          ? rawPath
          : '';
      const msg = typeof rec.message === 'string' ? rec.message : '';
      const code = typeof rec.code === 'string' ? rec.code : undefined;
      if (pathStr || msg) {
        out.push({
          path: pathStr || '$',
          ...(code ? { code } : {}),
          message: msg || 'Schema 校验未通过',
        });
      }
    }
    return out;
  }
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    if (Array.isArray(rec.issues)) {
      return extractValidationIssuesFromNode(rec.issues);
    }
  }
  return [];
}

/**
 * Pure error classifier inspecting `err`, `err.cause`, `err.details`, `err.code`,
 * `err.name`, and nested `DOMException` / Zod validation payloads so autosave recovery
 * never mislabels transient IDB aborts or schema validation errors as quota exhaustion.
 */
export function classifyPersistenceError(err: unknown): ClassifiedPersistenceError {
  const names: string[] = [];
  const messages: string[] = [];
  const codes: Array<string | number> = [];
  const zodIssues: PersistenceValidationIssueSummary[] = [];
  const visited = new Set<unknown>();

  let primaryCode: string | null = null;
  let primaryName = 'Error';
  let causeName: string | null = null;
  let primaryMessage = '';

  const inspect = (node: unknown, depth: number): void => {
    if (node === null || node === undefined || depth > 5 || visited.has(node)) {
      return;
    }
    if (typeof node !== 'object') {
      if (typeof node === 'string' && node.trim().length > 0) {
        messages.push(node);
        if (!primaryMessage) primaryMessage = node;
      }
      return;
    }
    visited.add(node);

    if (Array.isArray(node)) {
      zodIssues.push(...extractValidationIssuesFromNode(node));
      return;
    }

    const rec = node as Record<string, unknown>;
    const rawName = typeof rec.name === 'string' && rec.name.length > 0 ? rec.name : null;
    const rawMsg = typeof rec.message === 'string' ? rec.message : null;
    const rawCode = rec.code;

    if (rawName) {
      names.push(rawName);
      if (depth === 0) {
        primaryName = rawName;
      } else if (!causeName) {
        causeName = rawName;
      }
    }
    if (rawMsg) {
      messages.push(rawMsg);
      if (!primaryMessage) primaryMessage = rawMsg;
    }
    if (typeof rawCode === 'string' && rawCode.length > 0) {
      codes.push(rawCode);
      if (!primaryCode) primaryCode = rawCode;
    } else if (typeof rawCode === 'number' && Number.isFinite(rawCode)) {
      codes.push(rawCode);
      if (!primaryCode) primaryCode = String(rawCode);
    }

    if (Array.isArray(rec.issues)) {
      zodIssues.push(...extractValidationIssuesFromNode(rec.issues));
    }
    if ('cause' in rec && rec.cause !== undefined) {
      inspect(rec.cause, depth + 1);
    }
    if ('details' in rec && rec.details !== undefined) {
      inspect(rec.details, depth + 1);
    }
  };

  inspect(err, 0);

  if (!primaryMessage) {
    primaryMessage = err instanceof Error ? err.message : String(err ?? '未知保存错误');
  }

  const dedupedPaths = Array.from(new Set(zodIssues.map((i) => i.path)));
  const combinedMessage = messages.join(' | ');

  const isQuota =
    names.some((n) => QUOTA_NAME_REGEX.test(n)) ||
    codes.some((c) => c === 22 || c === 1014 || c === 'QUOTA_EXCEEDED') ||
    QUOTA_MESSAGE_REGEX.test(combinedMessage);

  const isTransaction =
    !isQuota &&
    (names.some((n) => TRANSACTION_NAME_REGEX.test(n)) ||
      (names.some((n) => /^InvalidStateError$/i.test(n)) &&
        /transaction/i.test(combinedMessage)) ||
      TRANSACTION_MESSAGE_REGEX.test(combinedMessage));

  const isValidation =
    !isQuota &&
    !isTransaction &&
    (codes.includes('INVALID_DOCUMENT') ||
      names.some((n) => /^ZodError$/i.test(n)) ||
      zodIssues.length > 0);

  const kind: PersistenceErrorKind = isQuota
    ? 'quota'
    : isTransaction
      ? 'transaction'
      : isValidation
        ? 'validation'
        : 'unknown';

  return {
    kind,
    code: primaryCode,
    name: primaryName,
    causeName,
    message: primaryMessage,
    zodIssues,
    zodIssuePaths: dedupedPaths,
  };
}

export function logPersistenceDiagnostic(
  phase: 'initial' | 'retry',
  classified: ClassifiedPersistenceError,
  rawError: unknown,
): void {
  console.error('[WorldMapStudio:Persistence]', {
    phase,
    kind: classified.kind,
    code: classified.code,
    name: classified.name,
    causeName: classified.causeName,
    message: classified.message,
    ...(classified.zodIssuePaths.length > 0
      ? {
          zodIssuePaths: classified.zodIssuePaths,
          zodIssues: classified.zodIssues,
        }
      : {}),
    error: rawError,
  });
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildFailureOutcome(
  classified: ClassifiedPersistenceError,
  initialClassified: ClassifiedPersistenceError,
  freedBlobCount?: number,
): Extract<PersistWithRecoveryResult, { ok: false }> {
  if (classified.kind === 'quota') {
    return {
      ok: false,
      classified,
      initialClassified,
      ...(freedBlobCount !== undefined ? { freedBlobCount } : {}),
      toastMessage:
        '本地存储配额已满，自动保存失败。请点击「清理历史底图缓存」释放空间，或立即导出本地工程备份。',
      offerCleanCacheAction: true,
    };
  }
  if (classified.kind === 'transaction') {
    return {
      ok: false,
      classified,
      initialClassified,
      toastMessage: '数据库写入被中断，请稍后重试或导出备份',
      offerCleanCacheAction: false,
    };
  }
  if (classified.kind === 'validation') {
    return {
      ok: false,
      classified,
      initialClassified,
      toastMessage:
        '本地自动保存数据校验未通过，请点击右上角「保存失败 · 立即备份」导出工程文件（详见控制台日志）',
      offerCleanCacheAction: false,
    };
  }
  return {
    ok: false,
    classified,
    initialClassified,
    toastMessage:
      '本地自动保存失败，请稍后重试或点击右上角「保存失败 · 立即备份」导出工程文件',
    offerCleanCacheAction: false,
  };
}

/**
 * Pure, deterministic autosave & self-healing recovery orchestrator:
 * - Branch A (`quota`): runs `garbageCollectOrphanBlobs(protectedHashes)` ONCE, then retries save ONCE;
 *   only offers the「清理历史底图缓存」toast action if the retry STILL fails with quota full.
 * - Branch B (`transaction`): waits `transactionRetryDelayMs` (default 150ms) and retries ONCE without
 *   blaming quota; if retry also fails, reports "数据库写入被中断，请稍后重试或导出备份".
 * - Branch C (`validation`): logs exact failing Zod issue paths, runs `sanitizeDocumentForPersistence`
 *   (and manifest sanitization for multi-node atlases), and retries ONCE so valid edits are never dropped.
 */
export async function executePersistenceSaveWithRecovery(
  input: PersistWithRecoveryInput,
): Promise<PersistWithRecoveryResult> {
  const {
    adapter,
    docToSave,
    manifest,
    allNodes,
    activeNodeId,
    protectedHashes,
    skipQuotaAutoGc = false,
    transactionRetryDelayMs = DEFAULT_TRANSACTION_RETRY_DELAY_MS,
    sleep = defaultSleep,
    onLogError = logPersistenceDiagnostic,
  } = input;

  // Generated documents can share a fixed epoch. Sort local drafts by the
  // actual save without rewriting the deterministic source or the exported ZIP.
  const savedAt = new Date().toISOString();
  const performSave = async (
    targetManifest: AtlasManifest,
    targetNodes: Record<string, MapDocumentV1>,
    targetDoc: MapDocumentV1,
  ): Promise<void> => {
    const hasMultiNode = Object.keys(targetNodes).length > 1;
    if (hasMultiNode || hasHistory(targetManifest)) {
      await adapter.saveAtlas({ ...targetManifest, updatedAt: savedAt }, targetNodes);
    } else {
      await adapter.save(targetDoc);
    }
  };

  try {
    await performSave(manifest, allNodes, docToSave);
    return { ok: true, recoveredBy: 'none' };
  } catch (initialErr) {
    const initialClassified = classifyPersistenceError(initialErr);
    onLogError('initial', initialClassified, initialErr);

    // Branch A — Real QuotaExceededError: auto-GC once, then retry save once
    if (initialClassified.kind === 'quota') {
      if (skipQuotaAutoGc) {
        return buildFailureOutcome(initialClassified, initialClassified, 0);
      }
      let freedBlobCount = 0;
      try {
        const deleted = await adapter.garbageCollectOrphanBlobs(protectedHashes);
        freedBlobCount = deleted.length;
      } catch (gcErr) {
        console.error(
          '[WorldMapStudio:Persistence] Orphan blob GC failed during quota recovery:',
          gcErr,
        );
      }

      try {
        await performSave(manifest, allNodes, docToSave);
        return { ok: true, recoveredBy: 'quota-gc', freedBlobCount };
      } catch (retryErr) {
        const retryClassified = classifyPersistenceError(retryErr);
        onLogError('retry', retryClassified, retryErr);
        return buildFailureOutcome(retryClassified, initialClassified, freedBlobCount);
      }
    }

    // Branch B — TransactionInactiveError / AbortError: 150ms backoff retry once
    if (initialClassified.kind === 'transaction') {
      await sleep(transactionRetryDelayMs);
      try {
        await performSave(manifest, allNodes, docToSave);
        return { ok: true, recoveredBy: 'transaction-retry' };
      } catch (retryErr) {
        const retryClassified = classifyPersistenceError(retryErr);
        onLogError('retry', retryClassified, retryErr);
        return buildFailureOutcome(retryClassified, initialClassified);
      }
    }

    // Branch C — INVALID_DOCUMENT / Zod validation error: sanitize & retry once
    if (initialClassified.kind === 'validation') {
      const sanitizedDoc = sanitizeDocumentForPersistence(docToSave);
      const sanitizedManifest = sanitizeAtlasManifestForPersistence(manifest);
      const sanitizedNodes: Record<string, MapDocumentV1> = {};
      for (const [nid, ndoc] of Object.entries(allNodes)) {
        sanitizedNodes[nid] =
          nid === activeNodeId ? sanitizedDoc : sanitizeDocumentForPersistence(ndoc);
      }

      try {
        await performSave(sanitizedManifest, sanitizedNodes, sanitizedDoc);
        return {
          ok: true,
          recoveredBy: 'validation-sanitize',
          sanitizedDoc,
          sanitizedManifest,
          sanitizedNodes,
        };
      } catch (retryErr) {
        const retryClassified = classifyPersistenceError(retryErr);
        onLogError('retry', retryClassified, retryErr);
        return buildFailureOutcome(retryClassified, initialClassified);
      }
    }

    // Unknown error — never mislabel as quota full
    return buildFailureOutcome(initialClassified, initialClassified);
  }
}

export interface UsePersistenceAndUndoDeps {
  hydrateBackdropForDoc: (targetDoc: MapDocumentV1) => void;
}

export function usePersistenceAndUndo(
  core: StudioCore,
  deps: UsePersistenceAndUndoDeps,
) {
  const {
    setDocument,
    setScene,
    setRevision,
    setAtlasManifest,
    setNodesById,
    setRouteDraft,
    setSelection,
    setTimelinePlaying,
    setSaveState,
    setSaveErrorKind,
    configRef,
    docRef,
    docGenerationRef,
    lastSaveErrorToastRef,
    lastSaveErrorKindRef,
    autoSaveSeqRef,
    sceneRef,
    revisionRef,
    viewportRef,
    overlaysRef,
    modeRef,
    atlasManifestRef,
    nodesByIdRef,
    activeNodeIdRef,
    undoManagersByNodeRef,
    undoManagerRef,
    aiAutoRunningRef,
    bridgeRef,
    saveTimerRef,
    hasUserActedRef,
    getIdbAdapter,
    getProtectedBlobHashes,
    cleanOrphanBackdropCache,
    showToast,
    syncUndoFlags,
    syncRealmBrushDefault,
    animateViewportTo,
  } = core;
  const { hydrateBackdropForDoc } = deps;

  const syncActiveDocIntoAtlas = useCallback(
    (docToSync: MapDocumentV1) => {
      const curNodeId = activeNodeIdRef.current;
      const nextNodes: Record<string, MapDocumentV1> = {
        ...nodesByIdRef.current,
        [curNodeId]: docToSync,
      };
      nodesByIdRef.current = nextNodes;
      setNodesById(nextNodes);

      const curManifest = atlasManifestRef.current;
      const curStub = curManifest.nodes[curNodeId];
      if (curStub) {
        const nextZIds = docToSync.zLayers?.map((z) => z.id) ?? curStub.zLayerIds;
        const nextMetersPerUnit = inferMetersPerUnitFromScale(
          docToSync.coordinateSystem.scale,
        );
        const titleChanged = curStub.title !== docToSync.meta.title;
        const scaleChanged = Math.abs(curStub.metersPerUnit - nextMetersPerUnit) > 1e-6;
        const rootTitleChanged =
          curNodeId === curManifest.rootNodeId &&
          curManifest.title !== docToSync.meta.title;
        if (
          titleChanged ||
          scaleChanged ||
          rootTitleChanged ||
          nextZIds !== curStub.zLayerIds
        ) {
          const now = docToSync.meta.updatedAt || new Date().toISOString();
          const nextManifest: AtlasManifest = {
            ...curManifest,
            title: rootTitleChanged ? docToSync.meta.title : curManifest.title,
            updatedAt: now,
            nodes: {
              ...curManifest.nodes,
              [curNodeId]: {
                ...curStub,
                title: docToSync.meta.title,
                metersPerUnit: nextMetersPerUnit,
                zLayerIds: nextZIds,
                updatedAt: now,
              },
            },
          };
          atlasManifestRef.current = nextManifest;
          setAtlasManifest(nextManifest);
        }
      }
    },
    [activeNodeIdRef, atlasManifestRef, nodesByIdRef, setAtlasManifest, setNodesById],
  );

  const scheduleAutoSave = useCallback(
    (docToSave: MapDocumentV1) => {
      syncActiveDocIntoAtlas(docToSave);

      // Strictly never overwrite user's personal drafts in embed or viewer mode
      if (modeRef.current !== 'editor' || configRef.current.mode === 'embed' || configRef.current.temporary) {
        return;
      }
      if (saveTimerRef.current !== null) {
        clearTimeout(saveTimerRef.current);
      }
      setSaveState('saving');
      // Bind the document to its own atlas now. Navigation can change every
      // ref below before the debounce fires.
      const atlas = atlasManifestRef.current;
      const managers = undoManagersByNodeRef.current;
      const activeId = activeNodeIdRef.current;
      const allNodes = { ...nodesByIdRef.current, [activeId]: docToSave };
      saveTimerRef.current = setTimeout(() => {
        saveTimerRef.current = null;
        const saveSeq = ++autoSaveSeqRef.current;
        const adapter = getIdbAdapter();
        const protectedHashes = getProtectedBlobHashes();
        let manifest: AtlasManifest;
        try {
          manifest = saveHistory(atlas, allNodes, managers);
        } catch (error) {
          setSaveState('error');
          showToast(error instanceof Error ? error.message : '撤销记录保存失败，已保留上一次草稿。', 'error');
          return;
        }

        void executePersistenceSaveWithRecovery({
          adapter,
          docToSave,
          manifest,
          allNodes,
          activeNodeId: activeId,
          protectedHashes,
        }).then((outcome) => {
          // Ignore stale async recovery completions superseded by a newer edit/save
          if (saveSeq !== autoSaveSeqRef.current) return;

          if (outcome.ok) {
            try {
              const key = tabDraftKey();
              if (Object.keys(allNodes).length > 1 || hasHistory(manifest)) sessionStorage.setItem(key, manifest.atlasId);
              else sessionStorage.removeItem(key);
            } catch { /* Private sessions may disable Web Storage. */ }
            setSaveState('saved');
            setSaveErrorKind(null);
            lastSaveErrorKindRef.current = null;
            lastSaveErrorToastRef.current = 0;
            return;
          }

          setSaveState('error');
          setSaveErrorKind(outcome.classified.kind);
          const now = Date.now();
          const kindChanged = lastSaveErrorKindRef.current !== outcome.classified.kind;
          lastSaveErrorKindRef.current = outcome.classified.kind;

          if (kindChanged || now - lastSaveErrorToastRef.current > 25_000) {
            lastSaveErrorToastRef.current = now;
            showToast(
              outcome.toastMessage,
              'error',
              outcome.offerCleanCacheAction
                ? {
                    action: {
                      label: '清理历史底图缓存',
                      onClick: () => {
                        void cleanOrphanBackdropCache();
                      },
                    },
                    durationMs: 12_000,
                  }
                : undefined,
            );
          }
        });
      }, 650);
    },
    [
      activeNodeIdRef,
      atlasManifestRef,
      autoSaveSeqRef,
      cleanOrphanBackdropCache,
      configRef,
      getIdbAdapter,
      getProtectedBlobHashes,
      lastSaveErrorKindRef,
      lastSaveErrorToastRef,
      modeRef,
      nodesByIdRef,
      saveTimerRef,
      setSaveErrorKind,
      setSaveState,
      showToast,
      syncActiveDocIntoAtlas,
      undoManagersByNodeRef,
    ],
  );

  const replaceDocumentState = useCallback(
    (
      nextDoc: MapDocumentV1,
      nextScene: RenderScene,
      reason: 'generate' | 'import' | 'timeline',
      options?: { resetUndo?: boolean; fitViewport?: boolean },
    ) => {
      docRef.current = nextDoc;
      sceneRef.current = nextScene;
      revisionRef.current += 1;
      const nextRev = revisionRef.current;

      setDocument(nextDoc);
      setScene(nextScene);
      setRevision(nextRev);
      setRouteDraft(null);
      syncRealmBrushDefault(nextDoc);

      if (options?.resetUndo) {
        docGenerationRef.current += 1;
        undoManagerRef.current.reset(nextDoc);
        syncUndoFlags();
        setSelection(null);
      }

      if (options?.fitViewport) {
        const vp = viewportRef.current;
        const fitted = computeSceneFitViewport(
          nextScene,
          vp.viewportWidth,
          vp.viewportHeight,
          24,
        );
        animateViewportTo(fitted, false);
      }

      scheduleAutoSave(nextDoc);

      bridgeRef.current?.emit('document:change', {
        mapId: nextDoc.meta.id,
        revision: nextRev,
        reason,
        dirty: hasDocumentManualEdits(
          nextDoc,
          atlasManifestRef.current,
          nodesByIdRef.current,
        ),
        changedLayers: [
          'terrain',
          'biomes',
          'water',
          'realms',
          'routes',
          'settlements',
          'labels',
          'annotations',
        ],
      });
    },
    [
      animateViewportTo,
      atlasManifestRef,
      bridgeRef,
      docGenerationRef,
      docRef,
      nodesByIdRef,
      revisionRef,
      sceneRef,
      scheduleAutoSave,
      setDocument,
      setRevision,
      setRouteDraft,
      setScene,
      setSelection,
      syncRealmBrushDefault,
      syncUndoFlags,
      undoManagerRef,
      viewportRef,
    ],
  );

  const runMutation = useCallback(
    (mutation: WorldMutation, options?: ApplyMutationOptions): MutationResult => {
      hasUserActedRef.current = true;
      setTimelinePlaying(false);
      const result = applyMutation(docRef.current, mutation, options);

      // Keep single-layer street landmark visuals synchronized when editing/removing surface settlements
      let finalDoc = result.document;
      let finalScene = result.scene;
      if (
        (mutation.type === 'settlement:update' || mutation.type === 'settlement:remove') &&
        (finalDoc.extensions[STREET_LAYOUT_EXTENSION_KEY] ||
          finalDoc.extensions[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY])
      ) {
        const syncedDoc = deepClone(finalDoc);
        const curLayerId = syncedDoc.view.activeZLayerId ?? 'surface';
        let synced = false;
        if (mutation.type === 'settlement:update') {
          const updatedStl = syncedDoc.layers.settlements.find((s) => s.id === mutation.id);
          if (updatedStl) {
            synced = syncStreetLandmarkWithSettlement(syncedDoc, curLayerId, updatedStl);
          }
        } else {
          synced = removeStreetLandmarkByEntityId(syncedDoc, curLayerId, mutation.id);
        }
        if (synced) {
          finalDoc = syncedDoc;
          finalScene = buildRenderScene(syncedDoc);
        }
      }

      docRef.current = finalDoc;
      sceneRef.current = finalScene;
      revisionRef.current += 1;
      const nextRev = revisionRef.current;

      undoManagerRef.current.push(finalDoc);
      syncUndoFlags();

      setDocument(finalDoc);
      setScene(finalScene);
      setRevision(nextRev);
      syncRealmBrushDefault(finalDoc);
      scheduleAutoSave(finalDoc);

      bridgeRef.current?.emit('world:mutated', {
        mapId: result.document.meta.id,
        revision: nextRev,
        mutationType: mutation.type,
        summary: result.logEntry.summary,
        era: result.logEntry.era,
        changedLayers: result.changedLayers,
        affectedEntityIds: result.affectedEntityIds,
      });
      bridgeRef.current?.emit('document:change', {
        mapId: result.document.meta.id,
        revision: nextRev,
        reason: options?.actor === 'user' ? 'edit' : 'mutate',
        dirty: true,
        changedLayers: result.changedLayers,
      });

      return result;
    },
    [
      bridgeRef,
      docRef,
      hasUserActedRef,
      revisionRef,
      sceneRef,
      scheduleAutoSave,
      setDocument,
      setRevision,
      setScene,
      setTimelinePlaying,
      syncRealmBrushDefault,
      syncUndoFlags,
      undoManagerRef,
    ],
  );

  const recomputeTerrainHydrology = useCallback(
    (recomputeBiomes = true) => {
      runMutation(
        {
          type: 'terrain:recomputeHydrology',
          recomputeBiomes,
        },
        {
          actor: 'user',
          summary: recomputeBiomes ? '一键重算水系与生态' : '一键重算自然水系',
        },
      );
      showToast(
        recomputeBiomes
          ? '已重算自然水系与气候生态（保留全部手绘河湖、城邦与路线，按 Ctrl+Z 可撤销）'
          : '已重算自然水系（保留手绘河湖与生态涂抹，按 Ctrl+Z 可撤销）',
        'success',
      );
    },
    [runMutation, showToast],
  );

  // Validate every participant before moving the first cursor.
  const linkedHistory=useCallback((direction:'undo'|'redo')=>{
    const step=undoManagerRef.current.linkedStep(direction);
    if(!step)return true;
    const peers=historyPeers(step,activeNodeIdRef.current,direction,
      undoManagersByNodeRef.current,nodesByIdRef.current);
    if(!peers){
      showToast('关联地图有后续编辑或历史已变化，已保留全部地图。','warning');
      return false;
    }
    const next={...nodesByIdRef.current};
    for(const id of peers){
      const state=undoManagersByNodeRef.current.get(id)![direction]()!;
      next[id]=preserveViewPreferencesAcrossUndo(state,next[id]);
    }
    nodesByIdRef.current=next;
    setNodesById(next);
    return true;
  },[activeNodeIdRef,nodesByIdRef,setNodesById,showToast,undoManagerRef,undoManagersByNodeRef]);

  const restoreAnchors=useCallback((active:MapDocumentV1)=>{
    const nodes={...nodesByIdRef.current,[activeNodeIdRef.current]:active};
    const manifest=syncPlanAnchors(atlasManifestRef.current,nodes,Object.keys(nodes));
    atlasManifestRef.current=manifest;
    setAtlasManifest(manifest);
  },[activeNodeIdRef,nodesByIdRef,atlasManifestRef,setAtlasManifest]);

  const undo = useCallback(() => {
    if (aiAutoRunningRef.current) {
      showToast('AI 全自动识图进行中，请先点击「停止并保留」后再撤销', 'warning');
      return;
    }
    setTimelinePlaying(false);
    if(!undoManagerRef.current.canUndo()||!linkedHistory('undo'))return;
    const rawPrevDoc = undoManagerRef.current.undo();
    if (!rawPrevDoc) return;
    const prevDoc = preserveViewPreferencesAcrossUndo(rawPrevDoc, docRef.current);
    restoreAnchors(prevDoc);
    const rebuilt = buildRenderScene(prevDoc);
    docRef.current = prevDoc;
    sceneRef.current = rebuilt;
    revisionRef.current += 1;
    setDocument(prevDoc);
    setScene(rebuilt);
    setRevision(revisionRef.current);
    setSelection((prevSel) =>
      prevSel && isSelectionValidInDoc(prevSel, prevDoc, rebuilt, overlaysRef.current)
        ? prevSel
        : null,
    );
    syncUndoFlags();
    syncRealmBrushDefault(prevDoc);
    hydrateBackdropForDoc(prevDoc);
    scheduleAutoSave(prevDoc);
    showToast('已撤销上一步编辑', 'info');
  }, [
    linkedHistory,
    restoreAnchors,
    aiAutoRunningRef,
    docRef,
    hydrateBackdropForDoc,
    overlaysRef,
    revisionRef,
    sceneRef,
    scheduleAutoSave,
    setDocument,
    setRevision,
    setScene,
    setSelection,
    setTimelinePlaying,
    showToast,
    syncRealmBrushDefault,
    syncUndoFlags,
    undoManagerRef,
  ]);

  const redo = useCallback(() => {
    if (aiAutoRunningRef.current) {
      showToast('AI 全自动识图进行中，请先点击「停止并保留」后再重做', 'warning');
      return;
    }
    setTimelinePlaying(false);
    if(!undoManagerRef.current.canRedo()||!linkedHistory('redo'))return;
    const rawNextDoc = undoManagerRef.current.redo();
    if (!rawNextDoc) return;
    const nextDoc = preserveViewPreferencesAcrossUndo(rawNextDoc, docRef.current);
    restoreAnchors(nextDoc);
    const rebuilt = buildRenderScene(nextDoc);
    docRef.current = nextDoc;
    sceneRef.current = rebuilt;
    revisionRef.current += 1;
    setDocument(nextDoc);
    setScene(rebuilt);
    setRevision(revisionRef.current);
    setSelection((prevSel) =>
      prevSel && isSelectionValidInDoc(prevSel, nextDoc, rebuilt, overlaysRef.current)
        ? prevSel
        : null,
    );
    syncUndoFlags();
    syncRealmBrushDefault(nextDoc);
    hydrateBackdropForDoc(nextDoc);
    scheduleAutoSave(nextDoc);
    showToast('已重做编辑', 'info');
  }, [
    linkedHistory,
    restoreAnchors,
    aiAutoRunningRef,
    docRef,
    hydrateBackdropForDoc,
    overlaysRef,
    revisionRef,
    sceneRef,
    scheduleAutoSave,
    setDocument,
    setRevision,
    setScene,
    setSelection,
    setTimelinePlaying,
    showToast,
    syncRealmBrushDefault,
    syncUndoFlags,
    undoManagerRef,
  ]);

  return {
    syncActiveDocIntoAtlas,
    scheduleAutoSave,
    replaceDocumentState,
    runMutation,
    recomputeTerrainHydrology,
    undo,
    redo,
  };
}

export interface UseDraftsAndHydrationDeps {
  importExportOpen: boolean;
  hydrateBackdropForDoc: (targetDoc: MapDocumentV1) => void;
  replaceAtlasState: (
    nextManifest: AtlasManifest,
    nextNodes: Record<string, MapDocumentV1>,
    targetNodeId?: string,
    reason?: 'generate' | 'import' | 'timeline',
  ) => HistoryStatus | undefined;
  replaceDocumentState: (
    nextDoc: MapDocumentV1,
    nextScene: RenderScene,
    reason: 'generate' | 'import' | 'timeline',
    options?: { resetUndo?: boolean; fitViewport?: boolean },
  ) => void;
  resetAtlasToSingleDoc: (nextDoc: MapDocumentV1) => void;
}

export function useDraftsAndHydration(
  core: StudioCore,
  deps: UseDraftsAndHydrationDeps,
) {
  const {
    setDocument,
    setScene,
    setAtlasManifest,
    setNodesById,
    setActiveNodeId,
    setImportExportOpen,
    setSaveState,
    setSaveErrorKind,
    setSavedDrafts,
    configRef,
    docRef,
    sceneRef,
    viewportRef,
    atlasManifestRef,
    nodesByIdRef,
    activeNodeIdRef,
    undoManagerRef,
    undoManagersByNodeRef,
    activeBackdropIngestCountRef,
    hasUserActedRef,
    getIdbAdapter,
    getProtectedBlobHashes,
    showToast,
    syncUndoFlags,
    syncRealmBrushDefault,
    commitViewport,
  } = core;
  const {
    importExportOpen,
    hydrateBackdropForDoc,
    replaceAtlasState,
    replaceDocumentState,
    resetAtlasToSingleDoc,
  } = deps;

  const refreshSavedDrafts = useCallback(async () => {
    try {
      const res = await getIdbAdapter().list({ limit: 30 });
      setSavedDrafts(res.items);
    } catch {
      setSavedDrafts([]);
    }
  }, [getIdbAdapter, setSavedDrafts]);

  const loadSavedDraft = useCallback(
    async (id: string) => {
      try {
        hasUserActedRef.current = true;
        const adapter = getIdbAdapter();
        const loadedAtlas = await adapter.loadAtlas(id);
        if (loadedAtlas && Object.keys(loadedAtlas.nodes).length > 0) {
          const status = replaceAtlasState(
            loadedAtlas.manifest,
            loadedAtlas.nodes,
            loadedAtlas.manifest.activeNodeId,
            'import',
          );
          setImportExportOpen(false);
          showToast(
            status === 'skipped' ? '已载入地图，撤销记录与当前草稿不符，已跳过历史。' :
              `已载入图谱草稿「${loadedAtlas.manifest.title}」（共 ${Object.keys(loadedAtlas.nodes).length} 张）`,
            status === 'skipped' ? 'warning' : 'success',
          );
          return;
        }

        const { document: loaded } = await adapter.load(id);
        const rebuilt = buildRenderScene(loaded);
        resetAtlasToSingleDoc(loaded);
        replaceDocumentState(loaded, rebuilt, 'import', {
          resetUndo: true,
          fitViewport: true,
        });
        setImportExportOpen(false);
        showToast(`已载入草稿「${loaded.meta.title}」`, 'success');
      } catch (err) {
        const msg = err instanceof Error ? err.message : '读取草稿失败';
        showToast(msg, 'error');
      }
    },
    [
      getIdbAdapter,
      hasUserActedRef,
      replaceAtlasState,
      replaceDocumentState,
      resetAtlasToSingleDoc,
      setImportExportOpen,
      showToast,
    ],
  );

  const deleteSavedDraft = useCallback(
    async (id: string) => {
      try {
        await getIdbAdapter().delete(id);
        await refreshSavedDrafts();
        showToast('已删除本地草稿', 'info');
      } catch (err) {
        showToast(err instanceof Error ? err.message : '删除草稿失败', 'error');
      }
    },
    [getIdbAdapter, refreshSavedDrafts, showToast],
  );

  // Hydrate latest local draft from IndexedDB in editor mode when no explicit URL seed was requested
  useEffect(() => {
    if (
      configRef.current.mode !== 'editor' ||
      configRef.current.temporary ||
      configRef.current.explicitSeedProvided
    ) {
      return;
    }

    let cancelled = false;
    let cancelIdleGc: (() => void) | null = null;

    const scheduleStartupIdleGc = () => {
      if (cancelled) return;
      const runGc = () => {
        cancelIdleGc = null;
        if (cancelled) return;
        // Defer safely if a backdrop ingest / tile write is currently in progress
        if (activeBackdropIngestCountRef.current > 0) {
          const deferTimer = setTimeout(scheduleStartupIdleGc, 2000);
          cancelIdleGc = () => clearTimeout(deferTimer);
          return;
        }
        const protectedHashes = getProtectedBlobHashes();
        void getIdbAdapter()
          .garbageCollectOrphanBlobs(protectedHashes)
          .catch(() => {
            // Non-blocking background maintenance
          });
      };

      if (
        typeof window !== 'undefined' &&
        typeof window.requestIdleCallback === 'function'
      ) {
        const idleHandle = window.requestIdleCallback(runGc, { timeout: 2000 });
        cancelIdleGc = () => {
          if (typeof window.cancelIdleCallback === 'function') {
            window.cancelIdleCallback(idleHandle);
          }
        };
      } else {
        const timer = setTimeout(runGc, 2000);
        cancelIdleGc = () => clearTimeout(timer);
      }
    };

    void (async () => {
      try {
        const adapter = getIdbAdapter();
        const { items } = await adapter.list({ limit: 1 });
        if (cancelled || hasUserActedRef.current || items.length === 0) {
          return;
        }
        // A second tab may have saved another project more recently.
        let preferred: string | null = null;
        try {
          const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
          if (nav?.type === 'reload') preferred = sessionStorage.getItem(tabDraftKey());
        } catch { /* Fall back to the most recently saved project. */ }
        const loadedAtlas = (preferred && preferred !== items[0].id
          ? await adapter.loadAtlas(preferred) : null) ?? await adapter.loadAtlas(items[0].id);
        let nextDoc: MapDocumentV1;
        let hydratedManifest: AtlasManifest | null = null;
        let hydratedNodes: Record<string, MapDocumentV1> | null = null;
        let hydratedActiveNodeId = 'root';

        if (loadedAtlas && Object.keys(loadedAtlas.nodes).length > 0) {
          hydratedManifest = loadedAtlas.manifest;
          hydratedNodes = upgradeWindows(loadedAtlas.manifest,loadedAtlas.nodes);
          hydratedActiveNodeId = loadedAtlas.nodes[loadedAtlas.manifest.activeNodeId]
            ? loadedAtlas.manifest.activeNodeId
            : loadedAtlas.manifest.rootNodeId;
          nextDoc =
            hydratedNodes[hydratedActiveNodeId] ??
            Object.values(loadedAtlas.nodes)[0];
        } else {
          const loaded = await adapter.load(items[0].id);
          nextDoc = loaded.document;
        }
        if (cancelled || hasUserActedRef.current) {
          return;
        }
        const launch = parseUrlLaunchOptions(window.location.search);
        if (launch.theme) {
          nextDoc = { ...nextDoc, view: { ...nextDoc.view, themeId: launch.theme } };
        }
        if (launch.layers || launch.hideLayers) {
          nextDoc = {
            ...nextDoc,
            view: {
              ...nextDoc.view,
              layerVisibility: applyUrlLayerVisibility(
                nextDoc.view.layerVisibility,
                launch,
              ),
            },
          };
        }
        let rebuilt = buildRenderScene(nextDoc);
        if (
          launch.snapshot &&
          (launch.snapshot === 'base' ||
            nextDoc.timeline.snapshots.some((s) => s.id === launch.snapshot))
        ) {
          const sw = switchSnapshot(nextDoc, launch.snapshot);
          nextDoc = sw.document;
          rebuilt = sw.scene;
        }

        if (hydratedManifest && hydratedNodes) {
          const nextNodesMap = { ...hydratedNodes, [hydratedActiveNodeId]: nextDoc };
          const { managers, status } = openHistory(hydratedManifest, nextNodesMap);
          undoManagersByNodeRef.current = managers;
          undoManagerRef.current = managers.get(hydratedActiveNodeId)!;
          if (status === 'skipped') showToast('已保留当前地图，跳过不匹配的撤销记录。', 'warning');
          atlasManifestRef.current = {
            ...withoutHistory(hydratedManifest),
            activeNodeId: hydratedActiveNodeId,
          };
          nodesByIdRef.current = nextNodesMap;
          activeNodeIdRef.current = hydratedActiveNodeId;
          setAtlasManifest(atlasManifestRef.current);
          setNodesById(nextNodesMap);
          setActiveNodeId(hydratedActiveNodeId);
        } else {
          resetAtlasToSingleDoc(nextDoc);
        }

        docRef.current = nextDoc;
        sceneRef.current = rebuilt;
        setDocument(nextDoc);
        setScene(rebuilt);
        syncUndoFlags();
        syncRealmBrushDefault(nextDoc);
        hydrateBackdropForDoc(nextDoc);
        setSaveState('saved');
        setSaveErrorKind(null);

        const vp = viewportRef.current;
        if (vp.viewportWidth > 0 && vp.viewportHeight > 0) {
          commitViewport(
            computeSceneFitViewport(
              rebuilt,
              vp.viewportWidth,
              vp.viewportHeight,
              24,
            ),
            false,
          );
        }
      } catch {
        // Silently keep freshly generated default world if IndexedDB is unavailable or empty
      } finally {
        if (!cancelled) {
          scheduleStartupIdleGc();
        }
      }
    })();

    return () => {
      cancelled = true;
      cancelIdleGc?.();
    };
  }, [
    activeBackdropIngestCountRef,
    activeNodeIdRef,
    atlasManifestRef,
    commitViewport,
    configRef,
    docRef,
    getIdbAdapter,
    getProtectedBlobHashes,
    hasUserActedRef,
    hydrateBackdropForDoc,
    nodesByIdRef,
    resetAtlasToSingleDoc,
    sceneRef,
    setActiveNodeId,
    setAtlasManifest,
    setDocument,
    setNodesById,
    setSaveErrorKind,
    setSaveState,
    setScene,
    syncRealmBrushDefault,
    syncUndoFlags,
    undoManagerRef,
    undoManagersByNodeRef,
    showToast,
    viewportRef,
  ]);

  // Refresh drafts list whenever modal opens
  useEffect(() => {
    if (importExportOpen) {
      void refreshSavedDrafts();
    }
  }, [importExportOpen, refreshSavedDrafts]);

  return {
    refreshSavedDrafts,
    loadSavedDraft,
    deleteSavedDraft,
  };
}
