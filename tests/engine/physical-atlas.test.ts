import { describe,expect,it } from 'vitest';
import { indexWorldbookText,queryWorldbookForCity } from '../../src/adapters';
import { buildCityBlueprintFromWorldbookQuery } from '../../src/state/hooks/studioHelpers';
import { buildRenderScene,computeBoundaryAnchors,generateDocument,generateSettlementStreetMap,
  planSmartRoadNetwork,portalEndpoints,sampleWorldAtTime,STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY } from '../../src/engine';
import { validateDocument } from '../../src/schema';
import type { CityLandmarkSpec, RouteEntity, SettlementEntity, StreetLayoutScene, StreetSegment, StreetWallRing, Vec2 } from '../../src/schema';
import { bringRailInside,serveTrams } from '../../src/generators/city/railAccess';
import { buildStationYards } from '../../src/generators/city/civicStreets';
import { buildingSize,rect } from '../../src/generators/city/civicPlan';
import { joinHarborStreet } from '../../src/generators/city/roadNetwork';

function place(id:string,position:Vec2):SettlementEntity {
  return {id,name:id,kind:'city',position,importance:3,status:'thriving',source:'manual'};
}
function line(kind:RouteEntity['kind'],from:SettlementEntity,to:SettlementEntity):RouteEntity {
  return {id:'service-'+kind,name:kind,kind,fromId:from.id,toId:to.id,source:'manual',status:'active',
    waypoints:[from.position,to.position]};
}

describe('Place ownership and physical connections',()=>{
  it('keeps a named building separate from its parent town, with a corridor and doors on each floor',()=>{
    const name='古杏书院';
    const entries=[
      {uid:1,comment:'[城市] 河口镇',key:['河口镇',name],content:'镇中设有粮仓、工匠公会与集市，城外有古杏书院。'},
      {uid:2,comment:'[地标] 河口镇-'+name,key:['河口镇',name],
        content:'古杏书院:\n  规模: 28人\n  环境: 一座花园\n  一层:\n    讲堂: 上课\n    饭厅: 用餐\n  二层:\n    藏书室: 古籍'},
    ];
    const query=queryWorldbookForCity(indexWorldbookText(JSON.stringify({entries}),'sample.json'),name);
    expect(query.matchedEntries.map(e=>e.uid)).toEqual(['2']);
    const blueprint=buildCityBlueprintFromWorldbookQuery(query,{cityTitle:name,settlementKind:'landmark'});
    expect(blueprint.spatialPlan?.premises).toMatchObject({capacity:28,garden:'花园'});
    const parent=generateDocument('survey',{cellCount:300,realmCount:1});
    const a=place('a',[200,240]),b=place('b',[500,220]);
    parent.layers.settlements=[a,b];
    parent.layers.routes=[line('road',a,b)];
    const scene=buildRenderScene(parent);
    scene.rivers=[{id:'stream',points:[[195,220],[195,260]],widths:[1,1],flow:1}];
    const ref={entityId:a.id,layer:'settlements' as const,position:a.position};
    const bounds={width:1600,height:1000};
    expect(computeBoundaryAnchors(parent,scene,ref,bounds).some(p=>p.kind==='river')).toBe(false);
    scene.rivers[0].points=[[200,215],[200,268]];
    expect(computeBoundaryAnchors(parent,scene,ref,bounds).some(p=>p.kind==='river')).toBe(true);
    const boundaryAnchors=computeBoundaryAnchors(parent,scene,ref,bounds,blueprint);
    expect(boundaryAnchors.map(p=>p.kind)).toEqual(['road']);
    const doc=generateSettlementStreetMap({boundaryAnchors,seed:'garden',title:name,settlementKind:'landmark',scaleKind:'settlement',
      childBounds:{width:1600,height:1000},cityBlueprint:blueprint});
    expect(validateDocument(doc).ok).toBe(true);
    const floors=doc.extensions[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY] as unknown as Record<string,StreetLayoutScene>;
    expect(doc.verticalPortals?.map(p=>[p.fromZLayerId,p.toZLayerId])).toEqual([['site','storey-1'],['storey-1','storey-2']]);
    expect(floors.site.landmarks?.map(l=>l.name)).toEqual([name]);
    const paths=floors.site.streets;
    const circuit=paths.find(p=>p.id==='cloister')!.points;
    expect(circuit[0]).toEqual(circuit.at(-1));
    expect(paths.filter(p=>p.connectsTo==='cloister')).toHaveLength(2);
    for(const p of paths.filter(p=>p.connectsTo==='cloister')) expect(circuit).toContainEqual(p.points.at(-1));
    expect(circuit).toContainEqual(paths.find(p=>p.connectsTo==='garden')!.points[0]);
    expect(floors['storey-1'].blocks.map(b=>b.name)).toEqual(['讲堂','饭厅']);
    for(const id of ['storey-1','storey-2']) for(const room of floors[id].blocks) {
      const door=floors[id].streets.find(s=>s.connectsFrom===room.id);
      expect(door?.connectsTo).toBe(id+'-hall');
      expect(floors[id].streets.find(s=>s.id===door?.connectsTo)!.points).toContainEqual(door!.points[0]);
    }
  });

  it('keeps two physical modes for the same pair and no spurious stops on a nearby line',()=>{
    const doc=generateDocument('parallel-services',{cellCount:600,realmCount:2});
    const service=doc.layers.routes.find(r=>r.kind==='road' && r.fromId && r.toId)!;
    const a=doc.layers.settlements.find(s=>s.id===service.fromId)!;
    const b=doc.layers.settlements.find(s=>s.id===service.toId)!;
    doc.layers.routes=[];
    a.kind='capital'; b.kind='town';
    const scene=buildRenderScene(doc);
    const preferredPairs=(['railway','road'] as const).map(kind=>({kind,fromName:a.name,toName:b.name}));
    for(const eraPreset of ['fantasy','modern'] as const) {
      const plan=planSmartRoadNetwork(doc,scene,{preferredPairs,eraPreset});
      const arrivals=plan.routesToCreate.filter(r=>r.toId===b.id || r.fromId===b.id);
      expect(arrivals.some(r=>r.kind==='road')).toBe(true);
      expect(arrivals.some(r=>r.kind==='railway')).toBe(eraPreset==='modern');
      expect(plan.unserved??[]).toHaveLength(0);
    }
    const nearby=place('nearby',[a.position[0]+0.1,a.position[1]]);
    doc.layers.settlements.push(nearby);
    doc.layers.routes=[line('railway',a,b)];
    const anchors=computeBoundaryAnchors(doc,scene,{layer:'settlements',entityId:nearby.id,position:nearby.position});
    expect(anchors.some(a=>a.kind==='railway')).toBe(false);
  });

  it('routes through a rail gate to an accessible platform unless the terminus is outside',()=>{
    const gate:Vec2=[100,200];
    const walls:StreetWallRing[]=[{outerRing:rect(300,200,200,180),thickness:3,
      gates:[{position:gate,angle:Math.PI,kind:'rail_gate',id:'west',name:'西门'}]}];
    const rails=():StreetSegment[]=>[
      {id:'st-rail-ext-west',kind:'rail',points:[gate,[84,200],[0,200]],width:4},
      {id:'st-art-in-west',kind:'arterial',points:[gate,[116,200],[310,200]],width:5},
    ];
    const outer=rails();
    bringRailInside(outer,walls,[],[],'outer',3);
    expect(outer[0].points[0]).toEqual(gate);
    const inner=rails();
    bringRailInside(inner,walls,[],[],'urban',3);
    expect(inner[0].points[0][0]).toBeGreaterThan(150);
    expect(inner[1].points[0]).toEqual(inner[0].points[0]);
    const yard=buildStationYards(inner,[],walls,[])[0];
    expect(yard.location).toBe('urban');
    expect(inner.some(s=>s.id===yard.accessId)).toBe(true);
    const layout={streets:inner,metersPerUnit:3} as StreetLayoutScene;
    serveTrams(layout);
    const tram=inner.find(s=>s.railService==='tram')!;
    expect(tram.points).toEqual(inner[1].points);
    expect(tram.stops?.length).toBeGreaterThan(1);
  });

  it('uses actual bearings on a diagonal quay, and respects authored dimensions before use defaults',()=>{
    const street:StreetSegment={id:'st-harbor-terrace-spine',points:[[50,50],[350,350]],kind:'arterial',width:4};
    expect(joinHarborStreet([250,50],[street],[50,50])).toEqual([150,150]);
    const site:CityLandmarkSpec={id:'s',name:'药房',category:'custom',tierId:'ground'};
    expect(buildingSize(site)![0]).toBeLessThan(buildingSize({...site,name:'东军营'})![0]);
    expect(buildingSize({...site,dimensionsMeters:[8,14]})).toEqual([8,14]);
    expect(buildingSize({...site,name:'织造工坊港',category:'harbor'})).toBeUndefined();
  });
});

describe('Moving platforms',()=>{
  it('moves docks and routes in local frames, without picking up surface rails or roads',()=>{
    const doc=generateDocument('highland',{cellCount:600,realmCount:2});
    const a=place('ridge',[200,260]), b=place('meadow',[280,280]), c=place('summit',[620,260]);
    doc.layers.routes=[line('railway',a,b)];
    doc.view.activeZLayerId='above';
    doc.zLayers=[{id:'above',enabled:true,zIndex:1,kind:'sky',medium:'cloud',label:'云上',
      settlements:[a,b,c],routes:[line('road',a,b),line('air_lane',a,c)],
      platforms:[{id:'island',settlementIds:[a.id,b.id],periodSeconds:20,offsets:[[0,0],[100,60]]}]},
      {id:'upper',enabled:true,zIndex:2,kind:'sky',label:'上层',settlements:[place('tower',[810,330])]}];
    doc.verticalPortals=[{id:'link',label:'入口',fromZLayerId:'above',toZLayerId:'upper',
      fromSettlementId:a.id,toSettlementId:'tower',position:a.position,kind:'sky_dock'}];
    const frame=sampleWorldAtTime(doc,5);
    const layer=frame.zLayers![0];
    expect(layer.routes![0].waypoints).toEqual([[250,290],[330,310]]);
    expect(layer.routes![1].waypoints).toEqual([[250,290],[620,260]]);
    expect(portalEndpoints(frame,frame.verticalPortals![0])).toEqual({from:[250,290],to:[810,330]});
    expect(sampleWorldAtTime(doc,20).zLayers![0].settlements![0].position).toEqual([200,260]);
    const anchors=computeBoundaryAnchors(frame,buildRenderScene(frame),{layer:'settlements',entityId:'ridge',position:a.position});
    expect(anchors.map(a=>a.kind).sort()).toEqual(['air_lane','road']);
    expect(doc.zLayers[0].settlements![0].position).toEqual([200,260]);
    doc.zLayers[0].routes!.push(line('railway',a,c));
    expect(()=>sampleWorldAtTime(doc,3)).toThrow(/固定道路/);
    doc.zLayers[0].platforms![0].periodSeconds=0;
    expect(validateDocument(doc).ok).toBe(false);
  });
});
