import { fitWatercourses } from './watercourses';
import { distanceToPolyline } from '../geometry';
import { fitShores } from './shores';
import type { EraPresetId, GeneratorParams, ThemeId, Vec2, SettlementKind } from '../../schema';
import { generateDocument, sculptGeographyFromFeatures, type SculptElevationAnchor } from '../world/documentBuilder';
import { buildRenderScene } from '../world/sceneBuilder';
import { syncMaterializedRealmsToDocument } from '../world/realmsAndProvinces';
import { isSettlement } from './terrain';
import { placeSkySites } from './sky';
import { placeRegions } from './regions';
import { placeCivilizations } from './territory';
import type { ReconstructionPlan, TerrainRaster } from './types';

export interface RebuildOptions {
  seed: string;
  eraPreset?: EraPresetId;
  themeId?: ThemeId;
  params?: Partial<GeneratorParams>;
  raster?: TerrainRaster;
}

/** A replacement world, never a merge into the random seed's administrative layers. */
export function rebuildGeography(plan: ReconstructionPlan, options: RebuildOptions) {
  const { raster, params } = options;
  if (!plan.sites.length) throw new Error('缺少可用坐标，请导入带位置的世界书或坐标文件');
  const aspect = raster ? raster.width / raster.height : plan.aspect ?? 1.6;
  if (!Number.isFinite(aspect) || aspect < 0.125 || aspect > 8) throw new Error('画布比例超出范围');
  const width = Math.min(1600, 1600 * aspect), height = width / aspect;
  const blank = generateDocument(options.seed, {
    ...params, template: 'blank-ocean', seaLevel: 0.45,
    cellCount: Math.max(raster ? 14200 : 6500, params?.cellCount ?? 0),
  }, { title: raster ? '联合重建地图' : '坐标重建地图', eraPreset: options.eraPreset,
    themeId: options.themeId });
  Object.assign(blank.coordinateSystem, { width, height });
  blank.view.viewport.center = [width / 2, height / 2];
  blank.view.layerVisibility.contours = true;
  const located = plan.sites.map(s => ({ ...s, position: [s.nx * width, s.ny * height] as Vec2 }));
  const sites=located.filter(s=>!s.sky);
  const elevationAnchors: SculptElevationAnchor[] = [];
  const settlementSites: { kind: SettlementKind; position: Vec2 }[] = [];
  for (const site of sites) {
    const { kind, position, name } = site;
    if (isSettlement(kind)) settlementSites.push({ kind, position });
    if (kind === 'mountain' || kind === 'hill' || kind === 'plateau' || kind === 'basin') {
      elevationAnchors.push({ name, kind, position, radius: Math.min(width, height) * 0.115, intensity: 0.84 });
    }
  }
  const { document, scene } = sculptGeographyFromFeatures(blank, buildRenderScene(blank), {
    baseLandFill: true, settlementSites, elevationAnchors,
    reconstruction: { sites, raster, preferredPairs: plan.preferredPairs },
    scaleOverride: plan.widthKm ? { units: 'km', unitsPerLogicalUnit: plan.widthKm / width } : undefined,
  });
  placeCivilizations(document, scene, sites);
  placeRegions(document, scene, sites);
  placeSkySites(document,located,plan.preferredPairs);
  // Preserve source constraints for inspection and round trips. Raw books,
  // file paths, pixels and in-memory masks never enter project JSON.
  const fitted=fitShores(document,scene,sites,raster);
  document.extensions['wms.reconstruction'] = {
    version: 1, source: raster ? 'map' : 'coordinates', inferredBorders: true,
    ...(fitted.detail.bays.length || fitted.detail.lakes.length ? {shores:fitted.detail}:{}),
    anchors: plan.sites.map(({ name, kind, realm, parentName, nx, ny, waterfront }) =>
      ({ name, kind, realm, parentName, nx, ny, waterfront })),
  };
  document.extensionsUsed.push('wms.reconstruction');
  const coastal=buildRenderScene(document);
  // Check the actual polygon result, including failed or intersecting cuts.
  for (const [name, mouth] of fitted.outlets) {
    if (!coastal.landmasses.some(c => distanceToPolyline(mouth, c.points) < 1e-6)) {
      fitted.outlets.delete(name);
      fitted.unresolved.push(name);
    }
  }
  fitWatercourses(document,coastal,fitted,plan);
  if (fitted.unresolved.length) document.extensions['wms.reconstruction'].unresolvedWater = [...new Set(fitted.unresolved)];
  const resolved = buildRenderScene(document);
  syncMaterializedRealmsToDocument(document, resolved);
  return { document, scene: resolved };
}
