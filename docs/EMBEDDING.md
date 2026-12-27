# 跨网页嵌入与活地图联动协议（EMBEDDING）

> 协议版本：`world-map-studio/v1`（iframe 双向协议） & `BaseMapDocument / WorldMapSnapshotAtTick v1.0.0`（`v0.3.0` 轻量 `< 250 KB` 离线 ESM 无框架运行时 + 纯 Node.js Headless SDK） · 零私有域名、零硬编码密钥、强制 Origin 白名单

## 0. 两种嵌入方式选型对比

World Map Studio 提供两种互补的跨网页集成路径，可按宿主形态自由选用：

| 维度 | 方式 A：独立离线 ESM 运行时（`mountWorldMap()`） | 方式 B：`iframe + postMessage`（`?mode=embed`） |
| :--- | :--- | :--- |
| **产物与依赖** | `dist/world-map-runtime.mjs`（**< 250 KB**）+ `dist/world-map-runtime.css`（**零 React、零 Zod、零程序化引擎依赖、零 `'evenodd'`、零外部 CDN**） | 静态托管完整应用并通过 `<iframe>` 加载 |
| **典型宿主** | SillyTavern 酒馆扩展、WorldLoom 世界织机、单页应用面板与 `[popover]` 浮层 | 文档站点、Wiki、策略游戏网页、跨源隔离站点 |
| **渲染与缩放能力** | 原生 60 FPS 四层增量渲染、最高 **24×（2400%）缩放**、城市 3 级缩放 LOD、行省/铜版浮雕（含火山）/彩色等高线与示坡线、垂直 Z 层（`activeZLayerId`）、14K 底图瓦片金字塔（`tileBitmaps`）、高空航线抛物线弧长进度切片、盲玩防剧透与 0 费用本地简报 | 通过 `world:mutate` / `timeline:snapshot` / `timeline:switch` / `overlay:setPins` 驱动 |
| **样式与安全隔离** | `.wm-*` 前缀隔离 + `data-wm-theme="dark" \| "light"` + 零原生弹窗 | 浏览器跨源 iframe 沙盒 + 严格 `VITE_EMBED_ALLOWED_ORIGINS` 白名单 |
| **参考文档与演示** | [docs/BRIDGE-CONTRACT.md](./BRIDGE-CONTRACT.md) · `examples/worldloom-bridge-demo.html` | 本文第 1–6 节 · `examples/embed-host-demo.html` |

---

## 1. URL 启动模式

| 参数 | 可选值 / 示例 | 说明 |
| :--- | :--- | :--- |
| `mode` | `editor`（默认）\| `viewer` \| `embed` | `editor` 完整工作台；`viewer` 只读浏览（支持缩放/图层/点选与切章节）；`embed` 极简纯画布铺满 iframe |
| `seed` | `avalon-42` | 启动即按指定 Seed 生成世界 |
| `theme` | `parchment-fantasy` \| `modern-atlas` \| `dark-tactical` | 指定初始视觉主题 |
| `layers` | `terrain,realms,routes,settlements,labels` | 初始显示的图层白名单 |
| `hideLayers` | `grid,annotations` | 初始隐藏的图层列表 |
| `focus` | `stl_ironhold` | 启动后自动居中聚焦并高亮指定实体 |
| `snapshot` | `snap_ch02` | 启动后直接切换至指定时间线章节快照 |
| `controls` | `minimal` \| `none` | 仅 `embed` 模式有效，控制是否显示极简缩放胶囊 |
| `parentOrigin` | `https://host.example.org` | 宿主源声明（需命中 `VITE_EMBED_ALLOWED_ORIGINS` 白名单或同源） |
| `locale` | `zh-CN` \| `en-US` | 界面语言预留 |

> 安全约束：不支持从任意不受信任 URL 自动拉取远程地图文件；外部宿主应在握手就绪后通过 `map:load` 指令推送地图文档。

## 2. 安全模型（Origin 白名单与防竞态握手）

1. 通过部署期环境变量 `VITE_EMBED_ALLOWED_ORIGINS` 配置逗号分隔的精确宿主源白名单（如 `https://docs.example.org,https://atlas.example.com`）。为空时仅允许同源通信。
2. **严禁使用 `postMessage(..., "*")` 发送业务数据**。
3. **双向防竞态握手**：
   - 若 URL 携带合法 `parentOrigin`，iframe 初始化完成后立即向该精确 `origin` 发送 `wms:ready`；
   - 同时监听来自白名单宿主（且 `event.source === window.parent`）的 `host:init` 指令，校验通过后锁定 `lockedOrigin` 并返回能力清单；
   - 所有后续入站消息均校验 `event.source`、`event.origin === lockedOrigin`、`protocol === "world-map-studio/v1"` 及载荷合法性，未通过静默丢弃。

## 3. 消息信封格式

```ts
type ProtocolMessage =
  | { protocol: 'world-map-studio/v1'; kind: 'command'; id: string; type: string; timestamp: number; payload: unknown }
  | { protocol: 'world-map-studio/v1'; kind: 'response'; id: string; replyTo: string; type: string; timestamp: number; ok: true; data: unknown }
  | { protocol: 'world-map-studio/v1'; kind: 'response'; id: string; replyTo: string; type: string; timestamp: number; ok: false; error: { code: string; message: string; details?: unknown } }
  | { protocol: 'world-map-studio/v1'; kind: 'event'; id: string; type: string; timestamp: number; payload: unknown };
```

## 4. 宿主 -> 地图指令（Commands）

### 基础视图与文档指令
| `type` | 请求载荷摘要 | 返回数据摘要 |
| :--- | :--- | :--- |
| `host:init` | `{ locale?, theme?, interactive?, emitHover? }` | `{ protocolVersion, schemaVersion, capabilities[] }` |
| `map:load` | `{ document: MapDocumentV1 }` | `{ mapId, entityCounts, warnings[] }` |
| `map:generate` | `{ seed, params?, geography? }` | `{ mapId, seed, entityCounts }` |
| `city:plan` | `{ mapId, plan, dryRun?, expectedRevision? }` | `{ mapId, revision, applied, report?, conflict? }` |
| `aviation:plan` | `{ mapId, id, cities?, routes?, autoRoutes?, dryRun?, expectedRevision? }` | `{ mapId, revision, applied, report?, conflict? }` |
| `atlas:load` | `{ archive: Blob, nodeId? }` | `{ nodeId, mapId, nodes, revision, history? }` |
| `atlas:navigate` | `{ nodeId }` | `{ nodeId, mapId, revision }` |
| `atlas:history` | `{ planId, direction: 'undo' \| 'redo', expectedRevision? }` | `{ applied, revision }` |
| `atlas:export` | `{ mode?: 'personal' \| 'share' }` | `{ archive: Blob, nodeId, revision, mode? }` |
| `map:getDocument` | `{ format?: 'object' \| 'json' }` | `{ document }` |
| `view:focusEntity` | `{ layer, entityId, zoom?, highlight?, animate? }` | `{ focused, bounds? }` |
| `view:highlightEntities` | `{ items: Array<{ layer, entityId, style? }>, clearOthers? }` | `{ count }` |
| `view:setViewport` | `{ center?, zoom?, fitAll?, animate? }` | `{ viewport }` |
| `view:setLayers` | `{ visibility: Partial<LayerVisibility> }` | `{ visibility }` |
| `view:setTheme` | `{ themeId }` | `{ themeId }` |
| `export:snapshot` | `{ format: 'png' \| 'svg' \| 'geojson', options? }` | `{ mimeType, data, width?, height? }` |

### 不提供原图时按指定坐标生成

把位置放在 `map:generate` 的 `payload.geography` 中。SDK 的第三个参数和编辑器“新建 / 底图 → 世界书”导入的坐标 JSON 接受同样的对象。不传 `geography` 仍然走原来的随机生成流程。

```ts
const geography = {
  width: 2000, height: 1200, spanWidthKm: 4500,
  anchors: [
    { name: '白鹭国', kind: 'polity', nx: 0.36, ny: 0.45 },
    { name: '茶省', kind: 'province', realm: '白鹭国', x: 750, y: 580 },
    { name: '明沙镇', kind: 'town', parentName: '茶省', x: 680, y: 560 },
    { name: '晴浦城', kind: 'capital', realm: '白鹭国', nx: 0.43, ny: 0.38 },
    { name: '北部冰田', kind: 'snow', nx: 0.30, ny: 0.23 },
    { name: '西海', kind: 'sea', nx: 0.15, ny: 0.51 },
    { name: '灯塔岛', kind: 'island', nx: 0.11, ny: 0.35 }
  ]
} satisfies CoordinateGeography;
await client.generate('coast-7', undefined, geography);
```

- 左上角为原点，向右、向下递增。每个点用一组 `nx, ny`（0 到 1）或 `x, y`（须提供整张图的 `width, height`）。不用经纬度。坐标可以混用。宽高须同时给出，长宽比上限为 8。可选的 `spanWidthKm` 表示整幅地图的东西跨度。
- `name` 在文件内唯一。缺省类型是 `city`。用 `realm` 声明国家，用 `parentName` 指向上级地名。允许没有国家的独立城镇。完整类型见 [CoordinateGeography 和 anchorKinds](../src/schema/geography.ts)。
- 每个地点可以加可选的 `waterfront`，取值为 `sea`、`estuary`、`river`、`canal`、`lake`、`lake-river`、`lake-island`、`none`，依次表示临海、河口、沿河、运河、湖滨、河湖交汇、湖心岛、无需补水。明确指定时优先于文本推断，省略时沿用地点类型与本地描述。该字段用于重建时细化水岸，不能抹去已有的过境水系。若港口与海岸相距过远或细化会淹没其他地点，会保留坐标并在 `document.extensions['wms.reconstruction'].unresolvedWater` 记录待核对地点。
- 生成会替换当前地图和章节。重建时坐标决定地点，地形、疆界与道路按约束拟合。逻辑画布长边为 1600，返回的 `position` 按比例缩放。可以从 `document.extensions['wms.reconstruction'].anchors` 读回原始归一化坐标。只给一个点无法确定整条河、岸线或精确国界。
- 允许 1 至 1000 个点。越界、重名、缺少配套画布信息或同一网格内的海陆冲突会拒绝生成。过密的点可提高 `params.cellCount`，上限 50000。重建时不使用随机的国家数、城镇密度、大陆模板或海平面设置。

### 在已有城市上指定地点、线路和用地

宿主网页用 `client.planCity`（消息类型 `city:plan`）提交一批约束。适用于编辑器或嵌入页面中当前打开的城市图（`scaleKind === 'settlement'`）。单图使用 `client.loadDocument` 和 `client.getDocument`，只能更新这一张。要联动上级和已有街区，先用 `client.loadAtlas` 载入整套图册，保存时用 `client.exportAtlas`。载入会切换当前工程，请先保存手上的修改。调用 `map:generate` 会替换当前地图和章节，不能用它给已有工程追加站场。

下面的坐标用于演示。在 1600 × 1000、每单位 1 米的示例城市中，车站中心位于 `[600,380]`，站前一侧有一条经过 `y=500` 的街道。接入自己的地图时，请按当前城市的范围、比例和已有街道选择坐标。

```js
const ready = await client.ready()
if (!ready.capabilities.includes('city:plan')) throw new Error('当前地图版本不支持约束生成')
const { document: city } = await client.getDocument('object')
if (typeof city === 'string' || city.scaleKind !== 'settlement') throw new Error('请先打开城市图')
const plan = {
  id: 'east-transfer-1',
  points: [
    { id: 'hub', kind: 'station', name: '客站', position: [600, 380],
      sizeMeters: [280, 80], bearing: 0, entrance: 'front', policy: 'strict' }
  ],
  lines: [
    { id: 'express', name: '联络线', kind: 'railway', widthMeters: 16,
      via: [[60, 380], 'hub', [1260, 380]], routing: 'fixed', bridge: true }
  ],
  zones: [
    { id: 'shops', name: '站前商街', kind: 'commercial',
      polygon: [[330,430],[540,430],[540,585],[330,585]] },
    { id: 'square', name: '站前广场', kind: 'plaza',
      polygon: [[550,430],[650,430],[650,488],[550,488]] },
    { id: 'garden', name: '铁路公园', kind: 'park',
      polygon: [[650,430],[840,430],[840,585],[650,585]] },
    { id: 'homes', name: '站北社区', kind: 'residential', density: 0.68,
      polygon: [[345,90],[905,90],[905,324],[345,324]] }
  ]
}
const request = { mapId: city.meta.id, plan }
const trial = await client.planCity({ ...request, dryRun: true })
if (trial.conflict) throw new Error(trial.conflict.id + ' · ' + trial.conflict.reason)
console.log(trial.report)
const done = await client.planCity({ ...request, expectedRevision: trial.revision })
if (!done.applied) throw new Error(done.conflict?.reason ?? '未应用')
const updated = (await client.getDocument('object')).document
```

- 所有坐标都用当前城市图的逻辑坐标，左上角为原点，向右、向下为正。地图宽高读 `document.coordinateSystem`，米数换算读 `document.extensions['wms.streetLayout'].metersPerUnit`。缩放、屏幕像素和上级地图坐标不能直接代入。面积用多边形表示，长度与宽度用米。
- 每批至少有一个对象。批次和每个对象都要有 `id`，批次内的编号不能重复，允许字母、数字、中文、点、横线和下划线。各对象都要填写 `name`。点、线、面可带 `layerId`，省略时使用当前层。多层城市的层编号取自 `wms.streetLayoutsByLayer`。
- `points` 最多 48 处。类型有 `station / airport / hospital / academy / market / library / landmark`。必填中心 `position` 和沿主轴、垂直主轴的占地尺寸 `sizeMeters`，两边各 2–5000 米，车站至少 60 × 22 米。主轴 `bearing` 从向右顺时针转，单位为度。0 度时 `front` 在下侧，`back` 在上侧。默认 `strict` 固定位置，`near` 在指定 `radiusMeters` 内找空地，`auto` 从给定位置向全图试选。浮空层可传 `partId` 和 `elevationMeters`，校验现有岛体及其高度，不会移动岛屿。
- `lines` 最多 32 条。每条 `via` 含 2–80 个有序必经点，整批最多 320 个。写同批同层地点编号可以随选址联动。`railway` 从站场两端沿主轴接入，`metro` 停靠站心，`road` 接地点入口，`river` 只接受坐标。引用车站时直接写编号，无需再填站心坐标。若没有指定到站道路，系统会尝试从站前接入附近街道。既有干线的接轨点由调用方给出。`widthMeters` 可选，范围 1–500 米。默认 `fixed` 保留折点顺序，`routing: 'auto'` 可在必经点之间插入绕行点，搜索失败会报告冲突。`bridge: true` 允许在跨水段建桥，新增水道与已有街道相交时也需要授权。地铁可以从地下通过。
- `zones` 最多 48 块。每块 `polygon` 由 3–32 个点组成，允许凹多边形和共享边，不允许自交和重叠。`residential / commercial / industrial` 分别生成住宅、商业、工业建筑，`density` 在 0.2–1 之间，影响排布和楼层。`park / plaza / reserve` 留作公园、广场、预留地。先给站场、街道、轨道与水道留空间，再切分剩余用地。已有水面和保护用地不能被覆盖。
- `links` 最多 16 条。在已有两层的同一坐标建立连接，例如 `{ id:'lift', name:'升降梯', kind:'elevator', fromLayerId:'lower', toLayerId:'upper', position:[450,320] }`。可选 `stairs / elevator / portal`，两侧都要有落脚点。跨层连接和跨岛搭桥是不同的操作，线路不能跨越悬空缺口。
- 先发 `dryRun: true` 检查。试算成功时 `applied` 仍为假，`report` 中有地点实际坐标、偏移米数、入口、站场占地、进站路编号、线路折点、分区地块和建筑数、层间连接编号及重切地块数。正式提交时带上试算返回的 `revision` 作为 `expectedRevision`，并保持地图、活动层和请求内容不变。地图、版本或用地冲突返回 `{applied:false, conflict:{id, reason}}`，请求格式错误由客户端抛出异常。切换地图或人工修改后重新取图试算。
- 同一批要么全部生效，要么全部取消。已标为手改或锁定的对象、已有地标、站场和此前规划会阻止冲突操作。外部自建地块、建筑和街道应保留 `manual: true` 或 `locked: true`，地点、路线保留 `source`。旧图缺少可信的生成记录时，保留原有几何。空白处可以新增，碰到需要改建的部分会返回冲突。不要为了通过检查自行补写来源标记。重复批次编号不会覆盖旧批次。
- 规划与结果保存在城市的 `wms.cityPlans`，新建街区从城市取图。图册模式会同时发布上级图的新增对象，更新相交的已生成街区。既有的上级路线和原始世界书保留原样。直接调用生成器时可向 `generateSettlementStreetMap` 或创建城市的 `materializeChildNode` 选项传入同一份 `cityPlan`。在纯 Node.js 环境中，`src/sdk.ts` 也导出 `planCity(document, plan)` 与 `runPlanCommand(document, revision, request)`。前者返回新文档和报告，冲突时抛错。后者返回 `{response, document?}`，仅实际应用成功时才有新文档。要在 Node.js 中处理整套图册，调用 `runAtlasPlan(manifest, nodes, activeNodeId, revision, request)`。只有应用成功才会返回新的 `manifest` 和 `nodes`，由调用方一起保存，并自行管理历史。离线只读运行时没有此写入接口。

### 在现代城市中规划机场

单城的车站、道路、分区和机场可以在同一笔 `city:plan` 内提交。现代机场可指定 `runways`，省略时保留旧版单跑道。多座城市一起布置机场、按需求推演数量和连接航线，请用下节的 `aviation:plan`。两种入口使用相同的场址检查和街区投影。

| 平行跑道数 | 最小占地（米） | 航空规划默认占地（米） |
| --- | --- | --- |
| 1 | 2000 × 720 | 2550 × 920 |
| 2 | 2700 × 1280 | 3440 × 1540 |
| 3 | 3300 × 1840 | 3940 × 2080 |
| 4 | 3800 × 2240 | 4420 × 2510 |

长边至多 5000 米，短边不超过长边的 65%，单跑道短边至多 2000 米，多跑道至多 3100 米。这些是架空地图的建模参数。自动选址在外围干道两侧比较场内和跑道两端的地块密度，避让水面、干线、既有场站和受保护内容。有地势采样时逐条检查跑道沿线高差。固定位置请用 `strict`，并传入相对地图向右方向顺时针旋转的角度 `bearing`。

```ts
// 当前城市的 mapId 取自 loadAtlas 或 navigateAtlas 的返回值
const plan = {
  id: 'airport-east',
  points: [{
    id: 'main', kind: 'airport', name: '东郊机场',
    position: [800, 500] as [number, number], sizeMeters: [3200, 1100] as [number, number],
    policy: 'auto' as const,
  }],
} satisfies import('../src/sdk').CityPlan
const preview = await client.planCity({ mapId, plan, dryRun: true })
if (preview.conflict) throw Error(preview.conflict.reason)
const result = await client.planCity({ mapId, plan, expectedRevision: preview.revision })
if (!result.applied) throw Error(result.conflict?.reason ?? '机场未落位')
```

用 `report.sites` 读取实际中心、占地、入口和进场路编号。可在同一批的 `road` 中引用机场编号。上级地图按实际位置显示机场，已展开的相交街区同步更新。整批可撤销。机场不自动开通航线，既有独立机场和航空线路保持原样。

### 多城市机场和城际航线

在世界图点「航空网 → 按需求规划」，或在已展开的现代城市点「规划机场」。只增加一座机场时可选跑道数。接口先用 `client.ready()` 检查 `aviation:plan` 能力。整册场景用 `client.loadAtlas`，当前打开世界图或现代城市图。独立现代城市可规划本市机场，无法建立跨城航线。

```ts
async function connectCities(mapId: string, firstCity: string, nextCity: string) {
  // mapId 是当前文档编号。firstCity 和 nextCity 是两张已生成城市图的节点编号。
  const command = {
    mapId, id: 'network-01',
    cities: [
      { nodeId: firstCity, airports: [
        { id: 'west', name: '西郊机场', runways: 3, policy: 'auto' },
      ] },
      { nodeId: nextCity, airports: [
        { id: 'east', name: '滨海机场', runways: 2, position: [920, 360],
          bearing: 24, policy: 'near', radiusMeters: 2000 },
      ] },
    ],
    routes: [{ id: 'coast', fromId: 'west', toId: 'east', name: '海岸快线' }],
  } satisfies import('../src/sdk').AviationCommand
  const trial = await client.planAviation({ ...command, dryRun: true })
  if (trial.conflict) throw Error(trial.conflict.reason)
  const result = await client.planAviation({ ...command, expectedRevision: trial.revision })
  if (result.conflict) throw Error(result.conflict.reason)
  return result.report
}
```

- **按需规划**。世界图上只给 `{ mapId, id }` 会检查已展开的现代地面城市和现有机场。在城市图上默认只规划本市机场。对新建现代城市群，世界生成阶段先安排服务多座城镇的区域机场和初始航线。不会为规划强行展开所有子图。可用 `{ mapId, id, dryRun: true, autoRoutes: false }` 查阅推演结果，其中 `report.cities[].nodeId` 是城市图编号。
- **控制数量**。`cities: [{ nodeId, count: 2 }]` 表示本市详图总共两座机场，范围 0–4。已有数目超过目标时拒绝删减。也可以像示例那样用 `airports` 逐座追加，每城每批至多四座，和 `count` 二选一。每批最多 24 张城市图。显式指定的机场不会被静默降级，完全自动的方案遇到地形限制会尝试缩小或跳过，并在 `cities[].reason` 说明。
- **坐标和航点**。机场 `position` 使用各自城市图坐标，给位置默认固定，省略时自动选址。`sizeMeters` 按长、短边排列。`entrance: 'back'` 将入口转到对侧。航线的 `via` 使用世界图坐标，最多 16 个中间点，不含自动补入的两端。省略时生成弧线。机场别名和新航线编号在同批内不得重复。已有机场请使用回执的 `airports[].id`，同城、无效起降点、正反向重复航线都会拒绝。
- **只连航线**。传 `cities: []` 和 `routes` 只连指定机场。省略 `routes` 时默认按需求补线，传入列表时默认只连指定线路。设置 `autoRoutes` 可覆盖这个默认值。每批指定至多 100 条。传 `cities: [], routes: [], dryRun: true` 可只读查询世界已有机场。
- **读回执**。`cities` 给出需求估值、目标座数和原因，`airports` 给出世界图的机场、所属城镇、位置与跑道数，城市图规划的机场还带节点编号及场界。独立城市的回执使用本图坐标。`routes` 仅列本批新增航线，`distanceKm` 按两端直线距离取整。`affectedNodes` 为同批撤销的地图。试算、无需新增和冲突都返回 `applied: false`，冲突附 `conflict`，没有写入。
- **跨图撤销**。同一批通过 `client.planHistory({ planId: command.id, direction: 'undo' })` 或 `'redo'` 操作。已生成的相交街区复用跑道、机坪和进场路。已有手改与来源不明的旧内容受保护。若有新编辑挡住撤销或重做，保留当前地图。保存和分享沿用下文的整册规则。

### 自用工程和无历史副本

```ts
const personal = await client.exportAtlas() // 保存 personal.archive，保留自己的编辑历史
const copy = await client.exportAtlas({ mode: 'share' })
if (copy.mode !== 'share') throw Error('未确认历史清理，停止分享')
// 只有 copy.archive 用于对外提供。保存到另一个文件或存储键。
```

旧调用 `{}` 等同于 `{ mode: 'personal' }`。新版客户端遇到不确认分享模式的旧工作台会拒绝返回分享包。自行使用消息协议也要校验回执，出错时不要改用普通导出。导出不会切换当前工程，也不会替你上传文件。副本保留节点编号，使用独立的图册和文档编号。载入后重新获取 `mapId` 与 `revision`。副本可以继续编辑和保存，新编辑从空历史开始。

在纯 TypeScript 接口中，`shareAtlas(manifest, nodes)` 返回独立的清单和文档。处理已有 ZIP，尤其是带底图的工程，可直接从 `src/sdk.ts` 导入 `shareWorldMapZip`，调用 `await shareWorldMapZip(file)` 得到新 Blob。该入口会按引用重新收集底图，不需要先载入画布。嵌入页面的整册加载和导出仍只接收无外部贴图的工程。

分享前请检查当前内容，隐藏图层、文字、作者信息和在用底图也在包内。副本只保留当前地图，去掉先前的规划请求、操作历史和未知扩展。各图以各自现状为准，导出不会代为执行待同步修改。详见[分享副本的数据边界](SCHEMA.md#分享副本的数据边界)。

### 整册规划、撤销和保存

```ts
// archive 为宿主已读入的 .worldmap.zip 文件。cityNodeId 为清单中的城市节点编号。
// nodeId 用于切图，mapId 用于校验操作对象，两者不能互换。
const loaded = await client.loadAtlas(archive, cityNodeId)
const batch = { mapId: loaded.mapId, plan }
const trial = await client.planCity({ ...batch, dryRun: true })
if (!trial.report) throw new Error(trial.conflict?.reason)
const result = await client.planCity({ ...batch, expectedRevision: trial.revision })
if (!result.applied) throw new Error(result.conflict?.reason)
const members = result.report!.affectedNodes!
if (members.length > 1) await client.navigateAtlas(members.at(-1)!)
const undo = await client.planHistory({ planId: plan.id, direction: 'undo' })
if (!undo.applied) throw new Error('有后续操作，请先核对编辑记录')
const redo = await client.planHistory({ planId: plan.id, direction: 'redo', expectedRevision: undo.revision })
if (!redo.applied) throw new Error('未能重做，当前工程保持不变')
const saved = await client.exportAtlas() // saved.archive 是完整工程 Blob
```

- `report.affectedNodes` 依次列出城市、受影响的上级以及有实际变化的街区。车站按最终站心和站场范围发布，铁路按实际进站折点发布，规划区使用原边界。上级地图中的点、面和路线携带 `extensions['wms.planRef']`。地理比例变化、缺失节点、编号冲突、局部改动和删除记录都会先核对。街区只接收落在本图里的变化。城市新增河道和层间连接保留在城市和对应街区，不向世界图新增河流或传送门。
- 从任一参与图调用 `planHistory` 或使用工作台撤销、重做，整批一起变动。各图必须都轮到同一笔操作。任一图有后续编辑、已换分支或版本不符时，接口返回 `applied: false`，所有地图保持原样。保留后续编辑时请停止重试，不要代替用户撤掉后续操作。撤销后再编辑参与图，会使原整批重做失效。
- **跨会话保存**。工作台等自动草稿显示保存成功，或下载完整 `.worldmap.zip`。嵌入模式不会写入工作台草稿，宿主需自行保存 `exportAtlas()` 返回的 `archive`、规划编号和参与节点编号。每次撤销或重做后再保存新版工程。重开用本次 `loadAtlas` 返回的版本号。单图 JSON、轻量同步包和图片不携带整册撤销记录。完整工程历史可能包含已删除的内容，分享前请留意。
- `loadAtlas` 的 `history` 为 `restored` 表示已恢复可用历史，不保证所选规划恰好能撤销。`empty` 表示工程没有记录，旧工程只保留原始内容。`skipped` 表示记录损坏、版本未知或与当前地图不匹配，已保留当前地图并跳过整套历史。旧版接口可能省略此字段。
- `loadAtlas` 接受不超过 128 MiB 的图册 Blob。带外部贴图资源的工程仍由工作台导入导出。切图只接收已生成节点。旧版宿主应先检查 `ready().capabilities` 中是否具有所需指令。

例如，宿主可以在不同会话分别从街区撤销、从上级地图重做。每次都把上次保存的完整文件传入下面的函数，成功后用返回的文件更新宿主存档。

```ts
async function resumePlan(file: Blob, participant: string, planId: string, direction: 'undo' | 'redo') {
  const opened = await client.loadAtlas(file, participant)
  if (opened.history !== 'restored') throw new Error('当前地图已保留，没有可恢复的历史')
  const change = await client.planHistory({ planId, direction, expectedRevision: opened.revision })
  if (!change.applied) throw new Error('这笔规划当前不能整批操作，已保留后续编辑')
  return (await client.exportAtlas()).archive
}
```

### 活地图（Living World）专属指令
| `type` | 请求载荷摘要 | 返回数据摘要 |
| :--- | :--- | :--- |
| `world:mutate` | `{ mutation: WorldMutation, summary?, era?, actor?, recordLog? }` | `{ mapId, revision, changedLayers[], affectedEntityIds[], logEntry }` |
| `timeline:snapshot` | `{ id?, label, era?, description? }` | `{ snapshotId, activeSnapshotId, snapshotCount }` |
| `timeline:switch` | `{ snapshotId }`（传 `'base'` 回到初版世界） | `{ activeSnapshotId, label, era? }` |
| `timeline:list` | `{}` | `{ activeSnapshotId, base, snapshots[], eventLogCount }` |
| `overlay:setPins` | `{ namespace, pins: TransientOverlayPin[], replace?: boolean }` | `{ namespace, count }` |
| `overlay:clear` | `{ namespace? }`（不传则清空全部临时棋子） | `{ clearedCount }` |

## 5. 地图 -> 宿主事件（Events）

| `type` | 触发时机 | 载荷摘要 |
| :--- | :--- | :--- |
| `wms:ready` | 地图就绪且安全源校验通过 | `{ protocolVersion, schemaVersion, mode, capabilities[] }` |
| `entity:click` | 用户点击城镇/势力/区域/路线/标注 | `{ layer, entityId, entity, canvasPoint, screenPoint, modifiers }` |
| `overlay:click` | 用户点击动态临时棋子（队伍/军队/任务） | `{ pin, canvasPoint, screenPoint }` |
| `canvas:click` | 用户点击地图空白处 | `{ canvasPoint, terrainInfo? }` |
| `viewport:change` | 平移或缩放结束（防抖） | `{ center, zoom, visibleBounds }` |
| `document:change` | 文档发生生成、编辑或导入变更 | `{ mapId, revision, reason, dirty, changedLayers[] }` |
| `world:mutated` | 活地图变更完成（本地或宿主驱动） | `{ mapId, revision, mutationType, summary, era?, changedLayers[], affectedEntityIds[] }` |
| `timeline:changed` | 保存新章节快照或切换时间线章节 | `{ mapId, activeSnapshotId, label, era?, snapshotCount }` |
| `wms:error` | 异步错误或校验告警 | `{ code, message, recoverable, details? }` |

## 6. 可插拔外部存储与资源适配器

应用不内建任何私有后端端点，而是通过 `src/schema/engine-contract.ts` 中冻结的 `StorageAdapter` 与 `AssetAdapter` 倒置注入：
- 默认内置纯浏览器开箱实现：`IndexedDbStorageAdapter`（多草稿自动持久化）与 `LocalFileStorageAdapter`（`.worldmap.json` / `.wms.json` 与 WorldLoom `BaseMapDocument` 双向本地导入导出）；
- 第三方站点接入自有云端或对象存储时，仅需实现 `StorageAdapter` / `AssetAdapter` 并在应用挂载点注入即可。

## 7. 独立离线 ESM 运行时与纯 Node.js Headless SDK（`v0.3.0`）

### 7.1 浏览器端 `< 250 KB` 独立离线 ESM 运行时（SillyTavern / WorldLoom）

若宿主希望零 React、零 Zod、零引擎依赖、零 iframe 直接在本地挂载 60 FPS 四层时序地图，可直接加载 `npm run build:runtime` 产出的 `dist/world-map-runtime.mjs`（`< 250 KB`）与 `dist/world-map-runtime.css`：

```html
<link rel="stylesheet" href="./dist/world-map-runtime.css" />
<div id="world-map-host" style="width: 100%; height: 540px;"></div>
<script type="module">
  import { mountWorldMap } from './dist/world-map-runtime.mjs';

  const map = mountWorldMap(document.getElementById('world-map-host'), {
    theme: 'dark',
    spoilers: false,
    baseMaps: [baseMapDocument],
    initialSnapshot: snapshotAtTick,
    callbacks: {
      onTimeCursorChange: (tick) => console.log('当前时间刻度', tick),
      onProposeDelta: (proposal) => console.log('收到编辑提案', proposal),
    },
  });
</script>
```

`RuntimeMapRenderer.render(canvas, options)` 在 `v0.3.0` 中与工作室渲染器实现核心能力对齐：
- **24× 极限缩放与城市 3 级 LOD**：支持最高 `24×`（`2400%`）缩放查看城市细部；自动按缩放档位（`< 1.25` / `1.25..3.2` / `>= 3.2`）切换街区填充、小巷与轮廓、坡屋顶/屋脊/摊位细节，并自动屏蔽大世界 `"无主荒原"` 与父级聚落圆点。
- **大世界完整要素**：原生渲染二级行省边界与标注、铜版画浮雕印章（含 `volcano` 火山）、分海拔着色等高线与示坡线、内流/外流湖泊、以及高空航线（`air_lane`）抛物线弧长在建进度切片。
- **垂直 Z 层与 14K 瓦片金字塔**：支持通过 `options.activeZLayerId` 切换 `surface` / `bathymetry` / `subterranean` / `sky` / `floor-*` 垂直图层，并通过 `options.tileBitmaps` 注入已解码的 512px 底图瓦片，大分辨率底图零白屏、零 OOM。

### 7.2 纯 Node.js Headless SDK（无 Vite / 无 CSS 插件直接导入）

`src/runtime/index.ts` 与 `src/sdk.ts` 均不包含 `.css` 副作用导入，可直接在纯 Node.js / `tsx` / CLI / 自动化测试管线中无头运行：

```bash
npx tsx -e "import('./src/sdk.ts').then(m => console.log(typeof m.generateDocument, typeof m.mountWorldMap, typeof m.RuntimeMapRenderer))"
```

完整的四层契约、防剧透规则、编辑提案与 0 费用地理简报接口详见 [docs/BRIDGE-CONTRACT.md](./BRIDGE-CONTRACT.md)，可交互实测页面见 `examples/worldloom-bridge-demo.html`。

### 7.3 按构型生成单城、地标和室内

用 `npm run build:sdk` 生成 `dist/world-map-sdk.mjs`。以下示例可在项目根目录作为 `.mjs` 运行。它按同一种子生成城市和书院，随后取出这座书院的房间。网页端的完整用法见 [城市形态图集](../examples/city-atlas.js)。

```js
import {
  normalizeCityBlueprintSpec, generateSettlementStreetMap, buildRenderScene,
  synthesizeFineUrbanBuildings, createAtlasManifest, materializeChildNode,
  serializeDocument,
} from './dist/world-map-sdk.mjs';

const seed = 'emerald-crown-108';
const cityBlueprint = normalizeCityBlueprintSpec({
  title: '河埠', settlementKind: 'city', urbanPattern: true,
  morphology: 'canal_venice', morphologySubtype: 'jiangnan_watertown',
  waterFeatureMode: 'canal_network', wallRings: 0, cityScale: 'grand_city',
  stackMode: 'single',
  tiers: [{ id: 'surface', zIndex: 0, role: 'outer', label: '城区', shortCode: '1F', radiusRatio: 1 }],
  landmarks: [{ id: 'books', tierId: 'surface', category: 'library', name: '书院', size: 'large' }],
  namedStreets: [],
});
const city = generateSettlementStreetMap({ seed, cityBlueprint, scaleKind: 'settlement' });
const scene = buildRenderScene(city);
const buildings = synthesizeFineUrbanBuildings(scene.streetLayout).buildings;
const place = scene.settlements.find(s => s.name === '书院');
if (!place) throw new Error('未找到预定地标');
const roomMap = materializeChildNode(createAtlasManifest(city), city, scene, {
  scaleKind: 'interior', title: place.name,
  anchorRef: { layer: 'settlements', entityId: place.id, position: place.position },
});
const json = serializeDocument(city, { minified: true });
console.log(buildings.length, buildRenderScene(roomMap.document).streetLayout.interiorPlan.rooms.length, json.length);
```

地标名由调用者提供。存在重名时用 `scene.streetLayout.landmarks` 中的 `entityId` 匹配父图实体。若已有图册，向 `materializeChildNode` 传入它的清单和上级地图。独立制作室内图也可以调用 `generateInteriorFloorplanDocument({ seed, title, interiorCategory: 'library' })`。图形只表达架空建筑的空间关系。

| `morphology` | 适用布局 | 可选的 `morphologySubtype` |
| --- | --- | --- |
| `organic_medieval` | 逐渐生长的旧城区 | 默认 |
| `imperial_grid` | 中轴与坊市 | 默认 |
| `river_metropolis` | 两岸街市 | 默认 |
| `crescent_harbor` | 海湾与码头 | 默认 |
| `canal_venice` | 水巷与内院 | `jiangnan_watertown`、`amsterdam_ring` |
| `haussmann_baroque` | 放射大道与林荫广场 | 默认 |
| `japanese_castletown` | 城下町 | `edo_spiral`、`kyoto_basin` |
| `soviet_mikrorayon` | 大街坊住宅 | 默认 |
| `modern_metropolis` | 现代塔楼与街墙 | `manhattan_cliff`、`riverbend_cbd`、`cellular_squares` |

- 显式传入 `urbanPattern: true` 选用上述单城布局。分支省略或使用 `default` 即可采用默认样式。需要全尺度现代交通和机场时继续使用 `cityModel: 'modern'` 的城市群流程，浮空城市保留 `cityModel: 'floating'`。旧工程按原布局读取，切换构型时应保留原件。
- 继承地形时优先使用上级地图给出的水面、道路和铁路。单独生成且没有上级约束时，港城、水城等格局会推演相应水面。已有手绘或锁定轮廓、规划地块以及标记为手改的空地保留原内容。建筑层数、屋顶和楼顶轮廓可从 `heightFloors`、`roofStyle`、`crownPoly` 读取。这些字段在旧图中可能缺省。
- 工作台的随机世界、世界书和联合重建均可选择水系。通过世界书或原图重建时，选好后需点击重建才会应用。接口用 `map:generate` 同时传入 `geography` 与 `params.hydrologyModel`。从世界地图的“选城看周边”进入区域，再点击“进入”查看城市，已有子图会直接打开。
- 用 `generateDocument(seed, { hydrologyModel: 'relief' })` 选择按地形和融雪推演水系，或用 `classic` 复现经典水系。两者均可通过 `map:generate` 的 `params.hydrologyModel` 传入。新建世界时，未指定水系的现代地图使用经典模式，其他时代使用地形模式。加载缺少字段的旧图时按经典模式解读。比较效果应固定其余参数。
- `serializeDocument` 输出当前单图。含多层地图、资源和撤销记录的工程用 `packWorldMapZip` / `unpackWorldMapZip`。批量约束生成沿用 `runAtlasPlan` 和 `runAviationPlan`。给别人看时按需使用 `shareWorldMapZip` 生成去历史的副本。
- 图集中的编辑副本通过同源编辑器窗口加载，使用 `?draft=temporary` 和 `mode: 'editor'`。临时窗口使用内存，关闭即丢弃未导出的修改。普通 `embed` 模式只提供查看操作。

### 7.4 SillyTavern 扩展

`npm run build:st-ext` 将浏览器运行时、生成模块和许可证放入 `sillytavern-extension/runtime/`。将此目录和同级的 `manifest.json`、`index.js`、`style.css` 一起打包。完整的 `npm run build` 也会执行这一步。构建不会自动安装扩展。

扩展面板提供本地演示、主题选择和地图导入。支持单张 Studio `.worldmap.json`、底图对象或 `{ baseMap, snapshot? }`，单个 JSON 文件上限为 20 MiB。完整工程 ZIP 需先在工作台打开并导出单张地图。

- 支持 `/worldmap open`、`/worldmap close`、`/worldmap focus <placeId>`、`/worldmap tick <n>` 和 `/worldmap brief`。
- 默认启用防剧透，自动地理简报默认关闭。启用后，简报会进入宿主的聊天提示词。切换聊天会清除地图与旧简报，迟到的文件读取结果也会失效。分享地图前仍要检查名称、描述等可见文字。
- 构建后运行 `npm run test:st-ext` 验证模拟宿主中的导入、命令注册、异步读取和聊天切换。真实宿主的扩展加载、其他插件兼容性及模型输入需在对应环境另行验证。

城市构型、精细建筑、水文和扩展基于 [magictest260426-ai 的 PR #1](https://github.com/Minecraft-ZB/world-map-studio/pull/1) 整合，核对的提交为 `e8100bf3d636e48e6b462e360c1c3244fe060799`。
