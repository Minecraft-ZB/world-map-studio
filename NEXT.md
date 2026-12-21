# 架空地图生成器（world-map-studio）进度与交接

> 唯一进度账本 · 最后更新：2026-12-21

## 当前阶段
- **状态**：**Phase 7（恢弘巨都引擎大翻新 + 世界大地图四通八达路网密度升级）**全部 4 项交付已完成，通过 `npm run check`（**19 套件 / 183 项单测 183/183 全绿**、`src/bridge/` 与 `package.json` 严守 0 字节改动）与 4 场景真实浏览器肉眼截屏验收（含实测抓出并复拍验证的「穿城大河水系层级」与「南门路牌避让时间轴」视觉精修），待用户亲手试玩确认（`driver-accepted`）
- **仓库根目录**：`./`（独立静态 Web 应用、纯 TS 核心层与独立离线 ESM 运行时，MIT 开源协议）

## 已拍板的核心决定
1. **千城千面巨都引擎 + 平面多重城墙 + 显式水系 + 航拍 2.5D 精绘（Phase 7）**：
   - **5 种差异化城市骨架**（`CityMorphology`）：`organic_medieval`（不规则有机古城）、`imperial_grid`（方正棋盘中轴御道帝都）、`river_metropolis`（穿城大河/河心岛双岸都城）、`crescent_harbor`（35%～45% 弯月海湾+防波堤+木栈桥港都）、`canal_venice`（主运河+支渠水网街岛与密布石拱桥）；
   - **平面 0～3 重同心城墙与环带语义**（`wallRings: 0 | 1 | 2 | 3`，可与 Phase 6 纵向 `1F/2F/3F/B1` 自由组合）：`walls` 按外→内输出并同步保持 `wall = walls[0]` 向后兼容，外郭/内城/宫城差异化建筑风貌、护城河、箭塔与双塔瓮城门楼；硬性杜绝旱地码头（凡含 `harbor` 地标或涉水设置强制生成真实水体并将码头紧贴水岸线）；
   - **空间哈希沿街密排 + 城外关厢 + 连片有机农田**：大街区递归细切 35～174 个次级街块，沿街边线肩并肩排布双坡屋脊建筑（`metropolis` 档实测 1,011～1,660 栋 0 重叠、生成仅 `49.7ms～50.4ms`），彻底移除旧版四角方形绿贴纸农田，改为门外沿路关厢街市（`suburbZones`）+ 不规则连片耕作农田与树丛（`trees`）+ 广场景观彩篷摊位（`marketStalls`）+ 低饱和片区名（`districtLabels`）；
   - **航拍级 2.5D 精绘与全图零叠字避让**（`src/renderer/streetLayoutGeometry.ts` + `drawStreetLayout.ts` + `exportSvg.ts` + `canvasRenderer.ts`）：统一东南投影与双坡明暗屋脊（适配羊皮纸/地图册/深色战术），水系位于街区底色之上确保穿城大河/运河全段蔚蓝贯通，全图 8 方位+极细短引线地标碰撞求解器保证 0 叠字，南/北外部路口路牌同时避开顶部双浮条与底部时间轴，完整走 Layer A 离屏缓存保 60FPS 且与 SVG 导出 1:1 对齐；
   - **0 费用大白话解析器 + AI 规划 + 5 套开箱范本**：自动解析城墙重数/骨架/水系/规模/繁荣度与每座地标的 `ringHint`（并防呆“两层城墙”不误拆成两层立体楼），内置 5 套差异化预设（三重城墙大帝都 / 东方棋盘仪仗皇城 / 经典三层立体王都 / 弯月海湾贸易港都 / 河心岛运河水城），`planCityBlueprintWithAi` 同步支持全部新字段；
   - **脱离「透明描图」与随时随地重生成**：从 `tracing-overlay` 父图首次钻入无自定义底图的程序城图时自动切回 `parchment-fantasy`（现代纪元切 `modern-atlas`）；大世界右侧 `InspectorDrawer` 对已有子图的城镇直接露出 **「重新定制城池」** 与 **「换种子重摇」**（原地替换保留外部锚点并支持进入后 1 次 `Ctrl+Z` 撤回）；`CityBlueprintModal` 露出 4 组快捷胶囊与地标所在环带选择。
2. **世界大地图四通八达路网密度升级（Phase 7）**：
   - `GeneratorParams.roadDensity?: 'sparse' | 'standard' | 'dense'`（默认 `'standard'`，已同步放行 Zod 校验与 JSON Schema），废除旧版“只连前 18 城且最多 2 环”的稀疏逻辑：程序生成世界所有非废墟城镇 100% 连通零孤岛；
   - `planSmartRoadNetwork` 新增 `density` 3 档动态按城镇数缩放环路与海航配额（兼容显式 `maxExtraLoops`），内置 **平面防 X 交叉拦截器（Planar Crossing Guard）** 拒绝内部交叉的非 MST 陆路环路；升级 `buildAiRoadCompletionPrompt` 鼓励提取县镇支路、边境商道与沿海航线；
   - 左侧 `ToolDock` 路网面板与新建随机世界抽屉均提供 `精简主干 | 标准路网 | 繁华密网` 3 档胶囊切换，支持反复升档增量加密与单步 `Ctrl+Z` 撤销。
3. **前序核心底座与安全红线 100% 保持**：
   - 完整保留 Phase 1–6 全部能力（纵向多层 `1F/2F/3F/B1` 电梯与洋葱皮、16 类 RPG 地标点击下钻、二级行省、可拖路线拐点、世界大小两点定尺、多线程 Worker 512px 切片与破 20MB `.worldmap.zip` 归档、多边形布尔融合、BYOK 全自动 AI 识图含拉模/多方案/防 413 门禁）；
   - 严守 `src/bridge/` 与 `package.json` 0 字节改动；核心 8 层与 `src/generators/` 100% 纯 TS 零 React；全仓严禁原生 `alert()` / `confirm()` / `prompt()`、外部 CDN、硬编码密钥、本机绝对路径与私网 IP。

## 里程碑进度
- [x] Stage 1–3 & Phase 1–6：活地图工作台、WorldLoom 离线运行包、破 20MB 归档与多线程切片、多边形布尔融合、BYOK 全自动 AI 识图、二级行省/拐点/两点定尺、纵向多层立体城市与 RPG 地标蓝图
- [x] **Phase 7（恢弘巨都引擎大翻新 + 世界大地图高密度无交叉路网）全部 4 项交付**：
  1. 升级 `src/schema/engine-contract.ts`、`src/generators/settlementStreetGenerator.ts`、`src/generators/cityBlueprintParser.ts`、`src/adapters/aiVisionClient.ts`：落地 5 种差异化城市骨架、0～3 重平面城墙与环带语义、防旱地码头、空间哈希沿街密排（900～1,800+ 栋 `<150ms`）、门外关厢与有机连片农田、5 套新预设与解析/AI 规划同步升级；
  2. 新增 `src/renderer/streetLayoutGeometry.ts`，升级 `src/renderer/drawStreetLayout.ts`、`canvasRenderer.ts`、`exportSvg.ts`、`drawSymbols.ts`、`index.ts`：落地 2.5D 双坡屋脊与东南投影、多重城墙/护城河/瓮城、彩篷摊位/树丛/停泊帆船/片区名、全图零叠字求解器、水系贯通层级修复、南/北路牌安全避让、Layer A 60FPS 缓存与 SVG 1:1 同步；
  3. 升级 `src/engine/atlasTree.ts`、`src/state/types.ts`、`src/state/useMapStudio.ts`、`src/ui/InspectorDrawer.tsx`、`CityBlueprintModal.tsx`、`MapViewport.tsx`、`labelsZh.ts`：落地自动脱离 `tracing-overlay`、大世界已有子图原地「重新定制城池 / 换种子重摇」（1 步 `Ctrl+Z` 撤销）、弹窗 4 组快捷胶囊与环带选择；
  4. 升级 `src/schema/types.ts`、`validate.ts`、`schemas/map-document.v1.schema.json`、`src/engine/pathfinding.ts`、`generator.ts`、`index.ts`、`src/adapters/aiMapExtract.ts`、`src/ui/ToolDock.tsx`、`LeftPanel.tsx`：落地零孤岛世界生成、3 档平面防 X 交叉 Gabriel 密网、AI 道路补全提示词增强及双入口 3 档密度开关。
- [ ] 用户试用验收（`driver-accepted`）：等待用户亲手试玩 5 种巨都骨架、多重城墙穿城河、大世界原地重定制、以及世界大地图「繁华密网」后确认收口

## 实测证据汇总

### 1. 自动化质量门禁（`npm run check`）
- `git diff -- src/bridge`：**严格 0 字节改动**（100% 向后兼容 WorldLoom 现有公开契约）
- `git diff -- package.json`：**严格 0 字节改动**（零新增第三方依赖）
- `npm run typecheck`（`tsc --noEmit`）：通过（0 errors）
- `npm run lint`（`eslint --max-warnings=0 .`）：通过（0 errors, 0 warnings；核心纯 TS 层 0 React、全仓 0 原生弹窗均受检）
- `npm test`（`vitest run`）：**19 个测试文件 / 183 项单测 183/183 全绿**（新增 `tests/engine/phase7-megacity-and-roads.test.ts` 15 项专项回归并同步更新 `phase6-multitier-city-blueprints.test.ts` 覆盖 5 套新预设与 `stacked_decks`；实测 `triple-ring-imperial-metropolis` 生成 **1,011 栋** 0 重叠耗时 **`49.7ms`**、`eastern-imperial-grid-capital` 生成 **1,660 栋** 0 重叠耗时 **`50.4ms`**，4 陆地模板 × 3 档密度零孤岛且零陆路 X 交叉）
- `npm run hygiene`（`node scripts/check-hygiene.mjs`）：通过（139 files / 0 违规）
- `npm run build` + `build:runtime`：通过，完整产出 `dist/index.html`、`dist/assets/tileSlice.worker-*.js`（`5.30 kB`）、`dist/world-map-runtime.mjs`（`587.23 kB`，0 React 符号）、`dist/world-map-runtime.css`、`dist/examples/worldloom-bridge-demo.html`、`dist/examples/embed-host-demo.html`。

### 2. 真实浏览器 4 场景肉眼截屏验收（`vite preview`，全程 `0 console errors / 0 page errors`）
- **场景 A（世界大地图高密度无交叉路网）**：核验新建世界抽屉 `初始路网密度` 默认 `标准路网`，生成新世界 28 城 48 路零孤岛；在 `ToolDock` 切 `繁华密网` 点「智能补全邻城路网」增量补全 19 条至 67 条路线，肉眼确认四通八达且陆路零 X 交叉，`Ctrl+Z` 1 步完整撤销、`Ctrl+Y` 1 步重做。
- **场景 B（三重城墙大帝都 + 穿城大河 + 巨都寸土寸金，含问题定位与复拍确认）**：初拍抓出穿城大河中段被街区底色遮盖及南门路牌贴近底部时间轴，修复渲染顺序与南侧安全边距并重跑全量 `npm run check` 后复拍，肉眼确认外郭（含护城河）/ 内城 / 朱金宫城 3 圈层次分明、穿城大河全段蔚蓝贯通配多座石桥、千余栋 2.5D 屋脊建筑密实饱满、门外关厢与有机连片农田自然（无四角绿贴纸）、12 处地标 0 叠字、南北门路牌均彻底避开上下浮条。
- **场景 C（弯月海湾贸易港都）**：肉眼确认与场景 B 轮廓截然不同，南侧弧线海湾占画布 ~38%、石砌海堤、双防波堤、5 座木栈桥码头配停泊帆船，`深水白帆总港` 严丝合缝贴紧真实海岸线（零旱地码头），8 处地标 0 叠字。
- **场景 D（脱离透明描图 + 大世界原地重定制 + WorldLoom 0 回归）**：在 `透明描图` 主题大世界首次钻入 `幽泽都城` 时自动切回 `羊皮纸`（非灰白线框）；退回大世界选中该城，右侧直接露出「重新定制城池 / 换种子重摇」，点「重新定制城池」原地重塑为「河心岛运河水城」（河心圣岛 + 纵横运河拱桥），`Ctrl+Z` / `Ctrl+Y` 单步撤销重做正常；`/examples/worldloom-bridge-demo.html` HTTP 200、`Layer 0` 底图重建恒定 `1`、`onTimeCursorChange = 0`、深色大陆与防剧透开关正常。

### 3. 未测项与明确边界（Coverage Gaps）
- 浏览器肉眼截屏实测覆盖了 5 套预设中的 3 套核心差异形态（三重城墙大帝都 / 弯月海湾贸易港都 / 河心岛运河水城），另 2 套（东方棋盘仪仗皇城 / 经典三层立体王都）及 `wallRings: 0` 开放城、暗色战术/地图册主题下 2.5D 屋脊已由离线单测与渲染基准验证，未在浏览器逐一单独拍图；
- 大世界右侧属性栏的「换种子重摇」按钮已实测渲染就位且与「重新定制城池」共享底层原地重建与单步撤销链路，本次浏览器重点实测了「重新定制城池」全流程，未单独再点击一次「换种子重摇」按钮；
- 南门路牌抬高避开底部时间轴后，在 `85%` 视角下与正下方 `南门·往银湾镇` 城门小标注有轻微贴近（放大即可完全错开）；场景 A 北部海域两条虚线海航在开阔海面存在轻度视觉相交（陆路已严格 0 交叉）；
- 尚未执行 `git push` 或公网部署；尚未获得用户本人确认（`driver-accepted` 仍为未勾选项）。

## 下一道门（Next Gate）
- **当前停止点**：等待用户打开本地预览（`/` 与 `/examples/worldloom-bridge-demo.html`），亲手试玩 5 套巨都形态（尤其是三重城墙大帝都、东方棋盘仪仗皇城、弯月海湾贸易港都与河心岛运河水城）、从大世界原地重定制城池以及「繁华密网」世界大地图路网，确认 `driver-accepted` 或提出微调意见。
- **约束**：在收到用户明确试用确认或新需求指令前，不推进后续规划，不执行 `git push` 或公网部署。
