import { landApproaches } from '../../src/generators/city/metroNetwork';
import { createPrng } from '../../src/engine/prng';
import { neighbourhoodLots } from '../../src/generators/city/metroGrain';
import { marineFront } from '../../src/generators/city/metroCoast';
import { describe, expect, it } from 'vitest';
import { buildRenderScene, createAtlasManifest, generateDocument, materializeChildNode } from '../../src/engine';
import { dist, pointInPolygon, signedPolygonArea } from '../../src/engine/geometry';
import { DEFAULT_STUDIO_SEED } from '../../src/state/hooks/studioHelpers';
import { connectDistricts } from '../../src/generators/city/metroTopology';
import { plantStreetEdges } from '../../src/generators/city/riverfront';
import { settleCorners } from '../../src/generators/city/metroCorners';
import { accessRoads,parcelGrid,estateRoofs } from '../../src/generators/city/metroParcels';
import { pointToSegDistSq,polyPolyCloserThan,polySegCloserThan } from '../../src/generators/city/geometry';
import { projectDistrict } from '../../src/engine/atlas/district';
import { makeFrame,toParent } from '../../src/engine/atlas/frame';
import { drawMetroPlan } from '../../src/renderer/city/metroPlan';
import type { StreetLayoutScene,StreetWaterFeature,Vec2 } from '../../src/schema';

const patterns=[undefined,'lanes','courts','avenues','gardens'] as const;

function sample(kind:'capital'|'port'){
  const root=generateDocument(DEFAULT_STUDIO_SEED,
    {modernExtent:'region',realmCount:6,settlementDensity:.72,roadDensity:'dense'},
    {eraPreset:'modern',themeId:'modern-atlas'});
  const town=root.layers.settlements.find(s=>s.kind===kind)!;
  const region=materializeChildNode(createAtlasManifest(root),root,buildRenderScene(root),{
    anchorRef:{layer:'regions',entityId:'study',focusSettlementId:town.id,position:town.position},scaleKind:'region'});
  const map=region.document,scene=buildRenderScene(map);
  const {document}=materializeChildNode(region.manifest,map,scene,{
    anchorRef:{layer:'settlements',entityId:town.id,position:map.layers.settlements.find(t=>t.id===town.id)!.position},
    scaleKind:'settlement'});
  const layout=buildRenderScene(document).streetLayout!;
  return {document,layout};
}

function coverage(layout:StreetLayoutScene,select:(access:number)=>boolean){
  let area=0,roofs=0;
  for(const b of layout.blocks){
    if(!b.fabric?.gradient||!select(b.fabric.coverage))continue;
    area+=Math.abs(signedPolygonArea(b.polygon));
    const {spans,depth,wings,annexes}=estateRoofs(b,layout.metersPerUnit!,true);
    const width=(v:Vec2[])=>{
      let len=0;
      for(let i=1;i<v.length;i+=2)len+=dist(v[i-1],v[i]);
      return len;
    };
    roofs+=depth*(width(spans.flat())+.48*width(wings)+.35*width(annexes));
  }
  expect(area).toBeGreaterThan(0);
  return roofs/area;
}

describe('modern city morphology at physical scale',()=>{
  it('joins two independently surveyed grids on the same bent district boundary',()=>{
    const district=(x:number,theta:number,seed:string)=>{
      const ring:Vec2[]=[[x,0],[x+90,0],[x+90,150],[x,150]];
      return neighbourhoodLots(ring,[x+45,75],theta,14,12,[],createPrng(seed),30,180,150);
    };
    const left=district(0,.1,'left'),right=district(90,.6,'right');
    const leftMax=Math.max(...left.flatMap(q=>q.lot.map(p=>p[0])));
    const rightMin=Math.min(...right.flatMap(q=>q.lot.map(p=>p[0])));
    expect(leftMax-rightMin).toBeGreaterThan(1);
    const bearings=new Set(left.map(q=>q.bearing));
    expect(bearings.size).toBeGreaterThan(4);
    const area=[...left,...right].reduce((a,q)=>a+signedPolygonArea(q.lot),0);
    expect(area).toBeLessThanOrEqual(180*150+.01);
    expect(area).toBeGreaterThan(.98*180*150);
    for(const p of [[89,27],[92,61],[88,100],[90.25,117]] as Vec2[]){
      expect([...left,...right].filter(q=>pointInPolygon(p,q.lot))).toHaveLength(1);
    }
    expect(district(0,.1,'left')).toEqual(left);
  });

  it('reserves dry, road-served backland only, and suppresses tidal flats on steep coasts',()=>{
    const sample=(grade:number,road:boolean)=>{
      const sea:StreetWaterFeature={id:'bay',kind:'harbor',polygon:[[0,260],[800,260],[800,500],[0,500]]};
      const base:StreetLayoutScene={settlementKind:'port',style:'modern_city',eraPreset:'modern',
        cityModel:'modern',metersPerUnit:20,blocks:[],walls:[],waterFeatures:[sea],streets:road?
          [{id:'avenue',kind:'arterial',points:[[0,180],[800,180]],width:1.5}]:[]};
      const heights=Array.from({length:9*6},(_,i)=>Math.max(0,260-Math.floor(i/9)*100)*20*grade);
      const {site}=marineFront(base,sea,800,500,20,()=>.27,()=>true,2,
        {nx:8,ny:5,heights,width:800,height:500});
      return {site,tide:sea.tide!};
    };
    const plain=sample(.006,true),cliff=sample(.45,true);
    expect(plain.site).toBeDefined();
    expect(plain.tide.flats.length).toBeGreaterThan(0);
    expect(plain.tide.shelf.every(s=>s[0][1]===260&&s[1][1]===260)).toBe(true);
    expect(cliff.site).toBeUndefined();
    expect(cliff.tide.flats).toHaveLength(0);
    expect(sample(.006,false).site).toBeUndefined();
  });

  it('routes coastal feeders to wet mouths, keeps hubs dry and carries channels into wards',()=>{
    const {layout:l,document}=sample('port');
    const waters=new Map(l.waterFeatures.map(w=>[w.id,w]));
    const local=l.waterFeatures.filter(f=>f.drainsTo);
    expect(local.length).toBeGreaterThanOrEqual(8);
    expect(local.filter(w=>waters.get(w.drainsTo!)?.kind==='harbor').length).toBeGreaterThanOrEqual(3);
    expect(local.filter(w=>waters.get(w.drainsTo!)?.drainsTo).length).toBeGreaterThanOrEqual(3);
    expect(l.waterFeatures.some(f=>f.kind==='harbor'&&f.banks?.length)).toBe(true);
    expect(l.streets.some(s=>s.name==='滨海路')).toBe(true);
    const frontages=l.blocks.filter(b=>b.fabric?.pattern==='frontage');
    expect(frontages.length).toBeGreaterThan(0);
    for(const lot of frontages){
      const roofs=estateRoofs(lot,l.metersPerUnit!,true);
      expect(roofs.wings.length+roofs.annexes.length).toBeGreaterThan(0);
    }
    const smallDecks=local.flatMap(f=>f.bridges??[]).filter(b=>!b.railId&&b.width*l.metersPerUnit!<24);
    expect(smallDecks.length).toBeGreaterThan(0);
    for(const deck of smallDecks){
      expect(deck.length!*l.metersPerUnit!).toBeLessThanOrEqual(166);
    }
    for(const f of local){
      expect(f.riverWidths!.length).toBe(f.centerline!.length);
      expect(f.riverWidths![0]).toBeLessThan(f.riverWidths!.at(-1)!);
      const seen=new Set<string>();
      let channel=f;
      while(channel.drainsTo){
        expect(seen.has(channel.id)).toBe(false);
        seen.add(channel.id);
        const to=waters.get(channel.drainsTo)!;
        expect(pointInPolygon(channel.centerline!.at(-1)!,to.polygon)).toBe(true);
        channel=to;
      }
      expect(channel.kind).toBe('harbor');
    }
    for(const f of l.waterFeatures){
      expect(l.metropolis!.hubs.some(p=>pointInPolygon(p,f.polygon))).toBe(false);
      expect(l.blocks.some(b=>polyPolyCloserThan(f.polygon,b.polygon,.05))).toBe(false);
      expect(l.streets.some(s=>s.stops?.some(p=>pointInPolygon(p,f.polygon)))).toBe(false);
    }
    const sea=l.waterFeatures.find(f=>f.tide)!;
    const {shelf,flats}=sea.tide!;
    expect(shelf.length).toBeGreaterThan(20);
    expect(flats.some(f=>f.reeds&&f.creeks.length>0)).toBe(true);
    expect(flats.some(f=>!f.reeds)).toBe(true);
    const channels=l.waterFeatures.filter(f=>f!==sea);
    const terminal=l.blocks.find(b=>b.terminal)!;
    const port=terminal.terminal!;
    expect(port.seaId).toBe(sea.id);
    const localStreets=l.streets.filter(s=>!s.sourceRouteId&&!s.elevated&&(s.kind==='arterial'||s.railService==='tram'));
    expect(localStreets.filter(s=>s.points.slice(1).some((q,i)=>
      polySegCloserThan(sea.polygon,...s.points[i],...q,s.width/2))).map(s=>s.id)).toEqual([]);
    expect(port.stacks.length).toBeGreaterThan(8);
    expect(terminal.buildings.length).toBeGreaterThanOrEqual(3);
    expect(port.breakwater.every(p=>pointInPolygon(p,sea.polygon))).toBe(true);
    const gate=l.streets.find(s=>s.id===port.gateRoad)!;
    const link=l.streets.find(s=>s.name==='疏港路')!;
    expect(link.points.every(p=>l.waterFeatures.every(f=>!pointInPolygon(p,f.polygon)))).toBe(true);
    expect(gate.points.some(p=>dist(p,link.points[0])<.001)).toBe(true);
    expect(l.streets.some(s=>s.kind==='arterial'&&s.points.some(p=>dist(p,link.points.at(-1)!)<.001))).toBe(true);
    for(const [i,flat] of flats.entries()){
      expect(flat.polygon.every(p=>pointInPolygon(p,sea.polygon))).toBe(true);
      expect(flat.reeds?.every(p=>pointInPolygon(p,flat.polygon))??true).toBe(true);
      expect(channels.some(f=>polyPolyCloserThan(f.polygon,flat.polygon,8/l.metersPerUnit!))).toBe(false);
      expect(flats.slice(i+1).some(f=>polyPolyCloserThan(f.polygon,flat.polygon,.001))).toBe(false);
      expect(polyPolyCloserThan(port.quay,flat.polygon,50/l.metersPerUnit!)).toBe(false);
    }
    const g=l.surveyedRelief!;
    const heights=g.heights.filter((_,i)=>pointInPolygon([(i%(g.nx+1))*g.width/g.nx,
      Math.floor(i/(g.nx+1))*g.height/g.ny],sea.polygon));
    expect(heights.length).toBeGreaterThan(200);
    expect(Math.max(...heights)).toBe(0);
    const dockFrame=makeFrame(document,port.quay[0],1600,1000,5);
    const dock=projectDistrict(l,dockFrame).blocks.find(b=>b.id===terminal.id)!.terminal!;
    expect(dist(toParent(dockFrame,dock.stacks[0][1]),port.stacks[0][1])).toBeLessThan(1e-6);
    expect(port.fairway).toHaveLength(2);
    const [from,to]=port.fairway!;
    for(let i=0;i<=50;i++){
      const p:Vec2=[from[0]+(to[0]-from[0])*i/50,from[1]+(to[1]-from[1])*i/50];
      expect(pointInPolygon(p,sea.polygon)).toBe(true);
    }
    expect(flats.some(f=>polySegCloserThan(f.polygon,...from,...to,150/l.metersPerUnit!))).toBe(false);
    expect(dist(toParent(dockFrame,dock.fairway![1]),to)).toBeLessThan(1e-6);
    expect(local.filter(f=>f.drainsTo===sea.id).length).toBeLessThan(local.length*.58);
    const intertidal=flats.find(f=>f.reeds&&f.creeks.length)!;
    const flatFrame=makeFrame(document,intertidal.polygon[1],1600,1000,4);
    const projected=projectDistrict(l,flatFrame).waterFeatures.find(f=>f.id===sea.id)!.tide!;
    expect(projected.flats.some(b=>b.creeks.length&&
      dist(toParent(flatFrame,b.creeks[0][0]),intertidal.creeks[0][0])<1e-6)).toBe(true);
    const trunk=local.find(w=>waters.get(w.drainsTo!)?.kind==='harbor')!;
    const frame=makeFrame(document,trunk.centerline!.at(-1)!,1600,1000,3);
    const ward=projectDistrict(l,frame);
    const child=ward.waterFeatures.find(f=>f.id===trunk.id)!;
    expect(child.drainsTo).toBe(trunk.drainsTo);
    expect(dist(toParent(frame,child.centerline!.at(-1)!),trunk.centerline!.at(-1)!)).toBeLessThan(1e-6);
    expect(child.riverWidths!.at(-1)!*ward.metersPerUnit!).toBeCloseTo(trunk.riverWidths!.at(-1)!*l.metersPerUnit!,5);
  },20000);

  it('denies bridge spillover at the mouth without moving a surveyed crossing',()=>{
    const sea:StreetWaterFeature={id:'sea',kind:'harbor',polygon:[[0,50],[120,50],[120,90],[0,90]]};
    const river:StreetWaterFeature={id:'channel',kind:'canal',drainsTo:'sea',
      polygon:[[60,0],[65,0],[65,51],[60,51]],bridges:[{position:[62,50],angle:0,length:8,width:1.4}]};
    const points:Vec2[]=[[0,41],[110,57]];
    const road={id:'transit-0',kind:'arterial' as const,width:1.2,points};
    const plan={waterFeatures:[sea,river],streets:[road,{...road,id:'atlas',sourceRouteId:'parent'}]} as StreetLayoutScene;
    landApproaches(plan,30);
    expect(plan.streets).toHaveLength(2);
    expect(plan.streets[1].points).toEqual(points);
    const run=plan.streets[0].points;
    expect(run[0]).toEqual(points[0]);
    expect(run.at(-1)![0]).toBeGreaterThan(40);
    expect(run.slice(1).some((b,i)=>polySegCloserThan(sea.polygon,...run[i],...b,.6))).toBe(false);
  });

  it('breaks up through grids into connected groups with different housing on the same site',()=>{
    const block:StreetLayoutScene['blocks'][number]={id:'estate',kind:'residential',buildings:[],
      polygon:[[0,0],[1470,0],[1470,1410],[0,1410]],fabric:{seed:621,angle:0,coverage:.78,gradient:[0,0]}};
    const original=accessRoads(parcelGrid(block,1));
    expect(original.every(([, ,start,end])=>start&&end)).toBe(true);
    const profiles=new Set<string>();
    for(const pattern of patterns.slice(1)){
      const site={...block,fabric:{...block.fabric!,pattern}};
      const grid=parcelGrid(site,1),roads=accessRoads(grid);
      expect(grid.sections.length).toBeGreaterThan(3);
      const through=roads.filter(([, ,start,end])=>start&&end);
      expect(through.length).toBeLessThan(original.length*.55);
      const collected=(p:Vec2)=>through.some(([a,b])=>dist(a,p)+dist(p,b)-dist(a,b)<1e-6);
      for(const [a,b,start,end] of roads){
        if(!start)expect(collected(a)).toBe(true);
        if(!end)expect(collected(b)).toBe(true);
      }
      const {wings,spans,annexes,courts}=estateRoofs(site,1,true);
      profiles.add([wings.length,spans.flat().length,annexes.length,courts.length].join('/'));
    }
    expect(profiles.size).toBe(4);
    expect(accessRoads(parcelGrid(block,1))).toEqual(original);
  });

  it('builds graded corner sites only along accessible kerbs outside water, gardens and rail reserves',()=>{
    const street={id:'street',kind:'street' as const,width:14,points:[[20,290],[1080,290]] as Vec2[]};
    const river:StreetWaterFeature={id:'river',kind:'river',polygon:[[400,0],[540,0],[540,600],[400,600]]};
    const park:StreetLayoutScene['blocks'][number]={id:'park',kind:'park',buildings:[],
      polygon:[[0,318],[390,440],[390,600],[0,600]]};
    const l:StreetLayoutScene={settlementKind:'port',style:'modern_city',eraPreset:'modern',
      cityModel:'modern',metersPerUnit:1,blocks:[park],walls:[],waterFeatures:[river],streets:[]};
    const build=(density:number)=>settleCorners(l,1100,600,()=>density,createPrng('corner'));
    build(1);
    l.streets=[street,{id:'rail',kind:'rail',width:20,points:[[760,0],[760,600]]}];
    build(.12);
    expect(l.blocks).toHaveLength(1);
    build(.73);
    const plots=l.blocks.slice(1);
    expect(plots.length).toBeGreaterThan(4);
    expect(plots.some(({polygon:p})=>Math.abs(dist(p[0],p[3])-dist(p[1],p[2]))>5)).toBe(true);
    for(const [i,b] of plots.entries()){
      expect(b.fabric?.pattern).toBe('frontage');
      const plan=estateRoofs(b,1,true);
      expect(plan.wings.length+plan.annexes.length).toBeGreaterThanOrEqual(2);
      for(const p of [river.polygon,park.polygon,...plots.slice(i+1).map(q=>q.polygon)])
        expect(polyPolyCloserThan(b.polygon,p,2)).toBe(false);
      for(const s of l.streets)
        expect(polySegCloserThan(b.polygon,...s.points[0],...s.points[1],s.width/2)).toBe(false);
    }
  });

  it('uses both banks without routing a dead end through the railway to reach the water',()=>{
    const l:StreetLayoutScene={settlementKind:'city',style:'modern_city',eraPreset:'modern',
      cityModel:'modern',metersPerUnit:1,blocks:[],walls:[],waterFeatures:[{
        kind:'river',id:'w',polygon:[[0,300],[800,300],[800,360],[0,360]],
        banks:[{kind:'quay',polygon:[[0,300],[800,300],[800,255],[0,255]],walk:[[0,280],[800,280]]},
          {kind:'quay',polygon:[[0,360],[800,360],[800,400],[0,400]],walk:[[0,380],[800,380]]}]
      }],streets:[
        {id:'top',points:[[100,0],[100,180]],width:10,kind:'street'},
        {id:'bottom',points:[[280,650],[280,520]],width:10,kind:'street'},
        {id:'barrier',points:[[560,0],[560,180]],width:10,kind:'street'},
        {id:'rail',points:[[450,200],[750,200]],width:20,kind:'rail'}
      ]};
    plantStreetEdges(l,800,650,createPrng('links'),()=>1);
    expect(l.streets.filter(s=>s.kind==='passage').map(s=>[s.points[0],s.points.at(-1)]))
      .toEqual([[[100,180],[100,280]],[[280,520],[280,380]]]);
    const f=l.waterFeatures[0];
    expect(l.streets.some(s=>s.points.slice(1).some((q,i)=>
      polySegCloserThan(f.polygon,...s.points[i],...q,s.width/2)))).toBe(false);
  });

  it('lands dry alleys on an actual quay road without crossing a wetland or a neighbouring plot',()=>{
    const l:StreetLayoutScene={settlementKind:'city',style:'modern_city',eraPreset:'modern',
      cityModel:'modern',metersPerUnit:1,walls:[],waterFeatures:[{
        kind:'river',id:'w',polygon:[[0,300],[800,300],[800,360],[0,360]],
        banks:[{kind:'wetland',polygon:[[0,300],[800,300],[800,220],[0,220]],walk:[[0,260],[800,260]]}]
      }],streets:[
        {id:'street',points:[[100,0],[100,120]],width:10,kind:'street'},
        {id:'other',points:[[480,0],[480,120]],width:10,kind:'street'},
        {id:'quay',points:[[0,220],[800,220]],width:18,kind:'street',corridor:'quay'}
      ],blocks:[{id:'garden',kind:'park',buildings:[],polygon:[[400,160],[530,160],[530,210],[400,210]]}]};
    plantStreetEdges(l,800,400,createPrng('wetland'),()=>1);
    expect(l.streets.filter(s=>s.kind==='passage').map(s=>s.points)).toEqual([[[100,120],[100,220]]]);
    expect(l.trees?.some(t=>t.kind==='grove'&&t.position[1]<210)).toBe(true);
  });

  it('keeps avenue trees clear of the full width of acute junctions and tram lines even inland',()=>{
    const l:StreetLayoutScene={settlementKind:'city',style:'modern_city',eraPreset:'modern',
      cityModel:'modern',metersPerUnit:1,blocks:[],waterFeatures:[],walls:[],streets:[
        {id:'east',kind:'arterial',width:28,points:[[0,250],[1000,250]]},
        {id:'tilt',kind:'arterial',width:34,points:[[0,150],[1000,350]]},
        {id:'rail',kind:'rail',width:15,points:[[700,0],[700,500]]}
      ]};
    plantStreetEdges(l,1000,500,createPrng('junction'),()=>1);
    expect(l.trees!.length).toBeGreaterThan(10);
    for(const t of l.trees!)for(const s of l.streets){
      expect(pointToSegDistSq(...t.position,...s.points[0],...s.points[1])).toBeGreaterThanOrEqual((s.width/2+t.radius)**2);
    }
  });

  it('brings an unscheduled coastal tram tail back to the quay without losing any stop',()=>{
    const end=(stop:number)=>{
      const l:StreetLayoutScene={settlementKind:'port',style:'modern_city',eraPreset:'modern',
        cityModel:'modern',metersPerUnit:1,blocks:[],walls:[],waterFeatures:[{
          id:'bay',kind:'harbor',polygon:[[0,500],[800,500],[800,600],[0,600]]
        }],streets:[
          {id:'main',points:[[100,0],[100,475]],width:28,kind:'arterial'},
          {id:'line',points:[[100,0],[100,475]],width:7,kind:'rail',hostStreetId:'main',
            stops:[[100,60],[100,stop]],railService:'tram'},
          {id:'quay',points:[[0,412],[620,412]],width:18,kind:'street',corridor:'quay'}
        ]};
      connectDistricts(l,new Map());
      expect(l.streets[0].points).toEqual(l.streets[1].points);
      return l.streets[0].points.at(-1);
    };
    expect(end(310)).toEqual([100,412]);
    expect(end(462)).toEqual([100,475]);
  });

  it('keeps roof and courtyard plans consistent between zoom levels and translated wards',()=>{
    let cross=0,along=0,courts=0,fields=0;
    for(const pattern of patterns)for(let seed=1;seed<=36;seed++){
      const b:StreetLayoutScene['blocks'][number]={id:'parcel',kind:'residential',buildings:[],
        polygon:[[0,0],[900,0],[900,840],[0,840]],fabric:{angle:0,seed,pattern,coverage:.74,gradient:[0,0]}};
      const plan=estateRoofs(b,1,true),far=estateRoofs(b,1,false);
      const local=estateRoofs({...b,polygon:b.polygon.map(([x,y])=>[x*4-424,y*4+152])},.25,true);
      const strokes=(p:typeof plan)=>[p.wings,p.annexes,...p.spans].flat();
      const lines=strokes(plan),near=strokes(local);
      expect(strokes(far)).toEqual(lines);
      expect(near.length).toBe(lines.length);
      expect(lines.every(([x,y],j)=>dist([x*4-424,y*4+152],near[j])<1e-6)).toBe(true);
      courts+=plan.courts.length;fields+=plan.fields.length;
      for(let i=0;i<lines.length;i+=2){
        if(Math.abs(lines[i][0]-lines[i+1][0])<.01)cross++;
        else along++;
      }
    }
    expect(cross/(cross+along)).toBeGreaterThan(.15);
    expect(cross/(cross+along)).toBeLessThan(.85);
    expect(courts).toBeGreaterThan(60);
    expect(fields).toBeGreaterThan(0);
    expect(fields).toBeLessThan(courts*.2);
  });

  it('keeps the full depth of every roof out of alleys, yards and neighbouring buildings',()=>{
    // Axis-aligned test lots give an independent rectangular collision check
    // for the batched roof segments, including the shorter return wings.
    type Rect=[number,number,number,number];
    const overlap=([l,b,r,t]:Rect,[x,y,u,v]:Rect)=>l<u&&x<r&&b<v&&y<t;
    const rect=([x,y]:Vec2,[u,v]:Vec2,width:number):Rect=>{
      const dx=x===u?width/2:0,dy=y===v?width/2:0;
      return [Math.min(x,u)-dx,Math.min(y,v)-dy,Math.max(x,u)+dx,Math.max(y,v)+dy];
    };
    let mixed=0;
    for(const pattern of patterns)for(let seed=1;seed<=100;seed++){
      const b:StreetLayoutScene['blocks'][number]={id:'corner',kind:seed%3?'residential':'commercial',buildings:[],
        polygon:[[0,0],[600,0],[600,530],[0,530]],fabric:{angle:0,seed,pattern,coverage:seed<=60?.76:.26,gradient:[0,0]}};
      const {paths,courts,fields,spans,wings,annexes,depth}=estateRoofs(b,1,true);
      const reserved:Rect[]=[...courts,...fields].map(p=>rect(p[0],p[2],0));
      for(let i=0;i<paths.length;i+=2)reserved.push(rect(paths[i],paths[i+1],3.6));
      for(const [p,q] of accessRoads(parcelGrid(b,1)))reserved.push(rect(p,q,9));
      if(wings.length&&spans.some(p=>p.length)&&paths.length)mixed++;
      const batches=[wings,annexes,spans.flat()];
      const widths=[depth*.48,depth*.35,depth];
      for(const [index,lines] of batches.entries())for(let i=0;i<lines.length;i+=2){
        const roof=rect(lines[i],lines[i+1],widths[index]);
        if(reserved.some(other=>overlap(other,roof)))throw Error('Overlapping roof at seed '+seed+' '+roof);
        reserved.push(roof);
      }
    }
    expect(mixed).toBeGreaterThan(30);
  });

  it('subdivides actual streets, tapers roof coverage, bounds logistics sites and distinguishes rail modes at 707%',()=>{
    const {layout:l,document}=sample('capital');
    const m=l.metersPerUnit!;
    expect(l.waterFeatures.some(w=>w.tide)).toBe(false);
    expect(l.blocks.some(b=>b.terminal)).toBe(false);
    const quays=new Set(l.streets.filter(s=>s.corridor==='quay').flatMap(s=>s.points.map(p=>p.join())));
    const approaches=new Set(l.streets.filter(s=>s.kind==='street'&&!s.corridor&&!s.id.startsWith('local-crossing-'))
      .flatMap(s=>s.points.map(p=>p.join())));
    const bridges=l.streets.filter(s=>s.id.startsWith('local-crossing-'));
    expect(bridges.length).toBeGreaterThan(10);
    const ends=bridges.map(s=>[s.points[0].join(),s.points.at(-1)!.join()]);
    expect(ends.every(v=>v.every(p=>quays.has(p)))).toBe(true);
    expect(ends.filter(v=>v.some(p=>approaches.has(p))).length).toBeGreaterThan(ends.length*.6);
    const near=l.streets.filter(s=>s.corridor==='quay');
    for(const b of l.blocks.filter(b=>b.riverFront))for(const roof of b.buildings){
      expect(near.some(s=>s.points.slice(1).some((q,i)=>polySegCloserThan(roof.polygon,...s.points[i],...q,s.width*.5)))).toBe(false);
    }
    const bearings=new Map<number,number>();
    for(const b of l.blocks)if(b.fabric){
      const key=b.fabric.angle;
      bearings.set(key,(bearings.get(key)??0)+Math.abs(signedPolygonArea(b.polygon))*m*m);
    }
    const areas=Array.from(bearings.values()).sort((a,b)=>b-a);
    const area=areas.reduce((a,b)=>a+b,0);
    expect(area).toBeGreaterThan(1.5e9);
    expect(areas.slice(0,10).reduce((a,b)=>a+b,0)/area).toBeLessThan(.13);
    const sites=l.blocks.filter(b=>b.kind==='workshop');
    const hectares=sites.reduce((n,b)=>n+Math.abs(signedPolygonArea(b.polygon))*m*m/10000,0);
    expect(hectares).toBeGreaterThan(0);
    expect(hectares).toBeLessThan(5000);
    expect(l.stationYards!.length).toBeGreaterThan(0);
    for(const yard of l.stationYards!){
      expect(dist(yard.site[0],yard.site[1])*m).toBeLessThan(520);
      expect(dist(yard.hall[0],yard.hall[1])*m).toBeLessThan(265);
    }
    const widths:number[]=[];
    for(const b of l.blocks.filter(b=>b.kind==='residential'&&(b.fabric?.coverage??0)>.55)){
      const {xs,ys}=parcelGrid(b,m);
      for(const cuts of [xs,ys])for(let i=1;i<cuts.length;i++)widths.push(cuts[i]-cuts[i-1]);
    }
    widths.sort((a,b)=>a-b);
    expect(widths.length).toBeGreaterThan(500);
    expect(widths[Math.floor(widths.length/2)]).toBeGreaterThan(145);
    expect(widths[Math.floor(.95*widths.length)]).toBeLessThan(280);
    expect(l.streets.filter(s=>s.kind==='street'&&s.width*m<=10&&s.points.length>2).length).toBeGreaterThan(1000);
    const edge=coverage(l,a=>a<.22),middle=coverage(l,a=>a>.28&&a<.43),core=coverage(l,a=>a>.55);
    expect(edge).toBeGreaterThan(.002);
    expect(edge).toBeLessThan(middle*.6);
    expect(middle).toBeLessThan(core*.9);
    expect(new TextEncoder().encode(JSON.stringify(document)).length).toBeLessThan(20*1024*1024);
    const print={...l,blocks:[],trees:[],waterFeatures:[],streets:l.streets.filter(s=>s.kind==='rail')};
    let markers=0,stops=0;
    drawMetroPlan((pts,fill,stroke,_width,paired)=>{
      if(paired&&stroke==='#fffefa'&&pts.length>6)markers++;
      if(fill==='#ffffff'&&pts.length===12&&stroke!=='#25415a')stops++;
    },print,()=>{},7.07,1600,1000,undefined,true);
    expect(markers).toBeGreaterThan(1);
    expect(stops).toBeGreaterThan(5);
  },20000);
});
