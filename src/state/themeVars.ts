/**
 * World Map Studio — Theme CSS Custom Property Synchronization
 *
 * Keeps the frosted UI chrome visually harmonized with the active map theme
 * (Parchment Fantasy / Modern Atlas / Dark Tactical).
 */

import type { ThemeTokens } from '../schema';

function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.trim().replace('#', '');
  if (clean.length === 3) {
    const r = parseInt(clean[0] + clean[0], 16);
    const g = parseInt(clean[1] + clean[1], 16);
    const b = parseInt(clean[2] + clean[2], 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  if (clean.length >= 6) {
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  return hex;
}

export function buildThemeCssVariables(theme: ThemeTokens): Record<string, string> {
  const surfaceAlpha = theme.isDark ? 0.86 : 0.88;
  const elevatedAlpha = theme.isDark ? 0.94 : 0.95;
  const borderAlpha = theme.isDark ? 0.72 : 0.65;

  const surface = hexToRgba(theme.ui.surface, surfaceAlpha);
  const surfaceElevated = hexToRgba(theme.ui.surfaceElevated, elevatedAlpha);
  const surfaceHover = hexToRgba(theme.ui.accent, theme.isDark ? 0.16 : 0.1);
  const border = hexToRgba(theme.ui.border, borderAlpha);
  const borderStrong = hexToRgba(theme.ui.accent, theme.isDark ? 0.45 : 0.36);
  const accentSoft = hexToRgba(theme.ui.accent, theme.isDark ? 0.2 : 0.13);
  const dangerSoft = hexToRgba(theme.ui.danger, theme.isDark ? 0.2 : 0.12);
  const shadow = theme.isDark
    ? '0 16px 36px -12px rgba(2, 6, 23, 0.7), 0 2px 10px -2px rgba(2, 6, 23, 0.45)'
    : '0 12px 30px -12px rgba(28, 22, 16, 0.2), 0 2px 8px -2px rgba(28, 22, 16, 0.08)';

  return {
    '--wms-surface': surface,
    '--wms-surface-solid': theme.ui.surface,
    '--wms-surface-elevated': surfaceElevated,
    '--wms-surface-hover': surfaceHover,
    '--wms-border': border,
    '--wms-border-strong': borderStrong,
    '--wms-text': theme.ui.textPrimary,
    '--wms-text-muted': theme.ui.textSecondary,
    '--wms-accent': theme.ui.accent,
    '--wms-accent-soft': accentSoft,
    '--wms-accent-text': theme.ui.accentText,
    '--wms-danger': theme.ui.danger,
    '--wms-danger-soft': dangerSoft,
    '--wms-shadow': shadow,
    '--wms-font-sans': theme.typography.sansFamily,
    '--wms-font-serif': theme.typography.serifFamily,
    '--wms-font-mono': theme.typography.monoFamily,
    /* Harmonized .wm-* runtime bridge custom property aliases */
    '--wm-bg': theme.ui.surface,
    '--wm-surface': surface,
    '--wm-surface-elevated': surfaceElevated,
    '--wm-surface-hover': surfaceHover,
    '--wm-border': border,
    '--wm-border-strong': borderStrong,
    '--wm-text': theme.ui.textPrimary,
    '--wm-text-muted': theme.ui.textSecondary,
    '--wm-accent': theme.ui.accent,
    '--wm-accent-soft': accentSoft,
    '--wm-accent-text': theme.ui.accentText,
    '--wm-danger': theme.ui.danger,
    '--wm-danger-soft': dangerSoft,
    '--wm-shadow': shadow,
    '--wm-font-sans': theme.typography.sansFamily,
    '--wm-font-serif': theme.typography.serifFamily,
    '--wm-font-mono': theme.typography.monoFamily,
  };
}
