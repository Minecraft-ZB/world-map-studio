import type { CityAirport, PlanPoint, ReliefGrid, StreetLayoutScene, Vec2 } from '../../schema';
import { dist, polygonArea } from '../../engine/geometry';
import { centre } from './planGeometry';
import { reliefAt } from '../../engine/atlas/relief';
import type { Site } from './planSites';
import { stripCentres } from '../../schema/airfield';

/** Estimate redevelopment pressure from actual parcels, including the two
 * extensions beyond the runway ends. Smooth neighbouring cells so crossing
 * a bucket edge cannot turn a built-up neighbourhood into an empty site. */
function urbanPressure(layout:StreetLayoutScene, m:number) {
  const cell=950/m, weights=new Map<string,number>();
  for(const block of layout.blocks){
    if(block.polygon.length<3)continue;
    const [x,y]=centre(block.polygon);
    const k=Math.floor(x/cell)+','+Math.floor(y/cell);
    const weight=block.kind==='park'?1.25:1;
    weights.set(k,(weights.get(k)??0)+weight*Math.abs(polygonArea(block.polygon))/(cell*cell));
  }
  const sample=(x:number,y:number)=>Math.min(1,weights.get(x+','+y)??0);
  return (x:number,y:number)=>{
    const u=x/cell-.5,v=y/cell-.5,i=Math.floor(u),j=Math.floor(v);
    return (1-v+j)*((1-u+i)*sample(i,j)+(u-i)*sample(i+1,j))+
      (v-j)*((1-u+i)*sample(i,j+1)+(u-i)*sample(i+1,j+1));
  };
}

/** Keep the entrance facing a road. Unlike a spiral around downtown this
 * can align the runway with a long straight stretch on the outskirts. */
export function airportOptions(layout:StreetLayoutScene, point:PlanPoint, m:number) {
  const [length,width]=point.sizeMeters;
  const hubs=layout.metropolis?.hubs??[];
  const pressure=urbanPressure(layout,m);
  const result:{position:Vec2; bearing:number; score:number}[]=[];
  for(const road of layout.streets){
    if(road.kind!=='arterial'&&!road.corridor)continue;
    for(let i=1;i<road.points.length;i++){
      const [x,y]=road.points[i-1],dx=road.points[i][0]-x,dy=road.points[i][1]-y;
      const slots=Math.min(32,Math.ceil(Math.hypot(dx,dy)*m/850));
      const angle=Math.atan2(dy,dx);
      for(let j=0;j<slots;j++)for(const side of [0,1]){
        if(point.bearing!==undefined&&side)continue;
        const bearing=point.bearing??angle*180/Math.PI+side*180;
        const a=bearing*Math.PI/180+(point.entrance==='back'?Math.PI:0);
        const t=(j+.5)/slots,d=(width/2+235)/m+road.width/2;
        const position:Vec2=[x+dx*t+Math.sin(a)*d,y+dy*t-Math.cos(a)*d];
        const nearest=hubs.reduce((v,h)=>Math.min(v,dist(h,position)*m),Infinity);
        if(nearest<length*.93)continue;
        let fabric=0;
        const cos=Math.cos(a),sin=Math.sin(a);
        for(const u of [-.71,-.37,0,.37,.71])for(const v of [-.32,.32]){
          fabric+=pressure(position[0]+(cos*length*u-sin*width*v)/m,
            position[1]+(sin*length*u+cos*width*v)/m);
        }
        const score=dist(point.position,position)*m+Math.max(0,2.6*length-nearest)*2+fabric*length*1.25;
        result.push({position,bearing,score});
      }
    }
  }
  // A delta may have hundreds of otherwise suitable road segments in the
  // floodplain. Retain candidates from further out, too.
  return result.sort((a,b)=>a.score-b.score).slice(0,1536);
}

export function levelRunway(site:Site, ground?:ReliefGrid) {
  if(!ground)return true;
  const heights=stripCentres(site.point.runways??1).flatMap(y=>
    [-.45,-.34,-.22,-.11,0,.11,.22,.34,.45].map(x=>reliefAt(ground,...site.xy(x,y))));
  return Math.max(...heights)-Math.min(...heights)<site.point.sizeMeters[0]*.018;
}

/** Midfield concourse. Each runway feeds its own parallel taxiway. The two
 * outer taxiways go around the thresholds so they never cross an active strip. */
function midfield(s:Site,planId:string,m:number,n:number):CityAirport {
  const {xy,box,position,point,footprint}=s;
  const W=s.w*m,H=s.h*m,half=22.5/H,offset=Math.min(.101,148/H);
  const runways:Vec2[][]=[],taxiways:Vec2[][]=[];
  const lanes=stripCentres(n).map(y=>y-Math.sign(y)*offset);
  const north=Math.max(...lanes.filter(y=>y<0)),south=Math.min(...lanes.filter(y=>y>0));
  for(const [i,y] of stripCentres(n).entries()){
    const t=lanes[i];
    runways.push(box(-.45,y-half,.45,y+half));
    taxiways.push([xy(-.436,t),xy(.436,t)]);
    for(const side of [-1,1]){
      for(const u of [.436,.255,.125])taxiways.push([xy(side*u,y),xy(side*(u===.436?u:u+.05),t)]);
      const end=t<0?north:south;
      if(t===end){
        for(const u of [.31,.16])taxiways.push([xy(side*u,t),xy(side*u,Math.sign(t)*.081)]);
      }else{
        taxiways.push([xy(side*.436,t),xy(side*.472,t),xy(side*.48,t-Math.sign(t)*.018),
          xy(side*.48,end+Math.sign(t)*.018),xy(side*.472,end),xy(side*.436,end)]);
      }
    }
  }
  const stands:Vec2[]=[];
  const gates=Math.floor(.58*W/68);
  for(let i=0;i<gates;i++){
    const x=.58*((i+.5)/gates-.5);
    stands.push(xy(x,-.04));
    if(Math.abs(x)>.102)stands.push(xy(x,.04));
  }
  return {name:point.name,planId,position,site:footprint,runway:runways[0],runways,taxiways,
    stands,apron:box(-.42,-.094,.42,.094),
    terminal:[[-.302,-.016],[.302,-.016],[.302,.016],[.079,.016],[.065,.047],
      [-.065,.047],[-.079,.016],[-.302,.016]].map(([x,y])=>xy(x,y)),
    hangars:[-.414,-.363,.319,.37].flatMap(x=>[box(x,-.065,x+.044,-.012),box(x,.012,x+.044,.065)]),
    loop:[[0,.128],[0,.093],[-.061,.093],[-.074,.08],[-.074,.067],[-.059,.055],
      [.059,.055],[.074,.067],[.074,.08],[.061,.093],[0,.093]].map(([x,y])=>xy(x,y)),
    accessTunnel:[xy(0,.5),xy(0,.128)]};
}

export function buildAirport(s:Site,planId:string,m:number):CityAirport {
  const n=s.point.runways??1;
  if(n>1)return midfield(s,planId,m,n);
  const {xy,box,position,point,footprint}=s;
  const count=Math.min(22,Math.floor(s.w*m*.39/72));
  const half=22.5/(m*s.h);
  const taxiways=[[xy(-.44,-.115),xy(.44,-.115)]];
  for(const sign of [-1,1]){
    for(const t of [.44,.23,.125]){
      taxiways.push([xy(sign*t,-.29),xy(sign*(t===.44?t:t+.048),-.115)]);
    }
    for(const t of [.34,.158])taxiways.push([xy(sign*t,-.115),xy(sign*t,.085)]);
  }
  const runway=box(-.45,-.29-half,.45,-.29+half);
  return {planId,name:point.name,position,site:footprint,taxiways,
    runway,runways:[runway],apron:box(-.405,.006,.405,.227),
    stands:Array.from({length:count},(_,i)=>xy(.39*((i+.5)/count-.5),.15)),
    terminal:[xy(-.21,.214),xy(.21,.214),xy(.21,.265),xy(.085,.265),xy(.068,.34),
      xy(-.068,.34),xy(-.085,.265),xy(-.21,.265)],
    hangars:[-.395,-.339,-.283,.233,.289,.345].map(u=>box(u,.166,u+.05,.273)),
    loop:[[0,.5],[0,.439],[-.082,.439],[-.096,.416],[-.096,.379],[-.082,.357],
      [.082,.357],[.096,.379],[.096,.416],[.082,.439],[0,.439]].map(([u,v])=>xy(u,v)),
  };
}
