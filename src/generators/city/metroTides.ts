import { dist } from '../../engine/geometry';
import type { StreetBlockZone,StreetWaterFeature,Vec2 } from '../../schema';
import { pointInOpenPolyXY,polyPolyCloserThan,polySegCloserThan,signedArea } from './geometry';
import { segIntersectParams } from './polylineOps';
import { roundPt } from './shared';

export type Section={s:number;edge:Vec2;offset:(m:number)=>Vec2;depth:number;natural:number;
  density:number;open:boolean;cargo:boolean;apron:number;estuary:number};

function crosses(p:Vec2[],q:Vec2[]){
  for(let i=0;i<p.length;i++){
    const a=p[i],b=p[(i+1)%p.length];
    for(let j=p===q?i+2:0;j<q.length;j++){
      if(p===q&&i===0&&j===q.length-1)continue;
      const c=q[j],d=q[(j+1)%q.length];
      if(Math.min(c[0],d[0])>Math.max(a[0],b[0])||Math.max(c[0],d[0])<Math.min(a[0],b[0])||
        Math.min(c[1],d[1])>Math.max(a[1],b[1])||Math.max(c[1],d[1])<Math.min(a[1],b[1]))continue;
      if(segIntersectParams(...a,...b,...c,...d))return true;
    }
  }
  return false;
}

/** Accumulate sediment in contiguous reaches rather than one triangle per
 * shoreline segment. The navigation lane and every river mouth remain open.
 * Each flat has a bare outer lobe and, where wide enough, a colonised bank. */
export function depositFlats(tide:NonNullable<StreetWaterFeature['tide']>,sections:Section[],
  wet:(p:Vec2)=>boolean,m:number,phase:number,water:StreetWaterFeature[],port?:StreetBlockZone['terminal']){
  const seas=water.filter(f=>f.kind==='harbor'),rivers=water.filter(f=>f.kind!=='harbor');
  const valid=(p:Vec2[])=>p.length>=3&&Math.abs(signedArea(p))*m*m>280&&p.every(wet)&&
    !crosses(p,p)&&!seas.some(f=>crosses(p,f.polygon))&&
    !rivers.some(f=>polyPolyCloserThan(p,f.polygon,14/m))&&
    (!port||(!polyPolyCloserThan(p,port.quay,70/m)&&!polySegCloserThan(p,...port.quay[2],...port.quay[4],520/m)));
  for(let i=1;i<sections.length;i++){
    const a=sections[i-1],b=sections[i];
    if(a.cargo||b.cargo)continue;
    const p=a.offset(-a.depth),q=b.offset(-b.depth);
    const shelf=[a.edge,b.edge,q,p];
    if(wet(p)&&wet(q)&&!crosses(shelf,shelf))tide.shelf.push(shelf);
  }
  function build(run:Section[],bar:boolean){
    if(run.length<4)return;
    const start=run[0].s,span=run.at(-1)!.s-start;
    if(span<(bar?520:660))return;
    const inner:number[]=[],outer:number[]=[];
    const bias=.52*Math.sin(phase+start*.017);
    const reach=bar?.18+.07*Math.sin(start/311):.49+.12*Math.cos(start/388);
    for(const v of run){
      const t=(v.s-start)/span,local=phase+v.s/152;
      const envelope=Math.sin(Math.PI*t)**(bar?.84:.56)*(1+bias*(t*2-1));
      // High marsh is rooted at the shore. Offshore bars follow the channel
      // rather than sharing the profile and orientation of the attached bank.
      const pool=.69+.071*Math.sin(phase+v.s/318)+.047*Math.cos(v.s/205);
      const lagoon=Math.max(0,Math.sin(local*.71)+.47*Math.sin(local*1.77)-.72);
      const base=bar?v.depth*pool:2+v.depth*lagoon*.12;
      const rough=.88+.109*Math.sin(local)+.065*Math.cos(local*2.5);
      inner.push(base);
      outer.push(base+v.depth*reach*envelope*rough+2.5);
    }
    const lower=run.map((v,i)=>v.offset(-inner[i]));
    const upper=run.map((v,i)=>v.offset(-outer[i]));
    const at=(i:number,u:number):Vec2=>roundPt([lower[i][0]+u*(upper[i][0]-lower[i][0]),
      lower[i][1]+u*(upper[i][1]-lower[i][1])]);
    const polygon=lower.concat(upper.slice().reverse());
    if(!valid(polygon)||tide.flats.some(f=>polyPolyCloserThan(f.polygon,polygon,4/m))){
      if(run.length>8){
        const k=Math.floor(run.length/2);
        build(run.slice(0,k),bar);build(run.slice(k),bar);
      }
      return;
    }
    const creeks:Vec2[][]=[];
    // Omit the tips where the two faces meet. At those vertices a rounded
    // reed edge could otherwise protrude beyond the intertidal polygon.
    const interior=run.slice(1,-1);
    const cover=interior.map((_,i)=>at(i+1,.055)).concat(interior.map((v,i)=>{
      const ratio=.18+.45*v.natural+.138*Math.sin(v.s/281+phase)+.094*Math.sin(v.s/81);
      return at(i+1,Math.min(.88,Math.max(.12,ratio)));
    }).reverse());
    const reeds=!bar&&cover.every(p=>pointInOpenPolyXY(...p,polygon))&&!crosses(cover,polygon)?cover:undefined;
    if(!bar)for(let j=1;j<run.length-1;){
      const width=outer[j]-inner[j],seed=phase+run[j].s*.0065;
      if(width>90){
        // Meandering tidal creeks have their mouths on the lower edge,
        // with small forks only on the broader stretches of tidal flat.
        const creek:Vec2[]=[];
        const count=14;
        for(let i=0;i<=count;i++){
          const t=i/count,angle=seed+t*(6.1+3*Math.sin(seed));
          const k=.38*Math.sin(angle)+.12*Math.sin(angle*2.1)+Math.cos(seed*.5)*.4*(1-t);
          const a=at(j,t),b=at(j+Math.sign(k),t);
          creek.push(roundPt([a[0]+(b[0]-a[0])*Math.abs(k),a[1]+(b[1]-a[1])*Math.abs(k)]));
        }
        const validCreek=(c:Vec2[])=>c.every(p=>pointInOpenPolyXY(...p,polygon));
        if(validCreek(creek.slice(1,-1))){
          creeks.push(creek);
          const k=Math.sin(seed)>0?1:-1;
          const fork=[creek[9],at(j+k,.49),at(j+k,.34),at(j+k,.18)];
          if(width>180&&validCreek(fork)&&dist(fork[0],fork[1])*m<width)creeks.push(fork);
        }
      }
      j+=2+Math.round(1.5+1.5*Math.sin(run[j].s/163));
    }
    tide.flats.push({polygon,reeds,creeks});
  }
  for(const bar of [false,true]){
    let run:Section[]=[];
    for(const cross of sections){
      const start=run[0]?.s??cross.s;
      const gap=cross.cargo||cross.open||cross.natural<(bar?.48:.28)||
        (bar&&cross.estuary<.08&&Math.sin(phase+cross.s/823)<.41);
      if(gap||cross.s-start>(bar?1800:3600)+810*Math.cos(start*.0025+phase)){
        build(run,bar);
        run=[];
      }
      if(!gap)run.push(cross);
    }
    build(run,bar);
  }
}
