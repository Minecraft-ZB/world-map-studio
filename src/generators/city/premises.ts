import type { BoundaryAnchor, CitySpatialPlan, MapDocumentV1, StreetLayoutScene, Vec2 } from '../../schema';
import { rect } from './civicPlan';
import { closeRing, LANDMARK_COLOR_BY_CATEGORY, roundPt } from './shared';
import { deepClone } from '../../engine/utils';

type Premises = NonNullable<CitySpatialPlan['premises']>;

/** Relative space demand, used only when a floor has no measured room plan. */
function roomWeight(name:string,capacity:number) {
  if(/宿舍|寝室|餐厅|礼拜堂|大厅|教室|讲堂|dormitory|hall/i.test(name)) return 1.4+Math.min(1,capacity/80);
  if(/图书馆|阅览室|实验室|车间|库房|library|workshop/i.test(name)) return 1.45;
  if(/入口|门厅|洗手间|值班室|楼梯间|门房|lobby|closet/i.test(name)) return 0.65;
  return 1;
}

/** Use a shared survey frame for an enclosure, its upper storeys and stair landings.
 * Only the room programme is authored. Dimensions and placement are inferred. */
export function buildPremises(doc: MapDocumentV1, site: Premises, anchors: BoundaryAnchor[], mpu:number) {
  const {width,height}=doc.coordinateSystem;
  const cx=width/2, cy=height/2;
  const span=Math.max(1,...site.floors.map(f=>f.rooms.length));
  const scale=Math.min(width/270,height/220,0.2/mpu);
  const hw=Math.min(98,Math.max(37,Math.ceil(span/2)*23,Math.sqrt(site.capacity??0)*6))*scale;
  const hh=Math.min(60,Math.max(30,hw*0.62/scale))*scale;
  const position:Vec2=[cx,cy];
  const entrance:Vec2=[cx,cy+hh];
  const footprint=rect(cx,cy,hw,hh);
  const colors=LANDMARK_COLOR_BY_CATEGORY[site.category];
  const main={id:'site-main',name:site.name,position,kind:'landmark' as const,
    importance:2,source:'generated' as const,status:'thriving' as const,
    extensions:{'wms.premises':{capacity:site.capacity,source:site.source}}};
  const base:StreetLayoutScene={settlementKind:'landmark',coreCenter:position,style:'rural_village',
    metersPerUnit:mpu,waterFeatures:[],blocks:[],streets:[],verticalLinks:[],
    tierMeta:{layerId:'site',zIndex:0,shortCode:'院',label:'院落',stackMode:'stacked_decks',radiusRatio:1},
    landmarks:[{id:'main',entityId:main.id,name:site.name,position,category:site.category,
      size:'medium',footprint,accentColor:colors.accent,roofColor:colors.roof}],
    precincts:[{id:'main',polygon:footprint,entrance,purpose:site.category}]};
  const dx=hw+18*scale, dy=hh+18*scale;
  // Outside the building the circuit is the property's primary street.
  // Share vertices with every branch so passage remains possible at any zoom.
  const junctions=new Map<string,Vec2>();
  const join=(p:Vec2):Vec2=>{
    const point=roundPt(p);
    junctions.set(point.join(','),point);
    return point;
  };
  rect(cx,cy,dx,dy).forEach(join);
  base.streets.push({id:'porch',kind:'street',points:[entrance,join([cx,cy+dy])],width:8*scale,
    connectsFrom:'main',connectsTo:'cloister'});
  const roads=anchors.filter(a=>a.kind==='road');
  for(const a of roads){
    const [x,y]=a.position;
    const t=Math.max(Math.abs(x-cx)/dx,Math.abs(y-cy)/dy);
    if(t>1) base.streets.push({id:'approach-'+a.id,kind:'dirt_path',width:9*scale,
      connectsTo:'cloister',points:[a.position,join([cx+(x-cx)/t,cy+(y-cy)/t])]});
  }
  if(site.garden) {
    // Use the inner strip when both flanks already carry traffic or lack space.
    const free=dx+50*scale<cx && [-1,1].find(side=>!roads.some(a=>(a.position[0]-cx)*side>0));
    const x=free ? cx+free*(dx+28*scale) : cx-hw/2;
    const y=free ? cy : cy+hh+9*scale;
    const polygon=rect(x,y,free?20*scale:hw/3,free?hh*0.7:4*scale);
    const gate:Vec2=free?[x-free*20*scale,y]:[x,y+4*scale];
    const branch=free?join([cx+free*dx,y]):join([x,cy+dy]);
    base.streets.push({id:'garden-path',kind:'street',width:5*scale,points:[branch,roundPt(gate)],
      connectsFrom:'cloister',connectsTo:'garden'});
    base.blocks.push({id:'garden',name:site.garden,kind:'park',polygon,buildings:[]});
    base.districtLabels=[{position:[x,y],name:site.garden,kind:'park'}];
  }
  const angle=(p:Vec2)=>Math.atan2(p[1]-cy,p[0]-cx);
  const ring=closeRing([...junctions.values()].sort((a,b)=>angle(a)-angle(b)));
  base.streets.unshift({id:'cloister',kind:'street',points:ring,width:6*scale});
  const layouts: Record<string,StreetLayoutScene>={site:base};
  doc.zLayers=[{id:'site',kind:'surface',zIndex:0,label:'院落',enabled:true,settlements:[main]}];
  doc.verticalPortals=[];
  let previous='site';
  for(const {level,rooms} of site.floors) {
    const id='storey-'+level;
    const floor:StreetLayoutScene={style:'rural_village',settlementKind:'landmark',coreCenter:position,
      metersPerUnit:mpu,projection:'plan',waterFeatures:[],blocks:[],districtLabels:[],verticalLinks:[],
      tierMeta:{layerId:id,zIndex:level,shortCode:level+'F',label:level+' 层',stackMode:'stacked_decks',radiusRatio:1},
      streets:[{id:id+'-hall',kind:'passage',width:9*scale,points:[[cx-hw,cy],[cx+hw,cy]]},
        {id:id+'-stairs',kind:'passage',width:8*scale,points:[entrance,position]}]};
    const door=5*scale;
    const bottom=footprint[2][1];
    // A continuous shell with an open entrance, plus one shared partition
    // between neighbours. Each break in a partition is an actual threshold.
    const partitions:Vec2[][]=[[[cx-door,bottom],footprint[3],footprint[0],footprint[1],footprint[2],[cx+door,bottom]]];
    floor.walls=[{outerRing:footprint,thickness:1.25*scale,segments:partitions,gates:[]}];
    const north=Math.ceil(rooms.length/2);
    const weights=rooms.map(name=>roomWeight(name,site.capacity??0));
    const sum=(start:number,end:number)=>weights.slice(start,end).reduce((s,w)=>s+w,0);
    // The lower row leaves space for a through passage to the front entrance.
    for(let i=0;i<rooms.length;i++){
      const upper=i<north, j=upper?i:i-north, count=upper?north:rooms.length-north;
      const lane=upper?0:6*scale;
      const left=Math.ceil(count/2);
      const start=upper?0:j<left?north:north+left;
      const finish=upper?north:j<left?north+left:rooms.length;
      const unit=(upper?2*hw:hw-lane)/sum(start,finish);
      const w=weights[i]*unit/2,h=(hh-6*scale)/2;
      const x=(upper||j<left?cx-hw:cx+lane)+sum(start,i)*unit+w;
      const y=cy+(upper?-1:1)*(6*scale+h);
      const poly=rect(x,y,w,h);
      const side=upper?poly[2][1]:poly[0][1];
      const gap=Math.min(3*scale,w*0.35);
      partitions.push([[poly[0][0],side],[x-gap,side]],[[x+gap,side],[poly[2][0],side]]);
      if(j>0) partitions.push([poly[0],poly[3]]);
      if(!upper && j===left-1) partitions.push([poly[1],poly[2]]);
      const roomId=id+'-room-'+i;
      floor.blocks.push({id:roomId,kind:'core',polygon:poly,buildings:[],name:rooms[i]});
      // Connect the room threshold to the corridor, on the same floor only.
      floor.streets.push({id:roomId+'-door',kind:'passage',width:gap*1.6,connectsFrom:roomId,
        connectsTo:id+'-hall',points:[[x,cy],[x,side]]});
      floor.districtLabels!.push({name:rooms[i],position:[x,y],kind:'core'});
    }
    // The spine, stairs and all room thresholds meet at real graph vertices.
    const landings=new Set([cx-hw,cx,cx+hw]);
    for(const s of floor.streets) if(s.connectsTo===id+'-hall') landings.add(s.points[0][0]);
    floor.streets[0].points=[...landings].sort((a,b)=>a-b).map(x=>[x,cy]);
    const link={id:'access-'+id,fromLayerId:previous,toLayerId:id,position:entrance,kind:'stairway' as const,label:level+'F',direction:'both' as const};
    layouts[previous].verticalLinks!.push(link);
    floor.verticalLinks!.push({...link,label:layouts[previous].tierMeta!.shortCode});
    layouts[id]=floor;
    doc.zLayers.push({id,zIndex:level,kind:'floor',enabled:true,label:level+' 层',settlements:[],routes:[],
      extensions:{'wms.tierMeta':{shortCode:level+'F',stackMode:'stacked_decks',radiusRatio:1}}});
    doc.verticalPortals.push({id:link.id,label:link.label,kind:'stairs',fromZLayerId:previous,toZLayerId:id,position:entrance});
    previous=id;
  }
  doc.layers={settlements:[deepClone(main)],regions:[],realms:[],annotations:[],routes:[]};
  doc.view.activeZLayerId='site';
  doc.view.cityProjection='plan';
  return {base,layouts};
}
