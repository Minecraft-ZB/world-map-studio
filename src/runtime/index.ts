/**
 * World Map Studio — Public Framework-Free Runtime Module Entry (`src/runtime/index.ts`)
 *
 * 100% pure TypeScript, ZERO React / DOM-framework dependencies, ZERO CSS side-effect
 * imports so pure Node.js Headless `import('./src/sdk.ts')` executes cleanly.
 * (The standalone offline browser bundle `vite.runtime.config.ts` uses
 *  `src/runtime/runtimeBundleEntry.ts` which imports `./runtime.css`.)
 */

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

// Preserve full backward-compatible bridge exports for tests & embedded consumers.
export * from '../bridge';
