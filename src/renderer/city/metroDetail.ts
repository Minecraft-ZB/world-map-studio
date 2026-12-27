import { pointInPolygon,dist } from '../../engine/geometry';
import type { StreetBlockZone, StreetWaterFeature, Vec2 } from '../../schema';
import type { Brush } from './engraving';
import type { infillRows } from '../../generators/city/metroInfill';

type RoofPlan=NonNullable<ReturnType<typeof infillRows>>;
const between=(a:Vec2,b:Vec2,t:number):Vec2=>[a[0]+t*(b[0]-a[0]),a[1]+t*(b[1]-a[1])];

export function canopy(draw:Brush,x:number,y:number,r:number,dark:boolean){
  const crown:Vec2[]=[[x-.9*r,y-.4*r],[x-.3*r,y-r],[x+.6*r,y-.85*r],
    [x+r,y+.15*r],[x+.44*r,y+.91*r],[x-.61*r,y+.77*r],[x-r,y+.24*r]];
  draw(crown,dark?'#81af90':'#9ec49c',undefined,0);
}

/** The same footprint batches drive both print and screen. At small scales
 * adjacent residential buildings become a quiet midtone behind the streets. */
export function drawEstates(draw:Brush,b:StreetBlockZone,rows:RoofPlan,m:number,px:number,relief:boolean){
  const {paths,fields,courts,spans,wings,annexes,gardens,depth}=rows;
  const industry=b.kind==='workshop',core=b.kind==='core',shops=b.kind==='commercial';
  const sparse=b.fabric!.coverage<.29,close=m*px<6.5,mid=m*px<13;
  const wash=b.fabric!.seed%4;
  for(const court of courts)draw(court,wash?'#d9e5ce':'#e2e7d3',undefined,0);
  for(const field of fields){
    const [a,b,c,d]=field;
    draw(field,'#8ebfa1','#fffcf0',Math.max(.54*px,2/m));
    if(mid){
      draw([between(a,b,.5),between(d,c,.5)],null,'#eef4d9',.6*px);
      const edge=(a:Vec2,b:Vec2,c:Vec2,d:Vec2)=>[between(a,b,.23),between(between(a,b,.23),between(d,c,.23),.17),
        between(between(a,b,.77),between(d,c,.77),.17),between(a,b,.77)];
      for(const p of [edge(a,d,c,b),edge(b,c,d,a)])draw(p,null,'#e7f2db',.54*px);
    }
  }
  if(paths.length&&mid)draw(paths,null,'#fffdf5',Math.max(.6*px,3.6/m),true);
  if(mid)for(const [i,p] of gardens.entries())canopy(draw,...p,(4.6+i%4*.6)/m,i%3===0);

  const colors=industry?['#9db2bb','#b8c4c8','#abc1c9','#8ba4b3','#b6c8c9']:
    core?['#a5aeb8','#b3bdc5','#91a3b0','#8196a7','#b1bac3']:
    shops?['#bcaa9b','#b4aea8','#bdb1a4','#a48e81','#bfab94']:
    sparse?['#c4c1b4','#cac6b9','#b7bdb2','#b7b5a9','#c6bdac']:
    ['#b2afa7','#adb3b1','#bcb6a9','#97a5ab','#b6a89a'];
  const shadow=core?'#42566665':'#48545f54';
  const batches=[annexes,wings,...spans];
  const thickness=[depth*.35,depth*.48,depth,depth,depth];
  const ink=(pass:number)=>{
    for(const [i,lines] of batches.entries()){
      if(!lines.length)continue;
      const d=thickness[i],large=i>=2;
      const height=industry?5:core?large?27:12:large?11+(i+wash)%3*4:i?7:4;
      if(pass===0){
        const offset=height*(relief?1.35:.67)/m;
        draw(lines.map(([x,y]):Vec2=>[x+.53*offset,y+offset]),null,shadow,d+.25*px,true);
      }else if(pass===1){
        const alpha=mid?'':m*px<21?'c9':'91';
        draw(lines,null,colors[i]+alpha,d,true);
      }else if(large&&(close||industry||core||m*px<8.5)){
        const caps:Vec2[]=[];
        for(let k=0;k<lines.length;k+=2){
          const a=lines[k],b=lines[k+1];
          const len=Math.hypot(b[0]-a[0],b[1]-a[1]);
          if(len*m<24)continue;
          if(!industry&&(k/2+wash)%4===0)continue;
          const center=between(a,b,.42+(k%5)*.03);
          const fraction=industry?.42:Math.min(.34,d*.28/len);
          caps.push(between(center,a,fraction),between(center,b,fraction));
        }
        if(caps.length)draw(caps,null,industry?'#eff5f4a8':'#f9f8ed8c',d*(industry?.14:.41),true);
      }
    }
  };
  if(mid)ink(0);
  ink(1);
  if(mid)ink(2);
}

/** Moor cargo ships along the surveyed face between crane groups, with
 * bearing, beam and clearance expressed in metres. */
export function drawBerths(draw:Brush,at:(t:number,depth:number)=>Vec2,length:number,m:number,px:number){
  const berths=Math.floor(length/335);
  if(!berths)return;
  for(let i=0;i<berths;i++){
    if(i%3===1)continue;
    const mid=(i+.47)/berths;
    const ship=(x:number,y:number)=>at(mid+(i%2?-x:x)/length,-41+y);
    const size=i%2?97:128;
    draw([ship(-size,-17),ship(size-24,-17),ship(size,-3),ship(size,3),
      ship(size-24,17),ship(-size,17)],'#eff3ef','#537787',Math.max(.66*px,3/m));
    draw([ship(-size+16,-12),ship(-size+16,12)],null,'#607f8e',13/m);
    const colors=['#c38463','#6e919e','#467987','#dfa661'];
    for(let k=0;k<6;k++){
      const x=-size+31+k*(size*2-54)/6;
      draw([ship(x,-10),ship(x,10)],null,colors[(i+k)%4],(size*2-68)/6/m);
    }
  }
}

/** Let suspended water trail off in the direction of flow. Only draw the
 * part of the fan that lies in open water, never across a headland. */
export function drawOutflow(draw:Brush,f:StreetWaterFeature,sea:StreetWaterFeature,m:number){
  const axis=f.centerline;
  if(!axis||axis.length<2||f.polygon.length<2*axis.length)return;
  const n=axis.length,mid=axis[n-1],prev=axis[n-2],len=dist(prev,mid);
  if(len<1e-5)return;
  const a=f.polygon[n-1],b=f.polygon[n],width=dist(a,b);
  if(width*m<40||width>1.3*(f.riverWidths?.at(-1)??0))return;
  const x=(mid[0]-prev[0])/len,y=(mid[1]-prev[1])/len;
  const fan=Math.min(2280/m,4.4*width);
  // The first cross-section is the actual seaward edge. Its opacity
  // decays continuously over nested water outlines, also in SVG.
  const left=[a],right=[b];
  const wet=(p:Vec2)=>pointInPolygon(p,sea.polygon)&&!sea.tide?.flats.some(flat=>pointInPolygon(p,flat.polygon));
  const side=(k:number,t:number):Vec2=>{
    const offset=width*(.41*t+.26*t*t+.18*Math.sin(t*4));
    const start=k===1?a:b;
    const curve=k*offset+width*t*t*1.2;
    const bend=curve*Math.sign((a[1]-b[1])*x-(a[0]-b[0])*y);
    return [start[0]+x*t*fan-y*bend,start[1]+y*t*fan+x*bend];
  };
  for(let i=1;i<=26;i++){
    const t=i/26,p=side(1,t),q=side(-1,t);
    if(!wet(p)||!wet(q)||!wet(between(p,q,.5)))break;
    left.push(p);right.push(q);
  }
  const count=left.length-1;
  for(let i=count;i>0;i--){
    const spread=(v:Vec2,j:number)=>{
      const center=between(left[j],right[j],.5);
      return between(v,center,Math.min(1,j/7)*(1-i/count)*.77);
    };
    const pts=left.slice(0,i+1).map(spread);
    for(let j=1;j<12;j++){
      const s=j/12;
      const p=between(spread(left[i],i),spread(right[i],i),s),d=width*.49*Math.sin(Math.PI*s)*i/count;
      const v:Vec2=[p[0]+x*d,p[1]+y*d];
      pts.push(wet(v)?v:p);
    }
    const alpha=Math.round((8+27*(1-i/count))*26/Math.max(9,count));
    draw(pts.concat(right.slice(0,i+1).map(spread).reverse()),'#74bcd6'+alpha.toString(16).padStart(2,'0'),undefined,0);
  }
}

/** A dashed blue channel with paired buoys and a ship at chart scale.
 * Its full clearance is checked on the parent map before projection. */
export function drawFairway(draw:Brush,path:Vec2[],m:number,px:number){
  const [a,b]=path;
  if(!b||dist(a,b)*m<900||m*px>38)return;
  const length=dist(a,b),x=(b[0]-a[0])/length,y=(b[1]-a[1])/length;
  const at=(s:number,k:number):Vec2=>[a[0]+(s*x-y*k)/m,a[1]+(s*y+x*k)/m];
  const run=length*m;
  draw(path,null,'#5295b733',235/m);
  for(const side of [-1,1]){
    const dashes:Vec2[]=[];
    for(let u=0;u<run;u+=135)dashes.push(at(u,side*115),at(Math.min(run,u+67),side*115));
    draw(dashes,null,'#406b88a6',Math.max(.96*px,4/m),true);
    for(let s=0;s<=run;s+=1100){
      const r=Math.max(13,px*m*1.91),k=side*118;
      draw([at(s-r,k),at(s,k+r),at(s+r,k),at(s,k-r)],side===1?'#3c8974':'#c26952','#eff7fa',.84*px);
    }
  }
  if(m*px>21)return;
  const ship=run*.55;
  draw([at(ship-134,0),at(ship-90,23),at(ship+125,23),at(ship+125,-23),at(ship-90,-23)],
    '#f9f8ed','#365573',Math.max(1.1*px,5/m));
  draw([at(ship+83,-17),at(ship+83,17)],null,'#486576',15/m);
  for(let i=0;i<9;i++){
    const s=ship-80+i*17;
    draw([at(s,-16),at(s,16)],null,['#bd7453','#6285a0','#a45844','#cc9657'][i%4],14/m);
  }
}
