/**
 * World Map Studio — Pure Studio Helpers, Z-Layer / Landmark Sync & Initial Bundle
 *
 * Extracted cleanly from `useMapStudio.ts` with zero behavioral change.
 */

import {
  queryWorldbookForCity,
  stripCityMapSuffixes,
  type WorldbookCityQueryResult,
} from '../../adapters';
import {
  CITY_BLUEPRINT_EXTENSION_KEY,
  CITY_LANDMARK_CATEGORY_META,
  STREET_LAYOUT_EXTENSION_KEY,
  STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY,
  buildRenderScene,
  createAtlasManifest,
  deepClone,
  generateDocument,
  normalizeCityBlueprintSpec,
  parseCityBlueprintPrompt,
  switchSnapshot,
} from '../../engine';
import {
  applyUrlLayerVisibility,
  parseUrlLaunchOptions,
} from '../../integration';
import {
  fitCitySceneToViewport,
  fitSceneToViewport,
} from '../../renderer';
import {
  CUSTOM_GEOGRAPHY_EXTENSION_KEY,
  MAX_META_DESCRIPTION_LENGTH,
  createDefaultBuildingZLayers,
  createDefaultWorldZLayers,
  type AtlasManifest,
  type BBox,
  type BackdropImageConfig,
  type BoundaryAnchor,
  type CityBlueprintSpec,
  type CityLandmarkCategory,
  type CityLandmarkSpec,
  type CityNamedStreetSpec,
  type CityStackMode,
  type CityTierSpec,
  type CustomGeographyExtension,
  type EraPresetId,
  type MapDocumentV1,
  type MapLayers,
  type MapScaleConfig,
  type OptionalLayerId,
  type ProvinceEntity,
  type RenderScene,
  type RenderedCityLandmark,
  type RoadDensityTier,
  type RouteEntity,
  type SettlementEntity,
  type SettlementKind,
  type SingleWorldMutation,
  type StreetLayoutScene,
  type ThemeId,
  type TransientOverlayPin,
  type Vec2,
  type ViewportTransform,
  type WorldMutation,
  type ZLayer,
} from '../../schema';
import { DEFAULT_THEME_ID } from '../../themes';
import type { EntitySelection, StudioRuntimeConfig } from '../types';

export { queryWorldbookForCity };

export const DEFAULT_STUDIO_SEED = 'emerald-crown-108';
export const TOUCH_BRUSH_HINT_KEY = 'wms_touch_brush_hint_dismissed_v1';
export const TIMELINE_PLAYBACK_INTERVAL_MS = 1800;

export const MAX_PERSISTED_META_DESCRIPTION_LENGTH = MAX_META_DESCRIPTION_LENGTH;
export const MAX_PERSISTED_TITLE_LENGTH = 200;
export const MAX_PERSISTED_LABEL_LENGTH = 200;
export const MAX_PERSISTED_ZLAYER_LABEL_LENGTH = 120;

const VALID_HEX_COLOR_REGEX = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

/**
 * Truncates any text to `maxLength` characters cleanly (handling non-strings safely).
 */
export function sanitizeBoundedText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  if (maxLength <= 0) return '';
  return value.length <= maxLength ? value : value.slice(0, maxLength);
}

/**
 * Produces a non-empty, trimmed, single-line bounded label for titles, entity names,
 * region names, and boundary anchors so worldbook-derived or user-edited fields never fail
 * Zod `min(1)` / `max(...)` constraints.
 */
export function sanitizeNonEmptyLabel(
  value: unknown,
  fallback: string,
  maxLength = MAX_PERSISTED_LABEL_LENGTH,
): string {
  const raw = typeof value === 'string' ? value.replace(/[\r\n\t]+/g, ' ').trim() : '';
  const safeFallback =
    typeof fallback === 'string' && fallback.trim().length > 0 ? fallback.trim() : '未命名';
  const chosen = raw.length > 0 ? raw : safeFallback;
  return chosen.length <= maxLength ? chosen : chosen.slice(0, maxLength).trim() || safeFallback.slice(0, maxLength);
}

export function sanitizeBoundaryAnchor(
  anchor: BoundaryAnchor,
  index = 0,
): BoundaryAnchor {
  const safeId = sanitizeNonEmptyLabel(anchor.id, `anchor_${index + 1}`, 128);
  const safeLabel = sanitizeNonEmptyLabel(anchor.label, `外部通道 ${index + 1}`, MAX_PERSISTED_LABEL_LENGTH);
  const next: BoundaryAnchor = {
    ...anchor,
    id: safeId,
    label: safeLabel,
    edgeOffset: Number.isFinite(anchor.edgeOffset)
      ? Math.max(0, Math.min(1, anchor.edgeOffset))
      : 0.5,
    angleRad: Number.isFinite(anchor.angleRad) ? anchor.angleRad : 0,
  };
  if (anchor.targetName !== undefined) {
    next.targetName = sanitizeBoundedText(anchor.targetName, MAX_PERSISTED_LABEL_LENGTH);
  }
  if (anchor.parentRouteId !== undefined && !anchor.parentRouteId.trim()) {
    delete next.parentRouteId;
  }
  if (anchor.parentEntityId !== undefined && !anchor.parentEntityId.trim()) {
    delete next.parentEntityId;
  }
  return next;
}

function sanitizeBackdropConfigForPersistence(
  backdrop: BackdropImageConfig | null | undefined,
): BackdropImageConfig | null | undefined {
  if (!backdrop) return backdrop;
  const next: BackdropImageConfig = {
    ...backdrop,
    assetId: sanitizeNonEmptyLabel(backdrop.assetId, 'ast_backdrop', 128),
    hash: sanitizeNonEmptyLabel(backdrop.hash, 'hash_unknown', 128),
    mimeType: sanitizeNonEmptyLabel(backdrop.mimeType, 'image/png', 128),
    width: Number.isFinite(backdrop.width) && backdrop.width >= 1 ? Math.round(backdrop.width) : 1,
    height: Number.isFinite(backdrop.height) && backdrop.height >= 1 ? Math.round(backdrop.height) : 1,
    byteSize:
      Number.isFinite(backdrop.byteSize) && backdrop.byteSize >= 0
        ? Math.round(backdrop.byteSize)
        : 0,
    opacity: Number.isFinite(backdrop.opacity)
      ? Math.max(0, Math.min(1, backdrop.opacity))
      : 1,
    brightness: Number.isFinite(backdrop.brightness)
      ? Math.max(0, Math.min(3, backdrop.brightness))
      : 1,
  };
  if (next.previewUrl !== undefined && !next.previewUrl.trim()) {
    delete next.previewUrl;
  }
  if (
    next.calibratedUnitsPerLogicalUnit !== undefined &&
    (!Number.isFinite(next.calibratedUnitsPerLogicalUnit) ||
      next.calibratedUnitsPerLogicalUnit <= 0)
  ) {
    delete next.calibratedUnitsPerLogicalUnit;
  }
  return next;
}

function sanitizeSettlementListForPersistence(
  settlements: SettlementEntity[] | undefined,
): SettlementEntity[] {
  if (!Array.isArray(settlements)) return [];
  return settlements.map((s, idx) => {
    const next: SettlementEntity = {
      ...s,
      id: sanitizeNonEmptyLabel(s.id, `stl_${idx + 1}`, 128),
      name: sanitizeNonEmptyLabel(s.name, `聚落 ${idx + 1}`, MAX_PERSISTED_LABEL_LENGTH),
      importance: Number.isFinite(s.importance)
        ? Math.max(1, Math.min(5, s.importance))
        : 2,
    };
    if (next.population !== undefined) {
      next.population =
        Number.isFinite(next.population) && next.population >= 0
          ? Math.round(next.population)
          : 0;
    }
    return next;
  });
}

function sanitizeRouteListForPersistence(routes: RouteEntity[] | undefined): RouteEntity[] {
  if (!Array.isArray(routes)) return [];
  const sanitized: RouteEntity[] = [];
  for (let i = 0; i < routes.length; i += 1) {
    const r = routes[i];
    if (!r) continue;
    let waypoints = Array.isArray(r.waypoints) ? r.waypoints : [];
    if (waypoints.length === 1) {
      waypoints = [waypoints[0], [waypoints[0][0], waypoints[0][1]]];
    }
    if (waypoints.length < 2) {
      continue;
    }
    const next: RouteEntity = {
      ...r,
      id: sanitizeNonEmptyLabel(r.id, `rte_${i + 1}`, 128),
      name: sanitizeNonEmptyLabel(r.name, `路线 ${i + 1}`, MAX_PERSISTED_LABEL_LENGTH),
      waypoints,
    };
    if (next.progress !== undefined) {
      next.progress = Number.isFinite(next.progress)
        ? Math.max(0, Math.min(1, next.progress))
        : 0;
    }
    sanitized.push(next);
  }
  return sanitized;
}

function sanitizeLayersForPersistence(layers: MapLayers): MapLayers {
  const safeRegions = (Array.isArray(layers.regions) ? layers.regions : []).map((reg, idx) => ({
    ...reg,
    id: sanitizeNonEmptyLabel(reg.id, `reg_${idx + 1}`, 128),
    name: sanitizeNonEmptyLabel(reg.name, `区域 ${idx + 1}`, MAX_PERSISTED_LABEL_LENGTH),
  }));

  const safeRealms = (Array.isArray(layers.realms) ? layers.realms : []).map((rlm, idx) => {
    const next = {
      ...rlm,
      id: sanitizeNonEmptyLabel(rlm.id, `rlm_${idx + 1}`, 128),
      name: sanitizeNonEmptyLabel(rlm.name, `势力 ${idx + 1}`, MAX_PERSISTED_LABEL_LENGTH),
      color: VALID_HEX_COLOR_REGEX.test(rlm.color ?? '') ? rlm.color : '#4f6d7a',
    };
    if (next.borderColor !== undefined && !VALID_HEX_COLOR_REGEX.test(next.borderColor)) {
      delete next.borderColor;
    }
    return next;
  });

  const safeProvinces = Array.isArray(layers.provinces)
    ? layers.provinces.map((prov, idx) => {
        const next = {
          ...prov,
          id: sanitizeNonEmptyLabel(prov.id, `prov_${idx + 1}`, 128),
          name: sanitizeNonEmptyLabel(prov.name, `行省 ${idx + 1}`, MAX_PERSISTED_LABEL_LENGTH),
        };
        if (next.color !== undefined && !VALID_HEX_COLOR_REGEX.test(next.color)) {
          delete next.color;
        }
        return next;
      })
    : undefined;

  const safeAnnotations = (Array.isArray(layers.annotations) ? layers.annotations : []).map(
    (ann, idx) => {
      const next = {
        ...ann,
        id: sanitizeNonEmptyLabel(ann.id, `ann_${idx + 1}`, 128),
        text: typeof ann.text === 'string' ? ann.text : '',
      };
      if (next.targetRef && !next.targetRef.entityId?.trim()) {
        next.targetRef = null;
      }
      if (next.style) {
        const style = { ...next.style };
        if (style.icon !== undefined) style.icon = sanitizeBoundedText(style.icon, 64);
        if (style.badge !== undefined) style.badge = sanitizeBoundedText(style.badge, 64);
        if (style.fontSize !== undefined) {
          style.fontSize =
            Number.isFinite(style.fontSize) && style.fontSize > 0
              ? Math.min(128, style.fontSize)
              : 14;
        }
        next.style = style;
      }
      return next;
    },
  );

  return {
    regions: safeRegions,
    realms: safeRealms,
    ...(safeProvinces !== undefined ? { provinces: safeProvinces } : {}),
    settlements: sanitizeSettlementListForPersistence(layers.settlements),
    routes: sanitizeRouteListForPersistence(layers.routes),
    annotations: safeAnnotations,
  };
}

function sanitizeSingleMutationForPersistence(mut: SingleWorldMutation): SingleWorldMutation {
  switch (mut.type) {
    case 'meta:update': {
      const nextPatch = { ...mut.patch };
      if (nextPatch.title !== undefined) {
        nextPatch.title = sanitizeNonEmptyLabel(
          nextPatch.title,
          '未命名地图',
          MAX_PERSISTED_TITLE_LENGTH,
        );
      }
      if (nextPatch.description !== undefined) {
        nextPatch.description = sanitizeBoundedText(
          nextPatch.description,
          MAX_PERSISTED_META_DESCRIPTION_LENGTH,
        );
      }
      if (nextPatch.author !== undefined) {
        nextPatch.author = sanitizeBoundedText(nextPatch.author, 200);
      }
      if (nextPatch.license !== undefined) {
        nextPatch.license = sanitizeBoundedText(nextPatch.license, 128);
      }
      if (Array.isArray(nextPatch.tags)) {
        nextPatch.tags = nextPatch.tags
          .filter((t): t is string => typeof t === 'string')
          .slice(0, 64)
          .map((t) => sanitizeBoundedText(t, 64));
      }
      return { ...mut, patch: nextPatch };
    }
    case 'settlement:create':
      return {
        ...mut,
        settlement: {
          ...mut.settlement,
          name: sanitizeNonEmptyLabel(mut.settlement.name, '未命名聚落', MAX_PERSISTED_LABEL_LENGTH),
        },
      };
    case 'realm:create':
      return {
        ...mut,
        realm: {
          ...mut.realm,
          name: sanitizeNonEmptyLabel(mut.realm.name, '未命名势力', MAX_PERSISTED_LABEL_LENGTH),
          color: VALID_HEX_COLOR_REGEX.test(mut.realm.color ?? '') ? mut.realm.color : '#4f6d7a',
        },
      };
    case 'route:create':
      return {
        ...mut,
        route: {
          ...mut.route,
          name: sanitizeNonEmptyLabel(mut.route.name, '未命名路线', MAX_PERSISTED_LABEL_LENGTH),
        },
      };
    case 'province:create':
      return {
        ...mut,
        province: {
          ...mut.province,
          name: sanitizeNonEmptyLabel(mut.province.name, '未命名行省', MAX_PERSISTED_LABEL_LENGTH),
        },
      };
    case 'region:upsert':
      return {
        ...mut,
        region: {
          ...mut.region,
          name: sanitizeNonEmptyLabel(mut.region.name, '未命名区域', MAX_PERSISTED_LABEL_LENGTH),
        },
      };
    case 'geography:add_river':
      return {
        ...mut,
        river: {
          ...mut.river,
          ...(mut.river.name !== undefined
            ? { name: sanitizeBoundedText(mut.river.name, MAX_PERSISTED_LABEL_LENGTH) }
            : {}),
        },
      };
    case 'geography:add_lake':
      return {
        ...mut,
        lake: {
          ...mut.lake,
          ...(mut.lake.name !== undefined
            ? { name: sanitizeBoundedText(mut.lake.name, MAX_PERSISTED_LABEL_LENGTH) }
            : {}),
        },
      };
    default:
      return mut;
  }
}

function sanitizeEventMutationForPersistence(mutation: WorldMutation): WorldMutation {
  if (mutation.type === 'world:batch') {
    const rawList = Array.isArray(mutation.mutations) ? mutation.mutations : [];
    if (rawList.length === 0) {
      return { type: 'meta:update', patch: {} };
    }
    return {
      ...mutation,
      mutations: rawList.slice(0, 200).map(sanitizeSingleMutationForPersistence),
    };
  }
  return sanitizeSingleMutationForPersistence(mutation);
}

/**
 * Defensively clones and sanitizes non-fatal schema-sensitive fields on a `MapDocumentV1`
 * (truncates overlong `meta.description` / `meta.title` / entity names / boundary anchor labels,
 * fills empty required names with safe defaults, and repairs empty/overlong `world:batch` logs)
 * so valid user edits and 300+ entry worldbook rebuilds are never dropped during autosave.
 */
export function sanitizeDocumentForPersistence(doc: MapDocumentV1): MapDocumentV1 {
  const copy = deepClone(doc);
  const nowIso = new Date().toISOString();

  copy.meta = {
    ...copy.meta,
    id: sanitizeNonEmptyLabel(copy.meta?.id, 'map_recovered', 128),
    title: sanitizeNonEmptyLabel(copy.meta?.title, '未命名地图', MAX_PERSISTED_TITLE_LENGTH),
    description: sanitizeBoundedText(
      copy.meta?.description,
      MAX_PERSISTED_META_DESCRIPTION_LENGTH,
    ),
    author: sanitizeBoundedText(copy.meta?.author, 200),
    tags: Array.isArray(copy.meta?.tags)
      ? copy.meta.tags
          .filter((t): t is string => typeof t === 'string')
          .slice(0, 64)
          .map((t) => sanitizeBoundedText(t, 64))
      : [],
    license: sanitizeBoundedText(copy.meta?.license ?? 'CC-BY-4.0', 128) || 'CC-BY-4.0',
    createdAt: sanitizeNonEmptyLabel(copy.meta?.createdAt, nowIso, 64),
    updatedAt: sanitizeNonEmptyLabel(copy.meta?.updatedAt, nowIso, 64),
    appVersion: sanitizeNonEmptyLabel(copy.meta?.appVersion, '0.1.0', 64),
  };

  if (copy.generator) {
    copy.generator = {
      ...copy.generator,
      engineVersion: sanitizeNonEmptyLabel(copy.generator.engineVersion, '1.0.0', 64),
      seed: sanitizeNonEmptyLabel(copy.generator.seed, DEFAULT_STUDIO_SEED, 256),
      params: {
        ...copy.generator.params,
        cellCount: Number.isFinite(copy.generator.params?.cellCount)
          ? Math.max(16, Math.min(50_000, Math.round(copy.generator.params.cellCount)))
          : 4500,
        seaLevel: Number.isFinite(copy.generator.params?.seaLevel)
          ? Math.max(0, Math.min(1, copy.generator.params.seaLevel))
          : 0.45,
        roughness: Number.isFinite(copy.generator.params?.roughness)
          ? Math.max(0, Math.min(1, copy.generator.params.roughness))
          : 0.5,
        moisture: Number.isFinite(copy.generator.params?.moisture)
          ? Math.max(0, Math.min(1, copy.generator.params.moisture))
          : 0.55,
        realmCount: Number.isFinite(copy.generator.params?.realmCount)
          ? Math.max(0, Math.min(32, Math.round(copy.generator.params.realmCount)))
          : 0,
        settlementDensity: Number.isFinite(copy.generator.params?.settlementDensity)
          ? Math.max(0, Math.min(1, copy.generator.params.settlementDensity))
          : 0.5,
      },
    };
  }

  if (copy.view) {
    const rawZoom = copy.view.viewport?.zoom;
    const safeZoom =
      Number.isFinite(rawZoom) && rawZoom > 0 ? Math.min(64, Math.max(0.01, rawZoom)) : 1;
    copy.view = {
      ...copy.view,
      viewport: {
        center: copy.view.viewport?.center ?? [
          (copy.coordinateSystem?.width ?? 1600) * 0.5,
          (copy.coordinateSystem?.height ?? 1000) * 0.5,
        ],
        zoom: safeZoom,
      },
      backdrop: sanitizeBackdropConfigForPersistence(copy.view.backdrop),
    };
    if (copy.view.activeZLayerId !== undefined && !copy.view.activeZLayerId.trim()) {
      delete copy.view.activeZLayerId;
    }
    if (copy.view.onionSkin) {
      copy.view.onionSkin = {
        ...copy.view.onionSkin,
        opacity: Number.isFinite(copy.view.onionSkin.opacity)
          ? Math.max(0, Math.min(1, copy.view.onionSkin.opacity))
          : 0.25,
      };
      if (
        copy.view.onionSkin.targetZLayerId !== undefined &&
        !copy.view.onionSkin.targetZLayerId.trim()
      ) {
        delete copy.view.onionSkin.targetZLayerId;
      }
    }
  }

  copy.layers = sanitizeLayersForPersistence(copy.layers);

  if (copy.assets && typeof copy.assets === 'object') {
    for (const [assetKey, asset] of Object.entries(copy.assets)) {
      if (!asset || typeof asset !== 'object') continue;
      if (!asset.id?.trim()) {
        asset.id = sanitizeNonEmptyLabel(assetKey, 'ast_recovered', 128);
      }
      if (!asset.mimeType?.trim()) {
        asset.mimeType = 'application/octet-stream';
      }
      if (asset.dataUrl !== undefined && !asset.dataUrl.trim()) {
        delete asset.dataUrl;
      }
    }
  }

  if (Array.isArray(copy.zLayers)) {
    copy.zLayers = copy.zLayers.map((layer, idx) => {
      const next: ZLayer = {
        ...layer,
        id: sanitizeNonEmptyLabel(layer.id, `zlayer_${idx + 1}`, 128),
        label: sanitizeNonEmptyLabel(
          layer.label,
          layer.id || `图层 ${idx + 1}`,
          MAX_PERSISTED_ZLAYER_LABEL_LENGTH,
        ),
      };
      if (next.settlements) {
        next.settlements = sanitizeSettlementListForPersistence(next.settlements);
      }
      if (next.routes) {
        next.routes = sanitizeRouteListForPersistence(next.routes);
      }
      if (next.annotations) {
        next.annotations = next.annotations.map((ann, annIdx) => ({
          ...ann,
          id: sanitizeNonEmptyLabel(ann.id, `zann_${annIdx + 1}`, 128),
          text: typeof ann.text === 'string' ? ann.text : '',
        }));
      }
      if (next.backdrop) {
        next.backdrop =
          sanitizeBackdropConfigForPersistence(next.backdrop) ?? undefined;
      }
      return next;
    });
  }

  if (Array.isArray(copy.verticalPortals)) {
    copy.verticalPortals = copy.verticalPortals.map((portal, idx) => ({
      ...portal,
      id: sanitizeNonEmptyLabel(portal.id, `portal_${idx + 1}`, 128),
      label: sanitizeNonEmptyLabel(
        portal.label,
        `通道 ${idx + 1}`,
        MAX_PERSISTED_ZLAYER_LABEL_LENGTH,
      ),
      fromZLayerId: sanitizeNonEmptyLabel(portal.fromZLayerId, 'surface', 128),
      toZLayerId: sanitizeNonEmptyLabel(portal.toZLayerId, 'surface', 128),
    }));
  }

  if (copy.extensions && typeof copy.extensions === 'object') {
    const atlasExt = copy.extensions['wms.atlas'] as
      | { boundaryAnchors?: BoundaryAnchor[] }
      | undefined;
    if (atlasExt && Array.isArray(atlasExt.boundaryAnchors)) {
      atlasExt.boundaryAnchors = atlasExt.boundaryAnchors.map((a, idx) =>
        sanitizeBoundaryAnchor(a, idx),
      );
    }
    const geoExt = copy.extensions[CUSTOM_GEOGRAPHY_EXTENSION_KEY] as
      | CustomGeographyExtension
      | undefined;
    if (geoExt && typeof geoExt === 'object') {
      if (Array.isArray(geoExt.rivers)) {
        geoExt.rivers = geoExt.rivers.map((r, idx) => ({
          ...r,
          id: sanitizeNonEmptyLabel(r.id, `river_${idx + 1}`, 128),
          ...(r.name !== undefined
            ? { name: sanitizeBoundedText(r.name, MAX_PERSISTED_LABEL_LENGTH) }
            : {}),
        }));
      }
      if (Array.isArray(geoExt.lakes)) {
        geoExt.lakes = geoExt.lakes.map((l, idx) => ({
          ...l,
          id: sanitizeNonEmptyLabel(l.id, `lake_${idx + 1}`, 128),
          ...(l.name !== undefined
            ? { name: sanitizeBoundedText(l.name, MAX_PERSISTED_LABEL_LENGTH) }
            : {}),
        }));
      }
    }
  }

  if (copy.timeline) {
    const sanitizeSnap = (
      snap: MapDocumentV1['timeline']['base'],
      fallbackId: string,
      fallbackLabel: string,
    ): MapDocumentV1['timeline']['base'] => ({
      ...snap,
      id: sanitizeNonEmptyLabel(snap.id, fallbackId, 128),
      label: sanitizeNonEmptyLabel(snap.label, fallbackLabel, MAX_PERSISTED_LABEL_LENGTH),
      createdAt: sanitizeNonEmptyLabel(snap.createdAt, nowIso, 64),
      state: {
        ...snap.state,
        layers: sanitizeLayersForPersistence(snap.state.layers),
      },
    });

    copy.timeline = {
      ...copy.timeline,
      base: sanitizeSnap(copy.timeline.base, 'base', '初版世界'),
      snapshots: Array.isArray(copy.timeline.snapshots)
        ? copy.timeline.snapshots.map((s, idx) =>
            sanitizeSnap(s, `snap_${idx + 1}`, `第 ${idx + 1} 章`),
          )
        : [],
      activeSnapshotId: sanitizeNonEmptyLabel(copy.timeline.activeSnapshotId, 'base', 128),
      eventLog: Array.isArray(copy.timeline.eventLog)
        ? copy.timeline.eventLog.map((entry, idx) => ({
            ...entry,
            id: sanitizeNonEmptyLabel(entry.id, `evt_${idx + 1}`, 128),
            timestamp: sanitizeNonEmptyLabel(entry.timestamp, nowIso, 64),
            summary: typeof entry.summary === 'string' ? entry.summary : '',
            mutation: sanitizeEventMutationForPersistence(entry.mutation),
          }))
        : [],
    };
  }

  return copy;
}

/**
 * Defensively clones and sanitizes an `AtlasManifest` before persistence so overlong
 * titles, seeds, or boundary anchor labels never fail `validateAtlasManifest`.
 */
export function sanitizeAtlasManifestForPersistence(
  manifest: AtlasManifest,
): AtlasManifest {
  const copy = deepClone(manifest);
  const nowIso = new Date().toISOString();
  copy.title = sanitizeNonEmptyLabel(copy.title, '未命名图谱', MAX_PERSISTED_TITLE_LENGTH);
  copy.createdAt = sanitizeNonEmptyLabel(copy.createdAt, nowIso, 64);
  copy.updatedAt = sanitizeNonEmptyLabel(copy.updatedAt, nowIso, 64);
  if (copy.nodes && typeof copy.nodes === 'object') {
    for (const [nodeId, stub] of Object.entries(copy.nodes)) {
      if (!stub) continue;
      stub.nodeId = sanitizeNonEmptyLabel(stub.nodeId, nodeId, 128);
      stub.worldKey = sanitizeNonEmptyLabel(stub.worldKey, 'main', 128);
      stub.title = sanitizeNonEmptyLabel(stub.title, '未命名地图', MAX_PERSISTED_TITLE_LENGTH);
      stub.seed = sanitizeNonEmptyLabel(stub.seed, DEFAULT_STUDIO_SEED, 256);
      stub.generatorId = sanitizeNonEmptyLabel(stub.generatorId, 'procedural-world', 128);
      if (Array.isArray(stub.boundaryAnchors)) {
        stub.boundaryAnchors = stub.boundaryAnchors.map((a, idx) =>
          sanitizeBoundaryAnchor(a, idx),
        );
      }
    }
  }
  return copy;
}

function collectDocHashesIntoSet(
  doc: MapDocumentV1 | null | undefined,
  target: Set<string>,
): void {
  if (!doc || typeof doc !== 'object') return;
  if (doc.assets && typeof doc.assets === 'object') {
    for (const record of Object.values(doc.assets)) {
      if (!record) continue;
      if (record.hash) target.add(record.hash);
      if (record.tilePyramid?.overviewHash) {
        target.add(record.tilePyramid.overviewHash);
      }
      if (Array.isArray(record.tilePyramid?.levels)) {
        for (const lvl of record.tilePyramid.levels) {
          if (!lvl?.tiles) continue;
          for (const tileHash of Object.values(lvl.tiles)) {
            if (tileHash) target.add(tileHash);
          }
        }
      }
    }
  }
  const backdrops = [
    doc.view?.backdrop ?? null,
    ...(Array.isArray(doc.zLayers) ? doc.zLayers.map((z) => z.backdrop ?? null) : []),
  ];
  for (const bp of backdrops) {
    if (!bp) continue;
    if (bp.hash) target.add(bp.hash);
    if (bp.tilePyramid?.overviewHash) {
      target.add(bp.tilePyramid.overviewHash);
    }
    if (Array.isArray(bp.tilePyramid?.levels)) {
      for (const lvl of bp.tilePyramid.levels) {
        if (!lvl?.tiles) continue;
        for (const tileHash of Object.values(lvl.tiles)) {
          if (tileHash) target.add(tileHash);
        }
      }
    }
  }
}

/**
 * Collects every binary blob hash referenced by current in-memory studio state
 * (`nodesById`, active `doc`, `liveBackdropHash`, plus optional `extraHashes`) so
 * background orphan-blob GC NEVER deletes unsaved or newly swapped backdrop assets.
 */
export function collectInMemoryProtectedBlobHashes(
  nodesById?: Record<string, MapDocumentV1> | null,
  activeDoc?: MapDocumentV1 | null,
  liveBackdropHash?: string | null,
  extraHashes?: Iterable<string>,
): Set<string> {
  const protectedSet = new Set<string>();
  if (nodesById && typeof nodesById === 'object') {
    for (const nodeDoc of Object.values(nodesById)) {
      collectDocHashesIntoSet(nodeDoc, protectedSet);
    }
  }
  collectDocHashesIntoSet(activeDoc, protectedSet);
  if (liveBackdropHash && liveBackdropHash.trim().length > 0) {
    protectedSet.add(liveBackdropHash);
  }
  if (extraHashes) {
    for (const h of extraHashes) {
      if (h && h.trim().length > 0) {
        protectedSet.add(h);
      }
    }
  }
  return protectedSet;
}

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

/** Reading the same book twice must not silently reroll the streets. */
export function resolveCityRebuildSeed(previous:string, options:{seed?:string;isReroll:boolean}):string {
  return options.seed?.trim() || (options.isReroll ? generateRandomSeed() : previous);
}

export function generateRandomSeed(): string {
  const adj = SEED_ADJECTIVES[Math.floor(Math.random() * SEED_ADJECTIVES.length)];
  const noun = SEED_NOUNS[Math.floor(Math.random() * SEED_NOUNS.length)];
  const num = Math.floor(100 + Math.random() * 900);
  return `${adj}-${noun}-${num}`;
}

export function hasDocumentManualEdits(
  doc: MapDocumentV1,
  atlasManifest?: AtlasManifest | null,
  nodesById?: Record<string, MapDocumentV1> | null,
): boolean {
  if(doc.extensions['wms.cityPlans'])return true;
  if (atlasManifest && atlasManifest.nodes) {
    const manifestNodes = Object.values(atlasManifest.nodes);
    if (manifestNodes.length > 1) return true;
    if (
      manifestNodes.some(
        (n) =>
          n.nodeId !== atlasManifest.rootNodeId &&
          n.status === 'materialized',
      )
    ) {
      return true;
    }
  }
  if (nodesById && Object.keys(nodesById).length > 1) {
    return true;
  }
  const baseCells = doc.timeline?.base?.state?.overrides?.cells ?? {};
  const curCellKeys = Object.keys(doc.overrides.cells);
  const baseCellKeys = Object.keys(baseCells);
  if (
    curCellKeys.length !== baseCellKeys.length ||
    curCellKeys.some(
      (k) => JSON.stringify(doc.overrides.cells[k]) !== JSON.stringify(baseCells[k]),
    )
  ) {
    return true;
  }
  const baseRealmCells = doc.timeline?.base?.state?.overrides?.realmCells ?? {};
  const curRealmKeys = Object.keys(doc.overrides.realmCells);
  const baseRealmKeys = Object.keys(baseRealmCells);
  if (
    curRealmKeys.length !== baseRealmKeys.length ||
    curRealmKeys.some((k) => doc.overrides.realmCells[k] !== baseRealmCells[k])
  ) {
    return true;
  }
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
  const v =
    Number.isFinite(scale.unitsPerLogicalUnit) && scale.unitsPerLogicalUnit > 0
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
  return activeLayer.id === 'surface'
    ? (doc.view.backdrop ?? null)
    : (activeLayer.backdrop ?? null);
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
    const above = candidates
      .filter((l) => l.zIndex > activeLayer.zIndex)
      .sort((a, b) => a.zIndex - b.zIndex);
    if (above.length > 0) return above[0].id;
  } else if (activeLayer.zIndex > 0) {
    const below = candidates
      .filter((l) => l.zIndex < activeLayer.zIndex)
      .sort((a, b) => b.zIndex - a.zIndex);
    if (below.length > 0) return below[0].id;
  } else {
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

export function syncStreetLandmarkWithSettlement(
  doc: MapDocumentV1,
  layerId: string,
  settlement: SettlementEntity,
): boolean {
  let touched = false;
  let matchedBlueprintLmId: string | null = null;
  let previousLandmarkName: string | null = null;

  const byLayer = doc.extensions[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY] as
    | Record<string, StreetLayoutScene>
    | undefined;
  if (byLayer && byLayer[layerId]) {
    const existingLm = (byLayer[layerId].landmarks ?? []).find(
      (lm) => lm.entityId === settlement.id,
    );
    if (existingLm) {
      matchedBlueprintLmId = existingLm.id;
      previousLandmarkName = existingLm.name;
    }
    if (syncLandmarkArrayWithSettlement(byLayer[layerId].landmarks, settlement)) {
      touched = true;
    }
  }
  const primary = doc.extensions[STREET_LAYOUT_EXTENSION_KEY] as
    | unknown
    | undefined as StreetLayoutScene | undefined;
  if (primary) {
    if (!matchedBlueprintLmId) {
      const existingLm = (primary.landmarks ?? []).find(
        (lm) => lm.entityId === settlement.id,
      );
      if (existingLm) {
        matchedBlueprintLmId = existingLm.id;
        previousLandmarkName = existingLm.name;
      }
    }
    if (syncLandmarkArrayWithSettlement(primary.landmarks, settlement)) {
      touched = true;
    }
  }
  const mirrorIdx = doc.layers.settlements.findIndex((s) => s.id === settlement.id);
  if (mirrorIdx >= 0) {
    if (!previousLandmarkName) {
      previousLandmarkName = doc.layers.settlements[mirrorIdx].name;
    }
    doc.layers.settlements[mirrorIdx] = deepClone(settlement);
    touched = true;
  }

  // Keep persisted wms.cityBlueprint in sync as single source of truth so reshaping preserves user edits
  const savedBp = doc.extensions[CITY_BLUEPRINT_EXTENSION_KEY] as
    | unknown
    | undefined as CityBlueprintSpec | undefined;
  if (savedBp && Array.isArray(savedBp.landmarks)) {
    const extMeta = settlement.extensions?.['wms.landmark'] as
      | { category?: CityLandmarkCategory; blueprintLandmarkId?: string }
      | undefined;
    const targetBpId = extMeta?.blueprintLandmarkId ?? matchedBlueprintLmId;
    let bpLm = savedBp.landmarks.find(
      (lm) =>
        lm.id === settlement.id ||
        (targetBpId !== null && lm.id === targetBpId),
    );
    if (!bpLm && previousLandmarkName) {
      bpLm = savedBp.landmarks.find(
        (lm) =>
          lm.name === previousLandmarkName &&
          (!lm.tierId || lm.tierId === layerId || layerId === 'surface'),
      );
    }
    if (bpLm) {
      bpLm.name = settlement.name;
      bpLm.summary = settlement.summary;
      if (extMeta?.category) {
        bpLm.category = extMeta.category;
      }
      touched = true;
    }
  }

  return touched;
}

export function removeStreetLandmarkByEntityId(
  doc: MapDocumentV1,
  layerId: string,
  entityId: string,
): boolean {
  let touched = false;
  let removedLmId: string | null = null;
  let removedLmName: string | null = null;

  const byLayer = doc.extensions[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY] as
    | Record<string, StreetLayoutScene>
    | undefined;
  if (byLayer && byLayer[layerId] && Array.isArray(byLayer[layerId].landmarks)) {
    const match = byLayer[layerId].landmarks!.find((lm) => lm.entityId === entityId);
    if (match) {
      removedLmId = match.id;
      removedLmName = match.name;
    }
    const before = byLayer[layerId].landmarks!.length;
    byLayer[layerId].landmarks = byLayer[layerId].landmarks!.filter(
      (lm) => lm.entityId !== entityId,
    );
    if (byLayer[layerId].landmarks!.length !== before) touched = true;
  }
  const primary = doc.extensions[STREET_LAYOUT_EXTENSION_KEY] as
    | unknown
    | undefined as StreetLayoutScene | undefined;
  if (primary && Array.isArray(primary.landmarks)) {
    if (!removedLmId) {
      const match = primary.landmarks.find((lm) => lm.entityId === entityId);
      if (match) {
        removedLmId = match.id;
        removedLmName = match.name;
      }
    }
    const before = primary.landmarks.length;
    primary.landmarks = primary.landmarks.filter((lm) => lm.entityId !== entityId);
    if (primary.landmarks.length !== before) touched = true;
  }
  const beforeMirror = doc.layers.settlements.length;
  const mirrorMatch = doc.layers.settlements.find((s) => s.id === entityId);
  if (mirrorMatch && !removedLmName) {
    removedLmName = mirrorMatch.name;
  }
  doc.layers.settlements = doc.layers.settlements.filter((s) => s.id !== entityId);
  if (doc.layers.settlements.length !== beforeMirror) touched = true;

  const savedBp = doc.extensions[CITY_BLUEPRINT_EXTENSION_KEY] as
    | unknown
    | undefined as CityBlueprintSpec | undefined;
  if (savedBp && Array.isArray(savedBp.landmarks)) {
    const beforeBp = savedBp.landmarks.length;
    savedBp.landmarks = savedBp.landmarks.filter((lm) => {
      if (lm.id === entityId) return false;
      if (removedLmId && lm.id === removedLmId) return false;
      if (
        removedLmName &&
        lm.name === removedLmName &&
        (!lm.tierId || lm.tierId === layerId || layerId === 'surface')
      ) {
        return false;
      }
      return true;
    });
    if (savedBp.landmarks.length !== beforeBp) touched = true;
  }

  return touched;
}

export function computeDynamicMinZoom(
  vp: ViewportTransform,
  sc: RenderScene,
): number {
  const vw = Math.max(120, vp.viewportWidth || 1280);
  const vh = Math.max(120, vp.viewportHeight || 720);
  const sw = Math.max(1, sc.width || 1600);
  const sh = Math.max(1, sc.height || 1000);
  const fitScale = Math.min((vw - 24) / sw, (vh - 24) / sh);
  return Math.min(0.25, Math.max(0.08, fitScale * 0.85));
}

export function isSelectionValidInDoc(
  sel: EntitySelection | null,
  doc: MapDocumentV1,
  scene: RenderScene,
  overlaysByNs: Record<string, TransientOverlayPin[]>,
): boolean {
  if (!sel) return false;
  const activeLayer = resolveActiveZLayer(doc);
  switch (sel.layer) {
    case 'settlements':
      return (
        doc.layers.settlements.some((s) => s.id === sel.entityId) ||
        (activeLayer.settlements ?? []).some((s) => s.id === sel.entityId)
      );
    case 'routes':
      if (sel.entityId.startsWith('monumental-street:')) {
        const sid = sel.entityId.slice('monumental-street:'.length);
        return Boolean(scene.streetLayout?.streets?.some((s) => s.id === sid));
      }
      return (
        doc.layers.routes.some((r) => r.id === sel.entityId) ||
        (activeLayer.routes ?? []).some((r) => r.id === sel.entityId)
      );
    case 'realms':
      return doc.layers.realms.some((r) => r.id === sel.entityId);
    case 'provinces':
      return (doc.layers.provinces ?? []).some((p) => p.id === sel.entityId);
    case 'regions':
      return doc.layers.regions.some((r) => r.id === sel.entityId);
    case 'annotations':
      return (
        doc.layers.annotations.some((a) => a.id === sel.entityId) ||
        (activeLayer.annotations ?? []).some((a) => a.id === sel.entityId)
      );
    case 'overlays':
      return Object.values(overlaysByNs)
        .flat()
        .some((p) => p.id === sel.entityId);
  }
}

export function preserveViewPreferencesAcrossUndo(
  restoredDoc: MapDocumentV1,
  currentDoc: MapDocumentV1,
): MapDocumentV1 {
  const restoredLayers = ensureDocZLayers(restoredDoc);
  const currentActiveZ = currentDoc.view.activeZLayerId ?? 'surface';
  const keepCurrentZ = restoredLayers.some(
    (l) => l.id === currentActiveZ && l.enabled,
  );
  const nextActiveZLayerId = keepCurrentZ
    ? currentActiveZ
    : (restoredDoc.view.activeZLayerId ?? 'surface');

  // Preserve backdrop opacity/brightness when the restored doc keeps the same backdrop image
  let nextBackdrop = restoredDoc.view.backdrop;
  if (
    nextBackdrop &&
    currentDoc.view.backdrop &&
    nextBackdrop.hash === currentDoc.view.backdrop.hash
  ) {
    nextBackdrop = {
      ...nextBackdrop,
      opacity: currentDoc.view.backdrop.opacity,
      brightness: currentDoc.view.backdrop.brightness,
    };
  }

  let nextZLayers = restoredDoc.zLayers;
  if (nextZLayers && currentDoc.zLayers) {
    nextZLayers = nextZLayers.map((zl) => {
      if (!zl.backdrop) return zl;
      const curMatch = currentDoc.zLayers?.find((cl) => cl.id === zl.id);
      if (curMatch?.backdrop && curMatch.backdrop.hash === zl.backdrop.hash) {
        return {
          ...zl,
          backdrop: {
            ...zl.backdrop,
            opacity: curMatch.backdrop.opacity,
            brightness: curMatch.backdrop.brightness,
          },
        };
      }
      return zl;
    });
  }

  return {
    ...restoredDoc,
    ...(nextZLayers ? { zLayers: nextZLayers } : {}),
    view: {
      ...restoredDoc.view,
      themeId: currentDoc.view.themeId,
      layerVisibility: { ...currentDoc.view.layerVisibility },
      activeZLayerId: nextActiveZLayerId,
      onionSkin: currentDoc.view.onionSkin
        ? { ...currentDoc.view.onionSkin }
        : restoredDoc.view.onionSkin,
      backdrop: nextBackdrop,
    },
  };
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

  const namedStreets = (scene.streetLayout?.streets ?? [])
    .filter((st) => Boolean(st.name?.trim()))
    .map((st) => st.name!.trim());
  const uniqueStreets = Array.from(new Set(namedStreets)).slice(0, 3);
  if (uniqueStreets.length > 0) {
    lines.push(`周边地标街道：${uniqueStreets.join('、')}。`);
  }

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
  if (
    typeof Image === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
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

export async function decodeUrlToCanvasSource(
  url: string,
): Promise<HTMLImageElement | null> {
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

export function pickPreferredTierIdForWorldbookLandmark(
  tiers: readonly CityTierSpec[],
  category: CityLandmarkCategory,
): string {
  if (tiers.length === 0) return 'floor-1f';
  const sortedAsc = [...tiers].sort((a, b) => a.zIndex - b.zIndex);
  const aboveGround = sortedAsc.filter((t) => t.zIndex >= 0);
  const underground = sortedAsc.filter((t) => t.zIndex < 0);
  const ground = aboveGround[0] ?? sortedAsc[0];
  const top = aboveGround[aboveGround.length - 1] ?? sortedAsc[sortedAsc.length - 1];
  const mid =
    aboveGround.length >= 3
      ? aboveGround[Math.floor(aboveGround.length / 2)]
      : aboveGround[aboveGround.length - 1] ?? ground;

  if (category === 'black_market' && underground.length > 0) {
    return underground[underground.length - 1].id;
  }
  if (category === 'palace' || category === 'cathedral') {
    return top.id;
  }
  if (
    category === 'alchemy_guild' ||
    category === 'academy' ||
    category === 'library' ||
    category === 'market'
  ) {
    return mid.id;
  }
  return ground.id;
}

/**
 * Builds a clean, lore-authentic `CityBlueprintSpec` directly from a matched
 * `WorldbookCityQueryResult` with ZERO fake built-in preset names (`presetId` cleared).
 */
export function buildCityBlueprintFromWorldbookQuery(
  queryRes: WorldbookCityQueryResult,
  options: {
    cityTitle: string;
    settlementKind: SettlementKind;
    preferredStackMode?: CityStackMode;
  },
): CityBlueprintSpec {
  const cleanTitle = sanitizeNonEmptyLabel(
    stripCityMapSuffixes(options.cityTitle) ||
      options.cityTitle.trim() ||
      queryRes.cityName,
    '未命名城池',
    MAX_PERSISTED_TITLE_LENGTH,
  );
  const displayTitle = sanitizeNonEmptyLabel(
    options.cityTitle.trim() || cleanTitle,
    cleanTitle,
    MAX_PERSISTED_TITLE_LENGTH,
  );
  const nextPrompt = sanitizeBoundedText(
    queryRes.promptForBlueprint || queryRes.aggregatedText,
    MAX_PERSISTED_META_DESCRIPTION_LENGTH,
  );
  const parsed = parseCityBlueprintPrompt(nextPrompt, {
    title: cleanTitle,
    settlementKind: options.settlementKind,
    preferredStackMode: options.preferredStackMode ?? 'single',
  });

  const below = queryRes.spatialPlan?.below;
  if (below && !parsed.tiers.some(t => t.zIndex < 0)) {
    if (parsed.stackMode === 'single') parsed.stackMode = 'tiered_citadel';
    parsed.tiers.push({ id: 'floor-b1', zIndex: -1, shortCode: 'B1', label: below, role: 'underworld' });
  }
  const realLandmarks: CityLandmarkSpec[] = [];
  const seenLmKeys = new Set<string>();
  let lmSeq = 1;

  for (const lm of queryRes.landmarks) {
    const rawCleanName = lm.name.replace(/[\r\n\t]+/g, ' ').trim();
    const cleanName = sanitizeBoundedText(rawCleanName, 120).trim();
    const key = cleanName.toLowerCase();
    if (!cleanName || seenLmKeys.has(key)) continue;
    seenLmKeys.add(key);
    const meta = CITY_LANDMARK_CATEGORY_META[lm.category];
    const safeSummary = queryRes.spatialPlan?.premises ? undefined :
      lm.summary !== undefined
        ? sanitizeBoundedText(lm.summary, 600)
        : meta?.defaultSummary;
    realLandmarks.push({
      id: `wb_lm_${lmSeq++}`,
      name: cleanName,
      category: lm.category,
      tierId: below && queryRes.matchedEntries.some(e => e.uid === lm.sourceEntryUid && e.cleanTitle.includes(below))
        ? parsed.tiers.find(t => t.zIndex < 0)!.id
        : pickPreferredTierIdForWorldbookLandmark(parsed.tiers.filter(t => !below || t.zIndex >= 0), lm.category),
      size: meta?.defaultSize ?? 'medium',
      districtHint: meta?.defaultDistrict,
      ...(lm.ringHint ? { ringHint: lm.ringHint } : {}),
      ...(lm.compassHint ? { compassHint: lm.compassHint } : {}),
      summary: safeSummary,
    });
  }

  if (realLandmarks.length === 0 && nextPrompt) {
    const promptLower = nextPrompt.toLowerCase();
    for (const plm of parsed.landmarks) {
      const cleanName = sanitizeBoundedText(
        plm.name.replace(/[\r\n\t]+/g, ' ').trim(),
        120,
      ).trim();
      const key = cleanName.toLowerCase();
      if (!cleanName || seenLmKeys.has(key) || !promptLower.includes(key)) continue;
      seenLmKeys.add(key);
      realLandmarks.push({
        ...plm,
        id: `wb_lm_${lmSeq++}`,
        name: cleanName,
      });
    }
  }

  const realStreets: CityNamedStreetSpec[] = [];
  const seenStreetKeys = new Set<string>();
  const groundTierId =
    (parsed.tiers.find((t) => t.zIndex === 0) ?? parsed.tiers[0])?.id ?? 'floor-1f';
  let stSeq = 1;

  if (queryRes.namedStreetHints && queryRes.namedStreetHints.length > 0) {
    for (const stHint of queryRes.namedStreetHints) {
      const clean = sanitizeBoundedText(
        stHint.name.replace(/[\r\n\t]+/g, ' ').trim(),
        120,
      ).trim();
      const key = clean.toLowerCase();
      if (!clean || seenStreetKeys.has(key)) continue;
      seenStreetKeys.add(key);
      const stStyle = stHint.style && stHint.style !== 'normal' ? stHint.style : undefined;
      realStreets.push({
        id: `wb_st_${stSeq++}`,
        name: clean,
        tierId: groundTierId,
        kind: stHint.kind ?? (realStreets.length === 0 || stStyle ? 'arterial' : 'street'),
        ...(stStyle ? { style: stStyle } : {}),
        ...(stHint.connectsFrom
          ? { connectsFrom: sanitizeBoundedText(stHint.connectsFrom.trim(), 120) }
          : {}),
        ...(stHint.connectsTo
          ? { connectsTo: sanitizeBoundedText(stHint.connectsTo.trim(), 120) }
          : {}),
        ...(stHint.widthMeters !== undefined ? { widthMeters: stHint.widthMeters } : {}),
        ...(stHint.summary ? { summary: sanitizeBoundedText(stHint.summary, 400) } : {}),
      });
    }
  } else {
    for (const stName of queryRes.streets) {
      const clean = sanitizeBoundedText(
        stName.replace(/[\r\n\t]+/g, ' ').trim(),
        120,
      ).trim();
      const key = clean.toLowerCase();
      if (!clean || seenStreetKeys.has(key)) continue;
      seenStreetKeys.add(key);
      realStreets.push({
        id: `wb_st_${stSeq++}`,
        name: clean,
        tierId: groundTierId,
        kind: realStreets.length === 0 ? 'arterial' : 'street',
      });
    }
  }

  const normalized = normalizeCityBlueprintSpec(
    {
      title: displayTitle,
      spatialPlan: queryRes.spatialPlan,
      districtZones: queryRes.districtZones,
      settlementKind: options.settlementKind,
      stackMode: parsed.stackMode,
      tiers: parsed.tiers,
      morphology: queryRes.suggestedMorphology ?? (parsed.morphology && ['river_metropolis','canal_venice','crescent_harbor'].includes(parsed.morphology) ? undefined : parsed.morphology),
      wallRings:
        queryRes.suggestedWallRings !== undefined
          ? queryRes.suggestedWallRings
          : parsed.wallRings,
      waterFeatureMode: queryRes.suggestedWaterMode ?? 'auto',
      cityScale: queryRes.suggestedCityScale ?? parsed.cityScale,
      prosperity: queryRes.suggestedProsperity ?? parsed.prosperity,
      landmarks: realLandmarks,
      namedStreets: realStreets,
      ...(queryRes.districts.length > 0 ? { districts: queryRes.districts } : {}),
      rawPrompt: nextPrompt,
    },
    {
      title: displayTitle,
      settlementKind: options.settlementKind,
    },
  );
  delete normalized.presetId;
  return normalized;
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
    if(scene.streetLayout.districtFrame){
      return fitSceneToViewport(scene.width,scene.height,viewportWidth,viewportHeight,worldPadding);
    }
    if(scene.streetLayout.structure){
      return fitCitySceneToViewport(scene.width,scene.height,viewportWidth,viewportHeight,{
        contentBounds:[0,0,scene.width,scene.height],topInset:130,bottomInset:76,
      });
    }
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
    temporary: typeof window !== 'undefined' && window.self !== window.top &&
      new URLSearchParams(window.location.search).get('draft') === 'temporary',
    explicitSeedProvided: Boolean(launch.seed),
  };

  return { config, document: doc, scene, atlasManifest };
}
