/**
 * World Map Studio — Phase 8 Regression & Contract Tests (Worldbook Geo Indexer,
 * AI Natural Geography Extraction & Anti-Jitter 512px Tile Cache/Renderer):
 * 1. Generic 320-entry fictional SillyTavern `.json` worldbook fixture:
 *    - `indexWorldbookText` parses 320 entries in `< 80ms`, filters disabled & system entries,
 *      classifies all 5 buckets accurately, extracts `canvasScale`, normalized `(nx, ny)` anchors
 *      in `[Tag]` and `（属 Parent）` formats, macro relief cues, and multi-mode `↔` intercity routes
 *    - `queryWorldbookForCity` aggregates `>= 15` matched entries (NOT truncated at 8 / 2800 chars),
 *      strips `[px: ...]` noise, extracts `suggestedWallRings`, districts, landmarks, streets, and
 *      feeds cleanly into `parseCityBlueprintPrompt` -> `generateSettlementStreetMap`
 *    - `buildGeographySculptPlanFromWorldbook` sculpts smoothly via `sculptGeographyFromFeatures`
 * 2. `runAutoAiGeographyExtraction` (mocked fetch with `mock-...` key only):
 *    - Parses & validates natural geography payload (`<think>` + fenced JSON + aliases + proto safety)
 *    - 0 API key leak even on error responses
 * 3. Deliverable 5 Anti-Jitter 512px Tile Cache & Renderer:
 *    - `DEFAULT_TILE_CACHE_ENTRIES === 384`
 *    - `TileImageCache.pinKeys(visible)` protects pinned viewport bitmaps from eviction/`close()`
 *    - `TileImageCache.peek(key)` is pure read-only (does not disturb LRU order)
 *    - `drawBackdropToContext` invokes `onVisibleTileHashes`, strictly calls `peekTileImage` (NEVER
 *      `resolveTileImage`) for lower-level fallback tiles, and computes shared-edge integer
 *      device-pixel rects (`left.x1 === right.x0`, zero gap, zero overlap, zero `seamPad`)
 *
 * 100% generic fictional open-source fixtures — zero private names, zero local paths, zero network.
 */

import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TILE_CACHE_ENTRIES,
  buildGeographySculptPlanFromWorldbook,
  createTileImageCache,
  formatWorldbookContextForAiGeography,
  indexWorldbookText,
  parseAiGeographyExtractResponse,
  planAiGeographySculptInput,
  queryWorldbookForCity,
  runAutoAiGeographyExtraction,
  type AiVisionProviderConfig,
  type TileDrawableLike,
} from '../../src/adapters';
import {
  buildRenderScene,
  clearEngineCaches,
  generateDocument,
  generateSettlementStreetMap,
  parseCityBlueprintPrompt,
  sculptGeographyFromFeatures,
} from '../../src/engine';
import {
  computeDevicePixelTileRect,
  drawBackdropToContext,
  type CanvasBackdropSource,
} from '../../src/renderer';
import {
  validateDocument,
  type BBox,
  type ImageTilePyramidMeta,
  type StreetLayoutScene,
  type ViewportTransform,
} from '../../src/schema';

const MOCK_PHASE8_GEO_KEY = 'mock-phase8-geo-vision-key-008';
const MOCK_PHASE8_OPENAI_URL = 'https://mock-phase8-geo.example.test/v1';

/* -------------------------------------------------------------------------- */
/* Generic 320-Entry Fictional SillyTavern Worldbook Builder                  */
/* -------------------------------------------------------------------------- */

interface RawStEntry {
  uid: number;
  comment: string;
  key: string[];
  keysecondary: string[];
  content: string;
  order: number;
  disable?: boolean;
  enabled?: boolean;
}

function buildGeneric320EntryWorldbookJson(): string {
  const entries: Record<string, RawStEntry> = {};
  let uid = 0;
  const push = (
    comment: string,
    keys: string[],
    content: string,
    opts?: { secondary?: string[]; disable?: boolean; enabled?: boolean },
  ) => {
    entries[String(uid)] = {
      uid,
      comment,
      key: keys,
      keysecondary: opts?.secondary ?? [],
      content,
      order: 100 + uid,
      ...(opts?.disable !== undefined ? { disable: opts.disable } : {}),
      ...(opts?.enabled !== undefined ? { enabled: opts.enabled } : {}),
    };
    uid += 1;
  };

  // 1. Master scale, macro relief & normalized coordinate index ([世界地形])
  push(
    '[世界地形] 艾尔多拉世界地图总览与比例尺',
    ['艾尔多拉', '世界地图', '比例尺'],
    [
      '画布尺寸：4000 × 2500 像素',
      '比例尺: 3.5 km/像素',
      '东西跨度约 14,000 km，南北跨度约 8,750 km。',
      '全大陆整体地势西高东低、中央隆起且四周环海，西部龙脊山脉巍峨耸立，东部为沃野平原与深水港湾。',
      '',
      '主要地貌坐标锚点：',
      '- 艾尔多拉主大陆 [大陆] (0.5000, 0.5000): 广袤温带大陆核心',
      '- 龙脊山脉 [山脉] (0.2800, 0.3400): 西部险峻雪峰脊线',
      '- 苍穹高峰 [主峰] (0.2600, 0.3100): 海拔四千米终年积雪',
      '- 苍岩高原 [高原] (0.3600, 0.4200): 中西部辽阔高台',
      '- 黑松大森林 [森林] (0.5800, 0.3200): 北部连绵温带密林',
      '- 赤沙大漠 [沙漠] (0.3300, 0.7200): 西南干旱沙丘荒漠',
      '- 迷雾湿地 [沼泽] (0.6800, 0.6800): 东南河口广袤泽地',
      '- 金穗大平原 [农田] (0.5200, 0.5600): 中央肥沃粮仓耕作区',
      '- 星辰大湖 [湖泊] (0.5400, 0.4400): 冰川融水汇聚的淡水内陆湖',
      '- 白银大河 [河流] (0.5600, 0.5200): 自龙脊山脉向东奔流入海',
      '- 东苍海 [海洋] (0.9100, 0.5200): 东部深水大洋',
      '- 西渊海 [海洋] (0.0800, 0.4800): 西部风暴海域',
    ].join('\n'),
  );

  // Additional [世界地形] entries (29 entries -> 30 total terrain)
  for (let i = 1; i <= 29; i += 1) {
    const nx = (0.16 + ((i * 19) % 68) / 100).toFixed(4);
    const ny = (0.18 + ((i * 13) % 64) / 100).toFixed(4);
    const tags = ['山脉', '森林', '丘陵', '平原', '沼泽', '高原', '盆地'];
    const tag = tags[i % tags.length];
    push(
      `[世界地形] 区域地貌志_${i}`,
      [`地貌区${i}`, tag],
      `- 风吟地貌${i} [${tag}] (${nx}, ${ny}): 艾尔多拉第 ${i} 号自然生态区，气候分明且地形连贯。`,
    );
  }

  // 2. Polities & Regional Anchors ([国家与地区], 40 entries)
  push(
    '[国家与地区] 晨星帝国坐标索引',
    ['晨星帝国', '天穹皇城'],
    [
      '晨星帝国（8 处坐标锚点）：',
      '- 晨星帝国 [帝国] (0.4800, 0.4600): 雄踞中央腹地的老牌强权',
      '- 天穹皇城（属 晨星帝国） (0.4900, 0.4800) [首都]: 三重同心城墙与穿城大河环抱的帝国都城',
      '- 铁锤堡（属 晨星帝国） (0.3400, 0.3900) [要塞]: 扼守龙脊山口的北境雄关',
      '- 金穗镇（属 晨星帝国） (0.5100, 0.5800) [城镇]: 粮仓中心的河谷市镇',
      '- 青溪村（属 晨星帝国） (0.4600, 0.5400) [村落]: 白银河畔的宁静农耕村落',
      '- 翡翠港（属 晨星帝国） (0.7600, 0.5400) [海港]: 东苍海最大深水商港',
      '- 霜狼城（属 北境公国） (0.4400, 0.2400) [城市]: 寒冷针叶林边缘的毛皮重镇',
      '- 沙海绿洲城（属 南方商盟） (0.3800, 0.7100) [城市]: 商队补给枢纽',
    ].join('\n'),
  );
  for (let i = 1; i <= 39; i += 1) {
    const nx = (0.2 + ((i * 17) % 62) / 100).toFixed(4);
    const ny = (0.2 + ((i * 11) % 58) / 100).toFixed(4);
    push(
      `[国家与地区] 行省领地_${i}`,
      [`领地${i}`, '行省'],
      `- 星辉行省${i}（属 晨星帝国） (${nx}, ${ny}): 第 ${i} 行政辖区，农商并举。`,
    );
  }

  // 3. Multi-ring fictional megacity「天穹皇城」spanning 22+ district & landmark entries!
  push(
    '[城市与街区] 天穹皇城总览',
    ['天穹皇城', '帝都', '三重城墙'],
    [
      '天穹皇城是晨星帝国首都，坐拥外城、内城、宫城三重城墙与纵横穿城大河，规模宏大、寸土寸金。',
      '城内主干大道包括帝国凯旋大道、白银商业大道与东市绸缎街。',
      '- 紫曜皇宫 [px: 2048, 1280]: 位于宫城核心的统治中枢',
      '- 星辰魔导塔  [px: 1920, 1150]',
      '- 晨光大教堂 (0.4912, 0.4810): 内城双尖塔圣殿',
    ].join('\n'),
  );

  const cityDistricts = [
    ['天穹皇城-外城东关商区', '外城繁华集市，汇聚东关大集市、老酒馆街与铜杯酒馆，商队云集。'],
    ['天穹皇城-外城南门驿区', '外城城门旅宿区，坐落金穗客栈、旅人旅店与外城卫戍营。'],
    ['天穹皇城-外城河畔港区', '穿城大河沿岸码头区，拥有白银货栈码头与运河船坞。'],
    ['天穹皇城-外城百工匠区', '外城西侧匠作区，分布百炼铁匠铺与蒸汽齿轮工坊。'],
    ['天穹皇城-外城暗巷区', '外城边缘暗渠地带，藏有影巷黑市与地下暗道。'],
    ['天穹皇城-内城学院区', '内城西北文教区，矗立皇家奥术学院与星穹大图书馆。'],
    ['天穹皇城-内城圣殿区', '内城正东礼仪区，晨光大教堂与圣疗医院署毗邻而立。'],
    ['天穹皇城-内城行会区', '内城南侧高塔林立，炼金术师公会与皇家商会总行坐落于此。'],
    ['天穹皇城-内城军务区', '内城北侧护城兵营与帝国中央火车站，铁道直通东海。'],
    ['天穹皇城-宫城御苑区', '宫城核心禁苑，紫曜王宫与星坛御苑俯瞰全城三环城郭。'],
  ] as const;

  for (let i = 0; i < cityDistricts.length; i += 1) {
    const [title, body] = cityDistricts[i];
    push(`[城市与街区] ${title}`, ['天穹皇城', title], body);
  }

  const cityLandmarks = [
    ['天穹皇城-紫曜王宫', '宫城核心皇宫大殿，统治帝国朝政，沿帝国凯旋大道直入。'],
    ['天穹皇城-晨光大教堂', '内城宏伟圣殿，彩绘穹顶高耸，每日举行祈福圣典。'],
    ['天穹皇城-皇家奥术学院', '内城最高学府，法师塔与星象讲堂林立。'],
    ['天穹皇城-星穹大图书馆', '内城典籍档案馆，珍藏万卷舆图与古老秘籍。'],
    ['天穹皇城-炼金术师公会', '内城蒸馏高塔与秘药工坊，专司炼金药剂交易。'],
    ['天穹皇城-冒险者公会总部', '外城悬赏委托大厅，每日有百支冒险小队接取任务。'],
    ['天穹皇城-东关大集市', '外城万国商队贸易市场，毗邻白银商业大道。'],
    ['天穹皇城-铜杯老酒馆', '外城老酒馆街招牌酒肆，流言与情报汇聚之地。'],
    ['天穹皇城-金穗大客栈', '外城南门三层木石旅店，招待远道而来的行商。'],
    ['天穹皇城-百炼铁匠坊', '外城锻造熔炉工坊，精铸盔甲与附魔武器。'],
    ['天穹皇城-白银货栈码头', '外城穿城大河堤岸港口码头，装卸南来北往粮帛。'],
    ['天穹皇城-圣疗医院署', '内城官办医馆诊所，配备草药室与急救病房。'],
    ['天穹皇城-幽蓝秘境', '中环隐秘高塔，专司炼金药剂蒸馏与奥术实验。'],
    ['天穹皇城-银月长厅', '宏伟石砌教堂与祈祷圣坛，每日举行盛大祭典。'],
  ] as const;

  for (const [title, body] of cityLandmarks) {
    push(`[建筑与地标] ${title}`, ['天穹皇城', title], body);
  }

  // Fill remaining cities & landmarks up to ~300 active entries
  for (let i = 1; i <= 110; i += 1) {
    push(
      `[城市与街区] 翡翠港-街区${i}`,
      ['翡翠港', `港区${i}`],
      `翡翠港第 ${i} 临海街区，拥有海风商街${i}与港口堆栈。`,
    );
  }
  for (let i = 1; i <= 90; i += 1) {
    push(
      `[建筑与地标] 通用地标_${i}`,
      [`地标${i}`],
      `位于艾尔多拉各地的第 ${i} 处旅驿与商铺建筑。`,
    );
  }

  // 4. Transport & multi-mode intercity route tables ([交通与方位], 6 entries)
  push(
    '[交通与方位] 艾尔多拉洲际交通与里程表',
    ['交通', '里程', '航线', '商路'],
    [
      '速度参考（km/天）：',
      '- 商队马车：40-50 km/天',
      '- 蒸汽列车：320 km/天',
      '- 远洋商船：180 km/天',
      '- 魔导飞空艇：650 km/天',
      '',
      '主要城际路线：',
      '- 天穹皇城（中央省） ↔ 翡翠港（东海）：商队陆路｜18天｜1120km ／ 蒸汽铁路｜3.5天｜1100km',
      '- 天穹皇城（中央省） ↔ 铁锤堡（北境）：陆路官道｜12天｜680km',
      '- 天穹皇城（中央省） ↔ 金穗镇（腹地）：陆路马车｜4天｜210km',
      '- 翡翠港（东海） ↔ 霜狼城（北境）：客船｜14天｜2400km ／ 飞空艇｜4天｜2150km',
      '- 翡翠港（东海） ↔ 沙海绿洲城（南疆）：货船｜16天｜2600km ／ 商队｜42天｜2800km',
      '- 铁锤堡（北境） ↔ 霜狼城（北境）：山道商队｜10天｜540km',
      '- 金穗镇（腹地） ↔ 沙海绿洲城（南疆）：商道｜19天｜980km',
    ].join('\n'),
  );
  for (let i = 1; i <= 5; i += 1) {
    push(
      `[交通与方位] 区域支线表_${i}`,
      [`支线${i}`, '交通'],
      `- 翡翠港 ↔ 金穗镇：陆路｜${8 + i}天｜${420 + i * 20}km`,
    );
  }

  // 5. Disabled & System/Prompt/UI entries (MUST be auto-filtered out!)
  push('[系统规则] 叙事防抢话提示词', ['system', 'rule'], '请严格遵守角色扮演写作规则。');
  push('[状态栏] HUD 界面模板', ['status', 'mvu'], '<div class="hud"><style>.a{}</style></div>');
  push('[世界地形] 已禁用废弃草案', ['废弃'], '- 废弃大陆 [大陆] (0.5, 0.5): 不应入库', {
    disable: true,
  });
  push('[城市与街区] 关闭条目示例', ['关闭'], '已关闭条目内容，不应入库', {
    enabled: false,
  });

  // Pad to EXACTLY 320 raw entries
  let padIdx = 1;
  while (uid < 320) {
    push(
      `[建筑与地标] 补充遗迹_${padIdx}`,
      [`遗迹${padIdx}`],
      `古老石碑与岗哨遗迹编号 ${padIdx}，见证帝国兴衰。`,
    );
    padIdx += 1;
  }

  expect(Object.keys(entries)).toHaveLength(320);
  return JSON.stringify({ entries });
}

/* -------------------------------------------------------------------------- */
/* 1. Large Generic SillyTavern Worldbook Indexer, City Query & World Sculpt  */
/* -------------------------------------------------------------------------- */

describe('Phase 8 ①: Generic 320-entry SillyTavern Worldbook Geo Indexer, Deep City Query & Sculpt Plan', () => {
  it('indexes 320 entries in < 80ms, filters disabled/system entries, classifies all 5 buckets, and extracts scale/anchors/routes', () => {
    const rawJson = buildGeneric320EntryWorldbookJson();

    const t0 = performance.now();
    const index = indexWorldbookText(rawJson, 'generic-fictional-320.json');
    const wallMs = performance.now() - t0;

    expect(index.sourceFormat).toBe('sillytavern-json');
    expect(index.totalRawEntries).toBe(320);
    // 2 disabled + 2 system/UI entries filtered out
    expect(index.filteredOutCount).toBe(4);
    expect(index.entryCount).toBe(316);
    expect(index.parseMs).toBeLessThan(80);
    expect(wallMs).toBeLessThan(120);

    // All 5 domain buckets accurately populated
    expect(index.bucketCounts.terrain).toBe(30);
    expect(index.bucketCounts.polities).toBe(40);
    expect(index.bucketCounts.cities).toBeGreaterThanOrEqual(120);
    expect(index.bucketCounts.landmarks).toBeGreaterThanOrEqual(100);
    expect(index.bucketCounts.transport).toBe(6);

    // Disabled/system titles absent from active entries & anchors
    expect(index.entries.some((e) => e.title.includes('已禁用'))).toBe(false);
    expect(index.entries.some((e) => e.title.includes('系统规则'))).toBe(false);
    expect(index.anchors.some((a) => a.name.includes('废弃大陆'))).toBe(false);

    // Canvas scale extracted accurately
    expect(index.canvasScale).toBeDefined();
    expect(index.canvasScale!.pixelWidth).toBe(4000);
    expect(index.canvasScale!.pixelHeight).toBe(2500);
    expect(index.canvasScale!.kmPerPx).toBe(3.5);
    expect(index.canvasScale!.spanWidthKm).toBe(14000);

    // Macro relief cues & normalized anchors in both [Tag] and （属 Parent） formats
    expect(index.macroRelief.westToEast).toBeGreaterThan(0);
    expect(index.macroRelief.centerUplift).toBeGreaterThan(0);
    expect(index.macroRelief.coastalRing).toBe(true);

    expect(index.anchors.length).toBeGreaterThan(50);
    const capitalAnchor = index.anchors.find((a) => a.name === '天穹皇城');
    expect(capitalAnchor).toBeDefined();
    expect(capitalAnchor!.kind).toBe('capital');
    expect(capitalAnchor!.parentName).toBe('晨星帝国');
    expect(capitalAnchor!.nx).toBeCloseTo(0.49, 3);
    expect(capitalAnchor!.ny).toBeCloseTo(0.48, 3);

    // Multi-mode ↔ intercity routes extracted (road, railway, sea_lane, air_lane) + speed hints
    expect(index.routes.length).toBeGreaterThanOrEqual(8);
    const routeKinds = new Set(index.routes.map((r) => r.kind));
    expect(routeKinds.has('road')).toBe(true);
    expect(routeKinds.has('railway')).toBe(true);
    expect(routeKinds.has('sea_lane')).toBe(true);
    expect(routeKinds.has('air_lane')).toBe(true);
    expect(index.speedHints.length).toBeGreaterThanOrEqual(3);

    // Compact AI geography digest stays strictly within budget
    const digest = formatWorldbookContextForAiGeography(index, 2400);
    expect(digest.length).toBeGreaterThan(200);
    expect(digest.length).toBeLessThanOrEqual(2400);
    expect(digest).toContain('4000×2500');
  });

  it('deep-queries >= 15 matched city entries (no 8-entry/2800-char cap) and drives parseCityBlueprintPrompt -> generateSettlementStreetMap', () => {
    const index = indexWorldbookText(buildGeneric320EntryWorldbookJson(), 'generic-320.json');
    const query = queryWorldbookForCity(index, '天穹皇城');

    // Must aggregate >= 15 matched entries (23 entries for 天穹皇城!)
    expect(query.totalMatchedCount).toBeGreaterThanOrEqual(20);
    expect(query.matchedEntries.length).toBeGreaterThanOrEqual(15);
    expect(query.suggestedWallRings).toBe(3);
    expect(query.districts.length).toBeGreaterThanOrEqual(8);
    expect(query.landmarks.length).toBeGreaterThanOrEqual(10);
    expect(query.streets.length).toBeGreaterThanOrEqual(3);
    // Regression guard: NO corrupted `[px` artifacts in landmark names
    expect(query.landmarks.every((l) => !l.name.includes('[px') && !l.name.includes('['))).toBe(
      true,
    );

    // Feed cleanly into 0-cost parseCityBlueprintPrompt -> generateSettlementStreetMap
    const bp = parseCityBlueprintPrompt(query.promptForBlueprint, {
      title: '天穹皇城',
      settlementKind: 'capital',
    });
    expect(bp.wallRings).toBe(3);
    expect(bp.landmarks.length).toBeGreaterThanOrEqual(10);
    // General landmarks must NOT falsely inherit a previous ring's ringHint
    expect(bp.landmarks.some((l) => l.ringHint === undefined || l.ringHint === 'outer')).toBe(true);
    expect(bp.landmarks.some((l) => l.ringHint === 'inner' || l.ringHint === 'palace')).toBe(true);

    const cityDoc = generateSettlementStreetMap({
      seed: 'phase8-wb-city-01',
      title: '天穹皇城',
      settlementKind: 'capital',
      scaleKind: 'settlement',
      childBounds: { width: 1600, height: 1000 },
      cityBlueprint: bp,
    });
    expect(validateDocument(cityDoc).ok).toBe(true);

    const layout = cityDoc.extensions['wms.streetLayout'] as unknown as StreetLayoutScene;
    expect(layout.walls).toHaveLength(3);
    expect((layout.landmarks ?? []).length).toBeGreaterThanOrEqual(6);
    expect(layout.streets.length).toBeGreaterThan(8);
  });

  it('builds a complete zero-cost world sculpt plan and sculpts a blank-ocean map cleanly', () => {
    clearEngineCaches();
    const index = indexWorldbookText(buildGeneric320EntryWorldbookJson(), 'generic-320.json');
    const blankDoc = generateDocument('phase8-wb-sculpt-01', {
      template: 'blank-ocean',
      cellCount: 1800,
      realmCount: 0,
      settlementDensity: 0,
    });
    const blankScene = buildRenderScene(blankDoc);

    const plan = buildGeographySculptPlanFromWorldbook(index, blankScene.width, blankScene.height);
    expect(plan.sculptInput.baseLandFill).toBe(true);
    expect((plan.sculptInput.elevationAnchors ?? []).length).toBeGreaterThan(10);
    expect((plan.sculptInput.biomeZones ?? []).length).toBeGreaterThan(5);
    expect((plan.sculptInput.rivers ?? []).length).toBe(0);
    expect((plan.sculptInput.riverSeedAnchors ?? []).length).toBeGreaterThanOrEqual(1);
    expect((plan.sculptInput.lakes ?? []).length).toBeGreaterThanOrEqual(1);
    expect(plan.settlementsToCreate.length).toBeGreaterThanOrEqual(6);
    expect(plan.preferredRoutePairs.length).toBeGreaterThanOrEqual(8);
    expect(plan.scaleConfig).toBeDefined();
    expect(plan.scaleConfig!.units).toBe('km');

    const sculpted = sculptGeographyFromFeatures(blankDoc, blankScene, plan.sculptInput);
    expect(validateDocument(sculpted.document).ok).toBe(true);
    expect(sculpted.scene.hasSculptedTerrain).toBe(true);
    expect(sculpted.riversAdded).toBeGreaterThanOrEqual(1);
    expect(sculpted.lakesAdded).toBeGreaterThanOrEqual(1);
    expect((sculpted.scene.elevationContours ?? []).filter((l) => l.polylines.length > 0).length).toBeGreaterThanOrEqual(4);
    expect(sculpted.scene.cells.some((c) => c.isLand)).toBe(true);
    expect(sculpted.scene.cells.some((c) => !c.isLand && !c.isLake)).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* 2. AI Natural Geography Extraction (Mock Fetch + Zero API Key Leak)        */
/* -------------------------------------------------------------------------- */

describe('Phase 8 ②: runAutoAiGeographyExtraction & parseAiGeographyExtractResponse (0 key leak)', () => {
  it('parses fenced JSON with <think> blocks, Chinese aliases & prototype-safety, and sculpts cleanly', async () => {
    const worldBounds: BBox = [0, 0, 1600, 1000];
    const mockRawAiReply = [
      '<think>Analyzing mountain ridges, coastal sea basins, forests, and rivers...</think>',
      '```json',
      '{',
      '  "__proto__": { "polluted": true },',
      '  "macroSlope": { "westToEast": 0.25, "coastalRing": true },',
      '  "elevationAnchors": [',
      '    { "name": "龙脊主峰", "kind": "主峰", "position": [420, 320], "radius": 135, "intensity": 0.92 },',
      '    { "name": "东海海湾", "kind": "海洋", "position": [1440, 520], "radius": 200, "intensity": 0.9 }',
      '  ],',
      '  "biomeZones": [',
      '    { "name": "苍松林海", "biome": "针叶林", "position": [680, 360], "radius": 130 },',
      '    { "name": "金穗粮仓", "biome": "农田", "position": [860, 560], "radius": 140 }',
      '  ],',
      '  "rivers": [',
      '    { "name": "银星河", "width": 2.4, "points": [[420, 320], [580, 400], [780, 490], [1080, 540], [1360, 520]] }',
      '  ],',
      '  "lakes": [',
      '    { "name": "镜月湖", "polygon": [[740, 440], [790, 435], [805, 475], [760, 495], [730, 470]] }',
      '  ]',
      '}',
      '```',
    ].join('\n');

    const directParse = parseAiGeographyExtractResponse(mockRawAiReply, worldBounds);
    expect(directParse.ok).toBe(true);
    if (!directParse.ok) return;
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(directParse.payload.elevationAnchors).toHaveLength(2);
    expect(directParse.payload.elevationAnchors[0].kind).toBe('peak');
    expect(directParse.payload.elevationAnchors[1].kind).toBe('sea');
    expect(directParse.payload.biomeZones[0].biome).toBe('taiga');
    expect(directParse.payload.biomeZones[1].biome).toBe('farmland');
    expect(directParse.payload.rivers).toHaveLength(1);
    expect(directParse.payload.lakes).toHaveLength(1);

    const sculptPlan = planAiGeographySculptInput(directParse.payload, worldBounds);
    expect(sculptPlan.baseLandFill).toBe(true);

    const cfg: AiVisionProviderConfig = {
      provider: 'openai-compatible',
      baseUrl: MOCK_PHASE8_OPENAI_URL,
      apiKey: MOCK_PHASE8_GEO_KEY,
      model: 'mock-vision-geo-1',
      concurrency: 1,
    };

    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          id: 'chatcmpl-p8-geo',
          choices: [{ index: 0, message: { role: 'assistant', content: mockRawAiReply } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const phases: string[] = [];
    const res = await runAutoAiGeographyExtraction(cfg, {
      sourceImage: { width: 1600, height: 1000 } as unknown as CanvasImageSource,
      sourceWidth: 1600,
      sourceHeight: 1000,
      worldBounds,
      worldbookContext: '画布 4000×2500，西高东低',
      fetchImpl: fetchMock as unknown as typeof fetch,
      imageRenderer: async () => ({
        base64: 'AAAA',
        mimeType: 'image/jpeg',
        dataUrl: 'data:image/jpeg;base64,AAAA',
        byteLength: 1024,
      }),
      onProgress: (p) => phases.push(p.phase),
    });

    expect(res.ok).toBe(true);
    expect(res.sculptInput).toBeDefined();
    expect(phases).toContain('preparing');
    expect(phases).toContain('requesting');
    expect(phases).toContain('parsing');
    expect(phases).toContain('completed');
    expect(JSON.stringify(res)).not.toContain(MOCK_PHASE8_GEO_KEY);

    // Error-path secret redaction check: API key echoed by remote error body MUST NOT leak
    const failingFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          error: { message: `Upstream error while verifying token ${MOCK_PHASE8_GEO_KEY}` },
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const errRes = await runAutoAiGeographyExtraction(cfg, {
      sourceImage: { width: 1600, height: 1000 } as unknown as CanvasImageSource,
      sourceWidth: 1600,
      sourceHeight: 1000,
      worldBounds,
      fetchImpl: failingFetch as unknown as typeof fetch,
      imageRenderer: async () => ({
        base64: 'AAAA',
        mimeType: 'image/jpeg',
        dataUrl: 'data:image/jpeg;base64,AAAA',
        byteLength: 512,
      }),
      retryDelaysMs: [1],
    });
    expect(errRes.ok).toBe(false);
    expect(errRes.message).not.toContain(MOCK_PHASE8_GEO_KEY);
  });
});

/* -------------------------------------------------------------------------- */
/* 3. Deliverable 5: Anti-Jitter 384 Pinned Tile Cache & Shared-Edge Renderer */
/* -------------------------------------------------------------------------- */

describe('Phase 8 ③: Anti-jitter 512px TileImageCache pinning & device-pixel shared-edge backdrop renderer', () => {
  it('sets DEFAULT_TILE_CACHE_ENTRIES === 384, keeps peek() read-only, and never evicts/closes pinned viewport keys', () => {
    expect(DEFAULT_TILE_CACHE_ENTRIES).toBe(384);

    const cache = createTileImageCache(4);
    const closed: string[] = [];
    const makeBitmap = (id: string): TileDrawableLike => ({
      width: 512,
      height: 512,
      close: () => closed.push(id),
    });

    cache.set('tile_a', makeBitmap('tile_a'));
    cache.set('tile_b', makeBitmap('tile_b'));
    cache.set('tile_c', makeBitmap('tile_c'));
    cache.set('tile_d', makeBitmap('tile_d'));

    // `peek()` MUST be pure read-only and NOT bump `tile_a` to most-recently-used
    expect(cache.peek('tile_a')).not.toBeNull();
    expect(cache.keys()).toEqual(['tile_a', 'tile_b', 'tile_c', 'tile_d']);

    // Pin viewport tiles `tile_a` and `tile_b`; adding `tile_e` & `tile_f` MUST evict `tile_c` & `tile_d`, NEVER `tile_a`/`tile_b`
    cache.pinKeys(new Set(['tile_a', 'tile_b']));
    cache.set('tile_e', makeBitmap('tile_e'));
    cache.set('tile_f', makeBitmap('tile_f'));

    expect(cache.peek('tile_a')).not.toBeNull();
    expect(cache.peek('tile_b')).not.toBeNull();
    expect(closed).toContain('tile_c');
    expect(closed).toContain('tile_d');
    expect(closed).not.toContain('tile_a');
    expect(closed).not.toContain('tile_b');

    // Even when ALL entries are pinned and we insert another pinned/active tile, NEVER close pinned bitmaps!
    cache.pinKeys(new Set(['tile_a', 'tile_b', 'tile_e', 'tile_f']));
    cache.set('tile_g', makeBitmap('tile_g'));
    expect(cache.size()).toBe(5); // temporarily exceeds limit 4 to protect on-screen bitmaps
    expect(closed).not.toContain('tile_a');
    expect(closed).not.toContain('tile_b');
    expect(closed).not.toContain('tile_e');
    expect(closed).not.toContain('tile_f');

    // Once viewport moves (unpinning old keys), `pinKeys` immediately reclaims excess unpinned entries
    cache.pinKeys(new Set(['tile_g']));
    expect(cache.size()).toBe(4);
    expect(closed).toContain('tile_a');

    cache.clear();
    expect(cache.size()).toBe(0);
  });

  it('pins visible hashes, uses peekTileImage strictly for lower-level fallbacks (never resolveTileImage), and aligns shared integer device-pixel seams', () => {
    const pyramid: ImageTilePyramidMeta = {
      tileSize: 512,
      maxZoomLevel: 1,
      overviewHash: 'hash_overview',
      levels: [
        {
          level: 0,
          width: 1024,
          height: 512,
          cols: 2,
          rows: 1,
          tiles: {
            '0_0': 'hash_L0_0_0',
            '1_0': 'hash_L0_1_0',
          },
        },
        {
          level: 1,
          width: 2048,
          height: 1024,
          cols: 4,
          rows: 2,
          tiles: {
            '0_0': 'hash_L1_0_0',
            '1_0': 'hash_L1_1_0',
            '2_0': 'hash_L1_2_0',
            '3_0': 'hash_L1_3_0',
            '0_1': 'hash_L1_0_1',
            '1_1': 'hash_L1_1_1',
            '2_1': 'hash_L1_2_1',
            '3_1': 'hash_L1_3_1',
          },
        },
      ],
    };

    // Ready bitmaps: L1 tile (0,0) & (1,0) ready, L1 (0,1) & (1,1) missing -> L0 fallback needed
    const makeImg = (id: string) => ({ width: 512, height: 512, id }) as unknown as CanvasImageSource;
    const readyL1 = new Map<string, CanvasImageSource>([
      ['hash_L1_0_0', makeImg('L1_0_0')],
      ['hash_L1_1_0', makeImg('L1_1_0')],
    ]);
    const readyL0 = new Map<string, CanvasImageSource>([
      ['hash_L0_0_0', makeImg('L0_0_0')],
      ['hash_L0_1_0', makeImg('L0_1_0')],
    ]);

    const resolveTileSpy = vi.fn((hash: string) => readyL1.get(hash) ?? null);
    const peekTileSpy = vi.fn((hash: string) => readyL0.get(hash) ?? null);
    const pinnedSnapshots: Array<Set<string>> = [];
    const onVisibleSpy = vi.fn((hashes: ReadonlySet<string>) => {
      pinnedSnapshots.push(new Set(hashes));
    });

    // Fractional scale + fractional DPR + fractional pan to stress shared-edge integer snapping!
    const viewport: ViewportTransform = {
      tx: 13.37,
      ty: -7.83,
      scale: 1.37,
      viewportWidth: 900,
      viewportHeight: 650,
    };
    const dpr = 1.5;

    const drawImageCalls: Array<{
      img: CanvasImageSource;
      dx: number;
      dy: number;
      dw: number;
      dh: number;
    }> = [];
    const ctx = {
      save: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(),
      rect: vi.fn(),
      clip: vi.fn(),
      setTransform: vi.fn(),
      fillRect: vi.fn(),
      drawImage: vi.fn((img: CanvasImageSource, dx: number, dy: number, dw: number, dh: number) => {
        drawImageCalls.push({ img, dx, dy, dw, dh });
      }),
      globalAlpha: 1,
      imageSmoothingEnabled: true,
      imageSmoothingQuality: 'high',
      filter: 'none',
    } as unknown as CanvasRenderingContext2D;

    const source: CanvasBackdropSource = {
      config: {
        assetId: 'asset_p8_tile_test',
        hash: 'sha256_p8_tile_test',
        mimeType: 'image/png',
        byteSize: 1048576,
        width: 2048,
        height: 1024,
        bounds: [0, 0, 1600, 800],
        opacity: 0.85,
        brightness: 1,
        tilePyramid: pyramid,
      },
      overviewImage: makeImg('overview'),
      resolveTileImage: resolveTileSpy,
      peekTileImage: peekTileSpy,
      onVisibleTileHashes: onVisibleSpy,
    };

    const drawRes = drawBackdropToContext(ctx, 1600, 1000, source, viewport, dpr);
    expect(drawRes.drewOverview).toBe(true);
    expect(drawRes.tilesVisible).toBeGreaterThanOrEqual(4);
    expect(drawRes.tilesDrawn).toBeGreaterThanOrEqual(3);

    // 1. onVisibleTileHashes invoked with overview + target L1 hashes + drawn L0 fallback hash
    expect(onVisibleSpy).toHaveBeenCalled();
    const finalPinned = pinnedSnapshots[pinnedSnapshots.length - 1];
    expect(finalPinned.has('hash_overview')).toBe(true);
    expect(finalPinned.has('hash_L1_0_0')).toBe(true);
    expect(finalPinned.has('hash_L1_1_0')).toBe(true);
    expect(finalPinned.has('hash_L0_0_0')).toBe(true);

    // 2. CRITICAL anti-thrash invariant: resolveTileImage is NEVER called for lower-level L0 fallback hashes!
    const resolvedHashes = resolveTileSpy.mock.calls.map((c) => c[0]);
    expect(resolvedHashes).not.toContain('hash_L0_0_0');
    expect(resolvedHashes).not.toContain('hash_L0_1_0');
    expect(peekTileSpy).toHaveBeenCalledWith('hash_L0_0_0');

    // 3. Exact shared-edge integer device-pixel tile rects (left.x1 === right.x0, zero gap, zero overlap, zero seamPad)
    const rLeft = computeDevicePixelTileRect([0, 0, 400, 400], viewport, dpr);
    const rRight = computeDevicePixelTileRect([400, 0, 800, 400], viewport, dpr);
    const rBottomLeft = computeDevicePixelTileRect([0, 400, 400, 800], viewport, dpr);

    expect(rLeft.every((n) => Number.isInteger(n))).toBe(true);
    expect(rRight.every((n) => Number.isInteger(n))).toBe(true);
    expect(rBottomLeft.every((n) => Number.isInteger(n))).toBe(true);
    // Bit-identical shared seam: left.x1 === right.x0 and top.y1 === bottom.y0
    expect(rLeft[0] + rLeft[2]).toBe(rRight[0]);
    expect(rLeft[1] + rLeft[3]).toBe(rBottomLeft[1]);

    // Verify actual `ctx.drawImage` calls for adjacent tiles L1_0_0 & L1_1_0 share exact integer seam
    const call0 = drawImageCalls.find(
      (c) => (c.img as unknown as { id?: string }).id === 'L1_0_0',
    );
    const call1 = drawImageCalls.find(
      (c) => (c.img as unknown as { id?: string }).id === 'L1_1_0',
    );
    expect(call0).toBeDefined();
    expect(call1).toBeDefined();
    expect(Number.isInteger(call0!.dx)).toBe(true);
    expect(Number.isInteger(call0!.dw)).toBe(true);
    expect(Number.isInteger(call1!.dx)).toBe(true);
    expect(call0!.dx + call0!.dw).toBe(call1!.dx);
  });
});
