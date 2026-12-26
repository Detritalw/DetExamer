# DetExamer — Agent 指南

## 图标规范（强制）

- 所有图标必须使用 **Microsoft Fluent UI System Icons**（`@fluentui/react-icons`）。
- 不要手写 SVG 图标，不要用 emoji 或 Unicode 字符（`✓` `×` `←` `→` `↑` `✎` `📝` 等）当图标。
- 图标统一在 `web/src/icons.tsx` 中引入并导出（如 `IconHome`、`IconBell`），组件/页面从该文件引用；新增图标请补充对应的 Fluent 组件映射，名称风格为 `Icon<SemanticName>`。
- 风格优先 `24Regular`；完成/选中状态可用 `Checkmark16Filled` 等 Filled 图标。
- 背景装饰 SVG（`Wallpaper.tsx`）与手写批注画布（`practice.tsx` 的 `annot-layer`）不是图标，可保留。
- 服务端注入外部页面（`server/src/blora-web.ts` 的返回按钮）也必须使用 Fluent 图标的内联 SVG path。

## Blora Agent 标识

- Blora Agent 在 UI 中的头像/标识一律使用 Blora 品牌头像图片（`web/public/brand/avatar.jpg`，通过 `web/src/components/BloraAvatar.tsx` 的 `BloraAvatar` / `BloraMark` 使用），不要用 Fluent 图标或其他 sparkle 图标代替。

## 开发提示

- `server/`：Fastify + better-sqlite3；`web/`：React 19 + Vite。
- 改完运行：`npm run build`，以及 `npx tsc --noEmit -p server/tsconfig.json` / `-p web/tsconfig.json`。
- 用户名字和头像以 CrewRouter 账号为准；Blora Agent 通过 DetExam 代理（端口 18788）并由代理改写 Origin/Referer 以通过同源校验。
