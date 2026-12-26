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
  // Hard guard: reject non-finite currentTick or item tick fields so NaN/Infinity never bypasses the wall.
  if (!Number.isFinite(currentTick)) {
    return false;
  }
  if (item.tick !== undefined && !Number.isFinite(item.tick)) {
    return false;
  }
  if (item.tickLo !== undefined && !Number.isFinite(item.tickLo)) {
    return false;
  }
  if (item.tickHi !== undefined && !Number.isFinite(item.tickHi)) {
    return false;
  }
  if (item.revertedAtTick !== undefined && !Number.isFinite(item.revertedAtTick)) {
    return false;
  }

  // Reverted terrain mutations are no longer active once currentTick reaches revertedAtTick.
  if (item.revertedAtTick !== undefined && item.revertedAtTick <= currentTick) {
    return false;
  }

  // Future-tick wall applies consistently so active-state queries never leak future events.
  if (item.tick !== undefined && item.tick > currentTick) {
    return false;
  }
  if (item.tickLo !== undefined && item.tickLo > currentTick) {
    return false;
  }

  if (spoilers) {
    return true;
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
  return isItemVisibleAtTick(mutation, currentTick, spoilers);
}

export function cloneFactionForView(
  faction: MapFactionInfo,
  currentTick: number,
  spoilers: boolean,
  isBackwardScrub: boolean,
): MapFactionInfo {
  const copy: MapFactionInfo = {
    orgId: faction.orgId,
    name: faction.name,
  };
  if (faction.worldKey !== undefined) copy.worldKey = faction.worldKey;
  if (faction.color !== undefined) copy.color = faction.color;
  if (faction.scaleTier !== undefined) copy.scaleTier = faction.scaleTier;
  if (faction.scaleWeight !== undefined) copy.scaleWeight = faction.scaleWeight;
  if (faction.foundedAtTick !== undefined && (spoilers || faction.foundedAtTick <= currentTick)) {
    copy.foundedAtTick = faction.foundedAtTick;
  }
  // Never leak future dissolution in blind-play mode or when scrubbing backward before snapshot tick.
  if (faction.dissolved !== undefined) {
    if (faction.dissolvedAtTick !== undefined) {
      if (currentTick >= faction.dissolvedAtTick) {
        copy.dissolved = faction.dissolved;
        copy.dissolvedAtTick = faction.dissolvedAtTick;
      } else {
        copy.dissolved = false;
        if (spoilers) {
          copy.dissolvedAtTick = faction.dissolvedAtTick;
        }
      }
    } else if (!spoilers && isBackwardScrub && faction.dissolved === true) {
      copy.dissolved = false;
    } else {
      copy.dissolved = faction.dissolved;
    }
  }
  if (faction.territoryIds !== undefined) copy.territoryIds = [...faction.territoryIds];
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
  if (route.removed !== undefined) copy.removed = route.removed;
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

export interface SelectedVisibleSnapshot {
  tick: number;
  clockTick: number;
  clockLabel?: string;
  branchId?: string;
  mode: 'current' | 'pack';
  spoilers: boolean;
  isBackwardScrub: boolean;
  factions: MapFactionInfo[];
  terrainMutations: TerrainMutation[];
  territories: TerritoryControlDelta[];
  routes: RouteDelta[];
  pins: MapActivityPin[];
  highlightedEntityIds?: string[];
}

/**
 * Internal zero-deep-clone spoiler gate used by `evaluateWorldAtTick` and
 * `describeLocationAtTick`. Enforces the exact same finite-tick, reversion,
 * blind-play visibility, faction temporal, and highlight filtering rules as
 * `filterSnapshotForSpoilers` without redundantly cloning nested waypoint/polygon arrays.
 * Callers MUST treat the returned arrays and items as read-only.
 */
export function selectVisibleSnapshotItems(
  snapshot: WorldMapSnapshotAtTick,
  overrideTick?: number,
  overrideSpoilers?: boolean,
): SelectedVisibleSnapshot {
  const rawTick = overrideTick ?? snapshot.tick;
  const effectiveSpoilers = overrideSpoilers ?? snapshot.spoilers;
  const tickIsFinite = Number.isFinite(rawTick);
  const currentTick = tickIsFinite ? rawTick : 0;
  const isBackwardScrub =
    Number.isFinite(snapshot.tick) && tickIsFinite && currentTick < snapshot.tick;

  if (!tickIsFinite) {
    return {
      tick: 0,
      clockTick: 0,
      mode: snapshot.mode,
      spoilers: effectiveSpoilers,
      isBackwardScrub: false,
      factions: [],
      terrainMutations: [],
      territories: [],
      routes: [],
      pins: [],
    };
  }

  const trackIds = !effectiveSpoilers;
  let visibleEntityIds: Set<string> | null = null;
  let hiddenOnlyCandidateIds: Set<string> | null = null;
  const markVisible = (id: string) => {
    if (!trackIds) return;
    if (visibleEntityIds === null) visibleEntityIds = new Set<string>();
    visibleEntityIds.add(id);
  };
  const markHidden = (id: string) => {
    if (!trackIds) return;
    if (hiddenOnlyCandidateIds === null) hiddenOnlyCandidateIds = new Set<string>();
    hiddenOnlyCandidateIds.add(id);
  };
  const hasVisible = (id: string): boolean =>
    visibleEntityIds !== null && visibleEntityIds.has(id);
  const hasHidden = (id: string): boolean =>
    hiddenOnlyCandidateIds !== null && hiddenOnlyCandidateIds.has(id);

  const filteredTerrainMutations: TerrainMutation[] = [];
  const srcMuts = snapshot.terrainMutations;
  for (let i = 0; i < srcMuts.length; i++) {
    const mut = srcMuts[i];
    if (isItemVisibleAtTick(mut, currentTick, effectiveSpoilers)) {
      filteredTerrainMutations.push(mut);
      if (trackIds) {
        markVisible(mut.id);
        if (mut.sourceEventId) markVisible(mut.sourceEventId);
      }
    } else if (trackIds) {
      markHidden(mut.id);
      if (mut.sourceEventId) markHidden(mut.sourceEventId);
    }
  }

  const filteredTerritories: TerritoryControlDelta[] = [];
  const srcTerrs = snapshot.territories;
  for (let i = 0; i < srcTerrs.length; i++) {
    const delta = srcTerrs[i];
    if (isItemVisibleAtTick(delta, currentTick, effectiveSpoilers)) {
      filteredTerritories.push(delta);
      if (trackIds) {
        if (delta.orgId) markVisible(delta.orgId);
        if (delta.contestedByOrgIds) {
          for (let c = 0; c < delta.contestedByOrgIds.length; c++) {
            markVisible(delta.contestedByOrgIds[c]);
          }
        }
        markVisible(delta.regionId);
      }
    } else if (trackIds) {
      if (delta.orgId) markHidden(delta.orgId);
      if (delta.contestedByOrgIds) {
        for (let c = 0; c < delta.contestedByOrgIds.length; c++) {
          markHidden(delta.contestedByOrgIds[c]);
        }
      }
    }
  }

  const filteredRoutes: RouteDelta[] = [];
  const srcRoutes = snapshot.routes;
  for (let i = 0; i < srcRoutes.length; i++) {
    const route = srcRoutes[i];
    if (isItemVisibleAtTick(route, currentTick, effectiveSpoilers)) {
      filteredRoutes.push(route);
      if (trackIds) {
        markVisible(route.routeId);
        if (route.controllerOrgId) markVisible(route.controllerOrgId);
      }
    } else if (trackIds) {
      markHidden(route.routeId);
      if (route.controllerOrgId) markHidden(route.controllerOrgId);
    }
  }

  const filteredPins: MapActivityPin[] = [];
  const srcPins = snapshot.pins;
  for (let i = 0; i < srcPins.length; i++) {
    const pin = srcPins[i];
    if (isItemVisibleAtTick(pin, currentTick, effectiveSpoilers)) {
      filteredPins.push(pin);
      if (trackIds) {
        markVisible(pin.pinId);
        if (pin.entityId) markVisible(pin.entityId);
        if (pin.placeId) markVisible(pin.placeId);
        if (pin.occurrenceId) markVisible(pin.occurrenceId);
      }
    } else if (trackIds) {
      markHidden(pin.pinId);
      if (pin.entityId) markHidden(pin.entityId);
      if (pin.occurrenceId) markHidden(pin.occurrenceId);
    }
  }

  // Filter factions in blind-play mode: hide future-founded factions and factions referenced only by hidden/future items.
  const filteredFactions: MapFactionInfo[] = [];
  const srcFactions = snapshot.factions;
  for (let i = 0; i < srcFactions.length; i++) {
    const f = srcFactions[i];
    if (!effectiveSpoilers) {
      if (f.foundedAtTick !== undefined && (!Number.isFinite(f.foundedAtTick) || f.foundedAtTick > currentTick)) {
        markHidden(f.orgId);
        continue;
      }
      const hasBaselineTerritory = Array.isArray(f.territoryIds) && f.territoryIds.length > 0;
      const isReferencedVisibly = hasVisible(f.orgId);
      const isHiddenOnly = hasHidden(f.orgId) && !isReferencedVisibly;
      if (isHiddenOnly || (isBackwardScrub && !isReferencedVisibly && !hasBaselineTerritory && f.dissolved === true)) {
        continue;
      }
      if (!isReferencedVisibly && !hasBaselineTerritory && f.foundedAtTick === undefined) {
        // Unreferenced faction with no baseline territories — do not leak latent roster in blind-play
        markHidden(f.orgId);
        continue;
      }
    }
    filteredFactions.push(cloneFactionForView(f, currentTick, effectiveSpoilers, isBackwardScrub));
    markVisible(f.orgId);
  }

  // Strip any highlightedEntityIds belonging exclusively to hidden/future entities.
  let filteredHighlights: string[] | undefined;
  if (snapshot.highlightedEntityIds !== undefined) {
    if (effectiveSpoilers || hiddenOnlyCandidateIds === null) {
      filteredHighlights = [...snapshot.highlightedEntityIds];
    } else {
      filteredHighlights = snapshot.highlightedEntityIds.filter(
        (eid) => hasVisible(eid) || !hasHidden(eid),
      );
    }
  }

  const preserveClockMeta =
    effectiveSpoilers ||
    overrideTick === undefined ||
    overrideTick === snapshot.tick ||
    (Number.isFinite(snapshot.clockTick) && currentTick >= snapshot.clockTick);

  const out: SelectedVisibleSnapshot = {
    tick: currentTick,
    clockTick: preserveClockMeta ? snapshot.clockTick : currentTick,
    mode: snapshot.mode,
    spoilers: effectiveSpoilers,
    isBackwardScrub,
    factions: filteredFactions,
    terrainMutations: filteredTerrainMutations,
    territories: filteredTerritories,
    routes: filteredRoutes,
    pins: filteredPins,
  };
  if (preserveClockMeta && snapshot.clockLabel !== undefined) {
    out.clockLabel = snapshot.clockLabel;
  }
  if (snapshot.branchId !== undefined) out.branchId = snapshot.branchId;
  if (filteredHighlights !== undefined) {
    out.highlightedEntityIds = filteredHighlights;
  }
  return out;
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
  const sel = selectVisibleSnapshotItems(snapshot, overrideTick, overrideSpoilers);

  const out: WorldMapSnapshotAtTick = {
    tick: sel.tick,
    clockTick: sel.clockTick,
    mode: sel.mode,
    spoilers: sel.spoilers,
    factions: sel.factions,
    terrainMutations: sel.terrainMutations.map((mut) =>
      cloneTerrainMutation(mut, sel.tick, sel.spoilers),
    ),
    territories: sel.territories.map(cloneTerritoryDelta),
    routes: sel.routes.map(cloneRouteDelta),
    pins: sel.pins.map(cloneActivityPin),
  };
  if (sel.clockLabel !== undefined) out.clockLabel = sel.clockLabel;
  if (sel.branchId !== undefined) out.branchId = sel.branchId;
  if (sel.highlightedEntityIds !== undefined) {
    out.highlightedEntityIds = sel.highlightedEntityIds;
  }
  return out;
}
