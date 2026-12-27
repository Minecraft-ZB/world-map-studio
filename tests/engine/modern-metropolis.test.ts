import { describe,expect,it } from 'vitest';
import { computeBoundaryAnchors,buildRenderScene,createAtlasManifest,generateDocument,generateSettlementStreetMap,materializeChildNode } from '../../src/engine';
import { urbanAreaAt } from '../../src/engine/world/metroAreas';
import { infillRows, planMetroGarden } from '../../src/generators/city/metroInfill';
import { buildPolyCache, polyCacheWithinDist, polyPolyCloserThan,pointInOpenPolyXY } from '../../src/generators/city/geometry';
import { validateDocument,parseDocumentJson,serializeDocument,type CityBlueprintSpec,type StreetLayoutScene } from '../../src/schema';
import { exportToSvg } from '../../src/renderer/exportSvg';
import { getThemeTokens } from '../../src/themes';
import { buildTransit } from '../../src/generators/city/transit';
import { distanceToPolyline,dist } from '../../src/engine/geometry';

function city(bp:Partial<CityBlueprintSpec>={},seed='corridor-study'){
  const doc=generateSettlementStreetMap({seed,scaleKind:'settlement',settlementKind:'city',eraPreset:'modern',
    cityBlueprint:{cityModel:'modern',tiers:[],landmarks:[],namedStreets:[],stackMode:'single',...bp}});
  return {doc,layout:doc.extensions['wms.streetLayout'] as unknown as StreetLayoutScene};
}
describe('metropolitan scale and transport',()=>{
  it('joins rail, metro and road feeders at real stops and keeps dry platforms away from water',()=>{
    const layout:StreetLayoutScene={style:'modern_city',cityScale:'megacity',metersPerUnit:40,
      settlementKind:'city',blocks:[],waterFeatures:[{id:'river',kind:'river',
        polygon:[[0,465],[1600,465],[1600,480],[0,480]]}],
      metropolis:{form:'orbital',angle:0,axes:[],hubs:[[800,500],[220,500],[800,200],[1400,500],[800,790]]},
      streets:[{id:'road',kind:'arterial',width:1,points:[[800,790],[1100,750]]}]};
    const limited=structuredClone(layout);
    buildTransit(limited,1600,1000,false);
    expect(limited.streets.some(s=>s.railService==='commuter')).toBe(false);
    const tunnels=buildTransit(layout,1600,1000);
    expect(layout.streets.filter(s=>s.railService==='commuter')).toHaveLength(2);
    expect(tunnels).toHaveLength(3);
    expect(layout.streets.some(s=>s.railService==='metro')).toBe(false);
    const ring=tunnels[0];
    expect(ring.points[0]).toEqual(ring.points.at(-1));
    expect(layout.streets.find(s=>s.railService==='tram')?.hostStreetId).toBe('road');
    const services=[...layout.streets.filter(s=>s.serviceCode),...tunnels];
    for(const s of services){
      expect(s.transfers?.length).toBeGreaterThan(0);
      for(const p of s.transfers!)expect(services.some(t=>t!==s&&t.stops?.some(q=>dist(p,q)<1e-5))).toBe(true);
      for(const [i,p] of s.stops!.entries()){
        expect(distanceToPolyline(p,s.points)).toBeLessThan(1e-4);
        expect(p[1]<465||p[1]>480).toBe(true);
        if(i)expect(dist(p,s.stops![i-1])*40).toBeGreaterThan(s.railService==='tram'?260:550);
      }
    }
  });
  it('uses actual scale in both directions across the atlas, including region export',()=>{
    const doc=generateDocument('regional-test',{cellCount:1200,modernExtent:'region',realmCount:3},
      {eraPreset:'modern',themeId:'modern-atlas'});
    const scene=buildRenderScene(doc);
    expect(doc.coordinateSystem.scale.unitsPerLogicalUnit*scene.width).toBe(800);
    const capital=doc.layers.settlements.find(s=>s.kind==='capital')!;
    const area=scene.urbanAreas!.find(a=>a.id===capital.id)!;
    expect(area.bands[0].length).toBeGreaterThan(0);
    expect(area.hubs[0]).toEqual(capital.position);
    expect(urbanAreaAt(scene,capital.position)).toBe(capital.id);
    const child=materializeChildNode(createAtlasManifest(doc),doc,scene,{
      anchorRef:{layer:'settlements',entityId:capital.id,position:capital.position}});
    expect(child.node.metersPerUnit*child.document.coordinateSystem.width).toBe(120000);
    expect(buildRenderScene(child.document).streetLayout!.metropolis!.hubs.length).toBe(area.hubs.length);
    expect(exportToSvg(scene,doc,getThemeTokens('modern-atlas'))).toContain('id="urban-areas"');
    delete doc.generator.params.modernExtent;
    expect(buildRenderScene(doc).urbanAreas).toBeUndefined();
  },15000);

  it('keeps parallel entrances tied to their destinations after route sorting on save',()=>{
    const doc=generateDocument('route-order',{cellCount:1200,modernExtent:'region',realmCount:3},
      {eraPreset:'modern',themeId:'modern-atlas'});
    const [origin,a,b]=doc.layers.settlements;
    const anchor={layer:'settlements' as const,entityId:origin.id,position:origin.position};
    const routes=[a,b].map((s,i)=>({...doc.layers.routes[0],id:i?'west-a':'west-b',kind:'railway' as const,
      fromId:origin.id,toId:s.id,waypoints:[origin.position,a.position,s.position]}));
    doc.layers.routes=routes;
    const before=computeBoundaryAnchors(doc,null,anchor);
    expect(before.filter(x=>x.kind==='railway')).toHaveLength(2);
    expect(routes[0].id).toBe('west-b');
    expect(computeBoundaryAnchors({...doc,layers:{...doc.layers,routes:[...routes].reverse()}},null,anchor))
      .toEqual(before);
  });

  it('varies district alignments, connects local roads and archives the same hub geometry',()=>{
    const opts={cityScale:'megacity',metroForm:'corridor',waterFeatureMode:'none'} as const;
    const {doc,layout:l}=city(opts);
    expect(l.waterFeatures).toHaveLength(0);
    expect(l.metropolis!.hubs).toEqual(city(opts).layout.metropolis!.hubs);
    expect(l.metropolis!.hubs).not.toEqual(city(opts,'other').layout.metropolis!.hubs);
    expect(l.metropolis!.hubs.length).toBeGreaterThan(4);
    const areas=l.blocks.filter(b=>b.fabric);
    expect(new Set(areas.map(b=>b.fabric!.angle)).size).toBeGreaterThan(15);
    const graph=new Map<string,Set<string>>(),served=new Set<string>();
    for(const st of l.streets.filter(s=>s.kind!=='rail')){
      const a=st.points[0].join();
      if(st.kind==='arterial')served.add(a);
      for(const p of st.points){
        if(!graph.has(a))graph.set(a,new Set());
        if(!graph.has(p.join()))graph.set(p.join(),new Set());
        graph.get(a)!.add(p.join());graph.get(p.join())!.add(a);
      }
    }
    for(const a of served)for(const b of graph.get(a)!)served.add(b);
    expect(served.size).toBe(graph.size);
    expect(validateDocument(doc).ok).toBe(true);
    expect(parseDocumentJson(serializeDocument(doc)).ok).toBe(true);
    const b=areas.find(b=>b.buildings.length>4)!;
    const rows=infillRows(b,75,true)!;
    const roofs=[...rows.spans.flat(),...rows.annexes,...rows.wings];
    expect(roofs.length).toBeGreaterThan(12);
    expect(roofs.every(p=>pointInOpenPolyXY(...p,b.polygon))).toBe(true);
  },20000);

  it('keeps clusters within angled parks and leaves more space in outer neighbourhoods',()=>{
    const {layout}=city({cityScale:'megacity',waterFeatureMode:'none'});
    const parks=layout.blocks.filter(b=>b.kind==='park');
    expect(parks.length).toBeGreaterThan(0);
    const garden=planMetroGarden(parks[0].polygon);
    expect(garden).toEqual(planMetroGarden(parks[0].polygon));
    for(const park of parks){
      const bounds=buildPolyCache(park.polygon);
      const {groves}=planMetroGarden(park.polygon)!;
      expect(groves.every(({p,r})=>pointInOpenPolyXY(...p,park.polygon)&&!polyCacheWithinDist(...p,bounds,r))).toBe(true);
    }
    const lot=layout.blocks.find(b=>b.kind==='residential'&&b.fabric)!;
    const count=(coverage:number)=>{
      const {spans,annexes}=infillRows({...lot,polygon:[[0,0],[40,0],[40,30],[0,30]],buildings:[],
        fabric:{angle:0,seed:53,coverage}},75,true)!;
      return spans.flat().length+annexes.length;
    };
    expect(count(.17)).toBeLessThan(count(.64));
  });

  it.each(['through_river','coastal_harbor','river_island'] as const)('keeps buildings and transit stops off %s',mode=>{
    const {layout:l}=city({waterFeatureMode:mode,metroForm:'orbital'});
    expect(l.waterFeatures.length).toBeGreaterThan(0);
    for(const f of l.waterFeatures){
      expect(l.blocks.some(b=>polyPolyCloserThan(b.polygon,f.polygon,.05))).toBe(false);
      expect(l.streets.flatMap(s=>s.stops??[]).some(p=>pointInOpenPolyXY(...p,f.polygon))).toBe(false);
      if(f.kind==='river')expect(f.bridges?.length).toBeGreaterThan(0);
    }
    for(const s of l.streets.filter(s=>s.railService==='tram')){
      expect(s.points).toEqual(l.streets.find(r=>r.id===s.hostStreetId)!.points);
    }
  });
});

it('uses physical carriageways, planned parks and real river frontages within a single saved surface',()=>{
  const {doc,layout:l}=city({cityScale:'megacity',waterFeatureMode:'through_river'});
  expect(doc.extensions['wms.streetLayoutsByLayer']).toBeUndefined();
  expect(new TextEncoder().encode(JSON.stringify(doc)).length).toBeLessThan(20*1024*1024);
  const m=l.metersPerUnit!;
  const quays=l.streets.filter(s=>s.corridor==='quay');
  expect(quays.length).toBeGreaterThanOrEqual(2);
  expect(quays.every(s=>Math.abs(s.width*m-18)<.01)).toBe(true);
  expect(l.streets.every(s=>s.width*m<=53)).toBe(true);
  expect(l.waterFeatures.some(f=>f.banks?.some(b=>b.kind==='wetland'))).toBe(true);
  expect(l.blocks.some(b=>b.riverFront&&b.buildings.length)).toBe(true);
  expect(l.blocks.some(b=>b.parkRole==='central')).toBe(true);
  expect(l.blocks.every(b=>b.kind!=='park'||!!b.parkRole)).toBe(true);
  expect(l.trees?.some(t=>t.kind==='avenue'&&quays.some(s=>s.id===t.clusterId))).toBe(true);
},15000);
