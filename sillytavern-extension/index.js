/**
 * World Map Studio — Zero-Extra-API SillyTavern Third-Party Extension
 *
 * Strictly path-independent: binds via `globalThis.SillyTavern?.getContext?.()`
 * so it installs cleanly into either:
 *   - `public/scripts/extensions/third-party/world-map-studio/`
 *   - `data/default-user/extensions/world-map-studio/`
 *
 * Security & Performance guarantees:
 * - Zero external CDN requests, zero React dependency.
 * - Zero background or extra LLM API calls (local `setExtensionPrompt` briefing only).
 * - Zero native `alert()` / `confirm()` / `prompt()` and zero untrusted `innerHTML`.
 * - Clean `controller.destroy()` on `[popover]` close and `CHAT_CHANGED`.
 * - Blind-play anti-spoiler mode (`spoilers: false`) enabled by default.
 */

const EXT_KEY = 'world_map_studio';
const PROMPT_KEY = 'world_map_studio_briefing';
const POPOVER_ID = 'wms-st-map-popover';
const RUNTIME_CSS_ID = 'wms-st-runtime-css';
const MAX_IMPORT_BYTES = 20 * 1024 * 1024;

const THEME_OPTIONS = Object.freeze([
  { id: 'dark-tactical', label: '深色战术', mode: 'dark' },
  { id: 'parchment-fantasy', label: '羊皮纸奇幻', mode: 'light' },
  { id: 'modern-atlas', label: '现代地图册', mode: 'light' },
  { id: 'tracing-overlay', label: '描图覆盖', mode: 'light' },
]);

const DEFAULT_SETTINGS = Object.freeze({
  theme: 'dark',
  stylePreset: 'dark-tactical',
  autoInjectBriefing: false,
  blindPlay: true,
  currentTick: 0,
  promptDepth: 2,
});

// Discard file reads, pending mounts and deferred prompt writes after a chat change.
let chatEpoch = 0;
let fileEpoch = 0;
let openEpoch = 0;
let briefingEpoch = 0;
let cursorTick = 0;
let runtimeModulePromise = null;
let activeController = null;
let popoverEl = null;
let popoverTitleEl = null;
let popoverTickBadgeEl = null;
let popoverBlindBadgeEl = null;
let popoverThemeSelectEl = null;
let settingsThemeSelectEl = null;
let demoWorldBtnEl = null;
let demoCityBtnEl = null;
let mountEl = null;
let statusEl = null;
let activeBaseMap = null;
let activeSnapshot = null;
let activePlaceId = null;
let activeDemoMode = 'world'; // 'world' | 'city' | 'custom'
let popoverOpenRequested = false;
let slashCommandRegistered = false;
let chatChangedBound = false;
let appReadyBound = false;

function resolveStylePreset(settings) {
  const candidate = settings?.stylePreset;
  if (THEME_OPTIONS.some((o) => o.id === candidate)) return candidate;
  return settings?.theme === 'light' ? 'parchment-fantasy' : 'dark-tactical';
}

function resolveThemeModeFromPreset(preset) {
  const found = THEME_OPTIONS.find((o) => o.id === preset);
  return found ? found.mode : 'dark';
}

function syncPopoverHeader() {
  const settings = getSettings();
  const preset = resolveStylePreset(settings);
  const mode = resolveThemeModeFromPreset(preset);
  if (popoverEl) {
    popoverEl.setAttribute('data-wms-theme', mode === 'light' ? 'light' : 'dark');
    popoverEl.setAttribute('data-wms-preset', preset);
  }
  if (popoverTitleEl) {
    const title = activeBaseMap?.title || 'World Map Studio';
    popoverTitleEl.textContent = title;
  }
  if (popoverTickBadgeEl) {
    popoverTickBadgeEl.textContent = `Tick ${Math.round(settings.currentTick || 0)}`;
  }
  if (popoverBlindBadgeEl) {
    const blind = settings.blindPlay !== false;
    popoverBlindBadgeEl.textContent = blind ? '盲玩防剧透' : '剧透可见';
    popoverBlindBadgeEl.setAttribute('data-blind', blind ? 'true' : 'false');
  }
  if (popoverThemeSelectEl && popoverThemeSelectEl.value !== preset) {
    popoverThemeSelectEl.value = preset;
  }
  if (settingsThemeSelectEl && settingsThemeSelectEl.value !== preset) {
    settingsThemeSelectEl.value = preset;
  }
  if (demoWorldBtnEl) {
    demoWorldBtnEl.setAttribute('data-active', activeDemoMode === 'world' ? 'true' : 'false');
  }
  if (demoCityBtnEl) {
    demoCityBtnEl.setAttribute('data-active', activeDemoMode === 'city' ? 'true' : 'false');
  }
}

function applyThemePreset(preset) {
  if (!THEME_OPTIONS.some((o) => o.id === preset)) return;
  const mode = resolveThemeModeFromPreset(preset);
  updateSettings({ theme: mode, stylePreset: preset });
  if (activeController) {
    activeController.setTheme(mode);
    activeController.setStylePreset?.(preset);
  }
  syncPopoverHeader();
}

function stripDangerousKeys(value, depth = 0) {
  if (depth > 64) throw new Error('地图嵌套层数过多');
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => stripDangerousKeys(item, depth + 1));
  }
  const out = {};
  for (const key of Object.keys(value)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    out[key] = stripDangerousKeys(value[key], depth + 1);
  }
  return out;
}

function makeEmptySnapshot(tick = 0, spoilers = false) {
  return {
    tick,
    clockTick: tick,
    mode: 'current',
    spoilers,
    factions: [],
    terrainMutations: [],
    territories: [],
    routes: [],
    pins: [],
  };
}

async function importLocalMapFile(file) {
  if (!file) return;
  const request = ++fileEpoch;
  if (file.size > MAX_IMPORT_BYTES) {
    setStatus('导入失败：文件超过 20 MB 上限');
    return;
  }

  let parsed;
  try {
    const text = await file.text();
    if (request !== fileEpoch) return;
    parsed = stripDangerousKeys(JSON.parse(text));
  } catch {
    if (request !== fileEpoch) return;
    setStatus('导入失败：JSON 解析错误，已保留当前地图');
    if (!activeBaseMap || !activeSnapshot) {
      const fallback = buildFallbackDemoWorld();
      activeBaseMap = fallback.baseMap;
      activeSnapshot = fallback.snapshot;
    }
    return;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    setStatus('导入失败：文件内容不是有效的地图对象');
    return;
  }

  let nextBaseMap = null;
  let nextSnapshot = null;

  try {
    const rt = await loadRuntime();
    if (request !== fileEpoch) return;
    const settings = getSettings();
    // 1. Studio .worldmap.json (MapDocumentV1)
    if (parsed.schemaVersion && parsed.coordinateSystem) {
      // The compact viewer intentionally excludes the editor's schema and generator.
      const sdk = await import(new URL('./runtime/world-map-sdk.mjs', import.meta.url).href);
      if (request !== fileEpoch) return;
      const result = sdk.validateDocument(parsed);
      if (!result.ok) throw new Error('地图数据无效');
      const scene = sdk.buildRenderScene(result.document);
      nextBaseMap = sdk.mapDocumentToBaseMap(result.document, scene, { worldKey: 'main' });
      nextSnapshot = sdk.mapDocumentToSnapshotAtTick(result.document, scene, {
        worldKey: 'main',
        spoilers: !settings.blindPlay,
      });
    } else if (parsed.baseMap && typeof parsed.baseMap === 'object') {
      // 2. Bundle { baseMap, snapshot? }
      const bmRes = rt.validateBaseMapDocument(parsed.baseMap);
      if (!bmRes?.ok || !bmRes.value) {
        setStatus('导入失败：baseMap 校验未通过，已保留当前地图');
        return;
      }
      nextBaseMap = bmRes.value;
      if (parsed.snapshot && typeof parsed.snapshot === 'object') {
        const snapRes = rt.validateSnapshotAtTick(parsed.snapshot);
        if (!snapRes?.ok || !snapRes.value) {
          setStatus('导入失败：snapshot 校验未通过，已保留当前地图');
          return;
        }
        nextSnapshot = snapRes.value;
      } else {
        nextSnapshot = makeEmptySnapshot(nextBaseMap.originTick ?? 0, !settings.blindPlay);
      }
    } else {
      // 3. Bare BaseMapDocument
      const bmRes = rt.validateBaseMapDocument(parsed);
      if (!bmRes?.ok || !bmRes.value) {
        setStatus('导入失败：不支持的 JSON 格式（需 .worldmap.json 或 BaseMapDocument）');
        return;
      }
      nextBaseMap = bmRes.value;
      nextSnapshot = makeEmptySnapshot(nextBaseMap.originTick ?? 0, !settings.blindPlay);
    }
  } catch {
    if (request !== fileEpoch) return;
    setStatus('导入失败：地图数据转换出错，已保留当前地图');
    if (!activeBaseMap || !activeSnapshot) {
      const fallback = buildFallbackDemoWorld();
      activeBaseMap = fallback.baseMap;
      activeSnapshot = fallback.snapshot;
    }
    return;
  }

  activeBaseMap = nextBaseMap;
  activeSnapshot = nextSnapshot;
  activeDemoMode = 'custom';
  activePlaceId = nextBaseMap.places?.[0]?.placeId ?? null;
  const nextTick = Number.isFinite(nextSnapshot.tick) ? Math.round(nextSnapshot.tick) : 0;
  updateSettings({ currentTick: nextTick });

  if (popoverOpenRequested || activeController) {
    await openMapPopover();
  } else {
    syncPopoverHeader();
  }
  if (request !== fileEpoch) return;
  refreshBriefingPrompt();
  const label = nextBaseMap.title || file.name;
  setStatus(`已载入本地地图：${label}（${nextBaseMap.places?.length ?? 0} 地点）`);
}

function getStContext() {
  return globalThis.SillyTavern?.getContext?.() ?? null;
}

function getSettings() {
  const ctx = getStContext();
  if (!ctx) return { ...DEFAULT_SETTINGS };
  ctx.extensionSettings = ctx.extensionSettings || {};
  const existing = ctx.extensionSettings[EXT_KEY];
  if (!existing || typeof existing !== 'object') {
    ctx.extensionSettings[EXT_KEY] = { ...DEFAULT_SETTINGS };
  }
  return {
    ...DEFAULT_SETTINGS,
    ...ctx.extensionSettings[EXT_KEY],
    currentTick: cursorTick,
  };
}

function updateSettings(patch) {
  const ctx = getStContext();
  if (!ctx) return;
  ctx.extensionSettings = ctx.extensionSettings || {};
  if (Number.isFinite(patch.currentTick)) cursorTick = patch.currentTick;
  if (Object.keys(patch).every(key => key === 'currentTick')) return;
  const settings = { ...getSettings(), ...patch };
  delete settings.currentTick;
  ctx.extensionSettings[EXT_KEY] = settings;
  ctx.saveSettingsDebounced?.();
}

function setStatus(msg) {
  if (statusEl) {
    statusEl.textContent = String(msg);
  }
}

function ensureRuntimeCss() {
  if (document.getElementById(RUNTIME_CSS_ID)) return;
  const link = document.createElement('link');
  link.id = RUNTIME_CSS_ID;
  link.rel = 'stylesheet';
  link.href = new URL('./runtime/world-map-runtime.css', import.meta.url).href;
  document.head.appendChild(link);
}

async function loadRuntime() {
  ensureRuntimeCss();
  if (!runtimeModulePromise) {
    runtimeModulePromise = import(new URL('./runtime/world-map-runtime.mjs', import.meta.url).href);
  }
  return runtimeModulePromise;
}

function buildFallbackDemoWorld() {
  const baseMap = {
    schemaVersion: '1.0.0',
    mapId: 'st::default_world',
    worldKey: 'main',
    title: '绯岩古陆 · 大世界演示',
    originTick: 0,
    bounds: { width: 1600, height: 1000 },
    geometry: null,
    regions: [
      { regionId: 'reg::north', name: '北境雪脊', center: [460, 250], tags: ['highland', 'mountain'] },
      { regionId: 'reg::west', name: '苍松林地', center: [360, 560], tags: ['forest'] },
      { regionId: 'reg::center', name: '中央沃野', center: [790, 490], tags: ['plains'] },
      { regionId: 'reg::east', name: '东陵林海', center: [1160, 320], tags: ['forest', 'highland'] },
      { regionId: 'reg::highland', name: '赤岩高原', center: [940, 260], tags: ['mountain', 'highland'] },
      { regionId: 'reg::coast', name: '潮澜港湾', center: [1080, 690], tags: ['coast', 'plains'] },
    ],
    places: [
      { placeId: 'place::capital', name: '银锚王都', regionId: 'reg::center', coord: [790, 500], kind: 'capital' },
      { placeId: 'place::fort', name: '铁脊北堡', regionId: 'reg::north', coord: [470, 270], kind: 'fortress' },
      { placeId: 'place::west_town', name: '松语营地', regionId: 'reg::west', coord: [375, 565], kind: 'village' },
      { placeId: 'place::grove', name: '东陵书院', regionId: 'reg::east', coord: [1155, 330], kind: 'town' },
      { placeId: 'place::pass', name: '赤岩隘口', regionId: 'reg::highland', coord: [945, 270], kind: 'fortress' },
      { placeId: 'place::port', name: '潮澜港', regionId: 'reg::coast', coord: [1095, 695], kind: 'port' },
    ],
  };
  const snapshot = {
    tick: 0,
    clockTick: 0,
    clockLabel: '新历 412 年',
    mode: 'current',
    spoilers: false,
    factions: [
      {
        orgId: 'org::crown',
        name: '晨曦王室',
        color: '#2d6ea3',
        territoryIds: ['reg::center', 'reg::coast', 'reg::east'],
      },
      {
        orgId: 'org::warden',
        name: '北境守望团',
        color: '#b55442',
        territoryIds: ['reg::north', 'reg::west', 'reg::highland'],
      },
    ],
    terrainMutations: [],
    territories: [
      {
        id: 'terr::crown_center',
        tick: 0,
        worldKey: 'main',
        regionId: 'reg::center',
        orgId: 'org::crown',
        controlKind: 'sovereign',
      },
      {
        id: 'terr::crown_coast',
        tick: 0,
        worldKey: 'main',
        regionId: 'reg::coast',
        orgId: 'org::crown',
        controlKind: 'sovereign',
      },
      {
        id: 'terr::crown_east',
        tick: 0,
        worldKey: 'main',
        regionId: 'reg::east',
        orgId: 'org::crown',
        controlKind: 'vassal',
      },
      {
        id: 'terr::warden_north',
        tick: 0,
        worldKey: 'main',
        regionId: 'reg::north',
        orgId: 'org::warden',
        controlKind: 'sovereign',
      },
      {
        id: 'terr::warden_west',
        tick: 0,
        worldKey: 'main',
        regionId: 'reg::west',
        orgId: 'org::warden',
        controlKind: 'influence',
      },
      {
        id: 'terr::warden_highland',
        tick: 0,
        worldKey: 'main',
        regionId: 'reg::highland',
        orgId: 'org::warden',
        controlKind: 'contested',
        contestedByOrgIds: ['org::crown'],
      },
    ],
    routes: [
      {
        id: 'route::royal_rail_0',
        routeId: 'route::royal_rail',
        tick: 0,
        kind: 'railway',
        name: '北境蒸汽干线',
        waypoints: [
          { placeId: 'place::port', coord: [1095, 695] },
          { placeId: 'place::capital', coord: [790, 500] },
          { placeId: 'place::fort', coord: [470, 270] },
        ],
        status: 'building',
        progress: 0.62,
        visibility: 'public',
        playerVisible: true,
      },
      {
        id: 'route::east_road_0',
        routeId: 'route::east_road',
        tick: 0,
        kind: 'road',
        name: '林海商道',
        waypoints: [
          { placeId: 'place::capital', coord: [790, 500] },
          { placeId: 'place::pass', coord: [945, 270] },
          { placeId: 'place::grove', coord: [1155, 330] },
        ],
        status: 'active',
        progress: 1,
        visibility: 'public',
        playerVisible: true,
      },
      {
        id: 'route::sea_lane_0',
        routeId: 'route::sea_lane',
        tick: 0,
        kind: 'sea_lane',
        name: '南岸航路',
        waypoints: [
          { placeId: 'place::port', coord: [1095, 695] },
          { coord: [890, 815] },
          { coord: [620, 800] },
        ],
        status: 'active',
        progress: 1,
        visibility: 'public',
        playerVisible: true,
      },
    ],
    pins: [
      {
        pinId: 'pin::fair',
        kind: 'event',
        title: '王都春汛商市',
        placeId: 'place::capital',
        regionId: 'reg::center',
        coord: [790, 500],
        tickLo: 0,
        tickHi: 500,
        importance: 3,
        visibility: 'public',
        playerVisible: true,
      },
      {
        pinId: 'pin::secret_vault',
        kind: 'catastrophe',
        title: '沉睡裂隙（机密）',
        placeId: 'place::fort',
        regionId: 'reg::north',
        coord: [470, 270],
        tickLo: 100,
        tickHi: 500,
        importance: 5,
        visibility: 'secret',
        playerVisible: false,
      },
    ],
  };
  return { baseMap, snapshot };
}

/* WMS_BAKED_DEMO_CITY_START */
const WMS_BAKED_CITY_PACK = {"bounds":{"width":1600,"height":1000},"unitsPerLogicalUnit":3,"places":[{"placeId":"lm-ent-floor-1f-lm-palace","name":"星穹王宫","regionId":"dist::0","coord":[812,358],"kind":"capital"},{"placeId":"lm-ent-floor-1f-lm-harbor","name":"银锚港务厅","regionId":"dist::1","coord":[821,664],"kind":"port"},{"placeId":"lm-ent-floor-1f-lm-market","name":"中央商市广场","regionId":"dist::2","coord":[1190,279],"kind":"town"},{"placeId":"lm-ent-floor-1f-lm-northgate","name":"北门瓮城","regionId":"dist::3","coord":[1285,309],"kind":"town"}],"regions":[{"regionId":"dist::0","name":"北岸宫廷学府区","center":[851,331],"tags":["core"]},{"regionId":"dist::1","name":"西苑白银贵族区","center":[480,483],"tags":["residential"]},{"regionId":"dist::2","name":"石桥金麦商贸区","center":[1118,525],"tags":["commercial"]},{"regionId":"dist::3","name":"河畔港务工坊区","center":[859,702],"tags":["workshop"]},{"regionId":"dist::4","name":"南岸暗渠贫民区","center":[1119,755],"tags":["residential"]},{"regionId":"dist::5","name":"东关民居坊","center":[1320,587],"tags":["residential"]},{"regionId":"dist::6","name":"北门居民坊","center":[850,209],"tags":["residential"]}],"data":{"meta":{"settlementKind":"city","style":"walled_city","morphology":"river_metropolis","cityScale":"grand_city","prosperity":"bustling","metersPerUnit":3,"fineBuildingSeed":"silver-anchor-capital-v1","coreCenter":[884,507],"wall":{"outerRing":[[1479,507],[1479,537],[1475,567],[1466,596],[1453,624],[1436,651],[1416,677],[1394,701],[1370,725],[1344,747],[1316,768],[1286,788],[1254,807],[1219,823],[1181,836],[1140,846],[1098,853],[1054,854],[1009,852],[965,845],[923,834],[884,819],[848,806],[812,803],[777,797],[742,791],[708,782],[676,773],[644,761],[614,749],[585,735],[559,720],[534,704],[507,690],[464,681],[423,669],[383,654],[348,635],[318,613],[295,589],[280,563],[272,535],[272,507],[278,479],[289,452],[305,425],[325,400],[347,376],[371,353],[397,331],[424,310],[452,290],[482,270],[513,252],[545,235],[578,219],[613,204],[650,191],[687,180],[725,170],[765,163],[804,157],[844,154],[884,153],[924,154],[963,157],[1002,163],[1039,170],[1075,179],[1110,190],[1144,202],[1177,216],[1208,231],[1239,247],[1269,264],[1298,282],[1327,301],[1355,322],[1381,344],[1406,368],[1428,393],[1447,420],[1462,448],[1473,477],[1479,507]],"gates":[{"id":"gate-card-北门","name":"北门","position":[884,153],"angle":-1.57,"kind":"gate"},{"id":"gate-card-东门","name":"东门","position":[1479,507],"angle":-0.11,"kind":"gate"},{"id":"gate-card-南门","name":"南门","position":[884,819],"angle":1.92,"kind":"gate"},{"id":"gate-card-西门","name":"西门","position":[272,507],"angle":-3.05,"kind":"gate"}],"thickness":6.67,"ringRole":"outer","label":"外郭城墙","bastions":[[1316,768],[1140,846],[923,834],[742,791],[280,563],[305,425],[424,310],[578,219],[765,163],[963,157],[1144,202],[1298,282],[1428,393]],"segments":[[[1443,640],[1440,645],[1439,646],[1436,651],[1416,677],[1394,701],[1370,725],[1344,747],[1316,768],[1286,788],[1254,807],[1219,823],[1181,836],[1140,846],[1098,853],[1054,854],[1009,852],[965,845],[923,834],[891,822],[890,821],[879,817],[877,817],[848,806],[812,803],[777,797],[742,791],[708,782],[676,773],[644,761],[614,749],[600,742],[599,742],[593,739]],[[330,622],[325,618],[324,617],[318,613],[295,589],[280,563],[272,535],[272,515],[272,513],[272,507],[273,501],[273,500],[278,479],[289,452],[305,425],[325,400],[347,376],[371,353],[397,331],[424,310],[452,290],[482,270],[513,252],[545,235],[578,219],[613,204],[650,191],[687,180],[725,170],[765,163],[804,157],[844,154],[877,153],[878,153],[884,153],[890,153],[892,153],[924,154],[963,157],[1002,163],[1039,170],[1075,179],[1110,190],[1144,202],[1177,216],[1208,231],[1239,247],[1269,264],[1298,282],[1327,301],[1355,322],[1381,344],[1406,368],[1428,393],[1447,420],[1462,448],[1473,477],[1477,500],[1478,501],[1479,507],[1479,513],[1479,515],[1479,537],[1477,552],[1477,554],[1476,560]]],"watergateTowers":[[1443,640],[593,739],[330,622],[1476,560]]},"walls":[{"outerRing":[[1479,507],[1479,537],[1475,567],[1466,596],[1453,624],[1436,651],[1416,677],[1394,701],[1370,725],[1344,747],[1316,768],[1286,788],[1254,807],[1219,823],[1181,836],[1140,846],[1098,853],[1054,854],[1009,852],[965,845],[923,834],[884,819],[848,806],[812,803],[777,797],[742,791],[708,782],[676,773],[644,761],[614,749],[585,735],[559,720],[534,704],[507,690],[464,681],[423,669],[383,654],[348,635],[318,613],[295,589],[280,563],[272,535],[272,507],[278,479],[289,452],[305,425],[325,400],[347,376],[371,353],[397,331],[424,310],[452,290],[482,270],[513,252],[545,235],[578,219],[613,204],[650,191],[687,180],[725,170],[765,163],[804,157],[844,154],[884,153],[924,154],[963,157],[1002,163],[1039,170],[1075,179],[1110,190],[1144,202],[1177,216],[1208,231],[1239,247],[1269,264],[1298,282],[1327,301],[1355,322],[1381,344],[1406,368],[1428,393],[1447,420],[1462,448],[1473,477],[1479,507]],"gates":[{"id":"gate-card-北门","name":"北门","position":[884,153],"angle":-1.57,"kind":"gate"},{"id":"gate-card-东门","name":"东门","position":[1479,507],"angle":-0.11,"kind":"gate"},{"id":"gate-card-南门","name":"南门","position":[884,819],"angle":1.92,"kind":"gate"},{"id":"gate-card-西门","name":"西门","position":[272,507],"angle":-3.05,"kind":"gate"}],"thickness":6.67,"ringRole":"outer","label":"外郭城墙","bastions":[[1316,768],[1140,846],[923,834],[742,791],[280,563],[305,425],[424,310],[578,219],[765,163],[963,157],[1144,202],[1298,282],[1428,393]],"segments":[[[1443,640],[1440,645],[1439,646],[1436,651],[1416,677],[1394,701],[1370,725],[1344,747],[1316,768],[1286,788],[1254,807],[1219,823],[1181,836],[1140,846],[1098,853],[1054,854],[1009,852],[965,845],[923,834],[891,822],[890,821],[879,817],[877,817],[848,806],[812,803],[777,797],[742,791],[708,782],[676,773],[644,761],[614,749],[600,742],[599,742],[593,739]],[[330,622],[325,618],[324,617],[318,613],[295,589],[280,563],[272,535],[272,515],[272,513],[272,507],[273,501],[273,500],[278,479],[289,452],[305,425],[325,400],[347,376],[371,353],[397,331],[424,310],[452,290],[482,270],[513,252],[545,235],[578,219],[613,204],[650,191],[687,180],[725,170],[765,163],[804,157],[844,154],[877,153],[878,153],[884,153],[890,153],[892,153],[924,154],[963,157],[1002,163],[1039,170],[1075,179],[1110,190],[1144,202],[1177,216],[1208,231],[1239,247],[1269,264],[1298,282],[1327,301],[1355,322],[1381,344],[1406,368],[1428,393],[1447,420],[1462,448],[1473,477],[1477,500],[1478,501],[1479,507],[1479,513],[1479,515],[1479,537],[1477,552],[1477,554],[1476,560]]],"watergateTowers":[[1443,640],[593,739],[330,622],[1476,560]]},{"outerRing":[[1053,334],[1056,345],[1059,356],[1062,367],[1065,378],[1068,388],[1071,399],[1063,411],[1056,423],[1049,434],[1041,446],[1034,458],[1027,469],[1010,477],[993,485],[976,492],[959,500],[942,508],[925,515],[905,516],[885,516],[865,517],[844,517],[824,517],[804,518],[792,514],[781,510],[769,506],[757,502],[745,498],[733,494],[721,487],[709,480],[696,473],[684,466],[671,458],[659,451],[647,442],[635,434],[624,425],[612,416],[600,407],[588,398],[579,387],[570,377],[561,367],[552,356],[543,346],[534,336],[535,326],[537,317],[538,307],[539,297],[540,288],[541,278],[555,270],[570,261],[584,253],[598,245],[613,237],[627,228],[641,224],[654,219],[668,214],[682,209],[695,204],[709,199],[729,198],[749,196],[769,194],[790,193],[810,191],[830,189],[843,190],[857,191],[870,192],[884,193],[897,194],[910,194],[926,202],[941,209],[957,216],[972,224],[987,231],[1003,238],[1008,248],[1014,257],[1020,266],[1025,275],[1031,284],[1036,293],[1039,300],[1042,307],[1045,313],[1047,320],[1050,327],[1053,334]],"gates":[{"id":"gate-x-1-0","name":"宫城侧门","position":[878,192],"angle":-1.51,"kind":"gate"},{"id":"gate-x-1-1","name":"宫城侧门","position":[1063,411],"angle":0.56,"kind":"gate"},{"id":"gate-x-1-2","name":"宫城侧门","position":[579,387],"angle":2.42,"kind":"gate"}],"thickness":5.33,"ringRole":"palace","label":"宫城墙","bastions":[[1053,334],[804,518],[709,480],[612,416],[534,336],[570,261],[682,209],[830,189],[941,209],[1025,275]],"segments":[[[867,517],[861,517],[860,517],[804,518],[733,494],[659,451],[588,398],[584,392],[583,391],[575,382],[574,381],[534,336],[541,278],[627,228],[709,199],[830,189],[870,192],[872,192],[884,193],[885,193],[910,194],[1003,238],[1036,293],[1053,334],[1071,399],[1067,404],[1067,406],[1060,416],[1059,417],[1041,447],[1040,448],[1037,453]]],"watergateTowers":[[867,517],[1037,453]]}],"waterFeatures":[{"id":"wf-main-river","kind":"river","polygon":[[-16,543],[8,548],[32,553],[57,559],[81,565],[106,571],[130,578],[154,586],[179,594],[203,602],[227,610],[252,616],[277,623],[302,628],[326,634],[350,639],[374,643],[398,647],[421,650],[444,652],[466,654],[488,654],[510,654],[532,653],[553,651],[575,648],[597,644],[620,639],[643,632],[666,625],[689,616],[713,606],[737,595],[762,584],[786,572],[811,559],[835,546],[860,534],[885,521],[910,509],[935,498],[960,488],[986,479],[1011,471],[1036,465],[1062,461],[1088,458],[1113,458],[1139,459],[1164,461],[1190,466],[1215,472],[1240,479],[1265,487],[1290,496],[1315,506],[1340,517],[1365,527],[1390,538],[1415,549],[1439,559],[1464,569],[1489,579],[1513,587],[1537,595],[1560,602],[1584,609],[1607,614],[1630,619],[1610,699],[1585,692],[1560,683],[1535,673],[1510,662],[1486,649],[1462,637],[1438,623],[1415,610],[1391,596],[1368,583],[1344,570],[1321,558],[1298,546],[1274,535],[1251,526],[1228,518],[1205,511],[1182,506],[1159,502],[1136,500],[1114,500],[1091,501],[1069,504],[1046,509],[1023,515],[1000,522],[977,531],[954,541],[931,553],[908,565],[885,579],[861,593],[838,607],[814,622],[790,636],[766,651],[742,665],[718,678],[693,691],[668,702],[643,712],[617,720],[591,727],[564,732],[538,735],[511,736],[485,735],[459,733],[433,728],[407,722],[382,715],[357,707],[333,697],[309,687],[285,677],[262,667],[238,656],[215,646],[191,637],[167,629],[143,621],[119,614],[96,607],[72,601],[48,595],[24,589],[1,584],[-24,581],[-16,543]],"centerline":[[-20,562],[4,566],[28,571],[52,577],[76,583],[101,589],[125,596],[149,604],[173,611],[197,620],[221,628],[245,636],[269,645],[294,653],[318,661],[342,668],[366,675],[390,681],[414,686],[438,690],[462,693],[486,695],[511,695],[535,694],[559,692],[583,688],[607,682],[631,675],[655,667],[679,658],[704,647],[728,636],[752,623],[776,610],[800,597],[824,583],[848,570],[872,556],[896,543],[921,531],[945,520],[969,510],[993,501],[1017,493],[1041,487],[1065,483],[1089,480],[1114,479],[1138,480],[1162,482],[1186,486],[1210,491],[1234,498],[1258,507],[1282,516],[1306,526],[1331,537],[1355,549],[1379,561],[1403,573],[1427,585],[1451,596],[1475,608],[1499,618],[1524,628],[1548,638],[1572,646],[1596,653],[1620,659]],"bridges":[{"position":[330,664],"angle":1.87,"width":6.67,"length":62.68},{"position":[870,557],"angle":1.07,"width":6.67,"length":57.8},{"position":[1221,495],"angle":1.85,"width":6.67,"length":47.58}],"piers":[[[422,727],[428,728],[430,714],[424,713],[422,727]],[[776,573],[782,570],[789,583],[783,586],[776,573]],[[1081,505],[1087,504],[1086,490],[1079,491],[1081,505]]],"sandbars":[[[578,689],[579,691],[577,693],[571,696],[564,697],[557,700],[550,703],[543,705],[536,704],[529,701],[526,699],[526,696],[528,693],[532,688],[535,684],[540,682],[547,682],[556,683],[563,685],[569,686],[573,687],[576,688],[578,689]],[[440,695],[437,697],[434,698],[429,700],[423,702],[415,704],[406,706],[399,706],[394,703],[391,697],[389,690],[387,684],[387,682],[390,680],[396,680],[404,681],[411,684],[418,687],[425,688],[432,689],[438,692],[441,694],[440,695]]],"riverWidths":[38.96,37.06,37.06,37.06,37.06,37.06,37.06,37.06,37.06,37.06,38.06,42.06,46.5,51.22,56.08,60.92,65.54,69.8,73.6,76.78,79.28,81.04,82.04,82.3,81.82,80.68,78.96,76.76,74.22,71.4,68.46,65.48,62.58,59.82,57.26,54.96,52.94,51.2,49.7,48.44,47.4,46.5,45.7,45,44.32,43.68,43.06,42.46,41.9,41.44,41.12,40.98,41.1,41.52,42.32,43.54,45.2,47.32,49.88,52.86,56.18,59.8,63.58,67.42,71.2,74.76,77.96,80.7,82.66]}],"landmarks":[{"id":"lm-palace","entityId":"lm-ent-floor-1f-lm-palace","name":"星穹王宫","category":"palace","size":"monumental","position":[812,358],"footprint":[[776,332],[848,332],[848,384],[776,384],[776,332]],"courtyard":[[796,346],[828,346],[828,370],[797,370],[796,346]],"wings":[[[774,333],[794,333],[794,383],[774,383],[774,333]],[[830,333],[850,333],[851,383],[830,383],[830,333]],[[786,335],[838,335],[838,349],[786,349],[786,335]]],"accentColor":"#cb7e68","roofColor":"#d48a74","summary":"俯瞰全城的统治中枢，重兵把守的石砌宫廷与议政大厅。"},{"id":"lm-harbor","entityId":"lm-ent-floor-1f-lm-harbor","name":"银锚港务厅","category":"harbor","size":"large","position":[821,664],"footprint":[[799,645],[845,649],[842,683],[796,679],[799,645]],"wings":[[[801,650],[814,651],[812,676],[799,676],[801,650]]],"accentColor":"#6c9da8","roofColor":"#77a7b2","summary":"桅杆如林的货栈与栈桥泊位，远洋商船与快艇在此装卸补给。"},{"id":"lm-market","entityId":"lm-ent-floor-1f-lm-market","name":"中央商市广场","category":"market","size":"large","position":[1190,279],"footprint":[[1168,260],[1214,264],[1211,298],[1165,294],[1168,260]],"wings":[[[1170,262],[1180,263],[1177,293],[1167,292],[1170,262]],[[1203,265],[1213,266],[1210,296],[1200,295],[1203,265]]],"accentColor":"#ca9854","roofColor":"#d4a25e","summary":"商队云集、帐篷林立的繁华贸易中枢，从日常补给到奇珍异宝一应俱全。"},{"id":"lm-northgate","entityId":"lm-ent-floor-1f-lm-northgate","name":"北门瓮城","category":"guardhouse","size":"medium","position":[1285,309],"footprint":[[1269,296],[1301,297],[1300,321],[1268,320],[1269,296]],"wings":[[[1271,299],[1280,299],[1279,318],[1270,317],[1271,299]]],"accentColor":"#989da2","roofColor":"#a3a8ad","summary":"城防军驻扎与轮值巡逻的石砌营垒，设有兵器库、瞭望台与拘留牢房。"}],"districtLabels":[{"name":"北岸宫廷学府区","position":[851,331],"kind":"core","zoneArchetype":"royal_civic"},{"name":"西苑白银贵族区","position":[480,483],"kind":"residential","zoneArchetype":"noble_wealthy"},{"name":"石桥金麦商贸区","position":[1118,525],"kind":"commercial","zoneArchetype":"commercial_bustling"},{"name":"河畔港务工坊区","position":[859,702],"kind":"workshop","zoneArchetype":"workshop_harbor"},{"name":"南岸暗渠贫民区","position":[1119,755],"kind":"residential","zoneArchetype":"slum_tenement"},{"name":"东关民居坊","position":[1320,587],"kind":"residential","zoneArchetype":"residential_middle"},{"name":"北门居民坊","position":[850,209],"kind":"residential","zoneArchetype":"residential_middle"}],"marketStalls":[{"center":[1001,700],"angle":-1.45,"width":2.49,"height":1,"awningColor":"#c28668"},{"center":[1001,697],"angle":-1.52,"width":1.78,"height":1,"awningColor":"#b89a72"},{"center":[1002,694],"angle":-1.49,"width":2.14,"height":1,"awningColor":"#9ea998"},{"center":[1002,687],"angle":-1.48,"width":2.1,"height":1,"awningColor":"#b58d78"},{"center":[1002,684],"angle":-1.52,"width":1.86,"height":2,"awningColor":"#c5aa7e"},{"center":[1002,681],"angle":-1.5,"width":1.7,"height":2,"awningColor":"#99a5a8"},{"center":[1004,700],"angle":-1.47,"width":2.37,"height":1,"awningColor":"#c28668"},{"center":[1004,697],"angle":-1.46,"width":1.93,"height":1,"awningColor":"#b89a72"},{"center":[1004,694],"angle":-1.44,"width":2.42,"height":1,"awningColor":"#9ea998"},{"center":[1004,687],"angle":-1.44,"width":1.72,"height":2,"awningColor":"#b58d78"},{"center":[1005,684],"angle":-1.51,"width":1.82,"height":2,"awningColor":"#c5aa7e"},{"center":[1005,681],"angle":-1.54,"width":2,"height":2,"awningColor":"#99a5a8"},{"center":[1006,701],"angle":-1.53,"width":1.7,"height":1,"awningColor":"#c28668"},{"center":[1006,697],"angle":-1.46,"width":2.25,"height":1,"awningColor":"#b89a72"},{"center":[1007,694],"angle":-1.45,"width":1.65,"height":1,"awningColor":"#9ea998"},{"center":[1007,688],"angle":-1.44,"width":2.27,"height":1,"awningColor":"#b58d78"},{"center":[1007,684],"angle":-1.49,"width":2.03,"height":2,"awningColor":"#c5aa7e"},{"center":[1008,681],"angle":-1.5,"width":1.92,"height":1,"awningColor":"#99a5a8"},{"center":[1009,701],"angle":-1.48,"width":2.37,"height":1,"awningColor":"#c28668"},{"center":[1010,698],"angle":-1.47,"width":2.38,"height":1,"awningColor":"#b89a72"},{"center":[1010,694],"angle":-1.49,"width":2.37,"height":1,"awningColor":"#9ea998"},{"center":[1011,688],"angle":-1.49,"width":2.27,"height":1,"awningColor":"#b58d78"},{"center":[1011,685],"angle":-1.46,"width":2.34,"height":1,"awningColor":"#c5aa7e"},{"center":[1011,681],"angle":-1.48,"width":1.85,"height":1,"awningColor":"#99a5a8"},{"center":[1012,701],"angle":-1.49,"width":1.87,"height":1,"awningColor":"#c28668"},{"center":[1012,698],"angle":-1.46,"width":2.39,"height":1,"awningColor":"#b89a72"},{"center":[1168,298],"angle":3.05,"width":2.4,"height":1,"awningColor":"#9ea998"},{"center":[1164,298],"angle":3.12,"width":2.24,"height":2,"awningColor":"#b58d78"},{"center":[1161,299],"angle":3.12,"width":1.64,"height":2,"awningColor":"#c5aa7e"},{"center":[1155,299],"angle":3.1,"width":1.82,"height":1,"awningColor":"#99a5a8"},{"center":[1151,299],"angle":3.07,"width":2.17,"height":2,"awningColor":"#c28668"},{"center":[1148,299],"angle":3.05,"width":2.28,"height":1,"awningColor":"#b89a72"},{"center":[1161,296],"angle":3.07,"width":2.37,"height":1,"awningColor":"#9ea998"},{"center":[1155,296],"angle":3.08,"width":1.84,"height":2,"awningColor":"#b58d78"},{"center":[1151,297],"angle":3.09,"width":2.16,"height":2,"awningColor":"#c5aa7e"},{"center":[1148,297],"angle":3.08,"width":1.63,"height":1,"awningColor":"#99a5a8"},{"center":[1161,294],"angle":3.11,"width":2.14,"height":2,"awningColor":"#c28668"},{"center":[1155,294],"angle":3.05,"width":1.73,"height":2,"awningColor":"#b89a72"},{"center":[1151,294],"angle":3.12,"width":1.94,"height":1,"awningColor":"#9ea998"},{"center":[1148,294],"angle":3.11,"width":2.07,"height":1,"awningColor":"#b58d78"},{"center":[1161,290],"angle":3.1,"width":2.34,"height":2,"awningColor":"#c5aa7e"},{"center":[1154,290],"angle":3.05,"width":2.27,"height":1,"awningColor":"#99a5a8"},{"center":[1151,291],"angle":3.13,"width":1.66,"height":2,"awningColor":"#c28668"},{"center":[1148,291],"angle":3.07,"width":2.37,"height":1,"awningColor":"#b89a72"},{"center":[1161,287],"angle":3.07,"width":2.13,"height":1,"awningColor":"#9ea998"},{"center":[1154,288],"angle":3.05,"width":2.37,"height":2,"awningColor":"#b58d78"},{"center":[1151,288],"angle":3.1,"width":2.21,"height":1,"awningColor":"#c5aa7e"},{"center":[1147,288],"angle":3.1,"width":2.27,"height":1,"awningColor":"#99a5a8"},{"center":[1161,285],"angle":3.09,"width":2.17,"height":1,"awningColor":"#c28668"},{"center":[1154,285],"angle":3.12,"width":1.82,"height":1,"awningColor":"#b89a72"},{"center":[1151,286],"angle":3.12,"width":2.46,"height":1,"awningColor":"#9ea998"},{"center":[1147,285],"angle":3.13,"width":1.82,"height":1,"awningColor":"#b58d78"},{"center":[1166,257],"angle":-1.64,"width":2.05,"height":2,"awningColor":"#c5aa7e"},{"center":[1252,323],"angle":-1.47,"width":2.06,"height":2,"awningColor":"#99a5a8"},{"center":[1253,320],"angle":-1.52,"width":2.24,"height":1,"awningColor":"#c28668"},{"center":[1253,317],"angle":-1.53,"width":2.08,"height":1,"awningColor":"#b89a72"},{"center":[1253,310],"angle":-1.48,"width":2.12,"height":2,"awningColor":"#9ea998"},{"center":[1253,307],"angle":-1.46,"width":2.08,"height":1,"awningColor":"#b58d78"},{"center":[1254,304],"angle":-1.5,"width":1.97,"height":1,"awningColor":"#c5aa7e"},{"center":[1255,324],"angle":-1.46,"width":2.2,"height":1,"awningColor":"#99a5a8"},{"center":[1255,320],"angle":-1.45,"width":1.68,"height":1,"awningColor":"#c28668"},{"center":[1255,317],"angle":-1.53,"width":2.35,"height":1,"awningColor":"#b89a72"},{"center":[1256,310],"angle":-1.52,"width":2.24,"height":1,"awningColor":"#9ea998"},{"center":[1256,307],"angle":-1.53,"width":1.92,"height":1,"awningColor":"#b58d78"},{"center":[1256,304],"angle":-1.53,"width":1.73,"height":1,"awningColor":"#c5aa7e"},{"center":[1257,324],"angle":-1.47,"width":2.42,"height":1,"awningColor":"#99a5a8"},{"center":[1258,320],"angle":-1.5,"width":1.88,"height":1,"awningColor":"#c28668"},{"center":[1258,317],"angle":-1.46,"width":1.74,"height":1,"awningColor":"#b89a72"},{"center":[1258,311],"angle":-1.45,"width":1.81,"height":1,"awningColor":"#9ea998"},{"center":[1259,307],"angle":-1.48,"width":2.35,"height":1,"awningColor":"#b58d78"},{"center":[1259,304],"angle":-1.52,"width":2.31,"height":1,"awningColor":"#c5aa7e"},{"center":[1261,324],"angle":-1.45,"width":1.71,"height":1,"awningColor":"#99a5a8"},{"center":[1261,321],"angle":-1.48,"width":2.3,"height":1,"awningColor":"#c28668"},{"center":[1261,317],"angle":-1.53,"width":1.63,"height":1,"awningColor":"#b89a72"},{"center":[1262,311],"angle":-1.5,"width":1.87,"height":2,"awningColor":"#9ea998"},{"center":[1262,308],"angle":-1.49,"width":2.49,"height":1,"awningColor":"#b58d78"},{"center":[1262,305],"angle":-1.54,"width":1.95,"height":2,"awningColor":"#c5aa7e"},{"center":[1263,324],"angle":-1.48,"width":2.39,"height":1,"awningColor":"#99a5a8"},{"center":[1263,321],"angle":-1.45,"width":1.66,"height":1,"awningColor":"#c28668"},{"center":[324,705],"angle":-2.84,"width":2.42,"height":1,"awningColor":"#b89a72"},{"center":[321,704],"angle":-2.86,"width":1.95,"height":1,"awningColor":"#9ea998"},{"center":[315,702],"angle":-2.81,"width":2.25,"height":1,"awningColor":"#b58d78"},{"center":[312,701],"angle":-2.88,"width":2.36,"height":2,"awningColor":"#c5aa7e"},{"center":[326,699],"angle":-2.79,"width":2.05,"height":1,"awningColor":"#99a5a8"},{"center":[323,698],"angle":-2.86,"width":1.92,"height":1,"awningColor":"#c28668"},{"center":[317,697],"angle":-2.8,"width":2.23,"height":1,"awningColor":"#b89a72"},{"center":[314,696],"angle":-2.87,"width":2.02,"height":1,"awningColor":"#9ea998"},{"center":[1224,461],"angle":0.26,"width":1.67,"height":2,"awningColor":"#b58d78"},{"center":[1227,462],"angle":0.26,"width":1.73,"height":1,"awningColor":"#c5aa7e"},{"center":[1234,464],"angle":0.28,"width":1.89,"height":1,"awningColor":"#99a5a8"},{"center":[1236,465],"angle":0.27,"width":1.82,"height":1,"awningColor":"#c28668"},{"center":[1222,467],"angle":0.26,"width":1.71,"height":1,"awningColor":"#b89a72"},{"center":[1226,468],"angle":0.29,"width":1.74,"height":1,"awningColor":"#9ea998"},{"center":[1232,469],"angle":0.26,"width":2.32,"height":1,"awningColor":"#b58d78"},{"center":[1235,470],"angle":0.24,"width":1.87,"height":1,"awningColor":"#c5aa7e"},{"center":[792,674],"angle":-3.07,"width":1.99,"height":1,"awningColor":"#99a5a8"}],"microContours":[{"elevationMeters":55,"isIndex":false,"polylines":[[[1600,574],[1565,560],[1551,554],[1545,551],[1529,540],[1500,523],[1479,511],[1465,504],[1450,496],[1436,487],[1418,473],[1396,454],[1382,441],[1375,435],[1357,428],[1329,421],[1300,419],[1271,422],[1243,426],[1214,430],[1186,432],[1157,433],[1132,436],[1111,442],[1103,458],[1109,486],[1119,504],[1135,511],[1153,524],[1172,545],[1186,560],[1195,569],[1212,583],[1237,602],[1251,613],[1255,616],[1271,619],[1300,623],[1329,627],[1357,631],[1386,639],[1414,650],[1435,658],[1447,664],[1462,671],[1478,679],[1500,692],[1529,710],[1545,720],[1548,721],[1563,727],[1600,743]],[[0,659],[13,665],[27,671],[47,680],[71,687],[100,693],[128,702],[157,716],[171,722],[171,722],[186,730],[214,746],[243,757],[271,764],[296,770],[318,775],[332,779],[339,781],[357,782],[386,782],[414,787],[443,797],[471,801],[500,797],[528,791],[554,782],[569,778],[571,777],[586,773],[614,765],[643,756],[671,746],[700,738],[729,732],[746,728],[751,724],[766,712],[789,691],[803,678],[808,670],[815,653],[824,625],[821,606],[807,596],[786,593],[757,597],[729,601],[700,604],[671,605],[643,605],[621,606],[606,609],[592,612],[578,615],[557,617],[529,619],[507,617],[491,613],[477,609],[464,605],[443,603],[414,601],[386,599],[357,598],[329,592],[300,581],[271,572],[243,565],[222,560],[207,557],[193,554],[179,550],[157,545],[129,538],[100,529],[71,519],[51,510],[38,503],[23,495],[0,482]]]},{"elevationMeters":70,"isIndex":true,"polylines":[[[0,148],[7,120],[15,97],[27,69],[25,53],[0,44]],[[1195,46],[1186,52],[1182,69],[1182,97],[1181,125],[1180,153],[1184,172],[1195,183],[1214,186],[1243,179],[1261,173],[1269,169],[1276,153],[1283,125],[1279,100],[1264,79],[1251,65],[1239,59],[1224,52],[1208,46],[1195,46]],[[339,109],[332,110],[325,125],[317,153],[321,170],[336,176],[357,188],[386,206],[414,209],[443,196],[466,184],[484,173],[484,163],[466,157],[443,150],[414,142],[388,132],[365,118],[351,110],[346,109],[339,109]],[[1600,526],[1572,506],[1557,491],[1548,473],[1537,459],[1526,449],[1512,437],[1494,422],[1476,409],[1458,395],[1443,387],[1434,383],[1414,375],[1386,364],[1357,354],[1329,344],[1311,337],[1304,335],[1290,330],[1268,323],[1243,320],[1214,323],[1195,327],[1184,331],[1169,336],[1152,342],[1129,347],[1100,351],[1071,351],[1043,347],[1020,356],[1002,378],[987,401],[977,426],[970,440],[968,443],[954,451],[928,463],[900,474],[871,482],[852,489],[840,496],[826,505],[809,514],[786,523],[757,534],[729,543],[701,551],[687,556],[686,556],[671,557],[643,560],[614,565],[586,573],[557,576],[529,573],[502,568],[478,560],[463,555],[459,552],[443,552],[414,554],[386,554],[357,551],[329,544],[300,532],[271,523],[243,515],[220,508],[202,503],[188,496],[177,488],[157,481],[129,473],[100,465],[71,455],[54,449],[48,446],[34,438],[0,419]],[[1600,805],[1557,787],[1541,780],[1538,779],[1523,770],[1498,755],[1479,741],[1465,729],[1451,718],[1436,711],[1414,701],[1386,688],[1357,682],[1329,680],[1300,681],[1271,685],[1248,681],[1229,672],[1215,664],[1205,657],[1192,643],[1177,622],[1163,604],[1149,590],[1132,577],[1109,563],[1095,554],[1089,552],[1075,552],[1054,554],[1040,556],[1032,557],[1014,564],[986,576],[957,588],[929,600],[913,607],[910,610],[898,625],[878,653],[865,672],[860,683],[852,697],[841,714],[827,733],[809,753],[791,767],[773,774],[759,784],[748,796],[729,803],[700,805],[671,809],[643,816],[621,823],[606,830],[592,836],[578,842],[557,849],[529,859],[500,863],[471,862],[443,863],[414,864],[386,870],[357,880],[329,879],[300,867],[275,854],[253,840],[239,832],[232,829],[214,825],[186,820],[161,807],[139,788],[125,775],[118,771],[100,763],[71,752],[51,740],[37,728],[23,719],[0,708]],[[0,932],[11,900],[11,886],[0,875]],[[1292,1000],[1304,958],[1295,940],[1270,932],[1253,932],[1246,940],[1240,958],[1233,1000]]]},{"elevationMeters":85,"isIndex":false,"polylines":[[[182,0],[217,3],[243,7],[271,12],[300,24],[329,42],[357,52],[386,53],[407,40],[430,0]],[[671,0],[682,35],[696,49],[716,53],[716,64],[696,81],[685,95],[683,106],[683,112],[685,113],[700,119],[729,131],[756,130],[781,118],[782,97],[758,69],[747,42],[750,0]],[[931,0],[961,23],[982,36],[1004,49],[1018,59],[1025,66],[1032,66],[1038,59],[1053,46],[1075,26],[1088,12],[1095,0]],[[1426,0],[1428,0],[1429,0],[1429,0]],[[1600,275],[1575,235],[1563,208],[1554,181],[1548,166],[1545,164],[1529,161],[1500,158],[1480,158],[1469,164],[1455,177],[1437,197],[1423,211],[1411,218],[1397,234],[1380,258],[1371,272],[1369,276],[1369,278],[1371,279],[1386,281],[1414,285],[1443,288],[1471,291],[1498,303],[1523,323],[1537,335],[1541,337],[1557,344],[1600,359]],[[160,245],[136,267],[136,289],[160,310],[178,324],[192,330],[206,338],[221,349],[231,349],[237,338],[237,330],[231,322],[222,308],[209,288],[194,267],[179,245],[160,245]],[[681,325],[671,330],[657,338],[638,347],[614,352],[586,352],[557,348],[529,340],[500,347],[471,368],[455,381],[452,386],[451,403],[452,431],[454,445],[456,447],[466,461],[484,487],[498,502],[509,507],[529,513],[557,520],[583,518],[607,506],[622,499],[626,496],[635,496],[649,499],[664,501],[678,502],[690,502],[700,501],[714,498],[733,494],[757,484],[786,468],[805,456],[816,448],[825,431],[832,403],[827,378],[809,358],[794,344],[781,337],[766,330],[751,324],[729,321],[700,322],[681,325]],[[282,411],[276,433],[276,446],[282,448],[290,448],[298,446],[298,433],[290,411],[282,411]],[[963,653],[946,662],[936,681],[933,708],[934,736],[941,764],[951,781],[965,787],[981,801],[1000,823],[1015,845],[1024,869],[1043,873],[1071,858],[1087,846],[1090,838],[1092,819],[1091,792],[1093,764],[1097,736],[1096,708],[1092,681],[1089,665],[1087,661],[1071,654],[1043,644],[1014,641],[986,646],[963,653]],[[1312,773],[1308,776],[1308,780],[1312,785],[1327,799],[1351,822],[1365,835],[1369,837],[1383,851],[1405,876],[1419,891],[1425,896],[1443,899],[1471,902],[1492,900],[1505,892],[1505,875],[1492,848],[1471,836],[1443,839],[1424,839],[1416,835],[1401,823],[1381,801],[1369,787],[1364,781],[1350,776],[1326,773],[1312,773]],[[293,1000],[288,996],[271,995],[243,996],[219,984],[200,958],[186,942],[176,936],[166,936],[156,942],[149,958],[140,1000]],[[696,1000],[688,988],[673,974],[646,954],[632,944],[630,943],[614,940],[586,933],[561,933],[540,941],[537,958],[557,1000]],[[672,1000],[640,961],[618,961],[587,1000]]]}]},"b":[[6,0,[768,389,856,389,866,412,758,412,768,389]],[2,5,[1094,834,1097,848,1083,848,1084,835,1094,834],0,0,0,0],[2,5,[1096,834,1107,834,1105,846,1099,847,1096,834],0,0,0,0],[2,5,[1108,822,1107,832,1085,833,1086,818,1108,822],0,0,0,0],[2,5,[1115,824,1116,823,1130,825,1132,843,1120,844,1115,824],0,0,0,0],[2,5,[1108,834,1116,837,1118,844,1106,846,1108,834],0,0,0,0],[7,5,[1108,832,1110,822,1113,823,1116,835,1108,832],0,0,0,0],[2,5,[1115,814,1114,813,1118,796,1128,796,1129,811,1115,814],0,0,0,0],[2,5,[1113,816,1129,812,1130,824,1112,821,1113,816],0,0,0,0],[2,5,[1099,795,1098,818,1086,817,1089,795,1099,795],0,0,0,0],[2,5,[1100,805,1100,795,1117,796,1113,810,1100,805],0,0,0,0],[2,5,[1100,807,1112,812,1110,820,1099,819,1100,807],0,0,0,0],[2,5,[1132,828,1147,827,1146,840,1139,841,1133,842,1132,828],0,0,0,0],[2,5,[1132,827,1131,816,1148,816,1148,825,1132,827],0,0,0,0],[2,5,[1149,828,1164,827,1165,835,1148,839,1149,828],0,0,0,0],[2,5,[1149,827,1150,816,1163,817,1164,826,1149,827],0,0,0,0],[2,5,[1149,815,1149,797,1161,798,1163,815,1149,815],0,0,0,0],[2,5,[1147,803,1147,815,1131,814,1131,806,1147,803],0,0,0,0],[2,5,[1147,802,1130,805,1130,796,1147,797,1147,802],0,0,0,0],[2,5,[1146,775,1159,779,1161,796,1147,795,1146,775],0,0,0,0],[2,5,[1130,783,1145,784,1145,795,1127,795,1130,783],0,0,0,0],[2,5,[1130,781,1133,771,1144,774,1144,782,1130,781],0,0,0,0],[2,5,[1148,774,1150,759,1157,760,1159,776,1157,776,1148,774],0,0,0,0],[2,5,[1146,773,1133,770,1136,759,1148,759,1146,773],0,0,0,0],[2,5,[1103,773,1115,773,1114,794,1105,794,1103,773],0,0,0,0],[2,5,[1101,773,1104,794,1089,793,1091,772,1101,773],0,0,0,0],[2,5,[1105,757,1116,757,1115,772,1103,771,1105,757],0,0,0,0],[2,5,[1103,757,1101,771,1092,770,1093,756,1103,757],0,0,0,0],[2,5,[1117,762,1117,758,1134,758,1132,769,1117,762],0,0,0,0],[2,5,[1117,774,1117,765,1118,764,1131,771,1130,778,1117,774],0,0,0,0],[2,5,[1116,776,1129,779,1126,795,1116,794,1116,776],0,0,0,0],[2,5,[1165,821,1173,820,1175,833,1167,835,1165,821],0,0,0,0],[2,5,[1175,819,1187,817,1188,818,1185,829,1179,831,1177,832,1175,819],0,0,0,0],[2,5,[1174,818,1165,820,1163,798,1174,797,1174,818],0,0,0,0],[2,5,[1176,817,1176,808,1190,809,1189,814,1176,817],0,0,0,0],[2,5,[1176,807,1176,797,1193,796,1190,807,1176,807],0,0,0,0],[2,5,[1174,769,1159,766,1159,760,1176,761,1174,769],0,0,0,0],[2,5,[1173,770,1171,778,1160,777,1160,768,1173,770],0,0,0,0],[2,5,[1170,780,1166,796,1163,796,1161,779,1170,780],0,0,0,0],[2,5,[1185,795,1182,780,1196,781,1193,794,1185,795],0,0,0,0],[2,5,[1183,795,1168,796,1173,779,1180,779,1183,795],0,0,0,0],[2,5,[1183,778,1187,761,1200,762,1196,779,1183,778],0,0,0,0],[2,5,[1181,778,1173,777,1178,761,1185,761,1181,778],0,0,0,0],[2,5,[1200,813,1201,812,1218,817,1218,817,1217,818,1202,823,1200,813],0,0,0,0],[2,5,[1192,809,1198,811,1201,824,1189,828,1188,827,1192,809],0,0,0,0],[2,5,[1212,806,1211,813,1192,807,1194,798,1212,806],0,0,0,0],[2,5,[1212,804,1194,796,1196,787,1214,793,1212,804],0,0,0,0],[2,3,[1212,813,1215,793,1231,798,1226,814,1221,816,1212,813],0,0,0,0],[2,5,[1215,771,1200,777,1199,776,1202,762,1214,763,1215,771],0,0,0,0],[2,5,[1214,774,1215,773,1217,791,1216,792,1208,789,1214,774],0,0,0,0],[2,5,[1210,775,1211,776,1206,788,1197,785,1198,779,1210,775],0,0,0,0],[7,5,[1224,773,1217,770,1216,763,1225,763,1224,773],0,0,0,0],[2,5,[1225,773,1227,764,1242,764,1237,778,1225,773],0,0,0,0],[2,5,[1223,794,1219,793,1217,773,1218,772,1226,775,1223,794],0,0,0,0],[2,3,[1225,794,1227,776,1237,779,1231,797,1225,794],0,0,0,0],[2,5,[1113,728,1114,719,1129,719,1130,726,1113,728],0,0,0,0],[2,5,[1112,738,1113,729,1130,728,1132,739,1112,738],0,0,0,0],[2,5,[1128,741,1132,741,1134,757,1125,756,1128,741],0,0,0,0],[2,5,[1112,740,1127,741,1123,756,1110,755,1112,740],0,0,0,0],[2,5,[1112,719,1111,727,1096,728,1097,719,1112,719],0,0,0,0],[2,5,[1111,729,1110,741,1095,737,1096,729,1111,729],0,0,0,0],[2,5,[1109,750,1108,755,1093,755,1094,748,1109,750],0,0,0,0],[2,5,[1110,742,1109,748,1094,746,1095,739,1110,742],0,0,0,0],[2,5,[1148,729,1132,730,1131,719,1145,719,1148,729],0,0,0,0],[7,5,[1148,731,1149,738,1133,734,1132,731,1148,731],0,0,0,0],[2,5,[1148,723,1147,719,1162,718,1160,727,1148,723],0,0,0,0],[2,5,[1151,738,1149,727,1150,726,1160,728,1158,740,1151,738],0,0,0,0],[2,5,[1133,736,1144,739,1141,757,1136,757,1133,736],0,0,0,0],[2,5,[1146,739,1157,741,1154,758,1143,757,1146,739],0,0,0,0],[2,5,[1142,706,1143,717,1122,717,1122,710,1142,706],0,0,0,0],[2,5,[1142,696,1142,704,1122,708,1121,695,1142,696],0,0,0,0],[2,5,[1141,694,1121,693,1121,679,1141,681,1141,694],0,0,0,0],[2,5,[1109,697,1120,698,1120,717,1108,717,1109,697],0,0,0,0],[2,5,[1108,697,1106,717,1098,717,1100,696,1108,697],0,0,0,0],[2,5,[1120,697,1112,696,1114,678,1119,679,1120,697],0,0,0,0],[2,5,[1110,695,1100,694,1102,677,1113,678,1110,695],0,0,0,0],[2,5,[1165,704,1163,717,1144,717,1144,704,1165,704],0,0,0,0],[2,5,[1152,702,1144,702,1142,681,1156,683,1152,702],0,0,0,0],[2,5,[1166,702,1154,702,1158,683,1170,684,1166,702],0,0,0,0],[2,5,[1183,745,1190,745,1190,760,1183,759,1183,745],0,0,0,0],[2,5,[1192,744,1199,744,1199,760,1192,760,1192,744],0,0,0,0],[2,5,[1183,743,1182,730,1183,729,1200,735,1199,742,1183,743],0,0,0,0],[2,5,[1166,746,1181,750,1182,759,1167,759,1166,746],0,0,0,0],[2,5,[1164,745,1165,758,1155,758,1158,744,1164,745],0,0,0,0],[2,5,[1170,737,1181,739,1181,748,1169,745,1170,737],0,0,0,0],[2,5,[1170,735,1171,724,1180,728,1181,737,1170,735],0,0,0,0],[2,5,[1169,723,1168,745,1159,742,1163,721,1169,723],0,0,0,0],[2,5,[1200,697,1200,708,1182,707,1184,694,1200,697],0,0,0,0],[2,5,[1200,696,1184,692,1185,685,1201,687,1200,696],0,0,0,0],[2,5,[1181,699,1180,706,1167,706,1169,695,1181,699],0,0,0,0],[2,5,[1181,697,1170,693,1172,684,1183,685,1181,697],0,0,0,0],[2,5,[1183,717,1186,709,1200,709,1200,717,1183,717],0,0,0,0],[2,5,[1183,719,1200,719,1200,733,1180,726,1183,719],0,0,0,0],[2,5,[1173,708,1170,722,1164,719,1166,708,1173,708],0,0,0,0],[2,5,[1175,708,1184,708,1179,725,1172,723,1175,708],0,0,0,0],[2,5,[1213,729,1213,745,1201,745,1201,729,1213,729],0,0,0,0],[7,5,[1215,732,1215,729,1231,728,1230,736,1215,732],0,0,0,0],[2,5,[1215,734,1230,737,1229,746,1215,745,1215,734],0,0,0,0],[2,5,[1211,747,1214,761,1201,760,1201,746,1211,747],0,0,0,0],[2,5,[1213,747,1229,748,1227,762,1216,761,1213,747],0,0,0,0],[2,3,[1240,746,1244,728,1254,727,1247,748,1240,746],0,0,0,0],[2,3,[1238,745,1231,743,1233,728,1242,728,1238,745],0,0,0,0],[2,3,[1231,745,1247,749,1242,763,1229,762,1231,745],0,0,0,0],[2,5,[1218,722,1219,727,1201,727,1202,718,1218,722],0,0,0,0],[2,5,[1216,706,1218,720,1202,716,1202,706,1216,706],0,0,0,0],[2,3,[1218,706,1226,706,1225,726,1220,727,1218,706],0,0,0,0],[2,3,[1228,707,1235,707,1232,726,1227,726,1228,707],0,0,0,0],[2,3,[1221,697,1220,705,1202,704,1202,697,1221,697],0,0,0,0],[2,3,[1221,695,1202,695,1202,687,1223,689,1221,695],0,0,0,0],[2,3,[1236,705,1221,705,1224,689,1238,690,1236,705],0,0,0,0],[2,3,[1258,714,1254,725,1234,726,1236,712,1258,714],0,0,0,0],[2,3,[1261,704,1259,712,1237,710,1238,701,1261,704],0,0,0,0],[2,3,[1262,702,1238,700,1239,691,1265,693,1262,702],0,0,0,0],[2,3,[1253,800,1253,801,1251,802,1229,813,1228,812,1234,793,1253,800],0,0,0,0],[2,3,[1270,790,1270,791,1256,800,1235,792,1239,779,1270,790],0,0,0,0],[2,3,[1254,759,1247,780,1239,778,1246,757,1254,759],0,0,0,0],[2,3,[1256,760,1264,762,1257,784,1249,781,1256,760],0,0,0,0],[2,3,[1261,777,1284,783,1283,784,1274,790,1259,784,1261,777],0,0,0,0],[2,3,[1262,776,1266,762,1288,769,1284,781,1262,776],0,0,0,0],[2,3,[1269,752,1290,759,1288,767,1267,761,1269,752],0,0,0,0],[2,3,[1269,751,1272,737,1294,744,1291,757,1269,751],0,0,0,0],[2,3,[1264,734,1271,736,1265,760,1257,758,1264,734],0,0,0,0],[2,3,[1263,734,1255,757,1247,755,1254,731,1263,734],0,0,0,0],[2,3,[1292,761,1313,764,1313,764,1287,782,1286,781,1292,761],0,0,0,0],[2,3,[1292,759,1296,745,1324,754,1325,756,1315,763,1292,759],0,0,0,0],[2,3,[1326,708,1292,704,1294,696,1327,699,1326,708],0,0,0,0],[2,3,[1325,710,1324,718,1290,715,1292,706,1325,710],0,0,0,0],[2,3,[1316,719,1324,720,1320,751,1306,746,1316,719],0,0,0,0],[2,3,[1314,719,1309,734,1287,728,1290,717,1314,719],0,0,0,0],[2,3,[1308,735,1304,746,1285,739,1287,730,1308,735],0,0,0,0],[2,3,[1288,714,1263,705,1266,693,1292,696,1288,714],0,1,[1285,708,1268,702,1269,698,1287,700,1285,708],0],[2,3,[1281,713,1288,715,1283,739,1272,735,1281,713],0,0,0,0],[2,3,[1270,709,1262,732,1255,729,1262,707,1270,709],0,0,0,0],[2,3,[1272,710,1279,713,1270,734,1264,732,1272,710],0,0,0,0],[2,3,[1349,735,1349,736,1341,743,1328,753,1322,752,1325,731,1349,735],0,0,0,0],[2,3,[1351,716,1327,711,1329,699,1353,702,1351,716],0,0,0,0],[2,3,[1351,718,1349,733,1325,729,1327,713,1351,718],0,0,0,0],[2,3,[1368,719,1368,720,1367,721,1352,734,1351,733,1353,717,1368,719],0,0,0,0],[2,3,[1370,718,1353,716,1355,702,1382,705,1382,706,1370,718],0,0,0,0],[2,3,[1343,684,1343,680,1372,677,1370,687,1343,684],0,0,0,0],[2,3,[1343,686,1370,688,1369,698,1344,695,1343,686],0,0,0,0],[2,3,[1354,677,1354,677,1353,651,1362,653,1354,677],0,0,0,0],[2,3,[1352,677,1343,678,1343,648,1351,651,1352,677],0,0,0,0],[2,3,[1357,677,1356,676,1364,654,1374,656,1372,676,1357,677],0,0,0,0],[2,3,[1333,673,1341,675,1342,695,1330,694,1333,673],0,0,0,0],[2,3,[1322,670,1331,672,1329,694,1318,693,1322,670],0,0,0,0],[2,3,[1333,671,1337,647,1341,648,1341,673,1333,671],0,0,0,0],[2,3,[1331,670,1322,668,1326,644,1335,647,1331,670],0,0,0,0],[2,3,[1358,624,1360,617,1379,620,1378,628,1358,624],0,0,0,0],[2,3,[1354,634,1357,626,1377,630,1376,638,1354,634],0,0,0,0],[2,3,[1349,648,1354,636,1376,640,1374,654,1349,648],0,0,0,0],[2,3,[1354,630,1331,620,1332,612,1358,617,1354,630],0,0,0,0],[2,3,[1353,632,1351,637,1329,632,1330,622,1353,632],0,0,0,0],[2,3,[1351,639,1348,648,1327,643,1328,633,1351,639],0,0,0,0],[2,3,[1297,673,1293,690,1280,689,1283,671,1297,673],0,0,0,0],[2,3,[1300,657,1297,671,1283,669,1285,654,1300,657],0,0,0,0],[2,3,[1313,660,1321,662,1316,693,1306,692,1313,660],0,0,0,0],[2,3,[1302,658,1311,660,1305,691,1295,690,1302,658],0,0,0,0],[2,3,[1301,607,1297,630,1289,628,1292,606,1301,607],0,0,0,0],[2,3,[1303,608,1312,609,1307,632,1299,630,1303,608],0,0,0,0],[2,3,[1314,609,1321,611,1317,634,1309,632,1314,609],0,0,0,0],[2,3,[1322,611,1330,612,1326,636,1318,634,1322,611],0,0,0,0],[2,3,[1298,632,1293,654,1285,652,1289,630,1298,632],0,0,0,0],[2,3,[1299,632,1309,634,1301,656,1295,654,1299,632],0,0,0,0],[2,3,[1318,636,1326,638,1322,660,1313,658,1318,636],0,0,0,0],[2,3,[1311,635,1317,636,1312,658,1303,656,1311,635],0,0,0,0],[2,3,[1360,589,1361,588,1364,590,1370,593,1367,616,1357,615,1360,589],0,0,0,0],[2,3,[1371,595,1373,595,1381,599,1379,618,1369,616,1371,595],0,0,0,0],[2,3,[1352,583,1358,586,1355,614,1347,613,1352,583],0,0,0,0],[2,3,[1345,579,1351,582,1346,613,1338,611,1345,579],0,0,0,0],[2,3,[1306,578,1298,605,1292,604,1296,575,1306,578],0,0,0,0],[2,3,[1307,578,1317,580,1309,607,1300,605,1307,578],0,0,0,0],[2,3,[1315,593,1338,601,1336,611,1311,607,1315,593],0,0,0,0],[5,4,[1315,592,1319,581,1342,587,1339,599,1315,592]],[2,3,[1321,566,1344,578,1342,585,1319,579,1321,566],0,0,0,0],[5,4,[1318,564,1320,566,1317,579,1296,573,1299,555,1318,564]],[2,3,[1383,679,1388,680,1389,699,1389,700,1381,699,1383,679],0,0,0,0],[2,3,[1381,679,1379,699,1371,698,1373,679,1381,679],0,0,0,0],[2,3,[1390,680,1405,680,1406,681,1392,696,1391,696,1390,680],0,0,0,0],[2,3,[1387,649,1381,678,1373,677,1377,647,1387,649],0,0,0,0],[2,3,[1388,649,1398,651,1392,678,1382,678,1388,649],0,0,0,0],[2,3,[1396,665,1414,671,1412,674,1408,678,1394,678,1396,665],0,0,0,0],[2,3,[1397,663,1399,652,1423,657,1424,658,1415,669,1397,663],0,0,0,0],[2,3,[1395,625,1396,626,1382,646,1377,645,1380,623,1395,625],0,0,0,0],[5,4,[1398,623,1380,621,1383,601,1405,613,1398,623]],[2,3,[1435,642,1426,655,1407,651,1412,632,1435,642],0,1,[1428,644,1424,650,1412,648,1415,638,1428,644],0],[2,3,[1436,640,1413,631,1416,619,1441,633,1436,640],0,0,0,0],[2,3,[1407,644,1405,651,1385,647,1384,645,1392,635,1407,644],0,0,0,0],[5,4,[1408,642,1393,633,1407,614,1415,619,1408,642]],[1,2,[1115,636,1113,656,1105,654,1107,635,1115,636],0,0,0,2],[1,2,[1117,636,1124,636,1123,659,1115,657,1117,636],0,0,0,2],[1,2,[1126,636,1139,638,1132,662,1125,660,1126,636],0,0,0,2],[2,5,[1117,659,1115,673,1103,672,1104,656,1117,659],0,0,0,0],[2,5,[1118,660,1132,664,1129,674,1116,673,1118,660],0,0,0,0],[1,2,[1141,630,1140,636,1107,633,1108,624,1141,630],0,0,0,2],[1,2,[1144,620,1142,629,1108,622,1109,613,1144,620],0,0,0,2],[1,2,[1121,586,1115,612,1110,611,1113,584,1121,586],0,0,0,2],[1,2,[1123,586,1131,588,1125,614,1117,612,1123,586],0,0,0,2],[1,2,[1143,590,1152,592,1145,618,1137,616,1143,590],0,0,0,2],[1,2,[1133,588,1142,590,1135,616,1127,614,1133,588],0,0,0,2],[2,5,[1135,662,1154,672,1153,677,1131,674,1135,662],0,0,0,0],[2,5,[1147,666,1152,656,1158,657,1155,670,1147,666],0,0,0,0],[2,5,[1146,665,1135,660,1137,652,1150,655,1146,665],0,0,0,0],[1,2,[1147,652,1138,650,1143,631,1152,632,1147,652],0,0,0,2],[1,2,[1149,653,1154,633,1163,635,1158,655,1149,653],0,0,0,2],[2,5,[1160,655,1168,656,1167,678,1155,677,1160,655],0,0,0,0],[2,5,[1169,669,1185,670,1182,679,1168,678,1169,669],0,0,0,0],[1,2,[1169,667,1170,657,1187,661,1185,669,1169,667],0,0,0,2],[1,2,[1161,653,1163,644,1190,651,1188,659,1161,653],0,0,0,2],[1,2,[1163,643,1165,635,1193,641,1191,649,1163,643],0,0,0,2],[1,2,[1172,620,1169,634,1144,629,1147,615,1172,620],0,0,0,2],[1,2,[1174,607,1151,602,1153,593,1176,598,1174,607],0,0,0,2],[1,2,[1174,609,1172,618,1148,613,1150,604,1174,609],0,0,0,2],[1,2,[1171,634,1174,621,1198,624,1194,639,1171,634],0,0,0,2],[1,2,[1174,619,1176,609,1201,614,1199,622,1174,619],0,0,0,2],[1,2,[1176,608,1178,598,1204,604,1202,612,1176,608],0,0,0,2],[2,3,[1247,658,1258,658,1260,687,1246,686,1247,658],0,0,0,0],[2,3,[1259,658,1269,657,1271,688,1262,687,1259,658],0,0,0,0],[2,3,[1271,657,1281,656,1276,689,1273,688,1271,657],0,0,0,0],[2,3,[1265,655,1257,656,1257,635,1264,636,1265,655],0,0,0,0],[2,3,[1255,656,1247,656,1247,635,1255,635,1255,656],0,0,0,0],[2,3,[1276,655,1276,636,1284,637,1281,654,1276,655],0,0,0,0],[2,3,[1274,655,1266,655,1266,636,1274,636,1274,655],0,0,0,0],[2,3,[1267,624,1247,623,1247,614,1267,618,1267,624],0,0,0,0],[2,3,[1266,625,1265,634,1247,633,1247,624,1266,625],0,0,0,0],[2,3,[1267,634,1269,619,1286,622,1284,635,1267,634],0,0,0,0],[2,3,[1239,667,1245,669,1245,686,1236,685,1239,667],0,0,0,0],[2,3,[1230,663,1238,666,1235,685,1227,684,1230,663],0,0,0,0],[2,3,[1216,658,1228,663,1225,684,1211,682,1216,658],0,0,0,0],[2,3,[1188,666,1211,670,1209,682,1184,680,1188,666],0,0,0,0],[2,3,[1189,664,1193,649,1214,657,1212,668,1189,664],0,0,0,0],[2,3,[1226,643,1225,642,1233,627,1245,633,1245,642,1226,643],0,0,0,0],[2,3,[1234,625,1241,612,1246,613,1245,630,1244,630,1234,625],0,0,0,0],[2,3,[1223,646,1224,645,1245,644,1245,654,1223,646],0,0,0,0],[2,3,[1218,657,1223,648,1245,656,1245,667,1218,657],0,0,0,0],[2,3,[1212,633,1199,628,1206,605,1215,607,1212,633],0,0,0,0],[2,3,[1221,636,1214,633,1217,607,1227,609,1221,636],0,0,0,0],[2,3,[1226,638,1223,637,1229,610,1239,612,1226,638],0,0,0,0],[2,3,[1220,649,1216,656,1193,647,1196,639,1220,649],0,0,0,0],[2,3,[1225,639,1221,647,1196,638,1199,630,1225,639],0,0,0,0],[2,3,[1255,580,1254,586,1224,587,1225,578,1255,580],0,0,0,0],[2,3,[1255,569,1255,578,1225,576,1226,567,1255,569],0,0,0,0],[2,3,[1245,588,1254,588,1253,613,1242,611,1245,588],0,0,0,0],[2,3,[1233,589,1230,608,1222,606,1224,589,1233,589],0,0,0,0],[2,3,[1235,589,1243,588,1240,610,1231,608,1235,589],0,0,0,0],[2,3,[1269,592,1256,591,1257,569,1270,570,1269,592],0,0,0,0],[2,3,[1280,593,1271,592,1271,570,1281,571,1280,593],0,0,0,0],[2,3,[1281,593,1283,571,1293,572,1290,593,1281,593],0,0,0,0],[2,3,[1256,593,1269,594,1266,616,1255,614,1256,593],0,0,0,0],[2,3,[1271,594,1279,595,1276,618,1268,617,1271,594],0,0,0,0],[2,3,[1281,595,1290,595,1286,621,1278,619,1281,595],0,0,0,0],[5,4,[1269,559,1295,557,1293,570,1268,568,1269,559]],[5,4,[1269,557,1269,542,1271,542,1295,554,1295,555,1269,557]],[5,4,[1252,535,1267,541,1267,568,1248,566,1252,535]],[2,3,[1240,545,1249,547,1247,566,1237,566,1240,545],0,0,0,0],[2,3,[1238,545,1236,565,1227,565,1229,543,1238,545],0,0,0,0],[5,4,[1250,534,1249,545,1229,542,1230,527,1250,534]],[2,3,[1207,576,1208,569,1224,572,1223,579,1207,576],0,0,0,0],[2,3,[1205,585,1206,578,1223,581,1222,589,1205,585],0,0,0,0],[2,3,[1204,587,1222,590,1221,606,1201,602,1204,587],0,0,0,0],[1,2,[1188,566,1196,567,1191,599,1183,598,1188,566],0,0,0,2],[1,2,[1198,568,1206,569,1199,601,1193,600,1198,568],0,0,0,2],[1,2,[1156,579,1159,562,1186,566,1184,581,1156,579],0,0,0,2],[1,2,[1155,581,1183,583,1181,597,1153,591,1155,581],0,0,0,2],[2,3,[1194,555,1195,546,1226,552,1225,559,1194,555],0,0,0,0],[2,3,[1192,565,1194,556,1225,561,1224,570,1192,565],0,0,0,0],[2,3,[1219,548,1223,525,1229,527,1226,550,1219,548],0,0,0,0],[2,3,[1217,548,1209,547,1215,523,1221,524,1217,548],0,0,0,0],[2,3,[1208,546,1196,544,1201,519,1205,520,1213,522,1208,546],0,0,0,0],[1,2,[1179,535,1195,536,1190,564,1175,562,1179,535],0,0,0,2],[1,2,[1177,534,1173,562,1160,560,1165,533,1177,534],0,0,0,2],[1,2,[1197,526,1196,535,1166,531,1167,522,1197,526],0,0,0,2],[1,2,[1197,524,1168,521,1170,512,1180,514,1199,518,1197,524],0,0,0,2],[1,2,[1145,509,1155,510,1151,532,1141,529,1145,509],0,0,0,2],[1,2,[1157,511,1168,512,1163,535,1152,532,1157,511],0,0,0,2],[1,2,[1136,508,1143,509,1141,518,1120,514,1121,508,1136,508],0,0,0,2],[1,2,[1141,520,1139,529,1119,524,1120,516,1141,520],0,0,0,2],[1,2,[1129,528,1125,551,1116,548,1119,526,1129,528],0,0,0,2],[1,2,[1131,529,1141,531,1137,553,1127,551,1131,529],0,0,0,2],[1,2,[1143,532,1152,534,1147,556,1139,554,1143,532],0,0,0,2],[1,2,[1153,534,1162,537,1158,558,1149,556,1153,534],0,0,0,2],[1,2,[1126,553,1119,583,1113,582,1116,550,1126,553],0,0,0,2],[1,2,[1128,553,1137,555,1128,585,1120,584,1128,553],0,0,0,2],[1,2,[1148,558,1157,560,1151,590,1141,588,1148,558],0,0,0,2],[1,2,[1139,556,1146,558,1140,588,1130,586,1139,556],0,0,0,2],[1,2,[1087,514,1088,510,1092,509,1116,508,1115,517,1087,514],0,0,0,2],[1,2,[1086,522,1087,515,1115,518,1114,527,1086,522],0,0,0,2],[1,2,[1084,536,1086,524,1114,529,1113,537,1084,536],0,0,0,2],[1,2,[1099,564,1100,538,1112,539,1110,565,1099,564],0,0,0,2],[1,2,[1097,564,1081,562,1084,538,1098,538,1097,564],0,0,0,2],[1,2,[1082,539,1072,538,1076,511,1086,510,1082,539],0,0,0,2],[1,2,[1071,538,1061,537,1065,513,1074,512,1071,538],0,0,0,2],[1,2,[1059,536,1048,535,1051,516,1063,514,1059,536],0,0,0,2],[1,2,[1046,534,1037,533,1037,519,1048,516,1049,516,1046,534],0,0,0,2],[1,2,[1049,537,1045,560,1036,559,1037,535,1049,537],0,0,0,2],[1,2,[1051,537,1061,538,1057,561,1047,560,1051,537],0,0,0,2],[1,2,[1063,539,1071,540,1068,561,1059,561,1063,539],0,0,0,2],[1,2,[1073,540,1082,541,1079,562,1070,562,1073,540],0,0,0,2],[1,2,[1019,540,1019,524,1035,520,1034,540,1019,540],0,0,0,2],[1,2,[1019,542,1034,542,1034,559,1019,558,1019,542],0,0,0,2],[1,2,[993,543,994,533,1003,529,1017,525,1017,542,993,543],0,0,0,2],[1,2,[993,545,1017,544,1017,558,992,556,993,545],0,0,0,2],[1,2,[971,543,975,553,974,554,961,553,962,546,971,543],0,0,0,2],[1,2,[983,538,991,535,992,535,990,555,982,555,983,538],0,0,0,2],[1,2,[973,542,980,539,982,540,980,555,978,554,973,542],0,0,0,2],[1,2,[1076,646,1074,656,1055,655,1055,644,1076,646],0,0,0,2],[1,2,[1076,644,1055,643,1055,632,1078,634,1076,644],0,0,0,2],[1,2,[1076,656,1078,646,1100,647,1099,657,1076,656],0,0,0,2],[1,2,[1078,644,1080,634,1102,635,1100,645,1078,644],0,0,0,2],[1,2,[1065,631,1055,630,1056,604,1068,606,1065,631],0,0,0,2],[1,2,[1080,632,1067,631,1070,606,1083,608,1080,632],0,0,0,2],[1,2,[1093,633,1095,610,1104,612,1102,633,1093,633],0,0,0,2],[1,2,[1091,633,1082,632,1085,609,1094,610,1091,633],0,0,0,2],[1,2,[1038,626,1053,627,1053,655,1037,654,1038,626],0,0,0,2],[1,2,[1036,640,1035,654,1012,652,1014,635,1036,640],0,0,0,2],[1,2,[1036,626,1036,638,1014,633,1015,624,1036,626],0,0,0,2],[1,2,[1053,625,1043,624,1045,603,1054,604,1053,625],0,0,0,2],[1,2,[1042,624,1032,623,1034,601,1044,602,1042,624],0,0,0,2],[1,2,[1030,623,1016,622,1018,598,1032,600,1030,623],0,0,0,2],[1,2,[1082,583,1083,575,1108,577,1107,584,1082,583],0,0,0,2],[1,2,[1083,573,1084,565,1109,567,1108,575,1083,573],0,0,0,2],[1,2,[1091,608,1096,586,1107,586,1104,610,1091,608],0,0,0,2],[1,2,[1089,607,1079,606,1081,585,1094,586,1089,607],0,0,0,2],[1,2,[1069,585,1060,585,1064,563,1072,564,1069,585],0,0,0,2],[1,2,[1079,585,1071,585,1073,564,1082,564,1079,585],0,0,0,2],[1,2,[1079,587,1078,596,1059,593,1060,586,1079,587],0,0,0,2],[1,2,[1078,597,1077,605,1057,602,1058,594,1078,597],0,0,0,2],[1,2,[1028,583,1020,583,1023,560,1030,560,1028,583],0,0,0,2],[1,2,[1038,583,1030,583,1031,561,1039,561,1038,583],0,0,0,2],[1,2,[1038,585,1037,599,1018,596,1020,584,1038,585],0,0,0,2],[1,2,[1049,585,1040,583,1041,561,1051,562,1049,585],0,0,0,2],[1,2,[1058,587,1051,585,1053,562,1062,563,1058,587],0,0,0,2],[1,2,[1057,589,1055,602,1039,600,1040,585,1057,589],0,0,0,2],[1,2,[989,635,1012,637,1010,652,987,651,989,635],0,0,0,2],[1,2,[989,633,990,625,1013,627,1012,635,989,633],0,0,0,2],[1,2,[990,623,991,615,1014,619,1013,625,990,623],0,0,0,2],[1,2,[978,629,987,631,985,651,977,651,978,629],0,0,0,2],[1,2,[967,628,976,629,975,650,967,650,967,628],0,0,0,2],[3,4,[965,628,965,650,948,649,951,626,965,628],0,0,0,2],[1,2,[968,610,989,614,987,629,967,626,968,610],0,0,0,2],[1,2,[966,610,965,626,951,624,954,607,966,610],0,0,0,2],[1,2,[1007,592,998,591,1003,558,1010,559,1007,592],0,0,0,2],[1,2,[1017,593,1008,592,1012,559,1021,560,1017,593],0,0,0,2],[1,2,[996,590,982,589,988,557,1001,558,996,590],0,0,0,2],[1,2,[1010,594,1017,595,1014,617,1005,616,1010,594],0,0,0,2],[1,2,[1000,593,1008,594,1004,615,995,614,1000,593],0,0,0,2],[1,2,[998,593,993,613,977,610,981,590,998,593],0,0,0,2],[1,2,[984,570,960,563,961,555,986,557,984,570],0,0,0,2],[1,2,[983,572,980,587,957,581,960,565,983,572],0,0,0,2],[1,2,[980,589,978,598,956,593,957,583,980,589],0,0,0,2],[1,2,[977,600,975,610,954,605,955,595,977,600],0,0,0,2],[1,2,[946,570,945,571,925,566,925,565,941,557,946,570],0,0,0,2],[1,2,[949,571,943,556,958,548,959,548,960,548,957,573,949,571],0,0,0,2],[1,2,[932,594,953,595,952,603,932,602,932,594],0,0,0,2],[1,2,[932,592,932,584,955,585,954,593,932,592],0,0,0,2],[1,2,[933,582,933,570,956,575,955,583,933,582],0,0,0,2],[5,4,[912,572,921,567,931,569,931,579,903,579,903,577,912,572]],[5,4,[931,581,930,601,904,600,903,581,931,581]],[3,4,[915,627,925,626,923,648,914,647,915,627],0,0,0,2],[3,4,[914,627,913,647,904,647,904,628,914,627],0,0,0,2],[3,4,[916,603,927,603,925,624,917,625,916,603],0,0,0,2],[3,4,[915,602,915,625,904,626,904,602,915,602],0,0,0,2],[3,4,[926,636,927,627,949,627,948,637,926,636],0,0,0,2],[3,4,[926,638,947,639,946,649,925,648,926,638],0,0,0,2],[3,4,[927,625,928,615,951,616,949,625,927,625],0,0,0,2],[3,4,[928,613,929,603,952,605,951,615,928,613],0,0,0,2],[5,4,[825,624,835,643,800,641,801,638,825,624]],[5,4,[833,635,826,623,847,610,848,610,850,626,833,635]],[5,4,[834,636,850,628,850,628,853,644,837,643,834,636]],[7,4,[861,630,870,645,863,645,861,630],0,0,0,0],[5,4,[882,601,882,589,901,579,902,601,882,601]],[5,4,[882,618,882,603,902,603,902,617,882,618]],[5,4,[880,618,870,619,869,597,874,594,880,590,880,618]],[5,4,[869,619,859,619,857,605,868,598,869,619]],[3,4,[860,625,859,621,877,620,878,645,873,645,860,625],0,0,0,2],[3,4,[879,620,890,620,890,646,880,645,879,620],0,0,0,2],[3,4,[891,620,902,619,902,647,892,646,891,620],0,0,0,2],[3,4,[897,696,899,695,920,705,920,719,897,719,897,696],0,0,0,0],[3,4,[895,693,895,719,875,719,875,719,888,690,895,693],0,0,0,0],[3,4,[921,670,897,671,896,670,905,651,921,652,921,670],0,0,0,2],[3,4,[913,673,921,672,921,701,919,702,904,695,913,673],0,0,0,2],[3,4,[909,673,910,674,902,694,888,688,895,674,909,673],0,0,0,2],[3,4,[875,767,878,780,849,778,858,758,875,767],0,0,0,0],[3,4,[874,763,873,764,858,757,866,738,867,738,874,763],0,0,0,0],[3,4,[892,752,882,752,880,745,877,728,875,721,894,721,892,752],0,0,0,0],[3,4,[894,751,895,734,920,736,920,751,894,751],0,0,0,0],[3,4,[895,732,896,721,920,721,920,734,895,732],0,0,0,0],[3,4,[884,762,882,754,904,753,905,781,889,780,888,778,884,762],0,0,0,0],[3,4,[906,753,920,753,919,782,906,781,906,753],0,0,0,0],[3,4,[874,781,879,782,885,804,881,813,863,806,874,781],0,0,0,0],[3,4,[872,781,861,805,840,798,848,780,872,781],0,0,0,0],[3,4,[894,800,889,782,919,784,919,800,894,800],0,0,0,0],[3,4,[894,802,919,801,918,826,899,819,894,802],0,0,0,0],[6,4,[828,681,811,680,815,646,828,647,828,681]],[6,4,[811,670,809,680,787,678,792,664,811,670]],[6,4,[811,668,792,662,799,645,813,646,811,668]],[3,4,[808,682,828,683,827,709,826,710,801,697,808,682],0,0,0,2],[3,4,[806,681,799,696,783,687,786,680,806,681],0,0,0,2],[3,4,[856,670,858,687,829,691,830,668,856,670],0,0,0,2],[6,4,[856,668,830,666,830,647,853,648,856,668]],[3,4,[859,689,862,710,833,713,829,712,829,693,859,689],0,0,0,0],[3,4,[862,712,864,729,863,729,837,716,837,715,862,712],0,0,0,0],[3,4,[883,684,867,678,867,678,865,661,863,649,883,650,883,684],0,0,0,2],[3,4,[896,666,885,661,885,650,903,651,896,666],0,0,0,2],[3,4,[895,667,887,685,885,685,885,664,886,664,895,667],0,0,0,2],[3,4,[887,687,875,715,874,715,873,712,870,695,868,682,869,681,887,687],0,0,0,2],[3,4,[777,756,771,772,754,766,760,751,777,756],0,0,0,0],[3,4,[785,735,778,754,760,749,768,728,785,735],0,0,0,0],[3,4,[780,754,806,765,798,782,773,773,780,754],0,0,0,0],[3,4,[781,752,787,736,814,747,807,763,781,752],0,0,0,0],[3,4,[802,719,793,736,769,726,776,707,802,719],0,0,0,0],[3,4,[810,704,803,718,776,705,782,689,810,704],0,0,0,0],[3,4,[811,704,829,714,815,745,795,737,811,704],0,0,0,0],[3,4,[836,757,853,763,839,797,826,793,836,757],0,0,0,0],[3,4,[808,764,815,750,835,757,830,771,808,764],0,0,0,0],[3,4,[808,766,830,773,824,792,800,783,808,766],0,0,0,0],[3,4,[840,756,850,725,866,733,854,762,840,756],0,0,0,0],[3,4,[838,756,816,748,830,714,849,724,838,756],0,0,0,0],[3,4,[942,673,923,672,923,652,944,653,942,673],0,0,0,2],[3,4,[942,675,940,699,923,697,923,674,942,675],0,0,0,2],[3,4,[968,681,944,679,946,653,971,654,968,681],0,0,0,2],[3,4,[968,683,966,701,942,699,943,681,968,683],0,0,0,2],[1,2,[1021,676,999,673,1000,656,1023,657,1021,676],0,0,0,2],[6,2,[1021,678,1018,707,996,705,999,675,1021,678]],[1,2,[997,667,971,666,973,654,998,656,997,667],0,0,0,2],[1,2,[997,669,996,682,970,681,971,668,997,669],0,0,0,2],[1,2,[996,684,994,705,968,702,970,683,996,684],0,0,0,2],[3,4,[939,700,936,726,922,724,923,699,939,700],0,0,0,0],[3,4,[941,701,959,703,955,729,938,726,941,701],0,0,0,0],[3,4,[955,731,952,754,922,749,922,726,955,731],0,0,0,0],[1,2,[1005,733,1007,708,1018,709,1016,733,1005,733],0,0,0,2],[1,2,[1003,733,989,733,991,706,1005,708,1003,733],0,0,0,2],[2,5,[1003,749,1006,735,1016,735,1014,751,1003,749],0,0,0,0],[1,2,[1001,749,987,746,988,734,1004,735,1001,749],0,0,0,2],[2,5,[1005,751,1014,753,1013,764,1001,762,1005,751],0,0,0,0],[2,5,[987,748,1003,751,999,762,986,759,987,748],0,0,0,0],[3,4,[958,723,961,703,989,706,987,726,958,723],0,0,0,0],[3,4,[956,738,958,724,987,727,986,742,956,738],0,0,0,0],[3,4,[956,740,985,744,984,759,953,754,956,740],0,0,0,0],[2,5,[1046,711,1059,713,1058,724,1045,725,1046,711],0,0,0,0],[2,5,[1037,709,1044,711,1043,725,1034,726,1037,709],0,0,0,0],[2,5,[1037,708,1040,694,1059,699,1059,712,1037,708],0,0,0,0],[2,5,[1034,719,1032,726,1018,726,1020,715,1034,719],0,0,0,0],[2,5,[1036,706,1034,718,1020,713,1021,704,1036,706],0,0,0,0],[2,5,[1038,693,1036,704,1021,702,1022,689,1038,693],0,0,0,0],[1,2,[1059,665,1047,667,1046,666,1047,658,1059,659,1059,665],0,0,0,2],[2,5,[1059,667,1059,681,1043,679,1045,669,1059,667],0,0,0,0],[1,2,[1041,678,1023,676,1025,657,1045,658,1041,678],0,0,0,2],[2,5,[1044,681,1059,682,1059,697,1044,693,1044,681],0,0,0,0],[1,2,[1042,680,1042,692,1022,687,1023,678,1042,680],0,0,0,2],[2,5,[1082,698,1060,697,1060,685,1078,684,1082,698],0,0,0,0],[2,5,[1093,699,1084,698,1080,684,1088,684,1093,699],0,0,0,0],[7,5,[1094,699,1090,683,1096,683,1094,699,1094,699],0,0,0,0],[2,5,[1068,709,1076,708,1076,723,1068,724,1068,709],0,0,0,0],[2,5,[1066,709,1067,724,1060,724,1060,710,1066,709],0,0,0,0],[2,5,[1076,706,1060,708,1060,699,1076,700,1076,706],0,0,0,0],[2,5,[1078,723,1078,712,1093,708,1092,723,1078,723],0,0,0,0],[2,5,[1078,710,1078,700,1094,701,1094,706,1078,710],0,0,0,0],[2,5,[1079,675,1080,682,1060,684,1060,675,1079,675],0,0,0,0],[2,5,[1079,673,1060,673,1061,659,1076,660,1079,673],0,0,0,0],[2,5,[1082,682,1080,671,1098,670,1096,681,1082,682],0,0,0,0],[2,5,[1080,669,1078,660,1099,661,1098,668,1080,669],0,0,0,0],[2,5,[1029,741,1017,739,1018,728,1031,728,1029,741],0,0,0,0],[2,5,[1040,742,1031,741,1033,727,1042,727,1040,742],0,0,0,0],[2,5,[1060,735,1043,734,1044,727,1061,726,1060,735],0,0,0,0],[2,5,[1060,737,1059,745,1042,743,1043,736,1060,737],0,0,0,0],[2,5,[1036,753,1037,744,1059,747,1058,755,1036,753],0,0,0,0],[2,5,[1036,754,1058,757,1057,771,1035,767,1036,754],0,0,0,0],[2,5,[1035,743,1035,752,1016,750,1017,740,1035,743],0,0,0,0],[2,5,[1035,754,1034,767,1015,764,1016,752,1035,754],0,0,0,0],[2,5,[1080,739,1078,740,1062,736,1063,726,1076,725,1080,739],0,0,0,0],[2,5,[1082,741,1078,725,1092,724,1090,743,1082,741],0,0,0,0],[2,5,[1077,752,1080,742,1089,745,1088,756,1077,752],0,0,0,0],[2,5,[1076,752,1061,747,1061,738,1078,742,1076,752],0,0,0,0],[2,5,[1074,764,1070,773,1058,771,1059,763,1074,764],0,0,0,0],[2,5,[1075,763,1059,761,1061,748,1079,755,1075,763],0,0,0,0],[2,5,[1072,773,1081,755,1088,758,1086,775,1072,773],0,0,0,0],[3,4,[945,771,921,769,922,751,947,755,945,771],0,0,0,0],[3,4,[944,773,941,793,921,789,921,771,944,773],0,0,0,0],[3,4,[960,777,946,774,949,755,964,758,960,777],0,0,0,0],[3,4,[959,779,956,796,943,793,946,776,959,779],0,0,0,0],[3,4,[988,777,963,773,966,758,991,762,988,777],0,0,0,0],[3,4,[988,779,983,802,958,796,962,774,988,779],0,0,0,0],[3,4,[955,798,952,814,921,808,921,791,955,798],0,0,0,0],[3,4,[952,816,948,835,925,829,920,827,921,810,952,816],0,0,0,0],[3,4,[953,819,957,798,983,804,979,826,953,819],0,0,0,0],[3,4,[953,821,978,828,976,841,966,840,950,835,953,821],0,0,0,0],[2,5,[1014,783,1000,781,1002,764,1013,765,1014,783],0,0,0,0],[2,5,[998,781,990,779,993,762,1000,763,998,781],0,0,0,0],[2,5,[1024,785,1016,784,1014,766,1026,768,1024,785],0,0,0,0],[2,5,[1033,787,1026,785,1028,768,1039,770,1033,787],0,0,0,0],[3,4,[1007,784,1006,806,986,798,990,781,1007,784],0,0,0,0],[2,5,[1014,797,1008,796,1009,784,1018,786,1014,797],0,0,0,0],[2,5,[1016,797,1020,786,1033,788,1029,799,1016,797],0,0,0,0],[2,5,[1008,798,1028,800,1023,814,1007,807,1008,798],0,0,0,0],[3,4,[1017,832,1011,847,1010,847,978,841,981,827,1017,832],0,0,0,0],[3,4,[1005,808,996,827,981,825,986,800,1005,808],0,0,0,0],[3,4,[1007,809,1023,816,1017,830,998,827,1007,809],0,0,0,0],[2,5,[1030,828,1041,832,1038,848,1025,848,1030,828],0,0,0,0],[3,4,[1028,827,1024,848,1013,847,1021,825,1028,827],0,0,0,0],[2,5,[1041,831,1034,828,1039,812,1044,814,1041,831],0,0,0,0],[2,5,[1032,827,1022,823,1028,807,1037,811,1032,827],0,0,0,0],[2,5,[1055,835,1056,837,1048,849,1039,848,1042,835,1055,835],0,0,0,0],[2,5,[1049,833,1042,833,1046,815,1056,819,1049,833],0,0,0,0],[2,5,[1058,834,1052,834,1051,832,1057,820,1065,823,1058,834],0,0,0,0],[2,5,[1071,848,1071,849,1054,849,1051,849,1050,848,1057,839,1071,848],0,0,0,0],[2,5,[1075,848,1068,844,1079,832,1079,832,1078,848,1075,848],0,0,0,0],[2,5,[1066,843,1058,837,1067,824,1079,829,1066,843],0,0,0,0],[2,5,[1066,804,1065,803,1073,792,1083,802,1082,806,1066,804],0,0,0,0],[7,5,[1077,787,1084,777,1086,777,1085,787,1077,787],0,0,0,0],[7,5,[1074,791,1075,789,1084,789,1083,800,1074,791],0,0,0,0],[2,5,[1070,824,1079,808,1082,808,1080,828,1070,824],0,0,0,0],[2,5,[1069,823,1055,817,1063,806,1077,807,1069,823],0,0,0,0],[2,5,[1053,780,1037,780,1041,770,1053,772,1053,780],0,0,0,0],[2,5,[1053,782,1054,792,1053,793,1035,786,1037,782,1053,782],0,0,0,0],[2,5,[1070,785,1070,794,1066,799,1056,794,1055,787,1070,785],0,0,0,0],[2,5,[1070,783,1055,785,1055,772,1070,774,1070,783],0,0,0,0],[2,5,[1072,790,1071,790,1071,775,1081,776,1081,777,1072,790],0,0,0,0],[2,5,[1051,794,1047,805,1032,796,1035,787,1051,794],0,0,0,0],[2,5,[1047,806,1044,812,1028,805,1031,798,1047,806],0,0,0,0],[2,5,[1053,795,1065,800,1054,816,1046,813,1053,795],0,0,0,0],[7,4,[793,643,788,657,777,653,793,643]],[5,4,[749,677,766,703,742,693,749,677]],[5,4,[748,675,740,692,723,686,746,672,748,675]],[5,4,[751,669,775,654,787,659,780,678,751,669]],[3,4,[770,704,759,688,772,678,780,680,771,704,770,704],0,0,0,0],[5,4,[757,686,748,671,748,671,770,677,757,686]],[3,4,[722,717,742,723,732,758,711,750,722,717],0,0,0,0],[3,4,[744,724,761,729,748,764,734,759,744,724],0,0,0,0],[5,4,[742,721,722,715,730,691,750,698,742,721]],[3,4,[744,722,752,699,770,706,762,728,744,722],0,0,0,0],[5,4,[687,708,707,696,720,715,718,721,687,708]],[5,4,[709,695,721,687,728,690,721,713,709,695]],[3,4,[704,718,717,723,709,750,694,744,704,718],0,0,0,0],[5,4,[685,710,702,717,692,744,670,735,680,712,685,710]],[5,4,[661,714,668,729,666,734,639,724,661,714]],[5,4,[662,713,679,705,669,727,662,713]],[0,0,[908,468,908,467,929,472,922,496,922,496,908,468],0,0,0,2],[0,0,[932,474,933,473,958,478,958,479,939,488,932,474],0,0,0,2],[0,0,[930,476,931,476,937,489,925,494,925,493,930,476],0,0,0,2],[0,0,[915,498,915,499,888,512,887,511,890,495,915,498],0,0,0,2],[0,0,[905,466,909,475,894,482,893,481,897,464,905,466],0,0,0,2],[0,0,[910,477,920,497,919,497,891,493,893,485,910,477],0,0,0,2],[0,0,[1041,457,1040,456,1056,431,1057,431,1053,455,1041,457],0,0,0,2],[0,0,[969,394,978,396,983,397,977,426,962,422,969,394],0,0,0,2],[0,0,[955,392,961,393,967,394,961,421,949,418,955,392],0,0,0,2],[0,0,[935,389,945,390,953,392,947,418,930,413,935,389],0,0,0,2],[0,0,[928,388,933,389,928,413,910,408,915,386,928,388],0,0,0,2],[0,0,[946,366,969,370,965,383,945,380,946,366],0,0,0,2],[0,0,[971,371,988,374,986,386,967,384,971,371],0,0,0,2],[0,0,[944,365,943,380,917,377,920,360,944,365],0,0,0,2],[0,0,[940,453,970,460,966,478,966,478,935,471,940,453],0,0,0,2],[0,0,[941,451,945,436,973,444,970,458,941,451],0,0,0,2],[0,0,[946,434,950,421,977,428,974,442,946,434],0,0,0,2],[0,0,[919,438,915,466,898,462,904,435,919,438],0,0,0,2],[0,0,[921,438,941,442,933,471,917,467,921,438],0,0,0,2],[0,0,[931,416,924,437,904,433,909,410,931,416],0,0,0,2],[0,0,[933,416,948,420,942,440,926,437,933,416],0,0,0,2],[0,0,[1013,461,999,466,989,438,990,437,1016,443,1013,461],0,0,0,2],[0,0,[1016,459,1015,458,1018,444,1035,448,1031,454,1016,459],0,0,0,2],[0,0,[996,462,997,466,969,477,969,476,972,458,996,462],0,0,0,2],[0,0,[994,459,994,460,973,456,978,434,986,436,994,459],0,0,0,2],[0,0,[1023,423,1032,408,1044,411,1056,414,1042,437,1023,423],0,0,0,2],[0,0,[1021,421,1012,415,1015,404,1028,407,1030,408,1021,421],0,0,0,2],[0,0,[1014,441,1006,439,1012,417,1024,426,1014,441],0,0,0,2],[0,0,[1016,441,1025,427,1041,438,1036,446,1016,441],0,0,0,2],[0,0,[1008,424,981,417,985,398,995,400,1011,403,1013,404,1008,424],0,0,0,2],[0,0,[1007,426,1004,438,978,432,981,419,1007,426],0,0,0,2],[0,0,[1044,401,1046,386,1062,390,1060,404,1044,401],0,0,0,2],[0,0,[1042,400,1018,395,1022,381,1044,386,1042,400],0,0,0,2],[0,0,[1017,395,987,388,990,375,1020,381,1017,395],0,0,0,2],[1,2,[1108,429,1109,429,1125,435,1131,437,1128,449,1106,446,1108,429],0,0,0,2],[0,0,[1093,424,1106,428,1104,446,1087,444,1082,422,1083,421,1093,424],0,0,0,2],[0,0,[1100,416,1078,410,1074,394,1075,392,1105,399,1100,416],0,0,0,2],[1,2,[1133,426,1102,416,1107,399,1138,406,1133,426],0,0,0,2],[1,2,[1141,441,1152,447,1152,453,1130,450,1132,438,1141,441],0,0,0,2],[1,2,[1151,436,1135,428,1140,406,1157,410,1151,436],0,0,0,2],[1,2,[1166,442,1160,440,1153,437,1159,410,1172,413,1166,442],0,0,0,2],[1,2,[1175,445,1168,443,1171,428,1194,431,1191,447,1175,445],0,0,0,2],[1,2,[1171,426,1174,413,1197,418,1195,429,1171,426],0,0,0,2],[0,0,[1059,439,1058,438,1059,426,1065,416,1071,418,1076,435,1059,439],0,0,0,2],[0,0,[1055,455,1057,442,1076,437,1080,452,1055,455],0,0,0,2],[0,0,[1072,386,1067,369,1092,362,1097,379,1072,386],0,0,0,2],[0,0,[1098,381,1101,392,1100,394,1075,388,1075,388,1098,381],0,0,0,2],[0,0,[1116,372,1114,373,1096,370,1094,361,1111,357,1116,372],0,0,0,2],[1,2,[1118,374,1113,356,1127,352,1128,353,1125,375,1118,374],0,0,0,2],[1,2,[1098,373,1099,372,1124,377,1121,398,1104,394,1098,373],0,0,0,2],[0,0,[1086,323,1083,339,1058,337,1056,330,1086,323],0,0,0,2],[0,0,[1083,341,1080,363,1066,367,1059,339,1083,341],0,0,0,2],[0,0,[1065,326,1056,328,1050,306,1050,305,1068,307,1065,326],0,0,0,2],[0,0,[1086,321,1067,325,1070,308,1088,311,1086,321],0,0,0,2],[0,0,[1097,346,1098,345,1125,350,1125,351,1100,358,1097,346],0,0,0,2],[0,0,[1095,344,1098,358,1083,362,1082,361,1085,343,1095,344],0,0,0,2],[0,0,[1101,344,1085,341,1090,311,1107,314,1101,344],0,0,0,2],[1,2,[1106,326,1109,314,1134,318,1132,331,1106,326],0,0,0,2],[1,2,[1103,344,1106,328,1132,333,1129,349,1103,344],0,0,0,2],[0,0,[1056,362,1062,384,1061,385,1036,380,1039,358,1056,362],0,0,0,2],[0,0,[1049,336,1055,358,1053,359,1040,356,1044,327,1045,327,1049,336],0,0,0,2],[1,2,[1175,347,1158,343,1163,323,1178,325,1175,347],0,0,0,2],[1,2,[1175,349,1173,364,1153,361,1157,345,1175,349],0,0,0,2],[1,2,[1157,337,1134,332,1136,318,1161,322,1157,337],0,0,0,2],[1,2,[1157,339,1152,361,1130,357,1134,334,1157,339],0,0,0,2],[1,2,[1192,341,1178,338,1180,325,1193,327,1192,341],0,0,0,2],[1,2,[1194,341,1195,328,1217,331,1214,346,1194,341],0,0,0,2],[1,2,[1188,367,1175,365,1178,340,1193,343,1188,367],0,0,0,2],[1,2,[1190,368,1195,344,1213,348,1208,371,1190,368],0,0,0,2],[1,2,[1127,375,1130,359,1148,362,1143,381,1127,375],0,0,0,2],[1,2,[1126,377,1143,383,1138,401,1123,398,1126,377],0,0,0,2],[1,2,[1145,383,1150,362,1175,367,1170,387,1145,383],0,0,0,2],[1,2,[1144,384,1170,389,1166,407,1140,402,1144,384],0,0,0,2],[1,2,[1173,385,1177,367,1208,373,1204,390,1173,385],0,0,0,2],[1,2,[1172,387,1203,392,1198,414,1168,408,1172,387],0,0,0,2],[6,2,[1141,303,1143,281,1174,282,1175,302,1141,303]],[1,2,[1165,304,1175,304,1175,323,1161,320,1165,304],0,0,0,2],[1,2,[1141,305,1163,304,1159,320,1139,317,1141,305],0,0,0,2],[6,2,[1176,296,1176,282,1201,282,1201,298,1176,296]],[1,2,[1177,309,1176,298,1201,300,1200,308,1177,309],0,0,0,2],[1,2,[1177,311,1200,310,1200,327,1177,323,1177,311],0,0,0,2],[1,2,[1203,292,1203,282,1228,283,1225,295,1203,292],0,0,0,2],[1,2,[1203,302,1203,294,1225,297,1222,308,1203,302],0,0,0,2],[1,2,[1203,304,1222,310,1218,329,1202,327,1203,304],0,0,0,2],[6,2,[1212,270,1212,281,1181,280,1182,266,1212,270]],[1,2,[1212,268,1182,265,1183,248,1213,251,1212,268],0,0,0,2],[1,2,[1214,281,1215,251,1235,253,1229,281,1214,281],0,0,0,2],[1,2,[1211,249,1211,240,1213,239,1235,251,1235,251,1211,249],0,0,0,2],[1,2,[1209,249,1183,246,1184,226,1185,225,1206,235,1210,237,1209,249],0,0,0,2],[6,2,[1163,254,1180,256,1179,280,1164,279,1163,254]],[1,2,[1161,254,1162,279,1143,279,1145,251,1161,254],0,0,0,2],[1,2,[1164,230,1182,230,1181,254,1159,251,1164,230],0,0,0,2],[1,2,[1162,230,1157,251,1145,249,1147,230,1162,230],0,0,0,2],[1,2,[1182,228,1147,228,1149,210,1175,221,1182,224,1182,228],0,0,0,2],[1,2,[1126,259,1129,236,1144,237,1142,261,1126,259],0,0,0,2],[2,3,[1124,259,1108,258,1111,235,1127,236,1124,259],0,0,0,0],[1,2,[1106,278,1108,260,1142,263,1140,283,1106,278],0,0,0,2],[1,2,[1119,282,1140,285,1138,317,1117,313,1119,282],0,0,0,2],[1,2,[1106,280,1117,282,1115,313,1102,311,1106,280],0,0,0,2],[2,3,[1086,250,1088,234,1109,235,1107,254,1086,250],0,0,0,0],[0,0,[1086,252,1106,256,1104,276,1084,273,1086,252],0,0,0,2],[0,0,[1086,234,1084,251,1057,247,1060,232,1086,234],0,0,0,2],[0,0,[1084,253,1082,273,1054,268,1057,249,1084,253],0,0,0,2],[0,0,[1076,291,1102,294,1100,310,1073,306,1076,291],0,0,0,2],[0,0,[1076,289,1079,274,1104,278,1102,292,1076,289],0,0,0,2],[0,0,[1077,274,1071,306,1048,302,1054,270,1077,274],0,0,0,2],[2,3,[1147,209,1145,236,1124,234,1127,201,1142,207,1147,209],0,0,0,0],[2,3,[1124,214,1123,234,1101,233,1103,212,1124,214],0,0,0,0],[2,3,[1124,212,1103,211,1104,193,1109,195,1125,201,1124,212],0,0,0,0],[2,3,[1083,215,1100,219,1099,233,1082,232,1083,215],0,0,0,0],[0,0,[1081,215,1080,232,1060,231,1063,211,1081,215],0,0,0,2],[2,3,[1100,217,1080,213,1086,188,1102,193,1100,217],0,0,0,0],[2,3,[1078,212,1063,209,1068,182,1074,184,1084,187,1078,212],0,0,0,0],[0,0,[1044,214,1046,194,1063,201,1060,216,1044,214],0,0,0,2],[0,0,[1042,214,1023,212,1034,188,1044,193,1042,214],0,0,0,2],[0,0,[1035,186,1040,175,1066,182,1063,199,1035,186],0,0,0,2],[0,0,[1039,239,1049,217,1060,218,1056,241,1039,239],0,0,0,2],[0,0,[1039,241,1056,243,1054,258,1035,249,1039,241],0,0,0,2],[0,0,[1017,224,1022,214,1047,216,1039,234,1017,224],0,0,0,2],[0,0,[1016,225,1039,236,1033,248,1011,237,1016,225],0,0,0,2],[0,0,[1020,195,1001,187,1008,169,1023,172,1020,195],0,0,0,2],[0,0,[1022,196,1025,172,1038,175,1038,175,1027,199,1022,196],0,0,0,2],[0,0,[994,205,1018,216,1009,236,986,225,994,205],0,0,0,2],[0,0,[995,204,1001,188,1026,200,1019,214,995,204],0,0,0,2],[0,0,[1006,169,995,197,981,190,991,166,1001,168,1006,169],0,0,0,2],[0,0,[979,189,961,180,964,163,989,166,979,189],0,0,0,2],[0,0,[980,192,968,217,954,210,960,182,980,192],0,0,0,2],[0,0,[982,193,994,199,984,225,969,218,982,193],0,0,0,2],[0,0,[1035,281,1029,273,1043,263,1052,267,1049,284,1035,281],0,0,0,2],[0,0,[1037,285,1037,284,1049,286,1047,300,1046,300,1037,285],0,0,0,2],[0,0,[1028,271,1015,250,1016,250,1040,261,1040,263,1028,271],0,0,0,2],[0,0,[1013,356,1037,360,1034,380,1008,374,1013,356],0,0,0,2],[0,0,[992,352,1011,355,1006,374,989,370,992,352],0,0,0,2],[0,0,[1016,354,1023,329,1041,334,1037,358,1016,354],0,0,0,2],[0,0,[1019,337,1014,354,993,350,995,333,1019,337],0,0,0,2],[0,0,[1019,335,996,331,998,321,1021,328,1019,335],0,0,0,2],[0,0,[963,341,991,349,987,370,957,364,963,341],0,0,0,2],[0,0,[980,344,988,318,996,320,991,347,980,344],0,0,0,2],[0,0,[978,343,963,339,970,313,986,318,978,343],0,0,0,2],[0,0,[944,337,939,360,921,356,926,333,944,337],0,0,0,2],[0,0,[945,337,961,340,955,363,941,360,945,337],0,0,0,2],[0,0,[954,308,945,335,927,331,933,302,954,308],0,0,0,2],[0,0,[956,309,968,312,962,338,947,335,956,309],0,0,0,2],[0,0,[1028,310,1039,312,1043,322,1042,332,1024,327,1028,310],0,0,0,2],[0,0,[1010,306,1026,309,1022,326,1006,321,1010,306],0,0,0,2],[0,0,[1011,304,1016,286,1029,289,1032,295,1038,309,1037,310,1011,304],0,0,0,2],[0,0,[984,295,987,279,1014,285,1009,304,984,295],0,0,0,2],[0,0,[983,297,1008,306,1004,321,979,314,983,297],0,0,0,2],[0,0,[991,266,991,266,997,241,1000,242,1009,257,991,266],0,0,0,2],[0,0,[1009,282,1014,266,1015,266,1026,285,1026,286,1009,282],0,0,0,2],[0,0,[1007,282,988,277,990,269,1010,259,1012,262,1007,282],0,0,0,2],[0,0,[962,276,955,306,934,300,940,271,962,276],0,0,0,2],[0,0,[964,276,985,281,977,313,957,307,964,276],0,0,0,2],[0,0,[965,265,962,273,941,269,943,259,965,265],0,0,0,2],[0,0,[972,247,966,263,943,257,947,240,972,247],0,0,0,2],[0,0,[973,248,992,253,985,279,964,274,973,248],0,0,0,2],[0,0,[976,231,970,244,948,238,952,219,976,231],0,0,0,2],[0,0,[978,231,995,240,992,251,972,245,978,231],0,0,0,2],[1,2,[1217,425,1211,451,1197,448,1203,422,1217,425],0,0,0,2],[1,2,[1219,426,1239,431,1232,457,1212,452,1219,426],0,0,0,2],[2,3,[1256,436,1268,439,1262,465,1250,462,1256,436],0,0,0,0],[5,4,[1241,432,1254,435,1249,461,1234,457,1241,432]],[1,2,[1221,401,1219,424,1203,420,1208,399,1221,401],0,0,0,2],[1,2,[1223,401,1237,404,1233,428,1221,424,1223,401],0,0,0,2],[2,3,[1239,404,1248,406,1239,429,1234,428,1239,404],0,0,0,0],[1,2,[1236,385,1231,401,1208,397,1212,380,1236,385],0,0,0,2],[1,2,[1241,369,1236,384,1213,378,1217,361,1241,369],0,0,0,2],[2,3,[1243,369,1260,374,1249,404,1233,401,1243,369],0,0,0,0],[2,3,[1262,412,1273,417,1268,437,1256,434,1262,412],0,0,0,0],[2,3,[1250,407,1260,411,1254,433,1241,430,1250,407],0,0,0,0],[2,3,[1257,387,1262,375,1281,381,1278,394,1257,387],0,0,0,0],[2,3,[1250,405,1257,389,1278,396,1273,415,1250,405],0,0,0,0],[2,3,[1291,435,1287,449,1268,446,1271,431,1291,435],0,0,0,0],[2,3,[1295,417,1291,433,1272,429,1276,411,1295,417],0,0,0,0],[2,3,[1297,418,1311,422,1303,451,1289,449,1297,418],0,0,0,0],[2,3,[1292,414,1277,409,1283,381,1302,387,1292,414],0,0,0,0],[2,3,[1312,420,1294,415,1304,387,1319,392,1312,420],0,0,0,0],[2,3,[1347,458,1331,455,1337,433,1348,435,1347,458],0,0,0,0],[2,3,[1348,458,1350,435,1370,438,1365,460,1348,458],0,0,0,0],[2,3,[1329,455,1315,453,1321,431,1335,433,1329,455],0,0,0,0],[2,3,[1314,453,1305,451,1311,429,1319,431,1314,453],0,0,0,0],[2,3,[1356,417,1353,434,1338,432,1339,416,1356,417],0,0,0,0],[2,3,[1357,415,1339,415,1340,398,1360,404,1357,415],0,0,0,0],[2,3,[1354,434,1361,404,1378,409,1371,437,1354,434],0,0,0,0],[2,3,[1337,415,1336,431,1312,428,1317,408,1337,415],0,0,0,0],[2,3,[1337,413,1317,407,1321,392,1338,397,1337,413],0,0,0,0],[2,3,[1287,479,1306,483,1305,493,1285,484,1287,479],0,0,0,0],[2,3,[1307,472,1283,465,1287,450,1308,454,1307,472],0,0,0,0],[2,3,[1281,464,1265,460,1268,447,1285,450,1281,464],0,0,0,0],[5,4,[1331,504,1307,494,1308,482,1334,490,1331,504]],[2,3,[1333,505,1335,490,1355,496,1351,513,1333,505],0,0,0,0],[2,3,[1339,479,1323,477,1308,472,1310,454,1340,458,1339,479],0,0,0,0],[2,3,[1341,480,1342,459,1364,462,1359,481,1341,480],0,0,0,0],[2,3,[1337,379,1353,382,1346,398,1333,394,1337,379],0,0,0,0],[2,3,[1337,377,1343,354,1363,360,1354,380,1337,377],0,1,[1342,374,1346,359,1357,363,1351,375,1342,374],0],[2,3,[1354,383,1381,395,1378,407,1348,398,1354,383],0,0,0,0],[2,3,[1368,387,1377,364,1389,368,1382,393,1368,387],0,0,0,0],[2,3,[1366,386,1355,381,1364,360,1375,364,1366,386],0,0,0,0],[2,3,[1309,369,1335,380,1331,394,1303,385,1309,369],0,0,0,0],[2,3,[1321,372,1332,350,1341,353,1335,378,1321,372],0,0,0,0],[2,3,[1320,372,1310,367,1317,346,1330,350,1320,372],0,0,0,0],[2,3,[1359,357,1366,338,1378,348,1391,360,1389,366,1359,357],0,0,0,0],[2,3,[1358,356,1342,352,1351,325,1352,326,1364,337,1358,356],0,0,0,0],[2,3,[1346,333,1340,351,1318,344,1324,326,1346,333],0,0,0,0],[2,3,[1347,331,1325,324,1330,310,1349,324,1347,331],0,0,0,0],[1,2,[1240,350,1247,330,1270,333,1267,355,1240,350],0,0,0,2],[2,3,[1240,351,1267,357,1265,374,1235,365,1240,351],0,0,0,0],[1,2,[1245,330,1238,350,1221,342,1224,327,1245,330],0,0,0,2],[1,2,[1237,352,1233,364,1217,360,1220,344,1237,352],0,0,0,2],[2,3,[1289,360,1269,354,1272,334,1291,336,1289,360],0,0,0,0],[2,3,[1292,345,1293,336,1318,340,1314,351,1292,345],0,0,0,0],[2,3,[1291,360,1292,346,1313,352,1309,365,1291,360],0,0,0,0],[2,3,[1269,356,1288,361,1285,380,1267,374,1269,356],0,0,0,0],[2,3,[1290,362,1308,366,1302,385,1286,380,1290,362],0,0,0,0],[2,3,[1298,312,1308,314,1306,336,1296,335,1298,312],0,0,0,0],[2,3,[1310,315,1325,317,1318,338,1308,337,1310,315],0,0,0,0],[7,3,[1298,311,1299,300,1314,299,1324,306,1329,309,1326,316,1298,311],0,0,0,0],[6,3,[1272,317,1273,302,1297,300,1296,317,1272,317]],[2,3,[1272,319,1295,319,1294,335,1272,332,1272,319],0,0,0,0],[2,3,[1296,298,1295,286,1295,286,1296,286,1310,296,1310,297,1296,298],0,0,0,0],[1,2,[1294,298,1273,300,1274,274,1275,274,1293,284,1294,298],0,0,0,2],[6,2,[1251,295,1271,301,1270,331,1248,329,1251,295]],[1,2,[1248,309,1246,328,1225,325,1229,306,1248,309],0,0,0,2],[1,2,[1249,294,1248,307,1230,304,1233,289,1249,294],0,0,0,2],[1,2,[1258,263,1267,268,1272,272,1271,299,1250,293,1258,263],0,0,0,2],[1,2,[1256,262,1249,292,1233,287,1241,254,1256,262],0,0,0,2],[2,3,[1379,499,1387,500,1386,528,1368,520,1379,499],0,0,0,0],[2,3,[1377,499,1366,520,1354,514,1359,496,1377,499],0,0,0,0],[2,3,[1388,507,1389,501,1419,505,1413,518,1388,507],0,0,0,0],[5,4,[1388,509,1412,519,1404,536,1393,531,1387,529,1388,509]],[2,3,[1372,484,1363,482,1370,455,1382,459,1372,484],0,0,0,0],[2,3,[1389,487,1374,484,1383,460,1396,465,1389,487],0,1,[1386,482,1380,481,1386,466,1391,468,1386,482],0],[2,3,[1405,490,1391,488,1398,466,1413,472,1405,490],0,0,0,0],[2,3,[1424,494,1407,491,1415,472,1432,479,1424,494],0,0,0,0],[5,4,[1457,532,1474,540,1470,563,1451,556,1457,532]],[5,4,[1456,531,1449,555,1443,552,1437,550,1447,528,1456,531]],[2,3,[1474,537,1474,538,1448,526,1454,512,1474,516,1474,537],0,0,0,0],[2,3,[1445,528,1417,514,1421,505,1437,508,1453,512,1445,528],0,0,0,0],[2,3,[1426,521,1444,530,1435,549,1419,542,1426,521],0,0,0,0],[2,3,[1424,520,1417,542,1406,537,1416,516,1424,520],0,0,0,0],[2,3,[1443,500,1426,496,1433,480,1449,486,1443,500],0,0,0,0],[2,3,[1463,504,1445,500,1451,487,1471,495,1473,503,1463,504],0,0,0,0],[2,3,[1460,463,1463,464,1468,479,1470,491,1469,492,1450,484,1460,463],0,0,0,0],[2,3,[1446,459,1459,463,1448,484,1439,480,1446,459],0,0,0,0],[2,3,[1446,457,1452,441,1453,441,1458,450,1461,461,1461,461,1446,457],0,0,0,0],[2,3,[1442,464,1437,479,1414,470,1421,456,1442,464],0,0,0,0],[2,3,[1446,451,1443,462,1422,454,1428,443,1446,451],0,0,0,0],[2,3,[1451,438,1447,449,1429,441,1439,420,1441,420,1443,423,1451,438],0,0,0,0],[7,3,[1409,423,1380,417,1384,402,1413,408,1409,423],0,0,0,0],[2,3,[1408,425,1405,438,1377,427,1379,418,1408,425],0,0,0,0],[2,3,[1434,427,1413,417,1415,409,1436,413,1439,417,1434,427],0,0,0,0],[2,3,[1433,429,1424,446,1406,438,1412,419,1433,429],0,0,0,0],[2,3,[1395,448,1389,461,1370,453,1373,442,1395,448],0,0,0,0],[2,3,[1399,438,1396,446,1374,441,1377,428,1399,438],0,0,0,0],[2,3,[1397,448,1418,459,1413,470,1391,461,1397,448],0,0,0,0],[2,3,[1398,446,1401,438,1424,447,1419,458,1398,446],0,0,0,0],[2,3,[1416,407,1420,393,1421,393,1424,396,1434,410,1433,411,1416,407],0,0,0,0],[2,3,[1414,406,1384,400,1390,379,1415,386,1419,390,1414,406],0,0,0,0],[2,3,[1390,377,1393,365,1395,364,1402,371,1412,382,1411,383,1390,377],0,0,0,0],[0,0,[924,159,958,162,955,175,924,177,924,159],0,0,0,2],[0,0,[889,158,922,159,922,178,889,180,889,158],0,0,0,2],[0,0,[852,159,879,158,879,168,876,181,854,183,852,159],0,0,0,2],[0,0,[850,159,852,183,834,185,832,160,845,159,850,159],0,0,0,2],[2,3,[832,185,814,186,814,162,830,160,832,185],0,0,0,0],[2,3,[812,186,801,187,801,163,805,163,812,162,812,186],0,0,0,0],[2,3,[799,187,789,188,786,165,799,163,799,187],0,0,0,0],[2,3,[787,188,773,190,774,167,784,165,787,188],0,0,0,0],[2,3,[771,190,766,190,762,169,766,168,772,167,771,190],0,0,0,0],[2,3,[764,190,748,192,748,171,760,169,764,190],0,0,0,0],[2,3,[746,192,726,193,723,176,727,175,746,172,746,192],0,0,0,0],[2,3,[724,193,704,195,702,181,722,177,724,193],0,0,0,0],[2,3,[702,195,680,197,682,186,688,185,700,182,702,195],0,0,0,0],[0,0,[797,240,804,217,818,221,819,239,797,240],0,0,0,2],[0,0,[805,215,811,195,817,195,818,219,805,215],0,0,0,2],[0,0,[792,258,797,243,819,241,820,256,792,258],0,0,0,2],[0,0,[791,261,820,258,821,275,790,267,791,261],0,0,0,2],[0,0,[784,225,763,220,770,199,781,198,784,225],0,0,0,2],[0,0,[761,220,747,217,753,200,768,199,761,220],0,0,0,2],[0,0,[786,226,783,198,808,196,799,229,786,226],0,0,0,2],[0,0,[775,239,778,226,798,231,794,245,775,239],0,0,0,2],[0,0,[774,240,793,247,788,266,769,261,774,240],0,0,0,2],[0,0,[742,235,747,219,776,226,771,243,742,235],0,0,0,2],[0,0,[741,236,771,245,767,261,736,252,741,236],0,0,0,2],[0,0,[721,204,721,203,751,200,746,214,721,204],0,0,0,2],[0,0,[716,220,720,206,746,216,741,230,716,220],0,0,0,2],[0,0,[716,222,741,231,734,252,709,245,716,222],0,0,0,2],[0,0,[688,212,688,211,710,204,719,203,714,220,688,212],0,0,0,2],[0,0,[700,218,714,222,707,244,694,241,700,218],0,0,0,2],[0,0,[683,213,698,218,692,240,671,235,675,216,683,213],0,0,0,2],[0,0,[934,199,932,200,908,188,908,188,933,186,934,199],0,0,0,2],[0,0,[936,202,935,185,953,184,948,207,936,202],0,0,0,2],[0,0,[901,281,930,290,927,304,897,296,901,281],0,0,0,2],[0,0,[902,279,906,263,934,273,930,288,902,279],0,0,0,2],[0,0,[888,256,904,262,895,295,876,290,888,256],0,0,0,2],[0,0,[917,265,927,237,940,242,934,271,917,265],0,0,0,2],[0,0,[904,260,888,254,897,226,913,232,904,260],0,0,0,2],[0,0,[915,264,906,261,915,233,925,236,915,264],0,0,0,2],[0,0,[928,235,936,212,946,216,941,240,928,235],0,0,0,2],[0,0,[926,235,916,231,923,206,934,211,926,235],0,0,0,2],[0,0,[914,230,898,224,906,199,909,199,922,205,914,230],0,0,0,2],[0,0,[876,215,881,197,904,198,896,222,876,215],0,0,0,2],[0,0,[871,232,871,232,875,217,896,224,891,239,871,232],0,0,0,2],[0,0,[864,263,867,246,870,234,890,241,882,268,864,263],0,0,0,2],[0,0,[863,280,864,265,881,270,875,290,864,287,863,280],0,0,0,2],[0,0,[863,216,857,217,855,195,867,196,863,216],0,0,0,2],[0,0,[821,240,820,222,848,222,849,236,821,240],0,0,0,2],[0,0,[835,220,835,194,845,195,848,220,835,220],0,0,0,2],[0,0,[833,220,820,220,819,195,830,194,833,194,833,220],0,0,0,2],[0,0,[837,266,834,240,849,238,852,264,837,266],0,0,0,2],[0,0,[835,266,823,267,822,242,832,241,835,266],0,0,0,2],[0,0,[823,269,852,266,854,284,824,276,823,269],0,0,0,2],[0,0,[883,386,884,384,894,384,908,386,907,392,883,386],0,0,0,2],[0,0,[864,348,862,372,850,371,854,346,864,348],0,0,0,2],[0,0,[866,348,880,350,875,373,864,372,866,348],0,0,0,2],[0,0,[880,348,855,344,858,327,884,332,880,348],0,0,0,2],[0,0,[877,373,882,352,914,359,911,376,877,373],0,0,0,2],[0,0,[882,350,886,332,919,338,915,357,882,350],0,0,0,2],[0,0,[891,310,886,330,868,327,866,312,891,310],0,0,0,2],[0,0,[892,308,866,310,864,289,895,297,892,308],0,0,0,2],[0,0,[888,330,892,316,922,325,919,336,888,330],0,0,0,2],[0,0,[892,314,896,298,926,306,922,323,892,314],0,0,0,2],[6,0,[826,358,849,364,847,378,823,372,826,358]],[6,0,[827,356,831,338,853,345,850,362,827,356]],[6,0,[826,351,821,371,798,366,804,345,826,351]],[6,0,[830,337,827,349,805,343,808,330,830,337]],[0,0,[841,317,857,320,853,343,834,336,841,317],0,0,0,2],[0,0,[839,317,832,336,809,328,813,311,839,317],0,0,0,2],[0,0,[857,318,857,318,837,314,844,284,854,286,857,318],0,0,0,2],[0,0,[835,314,814,309,822,278,842,283,835,314],0,0,0,2],[0,0,[833,417,838,395,868,401,865,421,833,417],0,0,0,2],[0,0,[838,393,841,378,871,385,869,399,838,393],0,0,0,2],[0,0,[848,421,864,423,860,449,842,444,848,421],0,0,0,2],[0,0,[832,419,846,421,840,443,828,440,832,419],0,0,0,2],[0,0,[878,420,867,418,873,386,886,389,878,420],0,0,0,2],[0,0,[880,420,888,390,907,394,900,424,880,420],0,0,0,2],[0,0,[867,420,884,423,880,454,862,449,867,420],0,0,0,2],[0,0,[886,423,900,426,892,458,881,455,886,423],0,0,0,2],[0,0,[810,398,812,389,836,391,834,402,810,398],0,0,0,2],[6,0,[812,387,814,372,839,378,837,389,812,387]],[6,0,[808,398,790,395,798,368,812,371,808,398]],[0,0,[814,414,818,401,834,404,831,419,814,414],0,0,0,2],[0,0,[813,416,830,421,826,439,807,434,813,416],0,0,0,2],[0,0,[786,409,790,397,816,401,811,417,786,409],0,0,0,2],[0,0,[786,411,810,419,805,433,781,427,786,411],0,0,0,2],[0,0,[695,278,690,300,656,294,661,272,695,278],0,0,0,2],[0,0,[675,299,690,302,686,326,671,322,675,299],0,0,0,2],[0,0,[673,299,669,322,650,317,655,296,673,299],0,0,0,2],[0,0,[690,315,714,321,713,324,700,330,688,327,690,315],0,0,0,2],[0,0,[690,313,693,298,719,305,715,319,690,313],0,0,0,2],[0,0,[693,296,696,278,725,284,720,303,693,296],0,0,0,2],[0,0,[684,240,677,273,662,270,670,236,684,240],0,0,0,2],[0,0,[686,241,707,246,698,277,679,273,686,241],0,0,0,2],[0,0,[705,259,731,266,726,282,699,277,705,259],0,0,0,2],[0,0,[705,257,709,247,735,254,731,264,705,257],0,0,0,2],[0,0,[658,322,659,321,677,326,672,341,668,343,658,322],0,0,0,2],[0,0,[679,326,696,331,696,331,676,340,675,339,679,326],0,0,0,2],[0,0,[664,344,665,345,642,355,641,354,645,338,664,344],0,0,0,2],[0,0,[655,320,665,341,664,342,646,336,650,319,655,320],0,0,0,2],[0,0,[687,360,692,344,698,341,708,337,709,338,701,363,687,360],0,0,0,2],[0,0,[685,359,667,355,667,354,672,352,688,346,689,347,685,359],0,0,0,2],[0,0,[665,368,667,357,701,365,696,380,665,368],0,0,0,2],[0,0,[664,370,696,382,690,402,659,393,664,370],0,0,0,2],[0,0,[663,356,665,357,660,378,637,371,638,367,663,356],0,0,0,2],[0,0,[660,380,657,393,633,386,636,373,660,380],0,0,0,2],[0,0,[794,296,776,291,780,266,801,272,794,296],0,0,0,2],[0,0,[796,296,803,273,821,277,814,301,796,296],0,0,0,2],[0,0,[785,327,782,326,774,307,776,293,792,297,785,327],0,0,0,2],[0,0,[787,327,793,298,813,303,806,331,787,327],0,0,0,2],[0,0,[746,286,738,315,735,316,719,312,728,281,746,286],0,0,0,2],[0,0,[752,288,753,288,774,293,773,300,760,306,752,288],0,0,0,2],[0,0,[748,286,749,287,758,307,741,313,740,312,748,286],0,0,0,2],[0,0,[774,291,753,286,759,261,778,266,774,291],0,0,0,2],[0,0,[751,285,729,279,736,254,757,260,751,285],0,0,0,2],[0,0,[770,312,771,313,769,323,753,320,753,319,770,312],0,0,0,2],[7,0,[715,324,718,314,732,317,715,324],0,0,0,0],[0,0,[774,362,761,359,768,325,782,328,774,362],0,0,0,2],[6,0,[779,347,784,328,805,333,800,351,779,347]],[6,0,[776,363,779,349,800,353,796,368,776,363]],[0,0,[762,342,735,335,737,326,749,321,766,324,762,342],0,0,0,2],[0,0,[762,344,759,358,732,351,734,337,762,344],0,0,0,2],[0,0,[730,350,709,345,712,336,733,327,734,328,730,350],0,0,0,2],[0,0,[762,384,747,380,752,358,769,363,762,384],0,0,0,2],[6,0,[777,389,784,367,795,370,789,393,777,389]],[0,0,[775,389,764,385,771,363,782,367,775,389],0,0,0,2],[0,0,[746,381,765,388,753,419,739,415,746,381],0,0,0,2],[0,0,[760,406,783,415,779,426,755,420,760,406],0,0,0,2],[0,0,[761,404,767,388,788,395,783,413,761,404],0,0,0,2],[0,0,[717,382,721,368,746,373,743,388,717,382],0,0,0,2],[0,0,[722,366,726,351,750,358,747,372,722,366],0,0,0,2],[0,0,[715,382,699,378,709,346,724,351,715,382],0,0,0,2],[0,0,[721,385,742,390,737,415,716,409,721,385],0,0,0,2],[0,0,[698,380,719,385,714,408,692,402,698,380],0,0,0,2],[2,3,[659,194,677,188,678,189,676,195,663,203,659,194],0,0,0,0],[2,3,[638,200,651,196,657,194,661,204,645,213,638,200],0,0,0,0],[2,3,[620,207,637,201,643,214,631,221,620,207],0,0,0,0],[2,3,[603,214,615,209,619,208,629,222,615,230,603,214],0,0,0,0],[2,3,[584,222,602,215,614,231,595,242,584,222],0,0,0,0],[2,1,[546,240,547,239,578,224,589,245,560,262,546,240],0,1,[561,258,551,241,577,229,585,244,561,258],0],[2,1,[541,243,554,265,529,280,528,279,538,244,541,243],0,0,0,0],[2,1,[530,337,514,353,509,352,516,324,518,324,530,337],0,0,0,0],[7,1,[534,342,552,363,551,363,522,355,522,354,534,342],0,0,0,0],[0,0,[646,234,648,226,669,218,670,219,665,239,646,234],0,0,0,2],[0,0,[643,251,646,236,665,241,662,254,643,251],0,0,0,2],[0,0,[641,250,611,245,612,242,629,232,645,227,646,228,641,250],0,0,0,2],[0,0,[632,276,641,252,661,256,654,283,632,276],0,0,0,2],[0,0,[618,272,605,269,611,247,622,249,618,272],0,0,0,2],[0,0,[630,276,620,273,624,249,639,252,630,276],0,0,0,2],[0,0,[625,305,631,278,654,285,647,311,625,305],0,0,0,2],[0,0,[626,290,623,305,597,298,600,284,626,290],0,0,0,2],[0,0,[626,289,601,282,604,271,629,278,626,289],0,0,0,2],[0,0,[582,269,583,269,596,291,595,297,576,292,582,269],0,0,0,2],[0,0,[565,288,564,289,545,284,545,281,556,274,565,288],0,0,0,2],[0,0,[581,265,574,292,568,290,558,273,578,262,581,265],0,0,0,2],[0,0,[603,268,582,261,582,260,608,245,609,245,603,268],0,0,0,2],[0,0,[602,270,597,287,596,287,582,264,583,263,602,270],0,0,0,2],[7,1,[534,287,535,288,531,324,530,324,520,312,525,293,534,287],0,0,0,0],[0,0,[561,305,555,326,540,324,543,302,561,305],0,0,0,2],[0,0,[561,303,543,300,545,286,565,291,561,303],0,0,0,2],[0,0,[557,326,567,292,583,296,576,329,557,326],0,0,0,2],[0,0,[572,331,575,331,567,365,566,365,552,350,572,331],0,0,0,2],[0,0,[540,326,568,330,568,332,551,348,539,334,540,326],0,0,0,2],[0,0,[572,352,602,361,600,373,594,375,569,368,572,352],0,0,0,2],[0,0,[573,350,576,336,606,343,603,359,573,350],0,0,0,2],[0,0,[608,343,622,347,618,365,609,369,604,371,602,370,608,343],0,0,0,2],[0,0,[624,347,638,350,636,357,622,363,621,362,624,347],0,0,0,2],[0,0,[601,325,616,328,613,342,599,339,601,325],0,0,0,2],[0,0,[599,324,597,338,577,334,580,320,599,324],0,0,0,2],[0,0,[616,326,580,318,585,297,620,306,616,326],0,0,0,2],[0,0,[615,343,619,323,643,327,638,348,615,343],0,0,0,2],[0,0,[619,321,622,306,647,313,644,325,619,321],0,0,0,2],[0,0,[632,370,633,371,629,385,611,380,611,379,632,370],0,0,0,2],[7,1,[510,261,510,260,515,256,534,246,535,247,530,265,510,261],0,0,0,0],[2,1,[496,298,507,266,528,271,520,304,496,298],0,1,[500,296,509,270,524,274,517,300,500,296],0],[2,1,[490,296,464,289,464,288,485,275,499,266,500,266,490,296],0,0,0,0],[2,1,[493,304,518,310,507,351,482,344,493,304],0,1,[495,308,514,313,505,347,486,342,495,308],0],[2,1,[472,298,489,303,478,343,459,338,472,298],0,0,0,0],[2,1,[436,309,436,308,455,294,456,293,466,296,459,318,436,309],0,0,0,0],[2,1,[427,314,430,311,458,322,453,336,414,325,414,324,427,314],0,0,0,0],[2,1,[479,377,445,364,451,342,487,352,479,377],0,1,[477,372,449,362,454,346,482,354,477,372],0],[2,1,[478,381,473,399,439,388,444,368,478,381],0,1,[474,383,471,394,443,386,447,373,474,383],0],[2,1,[492,405,479,401,486,374,516,382,510,400,492,405],0,1,[492,401,483,398,489,378,512,385,508,397,492,401],0],[2,1,[488,370,493,353,522,362,517,378,488,370],0,1,[492,368,495,357,518,364,515,374,492,368],0],[2,1,[459,417,453,400,454,399,481,408,481,409,459,417],0,1,0,0],[2,1,[453,419,429,428,429,427,437,394,445,396,453,419],0,0,0,0],[2,1,[471,437,477,421,485,418,499,413,505,416,496,445,471,437],0,0,0,0],[2,1,[463,462,469,443,494,451,488,470,463,462],0,0,0,0],[7,1,[462,446,439,437,439,436,452,431,468,424,469,424,469,424,462,446],0,0,0,0],[2,1,[460,450,457,460,423,450,425,442,433,439,460,450],0,1,[456,452,455,456,427,447,427,444,433,442,456,452],0],[2,1,[410,498,438,506,432,532,403,524,410,498],0,0,0,0],[2,1,[444,507,474,515,466,542,437,534,444,507],0,0,0,0],[2,1,[435,499,411,493,421,456,446,463,435,499],0,0,0,0],[2,1,[441,500,445,488,479,498,476,509,441,500],0,0,0,0],[2,1,[446,484,452,465,487,475,481,494,446,484],0,1,[450,482,454,469,482,478,478,490,450,482],0],[2,1,[479,520,519,532,511,555,472,544,479,520],0,0,0,0],[2,1,[496,518,481,514,488,492,502,496,496,518],0,0,0,0],[2,1,[500,520,506,498,528,504,521,526,500,520],0,0,0,0],[2,1,[513,493,490,486,500,455,522,462,513,493],0,0,0,0],[2,1,[517,495,526,463,541,468,530,499,517,495],0,1,[521,492,528,467,537,470,528,494,521,492],0],[2,1,[555,551,589,560,584,577,551,567,555,551],0,0,0,0],[2,1,[556,547,564,519,598,534,591,556,556,547],0,0,0,0],[2,1,[524,536,551,544,545,565,517,557,524,536],0,1,[526,540,547,546,542,561,521,555,526,540],0],[2,1,[526,531,534,507,558,517,552,538,526,531],0,1,[530,528,536,511,554,519,550,534,530,528],0],[2,1,[572,499,580,481,612,491,606,508,572,499],0,0,0,0],[2,1,[566,513,571,502,605,512,600,528,566,513],0,0,0,0],[2,1,[560,511,536,501,547,470,575,479,560,511],0,1,[558,507,540,499,549,474,570,481,558,507],0],[2,1,[594,479,605,451,623,457,614,486,594,479],0,0,0,0],[2,1,[589,477,564,469,574,442,599,449,589,477],0,0,0,0],[2,1,[592,441,576,436,588,403,608,418,592,441],0,0,0,0],[2,1,[598,443,613,422,630,435,625,451,598,443],0,0,0,0],[2,1,[545,392,532,395,519,398,518,397,528,363,540,366,550,374,545,392],0,1,[542,389,532,392,522,394,530,367,539,370,546,375,542,389],0],[7,1,[551,391,550,390,553,378,554,377,565,385,564,386,551,391],0,0,0,0],[7,1,[548,414,547,415,529,408,529,408,545,403,548,414],0,0,0,0],[2,1,[574,424,556,418,551,401,575,393,583,399,574,424],0,1,[572,420,559,415,555,403,575,397,579,400,572,420],0],[2,1,[547,421,572,430,558,467,532,459,547,421],0,1,[549,425,567,432,556,463,537,457,549,425],0],[2,1,[541,419,526,457,501,449,513,413,518,411,541,419],0,1,[537,421,524,453,506,447,515,415,518,414,537,421],0],[0,0,[615,407,627,391,643,395,638,413,615,407],0,0,0,2],[0,0,[612,410,614,408,637,415,633,426,612,410],0,0,0,2],[0,0,[604,404,591,394,587,389,600,383,610,386,604,404],0,0,0,2],[0,0,[611,409,606,405,611,386,625,390,611,409],0,0,0,2],[2,1,[421,369,432,337,445,340,437,373,421,369],0,0,0,0],[2,1,[417,367,396,361,405,331,407,330,428,336,417,367],0,0,0,0],[2,1,[387,396,395,367,435,379,428,407,387,396],0,0,0,0],[7,1,[388,367,371,362,371,361,375,357,395,339,396,340,388,367],0,0,0,0],[2,1,[387,373,381,394,347,385,347,384,351,380,365,366,387,373],0,0,0,0],[2,1,[392,445,367,438,376,399,403,406,392,445],0,0,0,0],[2,1,[400,442,399,441,409,408,426,413,421,433,400,442],0,1,[404,436,411,412,422,415,418,430,404,436],0],[7,1,[385,452,370,461,361,466,360,465,365,444,387,450,387,451,385,452],0,0,0,0],[2,1,[371,474,370,473,401,454,414,458,408,482,371,474],0,1,[378,472,401,458,410,460,405,478,378,472],0],[2,1,[385,483,406,488,397,522,377,516,385,483],0,0,0,0],[2,1,[356,482,362,478,379,482,371,514,349,508,356,482],0,1,[358,484,362,481,375,484,369,510,353,506,358,484],0],[2,1,[332,440,339,413,365,419,358,446,332,440],0,0,0,0],[2,1,[341,407,346,391,371,398,367,414,341,407],0,0,0,0],[7,1,[335,408,327,406,329,403,339,392,335,408],0,0,0,0],[2,1,[333,412,326,439,306,434,309,428,324,410,333,412],0,1,[329,414,324,435,311,432,312,430,325,413,329,414],0],[2,1,[293,457,294,454,302,440,315,443,310,462,293,457],0,0,0,0],[2,1,[282,481,290,462,308,468,301,494,281,488,282,481],0,0,0,0],[2,1,[315,466,343,475,343,476,340,477,325,485,309,493,308,493,308,493,315,466],0,1,[323,482,313,487,317,470,335,476,323,482],0],[2,1,[317,460,321,444,357,452,352,471,351,471,317,460],0,0,0,0],[2,1,[348,484,348,485,343,506,321,500,321,499,348,484],0,0,0,0],[7,1,[287,503,278,503,280,494,295,498,295,499,287,503],0,0,0,0],[2,1,[320,524,326,508,354,516,348,532,320,524],0,1,[324,521,328,512,350,518,346,528,324,521],0],[2,1,[317,529,347,538,337,565,308,554,317,529],0,0,0,0],[2,1,[305,529,305,530,277,520,277,519,296,510,305,529],0,1,[295,514,300,525,284,519,295,514],0],[2,1,[300,508,311,503,320,506,311,529,310,529,300,508],0,1,[304,510,311,507,316,508,310,522,304,510],0],[2,1,[277,525,308,535,302,551,280,543,277,534,277,525],0,0,0,0],[2,1,[309,561,299,583,298,583,285,561,282,552,283,551,309,561],0,0,0,0],[2,1,[315,563,335,570,323,606,321,607,303,589,315,563],0,0,0,0],[2,1,[388,593,393,566,424,573,418,599,388,593],0,1,[392,590,395,570,420,575,415,595,392,590],0],[2,1,[404,562,394,560,399,529,413,533,404,562],0,1,[402,559,397,558,401,533,409,535,402,559],0],[2,1,[408,563,417,534,433,539,426,567,408,563],0,1,[412,561,419,538,429,541,423,563,412,561],0],[2,1,[366,549,388,557,382,591,359,586,366,549],0,1,[368,553,384,559,380,587,363,584,368,553],0],[2,1,[362,548,355,586,338,582,351,544,362,548],0,0,0,0],[2,1,[389,551,353,538,360,517,393,527,389,551],0,0,0,0],[2,1,[331,602,336,588,373,596,369,611,331,602],0,1,[335,599,338,592,369,598,367,607,335,599],0],[2,1,[327,612,330,605,368,615,363,633,346,630,327,612],0,0,0,0],[2,1,[374,616,411,625,407,640,376,636,369,634,374,616],0,0,0,0],[2,1,[375,612,379,597,416,605,412,621,375,612],0,0,0,0],[2,1,[464,566,434,560,439,540,468,549,464,566],0,0,0,0],[2,1,[462,572,454,603,425,594,432,566,462,572],0,0,0,0],[2,1,[467,576,474,551,494,557,487,581,467,576],0,1,[471,574,476,555,490,559,485,577,471,574],0],[2,1,[460,605,466,582,486,587,479,612,460,605],0,1,[464,603,468,586,482,589,477,607,464,603],0],[2,1,[445,625,440,644,422,642,413,641,419,620,445,625],0,1,[441,628,437,640,423,639,417,638,421,623,441,628],0],[2,1,[446,622,420,616,424,600,450,608,446,622],0,0,0,0],[2,1,[467,646,446,644,456,610,477,618,469,646,467,646],0,0,0,0],[2,1,[492,646,476,646,479,633,495,637,492,646],0,1,[490,643,480,643,482,637,491,639,490,643],0],[7,1,[510,647,496,647,499,638,524,645,524,646,510,647],0,0,0,0],[2,1,[518,613,511,635,481,627,487,603,518,613],0,1,[514,615,509,631,485,625,490,607,514,615],0],[2,1,[529,582,496,572,500,558,534,568,529,582],0,1,[527,578,500,569,502,563,529,570,527,578],0],[2,1,[528,586,520,607,489,597,495,576,528,586],0,1,[523,588,518,603,493,595,497,580,523,588],0],[2,1,[538,642,517,637,525,612,546,619,538,642],0,0,0,0],[2,1,[552,644,544,644,542,644,550,620,568,626,562,642,552,644],0,0,0,0],[2,1,[547,613,558,575,582,582,570,620,547,613],0,0,0,0],[2,1,[544,612,527,606,540,570,554,574,544,612],0,1,[541,607,531,604,542,574,550,577,541,607],0],[2,1,[594,637,570,641,570,640,580,609,602,619,594,637],0,1,[592,634,574,637,582,614,598,620,592,634],0],[5,4,[602,635,608,621,627,629,602,635]],[2,1,[646,560,643,575,622,572,626,556,646,560],0,1,[642,563,640,571,626,569,629,560,642,563],0],[2,1,[647,556,627,552,632,528,652,533,647,556],0,1,[644,552,631,549,635,532,648,536,644,552],0],[2,1,[621,549,616,571,594,567,602,542,621,549],0,0,0,0],[2,1,[622,545,603,538,608,522,626,527,622,545],0,0,0,0],[2,1,[618,597,626,579,641,581,637,602,618,597],0,0,0,0],[5,4,[617,598,636,604,631,627,630,628,608,619,617,598]],[2,1,[619,577,610,598,587,586,592,573,619,577],0,1,[615,580,609,593,591,584,594,576,615,580],0],[2,1,[609,601,602,616,580,607,586,590,609,601],0,0,0,0],[5,4,[658,608,679,611,661,618,658,608]],[5,4,[656,608,659,618,640,625,638,626,642,606,656,608]],[5,4,[666,607,643,604,649,576,672,581,666,607]],[5,4,[683,610,668,608,674,581,690,584,683,610,683,610]],[2,1,[669,574,650,570,658,535,679,540,669,574],0,0,0,0],[2,1,[673,575,678,557,696,562,692,578,673,575],0,0,0,0],[2,3,[679,556,683,541,700,546,696,560,679,556],0,0,0,2],[5,4,[705,579,727,586,725,592,712,598,705,579]],[5,4,[703,578,710,599,686,609,686,609,694,576,703,578]],[2,3,[714,580,695,574,702,546,718,550,714,580],0,0,0,2],[2,3,[727,584,716,581,720,551,735,555,727,584],0,0,0,2],[5,4,[757,577,734,589,727,591,734,569,757,577]],[5,4,[760,576,734,567,737,555,767,563,764,574,760,576]],[7,4,[766,573,769,563,780,566,766,573],0,0,0,0],[2,1,[638,501,659,509,652,531,630,526,638,501],0,1,[640,506,655,511,650,527,634,524,640,506],0],[2,1,[634,500,626,525,609,520,618,493,634,500],0,0,0,0],[2,1,[649,481,666,486,660,505,642,499,649,481],0,0,0,0],[2,1,[645,480,639,497,619,490,624,474,645,480],0,0,0,0],[2,3,[671,492,672,487,699,495,690,508,671,492],0,0,0,2],[2,3,[664,512,670,495,671,494,689,510,682,521,664,512],0,0,0,2],[2,1,[664,514,681,523,672,537,658,533,664,514],0,0,0,0],[2,1,[668,464,658,477,626,468,635,439,668,464],0,0,0,0],[2,3,[682,476,684,476,700,488,700,489,680,484,682,476],0,0,0,2],[2,3,[669,465,681,474,679,483,660,478,669,465],0,0,0,2],[2,3,[703,523,731,535,727,551,696,543,703,523],0,0,0,2],[2,3,[715,526,721,505,736,516,732,533,715,526],0,0,0,2],[2,3,[714,526,704,522,713,498,720,504,714,526],0,0,0,2],[2,3,[685,520,699,528,694,542,674,537,685,520],0,0,0,2],[2,3,[686,518,704,491,711,497,700,526,686,518],0,0,0,2],[0,0,[687,430,667,424,672,403,692,409,687,430],0,0,0,2],[0,0,[665,423,643,417,649,397,670,403,665,423],0,0,0,2],[0,0,[663,425,657,444,638,430,642,418,663,425],0,0,0,2],[0,0,[665,425,686,432,680,458,661,448,659,446,665,425],0,0,0,2],[0,0,[712,439,689,431,694,409,719,416,712,439],0,0,0,2],[0,0,[712,441,708,456,684,449,688,433,712,441],0,0,0,2],[0,0,[708,458,704,472,682,459,684,451,708,458],0,0,0,2],[0,0,[751,460,736,455,746,424,759,427,751,460],0,0,0,2],[0,0,[739,439,716,432,721,416,745,423,739,439],0,0,0,2],[0,0,[739,441,734,454,712,447,716,434,739,441],0,0,0,2],[0,0,[730,455,722,482,706,473,712,449,730,455],0,0,0,2],[0,0,[732,456,750,462,742,492,735,490,724,483,732,456],0,0,0,2],[2,3,[753,542,747,556,729,551,733,538,753,542],0,0,0,2],[2,3,[757,534,754,541,733,537,735,528,757,534],0,0,0,2],[2,3,[749,530,736,526,742,501,756,506,749,530],0,0,0,2],[2,3,[757,532,751,531,758,507,767,510,757,532],0,0,0,2],[2,3,[773,535,786,539,779,564,767,561,773,535],0,0,0,2],[5,4,[771,534,765,561,749,556,760,531,771,534]],[2,3,[786,537,761,529,769,511,791,518,786,537],0,0,0,2],[5,4,[811,545,798,521,816,527,811,545]],[2,3,[814,549,813,547,818,527,840,535,840,536,814,549],0,0,0,2],[2,3,[803,553,804,554,782,565,781,565,785,548,803,553],0,0,0,2],[2,3,[802,532,789,537,788,536,793,519,796,520,802,532],0,0,0,2],[5,4,[803,533,812,550,807,552,786,546,787,540,803,533]],[7,3,[849,529,829,522,849,521,849,529],0,1,0,3,1],[7,0,[851,529,851,521,866,521,851,529],0,1,0,3,1],[0,0,[786,466,770,462,777,432,792,436,786,466],0,0,0,2],[0,0,[768,461,753,457,761,428,775,431,768,461],0,0,0,2],[0,0,[818,460,791,450,794,437,823,445,818,460],0,0,0,2],[0,0,[817,462,813,474,788,466,791,452,817,462],0,0,0,2],[0,0,[779,466,775,481,749,473,753,459,779,466],0,0,0,2],[0,0,[775,483,769,501,744,493,749,475,775,483],0,0,0,2],[0,0,[776,485,781,467,813,475,806,494,776,485],0,0,0,2],[0,0,[776,486,806,496,800,512,771,502,776,486],0,0,0,2],[0,0,[865,512,843,513,842,484,866,483,865,512],0,0,0,2],[0,0,[867,512,868,483,887,483,880,512,867,512],0,0,0,2],[0,0,[870,465,865,481,842,482,842,465,870,465],0,0,0,2],[0,0,[870,463,842,463,841,450,872,458,870,463],0,0,0,2],[0,0,[867,481,874,459,891,464,887,481,867,481],0,0,0,2],[0,0,[825,503,826,502,841,507,841,513,825,513,825,503],0,0,0,2],[0,0,[823,501,823,513,805,513,802,512,808,496,823,501],0,0,0,2],[0,0,[840,484,841,505,808,494,815,476,840,484],0,0,0,2],[0,0,[840,459,820,459,825,445,839,449,840,459],0,0,0,2],[0,0,[840,461,840,482,815,474,820,461,840,461],0,0,0,2],[4,-1,[1552,485,1503,497,1495,498,1401,338,1491,308,1552,485]],[4,-1,[1596,401,1521,396,1491,308,1596,274,1596,401]],[4,-1,[1596,401,1596,474,1552,485,1521,396,1596,401]],[4,-1,[1256,234,1334,176,1429,329,1401,338,1256,234]],[4,-1,[1365,226,1334,176,1456,84,1498,168,1365,226]],[4,-1,[1365,226,1498,168,1558,287,1429,329,1365,226]],[4,-1,[1498,168,1456,84,1564,4,1596,4,1596,164,1498,168]],[4,-1,[1498,168,1596,164,1596,274,1558,287,1498,168]],[4,-1,[1196,208,1085,160,1151,40,1282,98,1196,208]],[4,-1,[1196,208,1282,98,1328,118,1324,183,1256,234,1196,208]],[4,-1,[1151,40,1170,4,1336,4,1328,118,1151,40]],[4,-1,[1356,4,1481,4,1492,58,1433,102,1356,4]],[4,-1,[1481,4,1564,4,1492,58,1481,4]],[4,-1,[1336,4,1356,4,1433,102,1324,183,1336,4]],[4,-1,[1039,154,930,138,889,4,1056,4,1039,154]],[4,-1,[1039,154,1056,4,1170,4,1085,160,1039,154]],[4,-1,[585,112,498,4,612,4,585,112]],[4,-1,[704,163,636,174,585,112,612,4,738,4,704,163]],[4,-1,[793,147,704,163,738,4,804,4,793,147]],[4,-1,[458,126,408,58,434,4,498,4,551,70,458,126]],[4,-1,[458,126,345,195,344,195,408,58,458,126]],[4,-1,[512,236,463,260,345,195,428,144,512,236]],[4,-1,[512,236,428,144,551,70,636,174,512,236]],[4,-1,[263,150,125,74,143,4,260,4,263,150]],[4,-1,[125,74,4,8,4,4,143,4,125,74]],[4,-1,[381,117,261,71,260,4,434,4,381,117]],[4,-1,[381,117,344,195,263,150,261,71,381,117]],[4,-1,[116,204,62,312,4,299,4,178,116,204]],[4,-1,[116,204,229,231,203,344,62,312,116,204]],[4,-1,[91,198,4,178,4,8,175,102,91,198]],[4,-1,[229,231,91,198,175,102,249,142,229,231]],[4,-1,[310,259,228,349,203,344,229,228,310,259]],[4,-1,[310,259,229,228,249,142,361,204,310,259]],[4,-1,[364,340,326,371,228,349,289,283,364,340]],[4,-1,[364,340,289,283,361,204,463,260,364,340]],[4,-1,[144,446,40,472,24,476,4,479,4,299,149,331,144,446]],[4,-1,[309,403,144,446,149,331,326,371,309,403]],[4,-1,[100,479,249,507,98,509,100,479]],[4,-1,[4,484,75,474,100,479,98,509,4,510,4,484]],[4,-1,[149,573,4,526,4,510,146,508,149,573]],[4,-1,[222,596,197,589,149,573,146,508,249,507,251,508,266,528,222,596]],[4,-1,[126,623,234,660,220,702,151,722,126,623]],[4,-1,[4,588,24,592,47,598,72,604,126,623,151,722,4,766,4,588]],[4,-1,[320,719,441,733,507,754,371,841,320,719]],[4,-1,[206,799,325,731,371,841,286,896,206,799]],[4,-1,[206,799,145,724,210,705,320,719,325,731,206,799]],[4,-1,[143,725,130,887,4,903,4,766,143,725]],[4,-1,[130,887,122,996,4,996,4,903,130,887]],[4,-1,[132,861,282,891,286,896,131,996,122,996,132,861]],[4,-1,[134,835,143,725,145,724,207,800,134,835]],[4,-1,[132,861,134,835,207,800,282,891,132,861]],[4,-1,[473,888,375,923,364,846,434,801,473,888]],[4,-1,[473,888,520,996,387,996,375,923,473,888]],[4,-1,[387,996,287,996,275,903,364,846,387,996]],[4,-1,[287,996,131,996,275,903,287,996]],[4,-1,[574,747,696,800,607,931,520,862,574,747]],[4,-1,[552,737,574,747,520,862,438,798,530,739,552,737]],[4,-1,[525,866,479,902,434,801,438,798,525,866]],[4,-1,[525,866,607,931,563,996,520,996,479,902,525,866]],[4,-1,[712,803,874,839,836,931,808,996,685,996,712,803]],[4,-1,[693,938,685,996,563,996,626,904,693,938]],[4,-1,[712,803,693,938,626,904,696,800,712,803]],[4,-1,[1157,870,1244,996,1148,996,1157,870]],[4,-1,[1038,854,1152,864,1157,870,1148,996,1078,996,1038,854]],[4,-1,[922,844,1038,854,1078,996,955,996,922,844]],[4,-1,[1455,858,1596,949,1596,996,1440,996,1455,858]],[4,-1,[1381,810,1455,858,1440,996,1335,996,1381,810]],[4,-1,[1280,805,1319,900,1204,939,1152,864,1280,805]],[4,-1,[1319,900,1344,959,1335,996,1244,996,1204,939,1319,900]],[4,-1,[1280,805,1334,780,1381,810,1344,959,1280,805]],[4,-1,[1504,793,1571,690,1596,697,1596,796,1504,793]],[4,-1,[1504,793,1596,796,1596,949,1459,860,1504,793]],[4,-1,[1429,684,1457,657,1547,682,1571,690,1525,760,1429,684]],[4,-1,[1429,684,1525,760,1459,860,1334,780,1429,684]],[6,2,[328,697,329,706,325,708,310,703,308,700,314,693,328,697]],[6,2,[1221,469,1220,460,1223,458,1239,463,1241,466,1235,473,1221,469]]],"f":[[2,[898,53,924,137,890,133,898,53]],[2,[882,132,793,147,804,4,877,4,883,124,882,132]],[2,[1499,506,1511,501,1551,494,1596,488,1596,508,1500,507,1499,506]],[2,[1596,609,1585,606,1518,583,1484,570,1482,569,1500,507,1596,508,1596,609]],[2,[922,844,955,996,875,996,883,841,922,844]],[2,[815,996,848,919,883,841,883,841,875,996,815,996]],[2,[117,468,286,444,265,480,117,468]],[2,[317,626,222,596,266,528,322,605,317,626]]],"s":[[0,5.4,[-24,584,24,593,71,604,118,617,166,632,214,649,261,670,308,691,357,710,407,726,458,736,511,740,565,735,618,724,669,705,719,681,768,654,816,625,863,596,909,568,956,544,1001,525,1047,512,1091,505,1136,504,1181,509,1227,521,1273,538,1320,561,1366,586,1413,613,1461,640,1509,665,1559,686,1609,703],0,0,0,0,1],[0,5.4,[-16,539,33,550,82,562,131,575,180,591,228,607,278,619,327,631,375,640,422,647,466,650,510,651,553,648,596,641,641,629,688,613,736,593,784,569,834,544,883,518,934,495,984,476,1036,462,1087,455,1139,455,1190,462,1241,476,1292,493,1342,514,1391,535,1441,556,1490,576,1538,592,1585,606,1631,616],0,0,0,0,1],[0,6.67,[321,694,330,664,339,634]],[0,6.67,[884,583,870,557,856,532]],[0,6.67,[1215,517,1221,495,1228,472]],[5,4,[884,153,884,137,888,112,890,95,893,78,894,60,895,43,892,26,885,0]],[0,7.28,[884,153,884,169,877,194,872,211,867,228,862,245,859,262,858,280,861,307,926,322],0,0,0,0,1],[5,4,[1479,507,1495,505,1513,497,1526,494,1540,493,1553,491,1567,489,1580,486,1600,483]],[0,7.44,[1479,507,1463,509,1438,503,1421,500,1405,498,1388,494,1372,489,1356,486,1339,484,1322,481,1306,477,1290,473,1273,472,1256,469,1240,464,1223,460,1207,456,1190,452,1174,450,1158,445,1143,437,1127,430,1111,425,1095,420,1078,415,1062,410,1045,406,1029,402,1012,399,996,395,979,391,962,388,945,386,928,383,913,381],0,0,0,0,1],[5,4,[884,819,879,834,869,859,862,876,855,893,849,909,842,926,835,943,827,959,820,975,809,1000]],[0,7.2,[884,819,890,804,883,779,879,763,875,746,872,729,868,712,865,696,863,679,860,662,858,646],0,0,0,0,1],[5,4,[272,507,256,506,232,501,216,497,201,493,186,488,170,483,155,479,139,476,123,473,107,470,90,469,74,469,57,471,41,475,25,479,0,482]],[0,7.36,[272,507,288,509,311,497,327,490,342,482,358,474,373,465,388,456,403,447,418,439,434,433,450,426,467,420,483,414,499,408,516,403,533,400,550,396,567,391,583,385,599,378,616,371,637,362],0,0,0,0,1],[1,3.33,[1082,834,1119,505]],[1,3.8,[1100,674,1380,702]],[3,1.03,[1266,690,1232,798]],[3,1.03,[1091,755,1243,764]],[3,1.03,[1158,759,1165,826]],[3,1.03,[1086,794,1162,797]],[3,1.03,[1129,796,1131,828]],[3,1.03,[1084,817,1131,825]],[3,1.03,[1109,821,1108,833]],[3,1.03,[1082,834,1108,833]],[3,1.03,[1117,836,1113,822]],[3,1.03,[1108,833,1117,836]],[3,1.03,[1111,821,1118,795]],[3,1.03,[1130,811,1112,815]],[3,1.03,[1100,794,1098,819]],[3,1.03,[1113,812,1099,806]],[3,1.03,[1130,815,1164,816]],[3,1.03,[1149,816,1148,827]],[3,1.03,[1131,828,1148,826]],[3,1.03,[1148,827,1165,826]],[3,1.03,[1148,815,1148,796]],[3,1.03,[1130,806,1148,802]],[3,1.03,[1126,795,1135,758]],[3,1.03,[1132,770,1160,778]],[3,1.03,[1146,796,1145,774]],[3,1.03,[1129,782,1145,783]],[3,1.03,[1147,774,1149,758]],[3,1.03,[1117,757,1115,795]],[3,1.03,[1089,771,1116,772]],[3,1.03,[1105,795,1102,772]],[3,1.03,[1102,772,1104,756]],[3,1.03,[1130,779,1116,775]],[3,1.03,[1132,770,1116,762]],[3,1.03,[1201,761,1189,815]],[3,1.03,[1162,797,1194,795]],[3,1.03,[1164,821,1189,815]],[3,1.03,[1175,796,1175,818]],[3,1.03,[1175,807,1191,808]],[3,1.03,[1177,760,1166,797]],[3,1.03,[1171,779,1160,778]],[3,1.03,[1174,769,1159,767]],[3,1.03,[1172,778,1197,780]],[3,1.03,[1184,796,1181,779]],[3,1.03,[1182,779,1186,760]],[3,1.03,[1196,786,1232,798]],[3,1.03,[1191,808,1212,814]],[3,1.03,[1215,792,1212,814]],[3,1.03,[1193,797,1213,806]],[3,1.03,[1215,762,1219,793]],[3,1.03,[1216,772,1197,779]],[3,1.03,[1207,789,1213,773]],[3,1.03,[1238,779,1216,771]],[3,1.03,[1226,763,1224,774]],[3,1.03,[1227,775,1224,795]],[3,1.03,[1171,681,1154,759]],[3,1.03,[1095,718,1163,718]],[3,1.03,[1130,718,1135,758]],[3,1.03,[1109,756,1113,718]],[3,1.03,[1133,740,1111,739]],[3,1.03,[1131,727,1112,729]],[3,1.03,[1124,757,1128,740]],[3,1.03,[1111,742,1093,737]],[3,1.03,[1112,728,1094,729]],[3,1.03,[1092,747,1110,749]],[3,1.03,[1158,741,1132,735]],[3,1.03,[1146,718,1151,739]],[3,1.03,[1149,730,1131,731]],[3,1.03,[1161,728,1147,724]],[3,1.03,[1145,738,1142,758]],[3,1.03,[1141,678,1144,718]],[3,1.03,[1121,718,1120,676]],[3,1.03,[1120,694,1142,695]],[3,1.03,[1121,709,1143,705]],[3,1.03,[1098,694,1121,698]],[3,1.03,[1107,718,1108,696]],[3,1.03,[1111,696,1114,676]],[3,1.03,[1143,703,1167,703]],[3,1.03,[1158,680,1152,703]],[3,1.03,[1201,684,1200,761]],[3,1.03,[1163,720,1200,735]],[3,1.03,[1183,760,1181,727]],[3,1.03,[1182,744,1200,743]],[3,1.03,[1191,744,1191,761]],[3,1.03,[1158,743,1182,750]],[3,1.03,[1166,759,1165,745]],[3,1.03,[1169,746,1170,723]],[3,1.03,[1169,736,1181,738]],[3,1.03,[1201,708,1166,707]],[3,1.03,[1181,707,1185,682]],[3,1.03,[1183,693,1201,697]],[3,1.03,[1169,694,1182,699]],[3,1.03,[1179,726,1186,708]],[3,1.03,[1201,718,1182,718]],[3,1.03,[1174,707,1171,723]],[3,1.13,[1201,728,1255,726]],[3,1.03,[1232,727,1228,763]],[3,1.03,[1230,747,1200,745]],[3,1.03,[1214,728,1214,746]],[3,1.03,[1231,737,1214,733]],[3,1.03,[1212,746,1215,762]],[3,1.13,[1248,749,1230,744]],[3,1.13,[1239,688,1233,727]],[3,1.13,[1201,705,1236,706]],[3,1.03,[1217,705,1220,728]],[3,1.03,[1201,717,1219,721]],[3,1.13,[1224,686,1220,705]],[3,1.13,[1236,711,1259,713]],[3,1.13,[1254,730,1321,752]],[3,1.13,[1238,778,1258,785]],[3,1.13,[1296,744,1292,758,1288,772,1286,780,1283,781]],[3,1.13,[1245,756,1289,768]],[3,1.13,[1265,761,1258,785]],[3,1.13,[1260,776,1283,781]],[3,1.13,[1266,762,1272,736]],[3,1.13,[1268,751,1291,759]],[3,1.13,[1328,697,1321,752]],[3,1.13,[1284,740,1294,693]],[3,1.13,[1325,719,1289,716]],[3,1.13,[1305,747,1316,718]],[3,1.13,[1309,735,1286,729]],[3,1.13,[1289,715,1262,705]],[3,1.13,[1270,735,1281,712]],[3,1.13,[1355,699,1351,723,1350,732,1348,734]],[3,1.13,[1324,730,1348,734]],[3,1.13,[1352,717,1326,712]],[2,2,[1278,692,1298,549]],[3,1.13,[1383,594,1370,701]],[3,1.13,[1290,605,1380,619]],[3,1.13,[1317,695,1331,611]],[3,1.13,[1326,643,1375,655]],[3,1.13,[1343,698,1342,647]],[3,1.13,[1342,679,1373,676]],[3,1.13,[1363,652,1354,678]],[3,1.13,[1321,668,1342,674]],[3,1.13,[1329,697,1332,671]],[3,1.13,[1348,649,1360,616]],[3,1.13,[1377,639,1353,635]],[3,1.13,[1354,632,1330,621]],[3,1.13,[1283,652,1323,661]],[3,1.13,[1301,656,1293,693]],[3,1.13,[1281,670,1298,672]],[3,1.13,[1327,637,1287,628]],[3,1.13,[1313,608,1308,633]],[3,1.13,[1310,634,1302,657]],[3,1.13,[1337,612,1345,575]],[3,1.13,[1356,615,1360,582]],[3,1.13,[1294,574,1343,586]],[3,1.13,[1318,580,1309,608]],[3,1.13,[1314,592,1339,600]],[3,1.13,[1318,580,1321,562]],[3,1.13,[1376,646,1405,652]],[3,1.13,[1372,678,1393,679]],[3,1.13,[1399,651,1393,679]],[3,1.13,[1408,610,1382,647]],[3,1.13,[1379,622,1398,624]],[3,1.13,[1405,652,1417,615]],[3,1.13,[1392,633,1408,643]],[3,1.13,[1110,582,1288,622]],[3,1.27,[1205,603,1182,682]],[3,1.27,[1153,592,1130,677]],[3,1.27,[1104,634,1140,637]],[3,1.27,[1133,664,1102,654]],[3,1.27,[1125,635,1124,661]],[3,1.03,[1118,659,1115,676]],[3,1.27,[1107,611,1145,619]],[3,1.27,[1133,587,1125,615]],[3,1.27,[1142,630,1195,640]],[3,1.27,[1164,634,1154,679]],[3,1.27,[1137,651,1159,657]],[3,1.03,[1134,660,1156,671]],[3,1.03,[1146,666,1151,655]],[3,1.27,[1160,654,1189,660]],[3,1.03,[1169,656,1167,681]],[3,1.03,[1168,668,1186,670]],[3,1.27,[1177,597,1170,635]],[3,1.27,[1147,614,1173,619]],[3,1.27,[1173,620,1199,623]],[3,1.13,[1245,688,1246,613]],[3,1.13,[1246,657,1283,655]],[3,1.13,[1258,657,1261,690]],[3,1.13,[1246,634,1286,636]],[3,1.13,[1265,635,1265,656]],[3,1.13,[1268,618,1266,635]],[3,1.13,[1192,648,1246,668]],[3,1.13,[1209,685,1215,657]],[3,1.13,[1225,686,1229,662]],[3,1.13,[1187,665,1212,669]],[3,1.13,[1217,657,1240,611]],[3,1.13,[1246,643,1223,644]],[3,1.13,[1233,626,1246,633]],[3,1.13,[1226,639,1198,628]],[3,1.13,[1216,606,1213,634]],[3,1.13,[1221,607,1230,521]],[3,1.13,[1226,566,1295,571]],[3,1.13,[1256,568,1254,614]],[3,1.13,[1255,587,1223,588]],[3,1.13,[1241,611,1245,587]],[3,1.13,[1292,594,1255,592]],[3,1.13,[1271,569,1270,593]],[3,1.13,[1270,593,1267,617]],[3,1.13,[1268,569,1268,537]],[3,1.13,[1268,558,1297,556]],[3,1.13,[1247,567,1251,530]],[3,1.13,[1228,542,1250,546]],[3,1.27,[1152,591,1169,508]],[3,1.27,[1158,561,1225,571]],[3,1.27,[1182,598,1187,565]],[3,1.13,[1200,602,1208,568]],[3,1.13,[1223,590,1204,586]],[3,1.27,[1184,582,1154,579]],[3,1.27,[1191,566,1200,514]],[3,1.13,[1195,545,1227,551]],[3,1.13,[1208,547,1215,518]],[3,1.27,[1164,532,1196,536]],[3,1.27,[1174,563,1178,533]],[3,1.27,[1159,560,1114,549]],[3,1.27,[1164,536,1117,524]],[3,1.27,[1140,530,1145,505]],[3,1.27,[1142,530,1138,555]],[3,1.27,[1139,555,1129,586]],[1,4.07,[757,749,776,698,790,659,782,645]],[2,2.2,[1102,659,858,646]],[3,1.27,[947,651,962,541]],[3,1.27,[1112,566,960,554]],[3,1.27,[1035,560,1036,514]],[3,1.27,[1080,563,1087,505]],[3,1.27,[1115,538,1083,537]],[3,1.27,[1116,528,1085,523]],[3,1.27,[1098,565,1099,537]],[3,1.27,[1083,541,1036,534]],[3,1.27,[1060,537,1065,509]],[3,1.27,[1047,536,1050,511]],[3,1.27,[1062,538,1058,562]],[3,1.27,[1050,536,1046,561]],[3,1.27,[991,556,993,529]],[3,1.27,[1018,559,1019,520]],[3,1.27,[1035,541,1018,541]],[3,1.27,[1018,543,992,544]],[3,1.27,[971,538,977,555]],[3,1.27,[1011,654,1022,559]],[3,1.27,[1017,597,1107,611]],[3,1.27,[1054,657,1055,603]],[3,1.27,[1054,631,1104,634]],[3,1.27,[1079,633,1075,658]],[3,1.27,[1084,607,1081,633]],[3,1.27,[1069,605,1065,632]],[3,1.27,[1014,623,1054,626]],[3,1.27,[1036,656,1037,625]],[3,1.27,[1013,634,1037,639]],[3,1.27,[1031,624,1033,600]],[3,1.27,[1056,603,1064,562]],[3,1.27,[1077,606,1083,564]],[3,1.27,[1110,586,1080,584]],[3,1.27,[1090,608,1095,585]],[3,1.27,[1080,586,1059,585]],[3,1.27,[1041,560,1038,600]],[3,1.27,[1039,584,1019,583]],[3,1.27,[1059,588,1039,583]],[3,1.27,[953,606,1015,619]],[3,1.27,[986,653,990,614]],[3,1.27,[988,634,1013,636]],[3,1.27,[950,625,988,630]],[3,1.27,[966,652,966,627]],[3,1.27,[966,627,967,609]],[3,1.27,[976,611,988,556]],[3,1.27,[1018,594,981,589]],[3,1.27,[997,591,1002,557]],[3,1.27,[994,614,1000,592]],[3,1.27,[981,588,956,582]],[3,1.27,[984,571,959,564]],[3,1.27,[903,649,902,573]],[3,1.27,[953,604,903,601]],[3,1.27,[957,574,916,565]],[3,1.27,[940,552,948,572]],[3,1.27,[931,603,932,569]],[3,1.27,[932,583,956,584]],[3,1.27,[932,580,902,580]],[3,1.27,[928,602,924,650]],[3,1.27,[903,627,926,625]],[3,1.27,[926,626,950,626]],[3,1.27,[846,606,873,647]],[3,1.27,[824,620,832,636]],[3,1.27,[857,623,832,636]],[3,1.27,[903,618,855,620]],[3,1.27,[881,619,881,585]],[3,1.27,[903,602,881,602]],[3,1.27,[878,619,879,647]],[3,1.27,[922,650,920,809]],[3,1.27,[848,779,904,649]],[3,1.27,[921,720,873,720]],[3,1.27,[887,688,921,704]],[3,1.27,[896,720,896,693]],[3,1.27,[922,671,894,673]],[3,1.27,[903,695,912,672]],[3,1.27,[920,783,848,779]],[3,1.27,[857,757,881,769]],[3,1.27,[921,751,877,753]],[3,1.27,[895,720,893,752]],[3,1.27,[894,733,921,735]],[3,1.27,[905,752,906,782]],[3,1.27,[920,800,889,801]],[3,1.27,[868,733,780,687]],[3,1.27,[828,692,828,712]],[3,1.27,[864,687,828,692]],[3,1.27,[868,711,833,714]],[3,1.27,[888,687,862,677]],[3,1.27,[884,648,884,685]],[3,1.27,[897,667,884,662]],[3,1.27,[830,713,807,765]],[3,1.27,[766,726,815,747]],[3,1.27,[786,735,778,756]],[3,1.27,[757,749,778,756]],[3,1.27,[779,753,807,765]],[3,1.27,[811,703,793,738]],[3,1.27,[773,705,803,719]],[3,1.27,[814,748,855,763]],[3,1.27,[831,772,836,756]],[3,1.27,[831,772,807,765]],[3,1.27,[838,757,850,724]],[3,1.03,[1088,776,921,750]],[3,1.27,[1024,655,1014,765]],[3,1.27,[1019,709,922,697]],[3,1.27,[972,652,966,703]],[3,1.27,[945,651,941,700]],[3,1.27,[943,674,922,673]],[3,1.27,[969,682,943,680]],[3,1.27,[995,706,999,654]],[3,1.27,[1022,677,998,673]],[3,1.27,[997,683,969,682]],[3,1.27,[998,668,970,667]],[3,1.27,[960,702,952,755]],[3,1.27,[956,730,921,724]],[3,1.27,[940,700,937,727]],[3,1.27,[985,760,990,705]],[3,1.27,[1017,734,988,733]],[3,1.27,[1004,734,1006,707]],[3,1.03,[1015,752,986,747]],[3,1.03,[1002,750,1005,734]],[3,1.03,[1000,762,1004,750]],[3,1.27,[988,727,957,723]],[3,1.27,[987,743,955,739]],[3,1.03,[1094,723,1017,727]],[3,1.03,[1060,657,1059,725]],[3,1.03,[1021,688,1059,698]],[3,1.03,[1033,727,1039,692]],[3,1.03,[1036,708,1059,713]],[3,1.03,[1044,726,1045,710]],[3,1.03,[1020,703,1037,705]],[3,1.03,[1019,713,1035,719]],[3,1.03,[1060,682,1022,677]],[3,1.27,[1042,679,1047,656]],[3,1.03,[1060,665,1044,668]],[3,1.03,[1043,694,1043,680]],[3,1.03,[1060,684,1099,682]],[3,1.03,[1097,700,1059,698]],[3,1.03,[1079,683,1083,699]],[3,1.03,[1089,683,1094,700]],[3,1.03,[1077,699,1077,724]],[3,1.03,[1059,709,1077,707]],[3,1.03,[1068,725,1067,708]],[3,1.03,[1077,711,1096,706]],[3,1.03,[1077,658,1081,683]],[3,1.03,[1060,674,1080,674]],[3,1.03,[1079,670,1100,669]],[3,1.03,[1062,725,1058,772]],[3,1.03,[1060,746,1016,739]],[3,1.03,[1043,726,1041,743]],[3,1.03,[1032,727,1030,742]],[3,1.03,[1061,736,1042,735]],[3,1.03,[1035,768,1036,743]],[3,1.03,[1059,756,1035,754]],[3,1.03,[1035,753,1015,751]],[3,1.03,[1090,758,1060,747]],[3,1.03,[1092,744,1061,737]],[3,1.03,[1077,724,1081,742]],[3,1.03,[1076,753,1079,741]],[3,1.03,[1080,754,1071,774]],[3,1.03,[1058,762,1076,764]],[3,1.27,[993,761,979,827]],[3,1.27,[984,803,920,789]],[3,1.27,[965,757,957,797]],[3,1.27,[948,754,942,794]],[3,1.27,[945,772,920,769]],[3,1.27,[961,779,945,775]],[3,1.27,[989,778,962,773]],[3,1.27,[956,797,952,820]],[3,1.27,[953,816,920,809]],[3,1.27,[979,827,952,820]],[3,1.03,[1040,769,1018,831]],[3,1.27,[1024,815,985,798]],[3,1.03,[1034,788,989,780]],[3,1.03,[1013,765,1015,784]],[3,1.03,[999,782,1001,763]],[3,1.03,[1027,767,1025,786]],[3,1.03,[1008,783,1006,808]],[3,1.03,[1029,799,1007,797]],[3,1.03,[1019,785,1015,798]],[3,1.27,[980,825,1018,831]],[3,1.27,[1007,808,996,828]],[3,1.03,[1027,806,1082,830]],[3,1.03,[1045,814,1041,834]],[3,1.03,[1021,824,1042,832]],[3,1.03,[1033,828,1038,811]],[3,1.03,[1067,823,1057,838]],[3,1.03,[1041,834,1058,835]],[3,1.03,[1057,819,1049,834]],[3,1.03,[1057,838,1067,844]],[3,1.03,[1067,844,1080,829]],[3,1.03,[1054,817,1083,776]],[3,1.03,[1085,807,1063,805]],[3,1.03,[1073,791,1085,803]],[3,1.03,[1087,788,1075,788]],[3,1.03,[1069,824,1079,807]],[3,1.03,[1067,800,1034,786]],[3,1.03,[1054,771,1055,795]],[3,1.03,[1054,781,1036,781]],[3,1.03,[1071,774,1070,794]],[3,1.03,[1054,786,1070,784]],[3,1.03,[1052,794,1045,814]],[3,1.03,[1048,806,1030,796]],[2,2.2,[670,730,684,698]],[3,1.27,[790,659,771,651]],[1,4.6,[680,707,706,691]],[3,1.27,[773,706,714,684]],[3,1.27,[744,667,769,705]],[3,1.27,[740,694,749,675]],[3,1.27,[783,680,744,668]],[3,1.27,[757,687,772,677]],[3,1.27,[719,723,730,689]],[3,1.27,[721,715,764,729]],[3,1.27,[751,698,743,723]],[3,1.27,[719,723,681,707]],[3,1.27,[706,692,721,715]],[3,1.27,[659,709,670,730]],[1,4.33,[882,518,945,238]],[2,2.27,[918,358,1046,384]],[2,2.27,[1075,386,1076,391,1087,393,1113,398,1157,407,1174,411,1192,415,1201,416,1200,420]],[3,1.3,[894,463,972,481]],[3,1.3,[923,500,905,465]],[3,1.3,[930,471,922,499]],[3,1.3,[940,493,930,472]],[3,1.3,[888,493,922,498]],[3,1.3,[910,475,889,486]],[3,1.3,[989,373,967,480]],[3,1.3,[978,427,907,408]],[3,1.3,[948,419,956,387]],[3,1.3,[961,423,969,389]],[3,1.3,[929,414,935,384]],[3,1.3,[943,385,945,363]],[3,1.3,[970,369,965,389]],[3,1.3,[934,472,949,420]],[3,1.3,[940,451,971,459]],[3,1.3,[945,435,974,444]],[3,1.3,[901,433,943,441]],[3,1.3,[920,437,916,468]],[3,1.3,[932,415,925,438]],[3,1.3,[977,433,1015,441]],[3,1.3,[1001,472,986,435]],[3,1.3,[972,457,996,461]],[3,1.3,[1005,440,1015,399]],[3,1.3,[1025,426,1011,415]],[3,1.3,[1021,423,1033,404]],[3,1.3,[1025,426,1014,442]],[3,1.3,[1008,425,980,417]],[3,1.3,[1016,400,1022,379]],[3,1.3,[1042,406,1046,384]],[3,1.27,[1140,404,1127,455]],[3,1.27,[1107,397,1100,421]],[3,1.27,[1173,411,1166,447]],[3,1.27,[1159,408,1151,441]],[3,1.3,[1035,382,1042,333]],[3,1.3,[1053,269,1064,201]],[3,1.27,[1138,317,1135,317,1134,325,1131,344,1122,400]],[3,1.3,[1081,364,1130,351]],[3,1.3,[1092,361,1104,396]],[3,1.3,[1099,380,1075,387]],[3,1.27,[1126,377,1096,371]],[3,1.27,[1112,355,1117,375]],[3,1.3,[1087,322,1081,364]],[3,1.3,[1066,326,1087,322]],[3,1.3,[1072,307,1069,307,1068,313,1066,326]],[3,1.3,[1084,342,1130,350]],[3,1.3,[1099,359,1095,344]],[3,1.3,[1105,327,1102,345]],[3,1.27,[1133,332,1105,327]],[3,1.27,[1189,368,1129,357]],[3,1.27,[1176,324,1179,324,1178,330,1176,344,1174,366]],[3,1.27,[1152,362,1158,337,1161,326,1162,321,1160,321]],[3,1.27,[1176,348,1156,344]],[3,1.27,[1158,338,1133,333]],[3,1.27,[1194,343,1177,339]],[3,1.27,[1194,343,1189,368]],[3,1.27,[1176,366,1166,409]],[3,1.27,[1149,361,1139,404]],[3,1.27,[1144,382,1126,376]],[3,1.27,[1171,388,1144,383]],[3,1.27,[1138,318,1146,229]],[3,1.27,[1176,303,1176,324]],[3,1.27,[1176,303,1140,304]],[3,1.27,[1160,321,1164,303]],[3,1.27,[1181,256,1183,229]],[3,1.27,[1144,250,1181,255]],[3,1.27,[1146,229,1183,229]],[3,1.27,[1158,252,1163,229]],[3,1.13,[1059,231,1146,237]],[3,1.3,[1103,293,1110,234]],[3,1.27,[1141,284,1105,279]],[3,1.27,[1143,262,1107,259]],[3,1.27,[1125,260,1128,236]],[3,1.3,[1105,277,1053,269]],[3,1.3,[1082,274,1087,233]],[3,1.3,[1107,255,1085,251]],[3,1.3,[1085,252,1056,248]],[3,1.3,[1072,307,1078,273]],[3,1.3,[1075,289,1103,293]],[3,1.13,[1100,234,1102,211]],[3,1.13,[1123,235,1125,213]],[3,1.13,[1102,211,1125,213]],[3,1.13,[1062,210,1101,218]],[3,1.3,[1081,233,1082,214]],[3,1.3,[1016,224,1033,187]],[3,1.3,[1061,217,1021,213]],[3,1.3,[1033,187,1064,201]],[3,1.3,[1043,215,1046,192]],[3,1.3,[1038,240,1048,216]],[3,1.3,[1057,242,1038,240]],[3,1.3,[1040,235,1016,224]],[3,1.3,[993,204,1000,187]],[3,1.3,[1027,200,1000,187]],[3,1.3,[993,204,1020,216]],[3,1.3,[931,300,1042,333]],[3,1.3,[988,372,997,320]],[3,1.3,[991,350,1038,359]],[3,1.3,[1006,376,1012,354]],[3,1.3,[1015,355,1022,327]],[3,1.3,[995,332,1020,336]],[3,1.3,[956,366,969,311]],[3,1.3,[962,340,992,348]],[3,1.3,[978,345,987,317]],[3,1.3,[924,332,962,339]],[3,1.3,[945,336,940,362]],[3,1.3,[955,307,945,336]],[3,1.3,[978,314,993,252]],[3,1.3,[987,278,1016,285]],[3,1.3,[1005,322,1016,285]],[3,1.3,[1010,304,1028,308]],[3,1.3,[1023,328,1028,308]],[3,1.3,[1009,306,982,296]],[3,1.3,[938,269,986,280]],[3,1.3,[964,275,956,308]],[3,1.3,[945,238,993,252]],[3,1.3,[973,246,962,275]],[3,1.3,[940,257,966,264]],[2,2,[1391,368,1352,517]],[3,1.13,[1233,365,1380,409]],[3,1.13,[1282,380,1259,482]],[3,1.13,[1200,420,1269,438]],[1,4.6,[1191,458,1199,461]],[3,1.13,[1240,431,1231,462]],[3,1.27,[1218,425,1210,456]],[3,1.13,[1248,467,1255,434]],[3,1.13,[1261,374,1240,430]],[3,1.27,[1222,400,1249,405]],[3,1.27,[1222,400,1220,425]],[3,1.27,[1238,403,1233,429]],[3,1.27,[1242,368,1232,402]],[3,1.13,[1249,406,1274,416]],[3,1.13,[1255,434,1261,411]],[3,1.13,[1279,395,1256,388]],[3,1.13,[1366,462,1267,446]],[3,1.13,[1320,391,1304,452]],[3,1.13,[1275,410,1312,422]],[3,1.13,[1296,416,1288,450]],[3,1.13,[1271,430,1292,434]],[3,1.13,[1303,386,1293,415]],[3,1.13,[1310,428,1372,438]],[3,1.13,[1330,456,1336,432]],[3,1.13,[1349,434,1348,459]],[3,1.13,[1314,454,1320,430]],[3,1.13,[1337,432,1339,397]],[3,1.13,[1361,403,1353,435]],[3,1.13,[1338,416,1358,416]],[3,1.13,[1316,407,1338,414]],[3,1.13,[1309,453,1305,499]],[1,4.6,[1275,468,1263,464]],[3,1.13,[1280,473,1286,449]],[1,4.6,[1358,492,1352,490]],[3,1.13,[1335,484,1331,509]],[3,1.13,[1341,458,1340,484]],[3,1.13,[1302,386,1327,317]],[3,1.13,[1317,345,1391,368]],[3,1.13,[1332,395,1342,352]],[3,1.13,[1364,359,1346,399]],[3,1.13,[1336,378,1354,381]],[3,1.13,[1354,382,1383,395]],[3,1.13,[1366,387,1376,363]],[3,1.13,[1309,367,1336,380]],[3,1.13,[1320,373,1332,349]],[3,1.13,[1341,352,1348,332]],[3,1.13,[1324,325,1348,332]],[3,1.13,[1247,329,1319,339]],[3,1.13,[1271,333,1266,375]],[3,1.27,[1233,365,1247,329]],[3,1.27,[1268,356,1239,350]],[3,1.13,[1309,366,1268,355]],[3,1.13,[1292,335,1290,361]],[3,1.13,[1314,352,1291,345]],[3,1.13,[1289,360,1285,381]],[3,1.13,[1309,314,1327,317]],[3,1.13,[1309,314,1307,337]],[3,1.13,[1368,453,1450,485]],[3,1.13,[1433,479,1403,541]],[1,4.6,[1369,493,1358,491]],[3,1.13,[1388,494,1386,533]],[3,1.13,[1365,524,1382,492]],[3,1.13,[1414,519,1387,508]],[3,1.13,[1397,465,1388,494]],[3,1.13,[1383,459,1371,489]],[3,1.13,[1414,471,1403,498]],[3,1.13,[1434,554,1456,507]],[3,1.13,[1447,526,1457,531]],[3,1.13,[1448,559,1457,531]],[3,1.13,[1445,530,1416,515]],[3,1.13,[1417,546,1426,520]],[3,1.13,[1450,485,1442,504]],[3,1.13,[1413,471,1434,429]],[3,1.13,[1438,481,1448,451]],[3,1.13,[1445,457,1459,462]],[3,1.13,[1449,485,1460,462]],[3,1.13,[1428,441,1448,451]],[3,1.13,[1421,455,1443,463]],[3,1.13,[1382,400,1415,408]],[3,1.13,[1425,447,1375,427]],[3,1.13,[1414,407,1405,439]],[3,1.13,[1410,424,1378,417]],[3,1.13,[1434,429,1412,418]],[3,1.13,[1401,437,1390,462]],[3,1.13,[1372,441,1396,448]],[3,1.13,[1396,447,1419,459]],[1,4.33,[895,462,597,379]],[1,4.33,[526,359,431,333]],[2,2.27,[630,388,668,235]],[3,1.3,[929,306,668,235]],[3,1.3,[885,181,884,161]],[3,1.3,[819,221,823,277]],[3,1.3,[735,253,747,215]],[3,1.3,[788,268,804,215]],[3,1.3,[820,240,796,242]],[3,1.3,[804,215,819,221]],[3,1.3,[821,257,791,260]],[3,1.3,[799,230,746,217]],[3,1.3,[767,262,777,225]],[3,1.3,[794,247,773,239]],[3,1.3,[772,245,741,235]],[3,1.3,[708,246,720,205]],[3,1.3,[742,231,715,220]],[3,1.3,[747,215,720,205]],[3,1.3,[715,222,699,217]],[3,1.3,[692,241,699,217]],[3,1.3,[875,291,897,223]],[3,1.3,[887,255,937,273]],[3,1.3,[896,297,905,262]],[3,1.3,[901,280,933,290]],[3,1.3,[897,225,944,242]],[3,1.3,[915,265,926,236]],[3,1.3,[914,231,905,261]],[1,4.6,[853,218,857,265]],[3,1.3,[892,240,866,232]],[3,1.3,[897,223,871,215]],[3,1.3,[882,269,859,263]],[3,1.3,[853,218,871,216]],[3,1.3,[854,237,821,241]],[3,1.3,[819,221,853,221]],[3,1.3,[859,265,822,268]],[3,1.3,[836,267,833,239]],[3,1.3,[780,430,789,395]],[3,1.3,[813,310,822,277]],[3,1.3,[910,394,888,389,872,385]],[3,1.3,[857,326,863,288]],[3,1.3,[857,326,922,338]],[3,1.3,[885,331,874,385]],[3,1.3,[881,351,918,359]],[3,1.3,[896,297,886,331]],[3,1.3,[859,312,893,309]],[3,1.3,[891,315,925,325]],[3,1.3,[813,310,858,320]],[3,1.3,[836,315,843,282]],[3,1.3,[826,443,837,394]],[3,1.3,[872,385,860,452]],[3,1.3,[865,423,832,418]],[3,1.3,[837,394,869,400]],[3,1.3,[840,447,847,420]],[3,1.3,[903,425,866,418]],[3,1.3,[888,388,879,421]],[3,1.3,[886,422,880,457]],[3,1.3,[835,403,789,396]],[3,1.3,[805,437,818,400]],[3,1.3,[831,420,812,415]],[3,1.3,[811,418,785,410]],[3,1.3,[736,253,690,405]],[3,1.3,[711,333,648,318]],[3,1.3,[660,270,727,283]],[3,1.3,[696,277,686,327]],[3,1.3,[691,301,654,295]],[3,1.3,[669,323,674,298]],[3,1.3,[692,297,720,304]],[3,1.3,[689,314,715,321]],[3,1.3,[708,246,698,278]],[3,1.3,[686,240,678,274]],[3,1.3,[704,258,732,265]],[3,1.3,[672,347,670,348,667,343,662,331,656,320]],[3,1.3,[678,325,672,347]],[3,1.3,[643,336,668,344]],[3,1.3,[702,364,666,356]],[3,1.3,[686,361,695,329]],[3,1.3,[658,396,666,356]],[3,1.3,[697,381,663,369]],[3,1.3,[661,379,635,372]],[3,1.3,[786,328,718,313]],[3,1.3,[770,324,779,265]],[3,1.3,[815,303,775,291]],[3,1.3,[802,271,794,297]],[3,1.3,[793,296,786,328]],[3,1.3,[728,280,775,293]],[3,1.3,[747,285,738,317]],[3,1.3,[752,286,758,259]],[3,1.3,[770,364,769,362,764,361,752,357,730,351,708,345]],[3,1.3,[760,359,767,324]],[3,1.3,[730,351,737,317]],[3,1.3,[763,343,734,335]],[3,1.3,[737,418,751,357]],[3,1.3,[789,395,746,380]],[3,1.3,[770,364,763,386]],[3,1.3,[767,387,753,422]],[3,1.3,[760,405,784,415]],[3,1.3,[744,389,698,379]],[3,1.3,[716,383,725,350]],[3,1.3,[720,367,747,373]],[3,1.3,[714,412,720,384]],[3,1.3,[507,354,520,308]],[3,1.3,[649,312,566,291]],[3,1.3,[595,298,610,247]],[3,1.3,[663,255,611,246]],[3,1.3,[642,252,645,235]],[3,1.3,[667,241,645,235]],[3,1.3,[656,284,603,269]],[3,1.3,[631,277,640,251]],[3,1.3,[623,248,619,274]],[3,1.3,[624,306,630,277]],[3,1.3,[600,283,627,290]],[3,1.3,[582,265,597,291]],[3,1.3,[574,293,582,265]],[3,1.3,[603,270,590,265,583,262,582,265]],[3,1.3,[585,296,572,350]],[3,1.3,[576,331,556,327]],[3,1.3,[566,291,556,327]],[3,1.3,[575,334,640,350]],[3,1.3,[607,342,600,378]],[3,1.3,[572,350,603,360]],[3,1.3,[624,346,618,370]],[3,1.3,[621,305,614,344]],[3,1.3,[579,319,617,327]],[3,1.3,[597,340,600,324]],[3,1.3,[618,322,646,327]],[1,4.33,[520,308,470,294]],[1,4.33,[455,340,470,294]],[2,2.27,[479,346,492,300]],[1,4.33,[647,393,640,417]],[1,4.33,[627,455,565,645]],[1,4.33,[586,580,304,498]],[1,4.33,[399,526,449,338]],[1,4.33,[526,359,468,546]],[1,4.33,[490,473,419,452]],[1,4.33,[509,414,435,390]],[1,4.33,[490,350,475,403]],[2,2.27,[482,380,442,365]],[2,2.27,[484,372,519,381]],[1,4.33,[458,423,448,394]],[1,4.33,[459,464,475,416]],[1,4.33,[498,449,468,439]],[2,2.27,[464,449,429,435]],[1,4.33,[407,495,478,513]],[1,4.33,[442,504,434,536]],[1,4.33,[450,461,437,502]],[2,2.27,[442,486,483,497]],[1,4.33,[498,451,616,489]],[1,4.33,[545,466,513,559]],[1,4.33,[486,488,532,502]],[1,4.33,[477,516,523,530]],[2,2.27,[505,494,497,522]],[2,2.27,[524,459,515,497]],[1,4.33,[532,503,602,532]],[1,4.33,[547,569,562,515]],[2,2.27,[553,549,593,559]],[1,4.33,[522,533,554,542]],[1,4.33,[561,515,579,477]],[2,2.27,[609,511,569,500]],[1,4.33,[560,471,576,428]],[1,4.33,[572,438,627,455]],[1,4.33,[590,481,603,447]],[1,4.33,[576,428,512,406]],[1,4.33,[547,397,553,420]],[1,4.33,[528,461,545,417]],[3,1.3,[613,408,628,388]],[3,1.3,[640,415,613,407]],[1,4.33,[430,411,374,395]],[1,4.33,[383,398,393,363]],[1,4.33,[439,377,393,363]],[2,2.27,[418,371,431,333]],[1,4.33,[345,510,374,395]],[1,4.33,[418,456,363,440]],[1,4.33,[407,404,394,449]],[1,4.33,[410,486,365,475]],[1,4.33,[374,518,382,479]],[1,4.33,[360,450,319,440]],[1,4.33,[328,442,337,409]],[1,4.33,[337,409,369,417]],[1,4.33,[319,440,304,498]],[1,4.33,[313,462,354,476]],[1,4.33,[436,537,410,643]],[1,4.33,[358,514,327,603]],[1,4.33,[339,569,304,555]],[1,4.33,[304,555,324,504]],[1,4.33,[350,536,316,525]],[2,2.27,[296,505,310,534]],[1,4.33,[420,602,334,584]],[1,4.33,[385,595,396,525]],[1,4.33,[390,563,428,570]],[2,2.27,[416,531,405,566]],[1,4.33,[349,540,391,555]],[2,2.27,[357,589,364,545]],[1,4.33,[377,593,365,638]],[2,2.27,[371,613,327,603]],[2,2.27,[372,613,414,624]],[1,4.33,[498,555,472,649]],[1,4.33,[481,616,422,596]],[1,4.33,[472,547,456,607]],[1,4.33,[466,569,430,562]],[1,4.33,[490,584,464,579]],[1,4.33,[454,607,442,648]],[2,2.27,[416,617,449,624]],[1,4.33,[477,629,547,648]],[2,2.27,[498,635,493,651]],[1,4.33,[538,566,513,639]],[1,4.33,[485,599,522,611]],[2,2.27,[531,585,493,573]],[1,4.33,[523,608,572,624]],[2,2.27,[549,617,539,646]],[2,2.27,[545,615,557,572]],[3,1.13,[606,521,788,567]],[3,1.27,[701,545,683,615]],[3,1.27,[577,607,636,631]],[1,4.33,[606,619,596,641]],[1,4.33,[655,533,634,630]],[1,4.33,[645,579,590,569]],[1,4.33,[619,574,629,527]],[2,2.27,[623,553,649,559]],[2,2.27,[599,539,625,548]],[1,4.33,[605,618,624,575]],[3,1.27,[640,604,614,597]],[2,2.27,[612,601,584,587]],[1,4.33,[646,573,692,581]],[3,1.27,[640,604,684,611]],[3,1.27,[662,622,657,607]],[3,1.27,[674,578,666,608]],[2,2.27,[681,540,671,577]],[3,1.13,[676,556,697,561]],[3,1.27,[768,562,764,579]],[3,1.13,[737,554,725,597]],[3,1.13,[694,574,728,586]],[3,1.27,[712,603,704,578]],[3,1.13,[719,550,714,581]],[3,1.13,[733,567,764,579]],[3,1.3,[761,424,748,473]],[3,1.3,[734,527,728,552]],[3,1.13,[703,490,672,538]],[1,4.33,[622,471,702,493]],[1,4.33,[670,484,655,533]],[2,2.27,[615,490,662,508]],[2,2.27,[628,526,637,498]],[2,2.27,[640,500,648,478]],[3,1.13,[682,522,661,511]],[3,1.13,[691,510,668,490]],[3,1.13,[694,543,702,522]],[3,1.13,[702,522,733,534]],[3,1.13,[685,518,700,528]],[3,1.3,[694,406,683,449]],[3,1.3,[688,431,640,417]],[3,1.3,[665,424,672,400]],[3,1.3,[720,413,709,457]],[3,1.3,[713,440,687,432]],[3,1.3,[709,457,683,449]],[3,1.3,[751,461,711,448]],[3,1.3,[735,455,747,421]],[3,1.3,[740,440,715,433]],[3,1.13,[787,538,780,565]],[3,1.13,[760,529,748,557]],[3,1.13,[734,527,758,533]],[3,1.13,[732,537,754,542]],[3,1.13,[760,529,787,538]],[3,1.13,[766,562,772,533]],[3,1.13,[815,553,803,532]],[3,1.13,[785,546,812,555]],[3,1.13,[803,532,787,539]],[3,1.3,[825,442,807,495]],[3,1.3,[814,475,752,458]],[3,1.3,[794,434,786,467]],[3,1.3,[769,462,776,429]],[3,1.3,[819,461,790,451]],[3,1.3,[781,466,775,485]],[3,1.3,[776,483,748,473]],[3,1.3,[807,495,775,485]],[3,1.3,[842,506,840,446]],[3,1.3,[841,483,890,482]],[3,1.3,[874,456,866,482]],[3,1.3,[841,464,871,464]],[3,1.3,[814,475,841,483]],[3,1.3,[807,495,842,506]],[3,1.3,[841,460,819,460]],[2,1.73,[1239,745,1243,728]],[2,1.73,[1227,707,1226,726]],[2,1.73,[1202,696,1221,696]],[2,1.73,[1238,701,1262,703]],[2,1.73,[1255,759,1248,781]],[2,1.73,[1256,758,1264,734]],[2,1.73,[1326,709,1292,705]],[2,1.73,[1271,710,1263,732]],[2,1.73,[1370,688,1343,685]],[2,1.73,[1353,677,1352,651]],[2,1.73,[1332,670,1336,647]],[2,1.73,[1378,629,1357,625]],[2,1.73,[1351,638,1328,632]],[2,1.73,[1305,692,1312,660]],[2,1.73,[1302,608,1298,630]],[2,1.73,[1322,611,1317,634]],[2,1.73,[1299,632,1294,654]],[2,1.73,[1312,658,1317,636]],[2,1.73,[1347,613,1352,578]],[2,1.73,[1307,578,1299,605]],[2,1.73,[1380,699,1382,679]],[2,1.73,[1387,649,1381,678]],[2,1.73,[1116,636,1114,657]],[2,1.73,[1108,623,1141,630]],[2,1.73,[1122,586,1116,612]],[2,1.73,[1136,616,1142,590]],[2,1.73,[1153,633,1148,653]],[2,1.73,[1163,644,1191,650]],[2,1.73,[1174,608,1151,603]],[2,1.73,[1176,609,1201,613]],[2,1.73,[1270,657,1272,688]],[2,1.73,[1256,656,1256,635]],[2,1.73,[1275,655,1275,636]],[2,1.73,[1267,624,1247,623]],[2,1.73,[1236,685,1238,667]],[2,1.73,[1245,655,1223,647]],[2,1.73,[1228,609,1222,636]],[2,1.73,[1196,638,1221,648]],[2,1.73,[1225,577,1255,579]],[2,1.73,[1234,589,1231,608]],[2,1.73,[1282,571,1280,593]],[2,1.73,[1280,595,1277,619]],[2,1.73,[1237,566,1239,545]],[2,1.73,[1223,580,1206,577]],[2,1.73,[1197,568,1192,600]],[2,1.73,[1225,560,1194,555]],[2,1.73,[1218,548,1223,520]],[2,1.73,[1168,522,1197,525]],[2,1.73,[1157,506,1152,532]],[2,1.73,[1141,519,1120,515]],[2,1.73,[1130,528,1126,551]],[2,1.73,[1153,534,1148,556]],[2,1.73,[1127,553,1120,583]],[2,1.73,[1140,588,1147,558]],[2,1.73,[1115,518,1087,514]],[2,1.73,[1071,538,1076,507]],[2,1.73,[1072,540,1069,562]],[2,1.73,[981,555,983,533]],[2,1.73,[1055,644,1076,645]],[2,1.73,[1078,645,1100,646]],[2,1.73,[1092,633,1094,610]],[2,1.73,[1043,624,1044,602]],[2,1.73,[1083,574,1108,576]],[2,1.73,[1073,564,1070,585]],[2,1.73,[1078,596,1058,593]],[2,1.73,[1031,561,1029,583]],[2,1.73,[1052,562,1050,585]],[2,1.73,[990,624,1013,626]],[2,1.73,[976,651,977,629]],[2,1.73,[1011,559,1008,592]],[2,1.73,[1004,616,1009,594]],[2,1.73,[978,599,956,594]],[2,1.73,[932,593,954,594]],[2,1.73,[913,647,915,627]],[2,1.73,[916,625,915,603]],[2,1.73,[948,638,926,637]],[2,1.73,[928,614,951,616]],[2,1.73,[890,620,891,646]],[0,8.67,[786,658,775,637,764,617,753,596,742,575],"跨河石拱桥","monumental_bridge",1,1]],"j":[[1082,834,3,1,2.4,1.67,[-2.74,-1.46,-0.05]],[1131,828,3,1,2.2,0.52,[-2.98,-1.65,-0.11]],[1109,821,3,1,2.2,0.52,[-1.31,1.32,1.72]],[1108,833,3,1,2.2,0.52,[-1.42,0.32,3.09]],[1148,827,3,1,2.2,0.52,[-1.46,-0.06,3.03]],[1216,772,3,1,2.2,0.52,[0.37,1.94,2.81]],[1353,635,3,1,2.2,0.87,[-2.9,-2.74,0.19]],[1223,644,3,1,2.2,0.87,[-2.78,-0.07,0.37]],[1014,623,3,1,2.2,0.87,[-3.05,-2.94,0.08]],[887,688,3,1,2.2,0.64,[-2.8,-1.58,0.42]],[807,765,3,1,2.2,0.64,[-2.74,-1.16,0.29]],[778,756,3,1,2.2,0.64,[-2.84,-1.22,0.4]],[773,705,3,1,2.2,0.64,[-2.77,-2.16,0.43]],[979,827,3,1,2.2,0.64,[-2.88,-1.37,0.15]],[1041,834,3,1,2.2,0.52,[-2.76,-1.38,0.06]],[1057,838,3,1,2.2,0.52,[-3.08,-0.97,0.51]],[1073,791,3,1,2.2,0.52,[-1.57,0.06,0.77]],[945,238,3,1,3.12,2.17,[-2.79,0.29,1.79]],[923,500,3,1,2.2,0.65,[-2.99,-2.03,-1.29]],[930,471,3,1,2.2,0.65,[-1.28,1.11,1.85]],[1450,485,3,1,2.2,0.56,[-2.77,-1.12,1.97]],[819,221,3,1,2.2,0.65,[-2.83,-0.02,1.51]],[747,215,3,1,2.2,0.65,[-2.79,0.24,1.87]],[897,223,3,1,2.2,0.65,[-2.83,0.35,1.88]],[853,218,3,1,3.31,2.3,[-0.15,1.48,3.12]],[857,265,3,1,3.31,2.3,[-1.66,0.28,3.05]],[789,395,3,1,2.2,0.65,[-2.82,0.17,1.84]],[872,385,3,1,2.2,0.65,[-1.37,0.24,1.75]],[582,265,3,1,2.2,0.65,[-1.1,1.02,1.83]],[640,417,3,1,3.12,2.17,[-2.87,-1.25,0.3]],[787,538,3,1,2.2,0.56,[-2.83,-0.38,1.83]],[760,529,3,1,2.2,0.56,[-2.87,0.31,1.98]],[807,495,3,1,2.2,0.65,[-2.83,-1.24,0.32]],[775,485,3,1,2.2,0.65,[-2.81,-1.29,0.31]]],"c":[[365,475,4.98,0.22]],"t":[[385,724,1.79,1],[449,741,1.86,1],[520,744,1.94,1],[846,528,1.86,1],[1029,456,2.12,1],[1097,449,2.19,1],[864,638,2.1,0],[865,643,1.85,0],[864,641,1.3,0],[1306,302,3.18,0],[1306,307,2.76,0],[1312,305,3.01,0],[1392,411,2.15,0],[1393,415,1.93,0],[1388,406,3.07,0],[1397,414,3.17,0],[1402,415,1.86,0],[1390,408,1.94,0],[1388,410,2.13,0],[1388,415,2.57,0],[1384,413,2.76,0],[723,318,2.59,0],[719,319,2.19,0],[531,350,2.01,0],[530,353,2.11,0],[534,357,3.57,0],[525,311,2.29,0],[527,296,3.14,0],[526,301,2.65,0],[524,306,2.26,0],[528,258,2.07,0],[528,262,2.29,0],[531,255,2.92,0],[462,435,2.59,0],[465,430,3.33,0],[461,440,2.66,0],[458,439,2.83,0],[459,442,2.58,0],[449,435,2.91,0],[443,436,2.69,0],[454,437,2.74,0],[453,433,2.15,0],[554,386,1.91,0],[559,385,3.01,0],[555,382,3.55,0],[551,389,3.18,0],[544,408,2.57,0],[544,412,3.01,0],[540,408,2.75,0],[385,358,2.31,0],[388,357,2.42,0],[383,363,3.52,0],[379,362,1.99,0],[366,450,3.4,0],[372,450,3.21,0],[377,451,3.48,0],[375,455,3.32,0],[372,457,2.18,0],[363,460,3.41,0],[367,459,2.84,0],[287,498,2.94,0],[285,502,2.44,0],[289,500,1.85,0],[504,643,2.33,0],[501,641,2.98,0],[509,643,2.91,0],[772,566,2.39,0],[770,569,2.17,0],[584,239,2.83,0],[545,252,2.63,0],[522,333,2.44,0],[514,348,1.58,0],[517,346,1.7,0],[513,345,2.64,0],[511,350,2.42,0],[517,330,2.27,0],[521,330,2.17,0],[518,327,2.61,0],[506,299,1.76,0],[509,299,1.89,0],[504,281,2.73,0],[505,277,1.82,0],[510,278,2.68,0],[493,326,2.67,0],[489,340,1.89,0],[489,343,1.58,0],[486,338,2.51,0],[484,341,2.44,0],[498,319,2.44,0],[494,317,2.63,0],[460,301,1.67,0],[461,298,2.55,0],[453,325,2.52,0],[432,320,2.62,0],[436,318,1.71,0],[480,366,2.75,0],[449,363,2.27,0],[453,365,2.62,0],[452,361,2.01,0],[455,360,2.5,0],[457,366,1.96,0],[477,374,1.66,0],[479,371,2.63,0],[461,376,2.92,0],[456,375,2.86,0],[475,382,2.56,0],[474,386,1.56,0],[513,383,2.37,0],[497,402,2.85,0],[498,379,2.18,0],[500,381,1.52,0],[514,371,2.1,0],[516,369,2.98,0],[515,375,2.96,0],[517,364,2.44,0],[514,364,1.56,0],[510,362,2.62,0],[509,370,2.28,0],[511,367,1.99,0],[515,366,1.67,0],[460,413,2.21,0],[449,413,2.14,0],[450,415,1.68,0],[448,418,1.52,0],[439,400,1.8,0],[442,402,2.49,0],[484,431,1.9,0],[475,453,2.71,0],[471,450,2.32,0],[473,456,1.63,0],[473,461,2.16,0],[469,461,2.53,0],[470,454,1.78,0],[471,457,1.89,0],[468,455,2,0],[457,454,2.89,0],[455,457,1.96,0],[468,525,2.52,0],[462,525,2.68,0],[469,522,2.58,0],[447,490,1.89,0],[460,476,1.62,0],[481,475,2.18,0],[484,476,2.18,0],[480,524,2.26,0],[475,540,1.65,0],[476,543,1.62,0],[478,540,2.59,0],[474,542,1.51,0],[510,519,2.49,0],[506,517,1.87,0],[522,503,1.56,0],[519,503,1.81,0],[518,505,1.56,0],[515,506,2.85,0],[523,507,1.5,0],[524,504,1.66,0],[526,507,1.88,0],[506,489,1.67,0],[510,486,2.42,0],[511,489,1.76,0],[507,485,2.17,0],[503,458,1.72,0],[506,459,1.82,0],[561,565,2.01,0],[562,567,1.63,0],[573,549,1.95,0],[574,547,1.67,0],[529,553,1.51,0],[527,556,2.89,0],[522,553,2.07,0],[531,558,2.8,0],[526,545,1.52,0],[522,548,2.69,0],[528,545,1.51,0],[527,543,1.59,0],[538,524,2.1,0],[535,526,2.21,0],[540,527,1.71,0],[535,520,3,0],[539,519,2.24,0],[591,503,2.2,0],[596,503,2.4,0],[600,500,1.71,0],[578,491,1.5,0],[577,494,2.82,0],[575,498,2.85,0],[579,498,1.72,0],[585,518,2.26,0],[570,479,1.5,0],[607,477,2.6,0],[610,478,1.66,0],[610,472,2.14,0],[605,473,2.92,0],[609,480,1.59,0],[613,474,2.73,0],[616,472,2.43,0],[613,477,1.74,0],[570,455,1.54,0],[585,422,2.37,0],[583,422,1.7,0],[585,419,2.17,0],[585,414,2.62,0],[597,423,2.22,0],[597,420,2.19,0],[594,421,2.38,0],[595,417,1.87,0],[593,417,1.54,0],[612,437,2.09,0],[610,432,2.85,0],[613,433,1.96,0],[610,439,1.54,0],[607,435,2.17,0],[625,444,2.32,0],[622,444,2.4,0],[625,447,1.8,0],[621,449,1.84,0],[618,447,2.2,0],[604,440,2.72,0],[605,443,1.57,0],[542,388,2.54,0],[540,391,2.14,0],[537,389,1.88,0],[535,387,2.79,0],[537,393,2.29,0],[546,376,2.34,0],[545,372,2.94,0],[563,405,1.79,0],[561,406,2.18,0],[563,402,2.49,0],[557,407,2.99,0],[528,445,2.08,0],[526,445,1.87,0],[399,358,1.95,0],[401,353,2.5,0],[401,360,2.25,0],[402,344,1.6,0],[406,344,1.89,0],[401,349,2.99,0],[422,340,2.66,0],[423,346,2.62,0],[424,343,2.54,0],[427,404,2.17,0],[428,401,2,0],[396,397,2.21,0],[365,379,2.17,0],[361,381,2.44,0],[421,422,2.31,0],[411,436,2.39,0],[409,433,2.24,0],[409,460,2.9,0],[406,458,1.66,0],[394,461,1.82,0],[384,503,1.86,0],[382,505,2.18,0],[371,503,2.75,0],[371,499,1.92,0],[374,488,2.13,0],[374,492,1.7,0],[376,491,1.61,0],[370,507,2.53,0],[371,510,1.54,0],[359,424,2,0],[362,425,2.28,0],[336,429,1.68,0],[360,410,2.62,0],[365,411,2.21,0],[352,401,2.52,0],[352,397,1.53,0],[355,395,1.9,0],[350,402,1.73,0],[346,404,2.78,0],[327,423,2.65,0],[326,418,2.97,0],[326,427,1.99,0],[305,475,2.24,0],[289,487,1.66,0],[290,482,2.83,0],[291,485,1.67,0],[290,489,2.11,0],[293,487,2.07,0],[297,482,2.1,0],[294,483,1.73,0],[301,484,2.74,0],[299,486,1.61,0],[335,478,2.2,0],[316,473,1.55,0],[315,475,1.54,0],[314,477,2.12,0],[317,470,2.17,0],[331,475,2.46,0],[330,479,2.54,0],[333,480,1.92,0],[353,453,1.96,0],[349,452,2.49,0],[329,497,2.99,0],[326,499,1.5,0],[323,521,2.62,0],[318,508,2.12,0],[317,506,2.11,0],[313,505,2.13,0],[286,532,2.95,0],[288,534,1.86,0],[284,535,2.76,0],[320,595,1.86,0],[323,596,2.05,0],[321,592,1.92,0],[310,581,1.83,0],[310,584,2.85,0],[401,556,2.63,0],[397,555,2.35,0],[404,551,2.47,0],[399,552,1.64,0],[398,550,2.33,0],[430,544,2.71,0],[429,541,1.79,0],[385,562,1.91,0],[384,560,2.83,0],[344,570,1.72,0],[346,562,2,0]]}};
function unpackBakedDemoCity() {
  const BK = ["core","commercial","residential","workshop","farm","dock","plaza","park"];
  const ZA = ["royal_civic","noble_wealthy","commercial_bustling","residential_middle","workshop_harbor","slum_tenement"];
  const SK = ["arterial","street","alley","passage","rail","dirt_path"];
  const TK = ["park","avenue","grove"];
  const JK = ["turn","tee","cross","multi","cul_de_sac"];
  const VS = ["kitchen_garden","binnentuinen","lightwell","bosquets","pine_forest_core","gravel_forecourt","mikrorayon_park","central_park","cellular_square","athletic_field"];
  const unflat = (a) => { const o = []; for (let i = 0; i < a.length; i += 2) o.push([a[i], a[i + 1]]); return o; };
  const d = WMS_BAKED_CITY_PACK.data;
  const blocks = d.b.map((t, i) => {
    const blk = { id: "b" + i, kind: BK[t[0]] || "residential", polygon: unflat(t[2]), buildings: [] };
    if (t[1] >= 0 && ZA[t[1]]) blk.zoneArchetype = ZA[t[1]];
    if (t[3]) blk.name = t[3];
    if (t[4]) blk.hasCourtyardGarden = true;
    if (t[5]) blk.courtyard = unflat(t[5]);
    if (t[6] >= 0 && VS[t[6]]) blk.voidSemantic = VS[t[6]];
    if (t[7]) blk.intentionalMacroVoid = true;
    return blk;
  });
  const suburbZones = d.f.map((t, i) => {
    const z = { id: "f" + i, kind: BK[t[0]] || "farm", polygon: unflat(t[1]), buildings: [] };
    if (t[2]) z.name = t[2];
    return z;
  });
  const streets = d.s.map((t, i) => {
    const s = { id: "s" + i, kind: SK[t[0]] || "street", width: t[1], points: unflat(t[2]) };
    if (t[3]) s.name = t[3];
    if (t[4]) s.style = t[4];
    if (t[5]) s.isLandmarkStreet = true;
    if (t[6]) s.elevated = true;
    if (t[7]) s.treeAllee = true;
    return s;
  });
  const junctions = (d.j || []).map((t, i) => ({
    id: "j" + i, position: [t[0], t[1]], degree: t[2], kind: JK[t[3]] || "turn",
    filletRadius: t[4], maxHalfWidth: t[5], branchAngles: t[6],
  }));
  const culDeSacs = (d.c || []).map((t, i) => ({
    id: "c" + i, position: [t[0], t[1]], radius: t[2], approachAngle: t[3],
  }));
  const trees = (d.t || []).map((t) => ({
    position: [t[0], t[1]], radius: t[2], kind: TK[t[3]] || "park",
  }));
  return { ...d.meta, blocks, suburbZones, streets, junctions, culDeSacs, trees };
}
/* WMS_BAKED_DEMO_CITY_END */

function buildDemoCityStreetLayout() {
  return unpackBakedDemoCity();
}

function buildFallbackDemoCity() {
  const streetLayout = buildDemoCityStreetLayout();
  const pack = WMS_BAKED_CITY_PACK;
  const bounds = pack.bounds || { width: 1600, height: 1000 };
  const mpu = Number.isFinite(pack.unitsPerLogicalUnit) && pack.unitsPerLogicalUnit > 0 ? pack.unitsPerLogicalUnit : 2.0;
  const places = Array.isArray(pack.places) ? pack.places : [];
  const regions = Array.isArray(pack.regions) ? pack.regions : [];
  const emptyOverrides = { format: 'engine-delta/v1', cells: {}, realmCells: {} };
  const settlements = places.map((pl, idx) => ({
    id: pl.placeId,
    name: pl.name,
    kind: pl.kind || 'town',
    status: 'thriving',
    position: pl.coord,
    realmId: null,
    importance: Math.max(3, 5 - idx),
    source: 'manual',
  }));
  const emptyLayers = { regions: [], realms: [], settlements, routes: [], annotations: [] };
  const cityDoc = {
    format: 'world-map-studio/document',
    schemaVersion: '1.0.0',
    scaleKind: 'settlement',
    meta: {
      id: 'st_demo_silver_anchor',
      title: '银锚王都 · 城区演示',
      description: '由新版 organicCityEngine（CityElevationField + RoadGraph + subdivOBB 宗地 + 真实服务巷 mews）预烘焙之离线滨河港都演示。',
      author: 'World Map Studio',
      tags: ['demo', 'capital', 'settlement'],
      license: 'MIT',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      appVersion: '0.3.0',
    },
    coordinateSystem: {
      width: bounds.width,
      height: bounds.height,
      origin: 'top-left',
      scale: { units: 'm', unitsPerLogicalUnit: mpu },
      geoProjection: { preset: 'custom', bounds: [-10, -6.25, 10, 6.25] },
    },
    generator: {
      engine: 'wms-core',
      engineVersion: '1.0.0',
      seed: 'silver-anchor-capital-v1',
      params: {
        template: 'single-continent',
        cellCount: 64,
        seaLevel: 0.45,
        roughness: 0.45,
        moisture: 0.55,
        realmCount: 1,
        settlementDensity: 0.5,
        roadDensity: 'standard',
      },
    },
    overrides: emptyOverrides,
    view: {
      themeId: 'parchment-fantasy',
      viewport: { center: [bounds.width / 2, bounds.height / 2], zoom: 1 },
      layerVisibility: {
        terrain: true, biomes: true, water: true, realms: true, provinces: true,
        routes: true, settlements: true, labels: true, annotations: true, grid: false, decorations: true,
      },
    },
    layers: emptyLayers,
    timeline: {
      base: {
        id: 'base',
        label: '新历 412 年 · 城防图',
        createdAt: '2026-01-01T00:00:00Z',
        parentSnapshotId: null,
        state: {
          overrides: { format: 'engine-delta/v1', cells: {}, realmCells: {} },
          layers: { regions: [], realms: [], settlements: [], routes: [], annotations: [] },
        },
      },
      snapshots: [],
      activeSnapshotId: 'base',
      eventLog: [],
    },
    assets: {},
    extensionsUsed: ['wms.streetLayout'],
    extensions: { 'wms.streetLayout': streetLayout },
  };
  const baseMap = {
    schemaVersion: '1.0.0',
    mapId: 'st::demo_city',
    worldKey: 'city::silver_anchor',
    title: '银锚王都 · 城区演示',
    originTick: 0,
    bounds,
    geometry: { kind: 'wms-base-geometry/v1', document: cityDoc, regionGeometries: {} },
    regions,
    places,
  };
  const pinTarget = places[1] || places[0];
  const snapshot = {
    tick: 0,
    clockTick: 0,
    clockLabel: '新历 412 年 · 城防图',
    mode: 'current',
    spoilers: false,
    factions: [],
    terrainMutations: [],
    territories: [],
    routes: [],
    pins: pinTarget ? [{
      pinId: 'city_pin::guild_meet',
      kind: 'event',
      title: '行会年度议价',
      placeId: pinTarget.placeId,
      regionId: pinTarget.regionId,
      coord: pinTarget.coord,
      tickLo: 0,
      tickHi: 500,
      importance: 3,
      visibility: 'public',
      playerVisible: true,
    }] : [],
  };
  return { baseMap, snapshot };
}

async function switchDemoMode(mode) {
  const request = ++fileEpoch;
  const next = mode === 'city' ? buildFallbackDemoCity() : buildFallbackDemoWorld();
  activeDemoMode = mode === 'city' ? 'city' : 'world';
  activeBaseMap = next.baseMap;
  activeSnapshot = next.snapshot;
  activePlaceId = next.baseMap.places[0]?.placeId ?? null;
  updateSettings({ currentTick: 0 });
  if (popoverOpenRequested || activeController) {
    await openMapPopover();
  } else {
    syncPopoverHeader();
  }
  if (request !== fileEpoch) return;
  refreshBriefingPrompt();
  setStatus(mode === 'city' ? '已切换至有机城池演示（零 API 调用）' : '已切换至大世界演示（零 API 调用）');
}

function refreshBriefingPrompt() {
  const request = ++briefingEpoch;
  const ctx = getStContext();
  if (!ctx || typeof ctx.setExtensionPrompt !== 'function') return;
  const settings = getSettings();
  if (!settings.autoInjectBriefing || !activeBaseMap || !activeSnapshot || !activeBaseMap.places?.length) {
    ctx.setExtensionPrompt(PROMPT_KEY, '', 1, settings.promptDepth, false, 0);
    return;
  }
  const targetPlaceId = activePlaceId || activeBaseMap.places[0]?.placeId;
  if (!targetPlaceId) return;

  if (activeController) {
    const text = activeController.describeLocationAtTick(settings.currentTick, {
      placeId: targetPlaceId,
      worldKey: activeBaseMap.worldKey || 'main',
    });
    ctx.setExtensionPrompt(PROMPT_KEY, `[地理简报] ${text}`, 1, settings.promptDepth, false, 0);
    setStatus('已同步零成本本地地理简报');
  } else {
    void loadRuntime().then((rt) => {
      if (request !== briefingEpoch) return;
      const text = rt.describeLocationAtTick(
        activeBaseMap,
        activeSnapshot,
        settings.currentTick,
        { placeId: targetPlaceId, worldKey: activeBaseMap.worldKey || 'main' },
        { locale: 'zh', spoilers: !settings.blindPlay },
      );
      ctx.setExtensionPrompt(PROMPT_KEY, `[地理简报] ${text}`, 1, settings.promptDepth, false, 0);
      setStatus('已同步零成本本地地理简报');
    }).catch(() => {
      if (request !== briefingEpoch) return;
      ctx.setExtensionPrompt(PROMPT_KEY, '', 1, settings.promptDepth, false, 0);
      setStatus('地理简报不可用，已清空旧内容');
    });
  }
}

function destroyActiveMap() {
  if (activeController) {
    try {
      activeController.destroy();
    } catch {
      // Ignore teardown errors on detached containers
    }
    activeController = null;
  }
}

function ensurePopover() {
  if (popoverEl && popoverEl.isConnected) return popoverEl;

  const settings = getSettings();
  popoverEl = document.createElement('div');
  popoverEl.id = POPOVER_ID;
  popoverEl.setAttribute('popover', 'auto');

  const shell = document.createElement('div');
  shell.className = 'wms-st-popover-shell';

  const bar = document.createElement('div');
  bar.className = 'wms-st-popover-bar';

  const leftGroup = document.createElement('div');
  leftGroup.className = 'wms-st-bar-group';

  popoverTitleEl = document.createElement('span');
  popoverTitleEl.id = 'wms-st-popover-title';
  popoverTitleEl.className = 'wms-st-popover-title';
  popoverTitleEl.textContent = 'World Map Studio';

  popoverTickBadgeEl = document.createElement('span');
  popoverTickBadgeEl.className = 'wms-st-badge wms-st-badge-tick';
  popoverTickBadgeEl.textContent = 'Tick 0';

  popoverBlindBadgeEl = document.createElement('span');
  popoverBlindBadgeEl.className = 'wms-st-badge wms-st-badge-blind';
  popoverBlindBadgeEl.textContent = '盲玩防剧透';

  leftGroup.appendChild(popoverTitleEl);
  leftGroup.appendChild(popoverTickBadgeEl);
  leftGroup.appendChild(popoverBlindBadgeEl);

  const rightGroup = document.createElement('div');
  rightGroup.className = 'wms-st-bar-group';

  const modeSeg = document.createElement('div');
  modeSeg.className = 'wms-st-segmented';

  demoWorldBtnEl = document.createElement('button');
  demoWorldBtnEl.type = 'button';
  demoWorldBtnEl.className = 'wms-st-bar-btn wms-st-seg-btn';
  demoWorldBtnEl.textContent = '大世界演示';
  demoWorldBtnEl.addEventListener('click', () => {
    void switchDemoMode('world');
  });

  demoCityBtnEl = document.createElement('button');
  demoCityBtnEl.type = 'button';
  demoCityBtnEl.className = 'wms-st-bar-btn wms-st-seg-btn';
  demoCityBtnEl.textContent = '有机城池演示';
  demoCityBtnEl.addEventListener('click', () => {
    void switchDemoMode('city');
  });

  modeSeg.appendChild(demoWorldBtnEl);
  modeSeg.appendChild(demoCityBtnEl);

  const importBarLabel = document.createElement('label');
  importBarLabel.className = 'wms-st-bar-btn wms-st-file-label';
  const importBarText = document.createElement('span');
  importBarText.textContent = '导入本地地图';
  const importBarInput = document.createElement('input');
  importBarInput.type = 'file';
  importBarInput.accept = '.json,.worldmap.json,application/json';
  importBarInput.className = 'wms-st-file-input';
  importBarInput.addEventListener('change', () => {
    const file = importBarInput.files?.[0];
    importBarInput.value = '';
    if (file) {
      void importLocalMapFile(file);
    }
  });
  importBarLabel.appendChild(importBarText);
  importBarLabel.appendChild(importBarInput);

  popoverThemeSelectEl = document.createElement('select');
  popoverThemeSelectEl.className = 'wms-st-select';
  popoverThemeSelectEl.setAttribute('aria-label', '地图主题');
  for (const opt of THEME_OPTIONS) {
    const o = document.createElement('option');
    o.value = opt.id;
    o.textContent = opt.label;
    popoverThemeSelectEl.appendChild(o);
  }
  popoverThemeSelectEl.value = resolveStylePreset(settings);
  popoverThemeSelectEl.addEventListener('change', () => {
    applyThemePreset(popoverThemeSelectEl.value);
  });

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'wms-st-popover-close';
  closeBtn.textContent = '关闭 ×';
  closeBtn.addEventListener('click', () => {
    closeMapPopover();
  });

  rightGroup.appendChild(modeSeg);
  rightGroup.appendChild(importBarLabel);
  rightGroup.appendChild(popoverThemeSelectEl);
  rightGroup.appendChild(closeBtn);

  bar.appendChild(leftGroup);
  bar.appendChild(rightGroup);

  mountEl = document.createElement('div');
  mountEl.className = 'wms-st-mount';

  shell.appendChild(bar);
  shell.appendChild(mountEl);
  popoverEl.appendChild(shell);

  popoverEl.addEventListener('toggle', (ev) => {
    if (ev.newState === 'closed') {
      // Ignore stale async `closed` events queued before a subsequent openMapPopover()
      const isNativeOpen =
        typeof popoverEl?.matches === 'function' &&
        (() => {
          try {
            return popoverEl.matches(':popover-open');
          } catch {
            return false;
          }
        })();
      if (isNativeOpen) return;
      popoverOpenRequested = false;
      destroyActiveMap();
    } else if (ev.newState === 'open' && activeController) {
      activeController.resize();
    }
  });

  document.body.appendChild(popoverEl);
  syncPopoverHeader();
  return popoverEl;
}

async function openMapPopover() {
  const request = ++openEpoch;
  const settings = getSettings();
  const preset = resolveStylePreset(settings);
  const mode = resolveThemeModeFromPreset(preset);
  if (!activeBaseMap || !activeSnapshot) {
    const fallback = buildFallbackDemoWorld();
    activeBaseMap = fallback.baseMap;
    activeSnapshot = fallback.snapshot;
    activeDemoMode = 'world';
  }

  popoverOpenRequested = true;
  const pop = ensurePopover();
  // Always clear any `hidden` attribute left by fallback/external code so native popover opens visibly
  pop.hidden = false;
  pop.removeAttribute('hidden');

  if (!mountEl || !mountEl.isConnected) {
    mountEl = pop.querySelector('.wms-st-mount');
  }

  const rt = await loadRuntime();
  if (!popoverOpenRequested || request !== openEpoch) return;

  pop.hidden = false;
  pop.removeAttribute('hidden');
  if (typeof pop.showPopover === 'function') {
    let alreadyOpen = false;
    try {
      alreadyOpen = pop.matches(':popover-open');
    } catch {
      alreadyOpen = false;
    }
    if (!alreadyOpen) {
      try {
        pop.showPopover();
      } catch {
        // Fallback if browser rejects showPopover on unsupported state
        pop.hidden = false;
      }
    }
  }

  destroyActiveMap();
  if (mountEl) {
    mountEl.textContent = '';
  }
  activeController = rt.mountWorldMap(mountEl, {
    theme: mode,
    stylePreset: preset,
    locale: 'zh',
    readonly: true,
    spoilers: !settings.blindPlay,
    allowRemoteBackdrop: false,
    baseMaps: [activeBaseMap],
    initialSnapshot: {
      ...activeSnapshot,
      tick: settings.currentTick,
      clockTick: settings.currentTick,
      spoilers: !settings.blindPlay,
    },
    callbacks: {
      onTimeCursorChange: (tick) => {
        if (request !== openEpoch) return;
        updateSettings({ currentTick: Math.round(tick) });
        syncPopoverHeader();
        refreshBriefingPrompt();
      },
      onSelectRegion: () => {
        if (request !== openEpoch) return;
        refreshBriefingPrompt();
      },
      onSelectPin: (pin) => {
        if (request !== openEpoch) return;
        if (pin.placeId) {
          activePlaceId = pin.placeId;
        }
        refreshBriefingPrompt();
      },
    },
  });
  activeController.resize();
  syncPopoverHeader();
  setStatus(`地图已打开：${activeBaseMap.title || 'World Map'}（零额外 API 调用）`);
}

function closeMapPopover() {
  ++openEpoch;
  popoverOpenRequested = false;
  destroyActiveMap();
  if (!popoverEl) return;
  if (typeof popoverEl.hidePopover === 'function') {
    let isNativeOpen = false;
    try {
      isNativeOpen = popoverEl.matches(':popover-open');
    } catch {
      isNativeOpen = false;
    }
    if (isNativeOpen) {
      try {
        popoverEl.hidePopover();
      } catch {
        // Ignore teardown errors
      }
    }
    // Never leave `hidden=""` on native `[popover]` elements; top-layer visibility owns display
    popoverEl.hidden = false;
    popoverEl.removeAttribute('hidden');
  } else {
    popoverEl.hidden = true;
  }
}

function renderSettingsPanel() {
  const host =
    document.getElementById('extensions_settings2') ||
    document.getElementById('extensions_settings');
  if (!host || document.getElementById('wms-st-settings-drawer')) return;

  const settings = getSettings();
  const drawer = document.createElement('div');
  drawer.id = 'wms-st-settings-drawer';
  drawer.className = 'inline-drawer';

  const header = document.createElement('div');
  header.className = 'inline-drawer-toggle inline-drawer-header';
  const title = document.createElement('b');
  title.textContent = 'World Map Studio';
  const icon = document.createElement('div');
  icon.className = 'inline-drawer-icon fa-solid fa-circle-chevron-down down';
  header.appendChild(title);
  header.appendChild(icon);

  const content = document.createElement('div');
  content.className = 'inline-drawer-content wms-st-settings';

  const rowBtns = document.createElement('div');
  rowBtns.className = 'wms-st-row';

  const openBtn = document.createElement('button');
  openBtn.type = 'button';
  openBtn.className = 'wms-st-btn';
  openBtn.textContent = '打开互动地图';
  openBtn.addEventListener('click', () => {
    void openMapPopover();
  });

  const importLabel = document.createElement('label');
  importLabel.className = 'wms-st-btn wms-st-file-label';
  const importText = document.createElement('span');
  importText.textContent = '导入地图 JSON';
  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.accept = '.json,.worldmap.json,application/json';
  fileInput.className = 'wms-st-file-input';
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (file) {
      void importLocalMapFile(file);
    }
  });
  importLabel.appendChild(importText);
  importLabel.appendChild(fileInput);

  const blindLabel = document.createElement('label');
  blindLabel.className = 'wms-st-label';
  const blindCb = document.createElement('input');
  blindCb.type = 'checkbox';
  blindCb.checked = settings.blindPlay !== false;
  blindCb.addEventListener('change', () => {
    updateSettings({ blindPlay: blindCb.checked });
    if (popoverOpenRequested || activeController) {
      void openMapPopover().then(refreshBriefingPrompt);
    } else {
      syncPopoverHeader();
      refreshBriefingPrompt();
    }
  });
  const blindText = document.createElement('span');
  blindText.textContent = '盲玩防剧透';
  blindLabel.appendChild(blindCb);
  blindLabel.appendChild(blindText);

  rowBtns.appendChild(openBtn);
  rowBtns.appendChild(importLabel);
  rowBtns.appendChild(blindLabel);

  const rowTheme = document.createElement('div');
  rowTheme.className = 'wms-st-row';
  const themeLabel = document.createElement('span');
  themeLabel.textContent = '界面与地图主题';
  settingsThemeSelectEl = document.createElement('select');
  settingsThemeSelectEl.className = 'wms-st-select';
  settingsThemeSelectEl.setAttribute('aria-label', '界面与地图主题');
  for (const opt of THEME_OPTIONS) {
    const o = document.createElement('option');
    o.value = opt.id;
    o.textContent = opt.label;
    settingsThemeSelectEl.appendChild(o);
  }
  settingsThemeSelectEl.value = resolveStylePreset(settings);
  settingsThemeSelectEl.addEventListener('change', () => {
    applyThemePreset(settingsThemeSelectEl.value);
  });
  const worldDemoBtn = document.createElement('button');
  worldDemoBtn.type = 'button';
  worldDemoBtn.className = 'wms-st-btn';
  worldDemoBtn.textContent = '大世界演示';
  worldDemoBtn.addEventListener('click', () => {
    void switchDemoMode('world');
  });
  const cityDemoBtn = document.createElement('button');
  cityDemoBtn.type = 'button';
  cityDemoBtn.className = 'wms-st-btn';
  cityDemoBtn.textContent = '有机城池演示';
  cityDemoBtn.addEventListener('click', () => {
    void switchDemoMode('city');
  });
  rowTheme.appendChild(themeLabel);
  rowTheme.appendChild(settingsThemeSelectEl);
  rowTheme.appendChild(worldDemoBtn);
  rowTheme.appendChild(cityDemoBtn);

  const rowInject = document.createElement('div');
  rowInject.className = 'wms-st-row';
  const injectLabel = document.createElement('label');
  injectLabel.className = 'wms-st-label';
  const injectCb = document.createElement('input');
  injectCb.type = 'checkbox';
  injectCb.checked = Boolean(settings.autoInjectBriefing);
  injectCb.addEventListener('change', () => {
    updateSettings({ autoInjectBriefing: injectCb.checked });
    refreshBriefingPrompt();
  });
  const injectText = document.createElement('span');
  injectText.textContent = '自动注入本地地理简报（零额外 API 调用）';
  injectLabel.appendChild(injectCb);
  injectLabel.appendChild(injectText);
  rowInject.appendChild(injectLabel);

  statusEl = document.createElement('div');
  statusEl.className = 'wms-st-status';
  statusEl.textContent = '就绪（支持 /worldmap open | close | tick | brief）';

  content.appendChild(rowBtns);
  content.appendChild(rowTheme);
  content.appendChild(rowInject);
  content.appendChild(statusEl);
  drawer.appendChild(header);
  drawer.appendChild(content);
  host.appendChild(drawer);
}

function registerSlashCommands() {
  if (slashCommandRegistered) return;
  const ctx = getStContext();
  const parser = ctx?.SlashCommandParser;
  const cmdCtor = ctx?.SlashCommand;
  if (!parser || typeof parser.addCommandObject !== 'function' || !cmdCtor?.fromProps) {
    return;
  }
  try {
    parser.addCommandObject(
      cmdCtor.fromProps({
        name: 'worldmap',
        helpString: 'World Map Studio: /worldmap open | close | focus <placeId> | tick <n> | brief',
        callback: async (_args, value) => {
          const raw = String(value || 'open').trim();
          const [sub, ...rest] = raw.split(/\s+/);
          const arg = rest.join(' ').trim();
          if (sub === 'close') {
            closeMapPopover();
            return 'World Map closed.';
          }
          if (sub === 'tick' && arg) {
            const n = Number(arg);
            if (Number.isFinite(n)) {
              updateSettings({ currentTick: n });
              activeController?.setTimeCursor(n, { silent: true });
              syncPopoverHeader();
              refreshBriefingPrompt();
              return `Tick set to ${n}.`;
            }
            return 'Invalid tick value.';
          }
          if (sub === 'focus' && arg) {
            const chat = chatEpoch;
            activePlaceId = arg;
            await openMapPopover();
            if (chat !== chatEpoch) return '';
            activeController?.focusTarget({ placeId: arg });
            refreshBriefingPrompt();
            return `Focused ${arg}.`;
          }
          if (sub === 'brief') {
            refreshBriefingPrompt();
            return 'Briefing refreshed.';
          }
          await openMapPopover();
          return 'World Map opened.';
        },
      }),
    );
    slashCommandRegistered = true;
  } catch {
    // Gracefully skip if SlashCommand API shape differs
  }
}

function bindEvents() {
  const ctx = getStContext();
  const eventSource = ctx?.eventSource;
  const eventTypes = ctx?.event_types;
  if (!eventSource || !eventTypes) return;

  if (eventTypes.CHAT_CHANGED && !chatChangedBound) {
    eventSource.on(eventTypes.CHAT_CHANGED, () => {
      ++chatEpoch;
      ++fileEpoch;
      ++briefingEpoch;
      cursorTick = 0;
      closeMapPopover();
      activePlaceId = null;
      activeBaseMap = null;
      activeSnapshot = null;
      activeDemoMode = 'world';
      if (mountEl) mountEl.replaceChildren();
      syncPopoverHeader();
      refreshBriefingPrompt();
      setStatus('已切换聊天，已清空上一张地图和简报');
    });
    chatChangedBound = true;
  }
}

(function init() {
  renderSettingsPanel();
  registerSlashCommands();
  bindEvents();
  const ctx = getStContext();
  if (ctx?.eventSource && ctx?.event_types?.APP_READY && !appReadyBound) {
    ctx.eventSource.on(ctx.event_types.APP_READY, () => {
      renderSettingsPanel();
      registerSlashCommands();
      bindEvents();
    });
    appReadyBound = true;
  }
})();
