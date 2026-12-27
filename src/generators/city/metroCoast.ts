import { reliefAt } from '../../engine/atlas/relief';
import type { ReliefGrid,StreetWaterFeature,StreetLayoutScene,Vec2 } from '../../schema';
import { dist } from '../../engine/geometry';
import { buildPolyCache,pointInPolyCache,polyPolyCloserThan,polySegCloserThan } from './geometry';
import { roundPt } from './shared';
import { planFairway,freightSite,type Reach,type Estuary } from './metroHarbour';
import { depositFlats,type Section } from './metroTides';

const mix=(p:Vec2,q:Vec2,t:number):Vec2=>[p[0]+(q[0]-p[0])*t,p[1]+(q[1]-p[1])*t];
const clamp=(x:number)=>Math.max(0,Math.min(1,x));

/** Identify continuous shores. Reject the map frame, edge bridges to holes,
 * and zero-width seams. Adjacent faces share one cross-section at corners. */
function shoreline(shore:Vec2[],w:number,h:number,m:number,wet:(p:Vec2)=>boolean){
  const border=([x,y]:Vec2)=>x<=.001||y<=.001||x>=w-.001||y>=h-.001;
  const reaches:Reach[]=[];
  for(let i=0;i<shore.length;i++){
    const a=shore[i],b=shore[(i+1)%shore.length],p=mix(a,b,.5),d=dist(a,b);
    if(d*m<1||border(p))continue;
    const x=(a[1]-b[1])/d,y=(b[0]-a[0])/d;
    const ocean=wet([p[0]+5*x/m,p[1]+5*y/m]);
    if(ocean===wet([p[0]-5*x/m,p[1]-5*y/m]))continue;
    reaches.push({a,b,normal: ocean?[-x,-y]:[x,y],length:d*m});
  }
  const runs:Reach[][]=[];
  for(const edge of reaches){
    const run=runs.at(-1),prev=run?.at(-1);
    if(run&&prev&&dist(prev.b,edge.a)<.001)run.push(edge);
    else runs.push([edge]);
  }
  if(runs.length>1&&dist(runs.at(-1)!.at(-1)!.b,runs[0][0].a)<.001)runs[0]=runs.pop()!.concat(runs[0]);
  return runs;
}
function joint(normal:Vec2,next?:Vec2):Vec2{
  if(!next)return normal;
  const k=Math.max(1.12,1+normal[0]*next[0]+normal[1]*next[1]);
  return [(normal[0]+next[0])/k,(normal[1]+next[1])/k];
}

export function marineFront(base:StreetLayoutScene,sea:StreetWaterFeature,w:number,h:number,m:number,
  demand:(p:Vec2)=>number,safe:(a:Vec2,b:Vec2)=>boolean,phase:number,ground?:ReliefGrid){
  const cache=buildPolyCache(sea.polygon);
  const wet=(p:Vec2)=>p[0]>0&&p[1]>0&&p[0]<w&&p[1]<h&&pointInPolyCache(...p,cache);
  const banks:NonNullable<typeof sea.banks>=[],streets:Vec2[][]=[];
  const reserve:{a:Vec2;b:Vec2;gap:number}[]=[];
  const runs=shoreline(sea.polygon,w,h,m,wet);
  const mouths:Estuary[]=[];
  for(const f of base.waterFeatures){
    if(!f.centerline||(f.drainsTo!==sea.id&&f.kind!=='river'))continue;
    for(const i of f.drainsTo?[f.centerline.length-1]:[0,f.centerline.length-1]){
      mouths.push({p:f.centerline[i],width:Math.min(600,(f.riverWidths?.[i]??65/m)*m)});
    }
  }
  // Measure the rise inland. A coarse parent may place its entire coastal
  // cell above datum, so absolute height at the waterline is unreliable.
  const rise=(p:Vec2,q:Vec2)=>ground?Math.max(0,reliefAt(ground,...q)-reliefAt(ground,...p)):0;
  const site=freightSite(base,sea,runs.flat(),mouths,demand,safe,rise);
  const yard=site?.block.polygon;
  const tide:NonNullable<StreetWaterFeature['tide']>={shelf:[],flats:[]};
  for(const run of runs){
    const sections:Section[]=[];
    const loop=dist(run[0].a,run.at(-1)!.b)<.001;
    let chain=0;
    for(const [i,r] of run.entries()){
      const before=joint(r.normal,(run[i-1]??(loop?run.at(-1):undefined))?.normal);
      const after=joint(r.normal,(run[i+1]??(loop?run[0]:undefined))?.normal);
      const n=Math.ceil(r.length/Math.max(110,Math.min(210,m*3.4)));
      for(let j=i?1:0;j<=n;j++){
        const t=j/n,p=mix(r.a,r.b,t),s=chain+t*r.length;
        const normal=mix(before,after,t);
        const offset=(d:number):Vec2=>roundPt([p[0]+normal[0]*d/m,p[1]+normal[1]*d/m]);
        const density=clamp(demand(p));
        const noise=.48*Math.sin(phase+s/721)+.28*Math.sin(phase*2+s/183)+.24*Math.sin(s/1955);
        let estuary=0,open=false;
        for(const mouth of mouths){
          const d=dist(mouth.p,p)*m;
          if(d<mouth.width*.95+100)open=true;
          estuary=Math.max(estuary,clamp(1-d/(mouth.width*5+1250)));
        }
        const cargo=(!!yard&&polySegCloserThan(yard,...p,...p,140/m))||!!sea.piers?.some(v=>polySegCloserThan(v,...p,...p,240/m));
        const dredge=site?clamp((dist(site.position,p)*m-dist(site.block.polygon[0],site.position)*m-160)/650):1;
        const steep=clamp((rise(p,offset(1250))-46)/132);
        const natural=clamp((.61-density)*1.85+estuary*.97+noise*.28)*(1-steep);
        const apron=(35+natural*natural*215)*(1+noise*.37);
        const ridge=(1-t)*(before[0]*r.normal[1]-before[1]*r.normal[0])-
          t*(after[0]*r.normal[1]-after[1]*r.normal[0]);
        const depth=15+dredge*(1-steep*.81)*Math.max(48,130+natural*435+estuary*470+noise*155+ridge*245);
        sections.push({s,edge:roundPt(p),offset,depth,natural,density,open,cargo,apron,estuary});
      }
      chain+=r.length;
    }
    depositFlats(tide,sections,wet,m,phase,base.waterFeatures,site?.block.terminal);
    let last:Vec2[]|undefined;
    for(let j=1;j<sections.length;j++){
      const a=sections[j-1],b=sections[j];
      const urban=(a.density+b.density)>.52,marsh=(a.natural+b.natural)>.99;
      const p=a.offset(a.apron),q=b.offset(b.apron);
      if(a.cargo||b.cargo){last=undefined;continue;}
      reserve.push({a:a.edge,b:b.edge,gap:(Math.max(a.apron,b.apron)+17)/m});
      const polygon=[a.edge,b.edge,q,p];
      if(!safe(p,q)||(yard&&polyPolyCloserThan(yard,polygon,10/m))){
        last=undefined;continue;
      }
      const walk=[mix(a.edge,p,.64),mix(mix(a.edge,b.edge,.5),mix(p,q,.5),.64),mix(b.edge,q,.64)];
      banks.push({kind:marsh?'wetland':urban?'quay':'meadow',polygon,walk});
      if(!urban){last=undefined;continue;}
      if(!last){last=[p];streets.push(last);}
      last.push(q);
    }
  }
  if(site?.block.terminal)planFairway(site.block.terminal,sea,tide,m);
  sea.banks=banks;
  sea.tide=tide;
  return {reserve,streets,site};
}
