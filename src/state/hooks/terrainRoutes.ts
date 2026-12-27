import { applyMutation, buildRenderScene, planSmartRoadNetwork } from '../../engine';
import type { PreferredRoadPair } from '../../engine';
import type { MapDocumentV1, RenderScene, RoadDensityTier, SingleWorldMutation } from '../../schema';

/** Rebuild after the final terrain and all settlement mutations are available.
 * A protected illustration keeps its existing routes and only fills omissions. */
export function updateTerrainRoutes(
  doc: MapDocumentV1,
  scene: RenderScene,
  preferredPairs: PreferredRoadPair[] = [],
  density: RoadDensityTier = doc.generator.params.roadDensity ?? 'standard',
  protectArtwork = false,
) {
  const routes = protectArtwork ? doc.layers.routes : doc.layers.routes.filter(r => r.source === 'manual');
  let document = { ...doc, layers: { ...doc.layers, routes } };
  const plan = planSmartRoadNetwork(document, scene, {
    density, preferredPairs, eraPreset: document.view.eraPreset ?? 'fantasy',
  });
  const mutations: SingleWorldMutation[] = plan.routesToCreate.map(route => ({ type: 'route:create', route }));
  for (let i = 0; i < mutations.length; i += 200) {
    document = applyMutation(document, {
      type: 'world:batch', mutations: mutations.slice(i, i + 200), summary: '按地形更新自动路线',
    }, { actor: 'user', recordLog: false }).document;
  }
  return { document, scene: buildRenderScene(document), added: mutations.length, unserved:plan.unserved ?? [] };
}
