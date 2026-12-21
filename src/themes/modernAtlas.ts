/**
 * Theme 2: Modern Relief & Grand Strategy Atlas (策略大地图 · 现代地形图册)
 *
 * Crisp hypsometric relief cartography (bathymetric blues, verdant lowlands,
 * amber steppes, rocky sienna mountains, alpine snow) paired with cohesive
 * grand-strategy translucent realm washes and bold inner borders; toggling off
 * the political layer reveals a clean modern topographic relief atlas.
 */

import type { ThemeTokens } from '../schema';

export const MODERN_ATLAS_THEME: ThemeTokens = {
  id: 'modern-atlas',
  name: '现代地图册地形',
  description: '立体自然分层设色底（青绿低地→琥珀荒原→岩褐山脉→雪线）与策略大地图浓郁半透明政区和粗实内描边，关政区即纯净地形图。',
  isDark: false,
  ocean: {
    deep: '#245580',
    mid: '#3e7aa9',
    shallow: '#8bc0de',
    coastRipple: '#2a628f',
    coastRippleCount: 2,
    gridLine: 'rgba(24, 52, 82, 0.14)',
  },
  land: {
    base: '#d9e4c5',
    paperTextureOpacity: 0.04,
    coastlineStroke: '#234a6b',
    coastlineWidth: 1.7,
    coastGlow: 'rgba(35, 74, 107, 0.16)',
    contourLine: 'rgba(84, 72, 54, 0.26)',
    hillshadeOpacity: 0.28,
  },
  biomes: {
    ocean: '#3973a1',
    shallow_sea: '#86bcdb',
    lake: '#61a1cc',
    tundra: '#c9d2c7',
    snow: '#f5f8fa',
    taiga: '#8fb292',
    temperate_forest: '#97be8a',
    grassland: '#c4db9e',
    desert: '#e6c88c',
    savanna: '#d9cb86',
    tropical_forest: '#73ad79',
    wetland: '#8db8a4',
    mountain: '#a88463',
    farmland: '#d7dd94',
  },
  water: {
    riverStroke: '#2672ad',
    lakeFill: '#6ba9d2',
    lakeStroke: '#25608d',
  },
  realms: {
    fillOpacity: 0.3,
    borderWidth: 2.4,
    innerBorderWidth: 5.5,
    innerGlowOpacity: 0.36,
    borderDash: [],
    palette: [
      '#b83b3b',
      '#276d94',
      '#c9821f',
      '#2f7f55',
      '#6f4c9c',
      '#b85c2c',
      '#35589e',
      '#267e79',
    ],
  },
  routes: {
    roadColor: '#7a5a44',
    roadWidth: 1.55,
    railwayColor: '#1f2937',
    railwayTieColor: '#f8fafc',
    railwayWidth: 2.8,
    seaLaneColor: '#1d5b8a',
    seaLaneWidth: 1.45,
    buildingColor: '#d97706',
    disruptedColor: '#dc2626',
  },
  settlements: {
    capitalFill: '#dc2626',
    capitalStroke: '#ffffff',
    cityFill: '#ffffff',
    cityStroke: '#1e293b',
    townFill: '#f1f5f9',
    townStroke: '#334155',
    damagedColor: '#ea580c',
    ruinedColor: '#64748b',
    buildingColor: '#d97706',
  },
  features: {
    mountainStroke: '#5d4a3a',
    mountainFill: '#9a7d62',
    mountainSnow: '#f8fafc',
    treeStroke: '#366842',
    treeFill: '#6ea36b',
    duneStroke: '#b28f52',
  },
  typography: {
    serifFamily:
      "'Georgia', 'Songti SC', 'Noto Serif SC', 'Times New Roman', serif",
    sansFamily:
      "'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
    monoFamily:
      "'Cascadia Mono', 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace",
    realmColor: '#1a2536',
    regionColor: '#3f5166',
    settlementColor: '#0f172a',
    waterColor: '#19507a',
    haloColor: '#ffffff',
    haloWidth: 3.4,
  },
  decorations: {
    frameStroke: '#334155',
    compassPrimary: '#1e293b',
    compassSecondary: '#64748b',
    scaleBarFill: '#1e293b',
    scaleBarStroke: '#334155',
    vignetteColor: '#0f172a',
    vignetteOpacity: 0.08,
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
    surface: '#f4f7fb',
    surfaceElevated: '#ffffff',
    border: '#cbd5e1',
    textPrimary: '#0f172a',
    textSecondary: '#475569',
    accent: '#1d4ed8',
    accentText: '#ffffff',
    danger: '#dc2626',
  },
};
