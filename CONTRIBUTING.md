# Contributing to World Map Studio

感谢你对 **World Map Studio** 的关注！本文说明开发规范、架构红线与提交前必跑检查。

## 架构分层红线（必须遵守）

本项目严格执行 **「核心层 100% 纯 TypeScript、零 React 依赖」**：

| 目录 | 定位 | 依赖约束 |
| :--- | :--- | :--- |
| `src/schema/` | 文档契约、Zod 校验、迁移、GeoJSON 导出 | 零 React、零 DOM/浏览器全局对象 |
| `src/engine/` | 确定性 PRNG、Voronoi 生成管线、活地图演进与命中 | 零 React、零 DOM/浏览器全局对象 |
| `src/themes/` | 视觉主题 Token 定义 | 零 React |
| `src/renderer/` | Canvas 2D / SVG 覆盖层渲染与 PNG/SVG 导出 | 零 React |
| `src/integration/` | URL 模式、`postMessage` 双向协议与 Embed Client | 零 React |
| `src/adapters/` | `StorageAdapter` / `AssetAdapter` 及浏览器默认实现 | 零 React |
| `src/state/` | 引擎到 UI 状态桥、撤销重做栈 | 可轻量桥接 React |
| `src/ui/` | 工作台 HUD、面板、抽屉与弹窗 | React + Tailwind CSS |

`eslint.config.js` 会自动拦截核心层对 `react`、`react-dom`、`lucide-react` 与 `src/ui` 的导入。

## 开发环境与验证命令

```bash
npm install
npm run dev       # 启动本地开发服务器
npm run check     # 一次运行全部门禁：typecheck + lint + test + hygiene + build
```

也可以分步执行：

```bash
npm run typecheck # TypeScript strict 类型检查
npm run lint      # ESLint 与架构边界检查
npm test          # Vitest 离线单元测试
npm run hygiene   # 开源卫生扫描（拦截绝对路径、私网 IP、密钥）
npm run build     # 生产构建验证
```

## 开源卫生要求

1. **严禁提交**本机绝对路径、个人服务器 IP、私密域名、API Key、Token 或任何 `.env` 私有配置。
2. **严禁引入**外部被墙 CDN 字体或未经声明的远程运行时依赖，确保离线/静态托管即可正常使用。
3. 所有公开 Schema 变更必须同步更新 `src/schema/`、`schemas/map-document.v1.schema.json`、`docs/SCHEMA.md` 与 `tests/schema/`，并遵循 SemVer 兼容规则。
4. 涉及前端交互、画布渲染、导出或响应式布局的改动，除通过 `npm run check` 外，请在 PR 描述中列出已在真实浏览器验证过的场景及未验证项。

## 开源协议

提交至本仓库的贡献默认遵循 [MIT License](./LICENSE)。
