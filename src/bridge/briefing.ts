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
  type BridgeRouteKind,
  type MapActivityPinKind,
  type MapBindingTable,
  type TerrainMutationOp,
  type WorldMapLocationQuery,
  type WorldMapSnapshotAtTick,
} from './map-bridge-contract';
import { isWmsBaseMapGeometry } from './converter';
import {
  evaluateWorldAtTick,
  type ResolvedActivityPin,
  type ResolvedRoute,
  type ResolvedTerrainMutation,
  type ResolvedTerritoryControl,
} from './evaluator';
import { filterSnapshotForSpoilers } from './spoilers';

export interface DescribeLocationOptions {
  locale?: 'zh' | 'en';
  spoilers?: boolean;
  bindings?: MapBindingTable;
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
      if (bm.places.some((p) => p.placeId === query.placeId)) {
        return normalizeWorldKey(bm.worldKey);
      }
    }
  }
  if (query.regionId !== undefined) {
    for (let i = 0; i < baseMaps.length; i++) {
      const bm = baseMaps[i];
      if (bm.regions.some((r) => r.regionId === query.regionId)) {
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

function formatRouteStatusZh(route: ResolvedRoute): string {
  switch (route.status) {
    case 'planned':
      return '规划中';
    case 'building':
      return `修建中（${Math.round(route.progress * 100)}%）`;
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

function formatRouteStatusEn(route: ResolvedRoute): string {
  switch (route.status) {
    case 'planned':
      return 'planned';
    case 'building':
      return `under construction (${Math.round(route.progress * 100)}%)`;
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

function routeMatchesLocation(
  route: ResolvedRoute,
  resolvedPlaceId: string | undefined,
  anchorCoord: [number, number] | undefined,
  radius: number,
): { matched: boolean; distance: number } {
  if (
    resolvedPlaceId !== undefined &&
    route.waypoints.some((wp) => wp.placeId === resolvedPlaceId)
  ) {
    return { matched: true, distance: 0 };
  }
  if (anchorCoord && route.polyline.length > 0) {
    const d = distanceToPolyline(anchorCoord, route.polyline);
    if (d <= radius) {
      return { matched: true, distance: d };
    }
  }
  return { matched: false, distance: Infinity };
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

  // Hard anti-spoiler gate: MUST execute first before any spatial or semantic lookup
  const safeSnapshot = filterSnapshotForSpoilers(snapshot, tick, effectiveSpoilers);
  const activeWorldKey = inferQueryWorldKey(baseMaps, query, bindings);

  const evaluated = evaluateWorldAtTick(baseMaps, safeSnapshot, {
    targetTick: tick,
    spoilers: effectiveSpoilers,
    activeWorldKey,
    bindings,
  });

  const baseMap = evaluated.baseMap;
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
    const basePlace = baseMap?.places.find((p) => p.placeId === resolvedPlaceId);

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
    const reg = baseMap?.regions.find((r) => r.regionId === resolvedRegionId);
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
        const reg = baseMap?.regions.find((r) => r.regionId === resolvedRegionId);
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
        ? `[${evaluated.clockLabel.trim()}] `
        : `【${evaluated.clockLabel.trim()}】`
      : '';

  const sentences: string[] = [];
  // Local plans need not have a sovereign region. Only an actual control record
  // can assert that such a location is unclaimed. Keep hidden names out of the fallback.
  const layout = !control && isWmsBaseMapGeometry(baseMap?.geometry)
    ? baseMap?.geometry.runtimeScene?.streetLayout : undefined;
  if (layout) {
    const waters = Array.isArray(layout.waterFeatures) ? layout.waterFeatures : [];
    const area = layout.interiorPlan ? ['室内平面图', 'floor plan']
      : layout.island ? ['浮空岛地图', 'floating island map']
      : layout.districtFrame ? ['街区地图', 'district map']
      : waters.some(w => w?.kind === 'harbor') ? ['港湾街道图', 'harbor street map']
      : waters.some(w => w?.kind === 'canal') ? ['运河街道图', 'canal street map']
      : waters.some(w => w?.kind === 'river') ? ['滨河街道图', 'riverside street map']
      : ['聚落街道图', 'settlement street map'];
    sentences.push(locale === 'en'
      ? `${clockPrefix}${locationLabel} appears on the ${area[1]}.`
      : `${clockPrefix}${locationLabel}（${area[0]}）。`);
  } else if (locale === 'en') {
    sentences.push(`${clockPrefix}${locationLabel} ${formatControlClauseEn(control)}.`);
  } else {
    sentences.push(`${clockPrefix}${locationLabel}${formatControlClauseZh(control)}。`);
  }

  // 2. Sentence 2: Nearby Terrain Mutations + Nearby Routes
  const matchedMutations = evaluated.activeTerrainMutations
    .filter((m) => mutationMatchesLocation(m, resolvedRegionId, anchorCoord, radius))
    .slice(-3)
    .reverse();

  const matchedRoutes = evaluated.routes
    .map((r) => ({ route: r, ...routeMatchesLocation(r, resolvedPlaceId, anchorCoord, radius) }))
    .filter((entry) => entry.matched)
    .sort((a, b) => a.distance - b.distance)
    .slice(0, 3)
    .map((entry) => entry.route);

  const envClauses: string[] = [];
  if (matchedMutations.length > 0) {
    if (locale === 'en') {
      const items = matchedMutations.map((m) => {
        const opText = TERRAIN_OP_LABELS_EN[m.op] ?? 'terrain alteration';
        return m.label.trim().length > 0 ? `${opText} "${m.label.trim()}"` : opText;
      });
      envClauses.push(`Nearby terrain changes: ${items.join(', ')}`);
    } else {
      const items = matchedMutations.map((m) => {
        const opText = TERRAIN_OP_LABELS_ZH[m.op] ?? '地形改造';
        const trimmedLabel = m.label.trim();
        if (trimmedLabel.length === 0) return opText;
        return trimmedLabel.includes(opText) ? `「${trimmedLabel}」` : `${opText}「${trimmedLabel}」`;
      });
      envClauses.push(`附近存在${items.join('、')}`);
    }
  }

  if (matchedRoutes.length > 0) {
    if (locale === 'en') {
      const items = matchedRoutes.map((r) => {
        const kindLabel = ROUTE_KIND_LABELS_EN[r.kind];
        const statusLabel = formatRouteStatusEn(r);
        return `${r.name} (${kindLabel}, ${statusLabel})`;
      });
      envClauses.push(`Nearby routes: ${items.join(', ')}`);
    } else {
      const items = matchedRoutes.map((r) => {
        const kindLabel = ROUTE_KIND_LABELS_ZH[r.kind];
        const statusLabel = formatRouteStatusZh(r);
        return `${r.name}（${kindLabel}·${statusLabel}）`;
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
        a.tickLo - b.tickLo,
    )
    .slice(0, 3);

  if (matchedPins.length > 0) {
    if (locale === 'en') {
      const items = matchedPins.map((p) => `${PIN_KIND_LABELS_EN[p.kind]} "${p.title}"`);
      sentences.push(`Active developments: ${items.join(', ')}.`);
    } else {
      const items = matchedPins.map((p) => `${PIN_KIND_LABELS_ZH[p.kind]}「${p.title}」`);
      sentences.push(`当前正发生${items.join('、')}。`);
    }
  }

  return locale === 'en' ? sentences.join(' ') : sentences.join('');
}
