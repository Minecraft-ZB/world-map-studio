import type { BBox, BoundaryAnchor, MapDocumentV1, Vec2 } from '../../schema';
import { scaleUnitToMeters, signedPolygonArea } from '../geometry';

/** An atlas window uses one uniform scale. Coordinates are measured in the
 * immediate parent's units. Root coordinates survive arbitrarily many crops. */
export interface AtlasFrame {
  origin: Vec2;
  zoom: number;
  width: number;
  height: number;
  parentMeters: number;
  rootOrigin: Vec2;
  rootZoom: number;
  layer: string;
}
export const meters = (doc:MapDocumentV1) =>
  scaleUnitToMeters(doc.coordinateSystem.scale.units)*doc.coordinateSystem.scale.unitsPerLogicalUnit;

export const toParent=(f:AtlasFrame,[x,y]:Vec2):Vec2=>[x/f.zoom+f.origin[0],y/f.zoom+f.origin[1]];
export const toWorld=(f:AtlasFrame,[x,y]:Vec2):Vec2=>[x/f.rootZoom+f.rootOrigin[0],y/f.rootZoom+f.rootOrigin[1]];
export const local=(f:AtlasFrame)=>([x,y]:Vec2):Vec2=>[(x-f.origin[0])*f.zoom,(y-f.origin[1])*f.zoom];
export function makeFrame(doc:MapDocumentV1,centre:Vec2,width:number,height:number,
  mpu:number,base?:AtlasFrame,keepInside=true):AtlasFrame {
  const parentMeters=meters(doc),{width:w,height:h}=doc.coordinateSystem;
  const zoom=Math.max(keepInside?Math.max(width/w,height/h):0,parentMeters/mpu);
  const start=(v:number,d:number,lim:number)=>keepInside?
    Math.max(0,Math.min(lim-d/zoom,v-.5*d/zoom)):v-.5*d/zoom;
  const origin:Vec2=[start(centre[0],width,w),start(centre[1],height,h)];
  return {origin,zoom,width,height,parentMeters,layer:doc.view.activeZLayerId??'surface',
    rootOrigin:base?toWorld(base,origin):origin,rootZoom:(base?.rootZoom??1)*zoom};
}

export const inside=(f:AtlasFrame,[x,y]:Vec2)=>x>=0&&y>=0&&x<=f.width&&y<=f.height;
export const bounds=(poly:Vec2[]):BBox=>poly.reduce<BBox>(([a,b,c,d],[x,y])=>
  [Math.min(a,x),Math.min(b,y),Math.max(c,x),Math.max(d,y)],[Infinity,Infinity,-Infinity,-Infinity]);
export function overlaps(f:AtlasFrame,p:Vec2[]){
  const [x,y,u,v]=bounds(p);
  return x<=f.width&&y<=f.height&&u>=0&&v>=0;
}
const near=(a:Vec2,b:Vec2)=>Math.abs(a[0]-b[0])+Math.abs(a[1]-b[1])<1e-7;
const mix=([x,y]:Vec2,[a,b]:Vec2,t:number):Vec2=>[x+(a-x)*t,y+(b-y)*t];

/** Clip a polyline as disjoint runs, retaining the interpolated width at a cut.
 * Never join two exits by drawing a new road along the map boundary. */
export function runs(f:AtlasFrame,points:Vec2[],widths?:number[]){
  const result:{points:Vec2[];widths:number[];start:number;end:number}[]=[];
  const snap=([x,y]:Vec2):Vec2=>[Math.max(0,Math.min(f.width,x)),Math.max(0,Math.min(f.height,y))];
  for(let i=1;i<points.length;i++){
    const a=points[i-1],b=points[i];
    if(near(a,b))continue;
    let lo=0,hi=1;
    for(const k of [0,1]){
      const max=k?f.height:f.width,d=b[k]-a[k];
      if(!d){if(a[k]<0||a[k]>max)hi=-1;continue;}
      const t=-a[k]/d,s=(max-a[k])/d;
      lo=Math.max(lo,Math.min(t,s));hi=Math.min(hi,Math.max(t,s));
    }
    if(hi-lo<=1e-12)continue;
    const p=snap(mix(a,b,lo)),q=snap(mix(a,b,hi));
    if(near(p,q))continue;
    const r=widths?.[i-1]??1,s=widths?.[i]??r;
    let run=result.at(-1);
    if(!run||!near(run.points.at(-1)!,p)){
      run={points:[p],widths:[r+(s-r)*lo],start:i-1+lo,end:i-1+hi};result.push(run);
    }
    run.end=i-1+hi;
    run.points.push(q);run.widths.push(r+(s-r)*hi);
  }
  return result;
}
export const lines=(f:AtlasFrame,points:Vec2[])=>runs(f,points.map(local(f))).map(r=>r.points);

export function ring(f:AtlasFrame,polygon:Vec2[]):Vec2[]{
  let p=polygon.map(local(f));
  for(const [k,sign,v] of [[0,1,0],[1,1,0],[0,-1,f.width],[1,-1,f.height]]){
    if(!p.length)return [];
    const out:Vec2[]=[];
    let a=p[p.length-1];
    for(const b of p){
      if(((a[k]-v)*sign>=0)!==((b[k]-v)*sign>=0)){
        const hit=mix(a,b,(v-a[k])/(b[k]-a[k]));
        hit[k]=v;
        out.push(hit);
      }
      if((b[k]-v)*sign>=0)out.push(b);
      a=b;
    }
    p=out;
  }
  p=p.filter((a,i)=>!near(a,p[(i+1)%p.length]));
  return p.length>=3&&Math.abs(signedPolygonArea(p))>1e-7?p:[];
}

export function boundary(f:AtlasFrame,points:Vec2[],kind:BoundaryAnchor['kind'],id:string,
  names:[string,string],targetIds?:[string|undefined,string|undefined]){
  const anchors:BoundaryAnchor[]=[];
  for(const end of [0,1]){
    const [x,y]=points[end?points.length-1:0],p=points[end?points.length-2:1];
    const edge=x<1e-6?'west':x>f.width-1e-6?'east':y<1e-6?'north':y>f.height-1e-6?'south':null;
    if(!edge)continue;
    const offset=edge==='west'||edge==='east'?y/f.height:x/f.width;
    const direction={north:'↑ 北',east:'→ 东',west:'← 西',south:'↓ 南'}[edge];
    const label=direction+({railway:'线铁道',road:'向道路',air_lane:'向航线',sea_lane:'向航线',river:'侧河道',coastline:'侧海岸'}[kind])+
      (names[end]?' · '+names[end]:'');
    anchors.push({id:'edge-'+id+'-'+end,kind,edge,edgeOffset:offset,position:[x,y],label:label.slice(0,200),
      angleRad:Math.atan2(y-p[1],x-p[0]),targetName:names[end].slice(0,200),parentRouteId:id,parentEntityId:targetIds?.[end]});
  }
  return anchors;
}
