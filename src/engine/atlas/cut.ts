import type { MapDocumentV1, RenderedRiver, Vec2 } from '../../schema';
import { deepClone } from '../utils';
import { getWindow } from './terrain';
import { CHANNEL_KEY, editedRivers, equalPoint, features, keyOf, layersOf, mainLayout,
  lookup, sameLine, setChannel, type GeoItem } from './features';

export type Fragment={points:Vec2[];widths?:number[]};

function record(doc:MapDocumentV1,host:GeoItem,parts:GeoItem[]){
  const bindings=getWindow(doc)?.bindings;
  if(!bindings)return;
  const k=keyOf(host);
  // Keep the link to the layout even after a successful sync and reload.
  const retired=bindings.retired??=[];
  if(!retired.some(i=>keyOf(i)===k))retired.push(deepClone(host));
  bindings.pinned=true;
  if(host.street&&doc.scaleKind!=='district')return;
  const cuts=bindings.cuts??=[];
  const old=cuts.find(c=>c.remaining.includes(k));
  if(old)old.remaining.splice(old.remaining.indexOf(k),1,...parts.map(keyOf));
  else{
    const before=lookup(bindings.checkpoint??bindings.original).get(k);
    if(before)cuts.push({before:deepClone(before),remaining:parts.map(keyOf)});
  }
}

export function protectedObject(doc:MapDocumentV1,item:GeoItem){
  const z=item.layer?doc.zLayers?.find(l=>l.id===item.layer):doc.layers;
  if(item.street||item.kind==='river')return false;
  return (item.kind==='town'?z?.settlements:z?.routes)?.some(r=>r.id===item.id&&r.locked);
}

/** Apply a validated split to a draft. Only a piece touching the original
 * endpoint keeps that town reference. No chord across the gap is created. */
export function writeFragments(doc:MapDocumentV1,item:GeoItem,pieces:Fragment[],channels:RenderedRiver[]){
  const {id,points,kind}=item;
  if(protectedObject(doc,item))throw Error(item.name+'已锁定');
  const z=item.layer?doc.zLayers?.find(l=>l.id===item.layer):doc.layers;
  const layout=item.layer?layersOf(doc)?.[item.layer]:mainLayout(doc);
  const ids=new Set(item.street?layout?.streets.map(s=>s.id):kind==='river'?
    [...channels,...editedRivers(doc,channels)].map(r=>r.id):z?.routes?.map(r=>r.id));
  let suffix=1;
  const parts=pieces.map(({points},i)=>{
    let part=id;
    if(i)do{part=id+'~cut'+suffix++;}while(ids.has(part));
    ids.add(part);
    return {...item,id:part,points};
  });
  if(item.street){
    if(!layout)throw Error('本层街道不存在');
    const copies=[layout];
    const alt=mainLayout(doc);
    if(alt&&alt!==layout&&item.layer===doc.view.activeZLayerId)copies.push(alt);
    for(const l of copies){
      l.streets=l.streets.flatMap(st=>{
        if(st.id!==id&&st.hostStreetId!==id)return [st];
        return parts.map((p,i)=>({...st,manual:true,id:st.id===id?p.id:st.id+'~'+i,
          hostStreetId:st.hostStreetId===id?p.id:st.hostStreetId,
          points:p.points,stops:st.stops?.filter(a=>p.points.some(b=>equalPoint(a,b)))}));
      });
    }
  }else if(kind==='town'){
    if(!z?.settlements)throw Error('地点已不存在');
    if((doc.verticalPortals??[]).some(p=>p.fromSettlementId===id||p.toSettlementId===id)
      ||doc.zLayers?.some(z=>z.platforms?.some(p=>p.settlementIds.includes(id)))
      ||doc.layers.realms?.some(a=>a.capitalId===id)||doc.layers.provinces?.some(a=>a.capitalId===id))
      throw Error('请先调整首府、平台或跨层连接，再移除该地点');
    if(z.routes?.some(r=>r.locked&&(r.fromId===id||r.toId===id)))throw Error('该地点关联了锁定线路');
    z.settlements=z.settlements.filter(a=>a.id!==id);
    for(const r of z.routes??[]){
      if(r.fromId===id)r.fromId=null;
      if(r.toId===id)r.toId=null;
    }
  }else if(kind==='river'){
    const r=channels.find(c=>c.id===id);
    if(!r)throw Error('没有找到对应河道');
    const data=doc.extensions[CHANNEL_KEY]??={};
    if(!doc.extensionsUsed.includes(CHANNEL_KEY))doc.extensionsUsed.push(CHANNEL_KEY);
    const removed=new Set<string>(Array.isArray(data.removed)?data.removed:[]);
    if(!parts.length)removed.add(id);
    data.removed=[...removed];
    parts.forEach((p,i)=>setChannel(doc,{...r,id:p.id,points:p.points,widths:pieces[i].widths!}));
    const t=getWindow(doc);
    if(t)for(const p of parts)(t.riverHosts??={})[p.id]=item.hostId??id;
  }else{
    if(!z?.routes)throw Error('没有找到对应线路');
    z.routes=z.routes.flatMap(r=>r.id!==id?[r]:parts.map(p=>{
      const route=deepClone(r);
      route.id=p.id;
      route.waypoints=p.points;
      route.source='edited';
      if(!equalPoint(p.points[0],points[0]))route.fromId=null;
      if(!equalPoint(p.points.at(-1)!,points.at(-1)!))route.toId=null;
      return route;
    }));
  }
  record(doc,item,parts);
  return parts;
}

export function cutFeature(doc:MapDocumentV1,item:GeoItem,edge:number){
  if(!getWindow(doc)?.bindings)throw Error('未找到初始坐标');
  const current=lookup(features(doc)).get(keyOf(item));
  if(!current||!sameLine(current.points,item.points))throw Error('对象已改变，请重新选择');
  const draft=deepClone(doc);
  const rivers=editedRivers(draft,getWindow(draft)!.rivers);
  const pts=current.points;
  const pieces:Fragment[]=[];
  if(item.kind!=='town'){
    if(!Number.isInteger(edge)||edge<0||edge>=pts.length-1)throw Error('请选中要删除的一段');
    const profile=item.kind==='river'?rivers.find(r=>r.id===item.id)?.widths:undefined;
    if(edge>0)pieces.push({points:deepClone(pts.slice(0,edge+1)),widths:profile?.slice(0,edge+1)});
    if(edge+2<pts.length)pieces.push({points:deepClone(pts.slice(edge+1)),widths:profile?.slice(edge+1)});
  }
  writeFragments(draft,current,pieces,rivers);
  return draft;
}
