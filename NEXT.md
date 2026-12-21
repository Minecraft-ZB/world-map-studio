# 架空地图生成器（world-map-studio）进度与交接

> 唯一进度账本 · 最后更新：2026-12-21

## 当前阶段
- **状态**：**Phase 8（完整自然地理与等高线地形图 + 通用大型 SillyTavern 世界书地理/城池深度索引 + 时代村落设施 + 真地形零重复零交叉路网 + 彻底根治 512px 瓦片抖动）**全部 5 项交付已完成，通过 `npm run check`（**21 套件 / 199 项单测 199/199 全绿**、`src/bridge/` 与 `package.json` 严守 0 字节改动）、本地大型 303 条 / ~790 KB SillyTavern 地图专项世界书端到端压力测试、以及 4 场景真实浏览器肉眼截屏验收，待用户亲手试玩确认（`driver-accepted`）
- **仓库根目录**：`./`（独立静态 Web 应用、纯 TS 核心层与独立离线 ESM 运行时，MIT 开源协议）

## 已拍板的核心决定
1. **完整自然地理层与等高线地形图（Phase 8 · 交付 1）**：
   - `ALL_BIOME_IDS` 新增 `'farmland'`（农田耕作区，14 种生态全补齐 4 套主题、Zod 校验与 JSON Schema），程序世界自动沿肥沃河谷与大城周边生成农田耕作带；新增 `doc.extensions['wms.geography']`（`CustomGeographyExtension`）持久化自定义弯曲河道、湖泊与 `hasSculptedTerrain` 标记，无缝合入 `RenderScene` 并通过 `atlasTree.computeBoundaryAnchors` 自动向河畔子城传递穿城河道锚点；
   - `RenderScene` 计算并缓存 **7 级平滑陆地等高线**（`100m / 300m / 600m / 1000m / 1500m / 2500m / 3500m`，Chaikin 平滑、区分辅/计曲线并沿线正向标注防碰撞海拔数字）与 **5 档海洋等深线**；`LayerVisibility` 增量新增 4 项可选地理开关（`contours` 等高线与海拔、`hypsometric` 分层设色地形、`vegetation` 山川林木符号、`farmland` 农田耕作带），旧存档 100% 兼容且支持在底图上清爽半透明叠加或独立矢量展示；
   - 新增实时悬停地形采样 `sampleTerrainAtPoint`（左下角比例尺正上方轻量展示 `海拔 +1,534 m · 温带草原` / `水深 -3,946 m · 深海盆地`，彻底避开底部时间轴），并补齐地形画笔的农田/生态快速切换与轻量手绘河道/湖泊交互（`geography:add_river` / `geography:add_lake`，单步 `Ctrl+Z` 可撤销）；Canvas 2D 与 SVG 导出 1:1 对齐。
2. **通用大型 SillyTavern 世界书全量地理/城池索引与 AI 自然地理提取（Phase 8 · 交付 2）**：
   - 新建 100% 通用零硬编码的纯 TS 引擎 `src/adapters/worldbookGeoIndexer.ts`，高速解析 300～1,000+ 条 SillyTavern `.json` 与 `.txt/.md` 世界书（303 条实测 `22.7ms`、1,000 条 `16.4ms`），自动跳过禁用/纯系统条目并归入 5 大地理桶（`terrain / polities / cities / landmarks / transport`），自动抽取画布比例尺/总跨度、归一化 `(nx, ny)` 坐标锚点、宏观地形走向与多模式城际路线表；
   - `queryWorldbookForCity` 彻底突破旧版 8 条 / 2,800 字截断，按相关性全量聚拢单城最多 36 条（`<= 12,000` 字）街区/城墙/地标/街道设定；支持会话级「一次挂载、全图复用」——大世界可 0 费用一键调用 `sculptGeographyFromFeatures` 雕刻山海等高线/河湖/生态与坐标（严保既有国家城镇 0 覆盖、单步 `Ctrl+Z` 可撤回），钻入任意城市打开 `CityBlueprintModal` 时自动提示命中条数一键载入解析；
   - `AiExtractModal` 新增独立的「AI 自然地理提取（等高线/山海/河湖/植被）」按钮（复用 BYOK 配置与防 413 门禁，绝不覆盖已有政区与城镇）。
3. **时代背景生效：按地形与时代补全乡野村落与设施（Phase 8 · 交付 3）**：
   - 新增 `populateEraRuralSettlements`（接入程序世界生成及 `ToolDock` 一键按钮，单步 `Ctrl+Z` 可撤销），严守可居住陆地红线（绝不落海、落湖或落雪峰绝壁），按 `fantasy`（农田/河谷村落 + 关隘要塞 + 古遗迹）、`steam`（矿镇/工业镇 + 贴平缓地形蒸汽铁路 + 沿海大港）、`modern`（卫星镇 + 国际机场 + 高空航线 + 高速干道/高铁）差异化补全，并优先复用已挂载世界书中的小地名。
4. **真地形零重复零交叉大世界路网重构（Phase 8 · 交付 4）**：
   - 凡程序地形或已雕刻底图（`hasSculptedTerrain`）全面激活真实地形加权 A* 寻路（高山雪峰陡坡强惩罚、河谷平原优选、跨海走海航）；
   - `planSmartRoadNetwork` 新增途经中间城镇（`<= 36` 逻辑格）与平行走廊（`>= 60%` 采样点落于 `22` 格内）双重去重，以及覆盖 MST、Gabriel 环路与最终弯曲折线逐段的 **全折线严格防交叉守卫（`LandRoutePlanarGuard`）**，彻底消除平行双线重复与空地 X 交叉；
   - `ToolDock` 路线面板新增 **`清空旧路并按地形重铺`**（支持 `精简主干 / 标准路网 / 繁华密网` 与挂载世界书城际路线优先接纳，1 步 `Ctrl+Z` 完整还原旧路）。
5. **彻底根治超大底图 512px 瓦片接缝抖动抽搐（Phase 8 · 交付 5）**：
   - `TileImageCache` 默认容量由 `96` 升至 **`384`**，新增 `pinKeys`（视口在绘瓦片免疫 LRU 淘汰与 `bitmap.close()`）与纯只读 `peek`；
   - `backdropRenderer.ts` 下层兜底瓦片严格改走只读 `peekTileImage`（零异步重绘死循环），彻底淘汰浮点 `seamPad`，改为设备像素空间共享边界整数取整（相邻瓦片严格同界、零白缝零双层暗线），并稳定 `liveSourceImage` 向瓦片切换；`canvasRenderer.ts` 坐标网格做屏幕半像素对齐杜绝平移闪烁。
6. **前序核心底座与安全红线 100% 保持**：
   - 完整保留 Phase 1–7 全部能力（5 种巨都骨架、0～3 重平面城墙、纵向多层 `1F/2F/3F/B1` 电梯与洋葱皮、16 类 RPG 地标、二级行省、可拖拐点、两点定尺、多线程 Worker 切片与 `.worldmap.zip`、多边形布尔融合、BYOK AI 识图与 WorldLoom 无框架离线运行包）；
   - 严守 `src/bridge/` 与 `package.json` 0 字节改动；核心纯 TS 层 0 React；全仓严禁原生 `alert()` / `confirm()` / `prompt()`、外部 CDN、硬编码密钥、本机绝对路径、私网 IP 及任何私有世界书专有名词与原文。

## 里程碑进度
- [x] Stage 1–3 & Phase 1–7：活地图工作台、WorldLoom 离线运行包、破 20MB 归档与多线程切片、多边形布尔融合、BYOK 全自动 AI 识图、二级行省/拐点/两点定尺、纵向多层立体城市与千城千面巨都大翻新
- [x] **Phase 8（自然地理等高线 + 大型世界书全量地理/城池索引 + 时代村落 + 真地形零交叉路网 + 瓦片零抖动）全部 5 项交付**：
  1. 升级 `src/schema/{types,validate,engine-contract}.ts`、`schemas/map-document.v1.schema.json`、`src/themes/*.ts`、`src/engine/{generator,mutations,atlasTree,index}.ts`、`src/renderer/{canvasRenderer,drawSymbols,exportSvg,index}.ts`：落地 `'farmland'`、`wms.geography`、7 级平滑等高线与海拔标高、分层设色、悬停海拔采样、手绘河湖及 SVG 1:1 同步；
  2. 新建 `src/adapters/worldbookGeoIndexer.ts`，升级 `src/adapters/{aiMapExtract,aiVisionClient,index}.ts`：落地通用大型世界书 5 桶高速索引、归一化锚点/比例尺/城际路线解析、单城 36 条深聚拢、0 费用平滑地形雕刻与 AI 自然地理提取；
  3. 升级 `src/engine/pathfinding.ts`、`src/engine/generator.ts`：落地三大时代村落/关隘/矿镇/机场生成、雕刻底图真地形 A* 寻路、双去重与全折线逐段零 X 交叉守卫；
  4. 升级 `src/adapters/imageTilePyramid.ts`、`src/renderer/backdropRenderer.ts`、`src/renderer/canvasRenderer.ts`：落地 384 格 `pinKeys` 防自踢瓦片池、只读 `peekTileImage`、设备像素共享边整数拼接与网格半像素对齐；
  5. 升级 `src/state/{types,useMapStudio}.ts`、`src/ui/{LeftPanel,ToolDock,MapViewport,AiExtractModal,CityBlueprintModal,ImportExportModal,labelsZh}.ts(x)`：全链路打通 4 项地理开关、比例尺上方悬停海拔胶囊、河湖/农田画笔、世界书挂载复用、单城自动关联横幅、时代村落与按地形重铺路网按钮。
- [ ] 用户试用验收（`driver-accepted`）：等待用户亲手试玩等高线与分层设色、上传自己的大型世界书 0 费用一键赋能与多环城池聚拢、时代村落与按地形重铺零交叉路网、以及高清大图缩放平移零抖动后确认收口

## 实测证据汇总

### 1. 自动化质量门禁（`npm run check`）
- `git diff -- src/bridge`：**严格 0 字节改动**（100% 向后兼容 WorldLoom 现有公开契约）
- `git diff -- package.json`：**严格 0 字节改动**（零新增第三方依赖）
- `npm run typecheck`（`tsc --noEmit`）：通过（0 errors）
- `npm run lint`（`eslint --max-warnings=0 .`）：通过（0 errors, 0 warnings）
- `npm test`（`vitest run`）：**21 个测试文件 / 199 项单测 199/199 全绿**（新增通用开源虚构样例套件 `tests/engine/phase8-geo-contours-roads-era.test.ts` 10 项与 `tests/adapters/phase8-worldbook-and-tiles.test.ts` 6 项，覆盖等高线、农田、自定义河湖、320 条通用大型世界书、单城深度聚拢、高程雕刻、三大时代村落、双去重与全折线零 X 交叉、384 格 `pinKeys`/`peek` 与设备像素零接缝）
- `npm run hygiene`（`node scripts/check-hygiene.mjs`）：通过（142 files / 0 违规）且全仓隐私防火墙 grep 核验 **0 处**私有路径、私有作品名或私有地名残留
- `npm run build` + `build:runtime`：通过，产出 `dist/index.html`、`dist/assets/tileSlice.worker-*.js`（`5.30 kB`）、`dist/world-map-runtime.mjs`（`622.26 kB`，核验 0 React 引用）、`dist/world-map-runtime.css`、`dist/examples/worldloom-bridge-demo.html`、`dist/examples/embed-host-demo.html`。

### 2. 本地大型 303 条 / ~790 KB SillyTavern 地图专项世界书端到端实测（仓库外只读压测 + 浏览器实测，0 仓库污染）
- 仓库外压力测试首轮即抓出并修复 3 处通用解析缺陷（多模海航/飞空艇关键词、坐标括号内冒号切分、`promptForBlueprint` 环带继承与省略分类提示词），复测全通：
  - 索引 303 条耗时 **`22.7ms`**（热解析 `12.7ms`，远低于 `100ms`），完整分出 5 大桶（地形 34 / 政权 70 / 城池 151 / 地标 43 / 交通 5），成功提取画布尺寸与比例尺（`4864×2774 px` / `4.2 km/px` / 约 `20,429 km`）、**169** 处归一化坐标锚点、**182** 条四类城际路线（含陆路/海航/铁路/空航）与 7 条速度参考；
  - 空白海洋一键雕刻出 7 级等高线与陆海盆地（0 处海洋生态泄露）、三大时代各 18 处村落/设施（0 落海/落湖/落绝壁）、重铺 106 条路线实现 **0 平行重复、0 空地全折线 X 交叉**；
  - 2 座真实多环大城分别自动聚拢 21～71 条专属设定，成功解析出双重/三重城墙、15～16 处地标与 6～13 条命名街道（0 括号截断）并无报错生成合法城池文档。

### 3. 真实浏览器 4 场景肉眼截屏验收（`vite preview`，全程 `0 console errors / 0 page errors`）
- **场景 A（程序世界等高线 + 分层设色 + 植被农田 + 悬停海拔）**：核验 `等高线与海拔`、`分层设色地形`、`山川林木符号`、`农田耕作带` 4 开关生效，清晰呈现多级等高线与海拔标高（`180m / 600m / 1500m`）、5 档海深蓝阶与农田林山符号；初拍抓出左下角悬停海拔胶囊与时间轴左端轻微重叠，随即将胶囊移至比例尺正上方并复拍核验 `intersectsTimeline: false` 彻底无撞车。
- **场景 B（切换现代时代 + 补全村落/机场 + 按地形重铺零交叉路网 + 单步撤销）**：一键补全 18 处卫星镇/国际机场与 12 条干线（0 落海/落湖），切 `繁华密网` 点击「清空旧路并按地形重铺」由 55 条重铺为 90 条零平行重复、零空地 X 交叉、绕山走谷路网，`Ctrl+Z` / `Ctrl+Y` 单步撤销重做通过。
- **场景 C（本地 303 条真实世界书浏览器上传实测 + 512px 瓦片零接缝平移缩放）**：
  - 空白海洋上传 303 条真实世界书后 0 费用一键雕刻 4,505 格地形与等高线、落位 59 城镇与 3 河湖、自动定尺 `2500 km` 比例尺，再重铺 85 条零交叉路网；随后点选 2 座真实多环大城均触发自动关联横幅（21 条 / 29 条），一键载入解析生成双重/三重城墙与穿城大河/外部航线城池，全程 0 报错；
  - 上传高分 `3200×2000` 网格测试底图完成 512px 瓦片切片（`1.39s`），放大至 `359%` 跨多条 512px 瓦片边界平移并切换网格，肉眼截屏核验四块瓦片交界处无白缝、无双层重叠暗线、无闪烁抽搐。
- **场景 D（WorldLoom 联调页零回归）**：`/examples/worldloom-bridge-demo.html` HTTP 200、`Layer 0` 重建恒定 `1`、`onTimeCursorChange = 0`、深色大陆渲染清晰、`spoilers: false/true` 盲玩防剧透正常、0 报错。

### 4. 未测项与明确边界（Coverage Gaps）
- 真实浏览器内的 512px 瓦片零抖动实测使用了 `3200×2000` 网格测试 PNG（覆盖跨多块 512px 瓦片边界的高倍平移缩放）；超巨型 14K（70MB+）真图的显存与 384 格 `pinKeys` 防淘汰机制由离线单元测试验证，浏览器内未再额外上传 70MB 真图重复耗时；
- 浏览器内「AI 自然地理提取（等高线/山海/河湖/植被）」端到端逻辑由离线 Mock 单测验证（含协议解析、防 413 与密钥 0 泄露），未用真实公网付费视觉模型 Key 在浏览器实测生成质量；
- 极高倍缩放（如 `359%`）且比例尺文本较长（`0 — 50 — 100 km`）时，比例尺最右端 `100 km` 文字与底部居中的时间轴左缘略有贴近（悬停海拔胶囊已彻底错开在上方）；部分世界书条目含极长复合地标名时，极密内城环带中个别超长文字与周边路名偶有贴近；
- 尚未执行 `git push` 或公网部署；尚未获得用户本人确认（`driver-accepted` 仍为未勾选项）。

## 下一道门（Next Gate）
- **当前停止点**：等待用户打开本地预览（`/` 与 `/examples/worldloom-bridge-demo.html`），亲手试玩等高线/分层设色地形图、导入自己的大型世界书体验 0 费用一键雕刻与多环城池聚拢、三大时代村落与「清空旧路并按地形重铺」、以及超大底图缩放平移无抖动，确认 `driver-accepted` 或提出微调意见。
- **约束**：在收到用户明确试用确认或新需求指令前，不推进后续规划，不执行 `git push` 或公网部署。
