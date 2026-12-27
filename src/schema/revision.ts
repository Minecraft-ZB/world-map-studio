/**
 * World Map Studio — O(1) WeakMap Monotonic Object Revision Tracking
 *
 * Pure TypeScript, zero dependencies.
 * Every immutable document / layout object receives a monotonic integer revision
 * on first read (O(1), zero JSON serialization). Copy-on-Write updates create new
 * top-level objects receiving fresh revisions while untouched sub-objects keep their
 * exact object identity and cached revision numbers.
 */

import type { StreetLayoutScene } from './engine-contract';
import type { MapDocumentV1 } from './types';

let globalRevisionCounter = 1;
const objectRevisions = new WeakMap<object, number>();

export function getObjectRevision(obj: object | null | undefined): number {
  if (obj === null || obj === undefined || typeof obj !== 'object') {
    return 0;
  }
  let rev = objectRevisions.get(obj);
  if (rev === undefined) {
    rev = globalRevisionCounter;
    globalRevisionCounter += 1;
    objectRevisions.set(obj, rev);
  }
  return rev;
}

export function stampObjectRevision<T extends object>(obj: T, rev?: number): T {
  const assigned =
    rev !== undefined && Number.isFinite(rev) && rev > 0
      ? Math.floor(rev)
      : globalRevisionCounter++;
  if (assigned >= globalRevisionCounter) {
    globalRevisionCounter = assigned + 1;
  }
  objectRevisions.set(obj, assigned);
  return obj;
}

export function getDocumentRevision(doc: MapDocumentV1): number {
  return getObjectRevision(doc);
}

export function getStreetLayoutRevision(
  layout: StreetLayoutScene | null | undefined,
): number {
  return getObjectRevision(layout);
}
