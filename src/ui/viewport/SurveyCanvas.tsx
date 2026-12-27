import { useLayoutEffect, useRef, useState } from 'react';
import { LocateFixed, Minus, Plus } from 'lucide-react';
import type { Vec2 } from '../../schema';
import { defaultCamera,type Camera } from '../../renderer/city/deckSection';

export type Paint=(ctx:CanvasRenderingContext2D,width:number,height:number,camera:Camera,dpr:number)=>void|(()=>void);

/** The survey has its own transient camera. Panning and playback must never
 * dirty the atlas or change the editor's current selection or zoom. */
export function SurveyCanvas({paint,pick,label,children}:{paint:Paint;pick?:(p:Vec2)=>void;label:string;children?:React.ReactNode}){
  const ref=useRef<HTMLCanvasElement>(null);
  const drag=useRef<{from:Vec2;camera:Camera}|null>(null);
  const [camera,set]=useState(defaultCamera);
  useLayoutEffect(()=>{
    const canvas=ref.current!,ctx=canvas.getContext('2d')!;
    let dispose:void|(()=>void);
    const redraw=()=>{
      dispose?.();
      const w=canvas.clientWidth,h=canvas.clientHeight;
      if(!w||!h)return;
      const dpr=Math.min(devicePixelRatio||1,2);
      canvas.width=Math.round(w*dpr);canvas.height=Math.round(h*dpr);
      ctx.setTransform(dpr,0,0,dpr,0,0);
      dispose=paint(ctx,w,h,camera,dpr);
    };
    const observer=new ResizeObserver(redraw);
    observer.observe(canvas);
    return ()=>{observer.disconnect();dispose?.();};
  },[camera,paint]);
  const zoom=(factor:number,x=0,y=0)=>set(old=>{
    const next=Math.max(.5,Math.min(8,old.zoom*factor));
    return {x:x+(old.x-x)*next/old.zoom,y:y+(old.y-y)*next/old.zoom,zoom:next};
  });
  return <div className="sv-sheet">
    <canvas ref={ref} aria-label={label} onWheel={e=>{
      const r=e.currentTarget.getBoundingClientRect();
      zoom(e.deltaY>0?.88:1/.88,e.clientX-r.left-r.width/2,e.clientY-r.top-r.height/2);
    }} onPointerDown={e=>{
      e.currentTarget.setPointerCapture(e.pointerId);
      drag.current={from:[e.clientX,e.clientY],camera};
    }} onPointerMove={e=>{
      const d=drag.current;
      if(d&&Math.hypot(e.clientX-d.from[0],e.clientY-d.from[1])>3)
        set({...d.camera,x:d.camera.x+e.clientX-d.from[0],y:d.camera.y+e.clientY-d.from[1]});
    }} onPointerCancel={()=>{drag.current=null;}} onPointerUp={e=>{
      const d=drag.current;
      if(d&&Math.hypot(e.clientX-d.from[0],e.clientY-d.from[1])<4){
        const r=e.currentTarget.getBoundingClientRect();
        pick?.([e.clientX-r.left,e.clientY-r.top]);
      }
      drag.current=null;
    }}/>
    {children}
    <div className="sv-zoom">
      <button aria-label="缩小视图" onClick={()=>zoom(.8)}><Minus size={16}/></button>
      <button aria-label="视图复位" onClick={()=>set(defaultCamera)}><LocateFixed size={16}/>{Math.round(camera.zoom*100)}%</button>
      <button aria-label="放大视图" onClick={()=>zoom(1.25)}><Plus size={16}/></button>
    </div>
  </div>;
}
