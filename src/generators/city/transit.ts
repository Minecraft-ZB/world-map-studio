import type { StreetLayoutScene,StreetSegment,Vec2 } from '../../schema';
import { dist } from '../../engine/geometry';
import { buildPolyCache,pointInPolyCache,polyCacheWithinDist,polyCacheSegCloserThan } from './geometry';

const mix=(a:Vec2,b:Vec2,t:number):Vec2=>[a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t];
const length=(path:Vec2[])=>path.slice(1).reduce((l,p,i)=>l+dist(path[i],p),0);
const key=(p:Vec2)=>p.map(n=>n.toFixed(5)).join();
const compact=(p:Vec2):Vec2=>[+p[0].toFixed(4),+p[1].toFixed(4)];

// Arc-length intervals, not one station at each vertex. Adjust a stop
// along its line to clear a bank. Never shift a shared station off its node.
function halts(path:Vec2[],pitch:number,dry:(q:Vec2)=>boolean){
  const len=length(path),n=Math.max(1,Math.round(len/pitch)),step=len/n;
  const at=(d:number)=>{
    for(let i=1;i<path.length;i++){
      const size=dist(path[i-1],path[i]);
      if(size>0&&size>=d)return mix(path[i-1],path[i],d/size);
      d-=size;
    }
    return path.at(-1)!;
  };
  const stops=[path[0]];
  for(let i=1;i<n;i++)for(const offset of [0,.12,-.12,.24,-.24,.34,-.34]){
    const p=at((i+offset)*step);
    if(!dry(p)||dist(p,stops.at(-1)!)<step*.61||dist(p,path.at(-1)!)<step*.61)continue;
    stops.push(p);
    break;
  }
  stops.push(path.at(-1)!);
  return stops;
}

// Interpolate through real transfer points with matching tangents. Keep
// the control polygon short at asymmetric junctions to avoid overshoot.
function spans(knots:Vec2[],loop:boolean){
  const n=knots.length,at=(i:number)=>knots[loop?(i+n)%n:Math.max(0,Math.min(n-1,i))];
  function handle(i:number,sign:number){
    const a=at(i-1),p=at(i),b=at(i+1);
    const d=Math.min(dist(a,p),dist(p,b))*.32*sign/Math.max(.01,dist(a,b));
    return [p[0]+(b[0]-a[0])*d,p[1]+(b[1]-a[1])*d] as Vec2;
  }
  return knots.slice(0,loop?n:n-1).map((p,i)=>{
    const a=handle(i,1),q=at(i+1),b=handle(i+1,-1);
    const path=[p];
    for(let j=1;j<9;j++){
      const t=j/9;
      const middle=mix(a,b,t);
      path.push(compact(mix(mix(mix(p,a,t),middle,t),mix(middle,mix(b,q,t),t),t)));
    }
    return [...path,q];
  });
}

// On a dry crossing a local line can replace a nearby ordinary stop with
// a shared platform. Preserve through stations, termini and stop order.
function addExchanges(lines:StreetSegment[],m:number,dry:(p:Vec2)=>boolean){
  const used=new Map<string,number>();
  for(const s of lines)for(const p of s.stops??[])used.set(key(p),(used.get(key(p))??0)+1);
  function movable(s:StreetSegment,p:Vec2){
    const stops=s.stops!;
    const i=stops.reduce((j,q,k)=>dist(p,q)<dist(p,stops[j])?k:j,0);
    if(dist(p,stops[i])<.0001)return i;
    if(!i||i+1===stops.length||used.get(key(stops[i]))!==1)return -1;
    const pitch=s.railService==='tram'?540:s.railService==='metro'?1120:3100;
    if(dist(p,stops[i])*m>pitch*.45||
      Math.min(dist(p,stops[i-1]),dist(p,stops[i+1]))*m<pitch*.56)return -1;
    return i;
  }
  const shared=lines.flatMap(s=>s.stops!.filter(p=>used.get(key(p))!>1));
  for(const [n,a] of lines.entries())for(const b of lines.slice(n+1)){
    if(a.railService==='intercity'||b.railService==='intercity')continue;
    if(a.railService!=='metro'&&b.railService!=='metro')continue;
    for(let i=1;i<a.points.length;i++)for(let j=1;j<b.points.length;j++){
      const [x,y]=a.points[i-1],[u,v]=b.points[j-1];
      const dx=a.points[i][0]-x,dy=a.points[i][1]-y,du=b.points[j][0]-u,dv=b.points[j][1]-v;
      const det=dx*dv-dy*du;
      if(!det||Math.abs(det)<.37*Math.hypot(dx,dy)*Math.hypot(du,dv))continue;
      const t=((u-x)*dv-(v-y)*du)/det,r=((u-x)*dy-(v-y)*dx)/det;
      if(t<0||t>1||r<0||r>1)continue;
      const p:Vec2=[x+t*dx,y+t*dy];
      if(shared.some(q=>dist(q,p)*m<1250)||!dry(p))continue;
      const ia=movable(a,p),ib=movable(b,p);
      if(ia<0||ib<0)continue;
      a.stops![ia]=p;b.stops![ib]=p;shared.push(p);used.set(key(p),2);
    }
  }
}

export function buildTransit(l:StreetLayoutScene,w:number,h:number,urbanRail=true){
  const m=l.metersPerUnit!,hubs=l.metropolis!.hubs,core=hubs[0],mega=l.cityScale==='megacity';
  const waters=l.waterFeatures.map(f=>buildPolyCache(f.polygon));
  const sea=waters.filter((_,i)=>l.waterFeatures[i].kind==='harbor');
  const dry=(p:Vec2)=>p[0]>0&&p[1]>0&&p[0]<w&&p[1]<h&&
    waters.every(c=>!pointInPolyCache(...p,c)&&!polyCacheWithinDist(...p,c,18/m));
  const lines:StreetSegment[]=[];
  const underground:StreetSegment[]=[];
  const inland=(path:Vec2[])=>path.every((p,i)=>!i||sea.every(c=>!polyCacheSegCloserThan(c,...path[i-1],...p,14/m)));
  const roads=l.streets.filter(s=>s.kind==='arterial'&&!s.sourceRouteId&&s.corridor!=='belt');
  const rays=hubs.slice(1).filter(dry).map(end=>{
    // Interchanges follow the built corridors. Pull a coastal junction
    // inland when necessary, without moving a surveyed city or terminus.
    for(const fraction of [.32,.39,.26,.45,.51,.58,.21]){
      const spine=compact(mix(core,end,fraction));
      const candidates=roads.flatMap(s=>s.points).filter(q=>dry(q)&&dist(q,spine)<dist(core,end)*.116)
        .sort((a,b)=>dist(a,spine)-dist(b,spine));
      const mid=candidates[0]??spine;
      if(dry(mid)&&dist(core,mid)*m>880&&dist(mid,end)*m>1000)return {end,mid};
    }
  }).filter((a):a is {end:Vec2;mid:Vec2}=>!!a)
    .sort((a,b)=>Math.atan2(a.end[1]-core[1],a.end[0]-core[0])-Math.atan2(b.end[1]-core[1],b.end[0]-core[0]));
  const pairs=Math.floor(rays.length/2);
  function service(kind:'commuter'|'metro',knots:Vec2[],loop=false){
    if(knots.length<(loop?4:2)||!knots.every(dry))return false;
    const train=kind==='commuter',code=(train?'S':'M')+(1+lines.filter(q=>q.railService===kind).length);
    const curves=spans(knots,loop);
    const points=[knots[0]],stops=[knots[0]];
    for(const path of curves){
      if(path.some(p=>p[0]<0||p[1]<0||p[0]>w||p[1]>h)||!inland(path))return false;
      if(length(path)*m<650)return false;
      points.push(...path.slice(1));
      stops.push(...halts(path,(train?3420:mega?1440:1120)/m,dry).slice(1));
    }
    const line:StreetSegment={id:'urban-'+code,kind:'rail',serviceCode:code,railService:kind,
      name:code+(train?' 市域铁路':loop?' 地铁环线':' 地铁'),points,stops,width:(train?16:6)/m};
    lines.push(line);
    (train?l.streets:underground).push(line);
    return true;
  }
  if(l.cityScale!=='town'&&pairs>=1){
    // Stop on the existing intercity track at the longitudinal position
    // of a real station, excluding lines just passing through the region.
    const gateways:Vec2[]=[];
    for(const yard of l.stationYards??[]){
      const rail=l.streets.find(s=>s.id===yard.railId);
      if(!rail||rail.through)continue;
      const p=mix(yard.site[0],yard.site[2],.5);
      const projections=rail.points.slice(1).map((b,i)=>{
        const a=rail.points[i],dx=b[0]-a[0],dy=b[1]-a[1];
        return mix(a,b,Math.min(1,Math.max(0,((p[0]-a[0])*dx+(p[1]-a[1])*dy)/(dx*dx+dy*dy||1))));
      });
      const join=projections.sort((a,b)=>dist(p,a)-dist(p,b))[0];
      if(!join||!dry(join)||dist(join,p)*m>550)continue;
      (rail.stops??=[]).push(join);
      if(gateways.every(v=>dist(v,join)*m>1200))gateways.push(join);
    }
    const near=gateways.filter(p=>dist(p,core)<h*.13).sort((a,b)=>dist(a,core)-dist(b,core))[0]??core;
    const axisCount=urbanRail?Math.min(pairs,mega?3:2):0;
    for(let i=0;i<axisCount;i++){
      const a=rays[i],b=rays[i+pairs];
      // Offset the spine so that express tracks and local subway lines
      // share specific exchanges, never the entire alignment.
      const side=(u:Vec2,v:Vec2,sign:number)=>{
        const p=mix(u,v,.58),k=Math.min(.18,2050/(dist(u,v)*m))*sign;
        const bend=compact([p[0]+(u[1]-v[1])*k,p[1]+(v[0]-u[0])*k]);
        const rail=gateways.find(g=>dist(p,g)<dist(u,v)*.27);
        return rail??(dry(bend)?bend:p);
      };
      const x=side(a.end,near,1),y=side(near,b.end,-1);
      if(!service('commuter',[a.end,x,near,y,b.end].filter(dry)))
        service('commuter',[a.end,near,b.end]);
    }
    const ring=rays.map(r=>r.mid).filter((q,i,list)=>list.slice(0,i).every(v=>dist(v,q)*m>920));
    if(ring.length>=4){
      // A broken coastal ring becomes a connected arc. No viaduct over
      // an entire bay and no station in open water.
      if(!service('metro',ring,true)){
        const parts=spans(ring,true);
        const cut=parts.findIndex(p=>!inland(p));
        let arc:Vec2[]=[];
        for(let j=1;j<=ring.length;j++){
          const i=(cut+j)%ring.length;
          arc.push(ring[i]);
          if(!inland(parts[i])||j===ring.length){
            if(arc.length>2)service('metro',arc);
            arc=[];
          }
        }
      }
    }
    for(let i=0;i<pairs;i++){
      const a=rays[i],b=rays[i+pairs];
      // Choose an inner neighbourhood relative to this chord. Taking an
      // unrelated spoke as a control point creates U-turns on coasts.
      const mid=mix(a.mid,b.mid,.5);
      const dx=b.mid[0]-a.mid[0],dy=b.mid[1]-a.mid[1];
      const k=Math.min(.14,1980/(Math.hypot(dx,dy)*m||1));
      const centre=[1,-1,.5,-.5,0].map(t=>compact([mid[0]-dy*k*t,mid[1]+dx*k*t])).find(dry);
      const joint=i===0&&dry(near)&&dist(near,mid)<dist(a.mid,b.mid)*.29?near:centre;
      const mids=joint?[a.mid,joint,b.mid]:[a.mid,b.mid];
      if(!service('metro',[a.end,...mids,b.end])){
        if(!service('metro',[a.end,...mids])&&!service('metro',[...mids,b.end]))service('metro',mids);
      }
    }
  }
  // Surface services are short feeders, using uninterrupted avenues.
  // A disconnected piece left by clipping a bay does not become a line.
  const exchanges=lines.flatMap(s=>s.stops??[]);
  const eligible=roads.filter(s=>dry(s.points[0])&&dry(s.points.at(-1)!)&&
    length(s.points)*m>=1250&&length(s.points)*m<=(mega?27000:18000)&&
    (!exchanges.length||exchanges.some(q=>dist(q,s.points[0])<.001||dist(q,s.points.at(-1)!)<.001)));
  const ends=new Set<string>();
  for(const street of eligible.sort((a,b)=>length(a.points)-length(b.points))){
    const a=key(street.points[0]),b=key(street.points.at(-1)!);
    if(ends.has(a)&&ends.has(b))continue;
    const code='T'+(1+lines.filter(s=>s.railService==='tram').length);
    const stops=halts(street.points,560/m,dry);
    const line:StreetSegment={id:'line-'+street.id,kind:'rail',railService:'tram',serviceCode:code,
      name:code+' 有轨电车',hostStreetId:street.id,points:street.points,width:7/m,stops};
    lines.push(line);l.streets.push(line);
    ends.add(a);ends.add(b);
    if(ends.size>=5)break;
  }
  const rail=l.streets.filter(s=>s.railService==='intercity');
  addExchanges([...lines,...rail.filter(s=>s.stops?.length)],m,dry);
  const groups=new Map<string,Set<string>>();
  for(const s of [...lines,...rail])for(const q of s.stops??[]){
    const k=key(q);
    if(!groups.has(k))groups.set(k,new Set());
    groups.get(k)!.add(s.id);
  }
  for(const s of [...lines,...rail])if(s.stops)s.transfers=s.stops.filter(q=>groups.get(key(q))!.size>=2);
  return underground;
}
