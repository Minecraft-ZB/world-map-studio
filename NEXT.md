# 架空地图生成器（world-map-studio）进度与交接

> 唯一进度账本 · 最后更新：2026-12-25

## 当前阶段
- **状态**：**`v0.2.2` Wave 2（Phase 19 · 跨尺度地理对齐、全聚落去玩具化、多层立体台地与地下暗渠重构、大世界防穿海/防交叉寻路及世界书 NLP 语义纠偏）** 已通过严格左移 3 门禁全部完工，`npm run check` 全绿（**35 套件 / 383 项单测 `383/383` 全绿**，含 Gate 0 冻结契约 **`phase19-wave2-crossscale-settlements.test.ts` `12/12` 全绿且 SHA-256 `32BEE3FF` 零字节未改**、`phase18` `16/16` 与 `phase17` `12/12` 均 `0` 字节未改、`eslint --max-warnings=0`、`hygiene` `159` 文件 `0` 违规、`0 evenodd`、`0 React`），3 席独立只读审计委员会 + 真机 Chrome DevTools MCP 9 张高分辨率实拍全票 **`[PASS]`**，待用户亲手试用确认（`driver-accepted`）
- **仓库根目录**：`./`（独立静态 Web 应用、纯 TS 核心层与独立离线 ESM 运行时，MIT 开源协议）

## 左移（Shift-Left）3 门禁执行回执（`v0.2.2` Wave 2 / Phase 19）
1. **Gate 0 · 编码前真红灯契约冻结（`git diff HEAD -- src/ schemas/ scripts/ tests/ = 0 B`）**
   - 由专职测试工蜂 `qa-wave2-gate0` 在基线 `dc293aa` 上零业务改动编写并冻结 `tests/engine/phase19-wave2-crossscale-settlements.test.ts`（`2,225` 行，100% 通用虚构夹具，12 组精确几何/拓扑/多聚落/多层/寻路/NLP 契约断言）；
   - 实跑证明 **`12/12` 全部真红灯失败（Red Proof）**，锁定哈希 `SHA-256 = 32BEE3FFE60FC00B371D5A6594BD5E6F66495C991822B3C2AAF1BDCB34DA3C11`；Gate 1/2 全程严守 3 份冻结契约（`phase19` / `phase18` / `phase17`）与 `package.json`、`src/bridge/` 零字节改动。
2. **Gate 1 · 前置可选契约 + 3 路物理互斥并发开发（`organicCityEngine.ts` 唯一独占）**
   - **主控前置可选契约**（`src/schema/engine-contract.ts`、`src/engine/registry.ts`）：增量补充 `CityCompassHint`、`CityLandmarkSpec.compassHint?` 与 `MapGeneratorContext.eraPreset?`；
   - **工蜂 A · `w2-world-routing`**（大世界寻路、锚点同步、时代村落、空线拾取与城图精绘）：
     - `[ROUTE-P0-2]` & `[ROUTE-P1-1]` `pathfinding.ts` 与 `drawRoutes.ts` 将 `wms.geography.lakes` 纳入水域阻断、升级向心 Catmull-Rom + 海岸/湖岸安全包络回拉，并在**平滑后完整曲线**上执行 `LandRoutePlanarGuard`（含 `mutations.ts` `autoPath`），16 组随机大世界 171 条陆路实测 `0` 穿海、`0` 穿自定义湖、`0` 荒野 X 交叉；
     - `[ROUTE-P0-3]` & `[CITY-P2-1]` `atlasTree.ts` 与 `useMapStudio.ts` 补齐 `cityScale` 透传（巨都 `5.0 m/u`）与 `refreshChildNodeBoundaryAnchors` 动态同步（重进/重塑子图实时同步父图新增路线与河道），转发 `lm.compassHint` 进城池蓝图；
     - `[ROUTE-P1-2/3/4]` & `[ROUTE-P2-1/2]` `populateEraRuralSettlements` 新增村落 `0%` 孤岛（34/34 全部连通）；群岛 `sea_lane` 取消 `allowFallback` 实现 `0/92` 旱地行舟；2 点抛物线 `air_lane` 弧顶 `hitTest` 4/4 命中、`+` 手柄误差 `0.00u`、低缩放 `0` 幽灵误中、`2F/3F/B1` 及海侧路牌自动过滤；新增冻原/高山惩罚、Y 型合流偏置、铁路弯道平顺与现代航空线保障；
     - Round 2 配合 `drawStreetLayout.ts` 落地 Canvas/SVG 1:1 雕刻石砌台地基座（`二层台地石砌基座`）、地下暗渠玄武岩穹顶大厅与荧光石廊、村落柔和过渡宅基、海防要塞封闭 C 型护城河与顶栏北门路牌避让。
   - **工蜂 B · `w2-city-settlements`**（独占 `src/generators/organicCityEngine.ts` · 跨尺度对齐与 9 类聚落重构）：
     - `[ROUTE-P0-1]` 废除 4 方向硬量化，实现 **360° 连续方位海湾/码头/栈桥/城墙朝向**（16 方位全扫误差 `<= 1.85°`，16 组真实世界 77/77 海港 `max 11.1°`、78/78 临海都城 `max 11.6°`，`0/78` 旱地水门；穿城河进出方位误差 `<= 20°`；港口区名改为 `港务督署高台区`）；
     - `[CITY-P0-1]` & `[CITY-P1-4]` 彻底废除 6 栋方盒 `buildRuralVillage` 占位符：独立实现 **`town`**（`440` 栋合理尺度街屋、中位 `130㎡`、中心集市、兼容父图河流/海湾锚点、`0` 路房重叠且桥头断联 `<= 1.03u`）、**`village`**（`58–74` 栋沿蜿蜒乡道聚居、紧贴凸包柔和宅基零 90° 矩形十字、80+ 块不规则有机田畴、全接父图路牌）、**`fortress`**（陆地与临海要塞 100% 强制双层/C 型引海护城河 + 棱堡 + `guardhouse`，`0` 贵族花园、`0` 无水港务误标）、**`airport`**（`2520m × 42m` 主跑道、平行滑行道、停机坪/机库、航站楼与塔台、`0` 农田）与 **`ruin`**（5 段断壁残垣、坍塌广场、荒草碎石、`0` 农田、默认人口 `0`）；
     - `[CITY-P0-2]`、`[CITY-P1-1/2/3]` & `[CITY-P2-1]` 无城墙城市与海港 100% 生成 `L1` 主干道并延伸至画布边缘父锚点（`0.00u`）；跨河大桥 100% 与城内主次干道无缝汇流（`<= 0.18u`）；真正激活 `river_island` 双支流合围有桥河心岛街区；重平衡 L3 小巷与 L4 细通道（L4 占比降至 `68%–76% < 80%`，`<35°` 尖角岔口压至 `0–15 < 40`）；顺手根除 `enforceWallRoadContract` 贴墙切线潜在死循环；
     - `[CITY-P0-3]` 重铸 `1F/2F/3F/B1` 四层立体王都：`2F` 上下阶梯净距 `262–280u >= 24u`、`0` 埋入屋顶、`0` 奇幻现代电梯、`3F/1F` 半径比 `0.500 >= 0.45`、`1F` 独立石砌基座豁免变绿草坪且彻底清理基座内幽灵街道与飘字、`2F/3F/B1` `0` 地面城门泄漏、`B1` 保留 `14` 条贯通全暗厅与东西竖井的地下石廊及暗色玄武岩穹顶（`0` 地表瓦房）。
   - **工蜂 C · `w2-worldbook-nlp`**（`src/generators/cityBlueprintParser.ts`、`src/adapters/worldbookGeoIndexer.ts`）：
     - `[CITY-P1-5]` 全链路补齐 8 方位 `compassHint`（含 `promptForBlueprint` 方位前缀保留与 `parseCityBlueprintPrompt` 无损回环）、否定从句作用域过滤（杜绝“没有运河/没有皇宫”反生成同名实体与重注默认）、人口与聚落规模防吹胖、尾部中心语优先的地标分类与保尾智能截断（`...炼金术师协会中央秘银大图书馆` 精准归类 `library` 且优先取正文 `城北` 方位）、完整 `parseChineseNumeral` 复合中文数词解析。
3. **Gate 2 · 3 席独立只读审计（3 轮严苛闭环）+ 真机 Chrome DevTools MCP 9 图实拍**
   - Round 1 中 3 席各自独立深挖出 10 项真缺陷（Seat 1 揪出斜向海湾 4 方位量化、2 处旱地水门与小镇漏水系；Seat 2 揪出世界书->蓝图链路漏传 `compassHint` 与复合长地标误判；Seat 3 看真实 Chrome 截屏揪出 `1F` 绿草坪幽灵街、村庄 90° 矩形十字、临海要塞缺护城河与 `B1` 零地道及地表瓦房）；
   - Round 2 三路互斥并发全部根治；Seat 1/2 复审时再揪出 1 处河岸小镇外桥越界与 `st-br-tie-*` 晚铺压房回归，Worker B 即刻秒修并重跑 `npm run check` 全绿、重拍 `青谷驿` 河镇实机截屏，最终 **3 席无条件全票 `[PASS]`**。

## 《3 席独立只读审计委员会逐项签字报告》（`v0.2.2` Wave 2 · 全票 `[PASS]`）

| 席位 | 审查范围 | R1 | R2 | 终审 | 终审独立核验要点与证据 |
| --- | --- | :---: | :---: | :---: | --- |
| **Seat 1 · `auditor-w2-crossscale`** | 16 组大世界随机压测、寻路防穿海/防交叉、360° 跨尺度海湾/河道、锚点同步、空线拾取与红线哈希 | `[REJECT]` | `[REJECT]` | **`[PASS]`** | 3 份冻结哈希与 `package.json`/`src/bridge` 0 改动；16 世界 171 陆路 `0` 穿海/`0` 穿湖/`0` X 交叉，92 海线 `0` 旱地行舟，34 时代村 `0%` 孤岛；360° 16 向海港/都城 `maxErr 1.79°–1.85°`，77/77 实景海港 `max 11.1°`、78/78 临海都城 `max 11.6°` 且 `0/78` 旱地水门；20/20 沿海镇 + 10/10 真实河镇 `stOv=0, wtOv=0, maxBrGap<=1.03u` |
| **Seat 2 · `auditor-w2-settlements`** | 全 9 类非预设聚落、四级路网质量、Phase 17 零退化、4 层立体王都与世界书 NLP 对抗样本 | `[REJECT]` | `[REJECT]` | **`[PASS]`** | 9 类 `SettlementKind` 全过关（14 座合成+真实河镇 `440` 栋/`rOv=0`/`maxBrGap<=0.76u`）；`triple-ring` L4 `73.5–75.9%` / 尖角 `13–15`、`eastern-grid` L4 `68.0–69.4%` / 尖角 `0–1`，Phase 17 临街率 `99.7–99.9%` / `0` 穿模；4 层王都 `sep2F=262.9–275.2u`、`0` 电梯、`3F/1F=0.500`、`B1` `14` 地道/`0` 民宅；4/8 向世界书 + 复合长地标 `library/north` 全链路 `100%` 命中 |
| **Seat 3 · `auditor-w2-live-chrome`** | `http://127.0.0.1:4173/` 与 `dist/` 字节一致性 + 9 张真机 Chrome MCP 高清实拍 | `[REJECT]` | — | **`[PASS]`** | `http://127.0.0.1:4173/` HTTP `200` 与 `dist/index.html` SHA-256 `196CD281...` 字节一致；9/9 实拍全过关：北偏东海港 `碧镜湾`、穿城河镇 `青谷驿`、零矩形十字自然村 `狼峰村`、海防 C 型引海护城河要塞 `凛铁驿`、跑道航站楼空港 `辉原府`、石砌台地无幽灵街 `崇川王城 1F/2F/3F` 及 14 条石廊 + 玄武岩穹顶 `B1` |

## 实测证据汇总与未验证项
- **冻结契约与受保护文件（全部 `0 B` 改动）**：
  - `tests/engine/phase19-wave2-crossscale-settlements.test.ts` SHA-256 `32BEE3FFE60FC00B371D5A6594BD5E6F66495C991822B3C2AAF1BDCB34DA3C11`（`12/12` 全绿）；
  - `tests/engine/phase18-wave1-stop-bleeding.test.ts` SHA-256 `4AE44EC576CDABEACD8566BFBC5CECEEEA561DD410BA81B1DD50C075F2C25CA3`（`16/16` 全绿）；
  - `tests/engine/phase17-capital-lanes-and-eaves.test.ts` SHA-256 `80EB89BF14CD83A0775CC78D5A073877F5A08C1654C05A31D58AFCE9EF2470C7`（`12/12` 全绿）；
  - `git diff HEAD -- package.json` = `0 B`；`git diff HEAD -- src/bridge` = `0 B`。
- **老测试最小同步说明**：仅同步 2 处既有测试以契合 Wave 2 新规——`tests/engine/phase6-multitier-city-blueprints.test.ts` 将 `ba_p6_north` 检查收口至 `floor-1f` 并断言 `2F/3F` 返回 `null`（防地面路牌泄漏）；`tests/engine/phase9-truescale-contours-hydrology.test.ts` 仅加长 Vitest 用例超时至 `15_000ms`（避免 35 套件满载并发误超默认 5s；单跑实测 `1,578ms`，所有 `< 750ms` 合成与几何断言零放宽）。
- **`npm run check`（最终全门禁退出码 `0`）**：`tsc --noEmit` `0` errors、`eslint .` `0` errors / `0` warnings、`vitest run` **`35/35` 套件 / `383/383` 用例全绿（`17.68s`）**、`hygiene` 扫描 `159` 文件 `0` 违规、`vite build` + `build:runtime` 全绿。
- **核心产物与洁净度**：`dist/world-map-runtime.mjs` **`915.81 kB`（gzip `242.41 kB`，`0` React 引用）**；全仓 `src/` 与 `dist/` **`0` 处 `'evenodd'`**；全仓 `0` 处原生 `alert/confirm/prompt`；本地预览 `http://127.0.0.1:4173/` 持续在线。
- **未验证边界与后续 Wave 3 预留**：
  - 本轮未执行 `git push` 或公网部署，未调用付费公网视觉 API Key；
  - Seat 3 记入 1 条非阻塞视觉打磨建议留待 `v0.2.3`：`崇川王城 1F` 内环城墙局部肩部线及两枚区名靠近 `2F` 台地东北肩，后续可在 Wave 3 进一步收净；
  - Batch 3 / Wave 3 路线图项（Delaunay 等高线/单调河流/图章陆地蒙版、`polygonBoolean` 局部瓦片布尔、弯街梯形房与高程驱动分区、`RuntimeMapRenderer` 同步瘦身 `< 250 KB`、巨型单文件拆分）保持开放留待下一阶段；`driver-accepted` 需由用户亲自打开 `http://127.0.0.1:4173/` 试玩确认。

## 下一道门（Next Gate）
- **当前停止点**：等待用户打开 **`http://127.0.0.1:4173/`** 亲手验收 `v0.2.2` Wave 2（钻入北岸海港 `碧镜湾`、穿城河镇 `青谷驿`、自然村 `狼峰村`、临海护城河要塞 `凛铁驿`、跑道空港 `辉原府`、断壁废墟 `绯丘废城` 以及 `崇川王城` 3F+B1 立体王都与地下暗渠），确认 `driver-accepted` 或下达 Wave 3 指令。
- **约束**：未收到用户明确指令前，不推进 Wave 3，不执行 `git push` 或公网部署。
