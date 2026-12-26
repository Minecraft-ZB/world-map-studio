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
  let rgbHex = '';
  const match6 = /^#([0-9a-fA-F]{6})(?:[0-9a-fA-F]{2})?$/.exec(clean);
  if (match6) {
    rgbHex = match6[1];
  } else {
    const match3 = /^#([0-9a-fA-F]{3})$/.exec(clean);
    if (match3) {
      const s = match3[1];
      rgbHex = `${s[0]}${s[0]}${s[1]}${s[1]}${s[2]}${s[2]}`;
    } else {
      return '#3B322C';
    }
  }
  const num = parseInt(rgbHex, 16);
  const r = Math.max(0, Math.min(255, Math.round(((num >> 16) & 255) * factor)));
  const g = Math.max(0, Math.min(255, Math.round(((num >> 8) & 255) * factor)));
  const b = Math.max(0, Math.min(255, Math.round((num & 255) * factor)));
  const toHex = (c: number) => c.toString(16).padStart(2, '0').toUpperCase();
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

const UNCLAIMED_PROVINCE_PALETTE: readonly string[] = [
  '#7A8EA3',
  '#6E849B',
  '#879AB0',
  '#73889E',
  '#8294A8',
  '#6B8096',
];

function parseSixDigitHex(hex: string | undefined): [number, number, number] | null {
  if (!hex) return null;
  const clean = hex.trim();
  const shortMatch = /^#([0-9a-fA-F]{3})$/.exec(clean);
  if (shortMatch) {
    const s = shortMatch[1];
    return [
      parseInt(s[0] + s[0], 16),
      parseInt(s[1] + s[1], 16),
      parseInt(s[2] + s[2], 16),
    ];
  }
  const match = /^#([0-9a-fA-F]{6})/.exec(clean);
  if (!match) return null;
  const num = parseInt(match[1], 16);
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) * 0.5;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) / 6;
  else if (max === gn) h = ((bn - rn) / d + 2) / 6;
  else h = ((rn - gn) / d + 4) / 6;
  return [h * 360, s, l];
}

function hslToHex(hDeg: number, s: number, l: number): string {
  const h = (((hDeg % 360) + 360) % 360) / 360;
  const sc = Math.max(0, Math.min(1, s));
  const lc = Math.max(0, Math.min(1, l));
  const hue2rgb = (p: number, q: number, tInput: number): number => {
    let t = tInput;
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };

  let r: number;
  let g: number;
  let b: number;
  if (sc === 0) {
    r = lc;
    g = lc;
    b = lc;
  } else {
    const q = lc < 0.5 ? lc * (1 + sc) : lc + sc - lc * sc;
    const p = 2 * lc - q;
    r = hue2rgb(p, q, h + 1 / 3);
    g = hue2rgb(p, q, h);
    b = hue2rgb(p, q, h - 1 / 3);
  }
  const toHex = (v: number) =>
    Math.max(0, Math.min(255, Math.round(v * 255)))
      .toString(16)
      .padStart(2, '0')
      .toUpperCase();
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function hashStringDeterministic(text: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/**
 * Resolves fill and border colors for a secondary province:
 * - Explicit province hex color is preserved directly;
 * - Otherwise derives a harmonious tint/hue shift from the parent realm color;
 * - Unclaimed provinces receive a refined slate blue-gray tone.
 */
export function deriveProvinceColors(
  explicitColor: string | undefined,
  parentRealmColor: string | undefined,
  provinceId: string,
): { color: string; borderColor: string } {
  const explicitRgb = parseSixDigitHex(explicitColor);
  if (explicitRgb) {
    const toHex = (c: number) => c.toString(16).padStart(2, '0').toUpperCase();
    const color = `#${toHex(explicitRgb[0])}${toHex(explicitRgb[1])}${toHex(explicitRgb[2])}`;
    return { color, borderColor: darkenHexColor(color, 0.66) };
  }

  const h = hashStringDeterministic(provinceId);
  const parentRgb = parseSixDigitHex(parentRealmColor);
  if (parentRgb) {
    const [hue, sat, light] = rgbToHsl(parentRgb[0], parentRgb[1], parentRgb[2]);
    const hueOffset = ((h % 7) - 3) * 5.5; // -16.5° .. +16.5°
    const lightOffset = 0.05 + (((h >>> 4) % 5) - 1) * 0.025; // +0.025 .. +0.125
    const nextSat = Math.max(0.18, Math.min(0.75, sat * 0.88));
    const nextLight = Math.max(0.36, Math.min(0.78, light + lightOffset));
    const color = hslToHex(hue + hueOffset, nextSat, nextLight);
    return { color, borderColor: darkenHexColor(color, 0.64) };
  }

  const color = UNCLAIMED_PROVINCE_PALETTE[h % UNCLAIMED_PROVINCE_PALETTE.length];
  return { color, borderColor: darkenHexColor(color, 0.64) };
}

/**
 * Returns counts of all materialized entities in a `MapDocumentV1`.
 */
export function getEntityCounts(doc: MapDocumentV1): EntityCounts {
  return {
    regions: doc.layers.regions.length,
    realms: doc.layers.realms.length,
    provinces: doc.layers.provinces?.length ?? 0,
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
  layer: 'regions' | 'realms' | 'provinces' | 'settlements' | 'routes' | 'annotations',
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
    case 'provinces': {
      if (scene?.provinces) {
        const rendered = scene.provinces.find((p) => p.id === entityId);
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
      const entity = (doc.layers.provinces ?? []).find((p) => p.id === entityId);
      if (!entity) return null;
      if (entity.polygons.length > 0) {
        const boxes: BBox[] = [];
        for (const poly of entity.polygons) {
          if (poly[0] && poly[0].length > 0) {
            boxes.push(computeBBox(poly[0]));
          }
        }
        if (boxes.length > 0) {
          return mergeBBoxes(boxes);
        }
      }
      return padPointBounds(entity.labelAnchor, 110);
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
