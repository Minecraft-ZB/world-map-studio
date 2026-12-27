import { wayfinding,type MetroLabel } from './metroLettering';
import { canopy,drawEstates,drawBerths,drawOutflow,drawFairway } from './metroDetail';
import { terrainTint } from './terrainTint';
import { drawAirport } from './airport';
import { infillRows, planMetroGarden } from '../../generators/city/metroInfill';
import type { StreetLayoutScene,Vec2 } from '../../schema';
import type { Brush } from './engraving';

const dot=([x,y]:Vec2,r:number,n=12):Vec2[]=>Array.from({length:n},(_,i)=>
  [x+r*Math.cos(i*Math.PI*2/n),y+r*Math.sin(i*Math.PI*2/n)]);
const shift=(poly:Vec2[],v:number):Vec2[]=>poly.map(([x,y])=>[x+v*.52,y+v]);
export const tramColors=['#0a897f','#127978','#168977'];
const tubes=['#b44769','#4968b3','#8c549b','#bb6235','#34854a','#6354a7'];

// A continuous casing and short white rail marks read as railway even when
// a 16 m corridor is thinner than a pixel. Keep phase across path vertices.
function railMarks(points:Vec2[],period:number){
  const marks:Vec2[]=[];
  let phase=0;
  for(let j=1;j<points.length;j++){
    const a=points[j-1],b=points[j],dx=b[0]-a[0],dy=b[1]-a[1],len=Math.hypot(dx,dy);
    const at=(t:number):Vec2=>[a[0]+dx*t/len,a[1]+dy*t/len];
    for(let t=-phase;t<len;t+=period){
      const end=Math.min(t+period*.56,len);
      if(end>0)marks.push(at(Math.max(0,t)),at(end));
    }
    phase=(phase+len)%period;
  }
  return marks;
}
const cache=new WeakMap<StreetLayoutScene['blocks'][number],{meters:number;detail:boolean;rows:ReturnType<typeof infillRows>}>();
const gardens=new WeakMap<Vec2[],ReturnType<typeof planMetroGarden>>();
const tones=['#c6d9b8','#cedfbf','#d8e4ca','#e0e7ce','#c8dab8'];

/** Cartographic hierarchy shared by the on-screen plan and the vector export. */
export function drawMetroPlan(draw:Brush,layout:StreetLayoutScene,
  label:MetroLabel,
  zoom:number,w:number,h:number,clip?:readonly number[],transparent=false,ctx?:CanvasRenderingContext2D){
  const visible=([x,y]:Vec2,r=45)=>!clip||
    (x>=clip[0]-r&&x<=clip[2]+r&&y>=clip[1]-r&&y<=clip[3]+r);
  const {streets,waterFeatures,blocks}=layout;
  const frame=layout.districtFrame,unit=frame?.zoom??1;
  const meters=layout.metersPerUnit??30;
  const px=1/Math.max(.2,zoom);
  const detail=zoom*unit>=2.1;
  const relief=layout.projection==='birdseye';
  const scale=Math.min(1.5,zoom**-.95);
  const resolution=px*meters;
  const near=resolution<13;
  if(!transparent){
    draw([[0,0],[w,0],[w,h],[0,h]],'#e0e8d3',undefined,0);
    if(layout.surveyedTerrain){
      for(const c of layout.surveyedTerrain){
        if(!c.isLand) continue;
        const color=/snow|ice|tundra/.test(c.biome)?'#eef0ea':/desert|arid/.test(c.biome)?'#eee6cd':
          c.elevation>.72?'#d7dbc7':/forest|wood|rain/.test(c.biome)?'#cae0be':'#dae6cd';
        draw(c.polygon,color,color,.65);
      }
      if(layout.surveyedRelief)terrainTint(draw,layout.surveyedRelief,layout.metersPerUnit??30,ctx);
      draw([[0,0],[w,0],[w,h],[0,h]],'#f2efde72',undefined,0);
      for(const level of layout.microContours??[])for(const path of level.polylines)
        draw(path,null,level.isIndex?'#85837252':'#7d847126',(level.isIndex?.79:.55)*px);
    }else for(let i=0;i<53;i++){
      const x=(w*(i*.618%1)-(frame?.origin[0]??0))*unit,y=(h*(i*.421%1)-(frame?.origin[1]??0))*unit,r=unit*h*(.035+.09*Math.abs(Math.sin(1+i*17)));
      if(!visible([x,y],r*2))continue;
      const grove:Vec2[]=Array.from({length:82},(_,j)=>{
        const a=Math.PI*j/41;
        const d=r*(1+.17*Math.cos(a*5+i)+.1*Math.sin(a*11+5*i)+.07*Math.sin(a*17+i));
        return [x+d*Math.cos(a),y+d*.62*Math.sin(a)+d*.18*Math.cos(a)];
      });
      draw(grove,tones[i%5],undefined,0);
    }
  }
  for(const water of waterFeatures){
    for(const bank of water.banks??[]){
      if(!visible(bank.walk[1],30*unit))continue;
      const marsh=bank.kind==='wetland',quay=bank.kind==='quay';
      const fill=marsh?'#b2d2a4':quay?'#d5e1c9':'#cde0b6';
      draw(bank.polygon,fill,fill,.28*px);
      if(detail){
        const [a,b,c,d]=bank.polygon;
        const seed=(a[0]/unit+(frame?.origin[0]??0))*.83;
        const count=Math.min(84,Math.ceil(Math.hypot(a[0]-b[0],a[1]-b[1])*meters/(marsh?8:19)));
        for(let i=0;i<count;i++){
          const v=(i+.5)/count,u=.16+.66*Math.abs(Math.sin(seed+i*2.3));
          if(Math.sin(i*.42+seed)<-.41)continue;
          const p:Vec2=[0,0];
          for(const k of [0,1])p[k]=(a[k]*(1-v)+b[k]*v)*(1-u)+(d[k]*(1-v)+c[k]*v)*u;
          const radius=Math.min(Math.hypot(a[0]-d[0],a[1]-d[1])*.18,(marsh?13:8)/meters);
          canopy(draw,...p,radius*(.65+.45*u),i%3===0);
        }
      }
      if(detail&&bank.kind!=='meadow')draw(bank.walk,null,quay?'#fffaf0':'#f7f2d5',Math.max(.55*px,4/meters));
    }
  }
  for(const water of waterFeatures){
    const sea=water.kind==='harbor';
    draw(water.polygon,sea?'#8dbed8':water.drainsTo?'#74bcd6':'#70b8d2',sea?'#6aaebe':undefined,sea?Math.max(.4*px,2/meters):0);
    if(water.tide){
      for(const shelf of water.tide.shelf){
        if(!visible(shelf[0],70*unit))continue;
        const [a,b,c,d]=shelf;
        const along=(u:Vec2,v:Vec2,t:number):Vec2=>[u[0]+t*(v[0]-u[0]),u[1]+t*(v[1]-u[1])];
        draw(shelf,'#9dd1dc','#9dd1dc',.63*px);
        draw([a,b,along(b,c,.74),along(a,d,.74)],'#a7d8dd','#a7d8dd',.6*px);
        draw([a,b,along(b,c,.4),along(a,d,.4)],'#b7dfde','#b7dfde',.55*px);
      }
      for(const {polygon,reeds,creeks} of water.tide.flats){
        if(!frame&&!visible(polygon[0],Math.max(240,4700/meters)))continue;
        draw(polygon,reeds?'#ccca98':'#e0d4ab','#e7dcb8',Math.max(.55*px,5/meters));
        if(reeds)draw(reeds,'#94bb90','#aabe8d',Math.max(.53*px,3/meters));
        for(const creek of creeks){
          draw(creek,null,'#86bdc5',Math.max(.54*px,5/meters));
          if(detail&&creek.length>6)draw(creek.slice(-6),null,'#86bdc5',Math.max(.59*px,10/meters));
        }
      }
    }
    // Leave outlets open. A line through the middle of a river reads as
    // a second route at overview scale.
    if(water.kind==='river'&&water.centerline&&water.riverWidths&&detail){
      const edge=water.polygon,n=water.centerline.length;
      if(edge.length>=n*2)for(const bank of [edge.slice(0,n),edge.slice(n,2*n)]){
        draw(bank,null,'#ddf4ed85',Math.max(.7*px,4/meters));
      }
    }
    for(const bar of water.sandbars??[])draw(bar,'#dbcfa8','#e9dfb5',Math.max(.28*px,2/meters));
    for(const pier of water.piers??[])draw(pier,'#c1cacf','#8899a3',.5);
  }
  for(const water of waterFeatures)if(water.drainsTo){
    const target=waterFeatures.find(f=>f.id===water.drainsTo);
    if(target?.kind==='harbor')drawOutflow(draw,water,target,meters);
  }
  for(const water of waterFeatures)if(water.drainsTo||water.kind==='river'){
    for(const deck of water.bridges??[]){
      if(!deck.length||!visible(deck.position,deck.length))continue;
      const [x,y]=deck.position,dx=deck.length*Math.cos(deck.angle)*.5,dy=deck.length*Math.sin(deck.angle)*.5;
      const path:Vec2[]=[[x-dx,y-dy],[x+dx,y+dy]];
      const deckWidth=Math.max(1.6*px,Math.min(deck.width,58/meters));
      draw(path,null,'#879397',deckWidth+.85*px);
      draw(path,null,'#f8f6ef',deckWidth);
    }
  }
  const lots=blocks.filter(b=>b.polygon.length&&visible(b.polygon[0],85*unit));
  for(const b of lots){
    const coverage=b.fabric?.coverage??1;
    const ground=b.kind==='plaza'?'#eadfcb':b.kind==='park'?'#b5dba9':b.kind==='workshop'?'#dce3e5':
      b.kind==='core'?'#dfe2e3':b.kind==='commercial'?'#efe5d7':b.riverFront?'#eeeae0':'#e8e6df';
    // Leave native land visible between hamlets, without a block-colour
    // rectangle around the last row of houses.
    const alpha=Math.max(0,Math.min(1,(coverage-.16)/.34));
    const fill=alpha===1?ground:ground+Math.round(alpha*255).toString(16).padStart(2,'0');
    if(alpha>.01)draw(b.polygon,fill,undefined,0);
    if(b.kind==='park'){
      let garden=gardens.get(b.polygon);
      if(!garden){
        garden=planMetroGarden(b.polygon,frame);
        if(!garden)continue;
        gardens.set(b.polygon,garden);
      }
      for(const {p,r} of garden.groves){
        draw(dot(p,r,10),r>.92*unit?'#80b889':'#90c58f',undefined,0);
        if(detail)for(let i=1;i<=14;i++){
          const s=r*Math.sqrt(i/16);
          draw(dot([p[0]+s*Math.cos(i*2.4),p[1]+s*Math.sin(i*2.4)],r*.18,7),i%2?'#71ae82':'#88c087',undefined,0);
        }
      }
      if(detail){
        for(const p of garden.fringe)draw(dot(p,Math.max(.73*px,6/meters),7),'#659f73',undefined,0);
        draw(garden.plaza,b.parkRole==='central'?'#e4dbb9':'#cbe195',undefined,0);
      }
      for(const path of garden.paths)draw(path,null,'#fff7df',Math.max(.8*px,6/meters));
    }
  }
  for(const lot of blocks){
    const site=lot.terminal;
    if(!site||site.quay.length<5)continue;
    if(site.fairway)drawFairway(draw,site.fairway,meters,px);
    draw(lot.polygon,'#c9cfd0','#939fa7',.6*px);
    draw(site.quay,'#a7b2bc','#5f7586',Math.max(.67*px,4/meters));
    draw(site.apron,'#cbd1ce',undefined,0);
    draw(site.breakwater,null,'#6e8993',Math.max(1.15*px,17/meters));
    draw(site.breakwater,null,'#dee1d6',Math.max(.52*px,10/meters));
    const tip=site.breakwater.at(-1);
    if(tip)draw(dot(tip,Math.max(1.9*px,12/meters)),'#bd5e45','#fffbea',.92*px);
    const colors=['#637e91','#ab7465','#809da1','#607789','#ba956e'];
    site.stacks.forEach((p,i)=>draw(p,colors[(i+Math.floor(i/3))%colors.length],undefined,0));
    // Orient cranes against the working face and preserve metric spacing.
    const [a,b]=site.quay.slice(3,5),c=site.quay[0];
    const span=Math.hypot(a[0]-b[0],a[1]-b[1]);
    if(span<1e-7)continue;
    const dx=(b[0]-a[0])/span,dy=(b[1]-a[1])/span;
    const side=Math.sign((c[1]-a[1])*dx-(c[0]-a[0])*dy);
    const at=(t:number,reach:number):Vec2=>[a[0]+dx*t*span-side*dy*reach/meters,a[1]+dy*t*span+side*dx*reach/meters];
    draw([at(0,12),at(1,12)],null,'#506877',Math.max(.68*px,5/meters));
    drawBerths(draw,at,span*meters,meters,px);
    const count=Math.min(80,Math.max(2,Math.floor(span*meters/122)));
    for(let i=0;i<count;i++){
      const u=(i+.5)/count;
      draw([at(u,-58),at(u,43)],null,'#465f72',Math.max(.91*px,11/meters));
      draw([at(u,-55),at(u,35)],null,'#f4b674',Math.max(.48*px,6/meters));
    }
  }
  for(const b of lots){
    if(!b.fabric)continue;
    let stored=cache.get(b);
    if(!stored||stored.detail!==detail||stored.meters!==meters){
      stored={meters,detail,rows:infillRows(b,meters,detail,unit)};
      cache.set(b,stored);
    }
    if(!stored.rows)continue;
    drawEstates(draw,b,stored.rows,meters,px,relief);
  }
  for(const st of streets){
    if(st.kind==='passage')draw(st.points,null,'#fff7df',Math.max(.52*px,st.width));
    if(st.kind!=='street'||(!frame&&!st.corridor&&!visible(st.points[0],85)))continue;
    const width=Math.min(st.width,22/meters);
    if(width*meters>=19)continue;
    if(st.corridor==='quay')draw(st.points,null,'#b2a999',Math.max(1.32*px,width*1.35));
    const minor=st.width*meters<11;
    if(minor&&zoom*unit<1.7)continue;
    if(!minor&&!st.corridor&&detail)draw(st.points,null,'#bcb5a796',Math.max(1.55*px,width*1.43));
    draw(st.points,null,minor?'#faf9f4c0':'#ffffff',Math.max((st.corridor==='quay'?1.4:minor?.53:1.3)*px,width*1.1));
  }
  const distributors=streets.filter(s=>s.kind==='street'&&s.width*meters>=19);
  for(const s of distributors)draw(s.points,null,'#aa9b82',Math.max(2.56*px,s.width*1.51));
  for(const s of distributors)draw(s.points,null,'#fff2c9',Math.max(1.61*px,s.width*1.2));
  // A continuous edge and two abutments make bridges legible over both
  // floodplain and water. Never draw a separate bridge in place of a street.
  for(const s of distributors){
    if(!(s.parentStreetId??s.id).startsWith('local-crossing-'))continue;
    const width=Math.max(2.8*px,s.width);
    draw(s.points,null,'#667c82',width+1.9*px);
    draw(s.points,null,'#ffe8aa',width);
    if(resolution<10){
      const [x,y]=s.points[0],[u,v]=s.points.at(-1)!;
      const d=Math.hypot(x-u,y-v);
      if(!d)continue;
      const nx=(v-y)/d,ny=(x-u)/d;
      for(const t of [.075,.925]){
        const p:Vec2=[x+(u-x)*t,y+(v-y)*t];
        for(const sign of [-1,1])draw(dot([p[0]+sign*nx*width*.55,p[1]+sign*ny*width*.55],
          Math.max(1.25*px,3.7/meters),6),'#536c75',undefined,0);
      }
    }
  }
  const houses=lots.flatMap(b=>b.buildings);
  for(const house of houses){
    const height=Math.min(13,(house.plot?.floors??1)*3.2/(layout.metersPerUnit??30));
    if(near)draw(shift(house.polygon,Math.min(height*.56,18/meters)),'#58636b40',undefined,0);
  }
  for(const house of houses){
    const poly=house.polygon;
    const rise=relief?Math.min(14,(house.plot?.floors??2)*3.2/(layout.metersPerUnit??30)):0;
    const roof=rise?shift(poly,-rise):poly;
    if(rise)for(let k=0;k<4;k++){
      const j=(k+1)%4;
      if(poly[j][0]-poly[k][0]<(poly[j][1]-poly[k][1])*.52)
        draw([poly[k],poly[j],roof[j],roof[k]],k%2?'#62727c':'#8495a3',undefined,0);
    }
    draw(roof,/^#[\da-f]{6}$/i.test(house.roofColor??'')?house.roofColor!:'#96a6ad',near?'#66758785':undefined,near?.56*px:0);
    if(near&&roof.length===4&&house.plot&&house.plot.floors>=4){
      const [a,b,c,d]=roof;
      const box=(s:number,t:number):Vec2=>[
        (a[0]*(1-s)+b[0]*s)*(1-t)+(d[0]*(1-s)+c[0]*s)*t,
        (a[1]*(1-s)+b[1]*s)*(1-t)+(d[1]*(1-s)+c[1]*s)*t];
      draw([box(.2,.26),box(.77,.26),box(.77,.61),box(.2,.61)],'#fffdf47a',undefined,0);
    }
  }
  // Width is physical throughout the atlas. The screen-space minimum keeps
  // distant links legible without multiplying the casing at close zoom.
  const roadWidth=(st:typeof streets[number])=>{
    const rail=st.kind==='rail',belt=st.corridor==='belt';
    return Math.max((rail?1.7:belt?3.4:2.65)*px,Math.min(st.width,(rail?22:belt?54:40)/meters));
  };
  const links=streets.filter(st=>st.kind==='arterial');
  for(const s of links)draw(s.points,null,'#fffef9',roadWidth(s)*1.42);
  for(const s of links)draw(s.points,null,s.corridor==='belt'?'#b78042':'#c59964',roadWidth(s)*1.14);
  for(const s of links)draw(s.points,null,s.corridor==='belt'?'#f2b457':'#ffda91',roadWidth(s)*.82);
  for(const s of links)if(s.corridor==='belt'&&detail)draw(s.points,null,'#fff4d9',roadWidth(s)*.16);
  for(const s of streets){
    if(s.kind!=='rail'||s.railService==='tram'||s.railService==='metro')continue;
    const width=Math.max(2.65*px,roadWidth(s));
    draw(s.points,null,'#fffef7',width+1.5*px);
    draw(s.points,null,s.railService==='commuter'?'#245776':'#455664',width);
    draw(railMarks(s.points,Math.max(12*px,width*3.9)),null,'#fffefa',width*.5,true);
  }
  for(const yard of layout.stationYards??[]){
    draw(yard.site,'#c7cfd3','#8091a0',.75*px);
    for(const track of yard.tracks)draw(track,null,'#3e5261',Math.max(.77*px,1.8/meters));
    for(const p of yard.platforms)draw(p,'#faf8f2','#7b8a95',.39*px);
    draw(yard.hall,'#425c71','#ffffff',.95*px);
    draw(yard.forecourt,'#efe0c9',undefined,0);
    if(yard.planId&&near){
      const [a,b,,d]=yard.site;
      const p=(u:number,v:number):Vec2=>[a[0]+(b[0]-a[0])*u+(d[0]-a[0])*v,a[1]+(b[1]-a[1])*u+(d[1]-a[1])*v];
      const panel=(u:number,v:number,s:number,t:number,fill:string)=>draw([p(u,v),p(s,v),p(s,t),p(u,t)],fill,undefined,0);
      panel(.29,.676,.71,.805,'#87a4b6');
      for(let i=0;i<8;i++)panel(.31+i*.049,.692,.344+i*.049,.786,'#c8e2e9');
      for(const v of [.323,.435,.55])panel(.25,v,.75,v+.012,'#91a8b9');
      for(const side of [.15,.61]){
        panel(side,.87,side+.24,.956,'#cadcbf');
        for(let i=0;i<6;i++)canopy(draw,...p(side+.019+i*.04,.91),4.8/meters,i%2===0);
      }
    }
  }
  const services=streets.filter(s=>s.kind==='rail'&&s.stops?.length);
  const colorFor=(s:typeof services[number])=>{
    const i=Number(s.serviceCode?.slice(1))||1;
    return s.railService==='metro'?tubes[(i-1)%tubes.length]:s.railService==='tram'?tramColors[(i-1)%3]:'#245776';
  };
  for(const s of streets){
    if(s.railService!=='metro'&&s.railService!=='tram')continue;
    const metro=s.railService==='metro',width=Math.max((metro?2.55:1.65)*px,(metro?4:5)/meters);
    draw(s.points,null,'#fffef9',width+1.6*px);
    draw(s.points,null,colorFor(s),width);
  }
  const transfers=new Map<string,Vec2>();
  for(const s of services){
    const color=colorFor(s),local=s.railService==='tram';
    for(const p of s.stops!){
      if(!visible(p,8*px))continue;
      if(s.transfers?.some(q=>Math.hypot(q[0]-p[0],q[1]-p[1])<.0001)){
        transfers.set(p.map(n=>n.toFixed(4)).join(),p);continue;
      }
      const end=p===s.stops?.[0]||p===s.stops?.at(-1);
      if(!end&&resolution>(local?60:152))continue;
      const r=Math.max((end?3.55:local?2.05:2.7)*px,(local?3:5)/meters);
      draw(dot(p,r),'#ffffff',color,Math.max(1.38*px,1.75/meters));
      if(end)draw(dot(p,r*.45),color,undefined,0);
    }
  }
  if(detail)for(const tree of layout.trees??[]){
    if(!visible(tree.position,tree.radius+px))continue;
    if(tree.kind==='grove'){
      const [x,y]=tree.position,r=tree.radius;
      draw(dot(tree.position,r,11),'#b4d2a4',undefined,0);
      for(let i=0;i<(near?8:3);i++){
        const a=(i+r*meters)*2.4,d=r*(.19+.52*(i%4)/3);
        canopy(draw,x+d*Math.cos(a),y+d*Math.sin(a),r*(near?.27:.32),i%3===0);
      }
      continue;
    }
    draw(dot(tree.position,Math.max(.79*px,tree.radius),7),tree.radius*meters>4.5?'#548f70':'#75a97b',undefined,0);
  }
  const seen:Vec2[]=[];
  for(const airport of layout.airports??[]){
    const pos=drawAirport(draw,airport,meters,px);
    if(resolution>23)draw(dot(pos,4.5*scale),'#265a88','#fff',1.35*scale);
    const title:Vec2=[pos[0],pos[1]+(resolution>23?18*scale:0)];
    label(title,airport.name,15*scale,'#204265');
    seen.push(title);
  }
  for(const yard of [...layout.stationYards??[]].sort((a,b)=>Number(!!b.planId)-Number(!!a.planId))){
    if(!detail&&!yard.planId)continue;
    const [x,y]=yard.planId?[(yard.hall[0][0]+yard.hall[2][0])/2,(yard.hall[0][1]+yard.hall[2][1])/2]:yard.hall[0],size=(yard.planId?16:11.5)*scale;
    const pos:Vec2=[x,y+(yard.planId? (near?0:-size*1.12):size*2.05)];
    if(seen.some(q=>Math.hypot(q[0]-x,q[1]-pos[1])<size*4))continue;
    if(!yard.planId&&layout.metropolis?.hubs.some(p=>Math.hypot(p[0]-x,p[1]-pos[1])<size*4))continue;
    if(yard.planId&&!near)draw(dot([x,y],4.6*scale),'#31546a','#fff',1.45*scale);
    seen.push(pos);
    label(pos,yard.planId&&yard.name?yard.name:'铁路站',size,'#274355');
  }
  for(const p of transfers.values()){
    draw(dot(p,6.1*px,20),'#ffffff','#ffffff',2.2*px);
    draw(dot(p,5.6*px,20),'#ffffff','#1f374a',1.9*px);
    draw(dot(p,2*px),'#1f374a',undefined,0);
  }
  for(const [i,p] of (layout.metropolis?.hubs??[]).entries()){
    if(transfers.has(p.map(n=>n.toFixed(4)).join()))continue;
    const r=(i?4.4:6.3)*scale;
    draw(dot(p,r),'#ffffff','#25415a',1.7*scale);
    draw(dot(p,r*.55),'#25415a',undefined,0);
  }
  for(const item of [...(layout.districtLabels??[])].sort((a,b)=>Number(a.kind==='park')-Number(b.kind==='park'))){
    const [x,y]=item.position;
    const park=item.kind==='park';
    if((park||item.planId)&&!detail)continue;
    const size=(park?13:x===layout.coreCenter?.[0]&&y===layout.coreCenter?.[1]?21:16)*scale;
    const pos:Vec2=[x,park?y:y-size*1.35];
    if(park&&layout.metropolis?.hubs.some(h=>Math.hypot(x-h[0],y-h[1])<size*3))continue;
    if(seen.some(q=>Math.abs(q[0]-x)<size*6.5&&Math.abs(q[1]-pos[1])<size*1.6))continue;
    seen.push(pos);
    label(pos,item.name,size,park?'#28633f':'#253e56');
  }
  // Repeat line codes sparingly and keep the station and neighbourhood
  // labels ahead of wayfinding in both the canvas and the vector export.
  for(const s of services){
    if(!s.serviceCode)continue;
    const color=colorFor(s);
    let last:Vec2|undefined;
    for(const p of s.stops!){
      if(!visible(p,10*px)||last&&Math.hypot(p[0]-last[0],p[1]-last[1])<430*px)continue;
      if(s.transfers?.some(t=>Math.hypot(t[0]-p[0],t[1]-p[1])<8*px))continue;
      const pos:Vec2=[p[0]+12*px,p[1]-12*px];
      if(seen.some(q=>Math.abs(q[0]-pos[0])<64*px&&Math.abs(q[1]-pos[1])<30*px))continue;
      label(pos,s.serviceCode,11.5*px,color,0,'#ffffff');
      seen.push(pos);last=p;
    }
  }
  if(detail)wayfinding(layout,label,px,seen,visible);
}
