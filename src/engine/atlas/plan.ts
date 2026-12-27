import type { AtlasManifest, BoundaryAnchor, CityPlan, MapDocumentV1, PlanCommand, PlanReport, PlanResponse, Vec2 } from '../../schema';
import { cityPlanSchema } from '../../schema/cityPlan';
import { MAX_DOCUMENT_JSON_BYTES } from '../../schema/validate';
import { deepClone } from '../utils';
import { geographyRevision } from '../atlasTree';
import { meters, toParent, type AtlasFrame } from './frame';
import { getWindow } from './terrain';
import { updateDistrict } from './planDistrict';
import { runPlanCommand } from '../../generators/city/cityPlan';
import { centre, PlanConflict } from '../../generators/city/planGeometry';

type Sheets=Record<string,MapDocumentV1>;
type Result={response:PlanResponse;nodes?:Sheets;manifest?:AtlasManifest};
const zoneColors={residential:'#ba8032',commercial:'#a95876',industrial:'#7b718f',
  park:'#29865b',plaza:'#487787',reserve:'#739752'};

function verifyFrame(child:MapDocumentV1,parent:MapDocumentV1){
  const f=getWindow(child)?.frame;
  if(!f||!Array.isArray(f.origin)||!Number.isFinite(f.origin[0]+f.origin[1]+f.parentMeters)||
    Math.abs(meters(parent)-f.parentMeters)>1e-6||Math.abs(meters(child)*f.zoom-f.parentMeters)>1e-6||
    f.width!==child.coordinateSystem.width||f.height!==child.coordinateSystem.height)
    throw new PlanConflict(child.meta.id,child.meta.title+' · 坐标或比例不一致，未改动任何地图');
  return f;
}

// Only publish the additions. No existing route is spliced, replaced or
// removed. The displayed centreline follows the accepted path, including
// throat points and detours, rather than the host's proposed control points.
function publish(parent:MapDocumentV1,chain:AtlasFrame[],city:string,plan:CityPlan,report:PlanReport,main:string){
  const doc=deepClone(parent);
  const bindings=getWindow(doc)?.bindings;
  if(bindings)bindings.pinned=true;
  const xy=(p:Vec2)=>chain.reduce((v,f)=>toParent(f,v),p);
  const layer=chain[0].layer;
  const z=doc.zLayers?.find(a=>a.id===layer);
  const group=layer==='surface'||z?.kind==='surface'?doc.layers:z;
  if(!group)throw new PlanConflict(layer,'在上级图中找不到对应空间层');
  const used=new Set([doc.layers,...doc.zLayers??[]].flatMap(g=>
    [...g.routes??[],...g.annotations??[],...g.settlements??[]].map(a=>a.id)));
  function identity(item:{id:string;kind:string;layerId?:string;runways?:number}){
    const id='plan:'+city+':'+plan.id+':'+item.id;
    if(used.has(id))throw new PlanConflict(item.id,'上级已有相同编号，已保留原对象');
    used.add(id);
    return {id,source:'generated' as const,extensions:{'wms.planRef':{city,batch:plan.id,
      item:item.id,kind:item.kind,layerId:item.layerId??main,
      ...(item.kind==='airport'?{runways:item.runways??1}:{})}}};
  }
  const paths=report.paths.filter(p=>plan.lines!.some(l=>l.id===p.id&&l.kind!=='river'));
  for(const site of report.sites){
    const p=plan.points!.find(s=>s.id===site.id)!;
    (group.annotations??=[]).push({...identity(p),kind:'pin',position:xy(site.position),text:p.name,
      style:{color:'#216979',badge:p.kind},polygon:site.footprint.map(xy)});
  }
  for(const zone of plan.zones??[]){
    const polygon=zone.polygon.map(xy);
    (group.annotations??=[]).push({...identity(zone),kind:'area',text:zone.name,
      position:centre(polygon),polygon,style:{color:zoneColors[zone.kind]}});
  }
  for(const path of paths){
    const line=plan.lines!.find(l=>l.id===path.id)!;
    (group.routes??=[]).push({...identity(line),name:line.name,locked:true,
      kind:line.kind==='road'?'road':'railway',status:'active',waypoints:path.points.map(xy)});
  }
  return doc;
}

export function syncPlanAnchors(manifest:AtlasManifest,nodes:Sheets,members:string[]){
  const stubs={...manifest.nodes};
  for(const id of members){
    const anchors=nodes[id]?.extensions['wms.atlas']?.boundaryAnchors as BoundaryAnchor[]|undefined;
    if(stubs[id]?.scaleKind==='district'&&anchors)stubs[id]={...stubs[id],boundaryAnchors:deepClone(anchors)};
  }
  return {...manifest,nodes:stubs};
}

/** A host command is one optimistic transaction, including previews. No
 * archive node or undo stack is touched before the last check succeeds. */
export function runAtlasPlan(manifest:AtlasManifest,source:Sheets,active:string,revision:number,request:PlanCommand):Result{
  const original=source[active];
  const trial=runPlanCommand(original,revision,{...request,dryRun:false});
  if(!trial.document||!trial.response.report)return {response:trial.response};
  const report=trial.response.report,city=trial.document;
  const nodes={...source,[active]:city};
  const members=[active];
  const plan=cityPlanSchema.parse(request.plan);
  try{
    const chain:AtlasFrame[]=[];
    if(report.sites.length||report.zones.length||plan.lines?.some(r=>r.kind!=='river')){
      let id=active;
      while(manifest.nodes[id]?.parentNodeId){
        const parent=manifest.nodes[id].parentNodeId!;
        if(!source[parent]||members.includes(parent))throw new PlanConflict(id,'缺少上级图或图册层级异常');
        chain.push(verifyFrame(source[id],source[parent]));
        nodes[parent]=publish(source[parent],chain,active,plan,report,city.view.activeZLayerId??'surface');
        members.push(parent);
        id=parent;
      }
    }
    let newRevision:string|undefined;
    for(const stub of Object.values(manifest.nodes)){
      if(stub.scaleKind!=='district'||stub.parentNodeId!==active||stub.status!=='materialized')continue;
      const id=stub.nodeId;
      if(!source[id])throw new PlanConflict(id,'找不到已生成的街区');
      verifyFrame(source[id],original);
      const next=updateDistrict(source[id],original,city,plan.id);
      if(!next)continue;
      const window=getWindow(next)!;
      window.parentRevision=newRevision??=geographyRevision(city);
      nodes[id]=next;
      members.push(id);
    }
    report.affectedNodes=members;
    for(const id of members)if(new TextEncoder().encode(JSON.stringify(nodes[id])).length>MAX_DOCUMENT_JSON_BYTES)
      throw new PlanConflict(id,'联动后地图超过可保存上限，全部保留原状');
    if(request.dryRun)return {response:{...trial.response,applied:false,revision}};
    return {response:trial.response,nodes,manifest:syncPlanAnchors(manifest,nodes,members)};
  }catch(e){
    if(!(e instanceof PlanConflict))throw e;
    return {response:{applied:false,revision,mapId:original.meta.id,conflict:{id:e.id,reason:e.message}}};
  }
}
