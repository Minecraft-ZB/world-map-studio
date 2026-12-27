import type { Vec2 } from '../../schema';
import type { spatialDecks } from '../../engine/world/structure';
import { polygonCentroid } from '../../engine/geometry';
import { canvasBrush } from './engraving';
import { drawDeckBody,stonework } from './skyStructure';

export type Decks=ReturnType<typeof spatialDecks>;
export type Camera={x:number;y:number;zoom:number};
export const defaultCamera:Camera={x:0,y:0,zoom:1};
export type PickArea={id:string;rim:Vec2[]};

export function drawSection(ctx:CanvasRenderingContext2D,w:number,h:number,decks:Decks,focus:string,
  spread:number,yaw:number,camera:Camera,survey:Decks=decks):PickArea[]{
  const regions:PickArea[]=[];
  if(!decks.length)return regions;
  const draw=canvasBrush(ctx);
  const all=survey.flatMap(d=>d.bodies.flatMap(b=>b.rim));
  const origin=decks[0].layout.coreCenter??polygonCentroid(decks[0].bodies[0].rim);
  const rotate=([x,y]:Vec2):Vec2=>[(x-origin[0])*Math.cos(yaw)-(y-origin[1])*Math.sin(yaw),
    (x-origin[0])*Math.sin(yaw)+(y-origin[1])*Math.cos(yaw)];
  const ext=all.map(rotate);
  const rx=Math.max(...ext.map(p=>Math.abs(p[0]))),ry=Math.max(...ext.map(p=>Math.abs(p[1])));
  const compact=w<610;
  const n=decks.length;
  const maxGap=n<=1?0:h*(compact?.515:.548)/(n-1);
  const scale=Math.min(w*(compact?.455:.423)/rx,h*.65/ry)*camera.zoom;
  const pitch=Math.min(.63,(n>1?.144:.34)*h*camera.zoom/(ry*scale))+(1-spread)*.135;
  const step=maxGap*spread*camera.zoom;
  const cx=w/2+camera.x;
  const baseY=h*.457+step*(n-1)*.5+camera.y;
  const labels:(()=>void)[]=[];
  const project=(idx:number,p:Vec2,z=0,offset=0):Vec2=>{
    const [u,v]=rotate(p);
    const height=(decks[idx].heightM-decks[0].heightM)/(decks[idx].layout.metersPerUnit??1);
    return [cx+u*scale,baseY+v*pitch*scale-idx*step-(height+offset+z*(1+spread*1.65))*scale];
  };
  ctx.lineJoin='round';ctx.lineCap='round';
  const ground=project(0,origin);
  for(let i=1;i<=5;i++){
    ctx.beginPath();
    ctx.ellipse(ground[0],ground[1],scale*rx*i*.235,scale*ry*pitch*i*.235,0,0,2*Math.PI);
    ctx.strokeStyle='#acd1c928';ctx.lineWidth=.8;ctx.stroke();
  }
  for(let i=0;i<n;i++){
    const d=decks[i],layout=d.layout,top=d.bodies[0],active=focus===d.id;
    const color=stonework[i%stonework.length];
    const at=(p:Vec2)=>project(i,p);
    if(i&&spread>.08){
      const prev=decks[i-1];
      ctx.setLineDash([4,5]);
      for(const p of top.rim.filter((_,j)=>j%Math.ceil(top.rim.length/6)===0)){
        draw([project(i-1,p),at(p)],null,'#d4dfcd72',.75);
      }
      ctx.setLineDash([]);
      const shafts=layout.verticalLinks?.filter(link=>link.fromLayerId===prev.id||link.toLayerId===prev.id)??[];
      for(const shaft of shafts){
        const a=project(i-1,shaft.position),b=at(shaft.position);
        draw([a,b],null,'#162b32',8);
        draw([a,b],null,'#c28846',5);
        draw([a,b],null,'#ffdf9a',2);
        for(const p of [a,midway(a,b)]){
          ctx.beginPath();ctx.arc(...p,5,0,Math.PI*2);ctx.fillStyle='#173038';ctx.fill();ctx.lineWidth=2;ctx.strokeStyle='#ffdf9a';ctx.stroke();
        }
      }
    }
    const parts=d.bodies.map((b,index)=>({b,index,y:at(polygonCentroid(b.rim))[1]})).sort((a,b)=>a.y-b.y);
    for(const {b,index} of parts){
      const shift=(b.elevationM-top.elevationM)/(layout.metersPerUnit??1);
      const place=(p:Vec2,z=0)=>project(i,p,z,shift);
      const edge=b.rim.map(p=>place(p));
      regions.push({id:d.id,rim:edge});
      drawDeckBody(draw,layout,b,place,color,scale,true,active);
      if(index&&scale*rx>148&&spread>.42){
        const [x,y]=polygonCentroid(edge);
        labels.push(()=>{
          ctx.beginPath();ctx.arc(x,y,compact?7:8,0,Math.PI*2);
          ctx.fillStyle='#172c32eb';ctx.fill();ctx.lineWidth=1;ctx.strokeStyle='#ffda91';ctx.stroke();
          ctx.font='600 '+(compact?9:10)+'px system-ui';ctx.fillStyle='#ffedc8';
          ctx.textAlign='center';ctx.textBaseline='middle';ctx.fillText(String(index),x,y);
        });
      }
    }
    if(n>1&&spread<.32&&!active)continue;
    for(const [k,lm] of (layout.landmarks??[]).slice(0,active?2:1).entries()){
      const p=project(i,lm.position,((lm.heightM??1)/(layout.metersPerUnit??1))*.8);
      const side=k%2?-1:1;
      const dx=compact?60:119;
      const x=p[0]+side*dx;
      const a:Vec2=[Math.max(65,Math.min(w-65,x)),p[1]-(i===0&&n>1?Math.min(92,maxGap*.58):compact?31:44)-k*13];
      labels.push(()=>{
        draw([p,midway(p,[a[0],a[1]-15]),a],null,'#162e32',2.3);
        draw([p,midway(p,[a[0],a[1]-15]),a],null,'#fbe8b5',1);
        ctx.beginPath();ctx.arc(...p,3,0,Math.PI*2);ctx.fillStyle='#ffdf8d';ctx.fill();
        ctx.font='600 '+(compact?10:12)+'px system-ui';ctx.textBaseline='middle';ctx.textAlign='center';
        const width=ctx.measureText(lm.name).width+16;
        ctx.fillStyle='#172e35f5';ctx.beginPath();ctx.roundRect(a[0]-width/2,a[1]-11,width,22,5);ctx.fill();
        ctx.lineWidth=.6;ctx.strokeStyle='#ecdbb590';ctx.stroke();
        ctx.fillStyle='#fff1c9';ctx.fillText(lm.name,...a);
      });
    }
    const y=at(origin)[1];
    const first=top.rim.map(at).sort((a,b)=>a[0]-b[0])[0];
    const x=compact?10:24;
    const labelY=y-Math.min(38,maxGap*.2);
    if(!compact&&first[0]>x+76)draw([[x+4,labelY+12],[first[0]-14,labelY+12],first],null,'#c7dfcf9c',.85);
    ctx.font='bold '+(compact?14:18)+'px Georgia, serif';ctx.textAlign='left';ctx.textBaseline='middle';
    ctx.lineWidth=4;ctx.strokeStyle='#122931';ctx.strokeText(d.short,x,labelY);
    ctx.fillStyle=active?'#ffd991':'#e7ecda';ctx.fillText(d.short,x,labelY);
    if(!compact){
      const relative=d.heightM-decks[0].heightM;
      ctx.font='12px system-ui';
      const name=relative>0?'+'+relative.toLocaleString()+' m':'基准面';
      ctx.strokeText(name,x,labelY+28);ctx.fillText(name,x,labelY+28);
    }
  }
  for(const place of labels)place();
  return regions;
}
function midway(a:Vec2,b:Vec2):Vec2{return [(a[0]+b[0])/2,(a[1]+b[1])/2];}
