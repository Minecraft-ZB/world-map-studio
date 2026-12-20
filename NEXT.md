# 架空地图生成器（world-map-studio）进度与交接

> 唯一进度账本 · 最后更新：2026-12-20

## 当前阶段
- **状态**：Stage 2A 已完成（底座、权威蓝图、活地图 v1.0.0 Schema 与初始 Git 提交就绪，进入 Stage 2B 并发实现）
- **仓库根目录**：`./`（独立静态 Web 应用与纯 TS 核心层，MIT 开源协议）

## 已拍板的核心决定
1. **地图模型与主题**：世界/大陆级 Voronoi 多边形拓扑图，默认逻辑坐标系 `1600 × 1000`；内置 3 套全 Token 驱动主题（默认 `parchment-fantasy` 羊皮纸手绘奇幻 + `modern-atlas` 现代地图册地形 + `dark-tactical` 深色战术政区）。
2. **核心愿景升级——活地图（Living World）**：
   - 在程序化初版世界基础上，支持用户交互与外部网站/故事/游戏通过统一结构化指令（`WorldMutation`）持续演进地形、城市状态（繁荣/建设中/受损/废墟）、铁路与交通网（`road` / `railway` / `sea_lane`，含 `active` / `building` / `disrupted`）、势力领土划转与合并；
   - 支持动态临时棋子覆盖层（`TransientOverlayPin`：队伍/军队/任务标点，不污染地图文档）；
   - 支持世界演进时间线（`timeline`：初版底图 `base` + 章节快照 `snapshots` + 演进事件日志 `eventLog`，一键切换或回溯）。
3. **技术栈与分层红线**：`Vite + TypeScript (strict) + React + Tailwind CSS (v4)`，核心层（`schema/engine/renderer/themes/integration/adapters`）100% 纯 TS 零 React 依赖（ESLint 静态拦截）。

## 里程碑进度
- [x] Stage 1：架构、算法、UX/UI、接口与活地图需求定案
- [x] Stage 2A：工程脚手架、正式开源文档、权威单蓝图、`src/schema/` 活地图契约与静态 JSON Schema、卫生门禁脚本、初始 Git 提交
- [ ] Stage 2B：并发实现核心引擎（`src/engine/`）、渲染与多格式导出（`src/renderer/` + `src/themes/`）、跨网页集成与适配器（`src/integration/` + `src/adapters/`）、工作台与活地图交互 UI（`src/state/` + `src/ui/`）
- [ ] Stage 3：真实浏览器全链路交互实测、导出文件核验与多端视口验收

## 下一步交接（Stage 2B 并发对接面）
所有后续模块均以 `src/schema/types.ts` 与 `src/schema/engine-contract.ts` 为唯一类型真相源：
- 引擎层：`src/engine/` 实现 `WorldEngineAPI`（确定性 PRNG、6 阶段 Voronoi 管线、`applyMutation`、时间线快照切换、`hitTest`）。
- 渲染与主题层：`src/themes/` 与 `src/renderer/` 消费 `RenderScene` + `ThemeTokens` + `TransientOverlayPin[]`，交付 Canvas 2D + SVG 覆盖层与 PNG/SVG 导出。
- 集成与存储层：`src/integration/` 与 `src/adapters/` 实现 URL 启动模式、`world-map-studio/v1` `postMessage` 协议（含活地图指令）、Embed SDK、`IndexedDbStorageAdapter`、`LocalFileStorageAdapter` 与宿主演示页。
- 工作台 UI 层：`src/state/` 与 `src/ui/` 实现画布优先工作台、活地图演进控制台、时间线抽屉与响应式移动抽屉。
