import type {AtlasManifest,AviationCommand,AviationReport,AviationResponse,MapDocumentV1,PlanPoint,Vec2} from '../../schema';
import {aviationSchema,MAX_DOCUMENT_JSON_BYTES} from '../../schema';
import {PlanConflict} from '../../generators/city/planGeometry';
import {dist} from '../geometry';
import {airHubs,airServices,airportDemand,runwayDemand,serviceDemand} from '../world/aviation';
import {mainLayout} from './features';
import {meters} from './frame';
import {getWindow} from './terrain';
import {projectLayers} from './project';
import {runAtlasPlan} from './plan';

type Sheets=Record<string,MapDocumentV1>;
type Result={response:AviationResponse; nodes?:Sheets; manifest?:AtlasManifest};
type CityRequest=NonNullable<AviationCommand['cities']>[number];
const sizes:Vec2[]=[[0,0],[2550,920],[3440,1540],[3940,2080],[4420,2510]];

/** A city's request is always one plan, even if several sites are needed.
 * Fallbacks are for inferred capacity only. Explicit sizes and counts are binding. */
function options(request:CityRequest,demand:number,existing:number,target:number,name:string,center:Vec2){
  const inputs=request.airports;
  const points:PlanPoint[]=[];
  for(let i=0;i<target-existing;i++){
    const input=inputs?.[i];
    const index=existing+i;
    const n=input?.runways??(index===0?runwayDemand(demand*(target>1?.8:1)):runwayDemand(demand*.13));
    points.push({id:input?.id??'field-'+(index+1),kind:'airport',
      name:input?.name??name.slice(0,60)+(index?'第'+('一二三四'[index]??(index+1))+'机场':'机场'),
      runways:n,position:input?.position??center,policy:input?.policy??(input?.position?'strict':'auto'),
      sizeMeters:input?.sizeMeters??sizes[n],bearing:input?.bearing,entrance:input?.entrance,
      radiusMeters:input?.radiusMeters});
  }
  const choices=[points];
  if(!inputs){
    let last=points;
    while(last.some(p=>p.runways!>1)){
      last=last.map(p=>{
        const runways=Math.max(1,p.runways!-1);
        return {...p,runways,sizeMeters:sizes[runways]};
      });
      choices.push(last);
    }
    if(request.count===undefined&&points.length>1)choices.push([points[0]],[last[0]]);
  }
  return choices;
}

/** Append only the new air layer to already open regional windows. No old
 * roads, rivers, municipal footprints or modified regional symbols are rebuilt. */
function distribute(manifest:AtlasManifest,nodes:Sheets,added:Set<string>,members:Set<string>){
  const root=manifest.rootNodeId,world=nodes[root];
  for(const stub of Object.values(manifest.nodes)){
    if(stub.parentNodeId!==root||stub.scaleKind!=='region'||stub.status!=='materialized')continue;
    const id=stub.nodeId,old=nodes[id],t=old&&getWindow(old);
    if(!t||t.airborne)continue;
    const projected=projectLayers({...world,zLayers:[],layers:{...world.layers,regions:[],
      routes:world.layers.routes.filter(r=>added.has(r.id))}},{...t,realms:[],provinces:[],rivers:[]}).layers;
    const pins=projected.annotations.filter(p=>added.has(p.id)&&
      !old.layers.annotations.some(a=>a.id===p.id&&a.extensions?.['wms.planRef']?.batch===p.extensions?.['wms.planRef']?.batch));
    if(!pins.length&&!projected.routes.length)continue;
    const used=new Set([...old.layers.routes,...old.layers.annotations,...old.layers.settlements].map(a=>a.id));
    if([...pins,...projected.routes].some(a=>used.has(a.id))||Math.abs(meters(old)*t.frame.zoom-meters(world))>1e-6)
      throw new PlanConflict(id,old.meta.title+' · 区域比例或已有编号冲突，保留原图');
    nodes[id]={...old,layers:{...old.layers,annotations:[...old.layers.annotations,...pins],
      routes:[...old.layers.routes,...projected.routes]}};
    members.add(id);
  }
}

/** All geometry is staged on copies. A rejected destination, occupied ward
 * or stale sheet cancels all additions, not just the last route. */
export function runAviationPlan(manifest:AtlasManifest,source:Sheets,active:string,revision:number,input:AviationCommand):Result{
  const original=source[active],root=manifest.rootNodeId,world=source[root];
  const status={mapId:original.meta.id,revision,applied:false};
  const parsed=aviationSchema.safeParse(input);
  if(!parsed.success)return {response:{...status,conflict:{id:input?.id,reason:parsed.error.issues[0].message}}};
  const cmd=parsed.data;
  try{
    if(cmd.mapId!==original.meta.id||cmd.expectedRevision!==undefined&&cmd.expectedRevision!==revision)
      throw new PlanConflict(cmd.id,'地图或版本已变化，请重新读取和试算');
    const standalone=world?.scaleKind==='settlement';
    if(!world||(!standalone&&!['modern','mixed'].includes(world.view.eraPreset??''))||
      (active!==root&&original.scaleKind!=='settlement'))
      throw new PlanConflict(cmd.id,'请在现代世界图或现代城市图规划民航，其他时代与浮空航线保持原状');
    const nodes={...source},members=new Set<string>(),aliases=new Map<string,string>(),added=new Set<string>();
    const refs=new Map<string,string>();
    const report:AviationReport={id:cmd.id,affectedNodes:[],cities:[],airports:[],routes:[]};
    for(const stub of Object.values(manifest.nodes)){
      if(stub.scaleKind!=='settlement'||!nodes[stub.nodeId]||stub.status!=='materialized')continue;
      const d=nodes[stub.nodeId];
      if(mainLayout(d)?.style==='modern_city'&&!getWindow(d)?.airborne)
        refs.set(stub.nodeId,stub.parentAnchorRef?.entityId??stub.nodeId);
    }
    if(standalone&&!refs.has(root))throw new PlanConflict(cmd.id,'独立城市图需要现代地面城市布局');
    const prior=airHubs(world,refs);
    const requests:CityRequest[]=cmd.cities??(cmd.routes?[]:
      (active===root?[...refs.keys()].sort():[active]).map(nodeId=>({nodeId})));
    if(requests.length>24)throw new PlanConflict(cmd.id,'单批请指定至多 24 张城市图');
    const planned=new Set<string>();
    let nextManifest=manifest;
    for(const request of requests){
      const id=request.nodeId,doc=nodes[id],cityId=refs.get(id);
      const city=world.layers.settlements.find(s=>s.id===cityId);
      if(!cityId||!doc||(!standalone&&(!city||city.status!=='thriving'||!getWindow(doc))))
        throw new PlanConflict(id,'需要已生成并与上级对齐的现代城市图，保留旧图和原有设施');
      if(planned.has(cityId))throw new PlanConflict(id,'同一城市有多张详图，请指定其中一张');
      planned.add(cityId);
      const layout=mainLayout(doc)!;
      const existing=layout.airports?.length??0;
      const demand=city?serviceDemand(city,world.layers.routes,layout.metropolis?.hubs.length):
        layout.cityScale==='megacity'?16:layout.cityScale==='grand_city'?4:1;
      const nearby=city&&prior.some(a=>a.cityId===cityId&&dist(a.position,city.position)*meters(world)<35000);
      const recommended=Math.max(0,airportDemand(demand)-(nearby&&demand<4?1:0));
      const target=request.airports?existing+request.airports.length:request.count??Math.max(existing,recommended);
      const item:AviationReport['cities'][number]={nodeId:id,demand,target};
      report.cities.push(item);
      if(target<existing)throw new PlanConflict(id,'指定数量少于已有机场，规划不会删除现有机场');
      if(target===existing){
        item.reason=existing?'现有机场已满足目标':nearby?'已有邻近区域机场':'暂无独立机场需求';
        continue;
      }
      const center:Vec2=layout.coreCenter??[doc.coordinateSystem.width/2,doc.coordinateSystem.height/2];
      const name=city?.name??doc.meta.title.replace(/街道图$| · 城市$/,'');
      let reason='未找到可用场地';
      const choices=options(request,demand,existing,target,name,center);
      for(const points of choices){
        const result=runAtlasPlan(nextManifest,nodes,id,revision,{mapId:doc.meta.id,plan:{id:cmd.id,points}});
        if(!result.nodes||!result.manifest){
          reason=result.response.conflict?.reason??reason;
          if(!points.some(p=>p.id===result.response.conflict?.id))break;
          continue;
        }
        Object.assign(nodes,result.nodes);nextManifest=result.manifest;
        for(const node of result.response.report!.affectedNodes!)members.add(node);
        for(const [i,s] of result.response.report!.sites.entries()){
          const key='plan:'+id+':'+cmd.id+':'+s.id;
          if(request.airports){
            if(prior.some(a=>a.id===s.id))throw new PlanConflict(s.id,'机场别名与既有机场编号冲突');
            aliases.set(s.id,key);
          }
          if(standalone){
            report.airports.push({id:key,cityId,nodeId:id,name:points[i].name,runways:points[i].runways!,
              position:s.position,site:s.footprint});
          }else{
            const pin=nodes[root].layers.annotations.find(a=>a.id===key);
            if(!pin||!pin.polygon?.every(([x,y])=>x>=0&&y>=0&&x<=world.coordinateSystem.width&&y<=world.coordinateSystem.height))
              throw new PlanConflict(id,'机场投影超出世界范围，未改动任何地图');
            added.add(key);
          }
        }
        if(points.length+existing<target||points.some((p,i)=>p.runways!==choices[0][i]?.runways))
          item.reason='受地形或保护用地限制，已缩小方案';
        break;
      }
      if(!members.has(id)){
        if(request.airports||request.count!==undefined||cmd.cities||active!==root||standalone)
          throw new PlanConflict(id,name+' · '+reason);
        item.reason=reason;
      }
    }
    if(!standalone){
      const hubs=airHubs(nodes[root],refs);
      for(const hub of hubs){
        const pin=nodes[root].layers.annotations.find(a=>a.id===hub.id);
        const nodeId=pin?.extensions?.['wms.planRef']?.city;
        report.airports.push({id:hub.id,name:hub.name,cityId:hub.cityId,position:hub.position,
          runways:hub.runways,...(typeof nodeId==='string'?{nodeId,site:pin?.polygon}:{})});
      }
      const links=airServices(nodes[root],hubs,cmd,aliases);
      if(links.length){
        const old=nodes[root];
        nodes[root]={...old,layers:{...old.layers,routes:[...old.layers.routes,...links]}};
        members.add(root);
      }
      for(const r of links){
        const distanceKm=Math.round(dist(r.waypoints[0],r.waypoints.at(-1)!)*meters(world)/1000);
        report.routes.push({id:r.id,name:r.name,fromId:r.fromId!,toId:r.toId!,distanceKm});
        added.add(r.id);
      }
      if(added.size)distribute(nextManifest,nodes,added,members);
    }else if(cmd.routes?.length)throw new PlanConflict(cmd.id,'独立城市图没有其他城市，请在世界图上连接机场');
    if(members.size){
      report.affectedNodes=[active,...[...members].filter(k=>k!==active)];
      for(const id of members)if(new TextEncoder().encode(JSON.stringify(nodes[id])).length>MAX_DOCUMENT_JSON_BYTES)
        throw new PlanConflict(id,'联动后地图超出可保存上限，已保留原状');
    }
    if(cmd.dryRun||!members.size)return {response:{...status,report}};
    return {nodes,manifest:nextManifest,response:{...status,revision:revision+1,applied:true,report}};
  }catch(e){
    if(!(e instanceof PlanConflict))throw e;
    return {response:{...status,conflict:{id:e.id,reason:e.message}}};
  }
}
