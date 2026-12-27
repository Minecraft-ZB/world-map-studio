import type { BoundaryAnchor, MapDocumentV1, StreetLayoutScene, Vec2 } from '../../schema';
import { deepClone } from '../utils';
import { districtAnchors, projectDistrict } from './district';
import { features, layersOf, lookup, mainLayout, sameLine } from './features';
import { getWindow } from './terrain';
import { uncertainLayout } from '../../generators/city/cityPlan';
import { PlanConflict, hits, segments, strip } from '../../generators/city/planGeometry';
import { polyPolylineCloserThan } from '../../generators/city/geometry';

const encode=(v:unknown)=>JSON.stringify(v,(_,x)=>x&&typeof x==='object'&&!Array.isArray(x)
  ?Object.fromEntries(Object.keys(x).sort().map(k=>[k,x[k]])):x);
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b)||encode(a)===encode(b);
const fields=['streets','blocks','suburbZones','stationYards','airports','districtLabels','landmarks',
  'waterFeatures','trees','marketStalls','precincts','verticalLinks'] as const;
type Item = NonNullable<StreetLayoutScene[typeof fields[number]]>[number];

// Use the old and new cuts of the city as the two sides of a patch.
// Never regenerate the entire child. Its annotations, local geometry, edits,
// deleted sections, history and camera are owned by the child.
function mergeCut(live:StreetLayoutScene,old:StreetLayoutScene,next:StreetLayoutScene,
  legacy:boolean,conflict:(reason:string)=>never,prefix:string){
  let changed=false;
  const masks:Vec2[][]=[
    ...next.blocks.filter(b=>b.planId?.startsWith(prefix)).map(b=>b.polygon),
    ...next.airports?.filter(b=>b.planId.startsWith(prefix)).map(b=>b.site)??[],
    ...next.stationYards?.filter(b=>b.planId?.startsWith(prefix)).map(b=>b.site)??[],
    ...next.waterFeatures.filter(b=>b.id.startsWith(prefix)).map(b=>b.polygon),
    ...next.streets.filter(s=>s.planId?.startsWith(prefix)&&s.railService!=='metro')
      .flatMap(s=>segments(s.points).map(([a,b])=>strip(a,b,s.width/2))),
  ];
  function keys(rows:Item[]){
    const counts=new Map<string,number>();
    return rows.map(row=>{
      const base='id' in row&&row.id?row.id:encode(row);
      const i=counts.get(base)??0;
      counts.set(base,i+1);
      return [base+'#'+i,row] as const;
    });
  }
  for(const field of fields){
    const before=new Map(keys(old[field]??[])),after=new Map(keys(next[field]??[]));
    const here=new Map(keys(live[field]??[]));
    let dirty=false;
    for(const [k,a] of before){
      const b=after.get(k);
      if(same(a,b))continue;
      if(legacy||!same(a,here.get(k)))conflict('旧资料、手改内容或删除记录与规划相交');
      if(b)here.set(k,b);else here.delete(k);
      dirty=true;
    }
    for(const [k,b] of after)if(!before.has(k)){
      if(here.has(k))conflict('街区已有相同编号的对象');
      here.set(k,b);dirty=true;
    }
    // A local-only edit can intersect a new station even when the change
    // did not replace its id. Check the actual geometry as well.
    if(masks.length)for(const [k,item] of here){
      if(same(after.get(k),item)&&(!legacy||!before.has(k)))continue;
      if('points' in item&&masks.some(p=>polyPolylineCloserThan(p,item.points,item.width/2))||
        'polygon' in item&&masks.some(p=>hits(p,item.polygon))||
        'site' in item&&masks.some(p=>hits(p,item.site))||
        'footprint' in item&&masks.some(p=>hits(p,item.footprint)))
        conflict('新的占地会穿过街区局部编辑');
    }
    if(dirty){Object.assign(live,{[field]:[...here.values()]});changed=true;}
  }
  return changed;
}

export function updateDistrict(source:MapDocumentV1,oldCity:MapDocumentV1,city:MapDocumentV1,batch:string){
  const doc=deepClone(source),window=getWindow(doc);
  const conflict=(why:string):never=>{throw new PlanConflict(doc.meta.id,doc.meta.title+' · '+why);};
  if(!window||!mainLayout(doc))return conflict('缺少街区坐标或布局，已保留原图');
  const f=window.frame;
  const layers=layersOf(doc),base=mainLayout(doc)!;
  const before=features(doc);
  const changedKeys=new Set<string>();
  let changed=false;
  const districtLayers=layers&&Object.keys(layers).length?layers:{[f.layer]:base};
  const oldLayers=layersOf(oldCity),newLayers=layersOf(city);
  for(const [id,l] of Object.entries(districtLayers)){
    const a=oldLayers?.[id]??(!oldLayers?mainLayout(oldCity):undefined);
    const b=newLayers?.[id]??(!newLayers?mainLayout(city):undefined);
    if(!a||!b)return conflict('地图层不匹配');
    const prior=projectDistrict(a,f),next=projectDistrict(b,f);
    if(!mergeCut(l,prior,next,uncertainLayout(doc),conflict,'cp:'+batch+':'))continue;
    if(l!==base&&(base.tierMeta?.layerId??f.layer)===id)
      mergeCut(base,prior,next,uncertainLayout(doc),conflict,'cp:'+batch+':');
    changed=true;
    for(const street of [...prior.streets,...next.streets])
      if(street.planId?.startsWith('cp:'+batch+':'))changedKeys.add(street.id);
  }
  if(!changed)return;
  if(window.bindings){
    const edits=window.bindings;
    const old=lookup(before),now=lookup(features(doc));
    const checkpoint=lookup(edits.checkpoint??edits.original);
    for(const [key,entry] of old){
      if(!entry.street)continue;
      const value=now.get(key);
      if(value&&sameLine(value.points,entry.points))continue;
      const prior=checkpoint.get(key);
      if(!prior||!sameLine(prior.points,entry.points))conflict('有未同步的街道编辑');
      if(value)checkpoint.set(key,value);else checkpoint.delete(key);
    }
    for(const [key,value] of now)if(value.street&&!old.has(key))checkpoint.set(key,value);
    edits.checkpoint=[...checkpoint.values()];
    edits.pinned=true;
  }
  const ext=doc.extensions['wms.atlas']??={};
  const anchors=(ext.boundaryAnchors??[]) as BoundaryAnchor[];
  const fresh=districtAnchors(base,mainLayout(city)!,f)
    .filter(a=>changedKeys.has(a.parentRouteId??'')||a.parentRouteId?.startsWith('cp:'+batch+':'));
  if(fresh.some(a=>anchors.some(old=>old.id===a.id)))conflict('边界接点编号冲突');
  ext.boundaryAnchors=[...anchors,...fresh];
  return doc;
}
