import { describe, expect, it } from 'vitest';
import { createAtlasManifest } from '../../src/engine/atlasTree';
import { runAtlasPlan } from '../../src/engine/atlas/plan';
import { runAviationPlan } from '../../src/engine/atlas/aviation';
import { airportDemand,runwayDemand,serviceDemand } from '../../src/engine/world/aviation';
import { airportOptions } from '../../src/generators/city/airport';
import { buildAirLaneGeometry } from '../../src/renderer/drawRoutes';
import { shareAtlas } from '../../src/engine/atlas/share';
import { cutFeature } from '../../src/engine/atlas/cut';
import { projectDistrict } from '../../src/engine/atlas/district';
import { makeFrame, local, lines, toWorld } from '../../src/engine/atlas/frame';
import { features, pending } from '../../src/engine/atlas/features';
import { createUndoManager, historyPeers } from '../../src/engine/timeline';
import { saveHistory, openHistory, withoutHistory } from '../../src/engine/atlas/history';
import { packWorldMapZip, unpackWorldMapZip } from '../../src/adapters/zipArchive';
import { IndexedDbStorageAdapter, computeBlobHash } from '../../src/adapters/indexedDbStorage';
import { shareWorldMapZip } from '../../src/adapters/shareArchive';
import type { MapDocumentV1 } from '../../src/schema';
import { buildRenderScene, generateSettlementStreetMap } from '../../src/engine';
import { orderedCityRoutes } from '../../src/engine/atlas/citySurvey';
import { mainLayout, layersOf } from '../../src/engine/atlas/features';
import { planCity, runPlanCommand, PLAN_KEY } from '../../src/generators/city/cityPlan';
import { synthesizeFineUrbanBuildings } from '../../src/generators/city/fineBuildingSynthesizer';
import { hits, strip } from '../../src/generators/city/planGeometry';
import { validateCommandPayload } from '../../src/integration/protocol';
import { parseDocumentJson, serializeDocument, type CityPlan, type StreetLayoutScene, type Vec2 } from '../../src/schema';

const rect=(x:number,y:number,w:number,h:number):Vec2[]=>[[x,y],[x+w,y],[x+w,y+h],[x,y+h]];
const context={seed:'station-test',settlementKind:'village',scaleKind:'settlement'} as const;
const blank=generateSettlementStreetMap(context);
function fixture(){
  const doc=structuredClone(blank);
  const layout:StreetLayoutScene={style:'modern_city',settlementKind:'city',metersPerUnit:1,
    blocks:[{id:'old',kind:'residential',polygon:rect(50,250,1300,235),buildings:[
      {id:'keep',kind:'residential',polygon:rect(125,280,30,20)},
      {id:'in-track',kind:'residential',polygon:rect(320,372,15,20)},
    ]}],waterFeatures:[],streets:[
      {id:'south',points:[[20,500],[1500,500]],kind:'street',width:8},
      {id:'local',points:[[575,200],[575,500]],kind:'street',width:8},
    ]};
  doc.layers.settlements=[];doc.layers.routes=[];
  delete doc.extensions['wms.streetLayoutsByLayer'];
  doc.extensions['wms.streetLayout']=layout as unknown as Record<string,unknown>;
  doc.view.activeZLayerId='surface';
  return {doc,layout};
}
const plan:CityPlan={id:'batch',points:[
  {id:'hub',kind:'station',position:[600,380],sizeMeters:[280,80],name:'客站'}
],lines:[{id:'line',kind:'railway',via:[[60,380],'hub',[1260,380]],name:'快线'}],zones:[
  {id:'shops',name:'商场',kind:'commercial',polygon:rect(330,430,210,155)},
  {id:'plaza',name:'站前',kind:'plaza',polygon:rect(550,430,100,58)},
  {id:'park',name:'绿地',kind:'park',polygon:rect(650,430,190,155)},
  {id:'home',name:'社区',kind:'residential',polygon:rect(345,90,560,234)}
]};

function atlas(){
  const {doc,layout}=fixture(),hub=plan.points![0].position;
  const manifest=createAtlasManifest(doc,{rootNodeId:'world'});
  const nodes:Record<string,MapDocumentV1>={city:doc};
  const stub=manifest.nodes.world;
  for(const [id,scaleKind,parentNodeId,units] of [
    ['world','world',null,400],['region','region','world',25],
    ['city','settlement','region',1],['ward','district','city',.45],
  ] as const){
    const sheet=nodes[id]??=structuredClone(doc);
    sheet.scaleKind=scaleKind;
    sheet.coordinateSystem.scale={units:'m',unitsPerLogicalUnit:units};
    manifest.nodes[id]={...stub,nodeId:id,scaleKind,parentNodeId,metersPerUnit:units};
    if(id==='world'||id==='region')delete sheet.extensions['wms.streetLayout'];
    if(!parentNodeId)continue;
    const parent=nodes[parentNodeId],{width,height}=sheet.coordinateSystem;
    const frame=makeFrame(parent,id==='ward'?hub:[772,489],width,height,units,
      parent.extensions['wms.atlasWindow']?.frame as ReturnType<typeof makeFrame>|undefined);
    if(id==='ward')sheet.extensions['wms.streetLayout']=
      projectDistrict(layout,frame) as unknown as Record<string,unknown>;
    sheet.extensions['wms.atlasWindow']={version:1,frame,cells:[{}],sites:[hub],neighbors:[[]],
      rivers:[],landmasses:[],bindings:{original:features(sheet)}};
  }
  manifest.activeNodeId='city';
  const run=(dryRun=false)=>runAtlasPlan(manifest,nodes,'city',12,{plan,mapId:doc.meta.id,dryRun});
  return {manifest,nodes,run,hub};
}

describe('Civil aviation across atlas windows',()=>{
  function airAtlas(){
    const {manifest,nodes}=atlas();
    const world=nodes.world,city=nodes.city,l=mainLayout(city)!;
    world.view.eraPreset='modern';
    world.layers.settlements=[
      {id:'town',name:'内陆市',kind:'capital',population:18000000,importance:5,position:[772,489],source:'generated',status:'thriving'},
      {id:'port',name:'海岸市',kind:'port',population:3900000,importance:4,position:[1210,281],source:'generated',status:'thriving'},
      {id:'hub',name:'沿海机场',kind:'airport',importance:4,position:[1212,300],source:'manual',status:'thriving'},
    ];
    manifest.nodes.city.parentAnchorRef={layer:'settlements',entityId:'town',position:[772,489]};
    city.coordinateSystem.scale={units:'m',unitsPerLogicalUnit:10};
    l.metersPerUnit=10;l.streets[0].kind='arterial';
    l.metropolis={hubs:[[100,100]],axes:[],angle:0,form:'linear'};
    const c=makeFrame(nodes.region,[772,489],1600,1000,10,nodes.region.extensions['wms.atlasWindow'].frame as ReturnType<typeof makeFrame>);
    city.extensions['wms.atlasWindow'].frame=c;
    const frame=makeFrame(city,[600,310],1600,1000,.45,c);
    nodes.ward.extensions['wms.atlasWindow'].frame=frame;
    nodes.ward.extensions['wms.streetLayout']=projectDistrict(l,frame) as unknown as Record<string,unknown>;
    nodes.ward.extensions['wms.atlasWindow'].bindings={original:features(nodes.ward)};
    const command={id:'flight',mapId:world.meta.id,cities:[{nodeId:'city',airports:[{
      id:'a',name:'新机场',position:[600,310] as Vec2,runways:3}]}],
      routes:[{id:'link',fromId:'a',toId:'hub',name:'海岸快线',via:[[960,321] as Vec2]}]};
    return {manifest,nodes,command,frame};
  }
  it.each([1,2,3,4])('preserves %i distinct runways, airport ids, endpoints and projected wards',runways=>{
    const {manifest,nodes,command,frame}=airAtlas();
    command.cities[0].airports[0].runways=runways;
    const dry=runAviationPlan(manifest,nodes,'world',9,{...command,dryRun:true});
    expect(dry.nodes).toBeUndefined();
    const result=runAviationPlan(manifest,nodes,'world',9,command);
    expect(result.response.applied,result.response.conflict?.reason).toBe(true);
    expect(result.response.report).toEqual(dry.response.report);
    const after=result.nodes!,a=mainLayout(after.city)!.airports![0],q=mainLayout(after.ward)!.airports![0];
    expect(a.runways).toHaveLength(runways);
    expect(a.runway).toEqual(a.runways![0]);
    for(const [i,r] of a.runways!.entries()){
      expect(r[2][1]-r[1][1]).toBeCloseTo(4.5);
      expect(a.runways!.slice(i+1).some(s=>hits(s,r))).toBe(false);
    }
    expect(q.runways).toEqual(a.runways!.map(s=>s.map(local(frame))));
    const pin=after.world.layers.annotations.find(p=>p.extensions?.['wms.planRef']?.kind==='airport')!;
    expect(pin.extensions!['wms.planRef'].runways).toBe(runways);
    const route=after.world.layers.routes[0];
    expect(route.fromId).toBe(pin.id);
    expect(route.waypoints).toEqual([pin.position,[960,321],[1212,300]]);
    expect(after.region.layers.routes[0].fromId).toBe(pin.id);
    expect(mainLayout(nodes.city)!.airports).toBeUndefined();
    expect(nodes.world.layers.routes).toHaveLength(0);
  });
  it('rejects a late endpoint conflict and stale revisions without publishing partial work',()=>{
    const {manifest,nodes,command}=airAtlas(),old=structuredClone(nodes);
    expect(validateCommandPayload('aviation:plan',command).ok).toBe(true);
    const apply=()=>runAviationPlan(manifest,nodes,'world',9,command);
    expect(runAviationPlan(manifest,nodes,'world',9,{...command,expectedRevision:8}).response.conflict).toBeDefined();
    command.routes[0].toId='unknown';
    expect(apply().nodes).toBeUndefined();
    expect(apply().response.conflict?.id).toBe('link');
    expect(nodes).toEqual(old);
    command.cities[0].airports[0].runways=5;
    expect(validateCommandPayload('aviation:plan',command).ok).toBe(false);
    expect(apply().nodes).toBeUndefined();
  });
  it('protects an edited district and refuses civil operations on a steam-era world',()=>{
    const {manifest,nodes,command}=airAtlas();
    mainLayout(nodes.ward)!.streets.push({id:'mine',manual:true,kind:'street',width:1,points:[[785,496],[799,517]]});
    expect(runAviationPlan(manifest,nodes,'world',9,command).response.conflict?.reason).toMatch(/街区/);
    nodes.world.view.eraPreset='steam';
    expect(runAviationPlan(manifest,nodes,'world',9,command).response.conflict?.reason).toMatch(/现代/);
  });
  it('suppresses short flights with a direct railway and avoids duplicate return routes',()=>{
    const {manifest,nodes,command}=airAtlas();
    const w=nodes.world;
    w.layers.settlements[2].position=[1140,490];
    w.layers.settlements[1].position=[1140,478];
    w.layers.routes.push({kind:'railway',id:'rail',name:'城际',source:'manual',status:'active',
      fromId:'town',toId:'port',waypoints:[[772,489],[1140,478]]});
    const batch={...command,routes:undefined};
    expect(runAviationPlan(manifest,nodes,'world',1,batch).response.report?.routes).toHaveLength(0);
    w.layers.routes[0].status='disrupted';
    const added=runAviationPlan(manifest,nodes,'world',1,batch);
    const flights=added.response.report?.routes;
    expect(flights).toHaveLength(1);
    const reverse={...flights![0],fromId:flights![0].toId,toId:flights![0].fromId};
    const dup=runAviationPlan(manifest,added.nodes!,'world',2,{mapId:w.meta.id,id:'again',cities:[],
      routes:[{id:'new',name:'重复',fromId:reverse.fromId,toId:reverse.toId}]});
    expect(dup.response.conflict?.reason).toMatch(/已存在/);
  });
  it('changes field counts and capacity with scale and transport demand',()=>{
    const city=airAtlas().nodes.world.layers.settlements[0];
    const need=serviceDemand(city,[],6);
    expect(airportDemand(need)).toBe(2);
    expect(runwayDemand(need)).toBe(4);
    expect(airportDemand(serviceDemand({...city,population:95000},[]))).toBe(0);
  });
  it('prefers the less developed side of a road for the runway and its approaches',()=>{
    const {layout}=fixture();
    layout.streets=[{id:'trunk',points:[[0,500],[1600,500]],kind:'arterial',width:3}];
    layout.blocks=Array.from({length:16},(_,i)=>({id:String(i),kind:'residential',buildings:[],
      polygon:rect(360+110*(i%8),500+110*Math.floor(i/8),109,109)}));
    const rank=()=>airportOptions(layout,{id:'a',name:'机场',kind:'airport',policy:'auto',
      sizeMeters:[3300,1850],position:[800,500]},10)[0].position[1];
    expect(rank()).toBeLessThan(500);
    for(const b of layout.blocks)for(const p of b.polygon)p[1]=1000-p[1];
    expect(rank()).toBeGreaterThan(500);
  });
  it('keeps surveyed via points and clipped regional segments straight without changing old airships',()=>{
    const path:Vec2[]=[[10,20],[60,20],[90,20]];
    expect(buildAirLaneGeometry(path,true).airArc).toEqual(path);
    expect(buildAirLaneGeometry(path.slice(0,2),true).groundShadow).toHaveLength(0);
    expect(buildAirLaneGeometry(path.slice(0,2)).airArc.length).toBeGreaterThan(2);
  });
  it('accepts a stand-alone modern sheet but cannot invent a destination or shrink the existing facility',()=>{
    const {nodes,command}=airAtlas();
    const d=nodes.city;
    delete d.extensions['wms.atlasWindow'];
    const manifest=createAtlasManifest(d),root=manifest.rootNodeId;
    const cmd={mapId:d.meta.id,id:'local',cities:[{...command.cities[0],nodeId:root}]};
    const before={[root]:d};
    const res=runAviationPlan(manifest,before,root,1,cmd);
    expect(res.response.applied).toBe(true);
    expect(res.response.report?.airports[0].runways).toBe(3);
    expect(runAviationPlan(manifest,before,root,1,{...cmd,routes:command.routes}).nodes).toBeUndefined();
    expect(runAviationPlan(manifest,res.nodes!,root,2,{...cmd,cities:[{nodeId:root,count:0}]}).response.conflict).toBeDefined();
  });
});

describe('City planning across atlas windows',()=>{
  it('preserves renamed local roads even when the caller omitted a manual flag',()=>{
    const {doc,layout}=fixture();
    const street=layout.streets[1];
    street.name=street.generatedName='自动街名';
    expect(runPlanCommand(doc,0,{mapId:doc.meta.id,plan}).response.applied).toBe(true);
    street.name='自定义路名';
    const next=runPlanCommand(doc,0,{mapId:doc.meta.id,plan});
    expect(next.response.conflict).toBeDefined();
    expect(next.document).toBeUndefined();
  });
  it('publishes exact sites, footprints and tracks and merges a clipped patch into an existing street view',()=>{
    const {nodes,run,hub}=atlas();
    const ward=mainLayout(nodes.ward)!;
    const custom={id:'extra',kind:'street' as const,width:4,manual:true,points:rect(2,3,11,18)};
    ward.streets.push(custom);
    const frozen=JSON.stringify(nodes),dry=run(true),result=run();
    expect(dry.nodes).toBeUndefined();
    expect(result.response.conflict).toBeUndefined();
    expect(result.response.report).toEqual(dry.response.report);
    expect(result.response.report?.affectedNodes).toEqual(['city','region','world','ward']);
    expect(JSON.stringify(nodes)).toBe(frozen);
    const next=result.nodes!,top=next.world.layers;
    const frame=(id:string)=>nodes[id].extensions['wms.atlasWindow'].frame as ReturnType<typeof makeFrame>;
    const railway=result.response.report!.paths[0].points;
    expect(top.annotations.find(a=>a.kind==='pin')?.position).toEqual(toWorld(frame('city'),hub));
    expect(top.annotations.filter(a=>a.kind==='area')).toHaveLength(4);
    expect(top.routes.at(-1)?.waypoints).toEqual(railway.map(p=>toWorld(frame('city'),p)));
    const detail=mainLayout(next.ward)!;
    expect(detail.stationYards?.[0].junction).toEqual(local(frame('ward'))(hub));
    expect(detail.streets.filter(s=>s.parentStreetId==='cp:batch:line').map(s=>s.points)).toEqual(lines(frame('ward'),railway));
    expect(detail.streets).toContainEqual(custom);
    expect(pending(next.ward)).toEqual(pending(nodes.ward));
    expect(result.manifest!.nodes.ward.boundaryAnchors?.some(a=>a.parentRouteId==='cp:batch:line')).toBe(true);
  });
  it.each(['legacy city','legacy ward','late edit','deleted street','moved street','scale mismatch'])('keeps every sheet on %s',why=>{
    const {nodes,run}=atlas();
    const l=mainLayout(nodes.ward)!;
    if(why==='legacy city')delete nodes.city.extensions['wms.layoutSource'];
    if(why==='legacy ward')delete nodes.ward.extensions['wms.layoutSource'];
    if(why==='late edit')l.blocks[0].manual=true;
    if(why==='deleted street')l.streets=l.streets.filter(s=>s.id!=='local');
    if(why==='moved street')l.streets.push({id:'local-only',kind:'street',width:8,points:[[799,450],[800,550]]});
    if(why==='scale mismatch')nodes.region.coordinateSystem.scale.unitsPerLogicalUnit++;
    const frozen=JSON.stringify(nodes);
    for(const preview of [true,false]){
      const result=run(preview);
      expect(result.nodes).toBeUndefined();
      expect(result.response.conflict).toBeDefined();
      expect(result.response.applied).toBe(false);
    }
    expect(JSON.stringify(nodes)).toBe(frozen);
  });
  it('permits a non-destructive addition in blank legacy space',()=>{
    const {doc,layout}=fixture();
    delete doc.extensions['wms.layoutSource'];
    const next=planCity(doc,{id:'clear',zones:[{id:'empty',kind:'park',name:'绿地',polygon:rect(30,650,110,85)}]});
    expect(mainLayout(next.document)!.blocks).toContainEqual(layout.blocks[0]);
  });
  it('blocks undo behind a later peer edit, then reverses and redoes from other members',()=>{
    const {nodes,run}=atlas(),result=run();
    const step={child:'city',parent:'region',members:result.response.report!.affectedNodes!,planId:plan.id};
    const managers=new Map(step.members.map(id=>[id,createUndoManager(nodes[id])]));
    for(const [id,m] of managers)m.push(result.nodes![id],step);
    const world=managers.get('world')!;
    world.push({...world.getCurrent(),meta:{...world.getCurrent().meta,title:'手动标题'}});
    expect(historyPeers(step,'ward','undo',managers,nodes)).toBeUndefined();
    expect(world.getCurrent().meta.title).toBe('手动标题');
    world.undo();
    expect(historyPeers(step,'ward','undo',managers,nodes)).toEqual(['city','region','world']);
    for(const m of managers.values())m.undo();
    expect(world.getCurrent().layers.routes).toEqual(nodes.world.layers.routes);
    expect(historyPeers(step,'world','redo',managers,nodes)).toEqual(['city','region','ward']);
    for(const m of managers.values())m.redo();
    expect(mainLayout(managers.get('ward')!.getCurrent())!.stationYards).toHaveLength(1);
  });
  it('saves the actual applied station, then saves again after a cross-map undo and redoes on another map',async()=>{
    const {nodes,run}=atlas(),result=run();
    const step={child:'city',parent:'region',members:result.response.report!.affectedNodes!,planId:plan.id};
    const managers=new Map(step.members.map(id=>[id,createUndoManager(nodes[id])]));
    for(const [id,m] of managers)m.push(result.nodes![id],step);
    const zip=await packWorldMapZip({nodes:result.nodes!,assets:new Map(),
      manifest:saveHistory(result.manifest!,result.nodes!,managers)});
    const loaded=await unpackWorldMapZip(zip);
    const opened=openHistory(loaded.manifest,loaded.nodes);
    expect(opened.status).toBe('restored');
    const edge=opened.managers.get('ward')!.linkedStep('undo')!;
    expect(edge.planId).toBe(plan.id);
    expect(historyPeers(edge,'ward','undo',opened.managers,loaded.nodes)).toEqual(['city','region','world']);
    for(const [id,m] of opened.managers){
      loaded.nodes[id]=m.undo()!;
      expect(JSON.parse(serializeDocument(loaded.nodes[id]))).toEqual(JSON.parse(serializeDocument(nodes[id])));
    }
    const db=new IndexedDbStorageAdapter({indexedDb:null});
    await db.saveAtlas(saveHistory(loaded.manifest,loaded.nodes,opened.managers),loaded.nodes);
    const draft=(await db.loadAtlas(loaded.manifest.atlasId))!;
    const redos=openHistory(draft.manifest,draft.nodes);
    expect(redos.status).toBe('restored');
    const redo=redos.managers.get('world')!.linkedStep('redo')!;
    expect(historyPeers(redo,'world','redo',redos.managers,draft.nodes)).toEqual(['city','region','ward']);
    for(const [id,m] of redos.managers)
      expect(JSON.parse(serializeDocument(m.redo()!))).toEqual(JSON.parse(serializeDocument(result.nodes![id])));
    expect(withoutHistory(draft.manifest).extensions?.['wms.undoHistory']).toBeUndefined();
  });
  it('keeps later local work in front of a linked undo, including when the local edit is itself undone',()=>{
    const {nodes,run}=atlas(),result=run();
    const step={child:'city',parent:'region',members:result.response.report!.affectedNodes!,planId:plan.id};
    const mm=new Map(step.members.map(id=>[id,createUndoManager(nodes[id])]));
    for(const [id,m] of mm)m.push(result.nodes![id],step);
    const live=result.nodes!;
    const ward=structuredClone(live.ward);
    mainLayout(ward)!.streets[0].name='已调整的街名';
    mm.get('ward')!.push(ward);
    live.ward=ward;
    const saved=saveHistory(result.manifest!,live,mm);
    const {managers}=openHistory(saved,live);
    const batch=managers.get('city')!.linkedStep('undo')!;
    expect(historyPeers(batch,'city','undo',managers,live)).toBeUndefined();
    expect(mainLayout(managers.get('ward')!.getCurrent())!.streets[0].name).toBe('已调整的街名');
    live.ward=managers.get('ward')!.undo()!;
    const reopened=openHistory(saveHistory(saved,live,managers),live).managers;
    expect(historyPeers(reopened.get('city')!.linkedStep('undo')!,'city','undo',reopened,live)).toHaveLength(3);
    expect(mainLayout(reopened.get('ward')!.redo()!)!.streets[0].name).toBe('已调整的街名');
  });
  it('validates archive and transaction commands before dispatch',()=>{
    expect(validateCommandPayload('atlas:load',{archive:new Blob(['x'])}).ok).toBe(false);
    expect(validateCommandPayload('atlas:export',{}).ok).toBe(true);
    expect(validateCommandPayload('atlas:export',{mode:'share'}).ok).toBe(true);
    expect(validateCommandPayload('atlas:export',{mode:'personal'}).ok).toBe(true);
    expect(validateCommandPayload('atlas:export',{mode:'shared'}).ok).toBe(false);
    expect(validateCommandPayload('atlas:export',{stripHistory:true}).ok).toBe(false);
    expect(validateCommandPayload('atlas:navigate',{nodeId:''}).ok).toBe(false);
    expect(validateCommandPayload('atlas:history',{planId:'abc',direction:'delete'}).ok).toBe(false);
  });
});

describe('Share only the current atlas',()=>{
  it('opens as a separate project, with no archived data or undo and with the source still undoable',async()=>{
    const {nodes,run}=atlas(), result=run(), live=result.nodes!;
    const secret='deleted-record-974';
    nodes.city.meta.title=secret;
    const managers=new Map(Object.keys(nodes).map(id=>[id,createUndoManager(nodes[id])]));
    const step={child:'city',parent:'region',members:result.response.report!.affectedNodes!,planId:plan.id};
    for(const [id,m] of managers)m.push(live[id],step);
    const doc=live.ward;
    doc.timeline.base.label=secret;
    doc.timeline.snapshots.push({...doc.timeline.base,id:'past'});
    doc.timeline.eventLog.push({id:'tag',actor:secret,timestamp:doc.meta.updatedAt,summary:secret,
      mutation:{type:'meta:update',patch:{title:secret}}});
    doc.assets[secret]={id:secret,purpose:'thumbnail',mimeType:'image/png'};
    doc.extensions['vendor.private']={note:secret};
    doc.extensions['wms.streetLayout'].oldLayout={notes:secret};
    doc.extensions['wms.atlasWindow'].legacyArchive=secret;
    Object.assign(doc,{oldState:secret});
    Object.assign(doc.meta,{priorNames:[secret]});
    Object.assign(result.manifest!.nodes.city,{previousTitle:secret});
    live.city.extensions['wms.cityBlueprint']={landmarks:[{name:secret}]};
    const source=saveHistory(result.manifest!,live,managers);
    const before=JSON.stringify([source,live]);
    const copy=shareAtlas(source,live);
    const packed=await packWorldMapZip({...copy,assets:new Map()});
    const read=await unpackWorldMapZip(packed);
    expect(read.manifest.atlasId).not.toBe(source.atlasId);
    expect(Object.keys(read.nodes).sort()).toEqual(Object.keys(live).sort());
    expect(JSON.stringify(read)).not.toContain(secret);
    expect(openHistory(read.manifest,read.nodes).status).toBe('empty');
    expect(mainLayout(read.nodes.ward)!.stationYards).toHaveLength(1);
    for(const d of Object.values(read.nodes)){
      expect(d.timeline.base.state.layers).toEqual(d.layers);
      expect(d.timeline.snapshots).toEqual([]);
      expect(d.timeline.eventLog).toEqual([]);
    }
    expect(JSON.stringify([source,live])).toBe(before);
    expect(managers.get('city')!.undo()!.meta.title).toBe(secret);
  });
  it('repackages only live backdrops and removes orphan sheets, retired bridges and previous asset names',async()=>{
    const {nodes,manifest}=atlas(),root=nodes.world;
    const kept=new Blob(['visible image'],{type:'image/png'}),removed=new Blob(['never shared'],{type:'image/png'});
    const hash=await computeBlobHash(kept),old=await computeBlobHash(removed);
    root.assets.bg={id:'bg',hash,mimeType:kept.type,purpose:'backdrop',filename:'private-photo.png'};
    root.assets.old={id:'old',hash:old,mimeType:removed.type,purpose:'backdrop'};
    root.view.backdrop={assetId:'bg',hash,mimeType:kept.type,width:1,height:1,byteSize:kept.size,brightness:1,opacity:1};
    manifest.nodes.ward.parentAnchorRef={entityId:'removed-town',layer:'settlements',position:[50,50]};
    mainLayout(nodes.city)!.structure={heightM:42,bodies:[],supports:[],breaches:[],initialBuildings:10,
      phase:'broken',destroyed:1,lost:[{id:'private-street',kind:'street',points:[[1,1],[2,2]],width:1,elevated:true}]};
    const archive=await packWorldMapZip({manifest,nodes,assets:new Map([
      [hash,{blob:kept,mimeType:kept.type}],[old,{blob:removed,mimeType:removed.type}]])});
    const copy=await unpackWorldMapZip(await shareWorldMapZip(archive));
    expect([...copy.assets.keys()]).toEqual([hash]);
    expect(await copy.assets.get(hash)!.text()).toBe('visible image');
    expect(copy.nodes.ward).toBeUndefined();
    expect(mainLayout(copy.nodes.city)!.structure).toMatchObject({lostSpanCount:1,lost:[]});
    expect(JSON.stringify(copy)).not.toMatch(/private-photo|private-street|removed-town/);
    expect((await unpackWorldMapZip(archive)).assets.size).toBe(2);
  });
  it('bakes a real deletion into a legacy-compatible copy, without resurrecting deleted streets or channels',()=>{
    const {manifest,nodes}=atlas();
    const name='obsolete-road';
    const ward=nodes.ward;
    const st=mainLayout(ward)!.streets[0];
    st.name=name;
    const t=ward.extensions['wms.atlasWindow'];
    t.bindings={original:features(ward)};
    const street=features(ward).find(f=>f.id===st.id)!;
    nodes.ward=cutFeature(ward,street,0);
    const win=nodes.ward.extensions['wms.atlasWindow'];
    win.rivers=[{id:'gone',name,points:[[0,0],[10,10]],widths:[1,1],flow:1}];
    nodes.ward.extensions['wms.channelEdits']={removed:['gone'],lines:win.rivers};
    const copy=shareAtlas(manifest,nodes);
    expect(JSON.stringify(nodes)).toContain(name);
    expect(JSON.stringify(copy)).not.toContain(name);
    expect(pending(copy.nodes.ward)).toEqual([]);
    expect(copy.nodes.ward.extensions['wms.atlasWindow'].rivers).toEqual([]);
    expect(mainLayout(copy.nodes.ward)!.streets.some(s=>s.id===st.id)).toBe(false);
  });
  it('never keeps the uncut geometry behind a shortened custom channel in the world',()=>{
    const {manifest,nodes}=atlas(),d=nodes.world;
    const line={id:'river-x',name:'合流',points:[[5,5],[10,5]],widths:[1,2],flow:1};
    d.extensions['wms.geography']={rivers:[{id:line.id,name:'former course',points:[[5,5],[10,5],[41,27]]}]};
    d.extensions['wms.channelEdits']={lines:[line]};
    const first=shareAtlas(manifest,nodes);
    const second=shareAtlas(first.manifest,first.nodes);
    for(const copy of [first,second]){
      expect(JSON.stringify(copy)).not.toContain('former course');
      expect(buildRenderScene(copy.nodes.world).rivers.find(r=>r.id===line.id)?.points).toEqual(line.points);
    }
  });
});

describe('Import a city plan as one safe operation',()=>{
  it('reserves a civil airport with a 45 m runway and road access, respecting all fixed objects',()=>{
    const {doc,layout}=fixture();
    layout.metersPerUnit=10;
    layout.streets[0].kind='arterial';
    layout.metropolis={hubs:[[100,100]],axes:[],angle:0,form:'linear'};
    const field:CityPlan={id:'fly',points:[{id:'a',kind:'airport',position:[600,380],
      sizeMeters:[3000,1100],name:'河口机场'}]};
    const apply=()=>runPlanCommand(doc,0,{mapId:doc.meta.id,plan:field});
    const trial=apply();
    expect(trial.response.applied,trial.response.conflict?.reason).toBe(true);
    const l=mainLayout(trial.document!)!,a=l.airports![0];
    expect(a.runway[2][1]-a.runway[0][1]).toBeCloseTo(4.5);
    expect(a.stands.length).toBeGreaterThan(5);
    expect(l.streets.find(s=>s.id===a.accessId)?.points[0]).toEqual(trial.response.report!.sites[0].entrance);
    expect(layout.airports).toBeUndefined();
    expect(runPlanCommand(trial.document!,1,{mapId:doc.meta.id,plan:{...field,id:'again'}}).response.applied).toBe(false);
    layout.streets[1].manual=true;
    expect(apply().response.applied).toBe(false);
    field.points![0].policy='auto';
    const result=apply();
    expect(result.response.applied).toBe(true);
    expect(apply().response.report).toEqual(result.response.report);
    delete layout.metropolis;
    expect(apply().response.applied).toBe(false);
  });
  it('reserves the measured station and approaches before placing blocks and roofs, also after reload',()=>{
    const {doc}=fixture(),initial=JSON.stringify(doc);
    const request={mapId:doc.meta.id,plan};
    expect(validateCommandPayload('city:plan',request).ok).toBe(true);
    const trial=runPlanCommand(doc,4,{...request,dryRun:true});
    expect(trial.document).toBeUndefined();
    expect(trial.response).toMatchObject({applied:false,revision:4,report:{rebuiltBlocks:1}});
    const result=runPlanCommand(doc,4,{...request,expectedRevision:trial.response.revision});
    expect(result.response).toMatchObject({applied:true,revision:5,report:trial.response.report});
    expect(JSON.stringify(doc)).toBe(initial);
    const parsed=parseDocumentJson(serializeDocument(result.document!));
    if(!parsed.ok)throw Error(JSON.stringify(parsed.errors));
    const l=buildRenderScene(parsed.document).streetLayout!;
    const y=l.stationYards![0],rail=l.streets.find(s=>s.id===y.railId)!;
    expect(rail.points).toContainEqual([600,380]);
    expect(rail.points).toEqual(result.response.report!.paths[0].points);
    expect(y.site).toEqual(rect(460,340,280,80));
    expect(l.streets.find(s=>s.id===y.accessId)?.points).toEqual([[600,420],[600,500]]);
    const roofs=l.blocks.flatMap(b=>b.buildings);
    expect(roofs.some(b=>b.id==='keep')).toBe(true);
    expect(roofs.some(b=>hits(b.polygon,y.site)||hits(b.polygon,strip([60,380],[1260,380],7.999)))).toBe(false);
    const counts=result.response.report!.zones.map(z=>z.buildings);
    expect(counts[0]).toBeGreaterThan(0);expect(counts[3]).toBeGreaterThan(0);
    expect(counts[1]+counts[2]).toBe(0);
    const oldCity=synthesizeFineUrbanBuildings({...l,style:'walled_city'});
    const visible=new Set(oldCity.buildings.map(h=>h.id));
    expect(l.blocks.filter(b=>b.planId).flatMap(b=>b.buildings).every(b=>visible.has(b.id))).toBe(true);
    expect(parsed.document.extensions[PLAN_KEY]).toBeDefined();
    expect(runPlanCommand(parsed.document,5,request).response.conflict?.id).toBe('batch');
    expect(runPlanCommand(doc,5,{...request,expectedRevision:4}).document).toBeUndefined();
    expect(runPlanCommand(doc,4,{...request,mapId:'wrong'}).document).toBeUndefined();
  });
  it('rejects the entire batch for an occupied manual block, station, house, or edited road',()=>{
    for(const type of ['block','street','house','channel']){
      const {doc,layout}=fixture();
      if(type==='street')layout.streets[1].manual=true;
      if(type==='block')layout.blocks[0].manual=true;
      if(type==='house')layout.blocks[0].buildings[1].locked=true;
      if(type==='channel')doc.extensions['wms.channelEdits']={lines:[{points:[[100,380],[800,380]]}]};
      const before=structuredClone(doc);
      const r=runPlanCommand(doc,0,{mapId:doc.meta.id,plan});
      expect(r.response.conflict).toBeDefined();expect(r.document).toBeUndefined();
      expect(doc).toEqual(before);
    }
    const {doc,layout}=fixture();
    layout.streets.push({id:'outside',kind:'street',manual:true,width:7,points:[[12,788],[1320,820]]});
    const next=planCity(doc,plan).document;
    expect(mainLayout(next)!.streets.find(v=>v.id==='outside')).toEqual(layout.streets.at(-1));
    expect(()=>planCity(next,{...plan,id:'second'})).toThrow();
  });
  it('rejects bad shapes, conflicting ids, unsupported fields and missing references',()=>{
    const {doc}=fixture(),mapId=doc.meta.id;
    for(const bad of [{...plan,override:true},{...plan,points:[plan.points![0],plan.points![0]]},{id:'empty'}]){
      expect(validateCommandPayload('city:plan',{mapId,plan:bad}).ok).toBe(false);
    }
    expect(()=>planCity(doc,{id:'test',lines:plan.lines})).toThrow(/引用/);
    const zone=plan.zones![0];
    expect(()=>planCity(doc,{id:'x',zones:[zone,{...zone,id:'other'}]})).toThrow(/重叠/);
    expect(()=>planCity(doc,{id:'x',zones:[{...zone,polygon:[[0,0],[30,30],[0,30],[40,0]]}]})).toThrow();
  });
  it('measures river crossing permissions locally and does not elevate the entire railway',()=>{
    const {doc}=fixture(),river={id:'water',name:'水道',kind:'river' as const,via:[[940,50],[940,467]] as Vec2[]};
    const line=plan.lines![0];
    expect(()=>planCity(doc,{...plan,lines:[line,river]})).toThrow(/水面/);
    const l=mainLayout(planCity(doc,{...plan,lines:[{...line,bridge:true},river]}).document)!;
    const rail=l.streets.find(s=>s.kind==='rail')!;
    expect(rail.elevated).toBeFalsy();
    expect(l.waterFeatures[0].bridges).toContainEqual(expect.objectContaining({railId:rail.id,position:[940,380]}));
  });
  it('keeps required controls when automatically routing and only moves a point within the requested radius',()=>{
    const {doc,layout}=fixture();
    layout.blocks.push({id:'protected',manual:true,kind:'park',polygon:rect(700,650,90,80),buildings:[]});
    const line={id:'road',kind:'road' as const,name:'路',via:[[50,690],[500,690],[1150,690]] as Vec2[]};
    expect(()=>planCity(doc,{id:'a',lines:[line]})).toThrow();
    const r=planCity(doc,{id:'b',lines:[{...line,routing:'auto'}]}).report;
    expect(r.paths[0].points).toContainEqual([500,690]);expect(r.paths[0].points.length).toBeGreaterThan(3);
    const goal:CityPlan={id:'nearby',points:[{id:'m',name:'市集',kind:'market',sizeMeters:[26,25],position:[750,686]}]};
    expect(()=>planCity(doc,goal)).toThrow();
    const off=planCity(doc,{...goal,points:[{...goal.points![0],policy:'near',radiusMeters:110}]}).report.sites[0].offsetMeters;
    expect(off).toBeGreaterThan(0);expect(off).toBeLessThanOrEqual(110);
  });
  it('keeps the active layer and refuses a bad second landing without leaking the first',()=>{
    const {doc,layout}=fixture();
    doc.extensions['wms.streetLayoutsByLayer']={surface:layout,upper:structuredClone(layout)};
    const links:CityPlan={id:'tiers',links:[{id:'lift',kind:'elevator',position:[860,750],fromLayerId:'surface',toLayerId:'upper',name:'电梯'}]};
    const result=planCity(doc,links);
    for(const l of Object.values(layersOf(result.document)!))expect(l.verticalLinks).toHaveLength(1);
    expect(result.document.verticalPortals!.at(-1)?.label).toBe('电梯');
    layersOf(doc)!.upper.blocks.push({id:'private',manual:true,polygon:rect(850,740,20,20),kind:'park',buildings:[]});
    expect(()=>planCity(doc,links)).toThrow(/落脚/);
    expect(mainLayout(doc)!.verticalLinks).toBeUndefined();
  });
  it('keeps the park continuous, preserves named streets and skips an isolated access stub',()=>{
    const {doc,layout}=fixture();
    layout.streets.push(
      {id:'short',kind:'street',width:4,points:[[593,424],[611,424]]},
      {id:'in-park',kind:'alley',width:5,points:[[780,405],[780,675]]},
      {id:'avenue',kind:'street',name:'大道',width:14,points:[[802,401],[802,740]]},
    );
    const park=plan.zones![2];
    const l=mainLayout(planCity(doc,{...plan,zones:[park]}).document)!;
    const connection=l.streets.find(s=>s.id===l.stationYards![0].accessId);
    expect(connection?.connectsTo).toBe('south');
    expect(l.streets.find(s=>s.id==='avenue')).toEqual(layout.streets.at(-1));
    expect(l.streets.filter(s=>s.id.endsWith('in-park'))).toHaveLength(2);
    expect(l.blocks.filter(b=>b.kind==='park')).toHaveLength(2);
  });
  it('verifies island ownership, elevation and the entire footprint before construction',()=>{
    const {doc,layout}=fixture();
    layout.structure={bodies:[{id:'east',rim:rect(400,200,400,450),shift:[0,0],elevationM:880,thicknessM:25}],
      breaches:[],supports:[],phase:'aloft',lost:[],initialBuildings:2,destroyed:0,heightM:880};
    const point={...plan.points![0],kind:'library' as const,partId:'east',elevationMeters:880};
    const p={id:'test',points:[point]};
    expect(planCity(doc,p).report.sites[0]).toMatchObject({partId:'east',elevationMeters:880});
    expect(()=>planCity(doc,{...p,points:[{...point,elevationMeters:770}]})).toThrow(/高度/);
    expect(()=>planCity(doc,{...p,points:[{...point,position:[464,380]}]})).toThrow(/范围/);
  });
  it('recovers survey order after a sorted archive without restoring retired geometry',()=>{
    const initial=['route_2','route_5','route_12'].map(id=>({kind:'road' as const,id,name:id,points:[]}));
    const edited={id:'route_2',waypoints:[[234,156]]};
    const saved=[{id:'route_12'},edited,{id:'new'}];
    const ordered=orderedCityRoutes(saved,initial);
    expect(ordered.map(r=>r.id)).toEqual(['route_2','route_12','new']);
    expect(ordered[0]).toBe(edited);
    expect(saved[0].id).toBe('route_12');
  });
  it('uses the same constraints in a fresh generator call with no host or browser',()=>{
    const cityPlan:CityPlan={id:'new',points:[{id:'m',name:'市集',kind:'market',sizeMeters:[22,16],position:[824,518],policy:'auto'}]};
    const d=generateSettlementStreetMap({...context,cityPlan});
    expect(d.extensions[PLAN_KEY]).toBeDefined();
    expect(mainLayout(d)?.blocks.some(b=>b.planId&&b.name==='市集')).toBe(true);
  });
});
