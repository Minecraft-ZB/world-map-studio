/**
 * WorldLoom × World Map Studio Bidirectional Bridge Demo Script
 * (`examples/worldloom-bridge-demo.ts`)
 *
 * Pure offline TypeScript ESM demo (zero React, zero external CDN).
 * Mounts the real `mountWorldMap()` runtime with two worlds (`main` with full
 * procedural `WmsBaseMapGeometry`, plus `w_aether::mirror` with `geometry: null`),
 * complex opaque IDs, 60 FPS bidirectional timeline syncing, blind-play anti-spoiler
 * toggle, zero-cost AI geographic briefing, unbound-place binding, proposal ledger
 * acceptance, cross-world focusTarget, and destroy/remount lifecycle testing.
 */

import '../src/runtime/runtime.css';
import { buildRenderScene, generateDocument } from '../src/engine';
import {
  mapDocumentToBaseMap,
  mountWorldMap,
  type BaseMapDocument,
  type MapActivityPin,
  type MapBindingTable,
  type MapEditorProposal,
  type MapFactionInfo,
  type MountedWorldMapController,
  type RouteDelta,
  type TerrainMutation,
  type TerritoryControlDelta,
  type UnboundPlaceItem,
  type WorldMapSnapshotAtTick,
} from '../src/runtime';

/* -------------------------------------------------------------------------- */
/* 1. Multi-World Base Maps (Opaque IDs + Both WmsGeometry & geometry: null)  */
/* -------------------------------------------------------------------------- */

function buildDemoBaseMaps(): {
  baseMaps: BaseMapDocument[];
  mainBase: BaseMapDocument;
  mirrorBase: BaseMapDocument;
} {
  // World 1 (`main`): Full procedural hand-drawn parchment/tactical continent
  const mainDoc = generateDocument(
    'worldloom-chronicle-2026',
    {
      template: 'single-continent',
      cellCount: 1600,
      seaLevel: 0.42,
      realmCount: 5,
      settlementDensity: 0.55,
    },
    {
      title: '绯岩主界 · 艾尔德兰',
      themeId: 'dark-tactical',
    },
  );
  const mainScene = buildRenderScene(mainDoc);
  const mainBase = mapDocumentToBaseMap(mainDoc, mainScene, {
    worldKey: 'main',
    originTick: 0,
  });

  // World 2 (`w_aether::mirror`): External baseMap synthesized from regions & places
  const mirrorBase: BaseMapDocument = {
    schemaVersion: '1.0.0',
    mapId: 'map::w_aether::mirror/v1',
    worldKey: 'w_aether::mirror',
    title: '以太镜像界',
    originTick: 0,
    bounds: { width: 1600, height: 1000 },
    geometry: null,
    regions: [
      {
        regionId: 'w_aether::reg/spire:01',
        name: '棱镜尖塔域',
        center: [430, 340],
        tags: ['crystal', 'highland'],
      },
      {
        regionId: 'w_aether::reg/veil.02',
        name: '银幕裂隙海',
        center: [1080, 320],
        tags: ['sea', 'rift'],
      },
      {
        regionId: 'w_aether::reg/abyss:03',
        name: '幽影回廊带',
        center: [780, 720],
        tags: ['shadow'],
      },
    ],
    places: [
      {
        placeId: 'place::aether/nexus:01',
        name: '星镜锚点',
        regionId: 'w_aether::reg/spire:01',
        coord: [410, 355],
        kind: 'capital',
      },
      {
        placeId: 'place::aether/citadel.02',
        name: '逆光要塞',
        regionId: 'w_aether::reg/abyss:03',
        coord: [810, 705],
        kind: 'fortress',
      },
    ],
  };

  return { baseMaps: [mainBase, mirrorBase], mainBase, mirrorBase };
}

/* -------------------------------------------------------------------------- */
/* 2. Simulated WorldLoom Deterministic Ledger (tick 0 ~ 14400)               */
/* -------------------------------------------------------------------------- */

function formatStarCalendar(tick: number): string {
  const clamped = Math.max(0, Math.min(14400, Math.round(tick)));
  const dayOffset = Math.floor(clamped / 1440);
  const hour = Math.floor((clamped % 1440) / 60);
  const day = 10 + dayOffset;
  const hh = String(hour).padStart(2, '0');
  return `星历 1001-11-${day} ${hh}:00`;
}

function createInitialLedger(mainBase: BaseMapDocument) {
  const r0 = mainBase.regions[0]?.regionId ?? 'reg::fallback::0';
  const r1 = mainBase.regions[1]?.regionId ?? r0;
  const r2 = mainBase.regions[2]?.regionId ?? r0;
  const r3 = mainBase.regions[3]?.regionId ?? r0;
  const r4 = mainBase.regions[4]?.regionId ?? r0;

  const p0 = mainBase.places[0];
  const p1 = mainBase.places[1] ?? p0;
  const p2 = mainBase.places[2] ?? p1;
  const p3 = mainBase.places[3] ?? p2;
  const p4 = mainBase.places[4] ?? p3;

  const c0: [number, number] = p0?.coord ?? [360, 320];
  const c1: [number, number] = p1?.coord ?? [780, 460];
  const c2: [number, number] = p2?.coord ?? [1220, 620];
  const c3: [number, number] = p3?.coord ?? [540, 740];
  const c4: [number, number] = p4?.coord ?? [1080, 260];
  const midRail: [number, number] = [(c0[0] + c1[0]) * 0.5, (c0[1] + c1[1]) * 0.5 - 40];

  const factions: MapFactionInfo[] = [
    {
      orgId: 'w_worldA::org_iron',
      worldKey: 'main',
      name: '铁誓帝国',
      color: '#ef4444',
      scaleTier: 'continental',
      scaleWeight: 0.9,
      territoryIds: [r0],
    },
    {
      orgId: 'w_worldA::org_azure',
      worldKey: 'main',
      name: '蔚蓝同盟',
      color: '#38bdf8',
      scaleTier: 'regional',
      scaleWeight: 0.72,
      territoryIds: [r1, r3],
    },
    {
      orgId: 'w_worldA::org_obsidian',
      worldKey: 'main',
      name: '黑曜旧议会',
      color: '#a78bfa',
      scaleTier: 'local',
      scaleWeight: 0.45,
      territoryIds: [r2],
    },
    {
      orgId: 'w_worldA::org_ember_fallen',
      worldKey: 'main',
      name: '余烬王朝',
      color: '#f59e0b',
      scaleTier: 'regional',
      dissolved: true,
      territoryIds: [r4],
    },
    {
      orgId: 'w_aether::org_prism',
      worldKey: 'w_aether::mirror',
      name: '棱镜圣庭',
      color: '#c084fc',
      scaleTier: 'transcendent',
      territoryIds: ['w_aether::reg/spire:01'],
    },
  ];

  const buildOrganicZonePolygon = (
    cx: number,
    cy: number,
    rx: number,
    ry: number,
    phase: number,
  ): [number, number][] => {
    const pts: [number, number][] = [];
    const steps = 16;
    for (let i = 0; i < steps; i += 1) {
      const a = (i / steps) * Math.PI * 2;
      const wobble = 0.88 + 0.16 * Math.sin(a * 3 + phase) + 0.09 * Math.cos(a * 5 - phase);
      pts.push([
        Math.round(Math.max(40, Math.min(1560, cx + Math.cos(a) * rx * wobble))),
        Math.round(Math.max(40, Math.min(960, cy + Math.sin(a) * ry * wobble))),
      ]);
    }
    return pts;
  };

  const terrainMutations: TerrainMutation[] = [
    {
      id: 'mut::meteor_crater:7200',
      tick: 7200,
      worldKey: 'main',
      op: 'crater',
      target: {
        polygon: buildOrganicZonePolygon(c1[0] + 68, c1[1] - 52, 54, 42, 0.7),
      },
      intensity: 0.78,
      label: '天坠星陨坑',
      description: '星历 11-15 午夜天坠陨石击穿中陆干线外侧山地。',
      visibility: 'public',
      playerVisible: true,
    },
    {
      id: 'mut::east_flood:7200',
      tick: 7200,
      revertedAtTick: 11800,
      worldKey: 'main',
      op: 'flood',
      target: {
        polygon: buildOrganicZonePolygon(c2[0] - 74, c2[1] + 54, 68, 48, 1.9),
      },
      intensity: 0.72,
      label: '东湾大决堤',
      description: '陨击诱发海啸倒灌低地，至 T=11800 排涝退水。',
      visibility: 'public',
      playerVisible: true,
    },
    {
      id: 'mut::abyss_rift:8600',
      tick: 8600,
      worldKey: 'main',
      op: 'rift',
      target: {
        polygon: buildOrganicZonePolygon(midRail[0] + 14, midRail[1] + 92, 60, 26, 2.8),
      },
      intensity: 0.8,
      label: '星渊大裂谷',
      visibility: 'public',
      playerVisible: true,
    },
    {
      id: 'mut::terraforming:10400',
      tick: 10400,
      worldKey: 'main',
      op: 'terraforming',
      target: {
        polygon: buildOrganicZonePolygon(c3[0] - 58, c3[1] - 42, 62, 46, 4.1),
      },
      intensity: 0.7,
      label: '翠脉生态重塑区',
      visibility: 'public',
      playerVisible: true,
    },
    {
      id: 'mut::secret_split:12400',
      tick: 12400,
      worldKey: 'main',
      op: 'continent_split',
      target: {
        polygon: buildOrganicZonePolygon(800, 500, 96, 44, 5.2),
      },
      intensity: 0.85,
      label: '终末裂海协议（机密）',
      visibility: 'secret',
      playerVisible: false,
    },
    {
      id: 'mut::mirror_uplift:5600',
      tick: 5600,
      worldKey: 'w_aether::mirror',
      op: 'uplift',
      target: {
        polygon: buildOrganicZonePolygon(780, 720, 74, 56, 1.3),
      },
      intensity: 0.72,
      label: '晶柱地壳隆起',
      visibility: 'public',
      playerVisible: true,
    },
  ];

  const territories: TerritoryControlDelta[] = [
    {
      id: 'terr::r1:3600',
      tick: 3600,
      worldKey: 'main',
      regionId: r1,
      orgId: 'w_worldA::org_azure',
      controlKind: 'contested',
      contestedByOrgIds: ['w_worldA::org_iron'],
      visibility: 'public',
    },
    {
      id: 'terr::r1:6400',
      tick: 6400,
      worldKey: 'main',
      regionId: r1,
      orgId: 'w_worldA::org_iron',
      controlKind: 'occupied',
      visibility: 'public',
    },
    {
      id: 'terr::r1:11200',
      tick: 11200,
      worldKey: 'main',
      regionId: r1,
      orgId: 'w_worldA::org_iron',
      controlKind: 'vassal',
      visibility: 'public',
    },
    {
      id: 'terr::r2:2400',
      tick: 2400,
      worldKey: 'main',
      regionId: r2,
      orgId: 'w_worldA::org_obsidian',
      controlKind: 'influence',
      visibility: 'public',
    },
    {
      id: 'terr::r3:5200',
      tick: 5200,
      worldKey: 'main',
      regionId: r3,
      orgId: 'w_worldA::org_azure',
      controlKind: 'vassal',
      visibility: 'public',
    },
    {
      id: 'terr::mirror:4000',
      tick: 4000,
      worldKey: 'w_aether::mirror',
      regionId: 'w_aether::reg/abyss:03',
      orgId: 'w_aether::org_prism',
      controlKind: 'contested',
      contestedByOrgIds: ['w_worldA::org_iron'],
      visibility: 'public',
    },
  ];

  const railWaypoints = [
    { placeId: p0?.placeId, coord: c0, worldKey: 'main' },
    { coord: midRail, worldKey: 'main' },
    { placeId: p1?.placeId, coord: c1, worldKey: 'main' },
    { placeId: p2?.placeId, coord: c2, worldKey: 'main' },
  ];

  const routes: RouteDelta[] = [
    {
      id: 'rt::rail:0',
      routeId: 'route::trans_rail/01',
      tick: 0,
      worldKey: 'main',
      kind: 'railway',
      name: '绯岩跨陆蒸汽干线',
      waypoints: railWaypoints,
      status: 'planned',
      progress: 0,
      controllerOrgId: 'w_worldA::org_iron',
    },
    {
      id: 'rt::rail:1800',
      routeId: 'route::trans_rail/01',
      tick: 1800,
      worldKey: 'main',
      kind: 'railway',
      name: '绯岩跨陆蒸汽干线',
      waypoints: railWaypoints,
      status: 'building',
      progress: 0.25,
      controllerOrgId: 'w_worldA::org_iron',
    },
    {
      id: 'rt::rail:4800',
      routeId: 'route::trans_rail/01',
      tick: 4800,
      worldKey: 'main',
      kind: 'railway',
      name: '绯岩跨陆蒸汽干线',
      waypoints: railWaypoints,
      status: 'building',
      progress: 0.65,
      controllerOrgId: 'w_worldA::org_iron',
    },
    {
      id: 'rt::rail:6800',
      routeId: 'route::trans_rail/01',
      tick: 6800,
      worldKey: 'main',
      kind: 'railway',
      name: '绯岩跨陆蒸汽干线',
      waypoints: railWaypoints,
      status: 'active',
      progress: 1,
      controllerOrgId: 'w_worldA::org_iron',
    },
    {
      id: 'rt::rail:7600',
      routeId: 'route::trans_rail/01',
      tick: 7600,
      worldKey: 'main',
      kind: 'railway',
      name: '绯岩跨陆蒸汽干线',
      waypoints: railWaypoints,
      status: 'damaged',
      progress: 1,
      controllerOrgId: 'w_worldA::org_iron',
    },
    {
      id: 'rt::rail:10800',
      routeId: 'route::trans_rail/01',
      tick: 10800,
      worldKey: 'main',
      kind: 'railway',
      name: '绯岩跨陆蒸汽干线',
      waypoints: railWaypoints,
      status: 'active',
      progress: 1,
      controllerOrgId: 'w_worldA::org_iron',
    },
    {
      id: 'rt::air:3600',
      routeId: 'route::sky_corridor.04',
      tick: 3600,
      worldKey: 'main',
      kind: 'air_lane',
      name: '浮空艇快线',
      waypoints: [
        { coord: c0, worldKey: 'main' },
        { coord: c4, worldKey: 'main' },
      ],
      status: 'active',
      controllerOrgId: 'w_worldA::org_azure',
    },
    {
      id: 'rt::barrier:5200',
      routeId: 'route::north_barrier/06',
      tick: 5200,
      worldKey: 'main',
      kind: 'barrier',
      name: '北境魔导防线',
      waypoints: [
        { coord: [c3[0] - 40, c3[1] - 60], worldKey: 'main' },
        { coord: [c1[0] - 60, c1[1] + 50], worldKey: 'main' },
      ],
      status: 'active',
      controllerOrgId: 'w_worldA::org_azure',
    },
    {
      id: 'rt::barrier:9600',
      routeId: 'route::north_barrier/06',
      tick: 9600,
      worldKey: 'main',
      kind: 'barrier',
      name: '北境魔导防线',
      waypoints: [
        { coord: [c3[0] - 40, c3[1] - 60], worldKey: 'main' },
        { coord: [c1[0] - 60, c1[1] + 50], worldKey: 'main' },
      ],
      status: 'destroyed',
      controllerOrgId: 'w_worldA::org_azure',
    },
    {
      id: 'rt::cross:8400',
      routeId: 'route::rift_bridge::main-aether',
      tick: 8400,
      worldKey: 'main',
      kind: 'cross_world_bridge',
      name: '以太跨界星门通道',
      waypoints: [
        { placeId: p4?.placeId, coord: c4, worldKey: 'main' },
        { placeId: 'place::aether/nexus:01', coord: [410, 355], worldKey: 'w_aether::mirror' },
      ],
      status: 'active',
      controllerOrgId: 'w_aether::org_prism',
    },
    {
      id: 'rt::mirror_portal:3000',
      routeId: 'route::aether_portal:01',
      tick: 3000,
      worldKey: 'w_aether::mirror',
      kind: 'portal',
      name: '双镜跃迁阵列',
      waypoints: [
        { placeId: 'place::aether/nexus:01', coord: [410, 355], worldKey: 'w_aether::mirror' },
        { placeId: 'place::aether/citadel.02', coord: [810, 705], worldKey: 'w_aether::mirror' },
      ],
      status: 'active',
      controllerOrgId: 'w_aether::org_prism',
    },
  ];

  const pins: MapActivityPin[] = [
    {
      pinId: 'pin::battle:front/01',
      kind: 'battle',
      title: '铁轨争夺前哨战',
      summary: '铁誓军团与蔚蓝同盟在中段铁路桥爆发激战。',
      worldKey: 'main',
      entityId: 'w_worldA::org_iron',
      regionId: r1,
      coord: [c1[0] - 54, c1[1] + 46],
      tickLo: 3000,
      tickHi: 7400,
      importance: 4,
      visibility: 'public',
    },
    {
      pinId: 'pin::catastrophe:meteor/02',
      kind: 'catastrophe',
      title: '天坠星陨爆发点',
      summary: '地脉震荡导致周边铁路中断、东湾决堤。',
      worldKey: 'main',
      regionId: r1,
      coord: [c1[0] + 68, c1[1] - 52],
      tickLo: 7200,
      tickHi: 12000,
      importance: 5,
      visibility: 'public',
    },
    {
      pinId: 'pin::person:aria/03',
      kind: 'person',
      title: '调查官·艾莉亚行踪',
      summary: '正在勘查旧议会遗留的地脉信标（因果线轻度侵蚀）。',
      worldKey: 'main',
      entityId: 'entity::hero:aria',
      placeId: p0?.placeId,
      tickLo: 0,
      tickHi: 14400,
      importance: 3,
      erosionStatus: 'weakened',
      visibility: 'public',
    },
    {
      pinId: 'pin::restricted:known/04',
      kind: 'event',
      title: '破译的铁路密令（玩家已知）',
      summary: '玩家已破译的受限情报，盲玩模式照常可见。',
      worldKey: 'main',
      coord: [midRail[0] - 24, midRail[1] - 32],
      tickLo: 1800,
      tickHi: 9000,
      importance: 3,
      visibility: 'restricted',
      playerVisible: true,
    },
    {
      pinId: 'pin::secret:bunker/09',
      kind: 'catastrophe',
      title: '深渊核井基地（机密）',
      summary: '高度机密档案，盲玩模式下自动隐藏。',
      worldKey: 'main',
      regionId: r2,
      coord: [c2[0] + 52, c2[1] - 64],
      tickLo: 0,
      tickHi: 14400,
      importance: 5,
      visibility: 'secret',
      playerVisible: false,
    },
    {
      pinId: 'pin::unbound:whisper/05',
      kind: 'rumor',
      title: '低语地窖传闻（待落点）',
      summary: '尚未绑定地图坐标的地点，点击右上「待落点」即可一键钉上地图！',
      worldKey: 'main',
      placeId: 'place::unbound:whisper_crypt',
      tickLo: 0,
      tickHi: 14400,
      importance: 2,
      erosionStatus: 'severed',
      visibility: 'public',
    },
    {
      pinId: 'pin::mirror:portal/06',
      kind: 'portal_event',
      title: '以太星门共鸣脉冲',
      summary: '镜像界与主界通道开启时的跨界奇点。',
      worldKey: 'w_aether::mirror',
      placeId: 'place::aether/nexus:01',
      tickLo: 6000,
      tickHi: 14400,
      importance: 4,
      visibility: 'public',
    },
  ];

  const extraUnboundPlaces: UnboundPlaceItem[] = [
    {
      placeId: 'place::unbound:ash_beacon',
      title: '灰烬烽火台（待落点）',
      kind: 'fortress',
      worldKey: 'main',
    },
  ];

  return {
    factions,
    terrainMutations,
    territories,
    routes,
    pins,
    extraUnboundPlaces,
    bindings: {
      placeBindings: {},
      orgBindings: {},
    } satisfies MapBindingTable,
    primaryRegionId: r1,
    primaryPlaceId: p1?.placeId,
  };
}

/* -------------------------------------------------------------------------- */
/* 3. Mount & Wire Bidirectional Controls                                     */
/* -------------------------------------------------------------------------- */

const mountContainer = document.getElementById('worldloom-map-mount') as HTMLElement;
const tickSlider = document.getElementById('demo-tick-slider') as HTMLInputElement;
const clockBadge = document.getElementById('demo-clock-badge') as HTMLElement;
const playBtn = document.getElementById('demo-play-btn') as HTMLButtonElement;
const metricTick = document.getElementById('metric-tick') as HTMLElement;
const metricCacheBuilds = document.getElementById('metric-cache-builds') as HTMLElement;
const metricCursorCb = document.getElementById('metric-cursor-cb') as HTMLElement;
const metricFrames = document.getElementById('metric-frames') as HTMLElement;

const spoilerBadge = document.getElementById('demo-spoiler-badge') as HTMLElement;
const spoilerToggleBtn = document.getElementById('demo-spoiler-toggle') as HTMLButtonElement;

const briefingSelect = document.getElementById('demo-briefing-select') as HTMLSelectElement;
const briefingBtn = document.getElementById('demo-briefing-btn') as HTMLButtonElement;
const briefingOutput = document.getElementById('demo-briefing-output') as HTMLElement;

const themeBtn = document.getElementById('demo-theme-btn') as HTMLButtonElement;
const hlIronBtn = document.getElementById('demo-hl-iron') as HTMLButtonElement;
const hlAzureBtn = document.getElementById('demo-hl-azure') as HTMLButtonElement;
const hlClearBtn = document.getElementById('demo-hl-clear') as HTMLButtonElement;
const focusRailBtn = document.getElementById('demo-focus-rail') as HTMLButtonElement;
const focusMirrorBtn = document.getElementById('demo-focus-mirror') as HTMLButtonElement;
const lifecycleBtn = document.getElementById('demo-lifecycle-btn') as HTMLButtonElement;

const proposalCountEl = document.getElementById('demo-proposal-count') as HTMLElement;
const acceptProposalsBtn = document.getElementById('demo-accept-proposals') as HTMLButtonElement;
const proposalLogEl = document.getElementById('demo-proposal-log') as HTMLElement;

const { baseMaps, mainBase, mirrorBase } = buildDemoBaseMaps();
const ledger = createInitialLedger(mainBase);

let currentTick = 4800;
let currentTheme: 'dark' | 'light' = 'dark';
let spoilersEnabled = false;
let cursorCallbackCount = 0;
let pendingProposals: MapEditorProposal[] = [];
let playRafId: number | null = null;
let controller: MountedWorldMapController | null = null;

function buildSnapshot(tick: number): WorldMapSnapshotAtTick {
  return {
    tick,
    clockTick: tick,
    clockLabel: formatStarCalendar(tick),
    branchId: 'branch::prime/01',
    mode: 'current',
    spoilers: spoilersEnabled,
    factions: ledger.factions,
    terrainMutations: ledger.terrainMutations,
    territories: ledger.territories,
    routes: ledger.routes,
    pins: ledger.pins,
  };
}

function updateMetrics(): void {
  metricTick.textContent = String(Math.round(currentTick));
  clockBadge.textContent = formatStarCalendar(currentTick);
  metricCursorCb.textContent = String(cursorCallbackCount);
  if (controller) {
    const stats = controller.getRendererStats();
    metricCacheBuilds.textContent = String(stats.baseCacheBuildCount);
    metricFrames.textContent = String(stats.frameCount);
  }
}

function appendLog(text: string): void {
  const row = document.createElement('div');
  row.className = 'demo-log-entry';
  row.textContent = text;
  proposalLogEl.prepend(row);
}

const briefingTargets: Array<{ kind: 'place' | 'region'; worldKey: string; id: string }> = [];

function populateBriefingTargets(): void {
  briefingSelect.textContent = '';
  briefingTargets.length = 0;

  const addTarget = (label: string, kind: 'place' | 'region', worldKey: string, id: string) => {
    const idx = briefingTargets.length;
    briefingTargets.push({ kind, worldKey, id });
    const opt = document.createElement('option');
    opt.value = String(idx);
    opt.textContent = label;
    briefingSelect.appendChild(opt);
  };

  for (const reg of mainBase.regions.slice(0, 5)) {
    addTarget(`[主界地块] ${reg.name}`, 'region', 'main', reg.regionId);
  }
  for (const p of mainBase.places.slice(0, 4)) {
    addTarget(`[主界地点] ${p.name}`, 'place', 'main', p.placeId);
  }
  for (const reg of mirrorBase.regions) {
    addTarget(`[以太镜像界] ${reg.name}`, 'region', 'w_aether::mirror', reg.regionId);
  }
}

function runSelectedBriefing(): void {
  if (!controller) return;
  const idx = Number(briefingSelect.value);
  const target = briefingTargets[idx];
  if (!target) return;
  const query =
    target.kind === 'place'
      ? { placeId: target.id, worldKey: target.worldKey }
      : { regionId: target.id, worldKey: target.worldKey };
  briefingOutput.textContent = controller.describeLocationAtTick(currentTick, query);
}

function mountDemoRuntime(): void {
  if (controller) {
    controller.destroy();
  }
  controller = mountWorldMap(mountContainer, {
    theme: currentTheme,
    locale: 'zh',
    readonly: false,
    spoilers: spoilersEnabled,
    baseMaps,
    bindings: ledger.bindings,
    initialSnapshot: buildSnapshot(currentTick),
    formatTickLabel: formatStarCalendar,
    callbacks: {
      onTimeCursorChange: (tick) => {
        // Fired ONLY when user drags the built-in map timeline (never on silent external sync!)
        cursorCallbackCount += 1;
        currentTick = tick;
        tickSlider.value = String(Math.round(tick));
        updateMetrics();
      },
      onSelectPin: (pin) => {
        appendLog(`[selectPin] ${pin.title} (${pin.pinId})`);
        if (controller && pin.coord) {
          briefingOutput.textContent = controller.describeLocationAtTick(currentTick, {
            coord: pin.coord,
            worldKey: pin.worldKey,
          });
        }
      },
      onSelectRegion: (regionId, worldKey) => {
        appendLog(`[selectRegion] ${regionId} (${worldKey ?? 'main'})`);
        if (controller) {
          briefingOutput.textContent = controller.describeLocationAtTick(currentTick, {
            regionId,
            worldKey,
          });
        }
      },
      onSelectOrg: (orgId, faction) => {
        appendLog(`[selectOrg] ${faction?.name ?? orgId} (${orgId})`);
      },
      onSelectRoute: (routeId, route) => {
        appendLog(`[selectRoute] ${route?.name ?? routeId} [${route?.status ?? '?'}]`);
      },
      onProposeDelta: (proposal) => {
        pendingProposals.push(proposal);
        proposalCountEl.textContent = `${pendingProposals.length} 条待接纳`;
        appendLog(`[onProposeDelta] ${proposal.kind}: ${JSON.stringify(proposal)}`);
      },
      onRequestUnboundPlaces: () => ledger.extraUnboundPlaces,
    },
  });
  lifecycleBtn.textContent = '测试卸载清理';
  updateMetrics();
  runSelectedBriefing();
}

/* -------------------------------------------------------------------------- */
/* 4. Host Panel Interactions                                                 */
/* -------------------------------------------------------------------------- */

tickSlider.addEventListener('input', () => {
  currentTick = Number(tickSlider.value);
  // Strict silent sync -> MUST NOT increment `cursorCallbackCount`!
  controller?.setTimeCursor(currentTick, { silent: true });
  updateMetrics();
});

document.querySelectorAll<HTMLButtonElement>('[data-jump-tick]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const target = Number(btn.dataset.jumpTick ?? 0);
    currentTick = target;
    tickSlider.value = String(target);
    controller?.setTimeCursor(target, { silent: true });
    updateMetrics();
    runSelectedBriefing();
  });
});

playBtn.addEventListener('click', () => {
  if (playRafId !== null) {
    cancelAnimationFrame(playRafId);
    playRafId = null;
    playBtn.textContent = '播放演进';
    return;
  }
  playBtn.textContent = '暂停演进';
  let lastTs = performance.now();
  const step = (ts: number) => {
    const dt = Math.min(80, ts - lastTs);
    lastTs = ts;
    currentTick = (currentTick + dt * 1.4) % 14400;
    tickSlider.value = String(Math.round(currentTick));
    controller?.setTimeCursor(currentTick, { silent: true });
    updateMetrics();
    playRafId = requestAnimationFrame(step);
  };
  playRafId = requestAnimationFrame(step);
});

spoilerToggleBtn.addEventListener('click', () => {
  spoilersEnabled = !spoilersEnabled;
  spoilerBadge.textContent = spoilersEnabled ? '上帝剧透视角' : '盲玩安全';
  spoilerBadge.classList.toggle('spoiler', spoilersEnabled);
  spoilerToggleBtn.textContent = spoilersEnabled
    ? '切回盲玩防剧透'
    : '切换为上帝剧透视角';
  controller?.setSnapshot(buildSnapshot(currentTick));
  updateMetrics();
  runSelectedBriefing();
});

briefingBtn.addEventListener('click', () => runSelectedBriefing());
briefingSelect.addEventListener('change', () => runSelectedBriefing());

themeBtn.addEventListener('click', () => {
  currentTheme = currentTheme === 'dark' ? 'light' : 'dark';
  controller?.setTheme(currentTheme);
  themeBtn.textContent =
    currentTheme === 'dark' ? '切换亮色羊皮纸主题' : '切换深色战术主题';
  updateMetrics();
});

hlIronBtn.addEventListener('click', () => {
  controller?.setHighlightEntities(['w_worldA::org_iron']);
  updateMetrics();
});

hlAzureBtn.addEventListener('click', () => {
  controller?.setHighlightEntities(['w_worldA::org_azure']);
  updateMetrics();
});

hlClearBtn.addEventListener('click', () => {
  controller?.setHighlightEntities([]);
  updateMetrics();
});

focusRailBtn.addEventListener('click', () => {
  controller?.focusTarget({ routeId: 'route::trans_rail/01' });
});

focusMirrorBtn.addEventListener('click', () => {
  // Cross-world focus automatically switches activeWorldKey -> 'w_aether::mirror'
  controller?.focusTarget({ placeId: 'place::aether/nexus:01' });
});

lifecycleBtn.addEventListener('click', () => {
  if (controller) {
    controller.destroy();
    controller = null;
    lifecycleBtn.textContent = '重新挂载地图实例';
    appendLog('[lifecycle] 已卸载地图实例：画布缓存、观察器与事件监听已彻底释放。');
  } else {
    mountDemoRuntime();
    appendLog('[lifecycle] 已重新挂载全新地图运行时实例。');
  }
});

acceptProposalsBtn.addEventListener('click', () => {
  if (pendingProposals.length === 0) {
    appendLog('[WorldLoom] 当前没有待接纳提案。');
    return;
  }

  let seq = Date.now();
  for (const prop of pendingProposals) {
    seq += 1;
    if (prop.kind === 'terrain_mutation') {
      ledger.terrainMutations = [
        ...ledger.terrainMutations,
        {
          ...prop.mutation,
          id: prop.mutation.id ?? `mut::accepted_${seq}`,
          tick: prop.mutation.tick ?? prop.tick,
          worldKey: prop.mutation.worldKey ?? prop.worldKey,
        },
      ];
    } else if (prop.kind === 'territory_control') {
      ledger.territories = [
        ...ledger.territories,
        {
          ...prop.delta,
          id: prop.delta.id ?? `terr::accepted_${seq}`,
          tick: prop.delta.tick ?? prop.tick,
          worldKey: prop.delta.worldKey ?? prop.worldKey,
        },
      ];
    } else if (prop.kind === 'route_change') {
      ledger.routes = [
        ...ledger.routes,
        {
          ...prop.route,
          id: prop.route.id ?? `rt::accepted_${seq}`,
          tick: prop.route.tick ?? prop.tick,
          worldKey: prop.route.worldKey ?? prop.worldKey,
        },
      ];
    } else if (prop.kind === 'bind_place') {
      ledger.bindings = {
        ...ledger.bindings,
        placeBindings: {
          ...ledger.bindings.placeBindings,
          [prop.placeId]: {
            coord: [prop.coord[0], prop.coord[1]],
            regionId: prop.regionId,
            worldKey: prop.worldKey,
            label: prop.label,
            kind: prop.kindHint,
          },
        },
      };
      ledger.extraUnboundPlaces = ledger.extraUnboundPlaces.filter(
        (u) => u.placeId !== prop.placeId,
      );
    }
  }

  const count = pendingProposals.length;
  pendingProposals = [];
  proposalCountEl.textContent = '0 条待接纳';
  controller?.setBindings(ledger.bindings);
  controller?.setSnapshot(buildSnapshot(currentTick));
  appendLog(`[WorldLoom] 已接纳 ${count} 条提案写入确定性账本并回推最新快照。`);
  updateMetrics();
  runSelectedBriefing();
});

populateBriefingTargets();
mountDemoRuntime();
