# 架空地图生成器（world-map-studio）进度与交接

> 唯一进度账本 · 最后更新：2026-12-25

## 当前阶段
- **状态**：**`v0.2.1` Wave 1（Phase 18 · 致命缺陷止血与严格左移 3 门禁蜂群攻坚：数据安全、`.worldmap.zip` 炸弹与 SHA-256 防投毒、WorldLoom 桥接与盲玩防剧透、高清 SVG/`4x` PNG 导出解锁 LOD 3、魔棒内洞与自定义疆域拾取、UI 遮挡与 4 主题对比度清零）** 已全部完成，通过 `npm run check`（**34 套件 / 371 项单测 371/371 全绿**，含 Gate 0 冻结契约 **`phase18-wave1-stop-bleeding.test.ts` `16/16` 全绿且 SHA-256 `4AE44EC576CDABEA` 零字节未改**、`phase17-capital-lanes-and-eaves.test.ts` 与基线 `a48f2ff` 保持 `0` 字节改动且 `12/12` 全绿、`eslint --max-warnings=0`、`hygiene` `158` 文件 `0` 违规、`0 evenodd`、`0 React`），3 席独立只读审计委员会 + 真机 Chrome DevTools MCP 多视口实测全票 **`[PASS]`**，待用户亲手试用确认（`driver-accepted`）
- **仓库根目录**：`./`（独立静态 Web 应用、纯 TS 核心层与独立离线 ESM 运行时，MIT 开源协议）

## 左移（Shift-Left）3 门禁执行回执（`v0.2.1` Wave 1 / Phase 18）
1. **Gate 0 · 编码前真红灯契约冻结（`git diff HEAD -- src/ schemas/ scripts/ tests/ = 0 B`）**
   - 由专职测试工蜂 `qa-wave1-gate0` 在零业务改动的前提下编写并冻结 `tests/engine/phase18-wave1-stop-bleeding.test.ts`（`2,017` 行，100% 通用虚构夹具，16 项精确行为/安全/几何/导出/UI 契约断言）；
   - 在基线 `a48f2ff` 上实跑 **`16/16` 全部真红灯失败（Red Proof）**，锁定哈希 `SHA-256 = 4AE44EC576CDABEACD8566BFBC5CECEEEA561DD410BA81B1DD50C075F2C25CA3`；Gate 1/2 全程严守 `tests/` 零修改（`phase17` 基线 `a48f2ff` 哈希 `80EB89BF14CD83A0775CC78D5A073877F5A08C1654C05A31D58AFCE9EF2470C7` 同样 `0` 字节未动）。
2. **Gate 1 · 主控前置契约冻结 + 4 路文件物理互斥并发修复**
   - **主控前置单点冻结**（`src/schema/{types,engine-contract,validate,geojson}.ts`、`schemas/map-document.v1.schema.json`、`src/engine/generator.ts`、`scripts/check-hygiene.mjs`）：
     - `[ARCH-P0-1]` 将 `'smooth'` 正式纳入 `TerrainSculptOp` / `TerrainModifyMutation`，清除 `as unknown as` 强转；
     - `[ARCH-P1-1]` 静态 JSON Schema 与 `validate.ts` 双向对齐（修正 `cellCount >= 16`、`brightness <= 3`、`zIndex: number`、可选 `timeline` 4 处过严误杀，补齐全部 `30/30` `WorldMutation` `allOf` 分支与 6 组核心 `wms.*` `$defs`）；
     - `[ARCH-P1-3]` `geojson.ts` 严格钳制经纬度入 RFC 7946 `[-180, 180] × [-90, 90]`，城市米制子图按真实米级球面局部偏移导出（实测 `0.0745° × 0.0449°`）并完整导出街块/道路/水系/城墙/地标/郊野（3,278 要素）；
     - `[ROUTE-P0-4]` 默认 / `'fantasy'` 世界彻底禁生现代/蒸汽铁道（10 种子实测 `0/10` 铁路，`'steam'`/`'modern'` 正常生成）；
     - `[ARCH-P3-1]` 加固 `scripts/check-hygiene.mjs`，补扫正斜杠 Windows 盘符路径与 `.html` 内联裸 `alert/confirm/prompt`。
   - **工蜂 A · `w1-storage-sec-bridge`**（存储安全、桥接与结构共享撤销）：
     - `[ARCH-P0-4]` 封堵 `.worldmap.zip` 三重解压炸弹（`assets/*` 强制 `maxAssetEntryBytes` 默认 `128 MB`、`STORE` 校验真实切片字节防伪造头、全包累计上限 `maxTotalUncompressedBytes` 默认 `256 MB`）与共享 IndexedDB `blobs` 池 SHA-256 重算验签（`unpackWorldMapZip` 与 `localFileStorage.ts` 双重拦截投毒）；
     - `[ARCH-P0-1/2/5]` WorldLoom 桥接 `'smooth' -> 'terraforming'` 完备映射与自然中文简报（`0` `"undefined"`），保持 11 项 v1.0.0 标准操作零破坏；修复盲玩 `spoilers: false` 下未来势力 `tick=0` 剧透、历史灭亡古国入 `baseMap` 可回放、删路生成 `abandoned` 墓碑增量、多快照基线统一；无损保留宿主新增地点与工作台 `wms.*`/国度/路线/米制比例尺；
     - `[ARCH-P1-2/5/6]` & `[ARCH-P2-1]` `indexedDbStorage.ts` 脏节点跳过冗余校验与删工程孤儿 Blob 回收；`UndoRedoManager` 对未改动 `extensions` 子树保持 `===` 引用结构共享（50 步巨城实测仅增 `2.13 MB`）；`bridgeTransport.ts` 入站 `postMessage` 全量消毒与严格校验；`aiVisionClient.ts` 默认 `sessionStorage` 存密钥（显式勾选才持久化）并拦截非 `localhost` 明文 `http://` 外发；`vite.config.ts` 移除 `configurePreviewServer` 夹具挂载并改异步流读取。
   - **工蜂 B · `w1-fit-poly-hittest`**（魔棒内洞、自定义疆域拾取与自交套索安全）：
     - `[FIT-P0-1]` & `[FIT-P2-1]` `magicWand.ts` 完整提取并保留内环孔洞（`holes: Vec2[][]`，单湖/双飞地 100% 留洞、`subtractOthers` 不吞内洞城邦），默认采样上限升至 `2048px` 并增加 1px 边缘感知抗锯齿缝隙补偿（`0` 击穿细省界）；
     - `[FIT-P0-2]` `hitTest.ts` 优先按含洞多边形拾取自定义疆域（实测环形国 `392/392`、内洞飞地 `70/70`、空湖内洞 `0/70` 误命中）；`mutations.ts` 向程序化 Voronoi 国家追加飞地前先物化其原有大陆多边形，彻底告别覆写抹除主大陆；
     - `[FIT-P0-3]` `polygonBoolean.ts` 与 `geometry.ts` 拆解自交 8 字形与同向钥匙孔为合法无自交 CW 外环 + CCW 内洞，加固退化质心回退（8 组对抗样本 `0` 爆炸、`0` 自交、`0` 坍缩）。
   - **工蜂 C · `worker-export-lod-roof`**（高清城图导出、屋顶零毛刺与非地表 SVG 分层）：
     - `[HOUSE-P0-1]` `exportToSvg` 城市导出默认启用 `LOD 3`（`lodZoom = 4.0`，完整输出 L4 里弄小径、屋顶边线、2.5D 坡面与屋脊，并支持显式传 `lodZoom: 0.9` 输出无边 LOD 1）；
     - `[HOUSE-P0-2]` `exportToPng` 纳入导出倍率 `effectiveScale` 计算有效 LOD，使 `4x` 超清城图导出从 `4,433` 笔画跃升至 `114,089` 笔画真 LOD 3 细节；
     - `[HOUSE-P1-1]` 码头吊臂增设内基座并严格钳制在占地轮廓内，所有地标与 LOD 3 民居瓦片排线按真实多边形截断（5 城预设 51,521+ 栋建筑 + 5 组对抗码头实测：**码头毛刺 `0`、瓦片穿檐 `0`、屋脊穿檐 `0`**）；
     - `[HOUSE-P1-5]` & `[ROUTE-P3-1]` 缓存键绑定 `lod.tier` 与有效 DPR、对齐 LOD 3 抖动外框与屋面坡面、修复 `computeRouteScaleComp` 跨 `200%` 连续平滑（`|Δ| = 0.00304`）、SVG 补齐海运航珠与空线箭头，并在 Round 2 统一修复所有非地表 Z 图层（`subterranean`/`bathymetry`/`sky`/`floor`）纯净 SVG 导出。
   - **工蜂 D · `worker-ui-state-ux`**（前端数据防呆、主题对比度、零遮挡排版与交互顺手度）：
     - `[UI-P0-1/2/3]` & `[ARCH-P0-5]` `hasDocumentManualEdits` 纳入已展开子图保护（回大世界点随机或调滑杆必弹 `ConfirmDialog`）；`TopBar` 显式展示 `saveState === 'error'` 备份告警胶囊并触发 Toast；全局 `Tab` 放行全部弹窗与按钮/链接/表单焦点；清除 `importWorldLoomBundle` 的 `×1000` 比例尺错乱并保留多节点树；
     - `[UI-P1-1..7]` 非地表层禁用地表笔刷并补齐路线选中/可见拐点手柄/拖拽/删除；城图贴底图弹确认并清空全楼层（含 `floor-1f`）保留撤销且不丢双 Tab；排清左侧抽屉与 `ToolDock`、右侧抽屉互斥、搜索 `区域 3` 不截断、`CityZoneLegendPill` 与 `StreetQuickBar` 及 `ToastBanner` 碰撞；`src/index.css` 绑定 Tailwind v4 `@custom-variant dark` 至 `[data-theme="dark-tactical"]`（4 主题 × 系统明暗 `0` 隐形文字）；清理撤销僵尸选中、记忆父图视口与防拖飞、同步地标改名回 `wms.cityBlueprint`、节流画笔脏检、底图异步解码代数防串档、透传 `wand.holes` 与 `persistApiKey` 默认不落盘勾选；
     - `[UI-P2-1..4]` & `[UI-P3-1]` 开放地理大区改名/改类/删除；草稿删除与单层平铺加确认；4 处复制按钮全量补齐 HTTP `execCommand('copy')` 回退；修正英里/里格换算、大世界双击进城、移动端多层入口、消除「层层」错别字、隐藏预留空岛层、移动端抽屉把手升至 `32px`。
3. **Gate 2 · 3 席独立只读审计 + 真机 Chrome DevTools MCP 多视口实测**
   - 真机 Chrome DevTools MCP 实测 `http://127.0.0.1:4173/`（`1440×900` 深色战术/系统浅色 + 羊皮纸/地图册/透明描图/系统深色、`1280×720` 城池子图与返回大世界确认框、`390×844` 移动端）：4 主题对比度检查 `0` 失败、所有浮层 `0px` 重叠、`Tab` 弹窗内切焦点正常、移动端 `0px` 横向溢出、`32px` 拖拽热区、`0` JS Error；
   - Round 1 中 Seat 3 精准揪出 4 项细节问题（非地表层路由手柄渲染门卫、非地表 SVG 导出漏过滤地表层、`InspectorDrawer` 简报复制漏 HTTP 回退、3 处非地表 Toast `」层` 双后缀），Round 2 由工蜂 C/D 全部修复并重跑 `npm run check` 全绿，最终 **3 席全票 `[PASS]`**。

## 《3 席独立只读审计委员会逐项签字报告》（`v0.2.1` Wave 1 · 全票 `[PASS]`）

| 席位 | 审查范围 | Gate 2 R1 | Gate 2 R2 | 终审独立核验要点与证据 |
| --- | --- | :---: | :---: | --- |
| **Seat 1 · `auditor-w1-sec-bridge`** | Zip 炸弹、SHA-256 防投毒、桥接盲玩、结构共享撤销、静态 Schema 与安全红线 | **`[PASS]`** | *(无改动延续)* | `phase18` SHA-256 `4AE44EC576CDABEA` 与 `phase17` `80EB89BF14CD83A0` 均 `0 B` 改动；投毒 ZIP `blobStore.size()===0`；50 步巨城撤销 `===` 引用共享仅增 `2.13 MB`；GeoJSON 导出 3,278 城市要素（`0.0745°×0.0449°`）；`30/30` Mutation 对齐；`hygiene 158/0`、`0 evenodd`、`0 React` |
| **Seat 2 · `auditor-w1-geom-export`** | 魔棒内洞、自定义疆域拾取、自交 8 字安全、奇幻零铁路、高清导出与零穿檐毛刺 | **`[PASS]`** | *(导出全绿延续)* | 魔棒单湖/双飞地 `100%` 留洞且 `0` 击穿 1px 边框；自定义疆域 `hitTest` `392/392` + 内洞飞地 `70/70` + 空湖 `0/70` 误中；8 组自交/钥匙孔 `0` 爆炸 `0` 自交；10 种子奇幻 `0/10` 铁路；5 城 `51,521+` 栋 LOD 3 实测码头毛刺 `0`、瓦片穿檐 `0`；`4x` PNG 升至 `114,089` 笔画；`computeRouteScaleComp` `|Δ|=0.00304` |
| **Seat 3 · `auditor-w1-browser-ux`** | 5 张真机 Chrome MCP 截屏、4 主题对比度、浮层零重叠、子图防呆、`Tab` 与非地表 SVG | `[REJECT]` | **`[PASS]`** | 5 张真机 MCP 截屏全部过关（`0` 黑底黑字/白底白字、`0px` 重叠、`0px` 移动溢出、`32px` 手柄）；Round 2 复核非地表路由手柄可见、地下/海深/空岛 SVG 纯净无地表泄漏、4/4 复制点具 HTTP 回退、`0` 处 `」层` / `层层` 错别字、`http://127.0.0.1:4173/` HTTP `200` 伺服最新 `dist/` |

## 实测证据汇总与未验证项
- **冻结契约与受保护文件**：
  - `tests/engine/phase18-wave1-stop-bleeding.test.ts` SHA-256 `4AE44EC576CDABEACD8566BFBC5CECEEEA561DD410BA81B1DD50C075F2C25CA3`（与 Gate 0 冻结版本 `0` 字节差异，`16/16` 全绿）；
  - `tests/engine/phase17-capital-lanes-and-eaves.test.ts` SHA-256 `80EB89BF14CD83A0775CC78D5A073877F5A08C1654C05A31D58AFCE9EF2470C7`（与 `a48f2ff` 基线 `0` 字节差异，`12/12` 全绿）；
  - `git diff HEAD -- tests/` = `0 B`（仅新增冻结的 `phase18`）；`git diff HEAD -- package.json` = `0 B`。
- **`npm run check`（最终全门禁退出码 `0`）**：`tsc --noEmit` `0` errors、`eslint .` `0` errors / `0` warnings、`vitest run` **`34/34` 套件 / `371/371` 用例全绿（`15.37s`）**、`hygiene` 扫描 `158` 文件 `0` 违规、`vite build` + `build:runtime` 全绿。
- **核心产物与洁净度**：`dist/world-map-runtime.mjs` **`868.28 kB`（gzip `229.58 kB`，`0` React 引用）**；全仓 `src/` 与 `dist/` **`0` 处 `'evenodd'`**；全仓 `0` 处原生 `alert/confirm/prompt`。
- **未验证边界**：本轮未在真实浏览器使用付费公网视觉 API Key 复测外部 AI 识图直连；未执行 `git push` 或线上部署；Batch 2/3 路线图项（非预设 `village/town/airport/ruin` 独立生成器、北/东/西向真实海湾、`RuntimeMapRenderer` 同步瘦身、八大单文件拆分等）保持开放留待后续 Wave；`driver-accepted` 需由用户亲自打开 `http://127.0.0.1:4173/` 试玩确认。

## 下一道门（Next Gate）
- **当前停止点**：等待用户打开 **`http://127.0.0.1:4173/`** 亲手验收 Wave 1（4 主题切换 × 系统明暗、展开子图回大世界点随机触发确认框、弹窗内按 `Tab` 正常切焦点、`1280×720` 与移动端零遮挡、城市导出 SVG/`4x` PNG 高清细节与魔棒内洞拾取），确认 `driver-accepted` 或下达 Wave 2 指令。
- **约束**：未收到用户明确指令前，不推进 Wave 2，不执行 `git push` 或公网部署。
