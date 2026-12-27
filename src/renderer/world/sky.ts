import type { MapDocumentV1, MapScaleConfig, SettlementEntity, StreetLayoutScene, Vec2 } from '../../schema';
import { islandOutlines } from '../../engine/world/skyIslands';
import { pointInPolygon,scaleUnitToMeters } from '../../engine/geometry';
import { canvasBrush, type Brush } from '../city/engraving';

export type IslandSurveys=ReadonlyMap<string,StreetLayoutScene>;
// Numeric targets are used for true scale (0) or a fixed flight inset.
export type PlateScale='surface'|'sky'|number;
function displayFactor(pixels:number,target:PlateScale){
  // Square-root scaling keeps small bodies legible without erasing the
  // difference between sizes. At true scale the magnification tends to 1.
  const minimum=typeof target==='number'?target:
    Math.max(24,Math.min(target==='sky'?288:238,Math.sqrt(pixels)*(target==='sky'?42:33)));
  return Math.max(1,minimum/pixels);
}

export function plateHit(sites:readonly SettlementEntity[],scale:MapScaleConfig,p:Vec2,zoom:number,minimum:PlateScale){
  return sites.find(s=>{
    const plate=plateProjection(s,scale,zoom,minimum);
    const at:Vec2=[(p[0]-s.position[0])*zoom,(p[1]-s.position[1])*zoom];
    return plate?.rims.some(r=>pointInPolygon(at,r));
  });
}

export function aerialSites(doc:MapDocumentV1){
  return (doc.zLayers??[]).filter(l=>l.kind==='sky'&&l.enabled!==false)
    .flatMap(l=>l.settlements??[]).filter(s=>s.extensions?.['wms.skySite']?.areaKm2);
}

/** A physical footprint and a separate display scale. Never write a
 * small-scale cartographic enlargement back to the geography or route. */
export function plateProjection(site:SettlementEntity,scale:MapScaleConfig|undefined,
  zoom:number,minWidth:PlateScale,survey?:StreetLayoutScene){
  const outlines=islandOutlines(site,scale);
  if(!outlines.length||!scale)return;
  const [x,y]=site.position;
  const mpu=scale.unitsPerLogicalUnit*scaleUnitToMeters(scale.units);
  const dx=outlines.flat().map(p=>p[0]-x);
  const width=Math.max(...dx)-Math.min(...dx);
  if(!(width*zoom>0)||!Number.isFinite(width*zoom))return;
  const factor=displayFactor(width*zoom,minWidth);
  const units=zoom*factor;
  const rims=outlines.map(ring=>ring.map(([u,v]):Vec2=>[(u-x)*units,(v-y)*units]));
  const points=rims.flat();
  const top=Math.min(...points.map(p=>p[1])),bottom=Math.max(...points.map(p=>p[1]));
  const left=Math.min(...points.map(p=>p[0])),right=Math.max(...points.map(p=>p[0]));
  const size=right-left;
  const info=site.extensions?.['wms.skySite'];
  const center=survey?.coreCenter;
  // A previously imported or re-rolled submap may belong to a different
  // survey. In that case retain the parent's measured rim without its inlay.
  const match=survey?.structure&&center&&survey.island?.shapeSeed===info?.shapeSeed&&
    survey.island?.areaKm2===info?.areaKm2&&survey.structure.bodies.length===rims.length;
  const xy=([u,v]:Vec2):Vec2=>[(u-center![0])*survey!.metersPerUnit!*units/mpu,(v-center![1])*survey!.metersPerUnit!*units/mpu];
  const roads=match?survey.streets.filter(s=>s.corridor).map(s=>s.points.map(xy)):[];
  const scars=match?survey.structure!.breaches.map(ring=>ring.map(xy)):[];
  const blocks=match?survey.blocks.map(z=>({points:z.polygon.map(xy),kind:z.kind})):[];
  // Aggregate roof ridges by condition. This gives the flight view the
  // actual street grain without redrawing every compound on every frame.
  const roofs:[Vec2[],Vec2[]]=[[],[]];
  if(match&&size>=140){
    for(const block of survey.blocks)for(const house of block.buildings){
      const [a,b,c,d]=house.polygon;
      if(!d)continue;
      const ends=roofs[(house.integrity??1)>.2?0:1];
      ends.push(xy([(a[0]+d[0])/2,(a[1]+d[1])/2]),xy([(b[0]+c[0])/2,(b[1]+c[1])/2]));
    }
  }
  return {factor,rims,top,bottom,left,right,size,roads,scars,blocks,roofs,ruined:site.status==='ruined'};
}

export type Plate=NonNullable<ReturnType<typeof plateProjection>>;
export function drawPlate(draw:Brush,plate:Plate){
  const {rims,size,roads,scars,blocks}=plate;
  const edge=Math.min(1.55,size*.011);
  // Plate relief is a screen convention, not additional occupied land.
  const drop=Math.min(13,size*.057);
  for(const ring of rims){
    draw(ring.map(([x,y])=>[x+drop*.63,y+drop*1.52]),'#13293264',undefined,0);
    if(plate.factor>1)draw([...ring,ring[0]],null,'#fff1c4',edge*3.9);
  }
  for(const [i,ring] of rims.entries()){
    const h=i?drop*.45:drop*.82;
    draw(ring.map(([x,y])=>[x,y+h]),'#1a373d','#fff2c7',edge);
    for(let j=0;j<ring.length;j++){
      const a=ring[j],b=ring[(j+1)%ring.length];
      if(a[0]>b[0])draw([a,b,[b[0],b[1]+h],[a[0],a[1]+h]],j%3?'#394d48':'#596155',undefined,0);
    }
    draw(ring,i?'#f4c483':plate.ruined?'#bc9667':'#7baf8c','#23474a',edge*1.45);
  }
  for(const {points,kind} of blocks){
    const fill={core:'#d8b27a',park:'#708f75',residential:'#bda777',plaza:'#f8da91',commercial:'#c98b60',
      farm:'#b4ac79',dock:'#5d948d',workshop:'#a67250'}[kind];
    draw(points,fill,'#6a614866',edge*.2);
  }
  if(plate.roofs[0].length)draw(plate.roofs[0],null,'#382e28a6',Math.min(size*.0023,2.1),true);
  if(plate.roofs[1].length)draw(plate.roofs[1],null,'#75351dc2',Math.min(size*.0035,2.5),true);
  for(const road of roads)draw(road,null,'#ffedba',edge*.65);
  for(const crack of scars)draw(crack,'#382d26','#7d4929',edge*.24);
  for(const ring of rims)draw([...ring,ring[0]],null,'#fff0bb',edge*.68);
}

/** The world uses screen-sized captions beside tiny islands. Reserve the
 * very same space for the caption when laying out neighbouring labels. */
export function plateCaption(site:SettlementEntity,plate:Plate,zoom:number,ground:readonly SettlementEntity[]=[]){
  const name=String(site.extensions?.['wms.skySite']?.alias||site.name);
  const caption=name+(plate.factor>1.005?' · 放大 ×'+plate.factor.toFixed(1):'');
  const width=name.length*6+(plate.factor>1.005?42:5);
  const [x,y]=site.position;
  const rows=[plate.top-12,plate.bottom+19];
  const score=(v:number)=>ground.reduce((total,p)=>total+(
    Math.abs((p.position[0]-x)*zoom)<width+9&&Math.abs((p.position[1]-y)*zoom-v)<19?1:0),0);
  return {caption,width,row:score(rows[0])<=score(rows[1])?rows[0]:rows[1]};
}

export function drawIslands(ctx:CanvasRenderingContext2D,sites:readonly SettlementEntity[],scale:MapScaleConfig|undefined,
  zoom:number,minWidth:PlateScale=0,plans?:IslandSurveys,labels=false,ground?:readonly SettlementEntity[]){
  ctx.save();
  ctx.lineJoin='round';
  const brush=canvasBrush(ctx);
  for(const site of sites){
    const plate=plateProjection(site,scale,zoom,minWidth,plans?.get(site.id));
    if(!plate)continue;
    ctx.save();
    ctx.translate(...site.position);ctx.scale(1/zoom,1/zoom);
    drawPlate(brush,plate);
    if(labels){
      const {caption,row}=plateCaption(site,plate,zoom,ground);
      ctx.textAlign='center';ctx.textBaseline='middle';
      ctx.font='bold 12px system-ui';ctx.fillStyle='#183e40';ctx.strokeStyle='#fff1cf';ctx.lineWidth=4;
      ctx.strokeText(caption,0,row);ctx.fillText(caption,0,row);
    }
    ctx.restore();
  }
  ctx.restore();
}
