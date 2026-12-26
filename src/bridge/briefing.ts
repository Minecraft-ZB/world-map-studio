/**
 * World Map Studio — Zero-Cost Pure Local AI Geographic Briefing (`src/bridge/briefing.ts`)
 *
 * 100% pure TypeScript, zero React / DOM / browser dependencies, zero external API calls.
 * Produces concise 1–3 sentence plain-text situational briefings in Chinese (`zh`, default)
 * or English (`en`) for any queried location (`placeId`, `regionId`, or `coord` + `radius`).
 *
 * Security / Blind-Play Invariant:
 *   ALWAYS passes the snapshot through `filterSnapshotForSpoilers` first so future ticks
 *   and restricted/secret intelligence (without `playerVisible === true`) NEVER leak.
 */

import {
  closeRing,
  dist,
  distanceToPolyline,
  pointInPolygon,
  pointInPolygonWithHoles,
} from '../engine/geometry';
import {
  DEFAULT_WORLD_KEY,
  normalizeWorldKey,
  type BaseMapDocument,
  type BaseMapPlace,
  type BridgeRouteKind,
  type BridgeRouteStatus,
  type MapActivityPinKind,
  type MapBindingTable,
  type RouteDelta,
  type TerrainMutationOp,
  type WorldMapLocationQuery,
  type WorldMapSnapshotAtTick,
} from './map-bridge-contract';
import { isWmsBaseMapGeometry } from './converter';
import {
  evaluateWorldInternal,
  getBaseMapLookup,
  type ResolvedActivityPin,
  type ResolvedTerrainMutation,
  type ResolvedTerritoryControl,
} from './evaluator';
import { selectVisibleSnapshotItems } from './spoilers';

export interface DescribeLocationOptions {
  locale?: 'zh' | 'en';
  spoilers?: boolean;
  bindings?: MapBindingTable;
}

function cleanBriefText(value: string, maxLen = 64): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    out += code <= 0x1f || code === 0x7f ? ' ' : value[i];
  }
  const trimmed = out.trim();
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen)}…` : trimmed;
}

const DEFAULT_QUERY_RADIUS = 180;

const TERRAIN_OP_LABELS_ZH: Record<TerrainMutationOp, string> = {
  crater: '陨石坑',
  flood: '洪涝淹没',
  uplift: '地壳隆起',
  rift: '大裂谷',
  scorch: '焦土灼痕',
  ruin: '灾毁废墟',
  terraforming: '生态改造',
  biome_change: '地貌异变',
  continent_merge: '大陆拼接',
  continent_split: '裂海沉陆',
  custom_mask: '特殊地形剧变',
};

const TERRAIN_OP_LABELS_EN: Record<TerrainMutationOp, string> = {
  crater: 'crater',
  flood: 'flooding',
  uplift: 'tectonic uplift',
  rift: 'tectonic rift',
  scorch: 'scorched earth',
  ruin: 'devastated ruins',
  terraforming: 'terraforming',
  biome_change: 'biome shift',
  continent_merge: 'continental merge',
  continent_split: 'continental split',
  custom_mask: 'terrain anomaly',
};

const ROUTE_KIND_LABELS_ZH: Record<BridgeRouteKind, string> = {
  railway: '铁路',
  road: '道路',
  sea_lane: '海运航线',
  air_lane: '空运航线',
  portal: '传送门通道',
  barrier: '封锁屏障',
  cross_world_bridge: '跨界通道',
  custom: '设施线路',
};

const ROUTE_KIND_LABELS_EN: Record<BridgeRouteKind, string> = {
  railway: 'railway',
  road: 'road',
  sea_lane: 'sea lane',
  air_lane: 'air lane',
  portal: 'portal',
  barrier: 'barrier',
  cross_world_bridge: 'cross-world bridge',
  custom: 'route',
};

const PIN_KIND_LABELS_ZH: Record<MapActivityPinKind, string> = {
  event: '事件',
  battle: '战役',
  catastrophe: '灾变',
  person: '人物动向',
  rumor: '传闻',
  portal_event: '跨界异象',
};

const PIN_KIND_LABELS_EN: Record<MapActivityPinKind, string> = {
  event: 'event',
  battle: 'battle',
  catastrophe: 'catastrophe',
  person: 'person activity',
  rumor: 'rumor',
  portal_event: 'portal anomaly',
};

const PIN_KIND_PRIORITY: Record<MapActivityPinKind, number> = {
  catastrophe: 6,
  battle: 5,
  portal_event: 4,
  event: 3,
  person: 2,
  rumor: 1,
};

function inferQueryWorldKey(
  baseMaps: readonly BaseMapDocument[],
  query: WorldMapLocationQuery,
  bindings?: MapBindingTable,
): string {
  if (query.worldKey && query.worldKey.trim().length > 0) {
    return query.worldKey;
  }
  if (query.placeId !== undefined) {
    const bindingWk = bindings?.placeBindings[query.placeId]?.worldKey;
    if (bindingWk && bindingWk.trim().length > 0) {
      return bindingWk;
    }
    for (let i = 0; i < baseMaps.length; i++) {
      const bm = baseMaps[i];
      if (getBaseMapLookup(bm).placeById.has(query.placeId)) {
        return normalizeWorldKey(bm.worldKey);
      }
    }
  }
  if (query.regionId !== undefined) {
    for (let i = 0; i < baseMaps.length; i++) {
      const bm = baseMaps[i];
      if (getBaseMapLookup(bm).regionById.has(query.regionId)) {
        return normalizeWorldKey(bm.worldKey);
      }
    }
  }
  return baseMaps.length > 0 ? normalizeWorldKey(baseMaps[0].worldKey) : DEFAULT_WORLD_KEY;
}

function findContainingOrNearestRegionId(
  baseMap: BaseMapDocument | null,
  coord: [number, number],
  maxRadius: number,
): string | undefined {
  if (!baseMap) return undefined;

  if (isWmsBaseMapGeometry(baseMap.geometry)) {
    const regionGeoms = baseMap.geometry.regionGeometries;
    for (const regionId of Object.keys(regionGeoms)) {
      const geom = regionGeoms[regionId];
      if (!geom) continue;
      for (let p = 0; p < geom.polygons.length; p++) {
        if (pointInPolygonWithHoles(coord, geom.polygons[p])) {
          return regionId;
        }
      }
    }
  }

  let bestId: string | undefined;
  let bestDist = Infinity;
  for (let i = 0; i < baseMap.regions.length; i++) {
    const reg = baseMap.regions[i];
    const d = dist(coord, reg.center);
    if (d <= maxRadius && d < bestDist) {
      bestDist = d;
      bestId = reg.regionId;
    }
  }
  return bestId;
}

function formatControlClauseZh(control: ResolvedTerritoryControl | undefined): string {
  if (!control || control.orgId === null) {
    return '目前为无主荒地';
  }
  const baseName = control.factionName ?? control.orgId;
  const factionLabel = control.dissolved ? `${baseName}（已覆灭）` : baseName;

  switch (control.controlKind) {
    case 'sovereign':
      return `由${factionLabel}实控`;
    case 'occupied':
      return `正被${factionLabel}占领`;
    case 'contested':
      if (control.contestedByNames.length > 0) {
        return `正由${factionLabel}与${control.contestedByNames.join('、')}争夺中`;
      }
      return `处于${factionLabel}争夺战区`;
    case 'vassal':
      return `为${factionLabel}附庸领地`;
    case 'influence':
      return `处于${factionLabel}影响圈内`;
  }
}

function formatControlClauseEn(control: ResolvedTerritoryControl | undefined): string {
  if (!control || control.orgId === null) {
    return 'is currently unclaimed territory';
  }
  const baseName = control.factionName ?? control.orgId;
  const factionLabel = control.dissolved ? `${baseName} (dissolved)` : baseName;

  switch (control.controlKind) {
    case 'sovereign':
      return `is under sovereign control of ${factionLabel}`;
    case 'occupied':
      return `is occupied by ${factionLabel}`;
    case 'contested':
      if (control.contestedByNames.length > 0) {
        return `is contested between ${factionLabel} and ${control.contestedByNames.join(', ')}`;
      }
      return `is contested around ${factionLabel}`;
    case 'vassal':
      return `is a vassal territory of ${factionLabel}`;
    case 'influence':
      return `lies within the sphere of influence of ${factionLabel}`;
  }
}

function formatRouteStatusZh(status: BridgeRouteStatus, progress: number): string {
  switch (status) {
    case 'planned':
      return '规划中';
    case 'building':
      return `修建中（${Math.round(progress * 100)}%）`;
    case 'active':
      return '畅通';
    case 'damaged':
      return '受损';
    case 'destroyed':
      return '已损毁';
    case 'abandoned':
      return '已废弃';
  }
}

function formatRouteStatusEn(status: BridgeRouteStatus, progress: number): string {
  switch (status) {
    case 'planned':
      return 'planned';
    case 'building':
      return `under construction (${Math.round(progress * 100)}%)`;
    case 'active':
      return 'active';
    case 'damaged':
      return 'damaged';
    case 'destroyed':
      return 'destroyed';
    case 'abandoned':
      return 'abandoned';
  }
}

function mutationMatchesLocation(
  mut: ResolvedTerrainMutation,
  resolvedRegionId: string | undefined,
  anchorCoord: [number, number] | undefined,
  radius: number,
): boolean {
  if (resolvedRegionId !== undefined && mut.target.regionIds.includes(resolvedRegionId)) {
    return true;
  }
  if (!anchorCoord) {
    return false;
  }
  if (mut.target.polygon && mut.target.polygon.length >= 3) {
    if (pointInPolygon(anchorCoord, mut.target.polygon)) {
      return true;
    }
    const closed = closeRing(mut.target.polygon);
    if (distanceToPolyline(anchorCoord, closed) <= radius) {
      return true;
    }
  }
  if (mut.target.center) {
    const reach = radius + (mut.target.radius ?? 0);
    if (dist(anchorCoord, mut.target.center) <= reach) {
      return true;
    }
  }
  if (mut.resolvedCenter && dist(anchorCoord, mut.resolvedCenter) <= radius) {
    return true;
  }
  return false;
}

interface CachedRouteBriefMeta {
  routeWk: string;
  wpCount: number;
  firstX: number;
  firstY: number;
  lastX: number;
  lastY: number;
  midX: number;
  midY: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  hasPlaceOverride: boolean;
  placeIds: Set<string> | null;
}

const routeBriefMetaCache = new WeakMap<RouteDelta, CachedRouteBriefMeta>();

function getRouteBriefMeta(route: RouteDelta): CachedRouteBriefMeta {
  const wps = route.waypoints;
  const wpCount = wps.length;
  const firstWp = wpCount > 0 ? wps[0] : undefined;
  const lastWp = wpCount > 0 ? wps[wpCount - 1] : undefined;
  const midWp = wpCount > 2 ? wps[wpCount >> 1] : firstWp;
  const firstX = firstWp ? firstWp.coord[0] : 0;
  const firstY = firstWp ? firstWp.coord[1] : 0;
  const lastX = lastWp ? lastWp.coord[0] : 0;
  const lastY = lastWp ? lastWp.coord[1] : 0;
  const midX = midWp ? midWp.coord[0] : 0;
  const midY = midWp ? midWp.coord[1] : 0;

  const cached = routeBriefMetaCache.get(route);
  if (
    cached &&
    cached.wpCount === wpCount &&
    cached.firstX === firstX &&
    cached.firstY === firstY &&
    cached.lastX === lastX &&
    cached.lastY === lastY &&
    cached.midX === midX &&
    cached.midY === midY
  ) {
    return cached;
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let placeIds: Set<string> | null = null;
  for (let w = 0; w < wpCount; w++) {
    const wp = wps[w];
    const cx = wp.coord[0];
    const cy = wp.coord[1];
    if (cx < minX) minX = cx;
    if (cy < minY) minY = cy;
    if (cx > maxX) maxX = cx;
    if (cy > maxY) maxY = cy;
    if (wp.placeId !== undefined) {
      if (placeIds === null) placeIds = new Set<string>();
      placeIds.add(wp.placeId);
    }
  }
  const meta: CachedRouteBriefMeta = {
    routeWk: normalizeWorldKey(route.worldKey),
    wpCount,
    firstX,
    firstY,
    lastX,
    lastY,
    midX,
    midY,
    minX,
    minY,
    maxX,
    maxY,
    hasPlaceOverride: placeIds !== null,
    placeIds,
  };
  routeBriefMetaCache.set(route, meta);
  return meta;
}

function matchLatestRouteDeltasZeroAlloc(
  routes: readonly RouteDelta[],
  activeWorldKey: string,
  targetTick: number,
  resolvedPlaceId: string | undefined,
  anchorCoord: [number, number] | undefined,
  radius: number,
  placeById: ReadonlyMap<string, BaseMapPlace> | undefined,
  bindings: MapBindingTable | undefined,
): Array<{ routeId: string; name: string; kind: BridgeRouteKind; status: BridgeRouteStatus; progress: number; distance: number }> {
  if (routes.length === 0) return [];
  const latestById = new Map<string, { route: RouteDelta; meta: CachedRouteBriefMeta; order: number }>();
  for (let i = 0; i < routes.length; i++) {
    const r = routes[i];
    if (r.tick > targetTick) continue;
    const meta = getRouteBriefMeta(r);
    let touches = meta.routeWk === activeWorldKey || r.kind === 'cross_world_bridge';
    if (!touches) {
      const wps = r.waypoints;
      for (let w = 0; w < wps.length; w++) {
        const wwk = wps[w].worldKey;
        if (wwk !== undefined && normalizeWorldKey(wwk) === activeWorldKey) {
          touches = true;
          break;
        }
      }
    }
    if (!touches) continue;
    const existing = latestById.get(r.routeId);
    if (
      !existing ||
      r.tick > existing.route.tick ||
      (r.tick === existing.route.tick && i > existing.order)
    ) {
      latestById.set(r.routeId, { route: r, meta, order: i });
    }
  }

  const placeBindings = bindings?.placeBindings;
  const radiusSq = radius * radius;
  const ax = anchorCoord ? anchorCoord[0] : 0;
  const ay = anchorCoord ? anchorCoord[1] : 0;
  const matched: Array<{
    routeId: string;
    name: string;
    kind: BridgeRouteKind;
    status: BridgeRouteStatus;
    progress: number;
    distance: number;
  }> = [];

  for (const { route, meta } of latestById.values()) {
    if (route.removed === true || meta.wpCount === 0) continue;

    const hitPlace =
      resolvedPlaceId !== undefined && meta.placeIds !== null && meta.placeIds.has(resolvedPlaceId);

    let distance = Infinity;
    let isMatched = hitPlace;
    if (hitPlace) {
      distance = 0;
    } else if (anchorCoord) {
      // Whole-route AABB fast rejection when no placeId overrides can move coords
      const canRejectByBBox =
        !meta.hasPlaceOverride || (placeBindings === undefined && placeById === undefined);
      if (
        canRejectByBBox &&
        (ax < meta.minX - radius ||
          ax > meta.maxX + radius ||
          ay < meta.minY - radius ||
          ay > meta.maxY + radius)
      ) {
        continue;
      }

      const wps = route.waypoints;
      const wpCount = meta.wpCount;
      const routeWk = meta.routeWk;
      let prevX = 0;
      let prevY = 0;
      let bestDistSq = Infinity;
      for (let w = 0; w < wpCount; w++) {
        const wp = wps[w];
        let cx = wp.coord[0];
        let cy = wp.coord[1];
        if (wp.placeId !== undefined) {
          const wpWk = wp.worldKey !== undefined ? normalizeWorldKey(wp.worldKey) : routeWk;
          const b = placeBindings ? placeBindings[wp.placeId] : undefined;
          if (b && (!b.worldKey || b.worldKey.trim().length === 0 || b.worldKey === wpWk)) {
            cx = b.coord[0];
            cy = b.coord[1];
          } else {
            const p = placeById?.get(wp.placeId);
            if (p) {
              cx = p.coord[0];
              cy = p.coord[1];
            }
          }
        }
        if (w === 0) {
          const dx = ax - cx;
          const dy = ay - cy;
          const dSq = dx * dx + dy * dy;
          if (dSq < bestDistSq) bestDistSq = dSq;
        } else {
          // Fast segment AABB pre-rejection before exact segment distance
          const minX = prevX < cx ? prevX : cx;
          const maxX = prevX > cx ? prevX : cx;
          const minY = prevY < cy ? prevY : cy;
          const maxY = prevY > cy ? prevY : cy;
          if (
            ax >= minX - radius &&
            ax <= maxX + radius &&
            ay >= minY - radius &&
            ay <= maxY + radius
          ) {
            const vx = cx - prevX;
            const vy = cy - prevY;
            const lenSq = vx * vx + vy * vy;
            const t =
              lenSq > 0
                ? Math.max(0, Math.min(1, ((ax - prevX) * vx + (ay - prevY) * vy) / lenSq))
                : 0;
            const px = prevX + t * vx;
            const py = prevY + t * vy;
            const dx = ax - px;
            const dy = ay - py;
            const dSq = dx * dx + dy * dy;
            if (dSq < bestDistSq) bestDistSq = dSq;
          }
        }
        prevX = cx;
        prevY = cy;
      }
      if (bestDistSq <= radiusSq) {
        isMatched = true;
        distance = Math.sqrt(bestDistSq);
      }
    }

    if (isMatched) {
      const progress =
        route.status === 'planned'
          ? 0
          : route.status === 'building'
            ? Math.max(0, Math.min(1, route.progress ?? 0))
            : route.progress !== undefined
              ? Math.max(0, Math.min(1, route.progress))
              : 1;
      matched.push({
        routeId: route.routeId,
        name: route.name,
        kind: route.kind,
        status: route.status,
        progress,
        distance,
      });
    }
  }

  if (matched.length > 1) {
    matched.sort(
      (a, b) => a.distance - b.distance || a.routeId.localeCompare(b.routeId),
    );
  }
  return matched.length > 3 ? matched.slice(0, 3) : matched;
}

function pinMatchesLocation(
  pin: ResolvedActivityPin,
  resolvedPlaceId: string | undefined,
  resolvedRegionId: string | undefined,
  anchorCoord: [number, number] | undefined,
  radius: number,
): boolean {
  if (resolvedPlaceId !== undefined && pin.placeId === resolvedPlaceId) {
    return true;
  }
  if (resolvedRegionId !== undefined && pin.regionId === resolvedRegionId) {
    return true;
  }
  if (anchorCoord && pin.coord && dist(anchorCoord, pin.coord) <= radius) {
    return true;
  }
  return false;
}

/**
 * Generates a 1–3 sentence plain-text local geographic briefing for `query` at `tick`.
 * Always gates `snapshot` through `filterSnapshotForSpoilers` before evaluation so
 * blind-play mode never leaks future ticks or hidden intelligence.
 */
export function describeLocationAtTick(
  baseMapsInput: BaseMapDocument | readonly BaseMapDocument[],
  snapshot: WorldMapSnapshotAtTick,
  tick: number,
  query: WorldMapLocationQuery,
  options?: DescribeLocationOptions,
): string {
  const baseMaps: readonly BaseMapDocument[] = Array.isArray(baseMapsInput)
    ? baseMapsInput
    : [baseMapsInput as BaseMapDocument];
  const locale = options?.locale ?? 'zh';
  const effectiveSpoilers = options?.spoilers ?? snapshot.spoilers;
  const bindings = options?.bindings;

  // Hard anti-spoiler gate: MUST execute first before any spatial or semantic lookup (zero redundant double-filter)
  const safeSelected = selectVisibleSnapshotItems(snapshot, tick, effectiveSpoilers);
  const activeWorldKey = inferQueryWorldKey(baseMaps, query, bindings);

  const evaluated = evaluateWorldInternal(
    baseMaps,
    snapshot,
    {
      targetTick: tick,
      spoilers: effectiveSpoilers,
      activeWorldKey,
      bindings,
    },
    safeSelected,
    true,
  );

  const baseMap = evaluated.baseMap;
  const baseLookup = baseMap ? getBaseMapLookup(baseMap) : null;
  const radius =
    query.radius !== undefined && Number.isFinite(query.radius) && query.radius > 0
      ? query.radius
      : DEFAULT_QUERY_RADIUS;

  let resolvedPlaceId = query.placeId;
  let resolvedRegionId = query.regionId;
  let placeName: string | undefined;
  let regionName: string | undefined;
  let anchorCoord: [number, number] | undefined = query.coord
    ? [query.coord[0], query.coord[1]]
    : undefined;

  if (resolvedPlaceId !== undefined) {
    const binding = bindings?.placeBindings[resolvedPlaceId];
    const bindingMatches =
      binding !== undefined &&
      (binding.worldKey === undefined || binding.worldKey === activeWorldKey);
    const basePlace = baseLookup?.placeById.get(resolvedPlaceId);

    placeName = (bindingMatches ? binding?.label : undefined) ?? basePlace?.name;
    if (!anchorCoord) {
      if (bindingMatches && binding) {
        anchorCoord = [binding.coord[0], binding.coord[1]];
      } else if (basePlace) {
        anchorCoord = [basePlace.coord[0], basePlace.coord[1]];
      }
    }
    if (resolvedRegionId === undefined) {
      resolvedRegionId =
        (bindingMatches ? binding?.regionId : undefined) ?? basePlace?.regionId;
    }
  }

  if (resolvedRegionId !== undefined) {
    const reg = baseLookup?.regionById.get(resolvedRegionId);
    regionName = reg?.name ?? evaluated.territoryByRegionId[resolvedRegionId]?.regionName;
    if (!anchorCoord && reg) {
      anchorCoord = [reg.center[0], reg.center[1]];
    }
  }

  // Coordinate-based fallback resolution
  if (anchorCoord) {
    if (resolvedPlaceId === undefined && baseMap) {
      let nearestPlaceDist = Math.min(40, radius * 0.25);
      for (let i = 0; i < baseMap.places.length; i++) {
        const p = baseMap.places[i];
        const d = dist(anchorCoord, p.coord);
        if (d <= nearestPlaceDist) {
          nearestPlaceDist = d;
          resolvedPlaceId = p.placeId;
          placeName = p.name;
          if (resolvedRegionId === undefined && p.regionId !== undefined) {
            resolvedRegionId = p.regionId;
          }
        }
      }
    }

    if (resolvedRegionId === undefined) {
      resolvedRegionId = findContainingOrNearestRegionId(
        baseMap,
        anchorCoord,
        resolvedPlaceId !== undefined ? radius * 1.5 : radius,
      );
      if (resolvedRegionId !== undefined) {
        const reg = baseLookup?.regionById.get(resolvedRegionId);
        regionName = reg?.name ?? evaluated.territoryByRegionId[resolvedRegionId]?.regionName;
      }
    }
  }

  // Format concise location label
  let locationLabel: string;
  if (placeName && regionName && placeName !== regionName) {
    locationLabel =
      locale === 'en' ? `${placeName} (${regionName})` : `${placeName}（${regionName}）`;
  } else if (placeName) {
    locationLabel = placeName;
  } else if (regionName) {
    locationLabel = regionName;
  } else if (resolvedPlaceId) {
    locationLabel = resolvedPlaceId;
  } else if (resolvedRegionId) {
    locationLabel = resolvedRegionId;
  } else if (anchorCoord) {
    const rx = Math.round(anchorCoord[0]);
    const ry = Math.round(anchorCoord[1]);
    locationLabel = locale === 'en' ? `Coordinates (${rx}, ${ry})` : `坐标（${rx}, ${ry}）`;
  } else {
    locationLabel =
      baseMap?.title ?? (locale === 'en' ? 'Unknown location' : '未知地点');
  }

  // 1. Sentence 1: Time label + Location + Territorial Control
  const control =
    resolvedRegionId !== undefined
      ? evaluated.territoryByRegionId[resolvedRegionId]
      : undefined;
  const clockPrefix =
    evaluated.clockLabel && evaluated.clockLabel.trim().length > 0
      ? locale === 'en'
        ? `[${cleanBriefText(evaluated.clockLabel, 48)}] `
        : `【${cleanBriefText(evaluated.clockLabel, 48)}】`
      : '';

  const sentences: string[] = [];
  if (locale === 'en') {
    sentences.push(`${clockPrefix}${locationLabel} ${formatControlClauseEn(control)}.`);
  } else {
    sentences.push(`${clockPrefix}${locationLabel}${formatControlClauseZh(control)}。`);
  }

  // 2. Sentence 2: Nearby Terrain Mutations (sorted newest tick first, deterministic ID tie-break) + Nearby Routes
  const matchedMutations = evaluated.activeTerrainMutations
    .filter((m) => mutationMatchesLocation(m, resolvedRegionId, anchorCoord, radius))
    .sort((a, b) => b.tick - a.tick || a.id.localeCompare(b.id))
    .slice(0, 3);

  const matchedRoutes = matchLatestRouteDeltasZeroAlloc(
    safeSelected.routes,
    activeWorldKey,
    Number.isFinite(tick) ? tick : 0,
    resolvedPlaceId,
    anchorCoord,
    radius,
    baseLookup?.placeById,
    bindings,
  );

  const envClauses: string[] = [];
  if (matchedMutations.length > 0) {
    if (locale === 'en') {
      const items = matchedMutations.map((m) => {
        const opText = TERRAIN_OP_LABELS_EN[m.op] ?? 'terrain change';
        const trimmedLabel = cleanBriefText(m.label ?? '', 48);
        return trimmedLabel.length > 0 ? `${opText} "${trimmedLabel}"` : opText;
      });
      envClauses.push(`Nearby terrain changes: ${items.join(', ')}`);
    } else {
      const items = matchedMutations.map((m) => {
        const opText = TERRAIN_OP_LABELS_ZH[m.op] ?? '地形变动';
        const trimmedLabel = cleanBriefText(m.label ?? '', 48);
        if (trimmedLabel.length === 0) return opText;
        return trimmedLabel.includes(opText) ? `「${trimmedLabel}」` : `${opText}「${trimmedLabel}」`;
      });
      envClauses.push(`附近存在${items.join('、')}`);
    }
  }

  if (matchedRoutes.length > 0) {
    if (locale === 'en') {
      const items = matchedRoutes.map((r) => {
        const kindLabel = ROUTE_KIND_LABELS_EN[r.kind] ?? 'route';
        const statusLabel = formatRouteStatusEn(r.status, r.progress);
        return `${cleanBriefText(r.name, 48)} (${kindLabel}, ${statusLabel})`;
      });
      envClauses.push(`Nearby routes: ${items.join(', ')}`);
    } else {
      const items = matchedRoutes.map((r) => {
        const kindLabel = ROUTE_KIND_LABELS_ZH[r.kind] ?? '线路';
        const statusLabel = formatRouteStatusZh(r.status, r.progress);
        return `${cleanBriefText(r.name, 48)}（${kindLabel}·${statusLabel}）`;
      });
      envClauses.push(`周边线路：${items.join('、')}`);
    }
  }

  if (envClauses.length > 0) {
    sentences.push(
      locale === 'en' ? `${envClauses.join('; ')}.` : `${envClauses.join('；')}。`,
    );
  }

  // 3. Sentence 3: Active High-Importance Pins / Battles / Catastrophes
  const matchedPins = evaluated.pins
    .filter((p) => pinMatchesLocation(p, resolvedPlaceId, resolvedRegionId, anchorCoord, radius))
    .sort(
      (a, b) =>
        b.importance - a.importance ||
        PIN_KIND_PRIORITY[b.kind] - PIN_KIND_PRIORITY[a.kind] ||
        a.tickLo - b.tickLo ||
        a.pinId.localeCompare(b.pinId),
    )
    .slice(0, 3);

  if (matchedPins.length > 0) {
    if (locale === 'en') {
      const items = matchedPins.map((p) => `${PIN_KIND_LABELS_EN[p.kind] ?? 'event'} "${cleanBriefText(p.title, 48)}"`);
      sentences.push(`Active developments: ${items.join(', ')}.`);
    } else {
      const items = matchedPins.map((p) => `${PIN_KIND_LABELS_ZH[p.kind] ?? '事件'}「${cleanBriefText(p.title, 48)}」`);
      sentences.push(`当前正发生${items.join('、')}。`);
    }
  }

  return locale === 'en' ? sentences.join(' ') : sentences.join('');
}
