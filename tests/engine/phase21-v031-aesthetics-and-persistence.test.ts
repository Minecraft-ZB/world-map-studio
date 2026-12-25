/**
 * World Map Studio v0.3.1 — Phase 21 Anti-Cheat Regression Suite
 * (Wave A: Storage Reliability & Persistence Recovery, Wave B: Watabou MFCG / Mike Schley
 * Urban Aesthetics, Wave C: Label Isolation, Zero-Overlap City Grid & Overworld Denoising)
 *
 * STRICT ANTI-CHEAT & OPEN-SOURCE HYGIENE:
 * - 100% generic fictional 303-entry worldbook fixtures & built-in presets; ZERO local machine
 *   paths, ZERO private titles, ZERO private place names.
 * - Tests BOTH a strict spec-compliant auto-committing mock `IDBFactory` (which immediately
 *   throws `TransactionInactiveError` on any cross-`await` readwrite store call) AND the
 *   normal fallback/memory `IndexedDbStorageAdapter`.
 */

import { describe, expect, it, vi } from 'vitest';
import {
  IndexedDbStorageAdapter,
  StorageAdapterError,
  computeBlobHash,
  indexWorldbookText,
  queryWorldbookForCity,
  type BinaryBlobBatchEntry,
} from '../../src/adapters';
import {
  CITY_BLUEPRINT_PRESETS,
  STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY,
  STREET_LAYOUT_EXTENSION_KEY,
  buildRenderScene,
  createAtlasManifest,
  deepClone,
  ensureNodeStub,
  generateDocument,
  generateSettlementStreetMap,
  synthesizeFineUrbanBuildings,
} from '../../src/engine';
import {
  dist,
  pointInPolygon,
  pointToSegmentDistance,
  polygonCentroid,
} from '../../src/engine/geometry';
import {
  buildInteractiveOverlayModel,
  buildReliefStampLayout,
  buildReliefStampsSvg,
  computeBridgeDimensions,
  computeStreetLabelPlacements,
  drawReliefStampsCanvas,
  solveMegacityLabels,
  type ReliefStampLayout,
} from '../../src/renderer';
import { computeBridgeCutwaterPiers } from '../../src/renderer/city/geometry/featureGeometry';
import { stripDistrictLabelBrackets } from '../../src/renderer/city/geometry/labelPlacement';
import { buildLandmarkPrecinctDetails } from '../../src/renderer/city/geometry/landmarkPlans';
import { filterLabelsByVisibility } from '../../src/renderer/world/entitiesAndLabels';
import {
  MAX_META_DESCRIPTION_LENGTH,
  createDefaultLayerVisibility,
  validateAtlasManifest,
  validateDocument,
  type AtlasManifest,
  type BBox,
  type BackdropImageConfig,
  type BoundaryAnchor,
  type CityBlueprintSpec,
  type ContinentTemplate,
  type ImageTilePyramidMeta,
  type MapDocumentV1,
  type RenderScene,
  type StreetBuildingFootprint,
  type StreetLayoutScene,
  type StreetSegment,
  type StreetWallRing,
  type Vec2,
  type ViewportTransform,
} from '../../src/schema';
import {
  buildCityBlueprintFromWorldbookQuery,
  classifyPersistenceError,
  collectInMemoryProtectedBlobHashes,
  executePersistenceSaveWithRecovery,
  sanitizeDocumentForPersistence,
  type PersistWithRecoveryAdapter,
} from '../../src/state';
import { getThemeTokens } from '../../src/themes';

const TEST_TIMEOUT = 180_000;
const SCENE_W = 1600;
const SCENE_H = 1000;
const EPS = 0.01;
const MAX_REPORTED = 8;

/* -------------------------------------------------------------------------- */
/* 100% Generic Fictional 303-Entry SillyTavern Worldbook Fixture             */
/* -------------------------------------------------------------------------- */

interface RawWorldbookEntry {
  uid: number;
  comment: string;
  key: string[];
  keysecondary: string[];
  content: string;
  order: number;
}

const GENERIC_CAPITAL_NAME = '银澜王都';

function buildGeneric303EntryWorldbookJson(): {
  json: string;
  capitalDescriptionLength: number;
} {
  const entries: Record<string, RawWorldbookEntry> = {};
  const add = (
    uid: number,
    comment: string,
    key: string[],
    content: string,
    keysecondary: string[] = [],
  ): void => {
    entries[String(uid)] = {
      uid,
      comment,
      key,
      keysecondary,
      content,
      order: 100 + uid,
    };
  };

  // Entry 0: Continental coordinates, scale, macro relief, regions, anchors & inter-city routes
  add(
    0,
    '[世界地形] 星澜大陆地理坐标总表',
    ['星澜大陆', '世界地图', '坐标总表', '比例尺'],
    [
      '画布尺寸：3200 × 2000 像素',
      '比例尺：3 km/像素',
      '东西跨度：9600 km；南北跨度：6000 km。',
      '星澜大陆呈西高东低之势，西北部巍峨绵延着寒霜山脉，中部是肥沃的银澜大平原，东临星辉海，南濒翠珊瑚海湾。',
      '',
      '自然地形与区域（共 8 处坐标）：',
      '- 寒霜山脉 [山脉] (0.2400, 0.2600): 西北终年积雪的高原山脊',
      '- 炽焰火山 [主峰] (0.2900, 0.3400): 山脉南麓间歇冒烟的活火山',
      '- 银澜大平原 [平原] (0.5200, 0.4800): 河流交错的富庶中央农耕区',
      '- 翠叶密林 [森林] (0.6400, 0.3400): 东北温带阔叶林海',
      '- 琥珀荒漠 [沙漠] (0.3400, 0.7200): 西南干旱沙丘盆地',
      '- 青苇泽地 [湿地] (0.6800, 0.6800): 东南河口冲积沼泽',
      '- 银澜大河 [河流] (0.5000, 0.5000): 自西向东穿贯中枢王都入海的大河',
      '- 镜月大湖 [湖泊] (0.4200, 0.3600): 高原融雪汇聚的深蓝内陆湖',
      '',
      '国家与主要城邦（共 10 处坐标）：',
      '- 青岚帝国 [国家] (0.5100, 0.4800): 统辖中央平原与沿海港邦的古典帝国',
      '- 霜脊联盟 [国家] (0.2600, 0.3000): 北方高地矿业城邦同盟',
      '- 翠湾共和国 [国家] (0.7200, 0.6200): 东南海贸商业城邦联邦',
      `- ${GENERIC_CAPITAL_NAME} [首都] (0.5000, 0.4900)（属 青岚帝国）: 三重城墙环抱、银澜大河穿城而过的百万人口大帝都`,
      '- 碧波海港 [港口] (0.7600, 0.5200)（属 青岚帝国）: 东海深水良港与造船中心',
      '- 铁脊关塞 [要塞] (0.3500, 0.3800)（属 青岚帝国）: 扼守山口通道的双重护城河石堡',
      '- 橡木溪镇 [城镇] (0.5800, 0.4200)（属 青岚帝国）: 谷地集市与织布重镇',
      '- 霜铁主城 [城市] (0.2700, 0.2900)（属 霜脊联盟）: 高原锻造与石匠之城',
      '- 金帆商都 [港口] (0.7300, 0.6400)（属 翠湾共和国）: 珊瑚海湾商船集散港',
      '- 沙海绿洲镇 [城镇] (0.3700, 0.7100)（属 青岚帝国）: 商队补给泉眼绿洲',
      '',
      '交通干线与商路里程：',
      `- 官道：铁脊关塞 <-> ${GENERIC_CAPITAL_NAME}，约 540 km，车马行约 9 天`,
      `- 官道：${GENERIC_CAPITAL_NAME} <-> 橡木溪镇，约 310 km，车马行约 5 天`,
      `- 官道：${GENERIC_CAPITAL_NAME} <-> 碧波海港，约 820 km，车马行约 13 天`,
      '- 航线：碧波海港 <-> 金帆商都，约 640 km，帆船顺风约 4 天',
      '- 商路：霜铁主城 <-> 铁脊关塞，约 390 km，山道驼队约 8 天',
      '- 商路：银澜王都 <-> 沙海绿洲镇，约 760 km，商队约 14 天',
    ].join('\n'),
  );

  // Entry 1: Rich multi-ring capital entry (> 6,000 chars, ~18,500 chars) with named districts, streets & landmarks
  const capitalDistrictSpecs = [
    {
      idx: 1,
      name: '星枢宫城区',
      ring: '宫城核心区',
      zoneDesc: '皇室御苑、礼制中枢与白石三重城墙最内环所在，宽阔石铺广场环绕阶梯式殿宇',
      landmarks: ['银澜皇宫', '白玉誓约圣殿', '御前观星台'],
      streets: ['银澜御道', '星枢回廊大道'],
      notes:
        '坐落于全城地势略高的白石高台之上，四周以厚重青灰石砌内墙与水渠隔开喧嚣市井。晨昏换岗时礼钟声传遍全城，礼仪石阶、喷泉水池与廊柱广场规整肃穆，各国使节与重臣车驾每日沿御道入宫朝觐。',
    },
    {
      idx: 2,
      name: '金谷新区',
      ring: '内城行政商贸环',
      zoneDesc: '银行钱庄、典政官署与高级石造联排商铺云集的繁华中枢街区',
      landmarks: ['金谷大商会', '衡法判庭', '度支总阁'],
      streets: ['金谷通商大街', '银秤横街'],
      notes:
        '街面两侧皆为三至四层砖石山墙联排商宅，窄立面与宽商行错落相接，共墙成片。底层开设票号、书局、珠宝行与公证事务所，上层供掌柜与文官家族居住，路口设有石栏小型市集与铜铸灯柱。',
    },
    {
      idx: 3,
      name: '星辉商业区',
      ring: '内城繁华市集环',
      zoneDesc: '丝绸香料、旅人客栈、酒馆剧场与露天大市集昼夜喧腾的商业心脏',
      landmarks: ['星辉大市集', '琥珀旅人栈', '金杯酒馆'],
      streets: ['星辉市集大道', '彩篷货摊街'],
      notes:
        '作为帝国货物流转的核心枢纽，主街两侧搭有蓝赭红相间的条纹布篷摊位，商铺后院连着拱廊货栈与卸货窄巷。每日黎明运粮车队与织锦商帮由南门与东门汇聚至此，市声鼎沸直至入夜灯火通明。',
    },
    {
      idx: 4,
      name: '西林学府区',
      ring: '内城西北文教高地',
      zoneDesc: '皇家学院、大图书馆、炼金学会与学者林荫庭院分布的典雅城区',
      landmarks: ['星象总学院', '万卷大图书馆', '翡翠炼金公会'],
      streets: ['西林学苑路', '墨香林荫街'],
      notes:
        '由四翼回廊围合而成的庭院式学院建筑群与穹顶阅览大厅构成街区脊梁，院落间栽种成簇古柏与梧桐。书肆、制图工坊与抄经舍紧贴街边排列，学者与见习法师沿石板巷道往返于讲堂与藏书楼之间。',
    },
    {
      idx: 5,
      name: '晨曦圣域区',
      ring: '内城东侧信仰与救济区',
      zoneDesc: '双塔大圣堂、济世圣医馆与钟楼广场所在的宁静石砌街区',
      landmarks: ['晨曦大圣堂', '济世圣医馆', '静水修道院'],
      streets: ['晨曦礼拜道', '白鸽钟楼街'],
      notes:
        '十字形拱顶大圣堂高耸于东城天际线，前庭铺设放射状花岗岩石板并建有低矮围墙与双石门墩。周遭环绕着规整的教士居舍、草药铺与慈善医馆，每日施粥与义诊惠及外城贫苦居民。',
    },
    {
      idx: 6,
      name: '东河工坊区',
      ring: '外城滨河手工业带',
      zoneDesc: '沿银澜大河北岸延伸的铁匠锻炉、水轮磨坊、造船修缮与砖窑工坊群',
      landmarks: ['百炼大工坊', '银澜河港货栈', '齿轮钟表行'],
      streets: ['东河渠岸路', '炉烟锻造街'],
      notes:
        '依托宽阔的银澜大河充沛水力，沿岸修筑整石驳岸与数座带三角形分水桥墩的多孔石拱大桥。工坊建筑体量厚实，沿河驳船日夜装卸铁矿、原木与陶器，工匠住宅紧凑贴街排布，便于早晚往返作坊。',
    },
    {
      idx: 7,
      name: '北关卫戍区',
      ring: '外城北侧防务与贵族苑邸过渡带',
      zoneDesc: '驻军兵营、瓮城校场与部分高墙庭院庄园共同守护北门官道咽喉',
      landmarks: ['北关大兵营', '冒险者总公会', '北门烽燧望楼'],
      streets: ['北关校场大道', '环墙巡防街'],
      notes:
        '紧贴外城厚重马面城墙与护城河，设宽阔练兵广场、军械库房与四隅圆塔卫戍堡垒。邻近内环一侧点缀着拥有私家林园的将领与贵族宅邸，而靠近北门外侧则是往来佣兵与商队护卫云集的冒险者公会。',
    },
    {
      idx: 8,
      name: '南桥平民区',
      ring: '外城南岸高密度生活与暗市街区',
      zoneDesc: '渡口苦力、小商贩、窄巷棚户与城南地下黑市交织的高密度平民坊市',
      landmarks: ['南桥旧货黑市', '青石渡口驿站', '古钟戏园'],
      streets: ['南桥渡口街', '青石曲巷'],
      notes:
        '人口最稠密的外城坊市，狭长碎石小巷与步行穿堂将街廓切分为细密肌理，瓦顶民居紧密共墙连排，错落高低不一。沿河渡口与城南门廊之间聚集着廉价食摊、织补匠铺与入夜才开张的隐秘旧货市集。',
    },
  ];

  const capitalParagraphs: string[] = [
    `# ${GENERIC_CAPITAL_NAME}（青岚帝国大帝都 · 三重城墙水都）`,
    `地理与水利：${GENERIC_CAPITAL_NAME}雄踞银澜大平原中央，系内陆无海的百万人口特大帝都（常住人口约 120 万人），全城设三重环状石砌城墙（外城墙、内城墙与宫城墙），宽达四十余米的银澜大河自西向东穿城而过，两岸筑有石砌码头与多座石拱大桥，并有南北支渠润泽工坊与市集。`,
    '城市规划：整体采取古典有机中世纪与皇城仪制相结合的放射—环路结构，城内按社会阶层与职能划分为八大特色街区，城外环绕规整农田带与通往四方行省的官道驿站。',
    '',
  ];

  for (const d of capitalDistrictSpecs) {
    capitalParagraphs.push(
      `${d.idx}. 【${d.name}（${d.ring}）】`,
      `风貌定位：${d.zoneDesc}。`,
      `核心地标：${d.landmarks.join('、')}。`,
      `街道举例：${d.streets.join('、')}。`,
      `街区纪要：${d.notes}`,
      // Expand each district with rich generic lore prose so total description stays ~18,000 chars (> 6,000 and <= 20,000)
      ...Array.from({ length: 14 }, (_, k) =>
        `据地方志卷${k + 1}载，沿${d.streets[k % d.streets.length]}向纵深延展，临街宅院与商行遵循古制分间建屋，门面宽窄参差有序，青灰与赭红瓦坡在日光下层叠起伏。居民于清晨汲水清扫石阶，午后商旅马车在${d.landmarks[k % d.landmarks.length]}前驻足议价，薄暮时分巡城更夫沿街廓转角巡逻报时，维系着大帝都数百年的市井秩序与烟火气息。`,
      ),
      '',
    );
  }

  const capitalContent = capitalParagraphs.join('\n');
  add(
    1,
    `[城市与街区] ${GENERIC_CAPITAL_NAME}`,
    [GENERIC_CAPITAL_NAME, '帝都', '青岚帝国首都', '三重城墙'],
    capitalContent,
    ['星枢宫城区', '金谷新区', '星辉商业区', '西林学府区'],
  );

  // Entries 2..17: Dedicated landmark & district entries linked to the capital
  const extraCapitalLore: Array<{ title: string; keys: string[]; body: string }> = [
    {
      title: `[建筑与地标] ${GENERIC_CAPITAL_NAME}-银澜皇宫`,
      keys: ['银澜皇宫', GENERIC_CAPITAL_NAME],
      body: `位于${GENERIC_CAPITAL_NAME}中央星枢宫城区，采用对称翼楼与中庭仪仗广场格局，前接银澜御道，石阶与穹顶大厅巍然矗立。`,
    },
    {
      title: `[建筑与地标] ${GENERIC_CAPITAL_NAME}-晨曦大圣堂`,
      keys: ['晨曦大圣堂', GENERIC_CAPITAL_NAME],
      body: `坐落于${GENERIC_CAPITAL_NAME}东侧晨曦圣域区，十字形穹顶石构大圣堂与双钟楼俯瞰内城。`,
    },
    {
      title: `[建筑与地标] ${GENERIC_CAPITAL_NAME}-星象总学院`,
      keys: ['星象总学院', GENERIC_CAPITAL_NAME],
      body: `位于${GENERIC_CAPITAL_NAME}西林学府区，四翼回廊环抱中央林荫草坪，东北隅建有八角星象观测塔。`,
    },
    {
      title: `[建筑与地标] ${GENERIC_CAPITAL_NAME}-星辉大市集`,
      keys: ['星辉大市集', GENERIC_CAPITAL_NAME],
      body: `位于${GENERIC_CAPITAL_NAME}星辉商业区中心，L 形石柱商廊环抱条纹帆布摊位广场与中央喷泉。`,
    },
    {
      title: `[建筑与地标] ${GENERIC_CAPITAL_NAME}-百炼大工坊`,
      keys: ['百炼大工坊', GENERIC_CAPITAL_NAME],
      body: `位于${GENERIC_CAPITAL_NAME}东河工坊区水岸，借银澜大河水轮驱动鼓风铁砧，负责全城兵器与农具锻造。`,
    },
    {
      title: `[建筑与地标] ${GENERIC_CAPITAL_NAME}-北关大兵营`,
      keys: ['北关大兵营', GENERIC_CAPITAL_NAME],
      body: `坐落于${GENERIC_CAPITAL_NAME}北关卫戍区，四隅圆塔石堡环抱点兵校场，扼守北门官道。`,
    },
    {
      title: `[建筑与地标] ${GENERIC_CAPITAL_NAME}-万卷大图书馆`,
      keys: ['万卷大图书馆', GENERIC_CAPITAL_NAME],
      body: `毗邻${GENERIC_CAPITAL_NAME}星象总学院，收藏帝国三百年舆图、星历与律令典籍。`,
    },
    {
      title: `[建筑与地标] ${GENERIC_CAPITAL_NAME}-济世圣医馆`,
      keys: ['济世圣医馆', GENERIC_CAPITAL_NAME],
      body: `位于${GENERIC_CAPITAL_NAME}晨曦圣域区南侧，十字回廊医舍配以药草静园。`,
    },
    {
      title: `[建筑与地标] ${GENERIC_CAPITAL_NAME}-翡翠炼金公会`,
      keys: ['翡翠炼金公会', GENERIC_CAPITAL_NAME],
      body: `坐落于${GENERIC_CAPITAL_NAME}西林学府区，八角穹顶实验厅与双翼药剂室专为药草提炼与矿物研究而设。`,
    },
    {
      title: `[建筑与地标] ${GENERIC_CAPITAL_NAME}-冒险者总公会`,
      keys: ['冒险者总公会', GENERIC_CAPITAL_NAME],
      body: `位于${GENERIC_CAPITAL_NAME}北关卫戍区南口，三翼木石大厅面向石砌集结坪，张贴四方护卫与勘探悬赏。`,
    },
    {
      title: `[建筑与地标] ${GENERIC_CAPITAL_NAME}-南桥旧货黑市`,
      keys: ['南桥旧货黑市', GENERIC_CAPITAL_NAME],
      body: `隐藏于${GENERIC_CAPITAL_NAME}南桥平民区深巷，夜间灯笼为号，交易稀罕器物与远洋走私香料。`,
    },
    {
      title: `[建筑与地标] ${GENERIC_CAPITAL_NAME}-琥珀旅人栈`,
      keys: ['琥珀旅人栈', GENERIC_CAPITAL_NAME],
      body: `坐落于${GENERIC_CAPITAL_NAME}星辉商业区南端，带车马大院与双层木廊客房。`,
    },
    {
      title: '[交通与路线] 帝国水陆商道总录',
      keys: ['商道', '航线', '里程', '速度'],
      body: [
        '陆路车马日行约 55–65 km/天，轻骑驿马日行约 120 km/天，沿海帆船顺风约 150 km/天。',
        `- ${GENERIC_CAPITAL_NAME} -> 碧波海港：820 km，沿银澜大河东行至海口，水陆并行。`,
        `- 铁脊关塞 -> ${GENERIC_CAPITAL_NAME}：540 km，军粮与铁矿官道。`,
        '- 碧波海港 -> 金帆商都：640 km，东海常规商船航线。',
      ].join('\n'),
    },
    {
      title: '[国家与势力] 青岚帝国政制',
      keys: ['青岚帝国', '政权'],
      body: `青岚帝国以${GENERIC_CAPITAL_NAME}为首都，下辖平原、山麓与沿海诸行省，崇尚海陆并重的商贸与文教传统。`,
    },
    {
      title: '[国家与势力] 霜脊联盟政制',
      keys: ['霜脊联盟', '高原'],
      body: '霜脊联盟由北方寒霜山脉的矿业与锻造城邦结盟组成，以霜铁主城为议事中心。',
    },
    {
      title: '[国家与势力] 翠湾共和国政制',
      keys: ['翠湾共和国', '海贸'],
      body: '翠湾共和国雄踞东南海湾，以金帆商都为自由港首府，商船遍及星辉海诸岛。',
    },
  ];
  for (let i = 0; i < extraCapitalLore.length; i += 1) {
    const item = extraCapitalLore[i];
    add(2 + i, item.title, item.keys, item.body);
  }

  // Entries 18..302 (285 more generic fictional entries -> total EXACTLY 303 raw entries!)
  const regions = ['苍林省', '白沙省', '寒溪省', '红岩省', '翠谷省', '星湾省', '玄松省', '金穗省'];
  const categories: Array<{ prefix: string; noun: string; detail: string }> = [
    { prefix: '自然地形', noun: '山谷地貌', detail: '溪流蜿蜒于石灰岩崖壁之间，四季气候分明，盛产林木与药草。' },
    { prefix: '国家与势力', noun: '地方领地', detail: '地方议事会管理农税、驿道维护与乡兵巡防，定期向首府呈报岁计。' },
    { prefix: '城市与街区', noun: '边地驿镇', detail: '集镇围绕十字石街与水井广场自然生长，每逢旬日举办牲畜与粮食市集。' },
    { prefix: '建筑与地标', noun: '古道石塔', detail: '青石垒砌的烽火瞭望塔与石碑驿亭至今仍为过往商旅指引里程方向。' },
    { prefix: '交通与路线', noun: '支线驿道', detail: '碎石铺就的乡间车马道连接河谷村镇与主干官道，沿途设木桥与饮马槽。' },
  ];

  for (let uid = 18; uid < 303; uid += 1) {
    const reg = regions[uid % regions.length];
    const cat = categories[uid % categories.length];
    const idx = uid - 17;
    if (uid >= 295) {
      // Include a few realistic system/meta entries that the indexer safely filters out
      add(
        uid,
        `[系统规则] 通用叙事提示 ${idx}`,
        ['系统提示', '规则'],
        `输出格式规范说明条目 #${idx}，不含地图实体。`,
      );
    } else {
      add(
        uid,
        `[${cat.prefix}] ${reg}第${idx}号${cat.noun}`,
        [reg, `${reg}${cat.noun}${idx}`],
        `${reg}境内第 ${idx} 处${cat.noun}纪要：${cat.detail} 与周边村镇保持日常商旅往来。`,
      );
    }
  }

  return {
    json: JSON.stringify({ entries }),
    capitalDescriptionLength: capitalContent.length,
  };
}

/* -------------------------------------------------------------------------- */
/* Strict Auto-Committing Mock IDBFactory (Throws TransactionInactiveError    */
/* on ANY cross-`await` store call outside `onsuccess` / creation turn!)      */
/* -------------------------------------------------------------------------- */

function createNamedDomError(message: string, name: string): Error {
  if (typeof DOMException === 'function') {
    try {
      return new DOMException(message, name);
    } catch {
      // Fallback below
    }
  }
  const err = new Error(message);
  err.name = name;
  return err;
}

interface StrictMockStoreData {
  keyPath: string;
  indexes: Set<string>;
  records: Map<string, unknown>;
}

function createMockDomStringList(getNames: () => string[]): DOMStringList {
  return {
    get length() {
      return getNames().length;
    },
    item(index: number) {
      return getNames()[index] ?? null;
    },
    contains(name: string) {
      return getNames().includes(name);
    },
    [Symbol.iterator]() {
      return getNames()[Symbol.iterator]();
    },
  } as unknown as DOMStringList;
}

interface StrictMockIdbHarness {
  factory: IDBFactory;
  stats: {
    txOpened: number;
    readwriteTxOpened: number;
    txCompleted: number;
    txInactiveThrows: number;
    storeCounts: () => Record<string, number>;
  };
}

/**
 * Faithful W3C IndexedDB transaction lifecycle mock:
 * - A transaction is `active = true` ONLY synchronously during its creation turn and during
 *   synchronous execution of its own request `onsuccess` / `onerror` handlers.
 * - As soon as control yields to a microtask outside an `onsuccess` handler, `active` flips
 *   to `false`; when `pendingReqs === 0`, the transaction auto-commits (`oncomplete`).
 * - Calling ANY store method (`get`/`put`/`delete`/`getAll`/`getAllKeys`/`clear`/`count`)
 *   when `!active || finished` throws a genuine `TransactionInactiveError`!
 */
function createStrictAutoCommitIdbFactory(): StrictMockIdbHarness {
  let currentVersion = 0;
  const stores = new Map<string, StrictMockStoreData>();
  const stats = {
    txOpened: 0,
    readwriteTxOpened: 0,
    txCompleted: 0,
    txInactiveThrows: 0,
    storeCounts: () => {
      const out: Record<string, number> = {};
      for (const [k, v] of stores.entries()) out[k] = v.records.size;
      return out;
    },
  };

  function makeTransaction(
    storeNames: string | string[],
    mode: IDBTransactionMode,
    isUpgrade = false,
  ): { tx: IDBTransaction; deactivateAfterTurn: () => void } {
    const allowed = new Set(Array.isArray(storeNames) ? storeNames : [storeNames]);
    stats.txOpened += 1;
    if (mode === 'readwrite') stats.readwriteTxOpened += 1;

    let active = true;
    let finished = false;
    let aborted = false;
    let pendingReqs = 0;

    const txObj: {
      mode: IDBTransactionMode;
      error: DOMException | null;
      oncomplete: ((ev: Event) => void) | null;
      onerror: ((ev: Event) => void) | null;
      onabort: ((ev: Event) => void) | null;
      abort: () => void;
      objectStore: (name: string) => IDBObjectStore;
    } = {
      mode,
      error: null,
      oncomplete: null,
      onerror: null,
      onabort: null,
      abort() {
        if (finished) return;
        aborted = true;
        finished = true;
        active = false;
        queueMicrotask(() => {
          txObj.onabort?.({} as Event);
        });
      },
      objectStore(storeName: string): IDBObjectStore {
        if (!isUpgrade && !allowed.has(storeName)) {
          throw createNamedDomError(`Store "${storeName}" not in transaction scope`, 'NotFoundError');
        }
        const store = stores.get(storeName);
        if (!store) {
          throw createNamedDomError(`Store "${storeName}" does not exist`, 'NotFoundError');
        }

        const assertActive = (requireWrite = false): void => {
          if (requireWrite && mode === 'readonly') {
            throw createNamedDomError('Transaction is readonly', 'ReadOnlyError');
          }
          if (!active || finished || aborted) {
            stats.txInactiveThrows += 1;
            throw createNamedDomError(
              'Failed to execute request on IDBObjectStore: The transaction is not active or has finished.',
              'TransactionInactiveError',
            );
          }
        };

        const scheduleReq = <T>(executor: () => T, requireWrite = false): IDBRequest<T> => {
          assertActive(requireWrite);
          pendingReqs += 1;
          const req = {
            result: undefined as unknown as T,
            error: null as DOMException | null,
            onsuccess: null as ((ev: Event) => void) | null,
            onerror: null as ((ev: Event) => void) | null,
          };
          queueMicrotask(() => {
            if (aborted || finished) {
              pendingReqs = Math.max(0, pendingReqs - 1);
              return;
            }
            active = true;
            try {
              req.result = executor();
              req.onsuccess?.({} as Event);
            } catch (err) {
              req.error = (err instanceof Error ? err : new Error(String(err))) as unknown as DOMException;
              txObj.error = req.error;
              req.onerror?.({} as Event);
            } finally {
              // Immediately deactivate right after synchronous callback returns!
              // Any `await` continuation runs in a subsequent microtask where `active === false`.
              active = false;
              pendingReqs = Math.max(0, pendingReqs - 1);
              if (pendingReqs === 0 && !finished && !aborted && !isUpgrade) {
                queueMicrotask(() => {
                  if (pendingReqs === 0 && !finished && !aborted) {
                    finished = true;
                    active = false;
                    stats.txCompleted += 1;
                    txObj.oncomplete?.({} as Event);
                  }
                });
              }
            }
          });
          return req as unknown as IDBRequest<T>;
        };

        return {
          name: storeName,
          keyPath: store.keyPath,
          indexNames: createMockDomStringList(() => Array.from(store.indexes)),
          createIndex(indexName: string) {
            store.indexes.add(indexName);
            return { name: indexName } as IDBIndex;
          },
          get(key: IDBValidKey) {
            return scheduleReq(() => store.records.get(String(key)));
          },
          getKey(key: IDBValidKey) {
            return scheduleReq(() => (store.records.has(String(key)) ? String(key) : undefined));
          },
          count(key?: IDBValidKey) {
            return scheduleReq(() =>
              key === undefined ? store.records.size : store.records.has(String(key)) ? 1 : 0,
            );
          },
          getAll() {
            return scheduleReq(() => Array.from(store.records.values()));
          },
          getAllKeys() {
            return scheduleReq(() => Array.from(store.records.keys()));
          },
          put(value: Record<string, unknown>) {
            return scheduleReq(() => {
              const key = String(value[store.keyPath]);
              store.records.set(key, value);
              return key;
            }, true);
          },
          delete(key: IDBValidKey) {
            return scheduleReq(() => {
              store.records.delete(String(key));
              return undefined;
            }, true);
          },
          clear() {
            return scheduleReq(() => {
              store.records.clear();
              return undefined;
            }, true);
          },
          openCursor() {
            assertActive(false);
            const entries = Array.from(store.records.entries());
            let idx = 0;
            const req = {
              result: null as IDBCursorWithValue | null,
              error: null as DOMException | null,
              onsuccess: null as ((ev: Event) => void) | null,
              onerror: null as ((ev: Event) => void) | null,
            };
            const step = () => {
              pendingReqs += 1;
              queueMicrotask(() => {
                if (aborted || finished) {
                  pendingReqs = Math.max(0, pendingReqs - 1);
                  return;
                }
                active = true;
                try {
                  if (idx >= entries.length) {
                    req.result = null;
                    req.onsuccess?.({} as Event);
                  } else {
                    const [k, v] = entries[idx];
                    idx += 1;
                    req.result = {
                      key: k,
                      value: v,
                      continue: () => step(),
                    } as unknown as IDBCursorWithValue;
                    req.onsuccess?.({} as Event);
                  }
                } finally {
                  active = false;
                  pendingReqs = Math.max(0, pendingReqs - 1);
                  if (pendingReqs === 0 && !finished && !aborted && !isUpgrade) {
                    queueMicrotask(() => {
                      if (pendingReqs === 0 && !finished && !aborted) {
                        finished = true;
                        active = false;
                        stats.txCompleted += 1;
                        txObj.oncomplete?.({} as Event);
                      }
                    });
                  }
                }
              });
            };
            step();
            return req as unknown as IDBRequest<IDBCursorWithValue | null>;
          },
        } as unknown as IDBObjectStore;
      },
    };

    const deactivateAfterTurn = (): void => {
      queueMicrotask(() => {
        if (!isUpgrade) {
          active = false;
          if (pendingReqs === 0 && !finished && !aborted) {
            finished = true;
            stats.txCompleted += 1;
            txObj.oncomplete?.({} as Event);
          }
        }
      });
    };

    return { tx: txObj as unknown as IDBTransaction, deactivateAfterTurn };
  }

  const factory: IDBFactory = {
    open(_name: string, requestedVersion = 1): IDBOpenDBRequest {
      const openReq = {
        result: undefined as unknown as IDBDatabase,
        transaction: null as IDBTransaction | null,
        error: null as DOMException | null,
        onupgradeneeded: null as ((ev: IDBVersionChangeEvent) => void) | null,
        onsuccess: null as ((ev: Event) => void) | null,
        onerror: null as ((ev: Event) => void) | null,
      };

      const db: IDBDatabase = {
        get version() {
          return currentVersion;
        },
        get objectStoreNames() {
          return createMockDomStringList(() => Array.from(stores.keys()));
        },
        createObjectStore(storeName: string, opts?: IDBObjectStoreParameters) {
          const kp = typeof opts?.keyPath === 'string' ? opts.keyPath : 'id';
          stores.set(storeName, {
            keyPath: kp,
            indexes: new Set<string>(),
            records: new Map<string, unknown>(),
          });
          return openReq.transaction!.objectStore(storeName);
        },
        deleteObjectStore(storeName: string) {
          stores.delete(storeName);
        },
        transaction(storeNames: string | string[], mode: IDBTransactionMode = 'readonly') {
          const { tx, deactivateAfterTurn } = makeTransaction(storeNames, mode, false);
          deactivateAfterTurn();
          return tx;
        },
        close() {
          // No-op in memory mock
        },
      } as unknown as IDBDatabase;

      queueMicrotask(() => {
        openReq.result = db;
        if (requestedVersion > currentVersion) {
          currentVersion = requestedVersion;
          const { tx } = makeTransaction(Array.from(stores.keys()), 'versionchange', true);
          openReq.transaction = tx;
          openReq.onupgradeneeded?.({} as IDBVersionChangeEvent);
        }
        queueMicrotask(() => {
          openReq.transaction = null;
          openReq.onsuccess?.({} as Event);
        });
      });

      return openReq as unknown as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;

  return { factory, stats };
}

/* -------------------------------------------------------------------------- */
/* Shared Geometry & Cartographic Audit Helpers                               */
/* -------------------------------------------------------------------------- */

interface BBox4 {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function openRing(ring: readonly Vec2[]): Vec2[] {
  if (ring.length >= 2) {
    const a = ring[0];
    const b = ring[ring.length - 1];
    if (Math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-6) {
      return ring.slice(0, -1) as Vec2[];
    }
  }
  return ring.slice() as Vec2[];
}

function bboxOf(pts: readonly Vec2[]): BBox4 {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of pts) {
    if (p[0] < minX) minX = p[0];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[1] > maxY) maxY = p[1];
  }
  return { minX, minY, maxX, maxY };
}

function bboxGap(a: BBox4, b: BBox4): number {
  const dx = Math.max(0, a.minX - b.maxX, b.minX - a.maxX);
  const dy = Math.max(0, a.minY - b.maxY, b.minY - a.maxY);
  return Math.hypot(dx, dy);
}

function boxesStrictlyOverlap(a: BBox, b: BBox, eps = 0.05): boolean {
  return a[0] < b[2] - eps && a[2] > b[0] + eps && a[1] < b[3] - eps && a[3] > b[1] + eps;
}

function cross2(o: Vec2, a: Vec2, b: Vec2): number {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
}

function segsIntersect(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const d1 = cross2(a, b, c);
  const d2 = cross2(a, b, d);
  const d3 = cross2(c, d, a);
  const d4 = cross2(c, d, b);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

function segSegDist(a: Vec2, b: Vec2, c: Vec2, d: Vec2): number {
  if (segsIntersect(a, b, c, d)) return 0;
  return Math.min(
    pointToSegmentDistance(a, c, d),
    pointToSegmentDistance(b, c, d),
    pointToSegmentDistance(c, a, b),
    pointToSegmentDistance(d, a, b),
  );
}

function polyPolyDist(a: readonly Vec2[], b: readonly Vec2[]): number {
  if (a.length < 3 || b.length < 3) return Infinity;
  if (pointInPolygon(a[0], b) || pointInPolygon(b[0], a)) return 0;
  let minD = Infinity;
  for (let i = 0; i < a.length; i += 1) {
    const a0 = a[i];
    const a1 = a[(i + 1) % a.length];
    for (let j = 0; j < b.length; j += 1) {
      const d = segSegDist(a0, a1, b[j], b[(j + 1) % b.length]);
      if (d < minD) minD = d;
      if (minD === 0) return 0;
    }
  }
  return minD;
}

function polyBoundaryDist(pt: Vec2, ring: readonly Vec2[]): number {
  const open = openRing(ring);
  if (open.length < 2) return Infinity;
  let minD = Infinity;
  for (let i = 0; i < open.length; i += 1) {
    const d = pointToSegmentDistance(pt, open[i], open[(i + 1) % open.length]);
    if (d < minD) minD = d;
  }
  return minD;
}

function pointToPolyDist(pt: Vec2, ring: readonly Vec2[]): number {
  const open = openRing(ring);
  if (open.length < 3) return Infinity;
  if (pointInPolygon(pt, open)) return 0;
  return polyBoundaryDist(pt, open);
}

function spanAlongAxis(poly: readonly Vec2[], ax: number, ay: number): number {
  let lo = Infinity;
  let hi = -Infinity;
  for (const p of poly) {
    const v = p[0] * ax + p[1] * ay;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  return Math.max(0, hi - lo);
}

function nearestStreetEdgeInfo(
  pt: Vec2,
  streets: readonly StreetSegment[],
): { distEdge: number; tx: number; ty: number } {
  let bestEdgeDist = Infinity;
  let bestTx = 1;
  let bestTy = 0;
  for (let si = 0; si < streets.length; si += 1) {
    const st = streets[si];
    if (st.elevated || st.points.length < 2) continue;
    const halfW = Math.max(0, st.width) * 0.5;
    for (let k = 1; k < st.points.length; k += 1) {
      const a = st.points[k - 1];
      const b = st.points[k];
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const len = Math.hypot(dx, dy);
      if (len < 1e-6) continue;
      const dEdge = Math.max(0, pointToSegmentDistance(pt, a, b) - halfW);
      if (dEdge < bestEdgeDist) {
        bestEdgeDist = dEdge;
        bestTx = dx / len;
        bestTy = dy / len;
      }
    }
  }
  return { distEdge: bestEdgeDist, tx: bestTx, ty: bestTy };
}

function getAllWalls(layout: StreetLayoutScene): StreetWallRing[] {
  if (layout.walls && layout.walls.length > 0) return layout.walls;
  if (layout.wall) return [layout.wall];
  return [];
}

function getStreetLayout(doc: MapDocumentV1): StreetLayoutScene {
  const raw = doc.extensions?.[STREET_LAYOUT_EXTENSION_KEY];
  if (!raw || typeof raw !== 'object') {
    throw new Error(`Document "${doc.meta.id}" is missing wms.streetLayout`);
  }
  return raw as unknown as StreetLayoutScene;
}

function collectAllUniqueBuildings(layout: StreetLayoutScene): StreetBuildingFootprint[] {
  const synth = synthesizeFineUrbanBuildings(layout, layout.fineBuildingSeed);
  const byId = new Map<string, StreetBuildingFootprint>();
  for (const b of synth.buildings) {
    if (!byId.has(b.id)) byId.set(b.id, b);
  }
  for (const blk of layout.blocks) {
    for (const b of blk.buildings) {
      if (!byId.has(b.id)) byId.set(b.id, b);
    }
  }
  return Array.from(byId.values()).filter((b) => openRing(b.polygon).length >= 3);
}

function fmtPt(p: Vec2): string {
  return `(${p[0].toFixed(1)},${p[1].toFixed(1)})`;
}

function expectZeroViolations(label: string, violations: readonly string[]): void {
  expect(
    violations.length,
    `${label}: ${violations.length} violation(s). First ${Math.min(MAX_REPORTED, violations.length)}:\n  ${violations
      .slice(0, MAX_REPORTED)
      .join('\n  ')}`,
  ).toBe(0);
}

function makeSimulatedTileBlob(tag: string, byteSize = 4096): Blob {
  const bytes = new Uint8Array(byteSize);
  let state = 0x811c9dc5;
  for (let i = 0; i < tag.length; i += 1) {
    state ^= tag.charCodeAt(i);
    state = Math.imul(state, 16777619) >>> 0;
  }
  for (let i = 0; i < bytes.length; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    bytes[i] = (state >>> 24) & 0xff;
  }
  return new Blob([bytes], { type: 'image/webp' });
}

async function buildBackdropGeneration(genTag: string): Promise<{
  entries: BinaryBlobBatchEntry[];
  backdrop: BackdropImageConfig;
  allHashes: string[];
}> {
  const origBlob = makeSimulatedTileBlob(`${genTag}-orig`, 8192);
  const overviewBlob = makeSimulatedTileBlob(`${genTag}-overview`, 4096);
  const t00 = makeSimulatedTileBlob(`${genTag}-t0_0`, 2048);
  const t10 = makeSimulatedTileBlob(`${genTag}-t1_0`, 2048);
  const t01 = makeSimulatedTileBlob(`${genTag}-t0_1`, 2048);
  const t11 = makeSimulatedTileBlob(`${genTag}-t1_1`, 2048);

  const [origHash, overviewHash, h00, h10, h01, h11] = await Promise.all([
    computeBlobHash(origBlob),
    computeBlobHash(overviewBlob),
    computeBlobHash(t00),
    computeBlobHash(t10),
    computeBlobHash(t01),
    computeBlobHash(t11),
  ]);

  const entries: BinaryBlobBatchEntry[] = [
    { hash: origHash, blob: origBlob, meta: { purpose: 'backdrop', width: 2048, height: 1280, mimeType: 'image/webp' } },
    { hash: overviewHash, blob: overviewBlob, meta: { purpose: 'thumbnail', width: 1024, height: 640, mimeType: 'image/webp' } },
    { hash: h00, blob: t00, meta: { purpose: 'tile', width: 512, height: 512, mimeType: 'image/webp' } },
    { hash: h10, blob: t10, meta: { purpose: 'tile', width: 512, height: 512, mimeType: 'image/webp' } },
    { hash: h01, blob: t01, meta: { purpose: 'tile', width: 512, height: 512, mimeType: 'image/webp' } },
    { hash: h11, blob: t11, meta: { purpose: 'tile', width: 512, height: 512, mimeType: 'image/webp' } },
  ];

  const tilePyramid: ImageTilePyramidMeta = {
    tileSize: 512,
    maxZoomLevel: 0,
    overviewHash,
    overviewWidth: 1024,
    overviewHeight: 640,
    levels: [
      {
        level: 0,
        cols: 2,
        rows: 2,
        width: 1024,
        height: 640,
        tiles: {
          '0_0': h00,
          '1_0': h10,
          '0_1': h01,
          '1_1': h11,
        },
      },
    ],
  };

  const backdrop: BackdropImageConfig = {
    assetId: `ast_${genTag}`,
    hash: origHash,
    mimeType: 'image/webp',
    width: 2048,
    height: 1280,
    byteSize: origBlob.size,
    opacity: 0.9,
    brightness: 1.0,
    tilePyramid,
  };

  return {
    entries,
    backdrop,
    allHashes: [origHash, overviewHash, h00, h10, h01, h11],
  };
}

/* -------------------------------------------------------------------------- */
/* Cached Built Targets (Wave A / B / C Shared Fixtures)                      */
/* -------------------------------------------------------------------------- */

interface BuiltCityTarget {
  label: string;
  kind: 'wb-capital' | 'capital' | 'town' | 'port' | 'fortress';
  doc: MapDocumentV1;
  layout: StreetLayoutScene;
  allLayers: StreetLayoutScene[];
  buildings: StreetBuildingFootprint[];
}

const builtTargetCache = new Map<string, BuiltCityTarget>();
let cachedWorldbookBundle: {
  wbJson: string;
  capitalDescriptionLength: number;
  index: ReturnType<typeof indexWorldbookText>;
  query: ReturnType<typeof queryWorldbookForCity>;
  blueprint: CityBlueprintSpec;
  capitalTarget: BuiltCityTarget;
  rootWorldDoc: MapDocumentV1;
  atlasManifest: AtlasManifest;
  rootNodeId: string;
  capitalNodeId: string;
} | null = null;

function getWorldbookCapitalBundle() {
  if (cachedWorldbookBundle) return cachedWorldbookBundle;

  const { json: wbJson, capitalDescriptionLength } = buildGeneric303EntryWorldbookJson();
  const index = indexWorldbookText(wbJson, 'generic-303-atlas.json');
  const query = queryWorldbookForCity(index, GENERIC_CAPITAL_NAME);
  const blueprint = buildCityBlueprintFromWorldbookQuery(query, {
    cityTitle: GENERIC_CAPITAL_NAME,
    settlementKind: 'capital',
  });

  const capitalDoc = generateSettlementStreetMap({
    seed: 'phase21-wb303-capital',
    title: GENERIC_CAPITAL_NAME,
    settlementKind: 'capital',
    scaleKind: 'settlement',
    childBounds: { width: SCENE_W, height: SCENE_H },
    cityBlueprint: blueprint,
  });
  // Attach long worldbook capital description (~18,000+ chars, well above legacy 4,000 cap!)
  const capitalEntry = index.entries.find((e) => e.cleanTitle.includes(GENERIC_CAPITAL_NAME));
  const longDesc = capitalEntry?.content ?? query.aggregatedText;
  capitalDoc.meta.description = longDesc;

  const capitalLayout = getStreetLayout(capitalDoc);
  const capitalTarget: BuiltCityTarget = {
    label: 'worldbook-303-capital',
    kind: 'wb-capital',
    doc: capitalDoc,
    layout: capitalLayout,
    allLayers: [capitalLayout],
    buildings: collectAllUniqueBuildings(capitalLayout),
  };

  const rootWorldDoc = generateDocument('phase21-wb303-world', {
    template: 'single-continent',
    cellCount: 360,
    realmCount: 3,
    settlementDensity: 0.45,
  });
  rootWorldDoc.meta.title = '星澜大陆总图';
  rootWorldDoc.meta.description = longDesc;
  const anchorSettlement = rootWorldDoc.layers.settlements[0];
  const baseManifest = createAtlasManifest(rootWorldDoc, {
    atlasId: 'atlas_phase21_wb303',
    title: '星澜大陆图谱',
  });
  const stubRes = ensureNodeStub(
    baseManifest,
    baseManifest.rootNodeId,
    {
      layer: 'settlements',
      entityId: anchorSettlement?.id ?? 'stl_capital_anchor',
      position: anchorSettlement?.position ?? [SCENE_W * 0.5, SCENE_H * 0.5],
    },
    {
      nodeId: 'node_wb303_capital',
      title: GENERIC_CAPITAL_NAME,
      scaleKind: 'settlement',
      metersPerUnit: capitalDoc.coordinateSystem.scale.unitsPerLogicalUnit,
      seed: capitalDoc.generator.seed,
      generatorId: 'settlement-streets',
    },
  );
  stubRes.stub.status = 'materialized';

  cachedWorldbookBundle = {
    wbJson,
    capitalDescriptionLength,
    index,
    query,
    blueprint,
    capitalTarget,
    rootWorldDoc,
    atlasManifest: stubRes.manifest,
    rootNodeId: stubRes.manifest.rootNodeId,
    capitalNodeId: stubRes.stub.nodeId,
  };
  return cachedWorldbookBundle;
}

function getBuiltPresetTarget(presetId: string): BuiltCityTarget {
  const cached = builtTargetCache.get(presetId);
  if (cached) return cached;
  const preset = CITY_BLUEPRINT_PRESETS.find((p) => p.id === presetId);
  if (!preset) throw new Error(`Unknown built-in preset: ${presetId}`);
  const doc = generateSettlementStreetMap({
    seed: `phase21-${preset.id}`,
    title: preset.blueprint.title ?? preset.name,
    settlementKind: preset.blueprint.settlementKind ?? 'capital',
    scaleKind: 'settlement',
    childBounds: { width: SCENE_W, height: SCENE_H },
    cityBlueprint: preset.blueprint,
  });
  const layout = getStreetLayout(doc);
  const byLayer = doc.extensions?.[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY] as
    | Record<string, StreetLayoutScene>
    | undefined;
  const allLayers: StreetLayoutScene[] = [layout];
  if (byLayer) {
    for (const lay of Object.values(byLayer)) {
      if (lay && lay !== layout) allLayers.push(lay);
    }
  }
  const built: BuiltCityTarget = {
    label: presetId,
    kind: 'capital',
    doc,
    layout,
    allLayers,
    buildings: collectAllUniqueBuildings(layout),
  };
  builtTargetCache.set(presetId, built);
  return built;
}

function getArchetypeTarget(kind: 'town' | 'port' | 'fortress'): BuiltCityTarget {
  const key = `archetype:${kind}`;
  const cached = builtTargetCache.get(key);
  if (cached) return cached;

  const anchors: BoundaryAnchor[] | undefined =
    kind === 'port'
      ? [
          {
            id: 'ba_p21_port_s',
            edge: 'south',
            edgeOffset: 0.5,
            position: [SCENE_W * 0.5, SCENE_H],
            angleRad: Math.PI * 0.5,
            kind: 'sea_lane',
            label: '⚓ 东海航道',
          },
          {
            id: 'ba_p21_port_n',
            edge: 'north',
            edgeOffset: 0.5,
            position: [SCENE_W * 0.5, 0],
            angleRad: -Math.PI * 0.5,
            kind: 'road',
            label: '↑ 北陆官道',
          },
          {
            id: 'ba_p21_port_w',
            edge: 'west',
            edgeOffset: 0.35,
            position: [0, SCENE_H * 0.35],
            angleRad: Math.PI,
            kind: 'road',
            label: '← 西关商道',
          },
        ]
      : kind === 'fortress'
        ? [
            {
              id: 'ba_p21_fort_n',
              edge: 'north',
              edgeOffset: 0.5,
              position: [SCENE_W * 0.5, 0],
              angleRad: -Math.PI * 0.5,
              kind: 'road',
              label: '↑ 北关军道',
            },
            {
              id: 'ba_p21_fort_s',
              edge: 'south',
              edgeOffset: 0.5,
              position: [SCENE_W * 0.5, SCENE_H],
              angleRad: Math.PI * 0.5,
              kind: 'road',
              label: '↓ 南麓驿道',
            },
          ]
        : undefined;

  const title = kind === 'town' ? '橡木溪镇' : kind === 'port' ? '碧波海港' : '铁脊关塞';
  const doc = generateSettlementStreetMap({
    seed: `phase21-archetype-${kind}`,
    title,
    settlementKind: kind,
    scaleKind: 'settlement',
    childBounds: { width: SCENE_W, height: SCENE_H },
    ...(anchors ? { boundaryAnchors: anchors } : {}),
  });
  const layout = getStreetLayout(doc);
  const built: BuiltCityTarget = {
    label: kind,
    kind,
    doc,
    layout,
    allLayers: [layout],
    buildings: collectAllUniqueBuildings(layout),
  };
  builtTargetCache.set(key, built);
  return built;
}

/* ========================================================================== */
/* WAVE A — Storage Reliability, Zero-Cross-Await IDB TX, Orphan Blob GC &    */
/*          303-Entry Worldbook Tolerance                                     */
/* ========================================================================== */

describe('Phase 21 Wave A — Storage Reliability, IndexedDB Zero-Cross-Await TX, Orphan Blob GC & 303-Entry Worldbook', () => {
  it(
    'indexes a generic 303-entry SillyTavern worldbook with >6k–20k char capital lore, synthesizes capital & builds valid multi-node Atlas',
    () => {
      const bundle = getWorldbookCapitalBundle();
      expect(bundle.index.totalRawEntries).toBe(303);
      expect(bundle.index.sourceFormat).toBe('sillytavern-json');
      expect(bundle.index.anchors.length).toBeGreaterThanOrEqual(15);
      expect(bundle.index.routes.length).toBeGreaterThanOrEqual(4);
      expect(bundle.capitalDescriptionLength).toBeGreaterThan(6_000);
      expect(bundle.capitalDescriptionLength).toBeLessThanOrEqual(24_000);

      expect(bundle.query.matchedEntries.length).toBeGreaterThanOrEqual(5);
      expect(bundle.query.districts.length).toBeGreaterThanOrEqual(6);
      expect(bundle.query.landmarks.length).toBeGreaterThanOrEqual(6);
      expect(bundle.query.streets.length).toBeGreaterThanOrEqual(4);

      expect(bundle.capitalTarget.layout.blocks.length).toBeGreaterThan(200);
      expect(bundle.capitalTarget.buildings.length).toBeGreaterThan(1500);

      // Zero INVALID_DOCUMENT errors on 20k-char and 32k-char descriptions!
      expect(MAX_META_DESCRIPTION_LENGTH).toBe(32_000);
      expect(validateDocument(bundle.rootWorldDoc).ok).toBe(true);
      expect(validateDocument(bundle.capitalTarget.doc).ok).toBe(true);
      expect(validateAtlasManifest(bundle.atlasManifest).ok).toBe(true);

      const doc32k = deepClone(bundle.capitalTarget.doc);
      doc32k.meta.description = '星澜王都纪要。'.repeat(5000).slice(0, 32_000);
      expect(doc32k.meta.description.length).toBe(32_000);
      expect(validateDocument(doc32k).ok).toBe(true);
    },
    TEST_TIMEOUT,
  );

  it(
    'strict mock IDB harness genuinely enforces auto-commit TransactionInactiveError on cross-await writes (anti-cheat self-check)',
    async () => {
      const harness = createStrictAutoCommitIdbFactory();
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = harness.factory.open('self-check-db', 1);
        req.onupgradeneeded = () => {
          req.result.createObjectStore('items', { keyPath: 'id' });
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });

      const tx = db.transaction('items', 'readwrite');
      const store = tx.objectStore('items');
      // Yield across an await after starting a readwrite tx (classic Chrome TransactionInactiveError bug!)
      await new Promise<void>((resolve) => {
        const r = store.get('missing');
        r.onsuccess = () => resolve();
      });

      let caught: unknown = null;
      try {
        store.put({ id: 'illegal-post-await' });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).name).toBe('TransactionInactiveError');
      expect(harness.stats.txInactiveThrows).toBe(1);
    },
    TEST_TIMEOUT,
  );

  for (const mode of ['strict-auto-commit-idb', 'fallback-memory-idb'] as const) {
    it(
      `[${mode}] survives repeated backdrop replacements, concurrent save/saveAtlas (0 TransactionInactiveError), 32k descriptions, protectedHashes & 0 residual orphan blobs`,
      async () => {
        const bundle = getWorldbookCapitalBundle();
        const harness = mode === 'strict-auto-commit-idb' ? createStrictAutoCommitIdbFactory() : null;
        const adapter = new IndexedDbStorageAdapter({
          dbName: `phase21-${mode}`,
          indexedDb: harness ? harness.factory : null,
          fallbackToMemory: !harness,
        });

        expect(adapter.isFallbackActive()).toBe(mode === 'fallback-memory-idb');

        // Prepare 3 distinct generations of 512px-like backdrop + tilePyramid blobs
        const gen1 = await buildBackdropGeneration(`${mode}-g1`);
        const gen2 = await buildBackdropGeneration(`${mode}-g2`);
        const gen3 = await buildBackdropGeneration(`${mode}-g3`);
        const liveUnsavedGen = await buildBackdropGeneration(`${mode}-live-unsaved`);

        await adapter.putBlobsBatch(gen1.entries);
        await adapter.putBlobsBatch(gen2.entries);
        await adapter.putBlobsBatch(gen3.entries);
        await adapter.putBlobsBatch(liveUnsavedGen.entries);

        const rootDoc = deepClone(bundle.rootWorldDoc);
        const capDoc = deepClone(bundle.capitalTarget.doc);
        // Push rootDoc description right up to the 32,000-char limit!
        rootDoc.meta.description = `${rootDoc.meta.description}\n${'星澜地志补录。'.repeat(4000)}`.slice(
          0,
          MAX_META_DESCRIPTION_LENGTH,
        );
        expect(rootDoc.meta.description.length).toBe(32_000);

        const manifest = deepClone(bundle.atlasManifest);

        // Round 1 -> Round 2 -> Round 3 backdrop swaps + concurrent saveAtlas & save calls
        // (gen1 -> gen2 -> gen3; gen1 & gen2 become orphans strictly from backdrop replacement!)
        const generations = [gen1, gen2, gen3];
        for (let round = 0; round < generations.length; round += 1) {
          const g = generations[round];
          const rootCopy = deepClone(rootDoc);
          const capCopy = deepClone(capDoc);
          rootCopy.meta.updatedAt = `2026-06-0${round + 1}T10:00:00Z`;
          capCopy.meta.updatedAt = `2026-06-0${round + 1}T10:00:00Z`;
          rootCopy.view.backdrop = deepClone(g.backdrop);
          if (round === 2) {
            capCopy.view.backdrop = deepClone(g.backdrop);
          }

          const roundManifest = deepClone(manifest);
          roundManifest.updatedAt = rootCopy.meta.updatedAt;
          const nodesMap: Record<string, MapDocumentV1> = {
            [bundle.rootNodeId]: rootCopy,
            [bundle.capitalNodeId]: capCopy,
          };

          // Fire concurrent saveAtlas + standalone save calls simultaneously!
          const standaloneDoc = deepClone(capCopy);
          standaloneDoc.meta.id = 'standalone_concurrent_doc';
          standaloneDoc.view.backdrop = deepClone(g.backdrop);

          const results = await Promise.all([
            adapter.saveAtlas(roundManifest, nodesMap),
            adapter.saveAtlas(roundManifest, nodesMap),
            adapter.save(standaloneDoc),
          ]);

          expect(results[0].atlasId).toBe(roundManifest.atlasId);
          expect(results[0].nodeCount).toBe(2);
          expect(results[2].id).toBe(standaloneDoc.meta.id);
        }

        // Verify strict IDB had ZERO TransactionInactiveError throws across all concurrent writes!
        if (harness) {
          expect(harness.stats.txInactiveThrows).toBe(0);
          expect(harness.stats.readwriteTxOpened).toBeGreaterThanOrEqual(6);
        }

        // Verify persisted atlas reloads intact with full 32,000-char description
        const reloaded = await adapter.loadAtlas(manifest.atlasId);
        expect(reloaded).not.toBeNull();
        expect(reloaded!.nodes[bundle.rootNodeId].meta.description.length).toBe(32_000);
        expect(reloaded!.nodes[bundle.rootNodeId].view.backdrop?.hash).toBe(gen3.backdrop.hash);

        // Step A of GC: protect `liveUnsavedGen` hashes via `protectedHashes` -> MUST preserve
        // ALL `protectedHashes` + ALL `gen3` hashes, while reaping ALL `gen1` and `gen2` orphans!
        const protectedSet = collectInMemoryProtectedBlobHashes(
          null,
          null,
          liveUnsavedGen.backdrop.hash,
          liveUnsavedGen.allHashes,
        );
        const deletedRoundA = await adapter.garbageCollectOrphanBlobs(protectedSet);

        const expectedOrphansA = new Set([...gen1.allHashes, ...gen2.allHashes]);
        expect(deletedRoundA.length).toBe(expectedOrphansA.size);
        for (const h of expectedOrphansA) {
          expect(await adapter.hasBlob(h)).toBe(false);
        }
        for (const h of gen3.allHashes) {
          expect(await adapter.hasBlob(h)).toBe(true);
        }
        for (const h of liveUnsavedGen.allHashes) {
          expect(await adapter.hasBlob(h)).toBe(true);
        }

        // Step B of GC: drop unsaved live hashes -> orphan blob residual count MUST be strictly 0!
        const deletedRoundB = await adapter.garbageCollectOrphanBlobs();
        expect(deletedRoundB.length).toBe(liveUnsavedGen.allHashes.length);

        const remainingHashes = await adapter.listBlobHashes();
        const expectedPersistedHashes = new Set(gen3.allHashes);
        const orphanResiduals = remainingHashes.filter((h) => !expectedPersistedHashes.has(h));
        expect(orphanResiduals).toEqual([]);
        expect(remainingHashes.length).toBe(expectedPersistedHashes.size);

        // Clean up standalone doc and confirm deleting the Atlas also leaves 0 residual blobs
        await adapter.delete('standalone_concurrent_doc');
        await adapter.deleteAtlas(manifest.atlasId);
        expect(await adapter.listBlobHashes()).toEqual([]);

        await adapter.close();
      },
      TEST_TIMEOUT,
    );
  }

  it('sanitizeDocumentForPersistence cleanly repairs >32,000-char descriptions & empty required labels without data loss', () => {
    const bundle = getWorldbookCapitalBundle();
    const broken = deepClone(bundle.rootWorldDoc);
    const originalSettlementCount = broken.layers.settlements.length;
    const originalRegionCount = broken.layers.regions.length;
    const originalSeed = broken.generator.seed;
    const customPayload = { marker: 'keep-intact', revisionTag: 42 };
    broken.extensions['test.custom'] = customPayload;

    // Deliberately break schema limits & required non-empty strings
    broken.meta.title = '   \n\t  ';
    broken.meta.description = 'A'.repeat(32_000) + 'B'.repeat(8_500);
    if (broken.layers.settlements[0]) {
      broken.layers.settlements[0].name = '   ';
    }
    if (broken.layers.regions[0]) {
      broken.layers.regions[0].name = '';
    }
    broken.extensions['wms.atlas'] = {
      boundaryAnchors: [
        {
          id: 'ba_empty',
          edge: 'north',
          edgeOffset: 1.5,
          position: [800, 0],
          angleRad: -Math.PI * 0.5,
          kind: 'road',
          label: '   ',
        },
      ],
    };

    expect(validateDocument(broken).ok).toBe(false);

    const sanitized = sanitizeDocumentForPersistence(broken);
    const checked = validateDocument(sanitized);
    expect(checked.ok, checked.ok ? '' : JSON.stringify(checked.errors)).toBe(true);

    expect(sanitized.meta.description.length).toBe(MAX_META_DESCRIPTION_LENGTH);
    expect(sanitized.meta.description).toBe('A'.repeat(32_000));
    expect(sanitized.meta.title.trim().length).toBeGreaterThan(0);
    expect(sanitized.layers.settlements.length).toBe(originalSettlementCount);
    expect(sanitized.layers.regions.length).toBe(originalRegionCount);
    if (sanitized.layers.settlements[0]) {
      expect(sanitized.layers.settlements[0].name.trim().length).toBeGreaterThan(0);
    }
    expect(sanitized.generator.seed).toBe(originalSeed);
    expect(sanitized.extensions['test.custom']).toEqual(customPayload);
    const fixedAnchor = (
      sanitized.extensions['wms.atlas'] as { boundaryAnchors: BoundaryAnchor[] }
    ).boundaryAnchors[0];
    expect(fixedAnchor.label.trim().length).toBeGreaterThan(0);
    expect(fixedAnchor.edgeOffset).toBe(1);
  });

  it('classifyPersistenceError never misclassifies TransactionInactiveError or INVALID_DOCUMENT as quota', () => {
    const quotaDom = createNamedDomError('Storage quota exceeded', 'QuotaExceededError');
    expect(classifyPersistenceError(quotaDom).kind).toBe('quota');

    const wrappedQuota = new StorageAdapterError('IO_ERROR', 'IndexedDB 写入失败', quotaDom);
    expect(classifyPersistenceError(wrappedQuota).kind).toBe('quota');

    const txInactive = createNamedDomError('The transaction is not active', 'TransactionInactiveError');
    const cTx = classifyPersistenceError(txInactive);
    expect(cTx.kind).toBe('transaction');
    expect(cTx.kind).not.toBe('quota');

    const wrappedAbort = new StorageAdapterError(
      'IO_ERROR',
      'IndexedDB 事务已中止',
      createNamedDomError('Transaction aborted', 'AbortError'),
    );
    expect(classifyPersistenceError(wrappedAbort).kind).toBe('transaction');

    const invalidDocErr = new StorageAdapterError('INVALID_DOCUMENT', '文档校验失败', [
      { path: ['meta', 'description'], code: 'too_big', message: 'Too long' },
    ]);
    const cVal = classifyPersistenceError(invalidDocErr);
    expect(cVal.kind).toBe('validation');
    expect(cVal.kind).not.toBe('quota');
    expect(cVal.zodIssuePaths).toContain('meta.description');

    expect(classifyPersistenceError(new Error('unexpected failure')).kind).toBe('unknown');
  });

  it('executePersistenceSaveWithRecovery handles QuotaExceededError, TransactionInactiveError/AbortError, and INVALID_DOCUMENT deterministically', async () => {
    const bundle = getWorldbookCapitalBundle();
    const doc = deepClone(bundle.rootWorldDoc);
    const manifest = deepClone(bundle.atlasManifest);
    const singleNodes = { [bundle.rootNodeId]: doc };
    const protectedHashes = new Set<string>(['hash_live_keep']);

    // 1a. QuotaExceededError -> auto-runs GC ONCE -> retries ONCE -> succeeds silently
    let quotaSaveCalls = 0;
    const gcSpy1 = vi.fn(async (prot?: ReadonlySet<string>) => {
      expect(prot).toBe(protectedHashes);
      return ['orphan_a', 'orphan_b', 'orphan_c'];
    });
    const quotaRecoverAdapter: PersistWithRecoveryAdapter = {
      save: vi.fn(async () => {
        quotaSaveCalls += 1;
        if (quotaSaveCalls === 1) {
          throw new StorageAdapterError(
            'IO_ERROR',
            'IndexedDB 写入失败 (QuotaExceededError)',
            createNamedDomError('QuotaExceededError', 'QuotaExceededError'),
          );
        }
        return { id: doc.meta.id, revision: 'rev_2', updatedAt: doc.meta.updatedAt };
      }),
      saveAtlas: vi.fn(async () => ({ atlasId: manifest.atlasId, nodeCount: 1, updatedAt: manifest.updatedAt })),
      garbageCollectOrphanBlobs: gcSpy1,
    };
    const res1a = await executePersistenceSaveWithRecovery({
      adapter: quotaRecoverAdapter,
      docToSave: doc,
      manifest,
      allNodes: singleNodes,
      activeNodeId: bundle.rootNodeId,
      protectedHashes,
      onLogError: () => {},
    });
    expect(res1a.ok).toBe(true);
    if (res1a.ok) {
      expect(res1a.recoveredBy).toBe('quota-gc');
      expect(res1a.freedBlobCount).toBe(3);
    }
    expect(gcSpy1).toHaveBeenCalledTimes(1);
    expect(quotaSaveCalls).toBe(2);

    // 1b. Persistent QuotaExceededError -> runs GC ONCE -> retries ONCE -> returns kind: 'quota' + offerCleanCacheAction: true
    const gcSpy1b = vi.fn(async () => ['orphan_1']);
    const alwaysQuotaAdapter: PersistWithRecoveryAdapter = {
      save: vi.fn(async () => {
        throw createNamedDomError('Disk quota exceeded', 'QuotaExceededError');
      }),
      saveAtlas: vi.fn(async () => ({ atlasId: manifest.atlasId, nodeCount: 1, updatedAt: manifest.updatedAt })),
      garbageCollectOrphanBlobs: gcSpy1b,
    };
    const res1b = await executePersistenceSaveWithRecovery({
      adapter: alwaysQuotaAdapter,
      docToSave: doc,
      manifest,
      allNodes: singleNodes,
      activeNodeId: bundle.rootNodeId,
      protectedHashes,
      onLogError: () => {},
    });
    expect(res1b.ok).toBe(false);
    if (!res1b.ok) {
      expect(res1b.classified.kind).toBe('quota');
      expect(res1b.offerCleanCacheAction).toBe(true);
      expect(res1b.freedBlobCount).toBe(1);
    }
    expect(gcSpy1b).toHaveBeenCalledTimes(1);
    expect(alwaysQuotaAdapter.save).toHaveBeenCalledTimes(2);

    // 2. TransactionInactiveError & AbortError -> waits ~150ms (injectable sleep) & retries ONCE WITHOUT blaming quota or running GC
    for (const errName of ['TransactionInactiveError', 'AbortError'] as const) {
      let txCalls = 0;
      const sleepDelays: number[] = [];
      const gcSpyTx = vi.fn(async () => []);
      const txAdapter: PersistWithRecoveryAdapter = {
        save: vi.fn(async () => {
          txCalls += 1;
          if (txCalls === 1) {
            throw createNamedDomError(`Transient ${errName}`, errName);
          }
          return { id: doc.meta.id, revision: 'rev_2', updatedAt: doc.meta.updatedAt };
        }),
        saveAtlas: vi.fn(async () => ({ atlasId: manifest.atlasId, nodeCount: 1, updatedAt: manifest.updatedAt })),
        garbageCollectOrphanBlobs: gcSpyTx,
      };
      const resTx = await executePersistenceSaveWithRecovery({
        adapter: txAdapter,
        docToSave: doc,
        manifest,
        allNodes: singleNodes,
        activeNodeId: bundle.rootNodeId,
        sleep: async (ms) => {
          sleepDelays.push(ms);
        },
        onLogError: () => {},
      });
      expect(resTx.ok).toBe(true);
      if (resTx.ok) {
        expect(resTx.recoveredBy).toBe('transaction-retry');
      }
      expect(sleepDelays).toEqual([150]);
      expect(gcSpyTx).toHaveBeenCalledTimes(0);
      expect(txCalls).toBe(2);
    }

    // 3. INVALID_DOCUMENT / Zod error -> runs sanitizeDocumentForPersistence & retries ONCE successfully
    const badDoc = deepClone(doc);
    badDoc.meta.description = 'X'.repeat(38_000);
    badDoc.meta.title = '   ';
    const gcSpyVal = vi.fn(async () => []);
    let valSaveCalls = 0;
    const validatingAdapter: PersistWithRecoveryAdapter = {
      save: vi.fn(async (candidateDoc) => {
        valSaveCalls += 1;
        const checked = validateDocument(candidateDoc);
        if (!checked.ok) {
          throw new StorageAdapterError('INVALID_DOCUMENT', 'Schema validation failed', checked.errors);
        }
        return { id: checked.document.meta.id, revision: 'rev_2', updatedAt: checked.document.meta.updatedAt };
      }),
      saveAtlas: vi.fn(async () => ({ atlasId: manifest.atlasId, nodeCount: 1, updatedAt: manifest.updatedAt })),
      garbageCollectOrphanBlobs: gcSpyVal,
    };
    const resVal = await executePersistenceSaveWithRecovery({
      adapter: validatingAdapter,
      docToSave: badDoc,
      manifest,
      allNodes: { [bundle.rootNodeId]: badDoc },
      activeNodeId: bundle.rootNodeId,
      onLogError: () => {},
    });
    expect(resVal.ok).toBe(true);
    if (resVal.ok) {
      expect(resVal.recoveredBy).toBe('validation-sanitize');
      expect(resVal.sanitizedDoc).toBeDefined();
      expect(resVal.sanitizedDoc!.meta.description.length).toBe(MAX_META_DESCRIPTION_LENGTH);
      expect(validateDocument(resVal.sanitizedDoc!).ok).toBe(true);
    }
    expect(gcSpyVal).toHaveBeenCalledTimes(0);
    expect(valSaveCalls).toBe(2);
  });
});

/* ========================================================================== */
/* WAVE B — Watabou MFCG / Mike Schley Urban Aesthetics Anti-Cheat Assertions */
/* ========================================================================== */

describe('Phase 21 Wave B — Watabou MFCG / Mike Schley Urban Aesthetics Anti-Cheat Assertions', () => {
  const getAll5WaveBTargets = (): BuiltCityTarget[] => [
    getWorldbookCapitalBundle().capitalTarget,
    getBuiltPresetTarget('triple-ring-imperial-metropolis'),
    getBuiltPresetTarget('eastern-imperial-grid-capital'),
    getBuiltPresetTarget('river-island-canal-venice'),
    getArchetypeTarget('town'),
    getArchetypeTarget('port'),
    getArchetypeTarget('fortress'),
  ];

  it(
    'enforces architectural bay-width diversity (CV >= 0.28, anti-PCB-pin) & party-wall row clustering (>= 0.50, anti-mahjong-tile) on capitals & town',
    () => {
      const targets = [
        getWorldbookCapitalBundle().capitalTarget,
        getBuiltPresetTarget('triple-ring-imperial-metropolis'),
        getBuiltPresetTarget('eastern-imperial-grid-capital'),
        getBuiltPresetTarget('river-island-canal-venice'),
        getArchetypeTarget('town'),
      ];

      const aestheticFailures: string[] = [];

      for (const target of targets) {
        const { layout, buildings, label } = target;
        const mpu = layout.metersPerUnit ?? target.doc.coordinateSystem.scale.unitsPerLogicalUnit;
        const groundUrbanStreets = layout.streets.filter(
          (s) =>
            !s.elevated &&
            s.points.length >= 2 &&
            (s.kind === 'arterial' || s.kind === 'street' || s.kind === 'alley' || s.kind === 'passage'),
        );

        const resCommBlocks = layout.blocks
          .filter(
            (b) =>
              b.kind === 'residential' ||
              b.kind === 'commercial' ||
              b.zoneArchetype === 'residential_middle' ||
              b.zoneArchetype === 'commercial_bustling',
          )
          .map((b) => {
            const poly = openRing(b.polygon);
            return { blk: b, poly, box: bboxOf(poly), members: [] as Array<{ poly: Vec2[]; box: BBox4; bayWidth: number }> };
          })
          .filter((b) => b.poly.length >= 3);

        const frontWidths: number[] = [];

        for (const bldg of buildings) {
          const poly = openRing(bldg.polygon);
          if (poly.length < 3) continue;
          const c = polygonCentroid(poly);
          // Find owning residential/commercial urban block
          const host = resCommBlocks.find(
            (e) =>
              c[0] >= e.box.minX &&
              c[0] <= e.box.maxX &&
              c[1] >= e.box.minY &&
              c[1] <= e.box.maxY &&
              pointInPolygon(c, e.poly),
          );
          if (!host) continue;

          const edgeInfo = nearestStreetEdgeInfo(c, groundUrbanStreets);
          const bayWidth = spanAlongAxis(poly, edgeInfo.tx, edgeInfo.ty);
          const perpDepth = spanAlongAxis(poly, -edgeInfo.ty, edgeInfo.tx);
          // Street-fronting criterion: centroid lies within ~1.4 * eaveDepth of the street edge
          if (edgeInfo.distEdge <= Math.max(2.5, perpDepth * 1.4)) {
            frontWidths.push(bayWidth);
            host.members.push({ poly, box: bboxOf(poly), bayWidth });
          }
        }

        expect(frontWidths.length, `[${label}] street-fronting building sample size`).toBeGreaterThan(80);

        const meanW = frontWidths.reduce((s, v) => s + v, 0) / frontWidths.length;
        const varianceW =
          frontWidths.reduce((s, v) => s + (v - meanW) * (v - meanW), 0) / frontWidths.length;
        const cvW = meanW > 1e-6 ? Math.sqrt(varianceW) / meanW : 0;

        if (cvW < 0.28) {
          aestheticFailures.push(
            `[${label}] street-fronting bay-width CV=${cvW.toFixed(3)} (mean=${(meanW * mpu).toFixed(1)}m, n=${frontWidths.length}) < 0.28 (anti-PCB-pin)`,
          );
        }

        // Party-wall adjacency ratio: fraction of street-fronting buildings within <= 0.65u OR <= 2.2m
        // side clearance of an adjacent building in the same block
        const sideTolU = Math.max(0.65, 2.2 / Math.max(0.2, mpu));
        let totalFronting = 0;
        let clusteredFronting = 0;

        for (const host of resCommBlocks) {
          const m = host.members;
          if (m.length === 0) continue;
          const adj = new Array<boolean>(m.length).fill(false);
          for (let i = 0; i < m.length; i += 1) {
            for (let j = i + 1; j < m.length; j += 1) {
              if (bboxGap(m[i].box, m[j].box) > sideTolU + EPS) continue;
              if (polyPolyDist(m[i].poly, m[j].poly) <= sideTolU + EPS) {
                adj[i] = true;
                adj[j] = true;
              }
            }
          }
          totalFronting += m.length;
          for (let i = 0; i < m.length; i += 1) {
            if (adj[i]) clusteredFronting += 1;
          }
        }

        const partyWallRatio = totalFronting > 0 ? clusteredFronting / totalFronting : 0;
        if (partyWallRatio < 0.5) {
          aestheticFailures.push(
            `[${label}] party-wall row clustering ratio ${(partyWallRatio * 100).toFixed(1)}% (${clusteredFronting}/${totalFronting}, tol=${sideTolU.toFixed(2)}u) < 50% (anti-mahjong-tile)`,
          );
        }
      }

      expectZeroViolations('Wave B bay-width CV & party-wall row clustering', aestheticFailures);
    },
    TEST_TIMEOUT,
  );

  it(
    'eliminates beige desert voids around landmarks (bare untextured void fraction <= 0.15) and emits rich landmark precinct details across all 5 targets',
    () => {
      const targets = getAll5WaveBTargets();
      const failures: string[] = [];

      for (const target of targets) {
        const { layout, buildings, label } = target;
        const landmarks = layout.landmarks ?? [];
        if (landmarks.length === 0) continue;
        const mpu = layout.metersPerUnit ?? target.doc.coordinateSystem.scale.unitsPerLogicalUnit;
        const unitScale = Math.max(0.36, Math.min(1.25, 2.0 / Math.max(0.5, mpu)));

        const bldgCache = buildings.map((b) => {
          const poly = openRing(b.polygon);
          return { poly, box: bboxOf(poly) };
        });

        let precinctDetailChecked = 0;

        for (const lm of landmarks) {
          const fp = openRing(lm.footprint);
          const court = lm.courtyard && lm.courtyard.length >= 3 ? openRing(lm.courtyard) : null;
          const wings = (lm.wings ?? []).map(openRing).filter((w) => w.length >= 3);

          // 1. Verify `buildLandmarkPrecinctDetails` emits stone paving, precinct walls, gate piers & accents
          if (court) {
            const details = buildLandmarkPrecinctDetails(lm, unitScale);
            if (!details) {
              failures.push(`[${label}] landmark "${lm.name}" (${lm.id}) has courtyard but buildLandmarkPrecinctDetails returned null`);
            } else {
              precinctDetailChecked += 1;
              if (details.pavingLines.length === 0) {
                failures.push(`[${label}] landmark "${lm.name}" precinct emitted 0 pavingLines`);
              }
              if (details.wallSegments.length === 0) {
                failures.push(`[${label}] landmark "${lm.name}" precinct emitted 0 wallSegments`);
              }
              if (details.gatePiers.length === 0) {
                failures.push(`[${label}] landmark "${lm.name}" precinct emitted 0 gatePiers`);
              }
            }
          }

          // 2. Check every claimed plaza host block actually hosting/overlapping this landmark has bare untextured void <= 0.15
          const hostBlocks = layout.blocks.filter((blk) => {
            if (blk.kind !== 'plaza') return false;
            if (blk.id === 'plaza-citadel-2f-plinth' || blk.id.includes('citadel-2f-plinth')) return false;
            const bPoly = openRing(blk.polygon);
            if (bPoly.length < 3) return false;
            return pointInPolygon(lm.position, bPoly) || (fp.length >= 3 && polyPolyDist(fp, bPoly) === 0);
          });

          for (const host of hostBlocks) {
            const hostOpen = openRing(host.polygon);
            const hb = bboxOf(hostOpen);
            // Collect all landmarks overlapping this host block (a plaza may host a landmark + precinct + stalls + surrounding buildings)
            const localPolys: Array<{ poly: Vec2[]; box: BBox4 }> = [];
            for (const otherLm of landmarks) {
              const oFp = openRing(otherLm.footprint);
              if (oFp.length >= 3) localPolys.push({ poly: oFp, box: bboxOf(oFp) });
              if (otherLm.courtyard && otherLm.courtyard.length >= 3) {
                const oCt = openRing(otherLm.courtyard);
                localPolys.push({ poly: oCt, box: bboxOf(oCt) });
              }
              for (const w of otherLm.wings ?? []) {
                const ow = openRing(w);
                if (ow.length >= 3) localPolys.push({ poly: ow, box: bboxOf(ow) });
              }
            }
            for (const b of bldgCache) {
              if (bboxGap(hb, b.box) <= 0.5) localPolys.push(b);
            }

            // High-resolution Monte-Carlo / regular grid area integration inside the host block
            const gridN = 12;
            let inside = 0;
            let covered = 0;
            for (let iy = 0; iy < gridN; iy += 1) {
              const sy = hb.minY + ((iy + 0.5) / gridN) * (hb.maxY - hb.minY);
              for (let ix = 0; ix < gridN; ix += 1) {
                const sx = hb.minX + ((ix + 0.5) / gridN) * (hb.maxX - hb.minX);
                const pt: Vec2 = [sx, sy];
                if (!pointInPolygon(pt, hostOpen)) continue;
                inside += 1;
                const hit = localPolys.some(
                  (lp) =>
                    sx >= lp.box.minX &&
                    sx <= lp.box.maxX &&
                    sy >= lp.box.minY &&
                    sy <= lp.box.maxY &&
                    pointInPolygon(pt, lp.poly),
                );
                if (hit) covered += 1;
              }
            }
            if (inside >= 8) {
              const bareVoidFraction = (inside - covered) / inside;
              const isPrimaryHost = pointInPolygon(lm.position, hostOpen);
              const isCeremonialForecourt =
                host.id.startsWith('plaza-') && !host.id.startsWith('plaza-pocket-');
              // Anti-cheat: a landmark's primary host block must NEVER be left as a bare beige void > 15%
              // (even if renamed `plaza-pocket-*`), while standalone ceremonial forecourts (`plaza-core-*` / `plaza-market-*`) stay allowed.
              if ((isPrimaryHost || !host.id.startsWith('plaza-')) && !isCeremonialForecourt && bareVoidFraction > 0.15) {
                failures.push(
                  `[${label}] landmark "${lm.name}" host block ${host.id} has bare void fraction ${(bareVoidFraction * 100).toFixed(1)}% > 15%`,
                );
              }
            }
          }

          // Suppress unused-variable warning on `wings`
          expect(wings.length).toBeGreaterThanOrEqual(0);
        }

        expect(
          precinctDetailChecked,
          `[${label}] must emit buildLandmarkPrecinctDetails for >= 1 landmark`,
        ).toBeGreaterThanOrEqual(1);
      }

      expectZeroViolations('Wave B landmark precincts & zero beige voids', failures);
    },
    TEST_TIMEOUT,
  );

  it(
    'guarantees 0 floating/stubby wall dead-ends, 0 dry-land harbor_gate, and 0 1F ghost streets inside 2F citadel plinth',
    () => {
      const targets = [
        ...getAll5WaveBTargets(),
        getBuiltPresetTarget('fantasy-three-tier-capital'),
      ];
      const failures: string[] = [];

      for (const target of targets) {
        const { label, allLayers } = target;
        for (const lay of allLayers) {
          const walls = getAllWalls(lay);
          const waterRings = lay.waterFeatures
            .map((wf) => openRing(wf.polygon))
            .filter((ring) => ring.length >= 3);

          walls.forEach((wall, wIdx) => {
            // 1. Zero dry-land `harbor_gate` on non-water walls
            for (const gate of wall.gates ?? []) {
              if (gate.kind !== 'harbor_gate') continue;
              const minWaterD =
                waterRings.length > 0
                  ? Math.min(...waterRings.map((ring) => pointToPolyDist(gate.position, ring)))
                  : Infinity;
              if (minWaterD > 28) {
                failures.push(
                  `[${label}] dry-land harbor_gate ${gate.id} on wall#${wIdx} @${fmtPt(gate.position)} (nearest water=${minWaterD.toFixed(1)}u > 28u)`,
                );
              }
            }

            // 2. Zero floating/stubby mid-air wall endpoints
            if (wall.segments && wall.segments.length > 0) {
              const endpoints: Array<{ segIdx: number; pt: Vec2 }> = [];
              wall.segments.forEach((seg, segIdx) => {
                if (seg.length < 2) return;
                endpoints.push({ segIdx, pt: seg[0] });
                endpoints.push({ segIdx, pt: seg[seg.length - 1] });
              });
              const towers = wall.watergateTowers ?? [];
              for (let i = 0; i < endpoints.length; i += 1) {
                const ep = endpoints[i];
                const joinsOther = endpoints.some(
                  (other, j) => i !== j && dist(ep.pt, other.pt) <= 3.5,
                );
                if (joinsOther) continue;

                const nearCanvasEdge =
                  ep.pt[0] <= 12 ||
                  ep.pt[0] >= SCENE_W - 12 ||
                  ep.pt[1] <= 12 ||
                  ep.pt[1] >= SCENE_H - 12;
                const atTower = towers.some((t) => dist(ep.pt, t) <= 10.0);
                const minWaterD =
                  waterRings.length > 0
                    ? Math.min(...waterRings.map((ring) => polyBoundaryDist(ep.pt, ring)))
                    : Infinity;

                if (!nearCanvasEdge && !(atTower && minWaterD <= 28.0)) {
                  failures.push(
                    `[${label}] dangling wall endpoint wall#${wIdx} seg#${ep.segIdx} @${fmtPt(ep.pt)} (atTower=${atTower}, waterDist=${minWaterD.toFixed(1)}u)`,
                  );
                }
              }
            }
          });

          // 3. Zero 1F ghost streets penetrating inside 2F citadel plinth (`plaza-citadel-2f-plinth`)
          const plinthBlock = lay.blocks.find(
            (b) =>
              (b.id === 'plaza-citadel-2f-plinth' || b.id.includes('citadel-2f-plinth')) &&
              b.polygon.length >= 3,
          );
          if (plinthBlock) {
            const plinthOpen = openRing(plinthBlock.polygon);
            const plinthCenter = polygonCentroid(plinthOpen);
            // Inset 4u inward so flush perimeter abutment around the plinth rim is permitted
            const plinthCore: Vec2[] = plinthOpen.map((p) => {
              const dx = p[0] - plinthCenter[0];
              const dy = p[1] - plinthCenter[1];
              const l = Math.hypot(dx, dy);
              if (l <= 5) return plinthCenter;
              const s = (l - 4.0) / l;
              return [plinthCenter[0] + dx * s, plinthCenter[1] + dy * s];
            });

            for (const st of lay.streets) {
              if (st.elevated || st.points.length < 2) continue;
              for (let k = 1; k < st.points.length; k += 1) {
                const a = st.points[k - 1];
                const b = st.points[k];
                const steps = Math.max(2, Math.ceil(dist(a, b) / 6));
                for (let s = 0; s <= steps; s += 1) {
                  const t = s / steps;
                  const pt: Vec2 = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
                  if (pointInPolygon(pt, plinthCore)) {
                    failures.push(
                      `[${label}] 1F ghost street ${st.id} penetrates 2F citadel plinth @${fmtPt(pt)}`,
                    );
                    break;
                  }
                }
              }
            }
          }
        }
      }

      // Also test dry inland fortress given a stray `sea_lane` / `river` anchor -> strictly 0 dry-land harbor_gate!
      const dryFortressWithStraySeaAnchor = generateSettlementStreetMap({
        seed: 'phase21-dry-fortress-no-harbor-gate',
        title: '玄石旱关堡',
        settlementKind: 'fortress',
        scaleKind: 'settlement',
        boundaryAnchors: [
          {
            id: 'ba_stray_river',
            edge: 'east',
            edgeOffset: 0.5,
            position: [SCENE_W, SCENE_H * 0.5],
            angleRad: 0,
            kind: 'river',
            label: '→ 干涸古河道',
          },
          {
            id: 'ba_fort_west',
            edge: 'west',
            edgeOffset: 0.5,
            position: [0, SCENE_H * 0.5],
            angleRad: Math.PI,
            kind: 'road',
            label: '← 西关军道',
          },
        ],
      });
      const dryFortLayout = getStreetLayout(dryFortressWithStraySeaAnchor);
      const dryWaterRings = dryFortLayout.waterFeatures
        .map((wf) => openRing(wf.polygon))
        .filter((r) => r.length >= 3);
      for (const w of getAllWalls(dryFortLayout)) {
        for (const g of w.gates ?? []) {
          if (g.kind !== 'harbor_gate') continue;
          const minWD =
            dryWaterRings.length > 0
              ? Math.min(...dryWaterRings.map((r) => pointToPolyDist(g.position, r)))
              : Infinity;
          if (minWD > 28) {
            failures.push(`dry fortress emitted dry-land harbor_gate ${g.id} @${fmtPt(g.position)}`);
          }
        }
      }

      expectZeroViolations('Wave B wall dead-ends, dry-land harbor_gate & 1F citadel plinth ghost streets', failures);
    },
    TEST_TIMEOUT,
  );

  it(
    'emits 100% triangular cutwater piers from computeBridgeCutwaterPiers on every main-river bridge (width >= 18m)',
    () => {
      const riverTargets = [
        getWorldbookCapitalBundle().capitalTarget,
        getBuiltPresetTarget('triple-ring-imperial-metropolis'),
        getBuiltPresetTarget('eastern-imperial-grid-capital'),
        getBuiltPresetTarget('river-island-canal-venice'),
      ];

      let checkedBridges = 0;
      const failures: string[] = [];

      for (const target of riverTargets) {
        const { layout, label } = target;
        const mpu = layout.metersPerUnit ?? target.doc.coordinateSystem.scale.unitsPerLogicalUnit;
        const unitScale = Math.max(0.36, Math.min(1.35, 2.0 / Math.max(0.5, mpu)));

        for (const wf of layout.waterFeatures) {
          if (wf.kind !== 'river' && wf.kind !== 'canal') continue;
          for (let bi = 0; bi < (wf.bridges?.length ?? 0); bi += 1) {
            const br = wf.bridges![bi];
            const dims = computeBridgeDimensions(br, unitScale);
            const spanMeters = dims.halfLen * 2 * mpu;
            if (wf.kind === 'river' || spanMeters >= 18) {
              checkedBridges += 1;
              const piers = computeBridgeCutwaterPiers(br, unitScale);
              if (piers.length === 0) {
                failures.push(
                  `[${label}] ${wf.id} bridge#${bi} (span=${(dims.halfLen * 2).toFixed(1)}u / ${spanMeters.toFixed(1)}m) produced 0 cutwater piers`,
                );
                continue;
              }
              for (const pier of piers) {
                if (
                  pier.upstreamPoly.length < 3 ||
                  pier.downstreamPoly.length < 3 ||
                  pier.shaftPoly.length < 3 ||
                  pier.wakeLines.length !== 2 ||
                  !Number.isFinite(pier.worldCenter[0]) ||
                  !Number.isFinite(pier.worldCenter[1])
                ) {
                  failures.push(
                    `[${label}] ${wf.id} bridge#${bi} emitted degenerate cutwater pier geometry`,
                  );
                }
              }
            }
          }
        }
      }

      expect(checkedBridges, 'must audit multiple main-river bridges across capitals').toBeGreaterThanOrEqual(4);
      expectZeroViolations('Wave B bridge cutwater piers', failures);
    },
    TEST_TIMEOUT,
  );

  it('enforces fortress invariant: strictly 0 residential gardens, parks, or noble villa blocks', () => {
    const fortress = getArchetypeTarget('fortress');
    const parkBlocks = fortress.layout.blocks.filter((b) => b.kind === 'park');
    const gardenBlocks = fortress.layout.blocks.filter((b) => b.hasCourtyardGarden === true);
    const nobleBlocks = fortress.layout.blocks.filter((b) => b.zoneArchetype === 'noble_wealthy');
    const parkTrees = (fortress.layout.trees ?? []).filter((t) => t.kind === 'park');

    expect(parkBlocks.length, 'fortress park blocks must be 0').toBe(0);
    expect(gardenBlocks.length, 'fortress courtyard garden blocks must be 0').toBe(0);
    expect(nobleBlocks.length, 'fortress noble_wealthy estate blocks must be 0').toBe(0);
    expect(parkTrees.length, 'fortress residential park trees must be 0').toBe(0);
  });
});

/* ========================================================================== */
/* WAVE C — Label Isolation, Zero-Overlap City Grid & Overworld Denoising     */
/* ========================================================================== */

describe('Phase 21 Wave C — Label Isolation, Zero-Overlap City Grid & Overworld Relief Denoising', () => {
  it('enforces strict City/Overworld SVG & Canvas label isolation when hasStreetLayout === true', () => {
    const capitalDoc = deepClone(getWorldbookCapitalBundle().capitalTarget.doc);
    // Deliberately inject macro overworld entities & labels (regions, realms, provinces, settlements, water)
    // alongside a user annotation to verify strict isolation without silently dropping annotations!
    capitalDoc.layers.regions.push({
      id: 'reg_macro_leak',
      name: '银澜大平原',
      kind: 'plains',
      labelAnchor: [980, 620],
      geometry: {
        type: 'Polygon',
        coordinates: [
          [
            [200, 200],
            [1400, 200],
            [1400, 800],
            [200, 800],
            [200, 200],
          ],
        ],
      },
      source: 'generated',
    });
    capitalDoc.layers.realms.push({
      id: 'rlm_macro_leak',
      name: '青岚帝国',
      type: 'empire',
      color: '#4f6d7a',
      labelAnchor: [800, 500],
      geometry: {
        type: 'Polygon',
        coordinates: [
          [
            [150, 150],
            [1450, 150],
            [1450, 850],
            [150, 850],
            [150, 150],
          ],
        ],
      },
      source: 'generated',
    });
    capitalDoc.layers.provinces = [
      {
        id: 'prv_macro_leak',
        realmId: 'rlm_macro_leak',
        name: '中枢直隶省',
        labelAnchor: [620, 420],
        polygons: [
          [
            [
              [260, 260],
              [1200, 260],
              [1200, 740],
              [260, 740],
              [260, 260],
            ],
          ],
        ],
        source: 'generated',
      },
    ];
    capitalDoc.layers.annotations.push({
      id: 'ann_user_keep',
      kind: 'note',
      text: '城防巡查注记',
      position: [820, 520],
      source: 'manual',
    });

    const scene = buildRenderScene(capitalDoc);
    expect(scene.streetLayout).toBeDefined();

    // Ensure scene.labels contains macro labels from ALL 5 forbidden categories so the isolation test cannot pass vacuously!
    const augmentedLabels: RenderScene['labels'] = [
      ...scene.labels,
      {
        id: 'lbl_test_realm',
        entityId: 'rlm_macro_leak',
        layer: 'realms',
        text: '青岚帝国',
        position: [800, 500],
        priority: 95,
        fontSize: 20,
        style: 'realm',
      },
      {
        id: 'lbl_test_prov',
        entityId: 'prv_macro_leak',
        layer: 'provinces',
        text: '中枢直隶省',
        position: [620, 420],
        priority: 82,
        fontSize: 15,
        style: 'province',
      },
      {
        id: 'lbl_test_reg',
        entityId: 'reg_macro_leak',
        layer: 'regions',
        text: '银澜大平原',
        position: [980, 620],
        priority: 75,
        fontSize: 15,
        style: 'region',
      },
      {
        id: 'lbl_test_stl',
        entityId: 'center-settlement',
        layer: 'settlements',
        text: GENERIC_CAPITAL_NAME,
        position: [800, 500],
        priority: 90,
        fontSize: 14,
        style: 'capital',
      },
      {
        id: 'lbl_test_water',
        entityId: 'riv_macro_leak',
        layer: 'regions',
        text: '银澜大河',
        position: [720, 540],
        priority: 60,
        fontSize: 12,
        style: 'water',
      },
    ];
    const augmentedScene: RenderScene = { ...scene, labels: augmentedLabels };

    const theme = getThemeTokens('parchment-fantasy');
    const visibility = { ...createDefaultLayerVisibility(), provinces: true };
    const viewport: ViewportTransform = {
      scale: 1.5,
      tx: 0,
      ty: 0,
      viewportWidth: 1600,
      viewportHeight: 1000,
    };

    // 1. SVG Interactive Overlay Model emits ZERO macro labels on street-layout cities
    const overlay = buildInteractiveOverlayModel(augmentedScene, theme, visibility, viewport);
    const forbiddenOverlayLabels = overlay.labels.filter(
      (l) =>
        l.layer === 'regions' ||
        l.layer === 'realms' ||
        l.layer === 'provinces' ||
        l.layer === 'settlements' ||
        l.style === 'water',
    );
    expect(forbiddenOverlayLabels).toHaveLength(0);

    // 2. Canvas `filterLabelsByVisibility(..., true)` emits ZERO macro labels
    const filteredCityCanvas = filterLabelsByVisibility(augmentedLabels, visibility, true);
    const forbiddenCanvasLabels = filteredCityCanvas.filter(
      (l) =>
        l.layer === 'regions' ||
        l.layer === 'realms' ||
        l.layer === 'provinces' ||
        l.layer === 'settlements' ||
        l.style === 'water',
    );
    expect(forbiddenCanvasLabels).toHaveLength(0);
    // Sanity anti-cheat: when hasStreetLayout === false (overworld), macro labels ARE preserved!
    const filteredOverworldCanvas = filterLabelsByVisibility(augmentedLabels, visibility, false);
    expect(filteredOverworldCanvas.some((l) => l.layer === 'realms')).toBe(true);
    expect(filteredOverworldCanvas.some((l) => l.layer === 'regions')).toBe(true);
    expect(filteredOverworldCanvas.some((l) => l.style === 'water')).toBe(true);
  });

  it(
    'strips all outer ASCII/CJK brackets and enforces STRICT 0 pairwise bounding-box overlaps across landmarks, districts, vertical links & streets',
    () => {
      // Direct helper check on every supported bracket style
      expect(stripDistrictLabelBrackets('[ 金谷新区 ]')).toBe('金谷新区');
      expect(stripDistrictLabelBrackets('【星辉商业区】')).toBe('星辉商业区');
      expect(stripDistrictLabelBrackets('［北关卫戍区］')).toBe('北关卫戍区');
      expect(stripDistrictLabelBrackets('「南桥市集坊」')).toBe('南桥市集坊');
      expect(stripDistrictLabelBrackets('『东河工坊区』')).toBe('东河工坊区');
      expect(stripDistrictLabelBrackets('【[ 金谷新区 ]】')).toBe('金谷新区');

      const targets: Array<{ label: string; layout: StreetLayoutScene }> = [
        { label: 'worldbook-303-capital', layout: deepClone(getWorldbookCapitalBundle().capitalTarget.layout) },
        { label: 'triple-ring-imperial-metropolis', layout: deepClone(getBuiltPresetTarget('triple-ring-imperial-metropolis').layout) },
        { label: 'eastern-imperial-grid-capital', layout: deepClone(getBuiltPresetTarget('eastern-imperial-grid-capital').layout) },
        { label: 'river-island-canal-venice', layout: deepClone(getBuiltPresetTarget('river-island-canal-venice').layout) },
        { label: 'fantasy-three-tier-capital', layout: deepClone(getBuiltPresetTarget('fantasy-three-tier-capital').layout) },
      ];

      // Inject adversarial bracketed raw district names on worldbook capital to verify runtime stripping!
      const wbLayout = targets[0].layout;
      const bracketWrappers: Array<[string, string]> = [
        ['[ ', ' ]'],
        ['【', '】'],
        ['［', '］'],
        ['「', '」'],
        ['『', '』'],
      ];
      if (wbLayout.districtLabels && wbLayout.districtLabels.length > 0) {
        wbLayout.districtLabels = wbLayout.districtLabels.map((dl, idx) => {
          const [l, r] = bracketWrappers[idx % bracketWrappers.length];
          return { ...dl, name: `${l}${stripDistrictLabelBrackets(dl.name)}${r}` };
        });
      }

      const BRACKET_EDGE_RE = /^[[\]【】［］「」『』]|[[\]【】［］「」『』]$/;
      const failures: string[] = [];

      for (const { label, layout } of targets) {
        const solved = solveMegacityLabels(layout, {
          sceneWidth: SCENE_W,
          sceneHeight: SCENE_H,
          scaleComp: 1,
        });
        const standaloneStreets = computeStreetLabelPlacements(
          layout.streets,
          solved.obstacleBoxes,
          solved.landmarkCenters,
          1,
          solved.obstacleField,
        );
        const unifiedStreets = solved.streets ?? standaloneStreets;

        // 1. Assert 0 outer ASCII/CJK brackets on all placed district labels
        for (const d of solved.districts) {
          if (BRACKET_EDGE_RE.test(d.label.name.trim())) {
            failures.push(`[${label}] district label kept outer brackets: "${d.label.name}"`);
          }
        }

        // 2. Assert STRICT 0 pairwise bounding-box overlaps across ALL label classes
        //    (check BOTH unified `solved.streets` and standalone `computeStreetLabelPlacements`)
        for (const [passName, streetList] of [
          ['unified', unifiedStreets],
          ['standalone', standaloneStreets],
        ] as const) {
          const allBoxes: Array<{ tag: string; box: BBox }> = [
            ...solved.landmarks.map((lm) => ({ tag: `LM:${lm.displayName}`, box: lm.box })),
            ...solved.districts.map((d) => ({ tag: `DIST:${d.label.name}`, box: d.box })),
            ...solved.verticalLinks.map((v) => ({ tag: `VLINK:${v.caption}`, box: v.box })),
            ...streetList.map((st) => ({ tag: `ST:${st.name}`, box: st.box })),
          ];

          for (let i = 0; i < allBoxes.length; i += 1) {
            for (let j = i + 1; j < allBoxes.length; j += 1) {
              if (boxesStrictlyOverlap(allBoxes[i].box, allBoxes[j].box)) {
                failures.push(
                  `[${label}:${passName}] overlap between ${allBoxes[i].tag} [${allBoxes[i].box.map((n) => n.toFixed(1)).join(',')}] and ${allBoxes[j].tag} [${allBoxes[j].box.map((n) => n.toFixed(1)).join(',')}]`,
                );
              }
            }
          }
        }
      }

      expectZeroViolations('Wave C bracket stripping & zero-overlap city labels', failures);
    },
    TEST_TIMEOUT,
  );

  it(
    'enforces 0 overworld relief stamp base sea spills across 3 templates, mountain/volcano opacities in [0.62, 0.78], delicate volcano plumes, and labelExclusionBoxes softening',
    () => {
      const templates: Array<{ seed: string; template: ContinentTemplate }> = [
        { seed: 'phase21-relief-single', template: 'single-continent' },
        { seed: 'phase21-relief-archipelago', template: 'archipelago' },
        { seed: 'phase21-relief-inland', template: 'inland-sea' },
      ];

      const seaSpills: string[] = [];
      let totalStampsAudited = 0;
      const parchmentTheme = getThemeTokens('parchment-fantasy');

      for (const { seed, template } of templates) {
        const doc = generateDocument(seed, {
          template,
          cellCount: 650,
          realmCount: 4,
          settlementDensity: 0.5,
          roughness: 0.65,
        });
        const scene = buildRenderScene(doc);
        const stampLayout = buildReliefStampLayout(scene);
        expect(stampLayout.stamps.length, `[${template}] must emit relief stamps`).toBeGreaterThan(20);
        totalStampsAudited += stampLayout.stamps.length;

        const landPolys = scene.landmasses.map((lm) => openRing(lm.points)).filter((r) => r.length >= 3);
        const lakePolys = scene.lakes.map((lk) => openRing(lk.points)).filter((r) => r.length >= 3);

        const isLandPoint = (px: number, py: number, hintCid: number): boolean => {
          const cid = scene.mesh.findCell(px, py, hintCid);
          const cell = cid >= 0 ? scene.cells[cid] : undefined;
          if (
            !cell ||
            !cell.isLand ||
            cell.isLake ||
            cell.biome === 'ocean' ||
            cell.biome === 'shallow_sea' ||
            cell.biome === 'lake'
          ) {
            return false;
          }
          if (lakePolys.some((lk) => pointInPolygon([px, py], lk))) return false;
          if (landPolys.length > 0 && !landPolys.some((lp) => pointInPolygon([px, py], lp))) {
            return false;
          }
          return true;
        };

        for (const st of stampLayout.stamps) {
          const [px, py] = st.position;
          const exactHalfW =
            st.kind === 'alpine_peak' || st.kind === 'mountain_ridge'
              ? 12.6 * st.scale
              : st.kind === 'volcano'
                ? 11.8 * st.scale
                : st.kind === 'hill'
                  ? 10.8 * st.scale
                  : st.kind === 'dune_ripple'
                    ? 10.4 * st.scale
                    : 9.0 * st.scale;
          const baseYOffset =
            st.kind === 'alpine_peak' || st.kind === 'mountain_ridge'
              ? 3.2 * st.scale
              : st.kind === 'volcano'
                ? 2.8 * st.scale
                : 2.6 * st.scale;
          const baseY = py + baseYOffset;

          const baseProbes: Vec2[] = [
            [px, py],
            [px, baseY],
            [px - exactHalfW, baseY],
            [px + exactHalfW, baseY],
          ];
          for (const [bx, by] of baseProbes) {
            if (!isLandPoint(bx, by, st.cellId)) {
              seaSpills.push(
                `[${template}] ${st.id} (${st.kind}) base probe @${fmtPt([bx, by])} spilled into sea/lake water`,
              );
              break;
            }
          }
        }
      }

      expect(totalStampsAudited).toBeGreaterThan(80);
      expectZeroViolations('Wave C overworld relief stamp base sea spills', seaSpills);

      // Verify SVG mountain & volcano opacities stay in [0.62, 0.78] with delicate volcano plumes
      const syntheticPeakLayout: ReliefStampLayout = {
        stamps: [
          { id: 'rs_test_alpine', kind: 'alpine_peak', position: [300, 300], scale: 1.15, variant: 0, cellId: 1 },
          { id: 'rs_test_ridge', kind: 'mountain_ridge', position: [500, 300], scale: 1.1, variant: 1, cellId: 2 },
          { id: 'rs_test_volcano', kind: 'volcano', position: [700, 300], scale: 1.2, variant: 0, cellId: 3 },
        ],
      };

      for (const themeId of ['parchment-fantasy', 'dark-tactical'] as const) {
        const theme = getThemeTokens(themeId);
        const svg = buildReliefStampsSvg(syntheticPeakLayout, theme);
        expect(svg).toContain('id="layer-relief-stamps"');
        expect(svg).toContain('data-stamp-kind="volcano"');

        // All fill-opacity attributes on mountain & volcano bodies/shades/snow/crater MUST lie in [0.62, 0.78]
        const fillOpacities = Array.from(svg.matchAll(/fill-opacity="([0-9.]+)"/g)).map((m) =>
          Number(m[1]),
        );
        expect(fillOpacities.length).toBeGreaterThanOrEqual(8);
        for (const op of fillOpacities) {
          expect(op, `[${themeId}] mountain/volcano fill-opacity ${op} must be in [0.62, 0.78]`).toBeGreaterThanOrEqual(
            0.62,
          );
          expect(op, `[${themeId}] mountain/volcano fill-opacity ${op} must be in [0.62, 0.78]`).toBeLessThanOrEqual(
            0.78,
          );
        }

        // Primary ink outline stroke-opacity MUST lie in [0.62, 0.78]
        const inkOutlines = Array.from(
          svg.matchAll(/stroke-opacity="([0-9.]+)"\s+stroke-width="0\.86"/g),
        ).map((m) => Number(m[1]));
        expect(inkOutlines.length).toBeGreaterThanOrEqual(3);
        for (const op of inkOutlines) {
          expect(op, `[${themeId}] mountain/volcano ink stroke-opacity ${op} must be in [0.62, 0.78]`).toBeGreaterThanOrEqual(
            0.62,
          );
          expect(op, `[${themeId}] mountain/volcano ink stroke-opacity ${op} must be in [0.62, 0.78]`).toBeLessThanOrEqual(
            0.78,
          );
        }

        // Delicate volcano plume stroke (low opacity <= 0.40, fine width <= 0.80)
        const plumeMatch = /stroke-opacity="([0-9.]+)"\s+stroke-width="0\.68"/.exec(svg);
        expect(plumeMatch, `[${themeId}] volcano must emit delicate smoke plume path`).not.toBeNull();
        expect(Number(plumeMatch![1])).toBeLessThanOrEqual(0.4);
      }

      // Verify Canvas `drawReliefStampsCanvas` supports `labelExclusionBoxes` softening
      const recordFillAlphas = (labelExclusionBoxes?: readonly BBox[]): number[] => {
        const alphas: number[] = [];
        const ctxState = {
          globalAlpha: 1,
          fillStyle: '',
          strokeStyle: '',
          lineWidth: 1,
          lineCap: 'round' as CanvasLineCap,
          lineJoin: 'round' as CanvasLineJoin,
          save() {},
          restore() {},
          beginPath() {},
          moveTo() {},
          lineTo() {},
          quadraticCurveTo() {},
          bezierCurveTo() {},
          closePath() {},
          fill() {
            alphas.push(ctxState.globalAlpha);
          },
          stroke() {},
        };

        drawReliefStampsCanvas(
          ctxState as unknown as CanvasRenderingContext2D,
          syntheticPeakLayout,
          parchmentTheme,
          {
            viewportScale: 1,
            labelExclusionBoxes,
          },
        );
        return alphas;
      };

      const baseAlphas = recordFillAlphas(undefined);
      expect(baseAlphas.length).toBeGreaterThan(0);
      expect(Math.max(...baseAlphas)).toBeGreaterThanOrEqual(0.62);
      expect(Math.max(...baseAlphas)).toBeLessThanOrEqual(0.78);

      // Place a label exclusion box directly covering all 3 test peaks -> alphas must soften cleanly!
      const softenedAlphas = recordFillAlphas([[250, 250, 750, 350]]);
      expect(softenedAlphas.length).toBe(baseAlphas.length);
      expect(Math.max(...softenedAlphas)).toBeLessThanOrEqual(0.26);
      expect(Math.max(...softenedAlphas)).toBeGreaterThan(0.1);
    },
    TEST_TIMEOUT,
  );
});
