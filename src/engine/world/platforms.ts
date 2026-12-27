import type { MapDocumentV1, MovingPlatform, Vec2, VerticalPortal, ZLayer, SettlementEntity, SkySite } from '../../schema';
import { scaleUnitToMeters } from '../geometry';

/** An authored path takes precedence. A single survey coordinate has no
 * velocity. Give it an explicitly hypothetical, bounded, reversible itinerary. */
export function flightPlan(doc:MapDocumentV1,site:SettlementEntity):MovingPlatform|undefined {
  const info=site.extensions?.['wms.skySite'] as SkySite|undefined;
  if(!info?.drifting && !info?.flight)return;
  const {width,height,scale}=doc.coordinateSystem;
  const km=scale.unitsPerLogicalUnit*scaleUnitToMeters(scale.units)/1000;
  const platform={id:'flight-'+site.id,settlementIds:[site.id]};
  const f=info.flight;
  if(f&&Number.isFinite(f.periodSeconds)&&f.periodSeconds>0&&Array.isArray(f.offsetsKm)&&f.offsetsKm.length>1 &&
    f.offsetsKm.every(p=>Array.isArray(p)&&p.length===2&&p.every(Number.isFinite))&&
    f.offsetsKm[0][0]===0&&f.offsetsKm[0][1]===0){
    return {...platform,periodSeconds:f.periodSeconds,offsets:f.offsetsKm.map(([x,y])=>[x/km,y/km])};
  }
  const [x,y]=site.position;
  const reach=Math.min(width*.038,height*.058,Math.max(1,Math.sqrt(info.areaKm2??28)*13/km));
  const east=Math.min(reach,(width-x)*.88),west=Math.min(reach,x*.88);
  const offsets=Array.from({length:96},(_,i):Vec2=>{
    const t=Math.sin(i*Math.PI/48);
    return [t*(t>0?east:west),t*t*Math.min(.21*reach,(height-y)*.85)*(y>height*.9?-1:1)];
  });
  return {...platform,inferred:true,periodSeconds:36,offsets};
}

/** Legacy projects without tracks get a preview only. Never alter authored data. */
export function withFlightPlans(doc:MapDocumentV1):MapDocumentV1 {
  return {...doc,zLayers:doc.zLayers?.map(z=>{
    if(z.kind!=='sky')return z;
    const platforms=[...(z.platforms??[])];
    for(const site of z.settlements??[]){
      if(platforms.some(p=>p.settlementIds.includes(site.id)))continue;
      const plan=flightPlan(doc,site);
      if(plan)platforms.push(plan);
    }
    return platforms.length?{...z,platforms}:z;
  })};
}

function displacement(platform:MovingPlatform,seconds:number):Vec2 {
  const {offsets,periodSeconds:period,phaseSeconds=0}=platform;
  if(!Number.isFinite(seconds+phaseSeconds) || !Number.isFinite(period) || period<=0 || offsets.length<2 ||
     offsets[0][0]!==0 || offsets[0][1]!==0 || offsets.some(p=>!p.every(Number.isFinite))) {
    throw new RangeError('移动平台的周期或轨迹无效 '+platform.id);
  }
  const frame=(((seconds+phaseSeconds)%period+period)%period)/period*offsets.length;
  const i=Math.floor(frame), a=offsets[i%offsets.length],b=offsets[(i+1)%offsets.length];
  return [a[0]+(b[0]-a[0])*(frame-i),a[1]+(b[1]-a[1])*(frame-i)];
}

const fixed:Vec2=[0,0];
const translate=(p:Vec2,d:Vec2):Vec2=>[p[0]+d[0],p[1]+d[1]];

/** Rigid infrastructure belongs to its platform. Only flexible services can
 * connect independently moving landmasses. No surface mesh is sampled here. */
function poseLayer(layer:ZLayer,seconds:number):ZLayer {
  if(!layer.platforms?.length) return layer;
  const sites=new Map<string,Vec2>(), notes=new Map<string,Vec2>();
  const ids=new Set<string>();
  const attach=(map:Map<string,Vec2>,id:string,d:Vec2,valid:boolean)=>{
    if(!valid || map.has(id)) throw new Error('移动平台上的对象不存在或重复归属 '+id);
    map.set(id,d);
  };
  for(const platform of layer.platforms) {
    if(ids.has(platform.id)) throw new Error('移动平台编号重复 '+platform.id);
    ids.add(platform.id);
    const d=displacement(platform,seconds);
    for(const id of platform.settlementIds) attach(sites,id,d,!!layer.settlements?.some(s=>s.id===id));
    for(const id of platform.annotationIds??[]) attach(notes,id,d,!!layer.annotations?.some(s=>s.id===id));
  }
  const shift=(id?:string|null)=>id && sites.get(id) || fixed;
  return {
    ...layer,
    settlements:layer.settlements?.map(s=>({...s,position:translate(s.position,shift(s.id))})),
    annotations:layer.annotations?.map(s=>({...s,position:translate(s.position,notes.get(s.id)??fixed)})),
    routes:layer.routes?.map(r=>{
      const a=shift(r.fromId), b=shift(r.toId);
      if(a!==b && (r.kind==='railway'||r.kind==='road')) {
        throw new Error('固定道路或铁路不能跨越独立移动的平台 '+r.id);
      }
      if(a===fixed && b===fixed) return r;
      const points=r.waypoints;
      const waypoints=points.map((p,i)=>{
        const t=i/Math.max(points.length-1,1);
        return translate(p,[a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t]);
      });
      return {...r,waypoints};
    }),
  };
}

export function portalEndpoints(doc:MapDocumentV1,portal:VerticalPortal) {
  const resolve=(layerId:string,siteId?:string):Vec2=>{
    if(!siteId) return portal.position;
    const layer=doc.zLayers?.find(l=>l.id===layerId);
    const anchor=(layer?.kind==='surface'?doc.layers.settlements:layer?.settlements)?.find(s=>s.id===siteId);
    if(!anchor) throw new Error('跨层入口找不到对应地点 '+siteId);
    return anchor.position;
  };
  return {from:resolve(portal.fromZLayerId,portal.fromSettlementId),to:resolve(portal.toZLayerId,portal.toSettlementId)};
}

/** Sample the original document at an absolute time. The returned view is for
 * scene building, navigation and hit tests. Never integrate the previous pose. */
export function sampleWorldAtTime(source:MapDocumentV1,seconds:number):MapDocumentV1 {
  if(!Number.isFinite(seconds)) throw new RangeError('时间必须是有限数值');
  const view={...source};
  view.zLayers=source.zLayers?.map(layer=>{
    if(!layer.platforms?.length || layer.kind!=='surface') return poseLayer(layer,seconds);
    const {settlements,routes,annotations}=source.layers;
    const posed=poseLayer({...layer,settlements,routes,annotations},seconds);
    view.layers={...source.layers,settlements:posed.settlements!,routes:posed.routes!,annotations:posed.annotations!};
    return posed;
  });
  view.verticalPortals=source.verticalPortals?.map(p=>{
    const ends=portalEndpoints(view,p);
    return {...p,position:p.toZLayerId===view.view.activeZLayerId?ends.to:ends.from};
  });
  return view;
}
