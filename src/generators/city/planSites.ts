import type {PlanPoint,StreetLayoutScene,StreetSegment,Vec2} from '../../schema';
import {dist} from '../../engine/geometry';
import {buildAirport} from './airport';
import {polyPolylineCloserThan,segSegDistSqXY} from './geometry';
import {closestPointOnSeg, makeRectPoly} from './polylineOps';
import {centre, hits, orient, PlanConflict, positive, rim, segments, strip, type Area} from './planGeometry';

export function siteGeometry(point:PlanPoint,position:Vec2,m:number,partId?:string){
  const angle=(point.bearing??0)*Math.PI/180+(point.entrance==='back'?Math.PI:0);
  const [w,h]=point.sizeMeters.map(v=>v/m);
  const frame=orient(position,angle);
  const xy=(u:number,v:number)=>frame(u*w,v*h);
  const box=(a:number,b:number,c:number,d:number)=>[xy(a,b),xy(c,b),xy(c,d),xy(a,d)];
  const footprint=box(-.5,-.5,.5,.5),entrance=xy(0,.5);
  return {point,position,partId,footprint,entrance,box,xy,angle,w,h};
}
export type Site=ReturnType<typeof siteGeometry>;

export function buildSite(layout:StreetLayoutScene,s:Site,id:string,lines:StreetSegment[],m:number) {
  const {point:p,position,partId,footprint,box,xy}=s;
  if(p.kind==='airport'){
    (layout.airports??=[]).push(buildAirport(s,id,m));
  }else if(p.kind==='station'){
    const tracks=[-.22,-.13,0,.09].map(v=>[
      xy(-.5,0),xy(-.31,v),xy(.31,v),xy(.5,0)]);
    const platforms=[-.19,-.082,.033].map(v=>box(-.3,v,.3,v+.034));
    const hall=box(-.255,.155,.255,.326),forecourt=box(-.42,.326,.42,.5);
    (layout.stationYards??=[]).push({name:p.name,partId,planId:id,site:footprint,tracks,platforms,hall,forecourt,
      junction:position,railId:lines[0]?.id,approachIds:lines.map(l=>l.id)});
    if(layout.style!=='modern_city'){
      (layout.districtLabels??=[]).unshift({name:p.name,position:centre(hall),kind:'commercial',partId});
    }
  }else{
    const block=box(-.39,-.38,.39,.32);
    layout.blocks.push({id,planId:id,name:p.name,polygon:footprint,kind:'core',partId,
      buildings:[{id:id+'-hall',polygon:block,kind:'core',heightTier:3,roofColor:'#59798d',
        roofForm:layout.style==='modern_city'?'terrace':'hip',ridgeAngle:s.angle,
        plot:{blockId:id,development:'extension',use:'civic',entrance:xy(0,.32),floors:4,frontageMeters:s.w*m*.78}}]});
    (layout.districtLabels??=[]).unshift({name:p.name,kind:'core',position,partId});
    if(layout.style!=='modern_city'){
      (layout.landmarks??=[]).push({id,entityId:id,position,name:p.name,partId,
        category:p.kind==='landmark'?'custom':p.kind,size:'large',footprint:block,
        roofColor:'#586c7b',accentColor:'#b58856'});
    }
  }
}

/** A station needs a pedestrian / street exit towards the selected side.
 * The access road itself is reserved before filling any adjacent lots. */
export function accessToStreet(site:Site,streets:StreetSegment[],m:number,
  blocked:(p:Area)=>boolean,id:string){
  const {entrance,position,partId}=site;
  const width=Math.min(site.w*.28,(m>8?16:8)/m);
  const candidates:{p:Vec2;score:number;st:StreetSegment}[]=[];
  const roads=streets.filter(st=>st.kind!=='rail'&&st.kind!=='passage'&&(!partId||st.partId===partId));
  // A clipped remnant between the forecourt and the hall may be the closest
  // road, but should never be the only way out. Check for an onward junction.
  const connected=(st:StreetSegment)=>{
    if(isFixed(st))return true;
    const links=segments(st.points);
    if(links.reduce((n,[a,b])=>n+dist(a,b),0)*m<42)return false;
    return roads.some(other=>{
      if(other===st)return false;
      const gap2=((other.width+st.width)/2)**2;
      for(let j=1;j<other.points.length;j++){
        const u=other.points[j-1],v=other.points[j];
        for(const [a,b] of links)if(segSegDistSqXY(...a,...b,...u,...v)<=gap2)return true;
      }
      return false;
    });
  };
  const ux=entrance[0]-position[0],uy=entrance[1]-position[1];
  for(const st of roads){
    for(const [a,b] of segments(st.points)){
      const p=closestPointOnSeg(entrance,a,b);
      const t=dist(p,entrance);
      if(t*m>1700||t<1e-5)continue;
      const forward=((p[0]-entrance[0])*ux+(p[1]-entrance[1])*uy)/(t*site.h*.5);
      if(forward>.29)candidates.push({p,score:t*(1.4-forward),st});
    }
  }
  for(const {p,st} of candidates.sort((a,b)=>a.score-b.score).slice(0,80)){
    if(blocked(strip(entrance,p,width/2+2/m,0))||!connected(st))continue;
    return {id,kind:'street',planId:id,partId,width,name:site.point.name+(site.point.kind==='airport'?'进场路':'进站路'),
      points:[entrance,p],connectsTo:st.id} satisfies StreetSegment;
  }
  throw new PlanConflict(site.point.id,'站前广场无法接入街道，请调整入口朝向或提供道路');
}

// Clip generated side streets exactly. Protected main roads and routes
// have already been checked, and must never be bent or deleted by a site.
export function cutLocalStreets(layout:StreetLayoutScene,sites:Site[],publicParcels:Area[],prefix:string){
  if(!sites.length&&!publicParcels.length)return;
  const open=[...sites.map(s=>positive(s.footprint)),...publicParcels];
  layout.streets=layout.streets.flatMap(st=>{
    if(isFixed(st))return [st];
    const obstacles=open.filter(p=>polyPolylineCloserThan(p,st.points,st.width/2+.0001));
    if(!obstacles.length)return [st];
    let runs=[st.points];
    for(const polygon of obstacles){
      // Every input is convex and counterclockwise. Stop minor streets at the
      // park boundary, keeping the full width of protected through streets.
      const sides=rim(polygon).map(([a,b])=>{
        const length=dist(a,b);
        const nx=(a[1]-b[1])/length,ny=(b[0]-a[0])/length;
        return (q:Vec2)=>(q[0]-a[0])*nx+(q[1]-a[1])*ny+st.width/2;
      });
      const next:Area[]=[];
      function append(a:Vec2,b:Vec2){
        if(dist(a,b)<1e-6)return;
        const last=next.at(-1);
        if(last&&dist(last.at(-1)!,a)<1e-7)last.push(b);
        else next.push([a,b]);
      }
      for(const run of runs)for(const [a,b] of segments(run)){
        let lo=0,hi=1;
        for(const distance of sides){
          const u=distance(a),v=distance(b);
          if(u<0&&v<0){hi=-1;break;}
          if(u<0)lo=Math.max(lo,u/(u-v));
          if(v<0)hi=Math.min(hi,u/(u-v));
        }
        const at=(t:number):Vec2=>[a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t];
        if(hi<=lo)append(a,b);
        else {append(a,at(lo));append(at(hi),b);}
      }
      runs=next;
    }
    return runs.map((points,i)=>({...st,points,id:i?prefix+'cut:'+i+':'+st.id:st.id}));
  });
}
export function isFixed(st:StreetSegment){
  return st.locked||st.manual||st.planId||st.sourceRouteId||st.kind==='rail'||st.kind==='arterial'||
    st.isLandmarkStreet||st.corridor||(st.name&&st.name!==st.generatedName)||st.hostStreetId;
}
export const boxAt=(v:Vec2,r:number)=>makeRectPoly(...v,r,r);
export function overlaps(p:Area,list:Area[]){
  return list.some(q=>hits(p,q));
}
