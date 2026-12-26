/**
 * World Map Studio — Spatial-Indexed Precision Hit-Testing (`hitTest`)
 *
 * Pure TypeScript, zero DOM dependencies.
 * Priority hierarchy (respecting optional `layerVisibility` filtering):
 *   overlay > settlement > annotation > route > region (labelAnchor) > province > realm > region (geometry) > cell > none
 *
 * Performance:
 *   - Lazy `WeakMap<RenderScene, HitTestSpatialIndex>` built once per immutable `RenderScene`.
 *   - Compact `16×10` sparse grid buckets allocated ONLY when an entity layer exceeds direct-scan threshold
 *     (eliminates 4,480 eager array allocations on typical worlds -> ultra-fast first-call index build!).
 *   - Precomputed flat `Float64Array` BBoxes & cached `TerrainPointInfo` per `cellId` (zero GC churn per query).
 *   - Supports custom-polygon realms (`scene.realms[*].polygons` with holes) (`ENG-03`),
 *     smallest enclosing area annotation, and parabolic `air_lane` arc sampling (`ENG-18`).
 */

import type {
  HitTestOptions,
  HitTestResult,
  RenderScene,
  RenderedProvince,
  RenderedRealm,
  TerrainPointInfo,
} from '../schema/engine-contract';
import type {
  AnnotationEntity,
  BBox,
  RegionEntity,
  RouteEntity,
  SettlementEntity,
  TransientOverlayPin,
  Vec2,
} from '../schema/types';
import {
  computeBBox,
  dist,
  distanceToPolyline,
  pointInPolygon,
  pointInPolygonWithHoles,
  polygonArea,
} from './geometry';

const GRID_COLS = 16;
const GRID_ROWS = 10;
const GRID_SIZE = GRID_COLS * GRID_ROWS;

interface FastRingTest {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  invSpanY: number;
  bands: Float64Array[]; // each band holds [xi, yi, xj, yj, slopeXPerY, ...]
}

const POLY_Y_BANDS = 16;

function buildFastRing(ring: readonly Vec2[]): FastRingTest | null {
  const n = ring.length;
  if (n < 32) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < n; i += 1) {
    const x = ring[i][0];
    const y = ring[i][1];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  const spanY = maxY - minY;
  if (!Number.isFinite(spanY) || spanY <= 1e-6) return null;
  const invSpanY = POLY_Y_BANDS / spanY;
  const lists: number[][] = new Array(POLY_Y_BANDS);
  for (let b = 0; b < POLY_Y_BANDS; b += 1) lists[b] = [];

  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    if (yi === yj) continue;
    const eMinY = yi < yj ? yi : yj;
    const eMaxY = yi > yj ? yi : yj;
    let b0 = Math.floor((eMinY - minY) * invSpanY);
    let b1 = Math.floor((eMaxY - minY) * invSpanY);
    if (b0 < 0) b0 = 0;
    else if (b0 >= POLY_Y_BANDS) b0 = POLY_Y_BANDS - 1;
    if (b1 < 0) b1 = 0;
    else if (b1 >= POLY_Y_BANDS) b1 = POLY_Y_BANDS - 1;
    const slope = (xj - xi) / (yj - yi);
    for (let b = b0; b <= b1; b += 1) {
      lists[b].push(xi, yi, yj, slope);
    }
  }
  return {
    minX,
    minY,
    maxX,
    maxY,
    invSpanY,
    bands: lists.map((arr) => Float64Array.from(arr)),
  };
}

function pointInFastRing(px: number, py: number, fr: FastRingTest): boolean {
  if (px < fr.minX || px > fr.maxX || py < fr.minY || py > fr.maxY) return false;
  let b = Math.floor((py - fr.minY) * fr.invSpanY);
  if (b < 0) b = 0;
  else if (b >= POLY_Y_BANDS) b = POLY_Y_BANDS - 1;
  const data = fr.bands[b];
  let inside = false;
  for (let k = 0; k < data.length; k += 4) {
    const xi = data[k];
    const yi = data[k + 1];
    const yj = data[k + 2];
    if (yi > py !== yj > py && px < data[k + 3] * (py - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

interface IndexedEntry<T> {
  item: T;
  bbox: BBox;
  area: number;
  fastOuter?: FastRingTest | null;
}

type SparseGrid = Array<number[] | undefined>;

interface RouteSegEntry {
  routeId: string;
  ax: number;
  ay: number;
  bx: number;
  by: number;
}

interface HitTestSpatialIndex {
  width: number;
  height: number;
  invCellW: number;
  invCellH: number;
  settlements: SparseGrid | null;
  annotations: SparseGrid | null;
  routes: SparseGrid | null;
  routeSegs: Array<RouteSegEntry[] | undefined> | null;
  regionAnchors: SparseGrid | null;
  regionGeoms: SparseGrid | null;
  provinces: SparseGrid | null;
  realms: SparseGrid | null;
  settlementItems: readonly SettlementEntity[];
  annotationItems: IndexedEntry<AnnotationEntity>[];
  routeItems: IndexedEntry<RouteEntity>[];
  regionItems: IndexedEntry<RegionEntity>[];
  provinceItems: IndexedEntry<RenderedProvince>[];
  realmItems: IndexedEntry<RenderedRealm>[];
  terrainInfoCache: Array<TerrainPointInfo | undefined>;
  hasCustomRealms: boolean;
}

const spatialIndexCache = new WeakMap<RenderScene, HitTestSpatialIndex>();

function insertBBox(
  grid: SparseGrid,
  bbox: BBox,
  idx: number,
  invCellW: number,
  invCellH: number,
  pad = 0,
): void {
  let gx0 = Math.floor((bbox[0] - pad) * invCellW);
  let gx1 = Math.floor((bbox[2] + pad) * invCellW);
  let gy0 = Math.floor((bbox[1] - pad) * invCellH);
  let gy1 = Math.floor((bbox[3] + pad) * invCellH);
  if (gx0 < 0) gx0 = 0;
  else if (gx0 >= GRID_COLS) gx0 = GRID_COLS - 1;
  if (gx1 < 0) gx1 = 0;
  else if (gx1 >= GRID_COLS) gx1 = GRID_COLS - 1;
  if (gy0 < 0) gy0 = 0;
  else if (gy0 >= GRID_ROWS) gy0 = GRID_ROWS - 1;
  if (gy1 < 0) gy1 = 0;
  else if (gy1 >= GRID_ROWS) gy1 = GRID_ROWS - 1;
  for (let gy = gy0; gy <= gy1; gy += 1) {
    const rowOff = gy * GRID_COLS;
    for (let gx = gx0; gx <= gx1; gx += 1) {
      const slot = rowOff + gx;
      const arr = grid[slot];
      if (arr) {
        arr.push(idx);
      } else {
        grid[slot] = [idx];
      }
    }
  }
}

function computeMultiPolyBBoxAndArea(
  polygons: readonly Vec2[][][],
  precomputedArea?: number,
): { bbox: BBox; area: number } | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let totalArea = 0;
  let found = false;

  for (let p = 0; p < polygons.length; p += 1) {
    const outer = polygons[p]?.[0];
    if (!outer || outer.length < 3) continue;
    found = true;
    for (let k = 0; k < outer.length; k += 1) {
      const [x, y] = outer[k];
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
    if (precomputedArea === undefined || precomputedArea <= 0) {
      totalArea += polygonArea(outer);
    }
  }

  if (!found || !Number.isFinite(minX)) {
    return null;
  }
  return {
    bbox: [minX, minY, maxX, maxY],
    area: precomputedArea !== undefined && precomputedArea > 0 ? precomputedArea : totalArea,
  };
}

function buildSpatialIndex(scene: RenderScene): HitTestSpatialIndex {
  const width = Math.max(1, scene.width);
  const height = Math.max(1, scene.height);
  const invCellW = GRID_COLS / width;
  const invCellH = GRID_ROWS / height;

  const settlementItems = scene.settlements;
  let settlementsGrid: SparseGrid | null = null;
  if (settlementItems.length > 32) {
    settlementsGrid = new Array(GRID_SIZE);
    for (let i = 0; i < settlementItems.length; i += 1) {
      const [sx, sy] = settlementItems[i].position;
      insertBBox(settlementsGrid, [sx, sy, sx, sy], i, invCellW, invCellH, 32);
    }
  }

  const annotationItems: IndexedEntry<AnnotationEntity>[] = [];
  for (let i = 0; i < scene.annotations.length; i += 1) {
    const ann = scene.annotations[i];
    const hasPoly = ann.kind === 'area' && ann.polygon && ann.polygon.length >= 3;
    const bbox: BBox = hasPoly
      ? computeBBox(ann.polygon!)
      : [ann.position[0], ann.position[1], ann.position[0], ann.position[1]];
    const area = hasPoly ? polygonArea(ann.polygon!) : 0;
    annotationItems.push({ item: ann, bbox, area });
  }
  let annotationsGrid: SparseGrid | null = null;
  if (annotationItems.length > 32) {
    annotationsGrid = new Array(GRID_SIZE);
    for (let i = 0; i < annotationItems.length; i += 1) {
      insertBBox(annotationsGrid, annotationItems[i].bbox, i, invCellW, invCellH, 28);
    }
  }

  const routeItems: IndexedEntry<RouteEntity>[] = [];
  let totalRouteSegs = 0;
  for (let i = 0; i < scene.routes.length; i += 1) {
    const route = scene.routes[i];
    if (route.waypoints.length < 2) continue;
    totalRouteSegs += route.waypoints.length - 1;
    const rawBBox = computeBBox(route.waypoints);
    const pad =
      route.kind === 'air_lane' && route.waypoints.length === 2
        ? Math.max(
            48,
            Math.hypot(
              route.waypoints[1][0] - route.waypoints[0][0],
              route.waypoints[1][1] - route.waypoints[0][1],
            ) * 0.25,
          )
        : 0;
    routeItems.push({
      item: route,
      bbox: [rawBBox[0] - pad, rawBBox[1] - pad, rawBBox[2] + pad, rawBBox[3] + pad],
      area: 0,
    });
  }
  let routesGrid: SparseGrid | null = null;
  let routeSegsGrid: Array<RouteSegEntry[] | undefined> | null = null;
  if (totalRouteSegs > 24) {
    const segPad = 20;
    routeSegsGrid = new Array(GRID_SIZE);
    for (let i = 0; i < routeItems.length; i += 1) {
      const route = routeItems[i].item;
      const wps = route.waypoints;
      if (route.kind === 'air_lane' && wps.length === 2) {
        const a = wps[0];
        const b = wps[1];
        const dx = b[0] - a[0];
        const dy = b[1] - a[1];
        const len = Math.hypot(dx, dy);
        if (len > 1e-3) {
          let nx = -dy / len;
          let ny = dx / len;
          if (ny > 0.05 || (Math.abs(ny) <= 0.05 && nx < 0)) {
            nx = -nx;
            ny = -ny;
          }
          const arcLift = Math.min(len * 0.16, Math.max(24, Math.min(width, height) * 0.18));
          const ctrlX = (a[0] + b[0]) * 0.5 + nx * arcLift;
          const ctrlY = (a[1] + b[1]) * 0.5 + ny * arcLift;
          let px = a[0];
          let py = a[1];
          for (let s = 1; s <= 12; s += 1) {
            const t = s / 12;
            const inv = 1 - t;
            const cx = inv * inv * a[0] + 2 * inv * t * ctrlX + t * t * b[0];
            const cy = inv * inv * a[1] + 2 * inv * t * ctrlY + t * t * b[1];
            const seg: RouteSegEntry = { routeId: route.id, ax: px, ay: py, bx: cx, by: cy };
            const sbb: BBox = [
              px < cx ? px : cx,
              py < cy ? py : cy,
              px > cx ? px : cx,
              py > cy ? py : cy,
            ];
            let gx0 = Math.floor((sbb[0] - segPad) * invCellW);
            let gx1 = Math.floor((sbb[2] + segPad) * invCellW);
            let gy0 = Math.floor((sbb[1] - segPad) * invCellH);
            let gy1 = Math.floor((sbb[3] + segPad) * invCellH);
            if (gx0 < 0) gx0 = 0; else if (gx0 >= GRID_COLS) gx0 = GRID_COLS - 1;
            if (gx1 < 0) gx1 = 0; else if (gx1 >= GRID_COLS) gx1 = GRID_COLS - 1;
            if (gy0 < 0) gy0 = 0; else if (gy0 >= GRID_ROWS) gy0 = GRID_ROWS - 1;
            if (gy1 < 0) gy1 = 0; else if (gy1 >= GRID_ROWS) gy1 = GRID_ROWS - 1;
            for (let gy = gy0; gy <= gy1; gy += 1) {
              const rowOff = gy * GRID_COLS;
              for (let gx = gx0; gx <= gx1; gx += 1) {
                const slot = rowOff + gx;
                const bucket = routeSegsGrid[slot];
                if (bucket) bucket.push(seg);
                else routeSegsGrid[slot] = [seg];
              }
            }
            px = cx;
            py = cy;
          }
          continue;
        }
      }
      for (let j = 0; j < wps.length - 1; j += 1) {
        const ax = wps[j][0];
        const ay = wps[j][1];
        const bx = wps[j + 1][0];
        const by = wps[j + 1][1];
        const seg: RouteSegEntry = { routeId: route.id, ax, ay, bx, by };
        let gx0 = Math.floor(((ax < bx ? ax : bx) - segPad) * invCellW);
        let gx1 = Math.floor(((ax > bx ? ax : bx) + segPad) * invCellW);
        let gy0 = Math.floor(((ay < by ? ay : by) - segPad) * invCellH);
        let gy1 = Math.floor(((ay > by ? ay : by) + segPad) * invCellH);
        if (gx0 < 0) gx0 = 0; else if (gx0 >= GRID_COLS) gx0 = GRID_COLS - 1;
        if (gx1 < 0) gx1 = 0; else if (gx1 >= GRID_COLS) gx1 = GRID_COLS - 1;
        if (gy0 < 0) gy0 = 0; else if (gy0 >= GRID_ROWS) gy0 = GRID_ROWS - 1;
        if (gy1 < 0) gy1 = 0; else if (gy1 >= GRID_ROWS) gy1 = GRID_ROWS - 1;
        for (let gy = gy0; gy <= gy1; gy += 1) {
          const rowOff = gy * GRID_COLS;
          for (let gx = gx0; gx <= gx1; gx += 1) {
            const slot = rowOff + gx;
            const bucket = routeSegsGrid[slot];
            if (bucket) bucket.push(seg);
            else routeSegsGrid[slot] = [seg];
          }
        }
      }
    }
  } else if (routeItems.length > 48) {
    routesGrid = new Array(GRID_SIZE);
    for (let i = 0; i < routeItems.length; i += 1) {
      insertBBox(routesGrid, routeItems[i].bbox, i, invCellW, invCellH, 20);
    }
  }

  const regionItems: IndexedEntry<RegionEntity>[] = [];
  for (let i = 0; i < scene.regions.length; i += 1) {
    const region = scene.regions[i];
    const [ax, ay] = region.labelAnchor;
    let geomBBox: BBox = [ax, ay, ax, ay];
    let area = 0;
    const geom = region.geometry;
    let fastOuter: FastRingTest | null = null;
    if (geom.type === 'LineString' && geom.coordinates.length >= 2) {
      geomBBox = computeBBox(geom.coordinates);
    } else if (geom.type === 'Polygon' && geom.coordinates.length > 0) {
      geomBBox = computeBBox(geom.coordinates[0]);
      area = polygonArea(geom.coordinates[0]);
      if (geom.coordinates.length === 1) {
        fastOuter = buildFastRing(geom.coordinates[0]);
      }
    } else if (geom.type === 'MultiPolygon' && geom.coordinates.length > 0) {
      const mp = computeMultiPolyBBoxAndArea(geom.coordinates);
      if (mp) {
        geomBBox = mp.bbox;
        area = mp.area;
      }
    }
    regionItems.push({ item: region, bbox: geomBBox, area, fastOuter });
  }
  let regionAnchorsGrid: SparseGrid | null = null;
  let regionGeomsGrid: SparseGrid | null = null;
  if (regionItems.length > 16) {
    regionAnchorsGrid = new Array(GRID_SIZE);
    regionGeomsGrid = new Array(GRID_SIZE);
    for (let i = 0; i < regionItems.length; i += 1) {
      const entry = regionItems[i];
      const [ax, ay] = entry.item.labelAnchor;
      insertBBox(regionAnchorsGrid, [ax, ay, ax, ay], i, invCellW, invCellH, 32);
      insertBBox(
        regionGeomsGrid,
        entry.bbox,
        i,
        invCellW,
        invCellH,
        entry.item.geometry.type === 'LineString' ? 24 : 2,
      );
    }
  }

  const provinceItems: IndexedEntry<RenderedProvince>[] = [];
  if (scene.provinces) {
    for (let i = 0; i < scene.provinces.length; i += 1) {
      const prov = scene.provinces[i];
      if (!prov.polygons || prov.polygons.length === 0) continue;
      const mp = computeMultiPolyBBoxAndArea(prov.polygons, prov.area);
      if (!mp) continue;
      provinceItems.push({ item: prov, bbox: mp.bbox, area: mp.area });
    }
  }
  let provincesGrid: SparseGrid | null = null;
  if (provinceItems.length > 16) {
    provincesGrid = new Array(GRID_SIZE);
    for (let i = 0; i < provinceItems.length; i += 1) {
      insertBBox(provincesGrid, provinceItems[i].bbox, i, invCellW, invCellH, 2);
    }
  }

  const realmItems: IndexedEntry<RenderedRealm>[] = [];
  let hasCustomRealms = false;
  for (let i = 0; i < scene.realms.length; i += 1) {
    const realm = scene.realms[i];
    if (!realm.polygons || realm.polygons.length === 0) continue;
    const mp = computeMultiPolyBBoxAndArea(realm.polygons, realm.area);
    if (!mp) continue;
    if (realm.cellIds.length === 0 || realm.source !== 'generated') {
      hasCustomRealms = true;
    }
    realmItems.push({ item: realm, bbox: mp.bbox, area: mp.area });
  }
  let realmsGrid: SparseGrid | null = null;
  if (hasCustomRealms && realmItems.length > 16) {
    realmsGrid = new Array(GRID_SIZE);
    for (let i = 0; i < realmItems.length; i += 1) {
      insertBBox(realmsGrid, realmItems[i].bbox, i, invCellW, invCellH, 2);
    }
  }

  return {
    width,
    height,
    invCellW,
    invCellH,
    settlements: settlementsGrid,
    annotations: annotationsGrid,
    routes: routesGrid,
    routeSegs: routeSegsGrid,
    regionAnchors: regionAnchorsGrid,
    regionGeoms: regionGeomsGrid,
    provinces: provincesGrid,
    realms: realmsGrid,
    settlementItems,
    annotationItems,
    routeItems,
    regionItems,
    provinceItems,
    realmItems,
    terrainInfoCache: new Array(scene.cells.length),
    hasCustomRealms,
  };
}

function getSpatialIndex(scene: RenderScene): HitTestSpatialIndex {
  let index = spatialIndexCache.get(scene);
  if (!index) {
    index = buildSpatialIndex(scene);
    spatialIndexCache.set(scene, index);
  }
  return index;
}

function getTerrainInfo(
  scene: RenderScene,
  index: HitTestSpatialIndex,
  cellId: number,
): TerrainPointInfo | undefined {
  if (cellId < 0 || cellId >= scene.cells.length) return undefined;
  let info = index.terrainInfoCache[cellId];
  if (!info) {
    const cell = scene.cells[cellId];
    info = {
      isLand: cell.isLand,
      isLake: cell.isLake,
      elevation: cell.elevation,
      biome: cell.biome,
      realmId: cell.realmId,
      ...(cell.waterDepthMeters !== undefined
        ? { waterDepthMeters: cell.waterDepthMeters }
        : {}),
      ...(cell.bathymetryZone !== undefined
        ? { bathymetryZone: cell.bathymetryZone }
        : {}),
    };
    index.terrainInfoCache[cellId] = info;
  }
  return info;
}

function gridBucketIndex(x: number, y: number, index: HitTestSpatialIndex): number {
  let gx = Math.floor(x * index.invCellW);
  let gy = Math.floor(y * index.invCellH);
  if (gx < 0) gx = 0;
  else if (gx >= GRID_COLS) gx = GRID_COLS - 1;
  if (gy < 0) gy = 0;
  else if (gy >= GRID_ROWS) gy = GRID_ROWS - 1;
  return gy * GRID_COLS + gx;
}

function pointToSegDistSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const lenSq = vx * vx + vy * vy;
  if (lenSq < 1e-12) return wx * wx + wy * wy;
  let t = (wx * vx + wy * vy) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const dx = wx - t * vx;
  const dy = wy - t * vy;
  return dx * dx + dy * dy;
}

function distanceToRouteSq(wx: number, wy: number, route: RouteEntity, scene: RenderScene): number {
  const wps = route.waypoints;
  if (route.kind === 'air_lane' && wps.length === 2) {
    const a = wps[0];
    const b = wps[1];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    if (len > 1e-3) {
      let nx = -dy / len;
      let ny = dx / len;
      if (ny > 0.05 || (Math.abs(ny) <= 0.05 && nx < 0)) {
        nx = -nx;
        ny = -ny;
      }
      const arcLift = Math.min(len * 0.16, Math.max(24, Math.min(scene.width, scene.height) * 0.18));
      const ctrlX = (a[0] + b[0]) * 0.5 + nx * arcLift;
      const ctrlY = (a[1] + b[1]) * 0.5 + ny * arcLift;
      let minDSq = Infinity;
      let px = a[0];
      let py = a[1];
      for (let s = 1; s <= 12; s += 1) {
        const t = s / 12;
        const inv = 1 - t;
        const cx = inv * inv * a[0] + 2 * inv * t * ctrlX + t * t * b[0];
        const cy = inv * inv * a[1] + 2 * inv * t * ctrlY + t * t * b[1];
        const dSq = pointToSegDistSq(wx, wy, px, py, cx, cy);
        if (dSq < minDSq) minDSq = dSq;
        px = cx;
        py = cy;
      }
      return minDSq;
    }
  }
  let minDSq = Infinity;
  for (let i = 0; i < wps.length - 1; i += 1) {
    const dSq = pointToSegDistSq(wx, wy, wps[i][0], wps[i][1], wps[i + 1][0], wps[i + 1][1]);
    if (dSq < minDSq) minDSq = dSq;
  }
  return minDSq;
}

function pointInBBoxPad(pt: Vec2, bbox: BBox, pad: number): boolean {
  return (
    pt[0] >= bbox[0] - pad &&
    pt[0] <= bbox[2] + pad &&
    pt[1] >= bbox[1] - pad &&
    pt[1] <= bbox[3] + pad
  );
}

export function hitTest(
  scene: RenderScene,
  worldPoint: Vec2,
  tolerance = 14,
  overlays: readonly TransientOverlayPin[] = [],
  options?: HitTestOptions,
): HitTestResult {
  const safeTolerance = Math.max(2, Number.isFinite(tolerance) ? tolerance : 14);
  const [wx, wy] = worldPoint;
  const pt: Vec2 = [wx, wy];

  const vis = options?.layerVisibility;
  const allowSettlements = vis?.settlements !== false;
  const allowAnnotations = vis?.annotations !== false;
  const allowRoutes = vis?.routes !== false;
  const allowProvinces = vis?.provinces !== false;
  const allowRealms = vis?.realms !== false;
  const allowLabels = vis?.labels !== false;
  const allowTerrain = vis?.terrain !== false;
  const allowRegions =
    options?.includeRegions !== false && (allowTerrain || allowLabels);

  const index = getSpatialIndex(scene);
  const cellId = scene.mesh.findCell(wx, wy);
  const terrainInfo = getTerrainInfo(scene, index, cellId);

  // 1. Transient Overlay Pins (highest interactive priority)
  if (overlays.length > 0) {
    const overlayTol = Math.max(safeTolerance, 16);
    let bestPin: TransientOverlayPin | null = null;
    let bestDist = Infinity;
    for (let i = 0; i < overlays.length; i += 1) {
      const pin = overlays[i];
      const d = dist(pt, pin.position);
      if (d <= overlayTol && d < bestDist) {
        bestDist = d;
        bestPin = pin;
      }
    }
    if (bestPin) {
      return {
        kind: 'overlay',
        entityId: bestPin.id,
        layer: 'overlays',
        cellId: cellId >= 0 ? cellId : undefined,
        worldPoint: pt,
        distance: bestDist,
        terrainInfo,
      };
    }
  }

  const bucket = gridBucketIndex(wx, wy, index);

  // 2. Settlements
  if (allowSettlements && index.settlementItems.length > 0) {
    const useGrid = index.settlements !== null && safeTolerance <= 24;
    const candidates = useGrid ? index.settlements![bucket] : null;
    const count = useGrid ? (candidates ? candidates.length : 0) : index.settlementItems.length;
    let bestId: string | null = null;
    let bestDistSq = Infinity;
    const baseTolSq = safeTolerance * safeTolerance;
    for (let k = 0; k < count; k += 1) {
      const s = index.settlementItems[useGrid ? candidates![k] : k];
      const dx = wx - s.position[0];
      const dy = wy - s.position[1];
      const dSq = dx * dx + dy * dy;
      const mult =
        s.kind === 'capital'
          ? 1.5625
          : s.kind === 'city' || s.kind === 'airport'
            ? 1.21
            : 0.9025;
      if (dSq <= baseTolSq * mult && dSq < bestDistSq) {
        bestDistSq = dSq;
        bestId = s.id;
      }
    }
    if (bestId !== null) {
      return {
        kind: 'settlement',
        entityId: bestId,
        layer: 'settlements',
        cellId: cellId >= 0 ? cellId : undefined,
        worldPoint: pt,
        distance: Math.sqrt(bestDistSq),
        terrainInfo,
      };
    }
  }

  // 3. Annotations (point distance or smallest enclosing area polygon)
  if (allowAnnotations && index.annotationItems.length > 0) {
    const useGrid = index.annotations !== null && safeTolerance <= 28;
    const candidates = useGrid ? index.annotations![bucket] : null;
    const count = useGrid ? (candidates ? candidates.length : 0) : index.annotationItems.length;
    let bestPointId: string | null = null;
    let bestPointDistSq = Infinity;
    let bestAreaId: string | null = null;
    let bestAreaSize = Infinity;
    const tolSq = safeTolerance * safeTolerance;

    for (let k = 0; k < count; k += 1) {
      const entry = index.annotationItems[useGrid ? candidates![k] : k];
      const ann = entry.item;
      if (ann.kind === 'area' && ann.polygon && ann.polygon.length >= 3) {
        if (pointInBBoxPad(pt, entry.bbox, 0) && pointInPolygon(pt, ann.polygon)) {
          if (entry.area < bestAreaSize) {
            bestAreaSize = entry.area;
            bestAreaId = ann.id;
          }
          continue;
        }
      }
      const dx = wx - ann.position[0];
      const dy = wy - ann.position[1];
      const dSq = dx * dx + dy * dy;
      if (dSq <= tolSq && dSq < bestPointDistSq) {
        bestPointDistSq = dSq;
        bestPointId = ann.id;
      }
    }
    if (bestPointId !== null) {
      return {
        kind: 'annotation',
        entityId: bestPointId,
        layer: 'annotations',
        cellId: cellId >= 0 ? cellId : undefined,
        worldPoint: pt,
        distance: Math.sqrt(bestPointDistSq),
        terrainInfo,
      };
    }
    if (bestAreaId !== null) {
      return {
        kind: 'annotation',
        entityId: bestAreaId,
        layer: 'annotations',
        cellId: cellId >= 0 ? cellId : undefined,
        worldPoint: pt,
        distance: 0,
        terrainInfo,
      };
    }
  }

  // 4. Routes (O(1) segment-grid lookup + zero-alloc squared distance + air-lane arc sampling)
  if (allowRoutes && index.routeItems.length > 0) {
    const routeTol = Math.max(6, safeTolerance * 0.7);
    const routeTolSq = routeTol * routeTol;
    let bestId: string | null = null;
    let bestDistSq = Infinity;
    if (index.routeSegs !== null && routeTol <= 20) {
      const segs = index.routeSegs[bucket];
      if (segs) {
        for (let k = 0; k < segs.length; k += 1) {
          const seg = segs[k];
          const dSq = pointToSegDistSq(wx, wy, seg.ax, seg.ay, seg.bx, seg.by);
          if (dSq <= routeTolSq && dSq < bestDistSq) {
            bestDistSq = dSq;
            bestId = seg.routeId;
          }
        }
      }
    } else {
      const useGrid = index.routes !== null && routeTol <= 20;
      const candidates = useGrid ? index.routes![bucket] : null;
      const count = useGrid ? (candidates ? candidates.length : 0) : index.routeItems.length;
      for (let k = 0; k < count; k += 1) {
        const entry = index.routeItems[useGrid ? candidates![k] : k];
        if (!pointInBBoxPad(pt, entry.bbox, routeTol)) continue;
        const dSq = distanceToRouteSq(wx, wy, entry.item, scene);
        if (dSq <= routeTolSq && dSq < bestDistSq) {
          bestDistSq = dSq;
          bestId = entry.item.id;
        }
      }
    }
    if (bestId !== null) {
      return {
        kind: 'route',
        entityId: bestId,
        layer: 'routes',
        cellId: cellId >= 0 ? cellId : undefined,
        worldPoint: pt,
        distance: Math.sqrt(bestDistSq),
        terrainInfo,
      };
    }
  }

  // 5. Geographic Region label anchor hit
  if (allowRegions && allowLabels && index.regionItems.length > 0) {
    const regionAnchorTol = Math.max(safeTolerance * 1.4, 22);
    const anchorTolSq = regionAnchorTol * regionAnchorTol;
    const useGrid = index.regionAnchors !== null && regionAnchorTol <= 32;
    const candidates = useGrid ? index.regionAnchors![bucket] : null;
    const count = useGrid ? (candidates ? candidates.length : 0) : index.regionItems.length;
    let bestId: string | null = null;
    let bestDistSq = Infinity;
    for (let k = 0; k < count; k += 1) {
      const region = index.regionItems[useGrid ? candidates![k] : k].item;
      const dx = wx - region.labelAnchor[0];
      const dy = wy - region.labelAnchor[1];
      const dSq = dx * dx + dy * dy;
      if (dSq <= anchorTolSq && dSq < bestDistSq) {
        bestDistSq = dSq;
        bestId = region.id;
      }
    }
    if (bestId !== null) {
      return {
        kind: 'region',
        entityId: bestId,
        layer: 'regions',
        cellId: cellId >= 0 ? cellId : undefined,
        worldPoint: pt,
        distance: Math.sqrt(bestDistSq),
        terrainInfo,
      };
    }
  }

  // 6. Out-of-bounds check
  if (cellId < 0 || !terrainInfo) {
    return {
      kind: 'none',
      worldPoint: pt,
    };
  }

  // 7. Secondary Province polygon hit
  if (allowProvinces && index.provinceItems.length > 0) {
    const useGrid = index.provinces !== null;
    const candidates = useGrid ? index.provinces![bucket] : null;
    const count = useGrid ? (candidates ? candidates.length : 0) : index.provinceItems.length;
    let bestProvId: string | null = null;
    let bestProvArea = Infinity;
    for (let k = 0; k < count; k += 1) {
      const entry = index.provinceItems[useGrid ? candidates![k] : k];
      if (entry.area >= bestProvArea || !pointInBBoxPad(pt, entry.bbox, 0)) continue;
      const prov = entry.item;
      for (let p = 0; p < prov.polygons.length; p += 1) {
        const poly = prov.polygons[p];
        if (poly.length > 0 && pointInPolygonWithHoles(pt, poly)) {
          bestProvArea = entry.area;
          bestProvId = prov.id;
          break;
        }
      }
    }
    if (bestProvId !== null) {
      return {
        kind: 'province',
        entityId: bestProvId,
        layer: 'provinces',
        cellId,
        worldPoint: pt,
        distance: 0,
        terrainInfo,
      };
    }
  }

  // 8. Realm territory hit — custom vector polygons (`ENG-03`), then O(1) Voronoi cell lookup
  if (allowRealms) {
    if (index.hasCustomRealms && index.realmItems.length > 0) {
      const useGrid = index.realms !== null;
      const candidates = useGrid ? index.realms![bucket] : null;
      const count = useGrid ? (candidates ? candidates.length : 0) : index.realmItems.length;
      let bestRealmId: string | null = null;
      let bestRealmArea = Infinity;
      for (let k = 0; k < count; k += 1) {
        const entry = index.realmItems[useGrid ? candidates![k] : k];
        if (entry.area >= bestRealmArea || !pointInBBoxPad(pt, entry.bbox, 0)) continue;
        const realm = entry.item;
        for (let p = 0; p < realm.polygons.length; p += 1) {
          const poly = realm.polygons[p];
          if (poly.length > 0 && pointInPolygonWithHoles(pt, poly)) {
            bestRealmArea = entry.area;
            bestRealmId = realm.id;
            break;
          }
        }
      }
      if (bestRealmId !== null) {
        return {
          kind: 'realm',
          entityId: bestRealmId,
          layer: 'realms',
          cellId,
          worldPoint: pt,
          distance: 0,
          terrainInfo,
        };
      }
    }

    if (terrainInfo.realmId !== null) {
      return {
        kind: 'realm',
        entityId: terrainInfo.realmId,
        layer: 'realms',
        cellId,
        worldPoint: pt,
        distance: 0,
        terrainInfo,
      };
    }
  }

  // 9. Geographic Region geometry hit
  if (allowRegions && index.regionItems.length > 0) {
    const lineTol = Math.max(safeTolerance, 14);
    const useGrid = index.regionGeoms !== null && lineTol <= 24;
    const candidates = useGrid ? index.regionGeoms![bucket] : null;
    const count = useGrid ? (candidates ? candidates.length : 0) : index.regionItems.length;
    let bestLineId: string | null = null;
    let bestLineDist = Infinity;
    let bestPolyId: string | null = null;
    let bestPolyArea = Infinity;

    for (let k = 0; k < count; k += 1) {
      const entry = index.regionItems[useGrid ? candidates![k] : k];
      const region = entry.item;
      const geom = region.geometry;
      if (geom.type === 'LineString') {
        if (geom.coordinates.length < 2 || !pointInBBoxPad(pt, entry.bbox, lineTol)) continue;
        const d = distanceToPolyline(pt, geom.coordinates);
        if (d <= lineTol && d < bestLineDist) {
          bestLineDist = d;
          bestLineId = region.id;
        }
      } else if (geom.type === 'Polygon') {
        if (
          entry.area < bestPolyArea &&
          pointInBBoxPad(pt, entry.bbox, 0) &&
          geom.coordinates.length > 0 &&
          (entry.fastOuter
            ? pointInFastRing(wx, wy, entry.fastOuter)
            : pointInPolygonWithHoles(pt, geom.coordinates))
        ) {
          bestPolyArea = entry.area;
          bestPolyId = region.id;
        }
      } else if (geom.type === 'MultiPolygon') {
        if (entry.area >= bestPolyArea || !pointInBBoxPad(pt, entry.bbox, 0)) continue;
        for (let p = 0; p < geom.coordinates.length; p += 1) {
          const poly = geom.coordinates[p];
          if (poly.length > 0 && pointInPolygonWithHoles(pt, poly)) {
            bestPolyArea = entry.area;
            bestPolyId = region.id;
            break;
          }
        }
      }
    }

    if (bestLineId !== null) {
      return {
        kind: 'region',
        entityId: bestLineId,
        layer: 'regions',
        cellId,
        worldPoint: pt,
        distance: bestLineDist,
        terrainInfo,
      };
    }
    if (bestPolyId !== null) {
      return {
        kind: 'region',
        entityId: bestPolyId,
        layer: 'regions',
        cellId,
        worldPoint: pt,
        distance: 0,
        terrainInfo,
      };
    }
  }

  // 10. Fallback to raw terrain/water Voronoi cell hit
  return {
    kind: 'cell',
    layer: 'terrain',
    cellId,
    worldPoint: pt,
    distance: 0,
    terrainInfo,
  };
}
