/**
 * World Map Studio — City Street Layout — Theme Palettes, Surface/Zone Colors & Landmark/Building Styling
 *
 * Pure TypeScript, zero React dependencies.
 */

import type {
  CityLandmarkCategory,
  CityLandmarkRingHint,
  CityLandmarkSize,
  CityUrbanZoneArchetype,
  RenderedCityLandmark,
  StreetBlockKind,
  StreetBuildingFootprint,
  StreetLayoutScene,
  StreetVerticalLink,
  ThemeTokens,
} from '../../schema';
import { blendHexColors, enforceCopperplateLightLuminance } from './geometry/lod';
import {
  derivePitchedRoofColors,
  resolveRingAwareRoofColor,
  type PitchedRoofShadingColors,
} from './geometry/roofGeometry';

/**
 * Blink Canvas2D has an O(N^2) bug in `closePath()` when thousands of subpaths are
 * accumulated into a single `beginPath()` before `fill()`/`stroke()`. Flushing every
 * 128 polygons/items yields a ~73x speedup with 100% pixel-identical output!
 */
export const CANVAS_PATH_CHUNK = 128;

export interface StreetLayoutPalette {
  ground: string;
  outerMeadow: string;
  farmFills: readonly string[];
  farmFurrow: string;
  farmBorder: string;
  microContourMinor: string;
  microContourIndex: string;
  suburbFill: string;
  suburbStroke: string;
  waterFill: string;
  waterShallow: string;
  waterStroke: string;
  waterCurrent: string;
  moatFill: string;
  moatShallow: string;
  moatStroke: string;
  moatShimmer: string;
  pierFill: string;
  pierStroke: string;
  pierPlank: string;
  sailHull: string;
  sailHullStroke: string;
  sailCanvas: string;
  sailCanvasStroke: string;
  sailWake: string;
  bridgeDeck: string;
  bridgeParapet: string;
  bridgeShadow: string;
  blockFills: Record<StreetBlockKind, string>;
  blockStroke: string;
  parkTreeFill: string;
  parkTreeStroke: string;
  treeShadow: string;
  treeCanopyDark: string;
  treeCanopyMid: string;
  treeCanopyLight: string;
  treeAvenueFill: string;
  treeStroke: string;
  stallStripeAlt: string;
  stallStroke: string;
  buildingShadow: string;
  buildingContactShadow: string;
  buildingStroke: string;
  buildingRidge: string;
  roofByTier: Record<1 | 2 | 3, string>;
  roofWorkshop: string;
  roofDock: string;
  arterialCasing: string;
  arterialFill: string;
  streetCasing: string;
  streetFill: string;
  alleyCasing: string;
  alleyFill: string;
  passageCasing: string;
  passageFill: string;
  dirtBed: string;
  dirtVerge: string;
  railBallast: string;
  railColor: string;
  railTieColor: string;
  wallShadow: string;
  wallOuter: string;
  wallCore: string;
  wallCrest: string;
  towerFill: string;
  towerStroke: string;
  innerWallOuter: string;
  innerWallCore: string;
  innerWallCrest: string;
  innerTowerFill: string;
  innerTowerStroke: string;
  palaceWallOuter: string;
  palaceWallCore: string;
  palaceWallCrest: string;
  palaceTowerFill: string;
  palaceTowerStroke: string;
  gateFill: string;
  gateStroke: string;
  railGateAccent: string;
  harborGateAccent: string;
  /* Phase 6 multi-tier terrace, underworld, landmark & street typography tokens */
  terraceOuterBackdrop: string;
  terraceLowerShadowFill: string;
  terraceLowerShadowStroke: string;
  terraceCliffShadow: string;
  terraceSlopeFill: string;
  terraceSlopeHachure: string;
  terraceRimHighlight: string;
  terraceRimShadow: string;
  torchGlow: string;
  landmarkCourtyardFill: string;
  landmarkCourtyardStroke: string;
  landmarkLabelFill: string;
  landmarkLabelHalo: string;
  leaderLineStroke: string;
  leaderLineHalo: string;
  districtLabelFill: string;
  districtLabelHalo: string;
  streetLabelFill: string;
  streetLabelHalo: string;
  verticalLinkBg: string;
  verticalLinkStroke: string;
  verticalLinkText: string;
  verticalLinkAccent: string;
  isUnderworld: boolean;
}

const SAFE_COLOR_RE =
  /^(?:#[0-9a-fA-F]{3,8}|rgba?\(\s*[\d.,\s%]+\)|hsla?\(\s*[\d.,\s%deg]+\)|[a-zA-Z]{3,20})$/;

export function safeColor(color: string | undefined, fallback: string): string {
  if (!color) return fallback;
  const trimmed = color.trim();
  return SAFE_COLOR_RE.test(trimmed) ? trimmed : fallback;
}

export function deterministicHash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function clampVal(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

/**
 * Computes the physical unit scale factor relative to legacy ~2.0 m/u layouts so
 * architectural strokes, wall bastions, gatehouses, shadows, alleys, and stalls stay
 * refined at `metersPerUnit = 5.0` (megacity) while remaining 100% identical for
 * legacy layouts without `metersPerUnit`.
 */
export function resolveLayoutUnitScale(
  layout?: Pick<StreetLayoutScene, 'metersPerUnit'> | null,
): number {
  const mpu = layout?.metersPerUnit;
  if (typeof mpu === 'number' && Number.isFinite(mpu) && mpu > 0) {
    return clampVal(2.0 / mpu, 0.34, 1.35);
  }
  return 1;
}

/**
 * Computes world-space typography/badge scaling so landmark badges, titles,
 * vertical-link pills, and street names remain crisp (~14–24 CSS px) up to 24x zoom
 * without ballooning over surrounding buildings, while remaining 1.0 at <= 1.25x.
 */
export function resolveStreetLabelScaleComp(
  viewportScale: number | undefined,
  fallbackScaleComp: number,
): number {
  if (
    typeof viewportScale !== 'number' ||
    !Number.isFinite(viewportScale) ||
    viewportScale <= 1.25
  ) {
    return fallbackScaleComp;
  }
  return clampVal(1 / Math.pow(viewportScale, 0.72), 0.095, fallbackScaleComp);
}

/**
 * Returns true when the street layout represents an underground / underworld floor
 * (`zIndex < 0` or `role === 'underworld'`).
 */
export function isUnderworldStreetLayout(
  layout?: Pick<StreetLayoutScene, 'tierMeta'> | null,
): boolean {
  if (!layout?.tierMeta) return false;
  return layout.tierMeta.zIndex < 0 || layout.tierMeta.role === 'underworld';
}

/**
 * Returns true when the street layout is a mid/upper stepped citadel terrace
 * (`stackMode === 'tiered_citadel'`, `radiusRatio < 0.98`, and has a valid `terraceOuterRing`).
 */
export function isUpperTieredCitadel(
  layout?: Pick<StreetLayoutScene, 'tierMeta' | 'island'> | null,
): boolean {
  const tm = layout?.tierMeta;
  if (!tm) return false;
  return (
    (tm.stackMode === 'tiered_citadel' || !!layout?.island) &&
    tm.zIndex >= 0 &&
    tm.role !== 'underworld' &&
    (tm.radiusRatio < 0.98 || !!layout?.island) &&
    Array.isArray(tm.terraceOuterRing) &&
    tm.terraceOuterRing.length >= 3
  );
}

/**
 * Resolves a cohesive, high-legibility cartographic street/building palette
 * tailored to each of the 4 themes, the settlement style, and vertical tier role.
 */
export function getStreetLayoutPalette(
  theme: ThemeTokens,
  layout?: Pick<StreetLayoutScene, 'style' | 'groundTint' | 'tierMeta'>,
): StreetLayoutPalette {
  const isRural = layout?.style === 'rural_village';

  // Dedicated atmospheric subterranean cavern / catacomb palette for B1 / underworld layers
  if (isUnderworldStreetLayout(layout)) {
    const isTracing = theme.id === 'tracing-overlay';
    const isDarkTheme = theme.isDark;
    const baseGround = isTracing ? '#242731' : isDarkTheme ? '#131622' : '#1b1722';
    const outerCavern = isTracing ? '#1a1d26' : isDarkTheme ? '#0a0d16' : '#110e17';
    return {
      ground: baseGround,
      outerMeadow: outerCavern,
      farmFills: ['#24202f', '#21262d', '#28222d', '#1f232c', '#262333', '#23272b'],
      farmFurrow: 'rgba(217, 165, 108, 0.14)',
      farmBorder: 'rgba(148, 163, 184, 0.2)',
      microContourMinor: 'rgba(214, 178, 128, 0.14)',
      microContourIndex: 'rgba(232, 194, 138, 0.24)',
      suburbFill: 'rgba(38, 32, 48, 0.72)',
      suburbStroke: 'rgba(217, 163, 102, 0.18)',
      waterFill: '#0e3247',
      waterShallow: '#164e63',
      waterStroke: '#2dd4bf',
      waterCurrent: 'rgba(94, 234, 212, 0.42)',
      moatFill: '#0b293b',
      moatShallow: '#164e63',
      moatStroke: '#2dd4bf',
      moatShimmer: 'rgba(94, 234, 212, 0.36)',
      pierFill: '#4a3a2f',
      pierStroke: '#d99b54',
      pierPlank: 'rgba(254, 215, 170, 0.24)',
      sailHull: '#6b4f3a',
      sailHullStroke: '#d99b54',
      sailCanvas: '#e2d7c5',
      sailCanvasStroke: '#6b4f3a',
      sailWake: 'rgba(94, 234, 212, 0.28)',
      bridgeDeck: '#43384a',
      bridgeParapet: '#e5a95c',
      bridgeShadow: 'rgba(4, 3, 9, 0.68)',
      blockFills: {
        core: '#2c2536',
        commercial: '#2a2433',
        residential: '#231f2c',
        workshop: '#26232f',
        farm: '#22242a',
        dock: '#1d2936',
        plaza: '#32293b',
        park: '#1b2f2c',
      },
      blockStroke: 'rgba(217, 163, 102, 0.22)',
      parkTreeFill: '#234a46',
      parkTreeStroke: '#5eead4',
      treeShadow: 'rgba(3, 2, 8, 0.52)',
      treeCanopyDark: '#163835',
      treeCanopyMid: '#23524c',
      treeCanopyLight: '#34736b',
      treeAvenueFill: '#285e57',
      treeStroke: '#5eead4',
      stallStripeAlt: '#e7decb',
      stallStroke: '#1a1423',
      buildingShadow: 'rgba(3, 2, 8, 0.68)',
      buildingContactShadow: 'rgba(2, 1, 6, 0.42)',
      buildingStroke: '#7a88a0',
      buildingRidge: 'rgba(148, 163, 184, 0.28)',
      roofByTier: {
        1: '#2a2e3d',
        2: '#313649',
        3: '#3b4258',
      },
      roofWorkshop: '#2d3342',
      roofDock: '#263445',
      arterialCasing: '#56c2b4',
      arterialFill: '#3b4254',
      streetCasing: '#d6a05c',
      streetFill: '#343a4b',
      alleyCasing: '#7e8da6',
      alleyFill: '#2c3140',
      passageCasing: '#64748b',
      passageFill: '#262b38',
      dirtBed: '#382d26',
      dirtVerge: 'rgba(234, 179, 108, 0.48)',
      railBallast: '#272330',
      railColor: '#f59e0b',
      railTieColor: '#92613a',
      wallShadow: 'rgba(3, 2, 8, 0.72)',
      wallOuter: '#0d0a12',
      wallCore: '#5c4e66',
      wallCrest: '#e5a95c',
      towerFill: '#4a3d54',
      towerStroke: '#f5c27a',
      innerWallOuter: '#09060e',
      innerWallCore: '#6c5a7a',
      innerWallCrest: '#fbbf24',
      innerTowerFill: '#5a4a68',
      innerTowerStroke: '#fde68a',
      palaceWallOuter: '#1c1115',
      palaceWallCore: '#6b423f',
      palaceWallCrest: '#bfa06a',
      palaceTowerFill: '#784b47',
      palaceTowerStroke: '#d4be8d',
      gateFill: '#2a2130',
      gateStroke: '#f59e0b',
      railGateAccent: '#fbbf24',
      harborGateAccent: '#2dd4bf',
      terraceOuterBackdrop: outerCavern,
      terraceLowerShadowFill: 'rgba(15, 23, 42, 0.35)',
      terraceLowerShadowStroke: 'rgba(148, 163, 184, 0.25)',
      terraceCliffShadow: 'rgba(2, 2, 8, 0.65)',
      terraceSlopeFill: '#2c2536',
      terraceSlopeHachure: 'rgba(226, 200, 160, 0.26)',
      terraceRimHighlight: '#f5c27a',
      terraceRimShadow: '#0d0a12',
      torchGlow: 'rgba(94, 234, 212, 0.16)',
      landmarkCourtyardFill: '#342c3e',
      landmarkCourtyardStroke: '#d4a36a',
      landmarkLabelFill: '#fef3c7',
      landmarkLabelHalo: 'rgba(12, 9, 18, 0.92)',
      leaderLineStroke: '#fbbf24',
      leaderLineHalo: 'rgba(12, 9, 18, 0.85)',
      districtLabelFill: 'rgba(253, 230, 138, 0.64)',
      districtLabelHalo: 'rgba(12, 9, 18, 0.78)',
      streetLabelFill: '#fde68a',
      streetLabelHalo: 'rgba(14, 11, 20, 0.88)',
      verticalLinkBg: '#231d2e',
      verticalLinkStroke: '#f59e0b',
      verticalLinkText: '#fef3c7',
      verticalLinkAccent: '#fbbf24',
      isUnderworld: true,
    };
  }

  if (theme.id === 'dark-tactical') {
    // Dark slate-indigo & antique gold copperplate engraving (zero neon cyan!)
    const defaultGround = isRural ? '#1a2328' : '#161e2b';
    return {
      ground: defaultGround,
      outerMeadow: '#101620',
      farmFills: ['#1e2a26', '#212d26', '#252c24', '#1d2727', '#262b23', '#1e2829'],
      farmFurrow: 'rgba(196, 174, 128, 0.14)',
      farmBorder: 'rgba(198, 168, 112, 0.24)',
      microContourMinor: 'rgba(198, 168, 112, 0.16)',
      microContourIndex: 'rgba(216, 186, 126, 0.28)',
      suburbFill: 'rgba(28, 36, 48, 0.78)',
      suburbStroke: 'rgba(198, 168, 112, 0.24)',
      waterFill: '#1c3342',
      waterShallow: '#284556',
      waterStroke: '#8ca3b0',
      waterCurrent: 'rgba(214, 184, 122, 0.26)',
      moatFill: '#182c3a',
      moatShallow: '#243f50',
      moatStroke: '#879da9',
      moatShimmer: 'rgba(214, 184, 122, 0.28)',
      pierFill: '#4d4134',
      pierStroke: '#b89862',
      pierPlank: 'rgba(232, 212, 168, 0.26)',
      sailHull: '#5c4a38',
      sailHullStroke: '#c4a468',
      sailCanvas: '#dfd3b8',
      sailCanvasStroke: '#463829',
      sailWake: 'rgba(214, 184, 122, 0.24)',
      bridgeDeck: '#363b47',
      bridgeParapet: '#c2a062',
      bridgeShadow: 'rgba(4, 7, 14, 0.58)',
      blockFills: {
        core: '#283142',
        commercial: '#242c3c',
        residential: '#1e2634',
        workshop: '#232833',
        farm: '#1f2b25',
        dock: '#1f2c38',
        plaza: '#2c3546',
        park: '#1e3026',
      },
      blockStroke: 'rgba(198, 168, 112, 0.22)',
      parkTreeFill: '#2f4d3b',
      parkTreeStroke: '#9bb087',
      treeShadow: 'rgba(4, 7, 14, 0.52)',
      treeCanopyDark: '#1f362a',
      treeCanopyMid: '#2d4b39',
      treeCanopyLight: '#43664f',
      treeAvenueFill: '#32523f',
      treeStroke: 'rgba(182, 168, 124, 0.52)',
      stallStripeAlt: '#d4c6a8',
      stallStroke: '#121822',
      buildingShadow: 'rgba(4, 7, 14, 0.56)',
      buildingContactShadow: 'rgba(3, 5, 11, 0.36)',
      buildingStroke: '#9e8962',
      buildingRidge: 'rgba(222, 198, 144, 0.36)',
      roofByTier: {
        1: '#354052',
        2: '#464d5e',
        3: '#7e5144',
      },
      roofWorkshop: '#3b434f',
      roofDock: '#384654',
      arterialCasing: '#9a7f4e',
      arterialFill: '#2c3648',
      streetCasing: '#6e5e44',
      streetFill: '#232d3d',
      alleyCasing: '#4a4742',
      alleyFill: '#1d2635',
      passageCasing: '#3e3d3c',
      passageFill: '#1a2330',
      dirtBed: '#383226',
      dirtVerge: 'rgba(198, 174, 128, 0.42)',
      railBallast: '#1e2634',
      railColor: '#c2a062',
      railTieColor: '#7a633d',
      wallShadow: 'rgba(4, 7, 14, 0.52)',
      wallOuter: '#0e141f',
      wallCore: '#5c544b',
      wallCrest: '#bba882',
      towerFill: '#675e53',
      towerStroke: '#c9b58d',
      innerWallOuter: '#0a0f18',
      innerWallCore: '#675d52',
      innerWallCrest: '#c6b28a',
      innerTowerFill: '#72675a',
      innerTowerStroke: '#d4c19a',
      palaceWallOuter: '#141118',
      palaceWallCore: '#716556',
      palaceWallCrest: '#d6c192',
      palaceTowerFill: '#7c6e5e',
      palaceTowerStroke: '#dfd0a8',
      gateFill: '#232c3b',
      gateStroke: '#c8a566',
      railGateAccent: '#d4b375',
      harborGateAccent: '#7fa1b0',
      terraceOuterBackdrop: '#0c121c',
      terraceLowerShadowFill: 'rgba(30, 41, 59, 0.36)',
      terraceLowerShadowStroke: 'rgba(198, 168, 112, 0.32)',
      terraceCliffShadow: 'rgba(4, 7, 14, 0.64)',
      terraceSlopeFill: '#273040',
      terraceSlopeHachure: 'rgba(198, 168, 112, 0.32)',
      terraceRimHighlight: '#d4b375',
      terraceRimShadow: '#0a0f18',
      torchGlow: 'rgba(212, 166, 92, 0.16)',
      landmarkCourtyardFill: '#262f40',
      landmarkCourtyardStroke: '#9c804e',
      landmarkLabelFill: '#f2e5c6',
      landmarkLabelHalo: 'rgba(14, 19, 29, 0.94)',
      leaderLineStroke: '#c8a566',
      leaderLineHalo: 'rgba(14, 19, 29, 0.88)',
      districtLabelFill: 'rgba(222, 198, 148, 0.82)',
      districtLabelHalo: 'rgba(14, 19, 29, 0.86)',
      streetLabelFill: '#dac496',
      streetLabelHalo: 'rgba(14, 19, 29, 0.92)',
      verticalLinkBg: '#1c2535',
      verticalLinkStroke: '#c8a566',
      verticalLinkText: '#f2e5c6',
      verticalLinkAccent: '#c8a566',
      isUnderworld: false,
    };
  }

  if (theme.id === 'modern-atlas') {
    const defaultGround = isRural ? '#edf2e1' : '#f1f3ef';
    return {
      ground:
        layout?.groundTint && isRural
          ? safeColor(layout.groundTint, defaultGround)
          : defaultGround,
      outerMeadow: '#e4ecd6',
      farmFills: ['#d9e2cf', '#e4e0cd', '#cfd8c1', '#ded8c7', '#d4decb', '#e2decb'],
      farmFurrow: 'rgba(98, 114, 84, 0.18)',
      farmBorder: 'rgba(104, 118, 90, 0.30)',
      microContourMinor: 'rgba(116, 108, 92, 0.22)',
      microContourIndex: 'rgba(96, 86, 68, 0.34)',
      suburbFill: 'rgba(232, 235, 226, 0.82)',
      suburbStroke: 'rgba(100, 116, 139, 0.26)',
      waterFill: '#98b4c4',
      waterShallow: '#b5cbd8',
      waterStroke: '#597687',
      waterCurrent: 'rgba(68, 96, 112, 0.28)',
      moatFill: '#93b0c0',
      moatShallow: '#b4cbd8',
      moatStroke: '#577385',
      moatShimmer: 'rgba(68, 96, 112, 0.30)',
      pierFill: '#a89074',
      pierStroke: '#574736',
      pierPlank: 'rgba(87, 71, 54, 0.32)',
      sailHull: '#7b5c42',
      sailHullStroke: '#3f2e1f',
      sailCanvas: '#ffffff',
      sailCanvasStroke: '#64748b',
      sailWake: 'rgba(255, 255, 255, 0.56)',
      bridgeDeck: '#f8fafc',
      bridgeParapet: '#475569',
      bridgeShadow: 'rgba(15, 23, 42, 0.2)',
      blockFills: {
        core: '#ece5d8',
        commercial: '#f2e8da',
        residential: '#eaece7',
        workshop: '#e2e6eb',
        farm: '#d9e2cf',
        dock: '#dfe6ed',
        plaza: '#e4e7ec',
        park: '#c4dfb7',
      },
      blockStroke: 'rgba(100, 116, 139, 0.28)',
      parkTreeFill: 'rgba(134, 156, 118, 0.72)',
      parkTreeStroke: 'rgba(82, 102, 70, 0.42)',
      treeShadow: 'rgba(42, 48, 42, 0.14)',
      treeCanopyDark: 'rgba(112, 134, 96, 0.58)',
      treeCanopyMid: 'rgba(134, 156, 118, 0.72)',
      treeCanopyLight: 'rgba(166, 184, 148, 0.64)',
      treeAvenueFill: 'rgba(128, 150, 112, 0.70)',
      treeStroke: 'rgba(80, 98, 68, 0.40)',
      stallStripeAlt: '#f8f5ee',
      stallStroke: '#645c52',
      buildingShadow: 'rgba(48, 46, 42, 0.14)',
      buildingContactShadow: 'rgba(38, 34, 28, 0.16)',
      buildingStroke: '#64594d',
      buildingRidge: 'rgba(255, 252, 245, 0.46)',
      roofByTier: {
        1: '#c6a284',
        2: '#bb8d6c',
        3: '#b48766',
      },
      roofWorkshop: '#998879',
      roofDock: '#a1907f',
      arterialCasing: '#8e7f6b',
      arterialFill: '#fcfaf2',
      streetCasing: '#a59e92',
      streetFill: '#ffffff',
      alleyCasing: '#c6c2b9',
      alleyFill: '#f7f6f2',
      passageCasing: '#d2cfc7',
      passageFill: '#faf9f5',
      dirtBed: '#e2d7be',
      dirtVerge: '#968466',
      railBallast: '#d6dce3',
      railColor: theme.routes.railwayColor,
      railTieColor: theme.routes.railwayTieColor,
      wallShadow: 'rgba(48, 42, 36, 0.18)',
      wallOuter: '#56493d',
      wallCore: '#9c8b76',
      wallCrest: '#cbc0ad',
      towerFill: '#8d7d6a',
      towerStroke: '#4d4135',
      innerWallOuter: '#4f4338',
      innerWallCore: '#8e7d69',
      innerWallCrest: '#c0b4a1',
      innerTowerFill: '#837360',
      innerTowerStroke: '#483c31',
      palaceWallOuter: '#524538',
      palaceWallCore: '#988670',
      palaceWallCrest: '#c8b899',
      palaceTowerFill: '#8e7c67',
      palaceTowerStroke: '#4d4034',
      gateFill: '#f8fafc',
      gateStroke: '#334155',
      railGateAccent: '#1f2937',
      harborGateAccent: '#0369a1',
      terraceOuterBackdrop: '#dde4ec',
      terraceLowerShadowFill: 'rgba(100, 116, 139, 0.18)',
      terraceLowerShadowStroke: 'rgba(71, 85, 105, 0.34)',
      terraceCliffShadow: 'rgba(15, 23, 42, 0.28)',
      terraceSlopeFill: '#cbd5e1',
      terraceSlopeHachure: 'rgba(51, 65, 85, 0.38)',
      terraceRimHighlight: '#ffffff',
      terraceRimShadow: '#334155',
      torchGlow: 'rgba(245, 158, 11, 0.15)',
      landmarkCourtyardFill: '#e8ecf2',
      landmarkCourtyardStroke: '#64748b',
      landmarkLabelFill: '#0f172a',
      landmarkLabelHalo: 'rgba(255, 255, 255, 0.94)',
      leaderLineStroke: '#334155',
      leaderLineHalo: 'rgba(255, 255, 255, 0.92)',
      districtLabelFill: 'rgba(51, 65, 85, 0.56)',
      districtLabelHalo: 'rgba(255, 255, 255, 0.85)',
      streetLabelFill: '#1e293b',
      streetLabelHalo: 'rgba(255, 255, 255, 0.9)',
      verticalLinkBg: '#ffffff',
      verticalLinkStroke: '#334155',
      verticalLinkText: '#0f172a',
      verticalLinkAccent: '#0284c7',
      isUnderworld: false,
    };
  }

  if (theme.id === 'tracing-overlay') {
    const defaultGround = isRural ? '#f5f6ef' : '#f8f7f3';
    return {
      ground: defaultGround,
      outerMeadow: '#f1f3ea',
      farmFills: ['#ecefe5', '#f1f0e8', '#e7ece2', '#edeae1', '#eaeee6', '#f0ede4'],
      farmFurrow: 'rgba(100, 116, 139, 0.15)',
      farmBorder: 'rgba(100, 116, 139, 0.26)',
      microContourMinor: 'rgba(100, 116, 139, 0.18)',
      microContourIndex: 'rgba(71, 85, 105, 0.28)',
      suburbFill: 'rgba(241, 243, 245, 0.78)',
      suburbStroke: 'rgba(100, 116, 139, 0.28)',
      waterFill: '#dbeafe',
      waterShallow: '#eff6ff',
      waterStroke: '#2563eb',
      waterCurrent: 'rgba(37, 99, 235, 0.25)',
      moatFill: '#dbeafe',
      moatShallow: '#eff6ff',
      moatStroke: '#3b82f6',
      moatShimmer: 'rgba(255, 255, 255, 0.65)',
      pierFill: '#e2e8f0',
      pierStroke: '#334155',
      pierPlank: 'rgba(51, 65, 85, 0.28)',
      sailHull: '#94a3b8',
      sailHullStroke: '#334155',
      sailCanvas: '#ffffff',
      sailCanvasStroke: '#334155',
      sailWake: 'rgba(37, 99, 235, 0.2)',
      bridgeDeck: '#ffffff',
      bridgeParapet: '#334155',
      bridgeShadow: 'rgba(15, 23, 42, 0.14)',
      blockFills: {
        core: '#f1efe9',
        commercial: '#f4f2ec',
        residential: '#f3f4f6',
        workshop: '#eceff3',
        farm: '#eef2e5',
        dock: '#edf2f7',
        plaza: '#e9edf2',
        park: '#e4efe3',
      },
      blockStroke: 'rgba(71, 85, 105, 0.3)',
      parkTreeFill: '#cde2cd',
      parkTreeStroke: '#475569',
      treeShadow: 'rgba(15, 23, 42, 0.1)',
      treeCanopyDark: '#b8d3b8',
      treeCanopyMid: '#cde2cd',
      treeCanopyLight: '#e0efe0',
      treeAvenueFill: '#c7dec7',
      treeStroke: '#475569',
      stallStripeAlt: '#ffffff',
      stallStroke: '#334155',
      buildingShadow: 'rgba(15, 23, 42, 0.12)',
      buildingContactShadow: 'rgba(15, 23, 42, 0.12)',
      buildingStroke: '#334155',
      buildingRidge: 'rgba(255, 255, 255, 0.58)',
      roofByTier: {
        1: '#e8edf2',
        2: '#d5dde6',
        3: '#b9c6d4',
      },
      roofWorkshop: '#dce2e9',
      roofDock: '#e2e6eb',
      arterialCasing: '#475569',
      arterialFill: '#ffffff',
      streetCasing: '#64748b',
      streetFill: '#ffffff',
      alleyCasing: '#94a3b8',
      alleyFill: '#f8fafc',
      passageCasing: '#cbd5e1',
      passageFill: '#f8fafc',
      dirtBed: '#ece6d8',
      dirtVerge: '#7c6f59',
      railBallast: '#e2e8f0',
      railColor: theme.routes.railwayColor,
      railTieColor: theme.routes.railwayTieColor,
      wallShadow: 'rgba(15, 23, 42, 0.16)',
      wallOuter: '#1e293b',
      wallCore: '#f8fafc',
      wallCrest: '#475569',
      towerFill: '#e2e8f0',
      towerStroke: '#0f172a',
      innerWallOuter: '#0f172a',
      innerWallCore: '#e2e8f0',
      innerWallCrest: '#334155',
      innerTowerFill: '#cbd5e1',
      innerTowerStroke: '#0f172a',
      palaceWallOuter: '#1e293b',
      palaceWallCore: '#cbd5e1',
      palaceWallCrest: '#9a7e4a',
      palaceTowerFill: '#dde3eb',
      palaceTowerStroke: '#334155',
      gateFill: '#ffffff',
      gateStroke: '#1e293b',
      railGateAccent: '#0f172a',
      harborGateAccent: '#0369a1',
      terraceOuterBackdrop: '#eceff3',
      terraceLowerShadowFill: 'rgba(100, 116, 139, 0.14)',
      terraceLowerShadowStroke: 'rgba(71, 85, 105, 0.32)',
      terraceCliffShadow: 'rgba(15, 23, 42, 0.2)',
      terraceSlopeFill: '#dde3eb',
      terraceSlopeHachure: 'rgba(51, 65, 85, 0.32)',
      terraceRimHighlight: '#ffffff',
      terraceRimShadow: '#1e293b',
      torchGlow: 'rgba(217, 119, 6, 0.12)',
      landmarkCourtyardFill: '#eef1f5',
      landmarkCourtyardStroke: '#475569',
      landmarkLabelFill: '#0f172a',
      landmarkLabelHalo: 'rgba(255, 255, 255, 0.96)',
      leaderLineStroke: '#334155',
      leaderLineHalo: 'rgba(255, 255, 255, 0.96)',
      districtLabelFill: 'rgba(51, 65, 85, 0.54)',
      districtLabelHalo: 'rgba(255, 255, 255, 0.92)',
      streetLabelFill: '#334155',
      streetLabelHalo: 'rgba(255, 255, 255, 0.92)',
      verticalLinkBg: '#ffffff',
      verticalLinkStroke: '#1e293b',
      verticalLinkText: '#0f172a',
      verticalLinkAccent: '#2563eb',
      isUnderworld: false,
    };
  }

  // Default: parchment-fantasy (Ruthless Minimalist Vintage Copperplate Watercolor)
  const defaultGround = isRural ? '#e9dec2' : '#f0e6ce';
  return {
    ground: layout?.groundTint ? safeColor(layout.groundTint, defaultGround) : defaultGround,
    outerMeadow: '#e4d8b9',
    farmFills: ['#e1d7ba', '#cfd6b7', '#d6d4b7', '#dcd0b1', '#c8d1b0', '#dad3b2'],
    farmFurrow: 'rgba(104, 86, 58, 0.20)',
    farmBorder: 'rgba(98, 80, 54, 0.30)',
    microContourMinor: 'rgba(116, 90, 56, 0.18)',
    microContourIndex: 'rgba(94, 70, 42, 0.28)',
    suburbFill: 'rgba(232, 220, 192, 0.84)',
    suburbStroke: 'rgba(108, 84, 56, 0.26)',
    waterFill: '#8ea8b5',
    waterShallow: '#9ab2bd',
    waterStroke: '#5c727d',
    waterCurrent: 'rgba(66, 88, 98, 0.28)',
    moatFill: '#8eaeb6',
    moatShallow: '#a4bcc4',
    moatStroke: '#5b707b',
    moatShimmer: 'rgba(66, 88, 98, 0.28)',
    pierFill: '#9c7e5c',
    pierStroke: '#57422c',
    pierPlank: 'rgba(72, 52, 32, 0.32)',
    sailHull: '#7c5d3e',
    sailHullStroke: '#4a3520',
    sailCanvas: '#f4ecd8',
    sailCanvasStroke: '#6b533a',
    sailWake: 'rgba(70, 92, 102, 0.26)',
    bridgeDeck: '#eae0c8',
    bridgeParapet: '#6b553b',
    bridgeShadow: 'rgba(58, 42, 26, 0.20)',
    blockFills: {
      core: '#eae0c8',
      commercial: '#e7dac0',
      residential: '#e7dac0',
      workshop: '#ddd3bc',
      farm: '#d5d2b5',
      dock: '#dcd1b9',
      plaza: '#e9dfc5',
      park: '#cfd8b6',
    },
    blockStroke: 'rgba(112, 88, 58, 0.18)',
    parkTreeFill: 'rgba(134, 152, 114, 0.72)',
    parkTreeStroke: 'rgba(78, 94, 64, 0.42)',
    treeShadow: 'rgba(64, 50, 34, 0.16)',
    treeCanopyDark: 'rgba(110, 128, 92, 0.56)',
    treeCanopyMid: 'rgba(134, 152, 114, 0.72)',
    treeCanopyLight: 'rgba(166, 180, 142, 0.62)',
    treeAvenueFill: 'rgba(128, 146, 108, 0.70)',
    treeStroke: 'rgba(78, 94, 64, 0.40)',
    stallStripeAlt: '#f4ecd8',
    stallStroke: '#634c36',
    buildingShadow: 'rgba(64, 48, 34, 0.14)',
    buildingContactShadow: 'rgba(54, 38, 24, 0.16)',
    buildingStroke: '#5c4530',
    buildingRidge: 'rgba(250, 240, 218, 0.48)',
    roofByTier: {
      1: '#b38c6e',
      2: '#b57f61',
      3: '#c2a57c',
    },
    roofWorkshop: '#8f7561',
    roofDock: '#8f7561',
    arterialCasing: '#876d50',
    arterialFill: '#f5ecd6',
    streetCasing: '#9c8364',
    streetFill: '#f1e6cc',
    alleyCasing: '#b29b7c',
    alleyFill: '#efe5cc',
    passageCasing: '#c0ac8d',
    passageFill: '#f1e7ce',
    dirtBed: '#dcc89f',
    dirtVerge: '#8c724d',
    railBallast: '#d8ccb2',
    railColor: '#4e3b2a',
    railTieColor: '#7a6146',
    wallShadow: 'rgba(54, 40, 26, 0.24)',
    wallOuter: '#4e3d2e',
    wallCore: '#8f775e',
    wallCrest: '#c4b296',
    towerFill: '#826b54',
    towerStroke: '#4e3d2e',
    innerWallOuter: '#4b3a2b',
    innerWallCore: '#7a624c',
    innerWallCrest: '#baa78a',
    innerTowerFill: '#735d48',
    innerTowerStroke: '#463527',
    palaceWallOuter: '#4d3b2c',
    palaceWallCore: '#8c745a',
    palaceWallCrest: '#c8b38c',
    palaceTowerFill: '#856d54',
    palaceTowerStroke: '#4a3829',
    gateFill: '#efe5cc',
    gateStroke: '#4e3d2e',
    railGateAccent: '#4b3a2b',
    harborGateAccent: '#58707a',
    terraceOuterBackdrop: layout?.style==='sky_island'?'#b9d1df':'#ded2b8',
    terraceLowerShadowFill: 'rgba(110, 88, 58, 0.18)',
    terraceLowerShadowStroke: 'rgba(92, 72, 48, 0.36)',
    terraceCliffShadow: 'rgba(54, 38, 22, 0.30)',
    terraceSlopeFill: '#cbbba0',
    terraceSlopeHachure: 'rgba(84, 62, 38, 0.38)',
    terraceRimHighlight: '#f4ebd4',
    terraceRimShadow: '#543f29',
    torchGlow: 'rgba(206, 146, 58, 0.14)',
    landmarkCourtyardFill: '#e8dec5',
    landmarkCourtyardStroke: '#7a6247',
    landmarkLabelFill: '#2c1c0f',
    landmarkLabelHalo: 'rgba(241, 232, 212, 0.88)',
    leaderLineStroke: '#5c4530',
    leaderLineHalo: 'rgba(241, 232, 212, 0.88)',
    districtLabelFill: 'rgba(66, 44, 26, 0.88)',
    districtLabelHalo: 'rgba(241, 232, 212, 0.88)',
    streetLabelFill: '#422c19',
    streetLabelHalo: 'rgba(241, 232, 212, 0.88)',
    verticalLinkBg: '#f2e8ce',
    verticalLinkStroke: '#543e29',
    verticalLinkText: '#2c1c0f',
    verticalLinkAccent: '#8c623d',
    isUnderworld: false,
  };
}

/**
 * Returns the outer viewport backdrop color matching the active street layout tier
 * (recessed aerial mist on upper tiered citadel floors, deep stone cavern on underworld
 * floors, and warm urban ground on 1F/single maps).
 */
export function getStreetLayoutBackdropColor(
  theme: ThemeTokens,
  layout?: Pick<StreetLayoutScene, 'style' | 'groundTint' | 'tierMeta'> | null,
): string {
  if (layout?.style === 'sky_island') return '#acc9cb';
  const palette = getStreetLayoutPalette(theme, layout ?? undefined);
  if (isUnderworldStreetLayout(layout)) {
    return palette.outerMeadow;
  }
  if (isUpperTieredCitadel(layout)) {
    return palette.terraceOuterBackdrop;
  }
  return palette.ground;
}

export interface WallCourtyardThemeColors {
  stoneFill: string;
  stoneStroke: string;
  gardenFill: string;
  gardenStroke: string;
  gardenPath: string;
  shrubFill: string;
  embankmentShadow: string;
  embankmentStone: string;
  embankmentRim: string;
  monumentalDeck: string;
  monumentalDeckSeam: string;
  monumentalParapet: string;
  monumentalShadow: string;
  monumentalPier: string;
  monumentalLabelFill: string;
  monumentalLabelHalo: string;
}

export function resolvePhase11SurfacePalette(
  theme: ThemeTokens,
  isUnderworld: boolean,
): WallCourtyardThemeColors {
  if (isUnderworld) {
    return {
      stoneFill: '#30293d',
      stoneStroke: 'rgba(217, 163, 102, 0.28)',
      gardenFill: '#1d3631',
      gardenStroke: 'rgba(94, 234, 212, 0.28)',
      gardenPath: 'rgba(217, 163, 102, 0.26)',
      shrubFill: '#2f6359',
      embankmentShadow: 'rgba(3, 2, 8, 0.65)',
      embankmentStone: '#53475e',
      embankmentRim: '#d4a36a',
      monumentalDeck: '#5b4f68',
      monumentalDeckSeam: 'rgba(253, 230, 138, 0.35)',
      monumentalParapet: '#e5a95c',
      monumentalShadow: 'rgba(3, 2, 8, 0.62)',
      monumentalPier: '#7c6b8c',
      monumentalLabelFill: '#fef3c7',
      monumentalLabelHalo: 'rgba(22, 16, 30, 0.94)',
    };
  }
  if (theme.id === 'dark-tactical') {
    return {
      stoneFill: '#242d3b',
      stoneStroke: 'rgba(198, 168, 112, 0.28)',
      gardenFill: '#21362b',
      gardenStroke: 'rgba(168, 180, 128, 0.34)',
      gardenPath: 'rgba(206, 184, 134, 0.26)',
      shrubFill: '#3b5842',
      embankmentShadow: 'rgba(4, 7, 14, 0.6)',
      embankmentStone: '#5a534a',
      embankmentRim: '#c2a062',
      monumentalDeck: '#d6ccb4',
      monumentalDeckSeam: 'rgba(92, 74, 48, 0.38)',
      monumentalParapet: '#5b4b36',
      monumentalShadow: 'rgba(4, 7, 14, 0.56)',
      monumentalPier: '#9a8b72',
      monumentalLabelFill: '#2a1e12',
      monumentalLabelHalo: 'rgba(232, 220, 192, 0.94)',
    };
  }
  if (theme.id === 'tracing-overlay') {
    return {
      stoneFill: '#f1f3f5',
      stoneStroke: 'rgba(71, 85, 105, 0.28)',
      gardenFill: '#e1ede0',
      gardenStroke: 'rgba(71, 85, 105, 0.3)',
      gardenPath: 'rgba(100, 116, 139, 0.25)',
      shrubFill: '#b8d4b7',
      embankmentShadow: 'rgba(15, 23, 42, 0.14)',
      embankmentStone: '#cbd5e1',
      embankmentRim: '#475569',
      monumentalDeck: '#ffffff',
      monumentalDeckSeam: 'rgba(71, 85, 105, 0.32)',
      monumentalParapet: '#334155',
      monumentalShadow: 'rgba(15, 23, 42, 0.18)',
      monumentalPier: '#94a3b8',
      monumentalLabelFill: '#0f172a',
      monumentalLabelHalo: 'rgba(255, 255, 255, 0.96)',
    };
  }
  if (theme.id === 'modern-atlas') {
    return {
      stoneFill: '#efeae0',
      stoneStroke: 'rgba(100, 116, 139, 0.26)',
      gardenFill: '#c9e2be',
      gardenStroke: 'rgba(69, 112, 72, 0.32)',
      gardenPath: 'rgba(235, 229, 214, 0.8)',
      shrubFill: '#7cb176',
      embankmentShadow: 'rgba(15, 23, 42, 0.2)',
      embankmentStone: '#cbc3b4',
      embankmentRim: '#64748b',
      monumentalDeck: '#f5f6f8',
      monumentalDeckSeam: 'rgba(100, 116, 139, 0.3)',
      monumentalParapet: '#475569',
      monumentalShadow: 'rgba(15, 23, 42, 0.26)',
      monumentalPier: '#cbd5e1',
      monumentalLabelFill: '#1e293b',
      monumentalLabelHalo: 'rgba(255, 255, 255, 0.95)',
    };
  }
  // Parchment-fantasy (Vintage Copperplate Watercolor — pale ivory-gold monumental stonework)
  return {
    stoneFill: '#ede3cc',
    stoneStroke: 'rgba(118, 92, 58, 0.24)',
    gardenFill: '#cfd8b6',
    gardenStroke: 'rgba(90, 110, 72, 0.28)',
    gardenPath: 'rgba(243, 235, 214, 0.82)',
    shrubFill: 'rgba(134, 152, 114, 0.72)',
    embankmentShadow: 'rgba(64, 48, 32, 0.16)',
    embankmentStone: '#d4c8b0',
    embankmentRim: '#7c684e',
    monumentalDeck: '#eee5d0',
    monumentalDeckSeam: 'rgba(124, 104, 75, 0.28)',
    monumentalParapet: '#7c684b',
    monumentalShadow: 'rgba(56, 42, 26, 0.26)',
    monumentalPier: '#ddd0b4',
    monumentalLabelFill: '#2e1e10',
    monumentalLabelHalo: 'rgba(241, 232, 212, 0.92)',
  };
}

/**
 * Resolves subtle earth-tone ground shading per urban zone archetype so wealthy garden
 * estates (`noble_wealthy`), dense dirt-packed slums (`slum_tenement`), sandstone plazas
 * (`royal_civic`), and commercial/workshop quarters read unmistakably at LOD 1 overview.
 */
export function resolveZoneBlockFill(
  blk: { kind: StreetBlockKind; zoneArchetype?: CityUrbanZoneArchetype },
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
): string {
  if (blk.kind === 'park' || blk.kind === 'plaza' || blk.kind === 'farm') {
    return palette.blockFills[blk.kind] ?? palette.blockFills.residential;
  }
  if (!blk.zoneArchetype || palette.isUnderworld || theme.id === 'tracing-overlay') {
    return palette.blockFills[blk.kind] ?? palette.blockFills.residential;
  }
  if (theme.id === 'dark-tactical') {
    switch (blk.zoneArchetype) {
      case 'noble_wealthy':
        return '#203028';
      case 'royal_civic':
        return '#2b3240';
      case 'commercial_bustling':
        return '#262b38';
      case 'workshop_harbor':
        return '#21252e';
      case 'slum_tenement':
        return '#1c202a';
      default:
        return palette.blockFills.residential;
    }
  }
  if (theme.id === 'modern-atlas') {
    switch (blk.zoneArchetype) {
      case 'noble_wealthy':
        return '#d4e2cb';
      case 'royal_civic':
        return '#efe8da';
      case 'commercial_bustling':
        return '#f2eadc';
      case 'workshop_harbor':
        return '#e3e4e2';
      case 'slum_tenement':
        return '#e5dfd3';
      default:
        return '#ecebe4';
    }
  }
  // Parchment-fantasy copperplate ground washes
  switch (blk.zoneArchetype) {
    case 'noble_wealthy':
      return '#d5dec0';
    case 'royal_civic':
      return '#ece2ca';
    case 'commercial_bustling':
      return '#e8dcc2';
    case 'workshop_harbor':
      return '#dbd1ba';
    case 'slum_tenement':
      return '#dfd1b7';
    default:
      return '#e6d9be';
  }
}

/**
 * Gently damps overly bright or plastic market awning colors into restrained warm
 * vintage copperplate tones (`terracotta`, `linen`, `ochre`, `dusty sage`).
 */
export function resolveMutedAwningColor(rawColor: string | undefined, theme: ThemeTokens, isUnderworld: boolean): string {
  const safe = safeColor(rawColor, '#b57f61');
  if (isUnderworld || theme.isDark) return safe;
  if (theme.id === 'tracing-overlay') return blendHexColors(safe, '#e5e1d8', 0.55);
  return blendHexColors(safe, '#c29874', 0.42);
}

const UNDERWORLD_VAULT_PALETTE = [
  '#2b3040',
  '#313748',
  '#28313e',
  '#353a4d',
  '#2c3544',
  '#33394a',
] as const;

export function resolveBuildingRoofColor(
  building: StreetBuildingFootprint,
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
): string {
  if (palette.isUnderworld) {
    const tier = building.heightTier ?? 1;
    if (tier === 3) return '#3b4358';
    const h = deterministicHash(building.id);
    return UNDERWORLD_VAULT_PALETTE[h % UNDERWORLD_VAULT_PALETTE.length];
  }
  return resolveRingAwareRoofColor(building, theme, palette.isUnderworld, palette, safeColor);
}

export function resolveCitadelPlinthStyle(
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
): {
  baseFill: string;
  stepFill: string;
  shadow: string;
  outerStroke: string;
  innerStroke: string;
  hatchStroke: string;
  labelFill: string;
  labelHalo: string;
} {
  if (palette.isUnderworld) {
    return {
      baseFill: '#333848',
      stepFill: '#3b4154',
      shadow: 'rgba(3, 2, 8, 0.65)',
      outerStroke: '#64748b',
      innerStroke: '#94a3b8',
      hatchStroke: 'rgba(148, 163, 184, 0.24)',
      labelFill: '#cbd5e1',
      labelHalo: 'rgba(15, 18, 28, 0.88)',
    };
  }
  if (theme.id === 'dark-tactical') {
    return {
      baseFill: '#333b4a',
      stepFill: '#3d4658',
      shadow: 'rgba(4, 7, 14, 0.56)',
      outerStroke: '#7f8da3',
      innerStroke: '#a9b5c8',
      hatchStroke: 'rgba(196, 178, 142, 0.22)',
      labelFill: '#e2d7be',
      labelHalo: 'rgba(16, 22, 32, 0.88)',
    };
  }
  if (theme.id === 'modern-atlas') {
    return {
      baseFill: '#cfd6de',
      stepFill: '#dce2e8',
      shadow: 'rgba(30, 41, 59, 0.22)',
      outerStroke: '#64748b',
      innerStroke: '#94a3b8',
      hatchStroke: 'rgba(71, 85, 105, 0.22)',
      labelFill: '#334155',
      labelHalo: 'rgba(248, 250, 252, 0.88)',
    };
  }
  if (theme.id === 'tracing-overlay') {
    return {
      baseFill: '#dde2e8',
      stepFill: '#e7ebf0',
      shadow: 'rgba(30, 41, 59, 0.14)',
      outerStroke: '#64748b',
      innerStroke: '#94a3b8',
      hatchStroke: 'rgba(71, 85, 105, 0.2)',
      labelFill: '#334155',
      labelHalo: 'rgba(255, 255, 255, 0.9)',
    };
  }
  // Parchment-fantasy: warm carved ashlar limestone terrace foundation (never green park grass)
  return {
    baseFill: '#c9beaa',
    stepFill: '#d6ccb9',
    shadow: 'rgba(64, 48, 30, 0.28)',
    outerStroke: '#6e5c45',
    innerStroke: '#8d7a60',
    hatchStroke: 'rgba(92, 74, 52, 0.24)',
    labelFill: '#4a3a28',
    labelHalo: 'rgba(235, 226, 208, 0.86)',
  };
}

export function resolveBuildingShadowOffset(
  heightTier: 1 | 2 | 3 | undefined,
  unitScale = 1,
): [number, number] {
  if (heightTier === 3) return [4.8 * unitScale, 5.3 * unitScale];
  if (heightTier === 2) return [3.3 * unitScale, 3.7 * unitScale];
  return [2.0 * unitScale, 2.4 * unitScale];
}

export interface WallRoleStyle {
  outer: string;
  core: string;
  crest: string;
  towerFill: string;
  towerStroke: string;
  thicknessMult: number;
  isPalace: boolean;
  isInner: boolean;
}

export function resolveWallRoleStyle(
  role: CityLandmarkRingHint,
  palette: StreetLayoutPalette,
): WallRoleStyle {
  if (role === 'palace') {
    return {
      outer: palette.palaceWallOuter,
      core: palette.palaceWallCore,
      crest: palette.palaceWallCrest,
      towerFill: palette.palaceTowerFill,
      towerStroke: palette.palaceTowerStroke,
      thicknessMult: 0.96,
      isPalace: true,
      isInner: false,
    };
  }
  if (role === 'inner' || role === 'middle') {
    return {
      outer: palette.innerWallOuter,
      core: palette.innerWallCore,
      crest: palette.innerWallCrest,
      towerFill: palette.innerTowerFill,
      towerStroke: palette.innerTowerStroke,
      thicknessMult: 1.08,
      isPalace: false,
      isInner: true,
    };
  }
  return {
    outer: palette.wallOuter,
    core: palette.wallCore,
    crest: palette.wallCrest,
    towerFill: palette.towerFill,
    towerStroke: palette.towerStroke,
    thicknessMult: 1.0,
    isPalace: false,
    isInner: false,
  };
}

/* -------------------------------------------------------------------------- */
/* 16-Category RPG Landmark Styling & Headless Placement Helpers              */
/* -------------------------------------------------------------------------- */

export interface LandmarkVisualStyle {
  roof: string;
  wingRoof: string;
  accent: string;
  courtyard: string;
}

// Unified vintage copperplate limestone / terracotta / dusty-slate-sage landmark palette:
// ZERO jet-black, dark-slate, or liver-brown mahjong-sticker blobs (every fill strictly L >= 0.35)!
const LANDMARK_CATEGORY_FALLBACK_STYLE: Record<CityLandmarkCategory, LandmarkVisualStyle> = {
  palace: {
    roof: '#c6b292',
    wingRoof: '#baa184',
    accent: '#8a6f4b',
    courtyard: '#ebe1ca',
  },
  alchemy_guild: {
    roof: '#aea79e',
    wingRoof: '#b9b2a9',
    accent: '#766e64',
    courtyard: '#e7e0d2',
  },
  adventurer_guild: {
    roof: '#c29a7c',
    wingRoof: '#b89174',
    accent: '#826248',
    courtyard: '#eadfc7',
  },
  inn: {
    roof: '#c49d7e',
    wingRoof: '#b99375',
    accent: '#86664a',
    courtyard: '#ece2ca',
  },
  tavern: {
    roof: '#c0987a',
    wingRoof: '#b58e71',
    accent: '#826146',
    courtyard: '#e9dec6',
  },
  cathedral: {
    roof: '#a89f91',
    wingRoof: '#b6ad9f',
    accent: '#7c6e5b',
    courtyard: '#e9e1cd',
  },
  academy: {
    roof: '#9ea39d',
    wingRoof: '#aeb3ac',
    accent: '#6f776e',
    courtyard: '#e5e1ce',
  },
  market: {
    roof: '#c49878',
    wingRoof: '#c2a57c',
    accent: '#8a654a',
    courtyard: '#ede3cb',
  },
  smith: {
    roof: '#b29b88',
    wingRoof: '#a99380',
    accent: '#7d6350',
    courtyard: '#e4d9c5',
  },
  library: {
    roof: '#a7ada2',
    wingRoof: '#b4bab0',
    accent: '#6b7566',
    courtyard: '#e6e1ce',
  },
  harbor: {
    roof: '#b5a18b',
    wingRoof: '#ab9882',
    accent: '#6c787c',
    courtyard: '#e5dac6',
  },
  black_market: {
    roof: '#aba195',
    wingRoof: '#a2988d',
    accent: '#756a5f',
    courtyard: '#e1d8c7',
  },
  guardhouse: {
    roof: '#b0a697',
    wingRoof: '#a79d8f',
    accent: '#756958',
    courtyard: '#e6ddc9',
  },
  hospital: {
    roof: '#c7ba9e',
    wingRoof: '#bcb094',
    accent: '#748569',
    courtyard: '#ede6d4',
  },
  station: {
    roof: '#aab0ab',
    wingRoof: '#b6bcb7',
    accent: '#6e7772',
    courtyard: '#e5e1d3',
  },
  custom: {
    roof: '#baa184',
    wingRoof: '#c4ae92',
    accent: '#846a4d',
    courtyard: '#eae0c9',
  },
};

export function resolveLandmarkColors(
  lm: RenderedCityLandmark,
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
): LandmarkVisualStyle {
  const base = LANDMARK_CATEGORY_FALLBACK_STYLE[lm.category] ?? LANDMARK_CATEGORY_FALLBACK_STYLE.custom;
  const rawAccent = safeColor(lm.accentColor, base.accent);
  const rawRoof = safeColor(lm.roofColor, base.roof);

  if (palette.isUnderworld) {
    return {
      roof: blendHexColors(base.roof, '#2e3547', 0.74),
      wingRoof: blendHexColors(base.wingRoof, '#272e3e', 0.78),
      accent: '#8fa3be',
      courtyard: palette.landmarkCourtyardFill,
    };
  }
  if (theme.isDark) {
    return {
      roof: blendHexColors(base.roof, '#3b414c', 0.45),
      wingRoof: blendHexColors(base.wingRoof, '#333944', 0.48),
      accent: '#bfa16c',
      courtyard: palette.landmarkCourtyardFill,
    };
  }
  if (theme.id === 'tracing-overlay') {
    return {
      roof: enforceCopperplateLightLuminance(blendHexColors(rawRoof, '#e4dfd6', 0.65), '#ded8ce', 0.55),
      wingRoof: enforceCopperplateLightLuminance(blendHexColors(base.wingRoof, '#e6e2da', 0.68), '#e2ddd4', 0.55),
      accent: enforceCopperplateLightLuminance(rawAccent, '#7c6e5d', 0.22),
      courtyard: palette.landmarkCourtyardFill,
    };
  }
  // Light cartographic themes (`parchment-fantasy`, `modern-atlas`):
  // STRICTLY override any dark low-luminance landmark fills (L < 0.35) into the unified copperplate palette!
  const roof = enforceCopperplateLightLuminance(base.roof, '#baa184', 0.35);
  const wingRoof = enforceCopperplateLightLuminance(base.wingRoof, '#c6b292', 0.35);
  return {
    roof,
    wingRoof,
    accent: base.accent,
    courtyard: base.courtyard,
  };
}

/**
 * Derives 2.5D pitched roof lit/shaded facets for landmarks while keeping BOTH
 * sunlit NW and shaded SE facets in light vintage copperplate limestone/terracotta
 * (`L >= 0.35`) on light themes so monumental landmarks never read as dark blocks.
 */
export function deriveLandmarkPitchedShades(
  baseHex: string,
  themeId: ThemeTokens['id'],
  isUnderworld: boolean,
): PitchedRoofShadingColors {
  const raw = derivePitchedRoofColors(baseHex, themeId, isUnderworld);
  if (isUnderworld || themeId === 'dark-tactical' || themeId === 'tracing-overlay') {
    return raw;
  }
  const lit = enforceCopperplateLightLuminance(raw.lit, '#d8c8ae', 0.45);
  const shaded = enforceCopperplateLightLuminance(
    blendHexColors(baseHex, raw.shaded, 0.32),
    '#bfa88a',
    0.355,
  );
  return {
    base: raw.base,
    lit,
    shaded,
    crest: raw.crest,
  };
}

export function landmarkSizeOrder(size: CityLandmarkSize): number {
  if (size === 'monumental') return 4;
  if (size === 'large') return 3;
  if (size === 'medium') return 2;
  return 1;
}

export function landmarkShadowOffset(size: CityLandmarkSize, unitScale = 1): [number, number] {
  const s = Math.max(0.55, unitScale);
  if (size === 'monumental') return [7.0 * s, 7.8 * s];
  if (size === 'large') return [5.5 * s, 6.2 * s];
  if (size === 'medium') return [4.2 * s, 4.8 * s];
  return [3.2 * s, 3.6 * s];
}

/* -------------------------------------------------------------------------- */
/* Vertical Link Helpers (Shared Canvas 2D + Headless SVG)                    */
/* -------------------------------------------------------------------------- */

export function resolveVerticalLinkColor(
  kind: StreetVerticalLink['kind'],
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
): string {
  if (kind === 'portal') return theme.isDark || palette.isUnderworld ? '#c8a566' : '#6c4d5b';
  if (kind === 'elevator') return theme.isDark || palette.isUnderworld ? '#9bb0bd' : '#43606e';
  if (kind === 'ramp') return theme.isDark || palette.isUnderworld ? '#9ab08e' : '#4f6448';
  return palette.verticalLinkAccent;
}
