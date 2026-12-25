/**
 * World Map Studio — Blind-Play Anti-Spoiler Hard Gate (`src/bridge/spoilers.ts`)
 *
 * 100% pure TypeScript, zero React / DOM / browser dependencies.
 * Guarantees zero leakage of future-tick events, restricted/secret intelligence
 * (unless explicitly `playerVisible === true`), or already-reverted terrain mutations.
 * All identifiers are treated strictly as opaque strings.
 */

import type {
  MapActivityPin,
  MapFactionInfo,
  MapVisibility,
  RouteDelta,
  TerrainMutation,
  TerritoryControlDelta,
  WorldMapSnapshotAtTick,
} from './map-bridge-contract';

export interface SpoilerCheckableItem {
  tick?: number;
  tickLo?: number;
  tickHi?: number;
  revertedAtTick?: number;
  visibility?: MapVisibility;
  playerVisible?: boolean;
}

/**
 * Determines whether a temporal map item (terrain mutation, territory delta,
 * route delta, or activity pin) may be shown at `currentTick` under the given
 * `spoilers` policy.
 *
 * Rules:
 * 1. Already-reverted terrain mutations (`revertedAtTick <= currentTick`) are
 *    never considered active/visible at `currentTick`.
 * 2. When `spoilers === false` (blind-play mode):
 *    - Reject any item with `tick > currentTick` or `tickLo > currentTick`.
 *    - Reject any item whose `visibility` is neither `undefined` nor `'public'`
 *      unless `playerVisible === true`.
 */
export function isItemVisibleAtTick(
  item: SpoilerCheckableItem,
  currentTick: number,
  spoilers: boolean,
): boolean {
  // Reverted terrain mutations are no longer active once currentTick reaches revertedAtTick.
  if (item.revertedAtTick !== undefined && item.revertedAtTick <= currentTick) {
    return false;
  }

  if (spoilers) {
    return true;
  }

  // Blind-play future-tick hard wall
  if (item.tick !== undefined && item.tick > currentTick) {
    return false;
  }
  if (item.tickLo !== undefined && item.tickLo > currentTick) {
    return false;
  }

  // Blind-play visibility hard wall
  if (
    item.visibility !== undefined &&
    item.visibility !== 'public' &&
    item.playerVisible !== true
  ) {
    return false;
  }

  return true;
}

/**
 * Explicit helper checking whether a `TerrainMutation` is active at `currentTick`
 * under the specified spoiler policy (enforcing `tick <= currentTick`, reversion,
 * and visibility).
 */
export function isTerrainMutationActiveAtTick(
  mutation: TerrainMutation,
  currentTick: number,
  spoilers: boolean,
): boolean {
  if (mutation.tick > currentTick) {
    return false;
  }
  return isItemVisibleAtTick(mutation, currentTick, spoilers);
}

function cloneFaction(
  faction: MapFactionInfo,
  suppressedFutureRegions?: ReadonlySet<string>,
): MapFactionInfo {
  const copy: MapFactionInfo = {
    orgId: faction.orgId,
    name: faction.name,
  };
  if (faction.worldKey !== undefined) copy.worldKey = faction.worldKey;
  if (faction.color !== undefined) copy.color = faction.color;
  if (faction.scaleTier !== undefined) copy.scaleTier = faction.scaleTier;
  if (faction.scaleWeight !== undefined) copy.scaleWeight = faction.scaleWeight;
  if (faction.dissolved !== undefined) copy.dissolved = faction.dissolved;
  if (faction.territoryIds !== undefined) {
    copy.territoryIds =
      suppressedFutureRegions && suppressedFutureRegions.size > 0
        ? faction.territoryIds.filter((rid) => !suppressedFutureRegions.has(rid))
        : [...faction.territoryIds];
  }
  return copy;
}

function cloneTerrainMutation(
  mutation: TerrainMutation,
  currentTick: number,
  spoilers: boolean,
): TerrainMutation {
  const target: TerrainMutation['target'] = {};
  if (mutation.target.regionIds !== undefined) {
    target.regionIds = [...mutation.target.regionIds];
  }
  if (mutation.target.polygon !== undefined) {
    target.polygon = mutation.target.polygon.map((pt) => [pt[0], pt[1]]);
  }
  if (mutation.target.center !== undefined) {
    target.center = [mutation.target.center[0], mutation.target.center[1]];
  }
  if (mutation.target.radius !== undefined) {
    target.radius = mutation.target.radius;
  }

  const copy: TerrainMutation = {
    id: mutation.id,
    tick: mutation.tick,
    op: mutation.op,
    target,
    label: mutation.label,
  };
  // In blind-play mode, do not leak future revertedAtTick metadata.
  if (
    mutation.revertedAtTick !== undefined &&
    (spoilers || mutation.revertedAtTick <= currentTick)
  ) {
    copy.revertedAtTick = mutation.revertedAtTick;
  }
  if (mutation.worldKey !== undefined) copy.worldKey = mutation.worldKey;
  if (mutation.intensity !== undefined) copy.intensity = mutation.intensity;
  if (mutation.description !== undefined) copy.description = mutation.description;
  if (mutation.sourceOccurrenceId !== undefined) {
    copy.sourceOccurrenceId = mutation.sourceOccurrenceId;
  }
  if (mutation.sourceEventId !== undefined) copy.sourceEventId = mutation.sourceEventId;
  if (mutation.visibility !== undefined) copy.visibility = mutation.visibility;
  if (mutation.playerVisible !== undefined) copy.playerVisible = mutation.playerVisible;
  return copy;
}

function cloneTerritoryDelta(delta: TerritoryControlDelta): TerritoryControlDelta {
  const copy: TerritoryControlDelta = {
    id: delta.id,
    tick: delta.tick,
    regionId: delta.regionId,
    orgId: delta.orgId,
    controlKind: delta.controlKind,
  };
  if (delta.worldKey !== undefined) copy.worldKey = delta.worldKey;
  if (delta.contestedByOrgIds !== undefined) {
    copy.contestedByOrgIds = [...delta.contestedByOrgIds];
  }
  if (delta.sourceOccurrenceId !== undefined) {
    copy.sourceOccurrenceId = delta.sourceOccurrenceId;
  }
  if (delta.visibility !== undefined) copy.visibility = delta.visibility;
  if (delta.playerVisible !== undefined) copy.playerVisible = delta.playerVisible;
  return copy;
}

function cloneRouteDelta(route: RouteDelta): RouteDelta {
  const copy: RouteDelta = {
    id: route.id,
    routeId: route.routeId,
    tick: route.tick,
    kind: route.kind,
    name: route.name,
    waypoints: route.waypoints.map((wp) => {
      const wpCopy: RouteDelta['waypoints'][number] = {
        coord: [wp.coord[0], wp.coord[1]],
      };
      if (wp.placeId !== undefined) wpCopy.placeId = wp.placeId;
      if (wp.worldKey !== undefined) wpCopy.worldKey = wp.worldKey;
      return wpCopy;
    }),
    status: route.status,
  };
  if (route.worldKey !== undefined) copy.worldKey = route.worldKey;
  if (route.progress !== undefined) copy.progress = route.progress;
  if (route.controllerOrgId !== undefined) copy.controllerOrgId = route.controllerOrgId;
  if (route.sourceOccurrenceId !== undefined) {
    copy.sourceOccurrenceId = route.sourceOccurrenceId;
  }
  if (route.visibility !== undefined) copy.visibility = route.visibility;
  if (route.playerVisible !== undefined) copy.playerVisible = route.playerVisible;
  return copy;
}

function cloneActivityPin(pin: MapActivityPin): MapActivityPin {
  const copy: MapActivityPin = {
    pinId: pin.pinId,
    kind: pin.kind,
    title: pin.title,
    tickLo: pin.tickLo,
    tickHi: pin.tickHi,
  };
  if (pin.summary !== undefined) copy.summary = pin.summary;
  if (pin.worldKey !== undefined) copy.worldKey = pin.worldKey;
  if (pin.entityId !== undefined) copy.entityId = pin.entityId;
  if (pin.occurrenceId !== undefined) copy.occurrenceId = pin.occurrenceId;
  if (pin.packEventId !== undefined) copy.packEventId = pin.packEventId;
  if (pin.placeId !== undefined) copy.placeId = pin.placeId;
  if (pin.regionId !== undefined) copy.regionId = pin.regionId;
  if (pin.coord !== undefined) copy.coord = [pin.coord[0], pin.coord[1]];
  if (pin.importance !== undefined) copy.importance = pin.importance;
  if (pin.anchorClass !== undefined) copy.anchorClass = pin.anchorClass;
  if (pin.erosionStatus !== undefined) copy.erosionStatus = pin.erosionStatus;
  if (pin.visibility !== undefined) copy.visibility = pin.visibility;
  if (pin.playerVisible !== undefined) copy.playerVisible = pin.playerVisible;
  return copy;
}

/**
 * Produces a deep-cloned, spoiler-safe `WorldMapSnapshotAtTick` without mutating
 * the source snapshot. Every terrain mutation, territory delta, route delta, and
 * activity pin is gated by `isItemVisibleAtTick`.
 */
export function filterSnapshotForSpoilers(
  snapshot: WorldMapSnapshotAtTick,
  overrideTick?: number,
  overrideSpoilers?: boolean,
): WorldMapSnapshotAtTick {
  const currentTick = overrideTick ?? snapshot.tick;
  const effectiveSpoilers = overrideSpoilers ?? snapshot.spoilers;

  const filteredTerrainMutations: TerrainMutation[] = [];
  for (let i = 0; i < snapshot.terrainMutations.length; i++) {
    const mut = snapshot.terrainMutations[i];
    if (isItemVisibleAtTick(mut, currentTick, effectiveSpoilers)) {
      filteredTerrainMutations.push(
        cloneTerrainMutation(mut, currentTick, effectiveSpoilers),
      );
    }
  }

  const filteredTerritories: TerritoryControlDelta[] = [];
  for (let i = 0; i < snapshot.territories.length; i++) {
    const delta = snapshot.territories[i];
    if (isItemVisibleAtTick(delta, currentTick, effectiveSpoilers)) {
      filteredTerritories.push(cloneTerritoryDelta(delta));
    }
  }

  const filteredRoutes: RouteDelta[] = [];
  for (let i = 0; i < snapshot.routes.length; i++) {
    const route = snapshot.routes[i];
    if (isItemVisibleAtTick(route, currentTick, effectiveSpoilers)) {
      filteredRoutes.push(cloneRouteDelta(route));
    }
  }

  const filteredPins: MapActivityPin[] = [];
  for (let i = 0; i < snapshot.pins.length; i++) {
    const pin = snapshot.pins[i];
    if (isItemVisibleAtTick(pin, currentTick, effectiveSpoilers)) {
      filteredPins.push(cloneActivityPin(pin));
    }
  }

  // In blind-play mode (`spoilers === false`), prevent future-founded territory baselines
  // from leaking via `faction.territoryIds` when a region's earliest delta occurs at
  // `tick > currentTick` and grants ownership to that exact faction.
  const suppressedFutureRegionsByOrg = new Map<string, Set<string>>();
  if (!effectiveSpoilers) {
    const earliestDeltaByRegion = new Map<string, TerritoryControlDelta>();
    const hasPastOrPresentDelta = new Set<string>();
    for (let i = 0; i < snapshot.territories.length; i++) {
      const delta = snapshot.territories[i];
      if (delta.tick <= currentTick) {
        hasPastOrPresentDelta.add(delta.regionId);
        continue;
      }
      const prev = earliestDeltaByRegion.get(delta.regionId);
      if (!prev || delta.tick < prev.tick) {
        earliestDeltaByRegion.set(delta.regionId, delta);
      }
    }
    for (const [regionId, firstFutureDelta] of earliestDeltaByRegion.entries()) {
      if (hasPastOrPresentDelta.has(regionId) || firstFutureDelta.orgId === null) {
        continue;
      }
      let set = suppressedFutureRegionsByOrg.get(firstFutureDelta.orgId);
      if (!set) {
        set = new Set<string>();
        suppressedFutureRegionsByOrg.set(firstFutureDelta.orgId, set);
      }
      set.add(regionId);
    }
  }

  const out: WorldMapSnapshotAtTick = {
    tick: currentTick,
    clockTick: snapshot.clockTick,
    mode: snapshot.mode,
    spoilers: effectiveSpoilers,
    factions: snapshot.factions.map((f) =>
      cloneFaction(f, suppressedFutureRegionsByOrg.get(f.orgId)),
    ),
    terrainMutations: filteredTerrainMutations,
    territories: filteredTerritories,
    routes: filteredRoutes,
    pins: filteredPins,
  };
  if (snapshot.clockLabel !== undefined) out.clockLabel = snapshot.clockLabel;
  if (snapshot.branchId !== undefined) out.branchId = snapshot.branchId;
  if (snapshot.highlightedEntityIds !== undefined) {
    out.highlightedEntityIds = [...snapshot.highlightedEntityIds];
  }
  return out;
}
