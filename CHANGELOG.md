# Changelog

All notable changes to **World Map Studio** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.3.0] - 2026-12-26

全维度对抗式审计修复、架构解耦、性能飞跃与零额外 LLM API 调用的 SillyTavern 第三方扩展里程碑版本。

### Added
- **SillyTavern 零额外 API 扩展 (`sillytavern-extension/`)**：路径无关 `globalThis.SillyTavern?.getContext?.()` 接入、`[popover]` 顶层互动地图弹窗、本地 `.worldmap.json` / `BaseMapDocument` 文件导入器、主题切换、大世界与真实米制 `StreetLayoutScene` 有机城池演示（`银锚王都`：双城墙护城河、穿城河三桥、南港四码头、16 街 27 块 4 地标，离线运行时动态合成 197 栋铜版画建筑）、`/worldmap` 斜杠命令及 `setExtensionPrompt` 零成本本地地理简报（经本地 SillyTavern 1.15.0 实机多轮验证，每轮严格 1 次对话 LLM 调用、0 额外请求）。
- **Node 安全无头 SDK 构建 (`vite.sdk.config.ts`)**：新增 `npm run build:sdk` 产出零 React、零 CSS 的 `dist/world-map-sdk.mjs`，并在 `package.json` 暴露 `.` / `./runtime` / `./runtime.css` 出口。
- **架构解耦与模块拆分**：新增 `src/schema/sanitize.ts`（零 Zod）、`src/engine/streetLayoutRef.ts`（多楼层 `$refLayer` 指针去重）、`src/generators/buildingSynthesizer.ts`、`src/renderer/renderShared.ts`、`src/renderer/drawStreetLayoutSvg.ts` 与 `src/runtime/entry.ts`。

### Fixed
- 修复 Wave 0/1 全部 `24` 项 `P0` 缺陷（详见 `docs/AUDIT-v0.2.0.md` 顶部 v0.3.0 增补说明）：
  - **存储与安全**：`.worldmap.zip` DEFLATE/STORE/总膨胀量/中央目录炸弹、`__proto__` 污染与 SHA-256 校验加固；`indexedDbStorage` 改为脏节点增量保存（`dirtyNodeIds`）并显式提示配额错误；统一 `worldbookParser` 过滤 `disable: true` 与 `{{macro}}`。
  - **桥接与防剧透**：锁定显式 `spoilers: false`、封堵非有限 Tick/未来势力/高亮 ID 泄漏、修复 `converter.ts` `clockTick` 篡改与 `planned` 路线进度、消除 `briefing.ts` 双重过滤并支持确定性排序；离线运行时默认拦截远端 `http(s)://` 底图与 SVG `data:` URL。
  - **城市、大世界与导出**：补齐独立 `town`/`airport`/`ruin` 模板与四向海岸海港；解锁巨都 SVG / PNG `LOD 2/3` 导出；修复 `0×0` `[popover]` 初次挂载自适应（`needsInitialFit`）；`sillytavern-extension` 修复切换聊天（`CHAT_CHANGED`）后关闭再重开 `#wms-st-map-popover` 卡在 `hidden=""` 的生命周期缺陷并幂等重试 `APP_READY`。
- **性能实测（Node `v26.15.0 --expose-gc` · Wave 3 终测 `bench-final.json` 对比未改基线 `a48f2ff`）**：
  - 50 步撤销冗余字节 `29.15 MB -> 0 B`、堆增量 `94.77 MB -> 654.1 KB`（`144.89x`）；
  - 多层城池 `1F` 重复存储 `301.9 KB -> 27 B`（`11,180.30x`）；
  - O(1) 修订号 `5.47 ms -> 0.0002 ms`（`27,355x`）、带撤销突变 `21.40 ms -> 0.0266 ms`（`804.40x`）；
  - 巨都 `buildRenderScene` 未变更命中 `11.61 ms -> 0.0001 ms`（`116,070x`）、冷建 `23.45 ms -> 8.84 ms`（`2.65x`）；
  - 大世界冷建 `74.40 ms -> 57.90 ms`（`1.29x`）、巨都冷建 `121.08 ms -> 97.61 ms`（`1.24x`）、建筑合成 `115.19 ms -> 72.80 ms`（`1.58x`）；
  - 1,000 次空间 `hitTest` `25.91 ms -> 3.29 ms`（`7.89x`）、10 步图集自动保存 `26.09 MB -> 5.87 MB`（`4.44x`）、100 Tick 桥接求值与简报 `27.16 ms -> 12.37 ms` 冷跑（`2.20x`）、世界书索引 `18.01 ms -> 14.13 ms`（`1.28x`）、3 节点 `.worldmap.zip` 往返 `263.98 ms -> 137.16 ms`（`1.92x`）。
  - `dist/world-map-runtime.mjs` 剔除 Zod / `organicCityEngine` / React 后为 `808.6 KB`（gzip `220.3 KB`），默认 `.map` 从 `4.07 MB` 降至 `0 B`。
- **Wave 3 测试矩阵**：新增 9 份域级/对抗测试（`tests/ui/*`, `tests/security/*`, `settlement-matrix`, `engine-hardening`, `export-lod-parity`, `adapter-hardening`，共 79 用例），全仓共 **43 套件 / 442 用例**，新增 `npm run test:domains`。

### Changed
- `vite.config.ts` 分块升级为严格有向无环图（`wms-foundation <- wms-core <- wms-renderer <- wms-platform`）。
- `.github/workflows/ci.yml` 增加 Node 无头 SDK 与离线运行时产物的冒烟导入校验。

## [0.2.0] - 2026-12-22

首个里程碑公开版本，完成从程序化活地图工作台、14K 底图切片与 AI 视觉提取，到**百万人口级有机帝国首都引擎**与 **WorldLoom 四层时序双向桥接**的端到端交付。

### Added

#### 百万人口级有机帝国首都引擎（Zero-Voronoi）
- 全新 `src/generators/organicCityEngine.ts` 有机生长式城市生成器（零 Voronoi 切块），内置 5 套经典大城骨架（三重城墙帝都、东方棋盘皇城、弯月海湾港都、河心岛运河水城、多台地奇幻都城）。
- **4 级毛细血管街巷路网**：L1 主干大道（16–24m）→ L2 城区正街（9–14m）→ L3 街坊小巷（5–7.5m）→ L4 穿行细通道 `passage`（2.6–4.5m），单座巨都包含 `1,579–1,681` 个紧凑微街块与 `14,353–17,622` 栋按需合成精细建筑。
- **6 大城市形态分区与互动图例**：`royal_civic`、`noble_wealthy`、`commercial_bustling`、`residential_middle`、`workshop_harbor`、`slum_tenement`，支持分区物理深屋檐进深（12–38m）与 `>= 97%` 临街铁律（实测 ~99.8%）。
- **2400% 缩放与 3 级制图综合（LOD）**：`< 125%` 远景无黑线温润综合、`125%–320%` 浮现 L4 里弄小径、`>= 320%` 精细双坡/四坡深屋檐与柔和投影，配合 `24×16` 空间分格索引与分块 Path2D 缓存锁死 60fps。
- 奇观线性跨城拱桥、可选 1F/2F/3F 纵向层级、城市蓝图定制弹窗与 2D 标签防重叠避让。

#### 大世界地形、手绘铜版画浮雕与活地图演进
- Azgaar 风格手绘铜版画地形浮雕图章（`src/renderer/reliefStamps.ts`），Canvas 2D 与真矢量 SVG 1:1 同步，并在描图主题下自动保护原画底图。
- 增强型地形笔刷：新增平滑地形（Smooth）、软硬衰减调节、地貌涂刷与一键重算水系/生态（保留自定义河道与聚落，支持撤销）。
- 分层设色等高线、下坡示坡线（hachures）、单调下坡水系、行省边界、曲线干道与全局比例尺标定。
- 递归多层图集树（大世界 → 区域 → 城池街道）、Z 纵向图层/海底测深与现代航空航线套件。

#### 14K 超高清底图、通用世界书索引与 BYOK AI 视觉提取
- 支持 AVIF / PNG / WebP / JPEG 超大底图（14K 级）单次解码与 Web Worker `512px` 渐进式金字塔切片、1:1 原生像素缩放与透明描图主题。
- `.worldmap.zip` 离线打包存档与无损还原。
- 多边形并集/差集布尔运算与非零环绕渲染（全仓零 `'evenodd'`）。
- 自带密钥（BYOK）AI 视觉全自动提取管线：支持 `/models` 动态拉取、模糊搜索、多配置切换及 `<= 4.5 MiB` JPEG 编码与 HTTP 413 2×2 切片自动重试。
- 通用世界书（JSON / TXT）离线地理索引器，自动抽取真实城区、地标、道路与简介并一键水合进城池蓝图。

#### WorldLoom / SillyTavern 四层时序桥接与离线运行时
- `src/bridge/` 四层时序契约（`BaseMapDocument` + `WorldMapSnapshotAtTick`）、盲玩防剧透门卫（`spoilers: false`）与 0 费用纯本地 AI 地理简报（`describeLocationAtTick`）。
- 零 React 离线 ESM 运行时 `dist/world-map-runtime.mjs` + `.wm-*` 隔离样式 `dist/world-map-runtime.css` 与实测演示页 `examples/worldloom-bridge-demo.html`。

### Changed
- 升级 GitHub Actions CI 使用 `--no-file-parallelism` 并为共享云端 VM 性能断言增加 `CI` 环境弹性系数，消除 2 核并发假红灯。
- 更新 `README.md` 与项目元数据以完整反映 `v0.2.0` 架构与能力。

## [0.1.0] - 2026-12-20

### Added
- Initial Vite + TypeScript (strict) + React + Tailwind CSS v4 + Vitest project foundation.
- Living World `MapDocumentV1` (`schemaVersion: "1.0.0"`) TypeScript contract, Zod runtime validator, prototype-pollution sanitizer, SemVer compatibility guard, and RFC 7946 GeoJSON exporter.
- Static Draft 2020-12 JSON Schema at `schemas/map-document.v1.schema.json`.
- Unified `WorldMutation`, `WorldTimeline`, and `TransientOverlayPin` contracts for continuous world evolution and external story/game integration.
- Cross-layer `engine-contract.ts` interfaces (`MeshData`, `RenderScene`, `ThemeTokens`, `ViewportTransform`, `HitTestResult`, export options, adapters, and `world-map-studio/v1` protocol messages).
- Authoritative design, blueprint, schema, and embedding documentation in `docs/`.
- Open-source hygiene scanner (`scripts/check-hygiene.mjs`) and GitHub Actions CI workflow.
