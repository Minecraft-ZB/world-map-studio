import type { CityPlan, MapDocumentV1, PlanCommand, PlanReport, PlanResponse, StreetLayoutScene,
  StreetSegment, Vec2 } from '../../schema';
import { cityPlanSchema } from '../../schema/cityPlan';
import { MAX_DOCUMENT_JSON_BYTES } from '../../schema/validate';
import { deepClone } from '../../engine/utils';
import { CHANNEL_KEY, layersOf, mainLayout } from '../../engine/atlas/features';
import { getWindow } from '../../engine/atlas/terrain';
import { crossingSpans } from './terminus';
import { dist } from '../../engine/geometry';
import { polyPolylineCloserThan } from './geometry';
import { buildRibbonPolygon, makeRectPoly } from './polylineOps';
import { centre, contains, detour, hits, insideRing, partition, PlanConflict, segments, strip, type Area } from './planGeometry';
import { accessToStreet, boxAt, buildSite, cutLocalStreets, isFixed, overlaps, siteGeometry, type Site } from './planSites';
import { buildZone, clearLots, corridor, type PlotPlan } from './planParcels';
import { airportOptions, levelRunway } from './airport';
import { fieldFits } from '../../schema/airfield';

export const PLAN_KEY='wms.cityPlans';
type History = {batches:{plan:CityPlan; report:PlanReport}[]};
type Floor = {id:string; layout:StreetLayoutScene};

export function uncertainLayout(doc:MapDocumentV1){
  const survey=getWindow(doc);
  return doc.extensions['wms.layoutSource']?.version!==1 ||
    !!(doc.extensions['wms.atlasWindow']&&(!survey?.bindings||survey.bindings.legacy));
}

function manualPathsFor(doc:MapDocumentV1,layerId:string,l:StreetLayoutScene,m:number) {
  const paths:Area[]=l.streets.filter(s=>s.manual||s.locked||s.planId).map(s=>s.points);
  const lots:Area[]=[];
  for(const item of (doc.extensions[CHANNEL_KEY]?.lines??[]) as {points:Area}[])paths.push(item.points);
  for(const group of [doc.layers,doc.zLayers?.find(deck=>deck.id===layerId)]){
    for(const s of group?.settlements??[])if(s.locked||s.source!=='generated')lots.push(boxAt(s.position,6/m));
    for(const r of group?.routes??[])if(r.locked||r.source!=='generated')paths.push(r.waypoints);
  }
  return {paths,lots};
}

function planFloor(doc:MapDocumentV1,{id:layerId,layout:l}:Floor,plan:CityPlan,report:PlanReport){
  const m=l.metersPerUnit??doc.coordinateSystem.scale.unitsPerLogicalUnit;
  const {width:w,height:h}=doc.coordinateSystem;
  if(!(m>0))throw new PlanConflict(layerId,'缺少地图比例');
  const bound=([x,y]:Vec2)=>x>=0&&y>=0&&x<=w&&y<=h;
  const selected=(p:{layerId?:string})=>(p.layerId??doc.view.activeZLayerId??'surface')===layerId;
  const prefix='cp:'+plan.id+':';
  const bodies=l.structure?.bodies;
  const island=(p:Area)=>bodies?.find(b=>insideRing(p,b.rim));
  const onLand=(p:Area)=>!bodies||!!island(p);
  const water=l.waterFeatures.map(f=>f.polygon);
  const hard:Area[]=[
    ...l.airports?.map(a=>a.site)??[],
    ...l.landmarks?.map(b=>b.footprint)??[],...l.precincts?.map(b=>b.polygon)??[],
    ...l.stationYards?.map(y=>y.site)??[],...l.verticalLinks?.map(v=>boxAt(v.position,3/m))??[],
    ...[...l.blocks,...l.suburbZones??[]].filter(b=>b.terminal||b.manual||b.locked||b.planId||
      b.buildings.some(h=>h.manual||h.locked)).map(b=>b.polygon),
    ...l.structure?.breaches??[],
  ];
  const preserve=uncertainLayout(doc);
  if(preserve){
    // No proof of origin. A fresh-looking id, or a missing manual flag,
    // tells us nothing about who placed this building in an old project.
    hard.push(...l.blocks.map(b=>b.polygon),...l.suburbZones?.map(b=>b.polygon)??[]);
  }
  const walls=(l.walls??(l.wall?[l.wall]:[])).flatMap(wall=>segments([...wall.outerRing,wall.outerRing[0]])
    .map(([a,b])=>strip(a,b,wall.thickness/2)));
  hard.push(...walls);
  const fixed=l.streets.filter(s=>isFixed(s)&&s.railService!=='metro');
  const subways=l.streets.filter(s=>s.railService==='metro');
  const {paths:manualPaths,lots}=manualPathsFor(doc,layerId,l,m);
  if(preserve)manualPaths.push(...l.streets.map(s=>s.points));
  hard.push(...lots);
  const forbidden=(p:Area)=>overlaps(p,hard)||manualPaths.some(a=>polyPolylineCloserThan(p,a,2/m));
  const sites:Site[]=[];
  const zones:PlotPlan[]=[];
  const publicLand:Area[]=[];
  const additions:StreetSegment[]=[];
  const masks:Area[]=[];
  for(const zone of plan.zones?.filter(selected)??[]){
    const p=zone.polygon,pieces=partition(p,zone.id,true);
    if(!p.every(bound)||!onLand(p))throw new PlanConflict(zone.id,'规划区越界或跨越悬空边缘');
    if(forbidden(p)||overlaps(p,water))throw new PlanConflict(zone.id,preserve?
      '用地与旧工程中来源不明的地块、设施或水面冲突，已保留原图':'用地与水面、既有设施或手改内容冲突');
    if(zones.some(q=>pieces.some(piece=>q.pieces.some(part=>interiorOverlap(piece,part)))))
      throw new PlanConflict(zone.id,'规划区相互重叠');
    if(['park','plaza','reserve'].includes(zone.kind))publicLand.push(p);
    zones.push({zone,pieces,partId:island(p)?.id});
  }
  for(const point of plan.points?.filter(selected)??[]){
    const [a,b]=point.sizeMeters;
    if(point.kind==='station'&&(a<60||b<22))throw new PlanConflict(point.id,'站场不足 60 × 22 米');
    const airport=point.kind==='airport';
    if(airport&&(!l.metropolis||l.style!=='modern_city'))throw new PlanConflict(point.id,'民航机场需要现代城市路网');
    if(airport&&!fieldFits(point.sizeMeters,point.runways??1))
      throw new PlanConflict(point.id,'场地尺寸与跑道数量不匹配，请加大场地或减少跑道');
    const otherFields=airport?[...l.airports??[],...sites.filter(s=>s.point.kind==='airport')]:[];
    const choices=airport&&point.policy==='auto'?airportOptions(l,point,m):undefined;
    const radius=(point.policy==='auto'?Math.hypot(w,h):point.policy==='near'?(point.radiusMeters??0)/m:0);
    let reason='缺少合适的进场道路，请手动指定位置';
    let placed:Site|undefined;
    for(let i=0;i<=(choices?choices.length-1:radius?128:0);i++){
      const d=radius*(point.policy==='auto'?(i/128)**2.3:i/128);
      const p:Vec2=choices?.[i].position??[point.position[0]+Math.cos(i*2.4)*d,point.position[1]+Math.sin(i*2.4)*d];
      const s=siteGeometry(choices?{...point,bearing:choices[i].bearing}:point,p,m);
      // Test the same setback which clearLots will reserve. A nearby site
      // cannot be accepted if its apron would clip protected land.
      const f=makeRectPoly(...p,s.w/2+2/m,s.h/2+2/m,s.angle);
      if(!f.every(bound)||!onLand(f))reason='用地超出地图或岛体范围';
      else if(airport&&point.policy==='auto'&&otherFields.some(field=>dist(field.position,p)*m<Math.max(12000,a*3)))
        reason='与已有机场的服务范围重叠';
      else if((point.partId!==undefined&&point.partId!==island(f)?.id)||
        (point.elevationMeters!==undefined&&point.elevationMeters!==island(f)?.elevationM))
        reason='该位置没有符合指定编号或高度的岛体';
      else if(overlaps(f,water))reason='占用水面';
      else if(forbidden(f))reason='占用已保护的设施、线路或手改内容';
      else if(overlaps(f,publicLand)||sites.some(o=>hits(f,o.footprint)))reason='与其他指定设施或保留地重合';
      else if(fixed.some(r=>polyPolylineCloserThan(f,r.points,r.width/2+1/m)))reason='占用既有干道或轨道';
      else if(choices&&subways.some(r=>polyPolylineCloserThan(f,r.points,r.width/2+20/m)))reason='与城市轨道重叠';
      else if(airport&&!levelRunway(s,getWindow(doc)?.substrate))reason='跑道两端及中段高差过大';
      else {
        if(choices){
          try{
            accessToStreet(s,fixed,m,p=>!onLand(p)||forbidden(p)||overlaps(p,water)||
              sites.some(t=>hits(t.footprint,p)),prefix+point.id+':access');
          }catch(e){
            if(!(e instanceof PlanConflict))throw e;
            reason='进场路无法通往干道';continue;
          }
        }
        placed=s;placed.partId=island(f)?.id;break;
      }
    }
    if(!placed)throw new PlanConflict(point.id,preserve?reason+'，旧工程中来源不明的内容已保留':reason);
    sites.push(placed);
    masks.push(makeRectPoly(...placed.position,placed.w/2+2/m,placed.h/2+2/m,placed.angle));
    report.sites.push({id:point.id,layerId,...(placed.partId?{partId:placed.partId,elevationMeters:island(placed.footprint)?.elevationM}:{}),position:placed.position,entrance:placed.entrance,
      footprint:placed.footprint,offsetMeters:dist(placed.position,point.position)*m});
  }
  const approachMap=new Map<Site,StreetSegment[]>();
  const service=(key:string)=>{
    const s=sites.find(s=>s.point.id===key);
    if(!s)throw new PlanConflict(key,'线路引用了不存在或不同层的地点');
    return s;
  };
  // Resolve water first so reversing the caller's array cannot bypass a crossing test.
  const lines=(plan.lines??[]).filter(selected).sort((a,b)=>Number(b.kind==='river')-Number(a.kind==='river'));
  for(const line of lines){
    const railway=line.kind==='railway',subway=line.kind==='metro',river=line.kind==='river';
    const width=(line.widthMeters??(river?32:railway?16:subway?6:20))/m;
    const stops:Site[]=[];
    const controls:Area=[];
    const resolve=(v:string|Vec2)=>typeof v==='string'?service(v).position:v;
    for(const [i,v] of line.via.entries()){
      if(typeof v!=='string'){controls.push(v);continue;}
      const stop=service(v);
      if(river||((railway||subway)&&stop.point.kind!=='station'))throw new PlanConflict(line.id,'请用铁路或地铁连接车站，河流只接受坐标');
      stops.push(stop);
      if(!railway){controls.push(subway?stop.position:stop.entrance);continue;}
      const throat=(q:Vec2)=>{
        const [x,y]=stop.position;
        const sign=(q[0]-x)*Math.cos(stop.angle)+(q[1]-y)*Math.sin(stop.angle);
        return stop.xy(sign<0?-.57:.57,0);
      };
      const before=i>0?throat(resolve(line.via[i-1])):undefined;
      const after=i+1<line.via.length?throat(resolve(line.via[i+1])):undefined;
      if(before&&after&&dist(before,after)<.0001)throw new PlanConflict(line.id,'过站线路不能从同一端进出');
      if(before)controls.push(before);
      controls.push(stop.position);
      if(after)controls.push(after);
    }
    if(!controls.every(bound))throw new PlanConflict(line.id,'线路折点越界');
    const obstacles=[...hard,...sites.filter(s=>!stops.includes(s)).map(s=>s.footprint)];
    const canCross=!!line.bridge||subway||river;
    if(line.bridge&&!subway&&!river&&water.some(w=>contains(w,controls[0])||contains(w,controls.at(-1)!)))
      throw new PlanConflict(line.id,'桥梁两端需要接到陆地');
    if(!canCross)obstacles.push(...water);
    const free=(a:Vec2,b:Vec2)=>{
      const p=strip(a,b,width/2+.5/m,0);
      const reserved=subway?p:strip(a,b,width/2+(river?4:2)/m);
      if(!onLand(p)||overlaps(reserved,obstacles)||manualPaths.some(path=>polyPolylineCloserThan(reserved,path,2/m)))return false;
      // Only an approach along the track axis can enter its station yard.
      for(const s of stops)if(hits(p,s.footprint)){
        if(subway)continue;
        const side=(q:Vec2)=>(q[1]-s.position[1])*Math.cos(s.angle)-(q[0]-s.position[0])*Math.sin(s.angle);
        if(railway?Math.abs(side(a))+Math.abs(side(b))>1e-5:Math.min(side(a),side(b))<s.h*.5-1e-5)return false;
      }
      return true;
    };
    const path:Area=[controls[0]];
    for(const [a,b] of segments(controls)){
      if(dist(a,b)<.000001)throw new PlanConflict(line.id,'线路中有重复的相邻折点');
      if(free(a,b)){path.push(b);continue;}
      if(line.routing!=='auto')throw new PlanConflict(line.id,'线路穿过保护对象、水面或站房，请调整折点或允许自动绕行');
      const candidates=obstacles.flatMap(p=>{
        const [x,y]=centre(p);
        return p.map(([u,v]):Vec2=>{
          const f=(width+8/m)/Math.max(.001,dist([u,v],[x,y]));
          return [u+(u-x)*f,v+(v-y)*f];
        });
      }).filter(bound);
      path.push(...detour(a,b,free,candidates,line.id).slice(1));
    }
    report.paths.push({layerId,id:line.id,points:path});
    const id=prefix+line.id;
    if(river){
      const polygon=buildRibbonPolygon(path,path.map(()=>width/2));
      if(!polygon.every(bound)||!onLand(polygon)||forbidden(polygon))throw new PlanConflict(line.id,'河道岸线越界或与保护内容重叠');
      partition(polygon,line.id,true);
      const channel={id,name:line.name,kind:'river' as const,centerline:path,polygon,riverWidths:path.map(()=>width)};
      const crossings=crossingSpans(channel,l.streets.filter(s=>s.railService!=='metro'),m);
      if(crossings.length&&!line.bridge)throw new PlanConflict(line.id,'新水道与已有道路相交，请指定桥梁');
      l.waterFeatures.push({...channel,bridges:crossings});
      water.push(polygon);
      for(const [a,b] of segments(path))masks.push(strip(a,b,width/2+4/m));
    }else{
      const st:StreetSegment={id,name:line.name,planId:prefix,kind:railway||subway?'rail':'arterial',width,points:path,
        partId:island(strip(path[0],path[1],width/2,0))?.id,railService:railway?'intercity':subway?'metro':undefined,
        stops:subway?stops.map(s=>s.position):undefined};
      if(line.bridge&&!subway)for(const water of l.waterFeatures){
        const spans=crossingSpans(water,[st],m);
        if(spans.length&&preserve&&!water.id.startsWith(prefix))throw new PlanConflict(line.id,'旧水系来源不明，已保留原有桥位');
        if(spans.length)(water.bridges??=[]).push(...spans);
      }
      additions.push(st);
      if(railway)for(const stop of stops)approachMap.set(stop,[...approachMap.get(stop)??[],st]);
      if(!subway)masks.push(...corridor(st,m));
    }
  }
  const openPlots=zones.filter(z=>publicLand.includes(z.zone.polygon)).flatMap(z=>z.pieces);
  if(!preserve)cutLocalStreets(l,sites,openPlots,prefix);
  const originalCount=l.blocks.length;
  for(const s of sites){
    const id=prefix+s.point.id;
    buildSite(l,s,id,approachMap.get(s)??[],m);
    if(s.point.kind==='station'||s.point.kind==='airport'){
      const road=additions.find(r=>r.kind!=='rail'&&r.points.some(p=>dist(s.entrance,p)<1e-6));
      const access=road??accessToStreet(s,[...l.streets,...additions],m,p=>
        !onLand(p)||forbidden(p)||overlaps(p,water)||
        zones.some(z=>(z.zone.kind==='park'||z.zone.kind==='reserve')&&hits(z.zone.polygon,p))||sites.some(t=>t!==s&&hits(t.footprint,p))||
        additions.some(r=>r.railService==='intercity'&&polyPolylineCloserThan(p,r.points,r.width/2)),id+':access');
      if(!road){additions.push(access);masks.push(...corridor(access,m));}
      if(s.point.kind==='airport')l.airports!.at(-1)!.accessId=access.id;
      else l.stationYards!.at(-1)!.accessId=access.id;
      report.sites.find(a=>a.id===s.point.id)!.accessId=access.id;
    }
  }
  // The public/civic sites were just built. Only cut pre-existing parcels.
  const civic=l.blocks.splice(originalCount);
  const counts=[l.trees?.length,l.marketStalls?.length];
  const changed=clearLots(l,[...masks,...zones.flatMap(z=>z.pieces)],prefix,m);
  if(preserve&&(changed||counts[0]!==l.trees?.length||counts[1]!==l.marketStalls?.length))
    throw new PlanConflict(plan.id,'旧工程的地块或设施来源不明，已保留原图');
  report.rebuiltBlocks+=changed;
  l.blocks.push(...civic);
  l.streets.push(...additions);
  const land=masks.slice(0,sites.length);
  for(const f of l.waterFeatures)if(f.id.startsWith(prefix))land.push(...partition(f.polygon,f.id));
  for(const plot of zones){
    const result=buildZone(l,plot,m,prefix,land,doc.generator.seed);
    report.zones.push({id:plot.zone.id,layerId,...result});
  }
}

// Separating-axis test permits shared property lines but rejects overlap.
function interiorOverlap(a:Area,b:Area){
  return [a,b].every(p=>p.every(([x,y],i)=>{
    const [u,v]=p[(i+1)%p.length];
    const q=p===a?b:a;
    return q.some(([px,py])=>(py-y)*(u-x)-(px-x)*(v-y)>1e-7);
  }));
}

/** Pure transaction for both fresh city generation and incremental host edits.
 * A failure on the last layer cannot leak changes from any earlier layer. */
export function planCity(source:MapDocumentV1,input:CityPlan){
  const plan=cityPlanSchema.parse(input);
  const doc=deepClone(source);
  const base=mainLayout(doc);
  if(!base||doc.scaleKind!=='settlement')throw new PlanConflict(plan.id,'请先进入要规划的城市图');
  const history=(doc.extensions[PLAN_KEY]??{batches:[]}) as History;
  if(history.batches.some(b=>b.plan.id===plan.id))throw new PlanConflict(plan.id,'同编号规划已经存在，不能覆盖');
  const report:PlanReport={id:plan.id,sites:[],paths:[],zones:[],links:[],rebuiltBlocks:0};
  const main=doc.view.activeZLayerId??'surface';
  const layers=layersOf(doc);
  const floors=new Map(Object.entries(layers??{[main]:base}));
  // A shared sheet intentionally carries no planning requests. Keep live
  // object ids reserved even if no historical batch is available.
  const prior='cp:'+plan.id+':';
  for(const l of floors.values())if(l.streets.some(s=>s.planId?.startsWith(prior))||
    l.blocks.some(b=>b.planId?.startsWith(prior))||l.stationYards?.some(s=>s.planId?.startsWith(prior))||
    l.airports?.some(a=>a.planId.startsWith(prior))||l.waterFeatures.some(f=>f.id.startsWith(prior)))
    throw new PlanConflict(plan.id,'同编号设施已经存在，不能覆盖');
  const get=(id:string)=>{
    const layout=floors.get(id);
    if(!layout)throw new PlanConflict(id,'没有对应的城市层');
    return layout;
  };
  const targets=new Set([...plan.points??[],...plan.lines??[],...plan.zones??[]].map(a=>a.layerId??main));
  for(const p of plan.links??[]){
    if(p.fromLayerId===p.toLayerId)throw new PlanConflict(p.id,'垂直连接需要两个不同的层');
    const id='cp:'+plan.id+':'+p.id;
    for(const from of [true,false]){
      const a=from?p.fromLayerId:p.toLayerId,b=from?p.toLayerId:p.fromLayerId;
      const l=get(a),v=p.position,r=3/(l.metersPerUnit??1);
      const foot=boxAt(v,r),manual=manualPathsFor(doc,a,l,l.metersPerUnit??1);
      if(v[0]<r||v[1]<r||v[0]+r>doc.coordinateSystem.width||v[1]+r>doc.coordinateSystem.height||
        overlaps(foot,manual.lots)||manual.paths.some(s=>polyPolylineCloserThan(foot,s,r))||
        l.waterFeatures.some(w=>hits(w.polygon,foot))||
        (l.structure&&(!l.structure.bodies.some(q=>insideRing(foot,q.rim))||overlaps(foot,l.structure.breaches)))||
        [...l.blocks,...l.suburbZones??[]].some(q=>hits(q.polygon,foot)&&(uncertainLayout(doc)||q.manual||q.locked||q.planId||q.fabric||q.terminal||
          q.buildings.some(h=>hits(h.polygon,foot))))||
        l.landmarks?.some(q=>hits(q.footprint,foot))||l.stationYards?.some(q=>hits(q.site,foot))||l.airports?.some(q=>hits(q.site,foot))||
        l.verticalLinks?.some(q=>dist(q.position,v)<r*2))
        throw new PlanConflict(p.id,'连接两端需要在同一坐标都有可用落脚点');
      (l.verticalLinks??=[]).push({id,label:p.name,kind:p.kind==='stairs'?'stairway':p.kind,
        fromLayerId:a,toLayerId:b,position:v,direction:'both'});
    }
    (doc.verticalPortals??=[]).push({id,label:p.name,fromZLayerId:p.fromLayerId,toZLayerId:p.toLayerId,
      position:p.position,kind:p.kind});
    report.links.push(p.id);
  }
  for(const id of targets)planFloor(doc,{id,layout:get(id)},plan,report);
  if(layers){
    const old=base.tierMeta?.layerId??main;
    doc.extensions['wms.streetLayout']=deepClone(get(old)) as unknown as Record<string,unknown>;
  }
  const window=getWindow(doc);
  if(window?.bindings)window.bindings.pinned=true;
  history.batches.push({plan,report});
  doc.extensions[PLAN_KEY]=history;
  if(!doc.extensionsUsed.includes(PLAN_KEY))doc.extensionsUsed.push(PLAN_KEY);
  if(new TextEncoder().encode(JSON.stringify(doc)).length>MAX_DOCUMENT_JSON_BYTES)
    throw new PlanConflict(plan.id,'新增规划会超出单张地图的文件上限，无法安全保存');
  return {document:doc,report};
}

export function runPlanCommand(doc:MapDocumentV1,revision:number,request:PlanCommand):
  {response:PlanResponse;document?:MapDocumentV1}{
  const status={mapId:doc.meta.id,revision,applied:false};
  try{
    if(doc.meta.id!==request.mapId||request.expectedRevision!==undefined&&request.expectedRevision!==revision)
      throw new PlanConflict(request.plan.id,'地图或版本已变化，请重新读取和试算');
    const next=planCity(doc,request.plan);
    if(request.dryRun)return {response:{...status,report:next.report}};
    return {document:next.document,response:{...status,revision:revision+1,applied:true,report:next.report}};
  }catch(e){
    if(!(e instanceof PlanConflict))throw e;
    return {response:{...status,conflict:{id:e.id,reason:e.message}}};
  }
}
