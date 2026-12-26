/**
 * World Map Studio — Pure Helpers Extracted from `useMapStudio.ts` (`studioHelpers.ts`)
 *
 * Wave 2 Slice D decomposition: 100% behavioral parity with HEAD 261e0fe.
 */

import { stripCityMapSuffixes } from '../adapters';
import {
  CITY_BLUEPRINT_EXTENSION_KEY,
  CITY_LANDMARK_CATEGORY_META,
  STREET_LAYOUT_EXTENSION_KEY,
  STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY,
  buildRenderScene,
  createAtlasManifest,
  deepClone,
  generateDocument,
  switchSnapshot,
} from '../engine';
import {
  applyUrlLayerVisibility,
  parseUrlLaunchOptions,
} from '../integration';
import {
  fitCitySceneToViewport,
  fitSceneToViewport,
} from '../renderer';
import {
  CUSTOM_GEOGRAPHY_EXTENSION_KEY,
  createDefaultBuildingZLayers,
  createDefaultWorldZLayers,
  type AtlasManifest,
  type BBox,
  type BackdropImageConfig,
  type CityBlueprintSpec,
  type CityLandmarkCategory,
  type CustomGeographyExtension,
  type EraPresetId,
  type MapDocumentV1,
  type MapScaleConfig,
  type OptionalLayerId,
  type ProvinceEntity,
  type RenderScene,
  type RenderedCityLandmark,
  type RoadDensityTier,
  type SettlementEntity,
  type StreetLayoutScene,
  type ThemeId,
  type Vec2,
  type ViewportTransform,
  type ZLayer,
} from '../schema';
import { DEFAULT_THEME_ID } from '../themes';
import type { StudioRuntimeConfig } from './types';
export const DEFAULT_STUDIO_SEED = 'emerald-crown-108';
export const TOUCH_BRUSH_HINT_KEY = 'wms_touch_brush_hint_dismissed_v1';
export const TIMELINE_PLAYBACK_INTERVAL_MS = 1800;

export function readTouchBrushHintDismissed(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(TOUCH_BRUSH_HINT_KEY) === '1';
  } catch {
    return false;
  }
}

export function persistTouchBrushHintDismissed(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(TOUCH_BRUSH_HINT_KEY, '1');
  } catch {
    // Ignore storage quota or sandbox restrictions
  }
}

export function getSnapshotById(doc: MapDocumentV1, snapshotId: string) {
  if (snapshotId === 'base' || snapshotId === doc.timeline.base.id) {
    return doc.timeline.base;
  }
  return (
    doc.timeline.snapshots.find((s) => s.id === snapshotId) ?? doc.timeline.base
  );
}

const SEED_ADJECTIVES = [
  'emerald',
  'silver',
  'azure',
  'amber',
  'crimson',
  'ivory',
  'obsidian',
  'golden',
  'misty',
  'northern',
  'sunken',
  'iron',
];

const SEED_NOUNS = [
  'crown',
  'archipelago',
  'bastion',
  'fjord',
  'horizon',
  'meridian',
  'haven',
  'reach',
  'citadel',
  'crest',
  'vale',
  'spire',
];

export function generateRandomSeed(): string {
  const adj = SEED_ADJECTIVES[Math.floor(Math.random() * SEED_ADJECTIVES.length)];
  const noun = SEED_NOUNS[Math.floor(Math.random() * SEED_NOUNS.length)];
  const num = Math.floor(100 + Math.random() * 900);
  return `${adj}-${noun}-${num}`;
}


export function hasDocumentManualEdits(
  doc: MapDocumentV1,
  atlas?: { nodesById?: Record<string, MapDocumentV1>; manifest?: AtlasManifest },
): boolean {
  if (atlas?.nodesById && Object.keys(atlas.nodesById).length > 1) return true;
  if (atlas?.manifest && Object.keys(atlas.manifest.nodes).length > 1) return true;
  if (doc.view.backdrop) return true;
  if (doc.zLayers && doc.zLayers.some((l) => l.id !== 'surface' && l.enabled)) return true;
  if (Object.keys(doc.overrides.cells).length > 0) return true;
  if (Object.keys(doc.overrides.realmCells).length > 0) return true;
  if (doc.timeline.snapshots.length > 0) return true;
  if (doc.timeline.eventLog.length > 0) return true;
  if (doc.layers.annotations.length > 0) return true;
  if (doc.layers.settlements.some((s) => s.source !== 'generated')) return true;
  if (doc.layers.routes.some((r) => r.source !== 'generated')) return true;
  if (doc.layers.realms.some((r) => r.source !== 'generated')) return true;
  if ((doc.layers.provinces ?? []).some((p) => p.source !== 'generated')) return true;
  const geoExt = doc.extensions?.[CUSTOM_GEOGRAPHY_EXTENSION_KEY] as
    | CustomGeographyExtension
    | undefined;
  if (
    geoExt &&
    (geoExt.hasSculptedTerrain ||
      (geoExt.rivers && geoExt.rivers.length > 0) ||
      (geoExt.lakes && geoExt.lakes.length > 0))
  ) {
    return true;
  }
  return false;
}

export function inferMetersPerUnitFromScale(scale: MapScaleConfig): number {
  const v = Number.isFinite(scale.unitsPerLogicalUnit) && scale.unitsPerLogicalUnit > 0
    ? scale.unitsPerLogicalUnit
    : 2.5;
  switch (scale.units) {
    case 'm':
      return v;
    case 'km':
      return v * 1000;
    case 'mi':
      return v * 1609.344;
    case 'leagues':
      return v * 4828.032;
  }
}

export function computeProvinceFallbackBounds(
  prov: ProvinceEntity,
): [number, number, number, number] {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const poly of prov.polygons) {
    const outer = poly[0];
    if (!outer) continue;
    for (const [x, y] of outer) {
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  if (Number.isFinite(minX) && Number.isFinite(minY)) {
    return [minX, minY, maxX, maxY];
  }
  const [ax, ay] = prov.labelAnchor;
  return [ax - 60, ay - 60, ax + 60, ay + 60];
}

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function pickSnapshotSummary(
  snap: MapDocumentV1['timeline']['base'],
): Pick<
  MapDocumentV1['timeline']['base'],
  'id' | 'label' | 'era' | 'description' | 'createdAt'
> {
  return {
    id: snap.id,
    label: snap.label,
    era: snap.era,
    description: snap.description,
    createdAt: snap.createdAt,
  };
}

export function findEntityLayerInDoc(
  doc: MapDocumentV1,
  entityId: string,
): 'settlements' | 'realms' | 'provinces' | 'routes' | 'regions' | 'annotations' | null {
  if (doc.layers.settlements.some((e) => e.id === entityId)) return 'settlements';
  if ((doc.layers.provinces ?? []).some((e) => e.id === entityId)) return 'provinces';
  if (doc.layers.realms.some((e) => e.id === entityId)) return 'realms';
  if (doc.layers.routes.some((e) => e.id === entityId)) return 'routes';
  if (doc.layers.annotations.some((e) => e.id === entityId)) return 'annotations';
  if (doc.layers.regions.some((e) => e.id === entityId)) return 'regions';
  return null;
}

export function resolveEntityObject(
  doc: MapDocumentV1,
  layer: 'regions' | 'realms' | 'settlements' | 'routes' | 'annotations',
  entityId: string,
) {
  switch (layer) {
    case 'settlements':
      return doc.layers.settlements.find((s) => s.id === entityId);
    case 'realms':
      return doc.layers.realms.find((r) => r.id === entityId);
    case 'routes':
      return doc.layers.routes.find((r) => r.id === entityId);
    case 'regions':
      return doc.layers.regions.find((r) => r.id === entityId);
    case 'annotations':
      return doc.layers.annotations.find((a) => a.id === entityId);
  }
}

export function ensureDocZLayers(doc: MapDocumentV1): ZLayer[] {
  if (doc.zLayers && doc.zLayers.length > 0) {
    return doc.zLayers;
  }
  return doc.scaleKind === 'manor' || doc.scaleKind === 'interior'
    ? createDefaultBuildingZLayers()
    : createDefaultWorldZLayers();
}

export function resolveActiveZLayer(doc: MapDocumentV1): ZLayer {
  const layers = ensureDocZLayers(doc);
  const targetId = doc.view.activeZLayerId ?? 'surface';
  return (
    layers.find((l) => l.id === targetId) ??
    layers.find((l) => l.enabled) ??
    layers[0]
  );
}

export function resolveActiveBackdrop(
  doc: MapDocumentV1,
  activeLayer: ZLayer,
): BackdropImageConfig | null {
  if (activeLayer.id !== 'surface' && activeLayer.backdrop) {
    return activeLayer.backdrop;
  }
  return activeLayer.id === 'surface' ? (doc.view.backdrop ?? null) : (activeLayer.backdrop ?? null);
}

/**
 * Resolves the smartest Onion Skin reference Z-layer ID for the active layer:
 * - Multi-tier / floor layers: prefers the immediately lower floor (e.g. 3F->2F, 2F->1F),
 *   for underground floors (B1) prefers 1F (closest floor above), and for 1F prefers B1 or 2F.
 * - World/region Z-layers: defaults to `'surface'`.
 */
export function resolveSmartOnionSkinTargetId(
  layers: readonly ZLayer[],
  activeLayer: ZLayer,
): string {
  if (activeLayer.kind !== 'floor') {
    return 'surface';
  }
  const candidates = layers.filter((l) => l.enabled && l.id !== activeLayer.id);
  if (candidates.length === 0) {
    return 'surface';
  }
  if (activeLayer.zIndex < 0) {
    // Underground (e.g. B1 -> 1F, B2 -> B1/1F): pick closest floor above
    const above = candidates
      .filter((l) => l.zIndex > activeLayer.zIndex)
      .sort((a, b) => a.zIndex - b.zIndex);
    if (above.length > 0) return above[0].id;
  } else if (activeLayer.zIndex > 0) {
    // Upper floor (e.g. 3F -> 2F, 2F -> 1F): pick immediately lower floor
    const below = candidates
      .filter((l) => l.zIndex < activeLayer.zIndex)
      .sort((a, b) => b.zIndex - a.zIndex);
    if (below.length > 0) return below[0].id;
  } else {
    // Ground floor (1F at zIndex 0): prefer B1 if present, else 2F
    const below = candidates
      .filter((l) => l.zIndex < 0)
      .sort((a, b) => b.zIndex - a.zIndex);
    if (below.length > 0) return below[0].id;
    const above = candidates
      .filter((l) => l.zIndex > 0)
      .sort((a, b) => a.zIndex - b.zIndex);
    if (above.length > 0) return above[0].id;
  }
  return candidates[0].id;
}

export function translateRingPoints(pts: readonly Vec2[], dx: number, dy: number): Vec2[] {
  return pts.map((p): Vec2 => [
    Math.round((p[0] + dx) * 100) / 100,
    Math.round((p[1] + dy) * 100) / 100,
  ]);
}

export function syncLandmarkArrayWithSettlement(
  landmarks: RenderedCityLandmark[] | undefined,
  settlement: SettlementEntity,
): boolean {
  if (!Array.isArray(landmarks)) return false;
  let touched = false;
  for (const lm of landmarks) {
    if (lm.entityId !== settlement.id) continue;
    const dx = settlement.position[0] - lm.position[0];
    const dy = settlement.position[1] - lm.position[1];
    lm.name = settlement.name;
    lm.summary = settlement.summary;
    lm.position = [settlement.position[0], settlement.position[1]];
    if (Math.abs(dx) > 1e-4 || Math.abs(dy) > 1e-4) {
      lm.footprint = translateRingPoints(lm.footprint, dx, dy);
      if (lm.courtyard) {
        lm.courtyard = translateRingPoints(lm.courtyard, dx, dy);
      }
      if (lm.wings) {
        lm.wings = lm.wings.map((wing) => translateRingPoints(wing, dx, dy));
      }
    }
    const extMeta = settlement.extensions?.['wms.landmark'] as
      | { category?: CityLandmarkCategory }
      | undefined;
    if (extMeta?.category) {
      lm.category = extMeta.category;
    }
    touched = true;
  }
  return touched;
}

export function syncCityBlueprintLandmarkWithSettlement(
  doc: MapDocumentV1,
  settlement: SettlementEntity,
  previousName?: string,
): boolean {
  const bp = doc.extensions[CITY_BLUEPRINT_EXTENSION_KEY] as
    | unknown
    | undefined as CityBlueprintSpec | undefined;
  if (!bp || !Array.isArray(bp.landmarks)) return false;
  const matchKey = previousName?.trim().toLowerCase();
  const extMeta = settlement.extensions?.['wms.landmark'] as
    | { category?: CityLandmarkCategory; blueprintLandmarkId?: string }
    | undefined;
  let touched = false;
  for (const lm of bp.landmarks) {
    const matched =
      (extMeta?.blueprintLandmarkId && lm.id === extMeta.blueprintLandmarkId) ||
      lm.id === settlement.id ||
      (matchKey ? lm.name.trim().toLowerCase() === matchKey : false) ||
      lm.name.trim().toLowerCase() === settlement.name.trim().toLowerCase();
    if (!matched) continue;
    if (lm.name !== settlement.name) {
      lm.name = settlement.name;
      touched = true;
    }
    if (lm.summary !== settlement.summary) {
      lm.summary = settlement.summary;
      touched = true;
    }
    if (extMeta?.category && lm.category !== extMeta.category) {
      lm.category = extMeta.category;
      touched = true;
    }
  }
  return touched;
}

export function syncStreetLandmarkWithSettlement(
  doc: MapDocumentV1,
  layerId: string,
  settlement: SettlementEntity,
): boolean {
  let touched = false;
  let previousName: string | undefined;
  const byLayer = doc.extensions[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY] as
    | Record<string, StreetLayoutScene>
    | undefined;
  const primaryLayerId =
    (doc.zLayers ?? []).find((l) => l.kind === 'floor' && l.zIndex === 0)?.id ??
    'floor-1f';
  if (byLayer && byLayer[layerId]) {
    const existing = byLayer[layerId].landmarks?.find((lm) => lm.entityId === settlement.id);
    if (existing) previousName = existing.name;
    if (syncLandmarkArrayWithSettlement(byLayer[layerId].landmarks, settlement)) {
      touched = true;
    }
  }
  const primary = doc.extensions[STREET_LAYOUT_EXTENSION_KEY] as
    | unknown
    | undefined as StreetLayoutScene | undefined;
  if (
    primary &&
    (layerId === 'surface' || layerId === primaryLayerId || !byLayer?.[layerId])
  ) {
    const existing = primary.landmarks?.find((lm) => lm.entityId === settlement.id);
    if (existing && !previousName) previousName = existing.name;
    if (syncLandmarkArrayWithSettlement(primary.landmarks, settlement)) {
      touched = true;
    }
  }
  const mirrorIdx = doc.layers.settlements.findIndex((s) => s.id === settlement.id);
  if (mirrorIdx >= 0) {
    const curMirror = doc.layers.settlements[mirrorIdx];
    if (!previousName) previousName = curMirror.name;
    if (
      curMirror.name !== settlement.name ||
      curMirror.summary !== settlement.summary ||
      curMirror.position[0] !== settlement.position[0] ||
      curMirror.position[1] !== settlement.position[1] ||
      curMirror.kind !== settlement.kind ||
      curMirror.status !== settlement.status ||
      curMirror.locked !== settlement.locked
    ) {
      doc.layers.settlements[mirrorIdx] = deepClone(settlement);
      touched = true;
    }
  }
  if (syncCityBlueprintLandmarkWithSettlement(doc, settlement, previousName)) {
    touched = true;
  }
  return touched;
}

export function removeStreetLandmarkByEntityId(
  doc: MapDocumentV1,
  layerId: string,
  entityId: string,
): boolean {
  let touched = false;
  let removedName: string | undefined;
  const byLayer = doc.extensions[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY] as
    | Record<string, StreetLayoutScene>
    | undefined;
  const primaryLayerId =
    (doc.zLayers ?? []).find((l) => l.kind === 'floor' && l.zIndex === 0)?.id ??
    'floor-1f';
  if (byLayer && byLayer[layerId] && Array.isArray(byLayer[layerId].landmarks)) {
    const found = byLayer[layerId].landmarks!.find((lm) => lm.entityId === entityId);
    if (found) removedName = found.name;
    const before = byLayer[layerId].landmarks!.length;
    byLayer[layerId].landmarks = byLayer[layerId].landmarks!.filter(
      (lm) => lm.entityId !== entityId,
    );
    if (byLayer[layerId].landmarks!.length !== before) touched = true;
  }
  const primary = doc.extensions[STREET_LAYOUT_EXTENSION_KEY] as
    | unknown
    | undefined as StreetLayoutScene | undefined;
  if (
    primary &&
    (layerId === 'surface' || layerId === primaryLayerId || !byLayer?.[layerId]) &&
    Array.isArray(primary.landmarks)
  ) {
    const found = primary.landmarks.find((lm) => lm.entityId === entityId);
    if (found && !removedName) removedName = found.name;
    const before = primary.landmarks.length;
    primary.landmarks = primary.landmarks.filter((lm) => lm.entityId !== entityId);
    if (primary.landmarks.length !== before) touched = true;
  }
  const beforeMirror = doc.layers.settlements.length;
  const foundMirror = doc.layers.settlements.find((s) => s.id === entityId);
  if (foundMirror && !removedName) removedName = foundMirror.name;
  doc.layers.settlements = doc.layers.settlements.filter((s) => s.id !== entityId);
  if (doc.layers.settlements.length !== beforeMirror) touched = true;

  const bp = doc.extensions[CITY_BLUEPRINT_EXTENSION_KEY] as
    | unknown
    | undefined as CityBlueprintSpec | undefined;
  if (bp && Array.isArray(bp.landmarks)) {
    const beforeBp = bp.landmarks.length;
    const nameKey = removedName?.trim().toLowerCase();
    bp.landmarks = bp.landmarks.filter(
      (lm) => lm.id !== entityId && (!nameKey || lm.name.trim().toLowerCase() !== nameKey),
    );
    if (bp.landmarks.length !== beforeBp) touched = true;
  }
  return touched;
}

export function buildRegularPolygonRing(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  sides = 24,
): Vec2[] {
  const ring: Vec2[] = [];
  for (let i = 0; i < sides; i += 1) {
    const angle = (i / sides) * Math.PI * 2;
    ring.push([
      Math.round((cx + Math.cos(angle) * rx) * 100) / 100,
      Math.round((cy + Math.sin(angle) * ry) * 100) / 100,
    ]);
  }
  if (ring.length > 0) {
    ring.push([ring[0][0], ring[0][1]]);
  }
  return ring;
}

export function buildLocalFloorLandmarkBriefing(
  doc: MapDocumentV1,
  scene: RenderScene,
  activeLayer: ZLayer,
  stl: SettlementEntity,
): string {
  const lines: string[] = [];
  const extLandmark = stl.extensions?.['wms.landmark'] as
    | { category?: CityLandmarkCategory; size?: string }
    | undefined;
  const matchedRendered = scene.streetLayout?.landmarks?.find(
    (lm) => lm.entityId === stl.id,
  );
  const category = extLandmark?.category ?? matchedRendered?.category;
  const categoryLabel =
    category && CITY_LANDMARK_CATEGORY_META[category]
      ? CITY_LANDMARK_CATEGORY_META[category].labelZh
      : '城内建筑地标';

  lines.push(
    `【${stl.name}】位于「${doc.meta.title}」的 ${activeLayer.label}，属于「${categoryLabel}」类重要地标。`,
  );

  const summary = stl.summary?.trim() || matchedRendered?.summary?.trim();
  if (summary) {
    lines.push(`场景风貌：${summary}`);
  }

  // Nearby landmarks on the same floor
  const others = (activeLayer.settlements ?? [])
    .filter((s) => s.id !== stl.id)
    .map((s) => ({
      name: s.name,
      dist: Math.hypot(s.position[0] - stl.position[0], s.position[1] - stl.position[1]),
    }))
    .sort((a, b) => a.dist - b.dist)
    .slice(0, 3);
  if (others.length > 0) {
    const unit = doc.coordinateSystem.scale.units;
    const upl = doc.coordinateSystem.scale.unitsPerLogicalUnit;
    const formatted = others
      .map((o) => {
        const real = Math.max(1, Math.round(o.dist * upl));
        return `${o.name}（约 ${real} ${unit}）`;
      })
      .join('、');
    lines.push(`同层邻近地标：${formatted}。`);
  }

  // Named streets on this floor
  const namedStreets = (scene.streetLayout?.streets ?? [])
    .filter((st) => Boolean(st.name?.trim()))
    .map((st) => st.name!.trim());
  const uniqueStreets = Array.from(new Set(namedStreets)).slice(0, 3);
  if (uniqueStreets.length > 0) {
    lines.push(`周边地标街道：${uniqueStreets.join('、')}。`);
  }

  // Nearest vertical access (stairs / elevator / ramp / portal)
  const links = scene.streetLayout?.verticalLinks ?? [];
  if (links.length > 0) {
    const nearest = [...links]
      .map((link) => ({
        link,
        dist: Math.hypot(
          link.position[0] - stl.position[0],
          link.position[1] - stl.position[1],
        ),
      }))
      .sort((a, b) => a.dist - b.dist)
      .slice(0, 2);
    const linkDesc = nearest
      .map(({ link }) => link.label || '垂直阶梯')
      .join('、');
    lines.push(`最近垂直连通设施：${linkDesc}（可直通相邻楼层）。`);
  }

  return lines.join('\n');
}

export async function decodeBlobToCanvasSource(
  blob: Blob,
): Promise<ImageBitmap | HTMLImageElement | null> {
  if (typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(blob);
    } catch {
      // Fallback to HTMLImageElement below
    }
  }
  if (typeof Image === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return null;
  }
  return new Promise<HTMLImageElement | null>((resolve) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(null);
    };
    img.src = url;
  });
}

export async function decodeUrlToCanvasSource(url: string): Promise<HTMLImageElement | null> {
  if (typeof Image === 'undefined') return null;
  return new Promise<HTMLImageElement | null>((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

export function closeCanvasSource(source: CanvasImageSource | null): void {
  if (!source || typeof source !== 'object') return;
  const maybeClose = (source as { close?: () => void }).close;
  if (typeof maybeClose === 'function') {
    try {
      maybeClose.call(source);
    } catch {
      // Ignore already-closed bitmap
    }
  }
}

export function resolveProceduralCityTheme(
  currentTheme: ThemeId,
  eraPreset?: EraPresetId,
): ThemeId {
  if (currentTheme !== 'tracing-overlay') {
    return currentTheme;
  }
  return eraPreset === 'modern' ? 'modern-atlas' : 'parchment-fantasy';
}

export function collectOtherOverworldSettlementNames(
  parentDoc: MapDocumentV1 | null | undefined,
  excludeSettlementId?: string | null,
  excludeCityTitle?: string | null,
): string[] {
  if (!parentDoc) return [];
  const activeKeys = new Set<string>();
  if (excludeCityTitle) {
    const stripped = stripCityMapSuffixes(excludeCityTitle).trim().toLowerCase();
    if (stripped) activeKeys.add(stripped);
    const raw = excludeCityTitle.trim().toLowerCase();
    if (raw) activeKeys.add(raw);
  }
  const names: string[] = [];
  const seen = new Set<string>();
  const push = (id: string, name: string) => {
    if (excludeSettlementId && id === excludeSettlementId) return;
    const clean = name.trim();
    if (!clean) return;
    const lower = clean.toLowerCase();
    if (activeKeys.has(lower) || seen.has(lower)) return;
    seen.add(lower);
    names.push(clean);
  };
  for (const s of parentDoc.layers.settlements) {
    push(s.id, s.name);
  }
  for (const zl of parentDoc.zLayers ?? []) {
    for (const s of zl.settlements ?? []) {
      push(s.id, s.name);
    }
  }
  return names;
}

export function resolveParentSettlementNameForNode(
  manifest: AtlasManifest,
  nodeId: string,
  allNodes: Record<string, MapDocumentV1>,
): string | null {
  const stub = manifest.nodes[nodeId];
  if (!stub?.parentNodeId || stub.parentAnchorRef?.layer !== 'settlements') {
    return null;
  }
  const parentDoc = allNodes[stub.parentNodeId];
  if (!parentDoc) return null;
  const entityId = stub.parentAnchorRef.entityId;
  const surfaceMatch = parentDoc.layers.settlements.find((s) => s.id === entityId);
  if (surfaceMatch?.name) return surfaceMatch.name;
  for (const zl of parentDoc.zLayers ?? []) {
    const zMatch = (zl.settlements ?? []).find((s) => s.id === entityId);
    if (zMatch?.name) return zMatch.name;
  }
  return null;
}

export const ROAD_DENSITY_TOAST_LABELS: Record<RoadDensityTier, string> = {
  sparse: '精简主干',
  standard: '标准路网',
  dense: '繁华密网',
};

export const OPTIONAL_LAYER_DEFAULTS: Record<OptionalLayerId, boolean> = {
  contours: false,
  hypsometric: false,
  reliefStamps: true,
  vegetation: true,
  farmland: true,
};

export function computeSceneFitViewport(
  scene: RenderScene,
  viewportWidth: number,
  viewportHeight: number,
  worldPadding = 24,
): ViewportTransform {
  if (scene.streetLayout) {
    const outerRing =
      scene.streetLayout.walls?.[0]?.outerRing ?? scene.streetLayout.wall?.outerRing;
    let contentBounds: BBox | undefined;
    if (outerRing && outerRing.length >= 3) {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (let i = 0; i < outerRing.length; i += 1) {
        const [x, y] = outerRing[i];
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
      if (Number.isFinite(minX) && maxX > minX && maxY > minY) {
        contentBounds = [minX, minY, maxX, maxY];
      }
    }
    return fitCitySceneToViewport(
      scene.width,
      scene.height,
      viewportWidth,
      viewportHeight,
      contentBounds ? { contentBounds } : undefined,
    );
  }
  return fitSceneToViewport(
    scene.width,
    scene.height,
    viewportWidth,
    viewportHeight,
    worldPadding,
  );
}

export const ERA_TOAST_LABELS: Record<EraPresetId, string> = {
  fantasy: '奇幻古典',
  steam: '蒸汽工业',
  modern: '现代近未来',
  mixed: '自由混搭',
};

export function createInitialStudioBundle(): {
  config: StudioRuntimeConfig;
  document: MapDocumentV1;
  scene: RenderScene;
  atlasManifest: AtlasManifest;
} {
  const launch = parseUrlLaunchOptions(
    typeof window !== 'undefined' ? window.location.search : '',
  );
  const initialSeed = launch.seed ?? DEFAULT_STUDIO_SEED;
  const initialTheme: ThemeId = launch.theme ?? DEFAULT_THEME_ID;

  let doc = generateDocument(initialSeed, undefined, {
    themeId: initialTheme,
  });

  if (launch.layers || launch.hideLayers) {
    doc = {
      ...doc,
      view: {
        ...doc.view,
        layerVisibility: applyUrlLayerVisibility(doc.view.layerVisibility, launch),
      },
    };
  }

  let scene = buildRenderScene(doc);
  if (launch.snapshot) {
    const hasSnap =
      launch.snapshot === 'base' ||
      doc.timeline.snapshots.some((s) => s.id === launch.snapshot);
    if (hasSnap) {
      const switched = switchSnapshot(doc, launch.snapshot);
      doc = switched.document;
      scene = switched.scene;
    }
  }

  const atlasManifest = createAtlasManifest(doc);

  const config: StudioRuntimeConfig = {
    mode: launch.mode,
    controls: launch.controls,
    parentOrigin: launch.parentOrigin,
    locale: launch.locale,
    initialFocus: launch.focus,
    initialSnapshot: launch.snapshot,
    explicitSeedProvided: Boolean(launch.seed),
  };

  return { config, document: doc, scene, atlasManifest };
}

