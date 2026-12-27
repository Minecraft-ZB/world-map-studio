import type { StreetLayoutScene, StreetSegment, Vec2 } from '../../schema';
import { dist, pointInPolygon, pointToSegmentDistance, polygonCentroid } from '../../engine/geometry';
import type { Prng } from '../../engine/prng';
import { closeRing } from './shared';
import { polyPolyCloserThan,polyPolylineCloserThan } from './geometry';

const mix=(p:Vec2,q:Vec2,f:number):Vec2=>[p[0]+f*(q[0]-p[0]),p[1]+f*(q[1]-p[1])];

function spanEnds(road:StreetSegment){
  const [a,seam,b]=road.points;
  return [a,b].flatMap((p,k)=>dist(p,seam)<.01?[]:[
    {...road,id:road.id+'-'+k+'-stub',partId:k?road.partId:'base',points:[p,mix(p,seam,.77)]},
  ]);
}

// Split the original centreline at every intersection. A long road may
// survive both sides of several cracks, including overlapping fissures.
function cut(road:StreetSegment,breaches:Vec2[][]):StreetSegment[]{
  const [a,b]=road.points,dx=b[0]-a[0],dy=b[1]-a[1];
  const ts=[0,1];
  for(const poly of breaches)for(let i=1;i<poly.length;i++){
    const p=poly[i-1],q=poly[i],u=q[0]-p[0],v=q[1]-p[1];
    const det=dx*v-dy*u;
    if(Math.abs(det)<1e-10)continue;
    const x=p[0]-a[0],y=p[1]-a[1];
    const t=(x*v-y*u)/det,s=(x*dy-y*dx)/det;
    if(t>0&&t<1&&s>=0&&s<=1)ts.push(t);
  }
  ts.sort((x,y)=>x-y);
  const result:StreetSegment[]=[];
  for(let i=1;i<ts.length;i++){
    const lo=ts[i-1],hi=ts[i];
    if(hi-lo<1e-8||breaches.some(breach=>pointInPolygon(mix(a,b,(lo+hi)/2),breach)))continue;
    if(lo===0&&hi===1)return [road];
    result.push({...road,id:road.id+'-'+i+'-stub',points:[mix(a,b,lo),mix(a,b,hi)]});
  }
  return result;
}

/** The trigger lies beside the central works, rather than at the geometric
 * centre of every floor. All storeys refer to that one horizontal position. */
function breakPlate(l:StreetLayoutScene,origin:Vec2,r:number,rng:Prng){
  const model=l.structure!,rim=l.island!.rim;
  const paths:Vec2[][]=[];
  // Keep the recorded bridge seats on solid ground. A secondary spall may
  // sever the approach road, but must not leave a marker over empty air.
  const seats=l.streets.filter(s=>s.elevated).map(({points:[a,q]})=>[a,mix(a,q,.77)]);
  const seals=l.landmarks?.filter(m=>m.form==='seal');
  const add=(ring:Vec2[])=>{
    const poly=closeRing(ring);
    if(model.supports.some(p=>pointInPolygon(p,poly)||
      poly.slice(1).some((q,i)=>pointToSegmentDistance(p,q,poly[i])<r*.018)))return false;
    if(seats.some(line=>pointInPolygon(line[0],poly)||polyPolylineCloserThan(poly,line,r*.001))||
      seals?.some(m=>pointInPolygon(m.position,poly)||polyPolyCloserThan(poly,m.footprint,r*.001)))return false;
    model.breaches.push(poly);
    return true;
  };
  const yaw=rng.range(-Math.PI,Math.PI);
  const cavity:Vec2[]=Array.from({length:27},(_,i)=>{
    const t=i*Math.PI*2/27,f=r*rng.range(.068,.128)*(1+.19*Math.sin(3*t));
    const x=1.36*Math.cos(t)*f,y=Math.sin(t)*f;
    return [origin[0]+x*Math.cos(yaw)-y*Math.sin(yaw),origin[1]+y*Math.cos(yaw)+x*Math.sin(yaw)];
  });
  add(cavity);
  const fracture=(src:Vec2,end:Vec2,gauge:number,seed:Prng)=>{
    const length=dist(src,end);
    if(length<r*.07)return;
    const ux=(end[1]-src[1])/length,uy=(src[0]-end[0])/length;
    const phase=seed.range(-3,3),freq=seed.range(4,9);
    const n=Math.max(6,Math.ceil(length/(r*.048)));
    const path:Vec2[]=[],left:Vec2[]=[],right:Vec2[]=[];
    for(let i=0;i<=n;i++){
      const t=i/n;
      const [x,y]=mix(src,end,t);
      const deviation=Math.sin(Math.PI*t)*(.089*Math.cos(t*freq+phase)+.028*Math.sin(17*t)+seed.range(-.03,.03));
      const offset=deviation*Math.min(length,r);
      const w=gauge*seed.range(.46,1.38)*(1-.82*t);
      path.push([x+ux*offset,y+uy*offset]);
      left.push([x+ux*(offset+w),y+uy*(offset+w)]);
      right.push([x+ux*(offset-w),y+uy*(offset-w)]);
    }
    if(!add([...left,...right.reverse()]))return;
    paths.push(path);
    return path;
  };
  // A major failure escapes to a weak edge. Secondary cracks start at
  // different positions along it and dissipate inside the surrounding mass.
  const tips=rng.shuffle(rim.slice(0,-1));
  const branches=rng.nextInt(2,4);
  let main:Vec2[]|undefined;
  for(const tip of tips.slice(0,8)){
    main=fracture(origin,tip,r*.022,rng.fork('main'));
    if(main)break;
  }
  if(main){
    for(let i=1;i<=branches;i++){
      const p=main[Math.floor(main.length*rng.range(.18,.83))];
      const end=mix(p,tips[i],rng.range(.14,.47));
      if(pointInPolygon(end,rim))fracture(p,end,r*.009,rng.fork('branch'+i));
    }
  }
  const far=tips.find(q=>dist(q,main?.at(-1)??tips[0])>1.48*r);
  if(far)fracture(origin,mix(origin,far,rng.range(.52,.92)),r*.017,rng.fork('secondary'));
  // A sheared landing has a local spall line on the mainland side. Some
  // remain intact up to the brink even though the span itself is lost.
  for(const s of l.streets.filter(s=>s.elevated)){
    const [a,seam]=s.points;
    if(!rng.chance(.48))continue;
    const b=mix(seam,origin,rng.range(.07,.23));
    const near=mix(seam,a,.32);
    const end:Vec2=[b[0]+(seam[1]-near[1]),b[1]-(seam[0]-near[0])];
    const adjacent=rim.filter(v=>dist(v,seam)>.001).sort((x,y)=>dist(x,seam)-dist(y,seam));
    if(pointInPolygon(end,rim)&&adjacent.length)fracture(mix(seam,adjacent[0],.62),end,r*.012,rng.fork(s.id));
  }
  return paths;
}

/** Sample damage in the intact city's frame. Neighbours share debris fields,
 * but construction type, distance from a breach and floor also matter. */
export function collapseDeck(l:StreetLayoutScene,rng:Prng,source?:Vec2){
  const model=l.structure!,sky=l.island!;
  const buildings=l.blocks.flatMap(b=>b.buildings);
  model.initialBuildings=buildings.length;
  if(!sky.ruined)return;
  const rim=sky.rim,c=l.coreCenter!;
  const r=Math.min(...rim.map(p=>dist(p,c)));
  const rupture=sky.disaster==='rupture';
  const origin=source??mix(c,rim[rng.nextInt(0,rim.length-2)],.183);
  const faults=rupture?breakPlate(l,origin,r,rng.fork('plates')):[];
  if(rupture)model.epicentre=origin;
  const distance=(p:Vec2)=>{
    let d=Infinity;
    for(const path of faults)for(let i=1;i<path.length;i++)d=Math.min(d,pointToSegmentDistance(p,path[i-1],path[i]));
    return d;
  };
  const noise=rng.fork(l.tierMeta!.layerId);
  const shear=l.streets.filter(s=>s.elevated).map(s=>s.points[1]);
  const phase=noise.range(0,6.28);
  const damage=(p:Vec2,strong=false)=>{
    const x=(p[0]-origin[0])/r,y=(p[1]-origin[1])/r;
    const weather=.14*Math.sin(15*x+phase+Math.sin(8*y))+.15*Math.cos(13*y-6*x)+.12*Math.sin(34*x+21*y);
    const toEdge=hingeDistance(p,shear);
    const impact=rupture?Math.max(0,1-dist(p,origin)/(.69*r))**2*1.04+
      Math.max(0,1-distance(p)/(.168*r))*.72+Math.max(0,1-toEdge/(.2*r))*.78:0;
    const intact=(strong?.82:.66)+weather+noise.range(-.21,.19)-impact;
    return Math.max(0,Math.min(1,Math.round(intact*100)/100));
  };
  for(const b of buildings){
    const p=polygonCentroid(b.polygon);
    b.integrity=damage(p,b.kind==='core');
    if(b.integrity>.2&&model.breaches.some(crack=>pointInPolygon(p,crack)||polyPolyCloserThan(b.polygon,crack,.001)))b.integrity=.1;
    if(b.integrity<=.2)model.destroyed++;
  }
  for(const m of l.landmarks??[])m.integrity=m.form==='seal'?.94:Math.max(.12,damage(m.position,true));
  if(!rupture)return;
  model.abutments=[];
  l.streets=l.streets.flatMap(s=>{
    if(s.elevated){
      model.lost.push(s);
      const [a,q,b]=s.points;
      model.abutments!.push({partId:s.partId!,inner:mix(a,q,.77),outer:mix(b,q,.77)});
      return spanEnds(s).flatMap(stub=>stub.partId==='base'?cut(stub,model.breaches):[stub]);
    }
    if(s.partId!=='base')return [s];
    const pieces=cut(s,model.breaches);
    if(pieces[0]!==s)model.lost.push(s);
    return pieces;
  });
}

function hingeDistance(p:Vec2,seams:Vec2[]){
  let result=Infinity;
  for(const q of seams)result=Math.min(result,dist(p,q));
  return result;
}
