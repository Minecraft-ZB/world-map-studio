/**
 * Theme 4: Transparent Tracing Overlay (透明描图轻风格)
 *
 * Tailored for overlaying crisp cartographic markup onto imported user artwork:
 * - When a backdrop image is active, procedural opaque land/ocean fills step out of
 *   the way so the original illustration shines through with optional brightness/opacity
 *   modulation, leaving only high-contrast translucent faction borders, crisp town/airport
 *   icons, double-track railways, arched air corridors, and strong-halo typography.
 * - When no backdrop image is loaded, presents a minimalist warm-white drafting paper
 *   line-art aesthetic with delicate ink coastlines and subtle watercolor washes.
 */

import type { ThemeTokens } from '../schema';

export const TRACING_OVERLAY_THEME: ThemeTokens = {
  id: 'tracing-overlay',
  name: '透明描图',
  description:
    '专配现成原图底图：有底图时自动隐藏程序陆海底色忠实透出原画，仅叠高对比半透明势力疆界、清晰符号与强底衬标注；无底图时呈极简淡纸线稿风。',
  isDark: false,
  ocean: {
    deep: '#e3ebf2',
    mid: '#edf3f8',
    shallow: '#f6f9fc',
    coastRipple: '#7c93a8',
    coastRippleCount: 1,
    gridLine: 'rgba(51, 65, 85, 0.14)',
  },
  land: {
    base: '#fbf9f4',
    paperTextureOpacity: 0.06,
    coastlineStroke: '#334155',
    coastlineWidth: 1.55,
    coastGlow: 'rgba(51, 65, 85, 0.1)',
    contourLine: 'rgba(100, 116, 139, 0.24)',
    hillshadeOpacity: 0.08,
  },
  biomes: {
    ocean: '#edf3f8',
    shallow_sea: '#f6f9fc',
    lake: '#e6f0f7',
    tundra: '#f2f3ef',
    snow: '#ffffff',
    taiga: '#eef3ec',
    temperate_forest: '#eef4ea',
    grassland: '#f6f7ee',
    desert: '#faf4e6',
    savanna: '#f7f4e8',
    tropical_forest: '#e8f2e9',
    wetland: '#eaf2ef',
    mountain: '#f0ece4',
    farmland: '#f7f4e2',
  },
  water: {
    riverStroke: '#2563eb',
    lakeFill: '#dbeafe',
    lakeStroke: '#1d4ed8',
  },
  realms: {
    fillOpacity: 0.2,
    borderWidth: 2.6,
    innerBorderWidth: 5.2,
    innerGlowOpacity: 0.34,
    borderDash: [],
    palette: [
      '#dc2626',
      '#2563eb',
      '#d97706',
      '#059669',
      '#7c3aed',
      '#e11d48',
      '#0891b2',
      '#4f46e5',
    ],
  },
  routes: {
    roadColor: '#475569',
    roadWidth: 1.7,
    railwayColor: '#0f172a',
    railwayTieColor: '#ffffff',
    railwayWidth: 2.9,
    seaLaneColor: '#0369a1',
    seaLaneWidth: 1.55,
    buildingColor: '#d97706',
    disruptedColor: '#dc2626',
  },
  settlements: {
    capitalFill: '#f59e0b',
    capitalStroke: '#0f172a',
    cityFill: '#ffffff',
    cityStroke: '#0f172a',
    townFill: '#f8fafc',
    townStroke: '#334155',
    damagedColor: '#ea580c',
    ruinedColor: '#64748b',
    buildingColor: '#d97706',
  },
  features: {
    mountainStroke: '#475569',
    mountainFill: '#e2e8f0',
    mountainSnow: '#ffffff',
    treeStroke: '#4d6b57',
    treeFill: '#d9eadb',
    duneStroke: '#a68b5b',
  },
  typography: {
    serifFamily:
      "'Georgia', 'Songti SC', 'Noto Serif SC', 'Times New Roman', serif",
    sansFamily:
      "'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
    monoFamily:
      "'Cascadia Mono', 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace",
    realmColor: '#0f172a',
    regionColor: '#334155',
    settlementColor: '#090d16',
    waterColor: '#1d4ed8',
    haloColor: '#ffffff',
    haloWidth: 4.3,
  },
  decorations: {
    frameStroke: '#475569',
    compassPrimary: '#1e293b',
    compassSecondary: '#64748b',
    scaleBarFill: '#1e293b',
    scaleBarStroke: '#475569',
    vignetteColor: '#0f172a',
    vignetteOpacity: 0.04,
  },
  overlays: {
    selectionRing: '#2563eb',
    hoverRing: '#0284c7',
    partyColor: '#2563eb',
    armyColor: '#dc2626',
    questColor: '#d97706',
    alertColor: '#e11d48',
  },
  ui: {
    surface: '#f8f7f4',
    surfaceElevated: '#ffffff',
    border: '#d6d3cb',
    textPrimary: '#0f172a',
    textSecondary: '#475569',
    accent: '#0284c7',
    accentText: '#ffffff',
    danger: '#dc2626',
  },
};
