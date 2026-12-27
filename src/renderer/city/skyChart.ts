import type { IslandBody, StreetBlockZone, StreetLayoutScene,Vec2 } from '../../schema';
import {dist,polygonCentroid} from '../../engine/geometry';
import type { Brush } from './engraving';

const mix=(a:Vec2,b:Vec2,t:number):Vec2=>[a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t];

export function deckGround(draw:Brush,block:StreetBlockZone,outline:Vec2[],neutral:string,oblique:boolean){
  const kind=block.kind;
  const shade={plaza:'#eec68e',residential:neutral,dock:'#9fbbb1',farm:'#c2b987',core:'#d8b886',
    park:'#91a97b',workshop:'#c5a782',commercial:'#d6b296'}[kind];
  draw(outline,shade,undefined,0);
  if(kind==='park'||kind==='farm'){
    const c=polygonCentroid(outline);
    const lawn=kind==='park';
    const inset=outline.map(p=>mix(p,c,.11));
    draw(inset,lawn?'#729576':'#b9a975',lawn?'#4c6d53':'#ac925b',.45);
    if(!oblique){
      let a=inset[0],b=inset[1];
      for(let j=2;j<inset.length;j++)if(dist(inset[j-1],inset[j])>dist(a,b)){a=inset[j-1];b=inset[j];}
      const angle=Math.atan2(b[1]-a[1],b[0]-a[0]);
      const u=Math.cos(angle),v=Math.sin(angle);
      const ys=inset.map(([x,y])=>y*u-x*v),y0=Math.min(...ys),y1=Math.max(...ys);
      const step=Math.max(lawn?3.2:2.5,(y1-y0)/26);
      const lines:Vec2[]=[];
      for(let y=y0+step/2;y<y1;y+=step){
        const hits:Vec2[]=[];
        for(let i=1;i<ys.length;i++)if((ys[i]<y)!==(ys[i-1]<y)){
          hits.push(mix(inset[i-1],inset[i],(y-ys[i-1])/(ys[i]-ys[i-1])));
        }
        hits.sort((p,q)=>(p[0]-q[0])*u+(p[1]-q[1])*v);
        for(let i=1;i<hits.length;i+=2){
          const begin=hits[i-1],end=hits[i];
          if(!lawn)lines.push(begin,end);
          else{
            const n=Math.min(32,Math.ceil(dist(begin,end)/3.35));
            for(let k=0;k<n;k++){
              const f=(k+.5)/n;
              if(Math.sin(k*2+y*5)>.55)continue;
              lines.push(mix(begin,end,f-.28/n),mix(begin,end,f+.28/n));
            }
          }
        }
      }
      draw(lines,null,lawn?'#446849bb':'#85774999',lawn?1.5:.52,true);
      if(lawn)draw(inset.map(p=>mix(p,c,.37)),null,'#cfce90',.9);
    }
  }
  if(!block.buildings.length)return;
  const loss=block.buildings.filter(h=>(h.integrity??1)<=.2).length/block.buildings.length;
  if(loss>.26)draw(outline,loss>.78?'#715142c4':loss>.56?'#91654899':'#ae745460',undefined,0);
}

/** A street keeps its measured width. Only the ink used on a small-scale
 * map is widened so a corridor can still be followed from end to end. */
export function deckRoads(draw:Brush,l:StreetLayoutScene,b:IslandBody,xy:(p:Vec2)=>Vec2,
  scale:number,zoom:number,detail:boolean){
  const major:{path:Vec2[];width:number;belt:boolean;bridge:boolean}[]=[];
  const ink=zoom?Math.min(2,1/zoom):.66;
  for(const road of l.streets){
    if((road.partId??'base')!==b.id)continue;
    const width=road.width*scale;
    if(road.kind==='rail'){
      const path=road.points.map(xy);
      draw(path,null,road.railService==='metro'?'#336979':'#483d3b',Math.max(width,ink*1.85));
      draw(path,null,'#f3e7c8',Math.max(width*.43,ink*.65));
    }else if(road.kind==='alley'){
      if(zoom>1.23&&width*zoom>.12)draw(road.points.map(xy),null,'#fff2cfb3',Math.max(width,ink*.48));
    }else if(road.corridor||road.kind==='arterial'||road.elevated){
      const belt=road.corridor==='belt';
      major.push({path:road.points.map(xy),width:Math.max(width,(belt?3.9:road.elevated?4.2:2.68)*ink),belt,bridge:!!road.elevated});
    }else if(detail||road.kind==='passage'){
      const path=road.points.map(xy);
      draw(path,null,'#71603e',Math.max(width+.19,ink*1.43));
      draw(path,null,'#fff0c9',Math.max(width,ink*1.08));
    }
  }
  for(const {path,width,belt,bridge} of major)draw(path,null,bridge?'#532f20':belt?'#405045':'#795233',width+ink*1.65);
  for(const {path,width,bridge} of major)draw(path,null,bridge?'#d18945':'#ffefbd',width);
  for(const {path,width,belt,bridge} of major){
    if(belt||bridge)draw(path,null,bridge?'#ffe2a1':'#be7737',width*.31);
  }
}

function pier(draw:Brush,p:Vec2,axis:Vec2,r:number){
  const dx=axis[0]*r,dy=axis[1]*r;
  const at=(x:number,y:number):Vec2=>[p[0]+dx*x-dy*y,p[1]+dy*x+dx*y];
  const rect=(x:number,y:number,u:number,v:number)=>[at(x,y),at(x,v),at(u,v),at(u,y)];
  draw(rect(-1,-1.2,.43,1.2),'#623819','#ffedbb',r*.28);
  draw(rect(-.68,-.89,.1,.89),'#edab55',undefined,0);
  for(const sign of [-1,1])draw(rect(-.95,sign*.7,.38,sign*1.31),'#733c21','#ffeab2',r*.14);
}

/** Show paired broken ends at their actual current positions. The dashed
 * survey line is never inserted into the traversable graph. */
export function causeways(draw:Brush,l:StreetLayoutScene,unit:number){
  const model=l.structure!;
  if(model.phase==='whole')return;
  for(const bridge of model.abutments??[]){
    const a=bridge.inner,b=bridge.outer;
    const len=dist(a,b);
    if(len<.001)continue;
    const u:Vec2=[(b[0]-a[0])/len,(b[1]-a[1])/len];
    const n=Math.max(1,Math.round(len/(unit*8)));
    const dashes:Vec2[]=[];
    for(let j=0;j<n;j++)dashes.push(mix(a,b,(j+.14)/n),mix(a,b,(j+.74)/n));
    draw(dashes,null,'#fff1c8',3.5*unit,true);
    draw(dashes,null,'#a55223',2*unit,true);
    const r=Math.min(len*.26,4*unit);
    pier(draw,a,u,r);pier(draw,b,[-u[0],-u[1]],r);
  }
}

export function chartBreach(draw:Brush,ring:Vec2[],ink:number){
  const core=polygonCentroid(ring);
  draw(ring,null,'#823d234a',ink*5);
  draw(ring,'#753f2c','#cf8752',ink*1.7);
  // The central subsidence has a closed scarp. Narrow faults have paired,
  // tapering walls. Preserve the full opening at intersections.
  if(ring.length%2===0){
    draw(ring.map(v=>mix(v,core,.2)),'#342e2a','#df9650',ink*.5);
    for(let i=1;i<ring.length;i+=2)draw([ring[i],mix(ring[i-1],core,.43),mix(ring[i],core,.25)],'#372925',undefined,0);
  }else{
    const n=(ring.length-1)/2;
    const inset=ring.slice(0,-1).map((p,i)=>mix(p,ring[2*n-i-1],i<n?.1:.23));
    draw(inset,'#322d2a',undefined,0);
    draw(inset.slice(n),null,'#edba76',ink*.52);
  }
}
