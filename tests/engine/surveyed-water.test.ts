import {layoutVisibleLabels} from '../../src/renderer/labels';
import {trimBankLots} from '../../src/generators/city/surveyQuays';
import type {StreetLayoutScene, Vec2} from '../../src/schema';
import {describe, expect, it} from 'vitest';
import {coordinatePlan} from '../../src/adapters/worldbook/reconstruction';
import {localWaters} from '../../src/adapters/worldbook/waterfront';
import {buildRenderScene, createAtlasManifest, materializeChildNode} from '../../src/engine';
import {meters, toWorld} from '../../src/engine/atlas/frame';
import {getWindow} from '../../src/engine/atlas/terrain';
import {shareAtlas} from '../../src/engine/atlas/share';
import {distanceToPolyline, pointInPolygon} from '../../src/engine/geometry';
import {sampleTerrainAtPoint} from '../../src/engine/world/contoursAndBathymetry';
import {reconstructWorld} from '../../src/state/hooks/reconstructWorld';

describe('source-constrained water at different scales', () => {
  it('distinguishes local evidence, negation, inland ports and explicit overrides', () => {
    expect(localWaters('city', '银湾河南岸，废弃的海港码头')).toMatchObject({
      waterfront:'river', bank:'south', watercourse:'银湾河',
    });
    expect(localWaters('port', '内河港')).toMatchObject({waterfront:'river'});
    expect(localWaters('port', '不临海的内陆港')).toEqual({waterfront:'none'});
    expect(localWaters('port', '云海上的空港')).toEqual({waterfront:'none'});
    expect(localWaters('port', '沙海东部港口城邦')).toMatchObject({waterfront:'sea'});
    expect(localWaters('city', '河海交汇')).toMatchObject({waterfront:'estuary'});
    expect(localWaters('town', '山中集市', '在庭院内设有池塘。废弃水道')).toEqual({});
    expect(localWaters('city', '深水港', '', 'none')).toEqual({waterfront:'none'});
  });

  it('keeps a harbour symbol visible when a realm label shares its anchor', () => {
    const position: Vec2 = [210,170];
    const labels = layoutVisibleLabels([
      {id:'realm',entityId:'r',text:'沿海邦联',layer:'realms',position,style:'realm',fontSize:18,priority:95},
      {id:'port',entityId:'p',text:'北埠',layer:'settlements',position,style:'city',fontSize:12.5,priority:76},
    ],.74);
    expect(labels).toHaveLength(2);
    expect(labels.find(l=>l.id==='realm')?.quadrant).not.toBe('center');
  });

  it('splits a farm at a narrow river even when its corners miss the water, without editing protected lots', () => {
    const block = {id:'field',kind:'farm' as const,polygon:[[1,1],[20,1],[20,20],[1,20]] as Vec2[],buildings:[]};
    const stream:Vec2[]=[[14,0],[16,0],[16,25],[14,25]];
    const layout:StreetLayoutScene = {settlementKind:'town',style:'walled_city',streets:[],waterFeatures:[{id:'channel',kind:'river',polygon:stream}],
      blocks:[block,{...block,id:'protected',manual:true}]};
    trimBankLots(layout);
    expect(layout.blocks).toHaveLength(2);
    expect(Math.max(...layout.blocks[0].polygon.map(p=>p[0]))).toBeLessThan(14);
    expect(pointInPolygon([3,3],layout.blocks[0].polygon)).toBe(true);
    expect(layout.blocks[1].polygon).toEqual(block.polygon);
  });

  it('carries the same shore and channel into streets, shipping, sampling and a clean copy', () => {
    const width=240,height=160;
    const land=Uint8Array.from({length:width*height},(_,i)=>Number(i%width>25&&i%width<180&&Math.floor(i/width)>15&&Math.floor(i/width)<150));
    const plan=coordinatePlan({width,height,spanWidthKm:12400,anchors:[
      {name:'北埠',kind:'port',nx:.744,ny:.31},
      {name:'南埠',kind:'port',nx:.744,ny:.67},
      {name:'河城',kind:'city',waterfront:'river',nx:.51,ny:.52},
      {name:'旱城',kind:'city',nx:.33,ny:.3,waterfront:'none'},
      {name:'内陆矛盾',kind:'port',nx:.40,ny:.72},
    ]});
    plan.preferredPairs.push({fromName:'北埠',toName:'南埠',kind:'sea_lane'});
    const {document:world,scene}=reconstructWorld(plan,{seed:'tide-scale',eraPreset:'steam',
      params:{hydrologyModel:'relief'},raster:{width,height,land,ice:new Uint8Array(land.length)}});
    const atlas=createAtlasManifest(world);
    expect(world.extensions['wms.reconstruction'].unresolvedWater).toEqual(['内陆矛盾']);
    const ships=scene.routes.filter(r=>r.kind==='sea_lane');
    expect(ships).toHaveLength(1);
    const dry=(p:[number,number])=>scene.landmasses.some(l=>pointInPolygon(p,l.points));
    for (const route of ships) {
      for (let i=1;i<route.waypoints.length;i++) {
        const [x,y]=route.waypoints[i-1], [u,v]=route.waypoints[i];
        for(let j=1;j<20;j++) expect(dry([x+(u-x)*j/20,y+(v-y)*j/20])).toBe(false);
      }
    }
    const setbacks:number[]=[];
    for (const {position,id,name} of world.layers.settlements) {
      const source=plan.sites.find(s=>s.name===name)!;
      expect(position).toEqual([source.nx*scene.width,source.ny*scene.height]);
      expect(dry(position)).toBe(true);
      const region=materializeChildNode(atlas,world,scene,{
        anchorRef:{layer:'regions',entityId:'area-'+id,position,focusSettlementId:id},scaleKind:'region',
      });
      const here=region.document.layers.settlements.find(a=>a.id===id)!;
      const city=materializeChildNode(region.manifest,region.document,buildRenderScene(region.document),{
        parentNodeId:region.node.nodeId,anchorRef:{layer:'settlements',entityId:id,position:here.position},
        scaleKind:'settlement',
      });
      const sc=buildRenderScene(city.document), waters=sc.streetLayout!.waterFeatures;
      const frame=getWindow(city.document)!.frame;
      expect(meters(city.document)*frame.zoom).toBeCloseTo(meters(region.document),7);
      if (name.endsWith('埠')) {
        expect(scene.labels.find(l=>l.entityId===id&&l.layer==='settlements')?.style).toBe('city');
        setbacks.push(Math.round(meters(world)*Math.min(...scene.landmasses.map(c=>distanceToPolyline(position,c.points)))));
        const harbor=waters.find(w=>w.kind==='harbor')!;
        expect(harbor.piers?.length).toBeGreaterThan(0);
        let wet=0;
        for(let x=40;x<sc.width;x+=80) for(let y=51;y<sc.height;y+=100) {
          const p=toWorld(frame,[x,y]);
          const sea=pointInPolygon([x,y],harbor.polygon);
          expect(dry(p)).toBe(!sea);
          expect(sampleTerrainAtPoint(scene,...p)?.isLand).toBe(!sea);
          if(sea) wet++;
        }
        expect(wet).toBeGreaterThan(10);
      } else if (name==='河城') {
        expect(waters).toHaveLength(1);
        const river=scene.rivers.find(r=>r.id===waters[0].id)!;
        expect(waters[0].centerline?.length).toBeGreaterThan(2);
        for (const p of waters[0].centerline!) {
          expect(distanceToPolyline(toWorld(frame,p),river.points)).toBeLessThan(1e-6);
        }
      } else {
        expect(waters).toHaveLength(0);
      }
    }
    expect(new Set(setbacks).size).toBe(2);
    expect(setbacks.every(d=>d>0&&d<800)).toBe(true);
    const {nodes}=shareAtlas(atlas,{[atlas.rootNodeId]:world});
    const shared=nodes[atlas.rootNodeId];
    expect(shared.extensions['wms.reconstruction'].anchors).toBeUndefined();
    const copy=buildRenderScene(shared);
    expect(copy.landmasses).toEqual(scene.landmasses);
    expect(copy.rivers.map(r=>r.points)).toEqual(scene.rivers.map(r=>r.points));
  },20000);
});
