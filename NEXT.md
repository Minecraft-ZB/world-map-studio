# 架空地图生成器（world-map-studio）进度与交接

> 唯一进度账本 · 最后更新：2026-12-20

## 当前阶段
- **状态**：Stage 3 完成（独立活地图工作台 v0.1.0 + SillyTavern/WorldLoom 四层时序双向桥接与离线 ESM 运行时，全部通过 73+ 单测、开源卫生扫描与真实浏览器双端验收，待用户亲手试用确认）
- **仓库根目录**：`./`（独立静态 Web 应用、纯 TS 核心层与独立离线 ESM 运行时，MIT 开源协议）

## 已拍板的核心决定
1. **地图模型与主题**：世界/大陆级 Voronoi 多边形拓扑图，默认逻辑坐标系 `1600 × 1000`；内置 3 套全 Token 驱动主题（默认 `parchment-fantasy` 羊皮纸手绘奇幻 + `modern-atlas` 现代地图册地形 + `dark-tactical` 深色战术政区），零外部字体 CDN 依赖。
2. **双模式融合架构（独立工作台 ↔ WorldLoom / SillyTavern 双向桥接）**：
   - 独立工作室采用 `MapDocumentV1`（`.worldmap.json` / `.wms.json`）+ 统一 `WorldMutation` 演进指令 + `TransientOverlayPin` 临时棋子 + `timeline` 章节快照；
   - 原生支持 WorldLoom 四层时序增量模型（`BaseMapDocument` + `WorldMapSnapshotAtTick`）：Layer 0 静态基准底图离屏缓存一次，Layer 1 地形剧变（11 种 `op` + `revertedAtTick` 回滚）、Layer 2 势力版图（5 种 `controlKind` + 覆灭态）、Layer 3 交通设施（8 种 `kind` + `progress` 弧长实时延伸）、Layer 4 时序活动标注与待落点绑定；
   - 强制执行不透明字符串 ID 规范、盲玩防剧透铁律（`spoilers: false` 零泄露未来刻度与机密情报）、0 费用纯本地 AI 地理局势简报（`describeLocationAtTick`）及单向提案流（`onProposeDelta` 绝不私自篡改静态底图）。
3. **技术栈与安全红线**：`Vite + TypeScript (strict) + React + Tailwind CSS (v4)`；核心 8 层（`schema / engine / bridge / runtime / renderer / themes / integration / adapters` + 公共出口 `src/sdk.ts`）100% 纯 TS 零 React 依赖；全仓 ESLint + 卫生脚本严禁调用原生 `alert()` / `confirm()` / `prompt()`；运行时采用 `.wm-*` 前缀与 `data-wm-theme="dark" | "light"` 样式隔离，适配 SillyTavern `[popover]` 与 `320px` 极窄屏。

## 里程碑进度
- [x] Stage 1：架构、算法、UX/UI、接口与活地图需求定案
- [x] Stage 2A：工程脚手架、正式开源文档、权威单蓝图、`src/schema/` 活地图契约与静态 JSON Schema、卫生门禁脚本、初始 Git 提交
- [x] Stage 2B：核心引擎（`src/engine/`）、渲染与多格式导出（`src/renderer/` + `src/themes/`）、跨网页集成与适配器（`src/integration/` + `src/adapters/`）、画布优先工作台与状态桥（`src/state/` + `src/ui/`）、公共零 React SDK 出口（`src/sdk.ts`）
- [x] Stage 2C（First Playable 验证）：v0.1.0 独立活地图工作台自动化门禁 + 真实浏览器多端验收与视觉精修
- [x] Stage 3A（桥接契约与四层时序核心）：`src/bridge/map-bridge-contract.ts`、`src/bridge/{spoilers,evaluator,briefing,converter}.ts`、13 项深度单测与全仓禁用原生弹窗门禁
- [x] Stage 3B（无框架 60FPS 离线 ESM 运行时、独立工作台桥接增强与文档同步）：
  - `src/runtime/{mountWorldMap,runtimeRenderer,runtime.css,index}` + `vite.runtime.config.ts` → 产出零 React 独立离线包 `dist/world-map-runtime.mjs` + `dist/world-map-runtime.css`
  - `examples/worldloom-bridge-demo.html`（及 `examples/worldloom-bridge-demo.ts`）多世界双向对接实测演示页与可选 `bridge:*` 转发传输层
  - 独立工作台 `.worldmap.json` / `BaseMapDocument` 双向文件兼容、属性抽屉 0 费用 AI 地理局势简报预览、`320px` / `390px` 极窄屏零溢出与 `.wm-*` 样式变量友好对齐
  - 新建 `docs/BRIDGE-CONTRACT.md` 并同步更新 `README.md` 与 `docs/{DESIGN,BLUEPRINT,SCHEMA,EMBEDDING}.md`
- [ ] 用户试用验收（`driver-accepted`）：等待用户亲手试玩并确认收口或提出微调意见

## 实测证据汇总

### 1. 自动化质量门禁（`npm run check`）
- `npm run typecheck`（`tsc --noEmit`）：通过（0 errors）
- `npm run lint`（`eslint .`）：通过（0 errors, 0 warnings；核心纯 TS 层零 React 依赖与全仓禁用原生弹窗均受检）
- `npm test`（`vitest run`）：6 个测试文件、73+ 单测全绿，覆盖：
  - Schema 校验、原型链清洗、SemVer 门禁、RFC 7946 GeoJSON（12 项）
  - 确定性 Voronoi 引擎、4,500 格性能预算与活地图演进（13 项）
  - 10 层真矢量 SVG 合法 XML 与 XSS 转义、比例尺防重叠与深色主题文字对比度（11 项）
  - URL 启动模式、`postMessage` 16 指令与源白名单、适配器及 `.worldmap.json` / `BaseMapDocument` 双向兼容（17 项）
  - 四层时序契约、11 种地形剧变与回滚、5 种控制态、8 种线路与弧长裁剪、复杂不透明 ID、盲玩防剧透与中英文 0 费用简报（13 项）
  - 无框架 `mountWorldMap()` Layer 0 缓存零重建、`silent: true` 防死循环、防剧透、跨世界聚焦、提案隔离、`destroy()` 释放与 `bridge:*` 白名单转发（7+ 项）
- `npm run hygiene`（`node scripts/check-hygiene.mjs`）：通过（0 违规，零本机绝对路径、零私网 IP、零密钥、零未受控原生弹窗）
- `npm run build`（`vite build` + `build:runtime`）：通过，产出的 `dist/world-map-runtime.mjs`、`dist/world-map-runtime.css`、`dist/examples/worldloom-bridge-demo.html`、`dist/examples/embed-host-demo.html` 均已验证零 React 泄漏、零外部 CDN。

### 2. 真实浏览器双端实测覆盖项（`vite preview`）
- **Part A · WorldLoom / SillyTavern 双向演示页（`/examples/worldloom-bridge-demo.html`）**：7/7 核心功能实测全通、0 console errors，实测 Layer 0 底图缓存重建次数恒定为 `1`、`setTimeCursor(tick, { silent: true })` 0 误触发防死循环、盲玩防剧透 0 泄露、多世界切换、待落点一键落点与提案回推、`destroy()` 卸载重建均正常。
- **Part B · 独立活地图工作台（`/`）**：桌面 `1440×900` 与移动端 `390×844` / `320×660` 零横向溢出、0 console errors；3 套主题（含深色战术白色政区名与画笔半径胶囊）、城镇/势力 0 费用 AI 地理局势简报预览与复制、`.worldmap.json` 与 WorldLoom `BaseMapDocument` 导出及演示页入口均已核验。
- **收口 4 处极小视觉微调已补齐**：亮色主题 `.wm-*` 按钮文字高对比度、待落点绑定后与同位置活动 Pin 去重防双标签重叠、`formatTickLabel` 保证地图底部时间标签与宿主时钟一致、移动端 `MobileSheet` 展开（`half`/`full`）时隐藏 `ToolDock` 防透底叠影。

### 3. 未测项与明确边界（Coverage Gaps）
- 本轮 4 处极小视觉微调已补齐并由离线单测、Lint、卫生扫描与全仓构建门禁把关，尚未做第二轮重复人工截图走查。
- 自动化浏览器测试环境中沙箱拦截了 SVG 直接落盘下载；SVG 导出内容的 10 层语义分组、合法 XML 闭合、坐标精度、零 `<image>` 与 XSS 转义已由离线 Vitest 单测完整验证。
- 尚未推送至远程 Git 仓库（未执行 `git push`），也尚未部署至线上公网站点。
- 尚未完成用户本人的亲手试用验收（`driver-accepted` 仍为未勾选项）。

## 下一道门（Next Gate）
- **当前停止点**：等待用户亲手试玩独立工作台（`/`）、iframe 联动页（`/examples/embed-host-demo.html`）与 WorldLoom 双向桥接演示页（`/examples/worldloom-bridge-demo.html`），并确认是否满意或提出微调意见。
- **约束**：在收到用户明确试用确认或新需求指令前，不自动滑入 Growth Tracks（如多人协同、独立 NPM 发包或公网云部署）。
