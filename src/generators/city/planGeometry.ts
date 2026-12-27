import { dist } from '../../engine/geometry';
import type { Vec2 } from '../../schema';
import { pointInOpenPolyXY, polyPolyCloserThan, segSegDistSqXY, signedArea } from './geometry';
import { clipPolyByHalfPlane, makeRectPoly } from './polylineOps';

export type Area = Vec2[];
export class PlanConflict extends Error {
  constructor(readonly id:string,reason:string) {super(reason);}
}

export function centre(p:Area):Vec2 {
  return [p.reduce((n,v)=>n+v[0],0)/p.length,p.reduce((n,v)=>n+v[1],0)/p.length];
}
export const segments = (p:Area) => p.slice(1).map((b,i):[Vec2,Vec2]=>[p[i],b]);
export const rim = (p:Area) => segments([...p,p[0]]);
const cross = (a:Vec2,b:Vec2,c:Vec2)=>(b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);
export const hits = (a:Area,b:Area)=>polyPolyCloserThan(a,b,.000001);
export const contains = (p:Area,v:Vec2)=>pointInOpenPolyXY(...v,p);
export const positive = (p:Area)=>signedArea(p)<0?[...p].reverse():p;
export const orient = (p:Vec2,angle:number)=>(x:number,y:number):Vec2=>[
  p[0]+x*Math.cos(angle)-y*Math.sin(angle), p[1]+x*Math.sin(angle)+y*Math.cos(angle)];
export function strip(a:Vec2,b:Vec2,r:number,cap=r):Area {
  return makeRectPoly(...centre([a,b]),dist(a,b)/2+cap,r,Math.atan2(b[1]-a[1],b[0]-a[0]));
}
export function insideRing(p:Area,ring:Area){
  return p.every(v=>contains(ring,v))&&rim(p).every(([a,b])=>rim(ring).every(([u,v])=>
    segSegDistSqXY(...a,...b,...u,...v)>1e-12));
}

function clean(p:Area){
  return p.filter((v,i)=>dist(v,p[(i+1)%p.length])>1e-7);
}
// A concave boundary is partitioned into disjoint convex pieces, so a cut
// can never create a synthetic edge joining the two arms of a U-shaped lot.
export function partition(input:Area,id:string,strict=false):Area[] {
  const p=positive(clean(input));
  if (strict){
    if(p.length<3||Math.abs(signedArea(p))<1e-6)throw new PlanConflict(id,'用地没有有效面积');
    const edges=rim(p);
    if(edges.some(([a,b],i)=>edges.some(([u,v],j)=>j>i+1&&!(i===0&&j===p.length-1)&&
      segSegDistSqXY(...a,...b,...u,...v)<1e-12)))throw new PlanConflict(id,'用地边界自交');
  }
  const result:Area[]=[];
  while(p.length>=3){
    const n=p.length;
    if(p.every((v,i)=>cross(p[(i+n-1)%n],v,p[(i+1)%n])>=-1e-8)){
      result.push(p);
      break;
    }
    const k=p.findIndex((v,i)=>{
      const a=p[(i+n-1)%n],b=p[(i+1)%n];
      return cross(a,v,b)>1e-9&&!p.some(q=>q!==a&&q!==v&&q!==b&&
        cross(a,v,q)>=0&&cross(v,b,q)>=0&&cross(b,a,q)>=0);
    });
    if(k<0)throw new PlanConflict(id,'无法安全切分边界，请检查重叠顶点');
    result.push([p[(k+n-1)%n],p[k],p[(k+1)%n]]);
    p.splice(k,1);
  }
  return result;
}

export function subtract(lots:Area[],masks:Area[],minArea:number){
  let pieces=lots;
  for(const mask of masks){
    const edges=rim(positive(mask));
    const next:Area[]=[];
    for(const part of pieces){
      if(!hits(part,mask)){next.push(part);continue;}
      let rest=part;
      for(const [a,b] of edges){
        if(rest.length<3)break;
        const nx=a[1]-b[1],ny=b[0]-a[0];
        const outside=clean(clipPolyByHalfPlane(rest,...a,-nx,-ny));
        if(outside.length>=3&&signedArea(outside)>minArea)next.push(outside);
        rest=clipPolyByHalfPlane(rest,...a,nx,ny);
      }
    }
    pieces=next;
    if(!pieces.length)break;
    if(pieces.length>1800)throw new PlanConflict('geometry','切分过密，请分区提交');
  }
  return pieces;
}

// Visibility graph with mandatory intermediate stops. Exact routes never
// pass through this search or get silently straightened.
export function detour(a:Vec2,b:Vec2,free:(u:Vec2,v:Vec2)=>boolean,candidates:Area,id:string):Area {
  if (free(a,b))return [a,b];
  const nodes=[a,b,...candidates.sort((u,v)=>dist(a,u)+dist(b,u)-dist(a,v)-dist(b,v)).slice(0,58)];
  const cost=nodes.map(()=>Infinity),prev=nodes.map(()=>-1),done=new Set<number>();
  cost[0]=0;
  while(done.size<nodes.length){
    let k=-1;
    for(let i=0;i<nodes.length;i++)if(!done.has(i)&&Number.isFinite(cost[i])&&(k<0||cost[i]<cost[k]))k=i;
    if(k<0)break;
    if(k===1){
      const path:Area=[];
      for(let n=1;n>=0;n=prev[n])path.unshift(nodes[n]);
      return path;
    }
    done.add(k);
    for(let j=1;j<nodes.length;j++){
      const d=cost[k]+dist(nodes[k],nodes[j]);
      if(!done.has(j)&&d<cost[j]&&free(nodes[k],nodes[j])){prev[j]=k;cost[j]=d;}
    }
  }
  throw new PlanConflict(id,'必经点之间没有找到可行通道');
}
