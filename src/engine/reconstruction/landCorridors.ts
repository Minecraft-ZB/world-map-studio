import type { MeshData } from '../../schema';
import type { ReconstructionPlan, TerrainRaster } from './types';

/** Eroding the artwork to remove ink can break a narrow isthmus. Only accept
 * a requested land link if the original mask has a continuous interior path
 * between its endpoints. Never draw a straight causeway across missing pixels. */
export function restoreLandCorridors(mesh: MeshData, raster: TerrainRaster,
  plan: ReconstructionPlan, land: Uint8Array, protectedWater: Set<number>) {
  const { width:w, height:h, land:mask, groups }=raster;
  if (!groups) return;
  const pixels = new Map(plan.sites.map(s => [s.name,
    Math.min(h-1,Math.floor(s.ny*h))*w + Math.min(w-1,Math.floor(s.nx*w))]));
  const requests = new Map<number,Set<number>>();
  for (const {fromName,toName,kind,crossing} of plan.preferredPairs) {
    if (crossing || kind==='air_lane' || kind==='sea_lane') continue;
    const a=pixels.get(fromName), b=pixels.get(toName);
    if (a===undefined || b===undefined || !groups[a] || !groups[b] || groups[a]===groups[b]) continue;
    if (!requests.has(a)) requests.set(a,new Set());
    requests.get(a)!.add(b);
  }
  if (!requests.size) return;
  const radius=Math.max(1,Math.round(w/720));
  const interior=new Uint8Array(mask.length);
  for(let y=radius;y<h-radius;y++) for(let x=radius;x<w-radius;x++){
    const i=y*w+x;
    if (!mask[i]) continue;
    let solid=true;
    for(let v=-radius;v<=radius && solid;v++) for(let u=-radius;u<=radius;u++){
      if(!mask[i+v*w+u]) {solid=false;break;}
    }
    if(solid) interior[i]=1;
  }
  const prev=new Int32Array(mask.length), queue=new Int32Array(mask.length);
  for(const [a,targets] of requests) {
    if(!interior[a]) continue;
    prev.fill(-1);
    let tail=1;
    queue[0]=prev[a]=a;
    for(let i=0;i<tail && targets.size;i++){
      const p=queue[i];
      if(targets.delete(p)){
        const cells=new Set<number>();
        for(let k=p;k!==a;k=prev[k]) {
          const id=mesh.findCell((k%w+0.5)*mesh.width/w,(Math.floor(k/w)+0.5)*mesh.height/h);
          if(protectedWater.has(id)) {cells.clear();break;}
          cells.add(id);
        }
        for(const id of cells) land[id]=1;
      }
      for(const q of [p-w,p+w,p-1,p+1]) if(interior[q] && prev[q]===-1) {
        prev[q]=p;
        queue[tail++]=q;
      }
    }
  }
}
