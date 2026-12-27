import { metroConnectors } from '../../engine/metro';
import type { CitySurvey } from '../../engine/atlas/citySurvey';
import type { BoundaryAnchor, CityBlueprintSpec, MetroPlan, StreetLayoutScene, StreetSegment, Vec2 } from '../../schema';
import { dist } from '../../engine/geometry';
import { splitPolylineByPredicate } from './polylineOps';
import { buildPolyCache,pointInPolyCache,polyCacheWithinDist,polyCacheSegCloserThan } from './geometry';
import { roundPt } from './shared';
import { buildStationYards } from './civicStreets';
import { ensureZeroBareWaterCrossings } from './namedStreetsAndBridges';
import { replaceRailBridges, serveOuterTerminus } from './terminus';

const mix=(a:Vec2,b:Vec2,t:number)=>roundPt([a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t]);

import { buildTransit } from './transit';

/** A bridge over a river cannot also authorize a road over the sea at
 * its mouth. Split only local proposals, before allocating any decks.
 * Surveyed crossings, elevated links and user routes keep their geometry. */
export function landApproaches(base:StreetLayoutScene,m:number){
  const coast=base.waterFeatures.filter(f=>f.kind==='harbor').map(f=>buildPolyCache(f.polygon));
  if(!coast.length)return;
  const inland=base.waterFeatures.filter(f=>f.kind!=='harbor').map(f=>buildPolyCache(f.polygon));
  const landing=(p:Vec2)=>inland.every(c=>!pointInPolyCache(...p,c)&&!polyCacheWithinDist(...p,c,12/m));
  base.streets=base.streets.flatMap(s=>{
    if(s.sourceRouteId||s.elevated||s.kind!=='arterial')return [s];
    const margin=s.width/2+12/m;
    const touches=(p:Vec2[],gap:number)=>p.slice(1).some((q,i)=>
      coast.some(c=>polyCacheSegCloserThan(c,...p[i],...q,gap)));
    if(!touches(s.points,margin))return [s];
    const runs=splitPolylineByPredicate(s.points,(x,y)=>coast.every(c=>
      !pointInPolyCache(x,y,c)&&!polyCacheWithinDist(x,y,c,margin)),12/m);
    const keep:StreetSegment[]=[];
    for(const points of runs){
      // Never finish on a bridge deck. Retreat to dry land on either end.
      for(let k=0;k<2;k++){
        while(points.length>=2&&!landing(points[0])){
          const a=points[0],b=points[1],length=dist(a,b);
          let found=false;
          for(let d=12/m;d<length;d+=12/m){
            const p=mix(a,b,d/length);
            if(landing(p)){points[0]=p;found=true;break;}
          }
          if(found)break;
          points.shift();
        }
        points.reverse();
      }
      const length=points.slice(1).reduce((d,p,i)=>d+dist(p,points[i]),0);
      if(length*m<135||touches(points,s.width/2))continue;
      keep.push({...s,id:keep.length?s.id+'-coast'+keep.length:s.id,points});
    }
    return keep;
  });
}

export function buildMetroNetwork(base:StreetLayoutScene,plan:MetroPlan,w:number,h:number,bp:CityBlueprintSpec,
  anchors:readonly BoundaryAnchor[],survey?:CitySurvey) {
  const {axes,hubs}=plan, {streets,waterFeatures}=base;
  const unit=Math.min(w/1.6,h)/1000;
  const avenue=(id:string,points:Vec2[],belt=false,name?:string)=>{
    const st:StreetSegment={id,kind:'arterial',corridor:belt?'belt':'avenue',points,
      name,width:(belt?3.65:3.05)*unit};
    streets.push(st);
  };
  axes.forEach((a,i)=>avenue('transit-'+i,a,false,bp.namedStreets[i]?.name));
  for(const p of metroConnectors(plan,w,h,base.cityScale))avenue(p.id,p.points,p.belt);
  // Continue existing corridors to the regional network. No invented intercity trains.
  const roads=anchors.filter(a=>a.kind==='road');

  if(survey)streets.push(...survey.roads);
  else for(const a of anchors){
    if(a.kind!=='road'&&a.kind!=='railway')continue;
    const rail=a.kind==='railway';
    const candidates=rail?hubs:axes.flat();
    const end=candidates.slice().sort((b,c)=>dist(b,a.position)-dist(c,a.position))[0];

    const points=[a.position,end];
    streets.push({id:'st-art-open-'+a.id,kind:rail?'rail':'arterial',points,
      name:a.label,width:(rail?3.4:5)*unit,railService:rail?'intercity':undefined,
      corridor:rail?undefined:'avenue'});
  }
  if(!survey&&!roads.length){
    for(const [i,p] of hubs.entries()){
      if(!i)continue;
      const [x,y]=hubs[0],dx=p[0]-x,dy=p[1]-y;
      const k=Math.min(dx===0?Infinity:((dx>0?w:0)-x)/dx,dy===0?Infinity:((dy>0?h:0)-y)/dy);
      if(Number.isFinite(k)&&k>1)avenue('out-'+i,[p,mix(hubs[0],p,k)]);
    }
  }
  // Size the site before testing clearances. Shrinking a station afterwards
  // left its entry behind and forced terminals kilometres down the line.
  const m=base.metersPerUnit!;
  for(const s of streets)s.width=(s.kind==='rail'?16:s.corridor==='belt'?52:s.corridor==='avenue'?36:32)/m;
  const outer=bp.spatialPlan?.railTerminus;
  base.stationYards=(outer&&serveOuterTerminus(w,h,anchors,streets,waterFeatures,[],[],outer))||
    buildStationYards(streets,waterFeatures,[],[],false,Math.min(1,6.5/m));
  landApproaches(base,m);
  replaceRailBridges(waterFeatures,base.streets.filter(s=>s.kind==='rail'||s.kind==='arterial'),m);
  ensureZeroBareWaterCrossings(base);
  const access=bp.spatialPlan?.railAccess;
  const tubes=buildTransit(base,w,h,access!=='none'&&access!=='outer');
  replaceRailBridges(waterFeatures,base.streets.filter(s=>s.railService!=='tram'&&(s.kind==='rail'||s.kind==='arterial')),m);
  return tubes;
}
