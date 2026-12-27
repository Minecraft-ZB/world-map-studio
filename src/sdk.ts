/**
 * World Map Studio — Public Headless & Browser SDK Entry (`src/sdk.ts`)
 *
 * 100% pure TypeScript with ZERO React or UI component dependencies.
 * Re-exports the complete schema, procedural/living-world engine, WorldLoom
 * 4-layer temporal bridge, framework-free 60 FPS runtime, cartographic themes,
 * Canvas/SVG/PNG renderer, cross-web postMessage integration & SDK client,
 * and pluggable storage/asset adapters.
 */

export * from './schema';
export * from './engine';
export * from './bridge';
export {
  mountWorldMap,
  RuntimeMapRenderer,
  collectResolvedPlaces,
  resolveRuntimeThemeTokens,
  renderRuntimeCityLayout,
  resolveRuntimeCityLodTier,
  getRuntimeCityGroundColor,
  type MountedWorldMapController,
  type RenderRuntimeCityOptions,
  type RuntimeCityLodTier,
  type RuntimeHitResult,
  type RuntimePlacePoint,
  type RuntimeRenderOptions,
  type RuntimeRendererStats,
  type RuntimeThemeMode,
} from './runtime';
export * from './themes';
export * from './renderer';
export * from './integration';
export * from './adapters';

export { openHistory, saveHistory, hasHistory, withoutHistory } from './engine/atlas/history';
export { resolveStreetLayoutForLayer, resolveAllStreetLayoutsByLayer } from './engine/streetLayoutRef';
