import type { StreetLayoutScene,StreetWaterFeature,StreetBlockZone,StreetSegment,Vec2 } from '../../schema';
import { dist } from '../../engine/geometry';
import { closestPointOnSeg, segSegClosestPair } from './polylineOps';
import { buildPolyCache, pointInPolyCache, polyPolyCloserThan,polySegCloserThan,polyCacheWithinDist,signedArea } from './geometry';
import { roundPt } from './shared';

export type Reach={a:Vec2;b:Vec2;normal:Vec2;length:number};
export type Estuary={p:Vec2;width:number};
type PortSite={block:StreetBlockZone;gate:StreetSegment;access:StreetSegment;position:Vec2};

/** Require a dry backland, navigable approach and an actual freight access.
 * The quay is a structure over the surveyed sea, not a new land polygon. */
export function freightSite(base:StreetLayoutScene,sea:StreetWaterFeature,reaches:Reach[],
  mouths:Estuary[],demand:(p:Vec2)=>number,safe:(a:Vec2,b:Vec2)=>boolean,rise:(p:Vec2,q:Vec2)=>number):PortSite|undefined {
  const explicit=base.settlementKind==='port';
  if(!explicit&&base.cityScale!=='megacity')return;
  const m=base.metersPerUnit!,wet=buildPolyCache(sea.polygon);
  const shipping=base.streets.filter(s=>!s.elevated&&s.kind==='arterial'&&s.corridor!=='belt')
    .flatMap(s=>s.points.slice(1).map((b,i)=>({a:s.points[i],b})));
  const rightOfWay=base.streets.flatMap(s=>s.points.slice(1).map((q,i)=>({s,p:s.points[i],q})));
  const candidates=[];
  for(const {a,b,length,normal:[nx,ny]} of reaches){
    if(length<620)continue;
    const ux=(b[0]-a[0])/length,uy=(b[1]-a[1])/length;
    for(const frac of [.5,.27,.73]){
      const len=Math.min(1920,2*length*Math.min(frac,1-frac)-108);
      if(len<500)continue;
      const depth=Math.min(428,len*.34);
      const at=(t:number,d:number):Vec2=>roundPt([a[0]+(frac*length+t*len)*ux+d*nx/m,
        a[1]+(frac*length+t*len)*uy+d*ny/m]);
      const mid=at(0,0),traffic=demand(at(0,depth+740));
      if(traffic<(explicit?.14:.34)||mouths.some(v=>dist(v.p,mid)*m<len*.52+v.width*1.7+320))continue;
      const rect=(u:number,v:number,d:number,e:number)=>[at(u,d),at(v,d),at(v,e),at(u,e)];
      const yard=rect(-.5,.5,6,depth);
      if(signedArea(yard)<0)yard.reverse();
      const channel=rect(-.53,.53,-8,-depth-360);
      const approach=buildPolyCache(channel);
      if(!channel.every(p=>pointInPolyCache(...p,wet))||
        sea.polygon.some(p=>pointInPolyCache(...p,approach)))continue;
      if(sea.piers?.some(p=>polyPolyCloserThan(p,channel,125/m))||base.waterFeatures.some(w=>polyPolyCloserThan(yard,w.polygon,3/m)||
        (w!==sea&&polyPolyCloserThan(channel,w.polygon,45/m)))||
        base.stationYards?.some(y=>polyPolyCloserThan(yard,y.site,50/m))||
        rightOfWay.some(({p,q,s})=>polySegCloserThan(yard,...p,...q,s.width/2+28/m))||
        base.blocks.some(z=>polyPolyCloserThan(z.polygon,yard,35/m)))continue;
      const gate=[at(-.5,depth+22),at(0,depth+22),at(.5,depth+22)];
      if(!safe(gate[0],gate[2]))continue;
      const link=shipping.map(e=>closestPointOnSeg(gate[1],e.a,e.b)).map(roundPt)
        .filter(p=>dist(gate[1],p)*m<(explicit?4400:2450)&&(p[0]-gate[1][0])*nx+(p[1]-gate[1][1])*ny>15/m)
        .sort((p,q)=>dist(gate[1],p)-dist(gate[1],q))
        .find(p=>safe(gate[1],p)&&!rightOfWay.some(v=>v.s.kind==='rail'&&v.s.railService!=='tram'&&
          segSegClosestPair(gate[1],p,v.p,v.q).d<18/m));
      if(!link)continue;
      const relief=rise(mid,at(0,1100));
      if(relief>125)continue;
      const score=len/1200+traffic*.9-dist(link,gate[1])*m/1550-relief/93;
      candidates.push({score,len,depth,at,rect,gate,link,yard,mid});
    }
  }
  const best=candidates.sort((a,b)=>b.score-a.score)[0];
  if(!best)return;
  const {len,depth,at,rect,gate,link,yard,mid}=best;
  const id='freight-'+sea.id,gateRoad='local-gate-'+id;
  const apron=rect(-.49,.49,-depth*.51,6);
  const quay=[at(-.5,7),at(-.5,-depth*.54),at(-.28,-depth*.54),at(-.28,-depth*.63),
    at(.48,-depth*.63),at(.48,-depth*.47),at(.5,-depth*.47),at(.5,7)];
  const breakwater=[at(-.49,-depth*.54),at(-.515,-depth*.93),at(-.48,-depth*1.22),at(-.29,-depth*1.39),at(-.11,-depth*1.39)];
  const stacks:Vec2[][]=[];
  const block:StreetBlockZone={id,kind:'workshop',development:'industrial',polygon:yard,buildings:[],
    terminal:{seaId:sea.id,gateRoad,apron,quay,breakwater,stacks}};
  const n=Math.ceil(len/192);
  for(let i=0;i<n;i++){
    const u=-.48+.96*i/n,v=u+.96/n;
    for(let j=0;j<Math.floor(depth/22);j++){
      if(j%5===4)continue;
      const d=-depth*.32+j*22;
      // Shorter stack runs leave space for loading aisles and the gate.
      if(i===Math.floor(n/2)&&j>depth/32)continue;
      const x=u+(7+(i*13+j*23)%19)/len, y=v-(10+(i*29+j*7)%21)/len;
      if(y-x>100/len){
        const a=x+(y-x)*(.4+.18*(j%2));
        stacks.push(rect(x,a-6/len,d,d+13),rect(a+6/len,y,d,d+13));
      }else if(y-x>12/len)stacks.push(rect(x,y,d,d+13));
    }
    const margin=16/len;
    block.buildings.push({id:id+'-shed-'+i,kind:'workshop',heightTier:1,roofForm:'shed',
      polygon:rect(u+margin,v-margin,depth*.74,depth*.94),roofColor:i%3?'#879fac':'#98a4a7',
      plot:{blockId:id,development:'industrial',use:'warehouse',floors:1,
        entrance:at((u+v)/2,depth*.94),frontageMeters:Math.round(len*(v-u)-32)}});
  }
  return {block,position:mid,
    gate:{id:gateRoad,kind:'street',corridor:'quay',name:'港区大道',points:gate,width:21/m},
    access:{id:'local-access-'+id,kind:'street',corridor:'quay',name:'疏港路',points:[gate[1],link],width:21/m}};
}

/** Reserve a straight approach perpendicular to the working face, only
 * where there is room for the full 300 m fairway. No depth is inferred. */
export function planFairway(port:NonNullable<StreetBlockZone['terminal']>,sea:StreetWaterFeature,
  tide:NonNullable<StreetWaterFeature['tide']>,m:number){
  const [a,b]=port.quay.slice(3,5),face=port.quay[0],span=dist(a,b);
  const x=(b[0]-a[0])/span,y=(b[1]-a[1])/span;
  const sign=Math.sign((face[1]-a[1])*x-(face[0]-a[0])*y);
  const at=(d:number):Vec2=>roundPt([(a[0]+b[0])*.5+sign*y*d/m,(a[1]+b[1])*.5-sign*x*d/m]);
  const water=buildPolyCache(sea.polygon),start=at(270);
  if(!pointInPolyCache(...start,water)||polyCacheWithinDist(...start,water,160/m))return;
  for(let d=5800;d>=1300;d-=500){
    const end=at(d);
    if(!pointInPolyCache(...end,water)||
      sea.polygon.some((p,i)=>dist(p,sea.polygon[(i+1)%sea.polygon.length])>1e-6&&segSegClosestPair(start,end,p,sea.polygon[(i+1)%sea.polygon.length]).d<155/m))continue;
    if(tide.flats.some(f=>polySegCloserThan(f.polygon,...start,...end,155/m))||
      sea.piers?.some(p=>polySegCloserThan(p,...start,...end,155/m))||
      port.breakwater.slice(1).some((p,i)=>segSegClosestPair(start,end,p,port.breakwater[i]).d<155/m))continue;
    port.fairway=[start,end];
    break;
  }
}
