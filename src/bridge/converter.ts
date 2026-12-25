/**
 * World Map Studio — Lossless Document <-> Bridge BaseMap / Snapshot Converter
 * (`src/bridge/converter.ts`)
 *
 * 100% pure TypeScript, zero React / DOM / browser dependencies.
 *
 * Bridges standalone `MapDocumentV1` / `RenderScene` with WorldLoom's
 * `BaseMapDocument` + `WorldMapSnapshotAtTick`:
 * - `mapDocumentToBaseMap`: packs Voronoi political realms, unclaimed land clusters,
 *   geographic zones, settlements, and the lossless `MapDocumentV1` recipe into a
 *   `BaseMapDocument` with stable opaque string IDs.
 * - `extractOrSynthesizeRegionPolygons`: reads embedded region polygons or synthesizes
 *   clean watertight Voronoi boundary polygons when an external `BaseMapDocument` has
 *   `geometry: null` or an unknown custom structure.
 * - `baseMapToMapDocument`: losslessly restores an embedded `MapDocumentV1` OR generates
 *   a complete, renderable `MapDocumentV1` for any external `BaseMapDocument`.
 * - `mapDocumentToSnapshotAtTick`: converts standalone document layers, timeline snapshots,
 *   and event logs into a full 4-layer `WorldMapSnapshotAtTick`.
 */

import { buildRenderScene, generateDocument } from '../engine/generator';
import {
  assembleMultiPolygon,
  chaikinSmoothClosed,
  closeRing,
  dist,
  ensurePositiveWinding,
  extractBoundaryRings,
  polygonCentroid,
} from '../engine/geometry';
import { deepClone } from '../engine/utils';
import type { RenderScene } from '../schema/engine-contract';
import {
  ALL_SETTLEMENT_KINDS,
  type MapDocumentV1,
  type RealmEntity,
  type RealmType,
  type RouteEntity,
  type SettlementEntity,
  type SettlementKind,
  type SingleWorldMutation,
  type TerrainModifyMutation,
  type ThemeId,
  type TimelineSnapshot,
  type Vec2,
} from '../schema/types';
import {
  BRIDGE_SCHEMA_VERSION,
  normalizeWorldKey,
  type BaseMapDocument,
  type BaseMapPlace,
  type BaseMapRegion,
  type BridgeRouteStatus,
  type MapActivityPin,
  type MapFactionInfo,
  type OrgScaleTier,
  type RouteDelta,
  type TerrainMutation,
  type TerrainMutationOp,
  type TerritoryControlDelta,
  type WorldMapSnapshotAtTick,
} from './map-bridge-contract';

/* -------------------------------------------------------------------------- */
/* 1. Embedded Studio Geometry Payload Types                                  */
/* -------------------------------------------------------------------------- */

export const WMS_BASE_MAP_GEOMETRY_KIND = 'wms-base-geometry/v1' as const;

export interface BaseMapRegionGeometry {
  regionId: string;
  name: string;
  center: [number, number];
  /** MultiPolygon: [polygonIdx][ringIdx][vertexIdx] with closed rings. */
  polygons: [number, number][][][];
  cellIds?: number[];
  realmId?: string | null;
  tags?: string[];
}

export interface WmsBaseMapGeometry {
  kind: typeof WMS_BASE_MAP_GEOMETRY_KIND;
  document: MapDocumentV1;
  regionGeometries: Record<string, BaseMapRegionGeometry>;
  realmToRegionIds: Record<string, string[]>;
  cellToRegionId: Record<string, string>;
}

export interface MapDocumentToBaseMapOptions {
  worldKey?: string;
  originTick?: number;
}

export interface BaseMapToMapDocumentOptions {
  themeId?: ThemeId;
  seed?: string;
  cellCount?: number;
}

export interface MapDocumentToSnapshotOptions {
  tick?: number;
  clockTick?: number;
  clockLabel?: string;
  branchId?: string;
  mode?: 'current' | 'pack';
  spoilers?: boolean;
  worldKey?: string;
  originTick?: number;
  tickStep?: number;
  baseMap?: BaseMapDocument;
}

export function isWmsBaseMapGeometry(geometry: unknown): geometry is WmsBaseMapGeometry {
  if (geometry === null || typeof geometry !== 'object' || Array.isArray(geometry)) {
    return false;
  }
  const rec = geometry as Record<string, unknown>;
  return (
    rec.kind === WMS_BASE_MAP_GEOMETRY_KIND &&
    typeof rec.document === 'object' &&
    rec.document !== null &&
    typeof rec.regionGeometries === 'object' &&
    rec.regionGeometries !== null
  );
}

/* -------------------------------------------------------------------------- */
/* 2. MapDocumentV1 -> BaseMapDocument                                        */
/* -------------------------------------------------------------------------- */

export function makeRealmRegionId(realmId: string): string {
  return `reg::realm::${realmId}`;
}

export function makeZoneRegionId(regionId: string): string {
  return `reg::zone::${regionId}`;
}

function lineStringToBufferPolygon(
  points: readonly Vec2[],
  width: number,
  height: number,
): [number, number][][][] {
  if (points.length === 0) return [];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of points) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  const pad = 16;
  const x0 = Math.max(0, minX - pad);
  const y0 = Math.max(0, minY - pad);
  const x1 = Math.min(width, maxX + pad);
  const y1 = Math.min(height, maxY + pad);
  return [
    [
      [
        [x0, y0],
        [x1, y0],
        [x1, y1],
        [x0, y1],
        [x0, y0],
      ],
    ],
  ];
}

function clonePolygons(polygons: readonly Vec2[][][]): [number, number][][][] {
  return polygons.map((poly) =>
    poly.map((ring) => closeRing(ring).map((pt) => [pt[0], pt[1]] as [number, number])),
  );
}

/**
 * Converts a standalone `MapDocumentV1` (and optional pre-built `RenderScene`)
 * into a WorldLoom-compatible `BaseMapDocument` (v1.0.0).
 *
 * Preserves:
 * - Every realm territory as a stable opaque `regionId` (`reg::realm::<id>`) with stitched polygons
 * - Significant unclaimed land clusters (`reg::cell::wild_<n>`)
 * - Geographic zones (`reg::zone::<id>`)
 * - Every settlement as a `BaseMapPlace` preserving its exact opaque `placeId`
 * - Complete `MapDocumentV1` recipe inside `geometry` for 100% lossless round-trip
 */
export function mapDocumentToBaseMap(
  doc: MapDocumentV1,
  sceneInput?: RenderScene,
  options?: MapDocumentToBaseMapOptions,
): BaseMapDocument {
  const scene = sceneInput ?? buildRenderScene(doc);
  const originTick = options?.originTick ?? 0;
  const width = doc.coordinateSystem.width;
  const height = doc.coordinateSystem.height;

  const regions: BaseMapRegion[] = [];
  const regionGeometries: Record<string, BaseMapRegionGeometry> = {};
  const realmToRegionIds: Record<string, string[]> = {};
  const cellToRegionId: Record<string, string> = {};

  // 1. Political realm territories
  for (let i = 0; i < scene.realms.length; i++) {
    const realm = scene.realms[i];
    const regionId = makeRealmRegionId(realm.id);
    const center: [number, number] = [realm.labelAnchor[0], realm.labelAnchor[1]];
    const tags = ['realm', realm.type];
    const polygons = clonePolygons(realm.polygons);

    regions.push({
      regionId,
      name: realm.name,
      center,
      tags,
    });
    regionGeometries[regionId] = {
      regionId,
      name: realm.name,
      center: [center[0], center[1]],
      polygons,
      cellIds: [...realm.cellIds],
      realmId: realm.id,
      tags: [...tags],
    };
    realmToRegionIds[realm.id] = [regionId];
    for (let c = 0; c < realm.cellIds.length; c++) {
      cellToRegionId[String(realm.cellIds[c])] = regionId;
    }
  }

  // 1b. Preserve historically dissolved or future-era realms from timeline snapshots so
  //     scrubbing to any earlier or later tick has full region geometry in baseMap.regions.
  const allSnapshots: TimelineSnapshot[] = [doc.timeline.base, ...doc.timeline.snapshots];
  for (let s = 0; s < allSnapshots.length; s++) {
    const snap = allSnapshots[s];
    const missingRealms = snap.state.layers.realms.filter(
      (r) => !regionGeometries[makeRealmRegionId(r.id)],
    );
    if (missingRealms.length === 0) continue;

    const snapDoc: MapDocumentV1 = {
      ...doc,
      overrides: snap.state.overrides,
      layers: snap.state.layers,
    };
    const snapScene = buildRenderScene(snapDoc);
    const snapSceneRealmById = new Map(snapScene.realms.map((r) => [r.id, r]));

    for (let m = 0; m < missingRealms.length; m++) {
      const realm = missingRealms[m];
      const regionId = makeRealmRegionId(realm.id);
      if (regionGeometries[regionId]) continue;

      const rendered = snapSceneRealmById.get(realm.id);
      const center: [number, number] = rendered
        ? [rendered.labelAnchor[0], rendered.labelAnchor[1]]
        : [realm.labelAnchor[0], realm.labelAnchor[1]];
      const tags = ['realm', realm.type, 'historical'];
      let polygons: [number, number][][][];
      if (rendered && rendered.polygons.length > 0) {
        polygons = clonePolygons(rendered.polygons);
      } else if (realm.geometry) {
        polygons =
          realm.geometry.type === 'Polygon'
            ? clonePolygons([realm.geometry.coordinates])
            : clonePolygons(realm.geometry.coordinates);
      } else {
        polygons = [];
      }

      regions.push({
        regionId,
        name: realm.name,
        center,
        tags,
      });
      regionGeometries[regionId] = {
        regionId,
        name: realm.name,
        center: [center[0], center[1]],
        polygons,
        cellIds: rendered ? [...rendered.cellIds] : [],
        realmId: realm.id,
        tags: [...tags],
      };
      realmToRegionIds[realm.id] = [regionId];
    }
  }

  // 2. Unclaimed land cell connected components (ensures unclaimed areas are addressable regions)
  const visitedUnclaimed = new Uint8Array(scene.cells.length);
  const unclaimedClusters: number[][] = [];
  for (let i = 0; i < scene.cells.length; i++) {
    const cell = scene.cells[i];
    if (!cell.isLand || cell.realmId !== null || visitedUnclaimed[i] === 1) continue;
    const comp: number[] = [];
    const stack: number[] = [i];
    visitedUnclaimed[i] = 1;
    while (stack.length > 0) {
      const curr = stack.pop()!;
      comp.push(curr);
      const nbs = scene.mesh.cellNeighbors[curr];
      for (let j = 0; j < nbs.length; j++) {
        const nb = nbs[j];
        if (
          visitedUnclaimed[nb] === 0 &&
          scene.cells[nb]?.isLand &&
          scene.cells[nb].realmId === null
        ) {
          visitedUnclaimed[nb] = 1;
          stack.push(nb);
        }
      }
    }
    if (comp.length >= 4) {
      unclaimedClusters.push(comp);
    }
  }

  unclaimedClusters.sort((a, b) => b.length - a.length);
  for (let idx = 0; idx < unclaimedClusters.length; idx++) {
    const comp = unclaimedClusters[idx];
    const boundary = extractBoundaryRings(comp, scene.mesh.cellPolygons);
    const smoothedOuters = boundary.outerRings
      .map((ring) => chaikinSmoothClosed(ring, 1, width, height))
      .filter((ring) => ring.length >= 4);
    const smoothedHoles = boundary.holeRings
      .map((ring) => chaikinSmoothClosed(ring, 1, width, height))
      .filter((ring) => ring.length >= 4);
    const multiPoly = assembleMultiPolygon(smoothedOuters, smoothedHoles);
    if (multiPoly.length === 0) continue;

    let sx = 0;
    let sy = 0;
    for (let k = 0; k < comp.length; k++) {
      const pt = scene.mesh.cellCenters[comp[k]];
      sx += pt[0];
      sy += pt[1];
    }
    const center: [number, number] = [sx / comp.length, sy / comp.length];
    const regionId = `reg::cell::wild_${idx}`;
    const name = unclaimedClusters.length === 1 ? '无主荒原' : `无主荒原 ${idx + 1}`;
    const tags = ['unclaimed', 'wilderness'];

    regions.push({ regionId, name, center, tags });
    regionGeometries[regionId] = {
      regionId,
      name,
      center: [center[0], center[1]],
      polygons: clonePolygons(multiPoly),
      cellIds: [...comp],
      realmId: null,
      tags: [...tags],
    };
    for (let k = 0; k < comp.length; k++) {
      cellToRegionId[String(comp[k])] = regionId;
    }
  }

  // 3. Natural geographic regions
  for (let i = 0; i < doc.layers.regions.length; i++) {
    const reg = doc.layers.regions[i];
    const regionId = makeZoneRegionId(reg.id);
    const center: [number, number] = [reg.labelAnchor[0], reg.labelAnchor[1]];
    const tags = ['zone', reg.kind];

    let polygons: [number, number][][][];
    if (reg.geometry.type === 'Polygon') {
      polygons = clonePolygons([reg.geometry.coordinates]);
    } else if (reg.geometry.type === 'MultiPolygon') {
      polygons = clonePolygons(reg.geometry.coordinates);
    } else {
      polygons = lineStringToBufferPolygon(reg.geometry.coordinates, width, height);
    }

    regions.push({ regionId, name: reg.name, center, tags });
    regionGeometries[regionId] = {
      regionId,
      name: reg.name,
      center: [center[0], center[1]],
      polygons,
      tags: [...tags],
    };
  }

  // 4. Settlements -> BaseMapPlace[]
  const places: BaseMapPlace[] = doc.layers.settlements.map((s) => {
    let regionId: string | undefined;
    if (s.realmId) {
      const candidate = makeRealmRegionId(s.realmId);
      if (regionGeometries[candidate]) {
        regionId = candidate;
      }
    }
    if (regionId === undefined) {
      const cid = scene.mesh.findCell(s.position[0], s.position[1]);
      if (cid >= 0 && cellToRegionId[String(cid)]) {
        regionId = cellToRegionId[String(cid)];
      }
    }
    if (regionId === undefined && regions.length > 0) {
      let bestId = regions[0].regionId;
      let bestDist = Infinity;
      for (let r = 0; r < regions.length; r++) {
        const d = dist(s.position, regions[r].center);
        if (d < bestDist) {
          bestDist = d;
          bestId = regions[r].regionId;
        }
      }
      regionId = bestId;
    }

    const place: BaseMapPlace = {
      placeId: s.id,
      name: s.name,
      coord: [s.position[0], s.position[1]],
      kind: s.kind,
    };
    if (regionId !== undefined) {
      place.regionId = regionId;
    }
    return place;
  });

  const geometry: WmsBaseMapGeometry = {
    kind: WMS_BASE_MAP_GEOMETRY_KIND,
    document: deepClone(doc),
    regionGeometries,
    realmToRegionIds,
    cellToRegionId,
  };

  const baseMap: BaseMapDocument = {
    schemaVersion: BRIDGE_SCHEMA_VERSION,
    mapId: doc.meta.id,
    title: doc.meta.title,
    originTick,
    bounds: { width, height },
    geometry,
    regions,
    places,
  };
  if (options?.worldKey !== undefined) {
    baseMap.worldKey = options.worldKey;
  }
  return baseMap;
}

/* -------------------------------------------------------------------------- */
/* 3. Voronoi Fallback Geometry Synthesis & BaseMap -> MapDocumentV1          */
/* -------------------------------------------------------------------------- */

function clipPolygonByHalfPlane(
  polygon: readonly [number, number][],
  midX: number,
  midY: number,
  nx: number,
  ny: number,
): [number, number][] {
  if (polygon.length < 3) return [];
  const out: [number, number][] = [];
  const evalPt = (p: [number, number]) => (p[0] - midX) * nx + (p[1] - midY) * ny;

  let prev = polygon[polygon.length - 1];
  let prevVal = evalPt(prev);
  let prevIn = prevVal <= 1e-9;

  for (let i = 0; i < polygon.length; i++) {
    const curr = polygon[i];
    const currVal = evalPt(curr);
    const currIn = currVal <= 1e-9;

    if (currIn) {
      if (!prevIn) {
        const denom = currVal - prevVal;
        const t = Math.abs(denom) < 1e-12 ? 0 : -prevVal / denom;
        out.push([
          prev[0] + t * (curr[0] - prev[0]),
          prev[1] + t * (curr[1] - prev[1]),
        ]);
      }
      out.push([curr[0], curr[1]]);
    } else if (prevIn) {
      const denom = currVal - prevVal;
      const t = Math.abs(denom) < 1e-12 ? 0 : -prevVal / denom;
      out.push([
        prev[0] + t * (curr[0] - prev[0]),
        prev[1] + t * (curr[1] - prev[1]),
      ]);
    }

    prev = curr;
    prevVal = currVal;
    prevIn = currIn;
  }

  // Deduplicate near-coincident vertices
  const deduped: [number, number][] = [];
  for (let i = 0; i < out.length; i++) {
    const pt = out[i];
    const prevPt = deduped[deduped.length - 1];
    if (!prevPt || Math.hypot(pt[0] - prevPt[0], pt[1] - prevPt[1]) > 1e-5) {
      deduped.push(pt);
    }
  }
  if (deduped.length > 1) {
    const first = deduped[0];
    const last = deduped[deduped.length - 1];
    if (Math.hypot(first[0] - last[0], first[1] - last[1]) <= 1e-5) {
      deduped.pop();
    }
  }
  return deduped;
}

/**
 * Extracts materialized region polygons from `baseMap.geometry` when present, OR
 * deterministically synthesizes clean, watertight Voronoi polygons clipped to
 * `baseMap.bounds` from `baseMap.regions` centers when `geometry` is `null` or
 * an unknown external format.
 */
export function extractOrSynthesizeRegionPolygons(
  baseMap: BaseMapDocument,
): Record<string, BaseMapRegionGeometry> {
  const result: Record<string, BaseMapRegionGeometry> = {};
  const { width, height } = baseMap.bounds;

  if (isWmsBaseMapGeometry(baseMap.geometry)) {
    const stored = baseMap.geometry.regionGeometries;
    for (const rid of Object.keys(stored)) {
      const entry = stored[rid];
      if (!entry) continue;
      const copy: BaseMapRegionGeometry = {
        regionId: entry.regionId,
        name: entry.name,
        center: [entry.center[0], entry.center[1]],
        polygons: clonePolygons(entry.polygons),
      };
      if (entry.cellIds !== undefined) copy.cellIds = [...entry.cellIds];
      if (entry.realmId !== undefined) copy.realmId = entry.realmId;
      if (entry.tags !== undefined) copy.tags = [...entry.tags];
      result[rid] = copy;
    }

    const allCovered = baseMap.regions.every((r) => result[r.regionId] !== undefined);
    if (allCovered) {
      return result;
    }
  }

  const regions = baseMap.regions;
  const n = regions.length;
  if (n === 0) {
    return result;
  }

  // Deterministic micro-perturbation for exact duplicate centers so every region gets a non-empty cell
  const sites: [number, number][] = regions.map((r, idx) => {
    const x = Math.max(0, Math.min(width, r.center[0]));
    const y = Math.max(0, Math.min(height, r.center[1]));
    for (let prev = 0; prev < idx; prev++) {
      if (Math.hypot(x - regions[prev].center[0], y - regions[prev].center[1]) < 1e-4) {
        const angle = (idx * 2.399963229728653) % (Math.PI * 2);
        return [
          Math.max(0.01, Math.min(width - 0.01, x + Math.cos(angle) * 0.05)),
          Math.max(0.01, Math.min(height - 0.01, y + Math.sin(angle) * 0.05)),
        ];
      }
    }
    return [x, y];
  });

  const maxClipNeighbors = 48;
  for (let i = 0; i < n; i++) {
    const reg = regions[i];
    if (result[reg.regionId]) continue;

    let poly: [number, number][] = [
      [0, 0],
      [width, 0],
      [width, height],
      [0, height],
    ];

    const siteA = sites[i];
    let neighborIndices: number[];
    if (n - 1 <= maxClipNeighbors) {
      neighborIndices = [];
      for (let j = 0; j < n; j++) {
        if (j !== i) neighborIndices.push(j);
      }
    } else {
      const scored: Array<{ j: number; d2: number }> = [];
      for (let j = 0; j < n; j++) {
        if (j === i) continue;
        const dx = sites[j][0] - siteA[0];
        const dy = sites[j][1] - siteA[1];
        scored.push({ j, d2: dx * dx + dy * dy });
      }
      scored.sort((a, b) => a.d2 - b.d2);
      neighborIndices = scored.slice(0, maxClipNeighbors).map((s) => s.j);
    }

    for (let k = 0; k < neighborIndices.length; k++) {
      const siteB = sites[neighborIndices[k]];
      const dx = siteB[0] - siteA[0];
      const dy = siteB[1] - siteA[1];
      if (dx * dx + dy * dy < 1e-10) continue;
      const midX = (siteA[0] + siteB[0]) * 0.5;
      const midY = (siteA[1] + siteB[1]) * 0.5;
      poly = clipPolygonByHalfPlane(poly, midX, midY, dx, dy);
      if (poly.length < 3) break;
    }

    const normalized = poly.length >= 3 ? closeRing(ensurePositiveWinding(poly)) : [];
    const polygons: [number, number][][][] =
      normalized.length >= 4
        ? [[normalized.map((pt) => [pt[0], pt[1]] as [number, number])]]
        : [];

    const entry: BaseMapRegionGeometry = {
      regionId: reg.regionId,
      name: reg.name,
      center:
        normalized.length >= 4
          ? polygonCentroid(normalized)
          : [reg.center[0], reg.center[1]],
      polygons,
    };
    if (reg.tags !== undefined) entry.tags = [...reg.tags];
    result[reg.regionId] = entry;
  }

  return result;
}

const VALID_SETTLEMENT_KIND_SET: ReadonlySet<string> = new Set(ALL_SETTLEMENT_KINDS);

function normalizeSettlementKind(kind?: string): SettlementKind {
  if (kind && VALID_SETTLEMENT_KIND_SET.has(kind)) {
    return kind as SettlementKind;
  }
  return 'town';
}

/**
 * Converts any `BaseMapDocument` into a valid, renderable `MapDocumentV1`:
 * - If `baseMap.geometry` embeds a `WmsBaseMapGeometry`, returns a lossless deep clone
 *   of the original `MapDocumentV1` (with synced `mapId`/`title`).
 * - If `baseMap.geometry` is `null` or an unknown external format, synthesizes a full
 *   `MapDocumentV1` with deterministic terrain + clean Voronoi regions + all external places.
 */
export function baseMapToMapDocument(
  baseMap: BaseMapDocument,
  options?: BaseMapToMapDocumentOptions,
): MapDocumentV1 {
  if (isWmsBaseMapGeometry(baseMap.geometry)) {
    const restored = deepClone(baseMap.geometry.document);
    restored.meta.id = baseMap.mapId;
    restored.meta.title = baseMap.title;
    if (options?.themeId !== undefined) {
      restored.view.themeId = options.themeId;
    }

    // Merge host-added or host-updated `baseMap.places` into `restored.layers.settlements`
    // while preserving all original studio realms, provinces, routes, wms.* extensions,
    // zLayers, and metric/imperial coordinateSystem.scale losslessly.
    const validRealmIds = new Set(restored.layers.realms.map((r) => r.id));
    const regionToRealmId = new Map<string, string>();
    const storedRegions = baseMap.geometry.regionGeometries;
    for (const rid of Object.keys(storedRegions)) {
      const entry = storedRegions[rid];
      if (entry?.realmId && validRealmIds.has(entry.realmId)) {
        regionToRealmId.set(rid, entry.realmId);
      }
    }
    if (baseMap.geometry.realmToRegionIds) {
      for (const [realmId, rids] of Object.entries(baseMap.geometry.realmToRegionIds)) {
        if (!validRealmIds.has(realmId) || !Array.isArray(rids)) continue;
        for (const rid of rids) {
          if (!regionToRealmId.has(rid)) {
            regionToRealmId.set(rid, realmId);
          }
        }
      }
    }

    const settlementById = new Map<string, SettlementEntity>();
    for (let i = 0; i < restored.layers.settlements.length; i++) {
      const s = restored.layers.settlements[i];
      settlementById.set(s.id, s);
    }

    for (let i = 0; i < baseMap.places.length; i++) {
      const place = baseMap.places[i];
      const existing = settlementById.get(place.placeId);
      const mappedRealmId =
        place.regionId !== undefined ? (regionToRealmId.get(place.regionId) ?? null) : null;

      if (existing) {
        existing.name = place.name;
        existing.position = [place.coord[0], place.coord[1]];
        if (place.kind !== undefined && VALID_SETTLEMENT_KIND_SET.has(place.kind)) {
          existing.kind = place.kind as SettlementKind;
        }
        if (place.regionId !== undefined && mappedRealmId !== null) {
          existing.realmId = mappedRealmId;
        }
      } else {
        const kind = normalizeSettlementKind(place.kind);
        const added: SettlementEntity = {
          id: place.placeId,
          name: place.name,
          kind,
          status: kind === 'ruin' ? 'ruined' : 'thriving',
          position: [place.coord[0], place.coord[1]],
          realmId: mappedRealmId,
          importance: kind === 'capital' ? 5 : kind === 'city' ? 4 : 3,
          source: 'manual',
        };
        restored.layers.settlements.push(added);
        settlementById.set(added.id, added);
      }
    }

    return restored;
  }

  const seed = options?.seed ?? `bridge:${baseMap.mapId}:${normalizeWorldKey(baseMap.worldKey)}`;
  const cellCount = options?.cellCount ?? 1200;
  const doc = generateDocument(
    seed,
    {
      cellCount,
      realmCount: 0,
      settlementDensity: 0,
    },
    {
      title: baseMap.title,
      themeId: options?.themeId ?? 'parchment-fantasy',
    },
  );

  doc.meta.id = baseMap.mapId;
  doc.meta.title = baseMap.title;
  doc.coordinateSystem.width = baseMap.bounds.width;
  doc.coordinateSystem.height = baseMap.bounds.height;
  doc.view.viewport.center = [baseMap.bounds.width * 0.5, baseMap.bounds.height * 0.5];

  const regionPolys = extractOrSynthesizeRegionPolygons(baseMap);
  doc.layers.regions = baseMap.regions
    .map((reg) => {
      const geom = regionPolys[reg.regionId];
      if (!geom || geom.polygons.length === 0) return null;
      const firstPoly = geom.polygons[0];
      return {
        id: reg.regionId,
        name: reg.name,
        kind: 'region' as const,
        labelAnchor: [reg.center[0], reg.center[1]] as Vec2,
        geometry: {
          type: 'Polygon' as const,
          coordinates: firstPoly.map((ring) => ring.map((pt) => [pt[0], pt[1]] as Vec2)),
        },
        source: 'manual' as const,
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);

  doc.layers.settlements = baseMap.places.map((place) => {
    const kind = normalizeSettlementKind(place.kind);
    return {
      id: place.placeId,
      name: place.name,
      kind,
      status: kind === 'ruin' ? 'ruined' : 'thriving',
      position: [place.coord[0], place.coord[1]] as Vec2,
      realmId: null,
      importance: kind === 'capital' ? 5 : kind === 'city' ? 4 : 3,
      source: 'manual' as const,
    };
  });

  doc.layers.realms = [];
  doc.layers.routes = [];
  doc.layers.annotations = [];

  doc.timeline.base.state = {
    overrides: deepClone(doc.overrides),
    layers: deepClone(doc.layers),
  };
  doc.timeline.snapshots = [];
  doc.timeline.activeSnapshotId = 'base';
  doc.timeline.eventLog = [];

  return doc;
}

/* -------------------------------------------------------------------------- */
/* 4. MapDocumentV1 -> WorldMapSnapshotAtTick                                 */
/* -------------------------------------------------------------------------- */

function inferScaleTier(type: RealmType, areaRatio: number): OrgScaleTier {
  if (type === 'empire' || areaRatio >= 0.35) return 'continental';
  if (type === 'kingdom' || type === 'republic' || type === 'federation' || areaRatio >= 0.14) {
    return 'regional';
  }
  if (type === 'city_state' || type === 'guild' || type === 'order') return 'local';
  return 'nascent';
}

function mapStudioRouteStatus(status: RouteEntity['status']): BridgeRouteStatus {
  switch (status) {
    case 'active':
      return 'active';
    case 'building':
      return 'building';
    case 'disrupted':
      return 'damaged';
  }
}

function mapTerrainModifyOp(mut: TerrainModifyMutation): TerrainMutationOp {
  switch (mut.mode) {
    case 'raise':
      return 'uplift';
    case 'lower':
      return (mut.delta ?? 0.12) >= 0.25 ? 'crater' : 'flood';
    case 'set_biome':
      return 'biome_change';
    case 'set_elevation':
    case 'smooth':
      return 'terraforming';
  }
}

function extractTerrainMutationsFromEventLog(
  doc: MapDocumentV1,
  snapshotTickById: ReadonlyMap<string, number>,
  fallbackTick: number,
  worldKey?: string,
): TerrainMutation[] {
  const result: TerrainMutation[] = [];
  const collectSingle = (
    single: SingleWorldMutation,
    entryId: string,
    summary: string,
    tick: number,
    subIdx: number,
  ) => {
    if (single.type !== 'terrain:modify') return;
    const target: TerrainMutation['target'] = {};
    if (single.center) {
      target.center = [single.center[0], single.center[1]];
    }
    if (single.radius !== undefined) {
      target.radius = single.radius;
    }
    const item: TerrainMutation = {
      id: `mut::${entryId}::${subIdx}`,
      tick,
      op: mapTerrainModifyOp(single),
      target,
      intensity:
        single.delta !== undefined
          ? Math.min(1, Math.max(0.1, Math.abs(single.delta) * 2))
          : 0.7,
      label: single.reason?.trim() || summary || '地形变迁',
      sourceEventId: entryId,
      visibility: 'public',
      playerVisible: true,
    };
    if (worldKey !== undefined) {
      item.worldKey = worldKey;
    }
    result.push(item);
  };

  for (let i = 0; i < doc.timeline.eventLog.length; i++) {
    const entry = doc.timeline.eventLog[i];
    const tick =
      entry.snapshotId && snapshotTickById.has(entry.snapshotId)
        ? snapshotTickById.get(entry.snapshotId)!
        : fallbackTick;
    if (entry.mutation.type === 'world:batch') {
      for (let m = 0; m < entry.mutation.mutations.length; m++) {
        collectSingle(entry.mutation.mutations[m], entry.id, entry.summary, tick, m);
      }
    } else {
      collectSingle(entry.mutation, entry.id, entry.summary, tick, 0);
    }
  }
  return result;
}

/**
 * Converts a standalone `MapDocumentV1` (including its realms, routes, annotations,
 * timeline snapshots, and terrain event logs) into a `WorldMapSnapshotAtTick`.
 */
export function mapDocumentToSnapshotAtTick(
  doc: MapDocumentV1,
  sceneInput?: RenderScene,
  options?: MapDocumentToSnapshotOptions,
): WorldMapSnapshotAtTick {
  const scene = sceneInput ?? buildRenderScene(doc);
  const originTick = options?.originTick ?? 0;
  const tickStep = options?.tickStep ?? 100;
  const worldKey = options?.worldKey;

  const orderedSnapshots: TimelineSnapshot[] = [
    doc.timeline.base,
    ...doc.timeline.snapshots,
  ];
  const snapshotTickById = new Map<string, number>();
  let activeSnapshotIdx = 0;

  for (let i = 0; i < orderedSnapshots.length; i++) {
    const snap = orderedSnapshots[i];
    const snapTick = originTick + i * tickStep;
    snapshotTickById.set(snap.id, snapTick);
    if (snap.id === doc.timeline.activeSnapshotId) {
      activeSnapshotIdx = i;
    }
  }

  const activeSnap = orderedSnapshots[activeSnapshotIdx];
  const computedTick = originTick + activeSnapshotIdx * tickStep;
  const maxSnapTick = originTick + (orderedSnapshots.length - 1) * tickStep;
  const tick = options?.tick ?? computedTick;
  const clockTick = options?.clockTick ?? Math.max(tick, maxSnapTick);
  const clockLabel =
    options?.clockLabel ??
    (activeSnap?.era && activeSnap.era.trim().length > 0
      ? `${activeSnap.era} · ${activeSnap.label}`
      : activeSnap?.label);

  // Reconcile unsaved live edits in `doc.layers` onto the active snapshot tick so
  // `baseMap` and `snapshot` never suffer split-brain across multi-snapshot exports.
  const timelineStates: Array<{
    tick: number;
    suffix: string;
    layers: MapDocumentV1['layers'];
  }> = orderedSnapshots.map((snap, idx) => ({
    tick: originTick + idx * tickStep,
    suffix: orderedSnapshots.length === 1 ? 'current' : snap.id,
    layers: idx === activeSnapshotIdx ? doc.layers : snap.state.layers,
  }));

  const baseLayers = timelineStates[0].layers;
  const baseRealmIds = new Set<string>(baseLayers.realms.map((r) => r.id));

  // Build faction roster across current + historical snapshots (mark vanished realms dissolved).
  // CRITICAL blind-play invariant: `territoryIds` ONLY reflects ownership at `originTick` (`baseLayers`)
  // so future-founded realms NEVER leak as `sovereign` at `tick = 0` when `spoilers: false`.
  const totalRealmArea = Math.max(
    1,
    scene.realms.reduce((sum, r) => sum + r.area, 0),
  );
  const areaByRealmId = new Map<string, number>();
  for (let i = 0; i < scene.realms.length; i++) {
    areaByRealmId.set(scene.realms[i].id, scene.realms[i].area);
  }

  const currentRealmIds = new Set<string>(doc.layers.realms.map((r) => r.id));
  const factionById = new Map<string, MapFactionInfo>();

  const upsertFaction = (realm: RealmEntity, dissolved: boolean) => {
    const areaRatio = (areaByRealmId.get(realm.id) ?? 0) / totalRealmArea;
    const regionId = makeRealmRegionId(realm.id);
    const info: MapFactionInfo = {
      orgId: realm.id,
      name: realm.name,
      color: realm.color,
      scaleTier: inferScaleTier(realm.type, areaRatio),
      scaleWeight: Number(areaRatio.toFixed(4)),
      dissolved,
      territoryIds: baseRealmIds.has(realm.id) ? [regionId] : [],
    };
    if (worldKey !== undefined) {
      info.worldKey = worldKey;
    }
    factionById.set(realm.id, info);
  };

  for (let s = 0; s < timelineStates.length; s++) {
    const snapRealms = timelineStates[s].layers.realms;
    for (let r = 0; r < snapRealms.length; r++) {
      const realm = snapRealms[r];
      if (!currentRealmIds.has(realm.id) && !factionById.has(realm.id)) {
        upsertFaction(realm, true);
      }
    }
  }
  for (let r = 0; r < doc.layers.realms.length; r++) {
    upsertFaction(doc.layers.realms[r], false);
  }

  // Emit territory control deltas (with explicit unclaimed baselines & dissolution clears)
  // and route deltas (with explicit `abandoned` tombstones for deleted routes).
  const territories: TerritoryControlDelta[] = [];
  const routes: RouteDelta[] = [];

  const allRealmIds = new Set<string>();
  for (let s = 0; s < timelineStates.length; s++) {
    for (const realm of timelineStates[s].layers.realms) {
      allRealmIds.add(realm.id);
    }
  }

  const buildRouteWaypoints = (route: RouteEntity): RouteDelta['waypoints'] =>
    route.waypoints.map((pt, idx) => {
      const wp: RouteDelta['waypoints'][number] = {
        coord: [pt[0], pt[1]],
      };
      if (idx === 0 && route.fromId) {
        wp.placeId = route.fromId;
      } else if (idx === route.waypoints.length - 1 && route.toId) {
        wp.placeId = route.toId;
      }
      if (worldKey !== undefined) {
        wp.worldKey = worldKey;
      }
      return wp;
    });

  let prevRealmIds = new Set<string>();
  let prevRoutesById = new Map<string, RouteEntity>();

  for (let s = 0; s < timelineStates.length; s++) {
    const { tick: stateTick, suffix, layers } = timelineStates[s];
    const currRealmIds = new Set<string>();

    for (let r = 0; r < layers.realms.length; r++) {
      const realm = layers.realms[r];
      currRealmIds.add(realm.id);
      const delta: TerritoryControlDelta = {
        id: `terr::${suffix}::${realm.id}`,
        tick: stateTick,
        regionId: makeRealmRegionId(realm.id),
        orgId: realm.id,
        controlKind: 'sovereign',
        visibility: 'public',
        playerVisible: true,
      };
      if (worldKey !== undefined) delta.worldKey = worldKey;
      territories.push(delta);
    }

    if (s === 0) {
      // Explicitly mark future-founded realms as unclaimed (`orgId: null`) at `originTick`
      // so blind-play evaluation at `originTick` never falls back to future ownership.
      for (const realmId of allRealmIds) {
        if (!currRealmIds.has(realmId)) {
          const unclaimedDelta: TerritoryControlDelta = {
            id: `terr::${suffix}::unclaimed::${realmId}`,
            tick: stateTick,
            regionId: makeRealmRegionId(realmId),
            orgId: null,
            controlKind: 'sovereign',
            visibility: 'public',
            playerVisible: true,
          };
          if (worldKey !== undefined) unclaimedDelta.worldKey = worldKey;
          territories.push(unclaimedDelta);
        }
      }
    } else {
      // Emit explicit relinquishment deltas for realms dissolved between `s - 1` and `s`
      for (const prevId of prevRealmIds) {
        if (!currRealmIds.has(prevId)) {
          const clearDelta: TerritoryControlDelta = {
            id: `terr::${suffix}::dissolved::${prevId}`,
            tick: stateTick,
            regionId: makeRealmRegionId(prevId),
            orgId: null,
            controlKind: 'sovereign',
            visibility: 'public',
            playerVisible: true,
          };
          if (worldKey !== undefined) clearDelta.worldKey = worldKey;
          territories.push(clearDelta);
        }
      }
    }

    const currRoutesById = new Map<string, RouteEntity>();
    for (let k = 0; k < layers.routes.length; k++) {
      const route = layers.routes[k];
      currRoutesById.set(route.id, route);
      const status = mapStudioRouteStatus(route.status);
      const routeDelta: RouteDelta = {
        id: `route::${suffix}::${route.id}`,
        routeId: route.id,
        tick: stateTick,
        kind: route.kind,
        name: route.name,
        waypoints: buildRouteWaypoints(route),
        status,
        progress: status === 'building' ? 0.5 : 1,
        visibility: 'public',
        playerVisible: true,
      };
      if (worldKey !== undefined) routeDelta.worldKey = worldKey;
      routes.push(routeDelta);
    }

    // Emit explicit tombstone RouteDelta (`status: 'abandoned'`) for any route deleted since `s - 1`
    if (s > 0) {
      for (const [prevRouteId, prevRoute] of prevRoutesById.entries()) {
        if (!currRoutesById.has(prevRouteId)) {
          const tombstone: RouteDelta = {
            id: `route::${suffix}::removed::${prevRoute.id}`,
            routeId: prevRoute.id,
            tick: stateTick,
            kind: prevRoute.kind,
            name: prevRoute.name,
            waypoints: buildRouteWaypoints(prevRoute),
            status: 'abandoned',
            progress: 0,
            visibility: 'public',
            playerVisible: true,
          };
          if (worldKey !== undefined) tombstone.worldKey = worldKey;
          routes.push(tombstone);
        }
      }
    }

    prevRealmIds = currRealmIds;
    prevRoutesById = currRoutesById;
  }

  // Terrain mutations from event log
  const terrainMutations = extractTerrainMutationsFromEventLog(
    doc,
    snapshotTickById,
    tick,
    worldKey,
  );

  // Annotations -> MapActivityPin[]
  const pinMaxTick = Math.max(clockTick, tick) + tickStep * 10;
  const pins: MapActivityPin[] = doc.layers.annotations.map((ann) => {
    const pin: MapActivityPin = {
      pinId: ann.id,
      kind: 'event',
      title: ann.text.trim().length > 0 ? ann.text : ann.id,
      coord: [ann.position[0], ann.position[1]],
      tickLo: originTick,
      tickHi: pinMaxTick,
      importance: ann.kind === 'pin' ? 3 : 2,
      visibility: 'public',
      playerVisible: true,
    };
    if (worldKey !== undefined) pin.worldKey = worldKey;
    if (ann.targetRef?.layer === 'settlements') {
      pin.placeId = ann.targetRef.entityId;
    } else if (ann.targetRef?.layer === 'realms') {
      pin.regionId = makeRealmRegionId(ann.targetRef.entityId);
    } else if (ann.targetRef?.layer === 'regions') {
      pin.regionId = makeZoneRegionId(ann.targetRef.entityId);
    }
    return pin;
  });

  const snapshot: WorldMapSnapshotAtTick = {
    tick,
    clockTick,
    mode: options?.mode ?? 'current',
    spoilers: options?.spoilers ?? false,
    factions: Array.from(factionById.values()),
    terrainMutations,
    territories,
    routes,
    pins,
  };
  if (clockLabel !== undefined) snapshot.clockLabel = clockLabel;
  if (options?.branchId !== undefined) snapshot.branchId = options.branchId;
  return snapshot;
}
