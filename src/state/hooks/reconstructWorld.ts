import { deepClone } from '../../engine';
import { rebuildGeography, type RebuildOptions } from '../../engine/reconstruction/rebuild';
import type { ReconstructionPlan } from '../../engine/reconstruction/types';
import { validateDocument } from '../../schema';
import { updateTerrainRoutes } from './terrainRoutes';

/** Finalize only after the land, owners and settlement coordinates agree. */
export function reconstructWorld(plan: ReconstructionPlan, options: RebuildOptions) {
  const rebuilt = rebuildGeography(plan, options);
  const network = updateTerrainRoutes(rebuilt.document, rebuilt.scene, plan.preferredPairs);
  const { document, scene }=network;
  // Text hints also include itineraries through landscape features and room names.
  // Only pairs resolved to two actual stops are transport service conflicts.
  const unserved=network.unserved.filter(p=>p.reason!=='unknown_endpoint');
  document.meta.tags = [options.raster ? 'map-reconstruction' : 'coordinate-reconstruction'];
  document.meta.description = (options.raster ? '依据原图识别海陆与冰雪。' : '依据坐标拟合地形。') +
    '边界由政权、地名归属和地势推算。未提供归属的独立地点保留为空。';
  const pending=document.extensions['wms.reconstruction']?.unresolvedWater;
  if (Array.isArray(pending) && pending.length) document.meta.description+=' 待核对水岸位置 · '+pending.join('、')+'。';
  if (unserved.length) {
    document.meta.description+=' 有 '+unserved.length+' 条指定陆路未连通。';
  }
  document.timeline.base.state = deepClone({ overrides: document.overrides, layers: document.layers,
    zLayers:document.zLayers,verticalPortals:document.verticalPortals });
  const result = validateDocument(document);
  if (!result.ok) throw new Error('地图校验失败 · ' + result.errors[0]?.message);
  return { document, scene, unserved };
}
