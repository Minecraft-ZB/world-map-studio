# WorldLoom / SillyTavern 双向桥接契约与离线运行时指南（BRIDGE-CONTRACT）

> 契约版本：`1.0.0` · 核心源码：`src/bridge/` & `src/runtime/` · 离线产物：`dist/world-map-runtime.mjs` + `dist/world-map-runtime.css` · 演示页：`examples/worldloom-bridge-demo.html`

本文档定义 **World Map Studio** 与外部叙事/世界观宿主（如 **SillyTavern 酒馆扩展**、**WorldLoom 世界织机**、长篇跑团/小说时间轴工具）之间的双向数据契约、四层时序增量求值规则、盲玩防剧透铁律、无框架 60 FPS 运行时 API 与 0 费用本地 AI 地理简报接口。

---

## 1. 双模式定位：独立工作台 ↔ 外部宿主无损互通

World Map Studio 同时支持两种运行形态，并共用同一套纯 TypeScript 几何与求值核心：

1. **独立地图工作台（Standalone Studio）**：面向创作者直接生成、手绘与编排世界，导出原生 `.worldmap.json`（兼容 `.wms.json`），也可一键导出标准 `BaseMapDocument`（`.worldmap.json`）供外部宿主消费；同时支持直接导入外部 `BaseMapDocument`（哪怕 `geometry: null` 也会自动合成水密 Voronoi 区域底图）继续编辑。
2. **无框架离线运行时（Embedded Runtime）**：零 React 依赖、零外部 CDN、单文件 ESM 模块 `dist/world-map-runtime.mjs` + `.wm-*` 隔离样式 `dist/world-map-runtime.css`，通过 `mountWorldMap(container, options)` 直接挂载进任意网页或 SillyTavern `[popover]` 面板中，实现 60 FPS 时间轴回放与双向联动。

---

## 2. 四层时序模型（0 份底图复制，60 FPS 增量渲染）

为避免每个故事刻度重复复制整张底图几何，地图状态被严格拆分为 **静态底图（Layer 0）+ 四层时序增量（Layer 1–4）**：

```mermaid
flowchart TB
    L0["Layer 0 · BaseMapDocument（静态基准底图）\n仅在底图或主题变更时离屏缓存 1 次"]
    L1["Layer 1 · TerrainMutation[]（地形剧变补丁）\n11 种地形操作 · 支持 revertedAtTick 时间倒退复原"]
    L2["Layer 2 · TerritoryControlDelta[] + MapFactionInfo[]（势力版图）\n5 种控制态 · 势力规模档位 · 覆灭态"]
    L3["Layer 3 · RouteDelta[]（交通与设施线路）\n8 种线路 · 6 种状态 · progress 0..1 弧长精确延伸"]
    L4["Layer 4 · MapActivityPin[]（时序活动与事件标注）\ntickLo..tickHi 区间激活 · 未绑定地点待落点清单"]

    L0 --> L1 --> L2 --> L3 --> L4
```

### Layer 0：静态基准底图（`BaseMapDocument`）

| 字段 | 类型 | 说明 |
| :--- | :--- | :--- |
| `schemaVersion` | `'1.0.0'` | 桥接契约版本号 |
| `mapId` | `string` | 地图唯一不透明标识 |
| `worldKey` | `string?` | 所属世界/位面键，缺省归为 `'main'` |
| `title` | `string` | 地图标题 |
| `originTick` | `number` | 底图基准初始刻度（如 `0`） |
| `bounds` | `{ width: number; height: number }` | 逻辑平面坐标范围（默认 `1600 × 1000`） |
| `geometry` | `unknown` | 底图几何载荷；工作室导出时内嵌 `wms-base-geometry/v1` 实现 100% 无损渲染，外部传入 `null` 或未知结构时由 `extractOrSynthesizeRegionPolygons()` 自动按 `regions` 中心合成水密 Voronoi 多边形 |
| `regions` | `BaseMapRegion[]` | 区域列表 `{ regionId, name, center: [x, y], tags? }` |
| `places` | `BaseMapPlace[]` | 聚落/地点列表 `{ placeId, name, regionId?, coord: [x, y], kind? }` |

### Layer 1：地形剧变补丁（`TerrainMutation`）

- 全部 **11 种 `op`**：`crater`（陨石坑）、`flood`（洪涝淹没）、`uplift`（地壳隆起）、`rift`（大裂谷）、`scorch`（焦土灼痕）、`ruin`（灾毁废墟）、`terraforming`（生态改造）、`biome_change`（地貌异变）、`continent_merge`（大陆拼接）、`continent_split`（裂海沉陆）、`custom_mask`（自定义蒙版）。
- 生效窗口：`tick <= targetTick`，且当设置 `revertedAtTick` 时仅在 `targetTick < revertedAtTick` 生效；时间游标倒退至 `tick` 之前或前进至 `revertedAtTick` 之后时自动无损复原。
- 目标区域 `target` 支持 `regionIds`、`polygon`、`center` + `radius` 任意组合。

### Layer 2：势力版图与控制态（`TerritoryControlDelta` + `MapFactionInfo`）

- 全部 **5 种 `controlKind`**：
  - `sovereign`：主权实控（柔和实色填充与清晰国界）
  - `occupied`：军事占领（斜线网格阴影）
  - `contested`：交战争夺中（双色交替斜纹，配合 `contestedByOrgIds` 列出争夺方）
  - `vassal`：附庸领地（虚线内框）
  - `influence`：影响圈（半透明外晕）
- `orgId: null` 表示恢复为无主荒地。
- `MapFactionInfo` 携带 `orgId`、`name`、`color?`、`scaleTier?`（`'nascent' | 'local' | 'regional' | 'continental' | 'transcendent'`）、`scaleWeight?`、`dissolved?`（已覆灭势力自动灰化撤除）与 `territoryIds?`（作为未出现增量记录时的基准领土兜底）。

### Layer 3：交通与设施线路（`RouteDelta`）

- 全部 **8 种 `kind`**：`railway`、`road`、`sea_lane`、`air_lane`、`portal`、`barrier`、`cross_world_bridge`、`custom`。
- 全部 **6 种 `status`**：`planned`（规划中）、`building`（修建中）、`active`（畅通）、`damaged`（受损）、`destroyed`（已损毁）、`abandoned`（已废弃）。
- **弧长精确裁剪（`slicePolylineByArcLength`）**：当 `status === 'building'` 且 `progress` 在 `[0, 1)` 时，求值器按累积欧氏弧长精确切出已修通段 `builtPolyline` 与未完工规划段 `plannedPolyline`，拖动时间轴滑块时可实时看到铁路沿线平滑延伸。
- **多世界隔离与跨界通道**：按 `worldKey` 隔离渲染，同时 `kind === 'cross_world_bridge'` 或途径点涉及当前 `activeWorldKey` 的线路自动保持跨界可见。

### Layer 4：时序活动标注与待落点清单（`MapActivityPin`）

- 全部 **6 种 `kind`**：`event`、`battle`、`catastrophe`、`person`、`rumor`、`portal_event`。
- 生效窗口：`pin.tickLo <= targetTick && targetTick <= pin.tickHi`。
- 坐标解析优先级：`pin.coord` → `bindings.placeBindings[pin.placeId]` → `baseMap.places` → `baseMap.regions`。
- 若某条活动标注引用了尚未落点坐标的 `placeId`，求值器会自动将其归入 `evaluated.unboundPlaces`（并可合并宿主回调 `onRequestUnboundPlaces()`），供用户在地图上点选落点。

---

## 3. 不透明字符串 ID 铁律（Opaque ID Invariant）

所有实体与作用域标识符（`mapId`、`worldKey`、`regionId`、`placeId`、`orgId`、`routeId`、`pinId`、`entityId`、`branchId`、`occurrenceId`、`packEventId`）均为**严格不透明字符串**：

1. 允许包含任意常见分隔符与 Unicode（如 `w_worldA::org_iron`、`route::trans_rail/01`、`zone/a.b:c`）。
2. **严禁**按 `::`、`:`、`/`、`.`、`-` 等分隔符 `split` 推断业务语义，**严禁**强转为数字。
3. **严禁**将不透明 ID 未经转义直接拼入 DOM CSS 选择器字符串。
4. 运行时校验函数 `isOpaqueIdValid()` 拒绝空串/纯空白、控制字符、超过 512 字符的超长串及原型链保留键（`__proto__`、`constructor`、`prototype`）。

---

## 4. 盲玩防剧透铁律（Anti-Spoiler Hard Gate）

当 `spoilers === false`（盲玩模式，默认推荐）时，所有求值、画布绘制、悬浮提示（Tooltip）、搜索过滤、待落点列表及 0 费用 AI 地理简报都**必须先经过 `filterSnapshotForSpoilers(snapshot, targetTick, spoilers)`**：

| 条件 | 盲玩模式（`spoilers: false`） | 上帝视角（`spoilers: true`） |
| :--- | :--- | :--- |
| 未来刻度条目（`tick > targetTick` 或 `tickLo > targetTick`） | **严格剔除，0 泄露** | 允许查看 |
| 机密/受限条目（`visibility: 'secret' \| 'restricted'`）且 `playerVisible !== true` | **严格剔除，0 泄露** | 允许查看 |
| 已对玩家公开的受限条目（`playerVisible === true` 且 `tick <= targetTick`） | 正常放行显示 | 正常放行显示 |
| 已回滚地形剧变（`revertedAtTick <= targetTick`） | 视为失效不显示 | 视为失效不显示 |
| 未来回滚时间戳（`revertedAtTick > targetTick`） | 剥离该元数据，避免剧透“未来会复原” | 保留元数据 |

---

## 5. 绑定表与编辑提案（单向数据流，不篡改宿主账本）

地图运行时**绝不私自修改静态底图或外部状态账本**。在非只读模式（`readonly: false`）下，所有编辑动作通过 `callbacks.onProposeDelta(proposal)` 抛出标准 `MapEditorProposal` 提案，由宿主按确定性规则写入账本后再回推新快照：

| `proposal.kind` | 触发场景 | 关键载荷 |
| :--- | :--- | :--- |
| `'terrain_mutation'` | 地图上新增地形剧变补丁 | `{ tick, worldKey?, mutation, reason? }` |
| `'territory_control'` | 改划某区域归属势力与控制态 | `{ tick, worldKey?, delta, reason? }` |
| `'route_change'` | 修筑、改线或炸断铁路/道路/航线 | `{ tick, worldKey?, route, reason? }` |
| `'bind_place'` | 选中待落点列表项并点击地图钉坐标 | `{ placeId, coord, regionId?, worldKey?, label?, kindHint?, reason? }` |

---

## 6. 无框架运行时 API：`mountWorldMap()` 与 `WorldMapController`

```ts
import {
  mountWorldMap,
  type MountWorldMapOptions,
  type WorldMapController,
} from './dist/world-map-runtime.mjs';
```

### 6.1 `MountWorldMapOptions`

```ts
interface MountWorldMapOptions {
  theme: 'dark' | 'light';
  locale?: 'zh' | 'en';
  readonly?: boolean;
  spoilers?: boolean;
  baseMaps: BaseMapDocument[];
  bindings?: MapBindingTable;
  callbacks?: WorldMapCallbacks;
  initialSnapshot?: WorldMapSnapshotAtTick;
}
```

### 6.2 `WorldMapController` 方法清单

| 方法 | 说明 |
| :--- | :--- |
| `setSnapshot(snapshot)` | 推送完整 `WorldMapSnapshotAtTick` 并重绘增量层（Layer 1–4），不重建静态底图缓存 |
| `setTimeCursor(tick, opts?)` | 60 FPS 切换当前时间游标；宿主外部时钟驱动时务必传 **`{ silent: true }`**，防止与 `onTimeCursorChange` 形成死循环 |
| `focusTarget(target)` | 平滑聚焦到指定 `placeId` / `regionId` / `orgId` / `entityId` / `routeId` / `pinId`（支持跨 `worldKey` 自动切世界） |
| `setHighlightEntities(entityIds)` | 高亮指定不透明实体列表（如与外部人物/组织时间轴联动高亮） |
| `setTheme('dark' \| 'light')` | 切换暗/亮双主题（同步更新 `data-wm-theme` 与底图画风） |
| `setLayerVisibility(mask)` | 按需开关 `terrain`、`terrainMutations`、`territories`、`routes`、`places`、`pins`、`labels`、`grid`、`decorations` |
| `setActiveWorld?.(worldKey)` | 切换多世界基准底图（仅在提供多份 `baseMaps` 时生效） |
| `setBindings?.(bindings)` | 热更新 `MapBindingTable`（`placeBindings` / `orgBindings`） |
| `resize()` | 主动重测容器尺寸（内部已自动挂载 `ResizeObserver`） |
| `describeLocationAtTick(tick, query)` | 0 费用本地生成该时刻、该位置的 1–3 句地理局势简报 |
| `getState?.()` | 读取当前游标、主题、世界键、图层掩码与防剧透开关快照 |
| `destroy()` | **强制卸载清理**：断开 `ResizeObserver`、取消 `requestAnimationFrame`、解绑全部 DOM/Window 监听、释放 Canvas 内存并清空子节点；重复调用幂等安全 |

### 6.3 宿主回调（`WorldMapCallbacks`）

- `onTimeCursorChange?: (tick: number) => void`
- `onSelectPin?: (pin: MapActivityPin) => void`
- `onSelectOrg?: (orgId: string, faction?: MapFactionInfo) => void`
- `onSelectRegion?: (regionId: string, worldKey?: string) => void`
- `onSelectRoute?: (routeId: string, route?: RouteDelta) => void`
- `onProposeDelta?: (proposal: MapEditorProposal) => void`
- `onRequestUnboundPlaces?: () => UnboundPlaceItem[] | Promise<UnboundPlaceItem[]>`

### 6.4 SillyTavern / 宿主页安全与样式隔离规范

1. **零原生弹窗**：全仓通过 ESLint 与卫生脚本严禁调用原生 `alert()` / `confirm()` / `prompt()`，全部交互使用内置 `.wm-*` 浮层，兼容 SillyTavern `[popover]` Top Layer。
2. **样式隔离**：运行时样式统一采用 `.wm-*` 前缀与 `--wm-*` CSS 变量，支持 `data-wm-theme="dark" | "light"`，绝不覆盖宿主全局样式。
3. **窄屏零溢出**：自 `320px` 极窄手机屏至 `1440px+` 桌面宽屏均保持零横向溢出。
4. **生命周期清理**：酒馆切换聊天或关闭地图面板时务必调用 `controller.destroy()`，防止监听器与位图缓存泄漏。

---

## 7. 0 费用纯本地 AI 地理简报（`describeLocationAtTick`）

`describeLocationAtTick(baseMaps, snapshot, tick, query, options?)`（亦可直接经 `controller.describeLocationAtTick(tick, query)` 调用）是 100% 本地纯 TypeScript 函数，**零网络请求、零模型 Token 费用**，可直接注入 SillyTavern 世界书或角色提示词上下文。

- 查询方式 `WorldMapLocationQuery`：支持按 `placeId`、`regionId` 或 `coord: [x, y]` + `radius`（默认 `180` 逻辑单位）与可选 `worldKey` 查询。
- 输出内容（1–3 句精炼纯文本，默认中文 `zh`，支持 `en`）：
  1. 时间标签（若有 `clockLabel`）、地点/区域名与当前势力归属及控制态（实控 / 占领 / 争夺中含争夺方 / 附庸 / 影响圈 / 无主荒地，已覆灭势力明确标注）；
  2. 周边生效中的地形剧变（如陨石坑、洪涝淹没、裂海沉陆等）；
  3. 途经或邻近的铁路/道路/航线/传送门状态与修建进度；
  4. 当前正在发生的高优先级事件、战役或灾变。
- 在独立工作台中：点击任意城镇、势力或地理区域后，在右侧属性抽屉底部展开 **「AI 地理局势简报（0 费用本地生成）」** 即可即时预览并一键复制。

---

## 8. 离线 ESM 最小接入示例

将构建产物 `dist/world-map-runtime.mjs` 与 `dist/world-map-runtime.css` 同宿主静态资源一起部署（零外部 CDN）：

```html
<link rel="stylesheet" href="./dist/world-map-runtime.css" />
<div id="worldloom-map" style="width: 100%; height: 520px; border-radius: 12px;"></div>

<script type="module">
  import { mountWorldMap } from './dist/world-map-runtime.mjs';

  const container = document.getElementById('worldloom-map');
  const controller = mountWorldMap(container, {
    theme: 'dark',
    locale: 'zh',
    readonly: false,
    spoilers: false,
    baseMaps: [baseMapDocument],
    initialSnapshot: snapshotAtTick,
    callbacks: {
      onTimeCursorChange: (tick) => {
        // 同步回宿主外部时间轴
        syncHostClock(tick);
      },
      onProposeDelta: (proposal) => {
        // 宿主按确定性账本接纳提案后，再通过 setSnapshot / setBindings 回推
        applyProposalToHostLedger(proposal);
      },
    },
  });

  // 宿主时间轴驱动地图（务必传 silent: true 避免循环回调）
  controller.setTimeCursor(7200, { silent: true });

  // 0 费用生成可注入提示词的中文地理局势简报
  const briefing = controller.describeLocationAtTick(7200, { placeId: 'stl_crown' });
  console.log(briefing);

  // 宿主卸载或切换聊天时释放全部资源
  // controller.destroy();
</script>
```

完整的交互式多世界双向对接实测页见 `examples/worldloom-bridge-demo.html`（涵盖 60 FPS 时间轴滑块、铁轨实时延伸、地形剧变回滚、盲玩防剧透开关、待落点一键落点与提案账本回推）。

---

## 9. 双模式文档互转 API（`src/bridge/converter.ts`）

| 函数 | 用途 |
| :--- | :--- |
| `mapDocumentToBaseMap(doc, scene?, options?)` | 将工作室 `MapDocumentV1` 打包为标准 `BaseMapDocument`（内嵌 `wms-base-geometry/v1` 实现无损回导） |
| `baseMapToMapDocument(baseMap, options?)` | 将任意 `BaseMapDocument` 还原或合成为可编辑 `MapDocumentV1`（兼容外部 `geometry: null` 底图） |
| `extractOrSynthesizeRegionPolygons(baseMap)` | 读取内嵌区域多边形或按区域中心合成水密 Voronoi 多边形 |
| `mapDocumentToSnapshotAtTick(doc, scene?, options?)` | 将独立工作台当前文档、时间线快照与演进日志转换为完整 `WorldMapSnapshotAtTick` |
