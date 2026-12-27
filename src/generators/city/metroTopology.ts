import type { StreetBlockZone, StreetLayoutScene, StreetSegment, Vec2 } from '../../schema';
import { dist } from '../../engine/geometry';
import { closestPointOnSeg,segIntersectParams } from './polylineOps';
import { buildPolyCache,polyCacheSegCloserThan,polyCacheWithinDist } from './geometry';
import { roundPt } from './shared';

type Link={a:Vec2;b:Vec2;seen:number;cuts:Map<string,Vec2>};
const key=(p:Vec2)=>p.join(',');

function split(a:Link,b:Link){
  for(let i=0;i<2;i++)if(Math.max(a.a[i],a.b[i])+.016<Math.min(b.a[i],b.b[i])||
    Math.min(a.a[i],a.b[i])-.016>Math.max(b.a[i],b.b[i]))return;
  const hit=segIntersectParams(...a.a,...a.b,...b.a,...b.b);
  if(hit){
    const p=roundPt([a.a[0]+(a.b[0]-a.a[0])*hit[0],a.a[1]+(a.b[1]-a.a[1])*hit[0]]);
    a.cuts.set(key(p),p);
    b.cuts.set(key(p),p);
  }
  // T junctions and shared district edges can be subdivided differently on
  // either side. The tolerance is the rounding error of stored vertices.
  function join(link:Link,p:Vec2){
    const [x,y]=link.a,u=link.b[0]-x,v=link.b[1]-y;
    const t=((p[0]-x)*u+(p[1]-y)*v)/(u*u+v*v);
    if(t>0&&t<1&&Math.hypot(p[0]-x-t*u,p[1]-y-t*v)<.016)link.cuts.set(key(p),p);
  }
  join(a,b.a);join(a,b.b);join(b,a.a);join(b,a.b);
}

/** Only at-grade roads share junctions. Rail alignments are never treated as
 * roads. Keep streets reachable from the trunk system and their frontages. */
export function connectDistricts(layout:StreetLayoutScene,fronts:Map<StreetBlockZone,StreetSegment[]>){
  let sequence=0;
  const bins=new Map<string,Link[]>(),roads=new Map<StreetSegment,Link[]>();
  for(const street of layout.streets){
    if(street.kind==='rail'||street.elevated)continue;
    const links=street.points.slice(1).map((b,i)=>{
      const a=street.points[i];
      const link:Link={a,b,seen:0,cuts:new Map([[key(a),a],[key(b),b]])};
      sequence++;
      for(let x=Math.floor((Math.min(a[0],b[0])-.02)/10);x<=Math.floor((Math.max(a[0],b[0])+.02)/10);x++){
        for(let y=Math.floor((Math.min(a[1],b[1])-.02)/10);y<=Math.floor((Math.max(a[1],b[1])+.02)/10);y++){
          const id=x+','+y;
          const nearby=bins.get(id)??[];
          for(const other of nearby)if(other.seen!==sequence){
            other.seen=sequence;
            split(link,other);
          }
          nearby.push(link);
          bins.set(id,nearby);
        }
      }
      return link;
    });
    roads.set(street,links);
  }
  const at=new Map<string,StreetSegment[]>(),served=new Set<StreetSegment>();
  for(const [st,links] of roads){
    const pts:Vec2[]=[];
    for(const e of links)for(const p of [...e.cuts.values()].sort((a,b)=>dist(a,e.a)-dist(b,e.a))){
      if(pts.length&&dist(pts.at(-1)!,p)<.001)continue;
      pts.push(p);
      const k=key(p),neighbors=at.get(k)??[];
      neighbors.push(st);
      at.set(k,neighbors);
    }
    st.points=pts;
    if(st.kind==='arterial')served.add(st);
  }
  for(const road of served)for(const p of road.points)for(const s of at.get(key(p))??[])served.add(s);
  layout.streets=layout.streets.filter(s=>!frontage(s)||served.has(s));
  // The extra reach used to find the parent street is construction
  // geometry. Cut back the few metres beyond the actual junction;
  // keep any vertex that also belongs to another road.
  const m=layout.metersPerUnit!;
  for(const s of served)if(s.id.startsWith('local-m')){
    const pts=s.points;
    const stub=(p:Vec2,q:Vec2)=>dist(p,q)*m<9&&at.get(key(p))?.length===1&&
      at.get(key(q))?.some(t=>t!==s&&served.has(t));
    if(pts.length>2&&stub(pts[0],pts[1]))pts.shift();
    if(pts.length>2&&stub(pts.at(-1)!,pts.at(-2)!))pts.pop();
  }
  trimShoreEnds(layout,at,served);
  selectDistributors(served,at,layout.metersPerUnit!);
  layout.blocks=layout.blocks.filter(b=>fronts.get(b)?.some(s=>served.has(s)));
  for(const line of layout.streets)if(line.hostStreetId){
    const host=layout.streets.find(s=>s.id===line.hostStreetId);
    if(host)line.points=host.points;
  }
}

/** A locally proposed road that was cut by the shore should end at
 * the last dry junction. Leave stations, river crossings and surveyed links. */
function trimShoreEnds(l:StreetLayoutScene,at:Map<string,StreetSegment[]>,served:Set<StreetSegment>){
  const seas=l.waterFeatures.filter(f=>f.kind==='harbor').map(f=>buildPolyCache(f.polygon));
  if(!seas.length)return;
  const rivers=l.waterFeatures.filter(f=>f.kind!=='harbor').map(f=>buildPolyCache(f.polygon));
  const m=l.metersPerUnit!;
  const stops=new Map(l.streets.filter(s=>s.hostStreetId).map(s=>[s.hostStreetId,s.stops]));
  const fixed=new Set(l.metropolis?.hubs.map(key));
  for(const s of served){
    if(s.kind!=='arterial'||s.sourceRouteId||s.elevated)continue;
    for(let k=0;k<2;k++){
      const path=s.points;
      path.reverse();
      if(!seas.some(w=>polyCacheWithinDist(...path[0],w,75/m)))continue;
      const end=path.findIndex(p=>fixed.has(key(p))||at.get(key(p))?.some(q=>q!==s&&served.has(q)));
      if(end<=0||end>=path.length-1||dist(path[0],path[end])*m>1250)continue;
      if(path.slice(1,end+1).some((p,i)=>rivers.some(w=>polyCacheSegCloserThan(w,...path[i],...p,16/m))))continue;
      // Tram and road share the last junction. Trim the construction
      // tail only when every scheduled stop remains on the dry route.
      const kept=path.slice(end);
      if(stops.get(s.id)?.some(p=>!kept.slice(1).some((q,i)=>
        dist(closestPointOnSeg(p,kept[i],q),p)<.025)))continue;
      path.splice(0,end);
    }
  }
}

function frontage(s:StreetSegment){return s.id.startsWith('local-');}

/** Follow existing streets out from trunk junctions and bridges. Only
 * continuous, reasonably straight routes get the extra carriageway width.
 * Their 20 m right-of-way fits the 11 m setback on each frontage. */
function selectDistributors(roads:Set<StreetSegment>,at:Map<string,StreetSegment[]>,m:number){
  const used=new Set<StreetSegment>();
  function follow(st:StreetSegment,p:Vec2){
    const run:StreetSegment[]=[];
    let length=0;
    for(let i=0;i<19;i++){
      const a=st.points[0],b=st.points.at(-1)!;
      const from=p===a?b:a,len=dist(from,p);
      if(len*m<12||used.has(st)||run.includes(st))break;
      run.push(st);
      length+=len*m;
      let best=.74,next:StreetSegment|undefined,target:Vec2|undefined;
      for(const r of at.get(key(p))??[]){
        if(r===st||r.kind!=='street'||r.corridor||r.width*m<14||r.id.startsWith('local-crossing-'))continue;
        const head=r.points[0],tail=r.points.at(-1)!;
        const end=key(head)===key(p)?tail:key(tail)===key(p)?head:null;
        if(!end||used.has(r))continue;
        const dot=((end[0]-p[0])*(p[0]-from[0])+(end[1]-p[1])*(p[1]-from[1]))/(len*dist(p,end));
        if(dot>best){next=r;target=end;best=dot;}
      }
      if(!next||!target)break;
      st=next;p=target;
    }
    return {length,run};
  }
  // Generate a single name per through route, never per block. Retain it in
  // the street model so exports and wards can use the same names.
  let serial=0;
  const names=new Set([...roads].map(s=>s.name));
  function routeName(){
    const first='景清怀江桐云长湖平月青新松明枫燕柳海桂春华竹玉锦秋梧龙兰瑞南永文丰兴秀和金建宁石';
    const last='平安宁和青阳兴林园江泉云华源山湖康川城松州丰泰浦光海台达洲春新湾桐水秀溪远隆盛';
    for(let i=0;i<first.length*last.length;i++){
      const n=++serial*673;
      const a=first[n%first.length],b=last[Math.floor(n/first.length)%last.length];
      const name=a+b+'路';
      if(a!==b&&!names.has(name)){names.add(name);return name;}
    }
  }
  for(const s of roads){
    if(s.kind!=='arterial'&&s.corridor!=='quay')continue;
    let prior:Vec2|undefined;
    for(const p of s.points){
      if(prior&&dist(p,prior)*m<720)continue;
      let extended=false;
      for(const st of at.get(key(p))??[]){
        if(st.kind!=='street'||st.corridor||st.width*m<14||used.has(st)||st.id.startsWith('local-crossing-'))continue;
        const branches=[st.points[0],st.points.at(-1)!].filter(q=>dist(p,q)*m>=15).map(q=>follow(st,q));
        if(!branches.some(b=>b.length>=685))continue;
        const run=new Set(branches.flatMap(b=>b.run));
        const name=routeName();
        for(const r of run){
          used.add(r);
          r.width=20/m;
          if(!r.name&&name){r.name=name;r.generatedName=name;}
        }
        extended=true;
      }
      if(extended)prior=p;
    }
  }
}
