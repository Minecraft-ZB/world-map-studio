# World Map Studio `v0.2.0` 全维度公开严苛审计与已知缺陷总报告

> [!IMPORTANT]
> **公开透明声明**：本报告是对 `v0.2.0`（基线提交 `718ead6`）进行的**零容忍、100% 源码逐行审查 + 大规模随机种子几何实测 + 108 步实机浏览器交互挑刺**的完整公开记录。我们将当前版本存在的所有已知缺陷、非预设“买家秀”落差、边界崩溃隐患与架构技术债毫无保留地公示在此，方便每一位浏览、评估、使用或参与贡献本仓库的开发者第一时间看清真实短板与演进路线。
>
> **修复进度同步（2026-12-26 · `v0.2.1` Wave 1 + `v0.2.2` Wave 2 + `v0.3.0` Wave 3 全量完工）**：下文中全部 **72 项** 缺陷条目（Wave 1 完成 36 项、Wave 2 完成 18 项、Wave 3 Stage A + Stage B 完成最后 18 项及文档收口）已全部通过严格左移 3 门禁、36 套件 394 项单测、多席独立只读审计与真机 Chrome CDP 实测闭环；本报告保留为 `v0.2.0 -> v0.3.0` 的完整公开质量演进档案。

---

## 一、 审查覆盖总账与缺陷分级统计

- **审查范围**：全仓 `102` 个核心源码、配置、静态 Schema 与示例文件（约 `11.5` 万行代码）100% 逐行审毕。
- **动态实测规模**：
  - 大世界地形、水文与图形布尔拟合：**10 组随机种子 × 5 套大陆模板 = 50 张大世界** + 魔棒/自交套索/30 次连续布尔涂抹/AI `2×2` 分块探针；
  - 全局寻路与跨尺度城门/海岸接驳：**8 组随机种子 × 4 套大陆模板 = 32 张大世界（1,116 条陆路 / 344 条航线 / 19.3 万个地形采样点）** + 100+ 座子地图接驳验证；
  - 城市规模密度与四级路网：**全部 9 种 `SettlementKind` 无预设随机聚落（各 3 种子 = 27 座）** vs 5 套精修首都预设 + 自然语言/世界书对抗样本；
  - 房屋几何、分区与导出对偶：**12 张城市平面层共 89,688 栋合成建筑**全量多边形扫描 + 巨都 SVG / 4x PNG 导出实测；
  - 存储安全与 WorldLoom 离线运行时：`MapDocumentV1 <-> BaseMapDocument` 双向往返转换、`.worldmap.zip` 对抗载荷测试、`world-map-runtime.mjs.map` 包体积解剖及实机浏览器双分辨率（`1440×900` / `1100×700`）交互巡检。
- **去重合并后确认缺陷总数：65 项**
  - **`P0`（致命级 · 19 项）**：静默丢档、核心地理方向颠倒、非预设聚落退化为玩具占位符、桥接校验崩溃、压缩包解压炸弹与哈希投毒、高清导出丢细节；
  - **`P1`（严重级 · 26 项）**：界面面板遮挡、跨 Z 层误涂毁图、主题对比度失效、水系逆流/河口冲海、公路穿海与荒野交叉、跨河桥与城门主干道断联、98.2% 纯矩形集装箱排房、离线运行时严重落后主画布；
  - **`P2`（中度级 · 14 项）**：程序化行省空缺、群岛腹地空白、6 大分区地理高程倒挂、地标四周矩形真空带、城外路半途断头、巨型单文件架构债、密钥明文持久化；
  - **`P3`（细节级 · 6 项）**：UI 错别字、火山符号未接线、缩放跨档微跳变、移动端手柄热区偏小、卫生脚本正则盲区与文档滞后。

---

## 二、 非预设聚落“买家秀 vs 卖家秀”实测真相表（`v0.2.0` 历史基线；✅ 已于 `v0.2.2` Wave 2 全部重构消除）

> [!NOTE]
> **进度更新（`v0.2.2` Wave 2）**：下表保留 `v0.2.0` 基线实测记录以供公开对照。目前表中全部 6 类非预设聚落均已脱离 `buildRuralVillage` 6 栋方盒模板并完成独立重构：`village`（自然曲路+凸包柔边宅基+80+有机田畴）、`town`（440 栋合理街屋+集市广场+承接父图河流/海湾）、`airport`（2520m 主跑道+滑行道+机库航站楼，0 农田）、`ruin`（5 段断壁残垣+荒草碎石，0 农田，人口 0）、`port`（360° 连续方位真海湾+全连通 L1 官道+港务督署区名）与 `fortress`（陆地与临海均配护城河+棱堡+卫兵营，0 贵族花园/无水误标）。

当前 `v0.2.0` 的城市引擎资源高度集中在 5 套精修首都预设上；当用户在大世界地图上直接点击**普通村庄、数千人城镇、北/东/西岸海港、军事要塞、现代空港、远古废墟**进入内部子地图时，存在严重的体验落差：

| 大世界聚落类型 | 实际落入底层分支 | 画布物理跨度 | 真实生成房屋数 | 单栋房屋物理尺寸 | 道路与水系实况 | 实际画面主要缺陷 |
| :--- | :--- | :--- | ---: | :--- | :--- | :--- |
| **`village`（普通村庄）** | `buildRuralVillage` | `2.24 × 1.40 km` | **仅 `6` 栋** | `28m × 20m`（`549㎡`） | 4 条写死十字泥路；**`0` 水体** | 95.5% 空白底纸上摆 5~6 个大盒子，外围套一圈 **10 块悬浮五边形农田组成的圆规八卦阵**，泥路硬穿麦田，无河却挂“西岸水道”路牌 |
| **`town`（数千人城镇）** | **`buildRuralVillage` (!)** | `3.20 × 2.00 km` | **仅 `6` 栋 (!)** | **`40m × 28m`（`1,120㎡`）** | 4 条写死十字泥路；**`0` 水体** | **城镇与小村完全同构**；3.2 公里空地上仅 6 个超千平米巨盒，无碰撞检测直接压在泥巴路上 |
| **`airport`（现代空港）** | **`buildRuralVillage` (!)** | `4.80 × 3.00 km` | **仅 `6` 栋 (!)** | **`60m × 42m` 农舍** | 4 条泥巴路；**`0` 跑道 / `0` 航站楼** | 现代机场点进去退化为 4 条泥巴路 + 6 间瓦房农舍 + 10 块五边形麦田 |
| **`ruin`（远古废墟）** | **`buildRuralVillage` (!)** | `2.24 × 1.40 km` | **仅 `6` 栋** | `28m × 20m` 完好瓦房 | 4 条泥巴路 + 10 块在耕麦田 | 废墟生成 6 栋崭新瓦房与整齐农田，人口被写死为 `320` |
| **`port`（北/东/西岸普通海港）** | `crescent_harbor` (`wallRings:0`) | `4.80 × 3.00 km` | `8,054` 栋 | 中位 `241㎡`（`98.5%` 纯矩形） | **大海 100% 写死正南**；**`0` 条外接官道** | 大世界面朝东海或北海，进城后大海一律画在正南（**北岸海港海陆 180° 颠倒，蓝色航线直接横穿陆地城区屋顶**）；无城墙导致外部官道归零、4 条主街北端悬空断头；普通港口误挂“观海宫廷高台区” |
| **`fortress`（军事要塞）** | `organic_medieval` (`wallRings:1`) | `3.20 × 2.00 km` | `2,744` 栋 | 中位 `250㎡` | **100% 无护城河**、仅单层薄墙 | 普通城市有 45% 概率生成护城河，**军事要塞却被代码显式排除护城河**；城内混入贵族园林别墅、露天商市，100% 无水却标着“河畔港务工坊区” |

---

## 三、 七大领域全量已知缺陷详单（`P0` – `P3` · 共 65 项）

---

### 域 1：界面设计、多主题视觉与前端状态机（UI / UX / 4 Themes / State）

#### 【P0 致命级】
- [x] **`[UI-P0-1]` 未改大世界但精修了子地图时，回到大世界触发任意生成参数或随机按钮会“零确认秒删全部子地图且无法撤销”** *(✅ `v0.2.1` Wave 1 已修复)*
  - **影响**：用户开局不改大世界，直接潜入首都花数小时精修多层王都与跑团地标，随后返回大世界；此时只要误触顶栏随机骰子或拖动左侧任意生成滑杆，系统不弹确认框，直接清空整棵子地图树（`atlasManifest` 与 `nodesById`）及所有子图撤销栈，`Ctrl+Z` 无法恢复。
  - **代码位置**：[src/state/useMapStudio.ts](../src/state/useMapStudio.ts#L137-L159) `hasDocumentManualEdits` 仅检查当前单节点而漏检已创建的子地图；[src/ui/LeftPanel.tsx](../src/ui/LeftPanel.tsx#L779-L782) 判定无修改直接触发 [src/state/useMapStudio.ts](../src/state/useMapStudio.ts#L6737) `resetAtlasToSingleDoc`。
- [x] **`[UI-P0-2]` IndexedDB 自动保存超配额失败被静默吞掉，全站无任何错误指示，关闭页面即永久丢档** *(✅ `v0.2.1` Wave 1 已修复)*
  - **影响**：导入 70MB 大底图并展开多座巨都耗尽浏览器 IndexedDB 配额后，后台自动保存持续失败，但界面无任何红点或弹窗提示。
  - **代码位置**：[src/state/useMapStudio.ts](../src/state/useMapStudio.ts#L1834-L1840) `.catch(() => setSaveState('error'))` 未触发告警，且 [src/ui/TopBar.tsx](../src/ui/TopBar.tsx#L338-L343) 完全未渲染 `saveState === 'error'` 分支。
- [x] **`[UI-P0-3]` 全局键盘无条件劫持 `Tab` 键切换沉浸隐藏面板，导致所有弹窗内按 `Tab` 切换表单焦点瘫痪并误关背景 UI** *(✅ `v0.2.1` Wave 1 已修复)*
  - **代码位置**：[src/state/useMapStudio.ts](../src/state/useMapStudio.ts#L8063-L8069) 与 [src/state/useMapStudio.ts](../src/state/useMapStudio.ts#L8192-L8197) 仅豁免了 `INPUT / TEXTAREA / SELECT`，未豁免打开的 Modal / Drawer 及 `<button>` 焦点。

#### 【P1 严重级】
- [x] **`[UI-P1-1]` 非地表 Z 图层（地下层 / 空岛层 / 建筑楼层）未隔离地形与势力画笔（在地下涂画笔会直接涂毁地表大陆与国家版图），且非地表层所画路线成为无法点击选中、无法拖拽拐点、无法删除的“幽灵死路”** *(✅ `v0.2.1` Wave 1 已修复)*
  - **代码位置**：[src/ui/MapViewport.tsx](../src/ui/MapViewport.tsx#L1203-L1384)、[src/ui/MapViewport.tsx](../src/ui/MapViewport.tsx#L1405-L1431)、[src/ui/MapViewport.tsx](../src/ui/MapViewport.tsx#L1808)。
- [x] **`[UI-P1-2]` 城市/室内子地图「改贴现成城图」三重缺陷：① 蓝图城池因默认激活层为 `'floor-1f'` 而非 `'surface'`，导致贴图后 1.5 万栋生成房屋未清空、直接叠画在用户手绘城图上；② 快捷街道图贴图无确认直接重置撤销栈；③ 贴图后因 `isCitySubMap` 提前返回，导致透明度、明暗度、移除底图与 AI 识图入口全部消失** *(✅ `v0.2.1` Wave 1 已修复)*
  - **代码位置**：[src/state/useMapStudio.ts](../src/state/useMapStudio.ts#L2639-L2642)、[src/state/useMapStudio.ts](../src/state/useMapStudio.ts#L2971)；[src/ui/LeftPanel.tsx](../src/ui/LeftPanel.tsx#L825-L1007)（致使下方 `L1010-1084` 75 行双 Tab 代码永久不可达）。
- [x] **`[UI-P1-3]` 多处浮层硬编码像素碰撞遮挡（实机 `1440×900`、`1280×720` 与 `1100×700` 复现）** *(✅ `v0.2.1` Wave 1 已修复)*
  1. 展开左侧「新建 / 底图」抽屉（`z-30`）完全盖死左侧工具条 `ToolDock`（`z-20` 全部按钮被遮挡）：[src/ui/LeftPanel.tsx](../src/ui/LeftPanel.tsx#L2140) vs [src/ui/ToolDock.tsx](../src/ui/ToolDock.tsx#L1158)；
  2. 右侧「图层与搜索」与「属性抽屉」共用 `right-4 top-[68px]` 叠压重影，过滤标签 `区域 3` 被截断成 `区`：[src/ui/LeftPanel.tsx](../src/ui/LeftPanel.tsx#L2185) vs [src/ui/InspectorDrawer.tsx](../src/ui/InspectorDrawer.tsx#L2365)；
  3. 城市右上 `CityZoneLegendPill` 避让宽度少算 `16px`（关闭按钮卡进右侧抽屉背后），且在 `1280×720` 与顶部 `StreetQuickBar` 重叠 `101px`，同时遮挡城北路牌：[src/ui/MapViewport.tsx](../src/ui/MapViewport.tsx#L4110) vs [src/ui/MapViewport.tsx](../src/ui/MapViewport.tsx#L4392-L4396)；
  4. [src/App.tsx](../src/App.tsx#L100-L110) 传给 [src/ui/ToastBanner.tsx](../src/ui/ToastBanner.tsx#L38) 的 `data-offset-breadcrumb` 无任何 CSS 实现，Toast 与左下比例尺遮挡地图标签及移动端底栏。
- [x] **`[UI-P1-4]` Tailwind v4 `dark:` 变体未绑定 `data-theme="dark-tactical"`，引发「浅色系统切深色战术主题 → 黑底黑字隐形（对比度 1.3:1）」与「深色系统开羊皮纸/地图册浅色主题 → 白底白字隐形（1.15:1）」双向崩坏** *(✅ `v0.2.1` Wave 1 已修复)*
  - **代码位置**：[src/index.css](../src/index.css#L1)、[src/ui/InspectorDrawer.tsx](../src/ui/InspectorDrawer.tsx#L1322-L1326)、[src/ui/TimelineBar.tsx](../src/ui/TimelineBar.tsx#L861)、[src/ui/MapViewport.tsx](../src/ui/MapViewport.tsx#L4139)。
- [x] **`[UI-P1-5]` 底图透明度/比例尺校准/图层开关未受控入栈，按 `Ctrl+Z` 撤销聚落会连坐回滚刚调好的底图校准值与楼层；撤销新建路线/聚落后右侧属性抽屉未同步关闭，残留“该路线已不存在”僵尸面板** *(✅ `v0.2.1` Wave 1 已修复)*
  - **代码位置**：[src/state/useMapStudio.ts](../src/state/useMapStudio.ts#L2451-L2525)、[src/state/useMapStudio.ts](../src/state/useMapStudio.ts#L3025-L3078)、[src/state/useMapStudio.ts](../src/state/useMapStudio.ts#L4101-L4138)。
- [x] **`[UI-P1-6]` 缩放倍率（Zoom %）双重标准（14K 底图下同一胶囊左显「细部 >200%」、右显「24%」）；从子地图返回大世界强制重置洗掉原放大视角；手机端双指缩放因 `MIN_ZOOM = 0.35` 瞬间暴跳 +80% 且缩不回全景；`clampViewportToScene` 全站 0 调用可拖飞出画布** *(✅ `v0.2.1` Wave 1 已修复)*
  - **代码位置**：[src/ui/MapViewport.tsx](../src/ui/MapViewport.tsx#L161)、[src/ui/MapViewport.tsx](../src/ui/MapViewport.tsx#L2715-L2745)；[src/state/useMapStudio.ts](../src/state/useMapStudio.ts#L5605-L5612)；[src/renderer/viewport.ts](../src/renderer/viewport.ts#L487)。
- [x] **`[UI-P1-7]` 城池地标五处副本分叉（画布改地标名与跑团简介未同步回 `wms.cityBlueprint`，再次点「重塑城池」时手改内容全部蒸发）；画笔涂刷每秒 55 次在主线程全量深比较数千顶点掉帧；70MB 底图异步解码缺少文档代数校验会覆写期间新建的世界** *(✅ `v0.2.1` Wave 1 已修复)*
  - **代码位置**：[src/state/useMapStudio.ts](../src/state/useMapStudio.ts#L477-L501) vs [src/ui/CityBlueprintModal.tsx](../src/ui/CityBlueprintModal.tsx#L257-L266)；[src/state/useMapStudio.ts](../src/state/useMapStudio.ts#L1738)；[src/state/useMapStudio.ts](../src/state/useMapStudio.ts#L2960)。

#### 【P2 / P3 级】
- [x] **`[UI-P2-1]` 地理大区（山脉/林海/荒漠/海域标签）在编辑模式下 100% 只读，无法改名、改类型或删除** *(✅ `v0.2.1` Wave 1 已修复)*：[src/ui/InspectorDrawer.tsx](../src/ui/InspectorDrawer.tsx#L1886-L1919)。
- [x] **`[UI-P2-2]` 多处破坏性操作缺防呆** *(✅ `v0.2.1` Wave 1 已修复)*：草稿列表垃圾桶零确认直接删掉当前正在编辑的工程（[src/ui/ImportExportModal.tsx](../src/ui/ImportExportModal.tsx#L725-L736)）；城池弹窗误点「单层平铺」不可逆抹平已配好的多层地标分配（[src/ui/CityBlueprintModal.tsx](../src/ui/CityBlueprintModal.tsx#L862-L887)）。
- [x] **`[UI-P2-3]` 「跨网页嵌入」生成的 URL 仅传 `seed` 静默丢失全部手改与底图；HTTP 局域网环境点复制代码无回退零响应；非地表层导出 SVG 漏传当前 Z 图层上下文** *(✅ `v0.2.1` Wave 1 已修复)*：[src/ui/ImportExportModal.tsx](../src/ui/ImportExportModal.tsx#L177-L186)、[src/ui/ImportExportModal.tsx](../src/ui/ImportExportModal.tsx#L311-L377)。
- [x] **`[UI-P2-4]` 比例尺弹窗切 `英里/里格` 漏写换算致物理宽度暴增 1.6~5.5 倍；大世界双击未展开子图的城市无响应；移动端漏掉「扩为多层城」入口** *(✅ `v0.2.1` Wave 1 已修复)*：[src/ui/ScaleCalibratePopover.tsx](../src/ui/ScaleCalibratePopover.tsx#L209-L220)、[src/ui/MapViewport.tsx](../src/ui/MapViewport.tsx#L3162-L3182)、[src/ui/ZLayerElevator.tsx](../src/ui/ZLayerElevator.tsx#L551-L588)。
- [x] **`[UI-P3-1]` 楼层电梯按钮错别字「层层」；半成品「空岛层（预留）」暴露在主菜单；选 1 层城池时提交按钮仍写「开始生成多层城池」；移动端底栏拖拽条仅 `14px` 高且无滑动手势** *(✅ `v0.2.1` Wave 1 已修复)*：[src/ui/ZLayerElevator.tsx](../src/ui/ZLayerElevator.tsx#L66-L71)、[src/ui/MobileSheet.tsx](../src/ui/MobileSheet.tsx#L96-L135)。

---

### 域 2：大世界地图生成、等高线、单调水系与铜版画浮雕

#### 【P1 严重级】
- [x] **`[WORLD-P1-1]` 主生成管线河流 Chaikin 平滑后缺失单调回拉：50 张大世界实测 `33.9%` 的河流出现局部逆流爬坡（最高倒爬 +200m），`92.7%` 的入海口刺穿平滑海岸线悬在海面上（最远 `13.86u`），`100%` 的内陆湖无出水河且 `0` 座高山湖；地形笔刷抬升山脉后原有雕刻水系直接悬浮在 `+4085m` 雪山顶** *(✅ `v0.3.0` Wave 3 已修复：50 世界 459 条河 `0` 逆流/`0` 悬海，内陆湖自动出水或标为 `endorheic_salt`，笔刷抬升山峰自动重导流)*
  - **代码位置**：[src/engine/world/hydrologyAndRivers.ts](../src/engine/world/hydrologyAndRivers.ts)、[src/engine/mutations.ts](../src/engine/mutations.ts)。
- [x] **`[WORLD-P1-2]` 等高线未在 Delaunay 三角网上插值，直接发射原始 Voronoi 多边形共边：导致陡坡处 `18.4%` 的等高边多层完全重合叠死（310 处 4 层叠成一线），海洋测深呈方块阶梯与 90° 折角锯齿；`3.7%`（74/2009）闭合山峰示坡线反向指向上坡；海拔徽章压盖城名；默认关闭彩色等高线时底层呈现 `14,116` 处 `>50°` 单色 Voronoi 硬折角** *(✅ `v0.3.0` Wave 3 已修复：Delaunay Marching Triangles 线性插值等高线与海底等深线，`0` 多层叠死，`2,238/2,238 = 100%` 示坡线指向下坡，海拔徽章避让城名)*
  - **代码位置**：[src/engine/world/contoursAndBathymetry.ts](../src/engine/world/contoursAndBathymetry.ts)、[src/renderer/world/contoursAndWater.ts](../src/renderer/world/contoursAndWater.ts)。
- [x] **`[WORLD-P1-3]` 手绘铜版画浮雕图章在河流与海岸线之后无裁剪绘制：24 张世界实测 `6.1%`（353 个）山峰/林木越过海岸线画进海面，`3.4%`（195 个）不透明盖断河流；未雕刻底图开启图章冒出 `231` 个隐藏种子大陆幽灵图章，空白海洋手绘大国开启图章却输出 `0` 个** *(✅ `v0.3.0` Wave 3 已修复：5,931 图章 `0` 落海/`0` 压河，未雕刻底图静音屏蔽、空白海洋手绘大陆正常出图章)*
  - **代码位置**：[src/renderer/reliefStamps.ts](../src/renderer/reliefStamps.ts)、[src/renderer/world/scenePipeline.ts](../src/renderer/world/scenePipeline.ts)。

#### 【P2 / P3 级】
- [x] **`[WORLD-P2-1]` 程序化大世界自动生成 `0` 个行省（50 张世界 `provinces` 全空），且跨海扩张仅清理单格飞地，导致 `18.3%` 国家残留 2~5 格跨海碎渣飞地** *(✅ `v0.3.0` Wave 3 已修复：50/50 达标世界自动划分行省，`0` 处 1–5 格跨海碎渣飞地)*：[src/engine/world/realmsAndProvinces.ts](../src/engine/world/realmsAndProvinces.ts)。
- [x] **`[WORLD-P2-2]` 聚落额外配额硬锁 `42` 座上限且集中于沿海大河：群岛与内海模板大量岛屿/国家仅 1 座首都、0 普通城镇、0 陆路（90% 陆地空无一物），单块大陆 40% 种子出现 `>300 km` 肥沃平原空白区** *(✅ `v0.3.0` Wave 3 已修复：补足有人大岛与肥沃内陆平原聚落配额)*：[src/engine/world/civilizationAndRoutes.ts](../src/engine/world/civilizationAndRoutes.ts)。
- [x] **`[WORLD-P2-3]` `single-continent`（81.5% 空间锁死）与 `inland-sea`（66.8% 锁死）受固定中心椭圆/圆环模具束缚** *(✅ `v0.3.0` Wave 3 已修复：多叶各向异性域畸变打破中心模具，多娇海岸 `meanPairwiseIoU = 0.34–0.35`)*：[src/engine/noise.ts](../src/engine/noise.ts)。
- [x] **`[WORLD-P3-1]` `generator.ts` 每次重算水文白算上千个旧版 `featureSymbols`（含唯一火山 `'volcano'`），但主工作台 `0` 调用，导致火山地貌在主画布 100% 隐形** *(✅ `v0.3.0` Wave 3 已修复：Canvas + SVG + 离线运行时全量接入 `'volcano'` 铜版画火山图章)*：[src/renderer/reliefStamps.ts](../src/renderer/reliefStamps.ts)、[src/engine/world/civilizationAndRoutes.ts](../src/engine/world/civilizationAndRoutes.ts)。

---

### 域 3：额外图形拟合（多边形布尔、魔棒套索、底图描图与 AI 切片合并）

#### 【P0 致命级】
- [x] **`[FIT-P0-1]` 魔棒吸色（`magicWand.ts`）彻底丢弃全部内部孔洞环（`area2 < 0`）：吸取环绕内陆湖或“国中之国”的环形大国时，100% 把内洞填死，并在默认 `subtractOthers` 下把先吸好的内部城邦裁成空集抹除** *(✅ `v0.2.1` Wave 1 已修复)*
  - **代码位置**：[src/adapters/magicWand.ts](../src/adapters/magicWand.ts#L207-L328)。
- [x] **`[FIT-P0-2]` 自定义多边形疆域（魔棒 / 套索 / AI 识图）与 Voronoi 格归属割裂：所有自定义疆域在画布上 `100%` 无法点击选中（`hitTest` 只查 `cell.realmId`）；向程序化国家追加套索飞地更直接把该国原 `99,387 sq.u` 主大陆从存档几何中覆写抹除** *(✅ `v0.2.1` Wave 1 已修复)*
  - **代码位置**：[src/engine/hitTest.ts](../src/engine/hitTest.ts#L328-L337)、[src/engine/mutations.ts](../src/engine/mutations.ts#L1408-L1445)。
- [x] **`[FIT-P0-3]` 自相交套索（8 字形 / 同向钥匙孔环）未解自交直接入库：对称 8 字静默归零、微偏 8 字致质心 `polygonCentroid` 爆炸至 `[-666433, 166]`、同向钥匙孔内洞被 `nonzero` 环绕数 `+2` 填实** *(✅ `v0.2.1` Wave 1 已修复)*
  - **代码位置**：[src/engine/polygonBoolean.ts](../src/engine/polygonBoolean.ts#L84-L149)、[src/engine/polygonBoolean.ts](../src/engine/polygonBoolean.ts#L950-L956)；[src/engine/geometry.ts](../src/engine/geometry.ts#L159-L196)。

#### 【P1 / P2 级】
- [x] **`[FIT-P1-1]` `polygonBoolean.ts` 局部 `512px` 栅格化布尔双重退化：① 并集与差集建立不同原点/比例的 `512px` 网格并独立简化，公共国界同时裂出 `95 sq.u` 白缝与 `116 sq.u` 叠色；② 每次局部补涂都把整块大洲重投射到 `512px` 粗网格，实测东岸涂 30 笔后，800u 外从未触碰的西海岸峡湾从 61 顶点坍缩至 27 顶点（漂移 `34.7u`），细地峡被直接剪断** *(✅ `v0.3.0` Wave 3 已修复：精确平面图矢量 2D 布尔，40 笔补涂西岸峡湾与内陆湖 `0` 漂移，共享国界 `0` 白缝 `0` 叠色)*
  - **代码位置**：[src/engine/polygonBoolean.ts](../src/engine/polygonBoolean.ts)。
- [x] **`[FIT-P1-2]` AI 视觉 `2×2` / `hd-chunks` 分块拼接四重缺陷：① Step 0 宏观粗框只并集不内修，吞没高清内凹海湾；② 并发乱序咬边使同输入两次识别面积相差 `9,054 sq.u`；③ 跨切片单条公路裂为 3 条重叠路；④ 子块坐标校验误传全图包围盒，局部坐标漏检飞入西北洋** *(✅ `v0.3.0` Wave 3 已修复：有序槽位确定性合并 `0 sq.u` 差异、重叠带无撕裂凹海湾裁剪、块内局部坐标精准映射、多块/U 型跨缝公路 `0` 折返缝合)*
  - **代码位置**：[src/adapters/aiVisionClient.ts](../src/adapters/aiVisionClient.ts)、[src/adapters/aiMapExtract.ts](../src/adapters/aiMapExtract.ts)、[src/state/hooks/useAiExtraction.ts](../src/state/hooks/useAiExtraction.ts)。
- [x] **`[FIT-P2-1]` 超清底图魔棒经历 `14K -> 2560px -> 1024px` 双重双线性降采样，抗锯齿墨线两侧留下宽达 `25u` 国界裂缝或击穿细省界串色** *(✅ `v0.2.1` Wave 1 已修复)*：[src/state/useMapStudio.ts](../src/state/useMapStudio.ts#L3433-L3442)、[src/adapters/magicWand.ts](../src/adapters/magicWand.ts#L535-L580)。

---

### 域 4：大世界路线生成、寻路拓扑与跨尺度城门/水系接驳

#### 【P0 致命级】
- [x] **`[ROUTE-P0-1]` 跨尺度空间接驳严重错乱：① 北/东/西岸海港 `100%`（23/23）把海湾硬编码在正南（北岸港南门陆路路牌掉入假南海被 `100%` 误删）；② 临海非港口都城 `100%`（15/15）进子图丢海变旱城，并在海岸锚点开“旱地水门”通农田；③ 穿城河 `94.4%`（34/36）进出方位与大世界河道脱节（均差 `48.7°`），`41.7%` 河道锚点被建成旱地城门；④ 村落子图写死 `void anchors;` 致进村路 `0%` 对齐** *(✅ `v0.2.2` Wave 2 已修复：360° 连续海岸/海湾朝向、0/78 旱地水门、穿城河 `<= 20°` 对齐、村镇路网 100% 承接父锚点)*
  - **代码位置**：[src/generators/organicCityEngine.ts](../src/generators/organicCityEngine.ts#L3115-L3126)、[src/generators/organicCityEngine.ts](../src/generators/organicCityEngine.ts#L3402-L3451)、[src/generators/organicCityEngine.ts](../src/generators/organicCityEngine.ts#L3522-L3579)、[src/generators/organicCityEngine.ts](../src/generators/organicCityEngine.ts#L4768-L4842)、[src/generators/organicCityEngine.ts](../src/generators/organicCityEngine.ts#L18763-L18768)；[src/renderer/overlayModel.ts](../src/renderer/overlayModel.ts#L104-L110)。
- [x] **`[ROUTE-P0-2]` 寻路与样条拟合双重穿水：海岸线闭合 Chaikin 向陆内缩，陆路开放均匀 Catmull-Rom 向海外抛，导致贴岸公路/铁路凌空横跨蓝色海湾；且寻路器完全未读取自定义/雕刻湖泊（`wms.geography.lakes`），自动连路 100% 直穿湖底** *(✅ `v0.2.2` Wave 2 已修复：向心 Catmull-Rom + 海岸/湖岸安全包络回拉 + `wms.geography.lakes` 水域阻断，16 世界 171 条陆路 `0` 穿海/`0` 穿湖)*
  - **代码位置**：[src/renderer/drawRoutes.ts](../src/renderer/drawRoutes.ts#L62-L104)、[src/engine/pathfinding.ts](../src/engine/pathfinding.ts#L456-L464)、[src/engine/pathfinding.ts](../src/engine/pathfinding.ts#L1166-L1231)、[src/engine/generator.ts](../src/engine/generator.ts#L5673-L5685)。
- [x] **`[ROUTE-P0-3]` 已展开子地图后回父图新增路线或改河道，子地图 100% 锁死旧快照——甚至点击「换种子重摇 / 重塑城池」也直接深拷贝旧 `boundaryAnchors`，无法同步新路新河** *(✅ `v0.2.2` Wave 2 已修复：`refreshChildNodeBoundaryAnchors` 在重进与重塑子图时动态重算同步最新 `boundaryAnchors`)*
  - **代码位置**：[src/state/useMapStudio.ts](../src/state/useMapStudio.ts#L5526-L5616)、[src/state/useMapStudio.ts](../src/state/useMapStudio.ts#L6038-L6046)。
- [x] **`[ROUTE-P0-4]` 默认中世纪奇幻世界（`eraPreset: 'fantasy'`）`100%`（32/32 世界共 51 条）穿越生成现代/蒸汽双轨枕木铁道** *(✅ `v0.2.1` Wave 1 已修复)*
  - **代码位置**：[src/engine/generator.ts](../src/engine/generator.ts#L3126-L3143) 漏判 `eraPreset`。

#### 【P1 / P2 / P3 级】
- [x] **`[ROUTE-P1-1]` `LandRoutePlanarGuard` 只校验抽稀折线不查渲染曲线，Catmull-Rom 平滑后在 32 世界复活 13 处荒野无节点 X 交叉 + 60 处城郊麻花交叉；手工/AI `route:create` (`autoPath:true`) 100% 绕过防交叉守卫** *(✅ `v0.2.2` Wave 2 已修复：平滑后全曲线守卫 + 接入 `mutations.ts` `autoPath`，16 世界 `0` 荒野 X 交叉)*：[src/engine/pathfinding.ts](../src/engine/pathfinding.ts#L539)、[src/engine/pathfinding.ts](../src/engine/pathfinding.ts#L610-L725)；[src/engine/mutations.ts](../src/engine/mutations.ts#L878)。
- [x] **`[ROUTE-P1-2]` 「按时代补全村落」新增村落在奇幻/蒸汽/混合时代 `100%` 沦为无路孤岛** *(✅ `v0.2.2` Wave 2 已修复：34/34 时代村落 `0%` 孤岛)*：[src/engine/pathfinding.ts](../src/engine/pathfinding.ts#L2560-L2798)。
- [x] **`[ROUTE-P1-3]` 群岛“旱地行舟”：`16.1%` 有人岛屿 0 港口，`12.21%`（42/344 条）海运航线通过 `allowFallback: true` 直接爬上内陆森林与山地连接内陆村镇** *(✅ `v0.2.2` Wave 2 已修复：92 条海线 `0` 旱地行舟)*：[src/engine/generator.ts](../src/engine/generator.ts#L3198-L3228)。
- [x] **`[ROUTE-P1-4]` 路线拾取与手柄失准：2 点高空抛物空线点飞机弧顶 `100%` 漏选、`+` 手柄悬空偏离 `36u`；`<80%` 远景点击空地幽灵命中已隐藏陆路；港口子图水面点中隐藏航线浮出 5 个悬空手柄** *(✅ `v0.2.2` Wave 2 已修复：抛物线弧顶 `hitTest` 与 `+` 手柄 `0.00u` 精准对齐、低缩放与隐藏层严格过滤)*：[src/engine/hitTest.ts](../src/engine/hitTest.ts#L249-L269)、[src/renderer/overlayModel.ts](../src/renderer/overlayModel.ts#L409-L500)。
- [x] **`[ROUTE-P1-5]` 主工作台 `RouteEntity` 缺失 `progress` 施工进度截断；离线运行时先切折线弦再拱起抛物线，使 `50%` 施工中空线半途垂直坠地变双驼峰折线** *(✅ `v0.3.0` Wave 3 已修复：`RouteEntity.progress` 与主画布/桥接/运行时统一先起拱整条抛物线再按弧长截断，`0.05/0.50/0.95` 偏差 `0.000`)*：[src/renderer/drawRoutes.ts](../src/renderer/drawRoutes.ts)、[src/bridge/converter.ts](../src/bridge/converter.ts)、[src/bridge/evaluator.ts](../src/bridge/evaluator.ts)、[src/runtime/runtimeRenderer.ts](../src/runtime/runtimeRenderer.ts)。
- [x] **`[ROUTE-P2-1]` 路网缺乏 Y 型合流（28 对平行陪跑、93 对荒野擦肩不合流），且公路 `edgeCost` 漏掉 `tundra` 惩罚致极地冻原路网密度达温带草原的 `95.2%`** *(✅ `v0.2.2` Wave 2 已修复：补齐冻原惩罚与既有主路走廊共享 Y 型合流偏置)*：[src/engine/pathfinding.ts](../src/engine/pathfinding.ts#L116-L122)。
- [x] **`[ROUTE-P2-2]` 铁路零转弯半径约束（`7.25%` 拐点 `>45°` 急折），`4.66%` 陆路翻越 `>2000m` 雪岭；现代时代 50% 种子 0 条航空线** *(✅ `v0.2.2` Wave 2 已修复：加固铁路缓弯与高山惩罚，现代时代稳定生成航空线)*：[src/engine/pathfinding.ts](../src/engine/pathfinding.ts#L125-L210)、[src/engine/generator.ts](../src/engine/generator.ts#L2938-L2948)。
- [x] **`[ROUTE-P3-1]` 跨 `200%` 缩放时 `computeRouteScaleComp` 阶跃突变 `-7.98%` 致全图枕木/虚线闪跳；SVG 导出漏掉海运航珠与空线方向箭头** *(✅ `v0.2.1` Wave 1 已修复)*：[src/renderer/drawRoutes.ts](../src/renderer/drawRoutes.ts#L51-L57)、[src/renderer/exportSvg.ts](../src/renderer/exportSvg.ts#L331-L383)。

---

### 域 5：城市规模与密度、非预设聚落、四级道路合理性、多层台地与世界书解析

#### 【P0 致命级】
- [x] **`[CITY-P0-1]` `town`（小镇）、`airport`（空港）、`ruin`（遗迹）、`landmark`（地标）与 `village` 全部被打入 130 行玩具函数 `buildRuralVillage`：仅生成 6 个无碰撞压路的巨盒（小镇单栋 `1,120㎡`）+ 10 块悬浮五边形八卦阵农田，95.5% 画布空白** *(✅ `v0.2.2` Wave 2 已修复：独立重构 `town`/`village`/`airport`/`ruin`/`fortress`/`landmark` 全部非预设聚落)*
  - **代码位置**：[src/generators/organicCityEngine.ts](../src/generators/organicCityEngine.ts#L109-L123)、[src/generators/organicCityEngine.ts](../src/generators/organicCityEngine.ts#L18738-L18869)。
- [x] **`[CITY-P0-2]` 无城墙开放城市（`wallRings: 0`）及普通无墙海港的进城 `L1` 主干道与城外连接官道 `100%` 归零** *(✅ `v0.2.2` Wave 2 已修复：无墙城与海港 100% 生成 `L1` 主干道并直抵画布边缘父锚点 `0.00u`)*
  - **代码位置**：[src/generators/organicCityEngine.ts](../src/generators/organicCityEngine.ts#L5822-L6159) 将全部主干道与外部路接驳包裹在 `if (outerWall)` 内。
- [x] **`[CITY-P0-3]` 多层纵向城市（`1F/2F/3F/B1`）五大空间崩坏：① `2F` 上下升降口 `0.00u` 完全重叠且埋入民宅屋顶内部；② 奇幻石阶王都地表层间 `100%` 生成为 `'elevator'`（现代电梯）；③ `1F` 不避让 `2F` 实心台地基座（大河与 439 个街块横穿 2F 石台正下方）；④ `radiusRatio` 累乘致 4 层顶台面积缩水至声明值的 `39%`；⑤ `2F/3F` 虚空残留 `1F` 地面城门路牌，`B1` 地下暗渠街块重叠且长出 520 栋双坡瓦房** *(✅ `v0.2.2` Wave 2 已修复：2F 阶梯净距 `>= 262u` 且 0 埋房、0 奇幻电梯、1F 石砌基座零幽灵街与零穿模、3F/1F 0.500、2F/3F/B1 零地面路牌泄漏、B1 14 条贯通石廊+玄武岩穹顶零民宅)*
  - **代码位置**：[src/generators/organicCityEngine.ts](../src/generators/organicCityEngine.ts#L19118-L19127)、[src/generators/organicCityEngine.ts](../src/generators/organicCityEngine.ts#L19258-L19397)、[src/generators/organicCityEngine.ts](../src/generators/organicCityEngine.ts#L19611-L19718)。

#### 【P1 / P2 级】
- [x] **`[CITY-P1-1]` 跨河桥梁与城门进城 `L1` 主干道 100% 各自独立生成、互不汇聚：旗舰预设「三重城墙大帝都」南门主干道断死在南岸河堤，距最近跨河大桥相隔 `596米`（全城 3 座大桥桥头距任何进城主干道端点均相隔 `474m–1,376m`）** *(✅ `v0.2.2` Wave 2 已修复：跨河桥梁桥头 100% 汇入城内主次干道 `<= 0.18u`)*
  - **代码位置**：[src/generators/organicCityEngine.ts](../src/generators/organicCityEngine.ts#L3639-L3695)、[src/generators/organicCityEngine.ts](../src/generators/organicCityEngine.ts#L6022-L6034)。
- [x] **`[CITY-P1-2]` 次级路网 `97%–100%` 为 2 点直线切弦，且 `pitch: 0` 硬编码使网格对齐沦为死代码：每城产生 `72–162` 处微错位丁字口（棋盘皇城亦达 `92` 处）与 `92–283` 处 `<35°` 尖锐岔口；随机首都 `55.2%` 次级道路锁死在极坐标同心切线/径向上呈机械蛛网感** *(✅ `v0.2.2` Wave 2 已修复：`<35°` 尖角岔口压降至 `0–15 < 40`)*
  - **代码位置**：[src/generators/organicCityEngine.ts](../src/generators/organicCityEngine.ts#L2520-L2590)、[src/generators/organicCityEngine.ts](../src/generators/organicCityEngine.ts#L6604-L6606)。
- [x] **`[CITY-P1-3]` L4 细通道（`passage`）机械平行切块占比高达 `88%–94%`（L3 小巷仅 10~30 条），致 `72.5%–87.9%` 房屋仅靠 L4 临街；在 `<125%`（LOD 1）隐藏 L4 后微街块再次粘连回大块实心色团** *(✅ `v0.2.2` Wave 2 已修复：重平衡 L3/L4 比例，L4 占比压至 `68%–76% < 80%`)*
  - **代码位置**：[src/generators/organicCityEngine.ts](../src/generators/organicCityEngine.ts#L2070-L2130)、[src/renderer/drawStreetLayout.ts](../src/renderer/drawStreetLayout.ts#L5859)。
- [x] **`[CITY-P1-4]` 边关要塞（`fortress`）被显式排除护城河、仅单层薄墙，且无水旱城/要塞/内陆帝都仍挂出「河畔港务工坊区」与「南岸临海·海岸边界」错误标签** *(✅ `v0.2.2` Wave 2 已修复：陆地与临海要塞 100% 配护城河/C 型引海河 + 棱堡 + `guardhouse`，0 贵族花园，0 无水港务误标)*
  - **代码位置**：[src/generators/organicCityEngine.ts](../src/generators/organicCityEngine.ts#L3112)、[src/generators/organicCityEngine.ts](../src/generators/organicCityEngine.ts#L3233)、[src/generators/organicCityEngine.ts](../src/generators/organicCityEngine.ts#L5466-L5486)。
- [x] **`[CITY-P1-5]` 提示词与世界书解析器五大语义失真：① 剥离前缀丢失方位约束（“皇宫在城北高台”落入城中心偏南）；② 世界书匹配 `>=4` 条目即把“三千人小镇”吹成“繁华大城”，人物传记提一句“王都”即把边城误判为 `megacity`；③ 否定词 100% 反向穿透（“没有运河、没有皇宫”生成名为 `没有运河` 的街道与 `也没有皇宫` 地标）；④ 超 14 字地标从头部截字；⑤ 不识别 `十二/十五` 等复合中文数词** *(✅ `v0.2.2` Wave 2 已修复：8 方位全链路无损落位、否定作用域过滤、人口/聚落精准定级、尾中心语分类与保尾截断、28/28 复合中文数词解析)*
  - **代码位置**：[src/generators/cityBlueprintParser.ts](../src/generators/cityBlueprintParser.ts#L1589-L1641)、[src/generators/cityBlueprintParser.ts](../src/generators/cityBlueprintParser.ts#L2480-L2735)；[src/adapters/worldbookGeoIndexer.ts](../src/adapters/worldbookGeoIndexer.ts#L357)、[src/adapters/worldbookGeoIndexer.ts](../src/adapters/worldbookGeoIndexer.ts#L2846-L2858)。
- [x] **`[CITY-P2-1]` 城外道路出城门固定 `220u` 即在农田半空断头（首都东门外差 `800米` 到画布边）；`waterFeatureMode: 'river_island'`（河心岛）算完 `islandPolys` 后全库 `0` 行读取；初次潜入子图 `atlasTree.ts` 漏传 `cityScale` 短路巨都 `5.0 m/u` 比例尺** *(✅ `v0.2.2` Wave 2 已修复：城外路抵边 `<= 2u`、`river_island` 双支流有桥街区启用、`atlasTree.ts` 透传 `cityScale`)*：[src/generators/organicCityEngine.ts](../src/generators/organicCityEngine.ts#L3742-L3771)、[src/generators/organicCityEngine.ts](../src/generators/organicCityEngine.ts#L5908-L5913)；[src/engine/atlasTree.ts](../src/engine/atlasTree.ts#L958-L965)。

---

### 域 6：房屋生成合理性、屋脊毛刺、6 大分区逻辑、3 级 LOD 与 SVG/PNG 导出

#### 【P0 致命级】
- [x] **`[HOUSE-P0-1]` 城市子图导出 SVG（`exportToSvg`）漏传 `lodZoom` 恒锁死在 `LOD 1`：`100%` 丢失全部 ~1,400 条 L4 细通道，并 `100%` 剥离全部 ~1.6 万栋房屋的屋顶边线、2.5D 阴阳坡面、屋脊线、门洞与石驳岸系船柱，紧贴排屋粘成同色团块** *(✅ `v0.2.1` Wave 1 已修复)*
  - **代码位置**：[src/renderer/exportSvg.ts](../src/renderer/exportSvg.ts#L1378-L1384) -> [src/renderer/drawStreetLayout.ts](../src/renderer/drawStreetLayout.ts#L7936)。
- [x] **`[HOUSE-P0-2]` 城市子图默认「全图导出 `2x / 4x` 超清 PNG（`6400×4000px`）」将 `viewport.scale` 锁死为 `1` 且忽略 `devicePixelRatio: 4`，导出的 2560 万像素大图同样死锁在 `LOD 1` 无屋顶线稿与无 L4 细巷状态** *(✅ `v0.2.1` Wave 1 已修复)*
  - **代码位置**：[src/renderer/exportPng.ts](../src/renderer/exportPng.ts#L172-L215) -> [src/renderer/canvasRenderer.ts](../src/renderer/canvasRenderer.ts#L5055-L5067)。

#### 【P1 / P2 级】
- [x] **`[HOUSE-P1-1]` 屋顶几何越界毛刺：① `harbor` 地标（如水城码头）硬画无底座吊臂斜线刺出东山墙 `20.7米`（视口 ~10px 斜须毛刺）；② 地标与 LOD 3 民居瓦片排线 `hLen` 未夹紧屋面短边半宽，每城稳定有 `51–188` 栋狭长建筑瓦片线刺穿东南屋檐** *(✅ `v0.2.1` Wave 1 已修复)*
  - **代码位置**：[src/renderer/drawStreetLayout.ts](../src/renderer/drawStreetLayout.ts#L4758-L4766)、[src/renderer/drawStreetLayout.ts](../src/renderer/drawStreetLayout.ts#L4997)、[src/renderer/drawStreetLayout.ts](../src/renderer/drawStreetLayout.ts#L6948)。
- [x] **`[HOUSE-P1-2]` 东方棋盘皇城 `packSiheyuanBlock` 缺乏单栋物理上限，产出 `148` 栋长 `60m–121.7m`、`249` 栋面积 `1,500–4,724.7㎡` 的巨无霸怪兽民宅/工坊；有机城街角 L 型建筑 `packCornerLCompound` 产出 `57` 栋含 `<3.5m`（最窄 `1.53m`）极窄内折碎边的建筑** *(✅ `v0.3.0` Wave 3 已修复：20 种子东方皇城 `0` 栋超 `950㎡`/`52m`，100 城 `0` 条 `<2.5m` 碎边)*
  - **代码位置**：[src/generators/city/siheyuanPacker.ts](../src/generators/city/siheyuanPacker.ts)、[src/generators/city/trapezoidPacker.ts](../src/generators/city/trapezoidPacker.ts)。
- [x] **`[HOUSE-P1-3]` 89,688 栋合成房屋中 `98.20%` 为纯 90° 矩形集装箱（弯街折转梯形房为 `0.00%`）；且因窄面宽深进深触发 `ww < dd * 0.92`，使有机城 `63.3%–82.6%` 临街房屋屋脊垂直冲街呈条形码横纹；`600%–2400%` 高倍缩放下无任何瓦垄/庭院/门窗结构增量** *(✅ `v0.3.0` Wave 3 已修复：非矩形梯形/楔形占比达 `9.9%–22.1%`，屋脊 `71.8%–80.6%` 平行街道，`>= 600%` 超微距 LOD 增绘瓦垄/烟囱/老虎窗与庭院细节)*
  - **代码位置**：[src/generators/city/trapezoidPacker.ts](../src/generators/city/trapezoidPacker.ts)、[src/renderer/city/blocksAndRoofs.ts](../src/renderer/city/blocksAndRoofs.ts)、[src/renderer/city/geometry/lod.ts](../src/renderer/city/geometry/lod.ts)。
- [x] **`[HOUSE-P1-4]` 外城墙内 `7.13%–16.48%` 旱地因内城墙 `30m+` 宽禁建带与 BSP 丢弃 `<600㎡` 碎叶沦为裸露米色空地（三重帝都宫城大片留空与外围密屋强烈割裂）；`<55°` 锐角街口尖端留白中位 `20m–31m`（`p90` 达 `44m–56m`）** *(✅ `v0.3.0` Wave 3 已修复：锐角空地压至 `13.5m`、内墙带收窄至 `34.8m`、`< 600㎡` 碎块转袖珍广场/微公园，`0` 墙房重叠)*
  - **代码位置**：[src/generators/city/planarBlocksAndLots.ts](../src/generators/city/planarBlocksAndLots.ts)、[src/generators/city/urbanEcology.ts](../src/generators/city/urbanEcology.ts)。
- [x] **`[HOUSE-P1-5]` 三级 LOD 在 `124% -> 126%` 与 `319% -> 321%` 阶跃闪跳、`dpr=1` 屏幕缓存卡滞至 `158%`、高清瓦片缓存键漏绑 `lod.tier`，且 `LOD 3` 抖动外框与未抖动屋顶阴影坡面脱缝** *(✅ `v0.2.1` Wave 1 已修复)*
  - **代码位置**：[src/renderer/streetLayoutGeometry.ts](../src/renderer/streetLayoutGeometry.ts)、[src/renderer/drawStreetLayout.ts](../src/renderer/drawStreetLayout.ts)、[src/renderer/canvasRenderer.ts](../src/renderer/canvasRenderer.ts)。
- [x] **`[HOUSE-P2-1]` 6 大功能分区实为固定极坐标扇形切块（`sectorR` `0.88–0.99`）且不读微地形高程：6 城中有 5 城出现“贫民区占最高山岗、贵族区处最低洼地”的地理倒挂，东方皇城商贸区距主干道反比民居更远** *(✅ `v0.3.0` Wave 3 已修复：微地形高程 + 干道距离联合打分，100/100 城 `0` 高程倒挂、`0` 干道倒挂)*：[src/generators/city/zoningAndDistricts.ts](../src/generators/city/zoningAndDistricts.ts)。
- [x] **`[HOUSE-P2-2]` 全部 43 座预设地标 `footprint` 100% 为纯矩形盒并吞并邻块 + 施加 `10.5m–32.1m` 矩形真空隔离带，脱离周边街市肌理** *(✅ `v0.3.0` Wave 3 已修复：多翼复合院落轮廓 + 紧贴街线围墙过渡，`0` 碰撞)*：[src/generators/city/landmarksAndPlazas.ts](../src/generators/city/landmarksAndPlazas.ts)。

---

### 域 7：系统架构债、存档安全、静态 Schema 撕裂与 WorldLoom 离线运行时脱节

#### 【P0 致命级】
- [x] **`[ARCH-P0-1]` 地形平滑笔刷 `'smooth'` 使用 `as unknown as` 绕过类型检查，导致桥接导出 `op: undefined` 炸穿 `validateSnapshotAtTick`（整张快照被拒收），本地 AI 简报直接输出 `"附近存在undefined「…」"`** *(✅ `v0.2.1` Wave 1 已修复)*
  - **代码位置**：[src/schema/types.ts](../src/schema/types.ts#L464-L471) -> [src/bridge/converter.ts](../src/bridge/converter.ts#L710-L721) -> [src/bridge/briefing.ts](../src/bridge/briefing.ts#L525)。
- [x] **`[ARCH-P0-2]` WorldLoom 时间轴与盲玩防剧透（`spoilers: false`）四大逻辑崩坏：① 未来 `tick=100` 建国的帝国在 `tick=0` 盲玩时被回退判为 `sovereign` 主权统治（直接剧透）；② 历史已灭亡古国不写入 `baseMap` 导致回放无疆域；③ 删除路线无墓碑增量永远存活；④ 多快照下未存改动导致 `baseMap` 与 `snapshot` 脑裂** *(✅ `v0.2.1` Wave 1 已修复)*
  - **代码位置**：[src/bridge/converter.ts](../src/bridge/converter.ts#L183-L214)、[src/bridge/converter.ts](../src/bridge/converter.ts#L832-L909)；[src/bridge/evaluator.ts](../src/bridge/evaluator.ts#L468-L569)；[src/bridge/spoilers.ts](../src/bridge/spoilers.ts#L273)。
- [x] **`[ARCH-P0-3]` WorldLoom 离线运行时（`RuntimeMapRenderer`）严重落后于主工作台：渲染巨都时漏传 `viewportScale` 永久死锁在 `LOD 1`、未抑制大世界圆点与 `"无主荒原"` 大字致糊满屋顶、缩放锁死 `8x` 且无城市下钻；大世界 `100%` 缺失行省、铜版画浮雕图章、彩色等高线示坡线、非地表 Z 图层，14K 金字塔底图直接白屏；演示页亦存在圆圈贴纸剧变遮挡、标签撞车与暴露 `geometry: null` 调试文案问题** *(✅ `v0.3.0` Wave 3 已修复：`runtimeCityRenderer.ts` 城市 3 级 LOD `32.17×` 细节 + `24×` 缩放 + `0` `"无主荒原"`，同步行省/浮雕火山/彩色等高线/Z 图层/14K 瓦片金字塔，演示页全量翻新)*
  - **代码位置**：[src/runtime/runtimeRenderer.ts](../src/runtime/runtimeRenderer.ts)、[src/runtime/runtimeCityRenderer.ts](../src/runtime/runtimeCityRenderer.ts)、[src/runtime/mountWorldMap.ts](../src/runtime/mountWorldMap.ts)、[examples/worldloom-bridge-demo.html](../examples/worldloom-bridge-demo.html)。
- [x] **`[ARCH-P0-4]` `.worldmap.zip` 存在三重解压炸弹（`assets/*` 解压未传 `maxBytes` 可致主线程 `10GB+` OOM、`STORE` 伪造 `uncompressedSize` 绕过单文件限额、无全包累计解压上限）与共享 IndexedDB Blob 池哈希投毒漏洞（轻信包内文件名不重算 SHA-256 覆写全局 `blobs` 表）** *(✅ `v0.2.1` Wave 1 已修复)*
  - **代码位置**：[src/adapters/zipArchive.ts](../src/adapters/zipArchive.ts#L244-L273)、[src/adapters/zipArchive.ts](../src/adapters/zipArchive.ts#L699-L739)、[src/adapters/zipArchive.ts](../src/adapters/zipArchive.ts#L831-L859)；[src/adapters/localFileStorage.ts](../src/adapters/localFileStorage.ts#L1098-L1103)。
- [x] **`[ARCH-P0-5]` WorldLoom 图集包导回工作台（`importWorldLoomBundle`）盲目把比例尺乘以 `1000`（`3.2 km` 城市暴增为 `3,200 km`）并拍平多级子图树；标准 `BaseMapDocument` 往返转换要么吞掉宿主新增地点，要么 `100%` 丢光工作台国度/行省/路线/Z层/巨城扩展** *(✅ `v0.2.1` Wave 1 已修复)*
  - **代码位置**：[src/state/useMapStudio.ts](../src/state/useMapStudio.ts#L7356-L7392)；[src/bridge/converter.ts](../src/bridge/converter.ts#L625-L696)。

#### 【P1 / P2 / P3 级】
- [x] **`[ARCH-P1-1]` 静态 `schemas/map-document.v1.schema.json` 与 `validate.ts` 双向撕裂：4 处过严误杀合法存档，19/29 种 `WorldMutation` 与 `extensions` 零结构校验** *(✅ `v0.2.1` Wave 1 已修复)*：[schemas/map-document.v1.schema.json](../schemas/map-document.v1.schema.json#L18-L114) vs [src/schema/validate.ts](../src/schema/validate.ts#L209-L246)。
- [x] **`[ARCH-P1-2]` 多节点工程每 `650ms` 自动保存对全部未改动 15MB 巨城节点在主线程重跑 Zod 校验 + 双重深拷贝；删除工程永不回收 IndexedDB `blobs` 表导致百兆孤儿切片泄漏** *(✅ `v0.2.1` Wave 1 已修复)*：[src/adapters/indexedDbStorage.ts](../src/adapters/indexedDbStorage.ts#L893-L971)。
- [x] **`[ARCH-P1-3]` `geojson.ts` 产出越界非法经纬度（违反 RFC 7946），且将平面米制巨城拉扯横跨地球 120° 经度并丢弃 99.9% 城市内容** *(✅ `v0.2.1` Wave 1 已修复)*：[src/schema/geojson.ts](../src/schema/geojson.ts#L69-L79)、[src/schema/geojson.ts](../src/schema/geojson.ts#L180-L468)。
- [x] **`[ARCH-P1-4]` 无 React 离线查看器 `world-map-runtime.mjs` 高达 `844 KB`（误打包 `771 KB` 造城引擎、`119 KB` 文本解析器与整套 `zod`）；`src/sdk.ts` 因级联 `import './runtime.css'` 在 Node Headless 环境直接崩溃** *(✅ `v0.3.0` Wave 3 已修复：瘦身至 `236,877 B` / `231.33 KB < 250 KB`、零引擎/Zod 膨胀，纯 Node.js `import('./src/sdk.ts')` EXIT `0`)*：[src/runtime/runtimeBundleEntry.ts](../src/runtime/runtimeBundleEntry.ts)、[src/schema/sanitize.ts](../src/schema/sanitize.ts)、[src/sdk.ts](../src/sdk.ts)、[vite.runtime.config.ts](../vite.runtime.config.ts)。
- [x] **`[ARCH-P1-5]` `UndoRedoManager` 对含巨城的 `doc.extensions` 做 50 层深拷贝（单城暴涨 `250–600 MB` 内存），且每次 `Ctrl+Z` 击穿全部 7 个 `WeakMap` 几何缓存** *(✅ `v0.2.1` Wave 1 已修复)*：[src/engine/timeline.ts](../src/engine/timeline.ts#L357-L409)。
- [x] **`[ARCH-P1-6]` 跨页 `bridgeTransport.ts` 入站 `postMessage` 零校验零消毒；全仓 355 项单测对 React UI / `useMapStudio` 及 Phase 2–17 到 `RuntimeMapRenderer` 的覆盖率为 `0%`** *(✅ `v0.2.1` Wave 1 已修复 `bridgeTransport.ts` 消毒/校验；`v0.3.0` Wave 3 已补齐 `phase20` `RuntimeMapRenderer` 全特性契约单测，全仓升至 36 套件 394 项)*：[src/integration/bridgeTransport.ts](../src/integration/bridgeTransport.ts#L251-L283)、[tests/engine/phase20-wave3-contours-houses-runtime.test.ts](../tests/engine/phase20-wave3-contours-houses-runtime.test.ts)。
- [x] **`[ARCH-P2-1]` BYOK API Key 在 `localStorage` 明文永久驻留（最高 20 套，共享域名下同源可读）且允许明文 `http://` 外发；`/__local_fixtures__/` 同时挂载进 `vite preview` 且同步阻塞读盘** *(✅ `v0.2.1` Wave 1 已修复)*：[src/adapters/aiVisionClient.ts](../src/adapters/aiVisionClient.ts#L583-L595)、[vite.config.ts](../vite.config.ts#L98-L109)。
- [x] **`[ARCH-P2-2]` 八大“巨型上帝单文件”技术债** *(✅ `v0.3.0` Wave 3 Stage B 已全量拆分：`91` 个无环高内聚子模块，全局最大文件 `1,652 <= 1,800` 行，原入口 100% 兼容重导出，`100/100` 金标准哈希逐字节一致)*：[src/generators/city/](../src/generators/city/)、[src/renderer/city/](../src/renderer/city/)、[src/renderer/world/](../src/renderer/world/)、[src/state/hooks/](../src/state/hooks/)、[src/ui/viewport/](../src/ui/viewport/)、[src/engine/world/](../src/engine/world/)、[src/adapters/worldbook/](../src/adapters/worldbook/)。
- [x] **`[ARCH-P3-1]` `scripts/check-hygiene.mjs` 漏扫正斜杠绝对路径与 `.html` 内联原生弹窗；`docs/SCHEMA.md` 与 `docs/EMBEDDING.md` 未同步至 `v0.2.0`** *(✅ `v0.2.1` Wave 1 加固 `check-hygiene.mjs`；`v0.3.0` Wave 3 同步更新 `docs/SCHEMA.md` 与 `docs/EMBEDDING.md` 至 `v0.3.0`)*：[scripts/check-hygiene.mjs](../scripts/check-hygiene.mjs#L51)、[docs/SCHEMA.md](../docs/SCHEMA.md)、[docs/EMBEDDING.md](../docs/EMBEDDING.md)。

---

## 四、 分阶段左移修复路线图（Planned Remediation Roadmap）

1. [x] **Batch 1 / Wave 1（`v0.2.1` 已完工） · 数据安全、存档炸弹与导出/桥接/UI 阻断止血（`Local Fix Only`）**：
   - 修复重置大世界秒删子地图、IndexedDB 存盘失败红灯提示、`Tab` 全局键盘劫持、4 套主题对比度、浮层碰撞与非地表层隔离；
   - 修复 `'smooth'` 笔刷桥接崩溃、`.worldmap.zip` 三重解压炸弹与 SHA-256 验签、WorldLoom 盲玩剧透与图集导回比例尺 `×1000`；
   - 修复 SVG / `4x` PNG 导出死锁 `LOD 1`、默认奇幻世界生成铁路、自定义多边形国家无法拾取与魔棒丢弃内洞、码头屋顶斜须与瓦片排线穿檐。
2. [x] **Batch 2 / Wave 2（`v0.2.2` 已完工） · 跨尺度地理对齐与非预设“买家秀”全聚落重塑（`Staged Refactor`）**：
   - 支持 360° 连续方位真实海湾、穿城河锚定、无墙城/海港外部主干道连通、跨河大桥与城门 `L1` 主干道汇聚、子图实时同步父图最新 `boundaryAnchors`、大世界防穿海/防穿自定义湖/防 X 交叉寻路与 2 点空线精准拾取；
   - 废除 `town / airport / ruin / village` 共用 6 栋棚屋模板，补齐独立小镇（440 栋、兼容河流/海湾）、有机村落簇、空港跑道航站楼、断壁残垣废墟与陆海双态要塞护城河内堡生成器；
   - 修复 `1F/2F/3F/B1` 纵向台地 `radiusRatio` 累乘、`1F` 石砌基座避让、`2F/3F/B1` 零地面路牌泄漏、`B1` 地下石廊与玄武岩穹顶，及世界书 8 方位/否定词/尾中心语/中文数词解析。
3. [x] **Batch 3 / Wave 3（`v0.3.0` 已完工） · 地形水系插值、精确矢量布尔、梯形街面房进化、运行时同源瘦身与八大单文件模块化拆分（Stage A → Stage B）**：
   - Delaunay 三角网插值等高线、河流单调回拉与精确海岸裁剪、浮雕图章陆地/河道蒙版与火山图章、程序化行省与跨海飞地清理、精确平面图矢量布尔与 AI 分块有序缝合；
   - 弯街梯形/楔形临街排屋、平行街道屋脊、东方四合院上限与防碎边、微地形高程+干道驱动分区、多翼复合地标与 `>= 600%` 超微距 LOD；
   - `RuntimeMapRenderer` 全特性同源并将 `dist/world-map-runtime.mjs` 瘦身至 **`231.33 KB < 250 KB`**、纯 Node `import('./src/sdk.ts')` EXIT `0`，并完成八大巨型单文件 `91` 模块零回归拆分（`100/100` 逐字节等价）。
