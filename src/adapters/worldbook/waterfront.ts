import type { GeographySite } from '../../engine/reconstruction/types';
import type { WorldbookGeoIndex } from './types';

// An entry about a valley in a country sharing the city's name does not
// describe the city. Limit evidence to the place's own article and districts.
export function siteArticles(index: WorldbookGeoIndex) {
  const names = new Set(index.anchors.map(a => a.name));
  const articles = new Map<string,string>();
  for (const entry of index.entries) {
    const parts = entry.cleanTitle.split(/[-—]/).map(p => p.split(/[（(]/)[0].trim());
    const last = parts.pop()!;
    const name = names.has(last) ? last : /(?:区|街|码头)$/.test(last) && parts.at(-1);
    if (name && names.has(name)) articles.set(name, (articles.get(name) ?? '') + '\n' + entry.content);
  }
  return articles;
}

const banks = {北:'north',南:'south',东:'east',西:'west'} as const;
export function localWaters(kind: GeographySite['kind'], summary = '', article = '',
  explicit?: GeographySite['waterfront']): Partial<GeographySite> {
  if (explicit) return {waterfront:explicit};
  const source = summary + '\n' + article;
  if (/(?:不临水|不临海且无河|无地表水|境内无水系)/.test(source)) return {waterfront:'none'};
  const text = source.split(/[\n，。；,;！]/).filter(l =>
    !/(?:没有|无河|远离|并非|不靠|不临|干涸|废弃|遗址|传说中|空中港|浮空港|空港|云海|沙海)/.test(l)).join('\n');
  const delta = /入海口|河口港|河口三角洲|河海交汇/.test(text);
  const inland = /内河港|河港|河运港|湖港/.test(text);
  const sea = delta || /深水港|海港(?:城市|码头)|沿海(?:城市|港口|地带)|临海|海岸城市|外海岛链|海军要塞|港口停泊|海上港|海面-云端|外舷码头|海沟边缘|直落入海|水下锚点/.test(text)
    || (kind === 'port' && !inland && !/不临海|内陆港|空港|浮空港|空中港|云海港|沙海港/.test(source));
  const lake = /(?:毗邻|紧邻|坐落于|位于|临)[\u4e00-\u9fa5]{0,6}湖|湖[岸畔滨港]|湖心岛/.test(text);
  const canal = /运河(?:共享|水|船|网络|环|横穿|穿城|贯穿)|沿运河|运河区/.test(text);
  const river = /(?:沿|临)[江河]|[江河](?:[东西南北]?岸|穿城|横贯|贯穿|畔|湾旁|港|两岸|中游|下游|在.{1,6}侧|.{0,15}交汇)|支流.{0,12}流过/.test(text);
  const waterfront = sea ? (river || delta || canal ? 'estuary' : 'sea')
    : lake ? (/湖心岛/.test(text) ? 'lake-island' : river ? 'lake-river' : 'lake')
    : river ? 'river' : canal ? 'canal' : undefined;
  if (!waterfront) return kind === 'port' ? {waterfront:'none'} : {};
  const named = text.match(/(?:^|[^\u4e00-\u9fa5])([\u4e00-\u9fa5]{2,5}[江河])(?:[东西南北]岸|入海口|穿城|河湾|两岸|中游|下游|\()/m);
  const bank = text.match(/[江河]([东西南北])岸/)?.[1] as keyof typeof banks | undefined;
  return {waterfront, ...(named ? {watercourse:named[1]} : {}), ...(bank ? {bank:banks[bank]} : {})};
}
