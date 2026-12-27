import type { Vec2 } from '../schema/types';
import type { PathfindingTerrain } from './pathfinding';
import { dist, vertexKey } from './geometry';
import { normalizedElevationToMeters } from './elevationScale';
import { MinHeap } from './heap';

type Segment = [Vec2, Vec2];
type Edge = { to: number; road: number; rail: number; used: number };
type Point = { p: Vec2; z: number; high: number; cell: number; edges: Edge[] };

// Horizontal buckets accelerate both ray casting and exact segment checks.
// Testing only the cell mask misses thin coves and sub-cell custom lakes.
function indexLines(lines: readonly Vec2[][], closed: boolean) {
  const rows = new Map<number, Segment[]>();
  const row = (y: number) => Math.floor(y / 16);
  for (const line of lines) {
    for (let i = closed ? 0 : 1; i < line.length; i++) {
      const a = line[i];
      const b = line[(i + line.length - 1) % line.length];
      const seg: Segment = [a, b];
      for (let r = row(Math.min(a[1], b[1])); r <= row(Math.max(a[1], b[1])); r++) {
        if (!rows.has(r)) rows.set(r, []);
        rows.get(r)!.push(seg);
      }
    }
  }
  const side = (a: Vec2, b: Vec2, p: Vec2) =>
    (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
  return {
    contains([x, y]: Vec2) {
      let inside = false;
      for (const [a, b] of rows.get(row(y)) ?? []) {
        if ((a[1] > y) !== (b[1] > y) &&
          x < a[0] + (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1])) inside = !inside;
      }
      return inside;
    },
    crosses(a: Vec2, b: Vec2) {
      const x0 = Math.min(a[0], b[0]), x1 = Math.max(a[0], b[0]);
      const y0 = Math.min(a[1], b[1]), y1 = Math.max(a[1], b[1]);
      for (let r = row(y0); r <= row(y1); r++) {
        for (const [c, d] of rows.get(r) ?? []) {
          if (Math.max(c[0], d[0]) < x0 || Math.min(c[0], d[0]) > x1 ||
              Math.max(c[1], d[1]) < y0 || Math.min(c[1], d[1]) > y1) continue;
          if (side(a, b, c) * side(a, b, d) <= 0 && side(c, d, a) * side(c, d, b) <= 0) return true;
        }
      }
      return false;
    },
  };
}

export function gradeCost(rail: boolean, slope: number, high: number): number {
  if (rail) return 1 + slope * 110 + slope * slope * 1000 +
    (high > 2300 ? 200 : high > 1700 ? 60 : 0);
  return 1 + slope * 48 + slope * slope * 360 +
    (high > 2600 ? 100 : high > 2000 ? 35 : 0);
}

/** One planar fan per dry Voronoi cell. Adjacent cells share the same
 * midpoint object, so a branch can join an existing trunk at an exact vertex. */
export function buildTerrainGraph(
  terrain: PathfindingTerrain,
  sites: readonly Vec2[],
  crossesExisting?: (a: Vec2, b: Vec2) => boolean,
) {
  const { mesh, isLand, isLake, elevation, seaLevel } = terrain;
  const { cellCount, cellCenters, cellNeighbors, cellPolygons } = mesh;
  const meters = terrain.metersPerUnit ?? 2500;
  const land = indexLines(terrain.landPolygons ?? [], true);
  const lakes = indexLines(terrain.lakePolygons ?? [], true);
  const rivers = indexLines(terrain.rivers?.map(r => r.points) ?? [], false);
  const dry = (p: Vec2) => (!terrain.landPolygons?.length || land.contains(p)) && !lakes.contains(p);
  const safe = (a: Vec2, b: Vec2) => !land.crosses(a, b) && !lakes.crosses(a, b) && !crossesExisting?.(a, b);
  const channels = new Uint8Array(cellCount).fill(3);
  const queue: number[] = [];
  for (const river of terrain.rivers ?? []) {
    for (const p of river.points) {
      const i = mesh.findCell(...p);
      if (i >= 0 && channels[i] !== 0) { channels[i] = 0; queue.push(i); }
    }
  }
  for (let k = 0; k < queue.length; k++) {
    const i = queue[k];
    if (channels[i] >= 2) continue;
    for (const j of cellNeighbors[i]) {
      if (isLand[j] && channels[j] > channels[i] + 1) {
        channels[j] = channels[i] + 1;
        queue.push(j);
      }
    }
  }
  const points: Point[] = [];
  const add = (p: Vec2, z: number, cell: number, high = z) => points.push({ p, z, cell, high, edges: [] }) - 1;
  const connect = (i: number, j: number) => {
    if (i < 0 || j < 0 || i === j) return;
    const a = points[i], b = points[j];
    const length = dist(a.p, b.p);
    if (length < 1e-5 || !safe(a.p, b.p)) return;
    const high = Math.max(a.high, b.high);
    const slope = Math.abs(a.z - b.z) / (meters * length);
    const ring = Math.min(channels[a.cell], channels[b.cell]);
    const bridge = rivers.crosses(a.p, b.p);
    const flat = slope < 0.012 && high <= 500 && Math.min(a.z, b.z) >= 100;
    const valley = slope < 0.018 && high < 1250 && (ring === 1 || ring === 2);
    const discount = !bridge && (valley || flat) ? 0.62 : 1;
    const cost = (rail: boolean) =>
      length * (discount * gradeCost(rail, slope, high) + (bridge ? 3.5 : 0));
    const road = cost(false), rail = cost(true);
    a.edges.push({ to: j, road, rail, used: 0 });
    b.edges.push({ to: i, road, rail, used: 0 });
  };
  const centers = new Int32Array(cellCount).fill(-1);
  const z = Float64Array.from(elevation, e => normalizedElevationToMeters(e, seaLevel));
  const portals: number[][] = Array.from({ length: cellCount }, () => []);
  const shared = new Map<string, number>();
  for (let i = 0; i < cellCount; i++) {
    if (!isLand[i] || isLake[i]) continue;
    if (dry(cellCenters[i])) centers[i] = add(cellCenters[i], z[i], i);
    const poly = cellPolygons[i];
    for (let k = 0; k < poly.length; k++) {
      const a = poly[k], b = poly[(k + 1) % poly.length];
      if (dist(a, b) < 0.01) continue;
      const mid: Vec2 = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      const key = vertexKey(mid);
      const other = shared.get(key);
      if (other === undefined) { shared.set(key, i); continue; }
      if (other === i || !dry(mid)) continue;
      const id = add(mid, (z[i] + z[other]) * 0.5, i, Math.max(z[i], z[other]));
      portals[i].push(id);
      portals[other].push(id);
    }
  }
  for (let i = 0; i < cellCount; i++) {
    const gates = portals[i];
    if (!gates.length) continue;
    const [x, y] = cellCenters[i];
    const angle = (k: number) => Math.atan2(points[k].p[1] - y, points[k].p[0] - x);
    gates.sort((a, b) => angle(a) - angle(b));
    for (let k = 0; k < gates.length; k++) {
      const g = gates[k], h = gates[(k + 1) % gates.length];
      connect(centers[i], g);
      // Only shortcut through the wedge between consecutive spokes.
      const turn = (angle(h) - angle(g) + 2 * Math.PI) % (2 * Math.PI);
      if (turn > 0 && turn < Math.PI * 0.83) connect(g, h);
    }
  }
  const terminals = sites.map(p => {
    const cell = mesh.findCell(...p);
    if (cell < 0 || !isLand[cell] || isLake[cell] || !dry(p)) return -1;
    const center = centers[cell];
    if (center >= 0 && dist(p, points[center].p) < 0.01) return center;
    const t = add(p, z[cell], cell);
    connect(t, center);
    for (const gate of portals[cell]) connect(t, gate);
    return t;
  });
  const costs = new Float64Array(points.length);
  const done = new Uint8Array(points.length);
  const parent = new Int32Array(points.length);
  const heap = new MinHeap();
  // A target-free search gives exact geodesic costs for Kruskal and Gabriel.
  // A targeted search uses an admissible A* bound even along discounted trunks.
  function search(start: number, rail: boolean, end = -1) {
    costs.fill(Infinity);
    if (start < 0) return;
    parent.fill(-1);
    done.fill(0);
    heap.clear();
    costs[start] = 0;
    heap.push(start, 0);
    while (heap.size) {
      const u = heap.pop();
      if (u === end) return;
      if (done[u]) continue;
      done[u] = 1;
      for (const e of points[u].edges) {
        if (done[e.to]) continue;
        // Keep each mode's right of way separate unless the terrain forces a shared pass.
        const sameMode = e.used & (rail ? 2 : 1);
        const multiplier = end < 0 ? 1 : sameMode ? 0.78 : e.used ? 2.6 : 1;
        const cost = costs[u] + (rail ? e.rail : e.road) * multiplier;
        if (cost >= costs[e.to]) continue;
        costs[e.to] = cost;
        parent[e.to] = u;
        const estimate = end < 0 ? 0 : dist(points[e.to].p, points[end].p) * 0.35;
        heap.push(e.to, cost + estimate);
      }
    }
  }
  return {
    // A documented fixed crossing is scoped to one service. Do not add a
    // permanent graph edge that would let unrelated roads cross the ocean.
    crossing(u:number,v:number,rail:boolean) {
      const start=terminals[u], end=terminals[v];
      if(start<0 || end<0 || !terrain.landPolygons?.length) return;
      const span=dist(points[start].p,points[end].p);
      const coast=(root:number)=>{
        search(root,rail);
        const result:number[]=[];
        for(let i=0;i<centers.length;i++){
          const id=centers[i];
          if(id>=0 && Number.isFinite(costs[id]) && dist(points[id].p,points[root].p)<span*1.4
            && cellNeighbors[i].some(j=>!isLand[j] && !isLake[j])) result.push(id);
        }
        if(Number.isFinite(costs[root===start?end:start])) return [];
        return result.sort((a,b)=>costs[a]-costs[b]).slice(0,160);
      };
      const left=coast(start);
      if(!left.length) return;
      const leftCosts=costs.slice(), leftPrev=parent.slice();
      const right=coast(end);
      let best=Infinity, match: [number,number,Vec2,Vec2]|undefined;
      for(const a of left) for(const b of right){
        const p=points[a].p,q=points[b].p;
        const d=dist(p,q);
        const score=leftCosts[a]+costs[b]+d*5;
        if(score>=best || d>span*1.25 || lakes.crosses(p,q)) continue;
        const at=(t:number):Vec2=>[p[0]+(q[0]-p[0])*t,p[1]+(q[1]-p[1])*t];
        const steps=Math.max(16,Math.ceil(d*3));
        const cuts:Vec2[]=[];
        let inside=true;
        for(let i=1;i<=steps && cuts.length<=2;i++){
          if(land.contains(at(i/steps))===inside) continue;
          let lo=(i-1)/steps,hi=i/steps;
          for(let j=0;j<14;j++){
            const mid=(lo+hi)/2;
            if(land.contains(at(mid))===inside) lo=mid; else hi=mid;
          }
          cuts.push(at(inside?lo:hi));
          inside=!inside;
        }
        if(cuts.length!==2) continue;
        best=score;
        match=[a,b,cuts[0],cuts[1]];
      }
      if(!match) return;
      const trace=(id:number,parents:Int32Array)=>{
        const path:Vec2[]=[];
        for(let i=id;i>=0;i=parents[i]) path.push(points[i].p);
        return path;
      };
      const [a,b,from,to]=match;
      return {from,to,path:[...trace(a,leftPrev).reverse(),from,to,...trace(b,parent)]};
    },
    // Relax stair steps inside the traversed cells. Junctions are fixed, and
    // every use of a shared vertex receives the very same adjusted coordinate.
    pinCorridor(path: Vec2[], prior: Vec2[], pinned: Map<Vec2, Vec2>) {
      const span = Math.sqrt(mesh.width * mesh.height / mesh.cellCount) * 0.42;
      if (prior.some((p, i) => dist(path[i], p) > span || !dry(p) || (i > 0 && !safe(prior[i - 1], p)))) return;
      for (let i = 1; i < path.length - 1; i++) pinned.set(path[i], prior[i]);
    },
    fitCorridors(paths: Vec2[][], pinned = new Map<Vec2, Vec2>()) {
      const adj = new Map<Vec2, Set<Vec2>>();
      const fixed = new Set(sites);
      // Railways and trunk roads are passed first. At a turnout, round the
      // through line and carry every connected branch to the same new point.
      const through = new Map<Vec2, Segment>();
      const link = (a: Vec2, b: Vec2) => {
        if (!adj.has(a)) adj.set(a, new Set());
        adj.get(a)!.add(b);
      };
      for (const path of paths) {
        fixed.add(path[0]);
        fixed.add(path[path.length - 1]);
        for (let i = 1; i < path.length; i++) {
          if (i + 1 < path.length && !through.has(path[i])) {
            through.set(path[i], [path[i - 1], path[i + 1]]);
          }
          link(path[i - 1], path[i]);
          link(path[i], path[i - 1]);
        }
      }
      const positions = new Map(pinned);
      for (const p of pinned.keys()) fixed.add(p);
      const at = (p: Vec2) => positions.get(p) ?? p;
      const crosses = (a: Vec2, b: Vec2, c: Vec2, d: Vec2) => {
        if (Math.min(a[0], b[0]) >= Math.max(c[0], d[0]) || Math.max(a[0], b[0]) <= Math.min(c[0], d[0]) ||
          Math.min(a[1], b[1]) >= Math.max(c[1], d[1]) || Math.max(a[1], b[1]) <= Math.min(c[1], d[1])) return false;
        const side = (p: Vec2, q: Vec2, r: Vec2) =>
          (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
        return side(a,b,c) * side(a,b,d) < 0 && side(c,d,a) * side(c,d,b) < 0;
      };
      const localEdges = new Map<Vec2, Segment[]>();
      const segments: Segment[] = [];
      for (const [a, others] of adj) {
        for (const b of others) if (a[0] < b[0] || (a[0] === b[0] && a[1] < b[1])) segments.push([a,b]);
      }
      const spacing = Math.sqrt(mesh.width * mesh.height / mesh.cellCount);
      for (let pass = 0; pass < 4; pass++) {
        for (const [p, others] of adj) {
          const trunk = through.get(p);
          if (!trunk || fixed.has(p)) continue;
          const [first, last] = trunk;
          const a = at(first), b = at(last), cur = at(p);
          const heights = [p, ...others].map(q => z[mesh.findCell(...q)]);
          const relief = Math.max(...heights) - Math.min(...heights);
          // Preserve the exact pass at steep turnouts. Smoothing it towards
          // the through line can make a side road cut across a cliff.
          if (others.size > 2 && relief > 200) continue;
          const weight = 0.34 / (1 + (relief / 180) ** 2);
          const candidate: Vec2 = [
            cur[0] + (a[0] + b[0] - 2 * cur[0]) * weight,
            cur[1] + (a[1] + b[1] - 2 * cur[1]) * weight,
          ];
          if (dist(p, candidate) > spacing * 0.42 || !dry(candidate)) continue;
          const arms = Array.from(others, at);
          if (arms.some(q => !safe(q, candidate) ||
              (!rivers.crosses(q, cur) && rivers.crosses(q, candidate)))) continue;
          const id = mesh.findCell(...candidate);
          if (id < 0 || !isLand[id] || isLake[id] || z[id] > z[mesh.findCell(...p)] + 100) continue;
          // Check the entire replacement segment, not just its endpoints:
          // a short corner may cross a cell that was never on this path.
          if (arms.some(q => {
            const steps = Math.ceil(dist(q, candidate) / 1.5);
            const max = Math.max(z[mesh.findCell(...q)], z[id], z[mesh.findCell(...p)]) + 100;
            for (let i = 1; i < steps; i++) {
              const t = i / steps;
              const j = mesh.findCell(q[0] + t * (candidate[0] - q[0]), q[1] + t * (candidate[1] - q[1]));
              if (j < 0 || z[j] > max || isLake[j] || !isLand[j]) return true;
            }
            return false;
          })) continue;
          if (!localEdges.has(p)) {
            localEdges.set(p, segments.filter(([c, d]) => c !== p && d !== p &&
              Math.abs(p[0] - c[0]) <= spacing * 4 && Math.abs(p[1] - c[1]) <= spacing * 4));
          }
          if (localEdges.get(p)!.some(([c, d]) => arms.some(q => crosses(q, candidate, at(c), at(d))))) continue;
          positions.set(p, candidate);
        }
      }
      // A short shared section between two turnouts needs its own centre point.
      // Otherwise interpolating either route bends the same track in opposite
      // directions, creating a fictitious crossing halfway along it.
      const doubleJunction = (a:Vec2,b:Vec2) => (adj.get(a)?.size ?? 0)>2 && (adj.get(b)?.size ?? 0)>2;
      for (const path of paths) {
        const fitted:Vec2[]=[];
        for (let i=0;i<path.length;i++) {
          const p=at(path[i]);
          if(i && doubleJunction(path[i-1],path[i])) {
            const q=at(path[i-1]);
            fitted.push([(p[0]+q[0])/2,(p[1]+q[1])/2]);
          }
          fitted.push(p);
        }
        path.splice(0,path.length,...fitted);
      }
    },
    heights: terminals.map(i => i < 0 ? Infinity : points[i].z),
    matrix(rail: boolean) {
      return terminals.map(t => {
        search(t, rail);
        return Float64Array.from(terminals, v => v < 0 ? Infinity : costs[v]);
      });
    },
    path(u: number, v: number, rail: boolean): Vec2[] | null {
      const start = terminals[u], end = terminals[v];
      if (start < 0 || end < 0 || start === end) return null;
      search(start, rail, end);
      if (!Number.isFinite(costs[end])) return null;
      const path = [points[end].p];
      for (let i = end; i !== start; i = parent[i]) {
        const j = parent[i];
        for (const edge of points[i].edges) if (edge.to === j) edge.used |= rail ? 2 : 1;
        for (const edge of points[j].edges) if (edge.to === i) edge.used |= rail ? 2 : 1;
        path.push(points[j].p);
      }
      return path.reverse();
    },
  };
}

/** A surveyed harbour may be far narrower than one cell. Enter through the
 * wet throat, then use only ocean edges whose full length clears the land. */
export function bayNavigation(terrain:PathfindingTerrain,bays:Vec2[][]){
  if(!bays.length)return;
  const {cellCenters:points,cellNeighbors}=terrain.mesh;
  const index=indexLines(terrain.landPolygons??[],true);
  const mpu=terrain.metersPerUnit??2500;
  function approach(p:Vec2){
    const bay=bays.find(b=>b.length>4&&dist(b[0],p)*mpu<800);
    if(!bay)return;
    const mouth=bay[Math.floor(bay.length/2)],a=bay[0];
    const t=Math.min(.1,3/mpu/Math.max(.0001,dist(a,mouth)));
    const quay:Vec2=[a[0]+t*(mouth[0]-a[0]),a[1]+t*(mouth[1]-a[1])];
    if(index.contains(quay)||index.crosses(quay,mouth))return;
    return {quay,mouth};
  }
  const wet=points.map((p,i)=>!terrain.isLand[i]&&!terrain.isLake[i]&&!index.contains(p));
  const seaEdges=new Map<number,number[]>();
  const clear=(i:number)=>cellNeighbors[i].filter(j=>wet[j]&&!index.crosses(points[i],points[j]));
  function exits(p:Vec2){
    const out:number[]=[];
    const limit=Math.sqrt(terrain.mesh.width*terrain.mesh.height/points.length)*3;
    for(let i=0;i<points.length;i++){
      if(wet[i]&&dist(p,points[i])<limit&&!index.crosses(p,points[i]))out.push(i);
    }
    return out;
  }
  return (a:Vec2,b:Vec2):Vec2[]|undefined|null=>{
    const from=approach(a),to=approach(b);
    if(!from||!to)return;
    const start=from.mouth,end=to.mouth;
    if(!index.crosses(start,end))return [from.quay,start,end,to.quay];
    const costs=new Float64Array(points.length).fill(Infinity),prev=new Int32Array(points.length).fill(-1);
    const goal=new Set(exits(end)),queue=new MinHeap(),seen=new Set<number>();
    for(const i of exits(start)){
      costs[i]=dist(start,points[i]);
      queue.push(i,costs[i]+dist(points[i],end));
    }
    while(queue.size){
      const i=queue.pop();
      if(seen.has(i))continue;
      seen.add(i);
      if(goal.has(i)){
        const path=[end];
        for(let k=i;k>=0;k=prev[k]){
          if(path.length>1&&!index.crosses(points[k],path[path.length-2]))path.pop();
          path.push(points[k]);
        }
        return [from.quay,start,...path.reverse(),to.quay];
      }
      if(!seaEdges.has(i))seaEdges.set(i,clear(i));
      for(const j of seaEdges.get(i)!){
        const cost=costs[i]+dist(points[i],points[j]);
        if(cost>=costs[j])continue;
        costs[j]=cost;prev[j]=i;
        queue.push(j,cost+dist(points[j],end));
      }
    }
    return null;
  };
}
