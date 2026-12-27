import type { CityStructure, IslandBody, StreetLayoutScene, StreetSegment, Vec2 } from '../../schema';
import { polygonArea } from '../geometry';

export type CityPhase = CityStructure['phase'];

/** A pose is always derived from original offsets. Never integrate a frame
 * into the next one or persist a transient stage back to the project. */
export function translateDeck(src:StreetLayoutScene,direction:number):StreetLayoutScene{
  const model=src.structure!;
  const shifts=new Map(model.bodies.map(b=>[b.id,b.shift]));
  const transform=(id?:string)=>{
    const delta=shifts.get(id??'base')??[0,0];
    return ([x,y]:Vec2):Vec2=>[x+direction*delta[0],y+direction*delta[1]];
  };
  const street=(s:StreetSegment)=>({...s,points:s.points.map(transform(s.partId))});
  return {...src,structure:{...model,
    abutments:model.abutments?.map(pair=>({...pair,outer:transform(pair.partId)(pair.outer)})),
    bodies:model.bodies.map(body=>({...body,rim:body.rim.map(transform(body.id))}))},
    streets:src.streets.map(street),
    blocks:src.blocks.map(b=>{
      if(!b.partId||b.partId==='base')return b;
      const move=transform(b.partId);
      return {...b,polygon:b.polygon.map(move),buildings:b.buildings.map(h=>({...h,polygon:h.polygon.map(move),
        plot:h.plot?{...h.plot,entrance:move(h.plot.entrance)}:undefined}))};
    }),
    districtLabels:src.districtLabels?.map((d,i)=>({...d,position:transform(d.partId??model.bodies[i+1]?.id)(d.position)})),
    landmarks:src.landmarks?.map(m=>{
      const move=transform(m.partId);
      return {...m,position:move(m.position),footprint:m.footprint.map(move)};
    })};
}

export function cityAtPhase(final:StreetLayoutScene,phase:CityPhase,progress=1):StreetLayoutScene{
  const history=final.structure;
  const t=phase==='aloft'?Math.min(1,Math.max(0,Number.isFinite(progress)?progress:1)):0;
  if(!history||t===1)return final;
  const scene=translateDeck(final,t-1);
  if(scene.island)scene.island={...scene.island,altitudeM:history.heightM+t*(history.bodies[0].elevationM-history.heightM)};
  const whole=phase==='whole';
  const structure:CityStructure={...scene.structure!,phase,
    bodies:scene.structure!.bodies.map(b=>({...b,elevationM:history.heightM+t*(b.elevationM-history.heightM)})),
    breaches:whole?[]:history.breaches,epicentre:whole?undefined:history.epicentre,destroyed:whole?0:history.destroyed};
  if(phase!=='aloft'&&history.abutments?.length){
    scene.districtLabels=scene.districtLabels?.map(d=>d.partId&&d.partId!=='base'?
      {...d,name:d.name.replace(/^卫星岛 /u,whole?'外区 ':'裂片 ')}:d);
  }
  if(!whole)return {...scene,structure};
  return {...scene,structure,island:scene.island?{...scene.island,ruined:false}:undefined,
    streets:[...scene.streets.filter(s=>!s.id.endsWith('-stub')),...history.lost],
    blocks:scene.blocks.map(b=>({...b,buildings:b.buildings.map(h=>({...h,integrity:1}))})),
    landmarks:scene.landmarks?.map(m=>({...m,name:m.name.replace(/(?:废墟|遗址|遗迹|残骸|残垣)$/u,'')||m.name,integrity:1}))};
}

/** One convention for imported plans, stacked cities, basements and ruins. */
export function spatialDecks(layers:Record<string,StreetLayoutScene>) {
  return Object.entries(layers).map(([id,layout],i)=>{
    const m=layout.tierMeta,mpu=layout.metersPerUnit??1;
    const edge=m?.terraceOuterRing??layout.urbanBoundary??layout.wall?.outerRing;
    const pts=edge?.length?edge:layout.blocks.flatMap(b=>b.polygon);
    const bounds=pts.reduce((r,p)=>[Math.min(r[0],p[0]),Math.min(r[1],p[1]),Math.max(r[2],p[0]),Math.max(r[3],p[1])],[Infinity,Infinity,-Infinity,-Infinity]);
    const [x,y,u,v]=bounds;
    const rim:Vec2[]=edge?.length?edge:pts.length?[[x,y],[u,y],[u,v],[x,v],[x,y]]:[];
    const z=m?.zIndex??i;
    const fallback:IslandBody={id:'base',rim,shift:[0,0],elevationM:z*4,thicknessM:1};
    const bodies=layout.structure?.bodies??[fallback];
    return {id,layout,label:m?.label??id,short:m?.shortCode??String(z+1)+'F',z,bodies,
      heightM:layout.structure?.heightM??fallback.elevationM,
      areaKm2:Math.abs(polygonArea(bodies[0].rim))*mpu**2/1e6};
  }).filter(d=>d.bodies[0].rim.length>2).sort((a,b)=>a.z-b.z);
}
