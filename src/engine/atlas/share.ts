import { readShores } from '../reconstruction/shores';
import {
  buildDefaultTimeline, stripUnknownSheetFields, type AtlasManifest, type BoundaryAnchor, type CustomGeographyExtension,
  type ExtensionMap, type MapDocumentV1, type StreetLayoutScene,
} from '../../schema';
import { buildRenderScene } from '../world/sceneBuilder';
import { alignDisplay } from './display';
import { CHANNEL_KEY, editedRivers, features, layersOf, mainLayout } from './features';
import { getWindow, WINDOW_KEY } from './terrain';

type Sheets = Record<string, MapDocumentV1>;

// Only live rendering / positioning data crosses the share boundary. A plugin
// may store a complete archive or undo stack under any other namespace.
const entityKeys: Record<string, string[]> = {
  'wms.planRef': ['city', 'batch', 'item', 'kind', 'layerId','runways','cityId'],
  'wms.airService': ['cityId','runways'],
  'wms.landmark': ['landmarkId', 'category', 'size', 'tierId'],
  'wms.tierMeta': ['shortCode', 'stackMode', 'radiusRatio'],
  'wms.premises': ['capacity'],
  'wms.customGeometry': ['enabled'],
  'wms.freeCanvas': ['enabled'],
  'wms.skySite': ['shapeSeed','areaKm2','altitudeM','ruined','drifting','satellites','alias'],
  'wms.routing': ['roadTier','span'],
  'wms.parentRoute': ['parentId','id','from','to','fromId','toId'],
};

function cleanEntity(entity: { extensions?: ExtensionMap }) {
  if (!entity.extensions) return;
  const old = entity.extensions;
  entity.extensions = {};
  for (const [key, fields] of Object.entries(entityKeys)) {
    if (old[key]) entity.extensions[key] = Object.fromEntries(
      fields.filter(k => Object.hasOwn(old[key], k)).map(k => [k, old[key][k]]));
  }
}

function currentLayers(doc: Omit<MapDocumentV1, 'timeline'>) {
  for (const group of [doc.layers, ...doc.zLayers ?? []]) {
    for (const item of [...group.settlements ?? [], ...group.routes ?? [], ...group.annotations ?? []]) cleanEntity(item);
  }
  for (const item of [...doc.layers.realms,...doc.layers.provinces ?? [], ...doc.layers.regions,
    ...doc.zLayers ?? [], ...doc.verticalPortals ?? []]) cleanEntity(item);
  const assets = doc.assets;
  doc.assets = {};
  for (const { backdrop } of [doc.view, ...doc.zLayers ?? []]) {
    if (!backdrop) continue;
    delete backdrop.previewUrl;
    delete backdrop.tilePyramid;
    const file = assets[backdrop.assetId];
    if (file && file.hash === backdrop.hash) {
      delete file.filename;
      delete file.tilePyramid;
      doc.assets[backdrop.assetId] = file;
    }
  }
}

// Layouts live in an extensible JSON object. Only forward the current drawing
// fields, never an old generator's backup, input log or render cache.
const layoutFields = new Set<string>([
  'airports','districtFrame','metropolis','structure','cityModel','island','eraPreset','precincts',
  'urbanBoundary','stationYards','projection','settlementKind','style','groundTint','morphology',
  'metersPerUnit','fineBuildingSeed','cityScale','prosperity','wall','walls','waterFeatures','streets',
  'blocks','suburbZones','districtLabels','marketStalls','trees','tierMeta','landmarks','verticalLinks',
  'microContours','coreCenter',
] satisfies (keyof StreetLayoutScene)[]);

function rebaseSurvey(doc: MapDocumentV1) {
  const survey = getWindow(doc);
  const layouts = new Set<StreetLayoutScene>(Object.values(layersOf(doc) ?? {}));
  const base = mainLayout(doc);
  if (base) layouts.add(base);
  for (const l of layouts) {
    for (const st of l.streets) if (st.generatedName !== st.name) delete st.generatedName;
    if (l.structure) {
      l.structure.lostSpanCount ??= l.structure.lost.filter(r => r.elevated).length;
      l.structure.lost = [];
    }
    for (const key of Object.keys(l)) if (!layoutFields.has(key)) Reflect.deleteProperty(l,key);
  }
  const geo = doc.extensions['wms.geography'] as CustomGeographyExtension | undefined;
  if (geo) {
    for (const key of Object.keys(geo)) if (!['rivers','lakes','hasSculptedTerrain'].includes(key))
      Reflect.deleteProperty(geo,key);
  }
  const channels = doc.extensions[CHANNEL_KEY];
  if (survey) {
    // Retired features are currently suppressed at draw time. Bake precisely
    // that display into the copy before discarding the original/cuts/retired.
    const rivers = editedRivers(doc, survey.rivers);
    const areas = survey.urbanAreas;
    if (!layouts.size) survey.urbanAreas = alignDisplay(doc, survey, undefined, rivers, areas);
    for (const l of layouts) survey.urbanAreas = alignDisplay(doc, survey, l, rivers, areas);
    survey.rivers = rivers;
    survey.riverHosts = Object.fromEntries(rivers.map(r => [r.id, survey.riverHosts?.[r.id] ?? r.id]));
    if (geo) delete geo.rivers;
    delete doc.extensions[CHANNEL_KEY];
    const legacy = !survey.bindings || survey.bindings.legacy;
    survey.bindings = { original: features(doc, rivers), pinned: true, legacy };
    delete survey.generatedRevision;
    const keys = new Set(['version','frame','sourceSeed','parentRevision','parentCells','neighbors','sites',
      'realms','provinces','airborne','bindings','substrate','riverHosts','seaLevel','cells','landmasses',
      'lakes','rivers','shallowWaterPolygons','elevationContours','bathymetry','featureSymbols','reconstructed','urbanAreas']);
    for (const key of Object.keys(survey)) if (!keys.has(key)) Reflect.deleteProperty(survey,key);
  } else if (channels) {
    // World rivers can also be procedural. Keep a positive list of surviving
    // channels so deleting a suppression record cannot bring a river back.
    const rivers = buildRenderScene(doc).rivers;
    const ids = new Set(rivers.map(r => r.id));
    const changed=new Set(Array.isArray(channels.lines)?channels.lines.map(r=>r.id):[]);
    // A partial cut can leave the same id on a shorter stretch. Do not keep
    // the uncut custom river underneath its replacement.
    if (geo?.rivers) geo.rivers = geo.rivers.filter(r => ids.has(r.id) && !changed.has(r.id));
    doc.extensions[CHANNEL_KEY] = { live: [...ids], lines: rivers.filter(r=>changed.has(r.id)) };
  }
  if (!survey) delete doc.extensions[WINDOW_KEY];
}

// A distinct storage key protects the original even on an immediate re-import.
// Keep node ids stable for the caller's relative navigation and plan references.
export function shareAtlas(source: AtlasManifest, sheets: Sheets) {
  const now = new Date().toISOString();
  const suffix=' · 分享副本';
  const title=source.title.endsWith(suffix)?source.title:source.title.slice(0,200-suffix.length).replace(/[\uD800-\uDBFF]$/,'')+suffix;
  const tag = Array.from(crypto.getRandomValues(new Uint32Array(4)),n=>n.toString(16).padStart(8,'0')).join('');
  const manifest: AtlasManifest = {
    format:source.format, schemaVersion:source.schemaVersion, rootNodeId:source.rootNodeId,
    activeNodeId:source.activeNodeId, title, atlasId: 'atlas_' + tag,
    createdAt: now, updatedAt: now, nodes: Object.create(null), extensions: {},
  };
  const nodes: Sheets = Object.create(null);
  const pending = [source.rootNodeId];
  for (const node of pending) {
    const stub = source.nodes[node];
    if (!stub || !Object.hasOwn(sheets,node) || Object.hasOwn(nodes,node)) throw Error('图册节点不完整，未生成分享副本');
    const original = sheets[node];
    // Never clone the private journal and chapters into a share object.
    const currentSheet = structuredClone({ ...original, timeline: undefined });
    const current = structuredClone(stub);
    stripUnknownSheetFields(currentSheet,current);
    currentLayers(currentSheet);
    const doc:MapDocumentV1 = { ...currentSheet,
      timeline:buildDefaultTimeline(currentSheet.overrides,currentSheet.layers,now) };
    doc.meta.id = 'share_' + tag + '_' + Object.keys(nodes).length;
    doc.meta.createdAt = doc.meta.updatedAt = now;
    rebaseSurvey(doc);
    const src = doc.extensions;
    doc.extensions = {};
    for (const k of ['wms.streetLayout','wms.streetLayoutsByLayer',WINDOW_KEY,CHANNEL_KEY,'wms.geography']) {
      if (src[k]) doc.extensions[k] = src[k];
    }
    for (const k of ['wms.reconstruction','wms.layoutSource']) {
      if (src[k]?.version === 1) doc.extensions[k] = { version: 1 };
    }
    const shores = readShores(currentSheet);
    if (shores && doc.extensions['wms.reconstruction']) doc.extensions['wms.reconstruction'].shores = {bays:shores.bays.map(r=>r.map(([x,y])=>[x,y])),lakes:shores.lakes.map(r=>r.map(([x,y])=>[x,y]))};
    if (src['wms.freeCanvas']?.enabled) doc.extensions['wms.freeCanvas'] = { enabled: true };
    delete current.extensions;
    current.createdAt = current.updatedAt = now;
    current.title = doc.meta.title;
    const atlas = src['wms.atlas'];
    const anchors = (atlas?.boundaryAnchors ?? current.boundaryAnchors) as BoundaryAnchor[] | undefined;
    if (anchors) {
      const parent = current.parentNodeId && nodes[current.parentNodeId];
      const routes = parent && new Set([...parent.layers.routes, ...mainLayout(parent)?.streets ?? [],
        ...parent.zLayers?.flatMap(z=>z.routes ?? []) ?? []].map(r=>r.id));
      current.boundaryAnchors = anchors.filter(a => !routes || !a.parentRouteId || routes.has(a.parentRouteId));
    }
    if (atlas) doc.extensions['wms.atlas'] = {
      atlasId: manifest.atlasId, nodeId: node, parentNodeId: current.parentNodeId,
      worldKey: current.worldKey, parentAnchorRef: current.parentAnchorRef, boundaryAnchors: current.boundaryAnchors,
    };
    doc.extensionsUsed = Object.keys(doc.extensions).sort();
    manifest.nodes[node] = current;
    nodes[node] = doc;
    const towns = new Set([...doc.layers.settlements, ...doc.zLayers?.flatMap(z => z.settlements ?? []) ?? []].map(s => s.id));
    for (const child of Object.values(source.nodes)) {
      if (child.parentNodeId !== node || child.status !== 'materialized') continue;
      const ref = child.parentAnchorRef;
      const host = ref?.focusSettlementId ?? (ref?.layer === 'settlements' ? ref.entityId : undefined);
      if (host && !towns.has(host)) continue; // The deleted town's cached sheets are private too.
      pending.push(child.nodeId);
    }
  }
  if (!Object.hasOwn(nodes, manifest.activeNodeId)) manifest.activeNodeId = manifest.rootNodeId;
  return { manifest, nodes };
}
