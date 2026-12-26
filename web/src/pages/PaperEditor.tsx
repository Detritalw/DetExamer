import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate, useParams } from "react-router-dom";
import { api } from "../api";
import { PendingQuestionCard, type QuestionPrompt } from "../components/PendingQuestion";
import { GlassSelect, useConfirm } from "../components/ui";
import { QuestionMaterial } from "../components/QuestionMaterial";
import { BloraPanel, type BloraPanelPrompt } from "../components/BloraPanel";
import { BloraAvatar } from "../components/BloraAvatar";
import { BloraPageLoader } from "../components/BloraLoader";
import { IconAdd, IconCheck, IconClose, IconPlay, IconPractice } from "../icons";

interface OptionItem { key: string; text: string }
interface QuestionItem {
  id: string;
  sortOrder: number;
  number: string | null;
  type: string;
  stem: string;
  material: string | null;
  materialGroup: string | null;
  options: OptionItem[];
  answer: unknown;
  explanation: string | null;
  knowledgePoints: string[];
  difficulty: number | null;
  score: number | null;
  confidence: number | null;
  answerStatus: string;
  anchors: unknown[];
}
interface SourceItem { index: number; name: string; mime: string; url: string; role?: string | null; roleLabel?: string | null }
interface PaperDetail {
  paper: {
    id: string;
    title: string;
    subject: string | null;
    status: string;
    sourceName: string | null;
    sourceMime: string | null;
    pageCount: number | null;
    parseStatus: string;
    parseError: string | null;
    parseReport?: { warnings: string[]; questionCount: number; confirmedAnswerCount: number } | null;
    pendingQuestion: QuestionPrompt | null;
  };
  questions: QuestionItem[];
}

const TYPES: [string, string][] = [
  ["single", "单选"],
  ["multiple", "多选"],
  ["judge", "判断"],
  ["fill", "填空"],
  ["essay", "解答"],
];

type FilterKey = "all" | "uncertain" | "noexp";

function answerToText(answer: unknown): string {
  if (answer == null) return "";
  if (Array.isArray(answer)) return answer.map(String).join(", ");
  if (typeof answer === "boolean") return answer ? "true" : "false";
  return String(answer);
}

export function PaperEditor() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const [data, setData] = useState<PaperDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [extracted, setExtracted] = useState<string | null>(null);
  const [sourceMode, setSourceMode] = useState<"file" | "text">("file");
  const [showSource, setShowSource] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [sources, setSources] = useState<SourceItem[]>([]);
  const [activeSource, setActiveSource] = useState(0);
  const [filter, setFilter] = useState<FilterKey>("all");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bloraOpen, setBloraOpen] = useState(false);
  const [bloraPrompt, setBloraPrompt] = useState<BloraPanelPrompt | null>(null);
  const [narrow, setNarrow] = useState(() => window.innerWidth < 1280);
  const promptSeq = useRef(0);
  const confirm = useConfirm();

  useEffect(() => {
    const onResize = () => setNarrow(window.innerWidth < 1280);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const load = useCallback(async () => {
    if (!id) return;
    try {
      const d = await api<PaperDetail>(`/api/papers/${id}`);
      setData(d);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载失败");
    }
  }, [id]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (!id || !data) return;
    if (data.paper.parseStatus === "parsing" || data.paper.parseStatus === "extracting" || data.paper.parseStatus === "uploaded") {
      const t = setInterval(load, 2500);
      return () => clearInterval(t);
    }
  }, [id, data, load]);

  useEffect(() => {
    setSources([]);
    setActiveSource(0);
    setSelected(new Set());
  }, [id]);

  useEffect(() => {
    if (!showSource || !id || sources.length > 0) return;
    api<{ sources: SourceItem[] }>(`/api/papers/${id}/sources`)
      .then((r) => setSources(r.sources))
      .catch(() => setSources([]));
  }, [showSource, id, sources.length]);

  const currentSource = sources[activeSource] ?? null;
  const sourceUrl = useMemo(
    () => currentSource?.url ?? (id ? `/api/papers/${id}/source` : ""),
    [currentSource, id],
  );
  const isImage = (currentSource?.mime ?? data?.paper.sourceMime)?.startsWith("image/");

  if (error) {
    return (
      <>
        <div className="page-head"><div><h1>打开失败</h1><p>{error}</p></div></div>
        <button className="btn" onClick={() => navigate("/library")}>返回试卷库</button>
      </>
    );
  }
  if (!data) return <BloraPageLoader text="正在加载…" />;

  const { paper, questions } = data;
  const busy = paper.parseStatus === "parsing" || paper.parseStatus === "extracting" || paper.parseStatus === "uploaded";

  async function patchPaper(patch: Record<string, unknown>, note?: string) {
    try {
      await api(`/api/papers/${paper.id}`, { method: "PATCH", body: JSON.stringify(patch) });
      setMsg(note ?? "已保存");
      load();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : "保存失败");
    }
  }

  async function addQuestion() {
    await api(`/api/papers/${paper.id}/questions`, {
      method: "POST",
      body: JSON.stringify({ number: String(questions.length + 1), type: "essay", stem: "", options: [], answer: null }),
    });
    load();
  }

  async function removeQuestion(qid: string) {
    if (!(await confirm({ title: "删除题目", message: "删除这道题？此操作无法撤销。", confirmText: "删除", danger: true }))) return;
    await api(`/api/questions/${qid}`, { method: "DELETE" });
    load();
  }

  async function loadExtracted() {
    setSourceMode("text");
    if (extracted !== null) return;
    const r = await api<{ text: string | null }>(`/api/papers/${paper.id}/extracted`);
    setExtracted(r.text ?? "（没有提取到文字）");
  }

  const lowConfidence = (q: QuestionItem) =>
    (q.confidence != null && q.confidence < 0.75) || q.answerStatus === "uncertain" || q.answerStatus === "ai-derived";

  const uncertainCount = questions.filter(lowConfidence).length;
  const noExplanationCount = questions.filter((q) => !q.explanation || !q.explanation.trim()).length;
  const filteredQuestions = questions.filter((q) => {
    if (filter === "uncertain") return lowConfidence(q);
    if (filter === "noexp") return !q.explanation || !q.explanation.trim();
    return true;
  });

  const toggleSelect = (qid: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(qid)) next.delete(qid);
      else next.add(qid);
      return next;
    });
  };

  const selectedNumbers = questions
    .filter((q) => selected.has(q.id))
    .map((q) => q.number || String(questions.indexOf(q) + 1));

  async function bulkConfirmAnswers() {
    if (!selected.size) return;
    await Promise.all(
      Array.from(selected).map((qid) =>
        api(`/api/questions/${qid}`, { method: "PATCH", body: JSON.stringify({ answerStatus: "confirmed" }) }).catch(() => {}),
      ),
    );
    setMsg(`已将 ${selected.size} 道题标为答案已确认`);
    setSelected(new Set());
    load();
  }

  async function bulkDelete() {
    if (!selected.size) return;
    if (!(await confirm({ title: "批量删除题目", message: `确定删除选中的 ${selected.size} 道题吗？此操作无法撤销。`, confirmText: "删除", danger: true }))) return;
    await Promise.all(Array.from(selected).map((qid) => api(`/api/questions/${qid}`, { method: "DELETE" }).catch(() => {})));
    setSelected(new Set());
    load();
  }

  function toggleBlora() {
    const next = !bloraOpen;
    setBloraOpen(next);
    if (next && narrow && showSource) setShowSource(false);
  }

  function toggleSource() {
    const next = !showSource;
    setShowSource(next);
    if (next && narrow && bloraOpen) setBloraOpen(false);
  }

  function sendSelectionToBlora() {
    if (!selected.size) return;
    setBloraOpen(true);
    if (narrow) setShowSource(false);
    promptSeq.current += 1;
    setBloraPrompt({
      id: promptSeq.current,
      text: `请检查题号 ${selectedNumbers.slice(0, 30).join("、")} 对应题目的答案与解析，核对 AI 推导答案（可信的标为 confirmed）、补充缺失的解析，用工具直接修改并简要汇报结果。`,
      autoSend: true,
    });
  }

  function startPractice(mode: "practice" | "exam") {
    navigate(`/practice?paper=${encodeURIComponent(paper.id)}&mode=${mode}`);
  }

  const materialGroups = new Map<string, QuestionItem[]>();
  for (const q of questions) {
    if (!q.materialGroup) continue;
    const list = materialGroups.get(q.materialGroup) ?? [];
    list.push(q);
    materialGroups.set(q.materialGroup, list);
  }
  const materialGroupLabel = (q: QuestionItem): string | null => {
    if (!q.materialGroup) return null;
    const members = materialGroups.get(q.materialGroup) ?? [];
    if (members.length <= 1) return "独立材料";
    const nums = members.map((m) => m.number).filter(Boolean);
    return nums.length > 1
      ? `共用材料 · 第 ${nums[0]}–${nums[nums.length - 1]} 题（共 ${members.length} 题）`
      : `共用材料 · 共 ${members.length} 题`;
  };
  const firstOfMaterialGroup = new Map<string, string>();
  for (const q of questions) {
    if (q.materialGroup && !firstOfMaterialGroup.has(q.materialGroup)) {
      firstOfMaterialGroup.set(q.materialGroup, q.id);
    }
  }

  const allFilteredSelected = filteredQuestions.length > 0 && filteredQuestions.every((q) => selected.has(q.id));

  const sourcePanel = (
    <div className={`card editor-source${narrow ? " narrow" : ""}`}>
      <div className="row between" style={{ marginBottom: 10, flexWrap: "wrap", gap: 6 }}>
        <div className="segment">
          <button className={sourceMode === "file" ? "on" : ""} onClick={() => setSourceMode("file")}>原卷文件</button>
          {!isImage && <button className={sourceMode === "text" ? "on" : ""} onClick={loadExtracted}>提取文字</button>}
        </div>
        <div className="row" style={{ gap: 6 }}>
          <a className="btn ghost" href={sourceUrl} target="_blank" rel="noreferrer">新窗口</a>
          <button className="icon-btn" style={{ width: 28, height: 28 }} onClick={() => setShowSource(false)} aria-label="关闭原卷"><IconClose width={14} height={14} /></button>
        </div>
      </div>
      {sources.length > 1 && (
        <div className="row" style={{ marginBottom: 10, flexWrap: "wrap", gap: 6 }}>
          {sources.map((s) => (
            <button
              key={s.index}
              className={`btn ${s.index === activeSource ? "primary" : ""}`}
              style={{ height: 28, fontSize: 12, maxWidth: 250, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
              title={s.name}
              onClick={() => setActiveSource(s.index)}
            >
              {s.roleLabel ? `${s.roleLabel} · ` : ""}{s.name}
            </button>
          ))}
        </div>
      )}
      {sourceMode === "text" ? (
        <pre className="editor-source-text">{extracted ?? "正在加载…"}</pre>
      ) : isImage ? (
        <img src={sourceUrl} alt="原卷" className="editor-source-img" />
      ) : (
        <iframe src={sourceUrl} title="原卷" className="editor-source-frame" />
      )}
    </div>
  );

  const bloraSidePanel = (
    <aside className={`editor-side-panel${narrow ? " narrow" : ""}`}>
      <BloraPanel
        scope="paper"
        paperId={paper.id}
        questionIds={selected.size ? Array.from(selected) : undefined}
        contextTitle={paper.title}
        onClose={() => setBloraOpen(false)}
        onRefreshData={() => load()}
        promptRequest={bloraPrompt}
      />
    </aside>
  );

  return (
    <>
      <div className="page-head">
        <div style={{ minWidth: 0, flex: 1 }}>
          <div className="eyebrow">Review · 校对</div>
          <h1>
            <input
              value={paper.title}
              onChange={(e) => setData({ ...data, paper: { ...paper, title: e.target.value } })}
              onBlur={() => patchPaper({ title: paper.title }, "标题已保存")}
              style={{ font: "inherit", background: "transparent", border: "1px solid transparent", borderRadius: 8, padding: "2px 6px", width: "100%", maxWidth: 560 }}
            />
          </h1>
          <div className="row" style={{ marginTop: 8, gap: 8, flexWrap: "wrap" }}>
            <input
              className="editor-subject-input"
              defaultValue={paper.subject ?? ""}
              key={`subject-${paper.id}-${paper.subject ?? ""}`}
              placeholder="填写科目（如 数学）"
              onBlur={(e) => {
                const v = e.target.value.trim();
                if (v !== (paper.subject ?? "")) patchPaper({ subject: v || null }, "科目已保存");
              }}
            />
            <span className="small muted">{paper.sourceName} · {questions.length} 题{paper.pageCount ? ` · ${paper.pageCount} 页` : ""}</span>
          </div>
        </div>
        <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
          <button className="btn" onClick={() => navigate("/library")}>返回</button>
          <button className={`btn ${showSource ? "primary" : ""}`} onClick={toggleSource}>{showSource ? "收起原卷" : "原卷对照"}</button>
          <button className={`btn ${bloraOpen ? "primary" : ""}`} onClick={toggleBlora}>
            <BloraAvatar size={18} />{bloraOpen ? "收起 Blora" : "问 Blora"}
          </button>
          {questions.length > 0 && (
            <>
              <button className="btn" onClick={() => startPractice("exam")} disabled={paper.status !== "published"} title={paper.status !== "published" ? "发布试卷后可整卷考试" : "整卷考试"}>
                <IconPractice width={15} height={15} />整卷考试
              </button>
              <button className="btn primary" onClick={() => startPractice("practice")}>
                <IconPlay width={15} height={15} />{paper.status === "published" ? "开始做题" : "试做"}
              </button>
            </>
          )}
          {paper.status === "published" ? (
            <button className="btn ghost" onClick={() => patchPaper({ status: "draft" }, "已转为草稿")}>已发布 · 转为草稿</button>
          ) : (
            <button className="btn" disabled={questions.length === 0} onClick={() => patchPaper({ status: "published" }, "已发布到试卷库")}>发布试卷</button>
          )}
        </div>
      </div>

      {msg && <div className="notice ok" style={{ marginBottom: 12 }}>{msg}</div>}
      {busy && <div className="notice" style={{ marginBottom: 12 }}>Blora 正在解析本卷…</div>}
      {paper.pendingQuestion && (
        <PendingQuestionCard
          key={paper.pendingQuestion.id}
          paperId={paper.id}
          question={paper.pendingQuestion}
          onSolved={load}
        />
      )}
      {paper.parseStatus === "failed" && (
        <div className="notice err" style={{ marginBottom: 12 }}>
          解析失败：{paper.parseError}
          <button className="btn" style={{ marginLeft: 10 }} onClick={async () => { await api(`/api/papers/${paper.id}/parse`, { method: "POST" }); load(); }}>重新解析</button>
        </div>
      )}
      {paper.parseStatus === "ready" && paper.parseReport && paper.parseReport.warnings.length > 0 && (
        <div className="notice warn" style={{ marginBottom: 12, fontSize: 12.5 }}>
          {paper.parseReport.warnings.map((w, i) => <div key={i}>{w}</div>)}
        </div>
      )}

      <div className={`editor-workspace${showSource ? " with-source" : ""}${bloraOpen ? " with-blora" : ""}`}>
        {showSource && (narrow ? createPortal(sourcePanel, document.body) : sourcePanel)}

        <div className="editor-questions">
          {questions.length > 0 && (
            <div className="editor-filter-bar card">
              <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                <div className="segment">
                  <button className={filter === "all" ? "on" : ""} onClick={() => setFilter("all")}>全部 {questions.length}</button>
                  <button className={filter === "uncertain" ? "on" : ""} onClick={() => setFilter("uncertain")}>待确认答案 {uncertainCount}</button>
                  <button className={filter === "noexp" ? "on" : ""} onClick={() => setFilter("noexp")}>缺解析 {noExplanationCount}</button>
                </div>
                <label className="small muted row" style={{ gap: 5, cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={allFilteredSelected}
                    onChange={(e) => {
                      if (e.target.checked) setSelected(new Set(filteredQuestions.map((q) => q.id)));
                      else setSelected(new Set());
                    }}
                  />
                  全选当前
                </label>
              </div>
              {selected.size > 0 && (
                <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                  <span className="small muted">已选 {selected.size} 题</span>
                  <button className="btn" style={{ height: 30 }} onClick={bulkConfirmAnswers}><IconCheck width={14} height={14} />标为答案已确认</button>
                  <button className="btn primary" style={{ height: 30 }} onClick={sendSelectionToBlora}>
                    <BloraAvatar size={16} />让 Blora 处理选中题目
                  </button>
                  <button className="btn danger" style={{ height: 30 }} onClick={bulkDelete}>批量删除</button>
                </div>
              )}
            </div>
          )}

          {questions.length === 0 && !busy && (
            <div className="card" style={{ textAlign: "center", padding: 30 }}>
              <p className="muted">还没有题目。</p>
              <button className="btn" style={{ marginTop: 10 }} onClick={addQuestion}>添加题目</button>
            </div>
          )}

          <div className="stack">
            {filteredQuestions.map((q) => {
              const idx = questions.indexOf(q);
              return (
                <div key={q.id} className="card" style={{ borderColor: lowConfidence(q) ? "oklch(.75 .14 70)" : undefined }}>
                  <div className="row between" style={{ marginBottom: 8, flexWrap: "wrap", gap: 6 }}>
                    <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                      <input
                        type="checkbox"
                        checked={selected.has(q.id)}
                        onChange={() => toggleSelect(q.id)}
                        aria-label={`选择第 ${idx + 1} 题`}
                        style={{ width: 16, height: 16 }}
                      />
                      <span className="pill">第 {q.number ?? idx + 1} 题</span>
                      <span className="pill">{TYPES.find(([k]) => k === q.type)?.[1] ?? q.type}</span>
                      {q.confidence != null && <span className="pill">置信 {Math.round(q.confidence * 100)}%</span>}
                      {q.answerStatus === "ai-derived" && <span className="pill warn">AI 推导答案</span>}
                      {q.answerStatus === "uncertain" && <span className="pill err">答案待确认</span>}
                      {q.answerStatus === "confirmed" && <span className="pill ok">答案已确认</span>}
                      {!q.explanation && <span className="pill">缺解析</span>}
                    </div>
                    <div className="row">
                      <button className="btn ghost" onClick={() => setEditingId(editingId === q.id ? null : q.id)}>{editingId === q.id ? "收起" : "编辑"}</button>
                      <button className="btn danger" onClick={() => removeQuestion(q.id)}>删除</button>
                    </div>
                  </div>

                  {editingId === q.id ? (
                    <QuestionEditor
                      q={q}
                      onSaved={() => { setEditingId(null); setMsg("题目已保存"); load(); }}
                    />
                  ) : (
                    <>
                      {q.material && (
                        q.materialGroup && firstOfMaterialGroup.get(q.materialGroup) !== q.id ? (
                          <div className="pe-material-ref">
                            <span className="pill">材料</span>
                            <span className="small muted">
                              {materialGroupLabel(q) ?? "共用材料"}（同组第一题显示）
                            </span>
                          </div>
                        ) : (
                          <QuestionMaterial
                            material={q.material}
                            groupLabel={materialGroupLabel(q)}
                            defaultOpen={false}
                            className="pe-material"
                          />
                        )
                      )}
                      <div style={{ whiteSpace: "pre-wrap", fontSize: 14.5, lineHeight: 1.7 }}>{q.stem || <span className="muted">（空题干）</span>}</div>
                      {q.options.length > 0 && (
                        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "4px 16px", marginTop: 8 }}>
                          {q.options.map((o) => (
                            <div key={o.key}><strong>{o.key}.</strong> {o.text}</div>
                          ))}
                        </div>
                      )}
                      <div className="small" style={{ marginTop: 10 }}>
                        <span className="muted">答案：</span>{answerToText(q.answer) || <span className="muted">未填写</span>}
                        {q.explanation && (<><span className="muted" style={{ marginLeft: 12 }}>解析：</span>{q.explanation}</>)}
                      </div>
                      {q.knowledgePoints.length > 0 && (
                        <div className="row" style={{ marginTop: 8, gap: 6 }}>
                          {q.knowledgePoints.map((k) => <span key={k} className="pill">{k}</span>)}
                          {q.difficulty != null && <span className="pill">难度 {q.difficulty}</span>}
                        </div>
                      )}
                    </>
                  )}
                </div>
              );
            })}
          </div>

          <div className="row" style={{ marginTop: 14, gap: 8, flexWrap: "wrap" }}>
            <button className="btn" onClick={addQuestion}><IconAdd width={14} height={14} />添加题目</button>
            {paper.status !== "published" && questions.length > 0 && (
              <button className="btn primary" onClick={() => patchPaper({ status: "published" }, "已发布到试卷库")}>发布试卷</button>
            )}
          </div>
        </div>

        {bloraOpen && (narrow ? createPortal(bloraSidePanel, document.body) : bloraSidePanel)}
      </div>
    </>
  );
}

function QuestionEditor({ q, onSaved }: { q: QuestionItem; onSaved: () => void }) {
  const [number, setNumber] = useState(q.number ?? "");
  const [type, setType] = useState(q.type);
  const [stem, setStem] = useState(q.stem);
  const [material, setMaterial] = useState(q.material ?? "");
  const [materialGroup, setMaterialGroup] = useState(q.materialGroup ?? "");
  const [options, setOptions] = useState<OptionItem[]>(q.options);
  const [answer, setAnswer] = useState(answerToText(q.answer));
  const [explanation, setExplanation] = useState(q.explanation ?? "");
  const [kp, setKp] = useState(q.knowledgePoints.join("，"));
  const [difficulty, setDifficulty] = useState(q.difficulty != null ? String(q.difficulty) : "");
  const [score, setScore] = useState(q.score != null ? String(q.score) : "");
  const [answerStatus, setAnswerStatus] = useState(q.answerStatus);
  const [busy, setBusy] = useState(false);

  function parseAnswer(text: string): unknown {
    const t = text.trim();
    if (type === "single" || type === "multiple") {
      if (!t) return null;
      return t.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
    }
    if (type === "judge") {
      if (/^(true|对|正确|t|1)$/i.test(t)) return true;
      if (/^(false|错|错误|f|0)$/i.test(t)) return false;
      return null;
    }
    if (type === "fill") {
      if (!t) return null;
      return t.split(/[|｜]/).map((s) => s.trim()).filter(Boolean);
    }
    return t || null;
  }

  async function save() {
    setBusy(true);
    try {
      await api(`/api/questions/${q.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          number: number.trim() || null,
          type,
          stem,
          material: material.trim() || null,
          materialGroup: materialGroup.trim() || null,
          options,
          answer: parseAnswer(answer),
          explanation: explanation.trim() || null,
          knowledgePoints: kp.split(/[,，、]/).map((s) => s.trim()).filter(Boolean),
          difficulty: difficulty ? Number(difficulty) : null,
          score: score ? Number(score) : null,
          answerStatus,
        }),
      });
      onSaved();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack">
      <div className="row" style={{ flexWrap: "wrap" }}>
        <div className="field" style={{ width: 100 }}><label>题号</label><input value={number} onChange={(e) => setNumber(e.target.value)} /></div>
        <div className="field" style={{ width: 120 }}>
          <label>题型</label>
          <GlassSelect
            value={type}
            options={TYPES.map(([k, v]) => ({ value: k, label: v }))}
            onChange={setType}
            ariaLabel="题型"
            style={{ height: 38 }}
          />
        </div>
        <div className="field" style={{ width: 150 }}>
          <label>答案来源</label>
          <GlassSelect
            value={answerStatus}
            options={[
              { value: "confirmed", label: "原卷答案" },
              { value: "ai-derived", label: "AI 推导" },
              { value: "uncertain", label: "待确认" },
            ]}
            onChange={setAnswerStatus}
            ariaLabel="答案来源"
            style={{ height: 38 }}
          />
        </div>
        <div className="field" style={{ width: 90 }}><label>难度 1-5</label><input value={difficulty} onChange={(e) => setDifficulty(e.target.value)} /></div>
        <div className="field" style={{ width: 80 }}><label>分值</label><input value={score} onChange={(e) => setScore(e.target.value)} /></div>
      </div>
      <div className="field">
        <label>材料（多题共用时填写相同的“材料分组”，修改会同步到同组题目）</label>
        <textarea rows={6} value={material} onChange={(e) => setMaterial(e.target.value)} placeholder="阅读文本、文言文、诗歌等公共背景文本" />
      </div>
      <div className="field" style={{ maxWidth: 360 }}>
        <label>材料分组（如：现代文阅读Ⅰ、文言文阅读）</label>
        <input value={materialGroup} onChange={(e) => setMaterialGroup(e.target.value)} />
      </div>
      <div className="field"><label>题干（只写本题设问）</label><textarea rows={4} value={stem} onChange={(e) => setStem(e.target.value)} /></div>
      {(type === "single" || type === "multiple") && (
        <div className="field">
          <label>选项</label>
          <div className="stack">
            {options.map((o, i) => (
              <div key={i} className="row">
                <input style={{ width: 60 }} value={o.key} onChange={(e) => setOptions(options.map((x, j) => j === i ? { ...x, key: e.target.value } : x))} />
                <input style={{ flex: 1 }} value={o.text} onChange={(e) => setOptions(options.map((x, j) => j === i ? { ...x, text: e.target.value } : x))} />
                <button className="btn ghost" onClick={() => setOptions(options.filter((_, j) => j !== i))}>删除</button>
              </div>
            ))}
            <div>
              <button className="btn" onClick={() => setOptions([...options, { key: String.fromCharCode(65 + options.length), text: "" }])}>添加选项</button>
            </div>
          </div>
        </div>
      )}
      <div className="field">
        <label>答案（{type === "single" || type === "multiple" ? "字母，逗号分隔" : type === "judge" ? "true / false" : type === "fill" ? "多个空用 | 分隔" : "解答文本"}）</label>
        <input value={answer} onChange={(e) => setAnswer(e.target.value)} />
      </div>
      <div className="field"><label>解析</label><textarea rows={3} value={explanation} onChange={(e) => setExplanation(e.target.value)} /></div>
      <div className="field"><label>知识点（逗号分隔）</label><input value={kp} onChange={(e) => setKp(e.target.value)} /></div>
      <div className="row">
        <button className="btn primary" disabled={busy} onClick={save}>{busy ? "保存中…" : "保存题目"}</button>
      </div>
    </div>
  );
}
