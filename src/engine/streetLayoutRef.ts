/**
 * World Map Studio — Primary Ground-Layer StreetLayout Reference & Deduplication
 *
 * Pure TypeScript, zero DOM / React dependencies.
 * Eliminates ~1.2 MB duplicate `1F` storage between `doc.extensions['wms.streetLayout']`
 * and `doc.extensions['wms.streetLayoutsByLayer'][groundLayerId]` by storing a lightweight
 * `{ $refLayer: '__primary__' }` pointer inside `wms.streetLayoutsByLayer` while keeping
 * `doc.extensions['wms.streetLayout']` fully readable for legacy consumers.
 *
 * Strictly uses `Object.hasOwn` and NEVER bleeds the primary 1F layout onto blank
 * `4F` / `sky` / `subterranean` / `bathymetry` layers.
 */

import { STREET_LAYOUT_STYLES } from '../schema/engine-contract';
import type { StreetLayoutScene } from '../schema/engine-contract';
import type { MapDocumentV1 } from '../schema/types';

export const STREET_LAYOUT_REF_KEY = '$refLayer' as const;
export const STREET_LAYOUT_PRIMARY_REF_TARGET = '__primary__' as const;

const STREET_LAYOUT_EXT_KEY = 'wms.streetLayout' as const;
const STREET_LAYOUTS_BY_LAYER_EXT_KEY = 'wms.streetLayoutsByLayer' as const;

export interface StreetLayoutLayerRef {
  readonly $refLayer: string;
}

export function isStreetLayoutLayerRef(
  value: unknown,
): value is StreetLayoutLayerRef {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const ref = (value as Record<string, unknown>)[STREET_LAYOUT_REF_KEY];
  return typeof ref === 'string' && ref.length > 0;
}

export function createStreetLayoutLayerRef(
  layerId: string,
): StreetLayoutLayerRef {
  return { [STREET_LAYOUT_REF_KEY]: layerId };
}

function isValidStreetLayoutSceneShape(
  raw: unknown,
): raw is StreetLayoutScene {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return false;
  }
  const rec = raw as Record<string, unknown>;
  return (
    typeof rec.settlementKind === 'string' &&
    STREET_LAYOUT_STYLES.some(style => style === rec.style) &&
    Array.isArray(rec.waterFeatures) &&
    Array.isArray(rec.streets) &&
    Array.isArray(rec.blocks)
  );
}

function resolveRefEntry(
  rawEntry: unknown,
  primaryRaw: unknown,
  byLayer: Record<string, unknown> | undefined,
  seen: Set<string>,
): StreetLayoutScene | undefined {
  if (isValidStreetLayoutSceneShape(rawEntry)) {
    return rawEntry;
  }
  if (!isStreetLayoutLayerRef(rawEntry)) {
    return undefined;
  }
  const targetId = rawEntry.$refLayer;
  if (seen.has(targetId) || seen.size > 64) {
    return undefined;
  }
  seen.add(targetId);

  if (targetId === STREET_LAYOUT_PRIMARY_REF_TARGET) {
    if (isValidStreetLayoutSceneShape(primaryRaw)) {
      return primaryRaw;
    }
    return undefined;
  }

  if (byLayer && Object.hasOwn(byLayer, targetId)) {
    return resolveRefEntry(byLayer[targetId], primaryRaw, byLayer, seen);
  }
  return undefined;
}

function isPrimaryGroundLayerId(layerId: string): boolean {
  return layerId === '' || layerId === 'surface' || layerId === 'floor-1f';
}

/**
 * Resolves the effective `StreetLayoutScene` for `activeZLayerId` (defaults to
 * `doc.view.activeZLayerId ?? 'surface'`).
 * - Handles both legacy inline `wms.streetLayout` / `wms.streetLayoutsByLayer`
 *   and deduplicated `{ $refLayer: '__primary__' }` or `{ $refLayer: '<layerId>' }`.
 * - Strictly uses `Object.hasOwn` on `wms.streetLayoutsByLayer`.
 * - NEVER falls back to the 1F primary layout on blank `4F` / `sky` / `subterranean`
 *   / `bathymetry` layers.
 */
export function resolveStreetLayoutForLayer(
  doc: MapDocumentV1,
  activeZLayerId?: string,
): StreetLayoutScene | undefined {
  const extensions = doc.extensions;
  if (!extensions || typeof extensions !== 'object') {
    return undefined;
  }

  const primaryRaw = Object.hasOwn(extensions, STREET_LAYOUT_EXT_KEY)
    ? extensions[STREET_LAYOUT_EXT_KEY]
    : undefined;
  const byLayerRaw = Object.hasOwn(extensions, STREET_LAYOUTS_BY_LAYER_EXT_KEY)
    ? extensions[STREET_LAYOUTS_BY_LAYER_EXT_KEY]
    : undefined;
  const byLayer =
    byLayerRaw !== null &&
    typeof byLayerRaw === 'object' &&
    !Array.isArray(byLayerRaw)
      ? (byLayerRaw as Record<string, unknown>)
      : undefined;

  const targetLayerId = activeZLayerId ?? doc.view.activeZLayerId ?? 'surface';

  // Case 1: Multi-layer map is present -> strict own-key lookup (never bleed 1F to blank layers!)
  if (byLayer) {
    if (Object.hasOwn(byLayer, targetLayerId)) {
      const seen = new Set<string>([targetLayerId]);
      return resolveRefEntry(byLayer[targetLayerId], primaryRaw, byLayer, seen);
    }
    return undefined;
  }

  // Case 2: Single-layer map (only `wms.streetLayout`) -> only expose on ground/surface/1F layer
  if (!isPrimaryGroundLayerId(targetLayerId)) {
    return undefined;
  }

  if (isValidStreetLayoutSceneShape(primaryRaw)) {
    return primaryRaw;
  }
  if (isStreetLayoutLayerRef(primaryRaw)) {
    const seen = new Set<string>([STREET_LAYOUT_PRIMARY_REF_TARGET]);
    return resolveRefEntry(primaryRaw, undefined, undefined, seen);
  }
  return undefined;
}

/**
 * Resolves all own entries in `wms.streetLayoutsByLayer` into a clean record of
 * `StreetLayoutScene` objects (preserving shared object references for deduplicated entries).
 */
export function resolveAllStreetLayoutsByLayer(
  doc: MapDocumentV1,
): Record<string, StreetLayoutScene> | undefined {
  const extensions = doc.extensions;
  if (!extensions || typeof extensions !== 'object') {
    return undefined;
  }

  const primaryRaw = Object.hasOwn(extensions, STREET_LAYOUT_EXT_KEY)
    ? extensions[STREET_LAYOUT_EXT_KEY]
    : undefined;
  const byLayerRaw = Object.hasOwn(extensions, STREET_LAYOUTS_BY_LAYER_EXT_KEY)
    ? extensions[STREET_LAYOUTS_BY_LAYER_EXT_KEY]
    : undefined;

  if (
    byLayerRaw === null ||
    typeof byLayerRaw !== 'object' ||
    Array.isArray(byLayerRaw)
  ) {
    return undefined;
  }

  const byLayer = byLayerRaw as Record<string, unknown>;
  const out: Record<string, StreetLayoutScene> = Object.create(null);
  let count = 0;

  for (const layerId of Object.keys(byLayer)) {
    if (!Object.hasOwn(byLayer, layerId)) continue;
    const seen = new Set<string>([layerId]);
    const resolved = resolveRefEntry(byLayer[layerId], primaryRaw, byLayer, seen);
    if (resolved) {
      out[layerId] = resolved;
      count += 1;
    }
  }

  return count > 0 ? out : undefined;
}

function shallowValueEqual(a: unknown, b: unknown, depth = 0): boolean {
  if (Object.is(a, b)) return true;
  if (depth > 24) return false;
  if (
    a === null ||
    b === null ||
    typeof a !== 'object' ||
    typeof b !== 'object'
  ) {
    return false;
  }
  const aArr = Array.isArray(a);
  const bArr = Array.isArray(b);
  if (aArr || bArr) {
    if (!aArr || !bArr || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!shallowValueEqual(a[i], b[i], depth + 1)) return false;
    }
    return true;
  }
  const recA = a as Record<string, unknown>;
  const recB = b as Record<string, unknown>;
  const keysA = Object.keys(recA).filter((k) => recA[k] !== undefined);
  const keysB = Object.keys(recB).filter((k) => recB[k] !== undefined);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const k = keysA[i];
    if (!Object.hasOwn(recB, k) || recB[k] === undefined) return false;
    if (!shallowValueEqual(recA[k], recB[k], depth + 1)) return false;
  }
  return true;
}

function areStreetLayoutsEquivalent(
  a: StreetLayoutScene,
  b: StreetLayoutScene,
): boolean {
  if (a === b) return true;
  if (
    a.settlementKind !== b.settlementKind ||
    a.style !== b.style ||
    a.morphology !== b.morphology ||
    a.cityScale !== b.cityScale ||
    a.fineBuildingSeed !== b.fineBuildingSeed ||
    a.streets.length !== b.streets.length ||
    a.blocks.length !== b.blocks.length ||
    a.waterFeatures.length !== b.waterFeatures.length ||
    (a.walls?.length ?? 0) !== (b.walls?.length ?? 0) ||
    (a.landmarks?.length ?? 0) !== (b.landmarks?.length ?? 0) ||
    (a.verticalLinks?.length ?? 0) !== (b.verticalLinks?.length ?? 0)
  ) {
    return false;
  }
  return shallowValueEqual(a, b);
}

/**
 * Deduplicates `doc.extensions['wms.streetLayout']` against equivalent entries in
 * `doc.extensions['wms.streetLayoutsByLayer']` by replacing duplicate layer copies
 * with `{ $refLayer: '__primary__' }` (29 bytes instead of ~1.2 MB).
 *
 * Also normalizes docs where `wms.streetLayout` already holds `{ $refLayer: '<groundId>' }`
 * by promoting the real inline ground layout into `wms.streetLayout` and pointing
 * `wms.streetLayoutsByLayer[groundId]` at `{ $refLayer: '__primary__' }`.
 *
 * Pure COW: returns `doc` untouched (exact same reference) if nothing can be deduplicated.
 */
export function deduplicateStreetLayoutExtensions(
  doc: MapDocumentV1,
): MapDocumentV1 {
  const extensions = doc.extensions;
  if (!extensions || typeof extensions !== 'object') {
    return doc;
  }
  if (!Object.hasOwn(extensions, STREET_LAYOUTS_BY_LAYER_EXT_KEY)) {
    return doc;
  }
  const byLayerRaw = extensions[STREET_LAYOUTS_BY_LAYER_EXT_KEY];
  if (
    byLayerRaw === null ||
    typeof byLayerRaw !== 'object' ||
    Array.isArray(byLayerRaw)
  ) {
    return doc;
  }

  const byLayer = byLayerRaw as Record<string, unknown>;
  const primaryRaw = Object.hasOwn(extensions, STREET_LAYOUT_EXT_KEY)
    ? extensions[STREET_LAYOUT_EXT_KEY]
    : undefined;

  let promotedPrimary: StreetLayoutScene | undefined;
  let promotedFromLayerId: string | undefined;

  if (isValidStreetLayoutSceneShape(primaryRaw)) {
    promotedPrimary = primaryRaw;
  } else if (isStreetLayoutLayerRef(primaryRaw)) {
    const refId = primaryRaw.$refLayer;
    if (refId !== STREET_LAYOUT_PRIMARY_REF_TARGET && Object.hasOwn(byLayer, refId)) {
      const candidate = byLayer[refId];
      if (isValidStreetLayoutSceneShape(candidate)) {
        promotedPrimary = candidate;
        promotedFromLayerId = refId;
      }
    }
  } else {
    // No primary slot set yet: leave byLayer intact to avoid changing layer semantics
    return doc;
  }

  if (!promotedPrimary) {
    return doc;
  }

  let changed = promotedFromLayerId !== undefined;
  const nextByLayer: Record<string, unknown> = Object.create(null);

  for (const layerId of Object.keys(byLayer)) {
    if (!Object.hasOwn(byLayer, layerId)) continue;
    const entry = byLayer[layerId];
    if (layerId === promotedFromLayerId) {
      nextByLayer[layerId] = createStreetLayoutLayerRef(
        STREET_LAYOUT_PRIMARY_REF_TARGET,
      );
      changed = true;
    } else if (
      isValidStreetLayoutSceneShape(entry) &&
      areStreetLayoutsEquivalent(entry, promotedPrimary)
    ) {
      nextByLayer[layerId] = createStreetLayoutLayerRef(
        STREET_LAYOUT_PRIMARY_REF_TARGET,
      );
      changed = true;
    } else {
      nextByLayer[layerId] = entry;
    }
  }

  if (!changed) {
    return doc;
  }

  return {
    ...doc,
    extensions: {
      ...extensions,
      [STREET_LAYOUT_EXT_KEY]: promotedPrimary as unknown as Record<string, unknown>,
      [STREET_LAYOUTS_BY_LAYER_EXT_KEY]: nextByLayer,
    },
  };
}

/** IndexedDB's structured clone stores shared objects only once. Preserve inline
 * layers for old readers and never collapse a layer with even one different field. */
export function shareIdenticalLayers(doc: MapDocumentV1): MapDocumentV1 {
  const compact = deduplicateStreetLayoutExtensions(doc);
  if (compact === doc) return doc;
  const e = compact.extensions;
  const byLayer = e[STREET_LAYOUTS_BY_LAYER_EXT_KEY] as Record<string,unknown>;
  for (const [id,value] of Object.entries(byLayer)) {
    if (isStreetLayoutLayerRef(value) && value.$refLayer === STREET_LAYOUT_PRIMARY_REF_TARGET) {
      byLayer[id] = e[STREET_LAYOUT_EXT_KEY];
    }
  }
  return compact;
}
