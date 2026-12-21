/**
 * World Map Studio — Phase 11 Regression Tests:
 * 1. Defect 3 — Single-Tier Default Iron Rule (`detectTierPlan` in `cityBlueprintParser.ts`):
 *    - Building stories, social classes, horizontal concentric walls, single high terraces,
 *      and standalone underground black-market/culvert mentions NEVER trigger vertical stacking.
 *    - Explicit whole-city vertical descriptions and explicit UI toggles DO trigger multi-tier.
 * 2. Defect 7 (NLP) — Linear Monumental Bridges / Viaducts / Grand Avenues & Anti-Bleeding:
 *    - Pure bridge/viaduct/corridor/avenue suffixes route strictly to `namedStreets` (`namedStreetHints`)
 *      and NEVER to `landmarks`.
 *    - Accurate `style`, `widthMeters`, `connectsFrom`, `connectsTo`, and `summary` extraction
 *      plus lossless forwarding through `buildCityBlueprintFromWorldbookQuery`,
 *      `parseCityBlueprintPrompt`, and `normalizeCityBlueprintSpec`.
 *    - Anti-description-bleeding prevents relational mentions (`连接皇宫与大教堂`, `紧邻学院`,
 *      `隔壁是大教堂`, `对面是王宫`) from misclassifying unrelated entries as `palace`/`academy`/`cathedral`.
 * 3. Defect 6 (Exclusion Firewall) — `excludeSettlementNames` & `collectOtherOverworldSettlementNames`:
 *    - Sibling overworld settlements NEVER leak into active city landmarks/streets/districts.
 *    - Active city itself and legitimate in-city buildings sharing a partial stem are preserved.
 *
 * 100% generic fictional open-source fixtures — zero private names, zero local paths, zero network.
 */

import { describe, expect, it } from 'vitest';
import { indexWorldbookText, queryWorldbookForCity } from '../../src/adapters';
import {
  generateDocument,
  normalizeCityBlueprintSpec,
  parseCityBlueprintPrompt,
} from '../../src/engine';
import {
  buildCityBlueprintFromWorldbookQuery,
  collectOtherOverworldSettlementNames,
} from '../../src/state';

interface RawEntry {
  uid: number;
  comment: string;
  key: string[];
  keysecondary: string[];
  content: string;
  order: number;
}

function makeWorldbook(items: Array<Omit<RawEntry, 'order'>>): string {
  const entries: Record<string, RawEntry> = {};
  for (let i = 0; i < items.length; i += 1) {
    const it = items[i];
    entries[String(it.uid)] = { ...it, order: 10 + i };
  }
  return JSON.stringify({ entries });
}

describe('Phase 11 ①: Single-Tier Default Iron Rule (Defect 3)', () => {
  it('stays strictly single (1F) for building stories, social classes, horizontal walls, terraces, and standalone underground mentions', () => {
    const negativePrompts = [
      '一座宏伟王都，街角有三层楼、三层客栈、高层塔楼、两层木屋和五层宝塔，还有晨光大教堂与皇家学院。',
      '繁华都城里上层贵族居于内城，中层市民在集市贸易，底层贫民与下层奴隶住在南郊。',
      '古代帝国首都拥有三层城墙、三重城郭、三道城墙与双层环墙，中心有星曜王宫。',
      '内陆大城依高台而建，沿石阶可登观星台，另有地下黑市与古旧暗渠隐藏在市井之下。',
      '苍原王都环绕三重城墙与双层环墙，城内有三层客栈和五层宝塔，上层贵族与底层贫民分居南北；高台石阶直抵王宫，暗渠中有地下黑市。',
    ];

    for (const prompt of negativePrompts) {
      const bp = parseCityBlueprintPrompt(prompt);
      expect(bp.stackMode, `prompt should stay single: ${prompt}`).toBe('single');
      expect(bp.tiers, `prompt should have exactly 1 tier: ${prompt}`).toHaveLength(1);
      expect(bp.tiers[0].shortCode).toBe('1F');
      for (const lm of bp.landmarks) {
        expect(lm.tierId).toBe(bp.tiers[0].id);
      }
      for (const st of bp.namedStreets) {
        expect(st.tierId).toBe(bp.tiers[0].id);
      }
    }
  });

  it('triggers multi-tier ONLY for explicit whole-city vertical descriptions or explicit UI toggles', () => {
    const citadelPrompts = [
      '城市分三层，底层有集市，顶层有王宫。',
      '一座垂直三层都城，内有学院与圣殿。',
      '阶梯立体三层城，商业公会居中。',
    ];
    for (const prompt of citadelPrompts) {
      const bp = parseCityBlueprintPrompt(prompt);
      expect(bp.stackMode, prompt).toBe('tiered_citadel');
      expect(bp.tiers.filter((t) => t.zIndex >= 0).length).toBeGreaterThanOrEqual(3);
    }

    const deckPrompts = [
      '浮空上下双层甲板蒸汽都城，上层甲板有议会厅，下层甲板有工坊。',
      '上城区悬于下城区之上的天空都市，中央有空港。',
      '全城分上下层，上层为王庭，下层为船坞。',
    ];
    for (const prompt of deckPrompts) {
      const bp = parseCityBlueprintPrompt(prompt);
      expect(bp.stackMode, prompt).toBe('stacked_decks');
      expect(bp.tiers.filter((t) => t.zIndex >= 0).length).toBeGreaterThanOrEqual(2);
    }

    // Explicit UI toggle overrides neutral single-plane text
    const toggledCitadel = parseCityBlueprintPrompt('一座沿海商港，有集市与旅店。', {
      preferredStackMode: 'tiered_citadel',
    });
    expect(toggledCitadel.stackMode).toBe('tiered_citadel');
    expect(toggledCitadel.tiers).toHaveLength(3);

    const toggledDecks = parseCityBlueprintPrompt('一座河畔古城，有酒馆与铁匠铺。', {
      preferredStackMode: 'stacked_decks',
    });
    expect(toggledDecks.stackMode).toBe('stacked_decks');
    expect(toggledDecks.tiers).toHaveLength(2);
  });
});

describe('Phase 11 ②: Linear Monumental Bridges / Viaducts / Grand Avenues & Anti-Bleeding (Defect 7 NLP)', () => {
  it('routes linear wonders strictly to namedStreets with style, endpoints, widthMeters, summary, and zero palace misclassification', () => {
    const wbJson = makeWorldbook([
      {
        uid: 1,
        comment: '[城市详图] 银澜王都总览',
        key: ['银澜王都'],
        keysecondary: [],
        content: [
          '银澜王都坐落于内陆台地之上，拥有三层城墙与三重城郭，城内有三层客栈与五层宝塔，上层贵族与底层贫民分居不同片区。',
          '主要建筑：白石大拱桥（横跨碧澜河连接皇宫广场与晨星学院的魔法奇观）、云霄空中长廊（连接东苑与西塔）、银澜王宫、晨星学院',
          '另有地下黑市与古旧暗渠。',
        ].join('\n'),
      },
      {
        uid: 2,
        comment: '[建筑与地标] 银澜王都-白石大拱桥',
        key: ['白石大拱桥', '银澜王都'],
        keysecondary: [],
        content:
          '横跨碧澜河的宏伟白色石砌拱桥，连接皇宫广场与晨星学院的魔法奇观。桥身宽阔，中段设有半圆形观景露台与浮雕栏杆。',
      },
      {
        uid: 3,
        comment: '[建筑与地标] 银澜王都-苍穹高架桥',
        key: ['苍穹高架桥', '银澜王都'],
        keysecondary: [],
        content: '跨越商业片区的双层石造高架桥，links North Citadel and Grand Observatory.',
      },
      {
        uid: 4,
        comment: '[建筑与地标] 银澜王都-凯旋御道',
        key: ['凯旋御道', '银澜王都'],
        keysecondary: [],
        content: '北起北门广场，南至银澜王宫，两侧林荫夹道。',
      },
      {
        uid: 5,
        comment: '[建筑与地标] 银澜王都-星晷钟塔',
        key: ['星晷钟塔', '银澜王都'],
        keysecondary: [],
        content: '古老的青铜报时高塔，紧邻皇宫，隔壁是皇家学院，对面是大教堂。',
      },
      {
        uid: 6,
        comment: '[建筑与地标] 银澜王都-白鸽喷泉亭',
        key: ['白鸽喷泉亭', '银澜王都'],
        keysecondary: [],
        content: '静谧的石亭，俯瞰王宫御苑，位于大教堂旁，通往炼金公会与冒险者公会。',
      },
    ]);

    const index = indexWorldbookText(wbJson, 'generic-bridges.json');
    const q = queryWorldbookForCity(index, '银澜王都');

    const lmNames = q.landmarks.map((l) => l.name);
    expect(lmNames).not.toContain('白石大拱桥');
    expect(lmNames).not.toContain('云霄空中长廊');
    expect(lmNames).not.toContain('苍穹高架桥');
    expect(lmNames).not.toContain('凯旋御道');

    const hints = q.namedStreetHints ?? [];
    const archBridge = hints.find((s) => s.name === '白石大拱桥');
    expect(archBridge).toBeDefined();
    expect(archBridge!.style).toBe('monumental_bridge');
    expect(archBridge!.widthMeters).toBeGreaterThanOrEqual(22);
    expect(archBridge!.widthMeters).toBeLessThanOrEqual(28);
    expect(archBridge!.connectsFrom).toBe('皇宫广场');
    expect(archBridge!.connectsTo).toBe('晨星学院');
    expect(archBridge!.summary).toContain('横跨碧澜河');

    const skyCorridor = hints.find((s) => s.name === '云霄空中长廊');
    expect(skyCorridor).toBeDefined();
    expect(skyCorridor!.style).toBe('viaduct');
    expect(skyCorridor!.connectsFrom).toBe('东苑');
    expect(skyCorridor!.connectsTo).toBe('西塔');

    const viaduct = hints.find((s) => s.name === '苍穹高架桥');
    expect(viaduct).toBeDefined();
    expect(viaduct!.style).toBe('viaduct');
    expect(viaduct!.connectsFrom).toBe('North Citadel');
    expect(viaduct!.connectsTo).toBe('Grand Observatory');

    const royalRoad = hints.find((s) => s.name === '凯旋御道');
    expect(royalRoad).toBeDefined();
    expect(royalRoad!.style).toBe('grand_avenue');
    expect(royalRoad!.widthMeters).toBeGreaterThanOrEqual(18);
    expect(royalRoad!.widthMeters).toBeLessThanOrEqual(24);
    expect(royalRoad!.connectsFrom).toBe('北门广场');
    expect(royalRoad!.connectsTo).toBe('银澜王宫');

    // Anti-bleeding: neighboring palace/academy/cathedral references must NOT misclassify unrelated entries
    const clockTower = q.landmarks.find((l) => l.name === '星晷钟塔');
    expect(clockTower).toBeDefined();
    expect(clockTower!.category).not.toBe('palace');
    expect(clockTower!.category).not.toBe('academy');
    expect(clockTower!.category).not.toBe('cathedral');

    const pigeonPavilion = q.landmarks.find((l) => l.name === '白鸽喷泉亭');
    expect(pigeonPavilion).toBeDefined();
    expect(pigeonPavilion!.category).toBe('custom');

    // Real palace stays palace (cleanCityFeatureName strips redundant city stem prefix "银澜" -> "王宫")
    const palace = q.landmarks.find((l) => l.name === '王宫' || l.name === '银澜王宫');
    expect(palace).toBeDefined();
    expect(palace!.category).toBe('palace');

    // End-to-end blueprint forwarding stays single-tier & preserves monumental street metadata
    const bp = buildCityBlueprintFromWorldbookQuery(q, {
      cityTitle: '银澜王都',
      settlementKind: 'capital',
    });
    expect(bp.stackMode).toBe('single');
    expect(bp.tiers).toHaveLength(1);
    const bpBridge = bp.namedStreets.find((s) => s.name === '白石大拱桥');
    expect(bpBridge).toBeDefined();
    expect(bpBridge!.style).toBe('monumental_bridge');
    expect(bpBridge!.connectsFrom).toBe('皇宫广场');
    expect(bpBridge!.connectsTo).toBe('晨星学院');
    expect(bpBridge!.widthMeters).toBe(archBridge!.widthMeters);
    expect(bpBridge!.summary).toBe(archBridge!.summary);
  });

  it('forwards monumental bridge style and endpoints through parseCityBlueprintPrompt and normalizeCityBlueprintSpec', () => {
    const parsed = parseCityBlueprintPrompt(
      '一座繁华内陆王都，有三层城墙与银辉王宫；另有彩虹拱桥，横跨碧河连接银辉王宫与星穹学院的魔法奇观。',
    );
    expect(parsed.stackMode).toBe('single');
    expect(parsed.landmarks.map((l) => l.name)).not.toContain('彩虹拱桥');
    const st = parsed.namedStreets.find((s) => s.name === '彩虹拱桥');
    expect(st).toBeDefined();
    expect(st!.style).toBe('monumental_bridge');
    expect(st!.connectsFrom).toBe('银辉王宫');
    expect(st!.connectsTo).toBe('星穹学院');
    expect(st!.widthMeters).toBeGreaterThanOrEqual(22);

    const roundTripped = normalizeCityBlueprintSpec(parsed);
    const rtSt = roundTripped.namedStreets.find((s) => s.name === '彩虹拱桥');
    expect(rtSt?.style).toBe('monumental_bridge');
    expect(rtSt?.connectsFrom).toBe('银辉王宫');
    expect(rtSt?.connectsTo).toBe('星穹学院');
    expect(rtSt?.widthMeters).toBe(st!.widthMeters);
  });
});

describe('Phase 11 ③: External Overworld Settlement Exclusion Firewall (Defect 6)', () => {
  it('blocks sibling overworld settlement names while keeping active city and legitimate in-city landmarks', () => {
    const wbJson = makeWorldbook([
      {
        uid: 10,
        comment: '[城市] 银澜王都总览',
        key: ['银澜王都'],
        keysecondary: [],
        content: [
          '银澜王都为内陆都城，商路通往枫溪镇、白鸥港。',
          '核心地标: 银澜议政厅、枫溪酒馆、枫溪镇、白鸥城、铁山堡',
        ].join('\n'),
      },
      {
        uid: 11,
        comment: '[城镇] 枫溪镇',
        key: ['枫溪镇', '银澜王都'],
        keysecondary: [],
        content: '位于银澜王都以北两百公里的山谷小镇，以枫林溪流闻名。',
      },
      {
        uid: 12,
        comment: '[港口] 白鸥港（东海）',
        key: ['白鸥港', '银澜王都'],
        keysecondary: [],
        content: '银澜王都最大的外埠贸易海港。',
      },
      {
        uid: 13,
        comment: '[建筑与地标] 银澜王都-翠岚书院',
        key: ['翠岚书院', '银澜王都'],
        keysecondary: [],
        content: '王都内著名的文学书院。',
      },
    ]);

    const index = indexWorldbookText(wbJson, 'generic-exclusion.json');
    const q = queryWorldbookForCity(index, '银澜王都', {
      excludeSettlementNames: ['银澜王都', '枫溪镇', '白鸥港', '铁山堡'],
    });

    const lmNames = q.landmarks.map((l) => l.name);
    // Excluded sibling settlements (and suffix-swapped 白鸥城) MUST NOT appear
    expect(lmNames).not.toContain('枫溪镇');
    expect(lmNames).not.toContain('白鸥港');
    expect(lmNames).not.toContain('白鸥城');
    expect(lmNames).not.toContain('铁山堡');
    expect(q.matchedEntries.map((e) => e.cleanTitle)).not.toContain('枫溪镇');
    expect(q.matchedEntries.map((e) => e.cleanTitle)).not.toContain('白鸥港（东海）');

    // Active city itself and unrelated in-city landmark sharing stem (枫溪酒馆) MUST stay!
    // Note: cleanCityFeatureName strips the redundant city stem prefix ("银澜") from "银澜议政厅" -> "议政厅".
    expect(q.totalMatchedCount).toBeGreaterThanOrEqual(2);
    expect(lmNames).toContain('议政厅');
    expect(lmNames).toContain('翠岚书院');
    expect(lmNames).toContain('枫溪酒馆');
  });

  it('collectOtherOverworldSettlementNames excludes active settlement id and title cleanly', () => {
    const doc = generateDocument('phase11-excl-helper', { cellCount: 400 }, { title: '大世界' });
    doc.layers.settlements = [
      {
        id: 'stl_cap',
        name: '银澜王都',
        kind: 'capital',
        status: 'thriving',
        position: [400, 400],
        importance: 5,
        source: 'manual',
      },
      {
        id: 'stl_town',
        name: '枫溪镇',
        kind: 'town',
        status: 'thriving',
        position: [600, 300],
        importance: 3,
        source: 'manual',
      },
      {
        id: 'stl_port',
        name: '白鸥港',
        kind: 'port',
        status: 'thriving',
        position: [800, 500],
        importance: 3,
        source: 'manual',
      },
    ];
    const excl = collectOtherOverworldSettlementNames(doc, 'stl_cap', '银澜王都内部详图');
    expect(excl).not.toContain('银澜王都');
    expect(excl).toContain('枫溪镇');
    expect(excl).toContain('白鸥港');
  });
});
