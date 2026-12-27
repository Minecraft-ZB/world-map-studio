import type { AviationCommand, MapDocumentV1, RouteEntity, SettlementEntity, Vec2 } from '../../schema';
import { dist } from '../geometry';
import { meters } from '../atlas/frame';
import { buildAirLaneArc } from '../pathfinding';
import { PlanConflict } from '../../generators/city/planGeometry';

export interface AirHub {
  id:string; name:string; position:Vec2; cityId:string; cityName:string;
  demand:number; runways:number;
}
const serves=(r:RouteEntity,id:string)=>r.fromId===id||r.toId===id;
const urban=(s:SettlementEntity)=>['capital','city','port','town'].includes(s.kind)&&s.status==='thriving';

/** An index for fictional maps, not a passenger forecast. Dense rail competes
 * with short flights, while disconnected ports also serve their hinterland. */
export function serviceDemand(city:SettlementEntity,routes:RouteEntity[],centres=1){
  const links=routes.filter(r=>r.status==='active'&&serves(r,city.id));
  const rail=links.filter(r=>r.kind==='railway').length;
  const roads=links.filter(r=>r.kind==='road').length;
  const pop=city.population??({capital:6800000,city:1850000,port:1300000} as Record<string,number>)[city.kind]??70000;
  const reach=1+Math.min(roads,6)*.035+Math.min(centres-1,6)*.035+(city.kind==='port'?.25:0);
  const isolation=rail===0?(roads<2?1.65:1.15):1/(1+Math.min(5,rail)*.053);
  return Math.round(pop/10000*reach*isolation)/100;
}
export const runwayDemand=(load:number)=>load>=22?4:load>=10?3:load>=3.2?2:1;
export const airportDemand=(load:number)=>load>=21?2:load>=.62?1:0;

export function serviceCity(field:SettlementEntity,doc:MapDocumentV1){
  const owned=field.extensions?.['wms.airService']?.cityId;
  const candidates=doc.layers.settlements.filter(urban);
  if(owned)return candidates.find(c=>c.id===owned);
  const links=doc.layers.routes.filter(r=>r.status==='active'&&r.kind==='road'&&serves(r,field.id));
  const km=meters(doc)/1000;
  return candidates.map(c=>{
    const d=dist(field.position,c.position)*km;
    const cost=d/(1+Math.log1p((c.population??0)/1e6)*.32+(links.some(l=>serves(l,c.id))?.5:0));
    return {c,d,cost};
  }).filter(a=>a.d<=105).sort((a,b)=>a.cost-b.cost||a.c.id.localeCompare(b.c.id))[0]?.c;
}

/** Refine only new procedural worlds. A loaded project's routes are never
 * deleted or replaced, including manual, disrupted or unrecognised services. */
export function populateAirServices(doc:MapDocumentV1){
  for(const f of doc.layers.settlements){
    if(f.kind!=='airport')continue;
    const city=serviceCity(f,doc);
    if(!city)continue;
    const load=serviceDemand(city,doc.layers.routes);
    f.extensions={...f.extensions,'wms.airService':{cityId:city.id,runways:runwayDemand(load*.54)}};
    f.summary=city.name+' · 区域机场';
  }
  const hubs=airHubs(doc);
  const links=airServices(doc,hubs,{id:'initial',mapId:doc.meta.id});
  doc.layers.routes.push(...links);
}

/** Older city plans are published as scale-aware pins, older regional
 * airports are settlements. Both are valid, stable flight endpoints. */
export function airHubs(doc:MapDocumentV1,cityRefs=new Map<string,string>()){
  const result:AirHub[]=[];
  const cityById=new Map(doc.layers.settlements.filter(urban).map(c=>[c.id,c]));
  function add(id:string,name:string,position:Vec2,city:SettlementEntity,runways:unknown){
    const n=Number(runways);
    result.push({id,name,position,cityId:city.id,cityName:city.name,
      runways:Number.isInteger(n)&&n>0&&n<=4?n:1,demand:serviceDemand(city,doc.layers.routes)});
  }
  for(const f of doc.layers.settlements){
    if(f.kind!=='airport'||f.status!=='thriving')continue;
    const city=serviceCity(f,doc);
    if(!city&&f.extensions?.['wms.airService']?.cityId)continue;
    add(f.id,f.name,f.position,city??f,f.extensions?.['wms.airService']?.runways);
  }
  for(const f of doc.layers.annotations){
    const ref=f.extensions?.['wms.planRef'];
    if(ref?.kind!=='airport')continue;
    const city=cityById.get(cityRefs.get(String(ref.city))??String(ref.cityId));
    if(city)add(f.id,f.text,f.position,city,ref.runways);
  }
  return result.sort((a,b)=>a.id.localeCompare(b.id));
}

const pair=(a:string,b:string)=>JSON.stringify(a<b?[a,b]:[b,a]);

function connections(doc:MapDocumentV1) {
  const land=new Map<string,string>(),rail=new Set<string>();
  const group=(id:string):string=>{
    let p=id;
    while(land.has(p)&&land.get(p)!==p)p=land.get(p)!;
    return p;
  };
  for(const r of doc.layers.routes){
    if(r.status!=='active'||!r.fromId||!r.toId||!['railway','road'].includes(r.kind))continue;
    if(r.kind==='railway')rail.add(pair(r.fromId,r.toId));
    const a=group(r.fromId),b=group(r.toId);
    if(a!==b)land.set(a,b);
    if(!land.has(b))land.set(b,b);
  }
  return (a:string,b:string)=>({train:rail.has(pair(a,b)),separated:land.has(a)&&land.has(b)&&group(a)!==group(b)});
}

/** Rank long, high-demand and water-separated services ahead of routes
 * already well served by rail. Cover cities first, then distribute load. */
export function airServices(doc:MapDocumentV1,hubs:AirHub[],command:AviationCommand,aliases=new Map<string,string>()){
  const byId=new Map(hubs.map(h=>[h.id,h]));
  const airportPairs=new Set<string>(),cityPairs=new Set<string>(),degree=new Map<string,number>();
  const used=new Set([...doc.layers.routes,...doc.layers.settlements,...doc.layers.annotations].map(r=>r.id));
  const extra:RouteEntity[]=[];
  const km=meters(doc)/1000;
  const {width,height}=doc.coordinateSystem;
  const travel=connections(doc);
  const mark=(a:AirHub,b:AirHub)=>{
    airportPairs.add(pair(a.id,b.id));cityPairs.add(pair(a.cityId,b.cityId));
    for(const h of [a,b])degree.set(h.id,(degree.get(h.id)??0)+1);
  };
  for(const r of doc.layers.routes){
    if(r.kind!=='air_lane')continue;
    const a=byId.get(r.fromId??''),b=byId.get(r.toId??'');
    if(a&&b)mark(a,b);
  }
  function append(id:string,name:string,a:AirHub,b:AirHub,via?:Vec2[]){
    if(used.has(id))throw new PlanConflict(id,'航线编号冲突，原有内容已保留');
    const waypoints=via?.length?[a.position,...via,b.position].map(([x,y]):Vec2=>[x,y]):
      buildAirLaneArc(a.position,b.position,{width,height});
    if(waypoints.some(([x,y],i)=>x<0||x>width||y<0||y>height||
      i>0&&dist(waypoints[i-1],waypoints[i])<1e-6))throw new PlanConflict(id,'航点重合或越出世界地图');
    mark(a,b);used.add(id);
    extra.push({id,kind:'air_lane',name,status:'active',fromId:a.id,toId:b.id,
      source:'generated',waypoints,summary:a.name+' ↔ '+b.name+' · '+Math.round(dist(a.position,b.position)*km)+' 公里',
      extensions:{'wms.planRef':{kind:'air_lane',batch:command.id}}});
  }
  for(const r of command.routes??[]){
    const a=byId.get(aliases.get(r.fromId)??r.fromId),b=byId.get(aliases.get(r.toId)??r.toId);
    if(!a||!b)throw new PlanConflict(r.id,'起降点必须引用可用机场编号');
    if(a.cityId===b.cityId||dist(a.position,b.position)*km<1)throw new PlanConflict(r.id,'城际航线需要两个不同城市的机场');
    if(airportPairs.has(pair(a.id,b.id)))throw new PlanConflict(r.id,'该机场对已存在航线，已保留原有线路');
    append(r.id,r.name,a,b,r.via);
  }
  if(!(command.autoRoutes??!command.routes))return extra;
  const edges:{a:AirHub;b:AirHub;score:number}[]=[];
  // Bound the number of candidate pairs even for a large imported world.
  const main=[...hubs].sort((a,b)=>b.demand-a.demand||b.runways-a.runways).slice(0,128);
  for(let i=0;i<main.length;i++)for(const b of main.slice(i+1)){
    const a=main[i];
    if(a.cityId===b.cityId)continue;
    const {train,separated}=travel(a.cityId,b.cityId);
    const d=dist(a.position,b.position)*km;
    if(d<(separated?38:train?185:120)||d>Math.min(15500,Math.min(a.runways,b.runways)*5000+1500))continue;
    const mass=Math.sqrt(Math.max(.28,a.demand)*Math.max(.28,b.demand));
    const score=mass*Math.sqrt(a.runways*b.runways)*(separated?1.7:train&&d<420?.44:1)*
      Math.min(1,d/230)/(1+d/1650);
    edges.push({a,b,score});
  }
  edges.sort((a,b)=>b.score-a.score);
  const load=(h:AirHub)=>degree.get(h.id)??0;
  const canAdd=(h:AirHub)=>load(h)<Math.min(7,1+h.runways+Math.floor(h.demand/8));
  for(const pass of [0,1,2])for(const {a,b,score} of edges){
    if(cityPairs.has(pair(a.cityId,b.cityId))||!canAdd(a)||!canAdd(b))continue;
    if(pass===0&&(load(a)||load(b)))continue;
    if(pass===1&&load(a)&&load(b))continue;
    if(pass===2&&(score<4||cityPairs.size>=main.length))continue;
    let id='air-'+command.id+'-'+(extra.length+1);
    while(used.has(id))id+='x';
    append(id,a.cityName+' — '+b.cityName,a,b);
  }
  return extra;
}
