# Changelog

All notable changes to **World Map Studio** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- 世界、区域、城市与街区之间可逐级查看和编辑。车站、线路与规划区支持外部指定，关联修改可一起撤销和重做。分享副本可移除历史记录。
- 现代城市群支持跨城交通、多跑道机场与航线。浮空城市支持分层查看和在世界地图上试飞。
- 城市形态图集提供九种构型对照。独立生成模块和本地酒馆扩展的使用方法见[接入文档](docs/EMBEDDING.md)。

### Changed

- 新建与重建时可以选择水文算法。港湾、河道和湖岸结合当地证据与地形推演，区域和街道图沿用上级水岸。打开旧工程时保留既有布局。
- 测试前自动构建离线运行包，完整检查包含扩展的模拟宿主验证。

### Contributors

感谢 [magictest260426-ai（p一串）](https://github.com/magictest260426-ai) 在 [PR #1](https://github.com/Minecraft-ZB/world-map-studio/pull/1) 中贡献城市构型、建筑与地块生成、水文、独立生成模块和酒馆扩展等工作。主分支分批适配了这些改动，保留[原始提交](https://github.com/Minecraft-ZB/world-map-studio/commit/e8100bf3d636e48e6b462e360c1c3244fe060799)供查阅。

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
