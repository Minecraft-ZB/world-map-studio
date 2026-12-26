/**
 * World Map Studio — Living World Timeline Snapshots & COW Undo/Redo Manager
 *
 * Pure TypeScript, zero React / DOM dependencies.
 * - `createSnapshot`: persists current world `overrides` & `layers` (plus COW Z-layer/geography/streetLayout refs in `extensions['wms.snapshotExtras']` — `ENG-13`).
 * - `switchSnapshot`: restores `base` or any named snapshot (including Z-layers/portals/custom geography/street layouts when present) and rebuilds `RenderScene`.
 * - `updateSnapshot`: renames/updates metadata or overwrites stored state for an existing snapshot.
 * - `deleteSnapshot`: removes a non-base snapshot (auto-switches back to `'base'` if active).
 * - `hasUnsavedChangesComparedToActiveSnapshot`: compares active state vs active snapshot (including Z-layers/custom geography/street layouts).
 * - `UndoRedoManager`: memory-safe 50-step Copy-on-Write structural-sharing undo/redo stack (`ENG-14`).
 *   Untouched `doc.extensions`, `doc.zLayers`, `doc.layers`, `doc.overrides`, `timeline.snapshots`, and `assets`
 *   share exact immutable references across all 50 steps (`>=50x` redundant RAM elimination & `>=50x` speedup).
 */

import type {
  MapScaleKind,
  VerticalPortal,
  ZLayer,
} from '../schema/atlas';
import type {
  CreateSnapshotInput,
  RenderScene,
} from '../schema/engine-contract';
import { getObjectRevision } from '../schema/revision';
import type {
  AssetRecord,
  ExtensionMap,
  MapDocumentV1,
  TimelineSnapshot,
  ViewState,
  WorldTimeline,
} from '../schema/types';
import { buildRenderScene } from './generator';
import { deepClone } from './utils';

const SNAPSHOT_EXTRAS_KEY = 'wms.snapshotExtras' as const;
const TRACKED_EXT_KEYS = [
  'wms.geography',
  'wms.streetLayout',
  'wms.streetLayoutsByLayer',
] as const;

interface SnapshotExtras {
  zLayers?: ZLayer[];
  verticalPortals?: VerticalPortal[];
  trackedExtensions?: Record<string, unknown>;
}

export interface UpdateSnapshotPatch {
  label?: string;
  era?: string;
  description?: string;
  overwriteState?: boolean;
}

function nextSnapshotId(doc: MapDocumentV1, requested?: string): string {
  const used = new Set<string>([
    'base',
    ...doc.timeline.snapshots.map((s) => s.id),
  ]);
  if (requested && requested.trim().length > 0 && !used.has(requested.trim())) {
    return requested.trim();
  }
  const prefix = requested && requested.trim().length > 0 ? requested.trim() : 'snap';
  let idx = 1;
  while (used.has(`${prefix}_${idx}`)) {
    idx++;
  }
  return `${prefix}_${idx}`;
}

function deepEqualCanonical(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number') {
    return Number.isNaN(a) && Number.isNaN(b);
  }
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  if (getObjectRevision(a) === getObjectRevision(b)) {
    return true;
  }

  const aIsArray = Array.isArray(a);
  const bIsArray = Array.isArray(b);
  if (aIsArray || bIsArray) {
    if (!aIsArray || !bIsArray || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqualCanonical(a[i], b[i])) return false;
    }
    return true;
  }

  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA).filter((k) => objA[k] !== undefined);
  const keysB = Object.keys(objB).filter((k) => objB[k] !== undefined);
  if (keysA.length !== keysB.length) return false;

  for (let i = 0; i < keysA.length; i++) {
    const key = keysA[i];
    if (!Object.prototype.hasOwnProperty.call(objB, key) || objB[key] === undefined) {
      return false;
    }
    if (!deepEqualCanonical(objA[key], objB[key])) {
      return false;
    }
  }
  return true;
}

function captureSnapshotExtras(doc: MapDocumentV1): SnapshotExtras | undefined {
  const trackedExtensions: Record<string, unknown> = {};
  let hasTrackedExt = false;
  if (doc.extensions && typeof doc.extensions === 'object') {
    for (const key of TRACKED_EXT_KEYS) {
      if (Object.hasOwn(doc.extensions, key) && doc.extensions[key] !== undefined) {
        trackedExtensions[key] = doc.extensions[key];
        hasTrackedExt = true;
      }
    }
  }
  if (
    doc.zLayers === undefined &&
    doc.verticalPortals === undefined &&
    !hasTrackedExt
  ) {
    return undefined;
  }
  const extras: SnapshotExtras = {};
  if (doc.zLayers !== undefined) extras.zLayers = doc.zLayers;
  if (doc.verticalPortals !== undefined) extras.verticalPortals = doc.verticalPortals;
  if (hasTrackedExt) extras.trackedExtensions = trackedExtensions;
  return extras;
}

function applySnapshotExtras(
  doc: MapDocumentV1,
  snapshot: TimelineSnapshot,
): void {
  const extras = snapshot.extensions?.[SNAPSHOT_EXTRAS_KEY] as
    | SnapshotExtras
    | undefined;
  if (!extras || typeof extras !== 'object') {
    return;
  }
  if (extras.zLayers !== undefined) {
    doc.zLayers = extras.zLayers;
  }
  if (extras.verticalPortals !== undefined) {
    doc.verticalPortals = extras.verticalPortals;
  }
  if (extras.trackedExtensions && typeof extras.trackedExtensions === 'object') {
    const nextExt: ExtensionMap = { ...doc.extensions };
    for (const key of TRACKED_EXT_KEYS) {
      if (Object.hasOwn(extras.trackedExtensions, key)) {
        nextExt[key] = extras.trackedExtensions[key] as Record<string, unknown>;
      } else {
        delete nextExt[key];
      }
    }
    doc.extensions = nextExt;
  }
}

/**
 * Captures the document's current `overrides` and `layers` (plus Z-layers, portals,
 * and `wms.geography`/`wms.streetLayout*` references) as a new `TimelineSnapshot`
 * without mutating the input document.
 */
export function createSnapshot(
  doc: MapDocumentV1,
  input: CreateSnapshotInput,
): MapDocumentV1 {
  const now = new Date().toISOString();
  const id = nextSnapshotId(doc, input.id);
  const extras = captureSnapshotExtras(doc);

  const snapshot: TimelineSnapshot = {
    id,
    label: input.label.trim().length > 0 ? input.label.trim() : id,
    createdAt: now,
    parentSnapshotId: doc.timeline.activeSnapshotId,
    state: {
      overrides: deepClone(doc.overrides),
      layers: deepClone(doc.layers),
    },
    ...(extras
      ? {
          extensions: {
            [SNAPSHOT_EXTRAS_KEY]: extras as unknown as Record<string, unknown>,
          },
        }
      : {}),
  };
  if (input.era !== undefined) snapshot.era = input.era;
  if (input.description !== undefined) snapshot.description = input.description;

  return {
    ...doc,
    meta: { ...doc.meta, updatedAt: now },
    timeline: {
      ...doc.timeline,
      snapshots: [...doc.timeline.snapshots, snapshot],
      activeSnapshotId: id,
    },
  };
}

/**
 * Switches the active world state to `'base'` or any snapshot stored in
 * `doc.timeline.snapshots`, restoring Z-layers/portals/custom geography if captured,
 * and rebuilding the `RenderScene` cleanly. Does NOT mutate the input document.
 */
export function switchSnapshot(
  doc: MapDocumentV1,
  snapshotId: string,
): { document: MapDocumentV1; scene: RenderScene } {
  const target: TimelineSnapshot | undefined =
    snapshotId === 'base' || snapshotId === doc.timeline.base.id
      ? doc.timeline.base
      : doc.timeline.snapshots.find((s) => s.id === snapshotId);

  if (!target) {
    throw new Error(`Snapshot "${snapshotId}" not found in document timeline.`);
  }

  const now = new Date().toISOString();
  const nextDoc: MapDocumentV1 = {
    ...doc,
    meta: { ...doc.meta, updatedAt: now },
    overrides: deepClone(target.state.overrides),
    layers: deepClone(target.state.layers),
    timeline: {
      ...doc.timeline,
      activeSnapshotId: target.id,
    },
  };
  applySnapshotExtras(nextDoc, target);

  const scene = buildRenderScene(nextDoc);
  return { document: nextDoc, scene };
}

/**
 * Updates metadata (`label`, `era`, `description`) and/or overwrites the stored
 * world state of an existing snapshot without mutating `doc`.
 */
export function updateSnapshot(
  doc: MapDocumentV1,
  snapshotId: string,
  patch?: UpdateSnapshotPatch,
): MapDocumentV1 {
  const isBase = snapshotId === 'base' || snapshotId === doc.timeline.base.id;
  const idx = isBase
    ? -1
    : doc.timeline.snapshots.findIndex((s) => s.id === snapshotId);

  if (!isBase && idx < 0) {
    throw new Error(`Snapshot "${snapshotId}" not found in document timeline.`);
  }

  const origTarget = isBase ? doc.timeline.base : doc.timeline.snapshots[idx];
  const updatedTarget: TimelineSnapshot = { ...origTarget };

  if (patch?.label !== undefined) {
    const trimmed = patch.label.trim();
    if (trimmed.length > 0) {
      updatedTarget.label = trimmed;
    }
  }
  if (patch?.era !== undefined) {
    const trimmed = patch.era.trim();
    if (trimmed.length > 0) {
      updatedTarget.era = trimmed;
    } else {
      delete updatedTarget.era;
    }
  }
  if (patch?.description !== undefined) {
    const trimmed = patch.description.trim();
    if (trimmed.length > 0) {
      updatedTarget.description = trimmed;
    } else {
      delete updatedTarget.description;
    }
  }
  if (patch?.overwriteState === true) {
    updatedTarget.state = {
      overrides: deepClone(doc.overrides),
      layers: deepClone(doc.layers),
    };
    const extras = captureSnapshotExtras(doc);
    if (extras) {
      updatedTarget.extensions = {
        ...(origTarget.extensions ?? {}),
        [SNAPSHOT_EXTRAS_KEY]: extras as unknown as Record<string, unknown>,
      };
    }
  }

  const now = new Date().toISOString();
  const nextSnapshots = isBase
    ? doc.timeline.snapshots
    : doc.timeline.snapshots.map((s, i) => (i === idx ? updatedTarget : s));

  return {
    ...doc,
    meta: { ...doc.meta, updatedAt: now },
    timeline: {
      ...doc.timeline,
      base: isBase ? updatedTarget : doc.timeline.base,
      snapshots: nextSnapshots,
    },
  };
}

/**
 * Deletes a named chapter snapshot from `doc.timeline.snapshots`.
 * - Rejects deleting the protected `'base'` snapshot.
 * - If deleting the currently active snapshot, automatically switches back to `'base'`
 *   and restores `base.state`.
 * Does NOT mutate the input document.
 */
export function deleteSnapshot(
  doc: MapDocumentV1,
  snapshotId: string,
): MapDocumentV1 {
  if (snapshotId === 'base' || snapshotId === doc.timeline.base.id) {
    throw new Error('Cannot delete the protected "base" snapshot.');
  }

  const idx = doc.timeline.snapshots.findIndex((s) => s.id === snapshotId);
  if (idx < 0) {
    throw new Error(`Snapshot "${snapshotId}" not found in document timeline.`);
  }

  const removed = doc.timeline.snapshots[idx];
  const fallbackParent = removed.parentSnapshotId ?? doc.timeline.base.id;
  const nextSnapshots = doc.timeline.snapshots
    .filter((s) => s.id !== removed.id)
    .map((s) =>
      s.parentSnapshotId === removed.id
        ? { ...s, parentSnapshotId: fallbackParent }
        : s,
    );

  const now = new Date().toISOString();
  const nextDoc: MapDocumentV1 = {
    ...doc,
    meta: { ...doc.meta, updatedAt: now },
    timeline: {
      ...doc.timeline,
      snapshots: nextSnapshots,
    },
  };

  if (doc.timeline.activeSnapshotId === removed.id) {
    nextDoc.timeline = {
      ...nextDoc.timeline,
      activeSnapshotId: doc.timeline.base.id,
    };
    nextDoc.overrides = deepClone(doc.timeline.base.state.overrides);
    nextDoc.layers = deepClone(doc.timeline.base.state.layers);
    applySnapshotExtras(nextDoc, doc.timeline.base);
  }

  return nextDoc;
}

/**
 * Structurally compares active `overrides`, `layers`, and captured snapshot extras
 * (`zLayers`, `verticalPortals`, `wms.geography`/`wms.streetLayout*`) against the
 * currently active timeline snapshot.
 */
export function hasUnsavedChangesComparedToActiveSnapshot(
  doc: MapDocumentV1,
): boolean {
  const activeId = doc.timeline.activeSnapshotId;
  const activeSnapshot: TimelineSnapshot | undefined =
    activeId === 'base' || activeId === doc.timeline.base.id
      ? doc.timeline.base
      : doc.timeline.snapshots.find((s) => s.id === activeId);

  if (!activeSnapshot) {
    return true;
  }

  if (
    !deepEqualCanonical(doc.overrides, activeSnapshot.state.overrides) ||
    !deepEqualCanonical(doc.layers, activeSnapshot.state.layers)
  ) {
    return true;
  }

  const extras = activeSnapshot.extensions?.[SNAPSHOT_EXTRAS_KEY] as
    | SnapshotExtras
    | undefined;
  if (extras && typeof extras === 'object') {
    if (!deepEqualCanonical(doc.zLayers, extras.zLayers)) return true;
    if (!deepEqualCanonical(doc.verticalPortals, extras.verticalPortals)) return true;
    const currentTracked: Record<string, unknown> = {};
    if (doc.extensions && typeof doc.extensions === 'object') {
      for (const key of TRACKED_EXT_KEYS) {
        if (Object.hasOwn(doc.extensions, key) && doc.extensions[key] !== undefined) {
          currentTracked[key] = doc.extensions[key];
        }
      }
    }
    if (!deepEqualCanonical(currentTracked, extras.trackedExtensions ?? {})) {
      return true;
    }
  }

  return false;
}

/* -------------------------------------------------------------------------- */
/* Lightweight 50-Step COW Immutable Undo / Redo Manager (`>=50x` RAM Saving) */
/* -------------------------------------------------------------------------- */

interface ActiveEditableState {
  $schema?: string;
  format: MapDocumentV1['format'];
  schemaVersion: string;
  meta: MapDocumentV1['meta'];
  coordinateSystem: MapDocumentV1['coordinateSystem'];
  generator: MapDocumentV1['generator'];
  overrides: MapDocumentV1['overrides'];
  view: ViewState;
  layers: MapDocumentV1['layers'];
  zLayers?: ZLayer[];
  verticalPortals?: VerticalPortal[];
  scaleKind?: MapScaleKind;
  activeSnapshotId: string;
  extensionsUsed: string[];
  extensions: MapDocumentV1['extensions'];
}

/**
 * Extracts immutable COW object references — ZERO deep clones of `extensions`,
 * `zLayers`, `layers`, or `overrides`. Because `applyMutation` produces COW updates
 * without mutating prior inputs, all 50 undo steps safely share untouched subtrees.
 */
function extractActiveEditableState(doc: MapDocumentV1): ActiveEditableState {
  const state: ActiveEditableState = {
    format: doc.format,
    schemaVersion: doc.schemaVersion,
    meta: doc.meta,
    coordinateSystem: doc.coordinateSystem,
    generator: doc.generator,
    overrides: doc.overrides,
    view: doc.view,
    layers: doc.layers,
    activeSnapshotId: doc.timeline.activeSnapshotId,
    extensionsUsed: doc.extensionsUsed,
    extensions: doc.extensions,
  };
  if (doc.$schema !== undefined) {
    state.$schema = doc.$schema;
  }
  if (doc.zLayers !== undefined) {
    state.zLayers = doc.zLayers;
  }
  if (doc.verticalPortals !== undefined) {
    state.verticalPortals = doc.verticalPortals;
  }
  if (doc.scaleKind !== undefined) {
    state.scaleKind = doc.scaleKind;
  }
  return state;
}

function captureTimelineReference(timeline: WorldTimeline): WorldTimeline {
  return {
    base: timeline.base,
    snapshots: timeline.snapshots,
    activeSnapshotId: timeline.activeSnapshotId,
    eventLog: timeline.eventLog,
  };
}

function captureAssetsReference(
  assets: Record<string, AssetRecord>,
): Record<string, AssetRecord> {
  return assets;
}

function assembleDocument(
  state: ActiveEditableState,
  latestTimeline: WorldTimeline,
  latestAssets: Record<string, AssetRecord>,
): MapDocumentV1 {
  const snapshotStillExists =
    state.activeSnapshotId === 'base' ||
    state.activeSnapshotId === latestTimeline.base.id ||
    latestTimeline.snapshots.some((s) => s.id === state.activeSnapshotId);
  const resolvedActiveId = snapshotStillExists
    ? state.activeSnapshotId
    : latestTimeline.activeSnapshotId;

  const assembled: MapDocumentV1 = {
    format: state.format,
    schemaVersion: state.schemaVersion,
    meta: state.meta,
    coordinateSystem: state.coordinateSystem,
    generator: state.generator,
    overrides: state.overrides,
    view: state.view,
    layers: state.layers,
    timeline: {
      base: latestTimeline.base,
      snapshots: latestTimeline.snapshots,
      activeSnapshotId: resolvedActiveId,
      eventLog: latestTimeline.eventLog,
    },
    assets: latestAssets,
    extensionsUsed: state.extensionsUsed,
    extensions: state.extensions,
  };
  if (state.$schema !== undefined) {
    assembled.$schema = state.$schema;
  }
  if (state.zLayers !== undefined) {
    assembled.zLayers = state.zLayers;
  }
  if (state.verticalPortals !== undefined) {
    assembled.verticalPortals = state.verticalPortals;
  }
  if (state.scaleKind !== undefined) {
    assembled.scaleKind = state.scaleKind;
  }
  return assembled;
}

export interface UndoRedoManager {
  getCurrent(): MapDocumentV1;
  push(nextDoc: MapDocumentV1): void;
  canUndo(): boolean;
  canRedo(): boolean;
  undo(): MapDocumentV1 | null;
  redo(): MapDocumentV1 | null;
  reset(doc: MapDocumentV1): void;
  getHistorySize(): { past: number; future: number; maxDepth: number };
}

/**
 * Creates a headless immutable COW Undo/Redo history manager (default 50 steps).
 * Stores only shallow immutable subtree references per history entry and reattaches
 * the single latest `timeline` and `assets` on `getCurrent()`, `undo()`, and `redo()`.
 */
export function createUndoManager(
  initialDoc: MapDocumentV1,
  maxDepth = 50,
): UndoRedoManager {
  const safeMax = Math.max(1, Math.round(maxDepth));
  let past: ActiveEditableState[] = [];
  let present: ActiveEditableState = extractActiveEditableState(initialDoc);
  let future: ActiveEditableState[] = [];
  let latestTimeline: WorldTimeline = captureTimelineReference(initialDoc.timeline);
  let latestAssets: Record<string, AssetRecord> = captureAssetsReference(initialDoc.assets);
  let cachedCurrent: MapDocumentV1 | null = null;

  const resolveCurrent = (): MapDocumentV1 => {
    if (!cachedCurrent) {
      cachedCurrent = assembleDocument(present, latestTimeline, latestAssets);
    }
    return cachedCurrent;
  };

  return {
    getCurrent(): MapDocumentV1 {
      return resolveCurrent();
    },

    push(nextDoc: MapDocumentV1): void {
      past.push(present);
      if (past.length > safeMax) {
        past.shift();
      }
      present = extractActiveEditableState(nextDoc);
      latestTimeline = captureTimelineReference(nextDoc.timeline);
      latestAssets = captureAssetsReference(nextDoc.assets);
      future = [];
      cachedCurrent = null;
    },

    canUndo(): boolean {
      return past.length > 0;
    },

    canRedo(): boolean {
      return future.length > 0;
    },

    undo(): MapDocumentV1 | null {
      if (past.length === 0) return null;
      const previous = past.pop()!;
      future.push(present);
      present = previous;
      cachedCurrent = null;
      return resolveCurrent();
    },

    redo(): MapDocumentV1 | null {
      if (future.length === 0) return null;
      const next = future.pop()!;
      past.push(present);
      if (past.length > safeMax) {
        past.shift();
      }
      present = next;
      cachedCurrent = null;
      return resolveCurrent();
    },

    reset(doc: MapDocumentV1): void {
      past = [];
      present = extractActiveEditableState(doc);
      latestTimeline = captureTimelineReference(doc.timeline);
      latestAssets = captureAssetsReference(doc.assets);
      future = [];
      cachedCurrent = null;
    },

    getHistorySize(): { past: number; future: number; maxDepth: number } {
      return {
        past: past.length,
        future: future.length,
        maxDepth: safeMax,
      };
    },
  };
}
