import type { MapDocumentV1, Vec2 } from '../../schema';
import { deepClone } from '../utils';
import { buildRenderScene } from '../world/sceneBuilder';
import { getWindow } from './terrain';
import { inside, local, meters, runs, toParent } from './frame';
import { writeFragments, protectedObject, type Fragment } from './cut';
import { geographyRevision } from '../atlasTree';
import { features, editedRivers, lookup, keyOf, sameLine, equalPoint, replacePoints, pending,
  mainLayout,layersOf,setChannel, refitWidths, type GeoItem } from './features';

interface Patch extends Fragment {start:number;end:number;cut?:Fragment[]}
export interface AtlasSyncResult {
  parent: MapDocumentV1;
  child: MapDocumentV1;
  count:number;
  conflicts:string[];
}

function spliceLine(original:Vec2[],patches:Patch[],profile?:number[]){
  const result:Fragment[]=[];
  let points:Vec2[]=[],widths:number[]=[];
  const finish=()=>{
    if(points.length>1)result.push({points,widths});
    points=[];widths=[];
  };
  const add=(p:Vec2,w?:number)=>{
    if(points.length&&equalPoint(points.at(-1)!,p))return;
    points.push(p);
    if(profile)widths.push(w??1);
  };
  const keep=(i:number)=>add(original[i],profile?.[i]);
  let cursor=0;
  for(const p of patches.sort((a,b)=>a.start-b.start)){
    while(cursor<p.start-1e-8)keep(cursor++);
    const pieces=p.cut??[p];
    pieces.forEach((piece,j)=>{
      if(j)finish();
      piece.points.forEach((q,i)=>add(q,piece.widths?.[i]));
    });
    cursor=Math.floor(p.end+1e-8)+1;
  }
  while(cursor<original.length)keep(cursor++);
  finish();return result;
}

/** Atomic, one edge of the atlas tree at a time. Validate against the actual
 * current parent, never an undo snapshot. Only replace the matched interval:
 * a re-entering line may have several visible intervals and long hidden tails. */
export function syncUp(parent:MapDocumentV1,child:MapDocumentV1):AtlasSyncResult{
  const t=getWindow(child);
  const stop=(...conflicts:string[])=>({parent,child,count:0,conflicts});
  if(!t?.bindings)return stop('这张旧图没有初始坐标，不能安全回传');
  const f=t.frame;
  const outer=getWindow(parent);
  if(Math.abs(meters(parent)-f.parentMeters)>1e-6 ||
    Math.abs(meters(child)*f.zoom-f.parentMeters)>1e-6 ||
    (outer&&(!equalPoint(outer.frame.rootOrigin,[f.rootOrigin[0]-f.origin[0]/outer.frame.rootZoom,
      f.rootOrigin[1]-f.origin[1]/outer.frame.rootZoom])||Math.abs(f.rootZoom/f.zoom-outer.frame.rootZoom)>1e-6)))
    return stop('上级取景范围或比例尺已变化');
  const changes=pending(child);
  if(!changes.length)return stop();
  const channels=buildRenderScene(parent).rivers;
  const profiles=new Map(channels.map(r=>[r.id,r]));
  const current=lookup(features(parent,channels,changes.some(c=>c.after.street)));
  const plans=new Map<GeoItem,Patch[]>();
  const additions:GeoItem[]=[];
  const conflicts:string[]=[];
  const hostKey=(r:GeoItem)=>keyOf({...r,id:r.hostId??r.id,layer:r.hostLayer});
  const xy=local(f);
  for(const {before,after,parts,incomplete} of changes){
    const host=current.get(hostKey(before??after)),p=after.points;
    const label=after.name||after.id;
    if(incomplete||parts?.some(a=>a.points.length<2||a.points.some(q=>!inside(f,q)))){
      conflicts.push(label+'的断开区段有变化');continue;
    }
    if(p.some(q=>!inside(f,q))||p.length<(after.kind==='town'?1:2)){
      conflicts.push(label+'超出图框');continue;
    }
    if(!before){
      if(host||after.street||after.layer||t.airborne){
        conflicts.push(label+'没有唯一的上级编号');continue;
      }
      additions.push(after);continue;
    }
    if(!host){conflicts.push(label+'已在上级移除');continue;}
    if(parts&&host.name!==before.name){
      conflicts.push(label+'在上级改过名称');continue;
    }
    if(protectedObject(parent,host)){conflicts.push(label+'已锁定');continue;}
    const data=p.map(q=>toParent(f,q));
    if(after.kind==='town'){
      if(!parts&&sameLine(host.points,data))continue;
      if(!sameLine(host.points.map(xy),before.points)){conflicts.push(label+'在两级都移动过');continue;}
      plans.set(host,[{start:0,end:0,points:data,cut:parts}]);
      continue;
    }
    const profile=host.kind==='river'?profiles.get(host.id):undefined;
    const pieces=runs(f,host.points.map(xy),profile?.widths);
    const found=pieces.filter(part=>sameLine(part.points,before.points));
    if(found.length!==1){
      if(!parts&&!found.length&&pieces.some(part=>sameLine(part.points,p)))continue;
      conflicts.push(label+'的同一段已在上级改动');continue;
    }
    const {start,end,points}=found[0];
    // A cut through the middle of an edge is not a free end. Keep the
    // original crossing if a different editor allowed it to be dragged.
    if(start>1e-8&&!equalPoint(points[0],p[0]))data.unshift(toParent(f,points[0]));
    if(end<host.points.length-1-1e-8&&!equalPoint(points.at(-1)!,p.at(-1)!))data.push(toParent(f,points.at(-1)!));
    const list=plans.get(host)??[];
    if(list.some(a=>a.end>start&&a.start<end))conflicts.push(label+'有重叠修改');
    const widths=profile?refitWidths(points,found[0].widths,data.map(xy)):undefined;
    const patch:Patch={start,end,points:data,widths};
    if(parts){
      // Keep both frame crossings, even when the entire visible edge is gone.
      // A one-point outer stub is discarded only if it has no continuation.
      const originalWidths=found[0].widths;
      const cut=parts.map(a=>({
        points:a.points.map(q=>toParent(f,q)),
        widths:a.points.map((q,i)=>{
          const j=points.findIndex(v=>equalPoint(q,v));
          return originalWidths[j<0?Math.min(points.length-1,i):j];
        })
      }));
      if(!parts.length||!equalPoint(points[0],parts[0].points[0]))
        cut.unshift({points:[toParent(f,points[0])],widths:[originalWidths[0]]});
      if(!parts.length||!equalPoint(points.at(-1)!,parts.at(-1)!.points.at(-1)!))
        cut.push({points:[toParent(f,points.at(-1)!)],widths:[originalWidths.at(-1)!]});
      patch.cut=cut;
    }
    list.push(patch);plans.set(host,list);
  }
  if(conflicts.length)return stop(...conflicts);
  const draft=deepClone(parent);
  const childRivers=editedRivers(child,t.rivers);
  for(const a of additions){
    const points=a.points.map(q=>toParent(f,q));
    if(a.kind==='town'){
      const town=child.layers.settlements.find(s=>s.id===a.id)!;
      draft.layers.settlements.push({...deepClone(town),position:points[0]});
    }else if(a.kind==='river'){
      const r=childRivers.find(r=>r.id===a.id)!;
      setChannel(draft,{...deepClone(r),points,widths:r.widths.map(w=>w/f.zoom)});
    }else{
      const r=child.layers.routes.find(r=>r.id===a.id)!;
      draft.layers.routes.push({...deepClone(r),waypoints:points});
    }
  }
  const split=new Map<string,GeoItem[]>();
  for(const [host,patches] of plans){
    if(patches.some(p=>p.cut)){
      const fragments=host.kind==='town'?[]:spliceLine(host.points,patches,host.kind==='river'?profiles.get(host.id)?.widths:undefined);
      try{split.set(keyOf(host),writeFragments(draft,host,fragments,channels));}
      catch(e){return stop(e instanceof Error?e.message:'删除与上级冲突');}
      continue;
    }
    if(host.kind==='town'){
      try{replacePoints(draft,host,patches[0].points);}
      catch(e){return stop(e instanceof Error?e.message:'关联线路已改变');}
      continue;
    }
    const river=host.kind==='river'?profiles.get(host.id):undefined;
    const piece=spliceLine(host.points,patches,river?.widths)[0];
    if(!piece)return stop(host.name+'长度不足');
    const {points,widths}=piece;
    if(points.length<2)return stop(host.name+'长度不足');
    if(river)setChannel(draft,{...river,points,widths:widths!});
    else replacePoints(draft,host,points);
  }
  const updated=deepClone(child);
  const info=getWindow(updated)!;
  const links=info.bindings!;
  // A missing item is never a delete instruction. Keep its baseline in case
  // it is restored by undo. Never turn a manual sheet into a regenerable one.
  const next=lookup(links.checkpoint??links.original);
  for(const {after,parts} of changes){
    if(parts)next.delete(keyOf(after));
    for(const part of parts??[after])next.set(keyOf(part),deepClone(part));
  }
  // After a split each surviving child piece must address its new upstream id.
  // This includes other visits of a road that leaves and re-enters the sheet.
  for(const r of next.values()){
    const hosts=split.get(hostKey(r));
    if(!hosts?.length||r.kind==='town')continue;
    const matches=hosts.filter(a=>runs(f,a.points.map(xy)).some(p=>sameLine(p.points,r.points)));
    if(matches.length!==1)continue;
    const id=matches[0].id;
    r.hostId=id;
    if(r.kind==='river')(info.riverHosts??={})[r.id]=id;
    else if(r.street){
      const l=r.layer?layersOf(updated)?.[r.layer]:mainLayout(updated);
      const st=l?.streets.find(s=>s.id===r.id);
      if(st)st.parentStreetId=id;
    }else{
      const z=r.layer?updated.zLayers?.find(a=>a.id===r.layer):updated.layers;
      const ref=z?.routes?.find(a=>a.id===r.id)?.extensions?.['wms.parentRoute'];
      if(ref)ref.parentId=id;
    }
  }
  links.cuts=[];
  links.checkpoint=[...next.values()];
  links.pinned=true;
  if(t.parentRevision===geographyRevision(parent))info.parentRevision=geographyRevision(draft);
  if(getWindow(draft)?.bindings)getWindow(draft)!.bindings!.pinned=true;
  return {parent:draft,child:updated,count:changes.length,conflicts:[]};
}
