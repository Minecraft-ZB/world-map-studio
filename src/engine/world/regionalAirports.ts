import type {MapDocumentV1,SettlementEntity,Vec2} from '../../schema';
import {dist} from '../geometry';
import {meters} from '../atlas/frame';
import {normalizedElevationToMeters} from '../elevationScale';
import type {HydrologyStageData} from './meshAndElevation';

/** Only called while building a new modern world, before routing roads.
 * The original place-name stream stays stable. Airport candidates compete
 * for a shared regional catchment, independent of municipal street plans. */
export function assignRegionalFields(doc:MapDocumentV1,sites:SettlementEntity[],hydro:HydrologyStageData,
  realmIds:readonly (string|null)[],components:Int32Array){
  const km=meters(doc)/1000;
  const seeds=sites.filter(s=>s.kind==='airport');
  const centres=sites.filter(s=>['capital','city','port'].includes(s.kind)&&s.status==='thriving')
    .sort((a,b)=>(b.population??0)-(a.population??0)||a.id.localeCompare(b.id));
  const {mesh,elevation,seaLevel,biomes,isLand,isLake}=hydro;
  const land:{p:Vec2;cell:number;cost:number}[]=[];
  for(let i=0;i<mesh.cellCount;i++){
    if(!isLand[i]||isLake[i]||['mountain','snow','wetland'].includes(biomes[i]))continue;
    const p:Vec2=[mesh.points[2*i],mesh.points[2*i+1]];
    const h=normalizedElevationToMeters(elevation[i],seaLevel);
    let slope=0;
    for(const j of mesh.cellNeighbors[i]){
      if(!isLand[j])continue;
      const d=dist(p,[mesh.points[2*j],mesh.points[2*j+1]])*km;
      slope=Math.max(slope,Math.abs(h-normalizedElevationToMeters(elevation[j],seaLevel))/Math.max(d,1));
    }
    if(slope>95)continue;
    land.push({cell:i,p,cost:slope*.45+h/250});
  }
  const used:SettlementEntity[]=[];
  for(const city of centres){
    const pop=city.population??0;
    const componentAt=(p:Vec2)=>components[mesh.findCell(...p)]??-1;
    const component=componentAt(city.position);
    if(component<0||pop<1800000||used.some(a=>componentAt(a.position)===component&&
        dist(a.position,city.position)*km<(pop>8500000?92:141)))continue;
    let chosen:typeof land[number]|undefined,score=Infinity;
    for(const v of land){
      const d=dist(v.p,city.position)*km;
      if(components[v.cell]!==component||d<35||d>102||v.cost>score)continue;
      // Regional fields serve multiple towns, outside the detailed urban core.
      if(centres.some(s=>{
        const [x,y]=s.position,half=s.kind==='capital'?62:26;
        return Math.abs(v.p[0]-x)*km<half&&Math.abs(v.p[1]-y)*km<half*.64;
      }))continue;
      const cost=v.cost+Math.abs(d-60)*.52+(realmIds[v.cell]===city.realmId?0:18);
      if(cost>=score||used.some(s=>dist(v.p,s.position)*km<86)||
        sites.some(s=>s.kind!=='airport'&&dist(s.position,v.p)*km<Math.min(35,km*32)))continue;
      score=cost;chosen=v;
    }
    if(!chosen)continue;
    const seed=seeds[used.length];
    const field:SettlementEntity=seed??{id:'settle_'+sites.length,name:city.name+'区域机场',kind:'airport',
      importance:4,status:'thriving',position:chosen.p,source:'generated'};
    field.position=chosen.p;
    field.realmId=realmIds[chosen.cell];
    field.extensions={'wms.airService':{cityId:city.id}};
    if(!seed)sites.push(field);
    used.push(field);
  }
  // Keep numeric settlement ids stable for subsequent port assignment.
  for(const spare of seeds.slice(used.length)){
    spare.kind='town';spare.importance=3;
    spare.name=spare.name.replace(/(国际)?(机场|航空港)$/,'镇');
  }
}
