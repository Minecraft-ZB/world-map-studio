/**
 * World Map Studio — Living World Timeline Snapshots & Undo/Redo Manager
 *
 * Pure TypeScript, zero React / DOM dependencies.
 * - `createSnapshot`: persists current world `overrides` & `layers` as a named story/era snapshot.
 * - `switchSnapshot`: restores `base` (initial world) or any named snapshot and rebuilds `RenderScene`.
 * - `UndoRedoManager`: immutable 50-step (configurable) undo/redo history stack for editor UIs.
 */

import type {
  CreateSnapshotInput,
  RenderScene,
} from '../schema/engine-contract';
import type { MapDocumentV1, TimelineSnapshot } from '../schema/types';
import { buildRenderScene } from './generator';
import { deepClone } from './utils';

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

/* -------------------------------------------------------------------------- */
/* Lightweight 50-Step Immutable Undo / Redo Manager                          */
/* -------------------------------------------------------------------------- */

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
 * Creates a headless immutable Undo/Redo history manager (default 50 steps).
 */
export function createUndoManager(
  initialDoc: MapDocumentV1,
  maxDepth = 50,
): UndoRedoManager {
  const safeMax = Math.max(1, Math.round(maxDepth));
  let past: MapDocumentV1[] = [];
  let present: MapDocumentV1 = deepClone(initialDoc);
  let future: MapDocumentV1[] = [];

  return {
    getCurrent(): MapDocumentV1 {
      return present;
    },

    push(nextDoc: MapDocumentV1): void {
      past.push(present);
      if (past.length > safeMax) {
        past.shift();
      }
      present = deepClone(nextDoc);
      future = [];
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
      return present;
    },

    redo(): MapDocumentV1 | null {
      if (future.length === 0) return null;
      const next = future.pop()!;
      past.push(present);
      if (past.length > safeMax) {
        past.shift();
      }
      present = next;
      return present;
    },

    reset(doc: MapDocumentV1): void {
      past = [];
      present = deepClone(doc);
      future = [];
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
