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
  BoundaryAnchor,
  CityLandmarkCategory,
  CityLandmarkRingHint,
  CityLandmarkSize,
  RenderedCityLandmark,
  StreetBlockKind,
  StreetBuildingFootprint,
  StreetLayoutScene,
  StreetMarketStall,
  StreetSegment,
  StreetTreeDot,
  StreetVerticalLink,
  StreetWallGate,
  StreetWallRing,
  StreetWaterFeature,
  ThemeTokens,
  Vec2,
} from '../schema';
import { synthesizeFineUrbanBuildings } from '../generators/settlementStreetGenerator';
import {
  offsetPolyline,
  sampleRouteAlongArc,
  smoothRoutePolyline,
} from './drawRoutes';
import { estimateTextWidth } from './labels';
import {
  CLASSICAL_SERIF_FONT,
  computeBridgeDimensions,
  computeDockedSailboats,
  computeFarmFurrowControl,
  computeFarmHedgerowDots,
  computeFarmOrchardTrees,
  computeMonumentalBridgeGeometry,
  computePitchedRoofFacets,
  computeTreeCanopyLobes,
  computeWaterRippleSegments,
  derivePitchedRoofColors,
  EMPTY_LABEL_OBSTACLE_FIELD,
  isElevatedMonumentalStreet,
  jitterClosedRing,
  jitterPolyline,
  orientedLabelHitsBridge,
  orientedLabelHitsWall,
  orientedLabelHitsWater,
  orientedLabelRoofHits,
  orientRingForNonZero,
  resolveDistrictLabelTracking,
  resolveRingAwareRoofColor,
  resolveStreetWallRings,
  resolveWallRingRole,
  solveMegacityLabels,
  type DockedSailboat,
  type LabelObstacleField,
  type OrientedLabelBox,
  type PitchedRoofFacetGeometry,
  type PlacedDistrictLabelItem,
  type PlacedVerticalLinkPillItem,
} from './streetLayoutGeometry';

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
 * Computes the physical unit scale factor relative to legacy ~2.0 m/u layouts so
 * architectural strokes, wall bastions, gatehouses, shadows, alleys, and stalls stay
 * refined at `metersPerUnit = 5.0` (megacity) while remaining 100% identical for
 * legacy layouts without `metersPerUnit`.
 */
function resolveLayoutUnitScale(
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
 * vertical-link pills, and street names remain crisp (~14–24 CSS px) up to 16x zoom
 * without ballooning over surrounding buildings, while remaining 1.0 at <= 1.25x.
 */
function resolveStreetLabelScaleComp(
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
  return clampVal(1 / Math.pow(viewportScale, 0.72), 0.125, fallbackScaleComp);
}

interface PreparedStreetBuildings {
  buildings: StreetBuildingFootprint[];
  /** Deterministically hand-jittered roof rings for organic copperplate engraving at 60fps. */
  jitteredPolys: Vec2[][];
  /** Flat [minX, minY, maxX, maxY, ...] bounding boxes for O(1) frustum culling of 10k+ roofs. */
  bboxes: Float32Array;
  facets: PitchedRoofFacetGeometry[];
  /** Inclusive-start / exclusive-end index ranges per heightTier (1, 2, 3). */
  tierRanges: readonly [readonly [number, number], readonly [number, number], readonly [number, number]];
}

const preparedBuildingsWeakCache = new WeakMap<StreetLayoutScene, PreparedStreetBuildings>();

function collectStoredStreetBuildings(layout: StreetLayoutScene): StreetBuildingFootprint[] {
  const out: StreetBuildingFootprint[] = [];
  for (let i = 0; i < layout.blocks.length; i += 1) {
    const bList = layout.blocks[i].buildings;
    for (let j = 0; j < bList.length; j += 1) {
      if (bList[j].polygon.length >= 3) out.push(bList[j]);
    }
  }
  const suburbs = layout.suburbZones;
  if (suburbs) {
    for (let i = 0; i < suburbs.length; i += 1) {
      const bList = suburbs[i].buildings;
      for (let j = 0; j < bList.length; j += 1) {
        if (bList[j].polygon.length >= 3) out.push(bList[j]);
      }
    }
  }
  return out;
}

/**
 * Resolves, sorts by `heightTier` (`1 -> 2 -> 3`), and caches flat bboxes + 2.5D pitched
 * roof facets for all buildings in a `StreetLayoutScene`. Uses deterministic
 * `synthesizeFineUrbanBuildings(layout)` when `fineBuildingSeed` is present and
 * gracefully falls back to `layout.blocks` + `layout.suburbZones` otherwise.
 */
function getPreparedStreetBuildings(layout: StreetLayoutScene): PreparedStreetBuildings {
  const cached = preparedBuildingsWeakCache.get(layout);
  if (cached) return cached;

  let source: StreetBuildingFootprint[] = [];
  if (typeof layout.fineBuildingSeed === 'string' && layout.fineBuildingSeed.length > 0) {
    const synthesized = synthesizeFineUrbanBuildings(layout, layout.fineBuildingSeed);
    if (synthesized && synthesized.buildings.length > 0) {
      source = synthesized.buildings;
    }
  }
  if (source.length === 0) {
    source = collectStoredStreetBuildings(layout);
  }

  // Partition into height tiers 1 -> 2 -> 3 in O(N) without O(N log N) comparison overhead
  const tier1: StreetBuildingFootprint[] = [];
  const tier2: StreetBuildingFootprint[] = [];
  const tier3: StreetBuildingFootprint[] = [];
  for (let i = 0; i < source.length; i += 1) {
    const b = source[i];
    if (b.polygon.length < 3) continue;
    const t = b.heightTier ?? 1;
    if (t === 3) tier3.push(b);
    else if (t === 2) tier2.push(b);
    else tier1.push(b);
  }

  const total = tier1.length + tier2.length + tier3.length;
  const buildings = new Array<StreetBuildingFootprint>(total);
  let cursor = 0;
  const t1Start = cursor;
  for (let i = 0; i < tier1.length; i += 1) buildings[cursor++] = tier1[i];
  const t1End = cursor;
  const t2Start = cursor;
  for (let i = 0; i < tier2.length; i += 1) buildings[cursor++] = tier2[i];
  const t2End = cursor;
  const t3Start = cursor;
  for (let i = 0; i < tier3.length; i += 1) buildings[cursor++] = tier3[i];
  const t3End = cursor;

  const bboxes = new Float32Array(total * 4);
  const facets = new Array<PitchedRoofFacetGeometry>(total);
  const jitteredPolys = new Array<Vec2[]>(total);
  const roofUnitScale = resolveLayoutUnitScale(layout);
  const roofJitterAmp = clampVal(0.22 * roofUnitScale, 0.08, 0.28);

  for (let i = 0; i < total; i += 1) {
    const b = buildings[i];
    const poly = b.polygon;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let k = 0; k < poly.length; k += 1) {
      const px = poly[k][0];
      const py = poly[k][1];
      if (px < minX) minX = px;
      if (py < minY) minY = py;
      if (px > maxX) maxX = px;
      if (py > maxY) maxY = py;
    }
    const base = i * 4;
    bboxes[base] = minX;
    bboxes[base + 1] = minY;
    bboxes[base + 2] = maxX;
    bboxes[base + 3] = maxY;
    facets[i] = computePitchedRoofFacets(poly, b.ridgeAngle);
    // Subtle deterministic hand-inked wobble per building (precomputed once in WeakMap = 0ms/frame!)
    jitteredPolys[i] = jitterClosedRing(poly, b.id || `b_${i}`, roofJitterAmp, 24);
  }

  const prepared: PreparedStreetBuildings = {
    buildings,
    jitteredPolys,
    bboxes,
    facets,
    tierRanges: [
      [t1Start, t1End],
      [t2Start, t2End],
      [t3Start, t3End],
    ],
  };
  preparedBuildingsWeakCache.set(layout, prepared);
  return prepared;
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
      torchGlow: 'rgba(251, 176, 64, 0.2)',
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
      dirtBed: '#383226',
      dirtVerge: 'rgba(198, 174, 128, 0.42)',
      railBallast: '#1e2634',
      railColor: '#c2a062',
      railTieColor: '#7a633d',
      wallShadow: 'rgba(4, 7, 14, 0.62)',
      wallOuter: '#0e141f',
      wallCore: '#6b5346',
      wallCrest: '#c8a566',
      towerFill: '#7a5d4b',
      towerStroke: '#d4b375',
      innerWallOuter: '#0a0f18',
      innerWallCore: '#7a5846',
      innerWallCrest: '#d8b778',
      innerTowerFill: '#876550',
      innerTowerStroke: '#e0c48a',
      palaceWallOuter: '#141118',
      palaceWallCore: '#7c4c40',
      palaceWallCrest: '#e2c484',
      palaceTowerFill: '#8f5848',
      palaceTowerStroke: '#e8d09a',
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
      waterFill: '#8ac0de',
      waterShallow: '#b4d8ec',
      waterStroke: '#34749d',
      waterCurrent: 'rgba(255, 255, 255, 0.42)',
      moatFill: '#84bcdb',
      moatShallow: '#b7dced',
      moatStroke: '#33729b',
      moatShimmer: 'rgba(255, 255, 255, 0.52)',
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
      parkTreeFill: '#78b073',
      parkTreeStroke: '#3c6e44',
      treeShadow: 'rgba(15, 23, 42, 0.16)',
      treeCanopyDark: '#5b945a',
      treeCanopyMid: '#76b072',
      treeCanopyLight: '#97ca8d',
      treeAvenueFill: '#6aa66a',
      treeStroke: '#35613d',
      stallStripeAlt: '#ffffff',
      stallStroke: '#475569',
      buildingShadow: 'rgba(15, 23, 42, 0.17)',
      buildingStroke: '#475569',
      buildingRidge: 'rgba(255, 255, 255, 0.44)',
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
      innerWallOuter: '#1e293b',
      innerWallCore: '#b6c4d4',
      innerWallCrest: '#475569',
      innerTowerFill: '#7c8fa6',
      innerTowerStroke: '#0f172a',
      palaceWallOuter: '#4a3d36',
      palaceWallCore: '#8e6357',
      palaceWallCrest: '#b59863',
      palaceTowerFill: '#a17669',
      palaceTowerStroke: '#665043',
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

  // Default: parchment-fantasy (Braun & Hogenberg 1572 Paris aged copperplate watercolor!)
  const defaultGround = isRural ? '#e7dab9' : '#ede2c6';
  return {
    ground: layout?.groundTint ? safeColor(layout.groundTint, defaultGround) : defaultGround,
    outerMeadow: '#e2d4b1',
    farmFills: ['#dfd4b3', '#cad0aa', '#d1cfb0', '#d9c9a6', '#c1caa3', '#d7cfa8'],
    farmFurrow: 'rgba(96, 78, 50, 0.24)',
    farmBorder: 'rgba(92, 74, 48, 0.38)',
    microContourMinor: 'rgba(116, 88, 52, 0.22)',
    microContourIndex: 'rgba(94, 68, 38, 0.34)',
    suburbFill: 'rgba(228, 214, 184, 0.86)',
    suburbStroke: 'rgba(104, 78, 48, 0.34)',
    waterFill: '#8eaeb6',
    waterShallow: '#a9c3c8',
    waterStroke: '#3d5860',
    waterCurrent: 'rgba(42, 66, 76, 0.34)',
    moatFill: '#88a6ae',
    moatShallow: '#a4bec3',
    moatStroke: '#3c555e',
    moatShimmer: 'rgba(42, 66, 76, 0.36)',
    pierFill: '#96704b',
    pierStroke: '#4a311c',
    pierPlank: 'rgba(58, 37, 19, 0.4)',
    sailHull: '#6e4727',
    sailHullStroke: '#3b2412',
    sailCanvas: '#f4ead2',
    sailCanvasStroke: '#5d422a',
    sailWake: 'rgba(42, 66, 76, 0.32)',
    bridgeDeck: '#e2d4b5',
    bridgeParapet: '#4b3420',
    bridgeShadow: 'rgba(52, 34, 18, 0.26)',
    blockFills: {
      core: '#e2d2b0',
      commercial: '#e1d1b1',
      residential: '#e6d8ba',
      workshop: '#dad0b6',
      farm: '#d2cfb0',
      dock: '#d5c7ab',
      plaza: '#dcd0b0',
      park: '#bcc899',
    },
    blockStroke: 'rgba(98, 72, 42, 0.32)',
    parkTreeFill: '#859862',
    parkTreeStroke: '#3f5030',
    treeShadow: 'rgba(58, 39, 20, 0.24)',
    treeCanopyDark: '#5b7042',
    treeCanopyMid: '#798f58',
    treeCanopyLight: '#9caf76',
    treeAvenueFill: '#728852',
    treeStroke: '#3b4c2d',
    stallStripeAlt: '#f4ead2',
    stallStroke: '#47301d',
    buildingShadow: 'rgba(60, 38, 20, 0.28)',
    buildingStroke: '#432c1b',
    buildingRidge: 'rgba(248, 236, 208, 0.44)',
    roofByTier: {
      1: '#b5825a',
      2: '#a46444',
      3: '#8e4536',
    },
    roofWorkshop: '#7f6d5c',
    roofDock: '#866c51',
    arterialCasing: '#6c5035',
    arterialFill: '#f2e6cb',
    streetCasing: '#83674a',
    streetFill: '#ece0c2',
    alleyCasing: '#9c8263',
    alleyFill: '#e6d8b9',
    dirtBed: '#d5be90',
    dirtVerge: '#7b5f3a',
    railBallast: '#d2c3a7',
    railColor: '#402c1c',
    railTieColor: '#6d5034',
    wallShadow: 'rgba(48, 31, 16, 0.32)',
    wallOuter: '#40291a',
    wallCore: '#a85d4b',
    wallCrest: '#c9a87c',
    towerFill: '#b0715d',
    towerStroke: '#3d2718',
    innerWallOuter: '#382417',
    innerWallCore: '#975241',
    innerWallCrest: '#bfa074',
    innerTowerFill: '#a1624e',
    innerTowerStroke: '#342014',
    palaceWallOuter: '#3b261b',
    palaceWallCore: '#88493b',
    palaceWallCrest: '#b89860',
    palaceTowerFill: '#9a5b48',
    palaceTowerStroke: '#462c1f',
    gateFill: '#efe3c8',
    gateStroke: '#432c1a',
    railGateAccent: '#382416',
    harborGateAccent: '#3c5a66',
    terraceOuterBackdrop: '#d9ccb0',
    terraceLowerShadowFill: 'rgba(110, 88, 58, 0.22)',
    terraceLowerShadowStroke: 'rgba(90, 68, 42, 0.42)',
    terraceCliffShadow: 'rgba(50, 32, 16, 0.36)',
    terraceSlopeFill: '#c7b596',
    terraceSlopeHachure: 'rgba(78, 54, 30, 0.46)',
    terraceRimHighlight: '#f4ead2',
    terraceRimShadow: '#4a331d',
    torchGlow: 'rgba(206, 146, 58, 0.16)',
    landmarkCourtyardFill: '#dfd1b0',
    landmarkCourtyardStroke: '#664a2f',
    landmarkLabelFill: '#29180b',
    landmarkLabelHalo: 'rgba(246, 237, 214, 0.96)',
    leaderLineStroke: '#4f351e',
    leaderLineHalo: 'rgba(246, 237, 214, 0.94)',
    districtLabelFill: 'rgba(70, 44, 24, 0.86)',
    districtLabelHalo: 'rgba(244, 233, 206, 0.94)',
    streetLabelFill: '#3e2816',
    streetLabelHalo: 'rgba(245, 235, 210, 0.94)',
    verticalLinkBg: '#f2e8ce',
    verticalLinkStroke: '#4e351e',
    verticalLinkText: '#29180b',
    verticalLinkAccent: '#8c532c',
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

  const gapRadius = Math.max(3.6, thickness * 1.55);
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

function splitPolylineByGates(
  polyline: readonly Vec2[],
  gates: readonly StreetWallGate[],
  thickness: number,
): Vec2[][] {
  if (polyline.length < 2) return [];
  if (!gates || gates.length === 0) {
    return [polyline.map((p) => [p[0], p[1]] as Vec2)];
  }

  const gapRadius = Math.max(3.6, thickness * 1.55);
  const gapRadiusSq = gapRadius * gapRadius;
  const polylines: Vec2[][] = [];
  let current: Vec2[] = [];

  const flushCurrent = (): void => {
    if (current.length >= 2) {
      polylines.push(current);
    }
    current = [];
  };

  for (let i = 0; i + 1 < polyline.length; i += 1) {
    const a = polyline[i];
    const b = polyline[i + 1];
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
  return polylines;
}

function resolveWallDrawSegments(
  wall: StreetWallRing,
  thickness: number,
): Vec2[][] {
  if (Array.isArray(wall.segments) && wall.segments.length > 0) {
    const out: Vec2[][] = [];
    for (let i = 0; i < wall.segments.length; i += 1) {
      const seg = wall.segments[i];
      if (!Array.isArray(seg) || seg.length < 2) continue;
      const split = splitPolylineByGates(seg, wall.gates, thickness);
      for (let k = 0; k < split.length; k += 1) {
        if (split[k].length >= 2) out.push(split[k]);
      }
    }
    if (out.length > 0) return out;
  }
  return splitWallRingByGates(wall.outerRing, wall.gates, thickness);
}

interface WallCourtyardThemeColors {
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

function resolvePhase11SurfacePalette(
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
  // Parchment-fantasy (Paris 1572 / Nördlingen warm atlas look)
  return {
    stoneFill: '#ece1c8',
    stoneStroke: 'rgba(118, 92, 58, 0.28)',
    gardenFill: '#c8d6a8',
    gardenStroke: 'rgba(79, 106, 62, 0.34)',
    gardenPath: 'rgba(241, 232, 206, 0.82)',
    shrubFill: '#8ca36a',
    embankmentShadow: 'rgba(62, 42, 22, 0.24)',
    embankmentStone: '#cbbba0',
    embankmentRim: '#6b5137',
    monumentalDeck: '#f4ede0',
    monumentalDeckSeam: 'rgba(112, 86, 56, 0.28)',
    monumentalParapet: '#5c432b',
    monumentalShadow: 'rgba(46, 30, 16, 0.34)',
    monumentalPier: '#d6c8b0',
    monumentalLabelFill: '#2f1e10',
    monumentalLabelHalo: 'rgba(252, 248, 238, 0.96)',
  };
}

/**
 * Selects spaced corner bastion tower positions along the city wall ring,
 * keeping clear of gate openings.
 */
function selectWallBastionPoints(
  outerRing: readonly Vec2[],
  gates: readonly StreetWallGate[],
  thickness: number,
  unitScale = 1,
): Vec2[] {
  const ring = normalizeClosedRing(outerRing);
  if (ring.length < 3) return [];

  const gateClearance = Math.max(20 * unitScale, thickness * 2.3);
  const minTowerSpacing = Math.max(20, 54 * unitScale);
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
  return resolveRingAwareRoofColor(building, theme, palette.isUnderworld, palette, safeColor);
}

function resolveBuildingShadowOffset(
  heightTier: 1 | 2 | 3 | undefined,
  unitScale = 1,
): [number, number] {
  if (heightTier === 3) return [4.8 * unitScale, 5.3 * unitScale];
  if (heightTier === 2) return [3.3 * unitScale, 3.7 * unitScale];
  return [2.0 * unitScale, 2.4 * unitScale];
}

function isPolyNearClip(poly: readonly Vec2[], clip: BBox, pad: number): boolean {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < poly.length; i += 1) {
    const x = poly[i][0];
    const y = poly[i][1];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return !(
    maxX < clip[0] - pad ||
    minX > clip[2] + pad ||
    maxY < clip[1] - pad ||
    minY > clip[3] + pad
  );
}

function isPointNearClip(pt: Vec2, clip: BBox, pad: number): boolean {
  return (
    pt[0] >= clip[0] - pad &&
    pt[0] <= clip[2] + pad &&
    pt[1] >= clip[1] - pad &&
    pt[1] <= clip[3] + pad
  );
}

function resolveMoatRings(
  wall: StreetWallRing,
  unitScale = 1,
): { outer: Vec2[]; inner: Vec2[] } | null {
  if (!wall.hasMoat) return null;
  const thickness = Math.max(1.8 * unitScale + 1.1, wall.thickness || 7);
  const rawOuter =
    wall.moatOuterRing && wall.moatOuterRing.length >= 3
      ? wall.moatOuterRing
      : expandRingOutward(wall.outerRing, thickness * 0.85 + 15 * unitScale);
  const rawInner =
    wall.moatInnerRing && wall.moatInnerRing.length >= 3
      ? wall.moatInnerRing
      : expandRingOutward(wall.outerRing, thickness * 0.7);
  const outer = orientRingForNonZero(rawOuter, true);
  const inner = orientRingForNonZero(rawInner, false);
  if (outer.length < 3 || inner.length < 3) return null;
  return { outer, inner };
}

interface WallRoleStyle {
  outer: string;
  core: string;
  crest: string;
  towerFill: string;
  towerStroke: string;
  thicknessMult: number;
  isPalace: boolean;
  isInner: boolean;
}

function resolveWallRoleStyle(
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

// Muted aged copperplate watercolor pigments for architectural complexes (zero bright plastic app colors!)
const LANDMARK_CATEGORY_FALLBACK_STYLE: Record<CityLandmarkCategory, LandmarkVisualStyle> = {
  palace: {
    roof: '#8f4a3c',
    wingRoof: '#7b3e33',
    accent: '#9c7d46',
    courtyard: '#e5d8bc',
  },
  alchemy_guild: {
    roof: '#5d5364',
    wingRoof: '#4d4454',
    accent: '#5d736e',
    courtyard: '#dcd2c0',
  },
  adventurer_guild: {
    roof: '#844e38',
    wingRoof: '#70412f',
    accent: '#8f6537',
    courtyard: '#e0d2b6',
  },
  inn: {
    roof: '#a36442',
    wingRoof: '#8f5638',
    accent: '#9e743c',
    courtyard: '#e4d6b8',
  },
  tavern: {
    roof: '#99573a',
    wingRoof: '#844a30',
    accent: '#946234',
    courtyard: '#e0d0b2',
  },
  cathedral: {
    roof: '#5a6369',
    wingRoof: '#4c545a',
    accent: '#9c834c',
    courtyard: '#e3dbc6',
  },
  academy: {
    roof: '#4e5d6a',
    wingRoof: '#414e5a',
    accent: '#6a7882',
    courtyard: '#dcd8c6',
  },
  market: {
    roof: '#9e5c47',
    wingRoof: '#947448',
    accent: '#8f493c',
    courtyard: '#e6d8b9',
  },
  smith: {
    roof: '#59423a',
    wingRoof: '#4b3831',
    accent: '#8c4435',
    courtyard: '#d4c6b0',
  },
  library: {
    roof: '#4f6259',
    wingRoof: '#42524a',
    accent: '#637368',
    courtyard: '#dcd9c4',
  },
  harbor: {
    roof: '#6d5c4a',
    wingRoof: '#5c4d3e',
    accent: '#4d6770',
    courtyard: '#d5c7ae',
  },
  black_market: {
    roof: '#4f434f',
    wingRoof: '#413741',
    accent: '#6c5864',
    courtyard: '#cfc3b4',
  },
  guardhouse: {
    roof: '#5b5a55',
    wingRoof: '#4c4b47',
    accent: '#6e6456',
    courtyard: '#d8ceb9',
  },
  hospital: {
    roof: '#a69e8a',
    wingRoof: '#948c7a',
    accent: '#63785a',
    courtyard: '#e4deca',
  },
  station: {
    roof: '#565c61',
    wingRoof: '#494e53',
    accent: '#5c6f78',
    courtyard: '#d7d1c0',
  },
  custom: {
    roof: '#8e5d40',
    wingRoof: '#7a4f36',
    accent: '#8f6938',
    courtyard: '#dfd2b5',
  },
};

function resolveLandmarkColors(
  lm: RenderedCityLandmark,
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
): LandmarkVisualStyle {
  const base = LANDMARK_CATEGORY_FALLBACK_STYLE[lm.category] ?? LANDMARK_CATEGORY_FALLBACK_STYLE.custom;
  const rawAccent = safeColor(lm.accentColor, base.accent);
  const rawRoof = safeColor(lm.roofColor, base.roof);

  if (palette.isUnderworld || theme.isDark) {
    return {
      roof: rawRoof,
      wingRoof: base.wingRoof,
      accent: base.accent,
      courtyard: palette.landmarkCourtyardFill,
    };
  }
  if (theme.id === 'tracing-overlay') {
    return {
      roof: rawRoof,
      wingRoof: base.wingRoof,
      accent: rawAccent,
      courtyard: palette.landmarkCourtyardFill,
    };
  }
  return {
    roof: base.roof,
    wingRoof: base.wingRoof,
    accent: base.accent,
    courtyard: base.courtyard,
  };
}

function landmarkSizeOrder(size: CityLandmarkSize): number {
  if (size === 'monumental') return 4;
  if (size === 'large') return 3;
  if (size === 'medium') return 2;
  return 1;
}

function landmarkShadowOffset(size: CityLandmarkSize, unitScale = 1): [number, number] {
  const s = Math.max(0.55, unitScale);
  if (size === 'monumental') return [7.0 * s, 7.8 * s];
  if (size === 'large') return [5.5 * s, 6.2 * s];
  if (size === 'medium') return [4.2 * s, 4.8 * s];
  return [3.2 * s, 3.6 * s];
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

function computeRotatedBox(
  center: Vec2,
  w: number,
  h: number,
  angleRad: number,
  scaleComp = 1,
): BBox {
  const cos = Math.abs(Math.cos(angleRad));
  const sin = Math.abs(Math.sin(angleRad));
  const halfW = (w * cos + h * sin) * 0.5 + 3 * scaleComp;
  const halfH = (w * sin + h * cos) * 0.5 + 2.5 * scaleComp;
  return [center[0] - halfW, center[1] - halfH, center[0] + halfW, center[1] + halfH];
}

/**
 * Computes upright tangent-aligned placements for named street segments (`street.name`),
 * prioritizing `isLandmarkStreet === true` while avoiding overlap with landmark titles
 * and badges. Shared between Canvas 2D and SVG export.
 */
function streetLabelKindRank(kind: StreetSegment['kind']): number {
  if (kind === 'arterial') return 3;
  if (kind === 'street') return 2;
  if (kind === 'alley') return 1;
  return 0;
}

export function computeStreetLabelPlacements(
  streets: readonly StreetSegment[],
  obstacleBoxes: readonly BBox[] = [],
  landmarkCenters: readonly Vec2[] = [],
  scaleComp = 1,
  obstacleField: LabelObstacleField = EMPTY_LABEL_OBSTACLE_FIELD,
): StreetLabelPlacement[] {
  const named = streets.filter(
    (s) =>
      typeof s.name === 'string' &&
      s.name.trim().length > 0 &&
      s.points.length >= 2 &&
      !isElevatedMonumentalStreet(s),
  );
  if (named.length === 0) return [];

  // Priority: landmark avenues -> major arterials -> streets -> alleys (wider first, id tiebreak)
  const sorted = [...named].sort((a, b) => {
    const la = a.isLandmarkStreet ? 1 : 0;
    const lb = b.isLandmarkStreet ? 1 : 0;
    if (lb !== la) return lb - la;
    const ka = streetLabelKindRank(a.kind);
    const kb = streetLabelKindRank(b.kind);
    if (kb !== ka) return kb - ka;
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
      1.4,
      (isLandmark ? 10.6 : 9.4) * scaleComp,
    );
    const estW = estimateTextWidth(cleanName, fontSize, false, 0.35 * scaleComp);
    const estH = fontSize * 1.22;
    // Minor lanes too short to carry their own name are dropped rather than overhanging into soup
    if (!isLandmark && estW > totalLen * 1.1) continue;
    const tangentHalfWindow = Math.min(18, Math.max(6, totalLen * 0.14));

    const ratios = [0.5, 0.38, 0.62, 0.28, 0.72, 0.44, 0.56, 0.2, 0.8, 0.33, 0.67];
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
      const nudgeDist = Math.max(8.5 * scaleComp, seg.width * 0.5 + fontSize * 0.55);

      // Small probes along the street normal (on-road first, then clear verge bands)
      const offsets = [0, -nudgeDist, nudgeDist, -nudgeDist * 1.8, nudgeDist * 1.8];
      for (let oi = 0; oi < offsets.length; oi += 1) {
        const off = offsets[oi];
        const candPos: Vec2 = [pos[0] + nx * off, pos[1] + ny * off];
        const box = computeRotatedBox(candPos, estW, estH, angleRad, scaleComp);
        const oriented: OrientedLabelBox = {
          center: candPos,
          halfW: estW * 0.5 + 2.5 * scaleComp,
          halfH: estH * 0.5 + 1.8 * scaleComp,
          angle: angleRad,
        };

        let penalty = Math.abs(off) * 0.4;
        // Hard collisions: other labels / badges, wall strokes, monumental roofs
        let hardCollided = false;
        for (let b = 0; b < usedBoxes.length; b += 1) {
          if (boxesOverlap(box, usedBoxes[b])) {
            hardCollided = true;
            penalty += boxOverlapArea(box, usedBoxes[b]) + 80;
          }
        }
        if (orientedLabelHitsWall(obstacleField, oriented, 2.4 * scaleComp)) {
          hardCollided = true;
          penalty += 160;
        }
        if (orientedLabelHitsBridge(obstacleField, oriented, 2.8 * scaleComp)) {
          hardCollided = true;
          penalty += 180;
        }
        if (orientedLabelHitsWater(obstacleField, oriented, 2.0 * scaleComp)) {
          hardCollided = true;
          penalty += 160;
        }
        const roofHits = orientedLabelRoofHits(obstacleField, oriented, 1.4 * scaleComp);
        if (roofHits > 0) {
          hardCollided = true;
          penalty += 120 * roofHits;
        }
        // Soft collision: too close to a landmark badge center
        let softCollided = false;
        const lmClearance = 22 * scaleComp;
        for (let lc = 0; lc < landmarkCenters.length; lc += 1) {
          const d = Math.hypot(
            candPos[0] - landmarkCenters[lc][0],
            candPos[1] - landmarkCenters[lc][1],
          );
          if (d < lmClearance) {
            softCollided = true;
            penalty += (lmClearance - d) * 18;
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

        if (!hardCollided && !softCollided) {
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
      usedBoxes.push(inflateLabelBox(finalPlacement.box, 1.2 * scaleComp));
      seenNames.add(nameKey);
      placements.push(finalPlacement);
    }
  }

  return placements;
}

function inflateLabelBox(box: BBox, pad: number): BBox {
  return [box[0] - pad, box[1] - pad, box[2] + pad, box[3] + pad];
}
/* -------------------------------------------------------------------------- */
/* Vertical Link Helpers (Shared Canvas 2D + Headless SVG)                    */
/* -------------------------------------------------------------------------- */

function resolveVerticalLinkColor(
  kind: StreetVerticalLink['kind'],
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
): string {
  if (kind === 'portal') return theme.isDark || palette.isUnderworld ? '#c8a566' : '#6c4d5b';
  if (kind === 'elevator') return theme.isDark || palette.isUnderworld ? '#9bb0bd' : '#43606e';
  if (kind === 'ramp') return theme.isDark || palette.isUnderworld ? '#9ab08e' : '#4f6448';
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
  /** Current viewport zoom scale (`0.25`..`16`), used for smart building LOD & crisp vector strokes. */
  viewportScale?: number;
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
  unitScale = 1,
): void {
  if (seg.points.length < 2) return;
  const smoothed = smoothRoutePolyline(seg.points, 4);
  const gauge = Math.max(1.4, Math.min(7.5, seg.width * 0.72));
  const railW = Math.max(0.32, Math.min(1.15, 1.05 * unitScale) * scaleComp);

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // Ballast bed
  ctx.strokeStyle = palette.railBallast;
  ctx.globalAlpha = 0.85;
  ctx.lineWidth = gauge + Math.max(1.2, 4.0 * unitScale);
  ctx.beginPath();
  traceLine(ctx, smoothed);
  ctx.stroke();

  // Ties / sleepers
  ctx.globalAlpha = 0.92;
  if (theme.id === 'modern-atlas' && !palette.isUnderworld) {
    ctx.strokeStyle = palette.railColor;
    ctx.lineWidth = Math.max(1.1, gauge * 0.65);
    ctx.beginPath();
    traceLine(ctx, smoothed);
    ctx.stroke();

    ctx.strokeStyle = palette.railTieColor;
    ctx.lineWidth = Math.max(0.55, gauge * 0.36);
    ctx.setLineDash([Math.max(2.2, 6 * unitScale), Math.max(2.2, 6 * unitScale)]);
    ctx.lineCap = 'butt';
    ctx.beginPath();
    traceLine(ctx, smoothed);
    ctx.stroke();
    ctx.setLineDash([]);
  } else {
    const tieSpacing = Math.max(2.4, gauge * 2.0);
    const tieHalf = gauge * 0.9;
    const ties = sampleRouteAlongArc(smoothed, tieSpacing, tieSpacing * 0.5);
    ctx.strokeStyle = palette.railTieColor;
    ctx.lineWidth = Math.max(0.28, railW * 0.92);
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
  unitScale = 1,
): void {
  const [x, y] = bridge.position;
  const dims = computeBridgeDimensions(bridge, unitScale);
  const { halfLen, halfW, wingOut, wingDrop } = dims;
  const shX = Math.max(0.55, Math.min(2.0 * unitScale, halfW * 0.48));
  const shY = Math.max(0.65, Math.min(2.3 * unitScale, halfW * 0.56));
  const parapetW = Math.max(0.32, Math.min(halfW * 0.34, 1.35 * Math.min(unitScale, scaleComp)));

  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(bridge.angle);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // Subtle drop shadow cast onto water strictly beneath the slim bridge span
  ctx.fillStyle = palette.bridgeShadow;
  ctx.fillRect(-halfLen + shX, -halfW + shY, halfLen * 2, halfW * 2);

  // Crisp narrow stone bridge deck
  ctx.fillStyle = palette.bridgeDeck;
  ctx.fillRect(-halfLen, -halfW, halfLen * 2, halfW * 2);

  // Subtle central stone arch rib line hinting at vaulted masonry span
  ctx.strokeStyle = palette.bridgeParapet;
  ctx.globalAlpha = 0.24;
  ctx.lineWidth = Math.max(0.24, parapetW * 0.65);
  ctx.beginPath();
  ctx.moveTo(0, -halfW);
  ctx.lineTo(0, halfW);
  ctx.stroke();
  ctx.globalAlpha = 1;

  // Thin stone parapets with delicate splayed wing-wall abutments
  ctx.strokeStyle = palette.bridgeParapet;
  ctx.lineWidth = parapetW;
  ctx.beginPath();
  ctx.moveTo(-halfLen - wingOut, -halfW - wingDrop);
  ctx.lineTo(-halfLen, -halfW);
  ctx.lineTo(halfLen, -halfW);
  ctx.lineTo(halfLen + wingOut, -halfW - wingDrop);
  ctx.moveTo(-halfLen - wingOut, halfW + wingDrop);
  ctx.lineTo(-halfLen, halfW);
  ctx.lineTo(halfLen, halfW);
  ctx.lineTo(halfLen + wingOut, halfW + wingDrop);
  ctx.stroke();

  ctx.restore();
}

function drawMoatRingCanvas(
  ctx: CanvasRenderingContext2D,
  wall: StreetWallRing,
  palette: StreetLayoutPalette,
  scaleComp: number,
  unitScale = 1,
): void {
  const moat = resolveMoatRings(wall, unitScale);
  if (!moat) return;
  const wobbleAmp = clampVal(0.45 * unitScale, 0.2, 0.55);
  const outerJ = jitterClosedRing(moat.outer, `moat_o_${wall.outerRing.length}`, wobbleAmp, 16);
  const innerJ = jitterClosedRing(moat.inner, `moat_i_${wall.outerRing.length}`, wobbleAmp, 16);
  // Preserve winding strictly for `'nonzero'` annular fill (CW outer + CCW inner hole)
  const outer = orientRingForNonZero(outerJ, true);
  const inner = orientRingForNonZero(innerJ, false);
  if (outer.length < 3 || inner.length < 3) return;

  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  // Soft outer shallow bank wash
  ctx.beginPath();
  tracePoly(ctx, outer);
  ctx.strokeStyle = palette.moatShallow;
  ctx.lineWidth = Math.max(1.4, 4.2 * unitScale);
  ctx.globalAlpha = 0.45;
  ctx.stroke();

  // Strictly `'nonzero'` annular moat water fill (CW outer + CCW inner hole)
  ctx.globalAlpha = 1;
  ctx.beginPath();
  tracePoly(ctx, outer);
  tracePoly(ctx, inner);
  ctx.fillStyle = palette.moatFill;
  ctx.fill('nonzero');

  // Clipped copperplate bank watercolor darkening + parallel contour ripple hatching inside the moat!
  ctx.save();
  ctx.beginPath();
  tracePoly(ctx, outer);
  tracePoly(ctx, inner);
  ctx.clip('nonzero');

  // Bank watercolor darkening wash
  ctx.strokeStyle = palette.moatStroke;
  ctx.globalAlpha = 0.22;
  ctx.lineWidth = Math.max(2.6, 8.2 * unitScale);
  ctx.beginPath();
  tracePoly(ctx, outer);
  tracePoly(ctx, inner);
  ctx.stroke();

  // Fine parallel copperplate wave/ripple contour lines running along both moat walls
  ctx.strokeStyle = palette.moatShimmer;
  const rippleLW = Math.max(0.32, 0.85 * Math.min(unitScale, scaleComp));
  const rippleOffsets = [2.8, 6.2, 9.8];
  for (let ri = 0; ri < rippleOffsets.length; ri += 1) {
    ctx.globalAlpha = ri === 0 ? 0.56 : ri === 1 ? 0.38 : 0.24;
    ctx.lineWidth = rippleLW;
    ctx.setLineDash([
      Math.max(4, (11 + ri * 4) * unitScale),
      Math.max(2.8, (5.5 + ri * 3) * unitScale),
    ]);
    ctx.lineDashOffset = ri * 5.2 * unitScale;
    ctx.beginPath();
    tracePoly(ctx, outer);
    tracePoly(ctx, inner);
    ctx.stroke();
    // Draw at offset width band
    ctx.lineWidth = Math.max(0.35, rippleOffsets[ri] * unitScale);
    ctx.globalAlpha = 0.08;
    ctx.stroke();
  }
  ctx.setLineDash([]);
  ctx.restore();

  // Crisp sepia-slate outer & inner stone retaining bank outlines
  ctx.strokeStyle = palette.moatStroke;
  ctx.lineWidth = Math.max(0.45, 1.3 * Math.min(unitScale, scaleComp));
  ctx.beginPath();
  tracePoly(ctx, outer);
  tracePoly(ctx, inner);
  ctx.stroke();

  ctx.restore();
}

function drawMoatGateCausewayCanvas(
  ctx: CanvasRenderingContext2D,
  wall: StreetWallRing,
  palette: StreetLayoutPalette,
  scaleComp: number,
  unitScale = 1,
): void {
  if (!wall.hasMoat || !wall.gates || wall.gates.length === 0) return;
  const [wcx, wcy] = computePolygonCentroid(wall.outerRing);
  const thickness = Math.max(1.8 * unitScale + 1.1, wall.thickness || 7);

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  for (let i = 0; i < wall.gates.length; i += 1) {
    const gate = wall.gates[i];
    const [gx, gy] = gate.position;
    const dot = Math.cos(gate.angle) * (gx - wcx) + Math.sin(gate.angle) * (gy - wcy);
    const outSign = dot >= 0 ? 1 : -1;
    const spanLen = Math.max(7, Math.max(18 * unitScale, thickness * 2.4));
    const halfW = Math.max(2.4, Math.max(6.2 * unitScale, thickness * 0.78));
    const shiftX = outSign * (thickness * 0.55 + spanLen * 0.5);
    const shX = 1.6 * unitScale;
    const shY = 2.0 * unitScale;

    ctx.save();
    ctx.translate(gx, gy);
    ctx.rotate(gate.angle);

    ctx.fillStyle = palette.bridgeShadow;
    ctx.fillRect(shiftX - spanLen * 0.5 + shX, -halfW + shY, spanLen, halfW * 2);

    ctx.fillStyle = palette.bridgeDeck;
    ctx.fillRect(shiftX - spanLen * 0.5, -halfW, spanLen, halfW * 2);

    ctx.strokeStyle = palette.bridgeParapet;
    ctx.lineWidth = Math.max(0.38, 1.4 * Math.min(unitScale, scaleComp));
    ctx.beginPath();
    ctx.moveTo(shiftX - spanLen * 0.5, -halfW);
    ctx.lineTo(shiftX + spanLen * 0.5, -halfW);
    ctx.moveTo(shiftX - spanLen * 0.5, halfW);
    ctx.lineTo(shiftX + spanLen * 0.5, halfW);
    ctx.stroke();

    ctx.restore();
  }

  ctx.restore();
}

function drawDockedSailboatsCanvas(
  ctx: CanvasRenderingContext2D,
  boats: readonly DockedSailboat[],
  palette: StreetLayoutPalette,
  scaleComp: number,
): void {
  if (boats.length === 0) return;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  for (let i = 0; i < boats.length; i += 1) {
    const boat = boats[i];
    const halfL = boat.length * 0.5;
    const halfB = boat.beam * 0.5;

    ctx.save();
    ctx.translate(boat.position[0], boat.position[1]);
    ctx.rotate(boat.angle);

    // Subtle water wake / ripple halo
    ctx.strokeStyle = palette.sailWake;
    ctx.lineWidth = Math.max(0.75, 0.9 * scaleComp);
    ctx.beginPath();
    ctx.ellipse(0, 0, halfL + 1.8, halfB + 1.4, 0, 0, Math.PI * 2);
    ctx.stroke();

    // Soft hull shadow
    ctx.fillStyle = palette.bridgeShadow;
    ctx.beginPath();
    ctx.moveTo(halfL + 1.2, 1.4);
    ctx.quadraticCurveTo(halfL * 0.2 + 1.2, -halfB + 1.4, -halfL + 1.2, -halfB * 0.72 + 1.4);
    ctx.lineTo(-halfL + 1.2, halfB * 0.72 + 1.4);
    ctx.quadraticCurveTo(halfL * 0.2 + 1.2, halfB + 1.4, halfL + 1.2, 1.4);
    ctx.closePath();
    ctx.fill();

    // Pointed wooden hull
    ctx.fillStyle = palette.sailHull;
    ctx.strokeStyle = palette.sailHullStroke;
    ctx.lineWidth = Math.max(0.7, 0.85 * scaleComp);
    ctx.beginPath();
    ctx.moveTo(halfL, 0);
    ctx.quadraticCurveTo(halfL * 0.2, -halfB, -halfL, -halfB * 0.72);
    ctx.lineTo(-halfL, halfB * 0.72);
    ctx.quadraticCurveTo(halfL * 0.2, halfB, halfL, 0);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    if (boat.hasSail) {
      // Billowing triangular canvas sail
      const sf = boat.sailFlip;
      ctx.fillStyle = palette.sailCanvas;
      ctx.strokeStyle = palette.sailCanvasStroke;
      ctx.lineWidth = Math.max(0.65, 0.8 * scaleComp);
      ctx.beginPath();
      ctx.moveTo(halfL * 0.38, -halfB * 0.1 * sf);
      ctx.quadraticCurveTo(0, halfB * 1.45 * sf, -halfL * 0.52, halfB * 0.28 * sf);
      ctx.lineTo(halfL * 0.1, -halfB * 0.35 * sf);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    } else {
      // Cross thwarts on open cargo skiff
      ctx.strokeStyle = palette.pierPlank;
      ctx.lineWidth = Math.max(0.6, 0.75 * scaleComp);
      ctx.beginPath();
      ctx.moveTo(-halfL * 0.3, -halfB * 0.6);
      ctx.lineTo(-halfL * 0.3, halfB * 0.6);
      ctx.moveTo(halfL * 0.15, -halfB * 0.55);
      ctx.lineTo(halfL * 0.15, halfB * 0.55);
      ctx.stroke();
    }

    // Tiny mast post dot
    ctx.fillStyle = palette.sailHullStroke;
    ctx.beginPath();
    ctx.arc(halfL * 0.08, 0, Math.max(0.85, 1.0 * scaleComp), 0, Math.PI * 2);
    ctx.fill();

    ctx.restore();
  }

  ctx.restore();
}

function drawMarketStallsCanvas(
  ctx: CanvasRenderingContext2D,
  stalls: readonly StreetMarketStall[],
  palette: StreetLayoutPalette,
  scaleComp: number,
  clipBounds?: BBox,
  viewportScale = 1,
): void {
  if (stalls.length === 0) return;
  const safeZoom = Math.max(0.25, Number.isFinite(viewportScale) ? viewportScale : 1);
  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  for (let i = 0; i < stalls.length; i += 1) {
    const st = stalls[i];
    if (clipBounds && !isPointNearClip(st.center, clipBounds, 12)) continue;
    const sw = Math.max(0.55, st.width);
    const sh = Math.max(0.4, st.height);
    const hw = sw * 0.5;
    const hh = sh * 0.5;
    const awning = safeColor(st.awningColor, '#c84b31');
    const shX = Math.min(1.4, sw * 0.2);
    const shY = Math.min(1.6, sh * 0.28);

    ctx.save();
    ctx.translate(st.center[0], st.center[1]);
    ctx.rotate(st.angle);

    // Soft SE stall shadow
    ctx.fillStyle = palette.buildingShadow;
    ctx.fillRect(-hw + shX, -hh + shY, sw, sh);

    // Base canopy fill
    ctx.fillStyle = awning;
    ctx.fillRect(-hw, -hh, sw, sh);

    // Crisp alternating fabric awning stripes
    const stripeCount = sw >= 4.2 ? 5 : 3;
    const stripeW = sw / stripeCount;
    ctx.fillStyle = palette.stallStripeAlt;
    ctx.globalAlpha = 0.86;
    for (let k = 1; k < stripeCount; k += 2) {
      ctx.fillRect(-hw + k * stripeW, -hh, stripeW, sh);
    }
    ctx.globalAlpha = 1;

    // Subtle shaded SE half on pitched tent awning
    ctx.fillStyle = 'rgba(15, 23, 42, 0.14)';
    ctx.fillRect(-hw, 0, sw, hh);

    // Crisp canopy outline & center ridge crease (proportional to true physical width & zoom)
    const borderW = Math.min(
      Math.min(sw, sh) * 0.18,
      Math.max(0.06, (0.72 * scaleComp) / Math.max(1, safeZoom * 0.65)),
    );
    ctx.strokeStyle = palette.stallStroke;
    ctx.lineWidth = borderW;
    ctx.strokeRect(-hw, -hh, sw, sh);

    if (sw * safeZoom >= 3.2) {
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.5)';
      ctx.lineWidth = Math.max(0.05, borderW * 0.78);
      ctx.beginPath();
      ctx.moveTo(-hw + sw * 0.12, 0);
      ctx.lineTo(hw - sw * 0.12, 0);
      ctx.stroke();
    }

    ctx.restore();
  }

  ctx.restore();
}

function drawTreesCanvas(
  ctx: CanvasRenderingContext2D,
  trees: readonly StreetTreeDot[],
  palette: StreetLayoutPalette,
  scaleComp: number,
  clipBounds?: BBox,
  unitScale = 1,
  viewportScale = 1,
): void {
  if (trees.length === 0) return;
  const safeZoom = Math.max(0.25, Number.isFinite(viewportScale) ? viewportScale : 1);
  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  const visible: Array<{ tree: StreetTreeDot; geom: ReturnType<typeof computeTreeCanopyLobes> }> = [];
  for (let i = 0; i < trees.length; i += 1) {
    const t = trees[i];
    if (clipBounds && !isPointNearClip(t.position, clipBounds, 18)) continue;
    visible.push({
      tree: t,
      geom: computeTreeCanopyLobes(t.position[0], t.position[1], t.radius, i, t.kind),
    });
  }
  if (visible.length === 0) {
    ctx.restore();
    return;
  }

  // Pass 1: Batched soft SE multi-lobe ground shadows
  ctx.fillStyle = palette.treeShadow;
  ctx.beginPath();
  for (let i = 0; i < visible.length; i += 1) {
    const { tree, geom } = visible[i];
    const sx = tree.position[0] + geom.shadowDx;
    const sy = tree.position[1] + geom.shadowDy;
    for (let li = 0; li < geom.lobes.length; li += 1) {
      const lobe = geom.lobes[li];
      const lx = sx + lobe.dx;
      const ly = sy + lobe.dy;
      ctx.moveTo(lx + lobe.r, ly);
      ctx.arc(lx, ly, lobe.r, 0, Math.PI * 2);
    }
  }
  ctx.fill('nonzero');

  // Pass 2: Shaded SE base lobes (batched)
  ctx.fillStyle = palette.treeCanopyDark;
  ctx.beginPath();
  for (let i = 0; i < visible.length; i += 1) {
    const { tree, geom } = visible[i];
    const [tx, ty] = tree.position;
    for (let li = 0; li < geom.lobes.length; li += 1) {
      const lobe = geom.lobes[li];
      if (lobe.tone !== 'dark') continue;
      const lx = tx + lobe.dx;
      const ly = ty + lobe.dy;
      ctx.moveTo(lx + lobe.r, ly);
      ctx.arc(lx, ly, lobe.r, 0, Math.PI * 2);
    }
  }
  ctx.fill('nonzero');

  // Pass 3: Subtle perimeter stroke on outer canopy cluster (never heavy marble outlines)
  const baseStrokeW =
    safeZoom >= 1.5
      ? clampVal(0.6 / safeZoom, 0.06, 0.42)
      : Math.max(0.18, 0.56 * Math.min(unitScale, scaleComp));
  ctx.strokeStyle = palette.treeStroke;
  ctx.globalAlpha = 0.58;
  ctx.lineWidth = baseStrokeW;
  ctx.beginPath();
  for (let i = 0; i < visible.length; i += 1) {
    const { tree, geom } = visible[i];
    const [tx, ty] = tree.position;
    for (let li = 0; li < geom.lobes.length; li += 1) {
      const lobe = geom.lobes[li];
      const lx = tx + lobe.dx;
      const ly = ty + lobe.dy;
      ctx.moveTo(lx + lobe.r, ly);
      ctx.arc(lx, ly, lobe.r, 0, Math.PI * 2);
    }
  }
  ctx.stroke();
  ctx.globalAlpha = 1;

  // Pass 4: Mid-tone foliage lobes (batched; avenue uses manicured boulevard tint)
  ctx.fillStyle = palette.treeCanopyMid;
  ctx.beginPath();
  for (let i = 0; i < visible.length; i += 1) {
    const { tree, geom } = visible[i];
    if (tree.kind === 'avenue') continue;
    const [tx, ty] = tree.position;
    for (let li = 0; li < geom.lobes.length; li += 1) {
      const lobe = geom.lobes[li];
      if (lobe.tone !== 'mid') continue;
      const lx = tx + lobe.dx;
      const ly = ty + lobe.dy;
      ctx.moveTo(lx + lobe.r, ly);
      ctx.arc(lx, ly, lobe.r, 0, Math.PI * 2);
    }
  }
  ctx.fill('nonzero');

  ctx.fillStyle = palette.treeAvenueFill;
  ctx.beginPath();
  for (let i = 0; i < visible.length; i += 1) {
    const { tree, geom } = visible[i];
    if (tree.kind !== 'avenue') continue;
    const [tx, ty] = tree.position;
    for (let li = 0; li < geom.lobes.length; li += 1) {
      const lobe = geom.lobes[li];
      if (lobe.tone !== 'mid') continue;
      const lx = tx + lobe.dx;
      const ly = ty + lobe.dy;
      ctx.moveTo(lx + lobe.r, ly);
      ctx.arc(lx, ly, lobe.r, 0, Math.PI * 2);
    }
  }
  ctx.fill('nonzero');

  // Pass 5: Sunlit NW crown highlights (batched)
  ctx.fillStyle = palette.treeCanopyLight;
  ctx.beginPath();
  for (let i = 0; i < visible.length; i += 1) {
    const { tree, geom } = visible[i];
    const [tx, ty] = tree.position;
    for (let li = 0; li < geom.lobes.length; li += 1) {
      const lobe = geom.lobes[li];
      if (lobe.tone !== 'light') continue;
      const lx = tx + lobe.dx;
      const ly = ty + lobe.dy;
      ctx.moveTo(lx + lobe.r, ly);
      ctx.arc(lx, ly, lobe.r, 0, Math.PI * 2);
    }
  }
  for (let i = 0; i < visible.length; i += 1) {
    const { tree, geom } = visible[i];
    const hx = tree.position[0] + geom.highlightDx;
    const hy = tree.position[1] + geom.highlightDy;
    ctx.moveTo(hx + geom.highlightR, hy);
    ctx.arc(hx, hy, geom.highlightR, 0, Math.PI * 2);
  }
  ctx.fill('nonzero');

  ctx.restore();
}

function drawGateCanvas(
  ctx: CanvasRenderingContext2D,
  gate: StreetWallGate,
  wallThickness: number,
  palette: StreetLayoutPalette,
  scaleComp: number,
  wallStyle?: WallRoleStyle,
  unitScale = 1,
): void {
  const [gx, gy] = gate.position;
  const span = Math.max(5.2, Math.max(12.5 * unitScale, wallThickness * 1.48));
  const towerR = Math.max(2.35, wallThickness * (wallStyle?.isInner ? 0.72 : 0.66));
  const tFill = wallStyle?.towerFill ?? palette.towerFill;
  const tStroke = wallStyle?.towerStroke ?? palette.towerStroke;
  const isPalace = Boolean(wallStyle?.isPalace);
  const shX = 1.8 * unitScale;
  const shY = 2.0 * unitScale;
  const strokeFactor = Math.min(unitScale, scaleComp);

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
        : isPalace
          ? palette.palaceWallCrest
          : palette.gateStroke;

  // Barbican overhead connecting gatehouse bridge spanning between twin towers
  ctx.fillStyle = palette.wallShadow;
  ctx.fillRect(-towerR * 0.65 + shX, -span + shY, towerR * 1.3, span * 2);

  ctx.fillStyle = wallStyle?.core ?? palette.wallCore;
  ctx.strokeStyle = wallStyle?.outer ?? palette.wallOuter;
  ctx.lineWidth = Math.max(0.32, 1.15 * strokeFactor);
  ctx.fillRect(-towerR * 0.65, -span + towerR * 0.35, towerR * 1.3, (span - towerR * 0.35) * 2);
  ctx.strokeRect(-towerR * 0.65, -span + towerR * 0.35, towerR * 1.3, (span - towerR * 0.35) * 2);

  for (const side of [-1, 1] as const) {
    const ty = side * span;
    if (isPalace) {
      // Ornate square imperial gatehouse towers
      const sq = towerR * 1.05;
      ctx.fillStyle = palette.wallShadow;
      ctx.fillRect(-sq + shX, ty - sq + shY, sq * 2, sq * 2);

      ctx.fillStyle = tFill;
      ctx.strokeStyle = tStroke;
      ctx.lineWidth = Math.max(0.38, 1.35 * strokeFactor);
      ctx.fillRect(-sq, ty - sq, sq * 2, sq * 2);
      ctx.strokeRect(-sq, ty - sq, sq * 2, sq * 2);

      ctx.strokeStyle = palette.palaceWallCrest;
      ctx.lineWidth = Math.max(0.28, 1.0 * strokeFactor);
      ctx.strokeRect(-sq * 0.56, ty - sq * 0.56, sq * 1.12, sq * 1.12);
    } else {
      ctx.fillStyle = palette.wallShadow;
      ctx.beginPath();
      ctx.arc(shX, ty + shY, towerR, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = tFill;
      ctx.strokeStyle = tStroke;
      ctx.lineWidth = Math.max(0.36, 1.3 * strokeFactor);
      ctx.beginPath();
      ctx.arc(0, ty, towerR, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // Inner conical roof cap dot for 2.5D depth
      ctx.fillStyle = wallStyle?.crest ?? palette.wallCrest;
      ctx.beginPath();
      ctx.arc(-towerR * 0.16, ty - towerR * 0.16, towerR * 0.32, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  ctx.strokeStyle = accent;
  ctx.lineWidth = Math.max(0.55, 2.0 * strokeFactor);
  ctx.beginPath();
  ctx.moveTo(-towerR * 0.55, -span + towerR * 0.5);
  ctx.quadraticCurveTo(towerR * 0.48, 0, -towerR * 0.55, span - towerR * 0.5);
  ctx.stroke();

  if (gate.kind === 'rail_gate') {
    const railGap = Math.max(0.8, 2.4 * unitScale);
    ctx.strokeStyle = accent;
    ctx.lineWidth = Math.max(0.35, 1.25 * strokeFactor);
    ctx.beginPath();
    ctx.moveTo(-towerR * 1.35, -railGap);
    ctx.lineTo(towerR * 1.35, -railGap);
    ctx.moveTo(-towerR * 1.35, railGap);
    ctx.lineTo(towerR * 1.35, railGap);
    ctx.stroke();
  } else if (gate.kind === 'harbor_gate') {
    ctx.strokeStyle = accent;
    ctx.lineWidth = Math.max(0.35, 1.25 * strokeFactor);
    ctx.beginPath();
    ctx.moveTo(towerR * 0.2, -span * 0.45);
    ctx.lineTo(towerR * 0.9, 0);
    ctx.lineTo(towerR * 0.2, span * 0.45);
    ctx.stroke();
  }

  ctx.restore();
}

function drawWallRingCanvas(
  ctx: CanvasRenderingContext2D,
  wall: StreetWallRing,
  role: CityLandmarkRingHint,
  palette: StreetLayoutPalette,
  scaleComp: number,
  unitScale = 1,
): void {
  const style = resolveWallRoleStyle(role, palette);
  const thickness = Math.max(1.8 * unitScale + 1.1, (wall.thickness || 7) * style.thicknessMult);
  const hasRiverSegments = Array.isArray(wall.segments) && wall.segments.some((s) => s.length >= 2);
  const rawSegments = resolveWallDrawSegments(wall, thickness);
  // Subtle hand-drawn weathered masonry pen wobble along fortification curtains
  const wallAmp = clampVal(0.48 * unitScale, 0.2, 0.62);
  const segments = rawSegments.map((seg, si) =>
    jitterPolyline(seg, `wall_${role}_${si}_${seg.length}`, wallAmp, 16, false),
  );
  const bastions =
    wall.bastions && wall.bastions.length > 0
      ? wall.bastions
      : hasRiverSegments
        ? []
        : selectWallBastionPoints(wall.outerRing, wall.gates, thickness, unitScale);
  const shX = 2.4 * unitScale;
  const shY = 2.9 * unitScale;
  const strokeFactor = Math.min(unitScale, scaleComp);

  ctx.save();
  ctx.lineCap = 'butt';
  ctx.lineJoin = 'round';

  if (segments.length > 0) {
    // 1. Cast ground shadow
    ctx.strokeStyle = palette.wallShadow;
    ctx.lineWidth = thickness + Math.max(1.0, 3.4 * unitScale);
    ctx.beginPath();
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i];
      ctx.moveTo(seg[0][0] + shX, seg[0][1] + shY);
      for (let k = 1; k < seg.length; k += 1) {
        ctx.lineTo(seg[k][0] + shX, seg[k][1] + shY);
      }
    }
    ctx.stroke();

    // 2. Heavy stone outer casing
    ctx.strokeStyle = style.outer;
    ctx.lineWidth = thickness + Math.max(0.75, 2.4 * unitScale);
    ctx.beginPath();
    for (let i = 0; i < segments.length; i += 1) {
      traceLine(ctx, segments[i]);
    }
    ctx.stroke();

    // 3. Dressed masonry wall parapet core
    ctx.strokeStyle = style.core;
    ctx.lineWidth = Math.max(1.0, thickness - Math.max(0.48, 1.15 * unitScale));
    ctx.beginPath();
    for (let i = 0; i < segments.length; i += 1) {
      traceLine(ctx, segments[i]);
    }
    ctx.stroke();

    // 4. Crenellations / gilded palace crest trim
    ctx.strokeStyle = style.crest;
    ctx.lineWidth = Math.max(0.42, thickness * (style.isPalace ? 0.28 : 0.22));
    ctx.setLineDash(
      style.isPalace
        ? [Math.max(1.6, 6.0 * unitScale), Math.max(1.2, 3.2 * unitScale)]
        : [Math.max(1.4, 4.2 * unitScale), Math.max(1.4, 4.2 * unitScale)],
    );
    ctx.beginPath();
    for (let i = 0; i < segments.length; i += 1) {
      traceLine(ctx, segments[i]);
    }
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // 5. Protruding corner bastions & watchtowers
  const bastionR = Math.max(1.5, thickness * (style.isInner ? 0.68 : 0.62));
  const bShX = 1.9 * unitScale;
  const bShY = 2.1 * unitScale;
  for (let i = 0; i < bastions.length; i += 1) {
    const [bx, by] = bastions[i];
    if (style.isPalace) {
      // Square imperial palace watchtower (`角楼`) with gilded roof trim
      const sq = bastionR * 1.02;
      ctx.fillStyle = palette.wallShadow;
      ctx.fillRect(bx - sq + bShX, by - sq + bShY, sq * 2, sq * 2);

      ctx.fillStyle = style.towerFill;
      ctx.strokeStyle = style.towerStroke;
      ctx.lineWidth = Math.max(0.38, 1.35 * strokeFactor);
      ctx.fillRect(bx - sq, by - sq, sq * 2, sq * 2);
      ctx.strokeRect(bx - sq, by - sq, sq * 2, sq * 2);

      ctx.strokeStyle = style.crest;
      ctx.lineWidth = Math.max(0.28, 1.0 * strokeFactor);
      ctx.strokeRect(bx - sq * 0.54, by - sq * 0.54, sq * 1.08, sq * 1.08);
    } else {
      ctx.fillStyle = palette.wallShadow;
      ctx.beginPath();
      ctx.arc(bx + bShX, by + bShY, bastionR, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = style.towerFill;
      ctx.strokeStyle = style.towerStroke;
      ctx.lineWidth = Math.max(0.36, 1.3 * strokeFactor);
      ctx.beginPath();
      ctx.arc(bx, by, bastionR, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // Inner parapet collar on inner city bastions
      if (style.isInner) {
        ctx.strokeStyle = style.crest;
        ctx.lineWidth = Math.max(0.26, 0.92 * strokeFactor);
        ctx.beginPath();
        ctx.arc(bx, by, bastionR * 0.54, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
  }

  // 5b. Distinctive twin watergate towers at riverbank wall terminations (Paris 1572 style!)
  if (Array.isArray(wall.watergateTowers) && wall.watergateTowers.length > 0) {
    const wtR = Math.max(2.2, thickness * 0.95);
    for (let i = 0; i < wall.watergateTowers.length; i += 1) {
      const [wx, wy] = wall.watergateTowers[i];
      // Ground shadow
      ctx.fillStyle = palette.wallShadow;
      ctx.beginPath();
      ctx.arc(wx + bShX * 1.15, wy + bShY * 1.15, wtR * 1.06, 0, Math.PI * 2);
      ctx.fill();

      // Outer stone turret plinth & crenellated rim
      ctx.fillStyle = style.towerFill;
      ctx.strokeStyle = style.towerStroke;
      ctx.lineWidth = Math.max(0.42, 1.45 * strokeFactor);
      ctx.beginPath();
      ctx.arc(wx, wy, wtR, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // Conical slate/copper cap accent ring
      ctx.fillStyle = palette.harborGateAccent;
      ctx.globalAlpha = 0.72;
      ctx.beginPath();
      ctx.arc(wx, wy, wtR * 0.56, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 1;

      ctx.strokeStyle = '#fef3c7';
      ctx.globalAlpha = 0.7;
      ctx.lineWidth = Math.max(0.28, 0.85 * strokeFactor);
      ctx.beginPath();
      ctx.arc(wx, wy, wtR * 0.56, 0, Math.PI * 2);
      ctx.stroke();
      ctx.globalAlpha = 1;

      // Finial highlight dot
      ctx.fillStyle = '#fffbeb';
      ctx.beginPath();
      ctx.arc(wx - wtR * 0.14, wy - wtR * 0.14, Math.max(0.55, wtR * 0.2), 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // 6. Twin-tower barbican gatehouses at every gate opening
  for (let i = 0; i < wall.gates.length; i += 1) {
    drawGateCanvas(ctx, wall.gates[i], thickness, palette, scaleComp, style, unitScale);
  }

  ctx.restore();
}

function drawDistrictLabelsCanvas(
  ctx: CanvasRenderingContext2D,
  districts: readonly PlacedDistrictLabelItem[],
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
  scaleComp: number,
): void {
  if (districts.length === 0) return;
  const family =
    theme.id === 'modern-atlas'
      ? theme.typography.sansFamily
      : CLASSICAL_SERIF_FONT;

  ctx.save();
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  for (let i = 0; i < districts.length; i += 1) {
    const item = districts[i];
    const text = item.label.name.trim();
    if (!text) continue;
    const spacing = resolveDistrictLabelTracking(text, scaleComp);
    ctx.font = `700 ${item.fontSize}px ${family}`;

    const chars = Array.from(text);
    const widths = chars.map((ch) => ctx.measureText(ch).width);
    const totalW =
      widths.reduce((acc, cw) => acc + cw, 0) + spacing * Math.max(0, chars.length - 1);
    const startX = item.position[0] - totalW * 0.5;
    const y = item.position[1];

    ctx.textAlign = 'left';
    ctx.strokeStyle = palette.districtLabelHalo;
    ctx.lineWidth = Math.max(0.8, 3.8 * scaleComp);
    let cursor = startX;
    for (let k = 0; k < chars.length; k += 1) {
      ctx.strokeText(chars[k], cursor, y);
      cursor += widths[k] + spacing;
    }

    ctx.fillStyle = palette.districtLabelFill;
    cursor = startX;
    for (let k = 0; k < chars.length; k += 1) {
      ctx.fillText(chars[k], cursor, y);
      cursor += widths[k] + spacing;
    }
  }

  ctx.restore();
}

/**
 * Renders elevated monumental bridges, viaducts, and grand avenues in a dedicated
 * top-of-geometry pass on Canvas 2D: soft drop shadow onto river/roofs, wide pale
 * marble/platinum stone deck, stone balustrades + rhythmic piers, symmetric
 * semicircular mid-span overlook balconies, and bold tangent-aligned deck title.
 */
function drawMonumentalStreetsCanvas(
  ctx: CanvasRenderingContext2D,
  streets: readonly StreetSegment[],
  palette: StreetLayoutPalette,
  p11: WallCourtyardThemeColors,
  theme: ThemeTokens,
  scaleComp: number,
  unitScale = 1,
): void {
  const monumental = streets.filter(
    (s) => isElevatedMonumentalStreet(s) && s.points.length >= 2,
  );
  if (monumental.length === 0) return;

  const streetFamily =
    theme.id === 'modern-atlas'
      ? theme.typography.sansFamily
      : CLASSICAL_SERIF_FONT;

  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'butt';

  for (let i = 0; i < monumental.length; i += 1) {
    const seg = monumental[i];
    const smoothed = smoothRoutePolyline(seg.points, 5);
    if (smoothed.length < 2) continue;

    const isElevated =
      Boolean(seg.elevated) || seg.style === 'monumental_bridge' || seg.style === 'viaduct';
    const deckW = Math.max(isElevated ? 6.5 : 5.5, seg.width);
    const geom = computeMonumentalBridgeGeometry(smoothed, deckW, unitScale);
    const parapetOff = geom.halfWidth + Math.max(0.55, 0.95 * unitScale);
    const shX = isElevated ? Math.max(2.6, 5.2 * unitScale) : Math.max(1.2, 2.2 * unitScale);
    const shY = isElevated ? Math.max(3.2, 6.4 * unitScale) : Math.max(1.5, 2.8 * unitScale);
    const leftEdge = offsetPolyline(smoothed, parapetOff);
    const rightEdge = offsetPolyline(smoothed, -parapetOff);

    // 1. Soft elevated drop shadow cast onto underlying river / streets / roofs
    ctx.save();
    ctx.strokeStyle = p11.monumentalShadow;
    ctx.fillStyle = p11.monumentalShadow;
    ctx.globalAlpha = isElevated ? 0.56 : 0.3;
    ctx.lineWidth = deckW + Math.max(1.6, 3.2 * unitScale);
    ctx.beginPath();
    traceLine(
      ctx,
      smoothed.map((p) => [p[0] + shX, p[1] + shY] as Vec2),
    );
    ctx.stroke();
    if (isElevated && geom.totalLength >= deckW * 2.2) {
      for (const side of [-1, 1] as const) {
        const ocx = geom.midpoint[0] + geom.normal[0] * geom.halfWidth * side + shX;
        const ocy = geom.midpoint[1] + geom.normal[1] * geom.halfWidth * side + shY;
        ctx.beginPath();
        ctx.arc(ocx, ocy, geom.overlookRadius, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.restore();

    // 2. Outer parapet stone casing
    ctx.strokeStyle = p11.monumentalParapet;
    ctx.lineWidth = deckW + Math.max(1.4, 2.8 * unitScale);
    ctx.beginPath();
    traceLine(ctx, smoothed);
    ctx.stroke();

    // 3. Symmetric semicircular mid-span overlook balconies (filled beneath inner deck blend)
    if (isElevated && geom.totalLength >= deckW * 2.2) {
      for (const side of [-1, 1] as const) {
        const ocx = geom.midpoint[0] + geom.normal[0] * geom.halfWidth * side;
        const ocy = geom.midpoint[1] + geom.normal[1] * geom.halfWidth * side;
        ctx.fillStyle = p11.monumentalDeck;
        ctx.strokeStyle = p11.monumentalParapet;
        ctx.lineWidth = Math.max(0.75, 1.55 * unitScale);
        ctx.beginPath();
        ctx.arc(ocx, ocy, geom.overlookRadius, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();

        // Delicate stone balustrade inner trim ring on overlook balcony
        ctx.strokeStyle = p11.monumentalDeckSeam;
        ctx.lineWidth = Math.max(0.35, 0.72 * unitScale);
        ctx.beginPath();
        ctx.arc(ocx, ocy, Math.max(1.2, geom.overlookRadius * 0.72), 0, Math.PI * 2);
        ctx.stroke();
      }
    }

    // 4. Wide pale platinum / warm marble stone deck
    ctx.strokeStyle = p11.monumentalDeck;
    ctx.lineWidth = deckW;
    ctx.beginPath();
    traceLine(ctx, smoothed);
    ctx.stroke();

    // 5. Subtle center ceremonial stone seam / paving bands
    ctx.strokeStyle = p11.monumentalDeckSeam;
    ctx.lineWidth = Math.max(0.35, 0.8 * unitScale);
    ctx.setLineDash([Math.max(2.4, 6.2 * unitScale), Math.max(1.8, 4.4 * unitScale)]);
    ctx.beginPath();
    traceLine(ctx, smoothed);
    ctx.stroke();
    ctx.setLineDash([]);

    // 6. Crisp stone balustrades / parapets along both edges
    ctx.strokeStyle = p11.monumentalParapet;
    ctx.lineWidth = Math.max(0.55, 1.15 * unitScale);
    ctx.beginPath();
    traceLine(ctx, leftEdge);
    traceLine(ctx, rightEdge);
    ctx.stroke();

    // 7. Rhythmic bridge piers / stone balusters spaced cleanly along deck
    if (geom.piers.length > 0) {
      const pierR = Math.max(0.75, Math.min(2.8, deckW * 0.16));
      for (let pi = 0; pi < geom.piers.length; pi += 1) {
        const pier = geom.piers[pi];
        if (pier.isMidOverlook && isElevated) continue;
        for (const side of [-1, 1] as const) {
          const px = pier.point[0] + pier.normal[0] * parapetOff * side;
          const py = pier.point[1] + pier.normal[1] * parapetOff * side;
          ctx.fillStyle = p11.monumentalPier;
          ctx.strokeStyle = p11.monumentalParapet;
          ctx.lineWidth = Math.max(0.32, 0.72 * unitScale);
          ctx.beginPath();
          ctx.arc(px, py, pierR, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
      }
    }

    // 8. End abutment stone plazas / pylons framing bridge approaches
    if (isElevated) {
      for (const endIdx of [0, smoothed.length - 1] as const) {
        const endPt = smoothed[endIdx];
        const nextPt = endIdx === 0 ? smoothed[1] : smoothed[smoothed.length - 2];
        const dx = endPt[0] - nextPt[0];
        const dy = endPt[1] - nextPt[1];
        const len = Math.max(1e-6, Math.hypot(dx, dy));
        const nx = -dy / len;
        const ny = dx / len;
        const pylonR = Math.max(1.1, Math.min(3.2, deckW * 0.2));
        for (const side of [-1, 1] as const) {
          const px = endPt[0] + nx * parapetOff * side;
          const py = endPt[1] + ny * parapetOff * side;
          ctx.fillStyle = palette.palaceTowerFill;
          ctx.strokeStyle = p11.monumentalParapet;
          ctx.lineWidth = Math.max(0.4, 0.9 * unitScale);
          ctx.fillRect(px - pylonR, py - pylonR, pylonR * 2, pylonR * 2);
          ctx.strokeRect(px - pylonR, py - pylonR, pylonR * 2, pylonR * 2);
        }
      }
    }

    // 9. Smooth tangent-aligned monumental street / bridge name along deck centerline
    const cleanName = (seg.name ?? '').trim();
    if (cleanName && geom.totalLength >= 24) {
      const angleRad = normalizeUprightAngleRad(geom.angleRad);
      const fontSize = Math.max(2.0, Math.min(13.5 * scaleComp, Math.max(9.8 * scaleComp, deckW * 0.72)));
      ctx.save();
      ctx.translate(geom.midpoint[0], geom.midpoint[1]);
      ctx.rotate(angleRad);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = `700 ${fontSize}px ${streetFamily}`;
      ctx.strokeStyle = p11.monumentalLabelHalo;
      ctx.lineWidth = Math.max(0.9, 3.8 * scaleComp);
      ctx.strokeText(cleanName, 0, 0);
      ctx.fillStyle = p11.monumentalLabelFill;
      ctx.fillText(cleanName, 0, 0);
      ctx.restore();
    }
  }

  ctx.restore();
}

function buildMonumentalStreetsSvg(
  streets: readonly StreetSegment[],
  palette: StreetLayoutPalette,
  p11: WallCourtyardThemeColors,
  theme: ThemeTokens,
  fmt: (n: number) => string,
  unitScale = 1,
): string {
  const monumental = streets.filter(
    (s) => isElevatedMonumentalStreet(s) && s.points.length >= 2,
  );
  if (monumental.length === 0) return '';

  const streetFamily = escapeXmlAttr(
    theme.id === 'modern-atlas'
      ? theme.typography.sansFamily
      : CLASSICAL_SERIF_FONT,
  );
  const items: string[] = [];

  for (let i = 0; i < monumental.length; i += 1) {
    const seg = monumental[i];
    const smoothed = smoothRoutePolyline(seg.points, 5);
    if (smoothed.length < 2) continue;

    const isElevated =
      Boolean(seg.elevated) || seg.style === 'monumental_bridge' || seg.style === 'viaduct';
    const deckW = Math.max(isElevated ? 6.5 : 5.5, seg.width);
    const geom = computeMonumentalBridgeGeometry(smoothed, deckW, unitScale);
    const parapetOff = geom.halfWidth + Math.max(0.55, 0.95 * unitScale);
    const shX = isElevated ? Math.max(2.6, 5.2 * unitScale) : Math.max(1.2, 2.2 * unitScale);
    const shY = isElevated ? Math.max(3.2, 6.4 * unitScale) : Math.max(1.5, 2.8 * unitScale);
    const centerD = linePathSvg(smoothed, fmt);
    const shadowD = linePathSvg(
      smoothed.map((p) => [p[0] + shX, p[1] + shY] as Vec2),
      fmt,
    );
    const leftD = linePathSvg(offsetPolyline(smoothed, parapetOff), fmt);
    const rightD = linePathSvg(offsetPolyline(smoothed, -parapetOff), fmt);

    const pieces: string[] = [];
    const shColor = safeColor(p11.monumentalShadow, 'rgba(46,30,16,0.34)');
    const deckColor = safeColor(p11.monumentalDeck, '#f4ede0');
    const seamColor = safeColor(p11.monumentalDeckSeam, 'rgba(112,86,56,0.28)');
    const parapetColor = safeColor(p11.monumentalParapet, '#5c432b');
    const pierColor = safeColor(p11.monumentalPier, '#d6c8b0');

    // Drop shadow
    pieces.push(
      `<path d="${shadowD}" fill="none" stroke="${shColor}" stroke-opacity="${isElevated ? '0.56' : '0.3'}" stroke-width="${fmt(deckW + Math.max(1.6, 3.2 * unitScale))}" stroke-linecap="butt" stroke-linejoin="round"/>`,
    );
    if (isElevated && geom.totalLength >= deckW * 2.2) {
      for (const side of [-1, 1] as const) {
        const ocx = geom.midpoint[0] + geom.normal[0] * geom.halfWidth * side + shX;
        const ocy = geom.midpoint[1] + geom.normal[1] * geom.halfWidth * side + shY;
        pieces.push(
          `<circle cx="${fmt(ocx)}" cy="${fmt(ocy)}" r="${fmt(geom.overlookRadius)}" fill="${shColor}" fill-opacity="0.52"/>`,
        );
      }
    }

    // Outer parapet casing
    pieces.push(
      `<path d="${centerD}" fill="none" stroke="${parapetColor}" stroke-width="${fmt(deckW + Math.max(1.4, 2.8 * unitScale))}" stroke-linecap="butt" stroke-linejoin="round"/>`,
    );

    // Semicircular mid-span overlook balconies
    if (isElevated && geom.totalLength >= deckW * 2.2) {
      for (const side of [-1, 1] as const) {
        const ocx = geom.midpoint[0] + geom.normal[0] * geom.halfWidth * side;
        const ocy = geom.midpoint[1] + geom.normal[1] * geom.halfWidth * side;
        pieces.push(
          `<circle data-bridge-overlook="true" cx="${fmt(ocx)}" cy="${fmt(ocy)}" r="${fmt(geom.overlookRadius)}" fill="${deckColor}" stroke="${parapetColor}" stroke-width="${fmt(Math.max(0.75, 1.55 * unitScale))}"/>`,
          `<circle cx="${fmt(ocx)}" cy="${fmt(ocy)}" r="${fmt(Math.max(1.2, geom.overlookRadius * 0.72))}" fill="none" stroke="${seamColor}" stroke-width="${fmt(Math.max(0.35, 0.72 * unitScale))}"/>`,
        );
      }
    }

    // Wide marble/platinum stone deck + ceremonial seam + crisp stone balustrades
    pieces.push(
      `<path data-monumental-deck="true" d="${centerD}" fill="none" stroke="${deckColor}" stroke-width="${fmt(deckW)}" stroke-linecap="butt" stroke-linejoin="round"/>`,
      `<path d="${centerD}" fill="none" stroke="${seamColor}" stroke-width="${fmt(Math.max(0.35, 0.8 * unitScale))}" stroke-dasharray="${fmt(Math.max(2.4, 6.2 * unitScale))} ${fmt(Math.max(1.8, 4.4 * unitScale))}"/>`,
      `<path data-monumental-balustrade="true" d="${leftD}${rightD}" fill="none" stroke="${parapetColor}" stroke-width="${fmt(Math.max(0.55, 1.15 * unitScale))}" stroke-linecap="round" stroke-linejoin="round"/>`,
    );

    // Rhythmic stone bridge piers
    if (geom.piers.length > 0) {
      const pierR = Math.max(0.75, Math.min(2.8, deckW * 0.16));
      for (const pier of geom.piers) {
        if (pier.isMidOverlook && isElevated) continue;
        for (const side of [-1, 1] as const) {
          const px = pier.point[0] + pier.normal[0] * parapetOff * side;
          const py = pier.point[1] + pier.normal[1] * parapetOff * side;
          pieces.push(
            `<circle cx="${fmt(px)}" cy="${fmt(py)}" r="${fmt(pierR)}" fill="${pierColor}" stroke="${parapetColor}" stroke-width="${fmt(Math.max(0.32, 0.72 * unitScale))}"/>`,
          );
        }
      }
    }

    // End abutment pylons
    if (isElevated) {
      const towerFill = safeColor(palette.palaceTowerFill, '#a67462');
      for (const endIdx of [0, smoothed.length - 1] as const) {
        const endPt = smoothed[endIdx];
        const nextPt = endIdx === 0 ? smoothed[1] : smoothed[smoothed.length - 2];
        const dx = endPt[0] - nextPt[0];
        const dy = endPt[1] - nextPt[1];
        const len = Math.max(1e-6, Math.hypot(dx, dy));
        const nx = -dy / len;
        const ny = dx / len;
        const pylonR = Math.max(1.1, Math.min(3.2, deckW * 0.2));
        for (const side of [-1, 1] as const) {
          const px = endPt[0] + nx * parapetOff * side;
          const py = endPt[1] + ny * parapetOff * side;
          pieces.push(
            `<rect x="${fmt(px - pylonR)}" y="${fmt(py - pylonR)}" width="${fmt(pylonR * 2)}" height="${fmt(pylonR * 2)}" fill="${towerFill}" stroke="${parapetColor}" stroke-width="${fmt(Math.max(0.4, 0.9 * unitScale))}"/>`,
          );
        }
      }
    }

    // Tangent-aligned monumental street/bridge name
    const cleanName = (seg.name ?? '').trim();
    if (cleanName && geom.totalLength >= 24) {
      const angleDeg = (normalizeUprightAngleRad(geom.angleRad) * 180) / Math.PI;
      const fs = Math.max(9.8, Math.min(13.5, deckW * 0.72));
      pieces.push(
        `<text data-monumental-label="true" data-landmark-street="${seg.isLandmarkStreet ? 'true' : 'false'}" transform="translate(${fmt(geom.midpoint[0])},${fmt(geom.midpoint[1])}) rotate(${fmt(angleDeg)})" text-anchor="middle" dominant-baseline="central" font-family="${streetFamily}" font-size="${fmt(fs)}" font-weight="700" fill="${safeColor(p11.monumentalLabelFill, '#2f1e10')}" stroke="${safeColor(p11.monumentalLabelHalo, '#fcf8ee')}" stroke-width="3.6" stroke-linejoin="round" paint-order="stroke">${escapeXmlAttr(cleanName)}</text>`,
      );
    }

    items.push(
      `<g id="street-monumental-${sanitizeSvgId(seg.id)}" data-street-id="${escapeXmlAttr(seg.id)}" data-street-style="${escapeXmlAttr(seg.style ?? 'monumental_bridge')}" data-elevated="${isElevated ? 'true' : 'false'}">${pieces.join('')}</g>`,
    );
  }

  return `<g id="street-monumental-spans">${items.join('')}</g>`;
}

/**
 * Draws category-differentiated architectural roof ornamentation & top-down plan
 * silhouettes (Latin-cross cathedral, H/U palace with forecourt & gardens, cloistered
 * academy quadrangle, bazaar canopies, keep turrets, train shed, etc.) on Canvas 2D.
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
  const spanW = Math.max(4, maxX - minX);
  const spanH = Math.max(4, maxY - minY);
  const r = Math.min(spanW, spanH) * 0.36;
  const angle = findLongestEdgeAngle(lm.footprint);
  const detailScale = Math.min(1, Math.min(spanW, spanH) / 14);

  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(angle);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  const halfL = Math.max(spanW, spanH) * 0.34;
  const halfS = Math.min(spanW, spanH) * 0.28;
  const strokeUnit = Math.max(0.28, detailScale * scaleComp);

  switch (lm.category) {
    case 'palace': {
      // Symmetrical H-plan grand palace with formal forecourt plaza, twin imperial garden beds & gilded central cupola
      const wingW = halfL * 0.42;
      const wingH = halfS * 1.12;
      ctx.fillStyle = palette.landmarkCourtyardFill;
      ctx.strokeStyle = palette.landmarkCourtyardStroke;
      ctx.lineWidth = Math.max(0.35, 0.9 * strokeUnit);
      // Formal parterre diamond garden beds + flanking H-wings
      ctx.fillStyle = palette.landmarkCourtyardFill;
      ctx.strokeStyle = palette.landmarkCourtyardStroke;
      ctx.lineWidth = Math.max(0.35, 0.9 * strokeUnit);
      ctx.fillRect(-halfL * 0.96, -halfS * 1.24, halfL * 1.92, halfS * 0.44);
      ctx.strokeRect(-halfL * 0.96, -halfS * 1.24, halfL * 1.92, halfS * 0.44);
      ctx.fillStyle = palette.treeCanopyMid;
      ctx.globalAlpha = 0.68;
      ctx.fillRect(-halfL * 0.78, -halfS * 1.15, halfL * 0.56, halfS * 0.26);
      ctx.fillRect(halfL * 0.22, -halfS * 1.15, halfL * 0.56, halfS * 0.26);
      ctx.globalAlpha = 1;
      // Engraved cross gravel paths & central parterre diamond basin
      ctx.strokeStyle = palette.landmarkCourtyardFill;
      ctx.lineWidth = Math.max(0.3, 0.7 * strokeUnit);
      ctx.beginPath();
      ctx.moveTo(-halfL * 0.5, -halfS * 1.15);
      ctx.lineTo(-halfL * 0.5, -halfS * 0.89);
      ctx.moveTo(-halfL * 0.78, -halfS * 1.02);
      ctx.lineTo(-halfL * 0.22, -halfS * 1.02);
      ctx.moveTo(halfL * 0.5, -halfS * 1.15);
      ctx.lineTo(halfL * 0.5, -halfS * 0.89);
      ctx.moveTo(halfL * 0.22, -halfS * 1.02);
      ctx.lineTo(halfL * 0.78, -halfS * 1.02);
      ctx.stroke();
      ctx.fillStyle = palette.waterFill;
      ctx.strokeStyle = palette.landmarkCourtyardStroke;
      ctx.lineWidth = Math.max(0.28, 0.65 * strokeUnit);
      ctx.beginPath();
      ctx.arc(0, -halfS * 1.02, Math.max(1.0, halfS * 0.14), 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // Flanking H-wings
      ctx.fillStyle = colors.wingRoof;
      ctx.strokeStyle = palette.buildingStroke;
      ctx.lineWidth = Math.max(0.45, 1.15 * strokeUnit);
      ctx.fillRect(-halfL * 1.02, -wingH * 0.78, wingW, wingH * 1.56);
      ctx.strokeRect(-halfL * 1.02, -wingH * 0.78, wingW, wingH * 1.56);
      ctx.fillRect(halfL * 1.02 - wingW, -wingH * 0.78, wingW, wingH * 1.56);
      ctx.strokeRect(halfL * 1.02 - wingW, -wingH * 0.78, wingW, wingH * 1.56);

      // Hand-inked copperplate corner pavilion roof diagonals + antique gold double ridge spine
      ctx.strokeStyle = '#c4a468';
      ctx.lineWidth = Math.max(0.55, 1.45 * strokeUnit);
      ctx.beginPath();
      ctx.moveTo(-halfL * 0.96, 0);
      ctx.lineTo(halfL * 0.96, 0);
      ctx.moveTo(0, -halfS * 0.75);
      ctx.lineTo(0, halfS * 0.75);
      ctx.stroke();

      // Central engraved ribbed cupola lantern (no plastic bright yellow sticker!)
      ctx.fillStyle = '#c9b485';
      ctx.strokeStyle = '#5c4223';
      ctx.lineWidth = Math.max(0.45, 1.1 * strokeUnit);
      ctx.beginPath();
      ctx.arc(0, 0, Math.max(2.0, r * 0.5), 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.strokeStyle = '#5c4223';
      ctx.lineWidth = Math.max(0.28, 0.65 * strokeUnit);
      ctx.beginPath();
      ctx.arc(0, 0, Math.max(1.0, r * 0.24), 0, Math.PI * 2);
      ctx.stroke();
      break;
    }
    case 'alchemy_guild': {
      // Hexagonal observatory dome + twin curved retort annex towers
      const hexR = Math.max(2.0, r * 0.62);
      ctx.fillStyle = palette.isUnderworld ? '#31254a' : '#d8d2ea';
      ctx.strokeStyle = colors.accent;
      ctx.lineWidth = Math.max(0.5, 1.35 * strokeUnit);
      ctx.beginPath();
      for (let k = 0; k < 6; k += 1) {
        const th = (k / 6) * Math.PI * 2;
        const hx = Math.cos(th) * hexR;
        const hy = Math.sin(th) * hexR;
        if (k === 0) ctx.moveTo(hx, hy);
        else ctx.lineTo(hx, hy);
      }
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      for (const side of [-1, 1] as const) {
        ctx.fillStyle = colors.wingRoof;
        ctx.strokeStyle = colors.accent;
        ctx.lineWidth = Math.max(0.42, 1.05 * strokeUnit);
        ctx.beginPath();
        ctx.arc(side * halfL * 0.72, 0, Math.max(1.2, hexR * 0.46), 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      break;
    }
    case 'adventurer_guild': {
      // U-shaped guildhall framing a cobbled muster yard + ridge timbers
      ctx.fillStyle = palette.landmarkCourtyardFill;
      ctx.strokeStyle = palette.buildingStroke;
      ctx.lineWidth = Math.max(0.35, 0.9 * strokeUnit);
      ctx.fillRect(-halfL * 0.48, halfS * 0.05, halfL * 0.96, halfS * 0.85);
      ctx.strokeRect(-halfL * 0.48, halfS * 0.05, halfL * 0.96, halfS * 0.85);

      ctx.strokeStyle = 'rgba(254, 243, 199, 0.72)';
      ctx.lineWidth = Math.max(0.5, 1.4 * strokeUnit);
      ctx.beginPath();
      ctx.moveTo(-halfL * 0.85, -halfS * 0.35);
      ctx.lineTo(halfL * 0.85, -halfS * 0.35);
      ctx.moveTo(-halfL * 0.7, -halfS * 0.35);
      ctx.lineTo(-halfL * 0.7, halfS * 0.8);
      ctx.moveTo(halfL * 0.7, -halfS * 0.35);
      ctx.lineTo(halfL * 0.7, halfS * 0.8);
      ctx.stroke();
      break;
    }
    case 'cathedral': {
      // Latin-cross cathedral: long nave + protruding transept arms + semicircular apse + paved western forecourt + crossing cupola
      const apseR = Math.max(1.8, halfS * 0.48);
      ctx.fillStyle = colors.wingRoof;
      ctx.strokeStyle = palette.buildingStroke;
      ctx.lineWidth = Math.max(0.45, 1.15 * strokeUnit);
      // Transept crossbars
      ctx.fillRect(-halfL * 0.28, -halfS * 1.48, halfL * 0.54, halfS * 2.96);
      ctx.strokeRect(-halfL * 0.28, -halfS * 1.48, halfL * 0.54, halfS * 2.96);
      // Semicircular apse at east end
      ctx.beginPath();
      ctx.arc(halfL * 0.92, 0, apseR, -Math.PI * 0.5, Math.PI * 0.5);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      // Western twin bell towers + paved parvis plaza
      ctx.fillStyle = palette.landmarkCourtyardFill;
      ctx.strokeStyle = palette.landmarkCourtyardStroke;
      ctx.lineWidth = Math.max(0.32, 0.75 * strokeUnit);
      ctx.fillRect(-halfL * 1.38, -halfS * 0.9, halfL * 0.4, halfS * 1.8);
      ctx.strokeRect(-halfL * 1.38, -halfS * 0.9, halfL * 0.4, halfS * 1.8);

      const tw = Math.max(1.6, halfL * 0.24);
      ctx.fillStyle = colors.wingRoof;
      ctx.strokeStyle = palette.buildingStroke;
      ctx.lineWidth = Math.max(0.38, 0.95 * strokeUnit);
      ctx.fillRect(-halfL * 1.04, -halfS * 0.88, tw, halfS * 0.56);
      ctx.strokeRect(-halfL * 1.04, -halfS * 0.88, tw, halfS * 0.56);
      ctx.fillRect(-halfL * 1.04, halfS * 0.32, tw, halfS * 0.56);
      ctx.strokeRect(-halfL * 1.04, halfS * 0.32, tw, halfS * 0.56);

      // Flying-buttress ticks flanking the cathedral nave
      ctx.strokeStyle = palette.buildingStroke;
      ctx.lineWidth = Math.max(0.32, 0.85 * strokeUnit);
      ctx.beginPath();
      for (let bx = -0.78; bx <= 0.66; bx += 0.28) {
        if (Math.abs(bx) < 0.22) continue;
        ctx.moveTo(halfL * bx, -halfS * 0.98);
        ctx.lineTo(halfL * bx, -halfS * 1.24);
        ctx.moveTo(halfL * bx, halfS * 0.98);
        ctx.lineTo(halfL * bx, halfS * 1.24);
      }
      ctx.stroke();

      // Nave & transept slate ridges + crossing lantern spire (classic copperplate sepia & parchment)
      ctx.strokeStyle = '#efe4c8';
      ctx.lineWidth = Math.max(0.6, 1.55 * strokeUnit);
      ctx.beginPath();
      ctx.moveTo(-halfL * 0.92, 0);
      ctx.lineTo(halfL * 0.92 + apseR * 0.65, 0);
      ctx.moveTo(-halfL * 0.01, -halfS * 1.42);
      ctx.lineTo(-halfL * 0.01, halfS * 1.42);
      ctx.stroke();

      ctx.fillStyle = '#d4c398';
      ctx.strokeStyle = '#4e3922';
      ctx.lineWidth = Math.max(0.45, 1.15 * strokeUnit);
      ctx.beginPath();
      ctx.arc(-halfL * 0.01, 0, Math.max(1.8, r * 0.44), 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      // Subtle engraved cross atop crossing lantern
      const cr = Math.max(0.9, r * 0.25);
      ctx.beginPath();
      ctx.moveTo(-halfL * 0.01 - cr, 0);
      ctx.lineTo(-halfL * 0.01 + cr, 0);
      ctx.moveTo(-halfL * 0.01, -cr);
      ctx.lineTo(-halfL * 0.01, cr);
      ctx.stroke();
      break;
    }
    case 'academy':
    case 'library': {
      // Cloistered rectangular quadrangle surrounding an open manicured courtyard + slender corner tower
      const quadW = halfL * 1.12;
      const quadH = halfS * 0.94;
      ctx.fillStyle = lm.category === 'academy' ? palette.treeCanopyLight : palette.landmarkCourtyardFill;
      ctx.strokeStyle = palette.landmarkCourtyardStroke;
      ctx.lineWidth = Math.max(0.42, 1.1 * strokeUnit);
      ctx.fillRect(-quadW * 0.5, -quadH * 0.5, quadW, quadH);
      ctx.strokeRect(-quadW * 0.5, -quadH * 0.5, quadW, quadH);

      // Inner stone cloister cross-walk
      ctx.strokeStyle = 'rgba(255, 250, 238, 0.72)';
      ctx.lineWidth = Math.max(0.32, 0.85 * strokeUnit);
      ctx.beginPath();
      ctx.moveTo(-quadW * 0.5, 0);
      ctx.lineTo(quadW * 0.5, 0);
      ctx.moveTo(0, -quadH * 0.5);
      ctx.lineTo(0, quadH * 0.5);
      ctx.stroke();

      // Slender corner observatory / bell tower
      ctx.fillStyle = colors.accent;
      ctx.strokeStyle = palette.buildingStroke;
      ctx.lineWidth = Math.max(0.4, 1.0 * strokeUnit);
      ctx.beginPath();
      ctx.arc(halfL * 0.78, -halfS * 0.64, Math.max(1.6, r * 0.36), 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      break;
    }
    case 'market': {
      // Open stone plaza bordered by 6 striped market stall canopies around a central fountain
      ctx.fillStyle = palette.landmarkCourtyardFill;
      ctx.strokeStyle = palette.landmarkCourtyardStroke;
      ctx.lineWidth = Math.max(0.38, 0.95 * strokeUnit);
      ctx.fillRect(-halfL * 0.98, -halfS * 0.92, halfL * 1.96, halfS * 1.84);
      ctx.strokeRect(-halfL * 0.98, -halfS * 0.92, halfL * 1.96, halfS * 1.84);

      const stripeColors = ['#9c503e', '#a98448', '#5c726d', '#8c5a44'];
      const cols = 3;
      const bandW = (halfL * 1.56) / cols;
      for (const row of [-1, 1] as const) {
        const sy = row < 0 ? -halfS * 0.76 : halfS * 0.32;
        for (let c = 0; c < cols; c += 1) {
          const sx = -halfL * 0.78 + c * bandW;
          ctx.fillStyle = stripeColors[(c + (row > 0 ? 1 : 0)) % stripeColors.length];
          ctx.fillRect(sx, sy, bandW * 0.82, halfS * 0.44);
          ctx.fillStyle = 'rgba(255, 250, 238, 0.78)';
          ctx.fillRect(sx + bandW * 0.28, sy, bandW * 0.24, halfS * 0.44);
        }
      }
      // Central stone fountain basin
      ctx.fillStyle = palette.waterFill;
      ctx.strokeStyle = palette.landmarkCourtyardStroke;
      ctx.lineWidth = Math.max(0.35, 0.9 * strokeUnit);
      ctx.beginPath();
      ctx.arc(0, 0, Math.max(1.2, r * 0.24), 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      break;
    }
    case 'smith': {
      // Dark slate forge hall + brick chimney stack + glowing ember hearth vent
      ctx.strokeStyle = 'rgba(252, 165, 165, 0.42)';
      ctx.lineWidth = Math.max(0.42, 1.15 * strokeUnit);
      ctx.beginPath();
      ctx.moveTo(-halfL * 0.88, -halfS * 0.16);
      ctx.lineTo(halfL * 0.88, -halfS * 0.16);
      ctx.stroke();

      ctx.fillStyle = '#47332e';
      ctx.strokeStyle = palette.buildingStroke;
      ctx.lineWidth = Math.max(0.38, 0.95 * strokeUnit);
      ctx.fillRect(halfL * 0.34, -halfS * 0.62, halfL * 0.42, halfS * 0.56);
      ctx.strokeRect(halfL * 0.34, -halfS * 0.62, halfL * 0.42, halfS * 0.56);

      ctx.fillStyle = '#a8673a';
      ctx.strokeStyle = '#4f331c';
      ctx.lineWidth = Math.max(0.36, 0.9 * strokeUnit);
      ctx.beginPath();
      ctx.arc(halfL * 0.55, -halfS * 0.34, Math.max(1.0, r * 0.24), 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      break;
    }
    case 'black_market': {
      // Clandestine dashed-rim sunken inner court
      ctx.fillStyle = palette.landmarkCourtyardFill;
      ctx.strokeStyle = colors.accent;
      ctx.lineWidth = Math.max(0.45, 1.2 * strokeUnit);
      ctx.setLineDash([Math.max(1.2, 3.2 * strokeUnit), Math.max(1.0, 2.6 * strokeUnit)]);
      ctx.fillRect(-halfL * 0.52, -halfS * 0.46, halfL * 1.04, halfS * 0.92);
      ctx.strokeRect(-halfL * 0.52, -halfS * 0.46, halfL * 1.04, halfS * 0.92);
      ctx.setLineDash([]);
      break;
    }
    case 'guardhouse': {
      // Fortified square keep with 4 corner round turrets + central parade yard
      ctx.fillStyle = palette.landmarkCourtyardFill;
      ctx.fillRect(-halfL * 0.42, -halfS * 0.42, halfL * 0.84, halfS * 0.84);

      const kx = halfL * 0.72;
      const ky = halfS * 0.72;
      ctx.fillStyle = palette.towerFill;
      ctx.strokeStyle = palette.towerStroke;
      ctx.lineWidth = Math.max(0.38, 1.05 * strokeUnit);
      for (const sx of [-1, 1] as const) {
        for (const sy of [-1, 1] as const) {
          ctx.beginPath();
          ctx.arc(sx * kx, sy * ky, Math.max(1.1, r * 0.28), 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
      }
      break;
    }
    case 'station': {
      // Vaulted arched train shed with parallel truss ribs + entry hall
      ctx.strokeStyle = 'rgba(224, 242, 254, 0.72)';
      ctx.lineWidth = Math.max(0.42, 1.15 * strokeUnit);
      ctx.beginPath();
      for (let t = -0.7; t <= 0.72; t += 0.28) {
        ctx.moveTo(halfL * t, -halfS * 0.88);
        ctx.lineTo(halfL * t, halfS * 0.88);
      }
      ctx.stroke();
      ctx.strokeStyle = colors.accent;
      ctx.lineWidth = Math.max(0.45, 1.1 * strokeUnit);
      ctx.beginPath();
      ctx.moveTo(-halfL * 0.92, 0);
      ctx.lineTo(halfL * 0.92, 0);
      ctx.stroke();
      break;
    }
    case 'hospital': {
      // Greek-cross sanctuary pavilion with serene garden corners
      const arm = Math.max(1.8, r * 0.56);
      ctx.strokeStyle = colors.accent;
      ctx.lineWidth = Math.max(0.8, 2.5 * strokeUnit);
      ctx.beginPath();
      ctx.moveTo(-arm, 0);
      ctx.lineTo(arm, 0);
      ctx.moveTo(0, -arm);
      ctx.lineTo(0, arm);
      ctx.stroke();
      break;
    }
    case 'harbor': {
      // Waterfront double-gable warehouse + quay crane arm
      ctx.strokeStyle = 'rgba(255, 248, 232, 0.56)';
      ctx.lineWidth = Math.max(0.45, 1.2 * strokeUnit);
      ctx.beginPath();
      ctx.moveTo(-halfL * 0.85, -halfS * 0.34);
      ctx.lineTo(halfL * 0.85, -halfS * 0.34);
      ctx.moveTo(-halfL * 0.85, halfS * 0.34);
      ctx.lineTo(halfL * 0.85, halfS * 0.34);
      ctx.stroke();

      // Timber dockside derrick crane mark
      ctx.strokeStyle = palette.pierStroke;
      ctx.lineWidth = Math.max(0.45, 1.15 * strokeUnit);
      ctx.beginPath();
      ctx.moveTo(halfL * 0.72, halfS * 0.65);
      ctx.lineTo(halfL * 1.15, halfS * 0.95);
      ctx.stroke();
      break;
    }
    default: {
      // inn, tavern, custom: cozy L-yard inn with warm hearth glow or gabled civic portico
      ctx.strokeStyle = 'rgba(255, 250, 238, 0.65)';
      ctx.lineWidth = Math.max(0.45, 1.3 * strokeUnit);
      ctx.beginPath();
      ctx.moveTo(-halfL * 0.84, 0);
      ctx.lineTo(halfL * 0.84, 0);
      ctx.stroke();

      if (lm.category === 'inn' || lm.category === 'tavern') {
        ctx.fillStyle = palette.landmarkCourtyardFill;
        ctx.fillRect(-halfL * 0.65, halfS * 0.28, halfL * 0.56, halfS * 0.58);
        ctx.fillStyle = '#b99352';
        ctx.strokeStyle = palette.buildingStroke;
        ctx.lineWidth = Math.max(0.28, 0.7 * strokeUnit);
        ctx.beginPath();
        ctx.arc(halfL * 0.48, -halfS * 0.32, Math.max(0.95, r * 0.22), 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      } else {
        ctx.strokeStyle = colors.accent;
        ctx.globalAlpha = 0.65;
        ctx.lineWidth = Math.max(0.38, 0.95 * strokeUnit);
        ctx.strokeRect(-halfL * 0.6, -halfS * 0.55, halfL * 1.2, halfS * 1.1);
        ctx.globalAlpha = 1;
      }
      break;
    }
  }

  ctx.restore();
}

/**
 * Draws a vertical connectivity facility (`stairway` / `elevator` / `ramp` / `portal`)
 * with architectural symbol and pre-solved collision-free directional caption pill on Canvas 2D.
 */
function drawVerticalLinkCanvas(
  ctx: CanvasRenderingContext2D,
  placedLink: PlacedVerticalLinkPillItem,
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
  scaleComp: number,
): void {
  const link = placedLink.link;
  const [x, y] = link.position;
  const r = placedLink.iconRadius;
  const accent = resolveVerticalLinkColor(link.kind, palette, theme);

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // Soft drop shadow
  ctx.fillStyle = palette.buildingShadow;
  ctx.beginPath();
  ctx.arc(x + 1.8 * scaleComp, y + 2.2 * scaleComp, r + 1.5 * scaleComp, 0, Math.PI * 2);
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
    ctx.lineWidth = Math.max(0.3, 1.75 * scaleComp);
    ctx.stroke();

    // Inner elevator shaft X-cage
    const cage = r * 0.46;
    ctx.strokeStyle = palette.verticalLinkStroke;
    ctx.lineWidth = Math.max(0.2, 1.1 * scaleComp);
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
    ctx.lineWidth = Math.max(0.32, 1.8 * scaleComp);
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    ctx.setLineDash([2.6 * scaleComp, 2.2 * scaleComp]);
    ctx.lineWidth = Math.max(0.2, 1.1 * scaleComp);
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
    ctx.lineWidth = Math.max(0.3, 1.75 * scaleComp);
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
    ctx.lineWidth = Math.max(0.26, 1.45 * scaleComp);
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
    ctx.lineWidth = Math.max(0.3, 1.75 * scaleComp);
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
    ctx.lineWidth = Math.max(0.22, 1.25 * scaleComp);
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

  // Compact directional tag pill (`▲ 往二层` / `▼ 往一层`) at globally solved zero-overlap coordinates
  const caption = placedLink.caption;
  const fs = Math.max(1.4, 9.2 * scaleComp);
  ctx.font = `600 ${fs}px ${theme.typography.sansFamily}`;
  const [px, py] = placedLink.pillCenter;
  const pillW = Math.max(placedLink.pillWidth, ctx.measureText(caption).width + 10 * scaleComp);
  const pillH = placedLink.pillHeight;

  ctx.fillStyle = palette.verticalLinkBg;
  ctx.globalAlpha = 0.92;
  ctx.strokeStyle = accent;
  ctx.lineWidth = Math.max(0.22, 1.15 * scaleComp);
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(px - pillW * 0.5, py - pillH * 0.5, pillW, pillH, pillH * 0.45);
  } else {
    ctx.rect(px - pillW * 0.5, py - pillH * 0.5, pillW, pillH);
  }
  ctx.fill();
  ctx.stroke();
  ctx.globalAlpha = 1;

  ctx.fillStyle = palette.verticalLinkText;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(caption, px, py + 0.4 * scaleComp);

  ctx.restore();
}

function drawMicroContoursCanvas(
  ctx: CanvasRenderingContext2D,
  layout: StreetLayoutScene,
  palette: StreetLayoutPalette,
  scaleComp: number,
  unitScale: number,
  clipBounds?: BBox,
): void {
  const levels = layout.microContours;
  if (!levels || levels.length === 0) return;
  const strokeScale = Math.min(Math.max(0.55, unitScale), scaleComp);
  const minorW = Math.max(0.32, 0.72 * strokeScale);
  const indexW = Math.max(0.52, 1.12 * strokeScale);

  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  // Pass A: Thin delicate minor terrain contours
  ctx.strokeStyle = palette.microContourMinor;
  ctx.lineWidth = minorW;
  ctx.beginPath();
  for (let i = 0; i < levels.length; i += 1) {
    const lvl = levels[i];
    if (lvl.isIndex) continue;
    for (let p = 0; p < lvl.polylines.length; p += 1) {
      const poly = lvl.polylines[p];
      if (poly.length < 2) continue;
      if (clipBounds && !isPolyNearClip(poly, clipBounds, 32)) continue;
      traceLine(ctx, poly);
    }
  }
  ctx.stroke();

  // Pass B: Slightly bolder index terrain contours
  ctx.strokeStyle = palette.microContourIndex;
  ctx.lineWidth = indexW;
  ctx.beginPath();
  for (let i = 0; i < levels.length; i += 1) {
    const lvl = levels[i];
    if (!lvl.isIndex) continue;
    for (let p = 0; p < lvl.polylines.length; p += 1) {
      const poly = lvl.polylines[p];
      if (poly.length < 2) continue;
      if (clipBounds && !isPolyNearClip(poly, clipBounds, 32)) continue;
      traceLine(ctx, poly);
    }
  }
  ctx.stroke();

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
  const viewportScale =
    typeof options.viewportScale === 'number' &&
    Number.isFinite(options.viewportScale) &&
    options.viewportScale > 0
      ? options.viewportScale
      : 1;
  const unitScale = resolveLayoutUnitScale(layout);
  const labelScaleComp = resolveStreetLabelScaleComp(viewportScale, scaleComp);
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

      // Aged parchment edge patina / foxing vignette + subtle central lift
      if (bg === 'theme') {
        ctx.save();
        ctx.translate(w * 0.5, h * 0.5);
        ctx.scale(Math.max(1, w * 0.58), Math.max(1, h * 0.58));
        const grad = ctx.createRadialGradient(0, 0, 0.14, 0, 0, 1.0);
        grad.addColorStop(0, theme.isDark ? 'rgba(200, 165, 102, 0.04)' : 'rgba(255, 249, 232, 0.18)');
        grad.addColorStop(0.66, 'rgba(0, 0, 0, 0)');
        grad.addColorStop(1, theme.isDark ? 'rgba(4, 7, 14, 0.36)' : 'rgba(98, 72, 42, 0.18)');
        ctx.fillStyle = grad;
        ctx.fillRect(-1.1, -1.1, 2.2, 2.2);
        ctx.restore();
      }

      if (options.paperTile && theme.land.paperTextureOpacity > 0) {
        const pattern = ctx.createPattern(options.paperTile, 'repeat');
        if (pattern) {
          ctx.globalAlpha =
            theme.id === 'parchment-fantasy'
              ? Math.max(0.38, Math.min(0.54, theme.land.paperTextureOpacity * 1.45))
              : theme.id === 'dark-tactical'
                ? 0.28
                : Math.min(0.22, theme.land.paperTextureOpacity);
          ctx.fillStyle = pattern;
          ctx.fillRect(rx0, ry0, rw, rh);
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

  const wallRings = resolveStreetWallRings(layout);
  const suburbZones = layout.suburbZones ?? [];
  const hasExplicitTrees = Array.isArray(layout.trees) && layout.trees.length > 0;
  const p11 = resolvePhase11SurfacePalette(theme, isUnderworld);

  // 0. Subtle city micro-terrain contour lines drawn underneath farm parcels, blocks & roads
  if (layout.microContours && layout.microContours.length > 0) {
    drawMicroContoursCanvas(ctx, layout, palette, scaleComp, unitScale, options.clipBounds);
  }

  // 1. Organic watercolor patchwork agricultural farm parcels (`kind === 'farm'`) with hand-inked furrows, hedgerows & orchards
  const farmBlocks = layout.blocks.filter((b) => b.kind === 'farm');
  if (farmBlocks.length > 0) {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    const farmAmp = clampVal(0.45 * unitScale, 0.18, 0.55);
    for (let i = 0; i < farmBlocks.length; i += 1) {
      const blk = farmBlocks[i];
      if (blk.polygon.length < 3) continue;
      if (options.clipBounds && !isPolyNearClip(blk.polygon, options.clipBounds, 28)) continue;
      const fill =
        palette.farmFills[deterministicHash(blk.id) % palette.farmFills.length];
      const farmRing = jitterClosedRing(blk.polygon, `farm_${blk.id}`, farmAmp, 22);

      // Feathered watercolor bleed beyond the hedge line: fields melt softly into the paper
      // instead of reading as stark floating green islands.
      ctx.beginPath();
      tracePoly(ctx, farmRing);
      ctx.strokeStyle = fill;
      ctx.globalAlpha = 0.1;
      ctx.lineWidth = Math.max(6, 18 * unitScale);
      ctx.stroke();
      ctx.globalAlpha = 0.16;
      ctx.lineWidth = Math.max(3, 9 * unitScale);
      ctx.stroke();
      ctx.globalAlpha = 1;

      ctx.beginPath();
      tracePoly(ctx, farmRing);
      ctx.fillStyle = fill;
      ctx.fill();

      // Pooled pigment along the inner edge (clipped to the parcel)
      ctx.save();
      ctx.beginPath();
      tracePoly(ctx, farmRing);
      ctx.clip('nonzero');
      ctx.strokeStyle = palette.treeCanopyDark;
      ctx.globalAlpha = 0.09;
      ctx.lineWidth = Math.max(5, 15 * unitScale);
      ctx.beginPath();
      tracePoly(ctx, farmRing);
      ctx.stroke();
      ctx.globalAlpha = 0.11;
      ctx.lineWidth = Math.max(2.4, 6 * unitScale);
      ctx.stroke();
      ctx.restore();

      const furrows = computeFarmFurrows(blk.polygon, Math.max(6.2, 8.8 * Math.max(0.7, unitScale)));
      if (furrows.length > 0) {
        ctx.strokeStyle = palette.farmFurrow;
        ctx.lineWidth = Math.max(0.38, 0.62 * Math.min(unitScale, scaleComp));
        ctx.beginPath();
        for (let f = 0; f < furrows.length; f += 1) {
          const [p0, p1] = furrows[f];
          const ctrl = computeFarmFurrowControl(p0, p1, i, f, unitScale);
          ctx.moveTo(p0[0], p0[1]);
          ctx.quadraticCurveTo(ctrl[0], ctrl[1], p1[0], p1[1]);
        }
        ctx.stroke();
      }

      // Soft multi-lobe muted sage/olive orchard trees inside ~1/3 of outer transition fields
      const orchardTrees = computeFarmOrchardTrees(blk.polygon, blk.id, unitScale);
      if (orchardTrees.length > 0) {
        ctx.fillStyle = palette.treeShadow;
        ctx.beginPath();
        for (let oi = 0; oi < orchardTrees.length; oi += 1) {
          const ot = orchardTrees[oi];
          ctx.moveTo(ot.pos[0] + ot.r * 0.38 + ot.r * 0.9, ot.pos[1] + ot.r * 0.42);
          ctx.arc(ot.pos[0] + ot.r * 0.38, ot.pos[1] + ot.r * 0.42, ot.r * 0.9, 0, Math.PI * 2);
        }
        ctx.fill('nonzero');

        ctx.fillStyle = palette.treeCanopyMid;
        ctx.strokeStyle = palette.treeStroke;
        ctx.lineWidth = Math.max(0.24, 0.52 * Math.min(unitScale, scaleComp));
        ctx.beginPath();
        for (let oi = 0; oi < orchardTrees.length; oi += 1) {
          const ot = orchardTrees[oi];
          ctx.moveTo(ot.pos[0] + ot.r, ot.pos[1]);
          ctx.arc(ot.pos[0], ot.pos[1], ot.r, 0, Math.PI * 2);
        }
        ctx.fill('nonzero');
        ctx.globalAlpha = 0.52;
        ctx.stroke();
        ctx.globalAlpha = 1;

        ctx.fillStyle = palette.treeCanopyLight;
        ctx.beginPath();
        for (let oi = 0; oi < orchardTrees.length; oi += 1) {
          const ot = orchardTrees[oi];
          ctx.moveTo(ot.pos[0] - ot.r * 0.25 + ot.r * 0.45, ot.pos[1] - ot.r * 0.25);
          ctx.arc(ot.pos[0] - ot.r * 0.25, ot.pos[1] - ot.r * 0.25, ot.r * 0.45, 0, Math.PI * 2);
        }
        ctx.fill('nonzero');
      }

      // Delicate hedgerow shrubs hugging farm boundaries
      const hedges = computeFarmHedgerowDots(blk.polygon, blk.id, unitScale);
      if (hedges.length > 0) {
        ctx.fillStyle = palette.treeCanopyDark;
        ctx.globalAlpha = 0.56;
        ctx.beginPath();
        for (let hi = 0; hi < hedges.length; hi += 1) {
          const hd = hedges[hi];
          ctx.moveTo(hd.pos[0] + hd.r, hd.pos[1]);
          ctx.arc(hd.pos[0], hd.pos[1], hd.r, 0, Math.PI * 2);
        }
        ctx.fill('nonzero');
        ctx.globalAlpha = 1;
      }

      ctx.beginPath();
      tracePoly(ctx, farmRing);
      // Soft hand-inked hedgerow band under the fine ink border
      ctx.strokeStyle = palette.treeCanopyDark;
      ctx.globalAlpha = 0.28;
      ctx.lineWidth = Math.max(1.0, 1.8 * unitScale);
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.strokeStyle = palette.farmBorder;
      ctx.lineWidth = Math.max(0.45, 0.78 * Math.min(unitScale, scaleComp));
      ctx.stroke();
    }
    ctx.restore();
  }

  // 1b. Gate suburbs (`suburbZones`) ground pads outside the outer wall (drawn before moats & walls!)
  if (suburbZones.length > 0) {
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    for (let i = 0; i < suburbZones.length; i += 1) {
      const sub = suburbZones[i];
      if (sub.polygon.length < 3) continue;
      if (options.clipBounds && !isPolyNearClip(sub.polygon, options.clipBounds, 24)) continue;
      ctx.beginPath();
      tracePoly(ctx, sub.polygon);
      ctx.fillStyle = palette.suburbFill;
      ctx.fill();
      ctx.strokeStyle = palette.suburbStroke;
      ctx.lineWidth = Math.max(0.65, 0.85 * scaleComp);
      ctx.stroke();
    }
    ctx.restore();
  }

  // 2. Functional urban district blocks (`blocks` excluding `'farm'`) — drawn BEFORE moats & waterFeatures
  //    so through-rivers, moats, and split river-island canals flow continuously without opaque block clipping.
  const urbanBlocks = layout.blocks.filter((b) => b.kind !== 'farm');
  if (urbanBlocks.length > 0) {
    const blockStrokeW = Math.max(0.28, 0.85 * Math.min(unitScale, scaleComp));
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    for (let i = 0; i < urbanBlocks.length; i += 1) {
      const blk = urbanBlocks[i];
      if (blk.polygon.length < 3) continue;
      if (options.clipBounds && !isPolyNearClip(blk.polygon, options.clipBounds, 24)) continue;
      ctx.beginPath();
      tracePoly(ctx, blk.polygon);
      ctx.fillStyle = palette.blockFills[blk.kind] ?? palette.blockFills.residential;
      ctx.fill();
      ctx.strokeStyle = palette.blockStroke;
      ctx.lineWidth = blockStrokeW;
      ctx.stroke();

      if (blk.kind === 'park' && !hasExplicitTrees) {
        const dots = computeParkTreeDots(blk.polygon, blk.id);
        const dotR = Math.max(1.8, 4.2 * unitScale);
        for (let d = 0; d < dots.length; d += 1) {
          const [tx, ty] = dots[d];
          ctx.beginPath();
          ctx.arc(tx, ty, dotR, 0, Math.PI * 2);
          ctx.fillStyle = palette.parkTreeFill;
          ctx.fill();
          ctx.strokeStyle = palette.parkTreeStroke;
          ctx.lineWidth = Math.max(0.26, 0.75 * Math.min(unitScale, scaleComp));
          ctx.stroke();
        }
      } else if (blk.kind === 'plaza' && !blk.id.startsWith('plaza-bridgehead-') && blk.id !== 'plaza-palace-ring') {
        const [px, py] = computePolygonCentroid(blk.polygon);
        const outerR = Math.max(2.8, 7.2 * unitScale);
        const innerR = Math.max(1.2, 3.1 * unitScale);
        ctx.beginPath();
        ctx.arc(px, py, outerR, 0, Math.PI * 2);
        ctx.strokeStyle = palette.blockStroke;
        ctx.lineWidth = Math.max(0.32, 0.95 * Math.min(unitScale, scaleComp));
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(px, py, innerR, 0, Math.PI * 2);
        ctx.stroke();
      }

      // Open interior courtyard / garden center carved out by perimeter-block layout
      if (blk.courtyard && blk.courtyard.length >= 3) {
        const isGarden = Boolean(blk.hasCourtyardGarden);
        ctx.beginPath();
        tracePoly(ctx, blk.courtyard);
        ctx.fillStyle = isGarden ? p11.gardenFill : p11.stoneFill;
        ctx.fill('nonzero');
        ctx.strokeStyle = isGarden ? p11.gardenStroke : p11.stoneStroke;
        ctx.lineWidth = Math.max(0.28, 0.85 * Math.min(unitScale, scaleComp));
        ctx.stroke();

        if (isGarden) {
          const [gcx, gcy] = computePolygonCentroid(blk.courtyard);
          const [gMinX, gMinY, gMaxX, gMaxY] = computePolygonBounds(blk.courtyard);
          const gW = gMaxX - gMinX;
          const gH = gMaxY - gMinY;
          if (gW >= 12 * unitScale && gH >= 12 * unitScale) {
            ctx.strokeStyle = p11.gardenPath;
            ctx.lineWidth = Math.max(0.42, 1.3 * Math.min(unitScale, scaleComp));
            ctx.beginPath();
            ctx.moveTo(gcx - gW * 0.28, gcy);
            ctx.lineTo(gcx + gW * 0.28, gcy);
            ctx.moveTo(gcx, gcy - gH * 0.28);
            ctx.lineTo(gcx, gcy + gH * 0.28);
            ctx.stroke();

            ctx.fillStyle = p11.shrubFill;
            const sr = Math.max(1.1, Math.min(3.2, Math.min(gW, gH) * 0.09));
            for (const sx of [-1, 1] as const) {
              for (const sy of [-1, 1] as const) {
                ctx.beginPath();
                ctx.arc(gcx + sx * gW * 0.16, gcy + sy * gH * 0.16, sr, 0, Math.PI * 2);
                ctx.fill();
              }
            }
          }
        }
      }
    }
    ctx.restore();
  }

  // 3. Fortification moats (strictly `'nonzero'` annular rings) + Water features + Piers + Sailboats
  for (let i = 0; i < wallRings.length; i += 1) {
    if (wallRings[i].hasMoat) {
      drawMoatRingCanvas(ctx, wallRings[i], palette, scaleComp, unitScale);
    }
  }

  if (layout.waterFeatures.length > 0) {
    const waterStrokeFactor = Math.min(unitScale, scaleComp);
    const bankWobbleAmp = clampVal(0.48 * unitScale, 0.2, 0.62);
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (let i = 0; i < layout.waterFeatures.length; i += 1) {
      const wf = layout.waterFeatures[i];
      if (wf.polygon.length >= 3) {
        const wPoly = jitterClosedRing(wf.polygon, `wf_${wf.id}`, bankWobbleAmp, 20);

        // Cut-stone river embankment masonry edging (Paris 1572 quay walls)
        if (wf.kind === 'river' || wf.kind === 'canal') {
          ctx.beginPath();
          tracePoly(ctx, wPoly);
          ctx.strokeStyle = p11.embankmentShadow;
          ctx.lineWidth = Math.max(2.8, 8.6 * unitScale);
          ctx.stroke();

          ctx.strokeStyle = p11.embankmentStone;
          ctx.lineWidth = Math.max(2.1, 6.2 * unitScale);
          ctx.stroke();

          ctx.strokeStyle = p11.embankmentRim;
          ctx.lineWidth = Math.max(0.5, 1.45 * waterStrokeFactor);
          ctx.setLineDash([Math.max(2.4, 5.8 * unitScale), Math.max(1.6, 4.0 * unitScale)]);
          ctx.stroke();
          ctx.setLineDash([]);
        }

        // Base dusty cerulean / slate-teal watercolor wash
        ctx.beginPath();
        tracePoly(ctx, wPoly);
        ctx.fillStyle = palette.waterFill;
        ctx.fill('nonzero');

        // Clipped copperplate bank-edge watercolor darkening + parallel shoreline wave contour hatching!
        ctx.save();
        ctx.beginPath();
        tracePoly(ctx, wPoly);
        ctx.clip('nonzero');

        // Soft multi-band bank watercolor darkening wash (authentic pooling along quay & harbor shorelines)
        const washBands: ReadonlyArray<readonly [number, number]> = [
          [20 * unitScale, 0.12],
          [11 * unitScale, 0.17],
          [4.8 * unitScale, 0.24],
        ];
        ctx.strokeStyle = palette.waterStroke;
        for (let bi = 0; bi < washBands.length; bi += 1) {
          const [bw, ba] = washBands[bi];
          ctx.globalAlpha = ba;
          ctx.lineWidth = Math.max(1.6, bw);
          ctx.beginPath();
          tracePoly(ctx, wPoly);
          ctx.stroke();
        }

        // Fine concentric shoreline-following copperplate ripple contours (matching 1572 Paris Seine!)
        const contourBands: ReadonlyArray<readonly [number, number, number, number]> = [
          [5.5, 0.42, 16, 8],
          [12.5, 0.32, 22, 12],
          [21.0, 0.23, 28, 16],
          [32.0, 0.15, 34, 22],
        ];
        ctx.strokeStyle = palette.waterCurrent;
        for (let ci = 0; ci < contourBands.length; ci += 1) {
          const [cw, ca, dOn, dOff] = contourBands[ci];
          ctx.globalAlpha = ca;
          ctx.lineWidth = Math.max(0.32, 0.9 * waterStrokeFactor);
          ctx.setLineDash([Math.max(4, dOn * unitScale), Math.max(3, dOff * unitScale)]);
          ctx.lineDashOffset = ci * 7.5 * unitScale;
          ctx.beginPath();
          tracePoly(ctx, wPoly);
          ctx.stroke();
          // Offset subtle interior halo band for delicate engraved wave feel
          ctx.lineWidth = Math.max(0.4, cw * unitScale);
          ctx.globalAlpha = ca * 0.18;
          ctx.stroke();
        }
        ctx.setLineDash([]);

        // Flow-aligned curved copperplate ripple wavelets strictly inside water polygon
        const ripples = computeWaterRippleSegments(wf, unitScale);
        if (ripples.length > 0) {
          ctx.strokeStyle = palette.waterCurrent;
          ctx.globalAlpha = theme.id === 'dark-tactical' ? 0.56 : 0.62;
          ctx.lineWidth = Math.max(0.3, 0.78 * waterStrokeFactor);
          ctx.beginPath();
          for (let ri = 0; ri < ripples.length; ri += 1) {
            traceLine(ctx, ripples[ri]);
          }
          ctx.stroke();
        }

        ctx.restore();

        // Crisp hand-inked shoreline border
        ctx.globalAlpha = 1;
        ctx.beginPath();
        tracePoly(ctx, wPoly);
        ctx.strokeStyle = palette.waterStroke;
        ctx.lineWidth = Math.max(0.55, 1.45 * waterStrokeFactor);
        ctx.stroke();
      }

      if (wf.centerline && wf.centerline.length >= 2) {
        const flowLine = jitterPolyline(wf.centerline, `wf_cl_${wf.id}`, 0.45 * unitScale, 18);
        ctx.strokeStyle = palette.waterCurrent;
        ctx.globalAlpha = 0.58;
        ctx.lineWidth = Math.max(0.35, 1.0 * waterStrokeFactor);
        ctx.setLineDash([Math.max(5, 14 * unitScale), Math.max(3.8, 10 * unitScale)]);
        ctx.beginPath();
        traceLine(ctx, flowLine);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;
      }

      if (wf.piers && wf.piers.length > 0) {
        const pierShX = 1.8 * unitScale;
        const pierShY = 2.2 * unitScale;
        for (let p = 0; p < wf.piers.length; p += 1) {
          const pier = jitterClosedRing(wf.piers[p], `pier_${wf.id}_${p}`, 0.22 * unitScale, 14);
          if (pier.length < 3) continue;
          ctx.beginPath();
          tracePolyOffset(ctx, pier, pierShX, pierShY);
          ctx.fillStyle = palette.bridgeShadow;
          ctx.fill('nonzero');

          ctx.beginPath();
          tracePoly(ctx, pier);
          ctx.fillStyle = palette.pierFill;
          ctx.fill('nonzero');
          ctx.strokeStyle = palette.pierStroke;
          ctx.lineWidth = Math.max(0.36, 1.05 * waterStrokeFactor);
          ctx.stroke();

          const planks = computeFarmFurrows(wf.piers[p], Math.max(2.2, 5.2 * unitScale));
          if (planks.length > 0) {
            ctx.strokeStyle = palette.pierPlank;
            ctx.lineWidth = Math.max(0.24, 0.72 * waterStrokeFactor);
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

    // Small moored sailboats alongside harbor / river / canal piers
    const dockedBoats = computeDockedSailboats(layout.waterFeatures, layout.metersPerUnit);
    if (dockedBoats.length > 0) {
      drawDockedSailboatsCanvas(ctx, dockedBoats, palette, waterStrokeFactor);
    }
  }

  // 4. Flat ground-level street hierarchy (`dirt_path` -> `alley` -> `street` -> `arterial` -> `rail`)
  //    Only genuinely elevated spans (`monumental_bridge` / `viaduct`) render later above water & roofs!
  if (layout.streets.length > 0) {
    const flatStreets = layout.streets.filter((s) => !isElevatedMonumentalStreet(s));
    const dirtPaths = flatStreets.filter((s) => s.kind === 'dirt_path' && s.points.length >= 2);
    const alleys = flatStreets.filter((s) => s.kind === 'alley' && s.points.length >= 2);
    const streets = flatStreets.filter((s) => s.kind === 'street' && s.points.length >= 2);
    const arterials = flatStreets.filter((s) => s.kind === 'arterial' && s.points.length >= 2);
    const rails = flatStreets.filter((s) => s.kind === 'rail' && s.points.length >= 2);

    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    if (dirtPaths.length > 0) {
      for (let i = 0; i < dirtPaths.length; i += 1) {
        const seg = dirtPaths[i];
        const smoothed = smoothRoutePolyline(seg.points, 3);
        const baseW = Math.max(1.0, seg.width);
        ctx.strokeStyle = palette.dirtBed;
        ctx.lineWidth = baseW;
        ctx.beginPath();
        traceLine(ctx, smoothed);
        ctx.stroke();

        ctx.strokeStyle = palette.dirtVerge;
        ctx.lineWidth = Math.max(0.32, 1.1 * Math.min(unitScale, scaleComp));
        ctx.setLineDash([Math.max(1.8, 4.5 * unitScale), Math.max(1.8, 4.5 * unitScale)]);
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
      isPrimaryCorridor: boolean,
    ): void => {
      if (segs.length === 0) return;
      const smoothedList: Array<{ pts: Vec2[]; w: number; buttCap: boolean }> = [];
      const roadWobble = clampVal(0.28 * unitScale, 0.12, 0.36);
      for (let i = 0; i < segs.length; i += 1) {
        const s = segs[i];
        if (options.clipBounds && !isPolyNearClip(s.points, options.clipBounds, 28)) continue;
        const smoothed = smoothRoutePolyline(s.points, 3);
        const buttCap =
          s.id.startsWith('st-bridge-') ||
          s.id.startsWith('st-imp-axis-') ||
          s.id.startsWith('st-art-in-') ||
          s.id.startsWith('st-port-fan-');
        smoothedList.push({
          pts: jitterPolyline(smoothed, `rd_${s.id}`, isPrimaryCorridor ? roadWobble : roadWobble * 0.7, 18, false),
          w: Math.max(0.75, s.width),
          buttCap,
        });
      }
      if (smoothedList.length === 0) return;

      // Subtle warm torchlight corridor halo on underworld arterial/primary corridors
      if (isUnderworld && isPrimaryCorridor) {
        ctx.strokeStyle = palette.torchGlow;
        for (let i = 0; i < smoothedList.length; i += 1) {
          ctx.lineCap = smoothedList[i].buttCap ? 'butt' : 'round';
          ctx.lineWidth = smoothedList[i].w + Math.max(4, 10 * unitScale);
          ctx.beginPath();
          traceLine(ctx, smoothedList[i].pts);
          ctx.stroke();
        }
      }

      ctx.strokeStyle = casingColor;
      for (let i = 0; i < smoothedList.length; i += 1) {
        ctx.lineCap = smoothedList[i].buttCap ? 'butt' : 'round';
        ctx.lineWidth = smoothedList[i].w + casingDelta;
        ctx.beginPath();
        traceLine(ctx, smoothedList[i].pts);
        ctx.stroke();
      }
      ctx.strokeStyle = fillColor;
      for (let i = 0; i < smoothedList.length; i += 1) {
        ctx.lineCap = smoothedList[i].buttCap ? 'butt' : 'round';
        ctx.lineWidth = smoothedList[i].w;
        ctx.beginPath();
        traceLine(ctx, smoothedList[i].pts);
        ctx.stroke();
      }
      ctx.lineCap = 'round';
    };

    const alleyCasingW = Math.max(0.28, 1.5 * unitScale);
    const streetCasingW = Math.max(0.42, 2.1 * unitScale);
    const arterialCasingW = Math.max(0.62, 2.9 * unitScale);
    drawCasedStreetTier(alleys, palette.alleyCasing, palette.alleyFill, alleyCasingW, false);
    drawCasedStreetTier(streets, palette.streetCasing, palette.streetFill, streetCasingW, true);
    drawCasedStreetTier(arterials, palette.arterialCasing, palette.arterialFill, arterialCasingW, true);

    const groundAvenues = flatStreets.filter(
      (s) => s.style === 'grand_avenue' && !s.elevated && s.points.length >= 2,
    );
    if (groundAvenues.length > 0) {
      drawCasedStreetTier(
        groundAvenues,
        p11.monumentalParapet,
        p11.monumentalDeck,
        arterialCasingW * 1.15,
        true,
      );
    }

    for (let i = 0; i < rails.length; i += 1) {
      drawStreetRailCanvas(ctx, rails[i], palette, theme, scaleComp, unitScale);
    }

    ctx.restore();
  }

  // 5. Bridges spanning over waterways & stone moat gate causeways
  for (let i = 0; i < layout.waterFeatures.length; i += 1) {
    const bridges = layout.waterFeatures[i].bridges;
    if (!bridges || bridges.length === 0) continue;
    for (let b = 0; b < bridges.length; b += 1) {
      drawBridgeCanvas(ctx, bridges[b], palette, scaleComp, unitScale);
    }
  }
  for (let i = 0; i < wallRings.length; i += 1) {
    if (wallRings[i].hasMoat) {
      drawMoatGateCausewayCanvas(ctx, wallRings[i], palette, scaleComp, unitScale);
    }
  }

  // 6. 2.5D Pitched-Roof Buildings (4,000–10,000+ true-scale synthesized urban + suburb roofs)
  //    Uses O(1) flat Float32Array `clipBounds` culling + per-tier color-batched Canvas paths
  //    + smart far/near zoom LOD for razor-sharp 60 FPS rendering from 25% to 1600%!
  const preparedBuildings = getPreparedStreetBuildings(layout);
  if (preparedBuildings.buildings.length > 0) {
    const clip = options.clipBounds;
    const pad = 6 * unitScale + 2;
    const cMinX = clip ? clip[0] - pad : -Infinity;
    const cMinY = clip ? clip[1] - pad : -Infinity;
    const cMaxX = clip ? clip[2] + pad : Infinity;
    const cMaxY = clip ? clip[3] + pad : Infinity;
    const { buildings, jitteredPolys, bboxes, facets, tierRanges } = preparedBuildings;
    const isCloseZoom = viewportScale >= 1.5;
    const isDenseTrueScale = unitScale < 0.85;

    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    // Collect visible indices per tier once via O(1) flat bbox test
    const visibleByTier: [number[], number[], number[]] = [[], [], []];
    let visibleTotal = 0;
    for (let tIdx = 0; tIdx < 3; tIdx += 1) {
      const [start, end] = tierRanges[tIdx];
      const bucket = visibleByTier[tIdx];
      for (let i = start; i < end; i += 1) {
        if (clip) {
          const base = i * 4;
          if (
            bboxes[base + 2] < cMinX ||
            bboxes[base] > cMaxX ||
            bboxes[base + 3] < cMinY ||
            bboxes[base + 1] > cMaxY
          ) {
            continue;
          }
        }
        bucket.push(i);
        visibleTotal += 1;
      }
    }

    if (visibleTotal > 0) {
      // 6a. Batched SE cast shadows across all visible buildings in a single crisp path fill
      ctx.fillStyle = palette.buildingShadow;
      ctx.beginPath();
      for (let tIdx = 0; tIdx < 3; tIdx += 1) {
        const tierNum = (tIdx + 1) as 1 | 2 | 3;
        const [ox, oy] = resolveBuildingShadowOffset(tierNum, unitScale);
        const indices = visibleByTier[tIdx];
        for (let k = 0; k < indices.length; k += 1) {
          tracePolyOffset(ctx, jitteredPolys[indices[k]], ox, oy);
        }
      }
      ctx.fill('nonzero');

      // 6b. Per-tier color-batched two-facet NW/SE pitched roofs, ridge crests & fine outlines
      const ridgeW = isCloseZoom
        ? clampVal(0.9 / viewportScale, 0.06, 0.52)
        : isDenseTrueScale
          ? Math.max(0.16, 0.38 * unitScale)
          : Math.max(0.55, 0.78 * scaleComp);

      for (let tIdx = 0; tIdx < 3; tIdx += 1) {
        const indices = visibleByTier[tIdx];
        if (indices.length === 0) continue;
        const tierNum = (tIdx + 1) as 1 | 2 | 3;

        const litGroups = new Map<string, number[]>();
        const shadedGroups = new Map<string, number[]>();
        const crestGroups = new Map<string, number[]>();
        const strokeGroups = new Map<string, number[]>();

        for (let k = 0; k < indices.length; k += 1) {
          const idx = indices[k];
          const b = buildings[idx];
          const baseRoof = resolveBuildingRoofColor(b, palette, theme);
          const shades = derivePitchedRoofColors(baseRoof, theme.id, isUnderworld);
          const f = facets[idx];

          let litArr = litGroups.get(shades.lit);
          if (!litArr) {
            litArr = [];
            litGroups.set(shades.lit, litArr);
          }
          litArr.push(idx);

          if ((f.shadedPoly && f.shadedPoly.length >= 3) || (f.extraParts && f.extraParts.length > 0)) {
            let shArr = shadedGroups.get(shades.shaded);
            if (!shArr) {
              shArr = [];
              shadedGroups.set(shades.shaded, shArr);
            }
            shArr.push(idx);
          }

          if (f.ridge || (f.extraParts && f.extraParts.length > 0)) {
            let crArr = crestGroups.get(shades.crest);
            if (!crArr) {
              crArr = [];
              crestGroups.set(shades.crest, crArr);
            }
            crArr.push(idx);
          }

          const strokeColor =
            (theme.id === 'dark-tactical' || isUnderworld) &&
            (tierNum === 3 || b.ringRole === 'palace')
              ? '#fbbf24'
              : b.ringRole === 'palace' && theme.id !== 'tracing-overlay'
                ? palette.palaceWallOuter
                : palette.buildingStroke;
          let stArr = strokeGroups.get(strokeColor);
          if (!stArr) {
            stArr = [];
            strokeGroups.set(strokeColor, stArr);
          }
          stArr.push(idx);
        }

        // Batched sunlit NW base roof fills (hand-inked jittered silhouettes)
        for (const [color, group] of litGroups.entries()) {
          ctx.fillStyle = color;
          ctx.beginPath();
          for (let k = 0; k < group.length; k += 1) {
            tracePoly(ctx, jitteredPolys[group[k]]);
          }
          ctx.fill('nonzero');
        }

        // Batched SE shaded pitched roof slope facets
        for (const [color, group] of shadedGroups.entries()) {
          ctx.fillStyle = color;
          ctx.beginPath();
          for (let k = 0; k < group.length; k += 1) {
            const fg = facets[group[k]];
            if (fg.shadedPoly && fg.shadedPoly.length >= 3) tracePoly(ctx, fg.shadedPoly);
            if (fg.extraParts) {
              for (let ep = 0; ep < fg.extraParts.length; ep += 1) {
                const esp = fg.extraParts[ep].shadedPoly;
                if (esp && esp.length >= 3) tracePoly(ctx, esp);
              }
            }
          }
          ctx.fill('nonzero');
        }

        // Subtle copperplate diagonal roof-tile hatch lines on tier 2-3 & close-up shaded slopes
        if (tierNum >= 2 || isCloseZoom) {
          ctx.strokeStyle = isUnderworld || theme.id === 'dark-tactical'
            ? 'rgba(12, 10, 18, 0.34)'
            : 'rgba(56, 36, 20, 0.24)';
          ctx.lineWidth = isCloseZoom
            ? clampVal(0.55 / viewportScale, 0.05, 0.28)
            : Math.max(0.14, 0.26 * unitScale);
          ctx.beginPath();
          const hatchMin = (isCloseZoom ? 3.5 : 5.5) * Math.max(0.5, unitScale);
          const hatchUs = Math.max(0.5, unitScale);
          const addRoofHatch = (r: readonly [Vec2, Vec2]): void => {
            const dx = r[1][0] - r[0][0];
            const dy = r[1][1] - r[0][1];
            const rLen = Math.hypot(dx, dy);
            if (rLen < hatchMin) return;
            const steps = Math.min(5, Math.max(2, Math.floor(rLen / (4.2 * hatchUs))));
            const nx = -dy / rLen;
            const ny = dx / rLen;
            const seSign = nx + ny >= 0 ? 1 : -1;
            const hLen = Math.min(2.6 * hatchUs, rLen * 0.22);
            for (let s = 1; s < steps; s += 1) {
              const t = s / steps;
              const hx = r[0][0] + dx * t;
              const hy = r[0][1] + dy * t;
              ctx.moveTo(hx, hy);
              ctx.lineTo(hx + nx * seSign * hLen, hy + ny * seSign * hLen);
            }
          };
          for (let k = 0; k < indices.length; k += 1) {
            const fh = facets[indices[k]];
            if (fh.shadedPoly && fh.ridge) addRoofHatch(fh.ridge);
            if (fh.extraParts) {
              for (let ep = 0; ep < fh.extraParts.length; ep += 1) {
                const part = fh.extraParts[ep];
                if (part.shadedPoly && part.ridge) addRoofHatch(part.ridge);
              }
            }
          }
          ctx.stroke();
        }

        // Batched crisp sunlit roof ridge crest lines
        ctx.lineWidth = ridgeW;
        for (const [color, group] of crestGroups.entries()) {
          ctx.strokeStyle = color;
          ctx.beginPath();
          for (let k = 0; k < group.length; k += 1) {
            const fg = facets[group[k]];
            if (fg.ridge) {
              ctx.moveTo(fg.ridge[0][0], fg.ridge[0][1]);
              ctx.lineTo(fg.ridge[1][0], fg.ridge[1][1]);
            }
            if (fg.extraParts) {
              for (let ep = 0; ep < fg.extraParts.length; ep += 1) {
                const er = fg.extraParts[ep].ridge;
                if (er) {
                  ctx.moveTo(er[0][0], er[0][1]);
                  ctx.lineTo(er[1][0], er[1][1]);
                }
              }
            }
          }
          ctx.stroke();
        }

        // Compound L-shape / courtyard roofs: crisp valley seams where gable wings meet
        if (isCloseZoom || tierNum >= 2) {
          let seamStarted = false;
          for (let k = 0; k < indices.length; k += 1) {
            const sm = facets[indices[k]].seams;
            if (!sm || sm.length === 0) continue;
            if (!seamStarted) {
              ctx.strokeStyle = isUnderworld || theme.id === 'dark-tactical'
                ? 'rgba(12, 10, 18, 0.46)'
                : 'rgba(72, 44, 24, 0.38)';
              ctx.lineWidth = Math.max(0.1, ridgeW * 0.8);
              ctx.beginPath();
              seamStarted = true;
            }
            for (let s = 0; s < sm.length; s += 1) {
              ctx.moveTo(sm[s][0][0], sm[s][0][1]);
              ctx.lineTo(sm[s][1][0], sm[s][1][1]);
            }
          }
          if (seamStarted) ctx.stroke();
        }

        // Batched architectural perimeter outlines:
        // - Overview (`scale < 1.5`) on dense true-scale cities: ultra-crisp 0.24–0.44u fine hairline
        //   so 6,000–10,000 tiny 10m–18m houses shimmer like an aerial atlas instead of muddy black!
        // - Close-up (`scale >= 1.5` up to `16x`): screen-constant ~0.85–1.15 CSS px architectural pen line!
        const outlineW = isCloseZoom
          ? clampVal(
              (tierNum === 3 ? 1.18 : tierNum === 2 ? 0.96 : 0.82) / viewportScale,
              0.06,
              isDenseTrueScale ? 0.48 : 0.95,
            )
          : isDenseTrueScale
            ? Math.max(
                0.22,
                Math.min(
                  0.48,
                  (tierNum === 3 ? 0.44 : tierNum === 2 ? 0.36 : 0.28) *
                    Math.max(0.85, Math.min(1.25, 0.5 / Math.max(0.34, unitScale))),
                ),
              )
            : Math.max(
                0.6,
                (tierNum === 3 ? 1.18 : tierNum === 2 ? 0.94 : 0.78) * scaleComp,
              );
        ctx.lineWidth = outlineW;
        for (const [strokeColor, group] of strokeGroups.entries()) {
          ctx.strokeStyle = strokeColor;
          ctx.beginPath();
          for (let k = 0; k < group.length; k += 1) {
            tracePoly(ctx, jitteredPolys[group[k]]);
          }
          ctx.stroke();
        }

        // Close-up copperplate engraving: sunlit NW eave highlight just inside the ink outline
        // so every single house reads as a distinct hand-lit volume at 300%-600% zoom.
        if (viewportScale >= 2.4 && indices.length <= 2600) {
          const rimInset = outlineW * 1.25;
          ctx.strokeStyle =
            isUnderworld || theme.id === 'dark-tactical'
              ? 'rgba(226, 232, 240, 0.26)'
              : 'rgba(255, 246, 220, 0.52)';
          ctx.lineWidth = Math.max(0.05, outlineW * 0.7);
          ctx.beginPath();
          for (let k = 0; k < indices.length; k += 1) {
            const ring = jitteredPolys[indices[k]];
            const rn = ring.length;
            if (rn < 3) continue;
            let area2 = 0;
            for (let v = 0; v < rn; v += 1) {
              const pa = ring[v];
              const pb = ring[(v + 1) % rn];
              area2 += pa[0] * pb[1] - pb[0] * pa[1];
            }
            const outSign = area2 >= 0 ? 1 : -1;
            for (let v = 0; v < rn; v += 1) {
              const pa = ring[v];
              const pb = ring[(v + 1) % rn];
              const ex = pb[0] - pa[0];
              const ey = pb[1] - pa[1];
              const eLen = Math.hypot(ex, ey);
              if (eLen < 1.2) continue;
              const onx = (ey / eLen) * outSign;
              const ony = (-ex / eLen) * outSign;
              if (-(onx + ony) * Math.SQRT1_2 < 0.5) continue;
              ctx.moveTo(pa[0] - onx * rimInset, pa[1] - ony * rimInset);
              ctx.lineTo(pb[0] - onx * rimInset, pb[1] - ony * rimInset);
            }
          }
          ctx.stroke();
        }
      }
    }
    ctx.restore();
  }

  // 6c. Striped colorful bazaar market stalls (`marketStalls`)
  if (layout.marketStalls && layout.marketStalls.length > 0) {
    drawMarketStallsCanvas(
      ctx,
      layout.marketStalls,
      palette,
      scaleComp,
      options.clipBounds,
      viewportScale,
    );
  }

  // 6d. Layered botanical park / avenue / grove tree clusters (`trees`)
  if (hasExplicitTrees && layout.trees) {
    drawTreesCanvas(
      ctx,
      layout.trees,
      palette,
      scaleComp,
      options.clipBounds,
      unitScale,
      viewportScale,
    );
  }

  // 7. 16-Category RPG Composite Landmarks Architecture (Courtyards -> 2.5D Wings -> 2.5D Main Halls)
  const landmarks = layout.landmarks ?? [];
  if (landmarks.length > 0) {
    const orderedLandmarks = [...landmarks].sort(
      (a, b) => landmarkSizeOrder(a.size) - landmarkSizeOrder(b.size) || a.id.localeCompare(b.id),
    );
    const lmStrokeScale =
      viewportScale >= 1.5
        ? clampVal(1 / Math.pow(viewportScale, 0.58), 0.2, 1)
        : Math.min(1, Math.max(0.58, unitScale) * scaleComp);
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    for (let i = 0; i < orderedLandmarks.length; i += 1) {
      const lm = orderedLandmarks[i];
      const colors = resolveLandmarkColors(lm, palette, theme);
      const [shX, shY] = landmarkShadowOffset(lm.size, unitScale);
      const wingShades = derivePitchedRoofColors(colors.wingRoof, theme.id, isUnderworld);
      const mainShades = derivePitchedRoofColors(colors.roof, theme.id, isUnderworld);

      // Underworld warm brazier pool beneath each landmark
      if (isUnderworld) {
        const [lx, ly] = resolveLandmarkCenter(lm);
        const glowR = (lm.size === 'monumental' ? 68 : lm.size === 'large' ? 52 : 38) * Math.max(0.55, unitScale);
        const glow = ctx.createRadialGradient(lx, ly, 4 * unitScale, lx, ly, glowR);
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
        ctx.fill('nonzero');

        if (lm.category === 'black_market') {
          ctx.setLineDash([4 * lmStrokeScale, 3 * lmStrokeScale]);
        }
        ctx.strokeStyle =
          lm.size === 'monumental' || lm.category === 'palace' || lm.category === 'black_market'
            ? colors.accent
            : palette.landmarkCourtyardStroke;
        ctx.lineWidth = Math.max(
          0.3,
          (lm.size === 'monumental' ? 1.85 : 1.35) * lmStrokeScale,
        );
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // 7b. Flanking wings & annex towers (`wings`) with 2.5D two-facet pitched roofs
      if (lm.wings && lm.wings.length > 0) {
        for (let wi = 0; wi < lm.wings.length; wi += 1) {
          const wing = lm.wings[wi];
          if (wing.length < 3) continue;
          const wingFacets = computePitchedRoofFacets(wing);

          ctx.beginPath();
          tracePolyOffset(ctx, wing, shX * 0.72, shY * 0.72);
          ctx.fillStyle = palette.buildingShadow;
          ctx.fill('nonzero');

          ctx.beginPath();
          tracePoly(ctx, wing);
          ctx.fillStyle = wingShades.lit;
          ctx.fill('nonzero');

          if (wingFacets.shadedPoly && wingFacets.shadedPoly.length >= 3) {
            ctx.beginPath();
            tracePoly(ctx, wingFacets.shadedPoly);
            ctx.fillStyle = wingShades.shaded;
            ctx.fill('nonzero');
          }

          if (wingFacets.ridge) {
            ctx.strokeStyle = wingShades.crest;
            ctx.lineWidth = Math.max(0.24, 0.92 * lmStrokeScale);
            ctx.beginPath();
            ctx.moveTo(wingFacets.ridge[0][0], wingFacets.ridge[0][1]);
            ctx.lineTo(wingFacets.ridge[1][0], wingFacets.ridge[1][1]);
            ctx.stroke();
          }

          ctx.beginPath();
          tracePoly(ctx, wing);
          ctx.strokeStyle = palette.buildingStroke;
          ctx.lineWidth = Math.max(0.28, 1.15 * lmStrokeScale);
          ctx.stroke();
        }
      }

      // 7c. Main Hall Footprint Volume + SE Drop Shadow + 2.5D Two-Facet Pitched Roof + Category Roof Ornamentation
      if (lm.footprint.length >= 3) {
        const mainFacets = computePitchedRoofFacets(lm.footprint);

        ctx.beginPath();
        tracePolyOffset(ctx, lm.footprint, shX, shY);
        ctx.fillStyle = palette.buildingShadow;
        ctx.fill('nonzero');

        ctx.beginPath();
        tracePoly(ctx, lm.footprint);
        ctx.fillStyle = mainShades.lit;
        ctx.fill('nonzero');

        if (mainFacets.shadedPoly && mainFacets.shadedPoly.length >= 3) {
          ctx.beginPath();
          tracePoly(ctx, mainFacets.shadedPoly);
          ctx.fillStyle = mainShades.shaded;
          ctx.fill('nonzero');
        }
        if (mainFacets.extraParts && mainFacets.extraParts.length > 0) {
          ctx.fillStyle = mainShades.shaded;
          ctx.beginPath();
          for (let ep = 0; ep < mainFacets.extraParts.length; ep += 1) {
            const esp = mainFacets.extraParts[ep].shadedPoly;
            if (esp && esp.length >= 3) tracePoly(ctx, esp);
          }
          ctx.fill('nonzero');
        }

        // Crisp dark masonry outline + vibrant category accent trim for monumental/large halls
        ctx.beginPath();
        tracePoly(ctx, lm.footprint);
        ctx.strokeStyle =
          lm.size === 'monumental' || isUnderworld || theme.isDark
            ? colors.accent
            : palette.buildingStroke;
        ctx.lineWidth = Math.max(
          0.35,
          (lm.size === 'monumental' ? 2.1 : lm.size === 'large' ? 1.65 : 1.35) * lmStrokeScale,
        );
        ctx.stroke();

        drawLandmarkRoofDetailCanvas(ctx, lm, colors, palette, lmStrokeScale);
      }
    }

    ctx.restore();
  }

  // 8. Multi-ring stone fortifications (`walls` outer -> inner -> palace, with graceful `wall` fallback)
  if (wallRings.length > 0) {
    for (let wi = 0; wi < wallRings.length; wi += 1) {
      const ring = wallRings[wi];
      const role = resolveWallRingRole(ring, wi, wallRings.length);
      drawWallRingCanvas(ctx, ring, role, palette, scaleComp, unitScale);
    }
  }

  // 8b. Dedicated elevated monumental bridges / viaducts / grand avenues pass (above river, roofs & walls!)
  if (layout.streets.length > 0) {
    drawMonumentalStreetsCanvas(ctx, layout.streets, palette, p11, theme, labelScaleComp, unitScale);
  }

  // 9. Global Zero-Overlap Typography Solver (Landmarks + Vertical Links + District Labels)
  const labelSolution = solveMegacityLabels(layout, {
    sceneWidth: w,
    sceneHeight: h,
    scaleComp: labelScaleComp,
    nameOverrides: options.landmarkNameOverrides,
  });

  // 9a. Subtle low-saturation Chinese district labels (below landmark badges & titles, guaranteed non-overlapping)
  if (labelSolution.districts.length > 0) {
    drawDistrictLabelsCanvas(ctx, labelSolution.districts, palette, theme, labelScaleComp);
  }

  // 9b. NO plastic app-sticker circular badges! Hand-inked architectural plans speak for themselves.
  //     Render delicate engraved leader lines + crisp classical serif landmark titles in rich sepia ink.
  if (landmarks.length > 0) {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    // Draw crisp ultra-fine leader lines for any displaced dense-cluster landmark titles
    for (let i = 0; i < labelSolution.landmarks.length; i += 1) {
      const item = labelSolution.landmarks[i];
      if (!item.leaderLine) continue;
      const [p0, p1] = item.leaderLine;
      ctx.strokeStyle = palette.leaderLineHalo;
      ctx.lineWidth = Math.max(0.38, 2.4 * labelScaleComp);
      ctx.beginPath();
      ctx.moveTo(p0[0], p0[1]);
      ctx.lineTo(p1[0], p1[1]);
      ctx.stroke();

      ctx.strokeStyle = palette.leaderLineStroke;
      ctx.lineWidth = Math.max(0.2, 0.95 * labelScaleComp);
      ctx.beginPath();
      ctx.moveTo(p0[0], p0[1]);
      ctx.lineTo(p1[0], p1[1]);
      ctx.stroke();

      ctx.fillStyle = palette.leaderLineStroke;
      ctx.beginPath();
      ctx.arc(p0[0], p0[1], Math.max(0.35, 1.5 * labelScaleComp), 0, Math.PI * 2);
      ctx.fill();
    }

    // Draw collision-free landmark titles in classical serif ink with soft warm parchment halo
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const labelFontFamily =
      theme.id === 'modern-atlas'
        ? theme.typography.sansFamily
        : CLASSICAL_SERIF_FONT;

    for (let i = 0; i < labelSolution.landmarks.length; i += 1) {
      const item = labelSolution.landmarks[i];
      if (item.leaderLine) {
        // Subtle parchment cartouche backing on leader-linked callout titles
        const pw = item.box[2] - item.box[0];
        const ph = item.box[3] - item.box[1];
        ctx.fillStyle = palette.landmarkLabelHalo;
        ctx.globalAlpha = 0.88;
        ctx.strokeStyle = palette.leaderLineStroke;
        ctx.lineWidth = Math.max(0.2, 0.85 * labelScaleComp);
        ctx.beginPath();
        if (typeof ctx.roundRect === 'function') {
          ctx.roundRect(item.box[0], item.box[1], pw, ph, ph * 0.3);
        } else {
          ctx.rect(item.box[0], item.box[1], pw, ph);
        }
        ctx.fill();
        ctx.stroke();
        ctx.globalAlpha = 1;
      }

      ctx.font = `${item.fontWeight} ${item.fontSize}px ${labelFontFamily}`;
      ctx.strokeStyle = palette.landmarkLabelHalo;
      ctx.lineWidth = Math.max(0.65, 3.8 * labelScaleComp);
      ctx.strokeText(item.displayName, item.anchor[0], item.anchor[1]);
      ctx.fillStyle = palette.landmarkLabelFill;
      ctx.fillText(item.displayName, item.anchor[0], item.anchor[1]);
    }

    ctx.restore();
  }

  // 10. Vertical Connectivity Facilities (`stairway` / `elevator` / `ramp` / `portal`)
  if (labelSolution.verticalLinks.length > 0) {
    for (let i = 0; i < labelSolution.verticalLinks.length; i += 1) {
      drawVerticalLinkCanvas(
        ctx,
        labelSolution.verticalLinks[i],
        palette,
        theme,
        labelScaleComp,
      );
    }
  }

  // 11. Upright Tangent-Aligned Curved Street Names (`street.name`, `isLandmarkStreet`)
  if (layout.streets.length > 0) {
    const streetLabels = computeStreetLabelPlacements(
      layout.streets,
      labelSolution.obstacleBoxes,
      labelSolution.landmarkCenters,
      labelScaleComp,
      labelSolution.obstacleField,
    );
    if (streetLabels.length > 0) {
      ctx.save();
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      const streetFamily =
        theme.id === 'modern-atlas'
          ? theme.typography.sansFamily
          : CLASSICAL_SERIF_FONT;

      for (let i = 0; i < streetLabels.length; i += 1) {
        const sl = streetLabels[i];
        ctx.save();
        ctx.translate(sl.position[0], sl.position[1]);
        ctx.rotate(sl.angleRad);
        ctx.font = `${sl.isLandmarkStreet ? 'italic 600' : 'italic 500'} ${sl.fontSize}px ${streetFamily}`;
        ctx.globalAlpha = sl.isLandmarkStreet ? 0.96 : 0.85;
        ctx.strokeStyle = palette.streetLabelHalo;
        ctx.lineWidth = Math.max(0.45, 3.1 * labelScaleComp);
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
export function drawStreetLayoutBoundaryAnchors(
  ctx: CanvasRenderingContext2D,
  anchors: readonly BoundaryAnchor[],
  layout: StreetLayoutScene,
  sceneWidth: number,
  sceneHeight: number,
  theme: ThemeTokens,
  viewportScale = 1,
): void {
  if (!anchors.length) return;
  const safeScale = Math.max(0.35, Number.isFinite(viewportScale) ? viewportScale : 1);
  const inv = 1 / Math.pow(safeScale, 0.55);

  const fontSize = Math.max(9.2, Math.min(12.2, 10.6 * inv));
  const padX = 8.5 * inv;
  const pillH = Math.max(18, 21 * inv);
  const margin = 12 * inv;

  // Measure outer city wall bounding box so edge signposts stay cleanly OUTSIDE the fortification ring!
  const wallRings = resolveStreetWallRings(layout);
  let wMinX = sceneWidth * 0.25;
  let wMinY = sceneHeight * 0.2;
  let wMaxX = sceneWidth * 0.75;
  let wMaxY = sceneHeight * 0.8;
  let hasWallBBox = false;
  if (wallRings.length > 0) {
    let bx0 = Infinity;
    let by0 = Infinity;
    let bx1 = -Infinity;
    let by1 = -Infinity;
    for (let wi = 0; wi < wallRings.length; wi += 1) {
      const ring = wallRings[wi].outerRing;
      for (let i = 0; i < ring.length; i += 1) {
        const x = ring[i][0];
        const y = ring[i][1];
        if (x < bx0) bx0 = x;
        if (y < by0) by0 = y;
        if (x > bx1) bx1 = x;
        if (y > by1) by1 = y;
      }
    }
    if (Number.isFinite(bx0) && bx1 > bx0 && by1 > by0) {
      wMinX = bx0;
      wMinY = by0;
      wMaxX = bx1;
      wMaxY = by1;
      hasWallBBox = true;
    }
  }

  const isDark = theme.isDark || isUnderworldStreetLayout(layout);
  const pillBg = isDark ? 'rgba(20, 26, 38, 0.9)' : 'rgba(244, 234, 210, 0.93)';
  const pillBorder = isDark ? '#c8a566' : '#6c5035';
  const textFill = isDark ? '#f2e5c6' : '#2f1e10';
  const family = theme.id === 'modern-atlas' ? theme.typography.sansFamily : CLASSICAL_SERIF_FONT;

  const formatText = (a: BoundaryAnchor): string => {
    const arrow =
      a.edge === 'north' ? '↑ ' : a.edge === 'south' ? '↓ ' : a.edge === 'west' ? '← ' : '→ ';
    const raw = (a.label || '').trim();
    const cleaned = raw.replace(/^[↑↓←→]\s*/, '');
    return `${arrow}${cleaned || '外道'}`;
  };

  ctx.save();
  ctx.font = `600 ${fontSize}px ${family}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  const placed: BBox[] = [];

  for (let i = 0; i < anchors.length; i += 1) {
    const a = anchors[i];
    const label = formatText(a);
    const textW = ctx.measureText(label).width;
    const pillW = Math.min(sceneWidth * 0.3, Math.max(70 * inv, textW + padX * 2));
    const hw = pillW * 0.5;
    const hh = pillH * 0.5;

    const rawX = Number.isFinite(a.position[0])
      ? a.position[0]
      : a.edge === 'west'
        ? 0
        : a.edge === 'east'
          ? sceneWidth
          : a.edgeOffset * sceneWidth;
    const rawY = Number.isFinite(a.position[1])
      ? a.position[1]
      : a.edge === 'north'
        ? 0
        : a.edge === 'south'
          ? sceneHeight
          : a.edgeOffset * sceneHeight;

    let cx = clampVal(rawX, margin + hw, sceneWidth - margin - hw);
    let cy = clampVal(rawY, margin + hh, sceneHeight - margin - hh);

    if (a.edge === 'north') {
      // Stay cleanly in outer parchment band strictly ABOVE the north wall ring
      const idealOutside = hasWallBBox ? wMinY - hh - 10 * inv : margin + hh;
      cy = clampVal(Math.min(idealOutside, margin + hh + 12 * inv), margin + hh, Math.max(margin + hh, sceneHeight * 0.14));
    } else if (a.edge === 'south') {
      const idealOutside = hasWallBBox ? wMaxY + hh + 10 * inv : sceneHeight - margin - hh;
      cy = clampVal(Math.max(idealOutside, sceneHeight - margin - hh - 12 * inv), sceneHeight * 0.84, sceneHeight - margin - hh);
    } else if (a.edge === 'west') {
      const idealOutside = hasWallBBox ? wMinX - hw - 10 * inv : margin + hw;
      cx = clampVal(Math.min(idealOutside, margin + hw + 10 * inv), margin + hw, Math.max(margin + hw, sceneWidth * 0.16));
    } else {
      const idealOutside = hasWallBBox ? wMaxX + hw + 10 * inv : sceneWidth - margin - hw;
      cx = clampVal(Math.max(idealOutside, sceneWidth - margin - hw - 10 * inv), sceneWidth * 0.84, sceneWidth - margin - hw);
    }

    // Nudge lightly along edge tangent if overlapping another signpost on the same edge
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const box: BBox = [cx - hw - 3, cy - hh - 3, cx + hw + 3, cy + hh + 3];
      const hit = placed.some((b) => boxesOverlap(box, b));
      if (!hit) {
        placed.push(box);
        break;
      }
      if (a.edge === 'north' || a.edge === 'south') {
        cx = clampVal(cx + (attempt % 2 === 0 ? 1 : -1) * (pillW + 8), margin + hw, sceneWidth - margin - hw);
      } else {
        cy = clampVal(cy + (attempt % 2 === 0 ? 1 : -1) * (pillH + 8), margin + hh, sceneHeight - margin - hh);
      }
    }

    // Delicate parchment plaque with sepia border (never modern plastic pill!)
    ctx.fillStyle = pillBg;
    ctx.strokeStyle = pillBorder;
    ctx.lineWidth = Math.max(0.75, 1.15 * inv);
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(cx - hw, cy - hh, pillW, pillH, 4 * inv);
    } else {
      ctx.rect(cx - hw, cy - hh, pillW, pillH);
    }
    ctx.fill();
    ctx.stroke();

    // Inner hairline copperplate rule
    ctx.strokeStyle = pillBorder;
    ctx.globalAlpha = 0.32;
    ctx.lineWidth = Math.max(0.35, 0.55 * inv);
    ctx.strokeRect(cx - hw + 2.2 * inv, cy - hh + 2.2 * inv, pillW - 4.4 * inv, pillH - 4.4 * inv);
    ctx.globalAlpha = 1;

    ctx.fillStyle = textFill;
    ctx.fillText(label, cx, cy + 0.3 * inv);
  }

  ctx.restore();
}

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

  // 1. Lower-tier wall ring(s) OR terrace outline
  const refWalls = resolveStreetWallRings(refLayout);
  if (refWalls.length > 0) {
    ctx.strokeStyle = ghostWall;
    ctx.lineWidth = Math.max(2.2, 3.0 * scaleComp);
    ctx.setLineDash([9 * scaleComp, 5 * scaleComp]);
    for (let wi = 0; wi < refWalls.length; wi += 1) {
      const wRing = refWalls[wi];
      ctx.beginPath();
      tracePoly(ctx, wRing.outerRing);
      ctx.stroke();
    }
    ctx.setLineDash([]);

    for (let wi = 0; wi < refWalls.length; wi += 1) {
      const gates = refWalls[wi].gates;
      for (let g = 0; g < gates.length; g += 1) {
        const gp = gates[g].position;
        ctx.beginPath();
        ctx.arc(gp[0], gp[1], 5.5 * scaleComp, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
  } else if (
    refLayout.tierMeta?.terraceOuterRing &&
    refLayout.tierMeta.terraceOuterRing.length >= 3
  ) {
    ctx.strokeStyle = ghostWall;
    ctx.lineWidth = Math.max(2.2, 3.0 * scaleComp);
    ctx.setLineDash([9 * scaleComp, 5 * scaleComp]);
    ctx.beginPath();
    tracePoly(ctx, refLayout.tierMeta.terraceOuterRing);
    ctx.stroke();
    ctx.setLineDash([]);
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

function buildLandmarkRoofDetailSvg(
  lm: RenderedCityLandmark,
  colors: LandmarkVisualStyle,
  palette: StreetLayoutPalette,
  fmt: (n: number) => string,
): string {
  if (lm.footprint.length < 3) return '';
  const [cx, cy] = computePolygonCentroid(lm.footprint);
  const [minX, minY, maxX, maxY] = computePolygonBounds(lm.footprint);
  const spanW = Math.max(4, maxX - minX);
  const spanH = Math.max(4, maxY - minY);
  const r = Math.min(spanW, spanH) * 0.36;
  const angleDeg = (findLongestEdgeAngle(lm.footprint) * 180) / Math.PI;
  const halfL = Math.max(spanW, spanH) * 0.34;
  const halfS = Math.min(spanW, spanH) * 0.28;
  const detailScale = Math.min(1, Math.min(spanW, spanH) / 14);
  const accent = safeColor(colors.accent, '#b59352');
  const wingFill = safeColor(colors.wingRoof, '#8c5d48');
  const yardFill = safeColor(palette.landmarkCourtyardFill, '#e4d7b8');
  const yardStroke = safeColor(palette.landmarkCourtyardStroke, '#735638');
  const bStroke = safeColor(palette.buildingStroke, '#4a321e');

  let inner = '';
  if (lm.category === 'palace') {
    const wingW = halfL * 0.42;
    const wingH = halfS * 1.12;
    const gardenFill = safeColor(palette.treeCanopyMid, '#798f58');
    const waterFill = safeColor(palette.waterFill, '#8eaeb6');
    inner =
      `<rect data-lm-plan="palace-forecourt" x="${fmt(-halfL * 0.96)}" y="${fmt(-halfS * 1.24)}" width="${fmt(halfL * 1.92)}" height="${fmt(halfS * 0.44)}" fill="${yardFill}" stroke="${yardStroke}" stroke-width="${fmt(Math.max(0.35, 0.9 * detailScale))}"/>` +
      `<rect x="${fmt(-halfL * 0.78)}" y="${fmt(-halfS * 1.15)}" width="${fmt(halfL * 0.56)}" height="${fmt(halfS * 0.26)}" fill="${gardenFill}" fill-opacity="0.68"/>` +
      `<rect x="${fmt(halfL * 0.22)}" y="${fmt(-halfS * 1.15)}" width="${fmt(halfL * 0.56)}" height="${fmt(halfS * 0.26)}" fill="${gardenFill}" fill-opacity="0.68"/>` +
      `<circle cx="0" cy="${fmt(-halfS * 1.02)}" r="${fmt(Math.max(1.0, halfS * 0.14))}" fill="${waterFill}" stroke="${yardStroke}" stroke-width="${fmt(Math.max(0.28, 0.65 * detailScale))}"/>` +
      `<rect x="${fmt(-halfL * 1.02)}" y="${fmt(-wingH * 0.78)}" width="${fmt(wingW)}" height="${fmt(wingH * 1.56)}" fill="${wingFill}" stroke="${bStroke}" stroke-width="${fmt(Math.max(0.45, 1.15 * detailScale))}"/>` +
      `<rect x="${fmt(halfL * 1.02 - wingW)}" y="${fmt(-wingH * 0.78)}" width="${fmt(wingW)}" height="${fmt(wingH * 1.56)}" fill="${wingFill}" stroke="${bStroke}" stroke-width="${fmt(Math.max(0.45, 1.15 * detailScale))}"/>` +
      `<path d="M${fmt(-halfL * 0.96)},0L${fmt(halfL * 0.96)},0M0,${fmt(-halfS * 0.75)}L0,${fmt(halfS * 0.75)}" fill="none" stroke="#c4a468" stroke-width="${fmt(Math.max(0.55, 1.45 * detailScale))}" stroke-linecap="round"/>` +
      `<circle cx="0" cy="0" r="${fmt(Math.max(2.0, r * 0.5))}" fill="#c9b485" stroke="#5c4223" stroke-width="${fmt(Math.max(0.45, 1.1 * detailScale))}"/>` +
      `<circle cx="0" cy="0" r="${fmt(Math.max(1.0, r * 0.24))}" fill="none" stroke="#5c4223" stroke-width="${fmt(Math.max(0.28, 0.65 * detailScale))}"/>`;
  } else if (lm.category === 'alchemy_guild') {
    const hexR = Math.max(2.0, r * 0.62);
    const pts: string[] = [];
    for (let k = 0; k < 6; k += 1) {
      const th = (k / 6) * Math.PI * 2;
      pts.push(`${fmt(Math.cos(th) * hexR)},${fmt(Math.sin(th) * hexR)}`);
    }
    const coreFill = palette.isUnderworld ? '#31254a' : '#d8d2ea';
    inner =
      `<polygon data-lm-plan="alchemy-hex" points="${pts.join(' ')}" fill="${coreFill}" stroke="${accent}" stroke-width="${fmt(Math.max(0.5, 1.35 * detailScale))}"/>` +
      `<circle cx="${fmt(-halfL * 0.72)}" cy="0" r="${fmt(Math.max(1.2, hexR * 0.46))}" fill="${wingFill}" stroke="${accent}" stroke-width="${fmt(Math.max(0.4, 1.05 * detailScale))}"/>` +
      `<circle cx="${fmt(halfL * 0.72)}" cy="0" r="${fmt(Math.max(1.2, hexR * 0.46))}" fill="${wingFill}" stroke="${accent}" stroke-width="${fmt(Math.max(0.4, 1.05 * detailScale))}"/>`;
  } else if (lm.category === 'adventurer_guild') {
    inner =
      `<rect data-lm-plan="guild-yard" x="${fmt(-halfL * 0.48)}" y="${fmt(halfS * 0.05)}" width="${fmt(halfL * 0.96)}" height="${fmt(halfS * 0.85)}" fill="${yardFill}" stroke="${bStroke}" stroke-width="${fmt(Math.max(0.35, 0.9 * detailScale))}"/>` +
      `<path d="M${fmt(-halfL * 0.85)},${fmt(-halfS * 0.35)}L${fmt(halfL * 0.85)},${fmt(-halfS * 0.35)}M${fmt(-halfL * 0.7)},${fmt(-halfS * 0.35)}L${fmt(-halfL * 0.7)},${fmt(halfS * 0.8)}M${fmt(halfL * 0.7)},${fmt(-halfS * 0.35)}L${fmt(halfL * 0.7)},${fmt(halfS * 0.8)}" fill="none" stroke="#fef3c7" stroke-opacity="0.72" stroke-width="${fmt(Math.max(0.5, 1.4 * detailScale))}" stroke-linecap="round"/>`;
  } else if (lm.category === 'cathedral') {
    const apseR = Math.max(1.8, halfS * 0.48);
    const tw = Math.max(1.6, halfL * 0.24);
    const cr = Math.max(0.9, r * 0.25);
    let buttressD = '';
    for (let bx = -0.78; bx <= 0.66; bx += 0.28) {
      if (Math.abs(bx) < 0.22) continue;
      buttressD += `M${fmt(halfL * bx)},${fmt(-halfS * 0.98)}L${fmt(halfL * bx)},${fmt(-halfS * 1.24)}M${fmt(halfL * bx)},${fmt(halfS * 0.98)}L${fmt(halfL * bx)},${fmt(halfS * 1.24)}`;
    }
    inner =
      `<rect data-lm-plan="cathedral-transept" x="${fmt(-halfL * 0.28)}" y="${fmt(-halfS * 1.48)}" width="${fmt(halfL * 0.54)}" height="${fmt(halfS * 2.96)}" fill="${wingFill}" stroke="${bStroke}" stroke-width="${fmt(Math.max(0.45, 1.15 * detailScale))}"/>` +
      `<path d="M${fmt(halfL * 0.92)},${fmt(-apseR)}A${fmt(apseR)},${fmt(apseR)} 0 0,1 ${fmt(halfL * 0.92)},${fmt(apseR)}Z" fill="${wingFill}" stroke="${bStroke}" stroke-width="${fmt(Math.max(0.45, 1.15 * detailScale))}"/>` +
      `<rect x="${fmt(-halfL * 1.38)}" y="${fmt(-halfS * 0.9)}" width="${fmt(halfL * 0.4)}" height="${fmt(halfS * 1.8)}" fill="${yardFill}" stroke="${yardStroke}" stroke-width="${fmt(Math.max(0.32, 0.75 * detailScale))}"/>` +
      `<rect x="${fmt(-halfL * 1.04)}" y="${fmt(-halfS * 0.88)}" width="${fmt(tw)}" height="${fmt(halfS * 0.56)}" fill="${wingFill}" stroke="${bStroke}" stroke-width="${fmt(Math.max(0.38, 0.95 * detailScale))}"/>` +
      `<rect x="${fmt(-halfL * 1.04)}" y="${fmt(halfS * 0.32)}" width="${fmt(tw)}" height="${fmt(halfS * 0.56)}" fill="${wingFill}" stroke="${bStroke}" stroke-width="${fmt(Math.max(0.38, 0.95 * detailScale))}"/>` +
      `<path d="${buttressD}" fill="none" stroke="${bStroke}" stroke-width="${fmt(Math.max(0.32, 0.85 * detailScale))}" stroke-linecap="round"/>` +
      `<path d="M${fmt(-halfL * 0.92)},0L${fmt(halfL * 0.92 + apseR * 0.65)},0M${fmt(-halfL * 0.01)},${fmt(-halfS * 1.42)}L${fmt(-halfL * 0.01)},${fmt(halfS * 1.42)}" fill="none" stroke="#efe4c8" stroke-width="${fmt(Math.max(0.6, 1.55 * detailScale))}" stroke-linecap="round"/>` +
      `<circle cx="${fmt(-halfL * 0.01)}" cy="0" r="${fmt(Math.max(1.8, r * 0.44))}" fill="#d4c398" stroke="#4e3922" stroke-width="${fmt(Math.max(0.45, 1.15 * detailScale))}"/>` +
      `<path d="M${fmt(-halfL * 0.01 - cr)},0L${fmt(-halfL * 0.01 + cr)},0M${fmt(-halfL * 0.01)},${fmt(-cr)}L${fmt(-halfL * 0.01)},${fmt(cr)}" fill="none" stroke="#4e3922" stroke-width="${fmt(Math.max(0.35, 0.9 * detailScale))}" stroke-linecap="round"/>`;
  } else if (lm.category === 'academy' || lm.category === 'library') {
    const quadW = halfL * 1.12;
    const quadH = halfS * 0.94;
    const qFill = lm.category === 'academy' ? safeColor(palette.treeCanopyLight, '#adc087') : yardFill;
    inner =
      `<rect data-lm-plan="quadrangle" x="${fmt(-quadW * 0.5)}" y="${fmt(-quadH * 0.5)}" width="${fmt(quadW)}" height="${fmt(quadH)}" fill="${qFill}" stroke="${yardStroke}" stroke-width="${fmt(Math.max(0.42, 1.1 * detailScale))}"/>` +
      `<path d="M${fmt(-quadW * 0.5)},0L${fmt(quadW * 0.5)},0M0,${fmt(-quadH * 0.5)}L0,${fmt(quadH * 0.5)}" fill="none" stroke="#fffaf0" stroke-opacity="0.72" stroke-width="${fmt(Math.max(0.32, 0.85 * detailScale))}"/>` +
      `<circle cx="${fmt(halfL * 0.78)}" cy="${fmt(-halfS * 0.64)}" r="${fmt(Math.max(1.6, r * 0.36))}" fill="${accent}" stroke="${bStroke}" stroke-width="${fmt(Math.max(0.4, 1.0 * detailScale))}"/>`;
  } else if (lm.category === 'market') {
    const stripeColors = ['#9c503e', '#a98448', '#5c726d', '#8c5a44'];
    const cols = 3;
    const bandW = (halfL * 1.56) / cols;
    let stalls = '';
    for (const row of [-1, 1] as const) {
      const sy = row < 0 ? -halfS * 0.76 : halfS * 0.32;
      for (let c = 0; c < cols; c += 1) {
        const sx = -halfL * 0.78 + c * bandW;
        const sc = stripeColors[(c + (row > 0 ? 1 : 0)) % stripeColors.length];
        stalls += `<rect x="${fmt(sx)}" y="${fmt(sy)}" width="${fmt(bandW * 0.82)}" height="${fmt(halfS * 0.44)}" fill="${sc}"/><rect x="${fmt(sx + bandW * 0.28)}" y="${fmt(sy)}" width="${fmt(bandW * 0.24)}" height="${fmt(halfS * 0.44)}" fill="#fffaf0" fill-opacity="0.78"/>`;
      }
    }
    inner =
      `<rect data-lm-plan="market-plaza" x="${fmt(-halfL * 0.98)}" y="${fmt(-halfS * 0.92)}" width="${fmt(halfL * 1.96)}" height="${fmt(halfS * 1.84)}" fill="${yardFill}" stroke="${yardStroke}" stroke-width="${fmt(Math.max(0.38, 0.95 * detailScale))}"/>` +
      stalls +
      `<circle cx="0" cy="0" r="${fmt(Math.max(1.2, r * 0.24))}" fill="${safeColor(palette.waterFill, '#a8c6ce')}" stroke="${yardStroke}" stroke-width="${fmt(Math.max(0.35, 0.9 * detailScale))}"/>`;
  } else if (lm.category === 'smith') {
    inner =
      `<path d="M${fmt(-halfL * 0.88)},${fmt(-halfS * 0.16)}L${fmt(halfL * 0.88)},${fmt(-halfS * 0.16)}" fill="none" stroke="#fca5a5" stroke-opacity="0.45" stroke-width="${fmt(Math.max(0.42, 1.15 * detailScale))}" stroke-linecap="round"/>` +
      `<rect x="${fmt(halfL * 0.34)}" y="${fmt(-halfS * 0.62)}" width="${fmt(halfL * 0.42)}" height="${fmt(halfS * 0.56)}" fill="#47332e" stroke="${bStroke}" stroke-width="${fmt(Math.max(0.38, 0.95 * detailScale))}"/>` +
      `<circle cx="${fmt(halfL * 0.55)}" cy="${fmt(-halfS * 0.34)}" r="${fmt(Math.max(1.0, r * 0.24))}" fill="#a8673a" stroke="#4f331c" stroke-width="${fmt(Math.max(0.36, 0.9 * detailScale))}"/>`;
  } else if (lm.category === 'black_market') {
    inner = `<rect x="${fmt(-halfL * 0.52)}" y="${fmt(-halfS * 0.46)}" width="${fmt(halfL * 1.04)}" height="${fmt(halfS * 0.92)}" fill="${yardFill}" stroke="${accent}" stroke-width="${fmt(Math.max(0.45, 1.2 * detailScale))}" stroke-dasharray="3.2 2.6"/>`;
  } else if (lm.category === 'guardhouse') {
    const kx = halfL * 0.72;
    const ky = halfS * 0.72;
    const tr = Math.max(1.1, r * 0.28);
    const tFill = safeColor(palette.towerFill, '#baa688');
    const tStroke = safeColor(palette.towerStroke, '#47301c');
    inner =
      `<rect x="${fmt(-halfL * 0.42)}" y="${fmt(-halfS * 0.42)}" width="${fmt(halfL * 0.84)}" height="${fmt(halfS * 0.84)}" fill="${yardFill}"/>` +
      `<circle cx="${fmt(-kx)}" cy="${fmt(-ky)}" r="${fmt(tr)}" fill="${tFill}" stroke="${tStroke}" stroke-width="${fmt(Math.max(0.38, 1.05 * detailScale))}"/>` +
      `<circle cx="${fmt(kx)}" cy="${fmt(-ky)}" r="${fmt(tr)}" fill="${tFill}" stroke="${tStroke}" stroke-width="${fmt(Math.max(0.38, 1.05 * detailScale))}"/>` +
      `<circle cx="${fmt(-kx)}" cy="${fmt(ky)}" r="${fmt(tr)}" fill="${tFill}" stroke="${tStroke}" stroke-width="${fmt(Math.max(0.38, 1.05 * detailScale))}"/>` +
      `<circle cx="${fmt(kx)}" cy="${fmt(ky)}" r="${fmt(tr)}" fill="${tFill}" stroke="${tStroke}" stroke-width="${fmt(Math.max(0.38, 1.05 * detailScale))}"/>`;
  } else if (lm.category === 'station') {
    let ribs = '';
    for (let t = -0.7; t <= 0.72; t += 0.28) {
      ribs += `M${fmt(halfL * t)},${fmt(-halfS * 0.88)}L${fmt(halfL * t)},${fmt(halfS * 0.88)}`;
    }
    inner =
      `<path d="${ribs}" fill="none" stroke="#e0f2fe" stroke-opacity="0.72" stroke-width="${fmt(Math.max(0.42, 1.15 * detailScale))}"/>` +
      `<path d="M${fmt(-halfL * 0.92)},0L${fmt(halfL * 0.92)},0" fill="none" stroke="${accent}" stroke-width="${fmt(Math.max(0.45, 1.1 * detailScale))}"/>`;
  } else if (lm.category === 'hospital') {
    const arm = Math.max(1.8, r * 0.56);
    inner = `<path d="M${fmt(-arm)},0L${fmt(arm)},0M0,${fmt(-arm)}L0,${fmt(arm)}" fill="none" stroke="${accent}" stroke-width="${fmt(Math.max(0.8, 2.5 * detailScale))}" stroke-linecap="round"/>`;
  } else if (lm.category === 'harbor') {
    inner =
      `<path d="M${fmt(-halfL * 0.85)},${fmt(-halfS * 0.34)}L${fmt(halfL * 0.85)},${fmt(-halfS * 0.34)}M${fmt(-halfL * 0.85)},${fmt(halfS * 0.34)}L${fmt(halfL * 0.85)},${fmt(halfS * 0.34)}" fill="none" stroke="#fff8e8" stroke-opacity="0.56" stroke-width="${fmt(Math.max(0.45, 1.2 * detailScale))}"/>` +
      `<path d="M${fmt(halfL * 0.72)},${fmt(halfS * 0.65)}L${fmt(halfL * 1.15)},${fmt(halfS * 0.95)}" fill="none" stroke="${safeColor(palette.pierStroke, '#573b21')}" stroke-width="${fmt(Math.max(0.45, 1.15 * detailScale))}" stroke-linecap="round"/>`;
  } else if (lm.category === 'inn' || lm.category === 'tavern') {
    inner =
      `<rect x="${fmt(-halfL * 0.65)}" y="${fmt(halfS * 0.28)}" width="${fmt(halfL * 0.56)}" height="${fmt(halfS * 0.58)}" fill="${yardFill}"/>` +
      `<path d="M${fmt(-halfL * 0.84)},0L${fmt(halfL * 0.84)},0" fill="none" stroke="#fff8e8" stroke-opacity="0.62" stroke-width="${fmt(Math.max(0.45, 1.3 * detailScale))}" stroke-linecap="round"/>` +
      `<circle cx="${fmt(halfL * 0.48)}" cy="${fmt(-halfS * 0.32)}" r="${fmt(Math.max(0.95, r * 0.22))}" fill="#b99352" stroke="${bStroke}" stroke-width="${fmt(Math.max(0.28, 0.7 * detailScale))}"/>`;
  } else {
    inner =
      `<path d="M${fmt(-halfL * 0.84)},0L${fmt(halfL * 0.84)},0" fill="none" stroke="#fff8e8" stroke-opacity="0.6" stroke-width="${fmt(Math.max(0.45, 1.3 * detailScale))}" stroke-linecap="round"/>` +
      `<rect x="${fmt(-halfL * 0.6)}" y="${fmt(-halfS * 0.55)}" width="${fmt(halfL * 1.2)}" height="${fmt(halfS * 1.1)}" fill="none" stroke="${accent}" stroke-opacity="0.65" stroke-width="${fmt(Math.max(0.38, 0.95 * detailScale))}"/>`;
  }

  return `<g transform="translate(${fmt(cx)},${fmt(cy)}) rotate(${fmt(angleDeg)})">${inner}</g>`;
}

export interface BuildStreetLayoutSvgOptions {
  landmarkNameOverrides?: ReadonlyMap<string, string>;
  sceneWidth?: number;
  sceneHeight?: number;
}

/**
 * Builds the pure-vector SVG inner content for `<g id="layer-street-layout">`.
 * Emits tiered terrace cliffs, organic farms, gate suburbs, moats (`nonzero`), water +
 * sailboats, urban blocks, multi-hierarchy streets, bridges, 2.5D two-facet pitched-roof
 * buildings, market stalls, layered trees, multi-ring fortifications (`walls`), 16-category
 * composite landmarks (`<polygon>` + 2.5D roof shading + micro-badges + leader lines +
 * zero-overlap `<text>`), district labels, vertical connectivity facilities, and upright
 * tangent-rotated street names `<text>`.
 * Strictly zero `<image>`, zero `<script>`, zero `on*=`, always `nonzero` fill rule.
 */
export function buildStreetLayoutSvg(
  layout: StreetLayoutScene,
  theme: ThemeTokens,
  fmt: (n: number) => string,
  options: BuildStreetLayoutSvgOptions = {},
): string {
  const palette = getStreetLayoutPalette(theme, layout);
  const unitScale = resolveLayoutUnitScale(layout);
  const isDenseTrueScale = unitScale < 0.85;
  const parts: string[] = [];
  const wallRings = resolveStreetWallRings(layout);
  const suburbZones = layout.suburbZones ?? [];
  const hasExplicitTrees = Array.isArray(layout.trees) && layout.trees.length > 0;
  const p11 = resolvePhase11SurfacePalette(theme, palette.isUnderworld);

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

  // 0b. Subtle city micro-terrain contour lines drawn underneath farm parcels, blocks & roads
  if (layout.microContours && layout.microContours.length > 0) {
    const strokeScale = Math.max(0.55, unitScale);
    const minorW = fmt(Math.max(0.32, 0.72 * strokeScale));
    const indexW = fmt(Math.max(0.52, 1.12 * strokeScale));
    let minorD = '';
    let indexD = '';
    for (let i = 0; i < layout.microContours.length; i += 1) {
      const lvl = layout.microContours[i];
      for (let p = 0; p < lvl.polylines.length; p += 1) {
        const d = linePathSvg(lvl.polylines[p], fmt);
        if (!d) continue;
        if (lvl.isIndex) indexD += d;
        else minorD += d;
      }
    }
    const mcItems: string[] = [];
    if (minorD) {
      mcItems.push(
        `<path data-micro-contour="minor" d="${minorD}" fill="none" stroke="${safeColor(palette.microContourMinor, 'rgba(134,106,70,0.22)')}" stroke-width="${minorW}" stroke-linecap="round" stroke-linejoin="round"/>`,
      );
    }
    if (indexD) {
      mcItems.push(
        `<path data-micro-contour="index" d="${indexD}" fill="none" stroke="${safeColor(palette.microContourIndex, 'rgba(112,84,50,0.34)')}" stroke-width="${indexW}" stroke-linecap="round" stroke-linejoin="round"/>`,
      );
    }
    if (mcItems.length > 0) {
      parts.push(`<g id="street-micro-contours">${mcItems.join('')}</g>`);
    }
  }

  // 1. Organic watercolor farms (`kind === 'farm'`) with delicate boundary-aligned furrows
  const farmBlocks = layout.blocks.filter((b) => b.kind === 'farm');
  if (farmBlocks.length > 0) {
    const farmItems: string[] = [];
    const farmBorderW = fmt(Math.max(0.5, 0.78 * unitScale));
    const farmFurrowW = fmt(Math.max(0.42, 0.65 * unitScale));
    const farmAmp = clampVal(0.45 * unitScale, 0.18, 0.55);
    for (let i = 0; i < farmBlocks.length; i += 1) {
      const blk = farmBlocks[i];
      const farmRing = jitterClosedRing(blk.polygon, `farm_${blk.id}`, farmAmp, 22);
      const polyD = polyPathSvg(farmRing, fmt);
      if (!polyD) continue;
      const fill = safeColor(
        palette.farmFills[deterministicHash(blk.id) % palette.farmFills.length],
        '#dfd4b3',
      );
      farmItems.push(
        `<path d="${polyD}" fill="none" stroke="${fill}" stroke-opacity="0.1" stroke-width="${fmt(Math.max(6, 18 * unitScale))}" stroke-linejoin="round"/>`,
        `<path d="${polyD}" fill="none" stroke="${fill}" stroke-opacity="0.16" stroke-width="${fmt(Math.max(3, 9 * unitScale))}" stroke-linejoin="round"/>`,
        `<path d="${polyD}" fill="${fill}" stroke="none"/>`,
        `<path d="${polyD}" fill="none" stroke="${safeColor(palette.treeCanopyDark, '#5b7042')}" stroke-opacity="0.28" stroke-width="${fmt(Math.max(1.0, 1.8 * unitScale))}" stroke-linejoin="round"/>`,
        `<path d="${polyD}" fill="none" stroke="${safeColor(palette.farmBorder, 'rgba(92,74,48,0.38)')}" stroke-width="${farmBorderW}" stroke-linejoin="round"/>`,
      );
      const furrows = computeFarmFurrows(blk.polygon, Math.max(6.2, 8.8 * Math.max(0.7, unitScale)));
      if (furrows.length > 0) {
        let fD = '';
        for (let f = 0; f < furrows.length; f += 1) {
          const [p0, p1] = furrows[f];
          const ctrl = computeFarmFurrowControl(p0, p1, i, f, unitScale);
          fD += `M${fmt(p0[0])},${fmt(p0[1])}Q${fmt(ctrl[0])},${fmt(ctrl[1])} ${fmt(p1[0])},${fmt(p1[1])}`;
        }
        farmItems.push(
          `<path d="${fD}" fill="none" stroke="${safeColor(palette.farmFurrow, 'rgba(96,78,50,0.24)')}" stroke-width="${farmFurrowW}" stroke-linecap="round"/>`,
        );
      }
      const orchardTrees = computeFarmOrchardTrees(blk.polygon, blk.id, unitScale);
      if (orchardTrees.length > 0) {
        const tMid = safeColor(palette.treeCanopyMid, '#798f58');
        const tLight = safeColor(palette.treeCanopyLight, '#9caf76');
        const tStroke = safeColor(palette.treeStroke, '#3b4c2d');
        const shColor = safeColor(palette.treeShadow, 'rgba(58,39,20,0.24)');
        for (const ot of orchardTrees) {
          farmItems.push(
            `<circle cx="${fmt(ot.pos[0] + ot.r * 0.38)}" cy="${fmt(ot.pos[1] + ot.r * 0.42)}" r="${fmt(ot.r * 0.9)}" fill="${shColor}"/>` +
              `<circle cx="${fmt(ot.pos[0])}" cy="${fmt(ot.pos[1])}" r="${fmt(ot.r)}" fill="${tMid}" stroke="${tStroke}" stroke-opacity="0.52" stroke-width="${fmt(Math.max(0.24, 0.52 * unitScale))}"/>` +
              `<circle cx="${fmt(ot.pos[0] - ot.r * 0.25)}" cy="${fmt(ot.pos[1] - ot.r * 0.25)}" r="${fmt(ot.r * 0.45)}" fill="${tLight}"/>`,
          );
        }
      }
      const hedges = computeFarmHedgerowDots(blk.polygon, blk.id, unitScale);
      if (hedges.length > 0) {
        const hFill = safeColor(palette.treeCanopyDark, '#5b7042');
        const dots = hedges
          .map((hd) => `<circle cx="${fmt(hd.pos[0])}" cy="${fmt(hd.pos[1])}" r="${fmt(hd.r)}"/>`)
          .join('');
        farmItems.push(`<g fill="${hFill}" fill-opacity="0.56">${dots}</g>`);
      }
    }
    if (farmItems.length > 0) {
      parts.push(`<g id="street-farms">${farmItems.join('')}</g>`);
    }
  }

  // 1b. Gate suburbs (`suburbZones`) ground pads outside outer wall
  if (suburbZones.length > 0) {
    const subItems: string[] = [];
    const subFill = safeColor(palette.suburbFill, 'rgba(232,221,194,0.84)');
    const subStroke = safeColor(palette.suburbStroke, 'rgba(118,92,58,0.32)');
    for (let i = 0; i < suburbZones.length; i += 1) {
      const subD = polyPathSvg(suburbZones[i].polygon, fmt);
      if (!subD) continue;
      subItems.push(
        `<path id="street-suburb-${sanitizeSvgId(suburbZones[i].id)}" d="${subD}" fill="${subFill}" stroke="${subStroke}" stroke-width="0.85" stroke-linejoin="round"/>`,
      );
    }
    if (subItems.length > 0) {
      parts.push(`<g id="street-suburbs">${subItems.join('')}</g>`);
    }
  }

  // 2. Urban functional district blocks — emitted BEFORE moats & waterFeatures
  //    so through-rivers, moats, and split river-island canals flow continuously without opaque block clipping.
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
      if (blk.kind === 'park' && !hasExplicitTrees) {
        const dots = computeParkTreeDots(blk.polygon, blk.id);
        for (let d = 0; d < dots.length; d += 1) {
          blockItems.push(
            `<circle cx="${fmt(dots[d][0])}" cy="${fmt(dots[d][1])}" r="4.2" fill="${safeColor(palette.parkTreeFill, '#92a673')}" stroke="${safeColor(palette.parkTreeStroke, '#475c3c')}" stroke-width="0.8"/>`,
          );
        }
      } else if (blk.kind === 'plaza' && !blk.id.startsWith('plaza-bridgehead-') && blk.id !== 'plaza-palace-ring') {
        const [px, py] = computePolygonCentroid(blk.polygon);
        blockItems.push(
          `<circle cx="${fmt(px)}" cy="${fmt(py)}" r="7.2" fill="none" stroke="${safeColor(palette.blockStroke, 'rgba(112,86,54,0.3)')}" stroke-width="1"/>`,
          `<circle cx="${fmt(px)}" cy="${fmt(py)}" r="3.1" fill="none" stroke="${safeColor(palette.blockStroke, 'rgba(112,86,54,0.3)')}" stroke-width="0.9"/>`,
        );
      }

      if (blk.courtyard && blk.courtyard.length >= 3) {
        const cyD = polyPathSvg(blk.courtyard, fmt);
        if (cyD) {
          const isGarden = Boolean(blk.hasCourtyardGarden);
          blockItems.push(
            `<path data-block-courtyard="${isGarden ? 'garden' : 'stone'}" d="${cyD}" fill="${safeColor(isGarden ? p11.gardenFill : p11.stoneFill, '#c8d6a8')}" fill-rule="nonzero" stroke="${safeColor(isGarden ? p11.gardenStroke : p11.stoneStroke, 'rgba(79,106,62,0.34)')}" stroke-width="${fmt(Math.max(0.28, 0.85 * unitScale))}" stroke-linejoin="round"/>`,
          );
          if (isGarden) {
            const [gcx, gcy] = computePolygonCentroid(blk.courtyard);
            const [gMinX, gMinY, gMaxX, gMaxY] = computePolygonBounds(blk.courtyard);
            const gW = gMaxX - gMinX;
            const gH = gMaxY - gMinY;
            if (gW >= 12 * unitScale && gH >= 12 * unitScale) {
              const sr = fmt(Math.max(1.1, Math.min(3.2, Math.min(gW, gH) * 0.09)));
              const shrubFill = safeColor(p11.shrubFill, '#8ca36a');
              blockItems.push(
                `<path d="M${fmt(gcx - gW * 0.28)},${fmt(gcy)}L${fmt(gcx + gW * 0.28)},${fmt(gcy)}M${fmt(gcx)},${fmt(gcy - gH * 0.28)}L${fmt(gcx)},${fmt(gcy + gH * 0.28)}" fill="none" stroke="${safeColor(p11.gardenPath, 'rgba(241,232,206,0.82)')}" stroke-width="${fmt(Math.max(0.42, 1.3 * unitScale))}"/>`,
                `<circle cx="${fmt(gcx - gW * 0.16)}" cy="${fmt(gcy - gH * 0.16)}" r="${sr}" fill="${shrubFill}"/>` +
                  `<circle cx="${fmt(gcx + gW * 0.16)}" cy="${fmt(gcy - gH * 0.16)}" r="${sr}" fill="${shrubFill}"/>` +
                  `<circle cx="${fmt(gcx - gW * 0.16)}" cy="${fmt(gcy + gH * 0.16)}" r="${sr}" fill="${shrubFill}"/>` +
                  `<circle cx="${fmt(gcx + gW * 0.16)}" cy="${fmt(gcy + gH * 0.16)}" r="${sr}" fill="${shrubFill}"/>`,
              );
            }
          }
        }
      }
    }
    if (blockItems.length > 0) {
      parts.push(`<g id="street-blocks">${blockItems.join('')}</g>`);
    }
  }

  // 3. Fortification moats (strictly `fill-rule="nonzero"`, CW outer + CCW inner hole!) + copperplate water hatching
  const moatItems: string[] = [];
  const moatDefs: string[] = [];
  for (let wi = 0; wi < wallRings.length; wi += 1) {
    const moat = resolveMoatRings(wallRings[wi], unitScale);
    if (!moat) continue;
    const wobbleAmp = clampVal(0.45 * unitScale, 0.2, 0.55);
    const outerJ = orientRingForNonZero(jitterClosedRing(moat.outer, `moat_o_${wallRings[wi].outerRing.length}`, wobbleAmp, 16), true);
    const innerJ = orientRingForNonZero(jitterClosedRing(moat.inner, `moat_i_${wallRings[wi].outerRing.length}`, wobbleAmp, 16), false);
    const outerD = polyPathSvg(outerJ, fmt);
    const innerD = polyPathSvg(innerJ, fmt);
    if (!outerD || !innerD) continue;
    const clipId = `wms-clip-moat-${wi}`;
    moatDefs.push(`<clipPath id="${clipId}"><path d="${outerD}${innerD}" clip-rule="nonzero"/></clipPath>`);
    const mStroke = safeColor(palette.moatStroke, '#3c555e');
    const mShimmer = safeColor(palette.moatShimmer, 'rgba(42,66,76,0.36)');
    moatItems.push(
      `<path d="${outerD}" fill="none" stroke="${safeColor(palette.moatShallow, '#a4bec3')}" stroke-opacity="0.45" stroke-width="${fmt(Math.max(1.4, 4.2 * unitScale))}" stroke-linejoin="round"/>`,
      `<path d="${outerD}${innerD}" fill="${safeColor(palette.moatFill, '#88a6ae')}" fill-rule="nonzero"/>`,
      `<g clip-path="url(#${clipId})">` +
        `<path d="${outerD}${innerD}" fill="none" stroke="${mStroke}" stroke-opacity="0.22" stroke-width="${fmt(Math.max(2.6, 8.2 * unitScale))}" stroke-linejoin="round"/>` +
        `<path d="${outerD}${innerD}" fill="none" stroke="${mShimmer}" stroke-opacity="0.54" stroke-width="${fmt(Math.max(0.32, 0.85 * unitScale))}" stroke-dasharray="${fmt(Math.max(4, 11 * unitScale))} ${fmt(Math.max(2.8, 5.5 * unitScale))}" stroke-linecap="round"/>` +
        `<path d="${outerD}${innerD}" fill="none" stroke="${mShimmer}" stroke-opacity="0.34" stroke-width="${fmt(Math.max(0.35, 6.2 * unitScale))}" stroke-dasharray="${fmt(Math.max(4, 15 * unitScale))} ${fmt(Math.max(2.8, 8.5 * unitScale))}" stroke-linecap="round"/>` +
        `</g>`,
      `<path d="${outerD}${innerD}" fill="none" stroke="${mStroke}" stroke-width="${fmt(Math.max(0.45, 1.3 * unitScale))}" stroke-linejoin="round"/>`,
    );
  }
  if (moatItems.length > 0) {
    const defsStr = moatDefs.length > 0 ? `<defs>${moatDefs.join('')}</defs>` : '';
    parts.push(`<g id="street-moats">${defsStr}${moatItems.join('')}</g>`);
  }

  // 3b. Water features + copperplate bank darkening + ripple hatching + piers + docked sailboats
  if (layout.waterFeatures.length > 0) {
    const waterItems: string[] = [];
    const bankWobbleAmp = clampVal(0.48 * unitScale, 0.2, 0.62);
    const clipDefs: string[] = [];
    for (let i = 0; i < layout.waterFeatures.length; i += 1) {
      const wf = layout.waterFeatures[i];
      const wPoly = jitterClosedRing(wf.polygon, `wf_${wf.id}`, bankWobbleAmp, 20);
      const polyD = polyPathSvg(wPoly, fmt);
      if (polyD) {
        const clipId = `wms-clip-wf-${sanitizeSvgId(wf.id)}-${i}`;
        clipDefs.push(`<clipPath id="${clipId}"><path d="${polyD}" clip-rule="nonzero"/></clipPath>`);
        if (wf.kind === 'river' || wf.kind === 'canal') {
          waterItems.push(
            `<path d="${polyD}" fill="none" stroke="${safeColor(p11.embankmentShadow, 'rgba(62,42,22,0.24)')}" stroke-width="${fmt(Math.max(2.8, 8.6 * unitScale))}" stroke-linejoin="round"/>`,
            `<path d="${polyD}" fill="none" stroke="${safeColor(p11.embankmentStone, '#cbbba0')}" stroke-width="${fmt(Math.max(2.1, 6.2 * unitScale))}" stroke-linejoin="round"/>`,
            `<path d="${polyD}" fill="none" stroke="${safeColor(p11.embankmentRim, '#6b5137')}" stroke-width="${fmt(Math.max(0.5, 1.45 * unitScale))}" stroke-dasharray="${fmt(Math.max(2.4, 5.8 * unitScale))} ${fmt(Math.max(1.6, 4.0 * unitScale))}" stroke-linejoin="round"/>`,
          );
        }
        const wfStroke = safeColor(palette.waterStroke, '#3d5860');
        const wfCurr = safeColor(palette.waterCurrent, 'rgba(42,66,76,0.34)');
        const ripples = computeWaterRippleSegments(wf, unitScale);
        const rippleD = ripples.map((rPts) => linePathSvg(rPts, fmt)).filter(Boolean).join('');
        const clippedInterior =
          `<g clip-path="url(#${clipId})">` +
          `<path d="${polyD}" fill="none" stroke="${wfStroke}" stroke-opacity="0.12" stroke-width="${fmt(Math.max(1.6, 20 * unitScale))}" stroke-linejoin="round"/>` +
          `<path d="${polyD}" fill="none" stroke="${wfStroke}" stroke-opacity="0.17" stroke-width="${fmt(Math.max(1.6, 11 * unitScale))}" stroke-linejoin="round"/>` +
          `<path d="${polyD}" fill="none" stroke="${wfStroke}" stroke-opacity="0.24" stroke-width="${fmt(Math.max(1.6, 4.8 * unitScale))}" stroke-linejoin="round"/>` +
          `<path d="${polyD}" fill="none" stroke="${wfCurr}" stroke-opacity="0.42" stroke-width="${fmt(Math.max(0.32, 0.9 * unitScale))}" stroke-dasharray="${fmt(Math.max(4, 16 * unitScale))} ${fmt(Math.max(3, 8 * unitScale))}" stroke-linejoin="round"/>` +
          `<path d="${polyD}" fill="none" stroke="${wfCurr}" stroke-opacity="0.26" stroke-width="${fmt(Math.max(0.4, 12.5 * unitScale))}" stroke-dasharray="${fmt(Math.max(4, 22 * unitScale))} ${fmt(Math.max(3, 12 * unitScale))}" stroke-linejoin="round"/>` +
          (rippleD
            ? `<path d="${rippleD}" fill="none" stroke="${wfCurr}" stroke-opacity="0.6" stroke-width="${fmt(Math.max(0.3, 0.78 * unitScale))}" stroke-linecap="round"/>`
            : '') +
          `</g>`;
        waterItems.push(
          `<path id="street-water-${sanitizeSvgId(wf.id)}" data-water-kind="${escapeXmlAttr(wf.kind)}" d="${polyD}" fill="${safeColor(palette.waterFill, '#8eaeb6')}" fill-rule="nonzero"/>`,
          clippedInterior,
          `<path d="${polyD}" fill="none" stroke="${wfStroke}" stroke-width="${fmt(Math.max(0.55, 1.45 * unitScale))}" stroke-linejoin="round"/>`,
        );
      }
      if (wf.centerline && wf.centerline.length >= 2) {
        const cD = linePathSvg(wf.centerline, fmt);
        if (cD) {
          waterItems.push(
            `<path d="${cD}" fill="none" stroke="${safeColor(palette.waterCurrent, 'rgba(255,255,255,0.4)')}" stroke-width="${fmt(Math.max(0.45, 1.2 * unitScale))}" stroke-dasharray="${fmt(Math.max(4.5, 12 * unitScale))} ${fmt(Math.max(3.8, 10 * unitScale))}" stroke-linecap="round"/>`,
          );
        }
      }
      if (wf.piers && wf.piers.length > 0) {
        for (let p = 0; p < wf.piers.length; p += 1) {
          const pier = wf.piers[p];
          const pD = polyPathSvg(pier, fmt);
          if (!pD) continue;
          const shD = polyPathOffsetSvg(pier, 1.8 * unitScale, 2.2 * unitScale, fmt);
          waterItems.push(
            `<path d="${shD}" fill="${safeColor(palette.bridgeShadow, 'rgba(58,39,21,0.24)')}"/>`,
            `<path d="${pD}" fill="${safeColor(palette.pierFill, '#9e764d')}" stroke="${safeColor(palette.pierStroke, '#573b21')}" stroke-width="${fmt(Math.max(0.35, 1.05 * unitScale))}" stroke-linejoin="round"/>`,
          );
        }
      }
    }

    const dockedBoats = computeDockedSailboats(layout.waterFeatures, layout.metersPerUnit);
    if (dockedBoats.length > 0) {
      const hullFill = safeColor(palette.sailHull, '#7c512c');
      const hullStroke = safeColor(palette.sailHullStroke, '#422813');
      const sailFill = safeColor(palette.sailCanvas, '#fdf6e3');
      const sailStroke = safeColor(palette.sailCanvasStroke, '#6d5034');
      const wakeStroke = safeColor(palette.sailWake, 'rgba(252,246,232,0.55)');
      const boatParts: string[] = [];
      for (let bi = 0; bi < dockedBoats.length; bi += 1) {
        const b = dockedBoats[bi];
        const halfL = b.length * 0.5;
        const halfB = b.beam * 0.5;
        const deg = (b.angle * 180) / Math.PI;
        const hullD = `M${fmt(halfL)},0Q${fmt(halfL * 0.2)},${fmt(-halfB)} ${fmt(-halfL)},${fmt(-halfB * 0.72)}L${fmt(-halfL)},${fmt(halfB * 0.72)}Q${fmt(halfL * 0.2)},${fmt(halfB)} ${fmt(halfL)},0Z`;
        const sf = b.sailFlip;
        const sailSvg = b.hasSail
          ? `<path d="M${fmt(halfL * 0.38)},${fmt(-halfB * 0.1 * sf)}Q0,${fmt(halfB * 1.45 * sf)} ${fmt(-halfL * 0.52)},${fmt(halfB * 0.28 * sf)}L${fmt(halfL * 0.1)},${fmt(-halfB * 0.35 * sf)}Z" fill="${sailFill}" stroke="${sailStroke}" stroke-width="0.8" stroke-linejoin="round"/>`
          : '';
        boatParts.push(
          `<g transform="translate(${fmt(b.position[0])},${fmt(b.position[1])}) rotate(${fmt(deg)})">` +
            `<ellipse cx="0" cy="0" rx="${fmt(halfL + 1.8)}" ry="${fmt(halfB + 1.4)}" fill="none" stroke="${wakeStroke}" stroke-width="0.9"/>` +
            `<path d="${hullD}" fill="${hullFill}" stroke="${hullStroke}" stroke-width="0.85" stroke-linejoin="round"/>` +
            `${sailSvg}<circle cx="${fmt(halfL * 0.08)}" cy="0" r="1" fill="${hullStroke}"/></g>`,
        );
      }
      waterItems.push(`<g id="street-sailboats">${boatParts.join('')}</g>`);
    }

    if (waterItems.length > 0) {
      const defsStr = clipDefs.length > 0 ? `<defs>${clipDefs.join('')}</defs>` : '';
      parts.push(`<g id="street-water">${defsStr}${waterItems.join('')}</g>`);
    }
  }

  // 4. Flat ground-level streets (`dirt_path` -> `alley` -> `street` -> `arterial` -> `rail`)
  if (layout.streets.length > 0) {
    const streetItems: string[] = [];
    const flatStreets = layout.streets.filter((s) => !isElevatedMonumentalStreet(s));
    const dirtPaths = flatStreets.filter((s) => s.kind === 'dirt_path' && s.points.length >= 2);
    const alleys = flatStreets.filter((s) => s.kind === 'alley' && s.points.length >= 2);
    const streets = flatStreets.filter((s) => s.kind === 'street' && s.points.length >= 2);
    const arterials = flatStreets.filter((s) => s.kind === 'arterial' && s.points.length >= 2);
    const rails = flatStreets.filter((s) => s.kind === 'rail' && s.points.length >= 2);

    for (const seg of dirtPaths) {
      const smoothed = smoothRoutePolyline(seg.points, 3);
      const baseW = Math.max(1.0, seg.width);
      const d = linePathSvg(smoothed, fmt);
      streetItems.push(
        `<path d="${d}" fill="none" stroke="${safeColor(palette.dirtBed, '#d9c397')}" stroke-width="${fmt(baseW)}" stroke-linecap="round" stroke-linejoin="round"/>`,
      );
      const leftD = linePathSvg(offsetPolyline(smoothed, baseW * 0.48), fmt);
      const rightD = linePathSvg(offsetPolyline(smoothed, -baseW * 0.48), fmt);
      streetItems.push(
        `<path d="${leftD}${rightD}" fill="none" stroke="${safeColor(palette.dirtVerge, '#856740')}" stroke-width="${fmt(Math.max(0.35, 1.1 * unitScale))}" stroke-dasharray="${fmt(Math.max(1.8, 4.5 * unitScale))} ${fmt(Math.max(1.8, 4.5 * unitScale))}" stroke-linecap="round"/>`,
      );
    }

    const pushCasedTierSvg = (
      segs: readonly StreetSegment[],
      casing: string,
      fill: string,
      casingDelta: number,
    ): void => {
      if (segs.length === 0) return;
      const roadWobble = clampVal(0.28 * unitScale, 0.12, 0.36);
      const prepared = segs.map((s) => ({
        d: linePathSvg(
          jitterPolyline(smoothRoutePolyline(s.points, 3), `rd_${s.id}`, roadWobble, 18, false),
          fmt,
        ),
        w: Math.max(0.75, s.width),
        cap:
          s.id.startsWith('st-bridge-') ||
          s.id.startsWith('st-imp-axis-') ||
          s.id.startsWith('st-art-in-') ||
          s.id.startsWith('st-port-fan-')
            ? 'butt'
            : 'round',
      }));
      for (const item of prepared) {
        if (!item.d) continue;
        streetItems.push(
          `<path d="${item.d}" fill="none" stroke="${safeColor(casing, '#775a3c')}" stroke-width="${fmt(item.w + casingDelta)}" stroke-linecap="${item.cap}" stroke-linejoin="round"/>`,
        );
      }
      for (const item of prepared) {
        if (!item.d) continue;
        streetItems.push(
          `<path d="${item.d}" fill="none" stroke="${safeColor(fill, '#f7efdd')}" stroke-width="${fmt(item.w)}" stroke-linecap="${item.cap}" stroke-linejoin="round"/>`,
        );
      }
    };

    pushCasedTierSvg(alleys, palette.alleyCasing, palette.alleyFill, Math.max(0.28, 1.5 * unitScale));
    pushCasedTierSvg(streets, palette.streetCasing, palette.streetFill, Math.max(0.42, 2.1 * unitScale));
    pushCasedTierSvg(arterials, palette.arterialCasing, palette.arterialFill, Math.max(0.62, 2.9 * unitScale));

    const groundAvenues = flatStreets.filter(
      (s) => s.style === 'grand_avenue' && !s.elevated && s.points.length >= 2,
    );
    if (groundAvenues.length > 0) {
      pushCasedTierSvg(
        groundAvenues,
        p11.monumentalParapet,
        p11.monumentalDeck,
        Math.max(0.75, 3.35 * unitScale),
      );
    }

    for (const seg of rails) {
      const smoothed = smoothRoutePolyline(seg.points, 4);
      const gauge = Math.max(1.4, Math.min(7.5, seg.width * 0.72));
      const cD = linePathSvg(smoothed, fmt);
      streetItems.push(
        `<path d="${cD}" fill="none" stroke="${safeColor(palette.railBallast, '#d9cbb3')}" stroke-width="${fmt(gauge + Math.max(1.2, 4.0 * unitScale))}" stroke-linecap="round" stroke-linejoin="round"/>`,
      );
      const tieSpacing = Math.max(2.4, gauge * 2.0);
      const tieHalf = gauge * 0.9;
      const ties = sampleRouteAlongArc(smoothed, tieSpacing, tieSpacing * 0.5);
      let tiesD = '';
      for (const t of ties) {
        tiesD += `M${fmt(t.point[0] - t.normal[0] * tieHalf)},${fmt(t.point[1] - t.normal[1] * tieHalf)}L${fmt(t.point[0] + t.normal[0] * tieHalf)},${fmt(t.point[1] + t.normal[1] * tieHalf)}`;
      }
      if (tiesD) {
        streetItems.push(
          `<path d="${tiesD}" fill="none" stroke="${safeColor(palette.railTieColor, '#5c3f28')}" stroke-width="${fmt(Math.max(0.32, 1.0 * unitScale))}" stroke-linecap="round"/>`,
        );
      }
      const leftD = linePathSvg(offsetPolyline(smoothed, gauge * 0.46), fmt);
      const rightD = linePathSvg(offsetPolyline(smoothed, -gauge * 0.46), fmt);
      streetItems.push(
        `<path d="${leftD}${rightD}" fill="none" stroke="${safeColor(palette.railColor, '#3a2617')}" stroke-width="${fmt(Math.max(0.36, 1.15 * unitScale))}" stroke-linecap="round" stroke-linejoin="round"/>`,
      );
    }

    if (streetItems.length > 0) {
      parts.push(`<g id="street-roads">${streetItems.join('')}</g>`);
    }
  }

  // 5. Bridges & moat gate causeways
  const bridgeItems: string[] = [];
  for (const wf of layout.waterFeatures) {
    if (!wf.bridges) continue;
    for (const br of wf.bridges) {
      const dims = computeBridgeDimensions(br, unitScale);
      const { halfLen, halfW, wingOut, wingDrop } = dims;
      const shX = Math.max(0.55, Math.min(2.0 * unitScale, halfW * 0.48));
      const shY = Math.max(0.65, Math.min(2.3 * unitScale, halfW * 0.56));
      const parapetW = Math.max(0.32, Math.min(halfW * 0.34, 1.35 * unitScale));
      const deg = (br.angle * 180) / Math.PI;
      const parapetColor = safeColor(palette.bridgeParapet, '#5a4028');
      bridgeItems.push(
        `<g transform="translate(${fmt(br.position[0])},${fmt(br.position[1])}) rotate(${fmt(deg)})">` +
          `<rect x="${fmt(-halfLen + shX)}" y="${fmt(-halfW + shY)}" width="${fmt(halfLen * 2)}" height="${fmt(halfW * 2)}" fill="${safeColor(palette.bridgeShadow, 'rgba(58,39,21,0.24)')}"/>` +
          `<rect x="${fmt(-halfLen)}" y="${fmt(-halfW)}" width="${fmt(halfLen * 2)}" height="${fmt(halfW * 2)}" fill="${safeColor(palette.bridgeDeck, '#ded0b4')}"/>` +
          `<line x1="0" y1="${fmt(-halfW)}" x2="0" y2="${fmt(halfW)}" stroke="${parapetColor}" stroke-opacity="0.24" stroke-width="${fmt(Math.max(0.24, parapetW * 0.65))}"/>` +
          `<path d="M${fmt(-halfLen - wingOut)},${fmt(-halfW - wingDrop)}L${fmt(-halfLen)},${fmt(-halfW)}L${fmt(halfLen)},${fmt(-halfW)}L${fmt(halfLen + wingOut)},${fmt(-halfW - wingDrop)}M${fmt(-halfLen - wingOut)},${fmt(halfW + wingDrop)}L${fmt(-halfLen)},${fmt(halfW)}L${fmt(halfLen)},${fmt(halfW)}L${fmt(halfLen + wingOut)},${fmt(halfW + wingDrop)}" fill="none" stroke="${parapetColor}" stroke-width="${fmt(parapetW)}" stroke-linecap="round" stroke-linejoin="round"/>` +
          `</g>`,
      );
    }
  }
  for (const wall of wallRings) {
    if (!wall.hasMoat || !wall.gates.length) continue;
    const [wcx, wcy] = computePolygonCentroid(wall.outerRing);
    const thickness = Math.max(1.8 * unitScale + 1.1, wall.thickness || 7);
    const spanLen = Math.max(7, Math.max(18 * unitScale, thickness * 2.4));
    const halfW = Math.max(2.4, Math.max(6.2 * unitScale, thickness * 0.78));
    const shX = 1.6 * unitScale;
    const shY = 2.0 * unitScale;
    for (const gate of wall.gates) {
      const [gx, gy] = gate.position;
      const dot = Math.cos(gate.angle) * (gx - wcx) + Math.sin(gate.angle) * (gy - wcy);
      const outSign = dot >= 0 ? 1 : -1;
      const shiftX = outSign * (thickness * 0.55 + spanLen * 0.5);
      const deg = (gate.angle * 180) / Math.PI;
      bridgeItems.push(
        `<g transform="translate(${fmt(gx)},${fmt(gy)}) rotate(${fmt(deg)})">` +
          `<rect x="${fmt(shiftX - spanLen * 0.5 + shX)}" y="${fmt(-halfW + shY)}" width="${fmt(spanLen)}" height="${fmt(halfW * 2)}" fill="${safeColor(palette.bridgeShadow, 'rgba(58,39,21,0.24)')}"/>` +
          `<rect x="${fmt(shiftX - spanLen * 0.5)}" y="${fmt(-halfW)}" width="${fmt(spanLen)}" height="${fmt(halfW * 2)}" fill="${safeColor(palette.bridgeDeck, '#ded0b4')}"/>` +
          `<path d="M${fmt(shiftX - spanLen * 0.5)},${fmt(-halfW)}L${fmt(shiftX + spanLen * 0.5)},${fmt(-halfW)}M${fmt(shiftX - spanLen * 0.5)},${fmt(halfW)}L${fmt(shiftX + spanLen * 0.5)},${fmt(halfW)}" fill="none" stroke="${safeColor(palette.bridgeParapet, '#5a4028')}" stroke-width="${fmt(Math.max(0.4, 1.4 * unitScale))}" stroke-linecap="round"/>` +
          `</g>`,
      );
    }
  }
  if (bridgeItems.length > 0) {
    parts.push(`<g id="street-bridges">${bridgeItems.join('')}</g>`);
  }

  // 6. 2.5D Pitched-Roof Buildings (full `synthesizeFineUrbanBuildings` set batched cleanly for compact fast SVG)
  const preparedBuildings = getPreparedStreetBuildings(layout);
  if (preparedBuildings.buildings.length > 0) {
    const { buildings: allBuildings, jitteredPolys: allJittered, facets: allFacets } = preparedBuildings;
    const shadowParts: string[] = [];
    const litByColor = new Map<string, string[]>();
    const shadedByColor = new Map<string, string[]>();
    const strokeByStyle = new Map<string, string[]>();
    const ridgeByColor = new Map<string, string[]>();
    const seamParts: string[] = [];

    const pushBucket = (map: Map<string, string[]>, key: string, seg: string): void => {
      if (!seg) return;
      const arr = map.get(key);
      if (arr) arr.push(seg);
      else map.set(key, [seg]);
    };

    for (let i = 0; i < allBuildings.length; i += 1) {
      const b = allBuildings[i];
      const tier = b.heightTier ?? 1;
      const [ox, oy] = resolveBuildingShadowOffset(b.heightTier, unitScale);
      const shSeg = polyPathOffsetSvg(allJittered[i], ox, oy, fmt);
      if (shSeg) shadowParts.push(shSeg);

      const bD = polyPathSvg(allJittered[i], fmt);
      const baseRoof = safeColor(resolveBuildingRoofColor(b, palette, theme), '#cba073');
      const shades = derivePitchedRoofColors(baseRoof, theme.id, palette.isUnderworld);
      const facets = allFacets[i];

      pushBucket(litByColor, shades.lit, bD);
      if (facets.shadedPoly && facets.shadedPoly.length >= 3) {
        pushBucket(shadedByColor, shades.shaded, polyPathSvg(facets.shadedPoly, fmt));
      }
      if (facets.ridge) {
        pushBucket(
          ridgeByColor,
          shades.crest,
          `M${fmt(facets.ridge[0][0])},${fmt(facets.ridge[0][1])}L${fmt(facets.ridge[1][0])},${fmt(facets.ridge[1][1])}`,
        );
      }
      if (facets.extraParts) {
        for (const part of facets.extraParts) {
          if (part.shadedPoly && part.shadedPoly.length >= 3) {
            pushBucket(shadedByColor, shades.shaded, polyPathSvg(part.shadedPoly, fmt));
          }
          if (part.ridge) {
            pushBucket(
              ridgeByColor,
              shades.crest,
              `M${fmt(part.ridge[0][0])},${fmt(part.ridge[0][1])}L${fmt(part.ridge[1][0])},${fmt(part.ridge[1][1])}`,
            );
          }
        }
      }
      if (facets.seams) {
        for (const sm of facets.seams) {
          seamParts.push(
            `M${fmt(sm[0][0])},${fmt(sm[0][1])}L${fmt(sm[1][0])},${fmt(sm[1][1])}`,
          );
        }
      }

      const stroke = safeColor(
        (theme.id === 'dark-tactical' || palette.isUnderworld) &&
          (tier === 3 || b.ringRole === 'palace')
          ? '#fbbf24'
          : b.ringRole === 'palace' && theme.id !== 'tracing-overlay'
            ? palette.palaceWallOuter
            : palette.buildingStroke,
        '#4a321e',
      );
      const sw = isDenseTrueScale
        ? tier === 3
          ? '0.46'
          : tier === 2
            ? '0.36'
            : '0.28'
        : tier === 3
          ? '1.18'
          : tier === 2
            ? '0.94'
            : '0.78';
      pushBucket(strokeByStyle, `${stroke}|${sw}`, bD);
    }

    const bldgParts: string[] = [];
    if (shadowParts.length > 0) {
      bldgParts.push(
        `<path d="${shadowParts.join('')}" fill="${safeColor(palette.buildingShadow, 'rgba(68,46,24,0.24)')}" fill-rule="nonzero"/>`,
      );
    }
    for (const [color, paths] of litByColor.entries()) {
      bldgParts.push(`<path d="${paths.join('')}" fill="${color}" fill-rule="nonzero"/>`);
    }
    for (const [color, paths] of shadedByColor.entries()) {
      bldgParts.push(`<path d="${paths.join('')}" fill="${color}" fill-rule="nonzero"/>`);
    }
    const svgRidgeW = fmt(isDenseTrueScale ? Math.max(0.18, 0.42 * unitScale) : 0.8);
    for (const [crest, segs] of ridgeByColor.entries()) {
      bldgParts.push(
        `<path d="${segs.join('')}" fill="none" stroke="${crest}" stroke-width="${svgRidgeW}" stroke-linecap="round"/>`,
      );
    }
    if (seamParts.length > 0) {
      bldgParts.push(
        `<path d="${seamParts.join('')}" fill="none" stroke="${palette.isUnderworld || theme.id === 'dark-tactical' ? 'rgba(12,10,18,0.46)' : 'rgba(72,44,24,0.38)'}" stroke-width="${svgRidgeW}" stroke-linecap="round"/>`,
      );
    }
    for (const [styleKey, paths] of strokeByStyle.entries()) {
      const [strokeColor, sw] = styleKey.split('|');
      bldgParts.push(
        `<path d="${paths.join('')}" fill="none" stroke="${strokeColor}" stroke-width="${sw}" stroke-linejoin="round"/>`,
      );
    }
    parts.push(`<g id="street-buildings">${bldgParts.join('')}</g>`);
  }

  // 6b. Striped colorful bazaar market stalls (`marketStalls`)
  if (layout.marketStalls && layout.marketStalls.length > 0) {
    const stallItems: string[] = [];
    const alt = safeColor(palette.stallStripeAlt, '#faf2e1');
    const stStroke = safeColor(palette.stallStroke, '#4e3520');
    const stShadow = safeColor(palette.buildingShadow, 'rgba(68,46,24,0.24)');
    for (let i = 0; i < layout.marketStalls.length; i += 1) {
      const st = layout.marketStalls[i];
      const sw = Math.max(0.55, st.width);
      const sh = Math.max(0.4, st.height);
      const hw = sw * 0.5;
      const hh = sh * 0.5;
      const shX = Math.min(1.4, sw * 0.2);
      const shY = Math.min(1.6, sh * 0.28);
      const deg = (st.angle * 180) / Math.PI;
      const awning = safeColor(st.awningColor, '#c84b31');
      const stripeCount = sw >= 4.2 ? 5 : 3;
      const stripeW = sw / stripeCount;
      let stripesSvg = '';
      for (let k = 1; k < stripeCount; k += 2) {
        stripesSvg += `<rect x="${fmt(-hw + k * stripeW)}" y="${fmt(-hh)}" width="${fmt(stripeW)}" height="${fmt(sh)}" fill="${alt}" fill-opacity="0.86"/>`;
      }
      const borderW = fmt(Math.min(Math.min(sw, sh) * 0.18, Math.max(0.16, 0.72 * unitScale)));
      stallItems.push(
        `<g transform="translate(${fmt(st.center[0])},${fmt(st.center[1])}) rotate(${fmt(deg)})">` +
          `<rect x="${fmt(-hw + shX)}" y="${fmt(-hh + shY)}" width="${fmt(sw)}" height="${fmt(sh)}" fill="${stShadow}"/>` +
          `<rect x="${fmt(-hw)}" y="${fmt(-hh)}" width="${fmt(sw)}" height="${fmt(sh)}" fill="${awning}"/>` +
          `${stripesSvg}` +
          `<rect x="${fmt(-hw)}" y="0" width="${fmt(sw)}" height="${fmt(hh)}" fill="#0f172a" fill-opacity="0.14"/>` +
          `<rect x="${fmt(-hw)}" y="${fmt(-hh)}" width="${fmt(sw)}" height="${fmt(sh)}" fill="none" stroke="${stStroke}" stroke-width="${borderW}"/>` +
          `</g>`,
      );
    }
    parts.push(`<g id="street-market-stalls">${stallItems.join('')}</g>`);
  }

  // 6c. Multi-lobe clustered canopy trees (`trees`: `park` / `avenue` / `grove`)
  if (hasExplicitTrees && layout.trees) {
    const tShadow = safeColor(palette.treeShadow, 'rgba(66,46,24,0.2)');
    const tDark = safeColor(palette.treeCanopyDark, '#6f8554');
    const tMid = safeColor(palette.treeCanopyMid, '#8ea36d');
    const tLight = safeColor(palette.treeCanopyLight, '#adc087');
    const tAve = safeColor(palette.treeAvenueFill, '#839b66');
    const tStroke = safeColor(palette.treeStroke, '#435737');
    const baseTreeSw = fmt(Math.max(0.18, 0.56 * unitScale));

    const shadowItems: string[] = [];
    const darkItems: string[] = [];
    const midItems: string[] = [];
    const aveItems: string[] = [];
    const lightItems: string[] = [];
    const outlineItems: string[] = [];

    for (let i = 0; i < layout.trees.length; i += 1) {
      const t = layout.trees[i];
      const [tx, ty] = t.position;
      const geom = computeTreeCanopyLobes(tx, ty, t.radius, i, t.kind);
      const sx = tx + geom.shadowDx;
      const sy = ty + geom.shadowDy;
      for (let li = 0; li < geom.lobes.length; li += 1) {
        const lobe = geom.lobes[li];
        const rFmt = fmt(lobe.r);
        shadowItems.push(`<circle cx="${fmt(sx + lobe.dx)}" cy="${fmt(sy + lobe.dy)}" r="${rFmt}"/>`);
        const circleSvg = `<circle cx="${fmt(tx + lobe.dx)}" cy="${fmt(ty + lobe.dy)}" r="${rFmt}"/>`;
        outlineItems.push(circleSvg);
        if (lobe.tone === 'dark') {
          darkItems.push(circleSvg);
        } else if (lobe.tone === 'light') {
          lightItems.push(circleSvg);
        } else if (t.kind === 'avenue') {
          aveItems.push(circleSvg);
        } else {
          midItems.push(circleSvg);
        }
      }
      lightItems.push(
        `<circle cx="${fmt(tx + geom.highlightDx)}" cy="${fmt(ty + geom.highlightDy)}" r="${fmt(geom.highlightR)}"/>`,
      );
    }

    const treeGroups: string[] = [];
    if (shadowItems.length > 0) treeGroups.push(`<g fill="${tShadow}">${shadowItems.join('')}</g>`);
    if (darkItems.length > 0) treeGroups.push(`<g fill="${tDark}">${darkItems.join('')}</g>`);
    if (outlineItems.length > 0) {
      treeGroups.push(
        `<g fill="none" stroke="${tStroke}" stroke-opacity="0.58" stroke-width="${baseTreeSw}">${outlineItems.join('')}</g>`,
      );
    }
    if (midItems.length > 0) treeGroups.push(`<g fill="${tMid}">${midItems.join('')}</g>`);
    if (aveItems.length > 0) treeGroups.push(`<g fill="${tAve}">${aveItems.join('')}</g>`);
    if (lightItems.length > 0) treeGroups.push(`<g fill="${tLight}">${lightItems.join('')}</g>`);
    if (treeGroups.length > 0) {
      parts.push(`<g id="street-trees">${treeGroups.join('')}</g>`);
    }
  }

  // 7. Multi-ring stone fortifications (`walls`, falling back gracefully to `wall`; strictly omitted when empty)
  if (wallRings.length > 0) {
    const allWallItems: string[] = [];

    for (let wi = 0; wi < wallRings.length; wi += 1) {
      const wall = wallRings[wi];
      const role = resolveWallRingRole(wall, wi, wallRings.length);
      const style = resolveWallRoleStyle(role, palette);
      const thickness = Math.max(1.8 * unitScale + 1.1, (wall.thickness || 7) * style.thicknessMult);
      const hasRiverSegments = Array.isArray(wall.segments) && wall.segments.some((s) => s.length >= 2);
      const rawSegments = resolveWallDrawSegments(wall, thickness);
      const wallAmp = clampVal(0.48 * unitScale, 0.2, 0.62);
      const segments = rawSegments.map((seg, si) =>
        jitterPolyline(seg, `wall_${role}_${si}_${seg.length}`, wallAmp, 16, false),
      );
      const bastions =
        wall.bastions && wall.bastions.length > 0
          ? wall.bastions
          : hasRiverSegments
            ? []
            : selectWallBastionPoints(wall.outerRing, wall.gates, thickness, unitScale);
      const ringItems: string[] = [];
      const wShX = 2.4 * unitScale;
      const wShY = 2.9 * unitScale;

      if (segments.length > 0) {
        const wallD = segments.map((s) => linePathSvg(s, fmt)).filter(Boolean).join('');
        const shadowD = segments
          .map((s) => linePathSvg(s.map((p) => [p[0] + wShX, p[1] + wShY] as Vec2), fmt))
          .filter(Boolean)
          .join('');
        if (shadowD) {
          ringItems.push(
            `<path d="${shadowD}" fill="none" stroke="${safeColor(palette.wallShadow, 'rgba(58,38,20,0.28)')}" stroke-width="${fmt(thickness + Math.max(1.0, 3.4 * unitScale))}" stroke-linejoin="round"/>`,
          );
        }
        if (wallD) {
          const dashStr = style.isPalace
            ? `${fmt(Math.max(1.6, 6.0 * unitScale))} ${fmt(Math.max(1.2, 3.2 * unitScale))}`
            : `${fmt(Math.max(1.4, 4.2 * unitScale))} ${fmt(Math.max(1.4, 4.2 * unitScale))}`;
          ringItems.push(
            `<path d="${wallD}" fill="none" stroke="${safeColor(style.outer, '#563e27')}" stroke-width="${fmt(thickness + Math.max(0.75, 2.4 * unitScale))}" stroke-linejoin="round"/>`,
            `<path d="${wallD}" fill="none" stroke="${safeColor(style.core, '#ccbba0')}" stroke-width="${fmt(Math.max(1.0, thickness - Math.max(0.48, 1.15 * unitScale)))}" stroke-linejoin="round"/>`,
            `<path d="${wallD}" fill="none" stroke="${safeColor(style.crest, '#7b5f42')}" stroke-width="${fmt(Math.max(0.42, thickness * (style.isPalace ? 0.28 : 0.22)))}" stroke-dasharray="${dashStr}" stroke-linejoin="round"/>`,
          );
        }
      }

      const bastionR = Math.max(1.5, thickness * (style.isInner ? 0.68 : 0.62));
      const bShX = 1.9 * unitScale;
      const bShY = 2.1 * unitScale;
      const tFill = safeColor(style.towerFill, '#baa688');
      const tStroke = safeColor(style.towerStroke, '#47301c');
      const wShadow = safeColor(palette.wallShadow, 'rgba(58,38,20,0.28)');
      const crestColor = safeColor(style.crest, '#7b5f42');
      const tSw = fmt(Math.max(0.38, 1.35 * unitScale));

      for (const [bx, by] of bastions) {
        if (style.isPalace) {
          const sq = bastionR * 1.02;
          ringItems.push(
            `<rect x="${fmt(bx - sq + bShX)}" y="${fmt(by - sq + bShY)}" width="${fmt(sq * 2)}" height="${fmt(sq * 2)}" fill="${wShadow}"/>`,
            `<rect x="${fmt(bx - sq)}" y="${fmt(by - sq)}" width="${fmt(sq * 2)}" height="${fmt(sq * 2)}" fill="${tFill}" stroke="${tStroke}" stroke-width="${tSw}"/>`,
            `<rect x="${fmt(bx - sq * 0.54)}" y="${fmt(by - sq * 0.54)}" width="${fmt(sq * 1.08)}" height="${fmt(sq * 1.08)}" fill="none" stroke="${crestColor}" stroke-width="${fmt(Math.max(0.3, 1.0 * unitScale))}"/>`,
          );
        } else {
          ringItems.push(
            `<circle cx="${fmt(bx + bShX)}" cy="${fmt(by + bShY)}" r="${fmt(bastionR)}" fill="${wShadow}"/>`,
            `<circle cx="${fmt(bx)}" cy="${fmt(by)}" r="${fmt(bastionR)}" fill="${tFill}" stroke="${tStroke}" stroke-width="${tSw}"/>`,
          );
          if (style.isInner) {
            ringItems.push(
              `<circle cx="${fmt(bx)}" cy="${fmt(by)}" r="${fmt(bastionR * 0.54)}" fill="none" stroke="${crestColor}" stroke-width="${fmt(Math.max(0.28, 0.92 * unitScale))}"/>`,
            );
          }
        }
      }

      const span = Math.max(5.2, Math.max(12.5 * unitScale, thickness * 1.48));
      const towerR = Math.max(2.35, thickness * (style.isInner ? 0.72 : 0.66));
      const railGap = Math.max(0.8, 2.4 * unitScale);
      for (const gate of wall.gates) {
        const deg = (gate.angle * 180) / Math.PI;
        const accent = safeColor(
          gate.kind === 'rail_gate'
            ? palette.railGateAccent
            : gate.kind === 'harbor_gate'
              ? palette.harborGateAccent
              : style.isPalace
                ? palette.palaceWallCrest
                : palette.gateStroke,
          '#4c331e',
        );
        const extraMark =
          gate.kind === 'rail_gate'
            ? `<path d="M${fmt(-towerR * 1.35)},${fmt(-railGap)}L${fmt(towerR * 1.35)},${fmt(-railGap)}M${fmt(-towerR * 1.35)},${fmt(railGap)}L${fmt(towerR * 1.35)},${fmt(railGap)}" fill="none" stroke="${accent}" stroke-width="${fmt(Math.max(0.35, 1.25 * unitScale))}" stroke-linecap="round"/>`
            : gate.kind === 'harbor_gate'
              ? `<path d="M${fmt(towerR * 0.2)},${fmt(-span * 0.45)}L${fmt(towerR * 0.9)},0L${fmt(towerR * 0.2)},${fmt(span * 0.45)}" fill="none" stroke="${accent}" stroke-width="${fmt(Math.max(0.35, 1.25 * unitScale))}" stroke-linecap="round" stroke-linejoin="round"/>`
              : '';
        const towerShapes = style.isPalace
          ? `<rect x="${fmt(-towerR * 1.05)}" y="${fmt(-span - towerR * 1.05)}" width="${fmt(towerR * 2.1)}" height="${fmt(towerR * 2.1)}" fill="${tFill}" stroke="${tStroke}" stroke-width="${tSw}"/>` +
            `<rect x="${fmt(-towerR * 1.05)}" y="${fmt(span - towerR * 1.05)}" width="${fmt(towerR * 2.1)}" height="${fmt(towerR * 2.1)}" fill="${tFill}" stroke="${tStroke}" stroke-width="${tSw}"/>`
          : `<circle cx="0" cy="${fmt(-span)}" r="${fmt(towerR)}" fill="${tFill}" stroke="${tStroke}" stroke-width="${tSw}"/>` +
            `<circle cx="0" cy="${fmt(span)}" r="${fmt(towerR)}" fill="${tFill}" stroke="${tStroke}" stroke-width="${tSw}"/>`;
        ringItems.push(
          `<g id="street-gate-${sanitizeSvgId(gate.id)}" data-gate-kind="${escapeXmlAttr(gate.kind)}" transform="translate(${fmt(gate.position[0])},${fmt(gate.position[1])}) rotate(${fmt(deg)})">` +
            `<rect x="${fmt(-towerR * 0.65)}" y="${fmt(-span + towerR * 0.35)}" width="${fmt(towerR * 1.3)}" height="${fmt((span - towerR * 0.35) * 2)}" fill="${safeColor(style.core, '#ccbba0')}" stroke="${safeColor(style.outer, '#563e27')}" stroke-width="${fmt(Math.max(0.32, 1.15 * unitScale))}"/>` +
            `${towerShapes}` +
            `<path d="M${fmt(-towerR * 0.55)},${fmt(-span + towerR * 0.5)}Q${fmt(towerR * 0.48)},0 ${fmt(-towerR * 0.55)},${fmt(span - towerR * 0.5)}" fill="none" stroke="${accent}" stroke-width="${fmt(Math.max(0.55, 2.0 * unitScale))}" stroke-linecap="round"/>` +
            `${extraMark}</g>`,
        );
      }

      if (Array.isArray(wall.watergateTowers) && wall.watergateTowers.length > 0) {
        const wtR = Math.max(2.2, thickness * 0.95);
        const capAccent = safeColor(palette.harborGateAccent, '#3f6473');
        for (const [wx, wy] of wall.watergateTowers) {
          ringItems.push(
            `<g data-watergate-tower="true">` +
              `<circle cx="${fmt(wx + bShX * 1.15)}" cy="${fmt(wy + bShY * 1.15)}" r="${fmt(wtR * 1.06)}" fill="${wShadow}"/>` +
              `<circle cx="${fmt(wx)}" cy="${fmt(wy)}" r="${fmt(wtR)}" fill="${tFill}" stroke="${tStroke}" stroke-width="${fmt(Math.max(0.42, 1.45 * unitScale))}"/>` +
              `<circle cx="${fmt(wx)}" cy="${fmt(wy)}" r="${fmt(wtR * 0.56)}" fill="${capAccent}" fill-opacity="0.72" stroke="#fef3c7" stroke-opacity="0.7" stroke-width="${fmt(Math.max(0.28, 0.85 * unitScale))}"/>` +
              `<circle cx="${fmt(wx - wtR * 0.14)}" cy="${fmt(wy - wtR * 0.14)}" r="${fmt(Math.max(0.55, wtR * 0.2))}" fill="#fffbeb"/>` +
              `</g>`,
          );
        }
      }

      if (ringItems.length > 0) {
        allWallItems.push(
          `<g id="street-wall-ring-${wi}" data-ring-role="${escapeXmlAttr(role)}">${ringItems.join('')}</g>`,
        );
      }
    }

    if (allWallItems.length > 0) {
      parts.push(`<g id="street-wall">${allWallItems.join('')}</g>`);
    }
  }

  // 7b. Dedicated elevated monumental bridges / viaducts / grand avenues SVG layer
  if (layout.streets.length > 0) {
    const monSvg = buildMonumentalStreetsSvg(layout.streets, palette, p11, theme, fmt, unitScale);
    if (monSvg) {
      parts.push(monSvg);
    }
  }

  // 8. Global Zero-Overlap Typography Solver (Landmarks + Vertical Links + District Labels)
  const labelSolution = solveMegacityLabels(layout, {
    sceneWidth: options.sceneWidth,
    sceneHeight: options.sceneHeight,
    scaleComp: 1,
    nameOverrides: options.landmarkNameOverrides,
  });

  // 8a. Crisp classical serif district labels (`districtLabels`)
  if (labelSolution.districts.length > 0) {
    const distFamily = escapeXmlAttr(
      theme.id === 'modern-atlas'
        ? theme.typography.sansFamily
        : CLASSICAL_SERIF_FONT,
    );
    const distFill = safeColor(palette.districtLabelFill, 'rgba(70,44,24,0.86)');
    const distHalo = safeColor(palette.districtLabelHalo, 'rgba(244,233,206,0.94)');
    const distItems = labelSolution.districts.map((dl, idx) => {
      const tracking = fmt(resolveDistrictLabelTracking(dl.label.name, 1));
      return `<text id="street-district-${idx}" data-district-kind="${escapeXmlAttr(dl.label.kind)}" x="${fmt(dl.position[0])}" y="${fmt(dl.position[1])}" text-anchor="middle" dominant-baseline="central" font-family="${distFamily}" font-size="${fmt(dl.fontSize)}" font-weight="700" letter-spacing="${tracking}" fill="${distFill}" stroke="${distHalo}" stroke-width="3.6" stroke-linejoin="round" paint-order="stroke">${escapeXmlAttr(dl.label.name)}</text>`;
    });
    parts.push(`<g id="street-district-labels">${distItems.join('')}</g>`);
  }

  // 8b. 16-Category Copperplate Hand-Inked Architectural Landmarks (ZERO plastic sticker badges!)
  const landmarks = layout.landmarks ?? [];
  if (landmarks.length > 0) {
    const orderedLandmarks = [...landmarks].sort(
      (a, b) => landmarkSizeOrder(a.size) - landmarkSizeOrder(b.size) || a.id.localeCompare(b.id),
    );
    const lmItems: string[] = [];
    const labelFontFamily = escapeXmlAttr(
      theme.id === 'modern-atlas'
        ? theme.typography.sansFamily
        : CLASSICAL_SERIF_FONT,
    );

    for (const lm of orderedLandmarks) {
      const colors = resolveLandmarkColors(lm, palette, theme);
      const [shX, shY] = landmarkShadowOffset(lm.size, unitScale);
      const wingShades = derivePitchedRoofColors(colors.wingRoof, theme.id, palette.isUnderworld);
      const mainShades = derivePitchedRoofColors(colors.roof, theme.id, palette.isUnderworld);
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
          const wingFacets = computePitchedRoofFacets(wing);
          pieces.push(
            `<polygon data-landmark-part="wing-shadow" points="${polyPointsSvg(wing, fmt, shX * 0.72, shY * 0.72)}" fill="${safeColor(palette.buildingShadow, 'rgba(68,46,24,0.24)')}"/>`,
            `<polygon data-landmark-part="wing" points="${polyPointsSvg(wing, fmt)}" fill="${safeColor(wingShades.lit, '#8f5b3a')}" stroke="${safeColor(palette.buildingStroke, '#4a321e')}" stroke-width="1.15" stroke-linejoin="round"/>`,
          );
          if (wingFacets.shadedPoly && wingFacets.shadedPoly.length >= 3) {
            pieces.push(
              `<polygon points="${polyPointsSvg(wingFacets.shadedPoly, fmt)}" fill="${safeColor(wingShades.shaded, '#74482c')}"/>`,
            );
          }
          if (wingFacets.ridge) {
            pieces.push(
              `<line x1="${fmt(wingFacets.ridge[0][0])}" y1="${fmt(wingFacets.ridge[0][1])}" x2="${fmt(wingFacets.ridge[1][0])}" y2="${fmt(wingFacets.ridge[1][1])}" stroke="${safeColor(wingShades.crest, 'rgba(255,248,232,0.5)')}" stroke-width="0.9" stroke-linecap="round"/>`,
            );
          }
        }
      }

      if (lm.footprint.length >= 3) {
        const mainFacets = computePitchedRoofFacets(lm.footprint);
        const mainStroke = safeColor(
          lm.size === 'monumental' || palette.isUnderworld || theme.isDark
            ? colors.accent
            : palette.buildingStroke,
          '#4a321e',
        );
        const sw = lm.size === 'monumental' ? '2.1' : lm.size === 'large' ? '1.65' : '1.35';
        pieces.push(
          `<polygon data-landmark-part="shadow" points="${polyPointsSvg(lm.footprint, fmt, shX, shY)}" fill="${safeColor(palette.buildingShadow, 'rgba(68,46,24,0.24)')}"/>`,
          `<polygon data-landmark-part="footprint" points="${polyPointsSvg(lm.footprint, fmt)}" fill="${safeColor(mainShades.lit, '#a66b46')}" stroke="${mainStroke}" stroke-width="${sw}" stroke-linejoin="round"/>`,
        );
        if (mainFacets.shadedPoly && mainFacets.shadedPoly.length >= 3) {
          pieces.push(
            `<polygon points="${polyPointsSvg(mainFacets.shadedPoly, fmt)}" fill="${safeColor(mainShades.shaded, '#855336')}"/>`,
          );
        }
        if (mainFacets.extraParts) {
          for (const part of mainFacets.extraParts) {
            if (part.shadedPoly && part.shadedPoly.length >= 3) {
              pieces.push(
                `<polygon points="${polyPointsSvg(part.shadedPoly, fmt)}" fill="${safeColor(mainShades.shaded, '#855336')}"/>`,
              );
            }
          }
        }
        pieces.push(buildLandmarkRoofDetailSvg(lm, colors, palette, fmt));
      }

      lmItems.push(
        `<g id="street-landmark-${sanitizeSvgId(lm.id)}" data-landmark-id="${escapeXmlAttr(lm.id)}" data-entity-id="${escapeXmlAttr(lm.entityId)}" data-landmark-category="${escapeXmlAttr(lm.category)}" data-landmark-size="${escapeXmlAttr(lm.size)}">${pieces.join('')}</g>`,
      );
    }

    // Leader lines + ZERO-overlap haloed landmark names `<text>`
    const fill = safeColor(palette.landmarkLabelFill, '#2c1b0e');
    const halo = safeColor(palette.landmarkLabelHalo, '#fcf6e8');
    const leaderStroke = safeColor(palette.leaderLineStroke, '#593d23');
    const leaderHalo = safeColor(palette.leaderLineHalo, '#fcf6e8');
    for (const item of labelSolution.landmarks) {
      if (item.leaderLine) {
        const [p0, p1] = item.leaderLine;
        const pw = item.box[2] - item.box[0];
        const ph = item.box[3] - item.box[1];
        lmItems.push(
          `<line x1="${fmt(p0[0])}" y1="${fmt(p0[1])}" x2="${fmt(p1[0])}" y2="${fmt(p1[1])}" stroke="${leaderHalo}" stroke-width="2.4" stroke-linecap="round"/>`,
          `<line data-landmark-leader="${escapeXmlAttr(item.landmark.id)}" x1="${fmt(p0[0])}" y1="${fmt(p0[1])}" x2="${fmt(p1[0])}" y2="${fmt(p1[1])}" stroke="${leaderStroke}" stroke-width="1" stroke-linecap="round"/>`,
          `<circle cx="${fmt(p0[0])}" cy="${fmt(p0[1])}" r="1.6" fill="${leaderStroke}"/>`,
          `<rect x="${fmt(item.box[0])}" y="${fmt(item.box[1])}" width="${fmt(pw)}" height="${fmt(ph)}" rx="${fmt(ph * 0.42)}" fill="${halo}" fill-opacity="0.86" stroke="${leaderStroke}" stroke-width="0.9"/>`,
        );
      }
      lmItems.push(
        `<text id="street-landmark-label-${sanitizeSvgId(item.landmark.id)}" data-landmark-id="${escapeXmlAttr(item.landmark.id)}" x="${fmt(item.anchor[0])}" y="${fmt(item.anchor[1])}" text-anchor="middle" dominant-baseline="central" font-family="${labelFontFamily}" font-size="${fmt(item.fontSize)}" font-weight="${item.fontWeight}" fill="${fill}" stroke="${halo}" stroke-width="3.2" stroke-linejoin="round" paint-order="stroke">${escapeXmlAttr(item.displayName)}</text>`,
      );
    }

    parts.push(`<g id="street-landmarks">${lmItems.join('')}</g>`);
  }

  // 9. Vertical Connectivity Facilities (`stairway` / `elevator` / `ramp` / `portal`)
  if (labelSolution.verticalLinks.length > 0) {
    const linkItems: string[] = [];
    const sansFont = escapeXmlAttr(theme.typography.sansFamily);
    for (const placedLink of labelSolution.verticalLinks) {
      const link = placedLink.link;
      const [lx, ly] = link.position;
      const r = placedLink.iconRadius;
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

      const [px, py] = placedLink.pillCenter;
      const pillW = placedLink.pillWidth;
      const pillH = placedLink.pillHeight;

      linkItems.push(
        `<g id="street-vlink-${sanitizeSvgId(link.id)}" data-vlink-kind="${escapeXmlAttr(link.kind)}" data-vlink-dir="${escapeXmlAttr(link.direction)}" data-to-layer="${escapeXmlAttr(link.toLayerId)}">` +
          `<g transform="translate(${fmt(lx)},${fmt(ly)})">${shapeSvg}</g>` +
          `<rect x="${fmt(px - pillW * 0.5)}" y="${fmt(py - pillH * 0.5)}" width="${fmt(pillW)}" height="${fmt(pillH)}" rx="${fmt(pillH * 0.45)}" fill="${bg}" fill-opacity="0.92" stroke="${accent}" stroke-width="1.1"/>` +
          `<text x="${fmt(px)}" y="${fmt(py)}" text-anchor="middle" dominant-baseline="central" font-family="${sansFont}" font-size="9.2" font-weight="600" fill="${textFill}">${escapeXmlAttr(placedLink.caption)}</text>` +
          `</g>`,
      );
    }
    parts.push(`<g id="street-vertical-links">${linkItems.join('')}</g>`);
  }

  // 10. Tangent-Aligned Upright Curved Street Names `<text transform="translate(...) rotate(...)">`
  if (layout.streets.length > 0) {
    const streetLabels = computeStreetLabelPlacements(
      layout.streets,
      labelSolution.obstacleBoxes,
      labelSolution.landmarkCenters,
      1,
      labelSolution.obstacleField,
    );
    if (streetLabels.length > 0) {
      const streetFamily = escapeXmlAttr(
        theme.id === 'modern-atlas'
          ? theme.typography.sansFamily
          : CLASSICAL_SERIF_FONT,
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
