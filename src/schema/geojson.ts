/**
 * World Map Studio — RFC 7946 GeoJSON Exporter (Export-Only)
 *
 * Pure TypeScript, zero React / DOM dependencies.
 * Features:
 * - Linear projection from top-left logical canvas coordinates to WGS84 [lon, lat]
 * - mercator-friendly ([-60, -36, 60, 36]) & full-world ([-180, -85, 180, 85]) presets
 * - Clean Y-axis flip (+y down -> +lat north)
 * - RFC 7946 ring closure & right-hand rule (exterior CCW, interior holes CW)
 * - FeatureCollection bbox computation
 */

import type { ExportGeoJsonOptions, StreetLayoutScene } from './engine-contract';
import {
  GEO_PROJECTION_BOUNDS,
  type BBox,
  type MapDocumentV1,
  type MapScaleUnit,
  type Vec2,
} from './types';

export type GeoJsonPosition = [number, number];

export type GeoJsonGeometry =
  | { type: 'Point'; coordinates: GeoJsonPosition }
  | { type: 'LineString'; coordinates: GeoJsonPosition[] }
  | { type: 'Polygon'; coordinates: GeoJsonPosition[][] }
  | { type: 'MultiPolygon'; coordinates: GeoJsonPosition[][][] };

export interface GeoJsonFeature {
  type: 'Feature';
  id: string;
  geometry: GeoJsonGeometry;
  properties: Record<string, unknown>;
}

export interface GeoJsonFeatureCollection {
  type: 'FeatureCollection';
  bbox?: BBox;
  features: GeoJsonFeature[];
}

const DEFAULT_LAYERS: NonNullable<ExportGeoJsonOptions['layers']> = [
  'realms',
  'provinces',
  'regions',
  'routes',
  'settlements',
  'annotations',
];

function roundCoord(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function clampLon(lon: number): number {
  if (!Number.isFinite(lon)) return 0;
  return Math.max(-180, Math.min(180, lon));
}

function clampLat(lat: number): number {
  if (!Number.isFinite(lat)) return 0;
  return Math.max(-90, Math.min(90, lat));
}

function clampBoundsToWgs84(bounds: BBox): BBox {
  const west = clampLon(bounds[0]);
  const south = clampLat(bounds[1]);
  const east = clampLon(bounds[2]);
  const north = clampLat(bounds[3]);
  return [
    Math.min(west, east),
    Math.min(south, north),
    Math.max(west, east),
    Math.max(south, north),
  ];
}

function unitToMeters(unit: MapScaleUnit): number {
  switch (unit) {
    case 'm':
      return 1;
    case 'km':
      return 1000;
    case 'mi':
      return 1609.344;
    case 'leagues':
      return 4828.032;
  }
}

function extractActiveStreetLayout(doc: MapDocumentV1): StreetLayoutScene | null {
  const ext = doc.extensions;
  if (!ext || typeof ext !== 'object') return null;

  const byLayer = ext['wms.streetLayoutsByLayer'] as
    | Record<string, StreetLayoutScene>
    | undefined;
  const activeLayerId = doc.view?.activeZLayerId;
  if (byLayer && typeof byLayer === 'object') {
    if (activeLayerId && byLayer[activeLayerId]?.streets) {
      return byLayer[activeLayerId];
    }
    if (byLayer.surface?.streets) {
      return byLayer.surface;
    }
    const first = Object.values(byLayer).find((v) => v && Array.isArray(v.streets));
    if (first) return first;
  }

  const single = ext['wms.streetLayout'] as unknown as StreetLayoutScene | undefined;
  if (single && typeof single === 'object' && Array.isArray(single.streets)) {
    return single;
  }
  return null;
}

function isLocalMetricCityDoc(
  doc: MapDocumentV1,
  streetLayout: StreetLayoutScene | null,
): boolean {
  if (streetLayout) return true;
  if (
    doc.scaleKind === 'settlement' ||
    doc.scaleKind === 'district' ||
    doc.scaleKind === 'manor' ||
    doc.scaleKind === 'interior'
  ) {
    return true;
  }
  return doc.coordinateSystem.scale.units === 'm';
}

function computeLocalMetricBounds(
  doc: MapDocumentV1,
  streetLayout: StreetLayoutScene | null,
  options?: ExportGeoJsonOptions,
): BBox {
  const { width, height, scale } = doc.coordinateSystem;
  const rawMetersPerUnit =
    typeof streetLayout?.metersPerUnit === 'number' && streetLayout.metersPerUnit > 0
      ? streetLayout.metersPerUnit
      : scale.unitsPerLogicalUnit * unitToMeters(scale.units);
  // Guard against misconfigured macro values while staying faithful to true local metric span
  const metersPerUnit = Math.max(0.05, Math.min(500, rawMetersPerUnit));
  const totalWidthM = Math.max(10, width * metersPerUnit);
  const totalHeightM = Math.max(10, height * metersPerUnit);

  const anchorLon = clampLon(options?.localAnchorLonLat?.[0] ?? 0);
  const anchorLat = clampLat(options?.localAnchorLonLat?.[1] ?? 0);

  const metersPerDegLat = 111_320;
  const cosLat = Math.max(0.15, Math.cos((anchorLat * Math.PI) / 180));
  const halfLat = Math.min(45, (totalHeightM / metersPerDegLat) * 0.5);
  const halfLon = Math.min(90, (totalWidthM / (metersPerDegLat * cosLat)) * 0.5);

  return clampBoundsToWgs84([
    anchorLon - halfLon,
    anchorLat - halfLat,
    anchorLon + halfLon,
    anchorLat + halfLat,
  ]);
}

function resolveProjectionBounds(
  doc: MapDocumentV1,
  streetLayout: StreetLayoutScene | null,
  options?: ExportGeoJsonOptions,
): BBox {
  if (options?.bounds) {
    return clampBoundsToWgs84(options.bounds);
  }
  if (options?.preset && options.preset !== 'custom') {
    return clampBoundsToWgs84(GEO_PROJECTION_BOUNDS[options.preset]);
  }
  if (isLocalMetricCityDoc(doc, streetLayout)) {
    return computeLocalMetricBounds(doc, streetLayout, options);
  }
  return clampBoundsToWgs84(doc.coordinateSystem.geoProjection.bounds);
}

function projectPoint(
  point: Vec2,
  width: number,
  height: number,
  bounds: BBox,
): GeoJsonPosition {
  const [west, south, east, north] = bounds;
  const safeW = width > 0 ? width : 1600;
  const safeH = height > 0 ? height : 1000;
  const rawLon = west + (point[0] / safeW) * (east - west);
  const rawLat = north - (point[1] / safeH) * (north - south);
  return [roundCoord(clampLon(rawLon)), roundCoord(clampLat(rawLat))];
}

function pointsEqual(a: GeoJsonPosition, b: GeoJsonPosition): boolean {
  return a[0] === b[0] && a[1] === b[1];
}

/**
 * Twice the signed area of a closed ring in [lon, lat] Cartesian coordinates.
 * Positive => counter-clockwise (CCW); Negative => clockwise (CW).
 */
function signedRingArea2(ring: readonly GeoJsonPosition[]): number {
  let sum = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    const [x1, y1] = ring[i];
    const [x2, y2] = ring[i + 1];
    sum += x1 * y2 - x2 * y1;
  }
  return sum;
}

/**
 * Ensures linear ring closure (>= 4 vertices, first == last) and RFC 7946 winding:
 * exterior rings MUST be counter-clockwise (isHole = false), holes clockwise (isHole = true).
 */
function normalizeLinearRing(
  ring: readonly GeoJsonPosition[],
  isHole: boolean,
): GeoJsonPosition[] {
  const closed = ring.map((pt): GeoJsonPosition => [pt[0], pt[1]]);
  if (closed.length > 0 && !pointsEqual(closed[0], closed[closed.length - 1])) {
    closed.push([closed[0][0], closed[0][1]]);
  }
  if (closed.length < 4) {
    return closed;
  }

  const area2 = signedRingArea2(closed);
  const shouldReverse = isHole ? area2 > 0 : area2 < 0;
  if (shouldReverse) {
    closed.reverse();
  }
  return closed;
}

function projectPolygonRings(
  rings: readonly Vec2[][],
  width: number,
  height: number,
  bounds: BBox,
): GeoJsonPosition[][] {
  return rings
    .map((ring, idx) =>
      normalizeLinearRing(
        ring.map((pt) => projectPoint(pt, width, height, bounds)),
        idx > 0,
      ),
    )
    .filter((ring) => ring.length >= 4);
}

function extendBBox(bbox: [number, number, number, number], pt: GeoJsonPosition): void {
  if (pt[0] < bbox[0]) bbox[0] = pt[0];
  if (pt[1] < bbox[1]) bbox[1] = pt[1];
  if (pt[0] > bbox[2]) bbox[2] = pt[0];
  if (pt[1] > bbox[3]) bbox[3] = pt[1];
}

function collectGeometryBBox(
  geometry: GeoJsonGeometry,
  bbox: [number, number, number, number],
): void {
  switch (geometry.type) {
    case 'Point':
      extendBBox(bbox, geometry.coordinates);
      break;
    case 'LineString':
      for (const pt of geometry.coordinates) {
        extendBBox(bbox, pt);
      }
      break;
    case 'Polygon':
      for (const ring of geometry.coordinates) {
        for (const pt of ring) {
          extendBBox(bbox, pt);
        }
      }
      break;
    case 'MultiPolygon':
      for (const poly of geometry.coordinates) {
        for (const ring of poly) {
          for (const pt of ring) {
            extendBBox(bbox, pt);
          }
        }
      }
      break;
  }
}

/**
 * Exports a `MapDocumentV1` into an RFC 7946 compliant GeoJSON FeatureCollection.
 */
export function exportToGeoJSON(
  doc: MapDocumentV1,
  options?: ExportGeoJsonOptions,
): GeoJsonFeatureCollection {
  const { width, height } = doc.coordinateSystem;
  const streetLayout = extractActiveStreetLayout(doc);
  const bounds = resolveProjectionBounds(doc, streetLayout, options);
  const enabledLayers = new Set(options?.layers ?? DEFAULT_LAYERS);
  const includeExtensions = options?.includeExtensions !== false;

  const features: GeoJsonFeature[] = [];

  if (enabledLayers.has('terrain') && options?.landmassPolygons?.length) {
    const projectedMulti = options.landmassPolygons
      .map((poly) => projectPolygonRings(poly, width, height, bounds))
      .filter((poly) => poly.length > 0);
    if (projectedMulti.length > 0) {
      features.push({
        type: 'Feature',
        id: 'landmass',
        geometry: {
          type: 'MultiPolygon',
          coordinates: projectedMulti,
        },
        properties: {
          layer: 'terrain',
          kind: 'landmass',
        },
      });
    }
  }

  if (enabledLayers.has('realms')) {
    for (const realm of doc.layers.realms) {
      if (!realm.geometry) {
        continue;
      }
      const geometry: GeoJsonGeometry | null =
        realm.geometry.type === 'Polygon'
          ? (() => {
              const rings = projectPolygonRings(
                realm.geometry.coordinates,
                width,
                height,
                bounds,
              );
              return rings.length > 0 ? { type: 'Polygon', coordinates: rings } : null;
            })()
          : (() => {
              const polys = realm.geometry.coordinates
                .map((poly) => projectPolygonRings(poly, width, height, bounds))
                .filter((poly) => poly.length > 0);
              return polys.length > 0
                ? { type: 'MultiPolygon', coordinates: polys }
                : null;
            })();

      if (!geometry) {
        continue;
      }

      const props: Record<string, unknown> = {
        layer: 'realms',
        name: realm.name,
        type: realm.type,
        color: realm.color,
        capitalId: realm.capitalId ?? null,
        summary: realm.summary ?? '',
      };
      if (includeExtensions && realm.extensions) {
        props.extensions = realm.extensions;
      }

      features.push({
        type: 'Feature',
        id: realm.id,
        geometry,
        properties: props,
      });
    }
  }

  if (enabledLayers.has('provinces') && doc.layers.provinces) {
    for (const province of doc.layers.provinces) {
      if (!province.polygons || province.polygons.length === 0) {
        continue;
      }
      const polys = province.polygons
        .map((poly) => projectPolygonRings(poly, width, height, bounds))
        .filter((poly) => poly.length > 0);
      if (polys.length === 0) {
        continue;
      }
      const geometry: GeoJsonGeometry =
        polys.length === 1
          ? { type: 'Polygon', coordinates: polys[0] }
          : { type: 'MultiPolygon', coordinates: polys };

      const props: Record<string, unknown> = {
        layer: 'provinces',
        name: province.name,
        realmId: province.realmId ?? null,
        color: province.color ?? null,
        capitalId: province.capitalId ?? null,
        notes: province.notes ?? '',
      };
      if (includeExtensions && province.extensions) {
        props.extensions = province.extensions;
      }

      features.push({
        type: 'Feature',
        id: province.id,
        geometry,
        properties: props,
      });
    }
  }

  if (enabledLayers.has('regions')) {
    for (const region of doc.layers.regions) {
      let geometry: GeoJsonGeometry | null = null;
      if (region.geometry.type === 'LineString') {
        geometry = {
          type: 'LineString',
          coordinates: region.geometry.coordinates.map((pt) =>
            projectPoint(pt, width, height, bounds),
          ),
        };
      } else if (region.geometry.type === 'Polygon') {
        const rings = projectPolygonRings(
          region.geometry.coordinates,
          width,
          height,
          bounds,
        );
        if (rings.length > 0) {
          geometry = { type: 'Polygon', coordinates: rings };
        }
      } else if (region.geometry.type === 'MultiPolygon') {
        const polys = region.geometry.coordinates
          .map((poly) => projectPolygonRings(poly, width, height, bounds))
          .filter((poly) => poly.length > 0);
        if (polys.length > 0) {
          geometry = { type: 'MultiPolygon', coordinates: polys };
        }
      }

      if (!geometry) {
        continue;
      }

      const props: Record<string, unknown> = {
        layer: 'regions',
        name: region.name,
        kind: region.kind,
        summary: region.summary ?? '',
      };
      if (includeExtensions && region.extensions) {
        props.extensions = region.extensions;
      }

      features.push({
        type: 'Feature',
        id: region.id,
        geometry,
        properties: props,
      });
    }
  }

  if (enabledLayers.has('routes')) {
    for (const route of doc.layers.routes) {
      if (route.waypoints.length < 2) {
        continue;
      }
      const props: Record<string, unknown> = {
        layer: 'routes',
        name: route.name,
        kind: route.kind,
        status: route.status,
        fromId: route.fromId ?? null,
        toId: route.toId ?? null,
        summary: route.summary ?? '',
      };
      if (includeExtensions && route.extensions) {
        props.extensions = route.extensions;
      }

      features.push({
        type: 'Feature',
        id: route.id,
        geometry: {
          type: 'LineString',
          coordinates: route.waypoints.map((pt) =>
            projectPoint(pt, width, height, bounds),
          ),
        },
        properties: props,
      });
    }
  }

  if (enabledLayers.has('settlements')) {
    for (const settlement of doc.layers.settlements) {
      const props: Record<string, unknown> = {
        layer: 'settlements',
        name: settlement.name,
        kind: settlement.kind,
        status: settlement.status,
        realmId: settlement.realmId ?? null,
        importance: settlement.importance,
        population: settlement.population ?? null,
        summary: settlement.summary ?? '',
      };
      if (includeExtensions && settlement.extensions) {
        props.extensions = settlement.extensions;
      }

      features.push({
        type: 'Feature',
        id: settlement.id,
        geometry: {
          type: 'Point',
          coordinates: projectPoint(settlement.position, width, height, bounds),
        },
        properties: props,
      });
    }
  }

  if (enabledLayers.has('annotations')) {
    for (const annotation of doc.layers.annotations) {
      let geometry: GeoJsonGeometry;
      if (annotation.kind === 'area' && annotation.polygon && annotation.polygon.length >= 3) {
        const ring = normalizeLinearRing(
          annotation.polygon.map((pt) => projectPoint(pt, width, height, bounds)),
          false,
        );
        geometry = {
          type: 'Polygon',
          coordinates: [ring],
        };
      } else {
        geometry = {
          type: 'Point',
          coordinates: projectPoint(annotation.position, width, height, bounds),
        };
      }

      const props: Record<string, unknown> = {
        layer: 'annotations',
        kind: annotation.kind,
        text: annotation.text,
        targetRef: annotation.targetRef ?? null,
      };
      if (includeExtensions && annotation.extensions) {
        props.extensions = annotation.extensions;
      }

      features.push({
        type: 'Feature',
        id: annotation.id,
        geometry,
        properties: props,
      });
    }
  }

  if (streetLayout) {
    // Export urban street-layout features (water, walls, blocks, streets, landmarks, suburbs)
    const waterList = Array.isArray(streetLayout.waterFeatures)
      ? streetLayout.waterFeatures
      : [];
    for (let i = 0; i < waterList.length; i += 1) {
      const wf = waterList[i];
      if (!wf?.polygon || wf.polygon.length < 3) continue;
      const rings = projectPolygonRings([wf.polygon], width, height, bounds);
      if (rings.length === 0) continue;
      features.push({
        type: 'Feature',
        id: wf.id || `street_water_${i}`,
        geometry: { type: 'Polygon', coordinates: rings },
        properties: {
          layer: 'street_water',
          kind: wf.kind,
        },
      });
    }

    const wallRings =
      Array.isArray(streetLayout.walls) && streetLayout.walls.length > 0
        ? streetLayout.walls
        : streetLayout.wall
          ? [streetLayout.wall]
          : [];
    for (let i = 0; i < wallRings.length; i += 1) {
      const wall = wallRings[i];
      if (!wall?.outerRing || wall.outerRing.length < 3) continue;
      const rings = projectPolygonRings([wall.outerRing], width, height, bounds);
      if (rings.length === 0) continue;
      features.push({
        type: 'Feature',
        id: `street_wall_${i}`,
        geometry: { type: 'Polygon', coordinates: rings },
        properties: {
          layer: 'street_walls',
          ringRole: wall.ringRole ?? 'outer',
          label: wall.label ?? '',
        },
      });
    }

    const blockList = Array.isArray(streetLayout.blocks) ? streetLayout.blocks : [];
    for (let i = 0; i < blockList.length; i += 1) {
      const blk = blockList[i];
      if (!blk?.polygon || blk.polygon.length < 3) continue;
      const rings = projectPolygonRings([blk.polygon], width, height, bounds);
      if (rings.length === 0) continue;
      features.push({
        type: 'Feature',
        id: blk.id || `street_block_${i}`,
        geometry: { type: 'Polygon', coordinates: rings },
        properties: {
          layer: 'street_blocks',
          kind: blk.kind,
          zoneArchetype: blk.zoneArchetype ?? null,
          name: blk.name ?? null,
        },
      });
    }

    const streetList = Array.isArray(streetLayout.streets) ? streetLayout.streets : [];
    for (let i = 0; i < streetList.length; i += 1) {
      const st = streetList[i];
      if (!st?.points || st.points.length < 2) continue;
      features.push({
        type: 'Feature',
        id: st.id || `street_road_${i}`,
        geometry: {
          type: 'LineString',
          coordinates: st.points.map((pt) => projectPoint(pt, width, height, bounds)),
        },
        properties: {
          layer: 'street_roads',
          kind: st.kind,
          name: st.name ?? '',
          width: st.width,
          style: st.style ?? null,
        },
      });
    }

    const landmarkList = Array.isArray(streetLayout.landmarks)
      ? streetLayout.landmarks
      : [];
    for (let i = 0; i < landmarkList.length; i += 1) {
      const lm = landmarkList[i];
      if (!lm) continue;
      let geometry: GeoJsonGeometry;
      if (Array.isArray(lm.footprint) && lm.footprint.length >= 3) {
        const rings = projectPolygonRings([lm.footprint], width, height, bounds);
        geometry =
          rings.length > 0
            ? { type: 'Polygon', coordinates: rings }
            : { type: 'Point', coordinates: projectPoint(lm.position, width, height, bounds) };
      } else {
        geometry = {
          type: 'Point',
          coordinates: projectPoint(lm.position, width, height, bounds),
        };
      }
      features.push({
        type: 'Feature',
        id: lm.id || `street_landmark_${i}`,
        geometry,
        properties: {
          layer: 'street_landmarks',
          name: lm.name,
          category: lm.category,
          size: lm.size,
          summary: lm.summary ?? null,
        },
      });
    }

    const suburbList = Array.isArray(streetLayout.suburbZones)
      ? streetLayout.suburbZones
      : [];
    for (let i = 0; i < suburbList.length; i += 1) {
      const sz = suburbList[i];
      if (!sz?.polygon || sz.polygon.length < 3) continue;
      const rings = projectPolygonRings([sz.polygon], width, height, bounds);
      if (rings.length === 0) continue;
      features.push({
        type: 'Feature',
        id: sz.id || `street_suburb_${i}`,
        geometry: { type: 'Polygon', coordinates: rings },
        properties: {
          layer: 'street_suburbs',
          kind: sz.kind,
        },
      });
    }
  }

  const collection: GeoJsonFeatureCollection = {
    type: 'FeatureCollection',
    features,
  };

  if (features.length > 0) {
    const bbox: [number, number, number, number] = [
      Infinity,
      Infinity,
      -Infinity,
      -Infinity,
    ];
    for (const feature of features) {
      collectGeometryBBox(feature.geometry, bbox);
    }
    if (Number.isFinite(bbox[0])) {
      collection.bbox = bbox;
    }
  }

  return collection;
}
