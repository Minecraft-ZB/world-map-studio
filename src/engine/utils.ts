/**
 * World Map Studio — Engine Shared Utilities
 *
 * Pure TypeScript helpers: deepClone, entity counts, entity bounding boxes,
 * and cartographic realm color utilities.
 */

import type { EntityCounts, RenderScene } from '../schema/engine-contract';
import type { BBox, MapDocumentV1, Vec2 } from '../schema/types';
import { computeBBox, mergeBBoxes } from './geometry';

/**
 * Rich, low-glare cartographic realm palette (16 distinct valid #RRGGBB colors).
 */
export const REALM_COLOR_PALETTE: readonly string[] = [
  '#C85A53', // Terracotta Red
  '#4A7C9B', // Maritime Slate Blue
  '#6E9460', // Sage Meadow Green
  '#C99746', // Ochre Gold
  '#846699', // Imperial Plum
  '#4F9389', // Verdigris Teal
  '#B8744B', // Burnt Sienna
  '#5A6BA3', // Cobalt Indigo
  '#9C8B4E', // Olive Brass
  '#A65F7D', // Rose Mulberry
  '#5D8C6D', // Pine Green
  '#C27D68', // Warm Coral
  '#6989A8', // Nordic Steel
  '#9E6B55', // Chestnut
  '#7D8F52', // Moss Chartreuse
  '#7C6D8A', // Dusk Lavender
];

/**
 * Pure deep clone for plain JSON-compatible data structures.
 */
export function deepClone<T>(value: T): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => deepClone(item)) as T;
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>)) {
    const v = (value as Record<string, unknown>)[key];
    if (v !== undefined) {
      out[key] = deepClone(v);
    }
  }
  return out as T;
}

/**
 * Darkens a 6-digit hex color by `factor` (e.g. 0.72) to produce crisp realm border strokes.
 */
export function darkenHexColor(hex: string, factor = 0.68): string {
  const clean = hex.trim();
  const match = /^#([0-9a-fA-F]{6})$/.exec(clean);
  if (!match) {
    return '#3B322C';
  }
  const num = parseInt(match[1], 16);
  const r = Math.max(0, Math.min(255, Math.round(((num >> 16) & 255) * factor)));
  const g = Math.max(0, Math.min(255, Math.round(((num >> 8) & 255) * factor)));
  const b = Math.max(0, Math.min(255, Math.round((num & 255) * factor)));
  const toHex = (c: number) => c.toString(16).padStart(2, '0').toUpperCase();
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

/**
 * Returns counts of all materialized entities in a `MapDocumentV1`.
 */
export function getEntityCounts(doc: MapDocumentV1): EntityCounts {
  return {
    regions: doc.layers.regions.length,
    realms: doc.layers.realms.length,
    settlements: doc.layers.settlements.length,
    routes: doc.layers.routes.length,
    annotations: doc.layers.annotations.length,
  };
}

function padPointBounds(pos: Vec2, pad: number): BBox {
  return [pos[0] - pad, pos[1] - pad, pos[0] + pad, pos[1] + pad];
}

/**
 * Computes the logical map bounding box `[minX, minY, maxX, maxY]` for an entity
 * (used by `view:focusEntity` and UI focus controls). Returns `null` if not found.
 */
export function findEntityBounds(
  doc: MapDocumentV1,
  scene: RenderScene | null,
  layer: 'regions' | 'realms' | 'settlements' | 'routes' | 'annotations',
  entityId: string,
): BBox | null {
  switch (layer) {
    case 'settlements': {
      const entity = doc.layers.settlements.find((s) => s.id === entityId);
      if (!entity) return null;
      const pad = entity.kind === 'capital' ? 110 : entity.kind === 'city' ? 90 : 75;
      return padPointBounds(entity.position, pad);
    }
    case 'annotations': {
      const entity = doc.layers.annotations.find((a) => a.id === entityId);
      if (!entity) return null;
      if (entity.polygon && entity.polygon.length >= 3) {
        return computeBBox(entity.polygon);
      }
      return padPointBounds(entity.position, 80);
    }
    case 'routes': {
      const entity = doc.layers.routes.find((r) => r.id === entityId);
      if (!entity || entity.waypoints.length === 0) return null;
      const [x0, y0, x1, y1] = computeBBox(entity.waypoints);
      return [x0 - 24, y0 - 24, x1 + 24, y1 + 24];
    }
    case 'realms': {
      if (scene) {
        const rendered = scene.realms.find((r) => r.id === entityId);
        if (rendered && rendered.polygons.length > 0) {
          const boxes: BBox[] = [];
          for (const poly of rendered.polygons) {
            if (poly[0] && poly[0].length > 0) {
              boxes.push(computeBBox(poly[0]));
            }
          }
          if (boxes.length > 0) {
            return mergeBBoxes(boxes);
          }
        }
      }
      const entity = doc.layers.realms.find((r) => r.id === entityId);
      if (!entity) return null;
      if (entity.geometry) {
        if (entity.geometry.type === 'Polygon' && entity.geometry.coordinates[0]) {
          return computeBBox(entity.geometry.coordinates[0]);
        }
        if (entity.geometry.type === 'MultiPolygon') {
          const boxes: BBox[] = [];
          for (const poly of entity.geometry.coordinates) {
            if (poly[0]) boxes.push(computeBBox(poly[0]));
          }
          if (boxes.length > 0) return mergeBBoxes(boxes);
        }
      }
      return padPointBounds(entity.labelAnchor, 140);
    }
    case 'regions': {
      const entity = doc.layers.regions.find((r) => r.id === entityId);
      if (!entity) return null;
      const geom = entity.geometry;
      if (geom.type === 'LineString' && geom.coordinates.length > 0) {
        return computeBBox(geom.coordinates);
      }
      if (geom.type === 'Polygon' && geom.coordinates[0]) {
        return computeBBox(geom.coordinates[0]);
      }
      if (geom.type === 'MultiPolygon') {
        const boxes: BBox[] = [];
        for (const poly of geom.coordinates) {
          if (poly[0]) boxes.push(computeBBox(poly[0]));
        }
        if (boxes.length > 0) return mergeBBoxes(boxes);
      }
      return padPointBounds(entity.labelAnchor, 120);
    }
  }
}
