import type { AnnotationEntity, BoundaryAnchor, MapDocumentV1, MapLayers, MapNodeStub,
  RouteEntity, SettlementEntity, Vec2, ZLayer } from '../../schema';
import { deepClone } from '../utils';
import { closeRing } from '../geometry';
import { boundary,inside,lines,local,ring } from './frame';
import { type AtlasWindow,WINDOW_KEY } from './terrain';

export interface InheritedLayers {
  layers:MapLayers;
  zLayers:ZLayer[];
  anchors:BoundaryAnchor[];
}
// Terrain clipping works with open loops. Document polygons must repeat the
// first point, including triangular fragments and interior rings.
const documentPolygons = (polygons: Vec2[][][]) =>
  polygons.map(polygon => polygon.map(closeRing));

export function projectLayers(doc:MapDocumentV1,t:AtlasWindow):InheritedLayers{
  const f=t.frame,xy=local(f);
  const anchors:BoundaryAnchor[]=[];
  const settlements=(list:SettlementEntity[]=[])=>list.flatMap(s=>
    inside(f,xy(s.position))?[{...deepClone(s),position:xy(s.position)}]:[]);
  const annotations=(list:AnnotationEntity[]=[])=>list.flatMap(a=>{
    const polygon=a.polygon&&ring(f,a.polygon);
    if(!inside(f,xy(a.position))&&!polygon?.length)return [];
    return [{...deepClone(a),position:xy(a.position),polygon:polygon?.length?polygon:undefined}];
  });
  const all=[...doc.layers.settlements,...(doc.zLayers??[]).flatMap(z=>z.settlements??[])];
  const byId=new Map<string,{name:string;position:Vec2}>(all.map(s=>[s.id,s]));
  for(const a of doc.layers.annotations)if(a.extensions?.['wms.planRef']?.kind==='airport')
    byId.set(a.id,{name:a.text,position:a.position});
  const keep=(id?:string|null)=>id&&byId.has(id)&&inside(f,xy(byId.get(id)!.position))?id:null;
  function routes(list:RouteEntity[]=[],record=true){
    const result:RouteEntity[]=[];
    const used=new Set(list.map(r=>r.id));
    for(const r of list){
      const old=r.extensions?.['wms.parentRoute'];
      const from=byId.get(r.fromId??'')?.name??String(old?.from??'');
      const to=byId.get(r.toId??'')?.name??String(old?.to??'');
      const pieces=lines(f,r.waypoints);
      pieces.forEach((waypoints,i)=>{
        let id=r.id;
        if(i){
          let n=i;
          do{id=r.id+'~'+n++;}while(used.has(id));
          used.add(id);
        }
        const link={parentId:r.id,id:old?.id??r.id,from,to,fromId:old?.fromId??r.fromId??undefined,toId:old?.toId??r.toId??undefined};
        result.push({...deepClone(r),id,waypoints,fromId:i?null:keep(r.fromId),
          toId:i===pieces.length-1?keep(r.toId):null,
          extensions:{...r.extensions,'wms.parentRoute':link}});
        if(record)anchors.push(...boundary(f,waypoints,r.kind,id,[from?'往'+from:r.name,to?'往'+to:r.name],
          [link.fromId as string|undefined,link.toId as string|undefined]));
      });
    }
    return result;
  }
  const regions:MapLayers['regions']=[];
  for(const r of doc.layers.regions){
    const g=r.geometry;
    if(g.type==='LineString'){
      lines(f,g.coordinates).forEach((p,i)=>regions.push({...r,id:i?r.id+'~'+i:r.id,
        labelAnchor:inside(f,xy(r.labelAnchor))?xy(r.labelAnchor):p[Math.floor(p.length/2)],
        geometry:{type:'LineString',coordinates:p}}));
    }else{
      const polygons=(g.type==='Polygon'?[g.coordinates]:g.coordinates).map(p=>p.map(q=>ring(f,q)))
        .filter(p=>p[0]?.length).map(p=>p.filter(q=>q.length));
      if(polygons.length)regions.push({...r,labelAnchor:inside(f,xy(r.labelAnchor))?xy(r.labelAnchor):polygons[0][0][0],
        geometry:{type:'MultiPolygon',coordinates:documentPolygons(polygons)}});
    }
  }
  const layers:MapLayers={regions,settlements:settlements(doc.layers.settlements),
    annotations:annotations(doc.layers.annotations),routes:routes(doc.layers.routes),
    realms:t.realms.map(r=>({...doc.layers.realms.find(a=>a.id===r.id),id:r.id,name:r.name,type:r.type,
      color:r.color,source:r.source??'generated',capitalId:keep(r.capitalId),labelAnchor:r.labelAnchor,
      geometry:{type:'MultiPolygon',coordinates:documentPolygons(r.polygons)}})),
    provinces:t.provinces.map(p=>({...p,capitalId:keep(p.capitalId)}))};
  const zLayers=(doc.zLayers??[]).map(z=>{
    const towns=settlements(z.settlements),ids=new Set(towns.map(s=>s.id));
    const marks=annotations(z.annotations);
    return {...z,backdrop:undefined,settlements:towns,annotations:marks,
      routes:routes(z.routes,z.kind!=='surface'&&z.id===f.layer),
      platforms:z.platforms?.map(m=>({...m,settlementIds:m.settlementIds.filter(id=>ids.has(id)),
        annotationIds:m.annotationIds?.filter(id=>marks.some(a=>a.id===id)),
        offsets:m.offsets.map(([x,y]):Vec2=>[x*f.zoom,y*f.zoom])})).filter(m=>m.settlementIds.length||m.annotationIds?.length)};
  });
  for(const r of t.rivers)anchors.push(...boundary(f,r.points,'river',r.id,[r.name??'',r.name??'']));
  return {layers,zLayers,anchors};
}

export function windowDocument(parent:MapDocumentV1,stub:MapNodeStub,t:AtlasWindow,src:InheritedLayers){
  const {width,height,zoom,parentMeters}=t.frame;
  const overrides:MapDocumentV1['overrides']={format:'engine-delta/v1',cells:{},realmCells:{}};
  const layers=src.layers;
  const base={...parent.timeline.base,id:'base',label:'继承自上级地图',state:deepClone({layers,overrides})};
  const doc:MapDocumentV1={format:parent.format,schemaVersion:parent.schemaVersion,
    generator:{...parent.generator,seed:stub.seed,params:{...parent.generator.params}},
    meta:{...parent.meta,id:stub.nodeId,title:stub.title,description:'沿用上级地图的地形、聚落与交通。'},
    coordinateSystem:{...parent.coordinateSystem,width,height,scale:{units:'m',unitsPerLogicalUnit:parentMeters/zoom}},
    layers,zLayers:src.zLayers,overrides,scaleKind:stub.scaleKind,assets:{},
    view:{...parent.view,viewport:{center:[width/2,height/2],zoom:1},backdrop:null},
    timeline:{base,activeSnapshotId:'base',snapshots:[],eventLog:[]},extensions:{},extensionsUsed:[]};
  const xy=local(t.frame);
  const hasSite=(layer:string,id?:string)=>{
    if(!id)return true;
    const z=doc.zLayers?.find(z=>z.id===layer);
    return (z?.kind==='surface'?layers.settlements:z?.settlements)?.some(s=>s.id===id);
  };
  doc.verticalPortals=parent.verticalPortals?.flatMap(p=>
    inside(t.frame,xy(p.position)) && hasSite(p.fromZLayerId,p.fromSettlementId) && hasSite(p.toZLayerId,p.toSettlementId)
      ?[{...p,position:xy(p.position)}]:[]);
  return doc;
}
export function attachWindow(doc:MapDocumentV1,t:AtlasWindow){
  doc.extensions[WINDOW_KEY]=t as unknown as Record<string,unknown>;
  if(!doc.extensionsUsed.includes(WINDOW_KEY))doc.extensionsUsed.push(WINDOW_KEY);
  doc.timeline.base.state=deepClone({overrides:doc.overrides,layers:doc.layers});
}

export function surveyAnchors(t:AtlasWindow,src:InheritedLayers){
  const f=t.frame;
  // A route duplicated in a surface z-layer denotes the same crossing.
  const ids=new Set<string>();
  return src.anchors.filter(a=>{
    if(!inside(f,a.position)||ids.has(a.id))return false;
    ids.add(a.id);return true;
  });
}
