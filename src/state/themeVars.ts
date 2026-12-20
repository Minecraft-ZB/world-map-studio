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

  return {
    '--wms-surface': hexToRgba(theme.ui.surface, surfaceAlpha),
    '--wms-surface-solid': theme.ui.surface,
    '--wms-surface-elevated': hexToRgba(theme.ui.surfaceElevated, elevatedAlpha),
    '--wms-surface-hover': hexToRgba(theme.ui.accent, theme.isDark ? 0.16 : 0.1),
    '--wms-border': hexToRgba(theme.ui.border, borderAlpha),
    '--wms-border-strong': hexToRgba(theme.ui.accent, theme.isDark ? 0.45 : 0.36),
    '--wms-text': theme.ui.textPrimary,
    '--wms-text-muted': theme.ui.textSecondary,
    '--wms-accent': theme.ui.accent,
    '--wms-accent-soft': hexToRgba(theme.ui.accent, theme.isDark ? 0.2 : 0.13),
    '--wms-accent-text': theme.ui.accentText,
    '--wms-danger': theme.ui.danger,
    '--wms-danger-soft': hexToRgba(theme.ui.danger, theme.isDark ? 0.2 : 0.12),
    '--wms-shadow': theme.isDark
      ? '0 16px 36px -12px rgba(2, 6, 23, 0.7), 0 2px 10px -2px rgba(2, 6, 23, 0.45)'
      : '0 12px 30px -12px rgba(28, 22, 16, 0.2), 0 2px 8px -2px rgba(28, 22, 16, 0.08)',
    '--wms-font-sans': theme.typography.sansFamily,
    '--wms-font-serif': theme.typography.serifFamily,
    '--wms-font-mono': theme.typography.monoFamily,
  };
}
