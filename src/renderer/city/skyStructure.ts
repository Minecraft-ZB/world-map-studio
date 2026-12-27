import { causeways,chartBreach,deckGround,deckRoads } from './skyChart';
import { compoundForm,surveyWings } from '../../generators/city/skyCompounds';
import type { IslandBody, StreetLayoutScene, Vec2 } from '../../schema';
import { polygonCentroid } from '../../engine/geometry';
import type { Brush } from './engraving';

export type DeckProjection=(point:Vec2,height?:number)=>Vec2;
export type DeckStyle={stone:string;land:string;ward:string;roof:string};
export const stonework:DeckStyle[]=[
  {stone:'#495954',land:'#a4ad88',ward:'#d2c29f',roof:'#685d4b'},
  {stone:'#396662',land:'#7ca9a0',ward:'#abc8b5',roof:'#375f62'},
  {stone:'#935a37',land:'#cb935e',ward:'#e5c491',roof:'#895c42'},
];
function mid(a:Vec2,b:Vec2,t=.5):Vec2{return [a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t];}
function shrink(points:Vec2[],t:number){
  const c=polygonCentroid(points);
  return points.map(p=>mid(p,c,t));
}
function sides(draw:Brush,top:Vec2[],base:Vec2[],stone:string){
  for(let i=1;i<top.length;i++){
    const a=top[i-1],b=top[i];
    if(b[0]>=a[0])continue;
    draw([a,b,base[i],base[i-1]],stone,'#303c3c',.3);
    draw([a,b,base[i-1]],i%3===0?'#fff4c535':'#10161c36',undefined,0);
  }
}

/** One projection per physical body. Plan and axonometric views consume
 * the same footprints, damaged streets, piers and lift locations. */
export function drawDeckBody(draw:Brush,l:StreetLayoutScene,b:IslandBody,project:DeckProjection,
  style:DeckStyle,scale:number,oblique:boolean,selected=false,zoom=0,clip?:readonly number[]){
  const m=l.metersPerUnit??1;
  const main=b.id==='base';
  const own=(id?:string)=>(id??'base')===b.id;
  const xy=(p:Vec2)=>project(p);
  const edge=b.rim.map(xy);
  if(!edge.length)return;
  const thick=b.thicknessM/m;
  const floor=b.rim.map((p,i)=>project(p,-thick*(.64+.42*Math.sin(11*i)**2)));
  if(oblique){
    const c=polygonCentroid(edge);
    const bottom=floor.map((p,i):Vec2=>[p[0]+(c[0]-p[0])*(.08+.08*Math.sin(i*5)),p[1]+Math.abs(p[1]-edge[i][1])*.6]);
    sides(draw,bottom.map((p,i)=>mid(edge[i],p,.45)),bottom,'#253e42');
    sides(draw,edge,floor,style.stone);
  }else if(l.structure?.phase!=='whole'||!l.structure.abutments?.length){
    const drop=Math.max(3,Math.min(14,thick*.54));
    draw(edge.map(([x,y])=>[x+drop*.82,y+drop*1.46]),'#1a414c42',undefined,0);
    sides(draw,edge,edge.map(([x,y],i)=>[x,y+drop*(.82+.22*Math.sin(7*i))]),style.stone);
  }
  draw(edge,style.land,selected?'#fcd38c':style.stone,oblique?1.6:1.2);
  for(const block of l.blocks){
    if(!own(block.partId))continue;
    const ground=block.polygon.map(xy);
    deckGround(draw,block,ground,style.ward,oblique);
  }
  for(const block of l.blocks){
    if(!own(block.partId))continue;
    for(const h of block.buildings){
      if(clip&&h.polygon.length){
        const [x,y]=h.polygon[0],margin=(h.plot?.frontageMeters??0)*3/m+16;
        if(x<clip[0]-margin||y<clip[1]-margin||x>clip[2]+margin||y>clip[3]+margin)continue;
      }
      if(zoom>=4.5 && (h.plot?.frontageMeters??0)>48){
        draw(h.polygon.map(xy),'#fff0ca47',undefined,0);
        for(const wing of surveyWings(h,m)){
          const base=wing.polygon.map(xy);
          const strength=wing.integrity;
          if(strength<=.2){
            draw(base,'#6254433b','#705a49',.028);
            draw([base[0],mid(base[0],base[1],.66),mid(base[3],base[2],.19),base[3]],'#7c6752',undefined,0);
            draw([base[2],mid(base[1],base[2],.4),mid(base[3],base[2],.7)],'#5e5043',undefined,0);
          }else{
            const roof=oblique?wing.polygon.map(p=>project(p,wing.floors*strength*3.5/m)):base;
            if(oblique)sides(draw,roof,base,'#c6a57d');
            draw(roof,strength<.42?'#926f50':wing.roof==='gable'?'#a46740':style.roof,'#433e32',.03);
            if(wing.roof==='terrace')draw(shrink(roof,.35),style.ward,'#554c42',.04);
            else draw([roof[0],roof[1],mid(roof[1],roof[2]),mid(roof[0],roof[3])],'#ffeacb7d',undefined,0);
            if(strength<.54)draw([roof[1],mid(roof[0],roof[2]),roof[2]],'#413932bd',undefined,0);
          }
        }
        continue;
      }
      const integrity=h.integrity??1;
      const base=h.polygon.map(xy);
      if(integrity<=.2){
        draw(base,'#7a675140','#59483f',oblique?.27:.2);
        if(base.length>=4)draw([base[0],mid(base[1],base[2],.14),mid(base[3],base[2],.45)],'#60483e87',undefined,0);
        continue;
      }
      const height=integrity*((h.plot?.floors??2)*4+3)/m;
      const roof=oblique?h.polygon.map(p=>project(p,height)):base;
      if(oblique)sides(draw,roof,base,'#463f32');
      const material=h.kind==='workshop'?'#804939':h.kind==='dock'?'#2f5f61':h.kind==='core'?'#455751':
        h.kind==='commercial'?'#994f2c':h.roofForm==='gable'?'#956345':style.roof;
      draw(roof,integrity<.38?'#866044':material,'#423829',oblique?0:.17);
      if(roof.length===5&&(scale>1.2||!oblique)){
        const a=mid(roof[0],roof[3]),d=mid(roof[1],roof[2]);
        const size=(h.plot?.frontageMeters??0)/m*zoom;
        const form=size>=7&&(h.plot?.frontageMeters??0)>48?compoundForm(h):undefined;
        if(form==='hall'||form==='court'){
          draw(shrink(roof,.34),style.ward,'#554c42',.08);
          if(form==='hall')draw(shrink(roof,.68),material,'#554c42',.08);
          draw([mid(roof[0],roof[1]),mid(mid(roof[0],roof[1]),mid(roof[3],roof[2]),.22)],null,style.ward,.5);
        }else if(form){
          const lines:Vec2[]=[];
          for(const v of form==='shed'?[.34,.67]:[.25,.5,.75]){
            lines.push(mid(roof[0],roof[3],v),mid(roof[1],roof[2],v));
          }
          draw(lines,null,'#ffe6b696',Math.max(.13,.68/zoom),true);
          draw([mid(roof[0],roof[1]),mid(roof[3],roof[2])],null,style.ward,.34);
        }else if(h.roofForm==='terrace')draw(shrink(roof,.31),style.ward,'#554c42',.08);
        else draw([roof[0],roof[1],d,a],'#ffedc772',undefined,0);
        if(integrity<.56)draw([roof[1],mid(a,d),roof[2]],'#534333',undefined,0);
      }
    }
  }
  deckRoads(draw,l,b,xy,scale,zoom,!!zoom||scale>.72);
  for(const yard of l.stationYards??[])if(own(yard.partId)){
    draw(yard.site.map(xy),style.ward,style.stone,.12);
    for(const track of yard.tracks)draw(track.map(xy),null,style.stone,.09);
    for(const p of yard.platforms)draw(p.map(xy),'#e6dcbd',undefined,0);
    draw(yard.hall.map(xy),'#80644f',style.stone,.18);
  }
  for(const lm of l.landmarks??[]){
    if(!own(lm.partId))continue;
    const integrity=lm.integrity??1;
    const h=(lm.heightM??16)/m*(.28+.72*integrity);
    const ground=lm.footprint.map(xy);
    if(!ground.length)continue;
    draw(ground,'#fff0c6','#69573b',.5);
    const tower=lm.form==='tower',seal=lm.form==='seal',shrine=lm.form==='sanctuary';
    const pillars=tower||shrine||lm.form==='citadel';
    const pill=(ring:Vec2[],height:number)=>{
      const top=ring.map(p=>project(p,height));
      if(oblique)sides(draw,top,ring.map(xy),style.stone);
      draw(top,seal?'#1d6a67':tower?'#428b90':'#bb7042','#4e3926',.55);
      draw(shrink(top,.38),seal?'#a4fff3':'#f5ce85','#6a4528',.39);
    };
    const compound=lm.footprint.length>=4&&lm.form==='citadel';
    if(compound){
      const [a,z,,d]=lm.footprint;
      const at=(x:number,y:number):Vec2=>[a[0]+(z[0]-a[0])*x+(d[0]-a[0])*y,a[1]+(z[1]-a[1])*x+(d[1]-a[1])*y];
      const wing=(x:number,y:number,u:number,v:number)=>pill([at(x,y),at(u,y),at(u,v),at(x,v),at(x,y)],h*.36);
      wing(.1,.08,.91,.21);wing(.09,.21,.2,.84);wing(.8,.21,.91,.84);
      wing(.1,.81,.4,.92);wing(.6,.81,.9,.92);
    }
    pill(shrink(lm.footprint,compound?.63:pillars?.47:.2),h);
    if(pillars)for(const [i,v] of lm.footprint.slice(0,4).entries()){
      const p=mid(v,lm.position,.28);
      pill(lm.footprint.map(q=>[p[0]+(q[0]-lm.position[0])*.208,p[1]+(q[1]-lm.position[1])*.208]),h*(i%2?.6:.42));
    }
  }
  if(main)for(const crack of l.structure?.breaches??[])chartBreach(draw,crack.map(xy),zoom?Math.min(1.4,1/zoom):.6);
  draw(edge,null,selected?'#ffd898':oblique?'#fff0bd':'#525f50',selected?1.65:.87);
}

export function drawDeckPlan(draw:Brush,l:StreetLayoutScene,label:(p:Vec2,name:string,size:number,color:string)=>void,
  zoom:number,w:number,h:number,clip?:readonly number[]){
  draw([[0,0],[w,0],[w,h],[0,h]],'#acc9cb',undefined,0);
  const center=l.coreCenter??[w*.5,h*.5];
  if(l.island?.storm){
    for(let i=0;i<34;i++){
      const theta=i*2.399;
      const radius=.31+(i%9)*.024;
      const strands:Vec2[]=Array.from({length:65},(_,j)=>{
        const a=theta+j*.024,x=radius+j*.00072+.009*Math.sin(4*a+theta);
        return [center[0]+Math.cos(a)*w*x,center[1]+Math.sin(a)*h*x*.97];
      });
      draw(strands,null,i%3?'#faffed55':'#faffed3d',i%3?.92:5);
    }
  }
  const lower=l.tierMeta?.lowerTierShadowRing;
  if(lower)draw(lower,'#9bb1b146','#809f9d',1);
  const level=l.tierMeta?.zIndex??0;
  const style=stonework[Math.abs(level)%stonework.length];
  const raised=l.projection==='birdseye';
  const project:DeckProjection=([x,y],height=0)=>raised?[x-height*.22,y-height]:[x,y];
  for(const body of l.structure!.bodies)drawDeckBody(draw,l,body,project,style,1,raised,false,zoom,clip);
  const unit=Math.min(3.4,Math.max(.14,1/zoom));
  causeways(draw,l,unit);
  const taken:{p:Vec2;width:number}[]=[];
  for(const pair of l.structure!.abutments??[])if(l.structure!.phase!=='whole'){
    taken.push({p:pair.inner,width:10*unit},{p:pair.outer,width:10*unit});
  }
  const place=(p:Vec2,text:string,size:number,color:string)=>{
    const width=(text.length+1)*size;
    let a=p;
    for(let i=0;i<10;i++){
      a=[p[0],p[1]+(i%2?-1:1)*Math.ceil(i/2)*size*1.6];
      if(!taken.some(b=>Math.abs(a[0]-b.p[0])<(b.width+width)/2 && Math.abs(a[1]-b.p[1])<size*1.5))break;
    }
    taken.push({p:a,width});
    if(a[1]!==p[1])draw([p,a],null,color,unit*.6);
    label(a,text,size,color);
  };

  if(zoom>=.5)for(const m of l.landmarks??[])place([m.position[0],Math.max(...m.footprint.map(p=>p[1]))+10*unit],m.name,14*unit,'#69380f');
  for(const link of l.verticalLinks??[]){
    const [x,y]=link.position,r=6*unit;
    draw([[x,y-r],[x+r,y],[x,y+r],[x-r,y],[x,y-r]],'#26575a','#fff5da',unit*1.7);
    if(zoom>=.5)place([x,y+15*unit],link.label??'升降井',11*unit,'#103f41');
  }
  for(const d of l.districtLabels??[]){
    const outer=d.partId&&d.partId!=='base';
    if(!outer&&zoom<.62)continue;
    const b=outer&&l.structure!.bodies.find(part=>part.id===d.partId);
    const index=d.partId?.split('-')[1];
    let p=d.position;
    if(b&&l.structure!.phase==='aloft'&&zoom<1.76){
      const lift=b.rim.map(pt=>pt[1]);
      const y=p[1]>center[1]?Math.max(...lift)+12*unit:Math.min(...lift)-12*unit;
      const offset:Vec2=[p[0],y];
      const half=(zoom<.5?10:60)*unit;
      const excess=Math.max(0,half-p[0],p[0]+half-w);
      offset[0]+=p[0]>center[0]?-excess:excess;
      draw([p,offset],null,'#3c5352',unit*.8);
      p=offset;
    }
    place(p,outer&&zoom<.5&&index?index:d.name,(outer?13:12)*unit,outer?'#163d3c':'#664729');
  }
}
