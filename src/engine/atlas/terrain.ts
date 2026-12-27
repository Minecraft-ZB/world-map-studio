import type {AtlasBindings} from './features';
import type { ReliefGrid,MapDocumentV1,MeshData,RenderScene,RenderedCoastline,Vec2 } from '../../schema';
import { pointInPolygon, signedPolygonArea } from '../geometry';
import { bounds,inside,lines,local,ring,runs,type AtlasFrame } from './frame';

export const WINDOW_KEY='wms.atlasWindow';
/** Persist only the surveyed subset. Neither generator state from the parent
 * nor a copy of its archive is needed to display an exported child alone. */
export interface AtlasWindow extends Pick<RenderScene,'seaLevel'|'cells'|'landmasses'|'lakes'|'rivers'|
  'shallowWaterPolygons'|'elevationContours'|'bathymetry'|'featureSymbols'|'reconstructed'|'urbanAreas'> {
  version:1;
  frame:AtlasFrame;
  sourceSeed:string;
  parentRevision?:string;
  generatedRevision?:string;
  parentCells:number[];
  neighbors:number[][];
  // Reference sites can fall outside the clip. They remain authoritative for sampling.
  sites:Vec2[];
  realms:RenderScene['realms'];
  provinces:NonNullable<RenderScene['provinces']>;
  airborne?:boolean;
  bindings?: AtlasBindings;
  substrate?: ReliefGrid;
  riverHosts?: Record<string,string>;
}
export function getWindow(doc:MapDocumentV1):AtlasWindow|undefined{
  const t=doc.extensions[WINDOW_KEY] as unknown as AtlasWindow|undefined;
  if(t?.version!==1||!Number.isFinite(t.frame?.zoom)||t.frame.zoom<=0||
     !Array.isArray(t.cells)||!t.cells.length||t.cells.length!==t.sites?.length||
     t.neighbors?.length!==t.cells.length||!Array.isArray(t.rivers)||!Array.isArray(t.landmasses))return;
  return t;
}
const centrum=(p:Vec2[]):Vec2=>[p.reduce((a,v)=>a+v[0],0)/p.length,p.reduce((a,v)=>a+v[1],0)/p.length];
export function projectTerrain(doc:MapDocumentV1,s:RenderScene,f:AtlasFrame):AtlasWindow{
  const prev=getWindow(doc),xy=local(f);
  const cells:RenderScene['cells']=[],parentCells:number[]=[],sites:Vec2[]=[];
  const indices=new Map<number,number>();
  for(const c of s.cells){
    const polygon=ring(f,c.polygon);
    if(!polygon.length)continue;
    const cellId=cells.length,center=xy(c.center);
    indices.set(c.cellId,cellId);
    sites.push(xy(prev?.sites[c.cellId]??c.center));
    parentCells.push(c.cellId);
    cells.push({...c,cellId,polygon,center:inside(f,center)?center:centrum(polygon)});
  }
  const neighbors=parentCells.map(i=>s.mesh.cellNeighbors[i].flatMap(j=>indices.has(j)?[indices.get(j)!]:[]));
  const coast=(c:RenderedCoastline):RenderedCoastline[]=>{
    const points=ring(f,c.points);
    return points.length?[{...c,points,bbox:bounds(points),area:Math.abs(signedPolygonArea(points))}]:[];
  };
  const polygons=(p:Vec2[][][])=>p.map(poly=>poly.map(r=>ring(f,r))).filter(poly=>poly[0]?.length)
    .map(poly=>poly.filter(r=>r.length));
  const split=(p:Vec2[])=>lines(f,p);
  const label=(p:Vec2,poly:Vec2[][][])=>inside(f,xy(p))?xy(p):centrum(poly[0][0]);
  const realms=s.realms.flatMap(r=>{
    const polys=polygons(r.polygons);
    if(!polys.length)return [];
    return [{...r,polygons:polys,labelAnchor:label(r.labelAnchor,polys),
      borderSegments:r.borderSegments.flatMap(split),cellIds:r.cellIds.flatMap(i=>indices.has(i)?[indices.get(i)!]:[]),
      area:polys.reduce((a,p)=>a+Math.abs(signedPolygonArea(p[0])),0)}];
  });
  const provinces=(s.provinces??[]).flatMap(r=>{
    const polys=polygons(r.polygons);
    return polys.length?[{...r,polygons:polys,labelAnchor:label(r.labelAnchor,polys),
      area:polys.reduce((a,p)=>a+Math.abs(signedPolygonArea(p[0])),0)}]:[];
  });
  const riverHosts:Record<string,string>={};
  const ids=new Set(s.rivers.map(r=>r.id));
  const hydro=s.rivers.flatMap(r=>runs(f,r.points.map(xy),r.widths).map((run,i)=>{
    let id=r.id;
    if(i)do{id=r.id+'~'+i++;}while(ids.has(id));
    ids.add(id);
    riverHosts[id]=r.id;
    return {...r,id,points:run.points,widths:run.widths.map(n=>n*f.zoom)};
  }));
  const onMap=<T extends {position:Vec2}>(a:T)=>inside(f,xy(a.position))?[{...a,position:xy(a.position)}]:[];
  return {version:1,sourceSeed:prev?.sourceSeed??doc.generator.seed,frame:f,seaLevel:s.seaLevel,
    cells,sites,parentCells,neighbors,realms,provinces,reconstructed:s.reconstructed,
    landmasses:s.landmasses.flatMap(coast),lakes:s.lakes.flatMap(coast),
    riverHosts,rivers:hydro,shallowWaterPolygons:s.shallowWaterPolygons.map(p=>ring(f,p)).filter(p=>p.length),
    featureSymbols:s.featureSymbols.flatMap(a=>indices.has(a.cellId)?
      onMap({...a,cellId:indices.get(a.cellId)!}):[]),
    elevationContours:s.relief?undefined:s.elevationContours?.map(level=>({...level,polylines:level.polylines.flatMap(split),
      labelAnchors:level.labelAnchors.flatMap(onMap),downhillHachures:level.downhillHachures?.flatMap(onMap)}))
      .filter(l=>l.polylines.length),
    bathymetry:s.bathymetry&&{...s.bathymetry,contourSegments:s.bathymetry.contourSegments?.map(c=>({...c,
      segments:c.segments.flatMap(seg=>split(seg).map(p=>[p[0],p[1]] as [Vec2,Vec2]))}))},
    urbanAreas:s.urbanAreas?.flatMap(a=>{
      const bands=a.bands.map(group=>group.map(p=>ring(f,p)).filter(p=>p.length));
      if(!bands[0].length)return [];
      const streets:Vec2[]=[];
      for(let i=1;i<a.streets.length;i+=2)streets.push(...split([a.streets[i-1],a.streets[i]]).flat());
      return [{...a,bands,axes:a.axes.flatMap(split),hubs:a.hubs.map(xy),streets}];
    })};
}

/** Rebuild spatial lookup from clipped cells. In particular, a tiny ward
 * entirely inside a single source cell has the same elevation as its parent. */
export function windowMesh(t:AtlasWindow,seed:string):MeshData{
  const {width,height}=t.frame;
  const cellPolygons=t.cells.map(c=>c.polygon);
  const grid=32,bins=Array.from({length:grid*grid},()=>[] as number[]);
  const ix=(n:number,max:number)=>Math.max(0,Math.min(grid-1,Math.floor(n*grid/max)));
  const cellIsBoundary=new Uint8Array(t.cells.length);
  for(const c of t.cells){
    const [a,b,u,v]=bounds(c.polygon);
    if(a===0||b===0||u===width||v===height)cellIsBoundary[c.cellId]=1;
    for(let x=ix(a,width);x<=ix(u,width);x++)for(let y=ix(b,height);y<=ix(v,height);y++)
      bins[y*grid+x].push(c.cellId);
  }
  return {width,height,seed,cellCount:t.cells.length,cellCenters:t.cells.map(c=>c.center),
    points:new Float64Array(t.cells.flatMap(c=>c.center)),cellPolygons,cellNeighbors:t.neighbors,
    cellIsBoundary,findCell(x,y){
      if(!inside(t.frame,[x,y]))return -1;
      const ids=bins[ix(y,height)*grid+ix(x,width)];
      let best=-1,d2=Infinity;
      for(const id of ids){
        if(pointInPolygon([x,y],cellPolygons[id]))return id;
        const [a,b]=t.sites[id],d=(a-x)**2+(b-y)**2;
        if(d<d2){best=id;d2=d;}
      }
      return best;
    }};
}
