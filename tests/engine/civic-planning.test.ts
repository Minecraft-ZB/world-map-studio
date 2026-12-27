import { describe, expect, it } from 'vitest';
import { dist } from '../../src/engine/geometry';
import { synthesizeFineUrbanBuildings } from '../../src/generators/city/fineBuildingSynthesizer';
import { buildPolyCache, pointInPolyCache, polyPolylineCloserThan, segSegDistSqXY, signedArea } from '../../src/generators/city/geometry';
import { solveMegacityLabels } from '../../src/renderer/city/geometry/labelPlacement';
import { indexWorldbookText, queryWorldbookForCity } from '../../src/adapters';
import { generateSettlementStreetMap, STREET_LAYOUT_EXTENSION_KEY } from '../../src/engine';
import { buildCityBlueprintFromWorldbookQuery, resolveCityRebuildSeed } from '../../src/state/hooks/studioHelpers';
import type { StreetLayoutScene } from '../../src/schema';

function buildTown() {
  const title = '秋陵城';
  const rows = [
    ['[城市] 秋陵城', '古老的王都，有两道城墙，穿城而过的河道与运河纵横交错。\n外环区: 位于城墙之外，商旅云集。\n中城区:\n  西南工业区:\n    风箱巷: 著名的工坊街道\n  东部商业区:\n    谷物集市: 交易粮食\n内城区: 王室领地\n石窟区: 位于王城地下'],
    ['[地标] 秋陵城-云松城堡', '位置: 内城区中心，地势最高处\n环境: 四座高塔环绕内庭。'],
    ['[地标] 秋陵城-谷物集市', '位置: 中城区-东部商业区。\n环境: 粮食交易市场。'],
    ['[地标] 秋陵城-芦苇码头', '位置: 外环区-柳叶河畔\n环境: 货运码头有多座栈桥。'],
    ['[地标] 秋陵城-风箱巷', '位置: 中城区-西南工业区\n环境: 一条工坊街道。'],
    ['[地标] 秋陵城-风鸣城墙', '外城墙有两座大门，是外环区与城镇的防线。'],
    ['[地标] 秋陵城-铸金城墙', '内城墙隔断中城区和内城区。'],
  ];
  const entries = rows.map(([comment,content],uid) => ({uid,comment,content,key:[title,comment.split('-').at(-1)]}));
  const index = indexWorldbookText(JSON.stringify({ entries }), 'town.json');
  const query = queryWorldbookForCity(index, title);
  const bp = buildCityBlueprintFromWorldbookQuery(query, {cityTitle:title,settlementKind:'capital'});
  const town = generateSettlementStreetMap({
    seed:'old-city',title,settlementKind:'capital',scaleKind:'settlement',
    childBounds:{width:1600,height:1000},cityBlueprint:bp,
  });
  return {bp,projection:town.view.cityProjection,layout:town.extensions[STREET_LAYOUT_EXTENSION_KEY] as unknown as StreetLayoutScene};
}

describe('Worldbook town planning on a constrained waterfront', () => {
  it('retains the inherited seed for a worldbook rebuild unless explicitly changed', () => {
    const seed='old-city::node-port';
    expect(resolveCityRebuildSeed(seed,{isReroll:false})).toBe(seed);
    expect(resolveCityRebuildSeed(seed,{isReroll:false,seed:'sunset'})).toBe('sunset');
    expect(resolveCityRebuildSeed(seed,{isReroll:true})).not.toBe(seed);
  });
  const {bp,layout,projection} = buildTown();
  const walls = layout.walls!;
  const [outer, inner] = walls.map(w => buildPolyCache(w.outerRing));
  const keep = layout.landmarks!.find(l=>l.name==='云松城堡')!;
  const port = layout.landmarks!.find(l=>l.name==='芦苇码头')!;

  it('reserves the entire precinct in its ward and shrinks a tight lot instead of moving it outside', () => {
    expect(projection).toBe('birdseye');
    expect(layout.planningWarnings).toEqual([]);
    expect(walls.map(w=>w.label)).toEqual(['风鸣城墙','铸金城墙']);
    expect(walls[0].gates).toHaveLength(2);
    expect(layout.landmarks!.map(l=>l.name).sort()).toEqual(['云松城堡','谷物集市','芦苇码头'].sort());
    expect(keep.courtyard!.every(p=>pointInPolyCache(...p,inner))).toBe(true);
    expect(port.courtyard!.every(p=>!pointInPolyCache(...p,outer))).toBe(true);
    const river = layout.waterFeatures.find(w=>w.name==='柳叶河')!;
    expect(river.piers!.some(pier=>dist(port.position,pier[0])<40)).toBe(true);
    for (const lm of layout.landmarks!) {
      expect(layout.streets.some(st=>polyPolylineCloserThan(lm.footprint,st.points,st.width/2))).toBe(false);
      const lot=layout.precincts!.find(p=>p.id===lm.id)!;
      expect(layout.streets.filter(st=>st.points.some(p=>dist(p,lot.entrance)<0.1)).length).toBeGreaterThanOrEqual(2);
    }
  });

  it('expands the inhabited fringe and joins old and new routes on dry land', () => {
    const edge=layout.urbanBoundary!;
    expect(edge[0]).toEqual(edge.at(-1));
    expect(edge.every(([x,y])=>x>=0 && y>=0 && x<=1600 && y<=1000)).toBe(true);
    expect(Math.abs(signedArea(edge))).toBeGreaterThan(Math.abs(signedArea(walls[0].outerRing))*1.5);
    const roads=layout.streets.filter(st=>st.id.startsWith('st-growth-'));
    expect(roads.some(s=>s.points.length>2)).toBe(true);
    expect(roads.some(s=>s.points.length===2 && s.kind==='arterial')).toBe(true);
    for(const s of roads) {
      expect(layout.waterFeatures.some(f=>polyPolylineCloserThan(f.polygon,s.points,s.width/2))).toBe(false);
      const end=s.points.at(-1)!;
      expect(layout.streets.some(t=>t!==s && t.kind!=='rail' &&
        t.points.slice(1).some((b,i)=>segSegDistSqXY(...end,...end,...t.points[i],...b)<=(t.width/2)**2))).toBe(true);
    }
    const again=buildTown().layout;
    expect(again.streets.filter(st=>st.id.startsWith('st-growth-'))).toEqual(roads);
  });

  it('retains outlying street fronts even on a floor with a tight building budget', () => {
    const reduced={...layout,tierMeta:{...layout.tierMeta!,zIndex:1,radiusRatio:0.4}};
    const dense=synthesizeFineUrbanBuildings(layout,layout.fineBuildingSeed).buildings;
    const sparse=synthesizeFineUrbanBuildings(reduced,layout.fineBuildingSeed).buildings;
    expect(sparse.length).toBeLessThan(dense.length/2);
    const populated=(list:typeof dense)=>new Set(list.filter(b=>b.id.startsWith('fb-'))
      .map(b=>b.plot?.blockId ?? b.id.slice(0,b.id.lastIndexOf('-'))));
    for (const list of [dense,sparse]) {
      const byId=new Map(list.map(b=>[b.id,b]));
      expect(byId.size).toBe(list.length);
      const paired=list.filter(b=>b.plot?.partyWallWith);
      expect(paired.length).toBeGreaterThan(0);
      for(const b of paired) {
        const neighbour=byId.get(b.plot!.partyWallWith!)!;
        expect(neighbour.plot?.partyWallWith).toBe(b.id);
        expect(neighbour.plot?.blockId).toBe(b.plot?.blockId);
        const shared=b.polygon.slice(0,-1).filter(p=>neighbour.polygon.some(q=>dist(p,q)<1e-5));
        expect(shared).toHaveLength(2);
        expect(b.plot!.entrance).not.toEqual(neighbour.plot!.entrance);
      }
    }
    const original=populated(dense),limited=populated(sparse);
    expect(original.size).toBeGreaterThan(1000);
    expect([...original].filter(id=>!limited.has(id)).length).toBeLessThan(original.size*0.03);
    expect(['mansard','gable','hip','shed','pavilion','terrace'].every(form=>dense.some(b=>b.roofForm===form))).toBe(true);
    expect(dense.some(b=>b.polygon.length>5 && b.zoneArchetype==='residential_middle')).toBe(true);
    expect(dense.some(b=>b.roofForm==='shed' && b.zoneArchetype!=='workshop_harbor')).toBe(false);
  });

  it('keeps ward directions, a named lane and an underground district distinct from buildings', () => {
    expect(bp.spatialPlan?.wards.find(w=>w.name==='风箱巷')).toMatchObject({ring:'middle',direction:'southwest',street:true});
    expect(layout.streets.filter(s=>s.name).map(s=>s.name)).toEqual(['风箱巷']);
    const lane=layout.streets.find(s=>s.name==='风箱巷')!;
    expect(lane.points[0][0]).toBeLessThan(keep.position[0]);
    expect(lane.points[0][1]).toBeGreaterThan(keep.position[1]);
    expect(bp.tiers.some(t=>t.zIndex===-1 && t.label==='石窟区')).toBe(true);
    expect(layout.verticalLinks?.length).toBeGreaterThan(0);
    expect(layout.districtLabels!.every(d=>d.name!=='石窟区')).toBe(true);
  });

  it('keeps the castle title inside the same wall and regenerates deterministic lots', () => {
    const labels = solveMegacityLabels({...layout,projection},{scaleComp:1,sceneWidth:1600,sceneHeight:1000});
    const tag=labels.landmarks.find(t=>t.landmark.id===keep.id)!;
    expect(pointInPolyCache(...tag.anchor,inner)).toBe(true);
    expect(labels.linear.some(t=>t.name==='柳叶河')).toBe(true);
    expect(buildTown().layout.precincts).toEqual(layout.precincts);
  });
});
