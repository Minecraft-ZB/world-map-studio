import type { StreetLayoutScene,Vec2 } from '../../schema';
import { dist } from '../../engine/geometry';

export type MetroLabel=(point:Vec2,name:string,size:number,color:string,angle?:number,halo?:string)=>void;

// Anchor labels to the stored geometry, not the viewport centre. Use one
// occupancy grid across waterways, stations and streets. Fit the entire name
// on a straight reach so it never spans a bend, even on very short links.
export function wayfinding(l:StreetLayoutScene,label:MetroLabel,px:number,seen:Vec2[],
  visible:(p:Vec2,r:number)=>boolean){
  const m=l.metersPerUnit??30,resolution=px*m;
  if(resolution>31)return;
  const bins=new Map<string,Vec2[]>(),byName=new Map<string,Vec2[]>();
  const cell=165*px;
  function book(p:Vec2,name:string,gap:number){
    const x=Math.floor(p[0]/cell),y=Math.floor(p[1]/cell);
    if(name){
      for(let i=x-1;i<=x+1;i++)for(let j=y-1;j<=y+1;j++)
        if(bins.get(i+','+j)?.some(q=>Math.hypot((p[0]-q[0])*.86,p[1]-q[1])<gap*px))return false;
      const list=byName.get(name)??[];
      if(list.some(q=>dist(p,q)<px*940))return false;
      list.push(p);byName.set(name,list);
    }
    const k=x+','+y,here=bins.get(k)??[];here.push(p);bins.set(k,here);
    return true;
  }
  for(const p of seen)book(p,'',0);
  for(const p of l.metropolis?.hubs??[])book(p,'',0);
  for(const w of l.waterFeatures)for(const br of w.bridges??[])if((br.length??0)*m>65)book(br.position,'',0);

  function along(path:Vec2[],name:string,size:number,color:string,halo:string,gap:number){
    const len=size*px*(name.length+1);
    let last=-Infinity;
    for(let i=0;i<path.length-1;i++){
      const a=path[i];
      let j=i+1;
      while(j<path.length-1&&j-i<18&&dist(a,path[j])<len*1.35)j++;
      const b=path[j],d=dist(a,b);
      if(d<len)continue;
      const dx=(b[0]-a[0])/d,dy=(b[1]-a[1])/d;
      let straight=true;
      for(let n=i+1;n<j;n++){
        const q=path[n];
        if(Math.abs((q[0]-a[0])*dy-(q[1]-a[1])*dx)>px*3){straight=false;break;}
      }
      if(!straight)continue;
      const count=Math.max(1,Math.round(d/(710*px)));
      for(let n=0;n<count;n++){
        const t=(n+.5)*d/count;
        const p:Vec2=[a[0]+t*dx,a[1]+t*dy];
        if(t-last<800*px||!visible(p,len+cell)||!book(p,name,gap))continue;
        const angle=Math.atan2(dy,dx);
        label(p,name,size*px,color,angle>Math.PI/2?angle-Math.PI:angle< -Math.PI/2?angle+Math.PI:angle,halo);
        last=t;
      }
      last-=d;i=j-1;
    }
  }
  for(const w of l.waterFeatures){
    if(!w.centerline||!w.riverWidths||w.riverWidths.every(v=>v<px*5))continue;
    if(w.name)along(w.centerline,w.name,15,'#155e79','#aae0ee',78);
    else if(w.drainsTo&&l.waterFeatures.some(s=>s.kind==='harbor'&&s.id===w.drainsTo)){
      const end=w.centerline.at(-1)!;
      const path=w.centerline.filter((p,i)=>w.riverWidths![i]>px*15&&dist(p,end)<Math.min(390*px,1800/m));
      if(path.length>1)along(path,'入海口',13,'#246e88','#c3e9f1',104);
    }
  }
  for(const b of l.blocks){
    const path=b.terminal?.fairway;
    if(path&&path.length===2&&dist(path[0],path[1])>220*px)
      along([path[0],[(path[0][0]+path[1][0])*.5,(path[0][1]+path[1][1])*.5]],
        '进港航道',12,'#215f7e','#c3e8f4',96);
  }
  if(resolution>14)return;
  for(const s of l.streets)if(s.kind==='rail'&&s.planId&&s.name)
    along(s.points,s.name,12,'#374d64','#fffef9',200);
  for(const s of l.streets){
    const name=s.name;
    if(!name||name.length>9||s.kind==='rail'||s.sourceRouteId||s.kind==='passage'||s.corridor==='quay')continue;
    if(s.kind==='street'&&s.width*m<19)continue;
    along(s.points,name,12.2,'#5c6260','#fffef8',resolution>8?139:123);
  }
  for(const s of l.streets)if(s.name&&s.corridor==='quay')
    along(s.points,s.name,12,'#4a6a6b','#fbfff8',98);
}
