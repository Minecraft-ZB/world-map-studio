import type { IslandBody,StreetBlockZone,StreetLayoutScene,StreetSegment,Vec2 } from '../../schema';
import { dist,pointInPolygon,polygonArea,polygonCentroid,pointToSegmentDistance } from '../../engine/geometry';
import type { Prng } from '../../engine/prng';

type Use=NonNullable<IslandBody['precinct']>;
type Corner={p:Vec2; edges:{next:Corner;road:StreetSegment}[]};
const key=(p:Vec2)=>p.join(',');
const centre=(zone:StreetBlockZone)=>polygonCentroid(zone.polygon);
const capacity=(z:StreetBlockZone)=>Math.abs(polygonArea(z.polygon));
const names:Record<Use,string>={dock:'港埠',garden:'苑圃',exchange:'商埠',foundry:'工坊',citadel:'卫城',quarter:'居坊'};
const useKind:Record<Use,StreetBlockZone['kind']>={dock:'dock',garden:'park',exchange:'commercial',
  foundry:'workshop',citadel:'core',quarter:'residential'};

function makeGraph(roads:StreetSegment[]){
  const grid=new Map<string,Corner>();
  function at(p:Vec2){
    const id=key(p);
    if(!grid.has(id))grid.set(id,{p,edges:[]});
    return grid.get(id)!;
  }
  for(const road of roads){
    const a=at(road.points[0]),b=at(road.points[1]);
    a.edges.push({next:b,road});b.edges.push({next:a,road});
  }
  return [...grid.values()];
}

function nearest(corners:Corner[],p:Vec2){
  return corners.reduce((a,b)=>dist(a.p,p)<dist(b.p,p)?a:b);
}

/** Trace actual blocks back to the old city. Routes share a right of way
 * approaching a centre and prefer the former city boundary to a detour. */
function serve(corners:Corner[],hub:Corner,stops:Corner[],width:number) {
  const costs=new Map<Corner,number>([[hub,0]]);
  const back=new Map<Corner,{next:Corner;road:StreetSegment}>();
  const open=new Set([hub]);
  while(open.size){
    let cost=Infinity;
    let u:Corner=hub;
    for(const v of open)if(costs.get(v)!<cost){cost=costs.get(v)!;u=v;}
    open.delete(u);
    for(const {next,road} of u.edges){
      const alt=cost+dist(next.p,u.p)*(road.corridor==='belt'?.69:1);
      if(alt>=(costs.get(next)??Infinity))continue;
      costs.set(next,alt);back.set(next,{next:u,road});open.add(next);
    }
  }
  for(let current of stops){
    while(back.has(current)){
      const {next,road}=back.get(current)!;
      road.corridor??='avenue';road.kind='arterial';road.width=width;
      current=next;
    }
  }
  // Corners of a concave, clipped parcel can be isolated on the outer rim.
  return corners.filter(p=>costs.has(p));
}

function landing(nodes:Corner[],seam:Vec2,body:IslandBody,depth:number){
  // Ward vertices are rounded to .01, the raw seam is not. Its rounded
  // counterpart cannot serve as a second endpoint of the same approach.
  const distinct=nodes.filter(p=>dist(p.p,seam)>.02);
  const candidates=distinct.filter(p=>
    [.06,.35,.65,.96].every(t=>pointInPolygon([seam[0]+t*(p.p[0]-seam[0]),seam[1]+t*(p.p[1]-seam[1])],body.rim)));
  const score=(p:Corner)=>Math.abs(dist(p.p,seam)-depth)+
    (body.rim.some(q=>dist(q,p.p)<.02)?depth:0);
  return (candidates.length?candidates:distinct.length?distinct:nodes).reduce((a,b)=>score(a)<score(b)?a:b);
}

function landUse(zone:StreetBlockZone,use:Use,rng:Prng,central:boolean,served:boolean){
  if(use==='garden')zone.kind=rng.chance(.36)?'park':rng.chance(.42)?'farm':'residential';
  else if(use==='citadel')zone.kind=rng.chance(.72)?'core':'residential';
  else if(use==='dock'||use==='foundry')zone.kind=rng.chance(.74)?useKind[use]:'workshop';
  else zone.kind=central||served&&rng.chance(.59)?'commercial':rng.chance(.1)?'park':'residential';
  zone.development=zone.kind==='park'||zone.kind==='farm'?'garden':zone.kind==='workshop'||zone.kind==='dock'?'industrial':
    central?'historic':'extension';
}

/** Give each district an economic centre, then connect its landing and local
 * streets before siting any buildings. The division is retained by the ruins. */
export function metropolitanPlan(l:StreetLayoutScene,rng:Prng,detach:boolean){
  const [body,...parts]=l.structure!.bodies;
  const primary=l.blocks.filter(b=>b.partId===body.id);
  const all=l.streets.filter(s=>s.partId===body.id);
  const nodes=makeGraph(all);
  if(!primary.length||!nodes.length)return;
  const c=l.coreCenter!,radius=Math.sqrt(Math.abs(polygonArea(body.rim)));
  const central=primary.find(z=>pointInPolygon(c,z.polygon))??primary[0];
  const width=Math.min(68/l.metersPerUnit!,radius*.013);
  const forum=nearest(nodes,centre(central));
  const offset=rng.range(-.12,.12);
  const metric=(p:Vec2)=>Math.hypot((p[0]-c[0])/1.27-radius*offset,(p[1]-c[1])*1.22);
  const inside=new Set<string>();
  for(const block of primary){
    if(metric(centre(block))>radius*.246&&block!==central)continue;
    for(let i=1;i<block.polygon.length;i++){
      const id=[key(block.polygon[i-1]),key(block.polygon[i])].sort().join('|');
      if(inside.has(id))inside.delete(id);else inside.add(id);
    }
  }
  for(const street of all)if(inside.has(street.points.map(key).sort().join('|'))){
    street.kind='arterial';street.corridor='belt';street.width=width;
  }
  const connected=serve(nodes,forum,[],width);
  const stops:Corner[]=[];
  const centres:{p:Vec2;use:Use;zone:StreetBlockZone}[]=[];
  const districts=rng.shuffle<Use>(['dock','exchange','garden','foundry','citadel','quarter']);
  const candidates=primary.filter(z=>z!==central&&metric(centre(z))>radius*.28&&metric(centre(z))<radius*.47)
    .sort((a,b)=>capacity(b)-capacity(a));
  for(const zone of candidates){
    const p=centre(zone);
    if(centres.some(a=>dist(a.p,p)<radius*.32))continue;
    const use=districts[centres.length];
    centres.push({p,use,zone});stops.push(nearest(connected,p));
    if(centres.length===districts.length)break;
  }
  // Extend the nearest mainland district across its original edge. Sheltered
  // coves and narrow peninsulas make better ports than barracks or gardens.
  for(const [i,part] of parts.entries()){
    const local=l.blocks.filter(z=>z.partId===part.id);
    const streets=l.streets.filter(s=>s.partId===part.id);
    const corners=makeGraph(streets);
    const p=polygonCentroid(part.rim);
    const root=centres.slice().sort((a,b)=>dist(p,a.p)-dist(p,b.p))[0];
    const related:Record<Use,Use>={garden:'quarter',quarter:'exchange',exchange:'dock',dock:'foundry',foundry:'citadel',citadel:'garden'};
    const district=root?.use??districts[i%districts.length];
    const use=part.precinct=parts[i-1]?.precinct===district?related[district]:district;
    const seat=local.slice().sort((a,b)=>capacity(b)-capacity(a))[0];
    for(const z of local)landUse(z,use,rng,false,true);
    if(seat){seat.kind=use==='garden'?'residential':useKind[use];seat.name=names[use];}
    l.districtLabels!.push({name:'卫星岛 '+(i+1)+' · '+names[use],position:p,kind:useKind[use],partId:part.id});
    if(!corners.length)continue;
    const hub=nearest(corners,seat?centre(seat):p);
    const localRoads=serve(corners,hub,[],width*.78);
    const n=Math.floor((part.rim.length-3)/3);
    const a=part.rim[Math.floor(n/2)],b=part.rim[Math.ceil(n/2)];
    const seam:Vec2=[(a[0]+b[0])/2,(a[1]+b[1])/2];
    const gate=landing(localRoads,seam,part,Math.sqrt(Math.abs(polygonArea(part.rim)))*.27);
    serve(corners,hub,[gate,nearest(localRoads,part.rim[n+1]),nearest(localRoads,part.rim.at(-2)!)],width*.78);
    if(!detach)continue;
    const entry=landing(connected,seam,body,radius*.052);
    stops.push(entry);
    l.streets.push({id:'span-'+part.id,kind:'passage',corridor:'landing',partId:part.id,
      elevated:true,width:width*.87,points:[entry.p,seam,gate.p]});
  }
  serve(nodes,forum,stops,width);
  const axes=all.filter(s=>s.corridor);
  for(const z of primary){
    const p=centre(z);
    const served=axes.some(s=>pointToSegmentDistance(p,s.points[0],s.points[1])<radius*.053);
    const d=metric(p);
    const district=centres.slice().sort((a,b)=>dist(p,a.p)-dist(p,b.p))[0];
    const use=d<radius*.16?'citadel':d<radius*.25?'exchange':district?.use??'quarter';
    landUse(z,use,rng,d<radius*.23,served);
    if(z===central){z.kind='core';z.name='中枢';}
    else if(district?.zone===z){
      z.kind=useKind[use];z.name=names[use];
      l.districtLabels!.push({position:p,name:z.name+'区',partId:body.id,kind:z.kind});
    }else if(d>radius*.49&&!served&&rng.chance(.51))z.kind='park';
  }
}
