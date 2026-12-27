import type { MapDocumentV1,MovingPlatform,RenderScene,SettlementEntity,Vec2,ZLayer } from '../../schema';
import { dist,scaleUnitToMeters } from '../../engine/geometry';
import { portalEndpoints,sampleWorldAtTime } from '../../engine/world/platforms';
import { plateProjection,drawPlate,type IslandSurveys } from './sky';
import { getThemeTokens } from '../../themes';
import type { Camera } from '../city/deckSection';
import { canvasBrush } from '../city/engraving';
import { renderSceneToContext } from './scenePipeline';

export type FlightTarget={layer:ZLayer;carrier:MovingPlatform;site:SettlementEntity};
export function flightTargets(doc:MapDocumentV1){
  const targets:FlightTarget[]=[];
  for(const layer of doc.zLayers??[]){
    if(layer.enabled===false || layer.kind!=='sky')continue;
    for(const carrier of layer.platforms??[])for(const id of carrier.settlementIds){
      const site=layer.settlements?.find(s=>s.id===id);
      if(site)targets.push({site,carrier,layer});
    }
  }
  return targets;
}
export function flightName(site:SettlementEntity){
  const name=site.extensions?.['wms.skySite']?.alias;
  return typeof name==='string'&&name?name:site.name;
}

/** Ground is cached per camera, never per frame. The pose drives both the
 * displacement on the chart and port distances, including at seek and reset. */
export function flightChart(ctx:CanvasRenderingContext2D,w:number,h:number,camera:Camera,dpr:number,
  doc:MapDocumentV1,scene:RenderScene,target:FlightTarget,surveys?:IslandSurveys,trueScale=false){
  const {site,carrier,layer}=target;
  const anchor=site.position;
  const portals=(doc.verticalPortals??[]).filter(p=>p.toSettlementId===site.id||p.fromSettlementId===site.id);
  const ground=doc.zLayers?.find(z=>z.kind==='surface');
  const {scale}=doc.coordinateSystem;
  const km=scale.unitsPerLogicalUnit*scaleUnitToMeters(scale.units)/1000;
  const paths=carrier.offsets.map(([dx,dy]):Vec2=>[anchor[0]+dx,anchor[1]+dy]);
  const bounds=[...paths,...portals.flatMap(p=>Object.values(portalEndpoints(doc,p)))];
  const xs=bounds.map(p=>p[0]),ys=bounds.map(p=>p[1]);
  const x0=Math.min(...xs),x1=Math.max(...xs),y0=Math.min(...ys),y1=Math.max(...ys);
  const area=site.extensions?.['wms.skySite']?.areaKm2;
  const min=Math.max(1,Math.sqrt(typeof area==='number'&&area>0?area:1)*4/km);
  const s=Math.min(w*.7/Math.max(min,x1-x0),h*.59/Math.max(min,y1-y0))*camera.zoom;
  const tx=w/2-(x0+x1)*s/2+camera.x,ty=h*.49-(y0+y1)*s/2+camera.y;
  const xy=([x,y]:Vec2):Vec2=>[tx+x*s,ty+y*s];
  const paper=document.createElement('canvas');
  paper.width=ctx.canvas.width;paper.height=ctx.canvas.height;
  const base=paper.getContext('2d')!;
  base.setTransform(dpr,0,0,dpr,0,0);
  base.fillStyle='#91baba';base.fillRect(0,0,w,h);
  renderSceneToContext(base,scene,getThemeTokens(doc.view.themeId),{activeZLayer:ground,activeZLayerKind:'surface',
    viewport:{scale:s,tx,ty,viewportWidth:w,viewportHeight:h},devicePixelRatio:dpr,scaleConfig:scale,
    renderInteractiveOnCanvas:false,drawScreenDecorations:false,showFrame:false,
    visibility:{...doc.view.layerVisibility,contours:false,decorations:false,labels:false,reliefStamps:false,provinces:false}});
  base.fillStyle='#faf0d443';base.fillRect(0,0,w,h);
  const dot=(g:CanvasRenderingContext2D,p:Vec2,size:number,fill:string,stroke='#fff9e3')=>{
    g.beginPath();g.arc(...p,size,0,2*Math.PI);g.fillStyle=fill;g.fill();g.strokeStyle=stroke;g.lineWidth=1.5;g.stroke();
  };
  const text=(g:CanvasRenderingContext2D,p:Vec2,str:string,emphasis=false)=>{
    g.font=(emphasis?'bold 14':'600 12')+'px system-ui';g.textBaseline='middle';g.textAlign='center';
    const width=g.measureText(str).width+18;
    const x=Math.max(width/2+3,Math.min(w-width/2-3,p[0]));
    if(p[0]<-12||p[0]>w+12)return;
    if(emphasis){
      g.fillStyle='#15383e';g.beginPath();g.roundRect(x-width/2,p[1]-14,width,28,6);g.fill();
    }else{
      g.strokeStyle='#fffaea';g.lineWidth=4;g.strokeText(str,x,p[1]);
    }
    g.fillStyle=emphasis?'#fff1c9':'#4f402c';g.fillText(str,x,p[1]);
  };
  for(const place of doc.layers.settlements){
    const [x,y]=xy(place.position);
    if(x<0||x>w||y<0||y>h)continue;
    dot(base,[x,y],3,'#6f5242');
    if(['capital','city','port'].includes(place.kind)&&!portals.some(p=>[p.fromSettlementId,p.toSettlementId].includes(place.id)))
      text(base,[x,y+15],place.name);
  }
  const route=paths.map(xy);
  route.push(route[0]);
  canvasBrush(base)(route,null,'#fff8d8',5);
  canvasBrush(base)(route,null,'#13746f',2.2);
  dot(base,xy(anchor),5,'#fcf1bd','#116159');
  const brush=canvasBrush(ctx);
  const projection=plateProjection(site,scale,s,trueScale?0:Math.min(w*.42,h*.395,302),surveys?.get(site.id));
  const neighbours=(layer.settlements??[]).filter(other=>other.id!==site.id);
  const nearby=new Map(neighbours.map(n=>[n.id,plateProjection(n,scale,s,trueScale?0:54,surveys?.get(n.id))]));
  const paint=(p:Vec2,item:SettlementEntity,active=false)=>{
    const shape=active?projection:nearby.get(item.id);
    if(!shape){dot(ctx,p,6,'#225760');text(ctx,[p[0],p[1]-18],flightName(item),active);return;}
    ctx.save();ctx.translate(...p);drawPlate(brush,shape);ctx.restore();
    text(ctx,[p[0],p[1]+shape.bottom+(active?29:18)],flightName(item),active);
  };
  return (t:number)=>{
    const pose=sampleWorldAtTime(doc,t);
    const sky=pose.zLayers!.find(z=>z.id===layer.id)!;
    const current=sky.settlements!.find(a=>a.id===site.id)!;
    ctx.drawImage(paper,0,0,w,h);
    const [x,y]=xy(current.position);
    ctx.setLineDash([7,6]);
    for(const lane of sky.routes??[])brush(lane.waypoints.map(xy),null,'#684523',1.5);
    for(const p of portals){
      const {from,to}=portalEndpoints(pose,p),start=p.toSettlementId===site.id;
      const other=start?from:to,pt=xy(other);
      const town=doc.layers.settlements.find(a=>a.id===(start?p.fromSettlementId:p.toSettlementId));
      brush([xy(from),xy(to)],null,'#81462d',2);
      dot(ctx,pt,6,'#9e4c32');
      text(ctx,[pt[0],pt[1]+24],(town?.name??p.label)+' · '+Math.round(dist(from,to)*km)+' km',true);
    }
    ctx.setLineDash([]);
    for(const item of sky.settlements??[])if(item.id!==site.id)paint(xy(item.position),item);
    paint([x,y],current,true);
    return {offset:dist(anchor,current.position)*km,factor:projection?.factor??1};
  };
}
