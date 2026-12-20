/**
 * World Map Studio — Standalone Offline Browser ESM Runtime Entry
 * (`src/runtime/index.ts`)
 *
 * 100% pure TypeScript, ZERO React / DOM-framework dependencies.
 * Built by `vite.runtime.config.ts` into single-file offline artifacts:
 *   - `dist/world-map-runtime.mjs`
 *   - `dist/world-map-runtime.css`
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

// Re-export complete WorldLoom / SillyTavern bidirectional bridge contract & pure core
// so offline host consumers need only a single `<script type="module">` import.
export * from '../bridge';
