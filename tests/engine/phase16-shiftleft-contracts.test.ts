/**
 * World Map Studio — Phase 16 Shift-Left Frozen Contract Suite (Gate 0 Owner: shiftleft-contract-qa)
 *
 * Executable, calibrated, ungameable contract specifications for ALL 3 Phase 16 Targets:
 *
 *   Target 1 — 5 City Micro-Defects (`organicCityEngine.ts`, `streetLayoutGeometry.ts`, `drawStreetLayout.ts`, `exportSvg.ts`, `viewport.ts`):
 *     ①A `eastern-imperial-grid-capital`: `西市百工锻造坊` workshop blocks reject monotonous identical
 *        horizontal shutter-slat strips (require mixed orientations, compound/L-shape footprints,
 *        meaningful depth/aspect diversity, and preserved open work yards).
 *     ①B `eastern-imperial-grid-capital`: `太极紫宸殿` south horizontal `东西长安大道` is strictly
 *        horizontal (`maxY - minY <= 0.6u`), sits south of `太极紫宸殿`, keeps all internal imperial
 *        arterials strictly orthogonal (`min(spanX, spanY) <= 0.6u`), aligns west & east halves
 *        (`|yWest - yEast| <= 0.6u`), and eliminates vertical half-grid jogs across `朱雀御街`.
 *     ②A Urban landmark labels (`solveMegacityLabels`) keep 100% of urban landmarks rendered (zero
 *        silent drops, explicit `锻造工坊` & `河畔货栈码头` presence), anchor inside `outerWall.outerRing`,
 *        and keep all 9 label-box probe points (center + 4 corners + 4 edge midpoints) strictly inside
 *        `outerWall.outerRing` at both `scaleComp: 1` and default city fit-zoom `scaleComp: 1.08`.
 *     ②B `triple-ring-imperial-metropolis`: blocks NE of `星穹大图书馆` and large urban parcels are
 *        never empty blank voids (must contain buildings, trees/gardens, market stalls, or landmark mass).
 *     ②C West gate / inner citadel wall area (`triple-ring` & generic river-capital): 0 dangling
 *        segments (`len < 36u`), 0 detached 0-connected islands of any length, and 0 disconnected
 *        dead-end tips of any length terminating within `18u` of any fortification wall away from gates.
 *     ③  `river-island-canal-venice`: N-S branch canals exhibit translation-invariant shape asymmetry
 *        (`range(x0(y) + x1(y)) >= 32u` + `meanMirrorDiff >= 22u`), feature either a connected side
 *        canal branch (`len >= 45u`) or a 3-step organic dogleg bend (`>= 14°`), keep `>= 1` bridge
 *        per branch canal, `0` unbridged ground street canal crossings, and `0` building centroids in canals.
 *     ④  Monumental bridge semi-circular overlook balconies (`computeMonumentalBridgeGeometry`) emit
 *        genuine balconies (`evaluatedBalconies >= 2`, `overlookRadius >= halfWidth * 0.50`) with clean
 *        clearance (`>= 1.0u`) from adjacent ground fine-street curbs/corners.
 *     ⑤A External direction plaques (`drawStreetLayoutBoundaryAnchors` + `exportToSvg`) stay strictly
 *        inside canvas bounds, strictly outside `outerWall.outerRing` (all 4 corners + center), have 0
 *        pairwise plaque overlap, and strictly avoid both the top-right `分区图例` safe zone
 *        (`!(x1 > width - 170 && y0 < 170)`) and top toolbar band (`y0 >= 104`, `cy >= 115`).
 *     ⑤B City default fit-zoom helper (`fitCitySceneToViewport`) yields `0.88–0.94` (`88%–94%`) on
 *        `1440×900` across standard AND high-north-wall (`minY <= 100`) cities with clean north/south
 *        margins (`northWallScreenY >= 92px`, `southWallScreenY <= 870px`) and scales responsively on `1280×720`.
 *
 *   Target 2 — Azgaar-Grade Hand-Drawn Relief Stamps (`src/renderer/reliefStamps.ts`):
 *     - Frozen module API: `shouldRenderReliefStamps`, `buildReliefStampLayout`,
 *       `drawReliefStampsCanvas`, `buildReliefStampsSvg`; `'reliefStamps'` in `ALL_OPTIONAL_LAYER_IDS`.
 *     - Tracing-Overlay & 14K Artwork Backdrop RED LINE (including `hasSculptedTerrain: true`!):
 *       strictly 0 stamps rendered by default when `hasBackdrop: true` across BOTH `exportToSvg` and
 *       `renderSceneToContext`; manual opt-in (`reliefStamps: true`) works; procedural worlds ON.
 *     - Rich deterministic multi-biome stamps with biome-to-stamp placement fidelity, natural size
 *       variation (`maxScale - minScale >= 0.15`), 0 water/lake stamps, 0 settlement-center collisions,
 *       0 military-parade 3×3 Cartesian grids, WeakMap caching, curved Bézier multi-stroke copperplate
 *       craft (`>= 2` SVG primitives/stamp, `curvedOps >= 15`), all-theme muted pigment caps across
 *       `#hex`/`rgb()`/`hsl()`, SVG Z-order (`biomes < reliefStamps < settlements & labels`), and 0 `'evenodd'`.
 *
 *   Target 3 — Enhanced Terrain Sculpting Brush (`src/engine/mutations.ts` + `src/schema/types.ts` + `src/schema/validate.ts`):
 *     - `mode: 'smooth'` passes `validateDocument`, strictly reduces local elevation variance on spiky
 *       inland AND coastal/ocean patches while preserving local mean (`|Δmean| <= 0.08`), causes 0 drift
 *       on flat plateaus and distant cells.
 *     - `falloffSharpness` (`[0, 1]`: `0` soft Gaussian vs `1` crisp sharp) passes `validateDocument`,
 *       handles exact `0` & `1` boundaries cleanly (`0` NaN, `0` negative overshoot), decays monotonically,
 *       produces crisper plateau vs softer taper on `raise`, `lower`, and `jagged > 0`.
 *     - One-click `{ type: 'terrain:recomputeHydrology', recomputeBiomes: true | false }` passes
 *       `validateDocument`, preserves sculpted elevations, updates biomes when `recomputeBiomes: true`
 *       and preserves user-painted biomes when `recomputeBiomes: false`, rebuilds strictly downhill
 *       natural rivers (`0` uphill climbs), and 100% preserves `extensions['wms.geography']` (including
 *       rendered `scene.rivers`/`scene.lakes`), custom realm geometry, all realm metadata, settlements,
 *       provinces, and routes.
 *     - Atomic 1-step `Ctrl+Z` Undo (`createUndoManager`) restores exact pre-stroke elevations, biomes,
 *       and rivers for BOTH a multi-step smooth/raise drag AND `terrain:recomputeHydrology`.
 *
 * STRICT PRIVACY: 100% generic fictional fixtures — zero private worldbook paths, names, or titles.
 */

import { normalizedElevationToMeters } from '../../src/engine';
import { describe, expect, it } from 'vitest';
import {
  CITY_BLUEPRINT_PRESETS,
  STREET_LAYOUT_EXTENSION_KEY,
  applyMutation,
  buildRenderScene,
  clearEngineCaches,
  createAtlasManifest,
  createUndoManager,
  generateDocument,
  generateSettlementStreetMap,
  materializeChildNode,
  synthesizeFineUrbanBuildings,
} from '../../src/engine';
import { pointInPolygon, polygonArea, polygonCentroid } from '../../src/engine/geometry';
import {
  computeMonumentalBridgeGeometry,
  drawStreetLayoutBoundaryAnchors,
  exportToSvg,
  isElevatedMonumentalStreet,
  renderSceneToContext,
  solveMegacityLabels,
  worldToScreen,
  type CanvasBackdropSource,
} from '../../src/renderer';
import { smoothRoutePolyline } from '../../src/renderer/drawRoutes';
import * as viewportMod from '../../src/renderer/viewport';
import {
  ALL_OPTIONAL_LAYER_IDS,
  CUSTOM_GEOGRAPHY_EXTENSION_KEY,
  createDefaultLayerVisibility,
  validateDocument,
  type BBox,
  type BackdropImageConfig,
  type BoundaryAnchor,
  type CityBlueprintSpec,
  type CustomGeographyExtension,
  type LayerVisibility,
  type RenderScene,
  type StreetBuildingFootprint,
  type StreetLayoutScene,
  type ThemeId,
  type ThemeTokens,
  type Vec2,
  type ViewportTransform,
  type WorldMutation,
} from '../../src/schema';
import { getThemeTokens } from '../../src/themes';

/* -------------------------------------------------------------------------- */
/* Frozen Phase 16 Shared API Contract Interfaces                             */
/* -------------------------------------------------------------------------- */

type ReliefStampKind =
  | 'alpine_peak'
  | 'mountain_ridge'
  | 'hill'
  | 'conifer_cluster'
  | 'deciduous_cluster'
  | 'tropical_cluster'
  | 'dune_ripple'
  | 'wetland_reeds';

interface ReliefStampItem {
  id: string;
  kind: ReliefStampKind;
  position: Vec2;
  scale: number;
  variant?: number;
  cellId?: number;
}

interface ReliefStampLayoutContract {
  stamps: readonly ReliefStampItem[];
}

interface ReliefStampRenderContext {
  hasBackdrop?: boolean;
  themeId?: ThemeId;
  hasStreetLayout?: boolean;
}

interface ReliefStampsModuleContract {
  shouldRenderReliefStamps: (
    visibility: LayerVisibility & { reliefStamps?: boolean },
    context?: ReliefStampRenderContext,
  ) => boolean;
  buildReliefStampLayout: (scene: RenderScene) => ReliefStampLayoutContract;
  drawReliefStampsCanvas: (
    ctx: CanvasRenderingContext2D,
    layout: ReliefStampLayoutContract,
    theme: ThemeTokens,
    options?: { viewportScale?: number },
  ) => void;
  buildReliefStampsSvg: (
    layout: ReliefStampLayoutContract,
    theme: ThemeTokens,
    options?: { precision?: number },
  ) => string;
}

interface CityFitViewportOptions {
  contentBounds?: BBox;
  topInset?: number;
  bottomInset?: number;
  sideInset?: number;
}

type FitCitySceneToViewportFn = (
  sceneWidth: number,
  sceneHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  options?: CityFitViewportOptions,
) => ViewportTransform;

interface Phase16TerrainModifyMutation {
  type: 'terrain:modify';
  mode: 'raise' | 'lower' | 'smooth' | 'set_elevation' | 'set_biome';
  center?: Vec2;
  radius?: number;
  cellIds?: number[];
  delta?: number;
  elevation?: number;
  biome?: string;
  falloff?: 'smooth' | 'flat';
  /** Brush falloff sharpness in [0, 1]: 0 = soft Gaussian dome, 1 = crisp sharp plateau. */
  falloffSharpness?: number;
  jagged?: number;
  skipHydrology?: boolean;
  reason?: string;
}

interface Phase16RecomputeHydrologyMutation {
  type: 'terrain:recomputeHydrology';
  recomputeBiomes?: boolean;
  reason?: string;
}

const RELIEF_STAMPS_MODULE_SPECIFIER = ['..', '..', 'src', 'renderer', 'reliefStamps'].join('/');

async function loadReliefStampsModule(): Promise<ReliefStampsModuleContract> {
  const mod = (await import(
    /* @vite-ignore */ RELIEF_STAMPS_MODULE_SPECIFIER
  )) as Partial<ReliefStampsModuleContract>;
  return mod as ReliefStampsModuleContract;
}

/* -------------------------------------------------------------------------- */
/* Geometry & Colorimetry Helpers                                             */
/* -------------------------------------------------------------------------- */

const TEST_TIMEOUT = 120_000;

interface BBox4 {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function openRing(ring: readonly Vec2[]): Vec2[] {
  if (ring.length >= 2) {
    const a = ring[0];
    const b = ring[ring.length - 1];
    if (Math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-6) {
      return ring.slice(0, -1) as Vec2[];
    }
  }
  return ring.slice() as Vec2[];
}

function bboxOf(pts: readonly Vec2[]): BBox4 {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of pts) {
    if (p[0] < minX) minX = p[0];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[1] > maxY) maxY = p[1];
  }
  return { minX, minY, maxX, maxY };
}

function boxesStrictlyOverlap(a: BBox, b: BBox): boolean {
  return a[0] < b[2] - 0.5 && a[2] > b[0] + 0.5 && a[1] < b[3] - 0.5 && a[3] > b[1] + 0.5;
}

function polylineLength(pts: readonly Vec2[]): number {
  let sum = 0;
  for (let i = 1; i < pts.length; i += 1) {
    sum += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  }
  return sum;
}

function pointSegDist(p: Vec2, a: Vec2, b: Vec2): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const l2 = dx * dx + dy * dy;
  if (l2 <= 1e-12) return Math.hypot(p[0] - a[0], p[1] - a[1]);
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2));
  return Math.hypot(p[0] - (a[0] + dx * t), p[1] - (a[1] + dy * t));
}

function pointRingBoundaryDist(p: Vec2, ring: readonly Vec2[]): number {
  let best = Infinity;
  for (let i = 0; i < ring.length; i += 1) {
    const d = pointSegDist(p, ring[i], ring[(i + 1) % ring.length]);
    if (d < best) best = d;
  }
  return best;
}

function samplePolylineXAtY(pts: readonly Vec2[], targetY: number): number | null {
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1];
    const b = pts[i];
    if ((a[1] <= targetY && b[1] >= targetY) || (b[1] <= targetY && a[1] >= targetY)) {
      const dy = b[1] - a[1];
      if (Math.abs(dy) < 1e-6) return (a[0] + b[0]) * 0.5;
      const t = (targetY - a[1]) / dy;
      return a[0] + (b[0] - a[0]) * t;
    }
  }
  return null;
}

function collectAllCityBuildings(layout: StreetLayoutScene): StreetBuildingFootprint[] {
  const synth = synthesizeFineUrbanBuildings(layout, layout.fineBuildingSeed);
  const byId = new Map<string, StreetBuildingFootprint>();
  for (const b of synth.buildings) {
    if (!byId.has(b.id)) byId.set(b.id, b);
  }
  for (const blk of layout.blocks) {
    for (const b of blk.buildings) {
      if (!byId.has(b.id)) byId.set(b.id, b);
    }
  }
  return Array.from(byId.values()).filter((b) => openRing(b.polygon).length >= 3);
}

function estimateCoveredFraction(
  ring: readonly Vec2[],
  covers: readonly (readonly Vec2[])[],
  gridN = 10,
): number {
  const bb = bboxOf(ring);
  let inside = 0;
  let covered = 0;
  for (let iy = 0; iy < gridN; iy += 1) {
    for (let ix = 0; ix < gridN; ix += 1) {
      const pt: Vec2 = [
        bb.minX + ((ix + 0.5) / gridN) * (bb.maxX - bb.minX),
        bb.minY + ((iy + 0.5) / gridN) * (bb.maxY - bb.minY),
      ];
      if (!pointInPolygon(pt, ring)) continue;
      inside += 1;
      if (covers.some((c) => pointInPolygon(pt, c))) {
        covered += 1;
      }
    }
  }
  return inside > 0 ? covered / inside : 0;
}

function rgbToHslSaturation(r255: number, g255: number, b255: number): number {
  const r = Math.max(0, Math.min(1, r255 / 255));
  const g = Math.max(0, Math.min(1, g255 / 255));
  const b = Math.max(0, Math.min(1, b255 / 255));
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  if (d <= 1e-6) return 0;
  const l = (max + min) * 0.5;
  return d / (1 - Math.abs(2 * l - 1));
}

function parseCssColorSaturation(rawColor: string): number | null {
  const trimmed = rawColor.trim().toLowerCase();
  if (!trimmed || trimmed === 'none' || trimmed === 'transparent') return null;

  const hexM = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(trimmed);
  if (hexM) {
    let raw = hexM[1];
    if (raw.length === 3) {
      raw = raw[0] + raw[0] + raw[1] + raw[1] + raw[2] + raw[2];
    }
    const r = parseInt(raw.slice(0, 2), 16);
    const g = parseInt(raw.slice(2, 4), 16);
    const b = parseInt(raw.slice(4, 6), 16);
    return rgbToHslSaturation(r, g, b);
  }

  const rgbM = /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)/.exec(trimmed);
  if (rgbM) {
    return rgbToHslSaturation(Number(rgbM[1]), Number(rgbM[2]), Number(rgbM[3]));
  }

  const hslM = /^hsla?\(\s*[\d.]+(?:deg)?\s*[,\s]\s*([\d.]+)%\s*[,\s]\s*[\d.]+%/.exec(trimmed);
  if (hslM) {
    return Math.max(0, Math.min(1, Number(hslM[1]) / 100));
  }

  return null;
}

function extractBalancedSvgGroup(svg: string, groupId: string): string | null {
  const openTagRe = new RegExp(`<g\\b[^>]*\\bid="${groupId}"[^>]*>`);
  const m = openTagRe.exec(svg);
  if (!m) return null;
  const startContent = m.index + m[0].length;
  const tagRe = /<g\b[^>]*>|<\/g>/g;
  tagRe.lastIndex = startContent;
  let depth = 1;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(svg)) !== null) {
    if (match[0] === '</g>') {
      depth -= 1;
      if (depth === 0) return svg.slice(startContent, match.index);
    } else if (!match[0].endsWith('/>')) {
      depth += 1;
    }
  }
  return null;
}

function countCartesian3x3Grids(
  points: readonly Vec2[],
  tol = 1.4,
  minStep = 6,
  maxStep = 95,
): number {
  const n = points.length;
  if (n < 9) return 0;
  const hasNear = (tx: number, ty: number): boolean => {
    for (let k = 0; k < n; k += 1) {
      if (Math.abs(points[k][0] - tx) <= tol && Math.abs(points[k][1] - ty) <= tol) {
        return true;
      }
    }
    return false;
  };
  for (let i = 0; i < n; i += 1) {
    const [x0, y0] = points[i];
    const xSteps: number[] = [];
    const ySteps: number[] = [];
    for (let j = 0; j < n; j += 1) {
      if (j === i) continue;
      const dx = points[j][0] - x0;
      const dy = points[j][1] - y0;
      if (dx >= minStep && dx <= maxStep && Math.abs(dy) <= tol) xSteps.push(dx);
      if (dy >= minStep && dy <= maxStep && Math.abs(dx) <= tol) ySteps.push(dy);
    }
    for (const dx of xSteps) {
      if (!hasNear(x0 + dx * 2, y0)) continue;
      for (const dy of ySteps) {
        if (
          hasNear(x0, y0 + dy * 2) &&
          hasNear(x0 + dx, y0 + dy) &&
          hasNear(x0 + dx * 2, y0 + dy) &&
          hasNear(x0 + dx, y0 + dy * 2) &&
          hasNear(x0 + dx * 2, y0 + dy * 2)
        ) {
          return 1;
        }
      }
    }
  }
  return 0;
}

function buildPresetCity(
  presetId: string,
  seed: string,
  boundaryAnchors?: BoundaryAnchor[],
): {
  doc: ReturnType<typeof generateSettlementStreetMap>;
  layout: StreetLayoutScene;
  buildings: StreetBuildingFootprint[];
} {
  const preset = CITY_BLUEPRINT_PRESETS.find((p) => p.id === presetId);
  if (!preset) {
    throw new Error(`Preset not found: ${presetId}`);
  }
  clearEngineCaches();
  const doc = generateSettlementStreetMap({
    seed,
    title: preset.blueprint.title,
    settlementKind: preset.blueprint.settlementKind,
    scaleKind: 'settlement',
    childBounds: { width: 1600, height: 1000 },
    cityBlueprint: preset.blueprint,
    ...(boundaryAnchors ? { boundaryAnchors } : {}),
  });
  const layout = doc.extensions[STREET_LAYOUT_EXTENSION_KEY] as unknown as StreetLayoutScene;
  const buildings = collectAllCityBuildings(layout);
  return { doc, layout, buildings };
}

function buildGenericRiverCapitalBlueprint(withMonumentalBridge: boolean): CityBlueprintSpec {
  return {
    title: '星辉大都',
    settlementKind: 'capital',
    stackMode: 'single',
    morphology: 'organic_medieval',
    wallRings: 2,
    waterFeatureMode: 'through_river',
    cityScale: 'megacity',
    prosperity: 'metropolis',
    districts: [
      '星辉宫廷区',
      '白石贵族区',
      '东市金帆商贸区',
      '西岸锻造工坊区',
      '河畔货栈码头区',
      '南隅棚户区',
    ],
    districtZones: {
      星辉宫廷区: 'royal_civic',
      白石贵族区: 'noble_wealthy',
      东市金帆商贸区: 'commercial_bustling',
      西岸锻造工坊区: 'workshop_harbor',
      河畔货栈码头区: 'workshop_harbor',
      南隅棚户区: 'slum_tenement',
    },
    tiers: [
      {
        id: 'floor-1f',
        zIndex: 0,
        label: '1F 全城平面',
        shortCode: '1F',
        role: 'outer',
        radiusRatio: 1,
      },
    ],
    landmarks: [
      { id: 'lm_gen_palace', name: '星辉王宫', category: 'palace', tierId: 'floor-1f', size: 'monumental', districtHint: 'core', ringHint: 'palace' },
      { id: 'lm_gen_acad', name: '星象学院', category: 'academy', tierId: 'floor-1f', size: 'large', districtHint: 'core', ringHint: 'inner' },
      { id: 'lm_gen_cath', name: '圣光大教堂', category: 'cathedral', tierId: 'floor-1f', size: 'large', districtHint: 'core', ringHint: 'inner' },
      { id: 'lm_gen_mkt', name: '东市商会', category: 'market', tierId: 'floor-1f', size: 'large', districtHint: 'commercial', ringHint: 'outer' },
      { id: 'lm_gen_forge', name: '锻造工坊', category: 'smith', tierId: 'floor-1f', size: 'medium', districtHint: 'workshop', ringHint: 'outer' },
      { id: 'lm_gen_dock', name: '河畔货栈码头', category: 'harbor', tierId: 'floor-1f', size: 'large', districtHint: 'waterfront', ringHint: 'outer' },
    ],
    namedStreets: withMonumentalBridge
      ? [
          {
            id: 'nst_gen_skybridge',
            name: '苍穹御桥',
            tierId: 'floor-1f',
            kind: 'arterial',
            style: 'monumental_bridge',
            widthMeters: 26,
            connectsFrom: '星辉王宫',
            connectsTo: '星象学院',
          },
        ]
      : [],
  };
}

function createRecordingCanvasContext(): {
  ctx: CanvasRenderingContext2D;
  texts: Array<{ text: string; x: number; y: number }>;
  rects: Array<{ x: number; y: number; w: number; h: number }>;
  fillRules: string[];
  drawOps: number;
  curvedOps: number;
} {
  const texts: Array<{ text: string; x: number; y: number }> = [];
  const rects: Array<{ x: number; y: number; w: number; h: number }> = [];
  const fillRules: string[] = [];
  const state = { drawOps: 0, curvedOps: 0 };

  const mock = {
    canvas: { width: 1600, height: 1000 },
    font: '12px serif',
    fillStyle: '#000',
    strokeStyle: '#000',
    lineWidth: 1,
    lineCap: 'round',
    lineJoin: 'round',
    miterLimit: 10,
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    textAlign: 'center',
    textBaseline: 'middle',
    shadowColor: 'transparent',
    shadowBlur: 0,
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    imageSmoothingEnabled: true,
    imageSmoothingQuality: 'high',
    save() {},
    restore() {},
    beginPath() {},
    closePath() {},
    moveTo() {
      state.drawOps += 1;
    },
    lineTo() {
      state.drawOps += 1;
    },
    quadraticCurveTo() {
      state.drawOps += 1;
      state.curvedOps += 1;
    },
    bezierCurveTo() {
      state.drawOps += 1;
      state.curvedOps += 1;
    },
    arc() {
      state.drawOps += 1;
      state.curvedOps += 1;
    },
    ellipse() {
      state.drawOps += 1;
      state.curvedOps += 1;
    },
    rect(x: number, y: number, w: number, h: number) {
      rects.push({ x, y, w, h });
      state.drawOps += 1;
    },
    roundRect(x: number, y: number, w: number, h: number) {
      rects.push({ x, y, w, h });
      state.drawOps += 1;
    },
    fill(ruleOrPath?: unknown) {
      if (typeof ruleOrPath === 'string') fillRules.push(ruleOrPath);
      state.drawOps += 1;
    },
    clip(ruleOrPath?: unknown) {
      if (typeof ruleOrPath === 'string') fillRules.push(ruleOrPath);
    },
    stroke() {
      state.drawOps += 1;
    },
    strokeRect() {
      state.drawOps += 1;
    },
    fillRect() {
      state.drawOps += 1;
    },
    clearRect() {},
    setLineDash() {},
    getLineDash() {
      return [];
    },
    translate() {},
    rotate() {},
    scale() {},
    transform() {},
    setTransform() {},
    resetTransform() {},
    drawImage() {},
    createPattern() {
      return null;
    },
    createLinearGradient() {
      return { addColorStop() {} };
    },
    createRadialGradient() {
      return { addColorStop() {} };
    },
    measureText(t: string) {
      return { width: t.length * 10.2 };
    },
    fillText(text: string, x: number, y: number) {
      texts.push({ text, x, y });
    },
    strokeText() {},
  } as unknown as CanvasRenderingContext2D;

  return {
    ctx: mock,
    texts,
    rects,
    fillRules,
    get drawOps() {
      return state.drawOps;
    },
    get curvedOps() {
      return state.curvedOps;
    },
  };
}

function meanOf(vals: readonly number[]): number {
  if (vals.length === 0) return 0;
  return vals.reduce((a, v) => a + v, 0) / vals.length;
}

function variance(vals: readonly number[]): number {
  if (vals.length === 0) return 0;
  const mean = meanOf(vals);
  return vals.reduce((a, v) => a + (v - mean) * (v - mean), 0) / vals.length;
}

/* -------------------------------------------------------------------------- */
/* TARGET 1: 5 CITY MICRO-DEFECTS CONTRACTS                                   */
/* -------------------------------------------------------------------------- */

describe('Phase 16 Target 1 — 5 City Micro-Defects Frozen Contracts', { timeout: TEST_TIMEOUT }, () => {
  it('①A eastern-imperial-grid-capital: 西市百工锻造坊 workshop blocks reject monotonous horizontal shutter-slats', () => {
    const { layout, buildings } = buildPresetCity(
      'eastern-imperial-grid-capital',
      'phase16-eastern-grid',
    );
    const wsBlocks = layout.blocks.filter((b) => b.zoneArchetype === 'workshop_harbor');
    const wsBuildings = buildings.filter((b) => b.zoneArchetype === 'workshop_harbor');

    expect(wsBlocks.length).toBeGreaterThanOrEqual(20);
    expect(wsBuildings.length).toBeGreaterThanOrEqual(120);

    let horizontalCount = 0;
    let verticalCount = 0;
    let compoundCount = 0;
    const heights: number[] = [];
    const aspects: number[] = [];
    let wsBldgArea = 0;

    for (const b of wsBuildings) {
      const ring = openRing(b.polygon);
      if (ring.length >= 5) compoundCount += 1;
      const bb = bboxOf(ring);
      const w = Math.max(0.1, bb.maxX - bb.minX);
      const h = Math.max(0.1, bb.maxY - bb.minY);
      heights.push(h);
      aspects.push(w / h);
      wsBldgArea += polygonArea(ring);

      const angle = b.ridgeAngle ?? (w >= h ? 0 : Math.PI * 0.5);
      if (Math.abs(Math.sin(angle)) < 0.25) horizontalCount += 1;
      else if (Math.abs(Math.cos(angle)) < 0.25) verticalCount += 1;
    }

    const minorityOrientFrac =
      Math.min(horizontalCount, verticalCount) / Math.max(1, wsBuildings.length);
    const compoundFrac = compoundCount / Math.max(1, wsBuildings.length);
    const hMean = meanOf(heights);
    const hCv = Math.sqrt(variance(heights)) / Math.max(0.01, hMean);
    const wideCount = aspects.filter((r) => r >= 1.45).length;
    const tallOrSquareCount = aspects.filter((r) => r <= 0.95).length;
    const wsBlockArea = wsBlocks.reduce((acc, blk) => acc + polygonArea(openRing(blk.polygon)), 0);
    const coverage = wsBldgArea / Math.max(1, wsBlockArea);

    // 1. Mixed orientations: forbid 100% uniform horizontal shutter-slat strips!
    expect(
      minorityOrientFrac,
      `Workshop buildings must mix E-W (${horizontalCount}) and N-S (${verticalCount}) orientations (>= 18% minority, got ${(minorityOrientFrac * 100).toFixed(1)}%)`,
    ).toBeGreaterThanOrEqual(0.18);

    // 2. Presence of compound L-shape / U-shape / courtyard workshop footprints
    expect(
      compoundFrac,
      `Workshop blocks must include L-shape/courtyard compound footprints (>= 8%, got ${compoundCount}/${wsBuildings.length})`,
    ).toBeGreaterThanOrEqual(0.08);

    // 3. Non-trivial height/depth variance and both wide halls & tall/square craft buildings
    expect(hCv, `Workshop footprint depth CV must be >= 0.14 (got ${hCv.toFixed(3)})`).toBeGreaterThanOrEqual(0.14);
    expect(wideCount).toBeGreaterThanOrEqual(20);
    expect(tallOrSquareCount).toBeGreaterThanOrEqual(20);

    // 4. Open stone work yard fraction preserved alongside rich buildings
    expect(coverage).toBeGreaterThanOrEqual(0.3);
    expect(coverage).toBeLessThanOrEqual(0.72);
  });

  it('①B eastern-imperial-grid-capital: 太极紫宸殿 south horizontal 东西长安大道 west & east halves align strictly (|yWest - yEast| <= 0.6u)', () => {
    // Case A: Real materialized child city from overworld capital (produces natural off-center E/W anchors)
    clearEngineCaches();
    const worldDoc = generateDocument('avalon-42', { cellCount: 1800 });
    const worldScene = buildRenderScene(worldDoc);
    const manifest = createAtlasManifest(worldDoc);
    const cap = worldDoc.layers.settlements.find((s) => s.kind === 'capital') ?? worldDoc.layers.settlements[0];
    const eastPreset = CITY_BLUEPRINT_PRESETS.find((p) => p.id === 'eastern-imperial-grid-capital')!;
    const materialized = materializeChildNode(manifest, worldDoc, worldScene, {
      parentNodeId: manifest.rootNodeId,
      anchorRef: { entityId: cap.id, layer: 'settlements', position: cap.position },
      title: eastPreset.blueprint.title,
      scaleKind: 'settlement',
      settlementKind: 'capital',
      cityBlueprint: eastPreset.blueprint,
    });
    const matLayout = materialized.document.extensions[
      STREET_LAYOUT_EXTENSION_KEY
    ] as unknown as StreetLayoutScene;

    // Case B: Explicit opposing east/west anchors south of 太极紫宸殿
    const explicitAnchors: BoundaryAnchor[] = [
      { id: 'ba-n', edge: 'north', edgeOffset: 0.5, position: [800, 0], angleRad: -Math.PI / 2, kind: 'road', label: '北驿大道' },
      { id: 'ba-e', edge: 'east', edgeOffset: 0.63, position: [1600, 630], angleRad: 0, kind: 'road', label: '东门大道' },
      { id: 'ba-s', edge: 'south', edgeOffset: 0.5, position: [800, 1000], angleRad: Math.PI / 2, kind: 'road', label: '南郊官道' },
      { id: 'ba-w', edge: 'west', edgeOffset: 0.65, position: [0, 650], angleRad: Math.PI, kind: 'road', label: '西门大道' },
    ];
    const explicitCase = buildPresetCity(
      'eastern-imperial-grid-capital',
      'phase16-changan-align',
      explicitAnchors,
    );

    for (const [label, layout] of [
      ['materialized-avalon-42', matLayout],
      ['explicit-ew-anchors', explicitCase.layout],
    ] as const) {
      const coreX = layout.coreCenter?.[0] ?? 800;
      const palace = (layout.landmarks ?? []).find(
        (l) => l.name.includes('太极') || l.category === 'palace',
      );
      expect(palace, `${label}: missing 太极紫宸殿 palace landmark`).toBeDefined();

      const changAn = layout.streets.find(
        (s) => s.name && /东西长安/.test(s.name) && s.points.length >= 2,
      );
      expect(changAn, `${label}: missing named 东西长安大道`).toBeDefined();

      // Anti-diagonal-dodge: 东西长安大道 itself must be strictly horizontal (maxY - minY <= 0.6u)
      // AND lie south of 太极紫宸殿 (or aligned along the south palace axis)
      const changAnYs = changAn!.points.map((p) => p[1]);
      const changAnSpanY = Math.max(...changAnYs) - Math.min(...changAnYs);
      const changAnY = meanOf(changAnYs);
      expect(
        changAnSpanY,
        `${label}: 东西长安大道 must be strictly horizontal (spanY=${changAnSpanY.toFixed(2)}u <= 0.6u)`,
      ).toBeLessThanOrEqual(0.6);
      expect(
        changAnY,
        `${label}: 东西长安大道 (y=${changAnY.toFixed(2)}) must sit south of 太极紫宸殿 (palaceY=${palace!.position[1].toFixed(2)})`,
      ).toBeGreaterThan(palace!.position[1]);

      // ALL internal non-elevated imperial_grid arterials must remain strictly orthogonal (no diagonal dodge!)
      const internalArterials = layout.streets.filter(
        (s) =>
          s.kind === 'arterial' &&
          !s.elevated &&
          s.points.length >= 2 &&
          !s.id.startsWith('st-ext-') &&
          !s.id.startsWith('st-rail-ext-'),
      );
      const nonOrthArterials: string[] = [];
      for (const s of internalArterials) {
        const xs = s.points.map((p) => p[0]);
        const ys = s.points.map((p) => p[1]);
        const spanX = Math.max(...xs) - Math.min(...xs);
        const spanY = Math.max(...ys) - Math.min(...ys);
        if (Math.min(spanX, spanY) > 0.6) {
          nonOrthArterials.push(`${s.id}(spanX=${spanX.toFixed(1)},spanY=${spanY.toFixed(1)})`);
        }
      }
      expect(
        nonOrthArterials,
        `${label}: all internal imperial_grid arterials must be strictly orthogonal: ${nonOrthArterials.join('; ')}`,
      ).toHaveLength(0);

      const horizArterials = internalArterials
        .filter((s) => {
          const xs = s.points.map((p) => p[0]);
          const ys = s.points.map((p) => p[1]);
          return Math.max(...xs) - Math.min(...xs) >= 80 && Math.max(...ys) - Math.min(...ys) <= 0.6;
        })
        .map((s) => {
          const xs = s.points.map((p) => p[0]);
          const ys = s.points.map((p) => p[1]);
          return {
            id: s.id,
            name: s.name ?? '',
            minX: Math.min(...xs),
            maxX: Math.max(...xs),
            y: meanOf(ys),
          };
        });

      // Both a west-half and east-half arterial must align cleanly on the 东西长安大道 axis
      const westHalves = horizArterials.filter((h) => h.minX < coreX - 140);
      const eastHalves = horizArterials.filter((h) => h.maxX > coreX + 140);
      expect(westHalves.length, `${label}: expected west-half horizontal arterials`).toBeGreaterThan(0);
      expect(eastHalves.length, `${label}: expected east-half horizontal arterials`).toBeGreaterThan(0);

      const closestWest = westHalves.reduce((best, cur) =>
        Math.abs(cur.y - changAnY) < Math.abs(best.y - changAnY) ? cur : best,
      );
      const closestEast = eastHalves.reduce((best, cur) =>
        Math.abs(cur.y - changAnY) < Math.abs(best.y - changAnY) ? cur : best,
      );

      expect(
        Math.abs(closestWest.y - closestEast.y),
        `${label}: 东西长安大道 west (${closestWest.id} y=${closestWest.y.toFixed(2)}) vs east (${closestEast.id} y=${closestEast.y.toFixed(2)}) offset must be <= 0.6u`,
      ).toBeLessThanOrEqual(0.6);
      expect(
        Math.abs(closestWest.y - changAnY),
        `${label}: west half must align directly with changAnY (${changAnY.toFixed(2)})`,
      ).toBeLessThanOrEqual(0.6);
      expect(
        Math.abs(closestEast.y - changAnY),
        `${label}: east half must align directly with changAnY (${changAnY.toFixed(2)})`,
      ).toBeLessThanOrEqual(0.6);

      // No half-grid vertical jog (0.6u < |dy| < 32u) between opposing west/east arterials meeting the central N-S axis
      const joggedPairs: string[] = [];
      for (const w of westHalves) {
        if (Math.abs(w.maxX - coreX) > 75 && !(w.minX < coreX && w.maxX > coreX)) continue;
        for (const e of eastHalves) {
          if (Math.abs(e.minX - coreX) > 75 && !(e.minX < coreX && e.maxX > coreX)) continue;
          const dy = Math.abs(w.y - e.y);
          if (dy > 0.6 && dy < 32) {
            joggedPairs.push(`${w.id}(y=${w.y.toFixed(2)}) vs ${e.id}(y=${e.y.toFixed(2)}) dy=${dy.toFixed(2)}u`);
          }
        }
      }
      expect(
        joggedPairs,
        `${label}: opposing E-W arterials meeting 朱雀御街 must have 0 vertical half-grid jogs: ${joggedPairs.join('; ')}`,
      ).toHaveLength(0);
    }
  });

  it('②A SW & outer-ring urban landmark labels stay 100% strictly inside outerWall.outerRing (0 silent drops, 0 farmland escapes)', () => {
    const triA = buildPresetCity('triple-ring-imperial-metropolis', 'probe-triple-ring-imperial-metropolis');
    const triB = buildPresetCity('triple-ring-imperial-metropolis', 'avalon-42');

    // Generic river-capital with SW landmarks (锻造工坊 & 河畔货栈码头) seated right near the SW outer wall
    const riverBp = buildGenericRiverCapitalBlueprint(false);
    clearEngineCaches();
    const riverDoc = generateSettlementStreetMap({
      seed: 'phase16-sw-wall-containment',
      title: riverBp.title,
      settlementKind: 'capital',
      scaleKind: 'settlement',
      childBounds: { width: 1600, height: 1000 },
      cityBlueprint: riverBp,
    });
    const riverLayout = riverDoc.extensions[STREET_LAYOUT_EXTENSION_KEY] as unknown as StreetLayoutScene;

    // Construct a tight SW-corner stress clone where SW 锻造工坊 & 河畔货栈码头 sit just inside the SW outer wall
    const riverOuter = openRing((riverLayout.walls ?? [])[0].outerRing);
    const riverBb = bboxOf(riverOuter);
    const findSwWallInterior = (targetX: number, targetY: number): Vec2 => {
      for (let step = 0; step < 30; step += 1) {
        const pt: Vec2 = [targetX + step * 8, targetY - step * 6];
        if (pointInPolygon(pt, riverOuter)) return pt;
      }
      return polygonCentroid(riverOuter);
    };
    const swForgePos = findSwWallInterior(riverBb.minX + 32, riverBb.maxY - 22);
    const swDockPos = findSwWallInterior(riverBb.minX + 115, riverBb.maxY - 18);
    const swStressLayout: StreetLayoutScene = {
      ...riverLayout,
      landmarks: (riverLayout.landmarks ?? []).map((lm) => {
        if (lm.name === '锻造工坊') {
          return {
            ...lm,
            position: swForgePos,
            footprint: [
              [swForgePos[0] - 12, swForgePos[1] - 9],
              [swForgePos[0] + 12, swForgePos[1] - 9],
              [swForgePos[0] + 12, swForgePos[1] + 9],
              [swForgePos[0] - 12, swForgePos[1] + 9],
            ],
          };
        }
        if (lm.name === '河畔货栈码头') {
          return {
            ...lm,
            position: swDockPos,
            footprint: [
              [swDockPos[0] - 14, swDockPos[1] - 10],
              [swDockPos[0] + 14, swDockPos[1] - 10],
              [swDockPos[0] + 14, swDockPos[1] + 10],
              [swDockPos[0] - 14, swDockPos[1] + 10],
            ],
          };
        }
        return lm;
      }),
    };

    const cases = [
      { label: 'triple-ring-probe', layout: triA.layout, requiredNames: ['河畔货栈码头', '百炼铁匠坊'] },
      { label: 'triple-ring-avalon42', layout: triB.layout, requiredNames: ['河畔货栈码头', '百炼铁匠坊'] },
      { label: 'generic-river-capital', layout: riverLayout, requiredNames: ['锻造工坊', '河畔货栈码头'] },
      { label: 'generic-river-capital-sw-edge', layout: swStressLayout, requiredNames: ['锻造工坊', '河畔货栈码头'] },
    ] as const;

    for (const { label, layout, requiredNames } of cases) {
      const walls = layout.walls ?? (layout.wall ? [layout.wall] : []);
      expect(walls.length).toBeGreaterThan(0);
      const outerRing = openRing(walls[0].outerRing);

      // 1. Every urban landmark anchor itself must reside strictly inside outerWall.outerRing
      const rawLandmarks = (layout.landmarks ?? []).filter((lm) => (lm.name ?? '').trim().length > 0);
      expect(rawLandmarks.length).toBeGreaterThan(0);
      for (const lm of rawLandmarks) {
        expect(
          pointInPolygon(lm.position, outerRing),
          `${label}: landmark "${lm.name}" position [${lm.position.join(',')}] escaped outside outerWall.outerRing`,
        ).toBe(true);
      }

      // 2. Test at BOTH 1.0x AND default city fit-zoom scaleComp (~1.08) with ZERO silent label drops!
      for (const scaleComp of [1, 1.08] as const) {
        const solved = solveMegacityLabels(layout, {
          sceneWidth: 1600,
          sceneHeight: 1000,
          scaleComp,
        });

        expect(
          solved.landmarks.length,
          `${label} (scaleComp=${scaleComp}): zero urban landmarks may be silently dropped (${solved.landmarks.length}/${rawLandmarks.length})`,
        ).toBe(rawLandmarks.length);

        const solvedNames = new Set(solved.landmarks.map((item) => item.displayName));
        for (const req of requiredNames) {
          expect(
            solvedNames.has(req),
            `${label} (scaleComp=${scaleComp}): required SW landmark "${req}" missing from solved.landmarks`,
          ).toBe(true);
        }

        const escapes: string[] = [];
        for (const item of solved.landmarks) {
          const [x0, y0, x1, y1] = item.box;
          const mx = (x0 + x1) * 0.5;
          const my = (y0 + y1) * 0.5;
          // 9-point box containment check (center + 4 corners + 4 edge midpoints catches concave wall cuts)
          const checkPts: Vec2[] = [
            item.anchor,
            [x0, y0],
            [mx, y0],
            [x1, y0],
            [x1, my],
            [x1, y1],
            [mx, y1],
            [x0, y1],
            [x0, my],
          ];
          const allInside = checkPts.every((pt) => pointInPolygon(pt, outerRing));
          if (!allInside) {
            escapes.push(
              `${item.displayName}@(${item.anchor[0].toFixed(1)},${item.anchor[1].toFixed(1)}) box=[${item.box.map((v) => v.toFixed(1)).join(',')}]`,
            );
          }
        }
        expect(
          escapes,
          `${label} (scaleComp=${scaleComp}): 100% of urban landmark label boxes must stay strictly inside outerWall.outerRing: ${escapes.join('; ')}`,
        ).toHaveLength(0);
      }
    }
  });

  it('②B triple-ring-imperial-metropolis: trapezoid block(s) NE of 星穹大图书馆 & large urban parcels are NEVER empty blank voids', () => {
    for (const seed of ['city-tri-2', 'avalon-42', 'phase15-triple-ring-imperial-metropolis']) {
      const { layout, buildings } = buildPresetCity('triple-ring-imperial-metropolis', seed);
      const lib = layout.landmarks?.find((l) => l.name.includes('图书馆'));
      expect(lib, `${seed}: missing 星穹大图书馆 landmark`).toBeDefined();

      const lmPolys = (layout.landmarks ?? []).flatMap((lm) => [
        openRing(lm.footprint),
        ...(lm.wings ?? []).map(openRing),
      ]);

      const blankNearLibNe: string[] = [];
      const massiveCityVoids: string[] = [];

      for (const blk of layout.blocks) {
        if (blk.kind === 'farm') continue;
        if (blk.id === 'plaza-ceremonial-forecourt' || blk.id.startsWith('plaza-bridgehead-')) {
          continue;
        }
        const ring = openRing(blk.polygon);
        const area = polygonArea(ring);
        if (area < 300) continue;

        const c = polygonCentroid(ring);
        const bCount = buildings.filter((b) =>
          pointInPolygon(polygonCentroid(openRing(b.polygon)), ring),
        ).length;
        const tCount = (layout.trees ?? []).filter((t) => pointInPolygon(t.position, ring)).length;
        const stallCount = (layout.marketStalls ?? []).filter((s) =>
          pointInPolygon(s.center, ring),
        ).length;

        if (bCount > 0 || tCount >= 2 || stallCount >= 2) continue;

        const lmCov = estimateCoveredFraction(ring, lmPolys, 10);
        if (lmCov >= 0.25) continue;

        const dx = c[0] - lib!.position[0];
        const dy = c[1] - lib!.position[1];
        if (dx >= -25 && dx <= 160 && dy >= -160 && dy <= 25) {
          blankNearLibNe.push(
            `${blk.id}(${blk.kind},area=${area.toFixed(0)},lmCov=${(lmCov * 100).toFixed(0)}%,dx=${dx.toFixed(0)},dy=${dy.toFixed(0)})`,
          );
        }
        if (area >= 600 && lmCov < 0.15) {
          massiveCityVoids.push(
            `${blk.id}(${blk.kind},area=${area.toFixed(0)},lmCov=${(lmCov * 100).toFixed(0)}%)`,
          );
        }
      }

      expect(
        blankNearLibNe,
        `${seed}: NE block(s) adjacent to 星穹大图书馆 must not be empty blank voids: ${blankNearLibNe.join('; ')}`,
      ).toHaveLength(0);
      expect(
        massiveCityVoids,
        `${seed}: large (>= 600u²) urban blocks inside walled city must not be bare blank voids: ${massiveCityVoids.join('; ')}`,
      ).toHaveLength(0);
    }
  });

  it('②C West gate & inner citadel wall area: 0 dangling short stubs (< 36u), 0 detached islands, and 0 wall-side dead-end tails', () => {
    const triCases = [
      ['triple-ring:city-tri-2', buildPresetCity('triple-ring-imperial-metropolis', 'city-tri-2').layout],
      ['triple-ring:city-tri-1', buildPresetCity('triple-ring-imperial-metropolis', 'city-tri-1').layout],
      ['triple-ring:probe', buildPresetCity('triple-ring-imperial-metropolis', 'probe-triple-ring-imperial-metropolis').layout],
    ] as const;

    const riverBp = buildGenericRiverCapitalBlueprint(true);
    const riverLayouts = ['mon-cap-2', 'mon-cap-4'].map((seed) => {
      clearEngineCaches();
      const doc = generateSettlementStreetMap({
        seed,
        title: riverBp.title,
        settlementKind: 'capital',
        scaleKind: 'settlement',
        childBounds: { width: 1600, height: 1000 },
        cityBlueprint: riverBp,
      });
      return [
        `river-capital:${seed}`,
        doc.extensions[STREET_LAYOUT_EXTENSION_KEY] as unknown as StreetLayoutScene,
      ] as const;
    });

    for (const [label, layout] of [...triCases, ...riverLayouts]) {
      const walls = layout.walls ?? (layout.wall ? [layout.wall] : []);
      const wallRings = walls.map((w) => openRing(w.outerRing)).filter((r) => r.length >= 3);
      const gates: Vec2[] = walls.flatMap((w) => [
        ...w.gates.map((g) => g.position),
        ...(w.watergateTowers ?? []),
      ]);
      const streets = layout.streets.filter((s) => !s.elevated && s.points.length >= 2);

      const isEndpointConnectedToStreet = (pt: Vec2, selfId: string, selfW: number): boolean => {
        if (pt[0] < 24 || pt[0] > 1576 || pt[1] < 24 || pt[1] > 976) return true;
        for (const o of streets) {
          if (o.id === selfId) continue;
          const tol = Math.max(selfW, o.width) * 0.5 + 2.5;
          for (let i = 1; i < o.points.length; i += 1) {
            if (pointSegDist(pt, o.points[i - 1], o.points[i]) <= tol) return true;
          }
        }
        return false;
      };

      const isWallSideDeadEndTip = (pt: Vec2): boolean => {
        if (gates.some((g) => Math.hypot(g[0] - pt[0], g[1] - pt[1]) <= 12)) return false;
        return wallRings.some((ring) => pointRingBoundaryDist(pt, ring) <= 18);
      };

      const violations: string[] = [];
      for (const s of streets) {
        if (s.id.startsWith('st-bridge-') || s.id.startsWith('st-ext-') || s.id.startsWith('st-rail-ext-')) {
          continue;
        }
        const p0 = s.points[0];
        const p1 = s.points[s.points.length - 1];
        const c0 = isEndpointConnectedToStreet(p0, s.id, s.width);
        const c1 = isEndpointConnectedToStreet(p1, s.id, s.width);
        if (c0 && c1) continue;

        const len = polylineLength(s.points);
        const isDetachedIsland = !c0 && !c1;
        const isShortStub = len < 36;
        const hitsWallDeadEnd = (!c0 && isWallSideDeadEndTip(p0)) || (!c1 && isWallSideDeadEndTip(p1));

        if (isDetachedIsland || isShortStub || hitsWallDeadEnd) {
          const reason = isDetachedIsland ? 'detached-island' : isShortStub ? 'short-stub' : 'wall-dead-end';
          violations.push(
            `${s.id}[${reason}](${s.kind},len=${len.toFixed(1)}u,c0=${c0},c1=${c1},p0=[${p0.map((v) => v.toFixed(0)).join(',')}])`,
          );
        }
      }

      expect(
        violations,
        `${label}: must have 0 dangling stubs (<36u), 0 detached islands, and 0 wall-side dead-end tips: ${violations.join('; ')}`,
      ).toHaveLength(0);
    }
  });

  it('③ river-island-canal-venice: N-S branch canals break translation-invariant mirror symmetry + side branch/dogleg + clean canal topology', () => {
    for (const seed of ['phase15-river-island-canal-venice', 'phase16-venice-a', 'phase16-venice-b']) {
      const { layout, buildings } = buildPresetCity('river-island-canal-venice', seed);
      const canals = layout.waterFeatures.filter((wf) => wf.kind === 'canal');
      const b0 = canals.find((wf) => wf.id === 'wf-branch-canal-0');
      const b1 = canals.find((wf) => wf.id === 'wf-branch-canal-1');

      expect(b0?.centerline && b0.centerline.length >= 10, `${seed}: missing wf-branch-canal-0`).toBe(true);
      expect(b1?.centerline && b1.centerline.length >= 10, `${seed}: missing wf-branch-canal-1`).toBe(true);

      const cl0 = b0!.centerline!;
      const cl1 = b1!.centerline!;

      // Sample by matched Y across y ∈ [120..880] (orientation-independent, prevents S->N mismatch)
      const sums: number[] = [];
      let sumMirrorDiff = 0;
      let maxMirrorDiff = 0;
      const ySamples = 25;
      for (let i = 0; i <= ySamples; i += 1) {
        const y = 120 + (i / ySamples) * 760;
        const x0 = samplePolylineXAtY(cl0, y);
        const x1 = samplePolylineXAtY(cl1, y);
        if (x0 === null || x1 === null) continue;
        // Translation-invariant mirror sum: for ANY mirror pair about ANY vertical line x=c, x0(y)+x1(y) === 2c (range === 0!)
        sums.push(x0 + x1);
        const diff = Math.abs((800 - x0) - (x1 - 800));
        sumMirrorDiff += diff;
        if (diff > maxMirrorDiff) maxMirrorDiff = diff;
      }
      expect(sums.length).toBeGreaterThanOrEqual(18);
      const mirrorSumRange = Math.max(...sums) - Math.min(...sums);
      const meanMirrorDiff = sumMirrorDiff / sums.length;

      expect(
        mirrorSumRange,
        `${seed}: N-S branch canals must have translation-invariant shape asymmetry (range(x0+x1) >= 32u, got ${mirrorSumRange.toFixed(2)}u)`,
      ).toBeGreaterThanOrEqual(32);
      expect(
        meanMirrorDiff,
        `${seed}: N-S branch canals must break mirror symmetry (meanMirrorDiff >= 22u, got ${meanMirrorDiff.toFixed(2)}u)`,
      ).toBeGreaterThanOrEqual(22);
      expect(
        maxMirrorDiff,
        `${seed}: N-S branch canals max mirror asymmetry must be >= 40u (got ${maxMirrorDiff.toFixed(2)}u)`,
      ).toBeGreaterThanOrEqual(40);

      // Must ALSO have EITHER >= 1 seamlessly connected side canal branch (>= 45u) OR a 3-step organic dogleg bend (>= 14°)
      const sideBranches = canals.filter(
        (wf) =>
          wf.id !== 'wf-grand-canal' &&
          wf.id !== 'wf-branch-canal-0' &&
          wf.id !== 'wf-branch-canal-1' &&
          wf.centerline &&
          polylineLength(wf.centerline) >= 45,
      );
      const maxChordDoglegDeg = (pts: readonly Vec2[], step = 3): number => {
        let best = 0;
        for (let i = step; i + step < pts.length; i += 1) {
          const a0 = Math.atan2(pts[i][1] - pts[i - step][1], pts[i][0] - pts[i - step][0]);
          const a1 = Math.atan2(pts[i + step][1] - pts[i][1], pts[i + step][0] - pts[i][0]);
          let d = Math.abs(a1 - a0);
          if (d > Math.PI) d = Math.PI * 2 - d;
          best = Math.max(best, (d * 180) / Math.PI);
        }
        return best;
      };
      const bestDogleg = Math.max(maxChordDoglegDeg(cl0, 3), maxChordDoglegDeg(cl1, 3));
      expect(
        sideBranches.length >= 1 || bestDogleg >= 14,
        `${seed}: Venetian branch canals must have >= 1 side canal branch (got ${sideBranches.length}) or a 3-step organic dogleg >= 14° (got ${bestDogleg.toFixed(1)}°)`,
      ).toBe(true);

      // Canal topology invariants: seamless side-branch junction, bridges on both branch canals, 0 unbridged crossings, 0 flooded buildings
      for (const sb of sideBranches) {
        const cl = sb.centerline!;
        const startPt = cl[0];
        const endPt = cl[cl.length - 1];
        const otherCanals = canals.filter((c) => c.id !== sb.id).map((c) => openRing(c.polygon));
        const anchored = otherCanals.some(
          (ring) =>
            pointInPolygon(startPt, ring) ||
            pointInPolygon(endPt, ring) ||
            pointRingBoundaryDist(startPt, ring) <= 6 ||
            pointRingBoundaryDist(endPt, ring) <= 6,
        );
        expect(anchored, `${seed}: side canal ${sb.id} must join another canal seamlessly with 0 dry gap`).toBe(true);
      }

      expect((b0!.bridges ?? []).length, `${seed}: wf-branch-canal-0 needs >= 1 bridge`).toBeGreaterThanOrEqual(1);
      expect((b1!.bridges ?? []).length, `${seed}: wf-branch-canal-1 needs >= 1 bridge`).toBeGreaterThanOrEqual(1);

      const allCanalBridges = canals.flatMap((c) => c.bridges ?? []);
      const canalRings = canals.map((c) => openRing(c.polygon));
      const unbridgedCrossings: string[] = [];
      for (const st of layout.streets) {
        if (st.elevated || st.points.length < 2) continue;
        for (let i = 1; i < st.points.length; i += 1) {
          const mid: Vec2 = [
            (st.points[i - 1][0] + st.points[i][0]) * 0.5,
            (st.points[i - 1][1] + st.points[i][1]) * 0.5,
          ];
          if (canalRings.some((ring) => pointInPolygon(mid, ring))) {
            const coveredByBridge = allCanalBridges.some(
              (br) =>
                Math.hypot(br.position[0] - mid[0], br.position[1] - mid[1]) <=
                Math.max(24, (br.length ?? 28) * 0.65),
            );
            if (!coveredByBridge) {
              unbridgedCrossings.push(`${st.id}@(${mid[0].toFixed(0)},${mid[1].toFixed(0)})`);
            }
          }
        }
      }
      expect(
        unbridgedCrossings,
        `${seed}: 0 unbridged ground street crossings over canals: ${unbridgedCrossings.slice(0, 5).join('; ')}`,
      ).toHaveLength(0);

      const floodedBuildings = buildings.filter((b) => {
        const c = polygonCentroid(openRing(b.polygon));
        return canalRings.some((ring) => pointInPolygon(c, ring));
      });
      expect(floodedBuildings, `${seed}: 0 buildings may sit inside any canal polygon`).toHaveLength(0);
    }
  });

  it('④ Monumental bridge semi-circular overlook balconies maintain authentic scale & clean clearance from adjacent ground street curbs', () => {
    const monBp = buildGenericRiverCapitalBlueprint(true);

    for (const seed of ['mon-cap-1', 'mon-cap-2', 'mon-cap-3', 'mon-cap-4']) {
      clearEngineCaches();
      const doc = generateSettlementStreetMap({
        seed,
        title: monBp.title,
        settlementKind: 'capital',
        scaleKind: 'settlement',
        childBounds: { width: 1600, height: 1000 },
        cityBlueprint: monBp,
      });
      const layout = doc.extensions[STREET_LAYOUT_EXTENSION_KEY] as unknown as StreetLayoutScene;
      const mpu = layout.metersPerUnit ?? 5;
      const unitScale = Math.max(0.34, Math.min(1.35, 2.0 / mpu));
      const monBridges = layout.streets.filter((s) => isElevatedMonumentalStreet(s));
      expect(monBridges.length, `${seed}: expected elevated monumental bridge`).toBeGreaterThanOrEqual(1);

      const groundStreets = layout.streets.filter(
        (s) => !isElevatedMonumentalStreet(s) && s.points.length >= 2,
      );

      let evaluatedBalconies = 0;
      const collisions: string[] = [];
      for (const seg of monBridges) {
        const smoothed = smoothRoutePolyline(seg.points, 5);
        const deckW = Math.max(6.5, seg.width);
        const geom = computeMonumentalBridgeGeometry(smoothed, deckW, unitScale);
        if (geom.totalLength < deckW * 2.2) continue;

        // Anti-shrunk-radius bypass: semi-circular overlook balcony must keep authentic architectural proportion
        expect(
          geom.overlookRadius,
          `${seed}: overlookRadius (${geom.overlookRadius.toFixed(2)}) must be >= halfWidth * 0.50 (${(geom.halfWidth * 0.5).toFixed(2)})`,
        ).toBeGreaterThanOrEqual(geom.halfWidth * 0.5);

        for (const side of [-1, 1] as const) {
          evaluatedBalconies += 1;
          const oc: Vec2 = [
            geom.midpoint[0] + geom.normal[0] * geom.halfWidth * side,
            geom.midpoint[1] + geom.normal[1] * geom.halfWidth * side,
          ];
          for (const gs of groundStreets) {
            const halfW = gs.width * 0.5;
            for (let i = 1; i < gs.points.length; i += 1) {
              const clearance = pointSegDist(oc, gs.points[i - 1], gs.points[i]) - geom.overlookRadius - halfW;
              if (clearance < 1.0) {
                collisions.push(
                  `${seg.id} side=${side} vs ${gs.id}(${gs.kind},w=${gs.width}) clearance=${clearance.toFixed(2)}u`,
                );
                break;
              }
            }
          }
        }
      }

      // Anti-zero-balcony bypass
      expect(evaluatedBalconies, `${seed}: must evaluate >= 2 overlook balconies`).toBeGreaterThanOrEqual(2);
      expect(
        collisions,
        `${seed}: monumental bridge overlook balconies must clear adjacent ground street curbs (>= 1.0u): ${collisions.join('; ')}`,
      ).toHaveLength(0);
    }
  });

  it('⑤A External direction plaques stay inside canvas, outside outerWall, 0 pairwise overlap, and clear HUD safe zones', () => {
    const { doc, layout } = buildPresetCity(
      'triple-ring-imperial-metropolis',
      'phase16-plaque-safezone',
    );
    const scene = buildRenderScene(doc);
    const width = 1600;
    const height = 1000;
    const outerRing = openRing((layout.walls ?? [])[0].outerRing);

    const anchors: BoundaryAnchor[] = [
      { id: 'ba-n-mid', edge: 'north', edgeOffset: 0.5, position: [800, 0], angleRad: -Math.PI / 2, kind: 'road', label: '北门大道 · 往北境要塞' },
      { id: 'ba-n-tr', edge: 'north', edgeOffset: 0.92, position: [1472, 0], angleRad: -Math.PI / 2, kind: 'road', label: '东北官道 · 往雪杉堡' },
      { id: 'ba-e-top', edge: 'east', edgeOffset: 0.08, position: [1600, 80], angleRad: 0, kind: 'road', label: '东门驿道 · 往东海港' },
      { id: 'ba-e-mid', edge: 'east', edgeOffset: 0.52, position: [1600, 520], angleRad: 0, kind: 'railway', label: '东线铁道 · 往银矿城' },
      { id: 'ba-s-mid', edge: 'south', edgeOffset: 0.5, position: [800, 1000], angleRad: Math.PI / 2, kind: 'road', label: '南郊官道 · 往青禾镇' },
      { id: 'ba-w-mid', edge: 'west', edgeOffset: 0.5, position: [0, 500], angleRad: Math.PI, kind: 'road', label: '西关大道 · 往暮林城' },
    ];
    scene.boundaryAnchors = anchors;
    const theme = getThemeTokens('parchment-fantasy');

    const assertPlaqueBoxes = (
      tag: string,
      items: ReadonlyArray<{ label: string; cx: number; cy: number; box: BBox }>,
    ): void => {
      expect(items.length, `${tag}: all boundary anchor plaques must render`).toBeGreaterThanOrEqual(anchors.length);
      for (let i = 0; i < items.length; i += 1) {
        const { label, cx, cy, box } = items[i];
        const [x0, y0, x1, y1] = box;

        // 1. Strictly inside canvas bounds
        expect(x0, `${tag} "${label}" x0 inside canvas`).toBeGreaterThanOrEqual(0);
        expect(y0, `${tag} "${label}" y0 inside canvas`).toBeGreaterThanOrEqual(0);
        expect(x1, `${tag} "${label}" x1 inside canvas`).toBeLessThanOrEqual(width);
        expect(y1, `${tag} "${label}" y1 inside canvas`).toBeLessThanOrEqual(height);

        // 2. Clear top toolbar band (center >= 115, box top >= 104) & top-right 分区图例 safe zone
        expect(cy, `${tag} "${label}" center must clear top toolbar band (cy >= 115, got ${cy.toFixed(1)})`).toBeGreaterThanOrEqual(115);
        expect(y0, `${tag} "${label}" top edge must clear top toolbar band (y0 >= 104, got ${y0.toFixed(1)})`).toBeGreaterThanOrEqual(104);
        expect(
          x1 > width - 170 && y0 < 170,
          `${tag} "${label}" intersects top-right 分区图例 safe zone (x1=${x1.toFixed(1)}, y0=${y0.toFixed(1)})`,
        ).toBe(false);

        // 3. Strictly OUTSIDE outerWall.outerRing (never dumped inside the city wall!)
        const probePts: Vec2[] = [[cx, cy], [x0, y0], [x1, y0], [x1, y1], [x0, y1]];
        const intrudesWall = probePts.some((pt) => pointInPolygon(pt, outerRing));
        expect(
          intrudesWall,
          `${tag} "${label}" box [${box.map((v) => v.toFixed(1)).join(',')}] must stay strictly OUTSIDE outerWall.outerRing`,
        ).toBe(false);

        // 4. Strictly 0 pairwise plaque-vs-plaque overlap
        for (let j = i + 1; j < items.length; j += 1) {
          expect(
            boxesStrictlyOverlap(box, items[j].box),
            `${tag}: plaques "${label}" and "${items[j].label}" must not overlap`,
          ).toBe(false);
        }
      }
    };

    // 1. Canvas 2D renderer check (`drawStreetLayoutBoundaryAnchors`)
    const rec = createRecordingCanvasContext();
    drawStreetLayoutBoundaryAnchors(rec.ctx, anchors, layout, width, height, theme, 1);
    const canvasItems = rec.texts.map((t, i) => {
      const r = rec.rects[i];
      const box: BBox = r ? [r.x, r.y, r.x + r.w, r.y + r.h] : [t.x - 50, t.y - 11, t.x + 50, t.y + 11];
      return { label: t.text, cx: t.x, cy: t.y, box };
    });
    assertPlaqueBoxes('Canvas', canvasItems);

    // 2. True-Vector SVG exporter check (`exportToSvg`)
    const svg = exportToSvg(scene, doc, theme, { precision: 1 });
    const anchorGroup = extractBalancedSvgGroup(svg, 'decoration-boundary-anchors') ?? '';
    const svgRects = [
      ...anchorGroup.matchAll(
        /<rect\b[^>]*x="([^"]+)"[^>]*y="([^"]+)"[^>]*width="([^"]+)"[^>]*height="([^"]+)"[^>]*\/?>/g,
      ),
    ].map((m) => {
      const x = Number(m[1]);
      const y = Number(m[2]);
      const w = Number(m[3]);
      const h = Number(m[4]);
      return [x, y, x + w, y + h] as BBox;
    });
    const anchorTexts = [
      ...svg.matchAll(
        /<text id="label-anchor-([^"]+)" x="([^"]+)" y="([^"]+)"[^>]*>([^<]+)<\/text>/g,
      ),
    ];
    const svgItems = anchorTexts.map((m, idx) => {
      const cx = Number(m[2]);
      const cy = Number(m[3]);
      const label = m[4];
      const approxHalfW = Math.max(41, label.length * 5.2 + 11);
      const box: BBox = svgRects[idx] ?? [cx - approxHalfW, cy - 11, cx + approxHalfW, cy + 11];
      return { label: `${m[1]}:${label}`, cx, cy, box };
    });
    assertPlaqueBoxes('SVG', svgItems);
  });

  it('⑤B City default fit-zoom helper (fitCitySceneToViewport) yields 0.88–0.94 across standard & high-north-wall cities and scales responsively at 1280×720', () => {
    const fitCity = (viewportMod as Record<string, unknown>).fitCitySceneToViewport as
      | FitCitySceneToViewportFn
      | undefined;

    expect(
      typeof fitCity,
      'src/renderer/viewport.ts must export fitCitySceneToViewport(sceneW, sceneH, viewportW, viewportH, options?)',
    ).toBe('function');

    const triStd = buildPresetCity('triple-ring-imperial-metropolis', 'phase16-city-fit');
    const triHighNorth = buildPresetCity('triple-ring-imperial-metropolis', 'phase16-plaque-safezone');
    const eastHighNorth = buildPresetCity('eastern-imperial-grid-capital', 'phase16-eastern-grid');

    const getWallBounds = (layout: StreetLayoutScene): BBox => {
      const bb = bboxOf(openRing((layout.walls ?? [])[0].outerRing));
      return [bb.minX, bb.minY, bb.maxX, bb.maxY];
    };

    const stdBounds = getWallBounds(triStd.layout);
    const highNorthBounds = getWallBounds(triHighNorth.layout); // minY ≈ 74.7
    const eastBounds = getWallBounds(eastHighNorth.layout); // minY ≈ 87..99

    const vpDefault = fitCity!(1600, 1000, 1440, 900);
    const vpStd = fitCity!(1600, 1000, 1440, 900, { contentBounds: stdBounds });
    const vpHighNorth = fitCity!(1600, 1000, 1440, 900, { contentBounds: highNorthBounds });
    const vpEast = fitCity!(1600, 1000, 1440, 900, { contentBounds: eastBounds });

    for (const [tag, vp, bounds] of [
      ['default-1440', vpDefault, stdBounds],
      ['std-wall-1440', vpStd, stdBounds],
      ['high-north-wall-1440', vpHighNorth, highNorthBounds],
      ['eastern-imperial-1440', vpEast, eastBounds],
    ] as const) {
      expect(
        vp.scale,
        `${tag}: default city fit scale must be in [0.88, 0.94] (got ${vp.scale.toFixed(4)})`,
      ).toBeGreaterThanOrEqual(0.88);
      expect(
        vp.scale,
        `${tag}: default city fit scale must be in [0.88, 0.94] (got ${vp.scale.toFixed(4)})`,
      ).toBeLessThanOrEqual(0.94);

      const northWallScreenY = worldToScreen([800, bounds[1]], vp)[1];
      const southWallScreenY = worldToScreen([800, bounds[3]], vp)[1];
      expect(
        northWallScreenY,
        `${tag}: north city edge screenY (${northWallScreenY.toFixed(1)}px) must clear top toolbar (>= 92px)`,
      ).toBeGreaterThanOrEqual(92);
      expect(
        southWallScreenY,
        `${tag}: south city edge screenY (${southWallScreenY.toFixed(1)}px) must stay inside viewport (<= 870px)`,
      ).toBeLessThanOrEqual(870);
    }

    // Anti-hardcoding responsive viewport check on 1280×720
    const vp720 = fitCity!(1600, 1000, 1280, 720, { contentBounds: eastBounds });
    expect(vp720.scale).toBeLessThan(vpDefault.scale);
    expect(vp720.scale).toBeGreaterThan(0.65);
    const north720 = worldToScreen([800, eastBounds[1]], vp720)[1];
    const south720 = worldToScreen([800, eastBounds[3]], vp720)[1];
    expect(north720).toBeGreaterThanOrEqual(72);
    expect(south720).toBeLessThanOrEqual(700);
  });
});

/* -------------------------------------------------------------------------- */
/* TARGET 2: AZGAAR-GRADE HAND-DRAWN RELIEF STAMPS                            */
/* -------------------------------------------------------------------------- */

describe('Phase 16 Target 2 — Azgaar-Grade Hand-Drawn Relief Stamps Contracts', { timeout: TEST_TIMEOUT }, () => {
  it('registers reliefStamps in ALL_OPTIONAL_LAYER_IDS and exports the frozen reliefStamps module API', async () => {
    expect(
      (ALL_OPTIONAL_LAYER_IDS as readonly string[]).includes('reliefStamps'),
      'ALL_OPTIONAL_LAYER_IDS must include "reliefStamps"',
    ).toBe(true);

    const mod = await loadReliefStampsModule();
    expect(typeof mod.shouldRenderReliefStamps).toBe('function');
    expect(typeof mod.buildReliefStampLayout).toBe('function');
    expect(typeof mod.drawReliefStampsCanvas).toBe('function');
    expect(typeof mod.buildReliefStampsSvg).toBe('function');
  });

  it('Tracing-Overlay & 14K Artwork Backdrop RED LINE: strictly 0 stamps by default over backdrops, manual opt-in works, procedural worlds ON', async () => {
    const { shouldRenderReliefStamps } = await loadReliefStampsModule();
    const defaultVis = createDefaultLayerVisibility();

    // RED LINE: imported 14K artwork / tracing-overlay MUST NEVER be polluted by relief stamps by default
    expect(
      shouldRenderReliefStamps(defaultVis, { hasBackdrop: true, themeId: 'tracing-overlay' }),
    ).toBe(false);
    expect(
      shouldRenderReliefStamps(defaultVis, { hasBackdrop: true, themeId: 'parchment-fantasy' }),
    ).toBe(false);
    expect(
      shouldRenderReliefStamps(defaultVis, { hasBackdrop: true, themeId: 'modern-atlas' }),
    ).toBe(false);
    expect(
      shouldRenderReliefStamps(defaultVis, { hasBackdrop: true, themeId: 'dark-tactical' }),
    ).toBe(false);

    // Manual explicit opt-in works even when a backdrop is present
    expect(
      shouldRenderReliefStamps(
        { ...defaultVis, reliefStamps: true },
        { hasBackdrop: true, themeId: 'parchment-fantasy' },
      ),
    ).toBe(true);

    // Procedural overworlds enable relief stamps by default across parchment / modern / dark themes
    expect(
      shouldRenderReliefStamps(defaultVis, { hasBackdrop: false, themeId: 'parchment-fantasy' }),
    ).toBe(true);
    expect(
      shouldRenderReliefStamps(defaultVis, { hasBackdrop: false, themeId: 'modern-atlas' }),
    ).toBe(true);
    expect(
      shouldRenderReliefStamps(defaultVis, { hasBackdrop: false, themeId: 'dark-tactical' }),
    ).toBe(true);

    // Manual explicit opt-out works on procedural worlds, and street layouts suppress overworld stamps
    expect(
      shouldRenderReliefStamps(
        { ...defaultVis, reliefStamps: false },
        { hasBackdrop: false, themeId: 'parchment-fantasy' },
      ),
    ).toBe(false);
    expect(
      shouldRenderReliefStamps(defaultVis, {
        hasBackdrop: false,
        themeId: 'parchment-fantasy',
        hasStreetLayout: true,
      }),
    ).toBe(false);
  });

  it('buildReliefStampLayout enforces multi-biome fidelity, natural scale variation, 0 water/lake/settlement collisions, 0 3×3 Cartesian grids, and WeakMap cache', async () => {
    const { buildReliefStampLayout } = await loadReliefStampsModule();

    clearEngineCaches();
    let doc = generateDocument('phase16-atlas-1', {
      cellCount: 2500,
      moisture: 0.45,
      roughness: 0.65,
    });
    const baseScene = buildRenderScene(doc);

    // Enrich inland patches so desert, wetland, and lake are all generously represented
    const landCells = baseScene.cells.filter((c) => c.isLand && !c.isLake);
    const farFromSettlements = (pt: Vec2): boolean =>
      baseScene.settlements.every((s) => Math.hypot(s.position[0] - pt[0], s.position[1] - pt[1]) > 55);
    const pickPatch = (filter: (c: (typeof landCells)[number]) => boolean, fallbackIdx: number) =>
      landCells.find((c) => filter(c) && farFromSettlements(c.center)) ?? landCells[fallbackIdx];

    const desertSeed = pickPatch((c) => c.elevation < 0.62 && c.center[0] < 700, 10);
    const wetlandSeed = pickPatch((c) => c.elevation < 0.56 && c.center[0] > 900, 20);
    const lakeSeed = pickPatch(
      (c) =>
        c.elevation < 0.55 &&
        Math.hypot(c.center[0] - desertSeed.center[0], c.center[1] - desertSeed.center[1]) > 140 &&
        Math.hypot(c.center[0] - wetlandSeed.center[0], c.center[1] - wetlandSeed.center[1]) > 140,
      30,
    );

    doc = applyMutation(doc, {
      type: 'world:batch',
      mutations: [
        { type: 'terrain:modify', mode: 'set_biome', center: desertSeed.center, radius: 68, biome: 'desert' },
        { type: 'terrain:modify', mode: 'set_biome', center: wetlandSeed.center, radius: 62, biome: 'wetland' },
        { type: 'terrain:modify', mode: 'set_biome', center: lakeSeed.center, radius: 42, biome: 'lake' },
      ],
    }).document;

    const scene = buildRenderScene(doc);
    const layout1 = buildReliefStampLayout(scene);
    const t0 = performance.now();
    const layout2 = buildReliefStampLayout(scene);
    const cacheMs = performance.now() - t0;

    // WeakMap / reference caching returns identical object fast
    expect(layout2).toBe(layout1);
    expect(cacheMs).toBeLessThan(10);

    const stamps = layout1.stamps;
    expect(stamps.length).toBeGreaterThanOrEqual(40);

    // Natural size variation (blocks uniform cookie-cutter clones)
    const scales = stamps.map((s) => s.scale);
    const scaleSpread = Math.max(...scales) - Math.min(...scales);
    expect(
      scaleSpread,
      `Relief stamps must vary organically in scale (maxScale - minScale >= 0.15, got ${scaleSpread.toFixed(3)})`,
    ).toBeGreaterThanOrEqual(0.15);

    const byKind = new Map<string, number>();
    const waterViolations: string[] = [];
    const settlementCollisions: string[] = [];
    const biomeMismatches: string[] = [];

    for (const st of stamps) {
      byKind.set(st.kind, (byKind.get(st.kind) ?? 0) + 1);
      const cid = scene.mesh.findCell(st.position[0], st.position[1]);
      expect(cid).toBeGreaterThanOrEqual(0);
      const cell = scene.cells[cid];
      if (
        !cell.isLand ||
        cell.isLake ||
        cell.biome === 'ocean' ||
        cell.biome === 'shallow_sea' ||
        cell.biome === 'lake'
      ) {
        waterViolations.push(`${st.id}(${st.kind}) in ${cell.biome} isLand=${cell.isLand} isLake=${cell.isLake}`);
      }

      // Biome-to-stamp placement fidelity across cell + immediate 1-ring Voronoi neighbors
      const localCells = [
        cell,
        ...(scene.mesh.cellNeighbors[cid] ?? [])
          .map((nb) => scene.cells[nb])
          .filter((c): c is NonNullable<typeof c> => Boolean(c)),
      ];
      let biomeOk = true;
      if (st.kind === 'alpine_peak' || st.kind === 'mountain_ridge') {
        const heights = localCells.map(c => normalizedElevationToMeters(c.elevation, scene.seaLevel));
        biomeOk = heights[0] >= 1350 && heights.slice(1).some(h => h >= 1350) &&
          heights[0] - Math.min(...heights) >= 280;
      } else if (st.kind === 'hill') {
        biomeOk = localCells.some((c) => c.isLand && !c.isLake && c.elevation >= scene.seaLevel + 0.08);
      } else if (
        st.kind === 'conifer_cluster' ||
        st.kind === 'deciduous_cluster' ||
        st.kind === 'tropical_cluster'
      ) {
        biomeOk = localCells.some(
          (c) => c.biome === 'taiga' || c.biome === 'temperate_forest' || c.biome === 'tropical_forest',
        );
      } else if (st.kind === 'dune_ripple') {
        biomeOk = localCells.some((c) => c.biome === 'desert' || c.biome === 'savanna');
      } else if (st.kind === 'wetland_reeds') {
        biomeOk = localCells.some((c) => c.biome === 'wetland');
      }
      if (!biomeOk) {
        biomeMismatches.push(`${st.id}(${st.kind}) on ${cell.biome}(elev=${cell.elevation.toFixed(2)})`);
      }

      for (const settle of scene.settlements) {
        const d = Math.hypot(st.position[0] - settle.position[0], st.position[1] - settle.position[1]);
        if (d < 14) {
          settlementCollisions.push(`${st.id}(${st.kind}) d=${d.toFixed(1)}u to ${settle.name}`);
        }
      }
    }

    // Coverage across all 4 relief categories
    const mtnCount = (byKind.get('alpine_peak') ?? 0) + (byKind.get('mountain_ridge') ?? 0);
    const hillCount = byKind.get('hill') ?? 0;
    const forestKinds = ['conifer_cluster', 'deciduous_cluster', 'tropical_cluster'].filter(
      (k) => (byKind.get(k) ?? 0) > 0,
    );
    const forestCount =
      (byKind.get('conifer_cluster') ?? 0) +
      (byKind.get('deciduous_cluster') ?? 0) +
      (byKind.get('tropical_cluster') ?? 0);
    const duneCount = byKind.get('dune_ripple') ?? 0;
    const wetlandCount = byKind.get('wetland_reeds') ?? 0;

    expect(mtnCount, 'Must emit alpine_peak / mountain_ridge stamps').toBeGreaterThanOrEqual(5);
    expect(hillCount, 'Foothill terrain must be represented').toBeGreaterThan(0);
    for (const st of stamps.filter(st => st.kind === 'hill')) {
      const c = scene.cells[scene.mesh.findCell(...st.position)];
      expect(normalizedElevationToMeters(c.elevation, scene.seaLevel)).toBeGreaterThanOrEqual(950);
    }
    expect(forestCount, 'Must emit forest cluster stamps').toBeGreaterThanOrEqual(10);
    expect(forestKinds.length, 'Must emit >= 2 distinct forest cluster kinds').toBeGreaterThanOrEqual(2);
    expect(duneCount, 'Must emit dune_ripple stamps in desert').toBeGreaterThanOrEqual(2);
    expect(wetlandCount, 'Must emit wetland_reeds stamps in wetland').toBeGreaterThanOrEqual(2);

    // Strictly 0 water/lake stamps, 0 wrong-biome stamps, 0 settlement collisions
    expect(waterViolations, `0 stamps allowed in water/lake: ${waterViolations.slice(0, 5).join('; ')}`).toHaveLength(0);
    expect(biomeMismatches, `0 stamps allowed in mismatched biomes: ${biomeMismatches.slice(0, 5).join('; ')}`).toHaveLength(0);
    expect(settlementCollisions, `0 stamps allowed colliding with settlements: ${settlementCollisions.slice(0, 5).join('; ')}`).toHaveLength(0);

    // Strictly 0 military-parade 3×3 Cartesian grid rows/columns
    const forestPoints = stamps
      .filter((s) => s.kind === 'conifer_cluster' || s.kind === 'deciduous_cluster' || s.kind === 'tropical_cluster')
      .map((s) => s.position);
    expect(countCartesian3x3Grids(forestPoints), 'Forest relief stamps must have 0 3×3 Cartesian grids').toBe(0);
    expect(countCartesian3x3Grids(stamps.map((s) => s.position)), 'All relief stamps must have 0 3×3 Cartesian grids').toBe(0);
  });

  it('hand-drawn curved copperplate SVG/Canvas craft, all-theme muted pigments, Z-order, renderSceneToContext & hasSculptedTerrain backdrop protection', async () => {
    const { buildReliefStampLayout, buildReliefStampsSvg, drawReliefStampsCanvas } =
      await loadReliefStampsModule();

    clearEngineCaches();
    const doc = generateDocument('phase16-atlas-1', {
      cellCount: 2000,
      moisture: 0.45,
      roughness: 0.65,
    });
    const scene = buildRenderScene(doc);
    const layout = buildReliefStampLayout(scene);
    expect(layout.stamps.length).toBeGreaterThanOrEqual(25);

    const maxSatByTheme: Record<'parchment-fantasy' | 'modern-atlas' | 'dark-tactical', number> = {
      'parchment-fantasy': 0.55,
      'modern-atlas': 0.6,
      'dark-tactical': 0.62,
    };

    // 1. Standalone SVG & Canvas craft parity across all 3 cartographic themes
    for (const themeId of ['parchment-fantasy', 'modern-atlas', 'dark-tactical'] as const) {
      const theme = getThemeTokens(themeId);
      const svgGroup = buildReliefStampsSvg(layout, theme, { precision: 1 });
      expect(svgGroup).toContain('<g id="layer-relief-stamps"');
      expect(svgGroup).not.toContain('evenodd');

      // Anti-cheap-triangle-sticker craft: curved Bézier paths + two-tone fill AND stroke + >= 2 primitives/stamp
      const pathDs = [...svgGroup.matchAll(/\bd="([^"]+)"/g)].map((m) => m[1]);
      expect(
        pathDs.some((d) => /[QqCc]/.test(d)),
        `${themeId}: relief stamp SVG must use organic quadratic/cubic Bézier curves (Q/C), not flat triangles`,
      ).toBe(true);

      const primitiveCount = (svgGroup.match(/<(?:path|circle|ellipse|line|polyline)\b/g) ?? []).length;
      expect(
        primitiveCount,
        `${themeId}: relief stamps must average >= 2 vector primitives per stamp (got ${primitiveCount} for ${layout.stamps.length} stamps)`,
      ).toBeGreaterThanOrEqual(layout.stamps.length * 2);

      const fills = [...svgGroup.matchAll(/\bfill="([^"]+)"/g)].map((m) => m[1]);
      const strokes = [...svgGroup.matchAll(/\bstroke="([^"]+)"/g)].map((m) => m[1]);
      expect(fills.some((c) => c !== 'none' && c !== 'transparent'), `${themeId}: relief stamps need shaded fills`).toBe(true);
      expect(strokes.some((c) => c !== 'none' && c !== 'transparent'), `${themeId}: relief stamps need ink strokes`).toBe(true);

      // All-theme muted copperplate pigment check covering #hex, rgb()/rgba(), and hsl()/hsla()
      const maxSat = maxSatByTheme[themeId];
      const loudColors: string[] = [];
      for (const c of [...fills, ...strokes]) {
        const sat = parseCssColorSaturation(c);
        if (sat !== null && sat > maxSat) {
          loudColors.push(`${c}(sat=${sat.toFixed(2)})`);
        }
      }
      expect(
        loudColors,
        `${themeId}: relief stamps must use muted copperplate pigments (sat <= ${maxSat}), found: ${loudColors.slice(0, 6).join(', ')}`,
      ).toHaveLength(0);

      // Canvas craft check: curved ops + multi-stroke density + 0 evenodd
      const rec = createRecordingCanvasContext();
      drawReliefStampsCanvas(rec.ctx, layout, theme, { viewportScale: 1 });
      expect(rec.curvedOps, `${themeId}: Canvas relief stamps must emit >= 15 curved ops`).toBeGreaterThanOrEqual(15);
      expect(rec.drawOps, `${themeId}: Canvas relief stamps must emit >= 4 draw ops per stamp`).toBeGreaterThanOrEqual(
        layout.stamps.length * 4,
      );
      expect(rec.fillRules.includes('evenodd')).toBe(false);
    }

    // 2. Full `exportToSvg` integration + Z-order + `hasSculptedTerrain` backdrop protection
    const parchment = getThemeTokens('parchment-fantasy');
    const tracing = getThemeTokens('tracing-overlay');

    const assertReliefZOrder = (tag: string, svg: string): void => {
      const idxBiomes = svg.indexOf('id="layer-biomes"');
      const idxRelief = svg.indexOf('id="layer-relief-stamps"');
      const idxSettlements = svg.indexOf('id="layer-settlements"');
      const idxLabels = svg.indexOf('id="layer-labels"');
      expect(idxBiomes, `${tag}: missing layer-biomes`).toBeGreaterThanOrEqual(0);
      expect(idxRelief, `${tag}: missing layer-relief-stamps`).toBeGreaterThan(idxBiomes);
      expect(idxRelief, `${tag}: layer-relief-stamps must render BEFORE layer-settlements`).toBeLessThan(idxSettlements);
      expect(idxRelief, `${tag}: layer-relief-stamps must render BEFORE layer-labels`).toBeLessThan(idxLabels);
    };

    const procSvg = exportToSvg(scene, doc, parchment, { precision: 1 });
    assertReliefZOrder('procedural-svg', procSvg);
    expect(procSvg).not.toContain('evenodd');

    // Backdrop doc WITH `hasSculptedTerrain: true` (specifically guards against canvasRenderer/exportSvg backdrop leak!)
    const backdropCfg: BackdropImageConfig = {
      assetId: 'asset-artwork-14k',
      hash: 'deadbeef01234567',
      mimeType: 'image/png',
      width: 14000,
      height: 8750,
      byteSize: 12_000_000,
      opacity: 1,
      brightness: 1,
    };
    const sculptedBackdropDoc = {
      ...doc,
      view: {
        ...doc.view,
        backdrop: backdropCfg,
      },
      extensions: {
        ...doc.extensions,
        [CUSTOM_GEOGRAPHY_EXTENSION_KEY]: {
          hasSculptedTerrain: true,
        },
      },
    };
    const sculptedBackdropScene = buildRenderScene(sculptedBackdropDoc);
    expect(sculptedBackdropScene.hasSculptedTerrain).toBe(true);

    // SVG: strictly 0 relief stamps on backdrop even when `hasSculptedTerrain: true`, unless explicitly opted in
    expect(exportToSvg(sculptedBackdropScene, sculptedBackdropDoc, tracing, { precision: 1 })).not.toContain(
      'id="layer-relief-stamps"',
    );
    expect(exportToSvg(sculptedBackdropScene, sculptedBackdropDoc, parchment, { precision: 1 })).not.toContain(
      'id="layer-relief-stamps"',
    );
    const optedInBackdropSvg = exportToSvg(sculptedBackdropScene, sculptedBackdropDoc, parchment, {
      precision: 1,
      layers: { reliefStamps: true } as Partial<LayerVisibility>,
    });
    assertReliefZOrder('opted-in-backdrop-svg', optedInBackdropSvg);
    expect(optedInBackdropSvg).not.toContain('evenodd');

    // 3. Full `renderSceneToContext` Canvas integration (procedural ON, sculpted-backdrop OFF by default, opt-in ON)
    const baseViewport: ViewportTransform = {
      scale: 1,
      tx: 0,
      ty: 0,
      viewportWidth: 1600,
      viewportHeight: 1000,
    };
    const defaultVis = createDefaultLayerVisibility();
    const fakeBackdropSource: CanvasBackdropSource = {
      overviewImage: { width: 1000, height: 625 } as unknown as CanvasImageSource,
      config: backdropCfg,
    };

    const recProcDefault = createRecordingCanvasContext();
    renderSceneToContext(recProcDefault.ctx, scene, parchment, {
      viewport: baseViewport,
      visibility: defaultVis,
    });
    const recProcOff = createRecordingCanvasContext();
    renderSceneToContext(recProcOff.ctx, scene, parchment, {
      viewport: baseViewport,
      visibility: { ...defaultVis, reliefStamps: false } as LayerVisibility,
    });
    expect(recProcDefault.fillRules.includes('evenodd')).toBe(false);
    expect(
      recProcDefault.drawOps - recProcOff.drawOps,
      'Procedural overworld renderSceneToContext must draw relief stamps by default',
    ).toBeGreaterThanOrEqual(layout.stamps.length * 3);

    // Sculpted 14K backdrop under BOTH tracing-overlay and parchment-fantasy must emit 0 relief stamps by default
    for (const theme of [tracing, parchment] as const) {
      const recBdDefault = createRecordingCanvasContext();
      renderSceneToContext(recBdDefault.ctx, sculptedBackdropScene, theme, {
        viewport: baseViewport,
        visibility: defaultVis,
        backdropSource: fakeBackdropSource,
      });
      const recBdOff = createRecordingCanvasContext();
      renderSceneToContext(recBdOff.ctx, sculptedBackdropScene, theme, {
        viewport: baseViewport,
        visibility: { ...defaultVis, reliefStamps: false } as LayerVisibility,
        backdropSource: fakeBackdropSource,
      });
      expect(
        recBdDefault.drawOps - recBdOff.drawOps,
        `${theme.id} sculpted backdrop renderSceneToContext must emit strictly 0 relief stamps by default`,
      ).toBe(0);
    }

    // Manual opt-in (`reliefStamps: true`) on sculpted backdrop draws relief stamps on Canvas
    const recBdOptIn = createRecordingCanvasContext();
    renderSceneToContext(recBdOptIn.ctx, sculptedBackdropScene, parchment, {
      viewport: baseViewport,
      visibility: { ...defaultVis, reliefStamps: true } as LayerVisibility,
      backdropSource: fakeBackdropSource,
    });
    const recBdBaseline = createRecordingCanvasContext();
    renderSceneToContext(recBdBaseline.ctx, sculptedBackdropScene, parchment, {
      viewport: baseViewport,
      visibility: defaultVis,
      backdropSource: fakeBackdropSource,
    });
    expect(
      recBdOptIn.drawOps - recBdBaseline.drawOps,
      'Manual opt-in reliefStamps:true over backdrop must draw relief stamps on Canvas',
    ).toBeGreaterThanOrEqual(layout.stamps.length * 3);
  });
});

/* -------------------------------------------------------------------------- */
/* TARGET 3: ENHANCED TERRAIN SCULPTING BRUSH                                 */
/* -------------------------------------------------------------------------- */

describe('Phase 16 Target 3 — Enhanced Terrain Sculpting Brush Contracts', { timeout: TEST_TIMEOUT }, () => {
  it('smooth brush mode passes validateDocument, reduces spiky inland & coastal variance, preserves mean, and keeps flat plateaus drift-free', () => {
    clearEngineCaches();
    let doc = generateDocument('phase16-brush-smooth', { cellCount: 1600 });
    const baseScene = buildRenderScene(doc);

    const landCell =
      baseScene.cells.find(
        (c) =>
          c.isLand &&
          !c.isLake &&
          c.center[0] > 350 &&
          c.center[0] < 1250 &&
          c.center[1] > 250 &&
          c.center[1] < 750 &&
          (baseScene.mesh.cellNeighbors[c.cellId] ?? []).every((nb) => baseScene.cells[nb]?.isLand),
      ) ?? baseScene.cells.find((c) => c.isLand)!;

    const coastCell =
      baseScene.cells.find(
        (c) =>
          c.isLand &&
          Math.hypot(c.center[0] - landCell.center[0], c.center[1] - landCell.center[1]) > 260 &&
          (baseScene.mesh.cellNeighbors[c.cellId] ?? []).some((nb) => !baseScene.cells[nb]?.isLand),
      ) ?? baseScene.cells.find((c) => !c.isLand)!;

    const radius = 105;
    const landPatchIds = baseScene.cells
      .filter((c) => Math.hypot(c.center[0] - landCell.center[0], c.center[1] - landCell.center[1]) <= radius)
      .map((c) => c.cellId);
    const coastPatchIds = baseScene.cells
      .filter((c) => Math.hypot(c.center[0] - coastCell.center[0], c.center[1] - coastCell.center[1]) <= radius)
      .map((c) => c.cellId);

    // Inject sharp alternating elevation spikes in both patches
    const spikeMuts: Phase16TerrainModifyMutation[] = [];
    for (let i = 0; i < landPatchIds.length; i += 1) {
      spikeMuts.push({
        type: 'terrain:modify',
        mode: 'set_elevation',
        cellIds: [landPatchIds[i]],
        elevation: i % 2 === 0 ? 0.92 : 0.48,
      });
    }
    for (let i = 0; i < coastPatchIds.length; i += 1) {
      spikeMuts.push({
        type: 'terrain:modify',
        mode: 'set_elevation',
        cellIds: [coastPatchIds[i]],
        elevation: i % 2 === 0 ? 0.78 : 0.16,
      });
    }
    doc = applyMutation(doc, {
      type: 'world:batch',
      mutations: spikeMuts as unknown as WorldMutation extends { type: 'world:batch'; mutations: infer M } ? M : never,
    }).document;

    const spikyScene = buildRenderScene(doc);
    const beforeLandElevs = landPatchIds.map((id) => spikyScene.cells[id].elevation);
    const beforeCoastElevs = coastPatchIds.map((id) => spikyScene.cells[id].elevation);
    const beforeLandVar = variance(beforeLandElevs);
    const beforeLandMean = meanOf(beforeLandElevs);
    const beforeCoastVar = variance(beforeCoastElevs);
    const beforeCoastMean = meanOf(beforeCoastElevs);

    const distantCell = baseScene.cells.find(
      (c) =>
        Math.hypot(c.center[0] - landCell.center[0], c.center[1] - landCell.center[1]) > radius * 2.2 &&
        Math.hypot(c.center[0] - coastCell.center[0], c.center[1] - coastCell.center[1]) > radius * 2.2,
    )!;
    const beforeDistantElev = spikyScene.cells[distantCell.cellId].elevation;

    // Apply smooth brush to inland spiky patch & coastal spiky patch
    const afterLand = applyMutation(doc, {
      type: 'terrain:modify',
      mode: 'smooth',
      center: landCell.center,
      radius,
      delta: 0.5,
    } as Phase16TerrainModifyMutation as unknown as WorldMutation);

    const afterBoth = applyMutation(afterLand.document, {
      type: 'terrain:modify',
      mode: 'smooth',
      center: coastCell.center,
      radius,
      delta: 0.5,
    } as Phase16TerrainModifyMutation as unknown as WorldMutation);

    expect(validateDocument(afterBoth.document).ok, 'smooth mutation must pass validateDocument').toBe(true);

    const afterLandElevs = landPatchIds.map((id) => afterBoth.scene.cells[id].elevation);
    const afterCoastElevs = coastPatchIds.map((id) => afterBoth.scene.cells[id].elevation);
    const afterLandVar = variance(afterLandElevs);
    const afterLandMean = meanOf(afterLandElevs);
    const afterCoastVar = variance(afterCoastElevs);
    const afterCoastMean = meanOf(afterCoastElevs);
    const afterDistantElev = afterBoth.scene.cells[distantCell.cellId].elevation;

    expect(
      afterLandVar,
      `Inland spiky elevation variance must drop >= 25% after smooth (before=${beforeLandVar.toFixed(5)}, after=${afterLandVar.toFixed(5)})`,
    ).toBeLessThan(beforeLandVar * 0.75);
    expect(
      afterCoastVar,
      `Coastal/ocean spiky elevation variance must strictly decrease after smooth (before=${beforeCoastVar.toFixed(5)}, after=${afterCoastVar.toFixed(5)})`,
    ).toBeLessThan(beforeCoastVar * 0.8);

    // Anti-gaming: smoothing must preserve local mean (cannot game by clamping everything downward!)
    expect(Math.abs(afterLandMean - beforeLandMean)).toBeLessThanOrEqual(0.08);
    expect(Math.abs(afterCoastMean - beforeCoastMean)).toBeLessThanOrEqual(0.08);
    expect(afterDistantElev).toBeCloseTo(beforeDistantElev, 6);

    // Smoothing an already-flat plateau causes 0 drift (maxDrift < 1e-4)
    const flatCenter: Vec2 = [800, 500];
    const flatDoc = applyMutation(generateDocument('phase16-brush-flat', { cellCount: 1200 }), {
      type: 'terrain:modify',
      mode: 'set_elevation',
      center: flatCenter,
      radius: 170,
      elevation: 0.6,
      falloff: 'flat',
    }).document;
    const flatBefore = buildRenderScene(flatDoc);
    const flatAfter = applyMutation(flatDoc, {
      type: 'terrain:modify',
      mode: 'smooth',
      center: flatCenter,
      radius: 90,
      delta: 0.5,
    } as Phase16TerrainModifyMutation as unknown as WorldMutation);
    let maxFlatDrift = 0;
    for (const c of flatBefore.cells) {
      if (Math.hypot(c.center[0] - flatCenter[0], c.center[1] - flatCenter[1]) <= 90) {
        maxFlatDrift = Math.max(maxFlatDrift, Math.abs(flatAfter.scene.cells[c.cellId].elevation - 0.6));
      }
    }
    expect(maxFlatDrift, `Smoothing a flat plateau must cause 0 drift (got ${maxFlatDrift})`).toBeLessThan(1e-4);
  });

  it('falloffSharpness ([0, 1]) passes validateDocument, handles 0/1 bounds, decays monotonically, and works on raise, lower & jagged', () => {
    clearEngineCaches();
    const baseDoc = generateDocument('phase16-brush-falloff', { cellCount: 1800 });
    const center: Vec2 = [800, 500];
    const brushRadius = 120;

    // Flatten a generous 180u disc to uniform elevation=0.52 so [0,1] clamping never masks radial falloff
    const flatDoc = applyMutation(baseDoc, {
      type: 'terrain:modify',
      mode: 'set_elevation',
      center,
      radius: 180,
      elevation: 0.52,
      falloff: 'flat',
    }).document;
    const flatScene = buildRenderScene(flatDoc);

    const softRes = applyMutation(flatDoc, {
      type: 'terrain:modify',
      mode: 'raise',
      center,
      radius: brushRadius,
      delta: 0.28,
      falloff: 'smooth',
      falloffSharpness: 0.1,
    } as Phase16TerrainModifyMutation as unknown as WorldMutation);

    const sharpRes = applyMutation(flatDoc, {
      type: 'terrain:modify',
      mode: 'raise',
      center,
      radius: brushRadius,
      delta: 0.28,
      falloff: 'smooth',
      falloffSharpness: 0.95,
    } as Phase16TerrainModifyMutation as unknown as WorldMutation);

    expect(validateDocument(softRes.document).ok, 'falloffSharpness=0.1 must pass validateDocument').toBe(true);
    expect(validateDocument(sharpRes.document).ok, 'falloffSharpness=0.95 must pass validateDocument').toBe(true);

    const ringMeanDelta = (scene: RenderScene, rMin: number, rMax: number): number => {
      const deltas: number[] = [];
      for (const c of flatScene.cells) {
        const d = Math.hypot(c.center[0] - center[0], c.center[1] - center[1]);
        if (d >= rMin && d <= rMax) {
          deltas.push(scene.cells[c.cellId].elevation - flatScene.cells[c.cellId].elevation);
        }
      }
      expect(deltas.length).toBeGreaterThan(0);
      return meanOf(deltas);
    };

    const softInner = ringMeanDelta(softRes.scene, 0, brushRadius * 0.28);
    const softMid = ringMeanDelta(softRes.scene, brushRadius * 0.4, brushRadius * 0.64);
    const softOuter = ringMeanDelta(softRes.scene, brushRadius * 0.74, brushRadius * 0.94);
    const softOutside = ringMeanDelta(softRes.scene, brushRadius * 1.12, brushRadius * 1.4);

    const sharpInner = ringMeanDelta(sharpRes.scene, 0, brushRadius * 0.28);
    const sharpMid = ringMeanDelta(sharpRes.scene, brushRadius * 0.4, brushRadius * 0.64);
    const sharpOuter = ringMeanDelta(sharpRes.scene, brushRadius * 0.74, brushRadius * 0.94);
    const sharpOutside = ringMeanDelta(sharpRes.scene, brushRadius * 1.12, brushRadius * 1.4);

    // Monotonic decay from center to edge with zero negative overshoot
    expect(softInner).toBeGreaterThan(softMid);
    expect(softMid).toBeGreaterThan(softOuter);
    expect(softOuter).toBeGreaterThan(0);
    expect(Math.abs(softOutside)).toBeLessThan(1e-5);

    expect(sharpInner).toBeGreaterThanOrEqual(sharpMid - 1e-4);
    expect(sharpMid).toBeGreaterThan(sharpOuter);
    expect(sharpOuter).toBeGreaterThanOrEqual(0);
    expect(sharpInner).toBeGreaterThan(sharpOuter);
    expect(Math.abs(sharpOutside)).toBeLessThan(1e-5);

    // Soft Gaussian tapers noticeably earlier across mid-radius than crisp sharp plateau
    const softMidRatio = softMid / Math.max(1e-5, softInner);
    const sharpMidRatio = sharpMid / Math.max(1e-5, sharpInner);
    expect(
      sharpMidRatio - softMidRatio,
      `Sharp falloff (midRatio=${sharpMidRatio.toFixed(3)}) must keep a crisper plateau than soft Gaussian (midRatio=${softMidRatio.toFixed(3)})`,
    ).toBeGreaterThanOrEqual(0.12);

    // Exact boundary values falloffSharpness = 0 and 1: finite [0, 1], 0 NaN, valid document
    for (const bound of [0, 1] as const) {
      const res = applyMutation(flatDoc, {
        type: 'terrain:modify',
        mode: 'raise',
        center,
        radius: brushRadius,
        delta: 0.25,
        falloff: 'smooth',
        falloffSharpness: bound,
      } as Phase16TerrainModifyMutation as unknown as WorldMutation);
      expect(validateDocument(res.document).ok).toBe(true);
      for (const cell of res.scene.cells) {
        expect(Number.isFinite(cell.elevation)).toBe(true);
        expect(cell.elevation).toBeGreaterThanOrEqual(0);
        expect(cell.elevation).toBeLessThanOrEqual(1);
      }
    }

    // Verify falloffSharpness also applies to `mode: 'lower'` AND `jagged > 0`
    const lowerSoft = applyMutation(flatDoc, {
      type: 'terrain:modify',
      mode: 'lower',
      center,
      radius: brushRadius,
      delta: 0.28,
      falloff: 'smooth',
      falloffSharpness: 0.1,
    } as Phase16TerrainModifyMutation as unknown as WorldMutation);
    const lowerSharp = applyMutation(flatDoc, {
      type: 'terrain:modify',
      mode: 'lower',
      center,
      radius: brushRadius,
      delta: 0.28,
      falloff: 'smooth',
      falloffSharpness: 0.95,
    } as Phase16TerrainModifyMutation as unknown as WorldMutation);
    const lowerSoftMid = Math.abs(ringMeanDelta(lowerSoft.scene, brushRadius * 0.4, brushRadius * 0.64));
    const lowerSharpMid = Math.abs(ringMeanDelta(lowerSharp.scene, brushRadius * 0.4, brushRadius * 0.64));
    expect(lowerSharpMid - lowerSoftMid).toBeGreaterThanOrEqual(0.03);

    const jaggedSoft = applyMutation(flatDoc, {
      type: 'terrain:modify',
      mode: 'raise',
      center,
      radius: brushRadius,
      delta: 0.28,
      falloff: 'smooth',
      falloffSharpness: 0.1,
      jagged: 0.6,
    } as Phase16TerrainModifyMutation as unknown as WorldMutation);
    const jaggedSharp = applyMutation(flatDoc, {
      type: 'terrain:modify',
      mode: 'raise',
      center,
      radius: brushRadius,
      delta: 0.28,
      falloff: 'smooth',
      falloffSharpness: 0.95,
      jagged: 0.6,
    } as Phase16TerrainModifyMutation as unknown as WorldMutation);
    const jaggedSoftMid = ringMeanDelta(jaggedSoft.scene, brushRadius * 0.4, brushRadius * 0.64);
    const jaggedSharpMid = ringMeanDelta(jaggedSharp.scene, brushRadius * 0.4, brushRadius * 0.64);
    expect(jaggedSharpMid - jaggedSoftMid).toBeGreaterThanOrEqual(0.03);
  });

  it('one-click terrain:recomputeHydrology updates downhill rivers & biomes (respecting recomputeBiomes flag) while 100% preserving wms.geography + custom realms + entities', () => {
    clearEngineCaches();
    let doc = generateDocument('phase16-hydro-recomp', { cellCount: 1600 });

    // Create a manual custom-geometry realm, a province, and custom user river + lake in extensions['wms.geography']
    doc = applyMutation(doc, {
      type: 'realm:create',
      realm: {
        id: 'realm_custom_keep',
        name: '云台自治领',
        type: 'republic',
        color: '#6b8e78',
        labelAnchor: [520, 420],
        source: 'manual',
      },
    }).document;

    doc = applyMutation(doc, {
      type: 'realm:addPolygon',
      realmId: 'realm_custom_keep',
      ring: [
        [480, 390],
        [560, 390],
        [560, 450],
        [480, 450],
      ],
      mode: 'replace',
      subtractOthers: false,
      updateSettlements: false,
    }).document;

    const firstRealm = doc.layers.realms[0];
    doc = applyMutation(doc, {
      type: 'province:create',
      province: {
        id: 'prov_keep_1',
        name: '青原行省',
        realmId: firstRealm?.id ?? null,
        color: '#8899aa',
        labelAnchor: [700, 460],
      },
    }).document;

    doc = applyMutation(doc, {
      type: 'geography:add_river',
      river: {
        id: 'user_river_keep',
        name: '青岚运河',
        points: [
          [620, 420],
          [680, 460],
          [740, 510],
          [800, 560],
        ],
        width: 2.6,
        source: 'manual',
      },
    }).document;

    doc = applyMutation(doc, {
      type: 'geography:add_lake',
      lake: {
        id: 'user_lake_keep',
        name: '镜月湖',
        polygon: [
          [710, 410],
          [745, 415],
          [740, 445],
          [705, 440],
          [710, 410],
        ],
        source: 'manual',
      },
    }).document;

    const extractRealmMetadata = (realms: typeof doc.layers.realms) =>
      realms.map((r) => ({
        id: r.id,
        name: r.name,
        type: r.type,
        color: r.color,
        borderColor: r.borderColor,
        capitalId: r.capitalId,
        source: r.source,
        locked: r.locked,
        extensions: r.extensions,
      }));

    const preScene = buildRenderScene(doc);
    const preGeo = JSON.stringify(doc.extensions[CUSTOM_GEOGRAPHY_EXTENSION_KEY]);
    const preSettlements = JSON.stringify(doc.layers.settlements);
    const preRealmMeta = JSON.stringify(extractRealmMetadata(doc.layers.realms));
    const preCustomRealmGeom = JSON.stringify(
      doc.layers.realms.find((r) => r.id === 'realm_custom_keep')?.geometry,
    );
    const preProvinces = JSON.stringify(doc.layers.provinces ?? []);
    const preRoutes = JSON.stringify(doc.layers.routes);

    // Pick a land patch to raise into a high alpine mountain range, and a second land patch to carve into an ocean channel
    const mtnCenterCell =
      preScene.cells.find(
        (c) =>
          c.isLand &&
          !c.isLake &&
          c.center[0] > 420 &&
          c.center[0] < 1180 &&
          c.center[1] > 260 &&
          c.center[1] < 740,
      ) ?? preScene.cells.find((c) => c.isLand)!;
    const channelCenterCell =
      preScene.cells.find(
        (c) =>
          c.isLand &&
          Math.hypot(c.center[0] - mtnCenterCell.center[0], c.center[1] - mtnCenterCell.center[1]) > 220,
      ) ?? preScene.cells.find((c) => c.isLand)!;

    // Sculpt mountain range + ocean channel with stale biome overrides (`skipHydrology: true`)
    const sculptedDoc = applyMutation(doc, {
      type: 'world:batch',
      mutations: [
        {
          type: 'terrain:modify',
          mode: 'set_elevation',
          center: mtnCenterCell.center,
          radius: 85,
          elevation: 0.91,
          falloff: 'flat',
          skipHydrology: true,
        },
        {
          type: 'terrain:modify',
          mode: 'set_biome',
          center: mtnCenterCell.center,
          radius: 70,
          biome: 'grassland',
          skipHydrology: true,
        },
        {
          type: 'terrain:modify',
          mode: 'set_elevation',
          center: channelCenterCell.center,
          radius: 85,
          elevation: 0.14,
          falloff: 'flat',
          skipHydrology: true,
        },
        {
          type: 'terrain:modify',
          mode: 'set_biome',
          center: channelCenterCell.center,
          radius: 70,
          biome: 'temperate_forest',
          skipHydrology: true,
        },
      ],
    }).document;

    // A. `recomputeBiomes: false` preserves user-painted biomes while still rebuilding downhill hydrology
    const keepBiomesRes = applyMutation(sculptedDoc, {
      type: 'terrain:recomputeHydrology',
      recomputeBiomes: false,
    } as Phase16RecomputeHydrologyMutation as unknown as WorldMutation);
    expect(validateDocument(keepBiomesRes.document).ok).toBe(true);
    expect(keepBiomesRes.scene.cells[mtnCenterCell.cellId].biome).toBe('grassland');
    expect(keepBiomesRes.scene.cells[channelCenterCell.cellId].biome).toBe('temperate_forest');

    // B. `recomputeBiomes: true` updates biomes to match sculpted elevations + rebuilds downhill rivers
    const recomp = applyMutation(sculptedDoc, {
      type: 'terrain:recomputeHydrology',
      recomputeBiomes: true,
      reason: 'Phase 16 test hydrology rebuild',
    } as Phase16RecomputeHydrologyMutation as unknown as WorldMutation);

    expect(validateDocument(recomp.document).ok).toBe(true);

    // 1. Sculpted elevations preserved intact AND biomes updated to match elevation
    const mtnCoreCell = recomp.scene.cells[mtnCenterCell.cellId];
    const channelCoreCell = recomp.scene.cells[channelCenterCell.cellId];
    expect(Math.abs(mtnCoreCell.elevation - 0.91)).toBeLessThanOrEqual(0.02);
    expect(Math.abs(channelCoreCell.elevation - 0.14)).toBeLessThanOrEqual(0.02);
    expect(
      mtnCoreCell.biome === 'mountain' || mtnCoreCell.biome === 'snow',
      `Raised alpine peak (elev=${mtnCoreCell.elevation.toFixed(2)}) must reclassify to mountain/snow, got "${mtnCoreCell.biome}"`,
    ).toBe(true);
    expect(
      channelCoreCell.biome === 'ocean' || channelCoreCell.biome === 'shallow_sea',
      `Carved ocean channel (elev=${channelCoreCell.elevation.toFixed(2)}) must reclassify to ocean/shallow_sea, got "${channelCoreCell.biome}"`,
    ).toBe(true);

    // 2. Natural rivers flow cleanly downhill (0 significant uphill steps, source > mouth)
    const naturalRivers = recomp.scene.rivers.filter((r) => !r.id.startsWith('user_') && !r.id.startsWith('custom_'));
    expect(naturalRivers.length).toBeGreaterThanOrEqual(1);
    for (const rv of naturalRivers) {
      expect(rv.points.length).toBeGreaterThanOrEqual(2);
      const startCid = recomp.scene.mesh.findCell(rv.points[0][0], rv.points[0][1]);
      const endCid = recomp.scene.mesh.findCell(
        rv.points[rv.points.length - 1][0],
        rv.points[rv.points.length - 1][1],
      );
      expect(recomp.scene.cells[startCid].elevation).toBeGreaterThan(
        recomp.scene.cells[endCid].elevation,
      );

      let prevCid = -1;
      let prevE = Infinity;
      let uphillSteps = 0;
      for (const pt of rv.points) {
        const cid = recomp.scene.mesh.findCell(pt[0], pt[1]);
        if (cid < 0 || cid === prevCid) continue;
        const e = recomp.scene.cells[cid].elevation;
        if (prevCid >= 0 && e > prevE + 0.035) {
          uphillSteps += 1;
        }
        prevCid = cid;
        prevE = Math.min(prevE, e);
      }
      expect(uphillSteps, `Natural river ${rv.id} must have 0 uphill steps`).toBe(0);
    }

    // 3. 100% preservation of user custom wms.geography (both doc & rendered scene!), custom realm geometry,
    //    all realm metadata, settlements, provinces, and routes
    const postGeo = recomp.document.extensions[CUSTOM_GEOGRAPHY_EXTENSION_KEY] as
      | CustomGeographyExtension
      | undefined;
    expect(JSON.stringify(postGeo)).toBe(preGeo);
    expect(recomp.scene.rivers.some((r) => r.id === 'user_river_keep')).toBe(true);
    expect(recomp.scene.lakes.some((l) => l.id === 'user_lake_keep')).toBe(true);
    expect(JSON.stringify(recomp.document.layers.settlements)).toBe(preSettlements);
    expect(JSON.stringify(extractRealmMetadata(recomp.document.layers.realms))).toBe(preRealmMeta);
    expect(
      JSON.stringify(recomp.document.layers.realms.find((r) => r.id === 'realm_custom_keep')?.geometry),
    ).toBe(preCustomRealmGeom);
    expect(JSON.stringify(recomp.document.layers.provinces ?? [])).toBe(preProvinces);
    expect(JSON.stringify(recomp.document.layers.routes)).toBe(preRoutes);
  });

  it('atomic 1-step Ctrl+Z Undo (createUndoManager) restores exact state for multi-step smooth/raise drag AND terrain:recomputeHydrology', () => {
    clearEngineCaches();
    const initialDoc = generateDocument('phase16-undo-atomic', { cellCount: 1400 });
    const initialScene = buildRenderScene(initialDoc);
    const undoMgr = createUndoManager(initialDoc, 50);

    const anchorCell =
      initialScene.cells.find(
        (c) => c.isLand && !c.isLake && c.center[0] > 450 && c.center[0] < 1150 && c.center[1] > 280 && c.center[1] < 720,
      ) ?? initialScene.cells.find((c) => c.isLand)!;

    // Record exact pre-stroke terrain & rivers
    const preElevs = initialScene.cells.map((c) => c.elevation);
    const preBiomes = initialScene.cells.map((c) => c.biome);
    const preRiversSig = JSON.stringify(initialScene.rivers.map((r) => ({ id: r.id, pts: r.points.length })));

    // Part A: Multi-step smooth + raise drag committed as 1 atomic batch undo entry
    const dragBatch: Phase16TerrainModifyMutation[] = [
      {
        type: 'terrain:modify',
        mode: 'raise',
        center: anchorCell.center,
        radius: 90,
        delta: 0.25,
        falloffSharpness: 0.25,
      },
      {
        type: 'terrain:modify',
        mode: 'raise',
        center: [anchorCell.center[0] + 35, anchorCell.center[1] + 20],
        radius: 85,
        delta: 0.22,
        falloffSharpness: 0.7,
      },
      {
        type: 'terrain:modify',
        mode: 'smooth',
        center: [anchorCell.center[0] + 18, anchorCell.center[1] + 10],
        radius: 95,
        delta: 0.5,
      },
    ];
    const afterDrag = applyMutation(initialDoc, {
      type: 'world:batch',
      mutations: dragBatch as unknown as WorldMutation extends { type: 'world:batch'; mutations: infer M } ? M : never,
    });
    expect(validateDocument(afterDrag.document).ok, 'multi-step drag batch must pass validateDocument').toBe(true);
    undoMgr.push(afterDrag.document);

    const changedCount = afterDrag.scene.cells.filter(
      (c, idx) => Math.abs(c.elevation - preElevs[idx]) > 1e-4,
    ).length;
    expect(changedCount).toBeGreaterThan(10);

    // 1 single Undo step restores exact pre-stroke elevation, biomes & rivers
    const undoneDrag = undoMgr.undo();
    expect(undoneDrag).not.toBeNull();
    const restoredDragScene = buildRenderScene(undoneDrag!);
    expect(restoredDragScene.cells.map((c) => c.elevation)).toEqual(preElevs);
    expect(restoredDragScene.cells.map((c) => c.biome)).toEqual(preBiomes);
    expect(JSON.stringify(restoredDragScene.rivers.map((r) => ({ id: r.id, pts: r.points.length })))).toBe(
      preRiversSig,
    );

    // Part B: terrain:recomputeHydrology 1-step atomic Undo
    const sculptedDoc = applyMutation(initialDoc, {
      type: 'world:batch',
      mutations: [
        {
          type: 'terrain:modify',
          mode: 'set_elevation',
          center: anchorCell.center,
          radius: 80,
          elevation: 0.92,
          falloff: 'flat',
          skipHydrology: true,
        },
        {
          type: 'terrain:modify',
          mode: 'set_biome',
          center: anchorCell.center,
          radius: 70,
          biome: 'grassland',
          skipHydrology: true,
        },
      ],
    }).document;
    const preRecompScene = buildRenderScene(sculptedDoc);
    const preRecompElevs = preRecompScene.cells.map((c) => c.elevation);
    const preRecompBiomes = preRecompScene.cells.map((c) => c.biome);
    const preRecompRivers = JSON.stringify(preRecompScene.rivers.map((r) => r.points));

    undoMgr.reset(sculptedDoc);
    const afterRecomp = applyMutation(sculptedDoc, {
      type: 'terrain:recomputeHydrology',
      recomputeBiomes: true,
    } as Phase16RecomputeHydrologyMutation as unknown as WorldMutation);
    expect(validateDocument(afterRecomp.document).ok).toBe(true);
    expect(
      afterRecomp.scene.cells[anchorCell.cellId].biome === 'mountain' ||
        afterRecomp.scene.cells[anchorCell.cellId].biome === 'snow',
    ).toBe(true);

    undoMgr.push(afterRecomp.document);
    const undoneRecomp = undoMgr.undo();
    expect(undoneRecomp).not.toBeNull();
    const restoredRecompScene = buildRenderScene(undoneRecomp!);
    expect(restoredRecompScene.cells.map((c) => c.elevation)).toEqual(preRecompElevs);
    expect(restoredRecompScene.cells.map((c) => c.biome)).toEqual(preRecompBiomes);
    expect(JSON.stringify(restoredRecompScene.rivers.map((r) => r.points))).toBe(preRecompRivers);
  });
});
