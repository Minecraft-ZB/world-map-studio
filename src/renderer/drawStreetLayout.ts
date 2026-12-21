/**
 * World Map Studio — Cartographic Multi-Tier Settlement & Rural Street Layout Renderer
 *
 * Pure TypeScript, zero React / DOM dependencies (SVG path builder is 100% headless).
 * Renders structured city / port / rural village / multi-tier citadel / stacked-deck /
 * subterranean underworld street plans (`scene.streetLayout`) across all 4 built-in themes
 * (`parchment-fantasy`, `modern-atlas`, `dark-tactical`, `tracing-overlay`) with exact
 * Canvas 2D <-> SVG visual parity:
 *   0. Tiered-citadel aerial mist, lower-tier shadow silhouette & 3D stepped stone cliff
 *      escarpment (`tierMeta`), or subterranean dark cavern substrate with warm torchlight
 *   1. Plowed agricultural parcels (`kind === 'farm'`) with boundary-aligned furrow lines
 *   2. Rivers, canals, harbors, ponds (`waterFeatures`) + wooden piers (`piers`)
 *   3. Functional district blocks (`plaza`, `core`, `commercial`, `residential`, `workshop`, `dock`, `park`)
 *   4. Building footprints (`buildings`) with SE drop shadows, heightTier 1/2/3 roofs & ridge detail
 *   5. Multi-hierarchy streets (`dirt_path` -> `alley` -> `street` -> `arterial` -> `rail`)
 *   6. Stone arch bridges (`waterFeatures[].bridges`) spanning cleanly above waterways
 *   7. 16-category RPG composite landmarks (`landmarks`) with courtyards, side wings, main hall
 *      volumes, category-tailored roof ornamentation, pure-vector micro-badges & haloed titles
 *   8. Outer stone fortifications (`wall`, strictly omitted for `'rural_village'`) with bastions
 *      and cleanly carved gate openings + gatehouse arches (`gate` / `rail_gate` / `harbor_gate`)
 *   9. Vertical connectivity facilities (`verticalLinks`: stairway / elevator / ramp / portal)
 *  10. Upright tangent-aligned curved street name typography (`(-90°, +90°]`) with collision avoidance
 */

import type {
  BBox,
  CityLandmarkCategory,
  CityLandmarkSize,
  RenderedCityLandmark,
  StreetBlockKind,
  StreetBuildingFootprint,
  StreetLayoutScene,
  StreetSegment,
  StreetVerticalLink,
  StreetWallGate,
  StreetWaterFeature,
  ThemeTokens,
  Vec2,
} from '../schema';
import {
  offsetPolyline,
  sampleRouteAlongArc,
  smoothRoutePolyline,
} from './drawRoutes';
import { estimateTextWidth } from './labels';

export interface StreetLayoutPalette {
  ground: string;
  outerMeadow: string;
  farmFills: readonly string[];
  farmFurrow: string;
  farmBorder: string;
  waterFill: string;
  waterShallow: string;
  waterStroke: string;
  waterCurrent: string;
  pierFill: string;
  pierStroke: string;
  pierPlank: string;
  bridgeDeck: string;
  bridgeParapet: string;
  bridgeShadow: string;
  blockFills: Record<StreetBlockKind, string>;
  blockStroke: string;
  parkTreeFill: string;
  parkTreeStroke: string;
  buildingShadow: string;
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

function safeColor(color: string | undefined, fallback: string): string {
  if (!color) return fallback;
  const trimmed = color.trim();
  return SAFE_COLOR_RE.test(trimmed) ? trimmed : fallback;
}

function deterministicHash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function clampVal(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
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
  layout?: Pick<StreetLayoutScene, 'tierMeta'> | null,
): boolean {
  const tm = layout?.tierMeta;
  if (!tm) return false;
  return (
    tm.stackMode === 'tiered_citadel' &&
    tm.zIndex >= 0 &&
    tm.role !== 'underworld' &&
    tm.radiusRatio < 0.98 &&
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
      farmFills: ['#24202f', '#21262d', '#28222d', '#1f232c'],
      farmFurrow: 'rgba(217, 155, 84, 0.22)',
      farmBorder: 'rgba(148, 163, 184, 0.26)',
      waterFill: '#0e3247',
      waterShallow: '#164e63',
      waterStroke: '#2dd4bf',
      waterCurrent: 'rgba(94, 234, 212, 0.42)',
      pierFill: '#4a3a2f',
      pierStroke: '#d99b54',
      pierPlank: 'rgba(254, 215, 170, 0.24)',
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
      buildingShadow: 'rgba(3, 2, 8, 0.68)',
      buildingStroke: '#9d8267',
      buildingRidge: 'rgba(253, 224, 171, 0.36)',
      roofByTier: {
        1: '#352e42',
        2: '#463856',
        3: '#69433d',
      },
      roofWorkshop: '#3b3747',
      roofDock: '#2f3e4f',
      arterialCasing: '#d98a3c',
      arterialFill: '#453528',
      streetCasing: '#9c6e3f',
      streetFill: '#332a29',
      alleyCasing: '#6e5746',
      alleyFill: '#27222b',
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
      torchGlow: 'rgba(251, 176, 64, 0.2)',
      landmarkCourtyardFill: '#342c3e',
      landmarkCourtyardStroke: '#d4a36a',
      landmarkLabelFill: '#fef3c7',
      landmarkLabelHalo: 'rgba(12, 9, 18, 0.92)',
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
    const defaultGround = isRural ? '#162126' : '#131c29';
    return {
      ground: defaultGround,
      outerMeadow: '#101822',
      farmFills: ['#1c2d29', '#1f322a', '#233126', '#192a2b'],
      farmFurrow: 'rgba(110, 231, 183, 0.2)',
      farmBorder: 'rgba(148, 163, 184, 0.28)',
      waterFill: '#0e2c48',
      waterShallow: '#163e63',
      waterStroke: '#38bdf8',
      waterCurrent: 'rgba(125, 211, 252, 0.34)',
      pierFill: '#3b495c',
      pierStroke: '#7dd3fc',
      pierPlank: 'rgba(224, 242, 254, 0.25)',
      bridgeDeck: '#334155',
      bridgeParapet: '#93c5fd',
      bridgeShadow: 'rgba(2, 6, 23, 0.55)',
      blockFills: {
        core: '#26344a',
        commercial: '#212e42',
        residential: '#1a2536',
        workshop: '#202938',
        farm: '#1c2d29',
        dock: '#1a2d3e',
        plaza: '#273850',
        park: '#17342d',
      },
      blockStroke: 'rgba(148, 163, 184, 0.24)',
      parkTreeFill: '#245848',
      parkTreeStroke: '#4ade80',
      buildingShadow: 'rgba(2, 6, 23, 0.54)',
      buildingStroke: '#7890aa',
      buildingRidge: 'rgba(226, 232, 240, 0.34)',
      roofByTier: {
        1: '#2e4159',
        2: '#3f5775',
        3: '#b9652c',
      },
      roofWorkshop: '#38485e',
      roofDock: '#334e64',
      arterialCasing: '#64748b',
      arterialFill: '#2c415c',
      streetCasing: '#475569',
      streetFill: '#23344a',
      alleyCasing: '#334155',
      alleyFill: '#1c2a3c',
      dirtBed: '#37352b',
      dirtVerge: 'rgba(203, 186, 146, 0.45)',
      railBallast: '#1e293b',
      railColor: theme.routes.railwayColor,
      railTieColor: theme.routes.railwayTieColor,
      wallShadow: 'rgba(2, 6, 23, 0.6)',
      wallOuter: '#0f172a',
      wallCore: '#64748b',
      wallCrest: '#38bdf8',
      towerFill: '#475569',
      towerStroke: '#bae6fd',
      gateFill: '#1e293b',
      gateStroke: '#38bdf8',
      railGateAccent: '#38bdf8',
      harborGateAccent: '#2dd4bf',
      terraceOuterBackdrop: '#09111d',
      terraceLowerShadowFill: 'rgba(30, 58, 95, 0.34)',
      terraceLowerShadowStroke: 'rgba(125, 211, 252, 0.32)',
      terraceCliffShadow: 'rgba(2, 6, 23, 0.62)',
      terraceSlopeFill: '#24354c',
      terraceSlopeHachure: 'rgba(148, 163, 184, 0.34)',
      terraceRimHighlight: '#7dd3fc',
      terraceRimShadow: '#09111d',
      torchGlow: 'rgba(56, 189, 248, 0.16)',
      landmarkCourtyardFill: '#24344c',
      landmarkCourtyardStroke: '#64748b',
      landmarkLabelFill: '#f1f5f9',
      landmarkLabelHalo: 'rgba(9, 15, 26, 0.92)',
      streetLabelFill: '#bae6fd',
      streetLabelHalo: 'rgba(9, 15, 26, 0.88)',
      verticalLinkBg: '#162436',
      verticalLinkStroke: '#38bdf8',
      verticalLinkText: '#e0f2fe',
      verticalLinkAccent: '#38bdf8',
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
      farmFills: ['#dde8c3', '#e7ecc8', '#d4e2ba', '#e3e4be'],
      farmFurrow: 'rgba(92, 118, 66, 0.3)',
      farmBorder: 'rgba(107, 128, 78, 0.45)',
      waterFill: '#8ac0de',
      waterShallow: '#b4d8ec',
      waterStroke: '#34749d',
      waterCurrent: 'rgba(255, 255, 255, 0.42)',
      pierFill: '#a89074',
      pierStroke: '#574736',
      pierPlank: 'rgba(87, 71, 54, 0.32)',
      bridgeDeck: '#f8fafc',
      bridgeParapet: '#475569',
      bridgeShadow: 'rgba(15, 23, 42, 0.2)',
      blockFills: {
        core: '#ece5d8',
        commercial: '#f2e8da',
        residential: '#eaece7',
        workshop: '#e2e6eb',
        farm: '#dde8c3',
        dock: '#dfe6ed',
        plaza: '#e4e7ec',
        park: '#c4dfb7',
      },
      blockStroke: 'rgba(100, 116, 139, 0.28)',
      parkTreeFill: '#78b073',
      parkTreeStroke: '#3c6e44',
      buildingShadow: 'rgba(15, 23, 42, 0.17)',
      buildingStroke: '#475569',
      buildingRidge: 'rgba(255, 255, 255, 0.38)',
      roofByTier: {
        1: '#d8b79a',
        2: '#c98863',
        3: '#b44f44',
      },
      roofWorkshop: '#9aa7b6',
      roofDock: '#a8927c',
      arterialCasing: '#8b7355',
      arterialFill: '#fff9ea',
      streetCasing: '#94a3b8',
      streetFill: '#ffffff',
      alleyCasing: '#cbd5e1',
      alleyFill: '#f8fafc',
      dirtBed: '#e3d4b4',
      dirtVerge: '#967c52',
      railBallast: '#d6dce3',
      railColor: theme.routes.railwayColor,
      railTieColor: theme.routes.railwayTieColor,
      wallShadow: 'rgba(15, 23, 42, 0.22)',
      wallOuter: '#334155',
      wallCore: '#cbd5e1',
      wallCrest: '#64748b',
      towerFill: '#94a3b8',
      towerStroke: '#1e293b',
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
      farmFills: ['#eef2e5', '#f3f4e8', '#e9efe2', '#f1efe3'],
      farmFurrow: 'rgba(100, 116, 139, 0.26)',
      farmBorder: 'rgba(100, 116, 139, 0.42)',
      waterFill: '#dbeafe',
      waterShallow: '#eff6ff',
      waterStroke: '#2563eb',
      waterCurrent: 'rgba(37, 99, 235, 0.25)',
      pierFill: '#e2e8f0',
      pierStroke: '#334155',
      pierPlank: 'rgba(51, 65, 85, 0.28)',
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
      buildingShadow: 'rgba(15, 23, 42, 0.12)',
      buildingStroke: '#334155',
      buildingRidge: 'rgba(255, 255, 255, 0.5)',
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
      streetLabelFill: '#334155',
      streetLabelHalo: 'rgba(255, 255, 255, 0.92)',
      verticalLinkBg: '#ffffff',
      verticalLinkStroke: '#1e293b',
      verticalLinkText: '#0f172a',
      verticalLinkAccent: '#2563eb',
      isUnderworld: false,
    };
  }

  // Default: parchment-fantasy (warm hand-drawn Renaissance / Watabou map look)
  const defaultGround = isRural ? '#e9e1c2' : '#efe5cc';
  return {
    ground: layout?.groundTint ? safeColor(layout.groundTint, defaultGround) : defaultGround,
    outerMeadow: '#e4dbb9',
    farmFills: ['#d9d6a1', '#e3d7a3', '#cdd49f', '#ded199'],
    farmFurrow: 'rgba(116, 94, 52, 0.34)',
    farmBorder: 'rgba(122, 98, 58, 0.48)',
    waterFill: '#a8c6ce',
    waterShallow: '#c9dfde',
    waterStroke: '#4c6e7b',
    waterCurrent: 'rgba(247, 239, 224, 0.46)',
    pierFill: '#9e764d',
    pierStroke: '#573b21',
    pierPlank: 'rgba(66, 43, 22, 0.35)',
    bridgeDeck: '#ded0b4',
    bridgeParapet: '#5a4028',
    bridgeShadow: 'rgba(58, 39, 21, 0.24)',
    blockFills: {
      core: '#e6d8b9',
      commercial: '#e5d7bb',
      residential: '#eadfc6',
      workshop: '#dfd5be',
      farm: '#d9d6a1',
      dock: '#d9ccb2',
      plaza: '#dfd2b4',
      park: '#c5d1a3',
    },
    blockStroke: 'rgba(112, 86, 54, 0.3)',
    parkTreeFill: '#92a673',
    parkTreeStroke: '#475c3c',
    buildingShadow: 'rgba(68, 46, 24, 0.24)',
    buildingStroke: '#4a321e',
    buildingRidge: 'rgba(255, 248, 232, 0.34)',
    roofByTier: {
      1: '#cba073',
      2: '#bc7850',
      3: '#a54f3b',
    },
    roofWorkshop: '#92816f',
    roofDock: '#9c7d5c',
    arterialCasing: '#775a3c',
    arterialFill: '#f7efdd',
    streetCasing: '#8c6f4e',
    streetFill: '#f4ebd8',
    alleyCasing: '#a68b6b',
    alleyFill: '#efe5cf',
    dirtBed: '#d9c397',
    dirtVerge: '#856740',
    railBallast: '#d9cbb3',
    railColor: theme.routes.railwayColor,
    railTieColor: theme.routes.railwayTieColor,
    wallShadow: 'rgba(58, 38, 20, 0.28)',
    wallOuter: '#563e27',
    wallCore: '#ccbba0',
    wallCrest: '#7b5f42',
    towerFill: '#baa688',
    towerStroke: '#47301c',
    gateFill: '#f5ecd9',
    gateStroke: '#4c331e',
    railGateAccent: '#3a2617',
    harborGateAccent: '#3f6473',
    terraceOuterBackdrop: '#ded5bf',
    terraceLowerShadowFill: 'rgba(122, 102, 72, 0.2)',
    terraceLowerShadowStroke: 'rgba(98, 76, 48, 0.38)',
    terraceCliffShadow: 'rgba(56, 38, 18, 0.34)',
    terraceSlopeFill: '#cbbba0',
    terraceSlopeHachure: 'rgba(84, 60, 34, 0.42)',
    terraceRimHighlight: '#fbf4e3',
    terraceRimShadow: '#543c24',
    torchGlow: 'rgba(234, 158, 56, 0.16)',
    landmarkCourtyardFill: '#e4d7b8',
    landmarkCourtyardStroke: '#735638',
    landmarkLabelFill: '#2c1b0e',
    landmarkLabelHalo: 'rgba(252, 246, 232, 0.94)',
    streetLabelFill: '#4a311b',
    streetLabelHalo: 'rgba(250, 243, 226, 0.9)',
    verticalLinkBg: '#fbf5e6',
    verticalLinkStroke: '#593d23',
    verticalLinkText: '#2c1b0e',
    verticalLinkAccent: '#b45309',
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
  const palette = getStreetLayoutPalette(theme, layout ?? undefined);
  if (isUnderworldStreetLayout(layout)) {
    return palette.outerMeadow;
  }
  if (isUpperTieredCitadel(layout)) {
    return palette.terraceOuterBackdrop;
  }
  return palette.ground;
}

/* -------------------------------------------------------------------------- */
/* Headless Cartographic Geometry Helpers (Canvas 2D + SVG Shared)            */
/* -------------------------------------------------------------------------- */

function computePolygonCentroid(polygon: readonly Vec2[]): Vec2 {
  if (polygon.length === 0) return [0, 0];
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < polygon.length; i += 1) {
    sx += polygon[i][0];
    sy += polygon[i][1];
  }
  return [sx / polygon.length, sy / polygon.length];
}

function computePolygonBounds(polygon: readonly Vec2[]): BBox {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < polygon.length; i += 1) {
    const [x, y] = polygon[i];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  if (!Number.isFinite(minX)) return [0, 0, 0, 0];
  return [minX, minY, maxX, maxY];
}

function findLongestEdgeAngle(polygon: readonly Vec2[]): number {
  let bestLenSq = -1;
  let angle = 0;
  const n = polygon.length;
  for (let i = 0; i < n; i += 1) {
    const a = polygon[i];
    const b = polygon[(i + 1) % n];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const lenSq = dx * dx + dy * dy;
    if (lenSq > bestLenSq) {
      bestLenSq = lenSq;
      angle = Math.atan2(dy, dx);
    }
  }
  return angle;
}

function boxesOverlap(a: BBox, b: BBox): boolean {
  return !(a[2] <= b[0] || a[0] >= b[2] || a[3] <= b[1] || a[1] >= b[3]);
}

function boxOverlapArea(a: BBox, b: BBox): number {
  const ox = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
  const oy = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  return ox > 0 && oy > 0 ? ox * oy : 0;
}

/**
 * Generates clipped, boundary-aligned plowed furrow line segments inside any
 * convex or concave farm polygon. Works identically in Canvas 2D and headless SVG.
 */
export function computeFarmFurrows(
  polygon: readonly Vec2[],
  spacing = 7.5,
): Array<[Vec2, Vec2]> {
  if (polygon.length < 3 || spacing <= 1) return [];

  const [cx, cy] = computePolygonCentroid(polygon);
  const angle = findLongestEdgeAngle(polygon);
  const cosA = Math.cos(angle);
  const sinA = Math.sin(angle);

  // Rotate polygon into local frame where furrows run horizontally along local X
  const local: Vec2[] = new Array(polygon.length);
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < polygon.length; i += 1) {
    const dx = polygon[i][0] - cx;
    const dy = polygon[i][1] - cy;
    const lx = dx * cosA + dy * sinA;
    const ly = -dx * sinA + dy * cosA;
    local[i] = [lx, ly];
    if (ly < minY) minY = ly;
    if (ly > maxY) maxY = ly;
  }

  const inset = 2.4;
  if (maxY - minY < spacing * 0.9) return [];

  const segments: Array<[Vec2, Vec2]> = [];
  const n = local.length;
  const startY = minY + spacing * 0.65;
  const endY = maxY - spacing * 0.45;
  const maxLines = 48;
  const effStep = Math.max(spacing, (endY - startY) / maxLines);

  for (let y = startY; y <= endY; y += effStep) {
    const xs: number[] = [];
    for (let i = 0; i < n; i += 1) {
      const a = local[i];
      const b = local[(i + 1) % n];
      const ay = a[1];
      const by = b[1];
      if ((ay <= y && by > y) || (by <= y && ay > y)) {
        const t = (y - ay) / (by - ay);
        xs.push(a[0] + t * (b[0] - a[0]));
      }
    }
    if (xs.length < 2) continue;
    xs.sort((u, v) => u - v);

    for (let k = 0; k + 1 < xs.length; k += 2) {
      const x0 = xs[k] + inset;
      const x1 = xs[k + 1] - inset;
      if (x1 - x0 < 5) continue;
      const p0: Vec2 = [cx + x0 * cosA - y * sinA, cy + x0 * sinA + y * cosA];
      const p1: Vec2 = [cx + x1 * cosA - y * sinA, cy + x1 * sinA + y * cosA];
      segments.push([p0, p1]);
    }
  }

  return segments;
}

/**
 * Computes a subtle roof-ridge highlight line along a building's longest axis
 * so larger structures read with crisp architectural depth rather than flat blobs.
 */
function computeBuildingRidgeSegment(polygon: readonly Vec2[]): [Vec2, Vec2] | null {
  if (polygon.length < 3) return null;
  const [cx, cy] = computePolygonCentroid(polygon);
  const angle = findLongestEdgeAngle(polygon);
  const cosA = Math.cos(angle);
  const sinA = Math.sin(angle);

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < polygon.length; i += 1) {
    const dx = polygon[i][0] - cx;
    const dy = polygon[i][1] - cy;
    const lx = dx * cosA + dy * sinA;
    const ly = -dx * sinA + dy * cosA;
    if (lx < minX) minX = lx;
    if (lx > maxX) maxX = lx;
    if (ly < minY) minY = ly;
    if (ly > maxY) maxY = ly;
  }

  const lenX = maxX - minX;
  const lenY = maxY - minY;
  if (lenX < 10 || lenY < 5) return null;

  const halfSpan = lenX * 0.34;
  return [
    [cx - halfSpan * cosA, cy - halfSpan * sinA],
    [cx + halfSpan * cosA, cy + halfSpan * sinA],
  ];
}

function normalizeClosedRing(ring: readonly Vec2[]): Vec2[] {
  if (ring.length < 3) return [];
  const out: Vec2[] = [];
  for (let i = 0; i < ring.length; i += 1) {
    const p = ring[i];
    const prev = out[out.length - 1];
    if (!prev || Math.hypot(p[0] - prev[0], p[1] - prev[1]) > 0.25) {
      out.push([p[0], p[1]]);
    }
  }
  if (out.length >= 2) {
    const first = out[0];
    const last = out[out.length - 1];
    if (Math.hypot(first[0] - last[0], first[1] - last[1]) <= 0.5) {
      out.pop();
    }
  }
  return out.length >= 3 ? out : [];
}

/**
 * Expands a closed terrace polygon outward by `distance` units to form a stone
 * escarpment plinth / cliff slope base without miter spikes.
 */
function expandRingOutward(ring: readonly Vec2[], distance: number): Vec2[] {
  const clean = normalizeClosedRing(ring);
  if (clean.length < 3 || distance <= 0) return clean;
  const [cx, cy] = computePolygonCentroid(clean);
  const n = clean.length;
  const out: Vec2[] = new Array(n);

  for (let i = 0; i < n; i += 1) {
    const prev = clean[(i - 1 + n) % n];
    const cur = clean[i];
    const next = clean[(i + 1) % n];

    // Radial outward direction from centroid
    const rx = cur[0] - cx;
    const ry = cur[1] - cy;
    const rLen = Math.hypot(rx, ry) || 1;
    const rux = rx / rLen;
    const ruy = ry / rLen;

    // Outward edge normals averaged around vertex
    const e1x = cur[0] - prev[0];
    const e1y = cur[1] - prev[1];
    const e1Len = Math.hypot(e1x, e1y) || 1;
    let n1x = -e1y / e1Len;
    let n1y = e1x / e1Len;
    if (n1x * rux + n1y * ruy < 0) {
      n1x = -n1x;
      n1y = -n1y;
    }

    const e2x = next[0] - cur[0];
    const e2y = next[1] - cur[1];
    const e2Len = Math.hypot(e2x, e2y) || 1;
    let n2x = -e2y / e2Len;
    let n2y = e2x / e2Len;
    if (n2x * rux + n2y * ruy < 0) {
      n2x = -n2x;
      n2y = -n2y;
    }

    const bx = (n1x + n2x) * 0.6 + rux * 0.4;
    const by = (n1y + n2y) * 0.6 + ruy * 0.4;
    const bLen = Math.hypot(bx, by) || 1;
    out[i] = [cur[0] + (bx / bLen) * distance, cur[1] + (by / bLen) * distance];
  }
  return out;
}

interface CliffHachureTick {
  p0: Vec2;
  p1: Vec2;
  shaded: boolean;
}

/**
 * Generates radiating masonry / cliff-escarpment hachure ticks between the terrace
 * parapet rim and the outward cliff toe ring, heavier on the SE shaded flank.
 */
function computeTerraceCliffHachures(
  innerRing: readonly Vec2[],
  outerRing: readonly Vec2[],
  spacing = 15,
): CliffHachureTick[] {
  const n = Math.min(innerRing.length, outerRing.length);
  if (n < 3) return [];
  const ticks: CliffHachureTick[] = [];
  for (let i = 0; i < n; i += 1) {
    const a0 = innerRing[i];
    const a1 = innerRing[(i + 1) % n];
    const b0 = outerRing[i];
    const b1 = outerRing[(i + 1) % n];
    const segLen = Math.hypot(a1[0] - a0[0], a1[1] - a0[1]);
    if (segLen < 2) continue;
    const steps = Math.max(1, Math.floor(segLen / spacing));
    for (let s = 0; s < steps; s += 1) {
      const t = (s + 0.5) / steps;
      const px = a0[0] + (a1[0] - a0[0]) * t;
      const py = a0[1] + (a1[1] - a0[1]) * t;
      const qx = b0[0] + (b1[0] - b0[0]) * t;
      const qy = b0[1] + (b1[1] - b0[1]) * t;
      const dx = qx - px;
      const dy = qy - py;
      // SE lighting: outward vectors pointing South/East are in deeper shadow
      const seDot = dx * 0.707 + dy * 0.707;
      const shaded = seDot > 0;
      const frac = shaded ? 0.92 : 0.62;
      ticks.push({
        p0: [px, py],
        p1: [px + dx * frac, py + dy * frac],
        shaded,
      });
    }
  }
  return ticks;
}

/**
 * Splits a closed city wall ring around each gate opening so roads and railways
 * pass cleanly THROUGH the open gates instead of being cut across by solid masonry.
 */
export function splitWallRingByGates(
  outerRing: readonly Vec2[],
  gates: readonly StreetWallGate[],
  thickness: number,
): Vec2[][] {
  const ring = normalizeClosedRing(outerRing);
  if (ring.length < 3) return [];

  if (!gates || gates.length === 0) {
    return [[...ring, ring[0]]];
  }

  const gapRadius = Math.max(11, thickness * 1.45);
  const gapRadiusSq = gapRadius * gapRadius;
  const polylines: Vec2[][] = [];
  let current: Vec2[] = [];

  const flushCurrent = (): void => {
    if (current.length >= 2) {
      polylines.push(current);
    }
    current = [];
  };

  const n = ring.length;
  for (let i = 0; i < n; i += 1) {
    const a = ring[i];
    const b = ring[(i + 1) % n];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const segLenSq = dx * dx + dy * dy;
    if (segLenSq < 1e-4) continue;

    const blocked: Array<[number, number]> = [];
    for (let g = 0; g < gates.length; g += 1) {
      const [gx, gy] = gates[g].position;
      const fx = a[0] - gx;
      const fy = a[1] - gy;
      const B = 2 * (fx * dx + fy * dy);
      const C = fx * fx + fy * fy - gapRadiusSq;
      const disc = B * B - 4 * segLenSq * C;
      if (disc <= 0) continue;
      const sqrtD = Math.sqrt(disc);
      const t0 = Math.max(0, (-B - sqrtD) / (2 * segLenSq));
      const t1 = Math.min(1, (-B + sqrtD) / (2 * segLenSq));
      if (t1 - t0 > 1e-4) {
        blocked.push([t0, t1]);
      }
    }

    if (blocked.length === 0) {
      if (current.length === 0) {
        current.push([a[0], a[1]], [b[0], b[1]]);
      } else {
        current.push([b[0], b[1]]);
      }
      continue;
    }

    blocked.sort((u, v) => u[0] - v[0]);
    const merged: Array<[number, number]> = [blocked[0]];
    for (let k = 1; k < blocked.length; k += 1) {
      const prev = merged[merged.length - 1];
      if (blocked[k][0] <= prev[1] + 1e-4) {
        prev[1] = Math.max(prev[1], blocked[k][1]);
      } else {
        merged.push(blocked[k]);
      }
    }

    let cursor = 0;
    for (let k = 0; k < merged.length; k += 1) {
      const [b0, b1] = merged[k];
      if (b0 > cursor + 1e-4) {
        const p0: Vec2 = [a[0] + dx * cursor, a[1] + dy * cursor];
        const p1: Vec2 = [a[0] + dx * b0, a[1] + dy * b0];
        if (current.length === 0) {
          current.push(p0, p1);
        } else {
          const prev = current[current.length - 1];
          if (Math.hypot(prev[0] - p0[0], prev[1] - p0[1]) > 0.5) {
            current.push(p0);
          }
          current.push(p1);
        }
      }
      flushCurrent();
      cursor = Math.max(cursor, b1);
    }

    if (cursor < 1 - 1e-4) {
      const p0: Vec2 = [a[0] + dx * cursor, a[1] + dy * cursor];
      const p1: Vec2 = [b[0], b[1]];
      current.push(p0, p1);
    }
  }
  flushCurrent();

  if (polylines.length >= 2) {
    const first = polylines[0];
    const last = polylines[polylines.length - 1];
    const endPt = last[last.length - 1];
    const startPt = first[0];
    if (Math.hypot(endPt[0] - startPt[0], endPt[1] - startPt[1]) <= 0.75) {
      polylines[0] = [...last.slice(0, -1), ...first];
      polylines.pop();
    }
  }

  return polylines;
}

/**
 * Selects spaced corner bastion tower positions along the city wall ring,
 * keeping clear of gate openings.
 */
function selectWallBastionPoints(
  outerRing: readonly Vec2[],
  gates: readonly StreetWallGate[],
  thickness: number,
): Vec2[] {
  const ring = normalizeClosedRing(outerRing);
  if (ring.length < 3) return [];

  const gateClearance = Math.max(20, thickness * 2.2);
  const minTowerSpacing = 54;
  const towers: Vec2[] = [];

  for (let i = 0; i < ring.length; i += 1) {
    const pt = ring[i];
    let nearGate = false;
    for (let g = 0; g < gates.length; g += 1) {
      const gp = gates[g].position;
      if (Math.hypot(pt[0] - gp[0], pt[1] - gp[1]) < gateClearance) {
        nearGate = true;
        break;
      }
    }
    if (nearGate) continue;

    let tooClose = false;
    for (let t = 0; t < towers.length; t += 1) {
      if (Math.hypot(pt[0] - towers[t][0], pt[1] - towers[t][1]) < minTowerSpacing) {
        tooClose = true;
        break;
      }
    }
    if (!tooClose) {
      towers.push(pt);
    }
  }
  return towers;
}

function resolveBuildingRoofColor(
  building: StreetBuildingFootprint,
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
): string {
  if (!palette.isUnderworld && (theme.id === 'parchment-fantasy' || theme.id === 'modern-atlas')) {
    if (building.roofColor && SAFE_COLOR_RE.test(building.roofColor.trim())) {
      return building.roofColor.trim();
    }
  }
  if (building.kind === 'workshop') return palette.roofWorkshop;
  if (building.kind === 'dock') return palette.roofDock;
  const tier = building.heightTier ?? 1;
  return palette.roofByTier[tier] ?? palette.roofByTier[1];
}

function resolveBuildingShadowOffset(heightTier: 1 | 2 | 3 | undefined): [number, number] {
  if (heightTier === 3) return [4.8, 5.2];
  if (heightTier === 2) return [3.3, 3.7];
  return [2.1, 2.5];
}

function computeParkTreeDots(polygon: readonly Vec2[], blockId: string): Vec2[] {
  if (polygon.length < 3) return [];
  const [cx, cy] = computePolygonCentroid(polygon);
  let maxDist = 0;
  for (let i = 0; i < polygon.length; i += 1) {
    const d = Math.hypot(polygon[i][0] - cx, polygon[i][1] - cy);
    if (d > maxDist) maxDist = d;
  }
  const r = Math.max(8, maxDist * 0.42);
  const hash = deterministicHash(blockId);
  const count = Math.max(3, Math.min(7, Math.floor(maxDist / 16)));
  const dots: Vec2[] = [];
  for (let i = 0; i < count; i += 1) {
    const a = ((hash % 360) * Math.PI) / 180 + (i * Math.PI * 2) / count;
    const dist = r * (0.42 + ((hash >> (i * 3)) & 7) / 14);
    dots.push([cx + Math.cos(a) * dist, cy + Math.sin(a) * dist]);
  }
  return dots;
}

/* -------------------------------------------------------------------------- */
/* 16-Category RPG Landmark Styling & Headless Placement Helpers              */
/* -------------------------------------------------------------------------- */

interface LandmarkVisualStyle {
  roof: string;
  wingRoof: string;
  accent: string;
  courtyard: string;
}

const LANDMARK_CATEGORY_FALLBACK_STYLE: Record<CityLandmarkCategory, LandmarkVisualStyle> = {
  palace: {
    roof: '#c98a2e',
    wingRoof: '#b57b31',
    accent: '#f59e0b',
    courtyard: '#f1e4c2',
  },
  alchemy_guild: {
    roof: '#5c4b8a',
    wingRoof: '#4c3f73',
    accent: '#2dd4bf',
    courtyard: '#dfd8ec',
  },
  adventurer_guild: {
    roof: '#8f4f32',
    wingRoof: '#7a462f',
    accent: '#d97706',
    courtyard: '#e5d6bd',
  },
  inn: {
    roof: '#c96f3a',
    wingRoof: '#b36132',
    accent: '#f59e0b',
    courtyard: '#eadcc3',
  },
  tavern: {
    roof: '#b85a31',
    wingRoof: '#9e4c28',
    accent: '#fb923c',
    courtyard: '#e7d6bc',
  },
  cathedral: {
    roof: '#5e7391',
    wingRoof: '#4f637f',
    accent: '#eab308',
    courtyard: '#ece8de',
  },
  academy: {
    roof: '#3f5f8f',
    wingRoof: '#354f78',
    accent: '#60a5fa',
    courtyard: '#dde5f0',
  },
  market: {
    roof: '#c26148',
    wingRoof: '#b6893e',
    accent: '#e11d48',
    courtyard: '#efe2c7',
  },
  smith: {
    roof: '#5c3b36',
    wingRoof: '#4d3632',
    accent: '#ef4444',
    courtyard: '#d8cdc0',
  },
  library: {
    roof: '#4b6b63',
    wingRoof: '#3e5a53',
    accent: '#14b8a6',
    courtyard: '#e3e8e0',
  },
  harbor: {
    roof: '#6d5e4e',
    wingRoof: '#5c4f41',
    accent: '#0284c7',
    courtyard: '#d8ccb8',
  },
  black_market: {
    roof: '#463259',
    wingRoof: '#372647',
    accent: '#a855f7',
    courtyard: '#cdc1d9',
  },
  guardhouse: {
    roof: '#5a6370',
    wingRoof: '#4b535e',
    accent: '#64748b',
    courtyard: '#dcd8cf',
  },
  hospital: {
    roof: '#d9d3c7',
    wingRoof: '#c7c1b6',
    accent: '#10b981',
    courtyard: '#eef2eb',
  },
  station: {
    roof: '#536475',
    wingRoof: '#465463',
    accent: '#0ea5e9',
    courtyard: '#dce2e8',
  },
  custom: {
    roof: '#a66b46',
    wingRoof: '#8f5b3a',
    accent: '#b45309',
    courtyard: '#e5dac2',
  },
};

function resolveLandmarkColors(
  lm: RenderedCityLandmark,
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
): LandmarkVisualStyle {
  const base = LANDMARK_CATEGORY_FALLBACK_STYLE[lm.category] ?? LANDMARK_CATEGORY_FALLBACK_STYLE.custom;
  const accent = safeColor(lm.accentColor, base.accent);
  const rawRoof = safeColor(lm.roofColor, base.roof);

  if (palette.isUnderworld || theme.isDark) {
    return {
      roof: rawRoof,
      wingRoof: base.wingRoof,
      accent,
      courtyard: palette.landmarkCourtyardFill,
    };
  }
  if (theme.id === 'tracing-overlay') {
    return {
      roof: rawRoof,
      wingRoof: base.wingRoof,
      accent,
      courtyard: palette.landmarkCourtyardFill,
    };
  }
  return {
    roof: rawRoof,
    wingRoof: base.wingRoof,
    accent,
    courtyard: base.courtyard,
  };
}

function landmarkSizeOrder(size: CityLandmarkSize): number {
  if (size === 'monumental') return 4;
  if (size === 'large') return 3;
  if (size === 'medium') return 2;
  return 1;
}

function landmarkShadowOffset(size: CityLandmarkSize): [number, number] {
  if (size === 'monumental') return [7.0, 7.8];
  if (size === 'large') return [5.5, 6.2];
  if (size === 'medium') return [4.2, 4.8];
  return [3.2, 3.6];
}

function landmarkBadgeRadius(size: CityLandmarkSize, scaleComp: number): number {
  const base = size === 'monumental' ? 9.5 : size === 'large' ? 8.5 : size === 'medium' ? 7.6 : 6.8;
  return base * scaleComp;
}

function landmarkFontSize(size: CityLandmarkSize, scaleComp: number): number {
  const base = size === 'monumental' ? 12.5 : size === 'large' ? 11.4 : size === 'medium' ? 10.6 : 9.8;
  return Math.max(9.2, base * scaleComp);
}

interface PlacedLandmarkLabel {
  landmark: RenderedCityLandmark;
  displayName: string;
  anchor: Vec2;
  badgePos: Vec2;
  badgeRadius: number;
  fontSize: number;
  fontWeight: number;
  box: BBox;
}

function resolveLandmarkCenter(lm: RenderedCityLandmark): Vec2 {
  if (
    Array.isArray(lm.position) &&
    Number.isFinite(lm.position[0]) &&
    Number.isFinite(lm.position[1])
  ) {
    return [lm.position[0], lm.position[1]];
  }
  return computePolygonCentroid(lm.footprint);
}

/**
 * Computes collision-free anchor positions for landmark titles with 4-quadrant
 * fallback (`bottom -> top -> right -> left`), recording obstacle boxes so curved
 * street names never collide with central landmark titles.
 */
function layoutLandmarkLabels(
  landmarks: readonly RenderedCityLandmark[],
  scaleComp: number,
  nameOverrides?: ReadonlyMap<string, string>,
): { placed: PlacedLandmarkLabel[]; boxes: BBox[]; centers: Vec2[] } {
  const sorted = [...landmarks].sort(
    (a, b) => landmarkSizeOrder(b.size) - landmarkSizeOrder(a.size) || a.id.localeCompare(b.id),
  );
  const placed: PlacedLandmarkLabel[] = [];
  const boxes: BBox[] = [];
  const centers: Vec2[] = [];

  for (let i = 0; i < sorted.length; i += 1) {
    const lm = sorted[i];
    const center = resolveLandmarkCenter(lm);
    const badgeR = landmarkBadgeRadius(lm.size, scaleComp);
    centers.push(center);
    // Reserve the medallion badge area as an obstacle
    boxes.push([
      center[0] - badgeR - 3,
      center[1] - badgeR - 3,
      center[0] + badgeR + 3,
      center[1] + badgeR + 3,
    ]);
  }

  for (let i = 0; i < sorted.length; i += 1) {
    const lm = sorted[i];
    const displayName = (nameOverrides?.get(lm.entityId) ?? lm.name ?? '').trim();
    if (!displayName) continue;

    const center = resolveLandmarkCenter(lm);
    const badgeR = landmarkBadgeRadius(lm.size, scaleComp);
    const fs = landmarkFontSize(lm.size, scaleComp);
    const fw = lm.size === 'monumental' || lm.size === 'large' ? 700 : 600;
    const textW = estimateTextWidth(displayName, fs, false, 0.25);
    const textH = fs * 1.25;
    const padX = 4;
    const padY = 2.5;
    const halfW = textW * 0.5 + padX;
    const halfH = textH * 0.5 + padY;

    const [, , , fpMaxY] =
      lm.footprint.length >= 3
        ? computePolygonBounds(lm.footprint)
        : [center[0], center[1], center[0], center[1]];
    const bottomDrop = Math.max(
      badgeR + halfH + 3.5,
      Math.min(badgeR + halfH + 16, fpMaxY - center[1] + halfH + 3),
    );
    const topLift = badgeR + halfH + 4.5;
    const sideShift = badgeR + halfW + 5;

    const candidates: Vec2[] = [
      [center[0], center[1] + bottomDrop],
      [center[0], center[1] - topLift],
      [center[0] + sideShift, center[1]],
      [center[0] - sideShift, center[1]],
    ];

    let chosenPos = candidates[0];
    let chosenBox: BBox = [
      chosenPos[0] - halfW,
      chosenPos[1] - halfH,
      chosenPos[0] + halfW,
      chosenPos[1] + halfH,
    ];
    let bestOverlap = Infinity;

    for (let c = 0; c < candidates.length; c += 1) {
      const cand = candidates[c];
      const box: BBox = [
        cand[0] - halfW,
        cand[1] - halfH,
        cand[0] + halfW,
        cand[1] + halfH,
      ];
      let overlap = 0;
      for (let b = 0; b < boxes.length; b += 1) {
        overlap += boxOverlapArea(box, boxes[b]);
      }
      if (overlap < 0.01) {
        chosenPos = cand;
        chosenBox = box;
        bestOverlap = 0;
        break;
      }
      if (overlap < bestOverlap) {
        bestOverlap = overlap;
        chosenPos = cand;
        chosenBox = box;
      }
    }

    boxes.push(chosenBox);
    placed.push({
      landmark: lm,
      displayName,
      anchor: chosenPos,
      badgePos: center,
      badgeRadius: badgeR,
      fontSize: fs,
      fontWeight: fw,
      box: chosenBox,
    });
  }

  return { placed, boxes, centers };
}

/* -------------------------------------------------------------------------- */
/* Upright Curved Street Name Placement (Shared Canvas 2D + Headless SVG)     */
/* -------------------------------------------------------------------------- */

export interface StreetLabelPlacement {
  streetId: string;
  name: string;
  isLandmarkStreet: boolean;
  position: Vec2;
  /** Upright reading angle in radians, strictly within `(-PI/2, +PI/2]`. */
  angleRad: number;
  /** Upright reading angle in degrees, strictly within `(-90, +90]`. */
  angleDeg: number;
  fontSize: number;
  box: BBox;
}

/**
 * Normalizes an angle in radians to the upright reading range `(-PI/2, +PI/2]`
 * (`(-90°, +90°]`) so street text is never rendered upside-down.
 */
export function normalizeUprightAngleRad(rad: number): number {
  let a = rad;
  while (a > Math.PI * 0.5) a -= Math.PI;
  while (a <= -Math.PI * 0.5) a += Math.PI;
  return a;
}

function samplePolylineAtDistance(
  pts: readonly Vec2[],
  cumLen: readonly number[],
  targetDist: number,
): Vec2 {
  const n = pts.length;
  if (n === 0) return [0, 0];
  if (n === 1 || targetDist <= 0) return [pts[0][0], pts[0][1]];
  const total = cumLen[n - 1];
  if (targetDist >= total) return [pts[n - 1][0], pts[n - 1][1]];

  let lo = 0;
  let hi = n - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (cumLen[mid] <= targetDist) lo = mid;
    else hi = mid;
  }
  const segLen = Math.max(1e-6, cumLen[hi] - cumLen[lo]);
  const t = (targetDist - cumLen[lo]) / segLen;
  return [
    pts[lo][0] + (pts[hi][0] - pts[lo][0]) * t,
    pts[lo][1] + (pts[hi][1] - pts[lo][1]) * t,
  ];
}

function computeRotatedBox(center: Vec2, w: number, h: number, angleRad: number): BBox {
  const cos = Math.abs(Math.cos(angleRad));
  const sin = Math.abs(Math.sin(angleRad));
  const halfW = (w * cos + h * sin) * 0.5 + 3;
  const halfH = (w * sin + h * cos) * 0.5 + 2.5;
  return [center[0] - halfW, center[1] - halfH, center[0] + halfW, center[1] + halfH];
}

/**
 * Computes upright tangent-aligned placements for named street segments (`street.name`),
 * prioritizing `isLandmarkStreet === true` while avoiding overlap with landmark titles
 * and badges. Shared between Canvas 2D and SVG export.
 */
export function computeStreetLabelPlacements(
  streets: readonly StreetSegment[],
  obstacleBoxes: readonly BBox[] = [],
  landmarkCenters: readonly Vec2[] = [],
  scaleComp = 1,
): StreetLabelPlacement[] {
  const named = streets.filter(
    (s) => typeof s.name === 'string' && s.name.trim().length > 0 && s.points.length >= 2,
  );
  if (named.length === 0) return [];

  const sorted = [...named].sort((a, b) => {
    const la = a.isLandmarkStreet ? 1 : 0;
    const lb = b.isLandmarkStreet ? 1 : 0;
    if (lb !== la) return lb - la;
    if (b.width !== a.width) return b.width - a.width;
    return a.id.localeCompare(b.id);
  });

  const usedBoxes: BBox[] = [...obstacleBoxes];
  const seenNames = new Set<string>();
  const placements: StreetLabelPlacement[] = [];

  for (let i = 0; i < sorted.length; i += 1) {
    const seg = sorted[i];
    const cleanName = seg.name!.trim();
    const isLandmark = Boolean(seg.isLandmarkStreet);

    // Avoid repeating the same street name twice on split sub-segments unless unique
    const nameKey = cleanName.toLowerCase();
    if (seenNames.has(nameKey)) continue;

    const smoothed = smoothRoutePolyline(seg.points, 3);
    if (smoothed.length < 2) continue;

    const cumLen: number[] = new Array(smoothed.length);
    cumLen[0] = 0;
    for (let k = 1; k < smoothed.length; k += 1) {
      cumLen[k] =
        cumLen[k - 1] +
        Math.hypot(
          smoothed[k][0] - smoothed[k - 1][0],
          smoothed[k][1] - smoothed[k - 1][1],
        );
    }
    const totalLen = cumLen[cumLen.length - 1];
    if (totalLen < 28) continue;

    const fontSize = Math.max(
      8.8,
      (isLandmark ? 10.6 : 9.4) * scaleComp,
    );
    const estW = estimateTextWidth(cleanName, fontSize, false, 0.35);
    const estH = fontSize * 1.22;
    const tangentHalfWindow = Math.min(18, Math.max(6, totalLen * 0.14));

    const ratios = [0.5, 0.38, 0.62, 0.28, 0.72, 0.44, 0.56];
    let chosen: StreetLabelPlacement | null = null;
    let fallback: { placement: StreetLabelPlacement; score: number } | null = null;

    for (let r = 0; r < ratios.length; r += 1) {
      const s = totalLen * ratios[r];
      const pos = samplePolylineAtDistance(smoothed, cumLen, s);
      const p0 = samplePolylineAtDistance(smoothed, cumLen, Math.max(0, s - tangentHalfWindow));
      const p1 = samplePolylineAtDistance(
        smoothed,
        cumLen,
        Math.min(totalLen, s + tangentHalfWindow),
      );
      const dx = p1[0] - p0[0];
      const dy = p1[1] - p0[1];
      if (Math.hypot(dx, dy) < 1e-3) continue;

      const angleRad = normalizeUprightAngleRad(Math.atan2(dy, dx));
      const angleDeg = (angleRad * 180) / Math.PI;
      const nx = -Math.sin(angleRad);
      const ny = Math.cos(angleRad);
      const nudgeDist = Math.max(8.5, seg.width * 0.5 + fontSize * 0.55);

      const offsets = isLandmark ? [0, -nudgeDist, nudgeDist] : [0, -nudgeDist];
      for (let oi = 0; oi < offsets.length; oi += 1) {
        const off = offsets[oi];
        const candPos: Vec2 = [pos[0] + nx * off, pos[1] + ny * off];
        const box = computeRotatedBox(candPos, estW, estH, angleRad);

        let penalty = Math.abs(off) * 0.4;
        let collided = false;
        for (let b = 0; b < usedBoxes.length; b += 1) {
          if (boxesOverlap(box, usedBoxes[b])) {
            collided = true;
            penalty += boxOverlapArea(box, usedBoxes[b]) + 80;
          }
        }
        for (let lc = 0; lc < landmarkCenters.length; lc += 1) {
          const d = Math.hypot(
            candPos[0] - landmarkCenters[lc][0],
            candPos[1] - landmarkCenters[lc][1],
          );
          if (d < 22) {
            collided = true;
            penalty += (22 - d) * 18;
          }
        }

        const candidate: StreetLabelPlacement = {
          streetId: seg.id,
          name: cleanName,
          isLandmarkStreet: isLandmark,
          position: candPos,
          angleRad,
          angleDeg,
          fontSize,
          box,
        };

        if (!collided) {
          chosen = candidate;
          break;
        }
        if (!fallback || penalty < fallback.score) {
          fallback = { placement: candidate, score: penalty };
        }
      }
      if (chosen) break;
    }

    const finalPlacement = chosen ?? (isLandmark && fallback ? fallback.placement : null);
    if (finalPlacement) {
      usedBoxes.push(finalPlacement.box);
      seenNames.add(nameKey);
      placements.push(finalPlacement);
    }
  }

  return placements;
}

/* -------------------------------------------------------------------------- */
/* Vertical Link Helpers (Shared Canvas 2D + Headless SVG)                    */
/* -------------------------------------------------------------------------- */

function formatVerticalLinkCaption(link: StreetVerticalLink): string {
  const raw = (link.label ?? '').trim();
  const prefix =
    link.direction === 'up' ? '▲' : link.direction === 'down' ? '▼' : '⇅';
  if (!raw) {
    return link.direction === 'up'
      ? '▲ 上层'
      : link.direction === 'down'
        ? '▼ 下层'
        : '⇅ 升降';
  }
  if (/^[▲▼↑↓⇅]/.test(raw)) return raw;
  return `${prefix} ${raw}`;
}

function resolveVerticalLinkColor(
  kind: StreetVerticalLink['kind'],
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
): string {
  if (kind === 'portal') return theme.isDark || palette.isUnderworld ? '#c084fc' : '#7c3aed';
  if (kind === 'elevator') return theme.isDark || palette.isUnderworld ? '#38bdf8' : '#0284c7';
  if (kind === 'ramp') return theme.isDark || palette.isUnderworld ? '#34d399' : '#0f766e';
  return palette.verticalLinkAccent;
}

/* -------------------------------------------------------------------------- */
/* Canvas 2D Street Layout Painter                                            */
/* -------------------------------------------------------------------------- */

function tracePoly(ctx: CanvasRenderingContext2D, ring: readonly Vec2[]): void {
  if (ring.length < 3) return;
  ctx.moveTo(ring[0][0], ring[0][1]);
  for (let i = 1; i < ring.length; i += 1) {
    ctx.lineTo(ring[i][0], ring[i][1]);
  }
  ctx.closePath();
}

function tracePolyOffset(
  ctx: CanvasRenderingContext2D,
  ring: readonly Vec2[],
  ox: number,
  oy: number,
): void {
  if (ring.length < 3) return;
  ctx.moveTo(ring[0][0] + ox, ring[0][1] + oy);
  for (let i = 1; i < ring.length; i += 1) {
    ctx.lineTo(ring[i][0] + ox, ring[i][1] + oy);
  }
  ctx.closePath();
}

function traceLine(ctx: CanvasRenderingContext2D, pts: readonly Vec2[]): void {
  if (pts.length < 2) return;
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i += 1) {
    ctx.lineTo(pts[i][0], pts[i][1]);
  }
}

export interface RenderStreetLayoutOptions {
  sceneWidth: number;
  sceneHeight: number;
  scaleComp?: number;
  paperTile?: HTMLCanvasElement | null;
  background?: 'theme' | 'transparent' | string;
  showGrid?: boolean;
  clipBounds?: BBox;
  /** Optional map of `settlementEntityId -> displayName` for live renames. */
  landmarkNameOverrides?: ReadonlyMap<string, string>;
}

function drawStreetRailCanvas(
  ctx: CanvasRenderingContext2D,
  seg: StreetSegment,
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
  scaleComp: number,
): void {
  if (seg.points.length < 2) return;
  const smoothed = smoothRoutePolyline(seg.points, 4);
  const gauge = Math.max(3.0, Math.min(7.5, seg.width * 0.72 * scaleComp));
  const railW = Math.max(0.95, 1.15 * scaleComp);

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // Ballast bed
  ctx.strokeStyle = palette.railBallast;
  ctx.globalAlpha = 0.85;
  ctx.lineWidth = gauge + 4.2 * scaleComp;
  ctx.beginPath();
  traceLine(ctx, smoothed);
  ctx.stroke();

  // Ties / sleepers
  ctx.globalAlpha = 0.92;
  if (theme.id === 'modern-atlas' && !palette.isUnderworld) {
    ctx.strokeStyle = palette.railColor;
    ctx.lineWidth = Math.max(2.2, gauge * 0.65);
    ctx.beginPath();
    traceLine(ctx, smoothed);
    ctx.stroke();

    ctx.strokeStyle = palette.railTieColor;
    ctx.lineWidth = Math.max(1.1, gauge * 0.36);
    ctx.setLineDash([6 * scaleComp, 6 * scaleComp]);
    ctx.lineCap = 'butt';
    ctx.beginPath();
    traceLine(ctx, smoothed);
    ctx.stroke();
    ctx.setLineDash([]);
  } else {
    const tieSpacing = Math.max(5.5, gauge * 2.0);
    const tieHalf = gauge * 0.9;
    const ties = sampleRouteAlongArc(smoothed, tieSpacing, tieSpacing * 0.5);
    ctx.strokeStyle = palette.railTieColor;
    ctx.lineWidth = Math.max(0.85, railW * 0.92);
    ctx.beginPath();
    for (let i = 0; i < ties.length; i += 1) {
      const t = ties[i];
      ctx.moveTo(
        t.point[0] - t.normal[0] * tieHalf,
        t.point[1] - t.normal[1] * tieHalf,
      );
      ctx.lineTo(
        t.point[0] + t.normal[0] * tieHalf,
        t.point[1] + t.normal[1] * tieHalf,
      );
    }
    ctx.stroke();

    const leftRail = offsetPolyline(smoothed, gauge * 0.46);
    const rightRail = offsetPolyline(smoothed, -gauge * 0.46);
    ctx.strokeStyle = palette.railColor;
    ctx.lineWidth = railW;
    ctx.beginPath();
    traceLine(ctx, leftRail);
    ctx.stroke();
    ctx.beginPath();
    traceLine(ctx, rightRail);
    ctx.stroke();
  }

  ctx.restore();
}

function drawBridgeCanvas(
  ctx: CanvasRenderingContext2D,
  bridge: NonNullable<StreetWaterFeature['bridges']>[number],
  palette: StreetLayoutPalette,
  scaleComp: number,
): void {
  const [x, y] = bridge.position;
  const bw = Math.max(8, bridge.width);
  const halfLen = Math.max(13, bw * 1.15);
  const halfW = bw * 0.58;

  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(bridge.angle);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  ctx.fillStyle = palette.bridgeShadow;
  ctx.fillRect(-halfLen + 2.5, -halfW + 3, halfLen * 2, halfW * 2);

  ctx.fillStyle = palette.bridgeDeck;
  ctx.fillRect(-halfLen, -halfW, halfLen * 2, halfW * 2);

  ctx.strokeStyle = palette.bridgeParapet;
  ctx.lineWidth = Math.max(1.4, 1.8 * scaleComp);
  ctx.beginPath();
  ctx.moveTo(-halfLen - 2.5, -halfW - 1.2);
  ctx.lineTo(-halfLen, -halfW);
  ctx.lineTo(halfLen, -halfW);
  ctx.lineTo(halfLen + 2.5, -halfW - 1.2);
  ctx.moveTo(-halfLen - 2.5, halfW + 1.2);
  ctx.lineTo(-halfLen, halfW);
  ctx.lineTo(halfLen, halfW);
  ctx.lineTo(halfLen + 2.5, halfW + 1.2);
  ctx.stroke();

  ctx.restore();
}

function drawGateCanvas(
  ctx: CanvasRenderingContext2D,
  gate: StreetWallGate,
  wallThickness: number,
  palette: StreetLayoutPalette,
  scaleComp: number,
): void {
  const [gx, gy] = gate.position;
  const span = Math.max(11, wallThickness * 1.3);
  const towerR = Math.max(4.4, wallThickness * 0.56);

  ctx.save();
  ctx.translate(gx, gy);
  ctx.rotate(gate.angle);
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  const accent =
    gate.kind === 'rail_gate'
      ? palette.railGateAccent
      : gate.kind === 'harbor_gate'
        ? palette.harborGateAccent
        : palette.gateStroke;

  for (const side of [-1, 1] as const) {
    const ty = side * span;
    ctx.fillStyle = palette.wallShadow;
    ctx.beginPath();
    ctx.arc(2.2, ty + 2.4, towerR, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = palette.towerFill;
    ctx.strokeStyle = palette.towerStroke;
    ctx.lineWidth = Math.max(1.1, 1.35 * scaleComp);
    ctx.beginPath();
    ctx.arc(0, ty, towerR, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }

  ctx.strokeStyle = accent;
  ctx.lineWidth = Math.max(1.8, 2.2 * scaleComp);
  ctx.beginPath();
  ctx.moveTo(-towerR * 0.55, -span + towerR * 0.5);
  ctx.quadraticCurveTo(towerR * 0.45, 0, -towerR * 0.55, span - towerR * 0.5);
  ctx.stroke();

  if (gate.kind === 'rail_gate') {
    ctx.strokeStyle = accent;
    ctx.lineWidth = Math.max(1.1, 1.3 * scaleComp);
    ctx.beginPath();
    ctx.moveTo(-towerR * 1.35, -2.4);
    ctx.lineTo(towerR * 1.35, -2.4);
    ctx.moveTo(-towerR * 1.35, 2.4);
    ctx.lineTo(towerR * 1.35, 2.4);
    ctx.stroke();
  } else if (gate.kind === 'harbor_gate') {
    ctx.strokeStyle = accent;
    ctx.lineWidth = Math.max(1.1, 1.3 * scaleComp);
    ctx.beginPath();
    ctx.moveTo(towerR * 0.2, -span * 0.45);
    ctx.lineTo(towerR * 0.9, 0);
    ctx.lineTo(towerR * 0.2, span * 0.45);
    ctx.stroke();
  }

  ctx.restore();
}

/**
 * Draws category-differentiated architectural roof ornamentation inside a landmark's
 * main footprint on Canvas 2D.
 */
function drawLandmarkRoofDetailCanvas(
  ctx: CanvasRenderingContext2D,
  lm: RenderedCityLandmark,
  colors: LandmarkVisualStyle,
  palette: StreetLayoutPalette,
  scaleComp: number,
): void {
  if (lm.footprint.length < 3) return;
  const [cx, cy] = computePolygonCentroid(lm.footprint);
  const [minX, minY, maxX, maxY] = computePolygonBounds(lm.footprint);
  const spanW = Math.max(12, maxX - minX);
  const spanH = Math.max(12, maxY - minY);
  const r = Math.min(spanW, spanH) * 0.36;
  const angle = findLongestEdgeAngle(lm.footprint);

  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(angle);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  const halfL = Math.max(spanW, spanH) * 0.34;
  const halfS = Math.min(spanW, spanH) * 0.28;

  switch (lm.category) {
    case 'palace': {
      // Golden royal double ridge spine + symmetrical colonnade wings + central gilded cupola
      ctx.strokeStyle = '#fbbf24';
      ctx.lineWidth = Math.max(1.4, 1.8 * scaleComp);
      ctx.beginPath();
      ctx.moveTo(-halfL, 0);
      ctx.lineTo(halfL, 0);
      ctx.moveTo(0, -halfS);
      ctx.lineTo(0, halfS);
      ctx.stroke();

      ctx.strokeStyle = 'rgba(254, 243, 199, 0.72)';
      ctx.lineWidth = Math.max(0.85, 1.0 * scaleComp);
      ctx.strokeRect(-halfL * 0.78, -halfS * 0.65, halfL * 1.56, halfS * 1.3);

      ctx.fillStyle = '#fde68a';
      ctx.strokeStyle = '#b45309';
      ctx.lineWidth = Math.max(1.0, 1.2 * scaleComp);
      ctx.beginPath();
      ctx.arc(0, 0, Math.max(5.5, r * 0.56), 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      break;
    }
    case 'alchemy_guild': {
      // Arcane teal-violet central dome + twin distillation alembic towers
      const domeR = Math.max(5.5, r * 0.58);
      ctx.fillStyle = colors.accent;
      ctx.globalAlpha = 0.34;
      ctx.beginPath();
      ctx.arc(0, 0, domeR * 1.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 1;

      ctx.strokeStyle = colors.accent;
      ctx.lineWidth = Math.max(1.2, 1.5 * scaleComp);
      ctx.beginPath();
      ctx.arc(0, 0, domeR, 0, Math.PI * 2);
      ctx.stroke();

      for (const side of [-1, 1] as const) {
        ctx.fillStyle = palette.isUnderworld ? '#31254a' : '#e2d9f3';
        ctx.strokeStyle = colors.accent;
        ctx.lineWidth = Math.max(0.95, 1.1 * scaleComp);
        ctx.beginPath();
        ctx.arc(side * halfL * 0.65, 0, Math.max(3.2, domeR * 0.44), 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      break;
    }
    case 'adventurer_guild': {
      // Heavy timber-and-stone cross-gabled great hall beams
      ctx.strokeStyle = 'rgba(254, 243, 199, 0.68)';
      ctx.lineWidth = Math.max(1.3, 1.5 * scaleComp);
      ctx.beginPath();
      ctx.moveTo(-halfL, 0);
      ctx.lineTo(halfL, 0);
      ctx.moveTo(-halfL * 0.45, -halfS);
      ctx.lineTo(-halfL * 0.45, halfS);
      ctx.moveTo(halfL * 0.45, -halfS);
      ctx.lineTo(halfL * 0.45, halfS);
      ctx.stroke();
      break;
    }
    case 'cathedral': {
      // Sacred cruciform nave & transept ridge + luminous central rose window
      ctx.strokeStyle = '#fef3c7';
      ctx.lineWidth = Math.max(1.6, 2.0 * scaleComp);
      ctx.beginPath();
      ctx.moveTo(-halfL, 0);
      ctx.lineTo(halfL, 0);
      ctx.moveTo(-halfL * 0.15, -halfS * 1.15);
      ctx.lineTo(-halfL * 0.15, halfS * 1.15);
      ctx.stroke();

      const roseR = Math.max(5.2, r * 0.54);
      ctx.fillStyle = 'rgba(253, 224, 71, 0.32)';
      ctx.strokeStyle = '#fde047';
      ctx.lineWidth = Math.max(1.0, 1.2 * scaleComp);
      ctx.beginPath();
      ctx.arc(-halfL * 0.15, 0, roseR, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      break;
    }
    case 'academy': {
      // Octagonal mage-tower cupola + concentric astrolabe rings
      const octR = Math.max(6, r * 0.68);
      ctx.beginPath();
      for (let k = 0; k < 8; k += 1) {
        const th = (k / 8) * Math.PI * 2 + Math.PI / 8;
        const ox = Math.cos(th) * octR;
        const oy = Math.sin(th) * octR;
        if (k === 0) ctx.moveTo(ox, oy);
        else ctx.lineTo(ox, oy);
      }
      ctx.closePath();
      ctx.fillStyle = 'rgba(147, 197, 253, 0.25)';
      ctx.fill();
      ctx.strokeStyle = colors.accent;
      ctx.lineWidth = Math.max(1.2, 1.45 * scaleComp);
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(0, 0, octR * 0.48, 0, Math.PI * 2);
      ctx.stroke();
      break;
    }
    case 'market': {
      // Striped colorful bazaar awning canopies
      const stripeColors = ['#dc2626', '#f59e0b', '#0d9488', '#e11d48'];
      const cols = 4;
      const bandW = (halfL * 1.5) / cols;
      for (let c = 0; c < cols; c += 1) {
        ctx.fillStyle = stripeColors[c % stripeColors.length];
        ctx.globalAlpha = 0.62;
        ctx.fillRect(-halfL * 0.75 + c * bandW, -halfS * 0.62, bandW * 0.82, halfS * 1.24);
      }
      ctx.globalAlpha = 1;
      break;
    }
    case 'smith': {
      // Dark forge hearth ridge + glowing ember furnace chimney
      ctx.strokeStyle = 'rgba(252, 165, 165, 0.45)';
      ctx.lineWidth = Math.max(1.1, 1.3 * scaleComp);
      ctx.beginPath();
      ctx.moveTo(-halfL * 0.85, 0);
      ctx.lineTo(halfL * 0.85, 0);
      ctx.stroke();

      ctx.fillStyle = '#f97316';
      ctx.strokeStyle = '#fef08a';
      ctx.lineWidth = Math.max(0.9, 1.1 * scaleComp);
      ctx.beginPath();
      ctx.arc(halfL * 0.4, -halfS * 0.25, Math.max(3.4, r * 0.34), 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      break;
    }
    case 'black_market': {
      // Clandestine inner violet sanctum outline
      ctx.strokeStyle = colors.accent;
      ctx.lineWidth = Math.max(1.1, 1.3 * scaleComp);
      ctx.setLineDash([3.5 * scaleComp, 3 * scaleComp]);
      ctx.strokeRect(-halfL * 0.7, -halfS * 0.62, halfL * 1.4, halfS * 1.24);
      ctx.setLineDash([]);
      break;
    }
    case 'guardhouse': {
      // Fortified square keep with 4 corner crenellation turrets
      const kx = halfL * 0.65;
      const ky = halfS * 0.65;
      ctx.fillStyle = palette.towerFill;
      ctx.strokeStyle = palette.towerStroke;
      ctx.lineWidth = Math.max(0.9, 1.05 * scaleComp);
      for (const sx of [-1, 1] as const) {
        for (const sy of [-1, 1] as const) {
          ctx.beginPath();
          ctx.arc(sx * kx, sy * ky, Math.max(2.6, r * 0.26), 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
      }
      break;
    }
    case 'station': {
      // Parallel steel arch shed ribs
      ctx.strokeStyle = 'rgba(224, 242, 254, 0.65)';
      ctx.lineWidth = Math.max(1.0, 1.2 * scaleComp);
      ctx.beginPath();
      for (let t = -0.65; t <= 0.66; t += 0.325) {
        ctx.moveTo(halfL * t, -halfS * 0.85);
        ctx.lineTo(halfL * t, halfS * 0.85);
      }
      ctx.stroke();
      break;
    }
    case 'hospital': {
      // Clean sanctuary cross on ivory roof
      const arm = Math.max(4.5, r * 0.52);
      ctx.strokeStyle = colors.accent;
      ctx.lineWidth = Math.max(2.2, 2.6 * scaleComp);
      ctx.beginPath();
      ctx.moveTo(-arm, 0);
      ctx.lineTo(arm, 0);
      ctx.moveTo(0, -arm);
      ctx.lineTo(0, arm);
      ctx.stroke();
      break;
    }
    case 'harbor': {
      // Timber warehouse gable ribs + quay ridge
      ctx.strokeStyle = 'rgba(255, 248, 232, 0.52)';
      ctx.lineWidth = Math.max(1.1, 1.3 * scaleComp);
      ctx.beginPath();
      ctx.moveTo(-halfL * 0.85, -halfS * 0.3);
      ctx.lineTo(halfL * 0.85, -halfS * 0.3);
      ctx.moveTo(-halfL * 0.85, halfS * 0.3);
      ctx.lineTo(halfL * 0.85, halfS * 0.3);
      ctx.stroke();
      break;
    }
    default: {
      // inn, tavern, library, custom: crisp pitched roof ridge + side dormer highlights
      ctx.strokeStyle = 'rgba(255, 250, 238, 0.6)';
      ctx.lineWidth = Math.max(1.15, 1.4 * scaleComp);
      ctx.beginPath();
      ctx.moveTo(-halfL * 0.82, 0);
      ctx.lineTo(halfL * 0.82, 0);
      ctx.stroke();

      if (lm.category === 'inn' || lm.category === 'tavern') {
        ctx.fillStyle = '#fde047';
        ctx.beginPath();
        ctx.arc(halfL * 0.45, -halfS * 0.35, Math.max(2.2, r * 0.2), 0, Math.PI * 2);
        ctx.fill();
      } else if (lm.category === 'library') {
        ctx.strokeStyle = 'rgba(209, 250, 229, 0.52)';
        ctx.lineWidth = Math.max(0.85, 1.0 * scaleComp);
        ctx.strokeRect(-halfL * 0.55, -halfS * 0.48, halfL * 1.1, halfS * 0.96);
      }
      break;
    }
  }

  ctx.restore();
}

/**
 * Draws a crisp pure-vector category micro-icon centered at (0, 0) inside radius `r`
 * on Canvas 2D (zero emoji dependencies, 100% consistent across all platforms).
 */
function drawLandmarkCategoryGlyphCanvas(
  ctx: CanvasRenderingContext2D,
  category: CityLandmarkCategory,
  r: number,
  inkColor: string,
): void {
  const s = r * 0.56;
  ctx.save();
  ctx.strokeStyle = inkColor;
  ctx.fillStyle = inkColor;
  ctx.lineWidth = Math.max(1.1, r * 0.16);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  switch (category) {
    case 'palace': {
      // 3-point Royal Crown
      ctx.beginPath();
      ctx.moveTo(-s, s * 0.65);
      ctx.lineTo(-s * 0.88, -s * 0.35);
      ctx.lineTo(-s * 0.32, s * 0.15);
      ctx.lineTo(0, -s * 0.72);
      ctx.lineTo(s * 0.32, s * 0.15);
      ctx.lineTo(s * 0.88, -s * 0.35);
      ctx.lineTo(s, s * 0.65);
      ctx.closePath();
      ctx.fill();
      break;
    }
    case 'alchemy_guild': {
      // Conical Erlenmeyer flask + neck
      ctx.beginPath();
      ctx.moveTo(-s * 0.3, -s * 0.85);
      ctx.lineTo(s * 0.3, -s * 0.85);
      ctx.moveTo(-s * 0.22, -s * 0.85);
      ctx.lineTo(-s * 0.22, -s * 0.25);
      ctx.lineTo(-s * 0.82, s * 0.78);
      ctx.lineTo(s * 0.82, s * 0.78);
      ctx.lineTo(s * 0.22, -s * 0.25);
      ctx.lineTo(s * 0.22, -s * 0.85);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(-s * 0.45, s * 0.35);
      ctx.lineTo(s * 0.45, s * 0.35);
      ctx.stroke();
      break;
    }
    case 'adventurer_guild': {
      // Heater shield + vertical sword ridge
      ctx.beginPath();
      ctx.moveTo(-s * 0.72, -s * 0.72);
      ctx.lineTo(s * 0.72, -s * 0.72);
      ctx.lineTo(s * 0.72, s * 0.05);
      ctx.quadraticCurveTo(0, s * 0.95, -s * 0.72, s * 0.05);
      ctx.closePath();
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, -s * 0.48);
      ctx.lineTo(0, s * 0.48);
      ctx.moveTo(-s * 0.32, -s * 0.12);
      ctx.lineTo(s * 0.32, -s * 0.12);
      ctx.stroke();
      break;
    }
    case 'cathedral': {
      // 4-point Radiant Starburst
      ctx.beginPath();
      ctx.moveTo(0, -s * 0.95);
      ctx.lineTo(s * 0.26, -s * 0.26);
      ctx.lineTo(s * 0.95, 0);
      ctx.lineTo(s * 0.26, s * 0.26);
      ctx.lineTo(0, s * 0.95);
      ctx.lineTo(-s * 0.26, s * 0.26);
      ctx.lineTo(-s * 0.95, 0);
      ctx.lineTo(-s * 0.26, -s * 0.26);
      ctx.closePath();
      ctx.fill();
      break;
    }
    case 'academy': {
      // Crescent moon + arcane spark
      ctx.beginPath();
      ctx.arc(0, 0, s * 0.78, 0.35 * Math.PI, 1.65 * Math.PI, false);
      ctx.quadraticCurveTo(-s * 0.15, 0, Math.cos(0.35 * Math.PI) * s * 0.78, Math.sin(0.35 * Math.PI) * s * 0.78);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(s * 0.46, -s * 0.28, s * 0.18, 0, Math.PI * 2);
      ctx.fill();
      break;
    }
    case 'inn': {
      // Warm lantern / cozy house roof
      ctx.beginPath();
      ctx.moveTo(-s * 0.85, -s * 0.05);
      ctx.lineTo(0, -s * 0.82);
      ctx.lineTo(s * 0.85, -s * 0.05);
      ctx.moveTo(-s * 0.56, -s * 0.05);
      ctx.lineTo(-s * 0.56, s * 0.75);
      ctx.lineTo(s * 0.56, s * 0.75);
      ctx.lineTo(s * 0.56, -s * 0.05);
      ctx.stroke();
      break;
    }
    case 'tavern': {
      // Beer tankard mug with handle
      ctx.strokeRect(-s * 0.62, -s * 0.55, s * 0.92, s * 1.25);
      ctx.beginPath();
      ctx.moveTo(s * 0.3, -s * 0.3);
      ctx.quadraticCurveTo(s * 0.95, -s * 0.25, s * 0.9, s * 0.15);
      ctx.quadraticCurveTo(s * 0.85, s * 0.45, s * 0.3, s * 0.42);
      ctx.stroke();
      break;
    }
    case 'market': {
      // Merchant awning + scales bar
      ctx.beginPath();
      ctx.moveTo(-s * 0.85, -s * 0.35);
      ctx.lineTo(s * 0.85, -s * 0.35);
      ctx.moveTo(0, -s * 0.75);
      ctx.lineTo(0, s * 0.75);
      ctx.moveTo(-s * 0.5, s * 0.75);
      ctx.lineTo(s * 0.5, s * 0.75);
      ctx.moveTo(-s * 0.68, -s * 0.35);
      ctx.lineTo(-s * 0.85, s * 0.2);
      ctx.lineTo(-s * 0.42, s * 0.2);
      ctx.closePath();
      ctx.moveTo(s * 0.68, -s * 0.35);
      ctx.lineTo(s * 0.42, s * 0.2);
      ctx.lineTo(s * 0.85, s * 0.2);
      ctx.closePath();
      ctx.stroke();
      break;
    }
    case 'smith': {
      // Anvil silhouette
      ctx.beginPath();
      ctx.moveTo(-s * 0.95, -s * 0.28);
      ctx.lineTo(s * 0.75, -s * 0.28);
      ctx.lineTo(s * 0.75, s * 0.12);
      ctx.lineTo(s * 0.35, s * 0.25);
      ctx.lineTo(s * 0.58, s * 0.72);
      ctx.lineTo(-s * 0.58, s * 0.72);
      ctx.lineTo(-s * 0.35, s * 0.25);
      ctx.lineTo(-s * 0.58, s * 0.05);
      ctx.closePath();
      ctx.fill();
      break;
    }
    case 'library': {
      // Open book
      ctx.beginPath();
      ctx.moveTo(0, -s * 0.55);
      ctx.quadraticCurveTo(-s * 0.45, -s * 0.72, -s * 0.88, -s * 0.48);
      ctx.lineTo(-s * 0.88, s * 0.62);
      ctx.quadraticCurveTo(-s * 0.45, s * 0.42, 0, s * 0.62);
      ctx.quadraticCurveTo(s * 0.45, s * 0.42, s * 0.88, s * 0.62);
      ctx.lineTo(s * 0.88, -s * 0.48);
      ctx.quadraticCurveTo(s * 0.45, -s * 0.72, 0, -s * 0.55);
      ctx.moveTo(0, -s * 0.55);
      ctx.lineTo(0, s * 0.62);
      ctx.stroke();
      break;
    }
    case 'harbor': {
      // Maritime anchor
      ctx.beginPath();
      ctx.arc(0, -s * 0.58, s * 0.22, 0, Math.PI * 2);
      ctx.moveTo(0, -s * 0.36);
      ctx.lineTo(0, s * 0.78);
      ctx.moveTo(-s * 0.45, -s * 0.1);
      ctx.lineTo(s * 0.45, -s * 0.1);
      ctx.moveTo(-s * 0.75, s * 0.32);
      ctx.quadraticCurveTo(0, s * 0.98, s * 0.75, s * 0.32);
      ctx.stroke();
      break;
    }
    case 'black_market': {
      // Clandestine eye / diamond mask
      ctx.beginPath();
      ctx.moveTo(-s * 0.88, 0);
      ctx.quadraticCurveTo(0, -s * 0.72, s * 0.88, 0);
      ctx.quadraticCurveTo(0, s * 0.72, -s * 0.88, 0);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(0, 0, s * 0.28, 0, Math.PI * 2);
      ctx.fill();
      break;
    }
    case 'guardhouse': {
      // Battlement fortress tower
      ctx.beginPath();
      ctx.moveTo(-s * 0.68, s * 0.75);
      ctx.lineTo(-s * 0.68, -s * 0.68);
      ctx.lineTo(-s * 0.32, -s * 0.68);
      ctx.lineTo(-s * 0.32, -s * 0.32);
      ctx.lineTo(s * 0.32, -s * 0.32);
      ctx.lineTo(s * 0.32, -s * 0.68);
      ctx.lineTo(s * 0.68, -s * 0.68);
      ctx.lineTo(s * 0.68, s * 0.75);
      ctx.closePath();
      ctx.stroke();
      break;
    }
    case 'hospital': {
      // Sanctuary plus cross
      ctx.lineWidth = Math.max(1.8, r * 0.26);
      ctx.beginPath();
      ctx.moveTo(-s * 0.72, 0);
      ctx.lineTo(s * 0.72, 0);
      ctx.moveTo(0, -s * 0.72);
      ctx.lineTo(0, s * 0.72);
      ctx.stroke();
      break;
    }
    case 'station': {
      // Rail wheel + tracks
      ctx.beginPath();
      ctx.arc(0, -s * 0.1, s * 0.56, 0, Math.PI * 2);
      ctx.moveTo(-s * 0.82, s * 0.66);
      ctx.lineTo(s * 0.82, s * 0.66);
      ctx.moveTo(-s * 0.45, -s * 0.1);
      ctx.lineTo(s * 0.45, -s * 0.1);
      ctx.stroke();
      break;
    }
    default: {
      // Custom landmark diamond star
      ctx.beginPath();
      ctx.moveTo(0, -s * 0.85);
      ctx.lineTo(s * 0.72, 0);
      ctx.lineTo(0, s * 0.85);
      ctx.lineTo(-s * 0.72, 0);
      ctx.closePath();
      ctx.fill();
      break;
    }
  }

  ctx.restore();
}

/**
 * Draws a vertical connectivity facility (`stairway` / `elevator` / `ramp` / `portal`)
 * with architectural symbol and compact directional caption pill on Canvas 2D.
 */
function drawVerticalLinkCanvas(
  ctx: CanvasRenderingContext2D,
  link: StreetVerticalLink,
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
  scaleComp: number,
  placedBoxes: BBox[],
): void {
  const [x, y] = link.position;
  const r = 9.2 * scaleComp;
  const accent = resolveVerticalLinkColor(link.kind, palette, theme);

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // Soft drop shadow
  ctx.fillStyle = palette.buildingShadow;
  ctx.beginPath();
  ctx.arc(x + 1.8, y + 2.2, r + 1.5, 0, Math.PI * 2);
  ctx.fill();

  // Architectural icon base frame
  if (link.kind === 'elevator') {
    // Rotated diamond mechanical lift shaft
    ctx.beginPath();
    ctx.moveTo(x, y - r * 1.15);
    ctx.lineTo(x + r * 1.15, y);
    ctx.lineTo(x, y + r * 1.15);
    ctx.lineTo(x - r * 1.15, y);
    ctx.closePath();
    ctx.fillStyle = palette.verticalLinkBg;
    ctx.fill();
    ctx.strokeStyle = accent;
    ctx.lineWidth = Math.max(1.4, 1.75 * scaleComp);
    ctx.stroke();

    // Inner elevator shaft X-cage
    const cage = r * 0.46;
    ctx.strokeStyle = palette.verticalLinkStroke;
    ctx.lineWidth = Math.max(0.95, 1.1 * scaleComp);
    ctx.strokeRect(x - cage, y - cage, cage * 2, cage * 2);
    ctx.beginPath();
    ctx.moveTo(x - cage, y - cage);
    ctx.lineTo(x + cage, y + cage);
    ctx.moveTo(x + cage, y - cage);
    ctx.lineTo(x - cage, y + cage);
    ctx.stroke();
  } else if (link.kind === 'portal') {
    // Glowing arcane portal concentric circle
    ctx.fillStyle = accent;
    ctx.globalAlpha = 0.2;
    ctx.beginPath();
    ctx.arc(x, y, r * 1.38, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1;

    ctx.fillStyle = palette.verticalLinkBg;
    ctx.strokeStyle = accent;
    ctx.lineWidth = Math.max(1.5, 1.8 * scaleComp);
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    ctx.setLineDash([2.6 * scaleComp, 2.2 * scaleComp]);
    ctx.lineWidth = Math.max(0.9, 1.1 * scaleComp);
    ctx.beginPath();
    ctx.arc(x, y, r * 0.64, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);

    // 4-point inner star spark
    const sp = r * 0.42;
    ctx.fillStyle = accent;
    ctx.beginPath();
    ctx.moveTo(x, y - sp);
    ctx.lineTo(x + sp * 0.35, y - sp * 0.35);
    ctx.lineTo(x + sp, y);
    ctx.lineTo(x + sp * 0.35, y + sp * 0.35);
    ctx.lineTo(x, y + sp);
    ctx.lineTo(x - sp * 0.35, y + sp * 0.35);
    ctx.lineTo(x - sp, y);
    ctx.lineTo(x - sp * 0.35, y - sp * 0.35);
    ctx.closePath();
    ctx.fill();
  } else if (link.kind === 'ramp') {
    // Beveled stone carriage ramp frame
    ctx.fillStyle = palette.verticalLinkBg;
    ctx.strokeStyle = accent;
    ctx.lineWidth = Math.max(1.4, 1.75 * scaleComp);
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(x - r, y - r * 0.88, r * 2, r * 1.76, 3.5 * scaleComp);
    } else {
      ctx.rect(x - r, y - r * 0.88, r * 2, r * 1.76);
    }
    ctx.fill();
    ctx.stroke();

    // Sloped ramp wedge & incline chevrons
    ctx.strokeStyle = accent;
    ctx.lineWidth = Math.max(1.25, 1.45 * scaleComp);
    ctx.beginPath();
    ctx.moveTo(x - r * 0.58, y + r * 0.42);
    ctx.lineTo(x + r * 0.58, y - r * 0.38);
    ctx.lineTo(x + r * 0.58, y + r * 0.42);
    ctx.closePath();
    ctx.stroke();
  } else {
    // `'stairway'`: stone stairwell frame with horizontal step treads
    ctx.fillStyle = palette.verticalLinkBg;
    ctx.strokeStyle = accent;
    ctx.lineWidth = Math.max(1.4, 1.75 * scaleComp);
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(x - r * 0.95, y - r * 0.95, r * 1.9, r * 1.9, 3.5 * scaleComp);
    } else {
      ctx.rect(x - r * 0.95, y - r * 0.95, r * 1.9, r * 1.9);
    }
    ctx.fill();
    ctx.stroke();

    // 4 horizontal stone step treads
    ctx.strokeStyle = palette.verticalLinkStroke;
    ctx.lineWidth = Math.max(1.05, 1.25 * scaleComp);
    ctx.beginPath();
    for (let s = 0; s < 4; s += 1) {
      const sy = y - r * 0.52 + s * (r * 0.34);
      const half = r * (0.44 + s * 0.06);
      ctx.moveTo(x - half, sy);
      ctx.lineTo(x + half, sy);
    }
    ctx.stroke();
  }

  // Up / down directional arrow accent badge perched at top-right corner of icon
  const arrowY = link.direction === 'down' ? y + r * 0.55 : y - r * 0.58;
  const arrowX = x + r * 0.72;
  const ar = 3.2 * scaleComp;
  ctx.fillStyle = accent;
  ctx.beginPath();
  if (link.direction === 'down') {
    ctx.moveTo(arrowX - ar, arrowY - ar * 0.6);
    ctx.lineTo(arrowX + ar, arrowY - ar * 0.6);
    ctx.lineTo(arrowX, arrowY + ar * 0.9);
  } else {
    ctx.moveTo(arrowX - ar, arrowY + ar * 0.6);
    ctx.lineTo(arrowX + ar, arrowY + ar * 0.6);
    ctx.lineTo(arrowX, arrowY - ar * 0.9);
  }
  ctx.closePath();
  ctx.fill();

  // Compact directional tag pill (`▲ 往二层` / `▼ 往一层`)
  const caption = formatVerticalLinkCaption(link);
  const fs = Math.max(8.5, 9.2 * scaleComp);
  ctx.font = `600 ${fs}px ${theme.typography.sansFamily}`;
  const tw = Math.max(ctx.measureText(caption).width, estimateTextWidth(caption, fs));
  const pillW = tw + 10 * scaleComp;
  const pillH = fs + 5 * scaleComp;

  // Prefer below the stairwell icon, flip above if it overlaps existing labels
  let py = y + r + pillH * 0.5 + 3 * scaleComp;
  let pillBox: BBox = [x - pillW * 0.5, py - pillH * 0.5, x + pillW * 0.5, py + pillH * 0.5];
  if (placedBoxes.some((b) => boxesOverlap(pillBox, b))) {
    const altY = y - r - pillH * 0.5 - 3 * scaleComp;
    const altBox: BBox = [x - pillW * 0.5, altY - pillH * 0.5, x + pillW * 0.5, altY + pillH * 0.5];
    if (!placedBoxes.some((b) => boxesOverlap(altBox, b))) {
      py = altY;
      pillBox = altBox;
    }
  }

  ctx.fillStyle = palette.verticalLinkBg;
  ctx.globalAlpha = 0.92;
  ctx.strokeStyle = accent;
  ctx.lineWidth = Math.max(0.95, 1.15 * scaleComp);
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(x - pillW * 0.5, py - pillH * 0.5, pillW, pillH, pillH * 0.45);
  } else {
    ctx.rect(x - pillW * 0.5, py - pillH * 0.5, pillW, pillH);
  }
  ctx.fill();
  ctx.stroke();
  ctx.globalAlpha = 1;

  ctx.fillStyle = palette.verticalLinkText;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(caption, x, py + 0.4 * scaleComp);

  placedBoxes.push(
    [x - r - 2, y - r - 2, x + r + 2, y + r + 2],
    pillBox,
  );

  ctx.restore();
}

/**
 * Renders the full structured settlement / multi-tier citadel / underworld / village
 * street layout onto a Canvas 2D context.
 */
export function renderStreetLayoutToContext(
  ctx: CanvasRenderingContext2D,
  layout: StreetLayoutScene,
  theme: ThemeTokens,
  options: RenderStreetLayoutOptions,
): void {
  const palette = getStreetLayoutPalette(theme, layout);
  const scaleComp = options.scaleComp ?? 1;
  const w = Math.max(1, options.sceneWidth);
  const h = Math.max(1, options.sceneHeight);
  const bg = options.background ?? 'theme';
  const isUnderworld = palette.isUnderworld;
  const isUpperTier = isUpperTieredCitadel(layout);

  // 0. Substrate: Tiered Citadel aerial mist + 3D cliff plinth, Underworld cavern, or standard urban ground
  if (bg !== 'transparent') {
    const rx0 = options.clipBounds ? Math.min(0, options.clipBounds[0]) : 0;
    const ry0 = options.clipBounds ? Math.min(0, options.clipBounds[1]) : 0;
    const rw = options.clipBounds ? Math.max(w, options.clipBounds[2]) - rx0 : w;
    const rh = options.clipBounds ? Math.max(h, options.clipBounds[3]) - ry0 : h;

    ctx.save();
    if (isUpperTier && layout.tierMeta?.terraceOuterRing) {
      const tm = layout.tierMeta;
      const terraceRing = normalizeClosedRing(tm.terraceOuterRing!);

      // 0a. Soft lower-contrast aerial / cloud-mist outer backdrop
      ctx.fillStyle = bg === 'theme' ? palette.terraceOuterBackdrop : bg;
      ctx.fillRect(rx0, ry0, rw, rh);

      if (bg === 'theme') {
        ctx.save();
        ctx.translate(w * 0.5, h * 0.5);
        ctx.scale(Math.max(1, w * 0.62), Math.max(1, h * 0.62));
        const mistGrad = ctx.createRadialGradient(0, 0, 0.22, 0, 0, 1.0);
        mistGrad.addColorStop(
          0,
          theme.isDark ? 'rgba(56, 189, 248, 0.06)' : 'rgba(255, 255, 255, 0.24)',
        );
        mistGrad.addColorStop(
          1,
          theme.isDark ? 'rgba(2, 6, 23, 0.38)' : 'rgba(100, 116, 139, 0.14)',
        );
        ctx.fillStyle = mistGrad;
        ctx.fillRect(-1.1, -1.1, 2.2, 2.2);
        ctx.restore();
      }

      // 0b. Faint lower-tier city silhouette (`lowerTierShadowRing`) receding below
      if (tm.lowerTierShadowRing && tm.lowerTierShadowRing.length >= 3) {
        const lowerRing = normalizeClosedRing(tm.lowerTierShadowRing);
        if (lowerRing.length >= 3) {
          ctx.save();
          ctx.beginPath();
          tracePoly(ctx, lowerRing);
          ctx.fillStyle = palette.terraceLowerShadowFill;
          ctx.fill();
          ctx.strokeStyle = palette.terraceLowerShadowStroke;
          ctx.lineWidth = Math.max(1.4, 2.0 * scaleComp);
          ctx.setLineDash([8 * scaleComp, 6 * scaleComp]);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.restore();
        }
      }

      // 0c. Multi-layered SE monumental cliff drop shadow beneath `terraceOuterRing`
      if (terraceRing.length >= 3) {
        const cliffWidth = clampVal(11 + Math.max(0, tm.zIndex) * 2.5, 11, 18);
        const cliffToeRing = expandRingOutward(terraceRing, cliffWidth);
        const shadowSteps: Array<[number, number, number]> = [
          [16, 19, 0.16],
          [10, 12, 0.24],
          [5, 6, 0.34],
        ];
        ctx.save();
        for (let s = 0; s < shadowSteps.length; s += 1) {
          const [ox, oy, alpha] = shadowSteps[s];
          ctx.globalAlpha = alpha;
          ctx.fillStyle = palette.terraceCliffShadow;
          ctx.beginPath();
          tracePolyOffset(ctx, cliffToeRing, ox, oy);
          ctx.fill();
        }
        ctx.globalAlpha = 1;

        // 0d. Sloped stone plinth / masonry escarpment ring (`cliffToeRing`)
        ctx.beginPath();
        tracePoly(ctx, cliffToeRing);
        ctx.fillStyle = palette.terraceSlopeFill;
        ctx.fill();
        ctx.strokeStyle = palette.terraceRimShadow;
        ctx.lineWidth = Math.max(1.1, 1.45 * scaleComp);
        ctx.globalAlpha = 0.65;
        ctx.stroke();
        ctx.globalAlpha = 1;

        // Radiating stone escarpment / cliff buttress hachures
        const hachures = computeTerraceCliffHachures(terraceRing, cliffToeRing, 14);
        if (hachures.length > 0) {
          ctx.lineCap = 'round';
          for (const shadedPass of [false, true]) {
            ctx.strokeStyle = palette.terraceSlopeHachure;
            ctx.globalAlpha = shadedPass ? 0.85 : 0.45;
            ctx.lineWidth = Math.max(0.8, (shadedPass ? 1.35 : 0.95) * scaleComp);
            ctx.beginPath();
            for (let hi = 0; hi < hachures.length; hi += 1) {
              if (hachures[hi].shaded !== shadedPass) continue;
              ctx.moveTo(hachures[hi].p0[0], hachures[hi].p0[1]);
              ctx.lineTo(hachures[hi].p1[0], hachures[hi].p1[1]);
            }
            ctx.stroke();
          }
          ctx.globalAlpha = 1;
        }

        // 0e. Elevated sunlit terrace surface inside `terraceOuterRing`
        ctx.save();
        ctx.beginPath();
        tracePoly(ctx, terraceRing);
        ctx.fillStyle = palette.ground;
        ctx.fill();
        ctx.clip();

        if (options.paperTile && theme.land.paperTextureOpacity > 0) {
          const pattern = ctx.createPattern(options.paperTile, 'repeat');
          if (pattern) {
            ctx.globalAlpha = Math.min(0.18, theme.land.paperTextureOpacity);
            ctx.fillStyle = pattern;
            ctx.fillRect(0, 0, w, h);
            ctx.globalAlpha = 1;
          }
        }
        ctx.restore();

        // Crisp retaining parapet stone rim along `terraceOuterRing`
        ctx.beginPath();
        tracePoly(ctx, terraceRing);
        ctx.strokeStyle = palette.terraceRimShadow;
        ctx.lineWidth = Math.max(2.4, 3.0 * scaleComp);
        ctx.lineJoin = 'round';
        ctx.stroke();

        ctx.beginPath();
        tracePoly(ctx, terraceRing);
        ctx.strokeStyle = palette.terraceRimHighlight;
        ctx.lineWidth = Math.max(1.0, 1.3 * scaleComp);
        ctx.globalAlpha = 0.72;
        ctx.stroke();
        ctx.globalAlpha = 1;
        ctx.restore();
      }
    } else if (isUnderworld) {
      // Subterranean deep stone cavern substrate + rock strata framing + warm radial core
      ctx.fillStyle = bg === 'theme' ? palette.outerMeadow : bg;
      ctx.fillRect(rx0, ry0, rw, rh);

      if (bg === 'theme') {
        ctx.fillStyle = palette.ground;
        ctx.fillRect(0, 0, w, h);

        // If the underworld floor carries a carved cavern boundary ring, recess the surrounding bedrock
        if (
          layout.tierMeta?.terraceOuterRing &&
          layout.tierMeta.terraceOuterRing.length >= 3
        ) {
          const cavernRing = normalizeClosedRing(layout.tierMeta.terraceOuterRing);
          if (cavernRing.length >= 3) {
            ctx.fillStyle = palette.outerMeadow;
            ctx.fillRect(rx0, ry0, rw, rh);
            ctx.beginPath();
            tracePoly(ctx, cavernRing);
            ctx.fillStyle = palette.ground;
            ctx.fill();
            ctx.strokeStyle = palette.terraceRimHighlight;
            ctx.globalAlpha = 0.35;
            ctx.lineWidth = Math.max(1.8, 2.4 * scaleComp);
            ctx.stroke();
            ctx.globalAlpha = 1;
          }
        }

        // Cavern rock-wall vignette around perimeter
        ctx.save();
        ctx.translate(w * 0.5, h * 0.5);
        ctx.scale(Math.max(1, w * 0.56), Math.max(1, h * 0.56));
        const caveGrad = ctx.createRadialGradient(0, 0, 0.25, 0, 0, 1.0);
        caveGrad.addColorStop(0, 'rgba(251, 176, 64, 0.05)');
        caveGrad.addColorStop(0.7, 'rgba(10, 8, 18, 0.14)');
        caveGrad.addColorStop(1, 'rgba(4, 3, 10, 0.62)');
        ctx.fillStyle = caveGrad;
        ctx.fillRect(-1.1, -1.1, 2.2, 2.2);
        ctx.restore();
      }
    } else {
      ctx.fillStyle = bg === 'theme' ? palette.ground : bg;
      ctx.fillRect(rx0, ry0, rw, rh);

      if (bg === 'theme') {
        ctx.save();
        ctx.translate(w * 0.5, h * 0.5);
        ctx.scale(Math.max(1, w * 0.58), Math.max(1, h * 0.58));
        const grad = ctx.createRadialGradient(0, 0, 0.12, 0, 0, 1.0);
        grad.addColorStop(0, 'rgba(255, 255, 255, 0)');
        grad.addColorStop(1, theme.isDark ? 'rgba(2, 6, 23, 0.22)' : 'rgba(92, 74, 48, 0.08)');
        ctx.fillStyle = grad;
        ctx.fillRect(-1.1, -1.1, 2.2, 2.2);
        ctx.restore();
      }

      if (options.paperTile && theme.land.paperTextureOpacity > 0) {
        const pattern = ctx.createPattern(options.paperTile, 'repeat');
        if (pattern) {
          ctx.globalAlpha = Math.min(0.18, theme.land.paperTextureOpacity);
          ctx.fillStyle = pattern;
          ctx.fillRect(0, 0, w, h);
          ctx.globalAlpha = 1;
        }
      }

      // Subtle architectural deck edge frame on upper `'stacked_decks'` layers
      if (
        layout.tierMeta?.stackMode === 'stacked_decks' &&
        layout.tierMeta.zIndex > 0 &&
        layout.tierMeta.terraceOuterRing &&
        layout.tierMeta.terraceOuterRing.length >= 3
      ) {
        const deckRing = normalizeClosedRing(layout.tierMeta.terraceOuterRing);
        if (deckRing.length >= 3) {
          ctx.save();
          ctx.beginPath();
          tracePolyOffset(ctx, deckRing, 5, 6);
          ctx.strokeStyle = palette.terraceCliffShadow;
          ctx.lineWidth = 5 * scaleComp;
          ctx.stroke();

          ctx.beginPath();
          tracePoly(ctx, deckRing);
          ctx.strokeStyle = palette.terraceRimShadow;
          ctx.lineWidth = 2.4 * scaleComp;
          ctx.stroke();
          ctx.restore();
        }
      }
    }
    ctx.restore();
  }

  if (options.showGrid) {
    const step = Math.max(60, Math.round(w / 16));
    ctx.save();
    ctx.strokeStyle = isUnderworld ? 'rgba(251, 191, 36, 0.12)' : theme.ocean.gridLine;
    ctx.globalAlpha = 0.65;
    ctx.lineWidth = 0.75;
    ctx.beginPath();
    for (let x = step; x < w; x += step) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
    }
    for (let y = step; y < h; y += step) {
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
    }
    ctx.stroke();
    ctx.restore();
  }

  // 1. Agricultural farm parcels (`kind === 'farm'`) with directional plowed furrow lines
  const farmBlocks = layout.blocks.filter((b) => b.kind === 'farm');
  if (farmBlocks.length > 0) {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (let i = 0; i < farmBlocks.length; i += 1) {
      const blk = farmBlocks[i];
      if (blk.polygon.length < 3) continue;
      const fill =
        palette.farmFills[deterministicHash(blk.id) % palette.farmFills.length];

      ctx.beginPath();
      tracePoly(ctx, blk.polygon);
      ctx.fillStyle = fill;
      ctx.fill();

      const furrows = computeFarmFurrows(blk.polygon, 7.5);
      if (furrows.length > 0) {
        ctx.strokeStyle = palette.farmFurrow;
        ctx.lineWidth = Math.max(0.7, 0.9 * scaleComp);
        ctx.beginPath();
        for (let f = 0; f < furrows.length; f += 1) {
          const [p0, p1] = furrows[f];
          ctx.moveTo(p0[0], p0[1]);
          ctx.lineTo(p1[0], p1[1]);
        }
        ctx.stroke();
      }

      ctx.beginPath();
      tracePoly(ctx, blk.polygon);
      ctx.strokeStyle = palette.farmBorder;
      ctx.lineWidth = Math.max(0.8, 1.05 * scaleComp);
      ctx.stroke();
    }
    ctx.restore();
  }

  // 2. Water features (harbors, rivers, canals, ponds) + wooden piers
  if (layout.waterFeatures.length > 0) {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (let i = 0; i < layout.waterFeatures.length; i += 1) {
      const wf = layout.waterFeatures[i];
      if (wf.polygon.length >= 3) {
        ctx.beginPath();
        tracePoly(ctx, wf.polygon);
        ctx.strokeStyle = palette.waterShallow;
        ctx.lineWidth = Math.max(4, 6 * scaleComp);
        ctx.globalAlpha = 0.55;
        ctx.stroke();

        ctx.globalAlpha = 1;
        ctx.fillStyle = palette.waterFill;
        ctx.fill();

        ctx.strokeStyle = palette.waterStroke;
        ctx.lineWidth = Math.max(1.1, 1.45 * scaleComp);
        ctx.stroke();
      }

      if (wf.centerline && wf.centerline.length >= 2) {
        ctx.strokeStyle = palette.waterCurrent;
        ctx.lineWidth = Math.max(0.9, 1.2 * scaleComp);
        ctx.setLineDash([12 * scaleComp, 10 * scaleComp]);
        ctx.beginPath();
        traceLine(ctx, wf.centerline);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      if (wf.piers && wf.piers.length > 0) {
        for (let p = 0; p < wf.piers.length; p += 1) {
          const pier = wf.piers[p];
          if (pier.length < 3) continue;
          ctx.beginPath();
          tracePolyOffset(ctx, pier, 2, 2.5);
          ctx.fillStyle = palette.bridgeShadow;
          ctx.fill();

          ctx.beginPath();
          tracePoly(ctx, pier);
          ctx.fillStyle = palette.pierFill;
          ctx.fill();
          ctx.strokeStyle = palette.pierStroke;
          ctx.lineWidth = Math.max(0.85, 1.05 * scaleComp);
          ctx.stroke();

          const planks = computeFarmFurrows(pier, 5.5);
          if (planks.length > 0) {
            ctx.strokeStyle = palette.pierPlank;
            ctx.lineWidth = Math.max(0.6, 0.75 * scaleComp);
            ctx.beginPath();
            for (let k = 0; k < planks.length; k += 1) {
              ctx.moveTo(planks[k][0][0], planks[k][0][1]);
              ctx.lineTo(planks[k][1][0], planks[k][1][1]);
            }
            ctx.stroke();
          }
        }
      }
    }
    ctx.restore();
  }

  // 3. Functional urban district blocks (`blocks` excluding `'farm'`)
  const urbanBlocks = layout.blocks.filter((b) => b.kind !== 'farm');
  if (urbanBlocks.length > 0) {
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    for (let i = 0; i < urbanBlocks.length; i += 1) {
      const blk = urbanBlocks[i];
      if (blk.polygon.length < 3) continue;
      ctx.beginPath();
      tracePoly(ctx, blk.polygon);
      ctx.fillStyle = palette.blockFills[blk.kind] ?? palette.blockFills.residential;
      ctx.fill();
      ctx.strokeStyle = palette.blockStroke;
      ctx.lineWidth = Math.max(0.7, 0.9 * scaleComp);
      ctx.stroke();

      if (blk.kind === 'park') {
        const dots = computeParkTreeDots(blk.polygon, blk.id);
        for (let d = 0; d < dots.length; d += 1) {
          const [tx, ty] = dots[d];
          ctx.beginPath();
          ctx.arc(tx, ty, 4.2, 0, Math.PI * 2);
          ctx.fillStyle = palette.parkTreeFill;
          ctx.fill();
          ctx.strokeStyle = palette.parkTreeStroke;
          ctx.lineWidth = Math.max(0.65, 0.8 * scaleComp);
          ctx.stroke();
        }
      } else if (blk.kind === 'plaza') {
        const [px, py] = computePolygonCentroid(blk.polygon);
        ctx.beginPath();
        ctx.arc(px, py, 6.5, 0, Math.PI * 2);
        ctx.strokeStyle = palette.blockStroke;
        ctx.lineWidth = Math.max(0.8, 1.0 * scaleComp);
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  // 4. Regular architectural building footprints sorted by heightTier (1 -> 2 -> 3)
  const allBuildings: StreetBuildingFootprint[] = [];
  for (let i = 0; i < layout.blocks.length; i += 1) {
    const bList = layout.blocks[i].buildings;
    for (let j = 0; j < bList.length; j += 1) {
      if (bList[j].polygon.length >= 3) {
        allBuildings.push(bList[j]);
      }
    }
  }
  if (allBuildings.length > 0) {
    allBuildings.sort((a, b) => (a.heightTier ?? 1) - (b.heightTier ?? 1));
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    ctx.fillStyle = palette.buildingShadow;
    ctx.beginPath();
    for (let i = 0; i < allBuildings.length; i += 1) {
      const b = allBuildings[i];
      const [ox, oy] = resolveBuildingShadowOffset(b.heightTier);
      tracePolyOffset(ctx, b.polygon, ox, oy);
    }
    ctx.fill();

    for (let i = 0; i < allBuildings.length; i += 1) {
      const b = allBuildings[i];
      const tier = b.heightTier ?? 1;
      const roofFill = resolveBuildingRoofColor(b, palette, theme);

      ctx.beginPath();
      tracePoly(ctx, b.polygon);
      ctx.fillStyle = roofFill;
      ctx.fill();

      ctx.strokeStyle =
        (theme.id === 'dark-tactical' || isUnderworld) && tier === 3
          ? '#fbbf24'
          : palette.buildingStroke;
      ctx.lineWidth = Math.max(
        0.7,
        (tier === 3 ? 1.25 : tier === 2 ? 1.0 : 0.85) * scaleComp,
      );
      ctx.stroke();

      if (tier >= 2 || b.polygon.length === 4) {
        const ridge = computeBuildingRidgeSegment(b.polygon);
        if (ridge) {
          ctx.strokeStyle = palette.buildingRidge;
          ctx.lineWidth = Math.max(0.65, 0.85 * scaleComp);
          ctx.beginPath();
          ctx.moveTo(ridge[0][0], ridge[0][1]);
          ctx.lineTo(ridge[1][0], ridge[1][1]);
          ctx.stroke();
        }
      }
    }
    ctx.restore();
  }

  // 5. Streets hierarchy (dirt_path -> alley -> street -> arterial -> rail)
  if (layout.streets.length > 0) {
    const dirtPaths = layout.streets.filter((s) => s.kind === 'dirt_path' && s.points.length >= 2);
    const alleys = layout.streets.filter((s) => s.kind === 'alley' && s.points.length >= 2);
    const streets = layout.streets.filter((s) => s.kind === 'street' && s.points.length >= 2);
    const arterials = layout.streets.filter((s) => s.kind === 'arterial' && s.points.length >= 2);
    const rails = layout.streets.filter((s) => s.kind === 'rail' && s.points.length >= 2);

    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    if (dirtPaths.length > 0) {
      for (let i = 0; i < dirtPaths.length; i += 1) {
        const seg = dirtPaths[i];
        const smoothed = smoothRoutePolyline(seg.points, 3);
        const baseW = Math.max(3.5, seg.width);
        ctx.strokeStyle = palette.dirtBed;
        ctx.lineWidth = baseW;
        ctx.beginPath();
        traceLine(ctx, smoothed);
        ctx.stroke();

        ctx.strokeStyle = palette.dirtVerge;
        ctx.lineWidth = Math.max(0.9, 1.15 * scaleComp);
        ctx.setLineDash([4.5 * scaleComp, 4.5 * scaleComp]);
        const left = offsetPolyline(smoothed, baseW * 0.48);
        const right = offsetPolyline(smoothed, -baseW * 0.48);
        ctx.beginPath();
        traceLine(ctx, left);
        ctx.stroke();
        ctx.beginPath();
        traceLine(ctx, right);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }

    const drawCasedStreetTier = (
      segs: readonly StreetSegment[],
      casingColor: string,
      fillColor: string,
      casingDelta: number,
    ): void => {
      if (segs.length === 0) return;
      const smoothedList = segs.map((s) => ({
        pts: smoothRoutePolyline(s.points, 3),
        w: Math.max(2.2, s.width),
      }));

      // Subtle warm torchlight corridor halo on underworld arterial/primary corridors
      if (isUnderworld && casingDelta >= 2.2) {
        ctx.strokeStyle = palette.torchGlow;
        for (let i = 0; i < smoothedList.length; i += 1) {
          ctx.lineWidth = smoothedList[i].w + 10 * scaleComp;
          ctx.beginPath();
          traceLine(ctx, smoothedList[i].pts);
          ctx.stroke();
        }
      }

      ctx.strokeStyle = casingColor;
      for (let i = 0; i < smoothedList.length; i += 1) {
        ctx.lineWidth = smoothedList[i].w + casingDelta * scaleComp;
        ctx.beginPath();
        traceLine(ctx, smoothedList[i].pts);
        ctx.stroke();
      }
      ctx.strokeStyle = fillColor;
      for (let i = 0; i < smoothedList.length; i += 1) {
        ctx.lineWidth = smoothedList[i].w;
        ctx.beginPath();
        traceLine(ctx, smoothedList[i].pts);
        ctx.stroke();
      }
    };

    drawCasedStreetTier(alleys, palette.alleyCasing, palette.alleyFill, 1.6);
    drawCasedStreetTier(streets, palette.streetCasing, palette.streetFill, 2.2);
    drawCasedStreetTier(arterials, palette.arterialCasing, palette.arterialFill, 3.0);

    for (let i = 0; i < rails.length; i += 1) {
      drawStreetRailCanvas(ctx, rails[i], palette, theme, scaleComp);
    }

    ctx.restore();
  }

  // 6. Bridges spanning over water features
  for (let i = 0; i < layout.waterFeatures.length; i += 1) {
    const bridges = layout.waterFeatures[i].bridges;
    if (!bridges || bridges.length === 0) continue;
    for (let b = 0; b < bridges.length; b += 1) {
      drawBridgeCanvas(ctx, bridges[b], palette, scaleComp);
    }
  }

  // 7. 16-Category RPG Composite Landmarks Architecture (Courtyards -> Wings -> Main Halls)
  const landmarks = layout.landmarks ?? [];
  if (landmarks.length > 0) {
    const orderedLandmarks = [...landmarks].sort(
      (a, b) => landmarkSizeOrder(a.size) - landmarkSizeOrder(b.size) || a.id.localeCompare(b.id),
    );
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    for (let i = 0; i < orderedLandmarks.length; i += 1) {
      const lm = orderedLandmarks[i];
      const colors = resolveLandmarkColors(lm, palette, theme);
      const [shX, shY] = landmarkShadowOffset(lm.size);

      // Underworld warm brazier pool beneath each landmark
      if (isUnderworld) {
        const [lx, ly] = resolveLandmarkCenter(lm);
        const glowR = lm.size === 'monumental' ? 68 : lm.size === 'large' ? 52 : 38;
        const glow = ctx.createRadialGradient(lx, ly, 4, lx, ly, glowR);
        glow.addColorStop(0, palette.torchGlow);
        glow.addColorStop(1, 'rgba(0, 0, 0, 0)');
        ctx.fillStyle = glow;
        ctx.beginPath();
        ctx.arc(lx, ly, glowR, 0, Math.PI * 2);
        ctx.fill();
      }

      // 7a. Paved courtyard & compound enclosure wall
      if (lm.courtyard && lm.courtyard.length >= 3) {
        ctx.beginPath();
        tracePoly(ctx, lm.courtyard);
        ctx.fillStyle = colors.courtyard;
        ctx.fill();

        if (lm.category === 'black_market') {
          ctx.setLineDash([4 * scaleComp, 3 * scaleComp]);
        }
        ctx.strokeStyle =
          lm.size === 'monumental' || lm.category === 'palace' || lm.category === 'black_market'
            ? colors.accent
            : palette.landmarkCourtyardStroke;
        ctx.lineWidth = Math.max(1.1, (lm.size === 'monumental' ? 1.85 : 1.35) * scaleComp);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // 7b. Flanking wings & annex towers (`wings`)
      if (lm.wings && lm.wings.length > 0) {
        for (let wi = 0; wi < lm.wings.length; wi += 1) {
          const wing = lm.wings[wi];
          if (wing.length < 3) continue;
          ctx.beginPath();
          tracePolyOffset(ctx, wing, shX * 0.72, shY * 0.72);
          ctx.fillStyle = palette.buildingShadow;
          ctx.fill();

          ctx.beginPath();
          tracePoly(ctx, wing);
          ctx.fillStyle = colors.wingRoof;
          ctx.fill();
          ctx.strokeStyle = palette.buildingStroke;
          ctx.lineWidth = Math.max(0.95, 1.15 * scaleComp);
          ctx.stroke();

          const wingRidge = computeBuildingRidgeSegment(wing);
          if (wingRidge) {
            ctx.strokeStyle = palette.buildingRidge;
            ctx.lineWidth = Math.max(0.75, 0.9 * scaleComp);
            ctx.beginPath();
            ctx.moveTo(wingRidge[0][0], wingRidge[0][1]);
            ctx.lineTo(wingRidge[1][0], wingRidge[1][1]);
            ctx.stroke();
          }
        }
      }

      // 7c. Main Hall Footprint Volume + Rich SE Drop Shadow + Category Roof Ornamentation
      if (lm.footprint.length >= 3) {
        ctx.beginPath();
        tracePolyOffset(ctx, lm.footprint, shX, shY);
        ctx.fillStyle = palette.buildingShadow;
        ctx.fill();

        ctx.beginPath();
        tracePoly(ctx, lm.footprint);
        ctx.fillStyle = colors.roof;
        ctx.fill();

        // Crisp dark masonry outline + vibrant category accent trim for monumental/large halls
        ctx.strokeStyle =
          lm.size === 'monumental' || isUnderworld || theme.isDark
            ? colors.accent
            : palette.buildingStroke;
        ctx.lineWidth = Math.max(
          1.2,
          (lm.size === 'monumental' ? 2.1 : lm.size === 'large' ? 1.65 : 1.35) * scaleComp,
        );
        ctx.stroke();

        drawLandmarkRoofDetailCanvas(ctx, lm, colors, palette, scaleComp);
      }
    }

    ctx.restore();
  }

  // 8. Outer city wall ring + bastions + open gates (STRICTLY skipped for `'rural_village'`)
  if (
    layout.style !== 'rural_village' &&
    layout.wall &&
    layout.wall.outerRing.length >= 3
  ) {
    const wall = layout.wall;
    const thickness = Math.max(4.5, wall.thickness || 7);
    const segments = splitWallRingByGates(wall.outerRing, wall.gates, thickness);
    const bastions = selectWallBastionPoints(wall.outerRing, wall.gates, thickness);

    ctx.save();
    ctx.lineCap = 'butt';
    ctx.lineJoin = 'round';

    if (segments.length > 0) {
      ctx.strokeStyle = palette.wallShadow;
      ctx.lineWidth = thickness + 3.6;
      ctx.beginPath();
      for (let i = 0; i < segments.length; i += 1) {
        const seg = segments[i];
        ctx.moveTo(seg[0][0] + 2.8, seg[0][1] + 3.2);
        for (let k = 1; k < seg.length; k += 1) {
          ctx.lineTo(seg[k][0] + 2.8, seg[k][1] + 3.2);
        }
      }
      ctx.stroke();

      ctx.strokeStyle = palette.wallOuter;
      ctx.lineWidth = thickness + 2.6;
      ctx.beginPath();
      for (let i = 0; i < segments.length; i += 1) {
        traceLine(ctx, segments[i]);
      }
      ctx.stroke();

      ctx.strokeStyle = palette.wallCore;
      ctx.lineWidth = Math.max(2.2, thickness - 1.2);
      ctx.beginPath();
      for (let i = 0; i < segments.length; i += 1) {
        traceLine(ctx, segments[i]);
      }
      ctx.stroke();

      ctx.strokeStyle = palette.wallCrest;
      ctx.lineWidth = Math.max(1.0, thickness * 0.24);
      ctx.setLineDash([4.5 * scaleComp, 4.5 * scaleComp]);
      ctx.beginPath();
      for (let i = 0; i < segments.length; i += 1) {
        traceLine(ctx, segments[i]);
      }
      ctx.stroke();
      ctx.setLineDash([]);
    }

    const bastionR = Math.max(4.0, thickness * 0.62);
    for (let i = 0; i < bastions.length; i += 1) {
      const [bx, by] = bastions[i];
      ctx.fillStyle = palette.wallShadow;
      ctx.beginPath();
      ctx.arc(bx + 2.2, by + 2.4, bastionR, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = palette.towerFill;
      ctx.strokeStyle = palette.towerStroke;
      ctx.lineWidth = Math.max(1.1, 1.35 * scaleComp);
      ctx.beginPath();
      ctx.arc(bx, by, bastionR, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }

    for (let i = 0; i < wall.gates.length; i += 1) {
      drawGateCanvas(ctx, wall.gates[i], thickness, palette, scaleComp);
    }

    ctx.restore();
  }

  // 9. Landmark Micro-Badges + Collision-Avoided Haloed Landmark Names
  const landmarkLayout = layoutLandmarkLabels(
    landmarks,
    scaleComp,
    options.landmarkNameOverrides,
  );
  const placedObstacleBoxes: BBox[] = [...landmarkLayout.boxes];

  if (landmarks.length > 0) {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    // Draw medallion badges for every landmark
    for (let i = 0; i < landmarks.length; i += 1) {
      const lm = landmarks[i];
      const colors = resolveLandmarkColors(lm, palette, theme);
      const [bx, by] = resolveLandmarkCenter(lm);
      const r = landmarkBadgeRadius(lm.size, scaleComp);

      // Medallion drop shadow
      ctx.fillStyle = palette.buildingShadow;
      ctx.beginPath();
      ctx.arc(bx + 1.4, by + 1.8, r + 0.8, 0, Math.PI * 2);
      ctx.fill();

      // Medallion body & crisp halo ring
      ctx.fillStyle = colors.accent;
      ctx.strokeStyle = isUnderworld || theme.isDark ? '#f8fafc' : '#fffdf7';
      ctx.lineWidth = Math.max(1.4, 1.75 * scaleComp);
      ctx.beginPath();
      ctx.arc(bx, by, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      ctx.save();
      ctx.translate(bx, by);
      drawLandmarkCategoryGlyphCanvas(ctx, lm.category, r, '#ffffff');
      ctx.restore();
    }

    // Draw collision-free landmark titles with high-contrast halo
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const labelFontFamily =
      theme.id === 'parchment-fantasy'
        ? theme.typography.serifFamily
        : theme.typography.sansFamily;

    for (let i = 0; i < landmarkLayout.placed.length; i += 1) {
      const item = landmarkLayout.placed[i];
      ctx.font = `${item.fontWeight} ${item.fontSize}px ${labelFontFamily}`;
      ctx.strokeStyle = palette.landmarkLabelHalo;
      ctx.lineWidth = Math.max(2.8, 3.6 * scaleComp);
      ctx.strokeText(item.displayName, item.anchor[0], item.anchor[1]);
      ctx.fillStyle = palette.landmarkLabelFill;
      ctx.fillText(item.displayName, item.anchor[0], item.anchor[1]);
    }

    ctx.restore();
  }

  // 10. Vertical Connectivity Facilities (`stairway` / `elevator` / `ramp` / `portal`)
  const verticalLinks = layout.verticalLinks ?? [];
  if (verticalLinks.length > 0) {
    for (let i = 0; i < verticalLinks.length; i += 1) {
      drawVerticalLinkCanvas(
        ctx,
        verticalLinks[i],
        palette,
        theme,
        scaleComp,
        placedObstacleBoxes,
      );
    }
  }

  // 11. Upright Tangent-Aligned Curved Street Names (`street.name`, `isLandmarkStreet`)
  if (layout.streets.length > 0) {
    const streetLabels = computeStreetLabelPlacements(
      layout.streets,
      placedObstacleBoxes,
      landmarkLayout.centers,
      scaleComp,
    );
    if (streetLabels.length > 0) {
      ctx.save();
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      const streetFamily =
        theme.id === 'parchment-fantasy'
          ? theme.typography.serifFamily
          : theme.typography.sansFamily;

      for (let i = 0; i < streetLabels.length; i += 1) {
        const sl = streetLabels[i];
        ctx.save();
        ctx.translate(sl.position[0], sl.position[1]);
        ctx.rotate(sl.angleRad);
        ctx.font = `${sl.isLandmarkStreet ? 'italic 600' : 'italic 500'} ${sl.fontSize}px ${streetFamily}`;
        ctx.globalAlpha = sl.isLandmarkStreet ? 0.96 : 0.85;
        ctx.strokeStyle = palette.streetLabelHalo;
        ctx.lineWidth = Math.max(2.4, 3.1 * scaleComp);
        ctx.strokeText(sl.name, 0, 0);
        ctx.fillStyle = palette.streetLabelFill;
        ctx.fillText(sl.name, 0, 0);
        ctx.restore();
      }

      ctx.restore();
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Multi-Tier City Onion-Skin Wireframe / Ghost Perspective Renderer          */
/* -------------------------------------------------------------------------- */

export interface RenderStreetLayoutOnionSkinOptions {
  /** Translucent overlay opacity in `[0, 0.6]` (default `0.3`). */
  opacity?: number;
  scaleComp?: number;
  isDarkSubstrate?: boolean;
}

/**
 * Renders a lower/adjacent city floor (`StreetLayoutScene`) in crisp ghosted
 * blueprint wireframe style so users editing `2F` / `3F` / `B1` with Onion Skin
 * enabled immediately see exact alignment of lower city walls, arterial avenues,
 * landmarks, and vertical stairways/elevators.
 */
export function renderStreetLayoutOnionSkinToContext(
  ctx: CanvasRenderingContext2D,
  refLayout: StreetLayoutScene,
  theme: ThemeTokens,
  options: RenderStreetLayoutOnionSkinOptions = {},
): void {
  const opacity = clampVal(
    Number.isFinite(options.opacity) ? options.opacity! : 0.3,
    0,
    0.6,
  );
  if (opacity <= 0.005) return;

  const scaleComp = options.scaleComp ?? 1;
  const isDark = options.isDarkSubstrate ?? theme.isDark;
  const ghostWall = isDark ? '#93c5fd' : '#1e3a8a';
  const ghostStreet = isDark ? '#e2e8f0' : '#334155';
  const ghostLandmark = isDark ? '#fcd34d' : '#92400e';
  const ghostLink = isDark ? '#38bdf8' : '#0284c7';

  ctx.save();
  ctx.globalAlpha = opacity;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // 1. Lower-tier wall ring OR terrace outline
  const perimeterRing =
    refLayout.wall && refLayout.wall.outerRing.length >= 3
      ? refLayout.wall.outerRing
      : refLayout.tierMeta?.terraceOuterRing && refLayout.tierMeta.terraceOuterRing.length >= 3
        ? refLayout.tierMeta.terraceOuterRing
        : null;
  if (perimeterRing) {
    ctx.strokeStyle = ghostWall;
    ctx.lineWidth = Math.max(2.2, 3.0 * scaleComp);
    ctx.setLineDash([9 * scaleComp, 5 * scaleComp]);
    ctx.beginPath();
    tracePoly(ctx, perimeterRing);
    ctx.stroke();
    ctx.setLineDash([]);

    if (refLayout.wall?.gates) {
      for (let g = 0; g < refLayout.wall.gates.length; g += 1) {
        const gp = refLayout.wall.gates[g].position;
        ctx.beginPath();
        ctx.arc(gp[0], gp[1], 5.5 * scaleComp, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
  }

  // 2. Lower-tier water contours
  if (refLayout.waterFeatures.length > 0) {
    ctx.strokeStyle = ghostLink;
    ctx.lineWidth = Math.max(1.0, 1.3 * scaleComp);
    ctx.setLineDash([4 * scaleComp, 4 * scaleComp]);
    for (let i = 0; i < refLayout.waterFeatures.length; i += 1) {
      const poly = refLayout.waterFeatures[i].polygon;
      if (poly.length < 3) continue;
      ctx.beginPath();
      tracePoly(ctx, poly);
      ctx.stroke();
    }
    ctx.setLineDash([]);
  }

  // 3. Lower-tier arterial / primary / rail streets
  if (refLayout.streets.length > 0) {
    ctx.strokeStyle = ghostStreet;
    ctx.setLineDash([6 * scaleComp, 4 * scaleComp]);
    for (let i = 0; i < refLayout.streets.length; i += 1) {
      const seg = refLayout.streets[i];
      if (seg.points.length < 2) continue;
      if (seg.kind === 'alley') continue;
      const smoothed = smoothRoutePolyline(seg.points, 2);
      ctx.lineWidth = Math.max(
        1.1,
        (seg.kind === 'arterial' || seg.kind === 'rail' ? 2.4 : 1.5) * scaleComp,
      );
      ctx.beginPath();
      traceLine(ctx, smoothed);
      ctx.stroke();
    }
    ctx.setLineDash([]);
  }

  // 4. Lower-tier landmark footprints & courtyards (ghosted silhouettes + faint titles)
  const landmarks = refLayout.landmarks ?? [];
  if (landmarks.length > 0) {
    ctx.font = `600 ${Math.max(9, 10 * scaleComp)}px ${theme.typography.sansFamily}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let i = 0; i < landmarks.length; i += 1) {
      const lm = landmarks[i];
      if (lm.courtyard && lm.courtyard.length >= 3) {
        ctx.strokeStyle = ghostLandmark;
        ctx.lineWidth = Math.max(0.9, 1.1 * scaleComp);
        ctx.setLineDash([3 * scaleComp, 3 * scaleComp]);
        ctx.beginPath();
        tracePoly(ctx, lm.courtyard);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      if (lm.footprint.length >= 3) {
        ctx.strokeStyle = ghostLandmark;
        ctx.lineWidth = Math.max(1.4, 1.8 * scaleComp);
        ctx.beginPath();
        tracePoly(ctx, lm.footprint);
        ctx.stroke();
      }
      const [cx, cy] = resolveLandmarkCenter(lm);
      if (lm.name.trim()) {
        ctx.fillStyle = ghostLandmark;
        ctx.fillText(lm.name, cx, cy);
      }
    }
  }

  // 5. Lower-tier vertical links highlighted with crisp alignment reticles
  const verticalLinks = refLayout.verticalLinks ?? [];
  if (verticalLinks.length > 0) {
    ctx.strokeStyle = ghostLink;
    ctx.fillStyle = ghostLink;
    ctx.lineWidth = Math.max(1.6, 2.0 * scaleComp);
    for (let i = 0; i < verticalLinks.length; i += 1) {
      const [vx, vy] = verticalLinks[i].position;
      const r = 12 * scaleComp;
      ctx.setLineDash([3.5 * scaleComp, 2.5 * scaleComp]);
      ctx.beginPath();
      ctx.arc(vx, vy, r, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);

      // Precision alignment crosshairs
      ctx.beginPath();
      ctx.moveTo(vx - r * 1.35, vy);
      ctx.lineTo(vx - r * 0.45, vy);
      ctx.moveTo(vx + r * 0.45, vy);
      ctx.lineTo(vx + r * 1.35, vy);
      ctx.moveTo(vx, vy - r * 1.35);
      ctx.lineTo(vx, vy - r * 0.45);
      ctx.moveTo(vx, vy + r * 0.45);
      ctx.lineTo(vx, vy + r * 1.35);
      ctx.stroke();
    }
  }

  ctx.restore();
}

/* -------------------------------------------------------------------------- */
/* 100% Headless True-Vector SVG Builder (`<g id="layer-street-layout">`)     */
/* -------------------------------------------------------------------------- */

function polyPathSvg(ring: readonly Vec2[], fmt: (n: number) => string): string {
  if (ring.length < 3) return '';
  let d = `M${fmt(ring[0][0])},${fmt(ring[0][1])}`;
  for (let i = 1; i < ring.length; i += 1) {
    d += `L${fmt(ring[i][0])},${fmt(ring[i][1])}`;
  }
  return `${d}Z`;
}

function polyPathOffsetSvg(
  ring: readonly Vec2[],
  ox: number,
  oy: number,
  fmt: (n: number) => string,
): string {
  if (ring.length < 3) return '';
  let d = `M${fmt(ring[0][0] + ox)},${fmt(ring[0][1] + oy)}`;
  for (let i = 1; i < ring.length; i += 1) {
    d += `L${fmt(ring[i][0] + ox)},${fmt(ring[i][1] + oy)}`;
  }
  return `${d}Z`;
}

function polyPointsSvg(
  ring: readonly Vec2[],
  fmt: (n: number) => string,
  ox = 0,
  oy = 0,
): string {
  if (ring.length < 3) return '';
  return ring.map((p) => `${fmt(p[0] + ox)},${fmt(p[1] + oy)}`).join(' ');
}

function linePathSvg(pts: readonly Vec2[], fmt: (n: number) => string): string {
  if (pts.length < 2) return '';
  let d = `M${fmt(pts[0][0])},${fmt(pts[0][1])}`;
  for (let i = 1; i < pts.length; i += 1) {
    d += `L${fmt(pts[i][0])},${fmt(pts[i][1])}`;
  }
  return d;
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function sanitizeSvgId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_');
  return /^[a-zA-Z_]/.test(cleaned) ? cleaned : `id_${cleaned}`;
}

function buildLandmarkCategoryGlyphSvg(
  category: CityLandmarkCategory,
  r: number,
  fmt: (n: number) => string,
): string {
  const s = r * 0.56;
  const sw = fmt(Math.max(1.1, r * 0.16));

  switch (category) {
    case 'palace':
      return `<polygon points="${fmt(-s)},${fmt(s * 0.65)} ${fmt(-s * 0.88)},${fmt(-s * 0.35)} ${fmt(-s * 0.32)},${fmt(s * 0.15)} 0,${fmt(-s * 0.72)} ${fmt(s * 0.32)},${fmt(s * 0.15)} ${fmt(s * 0.88)},${fmt(-s * 0.35)} ${fmt(s)},${fmt(s * 0.65)}" fill="#ffffff"/>`;
    case 'alchemy_guild':
      return `<path d="M${fmt(-s * 0.3)},${fmt(-s * 0.85)}L${fmt(s * 0.3)},${fmt(-s * 0.85)}M${fmt(-s * 0.22)},${fmt(-s * 0.85)}L${fmt(-s * 0.22)},${fmt(-s * 0.25)}L${fmt(-s * 0.82)},${fmt(s * 0.78)}L${fmt(s * 0.82)},${fmt(s * 0.78)}L${fmt(s * 0.22)},${fmt(-s * 0.25)}L${fmt(s * 0.22)},${fmt(-s * 0.85)}M${fmt(-s * 0.45)},${fmt(s * 0.35)}L${fmt(s * 0.45)},${fmt(s * 0.35)}" fill="none" stroke="#ffffff" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"/>`;
    case 'adventurer_guild':
      return `<path d="M${fmt(-s * 0.72)},${fmt(-s * 0.72)}L${fmt(s * 0.72)},${fmt(-s * 0.72)}L${fmt(s * 0.72)},${fmt(s * 0.05)}Q0,${fmt(s * 0.95)} ${fmt(-s * 0.72)},${fmt(s * 0.05)}ZM0,${fmt(-s * 0.48)}L0,${fmt(s * 0.48)}M${fmt(-s * 0.32)},${fmt(-s * 0.12)}L${fmt(s * 0.32)},${fmt(-s * 0.12)}" fill="none" stroke="#ffffff" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"/>`;
    case 'cathedral':
      return `<polygon points="0,${fmt(-s * 0.95)} ${fmt(s * 0.26)},${fmt(-s * 0.26)} ${fmt(s * 0.95)},0 ${fmt(s * 0.26)},${fmt(s * 0.26)} 0,${fmt(s * 0.95)} ${fmt(-s * 0.26)},${fmt(s * 0.26)} ${fmt(-s * 0.95)},0 ${fmt(-s * 0.26)},${fmt(-s * 0.26)}" fill="#ffffff"/>`;
    case 'academy':
      return `<path d="M${fmt(s * 0.24)},${fmt(-s * 0.74)}A${fmt(s * 0.78)},${fmt(s * 0.78)} 0 1 0 ${fmt(s * 0.24)},${fmt(s * 0.74)}Q${fmt(-s * 0.25)},0 ${fmt(s * 0.24)},${fmt(-s * 0.74)}Z" fill="#ffffff"/><circle cx="${fmt(s * 0.46)}" cy="${fmt(-s * 0.28)}" r="${fmt(s * 0.18)}" fill="#ffffff"/>`;
    case 'inn':
      return `<path d="M${fmt(-s * 0.85)},${fmt(-s * 0.05)}L0,${fmt(-s * 0.82)}L${fmt(s * 0.85)},${fmt(-s * 0.05)}M${fmt(-s * 0.56)},${fmt(-s * 0.05)}L${fmt(-s * 0.56)},${fmt(s * 0.75)}L${fmt(s * 0.56)},${fmt(s * 0.75)}L${fmt(s * 0.56)},${fmt(-s * 0.05)}" fill="none" stroke="#ffffff" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"/>`;
    case 'tavern':
      return `<rect x="${fmt(-s * 0.62)}" y="${fmt(-s * 0.55)}" width="${fmt(s * 0.92)}" height="${fmt(s * 1.25)}" fill="none" stroke="#ffffff" stroke-width="${sw}"/><path d="M${fmt(s * 0.3)},${fmt(-s * 0.3)}Q${fmt(s * 0.95)},${fmt(-s * 0.25)} ${fmt(s * 0.9)},${fmt(s * 0.15)}Q${fmt(s * 0.85)},${fmt(s * 0.45)} ${fmt(s * 0.3)},${fmt(s * 0.42)}" fill="none" stroke="#ffffff" stroke-width="${sw}" stroke-linecap="round"/>`;
    case 'market':
      return `<path d="M${fmt(-s * 0.85)},${fmt(-s * 0.35)}L${fmt(s * 0.85)},${fmt(-s * 0.35)}M0,${fmt(-s * 0.75)}L0,${fmt(s * 0.75)}M${fmt(-s * 0.5)},${fmt(s * 0.75)}L${fmt(s * 0.5)},${fmt(s * 0.75)}" fill="none" stroke="#ffffff" stroke-width="${sw}" stroke-linecap="round"/>`;
    case 'smith':
      return `<polygon points="${fmt(-s * 0.95)},${fmt(-s * 0.28)} ${fmt(s * 0.75)},${fmt(-s * 0.28)} ${fmt(s * 0.75)},${fmt(s * 0.12)} ${fmt(s * 0.35)},${fmt(s * 0.25)} ${fmt(s * 0.58)},${fmt(s * 0.72)} ${fmt(-s * 0.58)},${fmt(s * 0.72)} ${fmt(-s * 0.35)},${fmt(s * 0.25)} ${fmt(-s * 0.58)},${fmt(s * 0.05)}" fill="#ffffff"/>`;
    case 'library':
      return `<path d="M0,${fmt(-s * 0.55)}Q${fmt(-s * 0.45)},${fmt(-s * 0.72)} ${fmt(-s * 0.88)},${fmt(-s * 0.48)}L${fmt(-s * 0.88)},${fmt(s * 0.62)}Q${fmt(-s * 0.45)},${fmt(s * 0.42)} 0,${fmt(s * 0.62)}Q${fmt(s * 0.45)},${fmt(s * 0.42)} ${fmt(s * 0.88)},${fmt(s * 0.62)}L${fmt(s * 0.88)},${fmt(-s * 0.48)}Q${fmt(s * 0.45)},${fmt(-s * 0.72)} 0,${fmt(-s * 0.55)}ZM0,${fmt(-s * 0.55)}L0,${fmt(s * 0.62)}" fill="none" stroke="#ffffff" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"/>`;
    case 'harbor':
      return `<circle cx="0" cy="${fmt(-s * 0.58)}" r="${fmt(s * 0.22)}" fill="none" stroke="#ffffff" stroke-width="${sw}"/><path d="M0,${fmt(-s * 0.36)}L0,${fmt(s * 0.78)}M${fmt(-s * 0.45)},${fmt(-s * 0.1)}L${fmt(s * 0.45)},${fmt(-s * 0.1)}M${fmt(-s * 0.75)},${fmt(s * 0.32)}Q0,${fmt(s * 0.98)} ${fmt(s * 0.75)},${fmt(s * 0.32)}" fill="none" stroke="#ffffff" stroke-width="${sw}" stroke-linecap="round"/>`;
    case 'black_market':
      return `<path d="M${fmt(-s * 0.88)},0Q0,${fmt(-s * 0.72)} ${fmt(s * 0.88)},0Q0,${fmt(s * 0.72)} ${fmt(-s * 0.88)},0Z" fill="none" stroke="#ffffff" stroke-width="${sw}"/><circle cx="0" cy="0" r="${fmt(s * 0.28)}" fill="#ffffff"/>`;
    case 'guardhouse':
      return `<path d="M${fmt(-s * 0.68)},${fmt(s * 0.75)}L${fmt(-s * 0.68)},${fmt(-s * 0.68)}L${fmt(-s * 0.32)},${fmt(-s * 0.68)}L${fmt(-s * 0.32)},${fmt(-s * 0.32)}L${fmt(s * 0.32)},${fmt(-s * 0.32)}L${fmt(s * 0.32)},${fmt(-s * 0.68)}L${fmt(s * 0.68)},${fmt(-s * 0.68)}L${fmt(s * 0.68)},${fmt(s * 0.75)}Z" fill="none" stroke="#ffffff" stroke-width="${sw}" stroke-linejoin="round"/>`;
    case 'hospital':
      return `<path d="M${fmt(-s * 0.72)},0L${fmt(s * 0.72)},0M0,${fmt(-s * 0.72)}L0,${fmt(s * 0.72)}" fill="none" stroke="#ffffff" stroke-width="${fmt(Math.max(1.8, r * 0.26))}" stroke-linecap="round"/>`;
    case 'station':
      return `<circle cx="0" cy="${fmt(-s * 0.1)}" r="${fmt(s * 0.56)}" fill="none" stroke="#ffffff" stroke-width="${sw}"/><path d="M${fmt(-s * 0.82)},${fmt(s * 0.66)}L${fmt(s * 0.82)},${fmt(s * 0.66)}M${fmt(-s * 0.45)},${fmt(-s * 0.1)}L${fmt(s * 0.45)},${fmt(-s * 0.1)}" fill="none" stroke="#ffffff" stroke-width="${sw}" stroke-linecap="round"/>`;
    default:
      return `<polygon points="0,${fmt(-s * 0.85)} ${fmt(s * 0.72)},0 0,${fmt(s * 0.85)} ${fmt(-s * 0.72)},0" fill="#ffffff"/>`;
  }
}

function buildLandmarkRoofDetailSvg(
  lm: RenderedCityLandmark,
  colors: LandmarkVisualStyle,
  fmt: (n: number) => string,
): string {
  if (lm.footprint.length < 3) return '';
  const [cx, cy] = computePolygonCentroid(lm.footprint);
  const [minX, minY, maxX, maxY] = computePolygonBounds(lm.footprint);
  const spanW = Math.max(12, maxX - minX);
  const spanH = Math.max(12, maxY - minY);
  const r = Math.min(spanW, spanH) * 0.36;
  const angleDeg = (findLongestEdgeAngle(lm.footprint) * 180) / Math.PI;
  const halfL = Math.max(spanW, spanH) * 0.34;
  const halfS = Math.min(spanW, spanH) * 0.28;
  const accent = safeColor(colors.accent, '#f59e0b');

  let inner = '';
  if (lm.category === 'palace') {
    inner =
      `<path d="M${fmt(-halfL)},0L${fmt(halfL)},0M0,${fmt(-halfS)}L0,${fmt(halfS)}" fill="none" stroke="#fbbf24" stroke-width="1.8" stroke-linecap="round"/>` +
      `<circle cx="0" cy="0" r="${fmt(Math.max(5.5, r * 0.56))}" fill="#fde68a" stroke="#b45309" stroke-width="1.2"/>`;
  } else if (lm.category === 'alchemy_guild') {
    const dr = Math.max(5.5, r * 0.58);
    inner =
      `<circle cx="0" cy="0" r="${fmt(dr)}" fill="${accent}" fill-opacity="0.28" stroke="${accent}" stroke-width="1.4"/>` +
      `<circle cx="${fmt(-halfL * 0.65)}" cy="0" r="${fmt(Math.max(3.2, dr * 0.44))}" fill="none" stroke="${accent}" stroke-width="1.1"/>` +
      `<circle cx="${fmt(halfL * 0.65)}" cy="0" r="${fmt(Math.max(3.2, dr * 0.44))}" fill="none" stroke="${accent}" stroke-width="1.1"/>`;
  } else if (lm.category === 'cathedral') {
    inner =
      `<path d="M${fmt(-halfL)},0L${fmt(halfL)},0M${fmt(-halfL * 0.15)},${fmt(-halfS * 1.15)}L${fmt(-halfL * 0.15)},${fmt(halfS * 1.15)}" fill="none" stroke="#fef3c7" stroke-width="2" stroke-linecap="round"/>` +
      `<circle cx="${fmt(-halfL * 0.15)}" cy="0" r="${fmt(Math.max(5.2, r * 0.54))}" fill="#fde047" fill-opacity="0.3" stroke="#fde047" stroke-width="1.2"/>`;
  } else if (lm.category === 'academy') {
    const octR = Math.max(6, r * 0.68);
    const pts: string[] = [];
    for (let k = 0; k < 8; k += 1) {
      const th = (k / 8) * Math.PI * 2 + Math.PI / 8;
      pts.push(`${fmt(Math.cos(th) * octR)},${fmt(Math.sin(th) * octR)}`);
    }
    inner = `<polygon points="${pts.join(' ')}" fill="#93c5fd" fill-opacity="0.24" stroke="${accent}" stroke-width="1.4"/>`;
  } else if (lm.category === 'smith') {
    inner =
      `<path d="M${fmt(-halfL * 0.85)},0L${fmt(halfL * 0.85)},0" fill="none" stroke="#fca5a5" stroke-opacity="0.5" stroke-width="1.3" stroke-linecap="round"/>` +
      `<circle cx="${fmt(halfL * 0.4)}" cy="${fmt(-halfS * 0.25)}" r="${fmt(Math.max(3.4, r * 0.34))}" fill="#f97316" stroke="#fef08a" stroke-width="1.1"/>`;
  } else if (lm.category === 'hospital') {
    const arm = Math.max(4.5, r * 0.52);
    inner = `<path d="M${fmt(-arm)},0L${fmt(arm)},0M0,${fmt(-arm)}L0,${fmt(arm)}" fill="none" stroke="${accent}" stroke-width="2.5" stroke-linecap="round"/>`;
  } else {
    inner = `<path d="M${fmt(-halfL * 0.82)},0L${fmt(halfL * 0.82)},0" fill="none" stroke="#fff8e8" stroke-opacity="0.55" stroke-width="1.35" stroke-linecap="round"/>`;
  }

  return `<g transform="translate(${fmt(cx)},${fmt(cy)}) rotate(${fmt(angleDeg)})">${inner}</g>`;
}

export interface BuildStreetLayoutSvgOptions {
  landmarkNameOverrides?: ReadonlyMap<string, string>;
}

/**
 * Builds the pure-vector SVG inner content for `<g id="layer-street-layout">`.
 * Emits tiered terrace cliffs, farms, water, blocks, buildings, streets, bridges,
 * 16-category composite landmark `<polygon>` + micro-badges + `<text>`, outer walls,
 * vertical connectivity facilities, and tangent-rotated street names `<text>`.
 * Strictly zero `<image>`, zero `<script>`, zero `on*=`, always `nonzero` fill rule.
 */
export function buildStreetLayoutSvg(
  layout: StreetLayoutScene,
  theme: ThemeTokens,
  fmt: (n: number) => string,
  options: BuildStreetLayoutSvgOptions = {},
): string {
  const palette = getStreetLayoutPalette(theme, layout);
  const parts: string[] = [];

  // 0. Underworld Subterranean Cavern OR Stepped Citadel Terrace Cliff Escarpment (`tierMeta`)
  if (palette.isUnderworld && layout.tierMeta) {
    const uwItems: string[] = [];
    if (
      layout.tierMeta.terraceOuterRing &&
      layout.tierMeta.terraceOuterRing.length >= 3
    ) {
      const cavernD = polyPathSvg(
        normalizeClosedRing(layout.tierMeta.terraceOuterRing),
        fmt,
      );
      if (cavernD) {
        uwItems.push(
          `<path id="street-cavern-chamber" d="${cavernD}" fill="${safeColor(palette.ground, '#1b1722')}" stroke="${safeColor(palette.terraceRimHighlight, '#f5c27a')}" stroke-opacity="0.35" stroke-width="2.2" stroke-linejoin="round"/>`,
        );
      }
    }
    for (const lm of layout.landmarks ?? []) {
      const [lx, ly] = resolveLandmarkCenter(lm);
      const glowR = lm.size === 'monumental' ? 62 : 42;
      uwItems.push(
        `<circle cx="${fmt(lx)}" cy="${fmt(ly)}" r="${fmt(glowR)}" fill="${safeColor(palette.torchGlow, 'rgba(251,176,64,0.2)')}"/>`,
      );
    }
    parts.push(
      `<g id="street-underworld" data-tier-id="${escapeXmlAttr(layout.tierMeta.layerId)}" data-tier-z="${layout.tierMeta.zIndex}">${uwItems.join('')}</g>`,
    );
  } else if (isUpperTieredCitadel(layout) && layout.tierMeta?.terraceOuterRing) {
    const tm = layout.tierMeta;
    const terraceRing = normalizeClosedRing(tm.terraceOuterRing ?? []);
    const terraceItems: string[] = [];

    if (tm.lowerTierShadowRing && tm.lowerTierShadowRing.length >= 3) {
      const lowerD = polyPathSvg(normalizeClosedRing(tm.lowerTierShadowRing), fmt);
      if (lowerD) {
        terraceItems.push(
          `<path id="street-lower-tier-shadow" d="${lowerD}" fill="${safeColor(palette.terraceLowerShadowFill, 'rgba(122,102,72,0.2)')}" stroke="${safeColor(palette.terraceLowerShadowStroke, 'rgba(98,76,48,0.38)')}" stroke-width="1.8" stroke-dasharray="8 6" stroke-linejoin="round"/>`,
        );
      }
    }

    if (terraceRing.length >= 3) {
      const cliffWidth = clampVal(11 + Math.max(0, tm.zIndex) * 2.5, 11, 18);
      const cliffToeRing = expandRingOutward(terraceRing, cliffWidth);
      const cliffShadowColor = safeColor(palette.terraceCliffShadow, 'rgba(56,38,18,0.34)');
      terraceItems.push(
        `<path d="${polyPathOffsetSvg(cliffToeRing, 14, 17, fmt)}" fill="${cliffShadowColor}" fill-opacity="0.18"/>`,
        `<path d="${polyPathOffsetSvg(cliffToeRing, 7, 9, fmt)}" fill="${cliffShadowColor}" fill-opacity="0.28"/>`,
      );

      const toeD = polyPathSvg(cliffToeRing, fmt);
      terraceItems.push(
        `<path id="street-terrace-plinth" d="${toeD}" fill="${safeColor(palette.terraceSlopeFill, '#cbbba0')}" stroke="${safeColor(palette.terraceRimShadow, '#543c24')}" stroke-width="1.35" stroke-linejoin="round"/>`,
      );

      const hachures = computeTerraceCliffHachures(terraceRing, cliffToeRing, 15);
      if (hachures.length > 0) {
        let hachD = '';
        for (let i = 0; i < hachures.length; i += 1) {
          hachD += `M${fmt(hachures[i].p0[0])},${fmt(hachures[i].p0[1])}L${fmt(hachures[i].p1[0])},${fmt(hachures[i].p1[1])}`;
        }
        terraceItems.push(
          `<path d="${hachD}" fill="none" stroke="${safeColor(palette.terraceSlopeHachure, 'rgba(84,60,34,0.42)')}" stroke-width="1.2" stroke-linecap="round"/>`,
        );
      }

      const terraceD = polyPathSvg(terraceRing, fmt);
      terraceItems.push(
        `<path id="street-terrace-surface" d="${terraceD}" fill="${safeColor(palette.ground, '#efe5cc')}" stroke="${safeColor(palette.terraceRimShadow, '#543c24')}" stroke-width="2.8" stroke-linejoin="round"/>`,
        `<path d="${terraceD}" fill="none" stroke="${safeColor(palette.terraceRimHighlight, '#fbf4e3')}" stroke-opacity="0.72" stroke-width="1.2" stroke-linejoin="round"/>`,
      );
    }

    if (terraceItems.length > 0) {
      parts.push(
        `<g id="street-terrace" data-tier-id="${escapeXmlAttr(tm.layerId)}" data-tier-z="${tm.zIndex}">${terraceItems.join('')}</g>`,
      );
    }
  }

  // 1. Farms (`kind === 'farm'`) with boundary-aligned plowed furrows
  const farmBlocks = layout.blocks.filter((b) => b.kind === 'farm');
  if (farmBlocks.length > 0) {
    const farmItems: string[] = [];
    for (let i = 0; i < farmBlocks.length; i += 1) {
      const blk = farmBlocks[i];
      const polyD = polyPathSvg(blk.polygon, fmt);
      if (!polyD) continue;
      const fill = safeColor(
        palette.farmFills[deterministicHash(blk.id) % palette.farmFills.length],
        '#d9d6a1',
      );
      farmItems.push(
        `<path d="${polyD}" fill="${fill}" stroke="${safeColor(palette.farmBorder, '#8b7b4e')}" stroke-width="1" stroke-linejoin="round"/>`,
      );
      const furrows = computeFarmFurrows(blk.polygon, 7.5);
      if (furrows.length > 0) {
        let fD = '';
        for (let f = 0; f < furrows.length; f += 1) {
          const [p0, p1] = furrows[f];
          fD += `M${fmt(p0[0])},${fmt(p0[1])}L${fmt(p1[0])},${fmt(p1[1])}`;
        }
        farmItems.push(
          `<path d="${fD}" fill="none" stroke="${safeColor(palette.farmFurrow, 'rgba(116,94,52,0.34)')}" stroke-width="0.9" stroke-linecap="round"/>`,
        );
      }
    }
    if (farmItems.length > 0) {
      parts.push(`<g id="street-farms">${farmItems.join('')}</g>`);
    }
  }

  // 2. Water features + piers
  if (layout.waterFeatures.length > 0) {
    const waterItems: string[] = [];
    for (let i = 0; i < layout.waterFeatures.length; i += 1) {
      const wf = layout.waterFeatures[i];
      const polyD = polyPathSvg(wf.polygon, fmt);
      if (polyD) {
        waterItems.push(
          `<path id="street-water-${sanitizeSvgId(wf.id)}" data-water-kind="${escapeXmlAttr(wf.kind)}" d="${polyD}" fill="${safeColor(palette.waterFill, '#a8c6ce')}" stroke="${safeColor(palette.waterStroke, '#4c6e7b')}" stroke-width="1.45" stroke-linejoin="round"/>`,
        );
      }
      if (wf.centerline && wf.centerline.length >= 2) {
        const cD = linePathSvg(wf.centerline, fmt);
        if (cD) {
          waterItems.push(
            `<path d="${cD}" fill="none" stroke="${safeColor(palette.waterCurrent, 'rgba(255,255,255,0.4)')}" stroke-width="1.2" stroke-dasharray="12 10" stroke-linecap="round"/>`,
          );
        }
      }
      if (wf.piers && wf.piers.length > 0) {
        for (let p = 0; p < wf.piers.length; p += 1) {
          const pier = wf.piers[p];
          const pD = polyPathSvg(pier, fmt);
          if (!pD) continue;
          const shD = polyPathOffsetSvg(pier, 2, 2.5, fmt);
          waterItems.push(
            `<path d="${shD}" fill="${safeColor(palette.bridgeShadow, 'rgba(58,39,21,0.24)')}"/>`,
          );
          waterItems.push(
            `<path d="${pD}" fill="${safeColor(palette.pierFill, '#9e764d')}" stroke="${safeColor(palette.pierStroke, '#573b21')}" stroke-width="1.05" stroke-linejoin="round"/>`,
          );
        }
      }
    }
    if (waterItems.length > 0) {
      parts.push(`<g id="street-water">${waterItems.join('')}</g>`);
    }
  }

  // 3. Urban functional district blocks
  const urbanBlocks = layout.blocks.filter((b) => b.kind !== 'farm');
  if (urbanBlocks.length > 0) {
    const blockItems: string[] = [];
    for (let i = 0; i < urbanBlocks.length; i += 1) {
      const blk = urbanBlocks[i];
      const polyD = polyPathSvg(blk.polygon, fmt);
      if (!polyD) continue;
      const fill = safeColor(
        palette.blockFills[blk.kind] ?? palette.blockFills.residential,
        '#eadfc6',
      );
      blockItems.push(
        `<path id="street-block-${sanitizeSvgId(blk.id)}" data-block-kind="${escapeXmlAttr(blk.kind)}" d="${polyD}" fill="${fill}" stroke="${safeColor(palette.blockStroke, 'rgba(112,86,54,0.3)')}" stroke-width="0.9" stroke-linejoin="round"/>`,
      );
      if (blk.kind === 'park') {
        const dots = computeParkTreeDots(blk.polygon, blk.id);
        for (let d = 0; d < dots.length; d += 1) {
          blockItems.push(
            `<circle cx="${fmt(dots[d][0])}" cy="${fmt(dots[d][1])}" r="4.2" fill="${safeColor(palette.parkTreeFill, '#92a673')}" stroke="${safeColor(palette.parkTreeStroke, '#475c3c')}" stroke-width="0.8"/>`,
          );
        }
      } else if (blk.kind === 'plaza') {
        const [px, py] = computePolygonCentroid(blk.polygon);
        blockItems.push(
          `<circle cx="${fmt(px)}" cy="${fmt(py)}" r="6.5" fill="none" stroke="${safeColor(palette.blockStroke, 'rgba(112,86,54,0.3)')}" stroke-width="1"/>`,
        );
      }
    }
    if (blockItems.length > 0) {
      parts.push(`<g id="street-blocks">${blockItems.join('')}</g>`);
    }
  }

  // 4. Regular buildings with SE shadows + heightTier roofs + ridge detail
  const allBuildings: StreetBuildingFootprint[] = [];
  for (let i = 0; i < layout.blocks.length; i += 1) {
    for (const b of layout.blocks[i].buildings) {
      if (b.polygon.length >= 3) allBuildings.push(b);
    }
  }
  if (allBuildings.length > 0) {
    allBuildings.sort((a, b) => (a.heightTier ?? 1) - (b.heightTier ?? 1));
    let shadowD = '';
    const roofItems: string[] = [];
    let ridgeD = '';
    for (let i = 0; i < allBuildings.length; i += 1) {
      const b = allBuildings[i];
      const tier = b.heightTier ?? 1;
      const [ox, oy] = resolveBuildingShadowOffset(b.heightTier);
      shadowD += polyPathOffsetSvg(b.polygon, ox, oy, fmt);
      const bD = polyPathSvg(b.polygon, fmt);
      const roofFill = safeColor(resolveBuildingRoofColor(b, palette, theme), '#cba073');
      const stroke = safeColor(
        (theme.id === 'dark-tactical' || palette.isUnderworld) && tier === 3
          ? '#fbbf24'
          : palette.buildingStroke,
        '#4a321e',
      );
      const sw = tier === 3 ? '1.25' : tier === 2 ? '1' : '0.85';
      roofItems.push(
        `<path d="${bD}" data-height-tier="${tier}" fill="${roofFill}" stroke="${stroke}" stroke-width="${sw}" stroke-linejoin="round"/>`,
      );
      if (tier >= 2 || b.polygon.length === 4) {
        const ridge = computeBuildingRidgeSegment(b.polygon);
        if (ridge) {
          ridgeD += `M${fmt(ridge[0][0])},${fmt(ridge[0][1])}L${fmt(ridge[1][0])},${fmt(ridge[1][1])}`;
        }
      }
    }
    const bldgParts: string[] = [];
    if (shadowD) {
      bldgParts.push(
        `<path d="${shadowD}" fill="${safeColor(palette.buildingShadow, 'rgba(68,46,24,0.24)')}"/>`,
      );
    }
    bldgParts.push(...roofItems);
    if (ridgeD) {
      bldgParts.push(
        `<path d="${ridgeD}" fill="none" stroke="${safeColor(palette.buildingRidge, 'rgba(255,248,232,0.34)')}" stroke-width="0.85" stroke-linecap="round"/>`,
      );
    }
    parts.push(`<g id="street-buildings">${bldgParts.join('')}</g>`);
  }

  // 5. Streets (dirt_path -> alley -> street -> arterial -> rail)
  if (layout.streets.length > 0) {
    const streetItems: string[] = [];
    const dirtPaths = layout.streets.filter((s) => s.kind === 'dirt_path' && s.points.length >= 2);
    const alleys = layout.streets.filter((s) => s.kind === 'alley' && s.points.length >= 2);
    const streets = layout.streets.filter((s) => s.kind === 'street' && s.points.length >= 2);
    const arterials = layout.streets.filter((s) => s.kind === 'arterial' && s.points.length >= 2);
    const rails = layout.streets.filter((s) => s.kind === 'rail' && s.points.length >= 2);

    for (const seg of dirtPaths) {
      const smoothed = smoothRoutePolyline(seg.points, 3);
      const baseW = Math.max(3.5, seg.width);
      const d = linePathSvg(smoothed, fmt);
      streetItems.push(
        `<path d="${d}" fill="none" stroke="${safeColor(palette.dirtBed, '#d9c397')}" stroke-width="${fmt(baseW)}" stroke-linecap="round" stroke-linejoin="round"/>`,
      );
      const leftD = linePathSvg(offsetPolyline(smoothed, baseW * 0.48), fmt);
      const rightD = linePathSvg(offsetPolyline(smoothed, -baseW * 0.48), fmt);
      streetItems.push(
        `<path d="${leftD}${rightD}" fill="none" stroke="${safeColor(palette.dirtVerge, '#856740')}" stroke-width="1.1" stroke-dasharray="4.5 4.5" stroke-linecap="round"/>`,
      );
    }

    const pushCasedTierSvg = (
      segs: readonly StreetSegment[],
      casing: string,
      fill: string,
      casingDelta: number,
    ): void => {
      if (segs.length === 0) return;
      const prepared = segs.map((s) => ({
        d: linePathSvg(smoothRoutePolyline(s.points, 3), fmt),
        w: Math.max(2.2, s.width),
      }));
      for (const item of prepared) {
        if (!item.d) continue;
        streetItems.push(
          `<path d="${item.d}" fill="none" stroke="${safeColor(casing, '#775a3c')}" stroke-width="${fmt(item.w + casingDelta)}" stroke-linecap="round" stroke-linejoin="round"/>`,
        );
      }
      for (const item of prepared) {
        if (!item.d) continue;
        streetItems.push(
          `<path d="${item.d}" fill="none" stroke="${safeColor(fill, '#f7efdd')}" stroke-width="${fmt(item.w)}" stroke-linecap="round" stroke-linejoin="round"/>`,
        );
      }
    };

    pushCasedTierSvg(alleys, palette.alleyCasing, palette.alleyFill, 1.6);
    pushCasedTierSvg(streets, palette.streetCasing, palette.streetFill, 2.2);
    pushCasedTierSvg(arterials, palette.arterialCasing, palette.arterialFill, 3.0);

    for (const seg of rails) {
      const smoothed = smoothRoutePolyline(seg.points, 4);
      const gauge = Math.max(3.0, Math.min(7.5, seg.width * 0.72));
      const cD = linePathSvg(smoothed, fmt);
      streetItems.push(
        `<path d="${cD}" fill="none" stroke="${safeColor(palette.railBallast, '#d9cbb3')}" stroke-width="${fmt(gauge + 4.2)}" stroke-linecap="round" stroke-linejoin="round"/>`,
      );
      const tieSpacing = Math.max(5.5, gauge * 2.0);
      const tieHalf = gauge * 0.9;
      const ties = sampleRouteAlongArc(smoothed, tieSpacing, tieSpacing * 0.5);
      let tiesD = '';
      for (const t of ties) {
        tiesD += `M${fmt(t.point[0] - t.normal[0] * tieHalf)},${fmt(t.point[1] - t.normal[1] * tieHalf)}L${fmt(t.point[0] + t.normal[0] * tieHalf)},${fmt(t.point[1] + t.normal[1] * tieHalf)}`;
      }
      if (tiesD) {
        streetItems.push(
          `<path d="${tiesD}" fill="none" stroke="${safeColor(palette.railTieColor, '#5c3f28')}" stroke-width="1" stroke-linecap="round"/>`,
        );
      }
      const leftD = linePathSvg(offsetPolyline(smoothed, gauge * 0.46), fmt);
      const rightD = linePathSvg(offsetPolyline(smoothed, -gauge * 0.46), fmt);
      streetItems.push(
        `<path d="${leftD}${rightD}" fill="none" stroke="${safeColor(palette.railColor, '#3a2617')}" stroke-width="1.15" stroke-linecap="round" stroke-linejoin="round"/>`,
      );
    }

    if (streetItems.length > 0) {
      parts.push(`<g id="street-roads">${streetItems.join('')}</g>`);
    }
  }

  // 6. Bridges
  const bridgeItems: string[] = [];
  for (const wf of layout.waterFeatures) {
    if (!wf.bridges) continue;
    for (const br of wf.bridges) {
      const bw = Math.max(8, br.width);
      const halfLen = Math.max(13, bw * 1.15);
      const halfW = bw * 0.58;
      const deg = (br.angle * 180) / Math.PI;
      bridgeItems.push(
        `<g transform="translate(${fmt(br.position[0])},${fmt(br.position[1])}) rotate(${fmt(deg)})">` +
          `<rect x="${fmt(-halfLen + 2.5)}" y="${fmt(-halfW + 3)}" width="${fmt(halfLen * 2)}" height="${fmt(halfW * 2)}" fill="${safeColor(palette.bridgeShadow, 'rgba(58,39,21,0.24)')}"/>` +
          `<rect x="${fmt(-halfLen)}" y="${fmt(-halfW)}" width="${fmt(halfLen * 2)}" height="${fmt(halfW * 2)}" fill="${safeColor(palette.bridgeDeck, '#ded0b4')}"/>` +
          `<path d="M${fmt(-halfLen - 2.5)},${fmt(-halfW - 1.2)}L${fmt(-halfLen)},${fmt(-halfW)}L${fmt(halfLen)},${fmt(-halfW)}L${fmt(halfLen + 2.5)},${fmt(-halfW - 1.2)}M${fmt(-halfLen - 2.5)},${fmt(halfW + 1.2)}L${fmt(-halfLen)},${fmt(halfW)}L${fmt(halfLen)},${fmt(halfW)}L${fmt(halfLen + 2.5)},${fmt(halfW + 1.2)}" fill="none" stroke="${safeColor(palette.bridgeParapet, '#5a4028')}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>` +
          `</g>`,
      );
    }
  }
  if (bridgeItems.length > 0) {
    parts.push(`<g id="street-bridges">${bridgeItems.join('')}</g>`);
  }

  // 7. Outer city wall + bastions + open gates (STRICTLY omitted for `'rural_village'`)
  if (
    layout.style !== 'rural_village' &&
    layout.wall &&
    layout.wall.outerRing.length >= 3
  ) {
    const wall = layout.wall;
    const thickness = Math.max(4.5, wall.thickness || 7);
    const segments = splitWallRingByGates(wall.outerRing, wall.gates, thickness);
    const bastions = selectWallBastionPoints(wall.outerRing, wall.gates, thickness);
    const wallItems: string[] = [];

    if (segments.length > 0) {
      const wallD = segments.map((s) => linePathSvg(s, fmt)).filter(Boolean).join('');
      const shadowD = segments
        .map((s) => linePathSvg(s.map((p) => [p[0] + 2.8, p[1] + 3.2] as Vec2), fmt))
        .filter(Boolean)
        .join('');
      if (shadowD) {
        wallItems.push(
          `<path d="${shadowD}" fill="none" stroke="${safeColor(palette.wallShadow, 'rgba(58,38,20,0.28)')}" stroke-width="${fmt(thickness + 3.6)}" stroke-linejoin="round"/>`,
        );
      }
      if (wallD) {
        wallItems.push(
          `<path d="${wallD}" fill="none" stroke="${safeColor(palette.wallOuter, '#563e27')}" stroke-width="${fmt(thickness + 2.6)}" stroke-linejoin="round"/>`,
        );
        wallItems.push(
          `<path d="${wallD}" fill="none" stroke="${safeColor(palette.wallCore, '#ccbba0')}" stroke-width="${fmt(Math.max(2.2, thickness - 1.2))}" stroke-linejoin="round"/>`,
        );
        wallItems.push(
          `<path d="${wallD}" fill="none" stroke="${safeColor(palette.wallCrest, '#7b5f42')}" stroke-width="${fmt(Math.max(1.0, thickness * 0.24))}" stroke-dasharray="4.5 4.5" stroke-linejoin="round"/>`,
        );
      }
    }

    const bastionR = Math.max(4.0, thickness * 0.62);
    for (const [bx, by] of bastions) {
      wallItems.push(
        `<circle cx="${fmt(bx + 2.2)}" cy="${fmt(by + 2.4)}" r="${fmt(bastionR)}" fill="${safeColor(palette.wallShadow, 'rgba(58,38,20,0.28)')}"/>`,
      );
      wallItems.push(
        `<circle cx="${fmt(bx)}" cy="${fmt(by)}" r="${fmt(bastionR)}" fill="${safeColor(palette.towerFill, '#baa688')}" stroke="${safeColor(palette.towerStroke, '#47301c')}" stroke-width="1.35"/>`,
      );
    }

    const span = Math.max(11, thickness * 1.3);
    const towerR = Math.max(4.4, thickness * 0.56);
    for (const gate of wall.gates) {
      const deg = (gate.angle * 180) / Math.PI;
      const accent = safeColor(
        gate.kind === 'rail_gate'
          ? palette.railGateAccent
          : gate.kind === 'harbor_gate'
            ? palette.harborGateAccent
            : palette.gateStroke,
        '#4c331e',
      );
      const extraMark =
        gate.kind === 'rail_gate'
          ? `<path d="M${fmt(-towerR * 1.35)},-2.4L${fmt(towerR * 1.35)},-2.4M${fmt(-towerR * 1.35)},2.4L${fmt(towerR * 1.35)},2.4" fill="none" stroke="${accent}" stroke-width="1.3" stroke-linecap="round"/>`
          : gate.kind === 'harbor_gate'
            ? `<path d="M${fmt(towerR * 0.2)},${fmt(-span * 0.45)}L${fmt(towerR * 0.9)},0L${fmt(towerR * 0.2)},${fmt(span * 0.45)}" fill="none" stroke="${accent}" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>`
            : '';
      wallItems.push(
        `<g id="street-gate-${sanitizeSvgId(gate.id)}" data-gate-kind="${escapeXmlAttr(gate.kind)}" transform="translate(${fmt(gate.position[0])},${fmt(gate.position[1])}) rotate(${fmt(deg)})">` +
          `<circle cx="0" cy="${fmt(-span)}" r="${fmt(towerR)}" fill="${safeColor(palette.towerFill, '#baa688')}" stroke="${safeColor(palette.towerStroke, '#47301c')}" stroke-width="1.35"/>` +
          `<circle cx="0" cy="${fmt(span)}" r="${fmt(towerR)}" fill="${safeColor(palette.towerFill, '#baa688')}" stroke="${safeColor(palette.towerStroke, '#47301c')}" stroke-width="1.35"/>` +
          `<path d="M${fmt(-towerR * 0.55)},${fmt(-span + towerR * 0.5)}Q${fmt(towerR * 0.45)},0 ${fmt(-towerR * 0.55)},${fmt(span - towerR * 0.5)}" fill="none" stroke="${accent}" stroke-width="2.2" stroke-linecap="round"/>` +
          `${extraMark}</g>`,
      );
    }

    if (wallItems.length > 0) {
      parts.push(`<g id="street-wall">${wallItems.join('')}</g>`);
    }
  }

  // 8. 16-Category RPG Composite Landmarks (`<polygon>` + micro-badges + haloed `<text>`)
  const landmarks = layout.landmarks ?? [];
  const landmarkLayout = layoutLandmarkLabels(
    landmarks,
    1,
    options.landmarkNameOverrides,
  );
  const placedObstacleBoxes: BBox[] = [...landmarkLayout.boxes];

  if (landmarks.length > 0) {
    const orderedLandmarks = [...landmarks].sort(
      (a, b) => landmarkSizeOrder(a.size) - landmarkSizeOrder(b.size) || a.id.localeCompare(b.id),
    );
    const lmItems: string[] = [];
    const labelFontFamily = escapeXmlAttr(
      theme.id === 'parchment-fantasy'
        ? theme.typography.serifFamily
        : theme.typography.sansFamily,
    );

    for (const lm of orderedLandmarks) {
      const colors = resolveLandmarkColors(lm, palette, theme);
      const [shX, shY] = landmarkShadowOffset(lm.size);
      const pieces: string[] = [];

      if (lm.courtyard && lm.courtyard.length >= 3) {
        const dash = lm.category === 'black_market' ? ' stroke-dasharray="4 3"' : '';
        const cStroke = safeColor(
          lm.size === 'monumental' || lm.category === 'palace' || lm.category === 'black_market'
            ? colors.accent
            : palette.landmarkCourtyardStroke,
          '#735638',
        );
        pieces.push(
          `<polygon data-landmark-part="courtyard" points="${polyPointsSvg(lm.courtyard, fmt)}" fill="${safeColor(colors.courtyard, '#e4d7b8')}" stroke="${cStroke}" stroke-width="${lm.size === 'monumental' ? '1.85' : '1.35'}" stroke-linejoin="round"${dash}/>`,
        );
      }

      if (lm.wings && lm.wings.length > 0) {
        for (const wing of lm.wings) {
          if (wing.length < 3) continue;
          pieces.push(
            `<polygon data-landmark-part="wing-shadow" points="${polyPointsSvg(wing, fmt, shX * 0.72, shY * 0.72)}" fill="${safeColor(palette.buildingShadow, 'rgba(68,46,24,0.24)')}"/>`,
            `<polygon data-landmark-part="wing" points="${polyPointsSvg(wing, fmt)}" fill="${safeColor(colors.wingRoof, '#8f5b3a')}" stroke="${safeColor(palette.buildingStroke, '#4a321e')}" stroke-width="1.15" stroke-linejoin="round"/>`,
          );
        }
      }

      if (lm.footprint.length >= 3) {
        const mainStroke = safeColor(
          lm.size === 'monumental' || palette.isUnderworld || theme.isDark
            ? colors.accent
            : palette.buildingStroke,
          '#4a321e',
        );
        const sw = lm.size === 'monumental' ? '2.1' : lm.size === 'large' ? '1.65' : '1.35';
        pieces.push(
          `<polygon data-landmark-part="shadow" points="${polyPointsSvg(lm.footprint, fmt, shX, shY)}" fill="${safeColor(palette.buildingShadow, 'rgba(68,46,24,0.24)')}"/>`,
          `<polygon data-landmark-part="footprint" points="${polyPointsSvg(lm.footprint, fmt)}" fill="${safeColor(colors.roof, '#a66b46')}" stroke="${mainStroke}" stroke-width="${sw}" stroke-linejoin="round"/>`,
          buildLandmarkRoofDetailSvg(lm, colors, fmt),
        );
      }

      // Vector category micro-badge medallion
      const [bx, by] = resolveLandmarkCenter(lm);
      const badgeR = landmarkBadgeRadius(lm.size, 1);
      const badgeRing = palette.isUnderworld || theme.isDark ? '#f8fafc' : '#fffdf7';
      pieces.push(
        `<g data-landmark-part="badge" transform="translate(${fmt(bx)},${fmt(by)})">` +
          `<circle cx="1.4" cy="1.8" r="${fmt(badgeR + 0.6)}" fill="${safeColor(palette.buildingShadow, 'rgba(68,46,24,0.24)')}"/>` +
          `<circle cx="0" cy="0" r="${fmt(badgeR)}" fill="${safeColor(colors.accent, '#b45309')}" stroke="${badgeRing}" stroke-width="1.65"/>` +
          `${buildLandmarkCategoryGlyphSvg(lm.category, badgeR, fmt)}</g>`,
      );

      lmItems.push(
        `<g id="street-landmark-${sanitizeSvgId(lm.id)}" data-landmark-id="${escapeXmlAttr(lm.id)}" data-entity-id="${escapeXmlAttr(lm.entityId)}" data-landmark-category="${escapeXmlAttr(lm.category)}" data-landmark-size="${escapeXmlAttr(lm.size)}">${pieces.join('')}</g>`,
      );
    }

    // Haloed landmark names `<text>`
    const fill = safeColor(palette.landmarkLabelFill, '#2c1b0e');
    const halo = safeColor(palette.landmarkLabelHalo, '#fcf6e8');
    for (const item of landmarkLayout.placed) {
      lmItems.push(
        `<text id="street-landmark-label-${sanitizeSvgId(item.landmark.id)}" data-landmark-id="${escapeXmlAttr(item.landmark.id)}" x="${fmt(item.anchor[0])}" y="${fmt(item.anchor[1])}" text-anchor="middle" dominant-baseline="central" font-family="${labelFontFamily}" font-size="${fmt(item.fontSize)}" font-weight="${item.fontWeight}" fill="${fill}" stroke="${halo}" stroke-width="3.2" stroke-linejoin="round" paint-order="stroke">${escapeXmlAttr(item.displayName)}</text>`,
      );
    }

    parts.push(`<g id="street-landmarks">${lmItems.join('')}</g>`);
  }

  // 9. Vertical Connectivity Facilities (`stairway` / `elevator` / `ramp` / `portal`)
  const verticalLinks = layout.verticalLinks ?? [];
  if (verticalLinks.length > 0) {
    const linkItems: string[] = [];
    const sansFont = escapeXmlAttr(theme.typography.sansFamily);
    for (const link of verticalLinks) {
      const [lx, ly] = link.position;
      const r = 9.2;
      const accent = safeColor(resolveVerticalLinkColor(link.kind, palette, theme), '#b45309');
      const bg = safeColor(palette.verticalLinkBg, '#fbf5e6');
      const stroke = safeColor(palette.verticalLinkStroke, '#593d23');
      const textFill = safeColor(palette.verticalLinkText, '#2c1b0e');
      let shapeSvg = '';

      if (link.kind === 'elevator') {
        const cage = r * 0.46;
        shapeSvg =
          `<polygon points="0,${fmt(-r * 1.15)} ${fmt(r * 1.15)},0 0,${fmt(r * 1.15)} ${fmt(-r * 1.15)},0" fill="${bg}" stroke="${accent}" stroke-width="1.7"/>` +
          `<rect x="${fmt(-cage)}" y="${fmt(-cage)}" width="${fmt(cage * 2)}" height="${fmt(cage * 2)}" fill="none" stroke="${stroke}" stroke-width="1.1"/>` +
          `<path d="M${fmt(-cage)},${fmt(-cage)}L${fmt(cage)},${fmt(cage)}M${fmt(cage)},${fmt(-cage)}L${fmt(-cage)},${fmt(cage)}" fill="none" stroke="${stroke}" stroke-width="1"/>`;
      } else if (link.kind === 'portal') {
        const sp = r * 0.42;
        shapeSvg =
          `<circle cx="0" cy="0" r="${fmt(r * 1.35)}" fill="${accent}" fill-opacity="0.2"/>` +
          `<circle cx="0" cy="0" r="${fmt(r)}" fill="${bg}" stroke="${accent}" stroke-width="1.75"/>` +
          `<circle cx="0" cy="0" r="${fmt(r * 0.64)}" fill="none" stroke="${accent}" stroke-width="1.1" stroke-dasharray="2.6 2.2"/>` +
          `<polygon points="0,${fmt(-sp)} ${fmt(sp * 0.35)},${fmt(-sp * 0.35)} ${fmt(sp)},0 ${fmt(sp * 0.35)},${fmt(sp * 0.35)} 0,${fmt(sp)} ${fmt(-sp * 0.35)},${fmt(sp * 0.35)} ${fmt(-sp)},0 ${fmt(-sp * 0.35)},${fmt(-sp * 0.35)}" fill="${accent}"/>`;
      } else if (link.kind === 'ramp') {
        shapeSvg =
          `<rect x="${fmt(-r)}" y="${fmt(-r * 0.88)}" width="${fmt(r * 2)}" height="${fmt(r * 1.76)}" rx="3.5" fill="${bg}" stroke="${accent}" stroke-width="1.7"/>` +
          `<polygon points="${fmt(-r * 0.58)},${fmt(r * 0.42)} ${fmt(r * 0.58)},${fmt(-r * 0.38)} ${fmt(r * 0.58)},${fmt(r * 0.42)}" fill="none" stroke="${accent}" stroke-width="1.4" stroke-linejoin="round"/>`;
      } else {
        let treadsD = '';
        for (let s = 0; s < 4; s += 1) {
          const sy = -r * 0.52 + s * (r * 0.34);
          const half = r * (0.44 + s * 0.06);
          treadsD += `M${fmt(-half)},${fmt(sy)}L${fmt(half)},${fmt(sy)}`;
        }
        shapeSvg =
          `<rect x="${fmt(-r * 0.95)}" y="${fmt(-r * 0.95)}" width="${fmt(r * 1.9)}" height="${fmt(r * 1.9)}" rx="3.5" fill="${bg}" stroke="${accent}" stroke-width="1.7"/>` +
          `<path d="${treadsD}" fill="none" stroke="${stroke}" stroke-width="1.2" stroke-linecap="round"/>`;
      }

      const caption = formatVerticalLinkCaption(link);
      const pillW = estimateTextWidth(caption, 9.2) + 10;
      const pillH = 14.2;
      const py = ly + r + pillH * 0.5 + 3;
      placedObstacleBoxes.push(
        [lx - r - 2, ly - r - 2, lx + r + 2, ly + r + 2],
        [lx - pillW * 0.5, py - pillH * 0.5, lx + pillW * 0.5, py + pillH * 0.5],
      );

      linkItems.push(
        `<g id="street-vlink-${sanitizeSvgId(link.id)}" data-vlink-kind="${escapeXmlAttr(link.kind)}" data-vlink-dir="${escapeXmlAttr(link.direction)}" data-to-layer="${escapeXmlAttr(link.toLayerId)}">` +
          `<g transform="translate(${fmt(lx)},${fmt(ly)})">${shapeSvg}</g>` +
          `<rect x="${fmt(lx - pillW * 0.5)}" y="${fmt(py - pillH * 0.5)}" width="${fmt(pillW)}" height="${fmt(pillH)}" rx="${fmt(pillH * 0.45)}" fill="${bg}" fill-opacity="0.92" stroke="${accent}" stroke-width="1.1"/>` +
          `<text x="${fmt(lx)}" y="${fmt(py)}" text-anchor="middle" dominant-baseline="central" font-family="${sansFont}" font-size="9.2" font-weight="600" fill="${textFill}">${escapeXmlAttr(caption)}</text>` +
          `</g>`,
      );
    }
    parts.push(`<g id="street-vertical-links">${linkItems.join('')}</g>`);
  }

  // 10. Tangent-Aligned Upright Curved Street Names `<text transform="translate(...) rotate(...)">`
  if (layout.streets.length > 0) {
    const streetLabels = computeStreetLabelPlacements(
      layout.streets,
      placedObstacleBoxes,
      landmarkLayout.centers,
      1,
    );
    if (streetLabels.length > 0) {
      const streetFamily = escapeXmlAttr(
        theme.id === 'parchment-fantasy'
          ? theme.typography.serifFamily
          : theme.typography.sansFamily,
      );
      const fill = safeColor(palette.streetLabelFill, '#4a311b');
      const halo = safeColor(palette.streetLabelHalo, '#faf3e2');
      const nameItems = streetLabels.map(
        (sl) =>
          `<text id="street-name-${sanitizeSvgId(sl.streetId)}" data-street-id="${escapeXmlAttr(sl.streetId)}" data-landmark-street="${sl.isLandmarkStreet ? 'true' : 'false'}" transform="translate(${fmt(sl.position[0])},${fmt(sl.position[1])}) rotate(${fmt(sl.angleDeg)})" text-anchor="middle" dominant-baseline="central" font-family="${streetFamily}" font-size="${fmt(sl.fontSize)}" font-weight="${sl.isLandmarkStreet ? '600' : '500'}" font-style="italic" fill="${fill}" fill-opacity="${sl.isLandmarkStreet ? '0.96' : '0.85'}" stroke="${halo}" stroke-width="2.9" stroke-linejoin="round" paint-order="stroke">${escapeXmlAttr(sl.name)}</text>`,
      );
      parts.push(`<g id="street-names">${nameItems.join('')}</g>`);
    }
  }

  return parts.join('');
}
