import { replaceRailBridges } from '../../generators/city/terminus';
import type { MapDocumentV1, RenderedRiver, RenderScene, StreetLayoutScene, Vec2 } from '../../schema';
import { buildRibbonPolygon } from '../../generators/city/polylineOps';
import { equalPoint,features,keyOf,lookup,sameLine } from './features';
import type { AtlasWindow } from './terrain';

/** Work on the extracted display copy. Rails may run in the opposite direction
 * or have a locally planned terminus. A source edit must not erase the yard. */
export function alignDisplay(doc:MapDocumentV1,t:AtlasWindow,layout:StreetLayoutScene|undefined,
    rivers:RenderedRiver[],areas:RenderScene['urbanAreas']){
  const base=t.bindings?.original;
  if(!base)return areas;
  const old=lookup(base);
  let result=areas;
  let moved=false;
  const active=features(doc,rivers,false);
  for(const r of t.bindings?.retired??[]){
    if(r.street||r.layer)continue;
    if(r.kind==='town'){
      result=result?.filter(a=>a.id!==r.id);
      if(layout)layout.districtLabels=layout.districtLabels?.filter(a=>a.name!==r.name);
    }else if(layout){
      moved=true;
      old.delete(keyOf(r));
      if(r.kind==='river')layout.waterFeatures=layout.waterFeatures.filter(a=>a.id!==r.id&&a.id!==r.hostId);
      else layout.streets=layout.streets.filter(s=>s.sourceRouteId!==r.id);
    }
  }
  for(const a of active){
    if(a.layer)continue;
    const start=old.get(keyOf(a));
    if(start&&sameLine(start.points,a.points))continue;
    const points=a.points;
    if(a.kind==='town'){
      const p=start?.points[0],q=points[0];
      if(p&&result?.some(r=>r.id===a.id)){
        const shift=([x,y]:Vec2):Vec2=>[x+q[0]-p[0],y+q[1]-p[1]];
        result=result.map(r=>r.id!==a.id?r:{...r,hubs:r.hubs.map(shift),axes:r.axes.map(v=>v.map(shift)),
          streets:r.streets.map(shift),bands:r.bands.map(v=>v.map(w=>w.map(shift)))});
      }
      if(layout&&p){
        const move=(v:Vec2)=>equalPoint(v,p)?q:v;
        if(layout.metropolis)layout.metropolis.hubs=layout.metropolis.hubs.map(move);
        if(layout.coreCenter)layout.coreCenter=move(layout.coreCenter);
        for(const label of layout.districtLabels??[])if(label.name===a.name||equalPoint(label.position,p))label.position=q;
      }
      continue;
    }
    if(!layout||layout.island)continue;
    moved=true;
    if(a.kind==='river'){
      const r=rivers.find(v=>v.id===a.id)!;
      const widths=r.widths.map(w=>Math.max(1.2,Math.min(310,Math.max(12,w/t.frame.rootZoom*72))/(t.frame.parentMeters/t.frame.zoom)));
      const water=layout.waterFeatures;
      let i=water.findIndex(w=>w.id===r.id);
      if(i<0&&start&&t.riverHosts?.[r.id])i=water.findIndex(w=>w.id===t.riverHosts![r.id]);
      const next={kind:'river' as const,id:r.id,centerline:points,name:r.name,riverWidths:widths,
        polygon:buildRibbonPolygon(points,widths.map(v=>v/2)),bridges:[]};
      if(i>=0)water[i]=next;else water.push(next);
      continue;
    }
    const relevant=layout.streets.filter(s=>s.sourceRouteId===a.id||(!!start&&s.sourceRouteId===a.hostId));
    const st=relevant.find(s=>start&&(sameLine(s.points,start.points)||sameLine([...s.points].reverse(),start.points)))??relevant[0];
    if(!st){
      layout.streets.push({kind:a.kind==='railway'?'rail':'arterial',sourceRouteId:a.id,
        points,id:'edit-'+a.id,name:a.name,width:layout.metropolis&&layout.metersPerUnit
          ? (a.kind==='railway'?16:32)/layout.metersPerUnit : a.kind==='railway'?3.3:4.65});
    }else if(start){
      const rev=equalPoint(st.points[0],start.points.at(-1)!)||equalPoint(st.points.at(-1)!,start.points[0]);
      const orig=rev?[...start.points].reverse():start.points;
      const edit=rev?[...points].reverse():points;
      // Preserve the local portion of an approach, when the last waypoint
      // is a station throat or a gate instead of the town's reference point.
      if(sameLine(st.points,orig))st.points=edit;
      else if(equalPoint(st.points[0],orig[0]))st.points=[...edit.slice(0,-1),...st.points.slice(1)];
      else if(equalPoint(st.points.at(-1)!,orig.at(-1)!))st.points=[...st.points.slice(0,-1),...edit.slice(1)];
    }
  }
  if(moved&&layout){
    for(const w of layout.waterFeatures)if(w.kind==='river')w.bridges=[];
    replaceRailBridges(layout.waterFeatures.filter(w=>w.kind==='river'||!!w.drainsTo),
      layout.streets.filter(s=>s.kind==='arterial'||s.kind==='rail'&&!s.hostStreetId||
        (!!layout.metropolis&&s.kind==='street'&&s.id.startsWith('local-')&&!s.id.startsWith('local-m'))),layout.metropolis?layout.metersPerUnit:undefined);
  }
  return result;
}
