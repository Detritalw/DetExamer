# DetExam 项目规划

> 本地优先的做题工作台：导入试卷 → 校对入库 → 做题（可批注、可问、不直接给答案）→ 提交后解析与追问 → 自动分析学情并生成计划。
> AI 能力来自 Blora Agent（`@bloret-crew/blora-agent-sdk`），模型调用走 CrewRouter 账号登录后的网关。数据保存在本机。

## 已确认的决定

- **产品形态**：本地 Web 应用（Node 后端 + 浏览器访问 localhost），后续可套 Tauri/Electron 壳。
- **后端**：Node.js（22）+ TypeScript + Fastify。
- **前端**：React + TypeScript + Vite（见下方选型比较）。
- **界面形态**：单窗口工作台 + 晶液材质，不做多窗口桌面/Dock。
- **试卷范围**：PDF（文字版 + 扫描版）、手机照片（图片）、Word / Markdown / 文本；题型覆盖客观题（单选/多选/判断）、填空、主观题（解答/论述）。
- **账号系统**：本地账号 + 会话，首次使用创建本机主账号；本地数据按账号隔离。
- **AI 调用**：登录 CrewRouter 账号（OAuth 2.0 授权码 + PKCE），通过 CrewRouter 网关调用模型；不需要用户手填 API Key。
- **通知系统**：应用内通知中心 + 实时提醒 + 浏览器通知，覆盖导入、计划、复习、账号授权等事件。

## 前端技术栈比较

Node.js 是后端，三个前端方案都用它。前端是用户看到和操作的那一层。

| | 原生 HTML/CSS/JS | Vue 3 + TS + Vite | React + TS + Vite |
|---|---|---|---|
| 上手成本（会 JS/Node） | 最低，零构建 | 低，单文件组件很像 HTML | 中，JSX 和 Hooks 需要几天适应 |
| 复用 BloraDesign3 样式 | 最直接 | CSS 变量和类名可直接复用 | 同左 |
| 批注画布（笔迹、高亮、贴纸） | 需要手写大量 DOM 状态同步 | 有成熟方案，但选型比 React 少 | 生态最全（Konva、pdf.js 集成等） |
| 流式对话、工具状态、多面板 | 状态散落在 DOM 上，后期难维护 | 好 | 好 |
| 分析图表 | 需要手动接入图表库 | 好 | 最好（ECharts 等通过封装即可） |
| 适合本项目程度 | 原型可以，产品化会痛苦 | 完全够用 | 完全够用 |

**已选：React + TypeScript + Vite。** Vue 也是合理选择，换 Vue 只影响 `web/`，不影响其余架构。

## 1. 总体架构

```
web/   React + TS + Vite（单窗口工作台，晶液材质）
  │  REST + SSE（流式对话 / 导入进度 / 通知推送）
server/  Node 22 + TS + Fastify
  ├─ 账号与会话：本地账号、CrewRouter OAuth、session
  ├─ 业务模块：试卷/题目、作答、批注、复习、计划、学情、通知
  ├─ SQLite（better-sqlite3 + Drizzle）+ data/files/ 原始文件
  ├─ 文档预处理：pdf.js 取文字 + pdftoppm 渲染页面、mammoth 读 docx、图片处理
  ├─ 通知引擎：领域事件 + 定时规则 → 通知表 → SSE / 浏览器通知
  ├─ 本地模型网关 /gateway/v1/*：注入并刷新 CrewRouter 令牌，转发到 CrewRouter 网关
  └─ AgentService：封装 @bloret-crew/blora-agent-sdk
        └─ spawn `blora sdk --stdio`，provider 指向本地模型网关
```

关键点：

- **Agent 进程单例常驻**，用 SDK 的 session 持久化；不同用途各用一套会话映射：每道题的追问线程一个 session、学习分析一个长期 session、导入任务用临时 session。sessionId 存数据库，重启后可用 `openSession` 接回。
- **Agent 只通过后端提供的自定义工具和上下文接触数据**。题目、作答、学情都由后端按当前场景组装后给它，不给它数据库直连。
- **模型调用不直连供应商**：Blora Agent 的 provider 指向 DetExam 本地网关，本地网关再用当前登录用户的 CrewRouter OAuth access token 调 CrewRouter 网关。用户无需配置 baseUrl、API Key、模型供应商。
- **GPL 提醒**：SDK 是 GPL-3.0-or-later。自己用没问题；如果以后要分发 DetExam，需要遵守 GPL 或改为只通过进程协议调用。

## 2. 账号系统

### 2.1 模型

- `users`：本地账号（id、显示名、头像、角色、状态、创建时间）。
- `auth_identities`：登录方式绑定，`provider` 为 `local`（密码哈希）或 `crewrouter`（CrewRouter 用户名与 id）。一个本地账号可绑定多种方式。
- `sessions`：登录会话。随机令牌只把哈希存库，浏览器用 `HttpOnly` + `SameSite=Lax` Cookie；滑动过期；修改类请求校验 `Origin`/`Referer` 或 CSRF token。
- 密码使用 argon2id；登录接口限流。可选设置 2FA，放到后续迭代。
- 首次启动进入初始化页：创建本机主账号（角色 `owner`），或直接“使用 CrewRouter 账号登录”创建并绑定。
- 角色：`owner`（管理本机账号与设置）、`member`。本地默认只监听 `127.0.0.1`；若以后开放局域网，账号隔离已经就位。

### 2.2 数据隔离

除全局设置外，试卷、题目、作答、批注、对话、计划、通知都带 `user_id`。后端所有查询从会话取当前用户，不接受前端传入的 user_id。知识点树和通知偏好也按用户隔离。

### 2.3 登录页

晶液风格登录页：本地账号密码登录、CrewRouter 登录按钮、注册/初始化入口。CrewRouter 未连接时，本地账号仍可使用资料库、做题、批注、复习和通知，AI 功能显示“连接 CrewRouter 后可用”。

## 3. CrewRouter 登录与 AI 调用

### 3.1 前置：注册 OAuth 客户端

DetExam 不是 CrewRouter 内置客户端，需要在 CrewRouter 端登记一个 OAuth 应用（控制台「OAuth 应用」或 `config.oauth.clients`）：

- 类型：**公共客户端**（无 client_secret，避免把密钥打进本机应用），强制 PKCE。
- 回调：`http://127.0.0.1/callback`（回环地址忽略端口，DetExam 可监听任意端口）。
- Scope：`gateway:invoke`（必需）；可选 `console:read`（若要在界面读取控制台侧信息）。
- 不申请 `keys:manage`、`connector:manage` 等高权限 scope，也不需要 API Key。

CrewRouter 实例地址在设置页可改（默认指向 `https://crewrouter.bloret.net` 或本机 CrewRouter），用于个人/团队实例。

### 3.2 授权码 + PKCE 登录流程

1. 用户点击“使用 CrewRouter 登录” → 后端生成 `state` 与 `code_verifier`（PKCE），以一次性记录绑定当前浏览器（存服务端临时表，10 分钟过期），跳转 `${crewRouter}/oauth/authorize?response_type=code&client_id=...&redirect_uri=http://127.0.0.1:<port>/callback&scope=gateway:invoke&state=...&code_challenge=...&code_challenge_method=S256`。
2. 用户在 CrewRouter 完成登录并同意授权（未登录时 CrewRouter 会先要求登录）。高权限申请时才需要 Passkey/TOTP，本应用申请的 scope 属于低权限。
3. 回调 `/auth/crewrouter/callback`：校验并消费 `state`，用同一个 `redirect_uri` 和 `code_verifier` 向 `${crewRouter}/oauth/token` 换令牌，拿到 access token（15 分钟）与 refresh token（30 天）。
4. 用 access token 调用 `GET ${crewRouter}/oauth/me` 获取当前账户信息，创建或绑定本地账号与 `crewrouter` 身份，建立 DetExam 会话。
   - **M0 需验证**：确认目标 CrewRouter 版本确实提供 `/oauth/me` 且返回用户名、昵称、头像等字段；若不可用，退化为用户手动确认或只展示连接状态、不自动建号。
5. 同意授权时若返回了 `api_key_id`，只记录用于展示，不改变“网关按账户令牌路由”的做法。

### 3.3 令牌管理

- `crewrouter_connections`：按用户保存 CrewRouter 地址、client_id、scope、加密后的 access/refresh token、过期时间、状态。
- 落盘加密：使用 AES-256-GCM，密钥放在数据目录独立文件（权限 0600）或环境变量；桌面壳形态以后换成系统钥匙串。
- **刷新**：access 到期前 2 分钟由单例 TokenManager 刷新，同一连接的并发刷新合并为一次。刷新令牌每次轮换，新令牌原子写回；旧 refresh 再次出现会被 CrewRouter 判定重用并吊销整条链，所以 DetExam 绝不能重放旧 refresh。
- **失效处理**：刷新失败（`invalid_grant`、撤销、过期）时把连接标为 `expired`，发通知提醒重新登录，AI 请求返回明确错误；不自动用旧令牌重试。
- **退出登录 / 解除绑定**：调用 `${crewRouter}/oauth/revoke` 吊销 refresh token，清除本地令牌并销毁会话。仅“退出 DetExam”时可保留连接，由用户选择。

### 3.4 本地模型网关

Blora Agent 的 provider 配置是启动时给定的，令牌却每 15 分钟过期，因此加一层本机代理：

- 路由 `/gateway/v1/*` 只监听 `127.0.0.1`，要求每次启动生成的随机本地密钥（仅传给 Blora 进程），不接受浏览器请求。
- 转发 `/v1/chat/completions`、`/v1/messages`、`/v1/responses`、`/v1/models` 到 `${crewRouter}/v1/*`，注入 `Authorization: Bearer <当前用户 access token>`。
- **流式透传**：SSE 响应不缓冲、不聚合，逐块转发，保证对话和解析流式输出。
- 遇到 401 且尚未输出流时刷新一次令牌并重试；429 / 额度不足 / 模型无权限等错误原样带结构化错误码回到 DetExam，由 UI 提示并记录。
- 记录每次调用的模型、用途（导入/提示/解析/分析/计划）、token 用量、耗时、结果，用于学情页的用量展示和排查；不记录对话正文到日志。
- **模型选择**：登录后调 `/v1/models` 缓存可用模型，设置页分别选择文本模型与视觉模型；导入扫描件/图片时若所选模型不支持图片，导入前直接提示。

### 3.5 Blora Agent 接入

- `Agent.start({ binaryPath, profile: "web", workspace: data/workspace, persistence: {kind:"file"}, provider: { kind: "openai-compatible", baseUrl: "http://127.0.0.1:<port>/gateway/v1", apiKey: <本地密钥>, model: <当前文本模型> } })`
- 开始新 run 时按设置传 `model`，切换模型无需重启进程；provider 类型用哪个（openai-compatible / responses / anthropic）在 M0 用真实 CrewRouter 实例验证后定，优先能稳定流式和传图片的那一种。
- 需要视觉的导入 run 通过 `attachments` 传页面图片；`profile: "web"` 不带文件系统和 shell 工具；审批回调统一拒绝，避免 Agent 请求本机权限。

### 3.6 无连接 / 离线时

没有连接 CrewRouter 或令牌失效时：浏览题目、做题、批注、复习排程、通知照常可用；导入解析、提示、解析、追问、学情分析、计划生成这些需要模型的入口提示“连接 CrewRouter”。已生成的内容和计划仍可查看执行。

## 4. 数据模型（核心表）

- `users`、`auth_identities`、`sessions`、`crewrouter_connections`
- `papers`：来源文件、标题、学科、状态（草稿/已发布）、解析元数据
- `questions`：试卷、题号、题型（单选/多选/判断/填空/解答/论述）、题干块（文本、公式、图片引用）、选项、答案、官方解析、知识点、难度、分值、**版面锚点**（页码 + 归一化坐标）用于批注对齐
- `attempts` / `responses`：一次做题、每题作答、用时、提交前信心（确定/不确定/猜）、是否正确/自评结果、错误原因标签（概念不清/计算失误/审题错误/记忆缺口）
- `annotations`：题目版本、锚点（文字选区偏移或画布归一化坐标）、类型（高亮/笔迹/文字批注/图钉）、内容
- `threads` / `messages`：关联题目的对话线程，记录阶段（提示中/解析中/追问）
- `review_state`：每题与每个知识点的 FSRS 复习状态、掌握度
- `plans` / `plan_items`：Agent 生成的结构化计划，及完成情况
- `knowledge_points`：知识点树，由解析阶段提取、人工可合并
- `notifications`、`notification_prefs`：通知收件箱、已读状态、分类偏好、免打扰时段
- `ai_calls`：模型调用记录（用途、模型、token 用量、耗时、状态）

## 5. 导入与校对

1. 上传 PDF / 图片 / docx / md / txt。PDF 同时做文字提取和逐页渲染成图；图片先做旋转裁剪。
2. Agent 带附件跑结构化输出（`outputSchema`），返回试卷骨架和题目数组，每题带类型、选项、答案、解析、知识点、置信度、页面锚点。文字版 PDF 走文字通道更准更省；扫描件和照片走视觉模型。
3. 进入**校对页**：左原图、右识别结果，低置信度题目标黄，可改题干、选项、答案、知识点，可拆分/合并题目。答案缺失或存疑的，标“答案待确认”，可以让 Agent 试做但必须标注“AI 推导”并由用户确认。
4. 发布后入库，重复文件按哈希提示。导入结束（成功/失败）发通知。

## 6. 做题体验

- **布局**：单窗口工作台。左侧题目纸面（可选对照原卷页面图），右侧可折叠的 Blora 面板；顶部玻璃栏放试卷名、进度、计时、设置、通知铃铛。
- **批注**：直接盖在题干纸面上的 SVG 层，支持选中文字高亮、自由笔迹、文字批注、图钉；批注锚定到题目与偏移，缩放不漂移。批注会作为上下文给 Agent——“解释我画线的这句”。
- **作答**：选择题点选、填空、解答题用带 LaTeX 的编辑器。提交前先点一下信心程度，这个数据用来分析“自信但做错”。
- **提示（提交前）**：**后端组装上下文时根本不包含答案和官方解析**，从机制上保证 Agent 不会泄题。提示分级：点拨方向 → 涉及概念 → 第一步 → 具体某步。可继续追问，同一线程保留上下文。
- **提交后**：客观题自动判，主观题展示参考答案与评分点，由用户自评（可让 Agent 对照评分点辅助）。随后显示答案与官方解析，点“让 Blora 解析”进入同一题目线程，此时才提供答案、用户作答和批注，可继续追问。

## 7. 学习方法怎么落到功能里

- **主动回忆 / 提取练习**：默认先做后看，答案和解析在提交后才出现；提示是渐进的而非直接给解。
- **间隔重复**：每道题和每个知识点用 FSRS 算法排复习日期（确定性算法，本地算），到期题进入“今日复习”。
- **交错练习**：练习集混合不同知识点与题型，而不是一次刷同类型。
- **刻意练习与错因归类**：错题入错题本，Agent 根据作答和批注建议错误原因，用户确认；后续练习优先抽同类错因的题。
- **元认知校准**：记录提交前信心，统计“高信心做错”的题，Agent 在分析时专门指出。
- **掌握度模型**：按知识点汇总正确率、最近表现、复习稳定度，形成知识点热力图。
- **计划闭环**：Agent 读取压缩后的学情摘要（到期复习、薄弱知识点、错误原因分布、考试日期、每日可用时间），用结构化输出生成计划条目（引用具体知识点/题目/复习）；App 负责执行与记录，FSRS 负责到期安排，Agent 负责排优先级和调整；未完成的计划回写给下一次分析。

## 8. 通知系统

### 8.1 渠道

- **通知中心**：顶栏铃铛 + 未读数；通知列表虚拟滚动，支持已读/全部已读、按分类筛选、点击跳转对应页面并定位到试卷/题目/计划项。
- **实时提示**：通过现有 SSE 连接推送新通知，页面内轻量 toast。
- **浏览器通知**：用户授权后，页面在后台时用 Notification API 弹系统通知；页面关闭后要收到提醒依赖后续 PWA Service Worker 或桌面壳，v1 不承诺。
- 不发邮件、短信。

### 8.2 触发来源

| 分类 | 事件 | 说明 |
|---|---|---|
| 导入 | 解析完成 / 解析失败 / 校对待处理 | 导入是后台任务，结束时通知；失败带原因与重试入口 |
| 学习计划 | 新计划生成 / 计划调整 / 今日任务摘要 | 每日摘要按用户设定时间生成一次 |
| 复习 | 到期复习提醒 | 定时检查 FSRS 到期题，有到期才提醒，不重复轰炸 |
| 学情 | 分析报告就绪 | Agent 生成分析或周报后通知 |
| 账号与 AI | CrewRouter 授权失效 / 模型不可用 / 调用额度不足 | 需要用户操作时发高优先级通知 |
| 系统 | 后台更新提示等 | 少量 |

### 8.3 机制

- 业务代码只发领域事件（如 `import.completed`、`plan.generated`、`review.due`）；通知规则决定是否入库、标题正文、跳转链接、优先级。
- `notifications.dedupe_key`（如 `review_due:<date>:<question_id>`）保证重复检查不产生重复通知；已读状态单条更新。
- 定时任务用进程内调度（node-cron 或等价实现），启动时和每分钟检查一次：到期复习、计划项时间窗、每日摘要、考试倒计时、连接过期。进程不在线时错过的提醒在下次启动按当前状态补算，只保留仍然有效的一条。
- `notification_prefs`：按分类开关、每日摘要时间、免打扰时段（免打扰内只入收件箱不弹窗/系统通知）、浏览器通知授权状态。
- Agent 不直接写通知表；它只产出结构化结果（计划、分析），由系统规则生成通知。每日摘要的文案可以由 Agent 在生成计划时一并产出，也可以由系统模板生成。

## 9. 界面与晶液设计

不做多窗口和 Dock，只取晶液的规则：**玻璃只用于控制层**（顶栏、侧栏、对话面板、浮层），**内容在稳定纸面上**（题目、解析、校对表）；标签和分段控件用滑动水滴表示选中；支持浅/深色和六套配色；边缘折射仅 Chromium 生效，其他浏览器退回模糊。直接移植 `themes/core/base.css` 的色彩变量与 `skins/liquid` 的关键材质样式，不搬桌面壳脚本。

## 10. 实施顺序

1. **M0 地基**：仓库结构、主题移植、SQLite 迁移；本地账号、会话与登录页；CrewRouter OAuth 客户端登记与授权码 + PKCE 登录；本地模型网关与令牌刷新；`blora` 二进制连通性验证（在设置页能通过 CrewRouter 登录并发一条测试消息）。同时确认 `/oauth/me`、`/v1/models`、流式转发和视觉模型在当前 CrewRouter 实例上的行为。
2. **M1 导入**：文件预处理 + Agent 结构化解析 + 校对页 + 入库；通知引擎核心（事件入库、铃铛、SSE、导入完成/失败通知）；先用 docx/md 和文字版 PDF 跑通，再加扫描件/照片。
3. **M2 做题**：试卷/练习两种模式、各类题型作答、自动判分、错题记录、批注层。
4. **M3 Agent 对话**：提示分级（无答案上下文）、提交后解析、继续追问、流式 UI。
5. **M4 学习闭环**：FSRS 复习、知识点掌握度、错因归类、统计页；复习到期、计划项提醒与偏好设置。
6. **M5 计划**：Agent 生成与调整计划、每日任务清单与摘要通知、完成回写、分析报告就绪通知。
7. **M6 打磨**：主观题辅助评分、导出、快捷键、性能；浏览器系统通知、账号授权失效等账号类通知完善。

## 11. 待确认的默认值

- 主要面向的考试类型（中高考、大学课程、职业资格等）——影响知识点结构和提示语气，默认按通用学科处理。
- 解析和对话默认用同一个模型还是分开配置——已按分开设计：视觉模型负责导入，文本模型负责教与析。
- 拍照导入排在 M1 之后补齐。
- 本地账号与 CrewRouter 登录的关系：默认“本地账号为主体，CrewRouter 登录用于绑定身份并授权 AI”；也允许只用 CrewRouter 登录创建本地账号。是否需要纯离线本地密码模式可再定。
- DetExam 的 OAuth 应用需要管理员在 CrewRouter 端登记一次；若你的 CrewRouter 实例不方便登记，替代方案是让 DetExam 复用内置 `blora-agent` 设备码客户端，但会申请 `connector:manage` 等高权限，不推荐作为默认。
