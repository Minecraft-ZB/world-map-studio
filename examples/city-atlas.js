// This gallery is a consumer of the public SDK. No map data is pre-rendered.
import {
  generateDocument, generateSettlementStreetMap, createAtlasManifest, materializeChildNode,
  getThemeTokens, buildRenderScene, renderStreetLayoutToContext, renderSceneToContext,
  createWorldMapClient, normalizeCityBlueprintSpec, serializeDocument, synthesizeFineUrbanBuildings,
} from '../src/sdk';

const seed='emerald-crown-108';
const entries=[
  ['organic_medieval','中世纪旧城','曲巷与沿街联排住宅','none',2,'tavern','橡木酒馆','M3 20V9l5-4 5 4v11H3zm10-8 4-3 4 3v8h-8M7 20v-5h3v5m6-3v-3h2v3M3 10h10'],
  ['imperial_grid','中轴皇城','中轴、坊市与内外宫墙','moat_ring',2,'palace','承天殿','M2 20h20M5 18v-7m14 7v-7M2 10q8-1 10-7 2 6 10 7H2Zm7 10v-7h6v7M4 5h16'],
  ['river_metropolis','两岸都会','河心岛、跨河桥与两岸街市','river_island',2,'library','河畔藏书馆','M2 12v-2q10-9 20 0v2H2zm4 0v4m12-4v4M2 18q2-2 5 0t5 0 5 0 5 0M6 8V4m12 4V4'],
  ['crescent_harbor','海湾港城','码头、滨海仓库与城墙','coastal_harbor',1,'market','海关集市','M12 3v12h8L12 3Zm-2 3-6 9h6V6ZM2 17h20l-3 4H5Z'],
  ['canal_venice','运河水城','水巷、石桥与内院花园','canal_network',0,'library','桥畔书院','M2 13V6l4-3 4 3v7m4 0V7l4-3 4 3v6M2 16q2-2 5 0t5 0 5 0 5 0M2 20q2-2 5 0t5 0 5 0 5 0M6 9v2m12-2v2'],
  ['haussmann_baroque','林荫大道','放射大道、街角公寓与内庭','through_river',0,'cathedral','圣光礼堂','M12 2v6m0 8v6M2 12h6m8 0h6M5 5l4 4m6 6 4 4M5 19l4-4m6-6 4-4M8 12a4 4 0 1 0 8 0 4 4 0 1 0-8 0'],
  ['japanese_castletown','日式城下町','护城河、町屋与寺院林地','moat_ring',2,'guardhouse','城门卫所','M3 20h18M6 20v-5m12 5v-5M3 15h18l-5-4H8ZM8 11V8m8 3V8M5 8h14l-7-5Zm7-5V1m-2 19v-3h4v3'],
  ['soviet_mikrorayon','大街坊住宅','板楼组团与共享绿地','none',0,'hospital','社区医院','M3 21V8h8v13H3Zm8 0V3h10v18H11ZM6 11h2m-2 4h2m6-8h4m-4 4h4m-4 4h4'],
  ['modern_metropolis','现代高层区','商务楼群、城市广场与公园','through_river',0,'market','都会商场','M2 21h20M4 21V10h5v11M9 21V6l7-3v18m0-9h4v9M12 9h1m-1 4h1m-1 4h1'],
].map(([id,name,description,water,walls,category,landmark,icon])=>({id,name,description,water,walls,category,landmark,icon}));
const variants={
  canal_venice:[['jiangnan_watertown','江南水乡'],['amsterdam_ring','同心环渠'],['default','泻湖水巷']],
  japanese_castletown:[['edo_spiral','江户式螺旋'],['kyoto_basin','京都盆地']],
  modern_metropolis:[['riverbend_cbd','河湾商务区'],['manhattan_cliff','高层街墙'],['cellular_squares','广场街坊']],
};
const $=s=>document.querySelector(s);
const canvas=$('canvas'), pen=canvas.getContext('2d'), select=$('#variant'), target=$('#target');
const notice=$('output'),catalog=$('#catalog'),levels=$('#levels');
const glyph=d=>'<svg aria-hidden="true" viewBox="0 0 24 24"><path d="'+d+'"/></svg>';
let entry, level=0, city, active, focus, indoor, client, generation=0, pendingFrame=0;
let w=1,h=1,dpr=1,zoom=1,center=[800,500],drag;
function press(b,v){b.setAttribute('aria-pressed',String(v));}
function makeButton(parent,text,action){
  const b=document.createElement('button');
  b.textContent=text;
  b.onclick=action;
  parent.append(b);
  return b;
}
entries.forEach((e,i)=>{
  const button=makeButton(catalog,e.name,()=>choose(e));
  button.insertAdjacentHTML('afterbegin',glyph(e.icon));
  button.insertAdjacentHTML('beforeend','<span>'+String(i+1).padStart(2,'0')+'</span>');
});
$('#terrain').onclick=()=>choose(null);
function choose(e) {
  const resetting=entry!==e;
  entry=e;
  level=e?0:1;
  press($('#terrain'),!e);
  [...catalog.children].forEach((b,i)=>press(b,e===entries[i]));
  if (matchMedia('(max-width: 800px)').matches) {
    (e ? catalog.children[entries.indexOf(e)] : $('#terrain')).scrollIntoView({block:'nearest',inline:'center'});
  }
  $('#name').textContent=e?.name??'世界地形';
  $('#subtitle').textContent=e?.description??'同一地形下的浅海、山地降水和河网';
  if(resetting) {
    const styles=variants[e?.id]??[];
    select.replaceChildren(...styles.map(([v,t])=>new Option(t,v)));
    select.hidden=!styles.length;
  }
  levels.replaceChildren();
  (entry?['全城','街区','建筑','室内']:['经典水系','地形与融雪']).forEach((label,i)=>{
    makeButton(levels,label,()=>{if(!entry){level=i;generate();}else view(i);});
  });
  history.replaceState(null,'','#'+(e?.id??'terrain'));
  generate();
}
select.onchange=()=>generate();
function busy(text) {
  notice.textContent=text;
  notice.hidden=!text;
  for(const b of [...levels.children,$('#editor'),$('#export')]) b.disabled=!!text;
}
function createCity(e) {
  const cityBlueprint=normalizeCityBlueprintSpec({
    title:e.name,urbanPattern:true,morphology:e.id,morphologySubtype:select.value||undefined,
    settlementKind:e.id==='crescent_harbor'?'port':'capital',cityModel:'historic',cityScale:'grand_city',
    prosperity:'bustling',stackMode:'single',wallRings:e.walls,waterFeatureMode:e.water,
    tiers:[{id:'surface',label:'城区',shortCode:'1F',role:'outer',zIndex:0,radiusRatio:1}],
    landmarks:[{id:'gallery-lm',tierId:'surface',category:e.category,name:e.landmark,districtHint:'core',size:'large'}],
    namedStreets:[],
  });
  return generateSettlementStreetMap({seed,title:e.name,scaleKind:'settlement',cityBlueprint,
    settlementKind:cityBlueprint.settlementKind,childBounds:{width:1600,height:1000},themeId: ['modern_metropolis','soviet_mikrorayon'].includes(e.id)?'modern-atlas':'parchment-fantasy'});
}
// The city limits are rarely centred on the page, especially at a harbour.
function urbanBounds(layout) {
  let left=Infinity,top=Infinity,right=-Infinity,bottom=-Infinity;
  function extend(points) {
    for(const [x,y] of points??[]) {
      left=Math.min(left,x); top=Math.min(top,y);
      right=Math.max(right,x); bottom=Math.max(bottom,y);
    }
  }
  for(const b of layout.blocks) if(b.kind!=='farm') extend(b.polygon);
  for(const wall of layout.walls??[layout.wall]) extend(wall?.moatOuterRing??wall?.outerRing);
  for(const f of layout.waterFeatures) for(const pier of f.piers??[]) extend(pier);
  return left<right && top<bottom ? {x:(left+right)/2,y:(top+bottom)/2,width:right-left,height:bottom-top} : null;
}
function prepare(doc) {
  const scene=buildRenderScene(doc);
  const layout=scene.streetLayout;
  const m=doc.coordinateSystem.scale;
  return {doc,scene,layout,mpu:m.unitsPerLogicalUnit*(m.units==='km'?1000:1),theme:getThemeTokens(doc.view.themeId)};
}
function generate(){
  const id=++generation;
  target.hidden=true;
  busy('正在生成'+(entry?.name??'世界地形')+'…');
  requestAnimationFrame(()=>requestAnimationFrame(()=>{
    if(generation!==id)return;
    try{
      const doc=entry?createCity(entry):generateDocument(seed,{
        hydrologyModel:level?'relief':'classic',cellCount:5200,template:'single-continent',realmCount:4,settlementDensity:.32,
      },{themeId:'modern-atlas',title:'山海水系'});
      city=prepare(doc);
      indoor=null;
      focus=entry?city.scene.settlements.find(s=>s.name===entry.landmark):null;
      if(entry){
        city.bounds=urbanBounds(city.layout);
        city.buildings=synthesizeFineUrbanBuildings(city.layout).buildings;
        const key=city.layout.landmarks?.find(l=>l.name===entry.landmark);
        if(!focus&&key)focus={position:key.position,id:key.entityId,name:key.name};
        levels.lastElementChild.hidden=!focus;
      }
      view(level);
      busy('');
    }catch(error){console.error(error);busy('生成失败，请选择其他构型重试');}
  }));
}
function view(i){
  if(!city)return;
  level=i;
  if(entry&&i===3){
    if(!indoor){
      const child=materializeChildNode(createAtlasManifest(city.doc),city.doc,city.scene,{
        anchorRef:{layer:'settlements',entityId:focus.id,position:focus.position},
        title:focus.name,scaleKind:'interior',
      });
      indoor=prepare(child.document);
    }
    active=indoor;
  }else active=city;
  [...levels.children].forEach((b,j)=>press(b,i===j));
  target.hidden=!entry||!focus;
  if(!target.hidden){
    target.innerHTML=glyph('M20 10c0 6-8 12-8 12S4 16 4 10a8 8 0 1 1 16 0M9 10a3 3 0 1 0 6 0 3 3 0 1 0-6 0');
    target.append(document.createTextNode(i===3?'返回'+focus.name+'外观':'进入'+focus.name));
    target.insertAdjacentHTML('beforeend',glyph('m9 6 6 6-6 6'));
    target.onclick=()=>view(i===3?2:3);
  }
  const {layout:l,scene:s}=active,plan=l?.interiorPlan;
  const metrics=plan?[['房间',plan.rooms.length],['门窗',plan.openings.length],['家具',plan.furniture.length]]:
    entry?[['街段',l.streets.length],['地块',l.blocks.length],['建筑',city.buildings.length]]:
    [['地形单元',s.cells.length],['河流',s.rivers.length],['湖泊',s.lakes.length]];
  $('#stats').innerHTML=metrics.map(([key,n])=>'<span>'+key+' <b>'+n.toLocaleString('zh-CN')+'</b></span>').join('');
  resetView();
}
function resetView(){
  if(!active)return;
  const point=focus?.position??city.layout?.coreCenter??[800,500];
  const near=entry&&(level===1||level===2);
  zoom=near?(level===1?2.75:7.5):1;
  center=near?[...point]:[active.scene.width/2,active.scene.height/2];
  if(!near && active.bounds) {
    const k=ratio();
    const clamp=(p,span,limit)=>span>=limit?limit/2:Math.min(limit-span/2,Math.max(span/2,p));
    center=[clamp(active.bounds.x,w/k,active.scene.width),clamp(active.bounds.y,h/k,active.scene.height)];
  }
  paint();
}
function ratio(){
  const {width,height}=active.scene;
  const fit=Math.min(w/width,h/height);
  if(!active.layout)return fit*.97;
  if(active.layout.interiorPlan)return fit*.95;
  if(!active.bounds || level!==0)return fit*(w<h ? 1.27 : 1.13);
  const limit=Math.min(w*.92/active.bounds.width,h*.91/active.bounds.height);
  return Math.min(fit*1.33,limit);
}
function draw(){
  pendingFrame=0;
  if(!active||!w||!h)return;
  const {scene,theme,layout,mpu}=active;
  const scale=ratio()*zoom,tx=w*.5-center[0]*scale,ty=h*.5-center[1]*scale;
  pen.setTransform(dpr,0,0,dpr,0,0);
  pen.fillStyle=layout?'#e9dfc9':'#a9d9e4';
  pen.fillRect(0,0,w,h);
  pen.save();
  if(layout){
    pen.translate(tx,ty);
    pen.scale(scale,scale);
    renderStreetLayoutToContext(pen,layout,theme,{
      sceneWidth:scene.width,sceneHeight:scene.height,viewportScale:scale,scaleComp:Math.min(1.5,1/scale),
      clipBounds:[-tx/scale,-ty/scale,(w-tx)/scale,(h-ty)/scale],showGrid:false,
    });
  }else{
    renderSceneToContext(pen,scene,theme,{
      viewport:{scale,tx,ty,viewportWidth:w,viewportHeight:h},devicePixelRatio:dpr,
      visibility:{realms:false,provinces:false,settlements:false,routes:false,labels:false,annotations:false,contours:true},
    });
  }
  pen.restore();
  const raw=(w>640?102:54)*mpu/scale,power=10**Math.floor(Math.log10(raw));
  const meters=([5,2,1].find(r=>r*power<=raw)??1)*power;
  $('#ruler i').style.width=meters*scale/mpu+'px';
  $('#ruler span').textContent=(meters>=1000?meters/1000+' km':Number(meters.toPrecision(2))+' m');
}
function paint(){if(!pendingFrame)pendingFrame=requestAnimationFrame(draw);}
function resize(){
  const rect=canvas.getBoundingClientRect();
  w=rect.width;h=rect.height;dpr=Math.min(2,window.devicePixelRatio||1);
  canvas.width=Math.round(w*dpr); canvas.height=Math.round(h*dpr);
  paint();
}
new ResizeObserver(resize).observe(canvas);
resize();
function magnify(factor,x=w/2,y=h/2){
  if(!active)return;
  const k=ratio()*zoom;
  zoom=Math.max(.68,Math.min(25,zoom*factor));
  const delta=1/k-1/(ratio()*zoom);
  center=[center[0]+(x-w/2)*delta,center[1]+(y-h/2)*delta];
  paint();
}
canvas.onwheel=e=>{e.preventDefault();magnify(Math.exp(-Math.max(-200,Math.min(200,e.deltaY))*.002),e.offsetX,e.offsetY);};
canvas.onpointerdown=e=>{
  if(!active||drag)return;
  canvas.setPointerCapture(e.pointerId);
  drag={id:e.pointerId,x:e.clientX,y:e.clientY,center};
};
canvas.onpointermove=e=>{
  if(!drag||drag.id!==e.pointerId)return;
  const k=ratio()*zoom;
  center=[drag.center[0]-(e.clientX-drag.x)/k,drag.center[1]-(e.clientY-drag.y)/k];
  paint();
};
canvas.onlostpointercapture=()=>{drag=null;};
canvas.ondblclick=e=>magnify(1.8,e.offsetX,e.offsetY);
canvas.onkeydown=e=>{
  if(e.key==='Home')resetView();
  if(['+','='].includes(e.key))magnify(1.4);
  if(e.key==='-')magnify(1/1.4);
};
const [plus,home,minus]=$('#zoom').children;
plus.onclick=()=>magnify(1.45); home.onclick=resetView; minus.onclick=()=>magnify(1/1.45);
$('#export').onclick=()=>{
  const payload=new Blob([serializeDocument(active.doc,{minified:true})],{type:'application/json'});
  const link=document.createElement('a');
  link.href=URL.createObjectURL(payload);
  link.download=active.doc.meta.title+'.worldmap.json';
  link.click();
  setTimeout(()=>URL.revokeObjectURL(link.href),5000);
};
const dialog=$('dialog');
$('#editor').onclick=async()=>{
  dialog.showModal();
  $('#message').textContent='正在打开副本…';
  const session=createWorldMapClient({container:$('#host'),src:new URL('../index.html?draft=temporary',location.href).href,
    launchOptions:{mode:'editor',seed,controls:'full'},timeoutMs:60000});
  client=session;
  try{
    await session.ready();
    if(client!==session)return;
    await session.loadDocument(active.doc);
    if(client===session)$('#message').textContent=active.doc.meta.title+' · 临时副本，关闭前请先导出改动';
  }catch(error){
    if(client===session){console.error(error);$('#message').textContent='打开副本失败，可先导出 JSON 再用编辑器打开';}
  }
};
$('#back').onclick=()=>dialog.close();
dialog.onclose=()=>{client?.destroy();client=null;};
choose(location.hash==='#terrain'?null:entries.find(e=>e.id===location.hash.slice(1))??entries[4]);