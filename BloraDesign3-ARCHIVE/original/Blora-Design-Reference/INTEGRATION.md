# 设计交接与回迁合同 v1

## 为什么能对应回去

样板直接复制当前项目的 CSS 和已选应用图标，保留产品窗口、应用、菜单、弹窗与通知 class；场景布局和数据是脱离后台的代表性样本，**不是整个 Vue 组件 DOM / 状态机的完整快照**。`SOURCE-MAP.json` 记录基准 commit、实际未提交源码哈希与素材来源，不能只用 commit 判断基线版本。

加载顺序：真实样式 `baseline.css` → 展示布局 `lab.css` → **`theme-overrides.css`** → **`component-overrides.css`**。覆盖文件使用原生 CSS，无构建、框架或网络依赖。

回迁时不要复制 `baseline.css` 覆盖主项目；只迁移明确修改的变量 / 规则，结合源哈希审阅后续代码差异。样板初始两个覆盖文件为空，便于看清设计师的全部新增修改。

## 属性与颜色合同

| 属性 | 值 | 保持的职责 |
| --- | --- | --- |
| `data-theme` | light / dark | 明暗；深色专用应用图标 |
| `data-translucency` | on / off | 仅通透材质，不改明暗、配色、壁纸与图标 |
| `data-palette` | ice / mineral / sand / sage / iris / rose | 六种主题配色 |
| `data-reduce-motion` | true / false | 关闭非必要运动；还要遵守系统 prefers-reduced-motion |

不要使用 `.lab-*` 的预览控制属性代替产品偏好。不要把玻璃开启写成 `--primary` 改色。

## 语义变量 → 实际文件

以下路径相对于 Blora 项目根目录。

| 要修改什么 | 优先变量 | 实际归属 |
| --- | --- | --- |
| 配色 / 前景 / 辅助文字 | `--primary`, `--on-primary`, `--primary-container`, `--on-primary-container`, `--on-surface`, `--on-surface-variant` | `web/src/theme.css`；`web/src/appearance/ice.css`、`color-palettes.css`、`dark-surfaces.css` |
| 正文 / 内面板 / 表单 | `--work-surface`, `--work-panel`, `--work-control`, `--work-border`, `--work-text`, `--work-muted` | `web/src/appearance/workbench.css`（在 `.app-view .application` 内覆盖常规 surface 变量） |
| 顶栏 / 窗框 / 菜单玻璃 | `--glass-face`, `--glass-window`, `--glass-menu`, `--glass-sidebar` | `ice.css`、`dark-surfaces.css`；实际渲染 `material-cache.ts`、`cached-material.css` |
| 玻璃亮边 / 内反射 | `--glass-edge`, `--glass-reflection` | `ice.css`、`dark-surfaces.css` |
| 深色轮廓 | `--dark-shell-edge`, `--dark-window-edge`, `--dark-window-edge-focus`, `--dark-control-edge` | `dark-surfaces.css`；不要直接用 on-surface 给整个窗口画亮边 |
| 窗口 / 菜单阴影 | `--window-shadow`, `--window-shadow-focus`, `--menu-shadow` | 上述主题 CSS；窗口由 `shadow-cache.ts`、`cached-material.css` 缓存绘制 |
| Dock | `--dock-surface`, `--dock-edge`, `--dock-backdrop-filter`, `--dock-shadow` | `ice.css`、`dark-surfaces.css`；`dock-cache.ts` / `desktop/DockSurface.vue` |
| 基础圆角 / 运动 | `--shape-xs/sm/md/lg/xl/full`, `--motion-fast`, `--motion-standard`, `--motion-easing` | `theme.css`、`workbench.css`；部分具体组件仍有局部圆角 / 时长，需要一并审阅 |
| 状态 / 焦点 | `--success`, `--success-container`, `--warning`, `--warning-container`, `--error`, `--error-container`, `--focus-ring`, `--state-hover`, `--state-pressed` | 主题与配色 CSS；相应控件 CSS |

**注意作用域**：直接改 `:root --surface` 不会覆盖密集正文局部的 `--work-surface`；两个层级各自控制。通透关闭时不要留 `background:transparent` 或不可读的浮层。

## 组件 → 实际入口

| 样板中的产品 class / 角色 | 实际入口 |
| --- | --- |
| `.topbar`, `.workspace-switch`, `.workspace-menu` | `web/src/desktop/DesktopBar.vue`、`Desktop.vue`、`style.css` |
| `.app-window`, `.window-titlebar`, `.view-tabs`, `.view-tab` | `web/src/desktop/WindowFrame.vue`、`style.css` |
| `.launcher`, `.dock-item`, `.dock-backdrop` | `web/src/desktop/Desktop.vue`、`DockSurface.vue`、`style.css` |
| `.resource-sidebar`, `.resource-main`, 列表 / 筛选 | `web/src/apps/InstancesApp.vue`、`FilesApp.vue`、`applications.css` |
| `.styled-select-trigger`, `.styled-select-popover`, `.styled-select-option` | `web/src/app-host/StyledSelect.vue`、`style.css`、`workbench.css`；实际菜单 Teleport 到 body，不能依赖父窗口选择器 |
| `.context-menu` | `FilesApp.vue` / 桌面宿主、`style.css`；按真实选中项、节点权限与文件操作状态绑定行为 |
| `.window-dialog-layer`, `.window-dialog` | `web/src/app-host/WindowDialog.vue`；实际有窗口内与全局层级，要分别验证 |
| `.toast-stack`, `.app-toast`, `.toast-symbol` | `web/src/app-host/ToastHost.vue`、`services/toasts.ts`；实际全局 Teleport 到 body，保持遮挡和时效规则 |
| 设置 / 表单 | `web/src/apps/SettingsApp.vue`、`applications.css`、`workbench.css` |
| 深浅图标 | `web/src/app-host/selected-icons.ts`；浅色 `h04-spectrum-silver`，深色 `h04-spectrum-night-clear-forms`；不使用 CSS 降亮替代 |

样板的简化 `lab-grid-row` / `lab-file-row` 不是产品完整列表选择器；若改行密度与排版，需把具体间距迁到真实列表类。不能通过复制 lab.js 代替 Vue 行为、权限或任务逻辑。

## 必须处理的两个适配边界

### 1. 玻璃与阴影的实际渲染方式

样板用浏览器原生 backdrop-filter，方便设计师离线调整。实际产品为降低输入延迟，使用**只预模糊壁纸的材质图集**和**独立阴影缓存**，不会实时模糊后方终端、文字或编辑器。

- `--glass-face/window/menu` 颜色和透明度被 `material-cache.ts` 实际读取，可以按相同变量迁移。
- 实际窗口 blur 基准在 `material-cache.ts`（当前浅色24px、深色20px）与 fallback CSS 中共同定义。设计师若改 blur / saturate，回迁时必须同步光学计算、缓存与 fallback，不能只加一行 CSS 假称一致。
- 不迁移“让后方活动窗口内容也被实时模糊”的效果，除非重新评估性能。叠窗样板只用来确定层次和边缘，不承诺该视觉细节一比一。
- 需要新增材质角色 / 高光层或变更阴影形式时，更新缓存生成与几何裁切，不关闭现有优化直接回退大型实时滤镜。
- 改 `.app-window` CSS box-shadow / 背景不一定影响产品中已经缓存的实际图层，应优先改语义变量。`cached-material.css` 的缓存规则未放入此离线样板，因为离线没有运行对应引擎。

### 2. 真实编辑器与终端

产品编辑器是独立 iframe 中的真实 VS Code workbench（`web/workbench`、`web/src/apps/VSCodeEditor.vue`），不继承父页面 CSS；终端是 xterm canvas（`web/src/services/terminals.ts`、`InstanceConsole.vue`）。样板终端只提供可读密度和 ANSI 对比样本，不连接 Shell，不仿造 IDE。

宿主窗框 / 标签 / 工具栏可按本样板迁移。编辑器内部颜色要通过真实工作台主题接口映射；终端颜色需要同步到 xterm theme 并重新验证实际 ANSI、选区、光标、宽字符。不能把 `.lab-terminal-*` 直接复制到 xterm 后宣称已适配。若设计稿要动这些内部界面，请附对应主题色 JSON / 明确色表，再在真实产品验收。

## 收到修改后的迁移步骤

1. 对比两份覆盖 CSS、结构变更与 `SOURCE-MAP.json` 的来源哈希，分离外观规则和仅用于展示的结构。
2. 先新增 `web/src/appearance/designer-overrides.css` 并在 `web/src/main.ts` 最后导入用于集成审阅，避免在多处旧 CSS 盲目覆盖。通过后再整理回正式 token / 组件文件；本轮尚未给产品加此导入。
3. 将玻璃 / 阴影变更同步到缓存和 fallback，编辑器 / 终端走独立主题映射。
4. 真实产品验证六配色 × 深浅色 × 材质 = 24组合，覆盖两层窗口、Dock、launcher、body Teleport 菜单、窗口内 / 全局弹窗、toast、VS Code 和实际终端。
5. 验证窗口拖动 / resize / 遮挡 / Tab / Esc / 权限禁用 / 长文本 / 缩放 / 刷新恢复 / 减少动态效果；不修改持久恢复、权限或进程生命周期。
6. 对有日志流 / 大编辑器的场景复核输入与拖动反馈，避免以新大面积 blur / 发光换取视觉后退化到此前的秒级延迟。再提供真实深浅截图给用户确认。

这个包提供“有源码、有映射、能复现”的交接基础，不是任意 HTML 设计都可无损自动应用的转换器。
