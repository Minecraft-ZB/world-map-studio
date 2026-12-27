import type { AtlasManifest, MapDocumentV1 } from '../../schema';
import { buildRenderScene } from '../world/sceneBuilder';
import { deepClone } from '../utils';
import { local, meters, runs } from './frame';
import { features, sameLine } from './features';
import { captureSlopes } from './relief';
import { getWindow } from './terrain';

/** Old windows store their projection and a base chapter, but no edit journal.
 * Read a copy, never reroll a city to recover historic coordinates. The first
 * sync still compares each edited clip to the live parent before writing. */
export function upgradeWindows(manifest:AtlasManifest,source:Record<string,MapDocumentV1>){
  const result={...source};
  const seen=new Set<string>();
  function visit(id:string){
    if(seen.has(id))return;
    seen.add(id);
    const input=source[id],t=input&&getWindow(input);
    const pid=manifest.nodes[id]?.parentNodeId;
    if(!t||t.bindings||!pid||!source[pid])return;
    visit(pid);
    const parent=result[pid],f=t.frame;
    if(!(f.parentMeters>0)||Math.abs(meters(parent)-f.parentMeters)>1e-6||
      !Array.isArray(f.origin)||!Array.isArray(f.rootOrigin)||!Number.isFinite(f.rootZoom)||
      Math.abs(meters(input)*f.zoom-f.parentMeters)>1e-6)return;
    const doc=deepClone(input),info=getWindow(doc)!;
    const scene=buildRenderScene(parent);
    if(!info.airborne&&!info.substrate)info.substrate=captureSlopes(scene,f);
    const xy=local(f);
    const prior=doc.timeline.base.state.layers;
    // A made-up id would incorrectly alias another visit to the same river.
    const segments=scene.rivers.flatMap(r=>runs(f,r.points.map(xy)).map(s=>({id:r.id,points:s.points})));
    for(const r of info.rivers){
      const matches=segments.filter(s=>sameLine(s.points,r.points));
      if(matches.length===1)(info.riverHosts??={})[r.id]=matches[0].id;
    }
    const original=features(doc,info.rivers);
    for(const a of original){
      if(a.layer||a.street||a.kind==='river')continue;
      if(a.kind==='town'){
        const prev=prior.settlements.find(s=>s.id===a.id);
        if(prev)a.points=[prev.position];
      }else{
        const prev=prior.routes.find(r=>r.id===a.id&&r.kind===a.kind);
        if(prev)a.points=prev.waypoints;
      }
    }
    info.bindings={original:deepClone(original),legacy:true,pinned:true};
    result[id]=doc;
  }
  for(const id of Object.keys(result))visit(id);
  return result;
}
