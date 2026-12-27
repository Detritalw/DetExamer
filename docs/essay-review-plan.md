# 高考作文 AI 精细批改与圈画批注 · 设计方案（评审稿）

> 状态：待用户审阅确认，未开始编码。
> 需求依据：用户明确要求「作文题让 Blora 根据高考评价标准评价、可直接在用户答案上圈画批注、给出合适的建议」，并确认：
> - 覆盖 **高考语文 60 分 + 英语作文（应用文 15 分 / 读后续写 25 分）**，支持**自定义满分与自定义评分细则**；
> - 四种作文输入全支持：**纸上拍照转写、屏幕手写笔（InkAnswer）作答、键盘打字/粘贴、文档导入（docx/txt/md/pdf）**；
> - 圈画形式：**文本彩色圈画 + 侧栏旁批**（原文片段锚定，后端精确计算字符位置）；
> - 修改辅助：**分档细评 + 维度小分 + 硬性扣分项 + 重点片段升格对照 + 改后二次提交对比复评**（默认**不做整篇代写范文**）；
> - 入口：**独立「作文」页 + 题库作文题内嵌入口**；
> - 成绩联动：**独立作文档案与版本链**，不自动塞进按对错统计的错题本或拉低正确率，支持**手动加入/移出错题本**；
> - 复评对比：**版本时间线 + 分数/维度涨跌 + 上一版批注逐条核对状态（已改到位 / 仍存在 / 新增）**。

---

## 1. 与现有系统的衔接与边界

| 现有能力 | 位置 | 本方案如何复用 / 区分 |
|---|---|---|
| 作文题 AI 判分 | `server/src/grading.ts` `AGENT_GRADED_TYPES` | 现有通用判分仅返回 `correct/partial/wrong + feedback`，不适合作文精细批改。**作文精细批改走独立的 `essay-review` 引擎与页面**，不改动普通填空题判分逻辑。题库作文题点「作文精细批改」时跳到本模块并预填题干/材料/要求。 |
| 手写笔迹作答 | `server/src/ink-answer.ts`（`renderInkAnswerPng`）、`QuestionCard` 手写板 | 屏幕手写作文直接复用 `InkAnswer` 笔迹数据，服务端渲染成清晰白底 PNG 交给视觉模型转写为文本；原笔迹 JSON 保留为作答凭证。 |
| 题目批注表 | `annotations`（`note/pin/ink`） | 那是用户在题目上自己做笔记/画线，和「老师给的作文批改批注」职责不同。作文批改批注单独存 `essay_reviews.annotations_json`，不混入用户个人笔记。 |
| 拍照转写经验 | `server/src/photo-capture.ts` 原生多模态 `stream:true` | 作文纸拍照转写沿用已验证的高效方案：**直连 CrewRouter 原生多模态 `stream: true` + `image_url` 原图**，不走慢速 Agent 会话附件。 |
| 错题本 | `mistake_entries` | 默认**不**把作文自动写入错题本，避免 48/60 被当成错题拉低正确率。用户手动「加入错题本」时才写入，并打上「作文批改」来源标记。 |

**模型使用红线**：所有识别与批改请求**只读取用户配置的模型**——转写用 `visionModel || textModel`，文本批改用 `textModel`，绝不硬编码或自动切换任何其他模型。记录每次批改实际使用的模型 ID 到 `model` 字段。

---

## 2. 内置高考评分细则模板（核心评审内容）

> 实现位置：`server/src/essay-rubric.ts` 导出 `BUILTIN_RUBRICS`。
> 分数一致性铁律：**模型不决定最终总分算术**，只给出各维度小分与扣分明细；后端严格按公式重算总分并匹配档位：
> `总分 = clamp(四舍五入到0.5分( Σ维度得分 − Σ扣分 ) , 0 , 满分)`，档位按总分落入区间重映射（用户自定义细则若写明「整体定档优先」，则在区间内由模型定档、后端只做 0~满分截断与小数校验）。这样永远不会出现「小分加起来是 48，总分写 50」的低级矛盾。

### 2.1 模板 A：`chinese_gaokao` — 高考语文作文（60 分，默认要求 ≥800 字）

**A. 评分维度与分值（基础等级 40 + 发展等级 20 = 60）**

| 一级维度 | 子项要点 | 分值 | 各等次参考 |
|---|---|---|---|
| 内容（基础） | 符合题意（材料核心立意）、中心明确、内容充实、思想健康、感情真挚 | 20 | 一等 16–20 / 二等 11–15 / 三等 6–10 / 四等 0–5 |
| 表达（基础） | 符合文体要求（议论文/记叙文等特征鲜明）、结构严谨、语言流畅、字迹与卷面工整 | 20 | 一等 16–20 / 二等 11–15 / 三等 6–10 / 四等 0–5 |
| 发展等级（特征） | 深刻（透过现象看本质）、丰富（材料充实/论据典型）、有文采（用词贴切/句式灵活/善用修辞）、有创意（见解新颖/构思独特）——**以某一项突出即可按等给分**，不平均苛求 | 20 | 一等 16–20 / 二等 11–15 / 三等 6–10 / 四等 0–5 |

**B. 综合档位（全国卷通行参考切分，支持自定义修改切分）**

| 档位名称 | 总分区间 | 典型特征描述 |
|---|---|---|
| 一类卷·上 | 56–60 | 紧扣材料核心、立意深刻新颖、内容充实典型、结构精巧、语言有文采或极具思辨性 |
| 一类卷·下 | 51–55.5 | 切题准确、中心鲜明、论证/叙述较充实、结构清晰、语言通畅有亮点 |
| 二类卷·上 | 47–50.5 | 符合题意、中心明确、内容较充实、结构完整、语言通顺（稳妥一类与二类分界） |
| 二类卷·下 | 42–46.5 | 基本符合题意、中心较明确、内容尚充实、结构完整、语言较通顺 |
| 三类卷 | 33–41.5 | 基本切题但中心不够鲜明或内容单薄、结构基本完整、语言有少量语病或文体特征模糊 |
| 四类卷 | 0–32.5 | 偏离题意或跑题、中心不明、内容空泛、结构残缺混乱、语言不通顺（不含极端情况） |

> 注：不同省份阅卷细则切分略有差异（如 54/45/36 等）。文档与界面在模板说明中明确标注「默认采用通行切分，可在自定义细则中填入本省/本校切分」。

**C. 硬性扣分明细（单独列项展示，并在正文中对应标注）**
- **缺标题**：扣 2 分（`missing_title`）。若题目要求「自拟标题」且无标题则扣；题目已给固定标题的不扣。
- **字数不足**：默认底线按题目要求（未提供题目要求时默认 800 字）。每少 50 字扣 1 分（`short_length`，不足 50 字部分按 50 字计或四舍五入提示，模板默认「每少 50 字扣 1 分」，该项累计上限 5 分）；**字数不足 400 字**视为严重残缺，除扣字数分外整体建议不超三类上限并在扣分项说明；**字数不足 200 字**建议不超过 15 分。字数由后端按正文去空白后的字符数（中文汉字+英文单词或字符口径在提示词与界面注明：语文按汉字及标点占位字符口径与模型估算互相校验，界面显示「约 XXX 字」）计算并展示。
- **错别字**：每 3 个扣 1 分（`typo_deduction`，重复出现只计 1 次，上限扣 5 分）。**防转写误伤机制（重要）**：
  - 模型必须同时输出 `typoList: [{ wrong, right, count, quote }]`（错字原文、应改字、出现次数）；
  - 扣分项上显示这串错字清单，前端提供每个错字旁的「保留 / 剔除（转写误认）」勾选；用户剔除某字后，后端立即按剩余错字数重算扣分与总分！（键盘输入或文档导入的文本错别字默认高置信；拍照/手写转写的错别字默认提示「含转写误认可能，请核对」并把错别字扣分默认先只展示建议值，确认页可一键采纳——见 §5 交互细节。）
- **标点与卷面明显潦草**：标点使用极不规范酌情扣 1–2 分（并入 `expression` 小分或单列说明）；卷面涂改严重在照片上给出文字提醒（不因识别噪音扣分）。

**D. 审题立意与降档规则（`theme_analysis`）**
- 输出：`materialCore`（材料核心话题/矛盾/寓意）、`bestAngle`（最佳立意参考 1–2 个）、`studentAngle`（学生文章实际立意概括）、`fitLevel`（`切题` / `基本切题` / `偏题` / `跑题`）、`advice`（如何调整中心句与分论点扣回材料）。
- **降档规则**：偏题（未抓材料核心关系而只谈其中一个词）基础等级内容不超二等下，整体建议落入三类；跑题/完全另起炉灶落入四类。
- **套作 / 宿构 / 大段照搬试卷阅读材料**：模型在 `riskFlags` 标出并引用可疑句，给出降档建议；不冤枉正常引用名言与自身积累素材。
- **文体**：按题目要求（「明确文体，不得写成诗歌」等）检查议论文三要素或记叙文六要素；文体不清在「表达」中扣分并说明。

---

### 2.2 模板 B：`english_practical` — 高考英语应用文（15 分，默认词数 ≥80）

**A. 档位标准（通行高考五档，官方以整体五档定档为主）**

| 档位 | 分数区间 | 标准描述要点 |
|---|---|---|
| 第五档 | 13–15 | 完全覆盖所有内容要点，应用了较多语法结构和词汇且准确得当，有效使用衔接手段，结构紧凑，文体格式与语气完全得体，完全达到交际目的 |
| 第四档 | 10–12 | 覆盖所有或主要内容要点，语法和词汇基本准确（少量错误不影响理解），应用简单衔接，格式语气较得体，达到预期交际目的 |
| 第三档 | 7–9 | 覆盖主要内容要点（漏 1–2 个次要要点），语法词汇能满足基本任务，有一些错误但不影响大意，基本连贯，格式基本正确 |
| 第二档 | 4–6 | 漏掉或未清楚描述某些主要内容，语法单调、词汇有限且错误较多影响理解，缺乏连贯，格式不当 |
| 第一档 | 1–3 | 明显遗漏主要内容，写了一些无关内容，语法词汇错误很多妨碍理解，缺乏组织 |
| 0 分 | 0 | 白卷、所写内容太少无法评判或所写内容与题目要求完全无关 |

**B. 展示用参考维度小分**（为了让用户看到「哪里扣了分」，五维小分加总并对齐所选档位区间中值/模型给定档内分；后端保证档位区间与总分不冲突）：
- 内容要点覆盖（0–5）：逐条列出题目要求点 `requiredPoints: [{ point, covered: true|false, note }]`（应用文要点漏写一眼可见！）。
- 语言准确性（0–4）、词汇与句式丰富性（0–3）、语篇连贯与衔接（0–2）、文体格式与交际得体（0–1）。
- 词数：后端统计英文单词数（按空格分词并过滤纯标点），少于题目词数要求（默认 80）提示词数不足，按通行做法在档内酌情扣分并写入扣分说明（默认提示扣 2 分，可配置）。

---

### 2.3 模板 C：`english_continuation` — 高考英语读后续写（25 分，默认词数 ≥150、两段）

**A. 档位标准**

| 档位 | 分数区间 | 标准描述要点 |
|---|---|---|
| 第五档 | 21–25 | 与所给短文融洽度高，与段落开头语衔接合理；内容丰富；语法结构和词汇丰富准确，可能有些许小错但完全不影响意义表达；有效使用衔接成分，全文结构清晰紧凑 |
| 第四档 | 16–20 | 与原文较融洽，与段落开头语衔接较合理；内容比较丰富；语法结构和词汇较为丰富准确，些许错误不影响意义表达；比较有效使用衔接成分，全文结构较清晰 |
| 第三档 | 11–15 | 与原文关系较为密切，与开头语有一定关联；写出若干相关内容，内容虽不够丰富但符合逻辑；语法词汇满足任务，有些错误不影响主旨；应用简单衔接使全文内容连贯 |
| 第二档 | 6–10 | 与原文有一定关系，但内容缺乏连贯性或逻辑性；语法结构单调、词汇项目有限且错误较多影响理解；较少使用衔接成分，缺乏全文连贯性 |
| 第一档 | 1–5 | 产出内容太少或偏离原文主题，语法词汇错误很多严重妨碍理解，缺乏组织 |
| 0 分 | 0 | 白卷、内容太少无法评判或完全无关 |

**B. 维度与专项检查**
- 维度小分展示：与原文融洽及段落衔接（5）、情节合理性与丰富度（7）、词汇语法准确与多样性（7）、语篇连贯与风格一致（6）。
- 专项核对清单（显示在报告里，老师/学生最爱看）：
  - 两段开头语衔接检查 `openingContinuity: [{ paragraph, openingSentence, linked: true|false, comment }]`；
  - 原文伏笔/核心冲突呼应检查；
  - 词数统计（后端统计英文词数，少于题目要求默认 150 词按惯例扣 2 分并显示）；
  - 人称、时态与原文一致性检查。

---

### 2.4 自定义细则（`custom`）
- 用户输入：`title`（如「高二年级 11 月月考作文细则」）、`maxScore`（任意 1–200 分）、`targetWordCount?`（期望字数/词数）、`rubricText`（直接粘贴学校细则全文）、可选 `dimensions?: [{ label, maxScore }]`（若手填了维度分值配比，则严格按这些维度出小分）。
- 存储：用户的自定义细则保存到 `app_settings` 的 `essay_custom_rubrics`（JSON 数组），可复用、编辑、删除；内置三套细则也允许用户在「作文设置」里查看原文并复制副本改成本校版。
- 每次提交批改时，把所用细则文本**快照**存到 `essay_sessions.rubric_text`，以后即使改了模板也不影响历史批改记录的可解释性。

---

## 3. 圈画批注体系与「不画歪」定位方案

### 3.1 批注类型（`kind`）与视觉样式

| kind | 名称 | 正文圈画样式 | 侧栏卡片内容 | 是否支持一键采纳替换 |
|---|---|---|---|---|
| `typo` | 错别字 / 拼写错误 | 红色删除线（原字划掉）+ 上方/气泡直接显示正确字小字（可选模式） | 错字 → 正字；简短说明 | 是（`replacement` 字段=正字/正确拼写） |
| `grammar` | 语病 / 语法错误 | 红色波浪下划线（`text-decoration: wavy underline`） | 病因（搭配不当/成分残缺/时态语态/主谓一致等）+ 修改后句子片段 | 是（有明确 `replacement` 时） |
| `punctuation` | 标点错误 | 橙红色下划线 | 标点误用原因 + 建议标点 | 是 |
| `wording` | 用词 / 句式可优化 | 橙色点状下划线 | 原表达平淡或不当之处 + 更贴切表达 | 是 |
| `content` | 立意 / 内容 / 论据建议 | 蓝紫色虚线下划线 | 具体问题（如论点没扣材料、论据堆砌缺分析）+ 如何补充分析的具体建议 | 否（只给方向，不代写） |
| `structure` | 结构 / 衔接建议 | 紫色双线或短点线 | 段落过渡/逻辑跳跃诊断 + 过渡句写法提示 | 否 |
| `highlight` | 亮点好句 / 表扬 | 绿色下划线 + 淡绿背景高亮 | 为什么写得好（修辞/立意/句式亮点），鼓励保持 | 否 |

- 所有图标使用 Fluent 图标经 `web/src/icons.tsx` 导出（如 `IconEssay = Compose24Regular`、`IconHighlight = Highlight24Regular`、`IconBranchCompare = BranchCompare24Regular`），**不画 SVG 图标、不用 emoji/✓/× 当图标**；完成状态可用 `Checkmark16Filled`。Blora 阅卷身份统一用 `BloraAvatar` 品牌头像。

### 3.2 模型输出与后端锚点解析（核心算法）

**为什么不让模型输出 start/end 数字**：LLM 数长文本字符偏移误差极大（中文一字一符、换行、英文空格都容易数偏），这是文本批注错位的第一来源。

**模型每处批注只返回以下字段**：
```json
{
  "kind": "grammar",
  "paragraphIndex": 2,
  "quote": "通过这件事，使我明白了坚持的意义",
  "prefix": "站在山顶往下看，",
  "suffix": "。",
  "severity": "major",
  "title": "句式杂糅（缺主语）",
  "comment": "「通过……使……」连用导致句子缺少主语，删去其中一个即可。",
  "replacement": "这件事使我明白了坚持的意义"
}
```
- `quote` 必须是**从作文正文中逐字原样复制的片段**（长度控制在 2–80 字，避免过长错字连篇导致匹配脆弱；长句问题截取关键错误子句）。
- 对整段建议或无具体句子的宏观问题，`quote` 允许为空字符串，`scope` 标为 `"paragraph"`（段落旁批）或 `"global"`（全文建议），归入侧栏对应组，不在正文画线。

**后端定位函数 `resolveAnnotationOffsets(text, items)`（纯函数，可 100% 单测）**：
1. `paragraphIndex` 校验与段落偏移表（按 `\n` 或 `\n\n` 切分记录每段在全文中的起止下标）。
2. **精确匹配**：在 `paragraphIndex` 对应段落内用 `indexOf(quote)` 查找；若全篇只出现一次优先唯一解；若多处出现则用 `prefix`/`suffix`（紧邻前后文）消歧；若仍多个匹配取同段最近位置并标记 `ambiguous: true`（UI 角标提示）。
3. **模糊匹配（容错模型漏字/多一个标点）**：精确未命中时，在对应段落内以归一化文本（去空白、统一全半角标点）做滑窗相似度比较（Sørensen–Dice 或 Levenshtein 相似度，阈值 **≥ 0.80** 且片段长度差不超过 ±30%），映射回原文真实索引区间，`matchedBy: "fuzzy"`。
4. **仍未命中**：标记 `placed: false`（`matchedBy: "unplaced"`），**绝不把线画到无关句子上**，该条自动归入侧栏「段落/全文建议」列表显示。
5. 输出每条的最终 `start`、`end`（基于最终正文快照 `essay_text` 的字符下标），写入 `annotations_json` 持久化。用户之后若手动编辑过该版本原文，提交前按新文本重新解析一次。

### 3.3 正文渲染：边界切片分段器（解决多条批注重叠/嵌套冲突）

现实里「好句高光」和「用词建议」常常指同一句话，HTML 标签不能交叉嵌套（`<span A><span B></span></span>` 嵌套错会撕裂 DOM）。

前端 `buildSegments(text, annotations)` 纯函数处理：
1. 收集所有已定位批注的边界点 `{0, len} ∪ {a.start} ∪ {a.end}`，排序去重；
2. 相邻边界切成互不重叠的原子片段 `[s_i, e_i)`，每个片段携带覆盖它的 `annotationIds: string[]`；
3. 渲染成一串普通 `<span>`，根据片段上的 `annotationIds` 组合样式类名（优先级：错别字删除线 > 语病波浪线 > 用词点线 > 立意/结构虚线；亮点绿色背景可与下划线并存）；
4. 片段右上角小角标显示编号（仅当开启「显示编号」或仅 1 条批注时显示首条编号）；点击片段弹出浮层列出该片覆盖的全部批注卡片；侧栏点击批注卡片反向滚动定位并闪烁高亮对应 `start..end` 片段。
5. 选中文字过滤：点击空白处关闭浮层；支持键盘可达与移动端底部抽屉显示批注（手机屏窄时侧栏改为底部抽屉，体验更好）。

---

## 4. 四种输入方式 → 统一转写与定稿流水线

材料作文的**「作文题目材料 + 写作要求」**是审题立意的前提，独立页支持文字录入或直接拍题目区域一并上传（自动识别并分填到 `prompt_material` / `prompt_requirements`，用户可改）。

| 输入方式 | 处理流水线 | 转写完成后的确认步骤 |
|---|---|---|
| **纸上拍照转写** | 上传 1–8 张作文纸照片 → 直连多模态流式转写：只抄**学生黑/蓝笔正文**，**忽略作文纸上老师已有的红笔批改/批语/方格纸格子线/页眉姓名考号/背面透印**，保留段落分段；若同时上传了题目页/勾选「含题目要求」则分栏输出 `promptText`。输出 JSON `{ title, promptText, paragraphs: [{ text, photoIndex, note }], uncertainChars: [{ charOrWord, context }] }` | 进入**「转写校对页」**：左原图右文本（每张段落旁标注来自第几张照片），用户顺手改掉 OCR 认错的字后再点「开始批改」。**只有用户点确认后才开始批改**（避免 OCR 错字被误判为学生错别字而扣分！）。 |
| **屏幕手写笔（InkAnswer）** | 复用现有手写板（作文专用加高/可分页/可拉伸笔板）；提交后服务端 `renderInkAnswerPng` 把笔迹渲染成白底高清 PNG → 同样走多模态流式转写为带段落文本 | 同样进入「转写校对页」：一侧显示手写笔迹原图，一侧文本可改，确认后再批。 |
| **键盘打字 / 粘贴文本** | 直接保存为用户输入的正文 `text`（保留换行分段） | 无需转写校对，直接进入批改。 |
| **文档导入** | 上传 `.docx / .txt / .md` 用现有 `extractFile` 提取正文；扫描版 PDF 提取不到文字时提示用户改传照片页（一期明确提示，不做 PDF 渲染依赖） | 提取后直接显示可编辑文本框让用户扫一眼确认，然后批改。 |

转写识别**只做转写不做对错评价**，批改在文本定稿后单独一次调用，两个职责分开保证清晰可控。

---

## 5. 评分与批改生成流程、复评对比机制

### 5.1 单次批改输出（`ESSAY_GRADE_PROMPT` + 后端校验）

输入给模型：科目与模板类型、`rubric_text` 快照、题目材料 `prompt_material`、写作要求 `prompt_requirements`、定稿正文 `essay_text`、后端统计的字数/词数、上次存在的批注（复评时）。

模型 JSON 输出结构（后端 `extractJsonObjectFromText` + 失败自动重试一次带错误反馈）：
```json
{
  "title": "作文题目或自拟标题",
  "band": "一类卷·下",
  "dimensions": [{ "key": "content", "label": "内容（基础）", "score": 17, "maxScore": 20, "comment": "…" }],
  "deductions": [{ "type": "short_length|typo_deduction|missing_title|custom", "label": "字数不足", "points": 2, "detail": "约720字，要求不少于800字", "typoItems": [{ "wrong": "再接再励", "right": "再接再厉", "count": 2, "active": true }] }],
  "themeAnalysis": { "materialCore": "…", "bestAngle": "…", "studentAngle": "…", "fitLevel": "切题|基本切题|偏题|跑题", "advice": "…" },
  "summary": "全文总评（3-5句，先肯定亮点再指出核心提升空间）",
  "topSuggestions": ["建议1（最优先）", "建议2", "建议3"],
  "annotations": [ /* 见 §3.2 结构 */ ],
  "polishExamples": [{ "quote": "原文需升格的完整句", "revised": "升格后的句子", "reason": "用了什么手法、提升了哪方面（如画面感/逻辑严密/用词精准）" }],
  "englishChecks": { "requiredPoints": [], "openingContinuity": [], "wordCountNote": "" }
}
```
**后端处理**：
1. 过滤并锚定批注区间（§3.2）；`polishExamples` 也做 `quote` 在原文中的校验，标出对应定位供点击跳转；
2. 维度分 `score` 限制在 `[0, maxScore]`，扣分 `points` 限制在 `[0, maxScore]`；按公式重算 `total_score` 并定档（§2 铁律）；
3. `typo_deduction` 扣分项：`points` 若模型直接给了数字则校验与 `typoList` 有效错字数一致（按 `ceil(不同错字数/3)` 重算更稳，上限按细则）；`active=true` 表示当前计入扣分；
4. **转写来源的错别字保护**：若 `sourceType` 为 `photo` / `ink` / `doc`（非键盘直输），所有 `typo_deduction` 扣分默认展示但打上 `needsConfirm: true` 标识；同时界面在错别字清单旁提示「错别字扣分受转写准确率影响，请核对错字清单」，用户剔除误认字后立即重算分数与档位。

### 5.2 改后二次提交（复评）对比机制

- 用户在 V1 批改报告里点击「按批注修改 / 提交新一版」→ 进入编辑态，**初稿可一键预填为当前正文**（或「已采纳批注建议后的文本」——对所有有 `replacement` 且用户勾选采纳的批注按区间从后往前替换生成干净新文本！），修改完点「提交复评」生成 `version_no = 2`、`parent_review_id = V1.id` 的新 `essay_reviews` 行。
- 复评请求在普通批改 prompt 基础上追加：
  - 上一版原文 `prevText` 与上一版**批注清单**（每条给出稳定序号 `prevIndex`、原 `quote`、类型 `kind`、建议 `comment/replacement`）；
  - 要求模型额外返回 `prevAnnotationVerdicts: [{ prevIndex, status: "resolved" | "persisting" | "partial", note: "说明这一句现在改成了什么样，是否解决" }]`。
- 后端将 `prevIndex` 映射回 V1 批注 `id`，计算 `comparison_json`：
  - `prevScore`、`currentScore`、`delta`（总分涨跌，如 `45 → 48 (+3)`）；
  - `dimensionChanges`（各维度前后小分与涨跌）；
  - `deductionChanges`（字数/错别字扣分前后变化）；
  - `annotationStats`（上一版共 N 条建议，已解决 X 条、部分解决 Y 条、仍存在 Z 条；本版新增 M 条批注）；
  - `prevAnnotationStatus`（关联 V1 的批注 id、原建议摘要、新状态、复评说明，以及对应原句在新正文中的匹配位置便于对照查看）。

---

## 6. 数据库设计（迁移 `0020_essay_review`）

```sql
CREATE TABLE essay_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  subject TEXT,                       -- '语文' / '英语'
  essay_kind TEXT NOT NULL,           -- 'chinese_gaokao' | 'english_practical' | 'english_continuation' | 'custom'
  max_score REAL NOT NULL DEFAULT 60,
  rubric_text TEXT NOT NULL,          -- 批改时所依据的细则快照
  custom_target_word_count INTEGER,   -- 期望字数/词数（可选覆盖）
  prompt_material TEXT,               -- 作文题目材料/导语
  prompt_requirements TEXT,           -- 写作要求（文体、不少于800字、标题要求等）
  question_id TEXT REFERENCES questions(id) ON DELETE SET NULL,  -- 题库内嵌入口关联题（可空）
  paper_id TEXT REFERENCES papers(id) ON DELETE SET NULL,
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_essay_sessions_user ON essay_sessions(user_id, updated_at DESC);

CREATE TABLE essay_reviews (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES essay_sessions(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  version_no INTEGER NOT NULL,
  parent_review_id TEXT,              -- 复评对比的上一版 review id
  essay_text TEXT NOT NULL DEFAULT '',-- 定稿正文快照（或转写初稿）
  source_type TEXT NOT NULL DEFAULT 'text', -- 'photo' | 'ink' | 'text' | 'doc' | 'revision'
  source_meta_json TEXT NOT NULL DEFAULT '{}', -- 照片文件列表、ink JSON、文档名、已采纳的批注 id 列表等
  status TEXT NOT NULL DEFAULT 'draft',     -- 'draft'(待核对文本) | 'transcribing' | 'reviewing' | 'ready' | 'failed'
  activity TEXT,                      -- 当前动作文案（淡入淡出显示）
  word_count INTEGER NOT NULL DEFAULT 0,
  total_score REAL,
  max_score REAL,
  band TEXT,
  dimensions_json TEXT NOT NULL DEFAULT '[]',
  deductions_json TEXT NOT NULL DEFAULT '[]',
  theme_analysis_json TEXT NOT NULL DEFAULT '{}',
  summary TEXT,
  top_suggestions_json TEXT NOT NULL DEFAULT '[]',
  annotations_json TEXT NOT NULL DEFAULT '[]', -- 含解析后的 start,end,placed,matchedBy 与用户剔除/忽略标记
  polish_examples_json TEXT NOT NULL DEFAULT '[]',
  english_checks_json TEXT NOT NULL DEFAULT '{}',
  comparison_json TEXT,               -- 复评对比结果（首版为 NULL）
  error TEXT,
  in_mistakes INTEGER NOT NULL DEFAULT 0,
  model TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(session_id, version_no)
);
CREATE INDEX idx_essay_reviews_session ON essay_reviews(session_id, version_no DESC);
```

`questions` 主表无需改动（作文档案独立建表，只有用户手动「加入错题本」时，若会话未关联 `question_id`，才自动创建一个 `hide_in_library = 1` 的归档 `paper` + 一条 `type='essay'` 的 `questions` 题目作为错题载体，题目 `stem` 保存题目材料与要求、`answer_json` 保存参考立意/要点）。如果用户在错题本里手动取消，删除对应 `mistake_entries` 并把 `in_mistakes` 置 0。

---

## 7. 服务端接口清单

统一前缀 `/api`（鉴权沿用 `requireUser`，校验归属 `user_id`）：

1. **细则模板**
   - `GET /api/essay-rubrics`：返回三套内置细则（含 `label`、`defaultMaxScore`、`defaultTargetWordCount`、完整细则文本、维度定义）+ 用户自定义细则数组。
   - `POST /api/essay-rubrics/custom` / `PUT /api/essay-rubrics/custom/:key` / `DELETE /api/essay-rubrics/custom/:key`：增改删自定义细则（存 `app_settings.essay_custom_rubrics`）。

2. **作文档案与批改版本**
   - `GET /api/essay-sessions`：作文档案列表（每份附最新一次 `ready` 批改的分数、满分、档位、`versionCount`、是否有进行中任务）。
   - `POST /api/essay-sessions`：
     - JSON 方式：`{ title?, subject, essayKind, promptMaterial?, promptRequirements?, questionId?, maxScore?, rubricText?, rubricId?, customTargetWordCount?, text? }` — 若带 `text` 则直接创建档案 + 第一版并开始批改；若不带文本则只建档案，等上传材料后提交第一版。
     - multipart 方式（图片或文档导入）：字段 `mode`（`photo` / `doc`）、`meta`（JSON 元信息）+ 文件字段 `files`（多图）或 `file`（单文档）→ 创建档案与 `version_no=1` 的 `essay_reviews`（`status='transcribing'`），后台异步转写完成置为 `'draft'`（等用户核对文本），前端轮询进入转写校对页。
   - `GET /api/essay-sessions/:id`：档案详情 + 全部版本列表（含分数、状态、创建时间、与上一版涨跌 `delta`）+ 指定/最新一版完整详情（带已解析 `start/end` 的批注）。
   - `POST /api/essay-sessions/:id/reviews`：
     - JSON `{ text }`：文本复评，直接建新版本并启动批改；
     - multipart（补拍修改后的纸质作文）：新照片上传转写后进入 `'draft'` 核对。
   - `POST /api/essay-reviews/:reviewId/start`：请求体 `{ text }`（用户在转写校对页确认/编辑后的最终正文）→ 把该版本 `essay_text` 更新为 `text`、`status='reviewing'` 并启动批改（或重试失败批改）。
   - `PUT /api/essay-reviews/:reviewId/deductions`：保存错别字勾选项变更（`{ deductionIndex, activeTypoIndices }`）→ 后端重算扣分与总分/档位并返回更新后的报告（即时重算、无需重新调模型）。
   - `POST /api/essay-reviews/:reviewId/draft-next`：请求体 `{ selectedAnnotationIds?: string[] }`（可选传入要采纳替换的批注 id）→ 返回一个应用建议替换后的文本草稿 `suggestedText` 供用户编辑后作为下一版提交（不自动改历史版本原文！）。
   - `POST /api/essay-reviews/:reviewId/mistakes` / `DELETE /api/essay-reviews/:reviewId/mistakes`：手动加入 / 移出错题本。
   - `GET /api/essay-reviews/:reviewId/files/:fileId`：查看该版上传的原始作文照片（受归属保护）。

3. **题库内嵌预填**
   - 复用现有 `GET /api/papers/:id` / `questions` 数据：前端从题库作文题点「作文精细批改」时直接跳 `/essays/new?questionId=...`，页面读取该题 `stem`/`material`/`answer` 预填 `promptMaterial` / `promptRequirements`，学生若刚在本题写过 `InkAnswer` 作答，提供「使用本题手写作答」一键导入为手写转写。

---

## 8. Blora Agent / MCP 工具集成（遵守项目约定）

在 `server/src/detexam-tools.ts` 登记作文批改工具，使内置 SDK Agent 和原生 Blora Web（通过 `/mcp`）同时可用，真正兑现「让 Blora Agent 根据高考评价标准改作文」：
1. `review_essay`（工具）：参数 `{ sessionId?, essayText, subject?, essayKind?, promptMaterial?, promptRequirements?, maxScore?, rubricText?, questionId? }` → 创建/复用作文档案，按对应高考细则执行批改并入库，返回精简结果 `{ sessionId, reviewId, versionNo, totalScore, maxScore, band, dimensions, topSuggestions, annotationCount, summary }` 与详情链接。
   - 这样用户直接在 Blora 聊天里说「帮我按高考标准改一下这篇作文……」时，Blora 调用此工具得到结构化分档与批注，再以自然语言讲解，且批改档案同步出现在「作文」页里可供圈画查看。
2. `get_essay_review`（工具）：查询某作文某版本的分数、批注清单与复评对比结果，方便 Blora 在对话里回答「我上次作文主要哪里丢分、这次改好了吗」。
3. `agent-panel.ts` 工具中文标签映射添加 `review_essay: "批改作文"`、`get_essay_review: "查看作文批改记录"`，工作规则中补一条作文批改指引（评分标准依据、不整篇代写、引导用户到作文页查看逐句圈画批注）。

---

## 9. 前端页面与交互设计

### 9.1 路由与导航
- 路由：`/essays`（作文档案列表页）、`/essays/new`（新建作文页）、`/essays/:sessionId`（作文详情/批改报告/版本对比工作台）。
- 导航：
  - `Shell.tsx` `NAV` 新增 `{ to: "/essays", label: "作文", icon: IconEssay }`（`IconEssay` 在 `icons.tsx` 用 `Compose24Regular`）；
  - 移动端底部 Tab 保持 4+1 结构，将「作文」放进「更多」（`MorePage`）并在「今日」首页快捷功能区加「作文批改」入口；若希望移动端底部直达可将「作文」加入 `MOBILE_TABS`（默认放「更多」避免挤掉现有 Tab）。
- 题库内嵌入口：
  - 做题页/复盘页遇到 `q.type === 'essay'` 时，提交结果区或题目工具栏增加「作文精细批改（圈画批注）」按钮（带 Blora 头像）→ 跳 `/essays/new?questionId=...` 并预填题干与材料；
  - 试卷校对页 `PaperEditor` 中 `type === 'essay'` 的题目卡也加一个「批改作文」入口。

### 9.2 作文列表页 `/essays`
- 页头：`eyebrow: Essays`、标题 `作文批改`、右侧主按钮「新建作文批改」（带图标）与「细则模板管理」次级按钮。
- 顶部快捷新建四宫格卡片（或新建弹窗内四个卡片）：
  1. **拍照批改纸质作文**（图标 `IconCamera`）——选「语文 60 分 / 英语应用文 15 分 / 英语续写 25 分 / 自定义」，可同时拍题目要求；
  2. **手写笔在线写**（图标 `IconPen`）——打开内置手写板（加高作文稿纸视图，支持分页/撤销/键盘补字）；
  3. **打字 / 粘贴作文**（图标 `IconKeyboard`）——填写题目材料与要求（可选）、作文正文；
  4. **导入文档**（图标 `IconFiles`）——上传 `.docx / .txt / .md`。
- 作文档案卡片列表：
  - 标题、科目 pill、评分类型 pill（如 `语文 60 分`）、最新分数大字（如 `48 / 60`）+ 档位 pill（一类/二类用不同色调）、复评趋势小箭头（如 V1 44 → V2 48，用 Fluent `ArrowTrendingUp`/`Trending` 或文字 `+4`）、版本数、最近更新时间；
  - 若某版本正在转写/批改中，卡片显示 `ParseActivity` 同款淡入淡出动作条（直接复用 `<ParseActivity status="parsing" activity={...} />`）；
  - 操作：打开报告、删除档案（确认弹窗，用现有 `useConfirm`）。

### 9.3 新建与流程状态页 `/essays/new` / `/essays/:sessionId`
按状态自动切换步骤视图，步骤条清晰展示：`① 题目与作文 → ② 核对原文（仅拍照/手写/文档） → ③ 精细批改 → ④ 报告与复评`。

- **转写校对态（`status === 'draft'` 且 `source_type` 非 `text`）**：
  - 并排布局（手机上下）：左侧原图照片切换器 / 手写笔迹图，右侧可编辑的多行作文正文 `<textarea>` + 段落列表，顶部显示后端实时字数（如「当前 786 字 · 题目要求不少于 800 字」，不足的温和标黄提醒但不阻止批改）；
  - 同时展示/补填「题目材料」「写作要求」；
  - 主按钮：「确认原文无误，开始批改」（旁有提示：如转写认错了字，先在此改正再批改，以免误扣错别字分）。

- **批改进行中（`status === 'reviewing'`）**：
  - 大幅 Blora 头像 + `ParseActivity`（variant `banner`）显示当前动作（`正在按高考评分细则审阅立意与结构…`、`正在逐句检查语病与错别字…`、`正在生成旁批与片段升格对照…`——批改过程分阶段写入 `activity` 文案；若单次模型调用内完成，则在转写解析/校验/复评映射等本地阶段切换动作文案）。
  - 模型批改正文预计 20–60 秒流式返回，服务端流式接收不受 30s 网关超时限制。

### 9.4 批改报告工作台（核心界面）

桌面端三栏或两栏自适应，手机端顶部 Tab 切换：
`[ 原文圈画与旁批 ]` `[ 评分与总评 ]` `[ 升格对照 ]` `[ 版本对比(≥2版时) ]`

**Tab 1：原文圈画与旁批**
- 顶部工具条：
  - 批注类别开关 chips（`错字/语法`、`用词`、`立意/内容`、`结构`、`亮点好句`——可单独开关显示哪些下划线，帮学生一次专注一类问题）；
  - 「显示批注编号」开关；
  - 「生成修改稿」按钮（点击弹出勾选清单：默认勾选所有带 `replacement` 的客观修改项，生成干净新稿供继续手改，不直接篡改历史版本）；
  - 「提交修改版复评」主按钮（随时进入编辑器写新一版，提交生成 V2）。
- 左侧（约 62% 宽）：标题（如缺标题会提示）+ 分段渲染的 `AnnotatedEssayText`（边界切片算法，§3.3）：
  - 各类批注线型颜色见 §3.1 表格；重叠片段按优先级合并线型并可同时显示高亮底色；
  - 点击带批注文字弹出小浮层（移动端底部弹出卡片抽屉），展示该处全部批注并滚动同步高亮侧栏卡片。
- 右侧（约 38% 宽，独立滚动列）：**侧栏旁批卡片流**：
  - 按正文出现顺序编号 `1, 2, 3…`（与正文角标一致；未定位到句子的段落建议排在段落对应位置或归入「段落与全文建议」分组）；
  - 卡片结构：类型色条 + 批注标题（如「语病：缺主语」）+ 引用原句小字 + 具体批语（为什么有问题）+ 修改建议块（若含 `replacement` 显示建议改法，附「复制改法」按钮）+「忽略此条」（学生不认同某条建议时可折叠收起）；
  - 复评版本中若某条来自上一版已解决，在对比 Tab 里标注，本版新批注标「新指出」。

**Tab 2：评分与总评**
- 顶部评分大卡：BloraAvatar + 「总分 **48** / 60」+ 档位 pill（如 `二类卷·上` 或 `一类卷·下`）+ 与上一版涨跌标签（`较上一版 +4 分`，仅复评有）+ 正文字数与要求对比 pill（如 `约 820 字（要求 ≥800）`）；
- 维度小分条：每个维度显示 `label`、`score/maxScore`、横向进度条、一句维度点评；
- 审题立意对照卡：`材料核心立意` vs `你的文章立意` + `切题度` pill + `调整建议`（语文专用，英语显示要点覆盖清单 `requiredPoints` / 两段开头语衔接检查 `openingContinuity`）；
- 硬性扣分明细卡：逐条列出扣分项与分值（字数不足 -2、错别字 -1…）；错别字扣分区展示错字清单（`再接再励→再接再厉 ×2`），每个错字旁复选框「计入扣分」，用户取消勾选「这是转写认错字」后**立刻前端+后端重算总分、档位并保存**；
- 「最优先做的 3 件事」（`topSuggestions`）编号列表 + 全文总评段落。

**Tab 3：升格对照**
- 5～8 张对照卡（不提供整篇代写）：
  - 上半灰底 `原句`，下半强调色 `升格参考`；
  - 下方 `修改思路` 讲清为什么这样改（修辞、逻辑、句式、词汇）；
  - 按钮：`定位原文`（跳到 Tab 1 对应句）+ `复制升格句` +「用这句替换到修改稿」（替换进待提交草稿文本而非直接改历史快照）。

**Tab 4：版本对比（≥2 个版本可批改完成后启用）**
- 版本时间线横轴：`V1 45分` — `V2 48分` — `V3 52分`，默认选中最近两版对比，也可手动切换任意两版（后端按 `parent_review_id` 链或请求参数提供任意两版比对数据；跨非相邻两版时后端实时计算分数差并展示两版分数明细，批注状态核对默认展示「该版相对其直接上一版」的逐条核对结果，界面说明清楚）；
- 维度涨跌对比条（内容 +2、表达 +1、发展 +1，绿色涨红色降）+ 扣分项变化；
- **上一版批注核对清单**（分三组）：
  - `已改到位 (n)`：Fluent `Checkmark16Filled` 图标，列出原批注与复评核对说明；
  - `部分改到位 (n)`：橙色提示；
  - `仍需注意 (n)`：红色提示，可点「查看本版问题」跳到本版对应批注；
- 复评总结段（模型给出的两版综合对比评语）。

**错题本联动入口**：报告右上角菜单/按钮「加入错题本复习」（加入后变为「已加入错题本 · 点击移除」），加入后可在现有错题本卡片里看到作文得分、当时稿与评语，并在做题重练时引导到作文批改页写新版本。

---

## 10. 后端实现模块拆分

| 新文件 | 职责 |
|---|---|
| `server/src/essay-rubric.ts` | 三套内置细则模板常量与维度定义、自定义细则存取、分数/扣分一致性校验与重算纯函数（`recomputeEssayScore`）、档位映射函数 |
| `server/src/essay-review.ts` | 文本转写（多模态流式，复用与扩展 `photo-capture` 的多模态调用）、手写 Ink PNG 转写、批改与复评流式调用与容错重试、错别字扣分重算、`resolveAnnotationOffsets`（精确+前后文消歧+模糊+unplaced）、替换采纳生成草稿 `applyReplacements`（从后往前替换区间）、复评 `prevAnnotationVerdicts` 映射与 `comparison_json` 构建、事务持久化、手动加入/移出错题本 |
| `server/src/essay-routes.ts` | §7 全部 HTTP 路由与参数校验、文件存储（存 `filesDir/essays/<reviewId>/` 并在 `source_meta_json` 记录） |
| `server/src/db.ts` | 新增迁移 `0020_essay_review`（§6 两张表） |
| `server/src/index.ts` | 注册 `registerEssayRoutes(app, { db, config })`（multipart 上限与现有图片上传一致） |
| `server/src/detexam-tools.ts` / `agent-panel.ts` | 注册 `review_essay`、`get_essay_review` 工具与中文标签、工作规则说明 |

> 模型调用实现：批改是纯文本（长文）输出，可走与转写相同的 `/v1/chat/completions` `stream: true` 通道（`messages` 仅文本 content，不带图片时即为纯文本对话），模型只取 `settings.textModel`；`max_tokens` 设为 16000 防止长批注 JSON 被截断，若仍遇 `finish_reason=length` 或 JSON 不完整，自动把未完成的批注尾部截断修复（只保留完整 `annotations`/`polishExamples` 数组元素）或重试一次。复用已验证的 `extractJsonObjectFromText` 思路并增加「截断数组尾部抢救」。

---

## 11. 测试与验收计划

新增 `scripts/test-essay-review.mts`（`package.json` 增加 `"test:essay": "tsx scripts/test-essay-review.mts"`），全部使用本地 mock SSE 模型服务，**测试里断言所有请求 `model` 等于配置模型 ID**，绝不调外部真实模型（省额度且快）：

1. **锚点定位 `resolveAnnotationOffsets`**：
   - 唯一精确匹配返回正确 `start/end`（切出子串与 `quote` 完全相等）；
   - 多次重复的 `quote` 在指定 `paragraphIndex` 消歧 + `prefix/suffix` 消歧正确；
   - 模型漏一个字（模糊匹配）仍能定位到原文对应区间 `matchedBy='fuzzy'`；
   - 模型编造了一句原文里根本没有的话 → `placed=false` 归入全文/段落建议，**不会把线画到别的句子上**。
2. **分段渲染数据器 `buildSegments`**：重叠批注（好句高亮覆盖语病句）切分后无交叉、区间并集完整覆盖、每个片段 `annotationIds` 正确、无负长度区间。
3. **分数一致性 `recomputeEssayScore`**：
   - 维度加总 − 扣分 = 总分且落在正确档位区间；模型乱给总分不影响后端重算；
   - 错别字清单用户取消 1 个误认错字后扣分按规则重算（如从 4 个错字扣 2 分变为 3 个错字扣 1 分）、总分 +1 分、档位自动重映射；
   - 缺标题 -2 分、字数不足按 50 字梯度扣分封顶正确。
4. **替换采纳生成草稿 `applyReplacements`**：多条替换包含相邻区间时按从后往前替换不乱串、未选中批注不动、无 `replacement` 批注跳过。
5. **批改全流程 HTTP 集成（mock SSE）**：
   - 拍照上传 → 后台转写 → `status='draft'` 不自动批改（防止未核对就批）→ `POST /start` 提交确认文本 → 生成 `ready` 版本、分数与批注区间入库；
   - 纯文本直接 `POST /api/essay-sessions` 带 `text` → 直接生成 `ready` 版本；
   - 提交 V2 复评 → 携带 V1 批注清单 → 返回 `comparison_json` 的维度涨跌、批注已解决/仍存在数量正确；
   - 默认不入错题本、不影响正确率统计；调用手动 `POST .../mistakes` 后错题本出现该作文条目，`DELETE` 后移除；
   - 自定义细则（满分 100、自定义维度）批改时维度小分与满分按自定义走且请求模型 ID 仍为配置模型。
6. 回归测试：`test:import`、`test:zip`、`test:time`、`test:capture` 全绿，双端 `tsc --noEmit` 通过，`npm run build` 通过后部署到本机线上服务并核对迁移生效。

---

## 12. 建议的实施顺序（确认开工后）

1. 数据层与纯函数优先：`db.ts` 迁移 + `essay-rubric.ts`（细则与重算）+ `essay-review.ts` 的锚点解析/分段/替换纯函数 + 单元测试先行通过。
2. 批改与转写引擎 + HTTP 路由 + 错题本联动 + Blora 工具登记，接入本地 mock SSE 全流程测试跑通。
3. 前端页面与组件（作文列表、新建四方式输入含手写板、转写校对、四 Tab 报告工作台、错题本联动与题库作文题内嵌入口）+ Fluent 图标映射 + 样式（桌面/手机响应式 + reduced-motion）。
4. 全套回归测试、双端 tsc、生产构建、线上服务平滑重启与真实浏览器/接口健康核验。
