import type {
  CityBlueprintSpec, CityCompassHint, CityLandmarkRingHint, CityWard, RenderedCityLandmark, SettlementEntity,
  StreetBlockZone, StreetLayoutScene, StreetSegment, StreetWallRing, StreetWaterFeature, Vec2,
} from '../../schema';
import { dist, polygonCentroid } from '../../engine/geometry';
import { buildPolyCache, minDistToOpenRing, pointInPolyCache, polyPolylineCloserThan, polyPolyCloserThan, type PolyCache } from './geometry';
import { buildLandmarkFootprint, getLandmarkHalfSizes } from './landmarksAndPlazas';
import { closeRing, LANDMARK_COLOR_BY_CATEGORY, roundPt, stripClosingDuplicate } from './shared';
import type { MicroTerrainField } from './zoningAndDistricts';
import type { WaterBuildResult } from './hydrology';

type Lot = NonNullable<StreetLayoutScene['precincts']>[number];
type Site = { p: Vec2; ring: CityLandmarkRingHint; elevation: number; bank: number };
export const rect = (x: number, y: number, w: number, h: number): Vec2[] =>
  closeRing([[x-w,y-h],[x+w,y-h],[x+w,y+h],[x-w,y+h]].map(p => roundPt(p as Vec2)));

function target(center: Vec2, d: CityCompassHint | undefined, radius: number): Vec2 {
  const x = d?.includes('east') ? 1 : d?.includes('west') ? -1 : 0;
  const y = d?.includes('south') ? 1 : d?.includes('north') ? -1 : 0;
  const r = radius / (Math.hypot(x,y) || 1);
  return [center[0] + x * r, center[1] + y * r];
}

/** A named shop still occupies one plot. Fallback sizes are estimates in metres,
 * not multiples of the symbol size or of the map resolution. */
export function buildingSize(spec: CityBlueprintSpec['landmarks'][number]): Vec2 | undefined {
  if (spec.dimensionsMeters) return spec.dimensionsMeters;
  const n=spec.name;
  if (/铺$|商店|裁缝店|小店|面包房|茶馆|药房|理发店|咖啡馆|\b(shop|bakery|tailor|cafe)\b/i.test(n)) return [11,17];
  if (/客栈|旅店|酒馆|旅舍|\b(inn|tavern)\b/i.test(n)) return [20,26];
  if (/船厂|造船坞|货场|\bshipyard\b/i.test(n)) return [112,78];
  if (/军营|兵营|\bbarracks\b/i.test(n)) return [96,68];
  if (spec.category==='harbor' || /(?:群|街区|片区|园区|作坊区|港|工业区)$/.test(n)) return;
  if (/(?:工坊|作坊|铁匠铺)$|\b(workshop|smithy)\b/i.test(n)) return [24,29];
  if (/银行|商行|\bbank\b/i.test(n)) return [39,31];
  if (spec.category==='custom' && spec.size!=='monumental') return [36,27];
  return undefined;
}

/** A ward is defined by containment, independent of which role a wall artist uses. */
function membership(walls: PolyCache[], exterior: boolean, center: Vec2, radius: number) {
  return (p: Vec2): CityLandmarkRingHint => {
    if (exterior && walls.length && !pointInPolyCache(...p, walls[0])) return 'outer';
    if (walls.length > 1) {
      if (pointInPolyCache(...p, walls[walls.length-1])) return 'inner';
      if (!exterior && walls.length > 2 && !pointInPolyCache(...p, walls[1])) return 'outer';
      if (exterior) return 'middle';
    }
    const r = dist(center,p)/radius;
    return r < 0.34 && walls.length < 2 ? 'inner' : r < 0.74 || exterior ? 'middle' : 'outer';
  };
}

export function planCivicSites(bp: CityBlueprintSpec, walls: StreetWallRing[], boundary: Vec2[],
  water: WaterBuildResult, terrain: MicroTerrainField, center: Vec2, mpu: number, streets: StreetSegment[] = []) {
  const plan = bp.spatialPlan;
  const limits = buildPolyCache(boundary);
  const rings = walls.map(w => buildPolyCache(w.outerRing));
  const radius = (limits.maxY - limits.minY) / 2;
  const ringOf = membership(rings, !!plan?.extramural, center, radius);
  const sites: Site[] = [];
  const pitch = Math.max(7, radius/36);
  const wet = water.waterFeatures.map(w => buildPolyCache(w.polygon));
  const hasNamedRiver = plan?.river && water.waterFeatures.some(w => w.name === plan.river);
  const navigable = water.waterFeatures.map(w => hasNamedRiver ? w.name === plan?.river : w.kind !== 'pond');
  const add = (p: Vec2) => {
    if (!pointInPolyCache(...p, limits) || wet.some(w => pointInPolyCache(...p,w))) return;
    const bank = Math.min(...wet.map((w,i) =>
      !navigable[i] ? Infinity : minDistToOpenRing(...p,w.open)), 1000);
    sites.push({ p, ring: ringOf(p), elevation: terrain.sampleMeters(...p), bank });
  };
  add(roundPt(center));
  for (let y = limits.minY + pitch; y < limits.maxY; y += pitch)
    for (let x = limits.minX + pitch; x < limits.maxX; x += pitch) add(roundPt([x,y]));
  // Sample both banks more closely than the city grid. A viable quay may be only a few metres wide.
  if (bp.landmarks.some(l => l.category === 'harbor')) {
    const base = sites.filter(s => s.bank <= 78);
    for (const {p:[x,y]} of base) for (const i of [-1,0,1]) for (const j of [-1,0,1]) {
      if (i || j) add(roundPt([x+pitch*i/3,y+pitch*j/3]));
    }
  }
  const landmarks: RenderedCityLandmark[] = [];
  const precincts: Lot[] = [];
  const planningWarnings: string[] = [];
  const settlements: SettlementEntity[] = [];
  const tier = bp.tiers.find(t => t.zIndex === 0) ?? bp.tiers[0];
  const weight = (c: string) => c === 'palace' ? 3 : c === 'harbor' ? 2 : c === 'market' ? 1 : 0;
  const avoid = [...water.quayStreets.map(st => st.points), ...water.bridgeSpecs.map(s => [s.a,s.b])];
  // Keep both bridge approaches clear before cutting cross-town avenues.
  for (const br of water.bridgeSpecs) {
    const extend=(p:Vec2,q:Vec2):Vec2 => {
      const f=36/Math.max(1,dist(p,q));
      return [p[0]+(p[0]-q[0])*f,p[1]+(p[1]-q[1])*f];
    };
    avoid.push([extend(br.a,br.b),extend(br.b,br.a)]);
  }
  const accepted = (p: Vec2, box: Vec2[]) => {
    if (box.some(v => !pointInPolyCache(...v,limits))) return false;
    if (rings.some((r,i) => polyPolylineCloserThan(box, walls[i].outerRing, walls[i].thickness/2 + 5) ||
        (walls[i].moatOuterRing && polyPolylineCloserThan(box,walls[i].moatOuterRing!,5)) ||
        (pointInPolyCache(...p,r) !== pointInPolyCache(...box[0],r)))) return false;
    return !wet.some(w=>polyPolyCloserThan(box,w.open,4)) && !avoid.some(line=>polyPolylineCloserThan(box,line,4)) &&
      !precincts.some(l=>polyPolyCloserThan(box,l.polygon,13));
  };
  for (const spec of bp.landmarks.filter(s => s.tierId === tier.id).sort((a,b)=>weight(b.category)-weight(a.category))) {
    const metres = buildingSize(spec);
    const frontageLot = metres && Math.max(...metres)<=29;
    const central = spec.category === 'palace' || spec.compassHint === 'center';
    const port = spec.category === 'harbor';
    const ring = spec.ringHint === 'palace' ? 'inner' : spec.ringHint ?? (central && spec.category === 'palace' ? 'inner' : undefined);
    const sizes = ['monumental','large','medium','small'] as const;
    let size = spec.size ?? 'medium';
    let hw=0, hh=0, margin=0;
    const origin = target(center, spec.compassHint, radius * (ring === 'inner' ? 0.18 : ring === 'outer' ? 0.87 : 0.58));
    const high = /最高处|制高点|山巅|最高点|hilltop/i.test(spec.summary ?? '');
    const score = (s: Site) => {
      const d = dist(s.p,origin);
      const band = Math.abs(dist(s.p,center) - radius * (ring === 'inner' ? 0.17 : ring === 'outer' ? 0.84 : 0.56));
      const separation = Math.min(100, ...landmarks.map(l=>dist(l.position,s.p)));
      const approach = frontageLot && streets.length
        ? Math.min(...streets.filter(st=>st.kind!=='rail').map(st=>nearest(s.p,st.points)?.distance ?? Infinity))
        : 0;
      return (frontageLot ? Math.min(approach,120)*5 : 0) + (port ? s.bank * 14 : 0) + (central || spec.compassHint ? d : band + d * 0.1) -
        (high ? s.elevation * 3.5 : 0) - (central ? 0 : separation * 0.72);
    };
    const possible = sites.filter(s => (!ring || ring === s.ring) && (!port || s.bank < 88))
      .map(s => ({s, cost: score(s)})).sort((a,b)=>a.cost-b.cost);
    // Where the waterfront is tight, reduce the parcel before relaxing ANY placement rules.
    // A small citadel in the intended ward is preferable to a large one outside its gates.
    let found: typeof possible[number] | undefined;
    for (const candidate of metres ? [size] : sizes.slice(sizes.indexOf(size))) {
      size=candidate;
      [hw,hh]=metres ? [metres[0]/(2*mpu),metres[1]/(2*mpu)] : getLandmarkHalfSizes(size,mpu);
      margin = Math.min(central ? 12 : spec.category === 'market' ? 10 : 6, Math.max(6,hh/2));
      if (metres) margin=frontageLot ? 2.5/mpu : Math.max(1.8,6/mpu);
      found = possible.find(({s}) => (!port || s.bank <= Math.max(hw,hh)+margin+26) &&
        (!frontageLot || streets.every(st=>!polyPolylineCloserThan(rect(...s.p,hw+margin,hh+margin),st.points,st.width/2+0.5))) &&
        accepted(s.p,rect(...s.p,hw+margin,hh+margin)));
      if (found) break;
    }
    if (!found) {
      planningWarnings.push(spec.name + ' 缺少符合城区、水岸与用地要求的空地');
      continue;
    }
    const position = found.s.p;
    const [x,y] = position;
    const polygon = rect(x,y,hw+margin,hh+margin);
    const entrance = roundPt([x,y+hh+margin]);
    const id = spec.id, category = spec.category;
    const entityId = 'lm-ent-' + tier.id + '-' + id;
    const colors = LANDMARK_COLOR_BY_CATEGORY[category];
    const shape = buildLandmarkFootprint(x,y,size,category,0,mpu);
    if(metres) {
      const [w,h]=getLandmarkHalfSizes(size,mpu);
      const fit=(p:Vec2)=>roundPt([x+(p[0]-x)*hw/w,y+(p[1]-y)*hh/h]);
      shape.footprint=shape.footprint.map(fit);
      if(shape.wings) shape.wings=shape.wings.map(line=>line.map(fit));
    }
    precincts.push({ id, polygon, entrance, purpose:category, ...(frontageLot?{frontageLot:true}:{}) });
    landmarks.push({ id, entityId, name:spec.name, category, size, position, ...shape, courtyard:polygon,
      roofColor:colors.roof, accentColor:colors.accent, summary:spec.summary });
    settlements.push({ id:entityId, name:spec.name, kind:'landmark', position, importance:central ? 4 : 3,
      population:0, status:'thriving', source:'generated',
      extensions: {'wms.landmark': {landmarkId:id, category, size, tierId:tier.id, summary:spec.summary}} });
    if (port) addPiers(position,water.waterFeatures.filter((_,i)=>navigable[i]));
  }
  return { landmarks, settlements, precincts, planningWarnings, ringOf, radius, center };
}

function addPiers(port: Vec2, waters: StreetWaterFeature[]) {
  const candidates = waters.filter(w=>w.kind!=='pond').map(w=>({ w, distance:minDistToOpenRing(...port,w.polygon) }));
  const water = candidates.sort((a,b)=>a.distance-b.distance)[0]?.w;
  if (!water) return;
  const cache = buildPolyCache(water.polygon);
  const bank = cache.open;
  const closest = nearest(port, closeRing(bank));
  if (!closest) return;
  const [x,y] = closest.p;
  const d = dist(port,closest.p) || 1;
  const u = (x-port[0])/d, v = (y-port[1])/d;
  const at = (i: number,j: number): Vec2 => roundPt([x+i*u-j*v,y+i*v+j*u]);
  for (const j of [-10,0,10]) {
    let len=3;
    while (len<17 && pointInPolyCache(...at(len+1,j),cache)) len++;
    if (len < 6 || water.bridges?.some(b=>dist(b.position,at(len,j))<14)) continue;
    const pier=closeRing([at(-3,j-1.6),at(len,j-1.6),at(len,j+1.6),at(-3,j+1.6)]);
    if(!water.piers?.some(p=>polyPolyCloserThan(p,pier,2))) (water.piers ??= []).push(pier);
  }
}

export function nearest(p: Vec2,line: Vec2[]) {
  let best: {p:Vec2;distance:number}|undefined;
  for (let i=1;i<line.length;i++) {
    const [x,y]=line[i-1], dx=line[i][0]-x, dy=line[i][1]-y;
    const t=Math.min(1,Math.max(0,((p[0]-x)*dx+(p[1]-y)*dy)/(dx*dx+dy*dy||1)));
    const pt: Vec2=roundPt([x+dx*t,y+dy*t]);
    const d=dist(pt,p);
    if (!best || d<best.distance) best={p:pt,distance:d};
  }
  return best;
}

export type CivicPlan = ReturnType<typeof planCivicSites>;

/** Each named ward is a place on its own side of the boundary, even when zones share a palette. */
export function settleWards(wards: CityWard[], plan:CivicPlan, blocks:StreetBlockZone[], streets:StreetSegment[]) {
  const candidates = blocks.filter(b=>!['farm','park','plaza'].includes(b.kind)).map(b=>{
    const p=polygonCentroid(stripClosingDuplicate(b.polygon));
    return {b,p,ring:plan.ringOf(p)};
  });
  const labels: NonNullable<StreetLayoutScene['districtLabels']>=[];
  const assignments = new Map<StreetBlockZone, number>();
  for (const w of wards) {
    const band=w.ring==='outer' ? 0.86 : w.ring==='inner' ? 0.17 : 0.52;
    const goal=target(plan.center,w.direction,band*plan.radius);
    const score=(p:Vec2) => (w.direction ? dist(goal,p) : Math.abs(dist(p,goal)-plan.radius*band))
      + Math.max(0,84-Math.min(90,...labels.map(l=>dist(l.position,p))))*3;
    const best=candidates.filter(c=>!w.ring || c.ring===w.ring).map(c=>({c,cost:score(c.p)}))
      .sort((a,b)=>a.cost-b.cost)[0]?.c;
    if (!best) continue;
    if (w.street) {
      const s=streets.filter(st=> !st.name && (st.kind==='alley'||st.kind==='street') &&
        st.points.every(p=>plan.ringOf(p)===best.ring)).map(st=>({st,cost:dist(st.points[0],best.p)-
          Math.min(55,dist(st.points[0],st.points.at(-1)!))*0.62})).sort((a,b)=>a.cost-b.cost)[0]?.st;
      if (s) { s.name=w.name; s.isLandmarkStreet=true; }
    } else labels.push({ name:w.name, position:roundPt(best.p), kind:best.b.kind, ringRole:best.ring, zoneArchetype:w.zone });
    if (w.zone) for (const {b,p,ring} of candidates) {
      const d=dist(p,best.p);
      if (ring!==best.ring || d>(assignments.get(b) ?? plan.radius*(w.street?0.18:0.31))) continue;
      assignments.set(b,d);
      b.zoneArchetype=w.zone;
      b.development=w.zone==='workshop_harbor'?'industrial':w.zone==='noble_wealthy'?'garden':(ring==='inner'||b.development==='historic')?'historic':'extension';
      b.kind=w.zone==='commercial_bustling' ? 'commercial' : w.zone==='workshop_harbor' ? 'workshop' :
        w.zone==='royal_civic' ? 'core' : 'residential';
    }
  }
  return labels;
}
