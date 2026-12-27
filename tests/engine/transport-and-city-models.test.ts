import { describe, expect, it } from 'vitest';
import { indexWorldbookText, queryWorldbookForCity } from '../../src/adapters';
import { skySurvey } from '../../src/adapters/worldbook/skySites';
import { buildRenderScene, generateDocument, generateSettlementStreetMap, sampleWorldAtTime } from '../../src/engine';
import { polygonArea, scaleUnitToMeters } from '../../src/engine/geometry';
import { restoreLandCorridors } from '../../src/engine/reconstruction/landCorridors';
import { buildTerrainGraph } from '../../src/engine/terrainGraph';
import { islandFootprint, populateSkyLayer } from '../../src/engine/world/skyIslands';
import { rect } from '../../src/generators/city/civicPlan';
import { serveOuterTerminus } from '../../src/generators/city/terminus';
import { crossingMarks } from '../../src/renderer/drawRoutes';
import { validateDocument } from '../../src/schema';
import type { BoundaryAnchor, MeshData, RouteEntity, StreetSegment, Vec2, ZLayer } from '../../src/schema';

const grid = (w:number,h:number):MeshData=>{
  const cells:Vec2[]=Array.from({length:w*h},(_,i)=>[i%w+0.5,Math.floor(i/w)+0.5]);
  return {width:w,height:h,cellCount:w*h,seed:'test',points:Float64Array.from(cells.flat()),cellCenters:cells,
    cellNeighbors:cells.map(([x,y],i)=>[...(x>1?[i-1]:[]),...(x<w-1?[i+1]:[]),...(y>1?[i-w]:[]),...(y<h-1?[i+w]:[])]),
    cellPolygons:cells.map(([x,y])=>rect(x,y,0.5,0.5)),cellIsBoundary:new Uint8Array(w*h),
    findCell:(x,y)=>Math.floor(y)*w+Math.floor(x)};
};

describe('Separating survey evidence from generated connections',()=>{
  it('requires a continuous interior strip in source pixels and respects protected sea',()=>{
    const mesh=grid(24,12);
    const raster={width:24,height:12,land:new Uint8Array(288).fill(1),ice:new Uint8Array(288),
      groups:Int32Array.from(mesh.cellCenters,([x])=>x<10?1:2)};
    const restore=(blocked=new Set<number>())=>{
      const land=new Uint8Array(288);
      restoreLandCorridors(mesh,raster,{sites:[{name:'a',kind:'town',nx:0.25,ny:0.5},{name:'b',kind:'town',nx:0.75,ny:0.5}],
        preferredPairs:[{kind:'road',fromName:'a',toName:'b'}]},land,blocked);
      return land.some(Boolean);
    };
    expect(restore()).toBe(true);
    expect(restore(new Set([mesh.findCell(10,6)]))).toBe(false);
    for(let y=0;y<12;y++) if(y!==6) raster.land[mesh.findCell(10,y)]=0;
    expect(restore()).toBe(false); // One-pixel map ink must not become a causeway.
    raster.land[mesh.findCell(10,6)]=0;
    expect(restore()).toBe(false);
  });
  it('isolates a surveyed span from all other paths, and removes its symbol on realignment',()=>{
    const mesh=grid(20,12);
    const landPolygons=[rect(4,6,4,6),rect(16,6,4,6)];
    const graph=buildTerrainGraph({mesh,elevation:new Float64Array(240).fill(1),seaLevel:0,
      isLand:Uint8Array.from(mesh.cellCenters,([x])=>Number(x<8||x>12)),isLake:new Uint8Array(240),
      isShallow:new Uint8Array(240),biomes:Array(240).fill('grassland'),landPolygons},[[2.5,5.5],[17.5,5.5]]);
    expect(graph.path(0,1,false)).toBeNull();
    const span=graph.crossing(0,1,false)!;
    expect(span.from[0]).toBeCloseTo(8,2);
    expect(span.to[0]).toBeCloseTo(12,2);
    expect(graph.path(0,1,false)).toBeNull();
    const route:RouteEntity={id:'r',name:'r',kind:'road',fromId:'a',toId:'b',waypoints:span.path,status:'active',source:'generated',
      extensions:{'wms.routing':{span:{kind:'bridge',from:span.from,to:span.to}}}};
    expect(crossingMarks(route)).toHaveLength(4);
    expect(crossingMarks({...route,waypoints:[span.path[0],span.path.at(-1)!]})).toHaveLength(0);
  });
  it('joins rail feeds to a single station via real vertices upstream of the platform fan',()=>{
    const points:Vec2[]=[[0,280],[800,50],[70,600],[360,0]];
    const anchors:BoundaryAnchor[]=points.map((position,i)=>({position,kind:'railway',edge:'west',edgeOffset:0.5,
      angleRad:0,label:'rail',id:'r'+i}));
    const streets:StreetSegment[]=[
      {id:'road',kind:'street',width:4,points:[[410,32],[410,520]]},
      {id:'station',kind:'rail',width:4.5,points:[[380,280],[0,280]]},
    ];
    const result=serveOuterTerminus(800,600,anchors,streets,[],[],[],'城外火车总站');
    expect(result).toHaveLength(1);
    const yard=result![0];
    expect(yard.approachIds).toHaveLength(points.length);
    const find=(id?:string)=>streets.find(s=>s.id===id)!;
    expect(find(yard.railId).points.at(-1)).toEqual(yard.junction);
    for(const id of yard.approachIds!){
      let s=find(id);
      const visited=new Set<string>();
      while(s.id!==yard.railId){
        expect(visited.has(s.id)).toBe(false);
        visited.add(s.id);
        const parent=find(s.connectsTo);
        expect(parent.points).toContainEqual(s.points.at(-1));
        s=parent;
      }
    }
  });
});

describe('City plans survive scene extraction and do not borrow terrain from another layer',()=>{
  it('does not assign a province’s rivers or another city’s terminus to every town in the index',()=>{
    const entries=[
      {uid:1,comment:'[城市与街区] 西岭-北原镇',key:['北原镇'],content:'北原镇:\n  环境: 向阳高坡，村落稀疏。'},
      {uid:2,comment:'[行省] 西岭',key:['北原镇','南岭镇'],content:'北原镇、南岭镇均属西岭。省内河岸为草甸，运河交错。'},
      {uid:3,comment:'[城市与街区] 西岭-南岭镇',key:['北原镇','南岭镇'],content:'南岭镇:\n  环境: 白水河穿城而过。城外蒸汽列车总站连接北原镇。'},
    ];
    const wb=indexWorldbookText(JSON.stringify({entries}),'local.json');
    const dry=queryWorldbookForCity(wb,'北原镇');
    expect(dry.matchedEntries.length).toBeGreaterThan(1);
    expect(dry.suggestedWaterMode).toBeUndefined();
    expect(dry.spatialPlan?.railTerminus).toBeUndefined();
    const wet=queryWorldbookForCity(wb,'南岭镇');
    expect(wet.suggestedWaterMode).toBe('through_river');
    expect(wet.spatialPlan?.railTerminus).toBe('蒸汽列车总站');
  });
  it('keeps an inland walled capital dry unless given actual water evidence',()=>{
    const args={seed:'dry-hill',settlementKind:'capital' as const,scaleKind:'settlement' as const};
    const dry=buildRenderScene(generateSettlementStreetMap(args)).streetLayout!;
    expect(dry.walls?.length).toBeGreaterThan(0);
    expect(dry.waterFeatures).toEqual([]);
    const wet=buildRenderScene(generateSettlementStreetMap({...args,cityBlueprint:{
      waterFeatureMode:'through_river',stackMode:'single',tiers:[],landmarks:[],namedStreets:[]}})).streetLayout!;
    expect(wet.waterFeatures.some(w=>w.kind==='river')).toBe(true);
  });
  it('generates modern transit streets, tower lots and industrial sites with no castle preset',()=>{
    const doc=generateSettlementStreetMap({seed:'new-town',settlementKind:'city',scaleKind:'settlement',eraPreset:'modern'});
    const l=buildRenderScene(doc).streetLayout!;
    expect(l.style).toBe('modern_city');
    expect(l.waterFeatures).toEqual([]);
    expect(l.walls).toEqual([]);
    expect(l.streets.some(s=>s.railService==='tram' && s.stops!.length>1 && l.streets.some(r=>r.id===s.hostStreetId))).toBe(true);
    const lots=l.blocks.flatMap(b=>b.buildings.map(a=>a.plot!));
    expect(lots.some(p=>p.floors>=15)).toBe(true);
    expect(lots.some(p=>p.use==='warehouse')).toBe(true);
    expect(validateDocument(doc).ok).toBe(true);
  });
  it('reads dimensions only from the place itself and shares one chart scale across decks',()=>{
    const book=indexWorldbookText(JSON.stringify({entries:[
      {uid:19,comment:'[城市] 悬灯城',key:['悬灯城'],content:'悬灯城:\n  类型: 浮空城废墟\n  面积: 四百平方公里\n  高度: 六千米'},
      {uid:20,comment:'[城市] 南原',key:['南原'],content:'南原:\n  交通: 有飞艇去往悬灯城这座浮空城。'},
    ]}),'fixture.json');
    const sky=skySurvey(book,'悬灯城')!;
    expect(sky.areaKm2).toBe(400);
    expect(sky.altitudeM).toBe(6000);
    expect(skySurvey(book,'南原')).toBeUndefined();
    const doc=generateSettlementStreetMap({seed:'sky-port',settlementKind:'ruin',scaleKind:'settlement',cityBlueprint:{
      cityModel:'floating',sky,stackMode:'single',tiers:[],landmarks:[],namedStreets:[]}});
    const scene=buildRenderScene(doc),l=scene.streetLayout!;
    expect(l.style).toBe('sky_island');
    expect(Math.abs(polygonArea(l.island!.rim))*l.metersPerUnit!**2/1e6).toBeCloseTo(400,2);
    expect(l.waterFeatures).toEqual([]);
    expect(Object.keys(scene.streetLayoutsByLayer!)).toHaveLength(3);
    for(const link of doc.verticalPortals!) for(const z of [link.fromZLayerId,link.toZLayerId]){
      const deck=scene.streetLayoutsByLayer![z];
      expect(deck.metersPerUnit).toBe(l.metersPerUnit);
      expect(deck.streets.flatMap(s=>s.points)).toContainEqual(link.position);
    }
    expect(validateDocument(doc).ok).toBe(true);
  });
  it('seeds a separate cloud layer without overwriting imported sites or surface infrastructure',()=>{
    const doc=generateDocument('layer-survey',{cellCount:500});
    const before=JSON.stringify(doc.layers);
    const z:ZLayer={id:'sky',kind:'sky',enabled:true,label:'sky',zIndex:1};
    populateSkyLayer(doc,z);
    doc.zLayers=[...(doc.zLayers??[]).filter(x=>x.kind!=='sky'),z];
    const snapshot=JSON.stringify(z);
    populateSkyLayer(doc,z);
    expect(JSON.stringify(z)).toEqual(snapshot);
    expect(JSON.stringify(doc.layers)).toEqual(before);
    const {scale}=doc.coordinateSystem;
    const first=z.settlements![0];
    expect(Math.abs(polygonArea(islandFootprint(first,scale)))*(scale.unitsPerLogicalUnit*scaleUnitToMeters(scale.units)/1000)**2)
      .toBeCloseTo(first.extensions!['wms.skySite'].areaKm2 as number,3);
    const shifted=sampleWorldAtTime(doc,150).zLayers!.find(l=>l.id==='sky')!;
    expect(shifted.routes![0].waypoints.at(-1)).toEqual(shifted.settlements![1].position);
    expect(shifted.settlements![1].position).not.toEqual(z.settlements![1].position);
    expect(validateDocument(doc).ok).toBe(true);
  });
});
