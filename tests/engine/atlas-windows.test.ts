import { executePersistenceSaveWithRecovery } from '../../src/state/hooks/usePersistenceAndUndo';
import { cutFeature } from '../../src/engine/atlas/cut';
import { upgradeWindows } from '../../src/engine/atlas/legacy';
import { syncUp } from '../../src/engine/atlas/sync';
import { editFeature, features, pending, setChannel } from '../../src/engine/atlas/features';
import { reliefAt } from '../../src/engine/atlas/relief';
import { sampleTerrainAtPoint } from '../../src/engine/world/contoursAndBathymetry';
import { describe,expect,it } from 'vitest';
import { generateDocument,buildRenderScene,createAtlasManifest,materializeChildNode } from '../../src/engine';
import { refreshChildNodeBoundaryAnchors } from '../../src/engine/atlasTree';
import { local,makeFrame,meters,runs,toParent,toWorld } from '../../src/engine/atlas/frame';
import { citySurvey } from '../../src/engine/atlas/citySurvey';
import { getWindow } from '../../src/engine/atlas/terrain';
import { infillRows } from '../../src/generators/city/metroInfill';
import { packWorldMapZip,unpackWorldMapZip } from '../../src/adapters/zipArchive';
import { createDefaultWorldZLayers,validateDocument,type MapDocumentV1,type Vec2 } from '../../src/schema';

const centre:Vec2=[800,500];
const near=(a:Vec2,b:Vec2)=>expect(Math.hypot(a[0]-b[0],a[1]-b[1])).toBeLessThan(1e-6);
function fixture(era:'modern'|'fantasy'|'steam'='modern',sky=false){
  const world=generateDocument('test-river-basin',{modernExtent:'region',realmCount:3},{eraPreset:era});
  world.coordinateSystem.scale={units:'m',unitsPerLogicalUnit:250};
  const town={...world.layers.settlements[0],id:'site',kind:'city' as const,name:'城址',position:centre};
  world.layers.settlements=[town,{...town,id:'outer',position:[1260,460]}];
  world.layers.routes=[
    {id:'track',source:'generated',name:'过境线',status:'active',kind:'railway',waypoints:[[50,501],[910,501],[1550,501]]},
    {id:'trunk',source:'generated',name:'大道',status:'active',kind:'road',fromId:town.id,waypoints:[centre,[812,507],[1510,530]]},
  ];
  if(sky)world.zLayers=[...(world.zLayers??createDefaultWorldZLayers()).filter(z=>z.kind!=='sky'),
    {id:'cloud',kind:'sky',label:'上空',enabled:true,zIndex:3,extensions:{},settlements:[
      {...town,id:'island',extensions:{'wms.skySite':{areaKm2:9,shapeSeed:'summit',satellites:3}}}
    ]}];
  if(sky)world.verticalPortals=[{
    id:'dock',label:'地面连接',kind:'sky_dock',position:[1260,460],
    fromZLayerId:'surface',toZLayerId:'cloud',fromSettlementId:'outer',toSettlementId:'island',
  }];
  const sc=buildRenderScene(world);
  const region=materializeChildNode(createAtlasManifest(world),world,{...sc,
    rivers:[{id:'water',points:[[799,0],[799,500],[799,1000]],widths:[1,2,3],flow:3}],
    lakes:[],landmasses:[{id:'land',isLake:false,isIsland:false,points:[[0,0],[1600,0],[1600,1000],[0,1000]],bbox:[0,0,1600,1000],area:1600000}]
  },{anchorRef:{layer:'regions',entityId:'sample',position:centre},scaleKind:'region'});
  const city=materializeChildNode(region.manifest,region.document,buildRenderScene(region.document),
    {anchorRef:{entityId:sky?'island':'site',position:centre,layer:'settlements'},scaleKind:'settlement'});
  const street=buildRenderScene(city.document);
  const ward=materializeChildNode(city.manifest,city.document,street,
    {anchorRef:{entityId:'square',position:centre,layer:'regions'},scaleKind:'district'});
  return {world,region,city,street,ward,detail:buildRenderScene(ward.document)};
}
describe('georeferenced atlas',()=>{
  it('closes triangular fragments of a boundary and its holes when saving a child map', async () => {
    const world = generateDocument('triangle-window', { cellCount: 500 });
    const base = createAtlasManifest(world);
    const scene = buildRenderScene(world);
    const input = { anchorRef: { layer: 'regions' as const, entityId: 'test-area', position: centre },
      scaleKind: 'region' as const };
    const frame = getWindow(materializeChildNode(base, world, scene, input).document)!.frame;
    const polygon = (points: Vec2[]) => points.map(p => toParent(frame, p));
    world.layers.regions = [{
      id: 'corner', name: '山麓', source: 'manual', kind: 'region', labelAnchor: centre,
      geometry: { type: 'Polygon', coordinates: [
        polygon([[-20,-20],[100,-20],[-20,100],[-20,-20]]),
        polygon([[5,5],[5,15],[15,5],[5,5]]),
      ] },
    }];
    const region = materializeChildNode(base, world, scene, input);
    const geometry = region.document.layers.regions[0].geometry;
    if (geometry.type !== 'MultiPolygon') throw new Error('Expected child polygons');
    expect(geometry.coordinates[0]).toHaveLength(2);
    for (const loop of geometry.coordinates[0]) {
      expect(loop).toHaveLength(4);
      expect(loop[0]).toEqual(loop.at(-1));
    }
    expect(validateDocument(region.document).ok).toBe(true);
    const zip = await packWorldMapZip({ manifest: region.manifest, assets: new Map(),
      nodes: { [base.rootNodeId]: world, [region.node.nodeId]: region.document } });
    const reopened = await unpackWorldMapZip(zip);
    expect(reopened.warnings).toEqual([]);
    expect(reopened.nodes[region.node.nodeId].layers.regions[0].geometry).toEqual(geometry);
  });

  it('cuts re-entering lines without a false connector and interpolates width',()=>{
    const d=generateDocument('window-crossings');
    const f=makeFrame(d,centre,100,100,meters(d));
    const pieces=runs(f,[[-10,30],[110,30],[110,60],[-10,60]],[0,12,12,0]);
    expect(pieces.map(p=>p.points)).toEqual([[[0,30],[100,30]],[[100,60],[0,60]]]);
    expect(pieces[0].widths).toEqual([1,11]);
    expect(runs(f,[[-1,1],[1,-1]])).toHaveLength(0);
  });
  it('retains real terrain, centre lines and the same lots through a four-level archive',async()=>{
    const {world,region,city,street,ward,detail}=fixture();
    const nodes:Record<string,MapDocumentV1>={[region.manifest.rootNodeId]:world};
    let parent=world;
    for(const r of [region,city,ward]){
      const d=r.document,sc=buildRenderScene(d),window=getWindow(d)!;
      nodes[r.node.nodeId]=d;
      expect(validateDocument(d).ok).toBe(true);
      near(toWorld(window.frame,sc.settlements.find(s=>s.id==='site')!.position),centre);
      const ps=buildRenderScene(parent);
      expect(meters(d)*window.frame.zoom).toBeCloseTo(meters(parent),6);
      for(const cell of sc.cells)expect(cell.elevation).toBe(ps.cells[window.parentCells[cell.cellId]].elevation);
      for(const p of sc.routes.find(r=>r.id==='track')!.waypoints)expect(toWorld(window.frame,p)[1]).toBeCloseTo(501);
      for(const p of sc.rivers[0].points)expect(toWorld(window.frame,p)[0]).toBeCloseTo(799);
      parent=d;
    }
    const layout=street.streetLayout!,district=detail.streetLayout!;
    expect(layout.streets.find(s=>s.sourceRouteId==='track')?.through).toBe(true);
    expect(layout.stationYards?.some(y=>layout.streets.find(s=>s.id===y.railId)?.through)).toBe(false);
    const f=getWindow(ward.document)!.frame;
    const matching=district.blocks.find(b=>b.fabric&&b.buildings.length);
    expect(matching).toBeDefined();
    const lot=layout.blocks.find(b=>b.id===matching!.id)!;
    near(toParent(f,matching!.buildings[0].polygon[0]),lot.buildings[0].polygon[0]);
    const a=infillRows(lot,meters(city.document),true),b=infillRows(matching!,meters(ward.document),true,f.zoom);
    expect(a?.spans.flat().length).toBe(b?.spans.flat().length);
    b?.spans.flat().forEach((p,i)=>near(p,local(f)(a!.spans.flat()[i])));
    const restored=await unpackWorldMapZip(await packWorldMapZip({manifest:ward.manifest,nodes,assets:new Map()}));
    expect(restored.warnings).toHaveLength(0);
    const saved=restored.nodes[ward.node.nodeId];
    expect(getWindow(saved)?.frame).toEqual(f);
    expect(buildRenderScene(saved).streetLayout!.streets).toEqual(district.streets);
    for(const r of [region,city,ward]){
      const parent=restored.nodes[r.node.parentNodeId!];
      const reopened=refreshChildNodeBoundaryAnchors(restored.manifest,parent,buildRenderScene(parent),r.node.nodeId,restored.nodes[r.node.nodeId]);
      expect(reopened.preservedEdits).toBeFalsy();
      expect(reopened.changed).toBe(false);
    }
  },20000);
  it('updates an unchanged regional sheet on parent edits while preserving local changes',()=>{
    const {world,region}=fixture('fantasy');
    const next=structuredClone(world);
    next.layers.settlements[0].position=[812,504];
    const refresh=()=>refreshChildNodeBoundaryAnchors(region.manifest,next,buildRenderScene(next),region.node.nodeId,region.document);
    const changed=refresh();
    expect(changed.changed).toBe(true);
    near(toWorld(getWindow(changed.document)!.frame,changed.document.layers.settlements[0].position),[812,504]);
    region.document.layers.settlements[0].name='自定义';
    expect(refresh().preservedEdits).toBe(true);
  });
  it('keeps the selected town at a map edge and tracks moves and terrain settings',()=>{
    const parent=generateDocument('outer-bay');
    const town=parent.layers.settlements[0];
    town.position=[38,44];
    const region=materializeChildNode(createAtlasManifest(parent),parent,buildRenderScene(parent),{
      anchorRef:{layer:'regions',entityId:'west',focusSettlementId:town.id,position:centre},scaleKind:'region'});
    const sheet=region.document;
    near(toWorld(getWindow(sheet)!.frame,sheet.layers.settlements.find(s=>s.id===town.id)!.position),town.position);
    const refresh=()=>refreshChildNodeBoundaryAnchors(region.manifest,parent,buildRenderScene(parent),region.node.nodeId,sheet);
    const before=parent.generator.params.moisture;
    parent.generator.params.moisture=before===0.1 ? 0.7 : 0.1;
    expect(refresh().changed).toBe(true);
    parent.generator.params.moisture=before;
    town.position=[1450,870];
    const moved=refresh();
    expect(moved.node.parentAnchorRef?.position).toEqual(town.position);
    near(toWorld(getWindow(moved.document)!.frame,moved.document.layers.settlements.find(s=>s.id===town.id)!.position),town.position);
  });
  it('uses the surveyed channel and road instead of generating a historical river by bearing',()=>{
    const {city,street}=fixture('steam');
    const f=getWindow(city.document)!.frame;
    const snap=structuredClone(city.document.layers.routes);
    const draft=citySurvey(getWindow(city.document)!,city.document.layers.routes,city.boundaryAnchors,'site');
    draft.roads[0].points.splice(1,0,[325,325]);
    draft.roads[1].points[0][0]+=2;
    expect(city.document.layers.routes).toEqual(snap);
    const l=street.streetLayout!;
    const river=l.waterFeatures.find(w=>w.kind==='river')!;
    expect(river.centerline).toBeDefined();
    for(const p of river.centerline!)expect(toWorld(f,p)[0]).toBeCloseTo(799);
    expect(l.streets.some(s=>s.sourceRouteId==='trunk')).toBe(true);
    expect(l.streets.some(s=>s.sourceRouteId==='track')).toBe(true);
  });
  it('keeps suspended decks separate from the ground at each zoom',()=>{
    const {region,street,detail,ward}=fixture('fantasy',true);
    expect(region.document.verticalPortals?.map(p=>p.id)).toEqual(['dock']);
    expect(region.document.layers.settlements.some(s=>s.id==='outer')).toBe(true);
    const f=getWindow(ward.document)!.frame;
    expect(Object.keys(street.streetLayoutsByLayer!)).toEqual(Object.keys(detail.streetLayoutsByLayer!));
    for(const scene of [street,detail]){
      expect(scene.streetLayout?.island).toBeTruthy();
      expect(scene.rivers).toHaveLength(0);
      expect(scene.streetLayout!.streets.some(r=>r.sourceRouteId==='track')).toBe(false);
    }
    for(const [id,layer] of Object.entries(street.streetLayoutsByLayer!)){
      const next=detail.streetLayoutsByLayer![id];
      near(toParent(f,next.island!.rim[0]),layer.island!.rim[0]);
    }
  });
});

describe('atlas relief and non-destructive upstream edits',()=>{
  it('fills a single coarse cell with seeded relief and conditions it on the river',()=>{
    const {ward}=fixture();
    const d=structuredClone(ward.document);
    const w=getWindow(d)!;
    for(const c of w.cells){c.elevation=.65;c.isLand=true;c.isLake=false;}
    w.lakes=[];
    w.substrate!.heights.fill(380);
    w.rivers=[{id:'cut',points:[[800,0],[800,1000]],widths:[2,2],flow:2}];
    const s=buildRenderScene(d);
    expect(s.relief).toEqual(buildRenderScene(d).relief);
    const at=(x:number,y:number)=>reliefAt(s.relief!,x,y);
    expect(at(800,500)).toBeLessThan(at(700,500));
    expect(at(800,500)).toBeLessThan(at(900,500));
    expect(sampleTerrainAtPoint(s,800,500)!.elevationMeters).toBe(Math.round(at(800,500)));
    expect(s.elevationContours!.length).toBeGreaterThan(0);
    w.rivers=[];
    const dry=buildRenderScene(d);
    expect(dry.rivers).toHaveLength(0);
    expect(reliefAt(dry.relief!,800,500)).toBeGreaterThan(at(800,500));
    expect(dry.relief!.heights[2010]).not.toBe(dry.relief!.heights[2090]);
  },20000);

  it('splices edited sections, preserves the outside line and rejects collisions atomically',()=>{
    const world=generateDocument('terrain-patch');
    world.layers.routes=[{id:'loop',name:'沿河线',kind:'railway',status:'active',source:'manual',
      waypoints:[[20,420],[820,420],[1520,420],[1520,680],[780,680],[10,680]]}];
    world.coordinateSystem.scale={units:'m',unitsPerLogicalUnit:500};
    const {document:d}=materializeChildNode(createAtlasManifest(world),world,buildRenderScene(world),
      {anchorRef:{layer:'regions',entityId:'riverbend',position:centre},scaleKind:'region'});
    const lines=features(d).filter(a=>a.kind==='railway');
    expect(lines).toHaveLength(2);
    let next=d;
    for(const line of lines){
      const points=structuredClone(line.points);
      points[1][1]+=15;
      next=editFeature(next,line,points);
    }
    const parent=structuredClone(world);
    const route=parent.layers.routes[0];
    route.name='上级手工改名';
    route.waypoints[0][0]=51;
    const saved=syncUp(parent,next);
    expect(saved.conflicts).toEqual([]);
    expect(saved.count).toBe(2);
    expect(pending(saved.child)).toHaveLength(0);
    const merged=saved.parent.layers.routes[0];
    expect(merged.name).toBe(route.name);
    expect(merged.waypoints[0]).toEqual([51,420]);
    expect(merged.waypoints.at(-1)).toEqual([10,680]);
    expect(merged.waypoints).toContainEqual([1520,420]);
    expect(merged.waypoints).toContainEqual([1520,680]);
    for(const r of features(next).filter(a=>a.kind==='railway')){
      const p=toParent(getWindow(next)!.frame,r.points[1]);
      expect(merged.waypoints).toContainEqual(p);
    }
    route.waypoints[1][1]=497;
    const before=structuredClone(parent);
    const conflict=syncUp(parent,next);
    expect(conflict.count).toBe(0);
    expect(conflict.conflicts.length).toBeGreaterThan(0);
    expect(conflict.parent).toEqual(before);
    expect(conflict.child).toEqual(next);
    expect(world.layers.routes[0].waypoints[1][1]).toEqual(420);
  });

  it('keeps hand-drawn widths beyond both edges of a river edit',()=>{
    const {city,region}=fixture();
    const parent=region.document,child=city.document;
    const r=buildRenderScene(parent).rivers[0];
    const [a,b,c]=r.points;
    const points:Vec2[]=[a,[a[0],a[1]+3],b,[c[0],c[1]-8],c];
    const widths=[7,11,14,13,15];
    setChannel(parent,{...r,points,widths});
    const channel=features(child).find(i=>i.kind==='river')!;
    const line=structuredClone(channel.points);
    line.splice(1,0,[line[0][0]+6,(line[0][1]+line[1][1])/2]);
    const result=syncUp(parent,editFeature(child,channel,line));
    expect(result.conflicts).toEqual([]);
    expect(result.count).toBe(1);
    const updated=buildRenderScene(result.parent).rivers[0];
    expect(updated.points.length).toBeGreaterThan(points.length);
    expect(updated.widths.length).toBe(updated.points.length);
    for(const [i,p] of points.entries()){
      const idx=updated.points.findIndex(q=>Math.hypot(p[0]-q[0],p[1]-q[1])<1e-6);
      expect(updated.widths[idx]).toBeCloseTo(widths[i]);
    }
  });

  it('propagates raw positions through four maps and remembers the checkpoint after archive reload',async()=>{
    const {region,city,ward}=fixture();
    const parent=region.document;
    let d=ward.document;
    for(const type of ['river','road','railway','town'] as const){
      const a=features(d).find(i=>i.kind===type&&!i.street)!;
      const pts=structuredClone(a.points);
      if(pts.length===2)pts.splice(1,0,[(pts[0][0]+pts[1][0])/2,(pts[0][1]+pts[1][1])/2]);
      const p=pts[Math.floor(pts.length/2)];
      p[1]+=7;
      d=editFeature(d,a,pts);
    }
    const child=syncUp(city.document,d);
    expect(child.conflicts).toEqual([]);
    const result=syncUp(parent,child.parent);
    expect(result.conflicts).toEqual([]);
    expect(result.count).toBe(4);
    const scene=buildRenderScene(result.parent);
    const f=getWindow(d)!.frame,up=getWindow(city.document)!.frame;
    const current=features(result.parent,scene.rivers);
    for(const {after} of pending(d)){
      const p=after.points[Math.floor(after.points.length/2)];
      const projected=toParent(up,toParent(f,p));
      const other=current.find(v=>v.kind===after.kind)!;
      expect(Math.min(...other.points.map(q=>Math.hypot(q[0]-projected[0],q[1]-projected[1])))).toBeLessThan(1e-6);
    }
    expect(buildRenderScene(city.document).rivers).not.toEqual(buildRenderScene(result.child).rivers);
    const nodes={[ward.manifest.rootNodeId]:generateDocument('test-river-basin'),
      [region.node.nodeId]:result.parent,[city.node.nodeId]:result.child,[ward.node.nodeId]:child.child};
    const packet=await unpackWorldMapZip(await packWorldMapZip({manifest:ward.manifest,nodes,assets:new Map()}));
    expect(pending(packet.nodes[ward.node.nodeId])).toHaveLength(0);
    expect(pending(packet.nodes[city.node.nodeId])).toHaveLength(0);
    const again=features(child.child).find(r=>r.kind==='railway'&&!r.street)!;
    const more=structuredClone(again.points);more[1][1]+=9;
    expect(syncUp(result.child,editFeature(child.child,again,more)).count).toBe(1);
  },25000);

  it('keeps city-only streets local and never cuts terrain into an air deck',()=>{
    const {city,ward,detail}=fixture('fantasy',true);
    expect(detail.relief).toBeUndefined();
    expect(detail.rivers).toEqual([]);
    const st=features(ward.document).find(v=>v.street&&v.points.length>=2)!;
    const pts=structuredClone(st.points);
    pts.splice(1,0,[(pts[0][0]+pts[1][0])/2,(pts[0][1]+pts[1][1])/2+1]);
    const result=syncUp(city.document,editFeature(ward.document,st,pts));
    expect(result.conflicts).toEqual([]);
    expect(result.count).toBe(1);
    expect(pending(result.parent)).toHaveLength(0);
  },15000);
});

describe('explicit atlas removals',()=>{
  it('propagates a middle gap through four levels without joining the ends or losing the outside line',()=>{
    const {world,region,city,ward}=fixture();
    const original=structuredClone(world.layers.routes);
    const rail=features(ward.document).find(v=>v.id==='track')!;
    const [a,b]=rail.points;
    const interp=(t:number):Vec2=>[a[0]+t*(b[0]-a[0]),a[1]+t*(b[1]-a[1])];
    const left=interp(.28),right=interp(.72);
    const mark=editFeature(ward.document,rail,[a,left,right,...rail.points.slice(1)]);
    const cut=cutFeature(mark,features(mark).find(v=>v.id==='track')!,1);
    expect(pending(cut)[0].parts).toHaveLength(2);
    const one=syncUp(city.document,cut);
    const two=syncUp(region.document,one.parent);
    const three=syncUp(world,two.parent);
    for(const result of [one,two,three]){
      expect(result.conflicts).toEqual([]);
      expect(result.count).toBe(1);
      expect(pending(result.child)).toHaveLength(0);
      expect(result.parent.layers.routes.filter(r=>r.kind==='railway')).toHaveLength(2);
    }
    const tracks=three.parent.layers.routes.filter(r=>r.kind==='railway');
    near(tracks[0].waypoints[0],[50,501]);
    near(tracks[1].waypoints.at(-1)!,[1550,501]);
    const f=getWindow(cut)!.frame;
    near(tracks[0].waypoints.at(-1)!,toWorld(f,left));
    near(tracks[1].waypoints[0],toWorld(f,right));
    expect(three.parent.layers.routes.find(v=>v.id==='trunk')).toEqual(original[1]);
    expect(world.layers.routes).toEqual(original);
    const lines=buildRenderScene(one.parent).streetLayout!.streets.filter(s=>s.sourceRouteId?.startsWith('track'));
    expect(lines).toHaveLength(2);
    const piece=features(one.child).find(v=>v.id.startsWith('track~'))!;
    const revised=editFeature(one.child,piece,[piece.points[0],[right[0]+1,right[1]+1],...piece.points.slice(1)]);
    expect(syncUp(one.parent,revised).count).toBe(1);
  },20000);

  it('requires an explicit cut, refuses concurrent or locked edits and keeps a stale piece pending',()=>{
    const {city,ward}=fixture('fantasy');
    const d=ward.document,missing=structuredClone(d);
    missing.layers.routes=missing.layers.routes.filter(r=>r.id!=='trunk');
    expect(pending(missing)).toHaveLength(0);
    const road=features(d).find(v=>v.id==='trunk')!;
    const cut=cutFeature(d,road,0);
    const r=city.document.layers.routes.find(v=>v.id==='trunk')!;
    const blocked=()=>{
      const result=syncUp(city.document,cut);
      expect(result.conflicts.length).toBeGreaterThan(0);
      expect(result.parent).toBe(city.document);
      expect(pending(result.child)).toHaveLength(1);
    };
    r.locked=true;blocked();r.locked=false;
    const name=r.name;
    r.name='改名';blocked();r.name=name;
    r.waypoints[0][1]+=1;blocked();
  });

  it('keeps a removed river absent even when the removal is the only hydrographic edit',()=>{
    const {city,ward}=fixture();
    const d=ward.document;
    const water=features(d).find(v=>v.kind==='river')!;
    const clipped=editFeature(d,water,[water.points[0],water.points.at(-1)!]);
    const cut=cutFeature(clipped,features(clipped).find(v=>v.kind==='river')!,0);
    expect(features(cut).some(a=>a.id===water.id)).toBe(false);
    expect(buildRenderScene(cut).rivers).toHaveLength(0);
    expect(buildRenderScene(cut).streetLayout!.waterFeatures.some(v=>v.kind==='river')).toBe(false);
    const sent=syncUp(city.document,cut);
    expect(sent.conflicts).toEqual([]);
    expect(buildRenderScene(sent.parent).rivers).toHaveLength(2);
    expect(pending(sent.child)).toHaveLength(0);
  },15000);

  it('detaches a removed town without deleting its road and honours locked linked lines',()=>{
    const {city,ward}=fixture('fantasy');
    const d=ward.document,place=features(d).find(v=>v.id==='site')!;
    const cut=cutFeature(d,place,0);
    const result=syncUp(city.document,cut);
    expect(result.conflicts).toEqual([]);
    expect(result.parent.layers.settlements.some(t=>t.id==='site')).toBe(false);
    const trunk=result.parent.layers.routes.find(r=>r.id==='trunk')!;
    expect(trunk.fromId).toBeNull();
    expect(trunk.waypoints).toEqual(city.document.layers.routes.find(r=>r.id==='trunk')!.waypoints);
    city.document.layers.routes.find(r=>r.id==='trunk')!.locked=true;
    expect(syncUp(city.document,cut).count).toBe(0);
    expect(syncUp(city.document,editFeature(d,place,[[805,507]])).count).toBe(0);
  },15000);

  it('restores legacy links on a copy, retains earlier moves and declines mismatched scales',()=>{
    const {city,ward}=fixture();
    const d=ward.document,w=getWindow(d)!;
    delete w.bindings;delete w.substrate;
    const r=d.layers.routes.find(r=>r.id==='trunk')!;
    r.waypoints[0]=[r.waypoints[0][0],r.waypoints[0][1]+2];
    const source={[city.node.nodeId]:city.document,[ward.node.nodeId]:d};
    const result=upgradeWindows(ward.manifest,source)[ward.node.nodeId];
    expect(w.bindings).toBeUndefined();
    expect(getWindow(result)!.bindings?.legacy).toBe(true);
    expect(pending(result).some(c=>c.after.id==='trunk')).toBe(true);
    expect(syncUp(city.document,result).count).toBe(1);
    expect(upgradeWindows(ward.manifest,{...source,[ward.node.nodeId]:result})[ward.node.nodeId]).toBe(result);
    w.frame.parentMeters*=2;
    expect(upgradeWindows(ward.manifest,source)[ward.node.nodeId]).toBe(d);
    expect(syncUp(city.document,d).count).toBe(0);
  },15000);
});

it('orders saved atlases by the local save time even when generated source dates are identical',async()=>{
  const world=generateDocument('project-epoch');
  const manifest=createAtlasManifest(world);
  const when=manifest.updatedAt='2000-01-01T00:00:00.000Z';
  let saved='';
  const outcome=await executePersistenceSaveWithRecovery({
    adapter:{
      async saveAtlas(m,docs){
        saved=m.updatedAt;
        return {atlasId:m.atlasId,nodeCount:Object.keys(docs).length,updatedAt:saved};
      },
      async save(){throw Error('expected a multi-map draft');},
      async garbageCollectOrphanBlobs(){return [];},
    },
    manifest,activeNodeId:manifest.rootNodeId,docToSave:world,
    allNodes:{[manifest.rootNodeId]:world,child:world},
  });
  expect(outcome.ok).toBe(true);
  expect(Date.parse(saved)).toBeGreaterThan(Date.parse(when));
  expect(manifest.updatedAt).toBe(when);
});
