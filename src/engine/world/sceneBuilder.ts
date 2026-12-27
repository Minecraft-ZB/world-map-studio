import { readShores, surveyedShores } from '../reconstruction/shores';
import { resolveAllStreetLayoutsByLayer } from '../streetLayoutRef';
import { alignDisplay } from '../atlas/display';
import { editedRivers, CHANNEL_KEY } from '../atlas/features';
import { metersToNormalizedElevation } from '../elevationScale';
import { reliefAt,refineTerrain } from '../atlas/relief';
import { getWindow, windowMesh } from '../atlas/terrain';
import { buildMetroAreas } from './metroAreas';
/**
 * World Map Studio — Stage 6: Labels, Layered Revision Caching & Immutable RenderScene Assembly
 *
 * Pure TypeScript, zero DOM / React dependencies, 100% deterministic.
 */

import { STREET_LAYOUT_STYLES } from '../../schema/engine-contract';
import type { BoundaryAnchor } from '../../schema/atlas';
import type {
  ElevationContourLevel,
  RenderScene,
  RenderedBiomeCell,
  RenderedCoastline,
  RenderedLabel,
  RenderedProvince,
  RenderedRealm,
  RenderedRiver,
  StreetLayoutScene,
} from '../../schema/engine-contract';
import type {
  BiomeId,
  MapDocumentV1,
  Vec2,
} from '../../schema/types';
import {
  clamp01,
  computeBBox,
  pointInPolygon,
  stripClosingDuplicate,
  scaleUnitToMeters,
} from '../geometry';
import { normalizeContinentTemplate } from '../noise';
import type { PathfindingTerrain } from '../pathfinding';
import { deepClone } from '../utils';
import {
  type BuildRenderSceneOptions,
  type ProceduralRealmStageData,
  resolvedRealmCache,
  geoRevisionCache,
  politicalRevisionCache,
  entityRevisionCache,
  digestFingerprint,
  resolveStageRevision,
  STREET_LAYOUT_EXTENSION_KEY,
  STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY,
  fingerprintCellOverrides,
  fingerprintCustomLakes,
  fingerprintCustomRivers,
  extractCustomGeographyFromDoc,
  fingerprintCustomGeography,
  buildRenderedCustomRivers,
  buildRenderedCustomLakes,getOrBuildMesh,
} from './meshAndElevation';
import {
  fingerprintRealmState,
  fingerprintProvinceState,
  getOrBuildProceduralRealms,
  resolveRenderedRealms,
  resolveRenderedProvinces,
} from './realmsAndProvinces';
import { getOrBuildHydrologyStage } from './hydrologyAndRivers';

let sceneRevisionCounter = 0;

let geoRevisionCounter = 0;

let politicalRevisionCounter = 0;

let entityRevisionCounter = 0;

function fingerprintEntityLayers(doc: MapDocumentV1, streetSignature: string): string {
  const activeZId = doc.view.activeZLayerId ?? 'surface';
  const activeZ = doc.zLayers?.find((z) => z.id === activeZId) ?? null;
  return JSON.stringify({
    settlements: doc.layers.settlements,
    routes: doc.layers.routes,
    annotations: doc.layers.annotations,
    regions: doc.layers.regions,
    activeZLayer: activeZ
      ? {
          id: activeZ.id,
          settlements: activeZ.settlements ?? [],
          routes: activeZ.routes ?? [],
          annotations: activeZ.annotations ?? [],
        }
      : null,
    streetSignature,
  });
}

export function isValidStreetLayoutRecord(raw: unknown): raw is StreetLayoutScene {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return false;
  }
  const rec = raw as Record<string, unknown>;
  return (
    typeof rec.settlementKind === 'string' &&
    STREET_LAYOUT_STYLES.some(style=>style===rec.style) &&
    Array.isArray(rec.waterFeatures) &&
    Array.isArray(rec.streets) &&
    Array.isArray(rec.blocks)
  );
}

function normalizeExtractedStreetLayout(raw: StreetLayoutScene): StreetLayoutScene {
  const cloned = deepClone(raw);
  // Maintain Contract ① invariant: whenever `walls` has >= 1 ring, `wall` mirrors `walls[0]`.
  if (Array.isArray(cloned.walls)) {
    if (cloned.walls.length > 0 && !cloned.wall) {
      cloned.wall = deepClone(cloned.walls[0]);
    } else if (cloned.walls.length === 0 && cloned.wall) {
      delete cloned.wall;
    }
  }
  return cloned;
}

function extractStreetLayoutFromDoc(
  doc: MapDocumentV1,
): StreetLayoutScene | undefined {
  const raw = doc.extensions?.[STREET_LAYOUT_EXTENSION_KEY];
  if (!isValidStreetLayoutRecord(raw)) {
    return undefined;
  }
  return normalizeExtractedStreetLayout(raw);
}

function extractStreetLayoutsByLayerFromDoc(
  doc: MapDocumentV1,
): Record<string, StreetLayoutScene> | undefined {
  const layers = resolveAllStreetLayoutsByLayer(doc);
  if (!layers) return;
  return Object.fromEntries(Object.entries(layers).map(([id,layout]) => [id, normalizeExtractedStreetLayout(layout)]));
}

function buildRenderedLabels(
  doc: MapDocumentV1,
  renderedRealms: readonly RenderedRealm[],
  renderedProvinces: readonly RenderedProvince[],
): RenderedLabel[] {
  const labels: RenderedLabel[] = [];

  // Realms (highest priority, scaled slightly by territory area)
  const maxArea = renderedRealms.reduce((m, r) => Math.max(m, r.area), 1);
  for (const realm of renderedRealms) {
    if (realm.polygons.length === 0 && realm.cellIds.length === 0) continue;
    const ratio = clamp01(realm.area / maxArea);
    labels.push({
      id: `label_realm_${realm.id}`,
      entityId: realm.id,
      layer: 'realms',
      text: realm.name,
      position: [realm.labelAnchor[0], realm.labelAnchor[1]],
      priority: Math.round(90 + ratio * 10),
      fontSize: Math.round(16 + ratio * 7),
      style: 'realm',
      color: realm.borderColor,
      uppercase: true,
    });
  }

  // Secondary provinces (emerge smoothly at regional / close zoom)
  const maxProvArea = renderedProvinces.reduce((m, p) => Math.max(m, p.area), 1);
  for (const prov of renderedProvinces) {
    if (prov.polygons.length === 0) continue;
    const ratio = clamp01(prov.area / maxProvArea);
    labels.push({
      id: `label_province_${prov.id}`,
      entityId: prov.id,
      layer: 'provinces',
      text: prov.name,
      position: [prov.labelAnchor[0], prov.labelAnchor[1]],
      priority: Math.round(62 + ratio * 8),
      fontSize: Math.round((12.5 + ratio * 2.5) * 2) / 2,
      style: 'province',
      color: prov.borderColor,
    });
  }

  // Settlements
  for (const s of doc.layers.settlements) {
    const isCapital = s.kind === 'capital';
    const isCity = s.kind === 'city' || s.kind === 'airport' || (s.kind === 'port' && s.importance >= 4);
    const style: RenderedLabel['style'] = isCapital
      ? 'capital'
      : isCity
        ? 'city'
        : 'town';
    const priority = isCapital
      ? 86
      : isCity
        ? 68 + s.importance * 2
        : 36 + s.importance * 5;
    const fontSize = isCapital ? 14.5 : isCity ? 12.5 : 11;

    labels.push({
      id: `label_settle_${s.id}`,
      entityId: s.id,
      layer: 'settlements',
      text: s.name,
      position: [s.position[0], s.position[1]],
      priority,
      fontSize,
      style,
    });
  }

  // Geographic regions
  for (const region of doc.layers.regions) {
    labels.push({
      id: `label_region_${region.id}`,
      entityId: region.id,
      layer: 'regions',
      text: region.name,
      position: [region.labelAnchor[0], region.labelAnchor[1]],
      priority: 54,
      fontSize: 13.5,
      style: region.kind === 'sea' ? 'water' : 'region',
      italic: true,
    });
  }

  // Annotations with visible text
  for (const ann of doc.layers.annotations) {
    if (!ann.text || ann.text.trim().length === 0) continue;
    labels.push({
      id: `label_ann_${ann.id}`,
      entityId: ann.id,
      layer: 'annotations',
      text: ann.text,
      position: [ann.position[0], ann.position[1]],
      priority: ann.extensions?.['wms.planRef']?.kind==='station'?85:72,
      stationLabel: ann.extensions?.['wms.planRef']?.kind==='station',
      fontSize: ann.style?.fontSize ?? 12,
      style: 'annotation',
      color: ann.style?.color,
    });
  }

  labels.sort((a, b) => b.priority - a.priority);
  return labels;
}

/* -------------------------------------------------------------------------- */
/* Public Engine Core Functions: buildRenderScene & generateDocument          */
/* -------------------------------------------------------------------------- */

function extractBoundaryAnchorsFromDoc(
  doc: MapDocumentV1,
): BoundaryAnchor[] | undefined {
  const atlasExt = doc.extensions?.['wms.atlas'];
  if (!atlasExt || !Array.isArray(atlasExt.boundaryAnchors)) {
    return undefined;
  }
  const anchors: BoundaryAnchor[] = [];
  for (const item of atlasExt.boundaryAnchors) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Partial<BoundaryAnchor>;
    if (
      typeof rec.id !== 'string' ||
      typeof rec.edge !== 'string' ||
      typeof rec.edgeOffset !== 'number' ||
      !Array.isArray(rec.position) ||
      rec.position.length !== 2 ||
      typeof rec.angleRad !== 'number' ||
      typeof rec.kind !== 'string' ||
      typeof rec.label !== 'string'
    ) {
      continue;
    }
    const anchor: BoundaryAnchor = {
      id: rec.id,
      edge: rec.edge,
      edgeOffset: rec.edgeOffset,
      position: [rec.position[0], rec.position[1]],
      angleRad: rec.angleRad,
      kind: rec.kind,
      label: rec.label,
    };
    if (rec.targetName !== undefined) anchor.targetName = rec.targetName;
    if (rec.parentRouteId !== undefined) anchor.parentRouteId = rec.parentRouteId;
    if (rec.parentEntityId !== undefined) anchor.parentEntityId = rec.parentEntityId;
    anchors.push(anchor);
  }
  return anchors.length > 0 ? anchors : undefined;
}

/**
 * Pure function building a complete headless `RenderScene` from any valid `MapDocumentV1`.
 * Does NOT mutate `doc`. Uses internal dirty-stage caches for fast incremental rebuilds.
 */
export function buildRenderScene(
  doc: MapDocumentV1,
  options?: BuildRenderSceneOptions,
): RenderScene {
  const survey=getWindow(doc);
  if(survey){
    const activeZLayerId=doc.view.activeZLayerId??'surface';
    const streetLayoutsByLayer=extractStreetLayoutsByLayerFromDoc(doc);
    const layout=streetLayoutsByLayer?.[activeZLayerId]??extractStreetLayoutFromDoc(doc);
    const cells=survey.cells.map(c=>{
      const edit=doc.overrides.cells[c.cellId];
      return {...c,realmId:doc.overrides.realmCells[c.cellId]??c.realmId,
        biome:edit?.biome??c.biome,elevation:clamp01((edit?.elevation??c.elevation)+(edit?.elevationDelta??0))};
    });
    const mesh=windowMesh(survey,doc.generator.seed);
    const revision=++sceneRevisionCounter;
    const rivers=editedRivers(doc,survey.rivers);
    const {landmasses,lakes,seaLevel,shallowWaterPolygons,realms,provinces,
      featureSymbols,elevationContours,bathymetry,urbanAreas,reconstructed}=survey;
    const drainage=layout?.waterFeatures.flatMap(w=>w.drainsTo&&w.centerline&&w.riverWidths?
      [{id:w.id,points:w.centerline,widths:w.riverWidths,flow:0}]:[])??[];
    const terrain=refineTerrain(survey,mesh,cells,drainage.length?[...rivers,...drainage]:rivers,layout);
    const streetLayout=layout && {...layout,projection:doc.view.cityProjection??layout.projection,
      microContours:terrain?.contours??layout.microContours,surveyedRelief:terrain?.grid,surveyedTerrain:survey.airborne?undefined:cells};
    const areas=alignDisplay(doc,survey,streetLayout,rivers,urbanAreas);
    if(streetLayout && streetLayoutsByLayer?.[activeZLayerId])streetLayoutsByLayer[activeZLayerId]=streetLayout;
    const {regions,settlements,routes,annotations}=doc.layers;
    const labels=buildRenderedLabels(doc,streetLayout?[]:realms,streetLayout?[]:provinces);
    return {mesh,width:mesh.width,height:mesh.height,seed:mesh.seed,revision,seaLevel,cells,
      landmasses,lakes,rivers,shallowWaterPolygons,featureSymbols,realms,provinces,elevationContours:terrain?.contours??elevationContours,
      relief:terrain?.grid,bathymetry,reconstructed,urbanAreas:streetLayout?undefined:areas,activeZLayerId,
      regions,settlements,routes,annotations,labels,streetLayout,streetLayoutsByLayer,
      surveyedWindow:true,boundaryAnchors:extractBoundaryAnchorsFromDoc(doc)};
  }
  const skipHydrology = options?.skipHydrology === true;
  const hydro = getOrBuildHydrologyStage(doc, options);
  const { mesh } = hydro;
  const { seed, params } = doc.generator;
  const safeTemplate = normalizeContinentTemplate(params.template);

  const cellOvSig = fingerprintCellOverrides(doc.overrides.cells);
  const customGeo = extractCustomGeographyFromDoc(doc);
  const customLakesSig = fingerprintCustomLakes(customGeo?.lakes);
  const customRiversSig = fingerprintCustomRivers(customGeo?.rivers);
  const baseHydroPrefix = `${seed}|${mesh.width}|${mesh.height}|${mesh.cellCount}|${safeTemplate}|${params.roughness.toFixed(4)}|${params.seaLevel.toFixed(4)}|${params.moisture.toFixed(4)}|${params.hydrologyModel ?? "classic"}|none`;
  const hydroPrefix = `${seed}|${mesh.width}|${mesh.height}|${mesh.cellCount}|${safeTemplate}|${params.roughness.toFixed(4)}|${params.seaLevel.toFixed(4)}|${params.moisture.toFixed(4)}|${params.hydrologyModel ?? "classic"}|${cellOvSig}|cl=${customLakesSig}|cr=${customRiversSig}${skipHydrology ? '|fast' : ''}`;

  // Anchor procedural realms to un-overridden base hydrology so local terrain brush edits
  // never trigger distant political border reshuffles across untouched regions of the map.
  let procRealms: ProceduralRealmStageData;
  if (doc.layers.realms.length === 0 || params.realmCount === 0) {
    procRealms = {
      cellRealmIdx: new Int32Array(mesh.cellCount).fill(-1),
      capitalCells: new Int32Array(0),
      actualCount: 0,
    };
  } else {
    const baseHydro =
      cellOvSig === 'none' && !skipHydrology
        ? hydro
        : getOrBuildHydrologyStage(
            {
              ...doc,
              overrides: {
                format: 'engine-delta/v1',
                cells: {},
                realmCells: {},
              },
            },
            { skipHydrology: false },
          );
    procRealms = getOrBuildProceduralRealms(
      baseHydro,
      seed,
      params.realmCount,
      baseHydroPrefix,
    );
  }

  const hasBackdropFlag = doc.view.backdrop ? 1 : 0;
  const resolvedKey = `${hydroPrefix}|bd=${hasBackdropFlag}|rc=${params.realmCount}|${fingerprintRealmState(doc.overrides.realmCells, doc.layers.realms)}`;
  let resolved = skipHydrology ? undefined : resolvedRealmCache.get(resolvedKey);
  if (!resolved) {
    resolved = resolveRenderedRealms(doc, hydro, procRealms);
    if (!skipHydrology) {
      resolvedRealmCache.set(resolvedKey, resolved);
    }
  }
  const { cellRealmIds, renderedRealms } = resolved;

  const n = mesh.cellCount;
  const cells: RenderedBiomeCell[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const cell: RenderedBiomeCell = {
      cellId: i,
      polygon: mesh.cellPolygons[i],
      center: mesh.cellCenters[i],
      elevation: hydro.elevation[i],
      moisture: hydro.moisture[i],
      temperature: hydro.temperature[i],
      isLand: hydro.isLand[i] === 1,
      isLake: hydro.isLake[i] === 1,
      biome: hydro.biomes[i],
      realmId: cellRealmIds[i],
    };
    const depthNorm = hydro.waterDepthNormalized[i];
    if (depthNorm >= 0) {
      cell.waterDepthNormalized = depthNorm;
      cell.waterDepthMeters = hydro.waterDepthMeters[i];
      cell.bathymetryZone = hydro.bathymetryZones[i];
    }
    cells[i] = cell;
  }

  const renderedProvinces = resolveRenderedProvinces(doc, renderedRealms);
  const activeZLayerId = doc.view.activeZLayerId ?? 'surface';
  const streetLayoutsByLayer = extractStreetLayoutsByLayerFromDoc(doc);
  const streetLayout =
    (streetLayoutsByLayer && streetLayoutsByLayer[activeZLayerId]
      ? streetLayoutsByLayer[activeZLayerId]
      : undefined) ?? extractStreetLayoutFromDoc(doc);
  if (streetLayout && doc.view.cityProjection) {
    streetLayout.projection = doc.view.cityProjection;
    if (streetLayoutsByLayer?.[activeZLayerId]) streetLayoutsByLayer[activeZLayerId] = streetLayout;
  }
  const labels = buildRenderedLabels(doc, renderedRealms, renderedProvinces);
  const boundaryAnchors = extractBoundaryAnchorsFromDoc(doc);
  const customGeoSig = fingerprintCustomGeography(customGeo);
  sceneRevisionCounter += 1;

  const provinceSig = fingerprintProvinceState(doc.layers.provinces);
  const politicalKey = `${resolvedKey}|${provinceSig}`;

  const reconstructed = doc.extensions['wms.reconstruction']?.version === 1;
  const detail=readShores(doc);
  const fitted=surveyedShores(hydro.landmasses,hydro.lakes,detail);
  const geoBaseKey = (customGeoSig ? `${hydroPrefix}|cg=${customGeoSig}` : hydroPrefix) +
    (reconstructed ? '|source'+JSON.stringify(detail??null) : '')+JSON.stringify(doc.extensions[CHANNEL_KEY]??null);
  // Fingerprint once per rebuild. The same data affects both the geography and entity layers.
  const streetSignature = streetLayout || streetLayoutsByLayer
    ? digestFingerprint(JSON.stringify([doc.extensions[STREET_LAYOUT_EXTENSION_KEY],
        doc.extensions[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY],doc.view.cityProjection])) : '';
  const geographyRevision = resolveStageRevision(
    geoRevisionCache,
    digestFingerprint(
      streetLayout || streetLayoutsByLayer
        ? `${geoBaseKey}|z=${activeZLayerId}|sl=${streetSignature}`
        : geoBaseKey,
    ),
    () => {
      geoRevisionCounter += 1;
      return geoRevisionCounter;
    },
  );
  const politicalRevision = resolveStageRevision(
    politicalRevisionCache,
    digestFingerprint(politicalKey),
    () => {
      politicalRevisionCounter += 1;
      return politicalRevisionCounter;
    },
  );
  const entityRevision = resolveStageRevision(
    entityRevisionCache,
    digestFingerprint(
      `${politicalKey}|${fingerprintEntityLayers(doc, streetSignature)}|z=${activeZLayerId}|ba=${boundaryAnchors ? boundaryAnchors.length : 0}`,
    ),
    () => {
      entityRevisionCounter += 1;
      return entityRevisionCounter;
    },
  );

  const proceduralRivers: RenderedRiver[] = streetLayout
    ? []
    : hydro.rivers.map((r) => ({
        ...r,
        // Drainage is synthesized. A generated river name is not part of the source.
        ...(reconstructed ? { name: undefined } : {}),
        points: r.points.map((p) => [p[0], p[1]] as Vec2),
        widths: [...r.widths],
      }));
  const proceduralLakes: RenderedCoastline[] = fitted.lakes.map((c) => ({
    ...c,
    points: c.points.map((p) => [p[0], p[1]] as Vec2),
    bbox: [...c.bbox] as [number, number, number, number],
  }));

  // When `!skipHydrology`, `hydro.lakes` already contains all boolean-merged smooth procedural + custom lakes.
  // Only append missing custom lakes during fast `skipHydrology` drag previews.
  const mergedLakes: RenderedCoastline[] =
    !streetLayout && skipHydrology && customGeo?.lakes && customGeo.lakes.length > 0
      ? [
          ...proceduralLakes,
          ...buildRenderedCustomLakes(
            customGeo.lakes,
            mesh.width,
            mesh.height,
            new Set(proceduralLakes.map((l) => l.id)),
          ),
        ]
      : proceduralLakes;

  const mergedRivers: RenderedRiver[] =
    !streetLayout && customGeo?.rivers && customGeo.rivers.length > 0
      ? [
          ...proceduralRivers,
          ...buildRenderedCustomRivers(
            customGeo.rivers,
            mesh.width,
            mesh.height,
            new Set(proceduralRivers.map((r) => r.id)),
            {
              mesh,
              flux: hydro.flux,
              landmasses: fitted.land,
              lakes: mergedLakes,
            },
          ),
        ]
      : proceduralRivers;

  const elevationContours: ElevationContourLevel[] = streetLayout
    ? []
    : hydro.elevationContours.map((lvl) => ({
        elevationMeters: lvl.elevationMeters,
        normalizedElevation: lvl.normalizedElevation,
        isIndex: lvl.isIndex,
        polylines: lvl.polylines.map((line) =>
          line.map((pt) => [pt[0], pt[1]] as Vec2),
        ),
        labelAnchors: lvl.labelAnchors.map((a) => ({
          position: [a.position[0], a.position[1]] as Vec2,
          angle: a.angle,
          text: a.text,
        })),
        ...(lvl.downhillHachures
          ? {
              downhillHachures: lvl.downhillHachures.map((h) => ({
                position: [h.position[0], h.position[1]] as Vec2,
                downhillAngle: h.downhillAngle,
              })),
            }
          : {}),
      }));

  const scene: RenderScene = {
    ...(!streetLayout && doc.view.eraPreset==='modern' && doc.generator.params.modernExtent?
      {urbanAreas:buildMetroAreas(doc.layers.settlements,doc.generator.seed,
        doc.coordinateSystem.scale.unitsPerLogicalUnit*scaleUnitToMeters(doc.coordinateSystem.scale.units),
        fitted.land,mergedLakes,editedRivers(doc,mergedRivers))}:{}),
    ...(reconstructed ? { reconstructed } : {}),
    width: mesh.width,
    height: mesh.height,
    seed,
    seaLevel: hydro.seaLevel,
    revision: sceneRevisionCounter,
    geographyRevision,
    politicalRevision,
    entityRevision,
    mesh,
    cells,
    landmasses: fitted.land.map((c) => ({
      ...c,
      points: c.points.map((p) => [p[0], p[1]] as Vec2),
      bbox: [...c.bbox] as [number, number, number, number],
    })),
    lakes: mergedLakes,
    shallowWaterPolygons: hydro.shallowWaterPolygons.map((ring) =>
      ring.map((p) => [p[0], p[1]] as Vec2),
    ),
    rivers: editedRivers(doc,mergedRivers),
    featureSymbols: streetLayout
      ? []
      : hydro.featureSymbols.map((f) => ({
          ...f,
          position: [f.position[0], f.position[1]] as Vec2,
        })),
    realms: renderedRealms.map((r) => ({
      ...r,
      labelAnchor: [r.labelAnchor[0], r.labelAnchor[1]] as Vec2,
      polygons: r.polygons.map((poly) =>
        poly.map((ring) => ring.map((pt) => [pt[0], pt[1]] as Vec2)),
      ),
      borderSegments: r.borderSegments.map((seg) =>
        seg.map((pt) => [pt[0], pt[1]] as Vec2),
      ),
      cellIds: [...r.cellIds],
    })),
    provinces: renderedProvinces.map((p) => ({
      ...p,
      labelAnchor: [p.labelAnchor[0], p.labelAnchor[1]] as Vec2,
      polygons: p.polygons.map((poly) =>
        poly.map((ring) => ring.map((pt) => [pt[0], pt[1]] as Vec2)),
      ),
    })),
    regions: deepClone(doc.layers.regions),
    settlements: deepClone(doc.layers.settlements),
    routes: deepClone(doc.layers.routes),
    annotations: deepClone(doc.layers.annotations),
    labels,
    bathymetry: {
      maxDepthMeters: hydro.bathymetry.maxDepthMeters,
      zoneThresholds: [...hydro.bathymetry.zoneThresholds],
      contourSegments: hydro.bathymetry.contourSegments?.map((lvl) => ({
        level: lvl.level,
        depthMeters: lvl.depthMeters,
        segments: lvl.segments.map(
          ([a, b]) =>
            [
              [a[0], a[1]],
              [b[0], b[1]],
            ] as [Vec2, Vec2],
        ),
      })),
    },
    elevationContours,
    hasSculptedTerrain: Boolean(customGeo?.hasSculptedTerrain),
    activeZLayerId,
  };

  if (boundaryAnchors !== undefined) {
    scene.boundaryAnchors = boundaryAnchors;
  }
  if (streetLayout !== undefined) {
    scene.streetLayout = streetLayout;
  }
  if (streetLayoutsByLayer !== undefined) {
    scene.streetLayoutsByLayer = streetLayoutsByLayer;
  }

  return scene;
}

/**
 * Helper exported for mutations needing live terrain access (e.g. route autoPath).
 */
export function getPathfindingTerrainForDocument(
  doc: MapDocumentV1,
): PathfindingTerrain {
  if(getWindow(doc)){
    const s=buildRenderScene(doc);
    // Route finding needs more than one candidate even inside a single parent cell.
    // Use a dedicated sampling mesh, keeping all editable cell IDs unchanged.
    const grid=s.relief;
    const mesh=grid?getOrBuildMesh(s.width,s.height,Math.max(s.cells.length,3000),s.seed+'::relief'):s.mesh;
    const samples=mesh.cellCenters.map(([x,y])=>s.cells[Math.max(0,s.mesh.findCell(x,y))]);
    return {mesh,elevation:Float64Array.from(samples,(c,i)=>c.isLand&&grid?
        metersToNormalizedElevation(reliefAt(grid,...mesh.cellCenters[i]),s.seaLevel):c.elevation),
      isLand:Uint8Array.from(samples,c=>+c.isLand),isLake:Uint8Array.from(samples,c=>+c.isLake),
      isShallow:Uint8Array.from(samples,c=>+(c.bathymetryZone==='shoal')),
      biomes:samples.map(c=>c.biome),seaLevel:s.seaLevel,rivers:s.rivers,
      metersPerUnit:doc.coordinateSystem.scale.unitsPerLogicalUnit*scaleUnitToMeters(doc.coordinateSystem.scale.units),
      landPolygons:s.landmasses.map(c=>c.points),lakePolygons:s.lakes.map(c=>c.points)};
  }
  const hydro = getOrBuildHydrologyStage(doc);
  const customGeo = extractCustomGeographyFromDoc(doc);
  const fitted=surveyedShores(hydro.landmasses,hydro.lakes,readShores(doc));
  const landPolygons = fitted.land
    .filter((lm) => !lm.isLake && lm.points.length >= 3)
    .map((lm) => stripClosingDuplicate(lm.points));
  const lakePolygons: Vec2[][] = fitted.lakes
    .filter((lk) => lk.points.length >= 3)
    .map((lk) => stripClosingDuplicate(lk.points));

  let isLand = hydro.isLand;
  let isLake = hydro.isLake;
  let biomes: readonly BiomeId[] = hydro.biomes;

  if (customGeo?.lakes && customGeo.lakes.length > 0) {
    isLand = new Uint8Array(hydro.isLand);
    isLake = new Uint8Array(hydro.isLake);
    const mutableBiomes = [...hydro.biomes];

    const customRings: Array<{ ring: Vec2[]; bbox: [number, number, number, number] }> = [];
    for (let i = 0; i < customGeo.lakes.length; i += 1) {
      const cl = customGeo.lakes[i];
      if (!cl.polygon || cl.polygon.length < 3) continue;
      const open = stripClosingDuplicate(cl.polygon);
      if (open.length < 3) continue;
      lakePolygons.push(open);
      customRings.push({ ring: open, bbox: computeBBox(open) });
    }

    // Also include rendered smoothed custom lake rings so both raw and rendered rings are respected
    const renderedCustom = buildRenderedCustomLakes(
      customGeo.lakes,
      hydro.mesh.width,
      hydro.mesh.height,
      new Set<string>(),
    );
    for (let i = 0; i < renderedCustom.length; i += 1) {
      const open = stripClosingDuplicate(renderedCustom[i].points);
      if (open.length >= 3) {
        lakePolygons.push(open);
        customRings.push({ ring: open, bbox: computeBBox(open) });
      }
    }

    const n = hydro.mesh.cellCount;
    for (let i = 0; i < n; i += 1) {
      const px = hydro.mesh.points[i * 2];
      const py = hydro.mesh.points[i * 2 + 1];
      for (let k = 0; k < customRings.length; k += 1) {
        const bb = customRings[k].bbox;
        if (px < bb[0] || px > bb[2] || py < bb[1] || py > bb[3]) continue;
        if (pointInPolygon([px, py], customRings[k].ring)) {
          isLand[i] = 0;
          isLake[i] = 1;
          mutableBiomes[i] = 'lake';
          break;
        }
      }
    }
    biomes = mutableBiomes;
  }

  return {
    mesh: hydro.mesh,
    elevation: hydro.elevation,
    isLand,
    isLake,
    isShallow: hydro.isShallow,
    biomes,
    seaLevel: hydro.seaLevel,
    rivers: editedRivers(doc,[...hydro.rivers]),
    metersPerUnit: doc.coordinateSystem.scale.unitsPerLogicalUnit * scaleUnitToMeters(doc.coordinateSystem.scale.units),
    landPolygons,
    lakePolygons,
  };
}

/**
 * Helper exported for verifying ring cleanliness if needed.
 */
export function getCoastlineVertexCount(ring: readonly Vec2[]): number {
  return stripClosingDuplicate(ring).length;
}
