# World Map Studio（架空世界活地图工作台）

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

**World Map Studio** 是一款面向开源发布、零后端依赖的交互式架空世界地图生成器与**活地图（Living World）演进工作台**。

它不只是生成一张静态奇幻底图，更允许你在初版世界之上，通过浏览器交互、故事脚本或外部网站/游戏发来的结构化指令（`WorldMutation`），持续推动世界演进——抬升或沉降地形、扩建或毁坏城市、铺设与切断蒸汽铁路/公路/航线、划转或合并势力疆域、调度动态队伍与军队棋子，并随时保存和回溯不同故事章节的世界快照。

## 核心特性

- **确定性程序化世界生成**：基于 Voronoi / Delaunay 对偶拓扑与域分离 PRNG（`cyrb128` + `xoshiro128**`），默认逻辑坐标系 `1600 × 1000`，同 Seed + 参数跨端 100% 复现。
- **三套 Token 驱动视觉主题**：
  - `parchment-fantasy`（默认）：羊皮纸奇幻手绘风，暖米纸纹、海岸多道波纹与低饱和水彩政区；
  - `modern-atlas`：现代地图册分层设色地形风；
  - `dark-tactical`：深色战术政区指挥台，适配深色宿主嵌入与阵营推演。
- **活地图（Living World）持续演进**：
  - **地形演进**：抬升、下沉、修改海拔或地貌，自动重算海岸线与河流；
  - **城市演进**：新建、改名、升/降级、切换状态（`thriving` 繁荣 / `building` 建设中 / `damaged` 受损 / `ruined` 废墟）、易主与移除；
  - **交通与铁路网**：支持公路（`road`）、铁路（`railway`）与航线（`sea_lane`），以及开通/建设中/中断（`active` / `building` / `disrupted`）状态；
  - **势力疆域演变**：新增、改名改色、合并势力、按区域划转领土并自动重算国界线；
  - **动态临时棋子（`overlays`）**：队伍、军队、任务与警报标记，随剧情实时移动而不污染地图源文档；
  - **世界演进时间线（`timeline`）**：保存初版底图 + 多个故事章节快照 + 演进事件日志，支持一键切换章节或回到初版。
- **WorldLoom / SillyTavern 四层时序双向桥接与离线 ESM 运行时**：
  - 严格对齐 `BaseMapDocument` + `WorldMapSnapshotAtTick` 四层时序模型（Layer 0 静态底图缓存 + Layer 1 地形剧变 11 种操作 + Layer 2 势力控制 5 种状态 + Layer 3 交通线路 8 种类型与 `progress` 弧长实时延伸 + Layer 4 时序活动标注与待落点绑定）；
  - 独立零 React 离线 ESM 模块 `dist/world-map-runtime.mjs` + `.wm-*` 隔离样式 `dist/world-map-runtime.css`，通过 `mountWorldMap()` 直接嵌入任意网页或 SillyTavern 面板；
  - **盲玩防剧透铁律**（`spoilers: false` 强制阻断未来 `tick` 与未公开机密情报）与 **0 费用纯本地 AI 地理简报**（`describeLocationAtTick`，独立工作台属性面板内亦可一键生成复制）。
- **多格式无损导入与导出**：
  - 原生 `.worldmap.json`（完整兼容 `.wms.json` / `.json`）与 **WorldLoom 基准底图（`BaseMapDocument`）双向无损导入导出**（支持 `extensions` 第三方扩展无损透传，外部 `geometry: null` 底图亦可自动合成可编辑地形）；
  - 高清离屏 PNG（1x–4x，支持透明底与图例/比例尺/罗盘装饰）；
  - 10 层规范可二次编辑真矢量 SVG（`<g id="layer-...">`）；
  - RFC 7946 标准 GeoJSON 单向导出（支持 `mercator-friendly` 与 `full-world` 投影窗口）。
- **零侵入跨网页嵌入与联动**：支持 `?mode=editor | viewer | embed` URL 模式、`world-map-studio/v1` `iframe + postMessage` 双向协议（严格 `origin` 白名单）、独立离线 ESM `mountWorldMap()` 挂载，以及可插拔 `StorageAdapter` / `AssetAdapter`。

## 快速启动

要求 Node.js 20+。

```bash
npm install
npm run dev
```

运行全套质量门禁（类型检查 + 架构边界 Lint + 单元测试 + 开源卫生扫描 + 生产构建）：

```bash
npm run check
```

## 架构分层

核心层（`schema / engine / bridge / runtime / renderer / themes / integration / adapters`）严格保持 **100% 纯 TypeScript、零 React 依赖**，可无缝复用于任意前端框架、SillyTavern 扩展、Web Worker 或 Node.js 脚本。

```text
world-map-studio/
├── docs/                           # 总设计案、单蓝图、Schema、桥接契约与嵌入协议文档
├── examples/                       # 跨网页 iframe 演示页与 WorldLoom 双向对接实测页
├── schemas/                        # 静态 Draft 2020-12 JSON Schema
├── scripts/                        # 开源卫生扫描等工程脚本
├── src/
│   ├── schema/                     # [纯 TS, Headless] v1 活地图文档类型、Zod 校验、迁移、GeoJSON 导出
│   ├── engine/                     # [纯 TS, Headless] 确定性 PRNG、Voronoi 生成管线、活地图演进与拾取
│   ├── bridge/                     # [纯 TS, Headless] WorldLoom 四层时序契约、防剧透门卫、求值器、本地简报与互转器
│   ├── runtime/                    # [纯 TS, 零 React] 60 FPS 无框架挂载器 mountWorldMap() 与 .wm-* 隔离样式
│   ├── themes/                     # [纯 TS] 3 套视觉主题 Token
│   ├── renderer/                   # [纯 TS] Canvas 2D + SVG 覆盖层与 PNG/SVG 导出
│   ├── integration/                # [纯 TS] URL 启动模式、postMessage v1 协议与 Embed SDK
│   ├── adapters/                   # [纯 TS] StorageAdapter / AssetAdapter（支持 .worldmap.json 与 BaseMapDocument）
│   ├── state/                      # UI 状态桥与撤销重做栈
│   ├── ui/                         # [React + Tailwind CSS v4] 画布优先工作台与活地图面板
│   ├── sdk.ts                      # 统一纯 TS SDK 聚合入口
│   └── main.tsx                    # 独立工作台应用入口
└── tests/                          # Vitest 离线单元测试
```

## 活地图与跨网页嵌入示例

外部网站可通过 `iframe` 嵌入 `?mode=embed` 并下发结构化活地图演进指令（详见 [docs/EMBEDDING.md](./docs/EMBEDDING.md) 与 [docs/SCHEMA.md](./docs/SCHEMA.md)）：

```ts
// 1. 宿主下发活地图批量演进指令：修建铁路、切换城市战损、划转边境
const mutation = {
  type: 'world:batch',
  era: '新历 412 年冬',
  summary: '北境铁路试通车，盐港升格为要塞港',
  mutations: [
    {
      type: 'route:create',
      route: {
        name: '北境蒸汽干线',
        kind: 'railway',
        status: 'building',
        fromId: 'stl_ironhold',
        toId: 'stl_saltport',
        autoPath: true,
      },
    },
    {
      type: 'settlement:update',
      id: 'stl_saltport',
      patch: { kind: 'fortress', status: 'thriving', importance: 4 },
    },
  ],
} as const;
```

## 文档导航

- [总设计案（docs/DESIGN.md）](./docs/DESIGN.md)
- [实施蓝图与验收门（docs/BLUEPRINT.md）](./docs/BLUEPRINT.md)
- [活地图文档与 WorldMutation 协议（docs/SCHEMA.md）](./docs/SCHEMA.md)
- [WorldLoom / SillyTavern 双向桥接契约与离线运行时（docs/BRIDGE-CONTRACT.md）](./docs/BRIDGE-CONTRACT.md)
- [跨网页嵌入与联动指南（docs/EMBEDDING.md）](./docs/EMBEDDING.md)
- [贡献指南（CONTRIBUTING.md）](./CONTRIBUTING.md)

## 开源协议

基于 [MIT License](./LICENSE) 开源发布。
