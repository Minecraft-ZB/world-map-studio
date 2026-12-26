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

import type { ExportGeoJsonOptions } from './engine-contract';
import {
  GEO_PROJECTION_BOUNDS,
  type BBox,
  type MapDocumentV1,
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

function resolveProjectionBounds(
  doc: MapDocumentV1,
  options?: ExportGeoJsonOptions,
): BBox {
  if (options?.bounds) {
    return options.bounds;
  }
  if (options?.preset && options.preset !== 'custom') {
    return GEO_PROJECTION_BOUNDS[options.preset];
  }
  return doc.coordinateSystem.geoProjection.bounds;
}

function clampCoord(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return 0;
  return value < min ? min : value > max ? max : value;
}

function projectPoint(
  point: Vec2,
  width: number,
  height: number,
  bounds: BBox,
): GeoJsonPosition {
  const safeW = Number.isFinite(width) && width > 0 ? width : 1;
  const safeH = Number.isFinite(height) && height > 0 ? height : 1;
  const [west, south, east, north] = bounds;
  const lon = clampCoord(west + (point[0] / safeW) * (east - west), -180, 180);
  const lat = clampCoord(north - (point[1] / safeH) * (north - south), -90, 90);
  return [roundCoord(lon), roundCoord(lat)];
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
    .filter((ring) => ring.length >= 4 && Math.abs(signedRingArea2(ring)) > 1e-12);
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
  const bounds = resolveProjectionBounds(doc, options);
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

  const localScaleMeta =
    doc.scaleKind && doc.scaleKind !== 'world'
      ? {
          scaleKind: doc.scaleKind,
          units: doc.coordinateSystem.scale.units,
          unitsPerLogicalUnit: doc.coordinateSystem.scale.unitsPerLogicalUnit,
          width,
          height,
        }
      : undefined;

  if (localScaleMeta) {
    for (const feature of features) {
      if (feature.properties.localScale === undefined) {
        feature.properties.localScale = localScaleMeta;
      }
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
