import { pointInPolygon,pointToSegmentDistance } from '../geometry';
import type { StreetLayoutScene,ElevationContourLevel, MeshData, ReliefGrid, RenderedBiomeCell, RenderedRiver, RenderScene, Vec2 } from '../../schema';
import { normalizedElevationToMeters, metersToNormalizedElevation } from '../elevationScale';
import { createSimplex2D } from '../noise';
import { createPrng } from '../prng';
import { toParent, type AtlasFrame } from './frame';
import type { AtlasWindow } from './terrain';

const limit=(u:number,max:number)=>Math.max(0,Math.min(max,u));
export function reliefAt(g:ReliefGrid,x:number,y:number){
  const u=limit(x*g.nx/g.width,g.nx),v=limit(y*g.ny/g.height,g.ny);
  const i=Math.min(g.nx-1,Math.floor(u)),j=Math.min(g.ny-1,Math.floor(v));
  const k=j*(g.nx+1)+i,t=u-i,s=v-j,a=g.heights;
  return (1-s)*(a[k]*(1-t)+a[k+1]*t)+s*(a[k+g.nx+1]*(1-t)+a[k+g.nx+2]*t);
}

/** Sample before clipping, so the far side of a valley outside a sheet still
 * influences its gradient. No second copy of the parent mesh is stored. */
export function captureSlopes(s:RenderScene,f:AtlasFrame):ReliefGrid{
  const nx=96,ny=60,{width,height}=f;
  const heights:number[]=[];
  const z=s.cells.map(c=>c.isLand?normalizedElevationToMeters(c.elevation,s.seaLevel):0);
  for(let y=0;y<=ny;y++)for(let x=0;x<=nx;x++){
    const [a,b]=toParent(f,[width*x/nx,height*y/ny]);
    const u=limit(a,s.width),v=limit(b,s.height);
    if(s.relief){
      heights.push(Math.round(reliefAt(s.relief,u,v)*100)/100);
      continue;
    }
    const i=s.mesh.findCell(u,v);
    if(i<0){heights.push(0);continue;}
    const near=new Set<number>([i,...s.mesh.cellNeighbors[i]]);
    for(const n of s.mesh.cellNeighbors[i])for(const k of s.mesh.cellNeighbors[n])near.add(k);
    let sum=0,weight=0;
    for(const id of near){
      const p=s.cells[id].center;
      const w=1/(1e-9+(u-p[0])**2+(v-p[1])**2);
      sum+=w*z[id];weight+=w;
    }
    heights.push(Math.round(100*sum/weight)/100);
  }
  return {nx,ny,width,height,heights};
}

/** Rasterize valley profiles along segments, not just at river vertices.
 * Trace downstream in physical units, using the existing drainage direction.
 * The uncut surface stays separate so moving a channel never accumulates cuts. */
function incise(g:ReliefGrid,raw:ReliefGrid,rivers:RenderedRiver[],mpu:number){
  const {nx,ny,width,height}=g;
  const dx=width/nx,dy=height/ny,pixel=Math.max(dx,dy);
  const cut=Array(g.heights.length).fill(Infinity);
  for(const r of rivers){
    let bed=Infinity;
    for(let i=1;i<r.points.length;i++){
      const [x,y]=r.points[i-1],vx=r.points[i][0]-x,vy=r.points[i][1]-y;
      const length=Math.hypot(vx,vy),steps=Math.max(1,Math.ceil(length/pixel*2));
      for(let k=0;k<=steps;k++){
        const a=x+vx*k/steps,b=y+vy*k/steps;
        const top=reliefAt(raw,a,b);
        const radius=Math.max(pixel*2.8,Math.min(pixel*8,Math.min(1200,Math.max(65,mpu*pixel*4))/mpu));
        const depth=Math.min(90,radius*mpu*(.012+.032*Math.min(1,top/1400)));
        bed=Math.max(.15,Math.min(bed-(k?length/steps*mpu*.0002:0),top-depth));
        for(let j=Math.max(0,Math.ceil((b-radius)/dy));j<=Math.min(ny,(b+radius)/dy);j++)
          for(let h=Math.max(0,Math.ceil((a-radius)/dx));h<=Math.min(nx,(a+radius)/dx);h++){
            const id=j*(nx+1)+h,d=Math.hypot(h*dx-a,j*dy-b)/radius;
            if(d>=1)continue;
            const t=d*d*(3-2*d);
            const bank=bed+(Math.max(g.heights[id],bed+depth)-bed)*t;
            cut[id]=Math.min(cut[id],bank);
          }
      }
    }
  }
  for(let i=0;i<cut.length;i++)if(Number.isFinite(cut[i])&&g.heights[i]>0)
    g.heights[i]=Math.min(g.heights[i],cut[i]);
}

/** March squares on the sampled surface. The edge key joins adjacent
 * segments into long contours and never bridges a lake or clipped void. */
function isolines(g:ReliefGrid,sea:number,land:Uint8Array){
  const {heights:z,nx,ny}=g,dx=g.width/nx,dy=g.height/ny,row=nx+1;
  let hi=0,lo=Infinity;
  z.forEach((v,i)=>{if(land[i]){hi=Math.max(hi,v);lo=Math.min(lo,v);}});
  const spacing=[.5,1,2,5,10,20,25,50,100,150,200,250,400].find(d=>d>=(hi-lo)/19)??500;
  const levels:ElevationContourLevel[]=[];
  for(let m=(Math.floor(lo/spacing)+1)*spacing;m<hi;m+=spacing){
    const edges=new Map<number,number[]>(),points=new Map<number,Vec2>();
    const connect=(a:number,b:number)=>{const e=edges.get(a)??[];e.push(b);edges.set(a,e);};
    for(let y=0;y<ny;y++)for(let x=0;x<nx;x++){
      const i=y*row+x,j=i+row;
      if(!land[i]||!land[j]||!land[i+1]||!land[j+1])continue;
      if(m>Math.max(z[i],z[i+1],z[j],z[j+1])||m<=Math.min(z[i],z[i+1],z[j],z[j+1]))continue;
      const ids:number[]=[];
      function cross(k:number,vertical:boolean){
        const a=z[k],b=z[k+(vertical?row:1)];
        if((a<m)===(b<m))return;
        const id=k*2+Number(vertical),t=(m-a)/(b-a);
        ids.push(id);
        points.set(id,[(k%row+(vertical?0:t))*dx,(Math.floor(k/row)+(vertical?t:0))*dy]);
      }
      cross(i,false);cross(i+1,true);cross(j,false);cross(i,true);
      if(ids.length===4 && ((z[i]+z[i+1]+z[j]+z[j+1])<4*m)!==(z[i]<m))ids.push(ids.shift()!);
      for(let k=0;k<ids.length;k+=2){connect(ids[k],ids[k+1]);connect(ids[k+1],ids[k]);}
    }
    const polylines:Vec2[][]=[];
    for(const start of [...Array.from(edges.keys()).filter(k=>edges.get(k)!.length===1),...edges.keys()]){
      if(!edges.has(start))continue;
      const path:Vec2[]=[];
      let curr:number|undefined=start;
      while(curr!==undefined){
        path.push(points.get(curr)!);
        const next:number|undefined=edges.get(curr)?.find(k=>edges.has(k));
        const close=edges.get(curr)?.includes(start);
        edges.delete(curr);curr=next;
        if(curr===undefined&&close&&path.length>2)path.push(path[0]);
      }
      if(path.length>4)polylines.push(path);
    }
    if(!polylines.length)continue;
    const isIndex=m%(5*spacing)===0,p=polylines.reduce((a,b)=>a.length>b.length?a:b);
    const i=Math.floor(p.length/2);
    const angle=Math.atan2(p[i+1][1]-p[i-1][1],p[i+1][0]-p[i-1][0]);
    levels.push({elevationMeters:m,normalizedElevation:metersToNormalizedElevation(m,sea),isIndex,polylines,
      labelAnchors:isIndex&&p.length>26?[{position:p[i],angle:Math.atan(Math.tan(angle)),text:m+'m'}]:[]});
  }
  return levels;
}

export function refineTerrain(t:AtlasWindow,mesh:MeshData,cells:RenderedBiomeCell[],rivers:RenderedRiver[],layout?:StreetLayoutScene){
  const base=t.substrate;
  if(t.airborne||!base||base.nx!==96||base.ny!==60||base.heights?.length!==97*61)return;
  const {width,height,zoom,parentMeters,rootOrigin,rootZoom}=t.frame;
  const nx=160,ny=100,dx=width/nx,dy=height/ny,mpu=parentMeters/zoom;
  const land=new Uint8Array((nx+1)*(ny+1));
  const noise=createSimplex2D(createPrng(t.sourceSeed).fork('terrain-detail')).noise2D;
  const grid:ReliefGrid={nx,ny,width,height,heights:[]};
  // Only newly surveyed coasts have a tidal strip. The vector shoreline
  // wins over a coarse nearest-cell mask. Preserve all authored height edits.
  const seas=layout?.waterFeatures.filter(f=>f.kind==='harbor'&&(f.tide||t.reconstructed))??[];
  const ponds=t.reconstructed?t.lakes:[];
  const shelf=(sea:StreetLayoutScene['waterFeatures'][number])=>sea.tide?.shelf??sea.polygon.flatMap((a,i,ring)=>{
    const b=ring[(i+1)%ring.length],x=(a[0]+b[0])/2,y=(a[1]+b[1])/2;
    return x>.01&&y>.01&&x<width-.01&&y<height-.01?[[a,b]]:[];
  });
  const terminals=layout?.blocks.filter(b=>b.terminal)??[];
  const limits=new Float64Array(land.length).fill(Infinity);
  for(const sea of seas)for(const [a,b] of shelf(sea)){
    // The shelf excludes closing edges of the viewport and polygon seams.
    const r=2100/mpu;
    const x0=Math.max(0,Math.ceil((Math.min(a[0],b[0])-r)/dx)),x1=Math.min(nx,(Math.max(a[0],b[0])+r)/dx);
    const y0=Math.max(0,Math.ceil((Math.min(a[1],b[1])-r)/dy)),y1=Math.min(ny,(Math.max(a[1],b[1])+r)/dy);
    for(let j=y0;j<=y1;j++)for(let i=x0;i<=x1;i++){
      const d=pointToSegmentDistance([i*dx,j*dy],a,b)*mpu,k=j*(nx+1)+i;
      if(d<2100)limits[k]=Math.min(limits[k],1.5+d*(.032+d*.000115));
    }
  }
  const step=mpu*dx;
  const offset=cells.map((c,i)=>normalizedElevationToMeters(c.elevation,t.seaLevel)-
    normalizedElevationToMeters(t.cells[i].elevation,t.seaLevel));
  for(let y=0;y<=ny;y++)for(let x=0;x<=nx;x++){
    const u=x*dx,v=y*dy,id=mesh.findCell(u,v);
    land[y*(nx+1)+x]=Number(cells[id]?.isLand&&!cells[id]?.isLake);
    if(seas.length&&offset[id])limits[y*(nx+1)+x]=Infinity;
    if(seas.length&&!offset[id]){
      const p:Vec2=[u,v],key=y*(nx+1)+x;
      const ocean=seas.some(f=>pointInPolygon(p,f.polygon));
      land[key]=Number(!ocean&&!cells[id]?.isLake);
      if(!ocean){
        let cap=limits[key];
        for(const b of terminals){
          if(pointInPolygon(p,b.polygon))cap=5;
          for(let i=0;i<b.polygon.length;i++){
            const distance=mpu*pointToSegmentDistance(p,b.polygon[i],b.polygon[(i+1)%b.polygon.length]);
            cap=Math.min(cap,5+distance*.15);
          }
        }
        limits[key]=cap;
      }
    }
    if(!offset[id]&&ponds.some(l=>pointInPolygon([u,v],l.points)))land[y*(nx+1)+x]=0;
    const z=reliefAt(base,u,v)+(offset[id]??0);
    const slope=Math.hypot(reliefAt(base,u+dx,v)-reliefAt(base,u-dx,v),
      reliefAt(base,u,v+dy)-reliefAt(base,u,v-dy))/(2*step);
    const amp=Math.min(165,step*(.057+Math.min(.46,1.7*slope+z/8500)));
    const a=(rootOrigin[0]*rootZoom+u)/dx,b=(rootOrigin[1]*rootZoom+v)/dy;
    const edge=Math.min(1,Math.min(x,nx-x,y,ny-y)/5);
    const hills=noise(a/18,b/18)*.65+noise(a/8,b/8)*.27+noise(a/4,b/4)*.08;
    grid.heights.push(limit(z+edge*amp*hills,4200));
  }
  incise(grid,base,rivers,mpu);
  if(seas.length)limits.forEach((cap,i)=>{grid.heights[i]=Math.min(grid.heights[i],cap);});
  grid.heights=grid.heights.map((h,i)=>land[i]?Math.max(.1,Math.round(h*100)/100):0);
  return {grid,contours:isolines(grid,t.seaLevel,land)};
}
