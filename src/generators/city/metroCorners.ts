import type { StreetLayoutScene, Vec2 } from '../../schema';
import type { Prng } from '../../engine/prng';
import { dist } from '../../engine/geometry';
import { bboxOfPts, FlatSpatialGrid, polyPolyCloserThan, polySegCloserThan,pointInOpenPolyXY } from './geometry';
import { roundPt } from './shared';

type Limit = { polygon: Vec2[]; gap: number } | { a: Vec2; b: Vec2; gap: number };

/** Recover the street-facing parts of land left by intersecting alignments.
 * Work outwards from a real frontage, after pruning the street network.
 * A narrow wedge can carry a short terrace, but a landlocked pocket, flood
 * terrace, rail reserve or the toe of a bridge is never a building site. */
export function settleCorners(l:StreetLayoutScene,w:number,h:number,demand:(p:Vec2)=>number,rng:Prng){
  const m=l.metersPerUnit!;
  const index=new FlatSpatialGrid<Limit>(w,h,Math.max(220/m,w/320));
  function reserve(polygon:Vec2[],gap:number){
    const {minX,minY,maxX,maxY}=bboxOfPts(polygon);
    index.insert(minX-gap,minY-gap,maxX+gap,maxY+gap,{polygon,gap});
  }
  for(const b of l.blocks)reserve(b.polygon,3/m);
  for(const y of l.stationYards??[])reserve(y.site,13/m);
  for(const f of l.waterFeatures){
    reserve(f.polygon,Math.max(.12,13/m));
    for(const bank of f.banks??[])reserve(bank.polygon,(bank.kind==='quay'?3:25)/m);
  }
  for(const s of l.streets){
    const gap=s.width/2+(s.kind==='rail'?8:2)/m;
    for(let j=1;j<s.points.length;j++){
      const a=s.points[j-1],b=s.points[j];
      index.insert(Math.min(a[0],b[0])-gap,Math.min(a[1],b[1])-gap,
        Math.max(a[0],b[0])+gap,Math.max(a[1],b[1])+gap,{a,b,gap});
    }
  }
  function clear(p:Vec2[]){
    const {minX,minY,maxX,maxY}=bboxOfPts(p);
    return minX>=0&&minY>=0&&maxX<=w&&maxY<=h&&
      !index.query(minX,minY,maxX,maxY,e=>'polygon' in e?polyPolyCloserThan(p,e.polygon,e.gap):
        polySegCloserThan(p,...e.a,...e.b,e.gap));
  }
  for(const s of l.streets){
    // The inner alleys have already been allocated to their parent block.
    if(s.elevated||s.kind!=='street'||s.id.startsWith('local-m')||s.id.startsWith('local-crossing-'))continue;
    for(let j=1;j<s.points.length;j++){
      const a=s.points[j-1],b=s.points[j],length=dist(a,b)*m;
      if(length<55)continue;
      const dx=(b[0]-a[0])/length,dy=(b[1]-a[1])/length;
      const angle=Math.atan2(dy,dx);
      const start=s.width*.5*m+5;
      const count=Math.ceil(length/180);
      const step=length/count;
      for(const side of [1,-1]){
        const at=(x:number,y:number):Vec2=>roundPt([a[0]+dx*x-side*dy*(y+start),a[1]+dy*x+side*dx*(y+start)]);
        // Find an accessible length of kerb before testing the two depths
        // independently. The last check uses the complete rounded polygon.
        for(let i=0;i<count;i++){
          const centre=(i+.5)*step;
          // Most kerbs face an existing block. Reject these before any
          // four-corner test, particularly along long water polygons.
          const [x,y]=at(centre,19);
          if(index.query(x,y,x,y,e=>'polygon' in e&&pointInOpenPolyXY(x,y,e.polygon)))continue;
          const access=demand(at(centre,25));
          if(access<.35)continue;
          const plot=(u:number,v:number,p:number,q:number)=>{
            const ring=[at(u,0),at(v,0),at(v,q),at(u,p)];
            return side>0?ring:ring.reverse();
          };
          let u=i*step+5,v=(i+1)*step-5;
          if(!clear(plot(centre-12,centre+12,30,30)))continue;
          while(u<centre-13&&!clear(plot(u,centre+12,30,30)))u+=10;
          while(v>centre+13&&!clear(plot(u,v,30,30)))v-=10;
          if(v-u<38||!clear(plot(u,v,30,30)))continue;
          let p=30,q=30;
          for(const add of [54,28,14,7]){
            if(clear(plot(u,v,p+add,q+add))){p+=add;q+=add;continue;}
            if(clear(plot(u,v,p+add,q)))p+=add;
            if(clear(plot(u,v,p,q+add)))q+=add;
          }
          const polygon=plot(u,v,p,q);
          const seed=rng.nextInt(1,999999);
          const kind=access>.54&&rng.chance(.37)?'commercial':'residential';
          l.blocks.push({id:'inset-'+l.blocks.length,polygon,kind,buildings:[],development:'extension',
            fabric:{seed,angle:side===1?angle:angle+Math.PI,coverage:Math.min(.88,access),pattern:'frontage',gradient:[0,0]}});
          reserve(polygon,3/m);
        }
      }
    }
  }
}
