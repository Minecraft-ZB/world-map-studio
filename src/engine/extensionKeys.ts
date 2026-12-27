/**
 * World Map Studio — Pure Extension Namespace Keys (`src/engine/extensionKeys.ts`)
 *
 * ZERO imports, ZERO side effects.
 * Shared foundation leaf so `src/generators/**` can reference canonical `wms.*`
 * extension keys without creating any runtime cycle with `src/engine/generator.ts`.
 */

export const CUSTOM_GEOMETRY_EXTENSION_KEY = 'wms.customGeometry' as const;
export const FREE_CANVAS_EXTENSION_KEY = 'wms.freeCanvas' as const;
export const STREET_LAYOUT_EXTENSION_KEY = 'wms.streetLayout' as const;
export const STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY =
  'wms.streetLayoutsByLayer' as const;
export const CITY_BLUEPRINT_EXTENSION_KEY = 'wms.cityBlueprint' as const;
