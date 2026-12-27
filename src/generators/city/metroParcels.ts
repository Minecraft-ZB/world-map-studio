import type { StreetBlockZone, Vec2 } from '../../schema';

const clamp=(v:number)=>Math.max(0,Math.min(1,v));

/** Work in metres in the orientation of the neighbourhood. Parcel indices,
 * setbacks and subdivision are invariant under a city -> ward transform. */
export function parcelGrid(block:StreetBlockZone,m:number){
  const {angle,coverage,seed,gradient,pattern}=block.fabric!;
  const x=Math.cos(angle),y=Math.sin(angle);
  const u=([a,b]:Vec2)=>(a*x+b*y)*m,v=([a,b]:Vec2)=>(b*x-a*y)*m;
  const us=block.polygon.map(u),vs=block.polygon.map(v);
  const point=(a:number,b:number):Vec2=>[(a*x-b*y)/m,(b*x+a*y)/m];
  const industrial=block.kind==='workshop';
  const suburban=clamp((.47-coverage)/.32);
  function subdivide(coords:number[],pitch:number,phase:number){
    const a=Math.min(...coords),b=Math.max(...coords);
    const n=Math.max(1,Math.min(32,Math.round((b-a)/pitch+1e-7)));
    const cuts=[a];
    for(let i=1;i<n;i++){
      const jitter=Math.sin(i*1.9+phase)*.088;
      cuts.push(a+(b-a)*(i+jitter)/n);
    }
    cuts.push(b);
    return cuts;
  }
  const width=pattern==='lanes'?177:pattern==='avenues'?236:pattern==='courts'?204:pattern==='gardens'?214:196;
  const height=pattern==='lanes'?134:pattern==='gardens'?198:pattern==='avenues'?165:pattern==='courts'?173:154;
  const xs=subdivide(us,industrial?288:width+suburban*91+(seed%31),seed);
  const ys=subdivide(vs,industrial?242:height+suburban*87+(seed%23),seed*3);
  const sections=streetSections(xs,ys,pattern?seed:undefined);
  const x0=(xs[0]+xs.at(-1)!)/2,y0=(ys[0]+ys.at(-1)!)/2;
  function occupation(a:number,b:number){
    const grade=gradient?((a-x0)*gradient[0]+(b-y0)*gradient[1])*.001:0;
    const grain=.083*Math.sin((a-x0)/85+seed)*Math.cos((b-y0)/142+seed*.37);
    return clamp((coverage+grade+grain-.111)/.314);
  }
  // Horizontal/vertical chords through the convex plot. Along an oblique
  // boundary intersect both sides of a roof, not just its centre.
  function chord(level:number,vertical=false){
    const xx=vertical?vs:us,yy=vertical?us:vs;
    let lo=Infinity,hi=-Infinity;
    for(let i=0;i<xx.length;i++){
      const k=(i+1)%xx.length;
      if((yy[i]>level)===(yy[k]>level))continue;
      const s=xx[i]+(xx[k]-xx[i])*(level-yy[i])/(yy[k]-yy[i]);
      lo=Math.min(lo,s);hi=Math.max(hi,s);
    }
    return [lo,hi];
  }
  return {u,v,point,occupation,xs,ys,chord,sections,pattern};
}

type Grid=ReturnType<typeof parcelGrid>;

/** Continuous collectors enclose groups of lots. A side street can line
 * up across a collector or end at a T. Its offset is measured from the
 * SAME nominal axis on both sides, so two close junctions never straddle it.
 * Keep the section indices stable when projecting into a translated ward. */
function streetSections(xs:number[],ys:number[],key?:number){
  const sections:{cols:number[];rows:number[];ix:number;iy:number}[]=[];
  if(key===undefined)return [{cols:xs,rows:ys,ix:0,iy:0}];
  const seed=key>>>0;
  const groups=(count:number,n:number)=>{
    const edges=[0];
    while(n<count-1){
      if(count-1-n<2)break;
      edges.push(n);
      n+=2+((seed+n*17)%3);
    }
    return [...edges,count-1];
  };
  const ux=groups(xs.length,2+seed%3),vy=groups(ys.length,2+(seed>>>3)%3);
  function adjust(cuts:number[],from:number,to:number,cross:number,phase:number){
    const values=cuts.slice(from,to+1);
    for(let k=1;k<to-from;k++){
      const j=from+k;
      const space=Math.min(cuts[j]-cuts[j-1],cuts[j+1]-cuts[j]);
      const offset=Math.min(space*.205,44);
      if(offset<17)continue;
      const stagger=Math.sin(seed*1.7+phase+j*4.2+cross*2.3);
      values[k]+=Math.abs(stagger)<.27?0:Math.sign(stagger)*offset;
    }
    return values;
  }
  for(let j=1;j<vy.length;j++)for(let i=1;i<ux.length;i++){
    const ix=ux[i-1],iy=vy[j-1];
    sections.push({ix,iy,cols:adjust(xs,ix,ux[i],j,0),rows:adjust(ys,iy,vy[j],i,1.3)});
  }
  return sections;
}

/** Use these same cuts for editable streets and for the buildable envelope.
 * A clipped street ends on its parent frontage, never beyond a rail reserve. */
export function accessRoads(grid:Grid){
  const {xs,ys,chord,point,occupation,sections}=grid;
  const result:[Vec2,Vec2,boolean,boolean][]=[];
  const tails=[new Map<number,{end:number;index:number}>(),new Map<number,{end:number;index:number}>()];
  function street(vertical:boolean,c:number,from:number,to:number,rank:number){
    const [lo,hi]=chord(c,vertical);
    const a=Math.max(lo,from),b=Math.min(hi,to);
    if(b-a<(grid.pattern?87:56))return;
    const mid=(a+b)/2;
    const busy=vertical?occupation(c,mid):occupation(mid,c);
    // At the fringe a sparse row shares its approach with the next
    // one. Do not build a full road grid across a vacant back garden.
    if(grid.pattern?busy<.36||(busy<.63&&rank%2===0):busy<.25||(busy<.5&&rank%2===0))return;
    const at=(v:number)=>vertical?point(c,v):point(v,c);
    // If both sides line up, keep a single editable street. Intersection
    // nodes are inserted once by the same routine as any other crossing.
    const last=tails[vertical?1:0],prev=last.get(c);
    if(prev?.end===a){
      const segment=result[prev.index];
      segment[1]=at(b);segment[3]=b===hi;
      prev.end=b;
      return;
    }
    if(b!==hi)last.set(c,{end:b,index:result.length});
    result.push([at(a),at(b),a===lo,b===hi]);
  }
  for(const {cols,rows,ix,iy} of sections){
    if(!iy&&ix)street(true,xs[ix],-Infinity,Infinity,1);
    if(!ix&&iy)street(false,ys[iy],-Infinity,Infinity,1);
    for(let i=1;i<cols.length-1;i++)street(true,cols[i],rows[0],rows.at(-1)!,ix+i);
    for(let j=1;j<rows.length-1;j++)street(false,rows[j],cols[0],cols.at(-1)!,iy+j);
  }
  return result;
}

/** Subdivide a serviced parcel in metres. A building is an oriented strip
 * with a real depth. Batching strips by depth keeps a metropolitan view
 * affordable without storing millions of derived roof vertices in the file. */
export function estateRoofs(block:StreetBlockZone,m:number,detail:boolean){
  const {xs,ys,sections,chord,occupation,point,u,v}=parcelGrid(block,m);
  const f=block.fabric!,industry=block.kind==='workshop',core=block.kind==='core';
  const retail=block.kind==='commercial';
  const occupied=block.buildings.map(b=>{
    const a=b.polygon.map(u),c=b.polygon.map(v);
    return [Math.min(...a)-4,Math.max(...a)+4,Math.min(...c)-4,Math.max(...c)+4];
  });
  const spans:Vec2[][]=[[],[],[]],wings:Vec2[]=[],annexes:Vec2[]=[],gardens:Vec2[]=[];
  const paths:Vec2[]=[],courts:Vec2[][]=[],fields:Vec2[][]=[];
  const depth=industry?48+f.seed%21:core?37+f.seed%13:30+f.seed%9;
  const slab=depth*.48,cottage=depth*.35;
  let seed=f.seed;
  const random=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;};
  const free=(l:number,b:number,r:number,t:number)=>
    !occupied.some(q=>b<q[3]&&t>q[2]&&l<q[1]&&r>q[0]);
  // Keep away from both oblique edges through the entire depth of a strip.
  function fit(l:number,b:number,r:number,t:number){
    const a=chord(b),c=chord(t);
    return [Math.max(l,a[0]+2,c[0]+2),Math.min(r,a[1]-2,c[1]-2)];
  }
  const box=(l:number,b:number,r:number,t:number)=>[point(l,b),point(r,b),point(r,t),point(l,t)];
  function plant(l:number,b:number,r:number,t:number,count:number){
    if(!detail||r-l<9||t-b<9)return;
    for(let k=0;k<count;k++){
      const ph=(k+1)*2.39996+(seed%947)*.11;
      const q=.48*Math.sqrt(.5+.5*Math.cos(k*3.73+ph*.2));
      const x=l+4+(r-l-8)*(.5+q*Math.sin(ph)),y=b+4+(t-b-8)*(.5+q*Math.cos(ph));
      const [lo,hi]=fit(l,y-4,r,y+4);
      if(x>lo+3&&x<hi-3&&free(x-3,y-3,x+3,y+3))gardens.push(point(x,y));
    }
  }
  // Runs have independent lengths, entrances and setbacks. Rotate whole
  // runs around a common court; never cut a saved footprint with an alley.
  function row(l:number,b:number,r:number,t:number,vertical:boolean,thick:number,
    group:Vec2[],front:number,spacing:number,fill:number){
    const long=vertical?t-b:r-l;
    const space=vertical?r-l:t-b;
    // A single-depth frontage has exactly this much space. Rounding
    // after a frame translation must not skip it and advance the RNG
    // differently for the rest of the block.
    if(space+1e-7<thick||long<10)return;
    const count=Math.max(1,Math.min(25,Math.round(long/front)));
    const step=long/count;
    const origin=random();
    for(let k=0;k<count;k++){
      const width=Math.min(front*1.4,step-spacing-random()*step*.23);
      if(width<9||random()>fill)continue;
      const d=(space-thick)*(.54*origin+.46*random());
      const along=step*k+(step-width)*random();
      const y=b+(vertical?along:d),y2=y+(vertical?width:thick);
      const x=l+(vertical?d:along),x2=x+(vertical?thick:width);
      const [lo,hi]=fit(x,y,x2,y2);
      if(hi-lo<(vertical?thick-.001:Math.max(9,width*.48))||!free(lo,y,hi,y2))continue;
      if(vertical)group.push(point(x+thick*.5,y),point(x+thick*.5,y2));
      else group.push(point(lo,y+thick*.5),point(hi,y+thick*.5));
    }
  }
  // A narrow corner is surveyed from the kerb inwards. Keep a real
  // street elevation even when a second row cannot fit at the back.
  function terrace(l:number,b:number,r:number,t:number){
    const long=r-l,short=t-b;
    const thick=short>26?slab:cottage;
    const count=Math.max(1,Math.round(long/(32+random()*34)));
    const pitch=long/count;
    const target=thick===slab?wings:annexes;
    for(let k=0;k<count;k++){
      const x=l+k*pitch,z=x+pitch,front=b+Math.min(3,Math.max(0,short-thick-1))*random();
      const [lo,hi]=fit(x+1,front,z-2-random()*pitch*.15,front+thick);
      if(hi-lo<10||!free(lo,front,hi,front+thick))continue;
      target.push(point(lo,front+thick/2),point(hi,front+thick/2));
      const back=front+thick+6;
      if(t-back<12)continue;
      // Stagger back houses and shared yards against the oblique rear lot line.
      const end=chord((lo+hi)/2,true)[1]-4;
      const rear=Math.min(t,end);
      if(rear-back>36){
        const rise=rear-back>67&&random()>.4?depth:slab;
        const y=rear-rise-4;
        row(lo,y,hi,rear,false,rise,rise===slab?wings:spans[k%3],49,4,1);
        plant(lo,back,hi,y,5);
      }else plant(lo,back,hi,rear,4);
    }
  }

  // Pair maisonettes, bent apartment wings and corner towers around a
  // through path. Each side can have a different number of entrances.
  // Rotate this entire arrangement rigidly, never individual roof vertices.
  function clusters(l:number,b:number,r:number,t:number,vertical:boolean,tone:number){
    const x0=vertical?b:l,x1=vertical?t:r,y0=vertical?l:b,y1=vertical?r:t;
    const height=y1-y0;
    const garden=f.pattern==='gardens';
    const axis=(y1+y0)*.5+(random()-.5)*Math.max(0,height-108)*.45;
    const clear=height>137&&garden?12:6;
    const local=(x:number,y:number)=>vertical?point(y,x):point(x,y);
    function bounds(x:number,y:number,z:number,end:number):[number,number,number,number]{
      return vertical?[y,x,end,z]:[x,y,z,end];
    }
    function inside(x:number,y:number,z:number,end:number){
      const q=bounds(x,y,z,end),[lo,hi]=fit(...q);
      return lo<=q[0]+.001&&hi>=q[2]-.001&&free(...q);
    }
    const [c0,c1]=chord(axis,vertical);
    const start=Math.max(x0,c0+6),finish=Math.min(x1,c1-6);
    if(detail&&finish-start>27&&inside(start,axis-2,finish,axis+2)){
      paths.push(local(start,axis),local(finish,axis));
      if(clear>9)plant(...bounds(start,axis+2,finish,axis+clear),6);
    }
    for(const sign of [1,-1]){
      const edge=sign===1?y0:y1;
      const space=Math.abs(edge-axis)-clear;
      const count=Math.max(1,Math.round((x1-x0)/(55+random()*50)));
      const pitch=(x1-x0)/count;
      const band=(near:number,far:number)=>sign===1?[edge+near,edge+far]:[edge-far,edge-near];
      for(let k=0;k<count;k++){
        const x=x0+k*pitch+2,z=x+pitch-5;
        const left=random()<.5;
        const inset=2+Math.min(12,space*.17)*random();
        const wide=space>depth+13&&pitch>54&&random()<(garden?.12:.31);
        const thick=wide?depth:slab;
        const [y,end]=band(inset,inset+thick);
        const size=wide?Math.min(z-x,32+random()*22):(z-x)*(.69+random()*.29);
        const lo=left?x:z-size,hi=lo+size;
        if(!inside(lo,y,hi,end)){
          // A saved building or a district boundary may take the front
          // half. Use the remaining frontage, with the same street bearing.
          row(...bounds(x,y,z,end),vertical,slab,wings,43,4,1);
          const [a,c]=band(inset+thick+6,space);
          row(...bounds(x,a,z,c),vertical,cottage,annexes,29,4,.92);
          continue;
        }
        const targets=wide?spans[(tone+k)%3]:wings;
        targets.push(local(lo,(y+end)/2),local(hi,(y+end)/2));
        const behind=inset+thick;
        const deep=space-behind;
        let west=x,east=z;
        if(!wide&&deep>13&&size>31&&random()<(garden?.77:.54)){
          const reach=Math.min(51,deep*(.52+.46*random()));
          const [a,c]=band(behind+.05,behind+reach);
          const ret=left?lo:hi-slab;
          if(inside(ret,a,ret+slab,c)){
            wings.push(local(ret+slab/2,a),local(ret+slab/2,c));
            if(left)west=ret+slab+4;else east=ret-4;
          }
        }
        const [a,c]=band(behind+3,space);
        if(deep>39&&random()>(garden?.73:.25)){
          const [s,e]=band(space-cottage-5,space);
          row(...bounds(west,s,east,e),vertical,cottage,annexes,34,3,.98);
          const [p,q]=band(behind+3,space-cottage-6);
          plant(...bounds(west,p,east,q),5);
        }else{
          const yard=bounds(west,a,east,c);
          if(detail&&garden&&deep>23&&east-west>19&&inside(west,a,east,c))courts.push(box(...yard));
          plant(...yard,Math.min(13,Math.round((east-west)*(c-a)/205)));
        }
      }
    }
  }
  // The usual deep plans do not fit a truncated corner. Measure usable
  // runs in both directions at full roof depth and face the longest one.
  function tapered(l:number,b:number,r:number,t:number){
    const strips=(vertical:boolean)=>{
      const low=vertical?l:b,high=vertical?r:t,from=vertical?b:l,to=vertical?t:r;
      const count=Math.max(1,Math.floor((high-low)/(cottage+13)));
      const step=(high-low)/count,runs:Vec2[]=[];
      let score=0;
      for(let k=0;k<count;k++){
        const c=low+step*(k+.5);
        const left=chord(c-cottage*.5,vertical),right=chord(c+cottage*.5,vertical);
        const start=Math.max(from,left[0]+3,right[0]+3),end=Math.min(to,left[1]-3,right[1]-3);
        if(end-start<13)continue;
        runs.push([start,c],[end,c]);
        score+=end-start;
      }
      return {vertical,runs,score};
    };
    const along=strips(false),across=strips(true);
    const {vertical,runs}=along.score>across.score?along:across;
    for(let i=0;i<runs.length;i+=2){
      const [start,axis]=runs[i],end=runs[i+1][0],length=end-start;
      const n=Math.max(1,Math.round(length/(34+random()*36))),step=length/n;
      const at=(x:number)=>vertical?point(axis,x):point(x,axis);
      for(let j=0;j<n;j++){
        const gap=Math.max(0,step-16)*(.12+random()*.32);
        const u=start+j*step+1+gap*random(),v=u+step-4-gap;
        const left=axis-cottage/2,right=axis+cottage/2;
        if(vertical?free(left,u,right,v):free(u,left,v,right))annexes.push(at(u),at(v));
      }
    }
  }

  const flavour=f.seed%13;
  for(const {cols,rows,ix,iy} of sections)
  for(let i=1;i<rows.length;i++)for(let j=1;j<cols.length;j++){
    // Per-parcel seed: changing one building or the level of detail cannot
    // move a subsequent apartment, even with a translated district origin.
    seed=(Math.imul(f.seed+i+iy,2654435761)^Math.imul(j+ix,2246822519))>>>0;
    const l=cols[j-1]+(j+ix===1?4:9),r=cols[j]-(j+ix===xs.length-1?4:9);
    const b=rows[i-1]+(i+iy===1?4:9),t=rows[i]-(i+iy===ys.length-1?4:9);
    const w=r-l,h=t-b,cx=(l+r)*.5,cy=(b+t)*.5,d=occupation(cx,cy);
    if(f.pattern==='frontage'){
      terrace(l,b,r,t);
      continue;
    }
    if(h<14||w<14)continue;
    if(random()>.19+1.56*d){
      if(!f.pattern||industry||d<.065||w<66||h<59)continue;
      // A growing neighbourhood settles from its busiest street. Leave
      // the inner garden open, instead of losing an entire cell at once.
      const south=occupation(cx,b)<occupation(cx,t);
      const edge=south?t:b,side=south?-1:1;
      const bounds=(x:number,z:number):[number,number]=>south?[edge-z,edge-x]:[edge+x,edge+z];
      const pitch=Math.min(h*.45,32);
      const mid=l+w*(.32+.36*random());
      const [start,stop]=bounds(0,pitch);
      const west=occupation(l,edge)>occupation(r,edge);
      row(west?l:mid,start,west?mid:r,stop,false,cottage,annexes,28,4,.8);
      if(d>.22)row(west?mid:l,start,west?r:mid,stop,false,slab,wings,46,6,.78);
      const rear=h>112&&w>105&&d>.14?31:0;
      const [a,c]=bounds(pitch+5,h-rear);
      const step=Math.min(73,(c-a)*.78);
      const [y,z]=bounds(pitch+5,pitch+5+step);
      row(west?l:r-24,y,west?l+24:r,z,true,cottage,annexes,29,5,.45+d*.69);
      const path=mid+side*4;
      if(rear){
        const [low,high]=bounds(h-rear+4,h);
        row(l,low,path-6,high,false,cottage,annexes,31,5,.58+d);
        row(path+6,low,r,high,false,slab,wings,52,7,.54+d);
      }
      const [s,e]=chord(path,true);
      const from=Math.max(s+4,south?b:a),to=Math.min(e-4,south?c:t);
      if(detail&&to-from>34&&w>110&&free(path-3,from,path+3,to))
        paths.push(point(path,from),point(path,to));
      plant(l+24,a,path-3,c,9);
      plant(path+3,a,r-24,c,13);
      continue;
    }
    if(f.pattern&&d>.38){
      const breadth=(y:number)=>{
        const [lo,hi]=chord(y);
        return Math.max(0,Math.min(r,hi)-Math.max(l,lo));
      };
      if(breadth(cy)+breadth(b+.18*h)+breadth(t-.18*h)<1.53*w){
        tapered(l,b,r,t);
        continue;
      }
    }
    const choice=random(),tone=Math.floor(random()*3);
    const ample=h>98&&w>112;
    const broad=spans[tone];
    if(industry){
      const across=w<h&&random()<.68;
      const nr=Math.max(1,Math.floor((across?w:h)/(depth+10)));
      for(let k=0;k<nr;k++){
        const fraction=k/nr,end=(k+1)/nr;
        const thin=random()<.21;
        row(across?l+w*fraction:l,across?b:b+h*fraction,across?l+w*end:r,across?t:b+h*end,
          across,thin?slab:depth,thin?wings:spans[(tone+k)%3],86+random()*98,13,.94);
      }
      continue;
    }
    const open=d<.45;
    const campus=ample&&!open&&!core&&choice<.015;
    const pattern=f.pattern;
    if(ample&&!core&&!campus&&pattern&&d>.37){
      const share=pattern==='gardens'?.62:pattern==='lanes'?.26:pattern==='avenues'?.4:.46;
      if(choice>1-share){
        clusters(l,b,r,t,random()<(w<h?.73:pattern==='avenues'?.15:.39),tone);
        continue;
      }
    }
    const perimeter=ample&&!open&&!campus&&(pattern?
      choice<(retail?.38:pattern==='courts'?.34:pattern==='lanes'?.095:.14):
      choice<.31||(retail&&choice<.64)||(flavour===3&&choice<.75));
    const towers=ample&&!open&&(core||(pattern?
      pattern==='avenues'&&choice<.34||pattern==='gardens'&&choice<.21:choice>.79||flavour===9));
    if(campus||perimeter){
      const edge=(campus?slab:retail&&d>.72?depth:slab)+6;
      const size=campus?95:48+random()*47;
      const facade=edge>depth?broad:wings;
      row(l,b,r,b+edge,false,edge-6,facade,size,4,.99);
      row(l,t-edge,r,t,false,slab,wings,size,5,.97);
      row(l,b+edge+2,l+slab+6,t-edge-2,true,slab,wings,size,3,.97);
      if(!campus)row(r-slab-6,b+edge+2,r,t-edge-2,true,slab,wings,size,3,.8);
      const a=b+edge+5,z=t-edge-5;
      const [x,y]=fit(l+slab+11,a,r-slab-11,z);
      if(y-x>21&&z-a>17&&free(x,a,y,z)){
        if(campus&&y-x>68&&z-a>43){
          const u=(x+y)/2,v=(a+z)/2,hw=Math.min(53,(y-x)/2),hh=Math.min(34,(z-a)/2);
          fields.push(box(u-hw,v-hh,u+hw,v+hh));
          plant(x,a,u-hw,z,5);
        }else{
          // Avoid duplicating the same empty stadium-sized quad. A deep
          // court can house a second frontage alongside its access path.
          let left=x,right=y,top=a,bottom=z;
          const side=y-x>z-a;
          if(Math.max(y-x,z-a)>99&&random()<.72){
            const span=retail?depth:slab,up=random()<.5;
            const wing=retail?broad:wings;
            if(side){
              if(up)left+=span+11;else right-=span+11;
              row(up?x:right+6,a,up?left-6:y,z,true,span,wing,57,6,.97);
            }else{
              if(up)top+=span+11;else bottom-=span+11;
              row(x,up?a:bottom+6,y,up?top-6:z,false,span,wing,57,6,.97);
            }
          }
          const mx=left+(right-left)*(.28+.44*random()),my=top+(bottom-top)*(.28+.44*random());
          if(detail&&choice<.22)courts.push(box(left,top,right,bottom));
          const count=Math.min(26,Math.ceil((right-left)*(bottom-top)/377));
          if(side){
            plant(left,top,right,my-3,Math.ceil(count*.6));
            plant(left,my+3,right,bottom,Math.floor(count*.4));
            if(detail)paths.push(point(left,my),point(right,my));
          }else{
            plant(left,top,mx-3,bottom,Math.ceil(count*.4));
            plant(mx+3,top,right,bottom,Math.floor(count*.6));
            if(detail)paths.push(point(mx,top),point(mx,bottom));
          }
        }
      }
    }else if(ample&&!open&&!core&&choice>.54&&choice<.76){
      // A deep neighbourhood lot can combine street-facing shops,
      // apartments and a pair of taller corner buildings. The passage
      // connects opposite streets, with all footprints set back from it.
      const spine=l+w*(.39+.22*random());
      const tallLeft=random()<.5;
      const gap=Math.min(15,w*.08);
      for(const west of [false,true]){
        const x=west?l:spine+gap,end=west?spine-gap:r;
        const atCorner=west===tallLeft;
        const retailDepth=atCorner?depth:slab;
        row(x,b,end,b+retailDepth+4,false,retailDepth,atCorner?broad:wings,atCorner?60:42,4,.99);
        const front=b+retailDepth+13;
        const levels=Math.max(1,Math.floor((t-front)/32));
        const spacing=(t-front)/levels;
        for(let k=0;k<levels;k++){
          const y=front+k*spacing;
          const elevated=atCorner&&k===levels-1&&spacing>depth+4;
          row(x,y,end,y+spacing-4,false,elevated?depth:slab,elevated?broad:wings,36+random()*38,6,.94);
        }
      }
      const [lo,hi]=chord(spine,true),from=Math.max(lo+4,b),to=Math.min(hi-4,t);
      if(detail&&to-from>30&&free(spine-3,from,spine+3,to)){
        paths.push(point(spine,from),point(spine,to));
        plant(spine-gap,from,spine-3,to,7);
        plant(spine+3,from,spine+gap,to,6);
      }
    }else if(towers){
      const across=random()<.46;
      const count=Math.max(1,Math.floor((across?w:h)/(depth+16)));
      const space=(across?w:h)/count;
      const frontage=core?42+random()*29:32+random()*15;
      for(let k=0;k<count;k++){
        const x=l+(across?k*space:0),y=b+(across?0:k*space);
        row(x,y,across?x+space-11:r,across?t:y+space-11,across,depth,spans[(tone+k)%3],
          frontage+11,9,core?.98:.85);
        if(!core){
          if(across)plant(x+space-11,b,x+space,t,3);
          else plant(l,y+space-11,r,y+space,3);
        }
      }
    }else{
      const across=pattern?random()<(w<h?.64:.3):flavour===2||flavour===8||random()<.32;
      const small=open||(pattern?(pattern==='lanes'?choice<.4:choice<.27):choice<.51||flavour===1);
      const step=small?cottage:slab;
      const cross=across?w:h;
      const nr=Math.max(1,Math.floor(cross/(step*(open?2.16:1.54+random()*.55))));
      const space=cross/nr;
      const house=open?21:small?24+random()*11:39+random()*41;
      const fill=open?.12+d*1.02:.38+.6*d;
      for(let k=0;k<nr;k++){
        const a=(across?l:b)+k*space;
        const x=across?a:l,y=across?b:a;
        const offset=Math.min(space-step-1,Math.max(0,space*.22));
        const strip=space-Math.max(0,offset);
        row(x,y,across?x+strip:r,across?t:y+strip,across,step,small?annexes:wings,house,small?3:6,fill);
        if(detail&&k<nr-1&&offset>=9&&k%2===0){
          const edge=a+space;
          if(across)plant(edge-offset,b,edge,t,5);
          else plant(l,edge-offset,r,edge,5);
        }
        if(detail&&k<nr-1&&offset>=4&&k%2===1){
          const v=a+space-offset*.5;
          const [s,e]=chord(v,across);
          const lo=Math.max(s+3,across?b:l),hi=Math.min(e-3,across?t:r);
          if(hi-lo>23&&free(across?v-2:lo,across?lo:v-2,across?v+2:hi,across?hi:v+2))
            paths.push(across?point(v,lo):point(lo,v),across?point(v,hi):point(hi,v));
        }
      }
    }
  }
  return {spans,depth:depth/m,wings,annexes,gardens,courts,paths,fields};
}
