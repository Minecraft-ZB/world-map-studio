import type {CityAirport,Vec2} from '../../schema';
import type {Brush} from './engraving';

/** Ground markings and aircraft stay in physical units on both city and district sheets. */
export function drawAirport(draw:Brush,a:CityAirport,m:number,px:number){
  const [p,q,,r]=a.site;
  const w=Math.hypot(q[0]-p[0],q[1]-p[1])*m,h=Math.hypot(r[0]-p[0],r[1]-p[1])*m;
  const shift=([x,y]:Vec2,u:number,v:number):Vec2=>[
    x+u*(q[0]-p[0])/w+v*(r[0]-p[0])/h,y+u*(q[1]-p[1])/w+v*(r[1]-p[1])/h];
  const xy=(u:number,v:number)=>shift(a.position,u*w,v*h);
  const rect=(x:number,y:number,z:number,t:number,color:string)=>
    draw([xy(x,y),xy(z,y),xy(z,t),xy(x,t)],color,undefined,0);
  const res=m*px;
  const strips=a.runways?.length?a.runways:[a.runway];
  const midfield=strips.length>1;
  draw(a.site,'#d5e1d4','#869e97',Math.max(px*.75,3/m));
  for(const strip of strips)draw(strip,null,'#c4d7bf',126/m);
  if(res<16){
    const edge=[xy(-.487,-.466),xy(.487,-.466),xy(.487,.465),xy(-.487,.465),xy(-.487,-.466)];
    draw(edge,null,'#f0f1e7',Math.max(.65*px,5/m));
    if(!midfield)for(const sign of [-1,1]){
      draw([xy(sign*.09,.399),xy(sign*.424,.399),xy(sign*.424,.094),xy(sign*.405,.094)],null,'#fffaf1',10/m);
      for(let i=0;i<3;i++){
        const x=sign*(.182+.079*i);
        rect(x-.028,.32,x+.028,.367,'#a6b7c1');
        draw([xy(x,.364),xy(x,.399)],null,'#fffaf1',8/m);
      }
    }
  }
  for(const path of a.taxiways)draw(path,null,'#9ba5aa',Math.max(px*.65,25/m));
  if(res<13)for(const path of a.taxiways)draw(path,null,'#ffdf81',Math.max(.58*px,1.5/m));
  for(const strip of strips){
    draw(strip,'#4c5e70','#fafafa',Math.max(px*.42,2/m));
    if(res>=22)continue;
    const center:Vec2=[(strip[0][0]+strip[2][0])/2,(strip[0][1]+strip[2][1])/2];
    for(let x=-.4*w;x<.4*w-26;x+=56)
      draw([shift(center,x,0),shift(center,x+28,0)],null,'#fff',Math.max(.7*px,2.4/m));
    for(const sign of [-1,1])for(let j=-3;j<=3;j++){
      const threshold=shift(center,w*.45*sign,0);
      draw([shift(threshold,-sign*10,j*5),shift(threshold,-sign*41,j*5)],null,'#fff',Math.max(.6*px,2.4/m));
    }
  }
  draw(a.apron,'#c2ccd2','#93a6ae',px*.7);
  if(res<16){
    for(const v of midfield?[-.081,.081]:[.081])
      draw([xy(-.39,v),xy(.39,v)],null,'#fff3bd',Math.max(.55*px,2/m));
    for(const [i,stand] of a.stands.entries()){
      const side=midfield&&((stand[0]-p[0])*(r[0]-p[0])+(stand[1]-p[1])*(r[1]-p[1]))>.5*(h/m)**2?-1:1;
      const at=(x:number,y:number)=>shift(stand,x*side,y*side);
      draw([at(0,-h*(midfield?.041:.069)),stand],null,'#fdf3bc',Math.max(.68*px,2/m));
      draw([at(7,12),at(7,23),at(0,h*(midfield?.024:.07))],null,'#617990',6/m);
      if(i%5===1)continue;
      const plane=[[0,23],[3,16],[3,6],[21,-5],[21,-9],[3,-4],[2,-16],[8,-20],[8,-22],
        [0,-21],[-8,-22],[-8,-20],[-2,-16],[-3,-4],[-21,-9],[-21,-5],[-3,6],[-3,16]];
      draw(plane.map(([u,v])=>at(u,v)),'#ffffff','#8695a4',.42*px);
    }
  }
  if(a.accessTunnel){
    // Only portals and a broken underground trace. Keep the asphalt continuous.
    for(let v=.134;v<.5;v+=.022){
      const pt=xy(0,v);
      if(strips.some(([u,,t])=>Math.hypot(2*pt[0]-u[0]-t[0],2*pt[1]-u[1]-t[1])*m<100))continue;
      draw([pt,xy(0,v+.011)],null,'#849993',Math.max(.5*px,5/m));
    }
    for(const end of a.accessTunnel)draw([shift(end,-14,0),shift(end,14,0)],null,'#526475',9/m);
  }
  draw(a.loop,null,'#a3acbb',20/m);
  draw(a.loop,null,'#fffaf1',15/m);
  if(midfield)rect(-.053,.064,.053,.085,'#adbbc7');
  else rect(-.065,.378,.065,.42,'#adbbc7');
  draw(a.terminal,'#587793','#39546d',Math.max(.62*px,2/m));
  if(midfield){
    rect(-.296,-.006,.296,.006,'#acd1e0');
    rect(-.063,-.011,.063,.041,'#88aabf');
  }else{
    rect(-.198,.228,.198,.245,'#acd1e0');
    rect(-.058,.222,.058,.319,'#88aabf');
  }
  for(const roof of a.hangars){
    draw(roof,'#91a3b2','#667f93',Math.max(.5*px,1.5/m));
    if(res<12)for(let j=1;j<=4;j++){
      const u=w*.01*j;
      draw([shift(roof[0],u,6),shift(roof[3],u,-6)],null,'#c1cfd8',Math.max(.6*px,3/m));
    }
  }
  // Put a horizontal caption beyond the long side opposite the entrance.
  // Project its half-extents onto the edge normal, including on tilted sites.
  if(res>23)return a.position;
  const nx=Math.abs(r[0]-p[0])*m/h,ny=Math.abs(r[1]-p[1])*m/h;
  const gap=(9+nx*9*Array.from(a.name).length+ny*12)*res;
  return shift(a.position,0,-h/2-gap);
}
