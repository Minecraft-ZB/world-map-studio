import { signedPolygonArea } from '../../engine/geometry';
import type { RenderScene } from '../../schema';
import { type Brush, canvasBrush, svgBrush } from '../city/engraving';

function paint(draw:Brush,scene:RenderScene){
  const areas=scene.urbanAreas??[];
  const colors=['#e9dcd2','#c6b6b3','#948892'];
  for(const [i,tint] of colors.entries()){
    for(const area of areas)for(const ring of area.bands[i])draw(ring,tint,i?'#b39b89':'#aea493',.29);
  }
  for(const area of areas){
    const [x,y]=area.hubs[0],u=Math.hypot(x-area.hubs[1][0],y-area.hubs[1][1]);
    if(u<5)continue;
    if(area.streets.length)draw(area.streets,null,'#fff6eb',scene.surveyedWindow?1.24:.63,true);
    for(const axis of area.axes)draw(axis,null,'#fff4db',scene.surveyedWindow?Math.max(.85,Math.min(2.3,u*.033)):Math.min(1.35,u*.021));
    const r=Math.max(.55,u*.038);
    for(const [a,b] of area.hubs.slice(1))draw([[a-r,b-r],[a+r,b-r],[a+r,b+r],[a-r,b+r]],'#7f6663','#fff5e3',.45);
  }
}

function shorelines(scene:RenderScene){
  return [...scene.landmasses,...scene.lakes].filter(l=>l.points.length).map(l=>
    (signedPolygonArea(l.points)<0)===l.isLake?l.points:[...l.points].reverse());
}

export function renderUrbanAreas(ctx:CanvasRenderingContext2D,scene:RenderScene){
  if(!scene.urbanAreas?.length||!scene.landmasses.length)return;
  ctx.save();
  ctx.beginPath();
  for(const ring of shorelines(scene)){
    ctx.moveTo(...ring[0]);
    for(let i=1;i<ring.length;i++)ctx.lineTo(...ring[i]);
    ctx.closePath();
  }
  ctx.clip();
  paint(canvasBrush(ctx),scene);
  ctx.restore();
}

export function urbanAreasSvg(scene:RenderScene,fmt:(v:number)=>string){
  if(!scene.urbanAreas?.length||!scene.landmasses.length)return '';
  const parts:string[]=[];
  const d=shorelines(scene)
    .map(l=>'M'+l.map(([x,y])=>fmt(x)+' '+fmt(y)).join(' ')+'Z').join('');
  paint(svgBrush(parts,fmt),scene);
  return '<defs><clipPath id="metro-land"><path d="'+d+'"/></clipPath></defs>'+
    '<g id="urban-areas" clip-path="url(#metro-land)">'+parts.join('')+'</g>';
}
