import type { MapDocumentV1, RegionKind, RenderScene } from '../../schema';
import { assembleMultiPolygon, dist, extractBoundaryRings } from '../geometry';
import type { LocatedSite } from './territory';

const kinds: Partial<Record<LocatedSite['kind'], RegionKind>> = {
  mountain: 'mountain_range', hill: 'region', plateau: 'region', basin: 'region',
  forest: 'forest', tropical_forest: 'forest', taiga: 'forest', farmland: 'plains',
  desert: 'desert', wetland: 'swamp', tundra: 'tundra', snow: 'tundra', plains: 'plains',
  island: 'island_chain', peninsula: 'region', lake: 'sea', sea: 'sea', river: 'region',
};

/** Keep the supplied label point, even where the label lies between islands.
 * Use the mesh for a local search area, not a fabricated political boundary. */
export function placeRegions(doc: MapDocumentV1, scene: RenderScene, sites: LocatedSite[]) {
  const side = Math.min(scene.width, scene.height);
  for (const s of sites) {
    const kind = kinds[s.kind];
    if (!kind) continue;
    const reach = side * (s.kind === 'lake' ? 0.045 : kind === 'island_chain' ? 0.11 : 0.075);
    const ids: number[] = [];
    for (const c of scene.cells) {
      if (dist(s.position, c.center) > reach) continue;
      if (s.kind === 'lake' ? c.isLake : kind === 'sea' ? !c.isLand && !c.isLake :
          c.isLand && !c.isLake && (s.kind !== 'snow' || c.biome === 'snow')) ids.push(c.cellId);
    }
    if (!ids.length) continue;
    const rings = extractBoundaryRings(ids, scene.mesh.cellPolygons);
    const coordinates = assembleMultiPolygon(rings.outerRings, rings.holeRings);
    if (!coordinates.length) continue;
    doc.layers.regions.push({
      id: 'region_' + doc.layers.regions.length, name: s.name, kind, labelAnchor: s.position,
      geometry: { type: 'MultiPolygon', coordinates }, summary: s.summary, source: 'manual',
    });
  }
}
