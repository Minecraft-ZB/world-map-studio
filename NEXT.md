# 架空地图生成器（world-map-studio）进度与交接

> 唯一进度账本 · 最后更新：2026-12-21

## 当前阶段
- **状态**：**Phase 12（城市引擎彻底清零重写：`organicCityEngine.ts` 6 步单向裁切有机造城管线 + 零 Voronoi / 零强行绿庭 + 复古羊皮纸铜版画手绘渲染器 + 全 5 城铁面验收）**全部重构与两轮审查修复已完成，通过 `npm run check`（**28 套件 / 235 项单测 235/235 全绿**、`eslint --max-warnings=0`、`hygiene` 150 文件 0 违规、`src/bridge/` 与 `package.json` 严格 0 字节改动、`0 evenodd`、`0 React`）、以及 **全部 5 座城市 / 7 张最终版真机 `1440×900` 截图**逐像素审查，并获只读铁面验收官 **`strict-reviewer-p12` 正式签发 `[APPROVED] Phase 12 全部 5 城 6 项红牌核验通过`**，待用户亲手试玩确认（`driver-accepted`）
- **仓库根目录**：`./`（独立静态 Web 应用、纯 TS 核心层与独立离线 ESM 运行时，MIT 开源协议）

## 核心架构升级摘要（Phase 12）
1. **彻底清零重写：新建独立 `src/generators/organicCityEngine.ts`（`settlementStreetGenerator.ts` 转为薄兼容门面）**：
   - **0 Voronoi / 0 Delaunator**：严格执行 6 步单向裁切管线（Step 1 水系/河心岛/连续石砌驳岸与锚岸木栈桥 → Step 2 有机弧线 0/1/2/3 重城墙 + `14m` 绝对禁建巡逻缓冲带、临海港湾 `0` 海中飘墙 → Step 3 干地城门微弯 L1 主干道 + 垂直石桥 + 东方方城 `0°/90°` 严格正交街道与护城河桥 + 铁路过河石桥/干岸收口 → Step 4 主干道大块递归微偏矩形/梯形街巷切分 + 中心紧密向城外舒展梯度 → Step 5 地标先领整块干地并严格遵守 `ringHint`、`monumental_bridge` 强制垂直跨河且避开地标、`grand_avenue` 跳过滨河长街 → Step 6 闹市 `78%–92%` 紧密坡屋顶填充、取消每块强行掏绿草坪空泡、城外水彩农田/果园/树篱/零星关厢小屋过渡带）；
   - 保留全部 6 个既有对外导出符号与签名，以及 `rural_village`、`tiered_citadel`/`stacked_decks`/`B1` 地下层与 `microContours`。
2. **复古羊皮纸铜版画手绘渲染器（`src/renderer/drawStreetLayout.ts` + SVG 1:1 同步）**：
   - `256×256` 离屏缓存复古羊皮纸纤维纹理（60fps），暗红/暖褐/陶土/灰褐错落坡屋顶与暗红砖做旧城墙，深色模式升级为暗金铜版画线稿风；
   - 确定性种子驱动的细腻手绘墨线微抖动（`jitterPolyline` / `jitterClosedRing`）；
   - 河道/运河/护城河/海湾内部绘制岸边水彩暗影晕染 + 平行波纹铜版画排线；
   - **全部移除现代扁平亮色塑料贴纸圆标**：地标直接以同色系复杂手绘铜版画建筑群俯视轮廓融入底图（王宫庭院花园、拉丁十字飞扶壁大教堂、回廊塔楼学府、彩棚集市等）配古典衬线字与羊皮纸柔和光晕，保留悬停暖金微光描边与点击弹出右侧 `InspectorDrawer`；
   - 城图内隐藏冗余父图中心星标与边缘邻镇标签、过滤斜穿城内/海面的父图虚线与海上陆路铭牌，四周方向标升级为外墙外羊皮纸双线古典铭牌；`ToastBanner` 移至左下角防遮挡顶栏。
3. **世界书卫生与测试加固**：
   - `worldbookGeoIndexer.ts` 新增 `SECTION_OVERVIEW_HEADING_RE`，过滤章节总览假地标（本地 303 条真实世界书主王都假总览地标 `2 → 0`，全部 `37` 座锚点城市 `0` 假总览命中）；
   - 修正 `cityBlueprintParser.ts` 预设 `ringHint` 与道路样式归属；清理 `phase11` 测试重名镇名为纯虚构 `枫溪镇`/`枫溪酒馆`；新增 5 城通用单测 `tests/engine/phase12-organic-copperplate-city.test.ts`（`5/5`）。

## 《5 座城市全覆盖实拍验收表》（脱敏版 · `1440×900` · 全程 `0` JS errors）

| 城市 | 焦段与关键实测 | 红牌 1（无蜂窝/无强行绿庭） | 红牌 2（无塑料圆标） | 红牌 3（无墙压房/海中飘墙） | 红牌 4（无地标骑墙/水/路） | 红牌 5（无斜劈屋顶/断头路） | 红牌 6（无虚线穿城/出海/遮栏） |
| --- | --- | :---: | :---: | :---: | :---: | :---: | :---: |
| **City 1 · 303 条真实世界书主王都** | `77%` 全景 / `224%` 中焦 / `600%` 奇观拱桥点击特写（同批 `#279` 新构建；单层 `1F`、`0` 总览假地标、奇观拱桥垂直跨河 `估算跨度 约 860 m` / `估算宽度 约 40 m`、`33` 字简介） | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| **City 2 · 三重城墙大帝都预设** | `184%` 中焦（三重暗红砖弧墙止于河岸、`0` 重复星标、`15,157` 栋细屋顶） | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| **City 3 · 弯月海湾贸易港都预设** | `118%` 全景（`0` 海中飘墙、`0` 浮木栈桥、`0` 海中南门大道、5 处锚岸木栈桥、墙外古典铭牌） | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| **City 4 · 河心岛运河水城预设** | `147%` 中焦（纵横运河波纹排线、8 座垂直石桥、东侧铁路止于干岸门楼、`0` 裸轨入水、西侧虚线驿道止于岸前） | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| **City 5 · 东方棋盘仪仗皇城预设** | `184%` 中焦（100% 纯 `0°/90°` 正交方城、护城河桥与铁路桥正交、东西/南北大道名朝向准确） | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |

## 实测证据汇总
- **`git diff -- src/bridge`**：严格 **0 字节改动**；**`git diff -- package.json`**：严格 **0 字节改动**
- **`npm run check`（最终构建退出码 `0`）**：`tsc --noEmit` `0` errors、`eslint .` `0` errors / `0` warnings、`vitest run` **`28/28` 套件 / `235/235` 用例全绿**、`hygiene` 扫描 `150` 文件 `0` 违规
- **隐私与洁净核验**：全仓开源隐私防火墙正则扫描 **`0` 命中**；`src/renderer` 与 `src/runtime` **`0` 处 `'evenodd'`**；`dist/world-map-runtime.mjs` **`679.25 kB`（gzip `174.45 kB`，`0` React 引用）**
- **5 预设独立指标（`strict-reviewer-p12` Gate 1）**：`voronoiBlocks=0`、`wallInWater=0`、`seaWallSegments=0`、`gateInWater=0`、`coarseWallSliced=0`、`synthWallSliced=0`、`synthNearWall=0`、`synthInWater=0`、`lmWallOverlap=0`、`lmWaterOverlap=0`、`lmMoatOverlap=0`、`bridgeInLandmarks=0`、`deadEndArterials=0`、`floatingPiers=0`、`moatPtsInWater=0`、`vacRate=0.029–0.042`；`P10 Density`: `15,347` 栋、`avgOuterCov=83.7%`、`json=348.1 KB`
- **非阻塞后续微调备忘（Phase 13 参考）**：City 5 宫城中央南北大道标签微叠中枢区、外坊部分单排街区略留白；City 1 `600%` 南岸拱桥引道高架边微贴近 2 处小街块；未用真实公网付费视觉模型 Key 在浏览器复测 AI 提取；未执行 `git push` 或公网部署；`driver-accepted` 待用户亲手试玩确认。

## 下一道门（Next Gate）
- **当前停止点**：等待用户打开 `http://127.0.0.1:4173/`（及 `/examples/worldloom-bridge-demo.html`），亲手体验全新无 Voronoi 铜版画羊皮纸手绘风格的 5 座城市（含 303 条真实世界书主王都及 `600%` 垂直跨河奇观拱桥点击卡片），确认 `driver-accepted` 或提出后续微调需求。
- **约束**：未收到用户明确指令前，不推进后续规划，不执行 `git push` 或公网部署。
