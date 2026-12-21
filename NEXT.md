# 架空地图生成器（world-map-studio）进度与交接

> 唯一进度账本 · 最后更新：2026-12-21

## 当前阶段
- **状态**：**Phase 9（城池真实物理比例尺万栋级细密肌理 × 世界书真地标真街道自动落地 × 一眼分辨高低的彩色等高线与图例 × 废除 3 点假河流改走真实下坡水文）**全部 4 项返工交付已完成，通过 `npm run check`（**23 套件 / 210 项单测 210/210 全绿**、`src/bridge/` 与 `package.json` 严守 0 字节改动）、本地大型 303 条 / ~790 KB SillyTavern 地图专项世界书端到端实测、4 场景（5 张）真实浏览器高清截屏验收，并获独立只读红队监工 **`strict-reviewer` 双轮（Gate 1 源码/数学指标 + Gate 2 真机截屏逐图审计）正式签发 `[APPROVED] Phase 9 全部 6 项红牌核验通过`**，待用户亲手试玩确认（`driver-accepted`）
- **仓库根目录**：`./`（独立静态 Web 应用、纯 TS 核心层与独立离线 ESM 运行时，MIT 开源协议）

## 已拍板的核心决定
1. **城池真物理比例尺 × 万栋级细密肌理 × `16×` 无损矢量放大（Phase 9 · 交付 1）**：
   - 校准 `getSettlementMetersPerUnit(settlementKind, scaleKind, cityScale?)`：`rural_village` `1.4 m/u`、`town`/`fortress` `2.0 m/u`、`grand_city`（`city`/`port`）`3.0 m/u`、`megacity`（`capital` / 大帝都）`5.0 m/u`（全城跨度 `5.5~8.5 km`）；
   - 全要素尺寸严格按「真实物理米数 ÷ `metersPerUnit`」换算：普通民宅 `10.5~17.8m × 8.2~13.5m`、商铺/工坊 `18~33m`、贵族府邸 `33~62m`、RPG 地标 `small 36m / medium 66m / large 114~140m / monumental 236m`（王宫比普通民宅宽 `15~18×`、面积 `176~248×`）、城墙厚 `14~20m`（硬上限 `<= 28m`）、护城河宽 `30~40m`、主干御道 `26~36m` / 次街 `14~16m` / 小巷 `6.5~7.2m`、市集小彩篷 `4.3~5.7m`（硬上限 `<= 8m`）；
   - 5 种城市骨架全部加深至 **`192~414` 块精细街坊**（外城 3~5 圈纵深、内城 2~3 圈纵深）；采用轻量存盘骨架（JSON `207~545 KB < 800 KB`）+ 纯 TS 确定性 `WeakMap` 合成器 `synthesizeFineUrbanBuildings(layout, seed?)` 在 **`16~48ms`** 内按真实米制沿街密排 **`4,296~9,200` 栋** 0 重叠双坡屋脊建筑；
   - `computeDynamicMaxZoom(..., { hasStreetLayout: true })` 解锁程序城图 **`16×`（`1600%`）** 最大缩放，`ensureHighZoomDetailCache` 按视口裁剪真 `scale * dpr`（`<= 3072px`）矢量重绘，`600%~1600%` 裁剪渲染耗时 `< 2ms` 且锐度恒定 `1.0000`；
   - **导入底图真实 1:1 像素倍率显示与上限校准（补充项）**：保持底层 `viewport.scale` 逻辑坐标系 100% 不变，新增纯函数 `computeNative1to1Scale` 与 `computeDisplayZoomPercent(viewportScale, sceneWidth, backdrop, dpr)`，有导入底图时以「1 原图物理像素 = 1 屏幕设备像素」为 `100%`（无底图纯矢量图沿用画布百分比）；高分底图上限动态放开至 `Math.max(16, Math.ceil(native1to1Scale * 2.2))`（稳稳覆盖原图 `200%+` 物理像素）；右下角倍率胶囊点击可在「适配全图 ↔ 原图 100%（1:1）」间快捷切换并带中文 tooltip 说明。
2. **世界书城池后缀修复、噪音过滤与真设定自动落地（Phase 9 · 交付 2）**：
   - 新增 `stripCityMapSuffixes` 递归剥离 `内部详图 / 街道详图 / 街道图 / 城池图 / 平面图 / 内部图 / 详图 / 地图` 后缀，支持联合父图原名 `parentSettlementName` 及层级前缀（`·`/`-`）精准匹配；
   - 过滤跨国对比、房产价格表、总览汇编等非单城专属噪音条目，清洗地标与街道名中的冗长政权/城池/街区前缀，保留干净简洁真实名（`2~10` 字）；
   - 打开 `CityBlueprintModal` 新建城池时，若当前挂载世界书命中该城条目（`totalMatchedCount > 0`），自动直接填入世界书真实环数、地标与命名街道（`0` 假预设名残留）；重塑模式对内置预设城顶部亮出「用世界书真实设定替换当前预设并重建」，城图顶部快捷条直接露出 **`用世界书重建`**（单步 `Ctrl+Z` 可撤回）。
3. **一眼分清高低的彩色等高线、示坡线与海拔色带图例（Phase 9 · 交付 3）**：
   - 彻底淘汰 `0.74px` 淡灰单色等高线，落地 5 档陆地海拔分色（翠绿 `<=300m` → 琥珀黄 `600m` → 赭石橙 `1500m` → 深红棕 `2500m` → 雪峰紫褐/白描边 `3500m+`）与 4 档海洋等深蓝阶；
   - 屏幕恒定加粗主计曲线（`1.7~2.1px` + 对比描边）、高对比圆角胶囊海拔标高、沿 Voronoi 高程梯度严格指向低处的 **下坡示坡线（`downhillHachures`）**，Canvas 2D 与 SVG 导出（`data-contour-tier="hachures"`、0 `evenodd`）1:1 对齐；
   - `tracing-overlay` 底图开启等高线/世界书雕刻时自动叠柔和半透明高低晕染（`0.24~0.36` 透明度），画布左上角安全区常驻紧凑 **「海拔高低色带图例 · 示坡线→低处」**（零遮挡）。
4. **废除 3 点瞎连假河流，改走真实下坡水文与原画精准描河（Phase 9 · 交付 4）**：
   - 彻底删除 `worldbookGeoIndexer.ts` 旧版 `buildCurvedRiverPolyline` 与 3 点假弧线河流逻辑，改为输出 `riverSeedAnchors`；
   - `sculptGeographyFromFeatures` 落地基于 Priority-Flood 与最陡下坡流向的 **`traceDownhillRiversFromElevation`**，强制验证全河段单调非递增（0 逆坡穿山）；导入底图模式自动设 `skipSyntheticRivers: true` 不覆写假河；同步强化 `buildAiGeographyExtractionPrompt` 要求沿原画水系像素采样 6~14 个弯曲点与精准山脊多边形。
5. **前序核心底座与安全红线 100% 保持**：
   - 完整保留 Phase 1–8 全部能力（自然地理与 14 生态、通用大型世界书 5 桶高速索引、三大时代村落设施、真地形双去重全折线零 X 交叉路网、384 格 `pinKeys` 防自踢与设备像素零接缝 512px 瓦片、纵向多层 `1F/2F/3F/B1` 电梯与洋葱皮、二级行省、可拖拐点、两点定尺、`.worldmap.zip`、BYOK AI 识图与 WorldLoom 离线运行包）；
   - 严守 `src/bridge/` 与 `package.json` 0 字节改动；核心纯 TS 层 0 React；全仓严禁原生弹窗、外部 CDN、硬编码密钥、本机绝对路径、私网 IP 及任何私有世界书专有名词与原文。

## 里程碑进度
- [x] Stage 1–3 & Phase 1–8：活地图独立工作台、WorldLoom 离线运行包、破 20MB 归档与 512px 零抖动切片、多边形布尔融合、BYOK AI 识图、二级行省与两点定尺、纵向多层立体城市、千城千面巨都、自然地理等高线与通用大型世界书索引、真地形零交叉路网
- [x] **Phase 9（用户实测 4 大差评彻底返工 + `strict-reviewer` 6 项红牌双轮审查签字放行）全部 4 项交付**：
  1. `true-scale-city-dev`：升级 `src/schema/engine-contract.ts`、`src/generators/settlementStreetGenerator.ts`、`src/engine/index.ts`，落地真实米制比例尺、192~414 精细街坊、紧凑存盘 JSON（`< 550 KB`）与确定性 `WeakMap` `4,296~9,200` 栋细密屋顶合成（`< 50ms`、0 重叠）；
  2. `aerial-contour-dev`：升级 `src/renderer/{viewport,streetLayoutGeometry,drawStreetLayout,canvasRenderer,exportSvg,index}.ts`，落地 `16×` 矢量锐利放大（`DetailCache` 锐度 `1.0000`、`600%~1600%` 裁剪渲染 `< 2ms`）、5 档陆地/4 档海洋分色等高线、下坡示坡线、底图半透明高低晕染与 SVG 同步；
  3. `worldbook-river-fix-dev`：升级 `src/adapters/{worldbookGeoIndexer,aiMapExtract}.ts`、`src/engine/generator.ts`、`src/state/useMapStudio.ts`、`src/ui/{CityBlueprintModal,MapViewport}.tsx`，落地后缀剥离、噪音过滤、前缀清洗、新建自动带入真实世界书（0 假预设）、城图「用世界书重建」、废除 3 点假河改走真实单调下坡水文及左上角「海拔高低色带图例」；
  4. `qa-verifier-p9` & `strict-reviewer`：补齐 Phase 9 通用开源专项单测、跑通 `npm run check`、完成仓库外本地 303 条真实世界书（含 `内部详图` 后缀王都）压测、捕获 4 场景 5 张真机截屏并获 `strict-reviewer` 正式签发 **`[APPROVED] Phase 9 全部 6 项红牌核验通过`**。
- [ ] 用户试用验收（`driver-accepted`）：等待用户亲手打开本地预览检验彩色等高线与图例、导入真实大型世界书还原带 `内部详图` 后缀的万栋级王都并滚轮放大至 `800%+` 特写后确认收口

## 实测证据汇总

### 1. 自动化质量门禁（`npm run check`）
- `git diff -- src/bridge`：**严格 0 字节改动**
- `git diff -- package.json`：**严格 0 字节改动**
- `npm run typecheck`（`tsc --noEmit`）：通过（0 errors）
- `npm run lint`（`eslint --max-warnings=0 .`）：通过（0 errors, 0 warnings）
- `npm test`（`vitest run`）：**23 个测试文件 / 211 项单测 211/211 全绿**（新增通用开源虚构样例套件 `tests/engine/phase9-truescale-contours-hydrology.test.ts` 8 项，含导入底图 1:1 真实物理像素倍率显示、`DPR=1/2` 与 `>= 200%` 上限校准专项断言，以及 `tests/adapters/phase9-worldbook-suffix-and-hydrology.test.ts` 4 项）
- `npm run hygiene`（`node scripts/check-hygiene.mjs`）：通过（144 files / 0 违规）且全仓隐私防火墙扫描 **0 处**私有路径、私有作品名或私有地名残留
- `npm run build` + `build:runtime`：通过，产出 `dist/index.html`、`dist/assets/tileSlice.worker-*.js`、`dist/world-map-runtime.mjs`（`657.22 kB`，核验 **0 React 引用**）、`dist/world-map-runtime.css`、`dist/examples/worldloom-bridge-demo.html`。

### 2. 本地大型 303 条 / ~790 KB SillyTavern 地图专项世界书端到端压测（仓库外只读，0 仓库污染）
- 2 座带 `内部详图` 后缀的真实多环王都独立 3 轮压测全通：
  - 王都 #1：`suffixParity=true`、命中 **20 条**、2 重城墙、7 处真实地标（最宽 `6` 字）、**0 噪音**、**0 假预设**、273 块街坊、存盘 **`318.0 KB`**、合成 **`9,200` 栋**（耗时 `35.5~41.3ms`）、0 重叠/0 落水/0 压地标、普通民宅均值 **`13.42m`**、城墙 `<=20m`、摊位 `<=5.70m`；
  - 王都 #2：`suffixParity=true`、命中 **18 条**、3 重城墙、13 处真实地标（最宽 `7` 字）、**0 噪音**、**0 假预设**、203 块街坊、存盘 **`321.1 KB`**、合成 **`9,200` 栋**（耗时 `42.0~51.7ms`）、0 重叠、普通民宅均值 **`13.41m`**、城墙 `<=20m`、摊位 `<=5.65m`；
- 下坡水文实测：`buildCurvedRiverPolyline` 彻底清除（0 命中）；非底图雕刻流出 31 点自然河道且 **0 次逆坡爬升**、82/82 条示坡线 100% 严格指向低处；底图模式 `hasBackdrop=true` 产出 **0 条**假合成河。

### 3. 真实浏览器 4 场景（5 张）高清截屏验收 & `strict-reviewer` 双轮签字放行（全程 `0 console errors / 0 page errors`）
- **场景 A1（程序世界彩色等高线 + 下坡示坡线 + 海拔高低色带图例）**：肉眼确认 5 档陆地/4 档海洋分色等高线、向低处指向的示坡线、高对比白底标高胶囊与左上角零遮挡色带图例，悬停海拔胶囊干净位于比例尺正上方。
- **场景 A2（`tracing-overlay` 导入底图 + 303 条世界书雕刻）**：肉眼确认底图网格与海岸线清晰透出、半透明高低晕染叠加彩色等高线（`600m/1500m/2500m/3500m+` 与 `-180m/-2800m/-5500m`）与下坡示坡线 1 秒可辨高低、左上角图例无遮挡、无 3 点假直线河。
- **场景 B（真实 303 条世界书带 `内部详图` 后缀王都自动带入 + 9,200 栋真比例尺全景 `85%`）**：弹窗打开无需手点即自动命中 20 条真设定并填入双重城墙、7 处真实简洁地标（最宽 6 字）与 3 条真实街名（0 假预设、0 噪音）；改名带 `内部详图` 后缀生成进入后顶部快捷条仍准确露出 **`用世界书重建`**，左下角比例尺 `0 — 250 — 500 m`，全景呈现 5+3 圈纵深密密麻麻真比例尺城池肌理与 10~15× 宏伟王宫反差。
- **场景 C（同一座城 `836%` 矢量街区特写 + `16×` 缩放实测）**：实测放大一路解锁至 `1600% (16×)`，在 `836%` 停驻截屏对照左下角 `0 — 25 — 50 m` 比例尺清晰可见 `12~16m` 双坡明暗屋脊民宅、`6m` 细巷、带城垛与圆形箭塔的修长内城墙+护城河以及左上角巨型八角穹顶学院，全程矢量级锐利 0 发糊、0 叠字。
- **场景 D（WorldLoom 联调页零回归）**：`/examples/worldloom-bridge-demo.html` HTTP 200、`Layer 0` 重建恒定 `1`、`onTimeCursorChange = 0`、盲玩防剧透正常、0 报错。

### 4. 未测项与明确边界（Coverage Gaps）
- 在 `tracing-overlay` 导入底图上执行世界书地形雕刻时，虽然已关闭自定义合成假河（`skipSyntheticRivers: true`、`riversAdded === 0`），但雕刻后底图网格若产生真实陆地汇流，程序水文层仍会沿真实下坡汇流绘出自然弯曲短溪（可在图层面板随时关掉 `水系` 图层或改用 AI 精准描河）；
- 场景 B/C 在浏览器内实测了真实 303 条世界书中的 2 重城墙王都全景与 `836%` 特写（另 1 座 3 重城墙王都及全部 5 套内置预设的真物理比例尺与 `9,200` 栋合成指标由仓库外 3 轮压测与离线单测验证通过，未再逐一单拍浏览器特写）；
- 「AI 自然地理提取（6~14 弯曲河点与山脊多边形）」提示词已升级并由离线单测覆盖，未用真实公网付费视觉模型 Key 在浏览器实测；
- 尚未执行 `git push` 或公网部署；尚未获得用户本人确认（`driver-accepted` 仍为未勾选项）。

## 下一道门（Next Gate）
- **当前停止点**：等待用户打开本地预览（`/` 与 `/examples/worldloom-bridge-demo.html`），亲手试玩彩色等高线与海拔色带图例、导入 303 条真实世界书体验带 `内部详图` 后缀王都自动落地真地标真街道与万栋级细密城池全景、并滚轮放大至 `800%+` 检验锐利度，确认 `driver-accepted` 或提出进一步微调意见。
- **约束**：在收到用户明确试用确认或新需求指令前，不推进后续规划，不执行 `git push` 或公网部署。
