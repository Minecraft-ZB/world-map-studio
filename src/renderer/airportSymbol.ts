import type { Vec2 } from '../schema';
import { stripCentres } from '../schema/airfield';

interface Shape { points:Vec2[]; fill:string; outline?:string }

/** Reuse the published site corners, including the terminal side of the site. */
export function airportSymbol(p:Vec2,site?:Vec2[],unit=1,count=1):Shape[]{
  const [a,b,,d]=site??[];
  if(!d||Math.hypot(a[0]-b[0],a[1]-b[1])<46*unit){
    const points:Vec2[]=[[0,-9],[2,-6],[2,-2],[8,2],[8,4],[1.5,2],[1,6],[3,8],[-3,8],
      [-1,6],[-1.5,2],[-8,4],[-8,2],[-2,-2],[-2,-6]];
    return [{points:points.map(([u,v])=>[p[0]+u*unit,p[1]+v*unit]),fill:'#245a85',outline:'#ffffff'}];
  }
  const xy=(u:number,v:number):Vec2=>[a[0]+(b[0]-a[0])*u+(d[0]-a[0])*v,
    a[1]+(b[1]-a[1])*u+(d[1]-a[1])*v];
  const pad=(l:number,t:number,r:number,y:number,fill:string):Shape=>({
    points:[xy(l,t),xy(r,t),xy(r,y),xy(l,y)],fill,
  });
  if(count>1)return [
    {...pad(0,0,1,1,'#d5e1d4'),outline:'#527675'},
    ...stripCentres(count).flatMap(y=>{
      const t=y-Math.sign(y)*.07;
      return [pad(.05,.48+y,.95,.52+y,'#475e72'),pad(.065,.49+t,.935,.51+t,'#8ea2aa')];
    }),
    pad(.08,.406,.92,.594,'#b5c6ce'),pad(.2,.477,.8,.523,'#4f738a'),
    pad(.425,.478,.575,.56,'#4f738a'),
  ];
  return [
    {...pad(0,0,1,1,'#d5e1d4'),outline:'#527675'},
    pad(.05,.177,.95,.243,'#475e72'),
    pad(.06,.374,.94,.396,'#8ea2aa'),
    ...[.06,.33,.67,.94].map(x=>pad(x-.005,.235,x+.005,.58,'#8ea2aa')),
    pad(.095,.506,.905,.727,'#b5c6ce'),
    pad(.29,.71,.71,.78,'#4f738a'),pad(.42,.72,.58,.84,'#4f738a'),
  ];
}
