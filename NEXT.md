# 架空地图生成器（world-map-studio）进度与交接

> 唯一进度账本 · 最后更新：2026-12-21

## 当前阶段
- **状态**：**Phase 6（纵向多层立体城市生成 + 按提示词/世界书定制 RPG 地标建筑与街道）**全部完成，通过 `npm run check`（18 套件 / 168 项单测全绿、`src/bridge/` 与 `package.json` 严守 0 改动）与真实浏览器三轮端到端验收（实测截屏核验 `1F` / `2F + 30% 洋葱皮 + 炼金术师公会属性下钻` / `3F 星辉王宫`、Mock AI 深度规划与单步撤销、WorldLoom 0 回归），待用户亲手试玩确认（`driver-accepted`）
- **仓库根目录**：`./`（独立静态 Web 应用、纯 TS 核心层与独立离线 ESM 运行时，MIT 开源协议）

## 已拍板的核心决定
1. **纵向多层立体城市与 16 类 RPG 地标蓝图体系（Phase 6）**：
   - 新增纯 TS 蓝图契约 `CityBlueprintSpec`（`stackMode: 'single' | 'tiered_citadel' | 'stacked_decks'`、2～7 层地上 + 可选地下层、16 类 RPG 地标 `CityLandmarkCategory` 与命名街道 `CityNamedStreetSpec`），多层独立街道布局持久化在 `doc.extensions['wms.streetLayoutsByLayer']`（底层同步兼容 `'wms.streetLayout'`），当前蓝图保存于 `doc.extensions['wms.cityBlueprint']` 方便重新打开定制弹窗回显；
   - **0 费用纯本地自然语言解析器**（`src/generators/cityBlueprintParser.ts`）：支持无 Key 直接解析中英文大白话设定（识别楼层分段、自动推断塔城/叠层形态、智能展开「三家旅店」为 3 栋不同名称独立旅店、抽取点名街道与 16 类地标）并内置 3 套一键开箱 RPG 预设（经典三层奇幻王都 / 冒险者边陲港城 / 上下双层蒸汽都市）；
   - **纯文本 AI 深度城池策划**（`planCityBlueprintWithAi` in `src/adapters/aiVisionClient.ts`）：直接复用本机 `localStorage` 已配好的 OpenAI 兼容或 Gemini 原生 BYOK 配置（0 重复配 Key，Gemini 仅经 `x-goog-api-key` 请求头认证绝不进 URL，API Key 绝不写入地图文件），1 次极轻纯文本请求即可把设定/世界书扩写回填进可视化蓝图编辑器微调后再生成；
   - **三种空间形态 + 对齐垂直连通口 + 复合地标美术与室内继续下钻**：
     - `'tiered_citadel'` 按层逐级向内收窄抬升（底层承接父图四边外部路口锚点，中上层绘高台护墙悬崖阴影与下层虚线轮廓淡影，地下层 `B1` 走暗渠地城配色），相邻两层精准生成 2～4 处同坐标垂直连通设施（`stairway` / `elevator` / `ramp` / `portal`）；
     - 16 类 RPG 地标按语义分区零重叠落位，绘制院落+主殿+侧翼复合轮廓、专属微徽标与高可读标题，点名街道沿道路切线正向排字（Canvas + SVG 导出全同步）；每座地标同步注册为该楼层可点选、可拖拽、可编辑跑团简介、可出 0 费用本地简报并可继续点 **「创建内部详图」** 下钻室内平面图的实体；
     - 右侧 `ZLayerElevator` 自动展示自定义楼层代号（`3F/2F/1F/B1`）与完整中文层名、支持 `+ 新增一层` / `+ 新增地下层`，开启 **「透视参照（洋葱皮）」** 自动半透明透视紧邻下层的城墙、主街与对齐阶梯。
2. **前序核心底座与安全红线 100% 保持**：
   - Phase 5 完整能力（二级行省 `ProvinceEntity` + 虚线省界 LOD + 划转邻国、路线可拖拐点/`+`插点/右键删点 + 智能补路网 + AI 弯曲路点与自动道路补全轮、米 `'m'` 比例尺与左下角可点两点定尺浮窗、单层都市/港口/乡村街道生成器）；
   - Phase 1–4 核心底座（4 套全 Token 画风、真多线程 Web Worker 切片池 + IndexedDB v2 批量写盘 + 第 1 秒 1:1 直绘 + `.worldmap.zip` 破 20MB 归档 + AVIF + 局部栅格多边形布尔融合/防破洞 + BYOK 全自动 AI 识图含拉取模型列表与防 413 JPEG `<=4.5 MiB` 门禁）；
   - 严守 `src/bridge/` 与 `package.json` 0 字节改动；核心 8 层与 `src/generators/` 100% 纯 TS 零 React；全仓严禁原生 `alert()` / `confirm()` / `prompt()`、外部 CDN、硬编码密钥、本机绝对路径与私网 IP。

## 里程碑进度
- [x] Stage 1–3 & Phase 1–4：活地图独立工作台、WorldLoom 四层时序契约与无框架 60FPS 离线运行包、破 20MB 归档与 512px 多线程切片、多边形布尔融合防破洞、BYOK 全自动 AI 识图（拉模/多方案/防 413）
- [x] Phase 5：二级行省体系、真实路网（AI 循路追踪 + 拖拐点 + 智能补路网）、世界大小/两点定尺弹窗、城镇/乡村街道按需生成器
- [x] **Phase 6（纵向多层立体城市生成 + 按提示词/世界书定制 RPG 地标建筑与街道）全部 3 项交付**：
  1. 新增 `src/generators/cityBlueprintParser.ts`，升级 `src/generators/settlementStreetGenerator.ts`、`src/schema/engine-contract.ts`、`src/engine/generator.ts`、`src/engine/atlasTree.ts`，完整落地单层/阶梯塔城/同宽叠层三形态、0 费用自然语言解析与数量词展开、3 套开箱 RPG 预设、相邻层对齐 `verticalLinks`、16 类语义分区零重叠地标及跨楼层室内下钻；
  2. 升级 `src/renderer/drawStreetLayout.ts`、`canvasRenderer.ts`、`exportSvg.ts`、`drawSymbols.ts`、`overlayModel.ts`，完整落地阶梯高台悬崖阴影、16 类复合建筑轮廓与微徽标、沿街切线正向街名、垂直阶梯/升降梯/法阵符号、多层城市洋葱皮透视、以及北门路牌顶部安全避让；
  3. 升级 `src/adapters/aiVisionClient.ts` 新增 `planCityBlueprintWithAi`（复用既有 BYOK 配置），新建 `src/ui/CityBlueprintModal.tsx`，升级 `ZLayerElevator.tsx`、`InspectorDrawer.tsx`、`MapViewport.tsx`、`LeftPanel.tsx` 与 `useMapStudio.ts`，实现大世界/城图双入口定制重塑（单步 `Ctrl+Z` 撤销）、自定义楼层切换/加层与全楼层地标点击下钻。
- [ ] 用户试用验收（`driver-accepted`）：等待用户亲手试玩三层王都定制、洋葱皮透视、地标点击下钻及 AI 深度策划后确认收口

## 实测证据汇总

### 1. 自动化质量门禁（`npm run check`）
- `git diff -- src/bridge`：**严格 0 字节改动**（100% 向后兼容 WorldLoom 现有公开契约）
- `git diff -- package.json`：**严格 0 字节改动**（零新增第三方依赖）
- `npm run typecheck`（`tsc --noEmit`）：通过（0 errors）
- `npm run lint`（`eslint --max-warnings=0 .`）：通过（0 errors, 0 warnings；核心 8 层与 `src/generators/` 0 React、全仓禁用原生弹窗均受检）
- `npm test`（`vitest run`）：**18 个测试文件 / 168 项单测 168/168 全绿**（新增 `tests/engine/phase6-multitier-city-blueprints.test.ts` 6 用例与 `tests/adapters/phase6-ai-city-planner.test.ts` 6 用例，覆盖中文三层+地下自然语言解析与“三家旅店”展开、3 套预设与原型链清洗、阶梯收窄面积递减、多层隔离不串层、上下层 `verticalLinks` `<=0.01` 精准对齐、地标零重叠与 1:1 实体注册、命名街道绑定、同种子确定性、切层切换 `scene.streetLayout` 与 `geographyRevision`、跨 `zLayers` 从 2F 地标下钻室内并过 WorldLoom 校验、SVG 地标/正向旋转街名/阶梯/安全北锚点、2F 30% 洋葱皮渲染、以及 OpenAI/Gemini `planCityBlueprintWithAi` 与密钥 0 泄露）
- `npm run hygiene`（`node scripts/check-hygiene.mjs`）：通过（137 files / 0 违规）
- `npm run build` + `build:runtime`：通过，完整产出 `dist/index.html`、`dist/assets/tileSlice.worker-*.js`、`dist/world-map-runtime.mjs`（0 React 符号）、`dist/world-map-runtime.css`、`dist/examples/worldloom-bridge-demo.html`、`dist/examples/embed-host-demo.html`。

### 2. 真实浏览器三轮端到端验收（`vite preview`，Pass 1 + Pass 2 + Pass 3 全通，0 console errors / 0 page errors）
- **Pass 1 · 大白话秒解析 & `1F` 底层截屏**：选中王都 `铁关王城` 打开 `CityBlueprintModal`，输入三层王都大白话提示词点「本地秒解析（0 费用）」精准解析出 `3 层 · 7 地标 · 2 街`（自动将“三家旅店”展开为 `金穗旅店 / 旅人驿站 / 红灯笼旅店`）；生成后截屏核验 `1F` 底层（`冒险者公会`、3 家旅店、沿街 `老酒馆街`、3 处 `▲ 往2F` 阶梯/坡道与右侧 `3F/2F/1F` 电梯条）。
- **Pass 2 · `2F` + 30% 洋葱皮 + 点选「炼金术师公会」截屏**：点击右侧 `2F` 切换至收窄高台轮廓，开启 30% 透视参照清晰看到下层 `1F` 城墙与对齐阶梯准星；直接点击画布上紫穹顶「炼金术师公会」打开右侧属性抽屉，核验 `炼 炼金公会 · 大型建筑 · 2F 商业与公会层`、跑团简介、0 费用本地楼层地理简报（准确报出周边 `白银商业大道` 与最近阶梯/传送阵）及「创建内部详图（室内平面）」下钻入口。
- **Pass 3 · `3F` 星辉王宫 + Mock AI 深度规划 + 单步撤销 + WorldLoom 0 回归**：切换 `3F` 截屏核验更收窄的顶层台基、红金中轴「星辉王宫」院落与「皇家花园」；连接本地临时 Mock 接口点击「AI 深度规划」成功拉回并重塑为双层蒸汽王城（`2F/1F`），按 1 次 `Ctrl+Z` 完整还原回三层 `铁关王城`（测完已关停临时 Mock 服务）；`/examples/worldloom-bridge-demo.html` HTTP 200 且 0 报错、`Layer 0` 底图重建恒定 `1`、防剧透正常。

### 3. 未测项与明确边界（Coverage Gaps）
- 截屏复核后顺手做了 2 处小视觉精修（将北侧外部锚点路牌安全顶部留白从 `88px` 提至 `166px` 以完全避开街道图两层顶部浮条、清理 4 个按钮重复的 emoji 前缀），已通过完整 `npm run check` 门禁验证，未再单独补拍二次截图。
- 浏览器内「AI 深度规划」是通过临时本地回环 OpenAI 兼容 Mock 接口完成端到端实测（Gemini 原生与错误分类由离线单测覆盖）；真实公网模型对复杂世界书长文本的扩写质量待用户用真 API Key 实测确认。
- 尚未在浏览器内点击 `2F`「炼金术师公会」的「创建内部详图」完成二段钻入渲染实测（跨 `zLayers` 解析与钻入 `manor` 子图逻辑已由离线单测 `phase6-multitier-city-blueprints.test.ts` 验证通过）。
- 尚未执行 `git push` 或公网部署；尚未获得用户本人确认（`driver-accepted` 仍为未勾选项）。

## 下一道门（Next Gate）
- **当前停止点**：等待用户打开本地预览（`/` 与 `/examples/worldloom-bridge-demo.html`），亲手试玩三层王都大白话秒解析与 AI 深度策划、右侧电梯条切层 + 洋葱皮对齐核验、以及点击地标建筑下钻室内，确认 `driver-accepted` 或提出微调意见。
- **约束**：在收到用户明确试用确认或新需求指令前，不推进后续规划，不执行 `git push` 或公网部署。
