import { pointInPolygon, dist, distanceToPolyline } from '../geometry';
import type { RenderScene, SettlementEntity, Vec2 } from '../../schema';
import { growthField, metroConnectors, metroMeters, metroSeed, metroTier, planMetro } from '../metro';
import { createPrng } from '../prng';

const inhabited=(s:SettlementEntity)=>['capital','city','port','town'].includes(s.kind)&&s.status!=='ruined';

/** Population here is a procedural estimate for a newly created urban region.
 * Existing, imported or authored populations are never passed through this step. */
export function populateModernWorld(sites:SettlementEntity[],seed:string){
  for(const s of sites){
    if(!inhabited(s))continue;
    const rng=createPrng(metroSeed(seed,s.id)).fork('population');
    const millions=s.kind==='capital'?rng.range(7,22):s.kind==='town'?rng.range(.042,.175):rng.range(.7,3.85);
    s.population=Math.round(millions*1000)*1000;
  }
}

/** Join the exterior edges of occupied samples; compact straight runs before
 * converting to world units, so exports contain vector boundaries, not tiles. */
function contour(samples:Float32Array,n:number,m:number,cut:number,project:(v:Vec2)=>Vec2):Vec2[][]{
  const edges=new Map<number,number[]>(),stride=n+1;
  const edge=(a:number,b:number)=>{
    const next=edges.get(a);
    if(next)next.push(b);else edges.set(a,[b]);
  };
  for(let y=0;y<m;y++)for(let x=0;x<n;x++){
    const k=y*n+x,i=y*stride+x;
    if(samples[k]<cut)continue;
    if(!y||samples[k-n]<cut)edge(i,i+1);
    if(x===n-1||samples[k+1]<cut)edge(i+1,i+stride+1);
    if(y===m-1||samples[k+n]<cut)edge(i+stride+1,i+stride);
    if(!x||samples[k-1]<cut)edge(i+stride,i);
  }
  const result:Vec2[][]=[];
  while(edges.size){
    const start=edges.keys().next().value!;
    const ring:number[]=[];
    let v=start;
    do{
      const next=edges.get(v)!;
      ring.push(v);
      v=next.pop()!;
      if(!next.length)edges.delete(ring.at(-1)!);
    }while(v!==start);
    if(ring.length<8)continue;
    const point=(i:number):Vec2=>[(i%stride)*1600/n,Math.floor(i/stride)*1000/m];
    const line:Vec2[]=[];
    for(let i=0;i<ring.length;i++){
      const a=ring[i],b=ring[(i+1)%ring.length],c=ring[(i+ring.length-1)%ring.length];
      if(c+b===2*a)continue;
      const [x,y]=point(a),[u,v]=point(b),[j,k]=point(c);
      line.push(project([(2*x+u+j)*.25,(2*y+v+k)*.25]));
    }
    result.push(line);
  }
  return result;
}

export function urbanAreaAt(scene:RenderScene,p:Vec2){
  const match=scene.urbanAreas?.filter(a=>a.bands[0].some(ring=>pointInPolygon(p,ring)))
    .sort((a,b)=>dist(a.hubs[0],p)-dist(b.hubs[0],p))[0];
  if(!match||scene.lakes.some(l=>pointInPolygon(p,l.points))||
      !scene.landmasses.some(r=>pointInPolygon(p,r.points)))return;
  return match.id;
}

export function buildMetroAreas(sites:SettlementEntity[],seed:string,mpu:number,
  land:Readonly<RenderScene['landmasses']>=[],lakes:RenderScene['lakes']=[],rivers:RenderScene['rivers']=[]):NonNullable<RenderScene['urbanAreas']>{
  const areas:NonNullable<RenderScene['urbanAreas']>=[];
  if(!Number.isFinite(mpu)||mpu<=0)return areas;
  for(const s of sites){
    if(!inhabited(s))continue;
    const tier=metroTier(s.kind);
    const ratio=metroMeters[tier]/mpu;
    if(ratio*1600<3)continue;
    const project=([x,y]:Vec2):Vec2=>[s.position[0]+(x-800)*ratio,s.position[1]+(y-500)*ratio];
    const dry=(p:Vec2)=>{
      if(p[0]===800&&p[1]===500)return true; // The authored town is the atlas origin.
      const pt=project(p);
      return (!land.length||land.some(c=>pointInPolygon(pt,c.points)))&&
        !lakes.some(c=>pointInPolygon(pt,c.points))&&
        !rivers.some(r=>distanceToPolyline(pt,r.points)*mpu<160+metroMeters[tier]*6);
    };
    const plan=planMetro(metroSeed(seed,s.id),tier,1600,1000,undefined,dry);
    const field=growthField(plan,1600,1000);
    const n=tier==='megacity'?96:tier==='town'?16:48,m=n*5/8;
    const values=new Float32Array(n*m);
    for(let j=0;j<m;j++)for(let i=0;i<n;i++)values[j*n+i]=field([(i+.5)*1600/n,(j+.5)*1000/m]);
    const streets:Vec2[]=[];
    if(ratio*1600>=48){
      // Show the same ring and inter-hub avenues as on the city sheet.
      for(const {points} of metroConnectors(plan,1600,1000,tier)){
        const path=points.map(project);
        for(let i=1;i<path.length;i++)streets.push(path[i-1],path[i]);
      }
    }
    areas.push({id:s.id,streets,bands:[.15,.39,.68].map(cut=>contour(values,n,m,cut,project)),
      axes:plan.axes.map(p=>p.map(project)),hubs:plan.hubs.map(project)});
  }
  return areas;
}
