# DetExamer 项目约定

## 图标规范（必须遵守）

- 项目内所有图标一律使用 **Microsoft Fluent UI System Icons**，通过 `@fluentui/react-icons` 引入；禁止自绘 SVG 图标、禁止使用 emoji、字符符号（如 `✓`、`×`、`←`、`→`、`↑`、`✎`、`📝`）充当图标。
- 所有图标的语义映射集中在 `web/src/icons.tsx`：新增图标时在该文件引入对应的 Fluent 图标组件并导出 `IconXxx`（默认 `18×18`，可传 `width`/`height`/`className` 覆盖），页面与组件只从 `web/src/icons.tsx` 引用，不要在各页面直接写裸 SVG。
- 需要图标时优先使用 `*24Regular`（线性风格）；只有明确的完成/选中状态可使用 `Checkmark16Filled` 等 Filled 变体。
- 非图标类 SVG（如 `components/Wallpaper.tsx` 的背景装饰、`Practice.tsx` 的手写批注画布 `annot-layer`）不属于图标，可保留。
- 由服务端注入到外部页面（如 `server/src/blora-web.ts` 注入 Blora Agent 的「返回 DetExam」按钮）的图标，也必须内联使用 Fluent 图标的 SVG path，不得用字符箭头。

## Blora Agent 标识

- Blora Agent 在 UI 中的头像/标识一律使用 Blora 品牌头像图片（`web/public/brand/avatar.jpg`，通过 `web/src/components/BloraAvatar.tsx` 的 `BloraAvatar` / `BloraMark` 使用），不要用 Fluent 图标或其他 sparkle 图标代替。

## 项目结构

- `server/`：Fastify + TypeScript + better-sqlite3，本地优先 API（端口 `4173`），`server/src/blora-web.ts` 代理 Blora Agent Web 并注入 CrewRouter 供应商与返回按钮。
- `web/`：React 19 + Vite + TypeScript，设计系统样式在 `web/src/styles.css`（`@layer tokens, base, components, pages`）。
- 构建：`npm run build`（先 web 后 server）；类型检查：`npx tsc --noEmit -p server/tsconfig.json`、`npx tsc --noEmit -p web/tsconfig.json`。

## 其他约定

- 用户显示名与头像以 CrewRouter 账号为准（`users.display_name` / `avatar_url` 由 CrewRouter identity 同步），头像优先渲染图片，失败时回退为首字母。
- Blora Agent 通过 DetExam 的代理暴露（`18788`），代理需把 `Origin` / `Referer` 改写为回环地址，否则 Blora 的同源校验会返回 `forbidden`。
- 模型名称来自 CrewRouter console API（`console:read` 权限），`gateway/v1/models` 只有不透明 ID。
- DetExam 工具集集中在 `server/src/detexam-tools.ts`：SDK 内置 Agent 作为宿主工具直接调用；原生 Blora Web 通过 DetExam 的 `/mcp` 端点（`server/src/mcp.ts`）使用同一套工具，`BloraWebManager` 会把带 Bearer token 的 MCP 配置写入 `data/blora-workspace/.blora/mcp.json`。新增 DetExam 能力时只需在该文件登记工具，两套 Agent 同时生效。
