import { useMemo } from 'react';
import { AviationTools } from './AviationTools';
import { AtlasEditor } from './AtlasEditor';
import { SETTLEMENT_KIND_LABELS } from '../labelsZh';
import { ArrowDownRight, ChevronDown, LandPlot, Scan, Waypoints } from 'lucide-react';
import { viewportTransformToState } from '../../renderer/viewport';
import type { SettlementEntity, Vec2 } from '../../schema';
import type { UseMapStudioReturn } from '../../state';
import { meters } from '../../engine/atlas/frame';
import { getWindow } from '../../engine/atlas/terrain';

const distance = (a: Vec2, b: Vec2) => Math.hypot(a[0]-b[0], a[1]-b[1]);

/** Point gestures and the keyboard-accessible toolbar share the same atlas path. */
export function openAtlasWindow(studio: UseMapStudioReturn, point: Vec2, focus?: SettlementEntity) {
  const { scene, atlasManifest, activeNodeId, activeZLayerId, document: doc } = studio;
  const ward = !!scene.streetLayout;
  const scaleKind = ward ? 'district' : 'region';
  if (ward ? doc.scaleKind!=='settlement' : (doc.scaleKind??'world')!=='world') return;
  const position: Vec2 = [Math.max(0,Math.min(scene.width,point[0])),Math.max(0,Math.min(scene.height,point[1]))];
  const entityId = !ward && focus ? 'area-'+focus.id :
    [scaleKind,activeZLayerId,...position.map(Math.round)].join('-');
  const existing = Object.values(atlasManifest.nodes).find(n => {
    if(n.parentNodeId!==activeNodeId || n.scaleKind!==scaleKind || !n.parentAnchorRef) return false;
    const old = studio.nodesById[n.nodeId];
    return n.parentAnchorRef.entityId===entityId ||
      (!focus && !n.parentAnchorRef.focusSettlementId && old && getWindow(old)?.frame.layer===activeZLayerId && distance(n.parentAnchorRef.position,position)<4);
  });
  if(existing) return studio.enterChildNode(existing.nodeId);
  const title = ward ? doc.meta.title.replace(/街道图$| · 城市$/,'')+' · 街区' :
    focus ? focus.name+'周边' : '区域地图';
  void studio.createAndEnterChildNode({layer:'regions',entityId,position,focusSettlementId:focus?.id},{title,scaleKind,generatorId:'atlas-window'});
}

export function enterAtlasTown(studio:UseMapStudioReturn, town:SettlementEntity) {
  const child=studio.getChildNodeForEntity(town.id,'settlements');
  if(child) return studio.enterChildNode(child.nodeId);
  void studio.createAndEnterChildNode({entityId:town.id,layer:'settlements',position:town.position},
    {title:town.name+'街道图',scaleKind:'settlement',generatorId:'settlement-street'});
}

const button = 'inline-flex shrink-0 items-center gap-1.5 rounded-full bg-[var(--wms-accent)] px-3 py-1.5 font-semibold text-white hover:brightness-110';
function TownPicker({ towns, airborne, regional, onSelect }: {
  towns: SettlementEntity[];
  airborne: ReadonlySet<string>;
  regional: boolean;
  onSelect: (town: SettlementEntity) => void;
}) {
  const prompt = regional ? '选择区域内地点' : '选择世界地点查看周边';
  return <label className="relative inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-1.5 hover:bg-[var(--wms-accent)]/10 focus-within:ring-1" title={prompt}>
    <Waypoints size={15}/>{regional ? towns.length + ' 个地点' : '选城看周边'}<ChevronDown size={13}/>
    <select className="absolute inset-0 w-full cursor-pointer opacity-0" aria-label={prompt}
      value="" onChange={e => {
        const town = towns.find(t => t.id === e.target.value);
        if (town) onSelect(town);
      }}>
      <option value="" disabled>{regional ? '选择地点进入详图' : prompt}</option>
      {towns.map(t => {
        const sky = t.extensions?.['wms.skySite'];
        const alias = typeof sky?.alias === 'string' && sky.alias !== t.name ? sky.alias : '';
        return <option key={t.id} value={t.id}>
          {t.name}{alias && '（' + alias + '）'} · {airborne.has(t.id) ? '浮空岛' : SETTLEMENT_KIND_LABELS[t.kind]}
        </option>;
      })}
    </select>
  </label>;
}

export function AtlasWindows({studio}:{studio:UseMapStudioReturn}){
  return <>
    <AtlasJump studio={studio}/>
    <AviationTools key={studio.activeNodeId} studio={studio}/>
    {getWindow(studio.document)?.bindings&&<AtlasEditor key={studio.activeNodeId} studio={studio}/>}
  </>;
}
function AtlasJump({studio}:{studio:UseMapStudioReturn}){
  const {document:doc, viewport, selection, scene}=studio;
  const { towns, airborne } = useMemo(() => {
    const sky = (doc.zLayers ?? []).filter(z => z.kind === 'sky').flatMap(z => z.settlements ?? []);
    const list = [...doc.layers.settlements, ...sky];
    if (doc.scaleKind !== 'region') list.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    return { towns: list, airborne: new Set(sky.map(t => t.id)) };
  }, [doc.layers.settlements, doc.zLayers, doc.scaleKind]);
  const center=viewportTransformToState(viewport).center;
  const km=meters(doc)*scene.width/1000;
  const width=km<1?Math.round(km*1000)+' 米':Number(km.toFixed(1))+' 公里';
  if(doc.scaleKind==='district')return <span className="inline-flex items-center gap-1.5 px-2" title="街区保留上级地图的建筑与路网">
    <LandPlot size={15}/>街区 · 图宽 {width}</span>;
  if(scene.streetLayout){
    if(doc.scaleKind!=='settlement')return null;
    const core=scene.streetLayout.coreCenter;
    const atCore=core && distance(center,core)<Math.min(58,viewport.viewportHeight*.11/viewport.scale);
    return <><button type="button" className={button} title={atCore?'查看中心街区，也可以双击任一街道':'查看画面中心的街区，也可以双击街道'}
      onClick={()=>openAtlasWindow(studio,atCore ? core : center)}><LandPlot size={15}/>查看街区</button>
      </>;
  }
  const selected=selection?.layer==='settlements'?towns.find(s=>s.id===selection.entityId):undefined;
  if(doc.scaleKind==='region'){
    const nearby = towns.slice().sort((a,b)=>distance(a.position,center)-distance(b.position,center));
    const focus=studio.atlasManifest.nodes[studio.activeNodeId]?.parentAnchorRef?.focusSettlementId;
    const chosen=selected??towns.find(t=>t.id===focus)??nearby[0];
    return <>
      {chosen ? <TownPicker regional airborne={airborne} towns={nearby} onSelect={town=>enterAtlasTown(studio,town)}/>
        : <span className="px-2">范围内没有城镇</span>}
      <span className="mr-1.5 hidden border-l border-[var(--wms-border-strong)] pl-2 sm:inline">图宽 {width}</span>
      {chosen && <button type="button" onClick={()=>enterAtlasTown(studio,chosen)} className={button}
        title="进入选中的地点，优先保留从上级地图选定的城镇">
        <span className="max-w-[36vw] truncate">进入{chosen.name}</span><ArrowDownRight size={14}/></button>}
    </>;
  }
  return <>
    {towns.length > 0 && <TownPicker regional={false} airborne={airborne} towns={towns}
      onSelect={town=>openAtlasWindow(studio,town.position,town)}/>}
    <button type="button" className={button} onClick={()=>openAtlasWindow(studio,selected?.position??center,selected)}
      title="查看所选城镇周边或当前画面中心，也可以双击地图空白处"><Scan size={15}/>
      <span className="max-w-[39vw] truncate">{selected?selected.name+'周边':'查看这片区域'}</span></button>
  </>;
}
