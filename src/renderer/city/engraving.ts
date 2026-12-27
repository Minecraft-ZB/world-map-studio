import type { RenderedCityLandmark, StreetLayoutScene, Vec2 } from '../../schema';
import { crown as tree } from './promenades';
export { drawTownHouses } from './streetEngraving';
import { computePitchedRoofFacets, type PitchedRoofFacetGeometry } from './geometry/roofGeometry';

const soot='#484139', shade='#716658', paper='#f1e4c5', limestone='#d3bf99', slate='#6d7470';
export type Brush=(points:Vec2[],fill:string|null,stroke?:string,width?:number,paired?:boolean)=>void;
export function canvasBrush(ctx:CanvasRenderingContext2D):Brush {
  return (pts,fill,stroke=soot,width=0.22,paired=false)=>{
    if (!pts.length) return;
    ctx.beginPath();
    ctx.moveTo(...pts[0]);
    for (let i=1;i<pts.length;i++) {
      if (paired && i%2===0) ctx.moveTo(...pts[i]);
      else ctx.lineTo(...pts[i]);
    }
    if (fill) { ctx.closePath(); ctx.fillStyle=fill; ctx.fill(); }
    if (width) { ctx.strokeStyle=stroke;ctx.lineWidth=width;ctx.stroke(); }
  };
}
export function svgBrush(parts:string[],fmt:(v:number)=>string):Brush {
  return (pts,fill,stroke=soot,width=0.22,paired=false)=>{
    if (!pts.length) return;
    if (!pts.length) return;
    const d=pts.map((p,i)=>(paired && i && i%2===0?'M':'')+fmt(p[0])+','+fmt(p[1])).join(' ');
    parts.push('<path d="M'+d+(fill?'Z':'')+'" fill="'+(fill||'none')+'"'+
      (width?' stroke="'+stroke+'" stroke-width="'+fmt(width)+'"':'')+'/>');
  };
}
function oct(x:number,y:number,r:number,n=8):Vec2[]{
  return Array.from({length:n},(_,i)=>[x+Math.cos(i*2*Math.PI/n)*r,y+Math.sin(i*2*Math.PI/n)*r*0.72]);
}
function box(x:number,y:number,w:number,h:number):Vec2[] {
  return [[x-w,y-h],[x+w,y-h],[x+w,y+h],[x-w,y+h]];
}
function translate(poly:Vec2[],dx:number,dy:number):Vec2[]{
  return poly.map(([x,y])=>[x+dx,y+dy]);
}
/** Use the same oblique direction for civic buildings and street fronts. */
function house(draw:Brush,ground:Vec2[],height:number,roof:string,facet:PitchedRoofFacetGeometry) {
  if(ground.length<3) return;
  const dx=-height*0.225,dy=-height;
  const top=translate(ground,dx,dy);
  const n=ground.length;
  let winding=0;
  for(let i=0;i<n;i++){
    const a=ground[i],b=ground[(i+1)%n];
    winding+=a[0]*b[1]-b[0]*a[1];
  }
  draw(translate(ground,height*0.58,height*0.22),'#4b412e46',soot,0);
  for(let i=0;i<n;i++){
    const j=(i+1)%n,a=ground[i],b=ground[j];
    const vx=b[0]-a[0],vy=b[1]-a[1],len=Math.hypot(vx,vy);
    if((vy*0.225-vx)*winding<=0 || len<0.05) continue;
    const light=vy*winding<0;
    draw([a,b,top[j],top[i]],light?'#dacaa7':'#ab987b',soot,0.27);
    const at=(t:number,h:number):Vec2=>[a[0]+vx*t-h*0.225,a[1]+vy*t-h];
    const masonry:Vec2[]=[];
    if (!light) for (let u=0.3;u<len;u+=0.53) masonry.push(at(u/len,0.12),at((u-0.18)/len,height*0.97));
    draw(masonry,null,'#73644f',0.101,true);
    const bays=Math.min(40,Math.floor(len/1.84));
    const floors=Math.min(6,Math.max(1,Math.round(height/3.05)));
    const storey=height/floors;
    for(let v=0;v<floors;v++) {
      const base=v*storey;
      draw([at(0,base+0.12),at(1,base+0.12)],null,shade,0.21);
      draw([at(0,base+0.29),at(1,base+0.29)],null,paper,0.17);
      for(let k=0;k<bays;k++) {
        const t=(k+0.5)/bays;
        const arcade=!v && len>11 && storey>2.15;
        const span=(arcade?0.645:0.354)/len;
        const low=base+(arcade?0.14:storey*0.24),high=base+storey*0.72;
        draw([at(t-span,low),at(t-span,high-0.21),at(t,high+0.13),at(t+span,high-0.21),at(t+span,low)],'#50483a',soot,0.11);
        draw([at(t+span,low),at(t+span,high)],null,paper,0.15);
        if(arcade) draw([at(t-span,high),at(t,high+0.33),at(t+span,high)],null,paper,0.24);
      }
    }
  }
  draw(top,roof,soot,0.32);
  for(const part of [facet,...(facet.extraParts??[])]) {
    if(part.shadedPoly) {
      const face=translate(part.shadedPoly,dx,dy);
      draw(face,'#3837298c',soot,0);
      hatchRoof(draw,face);
    }
    if(part.ridge) {
      const ridge=translate(part.ridge,dx,dy);
      draw(ridge,null,soot,0.68);
      draw(translate(ridge,0,-0.19),null,paper,0.28);
    }
  }
  for(const seg of facet.hipLines??[]) draw(translate(seg,dx,dy),null,shade,0.27);
  for(let i=0;i<n;i++){
    const a=top[i],b=top[(i+1)%n],vx=b[0]-a[0],vy=b[1]-a[1];
    if ((vy*0.225-vx)*winding<=0) continue;
    const len=Math.hypot(vx,vy);
    draw([[a[0]+0.07,a[1]+0.29],[b[0]+0.07,b[1]+0.29]],null,paper,0.28);
    if(len<10 || Math.abs(vx)<Math.abs(vy)) continue;
    const bays=Math.floor(len/3.85);
    for(let k=0;k<bays;k++){
      const t=(k+0.5)/bays,x=a[0]+vx*t,y=a[1]+vy*t-0.52;
      draw([[x-0.71,y],[x-0.91,y-1.18],[x-0.35,y-2.06],[x+0.53,y-1.2],[x+0.74,y]],limestone,soot,0.2);
      draw([[x,y-0.2],[x-0.18,y-1.17]],null,soot,0.54);
      draw([[x-1.14,y-1.14],[x-0.35,y-2.07],[x+0.68,y-1.19]],null,paper,0.18);
    }
  }
}

// Intersect short diagonal pen strokes with each roof plane, including stepped wings.
function hatchRoof(draw:Brush,p:Vec2[]) {
  const u=p.map(([x,y])=>x+y*0.39),max=Math.max(...u);
  const strokes:Vec2[]=[];
  for(let s=Math.min(...u)+0.24;s<max;s+=0.52){
    const hits:number[]=[];
    for(let i=0;i<p.length;i++){
      const j=(i+1)%p.length;
      if ((u[i]<=s)===(u[j]<=s)) continue;
      hits.push(p[i][1]+(p[j][1]-p[i][1])*(s-u[i])/(u[j]-u[i]));
    }
    hits.sort((a,b)=>a-b);
    for(let i=1;i<hits.length;i+=2)strokes.push([s-hits[i-1]*0.39,hits[i-1]],[s-hits[i]*0.39,hits[i]]);
  }
  draw(strokes,null,'#e7d5b688',0.128,true);
}

function tower(draw:Brush,x:number,y:number,r:number,h:number,dome=false) {
  house(draw,oct(x,y,r),h,limestone,{ridge:null,shadedPoly:null});
  const a=x-h*0.225,b=y-h;
  const rim=oct(a,b,r*1.14);
  draw(translate(rim,0,0.73),'#998869',soot,0.2);
  draw(rim,limestone,paper,0.32);
  const crown:Vec2=[a-r*0.36,b-r*(dome?1.2:2.6)];
  if (dome) {
    draw(oct(a-r*0.2,b-r*0.48,r*1.06,20),'#797f71');
    for(let i=-3;i<=3;i++) draw([crown,[a+i*r/3-r*0.28,b-r*0.64],[a+i*r/3,b+0.16*r]],null,i<0?paper:soot,0.22);
  } else {
    for(let i=0;i<4;i++) draw([rim[i],rim[i+1],crown],['#515a56','#65716b','#9caa9b','#b1b29f'][i],soot,0.22);
  }
  if(!dome) {
    for(let i=0;i<4;i++) {
      const side:Vec2[]=[];
      for(let k=1;k<=4;k++) side.push(crown,[rim[i][0]+(rim[i+1][0]-rim[i][0])*k/5,rim[i][1]+(rim[i+1][1]-rim[i][1])*k/5]);
      draw(side,null,'#36392d',0.105,true);
    }
    if (r>4) {
      const [tx,ty]=crown;
      draw([[tx,ty-r*0.48],[tx+r*0.74,ty-r*0.67],[tx+r*1.32,ty-r*0.43],[tx+r*0.71,ty-r*0.3],[tx,ty-r*0.12]],'#994d38',soot,0.19);
      const dial=oct(a+0.39*r,b+1.34*r,r*0.6,18);
      draw(dial,paper,soot,0.4);
      draw([[a+0.25*r,b+r],[a+0.39*r,b+1.34*r],[a+0.71*r,b+1.24*r]],null,soot,0.42);
    }
  }
  draw([crown,[crown[0]-r*0.14,crown[1]-r*0.64]],null,soot,0.35);
  draw(oct(crown[0]-r*0.14,crown[1]-r*0.64,r*0.1,6),'#dbb05e');
}

export function drawMonument(draw:Brush,lm:RenderedCityLandmark,zoom:number) {
  const [cx,cy]=lm.position;
  const xs=lm.footprint.map(p=>p[0]),ys=lm.footprint.map(p=>p[1]);
  const rx=(Math.max(...xs)-Math.min(...xs))/2,ry=(Math.max(...ys)-Math.min(...ys))/2;
  const g=Math.min(rx,ry);
  const kind=lm.category;
  const facade=(p:Vec2[],h:number,c:string)=>house(draw,p,h,c,computePitchedRoofFacets(p));
  if(lm.courtyard) {
    draw(lm.courtyard,'#eadcbe','#947f60',0.22);
    const xs=lm.courtyard.map(p=>p[0]),ys=lm.courtyard.map(p=>p[1]);
    const x0=Math.min(...xs),y0=Math.min(...ys),x1=Math.max(...xs),y1=Math.max(...ys);
    if(lm.courtyard.length===5 && lm.courtyard[1][1]===y0 && lm.courtyard[0][0]===x0) {
      // Fine paving, stone kerbs, clipped avenues and steps in front of the entrance.
      for (let v=y0+1.8;v<y1;v+=1.8) draw([[x0,v],[x1,v]],null,'#c8b899',0.094);
      for (let u=x0+2.6;u<x1;u+=2.6) draw([[u,y0],[u,y1]],null,'#d1c09f',0.076);
      for (let i=0;i<4;i++) draw([[cx-rx*0.34,y1-1-i*0.85],[cx+rx*0.34,y1-1-i*0.85]],null,'#88765d',0.24);
      if (kind!=='harbor') for(const side of [-1,1]){
        const x=side>0?x1-3.2:x0+3.2;
        draw([[x,y0+2],[x,y1-2]],null,'#b6a283',1.4);
        for(let v=y0+4;v<y1-1;v+=5.6){
          tree(draw,x,v,2.28+Math.sin(v)*0.22);
        }
      }
    }
  }
  if(kind==='palace') {
    // A keep and corner towers linked by elevated arcades, on an open parterre.
    const t=g*0.163;
    for(const side of [-1,1]){
      for(let i=0;i<4;i++) {
        const x=cx+side*(rx*(0.38+0.35*(i%2))),y=cy+ry*(0.46+0.34*Math.floor(i/2));
        draw(box(x,y,rx*0.135,ry*0.136),'#8d9a71','#62734e',0.36);
        draw([[x+rx*0.13,y-ry*0.13],[x-rx*0.13,y+ry*0.13]],null,paper,0.43);
      }
      facade(box(cx+side*rx*0.83,cy,rx*0.102,ry*0.76),g*0.44,slate);
    }
    facade(box(cx,cy-ry*0.57,rx*0.86,ry*0.2),g*0.72,slate);
    for(const s of [-1,1]) tower(draw,cx+s*rx*0.81,cy-ry*0.73,t,g*0.657);
    facade(box(cx,cy-ry*0.17,rx*0.42,ry*0.26),g*0.86,'#97998b');
    tower(draw,cx,cy-ry*0.15,g*0.24,g*1.26);
    for(const s of [-1,1]) {
      const origin=cx+s*rx*0.81;
      const y=cy+ry*0.75;
      const run=rx*0.57;
      for(let i=0;i<5;i++){
        const x=origin-s*i*run/5;
        draw([[x,y],[x-2.8,y-g*0.43],[x-s*run/5-2.8,y-g*0.43],[x-s*run/5-1,y-g*0.32],[x-s*run/5+0.7,y]],limestone,shade,0.25);
      }
      facade(box(cx+s*rx*0.52,y,run/2,1.25),g*0.17,slate);
      draw([[origin-3,y-g*0.44],[origin-s*run-3,y-g*0.44]],null,soot,0.88);
      tower(draw,origin,y,t,g*0.8);
      tower(draw,cx+s*rx*0.19,y,t*0.68,g*0.57);
    }
    draw(oct(cx,cy+ry*0.34,g*0.17,14),'#9aaea1');
    return;
  }
  if(kind==='market') {
    for(let row=0;row<3;row++){
      for(let i=0;i<6;i++){
        const x=cx+(i-2.5)*rx*0.323,y=cy+(row-1)*ry*0.69;
        facade(box(x,y,rx*0.132,ry*0.145),2.9,(i+row)%2?'#b67850':'#e7d7a8');
      }
    }
    return;
  }
  const h=kind==='cathedral'?g*0.87:Math.min(12,g*0.54);
  for(const wing of lm.wings??[]) facade(wing,h*0.8,'#ab9273');
  facade(lm.footprint,h,kind==='cathedral'||kind==='harbor'?slate:'#ae9374');
  if(kind==='adventurer_guild') {
    for(const s of [-1,1]) tower(draw,cx+s*rx*0.765,cy+ry*0.65,g*0.209,h+1);
    if (zoom>1.1) {
      const x=cx-h*0.225,y=cy-ry*0.57-h;
      draw([[x-g*0.61,y],[x-0.82,y-g*0.42],[x+g*0.61,y]],limestone,soot,0.28);
      draw(oct(x-0.57,y-g*0.13,g*0.099,12),slate,soot,0.23);
    }
  }
  if(['academy','alchemy_guild','cathedral','library'].includes(kind)){
    tower(draw,cx,cy,g*0.41,h+3,true);
    if(kind==='cathedral') for(const s of [-1,1]) tower(draw,cx+s*rx*0.35,cy+ry*0.57,g*0.18,g);
  }
  if(kind==='guardhouse') for(const s of [-1,1]) tower(draw,cx+s*rx*0.8,cy+ry*0.65,g*0.18,g*0.74);
  if(kind==='harbor') {
    const x=cx-h*0.225,y=cy-h;
    for(let i=-2;i<=2;i++){
      const ox=x+rx*i*0.352;
      draw(box(ox,y,rx*0.107,ry*0.84),'#8d9990',soot,0.3);
      for(let j=-6;j<=6;j++) draw([[ox-rx*0.11,y+ry*j/8],[ox+rx*0.11,y+ry*j/8]],null,soot,0.18);
      draw([[ox-rx*0.02,y-ry*0.84],[ox-rx*0.02,y+ry*0.84]],null,paper,0.34);
    }
  }
  if(kind==='harbor') for(const s of [-1,1]) {
    const x=cx+s*rx*0.77,y=cy+ry*0.66;
    draw([[x,y],[x-2,y-15],[x+s*10,y-12],[x-1,y-6]],null,soot,1.15);
    draw([[x+s*10,y-12],[x+s*10,y-5]],null,soot,0.36);
    draw(box(x+s*10,y-4,1.5,1.2),'#a98454');
  }
}

/** Lift the existing interrupted curtain. Openings, bastions and bridge landings
 * retain their survey positions, including when a wall ends on the river. */
export function drawRaisedCurtain(draw:Brush,segments:Vec2[][],bastions:readonly Vec2[],thickness:number,inner:boolean) {
  const r=thickness*0.45;
  const h=Math.min(3.5,thickness*0.89);
  for (const run of segments) {
    if (run.length<2) continue;
    draw(translate(run,h*0.65,h*0.43),null,'#52432b51',thickness*1.23);
    draw(run,null,soot,thickness+0.47);
    draw(run,null,'#8b7e6a',thickness);
    const raised=translate(run,-h*0.225,-h);
    const merlons:Vec2[]=[],shadeLines:Vec2[]=[];
    for(let i=1;i<run.length;i++) {
      const a=run[i-1],b=run[i],dx=b[0]-a[0],dy=b[1]-a[1];
      const len=Math.hypot(dx,dy);
      if(len<0.01) continue;
      const sign=dx-dy*0.225>0?1:-1;
      const point=(t:number,side:number,z:number):Vec2=>[
        a[0]+dx*t-sign*dy*side*r/len-z*0.225,a[1]+dy*t+sign*dx*side*r/len-z];
      draw([point(0,1,0),point(1,1,0),point(1,1,h),point(0,1,h)],
        dy*sign>0?'#bca582':'#968974',shade,0.18);
      const count=Math.ceil(len/1.86);
      for(let j=0;j<count;j++){
        const t=(j+0.19)/count;
        for(const side of [-0.85,0.85]) merlons.push(point(t,side,h+0.13),point(t+0.55/count,side,h+0.13));
        for(let k=0;k<3;k++) {
          const start=t+(k-0.38)*0.27/count;
          shadeLines.push(point(start,1,0.17),point(start+0.1/count,1,h*0.92));
        }
      }
    }
    draw(shadeLines,null,'#514638',0.126,true);
    draw(raised,null,soot,thickness+0.32);
    draw(raised,null,inner?'#b5a585':'#bda986',thickness-0.28);
    draw(raised,null,'#e0cdab',thickness*0.46);
    draw(merlons,null,soot,0.82,true);
    draw(translate(merlons,-0.07,-0.19),null,paper,0.51,true);
  }
  const radius=Math.max(1.45,thickness*0.715);
  for (const [x,y] of bastions) {
    const t=h*1.56,tx=x-t*0.225,ty=y-t;
    const platform=inner?box(x,y,radius,radius*0.8):oct(x,y,radius);
    house(draw,platform,t,limestone,{ridge:null,shadedPoly:null});
    const rim=translate(platform,-t*0.225,-t);
    draw(rim,'#bda686',soot,0.28);
    draw(rim.map(([u,v])=>[tx+(u-tx)*0.66,ty+(v-ty)*0.66]),'#796c56',paper,0.23);
    for(const [u,v] of rim) draw(box(u,v,0.32,0.34),limestone,soot,0.145);
  }
}

export function drawRailYards(draw:Brush,layout:StreetLayoutScene,bird:boolean) {
  for(const yard of layout.stationYards??[]) {
    draw(yard.forecourt,'#dccead');
    for(const rail of yard.tracks) {
      draw(rail,null,'#554d41',1.2);
      draw(rail,null,'#d0c4aa',0.55);
    }
    for(const p of yard.platforms) draw(p,'#a59c88');
    if (bird) house(draw,yard.hall,6,slate,computePitchedRoofFacets(yard.hall));
    else draw(yard.hall,slate);
  }
}
