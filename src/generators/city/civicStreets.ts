import type { StreetLayoutScene, StreetSegment, StreetWallRing, StreetWaterFeature, Vec2 } from '../../schema';
import { dist } from '../../engine/geometry';
import { polyPolylineCloserThan, polyPolyCloserThan, buildPolyCache, polyCacheSegCloserThan, segCrossesSeg, pointInPolyCache } from './geometry';
import { closeRing, roundPt } from './shared';
import { type CivicPlan, nearest } from './civicPlan';

type Lots = NonNullable<StreetLayoutScene['precincts']>;

/** Split a crossing into approaches. The ring street around the reserved site joins the two sides. */
export function clipPrecincts(streets: StreetSegment[], lots: Lots) {
  if (!lots.length) return;
  const bounds = lots.map(l=>buildPolyCache(l.polygon));
  const out: StreetSegment[]=[];
  for (const st of streets) {
    if (st.elevated || st.kind==='rail' || st.id.startsWith('st-court-')) { out.push(st); continue; }
    let runs=[st.points];
    for (const r of bounds) {
      const next:Vec2[][]=[];
      for (const line of runs) {
        let path:Vec2[]=[line[0]];
        for (let j=1;j<line.length;j++) {
          const a=line[j-1],b=line[j];
          let lo=0,hi=1;
          for (const k of [0,1] as const) {
            const min=k ? r.minY:r.minX,max=k ? r.maxY:r.maxX,d=b[k]-a[k];
            if (Math.abs(d)<1e-6) { if (a[k]<=min || a[k]>=max) hi=-1; continue; }
            const u=(min-a[k])/d,v=(max-a[k])/d;
            lo=Math.max(lo,Math.min(u,v)); hi=Math.min(hi,Math.max(u,v));
          }
          if (hi<=lo+1e-5) { path.push(b);continue; }
          const at=(t:number)=>roundPt([a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t]);
          if (lo>0) path.push(at(lo));
          if (path.length>=2) next.push(path);
          path=hi<1 ? [at(hi),b] : [];
        }
        if (path.length>=2) next.push(path);
      }
      runs=next;
    }
    runs.forEach((points,i)=>{
      if (points.length>2 || dist(points[0],points[1])>0.35)
        out.push({...st,id:i ? st.id+'-court-'+i:st.id,points});
    });
  }
  streets.splice(0,streets.length,...out);
}

export function connectCivicSites(plan:CivicPlan, streets:StreetSegment[], walls:StreetWallRing[], water:StreetWaterFeature[]) {
  clipPrecincts(streets,plan.precincts);
  const wet=water.map(w=>buildPolyCache(w.polygon));
  const access=streets.filter(s=>s.kind!=='rail');
  // The ferry or bridge approach often predates the blocks around it. Continue it to a
  // civic forecourt or to the nearest transverse avenue before cutting smaller streets.
  const trunks = access.filter(s=>s.kind==='arterial' && !s.id.startsWith('st-bridge-') && !s.id.startsWith('st-ext-'));
  const targets = [...trunks.map(s=>s.points), ...plan.precincts.map(p=>p.polygon)];
  const connectors: Vec2[][] = [];
  for (const bridge of access.filter(s=>s.id.startsWith('st-bridge-'))) {
    const start=bridge.points[0], end=bridge.points.at(-1)!;
    for (const [p,back] of [[start,end],[end,start]]) {
      const options=targets.flatMap(line=>{
        const next=nearest(p,line);
        if (!next || next.distance<36 || next.distance>plan.radius*0.72) return [];
        const q=next.p;
        const direction=((p[0]-back[0])*(q[0]-p[0])+(p[1]-back[1])*(q[1]-p[1]))/(dist(p,back)*next.distance);
        if (direction<0.42) return [];
        // Avoid terminating a boulevard on the acute corner of another building lot.
        return [{q,cost:next.distance*(1.5-direction*0.65)}];
      }).sort((a,b)=>a.cost-b.cost);
      for (const {q} of options) {
        if (walls.some(w=>w.outerRing.slice(1).some((v,i)=>segCrossesSeg(...p,...q,...w.outerRing[i],...v)))) continue;
        const inset=(a:Vec2,b:Vec2):Vec2=>[a[0]+(b[0]-a[0])*5/dist(a,b),a[1]+(b[1]-a[1])*5/dist(a,b)];
        if (wet.some(w=>polyCacheSegCloserThan(w,...inset(p,q),...q,3))) continue;
        if (plan.precincts.some(l=>polyPolylineCloserThan(l.polygon,[p,inset(q,p)],2.5))) continue;
        if (connectors.some(([a,b])=>dist(b,q)<12 || segCrossesSeg(...p,...q,...a,...b))) continue;
        connectors.push([p,q]);
        streets.push({id:'st-court-avenue-'+connectors.length,kind:'arterial',points:[p,q],width:6.3});
        break;
      }
    }
  }
  // Link major squares to landing places on their own bank. Spread the approaches so that
  // there is room for a whole building block between the avenues as they leave the square.
  const landings = access.filter(s => s.id.includes('quay')).flatMap(s => s.points);
  const markets = plan.precincts.filter(p => p.purpose==='market' || p.purpose==='academy');
  for (const market of markets) {
    const [[x0,y0],,[x1,y1]]=market.polygon;
    const cx=(x0+x1)/2, cy=(y0+y1)/2;
    const options=landings.flatMap(q=>{
      const p:Vec2=[q[0]>cx?x1:x0,q[1]>cy?y1:y0];
      const dx=q[0]-p[0],dy=q[1]-p[1],length=dist(p,q);
      if(length<64 || length>plan.radius*0.77 || Math.min(Math.abs(dx),Math.abs(dy))<length*0.32) return [];
      return [{p,q,cost:Math.abs(length-plan.radius*0.52)+Math.abs(Math.abs(dx)-Math.abs(dy))*0.09}];
    }).sort((a,b)=>a.cost-b.cost);
    const used:Vec2[]=[];
    for (const {p,q} of options) {
      if (used.length>=2) break;
      if (used.some(v=>dist(v,p)<5) || wet.some(w=>polyCacheSegCloserThan(w,...p,...q,3.9))) continue;
      if (walls.some(w=>w.outerRing.slice(1).some((v,i)=>segCrossesSeg(...p,...q,...w.outerRing[i],...v)))) continue;
      if (plan.precincts.some(l=>l!==market && polyPolylineCloserThan(l.polygon,[p,q],6))) continue;
      if (connectors.some(([a,b])=>dist(b,q)<24 || segCrossesSeg(...p,...q,...a,...b))) continue;
      used.push(p);
      connectors.push([p,q]);
      streets.push({id:'st-court-esplanade-'+connectors.length,kind:'arterial',points:[p,q],width:8.5});
    }
  }
  // Keep an internal boulevard between neighbouring institutions where a dry line of sight exists.
  const centres=plan.precincts.filter(p=>!p.frontageLot && ['market','adventurer_guild','palace','guardhouse','academy','harbor'].includes(p.purpose));
  const lines=walls.flatMap(w=>w.segments??[w.outerRing]);
  for(let i=0;i<centres.length;i++) {
    const lot=centres[i];
    const edge=(p:Lots[number])=>p.polygon.slice(0,4).map(([x,y],i)=>roundPt([(x+p.polygon[i+1][0])/2,(y+p.polygon[i+1][1])/2]));
    const routes=edge(lot).flatMap(a=>centres.slice(i+1).flatMap(other=>
      edge(other).map(b=>({a,b,len:dist(a,b)})))).sort((a,b)=>a.len-b.len);
    for(const {a,b,len} of routes){
      if(len>220) break;
      if(wet.some(w=>polyCacheSegCloserThan(w,...a,...b,4)) || lines.some(l=>l.slice(1).some((p,k)=>segCrossesSeg(...a,...b,...p,...l[k])))) continue;
      if (plan.precincts.some(p=>{
        const [[x1,y1],,[x2,y2]]=p.polygon;
        for(let t=0.03;t<1;t+=0.06) {
          const x=a[0]+t*(b[0]-a[0]),y=a[1]+t*(b[1]-a[1]);
          if(x>x1 && x<x2 && y>y1 && y<y2) return true;
        }
        return false;
      })) continue;
      streets.push({id:'st-court-axis-'+lot.id,kind:'arterial',points:[a,b],width:5.2});
      break;
    }
  }
  for (const lot of plan.precincts) {
    const ceremonial=lot.purpose==='palace' || lot.purpose==='market';
    const approaches=lot.polygon.slice(0,4).map((v,i)=>roundPt([(v[0]+lot.polygon[i+1][0])/2,(v[1]+lot.polygon[i+1][1])/2]));
    const candidates=approaches.flatMap((p,i)=>access.flatMap(st=>{
      const n=nearest(p,st.points);
      return n ? [{p,q:n.p,cost:n.distance+(i===2?0:12),distance:n.distance,i}] : [];
    })).sort((a,b)=>a.cost-b.cost);
    for (const {p,q,distance} of candidates) {
      if (distance>220) break;
      if (wet.some(w=>polyCacheSegCloserThan(w,...p,...q,2))) continue;
      if (walls.some(w=>w.outerRing.slice(1).some((b,i)=>segCrossesSeg(...p,...q,...w.outerRing[i],...b)))) continue;
      if (plan.precincts.some(l=>l!==lot && polyPolylineCloserThan(l.polygon,[p,q],3))) continue;
      const mid:Vec2=[(p[0]+q[0])/2,(p[1]+q[1])/2];
      if (mid[0]>lot.polygon[0][0] && mid[0]<lot.polygon[2][0] && mid[1]>lot.polygon[0][1] && mid[1]<lot.polygon[2][1]) continue;
      lot.entrance=p;
      if (distance>1) streets.push({id:'st-court-link-'+lot.id,kind:ceremonial?'arterial':'street',points:[p,q],width:ceremonial?4.5:2.5});
      break;
    }
    if (lot.frontageLot) continue;
    // A perimeter road is a closed route whose start/end node is the entrance, not a blind corner.
    const face=approaches.findIndex(p => dist(p,lot.entrance)<0.1);
    const corners=lot.polygon.slice(0,4);
    const points=[lot.entrance,...corners.slice(face+1),...corners.slice(0,face+1),lot.entrance];
    streets.push({id:'st-court-'+lot.id,kind:'street',points,width:ceremonial?4:2.3});
  }
}

export function buildStationYards(streets:StreetSegment[], water:StreetWaterFeature[], walls:StreetWallRing[], lots:Lots,outerOnly=false,unit=1) {
  const yards:NonNullable<StreetLayoutScene['stationYards']>=[];
  const ring=walls[0] && buildPolyCache(walls[0].outerRing);
  for (const rail of streets.filter(s=>s.kind==='rail' && !s.through && s.railService!=='tram' && s.points.length>1)) {
    // Prefer the terminal end of the approach. Open cities draw from edge to centre.
    const path=rail.id.startsWith('st-art-open-') ? [...rail.points].reverse() : rail.points;
    const [x,y]=path[0];
    let chosen=false;
    let fallback:typeof yards[number]|undefined;
    for(const scale of [1,0.68,0.46].map(k=>k*unit)) for(let i=1;i<path.length && !chosen;i++) {
      const a=path[i-1], b=path[i], len=dist(a,b);
      if(len<42*scale+7*unit) continue;
      const dx=(b[0]-a[0])/len,dy=(b[1]-a[1])/len;
      for(let start=dist([x,y],a)<8*unit?10*unit:5*unit; start+27*scale+7*unit<=len && !chosen; start+=16*unit) for(const side of [-1,1]) {
        const at=(s:number,t:number):Vec2=>roundPt([a[0]+s*dx-side*t*dy*scale,a[1]+s*dy+side*t*dx*scale]);
        const box=(s:number,t:number,w:number,h:number)=>closeRing([at(s,t),at(s+w,t),at(s+w,t+h),at(s,t+h)]);
        const span=Math.min(72*scale,len-start-7*unit);
        const land=box(start,0,span,26);
        if (water.some(w=>polyPolyCloserThan(land,w.polygon,3*unit)) ||
          walls.some(w=>polyPolylineCloserThan(land,w.outerRing,4)) || lots.some(l=>polyPolyCloserThan(land,l.polygon,3*unit)) ||
          yards.some(y=>polyPolyCloserThan(land,y.site,3*unit)) ||
          streets.some(s=>s!==rail && polyPolylineCloserThan(land,s.points,s.width/2+unit))) continue;
        const tracks=[4,9].map(t=>[at(start+unit,t),at(start+span*0.62,t),at(start+span,0)]);
        const platforms=[1.6,6,11].map(t=>box(start,t,span*0.58,1.4));
        const hall=box(start,13,span*0.51,7),forecourt=box(start,20,span*0.54,6);
        const location=!ring || pointInPolyCache(...hall[0],ring) ? 'urban':'outer';
        if(outerOnly && ring && location!=='outer')continue;
        const entry=at(start+span*0.27,26);
        const choices=streets.flatMap(s=>{
          if(s.kind==='rail' || s.elevated) return [];
          const n=nearest(entry,s.points);
          return n ? [{...n,id:s.id}] : [];
        }).sort((a,b)=>a.distance-b.distance);
        let accessId:string|undefined;
        for(const {p,distance,id} of choices) {
          if(distance>245*unit) break;
          // Leave the forecourt outward or turn around the nearest end of the platforms.
          const outside=at(start+span*0.27,26+2.5*unit/scale);
          const bends=[outside,at(start-4*unit,26+2.5*unit/scale),at(start+span+4*unit,26+2.5*unit/scale)];
          const points=bends.map((bend,k)=>k?[entry,outside,bend,p]:[entry,outside,p]).find(line=>{
            if (polyPolylineCloserThan(land,line.slice(1),1.2*unit) ||
              water.some(w=>polyPolylineCloserThan(w.polygon,line,1.4*unit)) ||
              lots.some(l=>polyPolylineCloserThan(l.polygon,line,1.4*unit)) ||
              yards.some(y=>polyPolylineCloserThan(y.site,line,1.4*unit))) return false;
            return !walls.some(w=>w.outerRing.slice(1).some((v,k)=>line.slice(1).some((q,j)=>{
              // Rounding can move a gate a fraction inside the wall centreline.
              // Only the final metres at an actual entrance are passable.
              const prev=line[j];
              if(!segCrossesSeg(...prev,...q,...w.outerRing[k],...v)) return false;
              if(q!==p || !w.gates.some(g=>dist(p,g.position)<0.5)) return true;
              const t=Math.min(1,w.thickness/Math.max(0.01,dist(p,prev)));
              return segCrossesSeg(...prev,p[0]+(prev[0]-p[0])*t,p[1]+(prev[1]-p[1])*t,...w.outerRing[k],...v);
            })));
          });
          if(!points) continue;
          accessId='st-station-access-'+rail.id;
          streets.push({id:accessId,kind:'street',points,width:2.3*unit,connectsFrom:rail.id,connectsTo:id});
          break;
        }
        const yard={railId:rail.id,location,accessId,site:land,tracks,platforms,hall,forecourt} as const;
        if(!accessId) { fallback??=yard;continue; }
        yards.push(yard);
        chosen=true;
        break;
      }
    }
    if(!chosen && fallback) yards.push(fallback);
  }
  return yards;
}
