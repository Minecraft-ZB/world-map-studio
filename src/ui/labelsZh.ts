/**
 * World Map Studio — Clean Chinese Cartographic Domain Labels
 */

import type {
  AnnotationKind,
  BathymetryZone,
  BiomeId,
  ContinentTemplate,
  EraPresetId,
  LayerId,
  MapScaleKind,
  MapScaleUnit,
  OptionalLayerId,
  OverlayPinKind,
  RealmType,
  RegionKind,
  RoadDensityTier,
  RouteKind,
  RouteStatus,
  SettlementKind,
  SettlementStatus,
  ZLayerKind,
} from '../schema';

export const CONTINENT_TEMPLATE_LABELS: Record<
  ContinentTemplate,
  { name: string; desc: string }
> = {
  'single-continent': { name: '单块大陆', desc: '宏伟主陆与周边岛屿' },
  archipelago: { name: '群岛海洋', desc: '星罗棋布的海岛航路' },
  shattered: { name: '破碎群陆', desc: '裂谷海峡分割的多块大陆' },
  'inland-sea': { name: '内海盆地', desc: '环抱地中海式内陆海湾' },
  'blank-ocean': { name: '空白海洋', desc: '纯净海洋底板，直接手绘涂抹造陆' },
};

export const LAYER_LABELS: Array<{ id: LayerId; label: string }> = [
  { id: 'terrain', label: '地形地貌' },
  { id: 'biomes', label: '生态色带' },
  { id: 'water', label: '水域河流' },
  { id: 'realms', label: '政区疆域' },
  { id: 'provinces', label: '行省边界' },
  { id: 'routes', label: '道路与铁路' },
  { id: 'settlements', label: '城镇聚落' },
  { id: 'labels', label: '地名标签' },
  { id: 'annotations', label: '自定义标注' },
  { id: 'grid', label: '经纬网格' },
  { id: 'decorations', label: '罗盘与比例尺' },
];

export const OPTIONAL_GEO_LAYER_DEFAULTS: Record<OptionalLayerId, boolean> = {
  contours: false,
  hypsometric: false,
  reliefStamps: true,
  vegetation: true,
  farmland: true,
};

export const OPTIONAL_GEO_LAYER_LABELS: Array<{
  id: OptionalLayerId;
  label: string;
  defaultEnabled: boolean;
}> = [
  { id: 'contours', label: '等高线与海拔', defaultEnabled: false },
  { id: 'hypsometric', label: '分层设色地形', defaultEnabled: false },
  { id: 'reliefStamps', label: '手绘地形图章', defaultEnabled: true },
  { id: 'vegetation', label: '山川林木符号', defaultEnabled: true },
  { id: 'farmland', label: '农田耕作带', defaultEnabled: true },
];

export const SCALE_UNIT_LABELS: Record<MapScaleUnit, string> = {
  m: '米 (m)',
  km: '公里 (km)',
  mi: '英里 (mi)',
  leagues: '里格 (leagues)',
};

export const SCALE_UNIT_SHORT_LABELS: Record<MapScaleUnit, string> = {
  m: 'm',
  km: 'km',
  mi: 'mi',
  leagues: '里格',
};

export const STREET_STYLE_LABELS: Record<
  'walled_city' | 'port_city' | 'rural_village' | 'modern_city' | 'sky_island',
  string
> = {
  modern_city: '现代都市街区',
  sky_island: '云海浮空岛',
  walled_city: '城墙都市街区',
  port_city: '海港商埠街区',
  rural_village: '乡村聚落与农田',
};

export const SETTLEMENT_KIND_LABELS: Record<SettlementKind, string> = {
  capital: '首都',
  city: '城市',
  town: '城镇',
  village: '村庄',
  fortress: '要塞',
  port: '港口',
  airport: '机场',
  ruin: '遗迹',
  landmark: '地标',
};

export const SETTLEMENT_STATUS_LABELS: Record<SettlementStatus, string> = {
  thriving: '繁荣',
  building: '建设中',
  damaged: '战损',
  ruined: '废墟',
};

export const ROUTE_KIND_LABELS: Record<RouteKind, string> = {
  railway: '铁路',
  road: '公路',
  sea_lane: '航线',
  air_lane: '飞行航线',
};

export const ROAD_DENSITY_LABELS: Record<
  RoadDensityTier,
  { label: string; desc: string }
> = {
  sparse: { label: '精简主干', desc: '仅保留连通主干道与少量区域环路' },
  standard: { label: '标准路网', desc: '均衡连接各级城镇与省际商路' },
  dense: { label: '繁华密网', desc: '密布区域支线、跨界商道与多线海港航路' },
};

export const ROUTE_STATUS_LABELS: Record<RouteStatus, string> = {
  active: '通车',
  building: '修建中',
  disrupted: '中断',
};

export const REALM_TYPE_LABELS: Record<RealmType, string> = {
  empire: '帝国',
  kingdom: '王国',
  republic: '共和国',
  federation: '联邦',
  city_state: '城邦',
  guild: '商会 / 行会',
  order: '骑士团 / 教团',
  tribal: '部族联盟',
  unclaimed: '无主之地',
};

export const REGION_KIND_LABELS: Record<RegionKind, string> = {
  mountain_range: '山脉',
  forest: '林海',
  desert: '荒漠',
  sea: '海域',
  plains: '平原',
  swamp: '沼泽',
  tundra: '冻原',
  island_chain: '群岛',
  region: '地理大区',
};

export const ANNOTATION_KIND_LABELS: Record<AnnotationKind, string> = {
  pin: '图钉标注',
  label: '纯文字标签',
  note: '便签说明',
  area: '范围区域',
};

export const OVERLAY_PIN_KIND_LABELS: Record<OverlayPinKind, string> = {
  party: '主角 / 探险小队',
  army: '军团 / 部队',
  quest: '任务目标',
  marker: '临时标记',
  alert: '突发事件 / 警报',
  custom: '自定义棋子',
};

export const PAINTABLE_BIOMES: Array<{ id: BiomeId; label: string }> = [
  { id: 'grassland', label: '温带草原' },
  { id: 'farmland', label: '农田耕作' },
  { id: 'temperate_forest', label: '温带森林' },
  { id: 'tropical_forest', label: '热带雨林' },
  { id: 'taiga', label: '北方针叶林' },
  { id: 'desert', label: '干燥沙漠' },
  { id: 'savanna', label: '稀树草原' },
  { id: 'wetland', label: '湿地沼泽' },
  { id: 'tundra', label: '高寒冻原' },
  { id: 'snow', label: '终年积雪' },
  { id: 'mountain', label: '高山岩地' },
];

export const GRID_DENSITY_PRESETS = [
  { label: '低', count: 2500, hint: '2500 单元 · 极速' },
  { label: '中', count: 4500, hint: '4500 单元 · 均衡' },
  { label: '高', count: 8000, hint: '8000 单元 · 精细' },
] as const;

export const THEME_SHORT_LABELS: Record<string, string> = {
  'parchment-fantasy': '羊皮纸',
  'modern-atlas': '地图册',
  'dark-tactical': '深色战术',
  'tracing-overlay': '透明描图',
};

export const ERA_PRESET_LABELS: Record<EraPresetId, { name: string; desc: string }> = {
  fantasy: { name: '奇幻古典', desc: '城邦、要塞、古迹与陆海商路' },
  steam: { name: '蒸汽工业', desc: '铁道干线、海港、要塞与工业城镇' },
  modern: { name: '现代近未来', desc: '都市、机场、公路、铁路与高空航线' },
  mixed: { name: '自由混搭', desc: '开放全部时代地点与路网要素' },
};

export const ERA_RURAL_ACTION_LABELS: Record<
  EraPresetId,
  { badge: string; desc: string }
> = {
  fantasy: {
    badge: '奇幻村落关隘',
    desc: '按地形河谷与山口自动补全村庄、边关要塞与荒野遗迹（单步 Ctrl+Z 可撤销）',
  },
  steam: {
    badge: '蒸汽矿镇铁路',
    desc: '按山麓与海岸地形补全工矿城镇、海港与干线铁路（单步 Ctrl+Z 可撤销）',
  },
  modern: {
    badge: '现代卫星镇机场',
    desc: '按核心都市周边地形补全卫星镇、枢纽机场与高空航线（单步 Ctrl+Z 可撤销）',
  },
  mixed: {
    badge: '多时代村镇设施',
    desc: '按地形自动补全村落、要塞、工矿镇与干线设施（单步 Ctrl+Z 可撤销）',
  },
};

export const MAP_SCALE_LABELS: Record<MapScaleKind, string> = {
  world: '世界尺度',
  region: '区域尺度',
  settlement: '城镇尺度',
  district: '街区尺度',
  manor: '庄园建筑',
  interior: '室内平面',
};

export const Z_LAYER_KIND_LABELS: Record<ZLayerKind, string> = {
  sky: '空岛层',
  surface: '地表',
  bathymetry: '海深/海床',
  subterranean: '地下层',
  floor: '楼层',
};

export const BATHYMETRY_ZONE_LABELS: Record<BathymetryZone, string> = {
  shoal: '浅滩',
  shelf: '大陆架',
  slope: '大陆坡',
  basin: '深海盆',
  trench: '极深海沟',
};

export const REALM_TOOL_MODE_LABELS: Record<
  'brush' | 'polygon' | 'wand' | 'eraser',
  { label: string; hint: string }
> = {
  brush: {
    label: '涂抹画笔',
    hint: '按住左键在画布任意位置自由涂抹疆域',
  },
  polygon: {
    label: '多边形圈地',
    hint: '逐点勾勒 · Backspace 撤点 · 双击 / Enter 闭合 · Esc 取消',
  },
  wand: {
    label: '魔棒吸色',
    hint: '点击底图封闭色块一键生成边界，可调容差适配渐变',
  },
  eraser: {
    label: '橡皮擦',
    hint: '按住左键擦除画布上任意势力疆域',
  },
};

export const BACKDROP_IMPORT_MODE_LABELS: Record<
  'clean-canvas' | 'replace-only',
  { title: string; desc: string }
> = {
  'clean-canvas': {
    title: '以该图新建干净画布',
    desc: '清空旧随机大陆与假地名，自动启用透明描图风，让原图零干扰',
  },
  'replace-only': {
    title: '仅替换底图图片',
    desc: '保留当前已画好的全部势力、城镇、路线与时间线，仅更新底图',
  },
};

export function formatBytesZh(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatScaleRatioZh(metersPerUnit: number): string {
  if (!Number.isFinite(metersPerUnit) || metersPerUnit <= 0) return '-';
  if (metersPerUnit >= 1000) {
    const km = metersPerUnit / 1000;
    return `1 格 ≈ ${km >= 10 ? km.toFixed(0) : km.toFixed(1)} km`;
  }
  if (metersPerUnit >= 1) {
    return `1 格 ≈ ${metersPerUnit >= 10 ? metersPerUnit.toFixed(0) : metersPerUnit.toFixed(1)} m`;
  }
  return `1 格 ≈ ${(metersPerUnit * 100).toFixed(0)} cm`;
}
