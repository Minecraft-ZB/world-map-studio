/**
 * World Map Studio — Cartographic Themes Registry
 *
 * Pure TypeScript, zero React / DOM dependencies.
 * All four built-in themes implement the complete ThemeTokens contract.
 */

import type { ThemeTokens } from '../schema/engine-contract';
import { ALL_THEME_IDS, type ThemeId } from '../schema/types';
import { DARK_TACTICAL_THEME } from './darkTactical';
import { MODERN_ATLAS_THEME } from './modernAtlas';
import { PARCHMENT_FANTASY_THEME } from './parchmentFantasy';
import { TRACING_OVERLAY_THEME } from './tracingOverlay';

export const DEFAULT_THEME_ID: ThemeId = 'parchment-fantasy';

export const THEMES: Record<ThemeId, ThemeTokens> = {
  'parchment-fantasy': PARCHMENT_FANTASY_THEME,
  'modern-atlas': MODERN_ATLAS_THEME,
  'dark-tactical': DARK_TACTICAL_THEME,
  'tracing-overlay': TRACING_OVERLAY_THEME,
};

export const THEME_LIST: readonly ThemeTokens[] = ALL_THEME_IDS.map(
  (id) => THEMES[id],
);

/**
 * Resolves a theme ID to its full ThemeTokens object, safely falling back
 * to the default parchment-fantasy theme when omitted or unrecognized.
 */
export function getThemeTokens(themeId?: string): ThemeTokens {
  if (themeId && themeId in THEMES) {
    return THEMES[themeId as ThemeId];
  }
  return THEMES[DEFAULT_THEME_ID];
}

export {
  PARCHMENT_FANTASY_THEME,
  MODERN_ATLAS_THEME,
  DARK_TACTICAL_THEME,
  TRACING_OVERLAY_THEME,
};
