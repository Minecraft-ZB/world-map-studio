import type { MapDocumentV1, MapScaleConfig, SettlementEntity, SkySite, IslandBody, Vec2, ZLayer } from '../../schema';
import { createPrng } from '../prng';
import { polygonArea, scaleUnitToMeters } from '../geometry';

/** The same local silhouette is used on the parent chart and the deck survey.
 * Offsets are relative to the moving centre. A unit outline encloses one km². */
export function islandProfile(key:string):Vec2[]{
  const rng=createPrng('sky-rim:'+key);
  const phase=rng.range(-Math.PI,Math.PI);
  const raw:Vec2[]=Array.from({length:48},(_,i)=>{
    const a=i*Math.PI/24;
    const r=1+0.11*Math.sin(3*a+phase)+0.12*Math.cos(5*a-phase)+rng.range(-0.075,0.075);
    return [1.6*r*Math.cos(a),r*Math.sin(a)];
  });
  const unit=1/Math.sqrt(Math.abs(polygonArea(raw)));
  return raw.map(([x,y])=>[x*unit,y*unit]);
}

/** Shared physical body in metres. Each outlying ward has a matching cut on
 * the original rim and a rigid translation, never a scale or a shear. */
export function islandBodies(info:SkySite,key:string):IslandBody[]{
  const rng=createPrng('fragment:'+key);
  const scale=1000*Math.sqrt(info.areaKm2??28), altitude=info.altitudeM??2400;
  const rim=islandProfile(key).map(([x,y]):Vec2=>[x*scale,y*scale]);
  const thickness=Math.min(altitude*.28,scale*.046);
  const result:IslandBody[]=[{id:'base',rim,shift:[0,0],elevationM:altitude,thicknessM:thickness}];
  const count=Number.isFinite(info.satellites)?Math.min(32,Math.max(0,Math.floor(info.satellites!))):0;
  const start=Math.floor(rng.range(0,rim.length));
  for(let i=0;i<count;i++){
    const index=start+Math.floor(i*rim.length/count);
    const n=Math.max(1,Math.min(Math.floor(48/count),Math.floor(rng.range(2,5))));
    const arc=Array.from({length:n+1},(_,j)=>rim[(index+j)%rim.length]);
    const angle=(index+n/2)*Math.PI/24;
    const u=Math.cos(angle)*1.6,v=Math.sin(angle);
    const length=rng.range(.14,.32);
    const delta=scale*rng.range(.066,.177);
    const shift:Vec2=[delta*u,delta*v];
    // Extrude the actual seam along its rays, including concave vertices.
    // The swept piece stays in its angular sector even after translation.
    const outside:Vec2[]=[];
    for(let j=0;j<=2*n;j++){
      const a=arc[Math.floor(j/2)],b=arc[Math.ceil(j/2)];
      const f=1+length*(j===0||j===2*n?.44:rng.range(.83,1.15));
      outside.push([(a[0]+b[0])*.5*f,(a[1]+b[1])*.5*f]);
    }
    const polygon=[...arc,...outside.reverse()];
    result.push({id:'fragment-'+(i+1),shift,
      elevationM:altitude+thickness*rng.range(-1.4,.48),thicknessM:thickness*rng.range(.22,.62),
      rim:polygon.map(([x,y])=>[x+shift[0],y+shift[1]])});
  }
  return result;
}

export function islandOutlines(s:SettlementEntity,scale?:MapScaleConfig):Vec2[][] {
  const info=s.extensions?.['wms.skySite'];
  if(!scale || typeof info?.areaKm2!=='number'||!Number.isFinite(info.areaKm2)||info.areaKm2<=0) return [];
  const mpu=scaleUnitToMeters(scale.units)*scale.unitsPerLogicalUnit;
  if(!Number.isFinite(mpu)||mpu<=0)return [];
  return islandBodies(info,typeof info.shapeSeed==='string'?info.shapeSeed:s.id).map(body=>
    body.rim.map(([x,y])=>[s.position[0]+x/mpu,s.position[1]+y/mpu]));
}

export function islandFootprint(s:SettlementEntity,scale?:MapScaleConfig):Vec2[] {
  return islandOutlines(s,scale)[0]??[];
}

/** Only for explicit creation on an empty sky layer. An imported world keeps
 * its own islands, even when a surface capital sits directly underneath. */
export function populateSkyLayer(doc:MapDocumentV1,layer:ZLayer){
  if(layer.kind!=='sky' || layer.settlements?.length || layer.routes?.length || layer.annotations?.length) return;
  const {width:w,height:h,scale}=doc.coordinateSystem;
  const rng=createPrng(doc.generator.seed+':archipelago');
  const km=Math.min(w,h)*scaleUnitToMeters(scale.units)*scale.unitsPerLogicalUnit/1000;
  const sites: SettlementEntity[]=[];
  const assigned=new Set([...doc.layers.settlements,...(doc.zLayers??[]).flatMap(z=>z.settlements??[])].map(s=>s.id));
  const names=['岚脊','天穹','浮灯','苍桅','棱镜','绯云','渡风','晓辉','长空','镜翼','弧光','暮帆'];
  layer.medium='cloud';
  layer.routes=[];
  layer.platforms=[];
  const count=Math.floor(rng.range(4,9));
  const phase=rng.range(0,Math.PI);
  for(let i=0;i<count;i++){
    const a=phase+2*Math.PI*(i-1)/(count-1);
    const radius=i===0?0:rng.range(0.23,0.36);
    const position:Vec2=[w*(0.5+radius*Math.cos(a)),h*(0.5+radius*Math.sin(a))];
    const key=doc.generator.seed+':isle:'+i;
    const name=names.splice(Math.floor(rng.range(0,names.length)),1)[0]+'岛';
    const ruined=i>0 && rng.chance(0.25);
    let id='aerial-'+i;
    while(assigned.has(id)) id+='-alt';
    assigned.add(id);
    const areaKm2=Math.max(0.01,Math.min(km*(i===0?0.085:0.045),rng.range(16,70))**2);
    const altitudeM=Math.round(rng.range(850,6400));
    sites.push({id,name,kind:ruined?'ruin':i===0?'capital':'city',status:ruined?'ruined':'thriving',
      position,source:'generated',importance:i===0?5:3,summary:'浮空岛 · 约 '+Number(areaKm2.toFixed(2))+' km² · 高度 '+altitudeM+' m',
      extensions:{'wms.skySite':{shapeSeed:key,areaKm2,altitudeM,ruined,drifting:i>0}}});
    if(i===0) continue;
    layer.platforms.push({id:'platform-'+id,settlementIds:[id],periodSeconds:Math.round(rng.range(600,1800)),
      offsets:[[0,0],[w*0.013,h*0.009],[0,h*0.018],[-w*0.013,h*0.009]]});
    layer.routes.push({id:'air-'+id,name:sites[0].name+' — '+name,kind:'air_lane',fromId:sites[0].id,
      toId:id,waypoints:[sites[0].position,position],source:'generated',status:'active'});
  }
  layer.settlements=sites;
}
