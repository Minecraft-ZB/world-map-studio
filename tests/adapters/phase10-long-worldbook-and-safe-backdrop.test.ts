/**
 * World Map Studio — Phase 10 Regression Tests (Adapters, Worldbook & Safe Backdrop):
 * 1. Backdrop-Safe Worldbook Empower:
 *    - `buildGeographySculptPlanFromWorldbook(..., { hasBackdrop: true })` returns
 *      `baseLandFill: false`, `elevationAnchors: []`, `biomeZones: []`, `lakes: []`,
 *      `riverSeedAnchors: []`, `skipSyntheticRivers: true` while STILL extracting
 *      `scaleConfig`, `settlementsToCreate`, `realmsToCreate`, `preferredRoutePairs`.
 * 2. Desert / Basin Elevation Fix:
 *    - Sculpting with `centerUplift: 0.25` + a central desert anchor keeps desert elevation
 *      low (`< 700m`, NEVER `2500m`), while an adjacent mountain anchor rises high (`> 1500m`).
 * 3. Generic 3,500+ Char Single Long-Entry 9-District Inland Capital:
 *    - Fictional entry using `1. 【XX区（...）】` .. `9. 【XX区（...）】`, `核心地标:`,
 *      `特殊地点:`, `街道举例:`, `地理与水利:` (mentioning `内陆无海`, `台地`, `绕经河`).
 *    - Verifies `districts.length >= 6` (9/9), `landmarks.length >= 8`, `streets.length >= 4`,
 *      `0` fake preset names (`紫曜帝宫`, `东关大集市`, `御苑星坛`, `星穹大图书馆`),
 *      `waterMode !== 'coastal_harbor'`, and `CityBlueprintSpec.districts` carries straight
 *      into generated `districtLabels`.
 *
 * 100% generic fictional open-source fixtures — zero private names, zero local paths, zero network.
 */

import { describe, expect, it } from 'vitest';
import {
  buildGeographySculptPlanFromWorldbook,
  indexWorldbookText,
  queryWorldbookForCity,
} from '../../src/adapters';
import {
  STREET_LAYOUT_EXTENSION_KEY,
  buildRenderScene,
  clearEngineCaches,
  generateDocument,
  generateSettlementStreetMap,
  normalizedElevationToMeters,
  sampleTerrainAtPoint,
  sculptGeographyFromFeatures,
} from '../../src/engine';
import { validateDocument, type StreetLayoutScene } from '../../src/schema';
import { buildCityBlueprintFromWorldbookQuery } from '../../src/state';

/* -------------------------------------------------------------------------- */
/* Generic Fictional Worldbook Fixtures                                       */
/* -------------------------------------------------------------------------- */

interface RawEntry {
  uid: number;
  comment: string;
  key: string[];
  keysecondary: string[];
  content: string;
  order: number;
}

const FAKE_PRESET_NAMES = ['紫曜帝宫', '东关大集市', '御苑星坛', '星穹大图书馆'];

function buildSafeBackdropWorldbookJson(): string {
  const entries: Record<string, RawEntry> = {};
  const add = (uid: number, comment: string, key: string[], content: string) => {
    entries[String(uid)] = { uid, comment, key, keysecondary: [], content, order: 100 + uid };
  };

  add(
    1,
    '[世界地形] 苍原大陆坐标总表',
    ['苍原大陆', '地形总览', '比例尺'],
    [
      '画布尺寸：3200 × 2000 像素',
      '比例尺：3 km/像素',
      '大陆中央为赤砂荒漠盆地，北侧矗立寒铁山脉，东侧汇入碧波海。',
      '- 赤砂荒漠 [沙漠] (0.5000, 0.5000): 广袤炽热的中央沙海盆地',
      '- 寒铁主峰 [主峰] (0.2800, 0.2800): 海拔三千米以上的终年雪峰',
      '- 碧波湖 [湖泊] (0.6200, 0.4400): 淡水内陆湖',
      '- 玉带河 [河流] (0.5600, 0.4800): 由北向南流经平原的大河',
      '- 苍原联邦 [国家] (0.5200, 0.5200): 中部贸易联盟',
      '- 青岚都 [首都] (0.5400, 0.4600)（属 苍原联邦）: 内陆九区台地王都',
      '- 铁关堡 [要塞] (0.3800, 0.4200)（属 苍原联邦）: 山麓边关要塞',
      '- 翠谷镇 [城镇] (0.6600, 0.5600)（属 苍原联邦）: 河谷粮仓重镇',
      '- 商道：铁关堡 -> 青岚都',
      '- 官道：青岚都 -> 翠谷镇',
    ].join('\n'),
  );

  return JSON.stringify({ entries });
}

function buildLongEntryNineDistrictCapitalWorldbookJson(): { json: string; entryLength: number } {
  const districts = [
    {
      idx: 1,
      name: '星枢王台区',
      desc: '地势最高的中央台地核心，石阶层叠，总揽全城政令与王室仪典',
      landmarks: ['星枢议政宫', '白玉誓约殿', '日晷观天台'],
      special: '台地北侧保留古石砌暗渠与石栏回廊，每逢庆典点燃长明铜灯。',
      streets: ['星枢御道', '白玉回廊街'],
    },
    {
      idx: 2,
      name: '典政长廊区',
      desc: '汇集各部官署、律法堂与财政档案阁的肃穆行政城区',
      landmarks: ['百官署衙', '衡法判庭', '度支总阁'],
      special: '青石广场四周立有历代律令碑林，午时钟响换岗。',
      streets: ['典政直街', '铭碑横巷'],
    },
    {
      idx: 3,
      name: '苍穹学府区',
      desc: '汇聚学院讲堂、星象观测台与古籍藏馆的文教高地',
      landmarks: ['苍穹总学院', '万卷藏书楼', '浑天星象馆'],
      special: '林荫大道沿缓坡蜿蜒而下，院落间以石拱小桥相通。',
      streets: ['博雅学苑路', '墨香林荫街'],
    },
    {
      idx: 4,
      name: '晨钟圣域区',
      desc: '以白石双塔大教堂为中心的信仰与医疗救济街区',
      landmarks: ['晨钟大圣堂', '净水修道院', '济世医馆'],
      special: '圣堂前庭常年有清水喷泉涌流，汇聚自北山引来的山泉。',
      streets: ['晨钟礼拜道', '白鸽广场街'],
    },
    {
      idx: 5,
      name: '青铜百工区',
      desc: '炉火旺盛的锻造、炼金与机关器具作坊聚集地',
      landmarks: ['百炼铁工坊', '翡翠炼金行', '齿轮钟表社'],
      special: '沿引水渠设有十余座水轮锤坊，昼夜运转不停。',
      streets: ['炉烟锻造街', '水轮渠岸路'],
    },
    {
      idx: 6,
      name: '南桥大市集区',
      desc: '全城最繁忙的粮油布匹贸易集市与旅人落脚点',
      landmarks: ['南桥大市集', '金麦商会所', '琥珀旅人栈'],
      special: '石拱大桥横跨绕城河道，清晨货车络绎不绝。',
      streets: ['南桥通商大道', '织锦货摊街'],
    },
    {
      idx: 7,
      name: '东堤商栈区',
      desc: '靠近河湾货栈的仓储、车马行与跨省转运中心',
      landmarks: ['东堤大货栈', '青驿车马行', '银秤验货堂'],
      special: '河岸筑有低矮石堤与木质卸货坪，专供内河平底驳船停靠。',
      streets: ['东堤货栈街', '驼铃转运路'],
    },
    {
      idx: 8,
      name: '西林苑邸区',
      desc: '贵族庄园、外交使馆与幽静林园并存的低密度住宅台地',
      landmarks: ['西林使馆苑', '松风议事厅', '听泉花园宅'],
      special: '高墙庭院间穿插古柏林带，地势缓升避开闹市喧嚣。',
      streets: ['松风苑邸道', '听泉曲巷'],
    },
    {
      idx: 9,
      name: '北关卫戍区',
      desc: '镇守北门要道与城防军营的军事要地，紧邻外城墙角楼',
      landmarks: ['北关大兵营', '铁卫巡检署', '烽燧望楼'],
      special: '三道瓮城石闸依次排开，城墙厚实并设环城护城河。',
      streets: ['北关校场街', '环墙巡防路'],
    },
  ];

  const blocks: string[] = [
    '青岚王都地处苍原内陆台地之上，整座都城建于起伏有致的天然阶梯高地，四周环绕外城墙、内城墙与宫城墙三重石砌防御体系。',
    '地理与水利: 内陆无海，全城依托高地台地与阶梯地形而建；玉带河自西北山谷绕经城南与城东外围，并分出数条青石引水渠贯穿百工与市集街区，河上设多座精巧石拱桥衔接南北大道，并无任何海港码头。',
    '以下按城区逐一详述青岚王都九大核心片区的布局、代表建筑、风物细节与主要干道：',
  ];

  for (const d of districts) {
    // Deliberately include >25-char parenthetical descriptors on districts 6 & 7
    // to guard against short-regex truncation in stripParentheticalTags / extractDistrictsFromPrompt.
    const headingParen =
      d.idx === 6
        ? '位于南门外河湾交汇处·全城最大粮油布匹交易与长途商旅集散核心片区'
        : d.idx === 7
          ? '沿东侧内河堤岸铺展·汇聚跨省货栈车马行与平底驳船转运码头的仓储片区'
          : `第${d.idx}片区·阶梯台地`;
    blocks.push(
      [
        `${d.idx}. 【${d.name}（${headingParen}）】`,
        `片区概况: ${d.desc}。建筑多采用灰白石灰岩与暖陶瓦片，沿地形等高线错落排布，街巷尺度紧凑有序，高处台缘砌筑石栏与拾级步道，低处巷口汇成可供车马会车的袖珍街心广场。各坊之间设有防火石墙与排水明沟，沿途行道树成片成簇，既保持通风采光，又延续古老都城特有的厚重秩序感。夜间巡逻队按更次沿主干道交接灯牌，居民门前悬挂锻铁小灯，形成层次鲜明的城市肌理与鲜活市井气息。`,
        `核心地标: ${d.landmarks.join('、')}`,
        `特殊地点: ${d.special}日常往来者包括工匠、学者、商旅与城防卫士，周边茶肆、书摊、修补铺与货栈相映成趣，节庆时各片区还会悬起徽记织幡，由主干石道一路延伸至中心台地广场。无论是清晨赶集的农夫车队，还是傍晚归营的巡防骑兵，都能在纵横交错的街巷与精巧石桥间顺畅通行，展现出繁盛而不失克制的内陆帝都风貌。`,
        `街道举例: ${d.streets.join('、')}`,
      ].join('\n'),
    );
  }

  const content = blocks.join('\n\n');
  const entries: Record<string, RawEntry> = {
    '106': {
      uid: 106,
      comment: '[城市详图] 青岚王都九区完整设定',
      key: ['青岚王都', '王都', '九区'],
      keysecondary: [],
      content,
      order: 106,
    },
  };

  return { json: JSON.stringify({ entries }), entryLength: content.length };
}

/* -------------------------------------------------------------------------- */
/* Tests                                                                      */
/* -------------------------------------------------------------------------- */

describe('Phase 10 ①: Backdrop-Safe Worldbook Empower', () => {
  it('suppresses terrain/biome/water overwriting when hasBackdrop=true while keeping scale, settlements, realms & routes', () => {
    const index = indexWorldbookText(buildSafeBackdropWorldbookJson());
    const safePlan = buildGeographySculptPlanFromWorldbook(index, 1600, 1000, [100, 50, 1500, 950], {
      hasBackdrop: true,
    });

    expect(safePlan.sculptInput.baseLandFill).toBe(false);
    expect(safePlan.sculptInput.elevationAnchors).toEqual([]);
    expect(safePlan.sculptInput.biomeZones).toEqual([]);
    expect(safePlan.sculptInput.lakes).toEqual([]);
    expect(safePlan.sculptInput.riverSeedAnchors).toEqual([]);
    expect(safePlan.sculptInput.skipSyntheticRivers).toBe(true);

    // Semantic entities MUST still be extracted
    expect(safePlan.scaleConfig).toBeDefined();
    expect(safePlan.realmsToCreate.length).toBeGreaterThanOrEqual(1);
    expect(safePlan.settlementsToCreate.length).toBeGreaterThanOrEqual(3);
    expect(safePlan.preferredRoutePairs.length).toBeGreaterThanOrEqual(1);

    // Compare with forceSculptOnBackdrop: true -> should emit terrain anchors
    const forcedPlan = buildGeographySculptPlanFromWorldbook(
      index,
      1600,
      1000,
      [100, 50, 1500, 950],
      { hasBackdrop: true, forceSculptOnBackdrop: true },
    );
    expect((forcedPlan.sculptInput.elevationAnchors ?? []).length).toBeGreaterThanOrEqual(1);
    expect((forcedPlan.sculptInput.biomeZones ?? []).length).toBeGreaterThanOrEqual(1);
  });
});

describe('Phase 10 ②: Desert / Basin Elevation Fix', () => {
  it('keeps central desert anchor low (< 700m, never 2500m) under centerUplift=0.25 while adjacent mountain rises high (> 1500m)', () => {
    clearEngineCaches();
    const doc = generateDocument(
      'phase10-desert-fix',
      {
        cellCount: 900,
      },
      { title: '沙漠低地验证' },
    );
    const initialScene = buildRenderScene(doc);

    const desertPos: [number, number] = [800, 500];
    const mountainPos: [number, number] = [360, 260];

    const sculpted = sculptGeographyFromFeatures(doc, initialScene, {
      baseLandFill: true,
      skipSyntheticRivers: true,
      macroSlope: {
        centerUplift: 0.25,
      },
      elevationAnchors: [
        {
          name: '赤砂荒漠',
          position: desertPos,
          radius: 260,
          kind: 'basin',
          intensity: 1,
        },
        {
          name: '寒铁主峰',
          position: mountainPos,
          radius: 220,
          kind: 'mountain',
          intensity: 1,
        },
      ],
      biomeZones: [
        {
          name: '赤砂荒漠',
          position: desertPos,
          radius: 240,
          biome: 'desert',
        },
      ],
    });

    const desertSample = sampleTerrainAtPoint(sculpted.scene, desertPos[0], desertPos[1]);
    const mountainSample = sampleTerrainAtPoint(sculpted.scene, mountainPos[0], mountainPos[1]);
    const desertMeters = desertSample
      ? desertSample.elevationMeters
      : normalizedElevationToMeters(0.5, sculpted.scene.seaLevel);
    const mountainMeters = mountainSample
      ? mountainSample.elevationMeters
      : normalizedElevationToMeters(0.5, sculpted.scene.seaLevel);

    console.info(
      `[P10 DesertFix] desert=${desertMeters.toFixed(0)}m, mountain=${mountainMeters.toFixed(0)}m`,
    );

    expect(desertMeters).toBeLessThan(700);
    expect(mountainMeters).toBeGreaterThan(1500);
  });
});

describe('Phase 10 ③: Generic 3,500+ Char Single Long-Entry 9-District Inland Capital', () => {
  it('parses all 9 districts, >= 8 landmarks, >= 4 streets, respects inland no-sea, zero fake presets, and propagates districts to districtLabels', () => {
    const { json, entryLength } = buildLongEntryNineDistrictCapitalWorldbookJson();
    expect(entryLength).toBeGreaterThanOrEqual(3500);

    const index = indexWorldbookText(json);
    const qBase = queryWorldbookForCity(index, '青岚王都');
    const qChild = queryWorldbookForCity(index, '青岚王都内部详图');

    expect(qBase.districts?.length ?? 0).toBe(9);
    expect(qChild.districts?.length ?? 0).toBe(9);
    expect(qBase.landmarks.length).toBeGreaterThanOrEqual(8);
    expect(qBase.streets.length).toBeGreaterThanOrEqual(4);

    // Zero fake built-in preset names
    const allLmNames = qBase.landmarks.map((l) => l.name);
    const allStNames = qBase.streets;
    for (const fake of FAKE_PRESET_NAMES) {
      expect(allLmNames).not.toContain(fake);
      expect(allStNames).not.toContain(fake);
    }

    const blueprint = buildCityBlueprintFromWorldbookQuery(qBase, {
      cityTitle: '青岚王都',
      settlementKind: 'capital',
      preferredStackMode: 'single',
    });

    expect(blueprint.districts?.length ?? 0).toBe(9);
    expect(blueprint.waterFeatureMode).not.toBe('coastal_harbor');
    expect(blueprint.waterFeatureMode).not.toBe('crescent_harbor');
    expect(blueprint.presetId).toBeUndefined();

    for (const fake of FAKE_PRESET_NAMES) {
      expect(blueprint.landmarks.map((l) => l.name)).not.toContain(fake);
    }

    const cityDoc = generateSettlementStreetMap({
      seed: 'phase10-9district-capital',
      title: '青岚王都',
      settlementKind: 'capital',
      scaleKind: 'settlement',
      childBounds: { width: 1600, height: 1000 },
      cityBlueprint: blueprint,
    });
    expect(validateDocument(cityDoc).ok).toBe(true);

    const layout = cityDoc.extensions?.[
      STREET_LAYOUT_EXTENSION_KEY
    ] as unknown as StreetLayoutScene;
    expect(layout).toBeDefined();
    const labelNames = new Set((layout.districtLabels ?? []).map((d) => d.name));
    expect(labelNames.size).toBeGreaterThanOrEqual(6);
    expect(blueprint.districts!.some((d) => labelNames.has(d))).toBe(true);

    console.info(
      `[P10 LongWB] entryChars=${entryLength}, districts=${qBase.districts?.length}, landmarks=${qBase.landmarks.length}, streets=${qBase.streets.length}, waterMode=${blueprint.waterFeatureMode}, districtLabels=${labelNames.size}`,
    );
  });
});
