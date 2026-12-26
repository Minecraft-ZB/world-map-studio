/**
 * World Map Studio — Living World Unified Mutation Engine (`applyMutation`)
 *
 * Pure immutable state evolution supporting every `WorldMutation` defined in
 * `src/schema/types.ts`:
 * - terrain:modify (raise / lower / set_elevation / set_biome + coast/lake/river rebuild)
 * - settlement:create / update / remove
 * - route:create (with terrain-aware autoPath) / update / remove
 * - realm:create / update / merge / remove
 * - territory:transfer (cellIds / circle brush / polygon / fromRealmId + border restitch)
 * - region:upsert / remove
 * - annotation:upsert / remove
 * - meta:update
 * - world:batch (atomic multi-mutation execution with single final RenderScene rebuild)
 *
 * Never mutates the caller's input `MapDocumentV1`. Preserves all `extensions` losslessly.
 */

import type {
  ApplyMutationOptions,
  MutationResult,
  RenderScene,
} from '../schema/engine-contract';
import {
  CUSTOM_GEOGRAPHY_EXTENSION_KEY,
  EXTENSION_NAMESPACE_REGEX,
  type AnnotationEntity,
  type CellOverride,
  type CustomGeographyExtension,
  type CustomLakeEntity,
  type CustomRiverEntity,
  type ExtensionMap,
  type LayerId,
  type MapDocumentV1,
  type ProvinceEntity,
  type RealmEntity,
  type RegionEntity,
  type RouteEntity,
  type SettlementEntity,
  type SettlementKind,
  type SingleWorldMutation,
  type TerrainModifyMode,
  type Vec2,
  type WorldEventLogEntry,
  type WorldMutation,
} from '../schema/types';
import {
  CUSTOM_GEOMETRY_EXTENSION_KEY,
  FREE_CANVAS_EXTENSION_KEY,
  buildRenderScene,
  findMultiPolygonInteriorAnchor,
  getOrBuildHydrologyStage,
  getOrBuildMesh,
  getPathfindingTerrainForDocument,
  hasCustomRealmGeometry,
  hasFreeCanvasRealm,
  invalidateRenderSceneCache,
  polygonsToRealmGeometry,
  realmGeometryToPolygons,
  syncMaterializedRealmsToDocument,
} from './generator';
import {
  chaikinSmoothClosed,
  clamp,
  clamp01,
  closeRing,
  computeScaleFromTotalWidth,
  computeScaleFromTwoPoints,
  dist,
  pointInPolygon,
  pointInPolygonWithHoles,
  polygonArea,
  scaleUnitToMeters,
  signedPolygonArea,
  stripClosingDuplicate,
} from './geometry';
import { createSimplex2D, fbm2D, type SimplexNoise2D } from './noise';
import {
  LandRoutePlanarGuard,
  buildAirLaneArc,
  findTerrainPath,
  synthesizeNonCrossingLandPath,
} from './pathfinding';
import {
  mergeRealmPolygons,
  normalizeMultiPolygonWinding,
  normalizePolygonWinding,
  subtractRealmOverlap,
} from './polygonBoolean';
import { createPrng } from './prng';
import { darkenHexColor, deepClone } from './utils';

const jaggedNoiseCache = new Map<string, SimplexNoise2D>();
const GAUSSIAN_FALLOFF_EDGE = Math.exp(-4.5);

/**
 * Computes a finite, strictly non-negative radial brush weight in [0, 1] at
 * normalized distance `t` in [0, 1]:
 * - `falloff === 'flat'`: constant `1`.
 * - `falloffSharpness === undefined`: classic cosine bell `0.5 * (1 + cos(PI * t))`.
 * - `falloffSharpness` in `[0, 1]`: blends smoothly from a soft Gaussian dome (`0`)
 *   to a crisp flat-topped plateau with clean shoulder taper (`1`).
 */
function computeBrushFalloffWeight(
  t: number,
  falloff: 'smooth' | 'flat',
  falloffSharpness?: number,
): number {
  if (falloff === 'flat') return 1;
  const u = clamp01(t);
  if (falloffSharpness === undefined || !Number.isFinite(falloffSharpness)) {
    return 0.5 * (1 + Math.cos(Math.PI * u));
  }
  const s = clamp01(falloffSharpness);
  const softGaussian = (Math.exp(-4.5 * u * u) - GAUSSIAN_FALLOFF_EDGE) / (1 - GAUSSIAN_FALLOFF_EDGE);
  const crispPlateau = Math.pow(Math.max(0, 1 - Math.pow(u, 4.5)), 1.6);
  return clamp01((1 - s) * softGaussian + s * crispPlateau);
}

function getJaggedBrushNoise(seed: string): SimplexNoise2D {
  let noise = jaggedNoiseCache.get(seed);
  if (!noise) {
    if (jaggedNoiseCache.size >= 8) {
      const oldest = jaggedNoiseCache.keys().next().value;
      if (oldest !== undefined) jaggedNoiseCache.delete(oldest);
    }
    noise = createSimplex2D(createPrng(seed).fork('jagged-brush'));
    jaggedNoiseCache.set(seed, noise);
  }
  return noise;
}

function nextUniqueId(prefix: string, existing: Iterable<string>): string {
  const used = new Set<string>(existing);
  let idx = 1;
  while (used.has(`${prefix}_${idx}`)) {
    idx++;
  }
  return `${prefix}_${idx}`;
}

function defaultImportanceForKind(kind: SettlementKind): number {
  switch (kind) {
    case 'capital':
      return 5;
    case 'city':
    case 'airport':
      return 4;
    case 'port':
    case 'fortress':
    case 'town':
      return 3;
    case 'village':
    case 'ruin':
    case 'landmark':
      return 2;
  }
}

function mergeExtensions(
  existing: ExtensionMap | undefined,
  patch: ExtensionMap | undefined,
): ExtensionMap | undefined {
  if (!existing && !patch) return undefined;
  if (!patch) return deepClone(existing);
  if (!existing) return deepClone(patch);
  return {
    ...deepClone(existing),
    ...deepClone(patch),
  };
}

function ensureDocExtensionsCloned(doc: MapDocumentV1): void {
  if (doc.extensions && typeof doc.extensions === 'object') {
    doc.extensions = { ...doc.extensions };
  }
}

function clearDanglingAnnotationRefs(
  doc: MapDocumentV1,
  layer: 'regions' | 'realms' | 'settlements' | 'routes',
  entityId: string,
  changedLayers: Set<LayerId>,
  affectedEntityIds: Set<string>,
): void {
  let touched = false;
  for (let i = 0; i < doc.layers.annotations.length; i += 1) {
    const ann = doc.layers.annotations[i];
    if (ann.targetRef && ann.targetRef.layer === layer && ann.targetRef.entityId === entityId) {
      if (!touched) {
        doc.layers.annotations = doc.layers.annotations.map((a) => ({ ...a }));
        touched = true;
      }
      doc.layers.annotations[i].targetRef = null;
      affectedEntityIds.add(ann.id);
    }
  }
  if (touched) {
    changedLayers.add('annotations');
  }
}

function collectCurrentRealmPolygons(
  ctx: SingleExecutionContext,
  realm: RealmEntity,
): Vec2[][][] {
  if (hasCustomRealmGeometry(realm) && realm.geometry) {
    return normalizeMultiPolygonWinding(realmGeometryToPolygons(realm.geometry));
  }
  const rendered = ensureScene(ctx).realms.find((r) => r.id === realm.id);
  if (rendered && rendered.polygons.length > 0) {
    return normalizeMultiPolygonWinding(rendered.polygons);
  }
  if (realm.geometry) {
    return normalizeMultiPolygonWinding(realmGeometryToPolygons(realm.geometry));
  }
  return [];
}

/**
 * Copy-on-Write shallow clone of ONLY the branches touched by `mutations`.
 * Leaves untouched `doc.extensions['wms.streetLayout*']`, `doc.zLayers`, `doc.assets`,
 * `doc.timeline.base`, and `doc.timeline.snapshots` as shared immutable references (`ENG-14`).
 */
function prepareCowDocument(
  doc: MapDocumentV1,
  mutations: readonly SingleWorldMutation[],
): MapDocumentV1 {
  const touchCells = { v: false };
  const touchRealmCells = { v: false };
  const touchRealms = { v: false };
  const touchProvinces = { v: false };
  const touchSettlements = { v: false };
  const touchRoutes = { v: false };
  const touchRegions = { v: false };
  const touchAnnotations = { v: false };
  const touchScale = { v: false };
  const touchMeta = { v: false };
  const touchGeography = { v: false };
  const touchExtensionsUsed = { v: false };

  for (let i = 0; i < mutations.length; i += 1) {
    const m = mutations[i];
    switch (m.type) {
      case 'terrain:modify':
      case 'terrain:recomputeHydrology':
        touchCells.v = true;
        touchRealms.v = true;
        break;
      case 'settlement:create':
      case 'settlement:update':
        touchSettlements.v = true;
        touchRoutes.v = true;
        touchExtensionsUsed.v = true;
        break;
      case 'settlement:remove':
        touchSettlements.v = true;
        touchRealms.v = true;
        touchProvinces.v = true;
        touchRoutes.v = true;
        touchAnnotations.v = true;
        break;
      case 'route:create':
      case 'route:update':
        touchRoutes.v = true;
        touchExtensionsUsed.v = true;
        break;
      case 'route:remove':
        touchRoutes.v = true;
        touchAnnotations.v = true;
        break;
      case 'realm:create':
      case 'realm:update':
        touchRealms.v = true;
        touchRealmCells.v = true;
        touchSettlements.v = true;
        touchExtensionsUsed.v = true;
        break;
      case 'realm:merge':
      case 'realm:remove':
        touchRealms.v = true;
        touchRealmCells.v = true;
        touchSettlements.v = true;
        touchProvinces.v = true;
        touchAnnotations.v = true;
        touchExtensionsUsed.v = true;
        break;
      case 'realm:addPolygon':
      case 'realm:clearCustomGeometry':
        touchRealms.v = true;
        touchSettlements.v = true;
        touchExtensionsUsed.v = true;
        break;
      case 'province:create':
      case 'province:update':
      case 'province:remove':
      case 'province:addPolygon':
        touchProvinces.v = true;
        touchExtensionsUsed.v = true;
        break;
      case 'province:transferRealm':
        touchProvinces.v = true;
        touchRealms.v = true;
        touchRealmCells.v = true;
        touchSettlements.v = true;
        touchExtensionsUsed.v = true;
        break;
      case 'territory:transfer':
        touchRealmCells.v = true;
        touchRealms.v = true;
        touchSettlements.v = true;
        touchExtensionsUsed.v = true;
        break;
      case 'region:upsert':
        touchRegions.v = true;
        touchExtensionsUsed.v = true;
        break;
      case 'region:remove':
        touchRegions.v = true;
        touchAnnotations.v = true;
        break;
      case 'annotation:upsert':
      case 'annotation:remove':
        touchAnnotations.v = true;
        touchExtensionsUsed.v = true;
        break;
      case 'scale:update':
        touchScale.v = true;
        break;
      case 'meta:update':
        touchMeta.v = true;
        break;
      case 'geography:add_river':
      case 'geography:add_lake':
      case 'geography:remove':
        touchGeography.v = true;
        touchExtensionsUsed.v = true;
        break;
    }
  }

  const nextDoc: MapDocumentV1 = {
    ...doc,
    meta: touchMeta.v ? { ...doc.meta, tags: [...doc.meta.tags] } : { ...doc.meta },
    coordinateSystem: touchScale.v
      ? { ...doc.coordinateSystem, scale: { ...doc.coordinateSystem.scale } }
      : doc.coordinateSystem,
    overrides:
      touchCells.v || touchRealmCells.v
        ? {
            format: doc.overrides.format,
            cells: touchCells.v ? { ...doc.overrides.cells } : doc.overrides.cells,
            realmCells: touchRealmCells.v
              ? { ...doc.overrides.realmCells }
              : doc.overrides.realmCells,
          }
        : doc.overrides,
    layers:
      touchRegions.v ||
      touchRealms.v ||
      touchProvinces.v ||
      touchSettlements.v ||
      touchRoutes.v ||
      touchAnnotations.v
        ? {
            regions: touchRegions.v ? [...doc.layers.regions] : doc.layers.regions,
            realms: touchRealms.v ? doc.layers.realms.map((r) => ({ ...r })) : doc.layers.realms,
            ...(doc.layers.provinces !== undefined
              ? {
                  provinces: touchProvinces.v
                    ? doc.layers.provinces.map((p) => ({ ...p }))
                    : doc.layers.provinces,
                }
              : {}),
            settlements: touchSettlements.v
              ? doc.layers.settlements.map((s) => ({ ...s }))
              : doc.layers.settlements,
            routes: touchRoutes.v ? [...doc.layers.routes] : doc.layers.routes,
            annotations: touchAnnotations.v
              ? [...doc.layers.annotations]
              : doc.layers.annotations,
          }
        : doc.layers,
    timeline: { ...doc.timeline },
    extensions: touchGeography.v ? { ...doc.extensions } : doc.extensions,
    extensionsUsed: touchExtensionsUsed.v ? [...doc.extensionsUsed] : doc.extensionsUsed,
  };

  return nextDoc;
}

function registerExtensionsUsed(
  doc: MapDocumentV1,
  ext: ExtensionMap | undefined,
): void {
  if (!ext) return;
  const set = new Set<string>(doc.extensionsUsed);
  let changed = false;
  for (const key of Object.keys(ext)) {
    if (EXTENSION_NAMESPACE_REGEX.test(key) && !set.has(key)) {
      set.add(key);
      changed = true;
    }
  }
  if (changed) {
    doc.extensionsUsed = Array.from(set).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }
}

function normalizeCustomPolygonRing(
  rawRing: readonly Vec2[],
  smoothPasses: number,
  width: number,
  height: number,
  isHole: boolean,
): Vec2[] | null {
  const deduped: Vec2[] = [];
  for (let i = 0; i < rawRing.length; i += 1) {
    const pt = rawRing[i];
    if (!pt || !Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) continue;
    const prev = deduped[deduped.length - 1];
    if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) > 1e-6) {
      deduped.push([pt[0], pt[1]]);
    }
  }

  const open = stripClosingDuplicate(deduped);
  if (open.length < 3) return null;

  const areaSigned = signedPolygonArea(open);
  if (Math.abs(areaSigned) <= 1e-4) return null;
  if ((!isHole && areaSigned < 0) || (isHole && areaSigned > 0)) {
    open.reverse();
  }

  const passes =
    Number.isFinite(smoothPasses) && smoothPasses > 0
      ? Math.min(6, Math.round(smoothPasses))
      : 0;

  const closed =
    passes > 0
      ? chaikinSmoothClosed(open, passes, width, height)
      : closeRing(open);

  if (closed.length < 4 || polygonArea(closed) <= 1e-4) {
    return null;
  }
  return closed;
}

function setRealmExtensionFlag(
  doc: MapDocumentV1,
  realm: RealmEntity,
  key: typeof CUSTOM_GEOMETRY_EXTENSION_KEY | typeof FREE_CANVAS_EXTENSION_KEY,
): void {
  const nextExt: ExtensionMap = {
    ...(realm.extensions ? deepClone(realm.extensions) : {}),
    [key]: { enabled: true },
  };
  realm.extensions = nextExt;
  registerExtensionsUsed(doc, nextExt);
}

function removeRealmExtensionFlag(
  realm: RealmEntity,
  key: typeof CUSTOM_GEOMETRY_EXTENSION_KEY | typeof FREE_CANVAS_EXTENSION_KEY,
): void {
  if (!realm.extensions || !(key in realm.extensions)) return;
  const copy: ExtensionMap = { ...realm.extensions };
  delete copy[key];
  if (Object.keys(copy).length === 0) {
    delete realm.extensions;
  } else {
    realm.extensions = copy;
  }
}

function areMultiPolygonsEqual(
  a: readonly Vec2[][][],
  b: readonly Vec2[][][],
): boolean {
  if (a.length !== b.length) return false;
  for (let p = 0; p < a.length; p += 1) {
    const polyA = a[p];
    const polyB = b[p];
    if (polyA.length !== polyB.length) return false;
    for (let r = 0; r < polyA.length; r += 1) {
      const ringA = polyA[r];
      const ringB = polyB[r];
      if (ringA.length !== ringB.length) return false;
      for (let i = 0; i < ringA.length; i += 1) {
        if (
          Math.abs(ringA[i][0] - ringB[i][0]) > 1e-9 ||
          Math.abs(ringA[i][1] - ringB[i][1]) > 1e-9
        ) {
          return false;
        }
      }
    }
  }
  return true;
}

function summarizeMutation(mutation: WorldMutation): string {
  switch (mutation.type) {
    case 'terrain:modify': {
      const brushMode = mutation.mode as TerrainModifyMode;
      const verb =
        brushMode === 'raise'
          ? '抬升地形'
          : brushMode === 'lower'
            ? '沉降地形'
            : brushMode === 'smooth'
              ? '平滑地形'
              : brushMode === 'set_elevation'
                ? '设定高程'
                : `绘制生物群系(${mutation.biome ?? '重置'})`;
      return mutation.reason ? `${verb}：${mutation.reason}` : verb;
    }
    case 'terrain:recomputeHydrology': {
      const base =
        mutation.recomputeBiomes === false
          ? '重算自然水系'
          : '重算自然水系与生态';
      return mutation.reason ? `${base}：${mutation.reason}` : base;
    }
    case 'settlement:create':
      return `新建聚落「${mutation.settlement.name}」`;
    case 'settlement:update':
      return `更新聚落 ${mutation.id}`;
    case 'settlement:remove':
      return `移除聚落 ${mutation.id}`;
    case 'route:create':
      return `新建路线「${mutation.route.name}」(${mutation.route.kind})`;
    case 'route:update':
      return `更新路线 ${mutation.id}`;
    case 'route:remove':
      return `移除路线 ${mutation.id}`;
    case 'realm:create':
      return `建立新势力「${mutation.realm.name}」`;
    case 'realm:update':
      return `更新势力 ${mutation.id}`;
    case 'realm:merge':
      return `合并势力 ${mutation.sourceRealmId} -> ${mutation.targetRealmId}`;
    case 'realm:remove':
      return `解散势力 ${mutation.id}`;
    case 'realm:addPolygon':
      return `绘制势力自定义疆域 ${mutation.realmId}`;
    case 'realm:clearCustomGeometry':
      return mutation.polygonIndex !== undefined
        ? `移除势力 ${mutation.realmId} 自定义多边形 #${mutation.polygonIndex + 1}`
        : `清空势力 ${mutation.realmId} 自定义疆域`;
    case 'province:create':
      return `新建行省「${mutation.province.name}」`;
    case 'province:update':
      return `更新行省 ${mutation.id}`;
    case 'province:remove':
      return `移除行省 ${mutation.id}`;
    case 'province:addPolygon':
      return `绘制行省疆域 ${mutation.provinceId}`;
    case 'province:transferRealm':
      return mutation.targetRealmId
        ? `将行省 ${mutation.id} 划转至势力 ${mutation.targetRealmId}`
        : `将行省 ${mutation.id} 划转为无主行省`;
    case 'territory:transfer':
      return mutation.targetRealmId
        ? `领土划转至势力 ${mutation.targetRealmId}`
        : '领土划转为无主之地';
    case 'region:upsert':
      return `更新地理区域「${mutation.region.name}」`;
    case 'region:remove':
      return `移除地理区域 ${mutation.id}`;
    case 'annotation:upsert':
      return `更新地图标注「${mutation.annotation.text || mutation.annotation.kind}」`;
    case 'annotation:remove':
      return `移除地图标注 ${mutation.id}`;
    case 'scale:update': {
      if (mutation.twoPointCalibration) {
        const u = mutation.twoPointCalibration.units ?? mutation.units ?? '';
        return `两点定尺校准比例尺（实距 ${mutation.twoPointCalibration.realDistance}${u ? ` ${u}` : ''}）`;
      }
      if (mutation.totalWidth !== undefined) {
        const u = mutation.units ?? '';
        return `设定地图总宽 ${mutation.totalWidth}${u ? ` ${u}` : ''}`;
      }
      if (mutation.unitsPerLogicalUnit !== undefined) {
        const u = mutation.units ?? '';
        return `更新比例尺（1 格 = ${mutation.unitsPerLogicalUnit}${u ? ` ${u}` : ''}）`;
      }
      return mutation.units ? `切换比例尺单位为 ${mutation.units}` : '更新比例尺';
    }
    case 'meta:update':
      return '更新地图元信息';
    case 'geography:add_river':
      return mutation.river.name ? `绘制河道「${mutation.river.name}」` : '绘制自定义河道';
    case 'geography:add_lake':
      return mutation.lake.name ? `绘制湖泊「${mutation.lake.name}」` : '绘制自定义湖泊';
    case 'geography:remove':
      return mutation.kind === 'river'
        ? `移除河道 ${mutation.id}`
        : `移除湖泊 ${mutation.id}`;
    case 'world:batch':
      return mutation.summary ?? `批量执行 ${mutation.mutations.length} 项世界演进`;
  }
}

interface SingleExecutionContext {
  doc: MapDocumentV1;
  changedLayers: Set<LayerId>;
  affectedEntityIds: Set<string>;
  /** Lazily built snapshot of current scene when a mutation needs live cell ownership/terrain. */
  cachedScene: RenderScene | null;
  needsRealmMaterialize: boolean;
}

function ensureScene(ctx: SingleExecutionContext): RenderScene {
  if (!ctx.cachedScene) {
    // Bypass doc WeakMap memo while mutations are still modifying `ctx.doc` in-flight
    ctx.cachedScene = buildRenderScene(ctx.doc, { skipDocMemo: true });
  }
  return ctx.cachedScene;
}

function invalidateScene(ctx: SingleExecutionContext): void {
  ctx.cachedScene = null;
  invalidateRenderSceneCache(ctx.doc);
}

function executeSingleMutation(
  ctx: SingleExecutionContext,
  mutation: SingleWorldMutation,
): void {
  const { doc, changedLayers, affectedEntityIds } = ctx;

  switch (mutation.type) {
    case 'terrain:modify': {
      const mesh = getOrBuildMesh(
        doc.coordinateSystem.width,
        doc.coordinateSystem.height,
        doc.generator.params.cellCount,
        doc.generator.seed,
      );
      const n = mesh.cellCount;

      const targetWeights = new Map<number, number>();
      const falloff = mutation.falloff ?? 'smooth';
      const jagged = clamp01(mutation.jagged ?? 0);

      if (mutation.cellIds) {
        for (const cid of mutation.cellIds) {
          if (Number.isInteger(cid) && cid >= 0 && cid < n) {
            targetWeights.set(cid, 1);
          }
        }
      }

      if (mutation.center) {
        const radius = Math.max(1, mutation.radius ?? 65);
        const [cx, cy] = mutation.center;
        const centerCell = mesh.findCell(cx, cy);
        if (centerCell >= 0) {
          targetWeights.set(centerCell, 1);
        }

        if (jagged > 0) {
          // Deterministic fractal coastline brush: perturbs boundary radius with
          // multi-octave noise to sculpt organic peninsulas, coves, and islets.
          const brushNoise = getJaggedBrushNoise(doc.generator.seed);
          const maxRadius = radius * (1 + jagged * 0.58);
          const maxRSq = maxRadius * maxRadius;
          const macroInv = 1 / Math.max(8, radius * 0.65);
          const fineInv = 1 / Math.max(5, radius * 0.28);
          const phase = ((Math.round(cx * 3) * 73856093) ^ (Math.round(cy * 3) * 19349663)) * 1e-9;

          for (let i = 0; i < n; i++) {
            const x = mesh.points[i * 2];
            const y = mesh.points[i * 2 + 1];
            const dx = x - cx;
            const dy = y - cy;
            const d2 = dx * dx + dy * dy;
            if (d2 > maxRSq) continue;

            const d = Math.sqrt(d2);
            const theta = Math.atan2(dy, dx);
            const nMacro = fbm2D(brushNoise, x * macroInv, y * macroInv, { octaves: 3 });
            const nFine = fbm2D(
              brushNoise,
              x * fineInv + 17.3,
              y * fineInv - 9.1,
              { octaves: 2 },
            );
            const angularWarp =
              Math.sin(theta * 3 + phase) * 0.25 +
              Math.cos(theta * 5 - phase * 1.7) * 0.15;
            const radialNoise = clamp(
              nMacro * 0.58 + nFine * 0.27 + angularWarp * 0.35,
              -1,
              1,
            );
            const effectiveRadius = clamp(
              radius * (1 + jagged * 0.52 * radialNoise),
              radius * 0.32,
              maxRadius,
            );

            // Allow sparse offshore skerries/islets in the outer jagged fringe
            const isIsletSpur =
              d > effectiveRadius &&
              d <= radius * (1 + jagged * 0.48) &&
              jagged >= 0.35 &&
              nFine > 0.44 &&
              nMacro > 0.1;

            if (d <= effectiveRadius || isIsletSpur) {
              const t = isIsletSpur
                ? clamp01((d - effectiveRadius) / Math.max(1, radius * 0.35))
                : clamp01(d / Math.max(1, effectiveRadius));
              const baseW =
                falloff === 'flat'
                  ? isIsletSpur
                    ? 0.65
                    : 1
                  : computeBrushFalloffWeight(t, falloff, mutation.falloffSharpness);
              const reliefMod = clamp(1 + jagged * 0.16 * nFine, 0.2, 1.15);
              const w = clamp01(baseW * (isIsletSpur ? 0.55 : reliefMod));
              const prev = targetWeights.get(i) ?? 0;
              if (w > prev) {
                targetWeights.set(i, w);
              }
            }
          }
        } else {
          const rSq = radius * radius;
          for (let i = 0; i < n; i++) {
            const dx = mesh.points[i * 2] - cx;
            const dy = mesh.points[i * 2 + 1] - cy;
            const d2 = dx * dx + dy * dy;
            if (d2 <= rSq) {
              const d = Math.sqrt(d2);
              const w = computeBrushFalloffWeight(
                clamp01(d / radius),
                falloff,
                mutation.falloffSharpness,
              );
              const prev = targetWeights.get(i) ?? 0;
              if (w > prev) {
                targetWeights.set(i, w);
              }
            }
          }
        }
      }

      if (targetWeights.size === 0) return;

      const brushMode = mutation.mode as TerrainModifyMode;
      const stepMag = Math.abs(mutation.delta ?? (brushMode === 'smooth' ? 0.5 : 0.14));

      if (brushMode === 'smooth') {
        // Mean-preserving weighted Laplacian smoothing over Voronoi 1-ring neighbors (2 Jacobi passes).
        // Already-flat plateaus have nbMean === curElev so they experience strictly 0 drift.
        const hydro = getOrBuildHydrologyStage(doc, { skipHydrology: true });
        const strength = clamp(stepMag, 0.05, 1);
        const working = new Float64Array(hydro.elevation);
        const passUpdates = new Map<number, number>();

        for (let pass = 0; pass < 2; pass += 1) {
          passUpdates.clear();
          for (const [cid, weight] of targetWeights.entries()) {
            if (weight <= 1e-4) continue;
            const nbs = mesh.cellNeighbors[cid];
            if (!nbs || nbs.length === 0) continue;
            let nbSum = 0;
            for (let j = 0; j < nbs.length; j += 1) {
              nbSum += working[nbs[j]];
            }
            const nbMean = nbSum / nbs.length;
            const cur = working[cid];
            const diff = nbMean - cur;
            if (Math.abs(diff) <= 1e-9) continue;
            const blend = clamp01(strength * Math.pow(weight, 0.75) * 0.86);
            passUpdates.set(cid, clamp01(cur + diff * blend));
          }
          for (const [cid, nextVal] of passUpdates.entries()) {
            working[cid] = nextVal;
          }
        }

        for (const [cid, weight] of targetWeights.entries()) {
          if (weight <= 1e-4) continue;
          const smoothed = working[cid];
          if (Math.abs(smoothed - hydro.elevation[cid]) <= 1e-7) continue;
          const key = String(cid);
          const current: CellOverride = doc.overrides.cells[key]
            ? { ...doc.overrides.cells[key] }
            : {};
          current.elevation = clamp01(smoothed);
          delete current.elevationDelta;
          doc.overrides.cells[key] = current;
        }
      } else {
        for (const [cid, weight] of targetWeights.entries()) {
          if (weight <= 1e-4) continue;
          const key = String(cid);
          const current: CellOverride = doc.overrides.cells[key]
            ? { ...doc.overrides.cells[key] }
            : {};

          if (brushMode === 'raise' || brushMode === 'lower') {
            const signed = (brushMode === 'raise' ? 1 : -1) * stepMag * weight;
            if (current.elevation !== undefined) {
              current.elevation = clamp01(current.elevation + signed);
            } else {
              const prevDelta = current.elevationDelta ?? 0;
              current.elevationDelta = clamp(prevDelta + signed, -1, 1);
            }
          } else if (brushMode === 'set_elevation') {
            if (mutation.elevation !== undefined) {
              current.elevation = clamp01(mutation.elevation);
              delete current.elevationDelta;
            } else {
              // Reset elevation override when elevation is omitted
              delete current.elevation;
              delete current.elevationDelta;
            }
          } else if (brushMode === 'set_biome') {
            if (mutation.biome !== undefined) {
              current.biome = mutation.biome;
            } else {
              delete current.biome;
            }
          }

          if (
            current.elevation === undefined &&
            current.elevationDelta === undefined &&
            current.biome === undefined
          ) {
            delete doc.overrides.cells[key];
          } else {
            doc.overrides.cells[key] = current;
          }
        }
      }

      changedLayers.add('terrain');
      changedLayers.add('biomes');
      changedLayers.add('water');
      changedLayers.add('realms');
      changedLayers.add('labels');
      for (const realm of doc.layers.realms) {
        if (!hasCustomRealmGeometry(realm) && realm.source === 'generated') {
          delete realm.geometry;
        }
      }
      ctx.needsRealmMaterialize = true;
      invalidateScene(ctx);
      return;
    }

    case 'terrain:recomputeHydrology': {
      // Recomputes full downhill hydrology (Priority-Flood rivers & drainage) and optionally
      // refreshes biomes from sculpted elevations while 100% preserving user wms.geography
      // rivers/lakes, custom realm geometry & metadata, settlements, provinces, and routes.
      if (mutation.recomputeBiomes !== false) {
        for (const key of Object.keys(doc.overrides.cells)) {
          const ov = doc.overrides.cells[key];
          if (!ov || ov.biome === undefined) continue;
          const nextOv: CellOverride = { ...ov };
          delete nextOv.biome;
          if (nextOv.elevation === undefined && nextOv.elevationDelta === undefined) {
            delete doc.overrides.cells[key];
          } else {
            doc.overrides.cells[key] = nextOv;
          }
        }
      }

      changedLayers.add('terrain');
      changedLayers.add('biomes');
      changedLayers.add('water');
      changedLayers.add('labels');
      invalidateScene(ctx);
      return;
    }

    case 'settlement:create': {
      const input = mutation.settlement;
      const id =
        input.id && input.id.trim().length > 0
          ? input.id.trim()
          : nextUniqueId(
              'settle',
              doc.layers.settlements.map((s) => s.id),
            );

      let resolvedRealmId: string | null = input.realmId ?? null;
      if (input.realmId === undefined) {
        const scene = ensureScene(ctx);
        const cid = scene.mesh.findCell(input.position[0], input.position[1]);
        if (cid >= 0) {
          resolvedRealmId = scene.cells[cid].realmId;
        }
        if (resolvedRealmId === null) {
          for (const r of scene.realms) {
            if (r.polygons.some((poly) => pointInPolygonWithHoles(input.position, poly))) {
              resolvedRealmId = r.id;
              break;
            }
          }
        }
      }

      const entity: SettlementEntity = {
        id,
        name: input.name,
        kind: input.kind,
        status: input.status ?? 'thriving',
        position: [input.position[0], input.position[1]],
        realmId: resolvedRealmId,
        importance: clamp(
          input.importance ?? defaultImportanceForKind(input.kind),
          1,
          5,
        ),
        source: input.source ?? 'manual',
      };
      if (input.population !== undefined) {
        entity.population = Math.max(0, Math.round(input.population));
      }
      if (input.summary !== undefined) entity.summary = input.summary;
      if (input.locked !== undefined) entity.locked = input.locked;
      if (input.extensions !== undefined) {
        entity.extensions = deepClone(input.extensions);
        registerExtensionsUsed(doc, entity.extensions);
      }

      // Upsert safely if caller supplied an existing ID
      const existingIdx = doc.layers.settlements.findIndex((s) => s.id === id);
      if (existingIdx >= 0) {
        doc.layers.settlements[existingIdx] = entity;
      } else {
        doc.layers.settlements.push(entity);
      }

      affectedEntityIds.add(id);
      changedLayers.add('settlements');
      changedLayers.add('labels');
      return;
    }

    case 'settlement:update': {
      const idx = doc.layers.settlements.findIndex((s) => s.id === mutation.id);
      if (idx < 0) return;

      const existing = doc.layers.settlements[idx];
      const patch = mutation.patch;
      const moved =
        patch.position !== undefined &&
        (patch.position[0] !== existing.position[0] ||
          patch.position[1] !== existing.position[1]);

      const mergedExt = mergeExtensions(existing.extensions, patch.extensions);
      if (mergedExt) {
        registerExtensionsUsed(doc, mergedExt);
      }

      const updated: SettlementEntity = {
        ...existing,
        ...deepClone(patch),
        id: existing.id,
        position: patch.position
          ? [patch.position[0], patch.position[1]]
          : [existing.position[0], existing.position[1]],
        importance: clamp(patch.importance ?? existing.importance, 1, 5),
        source:
          patch.source ??
          (existing.source === 'generated' ? 'edited' : existing.source),
      };
      if (patch.population !== undefined) {
        updated.population = Math.max(0, Math.round(patch.population));
      }
      if (mergedExt) {
        updated.extensions = mergedExt;
      }

      doc.layers.settlements[idx] = updated;
      affectedEntityIds.add(existing.id);
      changedLayers.add('settlements');
      changedLayers.add('labels');

      // Keep attached route endpoints snapped if the settlement moved
      if (moved) {
        let routeTouched = false;
        doc.layers.routes = doc.layers.routes.map((route) => {
          if (route.fromId !== existing.id && route.toId !== existing.id) {
            return route;
          }
          let nextWaypoints = route.waypoints.map((p): Vec2 => [p[0], p[1]]);
          if (route.fromId === existing.id && nextWaypoints.length > 0) {
            nextWaypoints[0] = [updated.position[0], updated.position[1]];
          }
          if (route.toId === existing.id && nextWaypoints.length > 0) {
            nextWaypoints[nextWaypoints.length - 1] = [
              updated.position[0],
              updated.position[1],
            ];
          }
          if (route.kind === 'air_lane' && nextWaypoints.length >= 2) {
            nextWaypoints = buildAirLaneArc(
              nextWaypoints[0],
              nextWaypoints[nextWaypoints.length - 1],
              {
                width: doc.coordinateSystem.width,
                height: doc.coordinateSystem.height,
              },
            );
          }
          routeTouched = true;
          affectedEntityIds.add(route.id);
          return { ...route, waypoints: nextWaypoints };
        });
        if (routeTouched) {
          changedLayers.add('routes');
        }
      }
      return;
    }

    case 'settlement:remove': {
      const idx = doc.layers.settlements.findIndex((s) => s.id === mutation.id);
      if (idx < 0) return;

      doc.layers.settlements.splice(idx, 1);
      affectedEntityIds.add(mutation.id);
      changedLayers.add('settlements');
      changedLayers.add('labels');

      // Clear capital reference on any realm or province pointing to removed settlement
      for (const realm of doc.layers.realms) {
        if (realm.capitalId === mutation.id) {
          realm.capitalId = null;
          affectedEntityIds.add(realm.id);
          changedLayers.add('realms');
        }
      }
      for (const prov of doc.layers.provinces ?? []) {
        if (prov.capitalId === mutation.id) {
          prov.capitalId = null;
          affectedEntityIds.add(prov.id);
          changedLayers.add('provinces');
        }
      }

      // Handle connected routes
      if (mutation.removeConnectedRoutes) {
        const before = doc.layers.routes.length;
        doc.layers.routes = doc.layers.routes.filter((r) => {
          const connected = r.fromId === mutation.id || r.toId === mutation.id;
          if (connected) affectedEntityIds.add(r.id);
          return !connected;
        });
        if (doc.layers.routes.length !== before) {
          changedLayers.add('routes');
        }
      } else {
        let touched = false;
        doc.layers.routes = doc.layers.routes.map((r) => {
          if (r.fromId !== mutation.id && r.toId !== mutation.id) return r;
          touched = true;
          affectedEntityIds.add(r.id);
          return {
            ...r,
            fromId: r.fromId === mutation.id ? null : r.fromId,
            toId: r.toId === mutation.id ? null : r.toId,
          };
        });
        if (touched) changedLayers.add('routes');
      }
      clearDanglingAnnotationRefs(
        doc,
        'settlements',
        mutation.id,
        changedLayers,
        affectedEntityIds,
      );
      return;
    }

    case 'route:create': {
      const input = mutation.route;
      const id =
        input.id && input.id.trim().length > 0
          ? input.id.trim()
          : nextUniqueId(
              'route',
              doc.layers.routes.map((r) => r.id),
            );

      const fromSettle = input.fromId
        ? doc.layers.settlements.find((s) => s.id === input.fromId)
        : undefined;
      const toSettle = input.toId
        ? doc.layers.settlements.find((s) => s.id === input.toId)
        : undefined;

      let waypoints: Vec2[] = [];
      const shouldAutoPath =
        (input.autoPath === true || !input.waypoints || input.waypoints.length < 2) &&
        fromSettle !== undefined &&
        toSettle !== undefined;

      if (shouldAutoPath && fromSettle && toSettle) {
        const terrain = getPathfindingTerrainForDocument(doc);
        const isLandRoute = input.kind === 'road' || input.kind === 'railway';
        if (isLandRoute) {
          const guard = new LandRoutePlanarGuard();
          for (let rIdx = 0; rIdx < doc.layers.routes.length; rIdx += 1) {
            const ex = doc.layers.routes[rIdx];
            if (ex.waypoints.length >= 2) {
              guard.addRoute({
                fromId: ex.fromId ?? null,
                toId: ex.toId ?? null,
                startPos: ex.waypoints[0],
                endPos: ex.waypoints[ex.waypoints.length - 1],
                waypoints: ex.waypoints,
                kind: ex.kind,
              });
            }
          }
          const landKind = input.kind === 'railway' ? 'railway' : 'road';
          const computed = synthesizeNonCrossingLandPath(
            terrain,
            !doc.view.backdrop && terrain.isLand.some((v) => v === 1),
            guard,
            fromSettle.id,
            toSettle.id,
            fromSettle.position,
            toSettle.position,
            landKind,
            doc.coordinateSystem.width,
            doc.coordinateSystem.height,
            doc.layers.routes.length + 1,
            {
              allowWaterFallback: false,
              settlementPositions: doc.layers.settlements.map((s) => s.position),
            },
          );
          waypoints = computed ?? [
            [fromSettle.position[0], fromSettle.position[1]],
            [toSettle.position[0], toSettle.position[1]],
          ];
        } else if (input.kind === 'air_lane') {
          waypoints = buildAirLaneArc(fromSettle.position, toSettle.position, {
            width: doc.coordinateSystem.width,
            height: doc.coordinateSystem.height,
          });
        } else {
          const computed = findTerrainPath(
            terrain,
            fromSettle.position,
            toSettle.position,
            'sea_lane',
            { allowFallback: true },
          );
          waypoints = computed ?? [
            [fromSettle.position[0], fromSettle.position[1]],
            [toSettle.position[0], toSettle.position[1]],
          ];
        }
      } else if (input.waypoints && input.waypoints.length >= 2) {
        waypoints = input.waypoints.map((p): Vec2 => [p[0], p[1]]);
      } else if (fromSettle && toSettle) {
        waypoints = [
          [fromSettle.position[0], fromSettle.position[1]],
          [toSettle.position[0], toSettle.position[1]],
        ];
      } else {
        // Cannot create a valid LineString route with fewer than 2 points
        return;
      }

      const entity: RouteEntity = {
        id,
        name: input.name,
        kind: input.kind,
        status: input.status ?? 'active',
        fromId: input.fromId ?? null,
        toId: input.toId ?? null,
        waypoints,
        source: input.source ?? 'manual',
      };
      if (input.summary !== undefined) entity.summary = input.summary;
      if (input.locked !== undefined) entity.locked = input.locked;
      if (input.extensions !== undefined) {
        entity.extensions = deepClone(input.extensions);
        registerExtensionsUsed(doc, entity.extensions);
      }

      const existingIdx = doc.layers.routes.findIndex((r) => r.id === id);
      if (existingIdx >= 0) {
        doc.layers.routes[existingIdx] = entity;
      } else {
        doc.layers.routes.push(entity);
      }

      affectedEntityIds.add(id);
      changedLayers.add('routes');
      return;
    }

    case 'route:update': {
      const idx = doc.layers.routes.findIndex((r) => r.id === mutation.id);
      if (idx < 0) return;

      const existing = doc.layers.routes[idx];
      const patch = mutation.patch;
      const mergedExt = mergeExtensions(existing.extensions, patch.extensions);
      if (mergedExt) {
        registerExtensionsUsed(doc, mergedExt);
      }

      const updated: RouteEntity = {
        ...existing,
        ...deepClone(patch),
        id: existing.id,
        waypoints:
          patch.waypoints && patch.waypoints.length >= 2
            ? patch.waypoints.map((p): Vec2 => [p[0], p[1]])
            : existing.waypoints.map((p): Vec2 => [p[0], p[1]]),
        source:
          patch.source ??
          (existing.source === 'generated' ? 'edited' : existing.source),
      };
      if (mergedExt) {
        updated.extensions = mergedExt;
      }

      doc.layers.routes[idx] = updated;
      affectedEntityIds.add(existing.id);
      changedLayers.add('routes');
      return;
    }

    case 'route:remove': {
      const idx = doc.layers.routes.findIndex((r) => r.id === mutation.id);
      if (idx < 0) return;
      doc.layers.routes.splice(idx, 1);
      affectedEntityIds.add(mutation.id);
      changedLayers.add('routes');
      clearDanglingAnnotationRefs(
        doc,
        'routes',
        mutation.id,
        changedLayers,
        affectedEntityIds,
      );
      return;
    }

    case 'realm:create': {
      const input = mutation.realm;
      const id =
        input.id && input.id.trim().length > 0
          ? input.id.trim()
          : nextUniqueId(
              'realm',
              doc.layers.realms.map((r) => r.id),
            );

      const entity: RealmEntity = {
        id,
        name: input.name,
        type: input.type,
        color: input.color,
        borderColor: input.borderColor ?? darkenHexColor(input.color, 0.65),
        capitalId: input.capitalId ?? null,
        labelAnchor: [input.labelAnchor[0], input.labelAnchor[1]],
        source: input.source ?? 'manual',
      };
      if (input.geometry !== undefined) entity.geometry = deepClone(input.geometry);
      if (input.summary !== undefined) entity.summary = input.summary;
      if (input.locked !== undefined) entity.locked = input.locked;
      if (input.extensions !== undefined) {
        entity.extensions = deepClone(input.extensions);
        registerExtensionsUsed(doc, entity.extensions);
      }

      const existingIdx = doc.layers.realms.findIndex((r) => r.id === id);
      if (existingIdx >= 0) {
        doc.layers.realms[existingIdx] = entity;
      } else {
        doc.layers.realms.push(entity);
      }

      // Assign initial territory cells if requested
      const hydro = getOrBuildHydrologyStage(doc);
      const { mesh, isLand } = hydro;
      const allowAnyCanvasGlobal =
        Boolean(doc.view.backdrop) || hydro.landmasses.length === 0;
      const allowAnyCanvas =
        input.allowAnyCanvas === true || allowAnyCanvasGlobal;
      const assignedCells = new Set<number>();

      if (input.seedCellIds) {
        for (const cid of input.seedCellIds) {
          if (
            Number.isInteger(cid) &&
            cid >= 0 &&
            cid < mesh.cellCount &&
            (allowAnyCanvas || isLand[cid] === 1)
          ) {
            assignedCells.add(cid);
          }
        }
      }

      if (input.seedPosition) {
        const radius = Math.max(10, input.initialRadius ?? 80);
        const [sx, sy] = input.seedPosition;
        const centerCell = mesh.findCell(sx, sy);
        if (centerCell >= 0 && (allowAnyCanvas || isLand[centerCell] === 1)) {
          assignedCells.add(centerCell);
        }
        for (let i = 0; i < mesh.cellCount; i++) {
          if (!allowAnyCanvas && isLand[i] === 0) continue;
          if (dist([mesh.points[i * 2], mesh.points[i * 2 + 1]], input.seedPosition) <= radius) {
            assignedCells.add(i);
          }
        }
      }

      let paintedNonLandCell = false;
      for (const cid of assignedCells) {
        doc.overrides.realmCells[String(cid)] = id;
        if (isLand[cid] === 0) {
          paintedNonLandCell = true;
        }
      }
      if (paintedNonLandCell && !allowAnyCanvasGlobal) {
        setRealmExtensionFlag(doc, entity, FREE_CANVAS_EXTENSION_KEY);
      }

      // Update capital settlement's realmId if specified
      if (entity.capitalId) {
        const cap = doc.layers.settlements.find((s) => s.id === entity.capitalId);
        if (cap) {
          cap.realmId = id;
          affectedEntityIds.add(cap.id);
          changedLayers.add('settlements');
        }
      }

      affectedEntityIds.add(id);
      changedLayers.add('realms');
      changedLayers.add('labels');
      ctx.needsRealmMaterialize = true;
      invalidateScene(ctx);
      return;
    }

    case 'realm:update': {
      const idx = doc.layers.realms.findIndex((r) => r.id === mutation.id);
      if (idx < 0) return;

      const existing = doc.layers.realms[idx];
      const patch = mutation.patch;
      const mergedExt = mergeExtensions(existing.extensions, patch.extensions);
      if (mergedExt) {
        registerExtensionsUsed(doc, mergedExt);
      }

      const nextColor = patch.color ?? existing.color;
      const nextBorderColor =
        patch.borderColor ??
        (patch.color !== undefined
          ? darkenHexColor(patch.color, 0.65)
          : existing.borderColor);

      const updated: RealmEntity = {
        ...existing,
        ...deepClone(patch),
        id: existing.id,
        color: nextColor,
        borderColor: nextBorderColor,
        labelAnchor: patch.labelAnchor
          ? [patch.labelAnchor[0], patch.labelAnchor[1]]
          : [existing.labelAnchor[0], existing.labelAnchor[1]],
        source:
          patch.source ??
          (existing.source === 'generated' ? 'edited' : existing.source),
      };
      if (mergedExt) {
        updated.extensions = mergedExt;
      }

      doc.layers.realms[idx] = updated;
      affectedEntityIds.add(existing.id);
      changedLayers.add('realms');
      changedLayers.add('labels');
      invalidateScene(ctx);
      return;
    }

    case 'realm:merge': {
      if (mutation.sourceRealmId === mutation.targetRealmId) return;
      const sourceIdx = doc.layers.realms.findIndex(
        (r) => r.id === mutation.sourceRealmId,
      );
      const targetIdx = doc.layers.realms.findIndex(
        (r) => r.id === mutation.targetRealmId,
      );
      if (sourceIdx < 0 || targetIdx < 0) return;

      const scene = ensureScene(ctx);
      const allowAnyCanvas =
        Boolean(doc.view.backdrop) || scene.landmasses.length === 0;
      const sourceRealm = doc.layers.realms[sourceIdx];
      // Reassign every cell currently owned by sourceRealmId to targetRealmId
      for (let i = 0; i < scene.cells.length; i++) {
        const cell = scene.cells[i];
        const key = String(i);
        if (
          (allowAnyCanvas ||
            cell.isLand ||
            doc.overrides.realmCells[key] === mutation.sourceRealmId) &&
          cell.realmId === mutation.sourceRealmId
        ) {
          doc.overrides.realmCells[key] = mutation.targetRealmId;
        }
      }
      for (const key of Object.keys(doc.overrides.realmCells)) {
        if (doc.overrides.realmCells[key] === mutation.sourceRealmId) {
          doc.overrides.realmCells[key] = mutation.targetRealmId;
        }
      }

      const targetRealm = doc.layers.realms[targetIdx];
      if (hasFreeCanvasRealm(sourceRealm)) {
        setRealmExtensionFlag(doc, targetRealm, FREE_CANVAS_EXTENSION_KEY);
      }
      if (hasCustomRealmGeometry(sourceRealm) && sourceRealm.geometry) {
        const sourcePolys = realmGeometryToPolygons(sourceRealm.geometry);
        // Preserve target realm's existing Voronoi mainland when switching to customGeometry (`ENG-02`)
        const targetPolys = collectCurrentRealmPolygons(ctx, targetRealm);
        let mergedPolys = normalizeMultiPolygonWinding(targetPolys);
        for (const sp of sourcePolys) {
          mergedPolys = mergeRealmPolygons(mergedPolys, sp);
        }
        const mergedGeometry = polygonsToRealmGeometry(mergedPolys);
        if (mergedGeometry) {
          targetRealm.geometry = mergedGeometry;
          setRealmExtensionFlag(doc, targetRealm, CUSTOM_GEOMETRY_EXTENSION_KEY);
          if (!targetRealm.locked) {
            targetRealm.labelAnchor = findMultiPolygonInteriorAnchor(
              mergedPolys,
              targetRealm.labelAnchor,
            );
          }
        }
      }
      // Promote source capital if target realm currently has none (`ENG-33`)
      if (!targetRealm.capitalId && sourceRealm.capitalId) {
        targetRealm.capitalId = sourceRealm.capitalId;
      }
      const targetHasCapital = Boolean(targetRealm.capitalId);

      // Update settlements owned by sourceRealmId
      for (const settle of doc.layers.settlements) {
        if (settle.realmId === mutation.sourceRealmId) {
          settle.realmId = mutation.targetRealmId;
          if (settle.kind === 'capital' && targetHasCapital) {
            settle.kind = 'city';
            settle.importance = Math.min(settle.importance, 4);
          }
          affectedEntityIds.add(settle.id);
        }
      }

      // Apply optional rename / recolor on target realm
      if (mutation.newName) targetRealm.name = mutation.newName;
      if (mutation.newColor) {
        targetRealm.color = mutation.newColor;
        targetRealm.borderColor = darkenHexColor(mutation.newColor, 0.65);
      }
      targetRealm.source =
        targetRealm.source === 'generated' ? 'edited' : targetRealm.source;

      // Reassign provinces owned by sourceRealmId to targetRealmId
      for (const prov of doc.layers.provinces ?? []) {
        if (prov.realmId === mutation.sourceRealmId) {
          prov.realmId = mutation.targetRealmId;
          affectedEntityIds.add(prov.id);
          changedLayers.add('provinces');
        }
      }

      // Remove source realm
      doc.layers.realms = doc.layers.realms.filter(
        (r) => r.id !== mutation.sourceRealmId,
      );
      clearDanglingAnnotationRefs(
        doc,
        'realms',
        mutation.sourceRealmId,
        changedLayers,
        affectedEntityIds,
      );

      affectedEntityIds.add(mutation.sourceRealmId);
      affectedEntityIds.add(mutation.targetRealmId);
      changedLayers.add('realms');
      changedLayers.add('settlements');
      changedLayers.add('labels');
      ctx.needsRealmMaterialize = true;
      invalidateScene(ctx);
      return;
    }

    case 'realm:remove': {
      const idx = doc.layers.realms.findIndex((r) => r.id === mutation.id);
      if (idx < 0) return;

      const reassignTo =
        mutation.reassignToRealmId &&
        mutation.reassignToRealmId !== mutation.id &&
        doc.layers.realms.some((r) => r.id === mutation.reassignToRealmId)
          ? mutation.reassignToRealmId
          : null;

      const scene = ensureScene(ctx);
      const allowAnyCanvas =
        Boolean(doc.view.backdrop) || scene.landmasses.length === 0;
      const removedRealm = doc.layers.realms[idx];
      for (let i = 0; i < scene.cells.length; i++) {
        const cell = scene.cells[i];
        const key = String(i);
        if (
          (allowAnyCanvas ||
            cell.isLand ||
            doc.overrides.realmCells[key] === mutation.id) &&
          cell.realmId === mutation.id
        ) {
          doc.overrides.realmCells[key] = reassignTo;
        }
      }
      for (const key of Object.keys(doc.overrides.realmCells)) {
        if (doc.overrides.realmCells[key] === mutation.id) {
          doc.overrides.realmCells[key] = reassignTo;
        }
      }

      if (reassignTo !== null) {
        const targetRealm = doc.layers.realms.find((r) => r.id === reassignTo);
        if (targetRealm) {
          if (hasFreeCanvasRealm(removedRealm)) {
            setRealmExtensionFlag(doc, targetRealm, FREE_CANVAS_EXTENSION_KEY);
          }
          if (hasCustomRealmGeometry(removedRealm) && removedRealm.geometry) {
            const removedPolys = realmGeometryToPolygons(removedRealm.geometry);
            // Preserve target realm's existing Voronoi mainland when switching to customGeometry (`ENG-02`)
            const targetPolys = collectCurrentRealmPolygons(ctx, targetRealm);
            let mergedPolys = normalizeMultiPolygonWinding(targetPolys);
            for (const rp of removedPolys) {
              mergedPolys = mergeRealmPolygons(mergedPolys, rp);
            }
            const mergedGeometry = polygonsToRealmGeometry(mergedPolys);
            if (mergedGeometry) {
              targetRealm.geometry = mergedGeometry;
              targetRealm.source = 'edited';
              setRealmExtensionFlag(doc, targetRealm, CUSTOM_GEOMETRY_EXTENSION_KEY);
              if (!targetRealm.locked) {
                targetRealm.labelAnchor = findMultiPolygonInteriorAnchor(
                  mergedPolys,
                  targetRealm.labelAnchor,
                );
              }
            }
          }
          if (!targetRealm.capitalId && removedRealm.capitalId) {
            targetRealm.capitalId = removedRealm.capitalId;
          }
        }
      }

      const targetHasCapitalAfterRemove =
        reassignTo !== null &&
        Boolean(doc.layers.realms.find((r) => r.id === reassignTo)?.capitalId);
      for (const settle of doc.layers.settlements) {
        if (settle.realmId === mutation.id) {
          settle.realmId = reassignTo;
          if (settle.kind === 'capital' && reassignTo !== null && targetHasCapitalAfterRemove) {
            settle.kind = 'city';
            settle.importance = Math.min(settle.importance, 4);
          }
          affectedEntityIds.add(settle.id);
        }
      }

      for (const prov of doc.layers.provinces ?? []) {
        if (prov.realmId === mutation.id) {
          prov.realmId = reassignTo;
          affectedEntityIds.add(prov.id);
          changedLayers.add('provinces');
        }
      }

      doc.layers.realms.splice(idx, 1);
      clearDanglingAnnotationRefs(
        doc,
        'realms',
        mutation.id,
        changedLayers,
        affectedEntityIds,
      );
      affectedEntityIds.add(mutation.id);
      if (reassignTo) affectedEntityIds.add(reassignTo);
      changedLayers.add('realms');
      changedLayers.add('settlements');
      changedLayers.add('labels');
      ctx.needsRealmMaterialize = true;
      invalidateScene(ctx);
      return;
    }

    case 'realm:addPolygon': {
      const realm = doc.layers.realms.find((r) => r.id === mutation.realmId);
      if (!realm) return;

      const smoothPasses = mutation.smoothPasses ?? 0;
      const width = doc.coordinateSystem.width;
      const height = doc.coordinateSystem.height;

      const outerRing = normalizeCustomPolygonRing(
        mutation.ring,
        smoothPasses,
        width,
        height,
        false,
      );
      if (!outerRing) return;

      const normalizedHoles: Vec2[][] = [];
      if (mutation.holes && mutation.holes.length > 0) {
        for (const rawHole of mutation.holes) {
          const holeRing = normalizeCustomPolygonRing(
            rawHole,
            smoothPasses,
            width,
            height,
            true,
          );
          if (holeRing) {
            normalizedHoles.push(holeRing);
          }
        }
      }

      const newPolygon: Vec2[][] = normalizePolygonWinding([
        outerRing,
        ...normalizedHoles,
      ]);
      if (newPolygon.length === 0) return;

      const mode = mutation.mode ?? 'append';

      let existingCustomPolys: Vec2[][][] = [];
      if (mode === 'append') {
        // Preserve existing Voronoi mainland when appending a custom polygon (`ENG-02`)
        existingCustomPolys = collectCurrentRealmPolygons(ctx, realm);
      }

      const nextPolys: Vec2[][][] =
        mode === 'replace'
          ? [newPolygon]
          : mergeRealmPolygons(existingCustomPolys, newPolygon);
      const nextGeometry = polygonsToRealmGeometry(nextPolys);
      if (!nextGeometry) return;

      realm.geometry = nextGeometry;
      realm.source = 'edited';
      setRealmExtensionFlag(doc, realm, CUSTOM_GEOMETRY_EXTENSION_KEY);

      if (!realm.locked) {
        realm.labelAnchor = findMultiPolygonInteriorAnchor(
          nextPolys,
          realm.labelAnchor,
        );
      }

      // Cross-realm de-overlap: subtract newly claimed territory from other unlocked custom-polygon realms
      const subtractOthers = mutation.subtractOthers ?? true;
      if (subtractOthers) {
        const cutterPolys: Vec2[][][] = [newPolygon];
        for (const other of doc.layers.realms) {
          if (other.id === realm.id || other.locked || !other.geometry) {
            continue;
          }

          let otherPolys: Vec2[][][] = [];
          if (hasCustomRealmGeometry(other)) {
            otherPolys = normalizeMultiPolygonWinding(
              realmGeometryToPolygons(other.geometry),
            );
          } else if (other.source !== 'generated') {
            const renderedOther = ensureScene(ctx).realms.find(
              (r) => r.id === other.id,
            );
            if (!renderedOther || renderedOther.cellIds.length === 0) {
              otherPolys = normalizeMultiPolygonWinding(
                realmGeometryToPolygons(other.geometry),
              );
            }
          }

          if (otherPolys.length === 0) continue;

          const remainingPolys = subtractRealmOverlap(otherPolys, cutterPolys);
          if (areMultiPolygonsEqual(otherPolys, remainingPolys)) {
            continue;
          }

          if (remainingPolys.length > 0) {
            const nextOtherGeom = polygonsToRealmGeometry(remainingPolys);
            if (nextOtherGeom) {
              other.geometry = nextOtherGeom;
              other.source = 'edited';
              setRealmExtensionFlag(doc, other, CUSTOM_GEOMETRY_EXTENSION_KEY);
              other.labelAnchor = findMultiPolygonInteriorAnchor(
                remainingPolys,
                other.labelAnchor,
              );
            } else {
              delete other.geometry;
              removeRealmExtensionFlag(other, CUSTOM_GEOMETRY_EXTENSION_KEY);
              other.source = 'edited';
            }
          } else {
            // Completely engulfed: clear geometry while preserving realm metadata
            delete other.geometry;
            removeRealmExtensionFlag(other, CUSTOM_GEOMETRY_EXTENSION_KEY);
            other.source = 'edited';
          }
          affectedEntityIds.add(other.id);
        }
      }

      if (mutation.updateSettlements !== false) {
        let settlementsTouched = false;
        for (const settle of doc.layers.settlements) {
          if (pointInPolygonWithHoles(settle.position, newPolygon)) {
            const oldRealmId = settle.realmId;
            if (oldRealmId !== realm.id) {
              settle.realmId = realm.id;
              affectedEntityIds.add(settle.id);
              settlementsTouched = true;
              if (oldRealmId) {
                const oldRealm = doc.layers.realms.find((r) => r.id === oldRealmId);
                if (oldRealm && oldRealm.capitalId === settle.id) {
                  oldRealm.capitalId = null;
                }
              }
            }
          } else if (
            mode === 'replace' &&
            settle.realmId === realm.id &&
            !nextPolys.some((poly) => pointInPolygonWithHoles(settle.position, poly))
          ) {
            settle.realmId = null;
            if (realm.capitalId === settle.id) {
              realm.capitalId = null;
            }
            affectedEntityIds.add(settle.id);
            settlementsTouched = true;
          }
        }
        if (settlementsTouched) {
          changedLayers.add('settlements');
        }
      }

      affectedEntityIds.add(realm.id);
      changedLayers.add('realms');
      changedLayers.add('labels');
      ctx.needsRealmMaterialize = true;
      invalidateScene(ctx);
      return;
    }

    case 'province:create': {
      if (!doc.layers.provinces) {
        doc.layers.provinces = [];
      }
      const input = mutation.province;
      const id =
        input.id && input.id.trim().length > 0
          ? input.id.trim()
          : nextUniqueId(
              'prov',
              doc.layers.provinces.map((p) => p.id),
            );
      const normalizedPolys = normalizeMultiPolygonWinding(input.polygons ?? []);
      const defaultCenter: Vec2 = [
        doc.coordinateSystem.width * 0.5,
        doc.coordinateSystem.height * 0.5,
      ];
      const labelAnchor: Vec2 = input.labelAnchor
        ? [input.labelAnchor[0], input.labelAnchor[1]]
        : normalizedPolys.length > 0
          ? findMultiPolygonInteriorAnchor(normalizedPolys, defaultCenter)
          : defaultCenter;

      const entity: ProvinceEntity = {
        id,
        name: input.name,
        realmId: input.realmId ?? null,
        polygons: normalizedPolys,
        labelAnchor,
        source: input.source ?? 'manual',
      };
      if (input.color !== undefined) entity.color = input.color;
      if (input.capitalId !== undefined) entity.capitalId = input.capitalId;
      if (input.notes !== undefined) entity.notes = input.notes;
      if (input.locked !== undefined) entity.locked = input.locked;
      if (input.extensions !== undefined) {
        entity.extensions = deepClone(input.extensions);
        registerExtensionsUsed(doc, entity.extensions);
      }

      const existingIdx = doc.layers.provinces.findIndex((p) => p.id === id);
      if (existingIdx >= 0) {
        doc.layers.provinces[existingIdx] = entity;
      } else {
        doc.layers.provinces.push(entity);
      }

      affectedEntityIds.add(id);
      changedLayers.add('provinces');
      changedLayers.add('labels');
      invalidateScene(ctx);
      return;
    }

    case 'province:update': {
      const provinces = doc.layers.provinces;
      if (!provinces) return;
      const idx = provinces.findIndex((p) => p.id === mutation.id);
      if (idx < 0) return;

      const existing = provinces[idx];
      const patch = mutation.patch;
      const mergedExt = mergeExtensions(existing.extensions, patch.extensions);
      if (mergedExt) {
        registerExtensionsUsed(doc, mergedExt);
      }

      const nextPolys =
        patch.polygons !== undefined
          ? normalizeMultiPolygonWinding(patch.polygons)
          : deepClone(existing.polygons);

      let nextAnchor: Vec2 = patch.labelAnchor
        ? [patch.labelAnchor[0], patch.labelAnchor[1]]
        : [existing.labelAnchor[0], existing.labelAnchor[1]];
      if (
        patch.polygons !== undefined &&
        patch.labelAnchor === undefined &&
        !(patch.locked ?? existing.locked) &&
        nextPolys.length > 0
      ) {
        nextAnchor = findMultiPolygonInteriorAnchor(nextPolys, nextAnchor);
      }

      const updated: ProvinceEntity = {
        ...existing,
        ...deepClone(patch),
        id: existing.id,
        polygons: nextPolys,
        labelAnchor: nextAnchor,
        source:
          patch.source ??
          (existing.source === 'generated' ? 'edited' : existing.source ?? 'edited'),
      };
      if (mergedExt) {
        updated.extensions = mergedExt;
      }

      provinces[idx] = updated;
      affectedEntityIds.add(existing.id);
      changedLayers.add('provinces');
      changedLayers.add('labels');
      invalidateScene(ctx);
      return;
    }

    case 'province:remove': {
      const provinces = doc.layers.provinces;
      if (!provinces) return;
      const idx = provinces.findIndex((p) => p.id === mutation.id);
      if (idx < 0) return;

      provinces.splice(idx, 1);
      affectedEntityIds.add(mutation.id);
      changedLayers.add('provinces');
      changedLayers.add('labels');
      invalidateScene(ctx);
      return;
    }

    case 'province:addPolygon': {
      const provinces = doc.layers.provinces;
      if (!provinces) return;
      const province = provinces.find((p) => p.id === mutation.provinceId);
      if (!province) return;

      const smoothPasses = mutation.smoothPasses ?? 0;
      const width = doc.coordinateSystem.width;
      const height = doc.coordinateSystem.height;

      const outerRing = normalizeCustomPolygonRing(
        mutation.ring,
        smoothPasses,
        width,
        height,
        false,
      );
      if (!outerRing) return;

      const normalizedHoles: Vec2[][] = [];
      if (mutation.holes && mutation.holes.length > 0) {
        for (const rawHole of mutation.holes) {
          const holeRing = normalizeCustomPolygonRing(
            rawHole,
            smoothPasses,
            width,
            height,
            true,
          );
          if (holeRing) {
            normalizedHoles.push(holeRing);
          }
        }
      }

      const newPolygon: Vec2[][] = normalizePolygonWinding([
        outerRing,
        ...normalizedHoles,
      ]);
      if (newPolygon.length === 0) return;

      const mode = mutation.mode ?? 'append';
      const existingPolys =
        mode === 'append' ? normalizeMultiPolygonWinding(province.polygons) : [];
      const nextPolys: Vec2[][][] =
        mode === 'replace'
          ? [newPolygon]
          : mergeRealmPolygons(existingPolys, newPolygon);

      province.polygons = nextPolys;
      province.source = 'edited';
      if (!province.locked && nextPolys.length > 0) {
        province.labelAnchor = findMultiPolygonInteriorAnchor(
          nextPolys,
          province.labelAnchor,
        );
      }

      const subtractOthers = mutation.subtractOthers ?? true;
      if (subtractOthers) {
        const cutterPolys: Vec2[][][] = [newPolygon];
        for (const other of provinces) {
          if (other.id === province.id || other.locked || other.polygons.length === 0) {
            continue;
          }
          const otherNorm = normalizeMultiPolygonWinding(other.polygons);
          if (otherNorm.length === 0) continue;

          const remaining = subtractRealmOverlap(otherNorm, cutterPolys);
          if (areMultiPolygonsEqual(otherNorm, remaining)) {
            continue;
          }
          other.polygons = remaining;
          other.source = 'edited';
          if (remaining.length > 0) {
            other.labelAnchor = findMultiPolygonInteriorAnchor(
              remaining,
              other.labelAnchor,
            );
          }
          affectedEntityIds.add(other.id);
        }
      }

      affectedEntityIds.add(province.id);
      changedLayers.add('provinces');
      changedLayers.add('labels');
      invalidateScene(ctx);
      return;
    }

    case 'province:transferRealm': {
      const provinces = doc.layers.provinces;
      if (!provinces) return;
      const province = provinces.find((p) => p.id === mutation.id);
      if (!province) return;

      const targetRealmId = mutation.targetRealmId;
      if (
        targetRealmId !== null &&
        !doc.layers.realms.some((r) => r.id === targetRealmId)
      ) {
        return;
      }

      const prevRealmId = province.realmId;
      province.realmId = targetRealmId;
      province.source = 'edited';

      const normPolys = normalizeMultiPolygonWinding(province.polygons);

      // 1. Reassign settlements situated inside this province to targetRealmId
      if (normPolys.length > 0) {
        let settlementsTouched = false;
        for (const settle of doc.layers.settlements) {
          if (
            normPolys.some((poly) => pointInPolygonWithHoles(settle.position, poly))
          ) {
            const oldRealmId = settle.realmId;
            if (oldRealmId !== targetRealmId) {
              settle.realmId = targetRealmId;
              affectedEntityIds.add(settle.id);
              settlementsTouched = true;
              if (oldRealmId) {
                const oldRealm = doc.layers.realms.find((r) => r.id === oldRealmId);
                if (oldRealm && oldRealm.capitalId === settle.id) {
                  oldRealm.capitalId = null;
                }
              }
            }
          }
        }
        if (settlementsTouched) {
          changedLayers.add('settlements');
        }
      }

      // 2. Sync source & target realm geometries / territories when province has geometry
      if (mutation.syncRealmGeometry !== false && normPolys.length > 0) {
        const sourceRealm = prevRealmId
          ? doc.layers.realms.find((r) => r.id === prevRealmId)
          : undefined;
        const targetRealm = targetRealmId
          ? doc.layers.realms.find((r) => r.id === targetRealmId)
          : undefined;

        const sourceUsesCustom = Boolean(
          sourceRealm && hasCustomRealmGeometry(sourceRealm) && sourceRealm.geometry,
        );
        const targetUsesCustom = Boolean(
          targetRealm && hasCustomRealmGeometry(targetRealm) && targetRealm.geometry,
        );

        // 2A. Subtract province geometry from source realm if it uses custom vector geometry
        if (sourceRealm && !sourceRealm.locked && sourceUsesCustom && sourceRealm.geometry) {
          const sourcePolys = normalizeMultiPolygonWinding(
            realmGeometryToPolygons(sourceRealm.geometry),
          );
          const remaining = subtractRealmOverlap(sourcePolys, normPolys);
          if (!areMultiPolygonsEqual(sourcePolys, remaining)) {
            if (remaining.length > 0) {
              const nextGeom = polygonsToRealmGeometry(remaining);
              if (nextGeom) {
                sourceRealm.geometry = nextGeom;
                sourceRealm.source = 'edited';
                setRealmExtensionFlag(doc, sourceRealm, CUSTOM_GEOMETRY_EXTENSION_KEY);
                sourceRealm.labelAnchor = findMultiPolygonInteriorAnchor(
                  remaining,
                  sourceRealm.labelAnchor,
                );
              } else {
                delete sourceRealm.geometry;
                removeRealmExtensionFlag(sourceRealm, CUSTOM_GEOMETRY_EXTENSION_KEY);
                sourceRealm.source = 'edited';
              }
            } else {
              delete sourceRealm.geometry;
              removeRealmExtensionFlag(sourceRealm, CUSTOM_GEOMETRY_EXTENSION_KEY);
              sourceRealm.source = 'edited';
            }
            affectedEntityIds.add(sourceRealm.id);
            changedLayers.add('realms');
          }
        }

        // 2B. Merge province geometry into target realm when target uses custom geometry (or backdrop/custom source)
        if (targetRealm && !targetRealm.locked) {
          const shouldMergeCustomIntoTarget =
            targetUsesCustom ||
            sourceUsesCustom ||
            Boolean(doc.view.backdrop);
          if (shouldMergeCustomIntoTarget) {
            // Preserve target realm's existing Voronoi mainland when switching to customGeometry (`ENG-02`)
            const existingTargetPolys = collectCurrentRealmPolygons(ctx, targetRealm);
            let mergedPolys = existingTargetPolys;
            for (const poly of normPolys) {
              mergedPolys = mergeRealmPolygons(mergedPolys, poly);
            }
            const nextGeom = polygonsToRealmGeometry(mergedPolys);
            if (nextGeom) {
              targetRealm.geometry = nextGeom;
              targetRealm.source = 'edited';
              setRealmExtensionFlag(doc, targetRealm, CUSTOM_GEOMETRY_EXTENSION_KEY);
              targetRealm.labelAnchor = findMultiPolygonInteriorAnchor(
                mergedPolys,
                targetRealm.labelAnchor,
              );
              affectedEntityIds.add(targetRealm.id);
              changedLayers.add('realms');
            }
          }
        }

        // 2C. Voronoi cell-based territory sync for non-custom realms
        if (!sourceUsesCustom && !targetUsesCustom && !doc.view.backdrop) {
          const scene = ensureScene(ctx);
          const { mesh, cells } = scene;
          const allowAnyCanvas = scene.landmasses.length === 0;
          let cellsTransferred = 0;
          for (let i = 0; i < mesh.cellCount; i += 1) {
            const cell = cells[i];
            if (!cell || (!allowAnyCanvas && !cell.isLand)) continue;
            // Do not steal cells belonging to third-party realms when assigning an unclaimed province (`ENG-20`)
            if (prevRealmId !== null && cell.realmId !== prevRealmId) continue;
            if (prevRealmId === null && cell.realmId !== null) continue;
            if (
              normPolys.some((poly) =>
                pointInPolygonWithHoles(mesh.cellCenters[i], poly),
              )
            ) {
              doc.overrides.realmCells[String(i)] = targetRealmId;
              cellsTransferred += 1;
            }
          }
          if (cellsTransferred > 0) {
            if (sourceRealm && !hasCustomRealmGeometry(sourceRealm)) {
              delete sourceRealm.geometry;
              affectedEntityIds.add(sourceRealm.id);
            }
            if (targetRealm && !hasCustomRealmGeometry(targetRealm)) {
              delete targetRealm.geometry;
              affectedEntityIds.add(targetRealm.id);
            }
            changedLayers.add('realms');
            ctx.needsRealmMaterialize = true;
          }
        }
      }

      affectedEntityIds.add(province.id);
      if (prevRealmId) affectedEntityIds.add(prevRealmId);
      if (targetRealmId) affectedEntityIds.add(targetRealmId);
      changedLayers.add('provinces');
      changedLayers.add('realms');
      changedLayers.add('labels');
      invalidateScene(ctx);
      return;
    }

    case 'realm:clearCustomGeometry': {
      const realm = doc.layers.realms.find((r) => r.id === mutation.realmId);
      if (!realm) return;

      if (mutation.polygonIndex !== undefined) {
        const existingPolys =
          hasCustomRealmGeometry(realm) || realm.source === 'manual'
            ? realmGeometryToPolygons(realm.geometry)
            : [];
        if (
          mutation.polygonIndex < 0 ||
          mutation.polygonIndex >= existingPolys.length
        ) {
          return;
        }
        existingPolys.splice(mutation.polygonIndex, 1);
        if (existingPolys.length > 0) {
          const nextGeometry = polygonsToRealmGeometry(existingPolys);
          if (nextGeometry) {
            realm.geometry = nextGeometry;
            realm.source = 'edited';
            setRealmExtensionFlag(doc, realm, CUSTOM_GEOMETRY_EXTENSION_KEY);
            if (!realm.locked) {
              realm.labelAnchor = findMultiPolygonInteriorAnchor(
                existingPolys,
                realm.labelAnchor,
              );
            }
          }
        } else {
          delete realm.geometry;
          removeRealmExtensionFlag(realm, CUSTOM_GEOMETRY_EXTENSION_KEY);
        }
      } else {
        delete realm.geometry;
        removeRealmExtensionFlag(realm, CUSTOM_GEOMETRY_EXTENSION_KEY);
      }

      affectedEntityIds.add(realm.id);
      changedLayers.add('realms');
      changedLayers.add('labels');
      ctx.needsRealmMaterialize = true;
      invalidateScene(ctx);
      return;
    }

    case 'territory:transfer': {
      const targetRealmId = mutation.targetRealmId;
      if (
        targetRealmId !== null &&
        !doc.layers.realms.some((r) => r.id === targetRealmId)
      ) {
        return;
      }

      const scene = ensureScene(ctx);
      const { mesh, cells } = scene;
      const n = mesh.cellCount;
      const allowAnyCanvasGlobal =
        Boolean(doc.view.backdrop) || scene.landmasses.length === 0;
      const allowAnyCanvas =
        mutation.allowAnyCanvas === true || allowAnyCanvasGlobal;

      const candidates = new Set<number>();
      const hasExplicitArea = Boolean(
        (mutation.cellIds && mutation.cellIds.length > 0) ||
          mutation.center !== undefined ||
          (mutation.polygon && mutation.polygon.length >= 3),
      );

      if (mutation.cellIds) {
        for (const cid of mutation.cellIds) {
          if (Number.isInteger(cid) && cid >= 0 && cid < n) {
            candidates.add(cid);
          }
        }
      }

      if (mutation.center) {
        const radius = Math.max(1, mutation.radius ?? 70);
        const [cx, cy] = mutation.center;
        const centerCell = mesh.findCell(cx, cy);
        if (centerCell >= 0) {
          candidates.add(centerCell);
        }
        const rSq = radius * radius;
        for (let i = 0; i < n; i++) {
          const dx = mesh.points[i * 2] - cx;
          const dy = mesh.points[i * 2 + 1] - cy;
          if (dx * dx + dy * dy <= rSq) {
            candidates.add(i);
          }
        }
      }

      if (mutation.polygon && mutation.polygon.length >= 3) {
        for (let i = 0; i < n; i++) {
          if (pointInPolygon(mesh.cellCenters[i], mutation.polygon)) {
            candidates.add(i);
          }
        }
      }

      // If no spatial selector was provided but fromRealmId was given, transfer all its territory
      if (!hasExplicitArea && mutation.fromRealmId) {
        for (let i = 0; i < n; i++) {
          if (
            (allowAnyCanvas || cells[i].isLand) &&
            cells[i].realmId === mutation.fromRealmId
          ) {
            candidates.add(i);
          }
        }
      }

      const transferred = new Set<number>();
      const affectedRealms = new Set<string>();
      if (targetRealmId) affectedRealms.add(targetRealmId);
      let paintedNonLandCell = false;

      for (const cid of candidates) {
        const cell = cells[cid];
        if (!cell || (!allowAnyCanvas && !cell.isLand)) continue;
        if (mutation.fromRealmId && cell.realmId !== mutation.fromRealmId) {
          continue;
        }
        if (cell.realmId) affectedRealms.add(cell.realmId);
        doc.overrides.realmCells[String(cid)] = targetRealmId;
        if (targetRealmId !== null && !cell.isLand) {
          paintedNonLandCell = true;
        }
        transferred.add(cid);
      }

      if (transferred.size === 0) return;

      // Clear stale materialized cell-cache geometry on affected realms without authoritative
      // custom geometry so erasing or transferring away a realm's final cell never resurrects
      // previously cached polygons.
      for (const rid of affectedRealms) {
        const affectedRealm = doc.layers.realms.find((r) => r.id === rid);
        if (affectedRealm && !hasCustomRealmGeometry(affectedRealm)) {
          delete affectedRealm.geometry;
        }
      }

      if (paintedNonLandCell && targetRealmId !== null && !allowAnyCanvasGlobal) {
        const targetRealm = doc.layers.realms.find((r) => r.id === targetRealmId);
        if (targetRealm) {
          setRealmExtensionFlag(doc, targetRealm, FREE_CANVAS_EXTENSION_KEY);
        }
      }

      // Update settlement ownership inside transferred cells (default true)
      if (mutation.updateSettlements !== false) {
        let settlementsTouched = false;
        for (const settle of doc.layers.settlements) {
          const cid = mesh.findCell(settle.position[0], settle.position[1]);
          if (cid >= 0 && transferred.has(cid)) {
            const oldRealmId = settle.realmId;
            if (oldRealmId !== targetRealmId) {
              settle.realmId = targetRealmId;
              affectedEntityIds.add(settle.id);
              settlementsTouched = true;
              if (oldRealmId) {
                const oldRealm = doc.layers.realms.find((r) => r.id === oldRealmId);
                if (oldRealm && oldRealm.capitalId === settle.id) {
                  oldRealm.capitalId = null;
                }
              }
            }
          }
        }
        if (settlementsTouched) {
          changedLayers.add('settlements');
        }
      }

      for (const rid of affectedRealms) {
        affectedEntityIds.add(rid);
      }
      changedLayers.add('realms');
      changedLayers.add('labels');
      ctx.needsRealmMaterialize = true;
      invalidateScene(ctx);
      return;
    }

    case 'region:upsert': {
      const input = mutation.region;
      const id =
        input.id && input.id.trim().length > 0
          ? input.id.trim()
          : nextUniqueId(
              'region',
              doc.layers.regions.map((r) => r.id),
            );
      const existingIdx = doc.layers.regions.findIndex((r) => r.id === id);
      const existing = existingIdx >= 0 ? doc.layers.regions[existingIdx] : undefined;
      const mergedExt = mergeExtensions(existing?.extensions, input.extensions);
      if (mergedExt) {
        registerExtensionsUsed(doc, mergedExt);
      }

      const entity: RegionEntity = {
        id,
        name: input.name,
        kind: input.kind,
        labelAnchor: [input.labelAnchor[0], input.labelAnchor[1]],
        geometry: deepClone(input.geometry),
        source:
          input.source ??
          (existing
            ? existing.source === 'generated'
              ? 'edited'
              : existing.source
            : 'manual'),
      };
      if (input.summary !== undefined) entity.summary = input.summary;
      if (input.locked !== undefined) entity.locked = input.locked;
      if (mergedExt) entity.extensions = mergedExt;

      if (existingIdx >= 0) {
        doc.layers.regions[existingIdx] = entity;
      } else {
        doc.layers.regions.push(entity);
      }

      affectedEntityIds.add(id);
      changedLayers.add('terrain');
      changedLayers.add('labels');
      return;
    }

    case 'region:remove': {
      const idx = doc.layers.regions.findIndex((r) => r.id === mutation.id);
      if (idx < 0) return;
      doc.layers.regions.splice(idx, 1);
      affectedEntityIds.add(mutation.id);
      changedLayers.add('terrain');
      changedLayers.add('labels');
      clearDanglingAnnotationRefs(
        doc,
        'regions',
        mutation.id,
        changedLayers,
        affectedEntityIds,
      );
      return;
    }

    case 'annotation:upsert': {
      const input = mutation.annotation;
      const id =
        input.id && input.id.trim().length > 0
          ? input.id.trim()
          : nextUniqueId(
              'ann',
              doc.layers.annotations.map((a) => a.id),
            );
      const existingIdx = doc.layers.annotations.findIndex((a) => a.id === id);
      const existing = existingIdx >= 0 ? doc.layers.annotations[existingIdx] : undefined;
      const mergedExt = mergeExtensions(existing?.extensions, input.extensions);
      if (mergedExt) {
        registerExtensionsUsed(doc, mergedExt);
      }

      const entity: AnnotationEntity = {
        id,
        kind: input.kind,
        text: input.text,
        position: [input.position[0], input.position[1]],
        source: input.source ?? existing?.source ?? 'manual',
      };
      if (input.polygon !== undefined) {
        entity.polygon = input.polygon.map((p): Vec2 => [p[0], p[1]]);
      }
      if (input.targetRef !== undefined) {
        entity.targetRef = input.targetRef ? { ...input.targetRef } : null;
      }
      if (input.style !== undefined) {
        entity.style = deepClone(input.style);
      }
      if (mergedExt) {
        entity.extensions = mergedExt;
      }

      if (existingIdx >= 0) {
        doc.layers.annotations[existingIdx] = entity;
      } else {
        doc.layers.annotations.push(entity);
      }

      affectedEntityIds.add(id);
      changedLayers.add('annotations');
      changedLayers.add('labels');
      return;
    }

    case 'annotation:remove': {
      const idx = doc.layers.annotations.findIndex((a) => a.id === mutation.id);
      if (idx < 0) return;
      doc.layers.annotations.splice(idx, 1);
      affectedEntityIds.add(mutation.id);
      changedLayers.add('annotations');
      changedLayers.add('labels');
      return;
    }

    case 'scale:update': {
      const currentScale = doc.coordinateSystem.scale;
      let nextUnits = mutation.units ?? currentScale.units;
      let nextUnitsPerLogicalUnit = currentScale.unitsPerLogicalUnit;

      if (mutation.twoPointCalibration) {
        const cal = mutation.twoPointCalibration;
        const computed = computeScaleFromTwoPoints(
          cal.pointA,
          cal.pointB,
          cal.realDistance,
        );
        if (!Number.isFinite(computed) || computed <= 0) {
          return;
        }
        nextUnits = cal.units ?? mutation.units ?? currentScale.units;
        nextUnitsPerLogicalUnit = computed;
      } else if (mutation.totalWidth !== undefined) {
        const computed = computeScaleFromTotalWidth(
          mutation.totalWidth,
          doc.coordinateSystem.width,
        );
        if (!Number.isFinite(computed) || computed <= 0) {
          return;
        }
        nextUnitsPerLogicalUnit = computed;
      } else if (mutation.unitsPerLogicalUnit !== undefined) {
        if (
          !Number.isFinite(mutation.unitsPerLogicalUnit) ||
          mutation.unitsPerLogicalUnit <= 0
        ) {
          return;
        }
        nextUnitsPerLogicalUnit = mutation.unitsPerLogicalUnit;
      } else if (mutation.units !== undefined && mutation.units !== currentScale.units) {
        // Pure unit switch: preserve real physical map size across units
        const oldMeters = scaleUnitToMeters(currentScale.units);
        const newMeters = scaleUnitToMeters(mutation.units);
        nextUnitsPerLogicalUnit =
          (currentScale.unitsPerLogicalUnit * oldMeters) / newMeters;
      }

      doc.coordinateSystem.scale = {
        units: nextUnits,
        unitsPerLogicalUnit: Math.max(1e-6, nextUnitsPerLogicalUnit),
      };
      changedLayers.add('decorations');
      changedLayers.add('grid');
      return;
    }

    case 'meta:update': {
      const p = mutation.patch;
      if (p.title !== undefined && p.title.trim().length > 0) {
        doc.meta.title = p.title;
      }
      if (p.description !== undefined) doc.meta.description = p.description;
      if (p.author !== undefined) doc.meta.author = p.author;
      if (p.tags !== undefined) doc.meta.tags = [...p.tags];
      if (p.license !== undefined) doc.meta.license = p.license;
      changedLayers.add('decorations');
      return;
    }

    case 'geography:add_river': {
      const rawPts = mutation.river.points;
      if (!Array.isArray(rawPts) || rawPts.length < 2) return;
      const points: Vec2[] = [];
      for (let i = 0; i < rawPts.length; i += 1) {
        const pt = rawPts[i];
        if (!pt || !Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) continue;
        const prev = points[points.length - 1];
        if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) > 1e-4) {
          points.push([pt[0], pt[1]]);
        }
      }
      if (points.length < 2) return;

      const rawGeo = doc.extensions?.[CUSTOM_GEOGRAPHY_EXTENSION_KEY] as
        | CustomGeographyExtension
        | undefined;
      const rivers: CustomRiverEntity[] = Array.isArray(rawGeo?.rivers)
        ? deepClone(rawGeo.rivers)
        : [];
      const lakes: CustomLakeEntity[] = Array.isArray(rawGeo?.lakes)
        ? deepClone(rawGeo.lakes)
        : [];
      const id =
        mutation.river.id && mutation.river.id.trim().length > 0
          ? mutation.river.id.trim()
          : nextUniqueId(
              'custom_river',
              rivers.map((r) => r.id),
            );

      const entity: CustomRiverEntity = {
        id,
        points,
        source: mutation.river.source ?? 'manual',
      };
      if (mutation.river.name !== undefined && mutation.river.name.trim().length > 0) {
        entity.name = mutation.river.name.trim();
      }
      if (
        mutation.river.width !== undefined &&
        Number.isFinite(mutation.river.width) &&
        mutation.river.width > 0
      ) {
        entity.width = mutation.river.width;
      }

      const existingIdx = rivers.findIndex((r) => r.id === id);
      if (existingIdx >= 0) {
        rivers[existingIdx] = entity;
      } else {
        rivers.push(entity);
      }

      const nextGeo: CustomGeographyExtension = {
        ...(rawGeo?.hasSculptedTerrain ? { hasSculptedTerrain: true } : {}),
        rivers,
        ...(lakes.length > 0 ? { lakes } : {}),
      };
      doc.extensions = {
        ...doc.extensions,
        [CUSTOM_GEOGRAPHY_EXTENSION_KEY]: nextGeo as Record<string, unknown>,
      };
      registerExtensionsUsed(doc, {
        [CUSTOM_GEOGRAPHY_EXTENSION_KEY]: nextGeo as Record<string, unknown>,
      });

      affectedEntityIds.add(id);
      changedLayers.add('water');
      invalidateScene(ctx);
      return;
    }

    case 'geography:add_lake': {
      const rawPoly = mutation.lake.polygon;
      if (!Array.isArray(rawPoly) || rawPoly.length < 3) return;
      const pts: Vec2[] = [];
      for (let i = 0; i < rawPoly.length; i += 1) {
        const pt = rawPoly[i];
        if (!pt || !Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) continue;
        const prev = pts[pts.length - 1];
        if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) > 1e-4) {
          pts.push([pt[0], pt[1]]);
        }
      }
      const closed = closeRing(pts);
      if (closed.length < 4 || polygonArea(closed) <= 1e-3) return;

      const rawGeo = doc.extensions?.[CUSTOM_GEOGRAPHY_EXTENSION_KEY] as
        | CustomGeographyExtension
        | undefined;
      const rivers: CustomRiverEntity[] = Array.isArray(rawGeo?.rivers)
        ? deepClone(rawGeo.rivers)
        : [];
      const lakes: CustomLakeEntity[] = Array.isArray(rawGeo?.lakes)
        ? deepClone(rawGeo.lakes)
        : [];
      const id =
        mutation.lake.id && mutation.lake.id.trim().length > 0
          ? mutation.lake.id.trim()
          : nextUniqueId(
              'custom_lake',
              lakes.map((l) => l.id),
            );

      const entity: CustomLakeEntity = {
        id,
        polygon: closed,
        source: mutation.lake.source ?? 'manual',
      };
      if (mutation.lake.name !== undefined && mutation.lake.name.trim().length > 0) {
        entity.name = mutation.lake.name.trim();
      }

      const existingIdx = lakes.findIndex((l) => l.id === id);
      if (existingIdx >= 0) {
        lakes[existingIdx] = entity;
      } else {
        lakes.push(entity);
      }

      const nextGeo: CustomGeographyExtension = {
        ...(rawGeo?.hasSculptedTerrain ? { hasSculptedTerrain: true } : {}),
        ...(rivers.length > 0 ? { rivers } : {}),
        lakes,
      };
      doc.extensions = {
        ...doc.extensions,
        [CUSTOM_GEOGRAPHY_EXTENSION_KEY]: nextGeo as Record<string, unknown>,
      };
      registerExtensionsUsed(doc, {
        [CUSTOM_GEOGRAPHY_EXTENSION_KEY]: nextGeo as Record<string, unknown>,
      });

      affectedEntityIds.add(id);
      changedLayers.add('water');
      invalidateScene(ctx);
      return;
    }

    case 'geography:remove': {
      const rawGeo = doc.extensions?.[CUSTOM_GEOGRAPHY_EXTENSION_KEY] as
        | CustomGeographyExtension
        | undefined;
      if (!rawGeo || typeof rawGeo !== 'object') return;

      const rivers: CustomRiverEntity[] = Array.isArray(rawGeo.rivers)
        ? deepClone(rawGeo.rivers)
        : [];
      const lakes: CustomLakeEntity[] = Array.isArray(rawGeo.lakes)
        ? deepClone(rawGeo.lakes)
        : [];

      let removed = false;
      if (mutation.kind === 'river') {
        const idx = rivers.findIndex((r) => r.id === mutation.id);
        if (idx >= 0) {
          rivers.splice(idx, 1);
          removed = true;
        }
      } else if (mutation.kind === 'lake') {
        const idx = lakes.findIndex((l) => l.id === mutation.id);
        if (idx >= 0) {
          lakes.splice(idx, 1);
          removed = true;
        }
      }

      if (!removed) return;

      ensureDocExtensionsCloned(doc);
      if (
        !rawGeo.hasSculptedTerrain &&
        rivers.length === 0 &&
        lakes.length === 0
      ) {
        delete doc.extensions[CUSTOM_GEOGRAPHY_EXTENSION_KEY];
        doc.extensionsUsed = doc.extensionsUsed.filter(
          (k) => k !== CUSTOM_GEOGRAPHY_EXTENSION_KEY,
        );
      } else {
        const nextGeo: CustomGeographyExtension = {
          ...(rawGeo.hasSculptedTerrain ? { hasSculptedTerrain: true } : {}),
          ...(rivers.length > 0 ? { rivers } : {}),
          ...(lakes.length > 0 ? { lakes } : {}),
        };
        doc.extensions[CUSTOM_GEOGRAPHY_EXTENSION_KEY] = nextGeo as Record<string, unknown>;
      }

      affectedEntityIds.add(mutation.id);
      changedLayers.add('water');
      invalidateScene(ctx);
      return;
    }
  }
}

/**
 * Applies any `WorldMutation` (single or atomic `world:batch`) immutably to `doc`,
 * recalculates the `RenderScene` (including coastlines, lakes, rivers & realm polygons
 * when terrain/territory changed), and records an audit entry in `doc.timeline.eventLog`.
 */
export function applyMutation(
  doc: MapDocumentV1,
  mutation: WorldMutation,
  options?: ApplyMutationOptions,
): MutationResult {
  const mutList: readonly SingleWorldMutation[] =
    mutation.type === 'world:batch' ? mutation.mutations : [mutation];
  const nextDoc = prepareCowDocument(doc, mutList);
  const ctx: SingleExecutionContext = {
    doc: nextDoc,
    changedLayers: new Set<LayerId>(),
    affectedEntityIds: new Set<string>(),
    cachedScene: null,
    needsRealmMaterialize: false,
  };

  for (let i = 0; i < mutList.length; i += 1) {
    executeSingleMutation(ctx, mutList[i]);
  }

  const timestamp = new Date().toISOString();
  nextDoc.meta.updatedAt = timestamp;

  const hasNonTerrainRealmMut = mutList.some(
    (m) =>
      m.type === 'realm:create' ||
      m.type === 'realm:merge' ||
      m.type === 'realm:remove' ||
      m.type === 'realm:addPolygon' ||
      m.type === 'realm:clearCustomGeometry' ||
      m.type === 'territory:transfer' ||
      m.type === 'province:transferRealm',
  );
  const skipHydrology = hasNonTerrainRealmMut
    ? false
    : mutation.type === 'terrain:modify'
      ? mutation.skipHydrology === true
      : mutation.type === 'world:batch'
        ? !mutation.mutations.some((m) => m.type === 'terrain:recomputeHydrology') &&
          mutation.mutations.some((m) => m.type === 'terrain:modify') &&
          mutation.mutations.every(
            (m) => m.type !== 'terrain:modify' || m.skipHydrology === true,
          )
        : false;

  // Rebuild RenderScene once at the end and sync materialized realm polygons back to document
  const willSyncRealms =
    ctx.needsRealmMaterialize && (!skipHydrology || hasNonTerrainRealmMut);
  const scene = buildRenderScene(nextDoc, {
    skipHydrology,
    skipDocMemo: willSyncRealms,
  });
  if (willSyncRealms) {
    syncMaterializedRealmsToDocument(nextDoc, scene);
    invalidateRenderSceneCache(nextDoc);
  }

  const summary =
    options?.summary ??
    (mutation.type === 'world:batch' ? mutation.summary : undefined) ??
    summarizeMutation(mutation);

  const era =
    options?.era ??
    (mutation.type === 'world:batch' ? mutation.era : undefined);

  const logEntry: WorldEventLogEntry = {
    id: nextUniqueId(
      'evt',
      nextDoc.timeline.eventLog.map((e) => e.id),
    ),
    timestamp,
    snapshotId: nextDoc.timeline.activeSnapshotId,
    summary,
    mutation: deepClone(mutation),
  };
  if (era !== undefined) logEntry.era = era;
  if (options?.actor !== undefined) logEntry.actor = options.actor;

  const didMutate =
    ctx.changedLayers.size > 0 ||
    ctx.affectedEntityIds.size > 0 ||
    mutList.some((m) => m.type === 'meta:update' || m.type === 'scale:update');

  if (options?.recordLog !== false && didMutate) {
    nextDoc.timeline.eventLog = [...nextDoc.timeline.eventLog, logEntry];
  }

  return {
    document: nextDoc,
    scene,
    changedLayers: Array.from(ctx.changedLayers),
    affectedEntityIds: Array.from(ctx.affectedEntityIds),
    logEntry,
  };
}
