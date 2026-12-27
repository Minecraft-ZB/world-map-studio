import {exactVectorBooleanPolygons} from '../../engine/polygonBoolean';
import type { StreetLayoutScene, StreetWaterFeature, StreetSegment, Vec2 } from '../../schema';
import {dist, pointInPolygon, signedPolygonArea} from '../../engine/geometry';
import {classifySeaCardinalEdge, roundPt} from './shared';
import type {WaterBuildResult} from './hydrology';
import {buildPolyCache, pointInPolyCache, polyPolyCloserThan} from './geometry';
import {offsetPolylineVariable,pointInAnyWater,polylineLength,samplePolylineAtT,splitPolylineByPredicate} from './polylineOps';

// A clipped marine polygon includes the artificial sides of the viewport.
// Only an edge with land on the opposite side can carry a quay.
export function harborFront(w:number,h:number,waters:StreetWaterFeature[]){
  const centre:Vec2=[w/2,h/2];
  let best=Infinity,front:Vec2[]=[],normal:Vec2=[0,1],index=-1;
  for(const [i,sea] of waters.entries()){
    if(sea.kind!=='harbor')continue;
    const p=sea.polygon.slice();
    if(dist(p[0],p.at(-1)!)<1e-6)p.pop();
    const edge=(a:Vec2,b:Vec2)=>[0,1].some(j=>Math.abs(a[j]-b[j])<.01&&
      (a[j]<.01||a[j]>(j?h:w)-.01));
    const start=p.findIndex((a,k)=>edge(a,p[(k+1)%p.length]));
    let run:Vec2[]=[];
    for(let k=1;k<=p.length;k++){
      const a=p[(k+start)%p.length],b=p[(k+1+start)%p.length];
      if(edge(a,b)){run=[];continue;}
      const n=dist(a,b);
      if(n<.01)continue;
      if(!run.length)run.push(a);
      const count=Math.ceil(n/16);
      for(let j=1;j<=count;j++){
        const q:Vec2=[a[0]+(b[0]-a[0])*j/count,a[1]+(b[1]-a[1])*j/count];
        run.push(q);
        const d=dist(q,centre);
        if(d>=best)continue;
        const u=(a[1]-b[1])/n,v=(b[0]-a[0])/n;
        const dir=pointInPolygon([(a[0]+b[0])/2+u,(a[1]+b[1])/2+v],p)?1:-1;
        normal=[dir*u,dir*v];best=d;front=run;index=i;
      }
    }
  }
  if(front.length<4)return;
  const angle=Math.atan2(normal[1],normal[0]),last=front.at(-1)!;
  if((last[1]-front[0][1])*normal[0]<(last[0]-front[0][0])*normal[1])front.reverse();
  return {index,harborCoastline:front,harborSeaDir:normal,harborSeaAngleRad:angle,
    harborSeaEdge:classifySeaCardinalEdge(angle),harborIsOblique:true};
}

export function surveyedWater(w:number,h:number,water:StreetWaterFeature[],historic:boolean) {
  const caches=water.map(f=>buildPolyCache(f.polygon));
  const front=harborFront(w,h,water);
  const result:WaterBuildResult={waterFeatures:water,waterCaches:caches,quayStreets:[],islandPolys:[],bridgeSpecs:[],
    riverCenterlines:water.flatMap(f=>f.centerline?[f.centerline]:[]),
    harborPoly:caches[water.findIndex(f=>f.kind==='harbor')],...front};
  if(!historic)return result;
  const inside=(x:number,y:number)=>x>0&&y>0&&x<w&&y<h;
  const pave=(line:Vec2[],id:string)=>{
    const keep=(x:number,y:number)=>inside(x,y)&&!pointInAnyWater(x,y,caches,2);
    for(const [i,pts] of splitPolylineByPredicate(line,keep,4).entries()){
      if(polylineLength(pts)<30)continue;
      result.quayStreets.push({id:id+'-'+i,points:pts.filter((_,j)=>!(j%2)||j===pts.length-1),
        width:3.7,kind:'arterial'});
    }
  };
  if(front){
    const line=front.harborCoastline;
    pave(offsetPolylineVariable(line,line.map(()=>5)),'st-harbor-quay');
  }
  for(const [i,r] of water.entries()){
    const line=r.centerline,widths=r.riverWidths;
    if(!line||!widths||widths.length!==line.length)continue;
    const length=polylineLength(line);
    if(length<40)continue;
    for(const sign of [-1,1])pave(offsetPolylineVariable(line,widths.map(d=>sign*(d/2+5))),'st-quay-'+i+'-'+sign);
    const samples=length>880?[.32,.66]:[.50];
    for(const t of samples){
      const {point,normal}=samplePolylineAtT(line,t);
      const reach=Math.max(...widths)/2+5;
      const a=roundPt([point[0]+normal[0]*reach,point[1]+normal[1]*reach]);
      const b=roundPt([point[0]-normal[0]*reach,point[1]-normal[1]*reach]);
      if(!inside(...a)||!inside(...b)||pointInAnyWater(...a,caches,1)||pointInAnyWater(...b,caches,1)||
         !pointInPolyCache(...point,caches[i]))continue;
      const spec={position:point,angle:Math.atan2(normal[1],normal[0]),width:4.6,length:2*reach};
      (r.bridges??=[]).push(spec);
      result.bridgeSpecs.push({waterId:r.id,spec,a,b});
    }
  }
  return result;
}

export function ruralBanks(w:number,h:number,water:StreetWaterFeature[],streets:StreetSegment[]){
  const banks=surveyedWater(w,h,water,true);
  for(const [i,b] of banks.bridgeSpecs.entries())streets.push({id:'st-bridge-'+i,kind:'dirt_path',
    points:[b.a,b.spec.position,b.b],width:b.spec.width});
  streets.push(...banks.quayStreets.map(s=>({...s,kind:'dirt_path' as const})));
}

// Parcel subdivision uses a fast sample test. A river bend or a long edge of
// farmland can still cross the bank between samples. Cut those first, before
// allocating landmarks, courtyards or buildings. No change to imported lots.
export function trimBankLots(layout: StreetLayoutScene) {
  if (!layout.waterFeatures.length) return;
  const gap = Math.min(1, 1 / (layout.metersPerUnit || 1));
  const shores = layout.waterFeatures.map(({polygon}) => {
    const loop = polygon.slice();
    if (dist(loop[0], loop.at(-1)!) < 1e-6) loop.pop();
    const side = signedPolygonArea(loop) > 0 ? -gap : gap;
    const outer = offsetPolylineVariable([loop.at(-1)!,...loop,loop[0]], [side]).slice(1,-1);
    return {polygon, outer};
  });
  const area = (p: Vec2[]) => Math.abs(signedPolygonArea(p));
  const trim = (list: StreetLayoutScene['blocks']) => list.flatMap(block => {
    if (block.manual || block.locked || block.planId || block.terminal ||
        block.buildings.some(b => b.manual || b.locked)) return [block];
    const near = shores.filter(w => polyPolyCloserThan(block.polygon,w.polygon,gap));
    if (!near.length) return [block];
    const pieces = exactVectorBooleanPolygons([[block.polygon]],near.map(w=>[w.outer]),'difference',0,0);
    // A street lot has one outer ring. Only the largest connected dry part
    // keeps the frontage and original ID. Disconnected slivers stay vacant.
    const dry = pieces?.filter(p => p.length === 1).map(([p]) => p)
      .filter(p => area(p) > 1 && !shores.some(w => polyPolyCloserThan(p,w.polygon,.001)))
      .sort((a,b) => area(b) - area(a))[0];
    if (!dry) return [];
    const inside = (poly: Vec2[]) => poly.every(p => pointInPolygon(p,dry));
    const next = {...block,polygon:dry,buildings:block.buildings.filter(b=>inside(b.polygon))};
    if (next.courtyard && !inside(next.courtyard)) {
      delete next.courtyard;
      delete next.hasCourtyardGarden;
    }
    return [next];
  });
  layout.blocks = trim(layout.blocks);
  if (layout.suburbZones) layout.suburbZones = trim(layout.suburbZones);
}
