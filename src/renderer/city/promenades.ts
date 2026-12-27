import type { StreetLayoutScene, Vec2 } from '../../schema';
import type { Brush } from './engraving';
import { computeAreaCentroid, pointInRing, signedRingAreaScreenYDown } from './geometry/ringMath';

const olive='#55553e',ivory='#efe4c8',line='#494638';
function ellipse(cx:number,cy:number,r:number,phase:number,rough:number):Vec2[] {
  return Array.from({length:14},(_,i)=>{
    const a=i*Math.PI/7;
    const rr=r*(1+rough*Math.cos(phase+i*7.7));
    return [cx+rr*Math.cos(a),cy+rr*0.81*Math.sin(a)];
  });
}

export function crown(draw:Brush,x:number,y:number,r:number) {
  const seed=x*1.29+y*3.8;
  const a=Math.sin(seed);
  const dark=a<0?'#798364':'#858b69';
  draw(ellipse(x+r*0.42,y+r*0.35,r,seed,0.12),'#6b603976',line,0);
  draw([[x,y+r*0.55],[x-r*0.22,y-r*0.48]],null,line,r*0.19);
  draw(ellipse(x,y-r*0.33,r,seed,0.17),dark,olive,0.22);
  draw(ellipse(x-r*0.27,y-r*0.61,r*0.66,-seed,0.23),a>0?'#bdc18b':'#a7af81',olive,0.08);
  const marks:Vec2[]=[];
  for(let j=0;j<4;j++){
    const u=x+r*(j*0.29-0.38),v=y+r*(0.2+Math.sin(j+seed)*0.12);
    marks.push([u,v],[u+r*0.22,v-r*0.33]);
  }
  draw(marks,null,olive,0.13,true);
}

/** Follow the actual footprint of a garden rather than painting a square park icon. */
function promenades(draw:Brush,layout:StreetLayoutScene) {
  for(const b of layout.blocks) {
    if(b.kind!=='park' && !(b.hasCourtyardGarden && b.courtyard)) continue;
    const ring=b.kind==='park'?b.polygon:b.courtyard!;
    const area=Math.abs(signedRingAreaScreenYDown(ring));
    if(area<39 || ring.length<4) continue;
    const c=computeAreaCentroid(ring);
    if(!pointInRing(c,ring)) continue;
    const paths=ring.map(([x,y]):Vec2=>[x*0.74+c[0]*0.26,y*0.74+c[1]*0.26]);
    draw(paths,null,'#928669',0.97);
    draw(paths,null,ivory,0.71);
    const half=Math.sqrt(area)*0.07;
    for (let i=1;i<paths.length;i++) {
      const a=paths[i-1],d=paths[i],dx=d[0]-a[0],dy=d[1]-a[1];
      if (area>94) draw([a,c],null,ivory,0.74);
      const count=Math.floor(Math.hypot(dx,dy)/3.6);
      for (let j=0;j<count;j++) {
        const t=(j+0.46)/count;
        const x=a[0]+dx*t,y=a[1]+dy*t;
        crown(draw,x,y,Math.min(1.72,half+0.63+Math.sin(x+y)*0.22));
      }
    }
    if (area>120 && b.kind==='park') {
      draw(ellipse(...c,half*1.92,0,0),ivory,olive,0.21);
      draw(ellipse(...c,half*1.39,0,0),'#849894','#747151',0.18);
      draw([c,[c[0]-0.22,c[1]-half*1.21]],null,ivory,0.32);
    }
  }
  for(const street of layout.streets) {
    const formal=street.id.startsWith('st-court-esplanade-');
    if (!formal && !(street.id.startsWith('st-growth-avenue-') && street.kind==='arterial')) continue;
    const [a,b]=street.points;
    const len=Math.hypot(b[0]-a[0],b[1]-a[1]);
    const dx=(b[0]-a[0])/len,dy=(b[1]-a[1])/len,off=street.width*0.42;
    if(!formal && street.id.endsWith('-0')) {
      draw(ellipse(...a,3.41,0,0),ivory,olive,0.26);
      draw(ellipse(...a,2.21,0,0),'#a3a477',olive,0.2);
      draw(ellipse(...a,1.15,0,0),'#b4bdb4',line,0.19);
    }
    for(const s of [-1,1]) for(let i=7;i<len-6;i+=formal?4.4:5.2) {
      const x=a[0]+dx*i+s*dy*off,y=a[1]+dy*i-s*dx*off;
      crown(draw,x,y,(formal?1.81:1.24)+Math.sin(3*x+y)*0.14);
    }
  }
}

function barges(draw:Brush,layout:StreetLayoutScene) {
  for (const f of layout.waterFeatures) {
    if (!f.centerline || !f.riverWidths) continue;
    const strokes:Vec2[]=[],glints:Vec2[]=[];
    for(let j=1;j<f.centerline.length;j++) {
      const a=f.centerline[j-1],b=f.centerline[j],w=Math.min(f.riverWidths[j-1],f.riverWidths[j]);
      const len=Math.hypot(b[0]-a[0],b[1]-a[1]);
      if (!(w>10) || len<6) continue;
      const ux=(b[0]-a[0])/len,uy=(b[1]-a[1])/len;
      const at=(s:number,t:number):Vec2=>[a[0]+ux*s-uy*t,a[1]+uy*s+ux*t];
      for(let k=0;k<13;k++) {
        const s=len*0.47*(1+Math.sin(23.71*j+k*7.197));
        const t=w*(0.267+Math.cos(k*5.9+j*1.6)*0.156)*(k%2===0?1:-1);
        const q=at(s,t);
        if (f.bridges?.some(br=>Math.hypot(br.position[0]-q[0],br.position[1]-q[1])<(br.length ?? w)*0.58)) continue;
        if (f.sandbars?.some(bar=>pointInRing(q,bar))) continue;
        (k%3 ? strokes:glints).push(q,at(s+2.75+2.35*Math.sin(j*7+k),t+0.19));
      }
      const flow=Math.sin(a[0]*0.097+a[1]*0.745);
      if(w<15 || flow<0.6 || len<19) continue;
      const t=w*0.24*Math.sin(a[0]-a[1]),s=len*(0.3+0.38*flow);
      const p=at(s,t);
      if (layout.waterFeatures.some(wf=>wf.bridges?.some(br=>Math.hypot(br.position[0]-p[0],br.position[1]-p[1])<(br.length ?? w)*0.58+10))) continue;
      const probes=[p,at(s-7,t),at(s+7,t),at(s,t+2),at(s,t-2)];
      if (probes.some(q=>!pointInRing(q,f.polygon)) || f.sandbars?.some(poly=>probes.some(q=>pointInRing(q,poly)))) continue;
      if (f.piers?.some(pier=>pier.some(q=>Math.hypot(q[0]-p[0],q[1]-p[1])<11))) continue;
      const hull=(x:number,y:number)=>at(s+x*(j%2?0.67:1.13)*(t>0?-1:1),t+y);
      draw([hull(-6,-1),hull(3.7,-1.19),hull(6,0),hull(4,1.36),hull(-6,1.12)],'#786349',line,0.21);
      draw([hull(-5,-0.72),hull(3.2,-0.88),hull(4,0.54),hull(-5,0.64)],ivory,line,0.22);
      draw([hull(-4,-0.55),hull(-1,-0.66),hull(-1,0.38),hull(-4,0.45)],'#986a4c',line,0.17);
      const mast=hull(1.65,0),tip:Vec2=[mast[0]-0.87,mast[1]-(j%2?2.4:4.9)];
      draw([mast,tip],null,line,0.29);
      draw([hull(-4,0),tip,hull(5,0)],null,line,0.118);
      for (const side of [-1,1]) draw([hull(-9,side*2.48),hull(-5,side*1.58),hull(4,side*1.38)],null,ivory,0.23);
    }
    draw(strokes,null,'#4c626c9e',0.123,true);
    draw(glints,null,'#ecf0dbca',0.216,true);
  }
}

export function drawPublicRealm(draw:Brush,layout:StreetLayoutScene) {
  promenades(draw,layout);
  barges(draw,layout);
}
