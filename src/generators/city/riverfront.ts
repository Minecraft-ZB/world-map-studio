import { bridgeQuays, type Landing } from './metroRiver';
import { marineFront } from './metroCoast';
import type { ReliefGrid,StreetBlockZone,StreetLayoutScene,StreetSegment,Vec2 } from '../../schema';
import { dist } from '../../engine/geometry';
import type { Prng } from '../../engine/prng';
import { type PolyCache,pointToSegDistSq,segSegDistSqXY,polyCacheWithinDist,buildPolyCache,FlatSpatialGrid,convexHull2D,pointInPolyCache,polyCacheSegCloserThan,polyPolyCloserThan,polySegCloserThan,signedArea } from './geometry';
import { closestPointOnSeg,offsetPolylineVariable,segIntersectParams } from './polylineOps';
import { roundPt } from './shared';

type Edge={a:Vec2;b:Vec2;gap:number};
const mix=(a:Vec2,b:Vec2,t:number):Vec2=>[a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t];
const centre=(b:StreetBlockZone):Vec2=>b.polygon.reduce<Vec2>((q,p)=>
  [q[0]+p[0]/b.polygon.length,q[1]+p[1]/b.polygon.length],[0,0]);

/** A bank, walkway, quay street and first row of lots share cross sections.
 * On a floodplain the quay tracks inland and the walk follows the wet edge.
 * Positions are physical offsets from the surveyed water polygon in metres. */
export function planBanks(base:StreetLayoutScene,w:number,h:number,demand:(p:Vec2)=>number,
  roads:Edge[],fronts:Map<StreetBlockZone,StreetSegment[]>,rng:Prng,ground:ReliefGrid|undefined,crossings:Map<StreetSegment,()=>void>){
  const m=base.metersPerUnit!,unit=Math.min(1,Math.max(.4,w*m/36000));
  const band=225*unit/m;
  const water=base.waterFeatures.map(f=>buildPolyCache(f.polygon));
  const spans:(()=>void)[]=[];
  const quays=new FlatSpatialGrid<{a:Vec2;b:Vec2;road?:StreetSegment}>(w,h,Math.max(w,h)/64),reserve:Edge[]=[];
  const onMap=([x,y]:Vec2)=>x>=0&&y>=0&&x<=w&&y<=h;
  const safe=(a:Vec2,b:Vec2)=>onMap(a)&&onMap(b)&&water.every(c=>!polyCacheSegCloserThan(c,...a,...b,10/m));
  const paved=base.stationYards?.map(y=>y.site)??[];
  const frontage:Vec2[][]=[];
  let serial=0;
  for(const f of base.waterFeatures){
    if(f.kind==='harbor'){
      const coast=marineFront(base,f,w,h,m,demand,(a,b)=>safe(a,b)&&!paved.some(p=>polySegCloserThan(p,...a,...b,13/m)),
        rng.fork(f.id).range(0,Math.PI*2),ground);
      if(coast.site){
        const {block,gate,access}=coast.site;
        base.blocks.push(block);
        base.streets.push(gate,access);
        fronts.set(block,[gate]);
        paved.push(block.polygon);
        frontage.push(block.polygon);
        for(const st of [gate,access])for(let i=1;i<st.points.length;i++){
          const a=st.points[i-1],b=st.points[i];
          reserve.push({a,b,gap:18/m});
          quays.insert(Math.min(a[0],b[0]),Math.min(a[1],b[1]),Math.max(a[0],b[0]),Math.max(a[1],b[1]),{a,b});
        }
      }
      reserve.push(...coast.reserve);
      for(const points of coast.streets){
        base.streets.push({id:'local-quay-'+serial++,name:'滨海路',kind:'street',corridor:'quay',points,width:18/m});
        for(let i=1;i<points.length;i++){
          const a=points[i-1],b=points[i];
          quays.insert(Math.min(a[0],b[0]),Math.min(a[1],b[1]),Math.max(a[0],b[0]),Math.max(a[1],b[1]),{a,b});
        }
      }
      continue;
    }
    const line=f.centerline;
    if((f.kind!=='river'&&!f.drainsTo)||!line||line.length<2)continue;
    // A neighbourhood tributary needs a narrow riparian strip, not a second
    // 450 m river reservation. Streets cross the residual strip at bridges.
    const mouth=(f.riverWidths?.at(-1)??0)*m;
    // A tidal trunk can be as wide as a regional river. Give it continuous
    // quays and actual landings, even when it originates inside the city.
    if(f.drainsTo&&mouth<295){
      const radii=line.map((_,i)=>(f.riverWidths?.[i]??12/m)*.5);
      const bank:NonNullable<typeof f.banks>=[];
      for(const sign of [-1,1]){
        const edge=offsetPolylineVariable(line,radii.map(r=>r*sign));
        const width=line.map((p,i)=>(9+Math.min(1,Math.max(0,.86-demand(p)))*26+
          11*Math.sin(i*.83+sign+line[0][0])**2)/m);
        const rim=offsetPolylineVariable(line,width.map((v,i)=>sign*(v+radii[i])));
        for(let i=1;i<line.length;i++){
          if(sign===1)reserve.push({a:line[i-1],b:line[i],gap:Math.max(radii[i-1],radii[i])+51/m});
          const a=edge[i-1],b=edge[i],c=rim[i],d=rim[i-1];
          const lo=mix(a,d,.68),hi=mix(b,c,.68);
          bank.push({kind:demand(line[i])>.34?'quay':'meadow',polygon:[a,b,c,d],walk:[lo,mix(lo,hi,.5),hi]});
        }
      }
      f.banks=bank;
      continue;
    }
    const landings=new Map<number,Landing[]>();
    const half=line.map((_,i)=>(f.riverWidths?.[i]??60/m)/2);
    const banks:NonNullable<typeof f.banks>=[];
    f.banks=banks;
    const bars=f.sandbars??=[];
    for(let i=1;i<line.length;i++)reserve.push({a:line[i-1],b:line[i],gap:Math.max(half[i-1],half[i])+band});
    for(const sign of [-1,1]){
      const edge=offsetPolylineVariable(line,half.map(r=>sign*r));
      const at=(i:number,offset:number)=>mix(line[i],edge[i],1+offset/Math.max(.01,half[i]));
      const measure=line.map((p,i)=>{
        const next=line[Math.min(line.length-1,i+1)],prev=line[Math.max(0,i-1)];
        const a=p[0]-prev[0],b=p[1]-prev[1],c=next[0]-p[0],d=next[1]-p[1];
        const bend=sign*(a*d-b*c)/Math.max(.01,Math.hypot(a,b)*Math.hypot(c,d));
        const density=demand(at(i,band));
        const texture=Math.sin(p[0]*.14+p[1]*.063+sign*1.88)+.35*Math.sin(p[1]*.49-p[0]*.24);
        const flood=Math.min(1,Math.max(0,(.55-density)*2.4+.17+.19*texture+Math.max(0,bend)*1.55));
        return {bend,flood,road:(36+146*flood)*unit/m};
      });
      let active:StreetSegment|undefined;
      let best:Vec2|undefined,bestScore=0;
      for(let i=1;i<line.length;i++){
        const j=i-1,s=measure[j],t=measure[i];
        const steps=Math.max(1,Math.round(dist(edge[j],edge[i])*m/(310*unit)));
        const bank=(x:number)=>mix(edge[j],edge[i],x);
        const road=(x:number)=>mix(at(j,s.road),at(i,t.road),x);
        const inland=(x:number)=>mix(at(j,band-10/m),at(i,band-10/m),x);
        const waterline=(x:number)=>mix(line[j],line[i],x);
        for(let n=0;n<steps;n++){
          const a=n/steps,b=(n+1)/steps,k=(a+b)/2;
          const p=roundPt(road(a)),q=roundPt(road(b)),mid=road(k);
          const access=demand(mid),flood=s.flood*(1-k)+t.flood*k;
          const wet=flood>.49,urban=access>.17;
          const span=dist(p,q)*m;
          if(span<3||!safe(p,q)||paved.some(site=>polySegCloserThan(site,...p,...q,10/m))){
            active=undefined;continue;
          }
          const usable=urban||access>.04;
          // Fade the two banks independently through the floodplain.
          const rim=(x:number)=>{
            const r=road(x),v=Math.min(1,Math.max(0,(.235-demand(r))/.22));
            const wave=.23+.63*Math.sin(r[0]*.061+r[1]*.094+sign*2.4)**2;
            return mix(r,bank(x),v*wave);
          };
          {
            const walk=[mix(bank(a),rim(a),.38),mix(bank(k),rim(k),.29+.08*Math.sin(n)),mix(bank(b),rim(b),.38)];
            banks.push({kind:!urban?'meadow':wet?'wetland':'quay',walk,polygon:[bank(a),bank(b),rim(b),rim(a)]});
            if(wet&&urban&&span*flood>bestScore){best=walk[1];bestScore=span*flood;}
          }
          // Accumulation on the inside of bends, tapering into the channel.
          if(n===0&&Math.max(s.bend,t.bend)>.105&&span>64&&half[i]*m>24&&usable){
            const c=s.bend>t.bend?0:1;
            const reach=Math.min(1,Math.max(.07,440/(span*steps)));
            const at=(v:number)=>c+(c?-1:1)*reach*v;
            const bar=[bank(c),bank(at(1)),mix(bank(at(.7)),waterline(at(.7)),.13),
              mix(bank(at(.3)),waterline(at(.3)),.34),mix(bank(c),waterline(c),.28)];
            bars.push(bar);
          }
          if(!urban){active=undefined;continue;}
          if(!active||dist(active.points.at(-1)!,p)>.02){
            active={id:'local-quay-'+serial++,name:'滨河路',kind:'street',corridor:'quay',points:[p],width:18/m};
            base.streets.push(active);
          }
          active.points.push(q);
          if(!n&&i>1){
            const choices=landings.get(j)??[];
            choices.push({point:p,road:active,distance:j,score:access-s.flood*.14-Math.abs(s.bend)*.64});
            landings.set(j,choices);
          }
          quays.insert(Math.min(p[0],q[0]),Math.min(p[1],q[1]),Math.max(p[0],q[0]),Math.max(p[1],q[1]),{a:p,b:q,road:active});
          if(wet||span<49||Math.min(dist(inland(a),p),dist(inland(b),q))*m<54)continue;
          const lo=a+(b-a)*.035,hi=b-(b-a)*.035;
          const front=(k:number)=>mix(road(k),inland(k),.16);
          const poly=[front(lo),front(hi),inland(hi),inland(lo)];
          if(signedArea(poly)<0)poly.reverse();
          if(!poly.every(onMap)||signedArea(poly)*m*m<2100||
            base.waterFeatures.some(v=>polyPolyCloserThan(poly,v.polygon,.1))||
            roads.some(e=>polySegCloserThan(poly,...e.a,...e.b,e.gap))||
            paved.some(site=>polyPolyCloserThan(site,poly,.1))||
            frontage.some(other=>polyPolyCloserThan(poly,other,.04)))continue;
          const id='front-'+serial++,kind=access>.55?'commercial':'residential';
          const lot:StreetBlockZone={id,riverFront:f.id,development:'extension',polygon:poly,kind,buildings:[]};
          // A run of waterfront parcels can share a rear garden, or open
          // across the quay into a forecourt. Leave a break between groups.
          const lane=rng.fork(id);
          const count=Math.max(1,Math.round(span/lane.range(60,115)));
          const depthMeters=Math.min(dist(front(lo),inland(lo)),dist(front(hi),inland(hi)))*m;
          const court=depthMeters>95&&lane.chance(.73);
          const point=(k:number,t:number)=>mix(front(k),inland(k),t);
          function build(x:number,y:number,near:number,far:number){
            const roof=[point(x,near),point(y,near),point(y,far),point(x,far)];
            const width=Math.round(dist(roof[0],roof[1])*m);
            if(width<10||dist(roof[0],roof[3])*m<8)return;
            const floors=lane.nextInt(3,access>.55?21:10);
            lot.buildings.push({id:id+'-'+lot.buildings.length,kind,polygon:roof,roofForm:'terrace',heightTier:floors>9?3:2,
              roofColor:lane.pick(['#c4bbaf','#bdc1c1','#acb6bc','#d0c3b3']),
              plot:{development:'extension',entrance:point((x+y)/2,near),floors,blockId:id,
                use:kind==='commercial'?'shop_house':'dwelling',frontageMeters:width}});
          }
          const slot=(hi-lo)/count;
          for(let z=0;z<count;z++){
            if(count>1&&lane.chance(.11))continue;
            const x=lo+slot*(z+.06),y=x+slot*lane.range(.55,.84);
            const setback=lane.range(.05,.22),depth=Math.min(.47,lane.range(18,35)/depthMeters);
            if(lane.chance(.3)&&depthMeters>70){
              const u=x+slot*lane.range(.25,.46);
              build(x,u,.14,.62);
              if(y-u>.28*slot)build(u+.07*slot,y,.26,.5);
            }else build(x,y,setback,setback+depth);
            if(court&&lane.chance(.84))build(x,y-slot*.08,.71,.92);
          }
          frontage.push(poly);base.blocks.push(lot);fronts.set(lot,[active]);
        }
      }
      if(best&&bestScore>160&&!base.districtLabels!.some(l=>l.name==='河湾湿地公园'))
        base.districtLabels!.push({name:'河湾湿地公园',position:best,kind:'park'});
    }
    spans.push(()=>bridgeQuays(base,f,landings,demand,crossings,entries));
  }
  // Stop grid streets at their first quay, keeping the dry approach on each side.
  function approaches(a:Vec2,b:Vec2){
    let lo=Infinity,hi=-Infinity;
    quays.query(Math.min(a[0],b[0]),Math.min(a[1],b[1]),Math.max(a[0],b[0]),Math.max(a[1],b[1]),e=>{
      const hit=segIntersectParams(...a,...b,...e.a,...e.b);
      if(hit){lo=Math.min(lo,hit[0]);hi=Math.max(hi,hit[0]);}
      return false;
    });
    if(lo>hi)return [[a,b]];
    return [[a,roundPt(mix(a,b,lo))],[roundPt(mix(a,b,hi)),b]];
  }
  const entries=new Map<StreetSegment,Vec2[]>();
  function connectBridges(){
    // Only endpoints of retained, dry streets are bridge approach candidates.
    for(const st of base.streets){
      if(st.kind!=='street'||st.corridor||st.width*m<12)continue;
      for(const p of [st.points[0],st.points.at(-1)!]){
        const [x,y]=p;
        quays.query(x-.02,y-.02,x+.02,y+.02,e=>{
          if(!e.road||dist(p,closestPointOnSeg(p,e.a,e.b))>.008)return false;
          const pts=entries.get(e.road)??[];
          pts.push(p);
          entries.set(e.road,pts);
          return true;
        });
      }
    }
    for(const span of spans)span();
  }
  return {reserve,approaches,connectBridges};
}

/** Select serviced parks by catchment, with neighbours around one central
 * site. The limited set of civic sites replaces independent lot lotteries. */
export function planMetroParks(base:StreetLayoutScene,w:number){
  const m=base.metersPerUnit!,plan=base.metropolis!;
  const eligible=base.blocks.filter(b=>!b.riverFront&&b.kind!=='workshop'&&
    signedArea(b.polygon)*m*m>Math.min(30000,(w*m*.012)**2)).map(b=>({b,p:centre(b),area:signedArea(b.polygon)}))
    // A sliver alongside the river can carry a walk. A district park
    // needs enough depth for its plaza, trees and return paths.
    .filter(({b,area})=>b.polygon.every((p,i)=>area>.17*dist(p,b.polygon[(i+1)%b.polygon.length])**2));
  const parks:Vec2[]=[];
  const reserved=base.streets.filter(s=>s.kind!=='street'||s.sourceRouteId||s.corridor);
  const parcels=base.blocks.map(b=>({b,box:buildPolyCache(b.polygon)}));
  const merged=new Set<StreetBlockZone>();
  const catchments=[...plan.hubs,...base.streets.flatMap(s=>s.railService==='tram'?s.stops??[]:[])];
  for(const [i,hub] of catchments.entries()){
    const scale=w/1600;
    const candidates=eligible.filter(a=>!merged.has(a.b)&&a.b.kind!=='park'&&dist(a.p,hub)<(i?60:69)*scale&&dist(a.p,hub)>12*scale&&
      parks.every(p=>dist(a.p,p)>(i>=plan.hubs.length?55:88)*scale));
    // Neighbourhood greens serve a stop or local centre. Do not consume
    // every largest available industrial-scale parcel around the network.
    const target=(i===0?650000:i<plan.hubs.length?240000:96000)/(m*m);
    const score=(a:typeof eligible[number])=>-Math.abs(Math.log(a.area/target))*18-dist(hub,a.p)*.55;
    const site=candidates.sort((a,b)=>score(b)-score(a))[0];
    if(!site)continue;
    const group=[site];
    for(const next of candidates.slice(1)){
      if(group.length>=(i>=plan.hubs.length?1:i?2:6)||group.reduce((sum,a)=>sum+a.area,0)>w*w*(i?.00012:.00024))break;
      if(polyPolyCloserThan(site.b.polygon,next.b.polygon,42/m))group.push(next);
    }
    // Compose a single contiguous garden where the perimeter is unobstructed.
    // Never swallow unrelated properties, water, or a through route.
    const b=site.b;
    if(group.length>1){
      const boundary=convexHull2D(group.flatMap(a=>a.b.polygon));
      const box=buildPolyCache(boundary),members=new Set(group.map(a=>a.b));
      const blocked=parcels.some(({b:other,box:c})=>!members.has(other)&&!merged.has(other)&&
        c.minX<box.maxX&&c.maxX>box.minX&&c.minY<box.maxY&&c.maxY>box.minY&&
        polyPolyCloserThan(boundary,other.polygon,.01))||
        reserved.some(s=>s.points.slice(1).some((q,j)=>polyCacheSegCloserThan(box,...s.points[j],...q,s.width*.5)))||
        base.waterFeatures.some(f=>polyPolyCloserThan(boundary,f.polygon,.12))||
        base.stationYards?.some(y=>polyPolyCloserThan(boundary,y.site,.3));
      if(!blocked){
        for(const a of group)if(a!==site)merged.add(a.b);
        b.polygon=boundary;
        const entry=parcels.find(c=>c.b===b)!;
        entry.box=box;
        for(const s of base.streets){
          if(s.kind!=='street'||s.sourceRouteId||s.corridor||s.points.length!==2)continue;
          const [a,b]=s.points;
          if([.18,.5,.82].every(t=>pointInPolyCache(...mix(a,b,t),box))){
            s.kind='passage';s.width=4/m;
          }
        }
      }
    }
    b.kind='park';b.parkRole=i?'district':'central';b.development='garden';b.buildings=[];delete b.fabric;
    const position=centre(b);
    parks.push(position);
    if(!i)base.districtLabels!.push({kind:'park',name:'中央公园',position});
  }
  base.blocks=base.blocks.filter(b=>!merged.has(b));
}

/** Plant avenues in connected runs, with space at junctions and bridges. */
function plantAvenues(base:StreetLayoutScene,demand:(p:Vec2)=>number,rng:Prng,roads:FlatSpatialGrid<Edge>){
  const m=base.metersPerUnit!,trees=base.trees??=[];
  const wet=base.waterFeatures.map(f=>buildPolyCache(f.polygon));
  for(const st of base.streets){
    if(st.id.startsWith('local-gate-'))continue;
    const bank=st.corridor==='quay';
    const local=st.kind==='street'&&!bank;
    if(local&&st.id.startsWith('local-m'))continue;
    if(local?(!rng.chance(.035)||demand(st.points[0])<.5):!bank&&(st.kind!=='arterial'||st.corridor==='belt'||st.elevated))continue;
    const gap=rng.range(15,23)/m;
    for(let i=1;i<st.points.length;i++){
      const a=st.points[i-1],b=st.points[i],length=dist(a,b);
      if(length*m<65||demand(mix(a,b,.5))<(bank?.21:.47))continue;
      const side=rng.chance(.5)?1:-1,k=(st.width/2+4.4/m)/length;
      for(let d=14/m;d<length-14/m;d+=gap){
        const q=mix(a,b,d/length);
        if(!local&&Math.sin((q[0]+q[1]*.5)*.21)<(bank?-.72:-.1))continue;
        const p=roundPt([q[0]+side*(b[1]-a[1])*k,q[1]-side*(b[0]-a[0])*k]);
        if(wet.some(c=>polyCacheSegCloserThan(c,...q,...p,5/m)))continue;
        // At an acute junction the intersecting carriageway may still
        // cover the verge long after the centreline crossing. Check the
        // whole crown against the finished road, tram and footway network.
        const radius=Math.floor(rng.range(2.4,3.7)*100/m)/100;
        const [x,y]=p;
        if(roads.query(x-radius,y-radius,x+radius,y+radius,e=>
          pointToSegDistSq(x,y,...e.a,...e.b)<(e.gap+radius)**2))continue;
        trees.push({position:p,radius,kind:'avenue',clusterId:st.id});
      }
    }
  }
  // Keep complete stands at regular intervals along heavily planted routes.
  // In very large conurbations this bounds archive size without thinning
  // individual rows or loading the entire budget onto the first avenue.
  const capacity=16000;
  if(trees.length>capacity){
    const n=Math.floor(capacity/16);
    const ratio=trees.length/n;
    base.trees=[];
    for(let i=0;i<n;i++){
      const j=Math.floor(i*ratio);
      base.trees.push(...trees.slice(j,j+16));
    }
  }
}

/** Walkable transition from a dead end to the towpath. Keep the source
 * street intact and reject a shortcut across a building, track or stream. */
function linkBankWalks(l:StreetLayoutScene,m:number,
  sites:FlatSpatialGrid<PolyCache>,roads:FlatSpatialGrid<Edge>,banks:FlatSpatialGrid<Edge>){
  for(const f of l.waterFeatures)for(const {walk,kind} of f.banks??[]){
    if(kind!=='quay')continue;
    for(let j=1;j<walk.length;j++){
      const a=walk[j-1],b=walk[j];
      banks.insert(Math.min(a[0],b[0]),Math.min(a[1],b[1]),Math.max(a[0],b[0]),Math.max(a[1],b[1]),{a,b,gap:0});
    }
  }
  const tips=new Map<string,Vec2|null>();
  for(const s of l.streets)if(s.kind==='street'&&!s.corridor&&!s.elevated&&!s.sourceRouteId){
    for(const i of [0,s.points.length-1]){
      const tip=s.points[i],k=tip.join();
      tips.set(k,tips.has(k)?null:s.points[i?i-1:1]);
    }
  }
  const range=285/m,margin=3/m;
  const points:Vec2[]=[];
  function free(a:Vec2,b:Vec2,origin?:Vec2,landing?:Edge){
    const x0=Math.min(a[0],b[0])-margin,x1=Math.max(a[0],b[0])+margin;
    const y0=Math.min(a[1],b[1])-margin,y1=Math.max(a[1],b[1])+margin;
    return !sites.query(x0,y0,x1,y1,o=>polyCacheSegCloserThan(o,...a,...b,margin))&&
      !roads.query(x0,y0,x1,y1,s=>{
        if(s===landing||origin&&(origin===s.a||origin===s.b))return false;
        return segSegDistSqXY(...a,...b,...s.a,...s.b)<(s.gap+margin)**2;
      });
  }
  for(const s of l.streets){
    if(s.kind!=='street'||s.elevated||s.sourceRouteId)continue;
    const quay=s.corridor==='quay';
    if(s.corridor&&!quay)continue;
    let last:Vec2|undefined;
    for(const tip of quay?s.points:[s.points[0],s.points.at(-1)!]){
      const prev=quay?undefined:tips.get(tip.join());
      if(!quay&&!prev||last&&dist(tip,last)*m<172)continue;
      const [x,y]=tip,d=prev?dist(tip,prev):0;
      if(prev&&d<.01)continue;
      const ux=prev?(x-prev[0])/d:0,uy=prev?(y-prev[1])/d:0;
      let best=range;
      const route:Vec2[]=[];
      banks.query(x-range,y-range,x+range,y+range,e=>{
        // A floodplain can have a riverside street but no public towpath.
        // Connect the dry side of a cul-de-sac to the street itself. Only
        // this exact destination segment may touch the end of the link.
        if(e.gap>0&&quay)return false;
        const q=closestPointOnSeg(tip,e.a,e.b);
        const len=dist(tip,q);
        if(len<(quay?92:22)/m||len>=best||(!quay&&ux*(q[0]-x)+uy*(q[1]-y)<len*.15))return false;
        if(e.gap>0){
          if(len*m>165||ux*(q[0]-x)+uy*(q[1]-y)<len*.55||!free(tip,q,tip,e))return false;
          best=len;route.splice(0,3,tip,q);
          return false;
        }
        // Where a whole green strip separates a street and a walk,
        // take a short path from an existing junction through the trees.
        const arm=Math.min(44/m,len*.39);
        const mid=quay?roundPt([x+.48*(q[0]-x)+.13*(q[1]-y),y+.48*(q[1]-y)-.13*(q[0]-x)]):
          roundPt([x+ux*arm,y+uy*arm]);
        if(!free(tip,mid,tip)||!free(mid,q))return false;
        best=len;route.splice(0,3,tip,mid,q);
        return false;
      });
      if(!route.length)continue;
      last=tip;
      const gap=2/m;
      l.streets.push({id:'walk-'+points.length,kind:'passage',points:route,width:gap*2});
      points.push(mix(route.at(-2)!,route.at(-1)!,.54));
      for(let i=1;i<route.length;i++){
        const a=route[i-1],b=route[i];
        roads.insert(Math.min(a[0],b[0])-gap,Math.min(a[1],b[1])-gap,
          Math.max(a[0],b[0])+gap,Math.max(a[1],b[1])+gap,{a,b,gap});
      }
    }
  }
  return points;
}

/** In the open strip between a towpath and the first developed plot, fit
 * stands of trees. The radius is the whole stand, not a single crown.
 * Reject the entire stand against both the served roads and the wet edge. */
export function plantStreetEdges(l:StreetLayoutScene,w:number,h:number,seed:Prng,demand:(p:Vec2)=>number){
  const waterfront=l.waterFeatures.some(f=>f.banks?.length);
  const m=l.metersPerUnit!;
  const sites=new FlatSpatialGrid<ReturnType<typeof buildPolyCache>>(w,h,10);
  const add=(poly:Vec2[])=>{
    const box=buildPolyCache(poly);
    sites.insert(box.minX,box.minY,box.maxX,box.maxY,box);
  };
  if(waterfront){
    for(const b of l.blocks){
      if(!b.riverFront)add(b.polygon);
      else for(const h of b.buildings)add(h.polygon);
    }
    for(const y of l.stationYards??[])add(y.site);
    for(const f of l.waterFeatures)add(f.polygon);
  }
  const roads=new FlatSpatialGrid<Edge>(w,h,10);
  // Preserve the actual road edge for collision checks. A towpath has zero road width.
  const banks=new FlatSpatialGrid<Edge>(w,h,12);
  for(const st of l.streets){
    const gap=st.width*.5;
    for(let i=1;i<st.points.length;i++){
      const a=st.points[i-1],b=st.points[i];
      const edge={a,b,gap};
      const x0=Math.min(a[0],b[0]),y0=Math.min(a[1],b[1]),x1=Math.max(a[0],b[0]),y1=Math.max(a[1],b[1]);
      roads.insert(x0-gap,y0-gap,x1+gap,y1+gap,edge);
      if(st.corridor==='quay'&&st.kind==='street'&&!st.elevated)banks.insert(x0,y0,x1,y1,edge);
    }
  }
  const entries=waterfront?linkBankWalks(l,m,sites,roads,banks):[];
  plantAvenues(l,demand,seed.fork('avenues'),roads);
  if(!waterfront)return;
  const rng=seed.fork('riparian');
  const plots=l.waterFeatures.flatMap(f=>(f.banks??[]).map(b=>({b,t:rng.next()}))).sort((a,b)=>a.t-b.t);
  const trees=l.trees??=[];
  let left=6400;
  function stand(q:Vec2,centre:number){
    for(let i=0;i<9&&left;i++){
      const r=rng.range(10,32)/m,angle=i*2.399+centre;
      const x=q[0]+Math.sin(angle)*Math.sqrt(i)*26/m,y=q[1]+Math.cos(angle)*Math.sqrt(i)*26/m;
      if(x<r||y<r||x>w-r||y>h-r||
        sites.query(x-r,y-r,x+r,y+r,k=>pointInPolyCache(x,y,k)||polyCacheWithinDist(x,y,k,r+1/m))||
        roads.query(x-r,y-r,x+r,y+r,k=>dist([x,y],closestPointOnSeg([x,y],k.a,k.b))<k.gap+r+1/m))continue;
      trees.push({kind:'grove',position:roundPt([x,y]),radius:Math.floor(r*100)/100});
      left--;
    }
  }
  for(const p of entries)stand(p,rng.next()*Math.PI);
  for(const {b,t} of plots){
    if(t>.77||!left)break;
    const [a,end,c,d]=b.polygon;
    const centre=rng.range(.04,.96);
    const bank=mix(a,end,centre),path=mix(d,c,centre);
    const length=dist(path,bank);
    if(length*m<1)continue;
    // The quay frontage occupies most of the first 215 m along a
    // developed bank. Put some stands behind it in unbuilt wedges
    // between the riverside properties and the diagonal street grid.
    const setback=t<.31&&b.kind==='quay'?rng.range(218,315):length*m+rng.range(36,107);
    stand(mix(bank,path,setback/(m*length)),centre);
  }
}
