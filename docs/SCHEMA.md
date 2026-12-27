# 活地图文档 Schema 与 WorldMutation 协议（SCHEMA）

- 新生成的城市和有对应来源记录的街区携带 `wms.layoutSource.version = 1`。没有该记录、图册缺失有效的历史基准或标有 `bindings.legacy` 时，已有街道、地块和设施按来源不明处理。新工程自动命名的支路保存 `generatedName` 原值。改名后即使没有附加手改标记，也不再允许规划切掉这条路。
- 整册规划成功的 `report.affectedNodes` 记录这一批实际改动的地图编号。区域图和世界图的 `annotations` 存车站点与占地、规划区面，`routes` 存道路与轨道折线。各对象的 `extensions['wms.planRef']` 保存 `city`（来源城市节点）、`batch`、`item`、`kind` 和 `layerId`。通过直属父图的坐标变换逐级换算。区分同一位置的地面与浮空对象时，要读取所在图层。新增街区从最新城市裁切。已有街区按前后两次裁切的差异更新，另存的局部编辑和删除记录继续保留。
- 现代城市的 `StreetSegment.railService` 用 `intercity` 表示上级城际线路或指定铁路，`commuter` 表示穿城市域线，`metro` 表示地下轨道，`tram` 表示有轨电车。生成线路用 `serviceCode` 区分 S、M、T 和编号。车站坐标存入 `stops`，共享车站存入 `transfers`，裁切时两者一起换算。电车的 `hostStreetId` 指向所依附的城市道路。普通线路相交不自动视为换乘。

> Schema 格式：`world-map-studio/document` · 文档版本：`1.0.0`（软件版本 `v0.3.0`） · 静态 JSON Schema：`schemas/map-document.v1.schema.json` · 推荐文件后缀：`.worldmap.json`（完全兼容 `.wms.json` / `.json`）

> 若需对接 SillyTavern / WorldLoom（世界织机）的四层时序模型（`BaseMapDocument` + `WorldMapSnapshotAtTick`），请同步参阅 [docs/BRIDGE-CONTRACT.md](./BRIDGE-CONTRACT.md)。

### 分享副本的数据边界

分享沿用原工程格式，生成新的 `atlasId` 和各图的 `meta.id`，保留图册内部的节点编号和空间对应关系。图册仅包含从根图可达、已经生成且挂靠对象仍存在的地图。已移除城镇挂靠的缓存图和未生成的占位节点不打包。旧工程无需迁移。没有历史的旧文件以现有图层为准。

- 副本没有 `wms.undoHistory`。每张图的 `timeline.base` 从当前图层和地形修改重建，旧章节、事件日志和重做栈均不带入。保留现有规划设施的编号、几何和保护标记，移除原始请求、生成蓝图和旧世界书重建材料。未知扩展不随副本转存，依赖插件的功能可能受影响。
- 各层保留当前显示的水系与道路，删除前的坐标、分段删除记录、旧同步基线和废弃桥段几何不保留。区域与街区用现有内容建立新同步起点。程序生成的世界河流有删改时，`wms.channelEdits.live` 正向列出现存编号。编辑前已在其他地图独立保留的内容仍属当前内容，需先完成期望的同步。
- 底图按当前引用保留原件，清除未使用资源、预览和瓦片缓存。文件仍包含当前的名称、注释、作者、种子、隐藏层与在用图片本身，可能包含图片内嵌信息。分享清理只处理本软件存储的工程历史，不负责匿名化或擦除其他已保存文件。

### 现代机场

城市布局的可选 `airports` 数组保存场界、跑道、滑行道、机坪、机位、机库、航站楼和进场环路。坐标均使用本图单位。`planId` 标识规划设施，`accessId` 指向进场道路。`runways` 为一到四条平行跑道的实际多边形，`runway` 保留第一条以兼容旧工程。旧布局无 `runways` 时读取 `[runway]`。多跑道机场以 `accessTunnel` 记录外部进场路与中央航站楼间的下穿段。

世界与区域图中，城市机场是带 `wms.planRef.kind = 'airport'` 的标注，保留场界、城市图编号和跑道数。区域机场沿用 `kind: 'airport'` 的聚落，新图在 `wms.airService` 中记录服务城镇和推演跑道数。两类编号都可作为城际 `air_lane` 的 `fromId`、`toId`。带 `wms.planRef.kind = 'air_lane'` 的航线直接使用现有 `waypoints`，区域裁剪后也不再抬弧。旧空艇与浮空城航路沿用原来的渲染规则。详见[民航规划接口](EMBEDDING.md#多城市机场和城际航线)。

### 工程内的编辑历史

完整工程和工作台本地草稿在图册清单 `manifest.extensions['wms.undoHistory']` 写入可选的 `{ version: 1, payload, check }`。单张地图的文档版本保持不变。没有记录的旧工程直接使用现有地图，不从站名、规划编号或演进日志推断旧状态。

- `payload` 是 JSON 字符串。`atlas` 和 `root` 指明所属图册及根节点。`sheets` 按节点保存父节点、当前可编辑内容的校验值和两条操作序列 `undo`、`redo`。每条都按最近一步在前排列，每张图合计最多保留 50 步。
- `delta` 表示与相邻状态相比要恢复的内容，片段可以是文本或前一份文本的 `[起点, 长度]`。扩展单独记录在 `changes`，没有变化的布局复用原值。章节、事件日志和资产由当前工程提供，浏览时的缩放和平移不决定一笔规划能否撤销。
- 同一笔跨图操作通过 `link` 引用同一条 `links` 记录。即使两笔操作的 `planId` 相同，也分别核对。在任一图超出历史深度或产生新分支后，保存时去掉其他图上已无法成组执行的记录及该方向上更远的操作。
- 重开时检查清单、参与图、父子关系、当前内容和每步恢复结果。历史不一致则保留当前地图，整套跳过。校验值用于发现意外变化，不能证明文件的来源。清单最大 20 MiB，展开的历史文本和变动扩展累计上限为 268,435,456 个 UTF-16 代码单元。超限会报告保存失败，请保留上次成功的工程。
- 完整文件可能保留之前删掉的内容。轻量分享不携带整册历史。接口行为和保存示例见[整册规划、撤销和保存](EMBEDDING.md#整册规划撤销和保存)。

## 1. 设计原则

1. **文档即契约（四段式混合模型）**：
   - `generator`：确定性 Seed 与核心参数（重建底图网格与基础高度场）；
   - `overrides`：稀疏单元格覆盖（用户地形刷/政区刷或 `WorldMutation` 产生的增量）；
   - `layers`：物化后的语义矢量层（`regions` / `realms` / `settlements` / `routes` / `annotations`），外部项目不运行引擎也能直接消费坐标、边界与状态；
   - `timeline`：活地图时间线（初版底图 `base` + 章节快照 `snapshots` + 演进日志 `eventLog`）。
2. **坐标系约定**：
   - 逻辑二维笛卡尔平面，默认 `width: 1600, height: 1000`，左上角 `(0, 0)`，`+x` 向右、`+y` 向下；
   - 与 Canvas 2D 和 SVG 原生一致，仅在导出 RFC 7946 GeoJSON 时按 `coordinateSystem.geoProjection.bounds` 做线性映射与 Y 轴翻转。
3. **第三方扩展无损透传（`extensions`）**：
   - 文档根部、实体与快照均支持 `extensions`，键名必须符合反向域名命名空间（正则 `^[a-z0-9-]+(\.[a-z0-9-]+)+$`，例如 `"example.lorebook"`），并在文档根部 `extensionsUsed` 中列出。
   - 核心应用与校验器保证**对未识别命名空间原样无损保留**，避免与外部角色卡、百科或游戏系统耦合。

## 2. `MapDocumentV1` 顶层结构

| 字段 | 类型 | 说明 |
| :--- | :--- | :--- |
| `$schema` | `string` (可选) | 指向公开 JSON Schema URI |
| `format` | `"world-map-studio/document"` | 固定文档格式标识 |
| `schemaVersion` | `string` (SemVer) | 当前为 `"1.0.0"` |
| `meta` | `MapMeta` | 地图 ID、标题、简介、作者、标签、协议、时间戳与创建应用版本 |
| `coordinateSystem` | `CoordinateSystem` | 逻辑宽高（默认 `1600×1000`）、比例尺、GeoJSON 投影预设与经纬边界 |
| `generator` | `GeneratorConfig` | `engine: "wms-core"`、`engineVersion`、`seed` 与生成参数 `params` |
| `overrides` | `MapOverrides` | `format: "engine-delta/v1"`、`cells`（稀疏地形/地貌覆写）与 `realmCells`（稀疏势力归属覆写） |
| `view` | `ViewState` | 当前主题（`themeId`）、11 基础图层 + 5 可选图层显隐（`layerVisibility`）、视口（`viewport`）、当前垂直 Z 层（`activeZLayerId`）与底图金字塔（`backdrop`） |
| `layers` | `MapLayers` | `regions`、`realms`、`provinces?`、`settlements`、`routes`、`annotations` 实体数组 |
| `zLayers` | `ZLayer[]` (可选) | 垂直多层定义（`surface` / `bathymetry` / `subterranean` / `sky` / `floor-*`）及其专属路线、城镇与标注 |
| `timeline` | `WorldTimeline` | `base` 初版快照、`snapshots[]` 章节快照、`activeSnapshotId` 与 `eventLog[]` |
| `assets` | `Record<string, AssetRecord>` | 声明式资源索引（图徽/缩略图元数据） |
| `extensionsUsed` | `string[]` | 使用到的反向域名扩展命名空间清单 |
| `extensions` | `ExtensionMap` | 文档级第三方扩展载荷 |

## 3. 活地图实体与 `v0.3.0` 扩展字段约定

- **城市（`SettlementEntity`）**：
  - `kind`：`'capital' | 'city' | 'town' | 'village' | 'fortress' | 'port' | 'airport' | 'ruin' | 'landmark'`
  - `status`：`'thriving'`（繁荣）| `'building'`（建设中）| `'damaged'`（受损）| `'ruined'`（废墟）
- **交通网（`RouteEntity`）**：
  - `kind`：`'road'`（公路）| `'railway'`（铁路）| `'sea_lane'`（航线）| `'air_lane'`（高空航线）
  - `status`：`'active'`（开通）| `'building'`（建设中）| `'disrupted'`（中断/损毁）
  - `progress?: number`（`v0.3.0` 新增，范围 `0..1`）：用于 `status === 'building'` 的精确弧长进度切片；对 `air_lane` 会先抬升完整抛物线高空航道再按弧长切片，保证在建端点悬停在真实航道高度而绝不垂直下坠到地面弦线。
- **势力与行省（`RealmEntity` / `ProvinceEntity`）**：
  - `RealmEntity.type`：`'empire' | 'kingdom' | 'republic' | 'federation' | 'city_state' | 'guild' | 'order' | 'tribal' | 'unclaimed'`
  - `RealmEntity.geometry` / `ProvinceEntity.polygons`：物化的 `Polygon` / `MultiPolygon` 边界，随领土划转同步更新（行省在中高缩放层渲染二级虚线边界与微透色阶）。
- **水文湖泊与城廓微地形（`RenderScene` 运行时契约 `v0.3.0`）**：
  - `RenderedCoastline.hydrologyType?: 'exorheic' | 'endorheic_salt'` 与 `outletRiverId?: string`：区分外流淡水湖（带唯一外泄河流 ID）与内流咸水终末湖。
  - `StreetBlockZone.microElevationMeters?: number`：记录城市街区在底层微地形中的海拔米数，驱动权贵高地与低洼贫民区等 6 类城廓分区及建筑形态。
  - `WmsBaseMapGeometry.runtimeScene?: WmsRuntimeSceneSnapshot`：`mapDocumentToBaseMap()` 预烘焙的纯 JSON 场景快照（海岸线、湖泊、河流、彩色等高线与示坡线、铜版画浮雕印章含火山、行省、垂直 Z 层、城市街道与底图金字塔），供 `< 250 KB` 离线运行时零引擎直出渲染。

### 城市规划扩展

`extensions['wms.cityPlans'].batches` 依序保存已应用批次的 `{ plan, report }`。试算和冲突不产生记录。城市布局仍保存在 `wms.streetLayout`，多层布局保存在 `wms.streetLayoutsByLayer`。生成的街道、地块和站场用 `planId` 标记归属，街道、地块及建筑可用 `manual` 或 `locked` 保护。缺少规划扩展的工程可继续读取。宿主接入见 [城市规划指令](./EMBEDDING.md#在已有城市上指定地点线路和用地)，输入限制见 [cityPlan.ts](../src/schema/cityPlan.ts)。

## 4. 统一活地图变更指令（`WorldMutation`）

所有本地交互与外部脚本/网页驱动的世界演变均使用以下判别联合类型：

| `type` | 能力说明 | 关键字段 |
| :--- | :--- | :--- |
| `terrain:modify` | 抬升/下沉/设定海拔或地貌，重算海岸线与河流 | `mode` (`raise`\|`lower`\|`set_elevation`\|`set_biome`), `center`+`radius` 或 `cellIds`, `delta`/`elevation`/`biome` |
| `settlement:create` | 新建城市/据点 | `settlement` (`name`, `kind`, `position`, 可选 `status`, `realmId`, `importance`) |
| `settlement:update` | 改名、升降级、改繁荣/战损状态、易主、搬迁 | `id`, `patch` |
| `settlement:remove` | 移除城市（可选联动清理相连路线） | `id`, `removeConnectedRoutes?` |
| `route:create` | 新建公路/铁路/航线（支持 `autoPath` 自动寻路） | `route` (`name`, `kind`, `status`, `fromId`, `toId`, `waypoints?`, `autoPath?`) |
| `route:update` | 改线、升级为铁路、切换建设中/中断状态 | `id`, `patch` |
| `route:remove` | 拆除路线 | `id` |
| `realm:create` | 新增组织/国家势力 | `realm` (`name`, `type`, `color`, `labelAnchor`, 可选初始领土种子) |
| `realm:update` | 势力改名、改色、换首都、改政体 | `id`, `patch` |
| `realm:merge` | 合并势力（转移领土与下属城市） | `sourceRealmId`, `targetRealmId`, `newName?`, `newColor?` |
| `realm:remove` | 解散势力（可指定接管方或变无主地） | `id`, `reassignToRealmId?` |
| `territory:transfer` | 按圆域/格子列表/多边形划转领土并重算国界 | `targetRealmId`, `fromRealmId?`, `center`+`radius` / `cellIds` / `polygon`, `updateSettlements?` |
| `region:upsert` / `region:remove` | 新增、更新或删除地理区域标注 | `region` / `id` |
| `annotation:upsert` / `annotation:remove` | 新增、更新或删除自定义图钉与批注 | `annotation` / `id` |
| `meta:update` | 更新地图标题、简介、标签与版权声明 | `patch` |
| `world:batch` | 批量原子演进（单条日志/单步撤销） | `mutations[]`, `summary?`, `era?` |

## 5. 动态临时棋子（`TransientOverlayPin`）

临时棋子（主角队伍、行军部队、任务目标、战报警报）**不写入 `MapDocumentV1`**，按 `namespace` 分组管理：

```json
{
  "id": "pin_expedition_01",
  "namespace": "story.party",
  "kind": "party",
  "label": "北境先遣队",
  "position": [742, 388],
  "color": "#d97706",
  "pulse": true,
  "path": [[715, 355], [742, 388], [810, 430]]
}
```

## 6. 校验、安全清洗与 SemVer 兼容策略

1. **原型链污染防护**：在 JSON 解析与校验前，深度剥离所有 `__proto__`、`constructor`、`prototype` 危险键。
2. **SemVer 门禁**：
   - 主版本高于当前支持版本（如 `2.0.0` > `1.x`）：直接拒绝加载并给出可读中文错误，绝不静默降级或覆盖保存；
   - 次版本高于当前支持版本（如 `1.3.0` > `1.0.0`）：允许兼容打开，返回非阻断告警并完整透传未知扩展字段；
   - 同主次版本（`1.0.x`）：无告警正常加载。
3. **无损往返规范化**：`canonicalizeDocument()` 对对象键与实体列表执行稳定排序，确保 `canonicalize(import(export(doc))) === canonicalize(doc)`，对 Git 差异审阅友好。

## 7. RFC 7946 GeoJSON 映射

`exportToGeoJSON(doc, options)` 将逻辑平面坐标线性映射到经纬度：
- `mercator-friendly`（默认）：`[-60, -36, 60, 36]`，避免拖入 Web Mercator 地图工具时两极严重拉伸；
- `full-world`：`[-180, -85, 180, 85]`；
- 变换公式：`lon = west + (x / width) * (east - west)`，`lat = north - (y / height) * (north - south)`（翻转 Y 轴）；
- 自动保证闭环首尾闭合、外环逆时针（CCW）/内孔顺时针（CW）右手法则，并在 `FeatureCollection` 顶层输出 `bbox`。

## 8. `.worldmap.json` 与 `BaseMapDocument` 双向文件兼容

独立工作台的文件适配器（`LocalFileStorageAdapter`）同时支持两种 JSON 载荷：

1. **原生无损工程文件（`MapDocumentV1`）**：默认导出为 `.worldmap.json`（同时无缝导入历史 `.wms.json` 与 `.json`），包含完整程序化配方、稀疏增量、矢量层、时间线快照与 `extensions`。
2. **WorldLoom 基准底图（`BaseMapDocument`，v1.0.0）**：
   - 通过 `mapDocumentToBaseMap()` 导出 `.worldmap.json` 基准底图，打包稳定不透明字符串 `regionId` / `placeId` 及内嵌 `wms-base-geometry/v1` 完整几何；
   - 导入时自动识别 `BaseMapDocument`，并通过 `baseMapToMapDocument()` 转为可编辑 `MapDocumentV1`（内嵌工作室几何时 100% 无损还原；外部 `geometry: null` 底图时自动基于区域中心合成水密 Voronoi 区域与可编辑地形）。
