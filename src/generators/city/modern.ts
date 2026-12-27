import { refineRiver } from './metroRiver';
import type { BoundaryAnchor,CityBlueprintSpec,MapDocumentV1,StreetBlockZone,StreetLayoutScene,Vec2 } from '../../schema';
import { dist } from '../../engine/geometry';
import type { Prng } from '../../engine/prng';
import { planDrainage } from './metroDrainage';
import { growthField,metroTier,planMetro } from '../../engine/metro';
import { buildPolyCache, pointInPolyCache, polyCacheWithinDist } from './geometry';
import { buildRibbonPolygon } from './polylineOps';
import { buildWaterStep } from './hydrology';
import { buildMetroNetwork } from './metroNetwork';
import { planDistricts } from './metroDistricts';
import type { ResolvedCityConfig } from './shared';

export function modernCity(doc:MapDocumentV1,bp: CityBlueprintSpec,config:ResolvedCityConfig,
  anchors:readonly BoundaryAnchor[],rng:Prng) {
  const {width:w,height:h}=doc.coordinateSystem;
  const {settlementKind,metersPerUnit}=config;
  const cityScale=bp.cityScale??metroTier(settlementKind);
  const {waterFeatures}=buildWaterStep(w,h,[w/2,h/2],{...config,includeMoat:false,
    ...bp.waterFeatureMode==='none'?{waterFeatureMode:'none',morphology:'organic_medieval'}:{}},anchors,rng);
  if(config.survey&&!config.survey.reconstructed)for(const water of waterFeatures)if(water.kind==='river')refineRiver(water,metersPerUnit);
  if(!config.survey)for(const water of waterFeatures){
    water.bridges=[];
    if(water.kind==='river'&&water.riverWidths&&water.centerline&&water.centerline.length===water.riverWidths.length){
      const factor=Math.min(1,22/metersPerUnit);
      water.riverWidths=water.riverWidths.map(width=>width*factor);
      water.polygon=buildRibbonPolygon(water.centerline,water.riverWidths.map(v=>v/2));
      water.piers=[];
    }
  }
  const wet=waterFeatures.map(f=>buildPolyCache(f.polygon));
  const dry=(p:Vec2)=>wet.every(cache=>!pointInPolyCache(...p,cache)&&!polyCacheWithinDist(...p,cache,6));
  const plan=planMetro(doc.generator.seed,cityScale,w,h,bp.metroForm,p=>dry(p)||(!!config.survey?.mappedMetro&&p[0]===w/2&&p[1]===h/2&&wet.every(c=>!pointInPolyCache(...p,c))),bp.metroForm?undefined:config.survey?.hubs);
  if(bp.waterFeatureMode!=='none'&&!config.survey?.arid&&!config.survey?.reconstructed){
    const channels=planDrainage(w,h,metersPerUnit,waterFeatures,plan.hubs,growthField(plan,w,h),rng.fork('catchment'),config.survey?.ground);
    for(const channel of channels){
      wet.push(buildPolyCache(channel.polygon));
      waterFeatures.push(channel);
    }
  }
  const center=plan.hubs[0];
  const base:StreetLayoutScene={cityModel:'modern',style:'modern_city',settlementKind,
    eraPreset:'modern',metersPerUnit,cityScale,metropolis:plan,coreCenter:center,waterFeatures,
    walls:[],blocks:[],streets:[],districtLabels:[],trees:[]};
  const tubes=buildMetroNetwork(base,plan,w,h,bp,anchors,config.survey);
  planDistricts(base,plan,w,h,rng.fork('neighbourhoods'),config.survey?.ground,tubes.flatMap(t=>t.stops??[]));
  // A tunnel contributes access around stations, never a surface land cut.
  base.streets.push(...tubes);
  // Space the named civic buildings over real, non-industrial blocks.
  // Iteration order alone would put every institution on the western road.
  const central=base.blocks.filter(b=>b.buildings.length&&(b.kind==='core'||b.kind==='commercial'));
  const used:Vec2[]=[];
  for(const lm of bp.landmarks){
    const score=(b:StreetBlockZone)=>{
      const p=b.buildings[0].polygon[0];
      const gap=used.reduce((d,q)=>Math.min(d,dist(p,q)),w);
      return Math.min(0.16*w,gap)-dist(p,center)*0.28;
    };
    const b=central.sort((a,b)=>score(b)-score(a)).shift();
    if(!b) break;
    const building=b.buildings[0];
    if(building.plot) building.plot.use='civic';
    used.push(building.polygon[0]);
    base.districtLabels!.push({kind:b.kind,name:lm.name,position:building.polygon[0]});
  }
  doc.layers={settlements:[],annotations:[],regions:[],realms:[],routes:[]};
  doc.zLayers=[{id:'surface',kind:'surface',label:'地面',enabled:true,zIndex:0,settlements:[],routes:[],extensions:{}}];
  doc.view.activeZLayerId='surface';
  doc.view.eraPreset='modern';
  doc.view.cityProjection='plan';
  return {base,layouts:{surface:base}};
}
