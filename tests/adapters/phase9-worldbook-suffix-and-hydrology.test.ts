/**
 * World Map Studio — Phase 9 Regression Tests (Adapters & Worldbook Auto-Hydration):
 * 1. `stripCityMapSuffixes` recursively strips `内部详图`, `街道详图`, `街道图`, `城池图`,
 *    `平面图`, `内部图`, `详图`, `地图` and parenthetical annotations without over-stripping base city names
 * 2. `queryWorldbookForCity` on a 100% generic fictional worldbook:
 *    - `"星辉王都内部详图"` matches identically to `"星辉王都"`
 *    - `parentSettlementName` resolves child map titles cleanly
 *    - Filters out cross-country comparison / price-list / compendium noise titles
 *      (`各国建筑风格对比`, `大陆房产价格汇总`, etc.)
 *    - Strips verbose polity/city/district prefixes (`星辉帝国-星辉王都-中城区-白银圣殿` -> `白银圣殿`)
 *    - `buildCityBlueprintFromWorldbookQuery` contains 0 fake built-in preset names (`紫曜帝宫`, `东关大集市`)
 * 3. `buildGeographySculptPlanFromWorldbook`:
 *    - Emits 0 pre-baked 3-point `rivers`, emits `riverSeedAnchors`, sculpts downhill rivers with 0 uphill climbs
 *    - Sets `skipSyntheticRivers: true` when `options.hasBackdrop === true` (-> `riversAdded === 0`)
 * 4. `buildAiGeographyExtractionPrompt` explicitly requests 6–14 curved river waypoints & mountain ridge polygons
 *
 * 100% generic fictional open-source fixtures — zero private names, zero local paths, zero network.
 */

import { describe, expect, it } from 'vitest';
import {
  buildAiGeographyExtractionPrompt,
  buildGeographySculptPlanFromWorldbook,
  indexWorldbookText,
  queryWorldbookForCity,
  stripCityMapSuffixes,
} from '../../src/adapters';
import {
  STREET_LAYOUT_EXTENSION_KEY,
  buildRenderScene,
  clearEngineCaches,
  generateDocument,
  generateSettlementStreetMap,
  sculptGeographyFromFeatures,
} from '../../src/engine';
import {
  CUSTOM_GEOGRAPHY_EXTENSION_KEY,
  validateDocument,
  type CustomGeographyExtension,
  type StreetLayoutScene,
} from '../../src/schema';
import { buildCityBlueprintFromWorldbookQuery } from '../../src/state';

/* -------------------------------------------------------------------------- */
/* Generic Fictional Worldbook Fixture (Zero Private Lore or Paths)           */
/* -------------------------------------------------------------------------- */

interface RawEntry {
  uid: number;
  comment: string;
  key: string[];
  keysecondary: string[];
  content: string;
  order: number;
}

function buildGenericStarlightWorldbookJson(): string {
  const entries: Record<string, RawEntry> = {};
  let uid = 0;
  const push = (comment: string, keys: string[], content: string, secondary: string[] = []) => {
    entries[String(uid)] = {
      uid,
      comment,
      key: keys,
      keysecondary: secondary,
      content,
      order: 100 + uid,
    };
    uid += 1;
  };

  // Terrain & coordinate index with mountains, plateau, rivers, lake & seas
  push(
    '[世界地形] 星辉大陆地形总览与坐标',
    ['星辉大陆', '地形总览', '比例尺'],
    [
      '画布尺寸：3200 × 2000 像素',
      '比例尺：4 km/像素',
      '全大陆整体西高东低、四周环海，西境矗立霜脊山脉，中央为星辉平原，东侧汇入蔚蓝洋。',
      '- 星辉主大陆 [大陆] (0.5000, 0.5000): 温带辽阔大陆核心',
      '- 霜脊高峰 [主峰] (0.2400, 0.3000): 海拔四千米雪峰脊线',
      '- 霜脊山脉 [山脉] (0.3000, 0.4200): 绵延南北的宏伟山脉',
      '- 苍岚高原 [高原] (0.3900, 0.4600): 雄浑高台',
      '- 苍翠森林 [森林] (0.5600, 0.3600): 广袤温带密林',
      '- 金穗平原 [农田] (0.5500, 0.5600): 肥沃河谷良田',
      '- 星辉河 [河流] (0.5200, 0.4800): 发源于霜脊山脉、向东入海的大河',
      '- 明镜湖 [湖泊] (0.5800, 0.4400): 清澈淡水湖',
      '- 东蔚蓝海 [海洋] (0.9000, 0.5200): 辽阔深海',
      '- 星辉帝国 [国家] (0.5400, 0.5000): 大陆中央强盛帝国',
      '- 星辉王都 [首都] (0.5500, 0.5000)（属 星辉帝国）: 三重城墙宏伟帝都',
      '- 澄海港 [港口] (0.8000, 0.5600)（属 星辉帝国）: 东岸贸易海港',
    ].join('\n'),
  );

  // Core city overview
  push(
    '[城市] 星辉帝国-星辉王都总览',
    ['星辉王都', '王都', '星辉帝国'],
    [
      '星辉王都是星辉帝国的首都，拥有外城墙、内城墙与宫城墙三重同心城墙，并有星辉河穿城而过。',
      '全城分为外城区、中城区与宫城区三大环带，主干道为星辰凯旋大道与银帆商道。',
    ].join('\n'),
  );

  // Landmarks with verbose polity-city-district prefixes
  push(
    '[地标] 星辉帝国-星辉王都-中城区-白银圣殿',
    ['星辉王都', '白银圣殿', '中城区'],
    '坐落于星辉王都中城区中心广场的白银圣殿，双尖穹顶高耸，是星辉帝国的祈祷大教堂。',
  );
  push(
    '[地标] 星辉帝国-星辉王都-宫城区-星耀皇宫',
    ['星辉王都', '星耀皇宫', '宫城区'],
    '位于宫城墙正中的宏伟星耀皇宫与议政金殿，俯瞰全城三环坊市。',
  );
  push(
    '[地标] 星辉帝国-星辉王都-外城区-金穗大市场',
    ['星辉王都', '金穗大市场', '外城区'],
    '外城区最繁华的露天贸易集市与商会货栈，商旅络绎不绝。',
  );
  push(
    '[地标] 星辉王都-中城区-观星魔法学院',
    ['星辉王都', '观星魔法学院'],
    '内城知名高等学府，星象高塔与典籍密室林立。',
  );
  push(
    '[地标] 星辉王都-外城区-铁砧冒险者公会',
    ['星辉王都', '铁砧冒险者公会'],
    '外城南门旁的石木大厅，委托榜前每日聚集各地旅人。',
  );
  push(
    '[地标] 星辉王都-外城区-青松老旅店',
    ['星辉王都', '青松老旅店'],
    '紧邻星辰凯旋大道的百年旅店，炉火温暖整洁。',
  );
  push(
    '[地标] 星辉王都-外城区-暮鼓酒馆',
    ['星辉王都', '暮鼓酒馆'],
    '星辉河畔的热闹酒馆，常有吟游诗人弹唱。',
  );
  push(
    '[地标] 星辉王都-内城区-星辰大图书馆',
    ['星辉王都', '星辰大图书馆'],
    '珍藏古籍与大陆测绘档案的石砌藏书馆。',
  );

  // Cross-country comparison / price-list / compendium NOISE entries that mention 星辉王都 in body!
  push(
    '[设定汇总] 各国建筑风格对比',
    ['建筑风格', '对比', '星辉王都'],
    '本文对比大陆各国的建筑风格差异：星辉王都偏重白石尖顶，北方王国偏重原木堡垒，南方城邦偏重彩瓦拱廊。',
  );
  push(
    '[经济] 大陆房产价格汇总',
    ['房产价格', '物价', '星辉王都'],
    '各国房产价格对比表：星辉王都中城区宅院每栋约 1200 金币，澄海港货栈每座约 800 金币。',
  );
  push(
    '[参考] 世界各国物价与租金一览表',
    ['物价一览表', '租金', '星辉王都'],
    '汇总星辉王都与周边各城旅店宿费、面包物价及商铺租金对比。',
  );
  push(
    '[总览] 大陆各国货币换算总览',
    ['货币换算', '各国', '星辉王都'],
    '在星辉王都与澄海港通用的金币、银币及各国钱币汇率一览。',
  );

  return JSON.stringify({ entries });
}

/* -------------------------------------------------------------------------- */
/* 1. Recursive Map Suffix Stripping (`stripCityMapSuffixes`)                 */
/* -------------------------------------------------------------------------- */

describe('Phase 9 ①: stripCityMapSuffixes recursive stripping', () => {
  it('recursively strips all map/detail suffixes and parenthetical annotations cleanly', () => {
    expect(stripCityMapSuffixes('星辉王都内部详图')).toBe('星辉王都');
    expect(stripCityMapSuffixes('星辉王都街道详图')).toBe('星辉王都');
    expect(stripCityMapSuffixes('星辉王都街道图')).toBe('星辉王都');
    expect(stripCityMapSuffixes('星辉王都城池图')).toBe('星辉王都');
    expect(stripCityMapSuffixes('星辉王都平面图')).toBe('星辉王都');
    expect(stripCityMapSuffixes('星辉王都内部图')).toBe('星辉王都');
    expect(stripCityMapSuffixes('星辉王都详图')).toBe('星辉王都');
    expect(stripCityMapSuffixes('星辉王都地图')).toBe('星辉王都');

    // Recursive multi-suffix & parenthetical combinations
    expect(stripCityMapSuffixes('星辉王都内部详图地图')).toBe('星辉王都');
    expect(stripCityMapSuffixes('星辉王都街道详图（1F）')).toBe('星辉王都');
    expect(stripCityMapSuffixes('星辉王都 - 城池平面图 [完整版]')).toBe('星辉王都');

    // Base city names without map suffix remain untouched
    expect(stripCityMapSuffixes('星辉王都')).toBe('星辉王都');
    expect(stripCityMapSuffixes('澄海港')).toBe('澄海港');
  });
});

/* -------------------------------------------------------------------------- */
/* 2. Worldbook City Query: Suffix Parity, Parent Fallback, Noise & Prefixes  */
/* -------------------------------------------------------------------------- */

describe('Phase 9 ②: queryWorldbookForCity & buildCityBlueprintFromWorldbookQuery', () => {
  it('matches "星辉王都内部详图" identically to "星辉王都", supports parentSettlementName, filters noise, strips prefixes, and emits 0 fake presets', () => {
    const index = indexWorldbookText(buildGenericStarlightWorldbookJson(), 'generic-starlight.json');

    const baseQuery = queryWorldbookForCity(index, '星辉王都');
    const suffixQuery = queryWorldbookForCity(index, '星辉王都内部详图');

    expect(baseQuery.totalMatchedCount).toBeGreaterThanOrEqual(8);
    expect(suffixQuery.cityName).toBe(baseQuery.cityName);
    expect(suffixQuery.totalMatchedCount).toBe(baseQuery.totalMatchedCount);
    expect(suffixQuery.matchedEntries.map((e) => e.uid)).toEqual(
      baseQuery.matchedEntries.map((e) => e.uid),
    );
    expect(suffixQuery.landmarks.map((l) => l.name)).toEqual(baseQuery.landmarks.map((l) => l.name));
    expect(suffixQuery.streets).toEqual(baseQuery.streets);
    expect(suffixQuery.suggestedWallRings).toBe(3);

    // parentSettlementName fallback resolves child maps whose title omits the city name
    const parentFallbackQuery = queryWorldbookForCity(index, '内部详图', {
      parentSettlementName: '星辉王都',
    });
    expect(parentFallbackQuery.totalMatchedCount).toBe(baseQuery.totalMatchedCount);
    expect(parentFallbackQuery.landmarks.map((l) => l.name)).toEqual(
      baseQuery.landmarks.map((l) => l.name),
    );

    // Prefixed dashed/middle-dot anchor names (e.g. "皇都·星辉王都内部详图") resolve identically to base city
    const prefixedAnchorQuery = queryWorldbookForCity(index, '皇都·星辉王都内部详图');
    expect(prefixedAnchorQuery.totalMatchedCount).toBe(baseQuery.totalMatchedCount);
    expect(prefixedAnchorQuery.landmarks.map((l) => l.name)).toEqual(
      baseQuery.landmarks.map((l) => l.name),
    );

    // Cross-country comparison / price-list / compendium noise titles must be strictly excluded
    const matchedTitles = suffixQuery.matchedEntries.map((e) => e.title);
    for (const noiseTitle of [
      '各国建筑风格对比',
      '大陆房产价格汇总',
      '世界各国物价与租金一览表',
      '大陆各国货币换算总览',
    ]) {
      expect(
        matchedTitles.some((t) => t.includes(noiseTitle)),
        `Noise entry "${noiseTitle}" must be filtered out`,
      ).toBe(false);
    }

    // Verbose polity/city/district prefixes stripped cleanly: "星辉帝国-星辉王都-中城区-白银圣殿" -> "白银圣殿"
    const lmNames = suffixQuery.landmarks.map((l) => l.name);
    expect(lmNames).toContain('白银圣殿');
    expect(lmNames).toContain('星耀皇宫');
    expect(lmNames).toContain('金穗大市场');
    for (const name of lmNames) {
      expect(name, `Cleaned landmark "${name}" must not keep verbose polity prefix`).not.toContain(
        '星辉帝国-',
      );
      expect(name, `Cleaned landmark "${name}" must not keep verbose city prefix`).not.toContain(
        '星辉王都-',
      );
      expect(name.length, `Cleaned landmark "${name}" should stay concise`).toBeLessThanOrEqual(14);
    }

    // buildCityBlueprintFromWorldbookQuery produces 0 fake built-in preset names
    const blueprint = buildCityBlueprintFromWorldbookQuery(suffixQuery, {
      cityTitle: '星辉王都内部详图',
      settlementKind: 'capital',
    });
    expect(blueprint.presetId).toBeUndefined();

    const bpNames = [
      ...blueprint.landmarks.map((l) => l.name),
      ...blueprint.namedStreets.map((s) => s.name),
    ];
    const forbiddenFakePresets = [
      '紫曜帝宫',
      '东关大集市',
      '铜杯老酒馆',
      '晨光大教堂',
      '御苑星坛',
    ];
    for (const fake of forbiddenFakePresets) {
      expect(bpNames, `Blueprint must never contain fake preset name "${fake}"`).not.toContain(fake);
    }
    expect(blueprint.landmarks.some((l) => l.name === '白银圣殿')).toBe(true);
    expect(blueprint.landmarks.some((l) => l.name === '星耀皇宫')).toBe(true);

    // End-to-end generation from worldbook blueprint validates cleanly with 0 fake preset names in rendered landmarks
    const cityDoc = generateSettlementStreetMap({
      seed: 'phase9-starlight-city-01',
      title: '星辉王都',
      settlementKind: 'capital',
      scaleKind: 'settlement',
      childBounds: { width: 1600, height: 1000 },
      cityBlueprint: blueprint,
    });
    expect(validateDocument(cityDoc).ok).toBe(true);
    const layout = cityDoc.extensions[STREET_LAYOUT_EXTENSION_KEY] as unknown as StreetLayoutScene;
    const renderedLmNames = (layout.landmarks ?? []).map((l) => l.name);
    for (const fake of forbiddenFakePresets) {
      expect(renderedLmNames).not.toContain(fake);
    }
    expect(renderedLmNames).toContain('白银圣殿');
  });
});

/* -------------------------------------------------------------------------- */
/* 3. Worldbook Sculpt Plan Hydrology & AI Geography Prompt                   */
/* -------------------------------------------------------------------------- */

describe('Phase 9 ③: buildGeographySculptPlanFromWorldbook hydrology & AI geography prompt', () => {
  it('emits 0 pre-baked 3-point rivers, uses riverSeedAnchors for downhill hydrology, and skips synthetic rivers on backdrops', () => {
    clearEngineCaches();
    const index = indexWorldbookText(buildGenericStarlightWorldbookJson(), 'generic-starlight.json');
    const blankDoc = generateDocument('phase9-wb-hydrology-01', {
      template: 'blank-ocean',
      cellCount: 1600,
      realmCount: 0,
      settlementDensity: 0,
    });
    const blankScene = buildRenderScene(blankDoc);

    // Standalone world (hasBackdrop: false): 0 pre-baked rivers, >= 1 riverSeedAnchors, downhill rivers sculpted
    const standalonePlan = buildGeographySculptPlanFromWorldbook(
      index,
      blankScene.width,
      blankScene.height,
      undefined,
      { hasBackdrop: false },
    );
    expect((standalonePlan.sculptInput.rivers ?? []).length).toBe(0);
    expect((standalonePlan.sculptInput.riverSeedAnchors ?? []).length).toBeGreaterThanOrEqual(1);
    expect(standalonePlan.sculptInput.skipSyntheticRivers).not.toBe(true);

    const sculpted = sculptGeographyFromFeatures(blankDoc, blankScene, standalonePlan.sculptInput);
    expect(validateDocument(sculpted.document).ok).toBe(true);
    expect(sculpted.riversAdded).toBeGreaterThanOrEqual(1);

    const customGeo = sculpted.document.extensions[
      CUSTOM_GEOGRAPHY_EXTENSION_KEY
    ] as CustomGeographyExtension | undefined;
    for (const river of customGeo?.rivers ?? []) {
      let prevElev = Infinity;
      let uphillClimbs = 0;
      for (const pt of river.points) {
        const cid = sculpted.scene.mesh.findCell(pt[0], pt[1]);
        const elev = sculpted.scene.cells[cid].elevation;
        if (prevElev !== Infinity && elev > prevElev + 0.002) {
          uphillClimbs += 1;
        }
        prevElev = Math.min(prevElev, elev);
      }
      expect(uphillClimbs).toBe(0);
    }

    // Backdrop mode (hasBackdrop: true): skipSyntheticRivers === true -> 0 synthetic rivers added
    const backdropPlan = buildGeographySculptPlanFromWorldbook(
      index,
      blankScene.width,
      blankScene.height,
      [0, 0, blankScene.width, blankScene.height],
      { hasBackdrop: true },
    );
    expect((backdropPlan.sculptInput.rivers ?? []).length).toBe(0);
    expect(backdropPlan.sculptInput.skipSyntheticRivers).toBe(true);

    const sculptedBackdrop = sculptGeographyFromFeatures(
      blankDoc,
      blankScene,
      backdropPlan.sculptInput,
    );
    expect(validateDocument(sculptedBackdrop.document).ok).toBe(true);
    expect(sculptedBackdrop.riversAdded).toBe(0);
  });

  it('buildAiGeographyExtractionPrompt explicitly requests 6–14 curved river waypoints and mountain ridge polygons', () => {
    const prompt = buildAiGeographyExtractionPrompt({
      worldBounds: [0, 0, 1600, 1000],
    });
    expect(prompt).toMatch(/6\s*[~–-]\s*14/);
    expect(prompt).toContain('waypoints');
    expect(prompt).toContain('弯曲路径点');
    expect(prompt).toMatch(/山脉.*脊线.*多边形|脊线多边形/);
    expect(prompt).toContain('biome: "mountain"');
    expect(prompt).toContain('polygon');
  });
});
