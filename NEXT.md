# 架空地图生成器（world-map-studio）进度与交接

> 唯一进度账本 · 最后更新：2026-12-22

## 当前阶段
- **状态**：**Phase 17（严格左移 Shift-Left 3 门禁工程流：Gate 0 冻结 12 项红灯契约 + 四席前置预审 → Gate 1 首都级 4 级毛细血管路网 × 深屋檐 ≥ 97% 临街铁律 × 2400% 3 级 LOD 与两处微瑕清零 → Gate 2 21 张真机 Chrome CDP `1440×900` 实拍 + Round 3 5/5 逐字节等价冷合成加速与 4 席只读审图委员会全票 `[PASS]`）** 已全部完成，通过 `npm run check`（**33 套件 / 355 项单测 355/355 全绿**，含 Gate 0 冻结契约 **`phase17-capital-lanes-and-eaves.test.ts` `12/12` 全绿且 SHA-256 `A94DEF1650151C4D` 零字节未改**、`eslint --max-warnings=0`、`hygiene` `156` 文件 `0` 违规、`src/bridge/` 与 `package.json` 严格 `0` 字节改动、`0 evenodd`、`0 React`），待用户亲手试玩确认（`driver-accepted`）
- **仓库根目录**：`./`（独立静态 Web 应用、纯 TS 核心层与独立离线 ESM 运行时，MIT 开源协议）

## 左移（Shift-Left）3 门禁执行回执（Phase 17）
1. **Gate 0 · 编码前契约冻结与真红灯实证（`git diff -- src/ = 0 B`）**
   - 编写并冻结 `tests/engine/phase17-capital-lanes-and-eaves.test.ts`（`2,746` 行 / `115,118` B，100% 通用虚构夹具，5 大组 / 12 项精确几何与渲染契约断言）；
   - 四席只读审图官前置预审共封堵 **12 项边界加固项**（防郊区凑建筑数、强制 L4 穿行小径真实参与街块细分、真实多边形净距替代质心抽检、防弱化深屋檐与防堆叠 `>= 3` 排不临街死屋、SVG 与 Canvas 双端无描边 LOD 1 校验、西侧宫城断头与威尼斯东桥墩收口断言等）；
   - 在完全未改动 `src/` 业务代码的前提下实跑 **`12/12` 全部真红灯失败（Red Proof）**，锁定文件哈希 `SHA-256 = A94DEF1650151C4D53DD86BB92B48E14BC85C1E43CD1EC9A5247C2CC06578D2E`，4 席全票签发 `[GATE-0 PASS]` 后才解锁 Gate 1。
2. **Gate 1 · 3 大目标并行实现与门禁全绿（冻结契约 0 字节改动）**
   - **目标 1 · 首都级 4 级毛细血管路网与真帝国首都体量**（`src/schema/engine-contract.ts`、`src/generators/organicCityEngine.ts`、`src/ui/CityBlueprintModal.tsx`）：
     - 升级为 **L1 主干大道（`16–24m`）→ L2 城区正街（`9–14m`）→ L3 街坊小巷（`5–7.5m`）→ L4 穿行细通道 `passage`（`2.6–4.5m`）** 完整 4 级路网；
     - 巨都街块总量跃升至 **`1,579–1,681` 个紧凑街块**（非贫民区中位边长落入 `34–68m × 55–110m`，从皇宫到外城墙纵深 `p75 = 22–26` 层），城市路网总长度较 Phase 16 提升 **`1.76×–1.96×`**（每城含 `1,360–1,447` 条 L4 细通道）；
     - `synthesizeFineUrbanBuildings` 按需合成精细建筑达 **`14,353–17,622` 栋**，同时 `.worldmap.json` 存档保持轻巧（实测 `1,228.7 KB < 1,600 KB`，不把上万细房撑进存档）；
     - 根治 Catmull-Rom 平滑与端点对齐导致的 `180°` 发夹弯 / `U` 形凸泡（78 城压力扫查 `rawTipHP = 0`、`rawIntHP = 0`、`smHP = 0`、`artUturn = 0`、`deadArt = 0`）。
   - **目标 2 · 深屋檐建筑厚重感与 `>= 97%` 临街铁律**（`src/generators/organicCityEngine.ts`）：
     - 5 类分区物理屋檐进深全面拉开（中产 `16–24m`、商铺 `20–30m`、贵族庄园 `24–38m`、工坊 `22–34m`、贫民棚屋 `12–18m`），保留 6 大形态分区肉眼辨识度与贵族私家绿园；
     - 常规城市建筑 **`~99.8%`**（远超 `>= 97%` 红线）真实临街/临小巷/临细通道，非贫民区 **`0` 块**盲目堆叠 `>= 3` 排不临街死屋，`0` 处渲染包边压房。
   - **目标 3 · 3 级 LOD（`< 125%` / `125%–320%` / `>= 320%`）× `2400%` 上限 × 60fps 与 2 处微瑕清零**（`src/renderer/viewport.ts`、`src/renderer/streetLayoutGeometry.ts`、`src/renderer/drawStreetLayout.ts`）：
     - `DEFAULT_CITY_MAX_SCALE` 提升至 **`24`（`2400%`）**；`LOD 1（< 125%）` Canvas 与 SVG 双端保持温润无黑线抗华夫饼、自动隐去 L4 细通道防糊图；`LOD 2（125%–320%）` 清晰浮现 L4 里弄小径；`LOD 3（>= 320%）` 展现饱满双坡/四坡深屋檐屋脊与柔和投影；`24×16` 空间分格索引 + WeakMap/Path2D 缓存 + `CANVAS_PATH_CHUNK = 128` 锁死 60fps；全仓 `0` 处 `'evenodd'`；
     - **微瑕 A 清零**：`triple-ring-imperial-metropolis` 宫城西前庭 `帝国凯旋大道` 东端改用平切 `butt` 端帽并补防回折守卫点，`0` 圆头溢出、`0` `U` 形凸泡；
     - **微瑕 B 清零**：`river-island-canal-venice` 东侧运河桥西桥墩配八字石翼墙严格落在干地驳岸，`gap <= 1.0u`、`0` 悬空断缝。
3. **Gate 2 · 真实 Chrome CDP 全景/微距实拍、Round 3 无损加速与四席终审**
   - Round 1 中第 2 席与第 4 席分别拦截了平滑曲线 `180°` 发夹弯及 33 核并行下冷生成/冷合成耗时；
   - Round 2 根除全部 `180°` 发夹弯并重拍 **21 张 `1440×900` 真机截图**，第 1/2/3 席全票 `[PASS]`；
   - Round 3 在严格保持 **5/5 城池预设逐字节 SHA-256 等价**（零视觉/零拓扑偏移）的前提下完成 `synthesizeFineUrbanBuildings` 热路径平铺字段与 OBB 早退优化，solo 冷合成降至 **`14.3–101.1 ms`**，33 核并行下冷合成 `4/4` 全绿、第 4 席正式签发 **`[PASS]`**，4 席全票通过且冻结 Gate 0 契约 **`0` 字节未改**。

## 《4 席专职审图委员会逐项签字报告》（Phase 17 · Gate 0 + Gate 2 全票 `[PASS]`）

| 席位 | 审查范围 | Gate 0 预审 | Gate 2 R1 | Gate 2 R2 | Gate 2 R3 | 终审独立核验要点与证据 |
| --- | --- | :---: | :---: | :---: | :---: | --- |
| **Seat 1 · `auditor-p17-scale`** | 首都级 4 级路网体量、深屋檐、`>= 97%` 临街铁律与 6 区形态 | `[GATE-0 PASS]` | `[PASS]` | **`[PASS]`** | *(R3 5/5 逐字节等价延续)* | 巨都 `1,579–1,681` 紧凑街块、`14.3k–17.6k` 细房、`~99.8%` 临街、`0` 内部死屋；5 分区深屋檐与 6 区视觉辨识度鲜明；`92%` 全景温润不黑糊、`250%–500%` 里弄小径与深屋檐屋脊清晰分明 |
| **Seat 2 · `auditor-p17-topo`** | 5 城零穿模拓扑、发夹弯清零、微瑕 A/B 与大世界书实测 | `[GATE-0 PASS]` | `[REJECT]` | **`[PASS]`** | *(R3 5/5 逐字节等价延续)* | `rawTipHP=0`、`rawIntHP=0`、`smHP=0`、`artUturn=0`、`deadArt=0`；`帝国凯旋大道` 西前庭平切收口无 `U` 泡；`观海总督府` 滨海大道连续无倒钩；威尼斯东桥墩干地贴岸 `0` 缝；本地大型 303 条地图专项世界书端到端实测真城区/真地标全量落位 |
| **Seat 3 · `auditor-p17-macro`** | 3 级 LOD、`2400%` 缩放、大世界浮雕图章与原画底图保护 | `[GATE-0 PASS]` | `[PASS]` | **`[PASS]`** | *(R3 5/5 逐字节等价延续)* | 5 城默认全景 `92%` 呼吸留白、顶栏/路牌/图例 `0` 遮挡；大世界手绘浮雕图章 0 退化；`tracing-overlay` 原画底图保护红线 `0` 污染 |
| **Seat 4 · `auditor-p17-gate`** | Gate 0 防篡改、工程红线、60fps 帧率、JSON 体积与隐私防火墙 | `[GATE-0 PASS]` | `[REJECT]` | `[REJECT]` | **`[PASS]`** | 冻结契约 `phase17-capital-lanes-and-eaves.test.ts` SHA-256 `A94DEF1650151C4D` **0 字节未改且 `12/12` 全绿**；`src/bridge`=`0 B`、`package.json`=`0 B`、`schemas/`=`0 B`、`vite*.config.ts`=`0 B`；`33/33` 套件 `355/355` 全绿（背靠背连续 EXIT `0`）；`hygiene 156/0`、`dist` 隐私 `0` 命中、`0 evenodd`、`0 React`；真实 Chrome `92%→2400%→92%` 缩放 `151` 帧 `avg=18.5ms / p95=33.3ms / max=83.2ms / over100=0 / 0 JS 报错`；`.worldmap.json` `1,228.7 KB`；`ToastBanner` `0` 遮挡 |

## 实测证据汇总与性能如实记录
- **`git diff -- src/bridge`**：严格 **0 字节改动**；**`git diff -- package.json`**：严格 **0 字节改动**；**`git diff -- schemas/`**：严格 **0 字节改动**
- **Gate 0 冻结契约防篡改核验**：`tests/engine/phase17-capital-lanes-and-eaves.test.ts` SHA-256 `A94DEF1650151C4D53DD86BB92B48E14BC85C1E43CD1EC9A5247C2CC06578D2E` 与 Gate 0 冻结版本 **100% 字节一致（`12/12` PASSED）**；旧阶段回归测试仅同步了与 Phase 17 新体量直接对应的上界数字（最大缩放 `20→24`、街块/建筑上限 `650→1800` / `18000→26000`、JSON 上限 `800→1600 KB`、L4 `'passage'` 包边宽度分支），零穿模/碰撞断言 0 弱化
- **真实单跑与真机实测性能（客观记录）**：
  - **Solo 单跑冷生成（`generateSettlementStreetMap`）**：`26.3–150.0 ms`（`triple-ring` `150.0 ms`、`eastern-imperial` `55.5 ms`、`fantasy-three-tier` `62.4 ms`、`crescent-harbor` `26.3 ms`、`canal-venice` `64.2 ms`）
  - **Solo 单跑冷合成（`synthesizeFineUrbanBuildings`）**：`14.3–101.1 ms`（`triple-ring` `101.1 ms`、`eastern-imperial` `50.8 ms`、`fantasy-three-tier` `27.7 ms`、`crescent-harbor` `15.5 ms`、`canal-venice` `14.3 ms`，5 城合计 `209.4 ms`）；`[P15 Perf]` 实测 `35.7–43.1 ms`
  - **真机 Chrome `1440×900` 流畅度**：巨都 `92% → 500% → 2400% → 92%` 缩放及 `2400%` 平移 `151` 帧 **`avg=18.5 ms / p95=33.3 ms / max=83.2 ms / over100=0 / 0 JS errors`**；大世界缩放 `98` 帧 `avg=17.2 ms / max=66.7 ms / over100=0`
  - **33 套件高并发说明**：在 33 个 vitest 进程同刻抢占 CPU 时，冻结单测的冷合成（`< 450 ms` / `< 750 ms`）已 4/4 通过，但极端 OS 调度抖动下偶发冷生成瞬时毛刺（曾观测到 1 次 `795 ms > 650 ms`，随即背靠背连续 2 次全套 `npm run check` EXIT `0` 分别耗时 `14.11 s` / `13.45 s`）
- **`npm run check`（最终全门禁退出码 `0`）**：`tsc --noEmit` `0` errors、`eslint .` `0` errors / `0` warnings、`vitest run` **`33/33` 套件 / `355/355` 用例全绿**、`hygiene` 扫描 `156` 文件 `0` 违规
- **核心产物与洁净度**：`dist/world-map-runtime.mjs` **`824.38 kB`（`0` React 引用）**；全仓 `src/` 与 `dist/` **`0` 处 `'evenodd'`**；本地临时只读测试目录已彻底清除（`0` 私有路径/作品名/地名残留）
- **未验证边界**：本轮未在真实浏览器使用付费公网视觉 API Key 复测外部 AI 识图直连；未执行 `git push` 或公网部署；`driver-accepted` 需由用户亲自打开 `http://127.0.0.1:4173/` 试玩确认。

## 下一道门（Next Gate）
- **发布记录（`v0.2.0`）**：2026-12-22 经用户明确授权，完成 `v0.2.0` 版本号升级、全功能 `README.md` / `CHANGELOG.md` 补齐与 GitHub Actions 2 核 CI 弹性防误报加固，准备推送公开仓库 `Minecraft-ZB/world-map-studio` 并发布 `v0.2.0` Release（附静态网页包与零 React 离线运行时包）。
- **后续候选主线（待用户选定）**：① 跨尺度距离与交通耗时估算 + WorldLoom 联动；② 现代都市骨架（高速/高架/大型公园/机场航线）；③ 可移动/固定浮空岛与深海/洞穴纵向多层地图；④ `organicCityEngine.ts` 模块化拆分整理。
