import type { CustomGeographyExtension, MapDocumentV1, RenderedRiver, StreetLayoutScene, Vec2 } from '../../schema';
import { deepClone } from '../utils';
import { getWindow } from './terrain';

export const CHANNEL_KEY='wms.channelEdits';
export interface GeoItem {
  kind:'road'|'railway'|'river'|'town';
  id:string;
  name:string;
  layer?:string;
  hostId?:string;
  hostLayer?:string;
  street?:boolean;
  points:Vec2[];
}
export interface AtlasBindings {
  /** Original layout geometry stays immutable even after multiple upstream saves. */
  original:GeoItem[];
  checkpoint?:GeoItem[];
  pinned?:boolean;
  /** Only explicit removals carry deletion intent. Missing entries are never a command. */
  cuts?:{before:GeoItem;remaining:string[]}[];
  retired?:GeoItem[];
  legacy?:boolean;
}
export const keyOf=(r:GeoItem)=>JSON.stringify([r.layer??'',!!r.street,r.kind,r.id]);
export const equalPoint=(a:Vec2,b:Vec2)=>Math.hypot(a[0]-b[0],a[1]-b[1])<1e-5;
export const sameLine=(a:Vec2[],b:Vec2[])=>a.length===b.length&&a.every((p,i)=>equalPoint(p,b[i]));
export const lookup=(items:GeoItem[])=>new Map(items.map(r=>[keyOf(r),r]));
export const layersOf=(doc:MapDocumentV1)=>doc.extensions['wms.streetLayoutsByLayer'] as unknown as Record<string,StreetLayoutScene>|undefined;
export const mainLayout=(doc:MapDocumentV1)=>doc.extensions['wms.streetLayout'] as unknown as StreetLayoutScene|undefined;

export function interpolateWidths(values:number[],count:number){
  return Array.from({length:count},(_,i)=>{
    const t=i*(values.length-1)/Math.max(count-1,1),a=Math.floor(t);
    return (values[a]??1)*(1-t+a)+(values[a+1]??values[a]??1)*(t-a);
  });
}

/** Preserve width samples on unmodified vertices when inserting a bend. */
export function refitWidths(original:Vec2[],values:number[],points:Vec2[]){
  if(original.length!==values.length||points.length<=original.length)return interpolateWidths(values,points.length);
  const extra=points.length-original.length;
  let i=0,j=original.length;
  while(i<j&&equalPoint(original[i],points[i]))i++;
  while(j>i&&equalPoint(original[j-1],points[j-1+extra]))j--;
  const from=Math.max(i-1,0),to=Math.min(original.length,j+1);
  return [...values.slice(0,from),...interpolateWidths(values.slice(from,to),to-from+extra),...values.slice(to)];
}

/** River geometry belongs to the survey, not to the cached downhill solver.
 * Never mutate that cache, or a second map with the same seed will change. */
export function editedRivers(doc:MapDocumentV1,original:RenderedRiver[]):RenderedRiver[]{
  const t=getWindow(doc);
  if(t?.airborne)return [];
  const local=t?(doc.extensions['wms.geography'] as CustomGeographyExtension|undefined)?.rivers:undefined;
  const edits=doc.extensions[CHANNEL_KEY]?.lines as RenderedRiver[]|undefined;
  const removed=doc.extensions[CHANNEL_KEY]?.removed;
  if(!local?.length&&!Array.isArray(edits)&&!Array.isArray(removed))return original;
  const live=doc.extensions[CHANNEL_KEY]?.live;
  const allowed=Array.isArray(live)?new Set(live):null;
  if(allowed)for(const r of (doc.extensions['wms.geography'] as CustomGeographyExtension|undefined)?.rivers??[])allowed.add(r.id);
  const result=new Map(original.filter(r=>!allowed||allowed.has(r.id)).map(r=>[r.id,r]));
  for(const r of local??[]){
    const widths=interpolateWidths(result.get(r.id)?.widths??[r.width??1.5],r.points.length);
    result.set(r.id,{...r,widths,flow:result.get(r.id)?.flow??1});
  }
  if(Array.isArray(edits))for(const r of edits){
    if(r&&Array.isArray(r.points)&&r.points.length>=2&&Array.isArray(r.widths))result.set(r.id,r);
  }
  if(Array.isArray(removed))for(const id of removed)result.delete(id);
  return [...result.values()];
}

export function setChannel(doc:MapDocumentV1,river:RenderedRiver){
  const previous=doc.extensions[CHANNEL_KEY]?.lines as RenderedRiver[]|undefined;
  doc.extensions[CHANNEL_KEY]={...doc.extensions[CHANNEL_KEY],lines:[...(previous??[]).filter(r=>r.id!==river.id),river]};
  if(!doc.extensionsUsed.includes(CHANNEL_KEY))doc.extensionsUsed.push(CHANNEL_KEY);
}

export function features(doc:MapDocumentV1,rivers?:RenderedRiver[],includeStreets=doc.scaleKind==='district'){
  const t=getWindow(doc);
  const result:GeoItem[]=[];
  const layers=[{...doc.layers,id:undefined},...(doc.zLayers??[]).filter(z=>z.kind==='sky'&&!t?.airborne)];
  for(const z of layers){
    const layer=z.id,hostLayer=t?.airborne&&doc.scaleKind==='settlement'?t.frame.layer:layer;
    for(const a of z.settlements??[]){
      if(a.extensions?.['wms.landmark']||a.id==='center-settlement')continue;
      result.push({kind:'town',id:a.id,name:a.name,layer,hostLayer,points:[a.position]});
    }
    for(const a of z.routes??[]){
      if(a.extensions?.['wms.planRef'])continue;
      if(a.kind!=='road'&&a.kind!=='railway')continue;
      const parent=a.extensions?.['wms.parentRoute']?.parentId;
      result.push({kind:a.kind,id:a.id,name:a.name,layer,hostLayer,hostId:typeof parent==='string'?parent:a.id,points:a.waypoints});
    }
  }
  for(const r of rivers??editedRivers(doc,t?.rivers??[]))
    result.push({kind:'river',id:r.id,name:r.name??'河道',hostId:t?.riverHosts?.[r.id]??r.id,points:r.points});
  if(includeStreets){
    const all=layersOf(doc),base=mainLayout(doc);
    const decks:[string|undefined,StreetLayoutScene][]=all&&Object.keys(all).length?Object.entries(all):base?[[undefined,base]]:[];
    for(const [layer,l] of decks)for(const st of l.streets){
      if(st.sourceRouteId||st.hostStreetId||st.planId||st.railService==='metro'||st.points.length<2||st.kind==='passage')continue;
      result.push({kind:st.kind==='rail'?'railway':'road',id:st.id,name:st.name||'街道',layer,hostLayer:layer,
        hostId:st.parentStreetId??st.id,street:true,points:st.points});
    }
  }
  return result;
}
export interface AtlasChange {before?:GeoItem;after:GeoItem;parts?:GeoItem[];incomplete?:boolean}
export function pending(doc:MapDocumentV1):AtlasChange[]{
  const t=getWindow(doc);
  if(!t?.bindings||!Array.isArray(t.bindings.original))return [];
  const old=lookup(t.bindings.checkpoint??t.bindings.original);
  const current=features(doc),byKey=lookup(current);
  const pieces=new Set<string>();
  const changes:AtlasChange[]=[];
  for(const {before,remaining} of t.bindings.cuts??[]){
    const parts=remaining.map(id=>{
      pieces.add(id);
      return byKey.get(id);
    });
    // A subsequently missing piece is a conflict, never another deletion.
    changes.push({before,after:before,parts:parts.filter((p):p is GeoItem=>!!p),incomplete:parts.some(p=>!p)});
  }
  return changes.concat(current.flatMap(after=>{
    if(pieces.has(keyOf(after)))return [];
    const before=old.get(keyOf(after));
    return before&&sameLine(before.points,after.points)?[]:[{before,after}];
  }));
}

export function replacePoints(doc:MapDocumentV1,r:GeoItem,points:Vec2[],rivers?:RenderedRiver[]){
  if(r.street){
    const list=layersOf(doc);
    const layout=r.layer?list?.[r.layer]:mainLayout(doc);
    const st=layout?.streets.find(s=>s.id===r.id);
    if(!st)throw Error('街道已移除');
    st.points=points;
    st.manual=true;
    const alt=mainLayout(doc)?.streets.find(s=>s.id===r.id);
    if(alt&&alt!==st&&(!r.layer||r.layer===doc.view.activeZLayerId)){alt.points=points;alt.manual=true;}
    return;
  }
  if(r.kind==='river'){
    const river=(rivers??editedRivers(doc,getWindow(doc)?.rivers??[])).find(a=>a.id===r.id);
    if(!river)throw Error('河道已移除');
    setChannel(doc,{...river,points,widths:refitWidths(river.points,river.widths,points)});
    return;
  }
  const z=r.layer?doc.zLayers?.find(l=>l.id===r.layer):doc.layers;
  if(r.kind==='town'){
    const town=z?.settlements?.find(a=>a.id===r.id);
    if(!town)throw Error('地点已移除');
    const old=town.position;
    if(z?.routes?.some(a=>a.locked&&(a.fromId===town.id||a.toId===town.id)))
      throw Error('该地点连接了锁定线路，请先解除锁定');
    town.position=points[0];town.source='edited';
    for(const a of z?.routes??[]){
      if(a.fromId===town.id&&equalPoint(a.waypoints[0],old))a.waypoints[0]=points[0];
      if(a.toId===town.id&&equalPoint(a.waypoints.at(-1)!,old))a.waypoints[a.waypoints.length-1]=points[0];
    }
    for(const p of doc.verticalPortals??[])if((p.fromSettlementId===r.id||p.toSettlementId===r.id)&&equalPoint(p.position,old))
      p.position=points[0];
  }else{
    const route=z?.routes?.find(a=>a.id===r.id);
    if(!route)throw Error('线路已移除');
    route.waypoints=points;route.source='edited';
  }
}

export function editFeature(doc:MapDocumentV1,item:GeoItem,points:Vec2[]){
  const t=getWindow(doc);
  if(!t?.bindings||points.length<(item.kind==='town'?1:2)||points.some(([x,y])=>
    !Number.isFinite(x+y)||x<0||y<0||x>t.frame.width||y>t.frame.height))throw Error('请把控制点留在图内');
  const current=features(doc).find(a=>keyOf(a)===keyOf(item));
  const z=item.layer?doc.zLayers?.find(l=>l.id===item.layer):doc.layers;
  if(!item.street&&(item.kind==='town'?z?.settlements:z?.routes)?.some(r=>r.id===item.id&&r.locked))
    throw Error('该对象已锁定');
  if(!current||!sameLine(current.points,item.points))throw Error('地图已改变，请重新选择');
  const draft=deepClone(doc);
  replacePoints(draft,item,deepClone(points));
  return draft;
}
