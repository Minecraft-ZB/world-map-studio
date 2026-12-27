import type {MapDocumentV1, RenderedRiver, RenderScene, Vec2} from '../../schema';
import {setChannel} from '../atlas/features';
import {dist, distanceToPolyline, pointInPolygon} from '../geometry';
import {MinHeap} from '../heap';
import {along, foot, unit, type fitShores} from './shores';
import type {LocatedSite} from './territory';
import type {ReconstructionPlan} from './types';

type Survey=ReturnType<typeof fitShores>;

// Route through the elevation mesh to a receiving channel, lake or coast.
// A real centreline takes precedence over a new source. Climbing out of
// a hollow is allowed but costs more than following the valley floor.
function downstream(s:RenderScene,p:Vec2,channels:RenderedRiver[],destination?:Vec2) {
  const m=s.mesh, start=m.findCell(...p), n=m.cellCount;
  const exits=new Map<number,Vec2>();
  function offer(i:number,q:Vec2){
    if(i<0||!s.cells[i].isLand)return;
    const old=exits.get(i),center=i===start?p:m.cellCenters[i];
    if(!old||dist(center,q)<dist(center,old))exits.set(i,q);
  }
  if(destination)offer(m.findCell(...destination),destination);
  else for(const {points} of [...channels,...s.lakes,...s.landmasses]){
    for(let i=1;i<points.length;i++){
      const a=points[i-1],b=points[i];
      const id=m.findCell(...a);
      if(id<0)continue;
      offer(id,foot(id===start?p:m.cellCenters[id],a,b));
      if(!s.cells[id].isLand)for(const j of m.cellNeighbors[id])offer(j,foot(m.cellCenters[j],a,b));
    }
  }
  const cost=new Float64Array(n).fill(Infinity),prior=new Int32Array(n).fill(-1);
  const seen=new Uint8Array(n),heap=new MinHeap();
  cost[start]=0;heap.push(start,0);
  while(heap.size){
    const i=heap.pop();
    if(seen[i])continue;
    seen[i]=1;
    const exit=exits.get(i);
    if(exit){
      const path=[exit];
      for(let k=i;k!==start;k=prior[k]){
        const pt=m.cellCenters[k];
        if(k!==i||dist(pt,exit)<dist(m.cellCenters[prior[k]],exit))path.push(pt);
      }
      return path.reverse();
    }
    for(const j of m.cellNeighbors[i]){
      if(seen[j]||!s.cells[j].isLand||s.cells[j].isLake)continue;
      const climb=Math.max(0,s.cells[j].elevation-s.cells[i].elevation);
      const score=cost[i]+dist(m.cellCenters[i],m.cellCenters[j])*(1+climb*48);
      if(score>=cost[j])continue;
      prior[j]=i;cost[j]=score;heap.push(j,score);
    }
  }
  return [];
}

function reach(site:LocatedSite,s:RenderScene,tail:Vec2[],km:number,step:number,end?:Vec2) {
  const p=site.position,canal=site.waterfront==='canal';
  const m=s.mesh,cell=m.findCell(...p);
  const natural=unit(p,tail[0]);
  const banks={north:[0,1],south:[0,-1],west:[1,0],east:[-1,0]} as const;
  const side=site.bank?banks[site.bank]:undefined;
  const a:Vec2=side?[-side[1],side[0]]:natural;
  const n:Vec2=a[0]*natural[0]+a[1]*natural[1]<0?[-a[0],-a[1]]:a;
  // Leave a wider floodplain beside a receiving river than beside a town canal.
  const bend = site.bank ? .36 : site.kind === 'village' ? .13 : canal ? .145 :
    (site.kind === 'town' ? .16 : .19) + .055 * (end ? 1 : Math.min(1, s.cells[cell].elevation));
  const c=side?along(p,[...side],km*bend):along(p,n,0,km*bend);
  const len=Math.min(km*5,step*.4,dist(p,tail[0])*.55);
  const high=m.cellNeighbors[cell].filter(i=>{
    const q=m.cellCenters[i];
    return s.cells[i].isLand&&!s.cells[i].isLake&&(q[0]-p[0])*n[0]+(q[1]-p[1])*n[1]<0;
  }).sort((i,j)=>s.cells[j].elevation-s.cells[i].elevation)[0];
  const pts:Vec2[]=[];
  if(high!==undefined&&dist(c,m.cellCenters[high])>len*2)pts.push(m.cellCenters[high]);
  const before=Math.min(km*5,step*.4);
  for(let i=-18;i<=18;i++){
    const t=i/18,x=t*(i<0?before:len);
    const offset=canal?0:.092*km*(Math.sin(x/km*1.8+.4)-.39);
    const q=along(c,n,x,offset);
    if(q[0]>0&&q[1]>0&&q[0]<s.width&&q[1]<s.height)pts.push(q);
  }
  if(end)pts.push(end);
  else pts.push(...tail);
  return pts.filter((q,i)=>!i||dist(q,pts[i-1])>1e-6);
}

export function fitWatercourses(doc:MapDocumentV1,s:RenderScene,survey:Survey,plan:ReconstructionPlan) {
  const {places,outlets,km,step,unresolved}=survey;
  const targets=new Map<string,Vec2>(),channels=[...s.rivers];
  const rivers=new Set(plan.sites.filter(a=>a.kind==='river').map(a=>a.name));
  const sites=places.filter(a=>['estuary','river','canal','lake-river'].includes(a.waterfront??''));
  // First resolve the mouths, then attach upstream places on the same
  // named watercourse. A shipping itinerary alone does not create water.
  sites.sort((a,b)=>Number(outlets.has(b.name))-Number(outlets.has(a.name)));
  for(const site of sites){
    const {position:p,name}=site;
    const linked=plan.preferredPairs.filter(a=>a.kind==='sea_lane').map(a=>
      a.fromName===name?a.toName:a.toName===name?a.fromName:'').find(n=>rivers.has(n));
    const named=site.watercourse??linked;
    const active=channels.find(r=>distanceToPolyline(p,r.points)<km*.40);
    if(active){
      if(named)targets.set(named,active.points.reduce((a,b)=>dist(p,a)<dist(p,b)?a:b));
      continue;
    }
    const mouth=outlets.get(name);
    const tail=mouth?[mouth]:downstream(s,p,channels,named?targets.get(named):undefined);
    if(!tail.length){unresolved.push(name);continue;}
    const points=reach(site,s,tail,km,step,mouth);
    if(points.length<2||points.slice(1,-1).some(v=>s.lakes.some(l=>pointInPolygon(v,l.points)))){
      unresolved.push(name);continue;
    }
    const width=site.waterfront==='canal'?.52:mouth?1.85:site.kind==='town'?.87:1.46;
    const id='survey-river-'+doc.layers.settlements.find(a=>a.name===name)!.id;
    const r:RenderedRiver={id,name:named,points,flow:width,widths:points.map((_,i)=>width*(.8+.25*i/(points.length-1)))};
    setChannel(doc,r);
    channels.push(r);
    if(named)targets.set(named,points.reduce((a,b)=>dist(p,a)<dist(p,b)?a:b));
  }
}
