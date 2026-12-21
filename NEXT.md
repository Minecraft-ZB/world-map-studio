# 架空地图生成器（world-map-studio）进度与交接

> 唯一进度账本 · 最后更新：2026-12-22

## 当前阶段
- **状态**：**Phase 16（左移 Shift-Left 3 门禁工程流：Gate 0 先写 17 项冻结红灯契约 + 四席前置预审 → Gate 1 城池 5 处微瑕清零 + 大世界 Azgaar 级手绘浮雕图章 + 进阶地形雕刻画笔与一键重算水系 → Gate 2 23 张真机 Chrome CDP `1440×900` 实拍与 4 席只读审图委员会 Round 2 全票 `[PASS]`）** 已全部完成，通过 `npm run check`（**32 套件 / 343 项单测 343/343 全绿**，含 Gate 0 冻结契约 **`phase16-shiftleft-contracts.test.ts` `17/17` 全绿且 SHA-256 `2D3D603825339574` 零字节篡改**、`eslint --max-warnings=0`、`hygiene` `156` 文件 `0` 违规、`src/bridge/` 与 `package.json` 严格 `0` 字节改动、`0 evenodd`、`0 React`），待用户亲手试玩确认（`driver-accepted`）
- **仓库根目录**：`./`（独立静态 Web 应用、纯 TS 核心层与独立离线 ESM 运行时，MIT 开源协议）

## 左移（Shift-Left）3 门禁执行回执（Phase 16）
1. **Gate 0 · 编码前契约冻结与真红灯实证（`git diff -- src/ = 0 B`）**
   - 编写并冻结 `tests/engine/phase16-shiftleft-contracts.test.ts`（100% 通用虚构夹具，17 项精确到几何/像素/渲染集成的红线断言）；
   - 四席只读审图官前置预审共揪出并封堵 **14 处潜在漏洞与边界死角**（含 `preRealms` 死锁风险、14K 底图叠加地形雕刻防污染兜底、运河平移作弊防线、北门外牌防侵城墙、全主题低饱和色素与 SVG 图层 Z-order 守护等）；
   - 在完全未改动 `src/` 业务代码的前提下实跑 **`17/17` 全部真红灯失败（Red Proof）**，锁定文件哈希 `SHA-256 = 2D3D603825339574A24C3CBE0D525B1EAF137E9EB949098C51F96EA55401D815`，4 席全票签发 `[GATE-0 PASS]` 后才解锁 Gate 1。
2. **Gate 1 · 3 大目标并行实现与门禁全绿（冻结契约 0 字节改动）**
   - **目标 1 · 城池 5 处微瑕彻底清零**（`src/generators/organicCityEngine.ts`、`src/renderer/drawStreetLayout.ts`、`src/renderer/streetLayoutGeometry.ts`、`src/renderer/exportSvg.ts`、`src/renderer/viewport.ts`、`src/state/useMapStudio.ts`）：
     - ① 东方方城 `西市百工锻造坊` 彻底打破百叶窗横条重复，混入 L 形锻造坊、南北向仓库翼楼、紧凑窑院与露天货场；`太极紫宸殿` 南侧 `东西长安大道` 东西两半严格拉齐（`0.00u` 纵差）且全城内部主干道严格正交；
     - ② 全部城内地标（含西南角 `百炼铁匠坊`、`河畔货栈码头`）9 点标注框强制锁在 `outerWall.outerRing` 内（`0` 飘出农田、`0` 静默丢标）；`星穹大图书馆` 东北留白梯形块补足绿园与密集街坊；彻底根除西门/内城墙外孤立短岔桩、`0` 连通浮岛与 `帝国凯旋大道` 西端平切断头；
     - ③ 运河水城（`river-island-canal-venice`）打散南北运河近镜像对称，新增平滑弯曲的威尼斯斜向支渠与独立石桥（`0` 夹缝碎岛），并补齐东南外城墙水门与墙内约束（`0` 城外农田漏屋）；
     - ④ 奇观拱桥半圆观景挑台精确计算弧线外框并避让邻近细街转角（`>= 1.0u` 净距，保持真实挑台尺度）；
     - ⑤ 抽取 Canvas + SVG 共用的 `solveStreetLayoutBoundaryAnchorPlaques`，全 5 城东南北外部铭牌严格避开顶栏、右上角 `分区图例`、底部 `TimelineBar` 与 `1440×900` 视口边缘（`0` 裁切、`0` 互撞、`0` 侵墙）；新增 `fitCitySceneToViewport`，无论首次进城还是点击「重塑城池」均自动落在 **`92%`** 呼吸留白视角（`1280×720` 自适应）。
   - **目标 2 · 大世界 Azgaar 级复古手绘浮雕图章（Canvas 2D + SVG 1:1 同步）**（新增纯 TS `src/renderer/reliefStamps.ts`，接入 `src/schema/types.ts`、`src/schema/validate.ts`、`schemas/map-document.v1.schema.json`、`src/renderer/canvasRenderer.ts`、`src/renderer/exportSvg.ts`、`src/ui/LeftPanel.tsx`、`src/ui/labelsZh.ts`）：
     - 在 `ALL_OPTIONAL_LAYER_IDS` 新增可选图层 `'reliefStamps'`（`手绘地形图章`），零外部资源、0 `'evenodd'`、WeakMap 按 `RenderScene` 缓存、Canvas 2D 采用 `CANVAS_PATH_CHUNK = 128` 锁死 60fps；
     - 提供 8 类手绘铜版画矢量图章（4 套不同形态的扫弧凹面高山雪峰/峻岭、柔和丘陵、针叶/阔叶/热带簇状林木、新月沙丘、湿地芦苇），山脉严格对齐真实山地高程阈值并按由北向南逐峰遮挡绘制（**`0` 平原误刷、`0` X 光穿线、`0` 海洋湖泊误刷、`0` 聚落压字、`0` 军训网格**），自动适配羊皮纸/地图册/深色战术三套低饱和配色，SVG 严格排在 `layer-biomes` 后、`layer-settlements` 与 `layer-labels` 前；
     - **原画底图保护红线**：`shouldRenderReliefStamps` 在存在导入图片底图（含已叠加地形雕刻 `hasSculptedTerrain: true`）或 `tracing-overlay` 透明描图主题下默认严格返回 **`false`（`0` 污染用户原画）**，仅在用户主动打开 `手绘地形图章` 开关后按需叠加。
   - **目标 3 · 进阶地形雕刻画笔与一键重算水系/生态**（`src/schema/types.ts`、`src/schema/validate.ts`、`schemas/map-document.v1.schema.json`、`src/engine/mutations.ts`、`src/state/types.ts`、`src/state/useMapStudio.ts`、`src/ui/ToolDock.tsx`、`src/ui/MapViewport.tsx`）：
     - 新增 **`平滑地形（柔和过渡）`**（`mode: 'smooth'`，邻域均值守恒拉普拉斯平滑，平顶高原 `0` 漂移、远端 `0` 污染）与 **`边缘柔锐衰减`** 滑杆（`falloffSharpness ∈ [0, 1]`，覆盖 `raise`/`lower`/`jagged`，整笔拖拽合并为 **1 步原子 `Ctrl+Z` 撤销**）；
     - 新增 **`一键重算水系与生态`** 指令（`{ type: 'terrain:recomputeHydrology', recomputeBiomes?: boolean }`），按雕刻后高程重算严格下坡自然河网（`0` 上坡倒流）与气候生态，**100% 保留手绘河湖（`wms.geography`）、聚落、自定义势力几何与全部势力元数据、行省及路线**，支持单步 `Ctrl+Z` 秒级还原；严格保持 `src/bridge/` `0 B` 改动。
3. **Gate 2 · 真实 Chrome CDP 全景/微距实拍与四席终审**
   - Round 1 实测中第 2 席与第 3 席精准拦下大世界山脉阈值偏低导致的平原误刷/X 光穿线、威尼斯侧渠贴边夹缝与东南墙外漏屋、东/南路牌边缘裁切及三重城西端断头路；Round 2 全部根治并重拍 **23 张 `1440×900` 真机截图**，最终获 **4 席全票 `[PASS]`**。

## 《4 席专职审图委员会逐项签字报告》（Phase 16 · Gate 0 + Gate 2 Round 2 全票 `[PASS]`）

| 席位 | 审查范围 | Gate 0 预审 | Gate 2 R1 | Gate 2 R2 | 终审独立核验要点与证据 |
| --- | --- | :---: | :---: | :---: | --- |
| **Seat 1 · `auditor-p16-macro`** | 大世界浮雕图章、原画保护红线、地形雕刻与重算水系 | `[GATE-0 PASS]` | `[PASS]` | **`[PASS]`** | 3 主题大世界 `100%` 生态纯度（`0` 平原误刷山、`0` X 光穿线、`0` 入水、`0` 撞城）；`tracing-overlay` 原画底图默认 `0` 图章且支持手动开启；抬山+平滑+一键重算水系实拍见效且单步 `Ctrl+Z` 还原；5 城零回归 |
| **Seat 2 · `auditor-p16-aesthetics`** | 复古铜版画质感、去百叶窗/去贴纸感与全视口排版 | `[GATE-0 PASS]` | `[REJECT]` | **`[PASS]`** | Round 2 铜版画 4 型凹面山脊与林木/丘陵质感脱胎换骨；`西市百工锻造坊` `0` 百叶窗重复；`东西长安大道` 笔直贯通；5 城东南北路牌 `100%` 未裁切且避开全部 HUD；威尼斯侧渠与东南城垣自然雅致 |
| **Seat 3 · `auditor-p16-topo`** | 5 城零穿模拓扑、路牌/城墙/运河/奇观拱桥净距 | `[GATE-0 PASS]` | `[REJECT]` | **`[PASS]`** | 15 张城图实拍（`92%` / `240%–261%` / `480%–495%`）：`帝国凯旋大道` 西端平切断头清零；西南地标 100% 墙内；`星穹大图书馆` 东北补齐；威尼斯侧渠 `0` 夹缝且东南 `0` 墙外漏屋；奇观拱桥双挑台清澈避让细街 |
| **Seat 4 · `auditor-p16-gate`** | Gate 0 防篡改、工程红线、60fps 帧率与隐私防火墙 | `[GATE-0 PASS]` | `[PASS]` | **`[PASS]`** | `phase16-shiftleft-contracts.test.ts` SHA-256 `2D3D603825339574` **0 字节改动且 17/17 全绿**；`src/bridge`=`0 B`、`package.json`=`0 B`；`32/32` 套件 `343/343` 全绿；`hygiene 156/0`、`dist` 隐私扫描 `0` 命中、`0 'evenodd'`、`0 React`；真实 Chromium 独立实测大世界（开浮雕图章）`140` 帧 `avg=16.8ms / max=33.4ms / over100=0`、巨都 `134` 帧 `avg=17.3ms / max=83.7ms / over100=0`、`0` JS 报错、`ToastBanner` 无遮挡 |

## 实测证据汇总与未验证项
- **`git diff -- src/bridge`**：严格 **0 字节改动**；**`git diff -- package.json`**：严格 **0 字节改动**
- **Gate 0 冻结契约防篡改核验**：`tests/engine/phase16-shiftleft-contracts.test.ts` SHA-256 `2D3D603825339574A24C3CBE0D525B1EAF137E9EB949098C51F96EA55401D815` 与 Gate 0 冻结版本 100% 一致（`17/17` PASSED）；`tests/` 中仅同步更新 1 处既有 Phase 8 `ALL_OPTIONAL_LAYER_IDS` 枚举断言
- **`npm run check`（最终构建退出码 `0`）**：`tsc --noEmit` `0` errors、`eslint .` `0` errors / `0` warnings、`vitest run` **`32/32` 套件 / `343/343` 用例全绿**、`hygiene` 扫描 `156` 文件 `0` 违规
- **核心产物与洁净度**：`dist/world-map-runtime.mjs` **`760.83 kB`（gzip `197.67 kB`，`0` React 引用）**；全仓 `src/` 与 `dist/` **`0` 处 `'evenodd'`**；本地临时 `.local-fixtures/` 已彻底清除（`0` 私有路径/作品名/地名残留）
- **未验证边界**：本轮未在真实浏览器使用付费公网视觉 API Key 复测外部 AI 识图直连；未执行 `git push` 或公网部署；`driver-accepted` 需由用户亲自打开 `http://127.0.0.1:4173/` 试玩确认。

## 下一道门（Next Gate）
- **当前停止点**：等待用户打开 `http://127.0.0.1:4173/`（及 `/examples/worldloom-bridge-demo.html`），亲手体验大世界手绘浮雕图章（三主题切换 + 导入底图防污染）、地形平滑/锐度画笔与一键重算水系（含 `Ctrl+Z` 单步还原）以及 5 座精修城池，确认 `driver-accepted` 或提出后续需求。
- **约束**：未收到用户明确指令前，不推进后续规划，不执行 `git push` 或公网部署。
