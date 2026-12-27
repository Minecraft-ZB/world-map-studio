import { captureSlopes } from './relief';
import type { CityBlueprintSpec,MapDocumentV1,MapNodeStub,RenderScene,StreetLayoutScene,Vec2 } from '../../schema';
import { portalEndpoints } from '../world/platforms';
import { islandBodies } from '../world/skyIslands';
import { makeFrame,meters } from './frame';
import { getWindow,projectTerrain } from './terrain';
import { projectLayers,attachWindow,surveyAnchors,windowDocument } from './project';
import { citySurvey, orderedCityRoutes } from './citySurvey';
import { districtWindow } from './district';

export const ATLAS_WINDOW='atlas-window';
export function surveyParent(parent:MapDocumentV1,scene:RenderScene,stub:MapNodeStub,
    centre:Vec2,width:number,height:number,requestedMeters?:number,blueprint?:CityBlueprintSpec){
  const prior=getWindow(parent);
  const region=stub.scaleKind==='region',district=stub.scaleKind==='district';
  const scale=meters(parent);
  // Every extent is in physical units. A regional map is large enough to
  // contain a metropolis and its neighbours even on a continental chart.
  const regionalWidth=Math.min(Math.max(800000,scale*scene.width*.12),scale*scene.width*.42);
  let span=regionalWidth;
  // Include both ends of a nearby sky dock in one sheet. Limit the extra
  // margin so a distant portal cannot turn this into another world view.
  if(region)for(const link of parent.verticalPortals??[]){
    let ends;
    try { ends=portalEndpoints(parent,link); }catch{continue;}
    const distances=[ends.from,ends.to].map(([x,y])=>
      2*scale*Math.max(Math.abs(x-centre[0]),Math.abs(y-centre[1])*width/height));
    const needed=Math.max(...distances)*1.18;
    if(Math.min(...distances)<regionalWidth*.75 && needed<=regionalWidth*2)
      span=Math.max(needed,span);
  }
  const wardWidth=Math.min(scale*scene.width*.24,Math.max(800,scale*scene.width*.06));
  let mpu=requestedMeters??(region?span:wardWidth)/width;
  const sky=blueprint?.cityModel==='floating';
  if(sky){
    const site=blueprint.sky??{};
    const bodies=islandBodies({...site,areaKm2:site.areaKm2??28},site.shapeSeed??stub.seed);
    mpu=Math.max(...bodies.flatMap(b=>b.rim.map(([x,y])=>Math.max(Math.abs(x)/width,Math.abs(y)/height))))/.445;
  }
  const f=makeFrame(parent,centre,width,height,mpu,prior?.frame,region||district);
  const t=projectTerrain(parent,scene,f);
  if(!t.cells.length)throw new Error('选定范围没有覆盖上一级地形');
  if(sky){
    const air=parent.zLayers?.find(z=>z.kind==='sky'&&z.settlements?.some(s=>s.id===stub.parentAnchorRef?.entityId));
    if(air)f.layer=air.id;
  }
  // Archive serialization sorts entities lexically. Use the region's surveyed
  // order for city planning (including gate placement), but always read current
  // geometry. Never put removed routes back into the parent.
  const original=prior?.bindings?.original;
  let input=parent;
  if(!region&&!district&&original?.length){
    const routes=orderedCityRoutes(parent.layers.routes,original);
    input={...parent,layers:{...parent.layers,routes}};
  }
  const projected=projectLayers(input,t);
  if(!region)t.urbanAreas=undefined;
  if(!district&&!region){
    // Ground remains geo-referenced underneath a sky city. Never let a river
    // on the surface cut through a suspended deck or add a ground railway.
    t.airborne=sky;
    if(sky){
      const layer=projected.zLayers.find(z=>z.kind==='sky'&&z.settlements?.some(s=>s.id===stub.parentAnchorRef?.entityId));
      projected.layers={settlements:layer?.settlements??[],routes:layer?.routes??[],annotations:layer?.annotations??[],
        regions:[],realms:[]};
      projected.anchors=projected.anchors.filter(a=>a.kind==='air_lane');
    }
  }else if(district)t.airborne=prior?.airborne||!!scene.streetLayout?.island;
  if(t.airborne){t.rivers=[];t.lakes=[];t.elevationContours=[];}
  if(!t.airborne)t.substrate=captureSlopes(scene,f);
  const anchors=surveyAnchors(t,projected);
  const constraints=region||district||sky?undefined:
    citySurvey(t,projected.layers.routes,anchors,stub.parentAnchorRef!.entityId);
  if(constraints)constraints.mappedMetro=!!scene.urbanAreas?.some(a=>a.id===stub.parentAnchorRef?.entityId);
  return {parent,scene,stub,t,projected,anchors,constraints};
}
export type Survey=ReturnType<typeof surveyParent>;
export function generateWindow(s:Survey){
  const doc=windowDocument(s.parent,s.stub,s.t,s.projected);
  if(s.stub.scaleKind==='district'&&s.scene.streetLayout){
    if(s.parent.extensions['wms.layoutSource']?.version===1){
      doc.extensions['wms.layoutSource']={version:1};
      doc.extensionsUsed.push('wms.layoutSource');
    }
    const list=districtWindow(doc,s.scene,s.t.frame);
    s.anchors.splice(0,s.anchors.length,...list);
    doc.view.layerVisibility={...doc.view.layerVisibility,water:false,contours:false};
  }
  attachWindow(doc,s.t);
  return doc;
}
export function finishCity(doc:MapDocumentV1,s:Survey){
  const inherited=s.projected.layers;
  // A generated placeholder at a jittered ward centre must not become a
  // second city marker. Keep the actual settlement and all local landmarks.
  if(inherited.settlements.some(town=>town.id===s.stub.parentAnchorRef?.entityId)){
    doc.layers.settlements=doc.layers.settlements.filter(town=>town.id!=='center-settlement');
  }
  const newIds=new Set(doc.layers.settlements.map(e=>e.id));
  doc.layers.settlements.push(...inherited.settlements.filter(e=>!newIds.has(e.id)));
  // Layout streets carry the local detail. These centre lines preserve the
  // original entity ids and exact geometry for export and the next cut.
  doc.layers.routes=inherited.routes;
  doc.layers.annotations.push(...inherited.annotations);
  const base=doc.extensions['wms.streetLayout'] as unknown as StreetLayoutScene;
  const layouts=doc.extensions['wms.streetLayoutsByLayer'] as unknown as Record<string,StreetLayoutScene>|undefined;
  for(const layout of [base,layouts?.surface,layouts?.[doc.view.activeZLayerId??'surface']]){
    if(!layout||!s.constraints)continue;
    layout.microContours=s.constraints.contours;
    if(layout.metropolis){
      const labels=layout.districtLabels??=[];
      for(const town of inherited.settlements){
        if(town.id===s.stub.parentAnchorRef?.entityId || labels.some(l=>l.name===town.name))continue;
        labels.push({kind:'commercial',name:town.name,position:town.position});
      }
    }
  }
  doc.view.layerVisibility={...doc.view.layerVisibility,water:false,contours:false,realms:false,provinces:false};
  attachWindow(doc,s.t);
}
