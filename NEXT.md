# 架空地图生成器（world-map-studio）进度与交接

> 唯一进度账本 · 最后更新：2026-12-21

## 当前阶段
- **状态**：**底图二次创作与多线程零等待切片升级（Phase 3）**全部完成，通过 `npm run check`（12 套件 / 123 项单测全绿、`src/bridge/` 与 `package.json` 严守 0 改动）与真实浏览器 8K 干净画布导图、魔棒/多边形/自由画笔圈地、AI 1:1 无损分块提取去重及 WorldLoom 0 回归全流程实测，待用户亲手试玩确认（`driver-accepted`）
- **仓库根目录**：`./`（独立静态 Web 应用、纯 TS 核心层与独立离线 ESM 运行时，MIT 开源协议）

## 已拍板的核心决定
1. **地图模型与 4 套主力画风**：支持程序化大世界、空白海洋手绘与 70MB+ 超高清图片底图三轨创作，默认逻辑坐标系 `1600 × 1000`；内置 4 套全 Token 驱动主题（`parchment-fantasy` 精品手绘奇幻图册、`modern-atlas` 策略游戏大地图/现代地形图册、`dark-tactical` 深色发光战术沙盘、`tracing-overlay` 透明描图轻风格），零外部字体 CDN 依赖。
2. **底图二次创作与真多线程超大图管线**：
   - **零等待原图 1:1 直绘 + Web Worker 并发切片池 + 批量写盘**：导入大图单次解码出 `liveSourceImage` 内存原图，只要当前放大层级所需硬盘瓦片尚未就绪即按视口反算原图精确矩形 `(sx, sy, sw, sh)` 单次直绘 100% 原始像素；后台弹性拉起 2～6 个 Vite 模块 Worker 线程（`tileSlice.worker.ts`）并行切片编码与 SHA-256 校验（最高原生层优先无损 PNG / 0.97 极高画质保真，>48MP 启用行条带零拷贝传输防显存爆表），按 48 块/批通过 `IndexedDbStorageAdapter.putBlobsBatch` 单事务写盘，100% 落盘后通过 `onLiveSourceReleased` 微任务安全交接并 `close()` 释放显存。
   - **干净底图自由圈地 + 魔棒吸色 + 多边形套索**：导图默认「以该图新建干净画布」（清空假大陆/假实体并自动切 `tracing-overlay`），亦支持「仅替换底图图片」；在底图或空白画布下彻底解除旧大陆陆地锁，支持全画布自由涂抹、橡皮擦全清、多边形套索圈地（含多块飞地 `realm:addPolygon` / `realm:clearCustomGeometry`）与纯 TS 本地魔棒泛洪抽轮廓（`magicWand.ts`，可调容差默认 24 + Douglas-Peucker 简化），自定义多边形直接汇入 `scene.realms[i].polygons`，在 `src/bridge/` 0 改动前提下无损导出给 WorldLoom。
   - **免配 Key AI 1:1 无损识图流（`aiMapExtract.ts` + `AiExtractModal.tsx`）**：支持导出带全局坐标尺的宏观全局参考图，以及严禁缩图的**原图 1:1 无损网格分块**（默认 8% 重叠防切字，支持单块 PNG 或零依赖一键 `.zip` 打包）与**画布拖框 1:1 局部无损裁切**；内置支持附带世界书/已知地名清单的结构化提示词复制，以及一键粘贴 AI 回复（自动剥离 Markdown 代码块、清洗原型链、增量同名+近距去重合并、保护 `locked` 手动对象、单条 `world:batch` 一步 `Ctrl+Z` 撤销）。
3. **无限递归图谱树 + 纵向立体层（Z-Layer）+ 二进制资产池**：
   - `AtlasManifest` / `MapNodeStub` / `BoundaryAnchor` 支持按需懒钻取（`stub → materialized`），自动采集父级外部公路/铁路/航线/水系方位并投影至子图四边路牌，通过可插拔 `MapGeneratorPlugin` 注册表扩展生成能力；
   - 纵向 `ZLayer`（`surface` / `bathymetry` / `subterranean` / `sky` / 建筑 `floor` `2F/1F/B1`）配合洋葱皮透视参照与连续 5 档海深（`shoal/shelf/slope/basin/trench`），非地表层实体独立存储不污染地表；
   - 破 20MB 瓶颈：IndexedDB v2 三表存储（`summaries` / `nodes` / `blobs`）+ 零第三方依赖纯 TS `.worldmap.zip` 切片归档（大图片 ZIP `STORE` 无损直存、不进 Base64 / `JSON.parse`）+ 512px 瓦片金字塔与 64 项显存 LRU 回收。
4. **双模式融合架构（独立工作台 ↔ WorldLoom / SillyTavern 双向桥接）**：
   - 独立工作室支持双轨导出（高保真 `.worldmap.zip` 完整工程包 + 轻量 `.worldmap.json` / 多节点 WorldLoom `BaseMapDocument[]` 同步包）；
   - 严守 `src/bridge/` 公开契约 0 字节改动、不透明 `worldKey`/`regionId`/`placeId` 规范、盲玩防剧透铁律（`spoilers: false`）与 0 费用本地 AI 地理简报，并通过 `BaseMapDocument.geometry` 可选增量槽位透传 `backdropImage`、`bathymetry` 与 `stylePreset`（含 `tracing-overlay`）。
5. **技术栈与安全红线**：`Vite + TypeScript (strict) + React + Tailwind CSS (v4)`；零新增第三方依赖（`package.json` 0 改动）；核心 8 层（`schema / engine / bridge / runtime / renderer / themes / integration / adapters` + 公共出口 `src/sdk.ts`）100% 纯 TS 零 React 依赖；全仓 ESLint + 卫生脚本严禁原生 `alert()` / `confirm()` / `prompt()`、外部 CDN、本机绝对路径与私网 IP。

## 里程碑进度
- [x] Stage 1：架构、算法、UX/UI、接口与活地图需求定案
- [x] Stage 2A–2C：工程脚手架、纯 TS 引擎/渲染/集成/适配器、独立活地图工作台 v0.1.0 与 First Playable 多端验收
- [x] Stage 3A–3B：WorldLoom 四层时序桥接契约、无框架 60FPS 离线 ESM 运行时（`dist/world-map-runtime.mjs` + `.css`）、双向文件兼容、0 费用本地 AI 地理简报与联调演示页
- [x] **第一期改造（Phase 1）全部 5 项交付**：根治联调页沉海与模板防呆；双端共享渲染原语与 3 套画风精修+分层缓存；活地图导演台布局（底部 C 位时间轴、48px 左工具条、`Ctrl+K` 快搜、移动端防打架）；3 档统一 LOD 与高倍局部视口缓存；450ms 属性防抖防撤销栈爆炸与轻量 Undo/Redo。
- [x] **第二期改造（Phase 2：万能立体底座 + 核心体验升级）全部 6 项交付** + **AVIF & 14K 超清热修**：IndexedDB v2 三表二进制池、纯 TS `.worldmap.zip` 破 20MB 归档、512px 瓦片金字塔、无限递归图谱树与四边路口锚点、`ZLayer` 纵向电梯条与 5 档海深洋葱皮、`tracing-overlay` 透明描图、`blank-ocean` 分形锯齿画笔、时代预设 + 机场/飞行航线、以及全链路 `image/avif` 支持与等比动态 16x 缩放。
- [x] **底图二次创作与多线程零等待切片升级（Phase 3）全部 3 项交付**：
  1. **真多线程 Worker 切片池 + 单事务批量写盘 + 第 1 秒 1:1 锐利直绘**：新增 `src/adapters/tileSlice.worker.ts` 弹性 2～6 线程并行切片编码（顶层无损 PNG / `0.97` 高保真、`>48MP` 行条带零拷贝防 OOM、无 Worker 环境安全回退主线程、结束全量 `terminate()`）；`IndexedDbStorageAdapter.putBlobsBatch` 单 `readwrite` 事务批量落盘（将数百次磁盘提交压减至十余次）；`ingestBackdropImage` 同步暴露 `liveSourceImage` 供 `drawBackdropToContext` 在硬盘瓦片就绪前直接输出 100% 原始像素，落盘后无闪切回瓦片并安全释放显存。
  2. **干净画布导图流 + 全画布自由势力画笔 + 多边形套索 + 本地魔棒吸色**：`LeftPanel.tsx` 导图默认「以该图新建干净画布」（支持切「仅替换底图图片」）；`src/engine/mutations.ts`、`src/engine/generator.ts` 与 `src/renderer/canvasRenderer.ts` 在底图/空白画布下彻底解锁旧大陆限制与裁剪，修复橡皮擦全清涂抹势力残留旧缓存多边形的缺陷；新增 `realm:addPolygon` / `realm:clearCustomGeometry` 与纯 TS 魔棒 `src/adapters/magicWand.ts`，左侧势力工具条集成 `涂抹画笔 | 多边形圈地 | 魔棒吸色 | 橡皮擦` 四模式，自定义多边形经 `src/bridge/converter.ts` 0 改动直出 WorldLoom。
  3. **免配 Key AI 1:1 无损分块坐标尺导出 + 一键粘贴去重落位**：新增纯 TS `src/adapters/aiMapExtract.ts` 与三步向导弹窗 `src/ui/AiExtractModal.tsx`（在「新建 / 底图」与「导入导出」双入口可达），支持宏观全局坐标尺参考图、严禁缩图的原图 1:1 无损网格分块（8% 重叠、四边印整图全局坐标尺、单块下载或零依赖 `.zip` 打包）与画布拖框 1:1 局部无损裁切；支持附带世界书清单的提示词复制、Markdown 围栏/原型链容错解析、跨分块同名+近距增量去重合并（保留 `locked` 对象）以及单步 `Ctrl+Z` 完整撤销。
- [ ] 用户试用验收（`driver-accepted`）：等待用户用真实超清原图亲手试玩魔棒/多边形圈地、多线程秒开与 AI 1:1 分块落位并确认收口

## 实测证据汇总

### 1. 自动化质量门禁（`npm run check`）
- `git diff -- src/bridge`：**严格 0 字节改动**（100% 向后兼容 WorldLoom 现有公开契约）
- `git diff -- package.json`：**严格 0 字节改动**（零新增第三方依赖）
- `npm run typecheck`（`tsc --noEmit`）：通过（0 errors）
- `npm run lint`（`eslint .`）：通过（0 errors, 0 warnings；核心 8 层零 React 导入与全仓禁用原生弹窗均受检）
- `npm test`（`vitest run`）：**12 个测试文件 / 123 项单测 123/123 全绿**（新增 `tests/adapters/phase3-worker-wand-ai.test.ts` 11 用例与 `tests/engine/phase3-backdrop-realms.test.ts` 3 用例，覆盖 `putBlobsBatch` 单事务批写、`liveSourceImage` 1:1 裁切直绘与交接释放、无 Worker 安全回退、空白底图全画布涂抹与橡皮擦全清、`realm:addPolygon` 飞地/孔洞/清除与 `mapDocumentToBaseMap` 导出保真、`magicWand` 离线泛洪抽轮廓、以及 `aiMapExtract` 14K/8K/小图 1:1 分块换算、ZIP 魔数、原型链清洗、增量去重、`locked` 保护与一步 `undo()`）
- `npm run hygiene`（`node scripts/check-hygiene.mjs`）：通过（124 files / 0 违规）
- `npm run build` + `build:runtime`：通过，完整产出 `dist/index.html`、`dist/assets/tileSlice.worker-*.js`、`dist/world-map-runtime.mjs`（0 React / `react-dom` 签名）、`dist/world-map-runtime.css`、`dist/examples/worldloom-bridge-demo.html`、`dist/examples/embed-host-demo.html`。

### 2. 真实浏览器全流程验收（`vite preview`，5/5 全部通过，0 console errors / 0 page errors）
- **8K 干净画布导图与秒开锐度**：导入 `8192×4608` 多色测试地图（默认模式 A「以该图新建干净画布」），确认清空旧假大陆与假实体（`Ctrl+K` 0 残留）并自动切换 `tracing-overlay`；后台多线程 Worker 切片仅约 **`701 ms`** 即达 `100%`；放大至 **`800%`** 查看 `18pt` 微字与细线清晰锐利无模糊。
- **魔棒吸色 + 多边形圈地 + 自由势力画笔/橡皮擦 + WorldLoom 导出**：左侧势力工具四模式子条正常；魔棒吸色（默认容差 24）一键提取黄色大区为封闭势力多边形；多边形套索点击 4 点「闭合完成」建新势力；自由画笔可在深蓝海面自由涂抹（确认无陆地锁）并可用橡皮擦局部擦除；导出 WorldLoom `BaseMapDocument`（`147,982` 字节）无报错。
- **AI 智能识图提取（免配 Key）全链路**：验证宏观全局图与 `8192×4608` 自动规划 `3×2` 共 6 块（8% 重叠）1:1 无损分块，一键导出 `.zip`（`1,520,697` 字节）成功；填入已知地名清单复制提示词成功；粘贴 Markdown 包裹的模拟 AI JSON 一次性精准落位 1 势力 + 2 城 + 1 铁路；二次粘贴重叠分块 JSON 正确提示 `+1 新增 / 1 去重保护` 不建重复港口；按 1 次 `撤销 (Ctrl+Z)` 干净撤回整批新增城镇且保留首批数据。
- **WorldLoom 联调演示页 0 回归**：`/examples/worldloom-bridge-demo.html` HTTP 200 且 0 报错，深色大陆、海岸微光、5 国版图与水系清晰可见，拖动时间轴 `Layer 0` 底图重建恒定为 `1`、`onTimeCursorChange` 恒定为 `0`，盲玩防剧透开关正常。

### 3. 未测项与明确边界（Coverage Gaps）
- 真实浏览器截图复核时发现多边形套索、魔棒与 AI 落位默认启用了 `smoothPasses: 1` 导致直角边界被轻度切角，已在截屏后调整为 `smoothPasses: 0`（保留精准顶点）并重跑全量 `npm run check` 门禁验证，未再单独重跑二次截屏。
- 真实浏览器测试样本为 `8192×4608` PNG；超大规模 `14K+`（`14594×8322` / 76MB+ PNG）与真实编码 `.avif` 在真实浏览器内的最终内存峰值、Worker 切片耗时及视觉锐度，需待用户用本地真实原图亲手复测（14K 四层金字塔、行条带传输、批量写盘与 AVIF 魔数/ZIP 往返已由离线单测覆盖）。
- AI 识图向导的画布拖框 1:1 局部裁切仅验证了按钮入口与 `computeCropPixelRectFromWorldBounds` 离线单测精度，未在浏览器中模拟实际鼠标拖拽选框导出。
- 尚未执行 `git push` 或公网部署；尚未获得用户本人确认（`driver-accepted` 仍为未勾选项）。

## 下一道门（Next Gate）
- **当前停止点**：等待用户亲手打开本地预览（`/` 与 `/examples/worldloom-bridge-demo.html`），用真实超高清 PNG / AVIF 原图实测干净画布导图、秒开锐度、魔棒/多边形圈地与 AI 1:1 无损分块识图，并确认 `driver-accepted` 或提出微调意见。
- **约束**：在收到用户明确试用确认或新需求指令前，不推进后续规划，不执行 `git push` 或公网部署。
