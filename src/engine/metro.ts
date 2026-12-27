import type { CityBlueprintSpec, CityScaleTier, MetroForm, MetroPlan, Vec2 } from '../schema';
import { createPrng } from './prng';
import { dist } from './geometry';

export const metroSeed=(seed:string,id:string)=>seed+'::metro::'+id;
export function metroTier(kind:string):CityScaleTier {
  return kind==='capital'?'megacity':kind==='town'?'town':'grand_city';
}
export const metroMeters = {town:7.5, grand_city:30, megacity:75};

export function metroScale(kind:string,scale:string,bp?:CityBlueprintSpec,era?:string){
  if(scale!=='settlement' || bp?.urbanPattern || bp?.morphologySubtype || bp?.morphology==='modern_metropolis')return;
  const model=bp?.cityModel??(era==='modern' && !bp?.presetId && (!bp?.tiers || bp.stackMode==='single'||bp.tiers.length<2)
    && ['town','city','capital','port'].includes(kind)?'modern':'historic');
  if(model==='modern')return metroMeters[bp?.cityScale??metroTier(kind)];
}

const round=([x,y]:Vec2):Vec2=>[Math.round(x*100)/100,Math.round(y*100)/100];

/** The same survey seed and frame drive the regional footprint and the street plan.
 * Hubs on floodwater or sea migrate to the nearest available development site. */
export function planMetro(seed:string,tier:CityScaleTier,w:number,h:number,
  choice?:MetroForm,dry:(p:Vec2)=>boolean=()=>true,prior?:Vec2[]):MetroPlan {
  const rng=createPrng(seed).fork('metro-centres');
  const form=choice??rng.pick<MetroForm>(['orbital','linear','avenues','corridor','corridor']);
  const angle=(form==='orbital'?rng.range(-.09,.09):rng.range(.12,.46))*(rng.chance(.5)?1:-1);
  const hubs:Vec2[]=[], axes:Vec2[][]=[];
  const site=(x:number,y:number)=>{
    const target:Vec2=[w*(.5+x*Math.cos(angle))-h*y*Math.sin(angle),h*(.5+y*Math.cos(angle))+w*x*Math.sin(angle)*.6];
    const inherited=prior?.[hubs.length];
    const trials=inherited?[round(inherited),target]:[target];
    for(let r=1;r<23;r++)for(let k=0;k<18;k++){
      const t=k*Math.PI/9+r*.31;
      trials.push([target[0]+Math.cos(t)*r*w*.022,target[1]+Math.sin(t)*r*h*.032]);
    }
    const inside=(p:Vec2)=>p[0]>.07*w&&p[0]<.93*w&&p[1]>.09*h&&p[1]<.91*h&&
      hubs.every(q=>dist(p,q)>Math.min(w,h)*.135)&&dry(p);
    // A narrow peninsula may have no nearby land in the requested direction.
    if(!trials.some(inside)){
      for(let i=1;i<=18;i++)for(let j=1;j<=12;j++)trials.push([i*w/19,j*h/13]);
    }
    const p=round(trials.find(inside)??trials.find(p=>dry(p)&&p[0]>0&&p[0]<w&&p[1]>0&&p[1]<h)??target);
    hubs.push(p);
    return p;
  };
  const centre=site(0,0);
  const arms=tier==='town'?2:tier==='grand_city'?4:6;
  const terminals:Vec2[]=[];
  for(let i=0;i<arms;i++){
    const t=i*Math.PI*2/arms+rng.range(-.41,.41);
    terminals.push(site(rng.range(.208,.415)*Math.cos(t),
      rng.range(.215,.414)*Math.sin(t)*(form==='linear'?.54:1)));
  }
  for(let i=0;i<arms/2;i++){
    const junction=i===0?centre:axes[0][i===1?1:3];
    const path:Vec2[]=[];
    for(const end of [terminals[i],terminals[i+arms/2]]){
      const turn=form==='avenues'?0:rng.range(-.115,.115);
      const t=i?.52:.7;
      const mid=round([end[0]*(1-t)+junction[0]*t+(junction[1]-end[1])*turn*2,
        end[1]*(1-t)+junction[1]*t+(end[0]-junction[0])*turn*2]);
      if(!path.length)path.push(end,mid,junction);
      else path.push(mid,end);
    }
    axes.push(path);
  }
  if(tier==='town'){
    const [a,b]=centre;
    axes.push([round([a+w*.04,b-h*.17]),centre,round([a-w*.04,b+h*.21])]);
  }
  return {angle,hubs,axes,form};
}

/** Continuous accessibility plus several scales of breaks in the built fabric.
 * Evaluate in chart space, never in display pixels. */
export function growthField(plan:MetroPlan,w:number,h:number){
  const {form,hubs,axes}=plan;
  const legs=axes.flatMap(line=>line.slice(1).map(([x,y],i)=>{
    const [a,b]=line[i],u=x-a,v=y-b;
    return {a,b,u,v,d:1/Math.max(1,u*u+v*v)};
  }));
  const unit=Math.min(w/1.6,h);
  return ([x,y]:Vec2)=>{
    let access=0,core=0;
    for(const {a,b,u,v,d} of legs){
      const t=Math.max(0,Math.min(1,((x-a)*u+(y-b)*v)*d));
      access=Math.max(access,1-Math.hypot(x-a-u*t,y-b-v*t)/(.148*unit));
    }
    for(let i=0;i<hubs.length;i++){
      const dx=(x-hubs[i][0])/unit,dy=(y-hubs[i][1])/unit;
      const radius=i===0?(form==='orbital'?.52:form==='linear'?.32:.435):.17+.048*Math.sin(4*i+plan.angle*10);
      core=Math.max(core,(1-Math.hypot(dx,dy)/radius)*(i===0?1:.8));
    }
    const a=x/unit,b=y/unit;
    const noise=.041*Math.sin(21*a-12*b)+.06*Math.cos(16*b+5*a)
      +.05*Math.sin(40*a+19*b)*Math.cos(36*b-a)+.043*Math.cos(89*a-57*b);
    return Math.max(core+.16*access,.49*access+.24*core)+noise;
  };
}

function ring(plan:MetroPlan,w:number,h:number,r:number):Vec2[]{
  const {form,hubs,angle}=plan;
  const [x,y]=hubs[0],c=Math.cos(angle),s=Math.sin(angle);
  const n=form==='orbital'?.39:.91;
  const wave=(t:number)=>Math.sign(t)*Math.abs(t)**n;
  return Array.from({length:97},(_,i)=>{
    const a=(i%96)*Math.PI/48;
    const k=r*(1+.085*Math.cos(3*a+r*17)+.056*Math.sin(5*a+angle)+.018*Math.cos(12*a));
    const dx=w*k*wave(Math.cos(a)),dy=h*k*wave(Math.sin(a))*(form==='linear'?.68:1);
    return round([x+c*dx-s*dy+w*r*.12*Math.cos(r*21),y+s*dx*.6+c*dy+h*r*.155*Math.sin(27*r)]);
  });
}

/** The city and its small-scale footprint share these actual alignments. */
export function metroConnectors(plan:MetroPlan,w:number,h:number,tier?:CityScaleTier) {
  const {axes,hubs,form}=plan;
  const mix=(a:Vec2,b:Vec2,t:number)=>round([a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t]);
  const paths:{id:string;points:Vec2[];belt:boolean}[]=[];
  const avenue=(id:string,points:Vec2[],belt=false)=>paths.push({id,points,belt});
  if(tier!=='town'){
    const radii=form==='orbital'?[.112,.221,.349]:form==='linear'?[.193]:form==='avenues'?[.142]:[.249];
    radii.forEach((r,i)=>avenue('bypass-'+i,ring(plan,w,h,r),true));
    // Circumferential services join outer stations directly. At intermediate
    // hubs a transfer should not require a trip back through the centre.
    for(let i=1;i<hubs.length;i++){
      const a=hubs[i],b=hubs[i%(hubs.length-1)+1];
      const j=axes[(i+1)%axes.length][1];
      const bend=mix(mix(a,b,.53),j,form==='avenues'?0:.21);
      avenue('link-'+i,[a,mix(mix(a,b,.24),bend,.17),bend,mix(b,bend,.32),b]);
      if(i%2===0)avenue('crosstown-'+i,[bend,axes[(i/2)%axes.length][3]]);
    }
  }
  return paths;
}
