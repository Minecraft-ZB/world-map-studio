import { useMemo,useState,type PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { Trash2,Undo2,Check,MapPin,MoveUpRight,PenLine,Route,TrainFront,Waves,X } from 'lucide-react';
import type { Vec2 } from '../../schema';
import type { UseMapStudioReturn } from '../../state';
import { features,keyOf,pending,sameLine,type GeoItem } from '../../engine/atlas/features';
import { getWindow } from '../../engine/atlas/terrain';
import { screenToWorld,worldToScreen } from '../../renderer/viewport';

const options=[
  ['road','道路',Route,'#a0511d'],['railway','铁路',TrainFront,'#51407e'],
  ['river','河流',Waves,'#0577a6'],['town','城镇',MapPin,'#a42f38']
] as const;
type Props={studio:UseMapStudioReturn};
export function AtlasEditor({studio}:Props){
  const [host,setHost]=useState<Element|null>(null);
  const doc=studio.document;
  const count=useMemo(()=>pending(doc).length,[doc]);
  return <>
    <button type="button" aria-label="编辑与同步" aria-expanded={!!host} onClick={e=>setHost(host?null:e.currentTarget.closest('[data-map-viewport]'))}
      title="拖动控制点，将位置变动同步到上一级" className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--wms-border)] px-2 py-1.5 text-xs font-semibold hover:bg-[var(--wms-accent)]/10">
      <PenLine size={14}/><span className="hidden sm:inline">编辑与同步</span>
      {count>0&&<span className="rounded-full bg-[var(--wms-accent)] px-1.5 text-white">{count}</span>}
    </button>
    {host&&createPortal(<EditorPanel studio={studio} count={count} close={()=>setHost(null)}/>,host)}
  </>;
}

type Drag={index:number;origin:Vec2[];points:Vec2[]};
function EditorPanel({studio,count,close}:Props&{count:number;close:()=>void}){
  const {scene,document:doc,viewport,activeZLayerId}=studio;
  const [kind,choose]=useState<GeoItem['kind']>('road');
  const [edge,setEdge]=useState<number|null>(null);
  const [selected,select]=useState('');
  const [message,report]=useState('');
  const [drag,setDrag]=useState<Drag|null>(null);
  const items=useMemo(()=>features(doc).filter(a=>!a.street||!a.layer||a.layer===activeZLayerId),[doc,activeZLayerId]);
  const list=items.filter(a=>a.kind===kind);
  const active=list.find(s=>keyOf(s)===selected)??list[0];
  const current=drag?.points??active?.points??[];
  const cutting=edge!==null&&!!active&&edge<Math.max(1,current.length-1);
  const legacy=getWindow(doc)?.bindings?.legacy;
  const cuts=getWindow(doc)?.bindings?.cuts?.length??0;
  const screen=(v:Vec2)=>worldToScreen(v,viewport);
  const bounds=doc.coordinateSystem;
  const color=options.find(a=>a[0]===kind)![3];
  const pick=(v:string)=>{setEdge(null);report('');setDrag(null);select(v);};
  const click=(e:PointerEvent<SVGCircleElement>,index:number,add:boolean)=>{
    e.stopPropagation();e.preventDefault();
    e.currentTarget.ownerSVGElement?.setPointerCapture(e.pointerId);
    const points=active.points.slice();
    if(add){
      const [x,y]=points[index-1],[a,b]=points[index];
      points.splice(index,0,[(x+a)/2,(y+b)/2]);
    }
    setDrag({index,points,origin:active.points});
    report('');
  };
  const move=(e:PointerEvent<SVGSVGElement>)=>{
    if(!drag)return;
    e.stopPropagation();
    const box=e.currentTarget.getBoundingClientRect();
    const [x,y]=screenToWorld([e.clientX-box.left,e.clientY-box.top],viewport);
    const points=drag.points.slice();
    points[drag.index]=[Math.max(0,Math.min(bounds.width,x)),Math.max(0,Math.min(bounds.height,y))];
    setDrag({...drag,points});
  };
  const label=(r:GeoItem,i:number)=>r.name+' · '+(i+1);
  const fixed=(i:number,p:Vec2)=>{
    if(kind==='town'||(i!==0&&i!==current.length-1))return false;
    if(p[0]<1e-5||p[1]<1e-5||p[0]>scene.width-1e-5||p[1]>scene.height-1e-5)return true;
    if(kind==='river')return false;
    const route=doc.layers.routes.find(r=>r.id===active.id);
    return !!(i?route?.toId:route?.fromId);
  };
  return <>
    <svg className="pointer-events-none absolute inset-0 z-[15] h-full w-full touch-none" aria-label="地理控制点"
      onPointerMove={move} onPointerUp={e=>{
        if(!drag)return;
        e.stopPropagation();
        if(!sameLine(drag.origin,drag.points))studio.editAtlasFeature(active,drag.points);
        setDrag(null);
      }} onPointerCancel={()=>setDrag(null)}
      onDoubleClick={e=>e.stopPropagation()}>
      {list.map(r=>{
        const pts=(r===active?current:r.points).map(screen);
        const common={onPointerDown:(e:PointerEvent)=>{e.stopPropagation();pick(keyOf(r));},stroke:color};
        if(kind==='town')return r===active?null:<circle key={keyOf(r)} {...common} cx={pts[0][0]} cy={pts[0][1]}
          r={7} fill="white" strokeWidth={2} className="pointer-events-auto cursor-pointer"><title>{r.name}</title></circle>;
        return <polyline key={keyOf(r)} {...common} points={pts.join(' ')} fill="none" strokeLinecap="round" strokeLinejoin="round"
          strokeOpacity={r===active?1:.42} strokeWidth={r===active?4:5} className="pointer-events-auto cursor-pointer"><title>{r.name}</title></polyline>;
      })}
      {cutting&&kind!=='town'&&current.slice(1).map((q,i)=>
        <polyline key={'gap'+i} points={[screen(current[i]),screen(q)].join(' ')}
          fill="none" stroke={i===edge?'#d32631':'transparent'} strokeLinecap="round"
          strokeWidth={i===edge?7:14} className="pointer-events-auto cursor-crosshair"
          onPointerDown={e=>{e.stopPropagation();setEdge(i);}}><title>第 {i+1} 段</title></polyline>)}
      {(!cutting||kind==='town')&&current.map((p,i)=>{
        const [x,y]=screen(p),[a,b]=i?screen(current[i-1]):[x,y];
        const locked=fixed(i,p);
        return <g key={i}>
          {!drag&&Math.hypot(x-a,y-b)>32&&<circle cx={(a+x)/2} cy={(b+y)/2} r={5} stroke="white" strokeWidth={1.8}
            fill={color} data-add={i} className="pointer-events-auto cursor-copy" onPointerDown={e=>click(e,i,true)}><title>拖动可增加拐点</title></circle>}
          <circle cx={x} cy={y} r={locked?4:kind==='town'?10:6} fill={locked?color:'white'} stroke={locked?'white':color}
            strokeWidth={2.5} className={locked?'':'pointer-events-auto cursor-grab'} data-handle={locked?undefined:i}
            onPointerDown={e=>{if(!locked)click(e,i,false);}}>
            <title>{locked?'图边接点或城镇端点已锁定':active.name+' · 拖动修改位置'}</title></circle>
        </g>;
      })}
    </svg>
    <section className="wms-glass-elevated pointer-events-auto absolute top-[146px] left-1/2 z-[32] w-[min(386px,calc(100vw-24px))] -translate-x-1/2 rounded-2xl border border-[var(--wms-border-strong)] p-2.5 text-xs text-[var(--wms-text)] shadow-lg sm:top-[153px]"
      aria-label="位置编辑" onPointerDown={e=>e.stopPropagation()} onDoubleClick={e=>e.stopPropagation()}>
      <div className="flex items-center justify-between">
        {options.map(([k,name,Icon])=><button key={k} onClick={()=>{choose(k);pick('');}} aria-pressed={k===kind}
          className="inline-flex items-center gap-1 rounded-full px-2 py-1.5 font-semibold aria-pressed:bg-[var(--wms-accent)] aria-pressed:text-white">
          <Icon size={14}/>{name}</button>)}
        <button className="p-1" title="收起位置编辑" onClick={close}><X size={16}/></button>
      </div>
      <div className="my-2 flex items-center gap-2">
        <select className="min-w-0 flex-1 rounded-lg border border-[var(--wms-border-strong)] bg-[var(--wms-bg)] p-2"
          aria-label="选择要调整的对象" value={active?keyOf(active):''} onChange={e=>pick(e.target.value)}>
          {list.length?list.map((a,i)=><option key={keyOf(a)} value={keyOf(a)}>{label(a,i)}</option>):<option value="">范围内没有此类对象</option>}
        </select>
        <button className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--wms-accent)] px-3 py-2 font-semibold text-white disabled:opacity-45"
          disabled={!count||!!drag||cutting} onClick={()=>report(studio.syncAtlasParent())}>
          {count?<MoveUpRight size={14}/>:<Check size={14}/>}同步上级{count?' · '+count:''}
        </button>
      </div>
      <div className="mb-1 flex items-center gap-1.5 border-t border-[var(--wms-border)] pt-2">
        {cutting?<>{kind!=='town'?<select aria-label="要移除的路段" value={edge} onChange={e=>setEdge(Number(e.target.value))}
          className="min-w-0 flex-1 rounded-lg bg-transparent p-1">
          {current.slice(1).map((_,i)=><option key={i} value={i}>第 {i+1} 段 / 共 {current.length-1} 段</option>)}
        </select>:<span className="min-w-0 flex-1 truncate">{active.name}</span>}
        <button className="rounded-full bg-red-700 px-3 py-1.5 text-white" onClick={()=>{
          const result=studio.cutAtlasFeature(active,edge);pick('');report(result);
        }}>{kind==='town'?'确认删除地点':'删除红色段'}</button>
        <button className="p-1" onClick={()=>setEdge(null)}>取消</button></>:<>
        <button className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-red-700 disabled:opacity-40"
          disabled={!active||!!drag} onClick={()=>{setEdge(0);report('');}}><Trash2 size={13}/>{kind==='town'?'删除地点':'分段删除'}</button>
        <span className="flex-1 text-center opacity-80">{cuts?'含 '+cuts+' 项删除':legacy?'旧图已接续':''}</span>
        <button className="inline-flex items-center gap-1 rounded-full px-2 py-1 disabled:opacity-40"
          disabled={!studio.canUndo||!!drag} onClick={()=>{pick('');studio.undo();}}><Undo2 size={14}/>撤销上一步</button></>}
      </div>
      <p role="status" className="px-1 leading-5">{cutting?(kind==='town'?'保留道路，解除与此地点的连接。':'点线上任一段选中。要缩短范围，可先拖中点加两个拐点。'):message||(kind==='town'?'选中地点后拖动白点，连接的线路会跟随。':'拖白点调整位置，拖彩色中点加拐点。图边接点锁定。')}</p>
    </section>
  </>;
}
