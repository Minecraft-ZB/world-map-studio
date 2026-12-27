import { estateRoofs } from './metroParcels';
import { createPrng } from '../../engine/prng';
import { buildPolyCache, pointInPolyCache, polyCacheWithinDist } from './geometry';
import type { StreetBlockZone, Vec2 } from '../../schema';

/** Scan a convex block parallel to its local street frontage. The exclusions
 * are the projected extents of surveyed buildings. All scales use the same
 * aisles and gaps, only the aggregation of roofs changes. */
export function infillRows(block:StreetBlockZone,meters:number,detail:boolean,unit=1){
  const f=block.fabric,poly=block.polygon;
  if(!f||poly.length<3||!Number.isFinite(f.angle)||!(meters>0)||!Number.isFinite(f.coverage))return;
  if(f.gradient)return estateRoofs(block,meters,detail);
  const angle=f.angle+(f.seed%5===0?Math.PI/2:0);
  const x=Math.cos(angle),y=Math.sin(angle);
  const u=([a,b]:Vec2)=>a*x+b*y,v=([a,b]:Vec2)=>b*x-a*y;
  const point=(a:number,b:number):Vec2=>[a*x-b*y,b*x+a*y];
  const occupied=block.buildings.map(b=>{
    const a=b.polygon.map(u),c=b.polygon.map(v);
    return [Math.min(...a),Math.max(...a),Math.min(...c),Math.max(...c)];
  });
  const industry=block.kind==='workshop',dense=block.kind==='core';
  const residential=block.kind==='residential';
  const outskirts=residential?Math.max(0,Math.min(1,(.49-f.coverage)/.34)):0;
  const court=!industry&&outskirts<.74&&f.seed%4===0;
  const paired=residential&&!court&&f.seed%3===1;
  const occupiedShare=industry?.91:dense?.96:Math.max(.46,Math.min(.97,.69+f.coverage*.61-outskirts*.29));
  const pitch=Math.max(.78*unit,(industry?132:dense?82:66)/meters)*(1+(f.seed%47)/95);
  const depth=pitch*(industry?.73:court?.76:dense?.64:paired?.74:.39+.23*f.coverage-.12*outskirts);
  const interval=Math.max(1.42*unit,(industry?219:132)/meters)*(1+(f.seed%31)/62);
  const building=industry?126:dense?58:paired?88:28+f.seed%47;
  const annexes:Vec2[]=[];
  const ys=poly.map(v),xs=poly.map(u);
  const lo=Math.min(...ys),hi=Math.max(...ys);
  const spans:Vec2[][]=[[],[],[]],wings:Vec2[]=[];
  const origin=Math.min(...xs);
  let seed=f.seed;
  const random=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;};
  for(let i=0;i<144;i++){
    const row=lo+pitch*(i+.74+Math.floor(i/(3+f.seed%4))*.37);
    if(row+depth/2>=hi)break;
    let left=-Infinity,right=Infinity;
    for(const level of [row-depth/2,row+depth/2]){
      let a=Infinity,b=-Infinity;
      for(let j=0;j<ys.length;j++){
        const k=(j+1)%ys.length;
        if((ys[j]>level)===(ys[k]>level))continue;
        const t=xs[j]+(level-ys[j])*(xs[k]-xs[j])/(ys[k]-ys[j]);
        a=Math.min(a,t); b=Math.max(b,t);
      }
      left=Math.max(a,left);right=Math.min(b,right);
    }
    const forbidden=occupied.filter(q=>row-depth/2<q[3]+.14*unit&&row+depth/2>q[2]-.14*unit);
    // Keep the same building lines on planned estates, stagger small lots at the fringe.
    const phase=residential&&!court?(i%2)*interval*(.16+outskirts*.27):0;
    for(let j=0;j<128;j++){
      const start=origin+interval*j-phase;
      const a=Math.max(left+.14*unit,start+interval*.06);
      if(a>=right)break;
      const b=Math.min(right-.14*unit,start+interval*(.77+.19*random()));
      if(b-a<.48*unit)continue;
      const gap=outskirts*.19*Math.sin(i*.64+j*.92+f.seed);
      if(random()>occupiedShare+gap)continue;
      const tone=Math.floor(random()*3);
      if(forbidden.some(([l,r])=>a<r+.14*unit&&b>l-.14*unit))continue;
      if(court&&detail&&b-a>depth*.96&&(i*3+j*5+f.seed)%9>2){
        // A perimeter block has two street fronts and a return wing around
        // a courtyard. Its outer boundary stays inside the same strip.
        const u=a+depth*.14,v=b-depth*.14;
        const top=row-depth*.35,bottom=row+depth*.35;
        wings.push(point(a,top),point(b,top),point(a,bottom),point(b,bottom),
          point(u,top),point(u,bottom));
        if(tone&&((i+j*3)%4)>1)wings.push(point(v,top),point(v,bottom));
        continue;
      }
      if(paired&&detail&&b-a>depth*.85&&(i+7*j+f.seed)%7>1){
        // Two apartment bars with an open shared garden, entered from either end.
        annexes.push(point(a,row-depth*.31),point(b,row-depth*.31),
          point(a+(b-a)*.12,row+depth*.31),point(b-(b-a)*.08,row+depth*.31));
        continue;
      }
      const count=detail?Math.min(12,Math.max(1,Math.round((b-a)*meters/building))):1;
      const stride=(b-a)/count;
      for(let n=0;n<count;n++){
        const u=a+n*stride;
        const width=detail?.63+.32*((f.seed+37*i+7*j+43*n)%61)/61:1;
        const phase=((f.seed+29*j+31*n+17*i)%67)/67;
        if(detail&&!industry&&phase<.21+outskirts*.33){
          const setback=depth*(phase<.18?-.29:.29);
          annexes.push(point(u,row+setback),point(u+stride*width,row+setback));
        }else{
          spans[(tone+n)%3].push(point(u,row),point(u+stride*width,row));
        }
      }
    }
  }
  return {spans,depth,wings,annexes,gardens:[] as Vec2[],courts:[] as Vec2[][],fields:[] as Vec2[][],paths:[] as Vec2[]};
}

/** Build park paths between entrances on opposite street edges. Every control
 * point is a convex combination of parcel vertices. Canopies stay within the lot.
 * The separate seed stream keeps transport and other neighbourhoods unchanged. */
export function planMetroGarden(poly:Vec2[],frame?:{origin:Vec2;zoom:number}){
  const n=poly.length;
  if(n<3)return;
  const at=poly[0].map((v,i)=>frame?v/frame.zoom+frame.origin[i]:v);
  const rng=createPrng('park:'+at.map(v=>v.toFixed(5)).join(','));
  const mix=([x,y]:Vec2,[u,v]:Vec2,t:number):Vec2=>[x+(u-x)*t,y+(v-y)*t];
  const corner=(i:number)=>poly[i%n];
  const centre:Vec2=[poly.reduce((a,p)=>a+p[0],0)/n,poly.reduce((a,p)=>a+p[1],0)/n];
  const edge=(i:number)=>mix(corner(i),corner(i+1),rng.range(.25,.75));
  const gate=rng.nextInt(0,n-1),far=gate+Math.floor(n/2);
  const bend=mix(centre,corner(gate+1),rng.range(.14,.39));
  const a=edge(gate),b=edge(far);
  const path=[a,mix(a,bend,.54),bend,mix(bend,b,.56),b];
  const paths=[path,[edge(gate+1),bend]];
  if(n>=4&&rng.chance(.58))paths.push([edge(far+1),path[1]]);
  const box=buildPolyCache(poly);
  const size=Math.min(box.maxX-box.minX,box.maxY-box.minY);
  const groves:{p:Vec2;r:number}[]=[];
  const patches=rng.nextInt(6,11)+Math.min(24,Math.floor(size/(frame?.zoom??1)));
  for(let j=0;j<patches;j++){
    const i=gate+j;
    const anchor=mix(centre,edge(i),rng.range(.38,.86));
    const count=rng.nextInt(4,9);
    for(let k=0;k<count;k++){
      const p=mix(anchor,edge(i+rng.nextInt(0,n-1)),rng.range(.03,.33));
      const r=rng.range(.36,1.17)*Math.min(size*.085,1.1*(frame?.zoom??1));
      if(pointInPolyCache(...p,box)&&!polyCacheWithinDist(...p,box,r))groves.push({p,r});
    }
  }
  // An interior perimeter walk with entrances to the adjoining streets.
  const loop=poly.map((p,i)=>mix(p,centre,.22+.09*Math.sin(2*i)));
  const pathRing:Vec2[]=[];
  for(let i=0;i<n;i++){
    const a=loop[i],b=loop[(i+1)%n];
    pathRing.push(mix(a,b,.13),mix(a,b,.87));
  }
  const curve=(pts:Vec2[],closed=false)=>{
    let line=pts;
    for(let k=0;k<3;k++){
      const next:Vec2[]=closed?[]:[line[0]];
      for(let i=0;i<line.length-(closed?0:1);i++){
        const p=line[i],q=line[(i+1)%line.length];
        next.push(mix(p,q,.25),mix(p,q,.75));
      }
      if(!closed)next.push(line.at(-1)!);
      line=next;
    }
    if(closed)line.push(line[0]);
    return line;
  };
  const circle=curve(loop,true);
  const walks=paths.map(p=>curve(p));
  walks.push(rng.chance(.5)?curve(pathRing,true):circle);
  const plaza=circle.map(p=>mix(bend,p,rng.range(.19,.23)));
  if(rng.chance(.58))walks.push(curve(plaza,true));
  const fringe:Vec2[]=[];
  for(let i=0;i<n;i++){
    const a=mix(corner(i),centre,.083),b=mix(corner(i+1),centre,.083);
    if(rng.chance(.26))continue;
    const count=Math.ceil(Math.hypot(a[0]-b[0],a[1]-b[1])/(.35*(frame?.zoom??1)));
    for(let j=0;j<Math.min(count,120);j++)fringe.push(mix(a,b,(j+.5)/count));
  }
  return {paths:walks,groves,fringe,plaza};
}
