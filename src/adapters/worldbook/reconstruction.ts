import { geographySchema, type CoordinateGeography } from '../../schema/geography';
import type { GeographySite, ReconstructionPlan } from '../../engine/reconstruction/types';
import { localWaters, siteArticles } from './waterfront';
import { skySurvey } from './skySites';
import { indexWorldbookText } from './entryParser';
import { buildGeographySculptPlanFromWorldbook } from './sculptPlanBuilder';
import type { WorldbookGeoIndex, WorldbookNormalizedAnchor } from './types';

/** Shared by the file picker and map:generate. Keep exact fractions until rendering. */
export function coordinatePlan(input: CoordinateGeography): ReconstructionPlan {
  const data = geographySchema.parse(input);
  const sites = data.anchors.map((a): GeographySite => ({
    name: a.name, kind: a.kind ?? 'city', summary: a.summary, realm: a.realm,
    parentName: a.parentName, ...localWaters(a.kind ?? 'city', a.summary, '', a.waterfront),
    nx: 'nx' in a ? a.nx : a.x / data.width!,
    ny: 'ny' in a ? a.ny : a.y / data.height!,
  }));
  const byName = new Map(sites.map(s => [s.name, s]));
  for (const site of sites) {
    let cur: GeographySite | undefined = site;
    const visited = new Set<string>();
    while (cur && !visited.has(cur.name)) {
      if (cur.kind === 'polity' || cur.realm) {
        site.realm = cur.kind === 'polity' ? cur.name : cur.realm;
        break;
      }
      visited.add(cur.name);
      cur = byName.get(cur.parentName ?? '');
    }
  }
  return {
    sites, preferredPairs: [], widthKm: data.spanWidthKm,
    aspect: data.width && data.height ? data.width / data.height : undefined,
  };
}

export function indexGeographyFile(raw: string, sourceName: string): WorldbookGeoIndex {
  const text = raw.replace(/^\uFEFF/, '').trim();
  if (text.startsWith('{')) {
    let obj;
    try { obj = JSON.parse(text); } catch { /* The worldbook parser also handles text. */ }
    if (obj && 'anchors' in obj && !('entries' in obj)) {
      const result = geographySchema.safeParse(obj);
      if (!result.success) throw new Error('坐标文件无效，请核对范围、宽高和名称 · ' + result.error.issues[0].message);
      const data = result.data;
      const { sites } = coordinatePlan(data);
      const index = indexWorldbookText('', sourceName);
      return {
        ...index, structured: true, anchors: sites, knownPlaces: sites.map(s => s.name),
        entryCount: sites.length, totalRawEntries: sites.length,
        canvasScale: { pixelWidth: data.width, pixelHeight: data.height, spanWidthKm: data.spanWidthKm },
      };
    }
  }
  return indexWorldbookText(raw, sourceName);
}

function semanticKind(a: WorldbookNormalizedAnchor, hasCityEntry: boolean): GeographySite['kind'] {
  const {name, kind, summary = ''} = a;
  if (a.rawCategory && !/^px:/i.test(a.rawCategory)) return kind;
  if (/半岛$/.test(name)) return 'peninsula';
  if (kind === 'other' && !hasCityEntry && /林间|山林区|林地|林区/.test(name + summary)) return 'forest';
  if (kind === 'other' && !hasCityEntry && /粮仓|产粮|农产|沃土/.test(name + summary)) return 'farmland';
  if (kind === 'sea' && /山脉$|高山地带$/.test(summary)) return 'mountain';
  if (kind === 'sea' && /峡湾谷地|干涸的海床/.test(summary)) return 'basin';
  if (kind === 'sea' && /荒海|沙海/.test(name) && !/海域|水域/.test(summary)) return 'other';
  if (/娱乐都城/.test(summary) && !/首都/.test(summary)) return 'city';
  if (/(?:政治|行政)(?:与.{1,4})?(?:核心|中枢)(?:城市)?$/.test(summary)) return 'capital';
  if (/高危核心区|地牢入口|小屋$/.test(summary) || /小屋$/.test(name)) return 'landmark';
  if (/聚集点|驻扎地/.test(summary)) return 'village';
  if (/王朝$/.test(name)) return 'province';
  if (/方舟$/.test(name)) return 'landmark';
  if (/修道院|教堂|城墙|长垣|陵寝|大学|剧场|水坝|枢纽|之井|瞭望塔|哨塔/.test(name) ||
      /巨型防线|防御坝|地标建筑|遗迹入口/.test(summary)) return 'landmark';
  if (/船|方舟/.test(name) && !hasCityEntry) return 'other';
  if (/^(?:.{0,12})?(?:首都|王都|圣都|帝都|国都|都城)(?:$|主体|建筑群|所在地|[，、与及（(])/.test(summary) &&
      !/(?:北侧|以东|以南|以北|以西|附近|对应的港)/.test(summary)) return 'capital';
  if (/据点|哨站|聚集地|营地/.test(name)) return 'village';
  if (/热带雨林|原始雨林|雨林区/.test(summary)) return 'tropical_forest';
  if (/湾.*区$|航线区$/.test(name)) return 'other';
  if (hasCityEntry && ['other', 'polity', 'sea'].includes(kind) && !/海峡|航线|海域|海湾区/.test(name)) return 'city';
  if (kind === 'capital' && /首都(?:的|周边|北|南|西|东)|距离首都/.test(summary)) return 'landmark';
  return kind;
}

/** A section owner and a local parent are different facts. Towns in a district
 * must not promote that district to a country. Never infer a state from a count. */
export function worldbookPlan(index: WorldbookGeoIndex): ReconstructionPlan {
  if (index.structured) {
    const scale = index.canvasScale;
    return coordinatePlan({ anchors: index.anchors, width: scale?.pixelWidth, height: scale?.pixelHeight,
      spanWidthKm: scale?.spanWidthKm });
  }
  const articles = siteArticles(index);
  const byName = new Map(index.anchors.map(a => [a.name, a]));
  const explicit = index.anchors.filter(a => a.kind === 'polity' &&
    /^(政权|国家|势力|polity|realm|nation|kingdom|empire)$/i.test(a.rawCategory ?? ''));
  const roots = new Set((explicit.length ? explicit : index.anchors.filter(a =>
    a.kind === 'polity' && byName.get(a.parentName ?? '')?.kind !== 'polity')).map(a => a.name));
  const cities = new Set(index.buckets.cities.map(e =>
    (e.cleanTitle.split(/[-—]/).pop() ?? '').split(/[（(]/)[0].trim()));
  const sites = index.anchors.map((a): GeographySite => {
    const sky=skySurvey(index,a.name);
    if (sky) return {name:a.name,kind:sky.ruined?'ruin':'city',nx:a.nx,ny:a.ny,summary:a.summary,sky};
    let kind = semanticKind(a, cities.has(a.name));
    if (roots.has(a.name)) kind = 'polity';
    else if (kind === 'polity') kind = 'province';
    let realm = a.realm;
    let cur: WorldbookNormalizedAnchor | undefined = a;
    const seen = new Set<string>();
    while (!realm && cur && !seen.has(cur.name)) {
      seen.add(cur.name);
      realm = [cur.name, cur.sectionName, cur.parentName].find(n => n && roots.has(n));
      cur = byName.get(cur.parentName ?? '');
    }
    if (realm && kind === 'city' && index.buckets.polities.some(e =>
      e.cleanTitle.includes(realm!) && e.content.split(/\r?\n/).some(line => {
        const [subject, desc = ''] = line.trim().split(/[:：]/);
        return (subject === a.name && desc.trim().startsWith(realm + '首都')) ||
          (subject === '首都' && desc.trim().split(/[，,（(、/]/)[0] === a.name && !e.cleanTitle.includes('地块'));
      }))) kind = 'capital';
    if (kind === 'forest' && index.buckets.terrain.some(e =>
      e.cleanTitle.startsWith(a.name) && /雨林/.test(e.cleanTitle + e.content.slice(0, 160)))) kind = 'tropical_forest';
    const water = localWaters(kind, a.summary, articles.get(a.name));
    if (water.waterfront?.startsWith('lake')) {
      const text = (a.summary ?? '') + '\n' + (articles.get(a.name) ?? '');
      water.lakeName = index.anchors.find(l => l.kind === 'lake' && text.includes(l.name))?.name;
    }
    return { name: a.name, kind, realm, ...water, nx: a.nx, ny: a.ny, parentName: a.parentName, summary: a.summary };
  });
  const scale = index.canvasScale;
  const aspect = scale?.pixelWidth && scale.pixelHeight ? scale.pixelWidth / scale.pixelHeight : undefined;
  return {
    sites, aspect,
    widthKm: scale?.spanWidthKm ?? (scale?.kmPerPx && scale.pixelWidth ? scale.kmPerPx * scale.pixelWidth : undefined),
    preferredPairs: buildGeographySculptPlanFromWorldbook(index, 1600, 1000, undefined,
      { hasBackdrop: true }).preferredRoutePairs,
  };
}
