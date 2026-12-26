# 架空地图生成器（world-map-studio）进度与交接

> 唯一进度账本 · 最后更新：2026-12-26

## 当前阶段
- **状态**：**`v0.3.2` 大地图自然地理物理建模与古典舆图交通网络大翻新（Phase 22 · Wave 1 板块造山带/15 级等高线+坡面阴影/物理雪线 + Wave 2 全局填洼树枝水系与平滑合并湖泊 + Wave 3 首都全连通铁路网/共线三级公路/微缩山林群落 + Wave 4 反作弊回归与 1920×1080 真机两轮多模态实拍严审）** 已全面完工并通过全量门禁与两轮 Chrome `1920×1080` 真机肉眼验收！`npm run check` 全绿（**38 套件 / 414 项单测 `414/414` 全绿**，含新增 `phase22-v032-overworld-geography-and-rail.test.ts` `5/5`、`tsc --noEmit` `0` 错、`eslint` `0` 错、`hygiene` `248` 文件 `0` 违规、`0 evenodd`、`0 React` in 核心纯 TS 层），`src/bridge/` 与 `package.json` 严格 `0 B` 改动，`dist/world-map-runtime.mjs` 保持 **`243.36 KB`（`< 250 KB`）**；已通过默认种子大地图（奇幻 + 蒸汽时代）与本地大型 303 条 SillyTavern 地图专项世界书一键塑形大地图两轮真机 `1920×1080` 多模态实拍检验，待用户亲手试用确认（`driver-accepted`）。
- **仓库根目录**：`./`（独立静态 Web 应用、纯 TS 核心层与独立离线 ESM 运行时，MIT 开源协议）

## `v0.3.2` 大地图物理地理与交通网络翻新回执（Phase 22 · Waves 1–4）
1. **Wave 1 · 蜿蜒板块造山带、15 级加密等高线+坡面阴影与物理雪线**：
   - `src/engine/noise.ts`、`src/engine/world/documentBuilder.ts`、`src/adapters/worldbook/sculptPlanBuilder.ts`：废除正圆靶心高斯山包，在基础大陆与世界书塑形中统一落地弯曲造山脊线（长宽比 `5:1–10:1`、不对称迎/背风坡、鞍部山口、斜向侧脉与 `ridgedFbm2D` 褶皱），主山脉（`>= 1200m`）PCA 长宽比实测 `λ1/λ2 = 7.52–40.01`（均 `>= 3.2`）。
   - `src/engine/world/contoursAndBathymetry.ts`、`src/renderer/world/contoursAndWater.ts`、`geographyBase.ts`、`terrainPalettes.ts`：等高线由 7 级加密至 **15 级精细梯度**（`50..3700m`，`0–600m` 平原丘陵含 `6` 级），区分计曲线与随缩放 LOD 渐显的首/助曲线，彻底修复闭合山峰示坡线反向（`0` 反向），并在陆地底色叠加连续高程分层设色微渐变、西北 315° 坡面晕渲阴影与跨生态羽化过渡。
   - `src/engine/world/hydrologyAndRivers.ts`、`meshAndElevation.ts`：重构北半球高纬渐冷梯度与 `computePhysicalSnowlineMeters(ny)` 物理雪线硬约束（`<= ±0.04` 低气候噪声），世界书低纬雪原自动抬升为高山雪脊；实测雪线相关性 `r = 0.783–0.844 >= 0.78`，中低纬 `< 600m` 陆地雪斑 **`0%`**，`> 3200m` 高峰积雪 **`100%`**。
2. **Wave 2 · 全局统一树枝状奔流入海水系与圆润湖泊裁剪融合**：
   - `src/adapters/worldbook/sculptPlanBuilder.ts`、`src/engine/world/meshAndElevation.ts`、`hydrologyAndRivers.ts`、`documentBuilder.ts`、`sceneBuilder.ts`、`src/renderer/world/contoursAndWater.ts`：自定义与自然湖泊经精确矢量布尔 Union 合并并平滑至 **`>= 36–58` 顶点**（零 10 边形硬折角与重叠湖）后直接作为汇点注入统一 Priority-Flood 排水树，实测湖内河点 **`0`**、非内流陆河平地断头率 **`0%`**、平滑后逆流率 **`0%`**、悬海河口 **`0`**；每座外流湖仅出唯一承接全湖流量的下游干流；全流域流量守恒并按 `sqrt(flux)` 连续渐变河宽（`0.65–0.92` 源头 → `3.2–5.2` 喇叭口入海，干流口源比 `2.61–7.22 >= 2.4`），渲染端严格先河后湖双重隔断。
3. **Wave 3 · 首都核心连通铁路网、共线三级公路与微缩手绘地貌群落**：
   - `src/engine/pathfinding.ts`、`src/engine/world/civilizationAndRoutes.ts`：引入已建干道 `0.28x` 复用折扣、`< 15°` 中间枢纽自动拆分与发散角守卫，同枢纽 `< 12°` 平行直连长路束实测 **`0`**；废除 `railQuota = 2..3` 与 `if (spec.preferredKind) continue` 误杀，凡蒸汽/现代/混搭或含铁路世界书均构建地形坡度加权**全连通大陆铁路骨干网 + 1–2 条环线**（首都接入 **`100%`**、城市接入 **`100% >= 75%`**、每大陆单一连通分量），同时保持纯奇幻随机大世界 `0` 铁路不退化；并顺手修复 `useEntityMutations.ts:560` 重生成世界漏传 `eraPreset` 及世界书 `sea` 锚点过宽误淹内陆首都与湖盆的 2 处真机 Bug。
   - `src/renderer/drawRoutes.ts`、`drawSymbols.ts`、`reliefStamps.ts`、`exportSvg.ts`：落地三级道路视觉（一级双线驰道 / 二级省际大道 / 三级低倍自动淡化驿道）、羊皮纸罗盘飞空艇航线（现代客机仅保留于地图册主题）、高对比道砟护边+铁灰轨枕+套环枢纽站铁路样式；树木缩至 `40%` 严小于聚落图标并聚落化为微缩林冠簇，山峰沿造山脊线连绵排布并做前后遮挡消隐与背光排线阴影（`0` 底座溢海）。
4. **Wave 4 · 物理地理反作弊回归与 `1920×1080` 两轮真机多模态看图门禁**：
   - 新增 `tests/engine/phase22-v032-overworld-geography-and-rail.test.ts`（`5/5` 绿灯，覆盖随机大世界与 100% 通用虚构 303 条世界书塑形大世界），同步更新 `phase8` 旧 7 级等高线精确数组断言。
   - 在 `http://127.0.0.1:4173/` 以真实 Chrome `1920×1080` 完成两轮多模态逐张肉眼检查（默认种子大地图全景与 331% 特写、蒸汽时代全大陆首都铁路骨干网全景、本地 303 条大世界书一键塑形全景与 293% 湖泊+首都路网铁路枢纽特写），`0` 控制台报错、`0` 自动保存警告，全部达标。

## `v0.3.1` 制图美学与存储可靠性翻新回执（Phase 21 · Waves A–D）
1. **Wave A · 自动保存弹窗根治、IndexedDB 事务零中断与全生命周期孤儿切片回收**：
   - `src/adapters/indexedDbStorage.ts`：彻底消除 `'readwrite'` 事务内的重计算（Schema 校验、摘要构建）与跨 `await` 跳跃，`save()`/`saveAtlas()`/`delete()`/`garbageCollectOrphanBlobs()` 均在事务开启前完成校验与摘要预构建，并在原生 `onsuccess` 回调内同步链式提交，保留原生 `DOMException`（`QuotaExceededError`/`TransactionInactiveError`/`AbortError`）原因链。
   - `src/state/hooks/usePersistenceAndUndo.ts`、`src/ui/ToastBanner.tsx`、`src/ui/TopBar.tsx`：导出 `classifyPersistenceError` / `executePersistenceSaveWithRecovery` 按真实错误分级自愈——真 `QuotaExceededError` 先自动回收孤儿 Blob 并重试 1 次，仍满时给出带「清理历史底图缓存」一键按钮的提示；`TransactionInactiveError`/`AbortError` 自动 150ms 退避重试且绝不谎报配额满；`INVALID_DOCUMENT` 打印精确 Zod 路径并经 `sanitizeDocumentForPersistence` 安全裁剪后重试。
   - 全生命周期孤儿切片回收：在 `delete(id)` 基础上补齐启动水合后（`requestIdleCallback` / 2s 延迟）、底图替换/移除后与图集重置后的异步回收，并通过 `protectedHashes` + `activeBackdropIngestCountRef` 彻底杜绝回收与防抖自动保存竞态误删新底图切片。
   - `src/schema/validate.ts` 与 `schemas/map-document.v1.schema.json`：将 `meta.description` 上限从 `4000` 放宽至 `32000` 字符，并对超长文本/空名称与 `>200` 条世界书批量变更做分块与兜底清洗。
2. **Wave B · Watabou MFCG / Mike Schley 手绘城市美学重塑（两轮真机肉眼打磨）**：
   - **街坊组团重塑**：彻底废除 `buildingContext.ts` 零方差窄条火柴棍，启用 3 档开间多样性（窄铺 `8–11m`、联排 `12–19m`、大宅/行会 `20–34m` + L/U 转角楼，住宅/商业宽幅变异系数实测 `CV = 0.363–0.453 >= 0.28`）、3–8 栋沿街共墙连排组团（共墙毗邻率 `80.2%–93.9% >= 50%`）与 `2.5–4.5m` 穿堂窄巷、自然退进后墙与 `34.5%–48.9%` 围合内院（集镇 `town` 同步升级 3 档开间多样性，要塞 `fortress` 保持 `0` 住宅花园）；并在 `buildingContext.ts` 为所有非干道尽头路端增加免费端净空防错机制（`rawHalf + 1.38u`）。
   - **地标石砌院落与多轮廓建筑**：不再因地标占地清空整块街坊，所有地标均生成铺装石板院落/台基、矮院墙与门垛、前庭台阶、喷泉/摊棚与多瓣院树（裸露无纹理空地占比 `2.2%–3.5% <= 15%`），并按类别/语义分化出钟楼尖塔、12 边回廊穹顶、U 型政务厅、十字拱廊银行/交易所、双跨锻造工坊等多元屋脊轮廓（Canvas + SVG 1:1 对齐）。
   - **闭合城防、临江水门敌台、分水桥墩石拱桥与接驳码头**：全部开放城墙断口改为平口（`butt`）配方形/马面形 2.5D 临江水门敌台（零圆球断头、零干地水门、零跨河无门干道），常规敌台收至墙厚 `1.36–1.44×`，主干道穿墙绘双阙城门楼；主河道桥梁加宽并配备清晰可见的 2.5D 三角形分水桥墩（`computeBridgeCutwaterPiers` 100% 覆盖）、河面水纹与喇叭口桥头广场，同步裁剪城外农田孤桥与无路孤码头；修复 4 层台地城 `1F` 鬼街扎入 `2F` 基座问题（`0` 穿模）。
   - **城外有机条田与多瓣树冠**：农田按河岸与出城大道细分为错落条田并绘极淡弯曲犁沟、田埂与零星草舍；树木全面改用 `computeTreeCanopySilhouette` 多瓣融合手绘树冠 + 柔和落影。
3. **Wave C · 城图/大世界标签彻底隔离与大世界铜版画降噪**：
   - `src/renderer/overlayModel.ts` 与 `src/renderer/world/entitiesAndLabels.ts` / `cacheAndPipeline.ts`：处于街道子图或室内楼层时，外层 SVG 与 Canvas 同步屏蔽 `regions`/`realms`/`provinces`/`settlements`/`water` 全部宏观标签（实测泄露 `0` 条，彻底消除 48px 巨型黑字穿透顶栏）。
   - `src/renderer/city/geometry/labelPlacement.ts`、`labelObstacles.ts`、`labelsAndAnchors.ts`：剥离辖区名外围 `[ ... ]` / `【 ... 】` 方括号，建立全局单一屏幕空间碰撞网格按 `地标 > 辖区 > 主干道 > 次支路 > 水系/垂直连结` 严格排序落位，移除重叠兜底实现 `0` 叠字并避让左下角罗盘与比例尺。
   - `src/renderer/reliefStamps.ts` 与 `src/renderer/labels.ts`：降低山峰与火山墨色密度（透明度 `0.62–0.76`、火山烟缕柔化 `0.34`、拉宽同簇山脊间距）、以真实绘制半宽彻底清零图章底座溢海，并为大世界汉字地名加强羊皮纸退晕光晕且在文字核心区对重墨地形图章自动柔化退让（`0.28×`）。
4. **Wave D · 反作弊自动化回归与 `1920×1080` 真机两轮多模态视觉门禁**：
   - 新增 `tests/engine/phase21-v031-aesthetics-and-persistence.test.ts`（15/15 绿灯，含 100% 通用虚构 303 条大世界书、严格 W3C 自动提交模拟 IDB 并发压测与美学/标签反作弊断言），并按美学优先原则更新 `phase17` 过时的凑数栋数底线与 `phase9/10` 高并发墙钟余量。
   - 在 `http://127.0.0.1:4173/` 上以真实 Chrome `1920×1080` 完成两轮实机实拍与逐张肉眼检查（大世界全景、大世界 250% 山脉文字特写、本地 303 条大世界书重建主城 100% 鸟瞰与 320% 核心街区/地标/跨河大桥特写、港口与要塞子图），首轮揪出并返工清零了地标周边裸纸边/轮廓同质、内城墙滨河钝圆断头及城外孤桥/偏窄桥墩 3 项真视觉瑕疵，二轮复拍 0 控制台报错、0 自动保存警告、全部达标。

## 两阶段严格左移执行回执（`v0.3.0` Wave 3 / Phase 20 · 历史里程碑）

### 阶段 A：深水区几何进化与 WorldLoom 离线运行时同源瘦身
1. **Gate 0 · 编码前真红灯契约冻结（基线 `f6178f1`，`git diff HEAD -- src/ = 0 B`）**
   - `qa-wave3-gate0` 编写 `tests/engine/phase20-wave3-contours-houses-runtime.test.ts`（`2,583` 行，11 组定量契约，100% 通用虚构夹具），在 `f6178f1` 上实跑证明 **11/11 真红灯失败**（初始 SHA-256 `363C71E0...`）；
   - 集成期发现第 9 项在 Windows `cmd.exe` 下因 `{ shell: true }` 传未引号包裹的 `=>` 被误解析为文件重定向（`console.log(typeof`），仅将该行调用方式改为通过 `stdin` 向 `npx tsx` 传同一段脚本（断言本身零弱化），锁定最终规范哈希 **`5A9885A5EDB5E9AD961BF1BE24C276CD947863B35AD4BFC658156EFFF2DDA0EB`**，全程受 Stage A 4 席初审与 Stage B 终审 `0 B` 校验保护。
   - **主控前置可选契约冻结**：新增零 Zod 的 `src/schema/sanitize.ts`（供 `map-bridge-contract.ts` 引用，彻底剥离运行时对 `zod` 的依赖）；在 `RouteEntity` 增量添加可选 `progress?: number`（同步更新 `validate.ts` 与 `schemas/map-document.v1.schema.json`）；在 `RenderedCoastline` 增量添加 `hydrologyType?: 'exorheic' | 'endorheic_salt'` / `outletRiverId?`；在 `StreetBlockZone` 增量添加 `microElevationMeters?`。
2. **Gate 1 · 4 路物理互斥并发开发 + Stage A 4 席初审（两轮 4/4 全票 `[PASS]`）**
   - **工蜂 A1（`w3a-terrain-stamps` · `[WORLD-P1-1~3]`、`[WORLD-P2-1~3]`、`[WORLD-P3-1]`）**：
     - 河流平滑后按地形场严格单调回拉（50 世界 `459` 条河 `maxUphill = 0.000m`）+ 精确海岸线截断（`maxSeaOverhang = 0.000u`）+ 内陆湖出水河或 `endorheic_salt` 显式归类（`0` 孤立湖）+ 笔刷抬升山峰后水系自动重导流（`0` 河流悬浮 `+3500m` 雪峰）；
     - 升级为 **Delaunay Marching Triangles** 线性插值等高线与海底等深线（`0` 多层叠死、`2,238/2,238 = 100%` 示坡线严格指向下坡），海拔徽章自动避让城名；
     - `reliefStamps.ts` 保持 100% 纯叶子模块（仅 `import type`），接入陆地/海岸/河道蒙版裁剪（`5,931` 图章 `0` 落海、`0` 压主河）、未雕刻底图屏蔽种子幽灵图章、空白海洋手绘大陆正常出图章，并在 Canvas + SVG 全量接入 `'volcano'` 铜版画火山图章（含高粗糙度世界自然火山生成）；
     - 程序化大国自动划分行省（50 世界 `50/50` 达标世界 `0` 遗漏、80 世界矩阵 `77/77` `0` 遗漏）、清理 `1–5` 格跨海碎渣飞地（`0` 残留）、打破 `single-continent` / `inland-sea` 中心椭圆模具并均衡群岛与内陆平原聚落配额。
   - **工蜂 A2（`w3a-boolean-ai` · `[FIT-P1-1]`、`[FIT-P1-2]`）**：
     - `polygonBoolean.ts` 落地**精确平面图矢量 2D 多边形布尔**（40 笔连续东岸并/差集补涂下，西岸 `66/66` 峡湾顶点与 2 座内陆湖 **`maxDrift = 0`**；6 国复杂共享边界实测 **`gap = 0 sq.u, overlap = 0 sq.u`**；8 字/钥匙孔/五角星与 50 步随机压测 `selfX = 0`）；
     - `aiMapExtract.ts` / `aiVisionClient.ts` / `useMapStudio.ts` 实现有序行列槽位缓冲（正序/倒序/乱序 `maxAreaDiff = 0 sq.u`）、基于已精修 HD 重叠带追踪的凹海湾裁剪（不撕裂重叠缝且 `useMapStudio.ts` 透传 `{ chunkBounds, isMacro }`）、严格块内局部坐标映射（`9/9` 过关）与多拐点对称修剪 + 命名 3 块/U 型跨块公路缝合（`24/24` 排列 `0` 180° Z 折返）。
   - **工蜂 A3（`w3a-urban-trapezoid` · `[HOUSE-P1-2~4]`、`[HOUSE-P2-1~2]`）**：
     - 弯街与斜交街口启用扇形梯形与楔形转角临街排屋（100 城实测：`triple-ring` `13.2%–19.4%`、`crescent-harbor` `9.9%–17.2%`、`canal-venice` `15.7%–22.1%`），临街屋脊默认平行街道（`71.8%–80.6%` 平行，消除条形码横纹），东方四合院严限单栋 `<= 950㎡` / `<= 52m`（`0` 怪兽民宅），全 100 城 `0` 条 `< 2.5m` 碎折边；
     - 锐角街口空地由 `27.7m` 压至 `13.5m`、内城墙禁建带由 `51.0m` 收窄至 `34.8m`，`< 600㎡` 碎块自动转袖珍广场/微公园（`0` 墙房重叠）；
     - 接入自洽微地形高程 `blk.microElevationMeters` 与干道距离联合打分：**100/100 城（5 预设 × 20 种子）`0` 处贫富高程倒挂、`0` 处商贸干道倒挂**；43 座预设地标升级多翼复合轮廓与紧贴围墙；`>= 600%` 超微距 LOD 在 Canvas + SVG 增绘严格截断的瓦垄/烟囱/老虎窗与庭院细节（4 万+ 屋顶 `0` 穿檐、`0` `'evenodd'`）。
   - **工蜂 A4（`w3a-runtime-slim` · `[ARCH-P0-3]`、`[ARCH-P1-4]`、`[ROUTE-P1-5]`、`[ARCH-P3-1]`）**：
     - 通过 `src/schema/sanitize.ts`、预烘焙 `WmsBaseMapGeometry.runtimeScene`、独立 `src/runtime/runtimeBundleEntry.ts` 与 `src/runtime/runtimeCityRenderer.ts`，将 `dist/world-map-runtime.mjs` 从 `915,810 B` 瘦身 **`-74.1%` 至 `236,877 B`（`231.33 KB < 250 KB`，gzip `70.12 KB`）**，`0` React / `0` Zod / `0` `organicCityEngine` / `0` `'evenodd'`；移除 `src/runtime/index.ts` 的顶层 CSS 导入使纯 Node.js `import('./src/sdk.ts')` EXIT `0`；
     - `RuntimeMapRenderer` 同步接入城市 3 级 LOD（`LOD 3 = 32.17× LOD 1`，兼容无 `runtimeScene` 的旧版 `v0.2.x` 城市存档，抑制 `"无主荒原"`，解锁 `24×` 缩放）、行省、铜版画浮雕与火山、彩色等高线与示坡线、非地表 Z 图层（`subterranean` / `bathymetry`）与全主题无头/浏览器 14K 瓦片金字塔；
     - `drawRoutes.ts`、`evaluator.ts`、`converter.ts`、`runtimeRenderer.ts` 实现先起拱整条抛物线再按弧长截断 `progress`（`0.05 / 0.50 / 0.95` 距真实抛物线偏差均为 `0.000`）；清理 `examples/worldloom-bridge-demo.{html,ts}` 圆形贴纸与 `"geometry: null"` 裸文案，并同步 `docs/SCHEMA.md` 与 `docs/EMBEDDING.md` 至 `v0.3.0`。
   - Stage A 4 席初审全票 `[PASS]` 后，固化 5 大世界模板（45 哈希）+ 5 首都预设（55 哈希）共 **100 项 Stage A 金标准几何哈希基线**。

### 阶段 B：八大“巨型上帝单文件”零回归模块化拆分（`[ARCH-P2-2]`）
4 路物理互斥并发拆分，将 ~6.8 万行 8 份单体巨文件拆解为 **91 个高内聚、零循环依赖的子模块（全局最大文件仅 `1,652 <= 1,800` 行）**，原入口 100% 保留兼容重导出（`137/137` 运行时值导出 + `56/56` 类型导出零丢失）：
- **工蜂 B1（`w3b-city-split`）**：`src/generators/organicCityEngine.ts`（`26,220L -> 20L` 入口）+ `src/generators/city/*.ts`（24 模块，最大 `1,652L`）；
- **工蜂 B2（`w3b-render-split`）**：`drawStreetLayout.ts`（`33L`）+ `src/renderer/city/*.ts`（14 模块，最大 `1,450L`）、`streetLayoutGeometry.ts`（`53L`）+ `src/renderer/city/geometry/*.ts`（6 模块，最大 `1,404L`）、`canvasRenderer.ts`（`41L`）+ `src/renderer/world/*.ts`（8 模块，最大 `1,552L`）；
- **工蜂 B3（`w3b-ui-state-split`）**：`useMapStudio.ts`（`1,286L`）+ `src/state/hooks/*.ts`（11 模块，最大 `1,408L`）、`MapViewport.tsx`（`179L`）+ `src/ui/viewport/*.ts(x)`（7 模块，最大 `1,202L`）；
- **工蜂 B4（`w3b-gen-wb-split`）**：`src/engine/generator.ts`（`59L`）+ `src/engine/world/*.ts`（7 模块，最大 `1,635L`）、`src/adapters/worldbookGeoIndexer.ts`（`39L`）+ `src/adapters/worldbook/*.ts`（6 模块，最大 `1,471L`）。

## 《Gate 2 四席终审独立签字报告》（`v0.3.0` Wave 3 · 全票 `[PASS]`）

| 席位 | 审查范围 | 结论 | 终审独立核验要点与证据 |
| --- | --- | :---: | --- |
| **Seat 1 · `auditor-w3-final-frozen`** | 4 份冻结契约、Stage B 行数上限、导入无环与静态门禁 | **`[PASS]`** | `phase17/18/19/20` 4 份 SHA-256 全部精确一致且 **`51/51` PASS**；Stage B 91/91 模块全部 `<= 1,652 <= 1,800` 行、`0` 新增/Stage B 循环导入；9 核心目录 `0` React、全仓 `0` `'evenodd'`、`0` 原生弹窗、`package.json` `0 B` 改动、`hygiene` `246/0`、`tsc 0`、`eslint 0` |
| **Seat 2 · `auditor-w3-final-runtime`** | Post-Stage-B 离线运行时体积、零膨胀、无头 SDK 与全特性对等 | **`[PASS]`** | `dist/world-map-runtime.mjs` = **`236,877 B`（`231.33 KB < 250 KB`，gzip `70.12 KB`）**，`21/21` sourcemap 与磁盘源码逐字节一致、`0` bloat；纯 Node `import('./src/sdk.ts')` EXIT `0`（`497` 导出、`0` CSS 报错）；`dist/world-map-runtime.mjs` 实跑 `LOD 3 = 32.166× LOD 1`、`24×` 缩放、旧版城图回退、省/浮雕/火山/等高线/Z 层/瓦片金字塔及 `air_lane` `progress`（`0.05/0.50/0.95` 偏差 `0.000`）；`43/43` 桥接与集成测试 PASS |
| **Seat 3 · `auditor-w3-final-equiv`** | Stage B vs Stage A 逐字节几何等价、导出兼容与冷确定性 | **`[PASS]`** | 相对 Stage A 金标准基线：**5 大世界模板 `45/45` 哈希 + 5 首都预设 `55/55` 哈希 = `100 / 100` 逐字节完全一致（`0` 差异）**；跨进程与同进程冷确定性 `0` 差异；8 份入口 **`137/137` 值导出 + `56/56` 类型导出**零缺失；`43/43` 引擎/世界书/渲染单测 PASS |
| **Seat 4 · `auditor-w3-final-chrome`** | `http://127.0.0.1:4173/` 字节一致性 + 3 站点 5 张真机 Chrome CDP 实拍 | **`[PASS]`** | `/`、`worldloom-bridge-demo.html`、`embed-host-demo.html`、`world-map-runtime.mjs` 全部 HTTP `200` 且与 `dist/` SHA-256 逐字节一致；主工作台大世界（`60fps`）、`685%` 超微距梯形房/瓦垄烟囱（2× 放大裁图核验 `0` 穿檐）、`1280×720` 城图全景、`worldloom-bridge-demo`（`60fps`，`0` 圆形贴纸与 `"geometry: null"`）及 `embed-host-demo`（`wms:ready` 握手）5/5 全部过关，`0` 应用报错 |

## 实测证据汇总与未验证项
- **4 份冻结契约 SHA-256（全程受检零篡改）**：
  - `tests/engine/phase20-wave3-contours-houses-runtime.test.ts`: `5A9885A5EDB5E9AD961BF1BE24C276CD947863B35AD4BFC658156EFFF2DDA0EB`（`11/11` PASS）；
  - `tests/engine/phase19-wave2-crossscale-settlements.test.ts`: `32BEE3FFE60FC00B371D5A6594BD5E6F66495C991822B3C2AAF1BDCB34DA3C11`（`12/12` PASS）；
  - `tests/engine/phase18-wave1-stop-bleeding.test.ts`: `4AE44EC576CDABEACD8566BFBC5CECEEEA561DD410BA81B1DD50C075F2C25CA3`（`16/16` PASS）；
  - `tests/engine/phase17-capital-lanes-and-eaves.test.ts`: `80EB89BF14CD83A0775CC78D5A073877F5A08C1654C05A31D58AFCE9EF2470C7`（`12/12` PASS）。
- **`npm run check`（最终全门禁退出码 `0`）**：`tsc --noEmit` `0` errors、`eslint .` `0` errors / `0` warnings、`vitest run` **`36/36` 套件 / `394/394` 用例全绿（`22.04s`）**、`hygiene` 扫描 `246` 文件 `0` 违规、`vite build` + `build:runtime` 全绿；`package.json` `0 B` 改动。
- **未验证边界与非阻塞后续项**：
  - 本轮未执行 `git push`、未打 Git Tag、未公网部署，未调用付费公网视觉 API Key；
  - Final Seat 1/4 顺手记入 2 条非阻塞微打磨建议（`overlayModel.ts:31` 既有历史导入改指向 `./world/entitiesAndLabels` 可顺手清零最后 1 处既有 `HEAD` 级运行时环；`1280×720` 全景城图最北侧海牌贴近面包屑右缘，轻拖即可避让）；
  - `driver-accepted` 需由用户亲自打开 `http://127.0.0.1:4173/`、`/examples/worldloom-bridge-demo.html` 与 `/examples/embed-host-demo.html` 实玩确认。

## 下一道门（Next Gate）
- **当前停止点**：等待用户亲手刷新 `http://127.0.0.1:4173/` 验收 **`v0.3.2` 大地图自然地理物理建模与古典舆图交通网络大翻新**（检查默认大地图的绵延造山脊线、15 级加密等高线与坡面阴影、北纬/高海拔物理雪线、树枝状入海水系、共线三级公路与微缩手绘山林；切换「蒸汽工业」重新生成或导入世界书一键塑形，检查圆润合湖与全连通大陆首都铁路骨干网），确认 `driver-accepted` 或下达发布/下一版本指令。
- **约束**：未收到用户明确指令前，不执行 `git push`、发版打标或公网部署；全仓严禁写入本机绝对路径或私有世界书名称/地名。
