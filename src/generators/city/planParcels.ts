import { dist } from '../../engine/geometry';
import { isFixed } from './planSites';
import { createPrng } from '../../engine/prng';
import type { PlanZone, StreetBlockZone, StreetLayoutScene, StreetSegment, Vec2 } from '../../schema';
import { bboxOfPts, polyPolylineCloserThan, signedArea } from './geometry';
import { makeRectPoly, clipPolyByHalfPlane } from './polylineOps';
import { centre, contains, hits, orient, partition, PlanConflict, rim, segments, strip, subtract, type Area } from './planGeometry';

export interface PlotPlan {
  zone: PlanZone;
  pieces: Area[];
  partId?:string;
}

export function corridor(s:StreetSegment, m:number) {
  return segments(s.points).map(([a,b])=>strip(a,b,(s.width/2)+2/m));
}

/** Cut only touched lots. Surviving roofs keep their geometry and ids, even
 * if the new street divides their old block into two unrelated parcels. */
export function clearLots(layout:StreetLayoutScene,masks:Area[],prefix:string,m:number) {
  let changed=0;
  const trimmed=(blocks:StreetBlockZone[])=>blocks.flatMap(b=>{
    const cuts=masks.filter(p=>hits(p,b.polygon));
    if(!cuts.length)return [b];
    if(b.manual||b.locked||b.planId||b.terminal||b.buildings.some(h=>h.locked||h.manual))throw new PlanConflict(b.id,'与手改、既有规划或港区用地冲突');
    changed++;
    const pieces=subtract(partition(b.polygon,b.id),cuts,1/(m*m)).sort((a,c)=>signedArea(c)-signedArea(a));
    const result=pieces.map((p,i):StreetBlockZone=>({...b,id:i?prefix+'rem:'+i+':'+b.id:b.id,
      polygon:p,courtyard:undefined,buildings:[]}));
    for(const house of b.buildings){
      if(cuts.some(p=>hits(p,house.polygon)))continue;
      const dest=result.find(a=>contains(a.polygon,centre(house.polygon)));
      if(!dest)continue;
      // Procedural infill must not duplicate a roof straddling a cut seam.
      if(b.fabric&&!house.polygon.every(v=>contains(dest.polygon,v)))continue;
      if(house.plot)house.plot.blockId=dest.id;
      dest.buildings.push(house);
    }
    return result;
  });
  layout.blocks=trimmed(layout.blocks);
  if(layout.suburbZones)layout.suburbZones=trimmed(layout.suburbZones);
  if(layout.trees)layout.trees=layout.trees.filter(t=>!masks.some(p=>
    contains(p,t.position)||polyPolylineCloserThan(makeRectPoly(...t.position,t.radius,t.radius),[...p,p[0]],1e-6)));
  if(layout.marketStalls)layout.marketStalls=layout.marketStalls.filter(s=>!masks.some(p=>contains(p,s.center)));
  return changed;
}

function axis(p:Area) {
  const [a,b]=rim(p).sort(([a,b],[c,d])=>dist(c,d)-dist(a,b))[0];
  return Math.atan2(b[1]-a[1],b[0]-a[0]);
}

// Plan the streets before assigning roofs. The same measured footprints
// are used in plan, relief, submaps and SVG, including historical districts.
export function buildZone(layout:StreetLayoutScene,plan:PlotPlan,m:number,prefix:string,
  reserves:Area[],seed:string) {
  const {zone,partId}=plan;
  const origin=centre(zone.polygon),angle=axis(zone.polygon);
  const local=orient([0,0],-angle),world=orient(origin,angle);
  const toLocal=([x,y]:Vec2)=>local(x-origin[0],y-origin[1]);
  const open=zone.kind==='park'||zone.kind==='reserve'||zone.kind==='plaza';
  const industry=zone.kind==='industrial',commerce=zone.kind==='commercial';
  const modern=layout.style==='modern_city';
  const density=zone.density??(commerce?.83:.65);
  const rng=createPrng(seed+'-'+zone.id);
  const cuts=reserves.filter(p=>hits(p,zone.polygon));
  for(const st of layout.streets){
    if((open&&!isFixed(st))||st.railService==='metro'||!polyPolylineCloserThan(zone.polygon,st.points,st.width/2+2/m))continue;
    for(const p of corridor(st,m))if(hits(p,zone.polygon))cuts.push(p);
  }
  const plots=subtract(plan.pieces,cuts,4/(m*m));
  const lots:Area[]=[];
  const id=prefix+zone.id;
  for(const plot of plots){
    if(open){lots.push(plot);continue;}
    // Long vacant parcels receive their own small access streets.
    let sections=[plot];
    for(const x of [true,false]){
      const next:Area[]=[];
      for(const polygon of sections){
        const q=polygon.map(toLocal),vs=q.map(p=>p[x?0:1]),lo=Math.min(...vs),hi=Math.max(...vs);
        const n=Math.min(20,Math.ceil((hi-lo)*m/(industry?285:modern?190:105)));
        const width=(modern?10:5)/m;
        const c=x?Math.cos(angle):-Math.sin(angle),s=x?Math.sin(angle):Math.cos(angle);
        let rest=polygon;
        for(let j=1;j<n&&rest.length>=3;j++){
          const t=lo+(hi-lo)*j/n;
          const pos=(delta:number)=>x?world(t+delta,0):world(0,t+delta);
          const l=clipPolyByHalfPlane(rest,...pos(-width*.65),-c,-s);
          const r=clipPolyByHalfPlane(rest,...pos(width*.65),c,s);
          if(signedArea(l)*m*m<750||signedArea(r)*m*m<750)continue;
          const ends=clipPolyByHalfPlane(rest,...pos(0),c,s)
            .filter(p=>Math.abs(toLocal(p)[x?0:1]-t)<1e-6);
          if(ends.length!==2||dist(...(ends as [Vec2,Vec2]))*m<18)continue;
          layout.streets.push({id:id+':lane:'+layout.streets.length,planId:prefix,partId,
            kind:'street',width,points:ends});
          next.push(l);
          rest=r;
        }
        next.push(rest);
      }
      sections=next;
    }
    lots.push(...sections);
    if(lots.length>800)throw new PlanConflict(zone.id,'单块规划区过大，请分区提交');
  }
  const kind=zone.kind==='industrial'?'workshop':zone.kind==='reserve'?'plaza':zone.kind;
  const blocks:StreetBlockZone[]=[];
  let buildings=0,attempts=0;
  for(const p of lots){
    if(signedArea(p)*m*m<(open?8:80))continue;
    const block:StreetBlockZone={id:id+':'+blocks.length,name:zone.name,kind,planId:prefix,
      polygon:p,buildings:[],partId,development:industry?'industrial':'extension'};
    blocks.push(block);
    if(open)continue;
    const {minX,minY,maxX,maxY}=bboxOfPts(p.map(toLocal));
    const w=(maxX-minX)*m,h=(maxY-minY)*m;
    const target=industry?89:modern?commerce?48:57:22;
    const cols=Math.max(1,Math.round(w/target)),rows=Math.max(1,Math.round(h/(industry?54:modern?35:17)));
    const dx=w/cols,dy=h/rows;
    for(let i=0;i<cols;i++)for(let j=0;j<rows;j++){
      if(++attempts>18000)throw new PlanConflict(zone.id,'单次建筑数量超出限制，请缩小用地');
      if(block.buildings.length&&rng.next()>(.52+.48*density))continue;
      const u=minX+(i+rng.range(.43,.57))*dx/m,v=minY+(j+rng.range(.42,.58))*dy/m;
      const centrePt=world(u,v);
      if(!contains(p,centrePt))continue;
      const b=Math.min(dx*.73,target*rng.range(.42,.91)),d=Math.min(dy*.70,(industry?42:modern?26:13)*rng.range(.6,1));
      for(const k of [1,.74,.49]){
        if(b*k<5||d*k<4)break;
        const half=b*k/(2*m),depth=d*k/(2*m);
        const footprint=makeRectPoly(...centrePt,half,depth,angle);
        if(!footprint.every(pt=>contains(p,pt)))continue;
        const floors=industry?1:Math.round(1+rng.range(.3,1)*density*(modern?(commerce?22:11):3));
        block.buildings.push({id:block.id+'-house-'+block.buildings.length,polygon:footprint,kind,
          roofForm:modern?'terrace':industry?'shed':'gable',ridgeAngle:angle,heightTier:floors>=9?3:floors>=4?2:1,
          roofColor:modern?rng.pick(industry?['#7193aa','#81a0af']:commerce?['#516d81','#698596','#8c9dab']:
            ['#a79c90','#a8a89f','#94a5ad']):rng.pick(['#8f6750','#a77858','#887565','#736759']),
          plot:{blockId:block.id,development:block.development!,entrance:world(u,v+depth),
            frontageMeters:b*k,use:industry?'warehouse':commerce?'shop_house':'dwelling',floors}});
        buildings++;
        break;
      }
    }
  }
  if(!blocks.length||(!open&&!buildings))throw new PlanConflict(zone.id,'通道和退距占满了用地，无法布置指定用途');
  layout.blocks.push(...blocks);
  const best=blocks.reduce((a,b)=>signedArea(a.polygon)>signedArea(b.polygon)?a:b);
  (layout.districtLabels??=[]).unshift({name:zone.name,kind,position:centre(best.polygon),partId,planId:id});
  return {parcels:blocks.length,buildings};
}
