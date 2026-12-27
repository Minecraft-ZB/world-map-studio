import { useMemo,useRef,useState } from 'react';
import { ArrowRight, Layers3, Plane, RotateCcw } from 'lucide-react';
import type { StreetLayoutScene } from '../../schema';
import { pointInPolygon } from '../../engine/geometry';
import { cityAtPhase,spatialDecks,type CityPhase } from '../../engine/world/structure';
import { drawSection,type PickArea } from '../../renderer/city/deckSection';
import { SurveyCanvas } from './SurveyCanvas';

export function DeckExplorer({layers,active,enter,fly}:{
  layers:Record<string,StreetLayoutScene>;active:string;enter:(id:string)=>void;fly?:(()=>void);
}){
  const [phase,setPhase]=useState<CityPhase>('aloft');
  const [focus,select]=useState(active);
  const [spread,apart]=useState(100);
  const [angle,turn]=useState(-9);
  const [height,lift]=useState(100);
  const picks=useRef<PickArea[]>([]);
  const survey=useMemo(()=>spatialDecks(layers),[layers]);
  const decks=useMemo(()=>spatialDecks(Object.fromEntries(Object.entries(layers).map(([id,l])=>[id,cityAtPhase(l,phase,height/100)]))),[layers,phase,height]);
  if(!decks.length)return <p>当前楼层没有可绘制的边界。</p>;
  const selected=decks.find(d=>d.id===focus)??decks[0];
  const primary=decks[0],initial=layers[primary.id],sky=initial.island;
  const stages=!!(initial.structure&&sky?.ruined);
  const rupture=stages&&sky.disaster==='rupture';
  const total=decks.reduce((n,d)=>n+(d.layout.structure?.initialBuildings??0),0);
  const ruined=decks.reduce((n,d)=>n+(d.layout.structure?.destroyed??0),0);
  const spans=decks.reduce((n,d)=>n+(d.layout.structure?.lostSpanCount??d.layout.structure?.lost.filter(r=>r.elevated).length??0),0);
  const detached=primary.bodies.length-1;
  const captions:Record<CityPhase,string>={whole:'完整城市',broken:sky?.disaster==='rupture'?'自毁断裂':'荒废坍塌',aloft:'升空现状'};
  const fmt=(n:number)=>n.toLocaleString('zh-CN',{maximumFractionDigits:2});
  const hasShaft=decks.some(d=>d.layout.verticalLinks?.length);
  return <>
    <div className="sv-drawing">
      <div className="sv-bar">
        {stages?<div className="sv-stages">{(['whole','broken','aloft'] as const).map((id,i)=>
          <button key={id} aria-pressed={phase===id} onClick={()=>{setPhase(id);lift(id==='aloft'?100:0);}}><span>0{i+1}</span> {captions[id]}</button>)}</div>:
          <strong><Layers3 size={17}/> {decks.length} 层空间关系</strong>}
        {total>0&&<span className="sv-numbers">{fmt(total)} 处建筑基址 · {fmt(ruined)} 处倒塌{phase!=='whole'&&spans?' · '+spans+' 座断桥':''}</span>}
      </div>
      <SurveyCanvas label="城市立体分层图" paint={(ctx,w,h,camera)=>{
        picks.current=drawSection(ctx,w,h,decks,selected.id,spread/100,angle*Math.PI/180,camera,survey);
      }} pick={p=>{
        const deck=[...picks.current].reverse().find(a=>pointInPolygon(p,a.rim));
        if(deck)select(deck.id);
      }}>
        <div className="sv-key">{hasShaft&&<span><i/> 升降井</span>}{rupture&&ruined>0&&<span><i/> 断裂带</span>}<span>纵向夸张示意</span></div>
      </SurveyCanvas>
      <div className="sv-controls">
        {stages&&<label>升空<input aria-label="升空进度" type="range" min="0" max="100" value={height}
          onChange={e=>{lift(+e.target.value);setPhase(+e.target.value?'aloft':'broken');}}/></label>}
        <label>层间距<input aria-label="层间距" type="range" min="0" max="100" value={spread} onChange={e=>apart(+e.target.value)}/></label>
        <label>旋转<input aria-label="旋转" type="range" min="-180" max="180" value={angle} onChange={e=>turn(+e.target.value)}/></label>
        <button aria-label="重置角度与层间距" onClick={()=>{apart(100);turn(-9);}}><RotateCcw size={15}/> <span>重置</span></button>
      </div>
    </div>
    <aside className="sv-side">
      <div className="sv-details">
        <div className="sv-kicker">空间结构 / {decks.length} 层</div>
        <h3>{sky?rupture&&height===0?'连片城区 · '+(detached+1)+' 块地基':detached?'主岛 ＋ '+detached+' 座卫星岛':'浮空主岛':'楼层关系'}</h3>
        {sky&&<p>主岛 {fmt(primary.areaKm2)} km² · {phase==='aloft'?'高度 '+fmt(primary.bodies[0].elevationM)+' m':'升空前'}</p>}
      </div>
      <div className="sv-levels">
        {[...decks].reverse().map(d=>
          <button key={d.id} aria-pressed={d.id===selected.id} onClick={()=>select(d.id)}>
            <b>{d.short}</b><span>{d.label}
            <small>{d===primary?'基准面':'+'+fmt(d.heightM-primary.heightM)+' m'} · {fmt(d.areaKm2)} km²</small>
            {d.layout.landmarks?.length?<small>{d.layout.landmarks.slice(0,2).map(l=>l.name).join(' / ')}</small>:null}</span>
          </button>)}
      </div>
      <div className="sv-hint">{phase==='whole'?'全城建筑与道路尚存。'+(rupture&&detached?'附岛与主岛相接。':''):phase==='broken'?(rupture?'裂缝切断道路，建筑原址保留。':'部分建筑坍塌，街道仍保留。')+'拖动升空滑杆查看变化。':sky?detached?'数字标出卫星岛。选一层查看对应地标，拉近层间距可对齐上下层。':'选一层查看地标，拉近层间距可对齐上下层。':'按共同平面坐标对齐楼层，层高为示意。'}
        {sky&&<small>层高、建筑、岛块分布与演变均为推演。{sky.groupSource?'岛群数量来自条目 '+sky.groupSource+'。':''}</small>}</div>
      <div className="sv-actions">
        <button className="sv-main" onClick={()=>enter(selected.id)}>进入 {selected.short} 现状平面 <ArrowRight size={16}/></button>
        {fly&&<button onClick={fly}><Plane size={16}/> 大地图试飞</button>}
      </div>
    </aside>
  </>;
}
