/**
 * World Map Studio — Slim Standalone Offline Browser ESM Bundle Entry
 * (`src/runtime/runtimeBundleEntry.ts`)
 *
 * Used strictly as `build.lib.entry` in `vite.runtime.config.ts` to emit:
 *   - `dist/world-map-runtime.mjs` (< 250 KB, zero React, zero Zod, zero engine/generator)
 *   - `dist/world-map-runtime.css`
 *
 * Unlike `src/runtime/index.ts`, this bundle entry intentionally imports `./runtime.css`
 * and exports ONLY pure runtime bridge modules (NO `converter.ts` / `generator.ts`).
 */

import './runtime.css';

export {
  mountWorldMap,
  type RuntimeMountOptions,
  type MountedWorldMapController,
} from './mountWorldMap';

export {
  RuntimeMapRenderer,
  collectResolvedPlaces,
  extractRuntimeGeometrySlots,
  isSafeRuntimeBackdropUrl,
  resolveRuntimeThemeTokens,
  type RuntimeBackdropImageSlot,
  type RuntimeBathymetrySlot,
  type RuntimeHitResult,
  type RuntimeIncrementalGeometrySlots,
  type RuntimePlacePoint,
  type RuntimeRenderOptions,
  type RuntimeRendererStats,
  type RuntimeThemeMode,
} from './runtimeRenderer';

export {
  renderRuntimeCityLayout,
  resolveRuntimeCityLodTier,
  getRuntimeCityGroundColor,
  type RenderRuntimeCityOptions,
  type RuntimeCityLodTier,
} from './runtimeCityRenderer';

// Pure runtime bridge exports (zero Zod, zero engine/generator)
export * from '../bridge/map-bridge-contract';
export * from '../bridge/spoilers';
export * from '../bridge/evaluator';
export * from '../bridge/briefing';
