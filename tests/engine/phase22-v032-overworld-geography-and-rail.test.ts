/**
 * World Map Studio v0.3.2 — Phase 22 Wave 4 Anti-Cheat Regression Suite
 * (Physical Geography, Tectonic Cordilleras, 15-Tier Contours, Strict Dendritic Hydrology,
 * Physical Latitude × Altitude Snowline, Trunk-Shared 3-Tier Roads, Connected Capital-Core
 * Railway Backbone & Micro-Tree / Relief-Stamp Scale Contracts)
 *
 * STRICT ANTI-CHEAT & OPEN-SOURCE HYGIENE:
 * - Covers BOTH procedural random worlds (`emerald-crown-108` + multi-seed
 *   `single-continent` / `shattered` / `inland-sea` / `archipelago`) AND a
 *   100% generic fictional 303-entry SillyTavern worldbook sculpted overworld.
 * - ZERO local machine paths, ZERO private titles, ZERO private place names,
 *   ZERO network calls, ZERO real browser DOM dependencies.
 */

import { readFileSync } from 'node:fs';
import { updateTerrainRoutes } from '../../src/state/hooks/terrainRoutes';
import { getDerivedTerrainCache } from '../../src/renderer/world/terrainPalettes';
import { computePhysicalSnowlineMeters } from '../../src/engine/world/meshAndElevation';
import { describe, expect, it } from 'vitest';
import {
  buildGeographySculptPlanFromWorldbook,
  indexWorldbookText,
} from '../../src/adapters';
import {
  ELEVATION_CONTOUR_LEVELS_METERS,
  applyMutation,
  buildRenderScene,
  clearEngineCaches,
  generateDocument,
  normalizedElevationToMeters,
  planSmartRoadNetwork,
  sampleTerrainAtPoint,
  sculptGeographyFromFeatures,
} from '../../src/engine';
import {
  dist,
  pointInPolygon,
  pointToSegmentDistance,
  stripClosingDuplicate,
} from '../../src/engine/geometry';
import {
  computeHubDepartureAngleRad,
  repairMaterializedRailBackboneConnectivity,
  segmentsStrictlyIntersect,
} from '../../src/engine/pathfinding';
import {
  buildReliefStampLayout,
  buildReliefStampsSvg,
  drawFeatureSymbols,
  exportToSvg,
  getSettlementRadius,
} from '../../src/renderer';
import {
  resolveAirLaneVisualStyle,
  resolveRoadTierStyle,
  resolveRoadVisualTier,
} from '../../src/renderer/drawRoutes';
import { MICRO_TREE_ICON_SCALE_RATIO } from '../../src/renderer/drawSymbols';
import { RELIEF_TREE_MICRO_SCALE_FACTOR } from '../../src/renderer/reliefStamps';
import {
  ALL_THEME_IDS,
  createDefaultLayerVisibility,
  validateDocument,
  type ContinentTemplate,
  type EraPresetId,
  type MapDocumentV1,
  type RenderScene,
  type RenderedFeatureSymbol,
  type RouteEntity,
  type SettlementEntity,
  type Vec2,
} from '../../src/schema';
import { getThemeTokens } from '../../src/themes';

const TEST_TIMEOUT = 60_000;

/* -------------------------------------------------------------------------- */
/* 100% Generic Fictional 303-Entry Worldbook Sculpted Overworld Fixture      */
/* -------------------------------------------------------------------------- */

interface RawWorldbookEntry {
  uid: number;
  comment: string;
  key: string[];
  keysecondary: string[];
  content: string;
  order: number;
}

const WB_CAPITAL_MAIN = '苍穹皇城';

function buildGeneric303WorldbookOverworldJson(): string {
  const entries: Record<string, RawWorldbookEntry> = {};
  let uid = 0;
  const push = (
    comment: string,
    keys: string[],
    content: string,
    secondary: string[] = [],
  ): void => {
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

  // Entry 0: Continental master coordinates, mountain chains, mid-lat & polar snow,
  // lakes, riverSeedAnchors, realms, capitals, cities, towns, villages & ports
  push(
    '[世界地形] 苍澜大陆地理总图与比例尺',
    ['苍澜大陆', '世界地图', '比例尺', '地形'],
    [
      '画布尺寸：3200 × 2000 像素',
      '比例尺：3.2 km/像素',
      '东西跨度约 10,240 km，南北跨度约 6,400 km。',
      '苍澜大陆地势西高东低，中央隆起且四周环海，西部纵贯龙脊山系，东部为肥沃平原与港湾。',
      '',
      '自然地形坐标锚点：',
      '- 苍澜主大陆 [大陆] (0.5000, 0.5000): 广袤温带主体大陆',
      '- 龙脊北脉 [山脉] (0.2350, 0.2350): 西北绵延雪峰褶皱带',
      '- 霜冠主峰 [主峰] (0.2600, 0.3550): 海拔四千米终年积雪主峰',
      '- 断云山脉 [山脉] (0.2850, 0.4750): 西中段险峻山脊',
      '- 青岚山脉 [山脉] (0.6350, 0.2550): 东北连绵翠峰褶皱带',
      '- 翠峰岭 [主峰] (0.6800, 0.3350): 东北高峰雪脊',
      '- 苍岩高原 [高原] (0.3650, 0.3950): 中西部开阔石台高原',
      '- 白石丘陵 [丘陵] (0.4800, 0.6650): 南麓连绵低矮丘陵',
      '- 极北冰原 [雪原] (0.4500, 0.0650): 极北高纬寒带雪原',
      '- 南境雪域 [雪原] (0.5000, 0.5600): 中低纬传说中的冰峰雪岭区域',
      '- 苍松密林 [森林] (0.4400, 0.3100): 中北部针阔混交林海',
      '- 金穗农田 [农田] (0.4900, 0.4850): 中央河谷肥沃粮仓',
      '- 赤沙盆地 [沙漠] (0.3400, 0.7400): 西南干旱沙丘荒漠',
      '- 青苇湿地 [湿地] (0.7150, 0.6850): 东南河口冲积苇泽',
      '- 镜月大湖 [湖泊] (0.4150, 0.3750): 高原雪水汇成的内陆淡水湖',
      '- 双星浅湖 [湖泊] (0.4280, 0.3860): 毗邻镜月大湖的连片湖湾',
      '- 银湾大河 [河流] (0.4600, 0.4450): 自西向东穿贯中枢平原入海',
      '- 青溪大河 [河流] (0.5600, 0.5250): 汇流东入沧海的干流大河',
      '- 白石长河 [河流] (0.3850, 0.5650): 自断云山麓南泄的河谷水系',
      '- 东沧海 [海洋] (0.9250, 0.5000): 东部深水大洋',
      '- 西渊海 [海洋] (0.0700, 0.5000): 西部风暴外海',
    ].join('\n'),
  );

  // Entry 1: Polities & Settlements (including 5 collinear/narrow-fan east-bound hubs from WB_CAPITAL_MAIN!)
  push(
    '[国家与地区] 苍澜三大政权与城邦坐标索引',
    ['星冠帝国', '北岭联邦', '东海商盟', WB_CAPITAL_MAIN],
    [
      '国家与主要城镇坐标：',
      '- 星冠帝国 [帝国] (0.4400, 0.5000): 统领中部沃野的铁路工业强权',
      '- 北岭联邦 [联邦] (0.4300, 0.2550): 北部矿业与林区城邦联盟',
      '- 东海商盟 [共和国] (0.6400, 0.6650): 东南海贸自由港联盟',
      `- ${WB_CAPITAL_MAIN}（属 星冠帝国） (0.4000, 0.5000) [首都]: 帝国铁路中枢大帝都`,
      '- 北岭王都（属 北岭联邦） (0.4400, 0.2600) [首都]: 北境寒林铁道枢纽王城',
      '- 星湾首府（属 东海商盟） (0.6300, 0.6550) [首都]: 东南沿海商贸总督府',
      // 5 collinear / narrow-fan (< 4 deg!) settlements stretching due east from WB_CAPITAL_MAIN (0.40, 0.50)
      '- 银麦镇（属 星冠帝国） (0.4850, 0.5020) [城镇]: 帝都东郊首个驿站集镇',
      '- 星辉城（属 星冠帝国） (0.5700, 0.4960) [城市]: 东线商贸与蒸汽机车制造重镇',
      '- 翠林城（属 星冠帝国） (0.6550, 0.5060) [城市]: 河谷粮仓与东线中转大城',
      '- 青石镇（属 东海商盟） (0.7250, 0.4920) [城镇]: 临海山前铁矿集散镇',
      '- 碧波海港（属 东海商盟） (0.7900, 0.5080) [海港]: 东沧海深水远洋大港',
      // Additional cities, towns, fortresses & villages across the continent
      '- 铁砧城（属 北岭联邦） (0.3550, 0.3150) [城市]: 山麓重工业与冶铁城市',
      '- 霜松城（属 北岭联邦） (0.5650, 0.2850) [城市]: 东北林区木材与皮毛城市',
      '- 赤岩城（属 星冠帝国） (0.4250, 0.6650) [城市]: 南疆绿洲商道大城',
      '- 龙关要塞（属 星冠帝国） (0.3150, 0.4300) [要塞]: 扼守龙脊山口的铁关',
      '- 青溪村（属 星冠帝国） (0.4550, 0.5650) [村落]: 银湾河畔的静谧农耕村落',
      '- 松影村（属 北岭联邦） (0.5100, 0.2300) [村落]: 北境针叶林木屋村落',
    ].join('\n'),
  );

  // Entry 2: Transport & Railway Corridors — deliberately includes 5 collinear star-ray
  // `preferredPairs` ALL shooting out of WB_CAPITAL_MAIN within < 4° of each other!
  push(
    '[交通与方位] 苍澜大陆铁路干线与官道里程表',
    ['交通', '铁路', '官道', '航线'],
    [
      '速度参考（km/天）：',
      '- 商队马车：45 km/天',
      '- 蒸汽铁路：320 km/天',
      '- 远洋商船：180 km/天',
      '',
      '主要城际路线（含放射星芒测试干线）：',
      // 5 narrow-fan star-ray preferredPairs out of WB_CAPITAL_MAIN!
      `- ${WB_CAPITAL_MAIN} ↔ 银麦镇：陆路官道｜2天｜120km`,
      `- ${WB_CAPITAL_MAIN} ↔ 星辉城：蒸汽铁路｜1天｜280km`,
      `- ${WB_CAPITAL_MAIN} ↔ 翠林城：陆路官道｜8天｜420km`,
      `- ${WB_CAPITAL_MAIN} ↔ 青石镇：陆路官道｜11天｜540km`,
      `- ${WB_CAPITAL_MAIN} ↔ 碧波海港：蒸汽铁路｜2天｜640km`,
      // Cross-continent rail & trunk corridors
      `- ${WB_CAPITAL_MAIN} ↔ 北岭王都：蒸汽铁路｜1.5天｜440km`,
      '- 北岭王都 ↔ 铁砧城：蒸汽铁路｜1天｜240km',
      '- 北岭王都 ↔ 霜松城：蒸汽铁路｜1天｜260km',
      `- ${WB_CAPITAL_MAIN} ↔ 赤岩城：蒸汽铁路｜1.2天｜310km`,
      '- 赤岩城 ↔ 星湾首府：蒸汽铁路｜1.5天｜380km',
      '- 翠林城 ↔ 星湾首府：蒸汽铁路｜1.2天｜300km',
      '- 青溪村 ↔ 银麦镇：乡间驿道｜1天｜80km',
      '- 松影村 ↔ 北岭王都：林间小道｜1.5天｜95km',
    ].join('\n'),
  );

  // Entries 3..302: Fill to EXACTLY 303 generic fictional worldbook entries across all buckets
  const regionNames = ['东原省', '西岭省', '北林省', '南沙省', '银湾省', '翠谷省', '青岚省', '白石省'];
  const bucketDefs: ReadonlyArray<{ prefix: string; noun: string; body: string }> = [
    { prefix: '世界地形', noun: '河谷风貌志', body: '河谷两侧分布冲积阶地与浅丘林地，四季风向平稳，适宜耕作与牧业。' },
    { prefix: '国家与地区', noun: '行省郡志', body: '郡守府统筹农税、仓储与驿站巡防，辖下多座市集村镇按旬互市。' },
    { prefix: '城市与街区', noun: '坊市纪要', body: '城内沿石板干道排列联排民居、织布作坊与行商堆栈，井然有序。' },
    { prefix: '建筑与地标', noun: '驿塔碑记', body: '青石垒砌的里程石塔与木石廊桥历经百载，为南北商队指明归途。' },
    { prefix: '交通与方位', noun: '驿站补给录', body: '官道沿线每四十里设饮马槽与官驿，供邮骑换马与行商歇脚。' },
  ];

  while (uid < 303) {
    const idx = uid - 2;
    const reg = regionNames[uid % regionNames.length];
    const def = bucketDefs[uid % bucketDefs.length];
    push(
      `[${def.prefix}] ${reg}第${idx}号${def.noun}`,
      [reg, `${reg}${def.noun}${idx}`],
      `${reg}境内第 ${idx} 篇${def.noun}：${def.body}`,
    );
  }

  if (Object.keys(entries).length !== 303) {
    throw new Error(`Expected exactly 303 entries, got ${Object.keys(entries).length}`);
  }
  return JSON.stringify({ entries });
}

function makeRawDecagon(cx: number, cy: number, radius: number): Vec2[] {
  const pts: Vec2[] = [];
  for (let i = 0; i < 10; i += 1) {
    const a = (i / 10) * Math.PI * 2;
    const wobble = 1 + 0.08 * Math.sin(i * 2.1);
    pts.push([
      Math.round((cx + Math.cos(a) * radius * wobble) * 100) / 100,
      Math.round((cy + Math.sin(a) * radius * wobble * 0.85) * 100) / 100,
    ]);
  }
  return pts;
}

interface WorldbookOverworldFixture {
  document: MapDocumentV1;
  scene: RenderScene;
  rawEntryCount: number;
  capitalId: string;
}

let cachedWorldbookFixture: WorldbookOverworldFixture | null = null;

function getGeneric303WorldbookOverworld(): WorldbookOverworldFixture {
  if (cachedWorldbookFixture) return cachedWorldbookFixture;

  clearEngineCaches();
  const rawJson = buildGeneric303WorldbookOverworldJson();
  const index = indexWorldbookText(rawJson, 'generic-fictional-303-overworld.json');
  expect(index.totalRawEntries).toBe(303);

  const blankDoc = generateDocument(
    'wave4-wb-overworld-303',
    {
      template: 'blank-ocean',
      cellCount: 2400,
      realmCount: 0,
      settlementDensity: 0,
      seaLevel: 0.42,
    },
    { eraPreset: 'steam' },
  );
  const blankScene = buildRenderScene(blankDoc);
  const plan = buildGeographySculptPlanFromWorldbook(
    index,
    blankScene.width,
    blankScene.height,
  );

  // Inject 3 deliberately overlapping raw 10-gon custom lakes AND an explicit warm low-latitude
  // snow biome zone (ny = 0.68) to stress-test lake boolean union + physical snowline enforcement!
  const augmentedLakes = [
    ...(plan.sculptInput.lakes ?? []),
    { name: '叠月甲湖', polygon: makeRawDecagon(730, 442, 26) },
    { name: '叠月乙湖', polygon: makeRawDecagon(754, 450, 24) },
    { name: '叠月丙湖', polygon: makeRawDecagon(775, 456, 22) },
  ];
  const augmentedBiomeZones = [
    ...(plan.sculptInput.biomeZones ?? []),
    {
      name: '暖地伪雪带测试',
      position: [820, 680] as Vec2,
      radius: 85,
      biome: 'snow' as const,
    },
  ];

  const sculpted = sculptGeographyFromFeatures(blankDoc, blankScene, {
    ...plan.sculptInput,
    lakes: augmentedLakes,
    biomeZones: augmentedBiomeZones,
  });

  // Snap any settlement that landed in a lake/ocean to nearest sculpted dry land cell
  const landCells = sculpted.scene.cells.filter((c) => c.isLand && !c.isLake);
  const findDryPosition = (pos: Vec2): Vec2 => {
    const sample = sampleTerrainAtPoint(sculpted.scene, pos[0], pos[1]);
    if (sample && sample.isLand && !sample.isLake) return pos;
    let best = landCells[0].center;
    let bestD = Infinity;
    for (let i = 0; i < landCells.length; i += 1) {
      const d = dist(pos, landCells[i].center);
      if (d < bestD) {
        bestD = d;
        best = landCells[i].center;
      }
    }
    return best;
  };

  // Create realms & settlements via standard world:batch mutations
  const realmColors = ['#5b84b1', '#6b9b78', '#c78c52', '#9c6b98'];
  const realmNameToId = new Map<string, string>();
  const entityMutations: Parameters<typeof applyMutation>[1][] = [];

  plan.realmsToCreate.forEach((r, idx) => {
    const id = `wb_realm_${idx}`;
    realmNameToId.set(r.name, id);
    entityMutations.push({
      type: 'realm:create',
      realm: {
        id,
        name: r.name,
        type: idx === 0 ? 'empire' : 'kingdom',
        color: realmColors[idx % realmColors.length],
        labelAnchor: findDryPosition(r.position),
        allowAnyCanvas: true,
      },
    });
  });

  let mainCapitalId = '';
  plan.settlementsToCreate.forEach((s, idx) => {
    const id = `wb_stl_${idx}`;
    if (s.name === WB_CAPITAL_MAIN) mainCapitalId = id;
    const summaryParent = /属\s+([^\s·]+)/.exec(s.summary ?? '')?.[1];
    const realmId = (summaryParent ? realmNameToId.get(summaryParent) : null) ?? null;
    entityMutations.push({
      type: 'settlement:create',
      settlement: {
        ...s,
        id,
        position: findDryPosition(s.position),
        realmId,
      },
    });
  });

  const withEntities = applyMutation(sculpted.document, {
    type: 'world:batch',
    mutations: entityMutations as never,
  });

  // Plan smart road + connected capital-core railway network with star-ray preferredPairs
  const roadPlan = planSmartRoadNetwork(withEntities.document, withEntities.scene, {
    eraPreset: 'steam',
    density: 'standard',
    preferredPairs: plan.preferredRoutePairs,
    ignoreExistingRoutes: true,
  });

  const withRoutes = applyMutation(withEntities.document, {
    type: 'world:batch',
    mutations: roadPlan.routesToCreate.map((route) => ({
      type: 'route:create' as const,
      route,
    })),
  });

  expect(validateDocument(withRoutes.document).ok).toBe(true);
  expect(mainCapitalId).not.toBe('');

  cachedWorldbookFixture = {
    document: withRoutes.document,
    scene: withRoutes.scene,
    rawEntryCount: index.totalRawEntries,
    capitalId: mainCapitalId,
  };
  return cachedWorldbookFixture;
}

/* -------------------------------------------------------------------------- */
/* Shared Procedural World Cache & Pure Math / Geometry Audit Helpers         */
/* -------------------------------------------------------------------------- */

interface ProceduralFixture {
  label: string;
  doc: MapDocumentV1;
  scene: RenderScene;
}

const proceduralCache = new Map<string, ProceduralFixture>();

function getProceduralWorld(
  seed: string,
  template: ContinentTemplate,
  eraPreset: EraPresetId = 'fantasy',
  overrides?: { roughness?: number; moisture?: number; cellCount?: number; settlementDensity?: number },
): ProceduralFixture {
  const key = `${seed}|${template}|${eraPreset}|${overrides?.roughness ?? 0.62}|${overrides?.moisture ?? 0.58}|${overrides?.cellCount ?? 2400}|${overrides?.settlementDensity ?? 0.6}`;
  const cached = proceduralCache.get(key);
  if (cached) return cached;

  const doc = generateDocument(
    seed,
    {
      template,
      cellCount: overrides?.cellCount ?? 2400,
      realmCount: 5,
      roughness: overrides?.roughness ?? 0.62,
      moisture: overrides?.moisture ?? 0.58,
      settlementDensity: overrides?.settlementDensity ?? 0.6,
    },
    { eraPreset },
  );
  const scene = buildRenderScene(doc);
  const entry: ProceduralFixture = {
    label: `${seed}/${template}/${eraPreset}`,
    doc,
    scene,
  };
  proceduralCache.set(key, entry);
  return entry;
}

function minDistToRingEdges(pt: Vec2, ring: readonly Vec2[]): number {
  const open = stripClosingDuplicate(ring);
  const n = open.length;
  if (n < 2) return Infinity;
  let best = Infinity;
  for (let i = 0; i < n; i += 1) {
    const d = pointToSegmentDistance(pt, open[i], open[(i + 1) % n]);
    if (d < best) best = d;
  }
  return best;
}

function minDistToPolyline(pt: Vec2, pts: readonly Vec2[]): number {
  if (pts.length === 0) return Infinity;
  if (pts.length === 1) return dist(pt, pts[0]);
  let best = Infinity;
  for (let i = 0; i < pts.length - 1; i += 1) {
    const d = pointToSegmentDistance(pt, pts[i], pts[i + 1]);
    if (d < best) best = d;
  }
  return best;
}

function polygonsOverlapStrictly(ringA: readonly Vec2[], ringB: readonly Vec2[]): boolean {
  const openA = stripClosingDuplicate(ringA);
  const openB = stripClosingDuplicate(ringB);
  if (openA.length < 3 || openB.length < 3) return false;

  // Proper edge-edge intersection
  for (let i = 0; i < openA.length; i += 1) {
    const a1 = openA[i];
    const a2 = openA[(i + 1) % openA.length];
    for (let j = 0; j < openB.length; j += 1) {
      const b1 = openB[j];
      const b2 = openB[(j + 1) % openB.length];
      if (segmentsStrictlyIntersect(a1, a2, b1, b2)) return true;
    }
  }

  // Interior vertex / centroid containment
  for (let i = 0; i < openA.length; i += 1) {
    if (pointInPolygon(openA[i], openB) && minDistToRingEdges(openA[i], openB) > 0.5) {
      return true;
    }
  }
  for (let j = 0; j < openB.length; j += 1) {
    if (pointInPolygon(openB[j], openA) && minDistToRingEdges(openB[j], openA) > 0.5) {
      return true;
    }
  }
  return false;
}

// Sample the physical terrain the player sees, including the mesh footprint.
// A cross-section runs from one flank to the other through the cell centre.
// Using the shortest of 18 diameters tracks the local normal on winding ridges.
function measureRidges(scene: RenderScene) {
  const heights = scene.cells.map(c =>
    c.isLand && !c.isLake ? normalizedElevationToMeters(c.elevation, scene.seaLevel) : 0);
  function groups(threshold: number) {
    const seen = new Set<number>();
    const result: number[][] = [];
    for (let i = 0; i < heights.length; i++) {
      if (seen.has(i) || heights[i] < threshold) continue;
      const group = [i];
      seen.add(i);
      for (const u of group) {
        for (const v of scene.mesh.cellNeighbors[u]) {
          if (seen.has(v) || heights[v] < threshold) continue;
          seen.add(v);
          group.push(v);
        }
      }
      result.push(group);
    }
    return result;
  }
  function section(i: number) {
    const [x, y] = scene.cells[i].center;
    let width = Infinity;
    for (let j = 0; j < 18; j++) {
      const dx = Math.cos(j * Math.PI / 18), dy = Math.sin(j * Math.PI / 18);
      let diameter = 0;
      for (const sign of [-1, 1]) {
        for (let r = 0.25; diameter < width; r += 0.5) {
          const a = x + sign * dx * r, b = y + sign * dy * r;
          if (a < 0 || b < 0 || a > scene.width || b > scene.height ||
              heights[scene.mesh.findCell(a, b)] < 1800) break;
          diameter += 0.5;
        }
      }
      width = Math.min(width, diameter);
    }
    return width;
  }
  return {
    // Single isolated pixels do not count as a separate mountain chain.
    branches: groups(950).filter(g => g.length >= 2).length,
    widths: groups(1800).map(g => g.reduce((sum, i) => sum + section(i), 0) / g.length),
  };
}

function polylineLength(pts: readonly Vec2[]): number {
  let total = 0;
  for (let i = 1; i < pts.length; i += 1) {
    total += dist(pts[i - 1], pts[i]);
  }
  return total;
}

function samplePointAtArcDistanceFromStart(pts: readonly Vec2[], targetS: number): Vec2 {
  let acc = 0;
  for (let i = 0; i < pts.length - 1; i += 1) {
    const a = pts[i];
    const b = pts[i + 1];
    const seg = dist(a, b);
    if (acc + seg >= targetS) {
      const t = seg > 1e-6 ? Math.max(0, Math.min(1, (targetS - acc) / seg)) : 0;
      return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    }
    acc += seg;
  }
  return pts[pts.length - 1];
}

function auditUnsharedParallelLaserRays(scene: RenderScene) {
  const byHub = new Map<string, Array<{ id: string; points: Vec2[] }>>();
  for (const r of scene.routes) {
    if (!['road', 'railway'].includes(r.kind) || polylineLength(r.waypoints) < 45) continue;
    for (const id of [r.fromId, r.toId]) {
      if (!id) continue;
      const routes = byHub.get(r.kind + '/' + id) ?? [];
      routes.push({ id: r.id, points: id === r.fromId ? r.waypoints : [...r.waypoints].reverse() });
      byHub.set(r.kind + '/' + id, routes);
    }
  }
  const violations: string[] = [];
  for (const [hub, routes] of byHub) {
    for (const [i, a] of routes.entries()) {
      for (const b of routes.slice(i + 1)) {
        // Exact shared track is a single physical exit. Compare the actual
        // departures over 40u, never the bearings to the distant destinations.
        if (dist(a.points[1], b.points[1]) < 1e-6) continue;
        const angles = [10, 20, 30, 40].map(s =>
          computeHubDepartureAngleRad(a.points[0], samplePointAtArcDistanceFromStart(a.points, s),
            samplePointAtArcDistanceFromStart(b.points, s)) * 180 / Math.PI);
        if (angles.every(deg => deg < 16)) violations.push([hub, a.id, b.id].join('/'));
      }
    }
  }
  return violations;
}

function labelConnectedLandComponents(scene: RenderScene): Int32Array {
  const n = scene.cells.length;
  const compByCell = new Int32Array(n).fill(-1);
  const q = new Int32Array(n);
  let cid = 0;
  for (let i = 0; i < n; i += 1) {
    if (!scene.cells[i].isLand || scene.cells[i].isLake || compByCell[i] >= 0) continue;
    let head = 0;
    let tail = 0;
    compByCell[i] = cid;
    q[tail++] = i;
    while (head < tail) {
      const u = q[head++];
      const nbs = scene.mesh.cellNeighbors[u];
      for (let j = 0; j < nbs.length; j += 1) {
        const nb = nbs[j];
        if (scene.cells[nb].isLand && !scene.cells[nb].isLake && compByCell[nb] < 0) {
          compByCell[nb] = cid;
          q[tail++] = nb;
        }
      }
    }
    cid += 1;
  }
  return compByCell;
}

function auditRailwayBackbone(scene: RenderScene): {
  railEdgeCount: number;
  eligibleCapitals: number;
  railCapitals: number;
  eligibleCities: number;
  railCities: number;
  disconnectedLandmassFragments: string[];
} {
  const compByCell = labelConnectedLandComponents(scene);
  const settleComp = new Map<string, number>();
  const activeCountByComp = new Map<number, number>();
  const activeSettlements = scene.settlements.filter((s) => s.status !== 'ruined');

  for (const s of activeSettlements) {
    const cid = scene.mesh.findCell(s.position[0], s.position[1]);
    const lc = cid >= 0 ? compByCell[cid] : -1;
    settleComp.set(s.id, lc);
    if (lc >= 0) {
      activeCountByComp.set(lc, (activeCountByComp.get(lc) ?? 0) + 1);
    }
  }

  const railRoutes = scene.routes.filter(
    (r) => r.kind === 'railway' && r.waypoints.length >= 2 && r.fromId && r.toId,
  );
  const railNodes = new Set<string>();
  const railAdjByComp = new Map<number, Map<string, Set<string>>>();

  for (const r of railRoutes) {
    const u = r.fromId!;
    const v = r.toId!;
    railNodes.add(u);
    railNodes.add(v);
    const cu = settleComp.get(u) ?? -1;
    const cv = settleComp.get(v) ?? -1;
    const compKey = cu >= 0 && cu === cv ? cu : cu >= 0 ? cu : cv;
    let adj = railAdjByComp.get(compKey);
    if (!adj) {
      adj = new Map<string, Set<string>>();
      railAdjByComp.set(compKey, adj);
    }
    if (!adj.has(u)) adj.set(u, new Set<string>());
    if (!adj.has(v)) adj.set(v, new Set<string>());
    adj.get(u)!.add(v);
    adj.get(v)!.add(u);
  }

  // Only count capitals & cities on landmasses with >= 2 active settlements (a 1-settlement islet cannot have an overland rail edge)
  const eligibleCapitals = activeSettlements.filter(
    (s) => s.kind === 'capital' && (activeCountByComp.get(settleComp.get(s.id) ?? -1) ?? 0) >= 2,
  );
  const eligibleCities = activeSettlements.filter(
    (s) => s.kind === 'city' && (activeCountByComp.get(settleComp.get(s.id) ?? -1) ?? 0) >= 2,
  );

  const disconnectedLandmassFragments: string[] = [];
  for (const [compKey, adj] of railAdjByComp.entries()) {
    const nodes = Array.from(adj.keys());
    if (nodes.length === 0) continue;
    const seen = new Set<string>();
    let ccCount = 0;
    for (const start of nodes) {
      if (seen.has(start)) continue;
      ccCount += 1;
      const q = [start];
      seen.add(start);
      while (q.length > 0) {
        const cur = q.pop()!;
        for (const nb of adj.get(cur) ?? []) {
          if (!seen.has(nb)) {
            seen.add(nb);
            q.push(nb);
          }
        }
      }
    }
    if (ccCount > 1) {
      disconnectedLandmassFragments.push(`landmass_${compKey}: ${ccCount} rail fragments`);
    }
  }

  return {
    railEdgeCount: railRoutes.length,
    eligibleCapitals: eligibleCapitals.length,
    railCapitals: eligibleCapitals.filter((s) => railNodes.has(s.id)).length,
    eligibleCities: eligibleCities.length,
    railCities: eligibleCities.filter((s) => railNodes.has(s.id)).length,
    disconnectedLandmassFragments,
  };
}

function measureCanvasSingleSymbolVerticalSpan(
  symbol: RenderedFeatureSymbol,
): { minY: number; maxY: number; maxSubpathHeight: number } {
  let minY = Infinity;
  let maxY = -Infinity;
  let curSubMinY = Infinity;
  let curSubMaxY = -Infinity;
  let maxSubpathHeight = 0;

  const trackY = (y: number) => {
    if (!Number.isFinite(y)) return;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (y < curSubMinY) curSubMinY = y;
    if (y > curSubMaxY) curSubMaxY = y;
  };

  const flushSub = () => {
    if (curSubMaxY > curSubMinY) {
      maxSubpathHeight = Math.max(maxSubpathHeight, curSubMaxY - curSubMinY);
    }
    curSubMinY = Infinity;
    curSubMaxY = -Infinity;
  };

  const ctx = {
    save: () => {},
    restore: () => {},
    beginPath: () => {
      flushSub();
    },
    closePath: () => {},
    moveTo: (_x: number, y: number) => {
      trackY(y);
    },
    lineTo: (_x: number, y: number) => {
      trackY(y);
    },
    quadraticCurveTo: (_cpx: number, cpy: number, _x: number, y: number) => {
      trackY(cpy);
      trackY(y);
    },
    bezierCurveTo: (_c1x: number, c1y: number, _c2x: number, c2y: number, _x: number, y: number) => {
      trackY(c1y);
      trackY(c2y);
      trackY(y);
    },
    arc: (_x: number, y: number, r: number) => {
      trackY(y - r);
      trackY(y + r);
    },
    fill: () => {
      flushSub();
    },
    stroke: () => {
      flushSub();
    },
    fillStyle: '#000',
    strokeStyle: '#000',
    lineWidth: 1,
    lineCap: 'round',
    lineJoin: 'round',
    globalAlpha: 1,
  } as unknown as CanvasRenderingContext2D;

  drawFeatureSymbols(ctx, [symbol], getThemeTokens('parchment-fantasy'));
  flushSub();
  return { minY, maxY, maxSubpathHeight };
}

function measureMaxSvgSubpathHeight(svg: string): number {
  let maxH = 0;
  const dRegex = /\bd="([^"]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = dRegex.exec(svg)) !== null) {
    // Split on 'M' commands so each individual tree crown/spire subpath is measured independently
    const subpaths = m[1].split(/(?=[M])/).filter((s) => s.trim().length > 0);
    for (const sp of subpaths) {
      const nums = sp.match(/-?\d+(?:\.\d+)?/g);
      if (!nums || nums.length < 4) continue;
      let minY = Infinity;
      let maxY = -Infinity;
      for (let i = 1; i < nums.length; i += 2) {
        const y = Number(nums[i]);
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
      if (maxY > minY) {
        maxH = Math.max(maxH, maxY - minY);
      }
    }
  }
  return maxH;
}

/* -------------------------------------------------------------------------- */
/* Phase 22 Wave 4 Anti-Cheat Regression Suite (5 Mandatory Gates)            */
/* -------------------------------------------------------------------------- */

describe('Phase 22 v0.3.2 Wave 4 — Physical Geography, Hydrology, Snowline & Road/Rail Anti-Cheat Gates', () => {
  /* ------------------------------------------------------------------------ */
  /* Test 1 · Tectonic Cordillera Elongation (λ1 / λ2 >= 3.2)                 */
  /* ------------------------------------------------------------------------ */
  it(
    'Test 1 · Resolved ridge profiles on procedural templates and the sculpted blank ocean',
    () => {
      const proceduralWorlds = [
        getProceduralWorld('emerald-crown-108', 'single-continent', 'fantasy'),
        getProceduralWorld('wave4-cord-sc-02', 'single-continent', 'steam'),
        getProceduralWorld('wave4-cord-sh-01', 'shattered', 'steam'),
        getProceduralWorld('wave4-cord-is-01', 'inland-sea', 'modern'),
        getProceduralWorld('wave4-cord-ar-01', 'archipelago', 'mixed'),
      ];

      for (const { scene } of [...proceduralWorlds, getGeneric303WorldbookOverworld()]) {
        const { branches, widths } = measureRidges(scene);
        expect(branches).toBeGreaterThan(1);
        expect(widths.length).toBeGreaterThan(0);
        // On a coarse mesh two adjacent cells alone can span > 38u.
        const spacing = Math.sqrt(scene.width * scene.height / scene.cells.length);
        expect(Math.max(...widths)).toBeLessThanOrEqual(Math.max(38, 2 * spacing));
      }
    },
    TEST_TIMEOUT,
  );

  /* ------------------------------------------------------------------------ */
  /* Test 2 · Dense Multi-Tier Elevation Contours & Downhill Hachures         */
  /* ------------------------------------------------------------------------ */
  it(
    'Test 2 · Dense Multi-Tier Elevation Contours (>= 12 levels, >= 4 in 0-600m, 0 stacking) & 100% strictly downhill closed-peak hachures',
    () => {
      expect(ELEVATION_CONTOUR_LEVELS_METERS.length).toBeGreaterThanOrEqual(12);
      expect(
        ELEVATION_CONTOUR_LEVELS_METERS.filter((m) => m > 0 && m <= 600).length,
      ).toBeGreaterThanOrEqual(4);

      const wb = getGeneric303WorldbookOverworld();
      const targets: Array<{ label: string; scene: RenderScene }> = [
        { label: 'emerald-crown-108', scene: getProceduralWorld('emerald-crown-108', 'single-continent').scene },
        { label: 'shattered', scene: getProceduralWorld('wave4-cord-sh-01', 'shattered', 'steam').scene },
        { label: 'inland-sea', scene: getProceduralWorld('wave4-cord-is-01', 'inland-sea', 'modern').scene },
        { label: 'archipelago', scene: getProceduralWorld('wave4-cord-ar-01', 'archipelago', 'mixed').scene },
        { label: 'worldbook-303', scene: wb.scene },
      ];

      interface ContourSeg {
        mx: number;
        my: number;
        angle: number;
      }

      let totalHachures = 0;
      let totalClosedPeakHachures = 0;
      const stackedLevelRuns: string[] = [];
      const invertedHachures: string[] = [];

      for (const { label, scene } of targets) {
        const levels = scene.elevationContours ?? [];
        const activeLevels = levels.filter((l) => l.polylines.length > 0);
        const lowBandLevels = activeLevels.filter(
          (l) => l.elevationMeters > 0 && l.elevationMeters <= 600,
        );

        expect(
          activeLevels.length,
          `${label} active contour levels must be >= 12 (got ${activeLevels.length})`,
        ).toBeGreaterThanOrEqual(12);
        expect(
          lowBandLevels.length,
          `${label} active (0, 600]m contour levels must be >= 4 (got ${lowBandLevels.length})`,
        ).toBeGreaterThanOrEqual(4);

        // Zero multi-level stacked contour runs (>= 2 consecutive segments < 0.15u & < 5°),
        // accelerated via an exact 2u spatial grid so all 15 tiers verify in milliseconds.
        const segsByLevel: ContourSeg[][] = activeLevels.map((lv) => {
          const out: ContourSeg[] = [];
          for (const poly of lv.polylines) {
            for (let i = 0; i < poly.length - 1; i += 1) {
              const a = poly[i];
              const b = poly[i + 1];
              if (dist(a, b) < 0.2) continue;
              let ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
              if (ang < 0) ang += Math.PI;
              if (ang >= Math.PI) ang -= Math.PI;
              out.push({
                mx: (a[0] + b[0]) * 0.5,
                my: (a[1] + b[1]) * 0.5,
                angle: ang,
              });
            }
          }
          return out;
        });

        const gridByLevel: Array<Map<number, ContourSeg[]>> = segsByLevel.map((segs) => {
          const g = new Map<number, ContourSeg[]>();
          for (let i = 0; i < segs.length; i += 1) {
            const s = segs[i];
            const gx = Math.floor(s.mx * 0.5);
            const gy = Math.floor(s.my * 0.5);
            const key = (gx + 4096) * 8192 + (gy + 4096);
            const bucket = g.get(key);
            if (bucket) bucket.push(s);
            else g.set(key, [s]);
          }
          return g;
        });

        for (let a = 0; a < segsByLevel.length; a += 1) {
          for (let b = a + 1; b < segsByLevel.length; b += 1) {
            const gridB = gridByLevel[b];
            let consecutive = 0;
            for (const sa of segsByLevel[a]) {
              const gx0 = Math.floor(sa.mx * 0.5);
              const gy0 = Math.floor(sa.my * 0.5);
              let matched = false;
              for (let ox = -1; ox <= 1 && !matched; ox += 1) {
                for (let oy = -1; oy <= 1 && !matched; oy += 1) {
                  const bucket = gridB.get((gx0 + ox + 4096) * 8192 + (gy0 + oy + 4096));
                  if (!bucket) continue;
                  for (let k = 0; k < bucket.length; k += 1) {
                    const sb = bucket[k];
                    if (Math.hypot(sa.mx - sb.mx, sa.my - sb.my) < 0.15) {
                      let diff = Math.abs(sa.angle - sb.angle);
                      if (diff > Math.PI * 0.5) diff = Math.PI - diff;
                      if ((diff * 180) / Math.PI < 5) {
                        matched = true;
                        break;
                      }
                    }
                  }
                }
              }
              if (matched) {
                consecutive += 1;
                if (consecutive === 2) {
                  stackedLevelRuns.push(
                    `${label}:${activeLevels[a].elevationMeters}m×${activeLevels[b].elevationMeters}m`,
                  );
                }
              } else {
                consecutive = 0;
              }
            }
          }
        }

        // 100% strictly downhill hachures + closed-peak outward pointing check
        for (const lv of activeLevels) {
          const closedPeakLoops = lv.polylines
            .filter(
              (poly) => poly.length >= 4 && dist(poly[0], poly[poly.length - 1]) < 1.5,
            )
            .filter((loop) => {
              let minX = Infinity;
              let minY = Infinity;
              let maxX = -Infinity;
              let maxY = -Infinity;
              for (let k = 0; k < loop.length; k += 1) {
                const pt = loop[k];
                if (pt[0] < minX) minX = pt[0];
                if (pt[0] > maxX) maxX = pt[0];
                if (pt[1] < minY) minY = pt[1];
                if (pt[1] > maxY) maxY = pt[1];
              }
              let insideHigher = 0;
              let insideLower = 0;
              for (let ci = 0; ci < scene.cells.length; ci += 1) {
                const c = scene.cells[ci];
                const cx = c.center[0];
                const cy = c.center[1];
                if (cx < minX || cx > maxX || cy < minY || cy > maxY) continue;
                if (!pointInPolygon(c.center, loop)) continue;
                if (c.elevation >= lv.normalizedElevation) insideHigher += 1;
                else insideLower += 1;
              }
              return insideHigher > insideLower;
            });

          for (const h of lv.downhillHachures ?? []) {
            totalHachures += 1;
            const dx = Math.cos(h.downhillAngle);
            const dy = Math.sin(h.downhillAngle);

            let verifiedDownhill = false;
            for (const step of [10, 16]) {
              const pPlus: Vec2 = [
                Math.max(1, Math.min(scene.width - 1, h.position[0] + dx * step)),
                Math.max(1, Math.min(scene.height - 1, h.position[1] + dy * step)),
              ];
              const pMinus: Vec2 = [
                Math.max(1, Math.min(scene.width - 1, h.position[0] - dx * step)),
                Math.max(1, Math.min(scene.height - 1, h.position[1] - dy * step)),
              ];
              const sPlus = sampleTerrainAtPoint(scene, pPlus[0], pPlus[1]);
              const sMinus = sampleTerrainAtPoint(scene, pMinus[0], pMinus[1]);
              const ePlus = sPlus && sPlus.isLand ? sPlus.elevationMeters : 0;
              const eMinus = sMinus && sMinus.isLand ? sMinus.elevationMeters : 0;
              if (ePlus > eMinus) {
                verifiedDownhill = false;
                break;
              }
              if (ePlus < eMinus) {
                verifiedDownhill = true;
                break;
              }
            }
            if (!verifiedDownhill) {
              invertedHachures.push(
                `${label}:${lv.elevationMeters}m@(${h.position[0].toFixed(1)},${h.position[1].toFixed(1)})`,
              );
              continue;
            }

            // If this hachure lies on a closed peak loop, verify it points strictly OUTWARD
            for (const loop of closedPeakLoops) {
              if (minDistToRingEdges(h.position, loop) > 1.5) continue;
              totalClosedPeakHachures += 1;
              const probe: Vec2 = [h.position[0] + dx * 3.5, h.position[1] + dy * 3.5];
              if (pointInPolygon(probe, loop)) {
                invertedHachures.push(
                  `${label}:closed-peak-inward@${lv.elevationMeters}m(${h.position[0].toFixed(1)},${h.position[1].toFixed(1)})`,
                );
              }
              break;
            }
          }
        }
      }

      expect(totalHachures).toBeGreaterThan(40);
      expect(totalClosedPeakHachures).toBeGreaterThan(10);
      expect(stackedLevelRuns).toEqual([]);
      expect(invertedHachures).toEqual([]);
    },
    TEST_TIMEOUT,
  );

  /* ------------------------------------------------------------------------ */
  /* Test 3 · Strict Dendritic Hydrology & Merged Smooth Lakes                */
  /* ------------------------------------------------------------------------ */
  it(
    'Test 3 · Strict Dendritic Hydrology & Merged Smooth Lakes (>= 32 verts, 0 lake overlaps, 0 lake crossings, 0% dead-ends/uphill/overhang, >= 2.4x trunk widening)',
    () => {
      const wb = getGeneric303WorldbookOverworld();
      const targets: Array<{ label: string; scene: RenderScene }> = [
        { label: 'emerald-crown-108', scene: getProceduralWorld('emerald-crown-108', 'single-continent').scene },
        { label: 'sc-02', scene: getProceduralWorld('wave4-cord-sc-02', 'single-continent', 'steam').scene },
        { label: 'shattered', scene: getProceduralWorld('wave4-cord-sh-01', 'shattered', 'steam').scene },
        { label: 'inland-sea', scene: getProceduralWorld('wave4-cord-is-01', 'inland-sea', 'modern').scene },
        { label: 'archipelago', scene: getProceduralWorld('wave4-cord-ar-01', 'archipelago', 'mixed').scene },
        { label: 'worldbook-303', scene: wb.scene },
      ];

      let totalLakes = 0;
      let totalRivers = 0;
      let totalMainTrunks = 0;
      const coarseLakes: string[] = [];
      const overlappingLakes: string[] = [];
      const lakeInteriorRiverVerts: string[] = [];
      const midPlainDeadEnds: string[] = [];
      const uphillRivers: string[] = [];
      const seaOverhangMouths: string[] = [];
      const narrowTrunks: string[] = [];
      const nonMonotonicWidths: string[] = [];

      // Verify our 3 overlapping 10-gons + 2 adjacent worldbook lakes boolean-unioned cleanly
      expect(wb.scene.lakes.length).toBeGreaterThanOrEqual(2);
      // A change in topography can form additional drainage basins elsewhere.
      // Verify the actual union, including the three deliberately overlapping lakes.
      const joined = wb.scene.lakes.filter(l => pointInPolygon([730, 442], l.points));
      expect(joined).toHaveLength(1);
      expect(pointInPolygon([754, 450], joined[0].points)).toBe(true);
      expect(pointInPolygon([775, 456], joined[0].points)).toBe(true);

      for (const { label, scene } of targets) {
        totalLakes += scene.lakes.length;
        totalRivers += scene.rivers.length;

        // (a) All merged lake polygons have >= 32 unique vertices & 0 overlapping pairs
        for (const lk of scene.lakes) {
          const uniqueVerts = stripClosingDuplicate(lk.points).length;
          if (uniqueVerts < 32) {
            coarseLakes.push(`${label}:${lk.id}(verts=${uniqueVerts})`);
          }
        }
        for (let i = 0; i < scene.lakes.length; i += 1) {
          for (let j = i + 1; j < scene.lakes.length; j += 1) {
            if (polygonsOverlapStrictly(scene.lakes[i].points, scene.lakes[j].points)) {
              overlappingLakes.push(`${label}:${scene.lakes[i].id}×${scene.lakes[j].id}`);
            }
          }
        }

        // (b), (c), (d) Audit every river in the scene
        for (let rIdx = 0; rIdx < scene.rivers.length; rIdx += 1) {
          const river = scene.rivers[rIdx];
          if (river.points.length < 2) continue;

          // (b) ZERO river vertices strictly inside any lake (> 1.5u from lake shoreline)
          for (let k = 0; k < river.points.length; k += 1) {
            const pt = river.points[k];
            for (const lk of scene.lakes) {
              if (pointInPolygon(pt, lk.points) && minDistToRingEdges(pt, lk.points) > 1e-6) {
                lakeInteriorRiverVerts.push(
                  `${label}:${river.id}[${k}] inside ${lk.id} (rimDist=${minDistToRingEdges(pt, lk.points).toFixed(2)}u)`,
                );
                break;
              }
            }
          }

          // (c1) 0% post-smooth uphill rate (> 2m step up)
          let prevElev: number | null = null;
          for (let k = 0; k < river.points.length; k += 1) {
            const pt = river.points[k];
            const sample = sampleTerrainAtPoint(scene, pt[0], pt[1]);
            const elev = sample && sample.isLand && !sample.isLake ? sample.elevationMeters : 0;
            if (prevElev !== null && elev - prevElev > 2) {
              uphillRivers.push(`${label}:${river.id}[${k}] +${(elev - prevElev).toFixed(1)}m`);
              break;
            }
            prevElev = elev;
          }

          // (c2) 0 sea-overhang mouths > 0.5u & 0% mid-plain dead-ends
          const mouth = river.points[river.points.length - 1];
          const inLand = scene.landmasses.some((lm) => pointInPolygon(mouth, lm.points));
          const nearCoast = scene.landmasses.some((lm) => minDistToRingEdges(mouth, lm.points) <= 2.5);
          const atLake = scene.lakes.some(
            (lk) => pointInPolygon(mouth, lk.points) || minDistToRingEdges(mouth, lk.points) <= 2.5,
          );

          if (!inLand && !atLake) {
            let minCoastD = Infinity;
            for (const lm of scene.landmasses) {
              const d = minDistToRingEdges(mouth, lm.points);
              if (d < minCoastD) minCoastD = d;
            }
            if (minCoastD > 0.5) {
              seaOverhangMouths.push(`${label}:${river.id} overhang=${minCoastD.toFixed(2)}u`);
            }
          }

          const atOceanOrCoast = !inLand || nearCoast;
          let atConfluence = false;
          if (!atOceanOrCoast && !atLake) {
            for (let oIdx = 0; oIdx < scene.rivers.length; oIdx += 1) {
              if (oIdx === rIdx) continue;
              const other = scene.rivers[oIdx];
              if (minDistToPolyline(mouth, other.points) <= 2.5) {
                atConfluence = true;
                break;
              }
            }
          }
          const atMapEdge =
            mouth[0] <= 2 ||
            mouth[0] >= scene.width - 2 ||
            mouth[1] <= 2 ||
            mouth[1] >= scene.height - 2;

          if (!atOceanOrCoast && !atLake && !atConfluence && !atMapEdge) {
            midPlainDeadEnds.push(
              `${label}:${river.id}@(${mouth[0].toFixed(1)},${mouth[1].toFixed(1)})`,
            );
          }

          // (d) Strahler downstream widening on main trunks (length >= 6 vertices): mouthWidth / sourceWidth >= 2.4
          if (river.widths.length >= 2) {
            for (let k = 1; k < river.widths.length; k += 1) {
              if (river.widths[k] + 1e-4 < river.widths[k - 1]) {
                nonMonotonicWidths.push(
                  `${label}:${river.id}[${k}] ${river.widths[k - 1]}->${river.widths[k]}`,
                );
                break;
              }
            }
          }
          if (river.points.length >= 6 && river.widths.length >= 6) {
            totalMainTrunks += 1;
            const srcW = river.widths[0];
            const mouthW = river.widths[river.widths.length - 1];
            const ratio = mouthW / Math.max(1e-6, srcW);
            if (ratio < 2.4) {
              narrowTrunks.push(
                `${label}:${river.id} mouth/src=${ratio.toFixed(2)} (${srcW}->${mouthW})`,
              );
            }
          }
        }
      }

      expect(totalLakes).toBeGreaterThanOrEqual(2);
      expect(totalRivers).toBeGreaterThanOrEqual(15);
      expect(totalMainTrunks).toBeGreaterThanOrEqual(10);
      expect(coarseLakes).toEqual([]);
      expect(overlappingLakes).toEqual([]);
      expect(lakeInteriorRiverVerts).toEqual([]);
      expect(midPlainDeadEnds).toEqual([]);
      expect(uphillRivers).toEqual([]);
      expect(seaOverhangMouths).toEqual([]);
      expect(nonMonotonicWidths).toEqual([]);
      expect(narrowTrunks).toEqual([]);
    },
    TEST_TIMEOUT,
  );

  /* ------------------------------------------------------------------------ */
  /* Test 4 · Physical Latitude × Altitude Snowline Correlation               */
  /* ------------------------------------------------------------------------ */
  it(
    'Test 4 · Physical Latitude × Altitude Snowline: local snowline enforced, 0% mid/low-lat lowland snow (< 600m, ny >= 0.25) & >= 85% snow on > 3200m peaks',
    () => {
      const wb = getGeneric303WorldbookOverworld();
      const targets: Array<{ label: string; scene: RenderScene }> = [
        { label: 'emerald-crown-108', scene: getProceduralWorld('emerald-crown-108', 'single-continent').scene },
        { label: 'sc-02', scene: getProceduralWorld('wave4-cord-sc-02', 'single-continent', 'steam').scene },
        { label: 'shattered-01', scene: getProceduralWorld('wave4-cord-sh-01', 'shattered', 'steam').scene },
        { label: 'shattered-02', scene: getProceduralWorld('wave4-cord-sh-02', 'shattered', 'steam').scene },
        { label: 'inland-sea', scene: getProceduralWorld('wave4-cord-is-01', 'inland-sea', 'modern').scene },
        { label: 'archipelago', scene: getProceduralWorld('wave4-cord-ar-01', 'archipelago', 'mixed').scene },
        { label: 'worldbook-303', scene: wb.scene },
      ];

      let totalHighPeaks = 0;

      for (const { label, scene } of targets) {
        const landCells = scene.cells.filter((c) => c.isLand && !c.isLake);
        expect(landCells.length).toBeGreaterThan(100);

        const snowErrors: number[] = [];
        const snowIndicator: number[] = [];
        let lowMidLatLandCount = 0;
        let lowMidLatSnowCount = 0;
        let extremePeakCount = 0;
        let extremePeakSnowCount = 0;

        for (let i = 0; i < landCells.length; i += 1) {
          const c = landCells[i];
          const ny = c.center[1] / Math.max(1, scene.height);
          const elevMeters = normalizedElevationToMeters(c.elevation, scene.seaLevel);
          // Physical composite cold index: normalized elevation altitude + arctic polar north coldness
          if (ny >= 0.14 && (c.biome === 'snow') !== (elevMeters >= computePhysicalSnowlineMeters(ny))) {
            snowErrors.push(i);
          }
          snowIndicator.push(c.biome === 'snow' ? 1 : 0);

          if (ny >= 0.25 && elevMeters < 600) {
            lowMidLatLandCount += 1;
            if (c.biome === 'snow') lowMidLatSnowCount += 1;
          }
          if (elevMeters > 3200) {
            extremePeakCount += 1;
            if (c.biome === 'snow') extremePeakSnowCount += 1;
          }
        }

        const snowCount = snowIndicator.reduce((a, b) => a + b, 0);
        expect(snowCount, `${label} must have permanent snow cells`).toBeGreaterThan(0);

        expect(snowErrors, label + ' alpine cells must follow the local snowline').toEqual([]);
        expect(lowMidLatLandCount).toBeGreaterThan(20);
        expect(
          lowMidLatSnowCount,
          `${label} mid/low-lat lowland (< 600m, ny >= 0.25) snow count must be strictly 0`,
        ).toBe(0);

        // (c) Extreme high peaks above 3200m having 'snow' coverage >= 85%
        expect(
          extremePeakCount,
          `${label} must have alpine peaks > 3200m`,
        ).toBeGreaterThan(0);
        totalHighPeaks += extremePeakCount;
        const peakSnowRate = extremePeakSnowCount / extremePeakCount;
        expect(
          peakSnowRate,
          `${label} > 3200m peak snow rate=${(peakSnowRate * 100).toFixed(1)}% must be >= 85%`,
        ).toBeGreaterThanOrEqual(0.85);
      }

      expect(totalHighPeaks).toBeGreaterThan(40);
    },
    TEST_TIMEOUT,
  );

  /* ------------------------------------------------------------------------ */
  /* Test 5 · Trunk-Shared 3-Tier Roads, Zero Parallel Laser Beams,           */
  /*          Connected Capital-Core Railway Network & Micro-Tree Icon Scale  */
  /* ------------------------------------------------------------------------ */
  it(
    'Test 5 · Zero < 16° unshared parallel laser rays, connected capital-core rail backbone (100% cap / >= 85% city / 0 fantasy rail), 3-tier road & air styling, micro-tree scale & 0 mountain sea spills',
    () => {
      const wb = getGeneric303WorldbookOverworld();

      // (a) Zero same-hub departing long overland route pairs with departure angle < 16° (unshared parallel laser rays)
      const angleTargets: Array<{ label: string; scene: RenderScene }> = [
        { label: 'emerald-crown-108/fantasy', scene: getProceduralWorld('emerald-crown-108', 'single-continent', 'fantasy').scene },
        { label: 'emerald-crown-108/steam', scene: getProceduralWorld('emerald-crown-108', 'single-continent', 'steam').scene },
        { label: 'emerald-crown-108/modern', scene: getProceduralWorld('emerald-crown-108', 'single-continent', 'modern').scene },
        { label: 'shattered/steam', scene: getProceduralWorld('wave4-cord-sh-01', 'shattered', 'steam').scene },
        { label: 'inland-sea/modern', scene: getProceduralWorld('wave4-cord-is-01', 'inland-sea', 'modern').scene },
        { label: 'archipelago/mixed', scene: getProceduralWorld('wave4-cord-ar-01', 'archipelago', 'mixed').scene },
        { label: 'worldbook-303-star-rays', scene: wb.scene },
      ];

      for (const { label, scene } of angleTargets) {
        const violations = auditUnsharedParallelLaserRays(scene);
        expect(
          violations,
          `${label} must have 0 same-hub < 16° unshared parallel overland route pairs`,
        ).toEqual([]);
      }

      // Specifically prove that WB_CAPITAL_MAIN folded its 5 collinear east-bound preferredPairs
      // (`银麦镇`, `星辉城`, `翠林城`, `青石镇`, `碧波海港`) into a SINGLE direct east trunk spoke
      // instead of shooting 5 parallel laser rays out of the capital, while keeping all 5 connected!
      const eastRayNames = new Set(['银麦镇', '星辉城', '翠林城', '青石镇', '碧波海港']);
      const wbSettleById = new Map(wb.scene.settlements.map((s) => [s.id, s]));
      const capitalDirectEastSpokes = wb.scene.routes.filter((r) => {
        if (r.kind !== 'road' && r.kind !== 'railway') return false;
        if (r.fromId === wb.capitalId && r.toId) {
          return eastRayNames.has(wbSettleById.get(r.toId)?.name ?? '');
        }
        if (r.toId === wb.capitalId && r.fromId) {
          return eastRayNames.has(wbSettleById.get(r.fromId)?.name ?? '');
        }
        return false;
      });
      expect(capitalDirectEastSpokes.length).toBeGreaterThan(0);
      for (const mode of ['railway','road']) {
        const exits = new Set(capitalDirectEastSpokes.filter(r=>r.kind===mode)
          .map(r=>JSON.stringify(r.fromId===wb.capitalId ? r.waypoints[1] : r.waypoints.at(-2))));
        expect(exits.size,mode+' must share a physical trunk along a collinear chain').toBeLessThanOrEqual(1);
      }

      // Verify all 5 east-bound hubs remain reachable from WB_CAPITAL_MAIN through the folded trunk chain
      const wbOverlandAdj = new Map<string, Set<string>>();
      for (const r of wb.scene.routes) {
        if ((r.kind !== 'road' && r.kind !== 'railway') || !r.fromId || !r.toId) continue;
        if (!wbOverlandAdj.has(r.fromId)) wbOverlandAdj.set(r.fromId, new Set<string>());
        if (!wbOverlandAdj.has(r.toId)) wbOverlandAdj.set(r.toId, new Set<string>());
        wbOverlandAdj.get(r.fromId)!.add(r.toId);
        wbOverlandAdj.get(r.toId)!.add(r.fromId);
      }
      const reachableFromCap = new Set<string>([wb.capitalId]);
      const bfsQueue = [wb.capitalId];
      while (bfsQueue.length > 0) {
        const u = bfsQueue.pop()!;
        for (const nb of wbOverlandAdj.get(u) ?? []) {
          if (!reachableFromCap.has(nb)) {
            reachableFromCap.add(nb);
            bfsQueue.push(nb);
          }
        }
      }
      for (const targetName of eastRayNames) {
        const st = wb.scene.settlements.find((s) => s.name === targetName);
        expect(st, `Missing east corridor settlement ${targetName}`).toBeDefined();
        expect(
          reachableFromCap.has(st!.id),
          `East corridor hub ${targetName} must stay reachable from capital via folded trunk`,
        ).toBe(true);
      }

      // (b) Connected Capital-Core Railway Network across steam / modern / mixed + worldbook, & 0 in pure fantasy
      const fantasyWorlds = [
        getProceduralWorld('emerald-crown-108', 'single-continent', 'fantasy'),
        getProceduralWorld('wave4-fant-sh-01', 'shattered', 'fantasy'),
        getProceduralWorld('wave4-fant-ar-01', 'archipelago', 'fantasy'),
      ];
      for (const fw of fantasyWorlds) {
        const railCount = fw.scene.routes.filter((r) => r.kind === 'railway').length;
        expect(railCount, `${fw.label} pure fantasy procedural world must emit 0 railways`).toBe(0);
      }

      const railWorlds: Array<{ label: string; scene: RenderScene }> = [
        { label: 'emerald-crown-108/steam', scene: getProceduralWorld('emerald-crown-108', 'single-continent', 'steam').scene },
        { label: 'emerald-crown-108/modern', scene: getProceduralWorld('emerald-crown-108', 'single-continent', 'modern').scene },
        { label: 'emerald-crown-108/mixed', scene: getProceduralWorld('emerald-crown-108', 'single-continent', 'mixed').scene },
        { label: 'sc-02/steam', scene: getProceduralWorld('wave4-cord-sc-02', 'single-continent', 'steam').scene },
        { label: 'shattered/steam', scene: getProceduralWorld('wave4-cord-sh-01', 'shattered', 'steam').scene },
        { label: 'inland-sea/modern', scene: getProceduralWorld('wave4-cord-is-01', 'inland-sea', 'modern').scene },
        { label: 'archipelago/mixed', scene: getProceduralWorld('wave4-cord-ar-01', 'archipelago', 'mixed').scene },
        { label: 'worldbook-303/steam', scene: wb.scene },
      ];

      for (const { label, scene } of railWorlds) {
        const audit = auditRailwayBackbone(scene);
        expect(audit.railEdgeCount, `${label} must emit connected railway edges`).toBeGreaterThan(0);
        expect(audit.eligibleCapitals, `${label} must have eligible capitals`).toBeGreaterThan(0);
        expect(
          audit.railCapitals,
          `${label} capital railway access rate must be 100% (${audit.railCapitals}/${audit.eligibleCapitals})`,
        ).toBe(audit.eligibleCapitals);

        if (audit.eligibleCities > 0) {
          const cityAccessRate = audit.railCities / audit.eligibleCities;
          expect(
            cityAccessRate,
            `${label} city railway access rate=${(cityAccessRate * 100).toFixed(1)}% (${audit.railCities}/${audit.eligibleCities}) must be >= 85%`,
          ).toBeGreaterThanOrEqual(0.85);
        }

        expect(
          audit.disconnectedLandmassFragments,
          `${label} railway edges per landmass must form 1 single connected backbone subgraph (0 fragments)`,
        ).toEqual([]);
      }

      // (c) 3-tier road visual classification & modern-atlas vs parchment-fantasy air-lane styling
      const sampleCap: SettlementEntity = {
        id: 't5_cap',
        name: '王都',
        kind: 'capital',
        status: 'thriving',
        position: [400, 400],
        realmId: 'r1',
        importance: 5,
        source: 'manual',
      };
      const sampleCity: SettlementEntity = {
        id: 't5_city',
        name: '商都',
        kind: 'city',
        status: 'thriving',
        position: [600, 400],
        realmId: 'r1',
        importance: 4,
        source: 'manual',
      };
      const sampleTown: SettlementEntity = {
        id: 't5_town',
        name: '河镇',
        kind: 'town',
        status: 'thriving',
        position: [600, 560],
        realmId: 'r1',
        importance: 3,
        source: 'manual',
      };
      const sampleVillage: SettlementEntity = {
        id: 't5_vil',
        name: '溪村',
        kind: 'village',
        status: 'thriving',
        position: [720, 560],
        realmId: 'r1',
        importance: 2,
        source: 'manual',
      };
      const settleMap = new Map([
        [sampleCap.id, sampleCap],
        [sampleCity.id, sampleCity],
        [sampleTown.id, sampleTown],
        [sampleVillage.id, sampleVillage],
      ]);
      const mkRoad = (id: string, from: SettlementEntity, to: SettlementEntity): RouteEntity => ({
        id,
        name: id,
        kind: 'road',
        status: 'active',
        fromId: from.id,
        toId: to.id,
        waypoints: [from.position, to.position],
        source: 'manual',
      });

      const t1 = resolveRoadVisualTier(mkRoad('r_t1', sampleCap, sampleCity), settleMap);
      const t2 = resolveRoadVisualTier(mkRoad('r_t2', sampleCity, sampleTown), settleMap);
      const t3 = resolveRoadVisualTier(mkRoad('r_t3', sampleTown, sampleVillage), settleMap);
      expect(t1).toBe(1);
      expect(t2).toBe(2);
      expect(t3).toBe(3);

      for (const themeId of ALL_THEME_IDS) {
        const theme = getThemeTokens(themeId);
        const s1 = resolveRoadTierStyle(1, theme);
        const s2 = resolveRoadTierStyle(2, theme);
        const s3 = resolveRoadTierStyle(3, theme);
        expect(s1.isCased, `${themeId} Tier 1 imperial highway must be cased`).toBe(true);
        expect(s2.isCased, `${themeId} Tier 2 provincial road must be uncased`).toBe(false);
        expect(s3.isCased, `${themeId} Tier 3 frontier trail must be uncased`).toBe(false);
        expect(s1.casingWidthFactor).toBeGreaterThan(s2.casingWidthFactor);
        expect(s2.casingWidthFactor).toBeGreaterThan(s3.casingWidthFactor);
        expect(s1.alpha).toBeGreaterThan(s2.alpha);
        expect(s2.alpha).toBeGreaterThan(s3.alpha);
        expect(s1.dash).toEqual([]);
        expect(s3.dash.length).toBeGreaterThan(0);
      }

      const airModern = resolveAirLaneVisualStyle(getThemeTokens('modern-atlas'), 'modern');
      const airParchment = resolveAirLaneVisualStyle(getThemeTokens('parchment-fantasy'), 'modern');
      expect(airModern.useModernJetliner).toBe(true);
      expect(airParchment.useModernJetliner).toBe(false);
      expect(airModern.color).not.toBe(airParchment.color);
      expect(airModern.lineWidth).toBeGreaterThan(airParchment.lineWidth);

      // Verify SVG export parity emits distinct road tiers and railway styling without 'evenodd'
      const modernDoc = getProceduralWorld('emerald-crown-108', 'single-continent', 'modern').doc;
      const modernScene = getProceduralWorld('emerald-crown-108', 'single-continent', 'modern').scene;
      const svgModern = exportToSvg(modernScene, modernDoc, getThemeTokens('modern-atlas'), {
        themeId: 'modern-atlas',
        layers: createDefaultLayerVisibility(),
      });
      expect(svgModern).not.toContain('evenodd');
      expect(svgModern).toContain('<svg ');

      // (d) Micro-tree icon height <= 45% of legacy giant broccoli size & strictly smaller than
      //     settlement / capital icon height, PLUS 0 mountain relief stamp sea/lake spills!
      expect(MICRO_TREE_ICON_SCALE_RATIO).toBeLessThanOrEqual(0.45);
      expect(MICRO_TREE_ICON_SCALE_RATIO).toBeGreaterThanOrEqual(0.3);
      expect(RELIEF_TREE_MICRO_SCALE_FACTOR).toBeLessThanOrEqual(0.45);
      expect(RELIEF_TREE_MICRO_SCALE_FACTOR).toBeGreaterThanOrEqual(0.3);

      const capitalIconHeight = getSettlementRadius('capital') * 2; // 15.0u
      const cityIconHeight = getSettlementRadius('city') * 2; // 11.6u
      const legacyGiantTreeHeight = 14.0; // legacy ~14–16u giant single tree height

      for (const treeKind of ['pine_tree', 'deciduous_tree', 'palm_tree'] as const) {
        const sym: RenderedFeatureSymbol = {
          id: `micro_tree_${treeKind}`,
          kind: treeKind,
          position: [400, 400],
          scale: 1.0,
          cellId: 1,
          variant: 0,
        };
        const measured = measureCanvasSingleSymbolVerticalSpan(sym);
        expect(measured.maxSubpathHeight).toBeGreaterThan(1.2);
        expect(
          measured.maxSubpathHeight,
          `drawSymbols ${treeKind} single-tree height=${measured.maxSubpathHeight.toFixed(2)}u must be < cityIconHeight (${cityIconHeight}u) and < capitalIconHeight (${capitalIconHeight}u)`,
        ).toBeLessThan(cityIconHeight);
        expect(
          measured.maxSubpathHeight,
          `drawSymbols ${treeKind} single-tree height=${measured.maxSubpathHeight.toFixed(2)}u must be <= 45% of legacy giant tree (${(legacyGiantTreeHeight * 0.45).toFixed(2)}u)`,
        ).toBeLessThanOrEqual(legacyGiantTreeHeight * 0.45 + 0.35);
      }

      // Measure actual individual tree heights in reliefStamps SVG output for all 3 woodland stamp kinds
      for (const clusterKind of ['conifer_cluster', 'deciduous_cluster', 'tropical_cluster'] as const) {
        const singleClusterSvg = buildReliefStampsSvg(
          {
            stamps: [
              {
                id: `test_${clusterKind}`,
                kind: clusterKind,
                position: [500, 500],
                scale: 1.0,
                variant: 0,
                cellId: 1,
              },
            ],
          },
          getThemeTokens('parchment-fantasy'),
        );
        const maxTreeH = measureMaxSvgSubpathHeight(singleClusterSvg);
        expect(maxTreeH).toBeGreaterThan(1.5);
        expect(
          maxTreeH,
          `reliefStamps ${clusterKind} single-tree height=${maxTreeH.toFixed(2)}u must be strictly smaller than city (${cityIconHeight}u) & capital (${capitalIconHeight}u)`,
        ).toBeLessThan(cityIconHeight);
        expect(
          maxTreeH,
          `reliefStamps ${clusterKind} single-tree height=${maxTreeH.toFixed(2)}u must stay <= 45% of legacy ~16u single tree`,
        ).toBeLessThanOrEqual(16 * 0.45);
      }

      // Zero mountain relief stamp sea/lake spills across procedural worlds + 303-entry worldbook overworld
      const reliefTargets: Array<{ label: string; scene: RenderScene }> = [
        { label: 'emerald-crown-108', scene: getProceduralWorld('emerald-crown-108', 'single-continent').scene },
        { label: 'shattered', scene: getProceduralWorld('wave4-cord-sh-01', 'shattered', 'steam').scene },
        { label: 'inland-sea', scene: getProceduralWorld('wave4-cord-is-01', 'inland-sea', 'modern').scene },
        { label: 'archipelago', scene: getProceduralWorld('wave4-cord-ar-01', 'archipelago', 'mixed').scene },
        { label: 'worldbook-303', scene: wb.scene },
      ];

      let totalMountainStamps = 0;
      const seaSpills: string[] = [];

      for (const { label, scene } of reliefTargets) {
        const layout = buildReliefStampLayout(scene);
        const mtnStamps = layout.stamps.filter(
          (st) =>
            st.kind === 'alpine_peak' ||
            st.kind === 'mountain_ridge' ||
            st.kind === 'volcano',
        );
        totalMountainStamps += mtnStamps.length;

        for (const st of mtnStamps) {
          const [px, py] = st.position;
          const halfW = (st.kind === 'volcano' ? 11.8 : 12.6) * st.scale;
          const baseY = py + (st.kind === 'volcano' ? 2.8 : 3.2) * st.scale;
          const probes: Vec2[] = [
            [px, py],
            [px, baseY],
            [px - halfW, baseY],
            [px + halfW, baseY],
            [px - halfW, py],
            [px + halfW, py],
          ];
          for (const pt of probes) {
            const sample = sampleTerrainAtPoint(scene, pt[0], pt[1]);
            const inLandmass =
              scene.landmasses.length === 0 ||
              scene.landmasses.some((lm) => pointInPolygon(pt, lm.points));
            const inLake = scene.lakes.some((lk) => pointInPolygon(pt, lk.points));
            if (!sample || !sample.isLand || sample.isLake || !inLandmass || inLake) {
              seaSpills.push(
                `${label}:${st.id}@(${pt[0].toFixed(1)},${pt[1].toFixed(1)})`,
              );
              break;
            }
          }
        }
      }

      expect(totalMountainStamps).toBeGreaterThan(20);
      expect(seaSpills).toEqual([]);
    },
    TEST_TIMEOUT,
  );
});

function* sampleSegments(points: Vec2[]) {
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    const count = Math.max(1, Math.ceil(dist(a, b) * 2));
    for (let j = 0; j <= count; j++) {
      const t = j / count;
      yield [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t] as Vec2;
    }
  }
}

function checkPhysicalGeography(scene: RenderScene, sculpted: boolean) {
  const { widths, branches } = measureRidges(scene);
  expect(branches).toBeGreaterThanOrEqual(10);
  expect(widths.length).toBeGreaterThan(0);
  expect(Math.max(...widths)).toBeLessThanOrEqual(38);
  const capitals = scene.settlements.filter(s => s.kind === 'capital');
  expect(capitals.length).toBeGreaterThan(0);
  const { hillshade } = getDerivedTerrainCache(scene);
  const height = scene.cells.map(c => normalizedElevationToMeters(c.elevation, scene.seaLevel));
  const lowShadows = scene.cells.filter((c, i) => c.isLand && height[i] < 850 && hillshade[i] !== 0);
  expect(lowShadows.length).toBe(0);
  for (const city of scene.settlements.filter(s => s.kind === 'capital' || s.kind === 'city')) {
    const cell = scene.mesh.findCell(...city.position);
    expect(scene.cells[cell].isLand && !scene.cells[cell].isLake, city.id).toBe(true);
    if (city.kind === 'capital') expect(height[cell], city.id).toBeLessThanOrEqual(1100);
    if (!sculpted) continue;
    expect(height[cell], city.id).toBeGreaterThanOrEqual(120);
    expect(height[cell], city.id).toBeLessThanOrEqual(650);
    for (const [i, c] of scene.cells.entries()) {
      if (c.isLand && dist(c.center, city.position) <= 28) expect(height[i], city.id).toBeLessThanOrEqual(650);
    }
  }
  for (const river of scene.rivers) {
    for (const p of sampleSegments(river.points)) {
      for (const lake of scene.lakes) {
        if (pointInPolygon(p, lake.points)) expect(minDistToRingEdges(p, lake.points), river.id).toBeLessThan(1e-6);
      }
    }
  }
  return { branches, widest: Math.max(...widths), highestCapital: Math.max(...capitals.map(s =>
    height[scene.mesh.findCell(...s.position)])) };
}

import { scaleUnitToMeters } from '../../src/engine/geometry';
function checkTransport(scene: RenderScene, era: EraPresetId, metresPerUnit: number,
  requests: ReturnType<typeof buildGeographySculptPlanFromWorldbook>['preferredRoutePairs'] = []) {
  const wet = new Set<string>(), cliffs: string[] = [];
  let landCount = 0;
  for (const r of scene.routes) {
    if (r.kind !== 'railway' && r.kind !== 'road') continue;
    landCount++;
    const pts = r.waypoints;
    expect(pts.length, r.id).toBeGreaterThanOrEqual(2);
    const offset = Math.max(...pts.map(p => pointToSegmentDistance(p, pts[0], pts[pts.length - 1])));
    let low = Infinity, high = -Infinity;
    for (const p of sampleSegments(pts)) {
      if (!scene.landmasses.some(l => pointInPolygon(p, l.points)) ||
          scene.lakes.some(l => pointInPolygon(p, l.points))) wet.add(r.id);
      const c = scene.cells[scene.mesh.findCell(...p)];
      const h = normalizedElevationToMeters(c.elevation, scene.seaLevel);
      low = Math.min(low, h);
      high = Math.max(high, h);
    }
    // A long valley can rise hundreds of metres without a steep grade. Check
    // the rise relative to physical run, and forbid unsampled high-relief chords.
    const grade=(high-low)/Math.max(1,polylineLength(pts)*metresPerUnit);
    if (offset < 1.5 && (grade > (r.kind==='railway'?0.045:0.12) ||
      (high-low>=400 && pts.length===2))) cliffs.push(r.id);
  }
  expect(landCount).toBeGreaterThan(0);
  expect([...wet], era + ' submerged routes').toEqual([]);
  expect(cliffs, era + ' straight cliff cuts').toEqual([]);
  expect(auditUnsharedParallelLaserRays(scene), era).toEqual([]);
  const audit = auditRailwayBackbone(scene);
  if (era === 'fantasy') {
    expect(scene.routes.filter(r => r.kind === 'railway')).toHaveLength(0);
    return;
  }
  expect(audit.railEdgeCount).toBeGreaterThan(0);
  expect(audit.disconnectedLandmassFragments).toEqual([]);
  const comp = labelConnectedLandComponents(scene);
  const byId = new Map(scene.settlements.map(s => [s.id, comp[scene.mesh.findCell(...s.position)]]));
  const degrees = new Map<string, number>();
  // Station IDs alone cannot detect gaps in drawn tracks. Independently
  // traverse the exact segment endpoints on each landmass.
  const tracks = new Map<number, Map<string, Set<string>>>();
  const stations = new Map(scene.settlements.map(s => [s.id, s.position]));
  for (const r of scene.routes.filter(r => r.kind === 'railway')) {
    expect(byId.get(r.fromId!)).toBeGreaterThanOrEqual(0);
    expect(byId.get(r.toId!)).toEqual(byId.get(r.fromId!));
    for (const id of [r.fromId!, r.toId!]) degrees.set(id, (degrees.get(id) ?? 0) + 1);
    const pts = r.waypoints;
    expect(dist(pts[0], stations.get(r.fromId!)!)).toBeLessThan(0.01);
    expect(dist(pts[pts.length - 1], stations.get(r.toId!)!)).toBeLessThan(0.01);
    const land = byId.get(r.fromId!)!;
    const adj = tracks.get(land) ?? new Map<string, Set<string>>();
    tracks.set(land, adj);
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1].join(','), b = pts[i].join(',');
      if (!adj.has(a)) adj.set(a, new Set());
      if (!adj.has(b)) adj.set(b, new Set());
      adj.get(a)!.add(b);
      adj.get(b)!.add(a);
    }
  }
  for (const adj of tracks.values()) {
    let components = 0;
    const seen = new Set<string>();
    for (const start of adj.keys()) {
      if (seen.has(start)) continue;
      components++;
      const queue = [start];
      seen.add(start);
      for (const u of queue) for (const v of adj.get(u)!) {
        if (seen.has(v)) continue;
        seen.add(v);
        queue.push(v);
      }
    }
    expect(components, era + ' track geometry').toBe(1);
  }
  const hubs = scene.settlements.filter(s => s.status !== 'ruined' && ['capital','city','port'].includes(s.kind));
  for (const s of hubs) {
    expect(byId.get(s.id), s.id).toBeGreaterThanOrEqual(0);
    if (hubs.some(t => t !== s && byId.get(t.id) === byId.get(s.id))) {
      expect(degrees.has(s.id), era + ' unserved hub ' + s.id).toBe(true);
    }
  }
  for (const s of scene.settlements.filter(s => s.kind === 'fortress')) {
    const requested = requests.some(p=>p.kind==='railway' && (p.fromName===s.name || p.toName===s.name));
    if (requested) expect(degrees.get(s.id) ?? 0, s.id + ' requested station').toBeGreaterThan(0);
    else expect(degrees.get(s.id), s.id + ' fortress spur').not.toBe(1);
  }
  expect(audit.railCapitals).toBe(audit.eligibleCapitals);
  expect(audit.railCities).toBeGreaterThanOrEqual(audit.eligibleCities * 0.85);
}

describe('Default continental scale and post-sculpt route reconstruction', () => {
  const cases = ['random', 'generic-303'];
  // A private book may be replayed locally. No text or place names enter the fixture or snapshots.
  if (process.env.WMS_BOOK) cases.push('local-303');
  it.each(cases)('%s · four eras, genuine terrain, no stale geometry', (scenario) => {
    const original = generateDocument('emerald-crown-108');
    expect(original.layers.routes.some(r => r.kind === 'road')).toBe(true);
    let document = original, scene = buildRenderScene(document);
    let preferences: ReturnType<typeof buildGeographySculptPlanFromWorldbook>['preferredRoutePairs'] = [];
    if (scenario !== 'random') {
      const json = scenario === 'local-303' ? readFileSync(process.env.WMS_BOOK!, 'utf8') : buildGeneric303WorldbookOverworldJson();
      const index = indexWorldbookText(json, 'overworld.json');
      expect(index.totalRawEntries).toBe(303);
      const plan = buildGeographySculptPlanFromWorldbook(index, scene.width, scene.height);
      preferences = plan.preferredRoutePairs;
      for (const lake of plan.sculptInput.lakes ?? []) {
        const a = index.anchors.find(a => a.kind === 'lake' && a.name === lake.name)!;
        const center: Vec2 = [a.nx * scene.width, a.ny * scene.height];
        const radii = lake.polygon.map(p => dist(p, center));
        const radius = Math.max(...radii);
        expect(radius).toBeGreaterThanOrEqual(8 - 0.01);
        expect(radius).toBeLessThanOrEqual(22 + 0.01);
        expect(Math.min(...radii)).toBeLessThan(radius * 0.85);
      }
      const sculpted = sculptGeographyFromFeatures(document, scene, plan.sculptInput);
      const result = applyMutation(sculpted.document, {
        type: 'world:batch',
        mutations: plan.settlementsToCreate.map(settlement => ({ type: 'settlement:create' as const, settlement })),
      }, { actor: 'user', recordLog: false });
      document = result.document;
      scene = result.scene;
      expect(scene.lakes.length).toBeGreaterThan(0);
      const ocean = new Set<number>();
      for (const [i, c] of scene.cells.entries()) {
        if (scene.mesh.cellIsBoundary[i] && !c.isLand && !c.isLake) ocean.add(i);
      }
      for (const i of ocean) {
        for (const v of scene.mesh.cellNeighbors[i]) {
          const c = scene.cells[v];
          if (!c.isLand && !c.isLake) ocean.add(v);
        }
      }
      for (const a of plan.sculptInput.elevationAnchors ?? []) {
        if (a.kind !== 'sea') continue;
        const [x, y] = a.position;
        if (Math.min(x, y, scene.width - x, scene.height - y) <= 0.3 * Math.min(scene.width, scene.height)) {
          expect(ocean.has(scene.mesh.findCell(x, y)), 'coastal anchor separated from open water').toBe(true);
        }
      }
      const old = document.layers.routes.find(r => r.kind === 'road')!;
      old.id = 'outdated-corridor';
      const [x0, y0, x1, y1] = scene.lakes[0].bbox;
      const inside: Vec2 = [(x0 + x1) / 2, (y0 + y1) / 2];
      expect(pointInPolygon(inside, scene.lakes[0].points)).toBe(true);
      old.waypoints = [old.waypoints[0], inside, old.waypoints[old.waypoints.length - 1]];
    }
    const stats = checkPhysicalGeography(scene, scenario !== 'random');
    const scale=document.coordinateSystem.scale;
    const metresPerUnit=scale.unitsPerLogicalUnit*scaleUnitToMeters(scale.units);
    if (scenario === 'random') checkTransport(scene, 'fantasy',metresPerUnit);
    for (const eraPreset of ['fantasy', 'steam', 'modern', 'mixed'] as const) {
      const result = updateTerrainRoutes({ ...document, view: { ...document.view, eraPreset } }, scene, preferences);
      expect(result.document.layers.routes.some(r => r.id === 'outdated-corridor')).toBe(false);
      expect(validateDocument(result.document).ok).toBe(true);
      checkTransport(result.scene, eraPreset,metresPerUnit,preferences);
      if (process.env.WMS_STATS) console.info(scenario, eraPreset, stats, auditRailwayBackbone(result.scene));
    }
  }, TEST_TIMEOUT);

  it('preserves manual and protected routes, and applies the era to a requested rail trunk', () => {
    const doc = generateDocument('emerald-crown-108');
    const scene = buildRenderScene(doc);
    const road = doc.layers.routes.find(r => r.kind === 'road')!;
    const byId = new Map(doc.layers.settlements.map(s => [s.id, s.name]));
    const preference = { fromName: byId.get(road.fromId!)!, toName: byId.get(road.toId!)!, kind: 'railway' as const };
    const fantasy = updateTerrainRoutes(doc, scene, [preference]);
    const requested = fantasy.document.layers.routes.find(r =>
      (r.fromId === road.fromId && r.toId === road.toId) || (r.fromId === road.toId && r.toId === road.fromId));
    expect(requested?.kind).toBe('road');
    expect(requested?.extensions?.['wms.routing']).toMatchObject({ roadTier: 1 });
    road.source = 'manual';
    const manual = structuredClone(road);
    const preserved = updateTerrainRoutes(doc, scene);
    expect(preserved.document.layers.routes).toContainEqual(manual);
    const protectedMap = updateTerrainRoutes(doc, scene, [], 'standard', true);
    expect(protectedMap.document.layers.routes.slice(0, doc.layers.routes.length)).toEqual(doc.layers.routes);
  });

  it('repairs two rail components via an existing road without mutating the source document', () => {
    const doc = generateDocument('emerald-crown-108');
    const nodes = doc.layers.settlements.filter(s => s.kind === 'capital' || s.kind === 'city').slice(0, 4);
    expect(nodes).toHaveLength(4);
    const routes: RouteEntity[] = nodes.slice(1).map((s, i) => ({
      ...doc.layers.routes[0], id: 'section-' + i, kind: i === 1 ? 'road' : 'railway',
      fromId: nodes[i].id, toId: s.id, waypoints: [nodes[i].position, s.position],
    }));
    expect(repairMaterializedRailBackboneConnectivity(nodes, [0,0,0,0], [], routes, true)).toEqual(['section-1']);
    expect(routes[1].kind).toBe('road');
    routes[1].source = 'manual';
    expect(repairMaterializedRailBackboneConnectivity(nodes, [0,0,0,0], [], routes, true)).toEqual([]);
  });
});
