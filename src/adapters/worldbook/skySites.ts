import type { SkySite } from '../../schema/engine-contract';
import type { WorldbookGeoIndex } from './types';

function quantity(raw:string) {
  const n=Number(raw);
  if(Number.isFinite(n)) return n;
  let sum=0, part=0, digit=0;
  for(const ch of raw.replace(/两/g,'二')){
    const d='零一二三四五六七八九'.indexOf(ch);
    if(d>=0) digit=d;
    else if(ch==='万'){sum+=(part+digit||1)*10000;part=digit=0;}
    else {
      const ten='十百千'.indexOf(ch);
      if(ten<0) return;
      part+=(digit||1)*10**(ten+1);digit=0;
    }
  }
  return sum+part+digit;
}

/** Only an entry about the site can promote an anchor to a sky location.
 * Nearby airships, a deity or an airport in an ordinary city are insufficient. */
export function skySurvey(index:WorldbookGeoIndex,name:string):SkySite|undefined {
  const entries=[...index.buckets.terrain,...index.buckets.cities];
  const entry=entries.find(e=>{
    const title=e.cleanTitle.split(/[-—]/).pop()?.split(/[（(]/)[0].trim();
    const body=e.content.trim();
    if(title!==name && body.split(/[:：\n]/)[0]!==name && !body.includes('别名: '+name+'\n')) return false;
    const primary=body.slice(0,550).split('\n').filter(l=>/^ {0,4}\S/.test(l)).join('\n');
    return /(?:类型|结构|地形|位置|概况|形态|地理位置)[:：][^\n]{0,65}(?:浮空|悬空|空岛|浮岛|天空之城|空中都市|高空游荡)|(?:悬浮于|漂浮在).{0,15}(?:高空|云海)|floating (?:island|city)/i.test(primary);
  });
  if(!entry) return;
  const text=entry.content;
  const area=text.match(/面积[：:\s约为]*([\d.零一二两三四五六七八九十百千万]+)\s*(?:平方公里|平方千米|km²)/i);
  const height=text.match(/(?:高度|海拔)[：:\s约为]*([\d.零一二两三四五六七八九十百千万]+)\s*(公尺|公里|千米|米|km|m)/i);
  const alias=text.match(/别名[:：]\s*([^\n，、|]+)/)?.[1].trim();
  // Cross-reference only a named heading. Counts elsewhere in the same article
  // (neighbouring places, species, towers, etc.) do not belong to this site.
  let satellites:number|undefined, groupSource:string|undefined;
  for(const candidate of [entry,...index.entries.filter(e=>e!==entry)]){
    for(const line of candidate.content.split('\n')){
      const title=line.trim().replace(/^[-*#\s]+/,'').split(/[（(:：]/)[0].trim();
      if(title!==name && title!==alias && !(candidate===entry && /^(?:构成|结构|组成|卫星岛|附属岛)$/.test(title))) continue;
      const count=line.match(/([\d零一二两三四五六七八九十]+)\s*(?:座|个)?\s*(卫星岛|附属岛|空岛|浮空岛|浮岛)/);
      if(!count||/(?:没有|并非|原有|曾有)\s*$/.test(line.slice(0,count.index)))continue;
      const n=quantity(count[1]);
      if(!n||n>33)continue;
      satellites=Math.min(32,/卫星岛|附属岛/.test(count[2])?n:n-1);
      groupSource=candidate.uid;
      break;
    }
    if(satellites!==undefined)break;
  }
  return {alias,source:entry.uid,satellites,groupSource,
    disaster:/自毁|爆炸|炸裂|崩裂|解体|破碎升空|大灾变|cataclysm/i.test(text)?'rupture':'decay',
    seal:/封印|封锁核心|sealed gateway/i.test(text),storm:/风暴|气旋|涡流|storm/i.test(text),
    areaKm2:area?quantity(area[1]):undefined,
    altitudeM:height?(quantity(height[1])||0)*(/公里|千米|km/i.test(height[2])?1000:1):undefined,
    drifting:/游荡|漂移|移动空岛|巡游|漂流/.test(text),
    ruined:/废墟|遗迹|荒废|废弃|残骸|ruins/i.test(text.slice(0,400)),
    features:text.match(/(?:构成|主要建筑|核心建筑)[:：]\s*([^\n]+)/)?.[1].split(/[、，|]/).map(s=>s.trim()).filter(Boolean).slice(0,12)};
}
