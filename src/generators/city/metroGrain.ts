import type { Vec2 } from '../../schema';
import type { Prng } from '../../engine/prng';
import { clipPolyByHalfPlane as clip } from './polylineOps';
import { signedArea } from './geometry';

type Edge={a:Vec2;b:Vec2};

/** Two districts have opposite edge directions. Use the same world-space
 * deflection on both sides, fading to zero at shared junctions. Only a
 * parcel crossing a bend is split, keeping every buildable piece convex. */
function boundary(a:Vec2,b:Vec2,m:number,w:number,h:number){
  const dx=b[0]-a[0],dy=b[1]-a[1],d=Math.hypot(dx,dy);
  if(d<1e-7)return (lot:Vec2[])=>[lot];
  const x=a[0],y=a[1],u=dx/d,v=dy/d;
  const fixed=(Math.abs(dx)<.001&&(x<.01||x>w-.01))||(Math.abs(dy)<.001&&(y<.01||y>h-.01));
  const count=fixed||d*m<740?1:Math.min(7,Math.ceil(d*m/1140)+1);
  const phase=(x+b[0])*.031+(y+b[1])*.046;
  const direction=Math.abs(dx)>Math.abs(dy)?Math.sign(dx):Math.sign(dy);
  const lean=direction*Math.sin(phase);
  const amplitude=count===1?0:Math.min(d*.078,305/m);
  const side=(i:number)=>{
    // Long seams can change curvature along their run. The odd term
    // reverses with traversal; both neighbours still use the same points.
    const t=i/count;
    const shift=lean+.57*Math.cos(phase)*Math.sin(t*2*Math.PI);
    const r=amplitude*shift*Math.sin(Math.PI*t)**2;
    return [x+t*dx-v*r,y+t*dy+u*r] as Vec2;
  };
  const legs=Array.from({length:count},(_,i)=>{
    const p=side(i),q=side(i+1);
    return {p,q,nx:p[1]-q[1],ny:q[0]-p[0]};
  });
  return (lot:Vec2[])=>{
    if(!amplitude)return [clip(lot,x,y,-v,u)];
    let lo=Infinity,hi=-Infinity,first=1,last=0;
    for(const [px,py] of lot){
      const off=(py-y)*u-(px-x)*v,t=((px-x)*u+(py-y)*v)/d;
      lo=Math.min(lo,off);hi=Math.max(hi,off);first=Math.min(first,t);last=Math.max(last,t);
    }
    if(lo>=1.16*amplitude)return [lot];
    if(hi<=-1.16*amplitude)return [];
    const pieces:Vec2[][]=[];
    if(first<0)pieces.push(clip(clip(lot,x,y,-u,-v),x,y,-v,u));
    if(last>1)pieces.push(clip(clip(lot,b[0],b[1],u,v),x,y,-v,u));
    for(let i=Math.max(0,Math.floor(first*count));i<Math.min(count,Math.ceil(last*count));i++){
      const {p,q,nx,ny}=legs[i];
      const part=clip(clip(lot,...p,u,v),...q,-u,-v);
      if(part.length>=3)pieces.push(clip(part,...p,nx,ny));
    }
    return pieces;
  };
}

/** Lay out junctions, then draw parcels between them. The two families of
 * streets may turn independently. Bounded transverse slopes keep cells convex;
 * one shared edge is used for both neighbours. Buildings are never warped. */
export function neighbourhoodLots(zone:Vec2[],origin:Vec2,angle:number,sx:number,sy:number,
  guides:Edge[],rng:Prng,m:number,w:number,h:number){
  const c=Math.cos(angle),s=Math.sin(angle);
  const world=(x:number,y:number):Vec2=>[origin[0]+c*x-s*y,origin[1]+s*x+c*y];
  const radius=Math.max(...zone.map(([x,y])=>Math.hypot(x-origin[0],y-origin[1])));
  const extent=radius*1.54;
  const nearby=guides.filter(({a,b})=>Math.max(a[0],b[0])>origin[0]-extent&&Math.min(a[0],b[0])<origin[0]+extent&&
    Math.max(a[1],b[1])>origin[1]-extent&&Math.min(a[1],b[1])<origin[1]+extent);
  const character=rng.range(.35,1);
  // Sample the direction of nearby transport or water corridors modulo 90°.
  // Blend into the local alignment where several directions compete.
  function axis(pitch:number,vertical:boolean){
    const phase=rng.range(-3,3),bend=rng.range(-.27,.27);
    function grade(t:number){
      const [x,y]=vertical?world(0,t):world(t,0);
      let weight=.17,total=0;
      for(const {a,b} of nearby){
        const u=b[0]-a[0],v=b[1]-a[1],len=Math.hypot(u,v);
        if(len<.04)continue;
        const k=Math.max(0,Math.min(1,((x-a[0])*u+(y-a[1])*v)/(len*len)));
        const d=Math.hypot(x-a[0]-u*k,y-a[1]-v*k)/radius;
        if(d>.85)continue;
        const w=Math.min(.46,len/radius)*(.85-d)**2;
        total+=Math.sin(4*(Math.atan2(v,u)-angle))*w;
        weight+=w;
      }
      const drift=character*(.215*Math.sin(phase+t*3.6/radius)+bend*Math.tanh(t*2/radius));
      return Math.max(-.41,Math.min(.41,drift+(vertical?-1:1)*.37*total/weight));
    }
    const cuts:{t:number;offset:number}[]=[];
    let x=-extent-rng.next()*pitch,offset=0;
    while(true){
      cuts.push({t:x,offset});
      if(x>extent)break;
      const span=pitch*rng.range(.74,1.31);
      offset+=span*grade(x+span*.5);
      x+=span;
    }
    const i=cuts.findIndex(q=>q.t>=0),a=cuts[i-1],b=cuts[i];
    const zero=a.offset-a.t*(b.offset-a.offset)/(b.t-a.t);
    for(const q of cuts)q.offset-=zero;
    return cuts;
  }
  const us=axis(sx,false),vs=axis(sy,true);
  const rows=vs.map(v=>us.map(u=>world(u.t+v.offset,v.t+u.offset)));
  const result:{lot:Vec2[];bearing:number}[]=[];
  const sides=zone.map((p,i)=>boundary(p,zone[(i+1)%zone.length],m,w,h));
  for(let j=1;j<rows.length;j++)for(let i=1;i<us.length;i++){
    const a=rows[j-1][i-1],b=rows[j-1][i];
    let lots=[[a,b,rows[j][i],rows[j][i-1]]];
    for(const cut of sides){
      lots=lots.flatMap(cut).filter(p=>p.length>=3);
      if(!lots.length)break;
    }
    const bearing=Math.atan2(b[1]-a[1],b[0]-a[0]);
    for(const lot of lots)if(signedArea(lot)>4)result.push({lot,bearing});
  }
  return result;
}
