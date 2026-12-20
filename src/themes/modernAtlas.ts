/**
 * Theme 2: Modern Relief Atlas (现代地图册地形)
 *
 * Classic hypsometric cartography with bathymetric ocean blues, natural
 * lowland greens to alpine ochre/snow gradients, crisp slate political borders,
 * alternating black-and-white railways, and clean sans-serif typography.
 */

import type { ThemeTokens } from '../schema';

export const MODERN_ATLAS_THEME: ThemeTokens = {
  id: 'modern-atlas',
  name: '现代地图册地形',
  description: '经典自然分层设色与轻柔和山体立体感，搭配利落无衬线地名与现代黑白间隔铁路，适合写实世界观与百科。',
  isDark: false,
  ocean: {
    deep: '#2f6592',
    mid: '#4d88b6',
    shallow: '#93c4df',
    coastRipple: '#336c99',
    coastRippleCount: 2,
    gridLine: 'rgba(28, 56, 88, 0.14)',
  },
  land: {
    base: '#dce7cf',
    paperTextureOpacity: 0.03,
    coastlineStroke: '#2b5478',
    coastlineWidth: 1.6,
    contourLine: 'rgba(72, 92, 78, 0.22)',
    hillshadeOpacity: 0.22,
  },
  biomes: {
    ocean: '#447fae',
    shallow_sea: '#8ec0dc',
    lake: '#6da9d0',
    tundra: '#cfd7cf',
    snow: '#f4f7f9',
    taiga: '#9fbc9f',
    temperate_forest: '#a7c89a',
    grassland: '#cde0b2',
    desert: '#ead7a7',
    savanna: '#dfda9f',
    tropical_forest: '#85b887',
    wetland: '#9ec2b0',
    mountain: '#b99f83',
  },
  water: {
    riverStroke: '#2e7bb5',
    lakeFill: '#74b0d6',
    lakeStroke: '#2c6896',
  },
  realms: {
    fillOpacity: 0.22,
    borderWidth: 2.0,
    borderDash: [],
    palette: [
      '#c85148',
      '#2e7d9b',
      '#d48d2a',
      '#3c8f62',
      '#7b5ea7',
      '#c66d3b',
      '#3f63a8',
      '#2f8f88',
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
    mountainStroke: '#6c5a4b',
    mountainFill: '#a89079',
    mountainSnow: '#f8fafc',
    treeStroke: '#3c6e47',
    treeFill: '#78ab74',
    duneStroke: '#b7975c',
  },
  typography: {
    serifFamily:
      "'Georgia', 'Songti SC', 'Noto Serif SC', 'Times New Roman', serif",
    sansFamily:
      "'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
    monoFamily:
      "'Cascadia Mono', 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace",
    realmColor: '#1e293b',
    regionColor: '#475569',
    settlementColor: '#0f172a',
    waterColor: '#1d5682',
    haloColor: '#ffffff',
    haloWidth: 3.2,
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
