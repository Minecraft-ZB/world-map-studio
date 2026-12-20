# 架空地图生成器（world-map-studio）进度与交接

> 唯一进度账本 · 最后更新：2026-12-21

## 当前阶段
- **状态**：**Phase 4（重叠融合 + 一键全自动 AI 识图）+ 接口拉模热修 + 超大 14K 防 `HTTP 413` JPEG 字节门禁与 `2×2` 原像素自动细分热修**全部完成，通过 `npm run check`（14 套件 / 142 项单测全绿、`src/bridge/` 与 `package.json` 严守 0 改动），待用户用真实 14K 原图与真实公网接口亲手复测确认（`driver-accepted`）
- **仓库根目录**：`./`（独立静态 Web 应用、纯 TS 核心层与独立离线 ESM 运行时，MIT 开源协议）

## 已拍板的核心决定
1. **地图模型与 4 套主力画风**：支持程序化大世界、空白海洋手绘与 70MB+ 超高清图片底图三轨创作，默认逻辑坐标系 `1600 × 1000`；内置 4 套全 Token 驱动主题（`parchment-fantasy` 精品手绘奇幻图册、`modern-atlas` 策略游戏大地图/现代地形图册、`dark-tactical` 深色发光战术沙盘、`tracing-overlay` 透明描图轻风格），零外部字体 CDN 依赖。
2. **几何布尔融合与零破洞渲染（Phase 4）**：
   - 新增纯 TS 零 React 零 DOM 的局部紧包围盒栅格布尔引擎 `src/engine/polygonBoolean.ts`（`mergeRealmPolygons` / `subtractRealmOverlap` / `signedRingArea` / `normalizePolygonWinding` / `normalizeMultiPolygonWinding`）；
   - 同势力多次魔棒/多边形重叠追加自动执行 **Union 并集融合**，生成单一干净 CW 外环（及真实 CCW 内孔），彻底消除重叠挖洞与内部交叉乱线；互不相交的飞地零损耗保留精确顶点；
   - 跨势力圈地默认开启 **「自动扣重叠」**（`RealmAddPolygonMutation.subtractOthers`，默认 `true`），自动对其他未锁定自定义多边形势力执行 **Difference 差集**，实现严丝合缝的相邻国界并支持单步 `Ctrl+Z` 完整还原当前与邻国；
   - Canvas（`canvasRenderer.ts`）、SVG 导出（`exportSvg.ts`）与 WorldLoom 运行时（`runtimeRenderer.ts`）全部归一化外环 CW / 孔洞 CCW 并统一切换为 **`'nonzero'` / `fill-rule="nonzero"`**（全渲染层 0 处 `evenodd`），形成旧存档零破洞双重保险。
3. **纯浏览器 BYOK 一键全自动 AI 识图流水线（Phase 4）**：
   - 新增纯 TS `src/adapters/aiVisionClient.ts`：支持 **OpenAI 兼容接口**（任意 Base URL + Bearer Key + 模型名）与 **Google Gemini 原生接口**（仅经 `x-goog-api-key` 请求头传 Key，绝不暴露于 URL query）；
   - **严格密钥卫生**：API Key / Base URL 仅保存于本机浏览器 `localStorage`（`wms.byok.aiVisionConfig.v1`），提供显示/隐藏与一键清除 Key，**绝不写入 `MapDocumentV1`、`BaseMapDocument`、`.worldmap.zip`、`eventLog` 或控制台日志**；
   - 提供一键 **「测试连通」**（返回延迟毫秒与大白话报错翻译，准确区分 `401/403`、限流 `429`、模型不支持看图、浏览器 `CORS` 拦截与网络超时）、**世界书 `.json`/`.txt` 自动抽地名**（兼容 SillyTavern 世界书 `entries` 对象/数组并自动过滤 `[系统]`/规则/状态栏等中文非地名条目）；
   - **极简「拖图 → 点两下全自动」体验**：导图后在底图面板与画布顶部轻提示条突出 **「✨ AI 全自动识图」**；弹窗默认展示一键全自动主界面（极速宏观模式 vs 先宏观再 1:1 无损网格 2～3 路并发精读模式，原 3 步手动导出/粘贴收纳进底部折叠区 0 倒退）；运行中自动收起弹窗，顶部悬停实时进度浮条让用户看着势力/城镇/路线一块块长出来，支持随时 **「停止并保留已识别成果」**，全部或中途成果合并为单一 `Ctrl+Z` 可撤销检查点。
4. **底图二次创作、无限地图树、纵向立体层与 WorldLoom 双向桥接**：
   - 真多线程 Web Worker 切片池（`tileSlice.worker.ts` 弹性 2～6 线程）+ IndexedDB v2 三表批量写盘（`putBlobsBatch`）+ 第 1 秒内存原图 1:1 锐利直绘 + 零依赖 `.worldmap.zip` 破 20MB 归档；
   - 无限按需懒生成递归地图树（`AtlasManifest` / 四边路口锚点 / 可插拔 `MapGeneratorPlugin` 注册表）、纵向 `ZLayer` 电梯条与 5 档连续海深/洋葱皮透视、`blank-ocean` 分形锯齿画笔、时代预设与机场/高空航线；
   - 严守 `src/bridge/` 公开契约 0 字节改动、不透明 ID、盲玩防剧透铁律（`spoilers: false`）与 0 费用本地 AI 地理简报，无框架离线 ESM 运行时 `dist/world-map-runtime.mjs` 0 React 符号。
5. **技术栈与开源红线**：`Vite + TypeScript (strict) + React + Tailwind CSS (v4)`；零新增第三方依赖（`package.json` 0 改动）；核心 8 层（`schema / engine / bridge / runtime / renderer / themes / integration / adapters` + `src/sdk.ts`）100% 纯 TS 零 React；全仓严禁原生 `alert()` / `confirm()` / `prompt()`、硬编码密钥、外部 CDN、本机绝对路径与私网 IP。

## 里程碑进度
- [x] Stage 1–3：架构定案、纯 TS 核心引擎与独立活地图工作台、WorldLoom 四层时序契约与无框架 60FPS 离线运行包
- [x] Phase 1–2 + AVIF/14K 热修：活地图导演台、3 档 LOD、IndexedDB v2 二进制池 + `.worldmap.zip` + 512px 金字塔、无限地图树与四边路口锚点、纵向立体层与海深洋葱皮、`tracing-overlay`、`blank-ocean`、现代时代预设 + 机场/航线、AVIF 全链路与 16x 动态缩放
- [x] Phase 3：Web Worker 并发切片池 + 单事务批量写盘 + 第 1 秒原图 1:1 直绘、干净画布导图、全画布势力画笔/多边形套索/本地魔棒吸色、免配 Key AI 1:1 无损分块坐标尺导出与增量去重落位
- [x] **Phase 4（魔棒/多边形重叠融合修复 + 一键全自动 AI 识图升级）全部 2 项交付**：
  1. **根治重叠破洞与乱线 Bug**：新建 `src/engine/polygonBoolean.ts` 纯内存紧包围盒掩膜布尔引擎（同势力并集融合 + 跨势力默认 `subtractOthers: true` 差集扣重叠 + 飞地零损耗 + CW/CCW 绕向归一化），并在 `ToolDock.tsx` 补齐「自动扣重叠」开关；`canvasRenderer.ts` / `exportSvg.ts` / `runtimeRenderer.ts` 全部切换为 `'nonzero'` 渲染（0 处残留 `evenodd`）。
  2. **纯浏览器 BYOK 一键全自动 AI 识图**：新建 `src/adapters/aiVisionClient.ts` 支持 OpenAI 兼容与 Gemini 原生直连、仅存 `localStorage` 独立 Key、一键测试连通与大白话报错、SillyTavern 世界书 `.json`/`.txt` 自动抽地名过滤系统条目、宏观 + 1:1 无损分块 2～3 路并发重试与 `AbortSignal` 取消；重构 `AiExtractModal.tsx`、`LeftPanel.tsx`、`MapViewport.tsx`、`useMapStudio.ts` 为两步直达全自动主界面、顶部实时流式进度浮条、「停止并保留」、底部折叠手动模式及单步 `Ctrl+Z` 统一撤销检查点。
- [x] **AI 接口配置极简体验热修（拉取模型列表 + 模糊搜索 + 本地多方案切换）**：
  1. `src/adapters/aiVisionClient.ts` 新增 `fetchAiVisionModels` / `buildAiVisionModelsRequest` / `parseAiVisionModelsResponse`（支持 OpenAI 兼容 `GET {baseUrl}/models` 解析 `data[]` 与中转 `models[]`、支持 Gemini 原生 `GET {baseUrl}/models` 仅走 `x-goog-api-key` 请求头绝不进 URL query、自动剥离 `models/` 前缀并优先过滤 `generateContent` 模型，拉取失败返回非阻塞大白话提示）及独立 `localStorage` 多方案存取（`AI_VISION_PROFILES_STORAGE_KEY`，绝不写入地图文件）。
  2. `src/ui/AiExtractModal.tsx` 移除过时硬编码模型快捷标签，升级为「可搜索下拉/手填模型框 + `拉取模型列表`」（支持多关键词实时模糊筛选，适配百级模型中转站，随时支持手填任意模型 ID），并新增「常用方案」一行式保存/一键切换/删除工具条（纯内联表单、零原生弹窗）。
- [x] **14K 直连防 `HTTP 413` 字节门禁与 `2×2` 原像素细分热修**：
  1. `src/adapters/aiMapExtract.ts`：`renderRuledReferenceImage` 新增可选 `{ mimeType, quality, maxBytes }` 编码选项（手动下载仍默认无损 `image/png`；自动直连 AI 改用 `image/jpeg` 初始质量 `0.92` + `4.5 MiB` 安全字节上限，超限时自动按 `0.92 → 0.86 → 0.80 → 0.72` 降质量而**保持 1:1 原始像素零缩图**；仅宏观总图在 `0.72` 仍超限时允许适度下调边长）；新增 `splitCropRectInto2x2SubChunks` 保持重叠边与精确全局坐标尺。
  2. `src/adapters/aiVisionClient.ts`：新增 `payload_too_large` 错误分类（识别 `HTTP 413` / `file_too_large` / `exceeds inline limit`）；单张上传超 `5 MiB` 且遇 `Failed to fetch` 时补充网关 413 无 CORS 头诊断提示；当 1:1 分块编码到 `0.72` 仍超 `4.5 MiB`、或遇 `HTTP 413` / 超 5 MiB 网关断连时，自动拆分为 `2×2` 更小的 1:1 原像素子块重试（最大深度严格限 1 层防无限细分）。
- [ ] 用户试用验收（`driver-accepted`）：等待用户用自己的视觉 AI API Key 与真实高清原图亲手试玩并确认收口

## 实测证据汇总

### 1. 自动化质量门禁（`npm run check`）
- `git diff -- src/bridge`：**严格 0 字节改动**（100% 向后兼容 WorldLoom 现有公开契约）
- `git diff -- package.json`：**严格 0 字节改动**（零新增第三方依赖）
- `npm run typecheck`（`tsc --noEmit`）：通过（0 errors）
- `npm run lint`（`eslint .`）：通过（0 errors, 0 warnings；核心 8 层零 React 导入与全仓禁用原生弹窗均受检）
- `npm test`（`vitest run`）：**14 个测试文件 / 142 项单测 142/142 全绿**（在 139 项基线上新增 3 项 413/JPEG/2×2 细分热修用例：手动 PNG 不变 + 直连 JPEG `0.92→0.86→0.80→0.72` 质量阶梯与 1:1 零缩图/宏观降边、`HTTP 413` 与 `file_too_large` 精准分类及 `>5 MiB` `Failed to fetch` 提示、以及发送前超 `4.5 MiB` 与服务端 `HTTP 413` 触发 `2×2` 1:1 原像素自动细分 + 最大深度 1 防无限递归）
- `npm run hygiene`（`node scripts/check-hygiene.mjs`）：通过（128 files / 0 违规）
- `npm run build` + `build:runtime`：通过，完整产出 `dist/index.html`、`dist/assets/tileSlice.worker-*.js`、`dist/world-map-runtime.mjs`（0 React 符号）、`dist/world-map-runtime.css`、`dist/examples/worldloom-bridge-demo.html`、`dist/examples/embed-host-demo.html`。

### 2. 真实浏览器端到端验收（`vite preview`，Parts A / B / C 全通，0 console errors / 0 page errors）
- **Part A · 重叠融合与跨国扣重叠（`test_phase4_colored_map.png`）**：
  - 同势力连续魔棒点击红色大区 + 重叠紫色桥区 + 多边形套索大幅重叠覆盖后，实测融合为单一干净外轮廓，**0 透明破洞、0 内部交叉乱线、锐利直角保留完好**；
  - 跨势力开启默认「自动扣重叠」后，新势力干净切走邻国被覆盖边缘无双层叠色，按 1 次 `撤销 (Ctrl+Z)` 同步移除新势力并还原邻国被切边缘。
- **Part B · 两步直达全自动 AI 识图（本地回环 OpenAI 兼容 Mock 服务真 `fetch` 实测）**：
  - 导入底图后提示条避让顶部 `已导入高清底图` 引导条无遮挡；点顶部 `✨ AI 全自动识图` 直达全自动主界面，手动导出/粘贴默认折叠在底部且展开可用；
  - 填写接口配置点「测试连通」返回绿色 `连通成功（20 ms）`，刷新页面自动折叠回显已存配置，导出 `.worldmap.json`（`85,170` 字节）核验 0 密钥泄露；
  - 上传真实 SillyTavern 世界书样本 `test_worldbook.json` 精准提取 6 个地名并过滤掉 `系统：角色状态栏` 与 `写作规则与文风提示词`；
  - 启动「高清全细节模式（1 宏观 + 2 块 1:1 无损分块）」后弹窗自动收起露出画布，顶部实时进度浮条正常显示进度/计数/`展开详情`/`停止并保留`，3 步全部跑通并实时完成跨分块势力融合与城镇去重；按 1 次 `撤销 (Ctrl+Z)` 一次性撤空全部 3 步成果、按 1 次 `重做 (Ctrl+Y)` 完整恢复；再次启动并中途点击 `停止并保留` 正常中止并保留已有实体。
- **Part C · WorldLoom 联调演示页 0 回归**：
  - `/examples/worldloom-bridge-demo.html` HTTP 200 且 0 报错，深色大陆清晰，拖动时间轴 `Layer 0` 底图重建恒定为 `1`、`onTimeCursorChange` 恒定为 `0`，防剧透开关正常。
- **AI 接口配置体验热修实测（本地临时 Mock `/models` 接口，6/6 通过，0 console errors）**：
  - 确认 4 枚旧硬编码模型快捷标签已完全移除；OpenAI 兼容点击 `拉取模型列表` 拉回 12 个模型（`已拉取 12 个`），输入 `claude` 实时筛选为 `匹配 2 / 12 个模型`，点选 `claude-sonnet-4-5` 并点 `测试连通` 绿灯通过（`31–48 ms`）；
  - Gemini 原生点击 `拉取模型列表` 经 `x-goog-api-key` 请求头（核验 URL 无 `?key=`）拉回 3 个支持 `generateContent` 的模型（自动剔除 `text-embedding-004` 并去掉 `models/` 前缀），选中 `gemini-3-pro-preview` 测通绿灯（`57 ms`）；
  - 实测保存两套「常用方案」（`我的中转站`、`Gemini 测试方案`）、下拉一键切换回原协议/地址/模型、以及删除方案均正常（测完已关闭临时 Mock 服务）。

### 3. 未测项与明确边界（Coverage Gaps）
- 真实浏览器中的全自动 AI 识图是连接临时本地回环 OpenAI 兼容 Mock 服务完成真 `fetch` 实测（验证了连通测试、世界书、实时浮条、3 步并发、去重融合、单步撤销与中途停止，测完已关闭该临时服务）；**真实公网 OpenAI / 中转站 / Google Gemini 原生端点的实盘识图准确度、实际跨域 CORS 放行情况与耗时**需由用户填入自己的 API Key 亲手实测验证（Gemini 请求头 `x-goog-api-key`、`inline_data` 与错误分类已由离线单测覆盖）。
- 浏览器测试期间临时 Mock 服务对 R1C1/R1C2 分块返回了与宏观相同的重合结构（重点验证了浏览器端跨块势力并集融合与城镇去重），跨分块返回完全不同新城镇并合入多国版图的全链路去重合并已由离线单测 `tests/adapters/phase4-ai-vision-auto.test.ts` 完整覆盖。
- 尚未执行 `git push` 或公网部署；尚未获得用户本人确认（`driver-accepted` 仍为未勾选项）。

## 下一道门（Next Gate）
- **当前停止点**：等待用户打开本地预览（`/` 与 `/examples/worldloom-bridge-demo.html`），亲手实测魔棒/多边形重叠融合与填入自己视觉 AI Key 后的一键全自动识图效果，并确认 `driver-accepted` 或提出微调意见。
- **约束**：在收到用户明确试用确认或新需求指令前，不推进后续规划，不执行 `git push` 或公网部署。
