import type { CityBlueprintSpec, IslandBody, RenderedCityLandmark, StreetBlockZone, StreetLayoutScene, Vec2 } from '../../schema';
import { dist, pointInPolygon, pointToSegmentDistance, polygonArea, polygonCentroid } from '../../engine/geometry';
import type { Prng } from '../../engine/prng';
import { polyPolylineCloserThan, polyPolyCloserThan } from './geometry';
import { closeRing, roundPt } from './shared';

const middle=(a:Vec2,b:Vec2):Vec2=>[(a[0]+b[0])/2,(a[1]+b[1])/2];
function range(poly:Vec2[]){
  const xs=poly.map(p=>p[0]),ys=poly.map(p=>p[1]);
  return [Math.min(...xs),Math.min(...ys),Math.max(...xs),Math.max(...ys)];
}

/** Neighbourhoods meet at the perpendicular bisectors between growth centres.
 * Each side is a shared street, even when the two lots have different bearings. */
function cell(site:Vec2,others:Vec2[],boundary:Vec2[]){
  let poly=boundary;
  for(const other of others){
    if(other===site)continue;
    const m=middle(site,other),dx=other[0]-site[0],dy=other[1]-site[1];
    const side=(p:Vec2)=>(p[0]-m[0])*dx+(p[1]-m[1])*dy;
    if(poly.every(p=>side(p)<=0))continue;
    const clipped:Vec2[]=[];
    for(let i=0;i<poly.length;i++){
      const a=poly[i],b=poly[(i+1)%poly.length],u=side(a),v=side(b);
      if(u<=0)clipped.push(a);
      if((u<=0)!==(v<=0))clipped.push([a[0]+(b[0]-a[0])*u/(u-v),a[1]+(b[1]-a[1])*u/(u-v)]);
    }
    poly=clipped;
  }
  return poly.map(roundPt);
}

export function buildWards(l:StreetLayoutScene,part:IslandBody,k:number,rng:Prng){
  const poly=part.rim.slice(0,-1),area=Math.abs(polygonArea(poly)),mpu=l.metersPerUnit!;
  const [x,y,r,b]=range(poly),main=part.id==='base';
  const n=Math.max(main?9:2,Math.round(Math.min(main?166/(1+.38*k):7,Math.sqrt(area)*mpu/(main?180:420))));
  const spacing=Math.sqrt(area/n);
  const points:Vec2[]=[];
  // A reserved forum and its adjoining precincts precede suburban land grants.
  if(main&&n>=20){
    const c=l.coreCenter!,angle=rng.range(-.55,.55);
    points.push(c);
    for(let i=0;i<8;i++){
      const a=angle+Math.PI*i*.25,reach=spacing*rng.range(1.24,1.52);
      const p:Vec2=[c[0]+reach*Math.cos(a),c[1]+reach*Math.sin(a)];
      if(pointInPolygon(p,poly))points.push(p);
    }
  }
  // Sparse old precincts, dense tower wards and open civic compounds grow
  // independently. No affine transform is ever applied to a finished building.
  for(let i=0;i<n*28 && points.length<n;i++){
    const p:Vec2=[rng.range(x,r),rng.range(y,b)];
    if(main&&points.length>=9&&dist(p,l.coreCenter!)<spacing*1.56)continue;
    if(pointInPolygon(p,poly)&&points.every(q=>dist(p,q)>spacing*(i<n*6?.58:.27)))points.push(p);
  }
  const edges=new Set<string>();
  const prefix=l.tierMeta!.layerId+'-'+part.id+'-';
  for(const point of points){
    const outline=cell(point,points,poly);
    if(outline.length<3)continue;
    const block=closeRing(outline);
    const id=prefix+l.blocks.length;
    l.blocks.push({id,kind:'residential',partId:part.id,polygon:block,buildings:[],development:'historic'});
    for(let j=1;j<block.length;j++){
      const a=block[j-1],v=block[j];
      if(dist(a,v)<.001)continue;
      const key=[a.join(','),v.join(',')].sort().join('|');
      if(edges.has(key))continue;
      edges.add(key);
      const mid=middle(a,v);
      const coastal=poly.some((pt,i)=>pointToSegmentDistance(mid,pt,poly[(i+1)%poly.length])<.012);
      if(!coastal&&!pointInPolygon(mid,poly))continue;
      l.streets.push({id:prefix+'s'+edges.size,partId:part.id,points:[a,v],kind:'street',
        width:Math.min(spacing*.055,(coastal?10:19)/mpu)});
    }
  }
}

/** Return a rectangle in a rigid local orthonormal frame. Never map its
 * corners separately to the four sides of a parcel. */
export function footprint(p:Vec2,w:number,h:number,angle:number):Vec2[]{
  const a=Math.cos(angle)*w/2,b=Math.sin(angle)*w/2,c=-Math.sin(angle)*h/2,d=Math.cos(angle)*h/2;
  return closeRing([[p[0]-a-c,p[1]-b-d],[p[0]+a-c,p[1]+b-d],[p[0]+a+c,p[1]+b+d],[p[0]-a+c,p[1]-b+d]]);
}

function bearing(poly:Vec2[]){
  let n=0,angle=0;
  for(let i=1;i<poly.length;i++){
    const a=poly[i-1],b=poly[i],d=dist(a,b);
    if(d>n){n=d;angle=Math.atan2(b[1]-a[1],b[0]-a[0]);}
  }
  return angle;
}

function fits(poly:Vec2[],zone:StreetBlockZone,body:IslandBody,l:StreetLayoutScene,clearance:number){
  if(!poly.every(p=>pointInPolygon(p,zone.polygon)&&pointInPolygon(p,body.rim)))return false;
  if(polyPolylineCloserThan(poly,zone.polygon,clearance)||polyPolylineCloserThan(poly,body.rim,clearance))return false;
  if(l.structure!.supports.some(p=>pointInPolygon(p,poly)||poly.some((a,i)=>i&&pointToSegmentDistance(p,poly[i-1],a)<clearance)))return false;
  return !l.streets.some(s=>s.kind==='passage'&&(s.partId===body.id||s.elevated&&body.id==='base')&&
    (polyPolylineCloserThan(poly,s.points,s.width/2+clearance)||s.points.some(p=>pointInPolygon(p,poly))));
}

// Split a district along a real access street. Disconnected intervals on
// concave rims are never bridged by a shortcut through open air.
function divide(poly:Vec2[],angle:number,fraction:number){
  const c=Math.cos(angle),s=Math.sin(angle);
  const values=poly.map(([x,y])=>x*c+y*s),lo=Math.min(...values);
  const h=lo+(Math.max(...values)-lo)*fraction;
  const sides:[Vec2[],Vec2[]]=[[],[]],cuts:Vec2[]=[];
  for(let i=0;i<poly.length;i++){
    const j=(i+1)%poly.length;
    const a=poly[i],b=poly[j],u=values[i]-h,v=values[j]-h;
    sides[u<0?0:1].push(a);
    if((u<0)===(v<0))continue;
    const p:Vec2=[a[0]+(b[0]-a[0])*u/(u-v),a[1]+(b[1]-a[1])*u/(u-v)];
    cuts.push(p);
    sides[0].push(p);sides[1].push(p);
  }
  if(cuts.length===2&&sides.every(t=>t.length>=3))return {sides,cuts};
}

/** Set out the frontage on a surveyed street, then measure usable depth
 * at both ends. Varying the setback never changes a building's angles. */
function facingLot(parcel:Vec2[],mu:number,rng:Prng,industrial:boolean){
  const center=polygonCentroid(parcel);
  const sides=parcel.map((a,i)=>({a,b:parcel[(i+1)%parcel.length]}))
    .sort((u,v)=>dist(v.a,v.b)-dist(u.a,u.b));
  const inset= Math.min(10/mu,dist(sides[0].a,sides[0].b)*.06);
  for(const {a,b} of sides.slice(0,3)){
    const edge=dist(a,b);
    if(edge<7/mu)continue;
    const u=(b[0]-a[0])/edge,v=(b[1]-a[1])/edge;
    const sign=(center[1]-a[1])*u-(center[0]-a[0])*v>0?1:-1;
    const project=(x:number,y:number):Vec2=>[a[0]+u*x-v*y*sign,a[1]+v*x+u*y*sign];
    const depth=Math.max(...parcel.map(p=>sign*((p[1]-a[1])*u-(p[0]-a[0])*v)));
    const setback=Math.min(inset*1.6,depth*.12);
    const x=edge*rng.range(.44,.56);
    for(let f=.98;f>=.35;f-=.12){
      const w=Math.min(edge*f,2*Math.min(edge-x,x)-inset,760/mu);
      const h=Math.min((depth-2*setback)*Math.min(f,industrial?.76:.92),w*1.66,640/mu);
      if(Math.min(w,h)<6/mu)break;
      const p=project(x,setback+h/2);
      const poly=footprint(p,w,h,Math.atan2(v,u)+(sign===1?0:Math.PI));
      if(!poly.every(t=>pointInPolygon(t,parcel)))continue;
      if(polyPolylineCloserThan(poly,closeRing(parcel),inset*.18))continue;
      return {poly,gate:project(x,0),w};
    }
  }
}

export function fillWards(l:StreetLayoutScene,rng:Prng,level:number,count:number){
  const mpu=l.metersPerUnit!,main=l.structure!.bodies[0];
  const area=Math.abs(polygonArea(main.rim));
  const quota=Math.min(6370,22900/(count+1))/(1+.72*level);
  const pitch=Math.max(22/mpu,Math.sqrt(area/quota));
  const clearance=Math.min(12/mpu,pitch*.06);
  const bodies=new Map(l.structure!.bodies.map(p=>[p.id,p]));
  const access:StreetLayoutScene['streets']=[];
  for(const zone of l.blocks){
    const body=bodies.get(zone.partId!)!;
    if(zone.kind==='plaza'||zone.kind==='park'||zone.kind==='farm')continue;
    const industrial=zone.kind==='workshop'||zone.kind==='dock';
    const inner=zone.development==='historic';
    const size=pitch*(industrial?1.35:inner?.79:zone.kind==='commercial'?.91:1.04)*rng.range(.86,1.19);
    const lane=(a:Vec2,b:Vec2,width:number)=>{
      if(dist(a,b)>.016)access.push({id:'lane-'+access.length,kind:'alley',partId:body.id,width,points:[roundPt(a),roundPt(b)]});
    };
    const frontages=l.streets.filter(s=>s.kind==='arterial'&&s.partId===zone.partId&&
      s.points.some(p=>zone.polygon.some(q=>dist(p,q)<.02)));
    function develop(parcel:Vec2[],depth:number){
      if(depth<11&&Math.abs(polygonArea(parcel))>size*size*rng.range(1.04,1.83)){
        const theta=bearing(closeRing(parcel)),skew=industrial?.035:inner?.24:.13;
        const split=divide(parcel,theta+rng.range(-skew,skew),rng.range(.36,.64))??
          divide(parcel,theta+Math.PI/2,.49);
        if(split){
          lane(split.cuts[0],split.cuts[1],Math.min((depth<3?16:7)/mpu,size*.12));
          for(const side of split.sides)develop(side,depth+1);
          return;
        }
      }
      const lot=facingLot(parcel,mpu,rng,industrial);
      if(!lot)return;
      const {poly:polygon,w,gate}=lot;
      if(!fits(polygon,zone,body,l,clearance))return;
      if(frontages.some(s=>polyPolylineCloserThan(polygon,s.points,s.width/2)))return;
      if(l.landmarks?.some(m=>polyPolyCloserThan(polygon,m.footprint,clearance)))return;
      const floors=rng.nextInt(1,zone.kind==='core'?10:industrial?3:inner?6:4);
      const entrance=middle(polygon[0],polygon[1]);
      lane(entrance,gate,Math.min(5/mpu,size*.05));
      zone.buildings.push({id:zone.id+'-b'+zone.buildings.length,polygon,kind:zone.kind,
        heightTier:floors>5?3:floors>2?2:1,roofForm:industrial?'shed':zone.kind==='core'?rng.fork(zone.id+':roof:'+zone.buildings.length).pick(['terrace','terrace','hip','pavilion'] as const):
          body.precinct==='garden'?'pavilion':rng.pick(['terrace','hip','gable','pavilion'] as const),
        plot:{blockId:zone.id,development:zone.development!,floors,entrance,
          frontageMeters:w*mpu,use:zone.kind==='dock'?'warehouse':industrial?'workshop':zone.kind==='commercial'?'shop_house':
            zone.development==='garden'?'villa':zone.kind==='residential'?'dwelling':'civic'}});
    }
    develop(zone.polygon.slice(0,-1),0);
  }
  l.streets.push(...access);
}

type Form=NonNullable<RenderedCityLandmark['form']>;
/** Features are structures, not tier names. Declared tier assignments win. */
export function buildSkyLandmarks(layouts:StreetLayoutScene[],bp:CityBlueprintSpec){
  const requests: {name:string;form:Form;tier:number;id?:string;size?:Vec2}[]=[];
  const last=layouts.length-1;
  function classify(name:string):Form{
    if(/塔|灯台|tower|spire/i.test(name))return 'tower';
    if(/殿|寺|神庙|教堂|temple|cathedral/i.test(name))return 'sanctuary';
    if(/封印|封锁|seal/i.test(name))return 'seal';
    return /堡|城|要塞|citadel|fort/i.test(name)?'citadel':'hall';
  }
  for(const lm of bp.landmarks){
    const tier=Math.max(0,bp.tiers.findIndex(t=>t.id===lm.tierId));
    requests.push({name:lm.name,form:classify(lm.name),tier,id:lm.id,size:lm.dimensionsMeters});
  }
  for(const name of bp.sky?.features??[]){
    if(requests.some(r=>r.name===name))continue;
    const form=classify(name);
    requests.push({name,form,tier:form==='sanctuary'?last:form==='tower'?Math.floor(last/2):0});
  }
  if(bp.sky?.seal&&!requests.some(r=>r.form==='seal'))requests.push({name:'封印核心',form:'seal',tier:last});
  for(let tier=0;tier<=last;tier++){
    if(!requests.some(r=>r.tier===tier))requests.push({name:tier===last?'中枢殿':tier?'瞭望塔':'空港',form:tier===last?'hall':tier?'tower':'citadel',tier});
  }
  for(const [i,req] of requests.entries()){
    const l=layouts[req.tier],body=l.structure!.bodies[0];
    const ranked=l.blocks.filter(b=>b.partId==='base'&&b.kind!=='plaza').map(block=>{
      const p=polygonCentroid(block.polygon);
      return {p,block,score:(block.name==='中枢'?1e4:0)+Math.sqrt(Math.abs(polygonArea(block.polygon)))-dist(p,l.coreCenter!)*.14};
    }).sort((a,b)=>b.score-a.score);
    let found=false;
    for(const {p,block} of ranked){
      const radius=Math.min(...block.polygon.slice(1).map((t,n)=>pointToSegmentDistance(p,block.polygon[n],t)));
      const mpu=l.metersPerUnit!;
      const width=req.size?req.size[0]/mpu:radius*1.07,depth=req.size?req.size[1]/mpu:radius*.91;
      const outline=footprint(p,width,depth,bearing(block.polygon));
      if(!fits(outline,block,body,l,Math.min(19/mpu,radius*.1)))continue;
      block.kind='plaza';
      const id=req.id||l.tierMeta!.layerId+'-monument-'+i;
      (l.landmarks??=[]).push({id,entityId:id,name:req.name,partId:body.id,form:req.form,
        category:bp.landmarks.find(m=>m.id===req.id)?.category??(req.form==='sanctuary'?'cathedral':req.form==='tower'?'academy':'custom'),
        position:p,footprint:outline,size:'monumental',heightM:Math.min(730,width*mpu*(req.form==='tower'?2.4:.51)),
        accentColor:'#46716b',roofColor:'#ab7c45'});
      found=true;
      break;
    }
    if(!found)(l.planningWarnings??=[]).push(req.name+' 没有足够的安全用地');
  }
}
