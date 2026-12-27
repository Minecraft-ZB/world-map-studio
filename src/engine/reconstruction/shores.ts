import type {MapDocumentV1, RenderedCoastline, RenderScene, Vec2} from '../../schema';
import {computeBBox, dist, pointInPolygon, scaleUnitToMeters, signedPolygonArea} from '../geometry';
import {exactVectorBooleanPolygons} from '../polygonBoolean';
import type {TerrainRaster} from './types';
import type {LocatedSite} from './territory';
import {isSettlement} from './terrain';

export const along = (p:Vec2, d:Vec2, m:number, n=0):Vec2 =>
  [p[0]+m*d[0]-n*d[1], p[1]+m*d[1]+n*d[0]];
export function unit(a:Vec2,b:Vec2):Vec2 {
  const l=dist(a,b);
  return l ? [(b[0]-a[0])/l,(b[1]-a[1])/l] : [1,0];
}
export function foot(p:Vec2,a:Vec2,b:Vec2):Vec2 {
  const u=unit(a,b);
  return along(a,u,Math.min(dist(a,b),Math.max(0,(p[0]-a[0])*u[0]+(p[1]-a[1])*u[1])));
}

// Only retain the small surveyed shapes. The land solver, its cache and
// hand-edited source cells must remain independent of this detail layer.
export interface ShoreDetail { bays:Vec2[][]; lakes:Vec2[][] }
export function readShores(doc:Pick<MapDocumentV1,'extensions'>): ShoreDetail|undefined {
  const raw=doc.extensions['wms.reconstruction']?.shores as ShoreDetail|undefined;
  if (!raw) return;
  const valid=(list:Vec2[][])=>Array.isArray(list)&&list.every(line=>Array.isArray(line)&&line.length>=3&&
    line.every(p=>Array.isArray(p)&&p.length===2&&p.every(Number.isFinite)));
  if (valid(raw.bays)&&valid(raw.lakes)) return {bays:raw.bays,lakes:raw.lakes};
}
function ring(points:Vec2[],id:string,isLake:boolean,isIsland=false):RenderedCoastline {
  return {id,points,isLake,isIsland,bbox:computeBBox(points),area:Math.abs(signedPolygonArea(points))};
}

const cache = new WeakMap<readonly RenderedCoastline[],{key:string,land:RenderedCoastline[]}>();
export function surveyedShores(land:readonly RenderedCoastline[], lakes:readonly RenderedCoastline[], detail?:ShoreDetail) {
  if (!detail) return {land,lakes};
  const key=JSON.stringify(detail.bays);
  let result=cache.get(land);
  if(result?.key!==key){
    // A raster fallback here could erase an entire street map (typically
    // less than one source pixel). Only accept exact cuts open to the sea.
    const fitted=land.flatMap(c=>{
      const cuts=detail.bays.filter(p=>pointInPolygon(p[0],c.points));
      if(!cuts.length)return [c];
      const diff=exactVectorBooleanPolygons([[c.points]],cuts.map(p=>[p]),'difference',0,0);
      if(!diff?.length||diff.some(r=>r.length>1))return [c];
      return diff.sort((a,b)=>Math.abs(signedPolygonArea(b[0]))-Math.abs(signedPolygonArea(a[0])))
        .map(([p],i)=>ring(p,i?c.id+'-part-'+i:c.id,false,c.isIsland||i>0));
    });
    result={key,land:fitted};
    cache.set(land,result);
  }
  const water = [...lakes];
  for (const [i, points] of detail.lakes.entries()) {
    // An arm extending into a mapped lake shares its shoreline. Never
    // leave an interior edge for routing or for the next crop to pick up.
    const existing = water.findIndex(lake => points.some(p => pointInPolygon(p, lake.points)));
    if (existing >= 0) {
      const c = water[existing];
      const union = exactVectorBooleanPolygons([[c.points]], [[points]], 'union', 0, 0);
      if (union?.length === 1 && union[0].length === 1) {
        water[existing] = ring(union[0][0], c.id, true);
        continue;
      }
    }
    water.push(ring(points, 'local-lake-'+i, true));
  }
  return {land:result.land, lakes:water};
}

function nearestShore(p:Vec2,s:RenderScene,land:RenderedCoastline[],raster?:TerrainRaster){
  let best:Vec2|undefined,cost=Infinity;
  for(const c of land){
    if(!pointInPolygon(p,c.points))continue;
    const {width:w,height:h}=s;
    for(let i=1;i<c.points.length;i++){
      const a=c.points[i-1],b=c.points[i],q=foot(p,a,b);
      if(q[0]<=0||q[0]>=w||q[1]<=0||q[1]>=h)continue;
      let d=dist(p,q);
      if(!d||d>=cost)continue;
      const dir=unit(p,q);
      if(pointInPolygon(along(q,dir,.001),c.points))continue;
      // Ocean-facing support beyond the cartographic symbol is a stronger
      // signal than a single dark or white pixel at its centre.
      if(raster){
        const step=Math.sqrt(w*h/s.cells.length);
        for(const x of [.35,.8,1.3])for(const y of [-.33,0,.33]){
          const [u,v]=along(q,dir,x*step,y*step);
          if(u>0&&v>0&&u<w&&v<h&&raster.land[Math.floor(v/h*raster.height)*raster.width+Math.floor(u/w*raster.width)])d+=step*.055;
        }
      }
      if(d<cost){best=q;cost=d;}
    }
  }
  return best;
}

// The raster locates the coastal sector, not individual quay walls. Measure
// how much sea surrounds the source symbol at the spacing of the world mesh.
// An exposed headland has a wider front and less room behind the quay than a
// town set back in a sheltered valley. Ignore off-sheet samples at map edges.
function coastalProfile(p: Vec2, q: Vec2, s: RenderScene, step: number, raster?: TerrainRaster) {
  let count = 0, wet = 0;
  for (const radius of [.5, 1, 1.5, 2]) {
    for (let i = 0; i < 32; i++) {
      const a = i * Math.PI / 16;
      const v: Vec2 = [p[0]+radius*step*Math.cos(a),p[1]+radius*step*Math.sin(a)];
      if (v[0]<0 || v[1]<0 || v[0]>=s.width || v[1]>=s.height) continue;
      const land = raster ? raster.land[Math.floor(v[1]/s.height*raster.height)*raster.width+
        Math.floor(v[0]/s.width*raster.width)] : s.landmasses.some(l => pointInPolygon(v,l.points));
      if (!land) wet++;
      count++;
    }
  }
  const exposure = count ? wet / count : .25;
  const recess = Math.min(1, dist(p,q)/(step*2));
  return {setback:.47 + .08*recess - .32*exposure, width:1.52 + 1.52*exposure};
}

// Local tangent and elliptic head of a sheltered harbour. Beyond the last
// street the banks open out to the surveyed sea, never a closed blue patch.
function inlet(p:Vec2,q:Vec2,km:number,shrink:number,profile={setback:.44,width:1.88}) {
  const n=unit(p,q),d=dist(p,q);
  const k=Math.min(km,d*.62),tip=profile.setback*k;
  const breadth=Math.min(k*profile.width,d*.55)*shrink;
  const bank=(sign:number)=>{
    const pts:Vec2[]=[];
    for(let i=1;i<=24;i++){
      const a=i*Math.PI/48;
      pts.push(along(p,n,tip+k*.92*(1-Math.cos(a)),sign*breadth*Math.sin(a)));
    }
    const reach=d-tip-k*.92;
    for(let i=1;i<=16;i++){
      const t=i/16;
      const phase=p[0]*.17+p[1]*.21;
      const meander=.049*Math.sin(Math.PI*t)*Math.sin(t*7+phase);
      const flare=.16*Math.sin(t*1.57)+.12*t*t+.028*Math.sin(t*11+phase)*t;
      pts.push(along(p,n,d-reach*(1-t),sign*breadth+shrink*reach*(sign*flare+meander)));
    }
    return pts;
  };
  const left=bank(-1),right=bank(1);
  return [along(p,n,tip),...left,along(q,n,Math.min(k+d*.19,d*.24)),...right.reverse(),along(p,n,tip)];
}

function basin(p:Vec2,u:Vec2,km:number,inner:boolean):Vec2[] {
  const points:Vec2[]=[];
  const center=inner?p:along(p,u,2.48*km);
  for(let i=0;i<80;i++){
    const a=i*Math.PI/40,r=1+.057*Math.sin(3*a)+.031*Math.cos(7*a);
    points.push(along(center,u,(inner?3.4:2)*km*r*Math.cos(a),2.9*km*r*Math.sin(a)));
  }
  if(inner){
    // Lake island with a narrow land approach, using a single simple ring.
    for(let i=79;i>=0;i--){
      const a=i*Math.PI/40,r=1+.044*Math.cos(5*a);
      points.push(along(center,u,2.25*km*r*Math.cos(a),1.88*km*r*Math.sin(a)));
    }
  }
  return [...points,points[0]];
}

export function fitShores(doc:MapDocumentV1,s:RenderScene,sites:LocatedSite[],raster?:TerrainRaster) {
  const scale=doc.coordinateSystem.scale,km=1000/(scale.unitsPerLogicalUnit*scaleUnitToMeters(scale.units));
  const step=Math.sqrt(s.width*s.height/s.cells.length);
  const places=sites.filter(a=>isSettlement(a.kind));
  const detail:ShoreDetail={bays:[],lakes:[]},outlets=new Map<string,Vec2>();
  const conflicts=(p:Vec2[])=>places.some(other=>pointInPolygon(other.position,p));
  const unresolved:string[]=[];
  for(const site of places){
    const {position:p,name}=site;
    const kind=site.waterfront??(site.kind==='port'?'sea':undefined);
    if(kind==='sea'||kind==='estuary'){
      const q=nearestShore(p,s,s.landmasses,raster);
      // Contradictory coordinates are not permission to flood a continent.
      if(!q||dist(p,q)>Math.max(2.5*step,km*2)){unresolved.push(name);continue;}
      if(dist(p,q)<.64*km){outlets.set(name,q);continue;}
      const span=site.kind==='capital'?1.42:site.kind==='landmark'||site.kind==='village'?.65:1;
      const profile = coastalProfile(p,q,s,step,raster);
      const cut=[1,.55,.25].map(scale=>inlet(p,q,km*span,scale,profile)).find(c=>!conflicts(c));
      if(!cut){unresolved.push(name);continue;}
      detail.bays.push(cut);outlets.set(name,cut[0]);
    }
    if(kind?.startsWith('lake')){
      let best:Vec2|undefined;
      const target = site.lakeName && sites.find(a => a.kind === 'lake' && a.name === site.lakeName);
      const mapped = target && s.lakes.find(l => pointInPolygon(target.position, l.points));
      const candidates = mapped ? [mapped] : s.lakes;
      for(const c of candidates)for(let i=1;i<c.points.length;i++){
        const q=foot(p,c.points[i-1],c.points[i]);
        if(!best||dist(p,q)<dist(p,best))best=q;
      }
      if(best&&dist(p,best)<km*.65)continue;
      if (mapped && best && kind === 'lake') {
        const arm = inlet(p,best,km,.72);
        if (dist(p,best) <= Math.max(step*2.5,km*2) && !conflicts(arm) &&
            arm.some(pt => pointInPolygon(pt,mapped.points)) &&
            s.landmasses.some(l => arm.every(pt => pointInPolygon(pt,l.points)))) {
          detail.lakes.push(arm);
        } else unresolved.push(name);
        continue;
      }
      const u=kind==='lake-river'?unit([0,0],[.35,1]):best?unit(p,best):[0,1] as Vec2;
      // Route graph terminals attach to the containing cell centre. Align the
      // causeway with that edge rather than an arbitrary compass direction.
      const center=s.mesh.cellCenters[s.mesh.findCell(...p)];
      const bearing=Math.atan2(center[1]-p[1],center[0]-p[0])+Math.PI/80;
      const poly=basin(p,kind==='lake-island'?[Math.cos(bearing),Math.sin(bearing)]:u,km,kind==='lake-island');
      if(!conflicts(poly)&&poly.every(([x,y])=>x>=0&&y>=0&&x<=s.width&&y<=s.height))detail.lakes.push(poly);
      else unresolved.push(name);
    }
  }
  return {detail,unresolved,outlets,km,places,step};
}
