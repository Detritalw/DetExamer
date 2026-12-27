# DetExam

本地优先的做题工作台：导入试卷 → 校对 → 做题（批注、分级提示、提交后解析与追问）→ 间隔复习与学情分析 → Blora Agent 生成学习计划。设计语言来自 BloraDesign3 的晶液（Liquid Glass）主题，AI 由 Blora Agent SDK 驱动，模型调用走 CrewRouter 账号 OAuth 登录。

详细规划见 [PLAN.md](./PLAN.md)。

## 环境要求

- Node.js 22+
- 可执行的 `blora` 二进制（Blora Agent 27.x，提供 `blora sdk --stdio`）。通过 `BLORA_BIN` 指定路径，或安装后让它在 `PATH` 中。
- 一个支持 OAuth 的 CrewRouter 实例。新版 CrewRouter 支持 RFC 7591 动态注册，DetExam 登录时会自动注册自己（`client_name=DetExam`、回环回调、scope `gateway:invoke`），无需管理员预先登记；旧版实例仍可手动登记或依赖首次授权自动登记。

## 启动

```bash
npm install
npm run build
BLORA_BIN=/path/to/blora npm start
# 打开 http://127.0.0.1:4173
```

开发模式（后端 4173 + Vite 5173）：

```bash
npm run dev
```

首次启动会进入初始化页：创建本机主账号，或直接用 CrewRouter 账号登录。登录后在「设置」里配置 CrewRouter 实例地址、client_id 和回调地址，点“连接 CrewRouter”完成授权，再获取并选择文本/视觉模型，即可在「Blora Agent 连接测试」里发消息验证。

没有 CrewRouter 连接时开发可用 `DETEXAM_DEV_PROVIDER_BASE_URL` 指向任意 OpenAI 兼容上游（见 `.env.example`）。

## 桌面客户端（Tauri，自带服务端）

桌面版用 Tauri v2 壳内置官方 Node 运行时、打包后的 Fastify 服务端与 Blora CLI。启动时自动拉起内置服务（仅监听 `127.0.0.1` 随机端口），窗口直接加载本地服务地址；关闭窗口时优雅停止服务端并回收子进程（Windows 通过 Job Object 兜底）。桌面数据目录默认位于系统应用数据目录（Linux `~/.local/share/net.bloret.detexam`、Windows `%APPDATA%\net.bloret.detexam`、macOS `~/Library/Application Support/net.bloret.detexam`），与开发模式 `data/` 互不干扰。

- 本地调试桌面壳（需本机已安装 Rust stable 与对应平台 Tauri 系统依赖）：
  ```bash
  npm run desktop:dev
  ```
- 本地打包：
  ```bash
  npm run build
  node scripts/build-desktop-server.mjs            # 下载并校验官方 Node 22 与 Blora Release 二进制
  node scripts/smoke-desktop-server.mjs            # 可选：用打包出的 Node + 服务端做冒烟测试
  npx tauri build
  ```
  若已备好本地二进制，可跳过下载：`node scripts/build-desktop-server.mjs --node /path/to/node --blora /path/to/blora`；加 `--skip-blora` 可不内置 Blora（之后在「设置 → 高级 → Blora 引擎」里填写路径）。
- GitHub Actions 构建：`.github/workflows/desktop-build.yml` 在以下情况触发四平台矩阵构建（Windows NSIS、macOS arm64 `.dmg`、macOS Intel `.dmg`、Linux `.deb` + `.AppImage`）：
  - 手动触发 `workflow_dispatch`（可指定打包的 Node / Blora 版本）：只上传 workflow artifacts；
  - 推送标签 `desktop-v*`（如 `desktop-v0.1.0`）：构建后上传到自动创建的草稿 Release；
  - 针对桌面/服务端/前端路径的 PR：构建产物并做打包前冒烟测试。
  打包产物默认未配置代码签名证书（Windows 会有 SmartScreen 提示、macOS 首次需右键打开）；在仓库 secrets 里配置 `APPLE_*` 或签名证书后可在打包步骤开启签名。


## 已实现（M0–M5）

- **账号**：本地账号（scrypt 密码哈希）、HttpOnly 会话、按用户隔离数据；CrewRouter OAuth 授权码 + PKCE 登录/绑定。
- **CrewRouter 与 AI**：AES-256-GCM 加密令牌存储、到期前自动刷新与轮换、失效标记与提醒；本地模型网关 `/gateway/v1/*`（随机本地密钥、SSE 流式透传、401 刷新重试）；Blora Agent 常驻，支持结构化输出与附件。
- **导入**：PDF（pdfjs 提取文字）、DOCX（mammoth）、Markdown/TXT、图片；Agent 结构化解析；校对页编辑题干/选项/答案/知识点、增删题、查看原卷与提取文字、发布；后台解析完成/失败通知。
- **做题**：整卷作答、单选/多选/判断/填空/解答、提交前信心；客观题自动判分，填空与解答由 Blora Agent 评估（给出对/部分对/错与评估意见，可人工修正），错因标签；题目批注（文字批注、图钉、笔迹）；提示模式（后端不传参考答案给模型）与提交后解析、连续追问（SSE 流式，分线程保留历史）。
- **学习闭环**：FSRS-4.5 间隔复习调度与到期复习队列、知识点掌握度、元认知与错因统计。
- **计划**：Blora Agent 读取学情摘要生成结构化今日计划，完成情况回写；通知中心（铃铛/未读/全部已读/偏好）与 SSE 实时提醒，定时检查到期复习、每日摘要、授权失效。
- **Blora 工具**：SDK 内置 Agent 与原生 Blora Web（经本地 `/mcp` 端点）共享完整的 DetExam 工具集（44 个）：读取/创建/修改/删除试卷与题目、导入与重新解析、开始练习并提交答案（自动判分）、批注、间隔复习、学习计划、错题本、学情分析与通知。

## 尚未实现（M6 及后续）

主观题 AI 辅助评分、导出、快捷键与性能打磨、拍照裁剪矫正、PWA/桌面壳系统通知、通知偏好中的免打扰时段与浏览器通知授权联动细节。
# DetExamer
