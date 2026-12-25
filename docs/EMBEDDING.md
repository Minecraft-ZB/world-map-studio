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
| `map:generate` | `{ seed, params? }` | `{ mapId, seed, entityCounts }` |
| `map:getDocument` | `{ format?: 'object' \| 'json' }` | `{ document }` |
| `view:focusEntity` | `{ layer, entityId, zoom?, highlight?, animate? }` | `{ focused, bounds? }` |
| `view:highlightEntities` | `{ items: Array<{ layer, entityId, style? }>, clearOthers? }` | `{ count }` |
| `view:setViewport` | `{ center?, zoom?, fitAll?, animate? }` | `{ viewport }` |
| `view:setLayers` | `{ visibility: Partial<LayerVisibility> }` | `{ visibility }` |
| `view:setTheme` | `{ themeId }` | `{ themeId }` |
| `export:snapshot` | `{ format: 'png' \| 'svg' \| 'geojson', options? }` | `{ mimeType, data, width?, height? }` |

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
