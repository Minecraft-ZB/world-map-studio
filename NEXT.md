# 架空地图生成器（world-map-studio）进度与交接

> 唯一进度账本 · 最后更新：2026-12-20

## 当前阶段
- **状态**：First Playable (v0.1.0) 已完成实现、自动化门禁与真实浏览器实测验收，待用户亲手试用并确认是否微调
- **仓库根目录**：`./`（独立静态 Web 应用与纯 TS 核心层，MIT 开源协议）

## 已拍板的核心决定
1. **地图模型与主题**：世界/大陆级 Voronoi 多边形拓扑图，默认逻辑坐标系 `1600 × 1000`；内置 3 套全 Token 驱动主题（默认 `parchment-fantasy` 羊皮纸手绘奇幻 + `modern-atlas` 现代地图册地形 + `dark-tactical` 深色战术政区），零外部字体 CDN 依赖。
2. **活地图（Living World）架构**：
   - 在程序化初版世界基础上，支持用户交互与外部网站/故事/游戏通过统一结构化指令（`WorldMutation`）持续演进地形、城市状态（繁荣/建设中/受损/废墟）、铁路与交通网（`road` / `railway` / `sea_lane`，含 `active` / `building` / `disrupted`）、势力领土划转与合并；
   - 支持动态临时棋子覆盖层（`TransientOverlayPin`：队伍/军队/任务标点，不污染地图文档）；
   - 支持世界演进时间线（`timeline`：初版底图 `base` + 章节快照 `snapshots` + 演进事件日志 `eventLog`，一键切换或回溯）。
3. **技术栈与分层红线**：`Vite + TypeScript (strict) + React + Tailwind CSS (v4)`，核心层（`schema/engine/renderer/themes/integration/adapters` + 公共出口 `src/sdk.ts`）100% 纯 TS 零 React 依赖（ESLint 静态拦截）。

## 里程碑进度
- [x] Stage 1：架构、算法、UX/UI、接口与活地图需求定案
- [x] Stage 2A：工程脚手架、正式开源文档、权威单蓝图、`src/schema/` 活地图契约与静态 JSON Schema、卫生门禁脚本、初始 Git 提交
- [x] Stage 2B：核心引擎（`src/engine/`）、渲染与多格式导出（`src/renderer/` + `src/themes/`）、跨网页集成与适配器（`src/integration/` + `src/adapters/`）、画布优先工作台与状态桥（`src/state/` + `src/ui/`）、公共零 React SDK 出口（`src/sdk.ts`）
- [x] Stage 3（First Playable 验证）：自动化 5 项门禁全绿 + 真实浏览器桌面/移动端/活地图跨网页联动验收与视觉精修
- [ ] 用户试用验收（`driver-accepted`）：等待用户亲手试玩并反馈第一轮微调建议

## 实测证据汇总

### 1. 自动化 5 项门禁（`npm run check`）
- `npm run typecheck`（`tsc --noEmit`）：通过（0 errors）
- `npm run lint`（`eslint .`）：通过（0 errors, 0 warnings，核心层零 React 边界受检）
- `npm test`（`vitest run`）：4 个测试文件、52/52 单测全绿（含 4,500 单元冷生成 ~62ms / 局部画笔 ~23ms / 实体编辑 ~9ms 性能预算、10 层真矢量 SVG 合法 XML 与 XSS 转义、RFC 7946 GeoJSON、比例尺防重叠、深色主题文字亮色覆盖、中文文件名保留、postMessage 16 指令全生命周期与防竞态握手）
- `npm run hygiene`（`node scripts/check-hygiene.mjs`）：通过（0 违规，零本机路径、零私网 IP、零密钥）
- `npm run build`（`vite build`）：通过（同步产出 `dist/index.html` 与 `dist/examples/embed-host-demo.html`，已完成 `wms-core` / `vendor` 分包且 0 打包告警）

### 2. 真实浏览器实测覆盖项（`vite preview`）
- **桌面端 `1440×900`**：3 套主题（羊皮纸 / 地图册 / 深色战术）即时切换、光标居中缩放平移与缩小后海洋背景无缝衔接、Canvas 2D + `<300` 节点 SVG 覆盖层 0 错位同步、比例尺 0 撞字、罗盘与比例尺避让侧栏安全区、全过程 `0 console errors`。
- **交互创作与演进**：新建/拖拽城镇、属性抽屉与 `extensions` 扩展区、地形画笔与势力画笔、保存与切换演进快照、50 步撤销/重做、编辑与预览切换。
- **导出与中文文件名**：`.wms.json` 无损工程导出、高清 PNG 与 GeoJSON 导出，中文导出文件名完整保留（如 `绯岩古陆·舆图-2x.png`）。
- **移动端 `390×844`**：零横向溢出、缩放胶囊与底部工具栏/三态抽屉 0 重叠、双指缩放与触控绘制锁可用。
- **活地图跨网页联动**：`examples/embed-host-demo.html` 双向握手、4 章剧情演进（修铁路建枢纽站 / 边境战损扩疆 / 天灾沉陆铁路中断+派发调查小队与工兵救援营 / 一键回溯初版）与点击回传完整贯通。

### 3. 未测项与明确边界（Coverage Gaps）
- 自动化浏览器测试环境中沙箱拦截了 SVG 直接落盘下载；SVG 导出内容的 10 层语义分组、合法 XML 闭合、坐标精度、零 `<image>` 与 XSS 转义已由离线 Vitest 单测完整验证。
- 尚未部署至线上公网站点，也尚未执行 `git push` 推送至远程 Git 仓库。
- 尚未完成用户本人的亲手试用验收（`driver-accepted` 仍为未勾选项）。

## 下一道门（Next Gate）
- **当前停止点**：等待用户亲手试玩本地工作台（`npm run dev` 或 `npm run preview`）及活地图演示页（`/examples/embed-host-demo.html`），并提出第一轮视觉或功能微调建议。
- **约束**：在收到用户明确试用确认或新需求指令前，不自动滑入 Growth Tracks（如离线 PWA、多人协作、自定义脚本插件市场等）。
