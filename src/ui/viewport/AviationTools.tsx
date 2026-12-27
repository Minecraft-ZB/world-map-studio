import { useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpRight, Plane, X } from 'lucide-react';
import type { AviationCommand,Vec2 } from '../../schema';
import type { UseMapStudioReturn } from '../../state';
import { focusBoundsInViewport } from '../../renderer/viewport';
import { bounds, meters } from '../../engine/atlas/frame';
import { getWindow } from '../../engine/atlas/terrain';
import { mainLayout } from '../../engine/atlas/features';
import { airHubs } from '../../engine/world/aviation';
import { dist } from '../../engine/geometry';

type Props={studio:UseMapStudioReturn};
const action='rounded-xl bg-[var(--wms-accent)] px-3 py-2 text-xs font-semibold text-white hover:brightness-110 disabled:opacity-50';
const row='flex w-full items-center justify-between gap-3 rounded-lg px-2 py-2 text-left hover:bg-[var(--wms-accent)]/10';
const picker='min-w-0 flex-1 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface)] px-2 py-1.5 text-[var(--wms-text)]';

export function AviationTools({studio}:Props){
  const [host,open]=useState<Element|null>(null);
  const {document:d,scene,activeNodeId,atlasManifest}=studio;
  const l=scene.streetLayout;
  const city=d.scaleKind==='settlement'&&l?.metropolis&&l.style==='modern_city'&&!getWindow(d)?.airborne;
  if(!city&&(l||activeNodeId!==atlasManifest.rootNodeId||!['modern','mixed'].includes(d.view.eraPreset??'')))return null;
  return <>
    <button type="button" aria-expanded={!!host} onClick={e=>open(host?null:e.currentTarget.closest('[data-map-viewport]'))}
      className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-1.5 font-semibold hover:bg-[var(--wms-accent)]/10">
      <Plane size={15}/>{city?l?.airports?.length?'查看机场':'规划机场':'航空网'}</button>
    {host&&createPortal(<AirPanel studio={studio} close={()=>open(null)}/>,host)}
  </>;
}

function AirPanel({studio,close}:Props&{close:()=>void}){
  const {document:d,viewport,activeNodeId,atlasManifest:manifest,nodesById}=studio;
  const layout=mainLayout(d),fields=layout?.airports??[];
  const [count,choose]=useState('');
  const [strips,setStrips]=useState('');
  const [from,setFrom]=useState(''),[to,setTo]=useState('');
  const [message,report]=useState('');
  const cities=Object.values(manifest.nodes).filter(n=>n.scaleKind==='settlement'&&nodesById[n.nodeId]&&
    mainLayout(nodesById[n.nodeId])?.style==='modern_city');
  const hubs=layout?[]:airHubs(d,new Map(cities.map(c=>[c.nodeId,c.parentAnchorRef?.entityId??''])));
  const routes=d.layers.routes.filter(r=>r.kind==='air_lane');
  const fieldName=(hub:typeof hubs[number])=>hub.name.includes(hub.cityName)?hub.name:hub.cityName+' · '+hub.name;
  const origin=hubs.find(h=>h.id===from),destination=hubs.find(h=>h.id===to);
  function show(points:Vec2[],max=24){
    studio.setViewportDirect(focusBoundsInViewport(bounds(points),viewport.viewportWidth,viewport.viewportHeight,max,
      Math.min(144,viewport.viewportHeight*.2)));
    close();
  }
  function apply(direct=false){
    const id='civil-'+Date.now().toString(36);
    const cmd:AviationCommand={id,mapId:d.meta.id};
    if(direct&&origin&&destination){
      cmd.cities=[];
      cmd.routes=[{id:'flight-'+id,name:(origin.cityName+' — '+destination.cityName).slice(0,80),fromId:from,toId:to}];
    }else if(layout&&strips){
      cmd.cities=[{nodeId:activeNodeId,airports:[{id:'site',runways:Number(strips)}]}];
    }else if(layout&&count)cmd.cities=[{nodeId:activeNodeId,count:Number(count)}];
    const res=studio.planAviation(cmd),details=res.report;
    if(!res.applied||!details){
      report(res.conflict?.reason??details?.cities.find(c=>c.reason)?.reason??'暂时没有需要补充的航线');
      return;
    }
    const added=details.airports.filter(a=>a.nodeId&&a.id.startsWith('plan:'+a.nodeId+':'+id+':')).length;
    const notes=details.cities.filter(c=>c.reason&&c.target>0)
      .map(c=>manifest.nodes[c.nodeId].title+' · '+c.reason);
    const summary=[added&&added+' 座机场',details.routes.length&&details.routes.length+' 条航线'].filter(Boolean).join('、');
    report('新增 '+summary+(details.affectedNodes.length>1?'，联动 '+details.affectedNodes.length+' 张图':'')+
      '。可整批撤销。'+notes.join('。'));
    setFrom('');setTo('');choose('');setStrips('');
  }
  return <section role="dialog" aria-label="民航规划" onPointerDown={e=>e.stopPropagation()}
    onDoubleClick={e=>e.stopPropagation()} onWheel={e=>e.stopPropagation()}
    className="wms-glass-elevated pointer-events-auto absolute top-[148px] left-1/2 z-[32] max-h-[calc(100%-216px)] w-[min(360px,calc(100vw-24px))] -translate-x-1/2 overflow-y-auto overscroll-contain rounded-2xl border border-[var(--wms-border-strong)] p-3 text-xs text-[var(--wms-text)] shadow-lg">
    <div className="mb-2 flex items-center justify-between pl-1">
      <strong className="text-sm">{layout?'机场布局':hubs.length+' 座机场 · '+routes.length+' 条航线'}</strong>
      <button type="button" onClick={close} className="rounded-full p-1" aria-label="关闭民航规划"><X size={16}/></button>
    </div>
    {layout?<>{fields.map(f=><button key={f.planId} className={row} onClick={()=>show(f.site)}>
      <span>{f.name}</span><span className="shrink-0">{f.runways?.length??1} 条跑道 · {f.stands.length} 个机位 ↗</span>
    </button>)}
      <p className="my-2 px-1 leading-5 text-[var(--wms-text-muted)]">按客流和可用平地选址。保留已有机场、干道和手动编辑，可连通其他城市。</p>
      <div className="mb-2 flex gap-2"><select className={picker} aria-label="机场总数" value={count} onChange={e=>{choose(e.target.value);setStrips('')}}>
        <option value="">按需求决定数量</option>
        {[1,2,3,4].filter(n=>n>fields.length).map(n=><option key={n} value={n}>全市共 {n} 座机场</option>)}
      </select>
      {Number(count)===fields.length+1&&<select className={picker} aria-label="新机场跑道数" value={strips} onChange={e=>setStrips(e.target.value)}>
        <option value="">按需求配置跑道</option>
        {[1,2,3,4].map(n=><option key={n} value={n}>{n} 条跑道</option>)}
      </select>}</div>
      <button className={action+' w-full'} onClick={()=>apply()}>规划机场与航线</button>
      {manifest.rootNodeId!==activeNodeId&&<button className={row} onClick={()=>studio.navigateToAtlasNode(manifest.rootNodeId)}>世界航空网<ArrowUpRight size={15}/></button>}
    </>:<>
      <div className="mb-2 flex items-center gap-2 pl-1"><span className="flex-1 leading-5 text-[var(--wms-text-muted)]">{cities.length?'已展开 '+cities.length+' 座现代城市，可补充机场与航线。':'可连接已有机场。展开城市详图后，还可规划跑道和机位。'}</span>
        <button className={action} onClick={()=>apply()}>按需求规划</button></div>
      {hubs.length>1&&<div className="mb-2 flex gap-1.5">{[from,to].map((id,i)=><select key={i} className={picker}
        aria-label={i?'到达机场':'出发机场'} value={id} onChange={e=>{if(i)setTo(e.target.value);else{setFrom(e.target.value);setTo('')}}}>
        <option value="">{i?'到达机场':'出发机场'}</option>
        {hubs.filter(h=>!i||h.cityId!==origin?.cityId).map(h=><option key={h.id} value={h.id}>{fieldName(h)}</option>)}
      </select>)}<button className={action} disabled={!origin||!destination} onClick={()=>apply(true)}>直飞</button></div>}
    </>}
    {message&&<div role="status" className="my-2 rounded-lg bg-[var(--wms-accent-soft)] px-2 py-1.5 leading-5">{message}</div>}
    {!layout&&<>
      {routes.map(r=><button key={r.id} title={r.summary} className={row}
        onClick={()=>{studio.setSelection({layer:'routes',entityId:r.id});show(r.waypoints,6)}}>
        <span>{r.name}</span><span className="shrink-0 tabular-nums">{Math.round(dist(r.waypoints[0],r.waypoints.at(-1)!)*meters(d)/1000)} km ↗</span></button>)}
      <div className="mt-1 border-t border-[var(--wms-border)] pt-1">{hubs.map(h=><button key={h.id} className={row}
        onClick={()=>show([h.position],6)}><span>{fieldName(h)}</span><span className="shrink-0">{h.runways} 条跑道 ↗</span></button>)}</div>
    </>}
  </section>;
}
