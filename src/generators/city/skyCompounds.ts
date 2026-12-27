import type { StreetBuildingFootprint,Vec2 } from '../../schema';
import { dist } from '../../engine/geometry';
import { createPrng } from '../../engine/prng';
import { footprint } from './skyWards';

export interface SurveyWing {
  id:string;
  polygon:Vec2[];
  floors:number;
  integrity:number;
  roof:StreetBuildingFootprint['roofForm'];
}

/** Low-detail symbols and surveyed wings use the same parcel plan. */
export function compoundForm(h:StreetBuildingFootprint){
  const rng=createPrng('plan:'+h.id);
  if(h.kind==='workshop'||h.kind==='dock')return rng.chance(.8)?'shed':'court';
  if(h.kind==='core')return rng.chance(.68)?'hall':rng.chance(.55)?'court':'terrace';
  if(h.kind==='commercial')return rng.chance(.72)?'terrace':'court';
  if(h.plot?.use==='villa')return 'court';
  return rng.pick(['court','lane','lane','terrace'] as const);
}

/** A large foundation is a compound. Derive the same permanent wings from
 * its measured frontage at every stage, without storing a city twice per LOD.
 * The entrance faces the gap in the south range; the courtyard stays open. */
export function surveyWings(h:StreetBuildingFootprint,m:number):SurveyWing[]{
  const [a,b,,d]=h.polygon;
  const u=dist(a,b)*m,v=dist(a,d)*m;
  const condition=h.integrity??1;
  if(Math.round(Math.min(u,v)*100)<4800)return [{id:h.id,polygon:h.polygon,floors:h.plot?.floors??2,integrity:condition,roof:h.roofForm}];
  // Quantize lengths for topology only. Microscopic float differences after
  // flight cannot change the number of buildings on the same foundation.
  const rng=createPrng('compound:'+h.id);
  const direction=Math.atan2(b[1]-a[1],b[0]-a[0]);
  const wide=h.kind==='workshop'||h.kind==='dock'||h.kind==='core';
  const depth=Math.min(Math.min(u,v)*.26,rng.range(wide?25:12,wide?39:24));
  const wings:SurveyWing[]=[];
  const add=(x:number,y:number,w:number,height:number)=>{
    const p:Vec2=[a[0]+(b[0]-a[0])*x/u+(d[0]-a[0])*y/v,a[1]+(b[1]-a[1])*x/u+(d[1]-a[1])*y/v];
    const retention=rng.range(.57,1.08);
    wings.push({id:h.id+'-w'+wings.length,polygon:footprint(p,w/m,height/m,direction),
      floors:Math.max(1,(h.plot?.floors??2)+rng.nextInt(-1,1)),
      integrity:condition===1?1:Math.min(condition,condition*retention),roof:rng.pick(['hip','gable','terrace',h.roofForm] as const)});
  };
  // Tenements grow back from the frontage in short rows. Workshops leave
  // loading yards and full-width aisles. Civic plots favour an axial hall.
  const size=Math.round(Math.min(u,v));
  const form=compoundForm(h);
  if(size>=82 && (form==='lane'||form==='terrace'||form==='shed')){
    const back=form==='shed'?rng.range(28,52):rng.range(14,25);
    const rows=Math.max(2,Math.round(Math.round(v)/(back+9)));
    const pitch=v/rows;
    const alley=u*rng.range(.29,.76),gap=form==='shed'?8:5;
    for(let j=0;j<rows;j++){
      const centre=j===0?u*.5:alley+u*.055*Math.sin(j*1.24);
      for(const [start,end] of [[0,centre-gap],[centre+gap,u]]){
        if(form==='lane'&&j>0&&rng.chance(.16))continue;
        const width=end-start;
        const lots=Math.max(1,Math.round(Math.round(width)/(form==='shed'?rng.range(35,73):rng.range(17,36))));
        const frontage=width/lots;
        for(let k=0;k<lots;k++){
          const length=pitch*rng.range(form==='shed'?.55:.48,.84);
          const front=frontage*rng.range(.69,.97);
          const x=start+frontage*(k+.5);
          const y=j*pitch+(j%2?pitch-length/2:length/2);
          add(x,y,front,length);
        }
      }
    }
  }else{
    for(let side=0;side<4;side++){
      const vertical=side>1;
      const length=vertical?v-2*depth:u;
      const bays=Math.max(1,Math.round(Math.round(length*100)/100/(wide?49:26)));
      const n=side===0?2*Math.ceil(bays/2):bays;
      const step=length/n;
      for(let j=0;j<n;j++){
        const entrance=side===0&&(j===Math.floor(n/2)||j+1===Math.floor(n/2));
        const span=step*rng.range(.73,.96)*(entrance?.72:1);
        const back=depth*rng.range(.63,.98);
        const end=(side%2===1);
        if(vertical)add(end?u-back/2:back/2,depth+step*(j+.5),back,span);
        else add(step*(j+.5),end?v-back/2:back/2,span,back);
      }
    }
    if(size>115){
      const iw=u-2*depth,ih=v-2*depth;
      if(form==='hall')add(u*.5,v*.54,iw*.63,ih*.44);
      else{
        const n=rng.nextInt(2,4);
        for(let row=0;row<n;row++){
          const y=depth+(row+.5)*ih/n;
          add(depth+iw*.23,y,iw*rng.range(.19,.39),ih/n*.74);
          if(rng.chance(.81))add(depth+iw*.75,y,iw*rng.range(.16,.45),ih/n*.67);
        }
      }
    }
  }
  return wings;
}
