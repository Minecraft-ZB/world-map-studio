# World Map Studio（架空世界活地图与帝国首都工作台）

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![CI](https://github.com/Minecraft-ZB/world-map-studio/actions/workflows/ci.yml/badge.svg)](https://github.com/Minecraft-ZB/world-map-studio/actions/workflows/ci.yml)

**World Map Studio** 是一款面向开源发布、零后端依赖的交互式架空世界地图生成器、**有机帝国首都城市引擎**与**活地图（Living World）演进工作台**。

它不仅能生成大尺度架空世界、导入 14K 超高清自定义底图并进行多边形描图与 AI 视觉提取，还支持从世界地图一键钻取进入百万人口级帝国首都——自动生成 **4 级毛细血管街巷路网、6 大城市形态分区、深屋檐临街建筑群与 2400% 丝滑 3 级 LOD 铜版画渲染**；同时内置面向外部网页、游戏与 **SillyTavern / WorldLoom** 的四层时序活地图桥接契约与独立零 React 离线运行时。

> [!NOTE]
> **`v0.3.0` 审计修复与实机验证现状（`2026-12-26`）**：
> 基于 `v0.2.0` 公开审计报告（历史汇总 `65` 项；Wave 0/1 细化追踪 `72` 项），`v0.3.0` 已闭环全部 **`24/24` 项 `P0` 缺陷**，完成 Wave 0–3 模块拆分与安全/UI/矩阵测试套件（**43 套件 / 442 项测试全绿**，含 `jsdom` + RTL UI 与对抗安全测试），并通过 **Studio 生产构建与 SillyTavern 1.15.0 实机零额外 API 调用验收**。详情请参见 [docs/AUDIT-v0.2.0.md](./docs/AUDIT-v0.2.0.md) 顶部增补说明与 [CHANGELOG.md](./CHANGELOG.md)。

---

## 核心特性（v0.3.0）

### 1. 大世界地形、铜版画浮雕与活地图演进
- **确定性程序化世界生成**：基于 Voronoi / Delaunay 对偶拓扑与域分离 PRNG（`cyrb128` + `xoshiro128**`），支持海平面、起伏度、气候湿度、多势力与村镇密度调控，同 Seed + 参数跨端 100% 复现。
- **手绘铜版画浮雕图章与等高线水系**：
  - 高山峻岭、丘陵、针叶/阔叶林簇、湿地、沼泽、湖泊、草原与火山等多地貌手绘浮雕图章（Canvas 2D 与真矢量 SVG 1:1 同步，描图模式自动保护原画底图）；
  - 分层设色等高线、下坡示坡线（hachures）与严格单调下坡水系路径；
  - 支持行省划分、曲线化干道与控制点拖拽、全局比例尺标定及多年代聚落分布。
- **增强型地形笔刷**：支持抬升、沉降、平滑地形（Smooth）、软硬衰减调节、地貌涂刷与**一键重算水系与生态**（自动保留手工精调的河流与聚落，并支持 `Ctrl+Z` 撤销）。
- **四套视觉主题**：
  - `parchment-fantasy`（默认）：复古羊皮纸铜版画奇幻手绘风；
  - `modern-atlas`：现代地图册分层设色地形风；
  - `dark-tactical`：深色战术政区指挥台；
  - `tracing-overlay`：透明原画描图模式（完整保护自定义手绘底图原貌）。
- **活地图（Living World）持续演进与时间线**：支持结构化 `WorldMutation` 推动地形剧变、城市兴衰（`thriving` / `building` / `damaged` / `ruined`）、道路/铁路/航线/空线建设与中断、势力疆域划转、动态棋子（`overlays`）与多章节历史快照回溯。

### 2. 百万人口级有机帝国首都引擎（Zero-Voronoi）
- **4 级毛细血管街巷骨架**：彻底抛弃蜂窝状 Voronoi 切块，采用 **L1 主干大道（16–24m）→ L2 城区正街（9–14m）→ L3 街坊小巷（5–7.5m）→ L4 穿行细通道 `passage`（2.6–4.5m）** 有机生长，支持三重城墙帝都、东方棋盘皇城、弯月海湾港都、河心岛运河水城、多台地奇幻都城等 5 大经典形态。
- **6 大城市形态分区与互动图例**：自动区分并高亮辨识 `royal_civic`（宫廷仪典）、`noble_wealthy`（贵族绿园苑邸）、`commercial_bustling`（商贸集市）、`residential_middle`（中产街坊）、`workshop_harbor`（临河工坊港务）与 `slum_tenement`（密集贫民暗巢）。
- **深屋檐建筑与 ≥ 97% 临街铁律**：单座巨都自动生成 **`1,500+` 个紧凑微街块**与 **`14,000–26,000` 栋按需合成精细房屋**，每街块仅排背靠背 1–2 排深屋檐双坡/四坡屋顶建筑（实测 ~99.8% 直接临街/临巷），彻底告别“大块里挤死屋”与穿模；同时保持 `.worldmap.json` 轻巧（约 1.2 MB）。
- **2400% 超大缩放与 3 级制图综合（LOD）**：
  - `LOD 1（< 125%）`：远景无黑线温润色块综合，抗华夫饼糊图；
  - `LOD 2（125%–320%）`：浮现 L4 里弄小径与连片街屋；
  - `LOD 3（≥ 320% 至 2400%）`：展现饱满深屋檐屋脊、柔和投影与精细地标建筑群；
  - 空间分格索引 + Path2D 分块缓存保障真机 60fps 流畅缩放平移。
- **奇观线性桥梁与世界书驱动定制**：支持线性奇观拱桥（可点击查看详情）、多层级（1F/2F/3F）可选纵向结构、RPG 地标蓝图定制，以及**通用世界书 JSON/TXT 自动索引**（离线提取真实城区、地标、道路与背景简介，一键水合进城池）。

### 3. 14K 超高清底图导入、多边形描图与 BYOK AI 识图
- **14K 级 AVIF / PNG / WebP / JPEG 无损分片金字塔**：后台 Web Worker 并发切出 `512px` 渐进式金字塔瓦片，1:1 原生像素倍率清晰显示，告别高倍放大发糊。
- **严谨多边形布尔与描图工具**：套索/魔棒选区支持并集/差集布尔运算与非零环绕（zero `evenodd`）精准抠图。
- **自带密钥（BYOK）AI 视觉全自动提取**：兼容 OpenAI 协议接口，内置 `/models` 动态拉取、模糊搜索与多配置切换，支持超大图自动无损切片与 413 降级重试，一键从原画底图提取势力疆域、聚落坐标与干道网。

### 4. WorldLoom / SillyTavern 四层时序桥接与多格式无损导出
- **WorldLoom 四层时序双向桥接**：严格对齐 `BaseMapDocument` + `WorldMapSnapshotAtTick`（Layer 0 静态底图 + Layer 1 地形剧变 + Layer 2 势力控制 + Layer 3 交通线路与进度延伸 + Layer 4 时序活动标注），内置**盲玩防剧透门卫**（`spoilers: false`）与 **0 费用纯本地 AI 地理简报**（`describeLocationAtTick`）。
- **独立零 React 离线 ESM 运行时**：`dist/world-map-runtime.mjs` + `.wm-*` 隔离样式 `dist/world-map-runtime.css`，通过 `mountWorldMap()` 直接嵌入任意网页或 SillyTavern 面板。
- **无损多格式导出**：`.worldmap.zip`（含高清底图瓦片与多级子图集）、`.worldmap.json`、WorldLoom `BaseMapDocument`、1x–4x 高清 PNG、分层真矢量 SVG、RFC 7946 GeoJSON，以及 `?mode=editor | viewer | embed` + `postMessage` v1 双向嵌入协议。

---

## 快速启动

要求 **Node.js 20+**。

```bash
npm install
npm run dev
```

打开浏览器访问终端输出的地址即可开始制作地图。

运行全套质量门禁（TypeScript 类型检查 + ESLint 架构边界检查 + 442 项单元测试 + 开源卫生扫描 + 应用/独立运行时/无头 SDK 构建）：

```bash
npm run check
```

### SillyTavern 零额外 API 扩展安装

1. 运行 `npm run build:runtime`（自动将零 React 的 `world-map-runtime.{mjs,css}` 复制到 `sillytavern-extension/runtime/`）。
2. 将 `sillytavern-extension/` 整个文件夹复制为 SillyTavern 的 `public/scripts/extensions/third-party/world-map-studio/`（或 `data/default-user/extensions/world-map-studio/`）。
3. 刷新 SillyTavern，在扩展面板中打开 **World Map Studio**，或直接执行 `/worldmap open | close | focus <placeId> | tick <n> | brief`。
4. 支持在设置面板导入本地 `.worldmap.json` / `BaseMapDocument`、一键切换大世界/有机城池演示与主题预设；启用「自动注入本地地理简报」仅调用本地 `setExtensionPrompt()`，**零后台/额外 LLM API 请求**。

### 无头 Node.js / ESM SDK 使用

```bash
npm run build:sdk
node -e "import('./dist/world-map-sdk.mjs').then(m => console.log(Object.keys(m).length))"
```

也可直接从 [GitHub Releases](https://github.com/Minecraft-ZB/world-map-studio/releases) 下载编译好的：
- `world-map-studio-v*-web-dist.zip`：开箱即用的静态网页完整版（任意静态服务器/Nginx/Caddy/Cloudflare Pages 托管即跑）；
- `world-map-studio-v*-runtime-esm.zip`：独立零 React 离线 ESM 运行时包（供 WorldLoom 或第三方网页直接 `import` 挂载）。

---

## 架构分层

核心层（`schema / engine / generators / bridge / runtime / renderer / themes / integration / adapters`）严格保持 **100% 纯 TypeScript、零 React 依赖**，可无缝复用于任意前端框架、SillyTavern 扩展、Web Worker 或 Node.js 脚本。

```text
world-map-studio/
├── docs/                           # 总设计案、蓝图、Schema、WorldLoom 桥接契约与嵌入协议
├── examples/                       # 跨网页 iframe 演示页与 WorldLoom 双向对接实测页
├── schemas/                        # 静态 Draft 2020-12 JSON Schema
├── scripts/                        # 开源卫生与隐私防火墙扫描脚本
├── src/
│   ├── schema/                     # [纯 TS, Headless] v1 活地图文档类型、Zod 校验、迁移与 GeoJSON 导出
│   ├── engine/                     # [纯 TS, Headless] 确定性 PRNG、Voronoi 大世界管线、地形笔刷、水系与活地图演进
│   ├── generators/                 # [纯 TS, Headless] 有机帝国首都引擎（4 级路网、6 大分区、深屋檐按需合成）
│   ├── bridge/                     # [纯 TS, Headless] WorldLoom 四层时序契约、防剧透门卫、求值器与本地简报
│   ├── runtime/                    # [纯 TS, 零 React] 60fps 无框架挂载器 mountWorldMap() 与 .wm-* 隔离样式
│   ├── themes/                     # [纯 TS] 4 套视觉主题 Token
│   ├── renderer/                   # [纯 TS] Canvas 2D + SVG 渲染器、铜版画浮雕图章、3 级 LOD 与 PNG/SVG 导出
│   ├── integration/                # [纯 TS] URL 启动模式、postMessage v1 协议与 Embed SDK
│   ├── adapters/                   # [纯 TS] .worldmap.zip / 14K 金字塔瓦片 / 通用世界书索引 / BYOK AI 视觉 / Storage
│   ├── state/                      # UI 状态桥与撤销重做栈
│   ├── ui/                         # [React + Tailwind CSS v4] 画布优先工作台、城市蓝图与活地图面板
│   ├── sdk.ts                      # 统一纯 TS SDK 聚合入口
│   └── main.tsx                    # 独立工作台应用入口
├── sillytavern-extension/          # 零额外 LLM API 的 SillyTavern 第三方扩展
└── tests/                          # Vitest 离线单元测试、jsdom/RTL UI、对抗安全与几何契约测试（43 套件 / 442 用例）
```

---

## 活地图与跨网页嵌入示例

外部网站可通过 `iframe` 嵌入 `?mode=embed` 并下发结构化活地图演进指令（详见 [docs/EMBEDDING.md](./docs/EMBEDDING.md) 与 [docs/SCHEMA.md](./docs/SCHEMA.md)）：

```ts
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

---

## 文档导航

- [**v0.2.0 全维度公开严苛审计与已知缺陷总报告（docs/AUDIT-v0.2.0.md）**](./docs/AUDIT-v0.2.0.md)
- [总设计案（docs/DESIGN.md）](./docs/DESIGN.md)
- [实施蓝图与验收门（docs/BLUEPRINT.md）](./docs/BLUEPRINT.md)
- [活地图文档与 WorldMutation 协议（docs/SCHEMA.md）](./docs/SCHEMA.md)
- [WorldLoom / SillyTavern 双向桥接契约与离线运行时（docs/BRIDGE-CONTRACT.md）](./docs/BRIDGE-CONTRACT.md)
- [跨网页嵌入与联动指南（docs/EMBEDDING.md）](./docs/EMBEDDING.md)
- [变更日志（CHANGELOG.md）](./CHANGELOG.md)
- [贡献指南（CONTRIBUTING.md）](./CONTRIBUTING.md)

## 开源协议

基于 [MIT License](./LICENSE) 开源发布。
