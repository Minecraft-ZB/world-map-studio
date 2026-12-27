import { describe,expect,it } from 'vitest';
import { indexWorldbookText } from '../../src/adapters';
import { skySurvey } from '../../src/adapters/worldbook/skySites';
import { buildRenderScene, cityAtPhase, flightPlan, generateSettlementStreetMap, islandBodies, islandOutlines,
  sampleWorldAtTime, spatialDecks, surveyWings, withFlightPlans } from '../../src/engine';
import { dist,pointInPolygon,polygonArea,polygonCentroid } from '../../src/engine/geometry';
import { createEmptyDocument,serializeDocument,validateDocument,MAX_DOCUMENT_JSON_BYTES } from '../../src/schema';
import type { SettlementEntity,Vec2 } from '../../src/schema';
import { buildStreetLayoutSvg } from '../../src/renderer/city/svgExporter';
import { plateHit,plateProjection } from '../../src/renderer/world/sky';
import { getThemeTokens } from '../../src/themes';

const sample={alias:'浮灯',shapeSeed:'archipelago',areaKm2:1600,altitudeM:8700,satellites:7,
  ruined:true,disaster:'rupture' as const,features:['磁塔','石殿'],drifting:true};
const site:SettlementEntity={id:'site',name:'城',kind:'city',status:'ruined',source:'generated',position:[240,168],importance:3,
  extensions:{'wms.skySite':sample}};

describe('Physical city stages',()=>{
  it('links named counts, including aliases, while ignoring nearby references',()=>{
    const book=indexWorldbookText(JSON.stringify({entries:[
      {uid:1,comment:'[城市] 叠翠城',key:['叠翠城'],content:'叠翠城:\n  别名: 绿洲\n  类型: 自毁的浮空城废墟\n  面积: 六平方公里'},
      {uid:2,comment:'[城市] 南码头',key:['南码头'],content:'外海: 三十二座空岛\n绿洲: 五座浮岛组成的遗迹群'},
    ]}),'fixture.json');
    expect(skySurvey(book,'叠翠城')).toMatchObject({disaster:'rupture',satellites:4,groupSource:'2',areaKm2:6});
    expect(skySurvey(book,'南码头')).toBeUndefined();
  });
  it('uses shared seams and keeps outlying bodies outside the reference island',()=>{
    for(const satellites of [0,1,4,17,32]){
      const [main,...parts]=islandBodies({...sample,satellites},'seam-'+satellites);
      expect(parts).toHaveLength(satellites);
      for(const b of parts){
        expect(b.rim.every(p=>!pointInPolygon(p,main.rim))).toBe(true);
        const first:Vec2=[b.rim[0][0]-b.shift[0],b.rim[0][1]-b.shift[1]];
        expect(main.rim.some(p=>dist(p,first)<1e-6)).toBe(true);
      }
    }
  });
  it('builds a complete survey, cuts roads, and translates foundations without changing their angles',()=>{
    const doc=generateSettlementStreetMap({seed:'coast-watch',scaleKind:'settlement',settlementKind:'ruin',
      cityBlueprint:{cityModel:'floating',sky:sample,stackMode:'single',tiers:[],landmarks:[],namedStreets:[]}});
    const scene=buildRenderScene(doc),decks=spatialDecks(scene.streetLayoutsByLayer!);
    expect(decks).toHaveLength(3);
    expect(decks[0].areaKm2).toBeCloseTo(sample.areaKm2,5);
    const l=decks[0].layout,whole=cityAtPhase(l,'whole'),broken=cityAtPhase(l,'broken');
    const middle=cityAtPhase(l,'aloft',.5);
    expect(middle.structure!.bodies[0].elevationM).toBe(sample.altitudeM/2);
    expect(dist(middle.structure!.bodies[1].rim[0],broken.structure!.bodies[1].rim[0])).toBeCloseTo(
      dist(l.structure!.bodies[1].rim[0],broken.structure!.bodies[1].rim[0])/2,5);
    expect(whole.streets.filter(s=>s.elevated)).toHaveLength(sample.satellites);
    expect(broken.streets.length).not.toEqual(whole.streets.length);
    expect(whole.structure!.breaches).toHaveLength(0);
    expect(whole.structure!.destroyed).toBe(0);
    expect(broken.structure!.destroyed).toBeGreaterThan(0);
    expect(broken.structure!.destroyed).toBe(l.structure!.destroyed);
    expect(l.structure!.bodies).toHaveLength(1+sample.satellites);
    const outline=islandOutlines(site,doc.coordinateSystem.scale);
    for(const [i,part] of l.structure!.bodies.entries()){
      expect(Math.abs(polygonArea(part.rim))).toBeCloseTo(Math.abs(polygonArea(outline[i])),5);
    }
    const base=whole.blocks.flatMap(b=>b.buildings);
    let error=0;
    for(const [i,b] of l.blocks.flatMap(b=>b.buildings).entries()){
      const [a,p,,q]=b.polygon;
      error=Math.max(error,Math.abs((p[0]-a[0])*(q[0]-a[0])+(p[1]-a[1])*(q[1]-a[1]))/(dist(a,p)*dist(a,q)),
        Math.abs(dist(a,p)-dist(base[i].polygon[0],base[i].polygon[1])));
      if(base[i].id!==b.id||base[i].integrity!==1)throw new Error('building identity lost');
    }
    expect(error).toBeLessThan(1e-8);
    const remote=l.blocks.find(b=>b.partId==='fragment-1'&&b.buildings.length)!.buildings[0];
    const after=surveyWings(remote,l.metersPerUnit!);
    const before=surveyWings(base.find(h=>h.id===remote.id)!,l.metersPerUnit!);
    expect(after.length).toBeGreaterThan(1);
    expect(after.map(w=>w.id)).toEqual(before.map(w=>w.id));
    for(const [i,wing] of after.entries()){
      expect(polygonArea(wing.polygon)).toBeCloseTo(polygonArea(before[i].polygon),6);
      const [a,b,,q]=wing.polygon;
      expect((b[0]-a[0])*(q[0]-a[0])+(b[1]-a[1])*(q[1]-a[1])).toBeCloseTo(0,8);
    }
    for(const {layout} of decks){
      const cracks=layout.structure!.breaches;
      for(const p of layout.structure!.supports){
        expect(cracks.some(c=>pointInPolygon(p,c))).toBe(false);
        expect(layout.streets.some(s=>s.points.some(q=>dist(p,q)<.001))).toBe(true);
      }
      const severed=layout.streets.some(s=>{
        const [a,b]=s.points;
        return cracks.some(c=>pointInPolygon([(a[0]+b[0])/2,(a[1]+b[1])/2],c));
      });
      expect(severed).toBe(false);
    }
    const svg=buildStreetLayoutSvg(l,getThemeTokens(),v=>v.toFixed(2));
    expect(svg).toContain('island-plan');
    expect(svg).not.toMatch(/NaN|Infinity/);
    expect(validateDocument(doc).ok).toBe(true);
    expect(new TextEncoder().encode(serializeDocument(doc)).length).toBeLessThan(MAX_DOCUMENT_JSON_BYTES);
  },15000);
  it.each([[3,50],[24,2],[7,1700]])('connects %i intact outer districts across shared seams at %i km²',(satellites,areaKm2)=>{
    const doc=generateSettlementStreetMap({seed:'ref-'+satellites+'-'+areaKm2,scaleKind:'settlement',settlementKind:'ruin',
      cityBlueprint:{cityModel:'floating',sky:{...sample,shapeSeed:undefined,satellites,areaKm2},stackMode:'single',
        tiers:[],landmarks:[],namedStreets:[]}});
    const l=buildRenderScene(doc).streetLayout!,whole=cityAtPhase(l,'whole'),broken=cityAtPhase(l,'broken');
    const key=(p:Vec2)=>p.map(a=>a.toFixed(6)).join();
    const roads=new Map<string,string[]>();
    for(const s of whole.streets.filter(s=>s.kind!=='alley')){
      for(let i=1;i<s.points.length;i++){
        const a=key(s.points[i-1]),b=key(s.points[i]);
        roads.set(a,[...(roads.get(a)??[]),b]);roads.set(b,[...(roads.get(b)??[]),a]);
      }
    }
    const seen=new Set([roads.keys().next().value!]);
    for(const v of seen)for(const w of roads.get(v)!)seen.add(w);
    expect(seen.size).toBe(roads.size);
    expect(whole.districtLabels?.filter(d=>d.name.startsWith('外区 '))).toHaveLength(satellites);
    expect(whole.streets.filter(r=>r.elevated)).toHaveLength(satellites);
    const stubs=l.streets.filter(s=>s.elevated);
    expect(stubs).toHaveLength(2*satellites);
    expect(l.structure!.abutments).toHaveLength(satellites);
    const uses=new Set<string>();
    for(const pair of l.structure!.abutments!){
      const prior=broken.structure!.abutments!.find(b=>b.partId===pair.partId)!;
      const body=l.structure!.bodies.find(b=>b.id===pair.partId)!;
      uses.add(body.precinct!);
      expect(l.blocks.some(b=>b.partId===body.id&&b.buildings.length)).toBe(true);
      expect(stubs.some(s=>s.partId==='base'&&dist(s.points[1],pair.inner)<.001)).toBe(true);
      expect(stubs.some(s=>s.partId===pair.partId&&dist(s.points[1],pair.outer)<.001)).toBe(true);
      expect(dist(prior.inner,pair.inner)).toBeLessThan(.001);
      expect(dist(prior.outer,pair.outer)).toBeCloseTo(Math.hypot(...body.shift),6);
    }
    expect(uses.size).toBeGreaterThan(1);
  },15000);
  it('uses real outlines for world rendering, explicit magnification and picking across the gaps',()=>{
    const scale={units:'km' as const,unitsPerLogicalUnit:15};
    const real=plateProjection(site,scale,1,0)!,preview=plateProjection(site,scale,1,'surface')!;
    expect(real.factor).toBe(1);
    expect(Math.abs(polygonArea(real.rims[0]))*225).toBeCloseTo(sample.areaKm2,6);
    const close=plateProjection(site,scale,5,'surface')!;
    expect(close.size).toBeGreaterThan(preview.size);
    expect(close.factor).toBeLessThan(preview.factor);
    expect(plateProjection(site,scale,0,'surface')).toBeUndefined();
    expect(preview.factor).toBeGreaterThan(1);
    const at=([x,y]:Vec2):Vec2=>[site.position[0]+x,site.position[1]+y];
    const target=polygonCentroid(preview.rims[1]);
    expect(plateHit([site],scale,at(target),1,'surface')).toBe(site);
    expect(plateHit([site],scale,at(target),1,0)).toBeUndefined();
    const gap=at([preview.left+1,preview.top+1]);
    expect(plateHit([site],scale,gap,1,'surface')).toBeUndefined();
    expect(plateProjection(site,scale,1,0)).toEqual(real);
  });
  it('honours authored tracks in km and never accumulates a previous pose',()=>{
    const doc=createEmptyDocument();
    doc.coordinateSystem.scale={units:'km',unitsPerLogicalUnit:2};
    const explicit={...site,extensions:{'wms.skySite':{...sample,flight:{periodSeconds:16,offsetsKm:[[0,0],[16,-20]]}}}};
    doc.zLayers=[{id:'sky',kind:'sky',zIndex:1,label:'天',enabled:true,settlements:[explicit]}];
    const plan=withFlightPlans(doc);
    expect(doc.zLayers[0].platforms).toBeUndefined();
    expect(flightPlan(doc,site)?.inferred).toBe(true);
    expect(flightPlan(doc,{...site,extensions:{}})).toBeUndefined();
    const location=(s:number)=>sampleWorldAtTime(plan,s).zLayers![0].settlements![0].position;
    expect(location(8)).toEqual([248,158]);
    expect(location(16)).toEqual(site.position);
    expect(location(8)).toEqual(location(24));
    expect(withFlightPlans(plan).zLayers![0].platforms).toHaveLength(1);
  });
});
