import type { MapDocumentV1, SettlementEntity, Vec2 } from '../../schema';
import { flightPlan } from '../world/platforms';
import { createDefaultWorldZLayers } from '../../schema/atlas';
import type { GeographySite, ReconstructionPlan } from './types';

/** Sky anchors use the same horizontal reference as the survey, but do not
 * seed ground ownership, drainage, urban roads or forced land cells. */
export function placeSkySites(doc:MapDocumentV1,sites:(GeographySite & {position:Vec2})[],
  pairs:ReconstructionPlan['preferredPairs']){
  const aerial=sites.filter(s=>s.sky);
  if(!aerial.length) return;
  doc.zLayers??=createDefaultWorldZLayers();
  let sky=doc.zLayers.find(z=>z.kind==='sky');
  if(!sky){
    sky={id:'sky',kind:'sky',zIndex:1,enabled:true,label:'空岛层'};
    doc.zLayers.push(sky);
  }
  sky.enabled=true;
  sky.medium='cloud';
  sky.settlements=[];
  sky.platforms=[];
  const ground=doc.zLayers.find(z=>z.kind==='surface')?.id??'surface';
  for(const item of aerial){
    const details=item.sky!;
    const name=item.name;
    const id='sky-site-'+sky.settlements.length;
    const s:SettlementEntity={id,name,position:item.position,kind:details.ruined?'ruin':'city',
      status:details.ruined?'ruined':'thriving',source:'manual',importance:4,
      summary:[details.alias,item.summary,details.areaKm2&&details.areaKm2+' km²',details.altitudeM&&'海拔约 '+details.altitudeM+' m',
        details.drifting&&'位置为资料记录时的参考点'].filter(Boolean).join(' · '),
      extensions:{'wms.skySite':{...details,shapeSeed:doc.generator.seed+':'+id}}};
    sky.settlements.push(s);
    const route=flightPlan(doc,s);
    if(route)sky.platforms.push(route);
    for(const p of pairs){
      if(p.kind!=='air_lane' || (p.fromName!==name && p.toName!==name)) continue;
      const other=p.fromName===name?p.toName:p.fromName;
      const port=doc.layers.settlements.find(t=>t.name===other);
      if(!port) continue;
      (doc.verticalPortals??=[]).push({id:'lift-'+id+'-'+port.id,label:port.name+' ⇄ '+name,
        fromZLayerId:ground,toZLayerId:sky.id,position:port.position,kind:'sky_dock',
        fromSettlementId:port.id,toSettlementId:s.id});
    }
  }
}
