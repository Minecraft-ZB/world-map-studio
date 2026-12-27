import { patternBuildingsByBlock } from '../../generators/buildingSynthesizer';
import type { BoundaryAnchor, MapDocumentV1, RenderScene,StreetBlockZone,StreetLayoutScene,StreetSegment,
  StreetWallRing,Vec2 } from '../../schema';
import { boundary,inside,lines,local,overlaps,type AtlasFrame } from './frame';
import { dist, distanceToPolyline } from '../geometry';
import { deepClone } from '../utils';

/** Roads are clipped. Buildings intersecting the window keep their entire
 * footprint, even beyond the viewport, so a roof never changes at the edge. */
export function projectDistrict(l:StreetLayoutScene,f:AtlasFrame):StreetLayoutScene {
  const xy=local(f),k=f.zoom,scale=([x,y]:Vec2):Vec2=>[x*k,y*k];
  const path=(p:Vec2[])=>p.map(xy);
  const keep=(p:Vec2)=>inside(f,xy(p));
  const hit=(p:Vec2[])=>overlaps(f,path(p));
  const fine=patternBuildingsByBlock(l);
  const blocks=(bs:StreetBlockZone[])=>bs.filter(b=>hit(b.polygon)||(b.terminal&&
    (hit(b.terminal.quay)||hit(b.terminal.breakwater)||!!b.terminal.fairway&&hit(b.terminal.fairway)))).map(b=>({...b,
    terminal:b.terminal&&{...b.terminal,quay:path(b.terminal.quay),apron:path(b.terminal.apron),
      stacks:b.terminal.stacks.map(path),breakwater:path(b.terminal.breakwater),fairway:b.terminal.fairway&&path(b.terminal.fairway)},
    polygon:path(b.polygon),courtyard:b.courtyard&&path(b.courtyard),
    buildings:(fine?.get(b.id)??b.buildings).filter(h=>b.fabric||hit(h.polygon)).map(h=>({...h,polygon:path(h.polygon),crownPoly:h.crownPoly&&path(h.crownPoly),
      plot:h.plot&&{...h.plot,entrance:xy(h.plot.entrance)}}))}));
  const streets=(s:StreetSegment)=>lines(f,s.points).map((points,i)=>({...s,parentStreetId:s.id,id:i?s.id+'~'+i:s.id,
    width:s.width*k,points,stops:s.stops?.map(xy).filter(p=>inside(f,p)&&distanceToPolyline(p,points)<.2),
    transfers:s.transfers?.map(xy).filter(p=>inside(f,p)&&distanceToPolyline(p,points)<.2),
    hostStreetId:i&&s.hostStreetId?s.hostStreetId+'~'+i:s.hostStreetId}));
  const wall=(w:StreetWallRing)=>({...w,outerRing:path(w.outerRing),thickness:w.thickness*k,
    gates:w.gates.map(g=>({...g,position:xy(g.position)})),segments:w.segments?.map(path),
    watergateTowers:w.watergateTowers?.map(xy),bastions:w.bastions?.map(xy),
    moatInnerRing:w.moatInnerRing?.map(xy),moatOuterRing:w.moatOuterRing?.map(xy)});
  const tier=l.tierMeta,structure=l.structure;
  return {...l,
    fineBuildingSeed:fine?undefined:l.fineBuildingSeed,
    junctions:l.junctions?.filter(j=>keep(j.position)).map(j=>({...j,position:xy(j.position),filletRadius:j.filletRadius*k,
      maxHalfWidth:j.maxHalfWidth*k,turnaroundRadius:j.turnaroundRadius&&j.turnaroundRadius*k})),
    culDeSacs:l.culDeSacs?.filter(j=>keep(j.position)).map(j=>({...j,position:xy(j.position),radius:j.radius*k})),
    surveyedTerrain:undefined,surveyedRelief:undefined,districtFrame:{origin:f.origin,zoom:k},metersPerUnit:f.parentMeters/k,
    coreCenter:l.coreCenter&&xy(l.coreCenter),urbanBoundary:l.urbanBoundary?.map(xy),
    wall:l.wall&&wall(l.wall),walls:l.walls?.map(wall),blocks:blocks(l.blocks),
    suburbZones:l.suburbZones&&blocks(l.suburbZones),
    streets:l.streets.flatMap(streets),trees:l.trees?.filter(a=>keep(a.position))
      .map(a=>({...a,position:xy(a.position),radius:a.radius*k})),
    marketStalls:l.marketStalls?.filter(a=>keep(a.center)).map(a=>({...a,center:xy(a.center),width:a.width*k,height:a.height*k})),
    waterFeatures:l.waterFeatures.filter(v=>hit(v.polygon)).map(v=>({...v,polygon:path(v.polygon),
      centerline:v.centerline?.map(xy),riverWidths:v.riverWidths?.map(n=>n*k),piers:v.piers?.map(path),
      banks:v.banks?.filter(b=>hit(b.polygon)).map(b=>({...b,polygon:path(b.polygon),walk:path(b.walk)})),
      tide:v.tide&&{shelf:v.tide.shelf.filter(hit).map(path),flats:v.tide.flats.filter(b=>hit(b.polygon))
        .map(b=>({polygon:path(b.polygon),reeds:b.reeds&&path(b.reeds),creeks:b.creeks.map(path)}))},
      sandbars:v.sandbars?.filter(hit).map(path),bridges:v.bridges?.map(b=>({...b,position:xy(b.position),
        width:b.width*k,length:b.length&&b.length*k}))})),
    metropolis:l.metropolis&&{...l.metropolis,hubs:l.metropolis.hubs.map(xy),axes:l.metropolis.axes.map(path)},
    districtLabels:l.districtLabels?.filter(a=>keep(a.position)).map(a=>({...a,position:xy(a.position)})),
    airports:l.airports?.filter(a=>hit(a.site)).map(a=>({...a,site:path(a.site),position:xy(a.position),
      runway:path(a.runway),...(a.runways?{runways:a.runways.map(path)}:{}),
      ...(a.accessTunnel?{accessTunnel:path(a.accessTunnel)}:{}),
      apron:path(a.apron),terminal:path(a.terminal),loop:path(a.loop),
      taxiways:a.taxiways.map(path),hangars:a.hangars.map(path),stands:path(a.stands)})),
    stationYards:l.stationYards?.filter(y=>hit(y.site)).map(y=>({...y,site:path(y.site),junction:y.junction&&xy(y.junction),
      tracks:y.tracks.map(path),platforms:y.platforms.map(path),hall:path(y.hall),forecourt:path(y.forecourt)})),
    microContours:undefined,
    precincts:l.precincts?.filter(p=>hit(p.polygon)).map(p=>({...p,polygon:path(p.polygon),entrance:xy(p.entrance)})),
    landmarks:l.landmarks?.filter(m=>keep(m.position)||hit(m.footprint)).map(m=>({...m,
      position:xy(m.position),footprint:path(m.footprint),courtyard:m.courtyard?.map(xy),wings:m.wings?.map(path)})),
    verticalLinks:l.verticalLinks?.filter(p=>keep(p.position)).map(p=>({...p,position:xy(p.position)})),
    tierMeta:tier&&{...tier,terraceOuterRing:tier.terraceOuterRing?.map(xy),lowerTierShadowRing:tier.lowerTierShadowRing?.map(xy)},
    island:l.island&&{...l.island,rim:path(l.island.rim)},
    structure:structure&&{...structure,bodies:structure.bodies.map(b=>({...b,rim:path(b.rim),shift:scale(b.shift)})),
      epicentre:structure.epicentre&&xy(structure.epicentre),breaches:structure.breaches.map(path),
      supports:structure.supports.map(xy),lost:structure.lost.flatMap(streets),
      abutments:structure.abutments?.map(a=>({...a,inner:xy(a.inner),outer:xy(a.outer)}))}};
}

export function districtWindow(doc:MapDocumentV1,s:RenderScene,f:AtlasFrame){
  const base=s.streetLayout!;
  const layers=Object.fromEntries(Object.entries(s.streetLayoutsByLayer??{}).map(([id,l])=>[id,projectDistrict(l,f)]));
  const active=layers[f.layer]??projectDistrict(base,f);
  doc.extensions['wms.streetLayout']=deepClone(active) as unknown as Record<string,unknown>;
  doc.extensionsUsed.push('wms.streetLayout');
  if(Object.keys(layers).length){
    doc.extensions['wms.streetLayoutsByLayer']=layers;
    doc.extensionsUsed.push('wms.streetLayoutsByLayer');
  }
  return districtAnchors(active,base,f);
}

export function districtAnchors(active:StreetLayoutScene,base:StreetLayoutScene,f:AtlasFrame){
  const anchors:BoundaryAnchor[]=[];
  for(const street of active.streets){
    if(street.kind!=='rail'&&street.kind!=='arterial')continue;
    const name=street.name?.replace(/^[←↑→↓][^·]*(?:· )?/,'')??'';
    anchors.push(...boundary(f,street.points,street.kind==='rail'?'railway':'road',street.id,[name,name]));
  }
  for(const water of base.waterFeatures){
    if(!water.centerline)continue;
    lines(f,water.centerline).forEach((p,i)=>anchors.push(...boundary(f,p,'river',water.id+'-'+i,['',''])));
  }
  // At this scale several roads often cross in a few pixels. Keep every
  // connection in data, but don't duplicate a sign at the exact same point.
  return anchors.filter((a,i)=>!anchors.slice(0,i).some(b=>b.kind===a.kind&&b.parentRouteId===a.parentRouteId&&dist(a.position,b.position)<.01));
}
