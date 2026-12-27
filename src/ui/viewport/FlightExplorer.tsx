import type {IslandSurveys} from '../../renderer/world/sky';
import { useEffect,useMemo,useRef,useState } from 'react';
import { Pause,Play,RotateCcw,Layers3 } from 'lucide-react';
import type { MapDocumentV1,RenderScene } from '../../schema';
import { buildRenderScene } from '../../engine/world/sceneBuilder';
import { flightChart,flightName,type FlightTarget } from '../../renderer/world/flight';
import { SurveyCanvas,type Paint } from './SurveyCanvas';

export function FlightExplorer({doc,scene,targets,initialSite,enter,surveys}:{
  doc:MapDocumentV1;scene?:RenderScene;targets:FlightTarget[];initialSite?:string;
  enter?:(siteId:string)=>void;surveys?:IslandSurveys;
}){
  const [siteId,setSite]=useState(initialSite);
  const target=targets.find(t=>t.site.id===siteId)??targets[0];
  const [playing,play]=useState(()=>!matchMedia('(prefers-reduced-motion: reduce)').matches);
  const [speed,setSpeed]=useState(1);
  const [trueScale,measure]=useState(false);
  const [error,fail]=useState('');
  const clock=useRef(0);
  const seek=useRef<HTMLInputElement>(null),meter=useRef<HTMLOutputElement>(null);
  const frame=useRef<((t:number)=>{offset:number;factor:number})|null>(null);
  const ground=useMemo(()=>scene??buildRenderScene(doc),[doc,scene]);
  const {site,carrier}=target;
  const info=site.extensions?.['wms.skySite'];
  const period=carrier.periodSeconds;
  const update=(t:number)=>{
    clock.current=t;
    if(seek.current)seek.current.value=String(t);
    if(!frame.current||!meter.current)return;
    try{
      const {offset,factor}=frame.current(t);
      meter.current.textContent='偏离原点 '+offset.toFixed(1)+' km　·　'+t.toFixed(1)+' s'+
        (factor>1.005?'　·　岛群示意 ×'+factor.toFixed(1):info?.areaKm2?'　·　按实尺':'');
    }catch(e){
      frame.current=null;fail(e instanceof Error?e.message:'无法试飞');play(false);
    }
  };
  const paint=useMemo<Paint>(()=>(ctx,w,h,camera,dpr)=>{
    frame.current=flightChart(ctx,w,h,camera,dpr,doc,ground,target,surveys,trueScale);
    update(clock.current);
    return ()=>{frame.current=null;};
  },[doc,ground,target,surveys,trueScale]);
  useEffect(()=>{
    if(!playing)return;
    let prev=performance.now(),request=0;
    const tick=(now:number)=>{
      if(now-prev>=30){
        update((clock.current+Math.min(now-prev,150)*speed/1000)%period);
        prev=now;
      }
      request=requestAnimationFrame(tick);
    };
    request=requestAnimationFrame(tick);
    return ()=>cancelAnimationFrame(request);
  },[period,speed,playing]);
  return <div className="sv-drawing sv-flight">
    <div className="sv-bar">
      {targets.length>1?<select aria-label="选择移动城市" value={site.id} onChange={e=>{clock.current=0;fail('');setSite(e.target.value);}}>
        {targets.map(t=><option key={t.site.id} value={t.site.id}>{flightName(t.site)}</option>)}</select>:
        <strong>{flightName(site)}</strong>}
      <span>{info?.altitudeM?'高度 '+info.altitudeM.toLocaleString()+' m　':''}{carrier.inferred?'航迹与速度为推演':'使用工程航迹'}</span>
      {typeof info?.areaKm2==='number'&&<button aria-pressed={trueScale} onClick={()=>measure(v=>!v)}>
        {trueScale?'放大岛群':'按实尺显示'}</button>}
      {enter&&<button onClick={()=>enter(site.id)}><Layers3 size={16}/> 查看分层</button>}
    </div>
    <SurveyCanvas key={site.id} paint={paint} label="大地图移动城市试飞">
      <div className="sv-flight-status"><output ref={meter}/>{error&&<span role="alert">{error}</span>}</div>
      <div className="sv-key"><span><i/> 试飞航迹</span><span><i/> 空中航线</span></div>
    </SurveyCanvas>
    <div className="sv-controls">
      <button className="sv-main" disabled={!!error} aria-label={playing?'暂停试飞':'开始试飞'} onClick={()=>play(!playing)}>
        {playing?<Pause size={16}/>:<Play size={16}/>}{playing?'暂停':'试飞'}</button>
      <input ref={seek} aria-label="试飞时间" type="range" min={0} max={period} step={.01} defaultValue={0}
        onChange={e=>{play(false);update(+e.target.value);}}/>
      <select aria-label="播放速度" value={speed} onChange={e=>setSpeed(+e.target.value)}>
        {[.5,1,2,5,10,30].map(k=><option key={k} value={k}>{k}×</option>)}</select>
      <button aria-label="返回原点" onClick={()=>{play(false);update(0);}}><RotateCcw size={16}/><span>回到原点</span></button>
    </div>
  </div>;
}
