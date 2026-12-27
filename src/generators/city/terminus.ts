import type { BoundaryAnchor, StreetLayoutScene, StreetSegment, StreetWallRing, StreetWaterFeature, Vec2 } from '../../schema';
import { dist } from '../../engine/geometry';
import { MinHeap } from '../../engine/heap';
import { buildPolyCache, pointInPolyCache, polyCacheSegCloserThan } from './geometry';
import { roundPt } from './shared';
import { buildStationYards } from './civicStreets';

type Lots=NonNullable<StreetLayoutScene['precincts']>;
type Yard=NonNullable<StreetLayoutScene['stationYards']>[number];

/** Route the inbound branches as a tree rooted beyond the platform switches.
 * Stop a branch at its first shared vertex. No duplicated rails on the trunk. */
function approaches(width:number,height:number,entries:BoundaryAnchor[],head:Vec2,station:Vec2,
  obstacles:Vec2[][],water:StreetWaterFeature[],trunk:string) {
  const blocks=obstacles.map(poly=>buildPolyCache(poly));
  const rivers=water.filter(w=>w.kind==='river'||w.kind==='canal').map(w=>buildPolyCache(w.polygon));
  const wet=(p:Vec2)=>rivers.some(r=>pointInPolyCache(...p,r));
  const clear=(a:Vec2,b:Vec2)=>!blocks.some(k=>polyCacheSegCloserThan(k,...a,...b,5));
  const step=Math.max(9,Math.min(width,height)/70);
  const columns=Math.floor(width/step),rows=Math.floor(height/step);
  const root=columns*rows;
  const nodes:Vec2[]=Array.from({length:root},(_,i)=>roundPt([(i%columns+0.5)*step,(Math.floor(i/columns)+0.5)*step]));
  nodes.push(head);
  const cost=new Float64Array(root+1).fill(Infinity);
  const parent=new Int32Array(root+1).fill(-1);
  const done=new Uint8Array(root+1);
  const heap=new MinHeap();
  cost[root]=0;
  heap.push(root,0);
  const link=(i:number,j:number)=>{
    if(j<0||j>=root||done[j]) return;
    const a=nodes[i],b=nodes[j],d=dist(a,b);
    if(d>step*(i===root?2.8:2.3)||!clear(a,b)) return;
    const prev=parent[i]>=0?nodes[parent[i]]:station;
    const turn=1-((a[0]-prev[0])*(b[0]-a[0])+(a[1]-prev[1])*(b[1]-a[1]))/Math.max(1,d*dist(prev,a));
    // The throat has to face the platform tangent. A line coming from the
    // opposite side bends around outside instead of reversing on the switch.
    if(i===root && turn>0.12) return;
    const score=cost[i]+d*(wet(b)?5:1)+turn*step*3;
    if(score<cost[j]) {cost[j]=score;parent[j]=i;heap.push(j,score);}
  };
  while(heap.size){
    const i=heap.pop();
    if(done[i]) continue;
    done[i]=1;
    if(i===root){for(let j=0;j<root;j++) link(i,j);continue;}
    for(let x=-2;x<=2;x++)for(let y=-2;y<=2;y++) if(x*x+y*y<=5) link(i,i+x+y*columns);
  }
  const attached=new Map<number,string>([[root,trunk]]);
  const result:StreetSegment[]=[];
  for(const entry of entries){
    let end=-1,low=Infinity;
    for(let i=0;i<root;i++){
      const d=dist(entry.position,nodes[i]);
      if(d>step*3 || cost[i]+d>=low || !clear(entry.position,nodes[i])) continue;
      end=i; low=cost[i]+d;
    }
    if(end<0) return;
    const id='st-rail-ext-feed-'+entry.id;
    const path:Vec2[]=[entry.position];
    while(!attached.has(end) || wet(nodes[end])){
      if(end===root || end<0) return;
      attached.set(end,id);
      path.push(nodes[end]);
      end=parent[end];
    }
    path.push(nodes[end]);
    result.push({id,kind:'rail',railService:'intercity',width:4.5,points:path,
      connectsFrom:entry.id,connectsTo:attached.get(end)});
  }
  // Ease free corners but preserve points shared by two services and crossings.
  const fixed=new Set(result.map(s=>s.points.at(-1)!));
  for(const s of result){
    const path=s.points;
    s.points=[path[0]];
    for(let i=1;i<path.length-1;i++){
      const a=path[i-1],b=path[i],c=path[i+1];
      const blend=(p:Vec2)=>roundPt([b[0]*0.68+p[0]*0.32,b[1]*0.68+p[1]*0.32]);
      const u=blend(a),v=blend(c);
      if(fixed.has(b) || !clear(u,v)) s.points.push(b);
      else s.points.push(u,v);
    }
    s.points.push(path.at(-1)!);
  }
  return result;
}

// Bridge only the wet run, including the bank margins. Old gate approaches
// no longer carry rails, so their bridge decks must disappear as well.
// Clip every approach to the water outline. Fixed-step sampling skips
// narrow tributaries, especially when one plan unit represents 75 metres.
export function crossingSpans(w:StreetWaterFeature,roads:StreetSegment[],m:number){
  const polygon=w.polygon,wet=buildPolyCache(polygon);
  const spans:NonNullable<StreetWaterFeature['bridges']>=[];
  for(const st of roads)for(let i=1;i<st.points.length;i++){
    const a=st.points[i-1],b=st.points[i],length=dist(a,b);
    if(length<.001||Math.max(a[0],b[0])<wet.minX||Math.min(a[0],b[0])>wet.maxX||
       Math.max(a[1],b[1])<wet.minY||Math.min(a[1],b[1])>wet.maxY)continue;
    const dx=b[0]-a[0],dy=b[1]-a[1];
    const marks=[0,1];
    for(let k=0;k<polygon.length;k++){
      const p=polygon[k],q=polygon[(k+1)%polygon.length];
      const u=q[0]-p[0],v=q[1]-p[1],d=dx*v-dy*u;
      if(Math.abs(d)<1e-10)continue;
      const x=p[0]-a[0],y=p[1]-a[1],t=(x*v-y*u)/d,r=(x*dy-y*dx)/d;
      if(r>=0&&r<=1&&t>0&&t<1)marks.push(t);
    }
    marks.sort((l,r)=>l-r);
    for(let j=1;j<marks.length;j++){
      const t=(marks[j]+marks[j-1])/2,span=(marks[j]-marks[j-1])*length;
      const position:Vec2=[a[0]+t*dx,a[1]+t*dy];
      if(span<.0001||!pointInPolyCache(...position,wet))continue;
      spans.push({position,angle:Math.atan2(dy,dx),width:st.width+4/m,length:span+18/m,
        ...(st.kind==='rail'?{railId:st.id}:{})});
    }
  }
  return spans;
}

export function replaceRailBridges(water: StreetWaterFeature[], rails:StreetSegment[],meters?:number){
  for(const w of water) {
    if(w.kind!=='river' && w.kind!=='canal') continue;
    if(meters){w.bridges=crossingSpans(w,rails,meters);continue;}
    const poly=buildPolyCache(w.polygon);
    const decks=w.bridges=w.bridges?.filter(b=>!b.railId)??[];
    for(const rail of rails){
      let run:Vec2[]=[];
      const flush=()=>{
        if(!run.length) return;
        const a=run[0],b=run.at(-1)!;
        const angle=Math.atan2(b[1]-a[1],b[0]-a[0]);
        const off=run.reduce((r,p)=>Math.max(r,Math.abs((p[0]-a[0])*Math.sin(angle)-(p[1]-a[1])*Math.cos(angle))),0);
        decks.push({...(rail.kind==='rail'?{railId:rail.id}:{}),position:roundPt([(a[0]+b[0])/2,(a[1]+b[1])/2]),
          angle,width:Math.max(7.4,rail.width+2)+2*off,length:dist(a,b)+8});
        run=[];
      };
      for(let i=1;i<rail.points.length;i++){
        const a=rail.points[i-1],b=rail.points[i],steps=Math.ceil(dist(a,b));
        for(let k=0;k<steps;k++){
          const p:Vec2=[a[0]+(b[0]-a[0])*k/steps,a[1]+(b[1]-a[1])*k/steps];
          if(pointInPolyCache(...p,poly)) run.push(p); else flush();
        }
      }
      flush();
    }
  }
}

export function serveOuterTerminus(width:number,height:number,anchors:readonly BoundaryAnchor[],streets:StreetSegment[],
  water:StreetWaterFeature[],walls:StreetWallRing[],lots:Lots,name:string): Yard[]|undefined {
  const through=streets.filter(s=>s.kind==='rail' && s.through);
  const entries=anchors.filter(a=>a.kind==='railway' &&
    !through.some(s=>s.sourceRouteId===a.parentRouteId));
  if(entries.length<2) return;
  const roads=streets.filter(s=>s.kind!=='rail');
  const rails=streets.filter(s=>s.kind==='rail' && !s.through && s.railService!=='tram');
  const candidates=rails.flatMap(rail=>{
    const trial=[...roads,rail];
    const yard=buildStationYards(trial,water,walls,lots,true)[0];
    if(!yard?.accessId || (walls.length && yard.location!=='outer')) return [];
    const a=yard.site[0],b=yard.site[1],len=dist(a,b);
    const head=roundPt([b[0]+(b[0]-a[0])*32/len,b[1]+(b[1]-a[1])*32/len]);
    if(head[0]<10||head[0]>width-10||head[1]<10||head[1]>height-10) return [];
    if(water.some(w=>polyCacheSegCloserThan(buildPolyCache(w.polygon),...a,...head,3))) return [];
    const clearance=Math.min(head[0],head[1],width-head[0],height-head[1]);
    const score=entries.reduce((d,e)=>d+dist(head,e.position),0)-len*2+Math.max(0,135-clearance)*8;
    return [{yard,head,score,access:trial.find(s=>s.id===yard.accessId)!}];
  }).sort((a,b)=>a.score-b.score);
  for(const {yard,head,access} of candidates){
    const obstacles=[...walls.map(w=>w.outerRing),...lots.map(l=>l.polygon),yard.site,
      ...water.filter(w=>w.kind==='harbor'||w.kind==='pond').map(w=>w.polygon)];
    const trunk=yard.railId!;
    const feeds=approaches(width,height,entries,head,yard.site[1],obstacles,water,trunk);
    if(!feeds) continue;
    const lead: StreetSegment={id:trunk,kind:'rail',width:4.5,railService:'intercity',
      points:[yard.site[0],yard.site[1],head]};
    for(const feed of feeds){
      const entry=entries.find(a=>feed.id==='st-rail-ext-feed-'+a.id);
      if(entry && rails.some(s=>s.sourceRouteId && s.sourceRouteId===entry.parentRouteId))
        feed.sourceRouteId=entry.parentRouteId;
    }
    replaceRailBridges(water,[...through,...feeds]);
    streets.splice(0,streets.length,...roads,...through,lead,...feeds,access);
    for(const wall of walls) for(const gate of wall.gates) if(gate.kind==='rail_gate'){
      gate.kind='gate';
      gate.name=gate.anchorId && trunk.endsWith(gate.anchorId)?'车站门':'外城门';
      delete gate.anchorId;
    }
    return [{...yard,name,location:'outer',junction:head,approachIds:feeds.map(r=>r.id)}];
  }
}
