import type { CityPhase } from '../../engine/world/structure';
import type { IslandSurveys } from '../../renderer/world/sky';
import { useLayoutEffect,useMemo,useRef,useState } from 'react';
import { createPortal } from 'react-dom';
import { Layers3,Plane,X } from 'lucide-react';
import type { UseMapStudioReturn } from '../../state';
import { withFlightPlans } from '../../engine/world/platforms';
import { flightTargets } from '../../renderer/world/flight';
import { FlightExplorer } from './FlightExplorer';
import { DeckExplorer } from './DeckExplorer';
import './spatial.css';

type Tool='decks'|'flight';

export function SpatialTools({studio,phase,compare,surveys}:{
  studio:UseMapStudioReturn;phase:CityPhase;compare:(p:CityPhase)=>void;surveys:IslandSurveys
}){
  const {scene,atlasManifest,activeNodeId,nodesById,activeZLayerId}=studio;
  const [mode,show]=useState<Tool|null>(null);
  const dialog=useRef<HTMLDialogElement>(null);
  const current=atlasManifest.nodes[activeNodeId];
  const parent=current?.parentNodeId;
  const id=current?.parentAnchorRef?.entityId;
  const owner=scene.streetLayout&&parent?nodesById[parent]:studio.document;
  const world=useMemo(()=>owner&&withFlightPlans(owner),[owner]);
  const targets=useMemo(()=>world?flightTargets(world):[],[world]);
  const layers=scene.streetLayoutsByLayer;
  const hasLayers=!!(layers&&Object.keys(layers).length>1&&scene.streetLayout);
  const canFly=scene.streetLayout?targets.some(t=>t.site.id===id):targets.length>0;
  const open=!!mode;
  useLayoutEffect(()=>{
    if(!open)return;
    const el=dialog.current;
    el?.showModal();
    return ()=>el?.close();
  },[open]);
  const city=scene.streetLayout;
  const history=!!(city?.island?.ruined&&city.structure);
  const detached=!!city?.structure?.abutments?.length;
  if(!hasLayers&&!canFly&&!history)return null;
  const label=hasLayers?'立体分层':'大地图试飞';
  const title=scene.streetLayout?.island?.alias||studio.document.meta.title;
  const children=Object.values(atlasManifest.nodes).filter(n=>n.parentNodeId===(scene.streetLayout?parent:activeNodeId)&&
    n.parentAnchorRef&&nodesById[n.nodeId]&&targets.some(t=>t.site.id===n.parentAnchorRef?.entityId));
  return <>
    {history&&<div className="sv-plan-stages" aria-label="俯视图演变对照">
      <div>{(['whole','broken','aloft'] as const).map((value,i)=>
        <button key={value} aria-pressed={phase===value} onClick={()=>compare(value)}>
          {['完整城市',city?.island?.disaster==='rupture'?'自毁断裂':'荒废坍塌','升空现状'][i]}
        </button>)}</div>
      <small>{phase==='aloft'&&detached?'┅ 断桥原线　·　城区用途为推演':
        phase==='aloft'?'城区用途为推演':'历史推演　·　导出仍为升空现状'}</small>
    </div>}
    {canFly&&hasLayers&&<button className="sv-open sv-launch" onClick={()=>show('flight')}><Plane size={16}/>大地图试飞</button>}
    {(hasLayers||canFly)&&<button className="sv-open" aria-label={label} onClick={()=>show(hasLayers?'decks':'flight')}>
      {hasLayers?<Layers3 size={17}/>:<Plane size={17}/>}{label}
    </button>}
    {mode&&createPortal(<dialog className="sv-dialog" ref={dialog} aria-label={mode==='decks'?'城市分层总览':'大地图试飞'}
      onCancel={e=>{e.preventDefault();show(null);}} onKeyDown={e=>e.stopPropagation()}>
      <header>
        {mode==='decks'?<Layers3/>:<Plane/>}
        <h2>{mode==='decks'?title+' · 立体分层':'大地图试飞'}</h2>
        <span>{mode==='decks'?'分层测绘':'临时播放，不改原坐标'}</span>
        {mode==='flight'&&hasLayers&&<button onClick={()=>show('decks')}>返回分层</button>}
        <button aria-label="关闭视图" onClick={()=>show(null)}><X size={20}/></button>
      </header>
      <section>
        {mode==='decks'&&layers&&<DeckExplorer layers={layers} active={activeZLayerId??''}
          enter={layer=>{studio.setActiveZLayer(layer);compare('aloft');show(null);}} fly={canFly?()=>show('flight'):undefined}/>}
        {mode==='flight'&&world&&canFly&&<FlightExplorer surveys={surveys} doc={world} scene={scene.streetLayout?undefined:scene} targets={targets} initialSite={id}
          enter={!hasLayers&&children.length===targets.length?site=>{
            const node=children.find(n=>n.parentAnchorRef?.entityId===site);
            if(node){studio.navigateToAtlasNode(node.nodeId);show('decks');}
          }:undefined}/>}
      </section>
    </dialog>,document.body)}
  </>;
}
