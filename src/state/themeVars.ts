/**
 * World Map Studio — Theme CSS Custom Property Synchronization
 *
 * Keeps the frosted UI chrome visually harmonized and strictly high-contrast
 * across all 4 built-in map themes:
 * - Parchment Fantasy (`parchment-fantasy`)
 * - Modern Atlas (`modern-atlas`)
 * - Dark Tactical (`dark-tactical`)
 * - Tracing Overlay (`tracing-overlay`)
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
  const isTracing = (theme.id as string) === 'tracing-overlay';
  const isModern = theme.id === 'modern-atlas';

  const surfaceAlpha = theme.isDark ? 0.92 : isTracing || isModern ? 0.93 : 0.9;
  const elevatedAlpha = theme.isDark ? 0.96 : isTracing || isModern ? 0.97 : 0.95;
  const borderAlpha = theme.isDark ? 0.85 : isTracing || isModern ? 0.86 : 0.72;

  const surface = hexToRgba(theme.ui.surface, surfaceAlpha);
  const surfaceElevated = hexToRgba(theme.ui.surfaceElevated, elevatedAlpha);
  const surfaceHover = hexToRgba(theme.ui.accent, theme.isDark ? 0.2 : isModern ? 0.12 : 0.11);
  const border = hexToRgba(theme.ui.border, borderAlpha);
  const borderStrong = hexToRgba(theme.ui.accent, theme.isDark ? 0.56 : 0.42);
  const accentSoft = hexToRgba(theme.ui.accent, theme.isDark ? 0.22 : 0.14);
  const dangerSoft = hexToRgba(theme.ui.danger, theme.isDark ? 0.22 : 0.13);

  // Reinforce muted-text contrast on Modern Atlas and Dark Tactical chrome over vivid oceans/images
  const textPrimary = theme.isDark ? '#f8fafc' : theme.ui.textPrimary;
  const textSecondary = isModern
    ? '#334155'
    : theme.isDark
      ? '#cbd5e1'
      : theme.ui.textSecondary;

  const warningColor = theme.isDark ? '#fbbf24' : '#b45309';
  const warningSoft = theme.isDark
    ? 'rgba(251, 191, 36, 0.22)'
    : 'rgba(217, 119, 6, 0.15)';

  const shadow = theme.isDark
    ? '0 16px 36px -12px rgba(2, 6, 23, 0.78), 0 2px 10px -2px rgba(2, 6, 23, 0.55)'
    : isTracing
      ? '0 12px 32px -10px rgba(15, 23, 42, 0.28), 0 2px 10px -2px rgba(15, 23, 42, 0.14)'
      : '0 12px 30px -12px rgba(28, 22, 16, 0.22), 0 2px 8px -2px rgba(28, 22, 16, 0.1)';

  return {
    '--wms-surface': surface,
    '--wms-surface-solid': theme.ui.surface,
    '--wms-surface-elevated': surfaceElevated,
    '--wms-surface-hover': surfaceHover,
    '--wms-border': border,
    '--wms-border-strong': borderStrong,
    '--wms-text': textPrimary,
    '--wms-text-muted': textSecondary,
    '--wms-accent': theme.ui.accent,
    '--wms-accent-soft': accentSoft,
    '--wms-accent-text': theme.ui.accentText,
    '--wms-danger': theme.ui.danger,
    '--wms-danger-soft': dangerSoft,
    '--wms-warning': warningColor,
    '--wms-warning-soft': warningSoft,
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
    '--wm-text': textPrimary,
    '--wm-text-muted': textSecondary,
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
