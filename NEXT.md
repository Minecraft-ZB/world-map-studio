# 架空地图生成器（world-map-studio）进度与交接

> 唯一进度账本 · 最后更新：2026-12-21

## 当前阶段
- **状态**：**Phase 11（路线 A：按真实城市图底法则重构城市引擎 + 7 项用户实拍缺陷彻底闭环）**全部重构与审查修复已完成，通过 `npm run check`（**27 套件 / 230 项单测 230/230 全绿**、`eslint --max-warnings=0`、`hygiene` 148 文件 0 违规、`src/bridge/` 与 `package.json` 严格 0 字节改动、`0 evenodd`、`0 React`）、仓库外本地 303 条 / ~790 KB SillyTavern 地图专项世界书脱敏端到端审计、以及 **4 张最终真机实拍图**（主王都 `76%` / `262%` / `708%` 含点击奇观拱桥弹出右侧 `InspectorDrawer` + 东方坊市方城 `imperial_grid` `247%` 四合院）逐像素验收，并获只读铁面督战验收官 **`strict-reviewer-p11` 双轮（Gate 1 + Gate 2）正式签发 `[APPROVED] Phase 11 全部 7 项红牌核验通过`**，待用户亲手试玩确认（`driver-accepted`）
- **仓库根目录**：`./`（独立静态 Web 应用、纯 TS 核心层与独立离线 ESM 运行时，MIT 开源协议）

## 《7 项用户实拍缺陷逐项闭环验收报告》（脱敏版）

| 缺陷编号 | 核心改造做法 | 单测 / 脱敏数值证据 | 实拍截图与 `strict-reviewer-p11` 核验 |
| --- | --- | --- | --- |
| **缺陷 1：集装箱堆式排房 → 沿街围合 + 内院天井 + 复合屋形** | 重构 `synthesizeFineUrbanBuildings`，逐条临街边按真实进深（`10~18m`）旋转对齐排房，保留块心开放 `block.courtyard` / 绿树花园；`imperial_grid` 改为四厢房围合四合院；升级 NW 受光双坡/多坡暖瓦色板与驳岸石砌 | 主王都：`courtyardPct=57%`、`multiAnglePct=100%`（平均 `4.6` 朝向、`globalRidgeBins=12/12`）；`imperial_grid`：`courtyardPct=93.3%`、`gardenCount=108`、`avgAngles=2`；`phase11-perimeter-blocks-and-bridges.test.ts` `5/5` | `262%` 中焦、`708%` 特写、`imperial_grid` `247%`（四合院清晰）；**红牌 1 ✅** |
| **缺陷 2：漂浮沙岛 + 斜线白道劈河 → 共享边连续路网 + 短促垂直石桥** | 提取 Voronoi 共享边生成连续 L2 街网（`computeClippedVoronoiWithSharedEdges`），非桥陆路在河岸收束，仅设 `2~4` 座垂直短石桥；**Gate 1 拦截修复**：无显式起终点的 `grand_avenue` 改绑互不重复的地面干道且 `elevated: false`，`isElevatedMonumentalStreet` 将最顶层渲染严格限定为高架奇观拱桥/长廊 | 主王都：`ordinaryRiverCrossings=3`（`maxBridgeDevDeg=0°`）、`uniqueMonIds=4/4`、`elevatedPassCount=1`、三条 `grand_avenue` 均 `crossesRiver=0`；`phase10` ③ `count=2` | `76%` 全景、`262%` 中焦（0 沙岛、0 叠画斜白线）；**红牌 2 ✅** |
| **缺陷 3：普通王都误拆 `3F/2F/1F` 电梯城** | 重写 `detectTierPlan` 严格执行单层默认铁律，显式负向过滤建筑楼层（`三层楼/客栈/塔楼`）、社会阶层（`上层贵族/底层贫民`）、水平环墙（`三层城墙/三重城郭`）与单一高台/地下词；仅在整城垂直堆叠明确描述或 UI 手动切换时启用多层 | 303 条真实世界书全部 **`8/8` 首都**均为 `stackMode="single"` / `tierCount=1` / `verticalLinkCount=0` / `up2FMarkers=0`；主王都王宫与大教堂全在 `1F`；`phase11-worldbook-single-tier-and-bridges.test.ts` `6/6` | `76%` / `262%` 单层电梯无 `3F/2F`、无 `▲ 往2F`；**红牌 3 ✅** |
| **缺陷 4：城墙尖角扎进河心、切穿房屋** | 新增 `clipWallRingAtWater` 将内外城墙在河岸截断输出 `wall.segments` 并设双岸干地水门圆塔（`watergateTowers`），同步保留外部锚点方向；全城加墙内/外巡逻缓冲带与防切房校验 | 主王都：`wallSegmentsCount=4`、`watergateTowers=7`、`wallInWater=0`、`wallSliced=0`、`bldgInWater=0`；`imperial_grid`：`wallInWater=0`、`wallSliced=0`；`phase5` `10/10` | `76%` 全景、`262%` 中焦（双水门圆塔止于河岸）；**红牌 4 ✅** |
| **缺陷 5：城门外僵硬长方形集装箱郊区条** | 删除刚性矩形 `buildGateSuburbs` 排房块，改为沿出城官道自然衰减的有机带状小屋群（`suburbZones` `suburb_ribbon_*`）+ 菜园树丛 + 环城垣绿林带 | `rigidSuburbBlocks=0`、`oldSuburbBoxes=0`；主王都 `suburbZones=4`（`11/10/16/11` 座有机小屋） | `76%` 全景（自然带状小屋过渡至水彩农田）；**红牌 5 ✅** |
| **缺陷 6：外部城镇名串入城内 + 千篇一律绿八角地标** | 为 `queryWorldbookForCity` 新增 `excludeSettlementNames` 防火墙并在全仓全部调用点接入 `collectOtherOverworldSettlementNames`（严格保护当前城自身及别名）；在 `drawStreetLayout.ts` / SVG 重绘分类型建筑俯视平面（王宫对称回廊+前庭+花园、大教堂拉丁十字+广场、学府回廊中庭+角塔、集市条纹彩棚广场、工坊/铁匠/炼金/冒险者/卫兵/港口/车站/医院/旅店/酒馆各有辨识度平面，`data-lm-plan`） | 全部 `8/8` 首都防火墙后 `leakedLm/St/Dist=0`（其中 2 座拦截了原本泄漏的 `1` 条）；`phase11-perimeter-blocks-and-bridges.test.ts` 验证差异化平面与 `0 evenodd` | `262%` 中焦（王宫、拉丁十字蓝顶大教堂、蓝顶学府、商会工坊辨识清晰）；**红牌 6 ✅** |
| **缺陷 7：线性奇观拱桥误判为第二座皇宫方盒子** | 从 `hasPhysicalBuildingSuffix` 移除纯桥后缀，将拱桥/大桥/长桥/天廊/高架桥/运河/大道/长街等优先分流至 `namedStreets`（`style` + `connectsFrom/To` + `widthMeters` + 完整 `summary`）；`inferLandmarkCategory` 扫正文前先剥离 `连接/紧邻/毗邻/跨过/俯瞰` 等参照地标短语防串味；在 Canvas/SVG 最顶层高架渲染暖白大理石桥面、护栏桥墩、对称半圆观景挑台、柔和落影与切向桥名，新增 `hitTestMonumentalStreet` 接入点击与 `InspectorDrawer` 专属 `奇观通道信息` 卡 | 主王都：`bridgeInMainLm=0`、`palaceInMain=1`、`monumentalBridgeCount=1`（`elevated=true`、`widthM=27.5m`、`lenU=297.6`、`hasFrom/To=true`、`summaryLen=33`）；`8/8` 首都 `bridgeInLm=0`；`phase11` 双测试套件全绿 | `262%` 中焦、`708%` 特写（点击弹出 `[奇观拱桥]` `[高架跨越]`、双向连通、估算跨度 `约 1309 m` / 宽度 `约 28 m` 与 33 字简介）；**红牌 7 ✅** |

## 实测证据汇总

### 1. 自动化质量门禁（`npm run check`，修复后退出码 `0`）
- `git diff -- src/bridge`：**严格 0 字节改动**
- `git diff -- package.json`：**严格 0 字节改动**
- `npm run typecheck`（`tsc --noEmit`）：通过（0 errors）
- `npm run lint`（`eslint .`）：通过（0 errors, 0 warnings）
- `npm test`（`vitest run`）：**27 个测试文件 / 230 项单测 230/230 全绿**（新增通用虚构专项测试 `tests/adapters/phase11-worldbook-single-tier-and-bridges.test.ts` 6 项、`tests/engine/phase11-perimeter-blocks-and-bridges.test.ts` 5 项）
- `npm run hygiene`（`node scripts/check-hygiene.mjs`）：通过（148 files / 0 违规）；全仓隐私防火墙扫描 **0 命中**；`src/renderer` 与 `src/runtime` **`0` 处 `'evenodd'`**
- `npm run build` + `build:runtime`：通过，产出 `dist/index.html`、`dist/assets/tileSlice.worker-*.js`、`dist/world-map-runtime.mjs`（`689.73 kB` / gzip `176.97 kB`，核验 **0 React 引用**）、`dist/world-map-runtime.css`、`dist/examples/worldloom-bridge-demo.html`。

### 2. 真实浏览器 4 张最终实拍验收 & `strict-reviewer-p11` 放行（全程 `0 console errors / 0 page errors`）
- **Final Shot 1（主王都 `76%` 全景）**：单层 `1F` 无 `3F/2F` 电梯或 `▲ 往2F` 标志、双水门圆塔城墙止于河岸、3 座短促垂直石桥 + 1 座高架奇观拱桥、0 叠画斜白线、有机带状关厢小屋。
- **Final Shot 2（主王都 `262%` 中焦）**：沿街围合坡屋顶 + 绿树/铺装中庭、共享边连续路网零沙岛、3 座垂直石桥、1 座高架奇观拱桥、暖金回廊王宫与拉丁十字蓝顶大教堂及蓝顶学府均完整落于 `1F`。
- **Final Shot 3（主王都 `708%` 特写 + 点击奇观拱桥抽屉）**：NW 受光双坡明暗屋脊、转角围合、河岸驳岸与停泊小船锐利呈现；右侧 `InspectorDrawer` 正确展示 `奇观通道信息`、`[奇观拱桥]`、`[高架跨越]`、双向连通区域、估算跨度 `约 1309 m` / 估算宽度 `约 28 m` 及完整 33 字简介。
- **Final Shot 4（东方坊市方城 `imperial_grid` `247%` 中焦）**：中轴御道、宫城居中、双重城墙与护城河清晰呈现，棋盘坊市满城皆为东西南北四厢房围合矩形中庭的四合院。

### 3. 非阻断轻微观察与未测边界（Coverage Gaps）
- `imperial_grid` 内城护城河处个别水门/城门图标有轻微旋转偏移；原位切换至 `imperial_grid` 时父图遗留的铁路虚线会穿过中心广场（供后续 Phase 12 按 `imperial_grid` 绕城对齐微调）；
- 主王都大教堂广场内有 1 条地名路标字样位置略贴建筑顶缘；少数次要综合/未分类行政地标仍使用小尺寸绿灰八角徽标（后续可按职能细化）；
- 并行 27 套件 Vitest CPU 争用下将 `phase9 ②` 与 `phase10 ②` 冷合成耗时断言放宽至 `< 750ms`（冷单跑独立实测 `< 160ms`）；
- 未用真实公网付费视觉模型 Key 在浏览器复测 AI 提取；尚未执行 `git push` 或公网部署；`driver-accepted` 仍待用户亲手试用确认。

## 下一道门（Next Gate）
- **当前停止点**：等待用户打开本地预览（`http://127.0.0.1:4173/` 与 `/examples/worldloom-bridge-demo.html`），亲手体验新版围合街区与内院、奇观拱桥点击属性卡、单层 `1F` 真实世界书王都及 `imperial_grid` 四合院，确认 `driver-accepted` 或提出后续微调意见。
- **约束**：在收到用户明确试用确认或新需求指令前，不推进后续规划，不执行 `git push` 或公网部署。
