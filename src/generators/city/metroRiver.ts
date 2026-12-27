import type { StreetLayoutScene, StreetSegment, StreetWaterFeature, Vec2 } from '../../schema';
import { dist } from '../../engine/geometry';
import { buildRibbonPolygon } from './polylineOps';
import { crossingSpans } from './terminus';
import { polySegCloserThan } from './geometry';

/** Interpolate long reaches, keeping every control point of the regional
 * survey and its width. The axis cannot leave the surveyed channel. */
export function refineRiver(f:StreetWaterFeature,m:number){
  const p=f.centerline,r=f.riverWidths;
  if(!p||!r||p.length!==r.length||p.length<3)return;
  const line:Vec2[]=[p[0]],widths=[r[0]];
  const unit=(a:Vec2,b:Vec2):Vec2=>{
    const d=Math.max(.001,dist(a,b));
    return [(b[0]-a[0])/d,(b[1]-a[1])/d];
  };
  let chain=0;
  for(let i=1;i<p.length;i++){
    const a=p[i-1],b=p[i],d=dist(a,b);
    const [x,y]=unit(a,b);
    const n=Math.min(28,Math.max(1,Math.round(d*m/325)));
    const before=unit(p[i-2]??a,b),after=unit(a,p[i+1]??b);
    const u=x*before[1]-y*before[0],v=x*after[1]-y*after[0];
    for(let j=1;j<n;j++){
      const t=j/n,w=r[i-1]*(1-t)+r[i]*t,s=chain+t*d*m;
      const bow=(u*(1-t)-v*t)*d*t*(1-t)*.84;
      const k=Math.min(.31*w,Math.max(-.31*w,bow))*Math.sin(Math.PI*t)**.55;
      line.push([a[0]+t*(b[0]-a[0])-k*y,a[1]+t*(b[1]-a[1])+k*x]);
      widths.push(w*(1+Math.sin(Math.PI*t)*(.145*Math.sin(s/510)+.057*Math.cos(s/178))));
    }
    line.push(b);widths.push(r[i]);chain+=d*m;
  }
  if(line.length===p.length)return;
  f.centerline=line;f.riverWidths=widths;f.polygon=buildRibbonPolygon(line,widths.map(v=>v*.5));
}

export type Landing={point:Vec2;road:StreetSegment;distance:number;score:number};

/** Offer actual links between the two quay roads, where the local grid
 * would otherwise finish against the bank on both sides of a major river. */
export function bridgeQuays(base:StreetLayoutScene,f:StreetWaterFeature,
  pairs:Map<number,Landing[]>,demand:(p:Vec2)=>number,crossings:Map<StreetSegment,()=>void>,entries:Map<StreetSegment,Vec2[]>){
  const m=base.metersPerUnit!,decks=f.bridges??=[];
  function nearby(l:Landing){
    return (entries.get(l.road)??[]).filter(p=>dist(p,l.point)*m<310)
      .sort((p,q)=>dist(p,l.point)-dist(q,l.point)).slice(0,3);
  }
  const list=[...pairs.values()].filter(v=>v.length===2)
    .flatMap(([l,r])=>{
      const left=nearby(l),right=nearby(r),span=dist(l.point,r.point);
      return [l.point,...left].flatMap(a=>[r.point,...right].flatMap(b=>{
        const shift=Math.abs(dist(l.point,a)-dist(r.point,b));
        if(dist(a,b)>1.1*span||shift>.45*span)return [];
        const ends=Number(a!==l.point)+Number(b!==r.point);
        const rank=(l.score+r.score)*.5+.25*ends-.18*shift/span;
        return [{a,b,rank,station:l.distance}];
      }));
    }).sort((a,b)=>b.rank-a.rank||a.station-b.station);
  let count=0;
  for(const {a,b} of list){
    const score=Math.min(demand(a),demand(b));
    if(score<.24||dist(a,b)*m>625)continue;
    const middle:Vec2=[(a[0]+b[0])/2,(a[1]+b[1])/2];
    if(decks.some(d=>dist(d.position,middle)*m<750))continue;
    const st:StreetSegment={id:'local-crossing-'+f.id+'-'+count,kind:'street',width:22/m,points:[a,b]};
    const spans=crossingSpans(f,[st],m);
    if(spans.length!==1)continue;
    const deck=spans[0];
    if(decks.some(c=>dist(c.position,deck.position)*m<Math.max(840,1920-1020*score))||
      base.waterFeatures.some(w=>w!==f&&polySegCloserThan(w.polygon,...a,...b,18/m))||
      base.stationYards?.some(y=>polySegCloserThan(y.site,...a,...b,20/m))||
      base.blocks.some(l=>l.buildings.some(h=>polySegCloserThan(h.polygon,...a,...b,14/m))))continue;
    base.streets.push(st);
    decks.push(deck);
    crossings.set(st,()=>{f.bridges=f.bridges?.filter(d=>d!==deck);});
    count++;
  }
}
