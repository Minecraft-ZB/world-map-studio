# 架空地图生成器（world-map-studio）进度与交接

> 唯一进度账本 · 最后更新：2026-12-20

## 当前阶段
- **状态**：第一期改造（Phase 1）全部完成，通过 `npm run check`（87/87 单测全绿、`src/bridge/` 零改动）与真实浏览器桌面/移动/WorldLoom 联调页 4/4 实测，待用户亲手试玩验收
- **仓库根目录**：`./`（独立静态 Web 应用、纯 TS 核心层与独立离线 ESM 运行时，MIT 开源协议）

## 已拍板的核心决定
1. **地图模型与 3 套主力画风**：世界/大陆级 Voronoi 多边形拓扑图，默认逻辑坐标系 `1600 × 1000`；内置 3 套全 Token 驱动主题（`parchment-fantasy` 精品手绘奇幻图册、`modern-atlas` 策略游戏大地图/现代地形图册、`dark-tactical` 深色发光战术沙盘），零外部字体 CDN 依赖。
2. **双模式融合架构（独立工作台 ↔ WorldLoom / SillyTavern 双向桥接）**：
   - 独立工作室采用 `MapDocumentV1`（`.worldmap.json` / `.wms.json`）+ 统一 `WorldMutation` 演进指令 + `TransientOverlayPin` 临时棋子 + `timeline` 章节快照；
   - 原生支持 WorldLoom 四层时序增量模型（`BaseMapDocument` + `WorldMapSnapshotAtTick`）：Layer 0 静态基准底图离屏缓存一次，Layer 1 地形剧变（11 种 `op` + `revertedAtTick` 回滚）、Layer 2 势力版图（5 种 `controlKind` + 覆灭态）、Layer 3 交通设施（8 种 `kind` + `progress` 弧长实时延伸）、Layer 4 时序活动标注与待落点绑定；
   - 严守 `src/bridge/` 公开契约零破坏、不透明字符串 ID 规范、盲玩防剧透铁律（`spoilers: false` 零泄露未来刻度与机密情报）、0 费用纯本地 AI 地理局势简报（`describeLocationAtTick`）及单向提案流（`onProposeDelta`）。
3. **技术栈与安全红线**：`Vite + TypeScript (strict) + React + Tailwind CSS (v4)`；核心 8 层（`schema / engine / bridge / runtime / renderer / themes / integration / adapters` + 公共出口 `src/sdk.ts`）100% 纯 TS 零 React 依赖；全仓 ESLint + 卫生脚本严禁调用原生 `alert()` / `confirm()` / `prompt()`；运行时采用 `.wm-*` 前缀与 `data-wm-theme="dark" | "light"` 样式隔离，适配 SillyTavern `[popover]` 与 `320px` 极窄屏。

## 里程碑进度
- [x] Stage 1：架构、算法、UX/UI、接口与活地图需求定案
- [x] Stage 2A–2C：工程脚手架、纯 TS 引擎/渲染/集成/适配器、独立活地图工作台 v0.1.0 与 First Playable 多端验收
- [x] Stage 3A–3B：WorldLoom 四层时序桥接契约、无框架 60FPS 离线 ESM 运行时（`dist/world-map-runtime.mjs` + `.css`）、双向文件兼容、0 费用本地 AI 地理简报与联调演示页
- [x] **第一期改造（Phase 1）全部 5 项交付**：
  1. **根治联调页沉海 + 模板防呆 + `examples` 入 typecheck**：修复 `examples/worldloom-bridge-demo.ts` 非法模板参数为 `'single-continent'`（实测稳定产出多块大陆、5 国、17 城、5 条大河）；`noise.ts` / `generator.ts` 增加非法大陆模板静默回退防呆；`tsconfig.json` 纳入 `examples` 与 `vite.runtime.config.ts`。
  2. **双端共享渲染原语 + 3 套画风精修 + 分层缓存**：升级 `labels.ts` 四象限避让与中英文宽测算；新增 NW 315° 立体山影、等高线、沿河斜体中文主干河名、按主题政区色板自动映射（保留用户手动改色）；精修 `dark-tactical`（拉开陆海明度差 + 柔和海岸微光 + 提亮深色 UI 文本/边框对比度）、`parchment-fantasy` 与 `modern-atlas`（策略大地图立体底 + 粗实内描边）；修复 `exportSvg.ts` 图层顺序（`layer-terrain → layer-realms → layer-water`）；`RenderScene` 增量新增 `geographyRevision` / `politicalRevision` / `entityRevision`，主画布拆分为 Layer A 地理缓存与 Layer B 政区缓存。
  3. **活地图导演台布局 + 时间轴 C 位 + `Ctrl+K` 快搜 + 移动端防打架**：桌面取消常驻 288px 左侧栏（画布可视区 ≥ 85%），底部正中落地 `TimelineBar.tsx`（1.8s 章节轮播、可拖可点节点轨与悬停预览、快捷新建、章节覆盖/行内改名/受保护删除、演进日志及切换防误丢四选一非原生弹窗）；左侧改造为 48px 极窄竖向工具条（非选择工具右贴紧凑参数条）；顶栏提供按需「新建 / 重塑底图」抽屉与默认折叠「图层与实体快搜 (`Ctrl+K`)」抽屉（点击即 `focusEntity` 飞镜定位）；移动端（390px/320px）落地底栏单行迷你时间轴 + 轻入口折叠工具、`MobileSheet` 展开防透底、Toast 与右上缩放胶囊垂直错开、画笔默认单指直接绘制（双指平移缩放且 3px 防误触点）及「新建势力」不弹抽屉打断涂色。
  4. **3 档统一缩放分级（LOD）+ 高倍防糊 + WorldLoom 运行时同步**：`viewport.ts` 导出统一 `getZoomLodTier` / `ZOOM_LOD_LABELS_ZH`（`世界 <0.8` / `区域 0.8~2.0` / `细部 >2.0`），同步接入工作台画布、缩放胶囊、SVG 叠层与 WorldLoom 运行时；`scale > 2.0` 启用 15% 边距高分局部视口缓存 + 原生矢量高清叠绘；运行时新增可选 `stylePreset` / `setStylePreset`、修复 `pointermove` 1px 悬停空重绘（改按实体身份键判等）、修复 ≤480px 窄屏撞车并支持触屏轻信息卡。
  5. **高频编辑与交互体验止血**：属性面板全部文本/数值/颜色/权重滑杆改为组件内本地草稿 + 450ms 防抖 / `onBlur` / `Enter` 提交（含中文 IME 保护、值未变零提交、切换/关闭自动 flush），不再冲爆 50 步撤销栈；`hitTest` 支持 `layerVisibility` 隐身层跳过与地理区域 `region` 拾取（直达属性抽屉与 0 费用 AI 地理简报）；`createUndoManager` 仅在历史栈存轻量 `ActiveEditableState`，零深拷贝历史章节快照与 `assets`；动态调优 `MapViewport` 的 `safeInsets` 避让左工具条与底部时间轴。
- [ ] 用户试用验收（`driver-accepted`）：等待用户亲手试玩并确认收口或提出微调意见

## 实测证据汇总

### 1. 自动化质量门禁（`npm run check`）
- `git diff -- src/bridge`：**0 改动**（100% 向后兼容 WorldLoom 现有公开契约）
- `npm run typecheck`（`tsc --noEmit`，含 `examples` 与 `vite.runtime.config.ts`）：通过（0 errors）
- `npm run lint`（`eslint .`）：通过（0 errors, 0 warnings；核心 8 层零 React 依赖与全仓禁用原生 `alert/confirm/prompt` 均受检）
- `npm test`（`vitest run`）：**6 个测试文件 / 87 项单测全绿**（原基线 75 项 + 新增第一期 12 项专项回归用例，覆盖非法模板防沉海、联调页主世界非空多国与深色亮度差、四象限避让与沿河河名及 SVG 图层顺序、3 档 LOD 与 `RenderScene` 分层修订号、撤销栈快照引用隔离与章节 CRUD、`hitTest` 隐身过滤与区域拾取、WorldLoom `stylePreset` 与 1px 零重绘及盲玩防剧透）
- `npm run hygiene`（`node scripts/check-hygiene.mjs`）：通过（105 files / 0 违规，零本机绝对路径、零私网 IP、零密钥、零未受控原生弹窗）
- `npm run build`（`vite build` + `build:runtime`）：通过，完整产出 `dist/index.html`、`dist/world-map-runtime.mjs`（0 React / `react-dom` 符号）、`dist/world-map-runtime.css`、`dist/examples/worldloom-bridge-demo.html`、`dist/examples/embed-host-demo.html`。

### 2. 真实浏览器实测覆盖项（`vite preview`，4/4 全部通过，0 console errors）
- **桌面端活地图导演台（`/`）**：确认画布首屏可视区 ≥ 85%、底部时间轴 C 位轮播/拖轨/悬停卡、48px 左侧竖向工具条、按需底图生成抽屉、`Ctrl+K` 图层与实体快搜飞镜定位、缩放胶囊 LOD 中文标签（`世界`/`区域`/`细部`）、属性面板文本输入 450ms 防抖单步合并撤销、章节未存改动四选一防误丢弹窗、关闭图层防误点与点击地理区域打开 0 费用 AI 简报全部过关。
- **移动端窄屏（`390px` / `320px`）**：零横向溢出，底部单行迷你时间轴与编辑工具入口零叠压、`MobileSheet` 展开防透底、Toast 与右上缩放胶囊垂直错开、默认单指绘制画笔顺手且「新建势力」不弹抽屉打断涂色。
- **WorldLoom 双向联调页（`/examples/worldloom-bridge-demo.html`）**：彻底根治底图沉海，主世界多块大陆/多国/城镇/大河清晰饱满，深色沙盘海岸微光与陆海对比度显著提升，盲玩防剧透、多世界切换、1px 悬停零多余重绘与触屏信息卡全部正常。

### 3. 未测项与明确边界（Coverage Gaps）
- 真实浏览器验收后顺手补齐的最后 1 处深色 UI 次级文字与边框色阶提亮（`src/themes/darkTactical.ts`）已通过离线单测与全仓构建门禁，未再单独补拍截图。
- 尚未执行 `git push` 或公网部署。
- 尚未完成用户本人亲手试用确认（`driver-accepted` 仍为未勾选项）。
- 第二期 / 第三期扩展功能（如自定义笔刷高级编排、跨世界联动深化、独立发包等）严格保持冻结未偷跑。

## 下一道门（Next Gate）
- **当前停止点**：等待用户亲手试玩第一期改造后的独立工作台（`/`）、iframe 联动页（`/examples/embed-host-demo.html`）与 WorldLoom 双向桥接演示页（`/examples/worldloom-bridge-demo.html`），并确认 `driver-accepted` 或提出微调意见。
- **约束**：在收到用户明确试用确认或新需求指令前，不推进二/三期功能，不执行 `git push` 或公网部署。
