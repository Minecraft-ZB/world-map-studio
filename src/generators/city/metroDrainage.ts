import type { ReliefGrid, StreetWaterFeature, Vec2 } from '../../schema';
import type { Prng } from '../../engine/prng';
import { dist } from '../../engine/geometry';
import { MinHeap } from '../../engine/heap';
import { reliefAt } from '../../engine/atlas/relief';
import { buildPolyCache, pointInPolyCache } from './geometry';
import { buildRibbonPolygon, segIntersectParams, closestPointOnSeg } from './polylineOps';
import { roundPt } from './shared';

type Water=StreetWaterFeature;
const mix=(a:Vec2,b:Vec2,t:number):Vec2=>[a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t];

// First wet crossing, even where a single segment spans the entire stream.
// Stop inside the receiving ribbon, never at the nearest arbitrary map edge.
function discharge(path:Vec2[],waters:Water[]){
  for(let i=1;i<path.length;i++){
    const a=path[i-1],b=path[i];
    let first=Infinity,to:Water|undefined,end=1;
    for(const f of waters){
      const p=f.polygon;
      let enter=Infinity,exit=1;
      for(let j=0;j<p.length;j++){
        const c=p[j],d=p[(j+1)%p.length];
        if(Math.max(a[0],b[0])<Math.min(c[0],d[0])||Math.min(a[0],b[0])>Math.max(c[0],d[0])||
          Math.max(a[1],b[1])<Math.min(c[1],d[1])||Math.min(a[1],b[1])>Math.max(c[1],d[1]))continue;
        const u=segIntersectParams(...a,...b,...c,...d)?.[0];
        if(u===undefined)continue;
        if(u<enter){exit=Math.min(1,enter);enter=u;}else exit=Math.min(exit,u);
      }
      if(enter<first){first=enter;end=exit;to=f;}
    }
    if(to){
      const hit=mix(a,b,first+Math.min((end-first)*.5,.32/Math.max(.01,dist(a,b))));
      if(!pointInPolyCache(...hit,buildPolyCache(to.polygon)))return;
      return {to,line:[...path.slice(0,i),hit]};
    }
  }
}

// Set the two lips of a tidal mouth on the coast tangent. The outlet
// centre is still just inside the receiving water, as for tributaries.
function openMouth(axis:Vec2[],ring:Vec2[],bank:Vec2[],width:number){
  const n=axis.length,p=axis[n-1];
  let best=Infinity,dx=0,dy=0;
  for(let i=0;i<bank.length;i++){
    const a=bank[i],b=bank[(i+1)%bank.length],len=dist(a,b);
    if(len<.001)continue;
    const d=dist(p,closestPointOnSeg(p,a,b));
    if(d<best){best=d;dx=(b[0]-a[0])/len;dy=(b[1]-a[1])/len;}
  }
  const a=ring[n-1],b=ring[n];
  if(!b||Math.abs(dist(a,b)-width)>.01)return;
  const side=(a[0]-b[0])*dx+(a[1]-b[1])*dy;
  if(Math.abs(side)<.65*width)return;
  const shift=width*.5*Math.sign(side);
  const l:Vec2=[p[0]+dx*shift,p[1]+dy*shift],r:Vec2=[p[0]-dx*shift,p[1]-dy*shift];
  if(!pointInPolyCache(...l,buildPolyCache(bank))||!pointInPolyCache(...r,buildPolyCache(bank)))return;
  // A short final reach can otherwise fold back on itself.
  const at=axis[n-2],x=p[0]-at[0],y=p[1]-at[1];
  if(Math.abs((l[0]-p[0])*x+(l[1]-p[1])*y)>.8*(x*x+y*y))return;
  ring[n-1]=l;ring[n]=r;
}

/** Grow a directed catchment forest backwards from actual outlets. Moving
 * uphill towards the mouth is expensive. In flat terrain the roughness of the
 * substrate chooses different valleys. Only the local detail may be incised. */
export function planDrainage(w:number,h:number,m:number,water:Water[],hubs:Vec2[],
  demand:(p:Vec2)=>number,rng:Prng,ground?:ReliefGrid,feeders=false):Water[] {
  const outlets=water.filter(f=>f.kind==='harbor');
  const coast=!feeders&&outlets.length>0;
  const rivers=water.filter(f=>(feeders?!!f.drainsTo:f.kind==='river')&&f.centerline);
  const result:Water[]=[];
  if(!coast&&!rivers.length)return result;
  const nx=144,ny=96,size=nx*ny,dx=w/nx,dy=h/ny;
  const heap=new MinHeap(),cost=new Float64Array(size).fill(Infinity);
  const points:Vec2[]=[],height=new Float64Array(size),next=new Int32Array(size).fill(-1);
  const done=new Uint8Array(size),blocked=new Uint8Array(size),load=new Float32Array(size);
  const wet=water.map(f=>buildPolyCache(f.polygon));
  const seas=outlets.map(f=>buildPolyCache(f.polygon));
  // On a coastal plain, favour a few low valleys over the shortest
  // perpendicular to the sea. Keep the entire wet edge available to drain.
  const substrate=rng.fork('valleys');
  const phases=Array.from({length:4},()=>substrate.range(-3,3));
  const resistance=new Float32Array(size);
  const seed=(i:number,level=0)=>{if(cost[i]!==0){cost[i]=level;heap.push(i,level);}};
  for(let i=0;i<size;i++){
    const p:Vec2=[(i%nx+rng.range(.24,.76))*dx,(Math.floor(i/nx)+rng.range(.24,.76))*dy];
    points.push(p);
    const z=ground?reliefAt(ground,...p):0;
    height[i]=z+rng.range(0,.014)*dx*m;
    load[i]=Math.max(0,demand(p));
    const x=p[0]/dx,y=p[1]/dy;
    const ridge=Math.sin(x*.23+y*.14+phases[0]+1.4*Math.cos(y*.26+phases[1]))+
      .73*Math.cos(y*.32-x*.21+phases[2])+.46*Math.sin(.91*x+.51*y+phases[3]);
    resistance[i]=1+(coast?1.56:1.13)*(ridge+2.2)**2*.25;
    if(coast&&seas.some(c=>pointInPolyCache(...p,c))){
      const out=1+Math.cos(x*.34+y*.245+phases[1])+.32*Math.sin(.61*y-.24*x+phases[2]);
      seed(i,dx*(3.5*out+1.22*resistance[i]));
    }
    else if(wet.some(c=>pointInPolyCache(...p,c))||hubs.some(q=>dist(q,p)<dx*1.25))blocked[i]=1;
  }
  // Inland feeder streams must return to a surveyed channel. No inferred
  // extension across a cropped edge or through a dry settlement.
  if(!coast)for(const river of rivers){
    const line=river.centerline!;
    for(let n=1;n<line.length;n++){
      const a=line[n-1],b=line[n],k=Math.ceil(2*dist(a,b)/Math.min(dx,dy));
      for(let j=1;j<k;j++){
        const p=mix(a,b,j/k),x=Math.floor(p[0]/dx),y=Math.floor(p[1]/dy);
        if(x<0||y<0||x>=nx||y>=ny)continue;
        const i=x+y*nx;
        points[i]=p;seed(i);
      }
    }
  }
  const flow=new Float32Array(size).fill(1),order:number[]=[];
  while(heap.size){
    const i=heap.pop();
    if(done[i])continue;
    done[i]=1;order.push(i);
    for(const step of [-nx-1,-nx,-nx+1,-1,1,nx-1,nx,nx+1]){
      const j=i+step;
      if(j<0||j>=size||done[j]||blocked[j]||Math.abs(i%nx-j%nx)>1)continue;
      const uphill=Math.max(0,height[i]-height[j]);
      const length=dist(points[i],points[j]);
      const roughness=(resistance[i]+resistance[j])*.5;
      const v=cost[i]+length*roughness+uphill*62/m+Math.max(0,height[j])*.11/m;
      if(v>=cost[j])continue;
      cost[j]=v;next[j]=i;heap.push(j,v);
    }
  }
  const run=new Float32Array(size),access=new Float32Array(size);
  for(const i of order){
    const j=next[i];
    if(j<0)continue;
    access[i]=Math.max(load[i],access[j]);
    run[i]=1+run[j];
  }
  for(const i of order.reverse())if(next[i]>=0)flow[next[i]]+=flow[i];
  const phase=rng.range(0,6);
  const score=(i:number)=>access[i]*.79+.29*Math.min(1,run[i]/34)+.15*Math.min(1,flow[i]/10)
    +.09*Math.sin(i*3.71+phase);
  const candidates=order.filter(i=>next[i]>=0&&run[i]>=(feeders?6:10)&&load[i]>.075&&access[i]>.3)
    .sort((a,b)=>score(b)-score(a));
  const limit=feeders?Math.min(12,rivers.length+2):coast?(w*m>65000?16:w*m>20000?11:6):Math.min(7,2+rivers.length);
  const sources:Vec2[]=[];
  for(const start of candidates){
    if(wet.some(c=>pointInPolyCache(...points[start],c))||sources.some(p=>dist(p,points[start])<dx*(feeders?8:coast?11:14)))continue;
    const path:Vec2[]=[];
    for(let i=start;i>=0;i=next[i])path.push(points[i]);
    // Smooth local runs only. Survey vertices remain the exact parent points.
    for(let pass=0;pass<4;pass++){
      const previous=path.slice();
      for(let i=1;i<path.length-1;i++)path[i]=mix(previous[i],mix(previous[i-1],previous[i+1],.5),.63);
    }
    // Low-gradient urban reaches can bend within the valley. Fade the
    // displacement to zero at both ends; clip again at the first real outlet.
    const axis=path.slice(),bend=phase+start;
    for(let i=1;i<path.length-1;i++){
      const p=axis[i-1],q=axis[i+1],len=dist(p,q);
      const slope=ground?Math.abs(reliefAt(ground,...p)-reliefAt(ground,...q))/Math.max(1,len*m):0;
      const k=(.78*Math.sin(i*.53+bend)+.21*Math.sin(i*1.18+bend*.3))*
        Math.min(1,i*.37,(path.length-1-i)*.37)*dy/(Math.max(.01,len)*(1+slope*16));
      path[i]=[axis[i][0]-(q[1]-p[1])*k,axis[i][1]+(q[0]-p[0])*k];
    }
    if(path.some(([x,y])=>x<0||x>w||y<0||y>h))continue;
    const mouth=discharge(path,[...water,...result]);
    if(!mouth||mouth.line.length<(feeders?6:9)||mouth.to.kind==='pond'||(feeders&&!mouth.to.drainsTo))continue;
    const {to,line}=mouth;
    // A through river can leave the survey before reaching the sea. It is
    // an obstacle, not a verified outlet of this coastal catchment.
    if(coast&&to.kind!=='harbor'&&!to.drainsTo)continue;
    if(line.some(p=>hubs.some(q=>dist(p,q)<dx*.76)))continue;
    // A finer curve through this catchment only. Endpoints and surveyed
    // parent features stay pinned. Subdivision never crosses a new outlet.
    for(let i=line.length-2;i>=1;i--){
      const a=line[i-1],b=line[i],c=line[i+1];
      line.splice(i,1,mix(a,b,.74),mix(b,c,.25));
    }
    const id=(feeders?'brook-':'drain-')+result.length;
    const primary=to.kind==='harbor';
    const trunk=primary&&result.every(w=>w.drainsTo!==to.id);
    const catchment=Math.min(1,path.length/48);
    const max=Math.min(primary?215:54, to.drainsTo?(to.riverWidths?.at(-1)??1)*m*.45:Infinity,
      Math.max(16,w*m*(trunk?.0041:primary?.00194:.001)))*
      (trunk?1:rng.range(.5,1)*(.53+.47*catchment));
    // A tide-influenced reach fans out near open water. Work in metres so
    // resampling a short channel does not turn it into a uniform estuary.
    const remaining=line.map(()=>0);
    for(let i=line.length-2;i>=0;i--)remaining[i]=remaining[i+1]+dist(line[i],line[i+1])*m;
    const tidalReach=Math.min(remaining[0]*.54,15*max);
    const widths=line.map((_,i)=>{
      const t=i/(line.length-1);
      const flare=primary&&tidalReach>0?(trunk?1.8:1.1)*Math.max(0,1-remaining[i]/tidalReach)**2:0;
      return Math.round(1000*max*((.19+.48*Math.sqrt(t)+.33*t**5)*(1+.085*Math.sin(i*.56+phase)+.033*Math.sin(i*1.28))+flare)/m)/1000;
    });
    const centerline=line.map((p,i)=>i===line.length-1?p:roundPt(p));
    const polygon=buildRibbonPolygon(centerline,widths.map(r=>r/2));
    if(primary)openMouth(centerline,polygon,to.polygon,widths.at(-1)!);
    const cache=buildPolyCache(polygon);
    if(polygon.length<4||hubs.some(p=>pointInPolyCache(...p,cache)))continue;
    result.push({id,kind:'canal',drainsTo:to.id,polygon,centerline,riverWidths:widths,bridges:[]});
    sources.push(points[start]);
    wet.push(cache);
    if(result.length===limit)break;
  }
  if(coast&&result.length){
    result.push(...planDrainage(w,h,m,[...water,...result],hubs,demand,rng.fork('feeders'),ground,true));
  }
  return result;
}
