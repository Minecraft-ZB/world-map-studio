# 架空地图生成器（world-map-studio）进度与交接

> 唯一进度账本 · 最后更新：2026-12-26

## 当前阶段
- **状态**：**`v0.3.0` Wave 3（Phase 20 · 严格两阶段串行蜂群：Stage A 地形水文/等高线/精确局部矢量布尔/AI 分块缝合/梯形临街房与高程分区/离线运行时同源瘦身 `< 250 KB` → Stage B 八大巨型单文件零回归模块化拆分）** 已全面完工并通过终审，全维度审计清单 `docs/AUDIT-v0.2.0.md` 全部 72 项缺陷条目已清零闭环！`npm run check` 全绿（**36 套件 / 394 项单测 `394/394` 全绿**，含 `phase17/18/19/20` 全部 4 份冻结契约 `51/51` 全绿、`eslint --max-warnings=0`、`hygiene` `246` 文件 `0` 违规、`0 evenodd`、`0 React` in 9 核心层），`dist/world-map-runtime.mjs` 瘦身至 **`236,877 B`（`231.33 KB < 250 KB`，gzip `70.12 KB`）**，纯 Node.js `import('./src/sdk.ts')` EXIT `0`，Stage B 拆分后 `91` 个模块全部 `<= 1,652 <= 1,800` 行且与 Stage A 金标准基线 **`100 / 100` 逐字节完全一致**，Stage A 4 席初审 + Final Gate 2 4 席终审 + Chrome CDP 三站点 5 图实测全票 **`[PASS]`**，待用户亲手试用确认（`driver-accepted`）
- **仓库根目录**：`./`（独立静态 Web 应用、纯 TS 核心层与独立离线 ESM 运行时，MIT 开源协议）

## 两阶段严格左移执行回执（`v0.3.0` Wave 3 / Phase 20）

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
- **当前停止点**：等待用户亲手验收 `v0.3.0` Wave 3（`http://127.0.0.1:4173/` 大世界行省/铜版画山林与火山/Delaunay 等高线、钻进城池放大至 `600%+` 看梯形临街房与瓦垄烟囱、打开 `/examples/worldloom-bridge-demo.html` 与 `/examples/embed-host-demo.html` 体验 `231 KB` 离线运行时与跨网页联动），确认 `driver-accepted` 或下达发布/下一版本指令。
- **约束**：未收到用户明确指令前，不执行 `git push`、发版打标或公网部署。
