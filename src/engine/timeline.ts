/**
 * World Map Studio — Living World Timeline Snapshots & Undo/Redo Manager
 *
 * Pure TypeScript, zero React / DOM dependencies.
 * - `createSnapshot`: persists current world `overrides` & `layers` as a named story/era snapshot.
 * - `switchSnapshot`: restores `base` (initial world) or any named snapshot and rebuilds `RenderScene`.
 * - `updateSnapshot`: renames/updates metadata or overwrites stored state for an existing snapshot.
 * - `deleteSnapshot`: removes a non-base snapshot (auto-switches back to `'base'` if active).
 * - `hasUnsavedChangesComparedToActiveSnapshot`: canonical structural diff of current `overrides`+`layers` vs active snapshot.
 * - `UndoRedoManager`: memory-safe 50-step (configurable) immutable undo/redo stack that stores only
 *   the active editable state per step (never duplicating `timeline.snapshots` or `assets` 50x).
 */

import type {
  BackdropImageConfig,
  MapScaleKind,
  VerticalPortal,
  ZLayer,
} from '../schema/atlas';
import type {
  CreateSnapshotInput,
  RenderScene,
} from '../schema/engine-contract';
import type {
  AssetRecord,
  MapDocumentV1,
  TimelineSnapshot,
  ViewState,
  WorldTimeline,
} from '../schema/types';
import { buildRenderScene } from './generator';
import { deepClone } from './utils';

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

/**
 * Captures the document's current `overrides` and `layers` as a new `TimelineSnapshot`
 * without mutating the input document.
 */
export function createSnapshot(
  doc: MapDocumentV1,
  input: CreateSnapshotInput,
): MapDocumentV1 {
  const nextDoc = deepClone(doc);
  const now = new Date().toISOString();
  const id = nextSnapshotId(nextDoc, input.id);

  const snapshot: TimelineSnapshot = {
    id,
    label: input.label.trim().length > 0 ? input.label.trim() : id,
    createdAt: now,
    parentSnapshotId: nextDoc.timeline.activeSnapshotId,
    state: {
      overrides: deepClone(nextDoc.overrides),
      layers: deepClone(nextDoc.layers),
    },
  };
  if (input.era !== undefined) snapshot.era = input.era;
  if (input.description !== undefined) snapshot.description = input.description;

  nextDoc.timeline.snapshots.push(snapshot);
  nextDoc.timeline.activeSnapshotId = id;
  nextDoc.meta.updatedAt = now;

  return nextDoc;
}

/**
 * Switches the active world state to `'base'` (initial chapter 0 world) or any snapshot
 * stored in `doc.timeline.snapshots`, rebuilding the `RenderScene` cleanly.
 * Does NOT mutate the input document.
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

  const nextDoc = deepClone(doc);
  nextDoc.overrides = deepClone(target.state.overrides);
  nextDoc.layers = deepClone(target.state.layers);
  nextDoc.timeline.activeSnapshotId = target.id;
  nextDoc.meta.updatedAt = new Date().toISOString();

  const scene = buildRenderScene(nextDoc);
  return { document: nextDoc, scene };
}

/**
 * Updates metadata (`label`, `era`, `description`) and/or overwrites the stored
 * world state (`overrides` + `layers`) of an existing snapshot without mutating `doc`.
 */
export function updateSnapshot(
  doc: MapDocumentV1,
  snapshotId: string,
  patch?: UpdateSnapshotPatch,
): MapDocumentV1 {
  const nextDoc = deepClone(doc);
  const target: TimelineSnapshot | undefined =
    snapshotId === 'base' || snapshotId === nextDoc.timeline.base.id
      ? nextDoc.timeline.base
      : nextDoc.timeline.snapshots.find((s) => s.id === snapshotId);

  if (!target) {
    throw new Error(`Snapshot "${snapshotId}" not found in document timeline.`);
  }

  if (patch?.label !== undefined) {
    const trimmed = patch.label.trim();
    if (trimmed.length > 0) {
      target.label = trimmed;
    }
  }
  if (patch?.era !== undefined) {
    const trimmed = patch.era.trim();
    if (trimmed.length > 0) {
      target.era = trimmed;
    } else {
      delete target.era;
    }
  }
  if (patch?.description !== undefined) {
    const trimmed = patch.description.trim();
    if (trimmed.length > 0) {
      target.description = trimmed;
    } else {
      delete target.description;
    }
  }
  if (patch?.overwriteState === true) {
    target.state = {
      overrides: deepClone(nextDoc.overrides),
      layers: deepClone(nextDoc.layers),
    };
  }

  nextDoc.meta.updatedAt = new Date().toISOString();
  return nextDoc;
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

  const nextDoc = deepClone(doc);
  const [removed] = nextDoc.timeline.snapshots.splice(idx, 1);

  const fallbackParent = removed.parentSnapshotId ?? nextDoc.timeline.base.id;
  for (const snap of nextDoc.timeline.snapshots) {
    if (snap.parentSnapshotId === removed.id) {
      snap.parentSnapshotId = fallbackParent;
    }
  }

  if (nextDoc.timeline.activeSnapshotId === removed.id) {
    nextDoc.timeline.activeSnapshotId = nextDoc.timeline.base.id;
    nextDoc.overrides = deepClone(nextDoc.timeline.base.state.overrides);
    nextDoc.layers = deepClone(nextDoc.timeline.base.state.layers);
  }

  nextDoc.meta.updatedAt = new Date().toISOString();
  return nextDoc;
}

/**
 * Structurally compares the document's active `overrides` and `layers` against
 * the currently active timeline snapshot (`base` or a named snapshot in `snapshots[]`).
 * Returns `true` when unsaved edits exist relative to the active snapshot.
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

  return !(
    deepEqualCanonical(doc.overrides, activeSnapshot.state.overrides) &&
    deepEqualCanonical(doc.layers, activeSnapshot.state.layers)
  );
}

/* -------------------------------------------------------------------------- */
/* Lightweight 50-Step Immutable Undo / Redo Manager (Memory-Safe)            */
/* -------------------------------------------------------------------------- */

export interface ActiveEditableState {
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

function shallowCloneBackdropRef(
  backdrop: BackdropImageConfig | null | undefined,
): BackdropImageConfig | null | undefined {
  if (backdrop === undefined || backdrop === null) return backdrop;
  // Preserve heavy tilePyramid reference without deep-cloning 50x across undo history
  return {
    ...backdrop,
    ...(backdrop.bounds ? { bounds: [...backdrop.bounds] as typeof backdrop.bounds } : {}),
  };
}

function cloneViewLight(view: ViewState): ViewState {
  const cloned: ViewState = {
    ...view,
    layerVisibility: { ...view.layerVisibility },
    viewport: {
      center: [view.viewport.center[0], view.viewport.center[1]],
      zoom: view.viewport.zoom,
    },
  };
  if (view.activeZLayerId !== undefined) cloned.activeZLayerId = view.activeZLayerId;
  if (view.onionSkin !== undefined) cloned.onionSkin = { ...view.onionSkin };
  if (view.backdrop !== undefined) {
    cloned.backdrop = shallowCloneBackdropRef(view.backdrop);
  }
  if (view.eraPreset !== undefined) cloned.eraPreset = view.eraPreset;
  return cloned;
}

function shallowShareExtensions(
  extensions: MapDocumentV1['extensions'],
): MapDocumentV1['extensions'] {
  const out: MapDocumentV1['extensions'] = {};
  const keys = Object.keys(extensions);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    out[k] = extensions[k];
  }
  return out;
}

function cloneZLayersLight(
  zLayers: readonly ZLayer[] | undefined,
): ZLayer[] | undefined {
  if (zLayers === undefined) return undefined;
  return zLayers.map((layer) => {
    const next: ZLayer = {
      id: layer.id,
      kind: layer.kind,
      zIndex: layer.zIndex,
      label: layer.label,
      enabled: layer.enabled,
    };
    if (layer.medium !== undefined) next.medium=layer.medium;
    if (layer.platforms !== undefined) next.platforms=deepClone(layer.platforms);
    if (layer.annotations !== undefined) next.annotations = deepClone(layer.annotations);
    if (layer.settlements !== undefined) next.settlements = deepClone(layer.settlements);
    if (layer.routes !== undefined) next.routes = deepClone(layer.routes);
    if (layer.backdrop !== undefined) {
      next.backdrop = shallowCloneBackdropRef(layer.backdrop) ?? undefined;
    }
    if (layer.extensions !== undefined) next.extensions = shallowShareExtensions(layer.extensions);
    return next;
  });
}

export function extractActiveEditableState(doc: MapDocumentV1): ActiveEditableState {
  const state: ActiveEditableState = {
    format: doc.format,
    schemaVersion: doc.schemaVersion,
    meta: deepClone(doc.meta),
    coordinateSystem: deepClone(doc.coordinateSystem),
    generator: deepClone(doc.generator),
    overrides: deepClone(doc.overrides),
    view: cloneViewLight(doc.view),
    layers: deepClone(doc.layers),
    activeSnapshotId: doc.timeline.activeSnapshotId,
    extensionsUsed: [...doc.extensionsUsed],
    // Structural sharing: clone ONLY the top-level extensions map container while keeping
    // untouched extension payload references (`wms.streetLayout`, `wms.geography`, etc.)
    // identical (`===`) across push/undo/redo so WeakMap caches stay warm and RAM never spikes.
    extensions: shallowShareExtensions(doc.extensions),
  };
  if (doc.$schema !== undefined) {
    state.$schema = doc.$schema;
  }
  if (doc.zLayers !== undefined) {
    state.zLayers = cloneZLayersLight(doc.zLayers);
  }
  if (doc.verticalPortals !== undefined) {
    state.verticalPortals = deepClone(doc.verticalPortals);
  }
  if (doc.scaleKind !== undefined) {
    state.scaleKind = doc.scaleKind;
  }
  return state;
}

function captureTimelineReference(timeline: WorldTimeline): WorldTimeline {
  return {
    base: timeline.base,
    snapshots: [...timeline.snapshots],
    activeSnapshotId: timeline.activeSnapshotId,
    eventLog: [...timeline.eventLog],
  };
}

function captureAssetsReference(
  assets: Record<string, AssetRecord>,
): Record<string, AssetRecord> {
  return { ...assets };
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
    meta: deepClone(state.meta),
    coordinateSystem: deepClone(state.coordinateSystem),
    generator: deepClone(state.generator),
    overrides: deepClone(state.overrides),
    view: cloneViewLight(state.view),
    layers: deepClone(state.layers),
    timeline: {
      base: latestTimeline.base,
      snapshots: [...latestTimeline.snapshots],
      activeSnapshotId: resolvedActiveId,
      eventLog: [...latestTimeline.eventLog],
    },
    assets: { ...latestAssets },
    extensionsUsed: [...state.extensionsUsed],
    extensions: shallowShareExtensions(state.extensions),
  };
  if (state.$schema !== undefined) {
    assembled.$schema = state.$schema;
  }
  if (state.zLayers !== undefined) {
    assembled.zLayers = cloneZLayersLight(state.zLayers);
  }
  if (state.verticalPortals !== undefined) {
    assembled.verticalPortals = deepClone(state.verticalPortals);
  }
  if (state.scaleKind !== undefined) {
    assembled.scaleKind = state.scaleKind;
  }
  return assembled;
}

export interface LinkedAtlasStep {child:string;parent:string; members?:string[]; planId?:string}

/** Nearest transition first. The link belongs to the edge, not its destination. */
export interface HistoryEdge {
  state: ActiveEditableState;
  link?: LinkedAtlasStep;
}
export interface HistorySnapshot {
  undo: HistoryEdge[];
  redo: HistoryEdge[];
}

/** Preflight all stacks before advancing any of them. Identity matters:
 * two independent requests can legitimately use the same batch id. */
export function historyPeers(step:LinkedAtlasStep,active:string,direction:'undo'|'redo',
  managers:Map<string,UndoRedoManager>,nodes:Record<string,MapDocumentV1>){
  const ids=step.members??[step.child,step.parent];
  if(!ids.includes(active)||new Set(ids).size!==ids.length)return;
  for(const id of ids){
    const m=managers.get(id);
    if(!nodes[id]||!m||m.linkedStep(direction)!==step||
      !(direction==='undo'?m.canUndo():m.canRedo()))return;
  }
  return ids.filter(id=>id!==active);
}
export interface UndoRedoManager {
  snapshot(): HistorySnapshot;
  getCurrent(): MapDocumentV1;
  push(nextDoc: MapDocumentV1,pair?:LinkedAtlasStep): void;
  linkedStep(direction:'undo'|'redo'):LinkedAtlasStep|undefined;
  canUndo(): boolean;
  canRedo(): boolean;
  undo(): MapDocumentV1 | null;
  redo(): MapDocumentV1 | null;
  reset(doc: MapDocumentV1): void;
  getHistorySize(): { past: number; future: number; maxDepth: number };
}

/**
 * Creates a headless immutable Undo/Redo history manager (default 50 steps).
 * Internally stores only `ActiveEditableState` per history entry and reattaches the
 * single latest `timeline` (preserving all saved chapter snapshots) and `assets` on
 * `getCurrent()`, `undo()`, and `redo()`, preventing O(depth * snapshots) memory bloat.
 */
export function createUndoManager(
  initialDoc: MapDocumentV1,
  maxDepth = 50,
  restored?: HistorySnapshot,
): UndoRedoManager {
  const safeMax = Math.max(1, Math.round(maxDepth));
  const steps=new WeakMap<ActiveEditableState,LinkedAtlasStep>();
  let past: ActiveEditableState[] = [];
  let present: ActiveEditableState = extractActiveEditableState(initialDoc);
  let future: ActiveEditableState[] = [];
  let latestTimeline: WorldTimeline = captureTimelineReference(initialDoc.timeline);
  let latestAssets: Record<string, AssetRecord> = captureAssetsReference(initialDoc.assets);
  let cachedCurrent: MapDocumentV1 | null = null;

  if (restored) {
    let from = present;
    for (const { state, link } of restored.undo.slice(0, safeMax)) {
      if (link) steps.set(from, link);
      past.unshift(state);
      from = state;
    }
    for (const { state, link } of restored.redo.slice(0, safeMax)) {
      if (link) steps.set(state, link);
      future.unshift(state);
    }
  }

  const resolveCurrent = (): MapDocumentV1 => {
    if (!cachedCurrent) {
      cachedCurrent = assembleDocument(present, latestTimeline, latestAssets);
    }
    return cachedCurrent;
  };

  return {
    snapshot() {
      return {
        undo: past.map((state, i) => ({ state, link: steps.get(past[i + 1] ?? present) })).reverse(),
        redo: future.map(state => ({ state, link: steps.get(state) })).reverse(),
      };
    },
    getCurrent(): MapDocumentV1 {
      return resolveCurrent();
    },

    linkedStep(direction){
      const state=direction==='undo'?present:future.at(-1);
      return state&&steps.get(state);
    },
    push(nextDoc: MapDocumentV1,pair?:LinkedAtlasStep): void {
      past.push(present);
      if (past.length > safeMax) {
        past.shift();
      }
      present = extractActiveEditableState(nextDoc);
      if(pair)steps.set(present,pair);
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
