import type { CityBlueprintSpec,IslandBody,MapDocumentV1,StreetLayoutScene,Vec2 } from '../../schema';
import { islandBodies } from '../../engine/world/skyIslands';
import { dist, pointInPolygon } from '../../engine/geometry';
import type { Prng } from '../../engine/prng';
import { closeRing } from './shared';
import { buildSkyLandmarks, buildWards, fillWards } from './skyWards';
import { metropolitanPlan } from './skyNetwork';
import { collapseDeck } from './skyRupture';
import { translateDeck } from '../../engine/world/structure';

function junctions(l:StreetLayoutScene,part='base'){
  return l.streets.filter(s=>s.partId===part&&s.kind!=='passage').flatMap(s=>s.points);
}
function nearest(points:Vec2[],p:Vec2) {
  return points.reduce((a,b)=>dist(a,p)<dist(b,p)?a:b);
}

function connectDecks(doc:MapDocumentV1,l:StreetLayoutScene,upper:StreetLayoutScene,k:number) {
  const roads=junctions(l),points=junctions(upper);
  const c=upper.coreCenter!,rim=upper.island!.rim;
  if(!roads.length||!points.length)throw new Error('没有可连接的街道');
  for(let j=0;j<2;j++){
    const target=rim[(k*9+j*24)%48];
    const near:Vec2=[c[0]+.57*(target[0]-c[0]),c[1]+.57*(target[1]-c[1])];
    const choices=points.filter(p=>pointInPolygon(p,l.island!.rim)&&pointInPolygon(p,rim)
      && l.structure!.supports.every(q=>dist(p,q)>1));
    if(!choices.length&&j)continue;
    const position=choices.length?nearest(choices,near):c;
    const id='shaft-'+k+'-'+j;
    const fromLayerId=l.tierMeta!.layerId,toLayerId=upper.tierMeta!.layerId;
    const link={id,kind:'elevator' as const,fromLayerId,toLayerId,position,direction:'both' as const};
    for(const deck of [l,upper]){
      const start=nearest(deck===l?roads:points,position);
      if(dist(start,position)>0)deck.streets.push({id:id+'-approach',partId:'base',kind:'passage',
        points:[start,position],width:Math.min(1.5,18/l.metersPerUnit!)});
      deck.structure!.supports.push(position);
      deck.verticalLinks!.push({...link,label:deck===l?'上至 '+upper.tierMeta!.shortCode:'下至 '+l.tierMeta!.shortCode});
    }
    doc.verticalPortals!.push({id,label:upper.tierMeta!.label,kind:'elevator',position,fromZLayerId:fromLayerId,toZLayerId:toLayerId});
  }
}

/** Survey in metres, build and connect the complete settlement, then enact a
 * catastrophe. The final map carries the information to inspect earlier states. */
export function floatingCity(doc:MapDocumentV1,bp:CityBlueprintSpec,rng:Prng){
  const {width:w,height:h}=doc.coordinateSystem;
  const c:Vec2=[w/2,h/2];
  const sky={...bp.sky,shapeSeed:bp.sky?.shapeSeed??doc.generator.seed,
    areaKm2:bp.sky?.areaKm2??28,altitudeM:bp.sky?.altitudeM??2400};
  const raw=islandBodies(sky,sky.shapeSeed);
  const mpu=Math.max(...raw.flatMap(b=>b.rim.map(([x,y])=>Math.max(Math.abs(x)/w,Math.abs(y)/h))))/.445;
  doc.coordinateSystem.scale={units:'m',unitsPerLogicalUnit:mpu};
  doc.zLayers=[];
  doc.verticalPortals=[];
  const tiers=[...bp.tiers].sort((a,b)=>a.zIndex-b.zIndex);
  const rise=Math.max(14,Math.round(Math.sqrt(sky.areaKm2)*13));
  const broken=sky.ruined&&sky.disaster==='rupture';
  const decks:StreetLayoutScene[]=[];
  for(const [k,tier] of tiers.entries()){
    const id=tier.id;
    const ratio=k===0||bp.stackMode==='stacked_decks'?1:tier.radiusRatio??1-.55*k/(tiers.length-1);
    const heightM=rise*k;
    const phase=rng.fork('terrace:'+id).range(0,2*Math.PI);
    const parts:IslandBody[]=(k?[raw[0]]:raw).map(b=>{
      const shift:Vec2=broken?[b.shift[0]/mpu,b.shift[1]/mpu]:[0,0];
      // Upper precincts follow their own setbacks inside the lower ledge.
      const rim=closeRing(b.rim.map(([x,y],i):Vec2=>{
        const a=i*Math.PI/24;
        const setback=k&&ratio<1?Math.min(ratio*(1+.106*Math.sin(2*a+phase)+.052*Math.sin(5*a-phase)),
          dist(c,decks[k-1].island!.rim[i])*mpu/Math.hypot(x,y)*.975):ratio;
        return [c[0]+x*setback/mpu-shift[0],c[1]+y*setback/mpu-shift[1]];
      }));
      return {...b,rim,shift,elevationM:b.elevationM+heightM,thicknessM:k?rise*.27:b.thicknessM};
    });
    const edge=parts[0].rim;
    const layout:StreetLayoutScene={cityModel:'floating',style:'sky_island',island:{...sky,rim:edge,altitudeM:sky.altitudeM+heightM},
      settlementKind:sky.ruined?'ruin':'city',coreCenter:c,metersPerUnit:mpu,waterFeatures:[],walls:[],
      streets:[],blocks:[],districtLabels:[],verticalLinks:[],
      structure:{bodies:parts,heightM,supports:[],breaches:[],lost:[],initialBuildings:0,destroyed:0,phase:'aloft'},
      tierMeta:{layerId:id,zIndex:k,shortCode:tier.shortCode,label:tier.label,stackMode:bp.stackMode,
        role:'deck',radiusRatio:ratio,terraceOuterRing:edge,lowerTierShadowRing:decks[k-1]?.island?.rim}};
    for(const body of parts){
      buildWards(layout,body,k,rng.fork(id+':'+body.id));
    }
    metropolitanPlan(layout,rng.fork('metropolis:'+id),!!broken);
    if(k)connectDecks(doc,decks[k-1],layout,k);
    bp.namedStreets.filter(s=>s.tierId===id).forEach((s,i)=>{if(layout.streets[i])layout.streets[i].name=s.name;});
    decks.push(layout);
    doc.zLayers.push({id,label:tier.label,medium:'cloud',kind:'floor',enabled:true,zIndex:k,
      settlements:[],routes:[],extensions:{'wms.tierMeta':{shortCode:tier.shortCode}}});
  }
  buildSkyLandmarks(decks,bp);
  decks.forEach((l,i)=>fillWards(l,rng.fork('plots'+i),i,decks.length));
  const layouts:Record<string,StreetLayoutScene>={};
  for(const l of decks){
    collapseDeck(l,rng.fork('disaster'),decks[0].structure!.epicentre);
    const deck=translateDeck(l,1);
    layouts[l.tierMeta!.layerId]=deck;
  }
  doc.layers={settlements:[],annotations:[],regions:[],realms:[],routes:[]};
  doc.view.activeZLayerId=tiers[0].id;
  doc.view.cityProjection='plan';
  doc.meta.description=[sky.alias,'主岛 '+sky.areaKm2+' km²','参考高度 '+sky.altitudeM+' m',
    sky.ruined?'遗迹':'空中聚落',sky.drifting&&'漂移地点，仅有参考坐标','层高、建筑与演变按种子推算'].filter(Boolean).join(' · ');
  return {base:layouts[tiers[0].id],layouts};
}
