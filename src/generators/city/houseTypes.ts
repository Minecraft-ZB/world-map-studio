import type { EraPresetId, StreetBuildingFootprint, StreetBlockZone, Vec2 } from '../../schema';
import { dist } from '../../engine/geometry';
import { pointToSegDistSq } from './geometry';
import type { BuildingCtx } from './buildingContext';
import { roundPt } from './shared';

function between(a:Vec2,b:Vec2,t:number):Vec2 {
  return roundPt([a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t]);
}

/** Leave the whole street facade in place, but set back one side of the rear
 * wing for a light court. This only removes area from a verified convex lot. */
function gardenReturn(poly:Vec2[],f:number,depth:number):Vec2[] {
  const [a,b,c,d]=poly;
  const left=between(a,d,depth),right=between(b,c,depth);
  const elbow=between(left,right,f),rear=between(d,c,f);
  return f>0.5 ? [a,b,right,elbow,rear,d,a] : [a,b,c,rear,elbow,left,a];
}

/** Divide a verified convex footprint without extending it. Each side retains
 * a usable street frontage and a private entrance. Sharing the exact pair of
 * vertices is important for joining plots and for calculating party walls. */
function dividePlot(b:StreetBuildingFootprint,mpu:number,t:number,slot:number) {
  const [a,r,c,d]=b.polygon;
  if(b.polygon.length!==5 || Math.min(dist(a,r),dist(c,d))*mpu<15 ||
    Math.min(dist(a,d),dist(r,c))*mpu<9 || dist(a,r)*mpu>34) return;
  const cross=(a:Vec2,b:Vec2,c:Vec2)=>(b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);
  const signs=[cross(a,r,c),cross(r,c,d),cross(c,d,a),cross(d,a,r)];
  if(!signs.every(v=>v*signs[0]>0)) return;
  const front=between(a,r,t),rear=between(d,c,t);
  const next={...b,id:b.id.replace(/-\d+$/, '')+'-'+slot,polygon:[front,r,c,rear,front]};
  b.polygon=[a,front,rear,d,a];
  return next;
}

/** Test the two prospective doors, not the centroid. A through plot with
 * access on only one side must not turn into a landlocked second dwelling. */
function canEnter(p:Vec2,ctx:BuildingCtx,radius:number) {
  const [x,y]=p;
  return ctx.urbanRoadGrid.query(x-radius,y-radius,x+radius,y+radius,i=>{
    const r=ctx.urbanRoads[i];
    return pointToSegDistSq(x,y,r.ax,r.ay,r.bx,r.by)<=(radius+r.halfW)**2;
  });
}

/** Nearby houses share a building tradition, with later replacements on individual plots. */
export function shapeFrontage(block:StreetBlockZone,list:StreetBuildingFootprint[],mpu:number,era?:EraPresetId,ctx?:BuildingCtx) {
  if (!block.development || !list.length) return;
  const old=block.development==='historic';
  const factory=block.development==='industrial';
  const villa=block.development==='garden';
  const [bx,by]=block.polygon[0];
  const family=0.5+0.5*Math.sin(bx*0.059+Math.sin(by*0.072)*2.6);
  const pairs=new Map<string,string>();
  for (const b of list) {
    const p=b.polygon;
    const [a,r,c,d]=p;
    const v=Math.imul(Math.round(a[0]*100)+7331,0x9e3779b1)^Math.imul(Math.round(a[1]*100),0x85ebca77);
    const mix=(v>>>0)/4294967296, change=((v>>>8)&255)/255;
    const style=mix*0.79+family*0.21;
    if(!factory && !villa && b.zoneArchetype!=='royal_civic' && !pairs.has(b.id) &&
      (b.kind==='residential'||b.kind==='commercial') &&
      change<(old?0.68:0.44) && ctx && canEnter(between(a,r,0.23),ctx,6/mpu) &&
      canEnter(between(a,r,0.77),ctx,6/mpu)) {
      const annex=dividePlot(b,mpu,0.43+0.14*mix,list.length);
      if(annex) {
        list.push(annex);
        pairs.set(b.id,annex.id);
        pairs.set(annex.id,b.id);
      }
    }
    const [first,last]=b.polygon;
    const frontage=dist(first,last)*mpu;
    const use=factory ? (b.kind==='dock' || mix<0.42?'warehouse':'workshop') :
      villa?'villa': b.kind==='commercial'?'shop_house':b.kind==='core'?'civic':'dwelling';
    const floors= factory ? 1+Number(change>0.67) : villa ? 2 :
      (b.heightTier??1) + (era==='modern' && !old ? 2+Math.floor(mix*4) :
        era==='steam' && !old && use!=='dwelling' ? 1 : 0);
    b.plot={blockId:block.id,development:block.development,use,entrance:between(first,last,0.35+mix*0.3),
      frontageMeters:Math.round(frontage*100)/100,floors,partyWallWith:pairs.get(b.id)};
    const deep=dist(r,c)*mpu;
    const plain=p.length===5;
    const commercial=b.kind==='commercial';
    if (villa) b.roofForm=style<0.62?'pavilion':'mansard';
    else if (factory) b.roofForm=plain && style<0.56?'shed':style>0.78?'terrace':'gable';
    else if (!plain) b.roofForm=style<0.36?'pavilion':style<0.67?'mansard':'hip';
    else if (old && frontage<16 && style<0.66) b.roofForm='gable';
    else if (style<(commercial?0.58:0.41)) b.roofForm='mansard';
    else if (style>0.88 && frontage>14) b.roofForm='pavilion';
    else b.roofForm=style>0.7?'terrace':'hip';

    if (plain && !pairs.has(b.id) && !factory && !villa && deep>16 && frontage>12 && change<(old?0.35:0.19) &&
        dist(c,d)*mpu>11 && dist(a,d)*mpu>15) {
      b.polygon=gardenReturn(p,mix<0.5?0.34:0.66,0.56+change*0.44);
    }
  }
  // Keep both halves together in the street order before assigning density limits.
  if(pairs.size) {
    const primary=list.length-pairs.size/2;
    const sides=new Map(list.splice(primary).map(h=>[h.id,h]));
    for(let i=primary-1;i>=0;i--) {
      const other=sides.get(pairs.get(list[i].id)??'');
      if(other) list.splice(i+1,0,other);
    }
  }
}

/** A tight floor budget must never leave half a house or an orphan wall. */
export function fitBuildingLimit(list:StreetBuildingFootprint[],count:number,mpu:number) {
  if(count>=list.length) return;
  const left=list[count-1],right=list[count];
  if(left?.plot && left.plot.partyWallWith===right.id) {
    const [a,,,d]=left.polygon;
    const [,r,c]=right.polygon;
    left.polygon=[a,r,c,d,a];
    left.plot.entrance=between(a,r,0.5);
    left.plot.frontageMeters=Math.round(dist(a,r)*mpu*100)/100;
    delete left.plot.partyWallWith;
  }
  list.length=count;
}
