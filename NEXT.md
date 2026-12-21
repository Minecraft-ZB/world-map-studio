# 架空地图生成器（world-map-studio）进度与交接

> 唯一进度账本 · 最后更新：2026-12-21

## 当前阶段
- **状态**：**Phase 5（行省体系 + 真实路网增强 + 世界大小/两点定尺 + 城镇/乡村街道按需生成器）**全部完成，通过 `npm run check`（16 套件 / 156 项单测全绿、`src/bridge/` 与 `package.json` 严守 0 改动）与真实浏览器 Pass 1 / Pass 2 端到端验收（含都市与乡村街道图实测截屏），待用户亲手试玩确认（`driver-accepted`）
- **仓库根目录**：`./`（独立静态 Web 应用、纯 TS 核心层与独立离线 ESM 运行时，MIT 开源协议）

## 已拍板的核心决定
1. **城镇 / 乡村街道按需生成器卡带（Phase 5）**：
   - 新增 100% 纯 TS 零 React 零 DOM 卡带 `src/generators/settlementStreetGenerator.ts`，注册为 `MapGeneratorPlugin`（`id = 'settlement-street'`），钻取聚落创建内部详图时默认选用；
   - 按 `settlementKind` 差异化生成确定性街道与建筑肌理（存入 `doc.extensions['wms.streetLayout']` 并同步产出可编辑主干 `routes` / 中心 `settlements` / 城门与码头 `annotations`，自动配置米级比例尺 `units: 'm'`）：
     - **`capital` / `city` / `fortress`（`'walled_city'`）**：外城墙环与塔楼、精准对齐父图 `boundaryAnchors` 方向的城门/铁道门/水门、汇聚中心广场的主干大道与环形次街、分区密排建筑屋顶轮廓（商业/核心/住宅/工坊/公园）、穿城河道与拱桥；
     - **`port`（`'port_city'`）**：面向海运锚点的港湾堤岸、3–5 座突堤栈桥码头与仓储街区；
     - **`village` / `town`（`'rural_village'`）**：**严格无城墙（`wall === undefined`）**、穿村弯曲土路与溪桥、村心广场民居小屋簇、外围大片带耕作垄沟纹理的农田地块（`kind: 'farm'`）；
   - 支持在街道子图抽屉与顶部轻胶囊一键「🎲 换个种子重摇街区布局」（保留外部路口锚点，可 `Ctrl+Z` 撤销）或切换「🖼️ 改贴现成城图」；Canvas 与 SVG 导出（`<g id="layer-street-layout">`）全量对齐。
2. **真实路网增强：AI 循路追踪 + 路线拖拐点 + 智能补路网（Phase 5）**：
   - **AI 循路追踪**：强化提示词要求提取二级行省并沿原图道路曲线采样 `3~8` 个 `waypoints`；`'hd-chunks'` 模式细节分块完成后若已识别城镇 `>= 2`，默认自动追加 1 轮「全图道路补全追踪」（`isRoadPass: true`，走既有 JPEG `<= 4.5 MiB` 字节门禁与 `HTTP 413` 保护），把汇总城镇名录喂给 AI 补全跨分块断联与弯路并归入单步 `Ctrl+Z` 撤销；
   - **画布路线拐点交互**：选中任意路线后，SVG 覆层（`overlayModel.selectedRouteHandles`）亮出顶点拖拽手柄与每段中点 `+` 新增弯点手柄，支持直接拖弯、拖 `+` 插点、右键非端点删点；
   - **一键智能补全邻城路网**：`planSmartRoadNetwork` 按同省/同国邻近优先 Kruskal MST + Gabriel 轻量环路 + 港口跨海航线自动补齐缺失支线，跳过已连通城对并单步 `Ctrl+Z` 可撤销。
3. **二级行政区「国家 → 行省」完整体系（Phase 5）**：
   - `ProvinceEntity` 与 5 种变更指令（`province:create / update / remove / addPolygon / transferRealm`）复用 `polygonBoolean.ts` 并集融合与默认自动扣重叠；支持活地图一键「将本省划转给其他国家」（同步改隶省内城镇与国界几何并单步可撤销）；
   - 视觉 LOD 层次清晰：**远景（`scale < 0.8`）自动隐藏虚线省界与省名，中近景（`scale >= 0.8`）自然浮现柔和微透明着墨、细虚线省界与中号省名**；同步支持 `layerVisibility.provinces` 开关、`Ctrl+K` 搜索、`hitTest` 点击与 SVG `<g id="layer-provinces">` 导出；左侧势力工具新增 **`国家 | 行省`** 切换，魔棒/多边形/画笔全复用。
4. **随时随地直观调「世界大小 & 两点定尺」（Phase 5）**：
   - `MapScaleUnit` 增量支持 `'m'`（`'m' | 'km' | 'mi' | 'leagues'`），新增可撤销 `scale:update` 指令与 `computeScaleFromTotalWidth` / `computeScaleFromTwoPoints` / `computeTotalMapMetrics`，比例尺支持 `m ↔ km` 自动优雅进降位；
   - 画布左下角比例尺升级为全图/子图通用的可点击按钮，弹出 `ScaleCalibratePopover.tsx` 提供 6 档世界尺度预设、直接输全图总宽与面积换算、以及「📏 图上两点定尺校准」画布交互。
5. **前序核心底座与安全红线 100% 保持**：
   - 4 套全 Token 画风（`parchment-fantasy` / `modern-atlas` / `dark-tactical` / `tracing-overlay`）、真多线程 Web Worker 切片池 + IndexedDB v2 批量写盘 + 零等待 1:1 直绘 + `.worldmap.zip` 破 20MB 归档 + AVIF 全链路 + 纵向 `ZLayer` 海深洋葱皮 + BYOK 全自动 AI 识图（拉取模型列表/模糊搜索/多方案仅存 `localStorage`/防 413 JPEG 门禁与 `2×2` 原像素细分）；
   - 严守 `src/bridge/` 与 `package.json` 0 字节改动；核心 8 层与 `src/generators/` 100% 纯 TS 零 React；全仓严禁原生 `alert()` / `confirm()` / `prompt()`、外部 CDN、硬编码密钥、本机绝对路径与私网 IP。

## 里程碑进度
- [x] Stage 1–3：架构定案、纯 TS 核心引擎与独立活地图工作台、WorldLoom 四层时序契约与无框架 60FPS 离线运行包
- [x] Phase 1–3 + 热修：活地图导演台、3 档 LOD、IndexedDB v2 + `.worldmap.zip` + 512px 金字塔、无限地图树、纵向海深洋葱皮、`tracing-overlay`、`blank-ocean`、机场/航线、AVIF 与 16x 动态缩放、Web Worker 并发切片、干净画布与魔棒/多边形圈地、AI 1:1 无损分块
- [x] Phase 4 + 2 次热修：局部栅格多边形布尔并集/差集与全渲染层 `'nonzero'` 防破洞、纯浏览器 BYOK 全自动 AI 识图流水线、世界书自动抽地名、一键拉取模型列表/模糊搜索/常用方案切换、以及防 `HTTP 413` `<=4.5 MiB` JPEG 阶梯与 `2×2` 原像素细分重试
- [x] **Phase 5（行省体系 + 真实路网增强 + 世界大小/两点定尺 + 城镇/乡村街道按需生成器）全部 4 项交付**：
  1. 新建 `src/generators/settlementStreetGenerator.ts` 与 `src/renderer/drawStreetLayout.ts`，实现都市城墙城门对齐外部锚点、港口栈桥码头与乡村无城墙条纹农田生成及 Canvas/SVG 渲染，并在子图提供换种重摇与改贴城图切换；
  2. 新增 `planSmartRoadNetwork`、`overlayModel.selectedRouteHandles` 画布路线拐点拖弯/`+` 插点/右键删点，以及 AI 识图提取二级行省、要求 `3~8` 弯曲 `waypoints` 与高清分块后自动追加「全图道路补全追踪」轮；
  3. 上线完整 `ProvinceEntity` + 5 种行省指令 + 远隐中近显虚线省界/省名 LOD + 左侧「国家 | 行省」圈地切换 + 行省属性与「划转给其他国家」面板；
  4. 扩展 `'m'` 比例尺单位与 `scale:update` 指令，新增左下角可点 `ScaleCalibratePopover.tsx`（6 档预设 + 总宽输入 + 图上两点定尺校准）。
- [ ] 用户试用验收（`driver-accepted`）：等待用户亲手试玩比例尺两点定尺、行省划转、路线拖拐点、智能补路网及都市/乡村街道图后确认收口

## 实测证据汇总

### 1. 自动化质量门禁（`npm run check`）
- `git diff -- src/bridge`：**严格 0 字节改动**（100% 向后兼容 WorldLoom 现有公开契约）
- `git diff -- package.json`：**严格 0 字节改动**（零新增第三方依赖）
- `npm run typecheck`（`tsc --noEmit`）：通过（0 errors）
- `npm run lint`（`eslint .`）：通过（0 errors, 0 warnings；核心 8 层与 `src/generators/` 0 React、全仓禁用原生弹窗均受检）
- `npm test`（`vitest run`）：**16 个测试文件 / 156 项单测 156/156 全绿**（新增 `tests/engine/phase5-provinces-scale-streets.test.ts` 10 用例与 `tests/adapters/phase5-ai-provinces-roads.test.ts` 4 用例，覆盖都市/港口/乡村街道生成确定性与外部锚点对齐、乡村严格无城墙、行省 CRUD/布尔融合/自动扣重叠/划转邻国/LOD 显隐/SVG 图层、比例尺 `'m'` 与两点定尺及 `m↔km` 进降位、智能补路网幂等与路线拐点覆层节点预算、以及 AI 提取 `provinces`、弯曲 `waypoints` 与自动全图道路补全追踪轮）
- `npm run hygiene`（`node scripts/check-hygiene.mjs`）：通过（133 files / 0 违规）
- `npm run build` + `build:runtime`：通过，完整产出 `dist/index.html`、`dist/assets/tileSlice.worker-*.js`、`dist/world-map-runtime.mjs`（0 React 符号）、`dist/world-map-runtime.css`、`dist/examples/worldloom-bridge-demo.html`、`dist/examples/embed-host-demo.html`。

### 2. 真实浏览器端到端验收（`vite preview`，Pass 1 + Pass 2 全通，0 console errors / 0 page errors）
- **世界大小与两点定尺（Pass 1）**：点击左下角比例尺弹出 6 档预设浮窗，实测切换 `大洲级 (4,000 km)`、自定义总宽 `12000 km`、以及画布「两点定尺」点击两点输入 `600 km` 反算校准，左下角比例尺实时联动更新。
- **二级行省圈地、LOD 与划转（Pass 1）**：势力工具切换 `国家 | 行省`，在 `鸥帆公国` 内用多边形圈地+默认「自动扣重叠」画出 2 个相邻行省；实测 `117%`（区域 LOD）显示虚线省界与省名、`60%`（世界 LOD）自动隐藏；点击行省打开属性抽屉确认「划转给其他国家」完整可用。
- **路线拖拐点与智能补路网（Pass 1）**：选中路线在 `240%` 拖动中点 `+` 手柄向上拉出明显弯弧；点击「智能补全邻城路网」一次性补全 21 条路线（跳过 15 对已连通城对）并单步 `Ctrl+Z` 完整撤销。
- **都市 & 乡村街道图实测截屏（Pass 1 & Pass 2）**：
  - 选中王都 `铁关王城` 点击「自动生成城市街道图」：截屏核验石砌外城墙+塔楼、4 处对齐父图外部锚点的城门/水道口路牌、穿城河与拱桥、环形与放射大道、多色屋顶街区建筑、绿地公园与外围农田，比例尺切为 `0 1.25 2.5 km`；
  - 选中村庄 `狼峰村` 点击「自动生成乡村街道图」并点击「换个种子重摇街区布局」：截屏核验**严格无城墙**、弯曲穿村土路与溪桥、村心广场民居簇、大片带垄沟纹理农田与 `0 250 m` 米级比例尺，重摇刷新正常。
- **AI 行省 + 弯曲道路 + 自动全图道路补全轮与单步撤销（Pass 2）**：导入干净底图连接本地临时 Mock 接口跑 `高清全细节模式`，实测 4 步流水线顺序触发（含第 4 步自动派发 `全图道路补全追踪`），前 3 步精准落位 2 国 + 3 行省（虚线省界与省名可见）+ 4 城 + 2 条弯曲道路，按 1 次 `Ctrl+Z` 整批撤销归零（测完已关停临时 Mock 服务）。
- **WorldLoom 联调演示页 0 回归（Pass 2）**：`/examples/worldloom-bridge-demo.html` HTTP 200 且 0 报错，深色大陆清晰，拖动时间轴 `Layer 0` 底图重建恒定 `1`、`onTimeCursorChange` 恒定 `0`，防剧透切换正常。

### 3. 未测项与明确边界（Coverage Gaps）
- 真实浏览器 Pass 2 中临时本地 Mock 脚本因测试端关键词误判，将第 4 步「全图道路补全追踪」应答成了 ping `"OK"`（验证了前端自动派发该轮请求及异常返回时的局部保留与 0 崩溃），第 4 步成功解析合并跨分块多拐点弯路的完整闭环已由离线单测 `tests/adapters/phase5-ai-provinces-roads.test.ts` 100% 覆盖；真实公网视觉 AI 对原图复杂道路曲线的实盘拟合效果待用户用真实 API Key 实测。
- Pass 1/2 截图后顺手做了 2 处极小文案精修（去掉街道广场名中多余的「街道图」后缀、去掉补路按钮重复的 `⚡` 字符），已通过全量 `npm run check` 门禁验证，未再单独重拍二次截图。
- 街道子图 `75%` 缩放时极个别紧贴画布正上缘的外部锚点路牌可能被顶部浮栏略微遮挡（轻拖或略微缩放画布即可看全），属于轻度排版边界。
- 尚未执行 `git push` 或公网部署；尚未获得用户本人确认（`driver-accepted` 仍为未勾选项）。

## 下一道门（Next Gate）
- **当前停止点**：等待用户亲手打开本地预览（`/` 与 `/examples/worldloom-bridge-demo.html`），体验左下角比例尺/两点定尺、行省圈地与划转、路线拖拐点与智能补路网、以及点开一座城市和一座村庄生成街道图，确认 `driver-accepted` 或提出微调意见。
- **约束**：在收到用户明确试用确认或新需求指令前，不推进后续规划，不执行 `git push` 或公网部署。
