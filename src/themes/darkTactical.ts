/**
 * Theme 3: Dark Tactical Command (深色战术政区)
 *
 * Deep charcoal-navy oceans with subtle coordinate grid, high-legibility slate-gray
 * landmasses with luminous cyan coastal aura, crisp contour relief, neon-accented
 * faction territories without glare blowout, and illuminated rail corridors.
 */

import type { ThemeTokens } from '../schema';

export const DARK_TACTICAL_THEME: ThemeTokens = {
  id: 'dark-tactical',
  name: '深色战术政区',
  description: '深蓝炭海网格底图、高对比石板灰陆地与海岸微光描边，搭配清晰霓虹感势力边界与高亮铁路走廊，极度适配深色沙盘推演。',
  isDark: true,
  ocean: {
    deep: '#060c16',
    mid: '#0b1626',
    shallow: '#122640',
    coastRipple: '#3b8ec4',
    coastRippleCount: 2,
    gridLine: 'rgba(96, 165, 250, 0.18)',
  },
  land: {
    base: '#2b3a4d',
    paperTextureOpacity: 0.05,
    coastlineStroke: '#66c7ff',
    coastlineWidth: 1.9,
    coastGlow: 'rgba(56, 189, 248, 0.42)',
    contourLine: 'rgba(154, 203, 245, 0.24)',
    hillshadeOpacity: 0.28,
  },
  biomes: {
    ocean: '#091322',
    shallow_sea: '#122742',
    lake: '#153a5e',
    tundra: '#38495c',
    snow: '#667d96',
    taiga: '#284241',
    temperate_forest: '#2c483f',
    grassland: '#334a41',
    desert: '#4f4636',
    savanna: '#444637',
    tropical_forest: '#26473d',
    wetland: '#2a424a',
    mountain: '#475468',
    farmland: '#42503a',
  },
  water: {
    riverStroke: '#56ccf2',
    lakeFill: '#153b5e',
    lakeStroke: '#56ccf2',
  },
  realms: {
    fillOpacity: 0.28,
    borderWidth: 2.5,
    innerBorderWidth: 4.5,
    innerGlowOpacity: 0.34,
    borderDash: [],
    palette: [
      '#fb4967',
      '#38bdf8',
      '#fbbf24',
      '#34d399',
      '#a78bfa',
      '#f97316',
      '#2dd4bf',
      '#e879f9',
    ],
  },
  routes: {
    roadColor: '#cbd5e1',
    roadWidth: 1.55,
    railwayColor: '#38bdf8',
    railwayTieColor: '#e0f2fe',
    railwayWidth: 2.9,
    seaLaneColor: '#22d3ee',
    seaLaneWidth: 1.5,
    buildingColor: '#fbbf24',
    disruptedColor: '#fb7185',
  },
  settlements: {
    capitalFill: '#f59e0b',
    capitalStroke: '#fef3c7',
    cityFill: '#0f172a',
    cityStroke: '#56ccf2',
    townFill: '#1e293b',
    townStroke: '#cbd5e1',
    damagedColor: '#fb7185',
    ruinedColor: '#64748b',
    buildingColor: '#fbbf24',
  },
  features: {
    mountainStroke: '#8ba0b8',
    mountainFill: '#47586e',
    mountainSnow: '#cbd5e1',
    treeStroke: '#4c8f78',
    treeFill: '#295748',
    duneStroke: '#9c8663',
  },
  typography: {
    serifFamily:
      "'Georgia', 'Songti SC', 'Noto Serif SC', serif",
    sansFamily:
      "'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
    monoFamily:
      "'Cascadia Mono', 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace",
    realmColor: '#f8fafc',
    regionColor: '#dbeafe',
    settlementColor: '#ffffff',
    waterColor: '#7dd3fc',
    haloColor: '#050b14',
    haloWidth: 4.0,
  },
  decorations: {
    frameStroke: '#60a5fa',
    compassPrimary: '#7dd3fc',
    compassSecondary: '#94a3b8',
    scaleBarFill: '#7dd3fc',
    scaleBarStroke: '#bae6fd',
    vignetteColor: '#020617',
    vignetteOpacity: 0.3,
  },
  overlays: {
    selectionRing: '#38bdf8',
    hoverRing: '#2dd4bf',
    partyColor: '#60a5fa',
    armyColor: '#fb7185',
    questColor: '#fbbf24',
    alertColor: '#f43f5e',
  },
  ui: {
    surface: '#0d1522',
    surfaceElevated: '#152033',
    border: '#334a6b',
    textPrimary: '#f1f5f9',
    textSecondary: '#cbd5e1',
    accent: '#38bdf8',
    accentText: '#08101c',
    danger: '#f43f5e',
  },
};
