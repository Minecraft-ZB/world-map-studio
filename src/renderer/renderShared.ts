/**
 * World Map Studio — Shared Pure Headless Rendering Helpers
 *
 * Breaks the `canvasRenderer <-> overlayModel` runtime cycle (ARCH-01).
 * Zero DOM / Canvas / React dependencies.
 */

import type {
  BoundaryAnchor,
  RouteEntity,
  StreetLayoutScene,
  ThemeTokens,
  Vec2,
} from '../schema';
import type { PositionedLabel } from './labels';
import { pointInRing } from './streetLayoutGeometry';

function parseHexLuminance(color: string): number | null {
  const s = color.trim();
  let hex = '';
  if (/^#[0-9a-fA-F]{3}$/.test(s)) {
    hex = s[1] + s[1] + s[2] + s[2] + s[3] + s[3];
  } else if (/^#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?$/.test(s)) {
    hex = s.slice(1, 7);
  } else {
    return null;
  }
  const toLinear = (v: number): number => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  const r = toLinear(parseInt(hex.slice(0, 2), 16));
  const g = toLinear(parseInt(hex.slice(2, 4), 16));
  const b = toLinear(parseInt(hex.slice(4, 6), 16));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function getThemeFallbackLabelColor(
  style: PositionedLabel['style'],
  theme: ThemeTokens,
): string {
  switch (style) {
    case 'realm':
      return theme.typography.realmColor;
    case 'province':
    case 'region':
      return theme.typography.regionColor;
    case 'water':
      return theme.typography.waterColor;
    default:
      return theme.typography.settlementColor;
  }
}

/**
 * Resolves legible label ink color across all 4 themes.
 * On dark themes (`theme.isDark`), overrides realm/province colors and any
 * overly dark custom/engine hex colors (`L < 0.22`) so labels never vanish
 * dark-on-dark (REND-17).
 */
export function resolveLabelColor(
  label: PositionedLabel,
  theme: ThemeTokens,
): string {
  if (theme.isDark && label.style === 'realm') {
    return theme.typography.realmColor;
  }
  if (theme.isDark && label.style === 'province') {
    return theme.typography.regionColor;
  }
  if (label.color) {
    if (theme.isDark) {
      const lum = parseHexLuminance(label.color);
      if (lum !== null && lum < 0.22) {
        return getThemeFallbackLabelColor(label.style, theme);
      }
    }
    return label.color;
  }
  return getThemeFallbackLabelColor(label.style, theme);
}

/**
 * Resolves font family for cartographic labels across themes.
 */
export function resolveLabelFontFamily(
  label: PositionedLabel,
  theme: ThemeTokens,
): string {
  if (
    label.style === 'realm' ||
    label.style === 'province' ||
    label.style === 'region' ||
    label.style === 'water'
  ) {
    return theme.id === 'modern-atlas'
      ? theme.typography.sansFamily
      : theme.typography.serifFamily;
  }
  if (theme.id === 'parchment-fantasy') {
    return theme.typography.serifFamily;
  }
  return theme.typography.sansFamily;
}

/**
 * On street-layout city maps, hides inherited/generated overworld dashed routes
 * (`source !== 'manual'` or `kind === 'air_lane'`) so they never slash across the
 * city interior, palace courtyard, or open sea. Real streets, rails, bridges, and
 * sea lanes are rendered natively inside `drawStreetLayout`.
 */
export function filterStreetLayoutRoutes(
  routes: readonly RouteEntity[],
  hasStreetLayout: boolean,
): readonly RouteEntity[] {
  if (!hasStreetLayout || routes.length === 0) return routes;
  return routes.filter((r) => r.source === 'manual' && r.kind !== 'air_lane');
}

const OPEN_WATER_ANCHOR_BLOCK_KINDS = new Set<string>([
  'harbor',
  'sea',
  'ocean',
  'river',
  'canal',
  'lake',
]);

/**
 * Filters external edge signpost anchors (`boundaryAnchors`) on street-layout cities:
 *   - Drops `air_lane` airplane pills over historic copperplate cities
 *   - Drops land `road` / `railway` anchors whose edge point falls inside open water
 *     (harbor, sea, ocean, river, canal, or lake polygons touching the boundary).
 */
export function filterStreetLayoutBoundaryAnchors(
  anchors: readonly BoundaryAnchor[] | undefined,
  layout: StreetLayoutScene | undefined,
  sceneWidth: number,
  sceneHeight: number,
): readonly BoundaryAnchor[] {
  if (!anchors || anchors.length === 0) return [];
  if (!layout) return anchors;

  const waterPolys = (layout.waterFeatures ?? [])
    .filter((wf) => OPEN_WATER_ANCHOR_BLOCK_KINDS.has(wf.kind) && wf.polygon.length >= 3)
    .map((wf) => wf.polygon);

  const isInsideOpenWater = (pt: Vec2): boolean => {
    for (let i = 0; i < waterPolys.length; i += 1) {
      if (pointInRing(pt, waterPolys[i])) return true;
    }
    return false;
  };

  return anchors.filter((anchor) => {
    if (anchor.kind === 'air_lane') return false;
    if (anchor.kind === 'road' || anchor.kind === 'railway') {
      const x = Number.isFinite(anchor.position[0])
        ? anchor.position[0]
        : anchor.edge === 'west'
          ? 0
          : anchor.edge === 'east'
            ? sceneWidth
            : anchor.edgeOffset * sceneWidth;
      const y = Number.isFinite(anchor.position[1])
        ? anchor.position[1]
        : anchor.edge === 'north'
          ? 0
          : anchor.edge === 'south'
            ? sceneHeight
            : anchor.edgeOffset * sceneHeight;
      const probeX =
        anchor.edge === 'west' ? x + 28 : anchor.edge === 'east' ? x - 28 : x;
      const probeY =
        anchor.edge === 'north' ? y + 28 : anchor.edge === 'south' ? y - 28 : y;
      if (isInsideOpenWater([x, y]) || isInsideOpenWater([probeX, probeY])) {
        return false;
      }
    }
    return true;
  });
}

/**
 * Strips illegal XML 1.0 control characters before escaping the 5 XML entities
 * (REND-14).
 */
export function escapeXmlSafe(value: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g, '');
  return cleaned
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Sanitizes an SVG element ID while avoiding collisions when non-ASCII
 * characters (e.g., CJK names) are stripped (REND-14).
 */
export function sanitizeSvgIdSafe(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_');
  const prefixed = /^[a-zA-Z_]/.test(cleaned) ? cleaned : `id_${cleaned}`;
  if (cleaned === raw) {
    return prefixed;
  }
  let h = 2166136261;
  for (let i = 0; i < raw.length; i += 1) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${prefixed}_${(h >>> 0).toString(36)}`;
}
