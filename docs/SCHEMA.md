# 活地图文档 Schema 与 WorldMutation 协议（SCHEMA）

> Schema 格式：`world-map-studio/document` · 文档版本：`1.0.0`（软件版本 `v0.3.0`） · 静态 JSON Schema：`schemas/map-document.v1.schema.json` · 推荐文件后缀：`.worldmap.json`（完全兼容 `.wms.json` / `.json`）

> 若需对接 SillyTavern / WorldLoom（世界织机）的四层时序模型（`BaseMapDocument` + `WorldMapSnapshotAtTick`），请同步参阅 [docs/BRIDGE-CONTRACT.md](./BRIDGE-CONTRACT.md)。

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
