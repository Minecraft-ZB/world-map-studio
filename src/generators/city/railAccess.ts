import type { CitySpatialPlan, StreetLayoutScene, StreetSegment, StreetWallRing, StreetWaterFeature, Vec2 } from '../../schema';
import { dist } from '../../engine/geometry';
import { buildPolyCache, pointInPolyCache, polyPolylineCloserThan, segCrossesSeg } from './geometry';
import { roundPt } from './shared';

type Lots=NonNullable<StreetLayoutScene['precincts']>;

/** A rail gate is permission to enter, not permission to cross the next wall.
 * Use the reserved approach, then hand passengers back to its street. */
export function bringRailInside(streets:StreetSegment[],walls:StreetWallRing[],water:StreetWaterFeature[],
  lots:Lots, policy:CitySpatialPlan['railAccess'],mpu:number) {
  if (!walls.length || policy==='outer' || policy==='none') return;
  const hull=buildPolyCache(walls[0].outerRing);
  const exclude=[...lots.map(l=>l.polygon),...water.map(w=>w.polygon)];
  for(const rail of streets.filter(s=>s.kind==='rail' && s.id.startsWith('st-rail-ext-'))) {
    const gateId=rail.id.slice('st-rail-ext-'.length);
    if(!walls[0].gates.some(g=>g.id===gateId && g.kind==='rail_gate')) continue;
    const road=streets.find(s=>s.id==='st-art-in-'+gateId);
    if(!road || road.points.length<2 || dist(road.points[0],rail.points[0])>1) continue;
    const gate=rail.points[0], stub=road.points[1], len=dist(gate,stub);
    if(len<1) continue;
    const reach=Math.min(155,Math.max(78,360/mpu));
    const dx=(stub[0]-gate[0])/len,dy=(stub[1]-gate[1])/len;
    const at=(t:number)=>roundPt([gate[0]+t*dx,gate[1]+t*dy]);
    for(let n=reach;n>=55;n-=12) {
      const end=at(n);
      if(!pointInPolyCache(...end,hull)) continue;
      let i=1;
      while(i<road.points.length && dist(gate,road.points[i])<n+12) i++;
      if(i===road.points.length) continue;
      const next=road.points[i], line=[at(1),end,next];
      if(exclude.some(p=>polyPolylineCloserThan(p,line,4))) continue;
      if(walls.some(w=>w.outerRing.slice(1).some((q,j)=>line.slice(1).some((p,k)=>
        segCrossesSeg(...w.outerRing[j],...q,...line[k],...p))))) continue;
      if(streets.some(s=>s!==rail && s.kind==='rail' && s.points.slice(1).some((q,j)=>
        segCrossesSeg(...gate,...end,...s.points[j],...q)))) continue;
      rail.points.unshift(end);
      rail.railService='intercity';
      road.points=[end,...road.points.slice(i)];
      break;
    }
  }
}

/** Street-running local transit inherits the final street geometry, so it never
 * creates an additional breach in a wall or a second building setback. */
export function serveTrams(layout:StreetLayoutScene) {
  const candidates=layout.streets.filter(s=>s.kind==='arterial' && !s.elevated &&
    !s.id.startsWith('st-ext-') && !s.id.includes('quay') && s.points.length>1).map(s=>({
    s,length:s.points.slice(1).reduce((sum,p,i)=>sum+dist(p,s.points[i]),0),
  })).sort((a,b)=>b.length-a.length);
  const main=candidates[0];
  if(!main || main.length<45) return;
  const {s,length}=main;
  const count=Math.max(2,Math.min(12,Math.round(length*(layout.metersPerUnit??3)/330)));
  const stops:Vec2[]=[s.points[0]];
  let travelled=0;
  for(let i=1;i<s.points.length;i++) {
    const a=s.points[i-1], b=s.points[i], d=dist(a,b);
    while(d>0 && stops.length<count && stops.length*length/count<=travelled+d) {
      const t=(stops.length*length/count-travelled)/d;
      stops.push(roundPt([a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t]));
    }
    travelled+=d;
  }
  stops.push(s.points.at(-1)!);
  layout.streets.push({id:'st-tram-'+s.id,kind:'rail',railService:'tram',width:Math.min(s.width*0.54,2.4),
    points:s.points.map(([x,y])=>[x,y]),hostStreetId:s.id,stops});
}
