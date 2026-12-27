import type { StreetLayoutScene, StreetSegment, StreetWallRing, StreetWaterFeature, Vec2 } from '../../schema';
import { dist } from '../../engine/geometry';
import { createPrng } from '../../engine/prng';
import { buildPolyCache, pointInPolyCache, polyCacheSegCloserThan, segSegDistSqXY } from './geometry';
import { segIntersectParams } from './polylineOps';
import { roundPt } from './shared';

type Courts = NonNullable<StreetLayoutScene['precincts']>;
type Pole = { p:Vec2; radius:number };
export interface GrowthField {
  poles: Pole[];
  phase:number;
}

/** Independent settlements at crossings and gates become part of the later town. */
export function buildGrowthField(core:Vec2, radius:number, walls:readonly StreetWallRing[], streets:readonly StreetSegment[]):GrowthField {
  const poles:Pole[]=[{p:core,radius:radius*0.43}];
  const add=(p:Vec2,r:number)=>{
    if (!poles.some(c=>dist(c.p,p)<c.radius*0.58)) poles.push({p,radius:radius*r});
  };
  for (const w of walls) for (const gate of w.gates) add(gate.position,0.22);
  for (const s of streets) {
    if (s.id.startsWith('st-bridge-')) {
      add(s.points[0],0.26);
      add(s.points[s.points.length-1],0.2);
    } else if (s.id.startsWith('st-court-link-')) add(s.points[0],0.28);
    else if (s.id.startsWith('st-growth-lane-')) add(s.points[0],0.23);
  }
  return {poles,phase:core[0]*0.17+core[1]*0.29};
}

export function growthAt(field:GrowthField,x:number,y:number) {
  let best=Infinity, origin=field.poles[0].p;
  for (const {p,radius} of field.poles) {
    const dx=x-p[0],dy=y-p[1];
    const d=(dx*dx+dy*dy)/(radius*radius);
    if (d<best) { best=d; origin=p; }
  }
  // Older patches overlap, leaving strips of later infill between them.
  const wave=Math.sin(x*0.033+y*0.014+field.phase)*Math.cos(y*0.042-x*0.01);
  return {origin,old:best<1+0.36*wave,wave};
}

/** A settlement can spread beyond its ramparts only where the plan allows it.
 * Keep a single star-shaped ring so the field boundaries still fit the last houses. */
export function expandFringe(ring:Vec2[],core:Vec2,width:number,height:number,roads:StreetSegment[],scale:number) {
  const axes=roads.filter(s=>s.id.startsWith('st-ext-') || s.kind==='rail').map(s=>{
    const [x,y]=s.points[s.points.length-1];
    return Math.atan2(y-core[1],x-core[0]);
  });
  return ring.map(([x,y])=>{
    const ax=x-core[0],ay=y-core[1],a=Math.atan2(ay,ax);
    let pull=0;
    for (const t of axes) pull=Math.max(pull,Math.pow(Math.max(0,Math.cos(a-t)),34));
    const folds=Math.sin(5*a+core[1])*0.054+Math.cos(9*a-core[0])*0.043;
    const growth=0.96+scale*(folds+pull*0.128);
    const dx=ax*(1+scale*0.49),dy=ay*(1+scale*0.205);
    const border=Math.min((dx>0?width-core[0]-32:core[0]-32)/Math.max(1,Math.abs(dx)),
      (dy>0?height-core[1]-32:core[1]-32)/Math.max(1,Math.abs(dy)));
    const k=Math.min(growth,border*(0.966+0.029*Math.sin(8*a+core[0])));
    return roundPt([core[0]+dx*k,core[1]+dy*k]);
  });
}

type Edge={a:Vec2;b:Vec2};

/** Connect the old landing places first, then cut broad sight lines across the
 * annexes. Each junction needs independent paths back onto the existing network.
 * Reserve those paths before subdivision so buildings actually face the curves. */
export function growStreetNetwork(seed:string,ring:Vec2[],walls:StreetWallRing[],water:StreetWaterFeature[],
  courts:Courts,stationSites:Vec2[][],streets:StreetSegment[]) {
  const rng=createPrng(seed+'::street-growth');
  const bounds=buildPolyCache(ring);
  const barriers:Edge[]=[],network:Edge[]=[];
  const append=(line:Vec2[],out:Edge[])=>{
    for(let i=1;i<line.length;i++) if(dist(line[i-1],line[i])>0.1) out.push({a:line[i-1],b:line[i]});
  };
  for(const wall of walls) append(wall.outerRing,barriers);
  for(const st of streets) {
    if (!st.elevated) append(st.points,st.kind==='rail'?barriers:network);
  }
  const reserved=[...water.map(f=>f.polygon),...stationSites,...courts.map(c=>c.polygon)].map(p=>buildPolyCache(p));
  const clear=(a:Vec2,b:Vec2,r:number)=>pointInPolyCache(...b,bounds) &&
    !reserved.some(poly=>polyCacheSegCloserThan(poly,...a,...b,r)) &&
    !barriers.some(e=>segSegDistSqXY(...a,...b,...e.a,...e.b)<(r+3)**2);
  const hubs:Vec2[]=[];
  const phase=rng.range(0,Math.PI*2);
  const width=bounds.maxX-bounds.minX,height=bounds.maxY-bounds.minY;
  const quota=Math.min(27,Math.ceil(width*height/43900));
  for(let i=0;i<quota*18 && hubs.length<quota;i++) {
    const p=roundPt([bounds.minX+rng.next()*width,bounds.minY+rng.next()*height]);
    if (!clear(p,p,16) || hubs.some(q=>dist(q,p)<115) ||
        network.some(e=>segSegDistSqXY(...p,...p,...e.a,...e.b)<38**2)) continue;
    const later=i>quota*5;
    const arms:Vec2[][]=[];
    const start=phase+i*2.4;
    for(let j=0;j<17 && arms.length<(later?5:4);j++){
      const a=start+j*2.4;
      const ux=Math.cos(a),uy=Math.sin(a);
      if (arms.some(line=>{
        const q=line[1];
        return ((q[0]-p[0])*ux+(q[1]-p[1])*uy)>dist(p,q)*0.72;
      })) continue;
      const run:Vec2[]=[p];
      const bend=later?0:rng.range(-0.192,0.192);
      const reach=later?259:194;
      for(let s=1;s<=5;s++){
        const t=reach*s/5,wobble=t*bend*(s-1)/4;
        const q=roundPt([p[0]+ux*t-uy*wobble,p[1]+uy*t+ux*wobble]);
        const last=run[run.length-1];
        let hit=Infinity, transverse=false;
        for(const edge of network) {
          const {a,b}=edge;
          const param=segIntersectParams(...last,...q,...a,...b);
          if (!param || param[0]>=hit) continue;
          hit=param[0];
          transverse=Math.abs((b[0]-a[0])*uy-(b[1]-a[1])*ux)>dist(a,b)*0.56;
        }
        if (hit!==Infinity) {
          const target=roundPt([last[0]+(q[0]-last[0])*hit,last[1]+(q[1]-last[1])*hit]);
          if (!transverse || dist(target,p)<37 || !clear(last,target,later?3.3:2.1)) break;
          if (run.length>1 && dist(last,target)<12) run.pop();
          if (!clear(run[run.length-1],target,later?3.3:2.1)) break;
          run.push(target);
          arms.push(later?[p,target]:run);
          break;
        }
        if (!clear(last,q,later?3.3:2.1)) break;
        run.push(q);
      }
    }
    if (arms.length<2) continue;
    hubs.push(p);
    arms.forEach((points,n)=>{
      const wide=later && arms.length>=3;
      streets.push({id:'st-growth-'+(later?'avenue-':'lane-')+hubs.length+'-'+n,
        kind:wide?'arterial':'street', width:wide?4.7:later?2.8:2.45,points});
      append(points,network);
    });
  }
}
