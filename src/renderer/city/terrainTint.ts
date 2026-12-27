import type { ReliefGrid, Vec2 } from '../../schema';
import type { Brush } from './engraving';

const ramp=[
  [0,199,222,190],[240,211,227,195],[580,221,232,204],[960,199,216,181],
  [1650,191,209,178],[2280,211,216,191],[3020,232,228,210],[4000,246,247,239],
];
const rasters=new WeakMap<ReliefGrid,HTMLCanvasElement>();
/** Slope lighting from the same physical height grid as the point inspector.
 * The SVG fallback keeps the elevation bands as vector paths. */
export function terrainTint(draw:Brush,g:ReliefGrid,meters:number,ctx?:CanvasRenderingContext2D){
  const {nx,ny,width,height,heights:z}=g,row=nx+1;
  const dx=width/nx,dy=height/ny;
  let tile=ctx?rasters.get(g):undefined;
  if(!tile){
    const groups=new Map<string,Vec2[]>();
    const canvas=ctx&&typeof document!=='undefined'?document.createElement('canvas'):undefined;
    if(canvas){canvas.width=nx;canvas.height=ny;}
    const surface=canvas?.getContext('2d');
    const image=surface?.createImageData(nx,ny);
    for(let j=0;j<ny;j++)for(let i=0;i<nx;i++){
      const k=j*row+i,a=z[k],b=z[k+1],c=z[k+row],d=z[k+row+1],m=(a+b+c+d)/4;
      if(!m)continue;
      const slope=((b+d-a-c)/dx+(c+d-a-b)/dy)/(2*meters);
      const lit=25*Math.tanh(slope*3);
      const t=Math.max(1,ramp.findIndex(stop=>stop[0]>=m));
      const level=m>4000?ramp.length-1:t,low=ramp[level-1],high=ramp[level];
      const mix=Math.min(1,(m-low[0])/(high[0]-low[0]));
      const rgb=[1,2,3].map(n=>Math.min(255,Math.round(low[n]+(high[n]-low[n])*mix+lit)));
      if(image)image.data.set([...rgb,255],(j*nx+i)*4);
      else{
        const color='rgb('+rgb.map(v=>Math.min(255,Math.round(v/5)*5)).join(',')+')';
        const lines=groups.get(color)??[];
        lines.push([i*dx,(j+.5)*dy],[(i+1)*dx,(j+.5)*dy]);groups.set(color,lines);
      }
    }
    if(canvas&&surface&&image){
      surface.putImageData(image,0,0);tile=canvas;rasters.set(g,tile);
    }else for(const [color,lines] of groups)draw(lines,null,color,dy+.4,true);
  }
  if(tile&&ctx){
    ctx.save();ctx.imageSmoothingEnabled=true;ctx.imageSmoothingQuality='high';
    ctx.drawImage(tile,0,0,width,height);ctx.restore();
  }
}
