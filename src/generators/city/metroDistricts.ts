import { settleCorners } from './metroCorners';
import { neighbourhoodLots } from './metroGrain';
import { crossingSpans } from './terminus';
import { accessRoads,parcelGrid } from './metroParcels';
import { plantStreetEdges, planBanks, planMetroParks } from './riverfront';
import { connectDistricts } from './metroTopology';
import type { ReliefGrid, StreetBlockZone, StreetSegment, StreetLayoutScene, MetroPlan, Vec2 } from '../../schema';
import { dist } from '../../engine/geometry';
import type { Prng } from '../../engine/prng';
import { growthField } from '../../engine/metro';
import { clipPolyByHalfPlane as clip,insetPolygonByHalfPlanes } from './polylineOps';
import { bboxOfPts, FlatSpatialGrid, buildPolyCache, pointInPolyCache, polyCacheWithinDist,
  polyCacheSegCloserThan, polyPolyCloserThan, polySegCloserThan, signedArea } from './geometry';
import { roundPt } from './shared';

type Area=Vec2[];
const mid=(p:Area):Vec2=>[p.reduce((n,v)=>n+v[0],0)/p.length,p.reduce((n,v)=>n+v[1],0)/p.length];

// Split a block along the reserved right of way. Keeping *both* pieces lets an
// expressway cut through an existing orthogonal neighbourhood without bending it.
function reserve(block:Area,minArea:number,roads:{a:Vec2;b:Vec2;gap:number}[]){
  let pieces=[block];
  const box=bboxOfPts(block);
  for(const {a,b,gap} of roads){
    if(Math.min(a[0],b[0])>box.maxX+gap||Math.max(a[0],b[0])<box.minX-gap||
      Math.min(a[1],b[1])>box.maxY+gap||Math.max(a[1],b[1])<box.minY-gap)continue;
    const d=dist(a,b);
    if(!d)continue;
    const nx=(b[1]-a[1])/d,ny=(a[0]-b[0])/d;
    pieces=pieces.flatMap(p=>polySegCloserThan(p,...a,...b,gap)?
      [1,-1].map(k=>clip(p,a[0]+k*gap*nx,a[1]+k*gap*ny,k*nx,k*ny)).filter(q=>q.length>2&&signedArea(q)>minArea):[p]);
  }
  return pieces;
}

// Subtract just the station site. Rejecting a whole intersecting plot left
// a vacant square several times the size of the tracks and platforms.
function trimStation(p:Area,site:Area,gap:number){
  if(!polyPolyCloserThan(p,site,gap))return [p];
  const sign=Math.sign(signedArea(site));
  const outside:Area[]=[];
  let inside=p;
  for(let i=0;i<site.length&&inside.length>=3;i++){
    const a=site[i],b=site[(i+1)%site.length],len=dist(a,b);
    if(!len)continue;
    const x=sign*(a[1]-b[1])/len,y=sign*(b[0]-a[0])/len;
    const u=a[0]-x*gap,v=a[1]-y*gap;
    // Leave clearance for the two independently rounded edges of the cut.
    outside.push(clip(inside,u-x*.022,v-y*.022,-x,-y));
    inside=clip(inside,u,v,x,y);
  }
  return outside.filter(poly=>poly.length>=3);
}

// A thin remnant by a diagonal street no longer shares the grid of the
// parent rectangle. Lay both the new lots and their roofs along its kerb.
function frontageAngle(p:Area,fallback:number,m:number){
  let longest=0,angle=fallback;
  for(let i=0;i<p.length;i++){
    const a=p[i],b=p[(i+1)%p.length],length=dist(a,b);
    if(length>longest){
      longest=length;
      angle=Math.atan2(b[1]-a[1],b[0]-a[0]);
    }
  }
  const area=signedArea(p);
  return area*m<105*longest&&area<.39*longest*longest?angle:fallback;
}

// An undeveloped corner remains open rather than receiving an entire lot
// because its centre happened to fall on the developed side of the fringe.
function fringe(p:Area,demand:(q:Vec2)=>number){
  const centre=mid(p);
  let part=p;
  for(const q of p){
    const level=demand(q);
    if(level>.16)continue;
    const t=Math.min(.73,(.16-level)*3.5);
    const dx=centre[0]-q[0],dy=centre[1]-q[1];
    part=clip(part,q[0]+t*dx,q[1]+t*dy,dx,dy);
    if(part.length<3)break;
  }
  return part;
}

function develop(block:StreetBlockZone,grid:ReturnType<typeof parcelGrid>,access:number,rng:Prng){
  const {polygon,kind}=block;
  if(kind==='park')return;
  const industry=kind==='workshop',towers=kind==='core',business=kind==='commercial';
  const {xs,ys,occupation,point,sections}=grid;
  const cache=buildPolyCache(polygon);
  const use=industry?'warehouse':towers||business?'shop_house':'dwelling';
  const color=industry?rng.pick(['#7798ab','#94a9b2','#849ea4']):towers?'#466881':
    business?'#768896':rng.pick(['#99a6ae','#a8aca8','#abaea7','#98a7a6','#b6afa3']);
  const capacity=Math.min(7,Math.max(1,Math.round(signedArea(polygon)/53)));
  const skip=Math.max(1,Math.round((xs.length-1)*(ys.length-1)/capacity));
  for(const {cols,rows,ix,iy} of sections)
  for(let i=1;i<cols.length;i++)for(let j=1;j<rows.length;j++){
    if(((i+ix-1)*(ys.length-1)+j+iy-1+block.fabric!.seed)%skip!==0)continue;
    const dx=cols[i]-cols[i-1],dy=rows[j]-rows[j-1];
    const u=cols[i-1]+dx*rng.range(.38,.62),v=rows[j-1]+dy*rng.range(.38,.62);
    const density=occupation(u,v);
    if(rng.chance((1-density)*.88+.04))continue;
    const pt=(a:number,b:number):Vec2=>roundPt(point(u+a,v+b));
    if(!pointInPolyCache(...pt(0,0),cache))continue;
    const maxWidth=industry?164:towers?68:38+52*density,maxDepth=industry?93:towers?58:21+15*density;
    const hw=Math.min(dx*.37-9,maxWidth*.5)*rng.range(.59,1);
    const hh=Math.min(dy*.37-9,maxDepth*.5)*rng.range(.64,1);
    if(hw<6||hh<4)continue;
    for(let scale=1;scale>.4;scale*=.67){
      const a=hw*scale,b=hh*scale;
      const footprint=[pt(-a,-b),pt(a,-b),pt(a,b),pt(-a,b)];
      if(!footprint.every(p=>pointInPolyCache(...p,cache)))continue;
      const floors=industry?rng.nextInt(1,3):towers?rng.nextInt(18,72):business?rng.nextInt(5,22):
        rng.nextInt(1,Math.max(3,Math.round(access*21)));
      block.buildings.push({id:block.id+'-'+(i+ix)+'-'+(j+iy),polygon:footprint,kind,roofColor:color,
        heightTier:floors>12?3:floors>3?2:1,roofForm:industry?'shed':'terrace',
        plot:{development:block.development!,blockId:block.id,entrance:pt(0,-b),floors,
          frontageMeters:Math.round(2*a),use}});
      break;
    }
  }
}

/** Construct local planning districts from spaced seeds. A district may share
 * an alignment with a neighbour, but only serviced parcels get developed. */
export function planDistricts(base:StreetLayoutScene,plan:MetroPlan,w:number,h:number,rng:Prng,ground?:ReliefGrid,subway:Vec2[]=[]){
  const {hubs,form}=plan;
  const demand=growthField(plan,w,h);
  const water=base.waterFeatures.map(f=>buildPolyCache(f.polygon));
  const dry=(p:Vec2)=>water.every(c=>!pointInPolyCache(...p,c)&&!polyCacheWithinDist(...p,c,.8));
  const rail=base.stationYards??[];
  const meters=base.metersPerUnit!;
  // Store the full right-of-way in local units. Zoom only changes the ink.
  for(const s of base.streets){
    const width=s.kind==='rail'?s.railService==='tram'?7:16:
      s.kind==='arterial'?s.corridor==='belt'?52:s.corridor==='avenue'?36:32:14;
    s.width=width/meters;
  }
  const roads=base.streets.filter(s=>s.railService!=='tram').flatMap(s=>s.points.slice(1)
    .map((b,i)=>({a:s.points[i],b,gap:s.width*.5+6/meters})));
  const stops=[...subway,...base.streets.flatMap(s=>s.stops??[])];
  const seeds:Vec2[]=[];
  const step=base.cityScale==='town'?175:base.cityScale==='megacity'?74:102;
  // Bound chart complexity for custom wide or tall atlas viewports.
  const unit=Math.max(Math.min(w/1.6,h)/1000,Math.max(w,h)/2550);
  // At metropolitan extent the district grid carries collectors, not
  // individual private drives. Parcel streets still use metre pitches.
  const collector=15+Math.max(0,Math.min(5,(meters-36)/8));
  const pitch=Math.max(unit,.6)*(base.cityScale==='town'?30:base.cityScale==='megacity'?collector:22);
  for(let x=0;x<w;x+=step*unit)for(let y=0;y<h;y+=step*unit)
    seeds.push([x+rng.range(.12,.88)*step*unit,y+rng.range(.12,.88)*step*unit]);
  // Decay from actual freight access, not a single radius around the city.
  const freight=rail.map(y=>y.site[0]);
  if(!freight.length)freight.push(rng.pick(hubs.slice(1)));
  const logistics=freight[0];
  const cargoRadius=Math.min(65*unit,3100/meters);
  // Larger undeveloped tracts interrupt the outer grid. Finer variation
  // changes individual plot take-up without distorting any street alignment.
  const development=(p:Vec2)=>{
    const [x,y]=p,score=demand(p);
    const seam=Math.sin(.041*x+.058*y+plan.angle*8)+.42*Math.sin(.103*y-.093*x);
    const gap=Math.max(0,.76-Math.abs(seam))*Math.max(.07,.42-score*.48);
    return score-gap+.055*Math.sin(x*.235+y*.136)*Math.sin(y*.27);
  };
  const lanes=new Map<StreetBlockZone,StreetSegment[]>();
  // Local streets may bridge one narrow tributary. Dead ends in the channel,
  // glancing crossings and adjacent duplicate decks are not connections.
  const crossings=new Map<StreetSegment,()=>void>();
  function admit(st:StreetSegment){
    const [a,b]=st.points;
    let record:(()=>void)|undefined;
    for(let i=0;i<water.length;i++){
      const c=water[i];
      if(!polyCacheSegCloserThan(c,...a,...b,Math.max(.11,8/meters)))continue;
      const f=base.waterFeatures[i];
      if(!f.drainsTo||record||pointInPolyCache(...a,c)||pointInPolyCache(...b,c)){
        record?.();
        return false;
      }
      const spans=crossingSpans(f,[st],meters);
      if(spans.length!==1)return false;
      const deck=spans[0];
      if((deck.length??0)*meters>166||
        Math.min(dist(a,deck.position),dist(b,deck.position))<(deck.length??0)/2||
        f.bridges?.some(br=>dist(br.position,deck.position)*meters<435))return false;
      record=()=>{f.bridges=f.bridges?.filter(br=>br!==deck);};
      (f.bridges??=[]).push(deck);
    }
    if(record)crossings.set(st,record);
    return true;
  }
  const links=new Map<string,StreetSegment>();
  const fronts=new Map<StreetBlockZone,StreetSegment[]>();
  const bank=planBanks(base,w,h,demand,roads,fronts,rng.fork('bank'),ground,crossings);
  const reserved=[...roads,...bank.reserve];
  const sites=rail.map(y=>y.site);
  for(const lot of base.blocks)if(lot.terminal){
    sites.push(lot.polygon);
    freight.push(mid(lot.polygon));
  }
  for(const s of seeds){
    let zone:Area=[[0,0],[w,0],[w,h],[0,h]];
    for(const n of seeds){
      if(s===n||dist(s,n)>3.2*step*unit)continue;
      zone=clip(zone,(n[0]+s[0])/2,(n[1]+s[1])/2,s[0]-n[0],s[1]-n[1]);
    }
    if(zone.length<3)continue;
    const offset=form==='orbital'?.18:form==='linear'?.25:form==='avenues'?.32:.55;
    let a=plan.angle+rng.range(-offset,offset);
    // The first street facing a river, rail corridor or major avenue sets
    // the local grain, with a little variation in older cross-streets.
    let reach=step*unit*.43;
    for(const edge of reserved){
      const [x,y]=edge.a,dx=edge.b[0]-x,dy=edge.b[1]-y;
      const t=Math.max(0,Math.min(1,((s[0]-x)*dx+(s[1]-y)*dy)/Math.max(.01,dx*dx+dy*dy)));
      const distance=Math.hypot(s[0]-x-t*dx,s[1]-y-t*dy);
      if(distance<reach&&Math.hypot(dx,dy)>step*.08*unit){
        reach=distance;
        a=Math.atan2(dy,dx)+.043*Math.sin(s[0]+s[1]);
      }
    }
    const activity=Math.max(demand(s),demand(mid(zone)),...zone.map(p=>demand(p)*.74));
    const spacing=pitch*(base.cityScale==='megacity'?Math.max(.39,Math.min(1,1.25-activity*1.08)):1);
    const sx=rng.range(1.05,1.95)*spacing,sy=rng.range(.68,1.14)*spacing;
    if(activity<.025)continue;
    const plots=neighbourhoodLots(zone,s,a,sx,sy,reserved,rng.fork('streets-'+s.join('-')),meters,w,h);
    const character=rng.fork('housing-'+s.join('-')).next();
    for(const {lot,bearing} of plots){
      const p=mid(lot),access=development(p);
      // Small but useful corners can sit between two much larger districts.
      // Use a physical entrance / building allowance inside serviced areas.
      const limit=access>.32?Math.min(3200/(meters*meters),spacing*spacing*.17):spacing*spacing*.17;
      if(access<rng.range(.085,.17)||(!dry(p)&&lot.every(q=>!dry(q)))||signedArea(lot)<limit)continue;
      const hub=Math.min(...hubs.map((q,i)=>dist(p,q)/(i?39:72)/unit));
      const terminal=Math.min(...freight.map(q=>dist(p,q)))/cargoRadius;
      const industrial=hub>.58&&rng.chance(Math.max(0,1.08-terminal*.84));
      const nearStop=stops.some(q=>dist(q,p)<unit*19);
      const kind=industrial?'workshop':rng.chance(Math.max(0,1.18-hub*.87))?'core':
        rng.chance(Math.max(.014,access*.72-.18)+(nearStop?.31:0))?'commercial':'residential';
      const inset=insetPolygonByHalfPlanes(lot,11/meters);
      if(inset.length<3)continue;
      const frontage:StreetSegment[]=[];
      const before=base.blocks.length;
      const plot=access<.34?fringe(inset,development):inset;
      if(plot.length<3)continue;
      let pieces=reserve(plot,Math.min(limit,6),reserved);
      for(const site of sites)pieces=pieces.flatMap(q=>trimStation(q,site,Math.max(.35,12/meters)));
      for(const piece of pieces){
        if(signedArea(piece)<Math.min(limit,spacing*spacing*.073))continue;
        const polygon=piece.map(roundPt);
        if(base.waterFeatures.some(f=>polyPolyCloserThan(polygon,f.polygon,.12))||
          sites.some(y=>polyPolyCloserThan(polygon,y,.3)))continue;
        const block:StreetBlockZone={id:'m'+base.blocks.length,polygon,kind,buildings:[],
          development:industrial?'industrial':'extension'};
        const center=mid(polygon);
        const grade=(angle:number)=>{
          const point=(sign:number):Vec2=>[center[0]+Math.cos(angle)*sign*4,center[1]+Math.sin(angle)*sign*4];
          const slope=(development(point(1))-development(point(-1)))*1000/(8*meters);
          return Math.round(Math.min(.22,Math.max(-.22,slope))*100)/100;
        };
        const axis=frontageAngle(polygon,bearing,meters);
        block.fabric={angle:Math.round(axis*1000)/1000,coverage:Math.max(.01,Math.min(1,Math.round(development(center)*100)/100)),
          seed:rng.nextInt(1,999999),gradient:[grade(axis),grade(axis+Math.PI/2)]};
        if(!industrial){
          // A coherent neighbourhood, with smaller lots by transit and
          // commercial frontages, and deeper gardens towards the edge.
          const influence=character*.54+(block.fabric.seed%97)/97*.46;
          block.fabric.pattern=kind==='core'?'avenues':
            nearStop||kind==='commercial'?(influence<.52?'lanes':'courts'):
            access<.42||influence>.76?'gardens':influence<.28?'lanes':influence<.51?'courts':'avenues';
        }
        const grid=parcelGrid(block,meters);
        develop(block,grid,access,rng);
        const inner:StreetSegment[]=[];
        for(const [start,end,startOuter,endOuter] of accessRoads(grid)){
          // Extend to the actual frontage only, keeping clipped reserves intact.
          const tip=(v:Vec2,q:Vec2):Vec2=>{
            const length=dist(v,q);
            const k=15/meters/length;
            const r=roundPt([v[0]+(v[0]-q[0])*k,v[1]+(v[1]-q[1])*k]);
            // A station cut can split a single parcel into touching fragments.
            // Its internal cut is not a frontage; do not extend through it.
            if(pieces.some(z=>z!==piece&&polySegCloserThan(z,...v,...r,7/meters))){
              const t=Math.min(.4,9/(meters*length));
              return roundPt([v[0]+t*(q[0]-v[0]),v[1]+t*(q[1]-v[1])]);
            }
            if(water.some(c=>polyCacheSegCloserThan(c,...v,...r,6/meters))||
              sites.some(y=>polySegCloserThan(y,...v,...r,6/meters)))return roundPt(v);
            return r;
          };
          const a=startOuter?tip(start,end):roundPt(start);
          const b=endOuter?tip(end,start):roundPt(end);
          if(pieces.some(z=>z!==piece&&polySegCloserThan(z,...a,...b,6.5/meters)))continue;
          inner.push({id:'local-'+block.id+'-'+inner.length,kind:'street',
            width:(industrial?12:access<.32?6:9)/meters,points:[a,b]});
        }
        lanes.set(block,inner);
        fronts.set(block,frontage);
        base.blocks.push(block);
      }
      if(before===base.blocks.length)continue;
      for(let j=0;j<lot.length;j++){
        for(const [u,v] of bank.approaches(roundPt(lot[j]),roundPt(lot[(j+1)%lot.length]))){
          const intensity=development([(u[0]+v[0])/2,(u[1]+v[1])/2]);
          if(intensity<.15||(intensity<.25&&development(u)<.195&&development(v)<.20))continue;
          if(dist(u,v)<.2||
            sites.some(y=>polySegCloserThan(y,...u,...v,.5)))continue;
          const key=[u.join(),v.join()].sort().join('/');
          let edge=links.get(key);
          if(!edge){
            edge={id:'local-'+links.size,kind:'street',points:[u,v],width:(access<.285?9:15)/meters};
            if(!admit(edge))continue;
            links.set(key,edge);
            base.streets.push(edge);
          }
          frontage.push(edge);
        }
      }
    }
  }
  // Select and merge parks before introducing their neighbours' inner streets.
  bank.connectBridges();
  planMetroParks(base,w);
  for(const block of base.blocks)if(block.fabric)base.streets.push(...(lanes.get(block)??[]));
  connectDistricts(base,fronts);
  const kept=new Set(base.streets);
  for(const [road,undo] of crossings)if(!kept.has(road))undo();
  // Cross streets break the riverfront row into independently accessible plots.
  const crossStreets=new FlatSpatialGrid<{a:Vec2;b:Vec2;gap:number}>(w,h,24*unit);
  for(const s of base.streets)if(s.kind==='street') {
    const gap=s.width/2+2/meters;
    for(let i=1;i<s.points.length;i++){
      const a=s.points[i-1],b=s.points[i];
      crossStreets.insert(Math.min(a[0],b[0])-gap,Math.min(a[1],b[1])-gap,
        Math.max(a[0],b[0])+gap,Math.max(a[1],b[1])+gap,{a,b,gap});
    }
  }
  for(const lot of base.blocks)if(lot.riverFront){
    lot.buildings=lot.buildings.filter(b=>{
      const {minX,maxX,minY,maxY}=bboxOfPts(b.polygon);
      return !crossStreets.query(minX,minY,maxX,maxY,e=>polySegCloserThan(b.polygon,...e.a,...e.b,e.gap));
    });
  }
  settleCorners(base,w,h,demand,rng.fork('corner-sites'));
  plantStreetEdges(base,w,h,rng,demand);
  const names=['中心商务区','科创新城','枢纽新区','文化中心','会展新城','大学城','商务副中心'];
  hubs.forEach((p,i)=>base.districtLabels!.push({kind:'core',name:names[i],position:p}));
  for(const lot of base.blocks)if(lot.terminal){
    base.districtLabels!.push({name:'集装箱码头',kind:'workshop',position:mid(lot.polygon)});
  }
  const logisticsSites=base.blocks.filter(b=>!b.terminal&&b.kind==='workshop'&&b.buildings.length);
  if(logisticsSites.length){
    const best=logisticsSites
      .sort((a,b)=>dist(mid(a.polygon),logistics)-dist(mid(b.polygon),logistics))[0];
    base.districtLabels!.push({kind:'workshop',name:'物流园区',position:mid(best.polygon)});
  }
}
