import type { ReliefGrid, BoundaryAnchor, RouteEntity, StreetSegment,StreetLayoutScene,StreetWaterFeature,Vec2 } from '../../schema';
import { subtractRealmOverlap } from '../polygonBoolean';
import { buildRibbonPolygon } from '../../generators/city/polylineOps';
import type { AtlasWindow } from './terrain';
import { dist } from '../geometry';

export function orderedCityRoutes<T extends {id:string}>(current:T[],
  original:NonNullable<AtlasWindow['bindings']>['original']){
  const order=new Map(original.filter(r=>!r.layer&&!r.street&&(r.kind==='railway'||r.kind==='road'))
    .map((r,i)=>[r.id,i]));
  return [...current].sort((a,b)=>
    (order.get(a.id)??order.size)-(order.get(b.id)??order.size)||a.id.localeCompare(b.id));
}

export interface CitySurvey {
  /** Same settlement seed and dimensions already locate the mapped hubs. */
  mappedMetro?: boolean;
  reconstructed?: boolean;
  hubs?: Vec2[];
  ground?: ReliefGrid;
  arid?: boolean;
  water:StreetWaterFeature[];
  roads:StreetSegment[];
  contours:NonNullable<StreetLayoutScene['microContours']>;
}

/** Use surveyed centrelines, including routes that traverse the frame without
 * serving this settlement. Their crossing is not a station or a destination. */
export function citySurvey(t:AtlasWindow,routes:RouteEntity[],anchors:BoundaryAnchor[],site:string):CitySurvey{
  const {width:w,height:h,parentMeters,zoom}=t.frame;
  const mpu=parentMeters/zoom;
  const water:StreetWaterFeature[]=[];
  for(const lake of t.lakes)water.push({id:lake.id,kind:'pond',polygon:lake.points.map(([x,y]):Vec2=>[x,y])});
  const box:Vec2[]=[[0,0],[w,0],[w,h],[0,h]];
  // Some authored maps carry land cells but no coastline overlay.
  if(t.landmasses.length || !t.cells.some(c=>c.isLand)){
    const sea=subtractRealmOverlap([[box]],t.landmasses.map(c=>[c.points]),{simplifyEpsilon:0});
    for(const [i,polygon] of sea.entries()){
      const [outline,...holes]=polygon;
      const ring=[...outline,outline[0]];
      for(const hole of holes)ring.push(...hole,hole[0],outline[0]);
      water.push({id:'sea-'+i,kind:'harbor',polygon:ring});
    }
  }
  for(const r of t.rivers){
    // World ink is exaggerated to remain readable. Convert it into a physical
    // channel only once, retaining every bend and both clipped endpoints.
    const widths=r.widths.map(n=>Math.max(1.2,Math.min(310,Math.max(12,n/t.frame.rootZoom*72))/mpu));
    const poly=buildRibbonPolygon(r.points,widths.map(v=>v/2));
    if(poly.length>=3)water.push({id:r.id,name:r.name,kind:'river',polygon:poly,
      centerline:r.points.map(([x,y]):Vec2=>[x,y]),riverWidths:widths,bridges:[]});
  }
  const roads:StreetSegment[]=[];
  for(const r of routes){
    if(r.kind!=='road'&&r.kind!=='railway')continue;
    const rail=r.kind==='railway';
    const a=anchors.find(p=>p.parentRouteId===r.id);
    const reverse=r.fromId===site;
    // A local spur can move to a gate or converge at a terminus. Never
    // splice that approach into the surveyed alignment used by deeper cuts.
    const points=r.waypoints.map(([x,y]):Vec2=>[x,y]);
    if(reverse)points.reverse();
    roads.push({id:'st-art-open-'+(a?.id??r.id),kind:rail?'rail':'arterial',
      sourceRouteId:r.id,through:r.fromId!==site&&r.toId!==site,
      points,name:a?.label??r.name,width:rail?3.3:4.65,railService:rail?'intercity':undefined});
  }
  const land=t.cells.filter(c=>c.isLand);
  return {water,roads,reconstructed:t.reconstructed,hubs:t.urbanAreas?.find(a=>a.id===site)?.hubs,ground:t.substrate,arid:land.length>0&&land.filter(c=>/desert|arid/.test(c.biome)).length>land.length*.6,contours:t.elevationContours?.map(({elevationMeters,isIndex,polylines})=>
    ({elevationMeters,isIndex,polylines}))??[]};
}

/** Preserve surveyed roads through the municipal planning pass. Additional
 * local roads may connect to these corridors but may not relocate them. */
export function alignRoads(streets:StreetSegment[],survey:CitySurvey,anchors:readonly BoundaryAnchor[]){
  const joined=new Set(anchors.filter(a=>a.kind==='road'||a.kind==='railway').map(a=>a.id));
  const tips=anchors.filter(a=>joined.has(a.id)).map(a=>a.position);
  const local=streets.filter(s=>s.kind!=='rail'&&!s.sourceRouteId&&
    !s.id.startsWith('st-art-open-card-')&&!tips.some(p=>dist(p,s.points[0])<.1||dist(p,s.points.at(-1)!)<.1));
  streets.splice(0,streets.length,...local,...survey.roads);
}
