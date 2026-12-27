import type { CityCompassHint, CitySpatialPlan, CityUrbanZoneArchetype, CityWard } from '../../schema';
import type { WorldbookCityLandmarkHint, WorldbookCityStreetHint, WorldbookIndexedEntry } from './types';
import { inferLandmarkRingHint } from './landmarkClassifier';

const directions: Record<string, CityCompassHint> = {
  东北: 'northeast', 西北: 'northwest', 东南: 'southeast', 西南: 'southwest',
  东: 'east', 西: 'west', 南: 'south', 北: 'north', 中心: 'center',
};
function bearing(line: string) {
  const dir = line.match(/(?:^|位于|城区|城墙|地处|位置[:：]\s*)(东北|西北|东南|西南|中心|[东西南北])(?=部|方|区|侧|角|工业|行政|$|[，(（])/);
  return dir ? directions[dir[1]] : undefined;
}
function useOf(name: string): CityUrbanZoneArchetype | undefined {
  if (/贫民|棚户|难民|黑市/.test(name)) return 'slum_tenement';
  if (/工业|港区|工坊|锻造|船坞|货栈|仓储|码头/.test(name)) return 'workshop_harbor';
  if (/贵族|庄园|富人/.test(name)) return 'noble_wealthy';
  if (/商业|商贸|贸易|服务|商街|集市/.test(name)) return 'commercial_bustling';
  if (/行政|宫城|内城|学者|教会/.test(name)) return 'royal_civic';
  return undefined;
}

export function readPremises(name:string,entry:WorldbookIndexedEntry,category:WorldbookCityLandmarkHint['category']) {
  const levels=new Map<number,Set<string>>();
  let active: Set<string>|undefined, indent=-1;
  const ordinal='零一二三四五六七八九十';
  for(const line of entry.content.split('\n')) {
    const match=/^(\s*)(?:[-*•]\s*)?([^:：]{1,32})[:：]\s*(.*)$/.exec(line);
    if(!match) continue;
    const [,pad,label,desc]=match;
    const floor=/^(?:第)?([一二三四五六七八九十]|\d{1,2})(?:楼|层|F)$/i.exec(label.trim());
    if(floor) {
      const level=Number(floor[1])||ordinal.indexOf(floor[1]);
      if(level<1 || level>24) continue;
      indent=pad.length;
      active=levels.get(level)??new Set<string>();
      levels.set(level,active);
      for(const room of desc.split(/[,，、/]/).map(s=>s.trim())) if(room.length>=2&&room.length<=16) active.add(room);
    } else if(pad.length<=indent) active=undefined;
    else if(active && desc && label.length<=16 && !/^(?:介绍|环境|特征|说明|描述|风格)$/.test(label.trim())) active.add(label.trim());
  }
  const capacity=Number(/(?:规模|人数|常住人口|容纳)[:：\s]*(\d{1,7})\s*人/.exec(entry.content)?.[1])||undefined;
  return {name,category,source:entry.uid,capacity,
    floors:[...levels].sort(([a],[b])=>a-b).filter(([,rooms])=>rooms.size)
      .map(([level,rooms])=>({level,rooms:[...rooms].slice(0,32)})),
    garden:entry.content.match(/草药园|菜园|药圃|庭园|花园/)?.[0]};
}

/** Read indentation as ancestry. A direction on a parent ward applies to its children only. */
export function collectSpatialPlan(entries: WorldbookIndexedEntry[], landmarks: WorldbookCityLandmarkHint[],
  streets: WorldbookCityStreetHint[], districts: string[],localText?:string): CitySpatialPlan {
  const wards = new Map<string, CityWard>();
  const location = new Map<string, CityWard>();
  const bodies = new Map(entries.map(e => [e.uid, e.content]));
  const text = localText ?? entries.map(e => e.content).join('\n');
  const plan: CitySpatialPlan = {
    extramural: /(?:城墙|城郭|外墙|城门)(?:之|以)?外(?:的|，|。|$)|outside (?:the )?(?:city )?walls/im.test(text),
    walls: [], wards: [],
  };
  if (/不通铁路|禁止铁路|无铁路|no railway/i.test(text)) plan.railAccess='none';
  else if (/(?:城外|城门外|郊外).{0,10}(?:车站|总站|火车站)|(?:station|terminus) outside/i.test(text)) plan.railAccess='outer';
  else if (/(?:城内|城区|市内).{0,8}(?:火车站|铁路总站)|铁路入城|central railway station/i.test(text)) plan.railAccess='urban';
  const terminal=text.match(/(?:城外|城门外|郊外|城内|市内)?((?:蒸汽|城际|高速|中央)?(?:铁路|火车|列车|高铁)(?:总站|总车站)|中央火车站|central (?:railway )?terminus)/i);
  if(terminal && plan.railAccess!=='none') plan.railTerminus=terminal[1];
  if (/轨道公车|有轨电车|轻轨|tramway/i.test(text)) plan.transit=true;
  const gates = text.match(/(?:城墙|主墙|城门|城郭)[^。\n]{0,26}?([一二两三四五六七八九1-9])(?:个|道|座|处|扇)(?:进入[^，。\n]{0,15})?(?:出入口|入口|城门|大门)/);
  if (gates) plan.publicGates = Number(gates[1]) || '零一二三四五六七八九'.indexOf(gates[1].replace('两','二'));
  const river = text.match(/(?:位于|沿着|坐落在|地处|[-—])([\u3400-\u9fff]{1,9}[河江])(?:畔|沿岸|岸边|[东西南北]岸)/);
  if (river) plan.river = river[1];
  const bend=text.match(/(?:的|[「“])?([\u3400-\u9fff]{2,6}[河江川])[」”]?(?:绕经|绕行|绕过|环绕)[^，。；\n]{0,8}?([东西南北])[、和与]?([东西南北])(?:侧|边|方|山脚|城外|麓)/);
  if(bend) {
    const sides=bend[2]+bend[3];
    if(/[南北]/.test(sides) && /[东西]/.test(sides)){
      plan.river=bend[1].split('的').pop();
      plan.riverBend=sides.includes('南')?(sides.includes('东')?'se':'sw'):(sides.includes('东')?'ne':'nw');
    }
  }
  for (const e of entries) {
    const stack: { indent: number; ward: CityWard }[] = [];
    const parent = inferLandmarkRingHint(e.cleanTitle, '');
    for (const line of e.content.split('\n')) {
      const field = line.match(/^(\s*)(?:[-•*]\s*)?([^:：\s]{2,28})\s*[:：]\s*(.*)/);
      if (!field) continue;
      const [, pad, key, value] = field;
      while (stack.length && stack[stack.length - 1].indent >= pad.length) stack.pop();
      const inherited = stack.at(-1)?.ward;
      const direction = bearing(key) ?? bearing(value) ?? inherited?.direction;
      const ring = inferLandmarkRingHint(key, '') ?? inherited?.ring ?? parent;
      const zone = useOf(key) ?? useOf(value.slice(0,80)) ?? inherited?.zone;
      if(inherited && !inherited.zone && zone && /功能|职能|特征|概况|定位|产业|特色/.test(key)) inherited.zone=zone;
      const ward: CityWard = { name: key, direction, ring, zone };
      if (!location.has(key) || direction) location.set(key, ward);
      if (/(?:区|街坊|街城|片区)$/.test(key) && !/^(?:主要|所有|城区|区划|行政分|功能分|街)区$/.test(key)) {
        if (/(?:位于|地处|坐落|设在).{0,20}(?:地下|地底)|^地下/.test(value)) plan.below = key;
        else if (districts.includes(key) || direction) wards.set(key, ward);
      }
      if (!value) stack.push({ indent: pad.length, ward });
    }
  }
  const remove = new Set<string>();
  const streetsByName = new Map(streets.map(st => [st.name, st]));
  for (const lm of landmarks) {
    const body = bodies.get(lm.sourceEntryUid ?? '') ?? lm.summary ?? '';
    const parent = location.get(lm.name);
    const title = entries.find(e=>e.uid===lm.sourceEntryUid)?.cleanTitle.split(/[-—>]/).at(-1)?.trim();
    if (title && title.endsWith(lm.name) && /^(?:宫殿|城堡|主堡|公会|神庙|王宫|大教堂|图书馆)$/.test(lm.name)) lm.name=title;
    // A facility may be referenced by a parent ward in a sentence instead of a keyed line.
    const relation = entries.flatMap(e => e.content.split(/\n(?=\s{2,10}[^\s:：]+区[:：]\s*\n)/))
      .find(part => part.includes(lm.name) && /^\s*(东北|西北|东南|西南|中心|[东南西北])[^\n]{0,12}区[:：]/.test(part));
    const dir = bearing(body.match(/位置\s*[:：]\s*(.+)/)?.[1] ?? '') ?? parent?.direction ?? bearing(relation?.trimStart() ?? '');
    if (dir) lm.compassHint = dir;
    const area = { name: lm.name, ring: lm.ringHint ?? parent?.ring, direction: lm.compassHint, zone: useOf(lm.name + body.slice(0, 120)) ?? parent?.zone };
    if (/(?:之壁|城墙|城垣|围墙|环墙|防壁|长墙|城郭|城壁)$/.test(lm.name) && /城墙|防线|城垣|城门|隔断/.test(body)) {
      if (/之间|隔断|内[城环]墙|内墙/.test(body)) plan.walls[1] = lm.name;
      else plan.walls[0] = lm.name;
    } else if (/(街|巷|大道|大街|长街|小路)$/.test(lm.name) && /街道|街区|街巷|巷道|聚集区|沿街|商业街/.test(body)) {
      wards.set(lm.name, { ...area, street: true });
      if (!streetsByName.has(lm.name)) streetsByName.set(lm.name, { name: lm.name, kind: lm.name.endsWith('巷') ? 'alley' : 'street' });
    } else if (/区$|街城$|街坊$/.test(lm.name) && /建筑群|街区|民宅|教团|聚集|区域|城区|修道院/.test(body)) {
      wards.set(lm.name, area);
    } else continue;
    remove.add(lm.name);
  }
  if (plan.walls.length && !plan.walls[0]) plan.walls[0] = '';
  for (const d of districts) if (!wards.has(d)) wards.set(d, { name: d, ring: inferLandmarkRingHint(d, ''), zone: useOf(d) });
  plan.wards = Array.from(wards.values()).filter(w => w.name !== plan.below).slice(0, 48);
  landmarks.splice(0, landmarks.length, ...landmarks.filter(l => !remove.has(l.name)));
  streets.splice(0, streets.length, ...Array.from(streetsByName.values()).filter(st =>
    !/(?:临街|沿街|路边|(?:多层|大型|[多数几一二三四五六七八九十]座|巨大)(?:石桥|栈桥)|(?:如|似|泥泞|狭窄).{0,6}巷)$/.test(st.name) &&
    !entries.some(e => e.content.includes(st.name+'道') && st.name.endsWith('街') &&
      !e.content.replaceAll(st.name+'道','').includes(st.name) && !wards.has(st.name)) &&
    !remove.has(st.name + '城') && !landmarks.some(lm => lm.name === st.name + '城')));
  return plan;
}
