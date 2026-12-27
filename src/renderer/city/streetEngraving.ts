import type { StreetLayoutScene, Vec2 } from '../../schema';
import { getPreparedStreetBuildings, getBuildingFacets } from './caches';
import { drawPublicRealm } from './promenades';
import type { Brush } from './engraving';

const ink='#39392f', chalk='#f4eacd', shadow='#504934',glass='#75817c';
const zinc=['#969784','#88908b','#acaa98','#89938e','#adae9c','#7e827b'];
const tiles=['#ba9271','#d0b596','#ba8868','#b8967e','#a77e64','#c3a484'];
const shale=['#81827a','#737a72','#90968c','#8f9080','#aba58c','#a2967e'];
const warm=['#c9b690','#aa9676','#ae9b80','#d1bc97','#bcab8e','#c9b99b'];
const byDepth=new WeakMap<object,number[]>();

function mix(a:Vec2,b:Vec2,t:number):Vec2 {
  return [a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t];
}
function lift([x,y]:Vec2,h:number):Vec2 { return [x-h*0.225,y-h]; }

function stipple(draw:Brush,a:Vec2,b:Vec2,c:Vec2,d:Vec2,count:number,color:string,weight:number) {
  const marks:Vec2[]=[];
  for (let i=0;i<count;i++) {
    const t=(i+0.4)/count;
    const start=mix(a,b,t),end=mix(d,c,t);
    marks.push(mix(start,end,0.06+(i%3)*0.08),mix(start,end,0.9));
  }
  draw(marks,null,color,weight,true);
}

/** The ridge rises above the eaves. The two end triangles follow the actual
 * direction of the frontage, including tapered waterfront and corner houses. */
function gable(draw:Brush,q:Vec2[],rise:number,tint:string,fine:boolean,weight:number) {
  const [a,b,c,d]=q;
  const front=lift(mix(a,b,0.5),rise),back=lift(mix(d,c,0.5),rise);
  const leftLit=(d[1]-a[1])*(b[0]-a[0])>(b[1]-a[1])*(d[0]-a[0]);
  const lit=leftLit===(d[1]-a[1]>0);
  const e=q[0][1]>q[3][1]?[a,b,front]:[d,c,back];
  draw([a,front,back,d],lit?tint:'#777262',ink,weight);
  draw([b,front,back,c],lit?'#716857':tint,ink,weight);
  draw(e,'#e0caa4',shadow,weight);
  if (fine) {
    stipple(draw,front,back,lit?c:d,lit?b:a,6,'#423c30',0.084);
    const m=mix(e[0],e[1],0.5);
    draw([lift(m,rise*0.11),lift(m,rise*0.56)],null,ink,0.27);
  }
  draw([back,front],null,chalk,0.16);
}

/** A steep zinc apron with a shallow top and leaded attic lights. */
function mansard(draw:Brush,q:Vec2[],peak:Vec2,rise:number,tint:string,fine:boolean,w:number) {
  const lid=q.map(p=>lift(mix(p,peak,0.41),rise));
  draw(q,'#626660',ink,w);
  for(let i=0;i<4;i++) {
    const a=q[i],b=q[(i+1)%4],c=lid[(i+1)%4],d=lid[i];
    if ((a[1]+b[1])/2<peak[1]-0.1) continue;
    draw([a,b,c,d],(a[0]+b[0])/2<peak[0]?'#939381':'#5d635c',ink,w);
    if (!fine) continue;
    const n=Math.min(5,Math.floor(Math.hypot(a[0]-b[0],a[1]-b[1])/1.1));
    for(let j=0;j<n;j++) {
      const t=(j+0.5)/n;
      const [x,y]=mix(mix(a,b,t),mix(d,c,t),0.46);
      draw([[x-0.22,y+0.16],[x-0.26,y-0.21],[x-0.075,y-0.41],[x+0.18,y-0.23],[x+0.22,y+0.16]],chalk,ink,0.083);
      draw([[x,y+0.11],[x-0.04,y-0.19]],null,ink,0.158);
    }
  }
  draw(lid,tint,ink,w);
  if(fine) draw([lid[0],lid[1]],null,chalk,0.17);
}

function sawtooth(draw:Brush,q:Vec2[],fine:boolean,w:number) {
  const [a,b,c,d]=q;
  const n=Math.min(5,Math.max(2,Math.round(Math.hypot(a[0]-d[0],a[1]-d[1])/1.65)));
  for(let i=0;i<n;i++) {
    const k=a[1]>d[1]?n-1-i:i;
    const p=mix(a,d,k/n),r=mix(b,c,k/n);
    const left=lift(mix(a,d,(k+0.68)/n),0.46),right=lift(mix(b,c,(k+0.68)/n),0.46);
    const u=mix(a,d,(k+1)/n),v=mix(b,c,(k+1)/n);
    draw([p,r,right,left],'#b1a891',ink,w);
    draw([left,right,v,u],glass,ink,w);
    if (fine) {
      stipple(draw,left,right,v,u,5,ink,0.1);
      draw([left,right],null,chalk,0.17);
    }
  }
}

function pavilion(draw:Brush,p:Vec2[],center:Vec2,r:number,h:number) {
  const [x,y]=center;
  const cap:Vec2[]=[[x-r,y-r*0.62],[x+r,y-r*0.62],[x+r,y+r*0.62],[x-r,y+r*0.62]];
  const top=lift(center,h);
  draw([p[0],p[1],p[2]],'#5c62577c',ink,0);
  draw([cap[0],cap[3],top],'#a5a590',ink,0.13);
  draw([cap[1],cap[2],top],'#535a52',ink,0.13);
  draw([cap[3],cap[2],top],'#717c72',ink,0.12);
  draw([cap[3],top],null,chalk,0.15);
  draw([top,lift(top,0.54)],null,ink,0.18);
}

function stack(draw:Brush,p:Vec2,h:number,r:number) {
  const [x,y]=p,[u,v]=lift(p,h);
  draw([[x-r,y],[u-r*0.8,v],[u+r*0.8,v],[x+r,y]],'#a38163',ink,0.12);
  draw([[u-r,v],[u+r,v]],null,ink,r*0.99);
  draw([[x-r*0.66,y],[u-r*0.56,v+0.15]],null,chalk,0.105);
}

/** Etched masonry, eaves and window registers. Batch pen lifts into a single path per house. */
function facade(draw:Brush,p:Vec2[],roof:Vec2[],h:number,zoom:number,line:number,stone:string,pitched:boolean) {
  let winding=0;
  const n=p.length;
  for(let i=0;i<n;i++) {
    const a=p[i],b=p[(i+1)%n];
    winding+=a[0]*b[1]-b[0]*a[1];
  }
  const openings:Vec2[]=[];
  for(let i=0;i<n;i++) {
    const j=(i+1)%n,a=p[i],b=p[j],u=roof[i],v=roof[j];
    const vx=b[0]-a[0],vy=b[1]-a[1];
    if ((vy*0.225-vx)*winding<=0) continue;
    const lit=vy*winding<0;
    draw([a,b,v,u],lit?stone:'#988971',ink,line);
    if (zoom<1.42) continue;
    const len=Math.hypot(vx,vy);
    const count=Math.min(14,Math.floor(len/0.83));
    const floors=Math.min(4,Math.max(1,Math.round(h/0.927)));
    const rows=zoom<2.55?Math.min(2,floors):floors;
    for(let row=0;row<rows;row++) {
      const y=(row+0.19)/rows;
      for(let k=0;k<count;k++){
        const foot=mix(a,b,(k+0.53)/count);
        openings.push(lift(foot,h*y),lift(foot,h*(y+(k===0 && !row?0.65:0.42)/rows)));
      }
      if(zoom>=3.2 && row && pitched) draw([lift(a,row*h/rows),lift(b,row*h/rows)],null,'#e8daba',0.119);
    }
    if (zoom>=2.7) {
      draw([lift(u,-0.12),lift(v,-0.12)],null,chalk,0.16);
      if(!lit) stipple(draw,a,b,v,u,Math.min(21,Math.floor(len*2.4)),'#66594a',0.079);
    }
  }
  if (openings.length) draw(openings,null,ink,0.226,true);
}

export function drawTownHouses(draw:Brush,layout:StreetLayoutScene,zoom:number,clip?:readonly number[]) {
  drawPublicRealm(draw,layout);
  const prepared=getPreparedStreetBuildings(layout);
  const {buildings,bboxes}=prepared;
  let order=byDepth.get(prepared);
  if (!order) {
    order=buildings.map((_,i)=>i).sort((a,b)=>bboxes[4*a+3]-bboxes[4*b+3]);
    byDepth.set(prepared,order);
  }
  const fine=zoom>=1.79,line=zoom>=1.34?0.147:0.13;
  for (const i of order) {
    const k=4*i;
    if (clip && (bboxes[k]>clip[2]+10 || bboxes[k+2]<clip[0]-10 ||
        bboxes[k+1]>clip[3]+15 || bboxes[k+3]<clip[1]-10)) continue;
    const b=buildings[i],zone=b.zoneArchetype;
    const type=b.roofForm??'hip';
    const industrial=zone==='workshop_harbor'||b.kind==='workshop';
    const heavy=zone==='noble_wealthy'||zone==='royal_civic';
    const ground=b.polygon,first=ground[0],end=ground[ground.length-1];
    const p=first[0]===end[0] && first[1]===end[1]?ground.slice(0,-1):ground;
    if(p.length<3) continue;
    const seed=(Math.imul(Math.round(first[0]*100),0x1b873593)^Math.imul(Math.round(first[1]*100),0xcc9e2d51))>>>0;
    const variation=(seed&255)/255;
    const choice=(seed>>>12)%6;
    const tones=type==='mansard'?zinc:industrial?shale:heavy?warm:
      zone==='commercial_bustling'||type==='gable'?tiles:variation>0.46?warm:zinc;
    const roof=tones[choice];
    const h=(0.66+(b.heightTier??1)*0.81+variation*0.62)*(zone==='slum_tenement'?0.72:
      type==='mansard'?1.32:type==='shed'?0.81:heavy?1.13:1);
    const eaves=p.map(v=>lift(v,h));
    draw(p.map(([x,y])=>[x+h*0.62,y+h*0.29]),'#56462b50',ink,0);
    facade(draw,p,eaves,h,zoom,line,choice%2?'#cfbea0':'#dfd2b5',type!=='shed');
    const center:Vec2=[(bboxes[k]+bboxes[k+2])/2-h*0.225,(bboxes[k+1]+bboxes[k+3])/2-h];
    if(p.length===4 && type==='gable') {
      gable(draw,eaves,0.66+0.53*variation,roof,fine,line);
    } else if (p.length===4 && type==='mansard') {
      mansard(draw,eaves,center,0.63+0.28*variation,roof,fine,line);
    } else if (p.length===4 && type==='shed') {
      sawtooth(draw,eaves,fine,line);
    } else if(p.length===4 && type==='terrace'){
      draw(eaves,roof,ink,line);
      draw(eaves.map(v=>mix(v,center,0.25)),'#776e5e8f',chalk,0.14);
      if(fine) draw([mix(eaves[0],center,0.46),mix(eaves[1],center,0.46)],null,shadow,0.26);
    } else {
      draw(eaves,roof,ink,line);
      const facet=getBuildingFacets(prepared,i,false);
      for(const part of [facet,...(facet.extraParts??[])]) {
        if(part.shadedPoly) draw(part.shadedPoly.map(v=>lift(v,h)),'#37342f85',ink,0);
        if(part.ridge) {
          const [a,b]=part.ridge.map(v=>lift(v,h));
          draw([a,b],null,chalk,0.188);
          if (fine) {
            const trim=lift(a,-0.47),lip=lift(b,-0.47);
            stipple(draw,[a[0]-0.14,a[1]],b,lip,trim,5,ink,0.103);
          }
        }
      }
      if(type==='pavilion') {
        const r=Math.min(1.42,Math.hypot(p[0][0]-p[1][0],p[0][1]-p[1][1])*0.26);
        pavilion(draw,eaves,mix(eaves[0],center,0.62),r,1.15+r);
      }
    }
    if (industrial && variation>0.86) stack(draw,mix(eaves[0],center,0.77),2.8+choice*0.43,0.37);
    else if (zoom>1.4 && choice%3===0 && type!=='shed') stack(draw,mix(eaves[1],center,0.46),1.15+variation*0.45,0.165);
  }
}
