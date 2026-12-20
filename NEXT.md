# 架空地图生成器（world-map-studio）进度与交接

> 唯一进度账本 · 最后更新：2026-12-20

## 当前阶段
- **状态**：第二期改造（Phase 2）+ **超大高清底图与 AVIF 定向热修**全部完成，通过 `npm run check`（109/109 单测全绿、`src/bridge/` 与 `package.json` 严守 0 改动）与真实浏览器 8K 高清 8x 锐度/快速切片实测，待用户用真实 14K PNG 与 9MB AVIF 亲手复测确认
- **仓库根目录**：`./`（独立静态 Web 应用、纯 TS 核心层与独立离线 ESM 运行时，MIT 开源协议）

## 已拍板的核心决定
1. **地图模型与 4 套主力画风**：支持程序化大世界、空白海洋手绘与 70MB+ 超高清图片底图三轨创作，默认逻辑坐标系 `1600 × 1000`；内置 4 套全 Token 驱动主题（`parchment-fantasy` 精品手绘奇幻图册、`modern-atlas` 策略游戏大地图/现代地形图册、`dark-tactical` 深色发光战术沙盘、`tracing-overlay` 透明描图轻风格），零外部字体 CDN 依赖。
2. **无限递归图谱树 + 纵向立体层（Z-Layer）+ 二进制资产池**：
   - `AtlasManifest` / `MapNodeStub` / `BoundaryAnchor` 支持按需懒钻取（`stub → materialized`），自动采集父级外部公路/铁路/航线/水系方位并投影至子图四边路牌，通过可插拔 `MapGeneratorPlugin` 注册表扩展生成能力；
   - 纵向 `ZLayer`（`surface` / `bathymetry` / `subterranean` / `sky` / 建筑 `floor` `2F/1F/B1`）配合洋葱皮透视参照与连续 5 档海深（`shoal/shelf/slope/basin/trench`），非地表层实体独立存储不污染地表；
   - 破 20MB 瓶颈：IndexedDB v2 三表存储（`summaries` / `nodes` / `blobs`）+ 零第三方依赖纯 TS `.worldmap.zip` 切片归档（大图片 ZIP `STORE` 无损直存、不进 Base64 / `JSON.parse`）+ 512px 瓦片金字塔与 64 项显存 LRU 回收。
3. **双模式融合架构（独立工作台 ↔ WorldLoom / SillyTavern 双向桥接）**：
   - 独立工作室支持双轨导出（高保真 `.worldmap.zip` 完整工程包 + 轻量 `.worldmap.json` / 多节点 WorldLoom `BaseMapDocument[]` 同步包）；
   - 严守 `src/bridge/` 公开契约 0 字节改动、不透明 `worldKey`/`regionId`/`placeId` 规范、盲玩防剧透铁律（`spoilers: false`）与 0 费用本地 AI 地理简报，并通过 `BaseMapDocument.geometry` 可选增量槽位透传 `backdropImage`、`bathymetry` 与 `stylePreset`（含 `tracing-overlay`）。
4. **技术栈与安全红线**：`Vite + TypeScript (strict) + React + Tailwind CSS (v4)`；零新增第三方依赖（`package.json` 0 改动）；核心 8 层（`schema / engine / bridge / runtime / renderer / themes / integration / adapters` + 公共出口 `src/sdk.ts`）100% 纯 TS 零 React 依赖；全仓 ESLint + 卫生脚本严禁原生 `alert()` / `confirm()` / `prompt()`、外部 CDN、本机绝对路径与私网 IP。

## 里程碑进度
- [x] Stage 1：架构、算法、UX/UI、接口与活地图需求定案
- [x] Stage 2A–2C：工程脚手架、纯 TS 引擎/渲染/集成/适配器、独立活地图工作台 v0.1.0 与 First Playable 多端验收
- [x] Stage 3A–3B：WorldLoom 四层时序桥接契约、无框架 60FPS 离线 ESM 运行时（`dist/world-map-runtime.mjs` + `.css`）、双向文件兼容、0 费用本地 AI 地理简报与联调演示页
- [x] **第一期改造（Phase 1）全部 5 项交付**：根治联调页沉海与模板防呆；双端共享渲染原语与 3 套画风精修+分层缓存；活地图导演台布局（底部 C 位时间轴、48px 左工具条、`Ctrl+K` 快搜、移动端防打架）；3 档统一 LOD 与高倍局部视口缓存；450ms 属性防抖防撤销栈爆炸与轻量 Undo/Redo。
- [x] **第二期改造（Phase 2：万能立体底座 + 核心体验升级）全部 6 项交付**：
  1. **超清原图底图流 + 第 4 套「透明描图 (`tracing-overlay`)」主题 + 512px 瓦片金字塔**：三步渐进导图（读取 → 秒出 `<=2048px` 概览即刻渲染 → 后台静默切 512px 瓦片入 IndexedDB v2 `blobs` 池），配合 64 项 LRU 显存 `close()` 回收、透明度/明暗度/比例尺校准滑杆与「一键切换透明描图风」；有底图时自动隐藏程序陆海底色忠实透出原画。
  2. **破 20MB 二进制资产池 + 零依赖 `.worldmap.zip` + 双轨导出/自动识别导入**：IndexedDB v2 三表升级（无损迁移 v1、`list()` 仅读 KB 级 `summaries` 防 OOM）；纯 TS 标准 PKZIP 打包/切片解包（支持 70MB–500MB+ 无损直存、防路径穿越）；导出弹窗提供「完整高保真工程包 `.worldmap.zip`」与「轻量同步包 `.worldmap.json` / 多节点勾选 WorldLoom `BaseMapDocument[]`」双轨卡片及实时体积估算。
  3. **无限按需懒生成递归地图树 + 四边外部路口锚点 + 面包屑钻取**：`AtlasManifest` + `MapGeneratorPlugin` 注册表（内置 `procedural-world` / `blank-ocean` / `image-backdrop` / `child-skeleton`）；选中城镇顶部「内部空间」支持「创建内部详图（自动承接外部路口）」与「贴入现成详图」，画布四边绘制方向路牌，已展开城镇亮小角标且支持双击潜入；顶栏大世界保持空白，钻入后弹出居中面包屑胶囊（超 3 级 `…` 折叠、`Backspace` 返回）并在 `Ctrl+K` 提供「图谱树」Tab 跨层直达。
  4. **连续海深双态 + 右侧极简纵向电梯条 + 洋葱皮透视**：盘活海洋 5 档测深（浅滩→大陆架→大陆坡→深海盆→极深海沟）与等深线，海深视角陆地退为暗剪影、悬停海面实时显示 `水深约 X m · 海深区`；右侧 38px 纵向电梯条默认仅显已激活层并支持 `+` 一键开启海深/地下/空岛及建筑 `2F/1F/B1`、抽屉展开平滑避让、移动端收为单圆钮，底部附 `0–60%` 洋葱皮透视参照（参照层锁定防误点），非地表层标注/实体独立存储不污染地表。
  5. **空白海洋手绘 + 60FPS 分形锯齿笔刷 + 根治单格编辑蝴蝶效应**：新增 `blank-ocean` 模板（0 陆 0 国 0 城，生成即自动切锯齿地形画笔）；`terrain:modify` 支持 `jagged` 自然海岸分形锯齿与拖拽期 `skipHydrology: true` 丝滑预览、松手统一水文重算与单步撤销；山林符号与初始政区归属改为格级确定性哈希锚定，改 1 格不再牵动远方国家疆界与山树位置。
  6. **时代预设瘦身 + 现代要素（机场/高空航线）+ 聚落阶梯 + WorldLoom 0 回归增量**：新增奇幻古典/蒸汽工业/现代近未来/自由混搭四档时代预设，工具条优先呈现常用 5–6 项并收拢「更多 ▾」；完整支持 `airport`（机场）与 `air_lane`（跨海拱弧 + 贴地投影 + 飞机剪影 + 远景枢纽 LOD 过滤），拉大 `village` 与 `town` 视觉区分度；WorldLoom 运行时零破坏 `src/bridge/`，增量支持 `tracing-overlay`、`backdropImage`、`bathymetry` 与 `airport`。
- [x] **第二期定向热修（AVIF 全链路 + 14K 超清底图放大锐利）**：
  1. **全面支持 AVIF（`image/avif` / `.avif`）**：`imageTilePyramid.ts` 新增 `image/avif` 与 ISO BMFF（`ftyp` + `avif`/`avis`/`mif1` + `ispe`）魔数探测及浏览器原生 `createImageBitmap`/`HTMLImageElement` 尺寸兜底；`zipArchive.ts` 补齐 `image/avif <-> avif` 映射；`validate.ts` 安全 `data:` 正则补齐 `avif`；`LeftPanel.tsx` / `InspectorDrawer.tsx` 文件选择器显式包含 `.avif,image/avif`。
  2. **根治超大高清底图放大模糊**：`ingestBackdropImage` / `slicePyramidInBackground` 改为**优先只解码原图 1 次**并复用给概览图与全部 512px 瓦片（切片完立刻 `close()` 释放显存）；新增 `onPartialPyramid` 逐批/逐层增量推送 + `getPriorityViewport` 视口优先切高清瓦片；概览与瓦片画质提至 `2560px / 0.92` 与 `0.94`；选层阈值从 `0.88` 提至 `>= 1.0` 并增加次一级高清瓦片优雅回退；导入自动按原图真实长宽比居中适配 `bounds`（不再把非 16:10 地图硬压变形）；新增 `computeDynamicMaxZoom` 按原图原生分辨率动态放宽缩放上限至最高 `16x`（14K 可放大至 14x–16x 清晰看 1:1 细节）。
- [ ] 用户试用验收（`driver-accepted`）：等待用户用真实 14K PNG 与 9MB AVIF 亲手复测并确认收口

## 实测证据汇总

### 1. 自动化质量门禁（`npm run check`）
- `git diff -- src/bridge`：**严格 0 字节改动**（100% 向后兼容 WorldLoom 现有公开契约）
- `git diff -- package.json`：**严格 0 字节改动**（零新增第三方依赖）
- `npm run typecheck`（`tsc --noEmit`）：通过（0 errors）
- `npm run lint`（`eslint .`）：通过（0 errors, 0 warnings；核心 8 层零 React 导入与全仓禁用原生弹窗均受检）
- `npm test`（`vitest run`）：**10 个测试文件 / 109 项单测 109/109 全绿**（在 104 项二期基线上新增 5 项热修回归用例 `tests/adapters/phase2-hotfix-avif-14k.test.ts`：AVIF `ftyp`/`ispe` 魔数探测与 `.worldmap.zip` 往返、14K `14594×8322` 四层金字塔规划与单次解码 `createImageBitmap` 仅调 1 次 + `close()` 释放 + `onPartialPyramid` 逐层回调、选层阈值 `>= 1.0` 与多级回退、原图等比 `bounds` 与 `computeDynamicMaxZoom` 动态 16x 上限）
- `npm run hygiene`（`node scripts/check-hygiene.mjs`）：通过（118 files / 0 违规）
- `npm run build` + `build:runtime`：通过，完整产出 `dist/index.html`、`dist/world-map-runtime.mjs`（455.81 kB，0 React / `react-dom` 签名）、`dist/world-map-runtime.css`、`dist/examples/worldloom-bridge-demo.html`、`dist/examples/embed-host-demo.html`。

### 2. 真实浏览器全流程验收（`vite preview`，6/6 全部通过，0 console errors）
- **超清底图与透明描图**：实测双轨「新建 / 底图」抽屉拖入本地原图、三阶段进度条秒出预览、一键切换 `tracing-overlay` 透出原画、透明度/明暗度/比例尺实时响应。
- **双轨导出与导入**：实测「完整高保真工程包（`.worldmap.zip`）」与「轻量同步包 / 多节点 WorldLoom 基准底图组」实时体积估算与文件下载导入无报错。
- **按需子图潜入与四边路口锚点**：实测大世界顶栏零面包屑干扰、点击城镇「内部空间 → 创建内部详图」自动承接父级外部路口路牌、已展开城镇亮角标且双击潜入、面包屑跨层直达与 `Ctrl+K` 图谱树、`Backspace` 返回上级均正常。
- **纵向海深视角与洋葱皮**：实测右侧电梯条开启并切换 `海深 / 海床`（5 档测深色带 + 暗陆剪影 + 悬停海面实时水深读数）、`0–60%` 洋葱皮透视参照及非地表层标注隔离不污染地表。
- **空白海手绘与现代时代预设**：实测 `blank-ocean` 自动切换自然海岸锯齿画笔流畅涂抹造陆、切换「现代近未来」时代预设工具条瘦身及机场/高空飞行航线绘制正常。
- **移动端窄屏（`390px` / `320px`）与 WorldLoom 联调页**：零横向溢出，手机端单圆钮立体层浮层与工具条/迷你时间轴零叠压；`/examples/worldloom-bridge-demo.html` 0 回归全通。

- **定向热修实测（8K `8192×4608` 16:9 PNG，0 console errors）**：概览出图 `751ms`，全量 512px 瓦片金字塔约 `1s` 即达 `100%`；16:9 原图等比居中零拉伸；动态放大至 `800%`（14K 可自动放宽至 14x–16x），细小 `18pt` 微字与 2px 同心标靶边缘锐利无模糊，`.worldmap.zip` 导出正常；文件选择器 `accept` 已确认显式包含 `image/avif` 与 `.avif`，损坏 AVIF 占位文件被优雅拦截并保留当前底图无崩溃。

### 3. 未测项与明确边界（Coverage Gaps）
- 真实浏览器沙箱内缺少本地现成的真编码 `.avif` 样本文件且 WebCodecs 编码器在 Worker 沙箱受限，因此**真实 9MB AVIF 图像在浏览器内的完整原生解码与 8x–12x 视觉锐度**需待用户用本地真 `.avif` 文件亲手点开复测（离线单测已完整覆盖 AVIF 魔数嗅探、Schema 放行、ZIP 往返与模拟单次解码流程）。
- 真实浏览器 6/6 验收后的 4 处细节精修（子图面包屑桌面端下沉居中防 1440px 碰撞与 Toast 错位、右侧电梯条避让距离增至 16px 呼吸空隙、主题颜色切换 CSS 过渡收紧至 150ms、海深视角缩小 50%–75% 外缘无缝延展）已通过单测、ESLint、卫生脚本与全仓重建门禁，未再单独补拍二次截图。
- 尚未执行 `git push` 或公网部署。
- 第三期 / 第四期规划能力保持冻结未偷跑。
- 尚未完成用户本人亲手试用确认（`driver-accepted` 仍为未勾选项）。

## 下一道门（Next Gate）
- **当前停止点**：等待用户亲手试玩第二期改造后的独立工作台（`/`）、iframe 联动页（`/examples/embed-host-demo.html`）与 WorldLoom 双向桥接演示页（`/examples/worldloom-bridge-demo.html`），并确认 `driver-accepted` 或提出微调意见。
- **约束**：在收到用户明确试用确认或新需求指令前，不推进三/四期功能，不执行 `git push` 或公网部署。
