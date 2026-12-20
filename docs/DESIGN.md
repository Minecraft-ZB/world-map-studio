# World Map Studio 总设计案（DESIGN）

> 文档定位：权威单总案 · 版本：v1.1（Living World + WorldLoom 双向桥接版） · 最后更新：2026-12-20

## 1. 产品愿景与核心升级：从静态制图到「活地图（Living World）」

传统架空地图生成器往往止步于“生成一张好看的静态图片”。但在长篇小说连载、TRPG 跑团战役、策略网页游戏或世界观百科维护中，世界本身是持续演化的：港口会在战火中沦为废墟，王国会并吞邻邦、重划国界，跨海大桥与蒸汽铁路会在第二纪元贯通，主角小队与远征军团则会在同一张地图上不断迁徙。

**World Map Studio** 的核心定位是 **「开源、零后端、可嵌入的活地图工作台」**：
1. **第一眼高颜值出图**：默认 `1600 × 1000` 逻辑坐标系下的 Voronoi 多边形大陆拓扑，配合外轮廓边界追踪与 Chaikin 平滑，开箱即出羊皮纸奇幻手绘质感，并支持一键热切换「现代地图册地形」与「深色战术政区」两套互补画风。
2. **混合双轨文档与双向桥接契约**：
   - 独立工作室采用「确定性配方（`generator`）+ 稀疏地形/政区增量（`overrides`）+ 物化语义矢量层（`layers`）+ 演进时间线（`timeline`）」四段式 JSON 模型（`.worldmap.json` / `.wms.json`），外部项目无需运行地图生成算法即可直接消费全部城镇坐标、交通网、政区边界与自定义 `extensions`。
   - 同时原生内置 **WorldLoom / SillyTavern 四层时序双向桥接协议**（`BaseMapDocument` + `WorldMapSnapshotAtTick`，详见 `docs/BRIDGE-CONTRACT.md`）：静态底图离屏缓存一次，时间轴滑块以 60 FPS 只重绘地形剧变、势力版图、交通延伸与活动标注四个增量层；强制执行盲玩防剧透门卫，并提供 0 费用纯本地 AI 地理局势简报（`describeLocationAtTick`）。
3. **统一活地图演进指令（`WorldMutation`）**：无论是用户在画布上用笔刷和表单操作，还是外部网站/故事/游戏经 `iframe + postMessage` 下发事件，都归约到同一套强类型 `WorldMutation` 契约：
   - 地形抬升/下沉/改地貌（触发海岸线与水系重算）；
   - 城市新建/改名/升降级/切换繁荣·建设中·受损·废墟状态/易主/移除；
   - 公路（`road`）、铁路（`railway`）与航线（`sea_lane`）的新建、寻路、改线与状态切换（`active` / `building` / `disrupted`）；
   - 势力新增、改名改色、合并、区域划转领土并自动重算国界线。
4. **临时覆盖层与时间线快照分离**：
   - 瞬时棋子（`TransientOverlayPin`：主角队伍、军队、任务标记）完全独立于地图文档存储，高频移动零污染；
   - 永久性世界演变记录在 `timeline`（初版底图 `base` + 章节快照 `snapshots` + 演进事件日志 `eventLog`），支持保存新章节并一键切换历史版本或回溯初版。

## 2. 架构分层与技术栈决策

### 2.1 技术栈
- **构建与前端栈**：`Vite + TypeScript (strict) + React 19 + Tailwind CSS v4 + Vitest`。
- **精简运行时白名单**：`react`、`react-dom`、`lucide-react`、`delaunator`、`zod`。严禁引入重型 WebGL/3D 引擎、地球 GIS 库（Leaflet/Mapbox）或任何私有后端 SDK。
- **离线安全红线**：零外部被墙 CDN 字体依赖，构建产物 `dist/`（`base: './'`）可部署到任意静态托管平台或本地离线打开。

### 2.2 严格分层边界（核心层零 React 依赖）

```mermaid
flowchart TD
    Schema["src/schema (纯 TS, Headless)\nMapDocumentV1 · WorldMutation · Zod · GeoJSON"]
    Engine["src/engine (纯 TS, Headless)\nPRNG · 6阶段Voronoi管线 · 活地图演进 · HitTest"]
    Bridge["src/bridge (纯 TS, Headless)\nWorldLoom四层契约 · 防剧透 · 求值器 · 0费用简报 · 互转器"]
    Themes["src/themes (纯 TS)\n3套全Token主题"]
    Renderer["src/renderer (纯 TS)\nCanvas 2D + SVG覆盖层 + PNG/SVG导出"]
    Runtime["src/runtime (纯 TS, 零React)\n60FPS增量渲染 · mountWorldMap() · .wm-*样式"]
    Integration["src/integration (纯 TS)\nURL模式 · postMessage v1 · Embed SDK"]
    Adapters["src/adapters (纯 TS)\nStorageAdapter · AssetAdapter · .worldmap.json/BaseMap兼容"]
    State["src/state\n文档状态桥 · Undo/Redo · 本地简报 · Overlay状态"]
    UI["src/ui (React + Tailwind v4)\n画布工作台 · 活地图面板 · 时间线抽屉"]

    Engine --> Schema
    Bridge --> Schema
    Bridge --> Engine
    Themes --> Schema
    Renderer --> Schema
    Renderer --> Themes
    Runtime --> Bridge
    Runtime --> Renderer
    Runtime --> Themes
    Integration --> Schema
    Adapters --> Schema
    Adapters --> Bridge
    State --> Schema
    State --> Engine
    State --> Bridge
    UI --> State
    UI --> Renderer
    UI --> Integration
    UI --> Adapters
```

ESLint 通过 `no-restricted-imports` 强制保障 `src/schema`、`src/engine`、`src/bridge`、`src/runtime`、`src/renderer`、`src/themes`、`src/integration`、`src/adapters` 永不导入 `react`、`react-dom`、`lucide-react` 或 `src/ui`；全仓通过 `no-alert` 与 `no-restricted-globals` 严禁调用原生 `alert()` / `confirm()` / `prompt()`，保证在 SillyTavern `[popover]` 等受限容器内安全运行。

## 3. 四象限范围切分

### 3.1 Core Spine（核心骨架 — 底座不可退让）
- 版本化活地图文档 Schema（`schemaVersion: "1.0.0"`）、运行时 Zod 校验、原型链污染清洗、`extensions` 反向域名命名空间全链路无损透传。
- 100% 确定性阶段域分离 PRNG（`cyrb128` + `xoshiro128**`）与 6 阶段纯函数 Voronoi 生成管线。
- 统一 `WorldMutation` 演进引擎、`timeline` 快照切换机制与 `TransientOverlayPin` 隔离层。
- Canvas 2D（离屏底图缓存）+ 轻量 SVG 覆盖层同源视口变换（`ViewportTransform`）与精确逆坐标拾取（`HitTestResult`）。
- 零 React 耦合核心边界与严格 `origin` 白名单校验的 `world-map-studio/v1` 双向通信协议。

### 3.2 First Playable（第一版最小可玩 — 首份可交付闭环）
- **开箱体验**：进入网页即自动渲染默认高颜值羊皮纸世界，画布占视口主体（桌面 ≥ 75%），支持滚轮光标居中缩放、平移、快捷键 `Tab` 隐藏全部面板。
- **程序化参数与图层**：Seed 输入/随机、4 种大陆形态预设、5 个核心滑杆（海平面、地形起伏、气候湿度、势力数、城镇密度）、图层显隐开关与 3 套主题热切换。
- **活地图编辑与演进**：
  - 地形抬升/下沉/地貌画笔、政区涂抹与领土划转、城市增删改拖与状态切换（繁荣/建设中/受损/废墟）、公路/铁路/航线创建与状态切换、自定义标注；
  - 活地图演进事件控制台与时间线抽屉（保存章节快照、切换章节/回初版、查看事件日志）；
  - 临时棋子演示与外部下发 `overlay:setPins`；
  - 50 步撤销/重做与覆盖手动编辑前的二次确认。
- **多格式导出与安全恢复**：`.wms.json` 无损导入/导出、1x–4x 高清 PNG、10 层真矢量 SVG、RFC 7946 GeoJSON 单向导出；坏文件与高主版本文件给出清晰中文报错且不损伤当前画布。
- **跨网页嵌入与离线存储**：`?mode=editor|viewer|embed`、`examples/embed-host-demo.html` 活地图联动演示页、`IndexedDbStorageAdapter` 与 `LocalFileStorageAdapter`。
- **明确不做（首版止步线）**：账号系统/后端数据库/实时多人协作、3D 球面/WebGL 特效、城市街区微观生成、复杂贝塞尔曲线手动节点编辑器、内置 LLM API 调用或特定私有平台硬编码。

### 3.3 Growth Tracks（后续演进轨道）
- G1：道路/铁路/国界贝塞尔控制点精细编辑与跨海航线自动寻路增强。
- G2：独立拆分发布 NPM 包（`@world-map-studio/schema`、`@world-map-studio/core`、`@world-map-studio/embed-sdk`）。
- G3：区域子地图下钻、GeoJSON 外部覆盖层双向导入与社区主题包导入导出。
- G4：`PostMessageStorageAdapter` 与中性参考适配器示例（REST / S3 / R2）及自定义图徽上传 UI。
- G5：Web Worker 后台高密网格（20,000+ 格）与超大地图 XYZ 瓦片分片导出。

### 3.4 Parking Lot（暂存想法 — 仅备忘）
- 3D 地球仪投影视图、CRDT 多人实时协同制图、AI 地名/设定生成插件、微观建筑街区/地下城生成器、桌面客户端打包。

## 4. 承载面与部署评估
- **目标承载面**：
  - 独立纯静态浏览器 Web 应用（支持桌面 `1440px+` 及 `320px` / `390px` 极窄手机屏触控，零横向溢出），可零成本部署于 GitHub Pages、Cloudflare Pages、Vercel 或作为任意静态站点子目录，亦可嵌入第三方网站 `iframe`；
  - 独立离线无框架 ESM 模块（`dist/world-map-runtime.mjs` + `dist/world-map-runtime.css`），零 React 依赖、`.wm-*` 样式隔离，可直接挂载于 SillyTavern / WorldLoom 等扩展面板中。
- **安全边界**：浏览器本地运行、无内建凭证；`postMessage` 强制白名单 `origin` 与 `event.source` 校验；全仓禁用原生 `alert()` / `confirm()` / `prompt()`；SVG 导出严禁输出 `<script>` 或事件属性；JSON / `BaseMapDocument` 导入强制剥离原型链污染键；盲玩模式强制阻断未来刻度与机密情报泄露。
