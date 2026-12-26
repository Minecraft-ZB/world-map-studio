/**
 * World Map Studio — Browser Bundle Entry (`src/runtime/entry.ts`)
 *
 * Includes `runtime.css` ONLY in the browser bundle built by `vite.runtime.config.ts`.
 * Headless consumers (`src/sdk.ts`, Node ESM) import `src/runtime/index.ts` directly
 * with ZERO CSS import side effects.
 */

import './runtime.css';
export * from './index';
