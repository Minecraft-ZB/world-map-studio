# World Map Studio 单蓝图实施计划与验收门（BLUEPRINT）

> 文档定位：权威单蓝图（single-blueprint） · 配合 `docs/DESIGN.md` 与 `NEXT.md` 使用

## 1. 里程碑路线

| 里程碑 | 阶段代号 | 核心交付范围 | 所有者角色 | 出口门禁 |
| :--- | :--- | :--- | :--- | :--- |
| **M1** | Stage 2A | 工程脚手架、正式开源文档与权威蓝图、`src/schema/` 活地图 v1 契约与静态 JSON Schema、GeoJSON 导出器、开源卫生门禁脚本、初始 Git 提交 | `foundation-builder` | `typecheck` + `lint` + `test` + `hygiene` + `build` 全绿 |
| **M2** | Stage 2B-1 | `src/engine/`：确定性 PRNG、6 阶段 Voronoi 生成管线、地形/水系/气候/政区/城镇/路网、`applyMutation` 活地图演进、`timeline` 快照切换、`hitTest` | `engine-builder` | 确定性黄金测试、域分离稳定性、拓扑不变量、活地图演进与性能预算（4500 格 <300ms）单测全绿 |
| **M3** | Stage 2B-2 | `src/themes/`（3 套主题 Token）+ `src/renderer/`（Canvas 2D 分层离屏缓存 + 轻量 SVG 覆盖层 + 铁路/战损城市/临时棋子渲染 + 离屏 PNG 导出 + 10 层纯函数真矢量 SVG 导出） | `renderer-builder` | SVG 合法 XML 与 10 层结构单测、零 `<image>` 假矢量、零 React 依赖 Lint 全绿 |
| **M4** | Stage 2B-3 | `src/integration/`（URL 模式解析、`world-map-studio/v1` `postMessage` 含活地图/时间线/棋子指令、轻量 Embed SDK）+ `src/adapters/`（IndexedDB + 本地文件适配器）+ `examples/embed-host-demo.html` | `integration-builder` | 协议握手、origin 白名单拦截、活地图指令分发与适配器离线单测全绿 |
| **M5** | Stage 2B-4 | `src/state/`（文档桥、50 步撤销重做、Overlay 管理）+ `src/ui/`（画布优先工作台、悬浮顶栏、左侧生成/图层/时间线面板、底部工具岛、右侧按需属性抽屉、活地图演进弹窗、移动三态底部抽屉） | `ui-builder` | `npm run check` 全绿，零控制台构建告警 |
| **M6** | Stage 2C | 真实浏览器全链路验收（多端视口、平移缩放、活地图演进与快照回溯、导出文件核验、`embed-host-demo.html` 实测联动） | 验证验收阶段 | 全部实测项留证通过，收口后交用户试用 |
| **M7** | Stage 3A | `src/bridge/` 纯 TS 四层时序桥接核心（`BaseMapDocument` / `WorldMapSnapshotAtTick` 契约、盲玩防剧透门卫、四层求值器与弧长裁剪、0 费用本地 AI 地理简报、双向无损互转器）与全仓禁用原生弹窗门禁 | `bridge-core-builder` | 13 项深度桥接单测 + `npm run check` 全绿 |
| **M8** | Stage 3B | 无框架 60 FPS 运行时 `src/runtime/` + 离线 ESM 产物 `dist/world-map-runtime.mjs` + `examples/worldloom-bridge-demo.html`；独立工作台 `.worldmap.json` / `BaseMapDocument` 双向文件兼容、属性抽屉 0 费用 AI 地理简报、320px 极窄屏与 `.wm-*` 兼容优化及权威文档同步 | `runtime-esm-builder` & `studio-bridge-ui-builder` | 类型、边界 Lint、全量单测、离线 ESM 零 React 验证、卫生扫描与真机浏览器验收全绿 |

## 2. 跨模块唯一对接契约（Stage 2B 并发约束）

为防止 4 名并发工蜂互相猜测数据结构，以下文件在 M1 冻结为跨层唯一真相源：
1. `src/schema/types.ts`：`MapDocumentV1`、`WorldMutation`、`WorldTimeline`、`TimelineSnapshot`、`WorldEventLogEntry`、`TransientOverlayPin`、`LayerId`、`ThemeId`、`ContinentTemplate`、`BiomeId`、`SettlementStatus`、`RouteKind`、`RouteStatus`。
2. `src/schema/engine-contract.ts`：`MeshData`、`RenderScene`、`RenderedCoastline`、`RenderedRiver`、`RenderedBiomeCell`、`RenderedRealm`、`RenderedFeatureSymbol`、`RenderedLabel`、`WorldEngineAPI`、`ThemeTokens`、`ViewportTransform`、`HitTestResult`、`ExportPngOptions`、`ExportSvgOptions`、`ExportGeoJsonOptions`、`StorageAdapter`、`AssetAdapter`、`ProtocolMessage`。

## 3. 离线质量门禁（每次提交必过）

```bash
npm run check
```

对应 5 项硬门禁：
1. **Typecheck**：`tsc --noEmit`（strict 模式零报错）。
2. **Lint & Boundary**：`eslint .`（强制校验核心纯 TS 层零 React / UI 导入，全仓严禁调用原生 `alert()` / `confirm()` / `prompt()`）。
3. **Unit Tests**：`vitest run`（Schema 校验、原型链清洗、SemVer 门禁、扩展透传、GeoJSON RFC 7946、引擎确定性与活地图演进、SVG 分层、协议安全）。
4. **Open-Source Hygiene**：`node scripts/check-hygiene.mjs`（零本机绝对路径、零真实私网 IP、零密钥前缀）。
5. **Production Build**：`vite build`（纯静态产物正常生成）。

## 4. 真实浏览器验收清单（M6 不可替代项）

1. **首屏与画布操控**：开箱即见完整默认羊皮纸地图；桌面光标居中滚轮缩放、拖拽平移、`Tab` 全隐藏面板、极值缩放保护与复位全图顺滑无抖动；Canvas 底图与 SVG 覆盖层高 DPR 下 0 错位。
2. **确定性与域分离**：同 Seed + 参数跨刷新完全一致；调整国家数/城镇密度时海岸线不漂移。
3. **活地图闭环**：地形刷抬升/下沉重算海岸线与河流；新建铁路并切换 `building -> active -> disrupted`；切换城市状态（繁荣/受损/废墟）与划转领土；保存章节快照并一键切回初版再切回新章节；动态临时棋子移动不污染文档脏状态。
4. **编辑-导出-重载无损闭环**：组合编辑 + 撤销/重做 → 导出 `.wms.json` → 刷新清空 → 导入还原，全部实体、增量、时间线与未知 `extensions` 100% 一致。
5. **坏文件安全恢复**：导入残缺 JSON、原型链污染样本与 `schemaVersion: "2.0.0"` 高版本文件，提示清晰中文错误且不清空当前画布，控制台零未捕获异常。
6. **多格式真实导出**：下载 2x PNG（无 UI 选框残留、清晰完整）；新标签页打开导出 SVG（核对 10 个 `<g id="layer-...">` 分层）；验证 GeoJSON 符合 RFC 7946。
7. **跨网页 iframe 联动**：真实打开 `examples/embed-host-demo.html`，验证 `?mode=embed` 极简视图、宿主加载地图、下发 `world:mutate`（修铁路/改城态/划领土）、下发 `overlay:setPins` 移动队伍、切换章节快照、点击地图回传事件与非法 `origin` 拦截。
8. **多端响应式与 3 主题**：在 `1440×900`、`1280×720`、`390×844` 与 `320×568` 极窄屏视口实测 3 套主题（羊皮纸/现代地图册/深色战术），顶栏、工具岛与移动端底部抽屉零横向溢出、触控顺手、控制台零 Error。
9. **WorldLoom / SillyTavern 双向桥接闭环**：实测 `examples/worldloom-bridge-demo.html` 与 `dist/world-map-runtime.mjs`，验证 60 FPS 时间轴铁轨延伸与地形回滚、盲玩防剧透 0 泄露、`describeLocationAtTick` 本地简报、待落点绑定与 `onProposeDelta` 回推、`destroy()` 卸载释放，以及工作台 `.worldmap.json` / `BaseMapDocument` 双向导入导出。
