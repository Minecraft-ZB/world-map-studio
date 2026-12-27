import { describeLocationAtTick, mapDocumentToBaseMap, mapDocumentToSnapshotAtTick } from '../../src/bridge';
import { getBuildingFacets, getPreparedStreetBuildings } from '../../src/renderer/street/streetCacheAndLod';
import { describe, expect, it } from 'vitest';
import {
  buildRenderScene, createAtlasManifest, generateDocument, generateSettlementStreetMap,
  materializeChildNode, normalizeCityBlueprintSpec, synthesizeFineUrbanBuildings,
} from '../../src/engine';
import { projectDistrict } from '../../src/engine/atlas/district';
import { makeFrame, meters, toParent } from '../../src/engine/atlas/frame';
import { shareIdenticalLayers, resolveStreetLayoutForLayer } from '../../src/engine/streetLayoutRef';
import { validateDocument, type StreetSegment } from '../../src/schema';

const seed = 'emerald-crown-108';
const cityBlueprint = normalizeCityBlueprintSpec({
  title: '书院城', settlementKind:'city', morphology:'imperial_grid', urbanPattern:true,
  cityScale:'grand_city', wallRings:1, waterFeatureMode:'none', stackMode:'single',
  tiers:[{id:'surface',label:'城区',zIndex:0,shortCode:'1F',role:'outer',radiusRatio:1}],
  landmarks:[{id:'lib',tierId:'surface',name:'明远阁',category:'library',size:'large'}],
  namedStreets:[],
});
const makeCity = () => generateSettlementStreetMap({seed, title:'书院城', cityBlueprint, settlementKind:'city'});

describe('社区生成器与本地工程联动',()=>{
  it('uses upstream dry land and rail geometry even for a riverside design',()=>{
    const track:StreetSegment={id:'survey-track',kind:'rail',width:3,points:[[0,170],[910,140],[1600,155]],sourceRouteId:'parent'};
    const d = generateSettlementStreetMap({seed, settlementKind:'city',cityBlueprint:{
      ...cityBlueprint,morphology:'river_metropolis',waterFeatureMode:'through_river',wallRings:0,
    },survey:{water:[],roads:[track],arid:true,contours:[]}});
    const l=buildRenderScene(d).streetLayout!;
    expect(l.waterFeatures).toHaveLength(0);
    expect(l.streets.find(r=>r.sourceRouteId==='parent')?.points).toEqual(track.points);
    expect(l.microContours).toEqual([]);
  });

  it('derives an interior from the marked parent rather than guessing from its title',()=>{
    const doc=makeCity(),scene=buildRenderScene(doc);
    const anchor=scene.settlements.find(s=>s.name==='明远阁')!;
    expect(anchor).toBeDefined();
    const r=materializeChildNode(createAtlasManifest(doc),doc,scene,{
      anchorRef:{layer:'settlements',entityId:anchor.id,position:anchor.position},
      title:'明远阁',scaleKind:'interior',
    });
    expect(r.node.generatorId).toBe('interior-floorplan');
    const interior=buildRenderScene(r.document).streetLayout?.interiorPlan;
    expect(interior?.rooms.some(room=>/图书|阅览|讲堂|藏书/.test(room.name))).toBe(true);
    expect(interior?.widthMeters).toBeGreaterThan(0);
    expect(meters(r.document)).toBeCloseTo(meters(projectDoc(r.document)),6);
    expect(r.node.metersPerUnit).toBeCloseTo(meters(r.document),5);
    expect(resolveStreetLayoutForLayer(r.document,'floor-7f')).toBeUndefined();
    const saved=shareIdenticalLayers(projectDoc(r.document));
    const layers = saved.extensions['wms.streetLayoutsByLayer']!;
    expect(layers[saved.view.activeZLayerId!]).toBe(saved.extensions['wms.streetLayout']);
    const changed=projectDoc(r.document);
    const layer=changed.extensions['wms.streetLayoutsByLayer']![saved.view.activeZLayerId!] as Record<string,unknown>;
    layer.handEdit='keep';
    expect(shareIdenticalLayers(changed)).toBe(changed);
  });

  it('keeps drawn footprints and projects the exact same roof polygons into a district',()=>{
    const d=makeCity(),l=buildRenderScene(d).streetLayout!;
    const b=l.blocks.find(block=>block.buildings.length>0)!;
    expect(b).toBeDefined();
    b.buildings[0].manual=true;
    b.buildings[0].id='drawn-by-hand';
    const all=synthesizeFineUrbanBuildings(l);
    expect(all.buildings.find(h=>h.id==='drawn-by-hand')).toEqual(b.buildings[0]);
    const exemplar=all.buildings.find(h=>h.crownPoly?.length && !h.manual)!;
    expect(exemplar).toBeDefined();
    const frame=makeFrame(d,exemplar.polygon[0],900,600,meters(d)/4);
    const district=projectDistrict(l,frame);
    expect(district.fineBuildingSeed).toBeUndefined();
    const roof=synthesizeFineUrbanBuildings(district).buildings.find(h=>h.id===exemplar.id)!;
    expect(roof).toBeDefined();
    for (let i=0;i<roof.crownPoly!.length;i++) {
      const p=toParent(frame,roof.crownPoly![i]);
      expect(p[0]).toBeCloseTo(exemplar.crownPoly![i][0],6);
      expect(p[1]).toBeCloseTo(exemplar.crownPoly![i][1],6);
    }
  });

  it('does not describe a city without a political layer as wilderness in chat',()=>{
    const d=makeCity(),scene=buildRenderScene(d);
    const map=mapDocumentToBaseMap(d,scene);
    const snapshot=mapDocumentToSnapshotAtTick(d,scene);
    const query={placeId:map.places[0].placeId};
    const text=describeLocationAtTick(map,snapshot,snapshot.tick,query,{locale:'zh',spoilers:false});
    expect(text).toContain('街道图');
    expect(text).not.toContain('无主荒地');
    expect(describeLocationAtTick(map,snapshot,snapshot.tick,query,{locale:'en'})).toContain('street map');
  });

  it('keeps modern decks flat up close and separates same-seed drafts by design',()=>{
    const design=generateSettlementStreetMap({seed, settlementKind:'city',cityBlueprint:{
      ...cityBlueprint,morphology:'modern_metropolis', morphologySubtype:'riverbend_cbd',wallRings:0,
    }});
    expect(design.meta.id).not.toBe(makeCity().meta.id);
    const prepared=getPreparedStreetBuildings(buildRenderScene(projectDoc(design)).streetLayout!);
    const idx=prepared.buildings.findIndex(b=>b.roofStyle==='flat_stepped' && b.crownPoly?.length);
    expect(idx).toBeGreaterThanOrEqual(0);
    for (const fine of [true,false]) {
      expect(getBuildingFacets(prepared,idx,fine)).toEqual({ridge:null,shadedPoly:null});
    }
  });

  it('distinguishes new relief from legacy terrain in both storage and hot caches',()=>{
    const base=generateDocument(seed,{cellCount:1300,hydrologyModel:'classic'});
    const revised=structuredClone(base);
    revised.generator.params.hydrologyModel='relief';
    const original=buildRenderScene(base);
    const next=buildRenderScene(projectDoc(revised));
    expect(next.cells.some((c,i)=>c.isLand && c.moisture!==original.cells[i].moisture)).toBe(true);
    delete base.generator.params.hydrologyModel;
    const previous=buildRenderScene(projectDoc(base));
    expect(previous.cells.map(c=>c.moisture)).toEqual(original.cells.map(c=>c.moisture));
    expect(previous.rivers).toEqual(original.rivers);
  });
});

function projectDoc(doc: ReturnType<typeof makeCity>) {
  const result=validateDocument(JSON.parse(JSON.stringify(doc)));
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return result.document;
}
