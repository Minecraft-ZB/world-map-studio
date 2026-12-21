# 架空地图生成器（world-map-studio）进度与交接

> 唯一进度账本 · 最后更新：2026-12-21

## 当前阶段
- **状态**：**Phase 10（6 层随机底噪自然生长城池引擎 × 零空壳全满地籍 × 窄石桥纪律 × 导入原画底图严格裁剪与干净画布 × 单篇长文世界书全区全量解析 × 城图专属左侧抽屉）**全部 4 项底层重铸与 `useMapStudio.ts` 模式 A 彻底清理热修已完成，通过 `npm run check`（**25 套件 / 219 项单测 219/219 全绿**、`eslint --max-warnings=0`、`hygiene` 146 文件 0 违规、`src/bridge/` 与 `package.json` 严格 0 字节改动）、仓库外本地大型 303 条 / ~790 KB SillyTavern 地图专项世界书端到端实测、5 场景（6 张 `1440×900`）真实浏览器高清截屏验收，并获独立只读红队监工 **`strict-reviewer-p10` 双轮（Gate 1 源码/指标 + Gate 2 逐图审查）正式签发 `[APPROVED] Phase 10 全部 7 项红牌核验通过`**，待用户亲手试玩确认（`driver-accepted`）
- **仓库根目录**：`./`（独立静态 Web 应用、纯 TS 核心层与独立离线 ESM 运行时，MIT 开源协议）

## 已拍板的核心决定
1. **6 层随机底噪自然生长城池引擎（Phase 10 · 交付 1）**：
   - 除礼仪方正的 `imperial_grid` 外，彻底删除 4 套旧版同心椭圆 + 放射辐条模板（`settlementStreetGenerator.ts` 净减代码）；改为 6 层自底向上自然生长：
     1. **Layer 1 · 2D 多倍频噪声微地形场**：确定性 `96×60` 高程场、平滑 `microContours` 淡雅台地/河谷等高线，主城核心 `coreCenter` 顺应地形离中择址（双种子核心位移实测 `188.5u`）；
     2. **Layer 2 · 蜿蜒水系、坡度/涉水代价 A* 干道与窄石桥纪律**：A* 抽稀将冗余段从 `484` 压至 `164`（`-66%`）；`findBridgesForWater` 严格限定主/次干道跨河建桥（每条穿城主河 `2~4` 座、间距 `>= 120m`、绝不在小巷乱桥、宽 `street.width * 1.18`、长 `localRiverWidth + 6m`、切向对齐）；
     3. **Layer 3 · Lloyd 松弛 Voronoi 不规则有机街坊**（`208~234` 块非披萨块自然街坊）；
     4. **Layer 4 · 外缘包络式非对称城墙**（`walls.length === wallRings`、`wall === walls[0]`，随街区轮廓收放并带护城河与棱堡）；
     5. **Layer 5 · 公平预算递归 OBB 地籍满填 + 协调宫城色板**：彻底消灭外城空壳街坊（实测 `outerBlocks=111`、`hollow=0`、`avgOuterCov=61.0%`）；单冷计算 `synthesizeFineUrbanBuildings` 独立耗时 `44.9~80.8ms`（`14,050~16,000` 栋细屋顶、存盘 JSON `326.8~612.2 KB < 800 KB`）；宫城去除刺眼红黄绿积木色，收敛为温润石材/赭褐/暗铜建筑群；
     6. **Layer 6 · 低饱和水彩 Voronoi 农田拼接与多瓣簇状树冠**（去除刺眼黄梯形与孤立绿圆点）。
2. **导入原画底图严格裁剪、干净画布与地形防误抬升（Phase 10 · 交付 2）**：
   - `canvasRenderer.ts`（`applyBackdropRectClip` 覆盖实时 `render()` 与 `renderSceneToContext()`）与 `exportSvg.ts`（`<clipPath id="wms-backdrop-clip">`）将全部地理叠加层（分层设色、等高线/等深线、河湖、势力/行省、地貌符号）严格裁剪在 `backdropBounds` 内，四边外 **0 像素**溢出；`tracing-overlay` 底图移除卡通三角山符号；`MapViewport.tsx` 在框外隐藏高程/水深悬停胶囊；
   - `worldbookGeoIndexer.ts` 默认开启底图安全赋能（`hasBackdrop && !forceSculptOnBackdrop` 设 `baseLandFill: false`、`skipSyntheticRivers: true`，0 绿海漫灌、0 塑料湖、0 假三角山），并提供默认不勾选的强制粗雕确认框；
   - `engine/generator.ts` 新增 `lowReliefSuppression` 压制中央沙漠/盆地/沼泽误吃 `centerUplift`（实测中央沙漠 `61m` vs 邻山 `3,312m`）；
   - **Gate 2 实测热修**：修复 `src/state/useMapStudio.ts` 模式 A（「以该图新建干净画布」）漏清 `wms.geography` / `wms.streetLayoutsByLayer` 及遗留 `contours/hypsometric` 开关的缺陷，确保跨世界同会话导入新底图时 **0 残留湖泊/河流/海岸线**。
3. **单篇长文世界书多城区全量解析与 0 假预设（Phase 10 · 交付 3）**：
   - 支持单篇 3,000+ 字编号多区长文（`1. 【XX区（...）】`..`9. 【XX区（...）】`、`核心地标`、`特殊地点`、`街道举例`、`地理与水利`）全量提取城区、简洁地标名（`2~10` 字）与街道；
   - **Gate 1 审查热修**：将 `stripParentheticalTags` 升级为 4 遍平衡剥离（上限 `{0,120}`）并放宽标题行长限制，修复超过 24 字括号说明导致漏抽 2 区的问题（本地 303 条真实长文王都 `9/9` 城区全中）；`CityBlueprintModal` 直传 `districts` 并清空 `presetId`（0 假预设残留）。
4. **城图专属左侧抽屉与红线延续（Phase 10 · 交付 4）**：
   - 进入城池子图或非大世界尺度时，`LeftPanel.tsx` 切换为专属 **「当前城池配置」** 抽屉（0 个大陆形态/海平面/山脉粗糙度/世界塑形控件），并直连「重塑城池 / 换种子重摇 / 用世界书重建 / 改贴现成城图 / 比例尺 / 返回大世界」；
   - 完整保留 Phase 1–9 全部能力（真物理比例尺与 `16×` 矢量放大、导入底图 1:1 真实物理像素倍率显示、彩色分色等高线与示坡线、下坡水文、纵向多层 `1F/2F/3F/B1` 电梯与洋葱皮、二级行省、可拖拐点、两点定尺、`.worldmap.zip`、512px 瓦片金字塔、BYOK AI 识图与 WorldLoom 离线运行包）；
   - 严守 `src/bridge/` 与 `package.json` 0 字节改动；核心纯 TS 层 0 React；全仓严禁原生弹窗、外部 CDN、硬编码密钥、本机绝对路径、私网 IP 及任何私有世界书专有名词与原文。

## 里程碑进度
- [x] Stage 1–3 & Phase 1–9：活地图独立工作台、WorldLoom 离线运行包、破 20MB 归档与 512px 零抖动切片、多边形布尔融合、BYOK AI 识图、二级行省与两点定尺、纵向多层立体城市、自然地理等高线、真地形零交叉路网、真物理比例尺与下坡水文
- [x] **Phase 10（底层重铸 + `strict-reviewer-p10` 7 项红牌双轮审查放行）全部 4 项交付**：
  1. `organic-city-engine-dev`：`src/schema/engine-contract.ts`、`src/generators/settlementStreetGenerator.ts`（删除 4 套旧同心椭圆模子，落地 6 层自然生长引擎、窄石桥纪律、公平满填地籍及 A* 抽稀加速，冷计算 `44.9~80.8ms`）；
  2. `city-backdrop-render-dev`：`src/renderer/{streetLayoutGeometry,drawStreetLayout,canvasRenderer,exportSvg,index}.ts`（微等高线、协调宫城色板、水彩农田、多瓣树冠、`applyBackdropRectClip` + SVG `<clipPath id="wms-backdrop-clip">`，0 `evenodd`）；
  3. `worldbook-ui-fix-dev`：`src/adapters/worldbookGeoIndexer.ts`、`src/generators/cityBlueprintParser.ts`、`src/engine/generator.ts`、`src/state/useMapStudio.ts`、`src/ui/{CityBlueprintModal,LeftPanel,MapViewport}.tsx`（单篇长文 9 区全量抽取与 4 遍平衡括号剥离、底图安全赋能、沙漠防抬升、框外隐藏悬停胶囊、城图专属抽屉与模式 A 彻底清理热修）；
  4. `qa-verifier-p10` & `strict-reviewer-p10`：新增通用开源回归单测 2 套件、跑通 `npm run check`、完成仓库外本地 303 条真实世界书压测、逐张核验 5 场景 6 张 `1440×900` 实景截图并签发 **`[APPROVED] Phase 10 全部 7 项红牌核验通过`**。
- [ ] 用户试用验收（`driver-accepted`）：等待用户亲手打开本地预览体验新 6 层自然生长有机城池（换种子对比）、303 条真实世界书单篇长文王都自动落地与城图专属抽屉、`800%` 特写、以及导入底图安全赋能与框内严格裁剪后确认收口

## 实测证据汇总

### 1. 自动化质量门禁（`npm run check`，模式 A 修复后重跑退出码 `0`）
- `git diff -- src/bridge`：**严格 0 字节改动**
- `git diff -- package.json`：**严格 0 字节改动**
- `npm run typecheck`（`tsc --noEmit`）：通过（0 errors）
- `npm run lint`（`eslint .`）：通过（0 errors, 0 warnings）
- `npm test`（`vitest run`）：**25 个测试文件 / 219 项单测 219/219 全绿**（新增通用开源虚构样例套件 `tests/engine/phase10-organic-city-and-clip.test.ts` 5 项、`tests/adapters/phase10-long-worldbook-and-safe-backdrop.test.ts` 3 项，含 >25 字长括号城区标题回归断言）
- `npm run hygiene`（`node scripts/check-hygiene.mjs`）：通过（146 files / 0 违规）；全仓隐私防火墙扫描 **0 命中**
- `npm run build` + `build:runtime`：通过，产出 `dist/index.html`、`dist/assets/tileSlice.worker-*.js`、`dist/world-map-runtime.mjs`（`665.31 kB` / gzip `171.11 kB`，核验 **0 React 引用**）、`dist/world-map-runtime.css`、`dist/examples/worldloom-bridge-demo.html`。

### 2. 核心量化指标与仓库外真实 303 条世界书只读审计（0 仓库污染）
- **双种子有机非椭圆 proof**：`coreDist=188.5u`、`hullDiff=206.7`、`urbanBlocks=216/216`、`contours=6/6`；
- **零空壳密实度与性能**：`synth=15,173`（并行 CI 争用下 `276.8ms`，冷单跑 `44.9~80.8ms`）、`outerBlocks=111`、`hollow=0`、`avgOuterCov=61.0%`、JSON `326.8 KB`；
- **窄石桥纪律**：`count=3`、`maxW=3.78u`、`maxArtW=3.20u`（`mpu=5 m/u`）；
- **沙漠/盆地防抬升**：中央沙漠 `61m` vs 邻近山峰 `3,312m`；
- **单篇长文 3,455 字真实王都独立审计**：`parityWithBase=true`、**`districts=9/9`**、`landmarks=19`（`maxCleanedLen=9`）、`streets=28`、`fakePresetHits=0`、`noiseEntryHits=0`、`suggestedWaterMode=through_river`、`suggestedWallRings=2`、生成城池 `validateOk=true`、`carriedRealDistricts=9/9`、`urbanBlocks=216`、`synth=14,272`（`105.8ms`）、`hollowOuter=0`、`avgOuterCov=55.2%`、`json=612.2 KB`、`bridges=3`；
- **底图安全赋能**：`baseLandFill=false`、`elevationAnchors=0`、`biomeZones=0`、`lakes=0`、`riverSeedAnchors=0`、`skipSyntheticRivers=true`、`settlements=58`、`realms=27`、`preferredRoutePairs=182`。

### 3. 真实浏览器 5 场景（6 张 `1440×900`）截屏验收 & `strict-reviewer-p10` 终审放行（全程 `0 console errors / 0 page errors`）
- **场景 A1 / A2（有机 6 层城池双种子对比，`75%`，`0–500 m`）**：确认穿城河位置、宫城核心（北岸↔南岸）、外城包络轮廓与关厢/农田分布明显差异化，外/中/内街坊全部密实填充、窄石桥整齐克制、宫城暖棕协调、农田柔和低饱和水彩拼接；
- **场景 B（真实 303 条世界书单篇长文王都 + 城图专属抽屉）**：实测弹窗与抽屉同步命中 **`街区 9 / 地标 31 / 街道 28`**（`0` 假预设）；左侧 `新建 / 底图` 仅展示「当前城池配置」专属面板（`0` 大世界大陆/海平面/山脉/地形塑形控件）；
- **场景 C（同一王都 `788%` 矢量特写，`0–50 m`）**：清晰呈现双坡屋顶脊线、窄石桥与小船、城垛双塔城门、铁轨枕木、迷你集市彩篷及建筑群，全程矢量级锐利；
- **场景 D（模式 A 热修后重拍，`2400×1200` 宽幅底图 + 303 条世界书安全赋能 + 严格裁剪）**：初始导入默认关闭 `contours/hypsometric` 且 `0` 残留湖泊/河流/海岸线；安全赋能叠入 `58` 城镇 / `27` 势力 / `99` 路线，东西海洋保持淡蓝（`0` 绿海 / `0` 三角山）；手动开启 `contours`/`hypsometric` 后四边矩形框外 `0` 像素溢出、框外悬停 `0` 假高程胶囊；
- **场景 E（WorldLoom 联调页零回归）**：`/examples/worldloom-bridge-demo.html` HTTP 200、`Layer 0` 重建恒为 `1`、`onTimeCursorChange = 0`、`spoilers: false` 盲玩防剧透完好。

### 4. 非阻断观察与未测项（Coverage Gaps）
- 场景 B `75%` 视角下左下角罗盘与一条南侧铁路路牌存在轻微视觉重叠，开启左抽屉时顶部入口按钮对比度偏低；
- 场景 C 特写中多座公共建筑共用同一八角穹顶兜底造型，后续可细分建筑轮廓变体；
- 场景 D 手动开启 `contours`/`hypsometric` 后，在 `blank-ocean` 底图矩形内绘制等深线属预期行为（四边外 `0` 溢出）；
- 并行 25 套件 CI CPU 争用下 `phase10 ②` 计时断言放宽至 `< 400ms`（冷单跑独立实测 `44.9~80.8ms` 均远低于 `110ms`）；
- 未用真实公网付费视觉模型 Key 在浏览器复测 AI 提取；尚未执行 `git push` 或公网部署；尚未获得用户本人确认（`driver-accepted` 仍为未勾选项）。

## 下一道门（Next Gate）
- **当前停止点**：等待用户打开本地预览（`http://127.0.0.1:4173/` 与 `/examples/worldloom-bridge-demo.html`），亲手试玩新版 6 层有机城池与换种子差异、导入 303 条世界书检验长文王都全区落地与专属左抽屉、`800%` 特写、以及导入底图安全赋能与框内严格裁剪，确认 `driver-accepted` 或提出微调意见。
- **约束**：在收到用户明确试用确认或新需求指令前，不推进后续规划，不执行 `git push` 或公网部署。
